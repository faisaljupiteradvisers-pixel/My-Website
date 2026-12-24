package com.jupiter.callsync

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/** Everything the app keeps on the phone. */
object Store {
    private const val PREFS = "followfk_callsync_v2"
    private fun sp(ctx: Context): SharedPreferences = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    /** A second login session waiting to be handed to the CRM screen once (then deleted). */
    const val WEB_SESSION = "web_session_pending"

    // ---------- session ----------
    data class Session(val access: String, val refresh: String, val expiresAt: Long)

    fun saveSession(ctx: Context, access: String, refresh: String, expiresAt: Long, userId: String, email: String) {
        sp(ctx).edit().putString("access", access).putString("refresh", refresh).putLong("expires_at", expiresAt)
            .putString("user_id", userId).putString("email", email).apply()
    }
    fun session(ctx: Context): Session? {
        val s = sp(ctx)
        val a = s.getString("access", null) ?: return null
        val r = s.getString("refresh", null) ?: return null
        return Session(a, r, s.getLong("expires_at", 0))
    }
    fun expireToken(ctx: Context) = sp(ctx).edit().putLong("expires_at", 0).apply()
    fun clearSession(ctx: Context) = sp(ctx).edit().remove("access").remove("refresh").remove("expires_at").apply()
    fun loggedIn(ctx: Context) = session(ctx) != null
    fun userId(ctx: Context) = sp(ctx).getString("user_id", "") ?: ""
    fun email(ctx: Context) = sp(ctx).getString("email", "") ?: ""

    // ---------- device ----------
    fun deviceId(ctx: Context): String {
        val s = sp(ctx)
        return s.getString("device_id", null) ?: UUID.randomUUID().toString().also { s.edit().putString("device_id", it).apply() }
    }
    /** Recordings older than this are not picked up (the first start minus 1 hour). */
    fun scanFrom(ctx: Context): Long {
        val s = sp(ctx)
        val v = s.getLong("scan_from", 0L)
        if (v > 0) return maxOf(v, System.currentTimeMillis() - 30L * 86_400_000L)
        val now = System.currentTimeMillis() - 3_600_000L
        s.edit().putLong("scan_from", now).apply()
        return now
    }

    var autoSyncDefault = true
    fun autoSync(ctx: Context) = sp(ctx).getBoolean("auto_sync", autoSyncDefault)
    fun setAutoSync(ctx: Context, on: Boolean) = sp(ctx).edit().putBoolean("auto_sync", on).apply()
    /** Recording on / off. Calls made while it was off are never picked up later. byUser = switched in the app: the CRM is told. */
    fun switchRecording(ctx: Context, on: Boolean, byUser: Boolean) {
        val e = sp(ctx).edit()
        if (on && !autoSync(ctx)) e.putLong("on_since", System.currentTimeMillis())
        if (byUser) e.putBoolean("switch_push", true)
        e.putBoolean("auto_sync", on).apply()
    }

    /** Own mic recording during calls (needed when the phone has no call recorder). */
    fun micFallback(ctx: Context) = sp(ctx).getBoolean("mic_fallback", android.os.Build.VERSION.SDK_INT <= 28)
    fun setMicFallback(ctx: Context, on: Boolean) = sp(ctx).edit().putBoolean("mic_fallback", on).apply()

    fun remindersOn(ctx: Context) = sp(ctx).getBoolean("reminders_on", true)
    fun setRemindersOn(ctx: Context, on: Boolean) = sp(ctx).edit().putBoolean("reminders_on", on).apply()

    fun flag(ctx: Context, key: String) = sp(ctx).getBoolean(key, false)
    fun setFlag(ctx: Context, key: String, on: Boolean = true) = sp(ctx).edit().putBoolean(key, on).apply()
    fun long(ctx: Context, key: String) = sp(ctx).getLong(key, 0L)
    fun setLong(ctx: Context, key: String, v: Long) = sp(ctx).edit().putLong(key, v).apply()
    fun str(ctx: Context, key: String) = sp(ctx).getString(key, "") ?: ""
    fun setStr(ctx: Context, key: String, v: String) = sp(ctx).edit().putString(key, v).apply()

