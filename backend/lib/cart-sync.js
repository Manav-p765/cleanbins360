// Cart state for the Mailchimp abandoned-cart flow, kept on the Stripe customer (there is no
// database). Four metadata keys, to stay well inside Stripe's 50-key limit:
//
//   mc_cart_token  the cart's ID in Mailchimp AND the secret in the recovery link. 128 random
//                  bits. Its own key so it can be found with Stripe search. Removed (set to "")
//                  once the purchase completes, which invalidates the link.
//   mc_cart        JSON {at: issued, st: new|open|deleted|revoking|revoked|converted, sig, cp,
//                  pd: [old tokens whose Mailchimp cart still has to be deleted]}
//   sms_consent    JSON {v: yes|no, ver: disclosure version, at, phone (E.164), n, revoked_at?}
//                  (n counts changes, so "the contact has this consent" is exact even when two
//                  changes land in the same second)
//   mc_converted   JSON {at, amount} written by the Stripe webhook on payment
//
// The disclosure TEXT for a version lives in lib/sms-consent.js.
import crypto from "node:crypto";
import { siteUrl } from "./site.js";
import { log } from "./log.js";
import { isAcceptedVersion } from "./sms-consent.js";
import { upsertSmsContact, upsertCart, deleteCart, removeSmsTag, allowedForTesting } from "./mailchimp-cart.js";

export const MD = { token: "mc_cart_token", cart: "mc_cart", consent: "sms_consent", converted: "mc_converted" };
export const TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
export const STRIPE_METADATA_MAX_KEYS = 50;

export function newCartToken() { return crypto.randomBytes(16).toString("base64url"); }

export function readJson(meta, key) {
  try { const v = JSON.parse((meta || {})[key] || ""); return v && typeof v === "object" ? v : null; }
  catch (e) { return null; }
}

export function checkoutUrl(token) {
  const base = String(process.env.CHECKOUT_BASE_URL || siteUrl("/pages/signup")).trim();
  return base + (base.includes("?") ? "&" : "?") + "cart=" + encodeURIComponent(token);
}

// Only the fields that matter to the reminder. Names and address edits are not material, so
// they never touch Mailchimp (each cart update may restart Mailchimp's timer).
export function materialSig({ plan, bins, phoneE164, smsYes }) {
  return crypto.createHash("sha256").update([plan, bins, phoneE164 || "", smsYes ? 1 : 0].join("|")).digest("hex").slice(0, 16);
}

// Would writing `updates` push the customer over Stripe's key limit? ("" deletes a key.)
export function fitsMetadata(existing, updates) {
  const keys = new Set(Object.keys(existing || {}).filter((k) => existing[k] !== "" && existing[k] != null));
  for (const [k, v] of Object.entries(updates || {})) { if (v === "" || v == null) keys.delete(k); else keys.add(k); }
  return keys.size <= STRIPE_METADATA_MAX_KEYS;
}

// Decide the consent record from what the form sent. `asked` is false for callers that never
// showed the box (the theme published before this change, staff phone sign-ups).
export function consentRecord(prev, { asked, smsYes, version, phoneE164, now }) {
  if (!asked) return { record: prev, changed: false, revoked: false };
  const yes = !!(smsYes && phoneE164 && isAcceptedVersion(version));
  if (smsYes && !yes) log.warn("sms_consent.rejected", { reason: !phoneE164 ? "no valid phone" : "disclosure version not accepted", version: String(version || "") });
  const wasYes = !!(prev && prev.v === "yes");
  // Box still ticked but the number is mid-edit (or invalid): not a change of mind. Keep the
  // existing record; the sync pauses the cart until the phone is valid again.
  if (smsYes && !yes && wasYes) return { record: prev, changed: false, revoked: false };
  const n = ((prev && Number(prev.n)) || 0) + 1;
  if (yes) {
    const same = wasYes && prev.phone === phoneE164 && prev.ver === version;
    return { record: same ? prev : { v: "yes", ver: version, at: now, phone: phoneE164, n }, changed: !same, revoked: false };
  }
  if (!prev || prev.v === "yes") {
    const rec = { v: "no", ver: isAcceptedVersion(version) ? version : "", at: now, n };
    // Remember the number consent was last given for, so re-consenting with another number
    // later still kills any link already texted to this one.
    if (wasYes) { rec.revoked_at = now; rec.last_phone = prev.phone; }
    return { record: rec, changed: true, revoked: wasYes };
  }
  return { record: prev, changed: false, revoked: false };
}

