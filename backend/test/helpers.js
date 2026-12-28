import crypto from "node:crypto";
// Test doubles for everything the backend talks to over fetch: Stripe, Mailchimp, Upstash,
// Shopify. Each has small in-memory state and every call is recorded, so a test can assert
// exactly what was (or wasn't) sent. Nothing here ever reaches the network.
import { Readable } from "node:stream";

export const MC_HOST = "api.mailchimp.com";

// Base env for every test file. Set BEFORE the handlers are imported, because some existing
// modules read env at import time.
export function baseEnv(extra) {
  Object.assign(process.env, {
    STRIPE_SECRET_KEY: "sk_test_dummy",
    VERCEL_ENV: "production",   // plain Upstash keys; test-mode.test.js covers the Preview prefix
    MAILCHIMP_API_KEY: "abc123-us19",
    MAILCHIMP_LIST_ID: "aud_legacy",
    MAILCHIMP_AUDIENCE_ID: "aud_test",
    MAILCHIMP_STORE_ID: "cb360-test",
    MAILCHIMP_CART_SYNC_ENABLED: "true",
    MAILCHIMP_RETRY_BASE_MS: "1",
    MAILCHIMP_TIMEOUT_MS: "200",
    CHECKOUT_BASE_URL: "https://shop.example/pages/signup",
    SITE_ORIGIN: "https://shop.example",
  }, extra || {});
  delete process.env.MAILCHIMP_TEST_ALLOWLIST;
  delete process.env.MAILCHIMP_SMS_CONSENT_STATUS;
}

// ---- Form decoding for Stripe's bracket encoding: metadata[plan]=x -> {metadata:{plan:"x"}} ----
function decodeForm(text) {
  const out = {};
  for (const [k, v] of new URLSearchParams(text || "")) {
    const parts = k.replace(/\]/g, "").split("[");
    let o = out;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) o[p] = v;
      else o = o[p] = o[p] || {};
    });
  }
  return out;
}

