// WhatsApp assistant checks (no network, made-up clients).   node tests/test_agent.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { stripTypeScriptTypes } from "node:module"; import { fileURLToPath, pathToFileURL } from "node:url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), ".."), fn = path.join(root, "supabase", "functions", "wa-agent"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ffk_"));
let bad = 0; const ok = (n, c) => { console.log(c ? "PASS" : "FAIL", n); if (!c) bad++; };
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
fs.copyFileSync(path.join(root, "web", "js", "ai-core.js"), path.join(tmp, "ai-core.js")); fs.copyFileSync(path.join(fn, "assistant.js"), path.join(tmp, "assistant.js"));
const a = await import(pathToFileURL(path.join(tmp, "assistant.js"))), src = fs.readFileSync(path.join(fn, "index.ts"), "utf8");
let good = true; try { stripTypeScriptTypes(src); } catch (e) { good = false; console.log(e.message); } ok("index.ts can be read", good);
const names = src.match(/import \{([^}]+)\} from "\.\/assistant\.js"/)[1].split(",").map((x) => x.trim()); ok("everything index.ts takes from assistant.js exists", names.every((n) => n in a));

const tz = "Asia/Karachi", now = Date.parse("2026-12-25T07:00:00Z");
const ali = { id: 1, client_name: "Ali Raza Austria 3 Nov", phone: "923001111111", visa_country: "Austria", status: "Pending", followup_date: "2026-12-28", followup_time: "11:00 AM", discussion_notes: "**Age:** 30\n\n\n\nCV mil gaya" };
const sara = { id: 2, client_name: "Sara Khan", phone: "923002222222", status: "Pending", discussion_notes: "" }, sara2 = { ...sara, id: 3, client_name: "sara khan", phone: "923003333333" };
const byId = new Map([ali, sara, sara2].map((c) => [c.id, c]));

// memory of the chat
const hist = Array.from({ length: 40 }, (_, i) => ({ body: `baat ${i} ${"x".repeat(1000)}`, reply: "y".repeat(1000), status: "answered", when: "24 Dec" }));
const h = a.chatHistory(hist); ok("all 40 turns are in the memory", hist.every((_, i) => h.includes(`baat ${i} `))); ok("the last 10 turns are complete, old ones short", h.length > 20000 && h.length < 45000); ok("no history is fine", a.chatHistory([]) === "(none)");
const pr = a.assistantPrompt({ now: "", calendar: "", clients: [ali], calls: [], chats: [], history: hist, slots: [], text: "yes", tasks: [{ id: 5, kind: "message", when: "Mon", client_id: 1, payload: { every_days: 3 }, body: "b" }] });
ok("prompt: conversation, notes, repeat, order, own chat", ["ONE CONVERSATION", "notes_of", "repeat_days", '"order"', "my_chat", "my_style", "every 3 days until the client replies"].every((x) => pr.includes(x))); ok("prompt never shows a full number", !pr.includes(ali.phone));

// "yes" to its own offer, promises
ok("yes without a question of ours: thinks again", !!a.thinkAgain({ intent: "confirm" }, "yes", false) && !!a.thinkAgain({ intent: "unclear", updates: [] }, "han", false));
ok("yes to our own question: goes on", !a.thinkAgain({ intent: "confirm" }, "haan", true)); ok("yes that became an order: goes on", !a.thinkAgain({ intent: "update", updates: [{ client_id: 1 }] }, "yes", false));
ok("a promise is not an answer", !!a.thinkAgain({ intent: "question", answer: "Sir, main aap ki chats check kar raha hoon. Ek second dein..." }, "style dekho", false) && !!a.thinkAgain({ intent: "question", answer: "Main abhi poora number dobara pesh karta hoon." }, "x", false));
ok("a real answer is an answer", !a.thinkAgain({ intent: "question", answer: "Aaj 3 follow-ups hain:\n• Ali 10 AM" }, "aaj?", false));

