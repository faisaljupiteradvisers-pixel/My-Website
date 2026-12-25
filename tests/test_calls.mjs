// Call notes: nothing of a recording may get lost. Fake Groq and Gemini, no internet. node test_calls.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), ".."), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ffk_"));
fs.copyFileSync(path.join(root, "web", "js", "ai-core.js"), path.join(tmp, "ai-core.mjs"));
const m = await import(pathToFileURL(path.join(tmp, "ai-core.mjs"))); let bad = 0;
const ok = (n, c, x) => { console.log((c ? "PASS " : "FAIL ") + n + (c || x === undefined ? "" : " " + JSON.stringify(x).slice(0, 400))); if (!c) bad++; };
const wait = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => wait(f, ms > 1000 && ms < 10000 ? 1 : ms, ...a); // no real pauses between tries
// a made-up Ogg Vorbis file: header pages, then one page per second at 16 kHz
const page = (g, seq, type, body) => { const b = new Uint8Array(28 + body.length), d = new DataView(b.buffer); b.set([79, 103, 103, 83, 0, type]); d.setBigInt64(6, BigInt(g), true); d.setUint32(14, 7, true); d.setUint32(18, seq, true); b[26] = 1; b[27] = body.length; b.set(body, 28); return b; };
const ogg = (sec) => { const id = new Uint8Array(30); id.set([1, 118, 111, 114, 98, 105, 115]); new DataView(id.buffer).setUint32(12, 16000, true); const l = [page(0, 0, 2, id), page(0, 1, 0, new Uint8Array(20))]; for (let i = 1; i <= sec; i++) l.push(page(i * 16000, i + 1, i === sec ? 4 : 0, new Uint8Array(40).fill(i % 251))); return new Uint8Array(Buffer.concat(l)); };
const pages = (b) => { const o = []; for (let i = 0; i < b.length;) { const n = 28 + b[i + 27]; o.push({ g: Number(new DataView(b.buffer, b.byteOffset + i).getBigInt64(6, true)) / 16000, fill: b[i + 28], type: b[i + 5], crc: new DataView(b.buffer, b.byteOffset + i).getUint32(22, true) }); i += n; } return o; };
const cut = m.splitAudio(ogg(1500)); ok("25 minutes are cut into pieces", cut.length === 2 || cut.length === 3, cut.length);
const got = new Set(cut.flatMap((c) => pages(c.bytes).slice(2).map((p) => p.fill))); ok("no second is lost between the pieces", got.size === 251 && cut.every((c, i) => !i || c.start <= cut[i - 1].end));
ok("each piece is a file of its own: headers, own time, end mark, checksum", cut.every((c) => { const p = pages(c.bytes); return p[0].type === 2 && p[2].g <= 3 && p.at(-1).type & 4 && p.every((x) => x.crc) && Math.abs(p.at(-1).g - (c.end - c.start)) < 3; }));
ok("a short call stays whole", m.splitAudio(ogg(300)).length === 1); ok("other formats are left alone", m.splitAudio(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])) === null);
const adts = (n, size = 50) => { const f = new Uint8Array(size).fill(9); f.set([0xff, 0xf1, 0x60, 0x80 | (size >> 11), (size >> 3) & 255, ((size & 7) << 5) | 31, 0xfc]); return new Uint8Array(Buffer.concat(Array(n).fill(f))); };
const long = m.splitAudio(adts(Math.ceil(1500 * 16000 / 1024))); ok("phone recordings (.aac) are cut too", long.length >= 2 && long.every((c) => c.bytes[0] === 0xff && c.bytes[1] === 0xf1) && long.at(-1).end > 1495);
const m4 = Buffer.from(m.aacToM4a(adts(10))), stco = m4.readUInt32BE(m4.indexOf("stco") + 12); ok("phone recording as .m4a for Groq", m4.toString("latin1", 4, 8) === "ftyp" && m4.length - stco === 430 && m4.toString("latin1", stco - 4, stco) === "mdat" && m4[stco] === 9 && m.aacToM4a(ogg(3)) === null);
// reading the lines
const h = m.readHeard("TYPE: zoom\n[00:01] Me: Salam\n[00:03] **Client:** Walaikum\nji\nClient: haan"); ok("lines of the listener", h.type === "zoom" && h.text === "Me: Salam\nClient: Walaikum ji\nClient: haan", h);
ok("a stuck model's repeats are dropped", m.readHeard("Me: a\n" + "Client: haan ji\n".repeat(50)).text.split("\n").length < 6);
ok("missing facts are found", m.missingFacts(["Client: Age 32", "Consultant: fee 5 Lakh PKR", "Client: IELTS 7.0", "Client: owns apartment near Lahore canal", "Client: Name is Ali"], "Age: 32\nIELTS 7").join("|") === "Consultant: fee 5 Lakh PKR|Client: owns apartment near Lahore canal");
ok("call me in a little while = the same day", /thori der baad.*45 minutes after the call/.test(m.buildPrompt({ mode: "pc", me: "A", tz: "Asia/Karachi", slots: [] })));
const ch = (w, x = "") => m.modelChain(x, w);
ok("the work is shared: every kind starts with another model", new Set(["listen", "notes", "agent", "small"].map((w) => ch(w)[0])).size === 4);
ok("strong work ends with the light models", ["notes", "agent", "small"].every((w) => /-lite$/.test(ch(w).at(-1)) && !/-lite$/.test(ch(w)[0]) && ch(w).length > 5));
ok("retired names count as recommended, the light choice stays first", ch("notes", "gemini-3.5-flash").join() === ch("notes").join() && ch("notes", "gemini-3.5-flash-lite")[0] === "gemini-3.5-flash-lite" && m.realModel("gemini-3.7-flash") === "gemini-3.8-flash");
// a model that is busy, used up, slow or gives rubbish never stops the work (made-up Google)
{ const real = globalThis.fetch, seen = []; let act = () => 200;
  globalThis.fetch = async (u, o) => { const name = String(u).match(/models\/([^:]+):/)[1]; seen.push(name); const a = act(name, seen.length);
    if (a === "slow") return await new Promise((_, no) => { const t = setTimeout(() => no(Object.assign(new Error("timeout"), { name: "TimeoutError" })), 60000); t.unref(); o.signal.addEventListener("abort", () => no(Object.assign(new Error("timeout"), { name: "TimeoutError" }))); });
    return { ok: a === 200 || a === "bad", status: a === "bad" ? 200 : a, json: async () => (a === 200 ? { candidates: [{ content: { parts: [{ text: JSON.stringify({ by: name }) }] } }] } : a === "bad" ? { candidates: [{ content: { parts: [{ text: "Sorry" }] } }] } : { error: { message: "x" } }) }; };
  const go = async (f, fast, model) => { seen.length = 0; act = f; const t = Date.now(); let r; try { r = (await m.askGeminiJson("x", { key: "k", model, ...(fast ? { deadline: Date.now() + 40000 } : {}) })).by; } catch (e) { r = e.code; } return { r, n: seen.length, ms: Date.now() - t }; };
  const A = ch("agent"), Sm = ch("small"); let x = await go((n) => (n === A[0] ? 503 : 200), true); ok("agent: busy model, the next one answers at once", x.r === A[1] && x.ms < 1500);
  x = await go((n) => (/-lite$/.test(n) ? 200 : 429), true); ok("agent: every strong model used up, the light one answers", x.r === A.find((n) => /-lite$/.test(n)) && x.ms < 1500);
  x = await go((n) => (n === A[0] ? "bad" : 200), true); ok("agent: unreadable answer, the next one answers", x.r === A[1]);
  x = await go(() => 429, true); ok("agent: nothing left: 'quota', each model asked once", x.r === "quota" && x.n === A.length); x = await go(() => 403, true); ok("agent: wrong key is told", x.r === "key");
  x = await go((n) => (n === Sm[0] ? 503 : 200), false); ok("small work: busy model, the next one answers", x.r === Sm[1] && x.ms < 1500);
  x = await go((n) => (n === A[0] ? "slow" : 200), true); ok("agent: slow model, the next one joins after 12 seconds", x.r === A[1] && x.ms > 11000 && x.ms < 14000);
  x = await go((n) => (/-lite$/.test(n) ? 200 : "slow"), true); ok("agent: all strong models hang: a light one answers before the deadline", /-lite$/.test(x.r) && x.ms < 30000);
  globalThis.fetch = real; }
{ // the notes model never answers (real case, 25 Dec): the next one joins, the call is finished in one run
  const real = globalThis.fetch, seen = [], stopped = []; let mode = "one"; const N = ch("notes");
  globalThis.fetch = async (u, o) => { const name = String(u).match(/models\/([^:]+):/)[1], sound = !!JSON.parse(o.body).contents[0].parts[1]; seen.push(name);
    if (!sound && (mode === "all" || (mode === "one" && name === N[0]))) return await new Promise((_, no) => { const k = wait(() => {}, 60000); o.signal.addEventListener("abort", () => { clearTimeout(k); stopped.push(name); no(Object.assign(new Error("aborted"), { name: "AbortError" })); }); });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: sound ? "TYPE: call\nMe: " + Array.from({ length: 90 }, (_, i) => "lafz" + i).join(" ") : JSON.stringify({ is_meaningful_call: true, recording_type: "call", facts: [], crm_notes: "Age: 30" }) }] } }] })); };
  const go = async (ms) => { seen.length = stopped.length = 0; const t = Date.now(); let r; try { r = await m.analyzeCall(new Blob([ogg(100)], { type: "audio/ogg" }), { key: "k", mode: "pc", tz: "Asia/Karachi", slots: [], deadline: t + ms }); } catch (e) { r = { err: e.code }; } return { r, ms: Date.now() - t }; };
  const [x] = await Promise.all([go(60000)]); ok("calls: silent notes model, the next one joins after 25 seconds and the silent one is stopped", x.r.crm_notes === "Age: 30" && x.ms > 24000 && x.ms < 28000 && stopped.includes(N[0]), { ms: x.ms, r: x.r });
  mode = "all"; const y = await go(20000); ok("calls: all silent: stops before the end of the run and goes on in the next", ["more", "net"].includes(y.r.err) && y.ms < 19500, { ms: y.ms, r: y.r });
  globalThis.fetch = real; }