    // ---------- seen files (never queue a file twice) ----------
    @Synchronized fun isSeen(ctx: Context, key: String) = (sp(ctx).getStringSet("seen", emptySet()) ?: emptySet()).contains(key)
    @Synchronized fun markSeen(ctx: Context, key: String) {
        val set = (sp(ctx).getStringSet("seen", emptySet()) ?: emptySet()).toMutableSet()
        set.add(key)
        val trimmed = if (set.size > 4000) set.toList().takeLast(3000).toSet() else set
        sp(ctx).edit().putStringSet("seen", trimmed).apply()
    }

    // ---------- upload queue (survives restarts; retried until it works) ----------
    data class Item(
        val key: String, val path: String, val name: String, val size: Long, val modified: Long,
        val durationSec: Int, val mode: String, val nameHint: String, val phoneHint: String,
        val attempts: Int, val nextTry: Long, val error: String, val deleteAfter: Boolean
    ) {
        fun json(): JSONObject = JSONObject().put("key", key).put("path", path).put("name", name).put("size", size)
            .put("modified", modified).put("dur", durationSec).put("mode", mode).put("nh", nameHint).put("ph", phoneHint)
            .put("att", attempts).put("next", nextTry).put("err", error).put("del", deleteAfter)
        companion object {
            fun from(o: JSONObject) = Item(
                o.optString("key"), o.optString("path"), o.optString("name"), o.optLong("size"), o.optLong("modified"),
                o.optInt("dur"), o.optString("mode", "file"), o.optString("nh"), o.optString("ph"),
                o.optInt("att"), o.optLong("next"), o.optString("err"), o.optBoolean("del")
            )
        }
    }

