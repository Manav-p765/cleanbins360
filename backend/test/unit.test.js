import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toE164, SMS_CONSENT_VERSIONS, CURRENT_SMS_CONSENT_VERSION, disclosureText } from "../lib/sms-consent.js";
import { redact, maskEmail, maskPhone } from "../lib/log.js";
import { verifyStripeSignature, signStripePayload } from "../lib/stripe-signature.js";
import { consentRecord, fitsMetadata, materialSig, checkoutUrl, newCartToken, TOKEN_RE, prepareLead, MD } from "../lib/cart-sync.js";

const here = path.dirname(fileURLToPath(import.meta.url));

test("toE164 accepts US formats and rejects junk", () => {
  assert.equal(toE164("(818) 925-2467"), "+18189252467");
  assert.equal(toE164("18189252467"), "+18189252467");
  assert.equal(toE164("+1 818 925 2467"), "+18189252467");
  assert.equal(toE164("123"), "");
  assert.equal(toE164("0189252467"), "");   // area codes can't start with 0/1
  assert.equal(toE164(""), "");
});

test("logs never carry emails, phone numbers, names or secrets", () => {
  const out = JSON.stringify(redact({
    email: "jane.doe@example.com", sms_phone: "+18189252467", first_name: "Jane",
    note: "call jane.doe@example.com on (818) 925-2467", apiKey: "abc-us19",
    body: { customer: { email_address: "jane.doe@example.com" } },
  }));
  assert.ok(!out.includes("jane.doe@example.com"));
  assert.ok(!out.includes("8189252467") && !out.includes("925-2467"));
  assert.ok(!out.includes("Jane"));
  assert.ok(!out.includes("abc-us19"));
  assert.equal(maskEmail("jane@example.com"), "j***@e***.com");
  assert.equal(maskPhone("+18189252467"), "***2467");
});

test("logs never carry the cart token (it is the secret in the reminder link)", () => {
  const t = "Tok3nTok3nTok3nTok3n_-";
  const out = JSON.stringify(redact({
    path: "ecommerce/stores/s1/carts/" + t + "/lines/l1",
    body: { id: t, checkout_url: "https://shop.example/pages/signup?cart=" + t, customer: { id: "cus_123" } },
    mc_cart_id: t,
  }));
  assert.ok(!out.includes(t), out);
  assert.ok(out.includes("cus_123"), "Stripe ids should stay readable");
});

test("Stripe signature: valid, tampered, stale, wrong secret, malformed", () => {
  const body = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded" });
  const now = 1766400000;
  const header = signStripePayload(body, "whsec_test", now);
  assert.equal(verifyStripeSignature(body, header, "whsec_test", { now }).ok, true);
  assert.equal(verifyStripeSignature(body + " ", header, "whsec_test", { now }).ok, false);
  assert.equal(verifyStripeSignature(body, header, "whsec_other", { now }).ok, false);
  assert.equal(verifyStripeSignature(body, header, "whsec_test", { now: now + 301 }).ok, false);
  assert.equal(verifyStripeSignature(body, "garbage", "whsec_test", { now }).ok, false);
  assert.equal(verifyStripeSignature(body, undefined, "whsec_test", { now }).ok, false);
  // Stripe may send several v1 signatures during secret rotation: any match is enough.
  const rotated = header + ",v1=" + "0".repeat(64);
  assert.equal(verifyStripeSignature(body, rotated, "whsec_test", { now }).ok, true);
});

test("consent: only a ticked box with a valid phone and known version is a yes", () => {
  const v = CURRENT_SMS_CONSENT_VERSION;
  const yes = consentRecord(null, { asked: true, smsYes: true, version: v, phoneE164: "+18189252467", now: 100 });
  assert.deepEqual(yes.record, { v: "yes", ver: v, at: 100, phone: "+18189252467", n: 1 });
  assert.equal(consentRecord(null, { asked: true, smsYes: true, version: v, phoneE164: "", now: 1 }).record.v, "no");
  assert.equal(consentRecord(null, { asked: true, smsYes: true, version: "made-up", phoneE164: "+18189252467", now: 1 }).record.v, "no");
  // The unpublished v1 draft is never accepted as consent, though its text still resolves.
  assert.equal(consentRecord(null, { asked: true, smsYes: true, version: "2026-12-cart-v1", phoneE164: "+18189252467", now: 1 }).record.v, "no");
  assert.ok(disclosureText("2026-12-cart-v1"));
  // Not asked (old theme, staff): nothing recorded, nothing assumed.
  const notAsked = consentRecord(null, { asked: false, smsYes: true, version: v, phoneE164: "+18189252467", now: 1 });
  assert.equal(notAsked.record, null);
  assert.equal(notAsked.changed, false);
  // Re-sending the same yes keeps the ORIGINAL timestamp.
  assert.equal(consentRecord(yes.record, { asked: true, smsYes: true, version: v, phoneE164: "+18189252467", now: 999 }).changed, false);
  // Unticking after a yes is a revocation.
  const rev = consentRecord(yes.record, { asked: true, smsYes: false, version: v, phoneE164: "+18189252467", now: 200 });
  assert.equal(rev.revoked, true);
  assert.equal(rev.record.revoked_at, 200);
  // Still ticked while the number is being retyped: not a revocation, record kept.
  const editing = consentRecord(yes.record, { asked: true, smsYes: true, version: v, phoneE164: "", now: 300 });
  assert.equal(editing.revoked, false);
  assert.equal(editing.changed, false);
  assert.equal(editing.record, yes.record);
});

