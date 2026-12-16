// Billing primitives shared by every owner tool that writes a subscription's price.
//
// The rules here exist because each one was learned the hard way:
//
//   * Quantity is ALWAYS written explicitly. Stripe keeps an item's old quantity when you
//     send a new price without one, so "new full price" x "old qty 3" billed triple.
//   * Inline (price_data) prices come back inactive and Stripe refuses to reuse them, so
//     nothing may depend on re-attaching an old price id. We rebuild from recorded values.
//   * Nothing is trusted until Stripe itself confirms it: every price write is checked
//     against invoices/create_preview before AND after, and put back on any mismatch.
//   * proration_behavior is always "none", so a price change never charges or credits now.
//   * A subscription is never cancelled before its replacement exists and is verified.
import { stripe, findCustomerByEmail } from "./stripe.js";
import { WORKIZ } from "./workiz-data.js";

// Day label in the business's own timezone. Renewal and resume dates must read in Pacific,
// not UTC, or a date set for the 28th shows as the 27th to the office.
const bizDay = (ts) => new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" });

// How a paused subscription should read wherever we mention it. A pause with a resume date
// lifts itself in Stripe; one without it sits there until someone clicks Resume, so the
// wording has to make that difference obvious.
function pauseNote(sub) {
  const p = sub && sub.pause_collection;
  if (!p) return "";
  return p.resumes_at
    ? "billing is paused — resumes by itself on " + bizDay(p.resumes_at)
    : "billing is paused — stays paused until someone resumes it by hand";
}

// ---- The October 2026 price list (cents), exactly as published on the site ----
export const PRICING_VERSION = "2026-10";
export const INCLUDED_BINS = 2;
export const NEW_PRICING = {
  monthly:   { base: 4500,  extra: 1500, months: 1, label: "Monthly Service" },
  bimonthly: { base: 5500,  extra: 1500, months: 2, label: "Every 2 Months Service" },
  quarterly: { base: 6500,  extra: 1500, months: 3, label: "Quarterly Service" },
  biannual:  { base: 11900, extra: 1500, months: 6, label: "Twice A Year Service" },
};
export const PLAN_BY_MONTHS = { 1: "monthly", 2: "bimonthly", 3: "quarterly", 6: "biannual" };

// A change bigger than this in either direction is more likely a wrong bin count or plan
// than a real repricing, so it needs a human look. The largest legitimate standard move is
// Twice a Year at 2 bins, $95 -> $119 (+25%).
export const REVIEW_CHANGE_RATIO = 0.30;

export function newTotalCents(plan, bins) {
  const p = NEW_PRICING[plan];
  if (!p) throw new Error("Unknown plan: " + plan);
  const b = parseInt(bins, 10);
  if (!(b >= 1 && b <= 20)) throw new Error("Bin count out of range: " + bins);
  return p.base + Math.max(0, b - INCLUDED_BINS) * p.extra;
}

// Per-unit price so that quantity x unit is exactly the total. A whole-cent unit is written
// as unit_amount for a clean invoice; otherwise a 10-place decimal, which Stripe rounds back
// to the exact total (3 x 2666.6666666667 = 8000, verified against Stripe).
function unitFields(totalCents, qty) {
  if (totalCents % qty === 0) return { unit_amount: totalCents / qty };
  return { unit_amount_decimal: (totalCents / qty).toFixed(10) };
}

// The ONLY way a bin-priced line is written: qty = bins so the invoice shows the bin count.
export function binPricedItem(itemId, productId, months, bins, totalCents) {
  const qty = parseInt(bins, 10);
  const item = {
    quantity: qty,
    price_data: Object.assign({ currency: "usd", product: productId,
      recurring: { interval: "month", interval_count: months } }, unitFields(totalCents, qty)),
  };
  if (itemId) item.id = itemId;
  return item;
}

export function productIdOf(price) {
  return price && price.product && (typeof price.product === "object" ? price.product.id : price.product);
}

// What this item bills per cycle before discounts. null when it can't be read from the price
// alone (tiered / legacy); callers then fall back to Stripe's preview.
export function itemTotalCents(item) {
  const p = item && item.price;
  if (!p) return null;
  const q = item.quantity || 1;
  if (p.unit_amount != null) return p.unit_amount * q;
  if (p.unit_amount_decimal != null && p.unit_amount_decimal !== "") return Math.round(Number(p.unit_amount_decimal) * q);
  return null;
}

// Rebuild an item so a NEW subscription bills exactly what this one does. Active prices are
// reused as-is; inline ones are recreated from their recorded amount (they can't be reused).
export function reproduceItem(item) {
  const p = item.price, qty = item.quantity || 1;
  if (p.active) return { price: p.id, quantity: qty };
  if (!p.recurring) throw new Error("This price has no billing interval, so it can't be reproduced safely.");
  const base = { currency: p.currency || "usd", product: productIdOf(p),
    recurring: { interval: p.recurring.interval, interval_count: p.recurring.interval_count } };
  if (p.unit_amount != null) return { quantity: qty, price_data: Object.assign(base, { unit_amount: p.unit_amount }) };
  if (p.unit_amount_decimal) return { quantity: qty, price_data: Object.assign(base, { unit_amount_decimal: p.unit_amount_decimal }) };
  throw new Error("This subscription uses a tiered price that is no longer active, so it can't be reproduced safely. Change it in Stripe directly.");
}

// Next renewal of the (single) item, as a unix timestamp.
export function nextRenewal(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  return (item && item.current_period_end) || sub.current_period_end || sub.trial_end || 0;
}

export const isProration = (l) => l.proration === true ||
  !!(l.parent && l.parent.subscription_item_details && l.parent.subscription_item_details.proration);
export const lineItemId = (l) => (l.parent && l.parent.subscription_item_details && l.parent.subscription_item_details.subscription_item) || l.subscription_item || "";

// Read a Stripe invoice preview and check it says exactly what we expect for one item.
// Returns a list of problems; empty means Stripe agrees on amount, quantity and date.
export function previewProblems(inv, { itemId, expectCents, expectQty, expectStart }) {
  const problems = [];
  const lines = (inv && inv.lines && inv.lines.data) || [];
  if (lines.some(isProration)) problems.push("Stripe would add a proration charge or credit");
  const ours = lines.filter((l) => lineItemId(l) === itemId && !isProration(l));
  if (!ours.length) { problems.push("Stripe's preview has no line for this subscription"); return problems; }
  const amount = ours.reduce((s, l) => s + (l.amount || 0), 0);
  if (amount !== expectCents) problems.push(`Stripe would bill $${(amount / 100).toFixed(2)}, expected $${(expectCents / 100).toFixed(2)}`);
  // Summed, not read off the first line: a graduated tiered price is split into a line per
  // tier, e.g. 2 bins in tier one and 1 in tier two for a 3-bin customer.
  const qty = ours.reduce((s, l) => s + (l.quantity || 0), 0);
  if (expectQty != null && qty !== expectQty) problems.push(`Stripe shows quantity ${qty}, expected ${expectQty}`);
  const start = ours[0].period && ours[0].period.start;
  if (expectStart && start !== expectStart) problems.push("The next charge date would move");
  return problems;
}

// During a free trial Stripe previews a change as the invoice the update itself creates: a
// $0 "Free trial" invoice running to the trial end. The first real charge only shows in a
// plain preview after the write. So before writing a trialing sub we check that the change
// charges nothing now, keeps the quantity, and leaves the trial end where it is.
export function trialChangeProblems(inv, { itemId, expectQty, trialEnd }) {
  const problems = [];
  const lines = (inv && inv.lines && inv.lines.data) || [];
  if (lines.some(isProration)) problems.push("Stripe would add a proration charge or credit");
  if ((inv.total || 0) !== 0 || (inv.amount_due || 0) !== 0) problems.push(`Stripe would charge $${((inv.amount_due || inv.total || 0) / 100).toFixed(2)} now`);
  const ours = lines.filter((l) => lineItemId(l) === itemId);
  if (!ours.length) { problems.push("Stripe's preview has no line for this subscription"); return problems; }
  const qty = ours.reduce((s, l) => s + (l.quantity || 0), 0);
  if (expectQty != null && qty !== expectQty) problems.push(`Stripe shows quantity ${qty}, expected ${expectQty}`);
  if (trialEnd && ours[0].period && ours[0].period.end !== trialEnd) problems.push("The trial end date would move");
  return problems;
}

