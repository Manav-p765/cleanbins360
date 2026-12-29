import crypto from "node:crypto";

// Direct Mailchimp Marketing API — used by the email-capture popup so a subscriber is
// added the moment they enter their email (the Zapier flow only fires on a paid signup).
//
// Needs two Vercel env vars:
//   MAILCHIMP_API_KEY   e.g. 0123abcd...-us19   (the data-centre is the bit after the dash)
//   MAILCHIMP_LIST_ID   the audience id
// If either is missing this no-ops cleanly, so the popup still works (the customer still
// gets their code) — they just won't be added to the list until the keys are set.

const KEY = process.env.MAILCHIMP_API_KEY || "";
const LIST = process.env.MAILCHIMP_LIST_ID || "";
const DC = KEY.includes("-") ? KEY.split("-").pop() : "";

export function mailchimpReady() { return Boolean(KEY && LIST && DC); }

function authHeader() {
  return "Basic " + Buffer.from("anystring:" + KEY).toString("base64");
}
async function mc(path, method, body) {
  const res = await fetch("https://" + DC + ".api.mailchimp.com/3.0/" + path, {
    method,
    headers: { Authorization: authHeader(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(json.detail || "Mailchimp error"); e.status = res.status; throw e; }
  return json;
}

// ---- Read-only helpers (used by the admin Mailchimp audit) ----

// Every member of the audience, with their current tags. Read-only, paginated.
// Returns [{ email, status, tags: [names], fname, lname }].
export async function listMailchimpMembers() {
  if (!mailchimpReady()) return [];
  const out = [];
  const fields = "members.email_address,members.status,members.tags,members.merge_fields,total_items";
  for (let offset = 0, guard = 0; guard < 60; guard++) {
    const page = await mc("lists/" + LIST + "/members?count=1000&offset=" + offset +
      "&fields=" + encodeURIComponent(fields), "GET");
    const rows = page.members || [];
    for (const m of rows) {
      out.push({
        email: String(m.email_address || "").trim().toLowerCase(),
        status: m.status || "",
        tags: (m.tags || []).map((t) => t.name).filter(Boolean),
        fname: (m.merge_fields && m.merge_fields.FNAME) || "",
        lname: (m.merge_fields && m.merge_fields.LNAME) || "",
        merge: m.merge_fields || {},
      });
    }
    offset += rows.length;
    if (!rows.length || offset >= (page.total_items || 0)) break;
  }
  return out;
}

// Add and/or remove tags on ONE existing member.
//
// Deliberately narrow: this only ever posts to the /tags endpoint, which cannot change a
// member's subscription status and cannot delete them. It will not create a member either —
// an unknown email throws 404 and is reported, never silently subscribed. Nobody is
// unsubscribed, archived or deleted by this function.
export async function setMailchimpTags(email, add, remove) {
  if (!mailchimpReady()) return { skipped: true };
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return { skipped: true };
  const tags = []
    .concat((add || []).filter(Boolean).map((name) => ({ name, status: "active" })))
    .concat((remove || []).filter(Boolean).map((name) => ({ name, status: "inactive" })));
  if (!tags.length) return { ok: true, noop: true };
  const hash = crypto.createHash("md5").update(clean).digest("hex");
  await mc("lists/" + LIST + "/members/" + hash + "/tags", "POST", { tags });
  return { ok: true, changed: tags.length };
}

// Emails greet people by FNAME, so it must hold the first name only. People do type their full
// name into the first-name box (or into both). Only fixes what is certain: a first name that
// merely has two words ("Mary Ann") is left as it is.
export function splitNames(first, last) {
  const tidy = (v) => String(v || "").trim().replace(/\s+/g, " ");
  let f = tidy(first), l = tidy(last);
  const same = f.toLowerCase() === l.toLowerCase();
  if ((!f || same) && l.includes(" ")) { const i = l.indexOf(" "); f = l.slice(0, i); l = l.slice(i + 1); }
  else if (l && f.toLowerCase().endsWith(" " + l.toLowerCase())) f = f.slice(0, -l.length).trim();
  return { first: f, last: l };
}

// Upsert the subscriber (never overwrites an existing "subscribed" status), set merge
// fields (name/phone/address), then add tags. mergeFields is optional.
export async function subscribeToMailchimp(email, tags, mergeFields) {
  if (!mailchimpReady()) return { skipped: true };
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return { skipped: true };
  const hash = crypto.createHash("md5").update(clean).digest("hex");

  const body = { email_address: clean, status_if_new: "subscribed" };
  const hasMerge = mergeFields && Object.keys(mergeFields).length;
  if (hasMerge) {
    body.merge_fields = Object.assign({}, mergeFields);
    if (mergeFields.LNAME) {
      const n = splitNames(mergeFields.FNAME, mergeFields.LNAME);
      Object.assign(body.merge_fields, { FNAME: n.first, LNAME: n.last });
    }
  }
  try {
    await mc("lists/" + LIST + "/members/" + hash, "PUT", body);
  } catch (e) {
    // A merge field that doesn't exist in the audience yet (e.g. REFCODE before the
    // backfill has created it) makes Mailchimp reject the whole write — which would
    // also cost us the tags below, and the tags drive the segments. Retry without the
    // merge fields so the member and their tags always land.
    if (!hasMerge) throw e;
    delete body.merge_fields;
    await mc("lists/" + LIST + "/members/" + hash, "PUT", body);
  }

  const list = (tags || []).filter(Boolean);
  if (list.length) {
    await mc("lists/" + LIST + "/members/" + hash + "/tags", "POST", {
      tags: list.map((name) => ({ name, status: "active" })),
    });
  }
  return { ok: true };
}

// ---- Segment rules: ONE definition, shared by the dashboard sync and the Stripe webhook ----
//   tag "Customer"  = has a LIVE recurring subscription  -> the current-customer emails
//   no "Customer"   = prospect, on-demand or cancelled   -> everyone else
// On-demand buyers deliberately don't carry "Customer"; the owner groups them with prospects.
export const PLAN_TAG = { monthly: "Monthly", bimonthly: "Bi-Monthly", quarterly: "Quarterly", biannual: "Bi-Annual", ondemand: "On Demand" };

// The ONLY tags we ever remove. Anything the owner created by hand in Mailchimp is untouchable.
export const MANAGED_TAGS = ["Customer", "Former Customer", "Monthly", "Bi-Monthly", "Quarterly", "Bi-Annual", "On Demand"];

export function desiredTags(t) {
  if (!t) return { add: [], drop: [] };
  if (t.kind === "recurring") {
    const tag = PLAN_TAG[t.plan];
    return { add: ["Customer"].concat(tag ? [tag] : []), drop: ["Former Customer"] };
  }
  if (t.kind === "ondemand") return { add: ["On Demand"], drop: ["Customer"] };
  return { add: ["Former Customer"], drop: ["Customer"] };   // cancelled
}

// What to add and remove for one member. With no Stripe truth there is nothing to go on, so
// nothing changes (never strip tags on a guess).
export function tagDiff(memberTags, truth) {
  if (!truth) return { add: [], remove: [] };
  const want = desiredTags(truth);
  const has = new Set(memberTags || []);
  const keep = new Set(want.add);
  return {
    add: want.add.filter((x) => !has.has(x)),
    remove: (memberTags || []).filter((x) => MANAGED_TAGS.includes(x) && !keep.has(x)),
  };
}

// One member's status and tags, or null if they aren't in the audience.
export async function getMailchimpMember(email) {
  if (!mailchimpReady()) return null;
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return null;
  const hash = crypto.createHash("md5").update(clean).digest("hex");
  try {
    const m = await mc("lists/" + LIST + "/members/" + hash + "?fields=status,tags", "GET");
    return { status: m.status || "", tags: (m.tags || []).map((t) => t.name).filter(Boolean) };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// ---- Referral code merge field --------------------------------------------------------
// The campaign merges each customer's own code, so the audience needs a merge field and
// every member needs their value in it.

export const REFCODE_TAG = process.env.MAILCHIMP_REFCODE_TAG || "REFCODE";

// Create the merge field if the audience doesn't have it yet. Safe to call repeatedly.
export async function ensureMergeField(tag, label) {
  if (!mailchimpReady()) return { skipped: true };
  const t = tag || REFCODE_TAG;
  const res = await mc("lists/" + LIST + "/merge-fields?count=200&fields=merge_fields.tag", "GET");
  if ((res.merge_fields || []).some((f) => f.tag === t)) return { existed: true, tag: t };
  await mc("lists/" + LIST + "/merge-fields", "POST", { tag: t, name: label || "Referral code", type: "text", public: false });
  return { created: true, tag: t };
}

// Write one member's merge field. PATCH deliberately: it updates someone already in the
// audience and 404s otherwise, so a backfill never adds anyone to a marketing list.
export async function setMemberMergeField(email, tag, value) {
  if (!mailchimpReady()) return { skipped: true };
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return { skipped: true };
  const hash = crypto.createHash("md5").update(clean).digest("hex");
  try {
    await mc("lists/" + LIST + "/members/" + hash, "PATCH", { merge_fields: { [tag || REFCODE_TAG]: value } });
    return { ok: true };
  } catch (e) {
    if (/404/.test(String(e && e.message)) || (e && e.status === 404)) return { notInAudience: true };
    throw e;
  }
}

// Write several merge fields on ONE existing member. PATCH, so like setMemberMergeField it
// can't add anyone. Validation of other required fields (address etc.) is skipped, because a
// blank one there shouldn't stop these from saving.
export async function setMemberMergeFields(email, fields) {
  if (!mailchimpReady()) return { skipped: true };
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return { skipped: true };
  const hash = crypto.createHash("md5").update(clean).digest("hex");
  try {
    await mc("lists/" + LIST + "/members/" + hash + "?skip_merge_validation=true", "PATCH", { merge_fields: fields });
    return { ok: true };
  } catch (e) {
    if (e.status === 404) return { notInAudience: true };
    throw e;
  }
}
