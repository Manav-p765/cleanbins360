// Processed-event store for the Stripe webhook, on the Upstash Redis the rate limiter uses.
//
//   claim(id)    -> "claimed" (go ahead) | "done" (already processed: no-op) | "busy" (another
//                   delivery is processing it right now: ask Stripe to retry later)
//   complete(id) -> mark processed, kept 30 days (Stripe retries for up to 3 days)
//   release(id)  -> forget a failed attempt so Stripe's retry runs it again
//
// Without Upstash configured it fails open ("claimed") and warns: the side effects are
// idempotent on their own (a second cart DELETE is a 404, the converted record is only written
// once), so duplicates stay harmless, just not free.
import { log } from "./log.js";
import { kvKey } from "./env.js";

const DONE_TTL = 30 * 24 * 60 * 60;
const BUSY_TTL = 120;

function cfg() {
  return { url: process.env.UPSTASH_REDIS_REST_URL || "", token: process.env.UPSTASH_REDIS_REST_TOKEN || "" };
}

async function redis(cmd) {
  const { url, token } = cfg();
  const r = await fetch(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error("upstash " + r.status);
  const j = await r.json();
  return j.result;
}

const key = (id) => kvKey("stripe_evt:" + id);

export async function claim(eventId) {
  const { url, token } = cfg();
  if (!url || !token) { log.warn("webhook.idempotency_store_missing", { eventId }); return "claimed"; }
  try {
    const set = await redis(["SET", key(eventId), "processing", "NX", "EX", String(BUSY_TTL)]);
    if (set === "OK") return "claimed";
    const cur = await redis(["GET", key(eventId)]);
    return cur === "done" ? "done" : cur === "processing" ? "busy" : "claimed";
  } catch (e) {
    log.warn("webhook.idempotency_store_error", { eventId, error: String(e.message || e) });
    return "claimed";
  }
}

export async function complete(eventId) {
  const { url, token } = cfg();
  if (!url || !token) return;
  try { await redis(["SET", key(eventId), "done", "EX", String(DONE_TTL)]); }
  catch (e) { log.warn("webhook.idempotency_store_error", { eventId, error: String(e.message || e) }); }
}

export async function release(eventId) {
  const { url, token } = cfg();
  if (!url || !token) return;
  try { await redis(["DEL", key(eventId)]); }
  catch (e) { log.warn("webhook.idempotency_store_error", { eventId, error: String(e.message || e) }); }
}
