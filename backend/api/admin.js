import crypto from "node:crypto";
import { stripe, findCustomerByEmail, getPricing, priceCents, intervalCount, anchorTimestamp, resolveProduct } from "../lib/stripe.js";
import { subscribeToMailchimp, listMailchimpMembers, setMailchimpTags, mailchimpReady, PLAN_TAG, MANAGED_TAGS, tagDiff, ensureMergeField, setMemberMergeField, REFCODE_TAG } from "../lib/mailchimp.js";
import { genReferralCode, findReferrer } from "../lib/referral.js";
import { NEIGHBORHOOD_PROMOS, findNeighborhoodPromo, neighborhoodPriceCents } from "../lib/promos.js";
import { makeAdminSession, verifyAdminSession, adminCookie, clearAdminCookie, getCookie, makeMagicToken, makeEstimateToken, makeStaffToken } from "../lib/auth.js";
import { sendEmail, magicLinkEmail, estimateEmail } from "../lib/email.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";
import { siteUrl, SITE_ORIGIN, backendUrl } from "../lib/site.js";
import { WORKIZ } from "../lib/workiz.js";
import { workizConfigured, workizByEmail } from "../lib/workiz-api.js";
import { NEW_PRICING, PRICING_VERSION, PLAN_BY_MONTHS, INCLUDED_BINS, newTotalCents, binPricedItem, productIdOf, itemTotalCents,
  applyItemVerified, planRecreate, recreateVerified, repriceAudit, repriceOne, checkReprice, undoReprice, findOrphans, pool,
  chargeAudit, clearCredit, removePendingProration, realignToNextCharge, setArrangement, clearArrangement, markNoSubscriptionOk, repriceTrialByRecreate, failedAudit, retryWithCard, cancelDuplicateSub, chargeDraftNow, paymentsSummary, setFollowupNote,
  customerNotes, addCustomerNote, clearCustomerNotes, nextRenewal, noteBadge, logOwnerChange } from "../lib/billing.js";
import { mapsKey } from "../lib/geo.js";
import { planReminder, loadReminder, reminderCopy, fillCopy, chargeDay, validDay, longDate } from "../lib/charge-reminders.js";
import { createEstimate, listEstimates, readEstimate, declineEstimate, deleteEstimate,
  SERVICE_TYPES, DEFAULT_EXPIRY_DAYS } from "../lib/estimates.js";
import { listGifts, findGiftByCode, redeemGift, resendCertificate, voidGift, chargeGiftOnFile, giftStatus, packageLine, itemsOf,
  GIFT_PACKAGES, REDEEM_BY, REDEEM_PHONE, MAX_ITEMS as GIFT_MAX_ITEMS,
  INCLUDED_BINS as GIFT_MIN_BINS, MAX_BINS as GIFT_MAX_BINS, EXTRA_BIN_CENTS as GIFT_EXTRA_CENTS } from "../lib/gift.js";

// Owner route dashboard — PRIVATE. Lists active recurring customers grouped by trash day,
// for handing the driver a route. Gated by ADMIN_PASSWORD (set in Vercel env).
const ADMIN_PW = process.env.ADMIN_PASSWORD || "";
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const LOGO = "https://cleanbins360.com/cdn/shop/files/logo_be226887-4946-4d75-ab23-bac0652da0d2.png?v=1784917664&width=260";
const PLAN_BY_INTERVAL = { 1: "monthly", 2: "bimonthly", 3: "quarterly", 6: "biannual" };

// The business runs in Pacific time, and so does the Stripe dashboard the owner compares against.
// Renewal dates must be judged there, not in UTC: a charge at Oct 31 5:39pm PT is Nov 1 in UTC,
// which made those customers read as "renews on the 1st" when they actually renew on the 31st.
const BIZ_TZ = "America/Los_Angeles";
const _bizParts = new Intl.DateTimeFormat("en-US", { timeZone: BIZ_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
function bizYMD(ts) {
  if (!ts) return null;
  const p = {};
  for (const x of _bizParts.formatToParts(new Date(ts * 1000))) if (x.type !== "literal") p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day };
}
const bizDate = (ts, fallback) => ts ? new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: BIZ_TZ }) : fallback;
// Today as YYYY-MM-DD in the business's timezone, for the `min` on date pickers.
const bizToday = () => { const t = bizYMD(Math.floor(Date.now() / 1000)); return t.y + "-" + String(t.m).padStart(2, "0") + "-" + String(t.d).padStart(2, "0"); };

function ctEq(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function zipOf(addr) { const m = String(addr || "").match(/(\d{5})(?!.*\d{5})/); return m ? m[1] : ""; }

// Workiz's Zapier action takes street, city, state and postal code as SEPARATE fields, so the
// one-line address we store gets split here rather than in a Zapier Formatter step (which would
// cost an extra task on every customer). Deliberately cautious: anything it can't work out comes
// back empty, and the full one-line address is always sent alongside these, so a mapping built on
// the full line keeps working either way.
const US_STATES = ("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT " +
  "NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC").split(" ");
function addressParts(addr) {
  let s = String(addr || "").trim().replace(/,\s*(usa|united states)\.?$/i, "").trim();

  const zipM = s.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  const zip = zipM ? zipM[1] : "";
  if (zipM) s = s.slice(0, zipM.index).replace(/[,\s]+$/, "");

  // Only look for a state once we know there is structure to read, otherwise a street suffix
  // gets mistaken for one - "123 Oak Ct" would otherwise come out as Connecticut.
  let state = "";
  if (zip || s.indexOf(",") > -1) {
    const stM = s.match(/[,\s]([A-Za-z]{2})\s*$/);
    if (stM && US_STATES.indexOf(stM[1].toUpperCase()) > -1) {
      state = stM[1].toUpperCase();
      s = s.slice(0, stM.index).replace(/[,\s]+$/, "");
    }
  }

  const bits = s.split(",").map((x) => x.trim()).filter(Boolean);
  let city = "";
  if (bits.length > 1) city = bits.pop();
  else if (bits.length === 1 && (state || zip) && !/^\d/.test(bits[0])) city = bits.pop();
  return { street: bits.join(", "), city, state, zip };
}

// ---- Promo codes -----------------------------------------------------------
// Newer Stripe API versions omit the coupon object from promotion_codes, so every
// promotion_codes call is pinned to a version that still returns it inline.
const PROMO_VER = { "Stripe-Version": "2023-10-16" };

async function fetchPromos() {
  const r = await stripe("promotion_codes?limit=100", "GET", undefined, PROMO_VER);
  return (r.data || []).map((p) => {
    const c = p.coupon || {};
    return {
      id: p.id,
      code: p.code,
      active: p.active,
      discount: c.percent_off ? c.percent_off + "% off" : (c.amount_off ? "$" + (c.amount_off / 100) + " off" : "—"),
      used: p.times_redeemed || 0,
      limit: p.max_redemptions || null,
      expires: p.expires_at ? new Date(p.expires_at * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : null,
    };
  });
}

// Creates the coupon then the shareable code. duration:"once" = discount applies to the
// first service only, which matches how checkout applies it.
async function createPromo(f) {
  const code = String(f.code || "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{2,29}$/.test(code)) throw new Error("Code must be 3–30 characters: letters, numbers or dashes.");

  const value = Number(f.value);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Enter a discount amount greater than zero.");

  const coupon = { duration: "once", name: code };
  if (f.type === "percent") {
    if (value > 100) throw new Error("A percentage discount can't be more than 100%.");
    coupon.percent_off = value;
  } else {
    coupon.amount_off = Math.round(value * 100);
    coupon.currency = "usd";
  }

  const existing = await stripe("promotion_codes?code=" + encodeURIComponent(code) + "&limit=1", "GET", undefined, PROMO_VER);
  if (existing.data && existing.data.length) throw new Error("That code already exists. Pick a different one.");

  const made = await stripe("coupons", "POST", coupon, PROMO_VER);
  const promo = { coupon: made.id, code };
  const max = parseInt(f.max_redemptions, 10);
  if (Number.isFinite(max) && max > 0) promo.max_redemptions = max;
  const days = parseInt(f.expires_days, 10);
  if (Number.isFinite(days) && days > 0) promo.expires_at = Math.floor(Date.now() / 1000) + days * 86400;

  await stripe("promotion_codes", "POST", promo, PROMO_VER);
  return code;
}

// Stripe allows deactivating a promotion code, never deleting it — so history stays intact.
async function setPromoActive(id, active) {
  if (!/^promo_[A-Za-z0-9]+$/.test(String(id || ""))) throw new Error("Invalid code reference.");
  await stripe("promotion_codes/" + id, "POST", { active: active ? "true" : "false" }, PROMO_VER);
}

// Pull every live recurring subscriber (active / trialing / past_due), customer expanded.
async function fetchStops() {
  const stops = [];
  const keep = { active: 1, trialing: 1, past_due: 1 };
  let startingAfter = "";
  for (let guard = 0; guard < 25; guard++) {
    const path = "subscriptions?status=all&limit=100&expand[]=data.customer" + (startingAfter ? "&starting_after=" + startingAfter : "");
    const res = await stripe(path);
    const data = res.data || [];
    for (const s of data) {
      if (!keep[s.status]) continue;
      const c = s.customer && typeof s.customer === "object" ? s.customer : null;
      const m = (c && c.metadata) || {};
      stops.push({
        name: (c && c.name) || "—",
        email: (c && c.email) || "",
        ...noteBadge(m),
        phone: (c && c.phone) || "",
        address: m.service_address || "",
        zip: zipOf(m.service_address),
        bins: m.bins || "",
        plan: m.plan || "",
        trash_day: DAYS.indexOf(m.trash_day) > -1 ? m.trash_day : "Unspecified",
        emptied_by: m.emptied_by || "",
        gate_code: m.gate_code || "",
        instructions: m.instructions || "",
        status: s.status,
      });
    }
    if (res.has_more && data.length) startingAfter = data[data.length - 1].id; else break;
  }
  return stops;
}

function groupByDay(stops) {
  const groups = {};
  DAYS.concat(["Unspecified"]).forEach((d) => (groups[d] = []));
  stops.forEach((s) => (groups[s.trash_day] || groups["Unspecified"]).push(s));
  Object.values(groups).forEach((arr) =>
    arr.sort((a, b) => (a.zip || "").localeCompare(b.zip || "") || a.name.localeCompare(b.name))
  );
  return groups;
}

function toCSV(stops) {
  const cols = ["Trash Day", "Name", "Phone", "Service Address", "ZIP", "Bins", "Plan", "Emptied By", "Gate Code", "Instructions", "Status"];
  const order = (d) => { const i = DAYS.indexOf(d); return i < 0 ? 99 : i; };
  const sorted = stops.slice().sort((a, b) => order(a.trash_day) - order(b.trash_day) || (a.zip || "").localeCompare(b.zip || ""));
  const q = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const lines = [cols.map(q).join(",")];
  sorted.forEach((s) => lines.push([s.trash_day, s.name, s.phone, s.address, s.zip, s.bins, s.plan, s.emptied_by, s.gate_code, s.instructions, s.status].map(q).join(",")));
  return lines.join("\r\n");
}

const PAGE_CSS = `
:root{
  --bg:#f5f7fb;--surface:#fff;--surface-2:#f8fafc;--line:#e5e9f0;--line-2:#eef1f6;
  --ink:#0f172a;--ink-2:#334155;--muted:#64748b;--faint:#94a3b8;
  --brand:#133cd1;--brand-600:#0f31ad;--brand-50:#eef3ff;--brand-100:#dce6ff;
  --good:#15803d;--good-bg:#ecfdf3;--good-line:#bbf0cf;
  --warn:#9a6700;--warn-bg:#fff8e6;--warn-line:#f5dfa3;
  --bad:#b42318;--bad-bg:#fef3f2;--bad-line:#fcd2cd;
  --r:12px;--r-sm:8px;--shadow:0 1px 2px rgba(15,23,42,.04),0 1px 3px rgba(15,23,42,.06);
  --side:244px;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:"Segoe UI Variable","Segoe UI",-apple-system,BlinkMacSystemFont,Roboto,"Helvetica Neue",Arial,sans-serif;
  font-size:15px;line-height:1.5;color:var(--ink);background:var(--bg)}
a{color:var(--brand)}
.num{font-variant-numeric:tabular-nums}

/* ---- sidebar ---- */
.side{position:fixed;inset:0 auto 0 0;width:var(--side);background:var(--surface);border-right:1px solid var(--line);
  display:flex;flex-direction:column;z-index:20}
.side__brand{display:flex;align-items:center;justify-content:space-between;padding:18px 18px 14px}
.side__brand img{height:42px;display:block}
.side__toggle,.side__burger{display:none}
.side__nav{flex:1;overflow-y:auto;padding:4px 10px 12px}
.side__group{font-size:.68rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);padding:16px 10px 6px}
.side__link{display:flex;align-items:center;gap:10px;padding:8px 10px;margin:1px 0;border-radius:var(--r-sm);
  color:var(--ink-2);text-decoration:none;font-size:.9rem;font-weight:500;position:relative}
.side__link svg{width:17px;height:17px;flex:0 0 17px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;opacity:.75}
.side__link:hover{background:var(--surface-2);color:var(--ink)}
.side__link.is-on{background:var(--brand-50);color:var(--brand);font-weight:600}
.side__link.is-on svg{opacity:1}
.side__link.is-on::before{content:"";position:absolute;left:-10px;top:8px;bottom:8px;width:3px;border-radius:0 3px 3px 0;background:var(--brand)}
.side__foot{padding:10px;border-top:1px solid var(--line)}
.side__collapse{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;margin-bottom:2px;border:0;background:none;border-radius:var(--r-sm);
  color:var(--muted);font:inherit;font-size:.86rem;font-weight:500;cursor:pointer;text-align:left}
.side__collapse:hover{background:var(--surface-2);color:var(--ink)}
.side__collapse svg{width:17px;height:17px;flex:0 0 17px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;transition:transform .2s}
.side,.side + .wrap{transition:width .18s ease,margin-left .18s ease}
@media(min-width:1025px){
  .side-min{--side:72px}
  .side-min .side__link span,.side-min .side__collapse span{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .side-min .side__link,.side-min .side__collapse{justify-content:center;padding:10px 0}
  .side-min .side__link.is-on::before{left:-10px}
  .side-min .side__group{font-size:0;padding:0;margin:10px 12px;border-top:1px solid var(--line)}
  .side-min .side__brand{justify-content:center;padding:16px 0 10px}
  .side-min .side__brand img{width:29px;height:42px;object-fit:cover;object-position:left center}
  .side-min .side__collapse svg{transform:rotate(180deg)}
}
@media(max-width:1400px){th,td{padding-left:10px;padding-right:10px}th{white-space:normal}.wrap{padding-left:28px;padding-right:28px}}
.side + .wrap{margin-left:var(--side);max-width:none}

/* ---- page ---- */
.wrap{max-width:1180px;margin:0 auto;padding:32px 40px 72px}
.side + .wrap > *{max-width:1180px}
h1{font-size:1.6rem;line-height:1.25;font-weight:700;letter-spacing:-.01em;margin:0 0 6px}
h2{font-size:1.05rem;font-weight:650;margin:0}
.sub{color:var(--muted);margin:0 0 24px;font-size:.95rem;max-width:760px}
.muted{color:var(--muted)}.code{font-weight:600;color:var(--brand)}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 20px}
.section-title{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 12px;margin:32px 0 12px}
.section-title h2{font-size:1.1rem}

/* ---- buttons ---- */
.btn,.btn--ghost{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:8px 14px;
  border-radius:var(--r-sm);font:inherit;font-size:.875rem;font-weight:600;line-height:1.2;text-decoration:none;cursor:pointer;white-space:nowrap;
  transition:background .15s,border-color .15s,box-shadow .15s}
.btn{background:var(--brand);color:#fff;border:1px solid var(--brand);box-shadow:0 1px 2px rgba(19,60,209,.18)}
.btn:hover{background:var(--brand-600);border-color:var(--brand-600)}
.btn--ghost{background:var(--surface);color:var(--ink-2);border:1px solid var(--line)}
.btn--ghost:hover{background:var(--surface-2);border-color:#d5dce6;color:var(--ink)}
.btn[disabled]{opacity:.45;cursor:not-allowed;box-shadow:none}
.btn:focus-visible,.btn--ghost:focus-visible,.side__link:focus-visible,input:focus-visible{outline:2px solid var(--brand);outline-offset:2px}

/* ---- cards ---- */
.daycard{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);margin-bottom:16px;overflow-x:auto;overflow-y:hidden;box-shadow:var(--shadow)}
.daycard__h{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px;border-bottom:1px solid var(--line)}
.daycard__h h2{margin:0;font-size:1rem}
.daycard > p{padding:0 18px}.daycard > p:first-of-type{margin-top:12px}
.pill{display:inline-flex;align-items:center;min-width:24px;justify-content:center;background:var(--brand-50);color:var(--brand);
  border-radius:999px;font-size:.75rem;padding:2px 9px;font-weight:700;font-variant-numeric:tabular-nums}
.empty{padding:36px 18px;text-align:center;color:var(--muted);font-size:.92rem}
.daycard > .empty{border:none}
.wrap > .empty{background:var(--surface);border:1px dashed var(--line);border-radius:var(--r)}

/* ---- tables ---- */
table{width:100%;border-collapse:collapse;font-size:.9rem}
th{text-align:left;color:var(--muted);font-weight:600;font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;
  padding:10px 18px;background:var(--surface-2);border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:12px 18px;border-bottom:1px solid var(--line-2);vertical-align:top}
tbody tr:hover td{background:#fafbfd}
.t-fixed{table-layout:fixed}.t-fixed td{overflow-wrap:anywhere}
tr:last-child td{border-bottom:none}

.t-list td{padding-top:9px;padding-bottom:9px;vertical-align:middle}
.t-list .r{text-align:right}
.t-note{font-size:.8rem;color:var(--muted)}

/* ---- alerts & badges ---- */
.err,.ok,.warn{border-radius:10px;padding:11px 14px;font-size:.9rem;margin-bottom:16px;border:1px solid}
.err{background:var(--bad-bg);color:var(--bad);border-color:var(--bad-line)}
.ok{background:var(--good-bg);color:var(--good);border-color:var(--good-line)}
.warn{background:var(--warn-bg);color:var(--warn);border-color:var(--warn-line)}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:.75rem;font-weight:600;padding:2px 9px;border-radius:999px;
  background:var(--surface-2);color:var(--ink-2);border:1px solid var(--line);white-space:nowrap}
.badge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.badge--good{background:var(--good-bg);color:var(--good);border-color:var(--good-line)}
.badge--warn{background:var(--warn-bg);color:var(--warn);border-color:var(--warn-line)}
.badge--bad{background:var(--bad-bg);color:var(--bad);border-color:var(--bad-line)}

/* ---- stat tiles ---- */
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin:0 0 20px}
.kpis--3{grid-template-columns:repeat(3,minmax(0,1fr))}
a.kpi{text-decoration:none;color:inherit;display:block}a.kpi:hover{border-color:var(--brand-100)}
.kpi{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:16px 18px;box-shadow:var(--shadow)}
.kpi__label{font-size:.8rem;color:var(--muted);font-weight:500}
.kpi__value{font-size:1.75rem;font-weight:700;letter-spacing:-.02em;margin-top:4px;line-height:1.15}
.kpi__sub{font-size:.78rem;color:var(--muted);margin-top:4px}
.kpi--hero{grid-column:span 2;background:linear-gradient(180deg,#fff, #f7f9ff);border-color:var(--brand-100)}
.kpi--hero .kpi__value{font-size:3rem;color:var(--ink)}
.kpi--alert .kpi__value{color:var(--bad)}

/* ---- login ---- */
.login{max-width:380px;margin:10vh auto;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:34px;box-shadow:0 10px 30px rgba(15,23,42,.08)}
.login img{height:44px;margin-bottom:18px}.login h1{font-size:1.25rem}
.login input{width:100%;padding:11px 13px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;margin:8px 0 14px}

/* ---- responsive ---- */
@media(max-width:1100px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:1024px){
  .side{position:sticky;top:0;inset:auto;width:auto;height:auto;flex-direction:column;border-right:none;border-bottom:1px solid var(--line)}
  .side__brand{padding:12px 16px}
  .side__burger{display:inline-flex;align-items:center;gap:8px;padding:7px 12px;border:1px solid var(--line);border-radius:var(--r-sm);
    font-size:.875rem;font-weight:600;color:var(--ink-2);cursor:pointer;background:var(--surface)}
  .side__nav,.side__foot{display:none}.side__collapse{display:none}
  .side__toggle:checked ~ .side__nav,.side__toggle:checked ~ .side__foot{display:block}
  .side__nav{max-height:70vh;padding-bottom:4px}
  .side + .wrap{margin-left:0}
  .wrap{padding:22px 16px 60px}
}
@media(max-width:680px){
  .kpis{grid-template-columns:1fr}.kpi--hero{grid-column:auto}.kpi--hero .kpi__value{font-size:2.4rem}
  .kpis--pair{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.kpis--pair .kpi{padding:12px 14px}.kpis--pair .kpi__value{font-size:1.4rem}
  table,tbody,tr,td{display:block;width:100%}thead,colgroup{display:none}
  tr{border-bottom:1px solid var(--line);padding:10px 0}tr:last-child{border-bottom:none}
  td{border:none;padding:4px 16px 4px 124px;position:relative;text-align:left!important;min-height:26px;overflow-wrap:anywhere}
  td::before{content:attr(data-label);position:absolute;left:16px;top:6px;width:100px;color:var(--muted);font-size:.68rem;font-weight:600;
    text-transform:uppercase;letter-spacing:.05em;line-height:1.3}
  td[data-label=""],td:not([data-label]){padding-left:16px}td[data-label=""]::before,td:not([data-label])::before{content:none}
  .btn,.btn--ghost{white-space:normal;text-align:center}
  tbody tr:hover td{background:none}
  .daycard__h{padding:12px 16px}
}
`;

function loginPage(error) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Route Dashboard — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
<form class="login" method="POST" action="/api/admin">
  <img src="${LOGO}" alt="Clean Bins 360">
  <h1>Owner Route Dashboard</h1>
  <p class="muted" style="font-size:.9rem;margin:0 0 18px">Private — enter the admin password to continue.</p>
  ${error ? `<div class="err">${esc(error)}</div>` : ""}
  ${ADMIN_PW ? "" : `<div class="err">Admin password not set yet. Add <b>ADMIN_PASSWORD</b> in Vercel and redeploy.</div>`}
  <input type="password" name="password" placeholder="Admin password" autofocus required>
  <button class="btn" type="submit" style="width:100%">Open dashboard</button>
</form></body></html>`;
}

// Payments summary for the top of the main dashboard. Counts come straight from Stripe on
// every load; each tile opens the matching section of the Failed payments page.
function paymentsStrip(pay) {
  const link = "/api/admin?failed=1";
  if (!pay) return `<div class="daycard" style="padding:14px 18px;margin-bottom:22px"><span class="muted">Couldn't check payments just now.</span> <a href="${link}">Open Failed payments</a></div>`;
  const items = [
    ["failed", "Failed payments", "declined, needs a follow-up", true],
    ["stuck", "Not charged yet", "renewals still in draft", true],
    ["old", "Old invoices", "from cancelled subscriptions", false],
    ["other", "Other unpaid", "invoices waiting on payment", false],
  ];
  if (!items.some(([k]) => pay[k].count)) return `<div class="daycard" style="padding:14px 18px;margin-bottom:22px;display:flex;justify-content:space-between;align-items:center;gap:8px 12px;flex-wrap:wrap">
    <span><b>Payments:</b> nothing to follow up. Every renewal has gone through.</span><a href="${link}" style="font-size:.86rem">Failed payments</a></div>`;
  return `<div class="section-title" style="margin-top:8px"><h2>Payments to follow up</h2><a href="${link}" style="font-size:.86rem">Open Failed payments</a></div>
  <div class="kpis kpis--pair">${items.map(([k, label, sub, alert]) => `<a class="kpi${alert && pay[k].count ? " kpi--alert" : ""}" href="${link}#${k}"><div class="kpi__label">${label}</div><div class="kpi__value">${pay[k].count}</div><div class="kpi__sub">${pay[k].count ? money(pay[k].total) + " \u00b7 " : ""}${sub}</div></a>`).join("")}</div>`;
}

function dashboardPage(stops, msg, err, pay) {
  const groups = groupByDay(stops);
  const total = stops.length;
  const sections = DAYS.concat(["Unspecified"]).map((day) => {
    const rows = groups[day];
    if (!rows.length) return "";
    const body = rows.map((s) => `<tr>
      <td data-label="Name"><b>${esc(s.name)}</b>${noteFlag(s)}${s.phone ? `<div class="muted" style="font-size:.82rem">${esc(s.phone)}</div>` : ""}</td>
      <td data-label="Address">${esc(s.address) || "<span class='muted'>—</span>"}</td>
      <td data-label="Bins">${esc(s.bins) || "—"}</td>
      <td data-label="Plan">${esc(s.plan)}</td>
      <td data-label="Emptied by">${esc(s.emptied_by) || "—"}</td>
      <td data-label="Gate code">${s.gate_code ? `<span class="code">${esc(s.gate_code)}</span>` : "<span class='muted'>—</span>"}</td>
      <td data-label="Notes">${esc(s.instructions) || "<span class='muted'>—</span>"}</td>
    </tr>`).join("");
    return `<div class="daycard">
      <div class="daycard__h"><h2>${esc(day)}</h2><span class="pill">${rows.length} stop${rows.length === 1 ? "" : "s"}</span></div>
      <table><thead><tr><th>Name</th><th>Address</th><th>Bins</th><th>Plan</th><th>Emptied by</th><th>Gate code</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table>
    </div>`;
  }).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Route Dashboard — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("route")}
<div class="wrap">
  <h1>Recurring route</h1>
  <p class="sub">${total} active recurring customer${total === 1 ? "" : "s"}, grouped by trash day and sorted by ZIP.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${pay === undefined ? "" : paymentsStrip(pay)}
  <div class="daycard" style="padding:18px;margin-bottom:22px;background:linear-gradient(180deg,#eef5ff,#fff);border:1px solid #d5e3f7">
    <div class="daycard__h"><h2>Add a customer</h2></div>
    <p class="muted" style="font-size:.85rem;margin:0 0 14px">For people <b>not in Stripe yet</b>. Both open the private phone sign-up form — all five plans, card collected on the call. Hidden from the public website.</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <a class="btn" style="text-decoration:none" href="${esc(siteUrl("/pages/signup?phone=1") + "#staff=" + encodeURIComponent(makeStaffToken()))}" target="_blank" rel="noopener">New customer &rarr;</a>
      <a class="btn--ghost" href="${esc(siteUrl("/pages/signup?phone=1&migrate=1") + "#staff=" + encodeURIComponent(makeStaffToken()))}" target="_blank" rel="noopener">Migrate an existing customer &rarr;</a>
    </div>
    <p class="muted" style="font-size:.8rem;margin:12px 0 0"><b>New customer</b> charges the first service today and creates a Workiz lead. <b>Migrate</b> lets you set a start date (no charge now) and does <b>not</b> create a Workiz lead.</p>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Update a customer's bins</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="set_bins">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">New bin count
        <input name="bins" type="number" min="1" max="20" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:120px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Update</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Changes what a monthly/quarterly customer is billed, starting their next cycle (nothing is charged now).</p>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Update a customer's renewal date</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="set_date">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">New renewal date
        <input name="date" type="date" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <button class="btn" type="submit" style="cursor:pointer">Update date</button>
    </form>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Update a customer's details</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="set_details">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Service address
        <input name="address" type="text" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:280px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Trash day
        <select name="trash_day" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"><option value="">(no change)</option><option>Monday</option><option>Tuesday</option><option>Wednesday</option><option>Thursday</option><option>Friday</option><option>Saturday</option><option>Sunday</option></select></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Bins emptied by
        <select name="emptied_by" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"><option value="">(no change)</option><option>Before 8am</option><option>8am–11am</option><option>11am–2pm</option><option>2pm–5pm</option><option>After 5pm</option></select></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Gate code
        <input name="gate_code" type="text" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:130px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Notes
        <input name="instructions" type="text" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Save details</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Fills in or corrects what shows on the route. <b>Only the fields you fill in change</b> \u2014 blanks are left as they are. This does <b>not</b> change their price, plan, or bin count (use the tools above for billing). Great for early customers whose details were never captured.</p>
  </div>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Moves the customer's next charge to this date — done <b>in place</b>, so <b>nothing is charged now and the customer isn't notified</b> (no cancellation email). Keeps their current plan &amp; price. Use it to push a renewal, e.g. Nov 1 &rarr; Dec 1.</p>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Send a customer their login link</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="login_link">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Send login link</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Emails the customer a secure one-time link to log into their account (and set a password). Use it when someone can't find or log into their account.</p>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Pause or resume a subscription</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:240px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Resume on <span class="muted" style="font-weight:400">(optional)</span>
        <input name="resume_on" type="date" min="${bizToday()}" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <button name="action" value="pause_sub" type="submit" class="btn" style="cursor:pointer" onclick="var d=this.form.resume_on.value;return confirm(d?('Pause billing now and start it again by itself on '+d+'? Nothing is charged in between, and their card stays on file.'):'Pause billing with NO resume date? Billing will stay off until someone comes back and clicks Resume.')">Pause</button>
      <button name="action" value="resume_sub" type="submit" class="btn--ghost" style="padding:11px 18px;border-radius:10px;cursor:pointer">Resume</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Pauses billing — <b>no charges</b> while paused, and their card &amp; spot stay on file. The customer <b>isn't</b> notified (the subscription isn't cancelled).</p>
    <p class="muted" style="font-size:.82rem;margin:8px 0 0">Set <b>Resume on</b> and Stripe starts billing again by itself on that date — nothing to remember. <b>Pick a date 2&ndash;3 days before their next charge</b>, because an invoice that lands while still paused is written off, and they'd skip that month too. Leave it blank for an open-ended pause, then press <b>Resume</b> when you're ready. Resuming never charges for the paused months — those invoices are gone, not saved up.</p>
  </div>
  <div class="daycard" style="padding:18px;margin-bottom:22px;background:linear-gradient(180deg,#fff8ec,#fff);border:1px solid #f0e2c4">
    <div class="daycard__h"><h2>Migration tools</h2></div>
    <p class="muted" style="font-size:.85rem;margin:0 0 14px">Bring older customers (payment-link / manual Stripe) in line with the new billing. <b>Backfill metadata</b> fills plan, bins, address &amp; source for every active subscription from Stripe data — safe, no charges. Then use the list to align anyone not renewing on the 1st.</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Backfill plan/bins/address/source for all active customers? No charges are made.')">
        <input type="hidden" name="action" value="backfill">
        <button class="btn" type="submit" style="cursor:pointer">Backfill metadata</button>
      </form>
      <a class="btn--ghost" href="/api/admin?upcoming=offcycle">See renewals not on the 1st &rarr;</a>
    </div>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Switch a customer's plan</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="switch_preview">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:220px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">New plan
        <select name="plan" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">
          <option value="monthly">Monthly</option>
          <option value="bimonthly">Bi-Monthly</option>
          <option value="quarterly">Quarterly</option>
          <option value="biannual">Bi-Annual</option>
        </select></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Bins
        <input name="bins" type="number" min="1" max="20" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:100px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Preview switch</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Charges the first service <b>today</b> on their saved card, cancels the current subscription, and starts the new plan on the 1st of the next service month. You'll confirm the amount before anything happens.</p>
  </div>
  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Schedule a plan (start on a date, no charge now)</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="schedule_preview">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:200px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Plan
        <select name="plan" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">
          <option value="monthly">Monthly</option>
          <option value="bimonthly">Bi-Monthly</option>
          <option value="quarterly">Quarterly</option>
          <option value="biannual">Bi-Annual</option>
        </select></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Bins
        <input name="bins" type="number" min="1" max="20" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:90px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Start date
        <input name="start" type="date" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Price / service <span style="font-weight:400;color:#8a93a3">(optional)</span>
        <input name="price" type="number" step="0.01" min="0.01" placeholder="standard" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:110px"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#12683a;font-weight:600">One-time charge today <span style="font-weight:400;color:#358156">(optional)</span>
        <input name="charge_today" type="number" step="0.01" min="0.01" placeholder="e.g. 50.00" style="padding:11px 12px;border:1px solid #b6e5c8;border-radius:9px;font:inherit;width:160px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Preview</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Starts the plan on the date you pick — the <b>first charge happens on that date</b>, nothing today. Cancels any current subscription. Leave <b>Price / service</b> blank for the standard price, or enter a custom amount to keep a customer on a different rate.</p>
  </div>
  <div class="toolbar">
    <a class="btn" href="/api/admin?csv=1">Download CSV</a>
    <a class="btn--ghost" href="/api/admin">Refresh</a>
  </div>
  ${total ? sections : `<div class="empty">No active recurring customers yet. New monthly/quarterly signups will appear here automatically.</div>`}
</div></body></html>`;
}

// One-time (re-runnable) backfill: push every website-signup customer's full record
// into Mailchimp — name, phone, structured address, Customer + plan tag. Idempotent.
async function backfillMailchimp() {
  const planTag = PLAN_TAG;
  let page = "", processed = 0, wrote = 0, skipped = 0, errs = 0;
  for (let guard = 0; guard < 12; guard++) {
    const q = "customers/search?query=" + encodeURIComponent("metadata['source']:'cleanbins360-signup'") +
      "&limit=100" + (page ? "&page=" + encodeURIComponent(page) : "");
    const res = await stripe(q);
    for (const c of (res.data || [])) {
      const m = c.metadata || {};
      if (m.signup_status !== "complete" || !c.email) { skipped++; continue; }
      processed++;
      const a = c.address || {};
      const nameParts = (c.name || "").trim().split(/\s+/);
      const mf = {
        FNAME: m.first_name || nameParts[0] || "",
        LNAME: m.last_name || nameParts.slice(1).join(" ") || "",
      };
      if (c.phone) mf.PHONE = String(c.phone).replace(/\D/g, "").slice(-10);
      const zip = a.postal_code || m.service_zip;
      if (zip) mf.ADDRESS = { addr1: a.line1 || "", city: a.city || "", state: a.state || "CA", zip };
      // On Demand buyers are deliberately NOT "Customer" — that tag drives the current-customer
      // emails, and she groups one-off buyers with prospects. Same rule as lib/mailchimp.js.
      const want = m.plan === "ondemand" ? [planTag.ondemand] : ["Customer", planTag[m.plan]];
      try { await subscribeToMailchimp(c.email, want.filter(Boolean), mf); wrote++; }
      catch (e) { errs++; }
    }
    if (res.has_more && res.next_page) page = res.next_page; else break;
  }
  return { processed, wrote, skipped, errs };
}

// SAFE cleanup of the failed NMI import. Those records have the customer id wrongly stored
// as the NAME (starts with "cus_") and were created around July 6, 2026. This ONLY matches
// that fingerprint, NEVER a real website customer, and skips anyone with a subscription.
// Preview by default — deletes only when explicitly confirmed. Deletions are permanent.
async function purgeNmiImport(doDelete) {
  const gte = Math.floor(Date.UTC(2026, 6, 5) / 1000);   // Jul 5 (month index 6 = July; wide for timezone)
  const lt  = Math.floor(Date.UTC(2026, 6, 8) / 1000);   // Jul 8
  const matches = [];
  let after = "";
  for (let guard = 0; guard < 60; guard++) {
    const path = "customers?limit=100&created%5Bgte%5D=" + gte + "&created%5Blt%5D=" + lt + (after ? "&starting_after=" + after : "");
    const res = await stripe(path);
    const data = res.data || [];
    for (const c of data) {
      const name = (c.name || "").trim().toLowerCase();
      const ours = c.metadata && c.metadata.source === "cleanbins360-signup"; // never touch our signups
      if (name.startsWith("cus_") && !ours) matches.push(c);
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  const sample = matches.slice(0, 25).map((c) => ({
    id: c.id, name: c.name, email: c.email || "(none)", created: new Date(c.created * 1000).toISOString().slice(0, 10),
  }));
  if (!doDelete) {
    return { mode: "PREVIEW — nothing deleted", matched: matches.length, sample, next: "re-run the same URL with &confirm=DELETE to remove them" };
  }
  let deleted = 0, skippedHasSubscription = 0, errs = 0;
  for (const c of matches) {
    try {
      const subs = await stripe("subscriptions?customer=" + c.id + "&status=all&limit=1");
      if ((subs.data || []).some((s) => ["active", "trialing", "past_due"].includes(s.status))) { skippedHasSubscription++; continue; }
      await stripe("customers/" + c.id, "DELETE");
      deleted++;
    } catch (e) { errs++; }
  }
  return { mode: "DELETED", matched: matches.length, deleted, skippedHasSubscription, errs };
}

// ---- Pricing: read/write the theme's single-source price settings ----
const PRICE_KEYS = ["monthly_base", "monthly_additional", "bimonthly_base", "bimonthly_additional", "quarterly_base", "quarterly_additional", "biannual_base", "biannual_additional", "ondemand_base", "ondemand_additional"];

async function shopifyAdmin(path, method, body) {
  const store = process.env.SHOPIFY_STORE, token = process.env.SHOPIFY_ADMIN_TOKEN, ver = process.env.SHOPIFY_API_VERSION || "2024-10";
  const r = await fetch("https://" + store + "/admin/api/" + ver + "/" + path, {
    method: method || "GET",
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error("Shopify " + r.status);
  return r.json();
}
async function liveThemeId() {
  const t = await shopifyAdmin("themes.json");
  const m = (t.themes || []).find((x) => x.role === "main");
  if (!m) throw new Error("No live theme found.");
  return m.id;
}
async function readSettingsData(id) {
  const a = await shopifyAdmin("themes/" + id + "/assets.json?asset%5Bkey%5D=config/settings_data.json");
  return JSON.parse(a.asset.value);
}
async function readPrices() {
  const data = await readSettingsData(await liveThemeId());
  const cur = data.current || {};
  const out = {};
  PRICE_KEYS.forEach((k) => (out[k] = Number(cur[k]) || 0));
  // Pre-fill the new per-plan bin prices from the old shared value if not split yet.
  if (!out.monthly_additional) out.monthly_additional = Number(cur.additional_bin) || 20;
  if (!out.quarterly_additional) out.quarterly_additional = Number(cur.additional_bin) || 20;
  return out;
}
// Reads settings_data, replaces ONLY the 5 price keys, writes it back untouched otherwise.
async function writePrices(vals) {
  const clean = {};
  for (const k of PRICE_KEYS) {
    const n = Number(vals[k]);
    if (!Number.isFinite(n) || n <= 0) throw new Error("Every price must be a number greater than zero.");
    clean[k] = n;
  }
  const id = await liveThemeId();
  const data = await readSettingsData(id);
  if (!data.current || typeof data.current !== "object") throw new Error("Unexpected theme settings — please edit prices in Shopify instead.");
  for (const k of PRICE_KEYS) data.current[k] = clean[k];
  await shopifyAdmin("themes/" + id + "/assets.json", "PUT", {
    asset: { key: "config/settings_data.json", value: JSON.stringify(data) },
  });
}

// Change how many bins a recurring customer is billed for, from their NEXT cycle.
// Recomputes the plan price for the new bin count; proration off so nothing is charged now.
// Fill in / correct a customer's route details (trash day, address, emptied-by, gate code,
// notes). Metadata only \u2014 it never touches billing, the price, or the bin count. Only the
// fields you actually fill in are changed; the rest are left exactly as they were.
async function setCustomerDetails(body) {
  const cust = await findCustomerByEmail(String(body.email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const EMPTIED = ["Before 8am", "8am–11am", "11am–2pm", "2pm–5pm", "After 5pm"];
  const patch = {};
  const addr = String(body.address || "").trim();
  if (addr) patch.service_address = addr;
  const day = String(body.trash_day || "").trim();
  if (day) {
    if (!DAYS.includes(day)) throw new Error("Pick a valid trash day.");
    patch.trash_day = day;
  }
  const emptied = String(body.emptied_by || "").trim();
  if (emptied) {
    if (!EMPTIED.includes(emptied)) throw new Error("Pick a valid \u201cbins emptied by\u201d time.");
    patch.emptied_by = emptied;
  }
  if (String(body.gate_code || "").trim()) patch.gate_code = String(body.gate_code).trim();
  if (String(body.instructions || "").trim()) patch.instructions = String(body.instructions).trim();
  const keys = Object.keys(patch);
  if (!keys.length) throw new Error("Nothing to update \u2014 fill in at least one field.");
  await stripe("customers/" + cust.id, "POST", { metadata: patch });
  const LABEL = { service_address: "address", trash_day: "trash day", emptied_by: "emptied-by time", gate_code: "gate code", instructions: "notes" };
  return { name: cust.name || cust.email || body.email, fields: keys.map((k) => LABEL[k] || k).join(", ") };
}

async function setSubscriptionBins(email, nBins) {
  const bins = Math.max(1, Math.min(20, parseInt(nBins, 10) || 0));
  if (!bins) throw new Error("Enter a valid bin count (1–20).");
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no active subscription (On Demand is one-time, nothing to update).");
  if (sub.items.data.length !== 1 || sub.schedule) throw new Error("This subscription is set up unusually — change the bins in Stripe directly.");
  if (sub.metadata && sub.metadata.special_price === "keep") throw new Error("This customer keeps their own price by special arrangement (" + (sub.metadata.special_note || "no note") + ") — change their bins in Stripe directly so the arrangement isn't overwritten.");
  const item = sub.items.data[0];
  const months = item.price.recurring && item.price.recurring.interval_count;
  const plan = PLAN_BY_MONTHS[months];
  if (!plan) throw new Error("This tool only works for monthly, every-2-months, quarterly and twice-a-year subscriptions.");
  // New price list, bins as the invoice quantity. Quantity is written explicitly: the old
  // version sent a full price with no quantity, and Stripe kept qty 3 — billing triple.
  const total = newTotalCents(plan, bins);
  await applyItemVerified(sub, binPricedItem(item.id, productIdOf(item.price), months, bins, total), {
    expectCents: total, expectQty: bins, who: cust.name || email,
    metadata: { plan, bins: String(bins), pricing_version: PRICING_VERSION },
  });
  await stripe("customers/" + cust.id, "POST", { metadata: { bins: String(bins) } });
  // Log it against the customer, dated. The office asked for this: the change itself is easy
  // to make and impossible to remember three months later. Never fatal -- the subscription is
  // already updated by this point, so a failed note must not report the change as failed.
  const wasBins = (cust.metadata || {}).bins;
  await logOwnerChange(cust, "Bins changed by owner: "
    + (wasBins ? wasBins + " to " + bins : String(bins)) + " (" + PLAN_LABEL[plan] + ", $" + (total / 100).toFixed(2) + ").");
  return { name: cust.name || email, plan, bins, amount: total / 100 };
}

// The subscription's clean per-cycle price (unit_amount × qty). Tiered/legacy prices have no
// unit_amount, so we preview the next invoice for the real amount. Never a prorated one-off.
async function recurringCents(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const price = item && item.price;
  const direct = itemTotalCents(item);        // unit_amount OR unit_amount_decimal, x quantity
  if (direct != null) return direct;
  try { const up = await stripe("invoices/create_preview", "POST", { subscription: sub.id }); if (up) return up.total != null ? up.total : up.amount_due; } catch (e) {}
  return null;
}

// Re-anchor a subscription to a chosen date with NO proration: cancel it and recreate an identical
// one (same product/interval/price/qty) anchored to that date. A future billing_cycle_anchor +
// proration_behavior:none means nothing is charged now and the first FULL charge lands on the date
// (verified). The old sub is tagged internal_change so the webhook doesn't email a cancellation.
async function recreateAligned(cust, sub, cents, anchorTs, pm) {
  // The replacement is created and verified by Stripe BEFORE the original is cancelled. The
  // previous version cancelled first and then reused the old price id — but website prices
  // are inline and Stripe refuses inactive prices, so the create failed after the cancel and
  // left the customer with no subscription at all. Metadata is carried over whole.
  const meta = Object.assign({}, sub.metadata || {}, { source: "cleanbins360-signup" });
  delete meta.internal_change;
  return recreateVerified(sub, { customerId: cust.id, anchorTs, pm, metadata: meta });
}

// Move a customer's next charge to a chosen date — NO charge now, NO proration, NO customer email.
// Re-anchors their billing to that date (cancel + recreate an identical sub); the first full charge
// then lands on the date. Keeps their exact plan/price.
async function setSubscriptionDate(email, newDate) {
  const m = String(newDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Pick a valid date.");
  const ts = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0) / 1000);
  if (ts <= Math.floor(Date.now() / 1000) + 3600) throw new Error("The new date must be in the future.");
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no active subscription to move.");
  const cents = await recurringCents(sub);
  if (!cents || cents < 50) throw new Error("Couldn't determine this customer's price — do it in Stripe.");
  const pm = await resolveCard(cust, subs);
  if (!pm) throw new Error("This customer has no saved payment method — add one in Stripe first.");
  await recreateAligned(cust, sub, cents, ts, pm);
  const label = new Date(ts * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  await logOwnerChange(cust, "Billing date moved by owner to " + label + ".");
  return { name: cust.name || email, dateLabel: label };
}

// Charge a customer their FULL clean price today, then re-anchor their subscription to the 1st.
// For older customers due this cycle. Charges the full price now (no proration), then cancels +
// recreates the sub anchored to the 1st one interval out — so the next charge is a full charge on
// the 1st, never prorated.
async function chargeNowAlign(email) {
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no active subscription to charge.");
  const item = sub.items && sub.items.data && sub.items.data[0];
  const interval = (item && item.price && item.price.recurring && item.price.recurring.interval_count) || 3;
  const cents = await recurringCents(sub);
  if (!cents || cents < 50) throw new Error("Couldn't determine this customer's charge amount — do it in Stripe.");
  const pm = await resolveCard(cust, subs);
  if (!pm) throw new Error("This customer has no saved payment method we can charge — add one in Stripe first.");
  planRecreate(sub);   // throws BEFORE any charge if this subscription can't be re-anchored safely
  const now = new Date();
  const anchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + interval, 1, 12, 0, 0);
  const renews = new Date(anchorMs).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  // 1) charge the full price today (kind != first_service, so it never creates a Workiz lead)
  const pi = await stripe("payment_intents", "POST", {
    amount: cents, currency: "usd", customer: cust.id, payment_method: pm, confirm: true, off_session: true,
    description: "Cleaning service — aligned to the 1st", metadata: { source: "cleanbins360-signup", kind: "plan_switch" },
  });
  if (pi.status !== "succeeded") throw new Error("The charge didn't go through (status: " + pi.status + "). Nothing else was changed.");
  // 2) re-anchor to the 1st with no proration; first full charge lands then. If that fails,
  //    refund today's charge so the customer never pays for a change that didn't happen.
  try {
    await recreateAligned(cust, sub, cents, Math.floor(anchorMs / 1000), pm);
  } catch (e) {
    try { await stripe("refunds", "POST", { payment_intent: pi.id, metadata: { reason: "align_failed" } }); }
    catch (re) { throw new Error("Charged $" + (cents / 100).toFixed(2) + " but couldn't re-anchor, and the automatic refund failed — refund payment " + pi.id + " in Stripe now. (" + e.message + ")"); }
    throw new Error("Nothing changed — the re-anchor failed, so today's $" + (cents / 100).toFixed(2) + " charge was refunded automatically. (" + e.message + ")");
  }
  return { customer: cust.name || email, charged: (cents / 100).toFixed(2), renews };
}

// Pause a customer's subscription — no charges while paused, card + subscription kept on file,
// customer NOT notified (the sub isn't cancelled). Use for seasonal / construction breaks.
// An optional resumeOn (YYYY-MM-DD) is passed to Stripe as pause_collection.resumes_at, so
// STRIPE lifts the pause on that date on its own — there is no cron job here, and nothing for
// the office to remember. Blank means an open-ended pause that waits for the Resume button.
async function pauseSubscription(email, resumeOn) {
  const pause = { behavior: "void" };
  let resumeLabel = "";
  const raw = String(resumeOn || "").trim();
  if (raw) {
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) throw new Error("Pick a valid resume date, or leave it blank to resume by hand.");
    // Noon UTC (= 4am Pacific) on the chosen day, matching how "move the next charge" reads a
    // date. Early in the day on purpose: the pause must be gone before that day's invoice runs.
    const ts = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0) / 1000);
    if (ts <= Math.floor(Date.now() / 1000) + 3600) throw new Error("The resume date must be in the future.");
    pause.resumes_at = ts;
    resumeLabel = new Date(ts * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  }
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no active subscription to pause.");
  // Already paused: a new date CHANGES the resume date rather than dead-ending. Without one
  // there is nothing to do, so say so instead of pretending something happened.
  const already = !!sub.pause_collection;
  if (already && !pause.resumes_at) {
    throw new Error("That customer's subscription is already paused"
      + (sub.pause_collection.resumes_at ? " and resumes on " + bizDate(sub.pause_collection.resumes_at, "") + "." : " with no resume date.")
      + " To change the resume date, put the new date in “Resume on” and press Pause again.");
  }
  // Work out what the pause actually costs them, so the confirmation says it out loud rather
  // than leaving the office to guess. Skipping a charge is usually the WHOLE POINT, so this
  // never blocks — it reports. The next charge is exact; the count beyond it is an estimate
  // from the billing interval, which is why it's worded as "about". nextRenewal() is used
  // rather than sub.current_period_end: on current API versions that top-level field is
  // empty and the real date lives on the subscription ITEM.
  const nextTs = nextRenewal(sub);
  let skips = 0;
  if (pause.resumes_at && nextTs && pause.resumes_at >= nextTs) {
    const rec = ((sub.items && sub.items.data && sub.items.data[0] || {}).price || {}).recurring || null;
    const n = (rec && rec.interval_count) || 1;
    const days = !rec ? 0 : rec.interval === "year" ? 365 * n : rec.interval === "month" ? 30.44 * n : rec.interval === "week" ? 7 * n : n;
    skips = 1 + (days ? Math.floor((pause.resumes_at - nextTs) / (days * 86400)) : 0);
  }
  await stripe("subscriptions/" + sub.id, "POST", { pause_collection: pause });
  await logOwnerChange(cust, "Paused by owner" + (resumeLabel ? ", resuming " + resumeLabel : ", no resume date set") + ".");
  return { name: cust.name || email, resumeLabel, skips, nextLabel: bizDate(nextTs, ""), changed: already };
}

// Resume a paused subscription — billing continues on the normal cycle.
async function resumeSubscription(email) {
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => s.pause_collection) || (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no subscription to resume.");
  if (!sub.pause_collection) throw new Error("That customer's subscription isn't paused.");
  await stripe("subscriptions/" + sub.id, "POST", { pause_collection: "" });
  await logOwnerChange(cust, "Resumed by owner — billing continues on the normal cycle.");
  return { name: cust.name || email };
}

// Email a customer a one-time login link (same as the "Email me a login link" button on the
// account page) so the owner can help a customer who can't find or log into their account.
async function sendLoginLink(email, base) {
  const e = String(email || "").trim();
  if (!e) throw new Error("Enter the customer's email.");
  const c = await findCustomerByEmail(e);
  if (!c) throw new Error("No customer found with that email.");
  const nonce = crypto.randomBytes(9).toString("hex");
  // Store the one-time nonce. Also set signup_status=complete: the magic link (auth-verify) only
  // needs the customer to exist, but pre-existing / early customers (created before our signup
  // flow, or directly in Stripe — like ones whose first payment reads "Subscription creation")
  // lack this flag. Healing it here also lets them use the self-serve "email me a login link" on
  // the account page. The owner initiating this for a known customer confirms they're real.
  await stripe("customers/" + c.id, "POST", { metadata: { auth_nonce: nonce, signup_status: "complete" } });
  // 24h expiry (not the usual 15 min) so the owner can copy the link and forward it manually
  // when a customer's email provider (verizon/aol/yahoo) blocks our automated mail.
  const link = base + "/api/auth-verify?token=" + encodeURIComponent(makeMagicToken(c.id, nonce, 86400));
  await sendEmail({ to: e, subject: "Your Clean Bins 360 login link", html: magicLinkEmail({ name: c.name, link, expires: "24 hours" }) });
  return { name: c.name || e, email: e, link };
}

function loginLinkResultPage(r) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Login link — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("route")}
<div class="wrap">
  <h1>Login link for ${esc(r.name)}</h1>
  <div class="daycard" style="padding:22px">
    <div class="ok">Also emailed to <b>${esc(r.email)}</b>.</div>
    <p class="muted" style="font-size:.9rem;margin:0 0 12px">Some providers (verizon.net, aol.com, yahoo) silently block automated email. If it doesn't arrive, <b>copy this link and send it to the customer yourself</b> — e.g. reply to their message. It logs them straight in, works once, and expires in 24 hours.</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <input id="loginlink" readonly value="${esc(r.link)}" onclick="this.select()" style="flex:1;min-width:280px;padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;background:#f7f9fc;color:#42506a">
      <button type="button" class="btn" style="cursor:pointer" onclick="navigator.clipboard.writeText(document.getElementById('loginlink').value);this.textContent='Copied!';setTimeout(()=>this.textContent='Copy link',1500)">Copy link</button>
    </div>
    <div class="toolbar" style="margin-top:20px"><a class="btn--ghost" href="/api/admin">Back to dashboard</a></div>
  </div>
</div></body></html>`;
}

// Every active subscription with its next charge date + amount, soonest first.
// Also flags whether it renews on the 1st and suggests an align date (the 1st of the
// due month, but never earlier than the 1st of next month — always a future date).
async function fetchUpcoming() {
  const keep = { active: 1, trialing: 1, past_due: 1 };
  const nowB = bizYMD(Math.floor(Date.now() / 1000));
  const nextFirstMs = Date.UTC(nowB.y, nowB.m, 1, 12, 0, 0); // 1st of next month (noon UTC = early AM PT)
  // 1) gather every active subscription
  const subsAll = [];
  let after = "";
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) if (keep[s.status]) subsAll.push(s);
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // 2) the real NEXT charge amount is the subscription's UPCOMING invoice (Stripe's source of truth
  //    — reflects current plan price, scheduled changes, and tiers). Fetch in parallel batches so a
  //    large account still loads quickly; fall back to unit_amount × qty if the preview isn't available.
  const amountCents = async (s) => {
    // The clean recurring price (unit_amount × qty) — never a prorated/one-off preview total.
    const it = s.items && s.items.data && s.items.data[0];
    if (it && it.price && it.price.unit_amount != null) return it.price.unit_amount * ((it.quantity) || 1);
    // Tiered/legacy prices have no unit_amount → preview the next invoice for the real amount.
    try { const up = await stripe("invoices/create_preview", "POST", { subscription: s.id }); if (up && (up.total != null || up.amount_due != null)) return up.total != null ? up.total : up.amount_due; } catch (e) {}
    return 0;
  };
  const amounts = {};
  for (let i = 0; i < subsAll.length; i += 12) {
    const batch = subsAll.slice(i, i + 12);
    const got = await Promise.all(batch.map((s) => amountCents(s)));
    batch.forEach((s, j) => { amounts[s.id] = got[j]; });
  }
  // 3) build the rows
  const rows = subsAll.map((s) => {
    const c = s.customer && typeof s.customer === "object" ? s.customer : null;
    const item = s.items && s.items.data && s.items.data[0];
    const price = item && item.price;
    const interval = price && price.recurring ? price.recurring.interval_count : null;
    // current_period_end lives on the item in current API versions; the top-level field is empty,
    // so falling back to billing_cycle_anchor would show the original (past) signup anchor.
    const next = (item && item.current_period_end) || s.current_period_end || s.billing_cycle_anchor || 0;
    const b = bizYMD(next);
    const day = b ? b.d : 0;
    const dueFirstMs = b ? Date.UTC(b.y, b.m - 1, 1, 12, 0, 0) : 0;
    const at = new Date(Math.max(dueFirstMs, nextFirstMs));
    return {
      name: (c && c.name) || "—",
      email: (c && c.email) || "",
      ...noteBadge(c && c.metadata),
      plan: (s.metadata && s.metadata.plan) || PLAN_BY_INTERVAL[interval] || "",
      bins: (s.metadata && s.metadata.bins) || (c && c.metadata && c.metadata.bins) || (item && item.quantity ? String(item.quantity) : ""),
      next, day, onFirst: day === 1,
      alignTo: `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}-01`,
      amount: (amounts[s.id] || 0) / 100,
      status: s.status,
    };
  });
  rows.sort((a, b) => (a.next || 0) - (b.next || 0));
  return rows;
}

// CSV of just the customers NOT renewing on the 1st — the list to work through.
function upcomingCsv(rows) {
  const cell = (v) => { const s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const fmt = (ts) => bizDate(ts, "");
  const off = rows.filter((r) => !r.onFirst && r.next);
  const lines = ["Name,Email,Plan,Bins,Next charge,Renews on day,Amount,Suggested 1st"];
  for (const r of off) lines.push([r.name, r.email, r.plan, r.bins, fmt(r.next), r.day, r.amount.toFixed(2), r.alignTo].map(cell).join(","));
  return lines.join("\r\n");
}

function upcomingPage(rows, filter, msg, err) {
  const fmt = (ts) => bizDate(ts, "—");
  // Anything not clearly renewing on the 1st needs attention — including rows whose renewal date
  // couldn't be read. Previously those were silently dropped here and counted as "fine".
  const offAll = rows.filter((r) => !r.onFirst);
  const offOnly = filter === "offcycle";
  const shown = offOnly ? offAll : rows;
  const total = shown.reduce((s, r) => s + (r.amount || 0), 0);
  const tab = (href, label, on) => `<a href="${href}" style="padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:600;font-size:.88rem;${on ? "background:#133cd1;color:#fff" : "color:#555;border:1px solid #dbe4f0"}">${label}</a>`;
  const alignFmt = (ymd) => { const p = String(ymd).split("-"); return p.length === 3 ? new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : ymd; };
  const body = shown.map((r) => `<tr>
    <td data-label="Customer"><b>${esc(r.name)}</b>${noteFlag(r)}${r.email ? `<div class="muted" style="font-size:.82rem">${esc(r.email)}</div>` : ""}</td>
    <td data-label="Plan">${esc(r.plan) || "<span class='muted'>—</span>"}</td>
    <td data-label="Bins">${esc(r.bins) || "—"}</td>
    <td data-label="Next charge">${fmt(r.next)} ${r.onFirst ? "<span class='pill' style='background:#e7f7ed;color:#12683a'>1st</span>" : "<span class='pill' style='background:#fdeccd;color:#8a5800'>" + r.day + (r.day % 10 === 1 && r.day !== 11 ? "st" : r.day % 10 === 2 && r.day !== 12 ? "nd" : r.day % 10 === 3 && r.day !== 13 ? "rd" : "th") + "</span>"}${r.status !== "active" ? ` <span class="muted">(${esc(r.status)})</span>` : ""}</td>
    <td data-label="Amount" style="text-align:right">$${r.amount.toFixed(2)}</td>
    <td data-label="Reset">${r.onFirst || !r.email ? "" : `<div style="display:flex;flex-direction:column;gap:6px;align-items:flex-start">
      <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Charge $${r.amount.toFixed(2)} now and move their next renewal to the 1st?')">
        <input type="hidden" name="action" value="charge_align"><input type="hidden" name="email" value="${esc(r.email)}">
        <button class="btn" style="padding:7px 12px;border-radius:8px;cursor:pointer;white-space:nowrap;font-size:.83rem">Charge $${r.amount.toFixed(2)} now &amp; align</button></form>
      <form method="POST" action="/api/admin" style="margin:0;display:flex;gap:6px;align-items:center">
        <input type="hidden" name="action" value="align_date"><input type="hidden" name="email" value="${esc(r.email)}">
        <input name="date" type="date" value="${esc(r.alignTo)}" style="padding:6px 8px;border:1px solid #dbe4f0;border-radius:8px;font:inherit;font-size:.8rem">
        <button class="btn--ghost" style="padding:6px 10px;border-radius:8px;cursor:pointer;white-space:nowrap;font-size:.8rem">Move only to ${alignFmt(r.alignTo)}</button></form>
    </div>`}</td>
  </tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Upcoming charges — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("upcoming")}
<div class="wrap">
  <h1>Upcoming charges</h1>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  <p class="sub">${offAll.length} of ${rows.length} active subscriptions <b>don't</b> renew on the 1st. Showing ${shown.length}, total per cycle: <b>$${total.toFixed(2)}</b>.</p>
  <div class="toolbar" style="gap:8px">
    ${tab("/api/admin?upcoming=1", "All (" + rows.length + ")", !offOnly)}
    ${tab("/api/admin?upcoming=offcycle", "Not on the 1st (" + offAll.length + ")", offOnly)}
    <a class="btn" style="padding:8px 14px;text-decoration:none" href="/api/admin?upcoming=csv">Download list (CSV)</a>
    <a class="btn--ghost" style="padding:8px 14px;border-radius:8px;text-decoration:none" href="/api/admin?upcoming=${offOnly ? "offcycle" : "1"}">Refresh</a>
  </div>
  <p class="muted" style="font-size:.82rem;margin:0 0 14px"><b>Charge now &amp; align</b> bills the customer their current amount today <b>and</b> moves their next renewal to the 1st — use for anyone due this month. <b>Move only</b> just shifts the date (no charge, no email) — use for renewals that aren't due yet.</p>
  <div class="daycard">
    ${shown.length
      ? `<table><thead><tr><th>Customer</th><th>Plan</th><th>Bins</th><th>Next charge</th><th style="text-align:right">Amount</th><th>Reset to the 1st</th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">${offOnly ? "Everyone renews on the 1st. 🎉" : "No active subscriptions yet."}</div>`}
  </div>
</div></body></html>`;
}

// Allow this report to run longer than the default (it scans every customer).
export const config = { maxDuration: 60 };

// Backfill consistent metadata onto every active subscription + its customer, derived from
// Stripe data: plan (from the billing interval), bins (item quantity), service address (Stripe
// address), source + signup_status. Only fills MISSING/derivable fields — never overwrites data
// that's already there. Fields we can't derive (trash day, gate code, emptied by) are left as-is;
// those live in Workiz and need a separate import. Safe: metadata only, no billing, no charges.
async function backfillMeta() {
  const keep = { active: 1, trialing: 1, past_due: 1 };
  let after = "", scanned = 0, updated = 0;
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      if (!keep[s.status]) continue;
      const c = s.customer && typeof s.customer === "object" ? s.customer : null;
      if (!c || !c.id || !c.email) continue;
      if ((c.name || "").trim().toLowerCase().startsWith("cus_")) continue; // skip failed-import junk
      scanned++;
      const item = s.items && s.items.data && s.items.data[0];
      const interval = item && item.price && item.price.recurring ? item.price.recurring.interval_count : null;
      const plan = (s.metadata && s.metadata.plan) || PLAN_BY_INTERVAL[interval] || "";
      const bins = (s.metadata && s.metadata.bins) || (item && item.quantity ? String(item.quantity) : "");
      const cm = c.metadata || {}, sm = s.metadata || {};
      const custMeta = {}, subMeta = {};
      if (plan && cm.plan !== plan) custMeta.plan = plan;
      if (bins && cm.bins !== bins) custMeta.bins = bins;
      if (cm.signup_status !== "complete") custMeta.signup_status = "complete";
      if (!cm.source) custMeta.source = "cleanbins360-signup";
      if (!cm.service_address && c.address && c.address.line1) {
        const a = c.address;
        custMeta.service_address = [a.line1, [a.city, a.state, a.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
        if (a.postal_code && !cm.service_zip) custMeta.service_zip = a.postal_code;
        if (a.state && !cm.service_state) custMeta.service_state = a.state;
      }
      if (plan && sm.plan !== plan) subMeta.plan = plan;
      if (bins && sm.bins !== bins) subMeta.bins = bins;
      if (!sm.source) subMeta.source = "cleanbins360-signup";
      if (Object.keys(custMeta).length) await stripe("customers/" + c.id, "POST", { metadata: custMeta });
      if (Object.keys(subMeta).length) await stripe("subscriptions/" + s.id, "POST", { metadata: subMeta });
      if (Object.keys(custMeta).length || Object.keys(subMeta).length) updated++;
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return { scanned, updated };
}

// Report of every customer and whether they have a saved card (brand + last4), for the
// existing-customer card audit. Uses the expanded default card; for anyone without one,
// checks for any attached card (so a canceled-sub customer isn't wrongly flagged).
async function cardReport() {
  const rows = [];
  let after = "";
  for (let guard = 0; guard < 40; guard++) {
    const path = "customers?limit=100&expand[]=data.invoice_settings.default_payment_method" + (after ? "&starting_after=" + after : "");
    const res = await stripe(path);
    const data = res.data || [];
    for (const c of data) {
      // Skip records you can't act on: no email, or the failed-NMI-import junk (name = "cus_…").
      const nm = (c.name || "").trim().toLowerCase();
      if (!c.email || nm.startsWith("cus_")) continue;
      const a = c.address || {};
      const dpm = c.invoice_settings && c.invoice_settings.default_payment_method;
      let brand = "", last4 = "", hasCard = false;
      if (dpm && typeof dpm === "object" && dpm.card) { brand = dpm.card.brand; last4 = dpm.card.last4; hasCard = true; }
      else if (c.default_source) { hasCard = true; brand = "card"; }
      rows.push({ id: c.id, name: c.name || "", email: c.email || "",
        address: [a.line1, a.city, a.state, a.postal_code].filter(Boolean).join(", "), brand, last4, hasCard });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // Second pass only for those with no default card — find any attached card.
  let checks = 0;
  for (const r of rows) {
    if (r.hasCard || checks >= 400) continue;
    checks++;
    try {
      const pms = await stripe("payment_methods?customer=" + r.id + "&type=card&limit=1");
      const pm = pms.data && pms.data[0];
      if (pm && pm.card) { r.hasCard = true; r.brand = pm.card.brand; r.last4 = pm.card.last4; }
    } catch (e) { /* skip */ }
  }
  // No-card customers first (that's what she needs to chase), then the rest.
  rows.sort((x, y) => (x.hasCard === y.hasCard ? (x.name || "").localeCompare(y.name || "") : x.hasCard ? 1 : -1));
  return rows;
}

function cardsCsv(rows) {
  const cell = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const head = ["Name", "Email", "Address", "Has Card", "Card Brand", "Last 4"];
  const lines = [head.map(cell).join(",")];
  for (const r of rows) lines.push([r.name, r.email, r.address, r.hasCard ? "Yes" : "NO CARD", r.hasCard ? r.brand : "", r.hasCard && r.last4 ? "'" + r.last4 : ""].map(cell).join(","));
  return lines.join("\r\n");
}

// A real Excel file — an Office-HTML table Excel opens directly (columns already split,
// last-4 kept as text so leading zeros survive). No external library needed.
function cardsXls(rows) {
  const td = (v) => "<td>" + esc(v == null ? "" : String(v)) + "</td>";
  const body = rows.map((r) =>
    "<tr>" + td(r.name) + td(r.email) + td(r.address) +
    td(r.hasCard ? "Yes" : "NO CARD") + td(r.hasCard ? r.brand : "") +
    (r.hasCard && r.last4 ? `<td style="mso-number-format:'\\@'">${esc(r.last4)}</td>` : "<td></td>") + "</tr>"
  ).join("");
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body>
<table border="1"><thead><tr><th>Name</th><th>Email</th><th>Address</th><th>Has Card</th><th>Card Brand</th><th>Last 4</th></tr></thead>
<tbody>${body}</tbody></table></body></html>`;
}

function cardsPage(rows) {
  const noCard = rows.filter((r) => !r.hasCard);
  const withCard = rows.length - noCard.length;
  const list = noCard.map((r) => `<tr><td data-label="Name"><b>${esc(r.name) || "—"}</b></td><td data-label="Email">${esc(r.email) || "—"}</td><td data-label="Address">${esc(r.address) || "<span class='muted'>—</span>"}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Card audit — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("cards")}
<div class="wrap">
  <h1>Card audit</h1>
  <p class="sub">${rows.length} customers · <b style="color:#12683a">${withCard}</b> have a card on file · <b style="color:#b5402f">${noCard.length}</b> have <b>no card</b>.</p>
  <div class="toolbar"><a class="btn" href="/api/admin?cards=xls">Download Excel</a><a class="btn--ghost" href="/api/admin?cards=csv">Download CSV</a><a class="btn--ghost" href="/api/admin?cards=1">Refresh</a></div>
  <div class="daycard">
    <div class="daycard__h"><h2>Customers with NO card on file</h2><span class="pill">${noCard.length}</span></div>
    ${noCard.length ? `<table><thead><tr><th>Name</th><th>Email</th><th>Address</th></tr></thead><tbody>${list}</tbody></table>` : `<div class="empty">Everyone has a card on file. 🎉</div>`}
  </div>
  <p class="muted" style="font-size:.84rem">The downloadable CSV includes everyone with name, email, address, whether they have a card, and the card brand + last 4.</p>
</div></body></html>`;
}

const PLAN_LABEL = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Bi-Annual" };

// Move a customer to a different recurring plan: charge the first service today on their
// saved card, cancel the old subscription, and start the new one on the 1st of the next
// service month. Preview by default; only acts when doIt=true. Charges REAL money.
// Find a usable card for the customer, even if their subscription was canceled: default
// PM → any subscription's PM (incl. canceled) → any card attached to the customer → legacy source.
async function resolveCard(cust, subs) {
  // Any chargeable saved payment method attached to the customer — card, Stripe Link, bank, etc.,
  // NOT just cards (many older customers pay via Link). Verify each candidate is still attached so
  // a stale/detached reference is skipped (charging that throws "may not be used again").
  const idOf = (v) => (v && typeof v === "object" ? v.id : v) || null;
  const usable = async (id) => {
    if (!id) return false;
    if (/^(card_|src_)/.test(String(id))) return true;                     // legacy card/source id
    try { const p = await stripe("payment_methods/" + id); return !!(p && p.customer); } catch (e) { return false; }
  };
  const defId = idOf(cust.invoice_settings && cust.invoice_settings.default_payment_method);
  if (await usable(defId)) return defId;                                   // their default (card OR Link)
  for (const s of (subs && subs.data) || []) {                            // any subscription's PM (incl. canceled)
    const sid = idOf(s.default_payment_method);
    if (await usable(sid)) return sid;
  }
  try { const l = await stripe("payment_methods?customer=" + cust.id + "&limit=20"); if (l.data && l.data[0]) return l.data[0].id; } catch (e) {}
  if (cust.default_source) return cust.default_source;                     // legacy source
  return null;
}

async function switchPlan(email, plan, nBins, doIt) {
  if (!PLAN_LABEL[plan]) throw new Error("Pick Monthly, Bi-Monthly, Quarterly, or Bi-Annual.");
  const bins = Math.max(1, Math.min(20, parseInt(nBins, 10) || 0));
  if (!bins) throw new Error("Enter a valid bin count (1–20).");
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const current = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  const pm = await resolveCard(cust, subs);
  if (!pm) throw new Error("This customer has no saved card we can charge — add one in Stripe first.");
  const amount = priceCents(plan, bins, await getPricing());
  const anchor = anchorTimestamp(plan);
  const renews = new Date(anchor * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  let last4 = "----";
  try { const p = await stripe("payment_methods/" + pm); last4 = (p.card && p.card.last4) || "----"; } catch (e) {}

  if (!doIt) {
    return { customer: cust.name || email, email, plan, bins, chargeToday: (amount / 100).toFixed(2), last4, renews,
      currentPlan: current ? (PLAN_LABEL[(current.metadata && current.metadata.plan)] || "current subscription") : "no current subscription" };
  }
  // 1) charge the first service today on their saved card
  const pi = await stripe("payment_intents", "POST", {
    amount, currency: "usd", customer: cust.id, payment_method: pm, confirm: true, off_session: true,
    // kind is NOT "first_service", so the Workiz Zap's filter skips it — a plan switch for an
    // existing customer must not create a new Workiz lead.
    description: "First " + plan + " service (" + bins + " bins)", metadata: { plan, bins: String(bins), kind: "plan_switch" },
  });
  if (pi.status !== "succeeded") throw new Error("Charge didn't go through (status: " + pi.status + "). Nothing was changed.");
  // 2) cancel the old subscription so it won't renew. Tag it first so the webhook does NOT
  //    email the customer a "cancelled" notice — this is an internal switch, not a real cancel.
  if (current) {
    await stripe("subscriptions/" + current.id, "POST", { metadata: { internal_change: "1" } });
    await stripe("subscriptions/" + current.id, "DELETE");
  }
  // 3) start the new plan, anchored to the 1st of the next service month
  const sub = await stripe("subscriptions", "POST", {
    customer: cust.id,
    items: [{ price_data: { currency: "usd", product: await resolveProduct(plan), unit_amount: amount, recurring: { interval: "month", interval_count: intervalCount(plan) } } }],
    billing_cycle_anchor: anchor, proration_behavior: "none", default_payment_method: pm,
    metadata: { plan, bins: String(bins), source: "cleanbins360-signup" },
  });
  await stripe("customers/" + cust.id, "POST", { metadata: { plan, bins: String(bins) } });
  const wasPlan = PLAN_LABEL[(cust.metadata || {}).plan] || "no plan";
  await logOwnerChange(cust, "Plan changed by owner: " + wasPlan + " to " + PLAN_LABEL[plan]
    + ", " + bins + " bins. Charged $" + (amount / 100).toFixed(2) + " today, renews " + renews + ".");
  return { customer: cust.name || email, charged: (amount / 100).toFixed(2), renews, subId: sub.id };
}

function switchPreviewPage(p) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Confirm plan switch — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("route")}
<div class="wrap">
  <h1>Confirm plan switch</h1>
  <div class="daycard" style="padding:24px;max-width:600px">
    <p style="font-size:1.05rem;margin:0 0 14px">You're about to switch <b>${esc(p.customer)}</b> — please confirm:</p>
    <ul style="line-height:2;margin:0 0 20px;padding-left:20px">
      <li>Cancel their <b>${esc(p.currentPlan)}</b></li>
      <li><b>Charge $${esc(p.chargeToday)} today</b> on card ····${esc(p.last4)}</li>
      <li>Start <b>${esc(PLAN_LABEL[p.plan] || p.plan)} Cleaning</b> — <b>${esc(p.bins)} bins</b></li>
      <li>Next renews <b>${esc(p.renews)}</b> (and every cycle after)</li>
    </ul>
    <form method="POST" action="/api/admin" style="display:flex;gap:12px;align-items:center">
      <input type="hidden" name="action" value="switch_confirm">
      <input type="hidden" name="email" value="${esc(p.email)}">
      <input type="hidden" name="plan" value="${esc(p.plan)}">
      <input type="hidden" name="bins" value="${esc(p.bins)}">
      <button class="btn" type="submit" style="cursor:pointer">Confirm &amp; switch</button>
      <a class="btn--ghost" href="/api/admin">Cancel</a>
    </form>
  </div>
</div></body></html>`;
}

// Start a customer on a recurring plan beginning on a SPECIFIC date, with NO charge now
// (uses a trial until that date). For plan changes where the first service is later, and
// for the existing-customer billing migration. Preview by default.
async function schedulePlan(email, plan, nBins, startDate, customPrice, chargeToday, doIt) {
  if (!PLAN_LABEL[plan]) throw new Error("Pick Monthly, Bi-Monthly, Quarterly, or Bi-Annual.");
  const bins = Math.max(1, Math.min(20, parseInt(nBins, 10) || 0));
  if (!bins) throw new Error("Enter a valid bin count (1–20).");
  const m = String(startDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Pick a valid start date.");
  const startTs = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], 12, 0, 0) / 1000);
  if (startTs <= Math.floor(Date.now() / 1000) + 3600) throw new Error("The start date must be in the future.");
  const hasChargeToday = chargeToday !== undefined && chargeToday !== null && String(chargeToday).trim() !== "";
  const ctCents = hasChargeToday ? Math.round(Number(chargeToday) * 100) : 0;
  // 0 (or "0.00", which the preview page posts back when nothing was entered) means no charge.
  if (hasChargeToday && (!Number.isFinite(ctCents) || ctCents < 0)) throw new Error("Enter a valid amount to charge today, or leave it blank.");
  if (ctCents > 0 && ctCents < 50) throw new Error("If charging today, amount must be at least $0.50");

  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const current = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  const pm = await resolveCard(cust, subs);
  if (!pm) throw new Error("This customer has no saved card — add one in Stripe first.");
  // Custom price overrides the standard plan price (e.g. keep an existing customer on their old rate).
  let amount = priceCents(plan, bins, await getPricing());
  const custom = customPrice !== undefined && customPrice !== null && String(customPrice).trim() !== "";
  if (custom) {
    const cp = Number(customPrice);
    if (!Number.isFinite(cp) || cp <= 0) throw new Error("Custom price must be a number greater than zero (or leave it blank for the standard price).");
    amount = Math.round(cp * 100);
  }
  const startLabel = new Date(startTs * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

  if (!doIt) {
    return { customer: cust.name || email, email, plan, bins, startDate, startLabel, amount: (amount / 100).toFixed(2), custom, customPrice: custom ? String(customPrice).trim() : "", hasCurrent: !!current, ctCents, chargeTodayStr: (ctCents / 100).toFixed(2) };
  }

  // Order matters, and every step can be undone if a later one fails:
  //   1. charge today (if asked)  2. create + verify the new subscription  3. cancel the old one.
  // The old version cancelled first and charged first; a failure in between left a customer
  // with no subscription, or charged for nothing.
  let pi = null;
  if (ctCents > 0) {
    pi = await stripe("payment_intents", "POST", {
      amount: ctCents, currency: "usd", customer: cust.id, payment_method: pm, confirm: true, off_session: true,
      description: "One-time catch-up charge", metadata: { source: "cleanbins360-signup", kind: "one_time_charge" },
    });
    if (pi.status !== "succeeded") throw new Error("The upfront charge failed (status: " + pi.status + "). Nothing else was changed.");
  }
  const refundUpfront = async (why) => {
    if (!pi) throw new Error(why + " Nothing was changed.");
    try { await stripe("refunds", "POST", { payment_intent: pi.id, metadata: { reason: "schedule_failed" } }); }
    catch (re) { throw new Error(why + " The $" + (ctCents / 100).toFixed(2) + " charged today could NOT be refunded automatically \u2014 refund payment " + pi.id + " in Stripe now."); }
    throw new Error(why + " The $" + (ctCents / 100).toFixed(2) + " charged today was refunded automatically.");
  };

  const meta = { plan, bins: String(bins), source: "cleanbins360-signup" };
  if (custom) meta.custom_price = (amount / 100).toFixed(2); else meta.pricing_version = PRICING_VERSION;
  let sub;
  try {
    sub = await stripe("subscriptions", "POST", {
      customer: cust.id,
      // bins as the invoice quantity, so the invoice reads "3 x Quarterly" (quantity always explicit)
      items: [binPricedItem(null, await resolveProduct(plan), intervalCount(plan), bins, amount)],
      trial_end: startTs,            // no charge until this date; then bills + anchors to it
      proration_behavior: "none",
      default_payment_method: pm,
      metadata: meta,
    });
    const inv = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
    const ours = (inv.lines.data || []).filter((l) => !(l.parent && l.parent.subscription_item_details && l.parent.subscription_item_details.proration));
    const got = ours.reduce((a, l) => a + (l.amount || 0), 0);
    const qty = ours.reduce((a, l) => a + (l.quantity || 0), 0);
    const start = ours[0] && ours[0].period && ours[0].period.start;
    if (got !== amount || qty !== bins || start !== startTs) {
      throw new Error("Stripe's preview disagreed ($" + (got / 100).toFixed(2) + " x " + qty + ", expected $" + (amount / 100).toFixed(2) + " x " + bins + " on " + startLabel + ").");
    }
  } catch (e) {
    if (sub) { try { await stripe("subscriptions/" + sub.id, "POST", { metadata: { internal_change: "1" } }); await stripe("subscriptions/" + sub.id, "DELETE"); } catch (x) {} }
    await refundUpfront("Couldn't create the new subscription: " + (e.message || e) + ".");
  }
  if (current) { // tag internal so the webhook doesn't email the customer a cancellation notice
    try {
      await stripe("subscriptions/" + current.id, "POST", { metadata: { internal_change: "1" } });
      await stripe("subscriptions/" + current.id, "DELETE");
    } catch (e) {
      try { await stripe("subscriptions/" + sub.id, "POST", { metadata: { internal_change: "1" } }); await stripe("subscriptions/" + sub.id, "DELETE"); } catch (x) {}
      await refundUpfront("Couldn't retire their old subscription, so the new one was removed.");
    }
  }
  await stripe("customers/" + cust.id, "POST", { metadata: { plan, bins: String(bins) } });
  return { customer: cust.name || email, amount: (amount / 100).toFixed(2), startLabel, subId: sub.id, ctAmount: (ctCents / 100).toFixed(2) };
}

function schedulePreviewPage(p) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Confirm scheduled plan — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("route")}
<div class="wrap">
  <h1>Confirm scheduled plan</h1>
  <div class="daycard" style="padding:24px;max-width:600px">
    <p style="font-size:1.05rem;margin:0 0 14px">You're about to set up <b>${esc(p.customer)}</b> — please confirm:</p>
    <ul style="line-height:2;margin:0 0 20px;padding-left:20px">
      ${p.ctCents > 0 ? `<li style="color:#b3261e;font-weight:600">Charge their saved card $${esc(p.chargeTodayStr)} RIGHT NOW</li>` : ""}
      ${p.hasCurrent ? "<li>Cancel their <b>current subscription</b></li>" : ""}
      <li>Start <b>${esc(PLAN_LABEL[p.plan] || p.plan)} Cleaning</b> — <b>${esc(p.bins)} bins</b></li>
      <li><b>First recurring charge $${esc(p.amount)} on ${esc(p.startLabel)}</b>, then every cycle after${p.custom ? ' <span class="muted">(custom price)</span>' : ""}</li>
      ${p.ctCents > 0 ? "" : "<li><b>No charge today</b></li>"}
    </ul>
    <form method="POST" action="/api/admin" style="display:flex;gap:12px;align-items:center">
      <input type="hidden" name="action" value="schedule_confirm">
      <input type="hidden" name="email" value="${esc(p.email)}">
      <input type="hidden" name="plan" value="${esc(p.plan)}">
      <input type="hidden" name="bins" value="${esc(p.bins)}">
      <input type="hidden" name="start" value="${esc(p.startDate)}">
      <input type="hidden" name="price" value="${esc(p.customPrice)}">
      <input type="hidden" name="charge_today" value="${esc(p.chargeTodayStr)}">
      <button class="btn" type="submit" style="cursor:pointer">Confirm &amp; schedule</button>
      <a class="btn--ghost" href="/api/admin">Cancel</a>
    </form>
  </div>
</div></body></html>`;
}

// Audit: every active subscription that has a coupon/discount applied — i.e. is being billed
// LESS than full price on renewals (e.g. a first-order coupon that stuck around and reapplies).
async function discountAudit() {
  const keep = { active: 1, trialing: 1, past_due: 1 };
  const couponCache = {};
  const getCoupon = async (id) => {
    if (!id) return null;
    if (couponCache[id] !== undefined) return couponCache[id];
    try { couponCache[id] = await stripe("coupons/" + id); } catch (e) { couponCache[id] = null; }
    return couponCache[id];
  };
  const rows = [];
  let after = "";
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer&expand[]=data.discounts" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      if (!keep[s.status]) continue;
      const discs = Array.isArray(s.discounts) ? s.discounts : (s.discount ? [s.discount] : []);
      if (!discs.length) continue;
      const c = s.customer && typeof s.customer === "object" ? s.customer : null;
      const item = s.items && s.items.data && s.items.data[0];
      const price = item && item.price;
      const interval = price && price.recurring ? price.recurring.interval_count : null;
      const full = price && price.unit_amount != null ? price.unit_amount * ((item.quantity) || 1) : null;
      let off = 0; const labels = [];
      for (const d of discs) {
        const cid = (d && d.source && d.source.coupon) || (d && d.coupon && (typeof d.coupon === "object" ? d.coupon.id : d.coupon));
        const cop = (d && d.coupon && typeof d.coupon === "object") ? d.coupon : await getCoupon(cid);
        const dur = cop && cop.duration ? " · " + cop.duration : "";
        if (cop && cop.percent_off) { labels.push((cop.name || cid) + " (" + cop.percent_off + "% off" + dur + ")"); if (full != null) off += Math.round(full * cop.percent_off / 100); }
        else if (cop && cop.amount_off) { labels.push((cop.name || cid) + " ($" + (cop.amount_off / 100).toFixed(2) + " off" + dur + ")"); off += cop.amount_off; }
        else labels.push((cop && cop.name) || cid || "discount");
      }
      rows.push({
        name: (c && c.name) || "—", email: (c && c.email) || "",
        plan: (s.metadata && s.metadata.plan) || PLAN_BY_INTERVAL[interval] || "",
        coupon: labels.join(", "),
        full: full != null ? (full / 100).toFixed(2) : "?",
        paying: full != null ? Math.max(0, (full - off) / 100).toFixed(2) : "?",
      });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return rows;
}

function discountCsv(rows) {
  const cell = (v) => { const s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = ["Name,Email,Plan,Discount,Full price,Actually paying"];
  for (const r of rows) lines.push([r.name, r.email, r.plan, r.coupon, r.full, r.paying].map(cell).join(","));
  return lines.join("\r\n");
}

function discountPage(rows) {
  const body = rows.map((r) => `<tr>
    <td data-label="Customer"><b>${esc(r.name)}</b>${r.email ? `<div class="muted" style="font-size:.82rem">${esc(r.email)}</div>` : ""}</td>
    <td data-label="Plan">${esc(r.plan) || "—"}</td>
    <td data-label="Discount">${esc(r.coupon)}</td>
    <td data-label="Full price" style="text-align:right">$${esc(r.full)}</td>
    <td data-label="Actually paying" style="text-align:right"><b style="color:#b5402f">$${esc(r.paying)}</b></td>
  </tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Discount audit — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("discounts")}
<div class="wrap">
  <h1>Discount audit</h1>
  <p class="sub"><b>${rows.length}</b> active subscription${rows.length === 1 ? "" : "s"} have a coupon/discount applied — billed <b>less than full price</b> on renewals. Remove the coupon on a customer in Stripe (Subscription → •••) to restore full price.</p>
  <div class="toolbar"><a class="btn" href="/api/admin?discounts=csv">Download CSV</a><a class="btn--ghost" href="/api/admin?discounts=1">Refresh</a></div>
  <div class="daycard">
    ${rows.length
      ? `<table><thead><tr><th>Customer</th><th>Plan</th><th>Discount</th><th style="text-align:right">Full price</th><th style="text-align:right">Actually paying</th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">No active subscriptions have a discount applied. 🎉</div>`}
  </div>
</div></body></html>`;
}

async function fetchPartners() {
  const params = "query=" + encodeURIComponent("metadata['is_partner']:'true'");
  const res = await stripe("customers/search?" + params + "&limit=100");
  const pList = res.data || [];
  
  // also fetch all referred customers to count quarterlies
  const refRes = await stripe("customers/search?query=" + encodeURIComponent("-metadata['referred_by_partner']:null") + "&limit=100");
  const refList = refRes.data || [];
  const counts = {};
  for (const c of refList) {
    if (c.metadata && c.metadata.plan === "quarterly") {
      const pId = c.metadata.referred_by_partner;
      counts[pId] = (counts[pId] || 0) + 1;
    }
  }

  return pList.map(p => ({
    id: p.id, name: p.name, email: p.email, code: p.metadata.partner_code, count: counts[p.id] || 0,
    owed: (counts[p.id] || 0) * 40
  }));
}

async function createPartner(f) {
  const code = String(f.code || "").trim().toUpperCase();
  if (!code) throw new Error("Partner code required.");
  const res = await stripe("customers/search?query=" + encodeURIComponent("metadata['partner_code']:'" + code + "'") + "&limit=1");
  if (res.data && res.data.length > 0) throw new Error("That code is already in use.");
  await stripe("customers", "POST", {
    name: String(f.name || "").trim(),
    email: String(f.email || "").trim(),
    metadata: { is_partner: "true", partner_code: code }
  });
  return code;
}

function partnersPage(partners, base, msg, err) {
  const rowHtml = partners.map(p => {
    const link = base + "/pages/signup?ref=" + p.code;
    return `<tr>
      <td data-label="Partner"><b>${esc(p.name)}</b><br><span class="muted" style="font-size:0.8rem">${esc(p.email)}</span></td>
      <td data-label="Code"><span class="code">${esc(p.code)}</span></td>
      <td data-label="Link"><input readonly value="${esc(link)}" onclick="this.select()" style="width:100%;min-width:180px;padding:6px;border:1px solid #dbe4f0;border-radius:6px;font-size:0.8rem;background:#f7f9fc"></td>
      <td data-label="Signups (Qtr)">${p.count}</td>
      <td data-label="Total Value"><b>$${p.owed}</b></td>
    </tr>`;
  }).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Partner Referrals — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("partners")}
<div class="wrap">
  <h1>Partner Referral Program</h1>
  <p class="sub">Manage partners, their codes, and track quarterly ($40) signups.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  
  <div class="daycard" style="padding:18px;margin-bottom:22px;background:linear-gradient(180deg,#eef5ff,#fff);border:1px solid #d5e3f7">
    <div class="daycard__h"><h2>Create a new partner</h2></div>
    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="action" value="partner_new">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Partner name
        <input name="name" type="text" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Email
        <input name="email" type="email" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Custom Code
        <input name="code" type="text" placeholder="e.g. MIKE20" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;text-transform:uppercase"></label>
      <button class="btn" type="submit" style="cursor:pointer">Create Partner</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">This creates a partner record. It does NOT create a subscription or charge them.</p>
  </div>

  <div class="daycard">
    ${partners.length 
      ? `<table><thead><tr><th>Partner</th><th>Code</th><th>Referral Link</th><th>Qtr Signups</th><th>Total Value ($40/ea)</th></tr></thead><tbody>${rowHtml}</tbody></table>` 
      : `<div class="empty">No partners created yet.</div>`}
  </div>
</div></body></html>`;
}

// Full data audit: every ACTIVE customer with the details we hold, and what's wrong/missing.
// Surfaces bin-vs-invoice-quantity mismatches, off-the-1st renewals, and missing route info
// (trash day / address) — the fields that make a customer show as "Unspecified" on the route.
// The Workiz comparison source. Starts from the one-time snapshot, then overlays the LIVE
// Workiz API where it's available (the API returns only the ~100 most-recent jobs with no
// pagination, so it reliably covers recent/new customers; established ones keep the snapshot).
// Live wins for status (scheduled vs lead) and for any fresh route detail. Falls back cleanly
// to the snapshot alone when the key isn't set or the API is unreachable.
function staticWorkizMap() {
  const m = new Map();
  for (const [email, w] of Object.entries(WORKIZ)) m.set(email, { b: w.b, d: w.d, a: w.a, z: w.z, p: w.p, inWorkiz: true, scheduled: false, lead: false, live: false });
  return m;
}
let _wmapCache = null, _wmapAt = 0;
async function getWorkizMap() {
  const base = staticWorkizMap();
  if (!workizConfigured()) return base;
  // cache within a single serverless invocation / 2 min, so one page view makes at most one call
  if (_wmapCache && Date.now() - _wmapAt < 120000) return _wmapCache;
  let live;
  try { live = await workizByEmail({ sinceDays: 730 }); }
  catch (e) { return base; }
  for (const [email, lv] of live) {
    const b = base.get(email) || {};
    base.set(email, { b: lv.b || b.b, d: lv.d || b.d, a: lv.a || b.a, z: lv.z || b.z, p: lv.p || b.p, inWorkiz: true, scheduled: !!lv.scheduled, lead: !!lv.lead, live: true });
  }
  _wmapCache = base; _wmapAt = Date.now();
  return base;
}

async function dataAudit() {
  const wmap = await getWorkizMap();
  const keep = { active: 1, trialing: 1, past_due: 1 };
  const rows = [];
  let after = "";
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      if (!keep[s.status]) continue;
      const c = s.customer && typeof s.customer === "object" ? s.customer : null;
      if (!c || !c.id) continue;
      const cm = c.metadata || {}, sm = s.metadata || {};
      const item = s.items && s.items.data && s.items.data[0];
      const qty = (item && item.quantity) || 1;
      const bins = sm.bins || cm.bins || "";
      const next = (item && item.current_period_end) || s.current_period_end || s.billing_cycle_anchor || 0;
      const bp = bizYMD(next);
      const day = bp ? bp.d : 0;
      const trash = cm.trash_day || "";
      const addr = cm.service_address || "";
      // Where they heard about us. Workiz's "Ad source" isn't populated by the Zap, so this
      // is the only place the owner can read it back without digging through Stripe metadata.
      const heard = cm.how_heard || sm.how_heard || "";
      const w = wmap.get((c.email || "").trim().toLowerCase());
      const wset = workizSetFor(cm, w);
      const issues = [];
      if (!bins) issues.push("no bin count on file");
      else if (String(bins) !== String(qty)) issues.push("has " + bins + " bins but invoice shows qty " + qty);
      if (!trash) issues.push("no trash day");
      if (!addr) issues.push("no service address");
      if (!next) issues.push("renewal date unreadable");
      else if (day !== 1) issues.push("renews on the " + day + (day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th"));
      rows.push({
        id: c.id, inWorkiz: !!w, fix: Object.keys(wset).join(", "),
        wlive: w && w.live ? (w.scheduled ? "scheduled" : w.lead ? "lead" : "in Workiz") : "",
        name: c.name || "—", email: c.email || "",
        plan: sm.plan || cm.plan || "", bins: String(bins || ""), qty: String(qty),
        renews: bp ? `${bp.y}-${String(bp.m).padStart(2, "0")}-${String(bp.d).padStart(2, "0")}` : "",
        trash, addr, heard, issues: issues.join("; "),
      });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  rows.sort((a, b) => (b.issues ? 1 : 0) - (a.issues ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
  return rows;
}

// Repair invoice bin quantities: for customers whose invoice shows qty 1 (or the wrong count)
// but we hold a trustworthy bin count, rebuild the line as "N bins x per-bin price". The total is
// preserved exactly (per-bin decimal price), the billing date is untouched and NOTHING is charged
// — proration_behavior:none. Tiered prices are left alone (they already show the right quantity).
async function fixInvoiceQuantities() {
  const keep = { active: 1, trialing: 1, past_due: 1 };
  let after = "", fixed = 0, skipped = 0;
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      if (!keep[s.status]) continue;
      const c = s.customer && typeof s.customer === "object" ? s.customer : null;
      if (!c) continue;
      const cm = c.metadata || {}, sm = s.metadata || {};
      const item = s.items && s.items.data && s.items.data[0];
      if (!item || !item.price) continue;
      const bins = parseInt(sm.bins || cm.bins || "", 10);
      const qty = item.quantity || 1;
      if (!bins || bins < 1 || bins === qty) continue;      // nothing to fix, or no bin count on file
      const unit = item.price.unit_amount;
      if (unit == null) { skipped++; continue; }            // tiered price — already correct, leave it
      const total = unit * qty;                             // their exact current charge
      const productId = item.price.product && (typeof item.price.product === "object" ? item.price.product.id : item.price.product);
      const interval = (item.price.recurring && item.price.recurring.interval_count) || 3;
      await stripe("subscriptions/" + s.id, "POST", {
        items: [{ id: item.id, quantity: bins, price_data: { currency: "usd", product: productId, unit_amount_decimal: (total / bins).toFixed(6), recurring: { interval: "month", interval_count: interval } } }],
        proration_behavior: "none",
      });
      fixed++;
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return { fixed, skipped };
}

function dataAuditCsv(rows) {
  const cell = (v) => { const t = String(v == null ? "" : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = ["Name,Email,Plan,Bins on file,Invoice qty,Renews,Trash day,Service address,Heard about us,Issues,Workiz can fill"];
  for (const r of rows) lines.push([r.name, r.email, r.plan, r.bins, r.qty, r.renews, r.trash, r.addr, r.heard, r.issues, r.fix].map(cell).join(","));
  return lines.join("\r\n");
}

function dataAuditPage(rows, msg, err, only) {
  const bad = rows.filter((r) => r.issues);
  // "Show only issues" — the full list runs long and the owner works from the problem rows.
  const shown = only ? bad : rows;
  const qs = only ? "&amp;only=issues" : "";
  const body = shown.map((r) => `<tr>
    <td data-label="Customer"><b>${esc(r.name)}</b>${r.email ? `<div class="muted" style="font-size:.8rem">${esc(r.email)}</div>` : ""}</td>
    <td data-label="Plan">${esc(r.plan) || "—"}</td>
    <td data-label="Bins">${esc(r.bins) || "—"}</td>
    <td data-label="Invoice qty">${esc(r.qty)}</td>
    <td data-label="Renews" style="white-space:nowrap">${esc(r.renews) || "—"}</td>
    <td data-label="Trash day">${esc(r.trash) || "<span class='muted'>—</span>"}</td>
    <td data-label="Heard about us">${esc(r.heard) || "<span class='muted'>not answered</span>"}</td>
    <td data-label="Issues">${r.issues ? `<span style="color:#b5402f">${esc(r.issues)}</span>` : "<span style='color:#12683a'>OK</span>"}</td>
    <td data-label="Workiz">${r.fix
      ? `<form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Fill this customer in from Workiz? Route details only \u2014 no billing changes, no charge, no email.')">
          <input type="hidden" name="action" value="workiz_one">
          <input type="hidden" name="cust" value="${esc(r.id)}">
          <input type="hidden" name="only" value="${only ? "issues" : ""}">
          <button class="btn" type="submit" style="cursor:pointer;padding:6px 13px;font-size:.78rem">Import</button>
        </form>
        <div class="muted" style="font-size:.72rem;margin-top:4px">${esc(r.fix)}</div>`
      : r.wlive === "scheduled"
        ? `<span class="badge badge--good" style="font-size:.74rem">scheduled in Workiz</span>`
        : r.wlive === "lead"
        ? `<span class="badge badge--warn" style="font-size:.74rem">lead \u2014 not scheduled yet</span>`
        : r.inWorkiz
        ? `<span class="muted" style="font-size:.78rem">${r.wlive === "in Workiz" ? "in Workiz" : "matches"}</span>`
        : `<span class="muted" style="font-size:.78rem">not in Workiz</span>`}</td>
  </tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Data audit — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("audit")}
<div class="wrap">
  <h1>Data audit</h1>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  <p class="sub"><b>${bad.length}</b> of ${rows.length} active customers have something missing or inconsistent.${only ? " Showing only those." : " Download the CSV to compare against your Workiz export."}</p>
  <div class="toolbar" style="gap:8px;flex-wrap:wrap">
    <a class="btn--ghost" href="/api/admin?audit=csv${qs}">Download ${only ? "issues " : ""}CSV</a>
    <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Restore bin quantities on invoices for everyone we have a bin count for? Their total stays exactly the same, billing dates are untouched, and nobody is charged.')">
      <input type="hidden" name="action" value="fix_qty">
      <button class="btn" type="submit" style="cursor:pointer">Fix invoice bin quantities</button>
    </form>
    ${only
      ? `<a class="btn--ghost" href="/api/admin?audit=1">Show all ${rows.length}</a>`
      : `<a class="btn--ghost" href="/api/admin?audit=1&amp;only=issues">Show only issues (${bad.length})</a>`}
    <a class="btn--ghost" href="/api/admin?workiz=1">Workiz import &rarr;</a>
    <a class="btn--ghost" href="/api/admin?trashday=1">Reconcile trash days &rarr;</a>
    <a class="btn--ghost" href="/api/admin?audit=1${qs}">Refresh</a>
  </div>
  <p class="muted" style="font-size:.82rem;margin:0 0 14px"><b>Invoice qty</b> is what shows on their Stripe invoice. If it doesn't match <b>Bins</b>, the price is still right but the invoice won't show their bin count. <b>No trash day</b> is why a customer lands under "Unspecified" on the Route. The <b>Workiz</b> column imports that one person only — do a couple, check them in Stripe, then use the bulk import once you trust it.</p>
  <div class="daycard">
    ${shown.length
      ? `<table><thead><tr><th>Customer</th><th>Plan</th><th>Bins</th><th>Invoice qty</th><th>Renews</th><th>Trash day</th><th>Heard about us</th><th>Issues</th><th>Workiz</th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">${only ? "Nothing needs attention \u2014 every active customer has a bin count, a trash day and a service address." : "No active customers found."}</div>`}
  </div>
</div></body></html>`;
}

// What the Workiz export would fill in for one customer, given what Stripe already holds.
// Shared by the bulk import, the per-customer Import button and the audit preview, so the
// button always writes exactly what the audit row said it would.
function workizSetFor(meta, w) {
  const m = meta || {}, set = {};
  if (!w) return set;
  // Fill GAPS only — never overwrite a value already on the Stripe customer. The Workiz export is
  // a one-time snapshot and can be stale (e.g. a customer who has since changed their bin count),
  // so overwriting from it would replace correct live data with old data. Trash days are kept
  // current with the "Reconcile trash days" tool, and bins/price are authoritative in Stripe.
  if (w.d && !m.trash_day) set.trash_day = w.d;
  if (w.b && !m.bins) set.bins = String(w.b);
  if (w.a && !m.service_address) set.service_address = w.a;
  if (w.z && !m.service_zip) set.service_zip = w.z;
  if (w.p && !m.plan) set.plan = w.p;
  return set;
}

// Fill one customer in from Workiz. The safe way to work through the audit: do a person,
// look at them in Stripe, then do the next. Metadata only, same as the bulk import.
async function workizOne(customerId) {
  const c = await stripe("customers/" + customerId);
  const wmap = await getWorkizMap();
  const w = wmap.get((c.email || "").trim().toLowerCase());
  const who = c.name || c.email || "That customer";
  if (!w) return { who, fields: "", msg: who + " isn't in the Workiz export \u2014 nothing to import." };
  const set = workizSetFor(c.metadata, w);
  const fields = Object.keys(set);
  if (!fields.length) return { who, fields: "", msg: who + " already matches Workiz \u2014 nothing to change." };
  await stripe("customers/" + c.id, "POST", { metadata: set });
  return { who, fields: fields.join(", "), msg: who + " \u2014 filled in " + fields.join(", ") + " from Workiz. No billing changes." };
}

// Reconcile the Workiz export against Stripe, matching on email. Fills in the route details we
// never had on this side (trash day, bins, service address/zip) - Workiz is the operational source
// of truth. Preview by default; only writes when apply=true. Metadata only: no billing is touched.
async function workizSync(apply) {
  const wmap = await getWorkizMap();
  const changes = [], notInStripe = [], noWorkiz = [];
  const seen = new Set();
  let after = "";
  for (let guard = 0; guard < 40; guard++) {
    const res = await stripe("customers?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const c of data) {
      const email = (c.email || "").trim().toLowerCase();
      if (!email) continue;
      const w = wmap.get(email);
      const m = c.metadata || {};
      const isCustomer = m.signup_status === "complete" || !!m.plan;
      if (!w) { if (isCustomer) noWorkiz.push({ name: c.name || "\u2014", email }); continue; }
      seen.add(email);
      const set = workizSetFor(m, w);
      if (!Object.keys(set).length) continue;
      changes.push({ name: c.name || w.n || "\u2014", email, trash: set.trash_day || "", bins: set.bins || "",
                     fields: Object.keys(set).join(", ") });
      if (apply) await stripe("customers/" + c.id, "POST", { metadata: set });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  for (const e of Object.keys(WORKIZ)) {
    if (seen.has(e)) continue;
    const w = wmap.get(e);
    notInStripe.push({ name: w.n || "\u2014", email: e, plan: w.p || "", bins: w.b || "" });
  }
  return { changes, notInStripe, noWorkiz };
}

function workizPage(r, applied, err) {
  const dash = "\u2014";
  const rowsC = r.changes.map((x) => `<tr><td data-label="Customer"><b>${esc(x.name)}</b><div class="muted" style="font-size:.8rem">${esc(x.email)}</div></td>
    <td data-label="Trash day">${esc(x.trash) || dash}</td><td data-label="Bins">${esc(x.bins) || dash}</td>
    <td data-label="Fields">${esc(x.fields)}</td></tr>`).join("");
  const rowsM = r.notInStripe.map((x) => `<tr><td data-label="Customer"><b>${esc(x.name)}</b><div class="muted" style="font-size:.8rem">${esc(x.email)}</div></td>
    <td data-label="Plan">${esc(x.plan) || dash}</td><td data-label="Bins">${esc(x.bins) || dash}</td></tr>`).join("");
  const rowsS = r.noWorkiz.map((x) => `<tr><td data-label="Customer"><b>${esc(x.name)}</b><div class="muted" style="font-size:.8rem">${esc(x.email)}</div></td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Workiz import</title><style>${PAGE_CSS}</style></head><body>
${navBar("audit")}
<div class="wrap">
  <h1>Workiz import</h1>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${applied ? `<div class="ok">${esc(applied)} Billing was not touched.</div>` : ""}
  <p class="sub">Matches your Workiz export to Stripe by email and fills in trash day, bins, service address &amp; zip. <b>Metadata only - no billing changes, no charges, no emails.</b></p>
  ${applied ? "" : `<div class="toolbar">
    <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Import Workiz details into Stripe? This only fills in trash day, bins and address - no billing changes.')">
      <input type="hidden" name="action" value="workiz_apply">
      <button class="btn" type="submit" style="cursor:pointer">Apply import (${r.changes.length})</button>
    </form>
    <a class="btn--ghost" href="/api/admin?audit=1">Back to Data audit</a>
  </div>`}
  <div class="daycard">
    <div class="daycard__h"><h2>${applied ? "Updated" : "Will update"}</h2><span class="pill">${r.changes.length}</span></div>
    ${r.changes.length ? `<table><thead><tr><th>Customer</th><th>Trash day</th><th>Bins</th><th>Fields</th></tr></thead><tbody>${rowsC}</tbody></table>` : `<div class="empty">Everything already matches Workiz.</div>`}
  </div>
  <div class="daycard">
    <div class="daycard__h"><h2>In Workiz but not in Stripe</h2><span class="pill">${r.notInStripe.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">On your route but with no Stripe customer - worth checking they are being billed.</p>
    ${r.notInStripe.length ? `<table><thead><tr><th>Customer</th><th>Plan</th><th>Bins</th></tr></thead><tbody>${rowsM}</tbody></table>` : `<div class="empty">None.</div>`}
  </div>
  <div class="daycard">
    <div class="daycard__h"><h2>In Stripe but not in Workiz</h2><span class="pill">${r.noWorkiz.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">Being billed but not found on the Workiz route (matched by email - a different email in Workiz would show here).</p>
    ${r.noWorkiz.length ? `<table><thead><tr><th>Customer</th></tr></thead><tbody>${rowsS}</tbody></table>` : `<div class="empty">None.</div>`}
  </div>
</div></body></html>`;
}

// ---- Mailchimp segment sync -------------------------------------------------
// Workiz tag changes never reach Mailchimp (that Zap only fires on a new signup), so the
// audience drifts: people who cancelled still sit in the customer segment. Stripe knows the
// truth about who is actually being billed, so we reconcile Mailchimp against Stripe.
//
// The contract, so the two pricing emails can be segmented with confidence:
//   tag "Customer"  = has a LIVE recurring subscription  -> the recurring-customer email
//   no "Customer"   = prospect, on-demand or cancelled   -> the everyone-else email
// On-demand buyers deliberately do NOT carry "Customer": the owner groups them with
// prospects for the pricing announcement.
// PLAN_TAG, MANAGED_TAGS and the tag rules live in lib/mailchimp.js, shared with the webhook.

// What Stripe says each email address actually is right now.
async function stripeTruth() {
  const live = { active: 1, trialing: 1, past_due: 1 };
  const truth = new Map();
  const put = (email, val) => {
    const e = String(email || "").trim().toLowerCase();
    if (!e) return;
    const cur = truth.get(e);
    // "recurring" always wins over a weaker signal for the same address.
    if (cur && cur.rank >= val.rank) return;
    truth.set(e, val);
  };

  let after = "";
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const sub of data) {
      const c = sub.customer && typeof sub.customer === "object" ? sub.customer : null;
      if (!c || !c.email) continue;
      const plan = (sub.metadata && sub.metadata.plan) || (c.metadata && c.metadata.plan) || "";
      if (live[sub.status]) put(c.email, { kind: "recurring", plan, rank: 3, name: c.name || "" });
      else put(c.email, { kind: "former", plan, rank: 1, name: c.name || "" });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }

  after = "";
  for (let guard = 0; guard < 25; guard++) {
    const res = await stripe("customers?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const c of data) {
      if (!c.email) continue;
      const m = c.metadata || {};
      if (m.plan === "ondemand" && m.signup_status === "complete") {
        put(c.email, { kind: "ondemand", plan: "ondemand", rank: 2, name: c.name || "" });
      }
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return truth;
}

async function mailchimpAudit() {
  if (!mailchimpReady()) throw new Error("Mailchimp isn't configured \u2014 MAILCHIMP_API_KEY and MAILCHIMP_LIST_ID need to be set in Vercel.");
  const members = await listMailchimpMembers();
  const truth = await stripeTruth();

  const changes = [], notInMailchimp = [], skippedUnsub = [];
  const seen = new Set();
  let already = 0;

  for (const m of members) {
    if (!m.email) continue;
    seen.add(m.email);
    // Never touch anyone who opted out or bounced.
    if (m.status !== "subscribed") {
      if (truth.get(m.email)) skippedUnsub.push({ email: m.email, status: m.status });
      continue;
    }
    const t = truth.get(m.email);
    if (!t) continue;                       // pure prospect / popup lead: leave alone
    const { add, remove } = tagDiff(m.tags, t);   // shared with the webhook

    if (!add.length && !remove.length) { already++; continue; }
    changes.push({
      email: m.email,
      name: (m.fname + " " + m.lname).trim() || t.name || "\u2014",
      kind: t.kind,
      current: m.tags.join(", ") || "\u2014",
      add, remove,
    });
  }

  for (const [email, t] of truth) {
    if (!seen.has(email)) notInMailchimp.push({ email, name: t.name || "\u2014", kind: t.kind });
  }

  changes.sort((a, b) => a.kind.localeCompare(b.kind) || a.email.localeCompare(b.email));
  return { changes, notInMailchimp, skippedUnsub, already, totalMembers: members.length };
}

// Apply for one address. Tags only \u2014 see setMailchimpTags for why this can't unsubscribe anyone.
async function applyMailchimpOne(email) {
  const r = await mailchimpAudit();
  const row = r.changes.find((x) => x.email === String(email || "").trim().toLowerCase());
  if (!row) return { msg: "Nothing to change for " + email + " \u2014 their tags already match Stripe." };
  await setMailchimpTags(row.email, row.add, row.remove);
  const bits = [];
  if (row.add.length) bits.push("added " + row.add.join(", "));
  if (row.remove.length) bits.push("removed " + row.remove.join(", "));
  return { msg: (row.name || row.email) + " \u2014 " + bits.join("; ") + "." };
}

// Runs inside a 60s function, so stop with time to spare and report what's left. Tag writes
// are idempotent, so running it again simply picks up the remainder.
async function applyMailchimpAll() {
  const started = Date.now();
  const r = await mailchimpAudit();
  let done = 0, errs = 0, remaining = 0;
  for (const row of r.changes) {
    if (Date.now() - started > 40000) { remaining = r.changes.length - done - errs; break; }
    try { await setMailchimpTags(row.email, row.add, row.remove); done++; }
    catch (e) { errs++; }
  }
  return { done, errs, remaining, total: r.changes.length };
}

function mailchimpPage(r, msg, err) {
  const dash = "\u2014";
  const pill = (t, colour) => `<span style="display:inline-block;background:${colour};border-radius:20px;padding:2px 9px;font-size:.74rem;margin:1px 2px 1px 0;white-space:nowrap">${esc(t)}</span>`;
  const kindLabel = { recurring: "Active recurring", ondemand: "On demand", former: "Cancelled" };

  const rows = r.changes.map((x) => `<tr>
    <td data-label="Customer"><b>${esc(x.name)}</b><div class="muted" style="font-size:.8rem">${esc(x.email)}</div></td>
    <td data-label="In Stripe">${esc(kindLabel[x.kind] || x.kind)}</td>
    <td data-label="Tags now"><span class="muted" style="font-size:.8rem">${esc(x.current)}</span></td>
    <td data-label="Change">${x.add.map((t) => pill("+ " + t, "#e7f7ed")).join("")}${x.remove.map((t) => pill("\u2212 " + t, "#fdecea")).join("")}</td>
    <td data-label="Apply"><form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Update this one person\\'s tags in Mailchimp? Tags only \u2014 nobody is unsubscribed or deleted.')">
      <input type="hidden" name="action" value="mc_one">
      <input type="hidden" name="email" value="${esc(x.email)}">
      <button class="btn" type="submit" style="cursor:pointer;padding:6px 13px;font-size:.78rem">Apply</button>
    </form></td>
  </tr>`).join("");

  const missing = r.notInMailchimp.map((x) => `<tr>
    <td data-label="Customer"><b>${esc(x.name)}</b><div class="muted" style="font-size:.8rem">${esc(x.email)}</div></td>
    <td data-label="In Stripe">${esc(kindLabel[x.kind] || x.kind)}</td></tr>`).join("");

  const unsub = r.skippedUnsub.map((x) => `<tr>
    <td data-label="Email">${esc(x.email)}</td><td data-label="Status">${esc(x.status)}</td></tr>`).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Mailchimp sync</title><style>${PAGE_CSS}</style></head><body>
${navBar("mailchimp")}
<div class="wrap">
  <h1>Mailchimp sync</h1>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}

  <p class="sub">Compares your Mailchimp audience against Stripe and fixes the tags, so each pricing email reaches the right people.</p>

  <div class="daycard" style="background:#f7faff">
    <div class="daycard__h"><h2>How the segments work</h2></div>
    <p style="margin:0 0 8px"><b>Tag <code>Customer</code></b> = has a live recurring subscription right now. Segment the <b>current-customer</b> email on this tag.</p>
    <p style="margin:0 0 8px"><b>Everyone without <code>Customer</code></b> = prospects, on-demand buyers and people who cancelled. Segment the <b>prospective-customer</b> email on "does not have" this tag.</p>
    <p class="muted" style="margin:0;font-size:.85rem">Someone who cancels loses <code>Customer</code> and gains <code>Former Customer</code>, which is what moves them back into the prospect email automatically.</p>
  </div>

  <p class="muted" style="font-size:.84rem;margin:0 0 14px">
    <b>What this can and cannot do.</b> It only adds and removes these tags: ${MANAGED_TAGS.map((t) => "<code>" + t + "</code>").join(", ")}.
    Tags you created yourself are never touched. It cannot unsubscribe, archive or delete anyone, and it never changes anyone's subscription status.
    People who already unsubscribed are skipped entirely.
  </p>

  <div class="toolbar" style="gap:8px;flex-wrap:wrap">
    <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Update tags for all ${r.changes.length} people shown? Tags only \u2014 nobody is unsubscribed or deleted.')">
      <input type="hidden" name="action" value="mc_apply">
      <button class="btn" type="submit" style="cursor:pointer"${r.changes.length ? "" : " disabled"}>Apply all (${r.changes.length})</button>
    </form>
    <a class="btn--ghost" href="/api/admin?mailchimp=1">Refresh</a>
  </div>

  <div class="daycard">
    <div class="daycard__h"><h2>Tags to fix</h2><span class="pill">${r.changes.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">${r.already} already correct, out of ${r.totalMembers} people in the audience.</p>
    ${r.changes.length
      ? `<table><thead><tr><th>Customer</th><th>In Stripe</th><th>Tags now</th><th>Change</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">Every tag already matches Stripe. Your segments are correct.</div>`}
  </div>

  <div class="daycard">
    <div class="daycard__h"><h2>In Stripe but not in Mailchimp</h2><span class="pill">${r.notInMailchimp.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">These people will not receive either email. They are not added automatically \u2014 adding someone who never opted in is your call.</p>
    ${r.notInMailchimp.length ? `<table><thead><tr><th>Customer</th><th>In Stripe</th></tr></thead><tbody>${missing}</tbody></table>` : `<div class="empty">None.</div>`}
  </div>

  ${r.skippedUnsub.length ? `<div class="daycard">
    <div class="daycard__h"><h2>Skipped \u2014 not subscribed</h2><span class="pill">${r.skippedUnsub.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">Customers who unsubscribed or bounced. Left completely alone.</p>
    <table><thead><tr><th>Email</th><th>Status</th></tr></thead><tbody>${unsub}</tbody></table>
  </div>` : ""}
</div></body></html>`;
}

// ---- New pricing (October 2026) -------------------------------------------------
// Moves every recurring customer to the published price list. Each write is checked by
// Stripe before and after (see lib/billing.js); nothing is charged now and no renewal date
// moves. Standard cases can go in bulk; anything unusual needs a person to press the button.
// A customer carrying office notes announces itself wherever they appear, instead of being
// found only by someone who already suspected there was something to find. Every list that
// shows this already expands the customer, so it costs no extra Stripe call.
const noteFlag = (r) => !r || !r.count ? "" :
  `<a href="/api/admin?notes=1&email=${encodeURIComponent(r.email || "")}" title="${esc(r.latest || "")}"
     style="display:inline-block;margin-left:7px;padding:1px 8px;border-radius:999px;background:#fdeccd;color:#7a4d00;border:1px solid #efd09a;font-size:.72rem;font-weight:600;text-decoration:none;vertical-align:middle;white-space:nowrap"
     >${r.count > 1 ? r.count + " notes" : "note"}</a>`;

const money = (c) => c == null ? "\u2014" : (c < 0 ? "\u2212" : "") + "$" + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Stat-tile figure: compact above $10K ($35.9K), whole dollars below.
const moneyShort = (c) => { const d = Math.abs(c || 0) / 100; return (c < 0 ? "\u2212" : "") + "$" + (d >= 10000 ? (d / 1000).toFixed(1).replace(/\.0$/, "") + "K" : Math.round(d).toLocaleString("en-US")); };

async function livePricesCurrent() {
  try {
    const p = await readPrices();
    const want = { monthly_base: 45, bimonthly_base: 55, quarterly_base: 65, biannual_base: 119,
      monthly_additional: 15, bimonthly_additional: 15, quarterly_additional: 15, biannual_additional: 15,
      ondemand_base: 139, ondemand_additional: 30 };
    return Object.keys(want).every((k) => Number(p[k]) === want[k]);
  } catch (e) { return null; }
}

async function repriceAllReady() {
  const rows = (await repriceAudit()).filter((r) => r.status === "ready");
  // Trial customers are re-created at the new price on their trial-end date (see billing.js).
  const out = await pool(rows, 4, 40000, (r) => r.subStatus === "trialing" ? repriceTrialByRecreate(r.subId) : repriceOne(r.subId));
  let done = 0, noop = 0;
  const failed = [];
  out.results.forEach((x) => { if (!x) return; if (x.ok) (x.value.noop ? noop++ : done++); else failed.push(x.error); });
  return { total: rows.length, done, noop, failed, remaining: out.remaining };
}

function repriceCsv(rows) {
  const cell = (v) => { const t = String(v == null ? "" : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = ["Status,Name,Email,Plan,Bins,Current price,New price,Change,Next charge,Needs attention,Notes"];
  for (const r of rows) {
    const ch = r.current != null && r.target != null ? money(r.target - r.current) : "";
    lines.push([r.status, r.name, r.email, r.plan, r.bins, money(r.current), money(r.target), ch,
      bizDate(r.next, ""), r.reasons.join("; "), r.notes.join("; ")].map(cell).join(","));
  }
  return lines.join("\r\n");
}

function repricePage(rows, orphans, liveOk, msg, err) {
  const by = (st) => rows.filter((r) => r.status === st);
  const ready = by("ready"), review = by("review"), done = by("done"), skip = by("skip"), kept = by("kept");
  const sum = (list, f) => list.reduce((a, r) => a + (f(r) || 0), 0);
  const nowTotal = sum(ready, (r) => r.current), newTotal = sum(ready, (r) => r.target);
  const planLabel = (k) => (NEW_PRICING[k] && NEW_PRICING[k].label) || k || "\u2014";
  const who = (r) => `<b>${esc(r.name)}</b>${r.email ? `<div class="muted" style="font-size:.8rem">${esc(r.email)}</div>` : ""}`;
  const change = (r) => {
    if (r.current == null || r.target == null) return "\u2014";
    const d = r.target - r.current;
    const col = d > 0 ? "#b5402f" : d < 0 ? "#12683a" : "#5a6577";
    return `<span style="color:${col};font-weight:600">${d > 0 ? "+" : d < 0 ? "\u2212" : ""}${money(Math.abs(d)).replace("$", "$")}</span>`;
  };
  const btn = (action, r, label, extra, confirmText, ghost) => `<form method="POST" action="/api/admin" style="margin:0;display:inline-block"${confirmText ? ` onsubmit="return confirm('${confirmText}')"` : ""}>
      <input type="hidden" name="action" value="${action}"><input type="hidden" name="sub" value="${esc(r.subId)}">${extra || ""}
      <button class="${ghost ? "btn--ghost" : "btn"}" type="submit" style="cursor:pointer;padding:6px 12px;font-size:.78rem;border-radius:8px">${label}</button></form>`;
  const keepForm = (r) => `<form method="POST" action="/api/admin" style="margin:6px 0 0;display:inline-block"
      onsubmit="var n=prompt('Why does this customer keep their price? (saved in Stripe)');if(!n)return false;this.note.value=n;return true;">
      <input type="hidden" name="action" value="rp_keep"><input type="hidden" name="sub" value="${esc(r.subId)}"><input type="hidden" name="note" value="">
      <button class="btn--ghost" type="submit" style="min-height:32px;padding:5px 12px;font-size:.8rem">Keep current price</button></form>`;
  const applyAnywayForm = (r) => `<form method="POST" action="/api/admin" style="margin:6px 0 0;display:inline-block"
      onsubmit="if(!confirm('Apply the new price to this customer despite the warning? Nothing is charged now and the date does not move.'))return false;var n=prompt('Note about this arrangement, saved in Stripe (optional)');this.note.value=n||'';return true;">
      <input type="hidden" name="action" value="rp_one"><input type="hidden" name="sub" value="${esc(r.subId)}"><input type="hidden" name="allow_review" value="1"><input type="hidden" name="note" value="">
      <button class="btn" type="submit" style="min-height:32px;padding:5px 12px;font-size:.8rem">Apply anyway</button></form>`;
  const notes = (r) => r.notes.length ? `<div class="muted" style="font-size:.76rem;margin-top:3px">${esc(r.notes.join(" \u00b7 "))}</div>` : "";

  const rowsReview = review.map((r) => `<tr>
    <td data-label="Customer">${who(r)}</td>
    <td data-label="Plan">${esc(planLabel(r.plan))}<div class="muted" style="font-size:.78rem">${r.bins} bins</div></td>
    <td data-label="Price">${money(r.current)} &rarr; <b>${money(r.target)}</b></td>
    <td data-label="Next charge">${esc(bizDate(r.next, "\u2014"))}</td>
    <td data-label="Why"><span style="color:#b5402f">${esc(r.reasons.join("; "))}</span>${notes(r)}</td>
    <td data-label="">${btn("rp_check", r, "Check with Stripe", "", "", true)}
      ${applyAnywayForm(r)} ${keepForm(r)}</td>
  </tr>`).join("");

  const rowsReady = ready.map((r) => `<tr>
    <td data-label="Customer">${who(r)}</td>
    <td data-label="Plan">${esc(planLabel(r.plan))}<div class="muted" style="font-size:.78rem">${r.bins} bins</div></td>
    <td data-label="Price">${money(r.current)} &rarr; <b>${money(r.target)}</b></td>
    <td data-label="Change">${change(r)}</td>
    <td data-label="Next charge">${esc(bizDate(r.next, "\u2014"))}${notes(r)}</td>
    <td data-label="">${btn("rp_check", r, "Check", "", "", true)} ${btn("rp_one", r, "Apply", "", "")} ${keepForm(r)}</td>
  </tr>`).join("");

  const rowsDone = done.map((r) => `<tr>
    <td data-label="Customer">${who(r)}</td>
    <td data-label="Plan">${esc(planLabel(r.plan))}<div class="muted" style="font-size:.78rem">${r.bins} bins</div></td>
    <td data-label="Price"><b>${money(r.target)}</b></td>
    <td data-label="Next charge">${esc(bizDate(r.next, "\u2014"))}</td>
    <td data-label="">${r.repriced ? btn("rp_undo", r, "Undo", "", "Put this customer back on their previous price?", true) : '<span class="muted" style="font-size:.78rem">already on new price</span>'}</td>
  </tr>`).join("");

  const rowsKept = kept.map((r) => `<tr>
    <td data-label="Customer">${who(r)}</td>
    <td data-label="Plan">${esc(planLabel(r.plan))}${r.bins ? `<div class="muted" style="font-size:.78rem">${r.bins} bins</div>` : ""}</td>
    <td data-label="Keeps"><b>${money(r.current)}</b></td>
    <td data-label="Arrangement">${esc(r.special || "no note")}</td>
    <td data-label="">${btn("rp_unkeep", r, "Remove", "", "Remove this special arrangement? Their price does not change now; they would then show up for the new pricing.", true)}</td>
  </tr>`).join("");
  const rowsSkip = skip.map((r) => `<tr><td data-label="Customer">${who(r)}</td>
    <td data-label="Why"><span class="muted">${esc(r.reasons.join("; "))}</span></td></tr>`).join("");

  const priceTable = Object.entries(NEW_PRICING).map(([k, v]) =>
    `<tr><td>${esc(v.label)}</td><td><b>${money(v.base)}</b></td><td class="muted">first ${INCLUDED_BINS} bins, then ${money(v.extra)} each</td></tr>`).join("");

  const orphanBox = orphans && orphans.length ? `<div class="err" style="margin-bottom:16px">
    <b>${orphans.length} customer${orphans.length === 1 ? " has" : "s have"} no subscription after a date change.</b>
    An earlier version of the date tool cancelled before recreating, and the recreate failed. They will not be charged on the 1st until their subscription is re-created in Stripe:
    <ul style="margin:8px 0 0 18px">${orphans.map((o) => `<li style="margin-bottom:6px">${esc(o.name)} ${o.email ? "(" + esc(o.email) + ")" : ""} — cancelled ${esc(bizDate(o.canceledAt, ""))}
      <form method="POST" action="/api/admin" style="display:inline;margin-left:8px" onsubmit="return confirm('Confirm this customer should have NO subscription? The warning will stop.')">
        <input type="hidden" name="action" value="rp_orphan_ok"><input type="hidden" name="customer" value="${esc(o.customerId)}">
        <button class="btn--ghost" type="submit" style="min-height:28px;padding:3px 10px;font-size:.78rem">Correct, no subscription</button></form></li>`).join("")}</ul>
    <div style="margin-top:8px;font-size:.86rem">If one should have a subscription, use <a href="/api/admin">Route → Schedule a plan</a> with their start date.</div></div>` : "";

  const liveBox = liveOk === false ? `<div class="warn">
    <b>The live website still shows the old prices.</b> New sign-ups are charged the old price until the new theme is published. After publishing, open this page again \u2014 anyone who signed up in between shows up here as Ready.</div>` : "";

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>New pricing</title><style>${PAGE_CSS}</style></head><body>
${navBar("reprice")}
<div class="wrap">
  <h1>New pricing</h1>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${orphanBox}${liveBox}
  <p class="sub">Moves each recurring customer to the new price list from their <b>next charge</b>. Nothing is charged now, no renewal date moves, and no customer is emailed. Stripe checks every change before and after it is made, and puts the old price back if the two ever disagree.</p>

  <div class="daycard">
    <div class="daycard__h"><h2>Price list being applied</h2><span class="pill">${esc(PRICING_VERSION)}</span></div>
    <table><tbody>${priceTable}</tbody></table>
  </div>

  <div class="toolbar" style="gap:8px;flex-wrap:wrap">
    <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Apply the new price to all ${ready.length} customers marked Ready? Nothing is charged now, dates do not move, and each one is verified by Stripe.')">
      <input type="hidden" name="action" value="rp_all">
      <button class="btn" type="submit" style="cursor:pointer"${ready.length ? "" : " disabled"}>Apply all ready (${ready.length})</button>
    </form>
    <a class="btn--ghost" href="/api/admin?reprice=csv">Download CSV</a>
    <a class="btn--ghost" href="/api/admin?reprice=1">Refresh</a>
  </div>
  <p class="muted" style="font-size:.84rem;margin:0 0 14px">
    <b>${ready.length}</b> ready · <b>${review.length}</b> need review · <b>${kept.length}</b> keep their own price · <b>${done.length}</b> already on new pricing · <b>${skip.length}</b> skipped.
    ${ready.length ? `Each Ready customer's next single charge adds up to ${money(nowTotal)} at their current prices and ${money(newTotal)} at the new prices (one billing cycle each, whatever their plan).` : ""}
    When you're done, <a href="/api/admin?charges=1">Charges &amp; forecast</a> shows what Stripe will actually charge each customer. Large lists run in batches of about a minute \u2014 if some are left, press Apply all again; finished customers are never changed twice.</p>

  ${review.length ? `<div class="daycard"><div class="daycard__h"><h2>Needs review</h2><span class="pill">${review.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">Not included in Apply all. Something about these doesn't add up \u2014 usually the bin count or plan. Fix the record, or apply one at a time once you're sure.</p>
    <table><thead><tr><th>Customer</th><th>Plan</th><th>Price</th><th>Next charge</th><th>Why</th><th></th></tr></thead><tbody>${rowsReview}</tbody></table></div>` : ""}

  <div class="daycard"><div class="daycard__h"><h2>Ready</h2><span class="pill">${ready.length}</span></div>
    ${ready.length ? `<table><thead><tr><th>Customer</th><th>Plan</th><th>Price</th><th>Change</th><th>Next charge</th><th></th></tr></thead><tbody>${rowsReady}</tbody></table>` : `<div class="empty">Nothing waiting.</div>`}</div>

  ${done.length ? `<div class="daycard"><div class="daycard__h"><h2>On the new pricing</h2><span class="pill">${done.length}</span></div>
    <table><thead><tr><th>Customer</th><th>Plan</th><th>Price</th><th>Next charge</th><th></th></tr></thead><tbody>${rowsDone}</tbody></table></div>` : ""}

  ${kept.length ? `<div class="daycard"><div class="daycard__h"><h2>Special arrangements — keep their own price</h2><span class="pill">${kept.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">Recorded on each Stripe subscription (metadata: special_price, special_note), so no price change, bin change or bulk tool will touch them.</p>
    <table><thead><tr><th>Customer</th><th>Plan</th><th>Keeps</th><th>Arrangement</th><th></th></tr></thead><tbody>${rowsKept}</tbody></table></div>` : ""}

  ${skip.length ? `<div class="daycard"><div class="daycard__h"><h2>Skipped</h2><span class="pill">${skip.length}</span></div>
    <p class="muted" style="font-size:.82rem;margin:0 0 10px">This tool can't price these safely. Most need a bin count first (Data audit \u2192 Workiz import).</p>
    <table><thead><tr><th>Customer</th><th>Why</th></tr></thead><tbody>${rowsSkip}</tbody></table></div>` : ""}
</div></body></html>`;
}

// ---- Charges & forecast ----------------------------------------------------------
// Every upcoming recurring charge, by customer, exactly as Stripe will charge it (its own
// invoice preview, so credits, leftover prorations and short periods all show up), plus a
// month-by-month revenue forecast from those same scheduled charges.
const PLAN_NAME = { monthly: "Monthly", bimonthly: "Every 2 Months", quarterly: "Quarterly", biannual: "Twice A Year" };

function ymKey(y, m) { return y + "-" + String(m).padStart(2, "0"); }
function monthLabel(y, m) { return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }); }

// Project each subscription's charges forward: the next charge at the amount Stripe will
// actually take, then every interval after at its regular amount (after lasting discounts).
function forecastMonths(rows, n) {
  const now = bizYMD(Math.floor(Date.now() / 1000));
  const buckets = [];
  for (let k = 0; k < n; k++) {
    const y = now.y + Math.floor((now.m - 1 + k) / 12), m = ((now.m - 1 + k) % 12) + 1;
    buckets.push({ key: ymKey(y, m), label: monthLabel(y, m), charges: 0, cents: 0, byPlan: {} });
  }
  for (const r of rows) {
    if (r.state === "paused" || !r.date || !r.months) continue;
    const d = bizYMD(r.date);
    let idx = (d.y - now.y) * 12 + (d.m - now.m), first = true;
    while (idx < n) {
      if (idx >= 0) {
        const amt = first ? (r.amountDue || 0) : (r.recurring || 0);
        const b = buckets[idx];
        b.charges++; b.cents += amt;
        const pl = PLAN_NAME[r.plan] || "Other";
        b.byPlan[pl] = (b.byPlan[pl] || 0) + amt;
      }
      first = false; idx += r.months;
    }
  }
  return buckets;
}

function chargesCsv(rows) {
  const cell = (v) => { const t = String(v == null ? "" : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = ["Charge date,Name,Email,Plan,Bins,Amount to be charged,Regular amount,Status,Notes"];
  for (const r of rows) lines.push([bizDate(r.date, ""), r.name, r.email, PLAN_NAME[r.plan] || r.plan, r.bins,
    money(r.amountDue), money(r.recurring), r.state, r.issues.map((i) => i.text).join("; ")].map(cell).join(","));
  return lines.join("\r\n");
}
function forecastCsv(buckets) {
  const plans = Object.values(PLAN_NAME).concat("Other");
  const lines = ["Month,Charges,Revenue," + plans.join(",")];
  for (const b of buckets) lines.push([b.label, b.charges, (b.cents / 100).toFixed(2)].concat(plans.map((p) => ((b.byPlan[p] || 0) / 100).toFixed(2))).join(","));
  return lines.join("\r\n");
}

// Column chart of the 12-month forecast: one series, so no legend (the heading names it);
// bars capped at 24px with a 4px rounded top and a square baseline; hairline grid; the peak
// month labelled; every month has a hover/focus tooltip; the same data is in a table below.
// ---- Failed payments ----------------------------------------------------------------
function failedPage(r, msg, err) {
  const { rows, stale, stuck, recovered, errors, notLoaded } = r;
  const other = r.other || [];
  const total = rows.reduce((a, x) => a + (x.amount || 0), 0);
  const stuckTotal = stuck.reduce((a, x) => a + (x.amount || 0), 0);
  const recTotal = recovered.reduce((a, x) => a + (x.amount || 0), 0);
  const who = (x) => `<b>${esc(x.name)}</b>${noteFlag(x)}${x.email ? `<div class="muted" style="font-size:.8rem">${esc(x.email)}</div>` : ""}`;
  const noteDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "";
  const noteBox = (x) => `${x.note ? `<div style="margin-top:6px;max-width:340px;font-size:.8rem;background:var(--surface-2);border:1px solid var(--line);border-radius:var(--r-sm);padding:5px 8px;overflow-wrap:anywhere"><b>Note${noteDay(x.noteAt) ? " (" + noteDay(x.noteAt) + ")" : ""}:</b> ${esc(x.note)}</div>` : ""}
    <details style="margin-top:4px"><summary style="cursor:pointer;font-size:.78rem;color:var(--brand)">${x.note ? "Edit note" : "Add a follow-up note"}</summary>
      <form method="POST" action="/api/admin" style="margin:6px 0 0;display:flex;gap:6px;flex-wrap:wrap"><input type="hidden" name="action" value="fp_note"><input type="hidden" name="invoice" value="${esc(x.invoiceId)}">
        <input name="note" maxlength="300" value="${esc(x.note || "")}" placeholder="e.g. Texted Oct 2, waiting for a new card" aria-label="Follow-up note" style="flex:1;min-width:150px;font:inherit;font-size:.8rem;padding:5px 8px;border:1px solid var(--line);border-radius:var(--r-sm)">
        <button class="btn" type="submit" style="min-height:30px;padding:4px 10px;font-size:.78rem">Save</button></form></details>`;
  const stripeLink = (x) => `<a href="https://dashboard.stripe.com/invoices/${esc(x.invoiceId)}" target="_blank" rel="noopener" style="font-size:.8rem">Open in Stripe</a>`;
  const payForm = (x, pm, label, confirmText) => `<form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('${esc(confirmText.replace(/'/g, ""))}')">
        <input type="hidden" name="action" value="fp_retry"><input type="hidden" name="invoice" value="${esc(x.invoiceId)}"><input type="hidden" name="pm" value="${esc(pm)}">
        <button class="btn" type="submit" style="min-height:32px;padding:5px 12px;font-size:.8rem">${label}</button></form>`;
  const action = (x) => {
    if (x.suggestedId) return `${payForm(x, x.suggestedId, `Charge ${money(x.amount)} now`, `Charge ${money(x.amount)} now to ${x.suggestedLabel}? If it goes through, this card is used for their future renewals too.`)}
      <div class="muted" style="font-size:.8rem;margin-top:4px">with ${esc(x.suggestedLabel)}${x.newCardWaiting ? ' <span class="badge badge--good" style="margin-left:4px">new card added</span>' : ""}</div>
      <div style="margin-top:6px">${stripeLink(x)}</div>`;
    if (x.chargingId) return `<div class="muted" style="font-size:.82rem;margin-bottom:6px">The only card on file is the one that was declined. Stripe tries it again automatically; if they say it's fine now, try it yourself:</div>
      ${payForm(x, x.chargingId, "Try this card again now", `Try ${money(x.amount)} again on ${x.chargingLabel}?`)}
      <div style="margin-top:6px">${stripeLink(x)}</div>`;
    return `<div class="muted" style="font-size:.84rem">No card on file. Ask them to add one on their account page, or by phone.</div><div style="margin-top:6px">${stripeLink(x)}</div>`;
  };
  const body = rows.map((x) => `<tr>
    <td data-label="Customer">${who(x)}${noteBox(x)}</td>
    <td data-label="Amount" class="num"><b>${money(x.amount)}</b><div class="muted" style="font-size:.78rem">billed ${esc(bizDate(x.created, ""))}</div><div class="muted" style="font-size:.78rem">${x.attempts} attempt${x.attempts === 1 ? "" : "s"}</div></td>
    <td data-label="Why it failed">${esc(x.reason || "Declined")}${x.failedCard ? `<div class="muted" style="font-size:.78rem">card \u2022\u2022\u2022\u2022 ${esc(x.failedCard)}</div>` : ""}</td>
    <td data-label="Next automatic retry">${x.nextRetry ? esc(bizDate(x.nextRetry, "")) : '<span style="color:var(--bad)">No more automatic retries</span>'}
      <div class="muted" style="font-size:.78rem">would charge ${esc(x.chargingLabel || "the card on the subscription")}</div></td>
    <td data-label="">${action(x)}</td>
  </tr>`).join("");
  const stuckBody = stuck.map((x) => `<tr>
    <td data-label="Customer">${who(x)}${noteBox(x)}</td>
    <td data-label="Amount" class="num"><b>${money(x.amount)}</b><div class="muted" style="font-size:.78rem">renewal of ${esc(bizDate(x.created, ""))}</div></td>
    <td data-label="Status">${x.finalizeError ? `<span style="color:var(--bad)">Stripe couldn't finalize it: ${esc(x.finalizeError)}</span>`
      : !x.autoAdvance ? "Stripe won't charge this on its own (automatic collection is off for it)."
      : x.finalizesAt ? `Stripe is holding it in draft; it says it will charge it automatically by ${esc(bizDate(x.finalizesAt, ""))}.`
      : "Stripe is holding it in draft."}<div class="muted" style="font-size:.78rem">${x.card ? "would charge " + esc(x.card) : "no card on the subscription"}</div></td>
    <td data-label=""><form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Charge ${money(x.amount)} now for this renewal? It goes to the card Stripe would use anyway.')">
        <input type="hidden" name="action" value="fp_draft"><input type="hidden" name="invoice" value="${esc(x.invoiceId)}"><input type="hidden" name="expect" value="${x.amount}">
        <button class="btn" type="submit" style="min-height:32px;padding:5px 12px;font-size:.8rem">Charge ${money(x.amount)} now</button></form>
      <div style="margin-top:6px">${stripeLink(x)}</div></td>
  </tr>`).join("");
  const staleBody = stale.map((x) => `<tr>
    <td data-label="Customer">${who(x)}${noteBox(x)}</td>
    <td data-label="Amount" class="num">${money(x.amount)}<div class="muted" style="font-size:.78rem">billed ${esc(bizDate(x.created, ""))}</div></td>
    <td data-label="Now">${x.currentSubStatus ? `Has a current subscription (${esc(x.currentSubStatus.replace("_", " "))}) \u2014 this old invoice is separate from it.` : "No current subscription."}</td>
    <td data-label="">${stripeLink(x)}</td>
  </tr>`).join("");
  const otherBody = other.map((x) => `<tr>
    <td data-label="Customer">${who(x)}${noteBox(x)}</td>
    <td data-label="Amount" class="num">${money(x.amount)}<div class="muted" style="font-size:.78rem">created ${esc(bizDate(x.created, ""))}</div></td>
    <td data-label="Status">${esc(x.how)}${x.dueDate ? `<div class="muted" style="font-size:.78rem">due ${esc(bizDate(x.dueDate, ""))}</div>` : ""}</td>
    <td data-label="">${stripeLink(x)}</td>
  </tr>`).join("");
  const recBody = recovered.map((x) => `<tr><td data-label="Customer"><b>${esc(x.name)}</b></td><td data-label="Amount" class="num">${money(x.amount)}</td>
    <td data-label="Paid">${esc(bizDate(x.paidAt, "\u2014"))}</td><td data-label="Attempts" class="num">${x.attempts}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Failed payments \u2014 Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("failed")}
<div class="wrap">
  <h1>Failed payments</h1>
  <p class="sub">Renewals that didn't go through. Stripe retries them automatically \u2014 but a retry charges the card saved on the <b>subscription</b>, not a new card the customer has since added. If they've added one, charge it here.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${notLoaded ? `<div class="err">${notLoaded} invoice(s) weren't loaded in time \u2014 refresh.</div>` : ""}
  ${errors.length ? `<div class="err">Couldn't read ${errors.length} invoice(s) from Stripe.</div>` : ""}
  <div class="kpis kpis--3">
    <div class="kpi${rows.length ? " kpi--alert" : ""}"><div class="kpi__label">Unpaid now</div><div class="kpi__value">${money(total)}</div><div class="kpi__sub">${rows.length} customer${rows.length === 1 ? "" : "s"}</div></div>
    <div class="kpi${stuck.length ? " kpi--alert" : ""}"><div class="kpi__label">Not charged yet</div><div class="kpi__value">${money(stuckTotal)}</div><div class="kpi__sub">${stuck.length} renewal${stuck.length === 1 ? "" : "s"} still in draft</div></div>
    <div class="kpi"><div class="kpi__label">Recovered, last 30 days</div><div class="kpi__value">${money(recTotal)}</div><div class="kpi__sub">${recovered.length} paid after a failed attempt</div></div>
  </div>
  <div class="daycard" id="failed"><div class="daycard__h"><h2>Needs attention</h2><span class="pill">${rows.length}</span></div>
    ${rows.length ? `<table><thead><tr><th>Customer</th><th>Amount</th><th>Why it failed</th><th>Next automatic retry</th><th></th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">No failed payments. Every renewal has gone through.</div>`}</div>
  ${stuck.length ? `<div class="daycard" id="stuck"><div class="daycard__h"><div><h2>Not charged yet</h2><div class="muted" style="font-size:.84rem;margin-top:2px">Stripe created these renewals but hasn't charged them. Normally that happens within the hour. Nothing has failed: the customer just hasn't been charged yet.</div></div><span class="pill">${stuck.length}</span></div>
    <table><thead><tr><th>Customer</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${stuckBody}</tbody></table></div>` : ""}
  ${stale.length ? `<div class="daycard" id="old"><div class="daycard__h"><div><h2>Old invoices from cancelled subscriptions</h2><div class="muted" style="font-size:.84rem;margin-top:2px">Unpaid invoices left over from a subscription that has since been cancelled. Stripe stopped retrying them when it was cancelled, so they will never be charged and aren't counted above. If the customer doesn't owe it, open it in Stripe and choose Void invoice.</div></div><span class="pill">${stale.length}</span></div>
    <table><thead><tr><th>Customer</th><th>Amount</th><th>Now</th><th></th></tr></thead><tbody>${staleBody}</tbody></table></div>` : ""}
  ${other.length ? `<div class="daycard" id="other"><div class="daycard__h"><div><h2>Other unpaid invoices</h2><div class="muted" style="font-size:.84rem;margin-top:2px">Open in Stripe but not a failed renewal: invoices emailed to the customer to pay, and one-off charges.</div></div><span class="pill">${other.length}</span></div>
    <table><thead><tr><th>Customer</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${otherBody}</tbody></table></div>` : ""}
  ${recovered.length ? `<div class="daycard"><div class="daycard__h"><h2>Recovered in the last 30 days</h2><span class="pill">${recovered.length}</span></div>
    <table><thead><tr><th>Customer</th><th>Amount</th><th>Paid</th><th>Attempts</th></tr></thead><tbody>${recBody}</tbody></table></div>` : ""}
</div></body></html>`;
}

function forecastChart(buckets) {
  const W = 760, H = 260, L = 64, R = 12, T = 24, B = 40;
  const pw = W - L - R, ph = H - T - B, n = buckets.length, band = pw / n, bw = Math.min(24, band * 0.6);
  const peak = Math.max(0, ...buckets.map((b) => b.cents));
  if (!peak) return '<div class="empty">No scheduled charges in the next 12 months.</div>';
  const raw = peak / 100 / 4, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((v) => v >= raw) * 100;
  const top = step * Math.ceil(peak / step);
  const y = (c) => T + ph - (c / top) * ph;
  const dollars = (c) => "$" + Math.round(c / 100).toLocaleString("en-US");
  let grid = "", cols = "", labels = "";
  for (let v = 0; v <= top + 1; v += step) {
    grid += `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#e5e9f0" stroke-width="1" shape-rendering="crispEdges"/>`
      + `<text x="${L - 10}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="fc-axis">${dollars(v)}</text>`;
  }
  const peakIdx = buckets.findIndex((b) => b.cents === peak);
  buckets.forEach((b, i) => {
    const cx = L + band * i + band / 2, x = cx - bw / 2, base = T + ph;
    let bar = "";
    if (b.cents > 0) {
      const yt = y(b.cents), r = Math.min(4, base - yt);
      bar = `<path class="fc-bar" d="M${x.toFixed(1)},${base} V${(yt + r).toFixed(1)} Q${x.toFixed(1)},${yt.toFixed(1)} ${(x + r).toFixed(1)},${yt.toFixed(1)} H${(x + bw - r).toFixed(1)} Q${(x + bw).toFixed(1)},${yt.toFixed(1)} ${(x + bw).toFixed(1)},${(yt + r).toFixed(1)} V${base} Z"/>`;
      if (i === peakIdx) labels += `<text x="${cx.toFixed(1)}" y="${(yt - 8).toFixed(1)}" text-anchor="middle" class="fc-val">${dollars(b.cents)}</text>`;
    }
    const plans = Object.entries(b.byPlan).filter(([, v]) => v).map(([k, v]) => `<div class="fc-tip__row"><span>${esc(k)}</span><b>${money(v)}</b></div>`).join("");
    const tip = `<div class="fc-tip__h">${esc(b.label)}</div><div class="fc-tip__big">${money(b.cents)}</div><div class="fc-tip__sub">${b.charges} charge${b.charges === 1 ? "" : "s"}</div>${plans}`;
    cols += `<g class="fc-col">${bar}<rect class="fc-hit" x="${(L + band * i).toFixed(1)}" y="${T}" width="${band.toFixed(1)}" height="${ph}" tabindex="0"
      aria-label="${esc(b.label)}: ${money(b.cents)} from ${b.charges} charges" data-tip="${esc(tip)}"/></g>`;
    const [mon, yr] = b.label.split(" ");
    labels += `<text x="${cx.toFixed(1)}" y="${H - 22}" text-anchor="middle" class="fc-axis">${esc(mon)}</text>`;
    if (i === 0 || mon === "Jan") labels += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" class="fc-axis fc-year">${esc(yr)}</text>`;
  });
  return `<div class="fc" id="fc">
  <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Scheduled recurring revenue by month for the next 12 months">${grid}${cols}${labels}</svg>
  <div class="fc-tip" role="status" aria-live="polite"></div>
</div>
<script>(function(){var w=document.getElementById("fc");if(!w)return;var tip=w.querySelector(".fc-tip");
function show(el){tip.innerHTML=el.getAttribute("data-tip");var r=w.getBoundingClientRect(),h=el.getBoundingClientRect(),bar=el.previousElementSibling;
var top=bar?bar.getBoundingClientRect().top:h.bottom-8;var x=h.left+h.width/2-r.left+w.scrollLeft;tip.style.left=Math.min(Math.max(x,96+w.scrollLeft),r.width-96+w.scrollLeft)+"px";tip.style.top=Math.max(4,top-r.top-tip.offsetHeight-10)+"px";tip.classList.add("on");}
function hide(){tip.classList.remove("on");}
w.querySelectorAll(".fc-hit").forEach(function(el){el.addEventListener("mouseenter",function(){show(el)});el.addEventListener("focus",function(){show(el)});el.addEventListener("mouseleave",hide);el.addEventListener("blur",hide);});})();</script>`;
}

// What each kind of problem means, in the owner's words, and whether we can fix it here.
const ISSUE_GROUPS = [
  { key: "duplicate", kinds: ["duplicate"], title: "Duplicate subscriptions \u2014 would be charged twice",
    why: "One customer has more than one active subscription, so each one would bill them. Cancel the one that shouldn't be there; it's done quietly, with no cancellation email, and the tool won't cancel a customer's last subscription." },
  { key: "credit", kinds: ["credit"], title: "Account credit comes off the charge",
    why: "A leftover credit brings the charge below the service price. This is what made Tara Selleck's $65 charge $62.96." },
  { key: "prorated", kinds: ["short-period"], title: "Prorated instead of a full service",
    why: "Stripe would charge (or credit) a partial period rather than a clean full service, usually left over from an old billing-date change." },
  { key: "leftover", kinds: ["pending-proration", "extra-proration"], title: "Leftover proration waiting on the charge",
    why: "A proration from an earlier change is sitting on the account and will be added to the next charge." },
  { key: "other", kinds: ["extra", "debit"], title: "Other adjustments",
    why: "A one-off item or a balance owed is on the next charge. These can be deliberate, so they are shown but not changed here." },
];

async function reminderPlan(day) {
  if (!validDay(day)) throw new Error("That isn't a valid charge date.");
  if (!mailchimpReady()) throw new Error("Mailchimp isn't configured \u2014 MAILCHIMP_API_KEY and MAILCHIMP_LIST_ID need to be set in Vercel.");
  const [audit, members] = await Promise.all([chargeAudit(), listMailchimpMembers()]);
  return planReminder(audit, members, day);
}

function reminderPage(p, msg, err) {
  const copy = reminderCopy(p.day), todo = p.ready.filter((r) => !r.loaded).length, loaded = p.ready.length - todo;
  const work = todo || p.stale.length, done = !work && p.ready.length > 0;
  const left = p.unreachable.length + p.held.length, sum = p.ready.reduce((a, r) => a + r.amount, 0);
  const previews = p.ready.map((r) => fillCopy(copy.body, r));
  const table = (list, last, cell) => `<table class="t-fixed t-list"><colgroup><col style="width:23%"><col style="width:29%"><col style="width:18%"><col style="width:7%"><col style="width:10%"><col></colgroup><thead><tr><th>Customer</th><th>Email</th><th>Plan</th><th class="r">Bins</th><th class="r">Amount</th><th>${last}</th></tr></thead><tbody>${list.map((r) => `<tr>
    <td data-label="Customer"><b>${esc(r.name)}</b></td>
    <td data-label="Email" class="muted">${esc(r.email || "\u2014")}</td>
    <td data-label="Plan">${esc(r.plan.replace(/ Plan$/, "") || "\u2014")}</td>
    <td data-label="Bins" class="num r">${r.bins || "\u2014"}</td>
    <td data-label="Amount" class="num r"><b>${money(r.amount)}</b></td>
    <td data-label="${last}">${cell(r)}${r.notes.map((n) => `<div class="t-note">${esc(n)}</div>`).join("")}</td></tr>`).join("")}</tbody></table>`;
  const card = (title, why, list, body) => list.length ? `<div class="daycard"><div class="daycard__h"><div><h2>${title}</h2><div class="muted" style="font-size:.84rem;margin-top:2px">${why}</div></div><span class="pill">${list.length}</span></div>${body}</div>` : "";
  const step = (n, title, status, body) => `<section class="daycard rm" aria-labelledby="rm${n}"><div class="daycard__h"><div class="rm__t"><span class="rm__n" aria-hidden="true">${n}</span><h2 id="rm${n}">${title}</h2></div>${status}</div><div class="rm__b">${body}</div></section>`;
  const copyBtn = (id, label, cls) => `<button type="button" class="${cls || "btn--ghost"}" data-copy="${id}">${label}</button>`;
  const line = (id, label, value) => `<div class="rm__line"><span class="rm__k">${label}</span><span class="rm__v" id="${id}">${esc(value)}</span>${copyBtn(id, `Copy ${label.toLowerCase()}`)}</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Payment reminder \u2014 Clean Bins 360</title><style>${PAGE_CSS}
  .rm__t{display:flex;align-items:center;gap:12px}
  .rm__n{display:inline-flex;align-items:center;justify-content:center;flex:none;width:26px;height:26px;border-radius:50%;background:var(--brand);color:#fff;font-size:.82rem;font-weight:700}
  #load{scroll-margin-top:20px}.rm__b{padding:18px}.rm__b > p{margin:0 0 14px;max-width:72ch}.rm__b > :last-child{margin-bottom:0}
  .rm__line{display:flex;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid var(--line-2)}
  .rm__k{flex:0 0 84px;color:var(--muted);font-size:.86rem}.rm__v{flex:1;min-width:0;font-weight:600;overflow-wrap:anywhere}
  .rm__line .btn--ghost{min-width:118px}
  .rm__bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:18px 0 10px}
  .rm__bar label{font-size:.86rem;color:var(--muted);display:flex;align-items:center;gap:10px;min-width:0}
  .rm select{font:inherit;font-size:.875rem;min-height:38px;padding:6px 10px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface);color:var(--ink);max-width:100%}
  .rm select:focus-visible,.rm summary:focus-visible,.rm textarea:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
  .rm__mail{border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface-2);padding:22px 24px;white-space:pre-line;font-size:.95rem;line-height:1.6;overflow-wrap:anywhere}
  .rm details{margin-top:14px}.rm summary{cursor:pointer;font-size:.86rem;font-weight:600;color:var(--brand);padding:4px 0}
  .rm textarea{display:block;width:100%;margin-top:8px;font:13px/1.55 Consolas,Menlo,monospace;color:var(--ink-2);padding:14px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface);resize:vertical}
  .rm ol{margin:0;padding-left:20px;max-width:72ch}.rm li{margin:0 0 8px}.rm li:last-child{margin:0}
  @media(max-width:680px){.rm__line{flex-wrap:wrap}.rm__k{flex-basis:100%}.rm__bar label{flex-wrap:wrap;width:100%}.rm select{width:100%}.rm__bar .btn,.rm__b form .btn{width:100%}.rm__mail{padding:16px}.rm .btn,.rm .btn--ghost,.rm select{min-height:44px}}
</style></head><body>
${navBar("charges")}
<div class="wrap">
  <p style="margin:0 0 10px;font-size:.88rem"><a href="/api/admin?charges=1">&larr; Charges &amp; forecast</a></p>
  <h1>Payment reminder for ${esc(longDate(p.day))}</h1>
  <p class="sub">Tell customers what they'll be charged before it happens. You send the email from Mailchimp; nothing is sent from this page.</p>
  <div aria-live="polite">${err ? `<div class="err">${esc(err)}</div>` : ""}${msg ? `<div class="ok">${esc(msg)}</div>` : ""}</div>
  ${p.incomplete ? `<div class="err">Stripe didn't return ${p.incomplete} subscription${p.incomplete === 1 ? "" : "s"}, so this list may be missing someone. Refresh before loading.</div>` : ""}
  <div class="kpis kpis--3">
    <div class="kpi"><div class="kpi__label">Will get the email</div><div class="kpi__value num">${p.ready.length}</div><div class="kpi__sub">of ${p.total} customers charged that day</div></div>
    <div class="kpi"><div class="kpi__label">Total they'll be charged</div><div class="kpi__value num">${money(sum)}</div><div class="kpi__sub">exactly what Stripe will take</div></div>
    <div class="kpi${left ? " kpi--alert" : ""}"><div class="kpi__label">Contact yourself</div><div class="kpi__value num">${left}</div><div class="kpi__sub">${left ? '<a href="#others">See who and why</a>' : "everyone can be emailed"}</div></div>
  </div>

  <div id="others">${card("Contact yourself", "They'll be charged that day, but Mailchimp can't email them. Nobody is added or resubscribed.", p.unreachable, table(p.unreachable, "Why", (r) => esc(r.why)))}
  ${card("Left out on purpose", "The email would be wrong for these customers. Sort them out first, or contact them yourself.", p.held, table(p.held, "Why", (r) => esc(r.why)))}</div>

  ${p.ready.length ? `<section class="daycard rm" aria-labelledby="rm1"><div class="daycard__h"><div class="rm__t"><span class="rm__n" aria-hidden="true">1</span><h2 id="rm1">Check who gets the email</h2><span class="pill">${p.ready.length}</span></div><a class="btn--ghost" href="#load">Skip to loading &darr;</a></div>${table(p.ready, "Mailchimp", (r) => r.loaded ? '<span class="badge badge--good">Loaded</span>' : '<span class="badge badge--warn">Not loaded</span>')}</section>` : ""}

  <div id="load"></div>
  ${step(2, "Load the amounts into Mailchimp", done ? '<span class="badge badge--good">Done</span>' : p.ready.length ? `<span class="badge badge--warn">${loaded} of ${p.ready.length} loaded</span>` : "", `
    <p>${done ? `All ${p.ready.length} customers have their plan and amount in Mailchimp. If anything changes in Stripe before you send, come back and load again.`
      : p.ready.length ? "Once the list above is right, this saves each customer's plan and amount in Mailchimp and tags them. No email is sent, and nobody is added or resubscribed."
      : "There's nobody to email for this date."}${p.stale.length ? ` ${p.stale.length} ${p.stale.length === 1 ? "person" : "people"} will be untagged because they shouldn't get this email any more.` : ""}</p>
    ${work ? `<form method="POST" action="/api/admin" onsubmit="if(!confirm('Load these plans and amounts into Mailchimp? No email is sent.'))return false;var b=this.querySelector('button');b.disabled=true;b.textContent='Loading, up to a minute\u2026'">
      <input type="hidden" name="action" value="ch_reminder"><input type="hidden" name="day" value="${esc(p.day)}">
      <button class="btn" type="submit"${p.incomplete ? " disabled" : ""}>${todo ? `Load ${todo} customer${todo === 1 ? "" : "s"} into Mailchimp` : "Update Mailchimp"}</button></form>` : ""}`)}

  ${p.ready.length ? step(3, "Create the email in Mailchimp", done ? "" : '<span class="muted" style="font-size:.84rem">After step 2</span>', `
    <p>Start a regular email campaign, choose the tag below as the audience, then paste in the subject and wording.</p>
    ${line("rm-tag", "Tag", p.tag)}${line("rm-subject", "Subject", copy.subject)}
    <div class="rm__bar"><label for="rm-who">Preview as <select id="rm-who">${p.ready.map((r, i) => `<option value="${i}">${esc(r.name)} \u2014 ${money(r.amount)}</option>`).join("")}</select></label>${copyBtn("rm-body", "Copy email wording", "btn")}</div>
    <div class="rm__mail" id="rm-mail" aria-live="polite">${esc(previews[0])}</div>
    <details><summary>Show the wording you'll paste</summary>
      <p class="muted" style="font-size:.86rem;margin:6px 0 0">Mailchimp replaces the <code>*|\u2026|*</code> codes with each customer's own details, so leave them as they are.</p>
      <textarea id="rm-body" readonly rows="21" aria-label="Email wording with Mailchimp codes">${esc(copy.body)}</textarea></details>`) : ""}

  ${p.ready.length ? step(4, "Test it, then send", "", `<ol>
    <li>In Mailchimp, preview the email as a real contact and check their amount against the list above.</li>
    <li>Send yourself a test. If your own address isn't tagged, the plan and amount can be blank in the test.</li>
    <li>Check that the campaign is going to ${p.ready.length} ${p.ready.length === 1 ? "person" : "people"}, then send it.</li></ol>`) : ""}

</div>
<script>(function(){var P=${JSON.stringify(previews).replace(/</g, "\\u003c")};
var who=document.getElementById("rm-who");if(who)who.addEventListener("change",function(){document.getElementById("rm-mail").textContent=P[who.value];});
document.querySelectorAll("[data-copy]").forEach(function(b){var label=b.textContent;b.addEventListener("click",function(){
var el=document.getElementById(b.getAttribute("data-copy")),t=el.value||el.textContent;
var say=function(m){b.textContent=m;setTimeout(function(){b.textContent=label},1800)};
if(!navigator.clipboard)return say("Couldn't copy");navigator.clipboard.writeText(t).then(function(){say("Copied")},function(){say("Couldn't copy")});});});})();</script>
</body></html>`;
}

function chargesPage(audit, msg, err) {
  const { rows, ending, failed, notLoaded } = audit;
  const nowTs = Math.floor(Date.now() / 1000);
  const live = rows.filter((r) => r.state !== "paused");
  const paused = rows.filter((r) => r.state === "paused");
  const sumDue = (list) => list.reduce((a, r) => a + (r.amountDue || 0), 0);
  const within = (days) => live.filter((r) => r.date && r.date - nowTs <= days * 86400);
  const buckets = forecastMonths(rows, 12);
  const yearTotal = buckets.reduce((a, b) => a + b.cents, 0);
  const real = (r) => r.issues.filter((i) => i.kind !== "price" && i.kind !== "paused");
  const needsFix = rows.filter((r) => real(r).length);
  const oldPrice = rows.filter((r) => r.issues.some((i) => i.kind === "price"));

  const who = (r) => `<b>${esc(r.name)}</b>${r.email ? `<div class="muted" style="font-size:.8rem">${esc(r.email)}</div>` : ""}`;
  const plan = (r) => `${esc(PLAN_NAME[r.plan] || r.plan || "\u2014")}${r.bins ? `<div class="muted" style="font-size:.8rem">${r.bins} bins</div>` : ""}`;
  const form = (action, fields, label, confirmText) => `<form method="POST" action="/api/admin" style="margin:6px 0 0"${confirmText ? ` onsubmit="return confirm('${confirmText}')"` : ""}>
    <input type="hidden" name="action" value="${action}">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`).join("")}
    <button class="btn" type="submit" style="min-height:32px;padding:5px 12px;font-size:.8rem">${label}</button></form>`;
  const fixFor = (r, i) => {
    if (i.kind === "credit") return form("ch_credit", { customer: r.customerId, balance: i.amount, sub: r.subId }, `Clear ${money(-i.amount)} credit`, "Remove this leftover credit so the next charge is the full service price?");
    if (i.kind === "pending-proration" || i.kind === "extra-proration") return form("ch_proration", { customer: r.customerId, item: i.invoiceItem, sub: r.subId }, "Remove proration", "Remove this leftover proration from the next charge?");
    if (i.kind === "duplicate") return form("ch_cancel_dup", { sub: r.subId }, "Cancel this one", "Cancel THIS subscription and keep the other one? It is done quietly (no email) and nothing is refunded automatically.");
    if (i.kind === "short-period") return form("ch_realign", { sub: r.subId }, `Full service on ${esc(bizDate(r.date, "that date"))}`, "Replace this with a full service charge on the same date? Nothing is charged now.");
    return `<div class="muted" style="font-size:.8rem;margin-top:4px">Shown only — change it in Stripe if it's wrong</div>`;
  };

  const fixSections = ISSUE_GROUPS.map((g) => {
    const list = needsFix.map((r) => ({ r, iss: real(r).filter((i) => g.kinds.includes(i.kind)) })).filter((x) => x.iss.length);
    if (!list.length) return "";
    const body = list.map(({ r, iss }) => `<tr>
      <td data-label="Customer">${who(r)}</td>
      <td data-label="Plan">${plan(r)}</td>
      <td data-label="Next charge" class="num">${esc(bizDate(r.date, "\u2014"))}<div><b>${money(r.amountDue)}</b>${r.recurring && r.recurring !== r.amountDue ? `<span class="muted" style="font-size:.8rem"> \u00b7 normally ${money(r.recurring)}</span>` : ""}</div></td>
      <td data-label="What's happening">${iss.map((i) => `<div style="margin-bottom:8px">${esc(i.text)}${fixFor(r, i)}</div>`).join("")}</td>
    </tr>`).join("");
    return `<div class="daycard">
      <div class="daycard__h"><div><h2>${esc(g.title)}</h2><div class="muted" style="font-size:.84rem;margin-top:2px">${esc(g.why)}</div></div><span class="pill">${list.length}</span></div>
      <table class="t-fixed"><colgroup><col style="width:24%"><col style="width:13%"><col style="width:21%"><col></colgroup><thead><tr><th>Customer</th><th>Plan</th><th>Next charge</th><th>What's happening</th></tr></thead><tbody>${body}</tbody></table>
    </div>`;
  }).join("");

  const status = (r) => r.state === "paused" ? '<span class="badge">Paused</span>'
    : real(r).length ? '<span class="badge badge--bad">Needs a fix</span>'
    : r.issues.some((i) => i.kind === "price") ? '<span class="badge badge--warn">Old price</span>'
    : r.repriceStatus === "kept" ? `<span class="badge" title="${esc(r.special || "")}">Special price</span>`
    : '<span class="badge badge--good">OK</span>';

  const groups = new Map();
  for (const r of live) { const k = bizDate(r.date, "No date"); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  let gi = 0;
  const groupHtml = [...groups.entries()].map(([day, list]) => {
    const body = list.map((r) => `<tr data-q="${esc((r.name + " " + r.email).toLowerCase())}">
      <td data-label="Customer"><b>${esc(r.name)}</b></td><td data-label="Email" class="muted">${esc(r.email || "\u2014")}</td>
      <td data-label="Plan">${esc(PLAN_NAME[r.plan] || r.plan || "\u2014")}</td><td data-label="Bins" class="num r">${r.bins || "\u2014"}</td>
      <td data-label="Amount" class="num r"><b>${money(r.amountDue)}</b>${r.discount ? `<div class="t-note">after ${money(r.discount)} discount</div>` : ""}</td>
      <td data-label="Status" class="r">${status(r)}</td></tr>`).join("");
    return `<details class="daycard cg" ${gi++ < 1 ? "open" : ""}>
      <summary class="cg__h"><span class="cg__day">${esc(day)}</span><span class="cg__meta num">${list.length} charge${list.length === 1 ? "" : "s"}<b>${money(sumDue(list))}</b></span></summary>
      ${list[0].date ? `<div class="cg__bar"><span class="muted">Let these customers know what they'll be charged.</span><a class="btn--ghost" href="/api/admin?reminder=${chargeDay(list[0].date)}">Prepare reminder email</a></div>` : ""}
      <table class="t-fixed t-list"><colgroup><col style="width:24%"><col style="width:29%"><col style="width:16%"><col style="width:7%"><col style="width:11%"><col></colgroup><thead><tr><th>Customer</th><th>Email</th><th>Plan</th><th class="r">Bins</th><th class="r">Amount</th><th class="r">Status</th></tr></thead><tbody>${body}</tbody></table>
    </details>`;
  }).join("");

  const forecastTable = buckets.map((b) => `<tr><td data-label="Month">${esc(b.label)}</td><td data-label="Charges" class="num">${b.charges}</td>
    <td data-label="Revenue" class="num" style="text-align:right"><b>${money(b.cents)}</b></td>
    <td data-label="By plan" class="muted" style="font-size:.84rem">${Object.entries(b.byPlan).filter(([, v]) => v).map(([k, v]) => esc(k) + " " + money(v)).join(" \u00b7 ") || "\u2014"}</td></tr>`).join("");

  const d30 = within(30), d90 = within(90);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Charges &amp; forecast \u2014 Clean Bins 360</title><style>${PAGE_CSS}
  .head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:22px}.head .sub{margin:0}
  .fc{position:relative;padding:18px 18px 8px}.fc svg{width:100%;height:auto;display:block;overflow:visible}
  .fc-bar{fill:var(--brand);transition:fill .12s}.fc-col:hover .fc-bar,.fc-col:focus-within .fc-bar{fill:var(--brand-600)}
  .fc-hit{fill:transparent;cursor:default;outline:none}
  .fc-axis{font-size:11px;fill:var(--muted);font-variant-numeric:tabular-nums}.fc-year{font-size:10px;fill:var(--faint)}
  .fc-val{font-size:11.5px;font-weight:600;fill:var(--ink-2);font-variant-numeric:tabular-nums}
  .fc-tip{position:absolute;transform:translateX(-50%);min-width:170px;background:var(--ink);color:#fff;border-radius:10px;padding:10px 12px;
    font-size:.8rem;pointer-events:none;opacity:0;transition:opacity .12s;box-shadow:0 8px 24px rgba(15,23,42,.18);z-index:5}
  .fc-tip.on{opacity:1}.fc-tip__h{color:#cbd5e1;font-size:.74rem}.fc-tip__big{font-size:1.1rem;font-weight:700;font-variant-numeric:tabular-nums}
  .fc-tip__sub{color:#cbd5e1;margin-bottom:6px}.fc-tip__row{display:flex;justify-content:space-between;gap:14px;border-top:1px solid rgba(255,255,255,.12);padding-top:4px;margin-top:4px}
  .fc-tip__row b{font-variant-numeric:tabular-nums}
  .tview{border-top:1px solid var(--line)}.tview summary{cursor:pointer;padding:12px 18px;font-size:.86rem;font-weight:600;color:var(--brand)}
  .cg{margin-bottom:10px}.cg__h{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 18px}
  .cg__h::-webkit-details-marker{display:none}.cg__h::before{content:"";width:8px;height:8px;border-right:2px solid var(--faint);border-bottom:2px solid var(--faint);transform:rotate(-45deg);margin-right:4px;transition:transform .15s}
  .cg[open] > .cg__h::before{transform:rotate(45deg)}.cg[open] > .cg__h{border-bottom:1px solid var(--line)}
  .cg__bar{display:flex;align-items:center;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;padding:12px 18px;border-bottom:1px solid var(--line);font-size:.86rem}
  .cg__day{font-weight:650;flex:1}.cg__meta{display:flex;gap:14px;align-items:baseline;color:var(--muted);font-size:.88rem}.cg__meta b{color:var(--ink);font-size:.98rem}
  .search{min-height:38px;padding:8px 12px 8px 34px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;font-size:.9rem;min-width:260px;background:var(--surface) no-repeat 11px center/15px url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2'><circle cx='11' cy='11' r='7'/><path d='M20 20l-3.5-3.5'/></svg>")}
  @media(max-width:680px){.search{min-width:0;width:100%}.cg__meta{gap:8px}.fc{overflow-x:auto}.fc svg{min-width:640px}.head .toolbar{width:100%}}
</style></head><body>
${navBar("charges")}
<div class="wrap">
  <div class="head">
    <div><h1>Charges &amp; forecast</h1>
      <p class="sub">Every amount comes from Stripe's own preview, so it's exactly what each card will be charged \u2014 credits, prorations and all.</p></div>
    <div class="toolbar" style="margin:0">
      <a class="btn--ghost" href="/api/admin?charges=csv">Charges CSV</a>
      <a class="btn--ghost" href="/api/admin?charges=forecast-csv">Forecast CSV</a>
      <a class="btn--ghost" href="/api/admin?charges=1">Refresh</a>
    </div>
  </div>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${notLoaded ? `<div class="err">${notLoaded} subscription${notLoaded === 1 ? " wasn't" : "s weren't"} loaded in time \u2014 refresh to see everything.</div>` : ""}
  ${failed.length ? `<div class="err">Couldn't load Stripe's preview for ${failed.map((f) => `${esc(f.name)} (${esc(String(f.error || "").slice(0, 160))})`).join(", ")}. This is a loading problem, not a failed payment \u2014 refresh.</div>` : ""}

  <div class="kpis">
    <div class="kpi kpi--hero"><div class="kpi__label">Next 12 months</div>
      <div class="kpi__value" title="${money(yearTotal)}">${moneyShort(yearTotal)}</div>
      <div class="kpi__sub">${money(yearTotal)} scheduled recurring revenue \u00b7 ${live.length} active subscriptions</div></div>
    <div class="kpi"><div class="kpi__label">Next 30 days</div><div class="kpi__value" title="${money(sumDue(d30))}">${moneyShort(sumDue(d30))}</div>
      <div class="kpi__sub">${d30.length} charges \u00b7 ${moneyShort(sumDue(d90))} in 90 days</div></div>
    <div class="kpi${needsFix.length ? " kpi--alert" : ""}"><div class="kpi__label">Needs a fix</div><div class="kpi__value">${needsFix.length}</div>
      <div class="kpi__sub">${oldPrice.length} still on the old price</div></div>
  </div>

  ${oldPrice.length ? `<div class="warn" style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap">
    <span><b>${oldPrice.length} customer${oldPrice.length === 1 ? " is" : "s are"} still on the old price.</b> Their next charge uses the old amount until they're moved.</span>
    <a class="btn" href="/api/admin?reprice=1">Open New pricing</a></div>` : ""}

  <div class="section-title"><h2>Needs a fix</h2><span class="muted" style="font-size:.86rem">${needsFix.length ? "Each fix is checked by Stripe and charges nothing now" : ""}</span></div>
  ${fixSections || '<div class="daycard"><div class="empty">Every upcoming charge is a clean, full-price service.</div></div>'}

  <div class="section-title"><h2>Revenue forecast</h2><span class="muted" style="font-size:.86rem">Next 12 months</span></div>
  <div class="daycard">
    ${forecastChart(buckets)}
    <p class="muted" style="font-size:.8rem;margin:4px 0 14px">The next charge is what Stripe will actually take; later ones are each plan's regular amount. Excludes paused and cancelling subscriptions, On Demand jobs and future sign-ups.</p>
    <details class="tview"><summary>Show as a table</summary>
      <table><thead><tr><th>Month</th><th>Charges</th><th style="text-align:right">Revenue</th><th>By plan</th></tr></thead><tbody>${forecastTable}</tbody></table></details>
  </div>

  <div class="section-title"><h2>Upcoming charges</h2><input class="search" id="q" type="search" placeholder="Search name or email" aria-label="Search upcoming charges"></div>
  <div id="groups">${groupHtml || '<div class="daycard"><div class="empty">No upcoming charges.</div></div>'}</div>
  <div id="noresults" class="daycard" hidden><div class="empty">No customer matches that search.</div></div>

  ${paused.length ? `<div class="daycard"><div class="daycard__h"><h2>Paused</h2><span class="pill">${paused.length}</span></div>
    <p class="muted" style="font-size:.86rem;margin:0 0 4px">Not charged while paused:</p>
    <ul style="margin:0;padding:0;list-style:none;font-size:.86rem">${paused.map((r) => `<li style="padding:3px 0">${esc(r.name)} — ${r.pausedUntil
      ? `<span style="white-space:nowrap">resumes by itself on <b>${esc(bizDate(r.pausedUntil, ""))}</b></span>`
      : `<span style="color:var(--bad)">no resume date</span> <span class="muted">— stays paused until someone clicks Resume</span>`}</li>`).join("")}</ul></div>` : ""}
  ${ending.length ? `<div class="daycard"><div class="daycard__h"><h2>Ending</h2><span class="pill">${ending.length}</span></div>
    <p class="muted" style="font-size:.86rem">Set to cancel, no further charges: ${ending.map((r) => esc(r.name)).join(", ")}</p></div>` : ""}
</div>
<script>(function(){var q=document.getElementById("q");if(!q)return;var gs=document.querySelectorAll("#groups .cg"),none=document.getElementById("noresults");
q.addEventListener("input",function(){var v=q.value.trim().toLowerCase(),any=false;gs.forEach(function(g){var n=0;g.querySelectorAll("tbody tr").forEach(function(tr){var m=!v||tr.getAttribute("data-q").indexOf(v)>-1;tr.style.display=m?"":"none";if(m)n++;});
g.style.display=n?"":"none";if(v&&n)g.open=true;if(n)any=true;});none.hidden=any;});})();</script>
</body></html>`;
}

// Sidebar, grouped by job. Collapses to a top bar with a menu toggle on small screens
// (a checkbox, so it works with no JavaScript).
// ---- Reconcile trash days from a Workiz export --------------------------------------------
// The route groups by the trash day saved on each Stripe customer. When Workiz routes are
// reorganised, that saved day goes stale. This reads the authoritative day from a pasted
// Workiz "Custom Jobs Report" and updates each customer to match. Trash day only: no billing,
// no emails. Safe to re-run any time.
function parseCsvRows(text) {
  const rows = []; let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c === "\r") { /* ignore */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
// email (lowercased) -> trash day from that customer's most recent trash-bin-cleaning job
function workizTrashDays(text) {
  const rows = parseCsvRows(String(text || ""));
  if (rows.length < 2) throw new Error("That doesn't look like the report \u2014 paste the whole CSV, including the header row.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const iEmail = head.indexOf("email address"), iDay = head.indexOf("trash pick up day");
  const iDate = head.indexOf("job date"), iType = head.indexOf("job type"), iStatus = head.indexOf("status");
  if (iEmail < 0 || iDay < 0) throw new Error("Couldn't find the \u201cEmail Address\u201d and \u201cTrash Pick Up Day\u201d columns \u2014 paste the Workiz Custom Jobs Report unchanged.");
  const best = new Map();
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]; if (!row || row.length <= iEmail) continue;
    const email = (row[iEmail] || "").trim().toLowerCase();
    const day = (row[iDay] || "").trim();
    if (!email || !DAYS.includes(day)) continue;
    const type = iType >= 0 ? (row[iType] || "") : "";
    if (type && !/trash bin cleaning/i.test(type)) continue; // only recurring cleanings carry a route day
    const status = iStatus >= 0 ? (row[iStatus] || "").trim().toLowerCase() : "";
    if (status === "canceled" || status === "cancelled") continue;
    const t = iDate >= 0 ? Date.parse(row[iDate]) : NaN;
    const score = isNaN(t) ? 0 : t;
    const cur = best.get(email);
    if (!cur || score >= cur.t) best.set(email, { day, t: score });
  }
  const map = new Map();
  for (const [email, v] of best) map.set(email, v.day);
  return map;
}
async function fetchRouteCustomers() {
  const out = [], seen = new Set();
  const keep = { active: 1, trialing: 1, past_due: 1 };
  let after = "";
  for (let g = 0; g < 25; g++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const sub of data) {
      if (!keep[sub.status]) continue;
      const c = sub.customer && typeof sub.customer === "object" ? sub.customer : null;
      if (!c || seen.has(c.id)) continue;
      const email = (c.email || "").trim().toLowerCase();
      if (!email) continue;
      seen.add(c.id);
      out.push({ id: c.id, email, name: c.name || c.email, trashNow: ((c.metadata || {}).trash_day || "").trim() });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return out;
}
async function reconcileTrashDays(csvText) {
  const want = workizTrashDays(csvText);
  const custs = await fetchRouteCustomers();
  const changes = [], notInReport = [];
  let matched = 0;
  for (const c of custs) {
    const to = want.get(c.email);
    if (!to) { notInReport.push(c); continue; }
    if (c.trashNow === to) { matched++; continue; }
    changes.push({ id: c.id, email: c.email, name: c.name, from: c.trashNow || "", to });
  }
  changes.sort((a, b) => DAYS.indexOf(a.to) - DAYS.indexOf(b.to) || a.name.localeCompare(b.name));
  return { changes, matched, notInReport, reportCount: want.size, custCount: custs.length };
}
async function applyTrashDays(csvText) {
  const { changes } = await reconcileTrashDays(csvText);
  const out = await pool(changes, 6, 40000, async (ch) => {
    const c = await stripe("customers/" + ch.id); // re-check to avoid clobbering a concurrent edit
    if (((c.metadata || {}).trash_day || "").trim() === ch.to) return { noop: true };
    await stripe("customers/" + ch.id, "POST", { metadata: { trash_day: ch.to } });
    return { noop: false };
  });
  let done = 0, noop = 0; const failed = [];
  out.results.forEach((x, i) => { if (!x) return; if (x.ok) (x.value.noop ? noop++ : done++); else failed.push((changes[i] && changes[i].name) + ": " + x.error); });
  return { done, noop, failed, remaining: out.remaining, total: changes.length };
}

function trashdayPage(data, msg, err) {
  const pasteForm = (csv) => `<form method="POST" action="/api/admin">
    <input type="hidden" name="action" value="trash_preview">
    <label style="display:block;font-size:.82rem;color:#42506a;font-weight:600;margin-bottom:6px">Paste the Workiz Custom Jobs Report (CSV)</label>
    <textarea name="csv" rows="7" required placeholder="Job #,Client,Tags,Job Type,Job Date,...  \u2014 paste the whole file including the header row" style="width:100%;font:inherit;font-size:.82rem;padding:10px 12px;border:1px solid #dbe4f0;border-radius:9px">${esc(csv || "")}</textarea>
    <div style="margin-top:12px"><button class="btn" type="submit">Check trash days &rarr;</button></div>
  </form>
  <p class="muted" style="font-size:.8rem;margin-top:10px">In Workiz: Reports &rarr; Custom Jobs Report &rarr; Export to CSV, then open it and copy everything in. Only trash days change \u2014 no billing, no emails.</p>`;
  let bodyHtml;
  if (!data || !data.preview) {
    bodyHtml = `<div class="daycard" style="padding:18px">${pasteForm("")}</div>`;
  } else {
    const prev = data.preview;
    const rows = prev.changes.map((c) => `<tr>
      <td data-label="Customer"><b>${esc(c.name)}</b><div class="muted" style="font-size:.8rem">${esc(c.email)}</div></td>
      <td data-label="Now">${c.from ? esc(c.from) : "<span class='muted'>(none)</span>"}</td>
      <td data-label="Should be"><b style="color:var(--good)">${esc(c.to)}</b></td>
    </tr>`).join("");
    bodyHtml = `<div class="kpis" style="grid-template-columns:repeat(3,minmax(0,1fr))">
      <div class="kpi${prev.changes.length ? " kpi--alert" : ""}"><div class="kpi__label">Need fixing</div><div class="kpi__value">${prev.changes.length}</div></div>
      <div class="kpi"><div class="kpi__label">Already correct</div><div class="kpi__value">${prev.matched}</div></div>
      <div class="kpi"><div class="kpi__label">Not in the report</div><div class="kpi__value">${prev.notInReport.length}</div><div class="kpi__sub">left unchanged</div></div>
    </div>
    ${prev.changes.length ? `<div class="daycard"><div class="daycard__h"><h2>These trash days will be corrected</h2><span class="pill">${prev.changes.length}</span></div>
      <table><thead><tr><th>Customer</th><th>Now</th><th>Should be</th></tr></thead><tbody>${rows}</tbody></table>
      <form method="POST" action="/api/admin" style="margin-top:16px" onsubmit="return confirm('Update ${prev.changes.length} customer trash day(s) to match Workiz? Trash day only \u2014 no billing changes, no emails.')">
        <input type="hidden" name="action" value="trash_apply">
        <input type="hidden" name="csv" value="${esc(data.csv || "")}">
        <button class="btn" type="submit">Fix ${prev.changes.length} trash day${prev.changes.length === 1 ? "" : "s"}</button>
        <a class="btn--ghost" href="/api/admin?trashday=1" style="margin-left:8px">Start over</a>
      </form></div>`
      : `<div class="daycard"><div class="empty">Every customer's trash day already matches the report \u2014 nothing to fix.</div>
        <div style="padding:0 18px 18px"><a class="btn--ghost" href="/api/admin?trashday=1">Check another report</a></div></div>`}
    ${prev.notInReport.length ? `<details style="margin-top:14px"><summary style="cursor:pointer;color:var(--muted);font-size:.86rem">${prev.notInReport.length} active customer(s) weren't in the report (left unchanged)</summary>
      <div class="muted" style="font-size:.84rem;margin-top:8px">${prev.notInReport.map((c) => esc(c.name)).join(", ")}</div></details>` : ""}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Trash days \u2014 Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("trashday")}
<div class="wrap">
  <h1>Reconcile trash days</h1>
  <p class="sub">The route groups each customer by the trash day saved on their account. Paste the latest Workiz report and this updates everyone's day to match.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${bodyHtml}
  <p style="margin-top:18px"><a class="btn--ghost" href="/api/admin?audit=1">Back to Data audit</a></p>
</div></body></html>`;
}

// ---- Sign-ups report ----------------------------------------------------------------------
// Every customer the new website creates carries metadata.source = "cleanbins360-signup"; the
// client's older payment-link customers do not, so this isolates website sign-ups exactly.
// An abandoned cart gets the same marker (the lead is saved before payment is taken), so a
// sign-up only counts as a real CUSTOMER once it has a subscription or a successful charge.
const SIGNUP_SRC = "cleanbins360-signup";
// The website's sign-up flow was built on 2026-06-16 (first commit of the sign-up form and
// create-subscription), so the site could not have produced a customer before then. Anything
// earlier in Stripe belongs to the client's older payment-link / Workiz world, so the report
// floors at this date. Override with SITE_LAUNCH_DATE, or per-view with ?since=YYYY-MM-DD.
const SITE_LAUNCH = process.env.SITE_LAUNCH_DATE || "2026-06-16";
const dayStartTs = (ymd) => {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000) : 0;
};
const RECURRING_PLANS = { monthly: 1, bimonthly: 1, quarterly: 1, biannual: 1 };

async function signupsReport(sinceYmd) {
  const LIVE_S = { active: 1, trialing: 1, past_due: 1 };
  // A genuinely NEW website customer is identified by their FIRST CHARGE, which the sign-up
  // endpoint tags kind="first_service". A customer that staff migrated onto the site is tagged
  // "migration_first", and the client's older Workiz / payment-link customers have neither.
  // (metadata.source is NOT enough: the backfill tool stamps it on legacy customers too, which
  // would wrongly count them as new sign-ups.)
  const firstPaid = new Map(), migrated = new Map();
  let after = "";
  for (let g = 0; g < 60; g++) {
    const res = await stripe("payment_intents?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const pi of data) {
      if (pi.status !== "succeeded") continue;
      const md = pi.metadata || {};
      const kind = md.kind || "";
      if (kind !== "first_service" && kind !== "migration_first") continue;
      const cid = typeof pi.customer === "object" ? (pi.customer && pi.customer.id) : pi.customer;
      if (!cid) continue;
      const bucket = kind === "first_service" ? firstPaid : migrated;
      const cur = bucket.get(cid);
      if (!cur || pi.created < cur.at) bucket.set(cid, { at: pi.created, plan: md.plan || "", bins: md.bins || "" });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // customers (name / email / "how did you hear about us")
  const custById = new Map();
  after = "";
  for (let g = 0; g < 40; g++) {
    const res = await stripe("customers?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const c of data) custById.set(c.id, c);
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // subscriptions (any status, so cancelled customers still show)
  const subs = new Map();
  after = "";
  for (let g = 0; g < 40; g++) {
    const res = await stripe("subscriptions?status=all&limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const sub of data) {
      const cid = typeof sub.customer === "object" ? (sub.customer && sub.customer.id) : sub.customer;
      if (!cid) continue;
      if (!subs.has(cid)) subs.set(cid, []);
      subs.get(cid).push(sub);
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // revenue collected per customer (net of refunds)
  const paid = new Map();
  after = "";
  for (let g = 0; g < 60; g++) {
    const res = await stripe("charges?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const ch of data) {
      if (ch.status !== "succeeded" || !ch.paid) continue;
      const cid = typeof ch.customer === "object" ? (ch.customer && ch.customer.id) : ch.customer;
      if (!cid) continue;
      const cur = paid.get(cid) || { count: 0, total: 0 };
      cur.count++; cur.total += (ch.amount || 0) - (ch.amount_refunded || 0);
      paid.set(cid, cur);
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }

  const buildRow = (cid, info, converted) => {
    const c = custById.get(cid) || {};
    const m = c.metadata || {};
    const list = subs.get(cid) || [];
    const pay = paid.get(cid) || { count: 0, total: 0 };
    const plan = info.plan || m.plan || "";
    const hasSub = list.length > 0;
    const liveSub = list.some((x) => LIVE_S[x.status]);
    return {
      created: info.at || c.created || 0,
      name: c.name || "", email: c.email || "", phone: c.phone || "",
      plan, bins: info.bins || m.bins || "", heard: m.how_heard || "", zip: m.service_zip || "",
      coupon: m.coupon_code || "", referredBy: m.referred_by_code || "",
      converted,
      type: !converted ? "" : (hasSub || RECURRING_PLANS[plan]) ? "Recurring" : "One-time",
      status: !converted
        ? (m.signup_status === "complete" ? "Started, never paid" : "Abandoned cart")
        : liveSub ? "Active" : hasSub ? "Cancelled" : "One-time (completed)",
      payments: pay.count, revenue: pay.total,
    };
  };

  const since = dayStartTs(sinceYmd) || dayStartTs(SITE_LAUNCH);
  const all = [...firstPaid.entries()].map(([cid, info]) => buildRow(cid, info, true));
  const preLaunch = all.filter((r) => r.created < since);
  const won = all.filter((r) => r.created >= since);
  // Only people who actually started the website form count as abandoned — signup_status is set
  // by the sign-up form alone, so legacy customers can never fall into this bucket.
  const ABANDONED = { incomplete: 1, abandoned_emailed: 1, abandoned_emailed_2: 1, complete: 1 };
  const lost = [];
  for (const [cid, c] of custById) {
    if (firstPaid.has(cid) || migrated.has(cid)) continue;
    const st = (c.metadata || {}).signup_status || "";
    if (!ABANDONED[st]) continue;
    if ((c.created || 0) < since) continue;
    lost.push(buildRow(cid, { at: c.created }, false));
  }
  const rows = won.concat(lost).sort((a, b) => b.created - a.created);

  const bySource = new Map(), byMonth = new Map();
  for (const r of won) {
    const src = r.heard || "Not answered";
    const cur = bySource.get(src) || { total: 0, recurring: 0, onetime: 0, revenue: 0 };
    cur.total++; cur.revenue += r.revenue;
    if (r.type === "Recurring") cur.recurring++; else cur.onetime++;
    bySource.set(src, cur);
    const key = new Date(r.created * 1000).toLocaleDateString("en-CA", { timeZone: BIZ_TZ }).slice(0, 7);
    const mo = byMonth.get(key) || { total: 0, recurring: 0, onetime: 0, revenue: 0 };
    mo.total++; mo.revenue += r.revenue;
    if (r.type === "Recurring") mo.recurring++; else mo.onetime++;
    byMonth.set(key, mo);
  }
  const firstEver = won.length ? Math.min(...won.map((r) => r.created)) : 0;
  return {
    rows, won,
    bySource: [...bySource.entries()].sort((a, b) => b[1].total - a[1].total),
    byMonth: [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    totals: {
      signups: won.length,
      recurring: won.filter((r) => r.type === "Recurring").length,
      onetime: won.filter((r) => r.type === "One-time").length,
      active: won.filter((r) => r.status === "Active").length,
      cancelled: won.filter((r) => r.status === "Cancelled").length,
      abandoned: lost.length,
      migrated: migrated.size,
      preLaunch: preLaunch.length,
      revenue: won.reduce((a, r) => a + r.revenue, 0),
      since: firstEver,
      from: since,
      fromYmd: new Date(since * 1000).toISOString().slice(0, 10),
    },
  };
}

function signupsCsv(rows) {
  const cell = (v) => { const t = String(v == null ? "" : v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const lines = ["Signed up,Name,Email,Phone,Plan,Type,Bins,Heard about us,ZIP,Status,Counts as customer,Payments,Revenue collected,Coupon,Referred by"];
  for (const r of rows) {
    lines.push([
      r.created ? new Date(r.created * 1000).toLocaleDateString("en-CA", { timeZone: BIZ_TZ }) : "",
      r.name, r.email, r.phone, r.plan, r.type, r.bins, r.heard || "Not answered", r.zip,
      r.status, r.converted ? "Yes" : "No", r.payments, (r.revenue / 100).toFixed(2), r.coupon, r.referredBy,
    ].map(cell).join(","));
  }
  return lines.join("\r\n");
}

function signupsPage(r) {
  const t = r.totals;
  const monthLabel = (k) => { const [y, m] = k.split("-"); return new Date(Date.UTC(+y, +m - 1, 15)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }); };
  const srcRows = r.bySource.map(([src, v]) => `<tr>
    <td data-label="Source"><b>${esc(src)}</b></td>
    <td data-label="Customers" class="num">${v.total}</td>
    <td data-label="Recurring" class="num">${v.recurring}</td>
    <td data-label="One-time" class="num">${v.onetime}</td>
    <td data-label="Share" class="num">${t.signups ? Math.round((v.total / t.signups) * 100) : 0}%</td>
    <td data-label="Revenue" class="num">${money(v.revenue)}</td>
  </tr>`).join("");
  const moRows = r.byMonth.map(([k, v]) => `<tr>
    <td data-label="Month"><b>${esc(monthLabel(k))}</b></td>
    <td data-label="New customers" class="num">${v.total}</td>
    <td data-label="Recurring" class="num">${v.recurring}</td>
    <td data-label="One-time" class="num">${v.onetime}</td>
    <td data-label="Revenue" class="num">${money(v.revenue)}</td>
  </tr>`).join("");
  const body = r.rows.map((x) => `<tr data-q="${esc(((x.name || "") + " " + (x.email || "") + " " + (x.heard || "")).toLowerCase())}">
    <td data-label="Signed up" style="white-space:nowrap">${esc(bizDate(x.created, "\u2014"))}</td>
    <td data-label="Customer"><b>${esc(x.name) || "\u2014"}</b>${x.email ? `<div class="muted" style="font-size:.8rem">${esc(x.email)}</div>` : ""}</td>
    <td data-label="Plan">${esc(x.plan) || "\u2014"}${x.bins ? `<div class="muted" style="font-size:.78rem">${esc(x.bins)} bins</div>` : ""}</td>
    <td data-label="Type">${x.type ? `<span class="badge ${x.type === "Recurring" ? "badge--good" : ""}">${esc(x.type)}</span>` : "<span class='muted'>\u2014</span>"}</td>
    <td data-label="Heard about us">${esc(x.heard) || "<span class='muted'>not answered</span>"}</td>
    <td data-label="Status">${x.converted ? esc(x.status) : `<span class="muted">${esc(x.status)}</span>`}</td>
    <td data-label="Collected" class="num">${x.revenue ? money(x.revenue) : "<span class='muted'>\u2014</span>"}</td>
  </tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Sign-ups \u2014 Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("signups")}
<div class="wrap">
  <h1>Sign-ups from the website</h1>
  <p class="sub"><b>New</b> customers who signed up and paid through the new website, counted from <b>${esc(bizDate(t.from, ""))}</b>${t.since ? ` (first one: ${esc(bizDate(t.since, ""))})` : ""}. Existing customers brought over from Workiz / old payment links are <b>not</b> counted \u2014 only genuinely new sign-ups.</p>
  <div class="toolbar" style="gap:8px;flex-wrap:wrap">
    <a class="btn" href="/api/admin?signups=csv&amp;since=${esc(t.fromYmd)}">Download CSV</a>
    <form method="GET" action="/api/admin" style="display:flex;gap:8px;align-items:center;margin:0">
      <input type="hidden" name="signups" value="1">
      <label style="font-size:.82rem;color:var(--muted);font-weight:600">Counting from
        <input name="since" type="date" value="${esc(t.fromYmd)}" style="margin-left:6px;padding:7px 10px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;font-size:.86rem"></label>
      <button class="btn--ghost" type="submit" style="padding:8px 14px;border-radius:var(--r-sm);cursor:pointer">Apply</button>
    </form>
  </div>
  <div class="kpis">
    <div class="kpi kpi--hero"><div class="kpi__label">New customers</div><div class="kpi__value">${t.signups}</div>
      <div class="kpi__sub">${t.active} still active \u00b7 ${t.cancelled} cancelled</div></div>
    <div class="kpi"><div class="kpi__label">Recurring</div><div class="kpi__value">${t.recurring}</div><div class="kpi__sub">on a repeating plan</div></div>
    <div class="kpi"><div class="kpi__label">One-time</div><div class="kpi__value">${t.onetime}</div><div class="kpi__sub">On Demand only</div></div>
  </div>
  <div class="kpis" style="grid-template-columns:repeat(3,minmax(0,1fr))">
    <div class="kpi"><div class="kpi__label">Collected from new sign-ups</div><div class="kpi__value">${money(t.revenue)}</div><div class="kpi__sub">net of refunds, all time</div></div>
    <div class="kpi"><div class="kpi__label">Started but never paid</div><div class="kpi__value">${t.abandoned}</div><div class="kpi__sub">abandoned carts \u2014 not counted above</div></div>
    <div class="kpi"><div class="kpi__label">Existing customers moved over</div><div class="kpi__value">${t.migrated}</div><div class="kpi__sub">migrated from Workiz \u2014 not new, excluded</div></div>
  </div>
  ${t.preLaunch ? `<div class="daycard" style="padding:14px 18px;margin-bottom:20px"><b>${t.preLaunch}</b> record${t.preLaunch === 1 ? " was" : "s were"} left out because ${t.preLaunch === 1 ? "it predates" : "they predate"} ${esc(bizDate(t.from, ""))} \u2014 the website's sign-up form didn't exist yet, so ${t.preLaunch === 1 ? "it isn't" : "they aren't"} a website sign-up. Change the date above if the launch date is different.</div>` : ""}

  <div class="section-title"><h2>Where customers came from</h2><span class="muted" style="font-size:.86rem">From the "How did you hear about us?" question at sign-up</span></div>
  <div class="daycard">${r.bySource.length
    ? `<table><thead><tr><th>Source</th><th>Customers</th><th>Recurring</th><th>One-time</th><th>Share</th><th>Revenue</th></tr></thead><tbody>${srcRows}</tbody></table>`
    : `<div class="empty">No sign-ups yet.</div>`}</div>

  <div class="section-title"><h2>By month</h2></div>
  <div class="daycard">${r.byMonth.length
    ? `<table><thead><tr><th>Month</th><th>New customers</th><th>Recurring</th><th>One-time</th><th>Revenue</th></tr></thead><tbody>${moRows}</tbody></table>`
    : `<div class="empty">No sign-ups yet.</div>`}</div>

  <div class="section-title"><h2>Every sign-up</h2><input class="search" id="q" type="search" placeholder="Search name, email or source" aria-label="Search sign-ups"></div>
  <div class="daycard"><table><thead><tr><th>Signed up</th><th>Customer</th><th>Plan</th><th>Type</th><th>Heard about us</th><th>Status</th><th>Collected</th></tr></thead><tbody id="rows">${body}</tbody></table></div>
</div>
<script>
  var q=document.getElementById('q');
  if(q)q.addEventListener('input',function(){var v=q.value.trim().toLowerCase();
    document.querySelectorAll('#rows tr').forEach(function(tr){tr.style.display=!v||(tr.dataset.q||'').indexOf(v)>-1?'':'none';});});
</script>
</body></html>`;
}

// ---- Referral codes ------------------------------------------------------------------
// Every customer needs their own code so a Mailchimp campaign can merge it in. Customers
// who signed up on the site get one automatically; this fills the gap for everyone older,
// then pushes the codes into the audience's REFCODE merge field.
//
// Deliberately split into two steps the owner runs separately, because one writes to
// Stripe and the other to a live marketing audience.
async function referralAudit() {
  const customers = [];
  let after = "";
  for (let g = 0; g < 40; g++) {
    const res = await stripe("customers?limit=100" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const c of data) {
      const live = (c.metadata || {});
      customers.push({
        id: c.id, name: c.name || "", email: (c.email || "").trim(),
        code: (live.referral_code || "").trim(),
        referred: parseInt(live.referral_count || "0", 10) || 0,
        balance: c.balance || 0,
      });
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  const withEmail = customers.filter((c) => c.email);
  const missing = withEmail.filter((c) => !c.code);
  const earned = customers.filter((c) => c.referred > 0)
    .sort((a, b) => b.referred - a.referred || (a.name || "").localeCompare(b.name || ""));
  return {
    customers, total: customers.length, withEmail: withEmail.length,
    haveCode: withEmail.length - missing.length, missing,
    earned,
    creditOutstanding: customers.reduce((a, c) => a + (c.balance < 0 ? -c.balance : 0), 0),
    mailchimpReady: mailchimpReady(), tag: REFCODE_TAG,
  };
}

// Give a code to every customer that hasn't got one. Metadata only — no billing touched.
async function referralBackfill() {
  const r = await referralAudit();
  const taken = new Set(r.customers.map((c) => c.code).filter(Boolean));
  const out = await pool(r.missing, 5, 40000, async (c) => {
    let code = genReferralCode(c.name);
    for (let i = 0; i < 6 && taken.has(code); i++) code = genReferralCode(c.name);
    if (taken.has(code)) return { skipped: true };
    taken.add(code);
    await stripe("customers/" + c.id, "POST", { metadata: { referral_code: code } });
    return { done: true };
  });
  let done = 0; const failed = [];
  out.results.forEach((x, i) => { if (!x) return; if (x.ok) { if (x.value.done) done++; } else failed.push((r.missing[i] || {}).name + ": " + x.error); });
  return { done, failed, remaining: out.remaining, considered: r.missing.length };
}

// Push the codes into Mailchimp. Only updates people already in the audience — adding
// someone to a marketing list is a consent decision, not a backfill.
async function referralPushMailchimp() {
  if (!mailchimpReady()) throw new Error("Mailchimp isn't configured (MAILCHIMP_API_KEY / MAILCHIMP_LIST_ID).");
  const field = await ensureMergeField(REFCODE_TAG, "Referral code");
  const r = await referralAudit();
  const targets = r.customers.filter((c) => c.email && c.code);
  const out = await pool(targets, 4, 45000, async (c) => setMemberMergeField(c.email, REFCODE_TAG, c.code));
  let pushed = 0, notInAudience = 0; const failed = [];
  out.results.forEach((x, i) => {
    if (!x) return;
    if (!x.ok) { failed.push((targets[i] || {}).email + ": " + x.error); return; }
    if (x.value && x.value.notInAudience) notInAudience++; else pushed++;
  });
  return { pushed, notInAudience, failed, remaining: out.remaining, considered: targets.length, createdField: !!field.created };
}

function referralsPage(r, msg, err) {
  const money2 = (c) => "$" + (Math.abs(c) / 100).toFixed(2);
  const earnedRows = r.earned.slice(0, 50).map((c) => `<tr>
    <td data-label="Customer"><b>${esc(c.name) || "\u2014"}</b>${c.email ? `<div class="muted" style="font-size:.8rem">${esc(c.email)}</div>` : ""}</td>
    <td data-label="Code">${c.code ? `<span class="code">${esc(c.code)}</span>` : "<span class='muted'>none</span>"}</td>
    <td data-label="Referrals" class="num">${c.referred}</td>
    <td data-label="Credit left" class="num">${c.balance < 0 ? money2(c.balance) : "<span class='muted'>\u2014</span>"}</td>
  </tr>`).join("");
  const missRows = r.missing.slice(0, 50).map((c) => `<tr>
    <td data-label="Customer"><b>${esc(c.name) || "\u2014"}</b></td>
    <td data-label="Email">${esc(c.email)}</td>
  </tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Referrals \u2014 Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("referrals")}
<div class="wrap">
  <h1>Referral codes</h1>
  <p class="sub">Every customer gets their own code. Someone who signs up with it earns the referring customer an account credit, applied to their next bill automatically \u2014 any leftover rolls over.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  <div class="kpis">
    <div class="kpi kpi--hero"><div class="kpi__label">Customers with a code</div><div class="kpi__value">${r.haveCode}</div>
      <div class="kpi__sub">of ${r.withEmail} with an email address</div></div>
    <div class="kpi${r.missing.length ? " kpi--alert" : ""}"><div class="kpi__label">Missing a code</div><div class="kpi__value">${r.missing.length}</div><div class="kpi__sub">need backfilling</div></div>
    <div class="kpi"><div class="kpi__label">Credit outstanding</div><div class="kpi__value">${money2(r.creditOutstanding)}</div><div class="kpi__sub">earned, not yet used</div></div>
  </div>

  <div class="daycard" style="padding:16px 18px;margin-bottom:20px">
    <div class="daycard__h"><h2>1. Give every customer a code</h2></div>
    <p class="muted" style="font-size:.85rem;margin:0 0 12px">Assigns a code to the <b>${r.missing.length}</b> customer(s) without one. Writes only the code \u2014 no billing, no emails.</p>
    <form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Give a referral code to ${r.missing.length} customer(s)? Nothing is charged and no email is sent.')">
      <input type="hidden" name="action" value="ref_backfill">
      <button class="btn" type="submit" ${r.missing.length ? "" : "disabled style=\"opacity:.5;cursor:default\""}>Backfill ${r.missing.length} code${r.missing.length === 1 ? "" : "s"}</button>
    </form>
  </div>

  <div class="daycard" style="padding:16px 18px;margin-bottom:20px">
    <div class="daycard__h"><h2>2. Send the codes to Mailchimp</h2></div>
    <p class="muted" style="font-size:.85rem;margin:0 0 12px">Creates the <b>${esc(r.tag)}</b> merge field if needed and fills it in for everyone already on the audience, so a campaign can use <code>*|${esc(r.tag)}|*</code>. It will <b>not</b> add anyone to the list.</p>
    ${r.mailchimpReady
      ? `<form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Write referral codes into Mailchimp for existing audience members? Nobody is added to the list.')">
      <input type="hidden" name="action" value="ref_push">
      <button class="btn" type="submit">Push codes to Mailchimp</button>
    </form>`
      : `<div class="err" style="margin:0">Mailchimp isn't configured, so this is unavailable.</div>`}
  </div>

  ${r.earned.length ? `<div class="section-title"><h2>Customers who have referred someone</h2></div>
  <div class="daycard"><table><thead><tr><th>Customer</th><th>Code</th><th>Referrals</th><th>Credit left</th></tr></thead><tbody>${earnedRows}</tbody></table></div>` : ""}

  ${r.missing.length ? `<div class="section-title"><h2>Missing a code</h2><span class="muted" style="font-size:.86rem">${r.missing.length > 50 ? "showing the first 50" : ""}</span></div>
  <div class="daycard"><table><thead><tr><th>Customer</th><th>Email</th></tr></thead><tbody>${missRows}</tbody></table></div>` : ""}
</div></body></html>`;
}

// ---- Conejo Deals promotion (agreed with the client 2026-10-22/23) ------------------------
// A third-party deals site sells a $49 On Demand clean (2 bins, $20 per extra) on THEIR site and
// keeps that money, so no payment ever reaches Stripe. Nothing downstream fires on its own: the
// Workiz Zap triggers on a payment tagged kind="first_service", and Mailchimp follows Stripe. So
// the buyer phones the owner to book, she enters them here, and this one form creates the Stripe
// record, the $50 credit, the referral code and the Mailchimp tags together.
//
// The Workiz job stays manual on purpose: she is agreeing a date live on the call, and our Workiz
// credential is read-only (lib/workiz-api.js has no create).
// ---- The campaigns this tool serves --------------------------------------------------
// Both have the same shape, which is why they share one screen: somebody paid a THIRD PARTY,
// and we deliver the service free. That is also why the Workiz job cannot arrive the way a
// normal sign-up's does -- the Workiz Zap fires on a Stripe payment, and there isn't one.
//
// They differ in one thing: what the buyer is still owed. A Conejo Deals buyer paid for credit
// to spend with us, so they get $50. A school auction winner has already been given the
// service itself as our donation, so crediting their account as well would be paying for the
// same donation twice.
const CAMPAIGNS = {
  "conejo-deals": {
    label: "Conejo Deals",
    creditCents: 5000,          // $50 — no expiry, any service, unspent balance rolls over
    boughtLabel: "Bought the deal",
    certLabel: "Certificate no.",
    certHint: "from Conejo Deals",
    blurb: "they have already paid Conejo Deals",
    targetSold: 20,             // her goal for the campaign
    targetConverted: 8,         // 8–10 of the 20 to take a plan or buy something else
  },
  "school-auction": {
    label: "School Auction",
    creditCents: 0,             // the donated cleanings ARE the gift; credit on top pays twice
    boughtLabel: "Won at auction",
    certLabel: "Package won",
    certHint: "e.g. 2 cleanings — Oak Park Elementary",
    blurb: "they won the package at a school auction and we donated the service",
    targetSold: 0, targetConverted: 0,
  },
};
const DEAL_SOURCE = "conejo-deals";                       // what an unspecified campaign means
const campaignId = (v) => (CAMPAIGNS[String(v || "").trim()] ? String(v).trim() : DEAL_SOURCE);
const campaignOf = (v) => CAMPAIGNS[campaignId(v)];
// Kept so every existing reference to the original campaign still reads correctly.
const DEAL_LABEL = CAMPAIGNS[DEAL_SOURCE].label;
const DEAL_CREDIT_CENTS = CAMPAIGNS[DEAL_SOURCE].creditCents;
const DEAL_TARGET_SOLD = CAMPAIGNS[DEAL_SOURCE].targetSold;
const DEAL_TARGET_CONVERTED = CAMPAIGNS[DEAL_SOURCE].targetConverted;
const EMPTIED_BY = ["Before 8am", "8am–11am", "11am–2pm", "2pm–5pm", "After 5pm"];

// Every customer record for an address, not just the first exact match. Stripe's ?email= filter
// is exact AND case-sensitive, which is how a customer who had signed up kept getting
// abandoned-cart emails. The same blind spot would hide the $50, so look wider before creating
// anything: a duplicate record is what breaks the credit, the route and the Mailchimp sync.
async function allCustomersByEmail(email) {
  const clean = String(email || "").trim();
  if (!clean) return [];
  let found = [];
  try {
    const q = encodeURIComponent("email:'" + clean.toLowerCase().replace(/'/g, "") + "'");
    found = (await stripe("customers/search?query=" + q + "&limit=20")).data || [];
  } catch (e) { /* fall through to the exact-match list */ }
  if (!found.length) {
    try { found = (await stripe("customers?email=" + encodeURIComponent(clean) + "&limit=20")).data || []; } catch (e) { /* ignore */ }
  }
  return found;
}

// Add one Conejo Deals buyer. Previews first (doIt=false), writes on confirm — the same
// two-step as the other owner tools, because the $50 is real money even though nothing is
// charged here. Giving the credit twice is guarded twice: once on the preview, once against a
// freshly re-read record immediately before the balance transaction.
async function dealCustomer(body, doIt) {
  const campaign = campaignId(body.campaign);
  const camp = CAMPAIGNS[campaign];
  const name = String(body.name || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim();
  const address = String(body.address || "").trim();
  const day = String(body.trash_day || "").trim();
  const bins = Math.max(1, Math.min(20, parseInt(body.bins, 10) || 0));
  const dateStr = String(body.deal_date || "").trim();
  const cert = String(body.certificate || "").trim();
  const emptied = String(body.emptied_by || "").trim();
  const gate = String(body.gate_code || "").trim();
  const notes = String(body.instructions || "").trim();

  if (!name) throw new Error("Enter the customer's name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error("Enter a valid email address — " + (camp.creditCents
      ? "the $" + (camp.creditCents / 100).toFixed(0) + " credit is tied to it, so it has to be right."
      : "it is how they are matched in Mailchimp and on the website, so it has to be right."));
  }
  if (!phone) throw new Error("Enter a phone number — it's needed to schedule the job in Workiz.");
  if (!address) throw new Error("Enter the service address.");
  if (!bins) throw new Error("Enter how many bins (1–20).");
  if (day && !DAYS.includes(day)) throw new Error("Pick a valid trash day.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error("Pick the date — " + camp.boughtLabel.toLowerCase() + ".");
  if (emptied && !EMPTIED_BY.includes(emptied)) throw new Error("Pick a valid “bins emptied by” time.");

  // One certificate, one redemption. The client's rule is that the deal is only honoured if it
  // was actually bought, and the certificate number is the proof - so the same number must not
  // quietly buy a second $50.
  if (cert) {
    const q = encodeURIComponent("metadata['deal_certificate']:'" + cert.replace(/'/g, "") + "'");
    let clash = [];
    try { clash = (await stripe("customers/search?query=" + q + "&limit=1")).data || []; } catch (e) { /* search is a bonus */ }
    if (clash.length && clash[0].email !== email) {
      throw new Error("Certificate " + cert + " is already recorded against " + (clash[0].name || clash[0].email || "another customer") + ". Nothing was changed.");
    }
  }

  // Reuse an existing record rather than making a second one for the same person. Prefer the one
  // carrying a live subscription: if they are already a paying customer, that is the account the
  // $50 belongs on.
  const existing = await allCustomersByEmail(email);
  let cust = existing[0] || null, live = null;
  for (const c of existing) {
    const subs = await stripe("subscriptions?customer=" + c.id + "&status=all&limit=10");
    const s = (subs.data || []).find((x) => ["active", "trialing", "past_due"].includes(x.status));
    if (s) { cust = c; live = s; break; }
  }
  const cm = (cust && cust.metadata) || {};
  if (cust && camp.creditCents > 0 && cm.deal_credit_given === "1") {
    throw new Error("This email already has the " + camp.label + " credit (added " + (cm.deal_date || "earlier") + "). Nothing was changed.");
  }
  // Nothing to double-credit on a free donation, so the guard is against a second Workiz job
  // and a second entry on the list for the same person and the same campaign.
  if (cust && camp.creditCents === 0 && cm.deal_source === campaign) {
    throw new Error(name + " is already recorded under " + camp.label + " (" + (cm.deal_date || "earlier")
      + "). Use Edit on their row to change the details — adding again would raise a second Workiz job.");
  }

  if (!doIt) {
    return { name, email, phone, address, day, bins, dateStr, cert, emptied, gate, notes,
      reuse: !!cust, reuseName: cust ? (cust.name || cust.email || cust.id) : "",
      hasLive: !!live, balance: cust ? (cust.balance || 0) : 0,
      campaign, campaignLabel: camp.label, certLabel: camp.certLabel,
      credit: (camp.creditCents / 100).toFixed(2), mcReady: mailchimpReady() };
  }

  // source marks them as ours so the website sign-up REUSES this record later instead of making
  // a second one — that is what lets the $50 be found at checkout. signup_status keeps the
  // abandoned-cart cron off them and makes the Mailchimp sync read them as an On Demand buyer,
  // which is the prospect segment she wants them in.
  const patch = {
    source: "cleanbins360-signup",
    deal_source: campaign,
    deal_date: dateStr,
    deal_bins: String(bins),
    deal_credit_cents: String(camp.creditCents),
    service_address: address,
  };
  if (day) patch.trash_day = day;
  if (cert) patch.deal_certificate = cert;
  if (emptied) patch.emptied_by = emptied;
  if (gate) patch.gate_code = gate;
  if (notes) patch.instructions = notes;
  // An existing RECURRING customer keeps their plan, bins and status untouched: overwriting them
  // would drop their Customer tag onto the prospect list and misreport their billing.
  if (!live) { patch.plan = "ondemand"; patch.bins = String(bins); patch.signup_status = "complete"; }

  if (!cust) {
    cust = await stripe("customers", "POST", { name, email, phone, metadata: patch });
  } else {
    // Only fill blanks — never overwrite a name or number she already has on file.
    const fields = { metadata: patch };
    if (!cust.name && name) fields.name = name;
    if (!cust.phone && phone) fields.phone = phone;
    await stripe("customers/" + cust.id, "POST", fields);
  }

  // They take part in the referral program like anyone else, so they need their own code.
  let code = (cust.metadata || {}).referral_code || "";
  if (!code) {
    try {
      code = genReferralCode(name);
      for (let i = 0; i < 6 && (await findReferrer(code)); i++) code = genReferralCode(name);
      await stripe("customers/" + cust.id, "POST", { metadata: { referral_code: code } });
    } catch (e) { code = ""; }   // a missing code is worth reporting, not worth failing over
  }

  // ---- The credit, where the campaign carries one. Re-read first so a double submit cannot
  //      credit twice. A donation campaign skips this entirely: there is nothing to credit.
  if (camp.creditCents > 0) {
    const fresh = await stripe("customers/" + cust.id);
    if ((fresh.metadata || {}).deal_credit_given === "1") {
      throw new Error("The " + camp.label + " credit was already on this account — it was not added again.");
    }
    const txn = await stripe("customers/" + cust.id + "/balance_transactions", "POST", {
      amount: -camp.creditCents, currency: "usd", description: camp.label + " promotion credit",
    });
    await stripe("customers/" + cust.id, "POST", { metadata: { deal_credit_given: "1", deal_credit_txn: txn.id } });
  }

  // ---- Mailchimp. Never fatal: the customer and their credit are already correct in Stripe. ----
  let mcNote = "";
  if (!mailchimpReady()) {
    mcNote = "Mailchimp isn't configured, so tag this one by hand.";
  } else {
    try {
      const parts = name.split(/\s+/);
      // A live recurring customer only gains the Conejo Deals tag — their Customer and plan tags
      // are left exactly as they are. ADDRESS is skipped on purpose: that merge field is a
      // structured object in this audience, and a plain string would be rejected.
      const tags = live ? [camp.label] : [camp.label, PLAN_TAG.ondemand];
      const mf = { FNAME: parts[0] || "", LNAME: parts.slice(1).join(" ") };
      if (phone) mf.PHONE = phone.replace(/\D/g, "").slice(-10);
      if (code) mf[REFCODE_TAG] = code;
      await subscribeToMailchimp(email, tags, mf);
      mcNote = "Added to Mailchimp, tagged “" + camp.label + "”.";
    } catch (e) {
      mcNote = "Mailchimp didn't update (" + (e.message || "error") + ") — tag this one by hand.";
    }
  }

  // ---- Hand the new customer to Zapier, so it can create the Workiz job ----
  // Nothing reaches Workiz on its own for these: the Workiz Zap fires on a Stripe payment, and
  // the deal was paid on the third party's site. A Zapier "Catch Hook" closes that gap. Set
  // ZAPIER_DEAL_HOOK_URL in Vercel to the hook address and this starts working; leave it unset
  // and the tool behaves exactly as before. Never fatal - the customer and the $50 are already
  // correct in Stripe, so a webhook problem must not fail the whole thing.
  let zapNote = "";
  const hook = String(process.env.ZAPIER_DEAL_HOOK_URL || "").trim();
  if (/^https:\/\/hooks\.zapier\.com\//.test(hook)) {
    try {
      const nameParts = name.split(/\s+/);
      const parts = addressParts(address);
      const r = await fetch(hook, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: camp.label, campaign, first_name: nameParts[0] || "", last_name: nameParts.slice(1).join(" "),
          name, email, phone, service_address: address, bins: String(bins),
          // Split out for Workiz, which wants these as separate fields. The state falls back to
          // "CA" to match what the public sign-up already sends - the whole service area is
          // California - so the Workiz field is never left blank.
          service_street: parts.street, service_city: parts.city,
          service_state: parts.state || "CA", service_zip: parts.zip,
          trash_day: day || "", emptied_by: emptied || "", gate_code: gate || "",
          instructions: notes || "", certificate: cert || "", deal_date: dateStr,
          referral_code: code || "", stripe_customer_id: cust.id,
        }),
      });
      zapNote = r.ok ? "Sent to Workiz via Zapier." : "Zapier didn't accept it (" + r.status + ") — add the Workiz job by hand.";
    } catch (e) {
      zapNote = "Couldn't reach Zapier — add the Workiz job by hand.";
    }
  }

  return { name: cust.name || name, email, campaign, campaignLabel: camp.label,
    credit: (camp.creditCents / 100).toFixed(2), creditCents: camp.creditCents,
    code, reuse: existing.length > 0, mcNote, zapNote };
}

// Fill in (or correct) the details of someone already added. The $50 is NOT re-applied: this
// only ever writes the service fields, so it is safe to use as often as needed.
async function dealUpdate(body) {
  const id = String(body.id || "").trim();
  if (!/^cus_[A-Za-z0-9]+$/.test(id)) throw new Error("Invalid customer reference.");
  const cust = await stripe("customers/" + id);
  if (!cust || cust.deleted) throw new Error("That customer no longer exists.");
  if (!CAMPAIGNS[(cust.metadata || {}).deal_source || ""]) throw new Error("That customer did not come in through one of these campaigns.");

  const patch = {};
  const put = (key, val) => { const v = String(val == null ? "" : val).trim(); if (v) patch[key] = v; };
  put("service_address", body.address);
  put("gate_code", body.gate_code);
  put("instructions", body.instructions);
  put("deal_certificate", body.certificate);
  const day = String(body.trash_day || "").trim();
  if (day) { if (!DAYS.includes(day)) throw new Error("Pick a valid trash day."); patch.trash_day = day; }
  const emptied = String(body.emptied_by || "").trim();
  if (emptied) { if (!EMPTIED_BY.includes(emptied)) throw new Error("Pick a valid “bins emptied by” time."); patch.emptied_by = emptied; }
  const bins = parseInt(body.bins, 10);
  if (Number.isFinite(bins) && bins > 0) { patch.deal_bins = String(Math.min(20, bins)); patch.bins = String(Math.min(20, bins)); }

  // A certificate stays unique to one customer, same rule as when they were added.
  if (patch.deal_certificate) {
    const q = encodeURIComponent("metadata['deal_certificate']:'" + patch.deal_certificate.replace(/'/g, "") + "'");
    let clash = [];
    try { clash = (await stripe("customers/search?query=" + q + "&limit=2")).data || []; } catch (e) { /* search is a bonus */ }
    const other = clash.find((x) => x.id !== id);
    if (other) throw new Error("Certificate " + patch.deal_certificate + " is already recorded against " + (other.name || other.email || "another customer") + ".");
  }

  const fields = {};
  if (Object.keys(patch).length) fields.metadata = patch;
  const phone = String(body.phone || "").trim();
  if (phone) fields.phone = phone;
  const name = String(body.name || "").trim();
  if (name) fields.name = name;
  if (!Object.keys(fields).length) throw new Error("Nothing to save — fill in at least one field.");
  await stripe("customers/" + id, "POST", fields);
  return { name: name || cust.name || cust.email || id };
}

// Who came in through the deal, and what they have bought since. Conversion means a live
// recurring plan OR any payment at all: the $49 never touches Stripe, so any charge we can see
// is money they spent with us after the deal.
async function dealReport(only) {
  const want = CAMPAIGNS[only] ? [only] : Object.keys(CAMPAIGNS);
  // One search per campaign: Stripe's query language has no OR across metadata values, and a
  // single wrong query returning nothing would read as "nobody signed up" rather than as a
  // failure. Merged by id so a record can never be counted twice.
  const byId = new Map();
  for (const id of want) {
    const q = encodeURIComponent("metadata['deal_source']:'" + id + "'");
    try {
      for (const c of (await stripe("customers/search?query=" + q + "&limit=100")).data || []) byId.set(c.id, c);
    } catch (e) { /* the other campaign still reports */ }
  }
  const custs = [...byId.values()];

  const out = await pool(custs, 5, 40000, async (c) => {
    const subs = await stripe("subscriptions?customer=" + c.id + "&status=all&limit=10");
    const live = (subs.data || []).find((x) => ["active", "trialing", "past_due"].includes(x.status));
    const ch = await stripe("charges?customer=" + c.id + "&limit=100");
    const paid = (ch.data || []).filter((x) => x.status === "succeeded" && x.paid);
    const m = c.metadata || {};
    return {
      id: c.id, name: c.name || c.email || c.id, email: c.email || "",
      campaign: campaignId(m.deal_source), campaignLabel: campaignOf(m.deal_source).label,
      date: m.deal_date || "", bins: m.deal_bins || m.bins || "", cert: m.deal_certificate || "",
      phone: c.phone || "", address: m.service_address || "", trashDay: m.trash_day || "",
      emptiedBy: m.emptied_by || "", gate: m.gate_code || "", notes: m.instructions || "",
      code: m.referral_code || "", creditGiven: m.deal_credit_given === "1" ? parseInt(m.deal_credit_cents || "0", 10) : 0,
      balance: c.balance || 0,
      plan: live ? (PLAN_LABEL[(live.metadata || {}).plan] || (live.metadata || {}).plan || "Recurring") : "",
      spend: paid.reduce((a, x) => a + (x.amount || 0), 0),
      converted: Boolean(live) || paid.length > 0,
    };
  });

  const rows = [];
  const failed = [];
  out.results.forEach((x, i) => {
    if (!x) return;
    if (x.ok) rows.push(x.value); else failed.push(((custs[i] || {}).email || "a customer") + ": " + x.error);
  });
  rows.sort((a, b) => (b.date || "").localeCompare(a.date || "") || a.name.localeCompare(b.name));

  const converted = rows.filter((r) => r.converted);
  const active = CAMPAIGNS[only] || null;
  // Count per campaign too, so the tabs can show how many are behind each without a second pass.
  const counts = {};
  for (const id of Object.keys(CAMPAIGNS)) counts[id] = rows.filter((r) => r.campaign === id).length;
  return {
    rows, failed, remaining: out.remaining,
    only: CAMPAIGNS[only] ? only : "", counts,
    campaignLabel: active ? active.label : "Deals & donations",
    creditCents: active ? active.creditCents : DEAL_CREDIT_CENTS,
    sold: rows.length,
    converted: converted.length,
    revenue: converted.reduce((a, r) => a + r.spend, 0),
    creditGiven: rows.reduce((a, r) => a + r.creditGiven, 0),
    creditLeft: rows.reduce((a, r) => a + (r.balance < 0 ? -r.balance : 0), 0),
    // Targets belong to the campaign that has them; "all" and the donation list show none.
    targetSold: active ? active.targetSold : 0,
    targetConverted: active ? active.targetConverted : 0,
  };
}

function dealCsv(rows) {
  const cell = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const head = ["Name", "Email", "Campaign", "Certificate / package", "Date", "Bins", "Referral code", "Credit given", "Credit left", "Converted", "Now on", "Spent with us"];
  const body = rows.map((r) => [r.name, r.email, r.campaignLabel, r.cert, r.date, r.bins, r.code,
    (r.creditGiven / 100).toFixed(2), (r.balance < 0 ? -r.balance / 100 : 0).toFixed(2),
    r.converted ? "Yes" : "No", r.plan, (r.spend / 100).toFixed(2)].map(cell).join(","));
  return [head.join(","), ...body].join("\n");
}

function dealPreviewPage(p) {
  const row = (label, value) => `<li><span class="muted">${label}:</span> <b>${esc(value)}</b></li>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Confirm ${esc(p.campaignLabel)} customer — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("deals")}
<div class="wrap">
  <h1>Confirm this ${esc(p.campaignLabel)} customer</h1>
  <div class="daycard" style="padding:24px;max-width:640px">
    ${p.reuse ? `<div class="warn" style="margin-bottom:16px">This email is already in Stripe as <b>${esc(p.reuseName)}</b>${p.hasLive ? " <b>with a live subscription</b>" : ""}. Their existing record will be used — no duplicate is created.${p.hasLive ? " Their plan and Customer tag are left untouched." : ""}${p.balance < 0 ? " They already hold " + money(p.balance) + " of credit" + (p.credit === "0.00" ? ", which is left exactly as it is." : "; the $" + esc(p.credit) + " is added on top.") : ""}</div>` : ""}
    <ul style="line-height:2;margin:0 0 18px;padding-left:20px;list-style:none">
      ${row("Name", p.name)}
      ${row("Email", p.email)}
      ${row("Phone", p.phone)}
      ${row("Address", p.address)}
      ${row("Bins", p.bins)}
      ${p.day ? row("Trash day", p.day) : ""}
      ${row("Campaign", p.campaignLabel)}
      ${row("Date", p.dateStr)}
      ${p.cert ? row(esc(p.certLabel), p.cert) : ""}
      ${p.emptied ? row("Bins emptied by", p.emptied) : ""}
      ${p.gate ? row("Gate / access", p.gate) : ""}
      ${p.notes ? row("Notes", p.notes) : ""}
    </ul>
    ${p.cert ? "" : `<div class="warn" style="margin:0 0 18px">No ${esc(p.certLabel.toLowerCase())} recorded. There will be nothing to check this against later, and nothing stops the same one being claimed twice.</div>`}
    <p style="margin:0 0 6px"><b>On confirm:</b></p>
    <ul style="line-height:1.9;margin:0 0 20px;padding-left:20px">
      <li>${p.reuse ? "Update" : "Create"} their Stripe record and mark them as ${esc(p.campaignLabel)}</li>
      ${p.credit === "0.00"
        ? `<li><b>No credit is added.</b> The donated service is the gift — credit on top would pay for it twice</li>`
        : `<li><b>Add $${esc(p.credit)} credit</b> to their account — no expiry, any service, rolls over</li>`}
      <li>Give them a referral code so they can earn the $30 reward</li>
      <li>${p.mcReady ? "Add them to Mailchimp as a prospect with the " + esc(p.campaignLabel) + " tag" : "<span class=\"muted\">Mailchimp isn't configured — tag them by hand</span>"}</li>
      <li><b>Nothing is charged.</b> They paid somebody else, not us.</li>
    </ul>
    <p class="muted" style="font-size:.86rem;margin:0 0 18px">${/^https:\/\/hooks\.zapier\.com\//.test(String(process.env.ZAPIER_DEAL_HOOK_URL || ""))
      ? `Zapier creates the Workiz job from this.`
      : `Remember to create the job in Workiz yourself, tagged <b>${esc(p.campaignLabel)}</b>.`}</p>
    <form method="POST" action="/api/admin" style="display:flex;gap:12px;align-items:center">
      <input type="hidden" name="action" value="deal_create">
      <input type="hidden" name="campaign" value="${esc(p.campaign)}">
      <input type="hidden" name="name" value="${esc(p.name)}">
      <input type="hidden" name="email" value="${esc(p.email)}">
      <input type="hidden" name="phone" value="${esc(p.phone)}">
      <input type="hidden" name="address" value="${esc(p.address)}">
      <input type="hidden" name="trash_day" value="${esc(p.day)}">
      <input type="hidden" name="bins" value="${esc(p.bins)}">
      <input type="hidden" name="deal_date" value="${esc(p.dateStr)}">
      <input type="hidden" name="certificate" value="${esc(p.cert)}">
      <input type="hidden" name="emptied_by" value="${esc(p.emptied)}">
      <input type="hidden" name="gate_code" value="${esc(p.gate)}">
      <input type="hidden" name="instructions" value="${esc(p.notes)}">
      <button class="btn" type="submit" style="cursor:pointer">${p.credit === "0.00" ? "Confirm &amp; add them" : "Confirm &amp; add the $" + esc(p.credit) + " credit"}</button>
      <a class="btn--ghost" href="/api/admin?deals=1">Cancel</a>
    </form>
  </div>
</div></body></html>`;
}

function dealEditPage(c, msg, err, gkey) {
  const fld = (label, input) => `<label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">${label}${input}</label>`;
  const inp = (name, type, value, extra) => `<input name="${name}" type="${type}" value="${esc(value || "")}" ${extra || ""} style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">`;
  const sel = (name, options, chosen, blank) => `<select name="${name}" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"><option value="">${blank}</option>${options.map((o) => `<option value="${esc(o)}"${o === chosen ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Edit ${esc(c.name)} — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("deals")}
<div class="wrap">
  <h1>${esc(c.name)}</h1>
  <p class="sub">Fill in anything that wasn't taken at the time. Saving here <b>never</b> re-applies the $50 — that has already been given.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  <div class="daycard" style="padding:18px;max-width:900px">
    <form method="POST" action="/api/admin" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;align-items:end">
      <input type="hidden" name="action" value="deal_update">
      <input type="hidden" name="id" value="${esc(c.id)}">
      ${fld("Name", inp("name", "text", c.name))}
      ${fld("Phone", inp("phone", "tel", c.phone))}
      ${fld("Service address", `<span class="addrwrap" style="display:block"><input name="address" id="deal-address" type="text" value="${esc(c.address || '')}" placeholder="Start typing the address…" autocomplete="off" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:100%"></span>`)}
      ${fld("Bins", inp("bins", "number", c.bins, 'min="1" max="20"'))}
      ${fld("Trash day", sel("trash_day", DAYS, c.trashDay, "Not known yet"))}
      ${fld("Bins emptied by", sel("emptied_by", EMPTIED_BY, c.emptiedBy, "Not known yet"))}
      ${fld("Gate / access code", inp("gate_code", "text", c.gate))}
      ${fld("Special instructions", inp("instructions", "text", c.notes))}
      ${fld(esc((CAMPAIGNS[c.campaign] || CAMPAIGNS[DEAL_SOURCE]).certLabel), inp("certificate", "text", c.cert))}
      <button class="btn" type="submit" style="cursor:pointer">Save</button>
    </form>
    ${addrAutocomplete(gkey, "deal-address")}
    <p class="muted" style="font-size:.82rem;margin:14px 0 0">Email: <b>${esc(c.email)}</b> · bought the deal ${esc(c.date) || "—"} · <a href="/api/admin?deals=1">back to the list</a></p>
  </div>
</div></body></html>`;
}

function dealsPage(r, msg, err, gkey) {
  const today = new Date().toISOString().slice(0, 10);
  const ctab = (id, label, on) => `<a href="/api/admin?deals=1${id ? "&c=" + id : ""}" style="padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:600;font-size:.88rem;${on ? "background:#133cd1;color:#fff" : "color:#555;border:1px solid #dbe4f0"}">${esc(label)}</a>`;
  // The form opens on whichever campaign is being looked at, so the common case is one click.
  const picked = r.only || DEAL_SOURCE;
  const campJson = JSON.stringify(Object.fromEntries(Object.entries(CAMPAIGNS).map(([id, c]) =>
    [id, { certLabel: c.certLabel, certHint: c.certHint, bought: c.boughtLabel, credit: c.creditCents }])));
  const pct = r.sold ? Math.round((r.converted / r.sold) * 100) : 0;
  const fld = (label, input) => `<label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">${label}${input}</label>`;
  const inp = (name, type, extra) => `<input name="${name}" type="${type}" ${extra || ""} style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">`;

  const rowsHtml = r.rows.map((c) => `<tr>
    <td data-label="Customer"><b>${esc(c.name)}</b>${c.email ? `<div class="muted" style="font-size:.8rem">${esc(c.email)}</div>` : ""}</td>
    <td data-label="Campaign"><span class="pill">${esc(c.campaignLabel)}</span></td>
    <td data-label="Added">${esc(c.date) || "<span class='muted'>—</span>"}${c.cert ? `<div class="muted" style="font-size:.8rem">${esc(c.cert)}</div>` : `<div class="muted" style="font-size:.8rem">—</div>`}</td>
    <td data-label="Code">${c.code ? `<span class="code">${esc(c.code)}</span>` : "<span class='muted'>none</span>"}</td>
    <td data-label="Credit left" class="num">${c.balance < 0 ? money(c.balance) : "<span class='muted'>used up</span>"}</td>
    <td data-label="Converted">${c.converted ? `<span class="badge badge--good">Yes</span>${c.plan ? `<div class="muted" style="font-size:.8rem">${esc(c.plan)}</div>` : ""}` : "<span class='muted'>Not yet</span>"}</td>
    <td data-label="Spent with us" class="num">${c.spend ? money(c.spend) : "<span class='muted'>—</span>"}</td>
  </tr>
  <tr class="deal-detail"><td colspan="7" style="padding-top:0">
    <div style="background:#f8fafc;border:1px solid #eef1f6;border-radius:9px;padding:12px 14px;font-size:.86rem;line-height:1.7">
      ${[["Phone", c.phone], ["Address", c.address], ["Bins", c.bins], ["Trash day", c.trashDay],
         ["Emptied by", c.emptiedBy], ["Gate / access", c.gate], ["Notes", c.notes]]
        .map(([k, v]) => `<span style="display:inline-block;margin-right:18px"><span class="muted">${k}:</span> <b>${v ? esc(String(v)) : "—"}</b></span>`).join("")}
      <a class="btn--ghost" style="padding:5px 11px;border-radius:8px;font-size:.8rem;margin-left:4px" href="/api/admin?deals=1&edit=${esc(c.id)}">Edit / fill in</a>
    </div>
  </td></tr>`).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(r.campaignLabel)} — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("deals")}
<div class="wrap">
  <h1>${esc(r.campaignLabel)}</h1>
  <p class="sub">For anyone who paid somebody else and gets the service from us. Adding them here creates their Stripe record, puts them on the Mailchimp list, gives them a referral code${r.creditCents ? ` and adds the $${(r.creditCents / 100).toFixed(0)} credit` : ""} — all without charging them.</p>

  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px">
    ${ctab("", "Everyone", !r.only)}
    ${Object.keys(CAMPAIGNS).map((id) => ctab(id, CAMPAIGNS[id].label + (r.counts[id] ? " (" + r.counts[id] + ")" : ""), r.only === id)).join("")}
  </div>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}

  <div class="kpis kpis--3" style="margin-bottom:22px">
    <div class="kpi"><div class="kpi__label">People added</div><div class="kpi__value">${r.sold}</div>
      <div class="kpi__sub">${r.targetSold ? "of " + r.targetSold + " target" : (r.only ? "no target set" : "across both campaigns")}</div></div>
    <div class="kpi"><div class="kpi__label">Converted</div><div class="kpi__value">${r.converted}</div>
      <div class="kpi__sub">${r.targetConverted ? "of " + r.targetConverted + "–10 target · " : ""}${pct}%</div></div>
    <div class="kpi"><div class="kpi__label">Credit outstanding</div><div class="kpi__value">${moneyShort(-r.creditLeft)}</div>
      <div class="kpi__sub">${r.creditGiven ? money(r.creditGiven) + " given out" : "none given out"}</div></div>
  </div>

  <div class="daycard" style="padding:18px;margin-bottom:22px;background:linear-gradient(180deg,#eef5ff,#fff);border:1px solid #d5e3f7">
    <div class="daycard__h"><h2>Add someone</h2></div>
    <form method="POST" action="/api/admin" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;align-items:end">
      <input type="hidden" name="action" value="deal_preview">
      ${fld("Campaign", `<select name="campaign" id="deal-campaign" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">${
        Object.keys(CAMPAIGNS).map((id) => `<option value="${id}"${id === picked ? " selected" : ""}>${esc(CAMPAIGNS[id].label)}${CAMPAIGNS[id].creditCents ? "" : " (no credit)"}</option>`).join("")}</select>`)}
      ${fld("Name", inp("name", "text", 'required placeholder="Jane Smith"'))}
      ${fld("Email", inp("email", "email", 'required placeholder="jane@example.com"'))}
      ${fld("Phone", inp("phone", "tel", 'required placeholder="(805) 555-0134"'))}
      ${fld("Service address", `<span class="addrwrap" style="display:block"><input name="address" id="deal-address" type="text" required placeholder="Start typing the address…" autocomplete="off" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:100%"></span>`)}
      ${fld("Bins", inp("bins", "number", 'required min="1" max="20" value="2"'))}
      ${fld("Trash day", `<select name="trash_day" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"><option value="">Not known yet</option>${DAYS.map((d) => `<option value="${d}">${d}</option>`).join("")}</select>`)}
      ${fld(`<span id="deal-date-label">${esc(CAMPAIGNS[picked].boughtLabel)}</span>`, inp("deal_date", "date", 'required value="' + today + '"'))}
      ${fld(`<span id="deal-cert-label">${esc(CAMPAIGNS[picked].certLabel)}</span>`, `<input name="certificate" id="deal-cert" type="text" placeholder="${esc(CAMPAIGNS[picked].certHint)}" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">`)}
      ${fld("Bins emptied by", `<select name="emptied_by" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"><option value="">Not known yet</option>${EMPTIED_BY.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("")}</select>`)}
      ${fld("Gate / access code", inp("gate_code", "text", 'placeholder="optional"'))}
      ${fld("Special instructions", inp("instructions", "text", 'placeholder="optional"'))}
      <button class="btn" type="submit" style="cursor:pointer">Review</button>
    </form>
    ${addrAutocomplete(gkey, "deal-address")}
    <p class="muted" style="font-size:.82rem;margin:12px 0 0">Nothing is written until you confirm on the next screen. ${/^https:\/\/hooks\.zapier\.com\//.test(String(process.env.ZAPIER_DEAL_HOOK_URL || "")) ? `The Workiz job is created for you by Zapier.` : `Create the Workiz job yourself.`}</p>
    <script>
    (function () {
      var sel = document.getElementById('deal-campaign');
      var cert = document.getElementById('deal-cert');
      var certLab = document.getElementById('deal-cert-label');
      var dateLab = document.getElementById('deal-date-label');
      if (!sel) return;
      var M = ${campJson};
      sel.addEventListener('change', function () {
        var c = M[sel.value]; if (!c) return;
        if (certLab) certLab.textContent = c.certLabel;
        if (cert) cert.placeholder = c.certHint;
        if (dateLab) dateLab.textContent = c.bought;
      });
    })();
    </script>
  </div>

  <div class="daycard">
    <div class="daycard__h"><h2>${r.only ? "Everyone from " + esc(r.campaignLabel) : "Everyone, both campaigns"}</h2>
      ${r.rows.length ? `<a class="btn--ghost" href="/api/admin?deals=csv${r.only ? "&c=" + r.only : ""}">Download CSV</a>` : ""}</div>
    ${r.rows.length
      ? `<table><thead><tr><th>Customer</th><th>Campaign</th><th>Added</th><th>Code</th><th>Credit left</th><th>Converted</th><th>Spent with us</th></tr></thead><tbody>${rowsHtml}</tbody></table>`
      : `<div class="empty">Nobody added yet. Use the form above as the calls come in.</div>`}
    <p class="muted" style="font-size:.82rem;margin:14px 18px 0">Somebody just added can take up to a minute to appear here &mdash; Stripe indexes new records before they are searchable. The green message after you confirm is what tells you it worked.</p>
    ${r.failed.length ? `<div class="warn" style="margin:14px 18px">Couldn't read ${r.failed.length} record(s): ${esc(r.failed.slice(0, 3).join("; "))}</div>` : ""}
    ${r.remaining ? `<div class="warn" style="margin:14px 18px">${r.remaining} more to check — reload to carry on.</div>` : ""}
  </div>

  <div class="daycard" style="padding:18px;margin-top:22px">
    <div class="daycard__h"><h2>What these numbers mean</h2></div>
    <ul class="muted" style="line-height:1.85;margin:0;padding-left:20px;font-size:.9rem">
      <li><b>What they paid is not here.</b> Conejo Deals keeps that money and a school keeps its auction money, so Stripe never sees either. <b>Spent with us</b> is what they have bought from us <i>since</i>.</li>
      <li><b>Converted</b> means they are on a recurring plan, or they have paid us for something.</li>
      <li><b>Credit left</b> is the balance on their account. School Auction winners carry none by design — the donated cleanings are the gift, so credit on top would pay for it twice.</li>
      <li>Only people added through this form are counted. Anyone entered straight into Stripe or only into Workiz will be missing.</li>
    </ul>
  </div>
</div></body></html>`;
}

// ---- Move an existing customer onto a neighbourhood promo (e.g. OAKFOREST) ----------------
// New sign-ups get the promo price by entering the code at checkout. Customers who were already
// on a plan need their subscription repriced, which is what this does: no charge today, the new
// rate simply applies from their next renewal, and their bin count is corrected at the same time
// (the neighbourhood rate covers 3 bins, and several of them are only having 2 cleaned).
//
// It goes through applyItemVerified, the same guarded path the pricing tools use: Stripe is asked
// to preview the change first, and it is abandoned if the preview does not come back with exactly
// the expected amount, quantity and date.
async function promoMove(email, code, nBins, doIt) {
  const promo = findNeighborhoodPromo(code);
  if (!promo) throw new Error("Unknown promo code.");
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");

  const subs = await stripe("subscriptions?customer=" + cust.id + "&status=all&limit=10");
  const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due"].includes(s.status));
  if (!sub) throw new Error("That customer has no active subscription, so there is no price to change. Sign them up with the code instead.");
  if (sub.items.data.length !== 1 || sub.schedule) throw new Error("This subscription is set up unusually — change it in Stripe directly.");

  const item = sub.items.data[0];
  const months = item.price.recurring && item.price.recurring.interval_count;
  const plan = PLAN_BY_MONTHS[months];
  if (!plan) throw new Error("This tool only works for monthly, every-2-months, quarterly and twice-a-year subscriptions.");

  const bins = Math.max(1, Math.min(20, parseInt(nBins, 10) || 0));
  if (!bins) throw new Error("Enter how many bins (1–20).");

  const amount = neighborhoodPriceCents(promo, plan, bins, await getPricing());
  if (amount == null) {
    const names = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Twice a Year" };
    throw new Error((cust.name || email) + " is on " + (names[plan] || plan) + ", which the " + promo.code + " promo doesn't cover. Switch their plan first, or leave them as they are.");
  }

  const nowCents = itemTotalCents(item);
  const nextTs = sub.current_period_end || item.current_period_end;
  const nextLabel = nextTs ? new Date(nextTs * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "their next renewal";

  if (!doIt) {
    return { name: cust.name || cust.email || email, email: cust.email || email, code: promo.code, label: promo.label,
      plan, planLabel: PLAN_LABEL[plan] || plan, binsNow: item.quantity || 1, bins,
      nowCents, amount, nextLabel, already: (sub.metadata || {}).promo_neighborhood === promo.code };
  }

  await applyItemVerified(sub, binPricedItem(item.id, productIdOf(item.price), months, bins, amount), {
    expectCents: amount, expectQty: bins, who: cust.name || email,
    metadata: { plan, bins: String(bins), promo_neighborhood: promo.code,
      special_price: "keep", special_note: promo.label + " promo (" + promo.code + ")" },
  });
  await stripe("customers/" + cust.id, "POST", { metadata: { bins: String(bins), promo_neighborhood: promo.code } });
  return { name: cust.name || email, amount: (amount / 100).toFixed(2), bins, nextLabel };
}

function promoMovePage(p) {
  const money2 = (c) => "$" + (Math.abs(c || 0) / 100).toFixed(2);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Confirm promo price — Clean Bins 360</title><style>${PAGE_CSS}</style></head><body>
${navBar("promos")}
<div class="wrap">
  <h1>Move ${esc(p.name)} onto the ${esc(p.label)} price</h1>
  <div class="daycard" style="padding:24px;max-width:620px">
    ${p.already ? `<div class="warn" style="margin-bottom:16px">They are already on the ${esc(p.code)} price. This will simply re-apply it.</div>` : ""}
    <ul style="line-height:2;margin:0 0 18px;padding-left:20px">
      <li>Plan stays <b>${esc(p.planLabel)}</b></li>
      <li>Bins <b>${p.binsNow}</b> &rarr; <b>${p.bins}</b></li>
      <li>Price per service <b>${money2(p.nowCents)}</b> &rarr; <b>${money2(p.amount)}</b></li>
      <li><b>Nothing is charged today.</b> The new price applies from <b>${esc(p.nextLabel)}</b>.</li>
    </ul>
    <p class="muted" style="font-size:.86rem;margin:0 0 18px">Their subscription is marked as a special price, so no bulk price change will overwrite it.</p>
    <form method="POST" action="/api/admin" style="display:flex;gap:12px;align-items:center">
      <input type="hidden" name="action" value="promo_move_confirm">
      <input type="hidden" name="email" value="${esc(p.email)}">
      <input type="hidden" name="code" value="${esc(p.code)}">
      <input type="hidden" name="bins" value="${esc(p.bins)}">
      <button class="btn" type="submit" style="cursor:pointer">Confirm &amp; apply</button>
      <a class="btn--ghost" href="/api/admin?promos=1">Cancel</a>
    </form>
  </div>
</div></body></html>`;
}

// The neighbourhood promos, shown on the Promo codes page so they are visible rather than buried
// in the code, together with the tool for moving an existing customer onto one.
function neighborhoodCard() {
  const names = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Twice a Year" };
  const rows = Object.entries(NEIGHBORHOOD_PROMOS).map(([code, p]) => `<tr>
    <td data-label="Code"><span class="code">${esc(code)}</span></td>
    <td data-label="Neighbourhood"><b>${esc(p.label)}</b></td>
    <td data-label="Price">${Object.entries(p.prices).map(([k, v]) => `${esc(names[k] || k)} <b>$${(v / 100).toFixed(0)}</b>`).join(" · ")} <span class="muted">per service, up to ${p.includedBins} bins</span></td>
  </tr>`).join("");
  const codeOptions = Object.keys(NEIGHBORHOOD_PROMOS).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  return `<div class="daycard" style="margin-bottom:22px">
    <div class="daycard__h"><h2>Neighbourhood pricing</h2></div>
    <table><thead><tr><th>Code</th><th>Neighbourhood</th><th>Price</th></tr></thead><tbody>${rows}</tbody></table>
    <div style="padding:18px;border-top:1px solid #eef1f6">
      <p class="muted" style="font-size:.86rem;margin:0 0 12px">These are a <b>standing price</b>, not money off — they apply to every service, so a new customer simply enters the code at checkout. Use this to move an <b>existing</b> customer onto the price. Nothing is charged today; the new rate starts at their next renewal.</p>
      <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
        <input type="hidden" name="action" value="promo_move">
        <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
          <input name="email" type="email" required placeholder="them@example.com" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Promo
          <select name="code" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit">${codeOptions}</select></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Bins
          <input name="bins" type="number" min="1" max="20" value="3" required style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:90px"></label>
        <button class="btn" type="submit" style="cursor:pointer">Review change</button>
      </form>
    </div>
  </div>`;
}

// ---- Address type-ahead on the owner's own forms ------------------------------------------
// The same Google Places lookup the website uses, so an address can be picked rather than typed
// out while she has a customer on the phone. The key lives in the published theme's sign-up
// template (a section setting, not an env var), so it is read from there once and kept for the
// life of the instance.
//
// Entirely optional: with no key, or if Places fails to load, the field is just a normal text
// box and everything else works exactly as before.
//
// mapsKey() itself lives in lib/geo.js, because the sign-up endpoint needs the same key to
// check which locality a part-served ZIP's address actually sits in. One copy, so the two
// cannot disagree about where the key comes from.

// Markup + script that turns one input into an address picker. Fills the whole one-line address,
// which is the shape the rest of the dashboard, the route and Workiz expect.
function addrAutocomplete(key, inputId) {
  if (!key) return "";
  return `<style>
  .addrwrap{position:relative}
  .addrsug{position:absolute;left:0;right:0;top:100%;z-index:40;background:#fff;border:1px solid #dbe4f0;border-top:none;
    border-radius:0 0 9px 9px;box-shadow:0 10px 24px rgba(15,23,42,.10);max-height:250px;overflow:auto}
  .addrsug__i{padding:10px 12px;cursor:pointer;font-size:.9rem;border-bottom:1px solid #f2f5f9}
  .addrsug__i:last-child{border-bottom:none}
  .addrsug__i:hover,.addrsug__i.is-on{background:#eef3ff}
</style>
<script>
window.cbAdminPlaces = function () {
  var P = window.google && google.maps && google.maps.places;
  if (!(P && P.AutocompleteSuggestion && P.AutocompleteSessionToken)) return;
  var input = document.getElementById(${JSON.stringify(inputId)});
  if (!input || input.dataset.cbWired) return;
  input.dataset.cbWired = "1";
  var wrap = input.parentNode;
  if (wrap && wrap.classList) wrap.classList.add("addrwrap");
  var box = document.createElement("div");
  box.className = "addrsug"; box.hidden = true;
  wrap.appendChild(box);

  var token = new P.AutocompleteSessionToken(), items = [], active = -1, timer = null;
  function close() { box.hidden = true; box.innerHTML = ""; items = []; active = -1; }
  function choose(i) {
    var s = items[i];
    if (!s || !s.placePrediction) return;
    var place = s.placePrediction.toPlace();
    place.fetchFields({ fields: ["formattedAddress"] }).then(function () {
      if (place.formattedAddress) input.value = String(place.formattedAddress).replace(/,\\s*USA$/, "");
      close();
      input.focus();
    }).catch(close);
  }
  function render(list) {
    items = list || [];
    if (!items.length) { close(); return; }
    box.innerHTML = "";
    items.forEach(function (s, i) {
      var el = document.createElement("div");
      el.className = "addrsug__i";
      el.textContent = (s.placePrediction && s.placePrediction.text) ? s.placePrediction.text.toString() : "";
      el.addEventListener("mousedown", function (e) { e.preventDefault(); choose(i); });
      box.appendChild(el);
    });
    box.hidden = false;
  }
  input.setAttribute("autocomplete", "off");
  input.addEventListener("input", function () {
    var v = input.value.trim();
    if (timer) clearTimeout(timer);
    if (v.length < 3) { close(); return; }
    timer = setTimeout(function () {
      P.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: v, sessionToken: token, includedRegionCodes: ["us"] })
        .then(function (r) { render(r.suggestions); })
        .catch(function () { close(); });
    }, 220);
  });
  input.addEventListener("keydown", function (e) {
    if (box.hidden) return;
    var n = box.querySelectorAll(".addrsug__i");
    if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(n.length - 1, active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); }
    else if (e.key === "Enter") { if (active > -1) { e.preventDefault(); choose(active); } return; }
    else if (e.key === "Escape") { close(); return; }
    n.forEach(function (el, i) { el.classList.toggle("is-on", i === active); });
  });
  document.addEventListener("click", function (e) { if (e.target !== input && !box.contains(e.target)) close(); });
};
</script>
<script async src="https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&libraries=places&loading=async&callback=cbAdminPlaces"></script>`;
}

const NAV_ICON = {
  route: '<path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z"/><circle cx="12" cy="11" r="2.2"/>',
  charges: '<path d="M4 19V5"/><path d="M4 19h16"/><path d="M8 15v-3"/><path d="M12 15V8"/><path d="M16 15v-5"/>',
  upcoming: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  reprice: '<path d="M20 12l-8 8-8-8V4h8z"/><circle cx="8.5" cy="8.5" r="1.3"/>',
  pricing: '<path d="M12 3v18"/><path d="M16.5 7.5c0-1.7-2-3-4.5-3s-4.5 1.3-4.5 3 2 2.6 4.5 3 4.5 1.3 4.5 3-2 3-4.5 3-4.5-1.3-4.5-3"/>',
  audit: '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4.5V3h6v1.5"/><path d="M9 12l2 2 4-4"/>',
  referrals: '<path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><circle cx="6" cy="19" r="2.4"/><circle cx="18" cy="19" r="2.4"/><path d="M8.2 19h7.6"/>',
  signups: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
  trashday: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/><path d="M9 14l2 2 4-4"/>',
  cards: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M7 15h3"/>',
  discounts: '<path d="M19 5L5 19"/><circle cx="7" cy="7" r="2.2"/><circle cx="17" cy="17" r="2.2"/>',
  mailchimp: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 6l8.5 7 8.5-7"/>',
  promos: '<path d="M4 8V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/>',
  deals: '<path d="M20.6 12.6L12 21.2l-8.6-8.6V4h8.6z"/><circle cx="8" cy="8" r="1.4"/><path d="M14 12l-4 4M12 10l4 4"/>',
  partners: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M16 5.5a3 3 0 0 1 0 5.5M17.5 19a5 5 0 0 0-2.5-4.3"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 16l-4-4 4-4M6 12h10"/>',
  failed: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><path d="M14.5 14.5l3 3M17.5 14.5l-3 3"/>',
  notes: '<path d="M6 3h9l4 4v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
  estimates: '<path d="M7 3h10a1 1 0 0 1 1 1v17l-3-2-3 2-3-2-3 2V4a1 1 0 0 1 1-1z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  gifts: '<rect x="3" y="8" width="18" height="13" rx="1.5"/><path d="M3 12h18M12 8v13"/><path d="M12 8S10.5 3 8 3a2.2 2.2 0 0 0 0 5zM12 8s1.5-5 4-5a2.2 2.2 0 0 1 0 5z"/>',
};
const NAV_GROUPS = [
  { title: "", items: [["route", "/api/admin", "Route"], ["notes", "/api/admin?notes=1", "Customer notes"], ["estimates", "/api/admin?estimates=1", "Estimates"], ["gifts", "/api/admin?gifts=1", "Gift certificates"]] },
  { title: "Billing", items: [["charges", "/api/admin?charges=1", "Charges & forecast"], ["failed", "/api/admin?failed=1", "Failed payments"], ["upcoming", "/api/admin?upcoming=1", "Upcoming renewals"],
    ["reprice", "/api/admin?reprice=1", "New pricing"], ["pricing", "/api/admin?pricing=1", "Website prices"]] },
  { title: "Audits", items: [["audit", "/api/admin?audit=1", "Data audit"], ["trashday", "/api/admin?trashday=1", "Trash days"], ["cards", "/api/admin?cards=1", "Card audit"], ["discounts", "/api/admin?discounts=1", "Discount audit"]] },
  { title: "Marketing", items: [["signups", "/api/admin?signups=1", "Sign-ups"], ["referrals", "/api/admin?referrals=1", "Referrals"], ["mailchimp", "/api/admin?mailchimp=1", "Mailchimp"], ["promos", "/api/admin?promos=1", "Promo codes"], ["partners", "/api/admin?partners=1", "Partners"], ["deals", "/api/admin?deals=1", "Deals & donations"]] },
];
function navBar(active) {
  const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${NAV_ICON[k] || ""}</svg>`;
  const link = ([key, href, label]) => `<a class="side__link${key === active ? " is-on" : ""}" href="${href}" title="${esc(label)}"${key === active ? ' aria-current="page"' : ""}>${icon(key)}<span>${esc(label)}</span></a>`;
  const groups = NAV_GROUPS.map((g) => (g.title ? `<div class="side__group">${g.title}</div>` : "") + g.items.map(link).join("")).join("");
  return `<script>try{var c=localStorage.getItem("cb-side");if(c==="min"||(!c&&innerWidth>1024&&innerWidth<1360))document.documentElement.classList.add("side-min")}catch(e){}</script>
<aside class="side">
  <input type="checkbox" id="side-toggle" class="side__toggle">
  <div class="side__brand"><a href="/api/admin" aria-label="Route"><img src="${LOGO}" alt="Clean Bins 360"></a>
    <label for="side-toggle" class="side__burger"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" style="stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>Menu</label></div>
  <nav class="side__nav" id="side-nav" aria-label="Dashboard">${groups}</nav>
  <div class="side__foot">
    <button type="button" class="side__collapse" id="side-collapse" aria-expanded="true" aria-controls="side-nav" title="Collapse sidebar">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg><span>Collapse</span></button>
    <a class="side__link" href="/api/admin?logout=1" title="Log out">${icon("logout")}<span>Log out</span></a></div>
<script>(function(){var b=document.getElementById("side-collapse"),r=document.documentElement;if(!b)return;
function sync(){var m=r.classList.contains("side-min");b.setAttribute("aria-expanded",m?"false":"true");b.title=m?"Expand sidebar":"Collapse sidebar";b.querySelector("span").textContent=m?"Expand":"Collapse";}
sync();b.addEventListener("click",function(){var m=r.classList.toggle("side-min");try{localStorage.setItem("cb-side",m?"min":"full")}catch(e){}sync();});})();</script>
</aside>`;
}

// Holiday gift certificates. Redeeming lives here rather than on the website because the
// client's decision is that recipients phone in: they read out the number, the office types
// in their address, and THAT is what raises the Workiz lead. Nothing reached Workiz when the
// gift was bought, because until this moment nobody knows whose bins these are.
// removedCount / showAll: same rule as the estimates list. A paid certificate cannot be
// deleted -- money moved, so Remove refunds it and marks it void -- and leaving that row on
// screen reads as the button having done nothing. It is hidden, never deleted, and "Show
// removed" brings the refund history back.
function giftsPage(rows, found, codeQuery, msg, err, removedCount, showAll) {
  const STATUS = {
    unpaid: '<span class="badge badge--warn">Not paid</span>',
    paid: '<span class="badge badge--good">Ready to redeem</span>',
    redeemed: '<span class="badge">Redeemed</span>',
    void: '<span class="badge badge--bad">Removed</span>',
  };
  const fld = (label, inner, hint) =>
    `<label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">${label}
      ${inner}${hint ? `<span class="muted" style="font-weight:400;font-size:.76rem">${hint}</span>` : ""}</label>`;
  const inp = (name, type, value, req, extra) =>
    `<input name="${name}" type="${type}"${req ? " required" : ""} value="${esc(value || "")}"${extra || ""} style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:100%;box-sizing:border-box">`;

  // ---- One certificate, pulled up by number -----------------------------------------
  let panel = "";
  if (codeQuery && !found) {
    panel = `<div class="err">No gift certificate with the number <b>${esc(codeQuery)}</b>. Check the digits with the caller and try again.</div>`;
  } else if (found) {
    const detail = (label, value) => value
      ? `<tr><td style="padding:6px 0;color:#555">${label}</td><td style="padding:6px 0;text-align:right"><b>${esc(value)}</b></td></tr>` : "";
    const redeemed = found.status === "redeemed";
    panel = `<div class="daycard" style="padding:18px;margin-bottom:22px">
    <div class="daycard__h"><h2>${esc(found.code)}</h2>${STATUS[found.status] || ""}</div>
    <table style="width:100%;border-collapse:collapse;margin:0 0 14px;font-size:.9rem">
      ${(found.items && found.items.length ? found.items : [{ pkgId: found.packageId, bins: found.bins }])
        .map((it) => detail((GIFT_PACKAGES[it.pkgId] || {}).name || it.pkgId, packageLine(it.pkgId, it.bins)))
        .join("")}
      ${detail("Paid", found.amount ? money(found.amount) : "")}
      ${detail("Bought by", [found.buyerName, found.buyerEmail].filter(Boolean).join(" · "))}
      ${detail("Area given at checkout", found.area)}
      ${detail("Bought on", bizDate(found.created, ""))}
      ${redeemed ? detail("Redeemed by", found.recipientName) : ""}
      ${redeemed ? detail("Service address", found.recipientAddress) : ""}
      ${redeemed ? detail("Redeemed on", bizDate(found.redeemedAt, "")) : ""}
    </table>
    ${found.status === "unpaid"
      ? `<div class="warn">This certificate was never paid for, so it can't be redeemed. It is a checkout somebody abandoned.</div>`
      : redeemed
      ? `<div class="ok">Already redeemed. A certificate can only be used once, so there is nothing more to do here.</div>`
      : `<p class="muted" style="font-size:.85rem;margin:0 0 14px">Take these details from the caller. Saving this is what creates their job in Workiz &mdash; nothing was sent there when the gift was bought.</p>
    <form method="POST" action="/api/admin" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:13px;align-items:start">
      <input type="hidden" name="action" value="gift_redeem">
      <input type="hidden" name="code" value="${esc(found.code)}">
      ${fld("Recipient's name", inp("name", "text", "", true))}
      ${fld("Phone", inp("phone", "tel", "", false))}
      ${fld("Email", inp("email", "email", "", false), "Optional &mdash; used for their welcome email")}
      ${fld("Service address", inp("address", "text", "", true), "Street only; town and ZIP go in the next two boxes")}
      ${fld("Town / city", inp("city", "text", "", false))}
      ${fld("ZIP", inp("zip", "text", "", false, ' maxlength="10"'))}
      ${fld("Trash pickup day", `<select name="trashDay" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;width:100%;box-sizing:border-box">
        <option value="">Not known yet</option>${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((d) => `<option>${d}</option>`).join("")}</select>`)}
      ${fld("Gate code / notes", inp("notes", "text", "", false, ' maxlength="300"'))}
      <div style="grid-column:1/-1;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <button class="btn" type="submit" style="cursor:pointer">Redeem &amp; create the Workiz job</button>
        <span class="muted" style="font-size:.8rem">Covers <b>${esc(found.bins || "?")} bins</b>, already paid for. Nothing is charged.</span>
      </div>
    </form>`}
  </div>`;
  }

  // ---- The whole list ----------------------------------------------------------------
  const row = (r) => `<tr>
    <td data-label="Certificate"><a href="/api/admin?gifts=1&code=${encodeURIComponent(r.code)}" style="font-weight:700;letter-spacing:.5px">${esc(r.code || "—")}</a>
      <div class="muted" style="font-size:.76rem">${esc(bizDate(r.created, ""))}</div></td>
    <td data-label="Package">${esc(r.packageName || "—")}<div class="muted" style="font-size:.76rem">${
      (r.items && r.items.length > 1) ? esc(r.items.length) + " packages &middot; " : ""}${r.bins ? esc(r.bins) + " bins" : ""}</div></td>
    <td data-label="Bought by">${esc(r.buyerName || "—")}<div class="muted" style="font-size:.76rem">${esc(r.buyerEmail || "")}</div></td>
    <td data-label="Paid" class="num">${r.amount ? money(r.amount) : "—"}</td>
    <td data-label="Status">${STATUS[r.status] || esc(r.status)}
      ${r.status === "paid" && !r.emailSent ? `<div class="muted" style="font-size:.76rem;color:var(--bad)">certificate email not sent</div>` : ""}
      ${r.status === "redeemed" ? `<div class="muted" style="font-size:.76rem">${esc(r.recipientName)}</div>` : ""}</td>
    <td data-label=""><div style="display:flex;gap:6px;flex-wrap:wrap">
      ${r.status === "paid" ? `<form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Email this certificate to ${esc(r.buyerEmail)} again?')">
        <input type="hidden" name="action" value="gift_resend"><input type="hidden" name="code" value="${esc(r.code)}">
        <button class="btn--ghost" style="padding:6px 11px;border-radius:8px;font-size:.8rem;cursor:pointer">Resend</button></form>` : ""}
      ${r.status === "paid" || r.status === "unpaid" ? `<form method="POST" action="/api/admin" style="margin:0" onsubmit="return confirm('Remove ${esc(r.code)}?${r.status === "paid" ? ` The ${money(r.amount)} will be refunded to ${esc(r.buyerName || "the buyer")}.` : ""} This cannot be undone.')">
        <input type="hidden" name="action" value="gift_void"><input type="hidden" name="code" value="${esc(r.code)}">
        <button class="btn--ghost" style="padding:6px 11px;border-radius:8px;font-size:.8rem;cursor:pointer;color:#8f2318">Remove</button></form>` : ""}
    </div></td></tr>`;

  // ---- Buying one on a card we already hold ------------------------------------------
  // Everything the browser sends here is advisory: the amount is recomputed in lib/gift.js
  // from the packages themselves, and the hidden "expect" field only lets the server refuse
  // a stale tab rather than charge a figure the office never saw on screen.
  // The storefront hides a package marked hidden behind the test key; this list hid nothing,
  // so the 50-cent test purchase sat among the real packages waiting to be mis-clicked. Same
  // rule in both places now. The definition stays put so certificates already sold against it
  // still read correctly in the list below.
  const sellable = Object.entries(GIFT_PACKAGES).filter(([, p]) => !p.hidden);
  const gpJson = JSON.stringify(Object.fromEntries(sellable.map(([id, p]) => [id, {
    base: p.baseCents, cleanings: p.cleanings, binned: !!p.binned,
    extra: p.extraCents == null ? GIFT_EXTRA_CENTS : p.extraCents, min: GIFT_MIN_BINS,
  }])));
  const binOpts = Array.from({ length: GIFT_MAX_BINS - GIFT_MIN_BINS + 1 }, (_, i) => GIFT_MIN_BINS + i)
    .map((n) => `<option value="${n}">${n} bins</option>`).join("");
  const pkgRow = ([id, p]) => `<tr${p.hidden ? ` style="background:#fff8e8"` : ""}>
    <td style="padding:10px 10px 10px 0;vertical-align:top">
      <label style="display:flex;gap:9px;align-items:flex-start;cursor:pointer;font-weight:600;color:#1f2a44">
        <input type="checkbox" name="pick_${id}" value="1" data-gp="${id}" style="margin-top:3px;width:17px;height:17px;flex:none">
        <span>${esc(p.name)}<span class="muted" style="display:block;font-weight:400;font-size:.78rem">${esc(p.blurb)}</span></span>
      </label></td>
    <td style="padding:10px;vertical-align:top;white-space:nowrap">${p.binned
      ? `<select name="bins_${id}" data-gb="${id}" aria-label="Bins for ${esc(p.name)}" style="padding:8px 9px;border:1px solid #8595ad;border-radius:8px;font:inherit">${binOpts}</select>`
      : `<span class="muted" style="font-size:.8rem">&mdash;</span>`}</td>
    <td style="padding:10px 0;text-align:right;vertical-align:top;white-space:nowrap;font-variant-numeric:tabular-nums"><b data-gt="${id}">${money(p.baseCents)}</b></td></tr>`;

  const buyCard = `<div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Buy a gift on a card we hold</h2></div>
    <p class="muted" style="font-size:.85rem;margin:0 0 14px">For a customer who rings up and asks you to put a gift package on the card already on file. The charge goes through straight away and the certificate is emailed to them to forward on. <b>This does not touch their own subscription or their renewal date</b>, and no Workiz job is created &mdash; that still happens when the recipient phones in to redeem.</p>
    <form method="POST" action="/api/admin" id="gbuy">
      <input type="hidden" name="action" value="gift_buy">
      <input type="hidden" name="expect" id="gbuy-expect" value="0">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:13px;align-items:start;margin:0 0 16px">
        ${fld("Customer's email", inp("email", "email", "", true), "Whose card we charge &mdash; must already be a customer in Stripe")}
        ${fld("Email the certificate to", inp("sendTo", "email", "", false), "Leave blank to send it to the customer themselves")}
        ${fld("Buyer's name", inp("buyerName", "text", "", false), "For your records. Blank uses their Stripe name")}
        ${fld("Recipient's area", inp("area", "text", "", false, ' maxlength="100"'), "Optional &mdash; the town the gift is for")}
        ${fld("Note", inp("note", "text", "", false, ' maxlength="300"'), "Optional &mdash; shows on the certificate's record, not on the email")}
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:.9rem">
        <thead><tr><th style="text-align:left;padding-bottom:6px;font-size:.78rem;color:#5a6577">Package</th>
        <th style="text-align:left;padding-bottom:6px;font-size:.78rem;color:#5a6577">Bins</th>
        <th style="text-align:right;padding-bottom:6px;font-size:.78rem;color:#5a6577">Price</th></tr></thead>
        <tbody>${sellable.map(pkgRow).join("")}</tbody>
      </table>
      <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:16px;padding-top:14px;border-top:1px solid var(--line)">
        <div style="font-size:1.05rem">Total to charge <b id="gbuy-total" style="font-variant-numeric:tabular-nums">$0.00</b></div>
        <button class="btn" type="submit" id="gbuy-go" style="cursor:pointer" disabled>Charge the card &amp; email the certificate</button>
        <span class="muted" id="gbuy-warn" role="status" aria-live="polite" style="font-size:.82rem;color:#8f2318">Tick at least one package.</span>
      </div>
    </form>
  </div>
  <script>
  (function(){
    var P = ${gpJson}, MAXI = ${GIFT_MAX_ITEMS};
    var form = document.getElementById('gbuy'); if(!form) return;
    var totalEl = document.getElementById('gbuy-total'), expect = document.getElementById('gbuy-expect');
    var warn = document.getElementById('gbuy-warn'), btn = document.getElementById('gbuy-go');
    function usd(c){ return '$' + (c/100).toFixed(2); }
    function cents(id){
      var p = P[id]; if(!p) return 0;
      if(!p.binned) return p.base;
      var sel = form.querySelector('[data-gb="' + id + '"]');
      var n = sel ? parseInt(sel.value, 10) : p.min;
      if(!isFinite(n) || n < p.min) n = p.min;
      return p.base + Math.max(0, n - p.min) * p.extra * p.cleanings;
    }
    function recalc(){
      var total = 0, picked = 0;
      Object.keys(P).forEach(function(id){
        var c = cents(id);
        var out = form.querySelector('[data-gt="' + id + '"]'); if(out) out.textContent = usd(c);
        var box = form.querySelector('[data-gp="' + id + '"]');
        if(box && box.checked){ total += c; picked++; }
      });
      totalEl.textContent = usd(total);
      expect.value = String(total);
      var bad = picked === 0 ? 'Tick at least one package.'
        : picked > MAXI ? 'One certificate can hold at most ' + MAXI + ' packages.' : '';
      warn.textContent = bad;
      warn.style.display = bad ? 'inline' : 'none';
      btn.disabled = !!bad || total <= 0;
    }
    form.addEventListener('change', recalc);
    form.addEventListener('input', recalc);
    form.addEventListener('submit', function(e){
      var who = (form.elements.email.value || '').trim();
      var to = (form.elements.sendTo.value || '').trim() || who;
      if(!confirm('Charge ' + totalEl.textContent + ' to the card on file for ' + who
        + ' and email the certificate to ' + to + '?')) e.preventDefault();
    });
    recalc();
  })();
  </script>`;

  const paid = rows.filter((r) => r.status === "paid").length;
  const table = rows.length
    ? `<table><thead><tr><th>Certificate</th><th>Package</th><th>Bought by</th><th class="num">Paid</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(row).join("")}</tbody></table>`
    : `<div class="empty">${removedCount && !showAll
        ? `Nothing outstanding. ${removedCount} removed certificate${removedCount === 1 ? " is" : "s are"} hidden.`
        : "No gift certificates yet."}</div>`;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Gift certificates — Clean Bins 360</title><style>${PAGE_CSS}
  .ok{background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:9px;margin-bottom:16px}
  </style></head><body>
${navBar("gifts")}
<div class="wrap">
  <h1>Gift certificates</h1>
  <p class="sub">Holiday gift packages, bought by one person for another. The recipient calls <b>${esc(REDEEM_PHONE)}</b> and reads out their number; you look it up here and take their address. <b>Redeeming is what creates the Workiz job</b> &mdash; buying a gift deliberately doesn't.</p>

  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}

  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Look up a certificate</h2>${paid ? `<span class="pill">${paid} ready to redeem</span>` : ""}</div>
    <form method="GET" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="gifts" value="1">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Certificate number
        <input name="code" type="text" required value="${esc(codeQuery)}" placeholder="CB-ABC-123" autocomplete="off" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:220px;letter-spacing:1px;text-transform:uppercase"></label>
      <button class="btn" type="submit" style="cursor:pointer">Look it up</button>
    </form>
    <p class="muted" style="font-size:.8rem;margin:12px 0 0">Spacing and capitals don't matter &mdash; <b>cb abc 123</b> finds the same one as <b>CB-ABC-123</b>.</p>
  </div>

  ${panel}

  ${buyCard}

  <div class="daycard" style="padding:16px 18px">
    <div class="daycard__h"><h2>All certificates</h2>
      <span style="display:flex;gap:13px;align-items:center">${removedCount || showAll
        ? `<a href="/api/admin?gifts=1${showAll ? "" : "&all=1"}${codeQuery ? "&code=" + encodeURIComponent(codeQuery) : ""}" style="font-size:.82rem;color:var(--muted)">${
            showAll ? "Hide removed" : `Show ${removedCount} removed`}</a>` : ""}<span class="pill">${rows.length}</span></span></div>
    ${table}
  </div>
  <p class="muted" style="font-size:.84rem;margin-top:16px">Certificates never expire &mdash; a prepaid certificate is the buyer's money, so "redeem by ${esc(REDEEM_BY)}" on the email is encouragement only, and one presented later is still honoured.</p>
</div></body></html>`;
}

// Estimates for one-off work. Each row is a Stripe draft invoice; see lib/estimates.js for
// why a draft rather than a Stripe quote.
// removedCount / showAll: a sent estimate cannot be deleted in Stripe once it is finalised,
// only voided, so "Remove" leaves a void row behind and the owner quite reasonably reads that
// as the button not having worked. The row is hidden instead of deleted -- nothing is thrown
// away, and "Show removed" brings it back whenever the history is wanted.
function estimatesPage(rows, msg, err, newLink, removedCount, showAll) {
  const COLLECT_LABEL = { full: "Pay in full", deposit: "Deposit", on_completion: "On completion" };
  const STATE_COLOUR = {
    sent: ["#eef2ff", "#133cd1"], approved: ["#e7f7ed", "#12683a"],
    "awaiting payment": ["#fdeccd", "#8a5800"], paid: ["#e7f7ed", "#12683a"],
    declined: ["#fdecec", "#b5402f"], expired: ["#eef0f3", "#5b6470"], void: ["#eef0f3", "#5b6470"],
  };
  const pill = (s) => {
    const [bg, fg] = STATE_COLOUR[s] || ["#eef0f3", "#5b6470"];
    return `<span class="badge" style="background:${bg};color:${fg};padding:3px 9px;border-radius:999px;font-size:.76rem;font-weight:600">${esc(s)}</span>`;
  };
  const day = (ts) => ts ? new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" }) : "—";

  const body = rows.map((r) => `<tr>
    <td data-label="Customer"><b>${esc(r.name || r.email)}</b>${r.email && r.name ? `<div class="muted" style="font-size:.8rem">${esc(r.email)}</div>` : ""}</td>
    <td data-label="Work">${esc(r.service)}${r.options > 1 ? `<div class="muted" style="font-size:.8rem">${r.options} options</div>` : ""}</td>
    <td data-label="Total"><b>${esc(money(r.totalCents))}</b></td>
    <td data-label="Payment">${esc(COLLECT_LABEL[r.collect] || r.collect)}</td>
    <td data-label="Status">${pill(r.state)}</td>
    <td data-label="Expires">${esc(day(r.expires))}</td>
    <td data-label="">
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button type="button" class="btn--ghost" style="padding:6px 11px;border-radius:8px;cursor:pointer;font-size:.8rem"
          onclick="navigator.clipboard.writeText(this.dataset.link).then(()=>{this.textContent='Copied';setTimeout(()=>this.textContent='Copy link',1500)})"
          data-link="${esc(r.link)}">Copy link</button>
        ${r.hostedUrl ? `<a class="btn--ghost" style="padding:6px 11px;border-radius:8px;font-size:.8rem;text-decoration:none" href="${esc(r.hostedUrl)}" target="_blank" rel="noopener">Invoice</a>` : ""}
        ${r.state === "paid" ? "" : `<form method="POST" action="/api/admin" style="margin:0"
          onsubmit="return confirm('Remove this estimate for ${esc(String(r.name || r.email).replace(/'/g, ""))}? The customer's link will stop working.')">
          <input type="hidden" name="action" value="est_remove"><input type="hidden" name="id" value="${esc(r.id)}">
          <button class="btn--ghost" style="padding:6px 11px;border-radius:8px;cursor:pointer;font-size:.8rem;color:#b5402f">Remove</button>
        </form>`}
      </div>
    </td>
  </tr>`).join("");

  const opts = SERVICE_TYPES.map((s) => `<option>${esc(s)}</option>`).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Estimates — Clean Bins 360</title><style>${PAGE_CSS}
  .ok{background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:9px;margin-bottom:16px}
  .fld{display:flex;flex-direction:column;gap:5px}
  .fld label{font-size:.78rem;text-transform:uppercase;letter-spacing:.04em;color:#8a93a3;font-weight:600}
  .fld input,.fld select,.fld textarea{padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;background:#fff;width:100%}
  .grid3{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px}
  .linkbox{background:#eef5ff;border:1px solid #d5e3f7;border-radius:9px;padding:12px 14px;margin-bottom:16px;overflow-wrap:anywhere}
  </style></head><body>
${navBar("estimates")}
<div class="wrap">
  <h1>Estimates</h1>
  <p class="sub">Send a price for one-off work. The customer opens a link, sees their credit and what they owe, and approves it. Approving turns it into a real invoice in Stripe.</p>

  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  ${newLink ? `<div class="linkbox"><b>Send this link to the customer:</b><br>
    <code style="font-size:.85rem">${esc(newLink)}</code>
    <div style="margin-top:9px"><button type="button" class="btn" style="padding:7px 13px;cursor:pointer;font-size:.85rem"
      onclick="navigator.clipboard.writeText(this.dataset.link).then(()=>{this.textContent='Copied';setTimeout(()=>this.textContent='Copy link',1500)})"
      data-link="${esc(newLink)}">Copy link</button></div></div>` : ""}

  <div class="daycard" style="padding:20px;margin-bottom:22px">
    <div class="daycard__h"><h2>New estimate</h2></div>
    <form method="POST" action="/api/admin">
      <input type="hidden" name="action" value="est_new">
      <div class="grid3" style="margin-bottom:14px">
        <div class="fld"><label>Customer email</label><input name="email" type="email" required placeholder="them@example.com"></div>
        <div class="fld"><label>Name (if new)</label><input name="name" type="text" placeholder="Jeff Biesman"></div>
        <div class="fld"><label>Type of work</label><select name="service_type">${opts}</select></div>
      </div>
      <div class="fld" style="margin-bottom:14px">
        <label>Lines — one per line, as <b>description | price</b> or <b>description | qty | price</b></label>
        <textarea name="items" rows="4" required placeholder="Backyard pressure washing | 250
Side yard and driveway | 100"></textarea>
      </div>
      <details style="margin-bottom:14px">
        <summary style="cursor:pointer;color:var(--brand,#133cd1);font-size:.9rem;font-weight:600">Give them a second option to choose from</summary>
        <div class="grid3" style="margin-top:12px">
          <div class="fld"><label>Name this option</label><input name="label_a" placeholder="Option A — backyard only"></div>
          <div class="fld"><label>Name the second</label><input name="label_b" placeholder="Option B — everything"></div>
        </div>
        <div class="fld" style="margin-top:12px">
          <label>Second option’s lines</label>
          <textarea name="items_b" rows="4" placeholder="Backyard, side yard and driveway | 350"></textarea>
        </div>
        <p class="muted" style="font-size:.82rem;margin:10px 0 0">Leave this empty for an ordinary single-price estimate. The customer sees both side by side and picks one; the one they don’t pick is set aside.</p>
      </details>
      <div class="grid3" style="margin-bottom:14px">
        <div class="fld"><label>Payment</label>
          <select name="collect">
            <option value="full">Pay in full when approved</option>
            <option value="deposit">Deposit now, rest after the job</option>
            <option value="on_completion">Nothing now, invoice after the job</option>
          </select></div>
        <div class="fld"><label>Deposit ($, only for deposit)</label><input name="deposit" type="number" step="0.01" min="0.50" placeholder="e.g. 100"></div>
        <div class="fld"><label>Valid for (days)</label><input name="expiry_days" type="number" min="1" max="120" value="${DEFAULT_EXPIRY_DAYS}"></div>
      </div>
      <div class="fld" style="margin-bottom:14px"><label>Note to the customer (optional)</label><input name="memo" type="text" maxlength="300" placeholder="Thanks for considering us."></div>
      <label style="display:flex;gap:9px;align-items:center;margin:0 0 16px;font-size:.92rem">
        <input type="checkbox" name="send_email" value="1" checked style="width:auto"> Email the estimate to them now
      </label>
      <button class="btn" type="submit" style="cursor:pointer">Create estimate</button>
    </form>
    <p class="muted" style="font-size:.82rem;margin:14px 0 0">Nothing is charged and no email goes out until the customer approves. Any account credit they hold is shown on their page and comes off automatically.</p>
  </div>

  <div class="daycard">
    <div class="daycard__h"><h2>All estimates</h2>
      <span style="display:flex;gap:13px;align-items:center">${removedCount || showAll
        ? `<a href="/api/admin?estimates=1${showAll ? "" : "&all=1"}" style="font-size:.82rem;color:var(--muted)">${
            showAll ? "Hide removed" : `Show ${removedCount} removed`}</a>` : ""}<span class="pill">${rows.length}</span></span></div>
    ${rows.length
      ? `<table><thead><tr><th>Customer</th><th>Work</th><th>Total</th><th>Payment</th><th>Status</th><th>Expires</th><th></th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">${removedCount && !showAll
          ? `Nothing outstanding. ${removedCount} removed estimate${removedCount === 1 ? " is" : "s are"} hidden.`
          : "No estimates yet. Create one above."}</div>`}
  </div>
</div></body></html>`;
}

// Private office notes on one customer. Looked up by email, because the dashboard has no
// per-customer page: the lookup is a plain GET so the page can be bookmarked and refreshed.
function notesPage(c, email, msg, err) {
  const dayLabel = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "")
    ? new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
    : "";
  const entries = (c && c.notes) || [];
  const log = entries.map((n) => `<li style="padding:10px 0;border-bottom:1px solid var(--line,#e8eef7);list-style:none">
      <div class="muted" style="font-size:.76rem;text-transform:uppercase;letter-spacing:.04em;font-weight:600">${esc(dayLabel(n.day) || "no date")}</div>
      <div style="margin-top:2px;overflow-wrap:anywhere">${esc(n.text)}</div></li>`).join("");

  const who = c
    ? `<div class="daycard" style="padding:18px;margin-bottom:22px">
    <div class="daycard__h"><h2>${esc(c.name || c.email || email)}</h2><span class="pill">${entries.length} note${entries.length === 1 ? "" : "s"}</span></div>
    ${c.name && c.email ? `<p class="muted" style="font-size:.85rem;margin:0 0 14px">${esc(c.email)}</p>` : ""}

    <form method="POST" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin:0 0 6px">
      <input type="hidden" name="action" value="note_add">
      <input type="hidden" name="email" value="${esc(c.email || email)}">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600;flex:1;min-width:260px">Add a note
        <input name="note" type="text" maxlength="300" required placeholder="Called today, upgraded 2 bins to 3" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit"></label>
      <button class="btn" type="submit" style="cursor:pointer">Save note</button>
    </form>
    <p class="muted" style="font-size:.8rem;margin:0 0 16px">Today's date is added for you. Up to 300 characters each.</p>

    ${entries.length
      ? `<ul style="margin:0;padding:0">${log}</ul>
    <form method="POST" action="/api/admin" style="margin:16px 0 0"
      onsubmit="return confirm('Delete every note for this customer? This cannot be undone.')">
      <input type="hidden" name="action" value="note_clear">
      <input type="hidden" name="email" value="${esc(c.email || email)}">
      <button class="btn--ghost" style="padding:8px 13px;border-radius:8px;cursor:pointer">Clear all notes</button>
    </form>`
      : `<div class="empty">No notes yet for this customer.</div>`}
  </div>`
    : (email ? `<div class="err">No customer found with that email.</div>` : "");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Customer notes — Clean Bins 360</title><style>${PAGE_CSS}
  .ok{background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:9px;margin-bottom:16px}
  </style></head><body>
${navBar("notes")}
<div class="wrap">
  <h1>Customer notes</h1>
  <p class="sub">A dated record of calls and changes, kept on the customer's file. <b>Private to you</b> — the customer never sees it, and it is not sent to Workiz or the driver.</p>

  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}

  <div class="daycard" style="padding:16px 18px;margin-bottom:22px">
    <div class="daycard__h"><h2>Find a customer</h2></div>
    <form method="GET" action="/api/admin" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end">
      <input type="hidden" name="notes" value="1">
      <label style="display:flex;flex-direction:column;gap:5px;font-size:.82rem;color:#42506a;font-weight:600">Customer email
        <input name="email" type="email" required value="${esc(email)}" style="padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;min-width:260px"></label>
      <button class="btn" type="submit" style="cursor:pointer">Open notes</button>
    </form>
  </div>

  ${who}

  <p class="muted" style="font-size:.84rem">Not to be confused with the <b>Notes</b> box under &ldquo;Update a customer's details&rdquo; on the Route page — that one prints on the driver's route sheet and goes into Workiz. These notes stay here.</p>
</div></body></html>`;
}

function pricingPage(p, msg, err) {
  const money = (id, label) =>
    `<div class="fld"><label>${label}</label><div class="pricewrap"><span class="dollar">$</span><input name="${id}" type="number" step="1" min="1" value="${esc(p[id])}" required></div></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Pricing — Clean Bins 360</title><style>${PAGE_CSS}
  .fld{display:flex;flex-direction:column;gap:6px}
  .fld label{font-size:.82rem;color:#42506a;font-weight:600}
  .pricewrap{display:flex;align-items:center;border:1px solid #dbe4f0;border-radius:9px;overflow:hidden;background:#fff}
  .pricewrap .dollar{padding:0 4px 0 12px;color:#8a93a3}
  .pricewrap input{border:none;padding:12px 12px 12px 4px;font:inherit;width:100%;outline:none}
  .ok{background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:9px;margin-bottom:16px}
  .prow{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px}
  </style></head><body>
${navBar("pricing")}
<div class="wrap">
  <h1>Pricing</h1>
  <p class="sub">Set your plan prices in one place. This drives the homepage cards, the sign-up form, <b>and</b> the amount charged at checkout.</p>
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}
  <div class="daycard" style="padding:22px">
    <form method="POST" action="/api/admin">
      <input type="hidden" name="action" value="set_prices">
      <div class="prow">
        ${money("monthly_base", "Monthly — base price (first 2 bins)")}
        ${money("monthly_additional", "Monthly — each additional bin")}
        ${money("bimonthly_base", "Bi-Monthly — base price (first 2 bins)")}
        ${money("bimonthly_additional", "Bi-Monthly — each additional bin")}
        ${money("quarterly_base", "Quarterly — base price (first 2 bins)")}
        ${money("quarterly_additional", "Quarterly — each additional bin")}
        ${money("biannual_base", "Bi-Annual — base price (first 2 bins)")}
        ${money("biannual_additional", "Bi-Annual — each additional bin")}
        ${money("ondemand_base", "On Demand — base price (first 2 bins)")}
        ${money("ondemand_additional", "On Demand — each additional bin")}
      </div>
      <button class="btn" type="submit" style="margin-top:20px;cursor:pointer">Save prices</button>
    </form>
    <p class="muted" style="font-size:.84rem;margin:16px 0 0">Prices update on the website right away. The amount charged at checkout follows within about 5 minutes.</p>
  </div>
</div></body></html>`;
}

function promosPage(promos, msg, err) {
  const rows = promos.map((p) => `<tr>
    <td data-label="Code"><span class="code">${esc(p.code)}</span></td>
    <td data-label="Discount"><b>${esc(p.discount)}</b></td>
    <td data-label="Used">${p.used}${p.limit ? " / " + p.limit : ""}</td>
    <td data-label="Expires">${p.expires ? esc(p.expires) : "<span class='muted'>Never</span>"}</td>
    <td data-label="Status">${p.active ? "<span class='pill'>Active</span>" : "<span class='muted'>Off</span>"}</td>
    <td data-label="">${p.active
      ? `<form method="POST" action="/api/admin" style="margin:0"><input type="hidden" name="action" value="promo_off"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn--ghost" style="padding:7px 12px;border-radius:8px;cursor:pointer">Turn off</button></form>`
      : `<form method="POST" action="/api/admin" style="margin:0"><input type="hidden" name="action" value="promo_on"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn--ghost" style="padding:7px 12px;border-radius:8px;cursor:pointer">Turn on</button></form>`}</td>
  </tr>`).join("");

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Promo codes — Clean Bins 360</title><style>${PAGE_CSS}
  .fld{display:flex;flex-direction:column;gap:5px}
  .fld label{font-size:.78rem;text-transform:uppercase;letter-spacing:.04em;color:#8a93a3;font-weight:600}
  .fld input,.fld select{padding:11px 12px;border:1px solid #dbe4f0;border-radius:9px;font:inherit;background:#fff}
  .ok{background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:9px;margin-bottom:16px}
  .grid4{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;align-items:end}
  </style></head><body>
${navBar("promos")}
<div class="wrap">
  <h1>Promo codes</h1>
  <p class="sub">Create a discount code customers can enter in the <b>Coupon code</b> box at checkout. Discounts apply to the first service.</p>

  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  ${msg ? `<div class="ok">${esc(msg)}</div>` : ""}

  ${neighborhoodCard()}

  <div class="daycard" style="padding:20px">
    <div class="daycard__h"><h2>Create a new code</h2></div>
    <form method="POST" action="/api/admin">
      <input type="hidden" name="action" value="promo_new">
      <div class="grid4">
        <div class="fld"><label>Code</label><input name="code" placeholder="SPRING20" required></div>
        <div class="fld"><label>Discount type</label>
          <select name="type"><option value="amount">$ off</option><option value="percent">% off</option></select>
        </div>
        <div class="fld"><label>Amount</label><input name="value" type="number" step="0.01" min="0.01" placeholder="20" required></div>
        <div class="fld"><label>Usage limit</label><input name="max_redemptions" type="number" min="1" placeholder="Unlimited"></div>
        <div class="fld"><label>Expires in (days)</label><input name="expires_days" type="number" min="1" placeholder="Never"></div>
        <div class="fld"><button class="btn" type="submit" style="cursor:pointer">Create code</button></div>
      </div>
    </form>
    <p class="muted" style="font-size:.84rem;margin:14px 0 0">Usage limit and expiry are optional — leave blank for a code that never runs out.</p>
  </div>

  <div class="daycard">
    <div class="daycard__h"><h2>Existing codes</h2><span class="pill">${promos.length}</span></div>
    ${promos.length
      ? `<table><thead><tr><th>Code</th><th>Discount</th><th>Used</th><th>Expires</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : `<div class="empty">No promo codes yet. Create one above.</div>`}
  </div>
  <p class="muted" style="font-size:.84rem">Codes can be turned off but never deleted, so your records stay intact. A code that's off will simply be rejected at checkout.</p>
</div></body></html>`;
}

export default async function handler(req, res) {
  // Logout (folded in here to stay under Vercel Hobby's 12-function limit)
  if (/[?&]logout=1/.test(req.url || "")) {
    res.statusCode = 302;
    res.setHeader("Set-Cookie", clearAdminCookie());
    res.setHeader("Location", "/api/admin");
    return res.end();
  }

  const authed = !!verifyAdminSession(getCookie(req, "cb_admin"));

  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") { try { body = Object.fromEntries(new URLSearchParams(body)); } catch { body = {}; } }
    body = body || {};

    // Plan-switch preview renders a confirmation page (not a redirect).
    if (authed && body.action === "switch_preview") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try { res.statusCode = 200; return res.end(switchPreviewPage(await switchPlan(body.email, body.plan, body.bins, false))); }
      catch (e) { res.statusCode = 302; res.setHeader("Location", "/api/admin?err=" + encodeURIComponent(e.message || "Couldn't preview.")); return res.end(); }
    }
    if (authed && body.action === "trash_preview") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try { res.statusCode = 200; return res.end(trashdayPage({ preview: await reconcileTrashDays(body.csv || ""), csv: body.csv || "" }, "", "")); }
      catch (e) { res.statusCode = 200; return res.end(trashdayPage(null, "", e.message || "Couldn't read that CSV.")); }
    }
    if (authed && body.action === "schedule_preview") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try { res.statusCode = 200; return res.end(schedulePreviewPage(await schedulePlan(body.email, body.plan, body.bins, body.start, body.price, body.charge_today, false))); }
      catch (e) { res.statusCode = 302; res.setHeader("Location", "/api/admin?err=" + encodeURIComponent(e.message || "Couldn't preview.")); return res.end(); }
    }
    if (authed && body.action === "promo_move") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try { res.statusCode = 200; return res.end(promoMovePage(await promoMove(body.email, body.code, body.bins, false))); }
      catch (e) { res.statusCode = 302; res.setHeader("Location", "/api/admin?promos=1&err=" + encodeURIComponent(e.message || "Couldn't review that change.")); return res.end(); }
    }
    if (authed && body.action === "deal_preview") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try { res.statusCode = 200; return res.end(dealPreviewPage(await dealCustomer(body, false))); }
      catch (e) { res.statusCode = 302; res.setHeader("Location", "/api/admin?deals=1&err=" + encodeURIComponent(e.message || "Couldn't review that customer.")); return res.end(); }
    }
    if (authed && body.action === "login_link") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      try {
        const base = "https://" + (req.headers.host || "cleanbins360-backend.vercel.app");
        res.statusCode = 200; return res.end(loginLinkResultPage(await sendLoginLink(body.email, base)));
      } catch (e) { res.statusCode = 302; res.setHeader("Location", "/api/admin?err=" + encodeURIComponent(e.message || "Couldn't create the login link.")); return res.end(); }
    }

    // Promo actions — only for an already-authenticated owner, never part of the login path.
    if (authed && body.action) {
      let q = "?promos=1";
      try {
        if (body.action === "partner_new") {
          const c = await createPartner(body);
          q = "?partners=1&ok=" + encodeURIComponent("Partner " + c + " created.");
        }
        else if (body.action === "promo_move_confirm") {
          const r = await promoMove(body.email, body.code, body.bins, true);
          q = "?promos=1&ok=" + encodeURIComponent(r.name + " moved to $" + r.amount + " per service for " + r.bins + " bins — from " + r.nextLabel + ". Nothing was charged today.");
        }
        else if (body.action === "deal_update") {
          const d = await dealUpdate(body);
          q = "?deals=1&ok=" + encodeURIComponent(d.name + "’s details saved.");
        }
        else if (body.action === "deal_create") {
          const d = await dealCustomer(body, true);
          const bits = [(d.reuse ? "Updated " : "Added ") + d.name + " (" + d.campaignLabel + ")"];
          if (d.creditCents > 0) bits.push("$" + d.credit + " credit applied");
          if (d.code) bits.push("referral code " + d.code);
          bits.push(d.mcNote);
          if (d.zapNote) bits.push(d.zapNote);
          q = "?deals=1&ok=" + encodeURIComponent(bits.join(" · ") + " — now create their job in Workiz.");
        }
        else if (body.action === "promo_new") q += "&ok=" + encodeURIComponent("Code " + (await createPromo(body)) + " created.");
        else if (body.action === "promo_off") { await setPromoActive(body.id, false); q += "&ok=" + encodeURIComponent("Code turned off."); }
        else if (body.action === "promo_on") { await setPromoActive(body.id, true); q += "&ok=" + encodeURIComponent("Code turned back on."); }
        else if (body.action === "set_prices") { await writePrices(body); q = "?pricing=1&ok=" + encodeURIComponent("Prices saved."); }
        else if (body.action === "set_bins") {
          const r = await setSubscriptionBins(body.email, body.bins);
          q = "?ok=" + encodeURIComponent(`${r.name} — now billed for ${r.bins} bins ($${r.amount}/cycle) starting next cycle.`);
        }
        else if (body.action === "set_details") {
          const r = await setCustomerDetails(body);
          q = "?ok=" + encodeURIComponent(`${r.name} \u2014 updated their ${r.fields}. It shows on the route now.`);
        }
        else if (body.action === "set_date") {
          const r = await setSubscriptionDate(body.email, body.date);
          q = "?ok=" + encodeURIComponent(`${r.name} — next charge moved to ${r.dateLabel} (nothing charged now, customer not notified).`);
        }
        else if (body.action === "align_date") {
          const r = await setSubscriptionDate(body.email, body.date);
          q = "?upcoming=offcycle&ok=" + encodeURIComponent(`${r.name} — next charge moved to ${r.dateLabel}. No charge now, customer not notified.`);
        }
        else if (body.action === "charge_align") {
          const r = await chargeNowAlign(body.email);
          q = "?upcoming=offcycle&ok=" + encodeURIComponent(`${r.customer} — charged $${r.charged} today, next renewal ${r.renews} (on the 1st).`);
        }
        else if (body.action === "pause_sub") {
          const r = await pauseSubscription(body.email, body.resume_on);
          const skipped = !r.resumeLabel ? ""
            : r.skips === 0 ? ` Heads up: no charge falls inside that window, so nothing is actually skipped${r.nextLabel ? ` — their ${r.nextLabel} charge still goes out` : ""}.`
            : r.skips === 1 ? ` Their ${r.nextLabel || "next"} charge is skipped.`
            : ` About ${r.skips} charges fall inside the pause — check that's what you meant.`;
          q = "?ok=" + encodeURIComponent(r.changed
            ? `${r.name} — still paused; the resume date is now ${r.resumeLabel}.${skipped}`
            : r.resumeLabel
            ? `${r.name} — paused, and billing starts again by itself on ${r.resumeLabel}. Nothing to remember.${skipped} Card kept on file, customer not notified.`
            : `${r.name} — paused with no resume date, so billing stays off until you click Resume. Card kept on file, customer not notified.`);
        }
        else if (body.action === "resume_sub") {
          const r = await resumeSubscription(body.email);
          q = "?ok=" + encodeURIComponent(`${r.name} — subscription resumed. Billing continues on their normal cycle.`);
        }
        else if (body.action === "trash_apply") {
          const r = await applyTrashDays(body.csv || "");
          const bits = [`${r.done} trash day${r.done === 1 ? "" : "s"} corrected`];
          if (r.noop) bits.push(`${r.noop} already correct`);
          if (r.failed.length) bits.push(`${r.failed.length} couldn't be updated`);
          if (r.remaining) bits.push(`${r.remaining} not reached \u2014 run it again`);
          q = "?trashday=1&ok=" + encodeURIComponent(bits.join(", ") + ".");
        }
        else if (body.action === "workiz_apply") {
          const r = await workizSync(true);
          q = "?workiz=1&ok=" + encodeURIComponent(`Workiz import applied — ${r.changes.length} customer(s) updated.`);
        }
        else if (body.action === "fp_retry") {
          const r = await retryWithCard(body.invoice, body.pm);
          if (!r.ok) throw new Error(`${r.name}: the charge didn't go through \u2014 ${r.message} Nothing else was changed.`);
          q = "?failed=1&ok=" + encodeURIComponent(`${r.name}: charged ${money(r.amount)} to ${r.card}. That card is now used for their future renewals.`);
        }
        else if (body.action === "ref_backfill") {
          const r = await referralBackfill();
          const bits = [`${r.done} customer${r.done === 1 ? "" : "s"} given a referral code`];
          if (r.failed.length) bits.push(`${r.failed.length} failed`);
          if (r.remaining) bits.push(`${r.remaining} not reached \u2014 run it again`);
          q = "?referrals=1&ok=" + encodeURIComponent(bits.join(", ") + ".");
        }
        else if (body.action === "ref_push") {
          const r = await referralPushMailchimp();
          const bits = [];
          if (r.createdField) bits.push(`created the ${REFCODE_TAG} field`);
          bits.push(`${r.pushed} code${r.pushed === 1 ? "" : "s"} written to Mailchimp`);
          if (r.notInAudience) bits.push(`${r.notInAudience} not on the audience (left alone)`);
          if (r.failed.length) bits.push(`${r.failed.length} failed`);
          if (r.remaining) bits.push(`${r.remaining} not reached \u2014 run it again`);
          q = "?referrals=1&ok=" + encodeURIComponent(bits.join(", ") + ".");
        }
        else if (body.action === "fp_note") {
          const r = await setFollowupNote(body.invoice, body.note);
          q = "?failed=1&ok=" + encodeURIComponent(`${r.name}: note ${r.cleared ? "cleared" : "saved"}.`);
        }
        else if (body.action === "est_new") {
          // A second set of lines turns this into a choice. One option stays the normal case.
          const estOptions = [{ label: body.label_a, itemsText: body.items }];
          if (String(body.items_b || "").trim()) estOptions.push({ label: body.label_b, itemsText: body.items_b });
          const r = await createEstimate({
            email: body.email, name: body.name, serviceType: body.service_type,
            options: estOptions, collect: body.collect, depositDollars: body.deposit,
            expiryDays: body.expiry_days, memo: body.memo,
          });
          // Emailing is best-effort: the estimate exists either way, and she always has the
          // link to send herself, so a mail problem must not read as a failure to create it.
          let sent = "";
          if (String(body.send_email || "") === "1") {
            try {
              const link = backendUrl(req, "/api/dashboard?estimate=" + encodeURIComponent(makeEstimateToken(r.invoice.id)));
              const est = await readEstimate(r.invoice.id);
              // sendEmail fails SOFT - it returns { ok: false } rather than throwing, and with
              // no Resend key it returns { skipped: true }. Checking the result is the only way
              // to avoid telling her it was emailed when it never left.
              const sendRes = await sendEmail({
                to: r.customer.email,
                subject: "Your estimate from Clean Bins 360",
                html: estimateEmail({
                  name: (r.customer.name || "").split(" ")[0], service: est.service, memo: est.memo,
                  totalText: money(est.totals.totalCents),
                  creditText: est.totals.creditAppliedCents > 0 ? money(est.totals.creditAppliedCents) : "",
                  dueLabel: est.collect === "deposit" ? "Due today" : "Amount due",
                  dueText: money(est.collect === "deposit" ? est.totals.dueNowCents : est.totals.netCents),
                  expiresText: est.expires ? bizDate(est.expires, "") : "", url: link,
                }),
              });
              sent = sendRes && sendRes.ok
                ? " Emailed to them."
                : " Couldn't email it — send them the link below instead.";
            } catch (e) { sent = " Couldn't email it — send them the link below instead."; }
          }
          q = "?estimates=1&made=" + encodeURIComponent(r.invoice.id) + "&ok="
            + encodeURIComponent(`Estimate for ${r.customer.email} created — ${money(r.invoice.total)}. Nothing is charged until they approve it.${sent}`);
        }
        else if (body.action === "est_remove") {
          const r = await deleteEstimate(body.id);
          const bits = [];
          if (r.removed) bits.push(r.removed + " deleted");
          if (r.voided) bits.push(r.voided + " voided");
          q = "?estimates=1&ok=" + encodeURIComponent(
            `${r.name}: ${r.service || "estimate"} removed (${bits.join(", ") || "nothing to remove"}). Their link no longer works.`);
        }
        else if (body.action === "gift_buy") {
          // Which packages were ticked, and how many bins for each. Read from the form by
          // name so an unticked box simply isn't there, and never from a list the browser
          // could pad with a package that doesn't exist.
          const picked = Object.keys(GIFT_PACKAGES)
            .filter((id) => !GIFT_PACKAGES[id].hidden && String(body["pick_" + id] || "") === "1")
            .map((id) => ({ pkgId: id, bins: GIFT_PACKAGES[id].binned ? parseInt(body["bins_" + id], 10) || GIFT_MIN_BINS : 0 }));
          if (!picked.length) throw new Error("Tick at least one gift package.");
          if (picked.length > GIFT_MAX_ITEMS) throw new Error(`That is more than ${GIFT_MAX_ITEMS} packages on one certificate \u2014 sell it as two.`);
          const gcust = await findCustomerByEmail(String(body.email || "").trim());
          if (!gcust) throw new Error("No customer in Stripe with that email, so there is no card on file. Check the spelling, or send them the gift shop link instead.");
          const gsubs = await stripe("subscriptions?customer=" + gcust.id + "&status=all&limit=10");
          const gpm = await resolveCard(gcust, gsubs);
          let gcard = "";
          if (gpm) { try { const c = await stripe("payment_methods/" + gpm); if (c.card && c.card.last4) gcard = " (" + (c.card.brand || "card") + " \u2022\u2022\u2022\u2022 " + c.card.last4 + ")"; } catch (e) { /* label only */ } }
          const r = await chargeGiftOnFile({
            items: picked, customer: gcust, paymentMethod: gpm,
            buyerName: body.buyerName, buyerEmail: body.sendTo,
            area: body.area, note: body.note, expectCents: body.expect,
          });
          const mailed = r.emailed
            ? ` The certificate was emailed to ${r.to} to forward on.`
            : ` The money is taken, but the certificate email did NOT send \u2014 press Resend on its row below.`;
          q = "?gifts=1&code=" + encodeURIComponent(r.code) + "&ok=" + encodeURIComponent(
            `${money(r.cents)} charged to ${r.customer}'s card${gcard}. Certificate ${r.code} \u2014 ${r.summary} \u2014 is ready to redeem.${mailed}`);
        }
        else if (body.action === "gift_redeem") {
          const r = await redeemGift({
            code: body.code, name: body.name, email: body.email, phone: body.phone,
            address: body.address, city: body.city, state: "CA", zip: body.zip,
            trashDay: body.trashDay, notes: body.notes,
          });
          // The Workiz hand-off is deliberately not fatal — the certificate is already spent
          // and the customer is on the phone, so say plainly what did and didn't happen.
          const z = r.zap || {};
          const workiz = z.ok ? " Their job has been sent to Workiz."
            : z.skipped ? " No Workiz hook is configured yet, so add their job in Workiz by hand."
            : " Workiz didn't accept it — add their job in Workiz by hand.";
          q = "?gifts=1&ok=" + encodeURIComponent(`${r.code} redeemed for ${r.name} (${r.packageName}).${workiz}`);
        }
        else if (body.action === "gift_void") {
          const r = await voidGift(body.code);
          const money_ = r.refunded ? ` ${money(r.refunded)} refunded to ${r.buyer}.` : " Nothing was charged, so there was nothing to refund.";
          q = "?gifts=1&ok=" + encodeURIComponent(`${r.code} removed.${money_}`);
        }
        else if (body.action === "gift_resend") {
          const r = await resendCertificate(body.code);
          q = "?gifts=1&ok=" + encodeURIComponent(`Certificate ${r.code} emailed to ${r.to} again.`);
        }
        else if (body.action === "note_add") {
          const r = await addCustomerNote(body.email, body.note);
          const rolled = r.dropped ? ` The ${r.dropped} oldest note${r.dropped === 1 ? " was" : "s were"} dropped to make room.` : "";
          q = "?notes=1&email=" + encodeURIComponent(String(body.email || "")) + "&ok=" + encodeURIComponent(`${r.name}: note saved.${rolled}`);
        }
        else if (body.action === "note_clear") {
          const r = await clearCustomerNotes(body.email);
          q = "?notes=1&email=" + encodeURIComponent(String(body.email || "")) + "&ok=" + encodeURIComponent(`${r.name}: all ${r.had} note${r.had === 1 ? "" : "s"} deleted.`);
        }
        else if (body.action === "fp_draft") {
          const r = await chargeDraftNow(body.invoice, Number(body.expect));
          if (!r.ok) throw new Error(`${r.name}: the charge didn't go through \u2014 ${r.message}`);
          q = "?failed=1&ok=" + encodeURIComponent(`${r.name}: charged ${money(r.amount)} for their renewal.`);
        }
        else if (body.action === "ch_reminder") {
          const started = Date.now(), plan = await reminderPlan(body.day);
          const r = await loadReminder(plan, Math.max(1000, 50000 - (Date.now() - started)));
          const done = `Loaded ${r.loaded} customer${r.loaded === 1 ? "" : "s"} under the tag \u201c${plan.tag}\u201d${r.removed ? `, untagged ${r.removed}` : ""}. No email was sent.`;
          const left = (r.errors.length ? ` ${r.errors.length} failed (${r.errors[0]}).` : "") + (r.remaining ? ` ${r.remaining} not done yet.` : "");
          q = "?reminder=" + plan.day + (left ? "&err=" + encodeURIComponent(done + left + " Load again before sending the campaign.") : "&ok=" + encodeURIComponent(done));
        }
        else if (body.action === "ch_cancel_dup") {
          const r = await cancelDuplicateSub(body.sub);
          q = "?charges=1&ok=" + encodeURIComponent(`${r.name}: duplicate subscription cancelled quietly (no email). Their other subscription stays active.`);
        }
        else if (body.action === "ch_credit") {
          const r = await clearCredit(body.customer, parseInt(body.balance, 10), body.sub);
          q = "?charges=1&ok=" + encodeURIComponent(`${r.name}: cleared a ${money(r.cleared)} credit. Next charge is now ${money(r.amountDue)} (Stripe preview).`);
        }
        else if (body.action === "ch_proration") {
          const r = await removePendingProration(body.customer, body.item, body.sub);
          q = "?charges=1&ok=" + encodeURIComponent(`Removed a leftover proration of ${money(r.removed)}. Next charge is now ${money(r.amountDue)} (Stripe preview).`);
        }
        else if (body.action === "ch_realign") {
          const sub = await stripe(`subscriptions/${body.sub}?expand[]=customer`);
          const subs = await stripe("subscriptions?customer=" + sub.customer.id + "&status=all&limit=10");
          const pm = await resolveCard(sub.customer, subs);
          if (!pm) throw new Error("This customer has no saved payment method \u2014 add one in Stripe first. Nothing was changed.");
          const r = await realignToNextCharge(body.sub, pm);
          q = "?charges=1&ok=" + encodeURIComponent(`${r.name}: next charge is now a full ${money(r.amountDue)} on ${bizDate(r.anchorTs, "the same date")}. Verified by Stripe; nothing charged now.`);
        }
        else if (body.action === "rp_check") {
          const r = await checkReprice(body.sub);
          if (r.problems.length) throw new Error(r.c.name + ": " + r.problems.join("; "));
          const when = bizDate(r.c.next, "the next renewal");
          q = "?reprice=1&ok=" + encodeURIComponent(r.trial
            ? `${r.c.name}: Stripe confirms nothing is charged now and the trial still ends ${when}. The first charge (${money(r.c.target)}) is re-checked by Stripe the moment you apply.`
            : `${r.c.name}: Stripe confirms the next charge on ${when} would be ${money(r.c.target)} (${r.c.bins} bins), no proration, nothing charged now. Nothing was changed.`);
        }
        else if (body.action === "rp_keep") {
          const r = await setArrangement(body.sub, { keep: true, note: body.note });
          q = "?reprice=1&ok=" + encodeURIComponent(`${r.name} keeps their current price. Recorded in Stripe with your note; no tool will change it.`);
        }
        else if (body.action === "rp_unkeep") {
          const r = await clearArrangement(body.sub);
          q = "?reprice=1&ok=" + encodeURIComponent(`${r.name}: special arrangement removed. Their price hasn't changed.`);
        }
        else if (body.action === "rp_orphan_ok") {
          const r = await markNoSubscriptionOk(body.customer);
          q = "?reprice=1&ok=" + encodeURIComponent(`${r.name}: confirmed no subscription. The warning is cleared.`);
        }
        else if (body.action === "rp_one") {
          const cur = await stripe("subscriptions/" + body.sub);
          const r = cur.status === "trialing"
            ? await repriceTrialByRecreate(body.sub, { allowReview: body.allow_review === "1" })
            : await repriceOne(body.sub, { allowReview: body.allow_review === "1" });
          if (r.recreated) body.sub = r.recreated;   // any note goes on the new subscription
          if (body.note && String(body.note).trim()) await setArrangement(body.sub, { keep: false, note: body.note });
          q = "?reprice=1&ok=" + encodeURIComponent(r.noop ? `${r.c.name} is already on the new price.`
            : `${r.c.name}: next charge on ${bizDate(r.c.next, "their renewal")} is now ${money(r.c.target)} (was ${money(r.c.current)}). Verified by Stripe; nothing charged now.`);
        }
        else if (body.action === "rp_all") {
          const r = await repriceAllReady();
          const parts = [`Repriced ${r.done} of ${r.total}`];
          if (r.noop) parts.push(`${r.noop} were already done`);
          if (r.remaining) parts.push(`${r.remaining} left \u2014 press Apply all again to finish`);
          q = "?reprice=1&ok=" + encodeURIComponent(parts.join(" \u00b7 ") + ". Every change verified by Stripe; nothing charged now.");
          if (r.failed.length) q += "&err=" + encodeURIComponent(`${r.failed.length} not changed (old price kept): ` + r.failed.slice(0, 5).join(" | ").slice(0, 900));
        }
        else if (body.action === "rp_undo") {
          const r = await undoReprice(body.sub);
          q = "?reprice=1&ok=" + encodeURIComponent(`${r.name} is back on their previous price (${money(r.total)}). Verified by Stripe.`);
        }
        else if (body.action === "mc_one") {
          const r = await applyMailchimpOne(body.email);
          q = "?mailchimp=1&ok=" + encodeURIComponent(r.msg);
        }
        else if (body.action === "mc_apply") {
          const r = await applyMailchimpAll();
          q = "?mailchimp=1&ok=" + encodeURIComponent(`Mailchimp tags updated for ${r.done} of ${r.total} people${r.errs ? ` (${r.errs} failed)` : ""}${r.remaining ? ` — ${r.remaining} left, click Apply all again to finish` : ""}. Nobody was unsubscribed.`);
        }
        else if (body.action === "workiz_one") {
          const r = await workizOne(body.cust);
          q = "?audit=1" + (body.only === "issues" ? "&only=issues" : "") + "&ok=" + encodeURIComponent(r.msg);
        }
        else if (body.action === "fix_qty") {
          const r = await fixInvoiceQuantities();
          q = "?audit=1&ok=" + encodeURIComponent(`Invoice bin quantities restored for ${r.fixed} customer${r.fixed === 1 ? "" : "s"} — totals and billing dates unchanged, nobody charged.`);
        }
        else if (body.action === "backfill") {
          const r = await backfillMeta();
          q = "?ok=" + encodeURIComponent(`Metadata backfilled — ${r.updated} of ${r.scanned} customers updated (plan, bins, address, source). Trash day & gate code come from Workiz and weren't touched.`);
        }
        else if (body.action === "switch_confirm") {
          const r = await switchPlan(body.email, body.plan, body.bins, true);
          q = "?ok=" + encodeURIComponent(`${r.customer} switched — charged $${r.charged} today, next renews ${r.renews}.`);
        }
        else if (body.action === "schedule_confirm") {
          const r = await schedulePlan(body.email, body.plan, body.bins, body.start, body.price, body.charge_today, true);
          const ctMsg = r.ctAmount && r.ctAmount !== "0.00" ? ` They were charged $${r.ctAmount} right now.` : " (nothing charged today).";
          q = "?ok=" + encodeURIComponent(`${r.customer} scheduled — recurring charge $${r.amount} starting ${r.startLabel}.${ctMsg}`);
        }
      } catch (e) {
        if (body.action === "set_prices") q = "?pricing=1&err=" + encodeURIComponent(e.message || "Couldn't save prices.");
        else if (body.action === "set_bins") q = "?err=" + encodeURIComponent(e.message || "Couldn't update bins.");
        else if (body.action === "set_details") q = "?err=" + encodeURIComponent(e.message || "Couldn't update the customer's details.");
        else if (body.action === "set_date") q = "?err=" + encodeURIComponent(e.message || "Couldn't update the renewal date.");
        else if (body.action === "align_date") q = "?upcoming=offcycle&err=" + encodeURIComponent(e.message || "Couldn't move the renewal date.");
        else if (body.action === "charge_align") q = "?upcoming=offcycle&err=" + encodeURIComponent(e.message || "Couldn't charge & align this customer.");
        else if (body.action === "trash_apply") q = "?trashday=1&err=" + encodeURIComponent(e.message || "Couldn't update trash days.");
        else if (body.action === "workiz_apply") q = "?workiz=1&err=" + encodeURIComponent(e.message || "Workiz import failed.");
        else if (String(body.action || "").startsWith("promo_move")) q = "?promos=1&err=" + encodeURIComponent(e.message || "That change didn't go through — nothing was altered.");
        else if (String(body.action || "").startsWith("deal_")) q = "?deals=1&err=" + encodeURIComponent(e.message || "Couldn't add that customer — nothing was changed.");
        else if (String(body.action || "").startsWith("ref_")) q = "?referrals=1&err=" + encodeURIComponent(e.message || "Couldn't update referral codes.");
        else if (String(body.action || "").startsWith("est_")) q = "?estimates=1&err=" + encodeURIComponent(e.message || "Couldn't create that estimate \u2014 nothing was saved.");
        else if (String(body.action || "").startsWith("gift_")) q = "?gifts=1" + (body.code ? "&code=" + encodeURIComponent(String(body.code)) : "") + "&err=" + encodeURIComponent(e.message || "Couldn't do that \u2014 nothing was changed.");
        else if (String(body.action || "").startsWith("note_")) q = "?notes=1&email=" + encodeURIComponent(String(body.email || "")) + "&err=" + encodeURIComponent(e.message || "Couldn't save that note \u2014 nothing was changed.");
        else if (String(body.action || "").startsWith("fp_")) q = "?failed=1&err=" + encodeURIComponent(e.message || "That charge didn't go through \u2014 nothing was changed.");
        else if (body.action === "ch_reminder") q = "?charges=1&err=" + encodeURIComponent(e.message || "Couldn't load the reminder into Mailchimp. Try again before sending the campaign.");
        else if (String(body.action || "").startsWith("ch_")) q = "?charges=1&err=" + encodeURIComponent(e.message || "That fix didn't go through — nothing was changed.");
        else if (String(body.action || "").startsWith("rp_")) q = "?reprice=1&err=" + encodeURIComponent(e.message || "That pricing change didn't go through — nothing was changed.");
        else if (body.action === "mc_one") q = "?mailchimp=1&err=" + encodeURIComponent(e.message || "Couldn't update that person in Mailchimp.");
        else if (body.action === "mc_apply") q = "?mailchimp=1&err=" + encodeURIComponent(e.message || "Couldn't apply the Mailchimp sync.");
        else if (body.action === "workiz_one") q = "?audit=1" + (body.only === "issues" ? "&only=issues" : "") + "&err=" + encodeURIComponent(e.message || "Couldn't import that customer from Workiz.");
        else if (body.action === "fix_qty") q = "?audit=1&err=" + encodeURIComponent(e.message || "Couldn't fix the invoice quantities.");
        else if (body.action === "pause_sub") q = "?err=" + encodeURIComponent(e.message || "Couldn't pause the subscription.");
        else if (body.action === "resume_sub") q = "?err=" + encodeURIComponent(e.message || "Couldn't resume the subscription.");
        else if (body.action === "backfill") q = "?err=" + encodeURIComponent(e.message || "Backfill failed.");
        else if (body.action === "switch_confirm") q = "?err=" + encodeURIComponent(e.message || "Switch failed.");
        else if (body.action === "schedule_confirm") q = "?err=" + encodeURIComponent(e.message || "Schedule failed.");
        else q += "&err=" + encodeURIComponent(e.message || "Something went wrong.");
      }
      res.statusCode = 302;
      res.setHeader("Location", "/api/admin" + q);
      return res.end();
    }

    // Login
    const rl = await rateLimit("admin:" + clientIp(req), 5, 900);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (!rl.allowed) { res.statusCode = 429; return res.end(loginPage("Too many attempts. Please wait a few minutes.")); }
    if (ADMIN_PW && ctEq(body.password || "", ADMIN_PW)) {
      res.statusCode = 302;
      res.setHeader("Set-Cookie", adminCookie(makeAdminSession()));
      res.setHeader("Location", "/api/admin");
      return res.end();
    }
    res.statusCode = 401;
    return res.end(loginPage("Incorrect password."));
  }

  if (!authed) { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.statusCode = 200; return res.end(loginPage("")); }

  // One-time Mailchimp backfill (authed only): /api/admin?backfill=mc
  if (/[?&]backfill=mc/.test(req.url || "")) {
    res.setHeader("Content-Type", "application/json");
    try { const r = await backfillMailchimp(); return res.end(JSON.stringify({ ok: true, ...r })); }
    catch (e) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); }
  }

  // Create the hidden plan products in Stripe now (authed): /api/admin?create_plans=1
  if (/[?&]create_plans=1/.test(req.url || "")) {
    res.setHeader("Content-Type", "application/json");
    try {
      const bimonthly = await resolveProduct("bimonthly");
      const biannual = await resolveProduct("biannual");
      return res.end(JSON.stringify({ ok: true, bimonthly, biannual }));
    } catch (e) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); }
  }

  // Failed-NMI-import cleanup (authed only). Preview: /api/admin?purge=nmi
  // Actually delete: /api/admin?purge=nmi&confirm=DELETE
  if (/[?&]purge=nmi/.test(req.url || "")) {
    res.setHeader("Content-Type", "application/json");
    const confirm = /[?&]confirm=DELETE/.test(req.url || "");
    try { return res.end(JSON.stringify(await purgeNmiImport(confirm), null, 2)); }
    catch (e) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); }
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const qparam = (name) => { const m = (req.url || "").match(new RegExp("[?&]" + name + "=([^&]*)")); return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : ""; };

  // Download the "not on the 1st" list as CSV
  if (/[?&]upcoming=csv/.test(req.url || "")) {
    try {
      const csv = upcomingCsv(await fetchUpcoming());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="renewals-not-on-the-1st.csv"');
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the CSV: " + (e.message || "error"))); }
  }

  // Upcoming charges view (all, or only those not renewing on the 1st)
  if (/[?&]upcoming=(1|offcycle)/.test(req.url || "")) {
    const filter = /[?&]upcoming=offcycle/.test(req.url || "") ? "offcycle" : "all";
    try { res.statusCode = 200; return res.end(upcomingPage(await fetchUpcoming(), filter, qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load upcoming charges: " + (e.message || "error"))); }
  }

  // Card audit — Excel or CSV download, or the summary view
  if (/[?&]cards=xls/.test(req.url || "")) {
    try {
      const xls = cardsXls(await cardReport());
      res.setHeader("Content-Type", "application/vnd.ms-excel");
      res.setHeader("Content-Disposition", "attachment; filename=cleanbins360-card-audit.xls");
      res.statusCode = 200; return res.end(xls);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build card report: " + (e.message || "error"))); }
  }
  if (/[?&]cards=csv/.test(req.url || "")) {
    try {
      const csv = cardsCsv(await cardReport());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=cleanbins360-card-audit.csv");
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build card report: " + (e.message || "error"))); }
  }
  if (/[?&]cards=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(cardsPage(await cardReport())); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load card audit: " + (e.message || "error"))); }
  }

  // Estimates for one-off work
  if (/[?&]estimates=1/.test(req.url || "")) {
    try {
      const showAllEst = /[?&]all=1/.test(req.url || "");
      const allEst = (await listEstimates(100)).map((r) => ({
        ...r, link: backendUrl(req, "/api/dashboard?estimate=" + encodeURIComponent(makeEstimateToken(r.id))),
      }));
      // Voided means removed. Nothing is deleted here -- the row is only kept out of the way.
      const removedEst = allEst.filter((r) => r.state === "void").length;
      const rows = showAllEst ? allEst : allEst.filter((r) => r.state !== "void");
      const madeId = qparam("made");
      const newLink = madeId
        ? backendUrl(req, "/api/dashboard?estimate=" + encodeURIComponent(makeEstimateToken(madeId)))
        : "";
      res.statusCode = 200; return res.end(estimatesPage(rows, qparam("ok"), qparam("err"), newLink, removedEst, showAllEst));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load estimates: " + (e.message || "error"))); }
  }

  // Customer notes — the office's own record of calls and changes
  if (/[?&]notes=1/.test(req.url || "")) {
    try {
      const email = qparam("email");
      const c = email ? await customerNotes(email) : null;
      res.statusCode = 200; return res.end(notesPage(c, email, qparam("ok"), qparam("err")));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load customer notes: " + (e.message || "error"))); }
  }

  // Gift certificates — bought by one person, redeemed over the phone by another
  if (/[?&]gifts=1/.test(req.url || "")) {
    try {
      const code = qparam("code");
      const showAllGifts = /[?&]all=1/.test(req.url || "");
      const allGifts = await listGifts();
      const removedGifts = allGifts.filter((r) => r.status === "void").length;
      const rows = showAllGifts ? allGifts : allGifts.filter((r) => r.status !== "void");
      // Prefer the row already in the list, so pulling one up costs no extra Stripe call;
      // only ask Stripe directly if it isn't there (an older certificate past the list limit).
      let found = null;
      if (code) {
        const want = String(code).toUpperCase().replace(/[^A-Z0-9]/g, "");
        found = allGifts.find((r) => r.code.replace(/[^A-Z0-9]/g, "") === want) || null;
        if (!found) {
          const pi = await findGiftByCode(code);
          if (pi) {
            const m = pi.metadata || {};
            found = { id: pi.id, code: m.gift_code || "", status: giftStatus(pi),
              packageId: m.gift_package || "", packageName: m.gift_package_name || "", bins: m.gift_bins || "",
              area: m.gift_area || "", buyerName: m.gift_buyer_name || "", buyerEmail: m.gift_buyer_email || "",
              emailSent: m.gift_email_sent === "1", amount: pi.amount || 0, created: pi.created || 0,
              redeemedAt: Number(m.gift_redeemed_at || 0), recipientName: m.gift_recipient_name || "",
              recipientAddress: m.gift_recipient_address || "" };
          }
        }
      }
      res.statusCode = 200; return res.end(giftsPage(rows, found, code, qparam("ok"), qparam("err"), removedGifts, showAllGifts));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load gift certificates: " + (e.message || "error"))); }
  }

  // Failed payments
  if (/[?&]failed=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(failedPage(await failedAudit(), qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load failed payments: " + (e.message || "error"))); }
  }

  // Payment reminder for one charge date: who gets it, who can't, and the wording to paste
  if (/[?&]reminder=/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(reminderPage(await reminderPlan(qparam("reminder")), qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't prepare the reminder: " + (e.message || "error"))); }
  }

  // Charges & forecast — Stripe's own preview of every upcoming charge
  if (/[?&]charges=(csv|forecast-csv|1)/.test(req.url || "")) {
    try {
      const audit = await chargeAudit();
      if (/[?&]charges=csv/.test(req.url || "")) {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="upcoming-charges.csv"');
        res.statusCode = 200; return res.end(chargesCsv(audit.rows));
      }
      if (/[?&]charges=forecast-csv/.test(req.url || "")) {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="revenue-forecast.csv"');
        res.statusCode = 200; return res.end(forecastCsv(forecastMonths(audit.rows, 12)));
      }
      res.statusCode = 200; return res.end(chargesPage(audit, qparam("ok"), qparam("err")));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load charges: " + (e.message || "error"))); }
  }

  // New pricing — CSV, or the classified list with orphan + live-site checks
  if (/[?&]reprice=csv/.test(req.url || "")) {
    try {
      const csv = repriceCsv(await repriceAudit());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="new-pricing-preview.csv"');
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the pricing CSV: " + (e.message || "error"))); }
  }
  if (/[?&]reprice=1/.test(req.url || "")) {
    try {
      const [rows, orphans, liveOk] = await Promise.all([repriceAudit(), findOrphans().catch(() => null), livePricesCurrent()]);
      res.statusCode = 200; return res.end(repricePage(rows, orphans, liveOk, qparam("ok"), qparam("err")));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load new pricing: " + (e.message || "error"))); }
  }

  // Mailchimp sync — read-only preview of the tag changes
  if (/[?&]mailchimp=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(mailchimpPage(await mailchimpAudit(), qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load the Mailchimp sync: " + (e.message || "error"))); }
  }

  // Reconcile trash days from a pasted Workiz export
  if (/[?&]trashday=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(trashdayPage(null, qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load the trash-day tool: " + (e.message || "error"))); }
  }

  // Workiz import — preview of what would be filled in from the Workiz export
  if (/[?&]workiz=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(workizPage(await workizSync(false), qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load the Workiz import: " + (e.message || "error"))); }
  }

  // Data audit — CSV download or the summary view
  if (/[?&]audit=csv/.test(req.url || "")) {
    try {
      const all = await dataAudit();
      const csv = dataAuditCsv(qparam("only") === "issues" ? all.filter((r) => r.issues) : all);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="clean-bins-data-audit.csv"');
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the audit CSV: " + (e.message || "error"))); }
  }
  if (/[?&]audit=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(dataAuditPage(await dataAudit(), qparam("ok"), qparam("err"), qparam("only") === "issues")); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load the data audit: " + (e.message || "error"))); }
  }

  // Conejo Deals — add a buyer, and track how many convert
  if (/[?&]deals=csv/.test(req.url || "")) {
    try {
      const only = qparam("c");
      const csv = dealCsv((await dealReport(only)).rows);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="' + (CAMPAIGNS[only] ? only : "deals-and-donations") + '.csv"');
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the CSV: " + (e.message || "error"))); }
  }
  if (/[?&]deals=1/.test(req.url || "") && /[?&]edit=cus_/.test(req.url || "")) {
    try {
      const want = qparam("edit");
      const row = (await dealReport()).rows.find((x) => x.id === want);
      if (!row) { res.statusCode = 302; res.setHeader("Location", "/api/admin?deals=1&err=" + encodeURIComponent("That customer isn't on the list.")); return res.end(); }
      res.statusCode = 200; return res.end(dealEditPage(row, qparam("ok"), qparam("err"), await mapsKey()));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't open that customer: " + (e.message || "error"))); }
  }
  if (/[?&]deals=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(dealsPage(await dealReport(qparam("c")), qparam("ok"), qparam("err"), await mapsKey())); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load that page: " + (e.message || "error"))); }
  }

  // Referral codes — give everyone a code, then push them into Mailchimp
  if (/[?&]referrals=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(referralsPage(await referralAudit(), qparam("ok"), qparam("err"))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load referrals: " + (e.message || "error"))); }
  }

  // Sign-ups report — where website customers came from
  if (/[?&]signups=csv/.test(req.url || "")) {
    try {
      const rep = await signupsReport(qparam("since"));
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="cleanbins360-website-signups.csv"');
      res.statusCode = 200; return res.end(signupsCsv(rep.rows));
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the sign-ups CSV: " + (e.message || "error"))); }
  }
  if (/[?&]signups=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(signupsPage(await signupsReport(qparam("since")))); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load the sign-ups report: " + (e.message || "error"))); }
  }

  // Discount audit — CSV download or the summary view
  if (/[?&]discounts=csv/.test(req.url || "")) {
    try {
      const csv = discountCsv(await discountAudit());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="discount-audit.csv"');
      res.statusCode = 200; return res.end(csv);
    } catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't build the discount CSV: " + (e.message || "error"))); }
  }
  if (/[?&]discounts=1/.test(req.url || "")) {
    try { res.statusCode = 200; return res.end(discountPage(await discountAudit())); }
    catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load discount audit: " + (e.message || "error"))); }
  }

  // Pricing view
  if (/[?&]pricing=1/.test(req.url || "")) {
    let prices = { monthly_base: "", quarterly_base: "", additional_bin: "", ondemand_base: "", ondemand_additional: "" };
    let err = qparam("err");
    try { prices = await readPrices(); }
    catch (e) { err = err || ("Couldn't load prices: " + (e.message || "error")); }
    res.statusCode = 200;
    return res.end(pricingPage(prices, qparam("ok"), err));
  }

  // Promo codes view
  if (/[?&]promos=1/.test(req.url || "")) {
    const q = (name) => { const m = (req.url || "").match(new RegExp("[?&]" + name + "=([^&]*)")); return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : ""; };
    let promos = [];
    let err = q("err");
    try { promos = await fetchPromos(); }
    catch (e) { err = err || ("Couldn't load promo codes: " + (e.message || "error")); }
    res.statusCode = 200;
    return res.end(promosPage(promos, q("ok"), err));
  }

  // Partners view
  if (/[?&]partners=1/.test(req.url || "")) {
    const q = (name) => { const m = (req.url || "").match(new RegExp("[?&]" + name + "=([^&]*)")); return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : ""; };
    let partners = [];
    let err = q("err");
    try { partners = await fetchPartners(); }
    catch (e) { err = err || ("Couldn't load partners: " + (e.message || "error")); }
    res.statusCode = 200;
    // The storefront, NOT the API host: /pages/signup is a Shopify page, so building this from
    // req.headers.host produced cleanbins360.vercel.app/pages/signup, which 404s.
    return res.end(partnersPage(partners, SITE_ORIGIN, q("ok"), err));
  }

  // the payments summary loads alongside the route, and never holds the page up for long
  const wantCsv = /[?&]csv=1/.test(req.url || "");
  const payP = wantCsv ? null : Promise.race([paymentsSummary().catch(() => null), new Promise((r) => setTimeout(() => r(null), 9000))]);
  let stops;
  try { stops = await fetchStops(); }
  catch (e) { res.statusCode = 500; return res.end(loginPage("Couldn't load customers: " + (e.message || "error"))); }

  if (/[?&]csv=1/.test(req.url || "")) {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=cleanbins360-route.csv");
    return res.end(toCSV(stops));
  }

  res.statusCode = 200;
  return res.end(dashboardPage(stops, qparam("ok"), qparam("err"), await payP));
}
