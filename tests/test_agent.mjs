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
const call = (d, t, s = 600) => ({ call_date: d + "T06:00:00Z", duration_sec: s, crm_notes: t }), calls = [call("2026-11-03", "Pehli baat: **BS** Physics"), call("2026-12-22", "Naya call: fee 500"), call("2026-12-01", "Doosri baat: IELTS")];
const n = a.notesText([{ c: ali, calls }]); ok("notes: name, country, CRM notes", n.startsWith("*Ali Raza Austria 3 Nov*") && n.includes("Country: Austria") && n.includes("*Age:* 30\n\nCV mil gaya"));
ok("notes of every call, newest first, with date", n.indexOf("22 Dec 2026 (10 min)*\nNaya call") > 0 && n.indexOf("1 Dec 2026 (10 min)*\nDoosri baat") > n.indexOf("Naya call") && n.indexOf("3 Nov 2026 (10 min)*\nPehli baat: *BS* Physics") > n.indexOf("Doosri baat"));
const ali2 = { ...ali, id: 9, client_name: "ali raza", phone: "923009999999", discussion_notes: "" }; ok("saved twice: the second entry is found, others are not", a.sameName(ali, [ali, ali2, sara]).map((x) => x.id).join() === "9" && !a.sameName(sara, [ali, sara]).length); ok("one-word names are never joined", !a.sameName({ id: 1, client_name: "Ali" }, [{ id: 2, client_name: "Ali" }]).length);
ok("saved twice: notes of both entries", a.notesText([{ c: ali, calls: [] }, { c: ali2, calls: [call("2026-12-24", "Umar 28, Zoom meeting")] }]).includes("Umar 28, Zoom meeting"));
ok("last call is not written twice", !a.notesText([{ c: { ...ali, discussion_notes: "Naya call: fee 500" }, calls: [call("2026-12-22", "Naya call: **fee** 500")] }]).includes("📞")); ok("no notes: empty", a.notesText([{ c: sara, calls: [call("2026-12-22", "")] }]) === ""); ok("9000 letters are sent whole, never over 20000", a.notesText([{ c: { ...ali, discussion_notes: "z".repeat(9000) }, calls: [] }]).includes("z".repeat(9000)) && a.notesText([{ c: { ...ali, discussion_notes: "z".repeat(50000) }, calls: [] }]).length <= 20000);
const send = [{ client_id: 2, said_name: "Sara", message: { text: n, send: "now" } }]; ok("notes wait for haan and are shown", a.confirmText(send, null, byId).includes("CV mil gaya") && a.splitOrder(send, null).later.length === 1 && a.splitOrder(send, null).now.length === 0);
ok("same name twice: he is told which number", /2 clients/.test(a.twinNote(send, byId)) && a.twinNote(send, byId).includes("{#3}")); ok("one of a name: no warning", a.twinNote([{ client_id: 1, message: { text: "x" } }], byId) === "");

