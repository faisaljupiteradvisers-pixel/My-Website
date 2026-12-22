// WhatsApp assistant: the pure part (no database, no network), so it can be tested on its own.
import { normalizePhone, zonedToDate } from "./ai-core.js";

export const MARK = "🤖"; // every answer starts with this; messages that start with it are never read as commands

const digits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");

/** Only the "Message yourself" chat of the linked number: written by the user, to the user. */
export function isSelfChat(d, ownerJid) {
  const key = (d && d.key) || {};
  const own = digits(ownerJid);
  if (!key.fromMe || !own) return false;
  return [key.remoteJid, key.remoteJidAlt].some((j) => /@(s\.whatsapp\.net|c\.us)$/.test(String(j || "")) && digits(j) === own);
}

export function assistantPrompt({ now, calendar, clients, calls, processing, chats, history, slots, text, voice, drafts = [], settings = null, pending = "", details = "" }) {
  return `You are the personal CRM assistant of a visa consultant. He sends you a WhatsApp ${voice ? "VOICE NOTE (attached audio)" : "message"}, mostly in Roman Urdu / Urdu / Punjabi / English mix. Work out which CRM changes he wants.

NOW: ${now}
CALENDAR:
${calendar}

CLIENTS (id | saved name | last 4 digits | country | status | current follow-up | webinar):
${clients.map((c) => `${c.id} | ${c.client_name} | ${/^\d/.test(c.phone) ? c.phone.slice(-4) : "no number"} | ${c.visa_country || "-"} | ${c.status} | ${c.followup_date || "-"} ${c.followup_time || ""} | ${c.webinar_slot || "-"}`).join("\n")}

LATEST CALLS (newest first):
${calls.map((c) => `${c.when} | client id ${c.client_id ?? "?"} | ${c.name}`).join("\n") || "(none)"}${processing ? "\n(another recent call is still being processed and is NOT in this list)" : ""}

LATEST WHATSAPP CHATS WITH CLIENTS (newest first):
${chats.map((c) => `${c.when} | client id ${c.client_id} | ${c.name}`).join("\n") || "(none)"}

WHATSAPP MESSAGES WAITING (client id | state | text):
${drafts.map((m) => `${m.client_id} | ${m.status === "draft" ? "draft, not approved" : "approved, will be sent"} | ${String(m.body).replace(/\s+/g, " ").slice(0, 160)}`).join("\n") || "(none)"}
${settings ? `\nFOLLOW-UP AGENT SETTINGS: ${settings}\n` : ""}${details ? `\nDETAILS YOU ASKED FOR:\n${details}\n` : ""}
EARLIER IN THIS CHAT (oldest first):
${history.map((h) => `HE: ${h.body}\nYOU: ${h.reply}`).join("\n") || "(none)"}

${pending ? `YOU JUST ASKED HIM TO CONFIRM THIS (not done yet):\n${pending}\n\n` : ""}${voice ? "THE COMMAND IS THE ATTACHED AUDIO." : `THE COMMAND:\n${text}`}

Answer JSON only:
{
 "heard": "what he said, in Roman Urdu",
 "intent": "update | confirm | cancel | undo | question | lookup | unclear",
 "updates": [{
   "client_id": 123,
   "create": null,
   "note": "one short line for the CRM notes with the facts he gave, or empty",
   "followup": {"date": "YYYY-MM-DD", "time": "h:mm AM/PM"},
   "webinar": {"date": "YYYY-MM-DD", "time": "h:mm AM/PM"},
   "office_visit": null,
   "lead_quality": "",
   "status": "",
   "name": "", "phone": "", "country": "",
   "clear_webinar": false,
   "followup_done": false,
   "message": {"text": "...", "send": "keep | approve | now"},
   "waiting_message": "",
   "delete": false
 }],
 "settings": null,
 "lookup": [],
 "ask": "",
 "answer": ""
}
RULES
- Use null / "" for everything he did not ask for. Never invent facts, dates or changes.
- note: only what was said or happened with the client ("Documents ready hain"). Never describe the CRM change itself (no "follow-up rescheduled", "country updated"); then note is "".
- client_id must come from the CLIENTS list. Match names by sound (Osama = Usama). Saved names contain tags (country, date); ignore them. If he gives the last digits, use them.
- If two or more clients fit, or none fits, do NOT guess: updates = [], intent "unclear", and "ask" is a short Roman Urdu question that lists the possible names with their last 4 digits.
- "the one I just spoke to" (abhi jis se baat hui) = the newest entry of LATEST CALLS or LATEST WHATSAPP CHATS, only if it is less than 2 hours old${processing ? ". A call is still being processed, so the newest entry may be the wrong person: ask for the name" : ""}. Otherwise ask for the name.
- If he answers your earlier question ("haan", "doosra wala"), combine it with EARLIER IN THIS CHAT.
- create is only for when he clearly says to add a NEW client: {"name": "...", "phone": "", "country": ""} and client_id null.
- Day without a time: 11:00 AM. "shaam" 6:00 PM. A follow-up is never in the past.
- webinar times are ${slots.length ? `only: ${slots.join(", ")}. If he names another time, ask which one` : "free"}. Use "webinar" for a webinar; do not repeat it as followup.
- status "Done" only if he says the case is finished / the client is not interested / stop following up.
- name / phone / country: only when he wants that saved value changed.
- followup_done: true when he says a follow-up is finished but the case goes on (the CRM then moves to its next planned step).
- message: a WhatsApp message to that client. If he dictates the wording, keep his wording and language and fix only spelling; if he only says what it should be about, write 2-4 short, warm, professional English sentences from the facts you have. Never invent facts. send = "keep" (default: stored for the client's follow-up), "approve" only if he says it may go out at the follow-up time without checking, "now" only if he says to send it right now.
- waiting_message: "approve" or "skip" for a message in WHATSAPP MESSAGES WAITING. To change its text use "message".
- delete: true only if he clearly says to delete the client from the CRM.
- Bulk orders ("kal ke saare follow-ups parson kar do"): one update per matching client, at most 40.
- settings: null, or only the values he wants changed: {"enabled": true/false, "mode": "draft|auto", "daily_cap": 8, "start_hour": 10, "end_hour": 19, "add_message": "a new text for his own standard follow-up messages; {name} and {country} are placeholders"}. With settings only, intent is "update" and updates is [].
- confirm / cancel: only as his answer to YOU JUST ASKED HIM TO CONFIRM THIS. If he changes something instead, send the full corrected updates with intent "update".
- lookup: ${details ? "not allowed any more; answer with what you have" : 'if you need full notes, call notes or the chat of a client to answer or to write a good message, use intent "lookup" with up to 5 client ids in "lookup"; you are then asked again with the details'}.
- You control clients, notes, follow-ups, webinars, messages and the settings above. For anything else (payments, keys, other users) say in "answer" that it is done on the website, intent "question".
- undo: he wants the last change taken back.
- question: he only asks something the lists above can answer (e.g. whose follow-up is tomorrow): put a short Roman Urdu answer in "answer".`;
}

