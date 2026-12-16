import crypto from "node:crypto";
import { stripe, findCustomerByEmail, cors } from "../lib/stripe.js";
import { sendEmail, magicLinkEmail } from "../lib/email.js";
import { makeMagicToken } from "../lib/auth.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";

// Customer requests a login link. Always returns a generic OK (never reveals whether an email is a customer).
export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const email = (b.email || "").trim();
    // throttle magic-link emails: 5 / 15 min per IP (silently skip if over — still returns generic ok)
    const rl = await rateLimit("magic:" + clientIp(req), 5, 900);
    if (email && rl.allowed) {
      const c = await findCustomerByEmail(email);
      if (c && c.metadata && c.metadata.signup_status === "complete") {
        const nonce = crypto.randomBytes(9).toString("hex");
        await stripe("customers/" + c.id, "POST", { metadata: { auth_nonce: nonce } });
        const base = "https://" + (req.headers.host || "cleanbins360-backend.vercel.app");
        const link = base + "/api/auth-verify?token=" + encodeURIComponent(makeMagicToken(c.id, nonce));
        await sendEmail({ to: email, subject: "Your Clean Bins 360 login link", html: magicLinkEmail({ name: c.name, link }) });
      }
    }
  } catch (e) { /* swallow — never leak */ }
  return res.status(200).json({ ok: true });
}
