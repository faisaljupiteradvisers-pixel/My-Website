// FollowFK AI core: the ONE place that turns a call recording into CRM notes.
// Used by the web app (browser) and by the cloud Edge Function "process-calls"
// (Deno), so every recorder (web, phone, PC) gives the same notes.
// No DOM here: only fetch, Intl and plain JS.

export const DEFAULT_MODEL = "gemini-3.5-flash";
export const FALLBACK_MODEL = "gemini-3.5-flash-lite";
export const INLINE_LIMIT = 15 * 1024 * 1024;

// ---------- phone & time helpers ----------
export function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D+/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("03")) return "92" + d.slice(1);
  if (d.length === 10 && d.startsWith("3")) return "92" + d;
  return d.length >= 9 && d.length <= 15 ? d : "";
}

function tzOffsetMs(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** "2026-12-14" + "3:00 PM" in tz -> Date (UTC instant), or null */
export function zonedToDate(dateStr, time12, tz) {
  const m = String(time12 || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])$/);
  const dm = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m || !dm) return null;
  let h = +m[1] % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  const guess = new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3], h, +(m[2] || 0)));
  return new Date(guess.getTime() - tzOffsetMs(guess, tz));
}

function calendar(tz) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" });
  const lines = [];
  for (let i = 0; i < 14; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(Date.now() + i * 86400000)).map((x) => [x.type, x.value]));
    lines.push(`${p.year}-${p.month}-${p.day} (${p.weekday})${i === 0 ? " = TODAY / aaj" : i === 1 ? " = TOMORROW / kal" : i === 2 ? " = parson" : ""}`);
  }
  return lines.join("\n");
}

