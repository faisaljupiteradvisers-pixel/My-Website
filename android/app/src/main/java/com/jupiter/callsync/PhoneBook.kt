package com.jupiter.callsync

import android.Manifest
import android.content.ContentProviderOperation
import android.content.Context
import android.net.Uri
import android.provider.CallLog
import android.provider.ContactsContract
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Admin account only (the WhatsApp agent):
 *  - saves the contacts the agent was told to save in this phone; WhatsApp then shows the name.
 *    A number that is already in the phone is never changed, nothing is ever deleted.
 *  - tells the CRM which clients were called (number, time, minutes). Numbers that are not CRM clients never leave the phone.
 */
object PhoneBook {
    fun canSave(ctx: Context) = DeviceHelper.granted(ctx, Manifest.permission.WRITE_CONTACTS) &&
        DeviceHelper.granted(ctx, Manifest.permission.READ_CONTACTS)

    /** Returns how many contacts wait for the permission. */
    fun saveContacts(ctx: Context): Int {
        val list = Cloud.pendingContacts(ctx)
        if (list.isEmpty()) return 0
        if (!canSave(ctx)) return list.size
        for (c in list) {
            val (status, error) = try {
                if (isSaved(ctx, c.phone)) "exists" to ""
                else { insert(ctx, c.name, c.phone); "saved" to "" }
            } catch (e: Exception) { "failed" to (e.message ?: e.javaClass.simpleName).take(250) }
            Cloud.contactResult(ctx, c.id, status, error)
            Store.log(ctx, when (status) {
                "saved" -> "Contact saved: ${c.name}"
                "exists" -> "Contact was already in the phone: ${c.name}"
                else -> "Contact could not be saved: ${c.name}"
            })
        }
        return 0
    }

    private fun isSaved(ctx: Context, phone: String): Boolean {
        val uri = Uri.withAppendedPath(ContactsContract.PhoneLookup.CONTENT_FILTER_URI, Uri.encode("+$phone"))
        return ctx.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup._ID), null, null, null)?.use { it.count > 0 }
            ?: throw IllegalStateException("The phone's contacts could not be read")
    }

    private fun insert(ctx: Context, name: String, phone: String) {
        val data = ContactsContract.Data.CONTENT_URI
        val ops = arrayListOf(
            ContentProviderOperation.newInsert(ContactsContract.RawContacts.CONTENT_URI)
                .withValue(ContactsContract.RawContacts.ACCOUNT_TYPE, null)
                .withValue(ContactsContract.RawContacts.ACCOUNT_NAME, null).build(),
            ContentProviderOperation.newInsert(data).withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
                .withValue(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
                .withValue(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, name).build(),
            ContentProviderOperation.newInsert(data).withValueBackReference(ContactsContract.Data.RAW_CONTACT_ID, 0)
                .withValue(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE)
                .withValue(ContactsContract.CommonDataKinds.Phone.NUMBER, "+$phone")
                .withValue(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE).build()
        )
        ctx.contentResolver.applyBatch(ContactsContract.AUTHORITY, ops)
    }

    /** Only when the user switched it on in the app: contacts go to the own CRM account. Switched off = the copy there is removed. */
    fun sendBook(ctx: Context) {
        val on = Store.flag(ctx, "share_contacts")
        if (!on && !Store.flag(ctx, "contacts_shared")) return
        val items = JSONArray()
        if (on) {
            if (!DeviceHelper.granted(ctx, Manifest.permission.READ_CONTACTS)) return
            val p = ContactsContract.CommonDataKinds.Phone.CONTENT_URI
            val seen = HashSet<String>()
            val c = ctx.contentResolver.query(p, arrayOf(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER), null, null,
                ContactsContract.CommonDataKinds.Phone._ID) ?: return
            c.use {
                while (it.moveToNext() && items.length() < 20000) {
                    val phone = CallMatch.phone(it.getString(1) ?: "")
                    val name = (it.getString(0) ?: "").trim().take(120)
                    if (phone.isNotBlank() && name.isNotBlank() && seen.add(phone)) items.put(JSONObject().put("name", name).put("phone", phone))
                }
            }
        }
        val mark = "$on" + items.toString().hashCode()
        if (mark == Store.str(ctx, "book_sent")) return
        Cloud.sendContactBook(ctx, items)
        Store.setStr(ctx, "book_sent", mark)
        Store.setFlag(ctx, "contacts_shared", on)
        Store.log(ctx, if (on) "${items.length()} contacts available in the CRM" else "Contacts removed from the CRM")
    }

    /** The calls of the last 2 days with CRM clients. Read again each time: a number may become a client after the call. */
    fun sendCalls(ctx: Context) {
        if (!DeviceHelper.granted(ctx, Manifest.permission.READ_CALL_LOG)) return
        val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
        val calls = mutableListOf<JSONObject>()
        ctx.contentResolver.query(CallLog.Calls.CONTENT_URI,
            arrayOf(CallLog.Calls.NUMBER, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.TYPE),
            "${CallLog.Calls.DATE} >= ?", arrayOf((System.currentTimeMillis() - 2 * 86_400_000L).toString()), "${CallLog.Calls.DATE} DESC")?.use { c ->
            while (c.moveToNext() && calls.size < 400) {
                val phone = CallMatch.phone(c.getString(0) ?: "")
                if (phone.isBlank()) continue
                calls.add(JSONObject().put("phone", phone).put("started_at", iso.format(Date(c.getLong(1)))).put("duration_sec", c.getInt(2))
                    .put("direction", when (c.getInt(3)) { CallLog.Calls.OUTGOING_TYPE -> "out"; CallLog.Calls.INCOMING_TYPE -> "in"; else -> "missed" }))
            }
        }
        if (calls.isEmpty()) return
        val clients = Cloud.clientPhones(ctx)
        val mine = calls.filter { it.getString("phone") in clients }
        val mark = mine.joinToString("|") { it.getString("phone") + it.getString("started_at") }.hashCode().toString()
        if (mine.isEmpty() || mark == Store.str(ctx, "calls_sent")) return
        Cloud.addPhoneCalls(ctx, JSONArray(mine))
        Store.setStr(ctx, "calls_sent", mark)
    }
}
