package com.superculture.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

class LocalStreamProxyOfflineTest {

    private lateinit var tempRoot: File

    @Before
    fun setUp() {
        tempRoot = Files.createTempDirectory("sc-offline-test").toFile()
        LocalStreamProxy.testStorageRootDir = tempRoot
        LocalStreamProxy.start(null)
    }

    @After
    fun tearDown() {
        LocalStreamProxy.stop()
        LocalStreamProxy.testStorageRootDir = null
        tempRoot.deleteRecursively()
    }

    @Test
    fun `rejects missing token and path traversal on local route`() {
        val port = LocalStreamProxy.port
        val secret = LocalStreamProxy.secret

        // Missing token -> 403
        val unauthConn = URL("http://127.0.0.1:$port/local/abc12345").openConnection() as HttpURLConnection
        assertEquals(403, unauthConn.responseCode)
        unauthConn.disconnect()

        // Path traversal -> 400
        val travConn = URL("http://127.0.0.1:$port/local/..%2F..%2Fetc%2Fpasswd?k=$secret").openConnection() as HttpURLConnection
        assertEquals(400, travConn.responseCode)
        travConn.disconnect()
    }

    @Test
    fun `serves HTTP 206 byte ranges from durable local download`() {
        val downloadsDir = File(tempRoot, "downloads").apply { mkdirs() }
        val payload = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".toByteArray(Charsets.US_ASCII)
        File(downloadsDir, "track12345.m4a").writeBytes(payload)

        val port = LocalStreamProxy.port
        val secret = LocalStreamProxy.secret
        val conn = URL("http://127.0.0.1:$port/local/track12345?k=$secret").openConnection() as HttpURLConnection
        conn.setRequestProperty("Range", "bytes=10-19")
        assertEquals(206, conn.responseCode)
        assertEquals("bytes 10-19/${payload.size}", conn.getHeaderField("Content-Range"))
        assertEquals("bytes", conn.getHeaderField("Accept-Ranges"))
        val body = conn.inputStream.readBytes().toString(Charsets.US_ASCII)
        assertEquals("ABCDEFGHIJ", body)
        conn.disconnect()
    }

    @Test
    fun `evictAudioCache trims oldest cache files without touching downloads`() {
        val downloadsDir = File(tempRoot, "downloads").apply { mkdirs() }
        val cacheDir = File(tempRoot, "cache/audio_cache").apply { mkdirs() }

        val durable = File(downloadsDir, "durable01.m4a").apply { writeBytes(ByteArray(200)) }
        val oldCache = File(cacheDir, "oldcache1.m4a").apply {
            writeBytes(ByteArray(150))
            setLastModified(1000L)
        }
        val newCache = File(cacheDir, "newcache1.m4a").apply {
            writeBytes(ByteArray(150))
            setLastModified(9000L)
        }

        val evicted = LocalStreamProxy.evictAudioCache(cacheDir, 180L)
        assertEquals(150L, evicted)
        assertFalse("Oldest cache file should be evicted", oldCache.exists())
        assertTrue("Newest cache file should remain", newCache.exists())
        assertTrue("Durable download must never be evicted", durable.exists())
    }
}
