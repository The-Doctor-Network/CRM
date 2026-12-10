import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Job match alerts, run by the CRM itself (no Claude needed).
// Every new Open job in CRM Jobs (from the Job Board sync or added by hand) is checked once against:
//   1. every doctor in Active Doctors (rules A sub-specialty, B location, C dates; grade must fit), and
//   2. the standing alerts in job_alert_watches (e.g. Sydney CAMHS for Dr Dani).
// Matches are emailed to Cydney as "TASK:" emails, same as the Claude Job Board task used to send.
// Doctors are never emailed. Each job is processed once (job_alert_processed) and each send has an idempotency key.
//   POST { secret, action: "run" }               (cron, every 15 min)
//   POST { secret, action: "preview", jobIds? }  -> what would be sent, sends nothing, marks nothing

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// The marketing subdomain (mail.thedoctornetwork.com.au) needs the full-access key; the CRM sending key is limited to the main domain.
const RESEND_API_KEY = Deno.env.get("RESEND_FULL_API_KEY") || Deno.env.get("RESEND_API_KEY")!;
const SECRET = "70ae4bf19154426b20f2e1a8fc168e56d9c46653e5cb5e5d";
const FROM = "The Doctor Network <hello@mail.thedoctornetwork.com.au>";
const TO = ["cydney@thedoctornetwork.com.au"];
const DAY = 86400000;

function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } }); }
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const low = (s: unknown) => String(s ?? "").toLowerCase();
function sydneyToday(): string { return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date()); }
const ms = (iso: string) => Date.parse(iso + "T00:00:00Z");
function au(iso: string | null){ if (!iso) return ""; const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; }
function auShort(iso: string | null){ if (!iso) return ""; const [, m, d] = iso.split("-"); return `${d}/${m}`; }

// ---------- sub-specialties ----------
const SUBS = {
  older: "Older Persons Psychiatry", camhs: "Child & Adolescent Psychiatry", forensic: "Forensic Psychiatry",
  cl: "Consultation-Liaison Psychiatry", addiction: "Addiction / Drug & Alcohol Psychiatry", community: "Community Psychiatry",
  rehab: "Rehabilitation & Neuropsychiatry", adult: "General Adult Psychiatry",
};
// A doctor's label ("Old Age", "CAMHS", ...) -> canonical sub-specialty
function canonSub(label: string): string | null {
  const s = low(label);
  if (!s.trim()) return null;
  if (/old age|older|psychogeriatric|geriatric/.test(s)) return SUBS.older;
  if (/child|adolescent|camhs|cymhs|youth|perinatal|infant|paediatric/.test(s)) return SUBS.camhs;
  if (/forensic/.test(s)) return SUBS.forensic;
  if (/consultation|liaison|^cl$|\bcl\b/.test(s)) return SUBS.cl;
  if (/addiction|drug|alcohol|\baod\b/.test(s)) return SUBS.addiction;
  if (/community/.test(s)) return SUBS.community;
  if (/rehab|neuropsych/.test(s)) return SUBS.rehab;
  if (/general adult|^adult|general/.test(s)) return SUBS.adult;
  return null;
}
// The sub-specialties a job counts as: its own sub-specialty plus keywords in its title / description
function jobSubs(j: any): Set<string> {
  const out = new Set<string>();
  const own = canonSub(j.sub_specialty || ""); if (own) out.add(own);
  const t = low(j.title), all = t + " " + low(j.description);
  if (/older person|old age|older adult|psychogeriatric|geriatric|aged care/.test(all)) out.add(SUBS.older);
  if (/camhs|cymhs|child|adolescent|youth|infant|paediatric|perinatal/.test(all)) out.add(SUBS.camhs);
  if (/forensic|prison|custodial|secure unit/.test(all)) out.add(SUBS.forensic);
  if (/consultation[- ]liaison|consultation liaison|\bcl\b|c-l psychiatry/.test(all)) out.add(SUBS.cl);
  if (/addiction|drug (and|&) alcohol|\baod\b|alcohol and other drug/.test(all)) out.add(SUBS.addiction);
  if (/community/.test(t)) out.add(SUBS.community);
  if (/rehabilitation|neuropsychiatr/.test(all)) out.add(SUBS.rehab);
  return out;
}

