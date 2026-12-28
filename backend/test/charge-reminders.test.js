// Run with: node --test test/    Nothing here reaches the network: fetch is replaced.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_x", MAILCHIMP_API_KEY: "k-us1", MAILCHIMP_LIST_ID: "L", AUTH_SECRET: "s", ADMIN_PASSWORD: "p" });
const { planReminder, loadReminder, reminderCopy, fillCopy, chargeDay, validDay } = await import("../lib/charge-reminders.js");
const { default: admin } = await import("../api/admin.js");
const { makeAdminSession } = await import("../lib/auth.js");

const DAY = "2027-01-01", TAG = "Charge Jan 1 2027", TS = Date.UTC(2027, 0, 1, 20) / 1000;
const row = (o) => ({ name: "A B", email: "a@x.com", plan: "monthly", bins: 2, amountDue: 6500, date: TS, state: "ok", issues: [], ...o });
const member = (o) => ({ email: "a@x.com", status: "subscribed", tags: [], fname: "A", merge: {}, ...o });
const plan = (rows, members, extra) => planReminder({ rows, failed: [], notLoaded: 0, ...extra }, members, DAY);

test("charge days are Pacific, not UTC", () => {
  assert.equal(chargeDay(Date.UTC(2027, 0, 1, 7, 59) / 1000), "2026-12-31");
  assert.equal(chargeDay(Date.UTC(2027, 0, 1, 8, 0) / 1000), "2027-01-01");
  assert.ok(!validDay("2027-02-30") && !validDay("x") && validDay(DAY));
});
test("a subscribed customer is ready with the exact Stripe amount", () => {
  const p = plan([row({ amountDue: 6296 })], [member()]);
  assert.deepEqual(p.ready[0].fields, { CHGDATE: "January 1, 2027", CHGPLAN: "Monthly Plan", CHGAMT: "62.96" });
  assert.equal(p.tag, TAG);
});
test("other days and paused customers are left out entirely", () => {
  assert.equal(plan([row({ date: TS + 86400 }), row({ state: "paused" })], [member()]).total, 0);
});
test("unsubscribed, bounced, unknown and email-less customers are unreachable, never loaded", () => {
  const p = plan([row(), row({ email: "b@x.com" }), row({ email: "c@x.com" }), row({ email: "" })], [member({ status: "unsubscribed" }), member({ email: "b@x.com", status: "cleaned" })]);
  assert.equal(p.ready.length, 0);
  assert.deepEqual(p.unreachable.map((r) => r.why), ["unsubscribed", "address bounced", "not in Mailchimp", "no email address in Stripe"]);
});
test("two charges for one person, $0 and unknown plans are held", () => {
  const p = plan([row(), row(), row({ email: "z@x.com", amountDue: 0 }), row({ email: "y@x.com", plan: "" })], [member()]);
  assert.equal(p.held.length, 4);
  assert.equal(p.ready.length, 0);
});
test("someone tagged but no longer charged that day is untagged, unless Stripe's list is incomplete", () => {
  const m = [member({ tags: [TAG, "VIP"] })];
  assert.deepEqual(plan([], m).stale, [{ email: "a@x.com" }]);
  assert.deepEqual(plan([], m, { failed: [{}] }).stale, []);
});
test("an amount change untags first and tags last; already-correct people are skipped", async () => {
  const log = [];
  const deps = { ensureMergeField: async () => {}, setMailchimpTags: async (e, a, r) => { log.push(["tag", a[0] || "-" + r[0]]); }, setMemberMergeFields: async (e, f) => { log.push(["fields", f.CHGAMT]); return { ok: true }; } };
  const p = plan([row()], [member({ tags: [TAG], merge: { CHGAMT: "60.00" } })]);
  assert.equal((await loadReminder(p, 5000, deps)).loaded, 1);
  assert.deepEqual(log, [["tag", "-" + TAG], ["fields", "65.00"], ["tag", TAG]]);
  log.length = 0;
  await loadReminder(plan([row()], [member({ tags: [TAG], merge: p.ready[0].fields })]), 5000, deps);
  assert.deepEqual(log, []);
});
test("if saving the amount fails, the person is not tagged", async () => {
  const added = [];
  const r = await loadReminder(plan([row()], [member()]), 5000, { ensureMergeField: async () => {}, setMailchimpTags: async (e, a) => { added.push(...a); }, setMemberMergeFields: async () => { throw new Error("boom"); } });
  assert.deepEqual([added, r.errors], [[], ["boom"]]);
});
test("nothing is loaded from an incomplete Stripe list", async () => {
  await assert.rejects(loadReminder(plan([row()], [member()], { notLoaded: 1 }), 5000, {}), /nothing was loaded/);
});
test("new-year lines only appear for January", () => {
  assert.match(reminderCopy(DAY).body, /in the new year!\n\nHappy New Year!\nClean Bins 360$/);
  assert.doesNotMatch(reminderCopy("2027-04-01").body, /year/i);
});

