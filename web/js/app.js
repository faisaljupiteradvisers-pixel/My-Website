import { DEFAULT_TZ, VAPID_PUBLIC_KEY, PADDLE_TEST } from "./config.js";
import * as db from "./data.js";
import {
  esc, $, $all, toast, normalizePhone, isLinkedPhone, displayPhone, waLink, telLink, initials,
  zonedToDate, dateToZoned, time24to12, time12to24, todayIn, addDays, prettyDate, prettyDateTime,
  duration, daysLeft, debounce, richText,
} from "./util.js";
import { ico, hydrateIcons } from "./icons.js";
import * as recorder from "./recorder.js";
import { planSave, callRow as callLogRow } from "./ai-core.js";
import * as billing from "./billing.js";
import { viewWhatsApp } from "./wa.js";
import { byName, byPhone, doublePairs } from "./match.js";

const sb = db.sb;

const state = {
  user: null,
  profile: null,
  settings: null,
  tz: DEFAULT_TZ,
  clients: [],
  calls: [],
  templates: [],
  jobs: [],
  devices: [],
  appConfig: {},
  loadedAt: 0,
  route: "dashboard",
  clientFilter: { q: "", status: "all", quality: "all", country: "all", sort: "next" },
  callFilter: { q: "" },
  drawer: null,
};

const QUALITIES = ["Hot", "Good", "Average", "Cold"];
const GEMINI_MODELS = [
  ["gemini-3.8-flash", "Best free models, shared automatically (recommended)"],
  ["gemini-3.5-flash-lite", "Only the light model first (faster, less exact)"],
];
const DEFAULT_DRIP = { daily_days: 3, interval_days: 3, interval_repeats: 3, weekly_enabled: true };

// =====================================================================
// Boot & auth
// =====================================================================
setMode(readPref("ffk_mode") || (readPref("ffk_theme") ? readPref("ffk_theme") : "auto"), true);
document.documentElement.dataset.accent = readPref("ffk_accent") || "indigo";
document.documentElement.dataset.style = readPref("ffk_style") || "vivid";
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if ((readPref("ffk_mode") || "auto") === "auto") setMode("auto", true); });
hydrateIcons();

sb.auth.onAuthStateChange((event, session) => {
  if (event === "PASSWORD_RECOVERY") { showAuth("reset"); return; }
  if (event === "SIGNED_OUT") { state.user = null; showAuth("login"); return; }
  if (event === "SIGNED_IN" && session && (!state.user || state.user.id !== session.user.id)) {
    handleSession(session);
  }
});

(async () => {
  const { data } = await sb.auth.getSession();
  if (location.hash.includes("type=recovery")) return; // reset form shown by the event above
  handleSession(data.session);
})();

async function handleSession(session) {
  $("#boot").hidden = true;
  if (!session) { showAuth("login"); return; }
  state.user = session.user;
  try {
    const [profile, settings, appConfig] = await Promise.all([db.getProfile(session.user.id), db.getSettings(session.user.id), db.getAppConfig()]);
    state.profile = profile;
    state.appConfig = appConfig || {};
    state.settings = settings || {};
    state.tz = (settings && settings.timezone) || DEFAULT_TZ;
  } catch (e) {
    showAuth("login");
    authMsg("Could not load your account: " + e.message, true);
    return;
  }
  if (!state.profile) {
    showAuth("login");
    authMsg("Account setup is not complete. Please contact support.", true);
    return;
  }
  if (!hasAccess(state.profile)) { showLocked(state.profile); return; }
  showApp();
  db.touchLastSeen();
  await loadAll();
  route();
}

function hasAccess(p) {
  if (p.role === "admin") return true;
  if (state.appConfig && state.appConfig.service_enabled === false) return false;
  return p.status !== "blocked" && new Date(p.expires_at) > new Date();
}

