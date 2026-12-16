// Email via Resend. Fails soft — a send error never breaks signup.
import { siteUrl } from "./site.js";

const RESEND_KEY = process.env.RESEND_API_KEY;
const FROM = process.env.EMAIL_FROM || "Clean Bins 360 <onboarding@resend.dev>";

export async function sendEmail({ to, subject, html }) {
  if (!RESEND_KEY) return { skipped: true };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    });
    const json = await res.json();
    return { ok: res.ok, json };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function magicLinkEmail(o) {
  var blue = "#133cd1";
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:24px;border-radius:14px 14px 0 0"><h1 style="margin:0;font-size:22px">Your account login link</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', click below to securely access your Clean Bins 360 account. This link expires in ' + (o.expires || '15 minutes') + ' and can only be used once.</p>' +
    '<table style="width:100%"><tbody><tr><td style="padding:10px 0 22px"><a href="' + o.link + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:13px 28px;border-radius:999px;display:inline-block">Log in to my account &rarr;</a></td></tr></tbody></table>' +
    '<p style="color:#555;font-size:14px">If you didn\'t request this, you can safely ignore it.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div></div>';
}

export function paymentFailedEmail(o) {
  var blue = "#133cd1";
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:#b5402f;color:#fff;padding:24px;border-radius:14px 14px 0 0"><h1 style="margin:0;font-size:22px">Payment issue — action needed</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', we couldn’t process the payment for your upcoming Clean Bins 360 service. This usually means your card expired or was declined.</p>' +
    '<p>Please update your payment method so we can keep your service running:</p>' +
    '<table style="width:100%"><tbody><tr><td style="padding:8px 0 22px"><a href="' + (o.manageUrl || '#') + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:12px 26px;border-radius:999px;display:inline-block">Update payment method &rarr;</a></td></tr></tbody></table>' +
    '<p style="color:#555;font-size:14px">We’ll automatically retry the charge. Questions? Call <a href="tel:818-925-2467">818-925-BINS</a> or email <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a>.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div></div>';
}

export function estimateEmail(o) {
  var blue = "#133cd1";
  var credit = o.creditText
    ? '<tr><td style="padding:4px 0;color:#12683a">Your account credit</td><td style="padding:4px 0;text-align:right;color:#12683a">−' + o.creditText + '</td></tr>'
    : '';
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:24px;border-radius:14px 14px 0 0"><h1 style="margin:0;font-size:22px">Your estimate from Clean Bins 360</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', here is your estimate for <b>' + (o.service || 'the work we discussed') + '</b>.</p>' +
    (o.memo ? '<p style="background:#eef5ff;border:1px solid #d5e3f7;border-radius:10px;padding:12px 14px;margin:0 0 16px">' + o.memo + '</p>' : '') +
    '<table style="width:100%;border-collapse:collapse;margin:0 0 18px">' +
      '<tbody>' +
        '<tr><td style="padding:4px 0;color:#555">Total</td><td style="padding:4px 0;text-align:right">' + (o.totalText || '') + '</td></tr>' +
        credit +
        '<tr><td style="padding:10px 0 0;border-top:1px solid #e3ecf7;font-weight:700">' + (o.dueLabel || 'Amount due') + '</td><td style="padding:10px 0 0;border-top:1px solid #e3ecf7;text-align:right;font-weight:700">' + (o.dueText || '') + '</td></tr>' +
      '</tbody>' +
    '</table>' +
    '<table style="width:100%"><tbody><tr><td style="padding:0 0 22px"><a href="' + (o.url || '#') + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:12px 26px;border-radius:999px;display:inline-block">View and approve &rarr;</a></td></tr></tbody></table>' +
    (o.expiresText ? '<p style="color:#555;font-size:14px">This estimate is valid until ' + o.expiresText + '.</p>' : '') +
    '<p style="color:#555;font-size:14px">Questions? Call <a href="tel:818-925-2467">818-925-BINS</a> or email <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a>.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div></div>';
}

