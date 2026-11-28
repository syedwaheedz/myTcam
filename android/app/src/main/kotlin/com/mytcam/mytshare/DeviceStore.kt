package com.mytcam.mytshare

import android.content.Context
import com.mytcam.mytshare.core.Device
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/** Paired screens, kept in the app's private storage. */
class DeviceStore(context: Context) {
    private val prefs = context.getSharedPreferences("devices", Context.MODE_PRIVATE)

    fun load(): List<Device> = runCatching {
        (Json.parseToJsonElement(prefs.getString("list", "[]")!!) as JsonArray).mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            fun s(k: String) = (o[k] as? JsonPrimitive)?.contentOrNull
            Device(
                name = s("name") ?: return@mapNotNull null,
                host = s("host") ?: return@mapNotNull null,
                privateKeyPem = s("key") ?: return@mapNotNull null,
                passphrase = s("passphrase") ?: "",
                port = (o["port"] as? JsonPrimitive)?.intOrNull ?: 9922,
            )
        }
    }.getOrDefault(emptyList())

    fun save(devices: List<Device>) {
        val arr = buildJsonArray {
            devices.forEach { d ->
                add(buildJsonObject {
                    put("name", d.name); put("host", d.host); put("key", d.privateKeyPem)
                    put("passphrase", d.passphrase); put("port", d.port)
                })
            }
        }
        prefs.edit().putString("list", arr.toString()).apply()
    }

    var selected: String?
        get() = prefs.getString("selected", null)
        set(v) { prefs.edit().putString("selected", v).apply() }

    var launchAfterInstall: Boolean
        get() = prefs.getBoolean("launch", true)
        set(v) { prefs.edit().putBoolean("launch", v).apply() }
}
