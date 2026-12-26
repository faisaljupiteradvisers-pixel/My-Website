// FollowFK WhatsApp follow-up agent page (admin only for now).
// The work happens in the cloud (Edge Function "wa-agent"); this page only shows and controls it.
import { sb } from "./data.js";
import { esc, toast, prettyDateTime, displayPhone } from "./util.js";
import { ico } from "./icons.js";

const W = { s: null, msgs: [], tab: "drafts", conn: "", qr: "", pairing: "", loaded: false, loading: false, preview: null, showSetup: false, tpl: null };
let app = null; // the app state (clients, tz, settings)

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ST_LABEL = { draft: "To approve", scheduled: "Scheduled", sending: "Sending", sent: "Sent", failed: "Failed", skipped: "Skipped", cancelled: "Cancelled", received: "Received" };
const ST_CLASS = { draft: "pending", scheduled: "webinar", sending: "webinar", sent: "done", failed: "", skipped: "", cancelled: "", received: "done" };

export function viewWhatsApp(state) {
  app = state;
  setTimeout(() => load(!W.loaded), 0);
  return `<div id="waPage">${W.loaded ? html() : `<div class="empty">Loading…</div>`}</div>`;
}

async function load(first) {
  if (W.loading) return;
  W.loading = true;
  try {
    let { data: s, error } = await sb.from("wa_settings").select("*").maybeSingle();
    if (error) throw error;
    if (!s) {
      const ins = await sb.from("wa_settings").insert({ user_id: app.user.id }).select("*").single();
      if (ins.error) throw ins.error;
      s = ins.data;
    }
    W.s = s;
    W.conn = W.conn || s.conn_state || "";
    const m = await sb.from("wa_messages").select("*").order("created_at", { ascending: false }).limit(300);
    if (m.error) throw m.error;
    W.msgs = m.data || [];
    W.loaded = true;
    paint();
    if (first && s.evo_url) refreshState(true);
  } catch (e) {
    const box = document.getElementById("waPage");
    if (box) box.innerHTML = `<div class="empty"><strong>Could not load WhatsApp automation</strong><span class="tiny">${esc(e.message)}</span></div>`;
  } finally { W.loading = false; }
}

function paint() {
  const box = document.getElementById("waPage");
  if (box) box.innerHTML = html();
}

async function call(action, extra = {}) {
  const { data, error } = await sb.functions.invoke("wa-agent", { body: { action, ...extra } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); msg = j.error || msg; } catch (_) { /* keep */ }
    throw new Error(msg);
  }
  if (data && data.error) throw new Error(data.error);
  return data || {};
}

async function refreshState(quiet) {
  try {
    const r = await call("state");
    W.conn = r.state;
    if (r.state === "open") { W.qr = ""; W.pairing = ""; }
    paint();
  } catch (e) { if (!quiet) toast(e.message, true); }
}

// ---------------------------------------------------------------- render
const clientOf = (id) => (app.clients || []).find((c) => c.id === id);
const nameOf = (m) => { const c = clientOf(m.client_id); return (c && c.client_name) || displayPhone(m.phone) || "Unknown"; };
const when = (iso) => (iso ? prettyDateTime(iso, app.tz) : "—");

function connBadge() {
  const c = W.conn || "";
  if (c === "open") return `<span class="badge done">Connected</span>`;
  if (!W.s.evo_url) return `<span class="badge">Server not set up</span>`;
  if (c === "connecting") return `<span class="badge pending">Waiting for scan</span>`;
  if (/^error/.test(c)) return `<span class="badge" title="${esc(c)}">Server not reachable</span>`;
  return `<span class="badge pending">Not connected</span>`;
}

