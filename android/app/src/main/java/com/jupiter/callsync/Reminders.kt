package com.jupiter.callsync

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Follow-up reminders that come on time, also with the screen off, in battery saving and without internet:
 *  - the next days' follow-ups are kept on the phone (synced every minute while awake, every 15 minutes asleep)
 *  - the next one is set as an exact alarm in Android's own alarm clock, which wakes the phone
 *  - a reminder that was missed anyway (phone off) is shown as soon as possible, never dropped silently
 */
object Reminders {
    private const val PREFS = "followfk_reminders"
    private const val LATE_MS = 12 * 3_600_000L
    private const val AHEAD_MS = 7 * 86_400_000L
    private const val SYNC_MS = 15 * 60_000L
    private const val TEST_ID = -1L
    const val ACTION_DUE = "com.jupiter.callsync.REMIND_DUE"
    const val ACTION_SYNC = "com.jupiter.callsync.REMIND_SYNC"

    private fun sp(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    // ---------- the list on the phone ----------
    private fun load(ctx: Context): List<Cloud.DueFollowUp> {
        val a = try { JSONArray(sp(ctx).getString("list", "[]")) } catch (_: Exception) { JSONArray() }
        return (0 until a.length()).map { Cloud.followUp(a.getJSONObject(it)) }
    }
    private fun millis(c: Cloud.DueFollowUp): Long =
        try { java.time.OffsetDateTime.parse(c.at).toInstant().toEpochMilli() } catch (_: Exception) { 0L }
    private fun shown(ctx: Context): JSONObject =
        try { JSONObject(sp(ctx).getString("shown", "{}") ?: "{}") } catch (_: Exception) { JSONObject() }
    private fun key(c: Cloud.DueFollowUp) = "${c.id}@${millis(c)}"

    /** Reads the follow-ups from the CRM (network), then shows what is due and sets the next alarm. */
    fun sync(ctx: Context) {
        if (!Store.loggedIn(ctx)) return
        try {
            val now = System.currentTimeMillis()
            val a = Cloud.followUpsJson(ctx, now - LATE_MS, now + AHEAD_MS)
            synchronized(this) { sp(ctx).edit().putString("list", a.toString()).putLong("synced", now).commit() }
        } catch (_: Exception) {} // offline: the saved list is used
        update(ctx)
    }
    fun syncAsync(ctx: Context) { val c = ctx.applicationContext; Thread { sync(c) }.start() }

    /** Logout: nothing of this account stays on the phone. */
    @Synchronized fun clear(ctx: Context) {
        sp(ctx).edit().clear().commit()
        ctx.getSystemService(AlarmManager::class.java).cancel(duePi(ctx))
        ctx.getSystemService(AlarmManager::class.java).cancel(syncPi(ctx))
    }

    /** Shows everything that is due (from the phone's own list) and sets the next alarms. */
    @Synchronized fun update(ctx: Context) {
        val now = System.currentTimeMillis()
        val done = shown(ctx)
        val on = Store.remindersOn(ctx) && !Store.flag(ctx, "service_off")
        val list = load(ctx).filter { millis(it) > 0 }
        if (on) for (c in list) {
            val at = millis(c)
            if (at > now + 5_000L || at < now - LATE_MS || done.has(key(c))) continue
            done.put(key(c), now)
            sp(ctx).edit().putString("shown", done.toString()).commit()
            if (Store.isSeen(ctx, "rem:${c.id}@${c.at}")) continue // already shown by an older app version
            notify(ctx, c, at, now)
        }
        // forget old marks
        val old = done.keys().asSequence().filter { now - done.optLong(it) > 3 * 86_400_000L }.toList()
        if (old.isNotEmpty()) { old.forEach { done.remove(it) }; sp(ctx).edit().putString("shown", done.toString()).commit() }

        val test = sp(ctx).getLong("test_at", 0L)
        if (test in 1..(now + 5_000L)) {
            sp(ctx).edit().remove("test_at").commit()
            notify(ctx, Cloud.DueFollowUp(TEST_ID, "Test reminder", "", "", "", "Reminders work on this phone.", false), test, now)
        }
        val next = (if (on) list.map { millis(it) }.filter { it > now + 5_000L } else emptyList()).minOrNull()
        val at = listOfNotNull(next, test.takeIf { it > now + 5_000L }).minOrNull()
        sp(ctx).edit().putLong("next", at ?: 0L).apply()
        setAlarms(ctx, at, now)
    }

    /** A reminder in one minute, to check this phone (lock the screen and wait). */
    @Synchronized fun test(ctx: Context) {
        sp(ctx).edit().putLong("test_at", System.currentTimeMillis() + 60_000L).commit()
        update(ctx)
    }

    // ---------- alarms ----------
    private fun duePi(ctx: Context) = PendingIntent.getBroadcast(ctx, 7001, Intent(ctx, ReminderReceiver::class.java).setAction(ACTION_DUE),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    private fun syncPi(ctx: Context) = PendingIntent.getBroadcast(ctx, 7002, Intent(ctx, ReminderReceiver::class.java).setAction(ACTION_SYNC),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    fun exactAllowed(ctx: Context) = Build.VERSION.SDK_INT < 31 || ctx.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

    private fun setAlarms(ctx: Context, at: Long?, now: Long) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        if (at == null) am.cancel(duePi(ctx))
        else try {
            // the alarm clock is the only kind Android never delays in deep sleep
            val open = PendingIntent.getActivity(ctx, 7003, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            am.setAlarmClock(AlarmManager.AlarmClockInfo(at, open), duePi(ctx))
        } catch (_: SecurityException) { am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, duePi(ctx)) }
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, now + SYNC_MS, syncPi(ctx))
    }

    // ---------- the notification ----------
    fun channel(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)
        .createNotificationChannel(NotificationChannel(CallSyncService.CH_REMIND, "Follow-up reminders", NotificationManager.IMPORTANCE_HIGH))

    /** False when the user (or the phone) switched the reminder notifications off. */
    fun notificationsOn(ctx: Context): Boolean {
        channel(ctx)
        val ch = ctx.getSystemService(NotificationManager::class.java).getNotificationChannel(CallSyncService.CH_REMIND)
        return NotificationManagerCompat.from(ctx).areNotificationsEnabled() && (ch == null || ch.importance != NotificationManager.IMPORTANCE_NONE)
    }

    private fun notify(ctx: Context, c: Cloud.DueFollowUp, at: Long, now: Long) {
        channel(ctx)
        val name = c.name.ifBlank { c.phone }
        val late = now - at > 10 * 60_000L
        val what = if (c.id == TEST_ID) name else if (c.office) "Office visit: $name" else "Follow-up: $name"
        val title = if (late) "Late (${SimpleDateFormat("h:mm a", Locale.US).format(Date(at))}) $what" else what
        val text = listOf(if (c.phone.startsWith("unlinked_")) "" else c.phone, c.notes.take(160)).filter { it.isNotBlank() }.joinToString("\n")
        val nid = 5000 + (c.id.coerceAtLeast(0) % 4000).toInt()
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val page = if (c.id == TEST_ID) Cloud.WEB_APP else Cloud.WEB_APP + "/#/client/${c.id}"
        val open = PendingIntent.getActivity(ctx, nid, Intent(ctx, CrmActivity::class.java)
            .putExtra(CrmActivity.EXTRA_URL, page).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)
        val b = NotificationCompat.Builder(ctx, CallSyncService.CH_REMIND)
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setWhen(at).setShowWhen(true)
            .setAutoCancel(true).setContentIntent(open)
        val digits = c.phone.filter { it.isDigit() }
        if (digits.length >= 10 && !c.phone.startsWith("unlinked_")) {
            val wa = Uri.parse("https://wa.me/$digits" + if (c.message.isNotBlank()) "?text=" + Uri.encode(c.message) else "")
            b.addAction(android.R.drawable.ic_menu_send, "WhatsApp", PendingIntent.getActivity(ctx, nid + 10_000,
                Intent(Intent.ACTION_VIEW, wa).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags))
            b.addAction(android.R.drawable.ic_menu_call, "Call", PendingIntent.getActivity(ctx, nid + 20_000,
                Intent(Intent.ACTION_DIAL, Uri.parse("tel:${c.phone}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags))
        }
        try {
            ctx.getSystemService(NotificationManager::class.java).notify(nid, b.build())
            sp(ctx).edit().putLong("last_shown", now).putLong("last_delay", now - at).apply()
        } catch (_: Exception) {}
    }

    /** The login ended by itself: say so, or new follow-ups would silently stop arriving. */
    fun loginLost(ctx: Context) {
        channel(ctx)
        val text = "New follow-ups cannot reach this phone. Tap to log in."
        val open = PendingIntent.getActivity(ctx, 7004, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(ctx, CallSyncService.CH_REMIND).setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("FollowFK: please log in again").setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true).setContentIntent(open).build()
        try { ctx.getSystemService(NotificationManager::class.java).notify(4403, n) } catch (_: Exception) {}
    }

    /** For the setup report: so a phone whose reminders cannot work is seen in the CRM. */
    fun report(ctx: Context): JSONObject = JSONObject()
        .put("on", Store.remindersOn(ctx)).put("notifications", notificationsOn(ctx)).put("exact", exactAllowed(ctx))
        .put("synced", sp(ctx).getLong("synced", 0L)).put("next", sp(ctx).getLong("next", 0L))
        .put("last_shown", sp(ctx).getLong("last_shown", 0L)).put("last_delay_sec", sp(ctx).getLong("last_delay", 0L) / 1000L)
}

/** The phone's alarm clock calls this at the follow-up's time (and every 15 minutes for a fresh list). */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val ctx = context.applicationContext
        val pending = goAsync()
        val wl = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FollowFK::Remind")
        wl.acquire(60_000L)
        Thread {
            try {
                // a quick look at the CRM first (the follow-up may be done or moved); no internet = the phone's own list
                val fresh = CountDownLatch(1)
                Thread { try { Reminders.sync(ctx) } finally { fresh.countDown() } }.start()
                fresh.await(5, TimeUnit.SECONDS)
                Reminders.update(ctx)
                CallSyncService.start(ctx) // starts the recorder service again if the phone stopped it
            } catch (_: Exception) {
            } finally {
                if (wl.isHeld) try { wl.release() } catch (_: Exception) {}
                pending.finish()
            }
        }.start()
    }
}
