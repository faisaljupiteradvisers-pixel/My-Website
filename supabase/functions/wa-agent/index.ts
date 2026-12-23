// FollowFK WhatsApp follow-up agent (Edge Function "wa-agent"). Admin account only for now.
//
// Three ways in:
//  1. pg_cron every 2 min (x-cron-secret)       -> read replies, plan new messages, give them send times, send what is due
//  2. Evolution API webhook (?hook=<token>)       -> stores chat messages of CRM clients (other chats are ignored, never stored)
//     A voice note or text in the user's own "Message yourself" chat is a command for the assistant (assistant.js)
//  3. the web app (user's login token, { action }) -> connect / QR / pairing code, status, test message, run now, logout
//
// Human-like rules
//  - only follow-ups that became due AFTER the switch was turned on (wa_settings.enabled_at); older ones are never sent
//  - every message is written fresh by Gemini from the client's notes, calls and chat (professional English)
//  - send times are random inside working hours/days, with a random gap between messages and a daily cap
//  - "typing…" is shown for a few seconds before each message (Evolution's delay)
//  - nothing goes to a client who wrote or was messaged in the last 20 hours; a reply cancels anything queued
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";
import { askGeminiJson, normalizePhone, zonedToDate } from "./ai-core.js";
import { cleanTemplates, nameWarning, pickTemplate } from "./templates.js";
import { assistantPrompt, canUndo, cleanSettings, confirmText, isSelfChat, MARK, planUpdate } from "./assistant.js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const VAPID_PUBLIC = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const VAPID_PRIVATE = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com";
if (VAPID_PUBLIC && VAPID_PRIVATE) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const BUDGET_MS = 110_000;
const PLAN_PER_RUN = 4;          // Gemini writes at most this many new messages per run
const ANALYZE_PER_RUN = 3;       // and reads at most this many client replies
const SETTLE_MS = 4 * 60_000;    // wait until the client has stopped typing for 4 min before reading the chat
const QUIET_MS = 20 * 3600_000;  // no follow-up if we talked to this client in the last 20 h
const MAX_LATE_MS = 3 * 86400_000;

type S = {
  user_id: string; enabled: boolean; enabled_at: string | null; mode: "draft" | "auto"; agent_enabled: boolean;
  evo_url: string; evo_key: string; instance: string; webhook_token: string; daily_cap: number;
  start_hour: number; end_hour: number; min_gap_min: number; max_gap_min: number; work_days: string;
  style_notes: string; signoff: string; conn_state: string; last_error: string;
  templates?: string[]; // the user's own messages; when present they are used instead of AI-written ones
};
type Client = {
  id: number; owner_id: string; client_name: string | null; phone: string | null; visa_country: string | null;
  lead_quality: string | null; discussion_notes: string | null; is_office_visit: boolean | null; webinar_slot: string | null;
  followup_date: string | null; followup_time: string | null; followup_at: string | null; status: string | null;
  chained_next_steps: Array<Record<string, unknown>> | null;
};
type Msg = {
  id: number; owner_id: string; client_id: number | null; phone: string; jid: string; direction: "in" | "out";
  kind: string; status: string; body: string; for_followup_at: string | null; send_at: string | null;
  sent_at: string | null; created_at: string; analyzed: boolean;
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const MIN = 60_000;

// ---------------------------------------------------------------- time in the user's time zone
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function local(d: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24, minute: +p.minute, dow: DOW.indexOf(p.weekday) };
}
function addDays(dateStr: string, n: number) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function time12(h: number, m: number) {
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function atLocal(dateStr: string, h: number, m: number, tz: string): Date {
  if (h >= 24) { h = 23; m = 59; }
  return zonedToDate(dateStr, time12(h, m), tz)!;
}
function calendar(tz: string) {
  const out: string[] = [];
  for (let i = 0; i < 21; i++) {
    const d = new Date(Date.now() + i * 86400_000);
    const l = local(d, tz);
    out.push(`${l.date} ${DOW[l.dow]}${i === 0 ? " (today)" : i === 1 ? " (tomorrow)" : ""}`);
  }
  return out.join("\n");
}
const shortDate = (d: Date, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "2-digit", month: "short" }).format(d);

// ---------------------------------------------------------------- helpers
function linkedPhone(p: string | null | undefined) {
  const s = String(p ?? "").trim();
  if (!s || s.startsWith("unlinked_")) return "";
  return normalizePhone(s);
}
function digitsOfJid(jid: string) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}
async function settingsFor(uid: string) {
  const { data } = await db.from("user_settings").select("gemini_api_key,gemini_model,consultant_name,company_name,timezone").eq("user_id", uid).maybeSingle();
  const { data: prof } = await db.from("profiles").select("role,full_name,business_name").eq("id", uid).maybeSingle();
  return {
    key: data?.gemini_api_key || "", model: data?.gemini_model || undefined, tz: data?.timezone || "Asia/Karachi",
    me: data?.consultant_name || prof?.full_name || "", company: data?.company_name || prof?.business_name || "",
    admin: prof?.role === "admin",
  };
}
async function setErr(uid: string, msg: string) {
  await db.from("wa_settings").update({ last_error: msg.slice(0, 500) }).eq("user_id", uid);
}

async function notify(uid: string, title: string, body: string, tag: string) {
  if (!VAPID_PUBLIC) return;
  const { data: subs } = await db.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("user_id", uid);
  const payload = JSON.stringify({ title, body: body.slice(0, 300), url: "./#/whatsapp", tag });
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3600, urgency: "normal" });
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("push_subscriptions").delete().eq("id", s.id);
    }
  }
}