function html() {
  const s = W.s;
  const by = (st) => W.msgs.filter((m) => m.direction === "out" && (m.kind === "followup" || (m.kind === "chat" && ["scheduled", "sending"].includes(m.status))) && st.includes(m.status));
  const drafts = by(["draft"]);
  const sched = by(["scheduled", "sending"]).sort((a, b) => String(a.send_at || "9").localeCompare(String(b.send_at || "9")));
  const hist = W.msgs.filter((m) => m.direction === "out" && ["sent", "failed", "skipped", "cancelled"].includes(m.status) && m.kind !== "chat");
  const replies = W.msgs.filter((m) => m.direction === "in");
  const noKey = !(app.settings && app.settings.gemini_api_key);
  const tabs = { drafts: ["To approve", drafts], scheduled: ["Scheduled", sched], history: ["History", hist], replies: ["Replies", replies] };
  if (!tabs[W.tab]) W.tab = "drafts";
  const list = tabs[W.tab][1];

  return `
    ${noKey ? `<a class="notice danger" href="#/settings/ai">${ico("key", 18)}<span style="flex:1"><strong style="font-weight:600">Gemini key needed</strong><br><span class="tiny muted">The agent writes every message with your Gemini key. Add it in Settings.</span></span></a>` : ""}
    <div class="card">
      <div class="card-h">${ico("chat", 16)}<h3>WhatsApp follow-up agent</h3><span class="spacer"></span>${connBadge()}</div>
      <div class="card-b form">
        <div class="switch-row">
          <span class="power ${s.enabled ? "" : "off"}">${ico("power", 20)}</span>
          <span class="grow"><strong>Agent is ${s.enabled ? "ON" : "OFF"}</strong>
            <span class="tiny muted">${s.enabled
              ? `On since ${esc(when(s.enabled_at))}. Only follow-ups due after that get a message; older pending ones are left for you.`
              : "When you turn it on, follow-ups that are already pending are NOT messaged. Only new ones from that moment."}</span></span>
          <button class="btn ${s.enabled ? "danger" : "primary"}" data-wa="toggle">${s.enabled ? "Turn off" : "Turn on"}</button>
        </div>
        <div class="switch-row">
          <span class="grow"><strong>Mode: ${s.mode === "auto" ? "Automatic" : s.mode === "draft" ? "Draft (you approve)" : "Only when I ask"}</strong>
            <span class="tiny muted">${s.mode === "auto" ? "Messages are written and sent at random times without asking." : s.mode === "draft" ? "Messages are written for you; nothing is sent until you press Approve." : "The agent writes nothing by itself. Tell it in WhatsApp what to send and when; it shows you the message and waits for your haan."}</span></span>
          <div class="seg three" style="width:320px;max-width:100%">
            <button type="button" class="seg-btn ${s.mode === "manual" ? "active" : ""}" data-wa="mode" data-mode="manual">When I ask</button>
            <button type="button" class="seg-btn ${s.mode === "draft" ? "active" : ""}" data-wa="mode" data-mode="draft">Draft</button>
            <button type="button" class="seg-btn ${s.mode === "auto" ? "active" : ""}" data-wa="mode" data-mode="auto">Automatic</button>
          </div>
        </div>
        <div class="row" style="flex-wrap:wrap;gap:8px">
          <span class="tiny muted" style="flex:1;min-width:200px">Sends ${s.daily_cap}/day max · ${String(s.start_hour).padStart(2, "0")}:00–${String(s.end_hour).padStart(2, "0")}:00 · ${esc(String(s.work_days).split(",").map((d) => DAYS[+d]).join(" "))} · gap ${s.min_gap_min}–${s.max_gap_min} min${s.last_run_at ? ` · last check ${esc(when(s.last_run_at))}` : ""}</span>
          ${s.enabled ? `<button class="btn sm" data-wa="run">${ico("refresh", 14)}Check now</button>` : ""}
          <button class="btn sm" data-wa="setup">${ico("settings", 14)}${W.showSetup ? "Hide setup" : "Setup"}</button>
        </div>
        ${s.last_error ? `<p class="tiny" style="color:var(--red)">Last problem: ${esc(s.last_error)}</p>` : ""}
      </div>
    </div>

    ${W.showSetup || !s.evo_url ? setupHtml() : ""}

    <div class="seg fu-tabs">${Object.entries(tabs).map(([k, [label, l]]) => `<button type="button" class="seg-btn ${W.tab === k ? "active" : ""} ${k === "drafts" && l.length ? "alert" : ""}" data-wa="tab" data-tab="${k}">${label}<span class="n">${l.length}</span></button>`).join("")}</div>
    <div class="card">${list.length ? list.slice(0, 120).map((m) => rowHtml(m)).join("") : `<div class="empty">${{
      drafts: s.mode === "auto" ? "Automatic mode: nothing waits for approval." : s.mode === "manual" ? "Nothing waits. Messages you order in WhatsApp are under Scheduled." : "No messages waiting. New ones appear when a follow-up becomes due.",
      scheduled: "Nothing queued.", history: "Nothing sent yet.", replies: "No client replies yet.",
    }[W.tab]}</div>`}</div>
    ${mineHtml()}
    <div class="card"><div class="card-h"><h3>WhatsApp assistant</h3></div><div class="card-b">
      <p class="tiny muted">On the linked number open WhatsApp and the chat <b>Message yourself</b>. Send a voice note or text there, for example “Usama ka follow-up Friday 3 baje rakh do, us ne kaha documents ready hain”. It can add, change or delete clients, move follow-ups and webinars, write and approve messages, change the agent settings and answer questions. A message to a client is always shown to you first, with its time; it is sent or scheduled only after your <b>haan</b>. Deleting, or changing many clients at once needs it too. Write <b>undo</b> to take the last change back.</p></div></div>`;
}

