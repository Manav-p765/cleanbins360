import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { baseEnv, createWorld, install, captureLogs, mkReq, mkRes } from "./helpers.js";

baseEnv();
process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";   // read by ratelimit.js at import
process.env.UPSTASH_REDIS_REST_TOKEN = "t";
const { default: trackLead } = await import("../api/track-lead.js");
const { CURRENT_SMS_CONSENT_VERSION: V } = await import("../lib/sms-consent.js");

let world, logs;
beforeEach(() => {
  baseEnv();
  world = createWorld();
  install(world);
  logs = captureLogs();
});
afterEach(() => logs.restore());

async function post(body) {
  const res = mkRes();
  await trackLead(mkReq({ body }), res);
  return res;
}
const lead = (extra) => Object.assign({
  email: "jane@example.com", first_name: "Jane", last_name: "Doe", phone: "8189252467",
  plan: "monthly", bins: 3, sms: true, sms_consent_version: V,
}, extra || {});
const onlyCustomer = () => Object.values(world.stripe.customers)[0];

test("SMS consent given: contact with SMS consent, then cart, with the right payloads", async () => {
  const res = await post(lead());
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);

  const c = onlyCustomer();
  const token = c.metadata.mc_cart_token;
  assert.match(token, /^[A-Za-z0-9_-]{22}$/);

  // Contact: E.164 phone, SMS consent, live mode. New contact: email "unknown", never subscribed.
  assert.equal(world.mc.contacts.length, 1);
  assert.deepEqual(world.mc.contacts[0], {
    email_channel: { email: "jane@example.com", marketing_consent: { status: "unknown" } },
    sms_channel: { sms_phone: "+18189252467", marketing_consent: { status: "consented" } },
    tags: ["Checkout SMS Consent"],
  });
  const contactCall = world.mcCalls().find((x) => x.method === "POST" && /\/audiences\/aud_test\/contacts/.test(x.url));
  assert.match(contactCall.url, /^https:\/\/us19\.api\.mailchimp\.com\/3\.0\/audiences\/aud_test\/contacts\?data_mode=live$/);

  // Cart: our token as its id, Stripe customer as customer id, list price for 3 bins ($45 + $15).
  assert.deepEqual(world.mc.carts[token], {
    id: token,
    customer: { id: c.id, email_address: "jane@example.com", opt_in_status: false, first_name: "Jane", last_name: "Doe" },
    checkout_url: "https://shop.example/pages/signup?cart=" + token,
    currency_code: "USD",
    order_total: 60,
    lines: [{ id: "l1", product_id: "monthly", product_variant_id: "monthly", quantity: 1, price: 60 }],
  });

  // Contact goes before the cart.
  const order = world.mcCalls().map((x) => x.method + " " + x.url.split("/3.0/")[1].split("?")[0]);
  assert.ok(order.indexOf("POST audiences/aud_test/contacts") < order.indexOf("POST ecommerce/stores/cb360-test/carts"));

  // Consent recorded on the customer: value, disclosure version (whose full text is kept
  // server-side), time, phone.
  const consent = JSON.parse(c.metadata.sms_consent);
  assert.equal(consent.v, "yes");
  assert.equal(consent.ver, V);
  assert.equal(consent.phone, "+18189252467");
  assert.ok(consent.at > 1700000000);
  assert.equal(JSON.parse(c.metadata.mc_cart).st, "open");
});

test("no SMS consent: no Mailchimp call at all (no contact, no cart)", async () => {
  await post(lead({ sms: false }));
  assert.equal(world.mcCalls().length, 0);
  assert.equal(Object.keys(world.mc.carts).length, 0);
  const consent = JSON.parse(onlyCustomer().metadata.sms_consent);
  assert.equal(consent.v, "no");
  assert.equal(consent.ver, V);
  // The lead itself is still saved for the existing abandoned-lead email.
  assert.equal(onlyCustomer().metadata.signup_status, "incomplete");
});

test("old theme (never shows the box): no consent assumed, none recorded, no cart", async () => {
  await post({ email: "jane@example.com", first_name: "Jane", plan: "monthly", bins: 2 });
  assert.equal(world.mcCalls().length, 0);
  assert.equal(onlyCustomer().metadata.sms_consent, undefined);
});

