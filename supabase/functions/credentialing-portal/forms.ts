// Credentialing Platform - NSW Health / ISLHD form set.
//
// One module, two jobs:
//   1. SCHEMA  - what the doctor is shown on thedoctornetwork.com.au/credentialing: the details
//                we already hold (to check), the gaps to fill, the health/TB questions, consents.
//   2. buildPdfs() - stamps those answers + a drawn signature onto the official NSW Health PDFs
//                (fetched blank from thedoctornetwork.com.au/assets/forms/nsw-health/).
//
// Coordinates: "px" values are measured on the forms rendered at 80dpi (top-left origin);
// "pt" rects are native PDF points (bottom-left origin), straight from the form's own fields.

import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage, PDFForm, PDFName } from "npm:pdf-lib@1.17.1";

export const FORM_SET_ID = "nsw-health-islhd-v1";
export const FORMS_BASE = "https://thedoctornetwork.com.au/assets/forms/nsw-health/";

export type FormDef = { key: string; file: string; title: string; short: string; category: string | null; signedByDoctor: boolean; optional?: boolean };
export const FORMS: FormDef[] = [
  { key: "npc", file: "appendix-4-npc-consent.pdf", title: "National Police Check Consent Form (Appendix 4)", short: "Police check consent", category: "criminal_history_check", signedByDoctor: true },
  { key: "idc", file: "appendix-5-npc-id-checklist.pdf", title: "Identification Checklist for the National Police Check (Appendix 5)", short: "Police check ID checklist", category: "id_documents", signedByDoctor: false },
  { key: "tb", file: "appendix-6-7-9-tb-undertaking-hepb.pdf", title: "TB Assessment Tool, Undertaking/Declaration and Hepatitis B Declaration (Appendix 6, 7 & 9)", short: "TB assessment, undertaking & Hep B", category: "vaccination_evidence", signedByDoctor: true },
  { key: "health", file: "islhd-health-declaration.pdf", title: "ISLHD Pre-Employment Health Declaration", short: "Health declaration", category: null, signedByDoctor: true },
  { key: "atp", file: "authority-to-prescribe.pdf", title: "Authority to Prescribe Declaration", short: "Authority to prescribe", category: "prescriber_information", signedByDoctor: true },
  { key: "consent", file: "standard-consent-employment-checks.pdf", title: "Standard Consent Form - Employment Related Checks", short: "Employment checks consent", category: null, signedByDoctor: true },
];

/* =====================================================================================
   SCHEMA - rendered by credentialing.html. Field types:
     text | date (dd/mm/yyyy) | month (mm/yyyy) | yesno | choice | textarea | email | tel
     address-list (previous addresses) | travel-list | alias-list
   showIf: { field, equals } hides a field unless another answer matches.
   ===================================================================================== */

const YN = [{ v: "Yes", l: "Yes" }, { v: "No", l: "No" }];

