package com.jupiter.callsync

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * The full FollowFK CRM inside the app: the same website, laid out for the phone screen.
 * A thin strip on top shows the call recorder's state; tapping it opens the recorder setup.
 * The app's login is handed to the CRM once, so the user logs in only one time.
 */
class CrmActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var strip: TextView
    private lateinit var offline: TextView
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingMic: PermissionRequest? = null
    private val host = Uri.parse(Cloud.WEB_APP).host

    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data))
        fileCallback = null
    }
    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        pendingMic?.let { if (ok) it.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else it.deny() }
        pendingMic = null
    }
    private val statusReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context?, i: Intent?) = updateStrip()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!Store.loggedIn(this)) { startActivity(Intent(this, MainActivity::class.java)); finish(); return }
        window.statusBarColor = Color.parseColor("#312E81")

        strip = TextView(this).apply {
            textSize = 13f; typeface = Typeface.DEFAULT_BOLD; setTextColor(Color.WHITE); gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(8), dp(14), dp(8))
            setOnClickListener { startActivity(Intent(this@CrmActivity, MainActivity::class.java).putExtra(MainActivity.EXTRA_SETUP, true)) }
        }
        offline = TextView(this).apply {
            text = "No internet connection. Tap to try again."
            textSize = 15f; setTextColor(Color.parseColor("#1B1B1A")); gravity = Gravity.CENTER; setPadding(dp(24), dp(24), dp(24), dp(24))
            visibility = View.GONE
            setOnClickListener { visibility = View.GONE; web.reload() }
        }
        web = WebView(this)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.parseColor("#F6F6FB")) }
        root.addView(strip, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        root.addView(offline, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(web, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString FollowFKApp/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptCookie(true)

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val u = req.url
                if ((u.scheme == "https" || u.scheme == "http") && u.host == host) return false
                // WhatsApp, phone, email and every other site open in their own apps
                try { startActivity(Intent(Intent.ACTION_VIEW, u)) } catch (_: Exception) {}
                return true
            }
            override fun onPageFinished(view: WebView, url: String) { handOverLogin() }
            override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
                if (req.isForMainFrame) { offline.visibility = View.VISIBLE; web.visibility = View.GONE }
            }
            override fun onPageCommitVisible(view: WebView, url: String) { offline.visibility = View.GONE; web.visibility = View.VISIBLE }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(v: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = cb
                return try { pickFile.launch(params.createIntent()); true } catch (_: Exception) { fileCallback = null; false }
            }
            override fun onPermissionRequest(req: PermissionRequest) {
                if (!req.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) { req.deny(); return }
                if (ContextCompat.checkSelfPermission(this@CrmActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
                    req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                else { pendingMic = req; askMic.launch(Manifest.permission.RECORD_AUDIO) }
            }
        }
        // app downloads (APK / recorder) go to the phone's browser
        web.setDownloadListener { url, _, _, _, _ -> try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) {} }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { if (web.canGoBack()) web.goBack() else finish() }
        })

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else web.loadUrl(intent.getStringExtra(EXTRA_URL) ?: Cloud.WEB_APP)
    }

    // A reminder tapped while the CRM is already open: go to that page.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra(EXTRA_URL)?.let { if (::web.isInitialized) web.loadUrl(it) }
    }

    /** First time after the app's login: put a CRM session into the website so it opens logged in. */
    private fun handOverLogin() {
        val session = Store.str(this, Store.WEB_SESSION)
        if (session.isBlank()) return
        Store.setStr(this, Store.WEB_SESSION, "")
        val key = JSONObject.quote(STORAGE_KEY)
        val value = JSONObject.quote(session)
        web.evaluateJavascript("(function(){try{if(!localStorage.getItem($key)){localStorage.setItem($key,$value);location.reload();}}catch(e){}})()", null)
    }

    private fun updateStrip() {
        val st = CallSyncService.statusLine(this)
        strip.text = "●  ${st.first}   ›"
        strip.setBackgroundColor(Color.parseColor(if (st.second) "#312E81" else "#A05A06"))
    }

    override fun onResume() {
        visible = true
        super.onResume()
        if (!Store.loggedIn(this)) { startActivity(Intent(this, MainActivity::class.java)); finish(); return }
        CallSyncService.start(this)
        val f = IntentFilter(CallSyncService.BROADCAST)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(statusReceiver, f, Context.RECEIVER_NOT_EXPORTED)
        else @Suppress("UnspecifiedRegisterReceiverFlag") registerReceiver(statusReceiver, f)
        updateStrip()
        web.onResume()
    }

    override fun onPause() { super.onPause(); visible = false; Reminders.syncAsync(this) /* a follow-up may just have been set */; try { unregisterReceiver(statusReceiver) } catch (_: Exception) {}; if (::web.isInitialized) web.onPause() }
    override fun onSaveInstanceState(out: Bundle) { super.onSaveInstanceState(out); if (::web.isInitialized) web.saveState(out) }
    override fun onDestroy() { if (::web.isInitialized) web.destroy(); super.onDestroy() }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    companion object {
        /** The CRM screen is open (its own web recorder must not look like a WhatsApp call). */
        @Volatile var visible = false
        const val EXTRA_URL = "url"
        /** supabase-js default storage key: sb-<project ref>-auth-token */
        val STORAGE_KEY = "sb-" + Uri.parse(Cloud.URL_BASE).host!!.substringBefore('.') + "-auth-token"

        /** Logging out of the app also logs the CRM screen out. */
        fun clearWebLogin() {
            WebStorage.getInstance().deleteAllData()
            CookieManager.getInstance().removeAllCookies(null)
        }
    }
}