// Lines on the next invoice that aren't this subscription (one-off items waiting to bill).
export function otherLines(inv, itemId) {
  return ((inv && inv.lines && inv.lines.data) || []).filter((l) => lineItemId(l) !== itemId);
}

const LIVE = { active: 1, trialing: 1, past_due: 1 };

// Decide what to do with one subscription. Pure: no API calls, so every rule is testable.
//   status: "ready"  - standard case, safe to apply in bulk
//           "review" - computable, but something needs a human look first
//           "done"   - already on the new price
//           "skip"   - can't be priced safely by this tool
export function classify(sub, cust, currentOverride) {
  const c = cust || (typeof sub.customer === "object" && sub.customer) || {};
  const sm = sub.metadata || {}, cm = c.metadata || {};
  const items = (sub.items && sub.items.data) || [];
  const item = items[0];
  const out = { subId: sub.id, customerId: c.id || (typeof sub.customer === "string" ? sub.customer : ""),
    name: c.name || c.email || "—", email: String(c.email || "").trim().toLowerCase(),
    subStatus: sub.status, next: nextRenewal(sub), reasons: [], notes: [],
    plan: "", bins: null, current: null, target: null, months: null,
    itemId: item && item.id, qty: item ? (item.quantity || 1) : null,
    repriced: sm.pricing_version === PRICING_VERSION && !!(sm.pre_reprice_unit || sm.pre_reprice_price) };
  const skip = (why) => { out.status = "skip"; out.reasons.push(why); return out; };

  if (!LIVE[sub.status]) return skip("subscription is " + sub.status);
  if (sub.cancel_at_period_end || sub.cancel_at) return skip("cancelling — won't renew");
  if (items.length !== 1) return skip("has " + items.length + " line items");
  if (sub.schedule) return skip("controlled by a subscription schedule, whose next phase would overwrite the new price");
  const price = item.price || {};
  // A special arrangement recorded in Stripe: this customer keeps their own price. Never
  // repriced, never flagged as "old price", and shown with the owner's note.
  out.special = sm.special_note || "";
  if (sm.special_price === "keep") {
    out.status = "kept";
    out.current = currentOverride != null ? currentOverride : itemTotalCents(item);
    out.plan = (price.recurring && PLAN_BY_MONTHS[price.recurring.interval_count]) || sm.plan || "";
    out.bins = parseInt(sm.bins, 10) || parseInt(cm.bins, 10) || null;
    return out;
  }
  if ((price.currency || "usd") !== "usd") return skip("not billed in USD");
  const rec = price.recurring;
  if (!rec || rec.interval !== "month" || !PLAN_BY_MONTHS[rec.interval_count]) return skip("unrecognised billing interval");

  // The billing interval is the truth about what they pay for; metadata is only a label.
  out.plan = PLAN_BY_MONTHS[rec.interval_count];
  out.months = rec.interval_count;
  const metaPlan = sm.plan || cm.plan || "";
  if (metaPlan && metaPlan !== out.plan) out.reasons.push(`record says "${metaPlan}" but it bills every ${out.months} month${out.months > 1 ? "s" : ""}`);

  // Bin count: subscription metadata, then customer record, then a >1 quantity. Never guessed.
  const sb = parseInt(sm.bins, 10), cb = parseInt(cm.bins, 10), qb = out.qty > 1 ? out.qty : NaN;
  const bins = sb || cb || qb;
  if (!bins) return skip("no bin count on file — run the Workiz import for this customer first");
  if (bins < 1 || bins > 20) return skip("implausible bin count (" + bins + ")");
  out.bins = bins;
  if (sb && cb && sb !== cb) out.reasons.push(`subscription says ${sb} bins, customer record says ${cb}`);
  if (qb && qb !== bins) out.reasons.push(`invoice quantity is ${qb} but ${bins} bins on file`);
  const w = WORKIZ[out.email];
  if (w && w.b && w.b !== bins) out.reasons.push(`Workiz has ${w.b} bins`);

  if (sm.custom_price) out.reasons.push("has a custom negotiated price ($" + sm.custom_price + ")");
  if (sub.status === "past_due") out.reasons.push("past due — has an unpaid invoice");

  out.current = currentOverride != null ? currentOverride : itemTotalCents(item);
  out.target = newTotalCents(out.plan, bins);
  if (out.current == null) out.reasons.push("current price is tiered or legacy and can't be read directly");

  if (out.next && out.next - Date.now() / 1000 < 86400) out.notes.push("renews within 24 hours — apply now or this charge uses the old price");
  if (sub.pause_collection) out.notes.push(pauseNote(sub));
  if (sub.status === "trialing") out.notes.push("first charge not taken yet");
  if ((sub.discounts && sub.discounts.length) || sub.discount) out.notes.push("has a discount — it keeps applying");

  // Already there: the new amount AND the bin count showing on the invoice.
  if (out.current === out.target && out.qty === bins) { out.status = "done"; return out; }

  if (out.current != null && out.current > 0) {
    const ratio = (out.target - out.current) / out.current;
    if (Math.abs(ratio) > REVIEW_CHANGE_RATIO) out.reasons.push(`${ratio > 0 ? "+" : ""}${Math.round(ratio * 100)}% change — check the bin count and plan`);
    else if (ratio < 0) out.notes.push("price goes down");
    else if (ratio === 0) out.notes.push("price already right — only the invoice bin count changes");
  }
  out.status = out.reasons.length ? "review" : "ready";
  return out;
}

// ---- Stripe-backed operations ----

// A tiered or legacy price has no single unit amount, so read what it bills from Stripe's own
// preview: this subscription's regular (non-proration) lines, before discounts.
export async function previewCurrent(sub) {
  const item = sub.items.data[0];
  const inv = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
  const ours = ((inv.lines && inv.lines.data) || []).filter((l) => lineItemId(l) === item.id && !isProration(l));
  return ours.length ? ours.reduce((a, l) => a + (l.amount || 0), 0) : null;
}
async function classifyLive(sub) {
  const item = sub.items && sub.items.data && sub.items.data.length === 1 && sub.items.data[0];
  const override = item && itemTotalCents(item) == null && LIVE[sub.status] ? await previewCurrent(sub).catch(() => null) : null;
  return classify(sub, sub.customer, override);
}

// A $0 invoice is fine (Stripe issues one when a trialing subscription changes); anything
// that would actually charge, or any pending one-off charge, is not.
async function assertNothingBilledSince(sub, t0) {
  const inv = await stripe(`invoices?subscription=${sub.id}&created[gte]=${t0}&limit=10`);
  const charging = (inv.data || []).filter((i) => (i.total || 0) !== 0 || (i.amount_due || 0) !== 0);
  if (charging.length) throw new Error("Stripe created a charging invoice (" + charging[0].id + ", $" + ((charging[0].amount_due || charging[0].total) / 100).toFixed(2) + ")");
  const cust = typeof sub.customer === "object" ? sub.customer.id : sub.customer;
  const pend = await stripe(`invoiceitems?customer=${cust}&pending=true&created[gte]=${t0}&limit=5`);
  if ((pend.data || []).length) throw new Error("Stripe added a pending charge (" + pend.data[0].id + ")");
}

async function restorePrice(sub, item, productId, before, months, metaBefore) {
  // An active price (a legacy tiered one included) is put back as the very same object;
  // an inline price can't be reused, so it is rebuilt from its recorded amount.
  let restored;
  if (before.priceId) restored = { id: item.id, price: before.priceId, quantity: before.qty };
  else {
    const unit = before.unit.includes(".") ? { unit_amount_decimal: before.unit } : { unit_amount: parseInt(before.unit, 10) };
    restored = { id: item.id, quantity: before.qty, price_data: Object.assign({ currency: "usd", product: productId,
      recurring: { interval: "month", interval_count: months } }, unit) };
  }
  await stripe(`subscriptions/${sub.id}`, "POST", {
    items: [restored],
    proration_behavior: "none",
    metadata: metaBefore || {},
  });
}

