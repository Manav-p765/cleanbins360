// Estimates for one-off work (pressure washing, junk removal, dumpster rentals).
//
// WHY THIS IS BUILT ON INVOICES, NOT STRIPE QUOTES
// Stripe's quote tool refuses one-off line items on the client's plan - it wants Invoicing
// Plus. Invoices have no such restriction. More importantly, Stripe account credit only ever
// applies to INVOICES, which is the whole reason the Conejo Deals $50 needed custom code at
// website checkout. Building estimates on invoices means those credits apply by themselves,
// and Stripe provides the hosted payment page and the PDF for free.
//
// HOW AN ESTIMATE IS STORED
// A Stripe DRAFT invoice. A draft charges nobody, can be edited, and can be deleted outright,
// which is exactly the shape of an estimate. Approving it finalises the draft - at which point
// it becomes a real invoice and Stripe applies any credit. There is no second database, and
// everything the owner sees in Stripe is the same object the customer approved.
import crypto from "node:crypto";
import { stripe, findCustomerByEmail } from "./stripe.js";
import { sendEmail, estimateAnswerEmail } from "./email.js";
import { skipInTestMode } from "./env.js";

export const ESTIMATE_FLAG = "cb_estimate";          // metadata marker on every estimate invoice
export const COLLECT_MODES = ["full", "deposit", "on_completion"];
export const DEFAULT_EXPIRY_DAYS = 15;               // the client's choice, 2026-11-19

// The work an estimate can be for. This value is sent to Zapier and becomes the Workiz tag,
// which is how the owner branches her automations - a pressure washing lead must not get the
// trash bin welcome email. Keep these spelled exactly as the Workiz tags.
export const SERVICE_TYPES = [
  "Pressure Washing",
  "Junk Removal",
  "Dumpster Rental",
  "Trash Bin Cleaning",
  "Other Service",
];

// ---------------------------------------------------------------------------------------
// Pure helpers. No I/O, so the arithmetic that decides what a customer is charged can be
// tested exhaustively without touching Stripe.
// ---------------------------------------------------------------------------------------

// One line per item: "description | qty | unit price". Qty defaults to 1, and the price may be
// written with or without a dollar sign. Blank lines are skipped so a stray newline in the
// textarea is not an error.
export function parseItems(text) {
  const out = [];
  const errors = [];
  const lines = String(text || "").split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const bits = line.split("|").map((b) => b.trim());
    const desc = bits[0];
    if (!desc) { errors.push("Line " + (i + 1) + ": no description."); return; }
    let qty = 1, priceStr = bits[1];
    if (bits.length >= 3) { qty = Number(bits[1]); priceStr = bits[2]; }
    if (!Number.isFinite(qty) || qty < 1 || qty !== Math.floor(qty)) {
      errors.push("Line " + (i + 1) + ": quantity must be a whole number of 1 or more.");
      return;
    }
    const cleaned = String(priceStr == null ? "" : priceStr).replace(/[$,\s]/g, "");
    const price = Number(cleaned);
    if (!cleaned || !Number.isFinite(price) || price < 0) {
      errors.push("Line " + (i + 1) + ': needs a price, e.g. "Backyard | 250".');
      return;
    }
    // Round to the cent rather than trusting floating point: 19.99 * 100 is 1998.9999...
    out.push({ description: desc, quantity: qty, unitCents: Math.round(price * 100) });
  });
  if (!out.length && !errors.length) errors.push("Add at least one line.");
  return { items: out, errors };
}

export function itemsTotalCents(items) {
  return (items || []).reduce((sum, i) => sum + (i.unitCents * i.quantity), 0);
}