// Step 1, BEFORE any Mailchimp call: the consent record and the cart token, written to Stripe
// together with the lead. Saving the token first means a Mailchimp cart can never exist under
// an ID we have lost (which would leave a reminder pointing at a dead link).
// Returns { updates, ctx } — write `updates` into the customer's metadata, pass ctx to step 2.
export function prepareLead(prevMeta, { smsAsked, smsYes, consentVersion, phoneE164, now }) {
  const t = now || Math.floor(Date.now() / 1000);
  const meta = prevMeta || {};
  const prevCart = readJson(meta, MD.cart) || {};
  const updates = {};
  const c = consentRecord(readJson(meta, MD.consent), { asked: smsAsked, smsYes, version: consentVersion, phoneE164, now: t });
  if (c.changed) updates[MD.consent] = JSON.stringify(c.record);

  // The number this sign-up gave consent for before, so a correction can replace it in Mailchimp.
  const before = readJson(meta, MD.consent);
  const prevPhone = before ? (before.phone || before.last_phone || "") : "";

  let token = meta[MD.token] || "";
  let issued = Number(prevCart.at) || 0;
  let retire = false;
  if (prevCart.st !== "converted") {
    if (token && issued && t - issued > TOKEN_TTL_SEC) retire = true;
    // Consent now for a different number than it was last given for (even with an untick in
    // between): any link already texted to the old number must die.
    const prevConsent = readJson(meta, MD.consent);
    const lastPhone = prevConsent ? (prevConsent.v === "yes" ? prevConsent.phone : prevConsent.last_phone) : "";
    if (token && c.changed && c.record && c.record.v === "yes" && lastPhone && lastPhone !== c.record.phone) retire = true;
    if (retire || !token) {
      // The old token is kept in pd until its Mailchimp cart is really deleted (retried on
      // every sync and at payment), so a failed delete can never orphan a cart.
      const pd = (prevCart.pd || []).concat(retire && token ? [token] : []).slice(-10);
      token = newCartToken(); issued = t;
      updates[MD.token] = token;
      // A fresh token is a fresh cart; a revocation (done or still pending) carries over.
      const st = prevCart.st === "revoked" || prevCart.st === "revoking" ? prevCart.st : "new";
      updates[MD.cart] = JSON.stringify({ at: issued, st, sig: "", cp: 0, pd });
    }
  }
  return { updates, ctx: { token, consent: c.record, revoked: c.revoked, prevPhone, now: t } };
}

