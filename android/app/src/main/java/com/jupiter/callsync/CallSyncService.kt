package com.jupiter.callsync

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Runs in the background:
 *  - after every call: finds the phone's recording, adds who the call was with, uploads it
 *  - every minute: scans the recorder folders and retries failed uploads
 *  - Android 9 and older (or if switched on): records the call itself with the mic
 *  - warns when a call ended but no recording appeared (phone recorder switched off)
 *  - reports to the cloud so the admin sees the phone's setup; obeys the admin's on/off switch
 */
class CallSyncService : Service() {

    companion object {
        const val CH_STATUS = "followfk_status"
        const val CH_REMIND = "followfk_reminders"
        const val CH_ALERT = "followfk_alerts"
        const val NOTIF_ID = 4401
        const val ACTION_SCAN = "com.jupiter.callsync.SCAN"
        const val ACTION_TOGGLE_REC = "com.jupiter.callsync.TOGGLE_REC"
        const val ACTION_REC_RETRY = "com.jupiter.callsync.REC_RETRY"
        const val ACTION_CALL_SAVE = "com.jupiter.callsync.CALL_SAVE"
        const val ACTION_CALL_SKIP = "com.jupiter.callsync.CALL_SKIP"
        const val ACTION_FILE_SAVE = "com.jupiter.callsync.FILE_SAVE"
        const val ACTION_FILE_SKIP = "com.jupiter.callsync.FILE_SKIP"
        const val CH_ASK = "followfk_ask"
        const val ASK_ID = 4410
        const val EXTRA_START = "start"
        const val EXTRA_KEY = "key"
        const val BROADCAST = "com.jupiter.callsync.STATUS"

        @Volatile var running = false
        @Volatile var manualRecording = false
        @Volatile var serviceOff = false

        /** One line for the CRM screen's top strip, and whether everything is fine. */
        fun statusLine(ctx: Context): Pair<String, Boolean> = when {
            serviceOff -> "FollowFK has been paused by the admin" to false
            manualRecording -> "Recording in progress" to true
            DeviceHelper.missingPermissions(ctx).isNotEmpty() -> "Setup is not complete: tap to finish" to false
            !Store.autoSync(ctx) -> "Recording is off: tap to turn it on" to false
            Store.queue(ctx).isNotEmpty() -> "Recorder on · ${Store.queue(ctx).size} recording(s) waiting to upload" to true
            Store.askMode(ctx) && Store.pending(ctx).isNotEmpty() -> "${Store.pending(ctx).size} call(s) waiting: choose Save to CRM or Personal" to true
            Store.askMode(ctx) -> "Recorder on · asks when a call ends: Save or Personal" to true
            else -> "Recorder on · every call goes to your CRM" to true
        }

        fun start(ctx: Context, action: String? = null) {
            if (!Store.loggedIn(ctx)) return
            val i = Intent(ctx, CallSyncService::class.java)
            if (action != null) i.action = action
            try { ContextCompat.startForegroundService(ctx, i) } catch (_: Exception) {}
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val work = Mutex()
    private var loop: Job? = null
    private var lastState = TelephonyManager.CALL_STATE_IDLE
    private var callStart = 0L
    private var micRec: MediaRecorder? = null
    private var micFile: File? = null
    private var micStart = 0L
    private var lastBeat = 0L
    @Volatile private var callsChanged = false
    // WhatsApp / internet calls (seen as the phone's audio mode "in communication")
    @Volatile private var voipOn = false
    @Volatile private var voipStart = 0L
    @Volatile private var voipMic = false
    // is the microphone really giving sound? (Android can hand a background app pure silence)
    @Volatile private var micHeard = false
    @Volatile private var micAsked = false

    override fun onCreate() {
        super.onCreate()
        running = true
        channels()
        goForeground("Waiting for calls…")
        watchCalls()
        scope.launch { watchVoip() }
        scope.launch { dropLostFiles() }
        loop = scope.launch {
            while (isActive) {
                cycle(heartbeat = System.currentTimeMillis() - lastBeat > 15 * 60_000L)
                delay(60_000L)
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_SCAN -> scope.launch { cycle(heartbeat = true) }
            ACTION_TOGGLE_REC -> if (manualRecording) stopMic(manual = true) else startMic(manual = true)
            ACTION_REC_RETRY -> retryMic()
            ACTION_CALL_SAVE, ACTION_CALL_SKIP -> answerCall(intent.getLongExtra(EXTRA_START, 0L), intent.action == ACTION_CALL_SAVE)
            ACTION_FILE_SAVE, ACTION_FILE_SKIP -> answerFile(intent.getStringExtra(EXTRA_KEY) ?: "", intent.action == ACTION_FILE_SAVE)
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        running = false
        stopMic(manual = manualRecording, discard = true)
        loop?.cancel()
        scope.cancel()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ main cycle
    private suspend fun cycle(heartbeat: Boolean) = work.withLock {
        if (!Store.loggedIn(this)) { stopSelf(); return@withLock }
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FollowFK::Sync")
        try {
            wl.acquire(10 * 60_000L)
            Reminders.sync(this) // first: a slow upload must never delay a reminder
            if (heartbeat) checkConfig()
            if (serviceOff) { status("FollowFK is paused by the admin"); return@withLock }
            val switched = syncSwitch()
            if (Store.autoSync(this)) Recordings.scan(this)
            val sent = Recordings.flush(this)
            Recordings.deleteFinished(this)
            val left = Store.queue(this).size
            status(when {
                left > 0 -> "$left recording(s) waiting to upload (will send when online)"
                !Store.autoSync(this) -> "Recording is off. Turn it on in the CRM (Apps page) or in this app."
                sent > 0 -> "$sent recording(s) uploaded"
                Store.askMode(this) -> "Ready for calls. When a call ends you choose: Save to CRM or Personal."
                else -> "Ready: every call recording goes to your CRM"
            })
            phoneBook(heartbeat)
            if (heartbeat || sent > 0 || switched) beat()
            askPending()
        } catch (_: Exception) {
        } finally {
            if (wl.isHeld) try { wl.release() } catch (_: Exception) {}
            sendBroadcast(Intent(BROADCAST).setPackage(packageName))
        }
    }

    /** The switch in the app and the one in the CRM are the same switch: the last change wins. Returns true after a change. */
    private fun syncSwitch(): Boolean {
        try {
            val on = Store.autoSync(this)
            if (Store.flag(this, "switch_push") || !Store.flag(this, "switch_seen")) {
                if (Cloud.recordingSwitch(this, on) == null || Store.autoSync(this) != on) return false
                Store.setFlag(this, "switch_push", false); Store.setFlag(this, "switch_seen")
                return true
            }
            val want = Cloud.recordingSwitch(this) ?: return false
            if (want == on || Store.flag(this, "switch_push")) return false
            Store.switchRecording(this, want, byUser = false)
            Store.log(this, if (want) "Recording switched on in the CRM" else "Recording switched off in the CRM")
            return true
        } catch (e: Exception) { android.util.Log.w("FollowFK", "switch: $e"); return false }
    }

    /** Contacts and call list for the WhatsApp agent. A problem here never stops the recordings. */
    private fun phoneBook(full: Boolean) {
        try {
            val uid = Store.userId(this)
            if (full) Store.setStr(this, "agent_uid", if (Cloud.isAdmin(this)) uid else "")
            if (uid.isBlank() || Store.str(this, "agent_uid") != uid) return
            val waiting = PhoneBook.saveContacts(this)
            if (waiting > 0 && System.currentTimeMillis() - Store.long(this, "contacts_told") > 6 * 3_600_000L) {
                Store.setLong(this, "contacts_told", System.currentTimeMillis())
                alert("$waiting contact(s) waiting to be saved", "Tap, then press \"Allow\" next to \"Save clients as contacts\".", setup = true)
            }
            if (full || Store.flag(this, "book_now")) { Store.setFlag(this, "book_now", false); PhoneBook.sendBook(this) }
            if (full || callsChanged) { PhoneBook.sendCalls(this); callsChanged = false }
        } catch (e: Exception) { android.util.Log.w("FollowFK", "phoneBook: $e") }
    }

    private fun checkConfig() {
        val cfg = Cloud.appConfig() ?: return
        serviceOff = !cfg.serviceEnabled
        Store.setFlag(this, "service_off", serviceOff)
        Store.setStr(this, "notice", cfg.notice)
        Store.setLong(this, "latest_code", cfg.latestCode.toLong())
        Store.setLong(this, "min_code", cfg.minCode.toLong())
        Store.setStr(this, "latest_name", cfg.latestName)
        Store.setStr(this, "apk_url", cfg.apkUrl)
        // a new version is online: tell the user once per version (tap = opens FollowFK, which has the Update button)
        if (cfg.apkUrl.isNotBlank() && cfg.latestCode > BuildConfig.VERSION_CODE && Store.long(this, "update_told") != cfg.latestCode.toLong()) {
            Store.setLong(this, "update_told", cfg.latestCode.toLong())
            alert("FollowFK update available (${cfg.latestName})", "Tap to open FollowFK, then press \"Update download\" and install.")
        }
    }

    private fun beat() {
        lastBeat = System.currentTimeMillis()
        val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
        val lastUp = Store.long(this, "last_upload_at")
        val setup = JSONObject()
            .put("permissions", DeviceHelper.missingPermissions(this).isEmpty())
            .put("all_files", DeviceHelper.hasAllFilesAccess())
            .put("battery", DeviceHelper.batteryUnrestricted(this))
            .put("autostart_opened", Store.flag(this, "autostart_opened"))
            .put("phone_recorder_needed", DeviceHelper.needsPhoneRecorder())
            .put("phone_recorder_seen", Store.flag(this, "native_seen"))
            .put("mic_fallback", Store.micFallback(this))
            .put("missed_calls", Store.long(this, "missed_count"))
            .put("queue", Store.queue(this).size)
            .put("folders", DeviceHelper.recordingFolders().size)
            .put("reminders", Reminders.report(this))
            .put("wa_calls", CallAccessService.enabled(this) || Build.VERSION.SDK_INT <= 28)
            .put("wa_last", Store.str(this, "wa_last"))
            .put("contacts", PhoneBook.canSave(this))
            .put("switch", true).put("paused", !Store.autoSync(this))
        try {
            Cloud.heartbeat(this, JSONObject()
                .put("device_id", Store.deviceId(this)).put("platform", "android")
                .put("label", DeviceHelper.label()).put("os_version", DeviceHelper.osLabel())
                .put("app_version", BuildConfig.VERSION_NAME).put("setup", setup)
                .put("last_seen_at", iso.format(Date()))
                .put("last_upload_at", if (lastUp > 0) iso.format(Date(lastUp)) else JSONObject.NULL)
                .put("last_error", Store.str(this, "last_error")))
        } catch (_: Exception) {}
    }

    // ------------------------------------------------------------------ calls
    @Suppress("DEPRECATION")
    private fun watchCalls() {
        if (!DeviceHelper.granted(this, Manifest.permission.READ_PHONE_STATE)) return
        try {
            val tm = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            tm.listen(object : PhoneStateListener() {
                @Deprecated("Deprecated in Java")
                override fun onCallStateChanged(state: Int, phoneNumber: String?) = onCallState(state)
            }, PhoneStateListener.LISTEN_CALL_STATE)
        } catch (_: Exception) {}
    }

    private fun onCallState(state: Int) {
        if (state == TelephonyManager.CALL_STATE_OFFHOOK && lastState != TelephonyManager.CALL_STATE_OFFHOOK) {
            callStart = System.currentTimeMillis()
            // recording starts with the call; the question comes when it ends
            if (recordsItself() && !serviceOff && Store.autoSync(this) && !manualRecording) startMic(manual = false)
        }
        if (state == TelephonyManager.CALL_STATE_IDLE && lastState == TelephonyManager.CALL_STATE_OFFHOOK) {
            callsChanged = true
            val started = callStart
            val ended = System.currentTimeMillis()
            val on = !serviceOff && Store.autoSync(this)
            getSystemService(NotificationManager::class.java).cancel(ASK_ID)
            val own = if (!manualRecording) stopMicKeep() else null
            scope.launch {
                delay(2_000L)
                val info = Recordings.lastCall(this@CallSyncService, started) ?: run { delay(3_000L); Recordings.lastCall(this@CallSyncService, started) }
                val talked = info?.third ?: ((ended - started) / 1000L).toInt()
                if (info != null && talked == 0 || talked < 5) { own?.first?.delete(); return@launch } // nobody answered
                if (on) {
                    Store.addCall(this@CallSyncService, started, ended)
                    if (Store.askMode(this@CallSyncService)) askAfterCall(started, info?.first?.ifBlank { info.second } ?: "", talked)
                }
                delay(6_000L)
                cycle(heartbeat = false)
                // phone recorders sometimes save late; a phone that never had one does not need the wait
                if (own == null || Store.flag(this@CallSyncService, "native_seen")) { delay(150_000L); cycle(heartbeat = false) }
                afterCall(started, talked.toLong(), own)
            }
        }
        lastState = state
    }

    /** Uses our own mic file only when the phone's recorder did not save this call. */
    private fun afterCall(started: Long, talked: Long, own: Pair<File, Int>?) {
        val nativeFound = Store.long(this, "last_native_at") >= started - 60_000L
        val choice = Store.decisions(this).firstOrNull { it.start == started }
        if (own != null) {
            if (nativeFound) own.first.delete()
            else queueOwn(own.first, own.second, started, choice = choice?.save)
            return
        }
        if (Store.askMode(this) && choice?.save == false) return // personal: no warning
        if (!nativeFound && talked >= 20 && Store.autoSync(this) && !serviceOff) {
            Store.setLong(this, "missed_count", Store.long(this, "missed_count") + 1)
            Store.log(this, "No recording found for a ${talked}s call")
            alert("No recording found for this call",
                if (DeviceHelper.needsPhoneRecorder()) "Turn on your phone's automatic call recording. Open FollowFK → Setup." else "Open FollowFK and check Setup.")
        }
    }

    /** Our own recording: uploaded, thrown away, or kept in the app until the user has chosen. */
    private fun queueOwn(f: File, dur: Int, started: Long, voip: Boolean = false, choice: Boolean? = null) {
        if (!f.exists() || f.length() < 4000L) { f.delete(); return }
        val ended = started + dur * 1000L
        // WhatsApp calls are not in the phone's call log: the AI takes the name from the conversation
        val (nh, ph) = if (voip) "" to "" else Recordings.whoWasIt(this, f.name, ended, dur)
        val item = Store.Item("own_${f.name}_${f.length()}", f.absolutePath, f.name, f.length(), ended, dur, "mic", nh, ph, 0, 0, "", true)
        when {
            !Store.askMode(this) || choice == true -> Store.enqueue(this, item)
            choice == false -> { f.delete(); return }
            else -> { Store.addPending(this, item); askPending() }
        }
        scope.launch { cycle(heartbeat = false) }
    }

    /** SIM calls: FollowFK records by itself when switched on, or when this phone has no recorder of its own. */
    private fun recordsItself() = Store.micFallback(this) ||
        (DeviceHelper.needsPhoneRecorder() && !Store.flag(this, "native_seen") && CallAccessService.enabled(this))

    /** Recordings left behind when Android stopped the app in the middle of a call. */
    private fun dropLostFiles() {
        val used = (Store.queue(this) + Store.pending(this)).map { it.path }.toSet()
        File(filesDir, "own_calls").listFiles()?.forEach {
            if (it.absolutePath !in used && it != micFile && System.currentTimeMillis() - it.lastModified() > 3 * 86_400_000L) it.delete()
        }
    }

    // ------------------------------------------------------------------ ask: Save or Personal
    private fun pi(action: String, code: Int, fill: (Intent) -> Unit): PendingIntent {
        val i = Intent(this, CallSyncService::class.java).setAction(action)
        fill(i)
        return PendingIntent.getService(this, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun callNotifId(start: Long) = 10_000 + (start / 1000L % 5_000L).toInt()
    private fun length(sec: Int) = if (sec >= 60) "${sec / 60} min" else "$sec sec"

    /** The call is over: Save to CRM or Personal? */
    private fun askAfterCall(start: Long, who: String, sec: Int) {
        val code = (start / 1000L % 100_000L).toInt()
        val body = "Save to CRM: notes and follow-up are made, then the recording is deleted from this phone.\nPersonal: nothing is uploaded."
        val n = NotificationCompat.Builder(this, CH_ASK)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Call ended: ${who.ifBlank { "Unknown number" }} (${length(sec)})")
            .setContentText("Save to CRM or Personal?")
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(false)
            .addAction(android.R.drawable.ic_btn_speak_now, "Save to CRM", pi(ACTION_CALL_SAVE, 200_000 + code) { it.putExtra(EXTRA_START, start) })
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Personal", pi(ACTION_CALL_SKIP, 300_000 + code) { it.putExtra(EXTRA_START, start) })
            .build()
        try { getSystemService(NotificationManager::class.java).notify(callNotifId(start), n) }
        catch (e: Exception) { android.util.Log.w("FollowFK", "ask failed: $e") }
    }

    /** Only silence is recorded: one tap by the user lets Android open the microphone. */
    private fun askMicStart() {
        val n = NotificationCompat.Builder(this, CH_ASK)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("This call is not being recorded")
            .setContentText("Tap \"Start recording\" and keep the speaker on.")
            .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true)
            .addAction(android.R.drawable.ic_btn_speak_now, "Start recording", pi(ACTION_REC_RETRY, 21) {})
            .build()
        try { getSystemService(NotificationManager::class.java).notify(ASK_ID, n) } catch (_: Exception) {}
    }

    private fun retryMic() {
        getSystemService(NotificationManager::class.java).cancel(ASK_ID)
        val sim = lastState == TelephonyManager.CALL_STATE_OFFHOOK
        if (manualRecording || (!sim && !voipOn)) return
        stopMicKeep()?.first?.delete()
        startMic(manual = false, voip = !sim)
        micAsked = true // asked once per call
        if (!sim) voipMic = micRec != null
    }

    private fun answerCall(start: Long, save: Boolean) {
        if (start <= 0L) return
        Store.decide(this, start, save)
        val nm = getSystemService(NotificationManager::class.java)
        nm.cancel(callNotifId(start))
        Store.log(this, if (save) "Call: Save to CRM" else "Call: Personal (not uploaded)")
        // a recording of this call may already be waiting
        Store.pending(this).filter { Store.callOf(this, it)?.start == start }.forEach {
            Store.answerPending(this, it.key, save); nm.cancel(fileNotifId(it.key))
        }
        scope.launch { cycle(heartbeat = false) }
        sendBroadcast(Intent(BROADCAST).setPackage(packageName))
    }

    private fun fileNotifId(key: String) = 6000 + Math.abs(key.hashCode() % 3000)

    /** One notification per recording that still needs Save / Personal. */
    private fun askPending() {
        Store.dropOldPending(this)
        val nm = getSystemService(NotificationManager::class.java)
        for (it in Store.pending(this)) {
            if (Store.isSeen(this, "ask:${it.key}")) continue
            Store.markSeen(this, "ask:${it.key}")
            if (Store.callOf(this, it) != null) continue // already asked when the call ended
            val id = fileNotifId(it.key)
            val who = listOf(it.nameHint, it.phoneHint).filter { s -> s.isNotBlank() }.joinToString(" · ").ifBlank { if (it.name.startsWith("wa_")) "WhatsApp call" else "Call" }
            val time = SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date(it.modified))
            val n = NotificationCompat.Builder(this, CH_ASK)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("$who (${length(it.durationSec)}, $time)")
                .setContentText("Save to CRM or Personal?")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .addAction(android.R.drawable.ic_btn_speak_now, "Save to CRM", pi(ACTION_FILE_SAVE, id) { i -> i.putExtra(EXTRA_KEY, it.key) })
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Personal", pi(ACTION_FILE_SKIP, id + 3000) { i -> i.putExtra(EXTRA_KEY, it.key) })
                .build()
            try { nm.notify(id, n) } catch (_: Exception) {}
        }
    }

    private fun answerFile(key: String, save: Boolean) {
        if (key.isBlank()) return
        getSystemService(NotificationManager::class.java).cancel(fileNotifId(key))
        val it = Store.answerPending(this, key, save) ?: return
        Store.callOf(this, it)?.let { c -> Store.decide(this, c.start, save); getSystemService(NotificationManager::class.java).cancel(callNotifId(c.start)) }
        Store.log(this, (if (save) "Save to CRM: " else "Personal, not uploaded: ") + it.nameHint.ifBlank { it.phoneHint.ifBlank { it.name } })
        if (save) scope.launch { cycle(heartbeat = false) }
        sendBroadcast(Intent(BROADCAST).setPackage(packageName))
    }

    // ------------------------------------------------------------------ WhatsApp / internet calls
    /** Android puts the audio in "communication" mode during WhatsApp / Meet / Messenger calls. */
    private suspend fun watchVoip() {
        val am = getSystemService(AudioManager::class.java)
        var on = 0; var off = 0
        var lastMode = -99
        android.util.Log.i("FollowFK", "watchVoip started")
        while (scope.isActive) {
            delay(1500L)
            try {
                // Communication mode, or (when another app's ringtone briefly resets the mode) a voice-call player still playing
                val mode = am.mode
                val voicePlayer = am.activePlaybackConfigurations.any {
                    it.audioAttributes.usage == android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION
                }
                val commMode = mode == AudioManager.MODE_IN_COMMUNICATION || (voipOn && voicePlayer)
                if (mode != lastMode) { android.util.Log.i("FollowFK", "audio mode=$mode voicePlayer=$voicePlayer sim=$lastState crm=${CrmActivity.visible} manual=$manualRecording"); lastMode = mode }
                val inCall = commMode && lastState == TelephonyManager.CALL_STATE_IDLE &&
                    (!CrmActivity.visible || voicePlayer) && !manualRecording   // CRM's own web recorder also uses this mode, but plays no call audio
                if (inCall) { on++; off = 0 } else { off++; on = 0 }
                // recording, but nothing except silence for 9 seconds: ask the user for one tap
                micRec?.let { mr ->
                    if (!manualRecording && !micHeard) {
                        if ((try { mr.maxAmplitude } catch (_: Exception) { 1 }) > 0) micHeard = true
                        else if (!micAsked && System.currentTimeMillis() - micStart > 9_000L) { micAsked = true; askMicStart() }
                    }
                }
                if (!voipOn && on >= 2) {
                    voipOn = true
                    voipStart = System.currentTimeMillis() - 3000L
                    android.util.Log.i("FollowFK", "WhatsApp/internet call detected; off=$serviceOff autoSync=${Store.autoSync(this)} ask=${Store.askMode(this)}")
                    if (serviceOff || !Store.autoSync(this)) continue
                    // recording starts with the call; the question comes when it ends
                    if (CallAccessService.enabled(this) || Build.VERSION.SDK_INT <= 28) {
                        startMic(manual = false, voip = true); voipMic = micRec != null
                        if (!voipMic) { micAsked = true; askMicStart() }
                    } else if (System.currentTimeMillis() - Store.long(this, "voip_told") > 86_400_000L) {
                        Store.setLong(this, "voip_told", System.currentTimeMillis())
                        alert("WhatsApp calls are not recorded yet", "One setting is needed: open FollowFK → Setup → turn on \"WhatsApp calls\".")
                    }
                } else if (voipOn && off >= 3) {
                    voipOn = false
                    android.util.Log.i("FollowFK", "WhatsApp/internet call ended; recorded=$voipMic")
                    val start = voipStart
                    // shown in the CRM, so a call that was not recorded can be explained
                    val why = when {
                        serviceOff || !Store.autoSync(this) -> "recording was off"
                        voipMic && micHeard -> "recorded"
                        voipMic -> "only silence"
                        !CallAccessService.enabled(this) && Build.VERSION.SDK_INT > 28 -> "setting is off"
                        else -> "microphone did not start"
                    }
                    Store.setStr(this, "wa_last", why)
                    Store.log(this, "WhatsApp call: $why")
                    lastBeat = 0L
                    getSystemService(NotificationManager::class.java).cancel(ASK_ID)
                    if (voipMic) {
                        voipMic = false
                        val own = stopMicKeep()
                        if (own != null) {
                            if (own.second >= 10) queueOwn(own.first, own.second, start, voip = true)
                            else own.first.delete()
                        }
                        sendBroadcast(Intent(BROADCAST).setPackage(packageName))
                    }
                }
            } catch (e: Exception) { android.util.Log.w("FollowFK", "watchVoip: $e") }
        }
    }

    // ------------------------------------------------------------------ own mic recording
    private fun startMic(manual: Boolean, voip: Boolean = false) {
        if (!DeviceHelper.granted(this, Manifest.permission.RECORD_AUDIO) || micRec != null) return
        micHeard = false; micAsked = false
        val dir = File(filesDir, "own_calls").apply { mkdirs() }
        val f = File(dir, "${if (manual) "manual" else if (voip) "wa_call" else "call"}_${System.currentTimeMillis()}.m4a")
        val sources = if (manual) listOf(MediaRecorder.AudioSource.MIC)
        else if (voip) listOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.CAMCORDER)
        else if (Build.VERSION.SDK_INT <= 28) listOf(MediaRecorder.AudioSource.VOICE_CALL, MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC)
        else listOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC)
        for (src in sources) {
            try {
                goForeground(if (manual) "Recording… (tap Stop to finish)" else if (voip) "Recording WhatsApp call. Keep the speaker on." else "Recording call. Keep the speaker on.", mic = true)
                val mr = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else @Suppress("DEPRECATION") MediaRecorder()
                mr.setAudioSource(src)
                mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                mr.setAudioEncodingBitRate(48000)
                mr.setAudioSamplingRate(44100)
                mr.setOutputFile(f.absolutePath)
                mr.prepare()
                mr.start()
                micRec = mr; micFile = f; micStart = System.currentTimeMillis()
                manualRecording = manual
                sendBroadcast(Intent(BROADCAST).setPackage(packageName))
                return
            } catch (_: Exception) {
                try { micRec?.release() } catch (_: Exception) {}
                micRec = null
            }
        }
        goForeground("Microphone recording could not start")
        Store.log(this, "Microphone recording could not start")
    }

    /** Stops the mic and returns the file (for calls). */
    private fun stopMicKeep(): Pair<File, Int>? {
        val mr = micRec ?: return null
        val f = micFile
        val dur = ((System.currentTimeMillis() - micStart) / 1000L).toInt()
        try { mr.stop() } catch (_: Exception) {}
        try { mr.release() } catch (_: Exception) {}
        micRec = null; micFile = null
        goForeground("Ready for calls")
        return if (f != null) f to dur else null
    }

    private fun stopMic(manual: Boolean, discard: Boolean = false) {
        val res = stopMicKeep()
        manualRecording = false
        sendBroadcast(Intent(BROADCAST).setPackage(packageName))
        if (res == null) return
        if (discard) { res.first.delete(); return }
        if (manual) {
            val (nh, ph) = Recordings.whoWasIt(this, res.first.name, System.currentTimeMillis(), res.second)
            Store.enqueue(this, Store.Item("own_${res.first.name}_${res.first.length()}", res.first.absolutePath, res.first.name,
                res.first.length(), System.currentTimeMillis(), res.second, "mic", nh, ph, 0, 0, "", true))
            scope.launch { cycle(heartbeat = false) }
        }
    }

    // ------------------------------------------------------------------ notifications
    private fun channels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_STATUS, "FollowFK status", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel(CH_ALERT, "FollowFK alerts", NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(CH_REMIND, "Follow-up reminders", NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(CH_ASK, "Call: save or personal", NotificationManager.IMPORTANCE_HIGH))
    }

    private fun goForeground(text: String, mic: Boolean = false) {
        val n = build(text)
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                val type = if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                startForeground(NOTIF_ID, n, type)
            } else startForeground(NOTIF_ID, n)
        } catch (_: Exception) {
            try { if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(NOTIF_ID, n) } catch (_: Exception) {}
        }
    }

    private fun status(text: String) {
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, build(text))
    }

    private fun build(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val toggle = PendingIntent.getService(this, 1, Intent(this, CallSyncService::class.java).setAction(ACTION_TOGGLE_REC), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CH_STATUS)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(if (manualRecording) "Recording in progress" else "FollowFK")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_btn_speak_now, if (manualRecording) "Stop & save" else "Record now", toggle)
            .build()
    }

    private fun alert(title: String, text: String, setup: Boolean = false) {
        val open = PendingIntent.getActivity(this, if (setup) 3 else 2, Intent(this, MainActivity::class.java).putExtra(MainActivity.EXTRA_SETUP, setup), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(this, CH_ALERT)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true).setContentIntent(open).build()
        try { getSystemService(NotificationManager::class.java).notify(4402, n) } catch (_: Exception) {}
    }
}
