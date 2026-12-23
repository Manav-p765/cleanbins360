// One-time Mailchimp e-commerce setup for the abandoned-cart SMS flow. Idempotent: safe to
// run again (it creates what is missing and updates products in place). Run it by hand,
// never on boot.
//
//   node --env-file=backend/.env scripts/mailchimp-setup-store.mjs            # preview only
//   node --env-file=backend/.env scripts/mailchimp-setup-store.mjs --apply    # make the changes
//
// Needs MAILCHIMP_API_KEY, MAILCHIMP_AUDIENCE_ID (or MAILCHIMP_LIST_ID), MAILCHIMP_STORE_ID.
// Optional: MAILCHIMP_STORE_DOMAIN (defaults to the host of SITE_ORIGIN), and the Shopify vars
// so variant prices come from the live theme settings (otherwise the code's default prices).
//
// What it does:
//   1. Creates store MAILCHIMP_STORE_ID linked to the audience (list_id), USD, domain set.
//      If the store exists with a DIFFERENT audience it stops: Mailchimp can't change that.
//   2. Creates or updates one product per plan (id = plan key) with one variant (same id),
//      priced at the plan's 2-bin price. Cart lines carry the real price for the bin count.
//
// It never touches the audience's contacts, automations or campaigns.
import { mailchimpConfig, mailchimpRequest } from "../backend/lib/mailchimp-client.js";
import { PLANS, PLAN_KEYS } from "../backend/lib/catalog.js";
import { getPricing, priceCents } from "../backend/lib/stripe.js";
import { SITE_ORIGIN } from "../backend/lib/site.js";

const APPLY = process.argv.includes("--apply");
const cfg = mailchimpConfig();
const missing = [["MAILCHIMP_API_KEY", cfg.apiKey], ["MAILCHIMP_AUDIENCE_ID", cfg.audienceId], ["MAILCHIMP_STORE_ID", cfg.storeId], ["server prefix", cfg.prefix]]
  .filter(([, v]) => !v).map(([k]) => k);
if (missing.length) { console.error("Missing: " + missing.join(", ")); process.exit(1); }

const domain = String(process.env.MAILCHIMP_STORE_DOMAIN || new URL(SITE_ORIGIN).host);
const call = (method, path, body, opts) => mailchimpRequest(method, path, body, Object.assign({ ignoreFlag: true }, opts || {}));

console.log((APPLY ? "APPLYING" : "PREVIEW (add --apply to make changes)") + " — store " + cfg.storeId + " on " + cfg.prefix);

// ---- 1) Store ----
const store = await call("GET", "ecommerce/stores/" + cfg.storeId, null, { allow404: true });
if (store.notFound) {
  const body = { id: cfg.storeId, list_id: cfg.audienceId, name: "Clean Bins 360", platform: "Custom", domain, currency_code: "USD", money_format: "$", timezone: "America/Los_Angeles" };
  if (APPLY) { await call("POST", "ecommerce/stores", body); console.log("created store", cfg.storeId); }
  else console.log("would create store:", JSON.stringify(body));
} else {
  const s = store.data || {};
  if (s.list_id && s.list_id !== cfg.audienceId) {
    console.error("Store " + cfg.storeId + " is linked to audience " + s.list_id + ", not " + cfg.audienceId + ". A store's audience can't be changed: use a new MAILCHIMP_STORE_ID.");
    process.exit(1);
  }
  console.log("store exists:", cfg.storeId, "(audience " + s.list_id + ", currency " + s.currency_code + ", domain " + (s.domain || "-") + ")");
}

// ---- 2) Products: one per plan, one variant each ----
const pricing = await getPricing();
for (const plan of PLAN_KEYS) {
  const price = priceCents(plan, 2, pricing) / 100;
  const body = { id: plan, title: PLANS[plan], url: SITE_ORIGIN + "/pages/signup", variants: [{ id: plan, title: PLANS[plan], price }] };
  if (APPLY) {
    // PUT is Mailchimp's "Create or update product": creates it, or brings it up to date.
    await call("PUT", "ecommerce/stores/" + cfg.storeId + "/products/" + plan, body);
    console.log("product ready:", plan, "$" + price);
  } else {
    console.log("would create/update product:", JSON.stringify(body));
  }
}
console.log(APPLY ? "Done." : "Preview complete. Nothing was changed.");
