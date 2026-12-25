// The whole WhatsApp agent (index.ts) with a made-up database, WhatsApp and AI. Nothing leaves the computer.   node tests/test_agent_flow.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { stripTypeScriptTypes } from "node:module"; import { fileURLToPath, pathToFileURL } from "node:url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), ".."), fn = path.join(root, "supabase", "functions", "wa-agent"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ffk_"));
let bad = 0; const ok = (n, c, x) => { console.log(c ? "PASS" : "FAIL", n, c ? "" : JSON.stringify(x ?? "").slice(0, 900)); if (!c) bad++; };

// ---- database in memory
const U = "u1", T = {}; let id = 1000;
const DEF = { wa_messages: { jid: "", error: "", by_user: false, send_at: null, sent_at: null, for_followup_at: null, analyzed: false }, wa_commands: { reply: "", changes: [], pending: null }, wa_tasks: { status: "active", repeat: "", payload: {}, client_id: null } };
class Q {
  constructor(t) { this.t = t; this.f = []; this.op = "select"; T[t] ??= []; }
  select() { this.ret = true; return this; } insert(r) { this.op = "insert"; this.v = r; return this; } update(r) { this.op = "update"; this.v = r; return this; } delete() { this.op = "delete"; return this; }
  eq(k, v) { this.f.push((r) => r[k] === v); return this; } neq(k, v) { this.f.push((r) => (typeof r[k] === "object" ? JSON.stringify(r[k]) : r[k]) !== v); return this; }
  in(k, l) { this.f.push((r) => l.includes(r[k])); return this; } is(k, v) { this.f.push((r) => (r[k] ?? null) === v); return this; } not(k, _o, v) { this.f.push((r) => (r[k] ?? null) !== v); return this; }
  gte(k, v) { this.f.push((r) => r[k] != null && r[k] >= v); return this; } lte(k, v) { this.f.push((r) => r[k] != null && r[k] <= v); return this; } lt(k, v) { this.f.push((r) => r[k] < v); return this; }
  or(s) { if (/kind\.eq\.followup,for_followup_at\.is\.null/.test(s)) this.f.push((r) => r.kind === "followup" || r.for_followup_at == null); return this; }
  order(k, o) { this.o = [k, o?.ascending !== false]; return this; } limit(n) { this.n = n; return this; } range(a, b) { this.n = b + 1; this.a = a; return this; } single() { this.one = 1; return this; } maybeSingle() { this.one = 2; return this; }
  then(res, rej) { return Promise.resolve().then(() => this.run()).then(res, rej); }
  run() {
    const all = T[this.t]; let rows = all.filter((r) => this.f.every((f) => f(r)));
    if (this.op === "insert") { rows = [].concat(this.v).map((v) => ({ id: ++id, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...(DEF[this.t] || {}), ...v })); all.push(...rows); }
    if (this.op === "update") rows.forEach((r) => Object.assign(r, structuredClone(this.v)));
    if (this.op === "delete") { T[this.t] = all.filter((r) => !rows.includes(r)); if (this.t === "clients") T.wa_tasks = (T.wa_tasks || []).filter((x) => !rows.some((r) => r.id === x.client_id)); }
    if (this.o) rows = [...rows].sort((a, b) => (a[this.o[0]] > b[this.o[0]] ? 1 : -1) * (this.o[1] ? 1 : -1));
    if (this.n) rows = rows.slice(this.a || 0, this.n);
    rows = structuredClone(rows);
    return this.one ? { data: rows[0] ?? null, error: this.one === 1 && !rows[0] ? { message: "no row" } : null } : { data: rows, error: null };
  }
}
globalThis.__db = { from: (t) => new Q(t), auth: { getUser: async () => ({ data: {} }) } };
// ---- WhatsApp server and Gemini
const SENT = []; let AI = [], PROMPTS = [];
globalThis.fetch = async (url, o = {}) => {
  const J = (x) => new Response(JSON.stringify(x), { status: 200 }), b = o.body ? JSON.parse(o.body) : {}; url = String(url);
  if (url.includes("generativelanguage")) { PROMPTS.push(b.contents[0].parts[0].text); const a = AI.shift(); if (!a) throw new Error("no AI answer left"); return J({ candidates: [{ content: { parts: [{ text: JSON.stringify(a) }] } }] }); }
  if (url.includes("fetchInstances")) return J([{ ownerJid: "923000000000@s.whatsapp.net" }]);
  if (url.includes("whatsappNumbers")) return J([{ exists: true, jid: `${b.numbers[0]}@s.whatsapp.net` }]);
  if (url.includes("sendText")) { SENT.push({ to: b.number, text: b.text }); return J({ key: { id: "E" + ++id, remoteJid: `${b.number}@s.whatsapp.net` } }); }
  if (url.includes("connectionState")) return J({ instance: { state: "open" } });
  return J({});
};
let serve, jobs = []; const env = { SUPABASE_URL: "http://x", SUPABASE_SERVICE_ROLE_KEY: "k", CRON_SECRET: "test" };
globalThis.Deno = { env: { get: (k) => env[k] }, serve: (f) => { serve = f; } }; globalThis.EdgeRuntime = { waitUntil: (p) => jobs.push(p) };
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
for (const f of ["assistant.js", "templates.js"]) fs.copyFileSync(path.join(fn, f), path.join(tmp, f)); fs.copyFileSync(path.join(root, "web", "js", "ai-core.js"), path.join(tmp, "ai-core.js"));
fs.writeFileSync(path.join(tmp, "index.mjs"), stripTypeScriptTypes(fs.readFileSync(path.join(fn, "index.ts"), "utf8")).replace(/import webpush.*\n/, "const webpush = {};\n").replace(/import \{ createClient \}.*\n/, "const createClient = () => globalThis.__db;\n"));
await import(pathToFileURL(path.join(tmp, "index.mjs")));

