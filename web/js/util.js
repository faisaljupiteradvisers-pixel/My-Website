// Small, dependency-free helpers shared by the app.

export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function $(sel, root = document) { return root.querySelector(sel); }
export function $all(sel, root = document) { return [...root.querySelectorAll(sel)]; }

let toastTimer;
export function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 6000 : 2800);
}

// ---------- phone ----------
export function normalizePhone(raw) {
  let d = String(raw || "").replace(/\D+/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("03")) return "92" + d.slice(1);
  if (d.length === 10 && d.startsWith("3")) return "92" + d;
  return d;
}
export function isLinkedPhone(p) { return !!p && !String(p).startsWith("unlinked_"); }
export function displayPhone(p) {
  if (!isLinkedPhone(p)) return "Not linked";
  const d = String(p);
  if (d.length === 12 && d.startsWith("923")) return "0" + d.slice(2, 5) + " " + d.slice(5);
  return "+" + d;
}
export function waLink(phone, text = "") {
  return `whatsapp://send?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}`;
}
export function telLink(phone) { return `tel:+${phone}`; }

export function initials(name) {
  const parts = String(name || "?").replace(/[^\p{L}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  return ((parts[0] || "?")[0] + (parts[1] ? parts[1][0] : "")).toUpperCase();
}

// ---------- time (all follow-ups are stored as wall-clock in the user's timezone + UTC instant) ----------
function tzParts(date, tz) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return o;
}
function tzOffsetMs(date, tz) {
  const p = tzParts(date, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** "2026-12-14" + "7:55 PM" in tz -> Date (UTC instant) */
export function zonedToDate(dateStr, time12, tz) {
  const m = String(time12 || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])$/);
  const dm = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m || !dm) return null;
  let h = +m[1] % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  const guess = new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3], h, +(m[2] || 0)));
  const off = tzOffsetMs(guess, tz);
  return new Date(guess.getTime() - off);
}

/** Date -> { date: "YYYY-MM-DD", time12: "7:55 PM", time24: "19:55" } in tz */
export function dateToZoned(d, tz) {
  const p = tzParts(d, tz);
  const h = +p.hour;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time12: `${h % 12 || 12}:${p.minute} ${h >= 12 ? "PM" : "AM"}`,
    time24: `${p.hour}:${p.minute}`,
  };
}
export function time24to12(t24) {
  const m = String(t24 || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return "";
  const h = +m[1];
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}
export function time12to24(t12) {
  const m = String(t12 || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])$/);
  if (!m) return "";
  let h = +m[1] % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2] || "00"}`;
}
export function todayIn(tz) { return dateToZoned(new Date(), tz).date; }
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}
export function prettyDate(dateStr, tz) {
  if (!dateStr) return "";
  const today = todayIn(tz);
  if (dateStr === today) return "Today";
  if (dateStr === addDays(today, 1)) return "Tomorrow";
  if (dateStr === addDays(today, -1)) return "Yesterday";
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}
export function prettyDateTime(iso, tz) {
  if (!iso) return "";
  const z = dateToZoned(new Date(iso), tz);
  return `${prettyDate(z.date, tz)}, ${z.time12}`;
}
export function duration(sec) {
  const s = Math.round(+sec || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
export function daysLeft(iso) {
  // 1-hour slack: a brand-new 7-day trial (plus a few seconds of clock difference) shows "7 days", not "8"
  return Math.ceil((new Date(iso).getTime() - Date.now() - 3600000) / 86400000);
}

export function debounce(fn, ms = 200) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/**
 * Turns AI/CRM plain-text notes into clean, readable HTML:
 * headings ("Discussion Summary:", "💡 Client Interest:"), "Label: value" rows,
 * bullet lists (•, -, *), a score pill ("Call Rating: 7/10"), and paragraphs.
 * Everything is escaped first, so notes can never inject HTML.
 */
/** Removes leading emoji/pictographs, e.g. "💡 Client Interest:" → "Client Interest:". */
function stripIcon(s) {
  return s.replace(/^[\p{Extended_Pictographic}\p{Emoji_Presentation}‍️\s]+/u, "");
}

export function richText(text, { titleFirstLine = false } = {}) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push(`<ul>${list.join("")}</ul>`); list = null; } };
  let first = true;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    if (/^[━─═_\-=~*]{4,}$/.test(line)) { closeList(); continue; }
    const bullet = line.match(/^(?:[•●▪◦·*\-–✓✔]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      // bold start: "Budget: ..." or "Fri, 25 Dec 2026, 3:00 PM – ..."
      const lead = bullet[1].match(/^(.{6,40}?\d\s?[AP]M)\s+[–-]\s+(.+)$/i) || bullet[1].match(/^([^:.!?]{2,32}:)\s+(.+)$/);
      (list ||= []).push(lead ? `<li><b class="r-lab">${esc(lead[1])}</b> ${esc(lead[2])}</li>` : `<li>${esc(bullet[1])}</li>`);
      first = false;
      continue;
    }
    closeList();
    if (/^Client Name:/i.test(line)) continue; // older notes: the name is already shown above
    const score = line.match(/^(?:\S{1,3}\s*)?(Call Rating|Rating|Score)\s*:\s*(\d+(?:\.\d+)?)\s*\/\s*10\s*$/i);
    if (score) { out.push(`<div class="r-score">${esc(score[1])} <b>${esc(score[2])}</b>/ 10</div>`); first = false; continue; }
    // The column title already says "AI assessment" — drop the shouted banner line.
    if (/^\W*AI CALL ASSESSMENT\W*$/i.test(line)) continue;
    const heading = stripIcon(line).match(/^(.{2,70}?):\s*$/);
    if (heading) { out.push(`<div class="r-h">${esc(heading[1])}</div>`); first = false; continue; }
    const kv = line.match(/^([^:]{2,32}):\s+(.{1,240})$/);
    if (kv && !/[.!?]$/.test(kv[1]) && kv[1].split(" ").length <= 5) {
      out.push(`<div class="r-kv"><b>${esc(kv[1])}</b><span>${esc(kv[2])}</span></div>`);
      first = false;
      continue;
    }
    if (first && (titleFirstLine || /^\S{1,3}\s+[A-Z][A-Z\s&]{6,}$/.test(line)) && line.length < 110 && !/[.!?]$/.test(line)) {
      out.push(`<div class="r-title">${esc(line)}</div>`);
      first = false;
      continue;
    }
    // a long "Label: text" line (e.g. Current Status, Next Follow-up): keep it as a paragraph with a bold label
    const lab = line.match(/^([^:]{2,32}):\s+(.+)$/);
    if (lab && !/[.!?]$/.test(lab[1]) && lab[1].split(" ").length <= 5) {
      out.push(`<p><b class="r-lab">${esc(lab[1])}:</b> ${esc(lab[2])}</p>`);
      first = false;
      continue;
    }
    out.push(`<p>${esc(line)}</p>`);
    first = false;
  }
  closeList();
  return out.join("");
}

export const WEBINAR_RE = /(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i;