// notes to somebody else
const n = a.notesText(ali, "Naya call: fee 500"); ok("notes: name, country, text and last call", n.startsWith("*Ali Raza Austria 3 Nov*") && n.includes("Country: Austria") && n.includes("*Age:* 30\n\nCV mil gaya") && n.includes("*Last call:*\nNaya call"));
ok("last call is not written twice", !a.notesText({ ...ali, discussion_notes: "Naya call: fee 500" }, "Naya call: **fee** 500").includes("Last call")); ok("no notes: empty", a.notesText(sara) === ""); ok("very long notes fit into one message", a.notesText({ ...ali, discussion_notes: "z".repeat(9000) }).length < 4000);
const send = [{ client_id: 2, said_name: "Sara", message: { text: n, send: "now" } }]; ok("notes wait for haan and are shown", a.confirmText(send, null, byId).includes("CV mil gaya") && a.splitOrder(send, null).later.length === 1 && a.splitOrder(send, null).now.length === 0);
ok("same name twice: he is told which number", /2 clients/.test(a.twinNote(send, byId)) && a.twinNote(send, byId).includes("{#3}")); ok("one of a name: no warning", a.twinNote([{ client_id: 1, message: { text: "x" } }], byId) === "");

// repeat until reply, minutes between messages
const rep = [{ client_id: 1, message: { text: "Salam", send: "now", repeat_days: 3 } }]; ok("repeat is in the question", /har 3 din/.test(a.confirmText(rep, null, byId))); ok("repeat: 1-30 only", a.repeatDays({ message: { repeat_days: 0 } }) === 0 && a.repeatDays({ message: { repeat_days: 99 } }) === 0 && a.repeatDays({}) === 0);
const add = a.addToConfirmed([{ client_id: 1, message: { text: "Salam", send: "now" } }], [{ client_id: 1, status: "Done", message: { text: "", repeat_days: 7 } }]); ok("haan + har hafte + done: all kept", add.updates[0].message.repeat_days === 7 && add.updates[0].message.text === "Salam" && add.updates[0].status === "Done" && !add.left.length);
const many = [1, 2, 3].map((id) => ({ client_id: id, message: { text: "Salam", send: "now", gap_min: 5 } })); ok("5 minutes between messages", a.gapMin(many) === 5 && /har 5 minute/.test(a.confirmText(many, null, byId))); ok("20 seconds become 2 minutes", a.gapMin([{ message: { gap_min: 0.3 } }]) === 2); ok("no gap named: 0", a.gapMin([{ message: {} }, {}]) === 0);

// orders for later
const e = a.cleanExtra({ tasks: [{ kind: "order", text: "Ali ko delete", date: "2027-01-01", time: "11:00 AM", updates: [{ client_id: 1, delete: true, message: { text: "bye", send: "now" }, note: "" }] }] }, { tz, now });
ok("order for later is kept", e.tasks.length === 1 && e.tasks[0].kind === "order" && e.tasks[0].payload.updates[0].delete === true); ok("an order for later never holds a message", !("message" in e.tasks[0].payload.updates[0]));
const e2 = a.cleanExtra({ tasks: [{ kind: "order", text: "kuch", date: "2027-01-01", time: "11:00 AM", updates: [] }, { kind: "order", text: "purana", date: "2026-12-20", time: "11:00 AM", updates: [{ client_id: 1, delete: true }] }, { kind: "reminder", text: "chai", date: "2026-12-26", time: "9:00 AM" }] }, { tz, now });
ok("order without client or in the past is refused, reminder stays", e2.tasks.length === 1 && e2.tasks[0].kind === "reminder" && e2.problems.length === 2);
// what worked before
ok("aaj ki meetings: quick answer", a.quickDay("aaj ki meetings") === 0); ok("yes / no", a.yesNo("han") === "yes" && a.yesNo("nahi") === "no" && a.yesNo("haan aur done kar do") === "");
fs.rmSync(tmp, { recursive: true, force: true }); console.log(bad ? "FAILED " + bad : "ALL PASSED"); process.exitCode = bad ? 1 : 0;