test("first capture before the phone/SMS box is filled: no cart yet; ticking creates it", async () => {
  await post(lead({ phone: "", sms: false }));
  assert.equal(world.mcCalls().length, 0);
  await post(lead({ resync: true }));
  assert.equal(Object.keys(world.mc.carts).length, 1);
  assert.equal(world.mc.contacts.length, 1);
});

test("box ticked but phone edited to an invalid number: cart removed, consent kept; another number is refused", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  const consentBefore = onlyCustomer().metadata.sms_consent;
  await post(lead({ phone: "818925", resync: true }));
  assert.equal(world.mc.carts[token], undefined);
  assert.equal(onlyCustomer().metadata.sms_consent, consentBefore, "a half-typed number counted as unticking");
  assert.ok(!logs.events().some((e) => e.event === "sms_consent.revoked_manual_unsubscribe_needed"));
  await post(lead({ phone: "8055550123", resync: true }));
  // A different number: new token, so a link texted to the old number is dead.
  const newToken = onlyCustomer().metadata.mc_cart_token;
  assert.notEqual(newToken, token);
  assert.equal(world.mc.carts[token], undefined);
  assert.equal((await post({ action: "resume", cart: token })).body.status, "expired");
  assert.equal(JSON.parse(onlyCustomer().metadata.sms_consent).phone, "+18055550123");
  // Knowing an email is not proof of being the same visitor: the number in Mailchimp stays.
  assert.equal(world.mc.people[0].phone, "+18189252467");
  assert.equal(world.mc.contacts.length, 1);
  assert.equal(world.mc.carts[newToken], undefined);
  // Back to the original number: the cart returns.
  await post(lead({ resync: true }));
  assert.ok(world.mc.carts[onlyCustomer().metadata.mc_cart_token]);
});

test("the unpublished v1 draft text is not accepted as consent", async () => {
  await post(lead({ sms_consent_version: "2026-12-cart-v1" }));
  assert.equal(world.mcCalls().length, 0);
});

test("updated_at: set on the first capture, left alone by re-syncs of edits", async () => {
  world.addCustomer({ email: "jane@example.com", metadata: { source: "cleanbins360-signup", signup_status: "incomplete", updated_at: "1000" } });
  await post(lead());   // first capture of a visit: as before this change
  const first = onlyCustomer().metadata.updated_at;
  assert.notEqual(first, "1000");
  onlyCustomer().metadata.updated_at = "2000";
  await post(lead({ bins: 5, resync: true }));
  assert.equal(onlyCustomer().metadata.updated_at, "2000");
  assert.equal(onlyCustomer().metadata.bins, "5");
});

test("a tick without a valid phone or with an unknown disclosure version is not consent", async () => {
  await post(lead({ phone: "123" }));
  await post(lead({ email: "other@example.com", sms_consent_version: "forged-v9" }));
  assert.equal(world.mc.contacts.length, 0);
});