const tplList = () => { if (!W.tpl) W.tpl = [...(W.s.templates || [])]; while (W.tpl.length < 4) W.tpl.push(""); return W.tpl; };
function mineHtml() {
  const own = (W.s.templates || []).length;
  return `<form class="card" data-wa-form="mine">
    <div class="card-h"><h3>My messages</h3><span class="spacer"></span><span class="badge ${own ? "done" : ""}">${own ? "In use" : "Empty: AI writes"}</span></div>
    <div class="card-b form">
      <p class="tiny muted">Write your own follow-up messages here. Follow-ups then use these, word for word, instead of AI-written ones. Each client gets one they have not had before. Write <b>{name}</b> for the client's name and <b>{country}</b> for their country. Several different messages are safer: WhatsApp may block a number that sends the same text again and again.</p>
      ${tplList().map((t, i) => `<div style="display:grid;gap:6px"><div class="row"><strong class="tiny">Message ${i + 1}</strong><span class="spacer"></span><button type="button" class="btn sm" data-wa="tpl-del" data-i="${i}">Remove</button></div>
        <textarea rows="4" maxlength="1800" data-wa-tpl="${i}" style="width:100%" placeholder="Hello {name}, have you decided about {country}? I am here if you have any question.">${esc(t)}</textarea></div>`).join("")}
      <div class="row" style="gap:8px;flex-wrap:wrap"><button type="button" class="btn" data-wa="tpl-add">Add another message</button><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
    </div></form>`;
}

function rowHtml(m) {
  const c = clientOf(m.client_id);
  const head = `<div class="row" style="gap:8px;flex-wrap:wrap">
      <strong ${c ? `data-action="open-client" data-id="${c.id}" style="cursor:pointer;text-decoration:underline dotted"` : ""}>${esc(nameOf(m))}</strong>
      ${m.phone ? `<span class="tiny muted">${esc(displayPhone(m.phone))}</span>` : ""}
      <span class="badge ${ST_CLASS[m.status] || ""}">${ST_LABEL[m.status] || esc(m.status)}</span>
      <span class="tiny muted">${m.direction === "in" ? `received ${esc(when(m.created_at))}`
        : m.status === "sent" ? `sent ${esc(when(m.sent_at))}`
        : m.status === "scheduled" ? (m.send_at ? `goes out ${esc(when(m.send_at))}` : "time being picked…")
        : m.for_followup_at ? `follow-up of ${esc(when(m.for_followup_at))}` : esc(when(m.created_at))}</span>
    </div>`;
  if (m.status === "draft") {
    return `<div style="padding:12px 16px;border-top:1px solid var(--border);display:grid;gap:8px">
      ${head}
      ${m.error ? `<span class="tiny" style="color:var(--red)">${esc(m.error)}</span>` : ""}
      <textarea rows="4" data-wa-body="${m.id}" style="width:100%">${esc(m.body)}</textarea>
      <div class="row" style="gap:6px;flex-wrap:wrap">
        <button class="btn sm primary" data-wa="approve" data-id="${m.id}">${ico("check", 14)}Approve (random time)</button>
        <button class="btn sm wa" data-wa="send_now" data-id="${m.id}">Send now</button>
        <span class="spacer"></span>
        <button class="btn sm" data-wa="skip" data-id="${m.id}">Skip</button>
      </div></div>`;
  }
  return `<div style="padding:12px 16px;border-top:1px solid var(--border);display:grid;gap:6px">
    ${head}
    ${m.body ? `<div style="white-space:pre-wrap;font-size:14px">${esc(m.body)}</div>` : ""}
    ${m.error && m.status !== "sent" ? `<span class="tiny muted">${esc(m.error)}</span>` : ""}
    ${m.status === "scheduled" || m.status === "failed" ? `<div class="row" style="gap:6px">
      <button class="btn sm wa" data-wa="send_now" data-id="${m.id}">Send now</button>
      <button class="btn sm" data-wa="skip" data-id="${m.id}">${m.status === "failed" ? "Dismiss" : "Cancel"}</button></div>` : ""}
  </div>`;
}

