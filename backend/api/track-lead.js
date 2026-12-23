import { stripe, findCustomerByEmail, priceCents, getPricing, cors } from "../lib/stripe.js";
import { subscribeToMailchimp, setMailchimpTags, ensureMergeField, setMemberMergeField } from "../lib/mailchimp.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";
import { prepareLead, syncLeadCart, fitsMetadata, readJson, MD, TOKEN_RE, TOKEN_TTL_SEC } from "../lib/cart-sync.js";
import { toE164 } from "../lib/sms-consent.js";
import { log } from "../lib/log.js";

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

// A half-finished sign-up of ours, the only kind of record this endpoint may update (see below).
const LEAD_STATES = { incomplete: 1, abandoned_emailed: 1, abandoned_emailed_2: 1 };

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

    // ---- Reopen a cart from the abandoned-cart reminder link (?cart=<token>) ----
    // Lives here, not in its own file, because the Hobby plan allows 12 functions and all 12
    // are in use. Returns only what the form needs to pre-fill: never address or phone.
    if (b.action === "resume") return await resumeCart(req, res, b);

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
    // ---- Abandoned-cart SMS inputs ----
    // `sms` is present only from the form that shows the consent box; the theme published
    // before this change never sends it, and an absent answer is never read as consent.
    const phoneE164 = toE164(b.phone);
    const smsAsked = b.sms !== undefined && b.sms !== null;
    const smsYes = b.sms === true || b.sms === 1 || b.sms === "1" || b.sms === "true";
    const lead = { smsAsked, smsYes, consentVersion: String(b.sms_consent_version || ""), phoneE164 };
    // This form is public, so anyone can type any number and tick the box. Cap how often one
    // number can be opted in (the Mailchimp default "consented" also makes the owner of the
    // number confirm). Over the cap, the answer is ignored: no consent recorded, nothing sent.
    if (smsYes && phoneE164) {
      const prl = await rateLimit("smsphone:" + phoneE164, 5, 86400);
      if (!prl.allowed) { lead.smsAsked = false; lead.smsYes = false; log.warn("sms_consent.phone_rate_limited", { phone: phoneE164 }); }
    }
    // Staff phone sign-ups record the lead as before but never get a Mailchimp cart.
    const syncCart = b.no_cart_sync !== true;
    const prepare = (m) => (syncCart ? prepareLead(m, lead) : { updates: {}, ctx: null });

    const existing = await findCustomerByEmail(b.email);
    let customerId, metaAfter;
    if (existing) {
      const em = existing.metadata || {};
      const ours = em.source === "cleanbins360-signup";
      if (!ours || !LEAD_STATES[em.signup_status || ""]) {
        return res.status(200).json({ ok: true, status: "not_a_lead" });
      }
      const prep = prepare(em);
      // updated_at is what the abandoned-lead email cron times its first email from. Only the
      // first capture of a visit sets it, as before this change; the form's later re-syncs of
      // material edits (resync:true) leave it exactly as it was.
      const base = { ...meta };
      if (b.resync === true) delete base.updated_at;
      const write = fitsMetadata(em, { ...base, ...prep.updates }) ? { ...base, ...prep.updates } : base;
      if (write === base && Object.keys(prep.updates).length) log.error("stripe.metadata_limit", { customerId: existing.id });
      await stripe("customers/" + existing.id, "POST", { metadata: write });
      customerId = existing.id;
      metaAfter = { ...em, ...write };
      lead.prep = syncCart && (write !== base || !Object.keys(prep.updates).length) ? prep : null;
    } else {
      const prep = prepare({});
      const created = await stripe("customers", "POST", {
        email: b.email,
        name: b.first_name || undefined,
        metadata: { ...meta, ...prep.updates },
      });
      customerId = created.id;
      metaAfter = { ...meta, ...prep.updates };
      lead.prep = syncCart ? prep : null;
    }

    // ---- Mailchimp cart sync: after the lead is saved, and never able to fail the request ----
    // Skipped for staff phone sign-ups (no_cart_sync) and when the metadata limit blocked the
    // token write. `empty: true` deletes the cart (the form can't empty a cart today, since a
    // plan is always selected, but the endpoint supports it).
    if (lead.prep) {
      try {
        const { metadata: mcMeta, result } = await syncLeadCart({
          customerId, meta: metaAfter, ctx: lead.prep.ctx,
          email: String(b.email).trim(), firstName: b.first_name || "", lastName: b.last_name || "",
          plan, bins, priceDollars: priceCents(plan, bins, pricing) / 100, phoneE164,
          empty: b.empty === true,
        });
        if (Object.keys(mcMeta).length && metaAfter[MD.cart] !== mcMeta[MD.cart]) {
          await stripe("customers/" + customerId, "POST", { metadata: mcMeta });
        }
        log.info("track_lead.cart_sync", { customerId, ...result });
      } catch (e) {
        log.error("track_lead.cart_sync_error", { customerId, error: String((e && e.message) || e).slice(0, 200) });
      }
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(200).json({ ok: false }); // never block the signup UI on tracking
  }
}

// The cart behind a recovery link. A link stops working when the token is unknown, older than
// 30 days, or the purchase has completed (the webhook deletes the token on payment).
async function resumeCart(req, res, b) {
  const token = String(b.cart || "");
  const rl = await rateLimit("resume:" + clientIp(req), 20, 600);
  if (!rl.allowed) return res.status(429).json({ ok: false, error: "Too many attempts — please try again shortly." });
  if (!TOKEN_RE.test(token)) return res.status(200).json({ ok: false, status: "invalid" });

  let found = [];
  try {
    const q = encodeURIComponent("metadata['" + MD.token + "']:'" + token + "'");
    found = (await stripe("customers/search?query=" + q + "&limit=2")).data || [];
  } catch (e) {
    log.warn("resume.search_error", { error: String((e && e.message) || e).slice(0, 200) });
    return res.status(200).json({ ok: false, status: "unavailable" });
  }
  // Search matches on the exact value, but compare again rather than trust it.
  const c = found.find((x) => (x.metadata || {})[MD.token] === token);
  const m = (c && c.metadata) || {};
  const cart = readJson(m, MD.cart) || {};
  const now = Math.floor(Date.now() / 1000);
  // Only a live cart reopens: never one that was paid, deleted, or whose consent was withdrawn.
  if (!c || m.source !== "cleanbins360-signup" || !LEAD_STATES[m.signup_status || ""] || cart.st !== "open") {
    return res.status(200).json({ ok: false, status: "expired" });
  }
  if (!cart.at || now - Number(cart.at) > TOKEN_TTL_SEC) return res.status(200).json({ ok: false, status: "expired" });

  log.info("resume.ok", { customerId: c.id });
  return res.status(200).json({
    ok: true,
    plan: m.plan || "",
    bins: parseInt(m.bins, 10) || 2,
    first_name: m.first_name || "",
    email: c.email || "",
  });
}
