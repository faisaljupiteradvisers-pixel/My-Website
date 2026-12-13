package com.jupiter.callsync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.app.ActivityCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream

/** Login + setup checklist + status. All work happens in CallSyncService. */
class MainActivity : AppCompatActivity() {

    private val ui = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var root: LinearLayout
    private var account: Cloud.Account? = null
    private var jobs: List<Cloud.JobInfo> = emptyList()

    // colours
    private val ink = Color.parseColor("#1B1B1A")
    private val muted = Color.parseColor("#6C6B66")
    private val primary = Color.parseColor("#4F46E5")
    private val green = Color.parseColor("#217A4F")
    private val amber = Color.parseColor("#A05A06")
    private val red = Color.parseColor("#C23A2E")
    private val bg = Color.parseColor("#F6F6FB")

    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        CallSyncService.start(this)
        render()
    }
    private val pickAudio = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> if (uri != null) importAudio(uri) }

    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context?, i: Intent?) = render()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val scroll = ScrollView(this).apply { setBackgroundColor(bg); isFillViewport = true }
        root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(22), dp(18), dp(36)) }
        scroll.addView(root)
        setContentView(scroll)
        handleShare(intent)
        // Logged in and set up: the app opens straight into the CRM (this screen stays the recorder setup).
        if (Store.loggedIn(this) && intent?.action != Intent.ACTION_SEND && !intent.getBooleanExtra(EXTRA_SETUP, false)
            && DeviceHelper.missingPermissions(this).isEmpty()) openCrm()
    }

    private fun openCrm(url: String? = null) {
        startActivity(Intent(this, CrmActivity::class.java).apply { if (url != null) putExtra(CrmActivity.EXTRA_URL, url) })
        if (!intent.getBooleanExtra(EXTRA_SETUP, false)) finish()
    }

    companion object { const val EXTRA_SETUP = "setup" }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); handleShare(intent) }

    override fun onResume() {
        super.onResume()
        val f = IntentFilter(CallSyncService.BROADCAST)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(statusReceiver, f, Context.RECEIVER_NOT_EXPORTED)
        else @Suppress("UnspecifiedRegisterReceiverFlag") registerReceiver(statusReceiver, f)
        if (Store.loggedIn(this)) { CallSyncService.start(this); refreshFromCloud() }
        render()
    }

    override fun onPause() { super.onPause(); try { unregisterReceiver(statusReceiver) } catch (_: Exception) {} }
    override fun onDestroy() { ui.cancel(); super.onDestroy() }

    private fun refreshFromCloud() = ui.launch {
        withContext(Dispatchers.IO) {
            try { account = Cloud.account(this@MainActivity) } catch (_: Exception) {}
            try { jobs = Cloud.recentJobs(this@MainActivity, Store.deviceId(this@MainActivity)) } catch (_: Exception) {}
            Cloud.appConfig()?.let {
                CallSyncService.serviceOff = !it.serviceEnabled
                Store.setStr(this@MainActivity, "notice", it.notice)
                Store.setLong(this@MainActivity, "latest_code", it.latestCode.toLong())
                Store.setLong(this@MainActivity, "min_code", it.minCode.toLong())
                Store.setStr(this@MainActivity, "latest_name", it.latestName)
                Store.setStr(this@MainActivity, "apk_url", it.apkUrl)
            }
        }
        render()
    }

    // ================================================================== screens
    private fun render() {
        root.removeAllViews()
        if (!Store.loggedIn(this)) loginScreen() else homeScreen()
    }

    private fun loginScreen() {
        root.addView(hero("FollowFK CallSync", "Apne FollowFK CRM account se login karein. Phir har call ki recording khud CRM mein notes ke sath aa jayegi."))
        root.addView(gap(16))
        val card = card()
        val email = input("Email", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS).apply { setText(Store.email(this@MainActivity)) }
        val pass = input("Password", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val msg = text("", red, 14f).apply { visibility = View.GONE }
        val btn = button("Login", primary, Color.WHITE)
        btn.setOnClickListener {
            btn.isEnabled = false; msg.visibility = View.GONE
            ui.launch {
                val err = withContext(Dispatchers.IO) {
                    try { Cloud.signIn(this@MainActivity, email.text.toString().trim(), pass.text.toString()); null } catch (e: Exception) { e.message ?: "Login nahi ho saka" }
                }
                btn.isEnabled = true
                if (err != null) { msg.text = err; msg.visibility = View.VISIBLE }
                else {
                    Store.log(this@MainActivity, "Login: ${Store.email(this@MainActivity)}")
                    permLauncher.launch(DeviceHelper.permissions())
                    refreshFromCloud()
                }
            }
        }
        card.addView(email); card.addView(gap(10)); card.addView(pass); card.addView(gap(12)); card.addView(msg); card.addView(btn)
        root.addView(card)
        root.addView(gap(14))
        root.addView(link("Account nahi hai? Website par free account banayein") { open(Cloud.WEB_APP) })
    }

    private fun homeScreen() {
        val acc = account
        root.addView(hero("FollowFK CallSync", "${acc?.name?.ifBlank { null } ?: Store.email(this)} · ${DeviceHelper.label()} · v${BuildConfig.VERSION_NAME}"))
        root.addView(gap(14))

        // admin switch / notice / update
        if (CallSyncService.serviceOff) root.addView(banner("FollowFK abhi band hai. Admin ke on karne par recordings khud upload ho jayengi.", red))
        val notice = Store.str(this, "notice")
        if (notice.isNotBlank()) root.addView(banner(notice, primary))
        val latest = Store.long(this, "latest_code"); val minCode = Store.long(this, "min_code"); val apk = Store.str(this, "apk_url")
        if (apk.isNotBlank() && latest > BuildConfig.VERSION_CODE) {
            val must = minCode > BuildConfig.VERSION_CODE
            root.addView(banner(if (must) "Naya version zaroori hai (${Store.str(this, "latest_name")}). Update karein." else "Naya version available hai (${Store.str(this, "latest_name")}).", if (must) red else amber, "Update download") { open(apk) })
        }
        if (acc != null && !acc.active) root.addView(banner("Aapka plan khatam / band hai. Recordings phone par mehfooz hain; plan chalu hote hi upload ho jayengi.", red))

        // status
        val steps = steps()
        val pending = steps.count { !it.done }
        val queue = Store.queue(this).size
        val st = card()
        st.addView(text(when {
            pending > 0 -> "Setup: $pending kaam baqi"
            queue > 0 -> "$queue recording upload ho rahi hain"
            else -> "Sab tayyar"
        }, if (pending > 0) amber else green, 18f, bold = true))
        st.addView(text(when {
            pending > 0 -> "Neeche ke steps poore karein taake koi call miss na ho."
            else -> "Har call ke baad recording khud cloud par jayegi aur AI notes CRM mein aa jayenge."
        }, muted, 14f).apply { setPadding(0, dp(4), 0, 0) })
        val missed = Store.long(this, "missed_count")
        if (missed > 0) st.addView(text("$missed call(s) ki recording nahi mili. Phone ki auto call recording check karein.", red, 13.5f).apply { setPadding(0, dp(6), 0, 0) })
        root.addView(st)
        root.addView(gap(14))

        // checklist
        root.addView(section("Setup (${DeviceHelper.osLabel()})"))
        val list = card()
        steps.forEachIndexed { i, s -> list.addView(stepRow(i + 1, s)); if (i < steps.size - 1) list.addView(divider()) }
        root.addView(list)
        root.addView(gap(14))

        // actions
        root.addView(section("Kaam"))
        val act = card()
        act.addView(button(if (CallSyncService.manualRecording) "Stop & save recording" else "Abhi record karein (speaker / voice note)", if (CallSyncService.manualRecording) red else primary, Color.WHITE) {
            CallSyncService.start(this, CallSyncService.ACTION_TOGGLE_REC)
        })
        act.addView(gap(8))
        act.addView(button("Recording file upload karein", Color.WHITE, ink) { pickAudio.launch(arrayOf("audio/*")) })
        act.addView(gap(8))
        act.addView(button("Abhi check / upload karein", Color.WHITE, ink) { CallSyncService.start(this, CallSyncService.ACTION_SCAN); toast("Check ho raha hai…") })
        act.addView(gap(8))
        act.addView(button("CRM kholen", primary, Color.WHITE) {
            if (intent.getBooleanExtra(EXTRA_SETUP, false)) finish() else openCrm()
        })
        act.addView(gap(10))
        act.addView(switch("Calls khud upload karein", Store.autoSync(this)) { Store.setAutoSync(this, it) })
        act.addView(switch("Har call par poochein: Save to CRM ya Personal (OFF = har call khud upload)", Store.askMode(this)) { Store.setAskMode(this, it) })
        act.addView(switch("Follow-up reminders is phone par (WhatsApp / Call button ke sath)", Store.remindersOn(this)) { Store.setRemindersOn(this, it) })
        act.addView(switch(if (Build.VERSION.SDK_INT <= 28) "Call khud record karein (mic)" else "Phone recorder na ho to mic se record karein (sirf aapki awaaz / speaker)", Store.micFallback(this)) { Store.setMicFallback(this, it) })
        root.addView(act)
        root.addView(gap(14))

        // recent uploads
        root.addView(section("Haal hi ki recordings"))
        val rc = card()
        if (jobs.isEmpty() && queue == 0) rc.addView(text("Abhi koi recording nahi. Call ke baad yahan nazar aayegi.", muted, 14f))
        Store.queue(this).take(5).forEach { rc.addView(jobRow(it.nameHint.ifBlank { it.phoneHint.ifBlank { it.name } }, "Upload baqi" + if (it.error.isNotBlank()) " · ${it.error.take(60)}" else "", amber)) }
        jobs.forEach { j ->
            val (label, color) = when (j.status) {
                "done" -> "Notes ban gaye" to green
                "queued", "processing" -> "AI notes ban rahe hain" to primary
                "skipped" -> "Khaali call (skip)" to muted
                else -> (if (j.error.startsWith("nokey")) "Gemini key chahiye (website → Settings)" else "Masla: ${j.error.substringAfter(": ").take(70)}") to red
            }
            rc.addView(jobRow(j.name, label, color))
        }
        root.addView(rc)
        root.addView(gap(14))

        // log + logout
        root.addView(section("Activity"))
        root.addView(card().apply { addView(text(Store.logText(this@MainActivity).ifBlank { "—" }, muted, 12.5f).apply { typeface = Typeface.MONOSPACE }) })
        root.addView(gap(16))
        root.addView(link("Logout") {
            ui.launch {
                withContext(Dispatchers.IO) { Cloud.signOut(this@MainActivity) }
                CrmActivity.clearWebLogin()
                stopService(Intent(this@MainActivity, CallSyncService::class.java))
                render()
            }
        })
    }

    // ================================================================== setup steps
    private data class Step(val title: String, val help: String, val done: Boolean, val action: String, val run: () -> Unit)

    private fun steps(): List<Step> {
        val out = mutableListOf<Step>()
        val missing = DeviceHelper.missingPermissions(this)
        out.add(Step("Permissions", "Phone, call log, contacts, mic, audio files${if (Build.VERSION.SDK_INT >= 33) ", notifications" else ""}. Inse pata chalta hai call kis se thi.",
            missing.isEmpty(), "Allow") {
            val denied = missing.any { !ActivityCompat.shouldShowRequestPermissionRationale(this, it) && Store.flag(this, "perm_asked") }
            Store.setFlag(this, "perm_asked")
            if (denied) { DeviceHelper.openAppDetails(this); toast("Permissions → sab Allow karein") } else permLauncher.launch(DeviceHelper.permissions())
        })
        if (Build.VERSION.SDK_INT >= 30) out.add(Step("Call recordings folder", "\"All files access\" ON karein taake phone ki har call recording mil sake.",
            DeviceHelper.hasAllFilesAccess(), "Open") { DeviceHelper.openAllFilesAccess(this) })
        if (DeviceHelper.needsPhoneRecorder()) out.add(Step("Phone ki auto call recording ON",
            DeviceHelper.phoneRecorderHelp() + if (Store.flag(this, "native_seen")) "" else "\nON karne ke baad ek test call karein: recording yahan nazar aayegi.",
            Store.flag(this, "native_seen"), "Phone settings") { DeviceHelper.openPhoneRecorderSettings(this) })
        else out.add(Step("Call recording", "Is Android version par FollowFK khud call record karta hai.", Store.micFallback(this), "ON") { Store.setMicFallback(this, true); render() })
        out.add(Step("WhatsApp calls (phone par)", "Accessibility → Installed apps → \"FollowFK call recording\" → ON. Agar switch band ho: App info → ⋮ (upar kona) → \"Allow restricted settings\", phir dobara. Agar ⋮ mein yeh option hi na ho (jaise TECNO/Infinix): phone par sirf SIM calls record hongi, WhatsApp calls PC par (WhatsApp Desktop/Web) karein, wahan recording khud hoti hai. WhatsApp call par speaker ON rakhein taake client ki awaaz bhi aaye.",
            CallAccessService.enabled(this), "Open") {
            try { startActivity(Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS)) } catch (_: Exception) { DeviceHelper.openAppDetails(this) }
            toast("Installed apps → FollowFK call recording → ON")
        })
        out.add(Step("Battery: Unrestricted", "Taake phone FollowFK ko background mein band na kare.",
            DeviceHelper.batteryUnrestricted(this), "Allow") { DeviceHelper.requestBattery(this) })
        if (DeviceHelper.hasAutostartScreen()) out.add(Step("${android.os.Build.MANUFACTURER.replaceFirstChar { it.uppercase() }}: Autostart", DeviceHelper.autostartHelp(),
            Store.flag(this, "autostart_opened"), "Open") { DeviceHelper.openAutostart(this) })
        val acc = account
        out.add(Step("AI notes (Gemini key)", "Website → Settings mein apni free Gemini key save karein. Iske baghair notes nahi banenge (recordings phir bhi mehfooz rahengi).",
            acc?.hasKey == true, "Kholen") { openCrm(Cloud.WEB_APP + "/#/settings") })
        return out
    }

    private fun stepRow(n: Int, s: Step): View {
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(10), 0, dp(10)) }
        val badge = TextView(this).apply {
            text = if (s.done) "✓" else "$n"
            setTextColor(Color.WHITE); textSize = 13f; gravity = Gravity.CENTER; typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(if (s.done) green else amber) }
        }
        row.addView(badge, LinearLayout.LayoutParams(dp(26), dp(26)).apply { rightMargin = dp(12) })
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(text(s.title, ink, 15f, bold = true))
        col.addView(text(s.help, muted, 13f))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        if (!s.done) row.addView(button(s.action, primary, Color.WHITE, small = true) { s.run() })
        return row
    }

    // ================================================================== shared / imported files
    private fun handleShare(i: Intent?) {
        if (i?.action != Intent.ACTION_SEND) return
        val uri: Uri? = if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else @Suppress("DEPRECATION") i.getParcelableExtra(Intent.EXTRA_STREAM)
        if (uri != null) importAudio(uri)
    }

    private fun importAudio(uri: Uri) {
        if (!Store.loggedIn(this)) { toast("Pehle login karein"); return }
        ui.launch {
            val ok = withContext(Dispatchers.IO) {
                try {
                    var name = "shared_${System.currentTimeMillis()}.m4a"
                    var size = 0L
                    contentResolver.query(uri, null, null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { name = c.getString(it) ?: name }
                            c.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 }?.let { size = c.getLong(it) }
                        }
                    }
                    val dir = File(filesDir, "imported").apply { mkdirs() }
                    val f = File(dir, "${System.currentTimeMillis()}_" + name.replace(Regex("[^A-Za-z0-9._-]"), "_"))
                    contentResolver.openInputStream(uri)?.use { inp -> FileOutputStream(f).use { inp.copyTo(it) } }
                    val dur = Recordings.durationSec(this@MainActivity, f.absolutePath)
                    val (nh, ph) = Recordings.fromFileName(name)
                    Store.enqueue(this@MainActivity, Store.Item("import_${name}_${if (size > 0) size else f.length()}", f.absolutePath, name, f.length(),
                        System.currentTimeMillis(), dur, "file", nh, ph, 0, 0, "", true))
                    true
                } catch (e: Exception) { false }
            }
            if (ok) { toast("Recording upload ho rahi hai — notes CRM mein aa jayenge"); CallSyncService.start(this@MainActivity, CallSyncService.ACTION_SCAN) }
            else toast("File nahi khul saki")
            render()
        }
    }

    // ================================================================== tiny view helpers
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun gap(h: Int) = View(this).apply { layoutParams = LinearLayout.LayoutParams(1, dp(h)) }
    private fun text(s: String, color: Int, size: Float, bold: Boolean = false) = TextView(this).apply {
        text = s; setTextColor(color); textSize = size; setLineSpacing(0f, 1.15f); if (bold) typeface = Typeface.DEFAULT_BOLD
    }
    private fun title(s: String, size: Float) = text(s, ink, size, bold = true)
    /** Coloured header, same indigo→violet gradient as the web app. */
    private fun hero(t: String, sub: String) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; setPadding(dp(18), dp(18), dp(18), dp(18))
        background = GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(Color.parseColor("#4F46E5"), Color.parseColor("#7C3AED")))
            .apply { cornerRadius = dp(18).toFloat() }
        addView(text(t, Color.WHITE, 22f, bold = true))
        addView(text(sub, Color.parseColor("#E6E4FF"), 14f).apply { setPadding(0, dp(6), 0, 0) })
    }
    private fun section(s: String) = text(s.uppercase(), muted, 12f, bold = true).apply { setPadding(dp(4), 0, 0, dp(6)); letterSpacing = 0.06f }
    private fun card() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(14), dp(16), dp(14))
        background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(14).toFloat(); setStroke(dp(1), Color.parseColor("#E7E6EF")) }
    }
    private fun divider() = View(this).apply { setBackgroundColor(Color.parseColor("#EEEDF3")); layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1)) }
    private fun input(hint: String, type: Int) = EditText(this).apply {
        this.hint = hint; inputType = type; textSize = 16f; setPadding(dp(12), dp(12), dp(12), dp(12))
        // explicit colours: on phones in dark mode the default text colour is white (invisible on the white box)
        setTextColor(ink); setHintTextColor(Color.parseColor("#8A8994")); highlightColor = Color.parseColor("#C7C4F5")
        background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(10).toFloat(); setStroke(dp(1), Color.parseColor("#D7D6E0")) }
    }
    private fun button(label: String, fill: Int, fg: Int, small: Boolean = false, onClick: (() -> Unit)? = null) = Button(this).apply {
        text = label; isAllCaps = false; setTextColor(fg); textSize = if (small) 13f else 15f
        minHeight = 0; minimumHeight = 0
        setPadding(dp(14), dp(if (small) 6 else 11), dp(14), dp(if (small) 6 else 11))
        stateListAnimator = null
        background = GradientDrawable().apply { setColor(fill); cornerRadius = dp(10).toFloat(); if (fill == Color.WHITE) setStroke(dp(1), Color.parseColor("#D7D6E0")) }
        if (onClick != null) setOnClickListener { onClick() }
    }
    private fun link(label: String, onClick: () -> Unit) = text(label, primary, 15f, bold = true).apply { gravity = Gravity.CENTER; setPadding(0, dp(8), 0, dp(8)); setOnClickListener { onClick() } }
    private fun banner(msg: String, color: Int, action: String? = null, onClick: (() -> Unit)? = null) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; setPadding(dp(14), dp(12), dp(14), dp(12))
        background = GradientDrawable().apply { setColor(Color.argb(28, Color.red(color), Color.green(color), Color.blue(color))); cornerRadius = dp(12).toFloat() }
        addView(text(msg, color, 14f, bold = true))
        if (action != null && onClick != null) { addView(gap(8)); addView(button(action, color, Color.WHITE, small = true, onClick = onClick)) }
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) }
    }
    private fun switch(label: String, on: Boolean, onChange: (Boolean) -> Unit) = SwitchCompat(this).apply {
        text = label; isChecked = on; textSize = 14f; setTextColor(ink); setPadding(0, dp(6), 0, dp(6))
        setOnCheckedChangeListener { _, v -> onChange(v) }
    }
    private fun jobRow(name: String, status: String, color: Int) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; setPadding(0, dp(7), 0, dp(7))
        addView(text(name.ifBlank { "Recording" }, ink, 14.5f, bold = true))
        addView(text(status, color, 13f))
    }
    private fun open(url: String) { try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) { toast(url) } }
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()
}
