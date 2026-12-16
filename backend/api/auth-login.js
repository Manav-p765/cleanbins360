import { findCustomerByEmail } from "../lib/stripe.js";
import { verifyPassword, makeSession, sessionCookie } from "../lib/auth.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";
import { siteUrl } from "../lib/site.js";

// Email + password login (top-level form POST so the session cookie sets first-party on this domain).
// On success → session cookie + redirect to dashboard. On failure → back to /pages/account?error=1.
export default async function handler(req, res) {
  if (req.method !== "POST") { res.statusCode = 405; return res.end("Method not allowed"); }

  let body = req.body;
  if (typeof body === "string") { try { body = Object.fromEntries(new URLSearchParams(body)); } catch { body = {}; } }
  body = body || {};
  const email = (body.email || "").trim();
  const pw = body.password || "";
  const fail = siteUrl("/pages/account?error=1");
  const rateFail = siteUrl("/pages/account?error=rate");

  try {
    // brute-force protection: 5 attempts / 15 min per IP
    const rl = await rateLimit("login:" + clientIp(req), 5, 900);
    if (!rl.allowed) { res.statusCode = 302; res.setHeader("Location", rateFail); return res.end(); }

    if (!email || !pw) { res.statusCode = 302; res.setHeader("Location", fail); return res.end(); }
    const c = await findCustomerByEmail(email);
    if (!c || !c.metadata || !verifyPassword(pw, c.metadata.pw)) {
      res.statusCode = 302; res.setHeader("Location", fail); return res.end();
    }
    res.setHeader("Set-Cookie", sessionCookie(makeSession(c.id)));
    res.statusCode = 302; res.setHeader("Location", "/api/dashboard"); return res.end();
  } catch (e) {
    res.statusCode = 302; res.setHeader("Location", fail); return res.end();
  }
}