export const SCHEMA = [
  {
    id: "details", title: "Check your details", intro: "We've filled these in from the documents you've already given us. Please check every line. If anything is wrong or out of date, just change it.",
    groups: [
      { title: "Your name", fields: [
        { id: "family", label: "Family name", type: "text", required: true, source: "Passport" },
        { id: "given1", label: "First given name", type: "text", required: true, source: "Passport" },
        { id: "given2", label: "Second given name", type: "text", source: "Passport" },
        { id: "given3", label: "Third given name", type: "text", source: "Passport" },
        { id: "dob", label: "Date of birth", type: "date", required: true, source: "Passport" },
        { id: "sex", label: "Sex (as on your passport)", type: "choice", options: [{ v: "M", l: "Male" }, { v: "F", l: "Female" }, { v: "X", l: "Unspecified" }], required: true, source: "Passport" },
      ]},
      { title: "Contact details", fields: [
        { id: "mobile", label: "Mobile", type: "tel", required: true },
        { id: "email", label: "Email", type: "email", required: true },
      ]},
      { title: "Current home address", fields: [
        { id: "addr_street", label: "Unit / street number and street", type: "text", required: true, source: "Driver licence" },
        { id: "addr_suburb", label: "Suburb", type: "text", required: true, source: "Driver licence" },
        { id: "addr_state", label: "State", type: "text", required: true, source: "Driver licence" },
        { id: "addr_postcode", label: "Postcode", type: "text", required: true, source: "Driver licence" },
        { id: "addr_country", label: "Country", type: "text", required: true },
      ]},
      { title: "Identity documents", fields: [
        { id: "passport_no", label: "Passport number", type: "text", required: true, source: "Passport" },
        { id: "passport_country", label: "Passport issuing country", type: "text", required: true, source: "Passport" },
        { id: "passport_expiry", label: "Passport expiry", type: "date", source: "Passport" },
        { id: "licence_no", label: "Driver licence number", type: "text", source: "Driver licence" },
        { id: "licence_state", label: "Licence issuing state", type: "text", source: "Driver licence" },
        { id: "licence_expiry", label: "Licence expiry", type: "date", source: "Driver licence" },
        { id: "medicare_no", label: "Medicare card number", type: "text" },
        { id: "medicare_pos", label: "Your number on the Medicare card", type: "text" },
        { id: "medicare_exp", label: "Medicare card expiry", type: "month" },
        { id: "visa", label: "Visa", type: "text", source: "Visa grant letter", readonly: true },
      ]},
      { title: "The role", fields: [
        { id: "position", label: "Position", type: "text", readonly: true },
        { id: "position_ref", label: "Job number", type: "text", readonly: true },
        { id: "employer", label: "Health service", type: "text", readonly: true },
      ]},
    ],
  },
  {
    id: "gaps", title: "Fill the gaps", intro: "NSW Health needs a few things we couldn't find in your documents.",
    groups: [
      { title: "Where you were born", fields: [
        { id: "birth_town", label: "Town or city of birth", type: "text", required: true, help: "Your passport only shows the country. Use the town on your birth certificate." },
        { id: "birth_country", label: "Country of birth", type: "text", required: true },
      ]},
      { title: "Your address history (last 5 years)", fields: [
        { id: "addr_from", label: "When did you move into your current address?", type: "month", required: true, help: "Month and year is fine (e.g. 03/2025). If you're not sure of the exact month, your best estimate is OK." },
        { id: "prev", label: "Previous addresses", type: "address-list", max: 3, required: true, help: "NSW Health needs every address you've lived at in the last 5 years, including overseas. We've added the address on the front of your licence. Please add the dates, plus any South African address you had before you moved to Australia." },
      ]},
      { title: "Other names", fields: [
        { id: "has_aliases", label: "Have you ever been known by any other name (including a different spelling or order of your names)?", type: "yesno", options: YN, required: true },
        { id: "aliases", label: "Other names", type: "alias-list", max: 4, showIf: { field: "has_aliases", equals: "Yes" } },
      ]},
      { title: "Driver licence", fields: [
        { id: "licence_issued", label: "Licence issue date (optional)", type: "date", help: "This isn't printed on Victorian licences. You can find it in your myVicRoads account. If you can't find it, leave it blank and NSW Health will fill it in when they see your licence." },
      ]},
    ],
  },
  {
    id: "health", title: "Health & TB questions", intro: "These come from the NSW Health TB assessment and the ISLHD health declaration. Only you can answer them. If you answer Yes, add a short explanation.",
    groups: [
      { title: "TB symptoms (Part A)", note: "Do you currently have any of these symptoms that are not related to an existing condition being managed by a doctor?", fields: [
        { id: "tb_a1", label: "Cough for more than 2 weeks?", type: "yesno", options: YN, required: true },
        { id: "tb_a2", label: "Episodes of coughing blood (haemoptysis) in the past month?", type: "yesno", options: YN, required: true },
        { id: "tb_a3", label: "Unexplained fevers, chills or night sweats in the past month?", type: "yesno", options: YN, required: true },
        { id: "tb_a4", label: "Significant unexpected weight loss (more than 5% of body weight) over the past 3 months?", type: "yesno", options: YN, required: true },
      ]},
      { title: "TB history (Part B)", fields: [
        { id: "tb_b1", label: "Have you ever been treated for active TB disease or latent TB infection?", type: "yesno", options: YN, required: true },
        { id: "tb_b1_year", label: "Year treated", type: "text", showIf: { field: "tb_b1", equals: "Yes" } },
        { id: "tb_b1_country", label: "Country treated", type: "text", showIf: { field: "tb_b1", equals: "Yes" }, help: "Please email us any treatment paperwork you have." },
        { id: "tb_b2", label: "Have you ever had a positive TB skin test (TST) or blood test (IGRA / QuantiFERON)?", type: "yesno", options: YN, required: true, help: "If yes, please email us a copy of the result." },
        { id: "tb_b3", label: "Do you have any medical condition that affects your immune system?", type: "yesno", options: YN, required: true },
        { id: "tb_b4", label: "Are you on any regular medication that suppresses your immune system?", type: "yesno", options: YN, required: true },
        { id: "tb_b4_details", label: "Medication details", type: "text", showIf: { field: "tb_b4", equals: "Yes" } },
      ]},
      { title: "TB exposure (Part C)", fields: [
        { id: "migrate", label: "When did you move to Australia?", type: "text", required: true },
        { id: "tb_c1b", label: "As part of your visa medical, did you have a negative TB skin test or blood test (IGRA / QuantiFERON)?", type: "choice", options: [{ v: "Yes", l: "Yes" }, { v: "No", l: "No" }, { v: "Not sure", l: "Not sure" }], required: true, help: "South Africa is on NSW Health's high-TB list, so this matters. Your results are held by the clinic that did your visa medical (in Australia that's usually Bupa Medical Visa Services). Ask them for a copy and email it to us. If you had a negative result, NSW Health may not need further TB screening." },
        { id: "tb_c2", label: "Have you had direct contact with someone with infectious pulmonary TB without proper protective equipment, and not completed contact screening?", type: "yesno", options: YN, required: true },
        { id: "tb_travel", label: "Trips to high-TB countries since you moved to Australia (e.g. visits home to South Africa)", type: "travel-list", max: 3, help: "Country, year and how long you stayed (days, weeks or months). Leave empty if none." },
      ]},
      { title: "Hepatitis B", fields: [
        { id: "hepb_record", label: "Do you have a record of your hepatitis B vaccinations or a hepatitis B immunity blood test?", type: "yesno", options: YN, required: true, help: "Check your Australian Immunisation Register statement (Medicare in myGov, or the Medicare app), or ask your GP. If you have it, email it to us. If not, fill in the declaration below and a nurse or doctor will need to sign it." },
        { id: "hepb_doses", label: "How many hepatitis B vaccine doses have you had?", type: "text", showIf: { field: "hepb_record", equals: "No" } },
        { id: "hepb_year", label: "Approximate year you were vaccinated", type: "text", showIf: { field: "hepb_record", equals: "No" } },
        { id: "hepb_reason", label: "Why don't you have the record?", type: "textarea", showIf: { field: "hepb_record", equals: "No" } },
      ]},
      { title: "NSW Health vaccination undertaking", fields: [
        { id: "undertaking", label: "Which applies to you?", type: "choice", required: true, options: [
          { v: "a", l: "I'm not aware of any personal circumstances that would stop me completing the NSW Health vaccination and screening requirements." },
          { v: "b", l: "I have a medical contraindication and/or I'm a persistent hepatitis B non-responder, and I'll provide documentation." },
        ]},
      ]},
      { title: "ISLHD health declaration", fields: [
        { id: "h1", label: "Have you recently returned from overseas?", type: "yesno", options: YN, required: true, details: "Where you went and the date you returned to Australia" },
        { id: "h2", label: "In the last 14 days, have you had close contact with someone diagnosed with COVID-19?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h3", label: "Are you currently being treated for any illness, injury or disability (physical or psychological) that may affect your ability to safely do the job?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h4", label: "Has your health been affected by manual handling tasks?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h5", label: "Have you been affected by frequent use of computers or hand-held devices?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h6", label: "Has your health been affected by sitting or standing for long periods?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h7", label: "Have you ever made a workers compensation claim in any Australian state? (If so, has it been finalised?)", type: "yesno", options: YN, required: true, details: "Details, and whether it's finalised" },
        { id: "h8", label: "Has any previous employment contract been ended on medical grounds?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h9", label: "Do you have an injury or underlying condition that may affect your ability to do this job?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h10", label: "Are you returning to the workforce after more than two years away?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h11", label: "Does this job involve more physical work than your previous roles?", type: "yesno", options: YN, required: true, details: "Details" },
        { id: "h12", label: "Any other condition, not mentioned above, that could be aggravated by the duties of this job? (optional)", type: "textarea" },
      ]},
      { title: "Authority to prescribe", fields: [
        { id: "atp_authority", label: "Do you have authority to possess, prescribe, supply, dispense and/or administer Schedule 4 and/or Schedule 8 medicines under the Poisons and Therapeutic Goods legislation?", type: "yesno", options: YN, required: true },
        { id: "atp_restriction", label: "Restrictions on that authority", type: "choice", required: true, options: [
          { v: "none", l: "I have no restriction on my authority." },
          { v: "restricted", l: "I have a restriction/restrictions on my authority." },
          { v: "no_authority", l: "I have no authority." },
        ]},
      ]},
    ],
  },
  {
    id: "consents", title: "Consents", intro: "Please read and tick each one.",
    groups: [
      { title: "", fields: [
        { id: "c_checks", type: "consent", required: true, label: "Employment checks: I authorise NSW Health to (1) get information from the Health Care Complaints Commission and/or registration authorities about any conditions on my practice, outstanding complaints or pending disciplinary action, (2) do referee checks, including with my current supervisor, (3) do additional past-performance checks for medical appointments, and (4) confirm my membership of professional associations." },
        { id: "c_npc", type: "consent", required: true, label: "National Police Check: I have read and understood the National Police Check consent form and its General Information Sheet, and I consent to NSW Health, the ACIC and police agencies using my information (including my identity documents, verified through the Document Verification Service) to run a national police check, and to the results being shared with the employing health organisation. I have included all names I have ever used. Giving false or misleading information is a Commonwealth offence.", link: "appendix-4-npc-consent.pdf" },
        { id: "c_oasv", type: "consent", required: true, label: "Vaccination policy: I agree to abide by the NSW Health Occupational Assessment, Screening and Vaccination against Specified Infectious Diseases (OASV) Policy Directive, and I consent to the assessment, screening and vaccination process. If I'm granted temporary compliance for hepatitis B or TB, I'll complete them in the required timeframes, and I understand failing to do so may lead to suspension." },
        { id: "c_health", type: "consent", required: true, label: "Health declaration: My answers are correct and I haven't withheld anything about my past or present health. I understand a false declaration may lead to my employment being terminated without notice. I authorise ISLHD and its pre-employment assessment team to share information about my pre-employment assessment, and I'll provide information from my treating doctor or do a functional capacity evaluation if asked." },
      ]},
    ],
  },
];

