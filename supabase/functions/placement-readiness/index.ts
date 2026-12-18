import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Placement readiness emails (run from Supabase cron, no Claude needed). Emails go to Cydney only.
// Every placement has four readiness items: credentialing, travel, car hire, accommodation.
// Each is Not started / In progress / Done / Not needed (blank counts as Not started; for permanent
// placements blank travel, car hire and accommodation count as Not needed).
//   POST { secret, action: "new" }     (cron, every 15 min) -> "start credentialing" email + CRM task for each new placement
//   POST { secret, action: "daily" }   (cron, 8am Sydney)   -> Monday: weekly list of everything not ready
//                                                              any day: one-off alert when a placement gets inside 4 weeks not ready
//                                                              Tue-Sun: daily list of placements starting within 2 weeks not ready
//   POST { secret, action: "weekly" }  -> send the weekly list now, whatever the day
//   POST { secret, action: "preview" } -> returns what would be sent, sends nothing
// The secret lives in the app_secrets table (name: placement_readiness), not in this file.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_FULL_API_KEY") || Deno.env.get("RESEND_API_KEY")!;
const FROM = "The Doctor Network <hello@mail.thedoctornetwork.com.au>";
const TO = ["cydney@thedoctornetwork.com.au"];
const OWNER = "57a75a29-58c8-493c-9b76-fd9a52913429"; // Cydney
const CRM = "https://the-doctor-network.github.io/CRM/";
const DAY = 86400000;
const WINDOW_DAYS = 28;  // "at least 4 weeks out"
const DAILY_DAYS = 14;   // daily reminders inside 2 weeks