// ---------- places ----------
const STATES: Record<string, string> = { nsw: "NSW", "new south wales": "NSW", vic: "VIC", victoria: "VIC", qld: "QLD", queensland: "QLD",
  wa: "WA", "western australia": "WA", sa: "SA", "south australia": "SA", tas: "TAS", tasmania: "TAS", nt: "NT", "northern territory": "NT",
  act: "ACT", "australian capital territory": "ACT" };
const METROS: Record<string, { state: string, places: string[], borderline?: string[] }> = {
  sydney: { state: "NSW", places: ["sydney", "westmead", "parramatta", "cumberland", "liverpool", "campbelltown", "macarthur", "penrith", "nepean", "blacktown",
    "hornsby", "concord", "st leonards", "royal north shore", "camperdown", "rpa", "sutherland", "randwick", "prince of wales", "granville", "kogarah",
    "st george", "bankstown", "darlinghurst", "st vincent", "ryde", "auburn", "manly", "chatswood", "mount druitt", "fairfield", "redfern", "northern beaches"],
    borderline: ["central coast", "gosford", "wyong", "wollongong", "illawarra", "shellharbour", "blue mountains", "katoomba"] },
  melbourne: { state: "VIC", places: ["melbourne", "hoppers crossing", "werribee", "frankston", "dandenong", "box hill", "footscray", "sunshine", "heidelberg",
    "parkville", "clayton", "epping", "broadmeadows", "mornington", "craigieburn", "ringwood", "st albans"] },
  brisbane: { state: "QLD", places: ["brisbane", "ipswich", "caboolture", "logan", "redcliffe", "chermside", "herston", "princess alexandra", "redland", "prince charles", "metro north", "metro south"] },
  perth: { state: "WA", places: ["perth", "fremantle", "armadale", "rockingham", "joondalup", "mount lawley", "midland", "bentley", "murdoch", "fiona stanley",
    "cannington", "gosnells", "kelmscott", "jandakot", "thornlie", "osborne park", "subiaco", "nedlands", "graylands", "mandurah", "canning vale", "north metro", "south metro", "east metro"] },
  adelaide: { state: "SA", places: ["adelaide", "elizabeth", "noarlunga", "modbury", "glenside", "lyell mcewin", "flinders", "salisbury", "port adelaide"] },
  canberra: { state: "ACT", places: ["canberra", "bruce", "woden", "belconnen", "calvary", "garran"] },
  hobart: { state: "TAS", places: ["hobart"] },
  darwin: { state: "NT", places: ["darwin", "palmerston"] },
  "gold coast": { state: "QLD", places: ["gold coast", "robina", "southport"] },
  "sunshine coast": { state: "QLD", places: ["sunshine coast", "maroochydore", "nambour", "caloundra"] },
  newcastle: { state: "NSW", places: ["newcastle", "mater", "john hunter"] },
};
const jobPlace = (j: any) => low(j.city);
const jobState = (j: any) => (j.region || "").toUpperCase();
// Is the job in this metro? returns "core" | "borderline" | null
function inMetro(j: any, key: string): "core" | "borderline" | null {
  const m = METROS[key]; if (!m) return null;
  const st = jobState(j); if (st && st !== m.state) return null;
  const c = jobPlace(j);
  if (key === "canberra" && st === "ACT") return "core";
  if (m.places.some((p) => c.includes(p))) return "core";
  if (m.borderline && m.borderline.some((p) => c.includes(p))) return "borderline";
  return null;
}
// Parse an Active Doctor's location field into places and states
function parseLocations(s: string){
  const places: string[] = []; const states = new Set<string>();
  for (let tok of String(s || "").split(/[,;\/]/)){
    const paren = tok.match(/\(([^)]*)\)/); if (paren && STATES[low(paren[1]).trim()]) states.add(STATES[low(paren[1]).trim()]);
    tok = low(tok.replace(/\([^)]*\)/g, "")).trim();
    if (!tok) continue;
    if (STATES[tok]) states.add(STATES[tok]); else places.push(tok);
  }
  return { places, states };
}
function inPlace(j: any, place: string): boolean {
  if (METROS[place]) return inMetro(j, place) === "core";
  const c = jobPlace(j); if (!c) return false;
  return c.includes(place) || (place.length > 3 && place.includes(c));
}

// ---------- grades ----------
const isJunior = (d: any) => /registrar|trainee|\bcmo\b|\brmo\b|medical officer|\bsmo\b/i.test((d.grade || "") + " " + (d.position || ""));
function gradeFits(d: any, j: any){
  const g = j.grade || null;
  return isJunior(d) ? (g === "Registrar" || g === "CMO") : (g === "Consultant" || g === null);
}