const HOOK = "a".repeat(24), ago = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const idle = async () => { while (jobs.length) await jobs.shift(); };
const post = async (data) => { await serve(new Request(`http://x/?hook=${HOOK}`, { method: "POST", body: JSON.stringify({ event: "messages.upsert", sender: "923000000000@s.whatsapp.net", data }) })); await idle(); };
const say = async (text, ...ai) => { AI = ai; PROMPTS = []; const n = SENT.length; await post({ key: { id: "M" + ++id, fromMe: true, remoteJid: "923000000000@s.whatsapp.net" }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) }); return SENT.slice(n); };
const fromClient = (phone, text) => post({ key: { id: "C" + ++id, fromMe: false, remoteJid: `${phone}@s.whatsapp.net` }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) });
const cron = async () => { const n = SENT.length; await serve(new Request("http://x/", { method: "POST", headers: { "x-cron-secret": "test" }, body: "{}" })); await idle(); return SENT.slice(n); };
const last = () => T.wa_commands.at(-1), me = (l) => l.filter((m) => m.to === "923000000000").map((m) => m.text).join("\n"), to = (l, p) => l.filter((m) => m.to === p);
const ALI = "923001111111", SARA = "923002222222", OMAR = "923004444444";
function reset() {
  for (const k of Object.keys(T)) T[k] = [];
  T.wa_settings = [{ user_id: U, enabled: true, enabled_at: ago(500), mode: "manual", agent_enabled: false, evo_url: "http://evo", evo_key: "k", instance: "i", webhook_token: HOOK, daily_cap: 20, start_hour: 0, end_hour: 24, min_gap_min: 8, max_gap_min: 35, work_days: "0,1,2,3,4,5,6", conn_state: "open", last_error: "", templates: [], initial_messages: [] }];
  T.user_settings = [{ user_id: U, gemini_api_key: "k", timezone: "Asia/Karachi" }]; T.profiles = [{ id: U, role: "admin" }]; T.app_config = [{ id: 1, service_enabled: true }]; T.push_subscriptions = []; T.webinar_templates = []; T.call_logs = [{ id: 1, owner_id: U, client_phone: ALI, client_name: "Ali", call_date: ago(30), duration_sec: 60, crm_notes: "**Fee:** 500 euro" }];
  T.clients = [["1", "Ali Raza", ALI, "Age 30\nCV mil gaya"], ["2", "Sara Khan", SARA, ""], ["3", "Omar Butt", OMAR, "x"]].map(([i, n, p, d]) => ({ id: +i, owner_id: U, client_name: n, phone: p, discussion_notes: d, status: "Pending", visa_country: "Austria", followup_date: "2030-01-01", followup_time: "11:00 AM", followup_at: "2030-01-01T06:00:00.000Z", chained_next_steps: [], updated_at: ago(1) }));
}
const up = (u, more = {}) => ({ intent: "update", updates: [].concat(u), ...more });

