// Settings pages in a real browser with a made-up account (no internet, nothing saved online).   node tests/test_settings.mjs [folder for pictures]
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path"; import { spawn } from "node:child_process"; import { fileURLToPath } from "node:url";
const web = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web"), shots = process.argv[2];
const chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((f) => fs.existsSync(f));
const stub = `(() => { const q = new URLSearchParams(location.search), admin = q.get("role") !== "user", soon = new Date(Date.now() + 5 * 864e5).toISOString();
  const T = { profiles: [{ id: "u", role: admin ? "admin" : "user", status: "trial", full_name: "Test Person", business_name: "Test Co", email: "test@example.com", phone: "", expires_at: soon }], user_settings: [{ user_id: "u", gemini_api_key: admin ? "k".repeat(30) : "", timezone: "Asia/Karachi", consultant_name: "Test" }], app_config: [{ id: 1, service_enabled: true }], webinar_templates: [{ slot: "7:00 PM", full_message: "Join" }],
    devices: [{ user_id: "u", device_id: "p", platform: "android", app_version: q.get("app") || "2.5.0", setup: q.get("app") === "2.5.1" ? { contacts: q.get("allowed") === "1" } : {}, last_seen_at: new Date().toISOString(), recording_on: true }] };
  window.SAVED = [];
  const from = (t) => { let one = false, up = null; const p = new Proxy({}, { get: (_, k) => k === "then" ? (res, rej) => { const rows = T[t] || []; if (up) { SAVED.push([t, up]); if (rows[0]) Object.assign(rows[0], up); } return Promise.resolve({ data: one ? rows[0] ?? null : rows, error: null }).then(res, rej); } : (...a) => { if (k === "single" || k === "maybeSingle") one = true; if (k === "update" || k === "upsert" || k === "insert") up = a[0]; return p; } }); return p; };
  const ch = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : () => ch) });
  window.supabase = { createClient: () => ({ from, rpc: async () => ({ data: [], error: null }), channel: () => ch, removeChannel() {}, functions: { invoke: async () => ({ data: {}, error: null }) }, auth: { onAuthStateChange() {}, getSession: async () => ({ data: { session: { user: { id: "u", email: "test@example.com" }, access_token: "t" } } }), signOut: async () => { SAVED.push(["logout"]); return {}; }, updateUser: async () => ({}) } }) }; })();`;
const driver = `(async () => { const out = [], ok = (n, c, x = "") => out.push((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + x)), $ = (s) => document.querySelector(s), wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f) => { for (let i = 0; i < 60; i++) { if (f()) return true; await wait(50); } return false; };
  window.addEventListener("error", (e) => out.push("FAIL page error " + e.message)); window.addEventListener("unhandledrejection", (e) => out.push("FAIL page error " + (e.reason && e.reason.message)));
  const q = new URLSearchParams(location.search), role = q.get("role") || "admin", tag = role + ": ", list = async () => { location.hash = "#/settings"; await until(() => $(".set-me")); };
  try {
    ok(tag + "settings open as a list", await until(() => $(".set-me")) && !$("#page form"));
    const lines = [...document.querySelectorAll('.set-line[href^="#/settings/"]')].map((a) => a.getAttribute("href"));
    const want = role === "admin" ? ["profile", "password", "ai", "workspace", "followups", "webinars", "reminders", "contacts", "theme"] : ["profile", "plan", "password", "ai", "workspace", "followups", "webinars", "reminders", "theme"];
    ok(tag + "all lines are there", want.join() === lines.map((h) => h.split("/")[2]).join(), lines.join());
    const has = { profile: "[data-form=profile]", plan: "#settingsPay", password: "[data-form=password]", ai: "#geminiKey", workspace: "[name=timezone]", followups: "[name=daily_days]", webinars: "[data-form=template]", reminders: "[data-action=test-local-push]", contacts: ".steps-list", theme: ".theme-grid" };
    for (const k of want) { await list(); $('.set-line[href="#/settings/' + k + '"]').click(); const good = await until(() => $("#page " + has[k]) && $(".set-back")); ok(tag + "line opens " + k + " alone", good && Object.entries(has).filter(([x, s]) => x !== k && !(x === "contacts") && $("#page " + s)).length === 0 && !$(".set-line")); }
    await list(); $('.set-line[href="#/settings/ai"]').click(); await until(() => $("#geminiKey")); $(".set-back").click(); ok(tag + "Settings button goes back to the list", await until(() => $(".set-me") && location.hash === "#/settings"));
    $('.set-line[href="#/settings/theme"]').click(); await until(() => $(".theme-grid")); history.back(); ok(tag + "phone Back goes back to the list", await until(() => $(".set-me")));
    $('.set-line[href="#/settings/theme"]').click(); await until(() => $('[data-mode="dark"]')); $('[data-mode="dark"]').click(); await wait(150); ok(tag + "dark mode works, page stays open", document.documentElement.dataset.theme === "dark" && !!$(".theme-grid")); $('[data-mode="light"]').click();
    location.hash = "#/settings/profile"; await until(() => $("[data-form=profile]")); $("[data-form=profile] [name=full_name]").value = "New Name"; $("[data-form=profile] [type=submit]").click(); ok(tag + "profile is saved", await until(() => SAVED.some((s) => s[0] === "profiles" && s[1].full_name === "New Name")));
    location.hash = "#/settings/followups"; await until(() => $("[data-form=drip]")); $("[name=daily_days]").value = "5"; $("[data-form=drip] [type=submit]").click(); ok(tag + "follow-up plan is saved", await until(() => SAVED.some((s) => s[1] && s[1].drip_strategy && s[1].drip_strategy.daily_days === 5)));
    location.hash = "#/settings/nonsense"; ok(tag + "unknown page shows the list", await until(() => $(".set-me")));
    if (role === "admin") { location.hash = "#/settings/contacts"; await until(() => $(".steps-list")); const t = $("#page").textContent; ok("phone with 2.5.0: update needed + download", /App update needed/.test(t) && !!$('a[href$="2.5.1-test.apk"]')); }
    else { location.hash = "#/settings/contacts"; await wait(200); ok("users do not see the contacts page", !$(".steps-list") && !!$(".set-me")); await list(); ok("user without a key sees Key needed", /Key needed/.test($("#page").textContent)); }
    ok(tag + "nothing wider than the screen", document.documentElement.scrollWidth <= innerWidth + 1, document.documentElement.scrollWidth + ">" + innerWidth);
    await list(); $(".set-out").click(); ok(tag + "log out", await until(() => SAVED.some((s) => s[0] === "logout")));
  } catch (e) { out.push("FAIL stopped: " + e.message); }
  await fetch("/result?role=" + role, { method: "POST", body: JSON.stringify(out) }); })();`;
