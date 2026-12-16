// Updates the Privacy Policy page with the client's actual policy text (imported from cleanbins360.com).
// Run: node --env-file=.env scripts/update-privacy.mjs
import { readFileSync } from "node:fs";
const token = process.env.SHOPIFY_ADMIN_TOKEN;
if (!token) { console.error("Missing SHOPIFY_ADMIN_TOKEN"); process.exit(1); }
const store = process.env.SHOPIFY_STORE || "clean-bins-360.myshopify.com";
const hdr = { "X-Shopify-Access-Token": token, "Content-Type": "application/json" };
const base = `https://${store}/admin/api/2025-07`;

const body = readFileSync(new URL("./_privacy_body.html", import.meta.url), "utf8");

const gr = await fetch(`${base}/pages.json?limit=250&fields=id,handle`, { headers: hdr });
const j = await gr.json();
const page = j.pages.find(p => p.handle === "privacy-policy");
if (!page) { console.error("privacy-policy page not found"); process.exit(1); }

const res = await fetch(`${base}/pages/${page.id}.json`, {
  method: "PUT", headers: hdr,
  body: JSON.stringify({ page: { id: page.id, body_html: body } })
});
console.log(res.ok ? `updated /pages/privacy-policy (${res.status})` : `FAIL (${res.status}) ${await res.text()}`);