const self = a.notesToSelf({ intent: "update", updates: [{ client_id: 1, notes_of: 1, note: "bheje gaye", message: { send: "now" } }] }, byId); ok("a client never gets his own CRM notes: shown here instead", self.intent === "question" && self.show === "notes" && self.show_ids[0] === 1 && !self.updates.length);
ok("notes to another person stay an order", a.notesToSelf({ intent: "update", updates: [{ client_id: 2, notes_of: 1 }] }, byId).updates.length === 1);
// his fixed form
const fr = { start: "*Assalam-o-Alaikum.*\n\n*Hope you are doing well.*", end: "*Best regards,*\n*Test Name*\n*Test Company*" }, want = fr.start + "\n\nPlease share your CV.\n\n" + fr.end;
for (const [k, x] of [["only the middle", "please share your CV."], ["greeting in one line", "Assalam-o-Alaikum. Hope you are doing well. Please share your CV."], ["whole form already there", want], ["other greeting and end", "Hello Sir,\nI hope you're doing well!\n\nPlease share your CV.\n\nKind regards,\nSomebody"], ["Assalam u alaikum sir", "Assalam u Alaikum Sir,\n\nPlease share your CV."]]) ok("form: " + k, a.frameMessage(x, fr) === want);
ok("form: words inside stay", a.frameMessage("We hope to hear from you.\nHope is not the plan, with regards to fees.", fr).includes("We hope to hear from you.\nHope is not the plan, with regards to fees.")); ok("no form set: text unchanged", a.frameMessage("Hello, ok", {}) === "Hello, ok");
const fa = a.frameAll([{ client_id: 1, message: { text: "x y" } }, { client_id: 1, message: { text: "mera lafz", as_is: true } }, { client_id: 1, initial: "Austria", message: { text: "i" } }, { client_id: 1, status: "Done" }], fr); ok("form: not for initial messages or his exact words", fa[0].message.text.startsWith("*Assalam") && fa[1].message.text === "mera lafz" && fa[2].message.text === "i" && !fa[3].message);
ok("bold on every line of its own", a.cleanSettings({ msg_end: "*Best regards,\nTest\nCompany*" }).msg_end === "*Best regards,*\n*Test*\n*Company*");
// initial messages of all countries, numbers one by one
const li = a.readInitials("Austria ka initial message:\nHello from Austria text\n\nline two\n\n*Sweden ka initial message*\nSweden text is here, long\nGermany ka initial massage: Germany text on the same line"); ok("many countries in one message, word for word", li.length === 3 && li[0].text === "Hello from Austria text\n\nline two" && li[1].country === "Sweden" && li[2].text === "Germany text on the same line", li);
ok("an order is not a title", !a.readInitials("isko Austria ka initial message kar do").length && !a.initialTitle("Austria ka initial message kar do") && !a.initialTitle("isko Austria ka initial message") && a.initialTitle("Austria ka initial message") === "Austria"); ok("words before the title: not a list", !a.readInitials("Ali ko bhejo\nAustria ka initial message:\nabc abc abc abc abc").length);
ok("several numbers in one message", a.bareNumbers("+92 300 1111111\n03002222222").join() === "923001111111,923002222222" && !a.bareNumbers("923001111111").length && !a.bareNumbers("923001111111 Ali\n923002222222").length);
const cn = a.checkNew([{ create: { name: "", phone: "923005550001", country: "Austria" }, initial: "Austria" }, { create: { name: "Ali", phone: "923005550009" } }], ["+92 300 5550001"]); ok("no name: Lead + last digits", cn.updates[0].create.name === "Lead 0001"); ok("a number he never wrote is not used", cn.updates[1].create.phone === "" && cn.problems.length === 1);
const eq = a.confirmText([1, 2, 3].map((id) => ({ client_id: id, message: { text: "Same text", send: "now" } })), null, byId); ok("same text to many: shown once with all names", eq.split("Same text").length === 2 && (eq.match(/📤/g) || []).length === 3);
// no content given
const ask = (m, more = {}) => a.askMiddle({ intent: "update", updates: [{ client_id: 1, message: { text: "made up", ...m }, ...more }] }, byId);
ok("message ordered without content: he is asked, with the name", /Ali Raza.*beech mein kya/.test(ask({ about: "" }))); ok("only the words of the order: also asked", [ "follow up message", "Ali Raza ko follow-up message bhej do", "message kar do" ].every((x) => ask({ about: x }))); ok("empty text and empty content: asked", !!ask({ about: "", text: "" }));
ok("numbers right before the command, only the last run of them", a.numbersBefore([{ body: "923001110000" }, { body: "Ali ko done karo" }, { body: "+92 300 1111111" }, { body: "03002222222\n03003333333" }]).join() === "923001111111,923002222222,923003333333" && !a.numbersBefore([{ body: "923001110000" }, { body: "haan" }]).length);
ok("asks for the prepared message", ["Samiullah ka Tuesday wala message dikhao jo bana kar rakha hai", "mujhe dikhao kaun sa message bana kar rakha hai tumne", "kon sa message set hai Ali ka"].every(a.asksReady) && !["Ali ko message bhej do", "message bana kar rakh lo Ali ke liye", "Ali ka number kya hai", "Ali ne kya message kiya"].some(a.asksReady));
ok("prepared message: the real one, or none", a.readyText([1], [{ client_id: 1, body: "Real text", when: "Tue, 10:00 AM" }], byId).includes("Tue, 10:00 AM:\n\nReal text") && /abhi koi message bana kar nahi/.test(a.readyText([2], [{ client_id: 1, body: "x" }], byId))); ok("client named in a sentence, place not needed", a.namedIn("ali raza ka message", [ali, sara]).map((c) => c.id).join() === "1");
ok("short real content is content", !["cv", "fee ka pucho", "office aa rahe hain?", "سی وی بھیج دیں"].some((x) => ask({ about: x })));
ok("content given, own words, 'khud', initial, notes, field missing: not asked", ![ask({ about: "cv bhej de" }), ask({ about: "khud" }), ask({ about: "", as_is: true }), ask({ about: "" }, { initial: "Austria" }), ask({ about: "" }, { notes_of: 2 }), ask({})].some(Boolean));
const need = "Austria ka initial message save nahi hai, is liye abhi kuch nahi kiya."; ok("pasted answer is the initial message, a short order is not", a.pastedInitial(need, "This is a test company.\n\n" + "Kindly share your CV. ".repeat(5)) === "Austria" && !a.pastedInitial(need, "is ko sirf save kar do") && !a.pastedInitial("kuch aur", "x\n".repeat(90)));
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
