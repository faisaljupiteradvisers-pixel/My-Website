// The user's own follow-up messages ("My messages" on the WhatsApp page).
// They are sent word for word; only {name} and {country} are filled in.

const PREFIX = new Set(["m", "mr", "mrs", "ms", "miss", "dr", "sir", "engr", "eng", "hafiz", "syed", "md", "muhammad", "mohammad", "mohammed", "muhammed", "mohd"]);
const NOT_NAME = new Set(("jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august september october november december " +
  "visa visit job jobs work study student seeker talent hunt trc webinar office client lead new unknown whatsapp call number " +
  "austria sweden germany italy spain france poland portugal hungary finland norway denmark netherlands belgium greece cyprus malta romania ireland " +
  "canada australia usa us uk uae dubai america england europe schengen turkey china japan korea malaysia saudi qatar oman kuwait bahrain pakistan").split(" "));

/** "M Aaqib Austria 17 Nov" -> "Aaqib"; "" when there is no clear name. */
export function firstName(raw) {
  let fallback = "";
  for (const w of String(raw || "").trim().split(/[\s,_/()|.\-]+/)) {
    const l = w.toLowerCase();
    if (!w) continue;
    if (NOT_NAME.has(l) || !/^[a-z']+$/i.test(w)) break; // tags start here (country, month, number…)
    if (PREFIX.has(l)) { if (/^m[uo]hamm[ae]d$/.test(l)) fallback = "Muhammad"; continue; }
    if (w.length < 3) continue;
    return w[0].toUpperCase() + w.slice(1).toLowerCase();
  }
  return fallback;
}

export function fillTemplate(text, client) {
  const name = firstName(client.client_name);
  const country = String(client.visa_country || "").trim();
  return String(text || "")
    .replace(name ? /\{\s*name\s*\}/gi : /[ \t]*\{\s*name\s*\}/gi, () => name)
    .replace(country ? /\{\s*country\s*\}/gi : /[ \t]*\{\s*country\s*\}/gi, () => country)
    .replace(/^[\s,!.]+/, "")
    .trim();
}

export function cleanTemplates(list) {
  return (Array.isArray(list) ? list : []).map((t) => String(t || "").trim()).filter(Boolean);
}

/**
 * Picks the message for one client: one this client has not had yet, otherwise the one they had longest ago.
 * sentBodies: this client's earlier messages, oldest first. used: Map(template -> times used in this run), spreads them out.
 */
export function pickTemplate(templates, client, sentBodies = [], used = new Map()) {
  let list = cleanTemplates(templates);
  if (!String(client.visa_country || "").trim()) {
    const without = list.filter((t) => !/\{\s*country\s*\}/i.test(t));
    if (without.length) list = without;
  }
  const rows = list.map((t) => { const body = fillTemplate(t, client); return { t, body, last: sentBodies.lastIndexOf(body), n: used.get(t) || 0, r: Math.random() }; })
    .filter((x) => x.body);
  if (!rows.length) return "";
  rows.sort((a, b) => a.last - b.last || a.n - b.n || a.r - b.r);
  used.set(rows[0].t, rows[0].n + 1);
  return rows[0].body;
}

// ---------------------------------------------------------------- is this number really this person?
function near(a, b) {
  if (a === b || (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4))) return true;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length] <= (Math.min(a.length, b.length) >= 5 ? 2 : 1); // Tayyab / Tayab, Usama / Osama
}
const words = (s) => String(s || "").toLowerCase().split(/[^a-z']+/).filter((w) => w.length > 2 && !PREFIX.has(w) && !NOT_NAME.has(w));

/** The name the notes use for the client when it does not fit the saved name, else "". ignore = the consultant's own name. */
export function nameWarning(clientName, notes, ignore = "") {
  const saved = words(clientName);
  const skip = new Set(words(ignore));
  if (!saved.length) return "";
  const found = [];
  for (const m of String(notes || "").matchAll(/(?:\b(?:Mr|Mrs|Ms|Miss)\.?[ \t]+|\bClient Name:[ \t]*)((?:[A-Z][a-z']+[ \t]*){1,3})/g)) {
    const w = words(m[1]).filter((x) => !["client", "not", "provided", "mentioned", "unknown", "and", "the"].includes(x));
    if (w.length && !w.some((x) => skip.has(x))) found.push({ w, text: m[1].trim() });
  }
  if (!found.length || found.some((f) => f.w.some((x) => saved.some((y) => near(x, y))))) return "";
  return found[0].text;
}
