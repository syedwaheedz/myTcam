package com.mytcam.mytshare

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.mytcam.mytshare.core.Device
import com.mytcam.mytshare.core.InstalledApp
import com.mytcam.mytshare.core.WebOsClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class LogLine(val time: String, val text: String, val error: Boolean = false, val ok: Boolean = false)

/** A file handed to the app (share sheet / "open with") waiting for the user to confirm. */
data class PendingFile(val uri: Uri, val name: String)

class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val store = DeviceStore(app)

    var devices by mutableStateOf(store.load())
        private set
    var selectedName by mutableStateOf(store.selected ?: devices.firstOrNull()?.name)
        private set
    var apps by mutableStateOf<List<InstalledApp>?>(null)
        private set
    var busy by mutableStateOf<String?>(null)
        private set
    var launchAfterInstall by mutableStateOf(store.launchAfterInstall)
        private set
    var pending by mutableStateOf<PendingFile?>(null)
    val log = mutableStateListOf<LogLine>()

    val selected: Device? get() = devices.firstOrNull { it.name == selectedName } ?: devices.firstOrNull()

    private fun addLog(text: String, error: Boolean = false, ok: Boolean = false) {
        val t = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date())
        log.add(0, LogLine(t, text, error, ok))
        if (log.size > 100) log.removeAt(log.lastIndex)
    }

    /** Runs [work] off the main thread, showing [label] while it runs and logging the outcome. */
    private fun task(label: String, onDone: (() -> Unit)? = null, work: suspend () -> String?) {
        if (busy != null) return
        busy = label
        addLog(label)
        viewModelScope.launch {
            try {
                val msg = withContext(Dispatchers.IO) { work() }
                if (msg != null) addLog(msg, ok = true)
                onDone?.invoke()
            } catch (e: Throwable) {
                addLog(e.message ?: e.javaClass.simpleName, error = true)
            } finally {
                busy = null
            }
        }
    }

    private fun requireDevice(): Device = selected ?: throw IllegalStateException("Pair a screen first")

    fun select(name: String) {
        selectedName = name
        store.selected = name
        apps = null
    }

    fun setLaunchAfter(v: Boolean) {
        launchAfterInstall = v
        store.launchAfterInstall = v
    }

    fun pair(name: String, host: String, passphrase: String, onSuccess: () -> Unit) =
        task("Pairing with $host…", onDone = onSuccess) {
            val d = WebOsClient.pair(name.trim(), host.trim(), passphrase.trim())
            withContext(Dispatchers.Main) {
                devices = devices.filter { it.name != d.name } + d
                store.save(devices)
                select(d.name)
            }
            "Paired ${d.name}"
        }

    fun removeSelected() {
        val d = selected ?: return
        devices = devices - d
        store.save(devices)
        select(devices.firstOrNull()?.name ?: "")
        addLog("Removed ${d.name}")
    }

    fun installUri(uri: Uri, nameHint: String? = null) {
        val name = nameHint ?: displayName(uri)
        task("Sending $name…", onDone = { refreshAppsQuietly() }) {
            val file = copyToCache(uri, name)
            installFile(file)
        }
    }

    fun installUrl(link: String) = task("Downloading…", onDone = { refreshAppsQuietly() }) {
        val file = download(link.trim())
        busy = "Sending ${file.name}…"
        installFile(file)
    }

    private fun installFile(file: File): String {
        try {
            val device = requireDevice()
            val client = WebOsClient(device)
            val id = client.install(file) { step -> busy = step.replaceFirstChar { it.uppercase() } }
            var msg = "Installed ${id ?: file.name} on ${device.name}"
            if (id != null && launchAfterInstall) {
                busy = "Launching…"
                client.launch(id)
                msg += " and opened it"
            }
            return msg
        } finally {
            file.delete()
        }
    }

    fun loadApps() = task("Loading apps…") {
        val list = WebOsClient(requireDevice()).listApps()
        withContext(Dispatchers.Main) { apps = list }
        if (list.isEmpty()) "No sideloaded apps yet" else "${list.size} app(s) installed"
    }

    private fun refreshAppsQuietly() {
        val d = selected ?: return
        viewModelScope.launch {
            runCatching { withContext(Dispatchers.IO) { WebOsClient(d).listApps() } }.onSuccess { apps = it }
        }
    }

    fun launchApp(id: String) = task("Opening $id…") { WebOsClient(requireDevice()).launch(id); "Opened $id" }
    fun closeApp(id: String) = task("Closing $id…") { WebOsClient(requireDevice()).close(id); "Closed $id" }
    fun uninstallApp(id: String) = task("Removing $id…", onDone = { refreshAppsQuietly() }) {
        WebOsClient(requireDevice()).uninstall(id); "Removed $id"
    }

    fun extendSession() = task("Extending Developer Mode session…") {
        val r = WebOsClient(requireDevice()).extendDevSession()
        "Developer Mode session extended" + if (r.isNotBlank() && r.length < 200) " ($r)" else ""
    }

    fun clearLog() = log.clear()

    // --- files -----------------------------------------------------------------------------

    fun displayName(uri: Uri): String {
        val ctx = getApplication<Application>()
        runCatching {
            ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0)?.let { return it }
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: "app.ipk"
    }

    private fun cacheFile(name: String): File {
        val dir = File(getApplication<Application>().cacheDir, "ipk").apply { mkdirs() }
        val safe = name.replace(Regex("""[^\w.@-]"""), "_").ifBlank { "app.ipk" }
        return File(dir, safe)
    }

    private fun copyToCache(uri: Uri, name: String): File {
        val out = cacheFile(name)
        val input = getApplication<Application>().contentResolver.openInputStream(uri)
            ?: throw IllegalStateException("Couldn't open $name")
        input.use { i -> out.outputStream().use { i.copyTo(it) } }
        return out
    }

    private fun download(link: String): File {
        var url = runCatching { URL(link) }.getOrNull()
        if (url == null || (url.protocol != "https" && url.protocol != "http")) throw IllegalArgumentException("Enter a full link starting with https://")
        // Follow redirects manually so https → https hops on other hosts (GitHub → CDN) work.
        repeat(8) {
            val conn = url!!.openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15000
            conn.readTimeout = 60000
            val code = conn.responseCode
            if (code in 300..399) {
                url = URL(url, conn.getHeaderField("Location"))
                conn.disconnect()
                return@repeat
            }
            if (code != 200) { conn.disconnect(); throw IllegalStateException("Download failed: HTTP $code") }
            val cd = conn.getHeaderField("Content-Disposition").orEmpty()
            val name = Regex("""filename\*?=(?:UTF-8'')?"?([^";]+)"?""", RegexOption.IGNORE_CASE).find(cd)?.groupValues?.get(1)
                ?: url!!.path.substringAfterLast('/').ifBlank { "app.ipk" }
            val out = cacheFile(Uri.decode(name))
            conn.inputStream.use { i -> out.outputStream().use { i.copyTo(it) } }
            conn.disconnect()
            return out
        }
        throw IllegalStateException("Too many redirects")
    }
}
