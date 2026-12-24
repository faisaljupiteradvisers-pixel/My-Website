// Finds a client / contact by name or number, and clients that look saved twice. No page code here, so it can be tested alone.
import { normalizePhone, isLinkedPhone } from "./util.js";

const SKIP = new Set(("jan january feb february mar march apr april may jun june jul july aug august sep sept september oct october nov november dec december " +
  "mr mrs ms miss dr engr eng sir madam bhai sahib sb job jobs seeker search visa study student work client call unknown new " +
  "austria germany sweden canada usa uk italy france spain portugal poland finland norway denmark netherlands belgium ireland australia korea japan malta cyprus hungary dubai uae").split(" "));
const words = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
/** "Kareem" and "Karim", "Ahmad" and "Ahmed" give the same sound. */
const sound = (w) => /^(m|mu|mo)h?a?mm?[aeu]d$|^mohd$|^muhd$/.test(w) ? "mhmd" : (w[0] + w.slice(1).replace(/[aeiou]/g, "")).replace(/(.)\1+/g, "$1");
/** The person's name without titles, country and date. */
export const nameKey = (s) => words(s).filter((w) => !SKIP.has(w) && !/\d/.test(w)).map(sound).sort().join(" ");

/** Every typed word must be the start of a word of the name. People with a number only. */
export function byName(typed, people, max = 6) {
  const q = words(typed);
  if (q.join("").length < 3) return [];
  const out = [], seen = new Set();
  for (const p of people) {
    if (!isLinkedPhone(p.phone) || seen.has(p.phone)) continue;
    const w = words(p.name);
    if (!q.every((x) => w.some((y) => y.startsWith(x)))) continue;
    seen.add(p.phone);
    out.push(p);
    if (out.length > max) break;
  }
  return out;
}
export function byPhone(typed, people) {
  const n = normalizePhone(typed);
  return n.length < 10 ? null : people.find((p) => p.phone === n) || null;
}
/** Pairs that look like one person: same name, and at least one of the two has no number. The one with the number is kept. */
export function doublePairs(clients) {
  const groups = new Map();
  for (const c of clients) {
    const k = nameKey(c.client_name);
    if (!k.includes(" ")) continue; // one word (e.g. "Ali") is not enough
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const out = [];
  for (const g of groups.values()) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
    const [a, b] = [g[i], g[j]], la = isLinkedPhone(a.phone), lb = isLinkedPhone(b.phone);
    if (la && lb) continue; // two different numbers: two people, as far as we know
    const keepA = la !== lb ? la : a.id > b.id;
    out.push(keepA ? { keep: a, drop: b } : { keep: b, drop: a });
  }
  return out;
}