// ---------- dates ----------
function jobWindow(j: any, today: string){ return { s: ms(j.start_date || today), e: j.end_date ? ms(j.end_date) : null }; }
function fitsDates(j: any, from: string | null, to: string | null, today: string){
  const { s, e } = jobWindow(j, today);
  if (to && s > ms(to) + 21 * DAY) return false;
  if (from && e !== null && e < ms(from) - 21 * DAY) return false;
  return true;
}

// ---------- matching ----------
function matchActiveDoctor(d: any, j: any, today: string): string[] {
  const why: string[] = [];
  if (d.specialty && j.specialty && low(d.specialty).slice(0, 5) !== low(j.specialty).slice(0, 5)) return why;
  if (!gradeFits(d, j)) return why;
  // Doctors in the Permanent section only hear about permanent roles; locum doctors get every role, as before.
  if (d.engagement === "Permanent" && !/perm/i.test(j.job_type || "")) return why;
  const labels: string[] = (d.specialties && d.specialties.length) ? d.specialties : (d.sub_specialty ? [d.sub_specialty] : []);
  const docSubs = new Map<string, string>(); // canonical -> the doctor's own label
  labels.forEach((l) => { const c = canonSub(l); if (c && c !== SUBS.adult) docSubs.set(c, l); });
  const subs = jobSubs(j);
  const from = d.available_from || d.pref_availability_start || null;
  const to = d.available_to || d.pref_availability_end || null;
  const { places, states } = parseLocations(d.location);
  (d.pref_states || []).forEach((s: string) => { if (STATES[low(s)]) states.add(STATES[low(s)]); else if (s) states.add(String(s).toUpperCase()); });
  // (A) sub-specialty: every new role in it, any location, any dates
  for (const [c, label] of docSubs) if (subs.has(c)){
    const endsEarly = from && j.end_date && ms(j.end_date) < ms(from);
    why.push("sub-specialty: " + label + (endsEarly ? ` (note: role ends ${au(j.end_date)}, before they're available)` : ""));
  }
  // (B) location: listed towns/cities/hospitals (+ dates if they have any)
  const place = places.find((p) => inPlace(j, p));
  if (place && (!(from || to) || fitsDates(j, from, to, today))) why.push("location: " + place.replace(/\b\w/g, (x) => x.toUpperCase()) + ((from || to) ? " (dates fit)" : ""));
  // (C) dates, general adult doctors only
  if (!docSubs.size && (from || to)){
    const own = canonSub(j.sub_specialty || "");
    if (own === null || own === SUBS.adult || own === SUBS.community){
      const where = (!places.length && !states.size) || !!place || states.has(jobState(j));
      if (where && fitsDates(j, from, to, today)) why.push(`dates overlap their availability ${from ? auShort(from) : "now"}–${to ? auShort(to) : "ongoing"}`);
    }
  }
  return why;
}

function matchWatch(w: any, j: any, today: string): { ok: boolean, notes: string[] } {
  const notes: string[] = [];
  if (w.consultant_only && !(j.grade === "Consultant" || j.grade === null)) return { ok: false, notes };
  if (w.state && jobState(j) && jobState(j) !== w.state) return { ok: false, notes };
  if (w.sub_specialty && !jobSubs(j).has(w.sub_specialty)) return { ok: false, notes };
  if (w.area){
    const where = inMetro(j, w.area);
    if (!where) return { ok: false, notes };
    if (where === "borderline") notes.push("borderline location");
    const c = jobPlace(j);
    if ((w.close_to_home || []).some((p: string) => c.includes(low(p)))) notes.push("close to home");
    else if ((w.longer_commute || []).some((p: string) => c.includes(low(p)))) notes.push("longer commute");
  }
  if (w.available_from){
    const { s, e } = jobWindow(j, today); const a = ms(w.available_from);
    if (s < a){
      if (e !== null && e < a + 14 * DAY) return { ok: false, notes };
      notes.push("starts before they're available: check if a later start or second half works");
    }
  }
  return { ok: true, notes };
}

