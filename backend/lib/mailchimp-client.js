// Small Mailchimp Marketing API client for the abandoned-cart sync.
//
// Separate from lib/mailchimp.js (the popup / customer-tag code) on purpose: everything here
// sits behind MAILCHIMP_CART_SYNC_ENABLED, has timeouts and bounded retries, and logs what it
// does. With the flag off it makes NO network call and logs the request it would have sent.
//
// Config is read on every call rather than at import, so a flag change in Vercel takes effect
// on the next request and tests can switch it per case.
//
//   MAILCHIMP_API_KEY             required  (e.g. 0123abcd...-us19)
//   MAILCHIMP_SERVER_PREFIX       optional  falls back to the part of the key after the dash
//   MAILCHIMP_AUDIENCE_ID         optional  falls back to MAILCHIMP_LIST_ID
//   MAILCHIMP_STORE_ID            required for cart calls
//   MAILCHIMP_CART_SYNC_ENABLED   "true" to send; anything else (default) = dry run, log only
//   MAILCHIMP_TIMEOUT_MS          per attempt, default 2500
//   MAILCHIMP_RETRIES             retries after the first attempt, default 2
//   MAILCHIMP_RETRY_BASE_MS       backoff base, default 250 (250ms, 500ms, ...)
import { log } from "./log.js";

const TRUE = /^(1|true|yes|on)$/i;

export function mailchimpConfig() {
  const env = process.env;
  const apiKey = String(env.MAILCHIMP_API_KEY || "").trim();
  const prefix = String(env.MAILCHIMP_SERVER_PREFIX || "").trim() || (apiKey.includes("-") ? apiKey.split("-").pop() : "");
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
  return {
    apiKey,
    prefix,
    audienceId: String(env.MAILCHIMP_AUDIENCE_ID || env.MAILCHIMP_LIST_ID || "").trim(),
    storeId: String(env.MAILCHIMP_STORE_ID || "").trim(),
    enabled: TRUE.test(String(env.MAILCHIMP_CART_SYNC_ENABLED || "")),
    timeoutMs: num(env.MAILCHIMP_TIMEOUT_MS, 2500),
    retries: Math.min(5, num(env.MAILCHIMP_RETRIES, 2)),
    retryBaseMs: num(env.MAILCHIMP_RETRY_BASE_MS, 250),
    // Staging safety: when set, only these emails / E.164 phones are ever synced.
    allowlist: String(env.MAILCHIMP_TEST_ALLOWLIST || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}

export class MailchimpError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.status = status || 0;
    this.detail = detail || "";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryable = (status) => status === 429 || status >= 500 || status === 0;

// Path without the /3.0 prefix, e.g. "ecommerce/stores/abc/carts/xyz".
// Returns { status, data } on success, { status: 404, notFound: true } when allow404,
// { dryRun: true } with the flag off. Throws MailchimpError on any other failure.
export async function mailchimpRequest(method, path, body, opts) {
  const o = opts || {};
  const cfg = mailchimpConfig();
  const fetchImpl = o.fetch || globalThis.fetch;

  // ignoreFlag: only the manual setup script, run with --apply, uses this.
  if (!cfg.enabled && !o.ignoreFlag) {
    log.info("mailchimp.dry_run", { method, path, body: body || null });
    return { dryRun: true };
  }
  if (!cfg.apiKey || !cfg.prefix) throw new MailchimpError("Mailchimp not configured (MAILCHIMP_API_KEY / MAILCHIMP_SERVER_PREFIX)", 0);

  const url = "https://" + cfg.prefix + ".api.mailchimp.com/3.0/" + String(path).replace(/^\/+/, "");
  const headers = {
    // Basic auth with the API key, as the rest of the codebase and Mailchimp's spec (basicAuth) use.
    Authorization: "Basic " + Buffer.from("anystring:" + cfg.apiKey).toString("base64"),
    "Content-Type": "application/json",
  };

  let lastErr = null;
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    if (attempt > 0) {
      const wait = Math.min(2000, (lastErr && lastErr.retryAfterMs) || cfg.retryBaseMs * Math.pow(2, attempt - 1));
      await sleep(wait + Math.floor(Math.random() * (cfg.retryBaseMs / 2 + 1)));
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs);
    const started = Date.now();
    try {
      const res = await fetchImpl(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
      const text = await res.text().catch(() => "");
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
      const ms = Date.now() - started;
      if (res.ok) {
        log.info("mailchimp.ok", { method, path, status: res.status, ms, attempt });
        return { status: res.status, data };
      }
      if (res.status === 404 && o.allow404) {
        log.info("mailchimp.not_found", { method, path, ms, attempt });
        return { status: 404, notFound: true, data };
      }
      const err = new MailchimpError(data.title || ("Mailchimp HTTP " + res.status), res.status, data.detail || "");
      const ra = Number(res.headers && res.headers.get && res.headers.get("retry-after"));
      if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000;
      lastErr = err;
      log.warn("mailchimp.http_error", { method, path, status: res.status, title: data.title || "", detail: data.detail || "", ms, attempt });
      if (!retryable(res.status)) throw err;
    } catch (e) {
      if (e instanceof MailchimpError && !retryable(e.status)) throw e;
      if (!(e instanceof MailchimpError)) {
        lastErr = new MailchimpError(e && e.name === "AbortError" ? "Mailchimp timeout" : "Mailchimp network error: " + ((e && e.message) || e), 0);
        log.warn("mailchimp.network_error", { method, path, error: lastErr.message, attempt });
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new MailchimpError("Mailchimp request failed", 0);
}