const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
let got = []; const waiters = {};
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"); if (req.method === "POST") { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { res.end(); got.push(JSON.parse(b)); waiters[u.searchParams.get("role")]?.(); }); return; }
  let p = u.pathname === "/" ? "/index.html" : u.pathname; if (p === "/driver.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(driver); }
  if (p === "/frame.html") { res.setHeader("Content-Type", "text/html"); return res.end(`<body style="margin:0;display:flex;gap:12px;background:#999">${u.searchParams.getAll("p").map((x) => `<iframe style="border:0;width:390px;height:1000px" src="${x.replace(/&/g, "&amp;")}"></iframe>`).join("")}`); }
  if (p === "/js/go.js" || p === "/sw.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(""); }
  if (p === "/vendor/supabase.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(stub); }
  const f = path.join(web, p); if (!fs.existsSync(f)) { res.statusCode = 404; return res.end(); }
  let body = fs.readFileSync(f); res.setHeader("Content-Type", types[path.extname(f)] || "application/octet-stream");
  if (p === "/index.html") { body = String(body).replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ""); if (u.searchParams.has("test")) body = body.replace("</body>", '<script type="module" src="driver.js"></script></body>'); }
  res.end(body);
}).listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r)); const base = `http://127.0.0.1:${srv.address().port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ffk_c_")), args = (n) => ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions", `--user-data-dir=${path.join(tmp, n)}`];
let bad = 0;
{ const app = fs.readFileSync(path.join(web, "js", "app.js"), "utf8"), i = app.indexOf("function contactsState"), st = eval("(" + app.slice(i, app.indexOf("\n}", i) + 2) + ")"), ph = (app_version, contacts) => ({ platform: "android", app_version, setup: { contacts } });
  const all = [["old app", [ph("2.4.8")], "update"], ["2.5.0", [ph("2.5.0")], "update"], ["2.5.1 not allowed yet", [ph("2.5.1", false)], "allow"], ["2.6.0 allowed", [ph("2.6.0", true)], "ok"], ["old phone + ready phone", [ph("2.4.8"), ph("2.5.1", true)], "ok"], ["only a PC", [{ platform: "pc", app_version: "1.3.0" }], "none"]];
  for (const [n, d, want] of all) { const c = st(d) === want; console.log(c ? "PASS" : "FAIL", "save numbers:", n); if (!c) bad++; } }
if (!chrome) { console.log("FAIL no browser found"); bad++; } else {
  const run = (role) => new Promise((res) => { const pr = spawn(chrome, [...args(role), "--window-size=520,900", `${base}/?test=1&role=${role}#/settings`], { stdio: "ignore" }), t = setTimeout(() => { got.push([`FAIL ${role}: no answer from the browser`]); done(); }, 60000), done = () => { clearTimeout(t); pr.kill(); res(); }; waiters[role] = done; });
  await Promise.all([run("admin"), run("user")]);
  for (const l of got.flat()) { console.log(l); if (l.startsWith("FAIL")) bad++; }
  if (shots) await new Promise((r) => { const pr = spawn(chrome, [...args("shot"), "--window-size=1610,1000", "--virtual-time-budget=6000", `--screenshot=${path.join(shots, "settings.png")}`, `${base}/frame.html?${["/?role=admin#/settings", "/?role=user#/settings", "/?role=admin#/settings/contacts", "/?role=admin#/settings/ai"].map((x) => "p=" + encodeURIComponent(x)).join("&")}`], { stdio: "ignore", timeout: 40000 }); pr.on("exit", r); });
}
srv.close(); srv.closeAllConnections?.(); await new Promise((r) => setTimeout(r, 500)); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* the browser still holds a file */ }
console.log(bad ? "FAILED " + bad : "ALL PASSED"); process.exit(bad ? 1 : 0);