const TIME = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i;
function when(x, tz) {
  const m = String((x && x.time) || "").trim().match(TIME);
  if (!m || +m[1] < 1 || +m[1] > 12 || +m[2] > 59) return null;
  const time = `${+m[1]}:${m[2]} ${m[3].toUpperCase()}`;
  const date = String(x.date || "").trim();
  const at = zonedToDate(date, time, tz);
  return at && !Number.isNaN(at.getTime()) ? { date, time, at } : null;
}
function minus5(w, tz) {
  const at = new Date(w.at.getTime() - 5 * 60000);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
  return { at, date: `${p.year}-${p.month}-${p.day}`, time: `${+p.hour}:${p.minute} ${p.dayPeriod.toUpperCase()}` };
}
const pretty = (w, tz) => `${new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(w.at)}, ${w.time}`;

/** One update -> the client columns to write + the lines to show him. Old notes are never removed. */
export function planUpdate(u, c, { tz, slots = [], now = Date.now() }) {
  const fields = {}, lines = [], problems = [];
  const good = (x, label) => {
    if (!x) return null;
    const w = when(x, tz);
    if (!w) { problems.push(`${label}: tareekh ya waqt samajh nahi aaya`); return null; }
    if (w.at.getTime() < now || w.at.getTime() > now + 400 * 86400000) { problems.push(`${label}: ${pretty(w, tz)} guzar chuka hai ya bohat door hai`); return null; }
    return w;
  };
  const web = good(u.webinar, "Webinar");
  const fu = good(u.followup, "Follow-up");
  const steps = [];
  if (web) {
    if (slots.length && !slots.includes(web.time)) problems.push(`Webinar ka waqt ${web.time} aap ke slots mein nahi (${slots.join(", ")})`);
    else {
      fields.webinar_slot = web.time;
      const first = minus5(web, tz);
      steps.push({ ...(first.at.getTime() > now ? first : web), action: `Webinar ${web.time}: send the join link` });
      lines.push(`Webinar: ${pretty(web, tz)}`);
    }
  }
  if (fu) { steps.push({ ...fu, action: "Follow-up" }); lines.push(`Follow-up: ${pretty(fu, tz)}`); }
  if (steps.length) {
    steps.sort((a, b) => a.at - b.at);
    const [a, ...rest] = steps;
    Object.assign(fields, { followup_date: a.date, followup_time: a.time, followup_at: a.at.toISOString(), notified_for_at: null, pushed_for_at: null, status: "Pending" });
    if (rest.length) fields.chained_next_steps = [...rest.map((s) => ({ date: s.date, time: s.time, action: s.action, note: "", source: "client", whatsapp_msg: "" })), ...(Array.isArray(c.chained_next_steps) ? c.chained_next_steps : [])];
  }
  if (typeof u.office_visit === "boolean") { fields.is_office_visit = u.office_visit; lines.push(`Office visit: ${u.office_visit ? "haan" : "nahi"}`); }
  if (["Hot", "Good", "Average", "Cold"].includes(u.lead_quality)) { fields.lead_quality = u.lead_quality; lines.push(`Lead: ${u.lead_quality}`); }
  if (u.status === "Done" && !steps.length) { fields.status = "Done"; lines.push("Status: Done"); }
  const text = (v, max) => String(v || "").replace(/\s+/g, " ").trim().slice(0, max);
  if (text(u.name, 120) && c.id) { fields.client_name = text(u.name, 120); lines.push(`Naam: ${fields.client_name}`); }
  if (text(u.country, 80) && c.id) { fields.visa_country = text(u.country, 80); lines.push(`Country: ${fields.visa_country}`); }
  if (u.phone && c.id) {
    const p = normalizePhone(u.phone);
    if (p) { fields.phone = p; lines.push(`Number: ${p}`); } else problems.push("Number sahi nahi lag raha");
  }
  if (u.clear_webinar === true && !fields.webinar_slot) { fields.webinar_slot = ""; lines.push("Webinar hata diya"); }
  const note = String(u.note || "").replace(/\s+/g, " ").trim().slice(0, 600);
  if (note) {
    const day = new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "2-digit", month: "short" }).format(new Date(now));
    fields.discussion_notes = `[${day}] ${note}\n${String(c.discussion_notes || "")}`.trim();
    lines.push(`Note: ${note}`);
  }
  return { fields, lines, problems };
}