export function subscriptionCancelledEmail(o) {
  var blue = "#133cd1";
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:24px;border-radius:14px 14px 0 0"><h1 style="margin:0;font-size:22px">Your subscription was cancelled</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', your Clean Bins 360 subscription has been cancelled and won’t renew. Any service you’ve already paid for will still be completed.</p>' +
    '<p>Changed your mind? You can sign up again anytime:</p>' +
    '<table style="width:100%"><tbody><tr><td style="padding:8px 0 22px"><a href="' + siteUrl("/pages/signup") + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:12px 26px;border-radius:999px;display:inline-block">Sign up again &rarr;</a></td></tr></tbody></table>' +
    '<p style="color:#555;font-size:14px">Thanks for being a customer! Questions? Call <a href="tel:818-925-2467">818-925-BINS</a>.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div></div>';
}

// Internal alert to the owner (not the customer) — payment failed, or a subscription
// died from repeated failed payments. Plain, scannable, links straight to Stripe.
export function ownerAlertEmail(o) {
  var red = "#b5402f", blue = "#133cd1";
  var isCancel = o.kind === "canceled";
  function tr(k, v) {
    return '<tr><td style="padding:6px 14px 6px 0;color:#8a93a3;white-space:nowrap;vertical-align:top">' + k + '</td>' +
           '<td style="padding:6px 0;font-weight:600">' + v + '</td></tr>';
  }
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + red + ';color:#fff;padding:20px 24px;border-radius:14px 14px 0 0"><h1 style="margin:0;font-size:20px">' +
    (isCancel ? 'Subscription canceled — failed payments' : 'Payment failed') + '</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p style="margin:0 0 16px">' + (isCancel
      ? 'A subscription was just canceled because the card kept failing after Stripe’s retries. You may want to reach out to win them back.'
      : 'A customer’s scheduled payment just failed. Stripe will retry automatically — you may want to reach out so their service isn’t interrupted.') + '</p>' +
    '<table style="border-collapse:collapse;font-size:14px">' +
      tr('Customer', o.name || '—') +
      tr('Email', o.email ? '<a href="mailto:' + o.email + '" style="color:' + blue + '">' + o.email + '</a>' : '—') +
      (o.phone ? tr('Phone', o.phone) : '') +
      (o.plan ? tr('Plan', o.plan) : '') +
      (o.amount ? tr('Amount', '$' + o.amount) : '') +
      (o.attempt ? tr('Attempt', String(o.attempt)) : '') +
      (o.nextRetry ? tr('Next retry', o.nextRetry) : '') +
    '</table>' +
    '<table style="width:100%;margin-top:20px"><tbody><tr><td><a href="' + (o.stripeUrl || 'https://dashboard.stripe.com') + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:11px 24px;border-radius:999px;display:inline-block">View in Stripe &rarr;</a></td></tr></tbody></table>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:22px">Clean Bins 360 — automated owner alert</p>' +
  '</div></div>';
}

export function abandonedEmail(o) {
  // o: { name, planName, bins, price, resumeUrl }
  var blue = "#133cd1";
  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:24px;border-radius:14px 14px 0 0">' +
    '<h1 style="margin:0;font-size:22px">Your bins are still waiting 🗑️</h1>' +
  '</div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', you were almost done signing up with Clean Bins 360 — finish in under a minute and we’ll get your bins fresh and clean.</p>' +
    (o.planName ? '<p style="color:#555">You were looking at: <strong>' + o.planName + (o.bins ? ' · ' + o.bins + ' bins' : '') + (o.price ? ' · $' + o.price : '') + '</strong></p>' : '') +
    '<table style="width:100%"><tbody><tr><td style="padding:14px 0 22px">' +
      '<a href="' + (o.resumeUrl || siteUrl("/pages/signup")) + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:12px 26px;border-radius:999px;display:inline-block">Finish my sign up &rarr;</a>' +
    '</td></tr></tbody></table>' +
    '<p style="color:#555;font-size:14px">Questions? Call <a href="tel:818-925-2467">818-925-BINS</a> or email <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a>.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div>' +
'</div>';
}