export function createWorld() {
  const calls = [];
  const stripe = { customers: {}, events: {}, nextId: 1, paymentIntents: [], subscriptions: [] };
  const mc = { carts: {}, contacts: [], people: [], fail: null, hang: false };   // fail: { status, times }
  const kv = {};
  const opts = { upstash: false };

  function json(status, body, headers) {
    return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), { status, headers: Object.assign({ "Content-Type": "application/json" }, headers || {}) });
  }

  function mergeMeta(c, md) {
    for (const [k, v] of Object.entries(md || {})) { if (v === "") delete c.metadata[k]; else c.metadata[k] = String(v); }
  }

  function stripeRoute(method, path, body) {
    const [p, qs] = path.split("?");
    const q = new URLSearchParams(qs || "");
    const f = decodeForm(body);
    if (method === "GET" && p === "customers") {
      const email = q.get("email");
      return json(200, { data: Object.values(stripe.customers).filter((c) => c.email === email) });
    }
    if (method === "GET" && p === "customers/search") {
      const query = q.get("query") || "";
      let m = query.match(/metadata\['([^']+)'\]:'([^']*)'/);
      if (m) return json(200, { data: Object.values(stripe.customers).filter((c) => c.metadata[m[1]] === m[2]) });
      m = query.match(/email:'([^']*)'/);
      if (m) return json(200, { data: Object.values(stripe.customers).filter((c) => (c.email || "").toLowerCase() === m[1]) });
      return json(200, { data: [] });
    }
    if (method === "POST" && p === "customers") {
      const id = "cus_" + (stripe.nextId++);
      const c = { id, email: f.email, name: f.name || "", metadata: {}, balance: 0 };
      mergeMeta(c, f.metadata);
      stripe.customers[id] = c;
      return json(200, c);
    }
    let m = p.match(/^customers\/(cus_\w+)$/);
    if (m) {
      const c = stripe.customers[m[1]];
      if (!c) return json(404, { error: { message: "No such customer" } });
      if (method === "POST") {
        mergeMeta(c, f.metadata);
        if (f.email) c.email = f.email;
        if (f.name) c.name = f.name;
      }
      return json(200, c);
    }
    m = p.match(/^events\/(evt_\w+)$/);
    if (m) return stripe.events[m[1]] ? json(200, stripe.events[m[1]]) : json(404, { error: { message: "No such event" } });
    if (/^payment_methods\/.+\/attach$/.test(p)) return json(200, { id: "pm_x" });
    if (method === "POST" && p === "payment_intents") {
      const pi = { id: "pi_" + (stripe.nextId++), status: "succeeded", amount: Number(f.amount), metadata: f.metadata || {}, customer: f.customer };
      stripe.paymentIntents.push(pi);
      return json(200, pi);
    }
    if (method === "POST" && p === "subscriptions") {
      const s = { id: "sub_" + (stripe.nextId++), billing_cycle_anchor: Math.floor(Date.now() / 1000) + 86400, metadata: f.metadata || {} };
      stripe.subscriptions.push(s);
      return json(200, s);
    }
    if (p === "promotion_codes") return json(200, { data: [] });
    if (p === "products") return json(200, { data: [] });
    return json(404, { error: { message: "unmocked stripe " + method + " " + p } });
  }

  const hash = (alg, s) => crypto.createHash(alg).update(s).digest("hex");
  const EFFECTIVE = { confirmed: "subscribed", consented: "pending", denied: "unsubscribed", unknown: "nonsubscribed" };
  function addPerson(x) {
    const y = Object.assign({ id: "contact_" + (mc.people.length + 1), tags: [] }, x);
    mc.people.push(y);
    return y;
  }
  const channel = (c) => ({ marketing_consent: { status: c }, effective_subscription_status: { value: EFFECTIVE[c] } });
  const contactJson = (x) => ({ id: x.id, email_channel: { email: x.email, ...channel(x.emailConsent) },
    ...(x.phone ? { sms_channel: { sms_phone: x.phone, ...channel(x.smsConsent) } } : {}) });

  async function mailchimpRoute(method, path, body, signal) {
    if (mc.hang) {
      return new Promise((resolve, reject) => {
        signal && signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
      });
    }
    if (mc.fail && mc.fail.times > 0) { mc.fail.times--; return json(mc.fail.status, { title: "Mocked failure", status: mc.fail.status, detail: "x" }); }
    const b = body ? JSON.parse(body) : null;
    const p = path.split("?")[0];
    // Contacts: `people` is the audience, `contacts` every write body that was accepted.
    if (/^audiences\/[^/]+\/contacts$/.test(p) && method === "POST") {
      if (!b.email_channel.marketing_consent) return json(400, { title: "Bad Request", detail: "Missing required property: email_channel.marketing_consent" });
      const { email, marketing_consent } = b.email_channel;
      if (mc.people.some((x) => x.email === email || (x.phone && x.phone === b.sms_channel.sms_phone))) return json(400, { title: "Contact Exists" });
      const x = addPerson({ email, emailConsent: marketing_consent.status, phone: b.sms_channel.sms_phone, smsConsent: b.sms_channel.marketing_consent.status, tags: b.tags });
      mc.contacts.push(b);
      return json(200, contactJson(x));
    }
    const cm = p.match(/^audiences\/[^/]+\/contacts\/([^/]+)$/);
    if (cm) {
      const key = decodeURIComponent(cm[1]);
      const x = mc.people.find((y) => method === "GET"
        ? key === "email:" + hash("md5", y.email) || (y.phone && key === "sms:" + hash("sha256", y.phone)) : y.id === key);
      if (!x) return json(404, { title: "Resource Not Found", status: 404 });
      if (method === "PATCH") {
        const ec = b.email_channel && b.email_channel.marketing_consent;
        if (ec) x.emailConsent = ec.status;
        if (b.sms_channel) { x.phone = b.sms_channel.sms_phone; x.smsConsent = b.sms_channel.marketing_consent.status; }
        x.tags = [...new Set([...x.tags, ...(b.tags || [])])];
        mc.contacts.push(b);
      }
      return json(200, contactJson(x));
    }
    if (/^lists\/[^/]+\/members\/[^/]+\/tags$/.test(p)) return json(204);
    let m = p.match(/^ecommerce\/stores\/[^/]+\/carts$/);
    if (m && method === "POST") {
      mc.carts[b.id] = JSON.parse(JSON.stringify(b));
      // Like Mailchimp: a cart for an unknown email creates a non-subscribed contact.
      if (!mc.people.some((x) => x.email === b.customer.email_address)) addPerson({ email: b.customer.email_address, emailConsent: "unknown" });
      return json(200, b);
    }
    m = p.match(/^ecommerce\/stores\/[^/]+\/carts\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const cart = mc.carts[id];
      if (!cart) return json(404, { title: "Resource Not Found", status: 404 });
      if (method === "GET") return json(200, cart);
      if (method === "PATCH") { Object.assign(cart, b); return json(200, cart); }
      if (method === "DELETE") { delete mc.carts[id]; return json(204); }
    }
    m = p.match(/^ecommerce\/stores\/[^/]+\/carts\/([^/]+)\/lines\/([^/]+)$/);
    if (m) {
      const cart = mc.carts[decodeURIComponent(m[1])];
      const line = cart && cart.lines.find((l) => l.id === m[2]);
      if (!line) return json(404, { title: "Resource Not Found", status: 404 });
      Object.assign(line, b);
      return json(200, line);
    }
    m = p.match(/^ecommerce\/stores\/[^/]+\/carts\/([^/]+)\/lines$/);
    if (m && method === "POST") { mc.carts[decodeURIComponent(m[1])].lines.push(b); return json(200, b); }
    return json(404, { title: "unmocked mailchimp " + method + " " + p });
  }

  function upstashRoute(url, init) {
    const u = new URL(url);
    if (init.method === "POST" && (u.pathname === "/" || u.pathname === "")) {
      const [cmd, key, val, ...rest] = JSON.parse(init.body);
      if (cmd === "SET") {
        if (rest.includes("NX") && kv[key] !== undefined) return json(200, { result: null });
        kv[key] = val; return json(200, { result: "OK" });
      }
      if (cmd === "GET") return json(200, { result: kv[key] === undefined ? null : kv[key] });
      if (cmd === "DEL") { delete kv[key]; return json(200, { result: 1 }); }
    }
    const incr = u.pathname.match(/^\/incr\/(.+)$/);
    if (incr) { const k = decodeURIComponent(incr[1]); kv[k] = (Number(kv[k]) || 0) + 1; return json(200, { result: kv[k] }); }
    if (/^\/expire\//.test(u.pathname)) return json(200, { result: 1 });
    return json(404, {});
  }

  async function fakeFetch(input, init) {
    init = init || {};
    const url = String(input);
    const method = (init.method || "GET").toUpperCase();
    const call = { method, url, body: init.body || null };
    calls.push(call);
    if (url.startsWith("https://api.stripe.com/v1/")) return stripeRoute(method, url.slice("https://api.stripe.com/v1/".length), init.body);
    if (url.includes("." + MC_HOST + "/3.0/")) return mailchimpRoute(method, url.split("/3.0/")[1], init.body, init.signal);
    if (opts.upstash && url.startsWith("https://upstash.test")) return upstashRoute(url, init);
    return json(500, { error: "offline in tests" });   // Shopify, Google, Resend: unavailable
  }

  return {
    addPerson, calls, stripe, mc, kv, opts, fetch: fakeFetch,
    mcCalls: () => calls.filter((c) => c.url.includes(MC_HOST)),
    stripeCalls: () => calls.filter((c) => c.url.startsWith("https://api.stripe.com/")),
    addCustomer(c) {
      const id = c.id || "cus_" + (stripe.nextId++);
      stripe.customers[id] = Object.assign({ id, balance: 0, name: "" }, c, { metadata: Object.assign({}, c.metadata || {}) });
      return stripe.customers[id];
    },
  };
}

export function install(world) {
  globalThis.fetch = world.fetch;
}

// Captures log lines (the JSON ones from lib/log.js) instead of printing them.
export function captureLogs() {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"]) console[k] = (...a) => lines.push(a.map(String).join(" "));
  return { lines, events: () => lines.map((l) => { try { return JSON.parse(l); } catch (e) { return { raw: l }; } }), restore: () => Object.assign(console, orig) };
}

export function mkRes() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => res;
  res.setHeader = (k, v) => { res.headers[k] = v; };
  return res;
}

export function mkReq({ method = "POST", body, headers = {} } = {}) {
  return { method, body, headers: Object.assign({ "x-forwarded-for": "203.0.113.7" }, headers), socket: {} };
}

// A request whose body is only available as a raw stream, like Vercel with bodyParser off.
export function mkRawReq(raw, headers) {
  const r = Readable.from([Buffer.from(raw)]);
  r.method = "POST";
  r.headers = Object.assign({ "x-forwarded-for": "203.0.113.7" }, headers || {});
  r.socket = {};
  return r;
}
