import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Website form submissions -> CRM.
// The website's forms still go to the Google Apps Script (Sheet + email) as before; site.js also posts
// a copy here so every enquiry lands in the CRM:
//   doctor forms (Join, job enquiries, Launch your practice, contact "Doctor opportunities")
//     -> existing doctor matched by email gets a note, otherwise a new doctor (Source "Website") + note
//   employer forms (Find a doctor, contact "Hiring a doctor")
//     -> existing client matched by email gets a note, otherwise a new client contact + note
//   a CV, if attached, is saved to the doctor's Documents; every submission adds a call-back task for Cydney.
//   For an existing doctor or client, details from the form fill any BLANK profile fields (mobile, city,
//   specialty, work type, preferred states). Nothing already on the profile is ever overwritten; a new
//   phone number goes into whichever phone field is free, or is flagged in the note if both are taken.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OWNER = "57a75a29-58c8-493c-9b76-fd9a52913429"; // Cydney
const RECRUITER = "Cydney Hughes";
const ALLOWED = /^https:\/\/(www\.)?thedoctornetwork\.com\.au$|^https:\/\/cydneylocum\.github\.io$/i;

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } }); }
const rid = (p: string) => p + "_" + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
const s = (v: unknown, max = 4000) => String(v ?? "").trim().slice(0, max);
function sydneyToday(){ return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date()); }
function sydneyStamp(){ return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", day: "2-digit", month: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date()); }

const FORM_LABEL: Record<string, string> = {
  doctor_registration: "Join form", job_enquiry: "Job enquiry", practice_launch_enquiry: "Launch your practice enquiry",
  employer_enquiry: "Find a doctor enquiry", contact_enquiry: "Contact form",
};
const SKIP_KEYS = new Set(["action", "formType", "pageUrl", "submittedAt", "website", "cvBase64", "cvType", "cvName", "description", "viewport", "firstName", "lastName", "name", "email", "phone"]);
const PRETTY: Record<string, string> = { jobId: "Job ID", jobTitle: "Job", currentLocation: "Current location", preferredLocations: "Preferred locations",
  workType: "Work type", specialty: "Specialty", message: "Message", enquiryType: "Enquiry type", organisation: "Organisation", location: "Location",
  roleRequired: "Role required", practiceLocation: "Practice location", openingTimeframe: "Opening timeframe", package: "Package" };

const digits = (v: unknown) => { let d = String(v ?? "").replace(/\D/g, ""); if (d.length >= 11 && d.startsWith("61")) d = "0" + d.slice(2); return d; };
const blank = (v: unknown) => v === null || v === undefined || String(v).trim() === "" || (Array.isArray(v) && v.length === 0);
const STATES = ["NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT"];
function statesFrom(text: string){ const t = (text || "").toUpperCase(); return STATES.filter((st) => new RegExp("\\b" + st + "\\b").test(t)); }
function workTypes(v: string){ return /both/i.test(v || "") ? ["Locum", "Permanent"] : /perm/i.test(v || "") ? ["Permanent"] : /locum/i.test(v || "") ? ["Locum"] : []; }
// Works out which blank fields to fill for an existing record. Returns the update + plain-English lines for the note.
function fillBlanks(row: Record<string, unknown>, want: Record<string, unknown>, labels: Record<string, string>, phone: string){
  const upd: Record<string, unknown> = {}; const lines: string[] = [];
  for (const [k, v] of Object.entries(want)){
    if (blank(v) || !blank(row[k])) continue;
    upd[k] = v; lines.push(`${labels[k] || k}: ${Array.isArray(v) ? v.join(", ") : v}`);
  }
  if (phone && digits(phone).length >= 8){
    const d = digits(phone);
    if (digits(row.mobile) !== d && digits(row.phone) !== d){
      if (blank(row.mobile)){ upd.mobile = phone; lines.push(`Mobile: ${phone}`); }
      else if (blank(row.phone)){ upd.phone = phone; lines.push(`Phone: ${phone}`); }
      else lines.push(`NEW NUMBER NOT SAVED (both phone fields already filled): ${phone}`);
    }
  }
  return { upd, lines };
}

function isEmployer(f: Record<string, string>){
  if (f.formType === "employer_enquiry") return true;
  if (f.formType === "contact_enquiry") return /hiring|employ|practice manager|hospital/i.test(f.enquiryType || "");
  return false;
}
function guessSpecialty(f: Record<string, string>){
  if (f.specialty) return f.specialty;
  const p = (f.pageUrl || "") + " " + (f.jobTitle || "");
  if (/gpjob|\bGP\b|general practi/i.test(p)) return "General Practice";
  if (/psychiatr|job-/i.test(p)) return "Psychiatry";
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const origin = req.headers.get("origin") || "";
  if (origin && !ALLOWED.test(origin)) return json({ ok: false, error: "Not allowed" }, 403);
  let f: Record<string, string> = {};
  try {
    const body = await req.json();
    for (const [k, v] of Object.entries(body || {})) f[k] = k === "cvBase64" ? String(v ?? "") : s(v);
  } catch (_) { return json({ ok: false, error: "Bad request" }, 400); }
  if (f.website) return json({ ok: true }); // honeypot
  const email = (f.email || "").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "Email required" }, 400);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const first = f.firstName || (f.name || "").split(/\s+/)[0] || "";
  const last = f.lastName || (f.name || "").split(/\s+/).slice(1).join(" ");
  const fullName = (f.name || [first, last].filter(Boolean).join(" ")).replace(/^dr\.?\s+/i, "").trim() || email;
  const label = FORM_LABEL[f.formType] || "Website enquiry";
  const details = Object.entries(f).filter(([k, v]) => v && !SKIP_KEYS.has(k)).map(([k, v]) => `${PRETTY[k] || k}: ${v}`);
  const noteText = `Website ${label.toLowerCase()} (${sydneyStamp()})` + (f.pageUrl ? `\nPage: ${f.pageUrl}` : "") +
    (details.length ? "\n\n" + details.join("\n") : "") + `\n\nEmail: ${email}` + (f.phone ? `\nPhone: ${f.phone}` : "");
  const out: Record<string, unknown> = { ok: true };

  try {
    if (isEmployer(f)){
      // ---- client contact ----
      const { data: ex } = await admin.from("clients").select("*").ilike("email", email).limit(1);
      let filled = "";
      let clientId = ex && ex[0] ? ex[0].id : null;
      if (!clientId){
        clientId = rid("client_web");
        const { error } = await admin.from("clients").insert({ id: clientId, name: fullName, first_name: first || null, last_name: last || null,
          email, mobile: f.phone || null, city: f.location || null, job_title: f.organisation ? `Contact at ${f.organisation}` : null, recruiter: RECRUITER });
        if (error) throw error;
        out.created = "client";
      } else {
        out.matched = "client";
        const fb = fillBlanks(ex![0], { city: f.location || null }, { city: "City" }, f.phone || "");
        if (Object.keys(fb.upd).length) await admin.from("clients").update(fb.upd).eq("id", clientId);
        if (fb.lines.length) filled = "\n\nProfile updated from this form (blank fields only):\n" + fb.lines.join("\n");
        out.filled = Object.keys(fb.upd);
      }
      await admin.from("notes").insert({ id: rid("note_web"), linked_type: "client", linked_id: clientId, note_type: "Update", text: noteText + filled, date: new Date().toISOString(), created_by: "Website" });
      await admin.from("tasks").insert({ id: rid("task_web"), title: `Website: call back ${fullName}${f.organisation ? " (" + f.organisation + ")" : ""} re ${label.toLowerCase()}`,
        due_date: sydneyToday(), done: false, linked_type: "client", linked_id: clientId, owner_user_id: OWNER });
      out.clientId = clientId;
      return json(out);
    }
    // ---- doctor ----
    let filled = "";
    const { data: ex } = await admin.from("doctors").select("*").or(`email.ilike.${email},alt_emails.cs.{${email}}`).limit(1);
    let doctorId = ex && ex[0] ? ex[0].id : null;
    if (!doctorId){
      doctorId = rid("doc_web");
      const wt = workTypes(f.workType);
      const { error } = await admin.from("doctors").insert({ id: doctorId, name: fullName, first_name: first || null, last_name: last || null, email,
        mobile: f.phone || null, city: f.currentLocation || null, specialty: guessSpecialty(f), source: "Website", recruiter: RECRUITER,
        pref_job_types: wt, pref_states: statesFrom(f.preferredLocations), skills: [] });
      if (error) throw error;
      out.created = "doctor";
    } else {
      out.matched = "doctor";
      const fb = fillBlanks(ex![0], { city: f.currentLocation || null, specialty: guessSpecialty(f), pref_job_types: workTypes(f.workType), pref_states: statesFrom(f.preferredLocations) },
        { city: "City", specialty: "Specialty", pref_job_types: "Work type", pref_states: "Preferred states" }, f.phone || "");
      if (Object.keys(fb.upd).length) await admin.from("doctors").update(fb.upd).eq("id", doctorId);
      if (fb.lines.length) filled = "\n\nProfile updated from this form (blank fields only):\n" + fb.lines.join("\n");
      out.filled = Object.keys(fb.upd);
    }
    let cvNote = "";
    if (f.cvBase64 && f.cvName){
      try {
        const b64 = f.cvBase64.replace(/^data:[^,]*,/, "");
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        if (bytes.length <= 6 * 1024 * 1024){
          const docId = rid("doc_file_web");
          const safe = f.cvName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120);
          const path = `doctor/${doctorId}/${docId}_${safe}`;
          const up = await admin.storage.from("documents").upload(path, bytes, { contentType: f.cvType || "application/octet-stream", upsert: false });
          if (!up.error){
            await admin.from("documents").insert({ id: docId, linked_type: "doctor", linked_id: doctorId, name: f.cvName, mime_type: f.cvType || null,
              size: bytes.length, uploaded_by: "Website", storage_path: path, category: "cv_employment_history" });
            cvNote = "\n\nCV attached: " + f.cvName + " (saved in Documents)";
          } else cvNote = "\n\nCV was sent but couldn't be saved: " + up.error.message;
        }
      } catch (e) { cvNote = "\n\nCV was sent but couldn't be saved."; }
    }
    await admin.from("notes").insert({ id: rid("note_web"), linked_type: "doctor", linked_id: doctorId, note_type: "Update", text: noteText + cvNote + filled, date: new Date().toISOString(), created_by: "Website" });
    await admin.from("tasks").insert({ id: rid("task_web"), title: `Website: call back ${fullName} re ${f.jobTitle ? f.jobTitle : label.toLowerCase()}`,
      due_date: sydneyToday(), done: false, linked_type: "doctor", linked_id: doctorId, owner_user_id: OWNER });
    out.doctorId = doctorId;
    return json(out);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
