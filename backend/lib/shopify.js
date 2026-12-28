// Minimal Shopify Admin API helper — used to create + link a Shopify customer at signup
// so a logged-in customer can be mapped to their Stripe subscription.
import { skipInTestMode } from "./env.js";

const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;
const STORE = process.env.SHOPIFY_STORE;
const VER = process.env.SHOPIFY_API_VERSION || "2025-07";

export function shopifyConfigured() { return Boolean(TOKEN && STORE); }

export async function shopifyAdmin(path, method = "GET", body) {
  const res = await fetch(`https://${STORE}/admin/api/${VER}/${path}`, {
    method,
    headers: { "X-Shopify-Access-Token": TOKEN, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(json.errors ? JSON.stringify(json.errors) : "Shopify error"); e.status = res.status; throw e; }
  return json;
}

export async function findOrCreateShopifyCustomer({ email, first_name, last_name, phone }) {
  if (!shopifyConfigured()) return null;
  if (skipInTestMode("shopify customer")) return null;   // null = nothing to link either
  const search = await shopifyAdmin("customers/search.json?query=" + encodeURIComponent("email:" + email), "GET");
  if (search.customers && search.customers.length) return search.customers[0];
  const created = await shopifyAdmin("customers.json", "POST", {
    customer: { email, first_name, last_name, phone, tags: "cleanbins360-signup" },
  });
  return created.customer;
}

// Two-way link: store the Stripe customer id on the Shopify customer (metafield).
export async function linkStripeOnShopify(shopifyCustomerId, stripeCustomerId) {
  return shopifyAdmin("metafields.json", "POST", {
    metafield: {
      namespace: "cb360", key: "stripe_customer_id", type: "single_line_text_field",
      value: stripeCustomerId, owner_resource: "customer", owner_id: shopifyCustomerId,
    },
  });
}

// Send the classic-account invite so the customer can set a password + log in.
export async function sendAccountInvite(shopifyCustomerId) {
  try { return await shopifyAdmin("customers/" + shopifyCustomerId + "/send_invite.json", "POST", { customer_invite: {} }); }
  catch (e) { return null; } // non-fatal (e.g. already has an account)
}
