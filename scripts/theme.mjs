#!/usr/bin/env node
// Runs Shopify CLI theme commands against the store using the Admin API token
// from a local env file. Nothing secret lives in this script or in git.
//
//   node scripts/theme.mjs list
//   node scripts/theme.mjs pull  --theme 190626463844 --path ../tmp/live
//   node scripts/theme.mjs push  --unpublished --theme "CB360 PREVIEW - <name>"
//   node scripts/theme.mjs push  --live          (asks Shopify CLI to confirm)
//
// Reads SHOPIFY_STORE and SHOPIFY_ADMIN_TOKEN from handover.env or .env at the
// repo root (both gitignored). --path defaults to ./theme.
import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadEnv() {
  const out = {};
  for (const name of ["handover.env", ".env"]) {
    const p = join(root, name);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in out)) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return out;
}

const env = loadEnv();
const store = process.env.SHOPIFY_STORE || env.SHOPIFY_STORE;
const token = process.env.SHOPIFY_CLI_THEME_TOKEN || process.env.SHOPIFY_ADMIN_TOKEN || env.SHOPIFY_ADMIN_TOKEN;
if (!store || !token) {
  console.error("Missing SHOPIFY_STORE or SHOPIFY_ADMIN_TOKEN (put them in handover.env or .env).");
  process.exit(1);
}

const args = process.argv.slice(2);
if (!args.length) {
  console.error("Usage: node scripts/theme.mjs <list|pull|push|dev|check|...> [flags]");
  process.exit(1);
}
// Commands that work on local files default to the repo's theme folder.
const needsPath = ["pull", "push", "dev", "check", "package", "share"].includes(args[0]);
if (needsPath && !args.includes("--path")) args.push("--path", join(root, "theme"));

// On Windows the command runs through a shell, which splits on spaces: quote any argument
// that has one (theme names like "CB360 PREVIEW - ...").
const quoted = process.platform === "win32" ? args.map((a) => (/[\s&|<>^()]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a)) : args;
const child = spawn("shopify", ["theme", ...quoted], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, SHOPIFY_FLAG_STORE: store, SHOPIFY_CLI_THEME_TOKEN: token },
});
child.on("exit", (code) => process.exit(code ?? 1));