// ---------------------------------------------------------------- Evolution API
async function evo(s: S, method: string, path: string, body?: unknown, timeoutMs = 45_000) {
  if (!s.evo_url || !s.evo_key) throw new Error("WhatsApp server is not set up yet (Evolution URL / API key).");
  const r = await fetch(s.evo_url.replace(/\/+$/, "") + path, {
    method,
    headers: { apikey: s.evo_key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let j: unknown = text;
  try { j = JSON.parse(text); } catch (_) { /* plain text */ }
  if (!r.ok) {
    const m = (j as { response?: { message?: unknown }; message?: unknown })?.response?.message ?? (j as { message?: unknown })?.message ?? j;
    const err = new Error(`WhatsApp server ${r.status}: ${typeof m === "string" ? m : JSON.stringify(m)}`.slice(0, 400));
    (err as Error & { status?: number }).status = r.status;
    throw err;
  }
  return j as Record<string, any>;
}
const inst = (s: S) => encodeURIComponent(s.instance || "followfk");
const webhookUrl = (s: S) => `${SUPABASE_URL}/functions/v1/wa-agent?hook=${s.webhook_token}`;

async function evoState(s: S) {
  try {
    const j = await evo(s, "GET", `/instance/connectionState/${inst(s)}`, undefined, 15_000);
    return String((j.instance ?? j).state ?? "unknown");
  } catch (e) {
    if ((e as { status?: number }).status === 404) return "missing";
    throw e;
  }
}

// ---------------------------------------------------------------- AI: write one follow-up message
async function recentOthers(uid: string) {
  // what went to OTHER clients lately: every message must look different (WhatsApp flags look-alike texts)
  const { data } = await db.from("wa_messages").select("body").eq("owner_id", uid).eq("direction", "out").eq("kind", "followup")
    .in("status", ["draft", "scheduled", "sending", "sent"]).order("created_at", { ascending: false }).limit(8);
  return (data ?? []).map((m) => String(m.body || "").slice(0, 160)).filter(Boolean);
}

async function writeMessage(ai: Awaited<ReturnType<typeof settingsFor>>, s: S, c: Client, history: Msg[], calls: Array<{ call_date: string; crm_notes: string }>, others: string[] = [], sendAt = new Date()) {
  const now = local(sendAt, ai.tz); // the day the client will read it (drafts are written a day ahead)
  const partOfDay = now.hour < 12 ? "morning" : now.hour < 17 ? "afternoon" : "evening";
  const chat = history.slice(-12).map((m) => `${m.direction === "in" ? "CLIENT" : "US"} (${(m.sent_at || m.created_at).slice(0, 10)}): ${m.body.slice(0, 400)}`).join("\n");
  const prevOpenings = [
    ...history.filter((m) => m.direction === "out").slice(-5).map((m) => m.body.split(/[.!?\n]/)[0]),
    ...others.map((b) => b.split(/[.!?\n]/).slice(0, 2).join(". ")),
  ].join(" | ");
  const openers = ["a greeting with the name", "just the name and straight to the point", "a short friendly check-in", "a reference to the last conversation", "a thank-you for their time on the call", "a question first"];
  const opener = openers[Math.floor(Math.random() * openers.length)];
  const prompt = `You write ONE WhatsApp follow-up message from a consultant to a client.

Consultant: ${ai.me || "(not given)"}${ai.company ? `, ${ai.company}` : ""}
Now: ${partOfDay}, ${DOW[now.dow]} ${now.date}

CLIENT RECORD (CRM, may be in Roman Urdu or English; may contain tags):
- Name field: ${c.client_name || "(none)"}
- Interested in: ${c.visa_country || "(not given)"}
- Lead quality: ${c.lead_quality || "(not given)"}
- Office visit planned: ${c.is_office_visit ? "yes" : "no"}
- Notes: ${(c.discussion_notes || "").slice(0, 1800) || "(none)"}

LAST CALL NOTES:
${calls.map((k) => `[${k.call_date.slice(0, 10)}] ${String(k.crm_notes || "").slice(0, 1800)}`).join("\n") || "(none)"}

EARLIER WHATSAPP CHAT (oldest first):
${chat || "(no chat yet)"}

${s.style_notes ? `THE CONSULTANT'S OWN STYLE / SAMPLE MESSAGES (copy the tone, not the exact words):\n${s.style_notes.slice(0, 1500)}\n` : ""}
RULES
- Professional, warm, natural English, like a real person typing on WhatsApp. 2 to 4 short sentences, at most 70 words.
- Name field often has tags (country, month, "visa", numbers), e.g. "M Aaqib Austria 17 Nov" -> "Aaqib". Use the first name only if it is clearly a person's name; otherwise no name.
- Mention ONE concrete thing from the notes / calls / chat (e.g. documents they were going to send, the programme, the visit) so it is clearly personal.
- The notes can be weeks or months old. Days and times in them ("tomorrow", "Friday 7 PM", "next week") belong to the day the note was written, so they are normally in the PAST. Never present them as upcoming; ask how it went or offer a new time instead. Dates in the name field or notes (e.g. "18 Nov") show when that was.
- If the last call says the client still has to send or do something, ask about exactly that.
- Never invent facts, prices, dates, results, guarantees or offers that are not in the record.
- Every message must look different from the others. Do NOT reuse the openings, sentence patterns or closing questions of these recent messages: ${prevOpenings || "(none)"}
- This time open with ${opener}. Avoid stock phrases like "I hope you are doing well", "hope you're having a good start to the week", "just checking in", "following up on".
- If you greet, it fits the ${partOfDay}. No "Dear Sir/Madam", no hashtags, no links, at most one emoji (usually none).
- Never say or hint that it is automated, a reminder system or AI.
- End with a soft question or a clear easy next step.
${s.signoff ? `- End with this sign-off on its own line: ${s.signoff}` : "- No formal signature."}
- If the record shows the client is not interested, asked not to be contacted, the case is closed, or there is nothing sensible to follow up, set "skip": true.

Answer JSON only: {"message": "...", "skip": false, "reason": "short reason if skip"}`;
  const j = await askGeminiJson(prompt, { key: ai.key, model: ai.model, temperature: 0.9 });
  return { message: String(j.message || "").trim(), skip: !!j.skip, reason: String(j.reason || "") };
}

// ---------------------------------------------------------------- AI: read a reply and decide the next follow-up
async function readReply(ai: Awaited<ReturnType<typeof settingsFor>>, s: S, c: Client, history: Msg[]) {
  const chat = history.slice(-20).map((m) => `${m.direction === "in" ? "CLIENT" : "US"} (${new Date(m.sent_at || m.created_at).toISOString().slice(0, 16).replace("T", " ")} UTC): ${m.body.slice(0, 600)}`).join("\n");
  const prompt = `You are the follow-up assistant of a consultant${ai.company ? ` at ${ai.company}` : ""}. A client has just replied on WhatsApp.
Decide what happens next. Time zone ${ai.tz}. Working hours ${s.start_hour}:00-${s.end_hour}:00.

Calendar:
${calendar(ai.tz)}

CLIENT: ${c.client_name || "(no name)"} · ${c.visa_country || ""} · lead ${c.lead_quality || "?"}
Current follow-up: ${c.status === "Pending" && c.followup_date ? `${c.followup_date} ${c.followup_time}` : "none"}
Notes: ${(c.discussion_notes || "").slice(0, 1500)}

CHAT (oldest first):
${chat}

Answer JSON only:
{
 "summary": "one short English line: what the client said / wants",
 "intent": "interested | needs_time | question | sent_documents | not_interested | done | other",
 "next_followup": {"date": "YYYY-MM-DD", "time": "h:mm AM/PM"} or null,
 "stop": false,
 "needs_you": true,
 "todo": "one short line: what the consultant should do now (reply, call, check documents…)"
}
Rules: if the client gives a time ("next week", "after Eid", "Monday", "in 2 days") use it; if they asked a question or sent something, needs_you = true and next_followup in 1-2 working days; if they clearly said not interested / stop messaging, stop = true and next_followup = null; otherwise pick a sensible date 2-7 days ahead. Times must be inside working hours.`;
  return await askGeminiJson(prompt, { key: ai.key, model: ai.model, temperature: 0.2 });
}

// ---------------------------------------------------------------- CRM: move to the next step (same rules as the web app)
function nextStepFields(c: Client, tz: string, extraNote: string) {
  const chain = Array.isArray(c.chained_next_steps) ? [...c.chained_next_steps] : [];
  const nowMs = Date.now();
  const prev = String(c.discussion_notes || "").trim();
  while (chain.length) {
    const nxt = (chain.shift() || {}) as Record<string, unknown>;
    const nDate = String(nxt.date || nxt.followup_date || "").trim();
    const nTime = String(nxt.time || nxt.followup_time || "11:00 AM").trim();
    const at = zonedToDate(nDate, nTime, tz);
    if (!at) continue;
    if (nxt.repeat_weekly) chain.push({ ...nxt, date: addDays(local(at, tz).date, 7), time: nTime });
    if (at.getTime() < nowMs - 60_000) continue;
    const action = [nxt.action, nxt.note].map((v) => String(v || "").trim()).filter(Boolean).join(" — ");
    const base = prev.startsWith("[Next Step]") ? prev.split("\n---\n").slice(1).join("\n---\n") : prev;
    return {
      followup_date: nDate, followup_time: nTime, followup_at: at.toISOString(), notified_for_at: null, status: "Pending",
      whatsapp_msg: String(nxt.whatsapp_msg || ""),
      discussion_notes: (action ? `[Next Step] ${action}\n---\n${extraNote}\n${base}` : `${extraNote}\n${prev}`).slice(0, 4000),
      chained_next_steps: chain,
    };
  }
  return { status: "Done", chained_next_steps: [], discussion_notes: `${extraNote}\n${prev}`.slice(0, 4000) };
}

// ---------------------------------------------------------------- 1. read client replies
async function analyzeReplies(s: S, ai: Awaited<ReturnType<typeof settingsFor>>, deadline: number) {
  const { data: unread } = await db.from("wa_messages").select("id,client_id,created_at")
    .eq("owner_id", s.user_id).eq("analyzed", false).order("created_at", { ascending: true }).limit(100);
  const byClient = new Map<number, { ids: number[]; last: number }>();
  for (const m of unread ?? []) {
    if (!m.client_id) continue;
    const g = byClient.get(m.client_id) ?? { ids: [], last: 0 };
    g.ids.push(m.id); g.last = Math.max(g.last, new Date(m.created_at).getTime());
    byClient.set(m.client_id, g);
  }
  let n = 0;
  for (const [clientId, g] of byClient) {
    if (Date.now() - g.last < SETTLE_MS) continue; // still chatting
    if (n >= ANALYZE_PER_RUN || Date.now() > deadline) break;
    n++;
    const { data: c } = await db.from("clients").select("*").eq("id", clientId).maybeSingle();
    const markRead = () => db.from("wa_messages").update({ analyzed: true }).in("id", g.ids);
    if (!c) { await markRead(); continue; }
    const name = c.client_name || `+${c.phone}`;
    const { data: hist } = await db.from("wa_messages").select("*").eq("client_id", clientId).in("status", ["sent", "received"]).order("created_at", { ascending: true }).limit(40);
    const lastIn = (hist ?? []).filter((m: Msg) => m.direction === "in").pop();
    if (!s.agent_enabled || !ai.key) {
      await markRead();
      await notify(s.user_id, `WhatsApp reply: ${name}`, lastIn?.body || "New message", `wa-in-${clientId}`);
      continue;
    }
    let r: Record<string, any>;
    try { r = await readReply(ai, s, c as Client, (hist ?? []) as Msg[]); }
    catch (e) { await setErr(s.user_id, `Reading a reply failed: ${(e as Error).message}`); break; } // try again next run
    const today = shortDate(new Date(), ai.tz);
    const upd: Record<string, unknown> = {};
    let nextTxt = "";
    if (r.stop) {
      Object.assign(upd, { status: "Done", chained_next_steps: [] });
      nextTxt = "follow-ups stopped";
    } else if (r.next_followup && r.next_followup.date && r.next_followup.time) {
      const at = zonedToDate(String(r.next_followup.date), String(r.next_followup.time), ai.tz);
      if (at && at.getTime() > Date.now() + 30 * MIN && at.getTime() < Date.now() + 150 * 86400_000) {
        Object.assign(upd, {
          followup_date: String(r.next_followup.date), followup_time: String(r.next_followup.time),
          followup_at: at.toISOString(), notified_for_at: null, pushed_for_at: null, status: "Pending",
        });
        nextTxt = `next follow-up ${r.next_followup.date} ${r.next_followup.time}`;
      }
    }
    const line = `[WA ${today}] ${String(r.summary || "Client replied").slice(0, 300)}${nextTxt ? ` → ${nextTxt}` : ""}${r.todo ? ` · To do: ${String(r.todo).slice(0, 200)}` : ""}`;
    upd.discussion_notes = `${line}\n${String(c.discussion_notes || "")}`.slice(0, 4000);
    await db.from("clients").update(upd).eq("id", clientId);
    await markRead();
    await notify(s.user_id, `WhatsApp reply: ${name}`, `${r.summary || lastIn?.body || ""}${r.todo ? `\nTo do: ${r.todo}` : ""}${nextTxt ? `\n${nextTxt}` : ""}`, `wa-in-${clientId}`);
  }
}

// ---------------------------------------------------------------- 2. plan messages for follow-ups that are due
async function dropStaleDrafts(s: S) {
  // the follow-up was done, moved or deleted in the CRM after its draft was written
  const { data: drafts } = await db.from("wa_messages").select("id,client_id,phone,for_followup_at,by_user,status")
    .eq("owner_id", s.user_id).eq("kind", "followup").or("status.eq.draft,and(status.eq.scheduled,by_user.eq.true)").limit(200);
  if (!drafts?.length) return;
  const { data: cl, error } = await db.from("clients").select("id,status,phone,followup_at").in("id", drafts.map((m) => m.client_id).filter(Boolean));
  if (error) return;
  const at = new Map((cl ?? []).filter((c) => c.status === "Pending" && c.followup_at).map((c) => [c.id, `${linkedPhone(c.phone)}|${new Date(c.followup_at).getTime()}`]));
  // a message the user dictated is kept: it moves to the client's new follow-up time
  for (const m of drafts.filter((x) => x.by_user)) {
    const c = (cl ?? []).find((x) => x.id === m.client_id);
    if (c?.status === "Pending" && c.followup_at && linkedPhone(c.phone) && at.get(c.id) !== `${m.phone}|${new Date(m.for_followup_at).getTime()}`) {
      const r = await db.from("wa_messages").update({ for_followup_at: c.followup_at, phone: linkedPhone(c.phone), send_at: null, updated_at: new Date().toISOString() }).eq("id", m.id).in("status", ["draft", "scheduled"]);
      if (!r.error) { m.for_followup_at = c.followup_at; m.phone = linkedPhone(c.phone); }
    }
  }
  const stale = drafts.filter((m) => at.get(m.client_id) !== `${m.phone}|${new Date(m.for_followup_at).getTime()}`).map((m) => m.id);
  if (stale.length) {
    await db.from("wa_messages").update({ status: "cancelled", error: "The follow-up was done or moved in the CRM", updated_at: new Date().toISOString() })
      .in("id", stale).in("status", ["draft", "scheduled"]);
  }
}

async function plan(s: S, ai:Awaited<ReturnType<typeof settingsFor>>, deadline: number) {
  const own = cleanTemplates(s.templates);
  if (!s.enabled_at || (!ai.key && !own.length)) return 0;
  const now = Date.now();
  const from = new Date(Math.max(new Date(s.enabled_at).getTime(), now - MAX_LATE_MS)).toISOString();
  // draft mode writes today's and tomorrow's messages ahead, so there is time to check them; auto mode waits until due
  const until = s.mode === "draft" ? atLocal(addDays(local(new Date(now), ai.tz).date, 1), 24, 0, ai.tz) : new Date(now);
  const { data: due } = await db.from("clients").select("*")
    .eq("owner_id", s.user_id).eq("status", "Pending")
    .gte("followup_at", from).lte("followup_at", until.toISOString())
    .order("followup_at", { ascending: true }).limit(80);
  const cands = ((due ?? []) as Client[]).filter((c) => linkedPhone(c.phone) && !(c.webinar_slot || "").trim());
  if (!cands.length) return 0;
  const { data: done } = await db.from("wa_messages").select("client_id,for_followup_at").eq("kind", "followup").in("client_id", cands.map((c) => c.id));
  const seen = new Set((done ?? []).map((m) => `${m.client_id}|${new Date(m.for_followup_at).getTime()}`));
  let made = 0, drafts = 0;
  const others = own.length ? [] : await recentOthers(s.user_id);
  const used = new Map<string, number>();
  for (const c of cands) {
    if (made >= (own.length ? 40 : PLAN_PER_RUN) || Date.now() > deadline) break;
    if (seen.has(`${c.id}|${new Date(c.followup_at!).getTime()}`)) continue;
    const { data: hist } = await db.from("wa_messages").select("*").eq("client_id", c.id).in("status", ["sent", "received"]).order("created_at", { ascending: true }).limit(30);
    const history = (hist ?? []) as Msg[];
    const lastTalk = Math.max(0, ...history.map((m) => new Date(m.sent_at || m.created_at).getTime()));
    const base = { owner_id: s.user_id, client_id: c.id, phone: linkedPhone(c.phone), direction: "out", kind: "followup", for_followup_at: c.followup_at };
    const sendAt = Math.max(now, new Date(c.followup_at!).getTime());
    if (sendAt - lastTalk < QUIET_MS) {
      if (sendAt > now) continue; // not due yet: decide again later
      await db.from("wa_messages").insert({ ...base, status: "skipped", error: "Talked on WhatsApp in the last 20 hours" });
      continue;
    }
    const { data: calls } = await db.from("call_logs").select("call_date,crm_notes").eq("owner_id", s.user_id).eq("client_phone", c.phone).order("call_date", { ascending: false }).limit(2);
    // the notes call this client by another name: never send that by itself, the user checks it first
    const other = nameWarning(c.client_name, [c.discussion_notes, ...(calls ?? []).map((k) => k.crm_notes)].join("\n"), ai.me);
    const status = s.mode === "auto" && !other ? "scheduled" : "draft";
    const error = other ? `Check the name: saved as "${c.client_name}", but the notes say "${other}"`.slice(0, 300) : "";
    if (own.length) {
      const body = pickTemplate(own, c, history.filter((m) => m.direction === "out").map((m) => m.body), used);
      if (!body) continue;
      made++;
      const ins = await db.from("wa_messages").insert({ ...base, status, error, body: body.slice(0, 2000) });
      if (!ins.error && status === "draft") drafts++;
      continue;
    }
    let w;
    try { w = await writeMessage(ai, s, c, history, (calls ?? []) as Array<{ call_date: string; crm_notes: string }>, others, new Date(sendAt)); }
    catch (e) { await setErr(s.user_id, `Writing a message failed: ${(e as Error).message}`); break; }
    made++;
    if (w.skip || !w.message) {
      await db.from("wa_messages").insert({ ...base, status: "skipped", body: w.message, error: `AI: ${w.reason || "nothing to follow up"}`.slice(0, 300) });
      continue;
    }
    const ins = await db.from("wa_messages").insert({ ...base, status, error, body: w.message.slice(0, 2000) });
    if (!ins.error) others.unshift(w.message.slice(0, 160));
    if (!ins.error && status === "draft") drafts++;
  }
  if (drafts) await notify(s.user_id, "WhatsApp follow-ups ready", `${drafts} new message${drafts > 1 ? "s" : ""} to check and approve`, "wa-drafts");
  return made;
}

// ---------------------------------------------------------------- 3. random send times
async function assignTimes(s: S, tz: string) {
  const { data: open } = await db.from("wa_messages").select("id,send_at,for_followup_at")
    .eq("owner_id", s.user_id).eq("status", "scheduled").is("send_at", null).order("created_at", { ascending: true }).limit(100);
  if (!open?.length) return;
  const since = new Date(Date.now() - 36 * 3600_000).toISOString();
  const { data: busy } = await db.from("wa_messages").select("send_at,sent_at,status")
    .eq("owner_id", s.user_id).eq("direction", "out").in("status", ["scheduled", "sending", "sent"]).or(`send_at.gte.${since},sent_at.gte.${since}`).limit(1000);
  const count = new Map<string, number>();
  const times: number[] = [];
  for (const b of busy ?? []) {
    const t = b.sent_at || b.send_at;
    if (!t) continue;
    const d = local(new Date(t), tz).date;
    count.set(d, (count.get(d) ?? 0) + 1);
    times.push(new Date(t).getTime());
  }
  const days = new Set(String(s.work_days || "1,2,3,4,5,6").split(",").map((x) => +x.trim()).filter((x) => x >= 0 && x <= 6));
  if (!days.size) [1, 2, 3, 4, 5, 6].forEach((d) => days.add(d));
  const gap = () => rand(s.min_gap_min, Math.max(s.min_gap_min, s.max_gap_min)) * MIN + rand(0, 59_000);
  const startOf = (d: string) => atLocal(d, s.start_hour, 0, tz).getTime() + rand(0, 25) * MIN;
  const endOf = (d: string) => atLocal(d, s.end_hour, 0, tz).getTime() - 3 * MIN;

  for (const m of open) {
    // a draft approved a day early still waits for its own follow-up time
    let t = Math.max(Date.now(), m.for_followup_at ? new Date(m.for_followup_at).getTime() : 0) + rand(1, 6) * MIN;
    for (let guard = 0; guard < 400; guard++) {
      const L = local(new Date(t), tz);
      const day = L.date;
      if (!days.has(L.dow) || (count.get(day) ?? 0) >= s.daily_cap || t > endOf(day)) { t = startOf(addDays(day, 1)); continue; }
      const st = atLocal(day, s.start_hour, 0, tz).getTime();
      if (t < st) { t = startOf(day); continue; }
      const clash = times.find((x) => Math.abs(x - t) < s.min_gap_min * MIN);
      if (clash !== undefined) { t = Math.max(...times.filter((x) => Math.abs(x - t) < s.max_gap_min * MIN * 2)) + gap(); continue; }
      break;
    }
    const day = local(new Date(t), tz).date;
    count.set(day, (count.get(day) ?? 0) + 1);
    times.push(t);
    await db.from("wa_messages").update({ send_at: new Date(t).toISOString(), updated_at: new Date().toISOString() }).eq("id", m.id).eq("status", "scheduled");
  }
}

// ---------------------------------------------------------------- 4. send what is due
async function sendOne(s: S, m: Msg, tz: string): Promise<string> {
  const fail = async (status: string, error: string, extra: Record<string, unknown> = {}) => {
    await db.from("wa_messages").update({ status, error: error.slice(0, 400), updated_at: new Date().toISOString(), ...extra }).eq("id", m.id);
    return `${status}: ${error}`;
  };
  let c: Client | null = null;
  if (m.kind === "followup") {
    const { data } = await db.from("clients").select("*").eq("id", m.client_id).maybeSingle();
    c = data as Client | null;
    if (!c) return fail("cancelled", "Client was deleted");
    if (c.status !== "Pending" || !c.followup_at || new Date(c.followup_at).getTime() !== new Date(m.for_followup_at!).getTime()) {
      return fail("cancelled", "The follow-up was done or moved in the CRM");
    }
    if (linkedPhone(c.phone) !== normalizePhone(m.phone)) return fail("cancelled", "The client's number was changed in the CRM");
    const { data: lastIn } = await db.from("wa_messages").select("id").eq("client_id", c.id).eq("direction", "in").gte("created_at", m.created_at).limit(1);
    if (lastIn?.length) return fail("cancelled", "Client wrote on WhatsApp meanwhile");
  }
  const phone = normalizePhone(m.phone);
  if (!phone) return fail("failed", "No valid phone number");
  let target = m.jid || phone;
  try {
    const chk = await evo(s, "POST", `/chat/whatsappNumbers/${inst(s)}`, { numbers: [phone] }, 20_000);
    const row = Array.isArray(chk) ? chk[0] : (chk as any)?.[0];
    if (row && row.exists === false) return fail("failed", "This number is not on WhatsApp");
    if (row?.jid) target = String(row.jid);
  } catch (e) {
    const st = await evoState(s).catch(() => "unknown");
    if (st !== "open") {
      await db.from("wa_messages").update({ status: "scheduled", send_at: new Date(Date.now() + rand(10, 20) * MIN).toISOString() }).eq("id", m.id);
      await db.from("wa_settings").update({ conn_state: st, last_error: `WhatsApp not connected (${st}); messages wait.` }).eq("user_id", s.user_id);
      if (s.conn_state === "open") await notify(s.user_id, "WhatsApp disconnected", "Follow-up messages are waiting. Open FollowFK → WhatsApp and connect again.", "wa-conn");
      return `waiting: not connected (${st})`;
    }
    return fail("failed", (e as Error).message);
  }
  const typing = Math.round(Math.min(9000, Math.max(2500, m.body.length * 55)) + rand(0, 2500));
  let res: Record<string, any>;
  try {
    res = await evo(s, "POST", `/message/sendText/${inst(s)}`, { number: target.includes("@") ? target.split("@")[0] : target, text: m.body, delay: typing, linkPreview: false }, 60_000);
  } catch (e) {
    return fail("failed", (e as Error).message);
  }
  const evoId = String(res?.key?.id || "");
  const jid = String(res?.key?.remoteJid || target);
  await db.from("wa_messages").update({ status: "sent", sent_at: new Date().toISOString(), evo_id: evoId, jid, error: "", updated_at: new Date().toISOString() }).eq("id", m.id);
  if (c) {
    const note = `[WA ${shortDate(new Date(), tz)}] Follow-up message sent on WhatsApp`;
    await db.from("clients").update(nextStepFields(c, tz, note)).eq("id", c.id);
  }
  return "sent";
}

async function sendDue(s: S, tz: string) {
  const { data: due } = await db.from("wa_messages").select("*")
    .eq("owner_id", s.user_id).eq("status", "scheduled").lte("send_at", new Date().toISOString()).order("send_at", { ascending: true }).limit(2);
  const out: string[] = [];
  for (const m of (due ?? []) as Msg[]) {
    const { data: claimed } = await db.from("wa_messages").update({ status: "sending", updated_at: new Date().toISOString() }).eq("id", m.id).eq("status", "scheduled").select("id");
    if (!claimed?.length) continue;
    out.push(await sendOne(s, m, tz));
    if (out.length === 1 && (due ?? []).length > 1) await new Promise((r) => setTimeout(r, rand(20_000, 45_000))); // never two at the same second
  }
  // stuck "sending" (function died mid-send) -> failed, never resent automatically (it may have gone out)
  await db.from("wa_messages").update({ status: "failed", error: "Sending was interrupted; check the chat before resending" })
    .eq("owner_id", s.user_id).eq("status", "sending").lt("updated_at", new Date(Date.now() - 10 * MIN).toISOString());
  return out;
}

// ---------------------------------------------------------------- the cycle for one account
async function cycle(s: S, deadline: number) {
  const ai = await settingsFor(s.user_id);
  if (!ai.admin) return { skipped: "not admin" };
  const r: Record<string, unknown> = {};
  await analyzeReplies(s, ai, deadline);
  await dropStaleDrafts(s);
  r.planned = await plan(s, ai, deadline);
  await assignTimes(s, ai.tz);
  r.sent = s.evo_url ? await sendDue(s, ai.tz) : [];
  await db.from("wa_settings").update({ last_run_at: new Date().toISOString() }).eq("user_id", s.user_id);
  return r;
}

async function cron() {
  const { data: cfg } = await db.from("app_config").select("service_enabled").eq("id", 1).maybeSingle();
  if (cfg && cfg.service_enabled === false) return { off: true };
  const t0 = Date.now();
  const { data: all } = await db.from("wa_settings").select("*").eq("enabled", true);
  const out: Record<string, unknown> = {};
  for (const s of (all ?? []) as S[]) {
    try { out[s.user_id.slice(0, 8)] = await cycle(s, t0 + BUDGET_MS - 25_000); }
    catch (e) { console.error(e); await setErr(s.user_id, (e as Error).message); }
  }
  return out;
}

// ---------------------------------------------------------------- webhook from Evolution
function textOf(msg: Record<string, any> | undefined): string {
  if (!msg) return "";
  if (typeof msg.conversation === "string") return msg.conversation;
  if (typeof msg.extendedTextMessage?.text === "string") return msg.extendedTextMessage.text;
  const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message || msg.documentWithCaptionMessage?.message;
  if (inner) return textOf(inner);
  if (msg.imageMessage) return `[Image] ${msg.imageMessage.caption || ""}`.trim();
  if (msg.videoMessage) return `[Video] ${msg.videoMessage.caption || ""}`.trim();
  if (msg.audioMessage) return "[Voice note]";
  if (msg.documentMessage) return `[Document] ${msg.documentMessage.fileName || ""} ${msg.documentMessage.caption || ""}`.trim();
  if (msg.stickerMessage) return "[Sticker]";
  if (msg.contactMessage) return "[Contact card]";
  if (msg.locationMessage) return "[Location]";
  if (msg.reactionMessage) return "";
  return "";
}

// ---------------------------------------------------------------- assistant: commands from the user's own chat
type Full = Client & Record<string, any>;

/** Does what was ordered; returns what changed (for undo) and the lines to answer with. */
async function carryOut(s: S, tz: string, slots: string[], clients: Full[], waiting: Msg[], ups: Array<Record<string, any>>, set: Record<string, any> | null, cmdId: number) {
  const uid = s.user_id;
  const byId = new Map(clients.map((c) => [c.id, c]));
  const changes: Array<Record<string, unknown>> = [], out: string[] = [];
  for (const [n, u] of ups.entries()) {
    let c = byId.get(Number(u.client_id));
    const isNew = !c && !u.client_id && !!String(u.create?.name || "").trim();
    if (!c && !isNew) { out.push("Ek client list mein nahi mila, us par kuch nahi kiya."); continue; }
    if (c && u.delete === true) {
      const r = await db.from("clients").delete().eq("id", c.id).eq("owner_id", uid).select("*").single();
      if (r.error) { out.push(`${c.client_name}: delete nahi hua (${r.error.message})`); continue; }
      changes.push({ type: "deleted", name: c.client_name, row: r.data });
      await db.from("wa_messages").update({ status: "cancelled", error: "Client was deleted", updated_at: new Date().toISOString() }).in("id", waiting.filter((m) => m.client_id === c!.id).map((m) => m.id)).in("status", ["draft", "scheduled"]);
      out.push(`🗑 *${c.client_name}* delete kar diya`);
      continue;
    }
    const p = planUpdate(u, c ?? {}, { tz, slots });
    const label = (x: Full) => `*${x.client_name}*${/^\d/.test(x.phone || "") ? ` (…${x.phone!.slice(-4)})` : ""}`;
    if (isNew) {
      const name = String(u.create.name).trim().slice(0, 120), phone = normalizePhone(u.create.phone);
      const dup = phone && clients.find((x) => x.phone === phone);
      if (dup) { out.push(`Yeh number pehle se ${dup.client_name} ka hai, naya client nahi banaya.`); continue; }
      const r = await db.from("clients").insert({ owner_id: uid, client_name: name, visa_country: String(u.create.country || "").slice(0, 80), phone: phone || `unlinked_wa_${cmdId}_${n}`, status: "Pending", ...p.fields }).select("*").single();
      if (r.error) { out.push(`${name}: save nahi hua (${r.error.message})`); continue; }
      c = r.data as Full;
      changes.push({ client_id: c.id, name, before: null, after: p.fields });
      p.lines.unshift(`Naya client${phone ? "" : ", number nahi hai"}`);
    } else {
      if (u.followup_done === true && !p.fields.followup_at && p.fields.status !== "Done") {
        const day = shortDate(new Date(), tz);
        const nx = nextStepFields(c!, tz, `[${day}] Follow-up done${u.note ? `: ${String(u.note).trim()}` : ""}`) as Record<string, any>;
        Object.assign(p.fields, nx);
        p.lines.push(nx.status === "Done" ? "Follow-up mukammal, agla koi step nahi" : `Follow-up mukammal, agla: ${nx.followup_date} ${nx.followup_time}`);
      }
      if (p.fields.phone && clients.some((x) => x.id !== c!.id && x.phone === p.fields.phone)) {
        p.problems.push(`Number ${p.fields.phone} pehle se kisi aur client ka hai, nahi badla`);
        p.lines = p.lines.filter((x: string) => !x.startsWith("Number:")); delete p.fields.phone;
      }
      if (Object.keys(p.fields).length) {
        const old = Object.fromEntries(Object.keys(p.fields).map((k) => [k, c![k] ?? null]));
        const r = await db.from("clients").update(p.fields).eq("id", c!.id).eq("owner_id", uid);
        if (r.error) { out.push(`${label(c!)}: save nahi hua (${r.error.message})`); continue; }
        Object.assign(c!, p.fields);
        changes.push({ client_id: c!.id, name: c!.client_name, before: old, after: p.fields });
      }
    }
    const cl = c!;
    let msg = waiting.find((m) => m.client_id === cl.id);
    // a message he dictated earlier moves along with the follow-up
    if (msg && (p.fields.followup_at || p.fields.phone)) await dropStaleDrafts(s);
    const text = String(u.message?.text || "").trim().slice(0, 2000);
    const phone = linkedPhone(cl.phone);
    if (text && !phone) p.problems.push("Is client ka number nahi hai, message nahi rakha");
    else if (text && u.message.send === "now") {
      const m = await db.from("wa_messages").insert({ owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "chat", status: "sending", body: text, by_user: true }).select("*").single();
      const r = m.error ? `failed: ${m.error.message}` : await sendOne(s, m.data as Msg, tz);
      if (r === "sent") { p.lines.push(`📤 Bhej diya: "${text}"`); changes.push({ type: "sent", name: cl.client_name }); }
      else {
        // never let it go out later by itself
        if (!m.error) await db.from("wa_messages").update({ status: "failed" }).eq("id", (m.data as Msg).id).eq("status", "scheduled");
        p.problems.push(`Message nahi gaya (${r})`);
      }
    } else if (text) {
      if (cl.status !== "Pending" || !cl.followup_at) p.problems.push(`Message nahi rakha: pehle follow-up ka din batayein. Message: "${text}"`);
      else {
        const go = u.message.send === "approve" || s.mode === "auto";
        const row = { owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "followup", for_followup_at: cl.followup_at, status: go ? "scheduled" : "draft", send_at: null, body: text, error: "", by_user: true, updated_at: new Date().toISOString() };
        const { data: ex } = await db.from("wa_messages").select("*").eq("client_id", cl.id).eq("kind", "followup").eq("for_followup_at", cl.followup_at).maybeSingle();
        if (ex && ["sent", "sending"].includes(ex.status)) p.problems.push("Is follow-up ka message ja chuka hai");
        else {
          const r = ex ? await db.from("wa_messages").update(row).eq("id", ex.id).in("status", ["draft", "scheduled", "failed", "skipped", "cancelled"]).select("id") : await db.from("wa_messages").insert(row).select("id");
          if (r.error || !r.data?.length) p.problems.push("Message save nahi hua");
          else {
            changes.push({ type: "message", name: cl.client_name, id: r.data[0].id, before: ex ? { body: ex.body, status: ex.status, error: ex.error, by_user: ex.by_user } : null });
            p.lines.push(`${go ? "Message approve hai, follow-up ke waqt jayega" : "Message draft mein rakh diya"}: "${text}"`);
            if (go && !s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
          }
        }
      }
    } else if (u.waiting_message === "approve" || u.waiting_message === "skip") {
      if (!msg) p.problems.push("Is client ka koi message intezar mein nahi");
      else {
        const r = await db.from("wa_messages").update({ status: u.waiting_message === "skip" ? "skipped" : "scheduled", error: "", send_at: null, updated_at: new Date().toISOString() }).eq("id", msg.id).in("status", ["draft", "scheduled"]).select("id");
        if (r.error || !r.data?.length) p.problems.push("Message ab tabdeel nahi ho sakta");
        else {
          changes.push({ type: "message", name: cl.client_name, id: msg.id, before: { body: msg.body, status: "draft", error: "" } });
          p.lines.push(u.waiting_message === "skip" ? "Message rok diya" : "Message approve, follow-up ke waqt jayega");
          if (u.waiting_message === "approve" && !s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
        }
      }
    }
    out.push([`${p.lines.length ? "✅ " : ""}${label(cl)}`, ...p.lines, ...p.problems.map((x: string) => `⚠️ ${x}`)].join("\n"));
  }
  const f = cleanSettings(set) as Record<string, unknown>;
  const add = String(set?.add_message || "").trim().slice(0, 1800);
  if (add) f.templates = [...cleanTemplates(s.templates), add].slice(0, 30);
  if (Object.keys(f).length) {
    const old = Object.fromEntries(Object.keys(f).map((k) => [k, (s as Record<string, unknown>)[k] ?? null]));
    const r = await db.from("wa_settings").update(f).eq("user_id", uid);
    if (r.error) out.push(`Settings save nahi hui (${r.error.message})`);
    else {
      changes.push({ type: "settings", before: old });
      const names: Record<string, string> = { enabled: "Agent", mode: "Mode", daily_cap: "Rozana limit", start_hour: "Shuru ka waqt", end_hour: "Khatam ka waqt" };
      out.push(["✅ *Settings*", ...Object.entries(f).map(([k, v]) => k === "templates" ? `My messages mein add: "${add}"` : `${names[k]}: ${v === true ? "ON" : v === false ? "OFF" : v}`)].join("\n"));
    }
  }
  return { changes, out };
}

async function undoLast(s: S) {
  const uid = s.user_id;
  const { data: last } = await db.from("wa_commands").select("*").eq("owner_id", uid).eq("status", "done").order("id", { ascending: false }).limit(1);
  const cmd = last?.[0];
  if (!cmd) return "Wapas lene ke liye koi tabdeeli nahi mili.";
  const out: string[] = [];
  for (const x of [...(cmd.changes as Array<Record<string, any>>)].reverse()) {
    if (x.type === "settings") {
      const r = await db.from("wa_settings").update(x.before).eq("user_id", uid);
      out.push(r.error ? "Settings wapas nahi ho saki" : "Settings pehle jaisi kar di");
    } else if (x.type === "sent") {
      out.push(`${x.name}: message ja chuka hai, wapas nahi ho sakta. WhatsApp mein "Delete for everyone" karein`);
    } else if (x.type === "deleted") {
      const r = await db.from("clients").insert(x.row);
      out.push(r.error ? `${x.name}: wapas nahi aa saka (${r.error.message})` : `${x.name}: wapas aa gaya`);
    } else if (x.type === "message") {
      const q = x.before
        ? await db.from("wa_messages").update({ ...x.before, send_at: null, updated_at: new Date().toISOString() }).eq("id", x.id).eq("owner_id", uid).in("status", ["draft", "scheduled", "skipped"]).select("id")
        : await db.from("wa_messages").delete().eq("id", x.id).eq("owner_id", uid).in("status", ["draft", "scheduled"]).select("id");
      out.push(q.data?.length ? `${x.name}: message pehle jaisa` : `${x.name}: message wapas nahi ho saka (shayad ja chuka hai)`);
    } else if (!x.before) out.push(`${x.name}: naya client hai, hatana ho to "delete" bolein`);
    else {
      const { data: cur } = await db.from("clients").select("*").eq("id", x.client_id).eq("owner_id", uid).maybeSingle();
      if (!canUndo(x as any, cur)) { out.push(`${x.name}: baad mein phir badla gaya, is liye nahi chhera`); continue; }
      const r = await db.from("clients").update(x.before).eq("id", x.client_id).eq("owner_id", uid);
      out.push(r.error ? `${x.name}: wapas nahi ho saka` : `${x.name}: pehle jaisa kar diya`);
    }
  }
  await dropStaleDrafts(s);
  await db.from("wa_commands").update({ status: "undone" }).eq("id", cmd.id);
  return out.join("\n");
}

async function command(s: S, d: Record<string, any>, own: string) {
  const uid = s.user_id;
  const evoId = String(d.key?.id || "");
  const raw = textOf(d.message).trim();
  const audio = d.message?.audioMessage || d.message?.ephemeralMessage?.message?.audioMessage;
  if (!evoId || !raw || raw.startsWith(MARK)) return;
  const ts = Number(d.messageTimestamp?.low ?? d.messageTimestamp) || 0;
  if (ts && Date.now() - ts * 1000 > 15 * MIN) return; // old message delivered late
  const { data: echo } = await db.from("wa_messages").select("id").eq("owner_id", uid).eq("direction", "out").eq("body", raw)
    .in("status", ["sending", "sent"]).gte("updated_at", new Date(Date.now() - 5 * MIN).toISOString()).limit(1);
  if (echo?.length) return; // the app's own test message
  const ai = await settingsFor(uid);
  if (!ai.admin) return;
  const ins = await db.from("wa_commands").insert({ owner_id: uid, evo_id: evoId, kind: audio ? "voice" : "text", body: audio ? "" : raw.slice(0, 4000) }).select("id").single();
  if (ins.error) return; // delivered twice
  const finish = async (status: string, reply: string, more: Record<string, unknown> = {}) => {
    await db.from("wa_commands").update({ status, reply: reply.slice(0, 3000), ...more }).eq("id", ins.data.id);
    await evo(s, "POST", `/message/sendText/${inst(s)}`, { number: own, text: `${MARK} ${reply}`, linkPreview: false }, 30_000);
  };
  try {
    if (!ai.key) return await finish("failed", "Gemini key nahi hai. FollowFK ki Settings mein daalein.");
    let sound: { mime: string; base64: string } | null = null;
    if (audio) {
      const m = await evo(s, "POST", `/chat/getBase64FromMediaMessage/${inst(s)}`, { message: d, convertToMp4: false }, 40_000);
      if (!m.base64) throw new Error("voice note could not be opened");
      if (String(m.base64).length > 18_000_000) return await finish("failed", "Voice note bohat lamba hai. Chhota bhejein.");
      sound = { mime: String(m.mimetype || audio.mimetype || "audio/ogg").split(";")[0], base64: String(m.base64) };
    }
    const since = (min: number) => new Date(Date.now() - min * MIN).toISOString();
    const [cl, lg, jb, ch, hs, sl] = await Promise.all([
      db.from("clients").select("*").eq("owner_id", uid).order("updated_at", { ascending: false }).limit(600),
      db.from("call_logs").select("client_phone,client_name,call_date,duration_sec").eq("owner_id", uid).order("call_date", { ascending: false }).limit(5),
      db.from("call_jobs").select("id").eq("owner_id", uid).is("call_log_id", null).gte("created_at", since(20)).limit(1),
      db.from("wa_messages").select("client_id,created_at").eq("owner_id", uid).eq("kind", "chat").not("client_id", "is", null).order("created_at", { ascending: false }).limit(20),
      db.from("wa_commands").select("body,reply").eq("owner_id", uid).neq("id", ins.data.id).gte("created_at", since(120)).order("created_at", { ascending: false }).limit(5),
      db.from("webinar_templates").select("slot").eq("owner_id", uid),
    ]);
    if (cl.error) throw cl.error;
    const clients = (cl.data ?? []) as Array<Client & Record<string, any>>;
    const byId = new Map(clients.map((c) => [c.id, c]));
    const slots = (sl.data ?? []).map((x) => String(x.slot));
    const fmt = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso))} (${Math.round((Date.now() - new Date(iso).getTime()) / MIN)} min ago)`;
    const seen = new Set<number>();
    const [dr, pv] = await Promise.all([
      db.from("wa_messages").select("*").eq("owner_id", uid).eq("kind", "followup").in("status", ["draft", "scheduled"]).order("for_followup_at", { ascending: true }).limit(100),
      db.from("wa_commands").select("id,status,reply,pending,created_at").eq("owner_id", uid).lt("id", ins.data.id).order("id", { ascending: false }).limit(1),
    ]);
    const waiting = (dr.data ?? []) as Msg[];
    const before = pv.data?.[0];
    const asked = before?.status === "asked" && before.pending && Date.now() - new Date(before.created_at).getTime() < 30 * MIN ? before : null;
    const ask = async (details: string) => await askGeminiJson(assistantPrompt({
      now: new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, dateStyle: "full", timeStyle: "short" }).format(new Date()),
      calendar: calendar(ai.tz), clients, slots, text: raw, voice: !!sound, processing: !!jb.data?.length,
      calls: (lg.data ?? []).map((k) => ({ when: fmt(new Date(new Date(k.call_date).getTime() + (k.duration_sec || 0) * 1000).toISOString()), client_id: clients.find((c) => c.phone === k.client_phone)?.id, name: k.client_name })),
      chats: (ch.data ?? []).filter((m) => { const x = !seen.has(m.client_id); seen.add(m.client_id); return x; }).slice(0, 5).map((m) => ({ when: fmt(m.created_at), client_id: m.client_id, name: byId.get(m.client_id)?.client_name ?? "?" })),
      history: [...(hs.data ?? [])].reverse(), drafts: waiting,
      settings: `${s.enabled ? "ON" : "OFF"}, mode ${s.mode}, max ${s.daily_cap} a day, ${s.start_hour}:00-${s.end_hour}:00, ${cleanTemplates(s.templates).length} own messages`,
      pending: asked ? String(asked.reply) : "", details,
    }), { key: ai.key, model: ai.model, temperature: 0.1, audio: sound, timeoutMs: 40_000 }) as Record<string, any>;
    let j = await ask("");
    if (j.intent === "lookup") {
      const parts: string[] = [];
      for (const id of (Array.isArray(j.lookup) ? j.lookup : []).slice(0, 5)) {
        const c = byId.get(Number(id));
        if (!c) continue;
        const [k, m] = await Promise.all([
          db.from("call_logs").select("call_date,crm_notes").eq("owner_id", uid).eq("client_phone", c.phone).order("call_date", { ascending: false }).limit(2),
          db.from("wa_messages").select("direction,body,created_at").eq("client_id", c.id).in("status", ["sent", "received"]).order("created_at", { ascending: false }).limit(12),
        ]);
        parts.push(`CLIENT ${c.id} ${c.client_name}, number ${/^\d/.test(c.phone || "") ? c.phone : "none"}, lead ${c.lead_quality || "?"}\nNotes: ${String(c.discussion_notes || "").slice(0, 2500)}\nCalls:\n${(k.data ?? []).map((x) => `[${x.call_date.slice(0, 10)}] ${String(x.crm_notes || "").slice(0, 1800)}`).join("\n") || "(none)"}\nWhatsApp (newest first):\n${(m.data ?? []).map((x) => `${x.direction === "in" ? "CLIENT" : "US"} ${x.created_at.slice(0, 10)}: ${String(x.body).slice(0, 300)}`).join("\n") || "(none)"}`);
      }
      j = await ask(parts.join("\n\n") || "(no such client)");
    }
    const heard = { body: String(sound ? j.heard || "" : raw).slice(0, 4000) };

    if (j.intent === "undo") return await finish("answered", await undoLast(s), heard);
    if (j.intent === "cancel") {
      if (asked) await db.from("wa_commands").update({ status: "answered", pending: null }).eq("id", asked.id);
      return await finish("answered", "Theek hai, kuch nahi kiya.", heard);
    }
    let ups = (Array.isArray(j.updates) ? j.updates : []).slice(0, 40) as Array<Record<string, any>>;
    let set = j.settings as Record<string, any> | null;
    if (j.intent === "confirm") {
      // the stored order is carried out, not a new reading of it; it can be used once
      const { data: mine } = asked ? await db.from("wa_commands").update({ status: "answered", pending: null }).eq("id", asked.id).eq("status", "asked").select("id") : { data: null };
      if (!mine?.length) return await finish("asked", "Kis cheez ke liye haan? Dobara batayein.", heard);
      ups = asked!.pending.updates; set = asked!.pending.settings;
    } else {
      if (j.intent === "question" && j.answer) return await finish("answered", String(j.answer), heard);
      const hasSet = set && typeof set === "object" && (Object.keys(cleanSettings(set)).length || set.add_message);
      if (j.intent !== "update" || (!ups.length && !hasSet)) return await finish("asked", String(j.ask || j.answer || "Samajh nahi aaya. Client ka naam aur kaam dobara batayein."), heard);
      const q = confirmText(ups, set, byId);
      if (q) return await finish("asked", `${q}\n\nKar dun? *haan* ya *nahi* likhein.`, { ...heard, pending: { updates: ups, settings: set } });
    }
    const { changes, out } = await carryOut(s, ai.tz, slots, clients, waiting, ups, set, ins.data.id);
    await finish(changes.length ? "done" : "answered", `${out.join("\n\n") || "Kuch badalne ko nahi tha."}${changes.some((x) => x.type !== "sent") ? "\n\nGhalat ho to *undo* likhein." : ""}`, { ...heard, changes });
  } catch (e) {
    console.error("assistant", e);
    await finish("failed", `Yeh kaam mukammal nahi hua: ${(e as Error).message}`.slice(0, 300)).catch(() => null);
  }
}