// What the customer sees: the job total, the credit sitting on their account, and the net.
// Stripe stores credit as a NEGATIVE customer balance, so it is flipped here.
export function estimateTotals({ items, customerBalance, collect, depositCents }) {
  const total = itemsTotalCents(items);
  const credit = Math.max(0, -Number(customerBalance || 0));
  const creditApplied = Math.min(credit, total);
  const net = total - creditApplied;
  let dueNow = net;                                   // "full"
  if (collect === "on_completion") dueNow = 0;
  else if (collect === "deposit") dueNow = Math.min(net, Math.max(0, Math.round(depositCents || 0)));
  return {
    totalCents: total,
    creditAvailableCents: credit,
    creditAppliedCents: creditApplied,
    netCents: net,
    dueNowCents: dueNow,
    dueLaterCents: Math.max(0, net - dueNow),
    creditLeftOverCents: Math.max(0, credit - creditApplied),
  };
}

// Stripe will not take a payment under 50c. A deposit below that cannot be collected, and
// silently rounding it up would charge more than the owner typed.
export const MIN_CHARGE_CENTS = 50;

export function validateEstimate({ items, collect, depositCents }) {
  const errors = [];
  if (!items || !items.length) errors.push("Add at least one line.");
  if (COLLECT_MODES.indexOf(collect) < 0) errors.push("Choose how payment is collected.");
  const total = itemsTotalCents(items || []);
  if (total <= 0) errors.push("The total must be more than zero.");
  if (collect === "deposit") {
    const d = Math.round(depositCents || 0);
    if (d < MIN_CHARGE_CENTS) errors.push("A deposit must be at least $0.50.");
    if (d >= total) errors.push("A deposit has to be less than the total - use “pay in full” instead.");
  }
  return errors;
}

export function expiryTimestamp(days) {
  const n = Number(days);
  const d = Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_EXPIRY_DAYS;
  return Math.floor(Date.now() / 1000) + d * 86400;
}

// An estimate is only still open if it was sent, has not been answered, and has not run out.
export function estimateState(meta, invoiceStatus, nowSec) {
  const m = meta || {};
  const now = nowSec || Math.floor(Date.now() / 1000);
  if (invoiceStatus === "paid") return "paid";
  if (invoiceStatus === "void") return "void";
  if (m.estimate_status === "declined") return "declined";
  if (m.estimate_status === "not_chosen") return "not chosen";
  if (m.estimate_status === "approved") return invoiceStatus === "open" ? "awaiting payment" : "approved";
  const exp = Number(m.estimate_expires || 0);
  if (exp && exp < now) return "expired";
  return "sent";
}

// ---------------------------------------------------------------------------------------
// Stripe operations.
// ---------------------------------------------------------------------------------------

