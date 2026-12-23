package com.jupiter.callsync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Restarts the watcher after a reboot or an app update. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try { Reminders.update(context) } catch (_: Exception) {} // alarms are lost at a restart: set them again at once
        Reminders.syncAsync(context)
        CallSyncService.start(context)
    }
}