export const ALL_FIELDS: any[] = SCHEMA.flatMap((s: any) => s.groups.flatMap((g: any) => g.fields));

export function checkField(_f: any, _v: unknown, _d: any): string | null { return null; }

export const META = {
  intro: (n: number) => `NSW Health needs ${n} forms for this role. We've already filled in everything we can from your documents. Check it, fill the gaps, answer the health questions, then sign once and we'll put your signature on every form. Your answers save as you go, so you can come back any time.`,
  signIntro: "When you sign below, your signature and today's date are added to each of these forms:",
  doneNote: "<b>One last thing:</b> NSW Health needs to see your <b>original</b> passport, driver licence and Medicare card in person for the police check. We'll let you know when and where.</p><p>If you said you'd send us anything (such as your visa medical TB result or Hep B vaccination record), just reply to our email with it.",
  emailAttachments: true,
  doctorEmailIntro: "Thanks for completing your forms. Your signed copies are attached for your records.",
  doctorEmailOutro: "One more step: NSW Health will need to see your <strong>original</strong> passport, driver licence and Medicare card in person for the police check. We'll let you know when and where.",
  flags: (d: any) => {
    const flags: string[] = [];
    const lab = (k: string) => ALL_FIELDS.find((f: any) => f.id === k)?.label;
    if (d.tb_c1b === "Not sure") flags.push("Not sure of their visa-medical TB test result - follow up the panel clinic copy.");
    if (d.tb_c1b === "Yes") flags.push("Says they had a negative visa-medical TB test - get a copy of the result.");
    if (d.hepb_record === "Yes") flags.push("Has a Hep B record - get a copy.");
    if (d.hepb_record === "No") flags.push("No Hep B record - Hep B declaration needs a trained assessor to sign Section B.");
    if (d.tb_b2 === "Yes") flags.push("Has had a positive TB test - copies of results needed.");
    ["tb_a1", "tb_a2", "tb_a3", "tb_a4", "tb_b1", "tb_b3", "tb_b4", "tb_c2"].forEach((k) => { if (d[k] === "Yes") flags.push(`Answered Yes to ${lab(k)}`); });
    for (let i = 2; i <= 11; i++) if (d["h" + i] === "Yes") flags.push(`Health Q${i}: Yes - ${d["h" + i + "_details"] || ""}`);
    if (d.atp_restriction && d.atp_restriction !== "none") flags.push(`Authority to prescribe: ${d.atp_restriction === "restricted" ? "has restrictions" : "no authority"}`);
    if (d.undertaking === "b") flags.push("Undertaking: declared a medical contraindication / Hep B non-responder - documentation needed.");
    return flags;
  },
  crmUpdate: null as null | ((d: any) => any),
};

