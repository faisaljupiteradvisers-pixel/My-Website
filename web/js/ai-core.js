// FollowFK AI core: the ONE place that turns a call recording into CRM notes.
// Used by the web app (browser) and by the cloud Edge Function "process-calls"
// (Deno), so every recorder (web, phone, PC) gives the same notes.
// No DOM here: only fetch, Intl and plain JS.

export const DEFAULT_MODEL = "gemini-3.8-flash"; // what the setting "recommended" means; the work itself is shared, see CHAINS
export const FALLBACK_MODEL = "gemini-3.5-flash-lite";
/** Models that Google has retired (they are only forwarded to a newer one) become the current one. */
export const realModel = (m) => (!m || /^gemini-(3\.5|3\.7)-flash$/.test(m) ? DEFAULT_MODEL : m);
const LITE = [FALLBACK_MODEL, "gemini-3.1-flash-lite"], isLite = (m) => /-lite$/.test(m);
/**
 * A free key gives every strong model only about 20 requests a day, each model on its own. So every kind of work starts
 * with another model and goes on with the next one when that is used up, busy or slow; the light models come last.
 * Writing a call down is what the light models do just as completely (compared on real calls, 25 Dec 2026).
 */
const CHAINS = {
  listen: ["gemini-3.1-flash-lite", FALLBACK_MODEL, "gemini-3-flash-preview", "gemini-3.6-flash", "gemini-helium"],
  again: ["gemini-3-flash-preview", FALLBACK_MODEL, "gemini-3.6-flash", "gemini-3.1-flash-lite"],
  notes: ["gemini-4-hydrogen", "gemini-helium", "gemini-3.6-flash", DEFAULT_MODEL, "gemini-3-flash-preview", ...LITE],
  agent: ["gemini-helium", "gemini-3-flash-preview", "gemini-4-hydrogen", "gemini-3.6-flash", DEFAULT_MODEL, ...LITE],
  small: ["gemini-3.6-flash", DEFAULT_MODEL, "gemini-3-flash-preview", "gemini-4-hydrogen", ...LITE],
};
/** Who does this work, in this order. Somebody who chose the light model in the settings keeps it first. */
export const modelChain = (model, work = "small") => { const m = realModel(model), l = CHAINS[work] || CHAINS.small; return [...new Set(m === DEFAULT_MODEL ? l : isLite(m) ? [m, ...LITE, ...l] : [m, ...l])]; };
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
export function buildPrompt({ mode, me, company, tz, slots, clientHint, recordedAt, app = "" }) {
  const when = recordedAt ? new Date(recordedAt) : new Date();
  const now = new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(new Date());
  const callTime = new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(when);
  const who = `${me || "the consultant"}${company ? ` from ${company}` : ""}`;
  const audioNote = mode === "file"
    ? `This was a recorded phone/WhatsApp call: "Me" is ${who}, the consultant; "Client" is the other person.`
    : mode === "pc"
    ? `This was recorded on the consultant's computer: "Me" is ${who} (the microphone); "Client" is the other person, heard through the computer. If only one person speaks and it reads like a WhatsApp voice message (not a two-way call), set is_meaningful_call to false.`
    : `This was recorded with ONE microphone. It is either a phone call on speaker (both voices) or a short voice note in which ${who} describes a call that just happened. If it is a voice note, write the notes from what is described.`;
  const webinar = slots && slots.length
    ? `The consultant runs webinars at: ${slots.join(", ")}. If one is agreed, set "webinar_time" to that exact slot, add a follow-up step 5 minutes before it, then a post-webinar follow-up step (agreed time, or next day 10:00 AM).`
    : `If a webinar/online session is agreed, set "webinar_time" to its time.`;
  const meeting = meetingApp(app);
  return `You are an expert CRM assistant for a visa / immigration consultant: ${who}.
Current local date & time: ${now} (${tz}).
${Math.abs(Date.now() - when.getTime()) > 30 * 60000 ? `This call took place on: ${callTime}. Resolve 'aaj', 'kal' etc. relative to THE CALL DATE, and never schedule a follow-up in the past: if an agreed time has already passed, use the next sensible time from now.\n` : ""}Calendar (convert 'aaj', 'kal', 'parson', weekday names, 'next week' to exact dates):
${calendar(tz)}
${clientHint ? `The consultant's phone says this call was with: ${clientHint}\n` : ""}
${audioNote}${meeting ? `\nThis was an online ${meeting.toUpperCase()} MEETING, not a normal phone call. More than one person may speak on the client side.` : ""}
You get the complete text of the recording at the end, written down by one or two speech engines. The conversation is usually an Urdu / Punjabi / English mix. Read ALL of it, from the first line to the last, before you write; facts in the middle and at the end count as much as those at the start.
When there are two transcripts they are of the SAME call: use both. A fact that stands in only one of them still counts. Where they differ on a number, year, degree, name or country, take the one that fits the rest of the call; if you cannot tell, write "(not clear)" behind it. Austria and Australia sound alike: when the transcripts disagree and the rest of the call (fees, points, job seeker visa = Austria; Engineers Australia, PTE, state = Australia) does not settle it, write "Austria or Australia (not clear)". Speech engines make up lines in silence or noise ("Thank you", "music", a sentence that fits nothing): ignore those. Talk of the consultant with colleagues before or after the client is on the line is not part of the call.

Return ONLY valid JSON with these keys:
{
  "facts": [ "" ],                          // FIRST go through the whole text and list EVERY concrete thing said about this client's case, one short English line each, in order, starting with "Client:" or "Consultant:": age, each degree with year and marks, each job with years, company, city, family, budget and money, funds, language tests, travel, refusals, relatives abroad, each country / visa programme / fee / instalment / requirement / processing time told to him, each question, worry, promise, date. Miss nothing. Leave out names, greetings and the consultant's introduction of the company.
  "is_meaningful_call": true,               // false only if unanswered / silence / no real conversation
  "recording_type": "call|zoom|voice_message|not_a_call", // zoom = online Zoom meeting; voice_message = only one person speaks and nobody answers (a WhatsApp voice note being recorded or played); not_a_call = video, music, dictation
  "client_name": "",                        // exact client name if spoken (never the consultant's name)
  "phone": "",                              // only if a phone number was spoken
  "visa_country": "",                       // country / visa program discussed
  "lead_quality": "Hot|Good|Average|Cold",
  "summary": "",                            // one line, Roman Urdu, max 110 characters
  "crm_notes": "",                          // see format A; every line of "facts" must be found in it
  "call_assessment": "",                    // see format B
  "followup_chain": [ { "followup_date": "YYYY-MM-DD", "followup_time": "h:mm AM", "source": "client|crm", "followup_action": "", "note": "", "whatsapp_msg": "" } ],
  "webinar_time": ""
}

Follow-up rules (act like a careful personal assistant who listened to the whole call):
1. "source":"client" steps: EVERY date, day or time the client or the consultant mentioned for something to happen ("2 din baad call karein", "Friday ko documents bhejunga", "salary aane par 10 tareekh ko payment", "kal shaam CV bhejna", "agle hafte office aaunga") becomes its OWN step on that exact date/time. If only a day was said, pick a sensible time that day (11:00 AM; evening = 6:00 PM). Use the FINAL agreed time (ignore proposed-then-rejected times). A short delay means THE SAME DAY: "thori der baad", "abhi namaz / khane / meeting / driving mein hun, baad mein baat karte hain" = 45 minutes after the call; "ghante baad" = 1 hour after it; "shaam ko" = 6:00 PM today. Move it to the next morning only when that would be after 9:00 PM. Also add consultant promises ("main aap ko fees ki detail bhejta hun") with a time soon after the call.
2. "source":"crm" step: the consultant's own sales follow-up strategy for this lead (e.g. a check-in call the next day for Hot/Good leads, 2-3 days for Average) — add one only if no client step already covers that period.
3. Never put a step in the past. Times are 12-hour like "3:00 PM". If the client clearly refused, use an empty chain and "Cold".
4. "followup_action": short English title (4-8 words), e.g. "Collect documents from client". "note": 1-2 English sentences on exactly what to do and the context from the call so the consultant remembers (who said what, amounts, documents). "whatsapp_msg": a short (max 115 chars) natural Roman Urdu message from the consultant to the client for that step.
Sort all steps by date/time. ${webinar}

FORMAT A — "crm_notes" (simple English facts about the CLIENT; use \\n line breaks; these headings in this order):
Client Profile:
[One "Label: value" line per fact, ONLY facts actually said on the call, in this order:] Age: / Education: / Work Experience: / Occupation: / Marital Status: / Children: / Location: / English Test: / Travel History: / Previous Refusals: / Visa Interest:

Client Details:
• [Topic: everything else the client told about their own situation, one fact per line, in the order they said it: budget, family, business, documents, timeline, questions, worries, decisions]

Options Presented:
• [each option the consultant offered: country, visa programme, package / fee, webinar or meeting time]: [the client's answer: Selected / Interested / Not interested / Will decide, with the reason if given]
Client Selected: [the option(s) the client finally chose, or "Not decided yet"]
(leave out this whole section if no option was offered)

${meeting ? "Meeting" : "Call"} Summary:
• Client: [short point: what the client said or asked]
• Consultant: [short point: what the consultant answered or explained]
(the conversation in brief, in the order it happened: 6-12 short lines, up to 25 for calls over 15 minutes; every requirement, fee, amount and duration the consultant told must stand here or under Options Presented; always include this section)

Rules for crm_notes:
- Do NOT write the client's name (the CRM already shows it above the notes); write "Client" if needed.
- Do NOT write the consultant's name, the company's name, or the consultant's introduction, greetings or general sales talk. In the summary use only the words "Client" and "Consultant", and give the consultant's side as the specific answers, options, fees and promises given to this client.
- No paragraphs like "Had a detailed discussion with the client". Short, clear lines only.
- Complete: before you finish, go through "facts" line by line; anything not yet in crm_notes is added to it.
- Accuracy first: keep numbers, years, degrees, amounts and countries exactly as said. If the client corrected something, use the final version. Never guess: leave out a field that was not mentioned, and add "(not clear)" to a detail that was hard to hear. Never record the consultant's examples or questions as facts about the client.
- Do NOT write follow-ups or next steps here; the CRM adds them at the end from followup_chain.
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

// ---------- Groq Whisper (fast speech-to-text, optional) ----------
const GROQ_LIMIT = 24 * 1024 * 1024; // Groq free tier accepts up to 25 MB per file

function extFromMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (/ogg|opus/.test(m)) return "ogg";
  if (/mp4|m4a|aac|x-m4a/.test(m)) return "m4a";
  if (/webm/.test(m)) return "webm";
  if (/mpeg|mp3/.test(m)) return "mp3";
  if (/wav/.test(m)) return "wav";
  return "webm";
}

function clock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600), mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0"), ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// What Whisper writes when nobody speaks.
const NOISE = /^(?:[\s.…]*|thank you( (so|very) much)?( for watching)?[.!]?|merci[.!]?|music|\[?موسیقی\]?|شکریہ|you|bye[.!]?|.*(?:izlediğiniz|sous-titr|subtitles? by|amara\.org).*)$/i;