/** Undo only if nothing else touched those columns since. */
export function canUndo(change, current) {
  const same = (a, b) => {
    if (a && b && typeof a === "string" && typeof b === "string" && /^\d{4}-\d\d-\d\dT/.test(a)) return new Date(a).getTime() === new Date(b).getTime();
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  };
  // the reminder engine fills these two by itself
  return !!current && Object.keys(change.after).filter((k) => !["notified_for_at", "pushed_for_at"].includes(k)).every((k) => same(change.after[k], current[k]));
}

/** What must be confirmed first ("" = nothing): sending right now, deleting, many clients at once, automatic mode. */
export function confirmText(updates, settings, byId) {
  const who = (u) => { const c = byId.get(Number(u.client_id)); return c ? `${c.client_name}${/^\d/.test(c.phone || "") ? ` (…${c.phone.slice(-4)})` : ""}` : "?"; };
  const out = [];
  for (const u of updates) {
    if (u.delete === true) out.push(`🗑 ${who(u)} ko CRM se delete karna`);
    if (u.message && u.message.send === "now" && u.message.text) out.push(`📤 ${who(u)} ko abhi bhejna:\n"${String(u.message.text).trim()}"`);
  }
  const ok = updates.filter((u) => u.waiting_message === "approve" || (u.message && u.message.send === "approve"));
  if (ok.length > 1) out.push(`${ok.length} messages approve karna: ${ok.map(who).join(", ")}`);
  if (!out.length && updates.length > 5) out.push(`${updates.length} clients badalna: ${updates.map(who).join(", ")}`);
  if (settings && settings.mode === "auto") out.push("Automatic mode: messages aap se pooche baghair jayenge");
  return out.join("\n");
}

export function cleanSettings(x) {
  const out = {};
  if (!x || typeof x !== "object") return out;
  const n = (v, a, b) => typeof v === "number" && Number.isInteger(v) && v >= a && v <= b;
  if (typeof x.enabled === "boolean") out.enabled = x.enabled;
  if (x.mode === "draft" || x.mode === "auto") out.mode = x.mode;
  if (n(x.daily_cap, 1, 60)) out.daily_cap = x.daily_cap;
  if (n(x.start_hour, 0, 23)) out.start_hour = x.start_hour;
  if (n(x.end_hour, 1, 24)) out.end_hour = x.end_hour;
  return out;
}
