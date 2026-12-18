import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Public, no-login JSON API. Two links point here (via query string ?token=...), generated
// per timesheet: the doctor_token lets the doctor enter/confirm hours; the approver_token lets
// the timesheet approver review and sign off. Which one it is gets worked out purely from which
// column the token matches - no role parameter is trusted from the client.
//
// This used to render full HTML pages directly from this function. Supabase's default
// *.supabase.co domain silently rewrites the Content-Type of GET responses to text/plain
// (a known platform limitation - see supabase/discussions/35627), which broke every link sent
// to a doctor or approver. Fixing that properly needs a custom domain, which requires a paid
// plan. Instead this function is now a plain JSON API, and the actual page (styling, form,
// interactivity) lives in my-timesheet.html on the main website. That static page calls this
// function with fetch(), so the Content-Type of *this* response never matters to the browser.
//
// On approval this also auto-creates a Draft invoice (addressed to the placement's invoicing
// contact, pre-filled from the approved hours and the placement's client rate) and emails the
// placement's linked recruiter a link straight into the CRM to review/edit (add margin, travel,
// other costs) and send. This is the "hospital pays doctor directly" / general invoicing path -
// the PAYG payroll-provider email and the "Doctor Network pays the doctor" flow are a separate,
// not-yet-built follow-up.
//
// Requires SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (auto-provided) and RESEND_API_KEY /
// RESEND_FROM_EMAIL (same secrets already set up for send-email) to send the follow-on
// notification emails; if those aren't set, the portal still works, it just won't be able to
// notify anyone automatically.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const RESEND_FROM_EMAIL = Deno.env.get("RESEND_FROM_EMAIL");

// Static page that renders this API's data, on the main website (mirrors TIMESHEET_PORTAL_BASE
// in the CRM) so links embedded in notification emails point at the real page rather than this
// raw API.
const PORTAL_PAGE_BASE = "https://thedoctornetwork.com.au/my-timesheet";
// The CRM itself - used for the "review this invoice" deep link sent to the recruiter. Hash
// routing means the link works even before sign-in: the browser keeps the #/invoices/<id>
// fragment through the login redirect.
const CRM_BASE = "https://the-doctor-network.github.io/CRM/";
// Fallback recipient for the invoice-ready notification when a placement has no recruiter
// linked yet (legacy placements saved before the recruiter picker existed).
const FALLBACK_RECRUITER_EMAIL = "cydney@thedoctornetwork.com.au";
// Replies to any timesheet email (doctor or hospital approver) come back to the recruiter.
const REPLY_TO = "cydney@thedoctornetwork.com.au";
const PHONE = "0426 816 176";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};

function json(obj: unknown, status = 200){
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
}

function escapeHtml(s: unknown){
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtDate(iso: string){
  if (!iso) return "";
  try {
    const d = new Date(iso + "T00:00:00");
    return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
  } catch { return iso; }
}

function clientIp(req: Request){
  const xf = req.headers.get("x-forwarded-for");
  if (xf) return xf.split(",")[0].trim();
  return req.headers.get("cf-connecting-ip") || "";
}

function totalHours(entries: any[]){
  return (entries || []).reduce((sum: number, e: any) => {
    const h = parseFloat(e && e.hours);
    return sum + (isNaN(h) ? 0 : h);
  }, 0);
}

function parseHM(v: unknown){
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v ?? "").trim());
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

// Hours between start and finish, less any unpaid break. A finish time at or before the start
// time means the shift ran overnight. Returns null if it can't be worked out.
function workedHours(start: unknown, end: unknown, breakMins: number){
  const a = parseHM(start), b = parseHM(end);
  if (a === null || b === null) return null;
  let mins = b - a;
  if (mins <= 0) mins += 1440;
  mins -= breakMins;
  if (mins <= 0) return null;
  return Math.round(mins / 60 * 100) / 100;
}

function fmtTime(v: unknown){
  const t = parseHM(v);
  if (t === null) return "";
  const h = Math.floor(t / 60), m = t % 60;
  return `${h % 12 === 0 ? 12 : h % 12}:${m < 10 ? "0" : ""}${m}${h >= 12 ? "pm" : "am"}`;
}

