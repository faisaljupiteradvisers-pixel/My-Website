package com.jupiter.callsync

import android.content.ContentUris
import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.CallLog
import android.provider.ContactsContract
import android.provider.MediaStore
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Finds call recordings, works out who the call was with, and uploads them to the cloud queue. */
object Recordings {
    private val AUDIO = setOf("mp3", "m4a", "wav", "aac", "amr", "awb", "ogg", "opus", "3gp", "3gpp", "webm", "flac", "mp4")
    private val PATH_WORDS = listOf("call", "record", "phone", "acr", "cube")

    fun mimeOf(name: String): String = when (name.substringAfterLast('.', "").lowercase(Locale.ROOT)) {
        "mp3" -> "audio/mpeg"; "wav" -> "audio/wav"; "m4a", "mp4" -> "audio/mp4"; "aac" -> "audio/aac"
        "ogg", "opus" -> "audio/ogg"; "amr" -> "audio/amr"; "awb" -> "audio/amr-wb"; "3gp", "3gpp" -> "audio/3gpp"
        "webm" -> "audio/webm"; "flac" -> "audio/flac"; else -> "audio/mp4"
    }

    private fun keyOf(name: String, size: Long, modified: Long) = "${name}_${size}_${modified / 1000}"

    // ------------------------------------------------------------------ scanning
    /** Looks for new recordings in the phone's call recorder folders (and MediaStore). Returns how many were queued. */
    fun scan(ctx: Context): Int {
        if (!Store.loggedIn(ctx)) return 0
        val from = maxOf(Store.scanFrom(ctx), Store.long(ctx, "on_since"))
        val now = System.currentTimeMillis()
        var added = 0

        fun consider(name: String, size: Long, modified: Long, path: String) {
            val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
            if (ext !in AUDIO || size < 6000L || modified < from || now - modified < 8000L) return
            val key = keyOf(name, size, modified)
            if (Store.isSeen(ctx, key)) return
            val dur = durationSec(ctx, path)
            if (dur in 1..4) { Store.markSeen(ctx, key); return } // a ring / mistake, not a call
            val (nh, ph) = whoWasIt(ctx, name, modified, dur)
            val item = Store.Item(key, path, name, size, modified, dur, "file", nh, ph, 0, 0, "", false)
            Store.setFlag(ctx, "native_seen")
            Store.setLong(ctx, "last_native_at", modified)
            val who = nh.ifBlank { ph.ifBlank { name } }
            if (!Store.askMode(ctx)) {
                Store.enqueue(ctx, item); Store.log(ctx, "Recording found: $who"); added++
            } else {
                val d = Store.decisionFor(ctx, modified, dur)
                when {
                    d == null -> { Store.addPending(ctx, item); Store.log(ctx, "Recording found, waiting for your choice: $who") }
                    d.save -> { Store.enqueue(ctx, item); Store.log(ctx, "Recording found (Save): $who"); added++ }
                    else -> { Store.markSeen(ctx, key); Store.log(ctx, "Personal call, not uploaded: $who") }
                }
            }
        }

        if (DeviceHelper.hasAllFilesAccess()) {
            for (dir in DeviceHelper.recordingFolders()) {
                val files = mutableListOf<File>()
                (dir.listFiles() ?: emptyArray()).forEach { f ->
                    if (f.isFile) files.add(f)
                    else if (f.isDirectory && !f.name.startsWith(".")) f.listFiles()?.filter { it.isFile }?.let { files.addAll(it) }
                }
                files.forEach { f -> consider(f.name, f.length(), f.lastModified(), f.absolutePath) }
            }
        }
        // MediaStore: works even without "all files" access (Android 11+ with media permission)
        try {
            val proj = arrayOf(MediaStore.Audio.Media._ID, MediaStore.Audio.Media.DISPLAY_NAME, MediaStore.Audio.Media.SIZE,
                MediaStore.Audio.Media.DATE_MODIFIED, MediaStore.Audio.Media.DATA)
            ctx.contentResolver.query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, proj,
                "${MediaStore.Audio.Media.DATE_MODIFIED} >= ?", arrayOf((from / 1000).toString()),
                "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"
            )?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0)
                    val name = c.getString(1) ?: continue
                    val data = (c.getString(4) ?: "").lowercase(Locale.ROOT)
                    if (PATH_WORDS.none { data.contains(it) || name.lowercase(Locale.ROOT).contains(it) }) continue
                    val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
                    consider(name, c.getLong(2), c.getLong(3) * 1000L, uri.toString())
                }
            }
        } catch (_: Exception) {}
        return added
    }

    fun durationSec(ctx: Context, path: String): Int = try {
        val r = MediaMetadataRetriever()
        if (path.startsWith("content://")) r.setDataSource(ctx, Uri.parse(path)) else r.setDataSource(path)
        val ms = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
        r.release()
        (ms / 1000L).toInt()
    } catch (_: Exception) { 0 }

    // ------------------------------------------------------------------ who was the call with
    /** Name + number for a recording: from the phone's call log (best), else from the file name. */
    fun whoWasIt(ctx: Context, fileName: String, endedAt: Long, durSec: Int): Pair<String, String> {
        callLogMatch(ctx, endedAt, durSec)?.let { return it }
        return fromFileName(fileName)
    }

    private fun callLogMatch(ctx: Context, endedAt: Long, durSec: Int): Pair<String, String>? {
        if (!DeviceHelper.granted(ctx, android.Manifest.permission.READ_CALL_LOG)) return null
        return try {
            var best: Pair<String, String>? = null
            var bestGap = Long.MAX_VALUE
            ctx.contentResolver.query(
                CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.DATE, CallLog.Calls.DURATION),
                "${CallLog.Calls.DATE} BETWEEN ? AND ?",
                arrayOf((endedAt - 4 * 3_600_000L).toString(), (endedAt + 120_000L).toString()),
                "${CallLog.Calls.DATE} DESC"
            )?.use { c ->
                while (c.moveToNext()) {
                    val start = c.getLong(2)
                    val end = start + c.getLong(3) * 1000L
                    // the recording file is written when the call ends (or starts, for some recorders)
                    val gap = minOf(Math.abs(end - endedAt), Math.abs(start - (endedAt - durSec * 1000L)))
                    if (gap < bestGap && gap < 5 * 60_000L) {
                        bestGap = gap
                        val num = c.getString(0) ?: ""
                        val name = (c.getString(1) ?: "").ifBlank { contactName(ctx, num) }
                        best = name to num
                    }
                }
            }
            best
        } catch (_: Exception) { null }
    }

    private fun contactName(ctx: Context, number: String): String {
        if (number.isBlank() || !DeviceHelper.granted(ctx, android.Manifest.permission.READ_CONTACTS)) return ""
        return try {
            val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode(number))
            ctx.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) ?: "" else ""
            } ?: ""
        } catch (_: Exception) { "" }
    }

    fun fromFileName(name: String): Pair<String, String> {
        val clean = name.substringBeforeLast('.')
        val phone = Regex("(\\+?\\d[\\d\\s-]{8,16}\\d)").find(clean)?.value?.replace(Regex("[^\\d+]"), "") ?: ""
        val words = clean
            .replace(Regex("(?i)call[ _-]*recording|record(ing)?|call|voice|audio|manual|note|\\bown\\b|\\bnew\\b|\\bmic\\b"), " ")
            .replace(Regex("\\+?\\d[\\d\\s-]{3,}"), " ")
            .replace(Regex("[_\\-@()\\[\\].]+"), " ")
            .trim().replace(Regex("\\s+"), " ")
        val nm = if (words.length in 2..40 && words.any { it.isLetter() }) words else ""
        return nm to phone
    }

    /** The newest call-log entry of the call that began at [started]: name, number, seconds talked (null = not written yet). */
    fun lastCall(ctx: Context, started: Long): Triple<String, String, Int>? {
        if (!DeviceHelper.granted(ctx, android.Manifest.permission.READ_CALL_LOG)) return null
        return try {
            ctx.contentResolver.query(CallLog.Calls.CONTENT_URI,
                arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.DATE, CallLog.Calls.DURATION),
                "${CallLog.Calls.DATE} >= ?", arrayOf((started - 180_000L).toString()), "${CallLog.Calls.DATE} DESC")?.use { c ->
                if (!c.moveToFirst() || c.getLong(2) + c.getLong(3) * 1000L < started - 5_000L) null // still the call before this one
                else (c.getString(0) ?: "").let { num -> Triple((c.getString(1) ?: "").ifBlank { contactName(ctx, num) }, num, c.getInt(3)) }
            }
        } catch (_: Exception) { null }
    }

    // ------------------------------------------------------------------ clean-up after the notes
    /** Deletes the phone's recording of a call only when its notes are really saved in the CRM. */
    fun deleteFinished(ctx: Context) {
        val list = Store.uploaded(ctx)
        if (list.isEmpty() || !Store.deleteAfterNotes(ctx)) return
        for (part in list.chunked(25)) {
            val states = try { Cloud.jobStates(ctx, part.map { it.key }) } catch (_: Exception) { return } // offline: next time
            for (u in part) {
                val (status, notes) = states[u.key] ?: ("" to false)
                when (CallMatch.afterUpload(status, notes, System.currentTimeMillis() - u.at)) {
                    null -> {}
                    false -> Store.setUploaded(ctx, u.key, null)
                    true -> when {
                        deleteFile(ctx, u.path, u.size) -> { Store.setUploaded(ctx, u.key, null); Store.log(ctx, "Notes ready, recording deleted from the phone: ${u.name}") }
                        u.tries >= 4 -> { Store.setUploaded(ctx, u.key, null); Store.log(ctx, "Could not delete the recording, please delete it yourself: ${u.name}") }
                        else -> Store.setUploaded(ctx, u.key, u.copy(tries = u.tries + 1))
                    }
                }
            }
        }
    }

    /** True when the file is gone. A file that changed since the upload is never deleted. */
    private fun deleteFile(ctx: Context, path: String, size: Long): Boolean = try {
        if (path.startsWith("content://")) {
            val uri = Uri.parse(path)
            val now = ctx.contentResolver.query(uri, arrayOf(MediaStore.Audio.Media.SIZE), null, null, null)?.use { c -> if (c.moveToFirst()) c.getLong(0) else -1L } ?: -1L
            now == -1L || (now == size && ctx.contentResolver.delete(uri, null, null) > 0)
        } else {
            val f = File(path)
            if (!f.exists()) true
            else if (f.length() != size || !f.delete()) false
            else { android.media.MediaScannerConnection.scanFile(ctx, arrayOf(path), null, null); true }
        }
    } catch (_: Exception) { false }

    // ------------------------------------------------------------------ upload queue
    private val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    private val month = SimpleDateFormat("yyyy-MM", Locale.US)

    /** Uploads everything that is due. Returns the number uploaded. Never throws. */
    fun flush(ctx: Context): Int {
        if (!Store.loggedIn(ctx)) return 0
        var ok = 0
        val now = System.currentTimeMillis()
        for (it in Store.queue(ctx)) {
            if (it.nextTry > now) continue
            var tmp: File? = null
            try {
                val file: File = if (it.path.startsWith("content://")) {
                    tmp = File(ctx.cacheDir, "up_" + it.name.replace(Regex("[^A-Za-z0-9._-]"), "_"))
                    ctx.contentResolver.openInputStream(Uri.parse(it.path))?.use { inp -> FileOutputStream(tmp).use { o -> inp.copyTo(o) } }
                        ?: throw java.io.FileNotFoundException("gone")
                    tmp
                } else File(it.path)
                if (!file.exists()) {
                    Store.remove(ctx, it.key)
                    Store.log(ctx, "File no longer on the phone: ${it.name}")
                    continue
                }
                val uid = Store.userId(ctx)
                val ext = it.name.substringAfterLast('.', "m4a").lowercase(Locale.ROOT)
                val safe = it.key.replace(Regex("[^A-Za-z0-9_-]"), "_").take(80)
                val path = "$uid/android/${month.format(Date(it.modified))}/$safe.$ext"
                val mime = mimeOf(it.name)
                Cloud.uploadAudio(ctx, file, path, mime)
                Cloud.addJob(ctx, JSONObject()
                    .put("source", "android").put("device_id", Store.deviceId(ctx)).put("file_key", it.key)
                    .put("audio_path", path).put("file_name", it.name).put("mime", mime).put("size_bytes", file.length())
                    .put("duration_sec", it.durationSec).put("recorded_at", iso.format(Date(it.modified - it.durationSec * 1000L)))
                    .put("mode", it.mode).put("name_hint", it.nameHint.take(80)).put("phone_hint", it.phoneHint.take(30)))
                Store.remove(ctx, it.key)
                if (it.deleteAfter) File(it.path).delete()
                else if (Store.deleteAfterNotes(ctx)) Store.setUploaded(ctx, it.key, Store.Uploaded(it.key, it.path, it.name, it.size, System.currentTimeMillis(), 0))
                Store.setLong(ctx, "last_upload_at", System.currentTimeMillis())
                Store.setStr(ctx, "last_error", "")
                Store.log(ctx, "Uploaded: ${it.nameHint.ifBlank { it.phoneHint.ifBlank { it.name } }}")
                ok++
            } catch (e: Exception) {
                val code = (e as? Cloud.HttpError)?.code ?: 0
                val msg = e.message ?: e.toString()
                if (code == 401) { Store.log(ctx, "Please log in again"); return ok }
                val att = it.attempts + 1
                val wait = minOf(6 * 60L, 1L shl minOf(att, 8)) * 60_000L
                if (code == 413) Store.remove(ctx, it.key) else Store.update(ctx, it.copy(attempts = att, nextTry = now + wait, error = msg))
                Store.setStr(ctx, "last_error", msg.take(200))
                Store.log(ctx, "Upload failed (${it.name}): $msg")
            } finally {
                tmp?.delete()
            }
        }
        return ok
    }
}
