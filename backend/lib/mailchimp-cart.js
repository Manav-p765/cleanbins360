// Mailchimp side of the abandoned-cart SMS flow: the contact (with SMS consent), the
// e-commerce cart, and deleting that cart once Stripe confirms payment.
//
// Every function here returns a result object and NEVER throws: a Mailchimp problem must not
// break checkout or payment. Callers decide what a failure means (the webhook asks Stripe to
// retry a failed delete; the signup form just carries on).
//
// Request shapes follow Mailchimp's published OpenAPI spec (checked Dec 2026):
//   POST   /audiences/{audience_id}/contacts               (Audiences BETA "Add Contact")
//   GET    /audiences/{audience_id}/contacts/{email:md5 | sms:sha256}
//   PATCH  /audiences/{audience_id}/contacts/{contact_id}
//   GET    /ecommerce/stores/{store_id}/carts/{cart_id}
//   POST   /ecommerce/stores/{store_id}/carts
//   PATCH  /ecommerce/stores/{store_id}/carts/{cart_id}
//   PATCH  /ecommerce/stores/{store_id}/carts/{cart_id}/lines/{line_id}
//   POST   /ecommerce/stores/{store_id}/carts/{cart_id}/lines
//   DELETE /ecommerce/stores/{store_id}/carts/{cart_id}
import crypto from "node:crypto";
import { mailchimpConfig, mailchimpRequest } from "./mailchimp-client.js";
import { PLANS, isPlan } from "./catalog.js";
import { log } from "./log.js";

// Its own tag, distinct from the popup's "SMS Consent": removing it on an untick never touches
// consent someone gave through the popup, and a journey can target exactly this permission.
export const SMS_TAG = "Checkout SMS Consent";
const LINE_ID = "l1";   // a cart holds exactly one plan, so it has exactly one line

// Which SMS marketing_consent value a ticked box maps to. Per Mailchimp's beta docs:
//   double opt-in audience: "consented" -> contact is PENDING until they confirm (recommended)
//                           "confirmed" -> subscribed at once, SKIPPING double opt-in
//   single opt-in audience: "consented" is not supported; only "confirmed" works
// Default "consented" fails safe: it never skips a confirmation step the audience asks for.
export function smsConsentStatus() {
  const v = String(process.env.MAILCHIMP_SMS_CONSENT_STATUS || "consented").trim().toLowerCase();
  return v === "consented" || v === "confirmed" ? v : "";
}

export function allowedForTesting(email, phoneE164) {
  const list = mailchimpConfig().allowlist;
  if (!list.length) return true;
  return list.includes(String(email || "").trim().toLowerCase()) || (!!phoneE164 && list.includes(phoneE164.toLowerCase()));
}

function fail(step, e) {
  const out = { ok: false, step, status: (e && e.status) || 0, error: String((e && e.message) || e).slice(0, 200) };
  log.error("mailchimp_cart.failed", out);
  return out;
}

// ---- Contact (SMS consent) -------------------------------------------------------------
// Only ever called when the customer TICKED the SMS box and gave a valid number. Without
// consent this is not called at all, so no SMS channel, phone or consent value is sent.
//
// Email consent is never changed on a contact that exists:
//   not in the audience  -> POST. Mailchimp requires an email consent value here, so it gets
//                           "unknown" (non-subscribed): nobody agreed to marketing email.
//   already there        -> PATCH with sms_channel and the tag only, no email_channel at all.
//                           This includes the non-subscribed contact Mailchimp creates by itself
//                           from a cart, when an earlier contact call failed.
// The POST does NOT use update_existing: that also matches on phone, so it could write "unknown"
// over the email consent of a subscriber. If the contact appears in between, the POST fails and
// the next sync finds it and PATCHes.
//
// The form is public: anyone can type any email and any number. So a contact is REFUSED
// ({ refused: true }, nothing written) when the change would take over someone's record:
//   - the contact already has a different number, unless it is the one this same sign-up gave
//     before (replacesPhone), i.e. the customer correcting it
//   - the number is on another contact
//   - the contact opted out of SMS on this number (STOP): only they can undo that
const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

async function phoneTaken(base, phoneE164, ownId) {
  const r = await mailchimpRequest("GET", base + "/sms:" + sha256(phoneE164), null, { allow404: true });
  return !r.notFound && (r.data || {}).id !== ownId;
}

