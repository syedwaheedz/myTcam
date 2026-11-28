package com.mytcam.mytshare

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.FileOpen
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Timer
import androidx.compose.material.icons.filled.Tv
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mytcam.mytshare.core.InstalledApp

class MainActivity : ComponentActivity() {
    private val vm: MainViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) handleIntent(intent)
        setContent { AppTheme { MainScreen(vm) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    /** Files shared to the app, or opened with it, are offered for install. */
    private fun handleIntent(intent: Intent?) {
        val uri: Uri? = when (intent?.action) {
            Intent.ACTION_SEND -> if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            Intent.ACTION_VIEW -> intent.data
            else -> null
        }
        if (uri != null) {
            vm.pending = PendingFile(uri, vm.displayName(uri))
        } else if (intent?.action == Intent.ACTION_SEND) {
            // A shared link (e.g. "Share" on a GitHub release asset in the browser)
            intent.getStringExtra(Intent.EXTRA_TEXT)?.let { text ->
                Regex("""https?://\S+""").find(text)?.value?.let { vm.installUrl(it) }
            }
        }
    }
}

@Composable
fun AppTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val ctx = LocalContext.current
    val scheme = when {
        Build.VERSION.SDK_INT >= 31 -> if (dark) dynamicDarkColorScheme(ctx) else dynamicLightColorScheme(ctx)
        dark -> darkColorScheme(primary = Color(0xFFFF4D7A))
        else -> lightColorScheme(primary = Color(0xFFC4003D))
    }
    MaterialTheme(colorScheme = scheme, content = content)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MainScreen(vm: MainViewModel) {
    var showPair by rememberSaveable { mutableStateOf(vm.devices.isEmpty()) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) vm.installUri(uri)
    }

    Scaffold(
        topBar = {
            TopAppBar(title = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.Tv, null, tint = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.width(10.dp))
                    Text("myTShare", fontWeight = FontWeight.SemiBold)
                }
            })
        },
    ) { padding ->
        Column(
            Modifier
                .padding(padding)
                .fillMaxSize()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            vm.busy?.let { label ->
                Column {
                    Text(label, style = MaterialTheme.typography.bodyMedium)
                    Spacer(Modifier.height(6.dp))
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            }

            ScreenCard(vm, onPair = { showPair = true })

            Section("Send an app") {
                Button(
                    onClick = { picker.launch(arrayOf("*/*")) },
                    enabled = vm.selected != null && vm.busy == null,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                ) {
                    Icon(Icons.Filled.FileOpen, null)
                    Spacer(Modifier.width(8.dp))
                    Text("Choose .ipk file")
                }
                Spacer(Modifier.height(12.dp))
                var link by rememberSaveable { mutableStateOf("") }
                OutlinedTextField(
                    value = link,
                    onValueChange = { link = it },
                    label = { Text("…or paste a download link") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                FilledTonalButton(
                    onClick = { vm.installUrl(link); link = "" },
                    enabled = link.isNotBlank() && vm.selected != null && vm.busy == null,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(Icons.Filled.Link, null)
                    Spacer(Modifier.width(8.dp))
                    Text("Install from link")
                }
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 8.dp)) {
                    Text("Open on screen after installing", Modifier.weight(1f))
                    Switch(checked = vm.launchAfterInstall, onCheckedChange = vm::setLaunchAfter)
                }
                Text(
                    "Tip: you can also share an .ipk to myTShare from Files, Downloads or your browser.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            AppsCard(vm)
            LogCard(vm)
            Spacer(Modifier.height(24.dp))
        }
    }

    if (showPair) PairDialog(vm, onDismiss = { showPair = false })

    vm.pending?.let { file ->
        AlertDialog(
            onDismissRequest = { vm.pending = null },
            title = { Text("Install on ${vm.selected?.name ?: "screen"}?") },
            text = { Text(if (vm.selected == null) "Pair a screen first, then share the file again." else file.name) },
            confirmButton = {
                TextButton(
                    enabled = vm.selected != null,
                    onClick = { vm.pending = null; vm.installUri(file.uri, file.name) },
                ) { Text("Install") }
            },
            dismissButton = { TextButton(onClick = { vm.pending = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Section(title: String, trailing: @Composable () -> Unit = {}, content: @Composable () -> Unit) {
    Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                trailing()
            }
            Spacer(Modifier.height(12.dp))
            content()
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ScreenCard(vm: MainViewModel, onPair: () -> Unit) {
    Section("Screen") {
        val d = vm.selected
        if (d == null) {
            Text("No screen paired yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            var open by remember { mutableStateOf(false) }
            Column {
                OutlinedButton(onClick = { open = true }, modifier = Modifier.fillMaxWidth()) {
                    Text("${d.name}  ·  ${d.host}", Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(Icons.Filled.ArrowDropDown, null)
                }
                DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                    vm.devices.forEach { dev ->
                        DropdownMenuItem(text = { Text("${dev.name}  ·  ${dev.host}") }, onClick = { vm.select(dev.name); open = false })
                    }
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilledTonalButton(onClick = onPair, enabled = vm.busy == null) {
                Icon(Icons.Filled.Add, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Pair screen")
            }
            if (d != null) {
                OutlinedButton(onClick = vm::extendSession, enabled = vm.busy == null) {
                    Icon(Icons.Filled.Timer, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("Extend dev session")
                }
                var confirm by remember { mutableStateOf(false) }
                TextButton(onClick = { confirm = true }) { Text("Forget") }
                if (confirm) AlertDialog(
                    onDismissRequest = { confirm = false },
                    title = { Text("Forget ${d.name}?") },
                    text = { Text("You'll need the Developer Mode passphrase to pair it again.") },
                    confirmButton = { TextButton(onClick = { confirm = false; vm.removeSelected() }) { Text("Forget") } },
                    dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel") } },
                )
            }
        }
    }
}

@Composable
private fun AppsCard(vm: MainViewModel) {
    Section("Installed apps", trailing = {
        IconButton(onClick = vm::loadApps, enabled = vm.selected != null && vm.busy == null) { Icon(Icons.Filled.Refresh, "Refresh") }
    }) {
        val apps = vm.apps
        when {
            apps == null -> Text("Tap ↻ to see the apps you've installed.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            apps.isEmpty() -> Text("No sideloaded apps yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            else -> apps.forEachIndexed { i, app ->
                if (i > 0) HorizontalDivider(Modifier.padding(vertical = 6.dp))
                AppRow(app, vm)
            }
        }
    }
}

@Composable
private fun AppRow(app: InstalledApp, vm: MainViewModel) {
    var confirm by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(app.title.ifBlank { app.id }, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("${app.id}  ${app.version}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        val enabled = vm.busy == null
        IconButton(onClick = { vm.launchApp(app.id) }, enabled = enabled) { Icon(Icons.Filled.PlayArrow, "Open") }
        IconButton(onClick = { vm.closeApp(app.id) }, enabled = enabled) { Icon(Icons.Filled.Stop, "Close") }
        IconButton(onClick = { confirm = true }, enabled = enabled) { Icon(Icons.Filled.Delete, "Uninstall") }
    }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text("Uninstall ${app.title.ifBlank { app.id }}?") },
        confirmButton = { TextButton(onClick = { confirm = false; vm.uninstallApp(app.id) }) { Text("Uninstall") } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel") } },
    )
}

@Composable
private fun LogCard(vm: MainViewModel) {
    Section("Activity", trailing = { if (vm.log.isNotEmpty()) TextButton(onClick = vm::clearLog) { Text("Clear") } }) {
        if (vm.log.isEmpty()) Text("Ready.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        vm.log.take(30).forEach { line ->
            val color = when {
                line.error -> MaterialTheme.colorScheme.error
                line.ok -> Color(0xFF2E9E4F)
                else -> MaterialTheme.colorScheme.onSurfaceVariant
            }
            Text("${line.time}  ${line.text}", color = color, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(vertical = 2.dp))
        }
    }
}

@Composable
private fun PairDialog(vm: MainViewModel, onDismiss: () -> Unit) {
    var name by rememberSaveable { mutableStateOf(if (vm.devices.isEmpty()) "UltraGear" else "") }
    var host by rememberSaveable { mutableStateOf("") }
    var pass by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = { if (vm.busy == null) onDismiss() },
        title = { Text("Pair a screen") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "On the screen: open the Developer Mode app (from the LG Content Store), sign in, turn on Dev Mode Status, " +
                        "then turn on Key Server. Enter the IP and passphrase it shows. Your phone must be on the same Wi-Fi.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(
                    host, { host = it.trim() }, label = { Text("IP address") }, placeholder = { Text("192.168.1.40") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    pass, { pass = it.trim() }, label = { Text("Passphrase") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (vm.busy != null) LinearProgressIndicator(Modifier.fillMaxWidth())
                vm.log.firstOrNull()?.takeIf { it.error }?.let { Text(it.text, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            TextButton(
                enabled = vm.busy == null && name.isNotBlank() && host.isNotBlank() && pass.isNotBlank(),
                onClick = { vm.pair(name, host, pass, onSuccess = onDismiss) },
            ) { Text("Pair") }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = vm.busy == null) { Text("Cancel") } },
    )
}