// ---- Existing contacts: email consent is never sent, so it can never change ----
for (const [name, emailConsent] of [["subscriber stays subscribed", "confirmed"], ["unsubscribed stays unsubscribed", "denied"], ["non-subscribed stays non-subscribed", "unknown"]]) {
  test("existing contact: " + name, async () => {
    const p = world.addPerson({ email: "jane@example.com", emailConsent });
    await post(lead());
    assert.equal(p.emailConsent, emailConsent);
    assert.equal(p.phone, "+18189252467");
    assert.equal(p.smsConsent, "consented");
    assert.deepEqual(world.mc.contacts, [{   // exact body: no email_channel
      sms_channel: { sms_phone: "+18189252467", marketing_consent: { status: "consented" } }, tags: ["Checkout SMS Consent"],
    }]);
    const patch = world.mcCalls().find((x) => x.method === "PATCH" && /\/contacts\//.test(x.url));
    assert.match(patch.url, /\/contacts\/contact_1\?data_mode=live$/);
    assert.ok(!world.mcCalls().some((x) => x.method === "POST" && /\/contacts/.test(x.url)));
    assert.equal(Object.keys(world.mc.carts).length, 1);
  });
}

test("already SMS-subscribed on this number: only the tag is added, never back to pending", async () => {
  const p = world.addPerson({ email: "jane@example.com", emailConsent: "confirmed", phone: "+18189252467", smsConsent: "confirmed" });
  await post(lead());
  assert.deepEqual(world.mc.contacts, [{ tags: ["Checkout SMS Consent"] }]);
  assert.equal(p.smsConsent, "confirmed");
});

test("the number belongs to a contact with another email: that contact is not touched", async () => {
  const p = world.addPerson({ email: "owner@example.com", emailConsent: "confirmed", phone: "+18189252467", smsConsent: "confirmed" });
  const before = JSON.stringify(p);
  const res = await post(lead());
  assert.equal(res.body.ok, true);
  assert.equal(JSON.stringify(p), before);
  assert.equal(world.mc.contacts.length, 0);
  assert.equal(Object.keys(world.mc.carts).length, 0);
  assert.ok(logs.events().some((e) => e.event === "mailchimp_cart.failed" && /another contact/.test(e.error)));
});

for (const [name, person] of [
  ["someone else's email with a new number: their number is not replaced", { phone: "+18055550199", smsConsent: "confirmed" }],
  ["opted out of SMS on this number: not re-subscribed", { phone: "+18189252467", smsConsent: "denied" }],
]) {
  test(name + ", and no cart", async () => {
    const p = world.addPerson({ email: "jane@example.com", emailConsent: "confirmed", ...person });
    const before = JSON.stringify(p);
    assert.equal((await post(lead())).body.ok, true);
    assert.equal(JSON.stringify(p), before);
    assert.equal(Object.keys(world.mc.carts).length, 0);
  });
}

test("existing email without a number, number on another contact: neither is changed, no cart", async () => {
  world.addPerson({ email: "jane@example.com", emailConsent: "confirmed" });
  world.addPerson({ email: "owner@example.com", emailConsent: "confirmed", phone: "+18189252467", smsConsent: "confirmed" });
  const before = JSON.stringify(world.mc.people);
  await post(lead());
  assert.equal(JSON.stringify(world.mc.people), before);
  assert.equal(Object.keys(world.mc.carts).length, 0);
});

test("contact call failed and the cart created a non-subscribed contact: the next sync adds SMS to it", async () => {
  world.mc.fail = { status: 400, times: 1 };   // only the contact lookup fails; the cart goes through
  await post(lead());
  assert.equal(world.mc.people.length, 1);
  assert.equal(world.mc.people[0].phone, undefined);
  await post(lead());
  assert.equal(world.mc.people.length, 1);
  assert.equal(world.mc.people[0].emailConsent, "unknown");
  assert.equal(world.mc.people[0].smsConsent, "consented");
  assert.equal(world.mc.contacts[0].email_channel, undefined);
  assert.ok(!/(email|sms):[a-f0-9]{32}/.test(logs.lines.join("\n")), "contact hash leaked into the log");
});

test("SMS consent status can be set to confirmed (single opt-in audiences) and then carries captured_at", async () => {
  process.env.MAILCHIMP_SMS_CONSENT_STATUS = "confirmed";
  await post(lead());
  const mc = world.mc.contacts[0].sms_channel.marketing_consent;
  assert.equal(mc.status, "confirmed");
  assert.match(mc.captured_at, /^\d{4}-\d{2}-\d{2}T/);
});

test("edited cart: material change updates lines and total; non-material change sends nothing", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  const before = world.mcCalls().length;

  await post(lead({ bins: 4 }));   // $45 + 2 x $15
  const edit = world.mcCalls().slice(before);
  assert.ok(!edit.some((x) => x.method === "POST" && /\/carts$/.test(x.url)), "cart was re-created instead of updated");
  assert.equal(world.mc.carts[token].order_total, 75);
  assert.equal(world.mc.carts[token].lines[0].price, 75);
  assert.equal(world.mc.carts[token].lines.length, 1);
  assert.equal(world.mc.contacts.length, 1, "contact re-sent although consent didn't change");

  await post(lead({ plan: "quarterly", bins: 4 }));
  assert.equal(world.mc.carts[token].lines[0].product_id, "quarterly");
  assert.equal(world.mc.carts[token].order_total, 95);

  const n = world.mcCalls().length;
  await post(lead({ plan: "quarterly", bins: 4, first_name: "Janet", last_name: "Smith" }));
  assert.equal(world.mcCalls().length, n, "a name change restarted Mailchimp's timer");
});

test("empty cart: the Mailchimp cart is deleted", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  await post(lead({ empty: true }));
  assert.ok(world.mcCalls().some((x) => x.method === "DELETE" && x.url.endsWith("/carts/" + token)));
  assert.equal(world.mc.carts[token], undefined);
  assert.equal(JSON.parse(onlyCustomer().metadata.mc_cart).st, "deleted");
  // Choosing a plan again brings the cart back.
  await post(lead({ bins: 2 }));
  assert.ok(world.mc.carts[token]);
});

