// Stripe webhook signature verification without the SDK (this backend has no dependencies).
// Implements Stripe's documented scheme: header "t=<unix>,v1=<hex>[,v1=<hex>...]", where each
// v1 is HMAC-SHA256(secret, "<t>.<raw body>"). The raw body must be the exact bytes received.
import crypto from "node:crypto";

export const DEFAULT_TOLERANCE_SEC = 300;

export function verifyStripeSignature(rawBody, header, secret, opts) {
  const o = opts || {};
  const tolerance = o.toleranceSec == null ? DEFAULT_TOLERANCE_SEC : o.toleranceSec;
  const now = o.now == null ? Math.floor(Date.now() / 1000) : o.now;
  if (!secret) return { ok: false, reason: "no secret" };
  if (!header || typeof header !== "string") return { ok: false, reason: "missing Stripe-Signature header" };

  let t = 0;
  const sigs = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t") t = parseInt(v, 10) || 0;
    else if (k === "v1") sigs.push(v);
  }
  if (!t || !sigs.length) return { ok: false, reason: "malformed Stripe-Signature header" };
  if (Math.abs(now - t) > tolerance) return { ok: false, reason: "timestamp outside tolerance" };

  const expected = crypto.createHmac("sha256", secret).update(t + "." + rawBody, "utf8").digest();
  const match = sigs.some((s) => {
    if (!/^[0-9a-f]+$/i.test(s) || s.length !== expected.length * 2) return false;
    return crypto.timingSafeEqual(Buffer.from(s, "hex"), expected);
  });
  return match ? { ok: true, timestamp: t } : { ok: false, reason: "signature mismatch" };
}

// For tests and local tooling: the header Stripe would send for this body.
export function signStripePayload(rawBody, secret, t) {
  const ts = t || Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(ts + "." + rawBody, "utf8").digest("hex");
  return "t=" + ts + ",v1=" + sig;
}

// Read the request body as the exact text received. Vercel's Node helpers parse JSON lazily
// via req.body; reading the stream BEFORE touching req.body gets the raw bytes. Returns null
// when only an already-parsed object is available (then the signature can't be checked).
export async function readRawBody(req) {
  if (req && Buffer.isBuffer(req.rawBody)) return req.rawBody.toString("utf8");
  if (req && typeof req.rawBody === "string") return req.rawBody;
  if (req && typeof req.on === "function" && !req.readableEnded && req.readable !== false) {
    const chunks = [];
    const text = await new Promise((resolve, reject) => {
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
    if (text) return text;
  }
  const b = req && req.body;
  if (Buffer.isBuffer(b)) return b.toString("utf8");
  if (typeof b === "string") return b;
  return null;
}