function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } }); }
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
function sydneyToday(){ return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(new Date()); }
function sydneyWeekday(){ return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", weekday: "long" }).format(new Date()); }
const ms = (iso: string) => Date.parse(iso + "T00:00:00Z");
function au(iso: string){ const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; }
const rid = (p: string) => p + "_" + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
const isOpen = (v: string) => v !== "Done" && v !== "Not needed";

type Item = { key: string, label: string, status: string, note: string };
type Row = { id: string, doctorId: string, doctor: string, hospital: string, type: string, start: string, left: number, items: Item[], open: Item[], alerted: boolean };

function itemsFor(p: any): Item[] {
  const perm = p.placement_type === "Permanent";
  const st = (v: string | null, permDefault: boolean) => v || (perm && permDefault ? "Not needed" : "Not started");
  return [
    { key: "cred", label: "Credentialing", status: st(p.cred_status, false), note: p.cred_outstanding || "" },
    { key: "travel", label: "Travel", status: st(p.travel_status, true), note: p.travel_note || "" },
    { key: "vehicle", label: "Car hire", status: st(p.vehicle_status, true), note: p.vehicle_note || "" },
    { key: "accommodation", label: "Accommodation", status: st(p.accommodation_status, true), note: p.accommodation_note || "" },
  ];
}
const openText = (r: Row) => r.open.map((i) => `${i.label}: ${i.status}${i.note ? " (" + i.note + ")" : ""}`).join("; ");
const when = (r: Row) => r.left === 0 ? "starts TODAY" : r.left === 1 ? "starts tomorrow" : `starts ${au(r.start)} (in ${r.left} days)`;
const lineText = (r: Row) => `Dr ${r.doctor} – ${r.hospital}, ${when(r)}. Still open: ${openText(r)}`;
const lineHtml = (r: Row) => `<li style="margin-bottom:8px;"><a href="${CRM}#/placements/${esc(r.id)}"><b>Dr ${esc(r.doctor)}</b> – ${esc(r.hospital)}</a>, ${esc(when(r))}<br><span style="color:#444;">Still open: ${esc(openText(r))}</span></li>`;

async function send(subject: string, text: string, html: string, key: string){
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: FROM, to: TO, subject, text, html }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Resend ${r.status}: ${t.slice(0, 200)}`);
}
const wrap = (inner: string) => `<div style="font-family:Arial,Helvetica,sans-serif;color:#1d2433;max-width:640px;line-height:1.5;font-size:14px;">${inner}<p style="color:#667;margin-top:16px;">Each name opens that placement in the CRM. Update the Readiness section there and it drops off this list.</p></div>`;

Deno.serve(async (req) => {
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: sec } = await admin.from("app_secrets").select("value").eq("name", "placement_readiness").maybeSingle();
  if (!sec || !sec.value || body.secret !== sec.value) return json({ error: "Not allowed" }, 403);
  const action = body.action || "preview";
  try {
    const today = sydneyToday();
    const { data: pl, error } = await admin.from("placements")
      .select("id, doctor_id, hospital_id, placement_type, status, start_date, cred_status, cred_outstanding, travel_status, vehicle_status, accommodation_status, travel_note, vehicle_note, accommodation_note, readiness_start_emailed_at, readiness_4wk_emailed_at")
      .in("status", ["Upcoming", "Active"]);
    if (error) throw error;
    const all = pl || [];
    const dIds = [...new Set(all.map((p: any) => p.doctor_id).filter(Boolean))];
    const hIds = [...new Set(all.map((p: any) => p.hospital_id).filter(Boolean))];
    const { data: docs } = dIds.length ? await admin.from("doctors").select("id, name").in("id", dIds) : { data: [] as any[] };
    const { data: hos } = hIds.length ? await admin.from("hospitals").select("id, name").in("id", hIds) : { data: [] as any[] };
    const dn: Record<string, string> = {}; (docs || []).forEach((d: any) => { dn[d.id] = d.name; });
    const hn: Record<string, string> = {}; (hos || []).forEach((h: any) => { hn[h.id] = h.name; });
    const toRow = (p: any): Row => {
      const items = itemsFor(p);
      return { id: p.id, doctorId: p.doctor_id, doctor: dn[p.doctor_id] || "Unknown", hospital: hn[p.hospital_id] || "hospital not set", type: p.placement_type || "",
        start: p.start_date, left: p.start_date ? Math.round((ms(p.start_date) - ms(today)) / DAY) : 9999, items, open: items.filter((i) => isOpen(i.status)), alerted: !!p.readiness_4wk_emailed_at };
    };

    // ---- new placements: "start credentialing" email + CRM task ----
    const fresh = all.filter((p: any) => !p.readiness_start_emailed_at).map(toRow);
    // ---- not-ready placements that haven't started yet ----
    const notReady = all.filter((p: any) => p.status === "Upcoming" && p.start_date && p.start_date >= today).map(toRow).filter((r) => r.open.length).sort((a, b) => a.left - b.left);
    const inWindow = notReady.filter((r) => r.left <= WINDOW_DAYS);
    const later = notReady.filter((r) => r.left > WINDOW_DAYS);
    const newlyInWindow = inWindow.filter((r) => !r.alerted);
    const within2wk = notReady.filter((r) => r.left <= DAILY_DAYS);
    const monday = sydneyWeekday() === "Monday";

    if (action === "preview"){
      return json({ ok: true, preview: true, today, weekday: sydneyWeekday(),
        new_placements: fresh.map((r) => `Dr ${r.doctor} – ${r.hospital}, starts ${r.start ? au(r.start) : "date not set"}`),
        weekly_overdue: inWindow.map(lineText), weekly_later: later.map(lineText),
        four_week_alerts_due: newlyInWindow.map(lineText), daily_within_2_weeks: within2wk.map(lineText) });
    }
    const out: Record<string, unknown> = { ok: true, action };

    if (action === "new"){
      for (const r of fresh){
        const subject = `TASK: Start credentialing – Dr ${r.doctor} at ${r.hospital}` + (r.start ? ` (starts ${au(r.start)})` : "");
        const text = `A new placement has been added: Dr ${r.doctor} at ${r.hospital}` + (r.start ? `, starting ${au(r.start)}` : "") + `.\n\nTo do:\n` +
          r.items.filter((i) => i.status !== "Not needed").map((i) => `- ${i.label}`).join("\n") +
          `\n\nUpdate the Readiness section on the placement as you go:\n${CRM}#/placements/${r.id}`;
        const html = wrap(`<p><b>A new placement has been added:</b> Dr ${esc(r.doctor)} at ${esc(r.hospital)}${r.start ? ", starting " + au(r.start) : ""}.</p><p style="margin:14px 0 4px;"><b>To do</b></p><ul style="margin:0;padding-left:18px;">${r.items.filter((i) => i.status !== "Not needed").map((i) => `<li>${esc(i.label)}</li>`).join("")}</ul><p><a href="${CRM}#/placements/${esc(r.id)}">Open the placement</a></p>`);
        await send(subject, text, html, `tdn-readiness-new-${r.id}`);
        await admin.from("tasks").insert({ id: rid("task_ready"), title: `Start credentialing: Dr ${r.doctor} at ${r.hospital}` + (r.start ? ` (starts ${au(r.start)})` : "") + `. Also sort travel, car hire and accommodation.`,
          due_date: today, done: false, linked_type: "doctor", linked_id: r.doctorId, owner_user_id: OWNER });
        await admin.from("placements").update({ readiness_start_emailed_at: new Date().toISOString() }).eq("id", r.id);
      }
      out.new_emails = fresh.length;
      return json(out);
    }

    // ---- one-off alert when a placement gets inside 4 weeks and isn't ready ----
    if (action === "daily"){
      for (const r of newlyInWindow){
        const subject = `TASK: NOT READY – Dr ${r.doctor} at ${r.hospital} ${r.left <= 0 ? "starts today" : "starts in " + r.left + " day" + (r.left === 1 ? "" : "s")}`;
        const text = `This placement is inside 4 weeks of its start date and isn't fully ready.\n\n- ${lineText(r)}\n\nOpen the placement: ${CRM}#/placements/${r.id}`;
        const html = wrap(`<p style="color:#B3261E;"><b>This placement is inside 4 weeks of its start date and isn't fully ready.</b></p><ul style="margin:0;padding-left:18px;">${lineHtml(r)}</ul>`);
        await send(subject, text, html, `tdn-readiness-4wk-${r.id}`);
        await admin.from("placements").update({ readiness_4wk_emailed_at: new Date().toISOString() }).eq("id", r.id);
      }
      out.four_week_alerts = newlyInWindow.length;
    }

    // ---- weekly list (Mondays, or on demand) ----
    if (action === "weekly" || (action === "daily" && monday)){
      if (notReady.length){
        const subject = `TASK: Credentialing and placement readiness – ${notReady.length} not ready (${au(today)})`;
        const text = "Placements that aren't fully ready yet.\n\n" +
          (inWindow.length ? "OVERDUE (STARTS WITHIN 4 WEEKS)\n" + inWindow.map((r) => "- " + lineText(r)).join("\n") + "\n\n" : "") +
          (later.length ? "STILL TO COMPLETE\n" + later.map((r) => "- " + lineText(r)).join("\n") + "\n\n" : "") + `Open the CRM: ${CRM}#/placements`;
        const html = wrap(`<p><b>Placements that aren't fully ready yet.</b></p>` +
          (inWindow.length ? `<p style="margin:14px 0 4px;color:#B3261E;"><b>Overdue (starts within 4 weeks)</b></p><ul style="margin:0;padding-left:18px;">${inWindow.map(lineHtml).join("")}</ul>` : "") +
          (later.length ? `<p style="margin:14px 0 4px;color:#8A5A00;"><b>Still to complete</b></p><ul style="margin:0;padding-left:18px;">${later.map(lineHtml).join("")}</ul>` : ""));
        await send(subject, text, html, `tdn-readiness-weekly-${today}`);
      }
      out.weekly_items = notReady.length;
    } else if (action === "daily"){
      // ---- daily list inside 2 weeks (Tue-Sun; Monday's weekly email already covers these) ----
      const list = within2wk.filter((r) => !newlyInWindow.some((n) => n.id === r.id));
      if (list.length){
        const subject = `TASK: Starting within 2 weeks and not ready – ${list.map((r) => "Dr " + r.doctor).join(", ")}`;
        const text = "These placements start within 2 weeks and aren't fully ready.\n\n" + list.map((r) => "- " + lineText(r)).join("\n") + `\n\nOpen the CRM: ${CRM}#/placements`;
        const html = wrap(`<p style="color:#B3261E;"><b>These placements start within 2 weeks and aren't fully ready.</b></p><ul style="margin:0;padding-left:18px;">${list.map(lineHtml).join("")}</ul>`);
        await send(subject, text, html, `tdn-readiness-daily-${today}`);
      }
      out.daily_items = list.length;
    }
    return json(out);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
