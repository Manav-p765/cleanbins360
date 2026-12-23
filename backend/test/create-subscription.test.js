import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { baseEnv, createWorld, install, captureLogs, mkReq, mkRes } from "./helpers.js";

const ENV = { AUTH_SECRET: "test-auth-secret", STRIPE_PROD_MONTHLY: "prod_m", STRIPE_PROD_QUARTERLY: "prod_q" };
baseEnv(ENV);
const { default: createSubscription } = await import("../api/create-subscription.js");
const { makeStaffToken } = await import("../lib/auth.js");

const TOKEN = "CartCartCartCartCart_-";
let world, logs, lead;
beforeEach(() => {
  baseEnv(ENV);
  world = createWorld();
  install(world);
  logs = captureLogs();
  lead = world.addCustomer({
    email: "jane@example.com",
    metadata: {
      source: "cleanbins360-signup", signup_status: "incomplete", plan: "monthly", bins: "2",
      mc_cart_token: TOKEN, mc_cart: JSON.stringify({ at: Math.floor(Date.now() / 1000), st: "open", sig: "x", cp: 0 }),
    },
  });
  world.mc.carts[TOKEN] = { id: TOKEN, lines: [] };
});
afterEach(() => logs.restore());

const signup = (extra) => Object.assign({
  plan: "monthly", bins: 2, payment_method_id: "pm_card_visa", email: "jane@example.com",
  first_name: "Jane", last_name: "Doe", phone: "8189252467", password: "hunter22",
  service_address: "1 Oak St", service_city: "Thousand Oaks", service_zip: "91361",
}, extra || {});

test("checkout succeeds while Mailchimp returns 5xx, and the payment carries the cart id", async () => {
  world.mc.fail = { status: 503, times: 1000 };
  const res = mkRes();
  await createSubscription(mkReq({ body: signup() }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.equal(world.stripe.paymentIntents.length, 1);
  assert.equal(world.stripe.paymentIntents[0].metadata.mc_cart_id, TOKEN);
  assert.equal(world.stripe.paymentIntents[0].metadata.kind, "first_service");
  // Paying does NOT delete the cart here: only the verified webhook does that.
  assert.ok(!world.mcCalls().some((c) => c.method === "DELETE"));
});

test("checkout times out against Mailchimp and still succeeds", async () => {
  world.mc.hang = true;
  // AbortSignal.timeout's timer doesn't hold the event loop open (in production the pending
  // HTTP request does), so keep the loop alive for the length of this test.
  const keepAlive = setInterval(() => {}, 50);
  const res = mkRes();
  const started = Date.now();
  try { await createSubscription(mkReq({ body: signup() }), res); }
  finally { clearInterval(keepAlive); }
  assert.equal(res.body.ok, true);
  assert.ok(Date.now() - started < 5000);
});

test("the cart id comes from our lead record, never from the browser", async () => {
  const res = mkRes();
  await createSubscription(mkReq({ body: signup({ mc_cart_id: "SomeoneElsesCartId1234" }) }), res);
  assert.equal(world.stripe.paymentIntents[0].metadata.mc_cart_id, TOKEN);
});

test("staff sign-up with a scheduled start (no payment) closes the abandoned cart", async () => {
  const start = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const res = mkRes();
  await createSubscription(mkReq({ body: signup({ phone_signup: true, start_date: start, password: "", staff_token: makeStaffToken() }) }), res);
  assert.equal(res.body.ok, true, JSON.stringify(res.body));
  assert.equal(world.stripe.paymentIntents.length, 0);
  assert.equal(world.mc.carts[TOKEN], undefined);
  const m = world.stripe.customers[lead.id].metadata;
  assert.equal(m.mc_cart_token, undefined);
  assert.equal(JSON.parse(m.mc_cart).st, "converted");
});
