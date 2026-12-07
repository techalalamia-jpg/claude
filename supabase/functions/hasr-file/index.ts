// Supabase Edge Function: hasr-file
// بيجيب ملف PDF من Google Drive الخاص بحساب خدمة، وبعد ما يتأكد من صلاحية المستخدم.
// أسرار مطلوبة:  GDRIVE_SA  = محتوى ملف JSON الخاص بحساب الخدمة (كامل)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const b64u = (b: ArrayBuffer | string) => {
  const s = typeof b === "string" ? btoa(unescape(encodeURIComponent(b))) : btoa(String.fromCharCode(...new Uint8Array(b)));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
let tokCache: { t: string; exp: number } | null = null;
async function driveToken(): Promise<string> {
  if (tokCache && tokCache.exp > Date.now() + 60000) return tokCache.t;
  const sa = JSON.parse(Deno.env.get("GDRIVE_SA") || "{}");
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/drive.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + claim + "." + b64u(sig) }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("drive-auth");
  tokCache = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokCache.t;
}
const deny = (s: number, m: string) => new Response(m, { status: s, headers: CORS });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!/^[\w-]{10,}$/.test(id)) return deny(400, "bad id");
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await sb.auth.getUser(jwt);
    if (!u?.user) return deny(401, "no session");
    // الأدمن دايمًا مسموح له
    const { data: adm } = await sb.from("hasr_admins").select("user_id").eq("user_id", u.user.id);
    if (!adm || !adm.length) {
      const { data: row } = await sb.from("hasr_catalog").select("data").eq("code", "USR-" + (u.user.email || "")).maybeSingle();
      if (row?.data) {
        const perms = row.data.perms || {};
        const ok = Object.values(perms).some((p: any) => p && p.on && p.docsOn);
        if (!ok) return deny(403, "no docs permission");
        if (row.data.stopped) return deny(403, "stopped");
      }
    }
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + (await driveToken()) } });
    if (!r.ok) return deny(r.status === 404 ? 404 : 502, "drive " + r.status);
    return new Response(r.body, { headers: { ...CORS, "Content-Type": "application/pdf", "Cache-Control": "private, no-store" } });
  } catch (e) {
    return deny(500, "error");
  }
});
