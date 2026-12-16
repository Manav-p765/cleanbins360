import { stripe } from "../lib/stripe.js";
import { verifyMagicToken, makeSession, sessionCookie } from "../lib/auth.js";
import { siteUrl } from "../lib/site.js";

// Customer clicks the magic link. Verifies token + one-time nonce, then sets a session cookie.
export default async function handler(req, res) {
  const token = (req.query && req.query.token) || "";
  const data = verifyMagicToken(token);
  const fail = (msg) => { res.statusCode = 400; res.setHeader("Content-Type", "text/html"); res.end(page(msg)); };

  if (!data) return fail("This login link is invalid or has expired. Please request a new one.");

  let c;
  try { c = await stripe("customers/" + data.cid); } catch { return fail("Account not found."); }
  // one-time use: nonce must match what we stored; reject reuse
  if (!c || c.deleted || !c.metadata || c.metadata.auth_nonce !== data.n) {
    return fail("This login link has already been used or expired. Please request a new one.");
  }
  // rotate the nonce so the link can't be reused
  try { await stripe("customers/" + c.id, "POST", { metadata: { auth_nonce: "used-" + Date.now() } }); } catch {}

  res.setHeader("Set-Cookie", sessionCookie(makeSession(c.id)));
  res.statusCode = 302;
  res.setHeader("Location", "/api/dashboard");
  res.end();
}

function page(msg) {
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<div style="font-family:Poppins,Arial,sans-serif;max-width:460px;margin:80px auto;text-align:center;color:#1a1a1a;padding:0 20px">' +
    '<h2 style="color:#133cd1">Clean Bins 360</h2><p>' + msg + '</p>' +
    '<p><a href="' + siteUrl("/pages/account") + '" style="color:#133cd1;font-weight:600">Request a new link &rarr;</a></p></div>';
}
