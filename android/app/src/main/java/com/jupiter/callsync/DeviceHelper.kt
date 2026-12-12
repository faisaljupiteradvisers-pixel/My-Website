package com.jupiter.callsync

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import android.telecom.TelecomManager
import androidx.core.content.ContextCompat
import java.io.File

/** Phone-specific setup: permissions, battery, autostart, call recorder folders. */
object DeviceHelper {

    val mfg: String get() = Build.MANUFACTURER.lowercase()

    fun label(): String = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}"
    fun osLabel(): String = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})"

    /** Runtime permissions this Android version needs. */
    fun permissions(): Array<String> {
        val p = mutableListOf(
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= 33) {
            p.add(Manifest.permission.POST_NOTIFICATIONS)
            p.add(Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            p.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        return p.toTypedArray()
    }

    fun granted(ctx: Context, perm: String) =
        ContextCompat.checkSelfPermission(ctx, perm) == PackageManager.PERMISSION_GRANTED

    fun missingPermissions(ctx: Context): List<String> = permissions().filter { !granted(ctx, it) }

    fun hasAllFilesAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= 30) Environment.isExternalStorageManager() else true

    fun openAllFilesAccess(ctx: Context) {
        if (Build.VERSION.SDK_INT < 30) return
        try {
            ctx.startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            ctx.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    fun batteryUnrestricted(ctx: Context): Boolean =
        (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(ctx.packageName)

    fun requestBattery(ctx: Context) {
        try {
            ctx.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) { openAppDetails(ctx) }
    }

    /** Does this brand have its own "autostart / background" switch that kills apps? */
    fun hasAutostartScreen(): Boolean = listOf("xiaomi", "redmi", "poco", "oppo", "realme", "oneplus", "vivo", "iqoo", "tecno", "infinix", "itel", "huawei", "honor", "samsung").any { mfg.contains(it) }

    fun autostartHelp(): String = when {
        mfg.contains("xiaomi") || mfg.contains("redmi") || mfg.contains("poco") -> "Autostart ON karein, phir Battery saver → No restrictions."
        mfg.contains("oppo") || mfg.contains("realme") || mfg.contains("oneplus") -> "Auto launch ON karein, aur Battery → Allow background activity."
        mfg.contains("vivo") || mfg.contains("iqoo") -> "Background / Autostart ON karein, aur High background power usage allow karein."
        mfg.contains("tecno") || mfg.contains("infinix") || mfg.contains("itel") -> "Phone Master → Auto-start ON karein, aur App launch → Manage manually (sab ON)."
        mfg.contains("huawei") || mfg.contains("honor") -> "App launch → Manage manually → Auto-launch, Secondary launch, Run in background ON."
        mfg.contains("samsung") -> "Battery → Background usage limits → Never sleeping apps mein FollowFK add karein."
        else -> "App info → Battery → Unrestricted karein."
    }

    fun openAutostart(ctx: Context) {
        Store.setFlag(ctx, "autostart_opened")
        val c = mutableListOf<Intent>()
        when {
            mfg.contains("xiaomi") || mfg.contains("redmi") || mfg.contains("poco") ->
                c.add(Intent().setComponent(ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")))
            mfg.contains("oppo") || mfg.contains("realme") || mfg.contains("oneplus") -> {
                c.add(Intent().setComponent(ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")))
                c.add(Intent().setComponent(ComponentName("com.oplus.safecenter", "com.oplus.safecenter.startupapp.StartupAppListActivity")))
                c.add(Intent().setComponent(ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity")))
            }
            mfg.contains("vivo") || mfg.contains("iqoo") -> {
                c.add(Intent().setComponent(ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity")))
                c.add(Intent().setComponent(ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")))
            }
            mfg.contains("tecno") || mfg.contains("infinix") || mfg.contains("itel") ->
                c.add(Intent().setComponent(ComponentName("com.transsion.phonemaster", "com.cyin.himgr.autostart.AutoStartActivity")))
            mfg.contains("huawei") || mfg.contains("honor") ->
                c.add(Intent().setComponent(ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")))
            mfg.contains("samsung") ->
                c.add(Intent().setComponent(ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")))
        }
        for (i in c) {
            try {
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                if (ctx.packageManager.resolveActivity(i, PackageManager.MATCH_DEFAULT_ONLY) != null) { ctx.startActivity(i); return }
            } catch (_: Exception) {}
        }
        openAppDetails(ctx)
    }

    fun openAppDetails(ctx: Context) {
        ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** Since Android 10 apps may not record calls themselves: the phone's own recorder must be ON. */
    fun needsPhoneRecorder(): Boolean = Build.VERSION.SDK_INT >= 29

    fun phoneRecorderHelp(): String = when {
        mfg.contains("samsung") -> "Phone app → ⋮ → Settings → Record calls → Auto record calls ON (All calls)."
        mfg.contains("xiaomi") || mfg.contains("redmi") || mfg.contains("poco") -> "Phone app → Settings → Call recording → Record calls automatically ON (All numbers)."
        mfg.contains("oppo") || mfg.contains("realme") || mfg.contains("oneplus") -> "Phone app → Settings → Call recording → Auto record → All calls."
        mfg.contains("vivo") || mfg.contains("iqoo") -> "Phone app → Settings → Call recording → Auto record all calls ON."
        mfg.contains("tecno") || mfg.contains("infinix") || mfg.contains("itel") -> "Phone app → Settings → Call recording → Auto call recording → All calls."
        mfg.contains("huawei") || mfg.contains("honor") -> "Phone app → ⋮ → Settings → Auto-record calls ON."
        mfg.contains("google") -> "Phone app → Settings → Call recording → Always record → All numbers (jahan available ho)."
        else -> "Phone (dialer) app → Settings → Call recording → Auto record → All calls."
    }

    /** Opens the dialer's settings, where the call recording switch is. */
    fun openPhoneRecorderSettings(ctx: Context) {
        Store.setFlag(ctx, "recorder_opened")
        val tries = mutableListOf<Intent>()
        if (mfg.contains("samsung")) tries.add(Intent().setComponent(ComponentName("com.samsung.android.dialer", "com.samsung.android.dialer.callsettings.CallSettingsActivity")))
        if (mfg.contains("xiaomi") || mfg.contains("redmi") || mfg.contains("poco")) tries.add(Intent().setComponent(ComponentName("com.android.phone", "com.android.phone.settings.CallRecordSetting")))
        tries.add(Intent(TelecomManager.ACTION_SHOW_CALL_SETTINGS))
        tries.add(Intent(Intent.ACTION_DIAL))
        for (i in tries) {
            try {
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                if (ctx.packageManager.resolveActivity(i, 0) != null) { ctx.startActivity(i); return }
            } catch (_: Exception) {}
        }
    }

    // ---------- call recorder folders ----------
    private var cachedFolders: List<File> = emptyList()
    private var cachedAt = 0L

    /** Known call-recording folders of Samsung, Xiaomi, Oppo/Realme, Vivo, Tecno/Infinix, Huawei, Google + common recorder apps. */
    fun recordingFolders(force: Boolean = false): List<File> {
        if (!force && System.currentTimeMillis() - cachedAt < 30 * 60_000L && cachedFolders.isNotEmpty()) return cachedFolders
        val root = Environment.getExternalStorageDirectory()
        val rel = listOf(
            "Recordings/Call", "Recordings/Call recordings", "Recordings/Call Recordings", "Recordings/Record/Call",
            "Record/Call", "Record/PhoneRecord", "MIUI/sound_recorder/call_rec", "Sounds/CallRecord",
            "Music/Recordings/Call Recordings", "Music/CallRecord", "Call", "CallRecord", "CallRecordings",
            "PhoneRecord", "Recorder/Call", "Audio/Call", "Android/media/com.google.android.dialer/CallRecordings",
            "Android/media/com.samsung.android.dialer", "Android/media/com.android.soundrecorder",
            "CubeCallRecorder/All", "ACRCalls", "Recordings"
        )
        val found = LinkedHashSet<File>()
        rel.map { File(root, it) }.filter { it.isDirectory }.forEach { found.add(it) }
        val keys = listOf("callrec", "call_rec", "call rec", "callrecord", "phonerecord", "call recordings", "cubecall", "acrcalls")
        fun walk(dir: File, depth: Int) {
            if (depth > 4) return
            val kids = try { dir.listFiles() } catch (_: Exception) { null } ?: return
            for (c in kids) {
                if (!c.isDirectory || c.name.startsWith(".")) continue
                val low = c.absolutePath.lowercase()
                if (depth == 1 && c.name.equals("Android", true)) { val media = File(c, "media"); if (media.isDirectory) walk(media, 2); continue }
                if (keys.any { low.contains(it) }) found.add(c)
                walk(c, depth + 1)
            }
        }
        try { walk(root, 1) } catch (_: Exception) {}
        cachedFolders = found.toList()
        cachedAt = System.currentTimeMillis()
        return cachedFolders
    }
}
