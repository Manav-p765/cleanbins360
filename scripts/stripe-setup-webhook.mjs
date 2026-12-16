// Registers the Stripe webhook endpoint (idempotent — reuses if the URL already exists).
// Run: node --env-file=.env scripts/stripe-setup-webhook.mjs
const SK = process.env.STRIPE_SECRET_KEY;
if (!SK) { console.error("Missing STRIPE_SECRET_KEY"); process.exit(1); }
const URL = "https://cleanbins360.vercel.app/api/webhook";
const EVENTS = ["invoice.payment_failed", "invoice.payment_succeeded", "customer.subscription.deleted", "customer.subscription.updated"];

async function stripe(path, method = "GET", params) {
  const res = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + SK, "Content-Type": "application/x-www-form-urlencoded" },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ? json.error.message : "Stripe error");
  return json;
}

(async () => {
  const existing = await stripe("webhook_endpoints?limit=100");
  const found = (existing.data || []).find((e) => e.url === URL);
  const params = {};
  EVENTS.forEach((e, i) => { params["enabled_events[" + i + "]"] = e; });
  if (found) {
    params.url = URL;
    const up = await stripe("webhook_endpoints/" + found.id, "POST", params);
    console.log("updated webhook endpoint:", up.id, "→", up.url);
  } else {
    params.url = URL;
    const created = await stripe("webhook_endpoints", "POST", params);
    console.log("created webhook endpoint:", created.id, "→", created.url);
  }
  console.log("events:", EVENTS.join(", "));
})();
