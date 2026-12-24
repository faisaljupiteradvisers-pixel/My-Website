// All database access lives here. Row Level Security on Supabase makes sure a
// user only ever receives and changes their own rows.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";
import { zonedToDate, dateToZoned, addDays } from "./util.js";

export const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

function check({ data, error }) {
  if (error) throw new Error(error.message || String(error));
  return data;
}

// ---------- account ----------
export async function getProfile(uid) {
  return check(await sb.from("profiles").select("*").eq("id", uid).maybeSingle());
}
export async function updateProfile(uid, fields) {
  return check(await sb.from("profiles").update(fields).eq("id", uid).select().single());
}
export async function getSettings(uid) {
  return check(await sb.from("user_settings").select("*").eq("user_id", uid).maybeSingle());
}
export async function updateSettings(uid, fields) {
  return check(await sb.from("user_settings").update({ ...fields, updated_at: new Date().toISOString() }).eq("user_id", uid).select().single());
}
export async function touchLastSeen() {
  try { await sb.rpc("touch_last_seen"); } catch (_) { /* not critical */ }
}

// ---------- clients ----------
const CLIENT_COLS = "id,client_name,phone,visa_country,lead_quality,whatsapp_msg,discussion_notes,is_office_visit,followup_date,followup_time,followup_at,status,webinar_slot,chained_next_steps,notified_for_at,created_at,updated_at,owner_id";

export async function listClients(uid) {
  const rows = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    let q = sb.from("clients").select(CLIENT_COLS).order("updated_at", { ascending: false }).range(from, from + page - 1);
    if (uid) q = q.eq("owner_id", uid);
    const batch = check(await q);
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return rows;
}
export async function createClient(fields) {
  return check(await sb.from("clients").insert(fields).select(CLIENT_COLS).single());
}
export async function updateClient(id, fields) {
  return check(await sb.from("clients").update(fields).eq("id", id).select(CLIENT_COLS).single());
}
export async function deleteClient(id) {
  check(await sb.from("clients").delete().eq("id", id));
}

// ---------- name <-> number and double clients (admin account) ----------
export async function listContacts() {
  const rows = [];
  try {
    for (let from = 0; ; from += 1000) {
      const batch = check(await sb.from("contact_book").select("name,phone").order("phone").range(from, from + 999));
      rows.push(...batch);
      if (batch.length < 1000) break;
    }
  } catch (_) { /* the CRM works without it */ }
  return rows;
}
export async function mergeClients(keepId, dropId) { return check(await sb.rpc("merge_clients", { keep_id: keepId, drop_id: dropId })); }
export async function undoMerge(id) { check(await sb.rpc("undo_merge_clients", { merge_id: id })); }
export async function getClient(id) { return check(await sb.from("clients").select(CLIENT_COLS).eq("id", id).single()); }

/** Builds the follow-up fields in the exact format the reminder engine reads. */
export function followupFields(dateStr, time12, tz) {
  if (!dateStr || !time12) {
    return { followup_date: "", followup_time: "", followup_at: null, notified_for_at: null };
  }
  const at = zonedToDate(dateStr, time12, tz);
  return {
    followup_date: dateStr,
    followup_time: time12,
    followup_at: at ? at.toISOString() : null,
    notified_for_at: null,
    status: "Pending",
  };
}

/**
 * "Done" for a client: if a follow-up chain exists, move to its next step
 * (same rules as the reminder engine), otherwise mark the client Done.
 */
export function nextStepFields(client, tz) {
  const chain = Array.isArray(client.chained_next_steps) ? [...client.chained_next_steps] : [];
  const nowMs = Date.now();
  while (chain.length) {
    const nxt = chain.shift() || {};
    const nDate = String(nxt.date || nxt.followup_date || "").trim();
    const nTime = String(nxt.time || nxt.followup_time || "11:00 AM").trim();
    const at = zonedToDate(nDate, nTime, tz);
    if (!at) continue;
    if (nxt.repeat_weekly) {
      chain.push({ ...nxt, date: addDays(dateToZoned(at, tz).date, 7), time: nTime });
    }
    if (at.getTime() < nowMs - 60000) continue; // skip steps already in the past
    const action = [nxt.action, nxt.note].map((s) => String(s || "").trim()).filter(Boolean).join(" — ");
    const prev = String(client.discussion_notes || "").trim();
    const base = prev.startsWith("[Next Step]") ? prev.split("\n---\n").slice(1).join("\n---\n") : prev;
    return {
      followup_date: nDate,
      followup_time: nTime,
      followup_at: at.toISOString(),
      notified_for_at: null,
      status: "Pending",
      whatsapp_msg: String(nxt.whatsapp_msg || ""),
      discussion_notes: action ? `[Next Step] ${action}\n---\n${base}`.slice(0, 4000) : prev,
      chained_next_steps: chain,
    };
  }
  return { status: "Done", chained_next_steps: [] };
}