/** Groq Whisper: [{ s, e, t }] (seconds). Errors carry .code: groqkey | toolarge | quota | net */
async function groqSegments(blob, key, { timeoutMs = 90000, lang = "", model = "whisper-large-v3-turbo" } = {}) {
  if (blob.size > GROQ_LIMIT) throw aiError("toolarge", "Audio is too big for Groq (25 MB limit).");
  const mime = (blob.type || "audio/webm").split(";")[0];
  const form = new FormData();
  form.append("file", blob, `call.${extFromMime(mime)}`);
  form.append("model", model);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  // without this Whisper guesses from the first seconds; it took Urdu calls for French and wrote nonsense
  if (lang) form.append("language", lang);
  let r, j;
  try {
    r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    j = await r.json().catch(() => ({}));
  } catch (e) {
    throw aiError("net", "Could not reach Groq: " + (e && e.message));
  }
  if (!r.ok) {
    if (r.status === 401 || r.status === 403) throw aiError("groqkey", "Groq did not accept your key.");
    if (r.status === 413) throw aiError("toolarge", "Audio is too big for Groq.");
    if (r.status === 429) throw aiError("quota", "Groq limit is used up for now.");
    throw aiError("net", `Groq error (HTTP ${r.status}).`);
  }
  const segs = Array.isArray(j.segments) ? j.segments : [];
  if (!segs.length) return String(j.text || "").trim() ? [{ s: 0, e: 0, t: String(j.text).trim() }] : [];
  return segs.map((x) => ({ s: +x.start || 0, e: +x.end || 0, t: String(x.text || "").trim() })).filter((x) => !NOISE.test(x.t));
}
const segText = (segs) => segs.map((x) => `[${clock(x.s)}] ${x.t}`).join("\n");

