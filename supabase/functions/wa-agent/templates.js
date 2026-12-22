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
