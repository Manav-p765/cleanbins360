// Close a lead's Mailchimp cart for good: delete it in Mailchimp, then invalidate the recovery
// link and mark the cart converted on the Stripe customer, so the sign-up form can never
// recreate it. Used by the Stripe webhook on payment, and by staff sign-ups with a scheduled
// start (no payment today, so no webhook will ever come for them).
//
// Returns { ok, ... }. ok:false means the Mailchimp delete failed and the caller should retry
// (the webhook answers 500 so Stripe redelivers). Stripe write failures throw.
import { stripe } from "./stripe.js";
import { deleteCart } from "./mailchimp-cart.js";
import { MD, readJson, fitsMetadata } from "./cart-sync.js";
import { log } from "./log.js";

export async function closeCart({ customer, cartId, convertedAt, amountCents, reason }) {
  const meta = (customer && customer.metadata) || {};
  const id = cartId || meta[MD.token] || "";
  const cart = readJson(meta, MD.cart) || {};

  const d = await deleteCart(id);
  if (!d.ok) return { ok: false, step: "mailchimp_delete", cartId: id ? "present" : "none" };
  // Carts of retired tokens still waiting to be deleted go too; any failure means retry.
  for (const old of cart.pd || []) {
    const r = await deleteCart(old);
    if (!r.ok) return { ok: false, step: "mailchimp_delete_retired" };
  }

  const updates = {};
  if (meta[MD.token]) updates[MD.token] = "";                         // "" removes the key: link dead
  if (cart.st !== "converted" || (cart.pd || []).length) updates[MD.cart] = JSON.stringify({ at: cart.at || 0, st: "converted", sig: "", cp: cart.cp || 0, pd: [] });
  // Converted timestamp and amount: written once, by the first event that gets here.
  if (convertedAt && !meta[MD.converted]) {
    updates[MD.converted] = JSON.stringify({ at: convertedAt, amount: amountCents != null ? amountCents / 100 : null, via: reason || "" });
  }
  if (customer && customer.id && Object.keys(updates).length) {
    if (fitsMetadata(meta, updates)) await stripe("customers/" + customer.id, "POST", { metadata: updates });
    else log.error("stripe.metadata_limit", { customerId: customer.id, step: "close_cart" });
  }
  log.info("cart.closed", { customerId: customer && customer.id, reason: reason || "", deleted: !!id, dryRun: !!d.dryRun, alreadyGone: !!d.alreadyGone });
  return { ok: true, deleted: !!id, dryRun: !!d.dryRun };
}
