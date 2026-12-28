// Structured logging for the Mailchimp cart sync and the webhook. One JSON line per event,
// which is what Vercel's log view searches best.
//
// Personal data never reaches the log: emails, phone numbers and names are masked here,
// whatever key they arrive under, so a call site can pass a payload without thinking about it.

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// 10+ digits, optionally with +, spaces, dashes, dots or brackets between them.
const PHONE_RE = /\+?\d[\d\s().-]{8,}\d/g;
const SECRET_KEY_RE = /(api[_-]?key|secret|token|authorization|password|pw)$/i;
const PII_KEY_RE = /(email|phone|first_name|last_name|fname|lname|name)$/i;
// The cart token doubles as the secret in the reminder link (it reopens a pre-filled cart), so
// it is masked wherever it appears: in a Mailchimp path, a link, or as a cart id.
const CART_TOKEN_IN_TEXT_RE = /([?&]cart=|\/carts\/)[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
// Hashed emails / phones in a Mailchimp contact path: a phone hash is easily reversed.
const CONTACT_HASH_RE = /\b(email|sms):[a-f0-9]{32,64}\b/g;
const CART_TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

export function maskEmail(v) {
  const s = String(v || "");
  const at = s.indexOf("@");
  if (at < 1) return "***";
  return s.charAt(0) + "***@" + s.slice(at + 1).replace(/^[^.]+/, (d) => d.charAt(0) + "***");
}

export function maskPhone(v) {
  const d = String(v || "").replace(/\D/g, "");
  return d.length >= 4 ? "***" + d.slice(-4) : "***";
}

function maskString(s) {
  return String(s).replace(CART_TOKEN_IN_TEXT_RE, "$1[redacted]").replace(CONTACT_HASH_RE, "$1:[redacted]").replace(EMAIL_RE, maskEmail).replace(PHONE_RE, maskPhone);
}

export function redact(value, key, depth) {
  depth = depth || 0;
  if (value === null || value === undefined) return value;
  if (depth > 6) return "[deep]";
  if (key && SECRET_KEY_RE.test(key)) return "[redacted]";
  if (typeof value === "string") {
    if (key && /id$/i.test(key) && CART_TOKEN_RE.test(value)) return "[redacted]";
    if (key && PII_KEY_RE.test(key)) return /@/.test(value) ? maskEmail(value) : (/\d{4}/.test(value) ? maskPhone(value) : (value ? value.charAt(0) + "***" : ""));
    return maskString(value);
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, key, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value)) out[k] = redact(value[k], k, depth + 1);
    return out;
  }
  return value;
}

function emit(level, event, fields) {
  const line = JSON.stringify(Object.assign({ level, event, at: new Date().toISOString() }, redact(fields || {})));
  // eslint-disable-next-line no-console
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
}

export const log = {
  info: (event, fields) => emit("info", event, fields),
  warn: (event, fields) => emit("warn", event, fields),
  error: (event, fields) => emit("error", event, fields),
};
