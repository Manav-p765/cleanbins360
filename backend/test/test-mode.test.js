// Preview shares real credentials with Production, so with a sandbox Stripe key nothing may
// reach Shopify, Workiz, Zapier, the owner's inbox or Google Ads. Every case also runs with a
// live-style key (over the same fake fetch), to prove Production still sends.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { baseEnv, createWorld, install, captureLogs, mkReq, mkRes, mkRawReq } from "./helpers.js";

const HOOK = "https://hooks.zapier.com/hooks/catch/1/deal/";
const ENV = {
  AUTH_SECRET: "test-auth-secret", STRIPE_PROD_MONTHLY: "prod_m", STRIPE_WEBHOOK_SECRET: "whsec_t",
  SHOPIFY_STORE: "shop.test", SHOPIFY_ADMIN_TOKEN: "t", WORKIZ_API_KEY: "wk", ZAPIER_DEAL_HOOK_URL: HOOK,
  RESEND_API_KEY: "re_t", OWNER_ALERT_EMAIL: "owner@example.com", STRIPE_PORTAL_CONFIG: "bpc_live",
  UPSTASH_REDIS_REST_URL: "https://upstash.test", UPSTASH_REDIS_REST_TOKEN: "t",
};
baseEnv(ENV);
const { default: createSubscription } = await import("../api/create-subscription.js");
const { default: webhook } = await import("../api/webhook.js");
const { default: admin } = await import("../api/admin.js");
const { default: portal } = await import("../api/portal-session.js");
const { signStripePayload } = await import("../lib/stripe-signature.js");
const { makeAdminSession, makeSession } = await import("../lib/auth.js");
const { workizConfigured } = await import("../lib/workiz-api.js");
const { alertOwnerGiftSold } = await import("../lib/gift.js");
const { declineEstimate } = await import("../lib/estimates.js");
const { rateLimit } = await import("../lib/ratelimit.js");
const { claim, complete, release } = await import("../lib/idempotency.js");

let world, logs;
beforeEach(() => {
  baseEnv(ENV);
  world = createWorld();
  world.opts.upstash = true;
  install(world);
  logs = captureLogs();
});
afterEach(() => logs.restore());

const useKey = (live) => { process.env.STRIPE_SECRET_KEY = live ? "sk_live_dummy" : "sk_test_dummy"; };
const callsTo = (s) => world.calls.filter((c) => c.url.includes(s));
const skipped = (effect) => logs.events().some((l) => l.event === "side_effect.skipped" && l.effect === effect && l.message === "skipped (test mode)");
const ownerMails = () => callsTo("api.resend.com").filter((c) => c.body.includes("owner@example.com"));

