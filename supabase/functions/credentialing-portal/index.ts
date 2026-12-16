import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import * as nsw from "./forms.ts";
import * as pay from "./payment.ts";
import * as custom from "./custom.ts";

// Form sets: each pack's form_set picks one. Same interface in every module.
const SETS: Record<string, any> = { [nsw.FORM_SET_ID]: nsw, [pay.FORM_SET_ID]: pay };
const FORMS_BASE = nsw.FORMS_BASE;

// Credentialing Platform - public JSON API behind thedoctornetwork.com.au/credentialing.
// Same pattern as agreement-portal: the static page renders, this function holds the data.
//
// Every request is POST { token, code, action, ... } - the 6-digit access code (texted to the
// doctor separately) is checked on every call, so the link alone shows nothing. 5 wrong codes
// lock the pack until a recruiter resets it.
//
//   action "load"   -> pack title, schema, current values (prefill overlaid with saved answers)
//   action "save"   -> { answers } saves progress (so the doctor can come back later)
//   action "sign"   -> { answers, typedName, signaturePng } validates, records the signature
//   action "build"  -> { form } builds ONE signed PDF and files it on the doctor's Documents tab
//                      (one form per request keeps each call well inside edge CPU limits)
//   action "finish" -> marks submitted, adds a CRM note + task, emails the recruiter and doctor
//
// Secrets: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (auto), RESEND_API_KEY / RESEND_FROM_EMAIL.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const RESEND_FROM_EMAIL = Deno.env.get("RESEND_FROM_EMAIL");
const RECRUITER_EMAIL = "cydney@thedoctornetwork.com.au";
const CRM_BASE = "https://the-doctor-network.github.io/CRM/";
const MAX_ATTEMPTS = 5;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const rid = (p: string) => p + crypto.randomUUID().replace(/-/g, "").slice(0, 10);