// Build the estimate as a draft invoice. Nothing is charged and no email goes out: Stripe only
// sends an invoice once it is finalised, which is what approval does.
export async function createEstimate(input) {
  const email = String(input.email || "").trim();
  if (!email) throw new Error("Enter the customer's email.");
  const collect = String(input.collect || "full");
  const depositCents = Math.round(Number(input.depositDollars || 0) * 100);

  // One option is the ordinary case; two is not unusual, which is how the client put it. A
  // single option is simply a group of one, so there is one code path rather than two.
  const rawOptions = (Array.isArray(input.options) && input.options.length
    ? input.options
    : [{ label: "", itemsText: input.itemsText }])
    .filter((o) => String((o && o.itemsText) || "").trim());
  if (!rawOptions.length) throw new Error("Add at least one line.");
  if (rawOptions.length > 4) throw new Error("Four options is the most a customer should be asked to choose between.");

  const parsed = [];
  const errors = [];
  rawOptions.forEach((o, i) => {
    const { items, errors: pe } = parseItems(o.itemsText);
    const label = String(o.label || "").trim() || (rawOptions.length > 1 ? "Option " + String.fromCharCode(65 + i) : "");
    const where = rawOptions.length > 1 ? label + ": " : "";
    for (const e of pe) errors.push(where + e);
    for (const e of validateEstimate({ items, collect, depositCents })) errors.push(where + e);
    parsed.push({ label, items });
  });
  if (errors.length) throw new Error(errors.join(" "));

  const serviceType = String(input.serviceType || "").trim();
  if (!serviceType) throw new Error("Pick the type of work.");

  let cust = await findCustomerByEmail(email);
  if (!cust) {
    cust = await stripe("customers", "POST", {
      email,
      name: String(input.name || "").trim() || undefined,
      metadata: { source: "cleanbins360-signup", signup_status: "estimate" },
    });
  }

  const expires = expiryTimestamp(input.expiryDays);

  // The invoice is created FIRST and every line is attached to it by id. The alternative -
  // leaving items "pending" on the customer for a new invoice to sweep up - does not work on
  // this API version anyway, and would be the wrong thing regardless: a sweep collects every
  // pending item the customer happens to have, so an unrelated charge could silently land on
  // an estimate.
  // Options of the same estimate share a group id, so the customer's page can find its
  // siblings and so approving one can clear the rest away.
  const group = parsed.length > 1
    ? "eg_" + crypto.randomBytes(8).toString("hex")
    : "";

  const invoices = [];
  for (let i = 0; i < parsed.length; i++) {
    const opt = parsed[i];
    const inv = await stripe("invoices", "POST", {
      customer: cust.id,
      collection_method: "send_invoice",
      days_until_due: 30,
      auto_advance: false,               // never finalise itself; approval does that
      description: String(input.memo || "").trim() || undefined,
      metadata: {
        [ESTIMATE_FLAG]: "1",
        estimate_status: "sent",
        estimate_service: serviceType,
        estimate_collect: collect,
        estimate_deposit_cents: collect === "deposit" ? String(depositCents) : "",
        estimate_expires: String(expires),
        estimate_created: String(Math.floor(Date.now() / 1000)),
        estimate_group: group,
        estimate_option_label: opt.label,
        estimate_option_index: String(i + 1),
        estimate_option_count: String(parsed.length),
      },
    });

    for (const it of opt.items) {
      // This API version rejects `unit_amount` on an invoice item and wants
      // `unit_amount_decimal` (a string) with the quantity beside it. Checked against Stripe
      // rather than assumed: `amount` is accepted too but carries no quantity, and the
      // customer should see "2 x $75" rather than a bare $150.
      await stripe("invoiceitems", "POST", {
        customer: cust.id,
        invoice: inv.id,
        description: it.description,
        quantity: it.quantity,
        unit_amount_decimal: String(it.unitCents),
        currency: "usd",
      });
    }
    // Re-read so the caller gets the real total rather than the empty shell.
    invoices.push(await stripe("invoices/" + inv.id));
  }

  // The link always points at the FIRST option; the page finds the others from the group.
  return { invoice: invoices[0], invoices, customer: cust, items: parsed[0].items, options: parsed, group, expires };
}

