// Live Workiz API (v1). Read-only. The token is part of the URL path; the secret isn't needed
// for reads but is accepted. When WORKIZ_API_KEY isn't set, callers fall back to the static
// snapshot in workiz-data.js, so nothing breaks without the key.
import { skipInTestMode } from "./env.js";

const BASE = "https://api.workiz.com/api/v1";

export function workizConfigured() {
  if (!String(process.env.WORKIZ_API_KEY || "").trim()) return false;
  return !skipInTestMode("workiz");
}

async function workizGet(path, params = {}) {
  const token = String(process.env.WORKIZ_API_KEY || "").trim();
  if (!token) throw new Error("WORKIZ_API_KEY is not set.");
  const qs = new URLSearchParams(params).toString();
  const url = `${BASE}/${token}/${path}/` + (qs ? "?" + qs : "");
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`Workiz ${path}: unexpected response (HTTP ${res.status}).`); }
  if (!res.ok || json.flag === false) throw new Error(`Workiz ${path}: ${json.msg || json.error || "HTTP " + res.status}.`);
  return json;
}

// Fetch a list endpoint across pages, within a time/record budget.
async function fetchAll(path, params, { max = 20, records = 100 } = {}) {
  const out = [];
  for (let page = 0; page < max; page++) {
    // Workiz's `offset` is a PAGE NUMBER, not a record offset: offset=1 returns records
    // 101-200. Sending page * records asked for page 100, which comes back empty, so every
    // caller silently saw only the first 100 records and stopped. `records` caps at 100.
    const json = await workizGet(path, { ...params, offset: page, records });
    const data = json.data || [];
    out.push(...data);
    if (!json.has_more || !data.length) break;
  }
  return out;
}

const PLAN_WORDS = [
  [/bi[-\s]?annual/i, "biannual"],
  [/bi[-\s]?monthly/i, "bimonthly"],
  [/quarterly/i, "quarterly"],
  [/monthly/i, "monthly"],
  [/on[-\s]?demand/i, "ondemand"],
];
function planFromType(t) { const s = String(t || ""); for (const [re, p] of PLAN_WORDS) if (re.test(s)) return p; return ""; }
function binsFromType(t) { const m = String(t || "").match(/(\d+)\s*bins?/i); return m ? parseInt(m[1], 10) : 0; }
const isCleaning = (t) => /trash bin cleaning/i.test(String(t || ""));
const isCanceled = (s) => /cancel/i.test(String(s || ""));
// Workiz marks brand-new, unscheduled work as "Submitted"; anything else on a job is real work.
const isScheduledStatus = (s) => !!s && !isCanceled(s) && !/^submitted$/i.test(String(s).trim());
const dayOf = (j) => { const d = String(j.trash_pick_up_day || "").trim(); return /^(mon|tue|wed|thu|fri|sat|sun)/i.test(d) ? d : ""; };
const jobTime = (j) => Date.parse(j.JobDateTime || j.CreatedDate || "") || 0;

// email (lowercased) -> { b, d, a, z, p, inWorkiz, scheduled, lead, status, name }
// Built from the customer's most recent non-cancelled trash-bin-cleaning job.
export async function workizByEmail(opts = {}) {
  const sinceDays = opts.sinceDays || 60;
  const start = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);
  const [jobs, leads] = await Promise.all([
    fetchAll("job/all", { start_date: start, only_open: "false" }, { max: opts.maxPages || 20 }),
    fetchAll("lead/all", {}, { max: 5 }).catch(() => []),
  ]);
  const map = new Map();
  for (const j of jobs) {
    const email = String(j.Email || "").trim().toLowerCase();
    if (!email || !isCleaning(j.JobType)) continue;
    const prev = map.get(email);
    const t = jobTime(j);
    const scheduled = isScheduledStatus(j.Status);
    const entry = prev || { b: 0, d: "", a: "", z: "", p: "", inWorkiz: true, scheduled: false, lead: false, status: "", _t: -1 };
    entry.inWorkiz = true;
    if (scheduled) entry.scheduled = true;
    if (!isCanceled(j.Status) && t >= entry._t) {
      // most recent live job wins for the route/plan details
      entry._t = t;
      entry.b = binsFromType(j.JobType) || entry.b;
      entry.d = dayOf(j) || entry.d;
      entry.p = planFromType(j.JobType) || entry.p;
      entry.status = j.Status || entry.status;
      entry.name = [j.FirstName, j.LastName].filter(Boolean).join(" ") || entry.name;
      const addr = String(j.Address || "").trim();
      if (addr) {
        entry.a = [addr, [j.City, j.State, j.PostalCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
        entry.z = String(j.PostalCode || "").trim() || entry.z;
      }
    }
    map.set(email, entry);
  }
  for (const l of leads) {
    const email = String(l.Email || "").trim().toLowerCase();
    if (!email) continue;
    if (!map.has(email)) map.set(email, { b: binsFromType(l.JobType) || 0, d: "", a: "", z: "", p: planFromType(l.JobType) || "", inWorkiz: true, scheduled: false, lead: true, status: "Lead", name: [l.FirstName, l.LastName].filter(Boolean).join(" ") });
    else map.get(email).lead = true;
  }
  for (const e of map.values()) delete e._t;
  return map;
}