/** Transcribes with Groq Whisper; returns "[mm:ss] text" lines. */
export async function transcribeGroq(blob, key, timeoutMs = 90000, opts = {}) {
  return segText(await groqSegments(blob, key, { timeoutMs, ...opts }));
}

// ---------- cutting long recordings ----------
// One request for a long call makes every AI shorten it; pieces of about 10 minutes are written down completely.
export const PART_SEC = 600;
let crcTable = null;
function oggCrc(b) {
  if (!crcTable) crcTable = Array.from({ length: 256 }, (_, i) => { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1; return r >>> 0; });
  let c = 0;
  for (let i = 0; i < b.length; i++) c = ((c << 8) ^ crcTable[((c >>> 24) ^ b[i]) & 255]) >>> 0;
  return c;
}
const spans = (total, sec) => { const n = Math.max(1, Math.ceil((total - sec * 0.3) / sec)); return Array.from({ length: n }, (_, i) => [(i * total) / n, ((i + 1) * total) / n]); };

function splitOgg(b, sec) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), pages = [];
  let i = 0;
  while (i + 27 <= b.length && dv.getUint32(i) === 0x4f676753) {
    const n = b[i + 26]; let len = 27 + n;
    for (let k = 0; k < n; k++) len += b[i + 27 + k];
    if (i + len > b.length) break;
    pages.push({ i, len, cont: !!(b[i + 5] & 1), g: dv.getBigInt64(i + 6, true) });
    i += len;
  }
  if (pages.length < 4) return null;
  const at = pages[0].i + 27 + b[26], tag = String.fromCharCode(...b.subarray(at, at + 8));
  const rate = tag === "OpusHead" ? 48000 : tag.slice(1, 7) === "vorbis" ? dv.getUint32(at + 12, true) : 0;
  let h = 0;
  while (h < pages.length && pages[h].g <= 0n) h++; // header pages
  if (!rate || !h || h > 20) return null;
  const last = pages.reduce((m, p) => (p.g > m ? p.g : m), 0n), total = Number(last) / rate, cuts = spans(total, sec);
  if (cuts.length < 2) return [{ bytes: b, start: 0, end: total }];
  const time = (p) => Number(p.g) / rate;
  return cuts.map(([from, to], k) => {
    let a = h;
    if (k) { a = pages.findIndex((p, x) => x >= h && p.g > 0n && time(p) >= from - 2); while (a > h && pages[a].cont) a--; } // 2 s more: no word is cut in two
    let z = pages.length;
    if (k < cuts.length - 1) { z = pages.findIndex((p, x) => x > a && p.g > 0n && time(p) >= to); z = z < 0 ? pages.length : z + 1; while (z < pages.length && pages[z].cont) z++; }
    const zero = k ? pages.slice(h, a).reduce((m, p) => (p.g > m ? p.g : m), 0n) : 0n;
    const use = [...pages.slice(0, h), ...pages.slice(a, z)], out = new Uint8Array(use.reduce((s, p) => s + p.len, 0)), ov = new DataView(out.buffer);
    let o = 0;
    use.forEach((p, x) => {
      out.set(b.subarray(p.i, p.i + p.len), o);
      if (x >= h && p.g > 0n) ov.setBigInt64(o + 6, p.g - zero, true);
      out[o + 5] = (out[o + 5] & 3) | (x === use.length - 1 ? 4 : 0);
      ov.setUint32(o + 18, x, true); ov.setUint32(o + 22, 0, true);
      ov.setUint32(o + 22, oggCrc(out.subarray(o, o + p.len)), true);
      o += p.len;
    });
    return { bytes: out, start: Number(zero) / rate, end: Math.min(to, total) };
  });
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** A bare .aac file (phone call recorders) put into an .m4a file: Groq does not take .aac. null = not such a file. */
export function aacToM4a(b) {
  if (!(b[0] === 0xff && (b[1] & 0xf6) === 0xf0)) return null;
  const frames = [], type = (b[2] >> 6) + 1, idx = (b[2] >> 2) & 15, ch = ((b[2] & 1) << 2) | (b[3] >> 6), rate = RATES[idx];
  for (let i = 0; i + 7 <= b.length && b[i] === 0xff && (b[i + 1] & 0xf6) === 0xf0;) {
    const len = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5), h = b[i + 1] & 1 ? 7 : 9;
    if (len <= h || i + len > b.length) break;
    frames.push(b.subarray(i + h, i + len)); i += len;
  }
  if (!rate || !ch || !frames.length) return null;
  const u32 = (...n) => n.flatMap((x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]), u16 = (...n) => n.flatMap((x) => [(x >> 8) & 255, x & 255]);
  const cat = (list) => { const o = new Uint8Array(list.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of list) { o.set(x, p); p += x.length; } return o; };
  const box = (name, ...body) => { const c = cat(body); return cat([u32(c.length + 8), [...name].map((x) => x.charCodeAt(0)), c]); };
  const size = frames.reduce((s, f) => s + f.length, 0), dur = frames.length * 1024, one = [...u32(0x10000), ...u32(0, 0, 0), ...u32(0x10000), ...u32(0, 0, 0), ...u32(0x40000000)];
  const esds = [3, 25, 0, 1, 0, 4, 17, 0x40, 0x15, 0, 0, 0, ...u32(0, 0), 5, 2, (type << 3) | (idx >> 1), ((idx & 1) << 7) | (ch << 3), 6, 1, 2];
  const make = (offset) => cat([
    box("ftyp", [..."M4A "].map((x) => x.charCodeAt(0)), u32(0), [..."M4A mp42isom"].map((x) => x.charCodeAt(0))),
    box("moov", box("mvhd", u32(0, 0, 0, rate, dur, 0x10000), u16(0x100, 0), u32(0, 0), one, u32(0, 0, 0, 0, 0, 0, 2)),
      box("trak", box("tkhd", u32(7, 0, 0, 1, 0, dur, 0, 0), u16(0, 0, 0x100, 0), one, u32(0, 0)),
        box("mdia", box("mdhd", u32(0, 0, 0, rate, dur), u16(0x55c4, 0)), box("hdlr", u32(0, 0), [..."soun"].map((x) => x.charCodeAt(0)), u32(0, 0, 0), [0]),
          box("minf", box("smhd", u32(0, 0)), box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box("stbl", box("stsd", u32(0, 1), box("mp4a", u32(0), u16(0, 1), u32(0, 0), u16(ch, 16, 0, 0, rate, 0), box("esds", u32(0), esds))),
              box("stts", u32(0, 1, frames.length, 1024)), box("stsc", u32(0, 1, 1, frames.length, 1)), box("stsz", u32(0, 0, frames.length), cat(frames.map((f) => u32(f.length)))), box("stco", u32(0, 1, offset))))))),
    u32(size + 8), [109, 100, 97, 116]]);
  return cat([make(make(0).length), ...frames]);
}

