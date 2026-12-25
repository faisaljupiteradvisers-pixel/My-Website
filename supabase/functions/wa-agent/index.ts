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
import { askGeminiJson, transcribeGroq, realModel, normalizePhone, zonedToDate } from "./ai-core.js";
import { cleanTemplates, nameWarning, pickTemplate } from "./templates.js";
import { onlyDay, rightDay, onlyOrdered, lateWarning, nameList, misread, dayWord, numbersBefore, asksReady, readyText, namedIn, askMiddle, pastedInitial, bareNumbers, checkNew, frameAll, frameMessage, initialTitle, readInitials, chatHistory, gapMin, notesText, notesToSelf, NOTES_MAX, sameName, repeatDays, thinkAgain, twinNote, splitOrder, cleanInitial, prepareNew, addToConfirmed, assistantPrompt, bareNumber, canUndo, fillNumber, cleanExtra, todayCounts, wrongClient, yesNo, needsWeb, followupDays, quickDay, dayPlan, fullNumbers, sameMemory, uniqueMemory, messageTime, askTime, withoutNames, cleanSettings, confirmText, hasExtra, isSelfChat, MARK, MAX_NOW, nextRun, planUpdate, searchWords, snippet } from "./assistant.js";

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
  style_notes: string; signoff: string; msg_start?: string; msg_end?: string; conn_state: string; last_error: string;
  rules?: string[]; // "remember this" about messages to clients (wa_memory, kind message)
  initial_messages?: Array<{ country: string; text: string }>; // first message to a new lead, per country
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
  sent_at: string | null; created_at: string; analyzed: boolean; by_user?: boolean;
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
  const [{ data }, { data: prof }] = await Promise.all([
    db.from("user_settings").select("gemini_api_key,groq_api_key,gemini_model,consultant_name,company_name,timezone").eq("user_id", uid).maybeSingle(),
    db.from("profiles").select("role,full_name,business_name").eq("id", uid).maybeSingle(),
  ]);
  return {
    key: data?.gemini_api_key || "", groq: data?.groq_api_key || "", model: data?.gemini_model || undefined, tz: data?.timezone || "Asia/Karachi",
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

const frameOf = (s: S) => ({ start: s.msg_start || "", end: s.msg_end || "" });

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

${s.style_notes ? `THE CONSULTANT'S OWN STYLE / SAMPLE MESSAGES (copy the tone, not the exact words):\n${s.style_notes.slice(0, 1500)}\n` : ""}${s.rules?.length ? `\nTHE CONSULTANT'S STANDING ORDERS FOR MESSAGES (they win over the rules below; never mention them to the client):\n${s.rules.map((r) => `- ${r}`).join("\n")}\n` : ""}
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
${s.msg_start || s.msg_end ? "- Write ONLY the middle part: no greeting, no name line, no \"hope you are well\", no closing words, no signature. The system puts the consultant's fixed first and last lines around it." : s.signoff ? `- End with this sign-off on its own line: ${s.signoff}` : "- No formal signature."}
- If the record shows the client is not interested, asked not to be contacted, the case is closed, or there is nothing sensible to follow up, set "skip": true.

Answer JSON only: {"message": "...", "skip": false, "reason": "short reason if skip"}`;
  const j = await askGeminiJson(prompt, { key: ai.key, model: ai.model, temperature: 0.9 });
  return { message: frameMessage(j.message, frameOf(s)), skip: !!j.skip, reason: String(j.reason || "") };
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

async function plan(s: S, ai:Awaited<ReturnType<typeof settingsFor>>, deadline: number, ordered = false) {
  if (s.mode === "manual" && !ordered) return 0; // the user orders every message himself
  const own = cleanTemplates(s.templates);
  if (!s.enabled_at || (!ai.key && !own.length)) return 0;
  const now = Date.now();
  const from = new Date(Math.max(new Date(s.enabled_at).getTime(), now - MAX_LATE_MS)).toISOString();
  // draft mode writes today's and tomorrow's messages ahead, so there is time to check them; auto mode waits until due
  const until = s.mode !== "auto" ? atLocal(addDays(local(new Date(now), ai.tz).date, 1), 24, 0, ai.tz) : new Date(now);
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
  const { data: open } = await db.from("wa_messages").select("id,send_at,for_followup_at,by_user")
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
    // a time the user ordered himself is kept to the minute
    if (m.by_user && m.for_followup_at && new Date(m.for_followup_at).getTime() > Date.now()) {
      await db.from("wa_messages").update({ send_at: m.for_followup_at, updated_at: new Date().toISOString() }).eq("id", m.id).eq("status", "scheduled");
      continue;
    }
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
  if (m.kind === "chat" && m.client_id) {
    const { data: now } = await db.from("clients").select("phone").eq("id", m.client_id).maybeSingle();
    if (!now || linkedPhone(now.phone) !== phone) return fail("cancelled", "The client was deleted or the number was changed in the CRM");
  }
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

async function tellOwner(s: S, text: string) {
  const box = await evo(s, "GET", `/instance/fetchInstances?instanceName=${inst(s)}`, undefined, 15_000) as any;
  const own = digitsOfJid(String((Array.isArray(box) ? box[0] : box)?.ownerJid || ""));
  if (own) await evo(s, "POST", `/message/sendText/${inst(s)}`, { number: own, text: `${MARK} ${text}`, linkPreview: false }, 30_000);
}

async function sendDue(s: S, tz: string) {
  const { data: due } = await db.from("wa_messages").select("*")
    .eq("owner_id", s.user_id).eq("status", "scheduled").lte("send_at", new Date().toISOString()).order("send_at", { ascending: true }).limit(2);
  const out: string[] = [];
  for (const m of (due ?? []) as Msg[]) {
    const { data: claimed } = await db.from("wa_messages").update({ status: "sending", updated_at: new Date().toISOString() }).eq("id", m.id).eq("status", "scheduled").select("id");
    if (!claimed?.length) continue;
    const r = await sendOne(s, m, tz);
    out.push(r);
    // an ordered message: he hears in his own chat what became of it
    if (m.by_user && !r.startsWith("waiting") && (m.for_followup_at || r !== "sent")) {
      const { data: k } = m.client_id ? await db.from("clients").select("client_name").eq("id", m.client_id).maybeSingle() : { data: null };
      await tellOwner(s, r === "sent" ? `📤 *${k?.client_name ?? "Client"}* ko message chala gaya:\n"${m.body}"` : `⚠️ *${k?.client_name ?? "Client"}* ko message NAHI gaya (${r.replace(/^\w+: /, "")}):\n"${m.body}"`).catch((e) => console.error("tell", e));
    }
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
  s.rules = await messageRules(s.user_id);
  if (s.conn_state !== "open" && s.evo_url) { // a missed "open" event must not leave the old state on the page
    const st = await evoState(s).catch(() => "");
    if (st && st !== s.conn_state) { await db.from("wa_settings").update({ conn_state: st.slice(0, 60) }).eq("user_id", s.user_id); s.conn_state = st; }
  }
  if (s.last_error) await setErr(s.user_id, ""); // an old problem must not stay on the page: it is written again if it is still there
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
  // reminders and scheduled jobs first; after a job (it can take a minute) the rest waits for the next run
  try { if (await runTasks(t0 + 75_000)) return { job: true }; } catch (e) { console.error("tasks", e); }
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
  const gap = gapMin(ups);
  let turn = 0; // place in the line when he named the minutes between messages
  const queue = ups.filter((u) => u.delete !== true && u.message?.send === "now" && String(u.message?.text || "").trim()).length > MAX_NOW;
  for (const [n, u] of ups.entries()) {
    let c = byId.get(Number(u.client_id));
    const isNew = !c && !u.client_id && !!String(u.create?.name || "").trim();
    if (!c && !isNew) { out.push("Ek client list mein nahi mila, us par kuch nahi kiya."); continue; }
    if (c && u.delete === true) {
      // the call notes go with the client (database rule): they are kept in the change, so undo brings everything back
      const [lg, ms] = await Promise.all([
        db.from("call_logs").select("*").eq("owner_id", uid).eq("client_phone", c.phone).limit(500),
        db.from("wa_messages").select("id").eq("owner_id", uid).eq("client_id", c.id).order("id", { ascending: false }).limit(1000),
      ]);
      if (lg.error || ms.error) { out.push(`${c.client_name}: delete nahi kiya, us ka record parha nahi ja saka`); continue; }
      const r = await db.from("clients").delete().eq("id", c.id).eq("owner_id", uid).select("*").single();
      if (r.error) { out.push(`${c.client_name}: delete nahi hua (${r.error.message})`); continue; }
      changes.push({ type: "deleted", name: c.client_name, row: r.data, logs: lg.data, messages: (ms.data ?? []).map((m) => m.id) });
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
      u.client_id = c.id; clients.push(c); // the message that waits for his yes needs the new client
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
    const mineAll = waiting.filter((m) => m.client_id === cl.id);
    const msg = mineAll.find((m) => m.id === Number(u.waiting_id)) ?? (mineAll.length === 1 ? mineAll[0] : undefined);
    // a message he dictated earlier moves along with the follow-up
    if (mineAll.length && (p.fields.followup_at || p.fields.phone)) await dropStaleDrafts(s);
    if (u.save_contact === true) {
      const num = linkedPhone(cl.phone);
      if (!num) p.problems.push("Phone mein save nahi ho sakta: number nahi hai");
      else {
        const name = String(cl.client_name || num).slice(0, 120);
        const r = await db.from("phone_contacts").insert({ owner_id: uid, client_id: cl.id, name, phone: num }).select("id").single();
        if (r.error) p.problems.push(`Phone mein save nahi hua (${r.error.message})`);
        else {
          changes.push({ type: "row_added", table: "phone_contacts", id: r.data.id, name });
          const { data: ph } = await db.from("devices").select("setup,last_seen_at").eq("user_id", uid).eq("platform", "android").order("last_seen_at", { ascending: false }).limit(1);
          if ((ph?.[0]?.setup as Record<string, unknown> | undefined)?.contacts === true) {
            const off = Math.round((Date.now() - new Date(ph![0].last_seen_at).getTime()) / 3600_000);
            if (off >= 1) p.problems.push(`"${name}" phone mein abhi save nahi hua: FollowFK app ${off} ghante se band hai. Phone par app kholein, phir khud save ho jayega`);
            else p.lines.push(`👤 Phone app isay thori der mein "${name}" ke naam se save karegi`);
          } else p.problems.push(`Phone mein abhi save nahi hoga: FollowFK app 2.5.1 install kar ke Setup mein "Save clients as contacts" Allow karein. Phir "${name}" khud save ho jayega`);
        }
      }
    }
    const text = String(u.message?.text || "").trim().slice(0, NOTES_MAX);
    const phone = linkedPhone(cl.phone);
    // the same message again every few days until the client replies; one per client, the newer order counts
    const again = async (first: Date) => {
      const every = repeatDays(u);
      if (!every || !text || !phone) return;
      const { data: have } = await db.from("wa_tasks").select("*").eq("owner_id", uid).eq("client_id", cl.id).eq("kind", "message").eq("status", "active");
      const at = new Date(first.getTime() + every * 86400_000).toISOString();
      const r = await db.from("wa_tasks").insert({ owner_id: uid, client_id: cl.id, kind: "message", body: `${cl.client_name}: ${text}`.slice(0, 1000), due_at: at, run_at: at, payload: { text, every_days: every, sent: 0 } }).select("id").single();
      if (r.error) { p.problems.push(`Har ${every} din wala message set nahi hua (${r.error.message})`); return; }
      changes.push({ type: "row_added", table: "wa_tasks", id: r.data.id, name: `${cl.client_name}: har ${every} din baad message` });
      for (const x of have ?? []) {
        const d = await db.from("wa_tasks").update({ status: "cancelled" }).eq("id", x.id).eq("status", "active").select("id");
        if (d.data?.length) changes.push({ type: "row_removed", table: "wa_tasks", name: x.body, row: x });
      }
      p.lines.push(`🔁 Phir har ${every} din baad yehi message, jab tak client reply na kare. Agla: ${new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(at))}`);
      if (!s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
    };
    // the same words to the same client twice in a day is a mistake (an order that was read again), never a wish
    if (text && phone && ["now", "at"].includes(String(u.message?.send))) {
      const { data: same } = await db.from("wa_messages").select("id,status").eq("owner_id", uid).eq("client_id", cl.id).eq("direction", "out").eq("body", text)
        .in("status", u.message.send === "now" ? ["sent", "sending", "scheduled"] : ["scheduled"]).gte("created_at", new Date(Date.now() - 24 * 3600_000).toISOString()).neq("id", Number(u.message.replace) || 0).limit(1);
      if (same?.length) {
        p.problems.push(same[0].status === "scheduled" ? "Yehi message pehle se line mein hai, dobara nahi rakha" : "Yehi message aaj ja chuka hai, dobara nahi bheja");
        await again(u.message.send === "at" && !(messageTime(u, cl, { tz }) as { problem?: string }).problem ? (messageTime(u, cl, { tz }) as { at: Date }).at : new Date());
        out.push([`${p.lines.length ? "✅ " : ""}${label(cl)}`, ...p.lines, ...p.problems.map((x: string) => `⚠️ ${x}`)].join("\n"));
        continue;
      }
    }
    const plan1 = text ? messageTime(u, cl, { tz }) as { how?: string; at?: Date | null; label?: string; problem?: string } : {};
    // only the one message he meant is replaced; another message for the same client stays
    const old = text && phone && !plan1.problem ? waiting.find((m) => m.id === Number(u.message.replace) && m.client_id === cl.id && m.by_user && m.kind === "chat") : null;
    if (old) {
      const r = await db.from("wa_messages").update({ status: "skipped", error: "Replaced by a new message", updated_at: new Date().toISOString() }).eq("id", old.id).in("status", ["draft", "scheduled"]).select("id");
      if (r.data?.length) { changes.push({ type: "message", name: cl.client_name, id: old.id, before: { body: old.body, status: old.status, error: "" } }); p.lines.push("Purana message hata diya"); }
      else p.problems.push("Purana message badal nahi saka, shayad ja chuka hai");
    }
    if (text && !phone) p.problems.push("Is client ka number nahi hai, message nahi rakha");
    else if (text && plan1.problem) p.problems.push(`Message nahi rakha: ${plan1.problem}`);
    else if (text && u.message.send === "now" && queue) {
      const at = gap ? new Date(Date.now() + turn++ * gap * MIN) : null;
      const m = await db.from("wa_messages").insert({ owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "chat", status: "scheduled", body: text, by_user: true, ...(at ? { send_at: at.toISOString() } : {}) }).select("id").single();
      if (m.error) p.problems.push(`Message nahi rakha (${m.error.message})`);
      else {
        changes.push({ type: "message", name: cl.client_name, id: m.data.id, before: null });
        p.lines.push(at ? `Message line mein hai, taqreeban ${new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(at.getTime() + 2 * MIN))} par jayega` : `Message line mein hai, ek ek kar ke ${s.min_gap_min}-${s.max_gap_min} minute ke waqfe se jayega`);
        if (!s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
        await again(new Date());
      }
    } else if (text && u.message.send === "now") {
      const m = await db.from("wa_messages").insert({ owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "chat", status: "sending", body: text, by_user: true }).select("*").single();
      const r = m.error ? `failed: ${m.error.message}` : await sendOne(s, m.data as Msg, tz);
      if (r === "sent") { p.lines.push(`📤 Bhej diya: "${text}"`); changes.push({ type: "sent", name: cl.client_name }); await again(new Date()); }
      else {
        // never let it go out later by itself
        if (!m.error) await db.from("wa_messages").update({ status: "failed" }).eq("id", (m.data as Msg).id).eq("status", "scheduled");
        p.problems.push(`Message nahi gaya (${r})`);
      }
    } else if (text && plan1.how === "at") {
      const at = plan1.at!.toISOString();
      const m = await db.from("wa_messages").insert({ owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "chat", status: "scheduled", for_followup_at: at, send_at: at, body: text, by_user: true }).select("id").single();
      if (m.error) p.problems.push(`Message nahi rakha (${m.error.message})`);
      else {
        changes.push({ type: "message", name: cl.client_name, id: m.data.id, before: null });
        p.lines.push(`🕒 Message set hai, ${plan1.label} par jayega: "${text}"`);
        await again(plan1.at!);
        if (!s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
      }
    } else if (text) {
      if (cl.status !== "Pending" || !cl.followup_at) p.problems.push(`Message nahi rakha: pehle follow-up ka din batayein. Message: "${text}"`);
      else {
        const go = true; // he has seen the text and the time and said yes
        const row = { owner_id: uid, client_id: cl.id, phone, direction: "out", kind: "followup", for_followup_at: cl.followup_at, status: go ? "scheduled" : "draft", send_at: null, body: text, error: "", by_user: true, updated_at: new Date().toISOString() };
        const { data: ex } = await db.from("wa_messages").select("*").eq("client_id", cl.id).eq("kind", "followup").eq("for_followup_at", cl.followup_at).maybeSingle();
        if (ex && ["sent", "sending"].includes(ex.status)) p.problems.push("Is follow-up ka message ja chuka hai");
        else {
          const r = ex ? await db.from("wa_messages").update(row).eq("id", ex.id).in("status", ["draft", "scheduled", "failed", "skipped", "cancelled"]).select("id") : await db.from("wa_messages").insert(row).select("id");
          if (r.error || !r.data?.length) p.problems.push("Message save nahi hua");
          else {
            changes.push({ type: "message", name: cl.client_name, id: r.data[0].id, before: ex ? { body: ex.body, status: ex.status, error: ex.error, by_user: ex.by_user } : null });
            p.lines.push(`${go ? "Message approve hai, follow-up ke waqt jayega" : "Message draft mein rakh diya"}: "${text}"`);
            await again(new Date(cl.followup_at));
            if (go && !s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
          }
        }
      }
    } else if (u.waiting_message === "approve" || u.waiting_message === "skip") {
      if (!msg) p.problems.push(mineAll.length ? `Is client ke ${mineAll.length} messages intezar mein hain, batayein kaun sa` : "Is client ka koi message intezar mein nahi");
      else {
        const r = await db.from("wa_messages").update({ status: u.waiting_message === "skip" ? "skipped" : "scheduled", error: "", send_at: null, updated_at: new Date().toISOString() }).eq("id", msg.id).in("status", ["draft", "scheduled"]).select("id");
        if (r.error || !r.data?.length) p.problems.push("Message ab tabdeel nahi ho sakta");
        else {
          changes.push({ type: "message", name: cl.client_name, id: msg.id, before: { body: msg.body, status: msg.status, error: "" } });
          p.lines.push(u.waiting_message === "skip" ? "Message rok diya" : "Message approve, follow-up ke waqt jayega");
          if (u.waiting_message === "approve" && !s.enabled) p.problems.push("Agent OFF hai, ON karenge to message jayega");
        }
      }
    }
    out.push([`${p.lines.length ? "✅ " : ""}${label(cl)}`, ...p.lines, ...p.problems.map((x: string) => `⚠️ ${x}`)].join("\n"));
  }
  const f = cleanSettings(set) as Record<string, unknown>;
  const add = String(set?.add_message || "").trim().slice(0, 1800);
  const mine = cleanTemplates(s.templates), drop = Number(set?.remove_message) || 0;
  if (add || mine[drop - 1]) f.templates = [...mine.filter((_: string, i: number) => i !== drop - 1), ...(add ? [add] : [])].slice(0, 30);
  if (Object.keys(f).length) {
    const old = Object.fromEntries(Object.keys(f).map((k) => [k, (s as Record<string, unknown>)[k] ?? null]));
    const r = await db.from("wa_settings").update(f).eq("user_id", uid);
    if (r.error) out.push(`Settings save nahi hui (${r.error.message})`);
    else {
      changes.push({ type: "settings", before: old });
      const names: Record<string, string> = { enabled: "Agent", mode: "Mode", daily_cap: "Rozana limit", start_hour: "Shuru ka waqt", end_hour: "Khatam ka waqt", min_gap_min: "Kam se kam waqfa (min)", max_gap_min: "Zyada se zyada waqfa (min)", work_days: "Kaam ke din (0 = Sunday)", agent_enabled: "Replies parhna", style_notes: "Message ka andaz", signoff: "Sign-off", msg_start: "Message ki upar wali lines", msg_end: "Message ki neeche wali lines" };
      out.push(["✅ *Settings*", ...Object.entries(f).map(([k, v]) => k === "templates" ? (add ? `My messages mein add: "${add}"` : `My messages se hataya: "${mine[drop - 1]}"`) : `${names[k]}: ${v === true ? "ON" : v === false ? "OFF" : v}`)].join("\n"));
    }
  }
  return { changes, out };
}

async function undoLast(s: S) {
  const uid = s.user_id;
  const { data: last } = await db.from("wa_commands").select("*").eq("owner_id", uid).in("status", ["done", "asked", "answered"]).neq("changes", "[]").order("id", { ascending: false }).limit(1);
  const cmd = last?.[0];
  if (!cmd) return "Wapas lene ke liye koi tabdeeli nahi mili.";
  const out: string[] = [];
  for (const x of [...(cmd.changes as Array<Record<string, any>>)].reverse()) {
    if (x.type === "settings") {
      const r = await db.from("wa_settings").update(x.before).eq("user_id", uid);
      out.push(r.error ? "Settings wapas nahi ho saki" : "Settings pehle jaisi kar di");
    } else if (x.type === "row_added" && x.table === "phone_contacts") {
      const r = await db.from("phone_contacts").delete().eq("id", x.id).eq("owner_id", uid).eq("status", "pending").select("id");
      out.push(r.data?.length ? `${x.name}: phone mein save nahi hoga` : `${x.name}: phone mein save ho chuka hai, hatana ho to phone se khud hatayein`);
    } else if (x.type === "row_added") {
      const r = await db.from(x.table).delete().eq("id", x.id).eq("owner_id", uid);
      out.push(r.error ? `"${x.name}": wapas nahi ho saka` : `"${x.name}": hata diya`);
    } else if (x.type === "row_removed") {
      const r = x.table === "wa_tasks" ? await db.from("wa_tasks").update({ status: "active" }).eq("id", x.row.id).eq("owner_id", uid) : await db.from("wa_memory").insert(x.row);
      out.push(r.error ? `"${x.name}": wapas nahi ho saka` : `"${x.name}": wapas rakh diya`);
    } else if (x.type === "sent") {
      out.push(`${x.name}: message ja chuka hai, wapas nahi ho sakta. WhatsApp mein "Delete for everyone" karein`);
    } else if (x.type === "deleted") {
      const r = await db.from("clients").insert(x.row);
      let lost = "";
      if (!r.error && x.logs?.length) { const l = await db.from("call_logs").insert(x.logs); if (l.error) lost = `, lekin call notes wapas nahi aaye (${l.error.message})`; }
      if (!r.error && x.messages?.length) await db.from("wa_messages").update({ client_id: x.row.id }).in("id", x.messages).eq("owner_id", uid).is("client_id", null);
      out.push(r.error ? `${x.name}: wapas nahi aa saka (${r.error.message})` : `${x.name}: wapas aa gaya${lost}`);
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

// ---------------------------------------------------------------- the agent: memory, looking things up, thinking in rounds
type Ai = Awaited<ReturnType<typeof settingsFor>>;

async function messageRules(uid: string) {
  const { data } = await db.from("wa_memory").select("body").eq("owner_id", uid).eq("kind", "message").order("id").limit(40);
  return (data ?? []).map((m) => String(m.body));
}

/** Free web search with the user's Groq key (its model opens the pages itself). */
async function groqSearch(key: string, q: string) {
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(28_000),
    body: JSON.stringify({ model: "openai/gpt-oss-120b", reasoning_effort: "low", max_completion_tokens: 3000, tools: [{ type: "browser_search" }], tool_choice: "required",
      messages: [{ role: "user", content: `Search the web, official government pages first, then answer in simple Roman Urdu (Latin letters; keep official English terms) for a WhatsApp message: short lines starting with •, *bold* with single stars, no tables, no links, no citation marks. Only what the pages say. First find the official overview of ALL categories or permit types and open the page of each, so that none is missing. If the rule differs by category or permit type, give every category on its own line with its own number. Today is ${new Date().toISOString().slice(0, 10)}. Question (may be in Roman Urdu): ${q}` }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Groq ${r.status}`);
  const m = j.choices?.[0]?.message ?? {};
  const text = String(m.content || "").replace(/【[^】]*】/g, "").trim().slice(0, 4000);
  const seen = (m.executed_tools ?? []).map((x: any) => String(x.output || "")).join("\n");
  const sites = [...new Set([...seen.matchAll(/†((?:[a-z0-9-]+\.)+[a-z]{2,})】|URL: https?:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)].map((x) => (x[1] || x[2]).toLowerCase().replace(/^www\./, "")).filter((x) => x !== "exa.ai"))].slice(0, 4);
  if (!text || !sites.length) throw new Error("Groq gave no checked answer");
  return `${text}\nSources: ${sites.join(", ")}`;
}