export async function upsertSmsContact({ email, phoneE164, capturedAt, replacesPhone }) {
  const cfg = mailchimpConfig();
  if (!cfg.audienceId) return fail("contact", new Error("MAILCHIMP_AUDIENCE_ID not set"));
  const status = smsConsentStatus();
  if (!status) return fail("contact", new Error("MAILCHIMP_SMS_CONSENT_STATUS must be consented or confirmed"));
  if (!email || !phoneE164) return fail("contact", new Error("email and phone required"));

  const clean = String(email).trim().toLowerCase();
  const consent = { status };
  // The spec accepts captured_at for SMS only with "confirmed".
  if (status === "confirmed" && capturedAt) consent.captured_at = new Date(capturedAt * 1000).toISOString();
  const sms_channel = { sms_phone: phoneE164, marketing_consent: consent };
  const tags = [SMS_TAG];          // append-only
  const base = "audiences/" + cfg.audienceId + "/contacts";
  const live = "?data_mode=live";  // so Mailchimp runs its opt-in workflow for this change
  const refuse = (why) => Object.assign(fail("contact", new Error(why)), { refused: true });
  try {
    const found = await mailchimpRequest("GET", base + "/email:" + md5(clean), null, { allow404: true });
    if (!found.dryRun && !found.notFound) {
      const c = found.data || {};
      if (!c.id) return fail("contact", new Error("existing contact has no id"));
      const sms = c.sms_channel || {};
      // Already SMS-subscribed on this number: only add the tag. Sending "consented" again
      // could put a confirmed subscriber back to pending.
      const same = sms.sms_phone === phoneE164;
      const smsStatus = (sms.effective_subscription_status || {}).value;
      const subscribed = same && smsStatus === "subscribed";
      if (same && smsStatus === "unsubscribed") return refuse("contact opted out of SMS on this number");
      if (sms.sms_phone && !same && sms.sms_phone !== replacesPhone) return refuse("contact already has a different phone");
      if (!same && await phoneTaken(base, phoneE164, c.id)) return refuse("phone already belongs to another contact");
      await mailchimpRequest("PATCH", base + "/" + encodeURIComponent(c.id) + live, subscribed ? { tags } : { sms_channel, tags });
      return { ok: true, updated: true, alreadySubscribed: subscribed, consentStatus: status };
    }
    if (!found.dryRun && await phoneTaken(base, phoneE164, "")) return refuse("phone already belongs to another contact");
    const r = await mailchimpRequest("POST", base + live, {
      email_channel: { email: clean, marketing_consent: { status: "unknown" } },
      sms_channel,
      tags,
    });
    return { ok: true, created: true, dryRun: !!r.dryRun, consentStatus: status };
  } catch (e) { return fail("contact", e); }
}

// The beta contacts API cannot record an SMS opt-out ("denied" is not accepted for SMS), so a
// box ticked and then unticked can only be handled by removing the consent tag (which gates
// our own campaigns) and flagging the contact for a manual unsubscribe in Mailchimp.
export async function removeSmsTag(email) {
  const cfg = mailchimpConfig();
  const clean = String(email || "").trim().toLowerCase();
  if (!cfg.audienceId || !clean) return fail("untag", new Error("audience or email missing"));
  const hash = crypto.createHash("md5").update(clean).digest("hex");
  try {
    const r = await mailchimpRequest("POST", "lists/" + cfg.audienceId + "/members/" + hash + "/tags",
      { tags: [{ name: SMS_TAG, status: "inactive" }] }, { allow404: true });
    return { ok: true, dryRun: !!r.dryRun, notFound: !!r.notFound };
  } catch (e) { return fail("untag", e); }
}

// ---- Cart ------------------------------------------------------------------------------
export function buildCart({ cartId, customerId, email, firstName, lastName, plan, priceDollars, checkoutUrl }) {
  return {
    id: cartId,
    customer: {
      id: customerId,
      email_address: String(email || "").trim().toLowerCase(),
      opt_in_status: false,            // no email-marketing consent is asked for at checkout
      first_name: firstName || "",
      last_name: lastName || "",
    },
    checkout_url: checkoutUrl,
    currency_code: "USD",
    order_total: priceDollars,
    lines: [{ id: LINE_ID, product_id: plan, product_variant_id: plan, quantity: 1, price: priceDollars }],
  };
}

export async function upsertCart(input) {
  const cfg = mailchimpConfig();
  if (!cfg.storeId) return fail("cart", new Error("MAILCHIMP_STORE_ID not set"));
  if (!isPlan(input.plan)) return fail("cart", new Error("unknown plan"));
  const cart = buildCart(input);
  const base = "ecommerce/stores/" + cfg.storeId + "/carts";
  try {
    const existing = await mailchimpRequest("GET", base + "/" + encodeURIComponent(cart.id), null, { allow404: true });
    if (existing.dryRun || existing.notFound) {
      const r = await mailchimpRequest("POST", base, cart);
      return { ok: true, created: true, dryRun: !!r.dryRun };
    }
    // Update in place: the total and link on the cart, and the single line by its own id
    // (the spec doesn't say whether a PATCHed lines array replaces or merges, so avoid it).
    await mailchimpRequest("PATCH", base + "/" + encodeURIComponent(cart.id),
      { order_total: cart.order_total, checkout_url: cart.checkout_url, currency_code: cart.currency_code });
    const line = cart.lines[0];
    const lp = await mailchimpRequest("PATCH", base + "/" + encodeURIComponent(cart.id) + "/lines/" + LINE_ID,
      { product_id: line.product_id, product_variant_id: line.product_variant_id, quantity: line.quantity, price: line.price },
      { allow404: true });
    if (lp.notFound) await mailchimpRequest("POST", base + "/" + encodeURIComponent(cart.id) + "/lines", line);
    return { ok: true, updated: true };
  } catch (e) { return fail("cart", e); }
}

// 404 counts as success: the cart is gone either way.
export async function deleteCart(cartId) {
  const cfg = mailchimpConfig();
  if (!cartId) return { ok: true, skipped: "no cart id" };
  if (!cfg.storeId) return fail("delete", new Error("MAILCHIMP_STORE_ID not set"));
  try {
    const r = await mailchimpRequest("DELETE", "ecommerce/stores/" + cfg.storeId + "/carts/" + encodeURIComponent(cartId), null, { allow404: true });
    return { ok: true, dryRun: !!r.dryRun, alreadyGone: !!r.notFound };
  } catch (e) { return fail("delete", e); }
}

export { PLANS };
