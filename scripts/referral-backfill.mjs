// Backfills referral codes for existing customers, and pushes them to Mailchimp.
//
// Run:
//   node --env-file=.env scripts/referral-backfill.mjs            # dry run, writes nothing
//   node --env-file=.env scripts/referral-backfill.mjs --apply    # actually writes
//   node --env-file=.env scripts/referral-backfill.mjs --apply --add-missing
//
// Customers who sign up through the site get a code at signup. This is for the
// ones who predate that, or whose code never got written.
//
// Two deliberate choices:
//
//   - It is a DRY RUN unless you pass --apply. It writes to live Stripe and a
//     live Mailchimp audience, and neither is pleasant to undo by hand.
//   - It only updates Mailchimp members who are ALREADY in the audience.
//     Adding someone to a marketing list is a consent decision rather than a
//     backfill, so --add-missing has to be asked for explicitly.

import { genReferralCode } from "../backend/lib/referral.js";

const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || "";
const MC_KEY = process.env.MAILCHIMP_API_KEY || "";
const MC_LIST = process.env.MAILCHIMP_LIST_ID || "";
const MC_DC = MC_KEY.includes("-") ? MC_KEY.split("-").pop() : "";

const APPLY = process.argv.includes("--apply");
const ADD_MISSING = process.argv.includes("--add-missing");

// The Mailchimp merge tag the code is written to. Mailchimp uppercases these
// and caps them at 10 characters.
const MERGE_TAG = process.env.MAILCHIMP_REFCODE_TAG || "REFCODE";

if (!STRIPE_KEY || !STRIPE_KEY.startsWith("sk_")) {
  console.error("Missing or invalid STRIPE_SECRET_KEY. Run with --env-file=.env");
  process.exit(1);
}

const mcReady = Boolean(MC_KEY && MC_LIST && MC_DC);

