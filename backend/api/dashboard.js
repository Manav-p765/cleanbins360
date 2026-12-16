import { stripe } from "../lib/stripe.js";
import { verifySession, getCookie, hashPassword, verifyEstimateToken, clearCookie } from "../lib/auth.js";
import { siteUrl } from "../lib/site.js";
import { readEstimate, approveEstimate, declineEstimate } from "../lib/estimates.js";

const LOGO = "https://cleanbins360.com/cdn/shop/files/logo_be226887-4946-4d75-ab23-bac0652da0d2.png?v=1784917664&width=260";
const PLAN_NAMES = { monthly: "Monthly Cleaning", bimonthly: "Bi-Monthly Cleaning", quarterly: "Quarterly Cleaning", biannual: "Bi-Annual Cleaning", ondemand: "On Demand Cleaning" };
// Optional details are stored as the literal "None" so Stripe keeps the key and Zapier can
// map it into Workiz. That placeholder is for us, not for the customer - they see a dash.
const shown = (v) => (v && v !== "None" ? v : "—");

const oneLineAddr = (a) => a ? [a.line1, [a.city, a.state, a.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";
const fmtDate = (ts) => ts ? new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—";
const money = (cents) => cents == null ? "—" : "$" + (cents / 100).toFixed(2);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const badge = (status) => {
  const map = { active: ["#e7f7e9", "#1f7a32"], trialing: ["#e7f7e9", "#1f7a32"], succeeded: ["#e7f7e9", "#1f7a32"], paid: ["#e7f7e9", "#1f7a32"], past_due: ["#fdeccd", "#8a5800"], canceled: ["#eef0f3", "#5b6470"], unpaid: ["#fdecec", "#b5402f"], failed: ["#fdecec", "#b5402f"] };
  const [bg, fg] = map[status] || ["#eef2ff", "#133cd1"];
  const label = String(status).replace(/_/g, " ").replace(/^\w/, (m) => m.toUpperCase());
  return `<span class="badge" style="background:${bg};color:${fg}">${esc(label)}</span>`;
};

export default async function handler(req, res) {
  const sess = verifySession(getCookie(req, "cb_session"));
  const toLogin = () => { res.statusCode = 302; res.setHeader("Location", siteUrl("/pages/account")); return res.end(); };

  // ---- Log out ----------------------------------------------------------------------
  // Folded in here, like the estimate link below, to keep backend/api under Vercel's
  // twelve-function limit. Safe to move off its own URL because the only thing that ever
  // linked to /api/auth-logout was the button this same file draws — no email and no theme
  // file points at it, unlike auth-verify (baked into sent emails) or auth-login/-request
  // (called from the Shopify theme), which is why those keep their own endpoints.
  if (/[?&]logout=1/.test(req.url || "")) {
    res.setHeader("Set-Cookie", clearCookie());
    res.statusCode = 302;
    res.setHeader("Location", siteUrl("/"));
    return res.end();
  }

  // ---- Estimate link ----------------------------------------------------------------
  // Reached with a signed token in the URL instead of a session, because the person being
  // quoted may have no account at all. The token names one invoice and grants sight of that
  // invoice only. Handled before the login check for that reason, and folded in here rather
  // than given its own file: backend/api is at Vercel's twelve-function limit.
  const tokMatch = (req.url || "").match(/[?&]estimate=([^&#]+)/);
  if (tokMatch) {
    let claim = null;
    try { claim = verifyEstimateToken(decodeURIComponent(tokMatch[1])); } catch (e) { claim = null; }
    if (!claim) {
      res.statusCode = 200;
      return res.end(estimateNotice("This link has expired",
        "Estimate links are only good for a short while. Please ask us for a fresh one — call 818-925-BINS and we'll send it straight over."));
    }

    let est;
    try { est = await readEstimate(claim.inv); } catch (e) { est = null; }
    if (!est) {
      res.statusCode = 200;
      return res.end(estimateNotice("We couldn't find that estimate",
        "It may have been withdrawn. Please call 818-925-BINS and we'll sort it out."));
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") { try { body = Object.fromEntries(new URLSearchParams(body)); } catch { body = {}; } }
      body = body || {};
      const want = String(body.decision || "");
      try {
        if (want === "decline") {
          await declineEstimate(claim.inv, body.reason);
          res.statusCode = 200;
          return res.end(estimateNotice("Thanks for letting us know",
            "We've noted that you don't want to go ahead. If you change your mind, just give us a call on 818-925-BINS."));
        }
        if (want === "approve") {
          const done = await approveEstimate(claim.inv, body.option);
          // Pay-in-full and deposit both end up on Stripe's own hosted invoice page, which is
          // where the card is taken. Nothing to pay yet means there is nowhere to send them.
          if (done.payNow && done.payUrl) {
            res.statusCode = 302; res.setHeader("Location", done.payUrl); return res.end();
          }
          res.statusCode = 200;
          return res.end(estimateNotice("Thank you — that's approved",
            "We'll be in touch to book you in. You'll get the invoice once the work is done, and any account credit comes off then."));
        }
      } catch (e) {
        res.statusCode = 200;
        return res.end(estimatePage(est, String(e.message || "That didn't go through.")));
      }
    }

    res.statusCode = 200;
    return res.end(estimatePage(est, ""));
  }

  if (!sess) return toLogin();

  // Set/create a password for the logged-in customer (folded in here to stay under the function
  // limit). Magic-link customers have no password; this lets them create one for email login.
  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") { try { body = Object.fromEntries(new URLSearchParams(body)); } catch { body = {}; } }
    body = body || {};
    const pw = String(body.password || "");
    if (pw.length < 6) { res.statusCode = 302; res.setHeader("Location", "/api/dashboard?pw=short"); return res.end(); }
    try { await stripe("customers/" + sess.cid, "POST", { metadata: { pw: hashPassword(pw) } }); } catch (e) {}
    res.statusCode = 302; res.setHeader("Location", "/api/dashboard?pw=set"); return res.end();
  }

  let c, subs = { data: [] }, charges = { data: [] }, pm = null;
  try {
    c = await stripe("customers/" + sess.cid);
    subs = await stripe("subscriptions?customer=" + sess.cid + "&status=all&limit=10");
    charges = await stripe("charges?customer=" + sess.cid + "&limit=6");
    // Resolve a card to display: customer default → the active subscription's card → any attached card.
    let pmId = c.invoice_settings && c.invoice_settings.default_payment_method;
    if (!pmId) { const s = (subs.data || []).find((x) => x.default_payment_method); if (s) pmId = s.default_payment_method; }
    if (pmId) { try { pm = await stripe("payment_methods/" + pmId); } catch {} }
    if (!pm) { try { const l = await stripe("payment_methods?customer=" + sess.cid + "&limit=1"); if (l.data && l.data[0]) pm = l.data[0]; } catch {} }
    if (!pm && c.default_source) { // legacy card source (older customers created before PaymentMethods)
      try {
        const src = await stripe("customers/" + sess.cid + "/sources/" + c.default_source);
        const card = src && (src.object === "card" ? src : src.card); // legacy card vs source object
        if (card && card.brand) pm = { card: { brand: card.brand, last4: card.last4 } };
      } catch {}
    }
    if (!pm) { // last resort: read from the payment that actually billed them (works for anyone ever charged)
      for (const x of (charges.data || [])) {
        const d = x.payment_method_details || {};
        const card = d.card || (x.source && x.source.object === "card" ? x.source : null); // incl. very old charges
        if (card && card.last4) { pm = { type: "card", card: { brand: card.brand || "Card", last4: card.last4 } }; break; }
        if (d.type === "link" || d.link) { pm = { type: "link" }; break; } // paid via Stripe Link
      }
    }
  } catch { return toLogin(); }

  const m = c.metadata || {};
  const active = (subs.data || []).filter((s) => s.status !== "canceled");
  const brandUp = (b) => String(b || "Card").replace(/^\w/, (x) => x.toUpperCase());
  const cardStr = !pm ? "—"
    : pm.card ? (brandUp(pm.card.brand) + " ···· " + pm.card.last4)
    : (pm.type === "link" || pm.link) ? "Link"
    : (pm.type === "us_bank_account" && pm.us_bank_account) ? ("Bank ···· " + pm.us_bank_account.last4)
    : "Card on file";
  const first = (c.name || "there").split(" ")[0];
  const initials = ((c.name || "?").trim().split(/\s+/).map((w) => w[0] || "").slice(0, 2).join("") || "?").toUpperCase();
  const pwSet = /[?&]pw=set/.test(req.url || "");
  const pwShort = /[?&]pw=short/.test(req.url || "");
  const hasPw = !!(c.metadata && c.metadata.pw);

  // Primary billing insight (from the first active subscription)
  const s0 = active[0];
  const item0 = s0 && s0.items && s0.items.data[0];
  // For customers created outside our signup flow (no plan/bins metadata), infer from the
  // subscription: plan from the billing interval, bins from the item quantity, and the amount
  // from unit_amount × quantity (falling back to their last charge if the price is tiered).
  const intervalKey = (n) => ({ 1: "monthly", 2: "bimonthly", 3: "quarterly", 6: "biannual" })[n] || null;
  const inferredPlan = item0 && item0.price && item0.price.recurring ? intervalKey(item0.price.recurring.interval_count) : null;
  const planName = s0 ? (PLAN_NAMES[(s0.metadata && s0.metadata.plan) || inferredPlan] || "Subscription") : null;
  const planBins = (s0 && s0.metadata && s0.metadata.bins) || m.bins || (item0 && item0.quantity) || "—";
  const unit = item0 && item0.price ? item0.price.unit_amount : null;
  const nextAmt = s0 ? (unit != null ? unit * (item0.quantity || 1) : (((charges.data || [])[0] && charges.data[0].amount) || null)) : null;
  const nextDate = s0 ? fmtDate((item0 && item0.current_period_end) || s0.current_period_end || s0.billing_cycle_anchor) : "—";

  // Distinguish three states: an active subscription, an On Demand customer (paid a one-time
  // service, so no subscription is correct), or someone who hasn't purchased at all.
  const isOnDemand = !s0 && (m.plan === "ondemand" || (charges.data || []).length > 0);

  let primary;
  if (s0) {
    primary = `
    <div class="panel__head">
      <div><div class="eyebrow">Current plan</div><div class="panel__plan">${esc(planName)}</div>
        <div class="muted small">${esc(planBins)} bins${active.length > 1 ? " · +" + (active.length - 1) + " more plan" + (active.length - 1 === 1 ? "" : "s") : ""}</div></div>
      ${badge(s0.status)}
    </div>
    <div class="panel__bill">
      <div class="panel__amt"><div class="eyebrow">Next payment</div><div class="amt">${money(nextAmt)}</div><div class="muted small">on ${nextDate}</div></div>
      <a class="btn" href="/api/portal-session">Manage subscription &rarr;</a>
    </div>
    <p class="muted small" style="margin:14px 0 0">Need to cancel or change your plan? Give us a call at <a href="tel:818-925-2467">818-925-BINS (818-925-2467)</a> and we'll take care of it.</p>`;
  } else if (isOnDemand) {
    primary = `
    <div class="panel__head">
      <div><div class="eyebrow">Your plan</div><div class="panel__plan">On Demand Cleaning</div>
        <div class="muted small">One-time service · no recurring billing</div></div>
      <span class="badge" style="background:#eef2fb;color:#133cd1">One-time</span>
    </div>
    <div class="panel__bill">
      <div class="muted small" style="max-width:360px">You're on our On Demand service, so there's nothing to manage or cancel — you're only ever charged when you book a cleaning. Ready for another? Book anytime.</div>
      <a class="btn" href="${siteUrl("/pages/signup")}">Book another cleaning &rarr;</a>
    </div>
    <p class="muted small" style="margin:14px 0 0">Want regular service instead? Ask us about our monthly and quarterly plans at <a href="tel:818-925-2467">818-925-BINS (818-925-2467)</a>.</p>`;
  } else {
    primary = `<div class="panel__head"><div><div class="panel__plan">No active subscription</div><div class="muted small">You're not subscribed yet.</div></div></div>
       <div class="panel__bill"><a class="btn" href="${siteUrl("/pages/signup")}">Sign up &rarr;</a></div>`;
  }

  const rows = (charges.data || []).length
    ? charges.data.map((ch) => `<tr>
        <td data-label="Date">${fmtDate(ch.created)}</td>
        <td data-label="Amount">${money(ch.amount)}</td>
        <td data-label="Status">${badge(ch.status)}</td>
        <td class="ta-r" data-label="Receipt">${ch.receipt_url ? `<a href="${esc(ch.receipt_url)}" target="_blank" rel="noopener">Receipt</a>` : "—"}</td>
      </tr>`).join("")
    : `<tr><td colspan="4" class="muted" style="padding:18px 0">No payments yet. Your first charge appears here.</td></tr>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).end(`<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Account — Clean Bins 360</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{--blue:#133cd1;--blue-d:#0f2fa6;--ink:#10121a;--soft:#6b7280;--bd:#eaeef4;--bg:#fbfcfe;--card:#fff}
*{box-sizing:border-box}body{margin:0;font-family:Poppins,system-ui,Arial,sans-serif;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}
.muted{color:var(--soft)}.small{font-size:.85rem}.ta-r{text-align:right}
.eyebrow{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:var(--soft);font-weight:600;margin-bottom:6px}
.bar{background:#fff;border-bottom:1px solid var(--bd);position:sticky;top:0;z-index:10}
.bar__in{max-width:880px;margin:0 auto;padding:12px 22px;display:flex;align-items:center;justify-content:space-between;gap:16px}
.bar__logo img{height:34px;display:block}
.bar__r{display:flex;align-items:center;gap:16px}
.bar__back{color:var(--soft);font-size:.88rem;font-weight:500}
.bar__back:hover{color:var(--blue);text-decoration:none}
.acct{display:flex;align-items:center;gap:9px;padding-left:16px;border-left:1px solid var(--bd)}
.avatar{width:32px;height:32px;border-radius:50%;background:var(--blue);color:#fff;display:flex;align-items:center;justify-content:center;font-size:.8rem;font-weight:600;flex:none}
.acct__name{font-weight:600;font-size:.92rem}
.logout{color:var(--soft);font-size:.88rem;font-weight:500}
.logout:hover{color:#b5402f;text-decoration:none}
@media(max-width:560px){.bar__back,.acct__name{display:none}}
.wrap{max-width:880px;margin:0 auto;padding:34px 22px 64px}
h1{font-size:1.5rem;margin:0 0 22px;font-weight:600}
.btn{display:inline-flex;align-items:center;gap:8px;background:var(--blue);color:#fff;font-weight:600;padding:12px 22px;border-radius:10px;border:none;cursor:pointer;font-family:inherit;font-size:.95rem;transition:.15s;white-space:nowrap}
.btn:hover{background:var(--blue-d);text-decoration:none}
.btn--link{background:none;color:var(--blue);padding:0;font-size:.9rem}
.badge{font-size:.74rem;font-weight:600;padding:4px 11px;border-radius:999px;white-space:nowrap}
/* primary panel */
.panel{background:var(--card);border:1px solid var(--bd);border-radius:16px;padding:26px;margin-bottom:22px;box-shadow:0 1px 2px rgba(16,18,26,.04)}
.panel__head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:22px;border-bottom:1px solid var(--bd)}
.panel__plan{font-size:1.35rem;font-weight:600}
.panel__bill{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-top:20px;flex-wrap:wrap}
.amt{font-size:1.9rem;font-weight:700;letter-spacing:-.02em;line-height:1.1}
/* layout */
.grid{display:grid;grid-template-columns:1.55fr 1fr;gap:22px;align-items:start}
.card{background:var(--card);border:1px solid var(--bd);border-radius:16px;padding:22px;box-shadow:0 1px 2px rgba(16,18,26,.04)}
.card+.card{margin-top:22px}
.card h3{font-size:.95rem;font-weight:600;margin:0 0 16px}
table{width:100%;border-collapse:collapse;font-size:.9rem;table-layout:fixed}
th{text-align:left;color:var(--soft);font-weight:500;font-size:.78rem;letter-spacing:.04em;text-transform:uppercase;padding:0 14px 10px 0;white-space:nowrap}
td{padding:12px 14px 12px 0;border-top:1px solid var(--bd);vertical-align:top}
th:last-child,td:last-child{padding-right:0}
.kv{display:flex;justify-content:space-between;gap:14px;padding:9px 0;font-size:.92rem}
.kv+.kv{border-top:1px solid var(--bd)}.kv span{color:var(--soft)}.kv b{font-weight:500;text-align:right}
.pm{display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--bg);border:1px solid var(--bd);border-radius:10px;padding:13px 15px;margin-bottom:14px}
.pm__card{font-weight:600;font-size:.95rem}
.code{display:block;font-weight:700;color:var(--blue);letter-spacing:2px;font-size:1.2rem;background:var(--bg);border:1px dashed #c7d6f5;border-radius:10px;padding:12px;text-align:center;margin-bottom:10px}
.foot{text-align:center;color:var(--soft);font-size:.82rem;margin-top:26px}
@media(max-width:760px){.grid{grid-template-columns:1fr}h1{font-size:1.3rem}table{font-size:.85rem}th,td{padding-right:10px}.amt{font-size:1.6rem}}
@media(max-width:420px){table{font-size:.8rem}th,td{padding-right:7px}}
/* Phones: stack each payment as a labeled card instead of cramped columns */
@media(max-width:560px){
  table,tbody,tr,td{display:block}
  thead{display:none}
  tr{border:1px solid var(--bd);border-radius:10px;padding:6px 14px;margin-bottom:10px}
  td{border:0;padding:6px 0;display:flex;justify-content:space-between;align-items:center;gap:16px;text-align:right;font-size:.92rem}
  td+td{border-top:1px solid var(--bd)}
  td::before{content:attr(data-label);color:var(--soft);text-transform:uppercase;font-size:.72rem;letter-spacing:.04em;font-weight:500;text-align:left}
  td[colspan]{display:block;text-align:center}
  td[colspan]::before{content:none}
}
</style></head><body>
<div class="bar"><div class="bar__in">
  <a class="bar__logo" href="${siteUrl("/")}"><img src="${LOGO}" alt="Clean Bins 360"></a>
  <div class="bar__r">
    <a class="bar__back" href="${siteUrl("/")}"><span aria-hidden="true">&larr;</span> Back to site</a>
    <div class="acct"><span class="avatar">${esc(initials)}</span><span class="acct__name">${esc(first)}</span></div>
    <a class="logout" href="/api/dashboard?logout=1">Log out</a>
  </div>
</div></div>
<div class="wrap">
  <h1>Welcome back, ${esc(first)}</h1>
  ${pwSet ? `<div style="background:#e7f7ed;color:#12683a;border:1px solid #b6e5c8;padding:11px 14px;border-radius:10px;margin:0 0 18px">Password saved — you can now log in with your email and password.</div>` : ""}
  ${pwShort ? `<div style="background:#fdecec;color:#b5402f;border:1px solid #f3c4c4;padding:11px 14px;border-radius:10px;margin:0 0 18px">Password must be at least 6 characters — please try again.</div>` : ""}

  <div class="panel">${primary}</div>

  <div class="grid">
    <div>
      <div class="card">
        <h3>Payment history</h3>
        <table><colgroup><col style="width:30%"><col style="width:22%"><col style="width:28%"><col style="width:20%"></colgroup><thead><tr><th>Date</th><th>Amount</th><th>Status</th><th class="ta-r">Receipt</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div class="card">
        <h3>Service details</h3>
        <div class="kv"><span>Service address</span><b>${esc(m.service_address || oneLineAddr(c.address) || "—")}</b></div>
        ${m.billing_same === "no" && m.billing_address ? `<div class="kv"><span>Billing address</span><b>${esc(m.billing_address)}</b></div>` : ""}
        <div class="kv"><span>Trash day</span><b>${esc(shown(m.trash_day))}</b></div>
        <div class="kv"><span>Bins emptied by</span><b>${esc(shown(m.emptied_by))}</b></div>
        <div class="kv"><span>Gate code</span><b>${esc(shown(m.gate_code))}</b></div>
        <div class="kv"><span>Phone</span><b>${esc(c.phone || "—")}</b></div>
      </div>
    </div>
    <div>
      <div class="card">
        <h3>Payment method</h3>
        <div class="pm"><span class="pm__card">${esc(cardStr)}</span></div>
        <a class="btn--link" href="/api/portal-session">Update payment method &rarr;</a>
      </div>
      <div class="card">
        <h3>${hasPw ? "Change your password" : "Create a password"}</h3>
        <form method="POST" action="/api/dashboard" style="display:flex;flex-direction:column;gap:10px">
          <input type="password" name="password" minlength="6" placeholder="${hasPw ? "New password" : "Create a password"}" required autocomplete="new-password" style="padding:11px 12px;border:1px solid var(--bd);border-radius:10px;font:inherit">
          <button type="submit" class="btn" style="justify-content:center">Save password</button>
        </form>
        <p class="muted small" style="margin:10px 0 0">${hasPw ? "Update the password you use to log in." : "Set a password so you can log in with your email next time — no link needed."}</p>
      </div>
      <div class="card">
        <h3>Refer a friend</h3>
        <span class="code" id="refcode">${esc(m.referral_code || "—")}</span>
        <button class="btn--link" style="cursor:pointer;border:none;background:none;font-family:inherit;font-weight:600" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('refcode').textContent);this.textContent='Copied!'">Copy code</button>
      </div>
      <div class="card">
        <h3>Need help?</h3>
        <div class="kv"><span>Phone</span><b><a href="tel:818-925-2467">818-925-BINS</a></b></div>
        <div class="kv"><span>Email</span><b><a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a></b></div>
      </div>
    </div>
  </div>
  <p class="foot">Clean Bins 360 · Conejo Valley, CA</p>
</div></body></html>`);
}

// ---- Estimate pages ---------------------------------------------------------------------
// Shown to someone who may never have logged in, so they carry their own styling rather than
// relying on the account page's. Kept deliberately plain: a price, what it covers, and one
// obvious thing to do next.
const EST_CSS = `
:root{--blue:#133cd1;--blue-d:#0f2fa6;--ink:#10121a;--soft:#6b7280;--bd:#eaeef4;--bg:#fbfcfe;--card:#fff}
*{box-sizing:border-box}body{margin:0;font-family:Poppins,system-ui,Arial,sans-serif;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:var(--blue)}
.bar{background:#fff;border-bottom:1px solid var(--bd)}
.bar__in{max-width:720px;margin:0 auto;padding:14px 22px}
.bar__in img{height:34px;display:block}
.wrap{max-width:720px;margin:0 auto;padding:34px 22px 64px}
.eyebrow{font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:var(--soft);font-weight:600;margin-bottom:6px}
h1{font-size:1.6rem;margin:0 0 6px;font-weight:600}
.card{background:var(--card);border:1px solid var(--bd);border-radius:16px;padding:26px;margin-bottom:20px;box-shadow:0 1px 2px rgba(16,18,26,.04)}
.muted{color:var(--soft)}
table{width:100%;border-collapse:collapse;margin:4px 0 0}
th{text-align:left;font-size:.72rem;letter-spacing:.06em;text-transform:uppercase;color:var(--soft);padding:0 0 10px;font-weight:600}
td{padding:11px 0;border-top:1px solid var(--bd);vertical-align:top}
.ta-r{text-align:right;white-space:nowrap}
.sum{display:flex;justify-content:space-between;gap:16px;padding:7px 0;font-size:.95rem}
.sum--big{font-size:1.25rem;font-weight:700;border-top:1px solid var(--bd);margin-top:8px;padding-top:14px}
.sum--credit{color:#12683a}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--blue);color:#fff;font-weight:600;padding:14px 26px;border-radius:10px;border:none;cursor:pointer;font-family:inherit;font-size:1rem;width:100%}
.btn:hover{background:var(--blue-d)}
.btn--quiet{background:none;color:var(--soft);font-weight:500;font-size:.9rem;padding:10px;width:auto;border:none;cursor:pointer;font-family:inherit;text-decoration:underline}
.note{background:#eef5ff;border:1px solid #d5e3f7;border-radius:11px;padding:13px 16px;font-size:.9rem;margin-bottom:20px}
.err{background:#fdecec;border:1px solid #f3c9c3;color:#8d2f22;border-radius:11px;padding:13px 16px;font-size:.92rem;margin-bottom:20px}
.state{display:inline-block;font-size:.76rem;font-weight:600;padding:4px 12px;border-radius:999px;background:#eef0f3;color:#5b6470}
.foot{text-align:center;color:var(--soft);font-size:.82rem;margin-top:30px}
textarea{width:100%;font:inherit;padding:10px 12px;border:1px solid var(--bd);border-radius:9px;margin:8px 0}
.printlink{background:none;border:none;color:var(--soft);font:inherit;font-size:.86rem;text-decoration:underline;cursor:pointer;padding:0}
.opt{display:flex;gap:14px;align-items:flex-start;background:var(--card);border:2px solid var(--bd);border-radius:16px;padding:20px 22px;margin-bottom:14px;cursor:pointer}
.opt:has(input:checked){border-color:var(--blue);box-shadow:0 0 0 3px rgba(19,60,209,.08)}
.opt input{margin-top:4px;flex:none;width:18px;height:18px;accent-color:var(--blue)}
.opt__body{flex:1;min-width:0}
.opt__head{display:flex;justify-content:space-between;gap:14px;align-items:baseline;margin-bottom:6px}
.opt__label{font-weight:600;font-size:1.05rem}
.opt__price{font-weight:700;font-size:1.25rem;white-space:nowrap}
.opt table{margin:0}.opt td{padding:7px 0;font-size:.92rem}.opt tr:first-child td{border-top:none}
/* Printing this page is how an estimate becomes a PDF. Stripe only generates a PDF once an
   invoice is finalised, so a draft - which is what an estimate is - has none to offer. The
   buttons and the decline box are hidden so the printed copy reads as a document. */
@media print{
  .noprint,form,details,.printlink{display:none!important}
  body{background:#fff}
  .bar{border-bottom:1px solid #ddd}
  .card{border:1px solid #ccc;box-shadow:none;break-inside:avoid}
  .wrap{padding-top:18px}
}
`;

function estShell(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)} — Clean Bins 360</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${EST_CSS}</style></head><body>
<div class="bar"><div class="bar__in"><img src="${LOGO}" alt="Clean Bins 360"></div></div>
<div class="wrap">${inner}
  <p class="foot">Clean Bins 360 · Conejo Valley, CA · 818-925-BINS</p>
</div></body></html>`;
}

function estimateNotice(title, text) {
  return estShell(title, `<div class="card"><h1>${esc(title)}</h1>
    <p class="muted" style="margin:10px 0 0">${esc(text)}</p></div>`);
}

function estimatePage(est, err) {
  const t = est.totals;
  const open = est.state === "sent" && !est.chosenId;
  const choosing = open && est.options.length > 1;
  const lines = (items) => items.map((i) => `<tr>
    <td>${esc(i.description)}${i.quantity > 1 ? `<div class="muted" style="font-size:.85rem">${i.quantity} × ${esc(money(i.unitCents))}</div>` : ""}</td>
    <td class="ta-r">${esc(money(i.amountCents))}</td></tr>`).join("");
  const rows = lines(est.items);

  // A choice of options. Each one is a card the customer can pick, showing its own total and
  // what it would actually cost them after credit, so they are comparing the real numbers.
  if (choosing) {
    const cards = est.options.map((o, n) => `
      <label class="opt" for="opt${n}">
        <input type="radio" name="option" id="opt${n}" value="${esc(o.id)}" ${n === 0 ? "checked" : ""} required>
        <div class="opt__body">
          <div class="opt__head"><span class="opt__label">${esc(o.label)}</span>
            <span class="opt__price">${esc(money(est.collect === "deposit" ? o.totals.dueNowCents : o.totals.netCents))}</span></div>
          <table><tbody>${lines(o.items)}</tbody></table>
          ${o.totals.creditAppliedCents > 0
            ? `<div class="sum" style="font-size:.88rem"><span class="muted">Total ${esc(money(o.totals.totalCents))}, less your credit</span><span class="sum--credit">−${esc(money(o.totals.creditAppliedCents))}</span></div>`
            : ""}
          ${est.collect === "deposit" && o.totals.dueLaterCents > 0
            ? `<div class="sum" style="font-size:.88rem"><span class="muted">Then after the work</span><span class="muted">${esc(money(o.totals.dueLaterCents))}</span></div>`
            : ""}
        </div>
      </label>`).join("");

    return estShell("Your estimate", `
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  <div class="eyebrow">Estimate</div>
  <h1>${esc(est.service || "Your estimate")}</h1>
  <p class="muted" style="margin:0 0 20px">For ${esc(est.customer.name || est.customer.email)}${
      est.expires ? " · valid until " + esc(fmtDate(est.expires)) : ""}</p>
  ${est.memo ? `<div class="note">${esc(est.memo)}</div>` : ""}
  <p style="margin:0 0 14px">Two ways we can do this — pick whichever suits you.</p>
  <form method="POST">
    <input type="hidden" name="decision" value="approve">
    ${cards}
    <button class="btn" type="submit" style="margin-top:6px">Approve the option I picked</button>
  </form>
  <details style="margin-top:14px">
    <summary class="btn--quiet" style="display:inline-block">No thanks</summary>
    <form method="POST" style="margin-top:10px">
      <input type="hidden" name="decision" value="decline">
      <textarea name="reason" rows="2" maxlength="300" placeholder="Anything you'd like us to know? (optional)"></textarea>
      <button class="btn--quiet" type="submit">Decline this estimate</button>
    </form>
  </details>
  <p class="muted" style="font-size:.86rem;margin-top:22px">Questions? Call us on 818-925-BINS.
    &nbsp;·&nbsp; <button type="button" class="printlink" onclick="window.print()">Save or print a copy</button></p>`);
  }

  // What they are actually agreeing to pay, and when.
  const terms = {
    full: "Approving this takes payment of " + money(t.netCents) + " now.",
    deposit: "Approving this takes a deposit of " + money(t.dueNowCents) + " now. The remaining "
      + money(t.dueLaterCents) + " is invoiced once the work is finished.",
    on_completion: "Nothing is taken now. We'll invoice you " + money(t.netCents) + " once the work is finished.",
  }[est.collect] || "";

  const statusLine = {
    approved: "You approved this. We'll be in touch to book you in.",
    "awaiting payment": "Approved — the invoice is waiting to be paid.",
    paid: "Paid in full. Thank you.",
    declined: "You let us know you didn't want to go ahead.",
    expired: "This estimate has expired. Call 818-925-BINS and we'll send a fresh one.",
    void: "This estimate was withdrawn.",
  }[est.state] || "";

  return estShell("Your estimate", `
  ${err ? `<div class="err">${esc(err)}</div>` : ""}
  <div class="eyebrow">Estimate</div>
  <h1>${esc(est.service || "Your estimate")}</h1>
  <p class="muted" style="margin:0 0 20px">For ${esc(est.customer.name || est.customer.email)}${
    est.expires && open ? " · valid until " + esc(fmtDate(est.expires)) : ""}</p>

  ${est.memo ? `<div class="note">${esc(est.memo)}</div>` : ""}
  ${statusLine ? `<div class="note"><span class="state">${esc(est.state)}</span> &nbsp;${esc(statusLine)}</div>` : ""}

  <div class="card">
    <table><thead><tr><th>What's included</th><th class="ta-r">Price</th></tr></thead>
      <tbody>${rows}</tbody></table>

    <div style="margin-top:18px">
      <div class="sum"><span class="muted">Total</span><span>${esc(money(t.totalCents))}</span></div>
      ${t.creditAppliedCents > 0
        ? `<div class="sum sum--credit"><span>Your account credit</span><span>−${esc(money(t.creditAppliedCents))}</span></div>`
        : ""}
      <div class="sum sum--big"><span>${est.collect === "deposit" && open ? "Due today" : "Amount due"}</span><span>${
        esc(money(est.collect === "deposit" ? t.dueNowCents : t.netCents))}</span></div>
      ${est.collect === "deposit" && open && t.dueLaterCents > 0
        ? `<div class="sum"><span class="muted">After the work is done</span><span class="muted">${esc(money(t.dueLaterCents))}</span></div>`
        : ""}
      ${t.creditLeftOverCents > 0
        ? `<div class="sum"><span class="muted">Credit left on your account</span><span class="muted">${esc(money(t.creditLeftOverCents))}</span></div>`
        : ""}
    </div>
  </div>

  ${open ? `<div class="card">
    <p style="margin:0 0 16px">${esc(terms)}</p>
    <form method="POST">
      <input type="hidden" name="decision" value="approve">
      <button class="btn" type="submit">Approve this estimate</button>
    </form>
    <details style="margin-top:14px">
      <summary class="btn--quiet" style="display:inline-block">No thanks</summary>
      <form method="POST" style="margin-top:10px">
        <input type="hidden" name="decision" value="decline">
        <textarea name="reason" rows="2" maxlength="300" placeholder="Anything you'd like us to know? (optional)"></textarea>
        <button class="btn--quiet" type="submit">Decline this estimate</button>
      </form>
    </details>
  </div>` : ""}

  ${est.hostedUrl && (est.state === "awaiting payment" || est.state === "paid")
    ? `<div class="card"><a class="btn" href="${esc(est.hostedUrl)}">View your invoice</a></div>` : ""}

  <p class="muted" style="font-size:.86rem">Questions? Call us on 818-925-BINS.
    &nbsp;·&nbsp; <button type="button" class="printlink" onclick="window.print()">Save or print a copy</button></p>`);
}
