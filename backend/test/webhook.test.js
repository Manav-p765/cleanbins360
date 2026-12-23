import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { baseEnv, createWorld, install, captureLogs, mkReq, mkRes, mkRawReq } from "./helpers.js";

const SECRET = "whsec_test_secret";
const ENV = { STRIPE_WEBHOOK_SECRET: SECRET, UPSTASH_REDIS_REST_URL: "https://upstash.test", UPSTASH_REDIS_REST_TOKEN: "t" };
baseEnv(ENV);
const { default: webhook } = await import("../api/webhook.js");
const { default: trackLead } = await import("../api/track-lead.js");
const { signStripePayload } = await import("../lib/stripe-signature.js");

const TOKEN = "Tok3nTok3nTok3nTok3n_-";
let world, logs, cust;
beforeEach(() => {
  baseEnv(ENV);
  world = createWorld();
  world.opts.upstash = true;
  install(world);
  logs = captureLogs();
  // A lead mid-checkout: open Mailchimp cart, then marked complete by create-subscription.
  cust = world.addCustomer({
    email: "jane@example.com",
    metadata: {
      source: "cleanbins360-signup", signup_status: "complete", plan: "monthly", bins: "3",
      mc_cart_token: TOKEN, mc_cart: JSON.stringify({ at: Math.floor(Date.now() / 1000) - 60, st: "open", sig: "x", cp: 1 }),
    },
  });
  world.mc.carts[TOKEN] = { id: TOKEN, lines: [] };
});
afterEach(() => logs.restore());

function piEvent(id, md, extra) {
  return Object.assign({
    id, type: "payment_intent.succeeded", created: 1766400000,
    data: { object: { id: "pi_1", object: "payment_intent", customer: cust.id, amount: 6000, amount_received: 6000, metadata: md || { mc_cart_id: TOKEN, kind: "first_service" } } },
  }, extra || {});
}
async function deliver(event, opts) {
  const o = opts || {};
  const raw = JSON.stringify(event);
  const headers = o.unsigned ? {} : { "stripe-signature": o.signature || signStripePayload(raw, o.secret || SECRET) };
  const res = mkRes();
  await webhook(mkRawReq(raw, headers), res);
  return res;
}

test("paid before the reminder: cart deleted, link invalidated, conversion recorded", async () => {
  const res = await deliver(piEvent("evt_paid"));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.cart.ok, true);
  assert.ok(world.mcCalls().some((c) => c.method === "DELETE" && c.url.endsWith("/ecommerce/stores/cb360-test/carts/" + TOKEN)));
  assert.equal(world.mc.carts[TOKEN], undefined);

  const m = world.stripe.customers[cust.id].metadata;
  assert.equal(m.mc_cart_token, undefined, "recovery token still present");
  assert.equal(JSON.parse(m.mc_cart).st, "converted");
  assert.deepEqual(JSON.parse(m.mc_converted), { at: 1766400000, amount: 60, via: "payment_intent.succeeded" });
  assert.ok(Object.keys(m).length <= 50);

  // The recovery link no longer opens anything.
  const r = mkRes();
  await trackLead(mkReq({ body: { action: "resume", cart: TOKEN } }), r);
  assert.equal(r.body.ok, false);
});

test("duplicate delivery of the same event is a no-op", async () => {
  await deliver(piEvent("evt_dup"));
  const n = world.calls.length;
  const res = await deliver(piEvent("evt_dup"));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.duplicate, true);
  assert.equal(world.calls.length - n, 2, "expected only the idempotency SET NX + GET");
  assert.ok(world.calls.slice(n).every((c) => c.url.startsWith("https://upstash.test")));
});

