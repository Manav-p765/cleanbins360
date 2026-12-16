import { stripe } from "../lib/stripe.js";
import { sendEmail, paymentFailedEmail, subscriptionCancelledEmail, ownerAlertEmail } from "../lib/email.js";
import { siteUrl } from "../lib/site.js";
import { mailchimpFollowStripe } from "../lib/mailchimp-follow.js";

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
  const subject = fields.kind === "canceled"
    ? "Subscription canceled (failed payments) — " + (fields.name || fields.email || "customer")
    : "Payment failed — " + (fields.name || fields.email || "customer");
  const html = ownerAlertEmail(fields);
  for (const to of OWNER_ALERTS) {
    try { await sendEmail({ to, subject, html }); } catch (e) { /* one bad address shouldn't stop the rest */ }
  }
}

// Stripe webhook. Authenticates each event by RE-FETCHING it from Stripe (an attacker
// can't forge a real event id, and the re-fetched data is authoritative), which avoids
// raw-body signature handling on Vercel serverless. Handles failed renewals + cancellations:
// emails the customer, and alerts the owner (OWNER_ALERT_EMAIL).
export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  let incoming;
  try { incoming = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {}); }
  catch { return res.status(400).json({ error: "bad json" }); }
  if (!incoming || !incoming.id) return res.status(400).json({ error: "missing event id" });

  // Verify authenticity
  let event;
  try { event = await stripe("events/" + incoming.id); }
  catch { return res.status(400).json({ error: "event not found — not authentic" }); }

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

    return res.status(200).json({ received: true, type: event.type, ...(mailchimp ? { mailchimp } : {}) });
  } catch (e) {
    // 200 so Stripe doesn't retry forever on our own processing error
    return res.status(200).json({ received: true, handled: false });
  }
}