async function webSearch(ai: Ai, q: string) {
  if (ai.groq) { try { return await groqSearch(ai.groq, q); } catch (e) { console.error("groq search", (e as Error).message); } }
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(realModel(ai.model))}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": ai.key }, signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({ contents: [{ parts: [{ text: `Search the web and answer briefly with facts, dates and the source names. Prefer official government pages. If the rule differs by category or permit type, give every category with its own number. Today is ${new Date().toISOString().slice(0, 10)}. Question: ${q}` }] }], tools: [{ google_search: {} }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 429 ? "the web search limit of the Gemini key is used up" : `web search error ${r.status}`);
  const c = j.candidates?.[0];
  const src = (c?.groundingMetadata?.groundingChunks ?? []).map((x: any) => x.web?.title).filter(Boolean).slice(0, 5);
  const text = (c?.content?.parts ?? []).map((x: any) => x.text || "").join("").slice(0, 4000);
  return `${text || "(no answer)"}\nSources: ${src.join(", ") || "none: treat this as unchecked"}`;
}

/** One read-only look into the data. Every query is limited to this account. */
async function look(uid: string, ai: Ai, x: Record<string, any>, clients: Full[]): Promise<string> {
  const byId = new Map(clients.map((c) => [c.id, c])), byPhone = new Map(clients.map((c) => [c.phone, c]));
  const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const days = Math.min(400, Math.max(1, Number(x.days) || 7));
  const from = new Date(Date.now() - days * 86400_000).toISOString();
  const ok = <T>(r: { data: T[] | null; error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); return r.data ?? []; };
  const line = (m: any) => `${m.direction === "in" ? "CLIENT" : "US"} ${day(m.sent_at || m.created_at)}: ${String(m.body).slice(0, 500)}`;
  const c = byId.get(Number(x.id));
  if (x.tool === "client") {
    const parts: string[] = [];
    for (const id of (Array.isArray(x.ids) ? x.ids : [x.id]).slice(0, 5)) {
      const k = byId.get(Number(id));
      if (!k) { parts.push(`${id}: no such client`); continue; }
      const [cl, ms] = await Promise.all([
        db.from("call_logs").select("call_date,duration_sec,crm_notes,ai_assessment").eq("owner_id", uid).eq("client_phone", k.phone).order("call_date", { ascending: false }).limit(3),
        db.from("wa_messages").select("direction,body,created_at,sent_at").eq("owner_id", uid).eq("client_id", k.id).in("status", ["sent", "received"]).order("created_at", { ascending: false }).limit(15),
      ]);
      parts.push(`CLIENT ${k.id} ${k.client_name}, number ${linkedPhone(k.phone) || "none"}, ${k.visa_country || "?"}, lead ${k.lead_quality || "?"}, ${k.status}, follow-up ${k.followup_date || "-"} ${k.followup_time || ""}\nNotes: ${String(k.discussion_notes || "").slice(0, 2500)}\nPlanned next steps: ${JSON.stringify(k.chained_next_steps ?? []).slice(0, 800)}\nCalls:\n${ok(cl).map((q) => `[${day(q.call_date)}, ${Math.round((q.duration_sec || 0) / 60)} min] ${String(q.crm_notes || "").slice(0, 1800)}\nAssessment: ${String(q.ai_assessment || "").slice(0, 600)}`).join("\n") || "(none)"}\nWhatsApp (newest first):\n${ok(ms).map(line).join("\n") || "(none)"}`);
    }
    return parts.join("\n\n");
  }
  if (x.tool === "chat" || x.tool === "call") {
    if (!c) return "no such client";
    if (x.tool === "chat") return ok(await db.from("wa_messages").select("direction,body,created_at,sent_at").eq("owner_id", uid).eq("client_id", c.id).in("status", ["sent", "received"]).order("created_at", { ascending: false }).limit(80)).reverse().map(line).join("\n") || "(no messages)";
    const n = Math.min(20, Math.max(1, Number(x.nth) || 1));
    const k = ok(await db.from("call_logs").select("call_date,duration_sec,conversation,crm_notes").eq("owner_id", uid).eq("client_phone", c.phone).order("call_date", { ascending: false }).range(n - 1, n - 1))[0];
    return k ? `Call ${day(k.call_date)}, ${Math.round((k.duration_sec || 0) / 60)} min\n${String(k.conversation || k.crm_notes || "").slice(0, 16000)}` : "(no such call)";
  }
  if (x.tool === "search") {
    const w = searchWords(x.words);
    if (!w.length) return "(no words)";
    const any = (cols: string[]) => cols.flatMap((k) => w.map((v) => `${k}.ilike."%${v}%"`)).join(",");
    const [k, m] = await Promise.all([
      db.from("call_logs").select("client_phone,client_name,call_date,crm_notes,conversation").eq("owner_id", uid).gte("call_date", from).or(any(["crm_notes", "conversation"])).order("call_date", { ascending: false }).limit(25),
      db.from("wa_messages").select("client_id,direction,body,created_at,sent_at").eq("owner_id", uid).gte("created_at", from).in("status", ["sent", "received"]).or(any(["body"])).order("created_at", { ascending: false }).limit(40),
    ]);
    const notes = clients.map((q) => ({ q, t: snippet(q.discussion_notes, w) })).filter((q) => q.t).slice(0, 40);
    return `NOTES:\n${notes.map(({ q, t }) => `${q.id} ${q.client_name}: ${t}`).join("\n") || "(none)"}\nCALLS:\n${ok(k).map((q) => `${byPhone.get(q.client_phone)?.id ?? "?"} ${q.client_name} ${day(q.call_date)}: ${snippet(q.crm_notes, w) || snippet(q.conversation, w)}`).join("\n") || "(none)"}\nCHATS:\n${ok(m).map((q) => `${q.client_id} ${byId.get(q.client_id)?.client_name ?? "?"} | ${q.direction === "in" ? "CLIENT" : "US"} ${day(q.sent_at || q.created_at)}: ${snippet(q.body, w)}`).join("\n") || "(none)"}`;
  }
  if (x.tool === "chats") {
    const last = new Map<number, any>();
    for (const m of ok(await db.from("wa_messages").select("client_id,direction,body,created_at,sent_at").eq("owner_id", uid).not("client_id", "is", null).in("status", ["sent", "received"]).gte("created_at", from).order("created_at", { ascending: false }).limit(1000))) if (!last.has(m.client_id)) last.set(m.client_id, m);
    const rows = [...last].filter(([, m]) => x.show !== "unanswered" || m.direction === "in");
    return `${rows.length} chats in ${days} days\n${rows.slice(0, 60).map(([id, m]) => `${id} ${byId.get(id)?.client_name ?? "?"} | last: ${line(m).slice(0, 260)}`).join("\n") || "(none)"}`;
  }
  if (x.tool === "calls") {
    const k = ok(await db.from("call_logs").select("client_phone,client_name,call_date,duration_sec,visa_country,lead_quality").eq("owner_id", uid).gte("call_date", from).order("call_date", { ascending: false }).limit(150));
    const pc = ok(await db.from("phone_calls").select("phone,direction,started_at,duration_sec").eq("owner_id", uid).gte("started_at", from).order("started_at", { ascending: false }).limit(300));
    const sim = `\nSIM CALLS WITH CLIENTS FROM HIS PHONE, recorded or not (${pc.length}; what was said is only known for recorded calls):\n${pc.map((q) => `${byPhone.get(q.phone)?.id ?? "?"} ${byPhone.get(q.phone)?.client_name ?? "?"} | ${day(q.started_at)} | ${q.direction === "missed" ? "missed" : `${q.direction === "out" ? "he called" : "client called"}, ${q.duration_sec ? `${Math.floor(q.duration_sec / 60)} min ${q.duration_sec % 60} sec` : "not answered"}`}`).join("\n") || "(none)"}`;
    return `${k.length} recorded calls in ${days} days\n${k.map((q) => `${byPhone.get(q.client_phone)?.id ?? "?"} ${q.client_name} | ${day(q.call_date)} | ${Math.round((q.duration_sec || 0) / 60)} min | ${q.visa_country || "-"} | ${q.lead_quality || "-"}`).join("\n")}${sim}`;
  }
  if (x.tool === "messages") {
    const m = ok(await db.from("wa_messages").select("client_id,kind,status,body,error,for_followup_at,sent_at,created_at").eq("owner_id", uid).eq("direction", "out").or(`kind.eq.followup,by_user.eq.true`).gte("created_at", from).order("created_at", { ascending: false }).limit(200));
    // counted here, per day: the model must never add these up itself
    const dayOf = (iso: string) => local(new Date(iso), ai.tz).date;
    const n = new Map<string, number>();
    const add = (k: string) => n.set(k, (n.get(k) ?? 0) + 1);
    for (const q of m) {
      const who = q.kind === "followup" ? "follow-up agent" : "ordered by him";
      if (q.status === "sent") add(`${dayOf(q.sent_at || q.created_at)} | sent (${who})`);
      else if (q.status === "draft" || q.status === "scheduled") add(`${q.for_followup_at ? dayOf(q.for_followup_at) : "no day"} | still waiting, ${q.status === "draft" ? "not approved" : "approved"}, for the follow-up of this day (${who})`);
      else add(`${dayOf(q.created_at)} | ${q.status} (${who})`);
    }
    const today = local(new Date(), ai.tz).date;
    const sum = `TODAY:\n${todayCounts(m, dayOf, today)}`;
    return `${sum}\nEXACT COUNTS (day | what: number). Today is ${local(new Date(), ai.tz).date}; a day or kind that is missing = 0:\n${[...n].sort().reverse().map(([k, v]) => `${k}: ${v}`).join("\n") || "(nothing)"}\nLIST:\n${m.slice(0, 80).map((q) => `${byId.get(q.client_id)?.client_name ?? "?"} | ${q.kind === "followup" ? "follow-up agent" : "ordered by him"} | ${q.status} | ${q.sent_at ? `sent ${day(q.sent_at)}` : q.for_followup_at ? `for follow-up ${day(q.for_followup_at)}` : day(q.created_at)} | ${String(q.body).replace(/\s+/g, " ").slice(0, 120)}${q.error ? ` | ${q.error}` : ""}`).join("\n")}`;
  }
  if (x.tool === "my_chat") {
    const w = searchWords(x.words);
    let q = db.from("wa_commands").select("body,reply,status,created_at").eq("owner_id", uid).gte("created_at", new Date(Date.now() - Math.min(400, Math.max(1, Number(x.days) || 90)) * 86400_000).toISOString());
    if (w.length) q = q.or(["body", "reply"].flatMap((k) => w.map((v) => `${k}.ilike."%${v}%"`)).join(","));
    return chatHistory(ok(await q.order("id", { ascending: false }).limit(40)).reverse().map((h: any) => ({ ...h, when: day(h.created_at) })));
  }
  if (x.tool === "my_style") {
    const m = ok(await db.from("wa_messages").select("body,client_id,sent_at,created_at").eq("owner_id", uid).eq("direction", "out").eq("kind", "chat").eq("by_user", false).eq("status", "sent").order("created_at", { ascending: false }).limit(200))
      .filter((q: any) => String(q.body).length > 25 && !String(q.body).startsWith("[")).slice(0, 40);
    return `${m.length} messages he typed himself (newest first)\n${m.map((q: any) => `--- to client ${q.client_id}, ${day(q.sent_at || q.created_at)}\n${String(q.body).slice(0, 700)}`).join("\n") || "(none: only chats since the number was linked are visible)"}`;
  }
  if (x.tool === "web") {
    const q = withoutNames(String(x.question || "").slice(0, 300), clients); // never a client's name or number
    if (!q) return "(no question)";
    return await webSearch(ai, q);
  }
  return `unknown tool ${x.tool}`;
}