// Read one estimate and work out what the customer should be shown. The customer is re-read so
// the credit figure is current rather than whatever it was when the estimate was written.
export async function readEstimate(invoiceId) {
  // A removed estimate is GONE from Stripe, and asking for it raises "No such invoice".
  // Returning null for that is the contract every caller already relies on - the customer's
  // page turns it into "we couldn't find that estimate" rather than an error.
  let inv = null;
  try { inv = await stripe("invoices/" + invoiceId); } catch (e) { return null; }
  if (!inv || inv.deleted) return null;
  const m = inv.metadata || {};
  if (m[ESTIMATE_FLAG] !== "1") return null;          // not one of ours; never expose it
  const custId = typeof inv.customer === "object" ? inv.customer.id : inv.customer;
  const cust = await stripe("customers/" + custId);
  const items = (inv.lines && inv.lines.data ? inv.lines.data : []).map((l) => ({
    description: l.description || "",
    quantity: l.quantity || 1,
    unitCents: l.quantity ? Math.round((l.amount || 0) / l.quantity) : (l.amount || 0),
    amountCents: l.amount || 0,
  }));
  const collect = m.estimate_collect || "full";
  const depositCents = Number(m.estimate_deposit_cents || 0);
  const linesOf = (i) => (i.lines && i.lines.data ? i.lines.data : []).map((l) => ({
    description: l.description || "",
    quantity: l.quantity || 1,
    unitCents: l.quantity ? Math.round((l.amount || 0) / l.quantity) : (l.amount || 0),
    amountCents: l.amount || 0,
  }));
  const totalsOf = (its) => estimateTotals({
    items: its.map((i) => ({ unitCents: i.unitCents, quantity: i.quantity })),
    customerBalance: cust.balance, collect, depositCents,
  });

  // When this estimate offers a choice, load its siblings so the page can show them together.
  // Scoped to this customer's invoices, so the lookup is bounded however many estimates exist.
  let options = [];
  let chosenId = m.estimate_chosen || "";
  if (m.estimate_group) {
    const all = (await stripe("invoices?customer=" + custId + "&limit=100")).data || [];
    options = all
      .filter((x) => (x.metadata || {}).estimate_group === m.estimate_group && !x.deleted)
      .map((x) => {
        const xm = x.metadata || {};
        const its = linesOf(x);
        if (xm.estimate_chosen) chosenId = xm.estimate_chosen;
        return {
          id: x.id,
          label: xm.estimate_option_label || "Option",
          index: Number(xm.estimate_option_index || 0),
          status: x.status,
          state: estimateState(xm, x.status, null),
          items: its,
          totals: totalsOf(its),
          hostedUrl: x.hosted_invoice_url || "",
        };
      })
      .sort((a, b) => a.index - b.index);
  }

  // Once an option has been chosen, the estimate IS that option.
  const shown = (chosenId && options.find((o) => o.id === chosenId)) || null;
  const theItems = shown ? shown.items : items;

  return {
    id: inv.id,
    status: inv.status,
    // Once an option has been chosen the estimate's state is that option's. The link the
    // customer holds points at the first option, which may well be the one they turned down -
    // reading its state would tell them their estimate was "not chosen", which is nonsense
    // from where they are standing.
    state: shown ? shown.state : estimateState(m, inv.status, null),
    service: m.estimate_service || "",
    collect,
    memo: inv.description || "",
    expires: Number(m.estimate_expires || 0),
    approvedAt: Number(m.estimate_approved_at || 0),
    hostedUrl: (shown && shown.hostedUrl) || inv.hosted_invoice_url || "",
    pdfUrl: inv.invoice_pdf || "",
    customer: { id: cust.id, email: cust.email || "", name: cust.name || "", balance: cust.balance || 0 },
    items: theItems,
    totals: totalsOf(theItems),
    group: m.estimate_group || "",
    options,                       // empty for a single-option estimate
    chosenId,
  };
}

// Hand an approved estimate to Zapier so it can raise the Workiz lead.
//
// The service type is the point of this: it becomes the Workiz tag the owner branches her
// automations on, so a pressure washing job stops receiving the trash bin welcome email.
//
// Never fatal, and deliberately so. By the time this runs the customer has approved and may
// already have paid; a webhook that is down must not undo that. A failure comes back as a
// note for the owner to add the job by hand, exactly as the Conejo Deals hook does.
//
// Unlike the Conejo flow there is no address to pull apart here: a Stripe customer already
// stores line1, city, state and postal code separately, which is the shape Workiz wants.
export async function sendEstimateToZapier(est) {
  const hook = String(process.env.ZAPIER_ESTIMATE_HOOK_URL || "").trim();
  if (!/^https:\/\/hooks\.zapier\.com\//.test(hook)) return { skipped: "no hook configured" };
  try {
    const cust = await stripe("customers/" + est.customer.id);
    const a = cust.address || {};
    const name = String(cust.name || "").trim();
    const bits = name.split(/\s+/);
    const money = (c) => (c / 100).toFixed(2);
    const r = await fetch(hook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // Every key is always present: Zapier builds its field mapping from one sample
        // request, so a key that sometimes vanishes breaks the mapping.
        source: "Website Estimate",
        service_type: est.service || "Other Service",     // -> the Workiz tag
        first_name: bits[0] || "", last_name: bits.slice(1).join(" "), name,
        email: cust.email || "", phone: cust.phone || "",
        service_address: [a.line1, a.city, [a.state, a.postal_code].filter(Boolean).join(" ")]
          .filter(Boolean).join(", "),
        service_street: a.line1 || "", service_city: a.city || "",
        service_state: a.state || "CA", service_zip: a.postal_code || "",
        work: (est.items || []).map((i) => (i.quantity > 1 ? i.quantity + " x " : "") + i.description).join("; "),
        estimate_total: money(est.totals.totalCents),
        credit_applied: money(est.totals.creditAppliedCents),
        amount_due: money(est.totals.netCents),
        due_now: money(est.totals.dueNowCents),
        payment_terms: est.collect,
        estimate_id: est.id,
        stripe_customer_id: est.customer.id,
      }),
    });
    return r.ok ? { sent: true } : { error: "Zapier returned " + r.status };
  } catch (e) {
    return { error: String((e && e.message) || e).slice(0, 160) };
  }
}