// ---------- prompt ----------
export function buildPrompt({ mode, me, company, tz, slots, clientHint, recordedAt }) {
  const when = recordedAt ? new Date(recordedAt) : new Date();
  const now = new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(new Date());
  const callTime = new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(when);
  const who = `${me || "the consultant"}${company ? ` from ${company}` : ""}`;
  const audioNote = mode === "file"
    ? `This is a recorded phone/WhatsApp call from a recording file. It may be stereo (LEFT = consultant, RIGHT = client) or a single mixed channel. Decide who is "Me" (${who}, the consultant) and who is "Client" from the voices and the content.`
    : mode === "pc"
    ? `The audio is STEREO: LEFT channel = "Me" (${who}, the consultant's microphone); RIGHT channel = "Client" (the other person, heard through the computer). Use the channels to decide who is speaking.`
    : `The audio is from ONE microphone. It is either a phone call on speaker (both voices) or a short voice note in which ${who} describes a call that just happened. If it is a voice note, write the notes from what is described and put the note itself in "conversation" as "Me:" lines.`;
  const webinar = slots && slots.length
    ? `The consultant runs webinars at: ${slots.join(", ")}. If one is agreed, set "webinar_time" to that exact slot, add a follow-up step 5 minutes before it, then a post-webinar follow-up step (agreed time, or next day 10:00 AM).`
    : `If a webinar/online session is agreed, set "webinar_time" to its time.`;
  return `You are an expert CRM assistant for a visa / immigration consultant: ${who}.
Current local date & time: ${now} (${tz}).
${Math.abs(Date.now() - when.getTime()) > 30 * 60000 ? `This call took place on: ${callTime}. Resolve 'aaj', 'kal' etc. relative to THE CALL DATE, and never schedule a follow-up in the past: if an agreed time has already passed, use the next sensible time from now.\n` : ""}Calendar (convert 'aaj', 'kal', 'parson', weekday names, 'next week' to exact dates):
${calendar(tz)}
${clientHint ? `The consultant's phone says this call was with: ${clientHint}\n` : ""}
${audioNote}
The conversation is usually in Urdu / Punjabi / English mix. Transcribe it in natural Roman Urdu exactly as spoken (no translation).
Long calls: put every important fact in crm_notes, but keep "conversation" to at most 250 turns: for calls over about 20 minutes, keep the key exchanges (requirements, numbers, objections, agreed next steps) and drop small talk and repeats. Always finish the JSON.

Return ONLY valid JSON with these keys:
{
  "is_meaningful_call": true,               // false only if unanswered / silence / no real conversation
  "client_name": "",                        // exact client name if spoken (never the consultant's name)
  "phone": "",                              // only if a phone number was spoken
  "visa_country": "",                       // country / visa program discussed
  "lead_quality": "Hot|Good|Average|Cold",
  "summary": "",                            // one line, Roman Urdu, max 110 characters
  "conversation": [ { "speaker": "Me|Client", "text": "" } ],
  "crm_notes": "",                          // see format A
  "call_assessment": "",                    // see format B
  "followup_chain": [ { "followup_date": "YYYY-MM-DD", "followup_time": "h:mm AM", "source": "client|crm", "followup_action": "", "note": "", "whatsapp_msg": "" } ],
  "webinar_time": ""
}

Follow-up rules (act like a careful personal assistant who listened to the whole call):
1. "source":"client" steps: EVERY date, day or time the client or the consultant mentioned for something to happen ("2 din baad call karein", "Friday ko documents bhejunga", "salary aane par 10 tareekh ko payment", "kal shaam CV bhejna", "agle hafte office aaunga") becomes its OWN step on that exact date/time. If only a day was said, pick a sensible time that day (11:00 AM; evening = 6:00 PM). Use the FINAL agreed time (ignore proposed-then-rejected times). Also add consultant promises ("main aap ko fees ki detail bhejta hun") with a time soon after the call.
2. "source":"crm" step: the consultant's own sales follow-up strategy for this lead (e.g. a check-in call the next day for Hot/Good leads, 2-3 days for Average) — add one only if no client step already covers that period.
3. Never put a step in the past. Times are 12-hour like "3:00 PM". If the client clearly refused, use an empty chain and "Cold".
4. "followup_action": short English title (4-8 words), e.g. "Collect documents from client". "note": 1-2 English sentences on exactly what to do and the context from the call so the consultant remembers (who said what, amounts, documents). "whatsapp_msg": a short (max 115 chars) natural Roman Urdu message from the consultant to the client for that step.
Sort all steps by date/time. ${webinar}

FORMAT A — "crm_notes" (English, never invent anything; use \\n line breaks):
Client Profile & Call Update – [Country & Visa Program]

Client Name: [name]
[Only fields actually mentioned:] Education: / Work Experience: / Occupation / Business: / Marital Status: / Travel History: / Location: / Countries of Interest: / Visa Preference:

Discussion Summary:

[2-4 first-person paragraphs: "Had a detailed discussion with the client...", "I explained...", "The client mentioned..."]

Current Status: [stage]

Agreed Next Steps:
• [date, time – what will happen – who asked for it] (one line per follow-up step, same as followup_chain)

FORMAT B — "call_assessment" (English):
Call Rating: X/10
[1-line reason]

Client Objections:
• [objection]

Client Interest & Direction:
[1-2 sentences]

Key Passing Statements / Buying Signals:
• [signal]

Next Best Action & Objection Handling:
[2-4 sentences]`;
}

// ---------- Gemini ----------
async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function aiError(code, message) { return Object.assign(new Error(message), { code }); }

async function uploadToGemini(blob, key) {
  const mime = (blob.type || "audio/webm").split(";")[0];
  const start = await fetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(blob.size),
      "X-Goog-Upload-Header-Content-Type": mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "followfk-call" } }),
  });
  const upUrl = start.headers.get("x-goog-upload-url");
  if (start.status === 400 || start.status === 403) throw aiError("key", `Gemini did not accept your key (HTTP ${start.status}).`);
  if (!start.ok || !upUrl) throw aiError("net", `Gemini file upload could not start (HTTP ${start.status}).`);
  const up = await fetch(upUrl, { method: "POST", headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" }, body: blob });
  const j = await up.json().catch(() => ({}));
  let file = j.file;
  if (!up.ok || !file) throw aiError("net", `Gemini file upload failed (HTTP ${up.status}).`);
  for (let i = 0; i < 60 && file.state === "PROCESSING"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    file = await (await fetch(`https://generativelanguage.googleapis.com/v1beta/${file.name}`, { headers: { "x-goog-api-key": key } })).json();
  }
  if (file.state && file.state !== "ACTIVE") throw aiError("audio", "Gemini could not process this audio file.");
  return { file_data: { mime_type: mime, file_uri: file.uri } };
}

