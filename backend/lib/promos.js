// ---- Neighbourhood promotions -------------------------------------------------------------
// A standing PRICE for a street or estate, not a one-off discount.
//
// These deliberately do NOT use Stripe coupons. A coupon comes off once (duration "once"), or by
// a fixed amount forever, and neither matches what was agreed: the neighbourhood price applies to
// every service, for as long as they stay on the plan, and it has to scale correctly when someone
// has more bins than the promo includes. So the code replaces the plan price outright.
//
// Oak Forest Estates (client, 2026-10-27): Quarterly $50 per service and Twice a Year $80 per
// service, each covering up to 3 bins, with any bin beyond the third at the normal additional-bin
// rate ($15). Monthly and Bi-Monthly are not part of this promo.
export const NEIGHBORHOOD_PROMOS = {
  OAKFOREST: {
    label: "Oak Forest Estates",
    includedBins: 3,
    prices: { quarterly: 5000, biannual: 8000 },   // cents, per service, up to includedBins
  },
};

// The promo for a code, or null. Case-insensitive, so "oakforest" works on the phone too.
export function findNeighborhoodPromo(code) {
  const clean = String(code || "").trim().toUpperCase();
  const promo = NEIGHBORHOOD_PROMOS[clean];
  return promo ? { code: clean, ...promo } : null;
}

// Their per-service price. The promo price covers the included bins; anything above that is
// charged at the plan's normal additional-bin rate, so a 4-bin house pays the promo price plus
// one extra bin. Returns null when the plan is not part of the promo, which the caller must
// report rather than silently falling back to list price.
export function neighborhoodPriceCents(promo, plan, bins, pricing) {
  if (!promo || !promo.prices[plan]) return null;
  const n = Math.max(1, parseInt(bins, 10) || 0);
  const extra = Math.max(0, n - promo.includedBins);
  const addl = Math.round(Number((pricing || {})[plan + "_additional"] || 15) * 100);
  return promo.prices[plan] + extra * addl;
}

// Which plans a promo covers, for error messages and for the sign-up form.
export function neighborhoodPlans(promo) {
  return promo ? Object.keys(promo.prices) : [];
}