async function hook(token: string, body: Record<string, any>) {
  if (!/^[a-f0-9]{20,}$/.test(token)) return new Response("no", { status: 404 });
  const { data: s } = await db.from("wa_settings").select("*").eq("webhook_token", token).maybeSingle();
  if (!s) return new Response("no", { status: 404 });
  const ev = String(body.event || "").toLowerCase().replace(/[._]/g, "");
  if (ev === "connectionupdate") {
    const st = String(body.data?.state || "");
    if (st) {
      await db.from("wa_settings").update({ conn_state: st }).eq("user_id", s.user_id);
      if (st === "close" && s.conn_state === "open" && s.enabled) await notify(s.user_id, "WhatsApp disconnected", "Open FollowFK → WhatsApp and connect again.", "wa-conn");
    }
    return new Response("ok");
  }
  if (ev !== "messagesupsert") return new Response("ok");
  const items = Array.isArray(body.data) ? body.data : [body.data];
  for (const d of items) {
    const key = d?.key || {};
    if (isSelfChat(d, String(body.sender || ""))) {
      // @ts-ignore EdgeRuntime is provided by Supabase
      EdgeRuntime.waitUntil(command(s as S, d, digitsOfJid(body.sender)).catch((e) => console.error("assistant", e)));
      continue;
    }
    const jid = String(key.remoteJid || "");
    if (!jid || jid.includes("@g.us") || jid.includes("status@") || jid.includes("@newsletter") || jid.includes("@broadcast")) continue;
    const alt = String(key.remoteJidAlt || key.senderPn || d.senderPn || "");
    const pnJid = jid.includes("@s.whatsapp.net") ? jid : alt.includes("@s.whatsapp.net") ? alt : "";
    const phone = pnJid ? normalizePhone(digitsOfJid(pnJid)) : "";
    const text = textOf(d.message).trim();
    if (!text) continue;
    // find the CRM client; chats with anyone who is not a client are ignored and never stored
    let clientId: number | null = null;
    if (phone) {
      const { data: c } = await db.from("clients").select("id").eq("owner_id", s.user_id).eq("phone", phone).limit(1);
      clientId = c?.[0]?.id ?? null;
    }
    if (!clientId) {
      const { data: prev } = await db.from("wa_messages").select("client_id").eq("owner_id", s.user_id).eq("jid", jid).not("client_id", "is", null).limit(1);
      clientId = prev?.[0]?.client_id ?? null;
    }
    if (!clientId) continue;
    const fromMe = !!key.fromMe;
    const evoId = String(key.id || "");
    if (evoId) {
      const { data: ex } = await db.from("wa_messages").select("id").eq("owner_id", s.user_id).eq("evo_id", evoId).limit(1);
      if (ex?.length) continue; // our own sent message coming back
    }
    if (fromMe) {
      // the echo of a message this function is sending right now can arrive before its id is saved
      const { data: mine } = await db.from("wa_messages").select("id").eq("client_id", clientId).eq("direction", "out")
        .in("status", ["sending", "sent"]).eq("body", text.slice(0, 4000)).gte("updated_at", new Date(Date.now() - 5 * MIN).toISOString()).limit(1);
      if (mine?.length) continue;
    }
    const ts = Number(d.messageTimestamp?.low ?? d.messageTimestamp) || 0;
    const when = new Date(ts ? Math.min(ts * 1000, Date.now()) : Date.now()).toISOString(); // a wrong phone clock never lands in the future
    await db.from("wa_messages").insert({
      owner_id: s.user_id, client_id: clientId, phone, jid, direction: fromMe ? "out" : "in", kind: "chat",
      status: fromMe ? "sent" : "received", body: text.slice(0, 4000), evo_id: evoId, analyzed: fromMe,
      sent_at: when, created_at: when,
    });
    // a client's reply (or the consultant writing by hand) cancels anything queued for this client
    await db.from("wa_messages").update({ status: "cancelled", error: fromMe ? "You wrote to the client yourself" : "Client replied on WhatsApp", updated_at: new Date().toISOString() })
      .eq("client_id", clientId).eq("kind", "followup").in("status", ["draft", "scheduled"]);
  }
  return new Response("ok");
}

