import { stripe, findCustomerByEmail, priceCents, getPricing, cors } from "../lib/stripe.js";
import { subscribeToMailchimp, setMailchimpTags, ensureMergeField, setMemberMergeField } from "../lib/mailchimp.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";

const PLAN_NAMES = { monthly: "Monthly Cleaning", quarterly: "Quarterly Cleaning", ondemand: "On Demand Cleaning" };

// Deliberately stricter than "has an @ in it". This endpoint is public and what it is given
// is stored as a Stripe customer's email, so characters that belong in markup rather than an
// address - angle brackets, quotes, backslashes, semicolons - are refused outright. Every page
// that prints a customer escapes its output, but a record should not carry a script tag in the
// first place. Ordinary addresses are unaffected: +, ., - and _ all still pass.
const EMAIL_RE = /^[^\s@<>"'`;\\]+@[^\s@<>"'`;\\]+\.[A-Za-z]{2,}$/;

// Ten digits, or eleven starting with a 1. Checked on digits only, so the visitor may type
// (818) 925-2467, 818-925-2467 or 8189252467 and all three are accepted.
const PHONE_RE = /^1?[2-9]\d{9}$/;
const formatPhone = (d) => {
  const n = d.length === 11 ? d.slice(1) : d;
  return "(" + n.slice(0, 3) + ") " + n.slice(3, 6) + "-" + n.slice(6);
};

// ---- Texting is a separate permission from emailing --------------------------------------
// A number someone gave so we could ring them back is NOT permission to text them offers, and
// permission demanded before the coupon is handed over is not permission at all. So the popup
// asks with its own box, unticked, the coupon is given either way, and the answer lands here.
//
// This tag is the gate. A text campaign goes to the people carrying it and nobody else, which
// is the whole point of recording it: statutory damages for texting without consent run to
// $500-$1,500 per message, so "we have their number" is not a defence.
const SMS_TAG = "SMS Consent";
// When they agreed, as evidence. Separate from the tag because the tag is what gates sending
// and must never fail on account of a field the audience happens not to have yet.
const SMS_DATE_FIELD = "SMSOK";
// en-CA renders YYYY-MM-DD, and the business (and so any dispute about a date) runs Pacific.
const consentStamp = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

// Captures a partial signup (abandoned-cart tracking). Called from the signup form
// once we have the customer's email, before payment completes.
// Also handles the email-capture popup (action:"subscribe") to add someone to Mailchimp.
export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});

    // ---- Email-capture popup: add to Mailchimp, return the discount code ----
    if (b.action === "subscribe") {
      const email = String(b.email || "").trim();
      if (!EMAIL_RE.test(email)) return res.status(400).json({ ok: false, error: "Please enter a valid email address." });

      // Phone became required on the popup in Dec 2026. It is enforced only for callers that
      // say they are the new popup (v:2), because the published theme carries the OLD popup
      // until someone publishes the new one -- and a backend that rejected those requests
      // would stop real visitors getting their code in the gap between this deploy and that
      // publish. Once the new popup is live every request carries v:2, so it is required in
      // practice; the flag is what makes the changeover safe, not a way around the rule.
      const phoneDigits = String(b.phone || "").replace(/\D/g, "");
      const phoneOk = PHONE_RE.test(phoneDigits);
      if (Number(b.v) >= 2 && !phoneOk) {
        return res.status(400).json({ ok: false, error: "Please enter a valid phone number." });
      }

      // An unticked box is a no, and so is a missing one -- which is what the popup that is
      // published today sends. Consent without a usable number means nothing, hence phoneOk.
      const smsSaidYes = b.sms === true || b.sms === 1 || b.sms === "1" || b.sms === "true";
      const smsOk = smsSaidYes && phoneOk;

      const rl = await rateLimit("subscribe:" + clientIp(req), 8, 600);
      if (!rl.allowed) return res.status(429).json({ ok: false, error: "Too many attempts — please try again shortly." });
      try {
        await subscribeToMailchimp(email, smsOk ? ["Email List", "Popup", SMS_TAG] : ["Email List", "Popup"],
          phoneOk ? { PHONE: formatPhone(phoneDigits) } : undefined);
        // Everything past this point is record-keeping, and none of it may cost anyone their
        // code or their place on the email list -- hence its own try blocks.
        if (smsOk) {
          try {
            await ensureMergeField(SMS_DATE_FIELD, "SMS consent date");
            await setMemberMergeField(email, SMS_DATE_FIELD, consentStamp());
          } catch (e) { /* the tag gates sending; the date is evidence only */ }
        } else if (b.sms !== undefined && b.sms !== null) {
          // They were ASKED and said no. If an earlier visit had tagged them, the latest
          // answer is the one that counts, so take the tag back off rather than keep texting
          // them. Gated on the field being present so the popup published today -- which
          // never asks -- doesn't write a pointless tag change for every visitor.
          try { await setMailchimpTags(email, [], [SMS_TAG]); } catch (e) { /* non-fatal */ }
        }
      } catch (e) { /* still give them the code */ }
      return res.status(200).json({ ok: true });
    }

    if (!b.email) return res.status(400).json({ error: "Missing email." });
    // This endpoint is public and writes to Stripe, so it gets the same treatment as the
    // popup above. The allowance is generous because the sign-up form legitimately calls it
    // several times as someone works through the steps.
    if (!EMAIL_RE.test(String(b.email).trim())) return res.status(400).json({ error: "Invalid email." });
    const leadRl = await rateLimit("lead:" + clientIp(req), 20, 600);
    if (!leadRl.allowed) return res.status(200).json({ ok: true, status: "throttled" });

    const plan = ["monthly", "bimonthly", "quarterly", "biannual", "ondemand"].includes(b.plan) ? b.plan : "quarterly";
    const bins = parseInt(b.bins, 10) || 2;
    const pricing = await getPricing();
    const meta = {
      signup_status: "incomplete",
      plan, bins: String(bins),
      first_name: b.first_name || "",
      lead_price: String(priceCents(plan, bins, pricing) / 100),
      updated_at: String(Math.floor(Date.now() / 1000)),
      source: "cleanbins360-signup",
    };

    // Anyone on the internet can post an email here, so an EXISTING record is only ever
    // updated when it is genuinely a half-finished sign-up of ours. Without that, posting
    // somebody's address would flip them to "incomplete" - which is exactly what the
    // abandoned-cart job hunts for - and have the site email a stranger on demand.
    //
    // Three kinds of record are therefore left alone:
    //   * "complete"           - a real customer, never downgraded (as before)
    //   * "estimate"           - someone quoted for one-off work, who is not in a cart
    //   * anything not ours    - the client's pre-existing customers from their old payment
    //                            links, which we must never email
    const LEAD_STATES = { incomplete: 1, abandoned_emailed: 1, abandoned_emailed_2: 1 };
    const existing = await findCustomerByEmail(b.email);
    if (existing) {
      const em = existing.metadata || {};
      const ours = em.source === "cleanbins360-signup";
      if (!ours || !LEAD_STATES[em.signup_status || ""]) {
        return res.status(200).json({ ok: true, status: "not_a_lead" });
      }
      await stripe("customers/" + existing.id, "POST", { metadata: meta });
    } else {
      await stripe("customers", "POST", {
        email: b.email,
        name: b.first_name || undefined,
        metadata: meta,
      });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(200).json({ ok: false }); // never block the signup UI on tracking
  }
}
