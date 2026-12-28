// Lightweight rate limiter on Upstash Redis via REST (no SDK, matches our fetch style).
// Fails OPEN if Upstash is unset/unreachable — we never lock out legit users if the limiter is down.
import { kvKey } from "./env.js";

const URL = process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

export function clientIp(req) {
  const xff = req.headers["x-forwarded-for"] || "";
  return (xff.split(",")[0] || "").trim() || (req.socket && req.socket.remoteAddress) || "unknown";
}

// Returns { allowed: boolean }. Allows up to `max` hits per `windowSec` seconds for `key`.
export async function rateLimit(key, max, windowSec) {
  if (!URL || !TOKEN) return { allowed: true };
  const k = kvKey("rl:" + key);
  try {
    const r = await fetch(URL + "/incr/" + encodeURIComponent(k), { headers: { Authorization: "Bearer " + TOKEN } });
    const j = await r.json();
    const count = Number(j.result || 0);
    if (count === 1) {
      // first hit in the window — set the expiry
      await fetch(URL + "/expire/" + encodeURIComponent(k) + "/" + windowSec, { headers: { Authorization: "Bearer " + TOKEN } });
    }
    return { allowed: count <= max, count: count };
  } catch (e) {
    return { allowed: true }; // fail open
  }
}