function visible(f: any, d: any){ return !f.showIf || d[f.showIf.field] === f.showIf.equals; }

/** Returns a list of human-readable problems; empty means ready to sign. */
export function validate(d: any): string[] {
  const out: string[] = [];
  for (const f of ALL_FIELDS){
    if (!visible(f, d)) continue;
    const v = d[f.id];
    if (f.required){
      if (f.type === "consent"){ if (v !== true) out.push(`Please tick: ${f.label.split(":")[0]}`); continue; }
      if (f.type === "address-list"){ continue; }
      if (v === undefined || v === null || String(v).trim() === "") out.push(`Missing: ${f.label}`);
    }
    if (f.details && v === "Yes" && !String(d[f.id + "_details"] || "").trim()) out.push(`Please add details for: ${f.label}`);
    if (f.details && /_{2}/.test(String(d[f.id + "_details"] || ""))) out.push(`Please fill in the dates for: ${f.label}`);
  }
  const prev = Array.isArray(d.prev) ? d.prev : [];
  prev.forEach((p: any, i: number) => {
    if (p && (p.street || p.suburb) && (!p.from || !p.to)) out.push(`Previous address ${i + 1}: please add the from and to dates`);
  });
  return out;
}

/* =====================================================================================
   PDF building
   ===================================================================================== */

const INK = rgb(0.05, 0.08, 0.2);
const PX = 72 / 80;

type Ctx = { reg: PDFFont; bold: PDFFont; sig: any };