function splitAdts(b, sec) {
  const at = [];
  let i = 0, rate = 0;
  while (i + 7 <= b.length && b[i] === 0xff && (b[i + 1] & 0xf6) === 0xf0) {
    const len = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
    if (len < 7) break;
    rate = rate || RATES[(b[i + 2] >> 2) & 15]; at.push(i); i += len;
  }
  if (!rate || i < b.length * 0.98) return null;
  const f = 1024 / rate, total = at.length * f, cuts = spans(total, sec);
  if (cuts.length < 2) return [{ bytes: b, start: 0, end: total }];
  return cuts.map(([from, to], k) => { const a = Math.max(0, Math.floor((from - (k ? 2 : 0)) / f)), z = Math.ceil(to / f); return { bytes: b.subarray(at[a], z >= at.length ? b.length : at[z]), start: a * f, end: to }; });
}

/** Pieces of a long recording: [{ bytes, start, end }]. null = this format cannot be cut (webm, m4a, mp3). */
export function splitAudio(bytes, sec = PART_SEC) {
  try { return (bytes[0] === 0x4f ? splitOgg(bytes, sec) : bytes[0] === 0xff ? splitAdts(bytes, sec) : null); } catch (_) { return null; }
}

/** Runs one Gemini request (parts built per attempt) with model fallback / retry; returns the parsed JSON. */
async function runGemini({ key, model, timeoutMs, compact, makeParts, temperature = 0.2 }) {
  // short = true after a reply was cut off (very long call): ask for a compact transcript, the notes stay complete
  const makeBody = (short) => JSON.stringify({
    contents: [{ parts: makeParts(short) }],
    generationConfig: { responseMimeType: "application/json", temperature, maxOutputTokens: 32768 },
  });
  let short = compact;
  // The chosen model first; if Google says it is busy / over its limit / too slow, the light model takes over.
  const models = modelChain(model);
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
      if (r.status === 503) break; // busy: the next model is free
      await new Promise((res) => setTimeout(res, 2500));
    }
  }
  throw lastErr;
}

/**
 * For a person who waits for the answer (WhatsApp agent): the first model starts; when it fails the next one takes over at
 * once, and when it has not answered after 12 seconds the next one works on it too: the first good answer wins.
 * Shortly before the deadline a light model joins, so that there is an answer in any case.
 * The chosen model may think longer ("medium"): orders with several parts were only half understood with "low".
 */
async function runGeminiFast({ key, model, temperature, deadline, parts, quick: simple = false }) {
  const dead = new Set(); // models this key cannot use now (unknown model, limit used up)
  let lastErr = aiError("net", "Gemini took too long to answer.");
  let level = simple ? "low" : "medium"; // quick = a short, simple question
  const ask = async (m) => {
    const used = isLite(m) ? "low" : level;
    const generationConfig = { responseMimeType: "application/json", temperature, maxOutputTokens: 32768 };
    if (/^gemini-/.test(m)) generationConfig.thinkingConfig = { thinkingLevel: used };
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ parts }], generationConfig }),
        signal: AbortSignal.timeout(Math.max(1000, Math.min(45000, deadline - Date.now()))),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = (j.error && j.error.message) || `HTTP ${r.status}`;
        // a model that does not know this thinking level is asked again with "low", not given up
        if (r.status === 400 && used !== "low" && /think/i.test(msg)) { level = "low"; return await ask(m); }
        if ([400, 401, 403, 404, 429].includes(r.status)) dead.add(m);
        throw r.status === 429 ? aiError("quota", "Your Gemini key's limit is used up for now.")
          : r.status < 500 ? aiError("key", "Gemini did not accept the request: " + msg)
          : aiError("net", r.status === 503 ? "Gemini is busy right now (high demand)." : "Gemini error: " + msg);
      }
      const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || "").join("") || "";
      let out = null;
      try { out = JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")); } catch (_) { /* below */ }
      if (Array.isArray(out)) out = out[0]; // the light model sometimes wraps its answer in a list
      if (!out || typeof out !== "object") throw aiError("net", "The AI reply could not be read.");
      return out;
    } catch (e) {
      lastErr = e && e.code && typeof e.code === "string" ? e : aiError("net", /timeout|abort/i.test(String(e && (e.name || e.message))) ? "Gemini took too long to answer." : "Could not reach Gemini: " + (e && e.message));
      throw lastErr;
    }
  };
  for (let round = 0; round < 5 && deadline - Date.now() > 4000; round++) {
    const models = modelChain(model, "agent").filter((m) => !dead.has(m));
    if (!models.length) break;
    const tries = [];
    while (models.length) {
      const left = deadline - Date.now(), light = models.findIndex(isLite);
      if (left < 3000) break;
      const m = models.splice(left < 20000 && light > 0 ? light : 0, 1)[0];
      const one = ask(m);
      one.catch(() => {});
      tries.push(one);
      let timer;
      // an answer of any model ends it; this model failed: the next one at once; slow: the next one works beside it
      const got = await Promise.race([Promise.any(tries).catch(() => null), one.catch(() => null), new Promise((res) => { timer = setTimeout(() => res(null), Math.max(1000, Math.min(12000, left - 18000))); })]);
      clearTimeout(timer);
      if (got) return got;
    }
    try { return await Promise.any(tries); } catch (_) { /* all failed */ }
    await new Promise((res) => setTimeout(res, 1500 * (round + 1)));
  }
  throw lastErr;
}

