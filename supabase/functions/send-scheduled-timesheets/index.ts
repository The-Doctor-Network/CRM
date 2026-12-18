import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Asks doctors to confirm their hours. Called two ways:
//   1. Daily by a pg_cron job (via pg_net). The job sends a shared secret that it reads from the
//      app_secrets table (name: timesheet_cron); this function checks it against the same row,
//      so the secret is never written in this file or in the cron job.
//   2. On demand by a signed-in CRM user clicking "Run timesheet reminders now" in Settings -
//      supabase-js attaches their session JWT automatically, verified via auth.getUser().
//
// For every active/upcoming locum-style placement with a timesheet frequency set, works out
// whether a new period is due (based on the most recent timesheet already on file for that
// placement), and if so creates it and emails the doctor their hours-confirmation link.
// Only ever creates the single earliest overdue period per run, so a placement that's fallen
// behind catches up gradually over subsequent daily runs rather than firing several emails at once.
// A frequency of "Not required" (or blank) means no timesheets for that placement.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const RESEND_FROM_EMAIL = Deno.env.get("RESEND_FROM_EMAIL");
const REPLY_TO = "cydney@thedoctornetwork.com.au";
const PHONE = "0426 816 176";

// Static page on the main website that renders the timesheet-portal API's data - see the
// comment at the top of timesheet-portal/index.ts for why this isn't a direct link to the Edge
// Function.
const PORTAL_PAGE_BASE = "https://thedoctornetwork.com.au/my-timesheet";