test("box ticked then unticked: cart deleted, consent tag removed, never re-created", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  await post(lead({ sms: false }));
  assert.equal(world.mc.carts[token], undefined);
  const untag = world.mcCalls().find((x) => /\/members\/[0-9a-f]{32}\/tags$/.test(x.url));
  assert.deepEqual(JSON.parse(untag.body), { tags: [{ name: "Checkout SMS Consent", status: "inactive" }] });   // never the popup's tag
  const consent = JSON.parse(onlyCustomer().metadata.sms_consent);
  assert.equal(consent.v, "no");
  assert.ok(consent.revoked_at);
  assert.ok(logs.events().some((e) => e.event === "sms_consent.revoked_manual_unsubscribe_needed"));

  await post(lead({ sms: false, bins: 5 }));
  assert.equal(Object.keys(world.mc.carts).length, 0, "cart re-created for a contact still SMS-subscribed in Mailchimp");

  // Ticking again is fresh consent.
  await post(lead({ sms: true, bins: 5 }));
  assert.ok(world.mc.carts[token]);
  assert.equal(world.mc.contacts.length, 2);
  assert.equal(world.mc.contacts[1].email_channel, undefined);
});

test("revocation cleanup that fails is retried on the next sync until the cart is gone", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  world.mc.fail = { status: 503, times: 1000 };
  await post(lead({ sms: false, resync: true }));
  assert.ok(world.mc.carts[token], "cart should still exist while Mailchimp is down");
  assert.equal(JSON.parse(onlyCustomer().metadata.mc_cart).st, "revoking");
  world.mc.fail = null;
  await post(lead({ sms: false, bins: 4, resync: true }));
  assert.equal(world.mc.carts[token], undefined);
  assert.equal(JSON.parse(onlyCustomer().metadata.mc_cart).st, "revoked");
});

test("consent at A, untick, re-tick at B: the link texted to A dies", async () => {
  await post(lead());
  const tokenA = onlyCustomer().metadata.mc_cart_token;
  await post(lead({ sms: false, resync: true }));
  await post(lead({ phone: "8055550123", resync: true }));
  const tokenB = onlyCustomer().metadata.mc_cart_token;
  assert.notEqual(tokenB, tokenA);
  assert.equal(world.mc.carts[tokenA], undefined);
  assert.equal(world.mc.carts[tokenB], undefined);   // B is refused: the contact has number A
  assert.equal((await post({ action: "resume", cart: tokenA })).body.status, "expired");
});

test("a retired token's cart that fails to delete is retried until it is gone", async () => {
  await post(lead());
  const tokenA = onlyCustomer().metadata.mc_cart_token;
  // Number changes while Mailchimp rejects every call: the old cart can't be deleted yet.
  world.mc.fail = { status: 503, times: 1000 };
  await post(lead({ phone: "8055550123", resync: true }));
  assert.ok(world.mc.carts[tokenA], "old cart should still exist while Mailchimp is down");
  assert.deepEqual(JSON.parse(onlyCustomer().metadata.mc_cart).pd, [tokenA]);
  world.mc.fail = null;
  await post(lead({ phone: "8055550123", bins: 4, resync: true }));
  assert.equal(world.mc.carts[tokenA], undefined);
  assert.deepEqual(JSON.parse(onlyCustomer().metadata.mc_cart).pd, []);
});

test("revoked carts cannot be reopened from the link", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  await post(lead({ sms: false, resync: true }));
  assert.equal((await post({ action: "resume", cart: token })).body.status, "expired");
});

test("one phone number can be opted in at most 5 times a day", async () => {
  world.opts.upstash = true;
  world.kv["rl:smsphone:+18189252467"] = 5;   // five opt-ins already today
  await post(lead({ email: "sixth@example.com" }));
  assert.equal(world.mcCalls().length, 0);
  assert.equal(onlyCustomer().metadata.sms_consent, undefined);
  assert.ok(logs.events().some((e) => e.event === "sms_consent.phone_rate_limited"));
});

