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
            serviceOff -> "FollowFK admin ne band kiya hai" to false
            manualRecording -> "Recording chal rahi hai" to true
            DeviceHelper.missingPermissions(ctx).isNotEmpty() -> "Recorder setup adhoora hai: yahan dabayein" to false
            !Store.autoSync(ctx) -> "Auto upload band hai: yahan dabayein" to false
            Store.queue(ctx).isNotEmpty() -> "Recorder ON · ${Store.queue(ctx).size} recording upload baqi" to true
            Store.askMode(ctx) && Store.pending(ctx).isNotEmpty() -> "${Store.pending(ctx).size} call: Save ya Personal chunein (notification)" to true
            Store.askMode(ctx) -> "Recorder ON · har call par poochega: Save / Personal" to true
            else -> "Call recorder ON · har call khud CRM mein" to true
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
    // WhatsApp / internet calls (seen as the phone's audio mode "in communication")
    @Volatile private var voipOn = false
    @Volatile private var voipStart = 0L
    @Volatile private var voipMic = false

    override fun onCreate() {
        super.onCreate()
        running = true
        channels()
        goForeground("Calls ka intezar…")
        watchCalls()
        scope.launch { watchVoip() }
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
            if (heartbeat) checkConfig()
            if (serviceOff) { status("FollowFK abhi band hai (admin)"); return@withLock }
            if (Store.autoSync(this)) Recordings.scan(this)
            val sent = Recordings.flush(this)
            val left = Store.queue(this).size
            status(when {
                left > 0 -> "$left recording upload ke liye baqi (internet aate hi jayegi)"
                sent > 0 -> "$sent recording cloud par bhej di"
                Store.askMode(this) -> "Tayyar: call aate hi poochega: Save to CRM / Personal"
                else -> "Tayyar: har call ki recording khud CRM mein jayegi"
            })
            if (heartbeat || sent > 0) beat()
            remindDue()
            askPending()
        } catch (_: Exception) {
        } finally {
            if (wl.isHeld) try { wl.release() } catch (_: Exception) {}
            sendBroadcast(Intent(BROADCAST).setPackage(packageName))
        }
    }

    private fun checkConfig() {
        val cfg = Cloud.appConfig() ?: return
        serviceOff = !cfg.serviceEnabled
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
            if (Store.askMode(this)) { if (!serviceOff && Store.autoSync(this)) askDuringCall(callStart) }
            else if (Store.micFallback(this) && !serviceOff && !manualRecording) startMic(manual = false)
        }
        if (state == TelephonyManager.CALL_STATE_IDLE && lastState == TelephonyManager.CALL_STATE_OFFHOOK) {
            val started = callStart
            val talked = (System.currentTimeMillis() - started) / 1000L
            Store.endCall(this, started, System.currentTimeMillis())
            // unanswered: the question moves to the recording itself once it is found
            getSystemService(NotificationManager::class.java).cancel(ASK_ID)
            val own = if (!manualRecording) stopMicKeep() else null
            scope.launch {
                delay(8_000L)
                cycle(heartbeat = false)
                delay(150_000L) // phone recorders sometimes save late
                cycle(heartbeat = false)
                afterCall(started, talked, own)
            }
        }
        lastState = state
    }

    /** Uses our own mic file only when the phone's recorder did not save this call. */
    private fun afterCall(started: Long, talked: Long, own: Pair<File, Int>?) {
        val nativeFound = Store.long(this, "last_native_at") >= started - 60_000L
        if (own != null) {
            if (nativeFound) own.first.delete()
            else queueOwn(own.first, own.second, started)
            return
        }
        val choice = Store.decisions(this).firstOrNull { it.start == started }
        if (Store.askMode(this) && choice?.save != true) return // personal / not chosen: no warning
        if (!nativeFound && talked >= 20 && Store.autoSync(this) && !serviceOff) {
            Store.setLong(this, "missed_count", Store.long(this, "missed_count") + 1)
            Store.log(this, "Call (${talked}s) ki recording nahi mili")
            alert("Is call ki recording nahi mili",
                if (DeviceHelper.needsPhoneRecorder()) "Phone ki auto call recording ON karein. FollowFK kholen → Setup." else "FollowFK kholen aur Setup check karein.")
        }
    }

    private fun queueOwn(f: File, dur: Int, started: Long, voip: Boolean = false) {
        if (!f.exists() || f.length() < 4000L) { f.delete(); return }
        // WhatsApp calls are not in the phone's call log: the AI takes the name from the conversation
        val (nh, ph) = if (voip) "" to "" else Recordings.whoWasIt(this, f.name, System.currentTimeMillis(), dur)
        Store.enqueue(this, Store.Item("own_${f.name}_${f.length()}", f.absolutePath, f.name, f.length(), started + dur * 1000L,
            dur, "mic", nh, ph, 0, 0, "", true))
        scope.launch { cycle(heartbeat = false) }
    }

    // ------------------------------------------------------------------ ask: Save or Personal
    private fun pi(action: String, code: Int, fill: (Intent) -> Unit): PendingIntent {
        val i = Intent(this, CallSyncService::class.java).setAction(action)
        fill(i)
        return PendingIntent.getService(this, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** Pops up on top of the call screen: Save to CRM / Personal. */
    private fun askDuringCall(start: Long, voip: Boolean = false) {
        val code = (start / 1000L % 100_000L).toInt()
        val body = if (voip) "Save: abhi se recording shuru (speaker ON rakhein taake client ki awaaz bhi aaye). Personal: kuch record nahi hoga."
                   else "Save: recording se notes aur follow-up banenge.\nPersonal: kuch upload nahi hoga."
        val n = NotificationCompat.Builder(this, CH_ASK)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(if (voip) "WhatsApp call: CRM mein save karein?" else "Ye call CRM mein save karein?")
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true).setAutoCancel(false)
            .addAction(android.R.drawable.ic_btn_speak_now, "Save to CRM", pi(ACTION_CALL_SAVE, 20_000 + code) { it.putExtra(EXTRA_START, start) })
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Personal", pi(ACTION_CALL_SKIP, 30_000 + code) { it.putExtra(EXTRA_START, start) })
            .build()
        try { getSystemService(NotificationManager::class.java).notify(ASK_ID, n); android.util.Log.i("FollowFK", "ask shown voip=$voip") }
        catch (e: Exception) { android.util.Log.w("FollowFK", "ask failed: $e") }
    }

    private fun answerCall(start: Long, save: Boolean) {
        if (start <= 0L) return
        Store.decide(this, start, save)
        val nm = getSystemService(NotificationManager::class.java)
        val voip = voipOn && voipStart == start
        val live = voip || (lastState == TelephonyManager.CALL_STATE_OFFHOOK && callStart == start)
        if (save) {
            Store.log(this, if (voip) "WhatsApp call: Save to CRM" else "Call: Save to CRM")
            // WhatsApp call, or no phone recorder on this phone: record with the mic from now on
            if (voip && micRec == null && !manualRecording) { startMic(manual = false, voip = true); voipMic = micRec != null }
            else if (live && Store.micFallback(this) && !manualRecording && micRec == null) startMic(manual = false)
            if (voip && !CallAccessService.enabled(this)) alert("WhatsApp call ki awaaz ke liye 1 setting", "FollowFK kholen → Setup → \"WhatsApp calls\" ON karein. Is ke baghair Android mic ki jagah khamoshi deta hai.")
            if (live) nm.notify(ASK_ID, NotificationCompat.Builder(this, CH_ASK)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle(if (voip) "Recording chal rahi hai ✓" else "Save ho jayegi ✓")
                .setContentText(if (voip) "Speaker ON rakhein taake client ki awaaz bhi record ho." else "Call khatam hote hi recording CRM mein jayegi.")
                .setPriority(NotificationCompat.PRIORITY_LOW).setTimeoutAfter(8_000L).setAutoCancel(true).build())
            else nm.cancel(ASK_ID)
        } else {
            Store.log(this, "Call: Personal (upload nahi hogi)")
            if (live && micRec != null && !manualRecording) { stopMic(manual = false, discard = true); voipMic = false }
            nm.cancel(ASK_ID)
        }
        // a recording of this call may already be waiting
        Store.pending(this).filter { Store.decisionFor(this, it.modified, it.durationSec)?.start == start }.forEach {
            Store.answerPending(this, it.key, save); nm.cancel(fileNotifId(it.key))
        }
        scope.launch { cycle(heartbeat = false) }
    }

    private fun fileNotifId(key: String) = 6000 + Math.abs(key.hashCode() % 3000)

    /** One notification per recording that still needs Save / Personal. */
    private fun askPending() {
        Store.dropOldPending(this)
        val nm = getSystemService(NotificationManager::class.java)
        for (it in Store.pending(this)) {
            if (Store.isSeen(this, "ask:${it.key}")) continue
            Store.markSeen(this, "ask:${it.key}")
            val id = fileNotifId(it.key)
            val who = listOf(it.nameHint, it.phoneHint).filter { s -> s.isNotBlank() }.joinToString(" · ").ifBlank { "Call" }
            val mins = if (it.durationSec >= 60) "${it.durationSec / 60} min" else "${it.durationSec} sec"
            val time = SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date(it.modified))
            val n = NotificationCompat.Builder(this, CH_ASK)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("$who ($mins, $time)")
                .setContentText("Is call ke notes CRM mein banayein?")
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
        Store.log(this, (if (save) "Save to CRM: " else "Personal, upload nahi ki: ") + it.nameHint.ifBlank { it.phoneHint.ifBlank { it.name } })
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
                if (!voipOn && on >= 2) {
                    voipOn = true
                    voipStart = System.currentTimeMillis() - 3000L
                    android.util.Log.i("FollowFK", "WhatsApp/internet call detected; off=$serviceOff autoSync=${Store.autoSync(this)} ask=${Store.askMode(this)}")
                    if (serviceOff || !Store.autoSync(this)) continue
                    if (Store.askMode(this)) askDuringCall(voipStart, voip = true)
                    else if (CallAccessService.enabled(this)) { startMic(manual = false, voip = true); voipMic = micRec != null }
                } else if (voipOn && off >= 3) {
                    voipOn = false
                    android.util.Log.i("FollowFK", "WhatsApp/internet call ended; recorded=$voipMic")
                    val start = voipStart
                    Store.endCall(this, start, System.currentTimeMillis())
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
        val dir = File(filesDir, "own_calls").apply { mkdirs() }
        val f = File(dir, "${if (manual) "manual" else "call"}_${System.currentTimeMillis()}.m4a")
        val sources = if (manual) listOf(MediaRecorder.AudioSource.MIC)
        else if (voip) listOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.CAMCORDER)
        else if (Build.VERSION.SDK_INT <= 28) listOf(MediaRecorder.AudioSource.VOICE_CALL, MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC)
        else listOf(MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC)
        for (src in sources) {
            try {
                goForeground(if (manual) "Recording… (Stop dabayen)" else if (voip) "WhatsApp call record ho rahi hai" else "Call record ho rahi hai", mic = true)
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
        goForeground("Mic recording shuru nahi ho saki")
        Store.log(this, "Mic recording shuru nahi ho saki")
    }

    /** Stops the mic and returns the file (for calls). */
    private fun stopMicKeep(): Pair<File, Int>? {
        val mr = micRec ?: return null
        val f = micFile
        val dur = ((System.currentTimeMillis() - micStart) / 1000L).toInt()
        try { mr.stop() } catch (_: Exception) {}
        try { mr.release() } catch (_: Exception) {}
        micRec = null; micFile = null
        goForeground("Tayyar")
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
            .setContentTitle(if (manualRecording) "Recording chal rahi hai" else "FollowFK CallSync")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_btn_speak_now, if (manualRecording) "Stop & save" else "Record now", toggle)
            .build()
    }

    /** Follow-up reminders on the phone (the CRM screen inside the app cannot show web notifications). */
    private fun remindDue() {
        if (!Store.remindersOn(this)) return
        val due = try { Cloud.dueFollowUps(this) } catch (_: Exception) { return }
        for (c in due) {
            val key = "${c.id}@${c.at}"
            if (Store.isSeen(this, "rem:$key")) continue
            Store.markSeen(this, "rem:$key")
            val name = c.name.ifBlank { c.phone }
            val title = if (c.office) "Office visit: $name" else "Follow-up: $name"
            val text = listOf(c.phone, c.notes.take(160)).filter { it.isNotBlank() }.joinToString("\n")
            val nid = 5000 + (c.id % 4000).toInt()
            val open = PendingIntent.getActivity(this, nid, Intent(this, CrmActivity::class.java)
                .putExtra(CrmActivity.EXTRA_URL, Cloud.WEB_APP + "/#/client/${c.id}").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val b = NotificationCompat.Builder(this, CH_REMIND)
                .setSmallIcon(android.R.drawable.ic_popup_reminder)
                .setContentTitle(title).setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setAutoCancel(true).setContentIntent(open)
            val digits = c.phone.filter { it.isDigit() }
            if (digits.length >= 10) {
                val wa = android.net.Uri.parse("https://wa.me/$digits" + if (c.message.isNotBlank()) "?text=" + android.net.Uri.encode(c.message) else "")
                b.addAction(android.R.drawable.ic_menu_send, "WhatsApp", PendingIntent.getActivity(this, nid + 1,
                    Intent(Intent.ACTION_VIEW, wa).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                b.addAction(android.R.drawable.ic_menu_call, "Call", PendingIntent.getActivity(this, nid + 2,
                    Intent(Intent.ACTION_DIAL, android.net.Uri.parse("tel:${c.phone}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            }
            try { getSystemService(NotificationManager::class.java).notify(nid, b.build()) } catch (_: Exception) {}
        }
    }

    private fun alert(title: String, text: String) {
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(this, CH_ALERT)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle(title).setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true).setContentIntent(open).build()
        try { getSystemService(NotificationManager::class.java).notify(4402, n) } catch (_: Exception) {}
    }
}