function safe(s: unknown){
  return String(s ?? "")
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, (ch) => {
      const f = ch.normalize("NFKD").replace(/[̀-ͯ]/g, "");
      return /^[\x20-\x7E\xA0-\xFF]+$/.test(f) ? f : "?";
    });
}
/** text at an 80dpi-pixel position (top-left origin, y = vertical centre of the line) */
function tpx(page: PDFPage, c: Ctx, x: number, y: number, s: unknown, size = 9, maxW?: number){
  let t = safe(s); if (!t) return;
  const H = page.getHeight();
  let sz = size;
  if (maxW){ while (sz > 5.5 && c.reg.widthOfTextAtSize(t, sz) > maxW * PX) sz -= 0.5; }
  page.drawText(t, { x: x * PX, y: H - y * PX - sz * 0.35, size: sz, font: c.reg, color: INK });
}
function xpx(page: PDFPage, c: Ctx, x: number, y: number){
  const H = page.getHeight();
  page.drawText("X", { x: x * PX, y: H - y * PX - 9 * 0.35, size: 9, font: c.bold, color: INK });
}
/** signature image fitted into a native-point box [x0, y0, x1, y1] (bottom-left origin) */
function sigAt(page: PDFPage, c: Ctx, box: [number, number, number, number]){
  const [x0, y0, x1, y1] = box;
  const d = c.sig.scaleToFit(x1 - x0, y1 - y0);
  page.drawImage(c.sig, { x: x0, y: y0, width: d.width, height: d.height });
}
function sigPx(page: PDFPage, c: Ctx, x0: number, yTop: number, x1: number, yBottom: number){
  const H = page.getHeight();
  sigAt(page, c, [x0 * PX, H - yBottom * PX, x1 * PX, H - yTop * PX]);
}
function tpt(page: PDFPage, c: Ctx, x: number, y: number, s: unknown, size = 9){
  const t = safe(s); if (!t) return;
  page.drawText(t, { x, y, size, font: c.reg, color: INK });
}

function setText(form: PDFForm, name: string, v: unknown){
  const t = safe(v); if (!t) return;
  try { form.getTextField(name).setText(t); } catch (e){ console.warn("field", name, String(e)); }
}
/** tick a radio/checkbox widget by its position ("first" = left-most, or top-most). Sets the
    field value and each widget's appearance state directly, which works for these NSW Health
    forms whatever export names they use (pdf-lib's select() doesn't). */
function radioPos(form: PDFForm, name: string, which: "first" | "second"){
  try {
    const field: any = form.getField(name);
    const af = field.acroField;
    const ws = af.getWidgets().map((w: any) => {
      const ap = w.dict.lookup(PDFName.of("AP"));
      const n = ap && ap.lookup(PDFName.of("N"));
      const keys = n && n.keys ? n.keys().map((k: any) => k.asString()).filter((k: string) => k !== "/Off") : [];
      return { w, on: keys[0], r: w.getRectangle() };
    });
    if (!ws.length) return;
    const horiz = Math.abs(ws[0].r.x - ws[ws.length - 1].r.x) > Math.abs(ws[0].r.y - ws[ws.length - 1].r.y);
    ws.sort((a: any, b: any) => horiz ? a.r.x - b.r.x : b.r.y - a.r.y);
    const pick = which === "first" ? ws[0] : ws[1];
    if (!pick?.on) return;
    for (const x of ws) x.w.dict.set(PDFName.of("AS"), PDFName.of(x === pick ? pick.on.slice(1) : "Off"));
    af.dict.set(PDFName.of("V"), PDFName.of(pick.on.slice(1)));
  } catch (e){ console.warn("radio", name, String(e)); }
}
function yesNo(form: PDFForm, name: string, v: unknown){
  if (v === "Yes") radioPos(form, name, "first");
  else if (v === "No") radioPos(form, name, "second");
}

export type BuildInput = { d: any; signaturePng: Uint8Array; signedDate: string; fetchForm: (file: string) => Promise<Uint8Array>; only?: string; audit?: any };

