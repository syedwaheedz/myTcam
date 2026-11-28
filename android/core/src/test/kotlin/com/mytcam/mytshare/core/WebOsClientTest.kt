package com.mytcam.mytshare.core

import com.sun.net.httpserver.HttpServer
import org.apache.sshd.common.file.virtualfs.VirtualFileSystemFactory
import org.apache.sshd.server.Environment
import org.apache.sshd.server.ExitCallback
import org.apache.sshd.server.SshServer
import org.apache.sshd.server.channel.ChannelSession
import org.apache.sshd.server.command.Command
import org.apache.sshd.server.keyprovider.SimpleGeneratorHostKeyProvider
import org.apache.sshd.sftp.server.SftpSubsystemFactory
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * End-to-end test against a fake webOS screen: an HTTP key server like the Developer Mode app's,
 * and an SSH server that answers luna-send-pub the way the screen does.
 */
class WebOsClientTest {
    private val passphrase = "A1B2C3"
    private val pem = javaClass.getResource("/webos_rsa_test")!!.readText()
    private lateinit var root: Path
    private lateinit var ssh: SshServer
    private lateinit var http: HttpServer
    private val commands = mutableListOf<String>()
    private val installedIpks = mutableListOf<String>()
    private var installFails = false

    @Before
    fun setUp() {
        root = Files.createTempDirectory("fake-webos")
        http = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/webos_rsa") { ex ->
                val body = pem.toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong()); ex.responseBody.use { it.write(body) }
            }
            createContext("/reset") { ex ->
                val ok = ex.requestURI.query == "sessionToken=TOKEN123"
                val body = (if (ok) "{\"result\":\"success\"}" else "bad token").toByteArray()
                ex.sendResponseHeaders(if (ok) 200 else 400, body.size.toLong()); ex.responseBody.use { it.write(body) }
            }
            start()
        }
        ssh = SshServer.setUpDefaultServer().apply {
            host = "127.0.0.1"
            port = 0
            keyPairProvider = SimpleGeneratorHostKeyProvider(root.resolve("hostkey")).apply { algorithm = "RSA" }
            setPublickeyAuthenticator { user, _, _ -> user == "prisoner" }
            subsystemFactories = listOf(SftpSubsystemFactory())
            fileSystemFactory = VirtualFileSystemFactory(root)
            setCommandFactory { _, cmd -> FakeCommand(cmd) }
            start()
        }
    }

    @After
    fun tearDown() {
        ssh.stop(true)
        http.stop(0)
        root.toFile().deleteRecursively()
    }

    private fun device() = Device("test", "127.0.0.1", pem, passphrase, ssh.port, http.address.port)

    private fun ipk(): File {
        val f = Files.createTempFile("hello", ".ipk").toFile()
        javaClass.getResourceAsStream("/hello.ipk")!!.use { input -> f.outputStream().use { input.copyTo(it) } }
        return File(f.parentFile, "com.mytcam.hellotv_1.0.0_all.ipk").also { f.renameTo(it) }
    }

    @Test
    fun readsAppIdFromIpk() {
        assertEquals("com.mytcam.hellotv", Ipk.appId(ipk()))
        assertTrue(Ipk.isIpk(ipk()))
    }

    @Test
    fun pairsWithKeyServerAndPassphrase() {
        val d = WebOsClient.pair("tv", "127.0.0.1", passphrase, http.address.port, ssh.port)
        assertEquals(pem, d.privateKeyPem)
    }

    @Test
    fun rejectsWrongPassphrase() {
        val e = assertFailsWith<WebOsException> { WebOsClient.pair("tv", "127.0.0.1", "WRONG1", http.address.port, ssh.port) }
        assertTrue(e.message!!.contains("Wrong passphrase"))
    }

    @Test
    fun installsUploadsAndCleansUp() {
        val steps = mutableListOf<String>()
        val id = WebOsClient(device()).install(ipk()) { steps += it }
        assertEquals("com.mytcam.hellotv", id)
        assertEquals(listOf("/media/developer/temp/com.mytcam.hellotv_1.0.0_all.ipk"), installedIpks)
        assertTrue(steps.contains("installing"))
        assertTrue(commands.any { it.startsWith("/bin/rm -f") })
        assertTrue(!root.resolve("media/developer/temp/com.mytcam.hellotv_1.0.0_all.ipk").toFile().exists())
    }

    @Test
    fun reportsInstallFailure() {
        installFails = true
        val e = assertFailsWith<WebOsException> { WebOsClient(device()).install(ipk()) }
        assertTrue(e.message!!.contains("bad package"), e.message)
    }

    @Test
    fun listsLaunchesClosesAndRemovesApps() {
        val client = WebOsClient(device())
        assertEquals(listOf(InstalledApp("com.mytcam.hellotv", "Hello TV", "1.0.0")), client.listApps())
        client.launch("com.mytcam.hellotv")
        client.close("com.mytcam.hellotv")
        client.uninstall("com.mytcam.hellotv")
        assertTrue(commands.any { it.contains("applicationManager/launch") && it.contains("\"id\":\"com.mytcam.hellotv\"") })
        assertTrue(commands.any { it.contains("dev/closeByAppId") })
        assertTrue(commands.any { it.contains("appInstallService/dev/remove") })
    }

    @Test
    fun surfacesLunaErrors() {
        val e = assertFailsWith<WebOsException> { WebOsClient(device()).launch("com.missing.app") }
        assertEquals("App not found", e.message)
    }

    @Test
    fun extendsDevSession() {
        val r = WebOsClient(device()).extendDevSession("http://127.0.0.1:${http.address.port}/reset")
        assertEquals("{\"result\":\"success\"}", r)
    }

    /** Mimics the screen's shell for the handful of commands the client sends. */
    private inner class FakeCommand(private val cmd: String) : Command, Runnable {
        private lateinit var input: InputStream
        private lateinit var out: OutputStream
        private lateinit var err: OutputStream
        private lateinit var exit: ExitCallback
        @Volatile private var destroyed = false

        override fun setInputStream(i: InputStream) { input = i }
        override fun setOutputStream(o: OutputStream) { out = o }
        override fun setErrorStream(e: OutputStream) { err = e }
        override fun setExitCallback(c: ExitCallback) { exit = c }
        override fun start(channel: ChannelSession, env: Environment) { Thread(this).start() }
        override fun destroy(channel: ChannelSession) { destroyed = true }

        private fun say(line: String) { out.write((line + "\n").toByteArray()); out.flush() }

        override fun run() {
            synchronized(commands) { commands += cmd }
            try {
                when {
                    cmd == "echo ok" -> say("ok")
                    cmd.startsWith("/bin/mkdir -p ") -> File(root.toFile(), cmd.removePrefix("/bin/mkdir -p ")).mkdirs()
                    cmd.startsWith("/bin/rm -f ") -> File(root.toFile(), cmd.removePrefix("/bin/rm -f ").trim('\'')).delete()
                    cmd == "cat /var/luna/preferences/devmode_enabled" -> say("TOKEN123")
                    cmd.startsWith("/usr/bin/luna-send-pub") -> luna()
                    else -> { err.write("unknown command\n".toByteArray()); err.flush(); exit.onExit(127); return }
                }
                exit.onExit(0)
            } catch (e: Exception) {
                if (!destroyed) exit.onExit(1, e.message)
            }
        }

        private fun luna() {
            val interactive = cmd.contains(" -i ")
            val params = cmd.substringAfter(" '").removeSuffix("'")
            when {
                cmd.contains("appInstallService/dev/install") -> {
                    val path = Regex("\"ipkUrl\":\"([^\"]+)\"").find(params)!!.groupValues[1]
                    check(File(root.toFile(), path).exists()) { "ipk was not uploaded" }
                    installedIpks += path
                    say("""{"returnValue":true,"subscribed":true}""")
                    // pretty-printed across lines, like real luna-send output can be
                    say("{\n\"returnValue\": true,\n\"details\": {\"state\": \"installing\"}\n}")
                    if (installFails) say("""{"returnValue":true,"details":{"state":"install failed","reason":"bad package"}}""")
                    else say("""{"returnValue":true,"details":{"state":"installed"}}""")
                }
                cmd.contains("applicationManager/dev/listApps") ->
                    say("""{"returnValue":true,"apps":[{"id":"com.mytcam.hellotv","title":"Hello TV","version":"1.0.0","visible":true},{"id":"hidden.svc","visible":false}]}""")
                cmd.contains("applicationManager/launch") && params.contains("com.missing.app") ->
                    say("""{"returnValue":false,"errorText":"App not found"}""")
                cmd.contains("applicationManager/launch") || cmd.contains("dev/closeByAppId") -> say("""{"returnValue":true}""")
                cmd.contains("appInstallService/dev/remove") -> {
                    say("""{"returnValue":true,"details":{"state":"removing"}}""")
                    say("""{"returnValue":true,"details":{"state":"removed"}}""")
                }
            }
            // An interactive luna-send keeps running until the client hangs up.
            while (interactive && !destroyed) Thread.sleep(50)
        }
    }
}