// The one verified way to change a subscription item's price in place.
//   1. Stripe previews the next invoice WITH the change; it must match exactly.
//   2. The old price and the old value of every metadata key we touch are recorded.
//   3. The change is written with proration "none" (nothing charged or credited now).
//   4. Stripe previews again; it must still match, and no invoice or pending charge may
//      have appeared. Otherwise the old price and metadata are put back.
export async function applyItemVerified(sub, payload, { expectCents, expectQty, metadata, who }) {
  const item = sub.items.data[0];
  const productId = productIdOf(item.price);
  const months = item.price.recurring.interval_count;
  const next = nextRenewal(sub);
  const name = who || sub.id;

  const pre = await stripe("invoices/create_preview", "POST",
    { subscription: sub.id, subscription_details: { items: [payload], proration_behavior: "none" } });
  const preProblems = sub.status === "trialing"
    ? trialChangeProblems(pre, { itemId: item.id, expectQty, trialEnd: next })
    : previewProblems(pre, { itemId: item.id, expectCents, expectQty, expectStart: next });
  if (preProblems.length) throw new Error(`${name}: not changed — ${preProblems.join("; ")}`);

  const p = item.price;
  const before = { unit: p.unit_amount != null ? String(p.unit_amount) : (p.unit_amount_decimal || ""),
    priceId: p.active ? p.id : "", qty: item.quantity || 1, total: itemTotalCents(item) };
  if (!before.unit && !before.priceId) throw new Error(`${name}: not changed — the current price can't be recorded for undo`);
  const meta = metadata || {};
  const metaBefore = {};
  for (const k of Object.keys(meta)) metaBefore[k] = (sub.metadata && sub.metadata[k] != null) ? sub.metadata[k] : "";

  const t0 = Math.floor(Date.now() / 1000) - 5;
  await stripe(`subscriptions/${sub.id}`, "POST", { items: [payload], proration_behavior: "none", metadata: meta });

  try {
    const post = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
    const postProblems = previewProblems(post, { itemId: item.id, expectCents, expectQty, expectStart: next });
    if (postProblems.length) throw new Error(postProblems.join("; "));
    await assertNothingBilledSince(sub, t0);
  } catch (e) {
    await restorePrice(sub, item, productId, before, months, metaBefore);
    throw new Error(`${name}: Stripe didn't confirm the change, so the old price was put back — ${e.message}`);
  }
  return before;
}

// Ask Stripe what the next invoice would be WITH the new price, without writing anything.
export async function checkReprice(subId) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const c = await classifyLive(sub);
  if (c.status === "skip") return { c, problems: c.reasons, amount: null };
  const item = sub.items.data[0];
  const payload = binPricedItem(item.id, productIdOf(item.price), c.months, c.bins, c.target);
  const preview = await stripe("invoices/create_preview", "POST",
    { subscription: sub.id, subscription_details: { items: [payload], proration_behavior: "none" } });
  const trial = sub.status === "trialing";
  const problems = trial
    ? trialChangeProblems(preview, { itemId: item.id, expectQty: c.bins, trialEnd: c.next })
    : previewProblems(preview, { itemId: item.id, expectCents: c.target, expectQty: c.bins, expectStart: c.next });
  return { c, problems, trial, others: otherLines(preview, item.id) };
}

// Move one subscription to the new price list. Idempotent: an already-repriced
// subscription is reported as done and left alone.
export async function repriceOne(subId, { allowReview } = {}) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const c = await classifyLive(sub);
  if (c.status === "done") return { c, noop: true };
  if (c.status === "kept") throw new Error(`${c.name}: keeps their own price by special arrangement — remove that first if it should change.`);
  if (c.status === "skip") throw new Error(`${c.name}: skipped — ${c.reasons.join("; ")}`);
  if (c.status === "review" && !allowReview) throw new Error(`${c.name}: needs review — ${c.reasons.join("; ")}`);

  const item = sub.items.data[0];
  const p = item.price;
  const payload = binPricedItem(item.id, productIdOf(p), c.months, c.bins, c.target);
  await applyItemVerified(sub, payload, {
    expectCents: c.target, expectQty: c.bins, who: c.name,
    metadata: { plan: c.plan, bins: String(c.bins), pricing_version: PRICING_VERSION,
      pre_reprice_unit: p.unit_amount != null ? String(p.unit_amount) : (p.unit_amount_decimal || ""),
      pre_reprice_price: p.active ? p.id : "",
      pre_reprice_qty: String(item.quantity || 1),
      pre_reprice_total: c.current == null ? "" : String(c.current),
      repriced_at: String(Math.floor(Date.now() / 1000)) },
  });
  return { c, noop: false };
}

// Put one repriced subscription back exactly as it was, verified by Stripe.
export async function undoReprice(subId) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const sm = sub.metadata || {};
  if (sm.pricing_version !== PRICING_VERSION || !(sm.pre_reprice_unit || sm.pre_reprice_price)) throw new Error("This subscription wasn't repriced by this tool, so there's nothing to undo.");
  const item = sub.items.data[0];
  const before = { unit: sm.pre_reprice_unit || "", priceId: sm.pre_reprice_price || "", qty: parseInt(sm.pre_reprice_qty, 10) || 1,
    total: sm.pre_reprice_total === "" ? null : parseInt(sm.pre_reprice_total, 10) };
  const months = item.price.recurring.interval_count;
  const next = nextRenewal(sub);
  await restorePrice(sub, item, productIdOf(item.price), before, months,
    { pricing_version: "", repriced_at: "", pre_reprice_unit: "", pre_reprice_price: "", pre_reprice_qty: "", pre_reprice_total: "" });
  if (before.total != null) {
    const post = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
    const problems = previewProblems(post, { itemId: item.id, expectCents: before.total, expectQty: before.qty, expectStart: next });
    if (problems.length) throw new Error("Restored, but Stripe's preview disagrees — check this customer in Stripe: " + problems.join("; "));
  }
  const c = sub.customer && typeof sub.customer === "object" ? sub.customer : {};
  return { name: c.name || c.email || subId, total: before.total };
}

// ---- Special arrangements ----
export async function setArrangement(subId, { keep, note }) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const n = String(note || "").trim().slice(0, 450);
  const when = new Date().toISOString().slice(0, 10);
  const meta = keep
    ? { special_price: "keep", special_note: n, special_set_at: when }
    : { special_note: n, special_set_at: n ? when : "" };
  await stripe(`subscriptions/${sub.id}`, "POST", { metadata: meta });
  if (sub.customer && sub.customer.id) {
    await stripe(`customers/${sub.customer.id}`, "POST", { metadata: { special_arrangement: n ? (keep ? "Keeps own price: " : "") + n : "" } });
  }
  return { name: (sub.customer && (sub.customer.name || sub.customer.email)) || subId };
}
export async function clearArrangement(subId) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  await stripe(`subscriptions/${sub.id}`, "POST", { metadata: { special_price: "", special_note: "", special_set_at: "" } });
  if (sub.customer && sub.customer.id) await stripe(`customers/${sub.customer.id}`, "POST", { metadata: { special_arrangement: "" } });
  return { name: (sub.customer && (sub.customer.name || sub.customer.email)) || subId };
}

// An owner can confirm a flagged "no subscription" customer is meant to have none
// (e.g. cancelled and refunded), so the warning stops.
export async function markNoSubscriptionOk(customerId) {
  const c = await stripe(`customers/${customerId}`, "POST", { metadata: { no_subscription_ok: "1" } });
  return { name: c.name || c.email || customerId };
}

// ---- Re-anchoring (cancel + recreate on a new date) ----

// Everything that must be true before a subscription may be cancelled and recreated. Makes
// NO writes, so a caller can run it before charging a card.
export function planRecreate(sub) {
  const items = (sub.items && sub.items.data) || [];
  if (items.length !== 1) throw new Error("This subscription has " + items.length + " line items — move it in Stripe directly.");
  if (sub.schedule) throw new Error("This subscription is controlled by a schedule — move it in Stripe directly.");
  if ((sub.discounts && sub.discounts.length) || sub.discount) {
    throw new Error("This subscription has a discount, which cancelling and recreating would drop — move the date in Stripe directly.");
  }
  const item = items[0];
  return { item, newItem: reproduceItem(item), expectCents: itemTotalCents(item), qty: item.quantity || 1 };
}

async function removeSub(subId) {
  try { await stripe(`subscriptions/${subId}`, "POST", { metadata: { internal_change: "1" } }); } catch (e) { /* still cancel */ }
  await stripe(`subscriptions/${subId}`, "DELETE");
}