for (const live of [false, true]) {
  const mode = live ? "live key: still runs - " : "test key: skipped - ";

  test(mode + "Shopify customer creation", async () => {
    useKey(live);
    const res = mkRes();
    await createSubscription(mkReq({ body: {
      plan: "monthly", bins: 2, payment_method_id: "pm_card_visa", email: "new@example.com", first_name: "N", last_name: "C",
      phone: "8189252467", password: "hunter22", service_address: "1 Oak St", service_city: "Thousand Oaks", service_zip: "91361",
    } }), res);
    assert.equal(res.body.ok, true, JSON.stringify(res.body));
    assert.equal(callsTo("shop.test/admin").filter((c) => c.url.includes("customers")).length > 0, live);
    assert.equal(skipped("shopify customer"), !live);
  });

  test(mode + "Workiz", () => {
    useKey(live);
    assert.equal(workizConfigured(), live);
    assert.equal(skipped("workiz"), !live);
  });

  test(mode + "Zapier deal hook", async () => {
    useKey(live);
    const res = mkRes();
    await admin(mkReq({
      headers: { cookie: "cb_admin=" + encodeURIComponent(makeAdminSession()) },
      body: { action: "deal_create", campaign: "school-auction", name: "Dee Buyer", email: "dee@example.com", phone: "8189252467",
        address: "1 Oak St, Thousand Oaks, CA 91361", bins: "2", deal_date: "2026-12-20" },
    }), res);
    assert.match(decodeURIComponent(res.headers.Location || ""), /ok=Added Dee Buyer/);
    assert.equal(callsTo("hooks.zapier.com").length, live ? 1 : 0);
    assert.equal(skipped("zapier deal hook"), !live);
  });

  test(mode + "owner alert emails (failed payment, gift sold, estimate declined)", async () => {
    useKey(live);
    const c = world.addCustomer({ email: "x@example.com", metadata: {} });
    const raw = JSON.stringify({ id: "evt_f", type: "invoice.payment_failed", data: { object: { id: "in_1", customer: c.id, amount_due: 4500 } } });
    const res = mkRes();
    await webhook(mkRawReq(raw, { "stripe-signature": signStripePayload(raw, "whsec_t") }), res);
    assert.equal(res.body.received, true);
    assert.notEqual(res.body.handled, false);
    assert.equal(ownerMails().length, live ? 1 : 0, "webhook");

    await alertOwnerGiftSold({ amount: 5000, metadata: {} }, true);
    assert.equal(ownerMails().length, live ? 2 : 0, "gift");

    // The shared fake has no invoices, so serve one estimate here.
    const inner = globalThis.fetch;
    globalThis.fetch = (url, init) => String(url).includes("/v1/invoices/in_est")
      ? Promise.resolve(new Response(JSON.stringify({ id: "in_est", customer: c.id, status: "draft", metadata: { cb_estimate: "1" }, lines: { data: [] } })))
      : inner(url, init);
    await declineEstimate("in_est", "no");
    assert.equal(ownerMails().length, live ? 3 : 0, "estimate");
    assert.equal(skipped("owner alert email"), !live);
  });

  test(mode + "live portal configuration, and an error still lands on the dashboard", async () => {
    useKey(live);
    const res = mkRes();
    await portal(mkReq({ method: "GET", headers: { host: "b.test", cookie: "cb_session=" + encodeURIComponent(makeSession("cus_1")) } }), res);
    const call = callsTo("billing_portal/sessions")[0];
    assert.equal(call.body.includes("configuration=bpc_live"), live);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.Location, "https://b.test/api/dashboard");   // the fake Stripe rejects it
  });

  test(mode + "Google Ads sign-up conversion", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const js = fs.readFileSync(path.join(here, "../../theme/snippets/cb360-ads-conversions.liquid"), "utf8").replace(/<\/?script>/g, "");
    const sent = [];
    let onChange = null, done = false;
    const root = { getAttribute: () => (live ? "pk_live_x" : "pk_test_x"), querySelector: (s) => (s === ".signup__done" && done ? {} : null) };
    const window = { gtag: (...a) => sent.push(a) };
    vm.runInNewContext(js, {
      window, console: { log() {} },
      document: { addEventListener() {}, querySelector: () => root, getElementById: () => null },
      MutationObserver: class { constructor(f) { onChange = f; } observe() {} disconnect() {} },
    });
    done = true;
    if (onChange) onChange();
    assert.equal(sent.filter((a) => a[0] === "event" && a[1] === "conversion").length, live ? 1 : 0);
  });
}

test("Upstash keys: prefixed everywhere but Production, unchanged there", async () => {
  for (const [env, prefix] of [["production", ""], ["preview", "preview:"], [undefined, "preview:"]]) {
    if (env) process.env.VERCEL_ENV = env; else delete process.env.VERCEL_ENV;
    for (const k of Object.keys(world.kv)) delete world.kv[k];
    world.calls.length = 0;
    await rateLimit("signup:1.2.3.4", 5, 60);
    assert.equal(await claim("evt_1"), "claimed");
    await complete("evt_1");
    assert.equal(await claim("evt_1"), "done");
    assert.deepEqual(Object.keys(world.kv).sort(), [prefix + "rl:signup:1.2.3.4", prefix + "stripe_evt:evt_1"].sort());
    assert.ok(callsTo("/expire/" + encodeURIComponent(prefix + "rl:signup:1.2.3.4")).length, "expiry set on the same key");
    await release("evt_1");
    assert.equal(world.kv[prefix + "stripe_evt:evt_1"], undefined);
  }
});