/** A plain text prompt that must answer with JSON (used by the WhatsApp agent). Same model fallback / errors as calls. */
export async function askGeminiJson(prompt, { key, model, timeoutMs = 45000, temperature = 0.7, audio = null, deadline = 0, quick = false } = {}) {
  if (!key) throw aiError("nokey", "Add your Gemini key in Settings first.");
  if (deadline) return runGeminiFast({ key, model, temperature, deadline, quick, parts: audio ? [{ text: prompt }, { inline_data: { mime_type: audio.mime, data: audio.base64 } }] : [{ text: prompt }] });
  return runGemini({ key, model, timeoutMs, compact: false, temperature, makeParts: () => (audio ? [{ text: prompt }, { inline_data: { mime_type: audio.mime, data: audio.base64 } }] : [{ text: prompt }]) });
}

/**
 * One Gemini request; json = parsed object, else plain text. Never runs past the deadline (error code "more").
 * A model that fails is followed by the next one at once. One that is silent for `slowMs` is not waited for: the next one
 * works beside it and the first good answer wins (a strong model sometimes never answers a certain call).
 */
async function gemini({ key, model, work = "notes", parts, json = false, level = "low", temperature = 0.1, timeoutMs = 75000, slowMs = 25000, deadline }) {
  let lastErr = aiError("net", "Gemini took too long to answer."), think = true, over = false;
  const chain = modelChain(model, work), dead = new Set(), running = new Map(), stops = [];
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  // answers { value } or { error, stop }: stop = no other model can help
  const ask = async (m) => {
    for (let attempt = 0; attempt < 2 && !over; attempt++) {
      const left = deadline - Date.now();
      if (left < 8000) return {};
      const generationConfig = { temperature, maxOutputTokens: 60000, ...(json ? { responseMimeType: "application/json" } : {}) }, withThinking = think && /^gemini-/.test(m);
      if (withThinking) generationConfig.thinkingConfig = { thinkingLevel: level };
      const c = new AbortController(), timer = setTimeout(() => c.abort(), Math.min(timeoutMs, left - 3000));
      stops.push(c);
      let r, j;
      try {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
          method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ contents: [{ parts }], generationConfig }), signal: c.signal,
        });
        j = await r.json().catch((e) => { if (c.signal.aborted) throw e; return {}; });
      } catch (e) {
        if (over) return {};
        if (c.signal.aborted || /timeout|abort/i.test(String(e && (e.name || e.message)))) { dead.add(m); return { error: aiError("net", "Gemini took too long to answer.") }; }
        lastErr = aiError("net", "Could not reach Gemini: " + (e && e.message));
        await wait(2500);
        continue;
      } finally { clearTimeout(timer); }
      if (r.ok) {
        const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || "").join("") || "";
        if (!json) { if (text.trim()) return { value: text.trim() }; }
        else try { const o = JSON.parse(text.replace(/^```json\s*|\s*```$/g, "")); const x = Array.isArray(o) ? o[0] : o; if (x && typeof x === "object") return { value: x }; } catch (_) { /* below */ }
        lastErr = aiError("net", "The AI reply could not be read.");
        continue;
      }
      const msg = (j.error && j.error.message) || `HTTP ${r.status}`;
      if (r.status === 400 && withThinking && /think/i.test(msg)) { think = false; attempt--; continue; }
      if (r.status === 400 && /audio|file|media|mime|unsupported/i.test(msg) && !/api key/i.test(msg)) return { stop: true, error: aiError("audio", "Gemini could not read this audio: " + msg) };
      if (r.status === 400 || r.status === 401 || r.status === 403) return { stop: true, error: aiError("key", "Gemini did not accept the request: " + msg) };
      if (r.status === 404) { dead.add(m); return { error: aiError("key", `The Gemini model "${m}" is not available for your key.`) }; }
      if (r.status === 429) { dead.add(m); return { error: aiError("quota", "Your Gemini key's limit is used up for now.") }; }
      lastErr = aiError("net", r.status === 503 ? "Gemini is busy right now (high demand)." : "Gemini error: " + msg);
      if (r.status === 503) { await wait(500); return { error: lastErr }; } // busy: the next model is free
      await wait(2500);
    }
    return {};
  };
  const todo = [...chain, ...chain]; // two rounds: a model that was busy gets a second chance
  try {
    while (true) {
      if (deadline - Date.now() < 8000 && !running.size) throw aiError("more", "Not finished yet, it goes on in the next round.");
      let started = false;
      while (todo.length && !started && running.size < 3 && deadline - Date.now() >= 8000) {
        const m = todo.shift();
        if (dead.has(m) || running.has(m)) continue;
        running.set(m, ask(m).then((got) => ({ m, got })));
        started = true;
      }
      if (!running.size) break;
      let timer;
      const more = todo.some((m) => !dead.has(m) && !running.has(m)) && running.size < 3;
      const first = await Promise.race([...running.values(), ...(more ? [new Promise((res) => { timer = setTimeout(() => res(null), slowMs); })] : [])]);
      clearTimeout(timer);
      if (!first) continue; // slow: the next model joins
      running.delete(first.m);
      const { value, error, stop } = first.got;
      if (value !== undefined) return value;
      if (error) lastErr = error;
      if (stop) throw error;
    }
    if (deadline - Date.now() < 8000) throw aiError("more", "Not finished yet, it goes on in the next round.");
    throw lastErr;
  } finally { over = true; for (const c of stops) c.abort(); }
}

