// Creates the /pages/gift-shop page record via the Shopify Admin API.
//
// Why a script and not the Shopify admin UI: a page template cannot render without a page
// record, and the admin's "Theme template" dropdown only lists templates from the PUBLISHED
// theme. page.gift-shop.json lives in the preview theme, so "gift-shop" is not selectable
// there yet — this sets template_suffix directly.
//
// Safe to run more than once: an existing page is updated, never duplicated. The page is NOT
// added to any menu, and on the live theme (which has no gift-shop template) Shopify falls
// back to the plain page template, so a stray visitor sees only the holding text below.
//
// SECURITY: reads the token from .env (gitignored) — never hardcode it here.
// Run:  node --env-file=.env scripts/create-gift-page.mjs
const token = process.env.SHOPIFY_ADMIN_TOKEN || process.env.CB_TOKEN;
if (!token) { console.error("Missing SHOPIFY_ADMIN_TOKEN. Run: node --env-file=.env scripts/create-gift-page.mjs"); process.exit(1); }

const store = process.env.SHOPIFY_STORE || process.env.CB_STORE || "clean-bins-360.myshopify.com";
const api = process.env.SHOPIFY_API_VERSION || "2024-10";
const hdr = { "X-Shopify-Access-Token": token, "Content-Type": "application/json" };
const base = `https://${store}/admin/api/${api}`;

const PREVIEW_THEME = process.env.GIFT_PREVIEW_THEME || "190548770916";
const HANDLE = "gift-shop";
const TITLE = "The Holiday Gift Shop";
// The gift-shop template does not print page.content, so this text never appears on the page
// itself -- but Shopify feeds it to the meta description, which is what Google and any shared
// link show. While the shop was unpublished it read "on its way"; now that it is live that
// would advertise a closed shop. Kept under 160 characters so results do not truncate it.
const BODY = "<p>Prepaid gift packages for professional trash bin cleaning, plus driveway "
  + "pressure washing and dumpster rental. No subscription and no automatic renewal.</p>";

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 300) }; } };

(async () => {
  const gr = await fetch(`${base}/pages.json?handle=${HANDLE}&limit=1`, { headers: hdr });
  if (!gr.ok) { console.error(`Couldn't read pages (HTTP ${gr.status}). Check the token's scopes.`); process.exit(1); }
  const existing = ((await j(gr)).pages || [])[0];

  let page;
  if (existing) {
    const r = await fetch(`${base}/pages/${existing.id}.json`, {
      method: "PUT", headers: hdr,
      body: JSON.stringify({ page: { id: existing.id, template_suffix: HANDLE, body_html: BODY } }),
    });
    const body = await j(r);
    if (!r.ok) { console.error(`Update failed (HTTP ${r.status}):`, JSON.stringify(body.errors || body).slice(0, 300)); process.exit(1); }
    page = body.page;
    console.log(`updated : /pages/${HANDLE} (id ${page.id})`);
  } else {
    const r = await fetch(`${base}/pages.json`, {
      method: "POST", headers: hdr,
      body: JSON.stringify({ page: { title: TITLE, handle: HANDLE, body_html: BODY, template_suffix: HANDLE, published: true } }),
    });
    const body = await j(r);
    if (!r.ok) { console.error(`Create failed (HTTP ${r.status}):`, JSON.stringify(body.errors || body).slice(0, 300)); process.exit(1); }
    page = body.page;
    console.log(`created : /pages/${HANDLE} (id ${page.id})`);
  }

  console.log(`  template_suffix : ${page.template_suffix}`);
  console.log(`  published       : ${!!page.published_at}`);
  console.log("");
  console.log("Preview (gift shop renders here):");
  console.log(`  https://${store}/pages/${HANDLE}?preview_theme_id=${PREVIEW_THEME}`);
  console.log("");
  console.log("Live:");
  console.log(`  https://cleanbins360.com/pages/${HANDLE}`);
})();