async function sha256Hex(text: string){
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEq(a: string, b: string){
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function clientIp(req: Request){
  const xf = req.headers.get("x-forwarded-for");
  return xf ? xf.split(",")[0].trim() : (req.headers.get("cf-connecting-ip") || "");
}
function sydneyDate(d: Date){
  const p = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value || "";
  return `${g("day")}/${g("month")}/${g("year")}`;
}
function sydneyLong(d: Date){
  try { return d.toLocaleString("en-AU", { timeZone: "Australia/Sydney", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }); }
  catch { return d.toISOString(); }
}
function toBase64(bytes: Uint8Array){
  let bin = ""; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

// Only accept answers for fields the schema knows about, with sane sizes.
function cleanAnswers(S: any, raw: any){
  const FIELD_IDS = new Set<string>(S.ALL_FIELDS.map((f: any) => f.id).concat(S.ALL_FIELDS.filter((f: any) => f.details).map((f: any) => f.id + "_details")));
  const READONLY = new Set<string>(S.ALL_FIELDS.filter((f: any) => f.readonly).map((f: any) => f.id));
  const out: any = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)){
    if (!FIELD_IDS.has(k) || READONLY.has(k)) continue;
    if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.slice(0, 1500);
    else if (Array.isArray(v)) out[k] = v.slice(0, 6).map((row: any) => {
      const r: any = {};
      if (row && typeof row === "object") for (const [rk, rv] of Object.entries(row)) if (typeof rv === "string" && /^[a-z0-9_]{1,20}$/.test(rk)) r[rk] = rv.slice(0, 200);
      return r;
    });
  }
  return out;
}
function changedFrom(S: any, prefill: any, answers: any){
  const ch: string[] = [];
  for (const [k, v] of Object.entries(answers)){
    if (k in prefill && JSON.stringify(prefill[k]) !== JSON.stringify(v) && typeof v !== "boolean"){
      const f = S.ALL_FIELDS.find((x: any) => x.id === k);
      if (f && (f.source || S === pay)) ch.push(k);
    }
  }
  return ch;
}

const formCache = new Map<string, Uint8Array>();
async function fetchForm(file: string){
  if (formCache.has(file)) return formCache.get(file)!;
  const res = await fetch(FORMS_BASE + file);
  if (!res.ok) throw new Error(`Could not load form ${file} (${res.status})`);
  const b = new Uint8Array(await res.arrayBuffer());
  formCache.set(file, b);
  return b;
}

async function sendEmail(admin: any, o: { to: string; subject: string; html: string; attachments?: any[]; linkedId: string; replyTo?: string }){
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) return { ok: false };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: [o.to], reply_to: o.replyTo, subject: o.subject, html: o.html, attachments: o.attachments })
    });
    const body = await res.json().catch(() => ({} as any));
    await admin.from("sent_emails").insert({ linked_type: "doctor", linked_id: o.linkedId, to_email: o.to, subject: o.subject, resend_message_id: body?.id || null, status: res.ok ? "sent" : "failed", sent_by: "system", error: res.ok ? null : JSON.stringify(body) });
    return { ok: res.ok };
  } catch (e){ console.error("email failed", e); return { ok: false }; }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Not supported." }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { return json({ error: "Something went wrong. Please try again." }, 400); }

  const token = String(body.token || "").trim();
  if (!/^[a-f0-9]{32,64}$/.test(token)) return json({ error: "This link is missing or incomplete. Please ask The Doctor Network to resend it." }, 400);
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: pack } = await admin.from("credentialing_packs").select("*").eq("token", token).maybeSingle();
  if (!pack) return json({ error: "This link is invalid or has been replaced. Please ask The Doctor Network for a new one." }, 404);
  const S: any = pack.form_set === custom.FORM_SET_ID ? custom.makeSet(pack) : SETS[pack.form_set];
  if (!S) return json({ error: "This link isn't set up correctly. Please contact The Doctor Network." }, 500);
  const { SCHEMA, ALL_FIELDS, FORMS, validate, buildPdfs, META } = S;

  // ---- access code ----
  if (pack.locked_at) return json({ error: "This link has been locked after too many incorrect codes. Please contact The Doctor Network to unlock it.", locked: true }, 423);
  if (new Date(pack.expires_at) < new Date() && pack.status !== "submitted") return json({ error: "This link has expired. Please ask The Doctor Network for a new one." }, 410);
  const code = String(body.code || "").replace(/\D/g, "");
  const ok = code.length === 6 && timingSafeEq(await sha256Hex(pack.code_salt + code), pack.code_hash);
  if (!ok){
    const attempts = (pack.failed_attempts || 0) + 1;
    const upd: any = { failed_attempts: attempts };
    if (attempts >= MAX_ATTEMPTS) upd.locked_at = new Date().toISOString();
    await admin.from("credentialing_packs").update(upd).eq("id", pack.id);
    if (attempts >= MAX_ATTEMPTS) return json({ error: "Too many incorrect codes - this link is now locked. Please contact The Doctor Network.", locked: true }, 423);
    return json({ error: `That code isn't right. ${MAX_ATTEMPTS - attempts} ${MAX_ATTEMPTS - attempts === 1 ? "try" : "tries"} left.`, badCode: true }, 401);
  }
  if (pack.failed_attempts) await admin.from("credentialing_packs").update({ failed_attempts: 0 }).eq("id", pack.id);

  const { data: doc } = await admin.from("doctors").select("id, name, first_name, email").eq("id", pack.doctor_id).maybeSingle();
  const firstName = doc?.first_name || String(doc?.name || "").split(/\s+/)[0] || "";
  // keys starting with "_" (e.g. a custom pack's definition) never go to the browser
  const strip = (o: any) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith("_")));
  const values = () => strip({ ...(pack.prefill || {}), ...(pack.answers || {}) });
  const fetcher = S.fromStorage
    ? async (p: string) => { const { data, error } = await admin.storage.from("documents").download(p); if (error || !data) throw error || new Error("form missing"); return new Uint8Array(await data.arrayBuffer()); }
    : fetchForm;
  const action = String(body.action || "load");

  if (action === "load"){
    if (!pack.opened_at) await admin.from("credentialing_packs").update({ opened_at: new Date().toISOString(), status: pack.status === "sent" ? "opened" : pack.status }).eq("id", pack.id);
    return json({
      status: pack.status, title: pack.title, client: pack.client, firstName,
      schema: SCHEMA, values: values(), prefill: strip(pack.prefill),
      files: (S.FILES || []).map((f: any) => ({ id: f.id, name: f.name })),
      intro: META.intro(FORMS.length), signIntro: META.signIntro, doneNote: META.doneNote,
      forms: FORMS.map((f: any) => ({ key: f.key, title: f.title, short: f.short, signedByDoctor: f.signedByDoctor, wetSign: !!f.wetSign, note: f.note || "" })),
      submittedAt: pack.submitted_at, builtForms: Object.keys(pack.built_forms || {}),
    });
  }

  if (action === "file"){
    const f = (S.FILES || []).find((x: any) => x.id === String(body.id || ""));
    if (!f) return json({ error: "File not found." }, 404);
    const { data, error } = await admin.storage.from("documents").createSignedUrl(f.path, 900, { download: f.name });
    if (error || !data) return json({ error: "Couldn't open that file. Please try again." }, 500);
    return json({ url: data.signedUrl });
  }

  if (pack.status === "submitted") return json({ error: "These forms have already been signed and sent - thank you!", status: "submitted" }, 409);

  if (action === "save"){
    const answers = { ...(pack.answers || {}), ...cleanAnswers(S, body.answers) };
    await admin.from("credentialing_packs").update({ answers, last_saved_at: new Date().toISOString(), status: pack.status === "signing" ? "signing" : "in_progress", changed_fields: changedFrom(S, pack.prefill || {}, answers) }).eq("id", pack.id);
    return json({ ok: true });
  }

  if (action === "sign"){
    const answers = { ...(pack.answers || {}), ...cleanAnswers(S, body.answers) };
    const d = { ...(pack.prefill || {}), ...answers };
    const problems = validate(d);
    if (problems.length) return json({ error: "A few things still need your attention.", problems }, 422);
    const typedName = String(body.typedName || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (typedName.length < 3) return json({ error: "Please type your full name." }, 400);
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.signaturePng || ""));
    if (!m) return json({ error: "Please draw your signature in the box." }, 400);
    let sig: Uint8Array;
    try { sig = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)); } catch { return json({ error: "Please draw your signature again." }, 400); }
    if (sig.length < 300 || sig.length > 600_000 || sig[0] !== 0x89 || sig[1] !== 0x50) return json({ error: "Please draw your signature again." }, 400);
    const now = new Date();
    const sigPath = `doctor/${pack.doctor_id}/${pack.id}_signature.png`;
    const up = await admin.storage.from("documents").upload(sigPath, sig, { contentType: "image/png", upsert: true });
    if (up.error) return json({ error: "We couldn't save your signature. Please try again." }, 500);
    await admin.from("credentialing_packs").update({
      answers, status: "signing", signed_at: now.toISOString(), signed_date_label: sydneyDate(now), signed_ip: clientIp(req),
      signed_user_agent: (req.headers.get("user-agent") || "").slice(0, 400), typed_name: typedName, signature_storage_path: sigPath,
      changed_fields: changedFrom(S, pack.prefill || {}, answers), built_forms: {}
    }).eq("id", pack.id);
    return json({ ok: true, forms: FORMS.map((f) => f.key) });
  }

  if (action === "build"){
    if (pack.status !== "signing" || !pack.signature_storage_path) return json({ error: "Please sign first." }, 409);
    const key = String(body.form || "");
    const def = FORMS.find((f) => f.key === key);
    if (!def) return json({ error: "Unknown form." }, 400);
    if ((pack.built_forms || {})[key]) return json({ ok: true, already: true });
    try {
      const { data: sigBlob, error: sErr } = await admin.storage.from("documents").download(pack.signature_storage_path);
      if (sErr || !sigBlob) throw sErr || new Error("signature missing");
      const d = { ...(pack.prefill || {}), ...(pack.answers || {}) };
      const built = await buildPdfs({ d, signaturePng: new Uint8Array(await sigBlob.arrayBuffer()), signedDate: pack.signed_date_label, fetchForm: fetcher, only: key, audit: { signedAtIso: pack.signed_at, ip: pack.signed_ip, packId: pack.id } });
      const f = built[0];
      const safeName = String(doc?.name || pack.typed_name || "Doctor").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
      const fileName = `${String(pack.client || "NSW_Health").replace(/[^A-Za-z0-9]+/g, "_")}_${def.short.replace(/[^A-Za-z0-9]+/g, "_")}_${safeName}_${pack.signed_at.slice(0, 10)}.pdf`.replace(/_+/g, "_");
      const docId = rid("doc_file_cred_");
      const storagePath = `doctor/${pack.doctor_id}/${docId}_${fileName}`;
      const up = await admin.storage.from("documents").upload(storagePath, f.bytes, { contentType: "application/pdf", upsert: false });
      if (up.error) throw up.error;
      const { error: dErr } = await admin.from("documents").insert({
        id: docId, linked_type: "doctor", linked_id: pack.doctor_id, name: fileName, mime_type: "application/pdf", size: f.bytes.length,
        uploaded_at: new Date().toISOString(), uploaded_by: "Credentialing Platform", storage_path: storagePath, category: def.category
      });
      if (dErr) throw dErr;
      // re-read to merge safely with any parallel build
      const { data: fresh } = await admin.from("credentialing_packs").select("built_forms").eq("id", pack.id).single();
      await admin.from("credentialing_packs").update({ built_forms: { ...(fresh?.built_forms || {}), [key]: docId } }).eq("id", pack.id);
      return json({ ok: true });
    } catch (e){
      console.error("build failed", key, e);
      return json({ error: `We couldn't prepare the ${def.short} form. Please try again.`, detail: String((e as any)?.message || e).slice(0, 200) }, 500);
    }
  }

  if (action === "finish"){
    if (pack.status !== "signing") return json({ error: "Please sign first." }, 409);
    const built = pack.built_forms || {};
    const missing = FORMS.filter((f) => !built[f.key]).map((f) => f.short);
    if (missing.length) return json({ error: `Still preparing: ${missing.join(", ")}`, missing }, 409);
    const now = new Date();
    await admin.from("credentialing_packs").update({ status: "submitted", submitted_at: now.toISOString() }).eq("id", pack.id);

    const d = { ...(pack.prefill || {}), ...(pack.answers || {}) };
    const changed: string[] = pack.changed_fields || [];
    const changedLabels = changed.map((k) => ALL_FIELDS.find((f: any) => f.id === k)?.label || k);
    const flags: string[] = META.flags(d);
    let crmNote = "";
    if (META.crmUpdate){
      const { error: uErr } = await admin.from("doctors").update(META.crmUpdate(d)).eq("id", pack.doctor_id);
      crmNote = uErr ? " (Couldn't update their profile automatically - copy the details from the PDF.)" : " Their profile's ABN, GST and bank fields have been updated.";
    }

    const noteText = `Completed and e-signed ${pack.title || "their credentialing forms"} on the Credentialing Platform (${FORMS.length === 1 ? "signed PDF" : FORMS.length + " PDFs"} saved to Documents).` +
      (changedLabels.length ? ` Changed details we'd prefilled: ${changedLabels.join(", ")}.` : "") + crmNote + (flags.length ? ` To follow up: ${flags.join(" ")}` : "");
    await admin.from("notes").insert({ id: rid("note_cred_"), linked_type: "doctor", linked_id: pack.doctor_id, note_type: "Update", text: noteText, date: now.toISOString(), created_by: "Credentialing Platform", created_at: now.toISOString() });
    await admin.from("tasks").insert({ id: rid("task_cred_"), title: (META.taskTitle ? META.taskTitle(doc?.name || "doctor", pack) : `Review ${doc?.name || "doctor"}'s signed ${pack.client || ""} credentialing forms and send to the client`).replace(/\s+/g, " "), due_date: now.toISOString().slice(0, 10), linked_type: "doctor", linked_id: pack.doctor_id });

    // attachments
    const atts: any[] = [];
    if (META.emailAttachments){
    const { data: docs } = await admin.from("documents").select("id, name, storage_path").in("id", Object.values(built));
    for (const f of FORMS){
      const row = (docs || []).find((r: any) => r.id === built[f.key]);
      if (!row) continue;
      const { data: blob } = await admin.storage.from("documents").download(row.storage_path);
      if (blob) atts.push({ key: f.key, filename: row.name, content: toBase64(new Uint8Array(await blob.arrayBuffer())) });
    }
    }
    const list = FORMS.map((f: any) => `<li>${esc(f.title)}${f.note ? ` <em>(${esc(f.note)})</em>` : f.signedByDoctor ? "" : " <em>(completed by NSW Health when they see your original ID)</em>"}</li>`).join("");
    await sendEmail(admin, {
      to: RECRUITER_EMAIL, linkedId: pack.doctor_id,
      subject: `Signed: ${doc?.name || pack.typed_name} has completed ${pack.title || "their credentialing forms"}`.replace(/\s+/g, " "),
      html: `<p>${esc(doc?.name || pack.typed_name)} signed ${esc(pack.title || "their credentialing forms")} on ${esc(sydneyLong(now))}. ${META.emailAttachments ? `All ${FORMS.length} PDFs are attached and saved` : `The signed PDF is saved`} on their Documents tab.${esc(crmNote)}</p>` +
        (changedLabels.length ? `<p><strong>Details they changed:</strong> ${esc(changedLabels.join(", "))}</p>` : "") +
        (flags.length ? `<p><strong>To follow up:</strong></p><ul>${flags.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : "") +
        `<p><a href="${CRM_BASE}#/doctors/${encodeURIComponent(pack.doctor_id)}">Open their profile</a></p>`,
      attachments: atts.length ? atts.map(({ filename, content }) => ({ filename, content })) : undefined,
    });
    const to = d.email || doc?.email;
    if (to){
      await sendEmail(admin, {
        to, linkedId: pack.doctor_id, replyTo: RECRUITER_EMAIL,
        subject: META.emailAttachments ? `Your signed ${pack.client || "NSW Health"} forms` : "We've got your details - thanks!",
        html: `<p>Hi ${esc(firstName)},</p><p>${META.doctorEmailIntro}</p>` + (META.emailAttachments ? `<ul>${list}</ul>` : "") +
          (META.doctorEmailOutro ? `<p>${META.doctorEmailOutro}</p>` : "") +
          `<p>Any questions, just reply to this email.</p><p>The Doctor Network</p>`,
        attachments: META.emailAttachments ? atts.filter((a) => { const f: any = FORMS.find((x: any) => x.key === a.key); return f && (f.signedByDoctor || f.wetSign || f.note); }).map(({ filename, content }) => ({ filename, content })) : undefined,
      });
    }
    return json({ ok: true, submittedAt: now.toISOString(), emailedTo: to || null });
  }

  return json({ error: "Not supported." }, 400);
});
