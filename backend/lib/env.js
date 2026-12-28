// What environment is this? Preview deployments run on Stripe's sandbox but still share the
// Shopify, Workiz, Zapier, Resend and Upstash credentials with Production, so anything that
// would reach a real system checks here first.
//
// Read on every call rather than at import, so tests can switch it per case.
import { log } from "./log.js";

export function isTestMode() {
  return String(process.env.STRIPE_SECRET_KEY || "").trim().startsWith("sk_test");
}

// True (and logged) when `effect` must not run because Stripe is in test mode.
export function skipInTestMode(effect) {
  if (!isTestMode()) return false;
  log.info("side_effect.skipped", { effect, message: "skipped (test mode)" });
  return true;
}

// Upstash is shared, so every key written outside Production gets its own namespace.
// Production keys are unchanged.
export function kvKey(key) {
  return (process.env.VERCEL_ENV === "production" ? "" : "preview:") + key;
}