async function stripe(path, method = "GET", body) {
  const res = await fetch("https://api.stripe.com/v1/" + path, {
    method,
    headers: {
      Authorization: "Bearer " + STRIPE_KEY,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ? json.error.message : JSON.stringify(json));
  return json;
}

async function mc(path, method = "GET", body) {
  const res = await fetch("https://" + MC_DC + ".api.mailchimp.com/3.0/" + path, {
    method,
    headers: {
      Authorization: "Basic " + Buffer.from("anystring:" + MC_KEY).toString("base64"),
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(json.detail || json.title || "Mailchimp error");
    e.status = res.status;
    throw e;
  }
  return json;
}

const { createHash } = await import("node:crypto");
const emailHash = (email) =>
  createHash("md5").update(String(email).trim().toLowerCase()).digest("hex");

/** Every Stripe customer, following pagination to the end. */
async function allCustomers() {
  const out = [];
  let startingAfter = "";

  for (let guard = 0; guard < 200; guard++) {
    const page = await stripe(
      "customers?limit=100" + (startingAfter ? "&starting_after=" + startingAfter : ""),
    );
    const rows = page.data || [];
    out.push(...rows);

    if (!page.has_more || rows.length === 0) break;
    startingAfter = rows[rows.length - 1].id;
  }

  return out;
}

/** Makes sure the audience has the merge field before anything writes to it. */
async function ensureMergeField() {
  const existing = await mc("lists/" + MC_LIST + "/merge-fields?count=100");

  if ((existing.merge_fields || []).some((f) => f.tag === MERGE_TAG)) {
    return { present: true };
  }

  if (!APPLY) return { wouldCreate: true };

  await mc("lists/" + MC_LIST + "/merge-fields", "POST", {
    tag: MERGE_TAG,
    name: "Referral code",
    type: "text",
    required: false,
    public: false,
  });

  return { created: true };
}

(async () => {
  console.log(APPLY ? "APPLYING CHANGES" : "DRY RUN - nothing will be written");
  console.log("");

  const customers = await allCustomers();
  console.log("Stripe customers: " + customers.length);

  // Codes already in use, so a generated one cannot collide with them.
  const taken = new Set(
    customers
      .map((c) => (c.metadata && c.metadata.referral_code) || "")
      .filter(Boolean)
      .map((c) => c.toUpperCase()),
  );

  const missing = customers.filter((c) => !(c.metadata && c.metadata.referral_code));

  console.log("  already have a code: " + (customers.length - missing.length));
  console.log("  missing a code:      " + missing.length);
  console.log("");

  // ---- 1. Backfill Stripe ----
  const assigned = [];

  for (const customer of missing) {
    const first =
      (customer.metadata && customer.metadata.first_name) ||
      (customer.name || "").split(" ")[0] ||
      "CLEAN";

    let code = genReferralCode(first);
    for (let tries = 0; taken.has(code) && tries < 50; tries++) code = genReferralCode(first);

    if (taken.has(code)) {
      console.log("  SKIP " + (customer.email || customer.id) + " - no free code found");
      continue;
    }

    taken.add(code);
    assigned.push({ id: customer.id, email: (customer.email || "").toLowerCase(), code });

    if (APPLY) {
      await stripe("customers/" + customer.id, "POST", { "metadata[referral_code]": code });
    }

    console.log("  " + (APPLY ? "set      " : "would set") + " " + code + "  " + (customer.email || customer.id));
  }

  // ---- 2. Push every code to Mailchimp, not only the newly assigned ones ----
  // A customer whose code was set at signup may still have nothing in Mailchimp,
  // which is exactly the gap this is meant to close.
  console.log("");

  if (!mcReady) {
    console.log("Mailchimp: skipped - MAILCHIMP_API_KEY / MAILCHIMP_LIST_ID not set.");
    console.log("The codes are in Stripe; re-run with those set to push them.");
    return;
  }

  const field = await ensureMergeField();
  if (field.created) console.log("Mailchimp: created merge field " + MERGE_TAG);
  if (field.wouldCreate) console.log("Mailchimp: would create merge field " + MERGE_TAG);

  const byEmail = new Map();

  for (const customer of customers) {
    const email = (customer.email || "").toLowerCase();
    const code = (customer.metadata && customer.metadata.referral_code) || "";
    if (email && code) byEmail.set(email, code);
  }

  // The codes assigned a moment ago are not on the objects fetched earlier.
  for (const row of assigned) {
    if (row.email) byEmail.set(row.email, row.code);
  }

  let pushed = 0;
  let unchanged = 0;
  let notOnList = 0;
  let failed = 0;

  for (const [email, code] of byEmail) {
    const hash = emailHash(email);

    let member = null;
    try {
      member = await mc("lists/" + MC_LIST + "/members/" + hash + "?fields=merge_fields,status", "GET");
    } catch (e) {
      if (e.status !== 404) {
        console.log("  FAIL " + email + " - " + e.message);
        failed++;
        continue;
      }
    }

    if (!member && !ADD_MISSING) {
      notOnList++;
      continue;
    }

    if (member && member.merge_fields && member.merge_fields[MERGE_TAG] === code) {
      unchanged++;
      continue;
    }

    if (!APPLY) {
      pushed++;
      continue;
    }

    try {
      await mc("lists/" + MC_LIST + "/members/" + hash, "PUT", {
        email_address: email,
        status_if_new: "subscribed",
        merge_fields: { [MERGE_TAG]: code },
      });
      pushed++;
    } catch (e) {
      console.log("  FAIL " + email + " - " + e.message);
      failed++;
    }
  }

  console.log("");
  console.log("Mailchimp " + (APPLY ? "updated" : "would update") + ": " + pushed);
  if (unchanged) console.log("Already correct, left alone:   " + unchanged);
  if (notOnList) console.log("Not in the audience, skipped:  " + notOnList + "  (--add-missing to add them)");
  if (failed) console.log("Failed:                        " + failed);

  console.log("");
  console.log(APPLY ? "Done." : "Dry run only. Re-run with --apply to write these changes.");
})().catch((e) => {
  console.error("");
  console.error(e.message);
  process.exit(1);
});