export async function buildPdfs(inp: BuildInput){
  const { d, signedDate } = inp;
  const fullName = [d.given1, d.given2, d.given3, d.family].filter(Boolean).join(" ");
  const givens = [d.given1, d.given2, d.given3].filter(Boolean).join(" ");
  const addrOneLine = `${d.addr_street}, ${d.addr_suburb} ${d.addr_state} ${d.addr_postcode}`;
  const out: { key: string; title: string; bytes: Uint8Array; category: string | null }[] = [];
  const want = (k: string) => !inp.only || inp.only === k;

  async function open(file: string){
    const pdf = await PDFDocument.load(await inp.fetchForm(file), { ignoreEncryption: true, updateMetadata: false });
    const ctx: Ctx = { reg: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold), sig: await pdf.embedPng(inp.signaturePng) };
    return { pdf, ctx };
  }

  /* ---------- Appendix 4: National Police Check consent (scanned, no fields) ---------- */
  if (want("npc")) {
    const { pdf, ctx: c } = await open("appendix-4-npc-consent.pdf");
    const [p1, p2] = pdf.getPages();
    xpx(p1, c, d.renewal === "Yes" ? 256 : 296, 103);
    tpx(p1, c, 190, 374, d.family, 9, 135); tpx(p1, c, 333, 374, d.given1, 9, 92); tpx(p1, c, 431, 374, d.given2, 9, 92); tpx(p1, c, 531, 374, d.given3, 9, 95);
    const al = Array.isArray(d.aliases) && d.has_aliases === "Yes" ? d.aliases.slice(0, 4) : [];
    al.forEach((a: any, i: number) => {
      const y = 415 + i * 19.5;
      tpx(p1, c, 190, y, a.family, 9, 135); tpx(p1, c, 333, y, a.given1, 9, 92); tpx(p1, c, 431, y, a.given2, 9, 92); tpx(p1, c, 531, y, a.given3, 9, 95);
    });
    xpx(p1, c, d.sex === "F" ? 193 : d.sex === "X" ? 251 : 140, 494);
    const [dd, mm, yy] = String(d.dob || "").split("/");
    tpx(p1, c, 437, 494, dd); tpx(p1, c, 470, 494, mm); tpx(p1, c, 502, 494, yy);
    tpx(p1, c, 262, 513, d.birth_town, 9, 360); tpx(p1, c, 410, 531, d.birth_country, 9, 215);
    tpx(p1, c, 235, 548, d.addr_street, 9, 390); tpx(p1, c, 262, 564, d.addr_suburb, 9, 360);
    tpx(p1, c, 222, 580, d.addr_state, 9, 100); tpx(p1, c, 370, 580, d.addr_postcode, 9, 55); tpx(p1, c, 472, 580, d.addr_country, 9, 155);
    tpx(p1, c, 282, 594, d.addr_from, 9, 200);
    const prev = (Array.isArray(d.prev) ? d.prev : []).filter((p: any) => p && (p.street || p.suburb)).slice(0, 3);
    const rows = [[638, 661, 676, 668], [692, 709, 723, 715], [739, 756, 770, 762]];
    prev.forEach((p: any, i: number) => {
      const [ys, ysub, yst, yft] = rows[i];
      tpx(p1, c, 183, ys, p.street, 8.5, 300); tpx(p1, c, 203, ysub, p.suburb, 8.5, 280);
      tpx(p1, c, 168, yst, p.state, 8, 75); tpx(p1, c, 295, yst, p.postcode, 8, 55); tpx(p1, c, 395, yst, p.country, 8, 90);
      tpx(p1, c, 521, yft, p.from, 7.5, 50); tpx(p1, c, 591, yft, p.to, 7.5, 40);
    });
    tpx(p1, c, 190, 784, d.email, 9, 430); tpx(p1, c, 215, 800, d.mobile, 9, 90);
    tpx(p1, c, 177, 820, d.position, 8, 180); xpx(p1, c, 457, 820);
    if (d.licence_no){ tpx(p1, c, 200, 868, d.licence_no); tpx(p1, c, 450, 868, d.licence_state); }
    if (d.passport_no){ tpx(p1, c, 200, 889, d.passport_no); tpx(p1, c, 455, 889, d.passport_country); }
    tpx(p2, c, 135, 620, fullName, 9, 140);
    sigPx(p2, c, 345, 596, 505, 626);
    tpx(p2, c, 557, 621, signedDate, 8.5, 75);
    out.push({ key: "npc", title: FORMS[0].title, bytes: await pdf.save(), category: FORMS[0].category });
  }

  /* ---------- Appendix 5: ID checklist (NSW Health staff complete & sign) ---------- */
  if (want("idc")) {
    const { pdf, ctx: c } = await open("appendix-5-npc-id-checklist.pdf");
    const p = pdf.getPages()[1]; const s = 6.3;
    const upName = `${givens} ${String(d.family || "").toUpperCase()}`;
    tpx(p, c, 168, 124, upName, 9);
    tpx(p, c, 42, 239, `Australian visa${d.visa_subclass ? " (subcl " + d.visa_subclass + ")" : ""}`, s); tpx(p, c, 42, 246, `+ ${d.passport_country_short || "foreign"} passport ${d.passport_no || ""}`, s, 88);
    tpx(p, c, 135, 242, upName, s, 150); tpx(p, c, 293, 242, d.visa_grant_date, s); tpx(p, c, 338, 239, "Dept of Home Affairs", s); tpx(p, c, 338, 246, "(VEVO)", s);
    tpx(p, c, 427, 242, d.visa_expiry_label || "Indefinite (PR)", s, 58); tpx(p, c, 557, 242, "Commencement", s);
    if (d.licence_no){
      tpx(p, c, 42, 256, `${d.licence_state || ""} driver licence`, s); tpx(p, c, 42, 263, `No. ${d.licence_no}`, s);
      tpx(p, c, 135, 259, d.licence_name || upName, s, 150); tpx(p, c, 293, 259, d.licence_issued, s, 40);
      tpx(p, c, 338, 259, d.licence_issuer || "", s); tpx(p, c, 427, 259, d.licence_expiry, s); tpx(p, c, 557, 259, "Primary", s);
    }
    if (d.medicare_no){
      tpx(p, c, 42, 276, "Medicare card", s); tpx(p, c, 338, 276, "Services Australia", s); tpx(p, c, 427, 276, d.medicare_exp, s); tpx(p, c, 557, 276, "Secondary", s);
    }
    tpx(p, c, 42, 325, `Australian visa${d.visa_subclass ? " (subcl " + d.visa_subclass + ")" : ""}`, s); tpx(p, c, 42, 332, d.visa_grant_no ? `Grant ${d.visa_grant_no}` : "", s - 0.5);
    tpx(p, c, 135, 328, upName, s, 150); tpx(p, c, 293, 328, d.visa_grant_date, s); tpx(p, c, 338, 328, "Dept of Home Affairs", s); tpx(p, c, 427, 328, "Indefinite", s);
    out.push({ key: "idc", title: FORMS[1].title, bytes: await pdf.save(), category: FORMS[1].category });
  }

  /* ---------- Appendix 6/7/9: TB tool, undertaking, Hep B (fillable) ---------- */
  if (want("tb")) {
    const { pdf, ctx: c } = await open("appendix-6-7-9-tb-undertaking-hepb.pdf");
    const form = pdf.getForm();
    setText(form, "Family Name", String(d.family || "").toUpperCase()); setText(form, "Given Name", givens);
    setText(form, "DOB", d.dob); setText(form, "016", d.mobile);
    setText(form, "Medicare", d.medicare_no); setText(form, "position", d.medicare_pos); setText(form, "expiry date", d.medicare_exp);
    setText(form, "address", addrOneLine); setText(form, "email", d.email);
    setText(form, "provider", d.employer); setText(form, "Study or work", `${d.position}${d.workplace ? " (" + d.workplace + ")" : ""}`);
    setText(form, "date of completion", signedDate);
    yesNo(form, "Y & N Cough for more than 2 weeks", d.tb_a1); yesNo(form, "Y&N Episodes of haemoptysis", d.tb_a2);
    yesNo(form, "y&N Unexplained fevers", d.tb_a3); yesNo(form, "Y&N unexpected weight loss", d.tb_a4);
    yesNo(form, "Treated for TB", d.tb_b1);
    if (d.tb_b1 === "Yes"){ setText(form, "year", d.tb_b1_year); setText(form, "completion", d.tb_b1_country); }
    yesNo(form, "Radio Button 6", d.tb_b2); yesNo(form, "Radio Button 9", d.tb_b3); yesNo(form, "Radio Button 10", d.tb_b4);
    if (d.tb_b4 === "Yes") setText(form, "regular medication", d.tb_b4_details);
    setText(form, "country of birth 2", d.birth_country); setText(form, "migrate 2", d.migrate);
    yesNo(form, "Radio Button 12", d.tb_c1a || "Yes");
    if (d.tb_c1b === "Yes" || d.tb_c1b === "No") yesNo(form, "Radio Button 13", d.tb_c1b);
    yesNo(form, "Radio Button 11", d.tb_c2);
    const travel = (Array.isArray(d.tb_travel) ? d.tb_travel : []).filter((t: any) => t && t.country);
    yesNo(form, "Radio Button 14", "Yes"); // born and lived in a high-TB country (first assessment)
    // Travel table: row 1 = country of birth; extra trips go in rows 3-4 (rows 1-2 share
    // field names with the Hep B assessor block, so we avoid "026"/"023"/"025").
    setText(form, "022", d.birth_country); setText(form, "024", d.lived_years || "");
    const slots = [["039", "038", "037"], ["045", "044", "043"], ["036", "035", "034"]];
    travel.slice(0, 3).forEach((t: any, i: number) => { const [a, b, cc] = slots[i]; setText(form, a, t.country); setText(form, b, t.year); setText(form, cc, t.duration); });
    const further = [d.tb_further, d.tb_c1b === "Not sure" ? "Visa medical TB test result: not sure - doctor is requesting a copy from the panel clinic." : ""].filter(Boolean).join(" ");
    setText(form, "further information", further);
    try { form.getTextField("further information").enableMultiline(); } catch {}
    // Undertaking
    setText(form, "FULL NAME", fullName); setText(form, "DATE OF BIRTH", d.dob);
    setText(form, "EMAIL", d.email); setText(form, "EMAIL 2", d.mobile);
    setText(form, "NSW HEALTH AGENCY/EDUCATION PROVIDER", d.employer); setText(form, "DATE", signedDate);
    radioPos(form, "AWARE", d.undertaking === "b" ? "second" : "first");
    // Hep B declaration - only when there's no vaccination record
    if (d.hepb_record === "No"){
      setText(form, "09", fullName.toUpperCase()); setText(form, "018", d.hepb_doses);
      setText(form, "014", d.hepb_reason); try { form.getTextField("014").enableMultiline(); } catch {}
      setText(form, "017", signedDate);
    }
    try { form.updateFieldAppearances(c.reg); } catch (e){ console.warn("appearances", String(e)); }
    const pages = pdf.getPages();
    // The TB tool's empty digital-signature widget paints a grey box over the page - remove it
    // so the drawn signature shows.
    try {
      const annots: any = pages[0].node.lookup(PDFName.of("Annots"));
      if (annots && annots.size){
        for (let i = annots.size() - 1; i >= 0; i--){
          const a: any = annots.lookup(i);
          const ft = a?.lookup?.(PDFName.of("FT")) || a?.lookup?.(PDFName.of("Parent"))?.lookup?.(PDFName.of("FT"));
          if (ft && ft.asString && ft.asString() === "/Sig") annots.remove(i);
        }
      }
    } catch (e){ console.warn("sig widget", String(e)); }
    sigAt(pages[0], c, [100, 300, 330, 334]);     // TB tool signature (p1)
    sigAt(pages[4], c, [96, 153, 300, 180]);     // Undertaking declaration signature (p5)
    if (d.hepb_record === "No"){
      tpt(pages[5], c, 368, 418, d.hepb_year ? `approx. ${d.hepb_year}` : "");   // drawn beside the box: "015" is shared with the assessor block
      sigAt(pages[5], c, [284, 272, 470, 298]);  // Hep B declarant signature (p6)
    }
    out.push({ key: "tb", title: FORMS[2].title, bytes: await pdf.save(), category: FORMS[2].category });
  }

  /* ---------- ISLHD health declaration (fillable) ---------- */
  if (want("health")) {
    const { pdf, ctx: c } = await open("islhd-health-declaration.pdf");
    const form = pdf.getForm();
    const names = form.getFields().map((f: any) => f.getName());
    setText(form, "Position applied for", d.position); setText(form, "Position reference number", d.position_ref);
    setText(form, "Given names", givens); setText(form, "Family name or surname", d.family);
    const aliasText = d.has_aliases === "Yes" && Array.isArray(d.aliases) ? d.aliases.map((a: any) => [a.given1, a.given2, a.given3, a.family].filter(Boolean).join(" ")).filter(Boolean).join("; ") : "N/A";
    setText(form, "If you name has change please state your previous names", aliasText || "N/A");
    setText(form, "Address for all correspondence", addrOneLine);
    setText(form, "Mobile", d.mobile); setText(form, "Email address", d.email);
    const radios = ["undefined", "undefined_2", "undefined_3", "undefined_4", "undefined_5", "undefined_6", "undefined_7", "undefined_8", "undefined_9", "undefined_10", "undefined_11"];
    radios.forEach((r, i) => {
      const v = d["h" + (i + 1)];
      yesNo(form, r, v);
      const det = i === 0 ? names.find((n: string) => n.includes("Australia1 Have you recently")) : names.find((n: string) => n.startsWith("If yes please provide details" + (i + 1) + " "));
      if (det && String(d["h" + (i + 1) + "_details"] || "").trim()) setText(form, det, d["h" + (i + 1) + "_details"]);
    });
    const q12 = names.find((n: string) => n.startsWith("If yes please provide details12"));
    if (q12){ setText(form, q12, d.h12 || "Nil"); }
    setText(form, "Name", fullName); setText(form, "Date", signedDate);
    try { form.updateFieldAppearances(c.reg); } catch (e){ console.warn("appearances", String(e)); }
    sigAt(pdf.getPages()[3], c, [164, 478, 360, 503]);
    out.push({ key: "health", title: FORMS[3].title, bytes: await pdf.save(), category: FORMS[3].category });
  }

  /* ---------- Authority to prescribe (no fields) ---------- */
  if (want("atp")) {
    const { pdf, ctx: c } = await open("authority-to-prescribe.pdf");
    const p = pdf.getPages()[0];
    if (d.atp_authority === "Yes") xpx(p, c, 66, 344); else if (d.atp_authority === "No") xpx(p, c, 66, 375);
    const ry = { none: 515, restricted: 546, no_authority: 577 } as any;
    if (ry[d.atp_restriction]) xpx(p, c, 66, ry[d.atp_restriction]);
    sigPx(p, c, 42, 678, 232, 706);
    tpx(p, c, 442, 703, signedDate, 10);
    out.push({ key: "atp", title: FORMS[4].title, bytes: await pdf.save(), category: FORMS[4].category });
  }

  /* ---------- Standard consent: employment checks (no fields) ---------- */
  if (want("consent")) {
    const { pdf, ctx: c } = await open("standard-consent-employment-checks.pdf");
    const p = pdf.getPages()[0];
    [233, 292, 320, 349].forEach((y) => xpx(p, c, 72, y));
    sigPx(p, c, 56, 484, 250, 512);
    tpx(p, c, 457, 509, signedDate, 10);
    out.push({ key: "consent", title: FORMS[5].title, bytes: await pdf.save(), category: FORMS[5].category });
  }

  return out;
}