function setupHtml() {
  const s = W.s;
  const days = new Set(String(s.work_days).split(",").map((d) => +d));
  const pend = (app.clients || []).filter((c) => c.status === "Pending" && c.phone && !String(c.phone).startsWith("unlinked_")).slice(0, 300);
  return `
    <div class="two-col">
      <div style="display:grid;gap:18px">
        <div class="card">
          <div class="card-h"><h3>1 · Connect your WhatsApp</h3></div>
          <div class="card-b form">
            ${!s.evo_url ? `<p class="tiny muted">First you need a small WhatsApp server that runs all day. Rent any Ubuntu VPS (about $5/month, 1–2 GB RAM), log in with SSH and paste this one line:</p>
              <code style="display:block;padding:10px;border:1px solid var(--border);border-radius:10px;font-size:12.5px;word-break:break-all;user-select:all">curl -fsSL https://followfk.github.io/downloads/wa-server-install.sh | sudo bash</code>
              <p class="tiny muted">After about 3 minutes it prints a <b>Server URL</b> and an <b>API key</b>. Paste both below and press Save, then come back here to scan the QR code.</p>` :
              W.conn === "open" ? `<p>${ico("check", 14)} Your WhatsApp is linked. <button class="btn sm danger" data-wa="logout">Unlink</button></p>` : `
              <p class="tiny muted">Open WhatsApp on your phone → <b>Linked devices</b> → <b>Link a device</b>, then scan the code. On the same phone? Use “Link with phone number” instead and type the 8-letter code in WhatsApp.</p>
              ${W.qr ? `<img src="${esc(W.qr)}" alt="WhatsApp QR code" style="width:260px;max-width:100%;background:#fff;padding:8px;border-radius:12px" />` : ""}
              ${W.pairing ? `<p style="font-size:22px;letter-spacing:3px;font-weight:700">${esc(W.pairing)}</p>` : ""}
              <div class="row" style="gap:8px;flex-wrap:wrap">
                <button class="btn primary" data-wa="connect">${W.qr ? "New QR code" : "Show QR code"}</button>
                <input id="waPairNum" placeholder="Your number 03xx…" style="max-width:170px" />
                <button class="btn" data-wa="pair">Link with phone number</button>
                <button class="btn sm" data-wa="state">${ico("refresh", 14)}Check</button>
              </div>`}
          </div>
        </div>
        <form class="card" data-wa-form="settings">
          <div class="card-h"><h3>2 · Server &amp; timing</h3></div>
          <div class="card-b form">
            <label>WhatsApp server URL (Evolution API)<input name="evo_url" value="${esc(s.evo_url)}" placeholder="https://your-server:8080" /></label>
            <div class="grid2">
              <label>API key<input name="evo_key" type="password" value="${esc(s.evo_key)}" autocomplete="off" /></label>
              <label>Instance name<input name="instance" value="${esc(s.instance)}" /></label>
            </div>
            <div class="grid3">
              <label>Max per day<input name="daily_cap" type="number" min="1" max="60" value="${s.daily_cap}" /></label>
              <label>Start hour<input name="start_hour" type="number" min="0" max="23" value="${s.start_hour}" /></label>
              <label>End hour<input name="end_hour" type="number" min="1" max="24" value="${s.end_hour}" /></label>
            </div>
            <div class="grid2">
              <label>Min gap (minutes)<input name="min_gap_min" type="number" min="2" max="120" value="${s.min_gap_min}" /></label>
              <label>Max gap (minutes)<input name="max_gap_min" type="number" min="3" max="240" value="${s.max_gap_min}" /></label>
            </div>
            <div><span class="tiny muted">Working days</span><div class="row" style="gap:10px;flex-wrap:wrap">${DAYS.map((d, i) => `<label style="display:flex;gap:4px;align-items:center;font-weight:400"><input type="checkbox" name="day${i}" ${days.has(i) ? "checked" : ""} style="width:auto" />${d}</label>`).join("")}</div></div>
            <label style="display:flex;gap:8px;align-items:center;font-weight:400"><input type="checkbox" name="agent_enabled" ${s.agent_enabled ? "checked" : ""} style="width:auto" />Read client replies and set the next follow-up by itself</label>
            <div class="row"><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
          </div>
        </form>
      </div>
      <div style="display:grid;gap:18px">
        <form class="card" data-wa-form="style">
          <div class="card-h"><h3>3 · Your writing style</h3></div>
          <div class="card-b form">
            <label>Sample messages / tone (optional)
              <textarea name="style_notes" rows="7" placeholder="Paste 2–5 follow-up messages you like. The AI copies the tone in professional English, never the exact words.">${esc(s.style_notes)}</textarea></label>
            <label>Sign-off (optional)<input name="signoff" value="${esc(s.signoff)}" placeholder="e.g. Regards, Faisal" /></label>
            <div class="row"><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
          </div>
        </form>
        <div class="card">
          <div class="card-h"><h3>Try it</h3></div>
          <div class="card-b form">
            <label>Write a sample message for a client (nothing is sent)
              <select id="waPrevClient">${pend.map((c) => `<option value="${c.id}">${esc(c.client_name || displayPhone(c.phone))}</option>`).join("")}</select></label>
            <div class="row"><button class="btn" data-wa="preview">Write sample</button></div>
            ${W.preview ? `<div style="white-space:pre-wrap;padding:10px;border:1px solid var(--border);border-radius:10px;font-size:14px">${esc(W.preview)}</div>` : ""}
            <hr style="border:0;border-top:1px solid var(--border);width:100%">
            <label>Send a test message to your own other number
              <input id="waTestNum" placeholder="03xx xxxxxxx" /></label>
            <div class="row"><button class="btn wa" data-wa="test" ${s.evo_url ? "" : "disabled"}>Send test</button></div>
          </div>
        </div>
      </div>
    </div>`;
}