const countWords = (t) => (String(t || "").replace(/\[[\d:]+\]/g, " ").match(/[\p{L}\p{M}\d]+/gu) || []).length;

function listenPrompt({ mode, me, company }, { from = 0, to = 0, windowed = false }, again) {
  const who = `${me || "the consultant"}${company ? ` from ${company}` : ""}`;
  const sides = mode === "pc" ? `The audio is STEREO: LEFT = "Me" (${who}, the microphone); RIGHT = "Client" (the other person, heard through the computer).`
    : mode === "file" ? `"Me" is ${who}, the consultant; "Client" is the other person. The audio may be stereo (LEFT = Me, RIGHT = Client) or one mixed channel: then decide from the voices and the content.`
    : `One microphone recorded everything. "Me" is ${who}, the consultant; "Client" is the other person on speaker.`;
  return `Write down this recording completely, word for word.
${sides}
${windowed ? `Write ONLY the part from ${clock(from)} to ${clock(to)}.\n` : ""}Language: mostly Urdu / Punjabi mixed with English. Write natural Roman Urdu (Latin letters) exactly as spoken; English words stay English; no translation.
- EVERYTHING that is said, from the first to the last second. Never summarise, shorten, skip or join turns, also when it is long, technical or repeated. Numbers, years, amounts, degrees, city, company and country names exactly as said.
- Do not invent: a word you cannot understand is "(not clear)"; silence, music and noise are left out.
First line: "TYPE: call", "TYPE: zoom" (online meeting), "TYPE: voice_message" (only one person speaks and nobody answers), "TYPE: not_a_call" (video, music, dictation) or "TYPE: silence" (nobody speaks).
Then one line per turn, plain text: "[mm:ss] Me: ..." or "[mm:ss] Client: ..."${again}`;
}