test("cart token is 128-bit url-safe and the link carries it", () => {
  const t = newCartToken();
  assert.match(t, TOKEN_RE);
  assert.notEqual(t, newCartToken());
  process.env.CHECKOUT_BASE_URL = "https://shop.example/pages/signup";
  assert.equal(checkoutUrl(t), "https://shop.example/pages/signup?cart=" + t);
  process.env.CHECKOUT_BASE_URL = "https://shop.example/pages/signup?utm_source=sms";
  assert.equal(checkoutUrl(t), "https://shop.example/pages/signup?utm_source=sms&cart=" + t);
});

test("prepareLead reuses a fresh token and replaces one older than 30 days", () => {
  const now = 2_000_000_000;
  const fresh = prepareLead({ [MD.token]: "A".repeat(22), [MD.cart]: JSON.stringify({ at: now - 86400, st: "open" }) }, { smsAsked: false, now });
  assert.equal(fresh.ctx.token, "A".repeat(22));
  assert.equal(fresh.updates[MD.token], undefined);
  const old = prepareLead({ [MD.token]: "A".repeat(22), [MD.cart]: JSON.stringify({ at: now - 31 * 86400, st: "open" }) }, { smsAsked: false, now });
  assert.notEqual(old.ctx.token, "A".repeat(22));
  // The old token is kept for deletion until its cart is really gone.
  assert.deepEqual(JSON.parse(old.updates[MD.cart]).pd, ["A".repeat(22)]);
  // A pending revocation survives the new token.
  const revoking = prepareLead({ [MD.token]: "B".repeat(22), [MD.cart]: JSON.stringify({ at: now - 31 * 86400, st: "revoking" }) }, { smsAsked: false, now });
  assert.equal(JSON.parse(revoking.updates[MD.cart]).st, "revoking");
});

test("metadata limit guard counts keys after the write", () => {
  const meta = Object.fromEntries(Array.from({ length: 49 }, (_, i) => ["k" + i, "v"]));
  assert.equal(fitsMetadata(meta, { new1: "x" }), true);
  assert.equal(fitsMetadata(meta, { new1: "x", new2: "y" }), false);
  assert.equal(fitsMetadata(meta, { new1: "x", new2: "y", k0: "" }), true);   // "" deletes
});

test("material signature ignores names, changes with plan/bins/phone/sms", () => {
  const a = materialSig({ plan: "monthly", bins: 2, phoneE164: "+18189252467", smsYes: true });
  assert.equal(a, materialSig({ plan: "monthly", bins: 2, phoneE164: "+18189252467", smsYes: true }));
  assert.notEqual(a, materialSig({ plan: "quarterly", bins: 2, phoneE164: "+18189252467", smsYes: true }));
  assert.notEqual(a, materialSig({ plan: "monthly", bins: 3, phoneE164: "+18189252467", smsYes: true }));
  assert.notEqual(a, materialSig({ plan: "monthly", bins: 2, phoneE164: "", smsYes: true }));
  assert.notEqual(a, materialSig({ plan: "monthly", bins: 2, phoneE164: "+18189252467", smsYes: false }));
});

test("the disclosure on the signup page matches the server-side text for its version", () => {
  const liquid = fs.readFileSync(path.join(here, "../../theme/sections/signup-flow.liquid"), "utf8");
  const block = liquid.match(/<div class="signup__sms"[\s\S]*?<\/div>/);
  assert.ok(block, "SMS consent block missing from signup-flow.liquid");
  const version = block[0].match(/data-sms-version="([^"]+)"/)[1];
  assert.ok(SMS_CONSENT_VERSIONS[version], "page shows unknown version " + version);
  assert.equal(version, CURRENT_SMS_CONSENT_VERSION, "page and server disagree on the current version");
  // Inline tags (links, spans) vanish; block tags become a space.
  const shown = block[0].replace(/<\/?(a|span)\b[^>]*>/g, "").replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, " ").trim();
  assert.equal(shown, disclosureText(version));
  // Unticked and optional.
  const box = block[0].match(/<input[^>]*id="sms-consent"[^>]*>/)[0];
  assert.ok(!/checked/.test(box) && !/required/.test(box));
});