test("Mailchimp 5xx: checkout still succeeds, bounded retries, synced on the next call", async () => {
  world.mc.fail = { status: 503, times: 1000 };
  const res = await post(lead());
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  // contact lookup: 1 + 2 retries, cart GET: 1 + 2 retries; nothing more.
  assert.equal(world.mcCalls().length, 6);
  assert.notEqual(JSON.parse(onlyCustomer().metadata.mc_cart).st, "open");

  world.mc.fail = null;
  await post(lead());
  assert.equal(Object.keys(world.mc.carts).length, 1);
});

test("Mailchimp timeout: checkout still succeeds", async () => {
  world.mc.hang = true;
  const started = Date.now();
  const res = await post(lead());
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.ok(Date.now() - started < 5000);
  assert.ok(logs.events().some((e) => e.event === "mailchimp.network_error" && /timeout/.test(e.error)));
});

test("Mailchimp 400 (not retryable): one attempt per call, checkout still succeeds", async () => {
  world.mc.fail = { status: 400, times: 1000 };
  const res = await post(lead());
  assert.equal(res.body.ok, true);
  assert.equal(world.mcCalls().length, 2);   // contact lookup once, cart GET once: no retries
});

test("flag off: no outbound Mailchimp call at all, the would-be request is logged", async () => {
  process.env.MAILCHIMP_CART_SYNC_ENABLED = "false";
  const res = await post(lead());
  assert.equal(res.body.ok, true);
  assert.equal(world.mcCalls().length, 0);
  const dry = logs.events().filter((e) => e.event === "mailchimp.dry_run");
  assert.ok(dry.length >= 2);
  assert.ok(!logs.lines.join("\n").includes("jane@example.com"), "email leaked into the dry-run log");
  assert.ok(!logs.lines.join("\n").includes("8189252467"), "phone leaked into the dry-run log");
  assert.ok(!logs.lines.join("\n").includes(onlyCustomer().metadata.mc_cart_token), "cart token leaked into the log");
  // The lead and its token are still saved, so turning the flag on later just works.
  assert.match(onlyCustomer().metadata.mc_cart_token, /^[A-Za-z0-9_-]{22}$/);
});

test("flag unset defaults to off", async () => {
  delete process.env.MAILCHIMP_CART_SYNC_ENABLED;
  await post(lead());
  assert.equal(world.mcCalls().length, 0);
});

test("test allowlist: only listed emails/phones are synced", async () => {
  process.env.MAILCHIMP_TEST_ALLOWLIST = "me@example.com, +15550001111";
  await post(lead());
  assert.equal(world.mcCalls().length, 0);
  await post(lead({ email: "me@example.com" }));
  assert.ok(world.mcCalls().length > 0);
});

test("staff phone sign-up (no_cart_sync): lead saved as before, no cart, no token", async () => {
  await post({ email: "jane@example.com", first_name: "Jane", plan: "monthly", bins: 2, no_cart_sync: true });
  assert.equal(world.mcCalls().length, 0);
  assert.equal(onlyCustomer().metadata.signup_status, "incomplete");
  assert.equal(onlyCustomer().metadata.mc_cart_token, undefined);
});

test("a real customer (not a lead) is never touched", async () => {
  world.addCustomer({ email: "jane@example.com", metadata: { source: "cleanbins360-signup", signup_status: "complete" } });
  const res = await post(lead());
  assert.equal(res.body.status, "not_a_lead");
  assert.equal(world.mcCalls().length, 0);
});

test("resume: a valid link returns plan, bins, first name and email only", async () => {
  await post(lead());
  const token = onlyCustomer().metadata.mc_cart_token;
  const res = await post({ action: "resume", cart: token });
  assert.deepEqual(res.body, { ok: true, plan: "monthly", bins: 3, first_name: "Jane", email: "jane@example.com" });
});

test("resume: malformed, unknown, expired and completed links are refused", async () => {
  assert.equal((await post({ action: "resume", cart: "../../etc" })).body.status, "invalid");
  assert.equal((await post({ action: "resume", cart: "A".repeat(22) })).body.status, "expired");

  await post(lead());
  const c = onlyCustomer();
  const token = c.metadata.mc_cart_token;
  const cart = JSON.parse(c.metadata.mc_cart);
  c.metadata.mc_cart = JSON.stringify(Object.assign({}, cart, { at: cart.at - 31 * 86400 }));
  assert.equal((await post({ action: "resume", cart: token })).body.status, "expired");

  c.metadata.mc_cart = JSON.stringify(cart);
  c.metadata.signup_status = "complete";
  assert.equal((await post({ action: "resume", cart: token })).body.status, "expired");
});