// ---------------------------------------------------------------- actions
async function save(fields) {
  const { data, error } = await sb.from("wa_settings").update(fields).eq("user_id", W.s.user_id).select("*").single();
  if (error) throw error;
  W.s = data;
  paint();
}

async function review(id, action) {
  const ta = document.querySelector(`[data-wa-body="${id}"]`);
  const { error } = await sb.rpc("wa_review", { msg_id: Number(id), action, new_body: ta ? ta.value : null });
  if (error) throw error;
  const m = W.msgs.find((x) => String(x.id) === String(id));
  if (m) {
    if (ta) m.body = ta.value;
    m.status = action === "skip" ? "skipped" : "scheduled";
    m.send_at = action === "send_now" ? new Date().toISOString() : null;
  }
  paint();
  toast(action === "skip" ? "Skipped" : action === "send_now" ? "Goes out within 2 minutes" : "Approved: it goes out at a random time");
}

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-wa]");
  if (!el || !document.getElementById("waPage")) return;
  ev.preventDefault();
  const a = el.dataset.wa;
  if (el.disabled) return;
  el.disabled = true;
  try {
    if (a === "tab") { W.tab = el.dataset.tab; paint(); }
    else if (a === "tpl-add") { if (tplList().length >= 30) { toast("30 messages is the limit", true); return; } W.tpl.push(""); paint(); }
    else if (a === "tpl-del") { tplList().splice(Number(el.dataset.i), 1); paint(); }
    else if (a === "setup") { W.showSetup = !W.showSetup; paint(); }
    else if (a === "toggle") {
      if (!W.s.enabled) {
        if (!confirm("Turn on the WhatsApp agent?\n\nFollow-ups that are already pending will NOT get a message. Only follow-ups that become due from now on.")) return;
        if (W.s.mode === "auto" && !confirm("Mode is AUTOMATIC: messages will be sent without asking you. Continue?")) return;
      }
      await save({ enabled: !W.s.enabled });
      toast(W.s.enabled ? "Agent is on" : "Agent is off");
    }
    else if (a === "mode") {
      if (el.dataset.mode === "auto" && W.s.mode !== "auto" && !confirm("Automatic mode sends messages without asking you. Use it after checking the drafts for a few days. Switch now?")) return;
      await save({ mode: el.dataset.mode });
    }
    else if (["approve", "send_now", "skip"].includes(a)) await review(el.dataset.id, a);
    else if (a === "run") { const r = await call("run"); toast(`Checked: ${r.planned || 0} new message(s)${(r.sent || []).length ? `, ${(r.sent || []).join(", ")}` : ""}`); await load(false); }
    else if (a === "state") await refreshState(false);
    else if (a === "connect" || a === "pair") {
      const number = a === "pair" ? (document.getElementById("waPairNum") || {}).value || "" : "";
      if (a === "pair" && !number.trim()) { toast("Type your WhatsApp number first", true); return; }
      const r = await call("connect", { number });
      W.conn = r.state; W.qr = r.qr || ""; W.pairing = a === "pair" ? (r.pairingCode || "") : "";
      if (r.state === "open") toast("WhatsApp is connected");
      else if (a === "pair" && !r.pairingCode) toast("No pairing code came back; use the QR code", true);
      paint();
      if (r.state !== "open") pollConnected();
    }
    else if (a === "logout") { if (!confirm("Unlink WhatsApp from FollowFK?")) return; await call("logout"); W.conn = "close"; paint(); }
    else if (a === "test") {
      const number = (document.getElementById("waTestNum") || {}).value || "";
      const r = await call("test", { number, text: "Hello! This is a test message from FollowFK. Please ignore it." });
      toast(r.result === "sent" ? "Test message sent" : r.result, r.result !== "sent");
      await load(false);
    }
    else if (a === "preview") {
      const id = (document.getElementById("waPrevClient") || {}).value;
      if (!id) return;
      el.textContent = "Writing…";
      const r = await call("preview", { client_id: Number(id) });
      W.preview = r.skip ? `(The AI would skip this client: ${r.reason})\n\n${r.message || ""}` : r.message;
      paint();
    }
  } catch (e) { toast(e.message, true); }
  finally { el.disabled = false; }
});

