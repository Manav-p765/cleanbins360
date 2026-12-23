// The webhook setup script must never touch the Production endpoint from a Preview run.
// It runs as a child process with fetch stubbed: every call is printed, none leaves the machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "../../scripts/stripe-setup-webhook.mjs");
const PROD = "https://cleanbins360.vercel.app/api/webhook";
const PREVIEW = "https://cleanbins360-git-feature-x.vercel.app/api/webhook";

// Stub: logs each request as "FETCH <method> <url>" and pretends Production's endpoint exists.
const STUB = "data:text/javascript," + encodeURIComponent(`
  globalThis.fetch = async (url, init) => {
    console.log("FETCH " + ((init && init.method) || "GET") + " " + url);
    return new Response(JSON.stringify({ id: "we_new", data: [{ id: "we_prod", url: ${JSON.stringify(PROD)} }] }), { status: 200 });
  };`);

function run(args, key) {
  const r = spawnSync(process.execPath, ["--import", STUB, SCRIPT, ...args], {
    env: { ...process.env, STRIPE_SECRET_KEY: key === undefined ? "sk_test_dummy" : key }, encoding: "utf8",
  });
  const out = (r.stdout || "") + (r.stderr || "");
  return { code: r.status, out, fetches: out.split("\n").filter((l) => l.startsWith("FETCH ")) };
}

test("no URL argument: refuses, makes no request (there is no Production default)", () => {
  const r = run([]);
  assert.equal(r.code, 1);
  assert.match(r.out, /Usage/);
  assert.equal(r.fetches.length, 0);
});

test("live key: refused before any request", () => {
  const r = run([PREVIEW, "--apply"], "sk_live_dummy");
  assert.equal(r.code, 1);
  assert.match(r.out, /Refusing: live Stripe key/);
  assert.equal(r.fetches.length, 0);
});

test("preview (default): read-only, never writes", () => {
  const r = run([PREVIEW]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.fetches, ["FETCH GET https://api.stripe.com/v1/webhook_endpoints?limit=100"]);
  assert.match(r.out, /would create a new endpoint/);
});

test("--apply with the Preview URL creates a new endpoint and never updates Production's", () => {
  const r = run([PREVIEW, "--apply"]);
  assert.equal(r.code, 0);
  const writes = r.fetches.filter((l) => !l.startsWith("FETCH GET"));
  assert.deepEqual(writes, ["FETCH POST https://api.stripe.com/v1/webhook_endpoints"]);
  assert.ok(!r.out.includes("we_prod"), "touched the Production endpoint");
});

test("a bypass secret in the URL is never printed", () => {
  const r = run([PREVIEW + "?x-vercel-protection-bypass=s3cretBypassValue123"]);
  assert.equal(r.code, 0);
  assert.ok(!r.out.replace(/^FETCH .*$/gm, "").includes("s3cretBypassValue123"), r.out);
  assert.match(r.out, /x-vercel-protection-bypass=\*\*\*/);
});
