// Website + AI notes checks.   node tests/test_web.mjs
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { execFileSync } from "node:child_process"; import { fileURLToPath, pathToFileURL } from "node:url";
const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web"), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ffk_"));
let bad = 0; const ok = (n, c) => { console.log(c ? "PASS" : "FAIL", n); if (!c) bad++; };
for (const f of fs.readdirSync(path.join(web, "js"))) {
  const m = path.join(tmp, f.replace(/\.js$/, ".mjs")); fs.copyFileSync(path.join(web, "js", f), m);
  let good = true; try { execFileSync(process.execPath, ["--check", m], { stdio: "pipe" }); } catch { good = false; } ok("syntax " + f, good);
}
const app = fs.readFileSync(path.join(web, "js", "app.js"), "utf8");
const i = app.indexOf("function stillReporting"), still = eval("(" + app.slice(i, app.indexOf("\n}", i) + 2) + ")"), now = Date.now(), ago = (m) => new Date(now - m * 6e4).toISOString();
ok("PC silent 40 min: not recording", !still({ platform: "pc", last_seen_at: ago(40) }, now)); ok("PC reporting: recording", still({ platform: "pc", last_seen_at: ago(5) }, now)); ok("phone 30 min: fine", still({ platform: "android", last_seen_at: ago(30) }, now));
ok("logout only logs out this browser", !/signOut\(\s*\)/.test(app) && /signOut\(\{ scope: "local" \}\)/.test(app));
const sw = app.slice(app.indexOf("const hasSwitch"), app.indexOf("\n}", app.indexOf("function recSwitch")) + 2);
const ui = (admin) => new Function("canSwitch", "esc", sw + "; return { hasSwitch, recSwitch };")(() => admin, String), pc = (on, s = { switch: true, paused: !on }) => ({ platform: "pc", device_id: "d", recording_on: on, last_seen_at: ago(1), setup: s });
ok("user: PC has the on / off button", ui(false).hasSwitch(pc(true))); ok("user: ON shows Turn off", /Turn recording off/.test(ui(false).recSwitch(pc(true)))); ok("user: OFF shows Turn on", /Turn recording on/.test(ui(false).recSwitch(pc(false))));
ok("user: phone app without the switch shows no button", !ui(false).hasSwitch({ platform: "android", setup: {} })); ok("old PC recorder says update needed", /update needed/.test(ui(false).recSwitch(pc(true, {}))));
const m = await import(pathToFileURL(path.join(tmp, "ai-core.mjs"))), f = (a, o = {}) => m.formatResult(a, { app: "", mode: "pc", ...o });
ok("empty AI answer is caught", m.isEmptyResult(f({}))); ok("no real call is not retried", !m.isEmptyResult(f({ is_meaningful_call: false })));
const g = f({ is_meaningful_call: true, conversation: [{ speaker: "Client", text: "ji" }], crm_notes: "Client Profile:\nAge: 30" }, { app: "Zoom" }); ok("normal notes are kept", !m.isEmptyResult(g) && /Age/.test(g.crm_notes));
const ver = (p) => fs.readFileSync(path.join(web, "..", p), "utf8").match(/^VERSION = "([\d.]+)"/m)[1];
ok("recorder on the website = recorder in the code", ver("pc-recorder/followfk_recorder.py") === ver("web/downloads/followfk_recorder.py"));
fs.rmSync(tmp, { recursive: true, force: true }); console.log(bad ? "FAILED " + bad : "ALL PASSED"); process.exitCode = bad ? 1 : 0;