let polling = false;
async function pollConnected() {
  if (polling) return;
  polling = true;
  for (let i = 0; i < 40 && document.getElementById("waPage"); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try { const r = await call("state"); if (r.state === "open") { W.conn = "open"; W.qr = ""; W.pairing = ""; paint(); toast("WhatsApp is connected"); break; } } catch (_) { /* keep trying */ }
  }
  polling = false;
}

document.addEventListener("input", (ev) => {
  const ta = ev.target.closest && ev.target.closest("[data-wa-tpl]");
  if (ta) tplList()[Number(ta.dataset.waTpl)] = ta.value; // kept while the page repaints
});

document.addEventListener("submit", async (ev) => {
  const form = ev.target.closest("[data-wa-form]");
  if (!form) return;
  ev.preventDefault();
  const fd = Object.fromEntries(new FormData(form).entries());
  const btn = form.querySelector("[type=submit]");
  if (btn) btn.disabled = true;
  try {
    if (form.dataset.waForm === "settings") {
      const n = (k, d) => (Number.isFinite(+fd[k]) && fd[k] !== "" ? Math.round(+fd[k]) : d);
      const days = DAYS.map((_, i) => (fd[`day${i}`] ? i : null)).filter((x) => x !== null);
      await save({
        evo_url: String(fd.evo_url || "").trim().replace(/\/+$/, ""), evo_key: String(fd.evo_key || "").trim(), instance: String(fd.instance || "followfk").trim() || "followfk",
        daily_cap: n("daily_cap", 20), start_hour: n("start_hour", 10), end_hour: n("end_hour", 19),
        min_gap_min: n("min_gap_min", 8), max_gap_min: n("max_gap_min", 35),
        work_days: (days.length ? days : [1, 2, 3, 4, 5, 6]).join(","), agent_enabled: !!fd.agent_enabled,
      });
      toast("Saved");
      if (W.s.evo_url) refreshState(true);
    } else if (form.dataset.waForm === "mine") {
      const list = tplList().map((t) => t.trim()).filter(Boolean);
      const waiting = W.msgs.filter((m) => m.kind === "followup" && m.status === "draft").length;
      const redo = waiting > 0 && confirm(`Write the ${waiting} waiting draft(s) again ${list.length ? "with your messages" : "with AI"}?\n\nNothing is sent.`);
      W.tpl = null;
      try { await save({ templates: list }); } catch (e) { W.tpl = list; throw e; }
      toast("Saved");
      if (redo) { await call("redraft"); await load(false); }
    } else {
      await save({ style_notes: String(fd.style_notes || "").slice(0, 3000), signoff: String(fd.signoff || "").slice(0, 200) });
      toast("Saved");
    }
  } catch (e) { toast(e.message, true); }
  finally { if (btn) btn.disabled = false; }
});
