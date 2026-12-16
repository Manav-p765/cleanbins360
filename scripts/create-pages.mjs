// Creates the Clean Bins 360 content pages via Shopify Admin API.
// SECURITY: reads the token from .env (gitignored) — never hardcode it here.
// Run:  node --env-file=.env scripts/create-pages.mjs
const token = process.env.SHOPIFY_ADMIN_TOKEN || process.env.CB_TOKEN;
if (!token) { console.error("Missing SHOPIFY_ADMIN_TOKEN. Run: node --env-file=.env scripts/create-pages.mjs"); process.exit(1); }

const store = process.env.SHOPIFY_STORE || process.env.CB_STORE || "clean-bins-360.myshopify.com";
const hdr = { "X-Shopify-Access-Token": token, "Content-Type": "application/json" };

const pages = [
  ["residential-trash-bin-cleaning", "Residential Trash Bin Cleaning"],
  ["pressure-washing", "Pressure Washing"],
  ["junk-removal", "Junk Removal"],
  ["dumpster-rentals", "Dumpster Rentals"],
  ["faq", "FAQ"],
  ["contact-us", "Contact Us"],
  ["about-us", "About Us"],
  ["signup", "Sign Up"],
  ["account", "My Account"],
];

const versions = ["2025-07", "2025-04", "2025-10", "2025-01", "2026-01", "2024-10"];

(async () => {
  let api = null;
  for (const v of versions) {
    try {
      const r = await fetch(`https://${store}/admin/api/${v}/shop.json`, { headers: hdr });
      if (r.ok) { api = v; break; }
      if (r.status === 401) { console.error("TOKEN INVALID (401) — check the token/scopes."); process.exit(1); }
    } catch {}
  }
  if (!api) { console.error("No working API version found."); process.exit(1); }
  const base = `https://${store}/admin/api/${api}`;
  console.log("API version:", api);

  const existing = {};
  const gr = await fetch(`${base}/pages.json?limit=250&fields=id,handle`, { headers: hdr });
  if (gr.ok) { const j = await gr.json(); for (const p of j.pages) existing[p.handle] = p.id; }

  for (const [handle, title] of pages) {
    if (existing[handle]) { console.log(`exists : /pages/${handle} (id ${existing[handle]})`); continue; }
    const res = await fetch(`${base}/pages.json`, {
      method: "POST", headers: hdr,
      body: JSON.stringify({ page: { title, handle, template_suffix: handle, body_html: "", published: true } }),
    });
    if (res.ok) { const j = await res.json(); console.log(`created: /pages/${j.page.handle}  -> template page.${j.page.template_suffix}`); }
    else { console.log(`FAIL   : ${handle} (${res.status}) ${await res.text()}`); }
  }
})();
