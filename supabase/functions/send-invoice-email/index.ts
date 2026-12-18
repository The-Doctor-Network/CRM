import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { PDFDocument, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

// Sends an invoice (or a reminder about one) as a real email via Resend, with the linked
// timesheet auto-attached as a PDF and any of the placement/doctor/hospital's uploaded
// documents (e.g. receipts) attached on request. Mirrors send-email's per-user "send from my
// address" lookup, but builds the actual invoice content itself (line items, totals, and -
// importantly - LIVE bank/payment details looked up fresh at send time, not the invoice's
// from_snapshot, which is only ever captured once at invoice-creation time and would otherwise
// stay blank forever if the agency/doctor bank details were filled in afterwards) so the
// caller only has to supply the human message.
//
// Required secrets: RESEND_API_KEY, RESEND_FROM_EMAIL (same ones send-email already uses).

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const RESEND_FROM_EMAIL = Deno.env.get("RESEND_FROM_EMAIL");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GST_RATE = 0.10;
const MAX_TOTAL_ATTACHMENT_BYTES = 28 * 1024 * 1024; // Resend caps the whole email at 40MB post-base64 (~1.37x raw)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function json(obj: unknown, status = 200){
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
function escapeHtml(s: unknown){
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtDate(iso: string){
  if (!iso) return "";
  try { return new Date(String(iso).slice(0,10) + "T00:00:00").toLocaleDateString("en-AU", { day:"numeric", month:"short", year:"numeric" }); }
  catch { return String(iso); }
}
function fmtMoney(n: number){
  var v = isNaN(n) ? 0 : n;
  return "$" + v.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function invoiceTotals(inv: any){
  var subtotal = 0;
  (inv.line_items || []).forEach((li: any) => {
    var q = parseFloat(li.qty), p = parseFloat(li.unitPrice);
    if (!isNaN(q) && !isNaN(p)) subtotal += q * p;
  });
  var gst = inv.gst_enabled ? subtotal * GST_RATE : 0;
  return { subtotal: subtotal, gst: gst, total: subtotal + gst };
}

async function buildTimesheetPdf(ts: any, doctorName: string, hospitalName: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  let page = doc.addPage([595.28, 841.89]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const left = 50;
  let y = 800;
  function newPageIfNeeded(){
    if (y < 70){ page = doc.addPage([595.28, 841.89]); y = 800; }
  }
  function draw(text: string, opts: any = {}){
    page.drawText(text, { x: opts.x || left, y, size: opts.size || 11, font: opts.bold ? bold : font, color: rgb(0.1,0.12,0.18) });
    if (opts.gap !== 0) y -= (opts.gap || 18);
  }
  draw("TIMESHEET", { size: 20, bold: true, gap: 28 });
  draw(doctorName + " at " + hospitalName, { size: 13, bold: true, gap: 20 });
  draw("Period: " + fmtDate(ts.period_start) + " - " + fmtDate(ts.period_end), { gap: 16 });
  draw("Status: " + (ts.status || ""), { gap: 26 });
  draw("Date", { bold: true, gap: 0 });
  draw("Start - finish", { bold: true, x: left+95, gap: 0 });
  draw("Break", { bold: true, x: left+215, gap: 0 });
  draw("Hours", { bold: true, x: left+270, gap: 0 });
  draw("Notes", { bold: true, x: left+320, gap: 18 });
  page.drawLine({ start: { x: left, y: y+10 }, end: { x: 545, y: y+10 }, thickness: 0.5, color: rgb(0.85,0.85,0.85) });
  y -= 6;
  let total = 0;
  (ts.entries || []).forEach((e: any) => {
    newPageIfNeeded();
    var hrs = parseFloat(e.hours);
    if (!isNaN(hrs)) total += hrs;
    draw(fmtDate(e.date), { size: 10, gap: 0 });
    draw(e.start && e.end ? String(e.start) + " - " + String(e.end) : "", { size: 10, x: left+95, gap: 0 });
    draw(parseInt(e.breakMins, 10) > 0 ? parseInt(e.breakMins, 10) + " min" : "", { size: 10, x: left+215, gap: 0 });
    draw(String(e.hours || "0"), { size: 10, x: left+270, gap: 0 });
    draw(String(e.notes || "").slice(0,42), { size: 10, x: left+320, gap: 16 });
  });
  y -= 10;
  newPageIfNeeded();
  draw("Total hours: " + total, { size: 13, bold: true });
  if (ts.approved_by_name){
    draw("Approved by " + ts.approved_by_name + (ts.approved_at ? " on " + fmtDate(String(ts.approved_at).slice(0,10)) : ""), { size: 10, gap: 0 });
  }
  return await doc.save();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!RESEND_API_KEY){
    return json({ error: "Email sending is not configured yet - RESEND_API_KEY secret is missing." }, 500);
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }

  const invoiceId = String(body.invoiceId || "").trim();
  const to = String(body.to || "").trim().toLowerCase();
  const subject = String(body.subject || "").trim();
  const message = String(body.message || "").trim();
  const isReminder = !!body.isReminder;
  const includeTimesheet = !!body.includeTimesheet;
  // Optional CC list (e.g. the doctor, copied in when we send their invoice on their behalf).
  const cc: string[] = (Array.isArray(body.cc) ? body.cc : [])
    .map((x: any) => String(x || "").trim().toLowerCase())
    .filter((x: string) => x.includes("@") && x !== to).slice(0, 5);
  const documentIds: string[] = Array.isArray(body.documentIds) ? body.documentIds.filter((x: any) => typeof x === "string") : [];

  if (!invoiceId || !to || !to.includes("@") || !subject){
    return json({ error: "Missing or invalid invoice, recipient, or subject." }, 400);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  let sentBy: string | null = null;
  let userId: string | null = null;
  try {
    const authHeader = req.headers.get("Authorization") || "";
    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
    const { data: userData } = await userClient.auth.getUser();
    sentBy = userData?.user?.email || null;
    userId = userData?.user?.id || null;
  } catch (_e) { /* non-fatal */ }

  const { data: inv } = await admin.from("invoices").select("*").eq("id", invoiceId).maybeSingle();
  if (!inv) return json({ error: "That invoice could not be found." }, 404);

  const { data: optOut } = await admin.from("email_optouts").select("email").eq("email", to).maybeSingle();
  if (optOut) return json({ error: "This recipient has unsubscribed and cannot be emailed." }, 409);

  // Respect doctor-level email blocks (e.g. a bulk-imported candidate list held back for a
  // period) - matches the same check in send-email, so invoice emails can't slip past it either.
  const { data: blockedDoctor } = await admin.from("doctors").select("id").eq("email", to).eq("email_blocked", true).limit(1).maybeSingle();
  if (blockedDoctor) return json({ error: "This doctor is currently blocked from email sends." }, 409);

  // Sender address - same per-user lookup as send-email.
  let fromEmail = RESEND_FROM_EMAIL;
  let replyTo: string | undefined = undefined;
  if (userId){
    const { data: mySettings } = await admin.from("user_settings").select("send_from_email, display_name").eq("id", userId).maybeSingle();
    if (mySettings?.send_from_email){
      fromEmail = mySettings.display_name ? `${mySettings.display_name} <${mySettings.send_from_email}>` : mySettings.send_from_email;
      replyTo = mySettings.send_from_email;
    }
  }
  if (!fromEmail){
    return json({ error: "Email sending is not configured yet - set a sending address in Settings, or ask an admin to set RESEND_FROM_EMAIL." }, 500);
  }

  const from = inv.from_snapshot || {};
  const to_ = inv.to_snapshot || {};
  const totals = invoiceTotals(inv);

  // Live bank/payment details, looked up fresh right now rather than trusting the invoice's
  // from_snapshot (captured once, when the invoice was created - if bank details get added or
  // changed afterwards, the snapshot would otherwise stay blank/stale forever).
  let bankAccountName = "", bankBsb = "", bankAccountNumber = "", abn = from.abn || "";
  if (inv.type === "agency"){
    const { data: agency } = await admin.from("agency_settings").select("*").limit(1).maybeSingle();
    if (agency){
      bankAccountName = agency.bank_account_name || ""; bankBsb = agency.bank_bsb || ""; bankAccountNumber = agency.bank_account_number || "";
      abn = agency.abn || abn;
    }
  } else if (inv.doctor_id){
    const { data: doctorRow } = await admin.from("doctors").select("bank_account_name, bank_bsb, bank_account_number, abn").eq("id", inv.doctor_id).maybeSingle();
    if (doctorRow){
      bankAccountName = doctorRow.bank_account_name || ""; bankBsb = doctorRow.bank_bsb || ""; bankAccountNumber = doctorRow.bank_account_number || "";
      abn = doctorRow.abn || abn;
    }
  }

  const lineItemsHtml = (inv.line_items || []).map((li: any) => {
    const amt = (parseFloat(li.qty)||0) * (parseFloat(li.unitPrice)||0);
    return `<tr><td style="padding:6px 8px;border-bottom:1px solid #E1E7F2;">${escapeHtml(li.description)}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #E1E7F2;text-align:right;">${escapeHtml(li.qty)}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #E1E7F2;text-align:right;">${escapeHtml(fmtMoney(parseFloat(li.unitPrice)||0))}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #E1E7F2;text-align:right;">${escapeHtml(fmtMoney(amt))}</td></tr>`;
  }).join("");

  const bankHtml = (bankAccountName || bankBsb || bankAccountNumber) ?
    `<p style="font-size:13px;color:#333;"><strong>Payment details</strong><br/>` +
      (bankAccountName ? `Account name: ${escapeHtml(bankAccountName)}<br/>` : "") +
      (bankBsb ? `BSB: ${escapeHtml(bankBsb)}<br/>` : "") +
      (bankAccountNumber ? `Account number: ${escapeHtml(bankAccountNumber)}<br/>` : "") +
    `</p>` : "";

  const reminderBanner = isReminder ?
    `<p style="background:#FFF4E5;border:1px solid #F5C97A;border-radius:6px;padding:10px 14px;font-size:13px;color:#7A5A1E;">` +
    `<strong>Friendly reminder</strong> - this invoice ${inv.due_date ? ("was due " + escapeHtml(fmtDate(inv.due_date))) : "is still outstanding"} and appears not to have been paid yet.</p>` : "";

  const html = `<p>${escapeHtml(message).replace(/\n/g,"<br/>")}</p>` +
    reminderBanner +
    `<div style="margin:20px 0;padding:16px;border:1px solid #E1E7F2;border-radius:8px;">` +
      `<p style="font-size:13px;color:#333;margin:0 0 10px;"><strong>Tax invoice ${escapeHtml(inv.invoice_number)}</strong><br/>` +
      `Issue date: ${escapeHtml(fmtDate(inv.issue_date))}${inv.due_date ? ("<br/>Due date: " + escapeHtml(fmtDate(inv.due_date))) : ""}${to_.poNumber ? ("<br/>PO number: " + escapeHtml(to_.poNumber)) : ""}</p>` +
      `<table style="width:100%;border-collapse:collapse;font-size:13px;">` +
        `<thead><tr><th style="text-align:left;padding:6px 8px;border-bottom:2px solid #333;">Description</th><th style="text-align:right;padding:6px 8px;border-bottom:2px solid #333;">Qty</th><th style="text-align:right;padding:6px 8px;border-bottom:2px solid #333;">Unit price</th><th style="text-align:right;padding:6px 8px;border-bottom:2px solid #333;">Amount</th></tr></thead>` +
        `<tbody>${lineItemsHtml}</tbody>` +
      `</table>` +
      `<div style="text-align:right;font-size:13px;margin-top:10px;">` +
        `<div>Subtotal: ${escapeHtml(fmtMoney(totals.subtotal))}</div>` +
        (inv.gst_enabled ? `<div>GST (10%): ${escapeHtml(fmtMoney(totals.gst))}</div>` : "") +
        `<div style="font-size:15px;font-weight:700;margin-top:4px;">Total due: ${escapeHtml(fmtMoney(totals.total))}</div>` +
      `</div>` +
      (abn ? `<p style="font-size:12px;color:#57607A;margin-top:10px;">ABN: ${escapeHtml(abn)}</p>` : "") +
      bankHtml +
      (inv.notes ? `<p style="font-size:13px;color:#333;">${escapeHtml(inv.notes)}</p>` : "") +
    `</div>`;

  // Attachments
  const attachments: { filename: string; content: string }[] = [];
  let totalAttachmentBytes = 0;

  if (includeTimesheet && inv.timesheet_id){
    const { data: ts } = await admin.from("timesheets").select("*").eq("id", inv.timesheet_id).maybeSingle();
    if (ts){
      const [{ data: doctorRow2 }, { data: hospitalRow2 }] = await Promise.all([
        admin.from("doctors").select("name").eq("id", ts.doctor_id).maybeSingle(),
        admin.from("hospitals").select("name").eq("id", ts.hospital_id).maybeSingle()
      ]);
      const pdfBytes = await buildTimesheetPdf(ts, doctorRow2?.name || "the doctor", hospitalRow2?.name || "the hospital");
      totalAttachmentBytes += pdfBytes.byteLength;
      attachments.push({ filename: `Timesheet ${fmtDate(ts.period_start)} - ${fmtDate(ts.period_end)}.pdf`, content: encodeBase64(pdfBytes) });
    }
  }

  if (documentIds.length){
    const { data: docRows } = await admin.from("documents").select("*").in("id", documentIds);
    for (const docRow of (docRows || [])){
      if (totalAttachmentBytes + (docRow.size || 0) > MAX_TOTAL_ATTACHMENT_BYTES){
        return json({ error: `These attachments are too large to email together (over ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES/1024/1024)}MB combined) - try sending with fewer documents attached.` }, 413);
      }
      const { data: fileBlob, error: dlErr } = await admin.storage.from("documents").download(docRow.storage_path);
      if (dlErr || !fileBlob){ console.error("download failed for", docRow.storage_path, dlErr); continue; }
      const bytes = new Uint8Array(await fileBlob.arrayBuffer());
      totalAttachmentBytes += bytes.byteLength;
      attachments.push({ filename: docRow.name, content: encodeBase64(bytes) });
    }
  }

  const resendRes = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: fromEmail, to: [to], cc: cc.length ? cc : undefined, subject, html, reply_to: replyTo,
      attachments: attachments.length ? attachments : undefined
    })
  });
  const resendJson = await resendRes.json().catch(() => ({} as any));

  await admin.from("sent_emails").insert({
    linked_type: "invoice", linked_id: invoiceId, to_email: to, subject,
    resend_message_id: resendJson?.id || null, status: resendRes.ok ? "sent" : "failed",
    sent_by: sentBy, error: resendRes.ok ? null : JSON.stringify(resendJson)
  });

  if (!resendRes.ok){
    return json({ error: resendJson?.message || "Failed to send email" }, 502);
  }
  return json({ ok: true, id: resendJson.id, attachmentCount: attachments.length });
});