ok("fields without content are not shown", !/not clear|Specified/i.test(m.formatResult({ crm_notes: "Client Profile:\nAge: (not clear)\nEducation: BS\nCity: Not specified" }).crm_notes) && m.formatResult({ crm_notes: "Age: 30 (not clear)" }).crm_notes.includes("Age: 30 (not clear)"));
// the whole way with fake engines
let calls, gem, grq; const words = (n, w = "baat") => Array.from({ length: n }, (_, i) => w + i).join(" ");
globalThis.fetch = async (url, o) => {
  if (/groq/.test(url)) { calls.groq.push({ model: o.body.get("model"), lang: o.body.get("language"), name: o.body.get("file").name }); const x = grq(calls.groq.length); return new Response(JSON.stringify(x.body ?? { segments: x }), { status: x.status || 200 }); }
  const b = JSON.parse(o.body), text = b.contents[0].parts[0].text, kind = b.contents[0].parts[1] ? "listen" : /MISSING FACTS/.test(text) ? "fix" : "notes"; calls[kind].push(text);
  const x = gem(kind, calls[kind].length, text); return x.status ? new Response(JSON.stringify({ error: { message: "x" } }), { status: x.status }) : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: typeof x === "string" ? x : JSON.stringify(x) }] } }] }));
};
const run = async (o = {}, bytes = ogg(100), type = "audio/ogg") => { calls = { groq: [], listen: [], notes: [], fix: [] }; try { return await m.analyzeCall(new Blob([bytes], { type }), { key: "k", groqKey: "g", mode: "pc", tz: "Asia/Karachi", slots: [], ...o }); } catch (e) { return { err: e.code, msg: e.message }; } };
const NOTES = { is_meaningful_call: true, recording_type: "call", facts: ["Client: age 32"], crm_notes: "Client Profile:\nAge: 32" }, seg = (n) => [{ start: 1, end: 9, text: words(n, "groq") }];
grq = () => seg(80); gem = (k) => (k === "listen" ? "TYPE: call\n[00:01] Me: " + words(90) : NOTES);
let r = await run(); ok("both engines hear the call and the notes are made from both texts", calls.groq.length === 1 && calls.listen.length === 1 && calls.notes.length === 1 && /baat89/.test(calls.notes[0]) && /groq79/.test(calls.notes[0]), calls);
ok("Groq: big model, told that it is Urdu", calls.groq[0].model === "whisper-large-v3" && calls.groq[0].lang === "ur"); ok("the whole conversation is saved, not a short version", r.conversation === "Me: " + words(90));
gem = (k, n) => (k === "listen" ? "TYPE: call\nMe: " + words(n === 1 ? 10 : 85) : NOTES); r = await run(); ok("too little written: listened to again", calls.listen.length === 2 && /baat84/.test(r.conversation));
gem = (k) => (k === "listen" ? "TYPE: call\nMe: " + words(9) : NOTES); r = await run(); ok("Gemini keeps leaving things out: Groq's text fills the gap", /groq79/.test(r.conversation) && /baat8/.test(r.conversation));
grq = () => ({ status: 429 }); r = await run({ deadline: Date.now() + 60000 }); ok("both poor: tried again later, no poor notes are saved", r.err === "net" && !calls.notes.length, r);
grq = (n) => (n === 1 ? { status: 429 } : seg(80)); gem = (k) => (k === "listen" ? "TYPE: call\nMe: " + words(90) : NOTES); await run(); ok("limit of the big Groq model: the small one, still in Urdu", calls.groq.length === 2 && calls.groq[1].model === "whisper-large-v3-turbo" && calls.groq[1].lang === "ur");
grq = () => seg(80); gem = (k) => (k === "listen" ? "TYPE: call\nMe: " + words(90) : k === "fix" ? { crm_notes: "Client Profile:\nAge: 32\nBudget: 41 Lakh" } : { ...NOTES, facts: ["Client: age 32", "Client: budget 41 Lakh"] }); r = await run(); ok("a fact missing in the notes is put in", calls.fix.length === 1 && /budget 41/.test(calls.fix[0]) && /41 Lakh/.test(r.crm_notes));
const memo = {}; gem = (k) => (k === "listen" ? { status: 503 } : NOTES); r = await run({ memo }); ok("Gemini busy: error, but what Groq wrote is kept", r.err === "net" && /groq79/.test(memo.groq[0])); gem = (k) => (k === "listen" ? "TYPE: call\nMe: " + words(90) : NOTES); r = await run({ memo }); ok("next run goes on there", !calls.groq.length && !!r.crm_notes);
r = await run({}, ogg(1500)); ok("a long call: every piece by both engines", calls.listen.length === cut.length && calls.groq.length === cut.length && calls.notes.length === 1 && r.conversation.split("\n").length === cut.length);
r = await run({ deadline: Date.now() + 5000 }); ok("no time left: goes on in the next run", r.err === "more", r);
await run({}, adts(1600), "audio/aac"); ok("phone recording goes to Groq as .m4a", calls.groq[0].name === "call.m4a");
grq = () => []; gem = () => "TYPE: silence"; r = await run({}, ogg(20)); ok("silence: one request, no notes made up", r.is_meaningful_call === false && calls.listen.length === 1 && !calls.notes.length);
grq = () => [{ start: 0, end: 2, text: "Thank you." }, { start: 3, end: 4, text: " موسیقی" }]; r = await run({}, ogg(20)); ok("what Whisper makes up in silence is ignored", r.is_meaningful_call === false);
grq = () => seg(80); gem = (k) => (k === "listen" ? "TYPE: call\nMe: " + words(90) : { ...NOTES, recording_type: "not_a_call" }); ok("a real call is not thrown away by one wrong judgement", m.formatResult(await run(), { mode: "pc" }).meaningful === true);
await run({ groqKey: "" }); ok("without a Groq key it works with Gemini alone", !calls.groq.length && calls.notes.length === 1);
gem = () => ({ status: 429 }); r = await run({ groqKey: "" }); ok("Gemini limit used up is reported as that", r.err === "quota", r); gem = () => ({ status: 403 }); ok("wrong key is reported as that", (await run()).err === "key");
fs.rmSync(tmp, { recursive: true, force: true }); console.log(bad ? "FAILED " + bad : "ALL PASSED"); process.exit(bad ? 1 : 0);
