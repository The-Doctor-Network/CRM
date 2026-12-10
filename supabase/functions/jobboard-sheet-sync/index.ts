import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Copies the TDN Job Board (Google Sheet "Psych Locum Jobs") into CRM Jobs, without needing Claude.
// Same rules as the Claude Job Board task (step 6c): every live + published role is upserted by Job ID
// (source 'Email alert'); roles no longer live on the board are closed in the CRM. Never deletes anything.
// The sheet itself isn't public, so this reads it through the website's own jobs feed (Apps Script),
// which returns the live + published rows.
//   POST { secret, action: "sync" }   (cron, hourly)
//   POST { secret, action: "probe" }  -> reports what it would do, changes nothing
//   POST { secret, action: "raw" }    -> the last two rows of the feed, for checking

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SECRET = "70ae4bf19154426b20f2e1a8fc168e56d9c46653e5cb5e5d";
const FEED = "https://script.google.com/macros/s/AKfycbx6bVdfCB4bzHsafedCs0e3LaM66VW3jIccmgGiJaXSD6yRDIzmVei_-C7hFUS8Y99swg/exec?action=jobs";
const RECRUITER = "Cydney Hughes";
const RECRUITER_USER_ID = "57a75a29-58c8-493c-9b76-fd9a52913429";

function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } }); }

async function fetchFeed(): Promise<any[]> {
  const r = await fetch(FEED, { redirect: "follow" });
  const t = await r.text();
  let d: any; try { d = JSON.parse(t); } catch (_) { throw new Error("Jobs feed didn't return JSON (HTTP " + r.status + ")"); }
  if (!d.ok) throw new Error("Jobs feed error: " + (d.error || "unknown"));
  return (d.jobs || []).filter((j: any) => /^TDN-\d+/i.test(String(j.jobId || "").trim()));
}

const MONTHS: Record<string, number> = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 };
function sydneyDate(d: Date): string { return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(d); }
// dd/mm/yyyy (Australian), ISO, or an ISO timestamp -> yyyy-mm-dd. Month-only ("Feb 2027") -> last day of month when lastDay.
function toIso(v: unknown, lastDay: boolean): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m){
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const d = new Date(Date.UTC(y, +m[2] - 1, +m[1]));
    if (d.getUTCMonth() !== +m[2] - 1) return null;
    return d.toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)){ const d = new Date(s); return isNaN(+d) ? null : sydneyDate(d); }
  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/);
  if (m && lastDay && MONTHS[m[1].toLowerCase()]){
    return new Date(Date.UTC(+m[2], MONTHS[m[1].toLowerCase()], 0)).toISOString().slice(0, 10);
  }
  return null;
}
const str = (v: unknown) => String(v ?? "").trim();
const pick = (j: any, ...keys: string[]) => { for (const k of keys){ const v = str(j[k]); if (v) return v; } return ""; };

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  if (body.secret !== SECRET) return json({ error: "Not allowed" }, 403);
  const action = body.action || "sync";
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  try {
    const feed = await fetchFeed();
    if (action === "raw") return json({ count: feed.length, keys: feed[0] ? Object.keys(feed[0]) : [], last: feed.slice(-2) });
    const today = sydneyDate(new Date());
    const live = feed.map((j: any) => {
      const summary = pick(j, "shortSummary"), overview = pick(j, "overview"), details = pick(j, "roleDetails", "details");
      const desc = [summary, overview].filter(Boolean).join("\n\n") + (details ? "\n\nDetails: " + details : "");
      return {
        title: pick(j, "positionTitle") || null, specialty: pick(j, "specialty") || "Psychiatry",
        sub_specialty: pick(j, "subSpecialty", "subspecialty") || null, job_type: pick(j, "employmentType") || "Locum",
        city: pick(j, "location") || null, region: pick(j, "state").toUpperCase() || null, status: "Open",
        description: desc || null, start_date: toIso(j.startDate, false) || today, end_date: toIso(j.endDate, true),
        rate: pick(j, "salaryRate") || null, date_opened: toIso(j.dateAdded, false) || today,
        recruiter: RECRUITER, recruiter_user_id: RECRUITER_USER_ID, source: "Email alert", source_ref: str(j.jobId).toUpperCase(),
      };
    });
    // The sheet has a few duplicate Job IDs (e.g. one role listed in two states): keep the first of each.
    const seen = new Set<string>();
    const uniq = live.filter((j) => { if (seen.has(j.source_ref)) return false; seen.add(j.source_ref); return true; });
    live.length = 0; live.push(...uniq);
    const liveIds = new Set(live.map((j) => j.source_ref));
    const { data: existing, error: e0 } = await admin.from("jobs").select("id, source_ref, status").eq("source", "Email alert");
    if (e0) throw e0;
    const byRef: Record<string, any> = {}; (existing || []).forEach((j: any) => { if (j.source_ref) byRef[j.source_ref] = j; });
    const openNow = (existing || []).filter((j: any) => j.status === "Open").length;
    const toInsert = live.filter((j) => !byRef[j.source_ref]);
    const toUpdate = live.filter((j) => byRef[j.source_ref]);
    let toClose = (existing || []).filter((j: any) => j.status === "Open" && j.source_ref && !liveIds.has(j.source_ref)).map((j: any) => j.source_ref);
    // Safety: if the feed suddenly looks far too small (e.g. a Google hiccup), don't close anything this run.
    const closeHeld = toClose.length > 10 && live.length < openNow * 0.6;
    if (closeHeld) toClose = [];
    if (action === "probe"){
      return json({ feedRows: live.length, openInCrm: openNow, wouldInsert: toInsert.map((j) => j.source_ref), wouldUpdate: toUpdate.length,
        wouldClose: toClose, closeHeld, sample: live.slice(-2) });
    }
    let inserted = 0, updated = 0, closedN = 0; const errors: string[] = [];
    if (toInsert.length){
      const { error } = await admin.from("jobs").insert(toInsert);
      if (error) errors.push("insert: " + error.message); else inserted = toInsert.length;
    }
    for (const j of toUpdate){
      const cur = byRef[j.source_ref];
      const patch: any = { ...j };
      for (const k of ["source_ref", "recruiter", "recruiter_user_id", "date_opened", "source"]) delete patch[k];
      if (["Filled", "Cancelled", "On Hold"].includes(cur.status)) delete patch.status;
      const { error } = await admin.from("jobs").update(patch).eq("id", cur.id);
      if (error) errors.push(j.source_ref + ": " + error.message); else updated++;
    }
    if (toClose.length){
      const { error } = await admin.from("jobs").update({ status: "Closed" }).eq("source", "Email alert").in("source_ref", toClose).eq("status", "Open");
      if (error) errors.push("close: " + error.message); else closedN = toClose.length;
    }
    return json({ ok: errors.length === 0, feedRows: live.length, inserted, insertedIds: toInsert.map((j) => j.source_ref), updated, closed: closedN, closedIds: toClose, closeHeld, errors });
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
