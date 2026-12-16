// Single source for the public site address.
//
// Falls back to the myshopify address, so everything keeps working exactly as it
// does today. On launch day, set SITE_ORIGIN in Vercel to https://cleanbins360.com
// and every link (emails, logins, dashboard, portal) follows — no code change.
export const SITE_ORIGIN = (process.env.SITE_ORIGIN || "https://clean-bins-360.myshopify.com").replace(/\/+$/, "");

// siteUrl("/pages/account") -> "https://…/pages/account"
export function siteUrl(path) {
  if (!path) return SITE_ORIGIN;
  return SITE_ORIGIN + (path.charAt(0) === "/" ? path : "/" + path);
}

// The BACKEND's own public address, for links that point at a page we serve ourselves - an
// estimate, for instance. That is a different host from the shop: the theme already posts to
// the Vercel app by its full URL. Taken from the incoming request so it is correct on preview
// deployments as well as production; set BACKEND_ORIGIN to override it, which is what a move
// to a custom domain would need.
export function backendUrl(req, path) {
  const override = String(process.env.BACKEND_ORIGIN || "").replace(/\/+$/, "");
  const h = (req && req.headers) || {};
  const host = String(h["x-forwarded-host"] || h.host || "").split(",")[0].trim();
  const base = override || (host ? "https://" + host : "");
  if (!path) return base;
  return base + (path.charAt(0) === "/" ? path : "/" + path);
}
