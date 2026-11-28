package com.mytcam.mytshare.core

import com.jcraft.jsch.ChannelExec
import com.jcraft.jsch.ChannelSftp
import com.jcraft.jsch.JSch
import com.jcraft.jsch.KeyPair
import com.jcraft.jsch.Session
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.net.HttpURLConnection
import java.net.URL

/** A webOS screen paired through the Developer Mode app. */
data class Device(
    val name: String,
    val host: String,
    val privateKeyPem: String,
    val passphrase: String,
    val port: Int = 9922,
    val keyServerPort: Int = 9991,
)

data class InstalledApp(val id: String, val title: String, val version: String)

class WebOsException(message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * Talks to a webOS screen the same way LG's official `ares-*` tools do:
 * SSH as "prisoner" with the key from the Developer Mode key server, upload the .ipk with SFTP,
 * then call the app installer / application manager through `luna-send-pub`.
 */
class WebOsClient(private val device: Device) {

    companion object {
        private const val LUNA = "/usr/bin/luna-send-pub"
        private const val TEMP_DIR = "/media/developer/temp"
        private val json = Json { ignoreUnknownKeys = true }

        /** Downloads the (passphrase-protected) SSH key from the Developer Mode app's key server. */
        fun fetchKey(host: String, keyServerPort: Int = 9991): String {
            val conn = URL("http://$host:$keyServerPort/webos_rsa").openConnection() as HttpURLConnection
            conn.connectTimeout = 8000
            conn.readTimeout = 8000
            try {
                if (conn.responseCode != 200) throw WebOsException("Key server answered ${conn.responseCode}")
                return conn.inputStream.bufferedReader().readText()
            } catch (e: WebOsException) {
                throw e
            } catch (e: Exception) {
                throw WebOsException(
                    "Couldn't reach the screen at $host. Check that it is on the same Wi-Fi, the Developer Mode app is open and Key Server is ON.", e,
                )
            } finally {
                conn.disconnect()
            }
        }

        /** Fetches the key, checks the passphrase, and returns a ready-to-use device. */
        fun pair(name: String, host: String, passphrase: String, keyServerPort: Int = 9991, port: Int = 9922): Device {
            require(name.isNotBlank()) { "Enter a name for the screen" }
            require(Regex("""^[\w.:-]+$""").matches(host)) { "Enter the screen's IP address, e.g. 192.168.1.40" }
            require(passphrase.isNotBlank()) { "Enter the passphrase shown in the Developer Mode app" }
            val pem = fetchKey(host, keyServerPort)
            checkPassphrase(pem, passphrase)
            val device = Device(name.trim(), host.trim(), pem, passphrase.trim(), port, keyServerPort)
            WebOsClient(device).exec("echo ok") // make sure SSH actually works
            return device
        }

        fun checkPassphrase(pem: String, passphrase: String) {
            val kp = try {
                KeyPair.load(JSch(), pem.toByteArray(), null)
            } catch (e: Exception) {
                throw WebOsException("The screen sent an unreadable key", e)
            }
            try {
                if (kp.isEncrypted && !kp.decrypt(passphrase.trim())) {
                    throw WebOsException("Wrong passphrase. It is case-sensitive: copy it exactly from the Developer Mode app.")
                }
            } finally {
                kp.dispose()
            }
        }

        private fun quote(s: String) = "'" + s.replace("'", "'\\''") + "'"
    }

    private fun <T> withSession(block: (Session) -> T): T {
        val jsch = JSch()
        jsch.addIdentity(device.name, device.privateKeyPem.toByteArray(), null, device.passphrase.toByteArray())
        val session = jsch.getSession("prisoner", device.host, device.port)
        session.setConfig("StrictHostKeyChecking", "no")
        // webOS runs an older SSH server: also allow the legacy algorithms ares-cli enables.
        session.setConfig("server_host_key", session.getConfig("server_host_key") + ",ssh-rsa")
        session.setConfig("PubkeyAcceptedAlgorithms", session.getConfig("PubkeyAcceptedAlgorithms") + ",ssh-rsa")
        session.setConfig("kex", session.getConfig("kex") + ",diffie-hellman-group14-sha1,diffie-hellman-group1-sha1")
        try {
            session.connect(15000)
        } catch (e: Exception) {
            throw WebOsException(
                "Couldn't connect to ${device.name} (${device.host}). Is the screen on and Developer Mode still active? (${e.message})", e,
            )
        }
        try {
            return block(session)
        } finally {
            session.disconnect()
        }
    }

    /** Runs a command; [onLine] may return true to stop reading early. Returns stdout. */
    private fun exec(session: Session, command: String, onLine: ((String) -> Boolean)? = null): String {
        val channel = session.openChannel("exec") as ChannelExec
        channel.setCommand(command)
        // Keep stdin open: an interactive luna-send exits as soon as it sees EOF.
        val stdinWriter = PipedOutputStream()
        channel.setInputStream(PipedInputStream(stdinWriter))
        val err = java.io.ByteArrayOutputStream()
        channel.setErrStream(err)
        val stdout = channel.inputStream
        channel.connect(15000)
        val out = StringBuilder()
        try {
            stdout.bufferedReader().use { reader ->
                while (true) {
                    val line = reader.readLine() ?: break
                    out.appendLine(line)
                    if (onLine?.invoke(line) == true) break
                }
            }
        } finally {
            runCatching { stdinWriter.close() }
            channel.disconnect()
        }
        val status = channel.exitStatus
        if (onLine == null && status > 0) {
            throw WebOsException((err.toString() + out).trim().ifEmpty { "Command failed ($status): $command" })
        }
        return out.toString()
    }

    fun exec(command: String): String = withSession { exec(it, command) }

    /**
     * Calls a luna service. [handle] gets each JSON reply and returns a non-null result to finish,
     * or null to keep waiting (for subscriptions).
     */
    private fun <T> luna(session: Session, uri: String, params: JsonObject, interactive: Boolean, handle: (JsonObject) -> T?): T {
        val mode = if (interactive) "-i" else "-n 1"
        var result: T? = null
        var failure: Exception? = null
        val buffer = StringBuilder()
        exec(session, "$LUNA $mode $uri ${quote(params.toString())}") { line ->
            buffer.append(line)
            val obj = runCatching { json.parseToJsonElement(buffer.toString()).jsonObject }.getOrNull() ?: return@exec false
            buffer.clear()
            if (obj["returnValue"]?.let { (it as? JsonPrimitive)?.booleanOrNull } == false) {
                failure = WebOsException(obj.str("errorText") ?: obj.str("errorMessage") ?: "The screen refused: $obj")
                return@exec true
            }
            try {
                result = handle(obj)
            } catch (e: Exception) {
                failure = e
            }
            result != null || failure != null
        }
        failure?.let { throw it }
        return result ?: throw WebOsException("No answer from $uri")
    }

    /** Uploads and installs an .ipk. Returns the app id when it can be read from the package. */
    fun install(ipk: File, progress: (String) -> Unit = {}): String? {
        if (!Ipk.isIpk(ipk)) throw WebOsException("${ipk.name} is not a webOS .ipk package")
        val appId = Ipk.appId(ipk)
        val remote = "$TEMP_DIR/" + ipk.name.replace(Regex("""[^\w.-]"""), "_").let { if (it.endsWith(".ipk")) it else "$it.ipk" }
        return withSession { session ->
            exec(session, "/bin/mkdir -p $TEMP_DIR")
            progress("Uploading ${ipk.length() / 1024} KB…")
            upload(session, ipk, remote)
            progress("Installing…")
            try {
                luna(session, "luna://com.webos.appInstallService/dev/install", buildJsonObject {
                    put("id", "com.ares.defaultName")
                    put("ipkUrl", remote)
                    put("subscribe", true)
                }, interactive = true) { reply ->
                    val state = reply.obj("details")?.str("state") ?: return@luna null
                    when {
                        state.contains("FAILED", ignoreCase = true) ->
                            throw WebOsException("Install failed: " + (reply.obj("details")?.str("reason") ?: state))
                        state.contains("installed", ignoreCase = true) || state.startsWith("SUCCESS", ignoreCase = true) -> state
                        else -> { progress(state); null }
                    }
                }
            } finally {
                runCatching { exec(session, "/bin/rm -f ${quote(remote)}") }
            }
            appId
        }
    }

    private fun upload(session: Session, file: File, remote: String) {
        try {
            val sftp = session.openChannel("sftp") as ChannelSftp
            sftp.connect(15000)
            try { sftp.put(file.absolutePath, remote) } finally { sftp.disconnect() }
        } catch (e: Exception) {
            // Some firmwares have no sftp-server: stream the file through `cat`, like ares-cli does.
            val channel = session.openChannel("exec") as ChannelExec
            channel.setCommand("/bin/cat > ${quote(remote)}")
            val stdin = channel.outputStream
            channel.connect(15000)
            file.inputStream().use { it.copyTo(stdin) }
            stdin.close()
            while (!channel.isClosed) Thread.sleep(100)
            channel.disconnect()
            if (channel.exitStatus != 0) throw WebOsException("Upload failed", e)
        }
    }

    fun listApps(): List<InstalledApp> = withSession { session ->
        luna(session, "luna://com.webos.applicationManager/dev/listApps", buildJsonObject { put("subscribe", false) }, interactive = false) { reply ->
            (reply["apps"] as? JsonArray ?: return@luna null).mapNotNull { el ->
                val app = el as? JsonObject ?: return@mapNotNull null
                if ((app["visible"] as? JsonPrimitive)?.booleanOrNull == false) return@mapNotNull null
                InstalledApp(app.str("id") ?: return@mapNotNull null, app.str("title") ?: "", app.str("version") ?: "")
            }
        }
    }

    fun launch(appId: String) = withSession { session ->
        luna(session, "luna://com.webos.applicationManager/launch", buildJsonObject { put("id", appId); put("subscribe", false) }, interactive = false) { true }
        Unit
    }

    fun close(appId: String) = withSession { session ->
        luna(session, "luna://com.webos.applicationManager/dev/closeByAppId", buildJsonObject { put("id", appId); put("subscribe", false) }, interactive = false) { true }
        Unit
    }

    fun uninstall(appId: String) = withSession { session ->
        luna(session, "luna://com.webos.appInstallService/dev/remove", buildJsonObject { put("id", appId); put("subscribe", true) }, interactive = true) { reply ->
            val state = reply.obj("details")?.str("state") ?: return@luna null
            when {
                state.contains("FAILED", ignoreCase = true) -> throw WebOsException("Uninstall failed: " + (reply.obj("details")?.str("reason") ?: state))
                state.contains("removed", ignoreCase = true) || state.startsWith("SUCCESS", ignoreCase = true) -> state
                else -> null
            }
        }
        Unit
    }

    /**
     * Developer Mode switches itself off after ~50 hours. The Developer Mode app resets the timer by
     * calling LG with the session token stored on the screen; this does the same.
     */
    fun extendDevSession(resetUrl: String = "https://developer.lge.com/secure/ResetDevModeSession.dev"): String {
        val token = exec("cat /var/luna/preferences/devmode_enabled").trim()
        if (!Regex("^[A-Za-z0-9]+$").matches(token)) throw WebOsException("Couldn't read the Developer Mode session token from the screen")
        val conn = URL("$resetUrl?sessionToken=$token").openConnection() as HttpURLConnection
        conn.connectTimeout = 10000
        conn.readTimeout = 10000
        try {
            val code = conn.responseCode
            val body = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.readText().orEmpty()
            if (code !in 200..299) throw WebOsException("LG's server answered $code")
            return body.trim()
        } finally {
            conn.disconnect()
        }
    }
}

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
private fun JsonObject.obj(key: String): JsonObject? = this[key] as? JsonObject
@Suppress("unused") private fun JsonElement.asObj(): JsonObject? = this as? JsonObject