export function welcomeEmail(o) {
  // o: { name, planName, bins, price, isSubscription, cadence, nextBillingLabel, manageUrl }
  var blue = "#133cd1";
  var billing = o.isSubscription
    ? '<p style="margin:0 0 6px"><strong>First service:</strong> charged today — $' + o.price + '</p>' +
      '<p style="margin:0 0 6px"><strong>Renews:</strong> ' + o.cadence + ', billed on the 1st of your service month' +
      (o.nextBillingLabel ? ' (next: ' + o.nextBillingLabel + ')' : '') + '</p>'
    : '<p style="margin:0 0 6px"><strong>Charged today:</strong> $' + o.price + ' (one-time, no recurring billing)</p>';

  var manageBtn = o.manageUrl
    ? '<tr><td style="padding:8px 0 24px"><a href="' + o.manageUrl + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:12px 24px;border-radius:999px;display:inline-block">Manage my subscription &rarr;</a></td></tr>'
    : '';

  var referralBlock = o.referralCode
    ? '<div style="background:#f0f7ff;border-radius:12px;padding:16px 18px;margin:4px 0 16px">' +
        '<p style="margin:0 0 4px;font-weight:600">Spread the word 🗑️</p>' +
        '<p style="margin:0;color:#555;font-size:14px">Your referral code: <strong style="color:' + blue + ';letter-spacing:1px">' + o.referralCode + '</strong> — share it with friends and neighbors!</p>' +
      '</div>'
    : '';

  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + blue + ';color:#fff;padding:24px;border-radius:14px 14px 0 0">' +
    '<h1 style="margin:0;font-size:22px">Welcome to Clean Bins 360! 🎉</h1>' +
  '</div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p>Hi ' + (o.name || 'there') + ', thanks for signing up! Here are your details:</p>' +
    '<table style="width:100%;border-collapse:collapse;margin:8px 0 16px">' +
      '<tr><td style="padding:6px 0;color:#555">Plan</td><td style="padding:6px 0;text-align:right"><strong>' + o.planName + '</strong></td></tr>' +
      '<tr><td style="padding:6px 0;color:#555">Bins</td><td style="padding:6px 0;text-align:right"><strong>' + o.bins + '</strong></td></tr>' +
    '</table>' +
    billing +
    '<table style="width:100%"><tbody>' + manageBtn + '</tbody></table>' +
    referralBlock +
    '<p style="color:#555;font-size:14px">We’ll schedule your first service shortly and send a reminder. Questions? Call <a href="tel:818-925-2467">818-925-BINS</a> or email <a href="mailto:hello@cleanbins360.com">hello@cleanbins360.com</a>.</p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:20px">Clean Bins 360 · Conejo Valley, CA</p>' +
  '</div>' +
'</div>';
}

// Owner alert when a customer answers an estimate — either way. The client asked to hear
// about a "no thanks" as well as a yes, because a decline is the one that needs a phone call.
// Told to the OWNER when a gift sells on the website. She is not in that transaction at any
// point -- the buyer pays Stripe and the recipient gets the certificate -- so without this the
// first she hears of a sale is whenever she next opens the dashboard.
export function giftSoldEmail(o) {
  var blue = "#133cd1";
  function tr(k, v) {
    return '<tr><td style="padding:6px 14px 6px 0;color:#8a93a3;white-space:nowrap;vertical-align:top">' + k + '</td>' +
           '<td style="padding:6px 0;font-weight:600">' + v + '</td></tr>';
  }
  var lines = (o.lines || []).map(function (l) {
    return '<tr><td style="padding:5px 0;color:#555">' + l.name + '</td>' +
           '<td style="padding:5px 0;text-align:right;color:#555">' + l.detail + '</td></tr>';
  }).join("");

  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:#12683a;color:#fff;padding:20px 24px;border-radius:14px 14px 0 0">' +
    '<h1 style="margin:0;font-size:20px">Gift certificate sold</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p style="margin:0 0 16px">Someone just bought a gift package on the website. Nothing is needed from you yet &mdash; ' +
      'the certificate has gone to the buyer to pass on, and the job is raised when the recipient rings in to redeem it.</p>' +
    '<table style="border-collapse:collapse;font-size:14px">' +
      tr('Certificate', '<span style="letter-spacing:1px">' + (o.code || "&mdash;") + '</span>') +
      tr('Paid', '$' + (o.total || "0.00")) +
      tr('Bought by', o.buyerName || '&mdash;') +
      tr('Email', o.buyerEmail ? '<a href="mailto:' + o.buyerEmail + '" style="color:' + blue + '">' + o.buyerEmail + '</a>' : '&mdash;') +
      (o.area ? tr('Area given', o.area) : '') +
      (o.note ? tr('Their note', o.note) : '') +
      (o.emailed === false ? tr('Certificate email', 'DID NOT SEND &mdash; resend it from the dashboard') : '') +
    '</table>' +
    (lines ? '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:16px;border-top:1px solid #e3ecf7">' + lines + '</table>' : '') +
    '<p style="margin:20px 0 0"><a href="' + (o.adminUrl || '') + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:11px 22px;border-radius:999px;display:inline-block">Open gift certificates</a></p>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:22px">Clean Bins 360 &middot; sent because a gift sold on cleanbins360.com</p>' +
  '</div>' +
'</div>';
}

