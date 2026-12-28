// "Your payment is coming up" emails, sent by the owner from Mailchimp.
//
// Mailchimp can't see what Stripe is about to charge, so for one charge date this copies each
// customer's plan and exact amount into merge fields and tags them. The owner then sends a
// campaign to that tag. Nothing here sends an email.
//
// Same rules as the rest of our Mailchimp code: only people who are already subscribed are
// touched, and nobody is ever added, resubscribed, unsubscribed or deleted.
import { pool } from "./billing.js";
import { ensureMergeField, setMailchimpTags, setMemberMergeFields } from "./mailchimp.js";

export const FIELDS = { date: "CHGDATE", plan: "CHGPLAN", amount: "CHGAMT" };   // Mailchimp allows 10 characters
const FIELD_LABELS = { CHGDATE: "Upcoming charge date", CHGPLAN: "Upcoming charge plan", CHGAMT: "Upcoming charge amount" };
const PLAN_LABEL = { monthly: "Monthly Plan", bimonthly: "Every 2 Months Plan", quarterly: "Quarterly Plan", biannual: "Twice A Year Plan" };

const PT_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
// The Pacific calendar day of a Stripe timestamp, as YYYY-MM-DD.
export const chargeDay = (ts) => ts ? PT_DAY.format(new Date(ts * 1000)) : "";

export function validDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || "")) return false;
  const d = new Date(day + "T12:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === day;
}
const fmt = (day, opts) => new Date(day + "T12:00:00Z").toLocaleDateString("en-US", Object.assign({ timeZone: "UTC" }, opts));
export const longDate = (day) => fmt(day, { month: "long", day: "numeric", year: "numeric" });
export const reminderTag = (day) => "Charge " + fmt(day, { month: "short", day: "numeric", year: "numeric" }).replace(",", "");

// Sort one day's charges into who can be emailed and who can't. Pure: reads nothing, writes nothing.
//   ready       subscribed in Mailchimp, one charge, known plan and amount
//   unreachable charged that day, but Mailchimp can't email them
//   held        charged that day, but the email would be wrong or misleading
//   stale       still tagged for this day, but shouldn't be (moved, paused, cancelled...)
export function planReminder(audit, members, day) {
  const tag = reminderTag(day);
  const byEmail = new Map(members.filter((m) => m.email).map((m) => [m.email, m]));
  const due = audit.rows.filter((r) => r.state !== "paused" && chargeDay(r.date) === day);
  const perEmail = new Map();
  for (const r of due) if (r.email) perEmail.set(r.email, (perEmail.get(r.email) || 0) + 1);

  const ready = [], unreachable = [], held = [];
  for (const r of due) {
    const m = byEmail.get(r.email);
    const row = { name: r.name, email: r.email, plan: PLAN_LABEL[r.plan] || "", bins: r.bins, amount: r.amountDue,
      notes: (r.issues || []).map((i) => i.text) };
    if (!(r.amountDue > 0)) held.push({ ...row, why: r.amountDue === 0 ? "nothing will be charged" : "Stripe gave no amount" });
    else if (perEmail.get(r.email) > 1) held.push({ ...row, why: "more than one charge that day, and the email can only show one amount" });
    else if (!row.plan) held.push({ ...row, why: "plan not recognised" });
    else if (!r.email) unreachable.push({ ...row, why: "no email address in Stripe" });
    else if (!m) unreachable.push({ ...row, why: "not in Mailchimp" });
    else if (m.status !== "subscribed") unreachable.push({ ...row, why: m.status === "cleaned" ? "address bounced" : m.status || "not subscribed" });
    else {
      const fields = { [FIELDS.date]: longDate(day), [FIELDS.plan]: row.plan, [FIELDS.amount]: (r.amountDue / 100).toFixed(2) };
      const tagged = m.tags.includes(tag);
      if (!m.fname) row.notes.push("no first name in Mailchimp, so the email says \u201cHi there\u201d");
      ready.push({ ...row, fname: m.fname, fields, tagged, loaded: tagged && Object.keys(fields).every((k) => String((m.merge || {})[k] || "") === fields[k]) });
    }
  }
  const ok = new Set(ready.map((r) => r.email));
  const stale = members.filter((m) => m.tags.includes(tag) && !ok.has(m.email)).map((m) => ({ email: m.email }));
  // A subscription Stripe couldn't preview isn't in audit.rows, so its tag may be right.
  const incomplete = (audit.failed || []).length + (audit.notLoaded || 0);
  return { day, tag, ready, unreachable, held, stale: incomplete ? [] : stale, incomplete, total: due.length };
}

// Load the plan into Mailchimp. Safe to repeat: people already correct are skipped.
export async function loadReminder(plan, budgetMs, deps) {
  const d = Object.assign({ ensureMergeField, setMailchimpTags, setMemberMergeFields }, deps || {});
  if (plan.incomplete) throw new Error("Stripe didn't return every subscription, so nothing was loaded. Refresh and try again.");
  for (const t of Object.values(FIELDS)) await d.ensureMergeField(t, FIELD_LABELS[t]);

  const jobs = plan.stale.map((s) => async () => { await d.setMailchimpTags(s.email, [], [plan.tag]); return "removed"; })
    .concat(plan.ready.filter((r) => !r.loaded).map((r) => async () => {
      // Untag before changing an amount and tag last, so nobody is ever in the segment with
      // an old or missing amount, even if this stops halfway.
      if (r.tagged) await d.setMailchimpTags(r.email, [], [plan.tag]);
      const w = await d.setMemberMergeFields(r.email, r.fields);
      if (!w || !w.ok) throw new Error("not in Mailchimp");
      await d.setMailchimpTags(r.email, [plan.tag], []);
      return "loaded";
    }));
  const out = await pool(jobs, 5, budgetMs, (job) => job());
  const count = (v) => out.results.filter((r) => r && r.ok && r.value === v).length;
  const errors = out.results.filter((r) => r && !r.ok).map((r) => r.error);
  return { loaded: count("loaded"), removed: count("removed"), errors, remaining: out.remaining };
}

// The owner's approved wording (December 2026) with Mailchimp's merge tags in place.
export function reminderCopy(day) {
  const month = fmt(day, { month: "long" });
  const january = month === "January";
  return {
    subject: `Your Clean Bins 360 payment is scheduled for ${fmt(day, { month: "long", day: "numeric" })}`,
    body: `Hi *|IF:FNAME|**|FNAME|**|ELSE:|*there*|END:IF|*,

Just a friendly reminder that your upcoming payment for your Clean Bins 360 *|${FIELDS.plan}|* is scheduled for ${fmt(day, { month: "long", day: "numeric" })}. Your bins are scheduled to be cleaned during the month of ${month}.

Payment Date: *|${FIELDS.date}|*
Payment Amount: $*|${FIELDS.amount}|*

Your payment will be automatically processed using your card on file. No action is needed unless you need to update your payment information or have any questions.

If you need any assistance, please give us a call at 818-925-2467 or simply reply to this email.

Thank you for choosing Clean Bins 360. We look forward to keeping your bins sparkling clean${january ? " in the new year" : ""}!

${january ? "Happy New Year!\n" : ""}Clean Bins 360`,
  };
}

// The email as one customer will read it: the same wording with Mailchimp's tags filled in.
export function fillCopy(text, r) {
  return text.replace("*|IF:FNAME|**|FNAME|**|ELSE:|*there*|END:IF|*", () => r.fname || "there")
    .replace(/\*\|(\w+)\|\*/g, (all, k) => k in r.fields ? r.fields[k] : all);
}