/** Reads the listener's lines: { type, text } with "Me: ..." / "Client: ..." lines. */
export function readHeard(raw) {
  const type = (String(raw).match(/^\W*TYPE:\s*(\w+)/im) || [])[1] || "";
  const out = [];
  for (const line of String(raw).split("\n")) {
    const l = line.replace(/\*\*/g, "").trim(), m = l.match(/^(?:\[[\d:.\s-]+\]\s*)?(me|client)\s*:\s*(.+)$/i);
    if (m) out.push(`${/^me$/i.test(m[1]) ? "Me" : "Client"}: ${m[2].trim()}`);
    else if (l && !/^\W*TYPE:/i.test(l) && out.length && !/^[\[`]/.test(l)) out[out.length - 1] += " " + l;
  }
  // a model that got stuck repeats one line for ever
  const text = out.filter((l, i) => !(i > 2 && l === out[i - 1] && l === out[i - 2] && l === out[i - 3])).join("\n");
  return { type: type.toLowerCase(), text };
}

/** Facts that the notes do not hold: a number is missing, or most of the words. */
export function missingFacts(facts, notes) {
  const flat = (x) => String(x || "").toLowerCase().replace(/(\d),(?=\d)/g, "$1").replace(/(\d)\.0+(?!\d)/g, "$1"), n = flat(notes), nums = new Set(n.match(/\d+(?:\.\d+)?/g) || []);
  const skip = /^(client|consultant|with|from|that|this|have|been|will|they|about|said|asked|told|does|year|years|only|also|then|would|into|under|need|needs)$/;
  return (Array.isArray(facts) ? facts : []).map((x) => String(x || "").trim()).filter((f) => !/^(client|consultant): *(name is|his name|her name|introduced)\b/i.test(f)).filter((f) => {
    const x = flat(f), num = x.match(/\d+(?:\.\d+)?/g) || [], w = (x.match(/[a-z]{4,}/g) || []).filter((y) => !skip.test(y));
    if (num.some((d) => !nums.has(d))) return true;
    return !num.length && w.length > 1 && w.filter((y) => n.includes(y.slice(0, 5))).length < w.length * 0.4;
  });
}

async function pool(list, n, fn) {
  const left = [...list.keys()], errs = [];
  await Promise.all(Array.from({ length: n }, async () => { while (left.length) { const i = left.shift(); try { await fn(list[i], i); } catch (e) { errs.push(e); } } }));
  return errs;
}

/**
 * Makes the CRM notes with the user's own keys; returns the parsed JSON (+ conversation, _engine).
 *  1. Two engines write the call down, each from the audio: Groq Whisper (if there is a key) and Gemini (with speakers).
 *     Long recordings go in pieces of about 10 minutes; a piece that came back too short is listened to again.
 *  2. Gemini writes the notes from BOTH texts: what one engine missed stands in the other.
 *  3. The facts it found are compared with its notes; what is missing is put in.
 * memo: what is finished is kept there, so a job that ran out of time goes on where it stopped (error code "more").
 * Errors carry .code: nokey | key | quota | audio | net | more
 */
export async function analyzeCall(blob, { key, model, groqKey = "", seconds = 0, deadline = 0, memo = {}, ...promptOpts }) {
  if (!key) throw aiError("nokey", "Add your Gemini key in Settings first.");
  const end = deadline || Date.now() + 25 * 60000, mime = (blob.type || "audio/webm").split(";")[0];
  const lang = !promptOpts.tz || promptOpts.tz === "Asia/Karachi" ? "ur" : "";
  const pieces = splitAudio(new Uint8Array(await blob.arrayBuffer()));
  const cut = pieces && pieces.length > 1;
  const list = cut ? pieces.map((p) => ({ from: p.start, to: p.end, blob: new Blob([p.bytes], { type: mime }) }))
    : spans(Math.max(1, (pieces && pieces[0].end) || seconds || 1), PART_SEC).map(([from, to], _, all) => ({ from, to, windowed: all.length > 1 }));
  memo.groq = memo.groq || {}; memo.heard = memo.heard || {}; memo.tries = (memo.tries || 0) + 1;

  const groqOne = async (raw) => {
    const m4a = /aac/.test(mime) ? aacToM4a(new Uint8Array(await raw.arrayBuffer())) : null, b = m4a ? new Blob([m4a], { type: "audio/mp4" }) : raw;
    const left = () => Math.min(80000, Math.max(5000, end - Date.now() - 15000));
    try { return await groqSegments(b, groqKey, { timeoutMs: left(), lang, model: "whisper-large-v3" }); }
    catch (e) { if (e.code !== "quota" && e.code !== "net") throw e; return await groqSegments(b, groqKey, { timeoutMs: left(), lang }); } // the smaller model has its own limit
  };
  const groqAll = async () => {
    if (!groqKey) return;
    const todo = list.map((_, i) => i).filter((i) => memo.groq[i] === undefined);
    if (!todo.length) return;
    if (cut) return void await pool(todo, 3, async (i) => { try { memo.groq[i] = segText(await groqOne(list[i].blob)); } catch (e) { memo.groqError = e.code; if (e.code !== "net" || memo.tries > 2) memo.groq[i] = ""; } });
    try { const segs = await groqOne(blob); list.forEach((p, i) => { memo.groq[i] = segText(segs.filter((x) => (i === 0 || x.s >= p.from) && (i === list.length - 1 || x.s < p.to))); }); }
    catch (e) { memo.groqError = e.code; if (e.code !== "net" || memo.tries > 2) list.forEach((_, i) => { memo.groq[i] = ""; }); }
  };
  let whole = null;
  const audioOf = async (p) => {
    const b = p.blob || blob;
    if (p.blob) return { inline_data: { mime_type: mime, data: await toBase64(b) } };
    whole = whole || (b.size > INLINE_LIMIT ? uploadToGemini(b, key) : toBase64(b).then((data) => ({ inline_data: { mime_type: mime, data } })));
    return whole;
  };
  const listen = async (p, again = "") => readHeard(await gemini({ key, model, work: again ? "again" : "listen", deadline: end, level: again ? "medium" : "low", temperature: again ? 0.3 : 0.1, parts: [{ text: listenPrompt(promptOpts, p, again) }, await audioOf(p)] }));

  const groqDone = groqAll();
  const errs = await pool(list, 3, async (p, i) => { if (!memo.heard[i]) memo.heard[i] = await listen(p); });
  await groqDone;
  const bad = errs.find((e) => ["key", "audio"].includes(e.code)) || errs[0];
  if (bad) {
    // Gemini could not listen now: later again; after three rounds (or without any quota left) the Groq text alone has to do
    const covered = list.every((_, i) => memo.heard[i] || countWords(memo.groq[i]) > 5);
    if (["key", "audio", "more"].includes(bad.code) || !covered || memo.tries < 3) throw bad;
  }
  const len = (i) => list[i].to - list[i].from;
  // listened to, but much was left out: once more, the longer text stays
  const thin = (i) => { const g = countWords(memo.groq[i]), h = countWords((memo.heard[i] || {}).text); return !!memo.heard[i] && !memo.heard[i].again && (g > 40 ? h < g * 0.6 : !g && len(i) >= 45 && h < len(i) * 0.5); };
  await pool(list.map((p, i) => ({ p, i })).filter(({ i }) => thin(i)), 3, async ({ p, i }) => {
    const x = await listen(p, "\n\nYour last try left out large parts of this recording. Listen to all of it and write every sentence.");
    memo.heard[i] = countWords(x.text) > countWords(memo.heard[i].text) ? { ...x, again: true } : { ...memo.heard[i], again: true };
  });

  // somebody speaks, almost nothing was written, and Groq cannot help out: tried again later instead of saving poor notes
  const poor = list.map((_, i) => i).filter((i) => memo.heard[i] && !["silence", "not_a_call"].includes(memo.heard[i].type) && len(i) >= 45 && Math.max(countWords(memo.heard[i].text), countWords(memo.groq[i])) < len(i) * 0.25);
  if (poor.length && deadline && memo.tries < 3) {
    for (const i of poor) { delete memo.heard[i]; if (memo.groqError) delete memo.groq[i]; }
    throw aiError("net", "Part of the call was not written down completely, it is listened to again.");
  }
  const heard = list.map((_, i) => (memo.heard[i] || {}).text || ""), groq = list.map((_, i) => memo.groq[i] || "");
  // a piece that Gemini could not write down (or only in part) is shown as Groq wrote it
  const talk = list.map((p, i) => (countWords(heard[i]) >= countWords(groq[i]) * 0.4 ? heard[i] : [heard[i], groq[i]].filter(Boolean).join("\n"))).filter(Boolean).join("\n");
  const types = list.map((_, i) => (memo.heard[i] || {}).type).filter((t) => t && t !== "silence");
  if (countWords(talk) < 4) return { is_meaningful_call: false, conversation: talk, _engine: "none" };
  const head = (i) => (list.length > 1 ? `--- part ${i + 1}, from ${clock(list[i].from)} ---\n` : "");
  const joined = (x) => x.map((t, i) => (t ? head(i) + t : "")).filter(Boolean).join("\n");
  const base = `${buildPrompt(promptOpts)}

${heard.some(Boolean) ? `TRANSCRIPT 1 (speakers taken from the sound; the person who listened calls it: ${types[0] || "call"}):\n${joined(heard)}\n\n` : ""}${groq.some(Boolean) ? `TRANSCRIPT 2 (second engine, speakers not marked, Urdu or English letters):\n${joined(groq)}` : ""}`;
  if (!memo.notes) memo.notes = await gemini({ key, model, json: true, level: "medium", temperature: 0.2, deadline: end, parts: [{ text: base }] });
  let out = memo.notes;
  const lost = missingFacts(out.facts, out.crm_notes);
  if (lost.length && out.is_meaningful_call !== false) {
    if (deadline && end - Date.now() < 25000 && !memo.late) { memo.late = true; throw aiError("more", "Not finished yet, it goes on in the next round."); } // the check is never skipped for lack of time
    try {
      const fix = await gemini({ key, model, work: "small", json: true, deadline: end, timeoutMs: 45000, slowMs: 15000, parts: [{ text: `These CRM notes about a call are incomplete. Add every missing fact at the right place (same headings, same "Label: value" and "•" style, simple English, no client name). Keep all that is there. Never have two lines about the same thing: if a line about it exists in short, write the missing details INTO that line; if the fact is already there in other words, leave it. Return JSON {"crm_notes": "..."}.\n\nNOTES:\n${out.crm_notes}\n\nMISSING FACTS:\n${lost.map((x) => "- " + x).join("\n")}` }] });
      if (String(fix.crm_notes || "").length > String(out.crm_notes || "").length) out = { ...out, crm_notes: fix.crm_notes };
    } catch (_) { /* the notes stand without it */ }
  }
  // a real call must not be thrown away: "not a call" only when the listener says so too
  const kind = String(out.recording_type || ""), not = /^(voice_message|not_a_call)$/;
  return { ...out, recording_type: not.test(kind) && types.length && !types.every((t) => not.test(t)) ? "call" : kind, conversation: talk, _engine: groq.some(Boolean) ? "gemini+groq" : "gemini" };
}

/** "Zoom" / "Teams" when the recorder says the call was an online meeting, else "". */
function meetingApp(app) {
  const m = String(app || "").match(/zoom|teams/i);
  return m ? (/zoom/i.test(m[0]) ? "Zoom" : "Teams") : "";
}

/** CRM notes: no name lines (the CRM shows the name above), and the real follow-up dates always at the end. */
function finishNotes(raw, chain, meeting) {
  const kept = [];
  let skipping = false; // inside a follow-up section the AI wrote anyway
  for (const line of String(raw || "").replace(/\r/g, "").split("\n")) {
    const t = line.replace(/\*\*/g, "").trim();
    if (/^(?:agreed )?(?:next steps?|(?:next )?follow[- ]?ups?)\s*:?$/i.test(t)) { skipping = true; continue; }
    if (skipping && /^[^•\-*].{1,60}:$/.test(t)) skipping = false;
    if (skipping || /^[•\-*]?\s*(?:client(?:'s)? name|name|consultant name)\s*:|^(?:zoom|teams) meeting\b.{0,3}$/i.test(t)) continue;
    if (/^[•\-*]?\s*[^:]{2,40}:\s*\(?(?:not clear|not mentioned|not specified|unknown|n\/?a|none mentioned)\)?\.?$/i.test(t)) continue; // an empty field says nothing
    kept.push(t);
  }
  const body = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!body) return "";
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const steps = chain.map((s) => {
    const d = new Date(`${s.date}T00:00:00Z`);
    return `• ${isNaN(d) ? s.date : day.format(d)}, ${s.time} – ${s.action || s.note || "Follow up"}${s.source === "client" ? " (agreed on the call)" : " (suggested)"}`;
  });
  return `${meeting ? `${meeting} Meeting\n\n` : ""}${body}\n\nNext Follow-ups:\n${steps.length ? steps.join("\n") : "• No follow-up date agreed"}`;
}

/** A "real call" without any conversation, notes or assessment: the AI answered with empty / cut JSON. */
export function isEmptyResult(r) {
  return !!r.meaningful && ![r.conversation, r.crm_notes, r.ai_assessment].some((x) => String(x || "").trim());
}

/** Turns the AI JSON into the text formats the CRM stores. */
export function formatResult(ai, { app = "", mode = "" } = {}) {
  const type = String(ai.recording_type || "");
  const meeting = meetingApp(app) || (type === "zoom" ? "Zoom" : "");
  // the PC recorder starts by itself, so a voice note or a video must never become a call in the CRM
  const notCall = mode === "pc" && /^(voice_message|not_a_call)$/.test(type);
  const summary = String(ai.summary || "").trim();
  const conv = Array.isArray(ai.conversation)
    ? ai.conversation.map((t) => `${/^me$/i.test(t.speaker) ? "Me" : "Client"}: ${String(t.text || "").trim()}`).filter((l) => l.length > 8).join("\n")
    : String(ai.conversation || "");
  const chain = (Array.isArray(ai.followup_chain) ? ai.followup_chain : [])
    .map((s) => ({ date: String(s.followup_date || "").trim(), time: String(s.followup_time || "").trim(), action: String(s.followup_action || "").trim(), note: String(s.note || "").trim(), source: s.source === "client" ? "client" : "crm", whatsapp_msg: String(s.whatsapp_msg || "").trim() }))
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s.date) && /^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(s.time))
    .sort((a, b) => (a.date + to24(a.time)).localeCompare(b.date + to24(b.time)));
  const q = String(ai.lead_quality || "").trim();
  return {
    meaningful: ai.is_meaningful_call !== false && !notCall,
    client_name: String(ai.client_name || "").trim(),
    phone: String(ai.phone || "").trim(),
    visa_country: String(ai.visa_country || "").trim(),
    lead_quality: ["Hot", "Good", "Average", "Cold"].includes(q) ? q : "",
    summary: summary && meeting ? `[${meeting} Meeting] ${summary}` : summary,
    conversation: conv,
    crm_notes: finishNotes(ai.crm_notes, chain, meeting),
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
  const heard = r.client_name || ""; // the name said on the call, before a typed / contact name replaces it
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
  // The call notes carry no name any more, so keep a clearly different name here: the WhatsApp agent's name check needs it.
  const saved = (target && target.client_name) || (typed && typed.name) || "";
  const parts = (s) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2).map((w) => w.slice(0, 3));
  if (heard && fields.discussion_notes && parts(saved).length && !/^Unknown caller/.test(saved) && parts(heard).length && !parts(heard).some((w) => parts(saved).includes(w))) {
    fields.discussion_notes = fields.discussion_notes.replace(r.summary, () => `${r.summary}\nClient Name: ${heard} (heard on the call)`).slice(0, 4000);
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
    conversation: (r.conversation || "").slice(0, 200000),
    crm_notes: (r.crm_notes || "").slice(0, 20000),
    ai_assessment: (r.ai_assessment || "").slice(0, 10000),
    recording_id: recordingId,
  };
}
