// The service catalogue as Mailchimp sees it: one product per plan, with one variant each.
// The plan keys are the stable IDs used everywhere else (Stripe metadata, the signup form).
// Prices are NOT kept here; they come from the theme settings via getPricing()/priceCents().
export const PLANS = {
  monthly: "Monthly Cleaning",
  bimonthly: "Bi-Monthly Cleaning",
  quarterly: "Quarterly Cleaning",
  biannual: "Bi-Annual Cleaning",
  ondemand: "On Demand Cleaning",
};

export const PLAN_KEYS = Object.keys(PLANS);

export function isPlan(p) { return Object.prototype.hasOwnProperty.call(PLANS, p); }
