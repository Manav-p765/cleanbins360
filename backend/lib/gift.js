// Holiday gift packages — prepaid certificates, bought by one person for another.
//
// The whole design turns on one fact: at checkout we do not know who the customer is. The
// buyer knows the recipient's town and how many bins to pay for, and nothing else. So a gift
// purchase deliberately does NOT behave like a sign-up:
//
//   * No Workiz lead is raised, and no welcome email is sent, when the money arrives. Both
//     belong to the recipient, and the recipient is still a stranger at that point. Every
//     payment carries metadata kind=gift so the Workiz Zap — which fires on Stripe payments —
//     can filter these out while normal sign-ups keep working untouched.
//   * The certificate is the record. It is a Stripe PaymentIntent carrying gift_* metadata,
//     found later by its code. Stripe is the database here, as everywhere else in this app.
//   * Redemption happens by PHONE, by the client's choice. The recipient calls and reads out
//     the code; the office looks it up and types in their address. THAT is the moment the
//     Workiz lead is raised, because it is the first moment the real customer exists.
//
// Certificates never expire. California treats a prepaid certificate as the buyer's money,
// so "redeem by 31 March 2027" is encouragement printed on the email and nothing more — there
// is deliberately no expiry check anywhere in this file.
import { stripe } from "./stripe.js";
import { siteUrl } from "./site.js";
import { sendEmail, giftSoldEmail } from "./email.js";

// ---- The packages -------------------------------------------------------------------
// Prices live here rather than in the theme, unlike the subscription price list: these are
// seasonal, and a gift already sold must keep the price it was sold at. The amount actually
// charged is always computed here and never read from the browser.
export const INCLUDED_BINS = 2;
export const EXTRA_BIN_CENTS = 1500;          // per extra bin, PER CLEANING
export const REDEEM_BY = "March 31, 2027";
export const REDEEM_PHONE = "(818) 925-2467";

export const GIFT_PACKAGES = {
  single: {
    name: "The Stocking Stuffer", baseCents: 9900, cleanings: 1, binned: true,
    blurb: "One professional bin cleaning",
    tagline: "The gift they never knew they needed.",
  },
  double: {
    name: "Twice as Nice", baseCents: 15900, cleanings: 2, binned: true,
    blurb: "Two professional bin cleanings, six months apart",
    tagline: "Twice the clean. Twice the fresh.",
  },
  year: {
    name: "The Gift That Keeps Giving", baseCents: 22900, cleanings: 4, binned: true,
    blurb: "Four professional bin cleanings, one every three months",
    tagline: "One gift. A full year of fresh starts.",
  },
  driveway: {
    name: "Driveway Pressure Washing", baseCents: 20900, cleanings: 0, binned: false,
    blurb: "Driveway cleaning up to 800 sq. ft.",
    tagline: "",
  },
  dumpster: {
    name: "Dumpster Rental", baseCents: 39900, cleanings: 0, binned: false,
    blurb: "One-week rental including drop-off, pick-up and disposal. Up to 1 ton included",
    tagline: "",
  },
  // A real 50c purchase, so the office can walk the WHOLE flow once -- pay, receive the
  // certificate email, find it in the dashboard, redeem it -- without a refund to chase.
  // Hidden: it is only listed, and only sellable, when the request carries the test key, or a
  // stranger could buy a real cleaning for 50 cents. Delete it once the season is proven.
  test: {
    name: "TEST PURCHASE - not a real gift", baseCents: 50, cleanings: 1, binned: true,
    // Its own extra-bin rate, so changing the bin count while testing costs cents rather than
    // the real $15 a bin. Without this, testing 3 bins would charge $15.50.
    extraCents: 25,
    blurb: "End-to-end test. Charges 50 cents and behaves exactly like a real gift",
    tagline: "For staff testing only.", hidden: true,
  },
};

// Default is deliberately not a guessable word. Override with GIFT_TEST_KEY in Vercel to
// rotate it, or set it to an empty string to switch the test package off entirely.
export const TEST_KEY = process.env.GIFT_TEST_KEY === undefined ? "cb360-e2e-7Q4MX2" : process.env.GIFT_TEST_KEY;
export function testKeyOk(given) {
  return !!TEST_KEY && String(given || "") === TEST_KEY;
}

export const MAX_BINS = 10;

