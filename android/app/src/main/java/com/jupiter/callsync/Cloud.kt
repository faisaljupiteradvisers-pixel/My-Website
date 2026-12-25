package com.jupiter.callsync

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Talks to the FollowFK cloud (Supabase) as the logged-in user.
 * The anon key is public by design: Row Level Security decides what each user may do.
 */
object Cloud {
    const val URL_BASE = "https://wyggsdxplvduerqfeurq.supabase.co"
    const val ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind5Z2dzZHhwbHZkdWVycWZldXJxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2OTIwMTYsImV4cCI6MjExMTI2ODAxNn0.CsUojiMi46cJ1XRkFzN8Uwj9wzggRfTRTgax0RLUEB0"
    const val WEB_APP = "https://followfk.github.io"  // free GitHub Pages address

    class HttpError(val code: Int, msg: String) : IOException(msg)

    data class Resp(val code: Int, val body: String)

    private fun call(
        method: String, path: String, body: ByteArray? = null, contentType: String = "application/json",
        token: String? = null, extra: Map<String, String> = emptyMap(), stream: File? = null, timeoutMs: Int = 30000
    ): Resp {
        val conn = (URL(URL_BASE + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 20000
            readTimeout = timeoutMs
            setRequestProperty("apikey", ANON_KEY)
            setRequestProperty("Authorization", "Bearer ${token ?: ANON_KEY}")
            extra.forEach { (k, v) -> setRequestProperty(k, v) }
        }
        if (body != null || stream != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", contentType)
            if (stream != null) {
                conn.setFixedLengthStreamingMode(stream.length())
                FileInputStream(stream).use { inp -> conn.outputStream.use { inp.copyTo(it, 65536) } }
            } else {
                conn.outputStream.use { it.write(body!!) }
            }
        }
        val code = conn.responseCode
        val text = try {
            (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.readText() ?: ""
        } catch (_: Exception) { "" }
        conn.disconnect()
        return Resp(code, text)
    }

    private fun errText(r: Resp): String = try {
        val o = JSONObject(r.body)
        o.optString("error_description").ifBlank { o.optString("msg") }.ifBlank { o.optString("message") }.ifBlank { o.optString("error") }
    } catch (_: Exception) { r.body.take(200) }.ifBlank { "HTTP ${r.code}" }

    // ---------------- auth ----------------
    private fun saveSession(ctx: Context, o: JSONObject) {
        val user = o.optJSONObject("user")
        Store.saveSession(
            ctx,
            access = o.getString("access_token"),
            refresh = o.getString("refresh_token"),
            expiresAt = System.currentTimeMillis() + o.optLong("expires_in", 3600) * 1000L,
            userId = user?.optString("id") ?: Store.userId(ctx),
            email = user?.optString("email") ?: Store.email(ctx)
        )
    }

    fun signIn(ctx: Context, email: String, password: String) {
        val body = JSONObject().put("email", email).put("password", password).toString().toByteArray()
        val r = call("POST", "/auth/v1/token?grant_type=password", body)
        if (r.code !in 200..299) {
            val e = errText(r)
            throw HttpError(r.code, when {
                e.contains("Invalid login", true) -> "Incorrect email or password."
                e.contains("not confirmed", true) -> "Please confirm your email first (check your inbox and spam folder)."
                else -> e
            })
        }
        saveSession(ctx, JSONObject(r.body))
        // A separate session for the CRM screen (WebView), so the user logs in only once.
        // Two sessions never fight over the same refresh token.
        try {
            val w = call("POST", "/auth/v1/token?grant_type=password", body)
            if (w.code in 200..299) {
                val o = JSONObject(w.body)
                if (!o.has("expires_at")) o.put("expires_at", System.currentTimeMillis() / 1000 + o.optLong("expires_in", 3600))
                Store.setStr(ctx, Store.WEB_SESSION, o.toString())
            }
        } catch (_: Exception) {}
    }

    @Synchronized
    fun token(ctx: Context): String {
        val s = Store.session(ctx) ?: throw HttpError(401, "Login required")
        if (System.currentTimeMillis() < s.expiresAt - 120_000L) return s.access
        val body = JSONObject().put("refresh_token", s.refresh).toString().toByteArray()
        val r = call("POST", "/auth/v1/token?grant_type=refresh_token", body)
        if (r.code == 400 || r.code == 401 || r.code == 403) { // not 408 / 429: those are only "try again later"
            Store.clearSession(ctx)
            Reminders.loginLost(ctx)
            throw HttpError(401, "Session expired: please log in again.")
        }
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
        saveSession(ctx, JSONObject(r.body))
        return Store.session(ctx)!!.access
    }

    fun signOut(ctx: Context) {
        try { call("POST", "/auth/v1/logout?scope=local", ByteArray(0), token = token(ctx)) } catch (_: Exception) {}
        Store.clearSession(ctx)
    }

    /** Authenticated request; on 401 refreshes once and retries. */
    private fun authed(ctx: Context, method: String, path: String, body: ByteArray? = null,
                       contentType: String = "application/json", extra: Map<String, String> = emptyMap(),
                       stream: File? = null, timeoutMs: Int = 30000): Resp {
        var r = call(method, path, body, contentType, token(ctx), extra, stream, timeoutMs)
        if (r.code == 401) {
            Store.expireToken(ctx)
            r = call(method, path, body, contentType, token(ctx), extra, stream, timeoutMs)
        }
        return r
    }

    // ---------------- app control ----------------
    data class AppConfig(
        val serviceEnabled: Boolean, val notice: String, val latestCode: Int,
        val latestName: String, val minCode: Int, val apkUrl: String
    )

    fun appConfig(): AppConfig? {
        val r = call("GET", "/rest/v1/app_config?id=eq.1&select=*")
        if (r.code !in 200..299) return null
        val a = JSONArray(r.body)
        if (a.length() == 0) return null
        val o = a.getJSONObject(0)
        return AppConfig(
            o.optBoolean("service_enabled", true), o.optString("notice"),
            o.optInt("android_latest_code"), o.optString("android_latest_name"),
            o.optInt("android_min_code"), o.optString("android_apk_url")
        )
    }

    data class Account(val name: String, val active: Boolean, val status: String, val hasKey: Boolean)

    fun account(ctx: Context): Account {
        val uid = Store.userId(ctx)
        val p = authed(ctx, "GET", "/rest/v1/profiles?id=eq.$uid&select=full_name,role,status,expires_at")
        if (p.code !in 200..299) throw HttpError(p.code, errText(p))
        val pa = JSONArray(p.body)
        val po = if (pa.length() > 0) pa.getJSONObject(0) else JSONObject()
        val role = po.optString("role")
        val status = po.optString("status")
        val exp = po.optString("expires_at")
        val notExpired = try { java.time.OffsetDateTime.parse(exp).toInstant().toEpochMilli() > System.currentTimeMillis() } catch (_: Exception) { true }
        val s = authed(ctx, "GET", "/rest/v1/user_settings?user_id=eq.$uid&select=gemini_api_key")
        val hasKey = try { JSONArray(s.body).getJSONObject(0).optString("gemini_api_key").length > 20 } catch (_: Exception) { false }
        return Account(po.optString("full_name"), role == "admin" || (status != "blocked" && notExpired), status, hasKey)
    }

    // ---------------- recordings ----------------
    /** Uploads the audio file to recordings/<uid>/... and returns the storage path. Existing path = already uploaded. */
    fun uploadAudio(ctx: Context, file: File, path: String, mime: String) {
        val enc = path.split('/').joinToString("/") { URLEncoder.encode(it, "UTF-8").replace("+", "%20") }
        val r = authed(ctx, "POST", "/storage/v1/object/recordings/$enc", contentType = mime,
            extra = mapOf("x-upsert" to "false", "cache-control" to "3600"), stream = file, timeoutMs = 300000)
        if (r.code in 200..299) return
        if (r.code == 409 || r.body.contains("already exists", true) || r.body.contains("Duplicate", true)) return
        if (r.code == 413 || r.body.contains("maximum allowed size", true)) throw HttpError(413, "Recording is too large for the cloud (max 50 MB).")
        throw HttpError(r.code, "Upload failed: ${errText(r)}")
    }

    /** Adds the processing job; a job for the same file is ignored (no duplicates). */
    fun addJob(ctx: Context, job: JSONObject) {
        val body = JSONArray().put(job).toString().toByteArray()
        val r = authed(ctx, "POST", "/rest/v1/call_jobs?on_conflict=owner_id,file_key", body,
            extra = mapOf("Prefer" to "resolution=ignore-duplicates,return=minimal"))
        if (r.code !in 200..299) throw HttpError(r.code, "Queue failed: ${errText(r)}")
    }

    /** file_key -> (status, notes exist) for uploaded recordings of this user. */
    fun jobStates(ctx: Context, keys: List<String>): Map<String, Pair<String, Boolean>> {
        if (keys.isEmpty()) return emptyMap()
        val list = keys.joinToString(",") { "\"" + it.replace("\\", "\\\\").replace("\"", "\\\"") + "\"" }
        val r = authed(ctx, "GET", "/rest/v1/call_jobs?file_key=in.(${URLEncoder.encode(list, "UTF-8")})&owner_id=eq.${Store.userId(ctx)}&select=file_key,status,call_log_id")
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
        val a = JSONArray(r.body)
        return (0 until a.length()).associate { i -> a.getJSONObject(i).let { it.optString("file_key") to (it.optString("status") to !it.isNull("call_log_id")) } }
    }

    data class JobInfo(val name: String, val status: String, val error: String, val createdAt: String)

    fun recentJobs(ctx: Context, deviceId: String): List<JobInfo> {
        val r = authed(ctx, "GET", "/rest/v1/call_jobs?device_id=eq.${URLEncoder.encode(deviceId, "UTF-8")}&select=file_name,name_hint,phone_hint,status,last_error,created_at&order=created_at.desc&limit=12")
        if (r.code !in 200..299) return emptyList()
        val a = JSONArray(r.body)
        return (0 until a.length()).map {
            val o = a.getJSONObject(it)
            val who = o.optString("name_hint").ifBlank { o.optString("phone_hint") }.ifBlank { o.optString("file_name") }
            JobInfo(who, o.optString("status"), o.optString("last_error"), o.optString("created_at"))
        }
    }

    data class DueFollowUp(val id: Long, val name: String, val phone: String, val at: String, val message: String, val notes: String, val office: Boolean)

    fun followUp(o: JSONObject) = DueFollowUp(o.optLong("id"), text(o, "client_name"), text(o, "phone"), text(o, "followup_at"),
        text(o, "whatsapp_msg"), text(o, "discussion_notes"), o.optBoolean("is_office_visit"))
    private fun text(o: JSONObject, k: String) = if (o.isNull(k)) "" else o.optString(k)

    /** All open follow-ups between two moments; throws when the CRM cannot be reached (then the phone's own list stays). */
    fun followUpsJson(ctx: Context, fromMs: Long, toMs: Long): JSONArray {
        val iso = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US).apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
        val from = URLEncoder.encode(iso.format(java.util.Date(fromMs)), "UTF-8")
        val to = URLEncoder.encode(iso.format(java.util.Date(toMs)), "UTF-8")
        val r = authed(ctx, "GET", "/rest/v1/clients?select=id,client_name,phone,followup_at,whatsapp_msg,discussion_notes,is_office_visit" +
            "&status=eq.Pending&followup_at=gte.$from&followup_at=lte.$to&order=followup_at.asc&limit=300")
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
        val a = JSONArray(r.body)
        for (i in 0 until a.length()) a.getJSONObject(i).let { it.put("discussion_notes", text(it, "discussion_notes").take(200)) }
        return a
    }

    /** The on/off switch of this phone in the CRM; null = no answer, or this phone is not in the list yet. */
    fun recordingSwitch(ctx: Context, setTo: Boolean? = null): Boolean? {
        val path = "/rest/v1/devices?user_id=eq.${Store.userId(ctx)}&device_id=eq.${URLEncoder.encode(Store.deviceId(ctx), "UTF-8")}&select=recording_on"
        val r = if (setTo == null) authed(ctx, "GET", path)
            else authed(ctx, "PATCH", path, JSONObject().put("recording_on", setTo).toString().toByteArray(), extra = mapOf("Prefer" to "return=representation"))
        if (r.code !in 200..299) return null
        val a = JSONArray(r.body)
        return if (a.length() == 0) null else a.getJSONObject(0).optBoolean("recording_on", true)
    }

    // ---------------- WhatsApp agent (admin account only) ----------------
    fun isAdmin(ctx: Context): Boolean {
        val r = authed(ctx, "GET", "/rest/v1/profiles?id=eq.${Store.userId(ctx)}&select=role")
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
        val a = JSONArray(r.body)
        return a.length() > 0 && a.getJSONObject(0).optString("role") == "admin"
    }

    data class NewContact(val id: Long, val name: String, val phone: String)

    fun pendingContacts(ctx: Context): List<NewContact> {
        val r = authed(ctx, "GET", "/rest/v1/phone_contacts?owner_id=eq.${Store.userId(ctx)}&status=eq.pending&select=id,name,phone&order=id&limit=50")
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
        val a = JSONArray(r.body)
        return (0 until a.length()).map { i -> a.getJSONObject(i).let { NewContact(it.getLong("id"), it.getString("name"), it.getString("phone")) } }
    }

    fun contactResult(ctx: Context, id: Long, status: String, error: String) {
        val iso = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US).apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
        val body = JSONObject().put("status", status).put("error", error).put("updated_at", iso.format(java.util.Date())).toString().toByteArray()
        val r = authed(ctx, "PATCH", "/rest/v1/phone_contacts?id=eq.$id", body, extra = mapOf("Prefer" to "return=minimal"))
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
    }