export function estimateAnswerEmail(o) {
  var blue = "#133cd1", green = "#12683a", grey = "#5a6577";
  var yes = o.kind === "approved";
  var head = yes ? green : grey;
  function tr(k, v) {
    return '<tr><td style="padding:6px 14px 6px 0;color:#8a93a3;white-space:nowrap;vertical-align:top">' + k + '</td>' +
           '<td style="padding:6px 0;font-weight:600">' + v + '</td></tr>';
  }
  var lines = (o.items || []).map(function (i) {
    return '<tr><td style="padding:5px 0;color:#555">' + i.label + '</td>' +
           '<td style="padding:5px 0;text-align:right;font-weight:600">$' + i.amount + '</td></tr>';
  }).join("");

  return '' +
'<div style="font-family:Poppins,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1a1a">' +
  '<div style="background:' + head + ';color:#fff;padding:20px 24px;border-radius:14px 14px 0 0">' +
    '<h1 style="margin:0;font-size:20px">' + (yes ? 'Estimate approved' : 'Estimate declined') + '</h1></div>' +
  '<div style="border:1px solid #e3ecf7;border-top:none;border-radius:0 0 14px 14px;padding:24px">' +
    '<p style="margin:0 0 16px">' + (yes
      ? 'A customer just approved their estimate' + (o.payNow ? ' and has been sent the invoice to pay.' : '. You agreed to bill on completion, so nothing is owed yet.')
      : 'A customer turned their estimate down. Worth a call while it is fresh.') + '</p>' +
    '<table style="border-collapse:collapse;font-size:14px">' +
      tr('Customer', o.name || '—') +
      tr('Email', o.email ? '<a href="mailto:' + o.email + '" style="color:' + blue + '">' + o.email + '</a>' : '—') +
      (o.service ? tr('Work', o.service) : '') +
      (o.chosen ? tr('They chose', o.chosen) : '') +
      (o.total ? tr('Total', '$' + o.total) : '') +
      (yes && o.deposit ? tr('Deposit due now', '$' + o.deposit) : '') +
      (!yes && o.reason ? tr('Reason given', o.reason) : '') +
    '</table>' +
    (lines ? '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-top:16px;border-top:1px solid #e3ecf7">' + lines + '</table>' : '') +
    (yes && !o.payNow ? '<p style="margin:16px 0 0;color:#555;font-size:14px">Remember to raise the invoice once the work is done.</p>' : '') +
    (yes ? '<p style="margin:16px 0 0;color:#555;font-size:14px">Their job still has to be added in Workiz — approving an estimate does not create one.</p>' : '') +
    '<table style="width:100%;margin-top:20px"><tbody><tr><td><a href="' + (o.adminUrl || '#') + '" style="background:' + blue + ';color:#fff;text-decoration:none;font-weight:600;padding:11px 24px;border-radius:999px;display:inline-block">Open estimates &rarr;</a></td></tr></tbody></table>' +
    '<p style="color:#9aa3b2;font-size:12px;margin-top:22px">Clean Bins 360 — automated owner alert</p>' +
  '</div></div>';
}
