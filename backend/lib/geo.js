// Service-area geography.
//
// Most ZIPs are all-or-nothing: the ZIP is served or it is not. One is not. 93012 is
// Camarillo's ZIP, and only the Santa Rosa Valley part of it is served - there is no separate
// ZIP for the valley. Google does label it as its own locality, so the city name is what
// separates the two, and that is what the rules here encode.
//
// Two principles run through this file:
//
//   * Refusing a genuine customer is far worse than accepting one slightly out of area. The
//     first loses a sale and reads as a broken website; the second is a scheduling annoyance
//     the owner can sort out by phone. So every uncertain case is ALLOWED through, and only a
//     confident mismatch is refused.
//   * A lookup may never block a sign-up. If Google is slow, down, or answers about a
//     different town, the lookup is discarded and the submitted city is used instead.
import { siteUrl } from "./site.js";

// "93012:Santa Rosa Valley" (comma-separated for more than one) -> { "93012": "Santa Rosa Valley" }
export function parseZipCityRules(spec) {
  const out = {};
  for (const part of String(spec || "").split(",")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const zip = part.slice(0, i).trim();
    const city = part.slice(i + 1).trim();
    if (/^\d{5}$/.test(zip) && city) out[zip] = city;
  }
  return out;
}

// A city reduced to the letters in it. Empty means the text carries no usable city name -
// blank, whitespace, digits, punctuation - which is treated as absent information rather than
// as a wrong answer.
export function normCity(s) {
  return String(s || "").toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
}

// Is this the city the rule asks for? Deliberately forgiving: postal forms abbreviate
// ("Santa Rosa Vly", "Santa Rosa Va") and people drop the last word, and none of those should
// cost someone their sign-up. A different town still fails, which is the case that matters.
export function cityMatches(got, need) {
  const g = normCity(got), w = normCity(need);
  if (!g || !w) return false;
  if (g === w) return true;
  const stem = w.split(" ").slice(0, 2).join(" ");
  return stem.length > 3 && g.indexOf(stem) === 0;
}

// The decision itself, with no I/O so it can be tested exhaustively.
//   zips         - the flat ZIP allowlist
//   rules        - from parseZipCityRules; a ZIP listed here needs its city checked too
//   verifiedCity - a locality Google corroborated, or null/"" when there wasn't one
export function areaDecision({ zip, city, zips, rules, verifiedCity }) {
  const z = String(zip || "").trim();
  if (!Array.isArray(zips) || zips.indexOf(z) < 0) return { ok: false, reason: "zip-not-served" };
  const need = (rules || {})[z];
  if (!need) return { ok: true, reason: "zip-served" };
  const got = verifiedCity || city;
  // No usable city name - blank, or text with no letters in it. That is absent information,
  // not a wrong answer, so let it through; the form's required-field check and the owner both
  // catch it later. Refusing here would also put this layer at odds with the browser, which
  // allows it, and the two disagreeing is how a customer ends up refused at the payment step.
  if (!normCity(got)) return { ok: true, reason: "no-city-to-check" };
  if (cityMatches(got, need)) return { ok: true, reason: "city-match" };
  return { ok: false, reason: "city-mismatch", need, got: String(got).trim() };
}

// The Google Maps browser key. It lives in the published theme's sign-up template as a section
// setting, so it is read from the public page once and kept for the life of the instance -
// that needs no Admin API permission and cannot be broken by the Admin token's scopes. An env
// var overrides it.
let MAPS_KEY = null;
export async function mapsKey() {
  if (MAPS_KEY !== null) return MAPS_KEY;
  MAPS_KEY = "";
  const fromEnv = String(process.env.GOOGLE_MAPS_KEY || "").trim();
  if (fromEnv) { MAPS_KEY = fromEnv; return MAPS_KEY; }
  try {
    const r = await fetch(siteUrl("/pages/signup"), { headers: { "User-Agent": "cleanbins360-admin" } });
    if (r.ok) {
      const html = await r.text();
      const m = html.match(/maps\.googleapis\.com\/maps\/api\/js\?key=([A-Za-z0-9_\-]+)/);
      if (m) MAPS_KEY = m[1];
    }
  } catch (e) { /* a convenience, never a reason to fail */ }
  return MAPS_KEY;
}

// For tests, so one case cannot leak a cached key into the next.
export function _resetMapsKey() { MAPS_KEY = null; }

// Ask Google which locality an address actually sits in. Returns the locality string, or null
// for "could not establish it" - callers must treat null as no information, never as a refusal.
//
// The ZIP check is the important part. Places text search will cheerfully answer about a
// different town when it cannot find the address given: a made-up street in Santa Rosa Valley
// came back as Carpinteria, 93013. Trusting that would refuse real customers over a typo. So
// the answer only counts when it agrees with the ZIP that was submitted.
export async function verifyLocality({ address, city, zip, key, timeoutMs }) {
  const z = String(zip || "").trim();
  if (!key || !z || !String(address || "").trim()) return null;
  const textQuery = [address, city, "CA", z].filter(Boolean).join(", ");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 3000);
  try {
    const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      signal: ctl.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "places.addressComponents",
      },
      body: JSON.stringify({ textQuery, regionCode: "US", maxResultCount: 1 }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const p = (j.places || [])[0];
    if (!p) return null;
    const comp = (t) => {
      const c = (p.addressComponents || []).find((x) => (x.types || []).indexOf(t) > -1);
      return c ? c.longText : "";
    };
    if (comp("postal_code") !== z) return null;      // answered about somewhere else
    return comp("locality") || comp("sublocality") || comp("postal_town") || null;
  } catch (e) {
    return null;                                      // timed out, offline, blocked - no opinion
  } finally {
    clearTimeout(timer);
  }
}