// What a gift costs, in cents. The extra-bin charge applies once per cleaning, which is why
// the year package costs more per extra bin than the single: four cleanings, four charges.
export function priceGift(pkgId, bins) {
  const pkg = GIFT_PACKAGES[pkgId];
  if (!pkg) throw new Error("Pick one of the gift packages.");
  if (!pkg.binned) return { cents: pkg.baseCents, bins: 0, extraBins: 0, extraCents: 0, pkg };
  const n = Math.floor(Number(bins));
  // Two bins is the floor, not one: every package is priced with two included, so a
  // one-bin gift would charge the two-bin price for less service.
  if (!Number.isFinite(n) || n < INCLUDED_BINS) throw new Error("Gifts start at " + INCLUDED_BINS + " bins.");
  if (n > MAX_BINS) throw new Error("That is more than " + MAX_BINS + " bins — please call us and we'll sort it out.");
  const extraBins = Math.max(0, n - INCLUDED_BINS);
  const perBin = pkg.extraCents == null ? EXTRA_BIN_CENTS : pkg.extraCents;
  const extraCents = extraBins * perBin * pkg.cleanings;
  return { cents: pkg.baseCents + extraCents, bins: n, extraBins, extraCents, pkg };
}

// How the package reads on the certificate: "Four professional bin cleanings, one every three
// months, for 3 bins". The client asked for the bin count to be visible, so the recipient is
// never surprised on the phone.
export function packageLine(pkgId, bins) {
  const pkg = GIFT_PACKAGES[pkgId];
  if (!pkg) return "";
  if (!pkg.binned) return pkg.blurb;
  return pkg.blurb + ", for " + bins + " bin" + (Number(bins) === 1 ? "" : "s");
}

// ---- A gift can hold more than one package ------------------------------------------
// One certificate covering everything, not one per package: the whole point of buying two
// is that they are for the SAME person, so a single number and a single phone call is what
// that person actually wants.
//
// Items live in metadata as a compact JSON array, [{"p":"year","b":3},...]. Stripe allows
// 500 characters per value, which is roughly twenty items -- far past MAX_ITEMS.
export const MAX_ITEMS = 5;

export function priceCart(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new Error("Choose at least one gift package.");
  if (list.length > MAX_ITEMS) throw new Error("That is more than " + MAX_ITEMS + " packages — please call us and we'll sort it out.");
  const priced = list.map((it) => {
    const p = priceGift(String(it.pkgId || it.p || ""), it.bins == null ? it.b : it.bins);
    return { pkgId: String(it.pkgId || it.p), bins: p.bins, cents: p.cents, pkg: p.pkg };
  });
  return { items: priced, cents: priced.reduce((a, x) => a + x.cents, 0) };
}

// Read the items back off a certificate. Falls back to the single-package fields so a
// certificate issued before carts existed still reads correctly.
export function itemsOf(meta) {
  const m = meta || {};
  if (m.gift_items) {
    try {
      const raw = JSON.parse(m.gift_items);
      if (Array.isArray(raw) && raw.length) {
        return raw.map((x) => ({ pkgId: x.p, bins: Number(x.b) || 0 }));
      }
    } catch (e) { /* fall through to the single-package shape */ }
  }
  if (m.gift_package) return [{ pkgId: m.gift_package, bins: Number(m.gift_bins) || 0 }];
  return [];
}

export function cartSummary(items) {
  return items.map((it) => (GIFT_PACKAGES[it.pkgId] || {}).name || it.pkgId).join(" + ");
}

// ---- Certificate codes --------------------------------------------------------------
// Read aloud down a phone line, so the alphabet leaves out every character that sounds or
// looks like another: no O/0, I/1/L, S/5, B/8, Z/2.
const CODE_ALPHABET = "ACDEFGHJKMNPQRTUVWXY34679";

function randomCode() {
  let out = "";
  for (let i = 0; i < 6; i++) {
    if (i === 3) out += "-";
    out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return "CB-" + out;
}

// Stripe's search index is eventually consistent, so this narrows collisions rather than
// ruling them out. With 25^6 codes a clash is already vanishingly unlikely; the redeem path
// is the real guard, because it refuses a code that is already marked redeemed.
export async function mintCode() {
  for (let i = 0; i < 5; i++) {
    const code = randomCode();
    const hit = await findGiftByCode(code).catch(() => null);
    if (!hit) return code;
  }
  return randomCode() + "-" + Date.now().toString(36).slice(-3).toUpperCase();
}

// ---- Finding a certificate ----------------------------------------------------------
export function normaliseCode(input) {
  const raw = String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!raw) return "";
  const body = raw.startsWith("CB") ? raw.slice(2) : raw;
  if (body.length < 6) return "";
  return "CB-" + body.slice(0, 3) + "-" + body.slice(3, 6);
}