// ---------- email ----------
function jobLines(j: any){
  const subs = j.sub_specialty || "";
  return [
    ["Job", j.source_ref || "CRM job"], ["Position", j.title], ["Sub-specialty", subs],
    ["Location", [j.city, j.region].filter(Boolean).join(", ")], ["Dates", `${j.start_date ? au(j.start_date) : "ASAP"} – ${j.end_date ? au(j.end_date) : "Ongoing"}`],
    ["Rate", j.rate || "Rate TBC"], ["Type", j.job_type], ["Summary", String(j.description || "").split("\n")[0]],
  ].filter(([, v]) => v);
}
function jobBlockText(j: any, extra: string[]){ return jobLines(j).map(([k, v]) => `  ${k}: ${v}`).join("\n") + (extra.length ? "\n  " + extra.join("\n  ") : ""); }
function jobBlockHtml(j: any, extra: string[]){
  return `<table style="border-collapse:collapse;margin:6px 0 14px;font-size:14px;">${jobLines(j).map(([k, v]) =>
    `<tr><td style="padding:2px 12px 2px 0;color:#667;vertical-align:top;white-space:nowrap;">${esc(k)}</td><td style="padding:2px 0;">${esc(v)}</td></tr>`).join("")}
    ${extra.map((x) => `<tr><td></td><td style="padding:2px 0;color:#7a5b00;"><b>${esc(x)}</b></td></tr>`).join("")}</table>`;
}
function wrapHtml(inner: string){ return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1d2433;max-width:640px;line-height:1.45;">${inner}</div>`; }
const ids = (js: any[]) => js.map((j) => j.source_ref || j.id.slice(0, 8)).join(", ");
const fullCrmLink = "https://the-doctor-network.github.io/CRM/#/jobs";

async function send(subject: string, text: string, html: string, key: string){
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": key.slice(0, 256) },
    body: JSON.stringify({ from: FROM, to: TO, subject, text, html }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Resend ${r.status}: ${t.slice(0, 200)}`);
  try { return JSON.parse(t).id || null; } catch (_) { return null; }
}

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  if (body.secret !== SECRET) return json({ error: "Not allowed" }, 403);
  const action = body.action || "run";
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const today = sydneyToday();
  try {
    // New jobs not yet processed
    let jobs: any[] = [];
    if (action === "preview" && Array.isArray(body.jobIds) && body.jobIds.length){
      const { data, error } = await admin.from("jobs").select("*").or(`source_ref.in.(${body.jobIds.join(",")}),id.in.(${body.jobIds.join(",")})`);
      if (error) throw error; jobs = data || [];
    } else {
      const since = new Date(Date.now() - 30 * DAY).toISOString();
      const { data, error } = await admin.from("jobs").select("*").eq("status", "Open").gte("created_at", since).order("created_at");
      if (error) throw error;
      const { data: done, error: e2 } = await admin.from("job_alert_processed").select("job_id").in("job_id", (data || []).map((j: any) => j.id).concat(["-"]));
      if (e2) throw e2;
      const doneSet = new Set((done || []).map((r: any) => r.job_id));
      jobs = (data || []).filter((j: any) => !doneSet.has(j.id));
    }
    if (!jobs.length) return json({ ok: true, jobs: 0 });
    // Roles ending within 3 days are skipped (same as the Job Board)
    const usable = jobs.filter((j) => !j.end_date || ms(j.end_date) >= ms(today) + 3 * DAY);

    const { data: ad, error: e3 } = await admin.from("active_doctors")
      .select("status, engagement, overseas, available_from, available_to, location, specialties, notes, doctor:doctors(id, name, grade, position, specialty, sub_specialty, city, region, pref_states, pref_availability_start, pref_availability_end)");
    if (e3) throw e3;
    const skipped: string[] = [];
    const doctors = (ad || []).filter((a: any) => a.doctor).map((a: any) => ({ ...a.doctor, ...a, doctor: undefined, name: a.doctor.name }))
      .filter((d: any) => { if (/not (currently )?looking|no longer looking|not interested in (locum|clinical)|retired/i.test(d.notes || "")){ skipped.push(d.name); return false; } return true; });
    const { data: watches, error: e4 } = await admin.from("job_alert_watches").select("*").eq("active", true).order("created_at");
    if (e4) throw e4;

    // Active Doctors digest
    const perDoctor: { d: any, items: { j: any, why: string[] }[] }[] = [];
    for (const d of doctors){
      const items = usable.map((j) => ({ j, why: matchActiveDoctor(d, j, today) })).filter((x) => x.why.length);
      if (items.length) perDoctor.push({ d, items });
    }
    const emails: { subject: string, text: string, html: string, key: string }[] = [];
    if (perDoctor.length){
      const matchedJobs = [...new Map(perDoctor.flatMap((p) => p.items.map((i) => [i.j.id, i.j]))).values()];
      const who = (d: any) => {
        const bits = [d.status, (d.specialties || []).join(", "), d.location, (d.available_from || d.available_to) ? `${d.available_from ? auShort(d.available_from) : "now"}–${d.available_to ? auShort(d.available_to) : "ongoing"}` : ""].filter(Boolean);
        return `Dr ${d.name} (${bits.join("; ")})`;
      };
      const text = "Let these active doctors know about new roles that match their profile.\n\n" +
        perDoctor.map((p) => who(p.d) + (p.d.status === "Placed" ? " (currently placed: check timing)" : "") + "\n" +
          p.items.map((i) => jobBlockText(i.j, ["Why: " + i.why.join("; ")])).join("\n\n")).join("\n\n") +
        `\n\nAdded to the TDN Job Board / CRM on ${au(today)}.\nOpen the jobs in the CRM: ${fullCrmLink}`;
      const html = wrapHtml(`<p><b>Let these active doctors know about new roles that match their profile.</b></p>` +
        perDoctor.map((p) => `<h3 style="margin:18px 0 4px;font-size:16px;">${esc(who(p.d))}${p.d.status === "Placed" ? ' <span style="color:#a0522d;">(currently placed: check timing)</span>' : ""}</h3>` +
          p.items.map((i) => jobBlockHtml(i.j, ["Why: " + i.why.join("; ")])).join("")).join("") +
        `<p style="color:#667;">Added to the TDN Job Board / CRM on ${au(today)}. <a href="${fullCrmLink}">Open Jobs in the CRM</a></p>`);
      emails.push({ subject: `TASK: Job alerts for active doctors – ${ids(matchedJobs)}`, text, html, key: `tdn-active-doctors-${ids(matchedJobs)}` });
    }
    // Standing alerts
    const watchResults: any[] = [];
    for (const w of watches || []){
      let items = usable.map((j) => ({ j, ...matchWatch(w, j, today) })).filter((x) => x.ok);
      if (!items.length) continue;
      items = items.sort((a, b) => Number(b.notes.includes("close to home")) - Number(a.notes.includes("close to home")));
      const js = items.map((i) => i.j);
      const text = w.task_line + "\n\n" + items.map((i) => jobBlockText(i.j, i.notes)).join("\n\n") + `\n\nAdded to the TDN Job Board / CRM on ${au(today)}.`;
      const html = wrapHtml(`<p><b>${esc(w.task_line)}</b></p>` + items.map((i) => jobBlockHtml(i.j, i.notes)).join("") +
        `<p style="color:#667;">Added to the TDN Job Board / CRM on ${au(today)}. <a href="${fullCrmLink}">Open Jobs in the CRM</a></p>`);
      emails.push({ subject: `${w.subject} – ${ids(js)}`, text, html, key: `${w.key_prefix}-${ids(js)}` });
      watchResults.push({ watch: w.label, jobs: ids(js) });
    }

    const summary = { jobs: ids(jobs), skippedEndingSoon: ids(jobs.filter((j) => !usable.includes(j))), doctorsChecked: doctors.length, doctorsSkipped: skipped,
      activeDoctorMatches: perDoctor.map((p) => ({ doctor: p.d.name, jobs: p.items.map((i) => `${i.j.source_ref || i.j.id.slice(0, 8)} (${i.why.join("; ")})`) })), watches: watchResults };
    if (action === "preview") return json({ ok: true, preview: true, ...summary, emails: emails.map((e) => ({ subject: e.subject, text: e.text })) });

    const sent: any[] = []; const errors: string[] = [];
    for (const e of emails){
      try { sent.push({ subject: e.subject, id: await send(e.subject, e.text, e.html, e.key) }); }
      catch (err) { errors.push(e.subject + ": " + String((err as Error).message || err)); }
    }
    // Mark processed only if every email went out, so a failed send is retried next run.
    if (!errors.length){
      const { error } = await admin.from("job_alert_processed").upsert(jobs.map((j) => ({ job_id: j.id, processed_at: new Date().toISOString(),
        matched: perDoctor.some((p) => p.items.some((i) => i.j.id === j.id)) || watchResults.some((w) => w.jobs.split(", ").includes(j.source_ref || j.id.slice(0, 8))) })));
      if (error) errors.push("mark processed: " + error.message);
    }
    return json({ ok: !errors.length, ...summary, sent, errors });
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
