package com.jupiter.callsync

/** Which call does a recording file belong to? No Android code here, so it can be tested on a PC. */
object CallMatch {
    data class Call(val start: Long, val end: Long)

    /** Recorders save at the start or at the end of the call, sometimes some minutes late. The nearest call wins. */
    fun best(calls: List<Call>, modified: Long, durSec: Int): Call? {
        val begin = modified - durSec * 1000L
        return calls.filter { modified >= it.start - 60_000L && begin <= it.end + 120_000L && modified <= it.end + 15 * 60_000L }
            .minByOrNull { minOf(Math.abs(modified - it.end), Math.abs(begin - it.start)) }
    }

    /** The same number format as the CRM (92300...); "" = not a normal phone number. */
    fun phone(raw: String): String {
        var d = raw.filter { it in '0'..'9' }
        if (d.startsWith("00")) d = d.drop(2)
        return when {
            d.length == 11 && d.startsWith("03") -> "92" + d.drop(1)
            d.length == 10 && d.startsWith("3") -> "92$d"
            d.length in 9..15 -> d
            else -> ""
        }
    }

    /** What to do with a finished upload: true = delete the file now, false = stop watching it, null = wait. */
    fun afterUpload(status: String, hasNotes: Boolean, ageMs: Long): Boolean? = when {
        status == "done" && hasNotes -> true
        ageMs > 30L * 86_400_000L -> false
        else -> null
    }
}