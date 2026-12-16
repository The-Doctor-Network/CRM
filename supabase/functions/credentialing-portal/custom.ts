// Credentialing Platform - "custom" form set: one-off packs built by Claude for a specific doctor.
// The forms are pre-filled offline (from the doctor's documents) and uploaded to Supabase Storage;
// the pack row carries everything else in prefill._custom:
//   { intro, signIntro, doneNote, doctorEmailIntro, doctorEmailOutro, taskTitle, emailAttachments,
//     schema: [sections...]  (same shape as forms.ts SCHEMA),
//     forms:  [{ key, title, short, category, signedByDoctor, wetSign, note, path, stamps: [...] }],
//     files:  [{ id, name, path }]   (reading material the doctor can open, e.g. a handbook),
//     flags:  [{ if: {field, equals|notEquals|filled}, text }] }
// Stamps (PDF points, TOP-LEFT origin, y = text baseline):
//   { t: "text", page, x, y, v, size? }      v is a template: "{{field}}", "{{field:dd}}" (:dd :mm :yyyy
//                                            split a dd/mm/yyyy answer), "{{signedDate}}"
//   { t: "x", page, x, y, size? }            a bold X (for tick boxes drawn as glyphs)
//   { t: "sig", page, box: [x0, yTop, x1, yBottom] }
//   { t: "field", name, v }                  fill a fillable text field
//   { t: "check", name, on }                 tick a fillable checkbox/radio widget whose on-state is `on`
//   { t: "white", page, box: [x0, yTop, x1, yBottom] }   blank out printed placeholder text (e.g. " /  / ")
// Any stamp may carry if: { field, equals | notEquals | filled: true }.

import { PDFDocument, StandardFonts, rgb, PDFName, PDFNumber } from "npm:pdf-lib@1.17.1";

export const FORM_SET_ID = "custom-v1";
export const fromStorage = true;

