import { stripe } from "../lib/stripe.js";
import { sendEmail, paymentFailedEmail, subscriptionCancelledEmail, ownerAlertEmail } from "../lib/email.js";
import { siteUrl } from "../lib/site.js";
import { mailchimpFollowStripe } from "../lib/mailchimp-follow.js";
import { verifyStripeSignature, readRawBody } from "../lib/stripe-signature.js";
import { claim, complete, release } from "../lib/idempotency.js";
import { closeCart } from "../lib/cart-close.js";
import { log } from "../lib/log.js";
import { skipInTestMode } from "../lib/env.js";

// Who gets the internal "payment failed / subscription canceled" alerts. Comma-separated
// list of emails, set in Vercel (OWNER_ALERT_EMAIL). Empty = owner alerts off.
const OWNER_ALERTS = (process.env.OWNER_ALERT_EMAIL || "").split(",").map((s) => s.trim()).filter(Boolean);
const PLAN_LABEL = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Bi-Annual", ondemand: "On Demand" };

function fmtDate(unix) {
  if (!unix) return "";
  try { return new Date(unix * 1000).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric" }); }
  catch { return ""; }
}
function planLabel(c, obj) {
  const p = (obj && obj.metadata && obj.metadata.plan) || (c && c.metadata && c.metadata.plan) || "";
  return PLAN_LABEL[p] || "";
}
async function alertOwner(fields) {
  if (!OWNER_ALERTS.length) return;
  if (skipInTestMode("owner alert email")) return;
  const subject = fields.kind === "canceled"
    ? "Subscription canceled (failed payments) — " + (fields.name || fields.email || "customer")
    : "Payment failed — " + (fields.name || fields.email || "customer");
  const html = ownerAlertEmail(fields);
  for (const to of OWNER_ALERTS) {
    try { await sendEmail({ to, subject, html }); } catch (e) { /* one bad address shouldn't stop the rest */ }
  }
}

// The raw body is needed to check Stripe's signature, so Vercel must not parse it first.
export const config = { api: { bodyParser: false } };

// A successful first payment from the sign-up form: close the customer's Mailchimp abandoned
// cart so no reminder goes out. Card and wallet payments only (allow_redirects: "never"), so
// the one delayed confirmation is 3-D Secure, which also ends in payment_intent.succeeded.
// Only the sign-up's first charge counts (later staff charges and gift purchases are ignored).
async function handlePaymentSucceeded(event) {
  const pi = (event.data && event.data.object) || {};
  const md = pi.metadata || {};
  if (!md.mc_cart_id && md.kind !== "first_service") return { ok: true, skipped: "not a sign-up payment" };
  if (!pi.customer) return { ok: true, skipped: "no customer" };
  const customer = await stripe("customers/" + pi.customer);
  if (!customer || (customer.metadata || {}).source !== "cleanbins360-signup") return { ok: true, skipped: "not our customer" };
  return closeCart({
    customer, cartId: md.mc_cart_id || "", convertedAt: event.created,
    amountCents: pi.amount_received != null ? pi.amount_received : pi.amount, reason: event.type,
  });
}

// Authenticate the delivery. With STRIPE_WEBHOOK_SECRET set: Stripe's signature over the raw
// body. Without it (or if the raw body can't be read): the original check, re-fetching the
// event from Stripe by id, with a warning on every call until the secret is set.
async function authenticate(req) {
  const raw = await readRawBody(req);
  const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
  if (secret && raw != null) {
    const v = verifyStripeSignature(raw, req.headers["stripe-signature"], secret);
    if (!v.ok) { log.warn("webhook.signature_invalid", { reason: v.reason }); return { error: 400, message: "invalid signature" }; }
    try { return { event: JSON.parse(raw), via: "signature" }; }
    catch (e) { return { error: 400, message: "bad json" }; }
  }
  if (!secret) log.warn("webhook.signature_not_verified", { message: "STRIPE_WEBHOOK_SECRET is not set: falling back to re-fetching the event from Stripe. Set the secret to verify signatures." });
  else log.error("webhook.raw_body_unavailable", { message: "STRIPE_WEBHOOK_SECRET is set but the raw body could not be read: falling back to re-fetching the event." });

  let incoming;
  try { incoming = raw != null ? JSON.parse(raw || "{}") : (typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {})); }
  catch (e) { return { error: 400, message: "bad json" }; }
  if (!incoming || !incoming.id) return { error: 400, message: "missing event id" };
  try { return { event: await stripe("events/" + incoming.id), via: "refetch" }; }
  catch (e) { return { error: 400, message: "event not found — not authentic" }; }
}

