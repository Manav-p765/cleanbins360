// Holiday gift shop — the public endpoints. One function with several actions, because
// backend/api sits at Vercel's twelve-function limit (see the same note in dashboard.js).
//
//   GET  /api/gift?action=packages           what the shop page renders itself from
//   POST /api/gift?action=checkout           -> { url } to send the buyer to Stripe Checkout
//   GET  /api/gift?action=done&session=cs_   Stripe sends the buyer back here after paying
//
// Redemption is NOT here. The client's decision is that recipients phone in, so redeeming
// lives behind the password on the admin dashboard. See lib/gift.js for why that shapes
// everything else.
import { cors } from "../lib/stripe.js";
import { backendUrl, siteUrl } from "../lib/site.js";
import { rateLimit, clientIp } from "../lib/ratelimit.js";
import { parseZipCityRules, areaDecision } from "../lib/geo.js";
import { GIFT_PACKAGES, INCLUDED_BINS, EXTRA_BIN_CENTS, MAX_BINS, REDEEM_BY, REDEEM_PHONE,
  priceGift, priceCart, createGiftCheckout, completeGiftSession, testKeyOk, MAX_ITEMS } from "../lib/gift.js";

// The same service area as a normal sign-up, by the client's instruction. Read from the same
// SERVICE_ZIPS override so the two can never drift apart; the labels are only for the dropdown
// and a ZIP added via the env var still works, it just shows as the bare number.
const DEFAULT_ZIPS = "91301,91302,91320,91360,91361,91362,91377,93012,93021,93065";
const ZIP_LABELS = {
  "91301": "Agoura Hills", "91302": "Calabasas / Hidden Hills", "91320": "Newbury Park",
  "91360": "Thousand Oaks", "91361": "Westlake Village", "91362": "Westlake Village / Thousand Oaks",
  "91377": "Oak Park", "93012": "Santa Rosa Valley", "93021": "Moorpark", "93065": "Simi Valley (west)",
};
const serviceZips = () => String(process.env.SERVICE_ZIPS || DEFAULT_ZIPS).split(",").map((z) => z.trim()).filter(Boolean);
const zipRules = () => parseZipCityRules(process.env.SERVICE_ZIP_CITIES || "93012:Santa Rosa Valley");

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  const url = req.url || "";
  const action = (url.match(/[?&]action=([^&#]+)/) || [])[1] || "";

  // ---- What the shop page renders itself from ---------------------------------------
  // The page never decides a price. It shows what this returns and the server prices the
  // order again at checkout, so an edited page can only ever misinform the buyer, not
  // undercharge them.
  if (action === "packages") {
    const showTest = testKeyOk(decodeURIComponent((url.match(/[?&]test=([^&#]+)/) || [])[1] || ""));
    const packages = Object.entries(GIFT_PACKAGES)
      .filter(([, p]) => !p.hidden || showTest)
      .map(([id, p]) => ({
      id, name: p.name, blurb: p.blurb, tagline: p.tagline,
      cleanings: p.cleanings, binned: p.binned,
      basePrice: p.baseCents / 100,
    }));
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.end(JSON.stringify({
      packages, includedBins: INCLUDED_BINS, extraBinPrice: EXTRA_BIN_CENTS / 100,
      maxBins: MAX_BINS, redeemBy: REDEEM_BY, redeemPhone: REDEEM_PHONE,
      areas: serviceZips().map((z) => ({ zip: z, label: (ZIP_LABELS[z] ? ZIP_LABELS[z] + " " : "") + z })),
    }));
  }

  // ---- Start a purchase --------------------------------------------------------------
  if (action === "checkout") {
    if (req.method !== "POST") { res.statusCode = 405; return res.end(JSON.stringify({ error: "Method not allowed" })); }
    res.setHeader("Content-Type", "application/json");
    try {
      const rl = await rateLimit("gift:" + clientIp(req), 10, 900);
      if (!rl.allowed) { res.statusCode = 429; return res.end(JSON.stringify({ error: "Too many attempts. Please wait a few minutes and try again." })); }

      const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
      const buyerEmail = String(b.buyer_email || "").trim();
      const buyerName = String(b.buyer_name || "").trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(buyerEmail)) throw new Error("Enter a valid email address — this is where the gift certificate is sent.");
      if (!buyerName) throw new Error("Enter your name.");

      // Accepts a cart. A single `package` is still honoured so an older cached copy of the
      // page keeps working rather than erroring in a stranger's browser.
      const raw = Array.isArray(b.items) && b.items.length
        ? b.items
        : [{ pkgId: String(b.package || ""), bins: b.bins }];
      if (raw.length > MAX_ITEMS) throw new Error("That is more than " + MAX_ITEMS + " packages — please call us and we'll sort it out.");

      // A hidden package is only sellable with the test key. Without this a stranger who
      // learned the id could buy a real cleaning for 50 cents.
      for (const it of raw) {
        const id = String(it.pkgId || it.package || "");
        if ((GIFT_PACKAGES[id] || {}).hidden && !testKeyOk(b.test_key)) {
          throw new Error("Pick one of the gift packages.");
        }
      }

      // Priced server-side from package ids and bin counts alone. Nothing the browser sends
      // about money is read.
      const cart = priceCart(raw.map((it) => ({ pkgId: String(it.pkgId || it.package || ""), bins: it.bins })));

      // The recipient must be inside the service area. The dropdown is the buyer telling us
      // where the gift is going; this is the gate that makes the answer count. Only asked
      // when something in the cart involves bins -- a dumpster is quoted on the day.
      let area = "";
      if (cart.items.some((x) => x.pkg.binned)) {
        const zip = String(b.area_zip || "").trim();
        if (!zip) throw new Error("Choose the area the gift recipient lives in.");
        const decision = areaDecision({ zip, city: ZIP_LABELS[zip] || "", zips: serviceZips(), rules: zipRules() });
        if (!decision.ok) {
          throw new Error("We don't serve that area yet, so this gift couldn't be redeemed. Please call " + REDEEM_PHONE + " and we'll see what we can do.");
        }
        area = (ZIP_LABELS[zip] ? ZIP_LABELS[zip] + " " : "") + zip;
      }

      const out = await createGiftCheckout({
        items: cart.items, buyerName, buyerEmail, area,
        note: String(b.note || ""), successBase: backendUrl(req),
      });
      res.statusCode = 200;
      return res.end(JSON.stringify({ url: out.url }));
    } catch (e) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: e.message || "Something went wrong — nothing was charged." }));
    }
  }

  // ---- Back from Stripe --------------------------------------------------------------
  // Sending the certificate hangs off this page load rather than a webhook, so the feature
  // needs no Stripe configuration to work. completeGiftSession is idempotent, so a refresh
  // never sends a second certificate.
  if (action === "done") {
    const sessionId = decodeURIComponent((url.match(/[?&]session=([^&#]+)/) || [])[1] || "");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    let out = null, failed = "";
    try { out = await completeGiftSession(sessionId); }
    catch (e) { failed = e.message || "We couldn't confirm that payment."; }

    if (failed || !out || !out.paid) {
      res.statusCode = 200;
      return res.end(notice("We couldn't confirm that payment",
        (failed || "If you were charged, nothing is lost — call " + REDEEM_PHONE + " and we'll sort the certificate out straight away.")));
    }
    res.statusCode = 200;
    return res.end(thanks(out));
  }

  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json");
  return res.end(JSON.stringify({ error: "Unknown action" }));
}

// ---- The confirmation page ------------------------------------------------------------
// The one thing the certificate email deliberately does NOT say is "forward this" — it is
// written to the recipient so it can be passed on untouched. So this page is where the buyer
// is told what to do with it.
const SHELL = `body{font-family:Poppins,Arial,Helvetica,sans-serif;background:#f4f7fc;color:#1a1a1a;margin:0;padding:40px 20px}
.card{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e3ecf7;border-radius:16px;padding:32px;box-shadow:0 2px 14px rgba(19,60,209,.06)}
h1{color:#133cd1;font-size:23px;margin:0 0 14px;line-height:1.3}
p{line-height:1.6;margin:0 0 14px}
.code{background:#f0f7ff;border:1px solid #d6e6ff;border-radius:12px;padding:16px;text-align:center;margin:18px 0}
.code b{display:block;font-size:25px;letter-spacing:2px;color:#133cd1}
.small{font-size:13px;color:#667}
a.btn{display:inline-block;background:#133cd1;color:#fff;text-decoration:none;font-weight:600;padding:12px 24px;border-radius:999px;margin-top:6px}`;

function page(title, inner) {
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow"><title>' + esc(title) + ' — Clean Bins 360</title>' +
    '<style>' + SHELL + '</style></head><body><div class="card">' + inner + '</div></body></html>';
}

function notice(title, msg) {
  return page(title, '<h1>' + esc(title) + '</h1><p>' + esc(msg) + '</p>' +
    '<p><a class="btn" href="' + siteUrl("/") + '">Back to Clean Bins 360</a></p>');
}

function thanks(out) {
  const m = out.meta || {};
  const emailed = out.emailed
    ? '<p>We&rsquo;ve emailed your gift certificate to <strong>' + esc(m.gift_buyer_email || "you") + '</strong>. ' +
      '<strong>Forward that email to your recipient whenever you&rsquo;re ready to give the gift</strong> — it&rsquo;s written for them, ' +
      'and it doesn&rsquo;t mention what you paid.</p>'
    : '<p class="small">We couldn&rsquo;t send the certificate email just now, but your payment went through and the certificate below is valid. ' +
      'Call ' + esc(REDEEM_PHONE) + ' and we&rsquo;ll email it over.</p>';

  return page("Thank you",
    '<h1>Thank you — your gift is ready</h1>' +
    '<p>Your payment went through and the gift certificate has been created.</p>' +
    '<div class="code"><span class="small">Gift certificate number</span><b>' + esc(out.code || "") + '</b></div>' +
    emailed +
    '<p>When they&rsquo;re ready, your recipient simply calls <strong>' + esc(REDEEM_PHONE) + '</strong>, quotes that number and gives us their address. ' +
    'We take care of everything from there.</p>' +
    '<p class="small">Please ask them to redeem by ' + esc(REDEEM_BY) + '. Keep this number somewhere safe just in case.</p>' +
    '<p><a class="btn" href="' + siteUrl("/") + '">Back to Clean Bins 360</a></p>');
}