const INK = rgb(0.05, 0.08, 0.2);
function digits(s: unknown){ return String(s ?? "").replace(/\D/g, ""); }
function safe(s: unknown){
  return String(s ?? "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, (ch) => { const f = ch.normalize("NFKD").replace(/[̀-ͯ]/g, ""); return /^[\x20-\x7E\xA0-\xFF]+$/.test(f) ? f : "?"; });
}
function cond(c: any, d: any){
  if (!c) return true;
  const v = d[c.field];
  if ("equals" in c) return v === c.equals;
  if ("notEquals" in c) return v !== c.notEquals;
  if (c.filled) return v !== undefined && v !== null && String(v).trim() !== "";
  return true;
}
function tpl(s: string, d: any, signedDate: string){
  return String(s || "").replace(/\{\{\s*([a-zA-Z0-9_]+)(?::(dd|mm|yyyy|digits))?\s*\}\}/g, (_m, k, part) => {
    let v = k === "signedDate" ? signedDate : d[k];
    v = v === undefined || v === null ? "" : String(v);
    if (part === "digits") return digits(v);
    if (part){ const [dd, mm, yy] = v.split("/"); return (part === "dd" ? dd : part === "mm" ? mm : yy) || ""; }
    return v;
  });
}

export function checkField(f: any, v: unknown, d: any): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (f.check === "date" && !/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return "Please use dd/mm/yyyy.";
  if (f.check === "hpii" && !/^800361\d{10}$/.test(digits(s))) return "An HPI-I is 16 digits starting with 800361.";
  if (f.check === "provider" && !/^[0-9]{6}[0-9A-Za-z]{2}$/.test(s.replace(/\s/g, ""))) return "Provider numbers look like 2123456A (6 digits then 2 characters).";
  return null;
}

function visible(f: any, d: any){ return !f.showIf || d[f.showIf.field] === f.showIf.equals; }

export function makeSet(pack: any){
  const C = (pack.prefill || {})._custom || {};
  const SCHEMA = C.schema || [];
  const ALL_FIELDS: any[] = SCHEMA.flatMap((s: any) => s.groups.flatMap((g: any) => g.fields));
  const FORMS = (C.forms || []).map((f: any) => ({ key: f.key, file: f.path, title: f.title, short: f.short || f.title, category: f.category ?? null, signedByDoctor: !!f.signedByDoctor, wetSign: !!f.wetSign, note: f.note || "" }));
  const FILES = (C.files || []) as { id: string; name: string; path: string }[];

  function validate(d: any): string[] {
    const out: string[] = [];
    for (const f of ALL_FIELDS){
      if (!visible(f, d) || f.readonly) continue;
      const v = d[f.id];
      if (f.required){
        if (f.type === "consent"){ if (v !== true) out.push(`Please tick: ${String(f.label).split(":")[0]}`); continue; }
        if (v === undefined || v === null || String(v).trim() === ""){ out.push(`Missing: ${f.label}`); continue; }
      }
      const bad = checkField(f, v, d);
      if (bad) out.push(`${f.label}: ${bad}`);
    }
    return out;
  }

  async function buildPdfs(inp: { d: any; signaturePng: Uint8Array; signedDate: string; fetchForm: (p: string) => Promise<Uint8Array>; only?: string }){
    const out: any[] = [];
    for (const def of (C.forms || [])){
      if (inp.only && inp.only !== def.key) continue;
      const pdf = await PDFDocument.load(await inp.fetchForm(def.path), { ignoreEncryption: true, updateMetadata: false });
      const reg = await pdf.embedFont(StandardFonts.Helvetica);
      const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
      const sig = def.wetSign ? null : await pdf.embedPng(inp.signaturePng);
      const pages = pdf.getPages();
      let form: any = null; let touchedFields = false;
      for (const st of (def.stamps || [])){
        if (!cond(st.if, inp.d)) continue;
        try {
          if (st.t === "text"){
            const p = pages[st.page - 1]; const t = safe(tpl(st.v, inp.d, inp.signedDate)); if (!t) continue;
            p.drawText(t, { x: st.x, y: p.getHeight() - st.y, size: st.size || 9.5, font: reg, color: INK });
          } else if (st.t === "x"){
            const p = pages[st.page - 1];
            p.drawText("X", { x: st.x, y: p.getHeight() - st.y, size: st.size || 10, font: bold, color: INK });
          } else if (st.t === "white"){
            const p = pages[st.page - 1]; const [x0, yT, x1, yB] = st.box; const H = p.getHeight();
            p.drawRectangle({ x: x0, y: H - yB, width: x1 - x0, height: yB - yT, color: rgb(1, 1, 1) });
          } else if (st.t === "sig"){
            if (!sig) continue;
            const p = pages[st.page - 1]; const [x0, yT, x1, yB] = st.box; const H = p.getHeight();
            const dm = sig.scaleToFit(x1 - x0, yB - yT);
            p.drawImage(sig, { x: x0, y: H - yB, width: dm.width, height: dm.height });
          } else if (st.t === "field"){
            form = form || pdf.getForm();
            const t = safe(tpl(st.v, inp.d, inp.signedDate)); if (!t) continue;
            const tf = form.getTextField(st.name); const ml = tf.getMaxLength();
            tf.setText(ml ? t.slice(0, ml) : t); touchedFields = true;
            // some government forms hide dependent boxes until a script reveals them - unhide what we fill
            for (const w of tf.acroField.getWidgets()) w.dict.set(PDFName.of("F"), PDFNumber.of(4));
          } else if (st.t === "check"){
            form = form || pdf.getForm();
            const af: any = (form.getField(st.name) as any).acroField; let hit = false;
            for (const w of af.getWidgets()){
              const n = w.dict.lookup(PDFName.of("AP"))?.lookup(PDFName.of("N"));
              const on = n?.keys?.().map((k: any) => k.asString()).find((k: string) => k !== "/Off");
              if (on === st.on){ w.dict.set(PDFName.of("AS"), PDFName.of(on.slice(1))); hit = true; }
            }
            if (hit) af.dict.set(PDFName.of("V"), PDFName.of(String(st.on).slice(1)));
          }
        } catch (e){ console.warn("stamp failed", def.key, JSON.stringify(st).slice(0, 120), String(e)); }
      }
      if (touchedFields){ try { form.updateFieldAppearances(reg); } catch (e){ console.warn("appearances", String(e)); } }
      out.push({ key: def.key, title: def.title, bytes: await pdf.save(), category: def.category ?? null });
    }
    return out;
  }

  const META = {
    intro: () => C.intro || "",
    signIntro: C.signIntro || "When you sign below, your signature and today's date are added to these forms:",
    doneNote: C.doneNote || "",
    emailAttachments: C.emailAttachments !== false,
    doctorEmailIntro: C.doctorEmailIntro || "Thanks for completing your forms. Copies are attached.",
    doctorEmailOutro: C.doctorEmailOutro || "",
    taskTitle: C.taskTitle ? (name: string, _p: any) => String(C.taskTitle).replace("{name}", name) : null,
    flags: (d: any) => (C.flags || []).filter((f: any) => cond(f.if, d)).map((f: any) => tpl(f.text, d, "")),
    crmUpdate: null as null | ((d: any) => any),
  };

  return { FORM_SET_ID, fromStorage, SCHEMA, ALL_FIELDS, FORMS, FILES, validate, checkField, buildPdfs, META };
}