/** Messages with "today" / "tomorrow" in them that leave on another day than today. */
function lateOnes(updates: unknown, byId: Map<number, Full>, tz: string) {
  const today = local(new Date(), tz).date, out: Array<{ u: Record<string, any>; day: string; today: string }> = [];
  for (const u of (Array.isArray(updates) ? updates : []) as Array<Record<string, any>>) {
    if (!u?.message || u.message.as_is === true || !dayWord(u.message.text)) continue;
    const c = byId.get(Number(u.client_id)), t = messageTime(u, c, { tz }) as { how?: string; at?: Date | null };
    const at = t.at ?? (t.how === "followup" ? (u.followup?.date ? new Date(`${u.followup.date}T12:00:00Z`) : c?.followup_at ? new Date(c.followup_at) : null) : null);
    if (!at) continue;
    const day = local(at, tz).date;
    if (day !== today) out.push({ u, day, today });
  }
  return out;
}
/** "tomorrow" written into a message that only leaves tomorrow: the model checks the word once more ("" = nothing to check). */
function lateWords(j: Record<string, any>, byId: Map<number, Full>, tz: string) {
  const l = j.intent === "update" ? lateOnes(j.updates, byId, tz) : [];
  return l.length ? `SYSTEM: ${l.slice(0, 5).map(({ u, day, today }) => `the message to client ${u.client_id ?? "(new)"} leaves on ${day}, not today (${today}). For the client who reads it, "today" = ${day} and "tomorrow" = ${addDays(day, 1)}.`).join(" ")} A visit or meeting on the day the message leaves is "today" in it, never "tomorrow". Check the word against the real day of the meeting or visit and give the same full answer again with the right word (and the time, when it is known).` : "";
}
/** Puts the word right when the CRM settles it; else a remark for him ([] = all fine). */
const lateNotes = (updates: unknown, byId: Map<number, Full>, tz: string) => [...new Set(lateOnes(updates, byId, tz).map(({ u, day, today }) => {
  u.message = { ...u.message, text: rightDay(u.message.text, day, today, byId.get(Number(u.client_id))) };
  return lateWarning(u.message.text, day, today) as string;
}).filter(Boolean))];