    /** Names and numbers of this phone, for the name <-> number lookup in the CRM. An empty list removes the copy. */
    fun sendContactBook(ctx: Context, items: JSONArray) {
        val r = authed(ctx, "POST", "/rest/v1/rpc/set_contact_book", JSONObject().put("items", items).toString().toByteArray())
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
    }

    /** The numbers of all CRM clients of this account. */
    fun clientPhones(ctx: Context): Set<String> {
        val out = HashSet<String>()
        var from = 0
        while (true) {
            val r = authed(ctx, "GET", "/rest/v1/clients?owner_id=eq.${Store.userId(ctx)}&select=phone&order=id&limit=1000&offset=$from")
            if (r.code !in 200..299) throw HttpError(r.code, errText(r))
            val a = JSONArray(r.body)
            for (i in 0 until a.length()) CallMatch.phone(text(a.getJSONObject(i), "phone").takeIf { !it.startsWith("unlinked") } ?: "").let { if (it.isNotBlank()) out.add(it) }
            if (a.length() < 1000) return out
            from += 1000
        }
    }

    fun addPhoneCalls(ctx: Context, calls: JSONArray) {
        val r = authed(ctx, "POST", "/rest/v1/phone_calls?on_conflict=owner_id,phone,started_at", calls.toString().toByteArray(),
            extra = mapOf("Prefer" to "resolution=ignore-duplicates,return=minimal"))
        if (r.code !in 200..299) throw HttpError(r.code, errText(r))
    }

    fun heartbeat(ctx: Context, device: JSONObject) {
        val body = JSONArray().put(device).toString().toByteArray()
        authed(ctx, "POST", "/rest/v1/devices?on_conflict=user_id,device_id", body,
            extra = mapOf("Prefer" to "resolution=merge-duplicates,return=minimal"))
    }
}