/** Sends the audio to Gemini with the user's own key; returns the parsed JSON. Errors carry .code: nokey | key | quota | audio | net */
export async function analyzeCall(blob, { key, model, timeoutMs = 170000, compact = false, ...promptOpts }) {
  if (!key) throw aiError("nokey", "Add your Gemini key in Settings first.");
  const audioPart = blob.size > INLINE_LIMIT
    ? await uploadToGemini(blob, key)
    : { inline_data: { mime_type: (blob.type || "audio/webm").split(";")[0], data: await toBase64(blob) } };
  // short = true after a reply was cut off (very long call): ask for a compact transcript, the notes stay complete
  const makeBody = (short) => JSON.stringify({
    contents: [{ parts: [{ text: buildPrompt(promptOpts) + (short ? "\nIMPORTANT: this call is very long. Keep \"conversation\" to at most 60 short key turns so the JSON stays complete." : "") }, audioPart] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2, maxOutputTokens: 32768 },
  });
  let short = compact;
  // The chosen model first; if Google says it is busy / over its limit / too slow, the light model takes over.
  const models = [...new Set([model || DEFAULT_MODEL, FALLBACK_MODEL])];
  let lastErr;
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let r, j;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: makeBody(short),
          signal: AbortSignal.timeout(timeoutMs),
        });
        j = await r.json().catch(() => ({}));
      } catch (e) {
        lastErr = aiError("net", /timeout|abort/i.test(String(e && (e.name || e.message))) ? "Gemini took too long to answer." : "Could not reach Gemini: " + (e && e.message));
        if (/too long/.test(lastErr.message)) break; // slow model: go to the next one
        await new Promise((res) => setTimeout(res, 2500));
        continue;
      }
      if (r.ok) {
        const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || "").join("") || "";
        try { return JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")); }
        catch (_) { lastErr = aiError("net", "The AI reply could not be read."); short = true; continue; } // cut off: retry asking for less
      }
      const msg = (j.error && j.error.message) || `HTTP ${r.status}`;
      if (r.status === 400 && /audio|file|media|mime|unsupported/i.test(msg) && !/api key/i.test(msg)) throw aiError("audio", "Gemini could not read this audio: " + msg);
      if (r.status === 400 || r.status === 401 || r.status === 403) throw aiError("key", "Gemini did not accept the request: " + msg);
      if (r.status === 404) { lastErr = aiError("key", `The Gemini model "${m}" is not available for your key.`); break; }
      if (r.status === 429) { lastErr = aiError("quota", "Your Gemini key's limit is used up for now."); break; }
      lastErr = aiError("net", r.status === 503 ? "Gemini is busy right now (high demand)." : "Gemini error: " + msg);
      await new Promise((res) => setTimeout(res, 2500));
    }
  }
  throw lastErr;
}

/** Turns the AI JSON into the text formats the CRM stores. */
export function formatResult(ai) {
  const conv = Array.isArray(ai.conversation)
    ? ai.conversation.map((t) => `${/^me$/i.test(t.speaker) ? "Me" : "Client"}: ${String(t.text || "").trim()}`).filter((l) => l.length > 8).join("\n")
    : String(ai.conversation || "");
  const chain = (Array.isArray(ai.followup_chain) ? ai.followup_chain : [])
    .map((s) => ({ date: String(s.followup_date || "").trim(), time: String(s.followup_time || "").trim(), action: String(s.followup_action || "").trim(), note: String(s.note || "").trim(), source: s.source === "client" ? "client" : "crm", whatsapp_msg: String(s.whatsapp_msg || "").trim() }))
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s.date) && /^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(s.time))
    .sort((a, b) => (a.date + to24(a.time)).localeCompare(b.date + to24(b.time)));
  const q = String(ai.lead_quality || "").trim();
  return {
    meaningful: ai.is_meaningful_call !== false,
    client_name: String(ai.client_name || "").trim(),
    phone: String(ai.phone || "").trim(),
    visa_country: String(ai.visa_country || "").trim(),
    lead_quality: ["Hot", "Good", "Average", "Cold"].includes(q) ? q : "",
    summary: String(ai.summary || "").trim(),
    conversation: conv,
    crm_notes: String(ai.crm_notes || "").trim(),
    ai_assessment: String(ai.call_assessment || "").trim(),
    chain,
    webinar_time: String(ai.webinar_time || "").trim(),
  };
}