// ---------------------------------------------------------------- actions from the app
async function appAction(req: Request, body: Record<string, any>) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(token);
  if (!u?.user) return Response.json({ error: "Please log in again." }, { status: 401 });
  const ai = await settingsFor(u.user.id);
  if (!ai.admin) return Response.json({ error: "Only the admin account can use WhatsApp automation for now." }, { status: 403 });
  let { data: s } = await db.from("wa_settings").select("*").eq("user_id", u.user.id).maybeSingle();
  if (!s) s = (await db.from("wa_settings").insert({ user_id: u.user.id }).select("*").single()).data;
  const S0 = s as S;
  const a = String(body.action || "");
  try {
    if (a === "state") {
      const st = S0.evo_url ? await evoState(S0).catch((e) => `error: ${(e as Error).message}`) : "not set up";
      await db.from("wa_settings").update({ conn_state: st.slice(0, 60) }).eq("user_id", S0.user_id);
      return Response.json({ state: st, webhook: webhookUrl(S0) });
    }
    if (a === "connect") {
      let st = await evoState(S0);
      if (st === "missing") {
        await evo(S0, "POST", "/instance/create", {
          instanceName: S0.instance || "followfk", integration: "WHATSAPP-BAILEYS", qrcode: true,
          rejectCall: false, groupsIgnore: true, alwaysOnline: false, readMessages: false, syncFullHistory: false,
        });
        st = "connecting";
      }
      await evo(S0, "POST", `/webhook/set/${inst(S0)}`, { webhook: { enabled: true, url: webhookUrl(S0), byEvents: false, base64: false, events: ["MESSAGES_UPSERT", "CONNECTION_UPDATE"] } });
      if (st === "open") return Response.json({ state: "open" });
      const num = normalizePhone(String(body.number || ""));
      const q = await evo(S0, "GET", `/instance/connect/${inst(S0)}${num ? `?number=${num}` : ""}`);
      return Response.json({ state: st, qr: q.base64 || "", pairingCode: q.pairingCode || "", code: q.code || "" });
    }
    if (a === "logout") {
      await evo(S0, "DELETE", `/instance/logout/${inst(S0)}`).catch(() => null);
      await db.from("wa_settings").update({ conn_state: "close" }).eq("user_id", S0.user_id);
      return Response.json({ state: "close" });
    }
    if (a === "test") {
      const phone = normalizePhone(String(body.number || ""));
      if (!phone) return Response.json({ error: "Enter a valid number." }, { status: 400 });
      const ins = await db.from("wa_messages").insert({
        owner_id: S0.user_id, phone, direction: "out", kind: "test", status: "sending",
        body: String(body.text || "Test message from FollowFK.").slice(0, 1000),
      }).select("*").single();
      if (ins.error) throw ins.error;
      const r = await sendOne(S0, ins.data as Msg, ai.tz);
      return Response.json({ result: r });
    }
    if (a === "preview") {
      // write a sample message for one client without saving or sending anything
      const { data: c } = await db.from("clients").select("*").eq("id", Number(body.client_id)).eq("owner_id", S0.user_id).maybeSingle();
      if (!c) return Response.json({ error: "Client not found" }, { status: 404 });
      const { data: hist } = await db.from("wa_messages").select("*").eq("client_id", c.id).in("status", ["sent", "received"]).order("created_at", { ascending: true }).limit(30);
      if (cleanTemplates(S0.templates).length) return Response.json({ message: pickTemplate(S0.templates!, c, ((hist ?? []) as Msg[]).filter((m) => m.direction === "out").map((m) => m.body)), skip: false });
      const { data: calls } = await db.from("call_logs").select("call_date,crm_notes").eq("owner_id", S0.user_id).eq("client_phone", c.phone).order("call_date", { ascending: false }).limit(2);
      return Response.json(await writeMessage(ai, S0, c as Client, (hist ?? []) as Msg[], (calls ?? []) as Array<{ call_date: string; crm_notes: string }>, await recentOthers(S0.user_id)));
    }
    if (a === "redraft") {
      // the user's own messages changed: write the waiting drafts again (approved and sent ones stay as they are)
      const del = await db.from("wa_messages").delete().eq("owner_id", S0.user_id).eq("kind", "followup").eq("status", "draft").eq("by_user", false).select("id");
      if (del.error) throw del.error;
      const planned = S0.enabled ? await plan(S0, ai, Date.now() + 60_000) : 0;
      return Response.json({ removed: del.data?.length ?? 0, planned });
    }
    if (a === "run") {
      if (!S0.enabled) return Response.json({ error: "Turn the WhatsApp agent on first." }, { status: 400 });
      return Response.json(await cycle(S0, Date.now() + 80_000));
    }
    return Response.json({ error: "Unknown action" }, { status: 400 });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const hookToken = url.searchParams.get("hook");
  const body = await req.json().catch(() => ({}));
  if (hookToken) {
    try { return await hook(hookToken, body); }
    catch (e) { console.error("hook", e); return new Response("ok"); } // never make Evolution retry forever
  }
  if (req.headers.get("x-cron-secret")) {
    if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) return new Response("forbidden", { status: 403 });
    // @ts-ignore EdgeRuntime is provided by Supabase
    EdgeRuntime.waitUntil(cron().then((r) => console.log("wa-agent", JSON.stringify(r))).catch((e) => console.error(e)));
    return Response.json({ started: true });
  }
  const res = await appAction(req, body);
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
});
