import { stripe } from "../lib/stripe.js";
import { sendEmail, abandonedEmail } from "../lib/email.js";
import { subscribeToMailchimp } from "../lib/mailchimp.js";
import { siteUrl } from "../lib/site.js";

const PLAN_NAMES = { monthly: "Monthly Cleaning", quarterly: "Quarterly Cleaning", ondemand: "On Demand Cleaning" };
const RESUME_URL = siteUrl("/pages/signup");
const FIRST_AGE = 60 * 60;              // first nudge: 1 hour after they leave
const SECOND_GAP = 7 * 24 * 60 * 60;    // second nudge: 1 week after the first
const GIVE_UP = 21 * 24 * 60 * 60;      // stop chasing after 3 weeks

// Has this address actually signed up? The lead's own signup_status is NOT enough to answer
// that. The sign-up marks the lead complete only when it finds it again by an exact,
// case-sensitive email match on a single record — so if the sign-up lands on a different
// Stripe customer (a second record for the same person, or a different capitalisation of the
// address), the lead is never marked complete and would be chased forever. That is how a
// customer kept getting these emails after signing up. Checking the address across every
// record is the reliable test, whatever caused the mismatch.
async function hasSignedUp(email) {
  const clean = String(email || "").trim();
  if (!clean) return false;

  let customers = [];
  try {
    const q = encodeURIComponent("email:'" + clean.toLowerCase().replace(/'/g, "") + "'");
    customers = (await stripe("customers/search?query=" + q + "&limit=20")).data || [];
  } catch (e) { /* fall through to the exact-match list below */ }
  if (!customers.length) {
    try { customers = (await stripe("customers?email=" + encodeURIComponent(clean) + "&limit=20")).data || []; } catch (e) { /* ignore */ }
  }

  for (const c of customers) {
    if (((c.metadata || {}).signup_status || "") === "complete") return true;
    try {
      const subs = await stripe("subscriptions?customer=" + c.id + "&status=all&limit=5");
      if ((subs.data || []).length) return true;
    } catch (e) { /* ignore */ }
    try {
      const ch = await stripe("charges?customer=" + c.id + "&limit=5");
      if ((ch.data || []).some((x) => x.status === "succeeded" && x.paid)) return true;
    } catch (e) { /* ignore */ }
  }
  return false;
}

// Runs daily (Vercel Cron). Sends a first abandoned-cart reminder (1h after leaving) and a
// second one a week later, and adds every abandoned email to Mailchimp.
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && (req.headers.authorization || "") !== "Bearer " + secret) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const now = Math.floor(Date.now() / 1000);
  let first = 0, second = 0, mc = 0, skipped = 0, converted = 0;
  const emailFor = (m, subject) => ({
    subject,
    html: abandonedEmail({ name: m.first_name, planName: PLAN_NAMES[m.plan] || "", bins: m.bins, price: m.lead_price, resumeUrl: RESUME_URL }),
  });

  try {
    // ---- 1) FIRST reminder: still "incomplete", 1 hour .. 3 weeks old ----
    const inc = await stripe("customers/search?query=" + encodeURIComponent("metadata['signup_status']:'incomplete'") + "&limit=100");
    for (const c of (inc.data || [])) {
      const m = c.metadata || {};
      if (!c.email) { skipped++; continue; }
      const age = now - parseInt(m.updated_at || c.created, 10);
      if (age < FIRST_AGE || age > GIVE_UP) { skipped++; continue; }

      // They may have signed up on a different customer record — never chase a real customer.
      if (await hasSignedUp(c.email)) {
        await stripe("customers/" + c.id, "POST", { metadata: { signup_status: "complete", abandoned_stopped: "signed up" } });
        converted++; continue;
      }

      const e = emailFor(m, "You're one step away from fresh, clean bins 🗑️");
      await sendEmail({ to: c.email, subject: e.subject, html: e.html });
      // Client asked that every abandoned email lands on the Mailchimp list.
      try { await subscribeToMailchimp(c.email, ["Abandoned Cart"], { FNAME: m.first_name || "" }); mc++; } catch (err) { /* non-fatal */ }
      await stripe("customers/" + c.id, "POST", { metadata: { signup_status: "abandoned_emailed", abandoned_emailed_at: String(now) } });
      first++;
    }

    // ---- 2) SECOND reminder: got the first email >= 1 week ago, still not signed up ----
    const ab = await stripe("customers/search?query=" + encodeURIComponent("metadata['signup_status']:'abandoned_emailed'") + "&limit=100");
    for (const c of (ab.data || [])) {
      const m = c.metadata || {};
      if (!c.email) { skipped++; continue; }
      const firstAt = parseInt(m.abandoned_emailed_at || "0", 10);
      if (!firstAt || now - firstAt < SECOND_GAP || now - firstAt > GIVE_UP) { skipped++; continue; }

      // Same guard: a week has passed, and in that week they may well have signed up.
      if (await hasSignedUp(c.email)) {
        await stripe("customers/" + c.id, "POST", { metadata: { signup_status: "complete", abandoned_stopped: "signed up" } });
        converted++; continue;
      }

      const e = emailFor(m, "Still thinking it over? Your clean bins are waiting 🗑️");
      await sendEmail({ to: c.email, subject: e.subject, html: e.html });
      await stripe("customers/" + c.id, "POST", { metadata: { signup_status: "abandoned_emailed_2", abandoned_emailed_2_at: String(now) } });
      second++;
    }

    return res.status(200).json({ ok: true, first, second, mailchimp: mc, skipped, converted });
  } catch (err) {
    return res.status(500).json({ error: err.message || "cron failed" });
  }
}