// ---------- calls ----------
const CALL_COLS = "id,client_phone,client_name,call_date,duration_sec,visa_country,lead_quality,conversation,crm_notes,ai_assessment,recording_id";
export async function listCalls(uid, limit = 300) {
  let q = sb.from("call_logs").select(CALL_COLS).order("call_date", { ascending: false }).limit(limit);
  if (uid) q = q.eq("owner_id", uid);
  return check(await q);
}
export async function callsForPhone(phone) {
  return check(await sb.from("call_logs").select(CALL_COLS).eq("client_phone", phone).order("call_date", { ascending: false }));
}
export async function createCall(fields) {
  return check(await sb.from("call_logs").insert(fields).select(CALL_COLS).single());
}
export async function updateCall(id, fields) {
  return check(await sb.from("call_logs").update(fields).eq("id", id).select(CALL_COLS).single());
}

// ---------- webinar templates ----------
export async function listTemplates(uid) {
  let q = sb.from("webinar_templates").select("slot,full_message,updated_at").order("slot");
  if (uid) q = q.eq("owner_id", uid);
  return check(await q);
}
export async function saveTemplate(slot, full_message) {
  return check(await sb.from("webinar_templates").upsert({ slot, full_message, updated_at: new Date().toISOString() }).select().single());
}
export async function deleteTemplate(slot) {
  check(await sb.from("webinar_templates").delete().eq("slot", slot));
}

// ---------- app control (admin switch, notice, Android version) ----------
export async function getAppConfig() {
  try { return check(await sb.from("app_config").select("*").eq("id", 1).maybeSingle()) || {}; }
  catch (_) { return {}; }
}
export async function listMyPayments(uid) {
  return check(await sb.from("payments").select("created_at, amount, currency, status, period_end").eq("user_id", uid).order("created_at", { ascending: false }).limit(24)) || [];
}
export async function adminListPayments() {
  return check(await sb.rpc("admin_list_payments")) || [];
}
export async function adminSetConfig(cfg) {
  return check(await sb.rpc("admin_set_config", { cfg }));
}
export async function adminListDevices() {
  return check(await sb.rpc("admin_list_devices"));
}

// ---------- recorders & cloud processing ----------
export async function listDevices(uid) {
  try { return check(await sb.from("devices").select("*").eq("user_id", uid).order("last_seen_at", { ascending: false })); }
  catch (_) { return []; }
}
export async function setRecording(uid, deviceId, on) {
  const rows = check(await sb.from("devices").update({ recording_on: on }).eq("user_id", uid).eq("device_id", deviceId).select("device_id"));
  if (!rows || !rows.length) throw new Error("This recorder is not in your list any more.");
}
export async function deleteDevice(uid, deviceId) {
  check(await sb.from("devices").delete().eq("user_id", uid).eq("device_id", deviceId));
}
const JOB_COLS = "id,source,file_name,name_hint,phone_hint,status,attempts,last_error,duration_sec,recorded_at,created_at,updated_at,call_log_id,audio_deleted";
export async function listJobs(uid, limit = 60) {
  try { return check(await sb.from("call_jobs").select(JOB_COLS).eq("owner_id", uid).order("created_at", { ascending: false }).limit(limit)); }
  catch (_) { return []; }
}
export async function retryJob(id) {
  check(await sb.rpc("retry_call_job", { job_id: id }));
}
export async function retryKeyJobs() {
  try { return check(await sb.rpc("retry_key_jobs")); } catch (_) { return 0; }
}

// ---------- push notifications ----------
export async function savePushSubscription(sub, userAgent) {
  const row = { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, user_agent: String(userAgent || "").slice(0, 300) };
  return check(await sb.from("push_subscriptions").upsert(row, { onConflict: "endpoint" }).select("id").single());
}

// ---------- admin ----------
export async function adminListUsers() {
  return check(await sb.rpc("admin_list_users"));
}
export async function adminUpdateUser(target, status, expiresAt) {
  return check(await sb.rpc("admin_update_user", { target, new_status: status, new_expires_at: expiresAt }));
}