/** Reads the command with everything around it; the model may look things up several times before it decides. */
async function think(s: S, ai: Ai, o: { raw: string; sound: { mime: string; base64: string } | null; cmdId: number | null; deadline: number; scheduled?: boolean; test?: { history?: Array<Record<string, any>>; asked?: boolean } }) {
  const uid = s.user_id;
  const since = (min: number) => new Date(Date.now() - min * MIN).toISOString();
  const old = <T extends { lt: (c: string, v: number) => T }>(q: T) => (o.cmdId ? q.lt("id", o.cmdId) : q);
  const [cl, lg, jb, ch, hs, sl, dr, pv, mm, tk] = await Promise.all([
    db.from("clients").select("*").eq("owner_id", uid).order("updated_at", { ascending: false }).limit(1000),
    db.from("call_logs").select("client_phone,client_name,call_date,duration_sec").eq("owner_id", uid).order("call_date", { ascending: false }).limit(5),
    db.from("call_jobs").select("id").eq("owner_id", uid).is("call_log_id", null).in("status", ["queued", "processing"]).gte("created_at", since(20)).limit(1),
    db.from("wa_messages").select("client_id,created_at").eq("owner_id", uid).eq("kind", "chat").not("client_id", "is", null).order("created_at", { ascending: false }).limit(20),
    old(db.from("wa_commands").select("body,reply,status,created_at").eq("owner_id", uid).neq("reply", "").gte("created_at", since(7 * 24 * 60)) as any).order("id", { ascending: false }).limit(40),
    db.from("webinar_templates").select("slot").eq("owner_id", uid),
    db.from("wa_messages").select("*").eq("owner_id", uid).eq("direction", "out").neq("kind", "test").in("status", ["draft", "scheduled"]).order("for_followup_at", { ascending: true }).limit(100),
    old(db.from("wa_commands").select("id,status,reply,pending,created_at").eq("owner_id", uid) as any).order("id", { ascending: false }).limit(1),
    db.from("wa_memory").select("id,kind,body").eq("owner_id", uid).order("id").limit(150),
    db.from("wa_tasks").select("*").eq("owner_id", uid).eq("status", "active").order("due_at").limit(50),
  ]) as any[];
  if (cl.error) throw cl.error;
  const clients = (cl.data ?? []) as Full[];
  const byId = new Map(clients.map((c) => [c.id, c]));
  const slots = (sl.data ?? []).map((x: any) => String(x.slot)) as string[];
  const waiting = (dr.data ?? []) as Msg[];
  const fmt = (iso: string) => `${new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso))} (${Math.round((Date.now() - new Date(iso).getTime()) / MIN)} min ago)`;
  const fmtAt = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso));
  const seen = new Set<number>();
  const talk = (o.test?.history ?? [...(hs.data ?? [])].reverse()).map((h: any) => ({ ...h, when: h.created_at ? new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(h.created_at)) : "" }));
  const before = o.test?.history ? (o.test.asked ? { id: 0, status: "asked", pending: { updates: [] }, reply: talk.at(-1)?.reply, created_at: new Date().toISOString() } : null) : pv.data?.[0];
  const asked = !o.scheduled && before?.status === "asked" && before.pending && Date.now() - new Date(before.created_at).getTime() < 30 * MIN ? before : null;
  const calls = (lg.data ?? []).map((k: any) => ({ when: fmt(new Date(new Date(k.call_date).getTime() + (k.duration_sec || 0) * 1000).toISOString()), client_id: clients.find((c) => c.phone === k.client_phone)?.id, name: k.client_name }));
  const chats = (ch.data ?? []).filter((m: any) => { const x = !seen.has(m.client_id); seen.add(m.client_id); return x; }).slice(0, 5).map((m: any) => ({ when: fmt(m.created_at), client_id: m.client_id, name: byId.get(m.client_id)?.client_name ?? "?" }));
  const tasks = (tk.data ?? []).map((t: any) => ({ ...t, when: new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(t.due_at)) }));
  const counts = (await look(uid, ai, { tool: "messages", days: 7 }, clients).catch(() => "")).split("\nLIST:")[0];
  const nums = o.scheduled ? [] : numbersBefore(talk);
  let sound = o.sound, text = o.raw, details = nums.length ? `\nNUMBERS HE SENT RIGHT BEFORE THIS COMMAND ("in sab", "inko", "is number", "upar wale" mean ALL of these; one update for each): ${nums.map((n) => { const c = clients.find((x) => x.phone === n); return `${n} (${c ? `client id ${c.id}` : "not in CLIENTS: create"})`; }).join(", ")}\n` : "", heard = "", j: Record<string, any> = {};
  const followups = followupDays(clients, local(new Date(), ai.tz).date);
  let onlyWeb = true; // nothing but the web was looked at
  let pushed = false; // sent back once when it did not act
  let web = ""; // what Google really answered: a source is only shown when it was really searched
  const names = !o.sound && !o.scheduled && !asked ? nameList(o.raw, clients) : "";
  const plain = !!names || (!o.sound && !o.scheduled && !asked && onlyDay(o.raw) !== null);
  if (plain) j = { heard: o.raw, intent: "question", answer: names, updates: [] };
  let kept: Record<string, any> | null = null; // complete, only a word in it had to be checked
  for (let round = 0; round < 6 && !plain; round++) {
    const left = o.deadline - Date.now();
    const canLook = round < 5 && left > 50_000;
    let got1: Record<string, any>;
    try { got1 = await askGeminiJson(assistantPrompt({
      now: new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, dateStyle: "full", timeStyle: "short" }).format(new Date()),
      calendar: calendar(ai.tz), clients, slots, text, voice: !!sound, processing: !!jb.data?.length, calls, chats,
      history: o.scheduled ? [] : talk, drafts: waiting.map((m) => ({ ...m, when: m.status === "scheduled" && (m.send_at || m.for_followup_at) ? fmtAt(m.send_at || m.for_followup_at!) : "" })), memory: mm.data ?? [], tasks, templates: cleanTemplates(s.templates), initial: cleanInitial(s.initial_messages),
      settings: `${s.enabled ? "ON" : "OFF"}, mode ${s.mode}, max ${s.daily_cap} a day, ${s.start_hour}:00-${s.end_hour}:00, days ${s.work_days} (0 = Sunday), gap ${s.min_gap_min}-${s.max_gap_min} min, reads replies: ${s.agent_enabled}, WhatsApp ${s.conn_state}`,
      pending: asked ? String(asked.reply) : "", details, canLook, scheduled: !!o.scheduled, counts, followups, frame: frameOf(s),
    }), { key: ai.key, model: ai.model, temperature: 0.2, audio: sound, quick: !sound && !asked && !nums.length && text.trim().split(/\s+/).length <= 8, deadline: Date.now() + (kept ? Math.min(25_000, Math.max(15_000, left)) : canLook ? Math.max(20_000, left - 40_000) : Math.max(15_000, left)) }) as Record<string, any>; }
    catch (e) { if (!kept) throw e; j = kept; break; } // he gets the first answer, with a remark about the word
    j = got1;
    if (round === 0) heard = String(j.heard || "");
    // a rule or fee must not come from the model's memory
    if (j.intent === "question" && !web && canLook && needsWeb(heard || text)) { j.intent = "lookup"; j.lookup = [{ tool: "web", question: heard || text }]; }
    const why = pushed || !canLook || o.scheduled ? "" : thinkAgain(j, heard || text, !!asked) || misread(j, heard || text, talk, clients) || lateWords(j, byId, ai.tz)
      || (nums.length && j.intent === "unclear" && /\b(in|inko|inhe|inhein|is|isko|un|unko|usko|sab|sabko|number|numbers|upar)\b/i.test(heard || text) ? "SYSTEM: he means the numbers under NUMBERS HE SENT RIGHT BEFORE THIS COMMAND. Do the order for each of them." : "");
    if (why) {
      pushed = true;
      if (why.startsWith("SYSTEM: the message to client")) kept = j;
      if (sound && heard) { text = heard; sound = null; }
      details += `\n${why}\n`;
      continue;
    }
    if (j.intent !== "lookup" || !canLook) break;
    // the voice note was understood in the first round: the next ones work with its text
    if (sound && heard) { text = heard; sound = null; }
    const wants = (Array.isArray(j.lookup) ? j.lookup : []).slice(0, 5).map((x: any) => (x && typeof x === "object" ? x : { tool: "client", ids: [x] }));
    const got = await Promise.all(wants.map((x: any) => look(uid, ai, x, clients).catch((e) => `could not be read: ${(e as Error).message}`)));
    wants.forEach((x: any, i: number) => { if (x.tool === "web") web = got[i]; else onlyWeb = false; });
    details = `${details}${wants.map((x: any, i: number) => `\n<<< ${JSON.stringify(x)}${byId.get(Number(x.id)) ? ` = ${byId.get(Number(x.id))!.client_name}` : ""}\n${got[i].slice(0, 24_000)}\n>>>\n`).join("")}`.slice(-90_000);
  }
  if (heard) j.heard = heard;
  // searched, but the model wrote no answer: he gets what Google said
  if (web && !String(j.answer || "").trim() && !["update", "confirm", "cancel", "undo"].includes(j.intent)) { j.intent = "question"; j.answer = web.startsWith("could not be read") ? "Web search abhi nahi chal saki, is liye pakka jawab nahi de sakta." : web.split("\nSources: ")[0]; }
  if (j.intent === "question" && j.answer && (web || needsWeb(heard || text))) {
    const src = web.split("\nSources: ")[1] || "";
    // without a real search no rule or number is given: a wrong one could reach a client
    // a pure rule question gets the search answer word for word: a second model mixed the categories up
    j.answer = src && !src.startsWith("none") ? `${(onlyWeb && needsWeb(heard || text) ? web.split("\nSources: ")[0] : String(j.answer)).trim()}\n\n_Web par dekha: ${src}. Client ko batane se pehle official page par ek nazar zaroor dalein._`
      : "⚠️ Is ka pakka jawab web par dekhe baghair dena theek nahi, aur search abhi nahi chal saki (free limit). Ghalat maloomat dene se behtar hai ke yeh official website par dekh lein.";
  }
  if (j.intent === "lookup" && String(j.answer || "").trim()) j.intent = "question"; // out of time for more looks: what it knows is the answer
  // today's numbers are written by code, the model only says that he asked for them
  if (j.show === "today_counts" && j.intent === "question" && counts.startsWith("TODAY:\n")) j.answer = `*Aaj ke messages*\n${counts.slice(7).split("\nEXACT COUNTS")[0]}`;
  j = onlyOrdered(j, heard || text, talk, clients, local(new Date(), ai.tz).date) as Record<string, any>;
  j = notesToSelf(j, byId) as Record<string, any>;
  // what is prepared for a client is read from the list, never from the old chat
  if (!o.scheduled && !["update", "confirm", "cancel", "undo"].includes(j.intent) && (j.show === "waiting" || asksReady(heard || text))) {
    const named = namedIn(heard || text, clients).map((c) => c.id), ids = [...new Set([...(Array.isArray(j.show_ids) ? j.show_ids : []).map(Number), ...named])].filter((id) => byId.has(id)).slice(0, 10);
    if (ids.length) { j.intent = "question"; j.show = ""; j.answer = readyText(ids, waiting.map((m) => ({ client_id: m.client_id, body: m.body, when: m.status === "scheduled" && (m.send_at || m.for_followup_at) ? fmtAt(m.send_at || m.for_followup_at!) : "" })), byId); }
  }
  const middle = asked || o.scheduled ? "" : askMiddle(j, byId);
  if (middle) j = { intent: "unclear", heard: j.heard, ask: middle, updates: [] };
  // the real notes, word for word: the model had written a summary of its own
  if (j.show === "notes" && !["update", "confirm", "cancel", "undo"].includes(j.intent)) {
    const who = (Array.isArray(j.show_ids) ? j.show_ids : [j.show_ids]).map((x: any) => byId.get(Number(x))).filter(Boolean).slice(0, 5) as Full[];
    // the same person saved twice is written once: his notes hold both entries
    const once = who.filter((c, i) => !sameName(c, who.slice(0, i)).length);
    if (once.length) { j.intent = "question"; j.answer = (await Promise.all(once.map(async (c) => { const n = await notesOf(uid, c, clients); return n.text && [n.text, n.twins].filter(Boolean).join("\n\n"); }).map(async (x, i) => { const c = once[i]; return (await x) || `*${c.client_name}* {#${c.id}}: CRM mein abhi koi notes nahi hain.`; }))).join("\n\n══════\n\n"); }
  }
  // which follow-ups / meetings a day has is written by code too
  const today = local(new Date(), ai.tz).date, near = o.scheduled ? null : quickDay(heard || text);
  const day = near !== null ? addDays(today, near) : j.show === "day_plan" && /^\d{4}-\d\d-\d\d$/.test(String(j.day)) ? String(j.day) : "";
  if (day && !["update", "confirm", "cancel", "undo"].includes(j.intent)) { j.intent = "question"; j.answer = dayPlan(clients, day, today); }
  return { j, asked, clients, byId, slots, waiting };
}