function showAuth(tab) {
  $("#appView").hidden = true;
  $("#lockedView").hidden = true;
  $("#authView").hidden = false;
  $("#boot").hidden = true;
  setAuthTab(tab);
}
function setAuthTab(tab) {
  $("#loginForm").hidden = tab !== "login";
  $("#signupForm").hidden = tab !== "signup";
  $("#resetForm").hidden = tab !== "reset";
  $(".seg").hidden = tab === "reset";
  $all(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("#authMsg").hidden = true;
}
function authMsg(text, isError = false) {
  const m = $("#authMsg");
  m.textContent = text;
  m.className = "auth-msg" + (isError ? " error" : "");
  m.hidden = false;
}
function showLocked(p) {
  $("#authView").hidden = true;
  $("#appView").hidden = true;
  $("#lockedView").hidden = false;
  const blocked = p.status === "blocked";
  if (state.appConfig && state.appConfig.service_enabled === false && p.role !== "admin") {
    $("#lockedTitle").textContent = "FollowFK is paused for maintenance";
    $("#lockedText").textContent = (state.appConfig.notice || "We will be back shortly.") + " Your data is safe, and recordings from your phone wait safely until we are back.";
    return;
  }
  $("#lockedTitle").textContent = blocked ? "Account paused" : "Your plan has expired";
  $("#lockedText").textContent = blocked
    ? "Your FollowFK account has been paused by the admin. Your data is safe. Please contact FollowFK support to reactivate."
    : `Your access ended on ${new Date(p.expires_at).toLocaleDateString("en-GB")}. Your data is safe — renew your plan to continue.`;
  if (blocked) { const b = $("#lockedPay"); if (b) b.innerHTML = ""; }
  else renderLockedPay();
}
// =====================================================================
// Paying: card only, through Paddle (Merchant of Record, seller shown as
// "FollowFK"). No bank details are ever shown to users.
// =====================================================================
async function loadPay() {}
function payBoxHtml() {
  const cfg = state.appConfig || {};
  if (billing.billingOn(cfg)) return `
    <div class="pay-card">
      <div class="pay-price"><b>${esc(billing.priceLabel(cfg))}</b></div>
      <p class="tiny muted">Pay with any debit / credit card (international online payments must be ON in your bank app). Your access starts at once; unused free-trial days are kept.</p>
      <button class="btn primary" type="button" data-action="pay-card">${ico("check", 15)}Pay by card</button>
      <p class="tiny muted">Secure checkout by Paddle.com, our reseller. Card details never reach FollowFK.</p>
    </div>`;
  return `<p class="tiny muted">Online card payment is opening soon. Your data is safe. For help, email <a href="mailto:FollowFKsupport@gmail.com">FollowFKsupport@gmail.com</a>.</p>`;
}async function renderLockedPay() {
  const box = $("#lockedPay");
  if (!box) return;
  box.innerHTML = `<div class="empty">Loading payment details…</div>`;
  try { await loadPay(); box.innerHTML = payBoxHtml(); }
  catch (e) { box.innerHTML = `<p class="tiny muted">Could not load payment details: ${esc(e.message)}</p>`; }
}

function showApp() {
  $("#authView").hidden = true;
  $("#lockedView").hidden = true;
  $("#appView").hidden = false;
  const p = state.profile;
  $("#brandSub").textContent = p.business_name || p.full_name || p.email;
  $("#navAdmin").hidden = p.role !== "admin";
  $("#navWa").hidden = p.role !== "admin";
  const trial = $("#trialNote");
  if (p.role !== "admin" && p.status === "trial") {
    const d = daysLeft(p.expires_at);
    trial.innerHTML = `<b>Free trial</b> · ${d} day${d === 1 ? "" : "s"} left · <a href="#/settings/plan">Pay</a><div class="bar"><span style="width:${Math.max(4, Math.min(100, ((7 - d) / 7) * 100))}%"></span></div>`;
    trial.hidden = false;
  } else trial.hidden = true;
}

document.addEventListener("submit", async (ev) => {
  const form = ev.target;
  const fd = Object.fromEntries(new FormData(form).entries());
  if (form.id === "loginForm") {
    ev.preventDefault();
    await withBusy(form, async () => {
      const { error } = await sb.auth.signInWithPassword({ email: fd.email.trim(), password: fd.password });
      if (error) authMsg(friendlyAuthError(error.message), true);
    });
  } else if (form.id === "signupForm") {
    ev.preventDefault();
    await withBusy(form, async () => {
      const { data, error } = await sb.auth.signUp({
        email: fd.email.trim(),
        password: fd.password,
        options: {
          data: { full_name: fd.full_name.trim(), business_name: (fd.business_name || "").trim() },
          emailRedirectTo: location.origin + location.pathname,
        },
      });
      if (error) { authMsg(friendlyAuthError(error.message), true); return; }
      if (!data.session) {
        setAuthTab("login");
        authMsg("Account created. We sent a confirmation link to your email — open it, then log in here.");
      }
    });
  } else if (form.id === "resetForm") {
    ev.preventDefault();
    await withBusy(form, async () => {
      const { error } = await sb.auth.updateUser({ password: fd.password });
      if (error) { authMsg(error.message, true); return; }
      history.replaceState(null, "", location.pathname);
      authMsg("Password updated. You are now logged in.");
      const { data } = await sb.auth.getSession();
      handleSession(data.session);
    });
  } else if (form.dataset.form) {
    ev.preventDefault();
    await withBusy(form, () => FORM_HANDLERS[form.dataset.form](fd, form));
  }
});

function friendlyAuthError(msg) {
  if (/invalid login/i.test(msg)) return "Email or password is wrong.";
  if (/email not confirmed/i.test(msg)) return "Please confirm your email first (check your inbox / spam).";
  if (/already registered/i.test(msg)) return "This email already has an account. Please log in.";
  if (/rate limit/i.test(msg)) return "Too many attempts. Please wait a few minutes and try again.";
  if (/signups are closed|signups not allowed|database error saving new user/i.test(msg)) return "New signups are closed right now. Please contact FollowFK support.";
  if (/error sending|sending (confirmation|recovery|magic)|smtp/i.test(msg)) return "We could not send the email right now. Please try again in a few minutes or contact FollowFK support.";
  if (/password should be|weak password/i.test(msg)) return "Please choose a stronger password (at least 8 characters).";
  if (/valid email|invalid email|unable to validate email/i.test(msg)) return "Please enter a valid email address.";
  return msg;
}

async function withBusy(form, fn) {
  const btns = $all("button[type=submit]", form);
  btns.forEach((b) => (b.disabled = true));
  try { await fn(); }
  catch (e) { toast(e.message || String(e), true); }
  finally { btns.forEach((b) => (b.disabled = false)); }
}

// =====================================================================
// Data loading
// =====================================================================
async function loadAll(silent = false) {
  try {
    const uid = state.user.id;
    const [clients, calls, templates, jobs, devices, appConfig, contacts] = await Promise.all([
      db.listClients(uid), db.listCalls(uid), db.listTemplates(uid), db.listJobs(uid), db.listDevices(uid), db.getAppConfig(), canSwitch() ? db.listContacts() : [],
    ]);
    state.contacts = contacts;
    state.clients = clients;
    state.calls = calls;
    state.templates = templates;
    state.jobs = jobs;
    state.devices = devices;
    state.appConfig = appConfig || {};
    state.loadedAt = Date.now();
    updateDueBadge();
  } catch (e) {
    if (!silent) toast("Could not load data: " + e.message, true);
  }
}

setInterval(async () => {
  if (document.visibilityState !== "visible" || !state.user || $("#appView").hidden) return;
  if (state.drawer) return; // never refresh under an open editor
  await loadAll(true);
  render();
}, 60000);

// =====================================================================
// Live call strip: the PC / phone recorder works in the background and the CRM shows
// "● Recording…" during the call, "AI notes…" after it, then opens the notes by itself.
// =====================================================================
const live = { jobs: new Map(), busy: false, timer: 0 };
function liveSince(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
// A recorder reports every few minutes, also during a call. Silent for longer = closed, asleep or offline: its last "recording" is no longer true.
function stillReporting(d, now = Date.now()) {
  return now - new Date(d.last_seen_at).getTime() < (d.platform === "android" ? 45 : 20) * 60000;
}
async function livePoll() {
  if (live.busy || document.visibilityState !== "visible" || !state.user || $("#appView").hidden) return;
  live.busy = true;
  try {
    const uid = state.user.id;
    const since = new Date(Date.now() - 3 * 3600e3).toISOString();
    const [devs, jobs] = await Promise.all([
      db.sb.from("devices").select("device_id,platform,label,setup,last_seen_at,recording_on").eq("user_id", uid),
      db.sb.from("call_jobs").select("id,status,name_hint,call_log_id,source,duration_sec").eq("owner_id", uid).gte("created_at", since).order("id", { ascending: false }).limit(10),
    ]);
    const lines = [];
    for (const d of devs.data || []) {
      const l = (d.setup || {}).live || {};
      const fresh = l.at && Date.now() - new Date(l.at).getTime() < 3 * 3600e3 && stillReporting(d);
      if (!fresh) continue;
      const who = l.who ? ` · ${esc(l.who)}` : "";
      if (l.state === "recording") lines.push(`<span class="ls-dot"></span><b>Recording</b> ${esc(l.source || "call")}${who} <span class="ls-time" data-since="${esc(l.since || l.at)}">${liveSince(l.since || l.at)}</span>`);
      else if (l.state === "uploading") lines.push(`<span class="ls-spin"></span>Call ended${who} · sending the recording…`);
    }
    let done = null;
    for (const j of jobs.data || []) {
      const before = live.jobs.get(j.id);
      if (j.status === "queued" || j.status === "processing") {
        lines.push(`<span class="ls-spin"></span><b>AI is writing the notes</b>${j.name_hint && !/^manual$/i.test(j.name_hint) ? ` · ${esc(j.name_hint)}` : ""}…`);
      } else if (before && before !== j.status) {
        if (j.status === "done" && j.call_log_id) done = j;
        else if (j.status === "skipped") toast("That call had no real conversation, so it was not added.");
        else if (j.status === "failed") toast("Notes could not be made for a call. See Calls → recorder jobs.", true);
      }
      live.jobs.set(j.id, j.status);
    }
    paintRecStatus(devs.data || []);
    // the switch on the Apps page shows at once when a recorder has followed it
    let moved = false;
    for (const d of devs.data || []) {
      const old = state.devices.find((x) => x.device_id === d.device_id);
      if (!old) continue;
      if (old.recording_on !== d.recording_on || !!(old.setup || {}).paused !== !!(d.setup || {}).paused) moved = true;
      Object.assign(old, d);
    }
    if (moved && $("#recorderList")) $("#recorderList").innerHTML = state.devices.map((d) => deviceCard(d)).join("");
    const el = $("#liveStrip");
    el.innerHTML = lines.map((x) => `<div class="ls-row">${x}</div>`).join("");
    el.hidden = !lines.length;
    if (done) {
      await loadAll(true);
      render();
      toast("Call notes are ready");
      if (!state.drawer) openCall(done.call_log_id);
    }
  } catch (_) { /* offline: try again next time */ }
  finally { live.busy = false; }
}
/** Top bar: is each recorder (PC / phone) on right now? A recorder reports in every few minutes;
 *  no report for a while = off (closed, PC asleep or no internet). */
function paintRecStatus(devs) {
  const box = $("#recStatus");
  if (!box) return;
  const now = Date.now();
  const latest = new Map(); // newest device per kind
  for (const d of devs) {
    const kind = d.platform === "android" ? "Phone" : "PC";
    const prev = latest.get(kind);
    if (!prev || new Date(d.last_seen_at) > new Date(prev.last_seen_at)) latest.set(kind, d);
  }
  const chips = [...latest.entries()].sort(([a], [b]) => (a === "PC" ? -1 : 1)).map(([kind, d]) => {
    const age = (now - new Date(d.last_seen_at).getTime()) / 60000;
    const l = (d.setup || {}).live || {};
    const recording = l.state === "recording" && l.at && now - new Date(l.at).getTime() < 3 * 3600e3 && stillReporting(d, now);
    const byUser = !recording && (d.recording_on === false || (d.setup || {}).paused === true);
    const on = !byUser && (recording || age < (kind === "PC" ? 20 : 45));
    const st = recording ? "rec" : on ? "on" : "off";
    const word = recording ? "Recording" : on ? "on" : "off";
    const tip = byUser ? `${kind} recorder is switched off. Click to turn it on.` : recording ? `${kind} recorder is recording a call now` : on ? `${kind} recorder is working · checked ${ago(d.last_seen_at)}`
      : `${kind} recorder has not reported since ${ago(d.last_seen_at)}: open it, or check the internet`;
    return `<span class="rs ${st}" title="${esc(tip)}"><i></i><span class="rs-k">${kind}</span><span class="rs-w"> ${recording ? word : "recorder " + word}</span></span>`;
  });
  box.innerHTML = chips.join("");
  box.hidden = !chips.length;
}
setInterval(livePoll, 4000);
setInterval(() => document.querySelectorAll("#liveStrip .ls-time").forEach((t) => (t.textContent = liveSince(t.dataset.since))), 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") livePoll(); });
function updateDueBadge() {
  const n = dueNowList().length;
  const el = $("#navDue");
  el.textContent = n;
  el.hidden = n === 0;
  const now = Date.now();
  el.classList.toggle("alert", pendingWithTime().some((c) => new Date(c.followup_at).getTime() < now));
}

// =====================================================================
// Follow-up helpers
// =====================================================================
function pendingWithTime() {
  return state.clients.filter((c) => c.status === "Pending" && c.followup_at);
}
function dueNowList() {
  const today = todayIn(state.tz);
  const now = Date.now();
  return pendingWithTime().filter((c) => c.followup_date === today || new Date(c.followup_at).getTime() < now);
}
function sortByAt(a, b) { return new Date(a.followup_at) - new Date(b.followup_at); }

function buildDrip(baseDate, time12, strat) {
  const s = { ...DEFAULT_DRIP, ...(strat || {}) };
  const out = [];
  let off = 0;
  for (let i = 1; i <= s.daily_days; i++) {
    off = i;
    out.push({ date: addDays(baseDate, off), time: time12, action: `Auto Follow-Up (Daily ${i}/${s.daily_days}): Response check krna`, whatsapp_msg: "" });
  }
  for (let j = 1; j <= s.interval_repeats; j++) {
    off += s.interval_days;
    out.push({ date: addDays(baseDate, off), time: time12, action: `Auto Follow-Up (${s.interval_days}-Day ${j}/${s.interval_repeats}): ${s.interval_days} din baad follow-up`, whatsapp_msg: "" });
  }
  if (s.weekly_enabled) {
    off += 7;
    out.push({ date: addDays(baseDate, off), time: time12, action: "Auto Follow-Up (Weekly): Haftawar follow-up (jab tak aap na rokein)", whatsapp_msg: "", repeat_weekly: true });
  }
  return out;
}

function templateFor(slot) {
  const t = state.templates.find((x) => x.slot === slot);
  return t ? t.full_message : "";
}

function replaceClient(row) {
  const i = state.clients.findIndex((c) => c.id === row.id);
  if (i >= 0) state.clients[i] = row; else state.clients.unshift(row);
  updateDueBadge();
}

// =====================================================================
// Router
// =====================================================================
const TITLES = { dashboard: "Dashboard", followups: "Follow-ups", clients: "Clients", calls: "Calls", apps: "Apps & recorders", settings: "Settings", admin: "Admin", whatsapp: "WhatsApp agent" };

window.addEventListener("hashchange", route);
function route() {
  if (!state.user || $("#appView").hidden) return;
  // a phone reminder opens ONE client: #/client/<id> (its follow-up, notes and WhatsApp button)
  const one = location.hash.match(/^#\/client\/(\d+)/);
  if (one) {
    history.replaceState(null, "", "#/followups");
    const open = (tries = 0) => {
      if (state.clients.some((c) => String(c.id) === one[1])) openClient(one[1]);
      else if (tries < 20) setTimeout(() => open(tries + 1), 500);
    };
    setTimeout(open, 0);
  }
  let r = (location.hash.match(/^#\/(\w+)/) || [])[1] || "dashboard";
  const fu = location.hash.match(/^#\/followups\/(\w+)/);
  if (fu) state.fuTab = fu[1];
  if (r !== state.route) exitSelect();
  if (!TITLES[r] || ((r === "admin" || r === "whatsapp") && state.profile.role !== "admin")) r = "dashboard";
  const page0 = r === "settings" ? (location.hash.match(/^#\/settings\/(\w+)/) || [])[1] || "" : "";
  state.setFromList = state.route === "settings" && !state.setPage && !!page0; // Back then really goes back
  state.setPage = page0;
  state.route = r;
  document.body.dataset.route = r; // the phone layout depends on the page
  $("#pageTitle").textContent = r === "settings" && state.setPage && settingsPageOk(state.setPage) ? SETTINGS_PAGES[state.setPage][2] : TITLES[r];
  $all("[data-route]").forEach((a) => a.classList.toggle("active", a.dataset.route === r));
  render();
  window.scrollTo(0, 0);
  const page = $("#page");
  page.classList.remove("enter");
  void page.offsetWidth; // restart the entrance animation
  page.classList.add("enter");
  if (r === "dashboard") countUp(page);
}
function render() {
  const page = $("#page");
  const view = { dashboard: viewDashboard, followups: viewFollowups, clients: viewClients, calls: viewCalls, apps: viewApps, settings: viewSettings, admin: viewAdmin, whatsapp: () => viewWhatsApp(state) }[state.route];
  page.innerHTML = noticeBanner() + view();
  paintSelection();
  if (state.route === "admin") loadAdmin();
  if (state.route === "settings") fillSettingsPay();
}
async function fillSettingsPay() {
  const box = $("#settingsPay");
  if (!box) return;
  try { await loadPay(); if ($("#settingsPay")) $("#settingsPay").innerHTML = payBoxHtml(); }
  catch (e) { box.innerHTML = `<p class="tiny muted">Could not load payment details: ${esc(e.message)}</p>`; }
}

// =====================================================================
// Shared row renderers
// =====================================================================
function qualityBadge(q) {
  if (!q) return "";
  return `<span class="badge ${esc(q.toLowerCase())}">${esc(q)}</span>`;
}
function statusBadge(s) {
  return `<span class="badge ${s === "Done" ? "done" : "pending"}">${esc(s || "—")}</span>`;
}
function followupRow(c, { showDate = false } = {}) {
  const late = c.status === "Pending" && new Date(c.followup_at).getTime() < Date.now();
  const chip = c.status === "Done" ? "done" : late ? "late" : "";
  const label = showDate ? `<span>${esc(prettyDate(c.followup_date, state.tz))}</span><br> <span>${esc(c.followup_time)}</span>` : esc(c.followup_time || "—");
  const note = firstLine(c.discussion_notes) || c.visa_country || "";
  const linked = isLinkedPhone(c.phone);
  return `
    <div class="item fu" data-action="open-client" data-id="${c.id}">
      <div class="time-chip ${chip}">${label}</div>
      <div class="main-col">
        <div class="name"><span class="nm">${esc(c.client_name || displayPhone(c.phone))}</span>
          ${c.webinar_slot ? `<span class="badge webinar">Webinar ${esc(c.webinar_slot)}</span>` : ""}
          ${c.is_office_visit ? `<span class="badge">Office visit</span>` : ""}</div>
        <div class="sub">${esc(note)}</div>
      </div>
      <div class="actions">
        ${linked ? `<button class="btn sm wa" data-action="wa" data-id="${c.id}" title="Open WhatsApp chat">${ico("chat", 14)}<span class="lbl">WhatsApp</span></button>` : ""}
        <button class="btn sm notes" data-action="full-notes" data-id="${c.id}" title="Full call notes">${ico("notes", 14)}<span class="lbl">Notes</span></button>
        ${c.status === "Pending" ? `<button class="btn sm" data-action="done" data-id="${c.id}" title="Mark done / move to next step">${ico("check", 14)}Done</button>
        <button class="btn sm" data-action="snooze" data-id="${c.id}" title="Move to tomorrow, same time">+1 day</button>` : ""}
      </div>
    </div>`;
}
function firstLine(t) {
  const s = String(t || "").replace(/^\[Next Step\]\s*/, "").trim();
  return s.split("\n")[0].slice(0, 160);
}

// =====================================================================
// Views
// =====================================================================
function viewDashboard() {
  const tz = state.tz;
  const today = todayIn(tz);
  const now = Date.now();
  const pend = pendingWithTime();
  const todayList = state.clients.filter((c) => c.followup_at && c.followup_date === today).sort(sortByAt);
  const overdue = pend.filter((c) => new Date(c.followup_at).getTime() < now && c.followup_date !== today);
  const week = pend.filter((c) => c.followup_date > today && c.followup_date <= addDays(today, 7));
  const weekAgo = now - 7 * 86400000;
  const callsWeek = state.calls.filter((c) => new Date(c.call_date).getTime() >= weekAgo);
  const left = todayList.filter((c) => c.status === "Pending").length;
  const summary = [
    left ? `${left} follow-up${left === 1 ? "" : "s"} left today` : "Nothing left for today",
    overdue.length ? `${overdue.length} missed` : "",
  ].filter(Boolean).join(" · ");

  return `
    <div class="page-head"><div><div class="eyebrow">${esc(new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(new Date()))}</div><h2>${esc(summary)}</h2></div></div>
    ${!(state.settings && state.settings.gemini_api_key) ? `
    <a class="notice" href="#/settings/ai">${ico("key", 18)}
      <span style="flex:1"><strong style="font-weight:500">Connect your Gemini key</strong><br><span class="tiny muted">Call notes and automatic follow-up times are written with your own free Gemini key. It takes about a minute.</span></span>
      <span class="btn sm">Set up</span></a>` : ""}
    <div class="stats">
      <a class="stat c1" href="#/followups/today"><span class="si">${ico("clock", 16)}</span><span class="label">Due today</span><span class="value">${todayList.length}</span><span class="sub">${left} still open</span></a>
      <a class="stat c2 ${overdue.length ? "alert" : ""}" href="#/followups/missed"><span class="si">${ico("bell", 16)}</span><span class="label">Missed</span><span class="value">${overdue.length}</span><span class="sub">past their time</span></a>
      <a class="stat c3" href="#/followups/upcoming"><span class="si">${ico("arrow", 16)}</span><span class="label">Next 7 days</span><span class="value">${week.length}</span><span class="sub">scheduled</span></a>
      <a class="stat c4" href="#/clients"><span class="si">${ico("users", 16)}</span><span class="label">Clients</span><span class="value">${state.clients.length}</span><span class="sub">${state.clients.filter((c) => c.lead_quality === "Hot" || c.lead_quality === "Good").length} hot or good</span></a>
      <a class="stat c5" href="#/calls"><span class="si">${ico("phone", 16)}</span><span class="label">Calls</span><span class="value">${callsWeek.length}</span><span class="sub">last 7 days</span></a>
    </div>
    <div class="two-col">
      <div class="card">
        <div class="card-h"><h3>Today's follow-ups</h3><span class="spacer"></span><a href="#/followups">See all ${ico("arrow", 13)}</a></div>
        <div class="list">${
          [...overdue.sort(sortByAt), ...todayList].map((c) => followupRow(c, { showDate: c.followup_date !== today })).join("") ||
          `<div class="empty"><strong>You are all caught up</strong><span class="tiny">New follow-ups appear here after every call.</span></div>`
        }</div>
      </div>
      <div class="card">
        <div class="card-h"><h3>Recent calls</h3><span class="spacer"></span><a href="#/calls">All calls ${ico("arrow", 13)}</a></div>
        <div class="list">${state.calls.slice(0, 6).map(callRow).join("") || `<div class="empty">No calls yet.</div>`}</div>
      </div>
    </div>`;
}

/** Follow-ups page in separate lists: Today · Pending (missed) · Upcoming · Done today. */
function viewFollowups() {
  const tz = state.tz;
  const today = todayIn(tz);
  const now = Date.now();
  const pend = pendingWithTime().sort(sortByAt);
  const lists = {
    today: pend.filter((c) => c.followup_date === today),
    missed: pend.filter((c) => new Date(c.followup_at).getTime() < now && c.followup_date !== today),
    upcoming: pend.filter((c) => c.followup_date > today),
    done: state.clients.filter((c) => c.status === "Done" && c.followup_date === today).sort(sortByAt),
  };
  if (!lists[state.fuTab]) state.fuTab = lists.today.length || !lists.missed.length ? "today" : "missed";
  const tab = state.fuTab;
  const tabBtn = (k, label) => `<button type="button" class="seg-btn ${tab === k ? "active" : ""} ${k === "missed" && lists.missed.length ? "alert" : ""}" data-action="fu-tab" data-tab="${k}">${label}<span class="n">${lists[k].length}</span></button>`;
  let body;
  if (tab === "upcoming") {
    const groups = [
      ["Tomorrow", lists.upcoming.filter((c) => c.followup_date === addDays(today, 1)), false],
      ["This week", lists.upcoming.filter((c) => c.followup_date > addDays(today, 1) && c.followup_date <= addDays(today, 7)), true],
      ["Later", lists.upcoming.filter((c) => c.followup_date > addDays(today, 7)), true],
    ].filter(([, l]) => l.length);
    body = groups.map(([title, list, showDate]) => `<div class="group-title">${esc(title)}<span class="n">${list.length}</span></div>${list.map((c) => followupRow(c, { showDate })).join("")}`).join("");
  } else {
    body = lists[tab].map((c) => followupRow(c, { showDate: tab === "missed" })).join("");
  }
  const empty = { today: "Nothing due today.", missed: "No missed follow-ups. Well done!", upcoming: "Nothing scheduled after today.", done: "Nothing marked done today yet." }[tab];
  const noDate = state.clients.filter((c) => c.status === "Pending" && !c.followup_at).length;
  return `
    <div class="seg fu-tabs">${tabBtn("today", "Today")}${tabBtn("missed", "Pending")}${tabBtn("upcoming", "Upcoming")}${tabBtn("done", `<span>Done<span class="hide-sm"> today</span></span>`)}</div>
    <p class="tiny muted fu-hint">Tip: press and hold a follow-up → <b>Select</b> to tick several and mark them done together.</p>
    <div class="card">${body || `<div class="empty">${empty}</div>`}</div>
    ${noDate ? `<p class="tiny muted">${noDate} pending client${noDate === 1 ? " has" : "s have"} no follow-up time yet. Open <a href="#/clients">Clients</a> to schedule.</p>` : ""}`;
}

function viewClients() {
  const f = state.clientFilter;
  const countries = [...new Set(state.clients.map((c) => (c.visa_country || "").trim()).filter(Boolean))].sort();
  const list = filteredClients();
  const chip = (group, val, label) => `<button class="chip ${f[group] === val ? "active" : ""}" data-action="filter" data-group="${group}" data-val="${esc(val)}">${esc(label)}</button>`;
  return `
    <div class="toolbar filters">
      <input type="search" id="clientSearch" placeholder="Search name, number, country, notes…" value="${esc(f.q)}" />
      <select id="countryFilter"><option value="all">All countries</option>${countries.map((c) => `<option ${f.country === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select>
      <select id="sortClients">
        <option value="next" ${f.sort === "next" ? "selected" : ""}>Next follow-up first</option>
        <option value="recent" ${f.sort === "recent" ? "selected" : ""}>Recently updated</option>
        <option value="name" ${f.sort === "name" ? "selected" : ""}>Name A–Z</option>
      </select>
    </div>
    <div class="chips">
      ${chip("status", "all", "All")}${chip("status", "Pending", "Pending")}${chip("status", "Done", "Done")}
      <span class="sep"></span>
      ${chip("quality", "all", "Any lead")}${QUALITIES.map((q) => chip("quality", q, q)).join("")}
    </div>
    ${doublesCard()}
    <div class="card" id="clientTable">${clientTable(list)}</div>`;
}
// ---------- one client saved twice / name <-> number (admin account) ----------
const notDouble = () => { try { return JSON.parse(readPref("ffk_not_double") || "[]"); } catch { return []; } };
const openPairs = () => { const no = notDouble(); return canSwitch() ? doublePairs(state.clients).filter((p) => !no.includes(`${p.keep.id}-${p.drop.id}`)) : []; };
const joinButtons = (p) => `<button class="btn sm primary" type="button" data-action="join-clients" data-keep="${p.keep.id}" data-drop="${p.drop.id}">Join into one</button>
  <button class="btn sm ghost" type="button" data-action="not-double" data-pair="${p.keep.id}-${p.drop.id}">Not the same</button>`;
function doublesCard() {
  const pairs = openPairs();
  if (!pairs.length) return "";
  const one = (c) => `<a href="#" data-action="open-client" data-id="${c.id}"><strong>${esc(c.client_name)}</strong></a> <span class="tiny muted">${esc(displayPhone(c.phone))}${c.visa_country ? " · " + esc(c.visa_country) : ""}</span>`;
  return `<div class="card" id="doublesCard"><div class="card-h"><h3>Saved twice?</h3><span class="badge">${pairs.length}</span><span class="spacer"></span><span class="tiny muted">Joining keeps all notes, calls and chat</span></div>
    <div class="card-b form">${pairs.map((p) => `<div class="row"><span style="flex:1;min-width:200px">${one(p.keep)}<br>${one(p.drop)}</span>${joinButtons(p)}</div>`).join("")}</div></div>`;
}
/** Under the name and number boxes: the number for this name, the name for this number, or "already saved". */
function paintNumberHint(leaving) {
  const f = $("#clientForm"), box = $("#numberHint");
  if (!f || !box || !state.drawer) return;
  const id = state.drawer.id;
  const people = [...state.clients.filter((c) => c.id !== id && isLinkedPhone(c.phone)).map((c) => ({ name: c.client_name, phone: c.phone, id: c.id })), ...(state.contacts || [])];
  const name = f.client_name.value.trim(), phone = f.phone.value.trim();
  if (phone && phone !== f.dataset.autoPhone) {
    const p = byPhone(phone, people);
    if (p && !p.id && (!name || name === f.dataset.autoName)) { f.client_name.value = p.name; f.dataset.autoName = p.name; }
    box.innerHTML = !p ? "" : p.id
      ? `This number is already saved as <strong>${esc(p.name)}</strong>. Save joins both into one client. <button class="btn sm" type="button" data-action="open-client" data-id="${p.id}">Open it</button>`
      : `In your contacts: <strong>${esc(p.name)}</strong>`;
    return;
  }
  const hits = byName(name, people);
  if (phone && !hits.some((p) => p.phone === phone)) { f.phone.value = ""; f.dataset.autoPhone = ""; } // the name was changed: the filled number no longer fits
  if (leaving && hits.length === 1 && !f.phone.value) { f.phone.value = hits[0].phone; f.dataset.autoPhone = hits[0].phone; }
  box.innerHTML = !hits.length ? "" : `Number for this name: ${hits.slice(0, 6).map((p) => `<button class="btn sm" type="button" data-action="use-number" data-phone="${esc(p.phone)}">${esc(p.name)} · ${esc(displayPhone(p.phone))}${p.id ? " (client)" : ""}</button>`).join(" ")}`;
}
async function joinClients(keepId, dropId) {
  const m = await db.mergeClients(+keepId, +dropId);
  await loadAll(true);
  return m;
}
function filteredClients() {
  const f = state.clientFilter;
  const q = f.q.trim().toLowerCase();
  const qDigits = q.replace(/\D+/g, "");
  let list = state.clients.filter((c) => {
    if (f.status !== "all" && c.status !== f.status) return false;
    if (f.quality !== "all" && c.lead_quality !== f.quality) return false;
    if (f.country !== "all" && (c.visa_country || "").trim() !== f.country) return false;
    if (!q) return true;
    const hay = `${c.client_name} ${c.visa_country} ${c.discussion_notes} ${c.lead_quality}`.toLowerCase();
    if (hay.includes(q)) return true;
    return qDigits.length >= 3 && (String(c.phone).includes(qDigits) || normalizePhone(qDigits).includes(qDigits) && String(c.phone).includes(normalizePhone(qDigits)));
  });
  if (f.sort === "name") list.sort((a, b) => (a.client_name || "").localeCompare(b.client_name || ""));
  else if (f.sort === "next") {
    list.sort((a, b) => {
      const ap = a.status === "Pending" && a.followup_at ? new Date(a.followup_at).getTime() : Infinity;
      const bp = b.status === "Pending" && b.followup_at ? new Date(b.followup_at).getTime() : Infinity;
      return ap - bp || new Date(b.updated_at) - new Date(a.updated_at);
    });
  }
  return list;
}
function clientTable(list) {
  if (!list.length) return `<div class="empty">No clients match.</div>`;
  const shown = list.slice(0, 400);
  const met = new Map(state.calls.filter(meetingOf).map((k) => [k.client_phone, k])); // clients with a Zoom meeting
  return `
    <div class="table-wrap"><table class="clients">
      <thead><tr><th>Client</th><th class="hide-sm">Country</th><th>Lead</th><th>Next follow-up</th><th class="hide-sm">Status</th><th class="hide-sm">Notes</th></tr></thead>
      <tbody>${shown.map((c) => `
        <tr data-action="open-client" data-id="${c.id}">
          <td><div class="row" style="flex-wrap:nowrap">${avatar(c.client_name)}
            <div style="min-width:0"><strong class="clip">${esc(c.client_name || "Unnamed")}</strong>${met.has(c.phone) ? `${meetingBadge(met.get(c.phone))} ` : ""}<span class="tiny muted">${esc(displayPhone(c.phone))}</span></div></div></td>
          <td class="hide-sm">${esc(c.visa_country || "—")}</td>
          <td class="c-lead ${c.lead_quality ? "" : "none"}">${qualityBadge(c.lead_quality) || "—"}</td>
          <td class="c-next ${c.followup_at && c.status === "Pending" ? (new Date(c.followup_at).getTime() < Date.now() ? "late" : "") : "none"}">${c.followup_at && c.status === "Pending" ? esc(prettyDate(c.followup_date, state.tz) + ", " + c.followup_time) : "—"}</td>
          <td class="hide-sm">${statusBadge(c.status)}</td>
          <td class="hide-sm"><span class="clip tiny muted">${esc(firstLine(c.discussion_notes))}</span></td>
        </tr>`).join("")}</tbody>
    </table></div>
    <div class="tiny muted" style="padding:10px 14px">${list.length} client${list.length === 1 ? "" : "s"}${list.length > shown.length ? ` · showing first ${shown.length}, refine your search` : ""}</div>`;
}

/** "Zoom Meeting" when the notes of this call say it was an online meeting, else "". */
function meetingOf(call) {
  const m = String((call && call.crm_notes) || "").match(/^(?:Zoom|Teams) Meeting(?=\s*(?:\n|$))/);
  return m ? m[0] : "";
}
const meetingBadge = (call) => (meetingOf(call) ? `<span class="badge webinar">${meetingOf(call)}</span>` : "");
function callRow(c) {
  const client = state.clients.find((x) => x.phone === c.client_phone);
  const name = (client && client.client_name) || c.client_name || displayPhone(c.client_phone);
  return `
    <div class="item" data-action="open-call" data-id="${c.id}">
      ${avatar(name)}
      <div class="main-col">
        <div class="name"><span class="nm">${esc(name)}</span> ${meetingBadge(c)} ${isLinkedPhone(c.client_phone) ? "" : `<span class="badge">Not linked</span>`}</div>
        <div class="sub">${esc(prettyDateTime(c.call_date, state.tz))} · ${esc(duration(c.duration_sec))}${c.visa_country ? " · " + esc(c.visa_country) : ""}</div>
      </div>
    </div>`;
}
function noticeBanner() {
  const c = state.appConfig || {};
  const parts = [];
  if (c.service_enabled === false && state.profile.role === "admin") parts.push(`<div class="notice danger">${ico("shield", 18)}<span style="flex:1"><strong style="font-weight:600">FollowFK is switched OFF for all users.</strong><br><span class="tiny muted">Only you (admin) can use it. Turn it back on in Admin.</span></span><a class="btn sm" href="#/admin">Admin</a></div>`);
  if (c.notice) parts.push(`<div class="notice info">${ico("bell", 18)}<span style="flex:1">${esc(c.notice)}</span></div>`);
  return parts.join("");
}

// ---------- cloud processing queue (phone / PC recorders) ----------
const JOB_LABEL = { queued: "Waiting for AI", processing: "AI is writing notes", done: "Notes ready", skipped: "No conversation", failed: "Needs attention" };
function jobProblem(j) {
  const [code, ...rest] = String(j.last_error || "").split(": ");
  const msg = rest.join(": ");
  if (code === "nokey") return "Add your Gemini key in Settings — this call will then be processed automatically.";
  if (code === "key") return "Your Gemini key was not accepted. Check it in Settings, then press Retry.";
  if (code === "quota") return "Your Gemini key's daily limit is used up. It retries automatically every hour.";
  if (code === "inactive") return "Your plan is paused or expired. It will be processed once your plan is active.";
  if (code === "audio") return "The audio could not be read (" + (msg || "unsupported file") + ").";
  return msg || j.last_error || "";
}
function jobRow(j) {
  const who = j.name_hint || (j.phone_hint ? displayPhone(normalizePhone(j.phone_hint) || j.phone_hint) : "") || j.file_name || "Recording";
  const cls = j.status === "failed" ? "hot" : j.status === "done" ? "good" : j.status === "skipped" ? "cold" : "average";
  const src = { android: "Phone", pc: "PC", web: "Web", extension: "WhatsApp Web" }[j.source] || j.source;
  const canRetry = (j.status === "failed" || j.status === "skipped") && !j.audio_deleted;
  const waiting = j.status === "queued" && j.last_error ? ` · ${esc(jobProblem(j))}` : "";
  return `
    <div class="item" ${j.call_log_id ? `data-action="open-call" data-id="${j.call_log_id}"` : ""}>
      ${avatar(who)}
      <div class="main-col">
        <div class="name"><span class="nm">${esc(who)}</span> <span class="badge ${cls}">${esc(JOB_LABEL[j.status] || j.status)}</span></div>
        <div class="sub why">${esc(src)} · ${esc(prettyDateTime(j.recorded_at || j.created_at, state.tz))}${j.duration_sec ? " · " + esc(duration(j.duration_sec)) : ""}${j.status === "failed" ? ` · <span style="color:var(--red)">${esc(jobProblem(j))}</span>` : waiting}</div>
      </div>
      ${canRetry ? `<div class="actions"><button class="btn sm" data-action="retry-job" data-id="${j.id}">${ico("refresh", 14)}Retry</button></div>` : ""}
    </div>`;
}
function viewCalls() {
  const q = state.callFilter.q.trim().toLowerCase();
  const list = state.calls.filter((c) => !q || `${c.client_name} ${c.client_phone} ${c.crm_notes} ${c.visa_country}`.toLowerCase().includes(q));
  const open = state.jobs.filter((j) => j.status === "queued" || j.status === "processing" || j.status === "failed");
  return `
    ${open.length ? `<div class="card">
      <div class="card-h"><h3>From your phone / PC recorder</h3><span class="spacer"></span><span class="tiny muted">${open.length} not finished</span></div>
      <div class="list">${open.map(jobRow).join("")}</div></div>` : ""}
    <div class="toolbar"><input type="search" id="callSearch" placeholder="Search calls by name, number or notes…" value="${esc(state.callFilter.q)}" /></div>
    <div class="card"><div class="list" id="callList">${list.map(callRow).join("") || `<div class="empty">No calls found.</div>`}</div></div>
    <p class="tiny muted">Calls recorded on your phone or PC are processed in the cloud: notes appear here within a minute or two, even if this page is closed. <a href="#/apps">Set up recorders</a></p>`;
}

// ---------- Apps & recorders ----------
const DOWNLOADS = { apk: "downloads/FollowFK-CallSync.apk", pc: "downloads/FollowFK-Recorder.exe" };
function ago(iso) {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}
function deviceSetupList(d) {
  const s = d.setup || {};
  const items = d.platform === "android" ? [
    ["Permissions", s.permissions],
    ["Call recordings folder", s.all_files],
    ...(s.phone_recorder_needed ? [["Phone auto call recording", s.phone_recorder_seen]] : []),
    ...("wa_calls" in s ? [["WhatsApp calls setting", s.wa_calls]] : []),
    ...(s.wa_last ? [[`Last WhatsApp call: ${s.wa_last}`, s.wa_last === "recorded"]] : []),
    ["Battery unrestricted", s.battery],
    ...(s.reminders ? [["Reminders on time", s.reminders.on && s.reminders.notifications && s.reminders.exact]] : []),
  ] : [
    ["Microphone", s.mic],
    ["Computer sound", s.loopback],
    ["Starts with Windows", s.autostart],
  ];
  return items.map(([k, ok]) => `<span class="badge ${ok ? "good" : "hot"}">${esc(k)}</span>`).join(" ");
}
/** The recorder on/off button is only for the admin account; users see the page as before. */
const canSwitch = () => !!(state.profile && state.profile.role === "admin");
/** On/off button of one recorder. Older recorder versions do not know it yet. */
// Everybody can switch automatic recording on / off. The phone app follows it from 2.5.1 on (admin test only), so other phones show no button.
const hasSwitch = (d) => canSwitch() || d.platform !== "android" || !!(d.setup || {}).switch;
function recSwitch(d) {
  const s = d.setup || {}, on = d.recording_on !== false;
  if (!s.switch) return `<button class="btn sm" disabled title="This recorder needs the newest version first">On / Off: update needed</button>`;
  const waiting = !!s.paused === on; // the recorder has not followed yet
  const away = Date.now() - new Date(d.last_seen_at).getTime() > (d.platform === "android" ? 45 : 20) * 60000;
  return `<button class="btn sm ${on ? "" : "primary"}" data-action="rec-switch" data-id="${esc(d.device_id)}" data-on="${on ? 0 : 1}">${on ? "Turn recording off" : "Turn recording on"}</button>
    <span class="badge ${on ? "good" : "hot"}">${waiting ? (away ? `Will turn ${on ? "on" : "off"} when it is online` : `Turning ${on ? "on" : "off"}…`) : `Recording is ${on ? "on" : "off"}`}</span>`;
}
function deviceCard(d, mine = true) {
  const stale = Date.now() - new Date(d.last_seen_at).getTime() > 36 * 3600000;
  const s = d.setup || {};
  return `
    <div class="item" style="cursor:default;align-items:flex-start">
      <div class="dev-ico">${ico(d.platform === "android" ? "smartphone" : "monitor", 18)}</div>
      <div class="main-col" style="gap:6px">
        <div class="name">${esc(d.label || d.platform)} <span class="badge ${stale ? "hot" : "good"}">${stale ? "Not seen for a while" : "Online"}</span></div>
        <div class="sub">${esc(d.os_version)} · app ${esc(d.app_version)} · seen ${esc(ago(d.last_seen_at))} · last upload ${esc(ago(d.last_upload_at))}${s.queue ? ` · ${s.queue} waiting to upload` : ""}${s.missed_calls ? ` · <span style="color:var(--red)">${s.missed_calls} call(s) without recording</span>` : ""}</div>
        ${mine && hasSwitch(d) ? `<div class="row" style="gap:8px">${recSwitch(d)}</div>` : ""}
        <div class="row" style="gap:5px">${deviceSetupList(d)}</div>
        ${d.last_error ? `<div class="tiny" style="color:var(--red)">${esc(d.last_error)}</div>` : ""}
      </div>
      <button class="btn sm ghost" data-action="delete-device" data-id="${esc(d.device_id)}" title="Remove from list">${ico("x", 14)}</button>
    </div>`;
}
function viewApps() {
  const cfg = state.appConfig || {};
  const apkUrl = cfg.android_apk_url || DOWNLOADS.apk;
  const hasKey = !!(state.settings && state.settings.gemini_api_key);
  const recorders = `
    <div class="card">
      <div class="card-h"><h3>Your recorders</h3><span class="spacer"></span><span class="tiny muted">Automatic recording: turn each PC / phone on or off here</span></div>
      <div class="list" id="recorderList">${state.devices.map((d) => deviceCard(d)).join("") || `<div class="empty"><strong>No recorder connected yet</strong><span class="tiny">Install the Android app or the Windows recorder and log in.</span></div>`}</div>
      <p class="tiny muted" style="margin:0;padding:10px 16px 14px"><strong>Two CRM accounts on one PC?</strong> Open <em>FollowFK Recorder</em> from the Start menu and press <em>+ Add another CRM account</em> once. After that, turn recording on in the CRM that should get the calls: the other one turns off by itself.</p>
    </div>`;
  return `
    <div class="page-head"><div><div class="eyebrow">Record every call automatically</div><h2>Apps &amp; recorders</h2></div></div>
    ${hasKey ? "" : `<a class="notice" href="#/settings/ai">${ico("key", 18)}<span style="flex:1"><strong style="font-weight:500">First add your Gemini key</strong><br><span class="tiny muted">Recorders upload your calls; the AI notes are written with your own free Gemini key.</span></span><span class="btn sm">Settings</span></a>`}
    ${canSwitch() ? recorders : ""}
    <div class="apps-grid">
      <div class="card app-card">
        <div class="app-hero a1">${ico("smartphone", 26)}</div>
        <div class="card-b form">
          <div><h3>FollowFK mobile app (Android)</h3><p class="tiny muted" style="margin:4px 0 0">One app for everything on your phone: log in with this same account, get your <strong>follow-up reminders</strong>, open your CRM, and record calls. Recording starts with the call. When the call ends, a notification asks <strong>Save to CRM</strong> or <strong>Personal</strong>; saved calls become notes &amp; follow-ups and the recording is then deleted from the phone, personal calls are never uploaded.${cfg.android_latest_name ? ` Latest version ${esc(cfg.android_latest_name)}.` : ""}</p></div>
          <a class="btn primary" href="${esc(apkUrl)}" download>${ico("download", 15)}Download Android app <span class="tiny" style="opacity:.8">(about 5 MB)</span></a>
          <details><summary>How to install &amp; set up (2 minutes)</summary>
            <ol class="tiny steps-list">
              <li>Open this page on your phone and tap <strong>Download</strong>. If Chrome warns, tap <em>Download anyway</em>.</li>
              <li><strong>Samsung:</strong> first open <em>Settings → Security and privacy → Auto Blocker</em> and turn it <strong>off</strong> (it blocks every app that is not from the Play Store). You can turn it on again after the setup.</li>
              <li>Open the file → allow <em>Install unknown apps</em> for Chrome → <strong>Install</strong>. If Play Protect asks, tap <em>More details → Install anyway</em>.</li>
              <li>Open <strong>FollowFK</strong> and log in with this same email and password.</li>
              <li>Do every step in the app's <strong>Setup</strong> list. It is tailored to your phone brand and Android version: permissions, call recordings folder, battery, autostart, and the phone's own <strong>auto call recording</strong>.</li>
              <li>Make one test call longer than 20 seconds and tap <strong>Save to CRM</strong> on the notification when the call ends. In about a minute it appears under <a href="#/calls">Calls</a> with notes.</li>
              <li>Want every call saved without asking? In the app, switch off <em>Ask when a call ends</em>. To keep recordings on the phone, switch off <em>Delete a call recording from this phone when its CRM notes are ready</em>.</li>
              <li>Reminders: allow notifications when the app asks. Follow-up reminders come on this phone (not on the PC).</li>
            </ol>
            <p class="tiny muted">Android 10 and newer do not let any app record calls by itself. The app uses your phone's built-in call recorder (Samsung, Xiaomi, Oppo, Realme, Vivo, Tecno, Infinix and most others have it), and warns you if a call ended without a recording.</p>
          </details>
        </div>
      </div>
      <div class="card app-card">
        <div class="app-hero a2">${ico("monitor", 26)}</div>
        <div class="card-b form">
          <div><h3>Windows PC — auto recorder</h3><p class="tiny muted" style="margin:4px 0 0">Install once on every PC. Every WhatsApp Desktop, WhatsApp Web and Phone Link call is found by itself: recording starts when the call starts, stops when it ends, and the notes appear in your CRM. Both voices, no button to press. It updates itself.</p></div>
          <p class="tiny" style="margin:0"><strong>Easiest way (works on every PC, no warnings):</strong></p>
          <ol class="tiny steps-list" style="margin:0">
            <li>Press <strong>Copy</strong>: <div class="row" style="gap:6px;align-items:stretch;margin-top:4px"><input readonly id="psLine" style="flex:1;font-family:ui-monospace,Consolas,monospace;font-size:12px" value="irm ${esc(new URL("downloads/install-recorder.ps1", location.href).href)} | iex" /><button class="btn sm" type="button" data-action="copy-ps">${ico("copy", 14)}Copy</button></div></li>
            <li>Press the <strong>Windows key</strong>, type <strong>PowerShell</strong> and open it.</li>
            <li><strong>Right-click</strong> inside the blue window (this pastes the line) and press <strong>Enter</strong>. Wait 1–3 minutes.</li>
            <li>Log in with this same email and password. It starts with Windows from now on and updates itself.</li>
            <li>Make a WhatsApp call longer than 20 seconds: notes appear under <a href="#/calls">Calls</a>.</li>
          </ol>
          <details><summary>Or download the .exe file</summary>
            <a class="btn" href="${DOWNLOADS.pc}" download style="margin-top:6px">${ico("download", 15)}Download for Windows <span class="tiny" style="opacity:.8">(about 24 MB)</span></a>
            <p class="tiny muted">Run <strong>FollowFK-Recorder.exe</strong>. If SmartScreen appears: <em>More info → Run anyway</em>. If Windows says <em>"Smart App Control blocked this app"</em>, use the easy way above.</p>
          </details>
          <p class="tiny muted" style="margin:0">No install possible? Use the <strong>Record</strong> button at the top of this website for any call on this computer.</p>
        </div>
      </div>
    </div>
    ${canSwitch() ? "" : recorders}
    ${state.jobs.length ? `<div class="card"><div class="card-h"><h3>Recent recordings</h3><span class="spacer"></span><a href="#/calls">Calls ${ico("arrow", 13)}</a></div><div class="list">${state.jobs.slice(0, 15).map(jobRow).join("")}</div></div>` : ""}`;
}

// Settings: a list like a phone app; every line opens its own page (#/settings/<key>)
const SETTINGS_PAGES = {
  profile: ["Account", "user", "Your profile", "Name, business, phone"],
  plan: ["Account", "check", "Plan & payment", "Your plan and how to pay"],
  password: ["Account", "shield", "Password", "Change your login password"],
  ai: ["AI & calls", "key", "AI key", "Gemini key for call notes, Groq key for a second transcript"],
  workspace: ["AI & calls", "notes", "Name in notes & time zone", "Consultant, company, time zone"],
  followups: ["Follow-ups", "repeat", "Auto follow-up plan", "Daily, every few days, weekly"],
  webinars: ["Follow-ups", "chat", "Webinar messages", "One message for each webinar time"],
  reminders: ["Phone & PC", "bell", "Reminders", "Test the follow-up reminder"],
  contacts: ["Phone & PC", "users", "Save numbers in my phone", "Clients become phone contacts"],
  theme: ["App", "palette", "Theme", "Colour, dark mode, sidebar"],
};
const settingsPageOk = (k) => Object.hasOwn(SETTINGS_PAGES, k) && !(k === "plan" && state.profile.role === "admin") && !(k === "contacts" && !canSwitch());
/** Saving numbers in the phone: "ok" | "allow" (permission missing) | "update" (older app) | "none" (no phone yet). */
function contactsState(devices) {
  const phones = devices.filter((d) => d.platform === "android");
  const newer = (v) => { const [a, b, c] = String(v || "").split(".").map(Number); return a > 2 || (a === 2 && (b > 5 || (b === 5 && c >= 1))); };
  if (!phones.length) return "none";
  if (phones.some((d) => d.setup && d.setup.contacts === true)) return "ok";
  return phones.some((d) => newer(d.app_version)) ? "allow" : "update";
}
const CONTACTS_BADGE = { ok: ["good", "Working"], allow: ["hot", "Allow needed"], update: ["hot", "App update needed"], none: ["average", "No phone yet"] };
function contactsPage() {
  const st = contactsState(state.devices), [cls, label] = CONTACTS_BADGE[st];
  return `<div class="card">
      <div class="card-h"><h3>Save numbers in my phone</h3><span class="spacer"></span><span class="badge ${cls}">${label}</span></div>
      <div class="card-b form">
        <p class="tiny muted" style="margin:0">When you tell the WhatsApp agent to save a client, the FollowFK app saves the number in this phone, so WhatsApp shows the name. Contacts you already have are never changed.</p>
        ${st === "ok" ? `<p class="row" style="margin:0;flex-wrap:nowrap;gap:8px">${ico("check", 15)} Everything is ready. Nothing to do here.</p>` : `<ol class="tiny steps-list" style="margin:0">
          ${st === "allow" ? "" : `<li>Download and install app <strong>2.5.1</strong> over the old one. Your login and data stay.<br><a class="btn primary" style="margin-top:6px" href="downloads/FollowFK-2.5.1-test.apk" download>${ico("download", 15)}Download app 2.5.1</a></li>`}
          <li>Open the <strong>FollowFK</strong> app and tap the <strong>coloured strip at the very top</strong> (it shows the recorder's state and a ›).</li>
          <li>In the <strong>Setup</strong> list find <strong>Save clients as contacts</strong> and press <strong>Allow</strong>. If it is not in the list yet, close the app, open it again and wait a minute.</li>
          <li>Clients that are waiting are then saved by themselves.</li>
        </ol>`}
      </div>
    </div>`;
}
function settingsStatus(k) {
  const p = state.profile, s = state.settings || {}, b = (cls, txt) => `<span class="badge ${cls}">${esc(txt)}</span>`;
  if (k === "ai") return s.gemini_api_key ? b("good", "Key saved") : b("hot", "Key needed");
  if (k === "plan") return b(p.status === "active" ? "good" : "average", p.status === "active" ? "Active" : p.status === "trial" ? `${Math.max(0, daysLeft(p.expires_at))} days left` : "Blocked");
  if (k === "contacts") return b(...CONTACTS_BADGE[contactsState(state.devices)]);
  if (k === "webinars" && state.templates.length) return b("", String(state.templates.length));
  return "";
}
function settingsList() {
  const p = state.profile, line = (href, icon, title, sub, right = "") => `<a class="set-line" href="${href}"><span class="set-ico">${ico(icon, 18)}</span><span class="grow"><strong>${esc(title)}</strong><span class="tiny muted">${esc(sub)}</span></span>${right}<span class="set-go">${ico("arrow", 15)}</span></a>`;
  const groups = {};
  for (const [k, [g, icon, title, sub]] of Object.entries(SETTINGS_PAGES)) if (settingsPageOk(k)) (groups[g] ||= []).push(line(`#/settings/${k}`, icon, title, sub, settingsStatus(k)));
  groups["Phone & PC"].unshift(line("#/apps", "apps", "Apps & recorders", "Download, recording on / off"));
  if (p.role === "admin") groups["Follow-ups"].push(line("#/whatsapp", "chat", "WhatsApp agent", "Agent, messages, connection"));
  return `<div class="set-wrap">
    <a class="set-me" href="#/settings/profile"><span class="set-face">${esc((p.full_name || p.email || "?").trim()[0].toUpperCase())}</span><span class="grow"><strong>${esc(p.full_name || "Your profile")}</strong><span class="tiny muted">${esc(p.email)}</span></span><span class="set-go">${ico("arrow", 15)}</span></a>
    ${Object.entries(groups).map(([g, l]) => `<div class="set-group"><div class="set-title">${esc(g)}</div><div class="card set-card">${l.join("")}</div></div>`).join("")}
    <div class="card set-card"><button type="button" class="set-line set-out" data-action="logout"><span class="set-ico">${ico("logout", 18)}</span><span class="grow"><strong>Log out</strong><span class="tiny muted">Only on this device; recorders keep working</span></span></button></div>
  </div>`;
}
function viewSettings() {
  const k = state.setPage;
  if (!k || !settingsPageOk(k)) return settingsList();
  return `<div class="set-wrap"><button type="button" class="set-back" data-action="set-back">${ico("arrow", 16)}Settings</button>${SETTINGS_VIEW[k]()}</div>`;
}
const SETTINGS_VIEW = {
  contacts: contactsPage,
  reminders: () => `<div class="card"><div class="card-h"><h3>Reminders</h3></div><div class="card-b form">
      <p class="tiny muted" style="margin:0">Follow-up reminders come on the phone with the FollowFK app, exactly at the follow-up time. The app's own switch: tap the coloured strip at the top of the app → <strong>Actions</strong> → <em>Follow-up reminders on this phone</em>.</p>
      <div class="row"><button class="btn primary" type="button" data-action="test-local-push">Test a reminder</button><a class="btn" href="#/apps">${ico("apps", 15)}Apps &amp; recorders</a></div>
    </div></div>`,
  profile: () => { const p = state.profile, planText = planLabel(p); return `<form class="card" data-form="profile">
      <div class="card-h"><h3>Your profile</h3></div>
      <div class="card-b form">
        <div class="grid2">
          <label>Full name<input name="full_name" value="${esc(p.full_name)}" required /></label>
          <label>Business name<input name="business_name" value="${esc(p.business_name)}" /></label>
        </div>
        <div class="grid2">
          <label>Email<input value="${esc(p.email)}" disabled /></label>
          <label>Phone<input name="phone" value="${esc(p.phone)}" placeholder="03xx xxxxxxx" /></label>
        </div>
        <div class="row"><span class="badge">${esc(planText)}</span><span class="spacer"></span><button class="btn primary" type="submit">Save profile</button></div>
      </div>
    </form>`; },
  plan: () => { const p = state.profile, planText = planLabel(p); return `<div class="card" id="planCard">
  <div class="card-h">${ico("check", 16)}<h3>Plan &amp; payment</h3><span class="spacer"></span><span class="badge ${p.status === "active" ? "good" : "average"}">${esc(planText)}</span></div>
  <div class="card-b" id="settingsPay"><div class="empty">Loading…</div></div>
    </div>`; },
  password: () => `<form class="card" data-form="password">
      <div class="card-h"><h3>Change password</h3></div>
      <div class="card-b form">
        <label>New password<input name="password" type="password" minlength="8" required autocomplete="new-password" /></label>
        <div class="row"><span class="spacer"></span><button class="btn" type="submit">Update password</button></div>
      </div>
    </form>`,
  ai: () => { const s = state.settings || {}; return `<form class="card" data-form="gemini">
      <div class="card-h"><h3>AI (Google Gemini)</h3><span class="spacer"></span>
        ${s.gemini_api_key ? `<span class="badge good">Key saved</span>` : `<span class="badge hot">Key needed</span>`}</div>
      <div class="card-b form">
        <p class="tiny muted" style="margin:0">Your call notes, AI assessment and follow-up times are made with <strong>your own</strong> free Gemini key.</p>
        <ol class="tiny" style="margin:0;padding-left:18px;display:grid;gap:4px">
          <li>Open <strong>aistudio.google.com/apikey</strong> and log in with your Gmail.</li>
          <li>Click <strong>Create API key</strong> → copy the whole key.</li>
          <li>Paste below → <strong>Test key</strong> → <strong>Save</strong>.</li>
        </ol>
        <label>Gemini API key<input name="gemini_api_key" id="geminiKey" type="password" value="${esc(s.gemini_api_key)}" autocomplete="off" spellcheck="false" placeholder="Paste your Gemini API key" /></label>
        <label>Model<select name="gemini_model" id="geminiModel">
          ${GEMINI_MODELS.map(([id, label]) => `<option value="${id}" ${(s.gemini_model || GEMINI_MODELS[0][0]) === id ? "selected" : ""}>${esc(label)}</option>`).join("")}
        </select></label>
        <label>Groq API key (free, second transcript — recommended) ${s.groq_api_key ? `<span class="badge good">Key saved</span>` : `<span class="badge">Optional</span>`}<input name="groq_api_key" id="groqKey" type="password" value="${esc(s.groq_api_key || "")}" autocomplete="off" spellcheck="false" placeholder="Paste your Groq API key (gsk_...)" /></label>
        <p class="tiny muted" style="margin:0">Groq also writes the call down, so the notes miss less. Get a free key at <a href="https://console.groq.com/keys" target="_blank" rel="noopener">console.groq.com/keys</a>. Leave empty to use Gemini only.</p>
        <div class="row">
          <button class="btn" type="button" data-action="toggle-key">Show</button>
          <button class="btn" type="button" data-action="test-gemini">Test key</button>
          <span class="spacer"></span><button class="btn primary" type="submit">Save</button>
        </div>
        <p class="tiny muted" style="margin:0" id="geminiStatus"></p>
      </div>
    </form>`; },
  workspace: () => { const s = state.settings || {}, tzs = (Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [DEFAULT_TZ]); return `<form class="card" data-form="workspace">
      <div class="card-h"><h3>Workspace &amp; AI</h3></div>
      <div class="card-b form">
        <div class="grid2">
          <label>Consultant name (used in AI notes)<input name="consultant_name" value="${esc(s.consultant_name)}" placeholder="e.g. Ali" /></label>
          <label>Company name<input name="company_name" value="${esc(s.company_name)}" placeholder="e.g. ABC Consultants" /></label>
        </div>
        <label>Time zone<select name="timezone">${tzs.map((t) => `<option ${t === (s.timezone || DEFAULT_TZ) ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
        <div class="row"><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
      </div>
    </form>`; },
  followups: () => { const drip = { ...DEFAULT_DRIP, ...((state.settings || {}).drip_strategy || {}) }; return `<form class="card" data-form="drip">
      <div class="card-h"><h3>Auto follow-up plan</h3></div>
      <div class="card-b form">
        <p class="tiny muted" style="margin:0">Used by “Start auto follow-ups” on a client: daily first, then every few days, then weekly until you stop it.</p>
        <div class="grid3">
          <label>Daily follow-ups<input name="daily_days" type="number" min="0" max="14" value="${drip.daily_days}" /></label>
          <label>Then every (days)<input name="interval_days" type="number" min="1" max="14" value="${drip.interval_days}" /></label>
          <label>… how many times<input name="interval_repeats" type="number" min="0" max="10" value="${drip.interval_repeats}" /></label>
        </div>
        <label class="row" style="color:var(--text)"><input type="checkbox" name="weekly_enabled" style="width:auto" ${drip.weekly_enabled ? "checked" : ""} /> Then weekly until stopped</label>
        <div class="row"><span class="spacer"></span><button class="btn primary" type="submit">Save plan</button></div>
      </div>
    </form>`; },
  webinars: () => `<div class="card">
          <div class="card-h"><h3>Webinar messages</h3><span class="spacer"></span><button class="btn sm" type="button" data-action="add-template">+ Add slot</button></div>
          <div class="card-b form" id="templateList">
            ${state.templates.map(templateEditor).join("") || `<p class="tiny muted" style="margin:0">No webinar messages yet. Add one per webinar time (e.g. 7:00 PM). It is sent exactly as written.</p>`}
          </div>
        </div>`,
  theme: () => `<div class="card">
      <div class="card-h">${ico("palette", 16)}<h3>Theme</h3><span class="spacer"></span><span class="tiny muted">Saved on this device</span></div>
      <div class="card-b form">
        <div class="theme-grid">${ACCENTS.map(([k, label]) => `
          <button type="button" class="theme-card ${document.documentElement.dataset.accent === k ? "active" : ""}" data-action="accent" data-accent="${k}" aria-label="${label} theme">
            <span class="tp"><span class="tp-side"><i></i><i></i><i></i><i></i></span><span class="tp-main"><i></i><i></i><i></i></span></span>
            <span class="tp-name">${label}</span>
          </button>`).join("")}</div>
        <div class="appearance-row">
          <div><span class="tiny muted">Mode</span>
            <div class="seg three" style="width:250px">
              ${[["light", "Light"], ["dark", "Dark"], ["auto", "Auto"]].map(([m, l]) => `<button type="button" class="seg-btn ${(readPref("ffk_mode") || "auto") === m ? "active" : ""}" data-action="set-mode" data-mode="${m}">${l}</button>`).join("")}
            </div></div>
          <div><span class="tiny muted">Sidebar</span>
            <div class="seg" style="width:200px">
              ${[["vivid", "Colourful"], ["soft", "Light"]].map(([m, l]) => `<button type="button" class="seg-btn ${document.documentElement.dataset.style === m ? "active" : ""}" data-action="set-style" data-style="${m}">${l}</button>`).join("")}
            </div></div>
        </div>
      </div>
    </div>`,
};
const planLabel = (p) => (p.role === "admin" ? "Admin (no expiry)" : `${p.status === "trial" ? "Free trial" : p.status === "active" ? "Active" : "Blocked"} · until ${new Date(p.expires_at).toLocaleDateString("en-GB")}`);
function templateEditor(t) {
  return `
    <form class="form" data-form="template" style="padding-bottom:12px;border-bottom:1px solid var(--border)">
      <div class="row"><label style="flex:1">Webinar time<input name="slot" value="${esc(t.slot)}" placeholder="7:00 PM" required data-orig="${esc(t.slot)}" /></label></div>
      <label>Message (sent exactly as written)<textarea name="full_message" rows="5" required>${esc(t.full_message)}</textarea></label>
      <div class="row"><button class="btn sm danger" type="button" data-action="delete-template" data-slot="${esc(t.slot)}">Delete</button><span class="spacer"></span><button class="btn sm primary" type="submit">Save</button></div>
    </form>`;
}

function viewAdmin() {
  const c = state.appConfig || {};
  const on = c.service_enabled !== false;
  const signups = c.signups_enabled !== false;
  return `
    <div class="admin-grid">
      <div class="card">
        <div class="card-h">${ico("power", 16)}<h3>Control</h3><span class="spacer"></span><span class="tiny muted">Applies to every user at once</span></div>
        <div class="card-b form">
          <div class="switch-row">
            <span class="power ${on ? "" : "off"}">${ico("power", 20)}</span>
            <span class="grow"><strong>FollowFK is ${on ? "ON" : "OFF"} for all users</strong>
              <span class="tiny muted">${on ? "Turning it off locks the website, phone and PC apps for everyone except you, at the database. Nothing is deleted." : "Only you can use it now. Recordings wait safely on users' phones and PCs."}</span></span>
            <button class="btn ${on ? "danger" : "primary"}" data-action="admin-service" data-on="${on ? "0" : "1"}">${on ? "Turn OFF" : "Turn ON"}</button>
          </div>
          <div class="switch-row">
            <span class="grow"><strong>New signups ${signups ? "open" : "closed"}</strong><span class="tiny muted">${signups ? "Anyone with the link can create a 7-day trial account." : "Nobody can create a new account."}</span></span>
            <button class="btn" data-action="admin-signups" data-on="${signups ? "0" : "1"}">${signups ? "Close signups" : "Open signups"}</button>
          </div>
        </div>
      </div>
      <form class="card" data-form="adminConfig">
        <div class="card-h">${ico("bell", 16)}<h3>Message &amp; app versions</h3></div>
        <div class="card-b form">
          <label>Message shown to all users (website + phone app; empty = none)<textarea name="notice" rows="2" placeholder="e.g. New Android version available — please update.">${esc(c.notice || "")}</textarea></label>
          <div class="grid3">
            <label>Android latest code<input name="android_latest_code" type="number" min="0" value="${esc(c.android_latest_code || 0)}" /></label>
            <label>Latest name<input name="android_latest_name" value="${esc(c.android_latest_name || "")}" placeholder="2.0.0" /></label>
            <label>Minimum code (forces update)<input name="android_min_code" type="number" min="0" value="${esc(c.android_min_code || 0)}" /></label>
          </div>
          <label>APK download link (empty = the one on this website)<input name="android_apk_url" value="${esc(c.android_apk_url || "")}" placeholder="${esc(location.origin + location.pathname.replace(/[^/]*$/, ""))}downloads/FollowFK-CallSync.apk" /></label>
          <label>Delete call audio from the cloud after (days; notes are kept forever)<input name="keep_audio_days" type="number" min="0" max="60" value="${esc(c.keep_audio_days ?? 7)}" /></label>
          <div class="row"><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
        </div>
      </form>
    </div>
    <form class="card" data-form="paddleConfig">
      <div class="card-h">${ico("check", 16)}<h3>Card payments (Paddle)</h3><span class="spacer"></span><span class="badge ${billing.billingOn(c) ? "good" : "average"}">${billing.billingOn(c) ? "ON" : "OFF"}</span></div>
      <div class="card-b form">
        <div class="grid2">
          <label>Client-side token (Paddle → Developer tools → Authentication)<input name="paddle_client_token" value="${esc(c.paddle_client_token || "")}" placeholder="live_… or test_…" /></label>
          <label>Price ID (Paddle → Catalog → your product's price)<input name="paddle_price_id" value="${esc(c.paddle_price_id || "")}" placeholder="pri_…" /></label>
          <label>Price shown to users (USD / month)<input name="price_usd" type="number" min="0" step="0.01" value="${esc(c.price_usd ?? 10)}" /></label>
          <label>Mode<select name="paddle_env"><option value="sandbox" ${c.paddle_env !== "production" ? "selected" : ""}>Test (sandbox)</option><option value="production" ${c.paddle_env === "production" ? "selected" : ""}>Live (real cards)</option></select></label>
        </div>
        <label>Card payment<select name="billing_enabled"><option value="0" ${!c.billing_enabled ? "selected" : ""}>Off</option><option value="1" ${c.billing_enabled ? "selected" : ""}>On (users see "Pay by card")</option></select></label>
        <div class="row"><span class="tiny muted">The webhook secret is set on the server, not here.</span><span class="spacer"></span><button class="btn primary" type="submit">Save</button></div>
        <div class="row" style="border-top:1px solid var(--border);padding-top:12px"><span class="tiny muted" style="flex:1">Test the whole payment with Paddle's test card <b class="num">4242 4242 4242 4242</b>, any future date, CVC <b class="num">100</b>. No real money; only you see this.</span>
          <button class="btn" type="button" data-action="pay-test">${ico("check", 15)}Test checkout</button></div>
      </div>
    </form>
    <div class="card">
      <div class="card-h">${ico("users", 16)}<h3>Users</h3><span class="spacer"></span><span class="tiny muted">You see accounts and usage — never their clients or notes.</span></div>
      <div id="adminUsers"><div class="empty">Loading users…</div></div>
    </div>
    <div class="card">
      <div class="card-h">${ico("smartphone", 16)}<h3>Recorders (all users)</h3><span class="spacer"></span><span class="tiny muted">Phone / PC setup health</span></div>
      <div id="adminDevices"><div class="empty">Loading…</div></div>
    </div>`;
}
async function loadAdmin() {
  const box = $("#adminUsers");
  db.adminListDevices().then((devs) => {
    const el = $("#adminDevices");
    if (!el) return;
    el.innerHTML = devs.length ? `<div class="list">${devs.map((d) => deviceCard(d, false).replace(/<button[^>]*data-action="delete-device"[\s\S]*?<\/button>/, `<span class="tiny muted">${esc(d.email)}</span>`)).join("")}</div>` : `<div class="empty">No recorder has connected yet.</div>`;
  }).catch((e) => { const el = $("#adminDevices"); if (el) el.innerHTML = `<div class="empty">Could not load: ${esc(e.message)}</div>`; });
  try {
    const users = await db.adminListUsers();
    box.innerHTML = `
      <div class="table-wrap"><table>
        <thead><tr><th>User</th><th>Status</th><th>Access until</th><th>Clients</th><th>Calls</th><th class="hide-sm">Recorders</th><th class="hide-sm">Last seen</th><th>Actions</th></tr></thead>
        <tbody>${users.map((u) => {
          const left = daysLeft(u.expires_at);
          const st = u.role === "admin" ? "Admin" : u.status === "blocked" ? "Blocked" : left <= 0 ? "Expired" : u.status === "trial" ? "Trial" : "Active";
          const cls = st === "Blocked" || st === "Expired" ? "hot" : st === "Trial" ? "average" : "good";
          return `<tr>
            <td><strong>${esc(u.full_name || "—")}</strong><div class="tiny muted">${esc(u.email)}${u.business_name ? " · " + esc(u.business_name) : ""}</div></td>
            <td><span class="badge ${cls}">${st}</span></td>
            <td>${u.role === "admin" ? "—" : `${new Date(u.expires_at).toLocaleDateString("en-GB")} <span class="tiny muted">(${left}d)</span>`}</td>
            <td>${u.clients_count}</td><td>${u.calls_count}</td>
            <td class="hide-sm tiny">${u.devices_count ?? 0} device(s)${u.jobs_failed ? ` · <span style="color:var(--red)">${u.jobs_failed} failed</span>` : ""}${u.jobs_waiting ? ` · ${u.jobs_waiting} waiting` : ""}${u.has_gemini_key === false ? ` · <span style="color:var(--amber)">no AI key</span>` : ""}</td>
            <td class="hide-sm tiny">${u.last_seen_at ? esc(prettyDateTime(u.last_seen_at, state.tz)) : "never"}</td>
            <td>${u.role === "admin" ? "" : `<div class="row" style="flex-wrap:nowrap">
              <button class="btn sm" data-action="admin-extend" data-id="${u.id}" data-days="30" data-exp="${esc(u.expires_at)}">+30 days</button>
              <button class="btn sm" data-action="admin-extend" data-id="${u.id}" data-days="365" data-exp="${esc(u.expires_at)}">+1 year</button>
              ${u.status === "blocked"
                ? `<button class="btn sm" data-action="admin-status" data-id="${u.id}" data-status="active">Unblock</button>`
                : `<button class="btn sm danger" data-action="admin-status" data-id="${u.id}" data-status="blocked">Block</button>`}
            </div>`}</td>
          </tr>`;
        }).join("")}</tbody>
      </table></div>`;
  } catch (e) {
    box.innerHTML = `<div class="empty">Could not load users: ${esc(e.message)}</div>`;
  }
}

// =====================================================================
// Client drawer
// =====================================================================
// ---------- open windows and the phone's Back button ----------
// Every window (client drawer, call view, record panel, long-press menu) adds one history entry,
// so the phone's Back button (and the browser's) closes the top window instead of leaving the page.
// The history entries are brought in line with the open windows once per task (closing one window and
// opening the next in the same tap just reuses its entry), and never while our own Back is still on its way.
const layers = []; // open windows, top last
const hist = { entries: 0, busy: false, queued: false, guard: 0 };
function pushLayer(name) {
  if (layers.includes(name)) return;
  layers.push(name);
  queueHistSync();
}
function popLayer(name) {
  const i = layers.lastIndexOf(name);
  if (i < 0) return; // already closed by Back
  layers.splice(i, 1);
  queueHistSync();
}
function queueHistSync() {
  if (hist.queued) return;
  hist.queued = true;
  setTimeout(() => { hist.queued = false; histSync(); }, 0);
}
function histSync() {
  if (hist.busy) return;
  const diff = hist.entries - layers.length;
  if (diff > 0) {
    hist.busy = true;
    hist.entries -= diff;
    clearTimeout(hist.guard);
    hist.guard = setTimeout(() => { hist.busy = false; histSync(); }, 1500); // in case no popstate comes
    history.go(-diff);
  } else {
    while (hist.entries < layers.length) history.pushState({ ffkLayer: ++hist.entries }, "");
  }
}
const LAYER_CLOSERS = {
  sheet: () => closeSheet(),
  select: () => exitSelect(),
  call: () => closeCall(),
  drawer: () => closeDrawer(),
  rec: () => { if (rec.stage === "setup") { rec.stage = "idle"; rec.client = null; renderRec(); } },
};
window.addEventListener("popstate", (e) => {
  if (hist.busy) { hist.busy = false; clearTimeout(hist.guard); histSync(); return; } // our own Back arrived
  // the user pressed Back (or Forward): close windows down to the entry we landed on
  hist.entries = (e.state && e.state.ffkLayer) || 0;
  while (layers.length > hist.entries) {
    const top = layers.pop();
    LAYER_CLOSERS[top]();
  }
  histSync(); // a left-over entry (e.g. after a reload) is stepped over
});

function openDrawer(html) {
  $("#drawer").innerHTML = html;
  $("#drawer").hidden = false;
  $("#drawerBackdrop").hidden = false;
  document.body.style.overflow = "hidden";
  pushLayer("drawer");
}
function closeDrawer() {
  state.drawer = null;
  $("#drawer").hidden = true;
  $("#drawerBackdrop").hidden = true;
  if (!state.callOpen) document.body.style.overflow = "";
  popLayer("drawer");
}

// ---------- long-press menu (right-click on a computer) ----------
function openSheet(html) {
  $("#sheet").innerHTML = html;
  $("#sheet").hidden = false;
  $("#sheetBackdrop").hidden = false;
  pushLayer("sheet");
}
function closeSheet() {
  if ($("#sheet").hidden) return;
  $("#sheet").hidden = true;
  $("#sheetBackdrop").hidden = true;
  $("#sheet").innerHTML = "";
  popLayer("sheet");
}
function rowMenu(row) {
  let client = null, call = null;
  if (row.dataset.action === "open-call") {
    call = state.calls.find((x) => String(x.id) === row.dataset.id);
    if (call) client = state.clients.find((x) => x.phone === call.client_phone) || null;
  } else client = state.clients.find((x) => String(x.id) === row.dataset.id);
  if (!client && !call) return;
  const phone = client ? client.phone : call.client_phone;
  const linked = isLinkedPhone(phone);
  const name = (client && client.client_name) || (call && call.client_name) || displayPhone(phone);
  const item = (icon, label, attrs, cls = "") => `<button type="button" class="sheet-item ${cls}" ${attrs}>${ico(icon, 18)}<span>${label}</span></button>`;
  const id = client && client.id;
  openSheet(`
    <div class="sheet-h">${avatar(name)}<div style="min-width:0"><strong class="clip">${esc(name)}</strong><span class="tiny muted">${esc(displayPhone(phone))}</span></div></div>
    ${client && !call ? item("check", "Select (tick several)", `data-action="select" data-id="${id}"`, "primary") : ""}
    ${call ? item("notes", "Open call notes", `data-action="open-call" data-id="${call.id}"`) : ""}
    ${client ? item("user", "Details / edit", `data-action="open-client" data-id="${id}"`) : ""}
    ${client && !call ? item("notes", "Full call notes", `data-action="full-notes" data-id="${id}"`) : ""}
    ${client ? item("clock", "Call history", `data-action="client-calls" data-id="${id}"`) : ""}
    ${client && linked ? item("chat", "WhatsApp", `data-action="wa" data-id="${id}"`, "wa") : ""}
    ${linked ? item("phone", "Call", `data-action="call-phone" data-phone="${esc(phone)}"`) : ""}
    ${linked ? item("copy", "Copy number", `data-action="copy-text" data-text="${esc(displayPhone(phone))}"`) : ""}
    ${client && client.status === "Pending" ? item("check", "Mark done / next step", `data-action="done" data-id="${id}"`) : ""}
    ${client && client.status === "Pending" ? item("repeat", "Move to tomorrow (+1 day)", `data-action="snooze" data-id="${id}"`) : ""}
    ${client ? item("mic", "Record a call", `data-action="rec-open" data-id="${id}"`) : ""}
    ${call ? item("copy", "Copy call notes", `data-action="copy-call" data-id="${call.id}"`) : ""}
    ${client ? item("x", "Delete client", `data-action="delete-client" data-id="${id}"`, "danger") : ""}
    <button type="button" class="sheet-item cancel" data-action="close-sheet"><span>Cancel</span></button>`);
}

// ---------- select several follow-ups / clients (long press → Select) ----------
function startSelect(id) {
  state.select = new Set(id ? [String(id)] : []);
  pushLayer("select");
  paintSelection();
}
function exitSelect() {
  if (!state.select) return;
  state.select = null;
  popLayer("select");
  paintSelection();
}
function paintSelection() {
  const on = !!state.select;
  document.body.classList.toggle("selecting", on);
  $all('#page [data-action="open-client"]').forEach((r) => r.classList.toggle("sel", on && state.select.has(r.dataset.id)));
  const bar = $("#selBar");
  if (!bar) return;
  if (!on) { bar.hidden = true; bar.innerHTML = ""; return; }
  const n = state.select.size;
  bar.hidden = false;
  bar.innerHTML = `
    <button class="btn icon ghost" type="button" data-action="sel-cancel" title="Cancel" aria-label="Cancel">${ico("x", 18)}</button>
    <span class="sel-count"><strong class="num">${n}</strong> selected</span>
    <span class="spacer"></span>
    <button class="btn sm" type="button" data-action="sel-all">All</button>
    <button class="btn sm" type="button" data-action="sel-snooze" ${n ? "" : "disabled"}>+1 day</button>
    <button class="btn sm primary" type="button" data-action="sel-done" ${n ? "" : "disabled"}>${ico("check", 14)}Mark done</button>`;
}
function toggleSelect(id) {
  if (state.select.has(id)) state.select.delete(id); else state.select.add(id);
  paintSelection();
}
/** Runs one change on every selected pending client, one after another. */
async function bulkUpdate(fieldsFor, doneMsg) {
  const list = state.clients.filter((c) => state.select.has(String(c.id)) && c.status === "Pending");
  if (!list.length) { toast("None of the selected follow-ups is pending", true); return; }
  let ok = 0;
  for (const c of list) {
    try { replaceClient(await db.updateClient(c.id, fieldsFor(c))); ok++; } catch (e) { console.warn("bulk update", c.id, e); }
  }
  exitSelect();
  render();
  toast(ok === list.length ? doneMsg(ok) : `${ok} of ${list.length} updated · check your internet and try the rest again`, ok !== list.length);
}

const LP = { timer: 0, x: 0, y: 0, fired: false, el: null };
const LP_ROWS = '#page [data-action="open-client"], #page [data-action="open-call"]';
function lpCancel() {
  clearTimeout(LP.timer);
  if (LP.el) LP.el.classList.remove("pressing");
  LP.el = null;
}
document.addEventListener("touchstart", (e) => {
  lpCancel();
  LP.fired = false;
  const row = e.target.closest(LP_ROWS);
  if (!row || state.select || e.touches.length > 1 || e.target.closest("button, a, input, select, textarea")) return;
  LP.x = e.touches[0].clientX; LP.y = e.touches[0].clientY; LP.el = row;
  row.classList.add("pressing");
  LP.timer = setTimeout(() => {
    LP.fired = true;
    lpCancel();
    if (navigator.vibrate) try { navigator.vibrate(15); } catch (_) {}
    rowMenu(row);
  }, 450);
}, { passive: true });
document.addEventListener("touchmove", (e) => {
  if (LP.el && Math.hypot(e.touches[0].clientX - LP.x, e.touches[0].clientY - LP.y) > 10) lpCancel();
}, { passive: true });
document.addEventListener("touchend", (e) => {
  lpCancel();
  if (LP.fired) { e.preventDefault(); setTimeout(() => { LP.fired = false; }, 400); }
});
document.addEventListener("touchcancel", lpCancel);
// the tap that ends a long press must not also open the row
document.addEventListener("click", (e) => { if (LP.fired) { LP.fired = false; e.preventDefault(); e.stopPropagation(); } }, true);
document.addEventListener("contextmenu", (e) => {
  const row = e.target.closest(LP_ROWS);
  if (!row) return;
  e.preventDefault();
  lpCancel();
  if ($("#sheet").hidden && !state.select) rowMenu(row);
});

function openClient(id, tab = "overview") {
  const c = id ? state.clients.find((x) => String(x.id) === String(id)) : null;
  if (id && !c) { toast("Client not found", true); return; }
  state.drawer = { type: "client", id: c ? c.id : null, tab, steps: c && Array.isArray(c.chained_next_steps) ? [...c.chained_next_steps] : [] };
  renderClientDrawer();
}
function renderClientDrawer() {
  const d = state.drawer;
  const c = d.id ? state.clients.find((x) => x.id === d.id) : {
    client_name: "", phone: "", visa_country: "", lead_quality: "", status: "Pending", followup_date: "", followup_time: "",
    discussion_notes: "", whatsapp_msg: "", webinar_slot: "", is_office_visit: false,
  };
  const linked = isLinkedPhone(c.phone);
  const slots = state.templates.map((t) => t.slot);
  const head = `
    <div class="drawer-h">
      <div class="row" style="flex-wrap:nowrap">
        ${avatar(c.client_name || "New")}
        <div style="min-width:0;flex:1"><h2 class="clip">${esc(c.client_name || (d.id ? "Unnamed client" : "New client"))}</h2>
          <div class="tiny muted">${d.id ? esc(displayPhone(c.phone)) : "Add a client and schedule a follow-up"} ${qualityBadge(c.lead_quality)}</div></div>
        <button class="btn icon ghost" data-action="close-drawer" title="Close (Esc)" aria-label="Close">${ico("x", 18)}</button>
      </div>
      ${d.id && linked ? `<div class="row quick">
        <button class="btn wa sm" data-action="wa" data-id="${c.id}">WhatsApp</button>
        <a class="btn sm" href="${esc(telLink(c.phone))}">Call</a>
        <button class="btn sm" data-action="copy-text" data-text="${esc(c.phone)}">Copy<span class="hide-sm">&nbsp;number</span></button>
        <button class="btn sm" data-action="rec-open" data-id="${c.id}">${ico("mic", 14)}Record<span class="hide-sm">&nbsp;call</span></button>
      </div>` : ""}
      ${d.id ? `<div class="tabs">
        <button class="tab ${d.tab === "overview" ? "active" : ""}" data-action="client-tab" data-tab="overview">Overview</button>
        <button class="tab ${d.tab === "calls" ? "active" : ""}" data-action="client-tab" data-tab="calls">Call history</button>
      </div>` : ""}
    </div>`;

  if (d.tab === "calls") {
    openDrawer(head + `<div class="drawer-b" id="clientCalls"><div class="empty">Loading calls…</div></div>`);
    loadClientCalls(c.phone);
    return;
  }

  const t24 = time12to24(c.followup_time);
  const body = `
    <form class="drawer-b form" id="clientForm" data-form="client">
      <div class="grid2">
        <label>Client name<input name="client_name" value="${esc(c.client_name)}" required /></label>
        <label>WhatsApp number<input name="phone" value="${esc(linked ? c.phone : "")}" placeholder="03xx xxxxxxx" ${linked || !d.id ? "" : 'placeholder="Not linked — add number"'} /></label>
      </div>
      ${canSwitch() ? `<div class="tiny" id="numberHint"></div>` : ""}
      ${d.id ? openPairs().filter((p) => p.keep.id === d.id || p.drop.id === d.id).map((p) => { const o = p.keep.id === d.id ? p.drop : p.keep; return `<div class="row tiny"><span style="flex:1">Looks like the same client: <strong>${esc(o.client_name)}</strong> (${esc(displayPhone(o.phone))})</span>${joinButtons(p)}</div>`; }).join("") : ""}
      <div class="grid2">
        <label>Country / visa<input name="visa_country" value="${esc(c.visa_country)}" list="countryList" /></label>
        <label>Lead quality<select name="lead_quality"><option value="">—</option>${QUALITIES.map((q) => `<option ${c.lead_quality === q ? "selected" : ""}>${q}</option>`).join("")}</select></label>
      </div>
      <datalist id="countryList">${[...new Set(state.clients.map((x) => x.visa_country).filter(Boolean))].map((x) => `<option value="${esc(x)}">`).join("")}</datalist>

      <div class="card" style="box-shadow:none">
        <div class="card-h"><h3>Next follow-up</h3><span class="spacer"></span>${statusBadge(c.status)}</div>
        <div class="card-b form">
          <div class="grid3">
            <label>Date<input type="date" name="followup_date" value="${esc(c.followup_date)}" /></label>
            <label>Time<input type="time" name="followup_time" value="${esc(t24)}" /></label>
            <label>Status<select name="status"><option ${c.status === "Pending" ? "selected" : ""}>Pending</option><option ${c.status === "Done" ? "selected" : ""}>Done</option></select></label>
          </div>
          <div class="row">
            <button class="btn sm" type="button" data-action="quick-date" data-days="0">Today</button>
            <button class="btn sm" type="button" data-action="quick-date" data-days="1">Tomorrow</button>
            <button class="btn sm" type="button" data-action="quick-date" data-days="3">+3 days</button>
            <button class="btn sm" type="button" data-action="quick-date" data-days="7">+1 week</button>
          </div>
          <div class="grid2">
            <label>Webinar slot<select name="webinar_slot"><option value="">None</option>${slots.map((s) => `<option ${c.webinar_slot === s ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label>
            <label class="row" style="color:var(--text);align-self:end"><input type="checkbox" name="is_office_visit" style="width:auto" ${c.is_office_visit ? "checked" : ""} /> Office visit</label>
          </div>
        </div>
      </div>

      <div class="card" style="box-shadow:none">
        <div class="card-h"><h3>Auto follow-up steps</h3><span class="spacer"></span>
          ${d.steps.length ? `<button class="btn sm danger" type="button" data-action="stop-drip">Stop all</button>` : `<button class="btn sm" type="button" data-action="start-drip">Start auto follow-ups</button>`}</div>
        <div class="card-b">${d.steps.length ? `<div class="steps">${d.steps.slice(0, 12).map((s, i) => `
          <div class="step"><span class="badge">${esc(prettyDate(s.date || s.followup_date, state.tz))} · ${esc(s.time || s.followup_time || "")}</span>
            <span class="tiny" style="flex:1">${s.source === "client" ? `<span class="badge webinar" title="Agreed on the call">Client asked</span> ` : ""}<strong style="font-weight:600">${esc(s.action || "")}</strong>${s.action && s.note ? "<br>" : ""}<span class="muted">${esc(s.note || "")}</span>${s.repeat_weekly ? " · weekly" : ""}</span>
            <button class="btn sm ghost" type="button" data-action="remove-step" data-i="${i}" title="Remove step" aria-label="Remove step">${ico("x", 14)}</button></div>`).join("")}</div>`
          : `<p class="tiny muted" style="margin:0">No automatic steps. “Start” adds daily → every few days → weekly follow-ups after the date above.</p>`}</div>
      </div>

      <label>Notes / discussion<textarea name="discussion_notes" rows="6">${esc(c.discussion_notes)}</textarea></label>
      <label>WhatsApp message to send <span class="tiny muted">(optional, pre-filled when you tap WhatsApp)</span><textarea name="whatsapp_msg" rows="3">${esc(c.whatsapp_msg)}</textarea></label>
      ${d.id ? `<p class="tiny muted" style="margin:0">Created ${esc(prettyDateTime(c.created_at, state.tz))} · updated ${esc(prettyDateTime(c.updated_at, state.tz))}</p>` : ""}
    </form>
    <div class="drawer-f">
      ${d.id ? `<button class="btn danger" type="button" data-action="delete-client" data-id="${c.id}">Delete</button>` : ""}
      <span class="spacer"></span>
      <button class="btn" type="button" data-action="close-drawer">Cancel</button>
      <button class="btn primary" type="submit" form="clientForm">${d.id ? "Save changes" : "Add client"}</button>
    </div>`;
  openDrawer(head + body);
  if (canSwitch() && !linked) paintNumberHint(false);
}

async function loadClientCalls(phone) {
  const box = $("#clientCalls");
  try {
    const calls = phone ? await db.callsForPhone(phone) : [];
    if (!box.isConnected) return;
    box.innerHTML = calls.length ? `<div class="timeline">${calls.map(callCard).join("")}</div>` : `<div class="empty">No recorded calls with this client yet.</div>`;
  } catch (e) {
    box.innerHTML = `<div class="empty">Could not load calls: ${esc(e.message)}</div>`;
  }
}
/** Compact call card in the client drawer; click opens the full 3-column view. */
function callCard(c) {
  const snip = String(c.crm_notes || "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 4).join(" · ");
  return `
    <div class="tl-item clickable" data-action="open-call" data-id="${c.id}">
      <div class="tl-head"><strong>${esc(prettyDateTime(c.call_date, state.tz))}</strong><span class="badge">${esc(duration(c.duration_sec))}</span>${meetingBadge(c)}${qualityBadge(c.lead_quality)}
        <span class="spacer"></span><span class="tl-open">Open notes ${ico("arrow", 13)}</span></div>
      <div class="tl-snip">${esc(snip) || "No notes."}</div>
    </div>`;
}
function conversationHtml(text) {
  const out = [];
  for (const raw of String(text).split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(Me|Client|Caller|Consultant)\s*:\s*(.*)$/i);
    if (m) out.push({ who: /^(me|consultant)$/i.test(m[1]) ? "me" : "client", text: m[2] });
    else if (out.length) out[out.length - 1].text += "\n" + line;
    else out.push({ who: "client", text: line });
  }
  return `<div class="conv-list">${out.map((b) => `
    <div class="msg ${b.who}"><span class="who">${b.who === "me" ? "You" : "Client"}</span><div class="txt">${esc(b.text)}</div></div>`).join("")}</div>`;
}

/** Full-screen call view: CRM notes | AI assessment | full conversation. */
function openCall(id) {
  const c = state.calls.find((x) => String(x.id) === String(id));
  if (!c) { toast("Call not found", true); return; }
  const client = state.clients.find((x) => x.phone === c.client_phone);
  const name = (client && client.client_name) || c.client_name || "Unknown caller";
  const turns = (String(c.conversation || "").match(/^(Me|Client|Caller)\s*:/gim) || []).length;
  const box = $("#callView");
  box.innerHTML = `
    <div class="cv-head">
      ${avatar(name)}
      <div style="flex:1;min-width:0">
        <h2 class="clip">${esc(name)}</h2>
        <div class="cv-meta">
          ${meetingBadge(c)}
          <span class="num">${esc(prettyDateTime(c.call_date, state.tz))}</span>
          <span>${esc(duration(c.duration_sec))}</span>
          <span class="num">${esc(displayPhone(c.client_phone))}</span>
          ${c.visa_country ? `<span>${esc(c.visa_country)}</span>` : ""}
          ${qualityBadge(c.lead_quality)}
        </div>
      </div>
      <div class="row">
        ${client ? `<button class="btn sm" data-action="open-client" data-id="${client.id}">Open client</button>` : ""}
        ${client && isLinkedPhone(client.phone) ? `<button class="btn sm wa" data-action="wa" data-id="${client.id}">WhatsApp</button>` : ""}
        ${!c.crm_notes && /^storage:/.test(c.recording_id || "") ? `<button class="btn sm primary" data-action="ai-notes" data-id="${c.id}">${ico("key", 14)}Create AI notes</button>` : ""}
        <button class="btn sm" data-action="copy-call" data-id="${c.id}">${ico("copy", 14)}Copy all</button>
        <button class="btn icon ghost" data-action="close-call" title="Close (Esc)" aria-label="Close">${ico("x", 18)}</button>
      </div>
    </div>
    <div class="cv-tabs seg">
      <button class="seg-btn active" data-action="cv-tab" data-col="notes">CRM notes</button>
      <button class="seg-btn" data-action="cv-tab" data-col="ai">AI assessment</button>
      <button class="seg-btn" data-action="cv-tab" data-col="conv">Conversation</button>
    </div>
    <div class="cv-grid">
      <section class="cv-col notes active"><div class="cv-col-h"><span class="dot"></span><h3>CRM notes</h3><button class="btn sm ghost copy-part" data-action="copy-part" data-id="${c.id}" data-part="crm_notes" title="Copy">${ico("copy", 13)}Copy</button></div>
        <div class="cv-col-b rich">${c.crm_notes ? richText(c.crm_notes, { titleFirstLine: true }) : `<div class="empty">No CRM notes for this call.</div>`}</div></section>
      <section class="cv-col ai"><div class="cv-col-h"><span class="dot"></span><h3>AI assessment &amp; suggestions</h3><button class="btn sm ghost copy-part" data-action="copy-part" data-id="${c.id}" data-part="ai_assessment" title="Copy">${ico("copy", 13)}Copy</button></div>
        <div class="cv-col-b rich">${c.ai_assessment ? richText(c.ai_assessment) : `<div class="empty">No AI assessment for this call.</div>`}</div></section>
      <section class="cv-col conv"><div class="cv-col-h"><span class="dot"></span><h3>Full conversation</h3><span class="spacer"></span><span class="tiny muted">${turns} messages</span><button class="btn sm ghost copy-part" style="margin-left:8px" data-action="copy-part" style="margin-left:8px" data-id="${c.id}" data-part="conversation" title="Copy">${ico("copy", 13)}Copy</button></div>
        <div class="cv-col-b">${c.conversation ? conversationHtml(c.conversation) : `<div class="empty">No transcript saved.</div>`}</div></section>
    </div>`;
  box.hidden = false;
  document.body.style.overflow = "hidden";
  state.callOpen = c.id;
  pushLayer("call");
}
function closeCall() {
  const box = $("#callView");
  box.hidden = true;
  box.innerHTML = "";
  state.callOpen = null;
  if (!state.drawer) document.body.style.overflow = "";
  popLayer("call");
}

// =====================================================================
// Form handlers
// =====================================================================
const FORM_HANDLERS = {
  async client(fd) {
    const d = state.drawer;
    const existing = d.id ? state.clients.find((x) => x.id === d.id) : null;
    const phone = normalizePhone(fd.phone);
    if (fd.phone && phone.length < 10) throw new Error("Please enter a valid WhatsApp number.");
    const fields = {
      client_name: fd.client_name.trim(),
      visa_country: (fd.visa_country || "").trim(),
      lead_quality: fd.lead_quality || "",
      discussion_notes: fd.discussion_notes || "",
      whatsapp_msg: fd.whatsapp_msg || "",
      webinar_slot: fd.webinar_slot || "",
      is_office_visit: !!fd.is_office_visit,
      chained_next_steps: d.steps,
      status: fd.status || "Pending",
    };
    if (phone) fields.phone = phone;
    else if (!existing) throw new Error("Please enter the client's WhatsApp number.");

    const t12 = time24to12(fd.followup_time);
    const changedTime = !existing || existing.followup_date !== fd.followup_date || existing.followup_time !== t12;
    if (fd.followup_date && !t12) throw new Error("Please choose a follow-up time.");
    if (changedTime) Object.assign(fields, db.followupFields(fd.followup_date, t12, state.tz), { status: fd.status || "Pending" });

    // the number belongs to a client that is already saved: both become one (admin account)
    const same = canSwitch() && phone ? state.clients.find((x) => x.phone === phone && (!existing || x.id !== existing.id)) : null;
    if (same) {
      let undo = 0;
      if (existing) {
        const { phone: _number, ...rest } = fields;
        await db.updateClient(existing.id, rest);
        undo = await db.mergeClients(existing.id, same.id);
        const row = await db.getClient(existing.id);
        if (row.phone !== phone) await db.updateClient(existing.id, { phone });
      } else {
        const add = {};
        const text = fields.discussion_notes.trim();
        if (text) add.discussion_notes = [same.discussion_notes, text].map((s) => String(s || "").trim()).filter(Boolean).join("\n");
        if (fd.followup_date) Object.assign(add, db.followupFields(fd.followup_date, t12, state.tz), { status: fields.status });
        for (const k of ["visa_country", "lead_quality", "whatsapp_msg", "webinar_slot"]) if (fields[k] && (!same[k] || (k === "whatsapp_msg" && fd.followup_date))) add[k] = fields[k];
        if (d.steps.length) add.chained_next_steps = d.steps;
        if (Object.keys(add).length) await db.updateClient(same.id, add);
      }
      await loadAll(true);
      closeDrawer();
      render();
      toast(existing ? `Joined with “${same.client_name}”: one client now` : `Already saved as “${same.client_name}”: your notes were added there`);
      if (undo) offerUndoJoin(undo);
      return;
    }

    try {
      const row = existing ? await db.updateClient(existing.id, fields) : await db.createClient(fields);
      replaceClient(row);
      toast(existing ? "Client saved" : "Client added");
      closeDrawer();
      render();
    } catch (e) {
      if (/duplicate key|clients_phone_key|owner_phone/i.test(e.message)) {
        const dup = state.clients.find((x) => x.phone === phone);
        throw new Error(`This number is already saved${dup ? ` as “${dup.client_name}”` : ""}.`);
      }
      if (/foreign key|call_logs_client_phone/i.test(e.message)) {
        throw new Error("This client has recorded calls, so the number can't be changed yet. Add a new client instead.");
      }
      throw e;
    }
  },
  async profile(fd) {
    state.profile = await db.updateProfile(state.user.id, { full_name: fd.full_name.trim(), business_name: (fd.business_name || "").trim(), phone: (fd.phone || "").trim() });
    showApp();
    toast("Profile saved");
  },
  async workspace(fd) {
    state.settings = await db.updateSettings(state.user.id, {
      consultant_name: (fd.consultant_name || "").trim(),
      company_name: (fd.company_name || "").trim(),
      timezone: fd.timezone || DEFAULT_TZ,
    });
    state.tz = state.settings.timezone || DEFAULT_TZ;
    toast("Settings saved");
  },
  async gemini(fd) {
    const key = (fd.gemini_api_key || "").trim();
    // Google issues keys in more than one format (AIza…, AQ.…), so ask Google instead of checking the prefix.
    if (key && (/\s/.test(key) || key.length < 20)) throw new Error("This doesn't look like a Gemini key: copy the whole key from Google AI Studio.");
    if (key) {
      let res = null;
      try { res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": key } }); } catch { /* offline: save anyway */ }
      if (res && (res.status === 400 || res.status === 401 || res.status === 403)) {
        const j = await res.json().catch(() => ({}));
        const why = j?.error?.message || "";
        throw new Error(/expired/i.test(why) ? "Google says this key has expired. Create a new key in Google AI Studio." : "Google did not accept this key. Copy it again from Google AI Studio (aistudio.google.com/apikey).");
      }
    }
    state.settings = await db.updateSettings(state.user.id, {
      gemini_api_key: key,
      groq_api_key: (fd.groq_api_key || "").trim(),
      gemini_model: GEMINI_MODELS.some(([id]) => id === fd.gemini_model) ? fd.gemini_model : GEMINI_MODELS[0][0],
    });
    const n = key ? await db.retryKeyJobs() : 0;
    toast(key ? (n ? `Gemini key saved · ${n} waiting recording(s) are being processed now` : "Gemini key saved") : "Gemini key removed");
    if (n) state.jobs = await db.listJobs(state.user.id);
    render();
  },
  async paddleConfig(fd) {
    state.appConfig = await db.adminSetConfig({
      paddle_client_token: (fd.paddle_client_token || "").trim(), paddle_price_id: (fd.paddle_price_id || "").trim(),
      price_usd: Math.max(0, parseFloat(fd.price_usd) || 0), paddle_env: fd.paddle_env === "production" ? "production" : "sandbox",
      billing_enabled: fd.billing_enabled === "1",
    });
    toast(billing.billingOn(state.appConfig) ? "Card payment is ON" : "Saved (card payment is off until token + price ID are filled and it is switched on)");
    render();
  },
  async adminConfig(fd) {
    const int = (v) => Math.max(0, parseInt(v, 10) || 0);
    state.appConfig = await db.adminSetConfig({
      notice: (fd.notice || "").trim(),
      android_latest_code: int(fd.android_latest_code),
      android_latest_name: (fd.android_latest_name || "").trim(),
      android_min_code: int(fd.android_min_code),
      android_apk_url: (fd.android_apk_url || "").trim(),
      keep_audio_days: Math.min(60, int(fd.keep_audio_days)),
    });
    toast("Saved");
    render();
  },
  async drip(fd) {
    const clamp = (v, lo, hi, def) => Math.max(lo, Math.min(hi, Number.isFinite(+v) && v !== "" ? +v : def));
    state.settings = await db.updateSettings(state.user.id, {
      drip_strategy: {
        daily_days: clamp(fd.daily_days, 0, 14, 3),
        interval_days: clamp(fd.interval_days, 1, 14, 3),
        interval_repeats: clamp(fd.interval_repeats, 0, 10, 3),
        weekly_enabled: !!fd.weekly_enabled,
      },
    });
    toast("Auto follow-up plan saved");
  },
  async password(fd, form) {
    const { error } = await sb.auth.updateUser({ password: fd.password });
    if (error) throw new Error(error.message);
    form.reset();
    toast("Password updated");
  },
  async template(fd, form) {
    const slot = fd.slot.trim();
    const orig = form.querySelector("[name=slot]").dataset.orig || "";
    await db.saveTemplate(slot, fd.full_message);
    if (orig && orig !== slot) await db.deleteTemplate(orig);
    state.templates = await db.listTemplates();
    toast("Webinar message saved");
    render();
  },
};

// =====================================================================
// Click actions
// =====================================================================
const ACTIONS = {
  "auth-tab": (el) => setAuthTab(el.dataset.tab),
  async forgot() {
    const email = $("#loginForm [name=email]").value.trim();
    if (!email) { authMsg("Type your email above first, then tap “Forgot password?”.", true); return; }
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    authMsg(error ? friendlyAuthError(error.message) : "Password reset link sent. Check your email.", !!error);
  },
  "set-back"() { if (state.setFromList) history.back(); else location.hash = "#/settings"; },
  async logout() { closeDrawer(); await sb.auth.signOut({ scope: "local" }); /* only this browser: the PC / phone recorders stay logged in */ },
  async refresh() { await loadAll(); render(); toast("Updated"); },
  theme() { setMode(document.documentElement.dataset.theme === "dark" ? "light" : "dark"); if (state.route === "settings") render(); },
  accent: (el) => { applyAccent(el.dataset.accent); $all(".theme-card").forEach((s) => s.classList.toggle("active", s === el)); },
  "set-mode": (el) => { setMode(el.dataset.mode); render(); },
  "set-style": (el) => { applyStyle(el.dataset.style); render(); },
  "new-client": () => openClient(null),
  "open-client": (el) => { if (state.callOpen) closeCall(); openClient(el.dataset.id); },
  "close-call": () => closeCall(),
  "rec-open": (el) => {
    if (rec.stage === "recording" || rec.stage === "working") return;
    rec.client = el.dataset.id ? state.clients.find((x) => String(x.id) === el.dataset.id) || null : null;
    rec.stage = "setup";
    renderRec();
  },
  "copy-ps": async () => { const v = $("#psLine").value; try { await navigator.clipboard.writeText(v); toast("Copied: now paste it in PowerShell"); } catch (_) { $("#psLine").select(); } },
  "rec-close": () => { rec.stage = "idle"; rec.client = null; renderRec(); },
  "rec-mode": (el) => { rec.mode = el.dataset.mode; renderRec(); },
  async "rec-start"() {
    const who = resolveTypedClient(($("#recClient") || {}).value);
    rec.client = who.client;
    rec.typed = who.typed;
    if (rec.mode === "file") {
      const f = ($("#recFile") || {}).files && $("#recFile").files[0];
      if (!f) throw new Error("Choose a recording file first.");
      const a = await recorder.readAudioFile(f);
      return processAudio({ blob: a.blob, seconds: a.seconds, mime: a.mime, mode: "file", when: a.when, ext: (f.name.split(".").pop() || "").toLowerCase() });
    }
    let ctl;
    try {
      ctl = await recorder.startRecording(rec.mode);
    } catch (e) {
      const n = e && e.name;
      if (n === "NotAllowedError" || n === "SecurityError")
        throw new Error("Microphone permission is off. Allow the microphone for FollowFK (phone Settings → Apps → FollowFK → Permissions), then try again.");
      if (n === "NotReadableError" || n === "AbortError" || /could not start/i.test(String(e && e.message)))
        throw new Error(/FollowFKApp\/2\.(0|1\.[01])\b/.test(navigator.userAgent)
          ? "This app version can't use the microphone here. Update the FollowFK app (Apps & recorders page), then try again."
          : "The microphone is busy: another app (or a phone call) is using it. Close it and try again. During a normal SIM call the phone's own call recorder records the call instead.");
      if (n === "NotFoundError") throw new Error("No microphone found on this device.");
      throw e;
    }
    rec.ctl = ctl;
    ctl.onEnded = () => { if (rec.ctl === ctl) finishRecording(); };
    rec.stage = "recording";
    renderRec();
    recTick();
  },
  "rec-stop": () => finishRecording(),
  "rec-cancel": () => {
    if (rec.ctl) rec.ctl.cancel();
    rec.ctl = null; cancelAnimationFrame(rec.timer);
    rec.stage = "idle"; renderRec();
    toast("Recording discarded");
  },
  "ai-notes": (el) => retryNotes(el.dataset.id),
  "full-notes": (el) => {
    const c = state.clients.find((x) => String(x.id) === el.dataset.id);
    if (!c) return;
    const calls = state.calls.filter((x) => x.client_phone === c.phone)
      .sort((a, b) => new Date(b.call_date) - new Date(a.call_date));
    if (calls.length) openCall(calls[0].id);
    else { openClient(c.id); toast("No recorded call yet - showing the client notes"); }
  },
  "cv-tab": (el) => {
    $all("#callView .cv-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b === el));
    $all("#callView .cv-col").forEach((col) => col.classList.toggle("active", col.classList.contains(el.dataset.col)));
  },
  "copy-call": (el) => {
    const c = state.calls.find((x) => String(x.id) === el.dataset.id);
    copyText([c.crm_notes, c.ai_assessment].filter(Boolean).join("\n\n"));
  },
  "copy-part": (el) => {
    const c = state.calls.find((x) => String(x.id) === el.dataset.id);
    const v = c && c[el.dataset.part];
    if (v) copyText(String(v)); else toast("Nothing to copy");
  },
  "open-call": (el) => openCall(el.dataset.id),
  "close-drawer": () => closeDrawer(),
  "close-sheet": () => closeSheet(),
  select: (el) => startSelect(el.dataset.id),
  "sel-cancel": () => exitSelect(),
  "sel-all": () => {
    const ids = [...new Set($all('#page [data-action="open-client"]').map((r) => r.dataset.id))];
    const all = ids.length && ids.every((id) => state.select.has(id));
    state.select = new Set(all ? [] : ids);
    paintSelection();
  },
  "sel-done": () => bulkUpdate((c) => db.nextStepFields(c, state.tz), (n) => `${n} follow-up${n === 1 ? "" : "s"} marked done`),
  "sel-snooze": () => bulkUpdate((c) => {
    const base = c.followup_date && c.followup_date >= todayIn(state.tz) ? c.followup_date : todayIn(state.tz);
    return db.followupFields(addDays(base, 1), c.followup_time || "11:00 AM", state.tz);
  }, (n) => `${n} follow-up${n === 1 ? "" : "s"} moved to the next day`),
  // switching tab clears the ticks, so "Mark done" never hits rows hidden in another tab
  "fu-tab": (el) => { state.fuTab = el.dataset.tab; if (state.select) state.select = new Set(); history.replaceState(history.state, "", `#/followups/${el.dataset.tab}`); render(); },
  "client-calls": (el) => { if (state.callOpen) closeCall(); openClient(el.dataset.id, "calls"); },
  "call-phone": (el) => { location.href = telLink(el.dataset.phone); },
  "client-tab": (el) => { state.drawer.tab = el.dataset.tab; renderClientDrawer(); },
  wa(el) {
    const c = state.clients.find((x) => String(x.id) === el.dataset.id);
    if (!c) return;
    const text = c.whatsapp_msg || (c.webinar_slot ? templateFor(c.webinar_slot) : "");
    location.href = waLink(c.phone, text);
  },
  async done(el) {
    const c = state.clients.find((x) => String(x.id) === el.dataset.id);
    const fields = db.nextStepFields(c, state.tz);
    replaceClient(await db.updateClient(c.id, fields));
    toast(fields.status === "Done" ? "Marked done" : `Next follow-up: ${prettyDate(fields.followup_date, state.tz)} ${fields.followup_time}`);
    render();
  },
  async snooze(el) {
    const c = state.clients.find((x) => String(x.id) === el.dataset.id);
    const base = c.followup_date && c.followup_date >= todayIn(state.tz) ? c.followup_date : todayIn(state.tz);
    const fields = db.followupFields(addDays(base, 1), c.followup_time || "11:00 AM", state.tz);
    replaceClient(await db.updateClient(c.id, fields));
    toast(`Moved to ${prettyDate(fields.followup_date, state.tz)} ${fields.followup_time}`);
    render();
  },
  "quick-date": (el) => {
    const f = $("#clientForm");
    f.followup_date.value = addDays(todayIn(state.tz), +el.dataset.days);
    if (!f.followup_time.value) f.followup_time.value = "11:00";
    f.status.value = "Pending";
  },
  "start-drip": () => {
    const f = $("#clientForm");
    if (!f.followup_date.value) { f.followup_date.value = addDays(todayIn(state.tz), 1); }
    if (!f.followup_time.value) f.followup_time.value = "11:00";
    f.status.value = "Pending";
    state.drawer.steps = buildDrip(f.followup_date.value, time24to12(f.followup_time.value), state.settings && state.settings.drip_strategy);
    keepFormAndRerender();
    toast("Auto follow-ups added — press Save to apply");
  },
  "stop-drip": () => { state.drawer.steps = []; keepFormAndRerender(); },
  "remove-step": (el) => { state.drawer.steps.splice(+el.dataset.i, 1); keepFormAndRerender(); },
  "use-number": (el) => {
    const f = $("#clientForm");
    f.phone.value = el.dataset.phone;
    f.dataset.autoPhone = "";
    paintNumberHint(false);
  },
  async "join-clients"(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Tap again to join"; return; }
    el.disabled = true;
    let m;
    try { m = await joinClients(el.dataset.keep, el.dataset.drop); } catch (e) { el.disabled = false; throw e; }
    if (state.drawer) closeDrawer();
    render();
    toast("Joined: one client now, with all notes and calls");
    offerUndoJoin(m);
  },
  async "undo-join"(el) {
    el.disabled = true;
    try { await db.undoMerge(+el.dataset.id); } catch (e) { el.disabled = false; throw e; }
    $("#undoJoin")?.remove();
    await loadAll(true);
    render();
    toast("Both clients are back as before");
  },
  "not-double": (el) => {
    writePref("ffk_not_double", JSON.stringify([...notDouble(), el.dataset.pair].slice(-300)));
    if (state.drawer) el.closest(".row").remove();
    render();
  },
  async "delete-client"(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Tap again to delete"; return; }
    await db.deleteClient(+el.dataset.id);
    state.clients = state.clients.filter((c) => String(c.id) !== el.dataset.id);
    closeSheet();
    closeDrawer();
    render();
    toast("Client deleted");
  },
  filter(el) { state.clientFilter[el.dataset.group] = el.dataset.val; render(); },
  copy(el) { copyText($(el.dataset.target).value); },
  "copy-text": (el) => copyText(el.dataset.text),
  "toggle-key": (el) => {
    const i = $("#geminiKey");
    i.type = i.type === "password" ? "text" : "password";
    el.textContent = i.type === "password" ? "Show" : "Hide";
  },
  async "test-gemini"() {
    const key = $("#geminiKey").value.trim();
    const model = $("#geminiModel").value;
    const st = $("#geminiStatus");
    if (!key) throw new Error("Paste your Gemini key first.");
    st.textContent = "Testing…";
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts: [{ text: "Reply with the single word OK." }] }] }),
    });
    const body = await r.json().catch(() => ({}));
    if (r.ok) {
      st.textContent = `Key works with ${model}. Press Save to keep it.`;
      st.style.color = "var(--green)";
    } else {
      const msg = (body.error && body.error.message) || `HTTP ${r.status}`;
      st.textContent = r.status === 429
        ? "The key is valid, but its free limit for today is used up. It will work again after the limit resets."
        : `Key not accepted: ${msg}`;
      st.style.color = r.status === 429 ? "var(--amber)" : "var(--red)";
    }
  },
  async "install-app"() {
    if (!installPrompt) return toast("Use your browser menu → “Add to Home screen”.");
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    render();
  },
  async "enable-push"() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error(/iPhone|iPad/i.test(navigator.userAgent)
        ? "On iPhone, first add FollowFK to your Home Screen, then open it from there and try again."
        : "This browser does not support notifications. Please use Chrome.");
    }
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("Notifications are blocked. Allow them in your browser/site settings.");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(VAPID_PUBLIC_KEY) });
    await db.savePushSubscription(sub.toJSON(), navigator.userAgent);
    toast("Notifications are on for this device");
    const st = $("#pushStatus");
    if (st) st.textContent = pushStatusText();
  },
  async "test-local-push"() {
    if (Notification.permission !== "granted") throw new Error("Turn on notifications first.");
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification("FollowFK CRM", { body: "Notifications are working on this device.", icon: "icon.svg", badge: "icon.svg" });
  },
  "add-template": () => {
    const box = $("#templateList");
    if (!state.templates.length) box.innerHTML = "";
    box.insertAdjacentHTML("afterbegin", templateEditor({ slot: "", full_message: "" }));
    box.querySelector("[name=slot]").focus();
  },
  async "delete-template"(el) {
    if (el.dataset.confirm !== "1") { el.dataset.confirm = "1"; el.textContent = "Tap again"; return; }
    await db.deleteTemplate(el.dataset.slot);
    state.templates = await db.listTemplates();
    render();
    toast("Deleted");
  },
  async "admin-extend"(el) {
    const cur = new Date(el.dataset.exp);
    const base = cur > new Date() ? cur : new Date();
    const exp = new Date(base.getTime() + +el.dataset.days * 86400000);
    await db.adminUpdateUser(el.dataset.id, "active", exp.toISOString());
    toast("Access extended");
    loadAdmin();
  },
  async "admin-service"(el) {
    const turnOn = el.dataset.on === "1";
    if (!turnOn && !confirm("Turn FollowFK OFF for every user?\n\nWebsite, phone and PC apps stop working for everyone except you until you turn it back on. No data is deleted.")) return;
    state.appConfig = await db.adminSetConfig({ service_enabled: turnOn });
    toast(turnOn ? "FollowFK is ON for all users" : "FollowFK is OFF for all users");
    render();
  },
  async "admin-signups"(el) {
    state.appConfig = await db.adminSetConfig({ signups_enabled: el.dataset.on === "1" });
    toast(el.dataset.on === "1" ? "Signups are open" : "Signups are closed");
    render();
  },
  async "retry-job"(el) {
    await db.retryJob(+el.dataset.id);
    state.jobs = await db.listJobs(state.user.id);
    toast("Queued again — notes in a minute or two");
    render();
  },
  async "rec-switch"(el) {
    const on = el.dataset.on === "1", d = state.devices.find((x) => x.device_id === el.dataset.id);
    el.disabled = true;
    try { await db.setRecording(state.user.id, el.dataset.id, on); }
    catch (e) { el.disabled = false; throw e; }
    if (d) d.recording_on = on;
    toast(on ? "Recording will turn on in a moment" : "Recording will turn off in a moment");
    render();
  },
  async "delete-device"(el) {
    await db.deleteDevice(state.user.id, el.dataset.id);
    state.devices = state.devices.filter((d) => d.device_id !== el.dataset.id);
    render();
  },
  async "pay-card"(el) {
    el.disabled = true;
    try {
      const before = state.profile.expires_at;
      await billing.openCheckout({
        cfg: state.appConfig, user: state.user, profile: state.profile,
        onPaid: async () => {
          toast("Payment received · switching your access on…");
          const p = await billing.waitForAccess(state.user.id, before);
          if (p) { toast("Thank you! Your plan is active."); setTimeout(() => location.reload(), 1500); }
          else toast("Payment received. Your access will switch on within a few minutes — refresh the page.");
        },
      });
    } finally { el.disabled = false; }
  },
  async "copy-text"(el) {
    try { await navigator.clipboard.writeText(el.dataset.text); toast("Copied"); } catch (_) { toast(el.dataset.text); }
  },
  async "pay-test"() {
    if (state.profile.role !== "admin") return;
    const since = new Date().toISOString();
    await billing.openCheckout({
      cfg: billing.testConfig(PADDLE_TEST), user: state.user, profile: state.profile,
      onPaid: async () => {
        toast("Test payment done · waiting for the server…");
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 4000));
          const rows = await db.adminListPayments().catch(() => []);
          if (rows.some((p) => String(p.provider_txn_id || "").startsWith("test:") && p.created_at >= since)) {
            toast("Test passed: the server received and saved the payment."); loadAdmin(); return;
          }
        }
        toast("Paddle took the test payment, but the server has not saved it yet. Check the webhook.", true);
      },
    });
  },
  async "admin-status"(el) {
    await db.adminUpdateUser(el.dataset.id, el.dataset.status, null);
    toast(el.dataset.status === "blocked" ? "User blocked" : "User unblocked");
    loadAdmin();
  },
};

/** For 20 seconds after a join: one button to take it back. */
function offerUndoJoin(id) {
  $("#undoJoin")?.remove();
  document.body.insertAdjacentHTML("beforeend", `<div id="undoJoin" class="card" style="position:fixed;left:16px;bottom:84px;z-index:90;padding:10px"><button class="btn sm" data-action="undo-join" data-id="${+id}">Undo the join</button></div>`);
  const box = $("#undoJoin");
  setTimeout(() => box.remove(), 20000);
}

/** Re-render the drawer but keep what the user already typed. */
function keepFormAndRerender() {
  const f = $("#clientForm");
  const typed = Object.fromEntries(new FormData(f).entries());
  typed.is_office_visit = !!typed.is_office_visit;
  const id = state.drawer.id;
  const c = id ? state.clients.find((x) => x.id === id) : null;
  const tmp = { ...(c || {}), ...typed, followup_time: time24to12(typed.followup_time) };
  if (c) {
    const i = state.clients.indexOf(c);
    state.clients[i] = tmp;
    renderClientDrawer();
    state.clients[i] = c;
  } else {
    state.drawer.draft = tmp;
    renderClientDrawer();
    const nf = $("#clientForm");
    for (const [k, v] of Object.entries(typed)) {
      if (nf[k] && nf[k].type !== "checkbox") nf[k].value = v;
      else if (nf[k]) nf[k].checked = !!v;
    }
  }
}

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-action]");
  if (!el) return;
  // while selecting, a tap on a follow-up / client ticks it instead of opening it
  if (state.select && el.dataset.action === "open-client" && el.closest("#page")) {
    ev.preventDefault(); ev.stopPropagation();
    toggleSelect(el.dataset.id);
    return;
  }
  const fn = ACTIONS[el.dataset.action];
  if (!fn) return;
  if (el.tagName === "BUTTON" || el.dataset.action.startsWith("open") || el.dataset.action === "close-drawer") ev.preventDefault();
  ev.stopPropagation();
  // a choice in the long-press menu closes the menu first (Delete asks for a second tap)
  if (el.closest("#sheet") && el.dataset.action !== "delete-client") closeSheet();
  try {
    if (el.tagName === "BUTTON") el.disabled = el.dataset.action !== "delete-client" && el.dataset.action !== "delete-template" ? true : el.disabled;
    await fn(el);
  } catch (e) {
    toast(e.message || String(e), true);
  } finally {
    if (el.isConnected && el.tagName === "BUTTON") el.disabled = false;
  }
});

document.addEventListener("input", debounce((ev) => {
  if (ev.target.form && ev.target.form.id === "clientForm" && /^(client_name|phone)$/.test(ev.target.name)) paintNumberHint(false);
  if (ev.target.id === "clientSearch") {
    state.clientFilter.q = ev.target.value;
    $("#clientTable").innerHTML = clientTable(filteredClients());
  } else if (ev.target.id === "callSearch") {
    state.callFilter.q = ev.target.value;
    const q = ev.target.value.trim().toLowerCase();
    const list = state.calls.filter((c) => !q || `${c.client_name} ${c.client_phone} ${c.crm_notes} ${c.visa_country}`.toLowerCase().includes(q));
    $("#callList").innerHTML = list.map(callRow).join("") || `<div class="empty">No calls found.</div>`;
  }
}, 150));

document.addEventListener("change", (ev) => {
  if (ev.target.form && ev.target.form.id === "clientForm" && /^(client_name|phone)$/.test(ev.target.name)) paintNumberHint(true);
  if (ev.target.id === "countryFilter") { state.clientFilter.country = ev.target.value; render(); }
  if (ev.target.id === "sortClients") { state.clientFilter.sort = ev.target.value; render(); }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (!$("#sheet").hidden) closeSheet();
  else if (state.callOpen) closeCall();
  else if (state.select && !state.drawer) exitSelect();
  else if (state.drawer) closeDrawer();
});

// =====================================================================
// Call recorder (in the browser)
// =====================================================================
const rec = { stage: "idle", ctl: null, client: null, typed: null, mode: recorder.canRecordPcAudio ? "pc" : "mic", timer: 0, steps: [] };

/** What the user typed in the client box: an existing client, or a new name and/or number. */
function resolveTypedClient(text) {
  const t = String(text || "").trim();
  if (!t) return { client: null, typed: null };
  const exact = state.clients.find((c) => recClientLabel(c) === t);
  if (exact) return { client: exact, typed: null };
  const digits = t.replace(/\D+/g, "");
  const phone = digits.length >= 10 ? normalizePhone(digits) : "";
  const byPhone = phone && state.clients.find((c) => c.phone === phone);
  const name = t.replace(/[+\d][\d\s-]{8,}\d/g, "").replace(/[·|,]+/g, " ").trim();
  if (byPhone) return { client: byPhone, typed: name ? { name, phone } : null };
  const byName = name && state.clients.find((c) => (c.client_name || "").trim().toLowerCase() === name.toLowerCase());
  if (byName && !phone) return { client: byName, typed: null };
  return { client: null, typed: { name, phone } };
}

function recClientLabel(c) { return `${c.client_name || "Unnamed"} · ${displayPhone(c.phone)}`; }

function renderRec() {
  const box = $("#recPanel");
  const btn = $("#recBtn");
  btn.classList.toggle("live", rec.stage === "recording");
  if (rec.stage === "setup") pushLayer("rec"); else popLayer("rec");
  if (rec.stage === "idle") { box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  if (rec.stage === "setup") {
    const opt = (mode, icon, title, sub, disabled) => `
      <button type="button" class="rec-opt ${rec.mode === mode ? "active" : ""}" data-action="rec-mode" data-mode="${mode}" ${disabled ? "disabled" : ""}>
        <span class="si">${ico(icon, 18)}</span><span><strong>${title}</strong><span class="tiny muted">${sub}</span></span></button>`;
    box.innerHTML = `
      <div class="rec-h"><h3>Record or upload a call</h3><span class="spacer"></span><button class="btn icon ghost" data-action="rec-close" aria-label="Close">${ico("x", 18)}</button></div>
      <div class="rec-b">
        ${opt("pc", "dashboard", "Call on this computer", recorder.canRecordPcAudio ? "WhatsApp Desktop / Web, Phone Link, Meet. Both voices." : "Open FollowFK on your Windows PC in Chrome or Edge for this.", !recorder.canRecordPcAudio)}
        ${opt("mic", "phone", "Phone on speaker / voice note", "Keep the phone on speaker near this device, or speak a short summary after the call.")}
        ${opt("file", "download", "Upload a recording from this device", "A call recording file (wav, mp3, m4a, aac, ogg, amr…) — e.g. from your phone's call recorder.")}
        ${rec.mode === "file" ? `<label>Recording file<input id="recFile" type="file" accept="${recorder.UPLOAD_ACCEPT}" /></label>` : ""}
        <label>Client name or number <span class="muted" style="font-weight:400">(optional — pick a client, or type a new name / number)</span>
          <input id="recClient" list="recClientList" placeholder="e.g. Ali Raza 0300 1234567" value="${rec.client ? esc(recClientLabel(rec.client)) : ""}" autocomplete="off" />
          <datalist id="recClientList">${state.clients.slice(0, 600).map((c) => `<option value="${esc(recClientLabel(c))}"></option>`).join("")}</datalist>
        </label>
        ${rec.mode === "pc" ? `<p class="tiny muted rec-tip">When Chrome asks: choose <strong>Entire screen</strong> and switch ON <strong>“Share system audio”</strong>. Nothing on your screen is recorded — only sound.</p>` : ""}
        <button class="btn primary block" data-action="rec-start">${rec.mode === "file" ? `${ico("download", 16)}Upload &amp; make notes` : `${ico("mic", 16)}Start recording`}</button>
        <p class="tiny muted" style="margin:0">Let the client know the call is recorded for notes.</p>
      </div>`;
  } else if (rec.stage === "recording") {
    box.innerHTML = `
      <div class="rec-live">
        <span class="rec-dot"></span>
        <div style="min-width:0;flex:1"><strong class="num" id="recTime">00:00</strong>
          <div class="tiny muted clip">${rec.client ? esc(rec.client.client_name || displayPhone(rec.client.phone)) : rec.mode === "pc" ? "Recording computer call" : "Recording microphone"}</div></div>
        <div class="rec-meter" id="recMeter">${"<i></i>".repeat(5)}</div>
        <button class="btn sm danger" data-action="rec-cancel" title="Discard">${ico("x", 14)}</button>
        <button class="btn sm primary" data-action="rec-stop">${ico("check", 14)}Stop &amp; make notes</button>
      </div>`;
  } else if (rec.stage === "working") {
    box.innerHTML = `
      <div class="rec-h"><h3>Making your notes…</h3></div>
      <div class="rec-b"><ol class="rec-steps">${rec.steps.map((s) => `<li class="${s.state}"><span class="st"></span>${esc(s.label)}</li>`).join("")}</ol>
      <p class="tiny muted" style="margin:0">You can keep working — this takes about a minute.</p></div>`;
  }
}

// Close the "Record or upload a call" window by tapping outside it or pressing Esc.
// Only before recording starts: a running recording or notes being made are never closed by accident.
document.addEventListener("pointerdown", (e) => {
  if (rec.stage !== "setup") return;
  if (e.target.closest("#recPanel, #recBtn, [data-action='rec-open'], .toast")) return;
  rec.stage = "idle"; rec.client = null; renderRec();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && rec.stage === "setup") { rec.stage = "idle"; rec.client = null; renderRec(); }
});

function recTick() {
  if (rec.stage !== "recording" || !rec.ctl) return;
  const s = Math.floor((Date.now() - rec.ctl.startedAt) / 1000);
  const t = $("#recTime");
  if (t) t.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  const lv = rec.ctl.level();
  $all("#recMeter i").forEach((b, i) => b.classList.toggle("on", lv > (i + 0.5) / 6));
  rec.timer = requestAnimationFrame(recTick);
}

function setStep(i, st) { rec.steps[i].state = st; renderRec(); }

async function finishRecording() {
  const ctl = rec.ctl;
  rec.ctl = null;
  cancelAnimationFrame(rec.timer);
  const { blob, seconds, mime } = await ctl.stop();
  if (seconds < 4 || blob.size < 2000) { rec.stage = "idle"; renderRec(); return toast("Recording was too short — nothing saved.", true); }
  return processAudio({ blob, seconds, mime, mode: ctl.mode, when: new Date(Date.now() - seconds * 1000) });
}

/** Upload → AI → save. Used for live recordings and for uploaded files. */
async function processAudio({ blob, seconds, mime, mode, when, ext }) {
  rec.steps = [{ label: "Uploading recording", state: "run" }, { label: "AI writing notes & follow-ups", state: "" }, { label: "Saving to CRM", state: "" }];
  rec.stage = "working";
  renderRec();
  const client = rec.client;
  const typed = rec.typed;
  let path = "";
  try {
    path = await recorder.uploadRecording(state.user.id, blob, mime, ext);
    setStep(0, "done"); setStep(1, "run");
    let result = null, aiError = null;
    try {
      result = recorder.formatResult(await recorder.analyzeCall(blob, { ...aiOptions(mode, client, typed), seconds }));
    } catch (e) { aiError = e; }
    setStep(1, aiError ? "fail" : "done"); setStep(2, "run");
    if (aiError && (aiError.code === "net" || aiError.code === "quota")) {
      // Gemini busy / limit / network: the cloud keeps trying by itself and writes the notes later
      const hintName = (typed && typed.name) || (client && client.client_name) || "";
      const hintPhone = (typed && typed.phone) || (client && client.phone) || "";
      const { error } = await db.sb.from("call_jobs").insert({
        owner_id: state.user.id, source: "web", device_id: "web", file_key: "web_" + path,
        audio_path: path, file_name: path.split("/").pop(), mime: (mime || blob.type || "audio/webm").split(";")[0],
        size_bytes: blob.size, duration_sec: Math.round(seconds), recorded_at: (when || new Date()).toISOString(),
        mode: mode === "pc" ? "pc" : mode === "file" ? "file" : "mic", name_hint: hintName.slice(0, 80), phone_hint: hintPhone.slice(0, 30),
      });
      if (!error) {
        setStep(2, "done");
        rec.stage = "idle"; rec.client = null; rec.typed = null; renderRec();
        toast((aiError.code === "quota" ? "Your Gemini limit is used up for now" : "Gemini is busy right now") + ". The call is saved: notes will appear under Calls by themselves in a few minutes.");
        return;
      }
    }
    const call = await saveRecordedCall({ path, seconds, result, client, typed, mode, when });
    setStep(2, "done");
    if (result) recorder.deleteRecording(path); // notes are saved; free the storage space
    await loadAll(true);
    render();
    rec.stage = "idle"; rec.client = null; rec.typed = null; renderRec();
    if (aiError) toast(aiError.message, true);
    else if (result && !result.meaningful) toast("Saved. The AI thinks this call had no real conversation.");
    else toast("Call notes are ready");
    openCall(call.id);
  } catch (e) {
    rec.stage = "idle"; renderRec();
    toast((e.message || String(e)) + (path ? " (the recording is saved)" : ""), true);
  }
}

function aiOptions(mode, client, typed) {
  const s = state.settings || {};
  return {
    key: s.gemini_api_key, groqKey: s.groq_api_key || "", model: s.gemini_model, mode,
    me: s.consultant_name || state.profile.full_name, company: s.company_name || state.profile.business_name,
    tz: state.tz, slots: state.templates.map((t) => t.slot),
    clientHint: client ? recClientLabel(client) : typed ? [typed.name, typed.phone].filter(Boolean).join(" · ") : "",
  };
}

/** Creates/updates the client and inserts the call log (mirrors the PC sync rules). */
async function saveRecordedCall({ path, seconds, result, client, typed, mode, when }) {
  const plan = planSave({ r: result || {}, typed, clients: state.clients, pinned: client, tz: state.tz, slots: state.templates.map((t) => t.slot) });
  const target = plan.insert ? await db.createClient(plan.fields) : await db.updateClient(plan.target.id, plan.fields);
  return db.createCall(callLogRow({ r: result || {}, client: target, name: plan.name, seconds, when, recordingId: `storage:${path}|${mode}` }));
}

/** Retry AI notes for a call whose recording is still in storage. */
async function retryNotes(callId) {
  const c = state.calls.find((x) => String(x.id) === String(callId));
  const m = String(c.recording_id || "").match(/^storage:([^|]+)\|?(\w*)/);
  if (!m) throw new Error("No saved recording for this call.");
  toast("Making notes… about a minute");
  const blob = await recorder.downloadRecording(m[1]);
  const client = state.clients.find((x) => x.phone === c.client_phone) || null;
  const r = recorder.formatResult(await recorder.analyzeCall(blob, { ...aiOptions(m[2] || "mic", client), seconds: c.duration_sec || 0, recordedAt: c.call_date }));
  await db.updateCall(c.id, {
    conversation: r.conversation.slice(0, 200000), crm_notes: r.crm_notes.slice(0, 20000), ai_assessment: r.ai_assessment.slice(0, 10000),
    visa_country: r.visa_country || c.visa_country, lead_quality: r.lead_quality || c.lead_quality,
  });
  if (client) {
    const upd = {};
    if (r.client_name && /^Unknown caller/.test(client.client_name || "")) { upd.client_name = r.client_name; }
    if (r.chain.length) Object.assign(upd, db.followupFields(r.chain[0].date, r.chain[0].time, state.tz), { whatsapp_msg: r.chain[0].whatsapp_msg || "", chained_next_steps: r.chain.slice(1) });
    if (Object.keys(upd).length) await db.updateClient(client.id, upd);
  }
  recorder.deleteRecording(m[1]);
  await loadAll(true);
  render();
  openCall(c.id);
  toast("Call notes are ready");
}

window.addEventListener("beforeunload", (e) => {
  if (rec.stage === "recording" || rec.stage === "working") { e.preventDefault(); e.returnValue = ""; }
});

// =====================================================================
// Misc
// =====================================================================
function copyText(t) {
  navigator.clipboard.writeText(t).then(() => toast("Copied"), () => toast("Copy failed", true));
}
const ACCENTS = [["indigo", "Indigo"], ["midnight", "Midnight"], ["ocean", "Ocean"], ["teal", "Teal"], ["emerald", "Emerald"], ["violet", "Violet"], ["rose", "Rose"], ["sunset", "Sunset"], ["graphite", "Graphite"]];
function applyStyle(s) {
  smoothTheme();
  document.documentElement.dataset.style = s === "soft" ? "soft" : "vivid";
  writePref("ffk_style", document.documentElement.dataset.style);
}
/** mode = light | dark | auto (follows the device) */
function setMode(mode, quiet = false) {
  if (!["light", "dark", "auto"].includes(mode)) mode = "auto";
  writePref("ffk_mode", mode);
  const t = mode === "auto" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : mode;
  if (quiet) { document.documentElement.dataset.theme = t; return; }
  applyTheme(t);
}
function applyAccent(a) {
  if (!ACCENTS.some(([k]) => k === a)) a = "indigo";
  smoothTheme();
  document.documentElement.dataset.accent = a;
  writePref("ffk_accent", a);
}
function smoothTheme() {
  const root = document.documentElement;
  root.classList.add("theme-anim");
  clearTimeout(smoothTheme.t);
  smoothTheme.t = setTimeout(() => root.classList.remove("theme-anim"), 350);
}
/** Coloured initials avatar; the colour is stable per name. */
function avatar(name) {
  const s = String(name || "?");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return `<div class="avatar a${h % 6}">${esc(initials(s))}</div>`;
}
/** Counts the dashboard numbers up from 0 when the page opens. */
function countUp(root) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  root.querySelectorAll(".stat .value").forEach((el) => {
    const end = +el.textContent;
    if (!end) return;
    const t0 = performance.now(), dur = 700;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / dur);
      el.textContent = Math.round(end * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(step);
    };
    el.textContent = "0";
    requestAnimationFrame(step);
  });
}
function applyTheme(t) {
  if (document.documentElement.dataset.theme) smoothTheme();
  document.documentElement.dataset.theme = t;
  writePref("ffk_theme", t);
}
function readPref(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
function writePref(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } }

// ---------- installable app + notifications ----------
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  const b = $("#installBtn");
  if (b) b.hidden = false;
});
function pushStatusText() {
  if (!("Notification" in window)) return "Notifications: not supported in this browser.";
  if (Notification.permission === "granted") return "Notifications: allowed on this device.";
  if (Notification.permission === "denied") return "Notifications: blocked — allow them in site settings.";
  return "Notifications: not turned on yet on this device.";
}
function b64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
}
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
