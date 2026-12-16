import crypto from "node:crypto";

// HMAC-signed tokens (no DB). AUTH_SECRET must be a long random string (Vercel env).
const SECRET = process.env.AUTH_SECRET || "";

function b64url(s) { return Buffer.from(s).toString("base64url"); }
function unb64url(s) { return Buffer.from(s, "base64url").toString(); }
function sign(data) { return crypto.createHmac("sha256", SECRET).update(data).digest("base64url"); }
function safeEq(a, b) {
  const ba = Buffer.from(a || ""), bb = Buffer.from(b || "");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function makeToken(obj, ttlSec) {
  const payload = b64url(JSON.stringify({ ...obj, exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return payload + "." + sign(payload);
}
function readToken(token) {
  if (!token || !SECRET) return null;
  const i = token.lastIndexOf(".");
  if (i < 0) return null;
  const payload = token.slice(0, i), sig = token.slice(i + 1);
  if (!safeEq(sign(payload), sig)) return null;
  let data; try { data = JSON.parse(unb64url(payload)); } catch { return null; }
  if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
  return data;
}

// Magic link token (short-lived, carries a one-time nonce we also store on the Stripe customer)
export function makeMagicToken(customerId, nonce, ttlSec = 900) { return makeToken({ t: "magic", cid: customerId, n: nonce }, ttlSec); }
export function verifyMagicToken(token) { const d = readToken(token); return d && d.t === "magic" ? d : null; }

// Staff sign-up token. The admin dashboard puts it in the #fragment of its "New customer" /
// "Migrate" links (a fragment never reaches a server or a Referer), and the sign-up form reads
// it, strips it from the address bar, and passes it back. Lives as long as an admin session. Only a request carrying it may use the staff-only powers
// (skip the service-area check, skip today's charge with a start date). Without it, anyone could
// add phone_signup to the public form's request themselves.
export function makeStaffToken(ttlSec = 14400) { return makeToken({ t: "staff" }, ttlSec); }
export function verifyStaffToken(token) { const d = readToken(token); return d && d.t === "staff" ? d : null; }

// Estimate link token. The customer opens this WITHOUT logging in - they may not have an
// account yet - so it carries the invoice it is for and nothing else, and it only ever grants
// sight of that one estimate. Default life is a little longer than the 15-day expiry so the
// link never dies before the estimate it points at.
export function makeEstimateToken(invoiceId, ttlSec = 60 * 60 * 24 * 20) { return makeToken({ t: "est", inv: invoiceId }, ttlSec); }
export function verifyEstimateToken(token) { const d = readToken(token); return d && d.t === "est" && d.inv ? d : null; }

// Session cookie token
export function makeSession(customerId, ttlSec = 7200) { return makeToken({ t: "sess", cid: customerId }, ttlSec); }
export function verifySession(val) { const d = readToken(val); return d && d.t === "sess" ? d : null; }

export function sessionCookie(value, maxAge = 7200) {
  return "cb_session=" + encodeURIComponent(value) + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=" + maxAge;
}
export function clearCookie() { return "cb_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"; }

// ---- Admin session (owner route dashboard; separate cookie, gated by ADMIN_PASSWORD) ----
export function makeAdminSession(ttlSec = 14400) { return makeToken({ t: "admin" }, ttlSec); }
export function verifyAdminSession(val) { const d = readToken(val); return d && d.t === "admin" ? d : null; }
export function adminCookie(value, maxAge = 14400) {
  return "cb_admin=" + encodeURIComponent(value) + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=" + maxAge;
}
export function clearAdminCookie() { return "cb_admin=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"; }

// ---- Password hashing (scrypt; stored as scrypt:salt:hash in Stripe metadata) ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pw), salt, 64).toString("hex");
  return "scrypt:" + salt + ":" + hash;
}
export function verifyPassword(pw, stored) {
  if (!stored || stored.indexOf("scrypt:") !== 0) return false;
  const parts = stored.split(":");
  if (parts.length !== 3) return false;
  const test = crypto.scryptSync(String(pw), parts[1], 64).toString("hex");
  const a = Buffer.from(test, "hex"), b = Buffer.from(parts[2], "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function getCookie(req, name) {
  const h = req.headers.cookie || "";
  const m = h.match(new RegExp("(?:^|; )" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}
