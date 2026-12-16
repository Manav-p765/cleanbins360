// Tiny Stripe REST helper (no SDK dependency) + shared pricing/anchor logic.
const SECRET = process.env.STRIPE_SECRET_KEY;

// Flatten nested objects into Stripe's bracket form-encoding.
function encode(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const key in obj) {
    const val = obj[key];
    if (val === undefined || val === null) continue;
    const k = prefix ? `${prefix}[${key}]` : key;
    if (typeof val === "object" && !Array.isArray(val)) encode(val, k, out);
    else if (Array.isArray(val)) val.forEach((v, i) => encode({ [i]: v }, k, out));
    else out.append(k, String(val));
  }
  return out;
}

export async function stripe(path, method = "GET", body, extraHeaders) {
  const res = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers: Object.assign({
      Authorization: "Bearer " + SECRET,
      "Content-Type": "application/x-www-form-urlencoded",
    }, extraHeaders || {}),
    body: body ? encode(body).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    const e = new Error(json.error ? json.error.message : "Stripe error");
    e.stripe = json.error || json;
    throw e;
  }
  return json;
}

// ---- Pricing — editable by the client in the Shopify theme customizer ----
// Defaults mirror the current prices and are the safe fallback if the theme can't be read.
// Only used if the theme can't be read. Kept equal to the October 2026 price list so a
// Shopify outage never charges an out-of-date price.
export const DEFAULT_PRICING = {
  monthly_base: 45, monthly_additional: 15,
  bimonthly_base: 55, bimonthly_additional: 15,
  quarterly_base: 65, quarterly_additional: 15,
  biannual_base: 119, biannual_additional: 15,
  ondemand_base: 139, ondemand_additional: 30,
};

let _pxCache = null, _pxAt = 0;
async function shopifyGet(path) {
  const store = process.env.SHOPIFY_STORE, token = process.env.SHOPIFY_ADMIN_TOKEN, ver = process.env.SHOPIFY_API_VERSION || "2024-10";
  const r = await fetch("https://" + store + "/admin/api/" + ver + "/" + path, { headers: { "X-Shopify-Access-Token": token } });
  if (!r.ok) throw new Error("shopify " + r.status);
  return r.json();
}

// Reads the ONE pricing source — the theme's global settings (Customize > Theme settings > Pricing).
// Same source the homepage cards + signup form read, so everything stays in sync. Cached 5 min.
export async function getPricing() {
  if (_pxCache && Date.now() - _pxAt < 300000) return _pxCache;
  try {
    const themes = await shopifyGet("themes.json");
    const live = (themes.themes || []).find((t) => t.role === "main");
    const asset = await shopifyGet("themes/" + live.id + "/assets.json?asset[key]=config/settings_data.json");
    const data = JSON.parse(asset.asset.value);
    let s = data.current;
    if (typeof s === "string") s = (data.presets || {})[s] || {};
    s = s || {};
    const n = (v, d) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : d; };
    // monthly/quarterly per-bin are now separate; fall back to the old shared "additional_bin"
    // for any theme that hasn't split them yet, then to the default.
    _pxCache = {
      monthly_base: n(s.monthly_base, DEFAULT_PRICING.monthly_base),
      monthly_additional: n(s.monthly_additional, n(s.additional_bin, DEFAULT_PRICING.monthly_additional)),
      bimonthly_base: n(s.bimonthly_base, DEFAULT_PRICING.bimonthly_base),
      bimonthly_additional: n(s.bimonthly_additional, DEFAULT_PRICING.bimonthly_additional),
      quarterly_base: n(s.quarterly_base, DEFAULT_PRICING.quarterly_base),
      quarterly_additional: n(s.quarterly_additional, n(s.additional_bin, DEFAULT_PRICING.quarterly_additional)),
      biannual_base: n(s.biannual_base, DEFAULT_PRICING.biannual_base),
      biannual_additional: n(s.biannual_additional, DEFAULT_PRICING.biannual_additional),
      ondemand_base: n(s.ondemand_base, DEFAULT_PRICING.ondemand_base),
      ondemand_additional: n(s.ondemand_additional, DEFAULT_PRICING.ondemand_additional),
    };
    _pxAt = Date.now();
    return _pxCache;
  } catch (e) {
    return DEFAULT_PRICING; // safe: charge current prices if the theme read fails
  }
}