test("a second, different success event for the same cart changes nothing (404 counts as deleted)", async () => {
  await deliver(piEvent("evt_a"));
  const converted = world.stripe.customers[cust.id].metadata.mc_converted;
  const res = await deliver(piEvent("evt_b", { mc_cart_id: TOKEN, kind: "first_service" }, { created: 1766409999 }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.cart.ok, true);
  assert.equal(world.stripe.customers[cust.id].metadata.mc_converted, converted, "conversion overwritten");
});

test("cart edit arriving after payment (out of order) cannot re-create the cart", async () => {
  await deliver(piEvent("evt_paid2"));
  // Even if the record looked like a lead again, the converted cart is never touched.
  world.stripe.customers[cust.id].metadata.signup_status = "incomplete";
  const n = world.mcCalls().length;
  const r = mkRes();
  await trackLead(mkReq({ body: { email: "jane@example.com", first_name: "Jane", plan: "monthly", bins: 4, phone: "8189252467", sms: true, sms_consent_version: "2026-12-cart-v2" } }), r);
  assert.equal(r.body.ok, true);
  assert.equal(world.mcCalls().length, n);
  assert.equal(Object.keys(world.mc.carts).length, 0);
});

test("Mailchimp down during delete: 500 so Stripe retries, and the retry succeeds", async () => {
  world.mc.fail = { status: 503, times: 1000 };
  const res = await deliver(piEvent("evt_retry"));
  assert.equal(res.statusCode, 500);
  assert.equal(world.kv["stripe_evt:evt_retry"], undefined, "claim not released");
  assert.equal(world.stripe.customers[cust.id].metadata.mc_cart_token, TOKEN, "token cleared although the cart still exists");

  world.mc.fail = null;
  const again = await deliver(piEvent("evt_retry"));
  assert.equal(again.statusCode, 200);
  assert.equal(world.mc.carts[TOKEN], undefined);
  assert.equal(world.kv["stripe_evt:evt_retry"], "done");

  // A later duplicate of the same event: no Mailchimp or Stripe call at all.
  const n = world.calls.length;
  const dup = await deliver(piEvent("evt_retry"));
  assert.equal(dup.statusCode, 200);
  assert.equal(dup.body.duplicate, true);
  assert.ok(world.calls.slice(n).every((c) => c.url.startsWith("https://upstash.test")));
});

test("a redelivery while the first attempt is still running gets 409 (Stripe retries later)", async () => {
  world.kv["stripe_evt:evt_busy"] = "processing";
  const res = await deliver(piEvent("evt_busy"));
  assert.equal(res.statusCode, 409);
  assert.equal(world.mcCalls().length, 0);
});

test("payment also deletes carts of retired tokens; a failure there means retry", async () => {
  const OLD = "OldOldOldOldOldOldOld_";
  world.mc.carts[OLD] = { id: OLD, lines: [] };
  const m = world.stripe.customers[cust.id].metadata;
  m.mc_cart = JSON.stringify(Object.assign(JSON.parse(m.mc_cart), { pd: [OLD] }));
  const res = await deliver(piEvent("evt_pd"));
  assert.equal(res.statusCode, 200);
  assert.equal(world.mc.carts[OLD], undefined);
  assert.equal(world.mc.carts[TOKEN], undefined);
  assert.deepEqual(JSON.parse(world.stripe.customers[cust.id].metadata.mc_cart).pd, []);
});

test("bad or missing signature is rejected with no side effects", async () => {
  const bad = await deliver(piEvent("evt_bad"), { secret: "whsec_wrong" });
  assert.equal(bad.statusCode, 400);
  const none = await deliver(piEvent("evt_none"), { unsigned: true });
  assert.equal(none.statusCode, 400);
  assert.equal(world.mcCalls().length, 0);
  assert.ok(world.mc.carts[TOKEN]);
  assert.equal(world.stripe.customers[cust.id].metadata.mc_cart_token, TOKEN);
});

test("no STRIPE_WEBHOOK_SECRET: falls back to re-fetching the event, with a warning", async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  const ev = piEvent("evt_refetch");
  world.stripe.events.evt_refetch = ev;
  const res = await deliver({ id: "evt_refetch", type: "forged.type" }, { unsigned: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.type, "payment_intent.succeeded");     // the re-fetched event, not the body
  assert.equal(world.mc.carts[TOKEN], undefined);
  assert.ok(logs.events().some((e) => e.event === "webhook.signature_not_verified" && e.level === "warn"));

  // And a forged id is still refused.
  const forged = await deliver({ id: "evt_forged" }, { unsigned: true });
  assert.equal(forged.statusCode, 400);
});

test("flag off: no Mailchimp call from the webhook", async () => {
  process.env.MAILCHIMP_CART_SYNC_ENABLED = "false";
  const res = await deliver(piEvent("evt_flagoff"));
  assert.equal(res.statusCode, 200);
  assert.equal(world.mcCalls().length, 0);
  assert.ok(logs.events().some((e) => e.event === "mailchimp.dry_run" && e.method === "DELETE"));
});

test("payments that are not a sign-up's first charge are ignored", async () => {
  const res = await deliver(piEvent("evt_other", { kind: "one_time_charge" }));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.cart.skipped, "not a sign-up payment");
  assert.equal(world.mcCalls().length, 0);
  assert.ok(world.mc.carts[TOKEN]);
});

test("existing events still work and are de-duplicated too", async () => {
  const other = world.addCustomer({ email: "x@example.com", metadata: {} });   // not ours: no emails
  const ev = { id: "evt_cancel", type: "customer.subscription.deleted", data: { object: { id: "sub_1", customer: other.id, metadata: { internal_change: "1" } } } };
  const res = await deliver(ev);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.mailchimp.skipped, "internal change, not a cancellation");
  const dup = await deliver(ev);
  assert.equal(dup.body.duplicate, true);
});