// Step 2: one sync of a lead's cart to Mailchimp. `meta` is the customer's metadata AFTER
// step 1 was written. Returns the mc_cart update to write back and what happened.
// Never throws; every Mailchimp call inside already catches its own errors.
export async function syncLeadCart(input) {
  const { customerId, meta, ctx, email, firstName, lastName, plan, bins, priceDollars, phoneE164, empty } = input;
  const prevCart = readJson(meta, MD.cart) || {};
  const out = {};
  const result = { actions: [] };

  if (prevCart.st === "converted") return { metadata: out, result: { skipped: "converted" } };

  const c = { record: ctx.consent, revoked: ctx.revoked };
  const consentYes = !!(c.record && c.record.v === "yes");
  const token = ctx.token;
  const cart = { at: Number(prevCart.at) || ctx.now, st: prevCart.st || "new", sig: prevCart.sig || "", cp: prevCart.cp || 0, pd: prevCart.pd || [] };

  // Carts of retired tokens: delete; keep any that failed for the next sync.
  if (cart.pd.length) {
    const left = [];
    for (const old of cart.pd) {
      const d = await deleteCart(old);
      if (!d.ok) left.push(old);
    }
    result.actions.push({ retiredDeleted: cart.pd.length - left.length, retiredPending: left.length });
    cart.pd = left;
  }

  // Ticked, then unticked: Mailchimp's API can't record an SMS opt-out, so make sure no cart
  // exists to trigger a text, take the consent tag off, and flag it for a manual unsubscribe.
  // (Ticking the box again is fresh consent, so it lifts an earlier revocation.)
  // If the cleanup fails the state is "revoking", and it is retried on every later sync until
  // both calls succeed (a cart left behind would still trigger a text).
  if (c.revoked || (!consentYes && (prevCart.st === "revoked" || prevCart.st === "revoking"))) {
    if (c.revoked || prevCart.st === "revoking") {
      if (c.revoked) log.warn("sms_consent.revoked_manual_unsubscribe_needed", { customerId, email });
      const d = await deleteCart(token);
      const t = await removeSmsTag(email);
      result.actions.push({ revokedDelete: d.ok, untag: t.ok });
      // Done only when this cart AND every retired cart are gone.
      cart.st = d.ok && t.ok && !cart.pd.length ? "revoked" : "revoking";
      if (cart.st === "revoking") log.error("sms_consent.revocation_cleanup_failed", { customerId, deleted: d.ok, untagged: t.ok, retiredPending: cart.pd.length });
    } else {
      cart.st = "revoked";
    }
    out[MD.cart] = JSON.stringify(cart);
    result.skipped = "sms consent revoked";
    return { metadata: out, result };
  }

  // No Mailchimp cart at all unless the box is ticked AND the number on the form is the valid
  // number that consent was given for. Anything else removes a cart that exists.
  const eligible = consentYes && !!phoneE164 && c.record.phone === phoneE164;
  if (empty || !eligible) {
    if (!eligible) result.skipped = !consentYes ? "no sms consent" : "phone not valid";
    if (cart.st === "open") {
      const d = await deleteCart(token);
      result.actions.push({ [empty ? "emptyDelete" : "noConsentDelete"]: d.ok });
      if (d.ok && !d.dryRun) { cart.st = "deleted"; cart.sig = ""; }
    }
    out[MD.cart] = JSON.stringify(cart);
    return { metadata: out, result };
  }

  const sig = materialSig({ plan, bins, phoneE164, smsYes: consentYes });
  if (cart.st === "open" && cart.sig === sig && !(consentYes && cart.cp !== c.record.n)) {
    out[MD.cart] = JSON.stringify(cart);
    return { metadata: out, result: { skipped: "no material change" } };
  }

  if (!allowedForTesting(email, phoneE164)) {
    log.info("mailchimp_cart.not_in_test_allowlist", { customerId });
    out[MD.cart] = JSON.stringify(cart);
    return { metadata: out, result: { skipped: "not in MAILCHIMP_TEST_ALLOWLIST" } };
  }

  // Contact before cart, so the cart's customer is the contact carrying SMS consent.
  let dryRun = false;
  if (consentYes && cart.cp !== c.record.n) {
    const r = await upsertSmsContact({ email, phoneE164: c.record.phone, capturedAt: c.record.at, replacesPhone: ctx.prevPhone });
    result.actions.push({ contact: r.ok });
    // Not this visitor's contact to change. No cart either: its reminder would be texted to
    // whatever number that contact already has.
    if (r.refused) {
      if (cart.st === "open") {
        const d = await deleteCart(token);
        result.actions.push({ refusedDelete: d.ok });
        if (d.ok) { cart.st = "deleted"; cart.sig = ""; }
      }
      out[MD.cart] = JSON.stringify(cart);
      return { metadata: out, result: { ...result, skipped: "contact refused" } };
    }
    dryRun = dryRun || !!r.dryRun;
    if (r.ok && !r.dryRun) cart.cp = c.record.n;
  }
  const r = await upsertCart({
    cartId: token, customerId, email, firstName, lastName, plan, priceDollars, checkoutUrl: checkoutUrl(token),
  });
  result.actions.push({ cart: r.ok, created: !!r.created });
  dryRun = dryRun || !!r.dryRun;
  // Remember what was sent only when it really was sent, so a failure is retried next time.
  if (r.ok && !dryRun) { cart.st = "open"; cart.sig = sig; }
  out[MD.cart] = JSON.stringify(cart);
  result.dryRun = dryRun;
  return { metadata: out, result };
}
