import crypto from "node:crypto";
import { stripe, priceCents, getPricing, anchorTimestamp, intervalCount, resolveProduct, findCustomerByEmail, cors } from "../lib/stripe.js";
import { sendEmail, welcomeEmail, magicLinkEmail } from "../lib/email.js";
import { genReferralCode, findPartner, findReferrer, creditReferrer, REFERRER_CREDIT_CENTS } from "../lib/referral.js";
import { findNeighborhoodPromo, neighborhoodPriceCents, neighborhoodPlans } from "../lib/promos.js";
import { findOrCreateShopifyCustomer, linkStripeOnShopify } from "../lib/shopify.js";
import { hashPassword, verifyPassword, makeMagicToken, verifyStaffToken } from "../lib/auth.js";
import { subscribeToMailchimp } from "../lib/mailchimp.js";
import { closeCart } from "../lib/cart-close.js";
import { siteUrl } from "../lib/site.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";
import { parseZipCityRules, areaDecision, verifyLocality, mapsKey } from "../lib/geo.js";

const PLAN_NAMES = { monthly: "Monthly Cleaning", bimonthly: "Bi-Monthly Cleaning", quarterly: "Quarterly Cleaning", biannual: "Bi-Annual Cleaning", ondemand: "On Demand Cleaning" };