function json(obj: unknown, status = 200){
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

function secureToken(){
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function todayISO(){ return new Date().toISOString().slice(0, 10); }

function addDaysISO(iso: string, days: number){
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateRangeArray(startIso: string, endIso: string){
  const out: string[] = [];
  let d = new Date(startIso + "T00:00:00Z");
  const end = new Date(endIso + "T00:00:00Z");
  let guard = 0;
  while (d <= end && guard < 366){
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
    guard++;
  }
  return out;
}

function fmtDateSimple(iso: string){
  try { return new Date(iso + "T00:00:00Z").toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }); }
  catch { return iso; }
}

function frequencyDays(p: any): number | null {
  switch (p.timesheet_frequency){
    case "Weekly": return 7;
    case "Fortnightly": return 14;
    case "Monthly": return 28;
    case "Custom": return p.timesheet_frequency_custom_days ? Number(p.timesheet_frequency_custom_days) : 7;
    default: return null;
  }
}

// TDN-branded "confirm your hours" email: first-name greeting, button, what happens next.
function doctorRequestEmail(ts: any, doctor: any, hospital: any){
  const link = `${PORTAL_PAGE_BASE}?token=${ts.doctor_token}`;
  const first = String(doctor.first_name || String(doctor.name || "").replace(/^dr\.?\s+/i, "").split(/\s+/)[0] || "there").trim();
  const from = fmtDateSimple(ts.period_start), to = fmtDateSimple(ts.period_end);
  const period = from === to ? `on ${from}` : `from ${from} to ${to}`;
  const where = hospital?.name || "the hospital";
  const subject = from === to ? `Please confirm your hours - ${from}` : `Please confirm your hours - ${from} to ${to}`;
  const P = 'style="margin:0 0 14px 0;"';
  const step = (n: number, t: string) => `<tr><td valign="top" style="padding:0 10px 6px 0;color:#2F5D46;font-weight:bold;">${n}.</td><td style="padding:0 0 6px 0;">${t}</td></tr>`;
  const html = `<div style="background:#F6F5F0;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;border:1px solid #E4E2DA;">
<tr><td style="padding:22px 28px 16px 28px;border-bottom:3px solid #2F5D46;">
  <span style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:bold;color:#1F2A24;letter-spacing:-0.3px;">The D<span style="color:#F26B4E;">o</span>ct<span style="color:#F26B4E;">o</span>r Network</span>
</td></tr>
<tr><td style="padding:24px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#1F2A24;">
  <p ${P}>Hi ${esc(first)},</p>
  <p ${P}>It's time to confirm the hours you worked at <b>${esc(where)}</b> <b>${esc(period)}</b>. It only takes a minute.</p>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 22px 0;"><tr><td bgcolor="#2F5D46" style="background:#2F5D46;border-radius:999px;">
    <a href="${link}" style="display:inline-block;padding:12px 26px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;">Confirm my hours</a>
  </td></tr></table>
  <p style="margin:0 0 6px 0;font-weight:bold;">What happens next</p>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:23px;color:#1F2A24;">
    ${step(1, "Enter your hours for each day and press Submit.")}
    ${step(2, "We send them to the hospital to approve.")}
    ${step(3, "You'll get an email as soon as they're approved, or if anything needs changing.")}
  </table>
  <p ${P}>Please submit your hours as soon as you can, so there's no delay in getting them approved.</p>
  <p ${P}>Any questions, just reply to this email or call us on ${PHONE}.</p>
  <p style="margin:0 0 20px 0;">Thanks,<br><b>The Doctor Network team</b></p>
</td></tr>
<tr><td style="padding:14px 28px 18px 28px;border-top:1px solid #E4E2DA;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#7A8079;">
  The Doctor Network &nbsp;|&nbsp; <a href="https://thedoctornetwork.com.au" style="color:#2F5D46;">thedoctornetwork.com.au</a><br>
  Button not working? Copy this link into your browser: <a href="${link}" style="color:#2F5D46;word-break:break-all;">${link}</a>
</td></tr>
</table></td></tr></table></div>`;
  const text = `Hi ${first},\n\nIt's time to confirm the hours you worked at ${where} ${period}. It only takes a minute.\n\nConfirm my hours: ${link}\n\nWhat happens next\n1. Enter your hours for each day and press Submit.\n2. We send them to the hospital to approve.\n3. You'll get an email as soon as they're approved, or if anything needs changing.\n\nPlease submit your hours as soon as you can, so there's no delay in getting them approved.\n\nAny questions, just reply to this email or call us on ${PHONE}.\n\nThanks,\nThe Doctor Network team`;
  return { subject, html, text };
}

async function sendDoctorRequest(admin: any, ts: any, doctor: any, hospital: any){
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL || !doctor?.email) return false;
  if (doctor?.email_blocked) return false; // held-back candidate - never auto-emailed either
  const { subject, html, text } = doctorRequestEmail(ts, doctor, hospital);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: [doctor.email], reply_to: REPLY_TO, subject, html, text })
    });
    const rj = await res.json().catch(() => ({} as any));
    await admin.from("sent_emails").insert({
      linked_type: "doctor", linked_id: doctor.id, to_email: doctor.email, subject,
      resend_message_id: rj?.id || null, status: res.ok ? "sent" : "failed",
      sent_by: "system", error: res.ok ? null : JSON.stringify(rj)
    });
    return res.ok;
  } catch (e){
    console.error("sendDoctorRequest failed", e);
    return false;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty body is fine */ }

  let authorized = false;
  const given = String(body?.secret || req.headers.get("x-cron-secret") || "");
  if (given){
    const { data: sec } = await admin.from("app_secrets").select("value").eq("name", "timesheet_cron").maybeSingle();
    if (sec?.value && given === sec.value) authorized = true;
  }
  if (!authorized){
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (token){
      const { data: userData } = await admin.auth.getUser(token);
      if (userData?.user) authorized = true;
    }
  }
  if (!authorized) return json({ error: "Unauthorized" }, 401);

  // Preview: returns the email for a sample period without creating or sending anything.
  if (body?.action === "preview_email"){
    const e = doctorRequestEmail({ doctor_token: "PREVIEW", period_start: "2027-01-04", period_end: "2027-01-10" },
      { name: "Sample Doctor", first_name: "Sample" }, { name: "Sample Hospital" });
    return json({ ok: true, subject: e.subject, text: e.text, html_length: e.html.length });
  }

  const today = todayISO();
  const { data: placements, error: plErr } = await admin.from("placements")
    .select("*")
    .not("timesheet_frequency", "is", null)
    .not("start_date", "is", null)
    .in("status", ["Active", "Upcoming"]);
  if (plErr) return json({ error: plErr.message }, 500);

  const results = { checked: 0, created: 0, sent: 0, skipped: 0, errors: [] as string[] };

  for (const placement of placements || []){
    results.checked++;
    if (placement.placement_type === "Permanent"){ results.skipped++; continue; }
    try {
      const { data: existingTs } = await admin.from("timesheets").select("period_end")
        .eq("placement_id", placement.id).order("period_end", { ascending: false }).limit(1);
      const latest = existingTs && existingTs[0];

      let periodStart: string, periodEnd: string;

      if (placement.timesheet_frequency === "End of shift only"){
        if (latest){ results.skipped++; continue; }
        if (!placement.end_date || placement.end_date > today){ results.skipped++; continue; }
        periodStart = placement.start_date; periodEnd = placement.end_date;
      } else {
        const intervalDays = frequencyDays(placement);
        if (!intervalDays){ results.skipped++; continue; }
        periodStart = latest ? addDaysISO(latest.period_end, 1) : placement.start_date;
        periodEnd = addDaysISO(periodStart, intervalDays - 1);
        if (placement.end_date && periodEnd > placement.end_date) periodEnd = placement.end_date;
        if (placement.end_date && periodStart > placement.end_date){ results.skipped++; continue; }
        if (periodStart > periodEnd){ results.skipped++; continue; }
        if (periodEnd > today){ results.skipped++; continue; }
      }

      const entries = dateRangeArray(periodStart, periodEnd).map((d) => ({ date: d, hours: "", notes: "" }));
      const doctorToken = secureToken(), approverToken = secureToken();
      const { data: inserted, error: insErr } = await admin.from("timesheets").insert({
        placement_id: placement.id, doctor_id: placement.doctor_id, hospital_id: placement.hospital_id,
        period_start: periodStart, period_end: periodEnd, entries, status: "Draft",
        doctor_token: doctorToken, approver_token: approverToken, doctor_link_sent_at: new Date().toISOString()
      }).select().single();
      if (insErr || !inserted){ results.errors.push(placement.id + ": " + (insErr?.message || "insert failed")); continue; }
      results.created++;

      const [{ data: doctor }, { data: hospital }] = await Promise.all([
        admin.from("doctors").select("*").eq("id", placement.doctor_id).maybeSingle(),
        admin.from("hospitals").select("*").eq("id", placement.hospital_id).maybeSingle()
      ]);
      const ok = await sendDoctorRequest(admin, inserted, doctor, hospital);
      if (ok) results.sent++;
    } catch (e){
      results.errors.push(placement.id + ": " + String(e));
    }
  }

  return json(results);
});
