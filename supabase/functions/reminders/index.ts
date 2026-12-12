// FollowFK cloud reminder engine (Supabase Edge Function "reminders").
// pg_cron calls it every minute. It finds Pending follow-ups that are due and
// sends a Web Push to every device the owner registered, so reminders arrive
// even when every PC is off.
//
// It keeps its own marker (clients.pushed_for_at) so it never fights with the
// PC engine, which uses notified_for_at for ntfy.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const VAPID_PUBLIC = Deno.env.get("VAPID_PUBLIC_KEY")!;
const VAPID_PRIVATE = Deno.env.get("VAPID_PRIVATE_KEY")!;
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com";

// Send when due: from 60 s early up to 15 min late (covers a missed cron tick).
const EARLY_MS = 60_000;
const LATE_MS = 15 * 60_000;

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

type Client = {
  id: number;
  owner_id: string;
  client_name: string | null;
  phone: string | null;
  followup_date: string | null;
  followup_time: string | null;
  followup_at: string;
  pushed_for_at: string | null;
  discussion_notes: string | null;
  webinar_slot: string | null;
  is_office_visit: boolean | null;
};

function payloadFor(c: Client) {
  const phone = String(c.phone ?? "").trim();
  const linked = phone !== "" && !phone.startsWith("unlinked_");
  const digits = phone.replace(/\D/g, "");
  const name = (c.client_name ?? "").trim() || (linked ? `+${digits}` : "Client");
  const slot = (c.webinar_slot ?? "").trim();
  let title = `Follow-up: ${name}`;
  if (slot) title = `Webinar in 5 min (${slot}): ${name}`;
  else if (c.is_office_visit) title = `Office visit: ${name}`;

  const lines: string[] = [];
  lines.push(linked ? `+${digits}` : "Number not linked yet: open the CRM");
  lines.push(`${c.followup_date ?? ""} ${c.followup_time ?? ""}`.trim());
  const notes = (c.discussion_notes ?? "").trim();
  if (notes) lines.push(notes.slice(0, 240));

  return JSON.stringify({
    title,
    body: lines.filter(Boolean).join("\n"),
    url: "./#/followups",
    tag: `fu-${c.id}`,
    wa: linked && digits ? `https://wa.me/${digits}` : "",
  });
}

async function run() {
  const now = Date.now();
  const { data: cfg } = await db.from("app_config").select("service_enabled").eq("id", 1).maybeSingle();
  if (cfg && cfg.service_enabled === false) return { off: true };
  const { data: due, error } = await db
    .from("clients")
    .select("id,owner_id,client_name,phone,followup_date,followup_time,followup_at,pushed_for_at,discussion_notes,webinar_slot,is_office_visit")
    .eq("status", "Pending")
    .gte("followup_at", new Date(now - LATE_MS).toISOString())
    .lte("followup_at", new Date(now + EARLY_MS).toISOString())
    .limit(500);
  if (error) throw error;

  const todo = (due as Client[]).filter((c) =>
    !c.pushed_for_at || new Date(c.pushed_for_at).getTime() !== new Date(c.followup_at).getTime()
  );
  if (!todo.length) return { due: 0, sent: 0, removed: 0 };

  // Skip blocked or expired accounts.
  const owners = [...new Set(todo.map((c) => c.owner_id))];
  const { data: profs } = await db.from("profiles").select("id,role,status,expires_at").in("id", owners);
  const allowed = new Set(
    (profs ?? [])
      .filter((p) => p.role === "admin" || (p.status !== "blocked" && new Date(p.expires_at).getTime() > now))
      .map((p) => p.id),
  );

  const { data: subs } = await db
    .from("push_subscriptions")
    .select("id,user_id,endpoint,p256dh,auth")
    .in("user_id", owners);
  const byUser = new Map<string, typeof subs>();
  for (const s of subs ?? []) {
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
    byUser.get(s.user_id)!.push(s);
  }

  let sent = 0;
  const dead = new Set<number>();
  const ok = new Set<number>();
  for (const c of todo) {
    // Mark first, so a slow or failing push never causes a repeat every minute.
    await db.from("clients").update({ pushed_for_at: c.followup_at }).eq("id", c.id);
    if (!allowed.has(c.owner_id)) continue;
    const payload = payloadFor(c);
    for (const s of byUser.get(c.owner_id) ?? []) {
      if (dead.has(s.id)) continue;
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
          { TTL: 3600, urgency: "high" },
        );
        ok.add(s.id);
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) dead.add(s.id);
        else console.error("push failed", s.id, code, (e as Error).message);
      }
    }
  }
  if (dead.size) await db.from("push_subscriptions").delete().in("id", [...dead]);
  if (ok.size) await db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).in("id", [...ok]);
  return { due: todo.length, sent, removed: dead.size };
}

Deno.serve(async (req) => {
  if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  try {
    const result = await run();
    return Response.json(result);
  } catch (e) {
    console.error(e);
    return Response.json({ error: String((e as Error).message ?? e) }, { status: 500 });
  }
});