// Recreate a subscription anchored to a new date. The replacement is created and verified
// FIRST; only then is the original cancelled. Any failure leaves the original untouched.
export async function recreateVerified(sub, { customerId, anchorTs, pm, metadata, item, expectCents, expectQty }) {
  const plan = planRecreate(sub);
  // A caller may supply the replacement line (e.g. the new price); otherwise it's an exact copy.
  if (item) { plan.newItem = item; plan.expectCents = expectCents; plan.qty = expectQty; }
  let expect = plan.expectCents;
  if (expect == null) {
    const cur = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
    const ours = ((cur.lines && cur.lines.data) || []).filter((l) => lineItemId(l) === plan.item.id && !isProration(l));
    if (!ours.length) throw new Error("Couldn't read this subscription's current price from Stripe — move it in Stripe directly.");
    expect = ours.reduce((s, l) => s + (l.amount || 0), 0);
  }
  // Stripe refuses a billing_cycle_anchor more than one natural billing period out:
  // "billing_cycle_anchor cannot be later than next natural billing date". That bites whenever the
  // new date is further away than one interval - a quarterly customer signed up in October whose
  // first service is in November, so whose next charge belongs in February, is past the January
  // limit. A trial until that date reaches exactly the same place: nothing charged now, the first
  // FULL charge on the date, and the cycle anchored there from then on. It is the same mechanism
  // schedulePlan already uses for a dated start, and every live-subscription check in this
  // codebase counts "trialing" as live, so nothing downstream loses sight of the customer.
  const base = {
    customer: customerId, items: [plan.newItem],
    proration_behavior: "none", default_payment_method: pm, metadata: metadata || {},
  };
  let created;
  try {
    created = await stripe("subscriptions", "POST", { ...base, billing_cycle_anchor: anchorTs });
  } catch (e) {
    if (!/billing_cycle_anchor cannot be later/i.test(e.message || "")) throw e;
    created = await stripe("subscriptions", "POST", { ...base, trial_end: anchorTs });
  }
  try {
    const inv = await stripe("invoices/create_preview", "POST", { subscription: created.id });
    const problems = previewProblems(inv, { itemId: created.items.data[0].id, expectCents: expect, expectQty: plan.qty, expectStart: anchorTs });
    if (problems.length) throw new Error(problems.join("; "));
  } catch (e) {
    await removeSub(created.id);
    throw new Error("Nothing was changed — the replacement subscription didn't match the original: " + e.message);
  }
  try {
    await stripe(`subscriptions/${sub.id}`, "POST", { metadata: { internal_change: "1" } });
    await stripe(`subscriptions/${sub.id}`, "DELETE");
  } catch (e) {
    await removeSub(created.id);
    throw new Error("Couldn't retire the old subscription, so the new one was removed — nothing changed: " + e.message);
  }
  return created;
}

// ---- Trial customers ----
// Changing the price of a subscription that is still in its free trial can, depending on how
// Stripe set that trial up, end the trial and bill straight away. Rather than rely on that,
// a trial customer is moved by re-creating the subscription at the new price with its first
// charge on the SAME date the trial would have ended. The replacement is created and verified
// by Stripe (amount, quantity, date, nothing charged now) before the original is cancelled.
export async function repriceTrialByRecreate(subId, { allowReview } = {}) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  if (sub.status !== "trialing" || !sub.trial_end) throw new Error("This path is only for customers still in their trial.");
  const c = await classifyLive(sub);
  if (c.status === "done") return { c, noop: true };
  if (c.status === "kept") throw new Error(`${c.name}: keeps their own price by special arrangement.`);
  if (c.status === "skip") throw new Error(`${c.name}: skipped — ${c.reasons.join("; ")}`);
  if (c.status === "review" && !allowReview) throw new Error(`${c.name}: needs review — ${c.reasons.join("; ")}`);
  if (sub.trial_end < Math.floor(Date.now() / 1000) + 600) throw new Error(`${c.name}: the trial ends in under 10 minutes — too close to change safely.`);
  const cust = sub.customer;
  const pm = sub.default_payment_method || (cust.invoice_settings && cust.invoice_settings.default_payment_method);
  if (!pm) throw new Error(`${c.name}: no saved card on this subscription — nothing was changed.`);
  const old = sub.items.data[0];
  const p = old.price;
  const meta = Object.assign({}, sub.metadata || {}, {
    plan: c.plan, bins: String(c.bins), pricing_version: PRICING_VERSION,
    pre_reprice_unit: p.unit_amount != null ? String(p.unit_amount) : (p.unit_amount_decimal || ""),
    pre_reprice_price: p.active ? p.id : "",
    pre_reprice_qty: String(old.quantity || 1), pre_reprice_total: c.current == null ? "" : String(c.current),
    repriced_at: String(Math.floor(Date.now() / 1000)),
  });
  delete meta.internal_change;
  const created = await recreateVerified(sub, {
    customerId: cust.id, anchorTs: sub.trial_end, pm: typeof pm === "object" ? pm.id : pm, metadata: meta,
    item: binPricedItem(null, productIdOf(p), c.months, c.bins, c.target), expectCents: c.target, expectQty: c.bins,
  });
  return { c, noop: false, recreated: created.id };
}

// ---- Failed payments ----
// Unpaid renewals, why each failed, and which card the next retry would use. A customer who
// adds a new card doesn't fix their subscription: the subscription keeps its own card, which
// overrides the customer's default, so the automatic retries go on charging the declined one.

const brand = (b) => (b || "card").replace(/^\w/, (c) => c.toUpperCase());
function cardLabel(pm) {
  if (!pm) return "";
  if (pm.card) return `${brand(pm.card.brand)} \u2022\u2022\u2022\u2022 ${pm.card.last4} (exp ${pm.card.exp_month}/${String(pm.card.exp_year).slice(-2)})`;
  if (pm.type === "link") return "Link" + (pm.link && pm.link.email ? " (" + pm.link.email + ")" : "");
  return pm.type || "payment method";
}
// A subscription whose unpaid invoice is still worth collecting. Once a subscription is
// cancelled, Stripe stops retrying its open invoices, and they're usually not owed any more.
const COLLECTABLE = { active: 1, trialing: 1, past_due: 1, unpaid: 1, incomplete: 1 };
// A renewal Stripe created but hasn't charged: normally finalized within the hour.
export const STUCK_DRAFT_AFTER = 2 * 3600;
export const isStuckDraft = (inv, nowSec) => inv.status === "draft" && inv.collection_method === "charge_automatically"
  && (inv.amount_due || 0) > 0 && (nowSec - (inv.created || nowSec)) > STUCK_DRAFT_AFTER;
const subIdOfInvoice = (inv) => (inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription)
  || (typeof inv.subscription === "string" ? inv.subscription : (inv.subscription && inv.subscription.id)) || "";

async function describeFailed(inv) {
  const cust = typeof inv.customer === "object" ? inv.customer : await stripe("customers/" + inv.customer);
  const subId = subIdOfInvoice(inv);
  const sub = subId ? await stripe("subscriptions/" + subId) : null;
  let reason = "", failedCard = "", failedAt = 0;
  try {
    const pays = ((await stripe(`invoice_payments?invoice=${inv.id}&limit=10`)).data || []).sort((a, b) => (b.created || 0) - (a.created || 0));
    const latest = pays[0];
    failedAt = (latest && latest.created) || 0;
    const piRef = latest && latest.payment && latest.payment.payment_intent;
    if (piRef) {
      const pi = await stripe("payment_intents/" + (typeof piRef === "string" ? piRef : piRef.id));
      const e = pi.last_payment_error;
      if (e) {
        reason = e.message || e.decline_code || e.code || "";
        failedCard = e.payment_method && e.payment_method.card ? e.payment_method.card.last4 : "";
      }
    }
  } catch (e) { /* older invoices may not list payments; the rest still shows */ }
  const pms = ((await stripe(`payment_methods?customer=${cust.id}&limit=20`)).data || []);
  const custDefault = cust.invoice_settings && cust.invoice_settings.default_payment_method;
  const chargingId = (sub && sub.default_payment_method) || custDefault || "";
  const charging = pms.find((x) => x.id === chargingId);
  const others = pms.filter((x) => x.id !== chargingId).sort((a, b) => (b.created || 0) - (a.created || 0));
  const suggested = (custDefault && custDefault !== chargingId && pms.find((x) => x.id === custDefault)) || others[0] || null;
  const collectable = !!(sub && COLLECTABLE[sub.status]);
  // for an old invoice: does the customer have a different, current subscription?
  let current = null;
  if (!collectable) {
    const subs = (await stripe(`subscriptions?customer=${cust.id}&status=all&limit=20`)).data || [];
    current = subs.find((x) => x.id !== subId && LIVE[x.status]) || null;
  }
  return {
    invoiceId: inv.id, customerId: cust.id, name: cust.name || cust.email || cust.id, email: cust.email || "",
    ...noteBadge(cust.metadata),
    collectable, currentSubStatus: current ? current.status : "",
    amount: inv.amount_remaining, created: inv.created, attempts: inv.attempt_count || 0, nextRetry: inv.next_payment_attempt || 0,
    reason, failedCard, subId, subStatus: sub ? sub.status : "",
    chargingId, chargingLabel: cardLabel(charging),
    suggestedId: suggested ? suggested.id : "", suggestedLabel: cardLabel(suggested),
    newCardWaiting: !!(suggested && (suggested.created || 0) > (failedAt || inv.created || 0)),
    ...noteOf(inv),
  };
}