// The customer said yes.
//
//   full          - finalise the invoice; Stripe applies their credit and takes payment on its
//                   own hosted page.
//   on_completion - leave it as a draft. The work happens, then the owner sends it.
//   deposit       - finalise a SEPARATE deposit invoice now, and put a matching negative line
//                   on the main draft so the final bill already shows the deposit paid. Two
//                   invoices is how a deposit is normally done, and it keeps each payment its
//                   own record.

// ---- Tell the owner, either way ------------------------------------------------------
// The client asked to hear about a "no thanks" as well as a yes, because a decline is the
// one that needs a phone call. Never fatal and never awaited for correctness: by the time
// this runs the customer has already answered, and a mail problem must not undo that or
// show them an error for something that concerns only us.
const OWNER_ALERTS = (process.env.OWNER_ALERT_EMAIL || "").split(",").map((x) => x.trim()).filter(Boolean);

async function alertOwnerAboutEstimate(kind, est, extra) {
  if (!OWNER_ALERTS.length) return { skipped: "no owner address configured" };
  if (skipInTestMode("owner alert email")) return { skipped: "test mode" };
  const money = (c) => ((c || 0) / 100).toFixed(2);
  const chosen = est.chosenId && (est.options || []).find((o) => o.id === est.chosenId);
  const fields = {
    kind,
    name: est.customer.name || "",
    email: est.customer.email || "",
    service: est.service || "",
    chosen: chosen ? chosen.label : "",
    total: money(est.totals && est.totals.totalCents),
    deposit: (extra && extra.depositCents) ? money(extra.depositCents) : "",
    payNow: !!(extra && extra.payNow),
    reason: (extra && extra.reason) || "",
    items: (est.items || []).map((i) => ({
      label: (i.description || "Item") + (i.quantity > 1 ? " x" + i.quantity : ""),
      amount: money((i.unitCents || 0) * (i.quantity || 1)),
    })),
    adminUrl: SITE_ADMIN_URL,
  };
  const who = fields.name || fields.email || "a customer";
  const subject = (kind === "approved" ? "Estimate approved — " : "Estimate declined — ") + who;
  const html = estimateAnswerEmail(fields);
  const out = [];
  for (const to of OWNER_ALERTS) {
    try { out.push(await sendEmail({ to, subject, html })); } catch (e) { /* one bad address must not stop the rest */ }
  }
  return { sent: out.length };
}
const SITE_ADMIN_URL = (process.env.BACKEND_ORIGIN || "https://cleanbins360-backend.vercel.app").replace(/\/+$/, "") + "/api/admin?estimates=1";

