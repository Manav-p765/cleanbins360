// Verifies the Stripe secret key and creates the 3 Clean Bins 360 products (test mode).
// Run: node --env-file=.env scripts/stripe-setup-products.mjs
// Pricing is computed per-signup (varies by bin count), so we create Products only —
// Prices are created inline (price_data) at subscription time.
const KEY = process.env.STRIPE_SECRET_KEY;
if (!KEY || !KEY.startsWith("sk_")) { console.error("Missing/invalid STRIPE_SECRET_KEY"); process.exit(1); }

async function stripe(path, method = "GET", body) {
  const res = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/x-www-form-urlencoded" },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ? json.error.message : JSON.stringify(json));
  return json;
}

const PRODUCTS = [
  { key: "monthly", name: "Monthly Bin Cleaning", desc: "Residential trash bin cleaning — billed monthly (6-month minimum)." },
  { key: "quarterly", name: "Quarterly Bin Cleaning", desc: "Residential trash bin cleaning — billed every 3 months (4-quarter minimum)." },
  { key: "ondemand", name: "On Demand Bin Cleaning", desc: "One-time residential trash bin cleaning." },
];

(async () => {
  // verify key
  const acct = await stripe("account");
  console.log("Connected to Stripe account:", acct.id, acct.email || "");

  // find existing CB360 products
  const existing = await stripe("products?limit=100");
  const byMeta = {};
  for (const p of existing.data) if (p.metadata && p.metadata.cb360_plan) byMeta[p.metadata.cb360_plan] = p.id;

  for (const pr of PRODUCTS) {
    if (byMeta[pr.key]) { console.log(`exists : ${pr.key} -> ${byMeta[pr.key]}`); continue; }
    const created = await stripe("products", "POST", {
      name: pr.name,
      description: pr.desc,
      "metadata[cb360_plan]": pr.key,
    });
    console.log(`created: ${pr.key} -> ${created.id}`);
  }
  console.log("Done. Products ready (prices generated per-signup via price_data).");
})();
