// The SMS consent disclosure shown on the signup page, kept server-side by version.
//
// The browser sends only the version ID it displayed; the record we keep points at the text
// below. Never edit a published version's text: add a new version, point CURRENT at it, and
// change the checkbox in theme/sections/signup-flow.liquid to match (a test compares them).
//
// v1 was the build-time draft and was never published; it stays only so a record that names
// it (from a test deployment) still resolves. v2 is the wording approved for launch.
export const SMS_CONSENT_VERSIONS = {
  "2026-12-cart-v2": {
    label: "Text me my cart link if I don't finish signing up, plus service reminders",
    fine: "By checking this box, you agree to receive automated text messages from Clean Bins 360 at the number provided, " +
      "including reminders about items left in your cart, service reminders and occasional offers. " +
      "Consent is not a condition of purchase. Message frequency varies. Msg & data rates may apply. " +
      "Reply STOP to cancel, HELP for help. See our Terms and Privacy Policy.",
  },
  "2026-12-cart-v1": {
    label: "Yes, text me reminders about my order, including if I leave items in my cart, and occasional offers.",
    fine: "Recurring marketing texts from Clean Bins 360 at the number above, sent by automatic dialling system. " +
      "Consent is not a condition of purchase. Message frequency varies. Msg and data rates may apply. " +
      "Reply STOP to opt out, HELP for help. See our Privacy Policy and Terms.",
  },
};

export const CURRENT_SMS_CONSENT_VERSION = "2026-12-cart-v2";

export function disclosureText(version) {
  const v = SMS_CONSENT_VERSIONS[version];
  return v ? v.label + " " + v.fine : "";
}

// Versions that may be shown on the page today, and so the only ones accepted for NEW consent.
// Older versions stay in SMS_CONSENT_VERSIONS so existing records still resolve to their text.
export const ACCEPTED_SMS_CONSENT_VERSIONS = [CURRENT_SMS_CONSENT_VERSION];

export function isAcceptedVersion(version) {
  return ACCEPTED_SMS_CONSENT_VERSIONS.includes(String(version || ""));
}

export function isKnownVersion(version) {
  return Object.prototype.hasOwnProperty.call(SMS_CONSENT_VERSIONS, String(version || ""));
}

// "+1" + 10 digits from any of (818) 925-2467, 818-925-2467, 8189252467, 18189252467.
// Returns "" for anything that is not a valid US number.
export function toE164(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  return /^[2-9]\d{9}$/.test(d) ? "+1" + d : "";
}