export async function approveEstimate(invoiceId, chosenId) {
  const est = await readEstimate(invoiceId);
  if (!est) throw new Error("That estimate could not be found.");
  if (est.state === "declined") throw new Error("This estimate was already declined.");
  if (est.state === "expired") throw new Error("This estimate has expired. Please ask us for a new one.");
  if (est.approvedAt || est.chosenId) throw new Error("This estimate was already approved.");

  // A choice of options: settle which one first, then approve that one.
  if (est.options.length > 1) {
    const pick = est.options.find((o) => o.id === String(chosenId || ""));
    if (!pick) throw new Error("Please choose one of the options first.");
    // The others are marked, never deleted. The customer's link points at the first option,
    // and deleting that one because they picked the second would break their own link.
    for (const o of est.options) {
      if (o.id === pick.id) continue;
      await stripe("invoices/" + o.id, "POST", { metadata: { estimate_status: "not_chosen", estimate_chosen: pick.id } });
    }
    const done = await approveOne(pick.id);
    // Recorded last, so a failure above leaves the estimate open rather than half-approved.
    await stripe("invoices/" + pick.id, "POST", { metadata: { estimate_chosen: pick.id } });
    return { ...done, chosenId: pick.id, chosenLabel: pick.label };
  }

  return approveOne(invoiceId);
}

// Approve one specific invoice. Split out so the multi-option path can settle the choice and
// then reuse exactly the same collection logic.
async function approveOne(invoiceId) {
  const est = await readEstimate(invoiceId);
  if (!est) throw new Error("That estimate could not be found.");
  const now = Math.floor(Date.now() / 1000);
  const mark = { estimate_status: "approved", estimate_approved_at: String(now) };

  if (est.collect === "on_completion") {
    await stripe("invoices/" + invoiceId, "POST", { metadata: mark });
    await alertOwnerAboutEstimate("approved", est, { payNow: false });
    return { ...est, approved: true, payNow: false, payUrl: "", zap: await sendEstimateToZapier(est) };
  }

  if (est.collect === "deposit") {
    const deposit = est.totals.dueNowCents;
    // Invoice first, then the line attached to it by id - same reason as createEstimate.
    const dep = await stripe("invoices", "POST", {
      customer: est.customer.id, collection_method: "send_invoice", days_until_due: 7,
      auto_advance: false,
      metadata: { [ESTIMATE_FLAG]: "1", estimate_status: "approved", estimate_role: "deposit",
        estimate_parent: invoiceId, estimate_service: est.service },
    });
    await stripe("invoiceitems", "POST", {
      customer: est.customer.id, invoice: dep.id, currency: "usd", amount: deposit,
      description: "Deposit - " + (est.service || "service"),
    });
    const finalDep = await stripe("invoices/" + dep.id + "/finalize", "POST", { auto_advance: "false" });
    // Show the deposit on the final bill so the customer is never asked for it twice.
    await stripe("invoiceitems", "POST", {
      customer: est.customer.id, currency: "usd", amount: -deposit,
      description: "Less deposit paid", invoice: invoiceId,
    });
    await stripe("invoices/" + invoiceId, "POST", {
      metadata: { ...mark, estimate_deposit_invoice: dep.id },
    });
    await alertOwnerAboutEstimate("approved", est, { payNow: true, depositCents: deposit });
    return { ...est, approved: true, payNow: true, payUrl: finalDep.hosted_invoice_url || "",
      depositInvoice: dep.id, zap: await sendEstimateToZapier(est) };
  }

  const finalised = await stripe("invoices/" + invoiceId + "/finalize", "POST", { auto_advance: "false" });
  await stripe("invoices/" + invoiceId, "POST", { metadata: mark });
  await alertOwnerAboutEstimate("approved", est, { payNow: true, depositCents: est.totals && est.totals.dueNowCents });
  return { ...est, approved: true, payNow: true, payUrl: finalised.hosted_invoice_url || "",
    status: finalised.status, zap: await sendEstimateToZapier(est) };
}