test("the preview fills in every Mailchimp code, and falls back when there's no first name", () => {
  const [r] = plan([row()], [member({ fname: "$& <i>" })]).ready, body = reminderCopy(DAY).body;
  const out = fillCopy(body, r);
  assert.match(out, /^Hi \$& <i>,/);
  assert.match(out, /Clean Bins 360 Monthly Plan is scheduled[^]*Payment Date: January 1, 2027\nPayment Amount: \$65\.00\n/);
  assert.ok(!out.includes("*|"));
  assert.match(fillCopy(body, { ...r, fname: "" }), /^Hi there,/);
});

// ---- Through the real admin endpoint ----
let calls, tags, merge;
const hash = crypto.createHash("md5").update("a@x.com").digest("hex");
beforeEach(() => {
  calls = []; tags = []; merge = { FNAME: "A" };
  globalThis.fetch = async (url, o = {}) => {
    const method = o.method || "GET"; calls.push({ url: String(url), method, body: o.body });
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.includes("/invoices/create_preview")) return json({ amount_due: 6500, total: 6500, starting_balance: 0, lines: { data: [{ amount: 6500, period: { start: TS, end: TS + 1 }, parent: { subscription_item_details: { subscription_item: "si_1" } } }] } });
    if (url.includes("api.stripe.com/v1/subscriptions?")) return json({ has_more: false, data: [{ id: "sub_1", status: "active", metadata: { bins: "2" }, customer: { id: "cus_1", name: "A <b>", email: "A@x.com", metadata: {} }, items: { data: [{ id: "si_1", quantity: 1, current_period_end: TS, price: { unit_amount: 6500, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] } }] });
    if (url.includes("/merge-fields")) return json(method === "GET" ? { merge_fields: [] } : {});
    if (url.includes("/members?")) return json({ total_items: 1, members: [{ email_address: "a@x.com", status: "subscribed", tags: tags.map((name) => ({ name })), merge_fields: merge }] });
    if (url.includes("/members/" + hash + "/tags")) { for (const t of JSON.parse(o.body).tags) tags = t.status === "active" ? [...tags, t.name] : tags.filter((x) => x !== t.name); return new Response(null, { status: 204 }); }
    if (url.includes("/members/" + hash) && method === "PATCH") { Object.assign(merge, JSON.parse(o.body).merge_fields); return json({}); }
    throw new Error("unexpected " + method + " " + url);
  };
});
async function hit(url, body, authed = true) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.text = b; return this; }, status(c) { this.statusCode = c; return this; } };
  await admin({ url, method: body ? "POST" : "GET", body, headers: authed ? { cookie: "cb_admin=" + makeAdminSession() } : {}, socket: {} }, res);
  return res;
}
test("viewing the page writes nothing", async () => {
  const r = await hit("/api/admin?reminder=" + DAY);
  assert.match(r.text, /of 1 customers charged that day/);
  assert.ok(!r.text.includes("A <b>"));
  assert.equal(calls.filter((c) => c.url.includes("mailchimp") && c.method !== "GET").length, 0);
});
test("the button loads the details, and the page then shows them loaded", async () => {
  const r = await hit("/api/admin", { action: "ch_reminder", day: DAY });
  assert.match(decodeURIComponent(r.headers.Location), /reminder=2027-01-01&ok=Loaded 1 customer /);
  assert.deepEqual([tags, merge.CHGAMT], [[TAG], "65.00"]);
  assert.ok(!calls.some((c) => /campaigns|resend/.test(c.url) || (c.body || "").includes("status_if_new")));
  assert.match((await hit("/api/admin?reminder=" + DAY)).text, /All 1 customers have their plan/);
});
test("the charges page links to it, and signed-out visitors get nothing", async () => {
  assert.match((await hit("/api/admin?charges=1")).text, /reminder=2027-01-01/);
  calls.length = 0;
  const r = await hit("/api/admin?reminder=" + DAY, null, false);
  assert.ok(!r.text.includes("a@x.com"));
  assert.equal(calls.length, 0);
});
