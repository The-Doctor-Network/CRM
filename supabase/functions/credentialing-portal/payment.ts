// Credentialing Platform - "Contractor payment details" form set (bank + ABN).
// Same interface as forms.ts (the NSW Health set): SCHEMA / FORMS / ALL_FIELDS / validate /
// buildPdfs / META. No official form to fill - buildPdfs draws a TDN-branded one-page record.

import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";

export const FORM_SET_ID = "tdn-payment-details-v1";

export const FORMS = [
  { key: "payment", file: "", title: "Contractor Payment Details (ABN and bank account)", short: "Payment details", category: null as string | null, signedByDoctor: true },
];

const YN = [{ v: "Yes", l: "Yes" }, { v: "No", l: "No" }];

export const SCHEMA = [
  {
    id: "details", title: "Your details", intro: "Please check these are right.",
    groups: [
      { title: "", fields: [
        { id: "given", label: "Given name(s)", type: "text", required: true },
        { id: "family", label: "Family name", type: "text", required: true },
        { id: "email", label: "Email", type: "email", required: true },
        { id: "mobile", label: "Mobile", type: "tel", required: true },
      ]},
      { title: "Your placement", fields: [
        { id: "placement", label: "Placement", type: "text", readonly: true },
      ]},
    ],
  },
  {
    id: "business", title: "Your ABN", intro: "The hospital pays you directly as a contractor, so they need your ABN details to process your invoices.",
    groups: [
      { title: "", fields: [
        { id: "entity_type", label: "How do you invoice?", type: "choice", required: true, options: [
          { v: "sole_trader", l: "In my own name (sole trader)" },
          { v: "company", l: "Through my company or trust (e.g. Dr Smith Pty Ltd)" },
        ]},
        { id: "entity_name", label: "Company or trust name", type: "text", required: true, showIf: { field: "entity_type", equals: "company" }, help: "Exactly as registered, e.g. \"Smith Medical Pty Ltd\" or \"The Trustee for the Smith Family Trust\"." },
        { id: "trading_name", label: "Business / trading name (optional)", type: "text", showIf: { field: "entity_type", equals: "sole_trader" } },
        { id: "abn", label: "ABN", type: "text", required: true, check: "abn", help: "11 digits. Can't find it? Search your name or company at abr.business.gov.au (ABN Lookup)." },
        { id: "gst", label: "Are you registered for GST?", type: "yesno", options: YN, required: true, help: "Not sure? ABN Lookup (abr.business.gov.au) shows \"Goods & Services Tax (GST)\" on your ABN record if you're registered." },
        { id: "invoice_address", label: "Business address for invoices", type: "textarea", required: true, help: "Usually your home address if you're a sole trader." },
      ]},
    ],
  },
  {
    id: "bank", title: "Bank account", intro: "The account your payments should go into.",
    groups: [
      { title: "", fields: [
        { id: "bank_account_name", label: "Account name", type: "text", required: true, help: "The name on the account, e.g. \"Dr Jane Smith\" or \"Smith Medical Pty Ltd\"." },
        { id: "bank_name", label: "Bank", type: "text", required: true, help: "e.g. Commonwealth Bank, Westpac, ANZ, NAB." },
        { id: "bank_bsb", label: "BSB", type: "text", required: true, check: "bsb", help: "6 digits, e.g. 062-000." },
        { id: "bank_account_number", label: "Account number", type: "text", required: true, check: "acct" },
        { id: "bank_account_number_confirm", label: "Re-enter account number", type: "text", required: true, matches: "bank_account_number", help: "Just to make sure there are no typos." },
      ]},
    ],
  },
  {
    id: "consents", title: "Confirm", intro: "Please read and tick.",
    groups: [
      { title: "", fields: [
        { id: "c_correct", type: "consent", required: true, label: "These details are correct: the ABN and bank account above are mine (or my company's or trust's), and I'll tell The Doctor Network straight away if any of them change." },
        { id: "c_share", type: "consent", required: true, label: "Sharing: I consent to The Doctor Network keeping these details securely and giving them to the hospital(s) I'm placed with, so they can set me up and pay me." },
      ]},
    ],
  },
];

export const ALL_FIELDS: any[] = SCHEMA.flatMap((s: any) => s.groups.flatMap((g: any) => g.fields));