/** All notes of one client, every call included, also from a second entry with the same name. twins = what he must know about that. */
async function notesOf(uid: string, c: Full, clients: Full[]) {
  const all = [c, ...(sameName(c, clients) as Full[]).slice(0, 4)];
  const list = await Promise.all(all.map(async (k) => {
    const { data, error } = await db.from("call_logs").select("call_date,duration_sec,crm_notes").eq("owner_id", uid).eq("client_phone", k.phone).order("call_date", { ascending: false }).limit(50);
    if (error) throw new Error(error.message);
    return { c: k, calls: data ?? [] };
  }));
  const text = notesText(list, (await settingsFor(uid)).tz);
  const more = list.slice(1).filter((x) => x.calls.length || String(x.c.discussion_notes || "").trim());
  return { text, twins: text && more.length ? `⚠️ "${c.client_name}" CRM mein ${more.length + 1} dafa save hai ({#${c.id}}, ${more.map((x) => `{#${x.c.id}}`).join(", ")}). Upar sab ke notes ek sath hain. Agar yeh alag log hain to bata dein.` : "" };
}
/** "Ali ke notes Iqra ko bhej do": the real notes become the message. Returns what could not be done. */
async function fillNotes(uid: string, ups: Array<Record<string, any>>, byId: Map<number, Full>) {
  const problems: string[] = [];
  for (const u of ups) {
    if (!Number(u.notes_of) || u.delete === true) continue;
    const c = byId.get(Number(u.notes_of)), got = c ? await notesOf(uid, c, [...byId.values()]) : null, text = got?.text ?? "";
    if (!text) { problems.push(c ? `⚠️ *${c.client_name}* {#${c.id}} ke CRM mein koi notes nahi hain, is liye kuch nahi bheja.` : "⚠️ Jis client ke notes bhejne hain woh CRM mein nahi mila."); u.message = null; }
    else u.message = { ...(u.message || {}), text, send: ["now", "at"].includes(u.message?.send) ? u.message.send : "now", repeat_days: null };
    if (got?.twins) problems.push(got.twins.replace("Upar sab", "Is message mein sab"));
    delete u.notes_of;
  }
  return problems;
}

/** Memory, reminders and orders to the follow-up agent. */
async function carryExtra(s: S, ai: Ai, e: ReturnType<typeof cleanExtra>, changes: Array<Record<string, unknown>>, out: string[], byId: Map<number, Full> = new Map()) {
  const uid = s.user_id;
  for (const id of e.forget) {
    const r = await db.from("wa_memory").delete().eq("id", id).eq("owner_id", uid).select("*");
    if (r.data?.length) { changes.push({ type: "row_removed", table: "wa_memory", name: r.data[0].body, row: r.data[0] }); out.push(`🧠 Bhula diya: ${r.data[0].body}`); }
  }
  for (const m of e.remember) {
    const { data: have } = await db.from("wa_memory").select("*").eq("owner_id", uid).order("id").limit(200);
    const twins = (have ?? []).filter((x) => sameMemory(x, m));
    if (twins.length && twins[twins.length - 1].body === m.body) { out.push(`🧠 Yeh mujhe yaad hai: ${m.body}`); continue; }
    if ((have ?? []).length - twins.length >= 150) { out.push("⚠️ Yaad-dasht bhar gayi hai. Pehle kuch purani baatein bhulane ko kahein."); break; }
    const r = await db.from("wa_memory").insert({ owner_id: uid, ...m }).select("id").single();
    if (r.error) out.push(`⚠️ Yaad nahi rakh saka: ${m.body}`);
    else {
      changes.push({ type: "row_added", table: "wa_memory", id: r.data.id, name: m.body }); out.push(`🧠 Yaad rakhunga: ${m.body}`);
      // the newer wording replaces the older one (undo brings it back)
      for (const x of twins) { const d = await db.from("wa_memory").delete().eq("id", x.id).eq("owner_id", uid).select("id"); if (d.data?.length) changes.push({ type: "row_removed", table: "wa_memory", name: x.body, row: x }); }
    }
  }
  for (const id of e.cancel) {
    const r = await db.from("wa_tasks").update({ status: "cancelled" }).eq("id", id).eq("owner_id", uid).eq("status", "active").select("*");
    if (r.data?.length) { changes.push({ type: "row_removed", table: "wa_tasks", name: r.data[0].body, row: r.data[0] }); out.push(`⏰ Band kar diya: ${r.data[0].body}`); }
  }
  const names: Record<string, string> = { daily: "roz", workdays: "Monday se Saturday", weekly: "har hafte" };
  for (const t of e.tasks as Array<{ kind: string; body: string; at: string; repeat: string; payload?: Record<string, any> }>) {
    const who = ((t.payload?.updates ?? []) as Array<Record<string, any>>).map((u) => byId.get(Number(u.client_id)));
    if (t.kind === "order" && (!who.length || who.some((c) => !c))) { out.push(`⚠️ "${t.body}": client CRM mein nahi mila, nahi rakha`); continue; }
    const r = await db.from("wa_tasks").insert({ owner_id: uid, kind: t.kind, body: t.body, due_at: t.at, run_at: t.at, repeat: t.repeat, payload: t.payload ?? {} }).select("id").single();
    const w = new Intl.DateTimeFormat("en-GB", { timeZone: ai.tz, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(t.at));
    if (r.error) out.push(`⚠️ Reminder save nahi hua: ${t.body}`);
    else { changes.push({ type: "row_added", table: "wa_tasks", id: r.data.id, name: t.body }); out.push(`⏰ ${w}${t.repeat ? `, ${names[t.repeat]}` : ""}: ${t.body}${t.kind === "order" ? `\n   Khud ho jayega: ${who.map((c) => `*${c!.client_name}* {#${c!.id}}`).join(", ")}` : ""}`); }
  }
  for (const p of e.problems) out.push(`⚠️ ${p}`);
  if (e.agent) {
    if (!s.enabled) { out.push("⚠️ Follow-up agent OFF hai. Pehle usay ON karein."); return; }
    s.rules = await messageRules(uid);
    if (e.agent === "rewrite_drafts") {
      const del = await db.from("wa_messages").delete().eq("owner_id", uid).eq("kind", "followup").eq("status", "draft").eq("by_user", false).select("id");
      out.push(`${del.data?.length ?? 0} purane AI drafts hataye.`);
    } else await dropStaleDrafts(s);
    const n = await plan(s, ai, Date.now() + 15_000, true);
    out.push(n ? `✍️ ${n} message likh diye. Baqi hon to chand minute mein khud likhe jayenge.` : "✍️ Abhi likhne ke liye koi naya follow-up nahi tha.");
  }
}

const wrote = async (uid: string, clientId: number, since: string) => {
  const { data, error } = await db.from("wa_messages").select("id").eq("owner_id", uid).eq("client_id", clientId).eq("direction", "in").gte("created_at", since).limit(1);
  if (error) throw new Error(error.message);
  return !!data?.length;
};
const MAX_REPEAT = 15; // a client who never answers is not written to for ever
/** The message that repeats until the client replies: queued now, the send step of this run takes it. Returns what he is told. */
async function repeatMessage(s: S, t: Record<string, any>, tz: string) {
  const uid = t.owner_id, text = String(t.payload?.text || "").trim(), every = Number(t.payload?.every_days) || 0, sent = Number(t.payload?.sent) || 0;
  const stop = async (status: string, why: string) => { const r = await db.from("wa_tasks").update({ status, last_run_at: new Date().toISOString() }).eq("id", t.id); if (r.error) throw new Error(r.error.message); return why; };
  const { data: c, error } = await db.from("clients").select("id,client_name,phone").eq("id", t.client_id).eq("owner_id", uid).maybeSingle();
  if (error) throw new Error(error.message);
  const phone = linkedPhone(c?.phone);
  if (!c || !text || !every) return await stop("cancelled", "");
  if (!phone) return await stop("cancelled", `⚠️ *${c.client_name}* ka number nahi hai, har ${every} din wala message band kar diya.`);
  if (await wrote(uid, c.id, t.created_at)) return await stop("done", `💬 *${c.client_name}* +${phone} ka reply aa chuka hai, is liye har ${every} din wala message band kar diya.`);
  if (!s.enabled) { // the send step does not run while the agent is off: tried again tomorrow, not queued up
    const at = nextDays(t.due_at, 1, tz);
    const r = await db.from("wa_tasks").update({ due_at: at, run_at: at }).eq("id", t.id); if (r.error) throw new Error(r.error.message);
    return `⚠️ Agent OFF hai, is liye *${c.client_name}* ko aaj message nahi gaya. Kal phir dekhunga.`;
  }
  // first the next date, then the message: if this breaks in between, one message is missing, never sent twice
  const last = sent + 1 >= MAX_REPEAT, at = nextDays(t.due_at, every, tz);
  const r = await db.from("wa_tasks").update({ last_run_at: new Date().toISOString(), payload: { ...t.payload, sent: sent + 1 }, ...(last ? { status: "done" } : { due_at: at, run_at: at }) }).eq("id", t.id);
  if (r.error) throw new Error(r.error.message);
  const now = new Date().toISOString();
  const m = await db.from("wa_messages").insert({ owner_id: uid, client_id: c.id, phone, direction: "out", kind: "chat", status: "scheduled", for_followup_at: now, send_at: now, body: text, by_user: true });
  if (m.error) return `⚠️ *${c.client_name}* ko message nahi rakha ja saka (${m.error.message})`;
  return last ? `🔁 *${c.client_name}* ko ${MAX_REPEAT} dafa yehi message ja chuka, reply nahi aaya. Ab band kar diya.` : ""; // the sending itself is reported by sendDue
}
/** The same clock time n days later, always in the future. */
function nextDays(iso: string, n: number, tz: string) {
  const l = local(new Date(iso), tz);
  let day = l.date, at = new Date(iso);
  while (at.getTime() <= Date.now()) { day = addDays(day, n); at = atLocal(day, l.hour, l.minute, tz); }
  return at.toISOString();
}
/** A CRM change he ordered for later. It is in the chat list like his other orders, so "undo" takes it back. */
async function lateOrder(s: S, t: Record<string, any>, tz: string) {
  const uid = t.owner_id;
  const [cl, sl, dr] = await Promise.all([
    db.from("clients").select("*").eq("owner_id", uid).limit(1000), db.from("webinar_templates").select("slot").eq("owner_id", uid),
    db.from("wa_messages").select("*").eq("owner_id", uid).eq("direction", "out").neq("kind", "test").in("status", ["draft", "scheduled"]).limit(200),
  ]);
  if (cl.error || dr.error) throw new Error((cl.error ?? dr.error)!.message);
  const clients = (cl.data ?? []) as Full[], ups: Array<Record<string, any>> = [], kept: string[] = [];
  for (const u of (t.payload?.updates ?? []) as Array<Record<string, any>>) {
    const c = clients.find((x) => x.id === Number(u.client_id));
    if (!c) { kept.push("Client pehle hi CRM mein nahi hai."); continue; }
    // he wrote back after the order: not deleted behind his back
    if (u.delete === true && await wrote(uid, c.id, t.created_at)) kept.push(`*${c.client_name}* {#${c.id}} ko delete NAHI kiya: is ne is dauran WhatsApp par reply kiya hai. Phir bhi hatana ho to bata dein.`);
    else ups.push(u);
  }
  // finished before it is done: a broken run never does it twice
  const done = await db.from("wa_tasks").update({ status: "done", last_run_at: new Date().toISOString() }).eq("id", t.id).eq("status", "active").select("id");
  if (done.error) throw new Error(done.error.message);
  if (!done.data?.length) return "";
  const ins = await db.from("wa_commands").insert({ owner_id: uid, evo_id: `task-${t.id}-${Date.now()}`, kind: "text", body: `(order) ${t.body}`, status: "working" }).select("id").single();
  let changes: Array<Record<string, unknown>> = [], out: string[] = [];
  try { if (ups.length) ({ changes, out } = await carryOut(s, tz, (sl.data ?? []).map((x) => String(x.slot)), clients, (dr.data ?? []) as Msg[], ups, null, ins.data?.id ?? t.id)); }
  catch (e) { out = [`⚠️ Mukammal nahi hua: ${(e as Error).message}`]; }
  const text = fullNumbers(`⏰ *Aap ka kaam*: ${t.body}\n\n${[...out, ...kept].join("\n\n")}${changes.length ? "\n\nGhalat ho to *undo* likhein." : ""}`, clients);
  if (ins.data) await db.from("wa_commands").update({ status: changes.length ? "done" : "answered", reply: text.slice(0, 12000), changes }).eq("id", ins.data.id);
  return text;
}

/** Reminders and scheduled jobs that are due. Returns true when a job ran (it uses most of this run's time). */
async function runTasks(deadline: number) {
  const { data: due } = await db.from("wa_tasks").select("*").eq("status", "active").lte("run_at", new Date().toISOString()).order("run_at").limit(10);
  let job = false;
  for (const t of due ?? []) {
    if (t.kind === "job" && job) continue;
    // claimed: another run cannot take it; if this one dies it is tried again in 10 minutes
    const { data: mine } = await db.from("wa_tasks").update({ run_at: new Date(Date.now() + 10 * MIN).toISOString() }).eq("id", t.id).eq("status", "active").eq("run_at", t.run_at).select("id");
    if (!mine?.length) continue;
    const { data: s } = await db.from("wa_settings").select("*").eq("user_id", t.owner_id).maybeSingle();
    const ai = await settingsFor(t.owner_id);
    if (!s || !ai.admin) { await db.from("wa_tasks").update({ status: "cancelled" }).eq("id", t.id); continue; }
    try {
      const box = await evo(s as S, "GET", `/instance/fetchInstances?instanceName=${inst(s as S)}`, undefined, 15_000) as any;
      const own = digitsOfJid(String((Array.isArray(box) ? box[0] : box)?.ownerJid || ""));
      if (!own) throw new Error("WhatsApp is not connected");
      if (t.kind === "message" || t.kind === "order") {
        const said = t.kind === "message" ? await repeatMessage(s as S, t, ai.tz) : await lateOrder(s as S, t, ai.tz);
        if (said) await evo(s as S, "POST", `/message/sendText/${inst(s as S)}`, { number: own, text: `${MARK} ${said}`, linkPreview: false }, 30_000).catch((e) => console.error("tell", e)); // done already: never done twice because the report failed
        continue;
      }
      let text = `⏰ *Yaad-dehani*\n${t.body}`;
      if (t.kind === "job") {
        job = true;
        const { j, clients } = await think(s as S, ai, { raw: t.body, sound: null, cmdId: null, deadline, scheduled: true });
        text = fullNumbers(String(j.answer || "").trim(), clients);
        if (!text) throw new Error("no report was written");
      }
      await evo(s as S, "POST", `/message/sendText/${inst(s as S)}`, { number: own, text: `${MARK} ${text}`, linkPreview: false }, 30_000);
      await db.from("wa_commands").insert({ owner_id: t.owner_id, evo_id: `task-${t.id}-${Date.now()}`, kind: "text", body: `(${t.kind}) ${t.body}`, reply: text.slice(0, 12000), status: "answered" });
      const next = t.repeat ? nextRun(new Date(t.due_at), t.repeat, ai.tz).toISOString() : null;
      await db.from("wa_tasks").update({ last_run_at: new Date().toISOString(), ...(next ? { due_at: next, run_at: next } : { status: "done" }) }).eq("id", t.id);
    } catch (e) {
      console.error("task", t.id, e);
      await setErr(t.owner_id, `Reminder / report could not be sent: ${(e as Error).message}`);
      const tooLate = Date.now() - new Date(t.due_at).getTime() > 12 * 3600_000;
      const next = tooLate && t.repeat ? nextRun(new Date(t.due_at), t.repeat, ai.tz).toISOString() : new Date(Date.now() + 5 * MIN).toISOString();
      await db.from("wa_tasks").update(tooLate ? (t.repeat ? { due_at: next, run_at: next } : { status: "cancelled" }) : { run_at: next }).eq("id", t.id);
    }
  }
  return job;
}

async function command(s: S, d: Record<string, any>, own: string) {
  const uid = s.user_id;
  const evoId = String(d.key?.id || "");
  let raw = textOf(d.message).trim();
  const audio = d.message?.audioMessage || d.message?.ephemeralMessage?.message?.audioMessage;
  if (!evoId || !raw || raw.startsWith(MARK)) return;
  const ts = Number(d.messageTimestamp?.low ?? d.messageTimestamp) || 0;
  if (ts && Date.now() - ts * 1000 > 15 * MIN) return; // old message delivered late
  const { data: echo } = await db.from("wa_messages").select("id").eq("owner_id", uid).eq("direction", "out").eq("body", raw)
    .in("status", ["sending", "sent"]).gte("updated_at", new Date(Date.now() - 5 * MIN).toISOString()).limit(1);
  if (echo?.length) return; // the app's own test message
  const t0 = Date.now();
  const ai = await settingsFor(uid);
  if (!ai.admin) return;
  const ins = await db.from("wa_commands").insert({ owner_id: uid, evo_id: evoId, kind: audio ? "voice" : "text", body: audio ? "" : raw.slice(0, 4000) }).select("id").single();
  if (ins.error) return; // delivered twice
  let people: Full[] = [];
  // he sees at once that the order arrived
  const seen = evo(s, "POST", `/message/sendReaction/${inst(s)}`, { key: { remoteJid: d.key.remoteJid, fromMe: true, id: evoId }, reaction: "⏳" }, 8_000).catch(() => null);
  const finish = async (status: string, text: string, more: Record<string, unknown> = {}) => {
    const reply = fullNumbers(text, people);
    await db.from("wa_commands").update({ status, reply: reply.slice(0, 12000), ms: Date.now() - t0, ...more }).eq("id", ins.data.id);
    await evo(s, "POST", `/message/sendText/${inst(s)}`, { number: own, text: `${MARK} ${reply}`, linkPreview: false }, 30_000);
    await seen;
    await evo(s, "POST", `/message/sendReaction/${inst(s)}`, { key: { remoteJid: d.key.remoteJid, fromMe: true, id: evoId }, reaction: status === "failed" ? "⚠️" : "✅" }, 8_000).catch(() => null);
  };
  // "aaj ki meetings?": answered from the CRM without the AI
  const quick = async (words: string) => {
    const n = quickDay(words);
    if (n === null) return false;
    const { data, error } = await db.from("clients").select("*").eq("owner_id", uid).limit(1000);
    if (error) return false;
    const today = local(new Date(), ai.tz).date;
    await finish("answered", dayPlan((data ?? []) as Full[], addDays(today, n), today), { body: words.slice(0, 4000) });
    return true;
  };
  try {
    // only a number: no AI needed, and the next message ("Ali ke naam se save karo") finds it again
    const num = audio ? "" : bareNumber(raw);
    if (num) {
      const { data: k } = await db.from("clients").select("client_name,followup_date,followup_time").eq("owner_id", uid).eq("phone", num).limit(1);
      return await finish("answered", k?.length ? `Yeh number *${k[0].client_name}* ka hai${k[0].followup_date ? `, follow-up ${k[0].followup_date} ${k[0].followup_time || ""}`.trimEnd() : ""}. Kya karna hai?` : `Number mil gaya (${num}), CRM mein nahi hai. Kis naam se save karun? Country aur follow-up bhi bata sakte hain.`);
    }
    const many = audio ? [] : bareNumbers(raw);
    if (many.length) {
      const { data: k } = await db.from("clients").select("client_name,phone").eq("owner_id", uid).in("phone", many);
      return await finish("answered", `${many.length} numbers mil gaye:\n${many.map((n) => `• +${n}${(k ?? []).find((c) => c.phone === n) ? ` (${(k ?? []).find((c) => c.phone === n)!.client_name})` : ", naya"}`).join("\n")}\n\nAb batayein kya karna hai, maslan "in sab ko Austria ka initial message kar do".`);
    }
    if (!audio && await quick(raw)) return;
    const saidBefore: string[] = [];
    let list = audio ? [] : readInitials(raw);
    if (!audio && !list.length) {
      const { data: b4 } = await db.from("wa_commands").select("body,reply").eq("owner_id", uid).lt("id", ins.data.id).gte("created_at", new Date(Date.now() - 20 * MIN).toISOString()).order("id", { ascending: false }).limit(1);
      const open = initialTitle(String(b4?.[0]?.body || "")), title = initialTitle(raw), pasted = title ? "" : pastedInitial(b4?.[0]?.reply, raw);
      // the title came alone just before: this message is its text, word for word
      if (open && /^✍️/.test(String(b4?.[0]?.reply || "")) && !title && raw.length >= 15 && !yesNo(raw)) list = [{ country: open, text: raw.slice(0, 4000), cut: raw.length > 4000 }];
      else if (pasted) list = [{ country: pasted, text: raw.slice(0, 4000), cut: raw.length > 4000 }];
      // right after a number the same words are an order for that number
      else if (title && !bareNumber(String(b4?.[0]?.body || "")) && !bareNumbers(String(b4?.[0]?.body || "")).length)
        return await finish("answered", `✍️ Theek hai, ab *${title}* ka poora initial message bhejein (WhatsApp mein / daba kar bhi chun sakte hain). Woh lafz ba lafz save hoga.`);
    }
    if (list.length) {
      const { data: cur, error } = await db.from("wa_settings").select("initial_messages").eq("user_id", uid).single();
      if (error) throw new Error(error.message);
      const old = cleanInitial(cur.initial_messages), low = (x: { country: string }) => x.country.toLowerCase(), names = new Set(list.map(low));
      const all = [...old.filter((m: { country: string }) => !names.has(low(m))), ...list.map((x: { country: string; text: string }) => ({ country: x.country, text: x.text }))];
      if (all.length > 40) return await finish("failed", "40 initial messages pehle se hain, aur jagah nahi.");
      const r = await db.from("wa_settings").update({ initial_messages: all }).eq("user_id", uid);
      if (r.error) throw new Error(r.error.message);
      s.initial_messages = all;
      const said = `${list.map((x: { country: string; text: string; cut: boolean }) => `✅ *${x.country}* ka initial message ${old.some((m: { country: string }) => low(m) === low(x)) ? "badal diya" : "save ho gaya"}:\n\n${x.text}${x.cut ? "\n\n⚠️ Message bohat lamba tha, 4000 harf ke baad kaat diya." : ""}`).join("\n\n———\n\n")}\n\nAb tak save hain: ${all.map((m: { country: string }) => m.country).join(", ")}`;
      // an order was waiting for exactly this message: it goes on now, he need not say it again
      const { data: w } = await db.from("wa_commands").select("id,body,reply").eq("owner_id", uid).eq("status", "asked").lt("id", ins.data.id).gte("created_at", new Date(Date.now() - 60 * MIN).toISOString()).order("id", { ascending: false }).limit(5);
      const wait = (w ?? []).find((x) => /ka initial message save nahi hai/.test(String(x.reply)) && list.some((c: { country: string }) => String(x.reply).toLowerCase().includes(low(c))));
      if (!wait || !ai.key) return await finish("answered", said);
      await db.from("wa_commands").update({ status: "answered" }).eq("id", wait.id);
      saidBefore.push(said);
      raw = String(wait.body);
    }
    if (!ai.key) return await finish("failed", "Gemini key nahi hai. FollowFK ki Settings mein daalein.");
    let sound: { mime: string; base64: string } | null = null;
    if (audio) {
      const m = await evo(s, "POST", `/chat/getBase64FromMediaMessage/${inst(s)}`, { message: d, convertToMp4: false }, 40_000);
      if (!m.base64) throw new Error("voice note could not be opened");
      if (String(m.base64).length > 18_000_000) return await finish("failed", "Voice note bohat lamba hai. Chhota bhejein.");
      sound = { mime: String(m.mimetype || audio.mimetype || "audio/ogg").split(";")[0], base64: String(m.base64) };
    }
    const thinking = think(s, ai, { raw, sound, cmdId: ins.data.id, deadline: t0 + 105_000 });
    if (sound && ai.groq && sound.base64.length < 400_000) {
      // a short voice note: its words are ready in a second or two; a simple question is then answered at once
      const bytes = Uint8Array.from(atob(sound.base64), (x) => x.charCodeAt(0));
      const words = await Promise.race([transcribeGroq(new Blob([bytes], { type: sound.mime }), ai.groq, 8_000, { lang: ai.tz === "Asia/Karachi" ? "ur" : "" }).catch(() => ""), thinking.then(() => "", () => "")]);
      if (words && await quick(String(words).replace(/\[[\d:]+\]/g, " ").replace(/\s+/g, " ").trim())) { thinking.catch(() => null); return; }
    }
    const { j, asked, clients, byId, slots, waiting } = await thinking;
    people = clients;
    const heard = { body: String(sound ? j.heard || "" : raw).slice(0, 4000) };

    // a plain yes or no to our own question is read by code: the model sometimes takes it for a new order
    const yn = asked ? yesNo(heard.body) : "";
    if (yn) j.intent = yn === "yes" ? "confirm" : "cancel";
    if (j.intent === "undo") return await finish("answered", await undoLast(s), heard);
    if (j.intent === "cancel") {
      if (asked) await db.from("wa_commands").update({ status: "answered", pending: null }).eq("id", asked.id);
      return await finish("answered", asked && Array.isArray(asked.pending?.updates) && asked.pending.extra === null ? "Theek hai, message nahi bheja." : "Theek hai, kuch nahi kiya.", heard);
    }
    let ups = (Array.isArray(j.updates) ? j.updates : []).slice(0, 40) as Array<Record<string, any>>;
    let set = j.settings as Record<string, any> | null;
    let extra = cleanExtra(j, { tz: ai.tz });
    const notes: string[] = [...saidBefore, ...String(j.cannot || "").trim() ? [`⚠️ Yeh hissa main nahi kar sakta: ${String(j.cannot).trim()}`] : []];
    const { data: last } = await db.from("wa_commands").select("body").eq("owner_id", uid).eq("kind", "text").lt("id", ins.data.id).gte("created_at", new Date(Date.now() - 20 * MIN).toISOString()).order("id", { ascending: false }).limit(6);
    if (ups.some((u) => u?.phone || u?.create)) {
      const { data: mine, error } = await db.from("wa_commands").select("body").eq("owner_id", uid).gte("created_at", new Date(Date.now() - 7 * 86400_000).toISOString()).order("id", { ascending: false }).limit(300);
      if (error) throw new Error(error.message);
      const c = checkNew(ups, [heard.body, raw, ...(mine ?? []).map((x) => String(x.body))]);
      ups = c.updates;
      if (!yn) notes.push(...c.problems); // a plain "haan" holds no new number: what the model copied there is not used anyway
      // he wants every new lead with a name in his phone too, without saying it each time
      if (!/\bsave\s+(mat|na|nahi|nahin)\b/i.test(`${heard.body} ${raw}`)) for (const u of ups) if (u?.create && String(u.create.name || "").trim() && !/^(lead|unknown)\b/i.test(String(u.create.name))) u.save_contact = true;
    }
    ups = frameAll(ups, frameOf(s)) as Array<Record<string, any>>;
    ups = fillNumber(ups, clients, (last ?? []).map((x) => bareNumber(x.body)));
    const ready = prepareNew(ups, clients, s.initial_messages ?? [], ai.tz);
    ups = ready.updates as Array<Record<string, any>>;
    notes.push(...await fillNotes(uid, ups, byId));
    if (ready.missing.length && j.intent !== "confirm") return await finish("asked", `${ready.missing.join(", ")} ka initial message save nahi hai, is liye abhi kuch nahi kiya.\nEk dafa aise bhejein:\n\n${ready.missing[0]} ka initial message: (yahan poora message)\n\nSave hote hi yeh kaam khud aage chal parega.${(s.initial_messages ?? []).length ? `\n\nSave hain: ${cleanInitial(s.initial_messages).map((m: { country: string }) => m.country).join(", ")}` : ""}`, heard);
    if (j.intent === "confirm") {
      // the stored order is carried out, not a new reading of it; it can be used once
      const { data: mine } = asked ? await db.from("wa_commands").update({ status: "answered", pending: null }).eq("id", asked.id).eq("status", "asked").select("id") : { data: null };
      if (!mine?.length) return await finish("asked", "Kis cheez ke liye haan? Dobara batayein.", heard);
      const more = yn ? [] : ups, plus = extra;
      ups = asked!.pending.updates; set = asked!.pending.settings; extra = asked!.pending.extra ?? cleanExtra({}, { tz: ai.tz });
      if (!yn) { // "haan, aur done bhi kar do": the added part was lost before
        const m = addToConfirmed(ups, more);
        const added = m.updates.filter((u: Record<string, any>) => u.added), doubt = added.length ? wrongClient(added, byId, heard.body) : "";
        ups = doubt || added.length > 5 ? m.updates.filter((u: Record<string, any>) => !u.added) : m.updates;
        if (ups.length < m.updates.length) notes.push("⚠️ Baqi clients wala hissa nahi kiya, woh alag se likhein.");
        if (m.left.length) notes.push(`⚠️ Naya ${m.left.join(" / ")} is haan mein shamil nahi kiya, woh alag se likhein.`);
        const key = (t: { at: string; kind: string }) => `${t.kind}|${new Date(t.at).getTime()}`, have = new Set(extra.tasks.map(key));
        const known = new Set(extra.remember.map((x: { body: string }) => x.body));
        extra = { ...extra, tasks: [...extra.tasks, ...plus.tasks.filter((t) => !have.has(key(t)))], remember: [...extra.remember, ...plus.remember.filter((x) => !known.has(x.body))] };
      }
    } else {
      if (j.intent === "question" && j.answer) return await finish("answered", String(j.answer), heard);
      const hasSet = set && typeof set === "object" && (Object.keys(cleanSettings(set)).length || set.add_message || set.remove_message);
      if (j.intent !== "update" || (!ups.length && !hasSet && !hasExtra(extra))) return await finish("asked", String(j.ask || j.answer || notes[0] || "Samajh nahi aaya. Client ka naam aur kaam dobara batayein."), heard);
      // the model sometimes adds a line without a client: it is left out, not shown as "?"
      const real = ups.filter((u) => byId.has(Number(u.client_id)) || (!u.client_id && String(u.create?.name || "").trim()));
      if (real.length && real.length < ups.length) { notes.push(`⚠️ ${ups.length - real.length} naam CRM mein nahi mila, woh chhor diya.`); ups = real; }
      if (notes.length && !hasSet && !hasExtra(extra) && !splitOrder(ups, null).now.length && !splitOrder(ups, null).later.length) return await finish("answered", notes.join("\n\n"), heard);
      const noTime = askTime(ups, byId, { tz: ai.tz });
      if (noTime) return await finish("asked", noTime, heard);
      // the model sometimes picks another client when the name is not in the CRM: code compares the names
      const latin = !sound && /[a-z]{2}/i.test(raw) ? raw : String(j.heard || raw);
      // "kal 11 baje" right after our question is about the client of that question
      const same = new Set(((asked?.pending?.updates ?? []) as Array<Record<string, any>>).map((u) => Number(u.client_id)));
      const doubt = wrongClient(ups.filter((u) => !same.has(Number(u.client_id))), byId, latin);
      notes.push(...lateNotes(ups, byId, ai.tz));
      const c1 = confirmText(ups, set, byId, ai.tz, !!doubt);
      if (c1 && !doubt) {
        // only what goes to a client waits for his yes; the rest is done now
        const part = splitOrder(ups, set);
        const hasNow = part.now.length || (part.nowSet && (Object.keys(cleanSettings(part.nowSet)).length || part.nowSet.add_message || part.nowSet.remove_message)) || hasExtra(extra);
        const did = hasNow ? await carryOut(s, ai.tz, slots, clients, waiting, part.now, part.nowSet, ins.data.id) : { changes: [], out: [] };
        if (hasNow) await carryExtra(s, ai, extra, did.changes, did.out, new Map(clients.map((c) => [c.id, c])));
        const later = part.later.map(({ from, ...u }: Record<string, any>) => ({ ...u, client_id: from >= 0 ? part.now[from].client_id : u.client_id })).filter((u: Record<string, any>) => u.client_id);
        const fresh = new Map(clients.map((c) => [c.id, c]));
        const ask = confirmText(later, part.laterSet, fresh, ai.tz);
        const more = { ...heard, changes: did.changes };
        if (!ask) return await finish(did.changes.length ? "done" : "answered", [...did.out, ...notes].join("\n\n") || "Kuch badalne ko nahi tha.", more);
        return await finish("asked", `${[...did.out, ...notes, ask, twinNote(later, fresh)].filter(Boolean).join("\n\n")}\n\nBhej dun? *haan* ya *nahi* likhein.${later.some((u: Record<string, any>) => u.message?.text) ? " Waqt ya alfaaz badalne hon to woh likh dein." : ""}`, { ...more, pending: { updates: later, settings: part.laterSet, extra: null } });
      }
      const q = doubt ? [doubt, c1, twinNote(ups, byId), ...notes].filter(Boolean).join("\n\n") : "";
      if (q) return await finish("asked", `${q}\n\nKar dun? *haan* ya *nahi* likhein.${ups.some((u) => u.message?.text) ? " Waqt ya alfaaz badalne hon to woh likh dein." : ""}`, { ...heard, pending: { updates: ups, settings: set, extra } });
    }
    const { changes, out } = await carryOut(s, ai.tz, slots, clients, waiting, ups, set, ins.data.id);
    await carryExtra(s, ai, extra, changes, out, new Map(clients.map((c) => [c.id, c])));
    if (j.intent === "update" && String(j.answer || "").trim()) out.push(String(j.answer).trim());
    out.push(...notes);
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
        .in("status", ["sending", "sent"]).eq("body", text.slice(0, NOTES_MAX)).gte("updated_at", new Date(Date.now() - 5 * MIN).toISOString()).limit(1);
      if (mine?.length) continue;
    }
    const ts = Number(d.messageTimestamp?.low ?? d.messageTimestamp) || 0;
    const when = new Date(ts ? Math.min(ts * 1000, Date.now()) : Date.now()).toISOString(); // a wrong phone clock never lands in the future
    await db.from("wa_messages").insert({
      owner_id: s.user_id, client_id: clientId, phone, jid, direction: fromMe ? "out" : "in", kind: "chat",
      status: fromMe ? "sent" : "received", body: text.slice(0, NOTES_MAX), evo_id: evoId, analyzed: fromMe,
      sent_at: when, created_at: when,
    });
    // a client's reply (or the consultant writing by hand) cancels anything queued for this client
    await db.from("wa_messages").update({ status: "cancelled", error: fromMe ? "You wrote to the client yourself" : "Client replied on WhatsApp", updated_at: new Date().toISOString() })
      .eq("client_id", clientId).neq("kind", "test").in("status", ["draft", "scheduled"])
      .or("kind.eq.followup,for_followup_at.is.null"); // a message he ordered for a fixed time still goes out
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
  S0.rules = await messageRules(S0.user_id);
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
      const planned = S0.enabled ? await plan(S0, ai, Date.now() + 60_000, true) : 0;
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

/** For tests (cron secret only): what the assistant would do with these words. Nothing is saved or sent. */
async function tryOut(body: Record<string, any>) {
  try {
    const { data: all } = await db.from("wa_settings").select("*").neq("evo_url", "").limit(1);
    const s = all?.[0] as S | undefined;
    if (!s) return { error: "no account" };
    const ai = await settingsFor(s.user_id);
    if (!ai.admin) return { error: "no admin" };
    const t0 = Date.now();
    const { j, clients, byId } = await think(s, ai, { raw: String(body.text || ""), sound: null, cmdId: null, deadline: t0 + 100_000, test: { history: Array.isArray(body.history) ? body.history : undefined, asked: body.asked === true } });
    const ups = (Array.isArray(j.updates) ? j.updates : []) as Array<Record<string, any>>;
    const fixed = checkNew(frameAll(ups, frameOf(s)), [String(body.text || ""), ...(Array.isArray(body.history) ? body.history.map((h: any) => String(h.body)) : [])]);
    ups.splice(0, ups.length, ...(fixed.updates as Array<Record<string, any>>));
    const notes = [...fixed.problems, ...await fillNotes(s.user_id, ups, byId)];
    const extra = cleanExtra(j, { tz: ai.tz });
    notes.push(...lateNotes(ups, byId, ai.tz));
    return { ms: Date.now() - t0, intent: j.intent, answer: fullNumbers(String(j.answer || ""), clients), ask: j.ask, cannot: j.cannot, updates: ups, extra, notes, confirm: confirmText(ups, null, byId, ai.tz), twins: twinNote(ups, byId) };
  } catch (e) { return { error: (e as Error).message }; }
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
    if (body.action === "try") return Response.json(await tryOut(body));
    // @ts-ignore EdgeRuntime is provided by Supabase
    EdgeRuntime.waitUntil(cron().then((r) => console.log("wa-agent", JSON.stringify(r))).catch((e) => console.error(e)));
    return Response.json({ started: true });
  }
  const res = await appAction(req, body);
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
});
