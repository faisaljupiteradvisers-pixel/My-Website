package com.jupiter.callsync

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent

/**
 * Does nothing with the screen. While it is ON, Android lets FollowFK record from the microphone
 * during WhatsApp / internet calls (normal apps only get silence then). It also keeps the
 * background service alive on phones that close apps aggressively.
 */
class CallAccessService : AccessibilityService() {
    override fun onServiceConnected() {
        super.onServiceConnected()
        CallSyncService.start(this)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    companion object {
        fun enabled(ctx: Context): Boolean {
            val list = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
            return list.split(':').any { it.startsWith(ctx.packageName + "/") && it.endsWith("CallAccessService") }
        }
    }
}