// 1. notes of one client to another person
reset(); let r = await say("ali raza k crm notes sara khan ko bhej do", up({ client_id: 2, said_name: "sara khan", notes_of: 1, message: { text: "", send: "now" } }));
ok("notes: real notes shown first, nothing sent yet", /CV mil gaya/.test(me(r)) && /Fee:\* 500/.test(me(r)) && /Bhej dun/.test(me(r)) && !to(r, SARA).length, r);
r = await say("han", { intent: "confirm" }); ok("notes: after haan Sara gets them, word for word", to(r, SARA).length === 1 && /^\*Ali Raza\*/.test(to(r, SARA)[0].text) && /CV mil gaya/.test(to(r, SARA)[0].text) && !to(r, ALI).length, r);
r = await say("sara khan k notes ali raza ko bhej do", up({ client_id: 1, said_name: "ali raza", notes_of: 2, message: { text: "", send: "now" } })); ok("no notes in the CRM: he is told, nothing sent", /koi notes nahi/.test(me(r)) && !to(r, ALI).length && !/Bhej dun/.test(me(r)), r);
r = await say("ali raza k notes yahan likh do", { intent: "question", show: "notes", show_ids: [1], answer: "• Status: Pending" }); ok("notes here: the real ones, not a summary by the AI", /CV mil gaya/.test(me(r)) && !/Status: Pending/.test(me(r)), r);

// 2. yes to its own offer, long memory
reset(); T.wa_commands = [{ id: 1, owner_id: U, body: "purani baat zebra", reply: "ok zebra", status: "answered", changes: [], pending: null, created_at: ago(90) }, { id: 2, owner_id: U, body: "ali ke notes?", reply: "Yahan likh dun?", status: "answered", changes: [], pending: null, created_at: ago(1) }];
r = await say("yes", { intent: "confirm" }, { intent: "question", show: "notes", show_ids: [1] }); ok("yes to an offer is carried out", /CV mil gaya/.test(me(r)) && PROMPTS.length === 2, r); ok("a talk from 4 days ago is still known", /zebra/.test(PROMPTS[0])); ok("the second try names the reason", /yes to what you offered/.test(PROMPTS[1]));
r = await say("yes", { intent: "confirm" }, { intent: "confirm" }); ok("never more than one extra try", PROMPTS.length === 2 && /Kis cheez/.test(me(r)), r);
r = await say("pehle maine zebra ka kya kaha tha", { intent: "lookup", lookup: [{ tool: "my_chat", words: ["zebra"] }] }, { intent: "question", answer: "Aap ne zebra kaha tha." }); ok("it can look into the old chat", /purani baat zebra/.test(PROMPTS[1].split("DETAILS YOU ASKED FOR")[1] || ""), PROMPTS.length);