    @Synchronized fun queue(ctx: Context): MutableList<Item> {
        val a = try { JSONArray(sp(ctx).getString("queue", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { Item.from(a.getJSONObject(it)) }.toMutableList()
    }
    @Synchronized private fun saveQueue(ctx: Context, items: List<Item>) {
        val a = JSONArray()
        items.forEach { a.put(it.json()) }
        sp(ctx).edit().putString("queue", a.toString()).apply()
    }
    @Synchronized fun enqueue(ctx: Context, item: Item) {
        val q = queue(ctx)
        if (q.none { it.key == item.key }) { q.add(item); saveQueue(ctx, q) }
        markSeen(ctx, item.key)
    }
    @Synchronized fun update(ctx: Context, item: Item) {
        val q = queue(ctx).map { if (it.key == item.key) item else it }
        saveQueue(ctx, q)
    }
    @Synchronized fun remove(ctx: Context, key: String) = saveQueue(ctx, queue(ctx).filter { it.key != key })

    // ---------- "ask me" mode: nothing is uploaded until the user says Save ----------
    fun askMode(ctx: Context) = sp(ctx).getBoolean("ask_mode", true)
    fun setAskMode(ctx: Context, on: Boolean) = sp(ctx).edit().putBoolean("ask_mode", on).apply()

    /** The user's choice for one call: start..end (end = 0 while the call is on). */
    data class Decision(val start: Long, val end: Long, val save: Boolean)

    @Synchronized fun decisions(ctx: Context): MutableList<Decision> {
        val a = try { JSONArray(sp(ctx).getString("decisions", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { a.getJSONObject(it).let { o -> Decision(o.optLong("s"), o.optLong("e"), o.optBoolean("y")) } }.toMutableList()
    }
    @Synchronized private fun saveDecisions(ctx: Context, list: List<Decision>) {
        val a = JSONArray()
        list.filter { System.currentTimeMillis() - it.start < 3 * 86_400_000L }.takeLast(60)
            .forEach { a.put(JSONObject().put("s", it.start).put("e", it.end).put("y", it.save)) }
        sp(ctx).edit().putString("decisions", a.toString()).apply()
    }
    /** Remembers Save / Personal for the call that started at [start]. */
    @Synchronized fun decide(ctx: Context, start: Long, save: Boolean) {
        val l = decisions(ctx).filter { it.start != start }.toMutableList()
        val old = decisions(ctx).firstOrNull { it.start == start }
        l.add(Decision(start, old?.end ?: 0L, save)); saveDecisions(ctx, l)
    }
    /** Finished phone calls (3 days), so a recording found later gets the answer given for its own call. */
    @Synchronized fun calls(ctx: Context): List<CallMatch.Call> {
        val a = try { JSONArray(sp(ctx).getString("calls", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { a.getJSONObject(it).let { o -> CallMatch.Call(o.optLong("s"), o.optLong("e")) } }
    }
    @Synchronized fun addCall(ctx: Context, start: Long, end: Long) {
        val a = JSONArray()
        (calls(ctx).filter { it.start != start && System.currentTimeMillis() - it.start < 3 * 86_400_000L }.takeLast(80) + CallMatch.Call(start, end))
            .forEach { a.put(JSONObject().put("s", it.start).put("e", it.end)) }
        sp(ctx).edit().putString("calls", a.toString()).apply()
    }
    /** The phone call a recording belongs to (never for WhatsApp recordings: those are asked for by themselves). */
    fun callOf(ctx: Context, it: Item): CallMatch.Call? = if (it.name.startsWith("wa_")) null else CallMatch.best(calls(ctx), it.modified, it.durationSec)
    /** The decision for a recording file that was finished at [modified] (null = not asked / no answer). */
    fun decisionFor(ctx: Context, modified: Long, durSec: Int): Decision? {
        val c = CallMatch.best(calls(ctx), modified, durSec) ?: return null
        return decisions(ctx).firstOrNull { it.start == c.start }
    }

    // ---------- the phone's own recordings: deleted from the phone once their CRM notes are ready ----------
    data class Uploaded(val key: String, val path: String, val name: String, val size: Long, val at: Long, val tries: Int)
    fun deleteAfterNotes(ctx: Context) = sp(ctx).getBoolean("delete_after_notes", true)
    fun setDeleteAfterNotes(ctx: Context, on: Boolean) = sp(ctx).edit().putBoolean("delete_after_notes", on).apply()
    @Synchronized fun uploaded(ctx: Context): List<Uploaded> {
        val a = try { JSONArray(sp(ctx).getString("uploaded", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { a.getJSONObject(it).let { o -> Uploaded(o.optString("k"), o.optString("p"), o.optString("n"), o.optLong("z"), o.optLong("t"), o.optInt("r")) } }
    }
    @Synchronized fun setUploaded(ctx: Context, key: String, u: Uploaded?) {
        val a = JSONArray()
        (uploaded(ctx).filter { it.key != key } + listOfNotNull(u)).takeLast(400)
            .forEach { a.put(JSONObject().put("k", it.key).put("p", it.path).put("n", it.name).put("z", it.size).put("t", it.at).put("r", it.tries)) }
        sp(ctx).edit().putString("uploaded", a.toString()).apply()
    }

    // recordings waiting for the user's answer
    @Synchronized fun pending(ctx: Context): MutableList<Item> {
        val a = try { JSONArray(sp(ctx).getString("pending", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { Item.from(a.getJSONObject(it)) }.toMutableList()
    }
    @Synchronized private fun savePending(ctx: Context, items: List<Item>) {
        val a = JSONArray()
        items.forEach { a.put(it.json()) }
        sp(ctx).edit().putString("pending", a.toString()).apply()
    }
    @Synchronized fun addPending(ctx: Context, item: Item) {
        val p = pending(ctx)
        if (p.none { it.key == item.key }) { p.add(item); savePending(ctx, p) }
        markSeen(ctx, item.key)
    }
    /** Save → goes to the upload queue; Skip → forgotten (the file stays on the phone). */
    @Synchronized fun answerPending(ctx: Context, key: String, save: Boolean): Item? {
        val p = pending(ctx)
        val it = p.firstOrNull { it.key == key } ?: return null
        savePending(ctx, p.filter { x -> x.key != key })
        if (save) enqueue(ctx, it) else if (it.deleteAfter) java.io.File(it.path).delete()
        return it
    }
    @Synchronized fun dropOldPending(ctx: Context) {
        val now = System.currentTimeMillis()
        val (old, keep) = pending(ctx).partition { now - it.modified > 3 * 86_400_000L }
        if (old.isNotEmpty()) { old.forEach { if (it.deleteAfter) java.io.File(it.path).delete() }; savePending(ctx, keep) }
    }

    // ---------- activity log ----------
    fun log(ctx: Context, msg: String) {
        val time = SimpleDateFormat("dd MMM HH:mm", Locale.getDefault()).format(Date())
        val prev = sp(ctx).getString("log", "") ?: ""
        sp(ctx).edit().putString("log", ("$time  $msg\n$prev").lines().take(40).joinToString("\n")).apply()
    }
    fun logText(ctx: Context) = sp(ctx).getString("log", "") ?: ""
}
