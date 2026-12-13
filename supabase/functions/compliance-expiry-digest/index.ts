import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Daily compliance expiry email (runs from Supabase cron, no Claude needed).
// Lists every doctor compliance item that expires in the next 30 days or expired in the last 30,
// and emails it to Cydney. Nothing is sent when the list is empty. Doctors are never emailed.
// Same rules as the CRM's Compliance tab: police checks run 12 months from the date issued;
// items marked "Not applicable" are skipped.
//   POST { secret, action: "run" }      (cron, daily)
//   POST { secret, action: "preview" }  -> returns the list, sends nothing
// The secret lives in the app_secrets table (name: compliance_digest), not in this file.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_FULL_API_KEY") || Deno.env.get("RESEND_API_KEY")!;
const FROM = "The Doctor Network <hello@mail.thedoctornetwork.com.au>";
const TO = ["cydney@thedoctornetwork.com.au"];
const CRM = "https://the-doctor-network.github.io/CRM/";
const DAY = 86400000;
const LABELS: Record<string, string> = {
  ahpra: "AHPRA registration", id_verified: "ID verified", right_to_work: "Right to work / VEVO", references: "References",
  police_check: "National police check", wwcc_wa: "Working With Children Check (WA)", immunisations: "Immunisations", indemnity: "Medical indemnity",
};

function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } }); }
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
function sydneyToday(){ return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date()); }
const ms = (iso: string) => Date.parse(iso + "T00:00:00Z");
function au(iso: string){ const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; }
function addMonths(iso: string, n: number){ const d = new Date(iso + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); }

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: sec } = await admin.from("app_secrets").select("value").eq("name", "compliance_digest").maybeSingle();
  if (!sec || !sec.value || body.secret !== sec.value) return json({ error: "Not allowed" }, 403);
  try {
    const today = sydneyToday();
    const { data: rows, error } = await admin.from("doctor_compliance").select("doctor_id, item, issued_date, expiry_date, not_applicable").eq("not_applicable", false);
    if (error) throw error;
    const items = (rows || []).map((r: any) => {
      const expiry = r.item === "police_check" ? (r.issued_date ? addMonths(r.issued_date, 12) : null) : r.expiry_date;
      if (!expiry) return null;
      const left = Math.round((ms(expiry) - ms(today)) / DAY);
      return left <= 30 && left >= -30 ? { doctorId: r.doctor_id, item: r.item, expiry, left } : null;
    }).filter(Boolean) as { doctorId: string, item: string, expiry: string, left: number }[];
    if (!items.length) return json({ ok: true, items: 0 });
    const ids = [...new Set(items.map((i) => i.doctorId))];
    const { data: docs } = await admin.from("doctors").select("id, name").in("id", ids);
    const nameOf: Record<string, string> = {}; (docs || []).forEach((d: any) => { nameOf[d.id] = d.name; });
    items.sort((a, b) => a.left - b.left);
    const line = (i: typeof items[number]) => `Dr ${nameOf[i.doctorId] || "Unknown"} – ${LABELS[i.item] || i.item}: ` +
      (i.left < 0 ? `EXPIRED ${au(i.expiry)} (${-i.left} day${i.left === -1 ? "" : "s"} ago)` : i.left === 0 ? `expires TODAY (${au(i.expiry)})` : `expires ${au(i.expiry)} (in ${i.left} day${i.left === 1 ? "" : "s"})`);
    const expired = items.filter((i) => i.left < 0), soon = items.filter((i) => i.left >= 0);
    if (body.action === "preview") return json({ ok: true, preview: true, items: items.length, lines: items.map(line) });

    const text = "Compliance items that need attention.\n\n" +
      (expired.length ? "EXPIRED\n" + expired.map((i) => "- " + line(i)).join("\n") + "\n\n" : "") +
      (soon.length ? "EXPIRING IN THE NEXT 30 DAYS\n" + soon.map((i) => "- " + line(i)).join("\n") + "\n\n" : "") +
      `Open the CRM: ${CRM}`;
    const li = (i: typeof items[number]) => `<li><a href="${CRM}#/doctors/${esc(i.doctorId)}/compliance">Dr ${esc(nameOf[i.doctorId] || "Unknown")}</a> – ${esc(line(i).split(" – ").slice(1).join(" – "))}</li>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#1d2433;max-width:640px;line-height:1.5;font-size:14px;">
      <p><b>Compliance items that need attention.</b></p>
      ${expired.length ? `<p style="margin:14px 0 4px;color:#B3261E;"><b>Expired</b></p><ul style="margin:0;padding-left:18px;">${expired.map(li).join("")}</ul>` : ""}
      ${soon.length ? `<p style="margin:14px 0 4px;color:#8A5A00;"><b>Expiring in the next 30 days</b></p><ul style="margin:0;padding-left:18px;">${soon.map(li).join("")}</ul>` : ""}
      <p style="color:#667;margin-top:16px;">Each name opens that doctor's Compliance tab in the CRM.</p></div>`;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `tdn-compliance-digest-${today}` },
      body: JSON.stringify({ from: FROM, to: TO, subject: `TASK: Compliance expiring – ${items.length} item${items.length === 1 ? "" : "s"} (${au(today)})`, text, html }),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`Resend ${r.status}: ${t.slice(0, 200)}`);
    return json({ ok: true, items: items.length, sent: true });
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