function firstName(name: unknown){
  return String(name ?? "").trim().replace(/^dr\.?\s+/i, "").split(/\s+/)[0] || "";
}

// TDN-branded email shell (same look as the "confirm your hours" email): wordmark header,
// body, optional green button, team sign-off and a copy-paste link in the footer.
function brandedEmail(inner: string, button?: { label: string; url: string }, after = ""){
  const btn = button ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 22px 0;"><tr><td bgcolor="#2F5D46" style="background:#2F5D46;border-radius:999px;"><a href="${button.url}" style="display:inline-block;padding:12px 26px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;">${escapeHtml(button.label)}</a></td></tr></table>` : "";
  const foot = button ? `<br>Button not working? Copy this link into your browser: <a href="${button.url}" style="color:#2F5D46;word-break:break-all;">${button.url}</a>` : "";
  return `<div style="background:#F6F5F0;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;border:1px solid #E4E2DA;">
<tr><td style="padding:22px 28px 16px 28px;border-bottom:3px solid #2F5D46;"><span style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:bold;color:#1F2A24;letter-spacing:-0.3px;">The D<span style="color:#F26B4E;">o</span>ct<span style="color:#F26B4E;">o</span>r Network</span></td></tr>
<tr><td style="padding:24px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:#1F2A24;">
${inner}${btn}${after}
<p style="margin:0 0 14px 0;">Any questions, just reply to this email or call us on ${PHONE}.</p>
<p style="margin:0 0 20px 0;">Thanks,<br><b>The Doctor Network team</b></p>
</td></tr>
<tr><td style="padding:14px 28px 18px 28px;border-top:1px solid #E4E2DA;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#7A8079;">The Doctor Network &nbsp;|&nbsp; <a href="https://thedoctornetwork.com.au" style="color:#2F5D46;">thedoctornetwork.com.au</a>${foot}</td></tr>
</table></td></tr></table></div>`;
}
const P = 'style="margin:0 0 14px 0;"';