// Search first, because it reaches the whole history. Then fall back to a plain list of the
// most recent payments, because Stripe's search index lags by roughly ten seconds to a minute
// and a list is immediately consistent. Measured: a brand-new PaymentIntent took ~11s to
// become searchable but showed in a list straight away. Without the fallback, redeeming a
// certificate minutes after it was bought — exactly what the office will do when testing —
// would wrongly answer "no such certificate".
// What a certificate's status REALLY is.
//
// gift_status is written by the thank-you page, so a buyer who paid and then closed the tab
// before it loaded leaves a certificate that says "unpaid" while Stripe says the money is in.
// That is a real sale sitting in the list looking like an abandoned checkout -- it would not
// be redeemable and nobody would know it had happened. Stripe is the truth here, so a payment
// that succeeded counts as paid whatever our own metadata managed to record.
export function giftStatus(pi) {
  const m = (pi && pi.metadata) || {};
  const recorded = m.gift_status || "unpaid";
  if (recorded !== "unpaid") return recorded;              // redeemed and void always stand
  if (pi && pi.status === "succeeded" && (pi.amount_received || 0) > 0) return "paid";
  return "unpaid";
}

export async function findGiftByCode(code) {
  const c = normaliseCode(code);
  if (!c) return null;
  try {
    const q = encodeURIComponent("metadata['gift_code']:'" + c.replace(/'/g, "") + "'");
    const r = await stripe("payment_intents/search?query=" + q + "&limit=1");
    if ((r.data || []).length) return r.data[0];
  } catch (e) { /* fall through to the list */ }
  const list = await stripe("payment_intents?limit=100");
  return (list.data || []).find((p) => (p.metadata || {}).gift_code === c) || null;
}

// ---- Buying -------------------------------------------------------------------------
// Stripe Checkout rather than our own card form: a gift is a single payment from someone who
// is not a customer and will never log in, so there is nothing to be gained from collecting
// their card ourselves, and Checkout brings wallets and its own receipt for free.
export async function createGiftCheckout({ items, buyerName, buyerEmail, area, note, successBase }) {
  const cart = priceCart(items);
  const code = await mintCode();
  const summary = cartSummary(cart.items);
  const maxBins = cart.items.reduce((a, x) => Math.max(a, x.bins || 0), 0);

  // kind=gift is the flag the Workiz Zap filters on. It goes on the PaymentIntent because
  // that is the object Zapier sees; the session copy is only for our own lookups.
  const meta = {
    kind: "gift",
    gift_code: code,
    gift_items: JSON.stringify(cart.items.map((x) => ({ p: x.pkgId, b: x.bins }))),
    gift_package: cart.items[0].pkgId,
    gift_package_name: summary.slice(0, 400),
    gift_bins: String(maxBins),
    gift_area: String(area || "").slice(0, 100),
    gift_status: "unpaid",
    gift_buyer_name: String(buyerName || "").slice(0, 200),
    gift_buyer_email: String(buyerEmail || "").slice(0, 200),
    gift_note: String(note || "").slice(0, 300),
  };

  const line_items = {};
  cart.items.forEach((x, i) => {
    line_items[i] = {
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: x.cents,
        product_data: { name: x.pkg.name, description: packageLine(x.pkgId, x.bins) },
      },
    };
  });

  const session = await stripe("checkout/sessions", "POST", {
    mode: "payment",
    customer_email: buyerEmail,
    success_url: successBase + "/api/gift?action=done&session={CHECKOUT_SESSION_ID}",
    cancel_url: siteUrl("/pages/gift-shop?cancelled=1"),
    line_items,
    payment_intent_data: { description: "Gift - " + summary.slice(0, 180), metadata: meta },
    metadata: meta,
  });

  return { url: session.url, code, cents: cart.cents, session: session.id };
}

// ---- Buying with a card we already hold ----------------------------------------------
// The office path, for an existing customer who rings up, asks for a gift package and says
// to use the card on file. There is no Checkout session here: the money is taken off-session
// with a PaymentIntent, and the certificate is minted and emailed in the same step.
//
// Everything else is IDENTICAL to a gift bought on the website -- the same kind=gift flag so
// the Workiz Zap still skips it, the same code alphabet, the same certificate email, the same
// phone redemption. Only gift_sold_by records that it came from the dashboard.
export async function chargeGiftOnFile({ items, customer, paymentMethod, buyerName, buyerEmail, area, note, expectCents }) {
  const cart = priceCart(items);

  // The amount is ALWAYS recomputed here and never read from the browser. This check is not
  // about trusting the browser, it is about a stale tab: if the package prices were edited
  // since that page loaded, the office must not charge a figure they never saw.
  if (expectCents !== undefined && expectCents !== null && String(expectCents) !== "") {
    const want = Number(expectCents);
    if (!Number.isFinite(want) || want !== cart.cents) {
      throw new Error("That page is out of date \u2014 these packages come to $" + (cart.cents / 100).toFixed(2)
        + ", not $" + (Number.isFinite(want) ? (want / 100).toFixed(2) : "the amount shown")
        + ". Nothing was charged. Reload the page and try again.");
    }
  }

  if (!customer || !customer.id) throw new Error("Enter the email of the customer whose card should be charged.");
  if (!paymentMethod) throw new Error("That customer has no saved card we can charge \u2014 add one in Stripe first, or send them the gift shop link instead.");

  const to = String(buyerEmail || "").trim() || String(customer.email || "").trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new Error("Enter a valid email address to send the certificate to.");

  const code = await mintCode();
  const summary = cartSummary(cart.items);
  const maxBins = cart.items.reduce((a, x) => Math.max(a, x.bins || 0), 0);

  const meta = {
    kind: "gift",
    gift_code: code,
    gift_items: JSON.stringify(cart.items.map((x) => ({ p: x.pkgId, b: x.bins }))),
    gift_package: cart.items[0].pkgId,
    gift_package_name: summary.slice(0, 400),
    gift_bins: String(maxBins),
    gift_area: String(area || "").slice(0, 100),
    gift_status: "unpaid",
    gift_buyer_name: (String(buyerName || "").trim() || String(customer.name || "")).slice(0, 200),
    gift_buyer_email: to.slice(0, 200),
    gift_note: String(note || "").slice(0, 300),
    gift_sold_by: "office",
  };

  const markVoid = async (piId) => {
    // Stripe creates the PaymentIntent before the card refuses it, and it carries our gift
    // metadata -- so without this a declined attempt would sit in the list looking like a
    // live unpaid certificate. Cosmetic only, so it must never hide the real error.
    if (!piId) return;
    try {
      await stripe("payment_intents/" + piId, "POST", {
        metadata: { gift_status: "void", gift_voided_at: String(Math.floor(Date.now() / 1000)) },
      });
    } catch (x) { /* the decline message below is what matters */ }
  };

  let pi;
  try {
    pi = await stripe("payment_intents", "POST", {
      amount: cart.cents, currency: "usd", customer: customer.id, payment_method: paymentMethod,
      confirm: true, off_session: true,
      description: "Gift - " + summary.slice(0, 180),
      metadata: meta,
    });
  } catch (e) {
    const err = e.stripe || {};
    await markVoid(err.payment_intent && err.payment_intent.id);
    if (err.code === "authentication_required") {
      throw new Error("Their bank wants this one approved in person, so the card on file can't be used for it. "
        + "Send them the gift shop link instead. Nothing was charged.");
    }
    throw new Error("The card on file was declined" + (err.message ? " \u2014 " + err.message : ".") + " Nothing was charged.");
  }

  if (pi.status !== "succeeded") {
    await markVoid(pi.id);
    throw new Error("The charge didn't complete (Stripe says: " + pi.status + "). Nothing was charged.");
  }

  // Money has moved. From here nothing may throw the certificate away, so the email is
  // allowed to fail: the row then shows "certificate email not sent" with a Resend button,
  // exactly like a website buyer who closed the tab before the thank-you page.
  let sent = null;
  try {
    sent = await sendEmail({
      to, subject: "You've Been Gifted the Joy of Clean!",
      html: giftCertificateEmail({
        code, packageName: summary,
        lines: cart.items.map((x) => ({ name: x.pkg.name, detail: packageLine(x.pkgId, x.bins) })),
      }),
    });
  } catch (e) { sent = null; }

  try {
    await stripe("payment_intents/" + pi.id, "POST", {
      metadata: { gift_status: "paid", gift_email_sent: sent && sent.ok ? "1" : "0",
        gift_paid_at: String(Math.floor(Date.now() / 1000)) },
    });
  } catch (e) {
    throw new Error("$" + (cart.cents / 100).toFixed(2) + " WAS charged and certificate " + code
      + " exists, but Stripe wouldn't record it as paid. Do not charge again \u2014 reload this page"
      + " and check that certificate before telling the customer.");
  }

  return { code, cents: cart.cents, emailed: !!(sent && sent.ok), to, summary,
    customer: customer.name || customer.email || "", pi: pi.id };
}

// ---- Telling the owner a gift sold ---------------------------------------------------
// She is nowhere in a website gift purchase: the buyer pays Stripe, the recipient gets the
// certificate, and the Workiz job only appears when they ring in weeks later. So without this
// a sale is silent until she next opens the dashboard.
//
// Never fatal and never allowed to change the outcome -- the buyer has paid and holds their
// certificate by the time this runs, and a mail problem concerns only us. Gifts she buys
// herself through the dashboard deliberately do NOT alert: she is the one pressing the button.
const OWNER_ALERTS = (process.env.OWNER_ALERT_EMAIL || "").split(",").map((x) => x.trim()).filter(Boolean);
const GIFT_ADMIN_URL = (process.env.BACKEND_ORIGIN || "https://cleanbins360-backend.vercel.app").replace(/\/+$/, "") + "/api/admin?gifts=1";

export async function alertOwnerGiftSold(pi, emailed) {
  if (!OWNER_ALERTS.length) return { skipped: "no owner address configured" };
  const m = pi.metadata || {};
  const html = giftSoldEmail({
    code: m.gift_code || "",
    total: ((pi.amount_received || pi.amount || 0) / 100).toFixed(2),
    buyerName: m.gift_buyer_name || "",
    buyerEmail: m.gift_buyer_email || "",
    area: m.gift_area || "",
    note: m.gift_note || "",
    emailed,
    lines: itemsOf(m).map((it) => ({
      name: (GIFT_PACKAGES[it.pkgId] || {}).name || it.pkgId,
      detail: packageLine(it.pkgId, it.bins),
    })),
    adminUrl: GIFT_ADMIN_URL,
  });
  const subject = "Gift certificate sold - " + (m.gift_package_name || "gift package")
    + " ($" + ((pi.amount_received || pi.amount || 0) / 100).toFixed(2) + ")";
  let sent = 0;
  for (const to of OWNER_ALERTS) {
    try { await sendEmail({ to, subject, html }); sent++; } catch (e) { /* one bad address must not stop the rest */ }
  }
  return { sent };
}

// ---- After payment ------------------------------------------------------------------
// Driven by the success URL rather than a webhook, so nothing has to be configured in Stripe
// for this to work on day one. Idempotent on gift_email_sent, because a buyer who refreshes
// the thank-you page must not get a second certificate. If a buyer closes the tab before
// landing here the payment still stands and the certificate still exists — it shows up in the
// admin list as paid with no email sent, and can be sent from there.
export async function completeGiftSession(sessionId) {
  if (!/^cs_[A-Za-z0-9_]+$/.test(String(sessionId || ""))) throw new Error("Invalid session reference.");
  const session = await stripe("checkout/sessions/" + sessionId);
  if (!session || session.payment_status !== "paid") return { paid: false };

  const piId = typeof session.payment_intent === "object" ? session.payment_intent.id : session.payment_intent;
  if (!piId) return { paid: false };
  const pi = await stripe("payment_intents/" + piId);
  const m = pi.metadata || {};

  const already = m.gift_email_sent === "1";
  if (!already) {
    const html = giftCertificateEmail({
      code: m.gift_code, packageName: m.gift_package_name,
      lines: itemsOf(m).map((it) => ({
        name: (GIFT_PACKAGES[it.pkgId] || {}).name || it.pkgId,
        detail: packageLine(it.pkgId, it.bins),
      })),
    });
    const sent = await sendEmail({
      to: m.gift_buyer_email, subject: "You've Been Gifted the Joy of Clean!", html,
    });
    await stripe("payment_intents/" + piId, "POST", {
      metadata: { gift_status: "paid", gift_email_sent: sent && sent.ok ? "1" : "0",
        gift_paid_at: String(Math.floor(Date.now() / 1000)) },
    });
    // After the write, so a mail failure here cannot cost the buyer their certificate.
    try { await alertOwnerGiftSold(pi, !!(sent && sent.ok)); } catch (e) { /* never fatal */ }
    return { paid: true, emailed: !!(sent && sent.ok), code: m.gift_code, meta: m };
  }
  return { paid: true, emailed: true, code: m.gift_code, meta: m };
}

// Send (or re-send) the certificate for a gift already paid for. Used from the admin list
// when a buyer closed the tab, or asks for it again.
export async function resendCertificate(code) {
  const pi = await findGiftByCode(code);
  if (!pi) throw new Error("No gift certificate with that number.");
  const m = pi.metadata || {};
  if (giftStatus(pi) === "unpaid") throw new Error("That certificate has not been paid for, so there is nothing to send.");
  const sent = await sendEmail({
    to: m.gift_buyer_email, subject: "You've Been Gifted the Joy of Clean!",
    html: giftCertificateEmail({ code: m.gift_code, packageName: m.gift_package_name,
      lines: itemsOf(m).map((it) => ({
        name: (GIFT_PACKAGES[it.pkgId] || {}).name || it.pkgId,
        detail: packageLine(it.pkgId, it.bins),
      })) }),
  });
  if (!(sent && sent.ok)) throw new Error("Resend wouldn't take it — nothing was sent.");
  await stripe("payment_intents/" + pi.id, "POST", { metadata: { gift_email_sent: "1" } });
  return { to: m.gift_buyer_email, code: m.gift_code };
}

// ---- Redeeming ----------------------------------------------------------------------
// The office does this on the phone. Everything the recipient says is captured here, and only
// here does anything reach Workiz. One code, one redemption — the same rule the Conejo Deals
// tool enforces, for the same reason: the certificate is the proof it was paid for.
export async function redeemGift({ code, name, email, phone, address, city, state, zip, trashDay, bins, notes }) {
  const pi = await findGiftByCode(code);
  if (!pi) throw new Error("No gift certificate with that number. Check the digits and try again.");
  const m = pi.metadata || {};
  if (giftStatus(pi) === "unpaid") throw new Error("That certificate was never paid for, so it can't be redeemed.");
  if (m.gift_status === "redeemed") {
    throw new Error("Certificate " + m.gift_code + " was already redeemed"
      + (m.gift_recipient_name ? " by " + m.gift_recipient_name : "")
      + (m.gift_redeemed_at ? " on " + new Date(Number(m.gift_redeemed_at) * 1000)
          .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" }) : "")
      + ". Nothing was changed.");
  }
  if (!String(name || "").trim()) throw new Error("Enter the recipient's name.");
  if (!String(address || "").trim()) throw new Error("Enter the recipient's service address.");

  const redeemedAt = Math.floor(Date.now() / 1000);
  await stripe("payment_intents/" + pi.id, "POST", {
    metadata: {
      gift_status: "redeemed",
      gift_redeemed_at: String(redeemedAt),
      gift_recipient_name: String(name).trim().slice(0, 200),
      gift_recipient_email: String(email || "").trim().slice(0, 200),
      gift_recipient_phone: String(phone || "").trim().slice(0, 50),
      gift_recipient_address: String(address).trim().slice(0, 300),
      gift_recipient_zip: String(zip || "").trim().slice(0, 20),
      gift_trash_day: String(trashDay || "").trim().slice(0, 20),
      gift_notes: String(notes || "").trim().slice(0, 300),
    },
  });

  const zap = await sendGiftToZapier({
    m, name, email, phone, address, city, state, zip, trashDay,
    bins: bins || m.gift_bins, notes,
  });
  return { code: m.gift_code, packageName: m.gift_package_name, name: String(name).trim(), zap };
}

// Hand the redeemed gift to Zapier so it can raise the Workiz lead — the same shape the
// Conejo Deals hook sends, so one Zap can serve both if the client prefers. Never fatal: by
// this point the certificate is already marked redeemed and the customer is on the phone, so
// a webhook problem must not throw the redemption away.
export async function sendGiftToZapier(o) {
  // ONLY the gift hook. This used to fall back to ZAPIER_DEAL_HOOK_URL, which is set in
  // production -- so every redemption would have been posted to the Conejo Deals Zap and
  // filed in Workiz as a Conejo Deals customer. Silently sending gift data to the wrong Zap
  // is worse than sending it nowhere: unset, the dashboard tells the office to add the job by
  // hand, which is true and visible.
  const hook = String(process.env.ZAPIER_GIFT_HOOK_URL || "").trim();
  if (!/^https:\/\/hooks\.zapier\.com\//.test(hook)) return { skipped: "no hook configured" };
  const m = o.m || {};
  const bits = String(o.name || "").trim().split(/\s+/);
  try {
    const r = await fetch(hook, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "Gift Certificate",
        first_name: bits[0] || "", last_name: bits.slice(1).join(" "), name: String(o.name || "").trim(),
        email: o.email || "", phone: o.phone || "",
        service_address: o.address || "", service_street: o.address || "",
        service_city: o.city || "", service_state: o.state || "CA", service_zip: o.zip || "",
        bins: String(o.bins || ""), trash_day: o.trashDay || "", instructions: o.notes || "",
        certificate: m.gift_code || "", gift_package: m.gift_package_name || "",
        cleanings: m.gift_cleanings || "", prepaid: "yes",
        buyer_name: m.gift_buyer_name || "", buyer_email: m.gift_buyer_email || "",
      }),
    });
    return r.ok ? { ok: true } : { ok: false, status: r.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---- Removing a certificate ----------------------------------------------------------
// For test purchases and mistakes. A PaymentIntent cannot be deleted -- money moved -- so a
// paid one is REFUNDED and then marked void. The row stays in the list, greyed, because a
// refund is a real financial event and hiding it would make the books harder to read, not
// easier. A redeemed certificate is refused: the work has been scheduled, so this is a
// conversation, not a button.
export async function voidGift(code) {
  const pi = await findGiftByCode(code);
  if (!pi) throw new Error("No gift certificate with that number.");
  const m = pi.metadata || {};
  if (m.gift_status === "void") throw new Error("Certificate " + m.gift_code + " has already been removed.");
  if (m.gift_status === "redeemed") {
    throw new Error("Certificate " + m.gift_code + " has already been redeemed"
      + (m.gift_recipient_name ? " by " + m.gift_recipient_name : "")
      + ", so their service is booked. Refund it in Stripe yourself if that is really what you want.");
  }

  let refunded = 0;
  if (pi.status === "succeeded" && (pi.amount_received || 0) > 0) {
    const already = await stripe("refunds?payment_intent=" + pi.id + "&limit=10").catch(() => ({ data: [] }));
    const done = (already.data || []).reduce((a, r) => a + (r.amount || 0), 0);
    const left = (pi.amount_received || 0) - done;
    if (left > 0) {
      const r = await stripe("refunds", "POST", { payment_intent: pi.id, amount: left, metadata: { reason: "gift_removed" } });
      refunded = r.amount || 0;
    }
  }

  await stripe("payment_intents/" + pi.id, "POST", {
    metadata: { gift_status: "void", gift_voided_at: String(Math.floor(Date.now() / 1000)) },
  });
  return { code: m.gift_code, refunded, buyer: m.gift_buyer_name || m.gift_buyer_email || "" };
}

// ---- Listing ------------------------------------------------------------------------
// Same two-source approach as findGiftByCode, for the same reason: a gift bought in the last
// minute is not in the search index yet, and the office looking at an empty row they just
// created would reasonably assume something had broken. Merged by id so nothing doubles up.
export async function listGifts(limit = 100) {
  const byId = new Map();
  try {
    const q = encodeURIComponent("metadata['kind']:'gift'");
    const r = await stripe("payment_intents/search?query=" + q + "&limit=" + Math.min(limit, 100));
    for (const pi of r.data || []) byId.set(pi.id, pi);
  } catch (e) { /* the list below still gives recent ones */ }
  try {
    const l = await stripe("payment_intents?limit=100");
    for (const pi of l.data || []) if ((pi.metadata || {}).kind === "gift") byId.set(pi.id, pi);
  } catch (e) { /* search results stand on their own */ }

  return [...byId.values()].map((pi) => {
    const m = pi.metadata || {};
    return {
      id: pi.id, code: m.gift_code || "", status: giftStatus(pi),
      packageId: m.gift_package || "", packageName: m.gift_package_name || "",
      items: itemsOf(m),
      bins: m.gift_bins || "", area: m.gift_area || "",
      buyerName: m.gift_buyer_name || "", buyerEmail: m.gift_buyer_email || "",
      emailSent: m.gift_email_sent === "1",
      amount: pi.amount || 0, created: pi.created || 0,
      paidAt: Number(m.gift_paid_at || 0), redeemedAt: Number(m.gift_redeemed_at || 0),
      voidedAt: Number(m.gift_voided_at || 0),
      recipientName: m.gift_recipient_name || "", recipientAddress: m.gift_recipient_address || "",
      recipientPhone: m.gift_recipient_phone || "", recipientEmail: m.gift_recipient_email || "",
      trashDay: m.gift_trash_day || "", note: m.gift_note || "",
    };
  }).sort((a, b) => b.created - a.created);
}

// ---- The certificate email ----------------------------------------------------------
// Written entirely to the RECIPIENT, with no price anywhere, because the buyer forwards this
// exact email on as the gift. The buyer gets their own receipt from Stripe, so nothing is
// lost by leaving money out of it. Wording signed off by the client; no emoji, by house rule.
export function giftCertificateEmail(o) {
  const blue = "#133cd1";
  // Name on its own line with the detail under it, because a two-column layout squeezes
  // "Four professional bin cleanings, one every three months, for 3 bins" into a sliver.
  const row = (name, detail) =>
    '<tr><td style="padding:9px 0;border-bottom:1px solid #eef3fa">' +
      '<strong style="display:block">' + name + '</strong>' +
      '<span style="color:#555;font-size:14px">' + detail + '</span>' +
    '</td></tr>';

  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:26px 24px;border-radius:14px 14px 0 0">' +
    '<h1 style="margin:0;font-size:22px;letter-spacing:.3px">YOU&rsquo;VE BEEN GIFTED THE JOY OF CLEAN!</h1>' +
  '</div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p style="margin:0 0 12px">Someone special has gifted you a little less mess and a lot more fresh with Clean Bins 360!</p>' +
    '<p style="margin:0 0 20px">We&rsquo;re excited to help you enjoy a cleaner home, starting at the curb.</p>' +

    '<h2 style="font-size:15px;letter-spacing:.06em;text-transform:uppercase;color:' + blue + ';margin:0 0 6px">Your gift certificate</h2>' +
    '<table style="width:100%;border-collapse:collapse;margin:0 0 10px">' +
      (o.lines || []).map(function (l) { return row(l.name, l.detail); }).join("") +
    '</table>' +
    '<div style="background:#f0f7ff;border:1px solid #d6e6ff;border-radius:12px;padding:16px 18px;margin:0 0 22px;text-align:center">' +
      '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#555;margin-bottom:4px">Gift Certificate Number</div>' +
      '<div style="font-size:26px;font-weight:700;letter-spacing:2px;color:' + blue + '">' + (o.code || "") + '</div>' +
    '</div>' +

    '<h2 style="font-size:15px;letter-spacing:.06em;text-transform:uppercase;color:' + blue + ';margin:0 0 6px">How to redeem your gift</h2>' +
    '<p style="margin:0 0 8px">Getting started is easy!</p>' +
    '<ol style="margin:0 0 18px;padding-left:20px;color:#333">' +
      '<li style="margin-bottom:6px">Call Clean Bins 360 at <strong><a href="tel:+18189252467" style="color:' + blue + ';text-decoration:none">' + REDEEM_PHONE + '</a></strong>.</li>' +
      '<li style="margin-bottom:6px">Provide your gift certificate number and service address.</li>' +
      '<li>We&rsquo;ll coordinate your service schedule and take care of the rest!</li>' +
    '</ol>' +

    '<p style="margin:0 0 18px;color:#333">Your gift package has been paid for in full. Please redeem your gift certificate by ' + REDEEM_BY + '.</p>' +
    '<p style="margin:0 0 4px">We look forward to bringing the joy of clean to your home!</p>' +
    '<p style="margin:0;font-weight:600">The Clean Bins 360 Team</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:22px">Clean Bins 360 &middot; Conejo Valley, CA &middot; cleanbins360.com</p>' +
  '</div>' +
'</div>';
}