export async function declineEstimate(invoiceId, reason) {
  const est = await readEstimate(invoiceId);
  if (!est) throw new Error("That estimate could not be found.");
  if (est.approvedAt) throw new Error("This estimate was already approved.");
  await stripe("invoices/" + invoiceId, "POST", {
    metadata: {
      estimate_status: "declined",
      estimate_declined_at: String(Math.floor(Date.now() / 1000)),
      estimate_decline_reason: String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300) || "None",
    },
  });
  await alertOwnerAboutEstimate("declined", est, {
    reason: String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300) || "None given",
  });
  return { ...est, declined: true };
}

// Remove an estimate - a test one, or one sent by mistake.
//
// Stripe only lets a DRAFT invoice be deleted; once finalised it can only be voided, because
// a finalised invoice is a real financial document. A PAID one is neither: money changed
// hands, so it stays and the owner is told to refund it in Stripe instead.
//
// Every option of a choice goes together, plus any deposit invoice raised from it, so nothing
// is left orphaned behind the row she just removed.
export async function deleteEstimate(invoiceId) {
  // The id is interpolated into a Stripe API path, so it is checked for shape first - the same
  // guard the rest of the dashboard already puts on a promo or customer reference.
  if (!/^in_[A-Za-z0-9]+$/.test(String(invoiceId || ""))) throw new Error("Invalid estimate reference.");
  const est = await readEstimate(invoiceId);
  if (!est) throw new Error("That estimate could not be found.");
  if (est.status === "paid") {
    throw new Error("That one has been paid, so it can't be removed. Refund it in Stripe if you need to undo it.");
  }

  const ids = est.options.length > 1 ? est.options.map((o) => o.id) : [invoiceId];
  let removed = 0, voided = 0;
  for (const id of ids) {
    const inv = await stripe("invoices/" + id);
    if (!inv || inv.deleted) continue;
    // A deposit invoice raised from this one is finalised, so it is voided, never deleted.
    const depId = (inv.metadata || {}).estimate_deposit_invoice;
    if (depId) {
      try { await stripe("invoices/" + depId + "/void", "POST"); voided++; } catch (e) { /* already gone */ }
    }
    if (inv.status === "draft") { await stripe("invoices/" + id, "DELETE"); removed++; }
    else if (inv.status === "open") { await stripe("invoices/" + id + "/void", "POST"); voided++; }
  }
  return { name: est.customer.name || est.customer.email, service: est.service, removed, voided };
}

// Every estimate, newest first, for the owner's list.
export async function listEstimates(limit = 100) {
  const out = [];
  let startingAfter = "";
  for (let page = 0; page < 5 && out.length < limit; page++) {
    const r = await stripe("invoices?limit=100" + (startingAfter ? "&starting_after=" + startingAfter : ""));
    const data = r.data || [];
    for (const inv of data) {
      const m = inv.metadata || {};
      if (m[ESTIMATE_FLAG] !== "1") continue;
      if (m.estimate_role === "deposit") continue;     // shown against its parent, not on its own
      // A choice of options is ONE estimate to her, so only the first stands for the group -
      // and the link she sends points at that one anyway.
      const optCount = Number(m.estimate_option_count || 1);
      if (optCount > 1 && Number(m.estimate_option_index || 1) !== 1) continue;
      // If they picked a different option, this row is still the estimate, and it was approved.
      const chosenElsewhere = m.estimate_chosen && m.estimate_chosen !== inv.id;
      out.push({
        id: inv.id,
        name: (inv.customer_name || "") || (inv.customer_email || ""),
        email: inv.customer_email || "",
        service: m.estimate_service || "",
        collect: m.estimate_collect || "full",
        totalCents: inv.total != null ? inv.total : inv.amount_due,
        state: chosenElsewhere ? "approved" : estimateState(m, inv.status, null),
        options: optCount,
        created: inv.created,
        expires: Number(m.estimate_expires || 0),
        hostedUrl: inv.hosted_invoice_url || "",
      });
    }
    if (!r.has_more || !data.length) break;
    startingAfter = data[data.length - 1].id;
  }
  return out.slice(0, limit);
}