// Stripe webhook. Handles failed renewals + cancellations (emails the customer, alerts the
// owner via OWNER_ALERT_EMAIL) and successful first payments (closes the abandoned cart).
// Each event id is processed once: duplicates and redeliveries are answered without side effects.
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const auth = await authenticate(req);
  if (auth.error) return res.status(auth.error).json({ error: auth.message });
  const event = auth.event;
  if (!event || !event.id) return res.status(400).json({ error: "missing event id" });

  const claimed = await claim(event.id);
  if (claimed === "done") return res.status(200).json({ received: true, duplicate: true });
  if (claimed === "busy") return res.status(409).json({ error: "event is being processed" });

  // ---- Payment succeeded: close the Mailchimp abandoned cart ----
  // Mailchimp failing here must not be swallowed: the reminder would still go out. So the
  // claim is released and Stripe is asked to retry (500). Nothing else runs for this event
  // type, so a retry cannot duplicate any email.
  if (event.type === "payment_intent.succeeded") {
    let cart;
    try { cart = await handlePaymentSucceeded(event); }
    catch (e) { cart = { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
    if (!cart.ok) {
      log.error("webhook.close_cart_failed", { eventId: event.id, ...cart });
      await release(event.id);
      return res.status(500).json({ received: true, handled: false, retry: true });
    }
    await complete(event.id);
    log.info("webhook.payment_succeeded", { eventId: event.id, ...cart });
    return res.status(200).json({ received: true, type: event.type, cart });
  }

  // What the Mailchimp step did, returned to Stripe so it shows in the dashboard's webhook
  // delivery log (Developers > Webhooks > event > Response). Outcome only, no personal data.
  let mailchimp = null;
  try {
    const obj = (event.data && event.data.object) || {};
    const isFail = event.type === "invoice.payment_failed";
    const isCancel = event.type === "customer.subscription.deleted";

    if ((isFail || isCancel) && obj.customer) {
      const c = await stripe("customers/" + obj.customer);

      // ---- Customer-facing email ----
      // SAFETY: only ever email customers created by THIS site. The client's live account
      // has pre-existing customers (from their old payment links) — we must never email them.
      const ours = c && c.metadata && c.metadata.source === "cleanbins360-signup";
      // Owner tools (switch / schedule / reschedule) cancel + recreate a sub as part of a change;
      // those are tagged internal_change so we DON'T email the customer a false "cancelled" notice.
      const internalChange = isCancel && obj.metadata && obj.metadata.internal_change === "1";

      // ---- Mailchimp follows Stripe ----
      // A real cancellation moves the customer to the prospect emails. Internal changes
      // (re-anchoring, plan switches) are skipped: the customer is still a customer. It runs
      // before the emails and in its own try, so neither can stop the other.
      if (isCancel && !internalChange) {
        try { mailchimp = await mailchimpFollowStripe(obj.customer); }
        catch (e) { mailchimp = { error: String((e && e.message) || e).slice(0, 200) }; /* never fail the webhook over marketing */ }
      } else if (isCancel) {
        mailchimp = { skipped: "internal change, not a cancellation" };
      }
      // A cancellation isn't news to the customer if they still have another live subscription
      // (e.g. a duplicate sign-up being removed), so the "your subscription was cancelled" email
      // only goes when they really have nothing left.
      let stillSubscribed = false;
      if (isCancel && !internalChange) {
        try {
          const subs = (await stripe("subscriptions?customer=" + obj.customer + "&status=all&limit=20")).data || [];
          stillSubscribed = subs.some((x) => x.id !== obj.id && ["active", "trialing", "past_due"].includes(x.status));
        } catch (e) { /* if we can't tell, fall back to the normal email */ }
      }
      if (ours && c.email && !internalChange && !(isCancel && stillSubscribed)) {
        if (isFail) {
          await sendEmail({
            to: c.email, subject: "Payment issue — please update your card",
            html: paymentFailedEmail({ name: c.name, manageUrl: siteUrl("/pages/account") }),
          });
        } else {
          await sendEmail({
            to: c.email, subject: "Your Clean Bins 360 subscription was cancelled",
            html: subscriptionCancelledEmail({ name: c.name }),
          });
        }
      }

      // ---- Owner alert ----
      // Fires on every failed payment, and on cancellations that Stripe attributes to
      // failed payments. It deliberately does NOT fire on owner-initiated cancellations
      // (plan switches / manual cancels), whose reason is "cancellation_requested".
      const cancelReason = obj.cancellation_details && obj.cancellation_details.reason;
      const alertThis = isFail || (isCancel && cancelReason === "payment_failure");
      if (alertThis) {
        const base = {
          name: c && c.name,
          email: c && c.email,
          phone: (c && (c.phone || (c.metadata && c.metadata.phone))) || "",
          plan: planLabel(c, obj),
          stripeUrl: "https://dashboard.stripe.com/customers/" + obj.customer,
        };
        if (isFail) {
          await alertOwner({
            ...base, kind: "failed",
            amount: obj.amount_due != null ? (obj.amount_due / 100).toFixed(2) : "",
            attempt: obj.attempt_count || "",
            nextRetry: fmtDate(obj.next_payment_attempt),
          });
        } else {
          const price = obj.items && obj.items.data && obj.items.data[0] && obj.items.data[0].price;
          const amt = price && price.unit_amount;
          await alertOwner({ ...base, kind: "canceled", amount: amt != null ? (amt / 100).toFixed(2) : "" });
        }
      }
    }

    await complete(event.id);
    return res.status(200).json({ received: true, type: event.type, ...(mailchimp ? { mailchimp } : {}) });
  } catch (e) {
    // 200 so Stripe doesn't retry forever on our own processing error. Marked done as well:
    // part of it may have run (an email sent), and a redelivery must not repeat that part.
    await complete(event.id);
    return res.status(200).json({ received: true, handled: false });
  }
}
