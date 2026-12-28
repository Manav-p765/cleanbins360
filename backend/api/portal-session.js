import { stripe } from "../lib/stripe.js";
import { verifySession, getCookie } from "../lib/auth.js";
import { siteUrl } from "../lib/site.js";
import { skipInTestMode } from "../lib/env.js";

// Opens the Stripe Billing Portal for the LOGGED-IN customer ONLY (from the session cookie).
// A customer id is NEVER accepted from the client — this prevents anyone from accessing
// another customer's billing by passing an id/email.
export default async function handler(req, res) {
  const sess = verifySession(getCookie(req, "cb_session"));
  const login = siteUrl("/pages/account");
  if (!sess) { res.statusCode = 302; res.setHeader("Location", login); return res.end(); }

  const dash = "https://" + (req.headers.host || "cleanbins360-backend.vercel.app") + "/api/dashboard";
  try {
    // Use OUR dedicated portal configuration (never the account default) so we don't
    // change the billing-portal experience for the client's pre-existing customers.
    const params = { customer: sess.cid, return_url: dash };
    // The id is a LIVE one, which the sandbox rejects. In test mode leave it out and use the
    // sandbox's own default; if the sandbox has none, Stripe errors and the catch below applies.
    if (process.env.STRIPE_PORTAL_CONFIG && !skipInTestMode("live portal configuration")) params.configuration = process.env.STRIPE_PORTAL_CONFIG;
    const session = await stripe("billing_portal/sessions", "POST", params);
    res.statusCode = 302; res.setHeader("Location", session.url); return res.end();
  } catch (e) {
    res.statusCode = 302; res.setHeader("Location", dash); return res.end();
  }
}