export const META = {
  intro: (n: number) => "To get you paid, the hospital needs your ABN and bank details. This takes about 2 minutes. Check your details, add your ABN and bank account, then sign.",
  signIntro: "When you sign below, your signature and today's date are added to this form:",
  doneNote: "Thanks! Your details are saved and we'll pass them on to the hospital so you can be paid. If anything changes, just let us know.",
  emailAttachments: false,
  doctorEmailIntro: "Thanks for sending through your ABN and bank details. They're saved securely and we'll pass them on to the hospital so you can be paid.",
  taskTitle: (name: string, pack: any) => `Send ${name}'s ABN and bank details to ${pack.client || "the hospital"}`,
  flags: (d: any) => {
    const out: string[] = [];
    if (d.gst === "No") out.push("Not registered for GST - invoices shouldn't include GST.");
    return out;
  },
  // Columns written onto the doctor's CRM profile on submit (matches the CRM's Doctors form).
  crmUpdate: (d: any) => ({
    abn: digits(d.abn).replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3 $4"),
    gst_registered: d.gst === "Yes",
    business_name: d.entity_type === "company" ? (d.entity_name || null) : (d.trading_name || null),
    invoice_address: d.invoice_address || null,
    bank_account_name: d.bank_account_name || null,
    bank_bsb: digits(d.bank_bsb).replace(/^(\d{3})(\d{3})$/, "$1-$2"),
    bank_account_number: digits(d.bank_account_number),
  }),
};

function digits(s: unknown){ return String(s ?? "").replace(/\D/g, ""); }
export function abnValid(s: unknown){
  const d = digits(s);
  if (d.length !== 11) return false;
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const n = d.split("").map(Number); n[0] -= 1;
  return n.reduce((a, x, i) => a + x * w[i], 0) % 89 === 0;
}
export function checkField(f: any, v: unknown, d: any): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (f.check === "abn" && !abnValid(s)) return "That ABN doesn't look right - please check the 11 digits.";
  if (f.check === "bsb" && digits(s).length !== 6) return "A BSB is 6 digits.";
  if (f.check === "acct" && !/^\d{5,10}$/.test(digits(s))) return "Account numbers are usually 5 to 10 digits.";
  if (f.matches && digits(s) !== digits(d[f.matches])) return "The account numbers don't match.";
  return null;
}

function visible(f: any, d: any){ return !f.showIf || d[f.showIf.field] === f.showIf.equals; }
export function validate(d: any): string[] {
  const out: string[] = [];
  for (const f of ALL_FIELDS){
    if (!visible(f, d)) continue;
    const v = d[f.id];
    if (f.required){
      if (f.type === "consent"){ if (v !== true) out.push(`Please tick: ${f.label.split(":")[0]}`); continue; }
      if (v === undefined || v === null || String(v).trim() === ""){ out.push(`Missing: ${f.label}`); continue; }
    }
    const bad = checkField(f, v, d);
    if (bad) out.push(`${f.label}: ${bad}`);
  }
  return out;
}