// 3. the same message every 3 days until the client replies
reset(); const M = { text: "Salam, aap ka plan?", send: "now", repeat_days: 3 }; r = await say("ali raza ko har 3 din baad yeh message, pehla abhi", up({ client_id: 1, said_name: "ali raza", message: M })); ok("repeat: asked first", /har 3 din/.test(me(r)) && !to(r, ALI).length, r);
r = await say("haan", { intent: "confirm" }); let t = T.wa_tasks.at(-1); ok("repeat: first one goes now, next in 3 days", to(r, ALI).length === 1 && t?.kind === "message" && Math.abs(Date.parse(t.due_at) - Date.now() - 3 * 864e5) < 6e4, [r, t]);
r = await cron(); ok("repeat: nothing before its day", !r.length, r);
const due = (x) => Object.assign(x, { created_at: ago(1), due_at: ago(0.02), run_at: ago(0.02) }); due(T.wa_tasks.at(-1)); r = await cron(); t = T.wa_tasks.at(-1); ok("repeat: goes on its day, once, and he is told", to(r, ALI).length === 1 && to(r, ALI)[0].text === M.text && /chala gaya/.test(me(r)), r); ok("repeat: the next date is 3 days on", t.status === "active" && Date.parse(t.due_at) > Date.now() + 2.9 * 864e5 && t.payload.sent === 1, t);
r = await cron(); ok("repeat: the next run does not send again", !to(r, ALI).length, r);
await fromClient(ALI, "Ji main interested hun"); due(T.wa_tasks.at(-1)); r = await cron(); ok("repeat: stops when the client replied", !to(r, ALI).length && T.wa_tasks.at(-1).status === "done" && /reply aa chuka/.test(me(r)), r);
reset(); T.wa_tasks = [{ id: 9, owner_id: U, client_id: 1, kind: "message", body: "b", payload: { text: "Salam", every_days: 3, sent: 14 }, status: "active", repeat: "", created_at: ago(900), due_at: ago(0.02), run_at: ago(0.02) }]; r = await cron(); ok("repeat: ends by itself after 15", to(r, ALI).length === 1 && T.wa_tasks[0].status === "done", r);
reset(); T.wa_settings[0].enabled = false; T.wa_tasks = [{ id: 9, owner_id: U, client_id: 1, kind: "message", body: "b", payload: { text: "Salam", every_days: 3, sent: 0 }, status: "active", repeat: "", created_at: ago(90), due_at: ago(0.02), run_at: ago(0.02) }]; r = await cron(); ok("repeat: agent off = nothing sent, he is told", !to(r, ALI).length && /Agent OFF/.test(me(r)) && !T.wa_messages.length, r);
reset(); await say("ali raza ko har hafte", up({ client_id: 1, said_name: "ali raza", message: { ...M, repeat_days: 7 } })); await say("haan", { intent: "confirm" }); r = await say("undo", { intent: "undo" }); ok("repeat: undo removes it", !T.wa_tasks.some((x) => x.status === "active"), T.wa_tasks);

// 4. done now, deleted in a week
const later = { kind: "order", text: "Omar Butt ko CRM se delete karna", date: new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10), time: "11:00 AM", updates: [{ client_id: 3, delete: true }] };
reset(); r = await say("omar butt ko done karo aur hafte baad delete kar dena", up({ client_id: 3, said_name: "omar butt", status: "Done" }, { tasks: [later] })); ok("order for later: done now, delete waits", T.clients.length === 3 && T.clients[2].status === "Done" && T.wa_tasks.at(-1)?.kind === "order" && me(r).includes(OMAR), r);
due(T.wa_tasks.at(-1)); r = await cron(); ok("order for later: carried out on its day, he is told", T.clients.length === 2 && /delete kar diya/.test(me(r)), r); await cron(); ok("order for later: only once", T.wa_commands.filter((c) => /^\(order\)/.test(c.body)).length === 1);
r = await say("undo", { intent: "undo" }); ok("order for later: undo brings the client back", T.clients.some((c) => c.id === 3), r);
reset(); await say("omar butt hafte baad delete", up([], { tasks: [later] })); await fromClient(OMAR, "Mujhe process karna hai"); due(T.wa_tasks.at(-1)); r = await cron(); ok("client replied meanwhile: not deleted, he is told", T.clients.length === 3 && /delete NAHI/.test(me(r)), r);

// 5. many clients, 5 minutes apart
reset(); await say("in sab ko 5 5 minute baad", up([1, 2, 3].map((i) => ({ client_id: i, message: { text: "Salam " + i, send: "now", gap_min: 5 } })))); r = await say("haan", { intent: "confirm" }); const at = T.wa_messages.filter((m) => m.status === "scheduled").map((m) => Date.parse(m.send_at)); ok("5 minutes between the messages", at.length === 3 && Math.abs(at[1] - at[0] - 3e5) < 5000 && Math.abs(at[2] - at[1] - 3e5) < 5000, T.wa_messages);
r = await cron(); ok("only the first one goes at once", r.filter((m) => m.to !== "923000000000").length === 1, r);

// 6. what worked before
reset(); r = await say("ali raza ko message karo", up({ client_id: 1, said_name: "ali raza", message: { text: "Hello", send: "now" } })); r = await say("nahi", { intent: "cancel" }); ok("nahi = nothing is sent", !to(SENT.slice(-2), ALI).length && /nahi bheja/.test(me(r)), r);
r = await say("sara khan ka note: documents ready", up({ client_id: 2, said_name: "sara khan", note: "Documents ready" })); ok("a note is saved at once", /Documents ready/.test(T.clients[1].discussion_notes), r);
fs.rmSync(tmp, { recursive: true, force: true }); console.log(bad ? "FAILED " + bad : "ALL PASSED"); process.exit(bad ? 1 : 0);
