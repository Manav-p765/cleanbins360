import { stripe } from "./stripe.js";

// Reward amounts — client decision 2026-10-20, replacing the earlier $10-each-way rule:
//   - the EXISTING customer who referred gets $30 account credit
//   - the NEW customer gets nothing
//   - it applies on ANY plan, and there is no cap on how many times you can earn it
// Override via Vercel env vars (REFERRAL_DISCOUNT_CENTS / REFERRER_CREDIT_CENTS) — no code change needed.
export const REFEREE_DISCOUNT_CENTS = parseInt(process.env.REFERRAL_DISCOUNT_CENTS || "0", 10);    // new customer gets no discount
export const REFERRER_CREDIT_CENTS = parseInt(process.env.REFERRER_CREDIT_CENTS || "3000", 10);    // referrer account credit ($30)

// Unique shareable code per customer, e.g. "JANE7K2QX"
export function genReferralCode(name) {
  const base = (name || "CLEAN").replace(/[^a-zA-Z]/g, "").slice(0, 5).toUpperCase() || "CLEAN";
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  return base + rand;
}

// Find a partner by their partner code.
export async function findPartner(code) {
  if (!code) return null;
  const clean = String(code).trim().toUpperCase();
  const q = encodeURIComponent("metadata['partner_code']:'" + clean + "'");
  const r = await stripe("customers/search?query=" + q + "&limit=1");
  return (r.data && r.data[0]) || null;
}

// Find an existing CUSTOMER by the shareable code on their own account.
//
// Separate from findPartner: a partner is an affiliate paid out by hand, while
// this is a customer who gets account credit automatically. The two code spaces
// are different metadata keys, so a code can only ever mean one of them.
export async function findReferrer(code) {
  if (!code) return null;
  const clean = String(code).trim().toUpperCase();
  const q = encodeURIComponent("metadata['referral_code']:'" + clean + "'");
  const r = await stripe("customers/search?query=" + q + "&limit=1");
  return (r.data && r.data[0]) || null;
}

// Give the referrer account credit (negative balance auto-applies to their next invoice).
export async function creditReferrer(referrerId, cents, note) {
  return stripe("customers/" + referrerId + "/balance_transactions", "POST", {
    amount: -Math.abs(cents), currency: "usd", description: note || "Referral credit",
  });
}
