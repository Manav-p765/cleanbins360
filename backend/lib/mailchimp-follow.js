// Keep one customer's Mailchimp tags in line with Stripe. Run by the webhook whenever a
// subscription is cancelled, so the owner's single step (cancel in Stripe) also moves the
// customer from the current-customer emails to the prospect emails.
//
// Same safety rules as the dashboard sync: only the managed tags are touched, nobody is
// subscribed, unsubscribed or deleted, and anyone who opted out is left completely alone.
import { customerTruth } from "./billing.js";
import { getMailchimpMember, setMailchimpTags, tagDiff } from "./mailchimp.js";

export async function mailchimpFollowStripe(customerId, deps) {
  const d = Object.assign({ customerTruth, getMember: getMailchimpMember, setTags: setMailchimpTags }, deps || {});
  const { cust, truth } = await d.customerTruth(customerId);
  if (!cust || !cust.email) return { skipped: "no customer email" };
  if (!truth) return { skipped: "no billing history in Stripe" };
  const member = await d.getMember(cust.email);
  if (!member) return { skipped: "not in Mailchimp" };            // never auto-subscribe anyone
  if (member.status !== "subscribed") return { skipped: "not subscribed (" + member.status + ")" };
  const { add, remove } = tagDiff(member.tags, truth);
  if (!add.length && !remove.length) return { noop: true, kind: truth.kind };
  await d.setTags(cust.email, add, remove);
  return { changed: true, kind: truth.kind, add, remove };
}