/* ---------------- PDF ---------------- */
const INK = rgb(0x14 / 255, 0x23 / 255, 0x28 / 255);
const CORAL = rgb(0xF7 / 255, 0x67 / 255, 0x47 / 255);
const GREEN = rgb(0x1F / 255, 0x57 / 255, 0x4C / 255);
const MUTED = rgb(0.42, 0.47, 0.49);
const RULE = rgb(0.86, 0.85, 0.82);
function safe(s: unknown){
  return String(s ?? "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, (ch) => { const f = ch.normalize("NFKD").replace(/[̀-ͯ]/g, ""); return /^[\x20-\x7E\xA0-\xFF]+$/.test(f) ? f : "?"; });
}
function wrap(text: string, font: PDFFont, size: number, maxW: number){
  const words = safe(text).split(/\s+/).filter(Boolean); const lines: string[] = []; let line = "";
  for (const w of words){ const t = line ? line + " " + w : w; if (font.widthOfTextAtSize(t, size) <= maxW){ line = t; continue; } if (line) lines.push(line); line = w; }
  if (line) lines.push(line); return lines;
}

export type BuildInput = { d: any; signaturePng: Uint8Array; signedDate: string; fetchForm: (file: string) => Promise<Uint8Array>; only?: string; audit?: { signedAtIso?: string; ip?: string; packId?: string } };

export async function buildPdfs(inp: BuildInput){
  const d = inp.d;
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Contractor Payment Details - ${safe([d.given, d.family].join(" "))}`);
  pdf.setAuthor("The Doctor Network Aus Pty Ltd");
  const reg = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const sig = await pdf.embedPng(inp.signaturePng);
  const W = 595.28, H = 841.89, M = 54, CW = W - M * 2;
  const page: PDFPage = pdf.addPage([W, H]);

  // wordmark
  let x = M; const yy = H - 54; const size = 15;
  for (const [t, c] of [["The D", INK], ["o", CORAL], ["ct", INK], ["o", CORAL], ["r Network", INK]] as [string, any][]){ page.drawText(t, { x, y: yy, size, font: bold, color: c }); x += bold.widthOfTextAtSize(t, size); }
  const o1 = M + bold.widthOfTextAtSize("The D", size); const o2 = M + bold.widthOfTextAtSize("The Doctor", size) - bold.widthOfTextAtSize("r", size);
  page.drawSvgPath(`M 0 0 Q ${(o2 - o1) / 2} 6 ${o2 - o1} 0`, { x: o1, y: yy - 4, borderColor: CORAL, borderWidth: 1.4 });
  page.drawLine({ start: { x: M, y: H - 70 }, end: { x: W - M, y: H - 70 }, thickness: 0.6, color: RULE });

  let y = H - 104;
  page.drawText("CONTRACTOR PAYMENT DETAILS", { x: M, y, size: 8.5, font: bold, color: CORAL }); y -= 26;
  page.drawText(safe([d.given, d.family].filter(Boolean).join(" ")), { x: M, y, size: 20, font: bold, color: INK }); y -= 18;
  if (d.placement){ for (const ln of wrap(d.placement, reg, 10, CW)){ page.drawText(ln, { x: M, y, size: 10, font: reg, color: MUTED }); y -= 13; } }
  y -= 12;

  const section = (title: string, rows: [string, string][]) => {
    page.drawText(safe(title), { x: M, y, size: 11.5, font: bold, color: GREEN }); y -= 18;
    for (const [k, v] of rows){
      const lines = wrap(v || "-", reg, 10, CW - 170);
      page.drawText(safe(k), { x: M, y, size: 9.5, font: bold, color: INK });
      lines.forEach((ln, i) => page.drawText(ln, { x: M + 170, y: y - i * 13, size: 10, font: reg, color: INK }));
      y -= Math.max(1, lines.length) * 13 + 6;
      page.drawLine({ start: { x: M, y: y + 2 }, end: { x: W - M, y: y + 2 }, thickness: 0.4, color: RULE });
      y -= 6;
    }
    y -= 10;
  };
  const abn = digits(d.abn).replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3 $4");
  section("Contact", [["Email", d.email], ["Mobile", d.mobile]]);
  section("Business", [
    ["Invoices as", d.entity_type === "company" ? "Company / trust" : "Sole trader"],
    ...(d.entity_type === "company" ? [["Entity name", d.entity_name] as [string, string]] : (d.trading_name ? [["Trading name", d.trading_name] as [string, string]] : [])),
    ["ABN", abn], ["Registered for GST", d.gst], ["Invoice address", String(d.invoice_address || "").replace(/\s*\n\s*/g, ", ")],
  ]);
  section("Bank account", [
    ["Account name", d.bank_account_name], ["Bank", d.bank_name],
    ["BSB", digits(d.bank_bsb).replace(/^(\d{3})(\d{3})$/, "$1-$2")], ["Account number", digits(d.bank_account_number)],
  ]);

  page.drawText("Declaration", { x: M, y, size: 11.5, font: bold, color: GREEN }); y -= 16;
  for (const f of ALL_FIELDS.filter((f: any) => f.type === "consent")){
    const lines = wrap(f.label, reg, 9.2, CW - 18);
    page.drawRectangle({ x: M, y: y - 2, width: 9, height: 9, borderColor: GREEN, borderWidth: 1 });
    page.drawText("X", { x: M + 1.8, y: y - 0.6, size: 8, font: bold, color: GREEN });
    lines.forEach((ln, i) => page.drawText(ln, { x: M + 18, y: y - i * 12, size: 9.2, font: reg, color: INK }));
    y -= lines.length * 12 + 8;
  }
  y -= 14;
  const colW = (CW - 20) / 3;
  const lineY = y - 46;
  page.drawText(safe([d.given, d.family].join(" ")), { x: M, y: lineY + 6, size: 10, font: reg, color: INK });
  const dims = sig.scaleToFit(colW - 10, 44);
  page.drawImage(sig, { x: M + colW + 10, y: lineY + 2, width: dims.width, height: dims.height });
  page.drawText(safe(inp.signedDate), { x: M + 2 * (colW + 10), y: lineY + 6, size: 10, font: reg, color: INK });
  ["Name", "Signature", "Date"].forEach((lab, i) => {
    const cx = M + i * (colW + 10);
    page.drawLine({ start: { x: cx, y: lineY }, end: { x: cx + colW - 10, y: lineY }, thickness: 0.6, color: MUTED });
    page.drawText(lab, { x: cx, y: lineY - 11, size: 7.8, font: reg, color: MUTED });
  });
  const a = inp.audit || {};
  const audit = `Signed electronically on the TDN Credentialing Platform${a.signedAtIso ? " at " + a.signedAtIso : ""}${a.ip ? " from IP " + a.ip : ""}${a.packId ? " (ref " + a.packId + ")" : ""}.`;
  wrap(audit, reg, 7.2, CW).forEach((ln, i) => page.drawText(ln, { x: M, y: lineY - 30 - i * 9, size: 7.2, font: reg, color: MUTED }));

  page.drawLine({ start: { x: M, y: 48 }, end: { x: W - M, y: 48 }, thickness: 0.5, color: RULE });
  page.drawText(safe("The Doctor Network Aus Pty Ltd · ABN 68 702 173 297 · hello@thedoctornetwork.com.au · Confidential"), { x: M, y: 36, size: 7.2, font: reg, color: MUTED });

  return [{ key: "payment", title: FORMS[0].title, bytes: await pdf.save(), category: FORMS[0].category }];
}