// The hours preview shown in the approver's email: one row per day worked, then the total.
function hoursTableHtml(entries: any[]){
  const worked = (entries || []).filter((e: any) => parseFloat(e && e.hours) > 0);
  const td = 'style="padding:8px 10px;border-bottom:1px solid #EEECE4;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1F2A24;"';
  const th = 'align="left" style="padding:8px 10px;background:#F4F8F5;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#5C665F;"';
  const rows = worked.map((e: any) => {
    const d = new Date(e.date + "T00:00:00Z");
    const day = d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
    const a = parseHM(e.start), b = parseHM(e.end);
    const times = a !== null && b !== null ? `${fmtTime(e.start)} - ${fmtTime(e.end)}${b <= a ? " (overnight)" : ""}` : "";
    const brk = parseInt(e.breakMins, 10) > 0 ? `${parseInt(e.breakMins, 10)} min` : "-";
    const note = e.notes ? `<br><span style="font-size:12px;color:#5C665F;">Note: ${escapeHtml(e.notes)}</span>` : "";
    return `<tr><td ${td}>${escapeHtml(day)}${note}</td><td ${td}>${escapeHtml(times)}</td><td ${td}>${brk}</td><td ${td} align="right"><b>${parseFloat(e.hours)}</b></td></tr>`;
  }).join("");
  const total = Math.round(totalHours(worked) * 100) / 100;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 4px 0;border:1px solid #E4E2DA;border-radius:8px;border-collapse:separate;overflow:hidden;">
<tr><th ${th}>Day</th><th ${th}>Start - finish</th><th ${th}>Unpaid break</th><th ${th} align="right">Hours</th></tr>
${rows}
<tr><td colspan="3" style="padding:10px;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1F2A24;"><b>Total: ${worked.length} day${worked.length === 1 ? "" : "s"}</b></td><td align="right" style="padding:10px;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2F5D46;white-space:nowrap;"><b>${total} hrs</b></td></tr>
</table>`;
}

// The doctor's "usual day", used to pre-fill their form: taken from their last submitted
// timesheet for this placement, otherwise from the placement's own start/finish times and days.
async function usualDay(admin: any, ts: any, placement: any){
  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const { data: prev } = await admin.from("timesheets").select("entries")
    .eq("placement_id", ts.placement_id).neq("id", ts.id).in("status", ["Submitted", "Approved"])
    .order("period_end", { ascending: false }).limit(1);
  const worked = ((prev && prev[0]?.entries) || []).filter((e: any) => e && e.start && e.end);
  if (worked.length){
    const days = Array.from(new Set(worked.map((e: any) => DOW[new Date(e.date + "T00:00:00Z").getUTCDay()])));
    return { start: worked[0].start, end: worked[0].end, breakMins: worked[0].breakMins || "", days };
  }
  return {
    start: String(placement?.start_time || "").slice(0, 5), end: String(placement?.end_time || "").slice(0, 5),
    breakMins: "", days: Array.isArray(placement?.days_of_week) ? placement.days_of_week : []
  };
}

function locationOf(rec: any){
  const parts = [];
  if (rec?.city) parts.push(rec.city);
  if (rec?.region) parts.push(rec.region);
  return parts.join(", ");
}

async function sendNotification(admin: any, opts: { to: string; subject: string; html: string; linkedType?: string; linkedId?: string; }){
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) return { ok: false };
  try {
    const resendRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: [opts.to], reply_to: REPLY_TO, subject: opts.subject, html: opts.html })
    });
    const resendJson = await resendRes.json().catch(() => ({} as any));
    await admin.from("sent_emails").insert({
      linked_type: opts.linkedType || null, linked_id: opts.linkedId || null, to_email: opts.to, subject: opts.subject,
      resend_message_id: resendJson?.id || null, status: resendRes.ok ? "sent" : "failed",
      sent_by: "system", error: resendRes.ok ? null : JSON.stringify(resendJson)
    });
    return { ok: resendRes.ok };
  } catch (e) {
    console.error("sendNotification failed", e);
    return { ok: false };
  }
}

// Next invoice number, matching the CRM's own scheme: TDN's invoices are TDN-0001, TDN-0002...
// (same series as Xero); a doctor's own invoices are DOC-1000 and up. Worked out from what's
// actually saved, so it never reuses a number.
async function nextInvoiceNumber(admin: any, type: string){
  const prefix = type === "agency" ? "TDN" : "DOC";
  const { data } = await admin.from("invoices").select("invoice_number");
  let max = 0;
  for (const row of data || []){
    const m = /^([A-Z]+)-(\d+)$/.exec(row.invoice_number || "");
    if (m && m[1] === prefix) max = Math.max(max, parseInt(m[2], 10));
  }
  if (prefix === "TDN") return "TDN-" + String(max + 1).padStart(4, "0");
  return "DOC-" + Math.max(max + 1, 1000);
}

const INVOICING_MARGIN_ONLY = "TDN margin invoice only";
const INVOICING_SPLIT = "Doctor's invoice + TDN margin invoice";
const INVOICING_FULL = "One TDN invoice (full client rate)";

function numOrNull(v: unknown){
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

// TDN's margin per day/hour - same sum as the CRM: a % of the doctor's pay, or client rate
// minus doctor rate.
function marginPerUnit(placement: any){
  const d = numOrNull(placement?.candidate_rate), c = numOrNull(placement?.client_rate), pct = numOrNull(placement?.margin_percent);
  if (placement?.margin_type === "% of doctor's pay") return d !== null && pct !== null ? Math.round(d * pct) / 100 : null;
  return c !== null && d !== null ? Math.round((c - d) * 100) / 100 : null;
}

// Creates the Draft invoice(s) for an approved timesheet, according to the placement's
// "Invoicing" setting, and emails the placement's recruiter links to review and send them:
//   - TDN margin invoice only: one TDN invoice for days/hours x TDN's margin
//   - Doctor's invoice + TDN margin invoice: the doctor's own invoice (their ABN and bank
//     details, days/hours x their rate, sent by us on their behalf) plus TDN's margin invoice
//   - One TDN invoice (full client rate): one TDN invoice for days/hours x the client rate
//     (also what placements saved before the setting existed get)
// Nothing is ever sent to the hospital from here. Best-effort - failures don't block approval.
async function createInvoiceAndNotify(admin: any, ts: any, placement: any, doctor: any, hospital: any){
  try {
    const { data: existing } = await admin.from("invoices").select("id").eq("timesheet_id", ts.id).limit(1);
    if (existing && existing.length) return; // already created - guards against a double-run

    const hours = totalHours(ts.entries);
    // Rates are per day on daily-rate placements, so bill days worked, not hours.
    const rateType = String(placement?.rate_type || "");
    const daysWorked = (ts.entries || []).filter((e: any) => parseFloat(e && e.hours) > 0).length;
    const isDaily = rateType === "Daily Rate";
    const qty = isDaily ? daysWorked : hours;
    const unitLabel = isDaily ? "days" : "hours";
    const rateCheck = (isDaily || rateType === "Hourly Rate" || !rateType) ? "" :
      ` This placement's rate type is "${rateType}", so the quantity (hours) will need changing by hand.`;
    const doctorName = doctor?.name || "the doctor";
    const hospitalName = hospital?.name || "the hospital";
    const period = `${fmtDate(ts.period_start)} - ${fmtDate(ts.period_end)}`;
    const mode = [INVOICING_MARGIN_ONLY, INVOICING_SPLIT].includes(placement?.invoicing_mode) ? placement.invoicing_mode : INVOICING_FULL;

    const { data: agencyRows } = await admin.from("agency_settings").select("*").limit(1);
    const agency = (agencyRows && agencyRows[0]) || {};

    const agencySnapshot = {
      name: agency.name || "", contactName: "", abn: agency.abn || "", address: agency.address || "",
      email: agency.email || "", phone: agency.phone || "", gstRegistered: !!agency.gst_registered,
      bankAccountName: agency.bank_account_name || "", bankBsb: agency.bank_bsb || "", bankAccountNumber: agency.bank_account_number || ""
    };
    const doctorSnapshot = {
      name: doctor?.business_name || doctor?.name || "", contactName: doctor?.name || "", abn: doctor?.abn || "",
      address: doctor?.invoice_address || "", email: doctor?.email || "", phone: doctor?.mobile || doctor?.phone || "",
      gstRegistered: !!doctor?.gst_registered,
      bankAccountName: doctor?.bank_account_name || "", bankBsb: doctor?.bank_bsb || "", bankAccountNumber: doctor?.bank_account_number || ""
    };
    const toSnapshot = {
      name: hospitalName,
      contactName: placement?.billing_contact || hospital?.contact_name || "",
      email: placement?.billing_email || hospital?.contact_email || "",
      address: placement?.billing_address || locationOf(hospital),
      poNumber: placement?.po_number || ""
    };

    const drafts: { label: string; number: string; id: string }[] = [];
    const insertDraft = async (type: string, label: string, description: string, unitPrice: number, gst: boolean, notes: string) => {
      const invoiceNumber = await nextInvoiceNumber(admin, type);
      const invoiceId = "inv_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const { error: invErr } = await admin.from("invoices").insert({
        id: invoiceId, type, placement_id: placement?.id || null, doctor_id: ts.doctor_id, hospital_id: ts.hospital_id,
        invoice_number: invoiceNumber, issue_date: new Date().toISOString().slice(0, 10), due_date: null,
        status: "Draft",
        line_items: [{ description, qty, unitPrice }],
        gst_enabled: gst, notes,
        from_snapshot: type === "agency" ? agencySnapshot : doctorSnapshot, to_snapshot: toSnapshot,
        timesheet_id: ts.id,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString()
      });
      if (invErr){ console.error("invoice insert failed", invErr); return; }
      drafts.push({ label, number: invoiceNumber, id: invoiceId });
    };

    if (mode === INVOICING_SPLIT){
      const docRate = numOrNull(placement?.candidate_rate);
      await insertDraft("doctor", `${doctorName}'s invoice (their ${unitLabel} x their rate, paid direct to them)`,
        `Locum services - ${doctorName} at ${hospitalName} (${period})`, docRate ?? 0, !!doctor?.gst_registered,
        "Auto-generated from an approved timesheet. Sent by The Doctor Network on the doctor's behalf - copy the doctor in when sending." +
        (docRate === null ? " No doctor rate is saved on the placement, so the unit price needs adding." : "") + rateCheck);
    }
    if (mode === INVOICING_FULL){
      await insertDraft("agency", "TDN invoice (full client rate)",
        `Locum ${unitLabel} - ${doctorName} at ${hospitalName} (${period})`, numOrNull(placement?.client_rate) ?? 0, !!agency.gst_registered,
        "Auto-generated from an approved timesheet. Review the rate and add margin, travel or other costs before sending." + rateCheck);
    } else {
      const margin = marginPerUnit(placement);
      const split = numOrNull(placement?.tdn_split_percent);
      await insertDraft("agency", `TDN margin invoice (${unitLabel} x our margin)`,
        `Placement fee - ${doctorName} at ${hospitalName} (${period})`, margin ?? 0, !!agency.gst_registered,
        "Auto-generated from an approved timesheet. Review before sending." +
        (margin === null ? " The margin couldn't be worked out from the placement's rates, so the unit price needs adding." : "") +
        (split !== null && split < 100 ? ` This placement has a fee split (TDN ${split}%), so check the amount.` : "") + rateCheck);
    }
    if (!drafts.length) return;

    // Who to notify: the placement's linked recruiter (their own CRM login email), falling back
    // to a default address for placements saved before the recruiter picker existed.
    let recruiterEmail = FALLBACK_RECRUITER_EMAIL;
    if (placement?.recruiter_user_id){
      const { data: userRow } = await admin.from("user_settings").select("send_from_email").eq("id", placement.recruiter_user_id).maybeSingle();
      if (userRow?.send_from_email) recruiterEmail = userRow.send_from_email;
    } else if (agency.email){
      recruiterEmail = agency.email;
    }

    const list = drafts.map((d) => `<li style="margin:0 0 8px 0;"><a href="${CRM_BASE}#/invoices/${d.id}" style="color:#2F5D46;font-weight:bold;">${escapeHtml(d.number)}</a> - ${escapeHtml(d.label)}</li>`).join("");
    await sendNotification(admin, {
      to: recruiterEmail,
      subject: `${drafts.length === 1 ? "Invoice" : drafts.length + " invoices"} ready to review - ${doctorName} at ${hospitalName}`,
      html: `<p>Hi,</p><p>${escapeHtml(doctorName)}'s hours for ${escapeHtml(period)} at ${escapeHtml(hospitalName)} have been approved (${daysWorked} day${daysWorked === 1 ? "" : "s"}, ${hours} hrs).</p>` +
        `<p>${drafts.length === 1 ? "A draft invoice has" : "Draft invoices have"} been started for you (invoicing: ${escapeHtml(mode)}). Nothing has been sent - review, then send to ${escapeHtml(toSnapshot.email || "the invoicing contact")}:</p><ul style="padding-left:18px;">${list}</ul>` +
        (mode === INVOICING_SPLIT ? `<p>The doctor is copied in automatically when you send their invoice.</p>` : ""),
      linkedType: "hospital", linkedId: ts.hospital_id
    });
  } catch (e){
    console.error("createInvoiceAndNotify failed", e);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });

  const url = new URL(req.url);
  const token = (url.searchParams.get("token") || "").trim();
  if (!token) return json({ error: "This link is missing its access token." }, 400);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  const { data: byDoctor } = await admin.from("timesheets").select("*").eq("doctor_token", token).maybeSingle();
  const { data: byApprover } = byDoctor ? { data: null } : await admin.from("timesheets").select("*").eq("approver_token", token).maybeSingle();
  const role = byDoctor ? "doctor" : (byApprover ? "approver" : null);
  const ts: any = byDoctor || byApprover;

  if (!role || !ts) return json({ error: "This link is invalid. Please ask The Doctor Network to resend it." }, 404);

  const [{ data: placement }, { data: doctorRow }, { data: hospitalRow }] = await Promise.all([
    admin.from("placements").select("*").eq("id", ts.placement_id).maybeSingle(),
    admin.from("doctors").select("*").eq("id", ts.doctor_id).maybeSingle(),
    admin.from("hospitals").select("*").eq("id", ts.hospital_id).maybeSingle()
  ]);
  const doctorName = doctorRow?.name || "Doctor";
  const hospitalName = hospitalRow?.name || "the hospital";

  if (req.method === "GET"){
    if (role === "doctor"){
      const editable = ts.status === "Draft" || ts.status === "Changes requested";
      const note = ts.status === "Changes requested" && ts.approver_notes
        ? `The timesheet approver asked for some changes: "${ts.approver_notes}". Please update and resubmit below.`
        : (!editable ? "Your hours have already been submitted for this period - no action needed right now." : null);
      return json({
        role: "doctor", doctorName, hospitalName, status: ts.status,
        periodStart: ts.period_start, periodEnd: ts.period_end,
        entries: ts.entries || [], editable, note,
        defaults: editable ? await usualDay(admin, ts, placement) : null
      });
    } else {
      const mode = ts.status === "Submitted" ? "review" : (ts.status === "Approved" ? "done" : "waiting");
      const waitingMessage = ts.status === "Changes requested"
        ? "Changes have been requested and we're waiting on the doctor to update and resubmit their hours."
        : "These hours haven't been submitted by the doctor yet - check back once they have.";
      return json({
        role: "approver", doctorName, hospitalName, status: ts.status, mode,
        periodStart: ts.period_start, periodEnd: ts.period_end,
        entries: ts.entries || [],
        waitingMessage,
        approvedByName: ts.approved_by_name || null,
        approvedAt: ts.approved_at || null
      });
    }
  }

  if (req.method === "POST"){
    let body: any = {};
    try { body = await req.json(); } catch { body = {}; }

    if (role === "doctor"){
      if (!(ts.status === "Draft" || ts.status === "Changes requested")){
        return json({ error: "These hours have already been submitted and can't be edited right now." }, 409);
      }
      const incoming: any[] = Array.isArray(body.entries) ? body.entries : [];
      const incomingByDate: Record<string, any> = {};
      for (const e of incoming) if (e && e.date) incomingByDate[e.date] = e;
      // Each day is a start time, a finish time and an optional unpaid break; the hours are
      // always worked out here, never taken from the browser.
      const updatedEntries: any[] = [];
      let daysWorked = 0;
      for (const e of (ts.entries || [])){
        const inc = incomingByDate[e.date] || {};
        const start = String(inc.start ?? "").trim().slice(0, 5);
        const end = String(inc.end ?? "").trim().slice(0, 5);
        const notes = String(inc.notes ?? "").slice(0, 500);
        const breakMins = Math.max(0, parseInt(String(inc.breakMins ?? ""), 10) || 0);
        if (!start && !end){
          updatedEntries.push({ date: e.date, start: "", end: "", breakMins: "", hours: "", notes });
          continue;
        }
        const hrs = workedHours(start, end, breakMins);
        if (hrs === null){
          return json({ error: `Please check ${fmtDate(e.date)} - it needs both a start and a finish time, and a break shorter than the shift.` }, 400);
        }
        daysWorked++;
        updatedEntries.push({ date: e.date, start, end, breakMins: breakMins ? String(breakMins) : "", hours: String(hrs), notes });
      }
      if (!daysWorked){
        return json({ error: "Please enter a start and finish time for at least one day." }, 400);
      }
      const wasChangesRequested = ts.status === "Changes requested";
      const { error: updErr } = await admin.from("timesheets").update({
        entries: updatedEntries, status: "Submitted", submitted_by: doctorName,
        approver_notes: wasChangesRequested ? null : ts.approver_notes, updated_at: new Date().toISOString()
      }).eq("id", ts.id);
      if (updErr){ console.error("doctor submit failed", updErr); return json({ error: "We couldn't save your hours right now. Please try again shortly." }, 500); }

      if (placement?.timesheet_approver_email){
        const approverLink = `${PORTAL_PAGE_BASE}?token=${ts.approver_token}`;
        await sendNotification(admin, {
          to: placement.timesheet_approver_email,
          subject: `Hours to approve - ${doctorName}, ${fmtDate(ts.period_start)} to ${fmtDate(ts.period_end)}`,
          html: brandedEmail(
            `<p ${P}>Hi ${escapeHtml(firstName(placement.timesheet_approver_name) || "there")},</p>` +
            `<p ${P}><b>${escapeHtml(doctorName)}</b> has submitted their hours at <b>${escapeHtml(hospitalName)}</b> for <b>${escapeHtml(fmtDate(ts.period_start))} to ${escapeHtml(fmtDate(ts.period_end))}</b>. Here's what they've entered:</p>` +
            hoursTableHtml(updatedEntries),
            { label: "Review and approve hours", url: approverLink },
            `<p ${P}>It takes under a minute: check the hours, type your name and press Approve. If anything doesn't look right, you can request changes instead and we'll ask the doctor to fix it.</p>`
          ),
          linkedType: "hospital", linkedId: ts.hospital_id
        });
        await admin.from("timesheets").update({ approver_link_sent_at: new Date().toISOString() }).eq("id", ts.id);
      }

      return json({ ok: true, doctorName, periodStart: ts.period_start, periodEnd: ts.period_end });
    }

    // approver
    if (ts.status !== "Submitted"){
      const mode = ts.status === "Approved" ? "done" : "waiting";
      return json({ error: "This timesheet isn't waiting on your review right now.", mode }, 409);
    }
    const approverName = String(body.approverName || "").trim();
    const action = String(body.action || "");
    const confirmHours = !!body.confirmHours;
    const changeNotes = String(body.changeNotes || "").trim();

    if (!approverName){
      return json({ error: "Please enter your full name." }, 400);
    }

    if (action === "approve"){
      if (!confirmHours){
        return json({ error: "Please tick the box confirming the hours are accurate before approving." }, 400);
      }
      await admin.from("timesheets").update({
        status: "Approved", approved_by_name: approverName, approved_at: new Date().toISOString(),
        approved_ip: clientIp(req), updated_at: new Date().toISOString()
      }).eq("id", ts.id);

      if (doctorRow?.email){
        await sendNotification(admin, {
          to: doctorRow.email,
          subject: `Your hours have been approved - ${fmtDate(ts.period_start)} to ${fmtDate(ts.period_end)}`,
          html: brandedEmail(
            `<p ${P}>Hi ${escapeHtml(doctorRow.first_name || firstName(doctorName) || "there")},</p>` +
            `<p ${P}>Good news - your hours at <b>${escapeHtml(hospitalName)}</b> for <b>${escapeHtml(fmtDate(ts.period_start))} to ${escapeHtml(fmtDate(ts.period_end))}</b> have been approved by ${escapeHtml(approverName)}. There's nothing more you need to do for this period.</p>`
          ),
          linkedType: "doctor", linkedId: ts.doctor_id
        });
      }

      await createInvoiceAndNotify(admin, ts, placement, doctorRow, hospitalRow);

      return json({ ok: true, status: "Approved", approverName });
    } else {
      await admin.from("timesheets").update({
        status: "Changes requested", approved_by_name: approverName, approved_at: new Date().toISOString(),
        approved_ip: clientIp(req), approver_notes: changeNotes || null, updated_at: new Date().toISOString()
      }).eq("id", ts.id);

      if (doctorRow?.email){
        const doctorLink = `${PORTAL_PAGE_BASE}?token=${ts.doctor_token}`;
        await sendNotification(admin, {
          to: doctorRow.email,
          subject: `Changes needed on your timesheet - ${fmtDate(ts.period_start)} to ${fmtDate(ts.period_end)}`,
          html: brandedEmail(
            `<p ${P}>Hi ${escapeHtml(doctorRow.first_name || firstName(doctorName) || "there")},</p>` +
            `<p ${P}>${escapeHtml(approverName)} has asked for a change to your hours at <b>${escapeHtml(hospitalName)}</b> for <b>${escapeHtml(fmtDate(ts.period_start))} to ${escapeHtml(fmtDate(ts.period_end))}</b>${changeNotes ? ":" : "."}</p>` +
            (changeNotes ? `<p style="margin:0 0 14px 0;padding:10px 14px;background:#F4F8F5;border-left:4px solid #2F5D46;">${escapeHtml(changeNotes)}</p>` : "") +
            `<p ${P}>Your hours are saved - just open them, fix what's needed and submit again.</p>`,
            { label: "Update my hours", url: doctorLink }
          ),
          linkedType: "doctor", linkedId: ts.doctor_id
        });
      }
      return json({ ok: true, status: "Changes requested", approverName });
    }
  }

  return json({ error: "This endpoint doesn't support that request." }, 404);
});