// Workiz sends the welcome email today (the client's choice for launch), so ours stays off
// or customers receive two. When they're ready to move it to the website, set
// WELCOME_EMAIL=on in Vercel and turn Workiz's off — no code change needed.
// Every other email we send (abandoned cart, login link, payment failed, cancellation)
// is unaffected: Workiz has no equivalent for any of them.
const SEND_WELCOME = String(process.env.WELCOME_EMAIL || "").trim().toLowerCase() === "on";

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const rl = await rateLimit("signup:" + clientIp(req), 15, 3600);
    if (!rl.allowed) return res.status(429).json({ error: "Too many attempts. Please try again in a little while." });

    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const plan = ["monthly", "bimonthly", "quarterly", "biannual", "ondemand"].includes(b.plan) ? b.plan : null;
    const bins = parseInt(b.bins, 10) || 0;
    const pm = b.payment_method_id;

    if (!plan) return res.status(400).json({ error: "Invalid plan." });
    if (!bins) return res.status(400).json({ error: "Invalid bin count." });
    if (!pm) return res.status(400).json({ error: "Missing payment method." });
    if (!b.email) return res.status(400).json({ error: "Missing email." });

    // ---- Staff powers need a staff token ----
    // phone_signup / migrate / start_date skip the service-area check and today's charge, so
    // they are honoured only with the signed token the admin dashboard puts in its staff links.
    // Refused outright rather than quietly ignored: falling back to a normal sign-up would
    // charge a migrating customer today when staff meant to schedule them.
    const staff = !!verifyStaffToken(b.staff_token);
    if ((b.phone_signup || b.migrate || b.start_date) && !staff) {
      return res.status(403).json({ error: "This staff sign-up link has expired or is not valid. Open it again from the admin dashboard (Add a customer)." });
    }

    // ---- Service area ----
    // Hard stop for out-of-area sign-ups (the public form's ZIP dropdown only warned; this is the
    // authoritative gate, so it can't be bypassed). Staff phone sign-ups may override (b.phone_signup).
    // The ZIP list mirrors the theme's "Service-area ZIP codes" setting; override with SERVICE_ZIPS.
    // Added 2026-11-11: 91302 (Calabasas / Hidden Hills), 93021 (Moorpark), 93012 (Santa Rosa
    // Valley, which shares its ZIP with much of Camarillo) and 93065 (west Simi Valley - Simi's
    // other ZIP, 93063, is the east side and is deliberately NOT served yet).
    // If SERVICE_ZIPS is set in Vercel it wins over this default and must be updated too.
    const SERVICE_ZIPS = String(process.env.SERVICE_ZIPS || "91301,91302,91320,91360,91361,91362,91377,93012,93021,93065")
      .split(",").map((z) => z.trim()).filter(Boolean);
    // 93012 is the exception: it is Camarillo's ZIP and only its Santa Rosa Valley part is
    // served, so for that ZIP the city has to agree as well. Mirrors the theme's
    // "Part-served ZIP codes" setting; override with SERVICE_ZIP_CITIES.
    const ZIP_CITY_RULES = parseZipCityRules(process.env.SERVICE_ZIP_CITIES || "93012:Santa Rosa Valley");
    const zipNow = String(b.service_zip || "").trim();
    const areaArgs = { zip: zipNow, city: b.service_city, zips: SERVICE_ZIPS, rules: ZIP_CITY_RULES };
    let decision = areaDecision(areaArgs);

    // For a part-served ZIP, don't take the browser's word for the city - it is an editable
    // text box, so the form-side check alone could be typed around. Ask Google instead, and
    // only believe it when it corroborates the submitted ZIP. A lookup that fails, times out
    // or answers about another town returns nothing and leaves the submitted city standing,
    // so Google being unreachable can never block a sign-up.
    if (!b.phone_signup && decision.ok && ZIP_CITY_RULES[zipNow]) {
      const verifiedCity = await verifyLocality({
        address: b.service_address, city: b.service_city, zip: zipNow, key: await mapsKey(),
      });
      if (verifiedCity) decision = areaDecision({ ...areaArgs, verifiedCity });
    }

    if (!b.phone_signup && !decision.ok) {
      return res.status(400).json({
        error: decision.reason === "city-mismatch"
          ? `We only cover the ${decision.need} part of ${zipNow}, and that address looks like it's in ${decision.got}. Please call 818-925-BINS — we're always expanding!`
          : "Sorry — that address is outside our current service area. Please call 818-925-BINS; we're always expanding!",
      });
    }

    const pricing = await getPricing();
    let amount = priceCents(plan, bins, pricing); // server-side price (don't trust client)

    // ---- Neighbourhood promo (e.g. OAKFOREST) ----
    // A standing price for that estate, not a discount off list - so it REPLACES the price rather
    // than reducing it, and it applies to every service, not just the first. Checked before the
    // coupon lookup so the same code is never also treated as a Stripe coupon.
    const hood = findNeighborhoodPromo(b.coupon_code || b.promo_code);
    if (hood) {
      const hoodAmount = neighborhoodPriceCents(hood, plan, bins, pricing);
      if (hoodAmount == null) {
        const names = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Twice a Year" };
        const allowed = neighborhoodPlans(hood).map((x) => names[x] || x).join(" or ");
        return res.status(400).json({ error: "The " + hood.code + " code applies to the " + allowed + " plan only. Please choose one of those to use it." });
      }
      amount = hoodAmount;
    }

    // ---- Migration / scheduled start (phone sign-up only) ----
    // When staff sign up an EXISTING customer over the phone, they can set a start date:
    // the card is saved now, nothing is charged today, and the first charge lands on that
    // date (then bills on that anchor). Mirrors the Schedule-a-plan tool's trial_end logic.
    // Gated to phone_signup so the public form can never skip payment.
    let scheduledTs = 0;
    if (b.phone_signup && b.start_date) {
      const sm = String(b.start_date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!sm) return res.status(400).json({ error: "Start date must be a real date (YYYY-MM-DD)." });
      scheduledTs = Math.floor(Date.UTC(+sm[1], +sm[2] - 1, +sm[3], 12, 0, 0) / 1000);
      if (scheduledTs <= Math.floor(Date.now() / 1000) + 3600) return res.status(400).json({ error: "The start date must be in the future." });
      if (plan === "ondemand") return res.status(400).json({ error: "On Demand is a one-time service and can't be scheduled — pick a recurring plan." });
    }
    const scheduled = scheduledTs > 0;

    // Reuse the abandoned-cart lead (same email) to avoid duplicates — but ONLY if it's one
    // of OUR customers. Never modify the client's pre-existing (non-our) customers; if the
    // email matches one of theirs, create a fresh customer instead.
    let existing = await findCustomerByEmail(b.email);
    if (existing && !(existing.metadata && existing.metadata.source === "cleanbins360-signup")) existing = null;
    const mcCartId = (existing && existing.metadata && existing.metadata.mc_cart_token) || "";

    // ---- Coupon code and referral code — now SEPARATE fields ----
    // coupon_code = a Stripe discount (% or $ off the first charge).
    // referral_code = who referred them (tracking; reward is applied by the referral system).
    // Legacy fallback: an old single "promo_code" is tried as a coupon, then as a referral.
    let discountCents = 0, couponCode = "";
    let referrer = null, referredByCode = "";

    const couponInput = String(b.coupon_code || b.promo_code || "").trim();
    // Promotional credit (the Conejo Deals $50) cannot be combined with another discount -
    // the client's rule. Refused outright with a clear reason rather than silently ignored, so
    // nobody is left wondering why their code did nothing. Referral codes are unaffected: they
    // give the new customer nothing off, they only reward the referrer.
    const holdsDealCredit = Boolean(existing && (existing.metadata || {}).deal_source && (existing.balance || 0) < 0);
    if (couponInput && !hood && holdsDealCredit) {
      return res.status(400).json({ error: "Your account already has promotional credit, and it comes off automatically - so a promo code can't be used as well. Remove the code to continue." });
    }
    if (couponInput && !hood) {
      try {
        const pc = await stripe("promotion_codes?code=" + encodeURIComponent(couponInput) + "&active=true&limit=1", "GET", undefined, { "Stripe-Version": "2023-10-16" });
        const promo = pc.data && pc.data[0];
        if (promo && promo.coupon) {
          if (promo.coupon.percent_off) discountCents = Math.round(amount * promo.coupon.percent_off / 100);
          else if (promo.coupon.amount_off) discountCents = Math.min(amount, promo.coupon.amount_off);
          if (discountCents > 0) couponCode = promo.code;
        }
      } catch (e) { /* not a valid coupon — ignore */ }
    }

    // Referral codes. Neither kind discounts the new customer — client decision
    // 2026-10-20: the reward goes entirely to the person who referred them.
    //
    // A code can be either:
    //   - a PARTNER code   -> affiliate, paid out by hand, we only record the signup
    //   - a CUSTOMER code  -> an existing customer, credited $30 automatically below
    //
    // Partners are checked first so an affiliate code keeps its existing meaning.
    // The old `plan === "quarterly"` restriction is gone: the client confirmed the
    // reward applies on any plan, with no cap on how many a customer can earn.
    let partner = null;
    const referralInput = String(b.referral_code || (couponCode ? "" : (b.coupon_code ? "" : b.promo_code)) || "").trim();
    if (referralInput) {
      partner = await findPartner(referralInput);

      if (partner) {
        referredByCode = referralInput.toUpperCase();
      } else {
        referrer = await findReferrer(referralInput);

        // Self-referral is not a reward, it is a discount on yourself.
        if (referrer && existing && referrer.id === existing.id) referrer = null;

        if (referrer) referredByCode = referralInput.toUpperCase();
      }
    }
    
    // Never discount below Stripe's minimum charge, or the PaymentIntent would fail.
    const MIN_CHARGE_CENTS = 50;
    const maxDiscount = Math.max(0, amount - MIN_CHARGE_CENTS);
    const totalDiscount = Math.min(discountCents, maxDiscount);
    const firstAmount = amount - totalDiscount;
    const myReferralCode = (existing && existing.metadata && existing.metadata.referral_code) || genReferralCode(b.first_name);
    // ---- Account password ----
    // The public form must never set or replace the password of a record that already exists:
    // knowing someone's email would be enough to take over their login, dashboard and billing
    // portal. It may set one only on a bare abandoned-cart lead (no password, not signed up).
    // Staff links don't override this either, so a leaked staff link can't take over an account.
    // When a typed password is not saved, the
    // real owner is emailed a login link below instead, which only the inbox owner can use.
    const LEAD_STATES = { incomplete: 1, abandoned_emailed: 1, abandoned_emailed_2: 1 };
    const em0 = (existing && existing.metadata) || {};
    const existingPw = em0.pw || "";
    const mayWritePw = !existing || (!existingPw && LEAD_STATES[em0.signup_status || ""]);
    // A typed password that can't be saved and doesn't match the stored one CLEARS the stored one.
    // Otherwise someone could sign up first under another person's email with a password of their
    // own, and keep using it once the real owner signed up onto the same record. Clearing it means
    // the only way in is the login link emailed below, which only the inbox owner receives; the
    // dashboard then lets them create a new password.
    const pwMatches = !!(b.password && existingPw && verifyPassword(b.password, existingPw));
    const pwHash = (b.password && mayWritePw) ? hashPassword(b.password)
      : (b.password && !pwMatches) ? "" : existingPw;
    // A typed password that was not saved and doesn't already match: send a login link.
    const sendAccessLink = !!(b.password && !mayWritePw && !pwMatches);

    // Stripe DELETES a metadata key when its value is an empty string, which makes the
    // field vanish from downstream tools (Zapier can't map a key that isn't there).
    // Optional fields therefore carry "None" so they always exist and stay mappable.
    const orNone = (v) => (v && String(v).trim()) || "None";

    // The whole service area is the Conejo Valley (California), and the form never asks for
    // state — so set it here. This keeps the state from being blank in Stripe/Workiz.
    const STATE = "CA";
    // Build a complete, single-line USPS-style address: "123 Oak St, Thousand Oaks, CA 91362".
    const oneLineAddr = (street, city, zip) => {
      const tail = [city, [STATE, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      return [street, tail].filter(Boolean).join(", ");
    };

    // 1) Customer with all custom fields + referral data in metadata
    const fields = {
      email: b.email,
      name: [b.first_name, b.last_name].filter(Boolean).join(" "),
      phone: b.phone,
      address: { line1: b.service_address, city: b.service_city, state: STATE, postal_code: b.service_zip, country: "US" },
      metadata: {
        signup_status: "complete",
        pw: pwHash,
        plan, bins: String(bins),
        first_name: b.first_name || "",   // kept separate so Workiz gets a real first/last name
        last_name: b.last_name || "",
        trash_day: b.trash_day || "",
        emptied_by: orNone(b.emptied_by),   // optional, so "None" like gate_code/instructions:
                                           // an empty string makes Stripe drop the key entirely
        how_heard: b.how_heard || "",
        gate_code: orNone(b.gate_code),
        instructions: orNone(b.instructions),
        service_state: STATE,                                                   // separate field Zapier can map to Workiz
        service_zip: b.service_zip || "",                                       // separate field Zapier can map to Workiz
        service_address: oneLineAddr(b.service_address, b.service_city, b.service_zip),
        billing_same: b.billing_same === false ? "no" : "yes",
        billing_address: b.billing_same === false ? oneLineAddr(b.billing_address, b.billing_city, b.billing_zip) : "",
        // Whatever code the customer actually typed in the promo box, so Workiz and the sign-ups
        // report show it. A neighbourhood code like OAKFOREST is a standing PRICE rather than a
        // Stripe coupon, so it never reached couponCode and the job read "COUPON : None" even
        // though the code had been used and honoured.
        coupon_code: orNone(couponCode || (hood ? hood.code : "")),
        // The precise, machine-readable field. orNone because Stripe DELETES a key whose value is
        // an empty string, and a key that is sometimes absent cannot be mapped in Zapier at all.
        promo_neighborhood: orNone(hood ? hood.code : ""),                       // standing neighbourhood price (e.g. OAKFOREST)
        coupon_discount: couponCode ? String(discountCents / 100) : "",
        referral_code: myReferralCode,                                          // their OWN shareable code
        referred_by_code: orNone(referredByCode),                               // partner or customer code they signed up with
        referred_by_partner: partner ? partner.id : "",
        source: "cleanbins360-signup",
      },
    };

    let customer;
    if (existing) {
      await stripe("payment_methods/" + pm + "/attach", "POST", { customer: existing.id });
      customer = await stripe("customers/" + existing.id, "POST", { ...fields, invoice_settings: { default_payment_method: pm } });
    } else {
      customer = await stripe("customers", "POST", { ...fields, payment_method: pm, invoice_settings: { default_payment_method: pm } });
    }

    // ---- Account credit (the Conejo Deals $50, a referral reward, goodwill) ----
    // Stripe applies a credit balance to INVOICES by itself, but the first service is a direct
    // PaymentIntent, so without this the customer is charged in full while their credit sits
    // untouched - exactly what would happen on a $45 monthly with $50 of credit on the account.
    // Take it off the charge here, then write the same amount back as a balance transaction so
    // the account and the payment agree.
    //
    // Stripe will not take a payment under $0.50, so if the credit covers all but a few cents the
    // charge is floored there and the remainder stays on the account for next time.
    let creditUsed = 0;
    if (!scheduled && (customer.balance || 0) < 0) {
      creditUsed = Math.min(Math.abs(customer.balance), Math.max(0, firstAmount - MIN_CHARGE_CENTS));
    }
    const chargeAmount = firstAmount - creditUsed;

    // 2) Charge the FIRST service today (discount applied if referred).
    //    Scheduled/migration sign-ups SKIP this: the card is saved, first charge lands on start_date.
    let pi = null;
    if (!scheduled) {
      pi = await stripe("payment_intents", "POST", {
        amount: chargeAmount, currency: "usd", customer: customer.id,
        payment_method: pm, confirm: true, off_session: false,
        automatic_payment_methods: { enabled: true, allow_redirects: "never" },
        receipt_email: b.email,
        description: `First bin cleaning service (${plan}, ${bins} bins)`,
        // The Workiz Zap creates a lead ONLY when kind === "first_service". Migrations of existing
        // customers must NOT create a lead, so their first charge is tagged differently.
        metadata: { plan, bins: String(bins), kind: b.migrate ? "migration_first" : "first_service",
          credit_applied: creditUsed ? String(creditUsed / 100) : "",
          // The Mailchimp abandoned cart this payment completes. Taken from the lead record on
          // our side (never from the browser); the webhook deletes the cart on success.
          ...(mcCartId ? { mc_cart_id: mcCartId } : {}) },
      });

      if (pi.status === "requires_action") {
        return res.status(200).json({ requiresAction: true, clientSecret: pi.client_secret, customerId: customer.id });
      }
      if (pi.status !== "succeeded") {
        return res.status(402).json({ error: "First payment could not be completed.", status: pi.status });
      }

      // Draw the credit down only AFTER the charge has succeeded. Doing it first would mean a
      // failed charge had to put the credit back, and a failure there would lose the customer's
      // money. This way the worst case is a discount given without the credit being drawn down -
      // our cost, never a customer charged wrongly.
      if (creditUsed > 0) {
        try {
          await stripe("customers/" + customer.id + "/balance_transactions", "POST", {
            amount: creditUsed, currency: "usd",
            description: "Credit applied to first service (" + plan + ", " + bins + " bins)",
          });
        } catch (e) { /* the charge already reflects it; leave the balance for staff to reconcile */ }
      }
    }

    // ---- Referral reward: credit the referrer once the payment has actually succeeded ----
    // The credit is a negative customer balance, so Stripe applies it to their next invoice
    // automatically. Done after the charge so a failed signup never pays out a reward.
    if (partner) {
      try {
        const count = parseInt((partner.metadata && partner.metadata.referral_count) || "0", 10) + 1;
        await stripe("customers/" + partner.id, "POST", {
          metadata: { referral_count: String(count) },
        });
      } catch (e) { /* reward failure shouldn't fail the signup */ }
    }

    // A customer referral is paid automatically, unlike a partner payout.
    //
    // `referral_rewarded` on the NEW customer is the guard: this endpoint can be
    // called again for the same signup (a retry, or the requiresAction path
    // coming back), and without it the referrer would be credited twice.
    if (referrer && !(customer.metadata && customer.metadata.referral_rewarded === "1")) {
      try {
        await creditReferrer(
          referrer.id,
          REFERRER_CREDIT_CENTS,
          "Referral credit — " + (b.email || "new customer"),
        );

        const count = parseInt((referrer.metadata && referrer.metadata.referral_count) || "0", 10) + 1;
        await stripe("customers/" + referrer.id, "POST", {
          metadata: { referral_count: String(count) },
        });

        await stripe("customers/" + customer.id, "POST", {
          metadata: { referral_rewarded: "1", referred_by_customer: referrer.id },
        });
      } catch (e) { /* reward failure shouldn't fail the signup */ }
    }

    // ---- Mirror the customer into Mailchimp with FULL details ----
    // The Zapier step only sets tags, so phone/address never reached Mailchimp. We write
    // them directly here (name, phone, structured address) plus the Customer + plan tags.
    try {
      const planTag = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Bi-Annual", ondemand: "On Demand" }[plan];
      const mf = { FNAME: b.first_name || "", LNAME: b.last_name || "" };
      if (b.phone) mf.PHONE = b.phone;
      if (b.service_zip) mf.ADDRESS = { addr1: b.service_address || "", city: b.service_city || "", state: STATE, zip: b.service_zip };
      // Their referral code, so a Mailchimp campaign can merge in each customer's own
      // code. Same tag the backfill writes, so new and existing customers match.
      if (myReferralCode) mf[process.env.MAILCHIMP_REFCODE_TAG || "REFCODE"] = myReferralCode;
      await subscribeToMailchimp(b.email, ["Customer", planTag].filter(Boolean), mf);
    } catch (e) { /* never block signup on marketing sync */ }

    // ---- Create + link a Shopify customer (for records; our login uses the Stripe-stored password) ----
    try {
      const shopCust = await findOrCreateShopifyCustomer({ email: b.email, first_name: b.first_name, last_name: b.last_name, phone: b.phone });
      if (shopCust) {
        await linkStripeOnShopify(shopCust.id, customer.id);
        await stripe("customers/" + customer.id, "POST", { metadata: { shopify_customer_id: String(shopCust.id) } });
        // We intentionally do NOT trigger Shopify's built-in "activate your account" email — our
        // login uses the Stripe-stored password, not Shopify accounts. No-password sign-ups get our
        // own magic-link email below; password sign-ups already have a password and can log in. So
        // every customer gets one on-brand email (or none), never Shopify's confusing activation one.
      }
    } catch (e) { /* don't fail the signup if Shopify linking has an issue */ }

    const base = "https://" + (req.headers.host || "cleanbins360-backend.vercel.app");
    const manageUrl = siteUrl("/pages/account"); // log in, then manage (no direct id-based access)
    const emailExtras = { referralCode: myReferralCode };

    // Phone/admin sign-up with no password (staff filled the form on a call), or a public
    // sign-up for an existing account whose typed password was not saved (see pwHash above):
    // email the customer a secure link to log in and set their own password.
    if ((b.phone_signup && !b.password) || sendAccessLink) {
      try {
        const nonce = crypto.randomBytes(9).toString("hex");
        await stripe("customers/" + customer.id, "POST", { metadata: { auth_nonce: nonce } });
        const link = base + "/api/auth-verify?token=" + encodeURIComponent(makeMagicToken(customer.id, nonce));
        await sendEmail({ to: b.email, subject: "Set up your Clean Bins 360 account", html: magicLinkEmail({ name: b.first_name, link }) });
      } catch (e) { /* non-fatal — the Shopify account invite is also sent */ }
    }

    // 3) On Demand = one-time only, no subscription
    if (plan === "ondemand") {
      if (SEND_WELCOME) await sendEmail({
        to: b.email, subject: "Welcome to Clean Bins 360 🎉",
        html: welcomeEmail({ name: b.first_name, planName: PLAN_NAMES.ondemand, bins, price: firstAmount / 100, isSubscription: false, manageUrl, ...emailExtras }),
      });
      return res.status(200).json({ ok: true, customerId: customer.id, paymentIntentId: pi ? pi.id : null, subscription: null, referralCode: myReferralCode,
        creditApplied: creditUsed / 100, chargedToday: chargeAmount / 100 });
    }

    // 4) Recurring subscription. Normal sign-up anchors to the 1st of the service month.
    //    Scheduled/migration sign-up uses trial_end: no charge until start_date, then bills on it.
    const subscription = await stripe("subscriptions", "POST", {
      customer: customer.id,
      items: [{
        price_data: {
          currency: "usd",
          product: await resolveProduct(plan),
          unit_amount: amount,
          recurring: { interval: "month", interval_count: intervalCount(plan) },
        },
      }],
      ...(scheduled ? { trial_end: scheduledTs } : { billing_cycle_anchor: anchorTimestamp(plan) }),
      proration_behavior: "none",
      default_payment_method: pm,
      metadata: { plan, bins: String(bins), source: "cleanbins360-signup",
        // special_price:"keep" is what the reprice and bin tools check before touching a price,
        // so a neighbourhood rate is never overwritten by a bulk price change.
        ...(hood ? { promo_neighborhood: hood.code, special_price: "keep", special_note: hood.label + " promo (" + hood.code + ")" } : {}) },
    });

    // A staff sign-up with a scheduled start takes no payment today, so no payment webhook will
    // ever close this lead's abandoned cart. Close it here instead (never fails the sign-up).
    if (scheduled && mcCartId) {
      try { await closeCart({ customer, cartId: mcCartId, reason: "scheduled_signup" }); }
      catch (e) { /* marketing housekeeping only */ }
    }

    const nextTs = scheduled ? scheduledTs : subscription.billing_cycle_anchor;
    const nextLabel = new Date(nextTs * 1000)
      .toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    if (SEND_WELCOME && !scheduled) await sendEmail({
      to: b.email, subject: "Welcome to Clean Bins 360 🎉",
      html: welcomeEmail({
        name: b.first_name, planName: PLAN_NAMES[plan], bins, price: firstAmount / 100,
        isSubscription: true, cadence: { monthly: "monthly", bimonthly: "every 2 months", quarterly: "quarterly", biannual: "every 6 months" }[plan] || "quarterly",
        nextBillingLabel: nextLabel, manageUrl, ...emailExtras,
      }),
    });

    return res.status(200).json({
      ok: true,
      customerId: customer.id,
      paymentIntentId: pi ? pi.id : null,
      creditApplied: creditUsed / 100,
      chargedToday: chargeAmount / 100,
      subscriptionId: subscription.id,
      nextBilling: nextTs,
      nextBillingLabel: nextLabel,
      scheduled,
      referralCode: myReferralCode,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || "Something went wrong." });
  }
}