function to24(t) {
  const m = String(t).match(/^(\d{1,2}):(\d{2})\s?(AM|PM)$/i);
  if (!m) return "99:99";
  const h = (+m[1] % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  return String(h).padStart(2, "0") + ":" + m[2];
}

// ---------- what to save ----------
function followupFields(dateStr, time12, tz) {
  const at = zonedToDate(dateStr, time12, tz);
  return { followup_date: dateStr, followup_time: time12, followup_at: at ? at.toISOString() : null, notified_for_at: null, status: "Pending" };
}

/**
 * Decides how a call result changes the CRM. Pure: the caller does the writes.
 * r       : formatResult() output, or {} when the AI failed
 * typed   : { name, phone } the user (or the phone's contact list) gave; wins over the AI
 * clients : the user's existing clients (at least id, phone, client_name, discussion_notes, visa_country, lead_quality)
 * pinned  : a client the user picked explicitly (or null)
 * Returns { target (existing client or null), fields (update / insert), insert (true = new client) }
 */
export function planSave({ r = {}, typed = null, clients = [], pinned = null, tz, slots = [] }) {
  r = { ...r };
  if (typed && typed.name) r.client_name = typed.name;
  if (typed && typed.phone) r.phone = typed.phone;
  const phone = normalizePhone(r.phone);
  const nameKey = (r.client_name || "").trim().toLowerCase();
  const target = pinned
    || (phone && clients.find((c) => c.phone === phone))
    || (nameKey && clients.find((c) => (c.client_name || "").trim().toLowerCase() === nameKey))
    || null;
  const stamp = new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date());
  const name = r.client_name || (target && target.client_name) || `Unknown caller (${stamp})`;
  const fields = {};
  if (r.visa_country) fields.visa_country = r.visa_country;
  if (r.lead_quality) fields.lead_quality = r.lead_quality;
  if (r.summary) {
    const prev = String((target && target.discussion_notes) || "").trim();
    fields.discussion_notes = (prev && !prev.includes(r.summary) ? `${r.summary}\n---\n${prev}` : r.summary).slice(0, 4000);
  }
  // never schedule into the past (e.g. an old recording processed late)
  const chain = (r.chain || []).filter((s) => { const at = zonedToDate(s.date, s.time, tz); return at && at.getTime() > Date.now() - 60000; });
  if (chain.length) {
    const [first, ...rest] = chain;
    Object.assign(fields, followupFields(first.date, first.time, tz), {
      whatsapp_msg: first.whatsapp_msg || "",
      chained_next_steps: rest.map((s) => ({ date: s.date, time: s.time, action: s.action, note: s.note, source: s.source, whatsapp_msg: s.whatsapp_msg })),
    });
    const label = [first.action, first.note].filter(Boolean).join(" — ");
    if (label) fields.discussion_notes = `[Next Step] ${label}\n---\n${fields.discussion_notes || ""}`.slice(0, 4000);
  }
  if (r.webinar_time && slots.includes(r.webinar_time)) fields.webinar_slot = r.webinar_time;

  if (target) {
    if (!target.client_name || /^Unknown caller/.test(target.client_name)) fields.client_name = name;
    if (phone && !String(target.phone || "").match(/^\d/)) fields.phone = phone; // link an unlinked client
    return { target, fields, insert: false, name };
  }
  const newPhone = phone || `unlinked_${(r.client_name || "call").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 30)}_${Date.now().toString(36)}`;
  return { target: null, fields: { phone: newPhone, client_name: name, status: "Pending", ...fields }, insert: true, name };
}

/** The call_logs row for a processed call. */
export function callRow({ r = {}, client, name, seconds, when, recordingId }) {
  return {
    client_phone: client.phone,
    client_name: client.client_name || name,
    call_date: new Date(when || Date.now() - (seconds || 0) * 1000).toISOString(),
    duration_sec: Math.round(seconds || 0),
    visa_country: r.visa_country || client.visa_country || "",
    lead_quality: r.lead_quality || client.lead_quality || "",
    conversation: (r.conversation || "").slice(0, 80000),
    crm_notes: (r.crm_notes || "").slice(0, 20000),
    ai_assessment: (r.ai_assessment || "").slice(0, 10000),
    recording_id: recordingId,
  };
}