// Owner's follow-up note, kept in the invoice's own metadata in Stripe.
const noteOf = (inv) => ({ note: (inv.metadata && inv.metadata.followup_note) || "", noteAt: (inv.metadata && inv.metadata.followup_at) || "" });
// A renewal that was tried and declined (as opposed to an invoice waiting to be paid by email).
const isFailedAttempt = (inv) => inv.collection_method === "charge_automatically" && (inv.attempt_count || 0) > 0
  && inv.amount_remaining > 0 && !!subIdOfInvoice(inv);

async function listInvoices(status) {
  const out = [];
  let after = "";
  for (let guard = 0; guard < 10; guard++) {
    const res = await stripe(`invoices?status=${status}&limit=100&expand[]=data.customer` + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    out.push(...data);
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return out;
}

export async function failedAudit() {
  const [openAll, draftAll] = await Promise.all([listInvoices("open"), listInvoices("draft")]);
  const open = openAll.filter(isFailedAttempt);
  const out = await pool(open, 6, 30000, (inv) => describeFailed(inv));
  const all = out.results.filter((r) => r && r.ok).map((r) => r.value).sort((a, b) => (a.created || 0) - (b.created || 0));
  const rows = all.filter((r) => r.collectable);
  const stale = all.filter((r) => !r.collectable);
  const errors = out.results.filter((r) => r && !r.ok).map((r) => r.error);

  // every other unpaid invoice: emailed invoices waiting on the customer, one-off charges, etc.
  const other = openAll.filter((inv) => inv.amount_remaining > 0 && !isFailedAttempt(inv)).map((inv) => {
    const cust = typeof inv.customer === "object" && inv.customer ? inv.customer : { id: inv.customer };
    return {
      invoiceId: inv.id, customerId: cust.id, name: cust.name || cust.email || cust.id || "", email: cust.email || "",
      ...noteBadge(cust.metadata),
      amount: inv.amount_remaining, created: inv.created, dueDate: inv.due_date || 0,
      how: inv.collection_method === "send_invoice" ? "Sent to the customer to pay"
        : (inv.attempt_count || 0) > 0 ? "One-off charge, card declined" : "Waiting to be charged",
      ...noteOf(inv),
    };
  }).sort((a, b) => a.created - b.created);

  // renewals Stripe created but still hasn't charged, hours later
  const now = Math.floor(Date.now() / 1000);
  const drafts = draftAll.filter((inv) => isStuckDraft(inv, now) && subIdOfInvoice(inv));
  const dOut = await pool(drafts, 6, 15000, async (inv) => {
    const sub = await stripe("subscriptions/" + subIdOfInvoice(inv));
    if (!COLLECTABLE[sub.status] || sub.pause_collection) return null; // paused billing keeps drafts on purpose
    const cust = inv.customer;
    const pmId = sub.default_payment_method || (cust.invoice_settings && cust.invoice_settings.default_payment_method) || "";
    let card = "";
    if (pmId) { try { card = cardLabel(await stripe("payment_methods/" + pmId)); } catch (e) { /* label only */ } }
    return {
      invoiceId: inv.id, customerId: cust.id, name: cust.name || cust.email || cust.id, email: cust.email || "",
      amount: inv.amount_due, created: inv.created, finalizesAt: inv.automatically_finalizes_at || 0,
      autoAdvance: inv.auto_advance !== false,
      finalizeError: (inv.last_finalization_error && inv.last_finalization_error.message) || "", card,
      ...noteOf(inv),
    };
  });
  const stuck = dOut.results.filter((r) => r && r.ok && r.value).map((r) => r.value).sort((a, b) => a.created - b.created);
  for (const r of dOut.results) if (r && !r.ok) errors.push(r.error);

  // recovered in the last 30 days: paid only after at least one failed attempt
  const since = now - 30 * 86400;
  const paidRes = await stripe(`invoices?status=paid&created[gte]=${since}&limit=100&expand[]=data.customer`);
  const recovered = (paidRes.data || []).filter((i) => (i.attempt_count || 0) > 1).map((i) => ({
    name: (i.customer && (i.customer.name || i.customer.email)) || "", amount: i.amount_paid,
    paidAt: (i.status_transitions && i.status_transitions.paid_at) || 0, attempts: i.attempt_count,
  })).sort((a, b) => b.paidAt - a.paidAt);
  return { rows, stale, stuck, other, recovered, errors, notLoaded: out.remaining + dOut.remaining };
}

// Counts only, for the top of the main dashboard: same buckets as the Failed payments page,
// without the per-invoice detail. A subscription that couldn't be read in time is counted as
// needing attention rather than dropped.
export async function paymentsSummary() {
  const [openAll, draftAll] = await Promise.all([listInvoices("open"), listInvoices("draft")]);
  const now = Math.floor(Date.now() / 1000);
  const unpaid = openAll.filter((i) => i.amount_remaining > 0);
  const drafts = draftAll.filter((i) => isStuckDraft(i, now) && subIdOfInvoice(i));
  const ids = [...new Set(unpaid.filter(isFailedAttempt).concat(drafts).map(subIdOfInvoice))];
  const subs = new Map();
  await pool(ids, 8, 6000, async (id) => { subs.set(id, await stripe("subscriptions/" + id)); });
  const t = { failed: { count: 0, total: 0 }, stuck: { count: 0, total: 0 }, old: { count: 0, total: 0 }, other: { count: 0, total: 0 } };
  const add = (k, amt) => { t[k].count++; t[k].total += amt || 0; };
  for (const i of unpaid) {
    if (!isFailedAttempt(i)) { add("other", i.amount_remaining); continue; }
    const sub = subs.get(subIdOfInvoice(i));
    add(!sub || COLLECTABLE[sub.status] ? "failed" : "old", i.amount_remaining);
  }
  for (const i of drafts) {
    const sub = subs.get(subIdOfInvoice(i));
    if (!sub || (COLLECTABLE[sub.status] && !sub.pause_collection)) add("stuck", i.amount_due);
  }
  return t;
}

// Save (or clear, with an empty note) the owner's follow-up note on an unpaid invoice.
export async function setFollowupNote(invoiceId, note) {
  const text = String(note || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const inv = await stripe(`invoices/${invoiceId}?expand[]=customer`);
  const name = (inv.customer && (inv.customer.name || inv.customer.email)) || invoiceId;
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  await stripe(`invoices/${invoiceId}`, "POST", { metadata: { followup_note: text, followup_at: text ? day : "" } });
  return { name, cleared: !text };
}

// ---- Office notes: a dated log on a customer, for record keeping -----------------------
//
// "Called 11/5, upgraded 2 bins to 3." Metadata on the CUSTOMER only: these functions never
// touch a subscription, a price, a plan or a bin count.
//
// Deliberately NOT the `instructions` key. That one is the route note - it prints on the
// driver's sheet and is pushed into the Workiz job. These are for the office, and neither the
// customer nor the crew ever sees them.
//
// Stripe allows 500 characters per metadata value, so the log is packed across a fixed set of
// keys, newest entry first, and the oldest entries roll off once all of them are full. One
// entry per line, with an ISO date in front; the note text has its whitespace collapsed first,
// which is what makes a newline safe to split on.
export const NOTE_KEYS = ["office_notes", "office_notes2", "office_notes3"];
const NOTE_VALUE_MAX = 500;   // Stripe's limit for one metadata value
const NOTE_ENTRY_MAX = 300;   // one note, the same bound as the failed-payment note

// Oldest-last list of { day, text }. An entry written before this tool existed, or edited by
// hand in Stripe without a date, still comes back - just with no day against it.
export function readNotes(meta) {
  return NOTE_KEYS
    .map((k) => String((meta || {})[k] || ""))
    .join("\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(\d{4}-\d{2}-\d{2})\s+(.*)$/);
      return m ? { day: m[1], text: m[2] } : { day: "", text: l };
    });
}

// Pack a newest-first list back into the keys. Greedy: fill one key, move to the next, and
// drop whatever still will not fit (the oldest). Unused keys are set to "" - Stripe deletes a
// metadata key whose value is an empty string, so a cleared log leaves nothing behind.
export function packNotes(entries) {
  const lines = (entries || [])
    .map((e) => ((e.day ? e.day + " " : "") + String(e.text || "")).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const patch = {};
  let i = 0;
  for (const key of NOTE_KEYS) {
    let buf = "";
    while (i < lines.length) {
      const line = lines[i].slice(0, NOTE_VALUE_MAX);
      const next = buf ? buf + "\n" + line : line;
      if (next.length > NOTE_VALUE_MAX) break;
      buf = next;
      i++;
    }
    patch[key] = buf;
  }
  return { patch, kept: i, dropped: lines.length - i };
}

// Read one customer's log. Returns null when the email matches nobody, so the page can say so
// rather than pretending the customer exists with no notes.
export async function customerNotes(email) {
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) return null;
  return {
    id: cust.id,
    name: cust.name || "",
    email: cust.email || "",
    notes: readNotes(cust.metadata),
  };
}

// Stripe shows a customer's description directly under their name, so putting the newest note
// there makes it the first thing visible when the record is opened in Stripe rather than
// something buried in the Metadata panel. We only ever replace our OWN line: a description
// somebody typed by hand in Stripe is theirs, and silently overwriting it would be worse than
// not showing the note at all.
const DESC_PREFIX = "[Office note] ";
const ownDescription = (cust) => {
  const d = String((cust && cust.description) || "");
  return !d || d.startsWith(DESC_PREFIX);
};

// How many notes a customer has, and the newest one, from metadata already in hand. Cheap on
// purpose: every list that expands the customer can flag them without a second Stripe call.
export function noteBadge(meta) {
  const list = readNotes(meta);
  return { count: list.length, latest: list.length ? ((list[0].day ? list[0].day + " " : "") + list[0].text) : "" };
}

// Write one dated entry against a customer we already hold. Used by the notes page and by the
// owner tools that log a change they just made.
export async function appendNote(cust, text, day) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Type the note first — nothing was saved.");
  if (clean.length > NOTE_ENTRY_MAX) {
    throw new Error(`Keep a note under ${NOTE_ENTRY_MAX} characters (that one is ${clean.length}). Nothing was saved.`);
  }
  const d = day || new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const { patch, kept, dropped } = packNotes([{ day: d, text: clean }].concat(readNotes(cust.metadata)));
  const body = { metadata: patch };
  if (ownDescription(cust)) body.description = (DESC_PREFIX + d + " " + clean).slice(0, 350);
  await stripe("customers/" + cust.id, "POST", body);
  return { kept, dropped };
}

// Add one dated entry to the top of the log.
export async function addCustomerNote(email, note) {
  const text = String(note || "").replace(/\s+/g, " ").trim();
  if (!text) throw new Error("Type the note first — nothing was saved.");
  if (text.length > NOTE_ENTRY_MAX) {
    throw new Error(`Keep a note under ${NOTE_ENTRY_MAX} characters (that one is ${text.length}). Nothing was saved.`);
  }
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const { kept, dropped } = await appendNote(cust, text);
  return { name: cust.name || cust.email || email, kept, dropped };
}

// Log a change the owner just made, against a customer object already in hand. Never throws:
// the change itself has already happened and a note is a record of it, not part of it, so a
// metadata write that fails must not report the change as failed.
export async function logOwnerChange(cust, text) {
  try {
    if (!cust || !cust.id) return { skipped: true };
    await appendNote(cust, text);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Wipe the whole log for one customer.
export async function clearCustomerNotes(email) {
  const cust = await findCustomerByEmail(String(email || "").trim());
  if (!cust) throw new Error("No customer found with that email.");
  const had = readNotes(cust.metadata).length;
  if (!had) throw new Error("That customer has no notes to clear.");
  const patch = {};
  for (const k of NOTE_KEYS) patch[k] = "";
  const body = { metadata: patch };
  // Take our line off the Stripe description too, or it would still show a note that no
  // longer exists. Anything hand-typed there is left exactly as it is.
  if (ownDescription(cust)) body.description = "";
  await stripe("customers/" + cust.id, "POST", body);
  return { name: cust.name || cust.email || email, had };
}

// Charge an unpaid renewal now with a card the customer has on file. The card is only made the
// default for future renewals once it actually succeeds, so a second decline changes nothing.
export async function retryWithCard(invoiceId, pmId) {
  const inv = await stripe(`invoices/${invoiceId}?expand[]=customer`);
  const name = (inv.customer && (inv.customer.name || inv.customer.email)) || invoiceId;
  if (inv.status !== "open") throw new Error(`${name}: this invoice is ${inv.status} now, not waiting for payment \u2014 nothing was charged.`);
  const invSub = subIdOfInvoice(inv) ? await stripe("subscriptions/" + subIdOfInvoice(inv)) : null;
  if (!invSub || !COLLECTABLE[invSub.status]) throw new Error(`${name}: this invoice belongs to a subscription that has been cancelled, so it isn't charged from here \u2014 nothing was charged.`);
  const pm = await stripe("payment_methods/" + pmId);
  const owner = typeof pm.customer === "object" ? pm.customer && pm.customer.id : pm.customer;
  if (owner !== inv.customer.id) throw new Error(`${name}: that card isn't on this customer's account \u2014 nothing was charged.`);
  let paid;
  try { paid = await stripe(`invoices/${invoiceId}/pay`, "POST", { payment_method: pmId }); }
  catch (e) { return { ok: false, name, message: e.message || "The card was declined." }; }
  if (paid.status !== "paid") return { ok: false, name, message: "Stripe returned " + paid.status + "." };
  const subId = subIdOfInvoice(paid) || subIdOfInvoice(inv);
  if (subId) await stripe("subscriptions/" + subId, "POST", { default_payment_method: pmId });
  await stripe("customers/" + inv.customer.id, "POST", { invoice_settings: { default_payment_method: pmId } });
  return { ok: true, name, amount: paid.amount_paid, card: cardLabel(pm) };
}

// Charge a renewal Stripe created but left in draft. The amount must still be what the owner
// was shown, the subscription must be live and not paused; the charge goes to the card Stripe
// would use anyway. A decline leaves it as an ordinary failed payment with Stripe's retries.
export async function chargeDraftNow(invoiceId, expectCents) {
  const inv = await stripe(`invoices/${invoiceId}?expand[]=customer`);
  const name = (inv.customer && (inv.customer.name || inv.customer.email)) || invoiceId;
  if (inv.status !== "draft") throw new Error(`${name}: Stripe has already picked this up (it's ${inv.status} now) \u2014 nothing was charged.`);
  if (inv.collection_method !== "charge_automatically") throw new Error(`${name}: this invoice is set to be emailed, not charged \u2014 nothing was charged.`);
  if (!(expectCents > 0) || inv.amount_due !== expectCents) throw new Error(`${name}: the amount is $${((inv.amount_due || 0) / 100).toFixed(2)} now, not what was shown \u2014 refresh; nothing was charged.`);
  const subId = subIdOfInvoice(inv);
  const sub = subId ? await stripe("subscriptions/" + subId) : null;
  if (!sub || !COLLECTABLE[sub.status]) throw new Error(`${name}: this isn't on an active subscription \u2014 nothing was charged.`);
  if (sub.pause_collection) throw new Error(`${name}: billing is paused for this customer \u2014 nothing was charged.`);
  const fin = await stripe(`invoices/${invoiceId}/finalize`, "POST", {});
  if (fin.status === "paid") return { ok: true, name, amount: fin.amount_paid };
  let paid;
  try { paid = await stripe(`invoices/${invoiceId}/pay`, "POST", {}); }
  catch (e) { return { ok: false, name, message: (e.message || "The card was declined.") + " It's now under Needs attention, and Stripe will retry it." }; }
  if (paid.status !== "paid") return { ok: false, name, message: "Stripe returned " + paid.status + "." };
  return { ok: true, name, amount: paid.amount_paid };
}

// ---- Read-only listings ----

// Every live subscription, classified.
export async function repriceAudit() {
  const rows = [], subs = [];
  let after = "";
  for (let guard = 0; guard < 30; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) if (LIVE[s.status]) subs.push(s);
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  // Tiered/legacy prices are read from Stripe's preview (in parallel); everything else is local.
  const out = await pool(subs, 8, 30000, (s) => classifyLive(s));
  out.results.forEach((r, i) => rows.push(r && r.ok ? r.value : classify(subs[i], subs[i].customer)));
  for (let i = out.results.length; i < subs.length; i++) rows.push(classify(subs[i], subs[i].customer));
  const order = { review: 0, ready: 1, kept: 2, skip: 3, done: 4 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
  return rows;
}

// Customers whose subscription an owner tool cancelled with no replacement left behind.
// The old re-anchor tool cancelled first and created second, so a failed create left a
// paying customer with no subscription. This finds anyone that happened to.
export async function findOrphans() {
  const liveCustomers = new Set(), cancelled = new Map();
  let after = "";
  for (let guard = 0; guard < 30; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      const c = s.customer && typeof s.customer === "object" ? s.customer : { id: s.customer };
      if (LIVE[s.status]) liveCustomers.add(c.id);
      else if (s.status === "canceled" && s.metadata && s.metadata.internal_change === "1") {
        const prev = cancelled.get(c.id);
        if (!prev || (s.canceled_at || 0) > prev.canceledAt) {
          cancelled.set(c.id, { customerId: c.id, name: c.name || c.email || "—", email: c.email || "", canceledAt: s.canceled_at || 0, subId: s.id,
            okNoSub: !!(c.metadata && c.metadata.no_subscription_ok === "1") });
        }
      }
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  return [...cancelled.values()].filter((o) => !liveCustomers.has(o.customerId) && !o.okNoSub);
}

// ---- Upcoming charges: what Stripe will ACTUALLY charge, per customer ----
//
// Judging a subscription by its price is not enough. Tara Selleck's price was right
// ($32.50 x 2) but her next charge was $62.96, because a $2.04 credit balance sat on her
// account. A trial ending before the billing anchor does the same thing with a short,
// prorated first period. So every figure here comes from Stripe's own invoice preview.

const lineDiscount = (l) => (l.discount_amounts || []).reduce((a, d) => a + (d.amount || 0), 0);
// The invoice-item id on a preview line. In a PREVIEW Stripe gives even its own computed
// proration lines an id, so an id alone doesn't prove a real pending item exists: callers
// check it against the customer's actual pending items (see pendingItemIds).
const invoiceItemId = (l) => (l.parent && l.parent.invoice_item_details && l.parent.invoice_item_details.invoice_item)
  || (l.parent && l.parent.subscription_item_details && l.parent.subscription_item_details.invoice_item)
  || l.invoice_item || "";

// Ids of the customer's REAL pending invoice items (the only ones that can be deleted).
export async function pendingItemIds(customerId) {
  const ids = new Set();
  let after = "";
  for (let guard = 0; guard < 5; guard++) {
    const res = await stripe(`invoiceitems?customer=${customerId}&pending=true&limit=100` + (after ? "&starting_after=" + after : ""));
    for (const ii of res.data || []) ids.add(ii.id);
    if (res.has_more && res.data.length) after = res.data[res.data.length - 1].id; else break;
  }
  return ids;
}

// Preview one subscription and analyse it. Pending items are only looked up when the
// preview has a proration line, to keep the full audit fast.
export async function analyzeSub(sub) {
  const inv = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
  const lines = (inv.lines && inv.lines.data) || [];
  const needPending = lines.some(isProration);
  const cust = typeof sub.customer === "object" ? sub.customer.id : sub.customer;
  return analyzeCharge(sub, inv, needPending ? await pendingItemIds(cust) : new Set());
}

// Pure: turn one subscription + its preview into an audit row. pendingIds is the set of the
// customer's real pending invoice items.
export function analyzeCharge(sub, inv, pendingIds) {
  const pending = pendingIds || new Set();
  const c = classify(sub, sub.customer);
  const item = sub.items && sub.items.data && sub.items.data[0];
  const lines = (inv && inv.lines && inv.lines.data) || [];
  const ours = lines.filter((l) => item && lineItemId(l) === item.id);
  const regularLines = ours.filter((l) => !isProration(l));
  const prorated = ours.filter(isProration);
  const extras = lines.filter((l) => !item || lineItemId(l) !== item.id);
  const regular = regularLines.reduce((a, l) => a + (l.amount || 0), 0);
  const discount = regularLines.reduce((a, l) => a + lineDiscount(l), 0);
  const first = regularLines[0] || prorated[0] || lines[0];
  const months = c.months || (item && item.price && item.price.recurring && item.price.recurring.interval_count) || null;
  const row = {
    subId: sub.id, customerId: c.customerId, name: c.name, email: c.email, plan: c.plan, bins: c.bins,
    months, target: c.status === "kept" ? null : c.target, repriceStatus: c.status, special: c.special || "",
    created: sub.created || 0, subStatus: sub.status,
    date: (first && first.period && first.period.start) || c.next,
    amountDue: inv ? inv.amount_due : null, total: inv ? inv.total : null,
    regular, discount, recurring: regular - discount,
    balance: inv ? (inv.starting_balance || 0) : 0,
    issues: [], state: "ok",
  };
  if (sub.pause_collection) {
    row.state = "paused";
    row.pausedUntil = sub.pause_collection.resumes_at || 0;
    row.issues.push({ kind: "paused", text: pauseNote(sub) });
  }
  for (const l of prorated) {
    const ii = invoiceItemId(l);
    const days = l.period ? Math.round((l.period.end - l.period.start) / 86400) : 0;
    if (ii && pending.has(ii)) row.issues.push({ kind: "pending-proration", amount: l.amount, invoiceItem: ii,
      text: `leftover proration of $${((l.amount || 0) / 100).toFixed(2)} waiting on this charge` });
    else row.issues.push({ kind: "short-period", amount: l.amount,
      text: (l.amount || 0) < 0
        ? `a $${(-l.amount / 100).toFixed(2)} credit for ${days} unused days comes off this charge`
        : `a short ${days}-day period billed at $${(l.amount / 100).toFixed(2)} instead of a full service` });
  }
  if (row.balance < 0) row.issues.push({ kind: "credit", amount: row.balance, text: `a $${(-row.balance / 100).toFixed(2)} account credit is taken off this charge` });
  if (row.balance > 0) row.issues.push({ kind: "debit", amount: row.balance, text: `a $${(row.balance / 100).toFixed(2)} balance owed is added to this charge` });
  for (const l of extras) {
    const ii = invoiceItemId(l);
    row.issues.push({ kind: isProration(l) && pending.has(ii) ? "extra-proration" : "extra", amount: l.amount, invoiceItem: ii,
      text: `${isProration(l) ? "leftover proration" : "one-off item"}: ${l.description || "item"} ($${((l.amount || 0) / 100).toFixed(2)})` });
  }
  if (regularLines.length && c.status !== "kept" && c.target != null && regular !== c.target) {
    row.issues.push({ kind: "price", text: `billed at $${(regular / 100).toFixed(2)}; the new price for ${c.bins} bins is $${(c.target / 100).toFixed(2)}` });
  }
  if (row.state !== "paused" && row.issues.length) row.state = "attention";
  return row;
}

// Every live subscription with Stripe's real next charge. Previews run in parallel inside a
// time budget; anything not reached is reported rather than silently left out.
export async function chargeAudit() {
  const subs = [], ending = [];
  let after = "";
  for (let guard = 0; guard < 30; guard++) {
    const res = await stripe("subscriptions?status=all&limit=100&expand[]=data.customer" + (after ? "&starting_after=" + after : ""));
    const data = res.data || [];
    for (const s of data) {
      if (!LIVE[s.status]) continue;
      if (s.cancel_at_period_end || s.cancel_at) ending.push(classify(s, s.customer));
      else subs.push(s);
    }
    if (res.has_more && data.length) after = data[data.length - 1].id; else break;
  }
  const out = await pool(subs, 8, 42000, (s) => analyzeSub(s));
  const rows = [], failed = [];
  out.results.forEach((r, i) => {
    if (!r) return;
    if (r.ok) rows.push(r.value);
    else failed.push({ name: (subs[i].customer && subs[i].customer.name) || subs[i].id, error: r.error });
  });
  const byCustomer = new Map();
  for (const r of rows) { if (!byCustomer.has(r.customerId)) byCustomer.set(r.customerId, []); byCustomer.get(r.customerId).push(r); }
  for (const list of byCustomer.values()) {
    if (list.length < 2) continue;
    const oldest = Math.min(...list.map((r) => r.created || Infinity));
    for (const r of list) {
      const when = r.created ? new Date(r.created * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" }) : "unknown date";
      r.issues.push({ kind: "duplicate", text: `one of ${list.length} active subscriptions for this customer \u2014 this one was created ${when}${r.created === oldest ? " (the original)" : " (newer)"}. They'd be charged for each.` });
      if (r.state !== "paused") r.state = "attention";
    }
  }
  rows.sort((a, b) => (a.date || 0) - (b.date || 0) || a.name.localeCompare(b.name));
  return { rows, ending, failed, notLoaded: out.remaining };
}

// ---- Fixes for what the audit finds. Each re-checks live state first and verifies after. ----

// Cancel a duplicate subscription quietly. Refuses if it's the customer's only active one, so a
// customer can never be left with none. Tagged internal: no cancellation email, Mailchimp untouched.
export async function cancelDuplicateSub(subId) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const name = (sub.customer && (sub.customer.name || sub.customer.email)) || subId;
  if (!LIVE[sub.status]) throw new Error(`${name}: that subscription isn't active any more \u2014 nothing was changed.`);
  const others = ((await stripe(`subscriptions?customer=${sub.customer.id}&status=all&limit=20`)).data || [])
    .filter((x) => x.id !== sub.id && LIVE[x.status] && !x.cancel_at_period_end && !x.cancel_at);
  if (!others.length) throw new Error(`${name}: this is their only active subscription, so it isn't a duplicate \u2014 nothing was changed.`);
  await stripe(`subscriptions/${sub.id}`, "POST", { metadata: { internal_change: "1", duplicate_removed: new Date().toISOString().slice(0, 10) } });
  await stripe(`subscriptions/${sub.id}`, "DELETE");
  return { name, remaining: others.length };
}

// Remove a leftover account credit so the next charge is the full service price. Only a
// credit (negative balance) is cleared, and only if it still matches what the owner saw.
export async function clearCredit(customerId, expectBalance, subId) {
  const cust = await stripe("customers/" + customerId);
  const bal = cust.balance || 0;
  if (bal >= 0) throw new Error("There's no credit on this account any more — nothing was changed.");
  if (bal !== expectBalance) throw new Error(`The credit changed since the page loaded (now $${(-bal / 100).toFixed(2)}) — refresh and check again. Nothing was changed.`);
  await stripe(`customers/${customerId}/balance_transactions`, "POST", {
    amount: -bal, currency: "usd",
    description: "Cleared by owner: leftover credit, so the next service bills at its full price",
  });
  let amountDue = null;
  if (subId) {
    const inv = await stripe("invoices/create_preview", "POST", { subscription: subId });
    if ((inv.starting_balance || 0) !== 0) throw new Error("Stripe still shows a balance on the next charge — check this customer in Stripe.");
    amountDue = inv.amount_due;
  }
  return { name: cust.name || cust.email || customerId, cleared: -bal, amountDue };
}

// Delete a pending PRORATION item. Refuses anything already invoiced, anything that isn't a
// proration (a deliberate one-off charge or credit), or anything on another customer.
export async function removePendingProration(customerId, invoiceItemId, subId) {
  const ii = await stripe("invoiceitems/" + invoiceItemId);
  const owner = typeof ii.customer === "object" ? ii.customer.id : ii.customer;
  if (owner !== customerId) throw new Error("That item belongs to a different customer — nothing was changed.");
  if (ii.invoice) throw new Error("That item is already on an invoice — nothing was changed.");
  const isProrationItem = ii.proration === true ||
    !!(ii.parent && ii.parent.subscription_details && ii.parent.subscription_details.proration);
  if (!isProrationItem) throw new Error("That item isn't a proration (it may be a deliberate charge) — remove it in Stripe if you're sure.");
  await stripe("invoiceitems/" + invoiceItemId, "DELETE");
  let amountDue = null;
  if (subId) amountDue = (await stripe("invoices/create_preview", "POST", { subscription: subId })).amount_due;
  return { removed: ii.amount, amountDue };
}

// Replace a short first period with a full one ON THE SAME next-charge date: the subscription
// is recreated anchored to that date (created and verified before the original is cancelled).
export async function realignToNextCharge(subId, pm) {
  const sub = await stripe(`subscriptions/${subId}?expand[]=customer`);
  const item = sub.items.data[0];
  const inv = await stripe("invoices/create_preview", "POST", { subscription: sub.id });
  const pending = await pendingItemIds(sub.customer.id);
  // Lines the subscription generates for itself; real pending items are handled separately.
  const ours = inv.lines.data.filter((l) => lineItemId(l) === item.id && !pending.has(invoiceItemId(l)));
  const starts = ours.map((l) => l.period && l.period.start).filter(Boolean);
  if (!starts.length) throw new Error("Couldn't find this subscription's next charge date — nothing was changed.");
  const anchorTs = Math.min(...starts);
  if (anchorTs < Math.floor(Date.now() / 1000) + 600) throw new Error("The next charge is less than 10 minutes away — too close to change safely.");
  const meta = Object.assign({}, sub.metadata || {});
  delete meta.internal_change;
  const created = await recreateVerified(sub, { customerId: sub.customer.id, anchorTs, pm, metadata: meta });
  const after = await stripe("invoices/create_preview", "POST", { subscription: created.id });
  return { name: sub.customer.name || sub.customer.email || subId, anchorTs, amountDue: after.amount_due };
}

// What Stripe says ONE customer is right now, by the same ranking the dashboard sync uses:
// a live recurring subscription beats an on-demand purchase beats a cancelled subscription.
// null means Stripe has never billed them on a plan (a pure prospect).
export async function customerTruth(customerId) {
  const cust = await stripe("customers/" + customerId);
  if (!cust || cust.deleted) return { cust: null, truth: null };
  const subs = (await stripe(`subscriptions?customer=${customerId}&status=all&limit=100`)).data || [];
  const cm = cust.metadata || {};
  const liveSub = subs.find((s) => LIVE[s.status]);
  if (liveSub) return { cust, truth: { kind: "recurring", plan: (liveSub.metadata && liveSub.metadata.plan) || cm.plan || "" } };
  if (cm.plan === "ondemand" && cm.signup_status === "complete") return { cust, truth: { kind: "ondemand", plan: "ondemand" } };
  if (subs.length) {
    const last = subs.slice().sort((a, b2) => (b2.created || 0) - (a.created || 0))[0];
    return { cust, truth: { kind: "former", plan: (last.metadata && last.metadata.plan) || cm.plan || "" } };
  }
  return { cust, truth: null };
}

// Run fn over items with limited concurrency, starting no new work once the budget is spent.
export async function pool(items, limit, budgetMs, fn) {
  const started = Date.now(), results = [];
  let i = 0;
  async function worker() {
    while (i < items.length && Date.now() - started < budgetMs) {
      const idx = i++;
      try { results[idx] = { ok: true, value: await fn(items[idx]) }; }
      catch (e) { results[idx] = { ok: false, error: e.message || String(e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return { results, remaining: items.length - results.filter(Boolean).length };
}