export function priceCents(plan, bins, p) {
  p = p || DEFAULT_PRICING;
  bins = Math.max(1, Math.min(20, parseInt(bins, 10) || 2));
  if (plan === "ondemand") return (p.ondemand_base + Math.max(0, bins - 2) * p.ondemand_additional) * 100;
  const base = { monthly: p.monthly_base, bimonthly: p.bimonthly_base, quarterly: p.quarterly_base, biannual: p.biannual_base }[plan];
  const perBin = { monthly: p.monthly_additional, bimonthly: p.bimonthly_additional, quarterly: p.quarterly_additional, biannual: p.biannual_additional }[plan];
  const b = Number(base) || p.quarterly_base || 65;
  const dollars = bins <= 2 ? b : b + (bins - 2) * (Number(perBin) || p.additional_bin || 20);
  return dollars * 100;
}

// months between renewals for each recurring plan
export function intervalCount(plan) {
  return { monthly: 1, bimonthly: 2, quarterly: 3, biannual: 6 }[plan] || 1;
}

// ---- Anchor: the 1st of the month the next service occurs in (per client billing rule) ----
export function anchorTimestamp(plan) {
  const now = new Date();
  const interval = intervalCount(plan); // months out
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + interval, 1, 12, 0, 0));
  return Math.floor(d.getTime() / 1000);
}

// Product id per plan. The 3 original plans come from env vars; the newer hidden plans
// (bi-monthly / bi-annual) are found-or-created by name and cached, so no env setup needed.
const _prodCache = {};
const PLAN_PRODUCT_NAME = {
  monthly: "Monthly Cleaning Plan", quarterly: "Quarterly Cleaning Plan", ondemand: "On Demand Cleaning",
  bimonthly: "Bi-Monthly Cleaning Plan", biannual: "Bi-Annual Cleaning Plan",
};
export async function resolveProduct(plan) {
  const envId = {
    monthly: process.env.STRIPE_PROD_MONTHLY,
    quarterly: process.env.STRIPE_PROD_QUARTERLY,
    ondemand: process.env.STRIPE_PROD_ONDEMAND,
    bimonthly: process.env.STRIPE_PROD_BIMONTHLY,
    biannual: process.env.STRIPE_PROD_BIANNUAL,
  }[plan];
  if (envId) return envId;
  if (_prodCache[plan]) return _prodCache[plan];
  const name = PLAN_PRODUCT_NAME[plan] || "Clean Bins 360 Plan";
  const list = await stripe("products?active=true&limit=100");
  const found = (list.data || []).find((x) => x.name === name);
  const id = found ? found.id : (await stripe("products", "POST", { name })).id;
  _prodCache[plan] = id;
  return id;
}

export async function findCustomerByEmail(email) {
  if (!email) return null;
  const clean = String(email).trim();
  // Exact, case-sensitive match first, so this never changes an answer it already gave.
  const list = await stripe("customers?email=" + encodeURIComponent(clean) + "&limit=1");
  if (list.data && list.data[0]) return list.data[0];
  // ONLY when that finds nothing, look again case-insensitively. Stripe's ?email= filter is
  // exact and case-sensitive, so a second record under a different capitalisation was invisible
  // here - that is how a customer who had signed up kept receiving abandoned-cart emails, and
  // the same blind spot would hide account credit from checkout. Prefer one of our own records.
  try {
    const q = encodeURIComponent("email:'" + clean.toLowerCase().replace(/'/g, "") + "'");
    const found = (await stripe("customers/search?query=" + q + "&limit=20")).data || [];
    if (!found.length) return null;
    return found.find((c) => ((c.metadata || {}).source || "") === "cleanbins360-signup") || found[0];
  } catch (e) { return null; }   // search is a bonus, never a new failure mode
}

export function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}
