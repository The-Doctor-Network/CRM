import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Saved copies of emails the CRM sends, so they can be opened from a doctor's / client's profile.
// Resend only keeps email content for a short time, so a copy is saved into sent_emails.
//   POST { action: "view", id }            (signed-in CRM users) -> the saved email; fetches it from Resend first if not saved yet
//   POST { action: "capture", secret }     (cron, every 15 min)  -> saves content for recently sent emails

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// Reading emails back needs a Full access Resend key (the sending key can only send). Falls back to the sending key.
const RESEND_API_KEY = Deno.env.get("RESEND_FULL_API_KEY") || Deno.env.get("RESEND_API_KEY");
const CRON_SECRET = "24ca4413bafe7d3dc0617a16a1149f78a69be448c031c724";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
function json(obj: unknown, status = 200){ return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } }); }
let lastError = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchFromResend(id: string){
  if (!RESEND_API_KEY) return null;
  const r = await fetch(`https://api.resend.com/emails/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${RESEND_API_KEY}` } });
  if (!r.ok){ lastError = r.status + " " + (await r.text().catch(() => "")).slice(0, 200); return null; }
  return await r.json().catch(() => null);
}
async function capture(admin: any, row: any){
  const e = await fetchFromResend(row.resend_message_id);
  const upd: Record<string, unknown> = { content_checked_at: new Date().toISOString() };
  if (e && (e.html || e.text)){
    upd.body_html = e.html || null; upd.body_text = e.text || null; upd.from_email = e.from || null;
    upd.cc_list = Array.isArray(e.cc) ? e.cc.join(", ") : (e.cc || null);
  }
  await admin.from("sent_emails").update(upd).eq("id", row.id);
  return { ...row, ...upd };
}
function view(r: any){
  return { id: r.id, subject: r.subject, to: r.to_email, from: r.from_email, cc: r.cc_list, sentAt: r.sent_at, status: r.status,
    html: r.body_html, text: r.body_text, available: !!(r.body_html || r.body_text) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let b: any; try { b = await req.json(); } catch { return json({ error: "Invalid request" }, 400); }
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  if (b.action === "capture"){
    if (b.secret !== CRON_SECRET) return json({ error: "Forbidden" }, 403);
    const since = new Date(Date.now() - 3 * 86400000).toISOString();
    const retry = new Date(Date.now() - 20 * 60000).toISOString();
    const { data: rows } = await admin.from("sent_emails").select("id, resend_message_id")
      .is("body_html", null).is("body_text", null).not("resend_message_id", "is", null).gte("sent_at", since)
      .or(`content_checked_at.is.null,content_checked_at.lt.${retry}`).order("sent_at", { ascending: false }).limit(60);
    let saved = 0;
    for (const row of rows || []){ const r = await capture(admin, row); if (r.body_html || r.body_text) saved++; await sleep(600); }
    return json({ ok: true, checked: (rows || []).length, saved, lastError });
  }

  if (b.action === "view"){
    const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
    const { data: u } = await userClient.auth.getUser();
    if (!u?.user) return json({ error: "Please sign in again." }, 401);
    const { data: row } = await admin.from("sent_emails").select("*").eq("id", String(b.id || "")).maybeSingle();
    if (!row) return json({ error: "Email not found." }, 404);
    if (!row.body_html && !row.body_text && row.resend_message_id){ Object.assign(row, await capture(admin, row)); }
    return json(view(row));
  }
  return json({ error: "Unknown action" }, 400);
});
