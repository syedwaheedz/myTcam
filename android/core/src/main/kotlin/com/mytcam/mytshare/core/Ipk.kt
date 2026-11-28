package com.mytcam.mytshare.core

import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.File
import java.io.InputStream
import java.util.zip.GZIPInputStream

/** Reads the app id ("Package:" field) from a webOS .ipk (an ar archive holding control.tar.gz). */
object Ipk {
    fun isIpk(file: File): Boolean = runCatching {
        file.inputStream().use { val b = ByteArray(8); DataInputStream(it).readFully(b); String(b, Charsets.US_ASCII) == "!<arch>\n" }
    }.getOrDefault(false)

    fun appId(file: File): String? = runCatching { file.inputStream().buffered().use(::readAppId) }.getOrNull()
        ?: fromFileName(file.name)

    fun fromFileName(name: String): String? =
        Regex("""^(.+?)_\d[\w.]*_\w+\.ipk$""", RegexOption.IGNORE_CASE).find(name)?.groupValues?.get(1)

    private fun readAppId(input: InputStream): String? {
        val data = DataInputStream(input)
        val magic = ByteArray(8).also { data.readFully(it) }
        if (String(magic, Charsets.US_ASCII) != "!<arch>\n") return null
        val header = ByteArray(60)
        while (true) {
            if (data.read(header, 0, 1) <= 0) return null
            data.readFully(header, 1, 59)
            val name = String(header, 0, 16, Charsets.US_ASCII).trim().trimEnd('/')
            val size = String(header, 48, 10, Charsets.US_ASCII).trim().toLong()
            if (name.startsWith("control.tar")) {
                val body = ByteArray(size.toInt()).also { data.readFully(it) }
                if (!name.endsWith(".gz")) return null
                return controlPackage(GZIPInputStream(ByteArrayInputStream(body)))
            }
            skipFully(data, size + (size % 2)) // members are 2-byte aligned
        }
    }

    private fun skipFully(input: InputStream, count: Long) {
        var left = count
        while (left > 0) {
            val n = input.skip(left)
            if (n <= 0) { if (input.read() < 0) throw java.io.EOFException(); left-- } else left -= n
        }
    }

    private fun controlPackage(tar: InputStream): String? {
        val data = DataInputStream(tar)
        val block = ByteArray(512)
        while (true) {
            try { data.readFully(block) } catch (e: Exception) { return null }
            if (block.all { it == 0.toByte() }) return null
            val name = String(block, 0, 100, Charsets.US_ASCII).trimEnd('\u0000').removePrefix("./")
            val size = String(block, 124, 12, Charsets.US_ASCII).trim('\u0000', ' ').ifEmpty { "0" }.toLong(8)
            val padded = (size + 511) / 512 * 512
            if (name == "control") {
                val text = String(ByteArray(size.toInt()).also { data.readFully(it) })
                return text.lineSequence().firstOrNull { it.startsWith("Package:") }?.substringAfter(':')?.trim()
            }
            skipFully(data, padded)
        }
    }
}
