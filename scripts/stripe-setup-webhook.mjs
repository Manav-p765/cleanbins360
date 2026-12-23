// Registers (or updates) a Stripe webhook endpoint. Idempotent: reuses the endpoint if the URL exists.
//
//   node --env-file=backend/.env scripts/stripe-setup-webhook.mjs <endpoint-url>            # preview
//   node --env-file=backend/.env scripts/stripe-setup-webhook.mjs <endpoint-url> --apply    # do it
//
// The URL is required (no default), so a Preview run can never touch the Production endpoint.
// Refuses a live key unless --live is also passed.
// On CREATE, Stripe returns the signing secret once: it is NOT printed. Copy it from the
// Dashboard (Developers > Webhooks > endpoint > Signing secret) into STRIPE_WEBHOOK_SECRET.
const SK = process.env.STRIPE_SECRET_KEY || "";
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const LIVE_OK = args.includes("--live");
const URL = args.find((a) => /^https:\/\//.test(a));

if (!SK) { console.error("Missing STRIPE_SECRET_KEY"); process.exit(1); }
if (!URL) { console.error("Usage: stripe-setup-webhook.mjs <https://…/api/webhook> [--apply] [--live]"); process.exit(1); }
if (/^(sk|rk)_live_/.test(SK) && !LIVE_OK) { console.error("Refusing: live Stripe key. Pass --live only for Production."); process.exit(1); }

// payment_intent.succeeded closes the Mailchimp abandoned cart when a sign-up is paid
// (including after 3-D Secure).
const EVENTS = ["invoice.payment_failed", "invoice.payment_succeeded", "customer.subscription.deleted", "customer.subscription.updated", "payment_intent.succeeded"];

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

// The URL may carry a secret (x-vercel-protection-bypass): print it with every query value masked.
const shownUrl = URL.replace(/([?&][^=&#]+=)[^&#]*/g, "$1***");

(async () => {
  console.log("mode:", /_test_/.test(SK) ? "TEST" : "LIVE", "| url:", shownUrl, "|", APPLY ? "APPLYING" : "PREVIEW (add --apply)");
  const existing = await stripe("webhook_endpoints?limit=100");
  const found = (existing.data || []).find((e) => e.url === URL);
  const params = { url: URL };
  EVENTS.forEach((e, i) => { params["enabled_events[" + i + "]"] = e; });
  if (!APPLY) {
    console.log(found ? "would update endpoint " + found.id : "would create a new endpoint");
    console.log("events:", EVENTS.join(", "));
    return;
  }
  if (found) {
    const up = await stripe("webhook_endpoints/" + found.id, "POST", params);
    console.log("updated webhook endpoint:", up.id);
  } else {
    const created = await stripe("webhook_endpoints", "POST", params);
    console.log("created webhook endpoint:", created.id, "(signing secret not printed: copy it from the Dashboard)");
  }
  console.log("events:", EVENTS.join(", "));
})().catch((e) => { console.error(e.message); process.exit(1); });
