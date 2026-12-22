package com.superculture.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@CapacitorPlugin(name = "StreamProxy")
class StreamProxyPlugin : Plugin() {

    companion object {
        private var instanceRef: WeakReference<StreamProxyPlugin>? = null
        private val downloadExecutor = Executors.newFixedThreadPool(2)
        private val activeCancels = ConcurrentHashMap<String, AtomicBoolean>()
        private const val CHUNK_SIZE = 1048576L // 1 MiB bounded chunks

        @JvmStatic
        fun emitMediaAction(action: String, seekTime: Double?) {
            val plugin = instanceRef?.get() ?: return
            val payload = JSObject().apply {
                put("action", action)
                if (seekTime != null) {
                    put("seekTime", seekTime)
                }
            }
            plugin.notifyListeners("mediaAction", payload, true)
        }

        @JvmStatic
        fun emitDownloadProgress(videoId: String, bytesDownloaded: Long, totalBytes: Long, percent: Int) {
            val plugin = instanceRef?.get() ?: return
            val payload = JSObject().apply {
                put("videoId", videoId)
                put("bytesDownloaded", bytesDownloaded)
                put("totalBytes", totalBytes)
                put("percent", percent)
            }
            plugin.notifyListeners("downloadProgress", payload, true)
        }
    }

    override fun load() {
        super.load()
        instanceRef = WeakReference(this)
    }

    @PluginMethod
    fun getProxyUrl(call: PluginCall) {
        val port = LocalStreamProxy.start(context)
        val secret = LocalStreamProxy.secret
        val ret = JSObject()
        ret.put("baseUrl", "http://127.0.0.1:$port")
        ret.put("port", port)
        ret.put("secret", secret)
        call.resolve(ret)
    }

    @PluginMethod
    fun getProxyPort(call: PluginCall) {
        val port = LocalStreamProxy.start(context)
        val secret = LocalStreamProxy.secret
        val ret = JSObject()
        ret.put("port", port)
        ret.put("baseUrl", "http://127.0.0.1:$port")
        ret.put("secret", secret)
        call.resolve(ret)
    }

    @PluginMethod
    fun updateMetadata(call: PluginCall) {
        val title = call.getString("title", "Super Culture") ?: "Super Culture"
        val artist = call.getString("artist", "Super Culture Radio") ?: "Super Culture Radio"
        val album = call.getString("album", "Super Culture Stream") ?: "Super Culture Stream"
        val artworkUrl = call.getString("artworkUrl", "") ?: ""
        val duration = call.getDouble("duration", 0.0) ?: 0.0

        context?.let { ctx ->
            MediaPlaybackService.updateMetadata(ctx, title, artist, album, artworkUrl, duration)
        }
        call.resolve()
    }

    @PluginMethod
    fun updatePlaybackState(call: PluginCall) {
        val isPlaying = call.getBoolean("isPlaying", true) ?: true
        val position = call.getDouble("position", 0.0) ?: 0.0
        val duration = call.getDouble("duration", 0.0) ?: 0.0

        context?.let { ctx ->
            MediaPlaybackService.updatePlaybackState(ctx, isPlaying, position, duration)
        }
        call.resolve()
    }

    @PluginMethod
    fun startForegroundService(call: PluginCall) {
        val title = call.getString("title", "Super Culture") ?: "Super Culture"
        val artist = call.getString("artist", "Playing Audio") ?: "Playing Audio"
        context?.let { ctx ->
            MediaPlaybackService.start(ctx, title, artist)
        }
        call.resolve()
    }

    @PluginMethod
    fun stopForegroundService(call: PluginCall) {
        context?.let { ctx ->
            MediaPlaybackService.stop(ctx)
        }
        call.resolve()
    }

    @PluginMethod
    fun setAudioCacheMaxBytes(call: PluginCall) {
        val maxBytes = (call.getDouble("maxBytes", 268435456.0) ?: 268435456.0).toLong().coerceAtLeast(0L)
        LocalStreamProxy.audioCacheMaxBytes = maxBytes
        LocalStreamProxy.getAudioCacheDir(context)?.let { dir ->
            LocalStreamProxy.evictAudioCache(dir, maxBytes)
        }
        val ret = JSObject()
        ret.put("maxBytes", maxBytes)
        call.resolve(ret)
    }

    @PluginMethod
    fun hasLocalDownload(call: PluginCall) {
        val videoId = call.getString("videoId", "") ?: ""
        val hasDownload = LocalStreamProxy.hasLocalDownloadFile(videoId, context)
        val hasCache = !hasDownload && LocalStreamProxy.findLocalAudioFile(videoId, context) != null
        val ret = JSObject()
        ret.put("exists", hasDownload || hasCache)
        ret.put("isDurable", hasDownload)
        if (hasDownload || hasCache) {
            val port = LocalStreamProxy.start(context)
            val secret = LocalStreamProxy.secret
            ret.put("localUrl", "http://127.0.0.1:$port/local/$videoId?k=$secret")
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun deleteLocalDownload(call: PluginCall) {
        val videoId = call.getString("videoId", "") ?: ""
        if (!LocalStreamProxy.isSafeVideoId(videoId)) {
            call.reject("Invalid videoId")
            return
        }
        var deleted = false
        LocalStreamProxy.getDownloadsDir(context)?.let { dir ->
            val f = File(dir, "$videoId.m4a")
            val tmp = File(dir, "$videoId.m4a.tmp")
            if (tmp.exists()) tmp.delete()
            if (f.exists()) deleted = f.delete()
        }
        val ret = JSObject()
        ret.put("deleted", deleted)
        call.resolve(ret)
    }

    @PluginMethod
    fun getStorageStats(call: PluginCall) {
        var downloadsBytes = 0L
        var downloadsCount = 0
        var cacheBytes = 0L
        var cacheCount = 0

        LocalStreamProxy.getDownloadsDir(context)?.listFiles { f -> f.isFile && f.name.endsWith(".m4a") }?.forEach {
            downloadsBytes += it.length()
            downloadsCount += 1
        }
        LocalStreamProxy.getAudioCacheDir(context)?.listFiles { f -> f.isFile && f.name.endsWith(".m4a") }?.forEach {
            cacheBytes += it.length()
            cacheCount += 1
        }

        val ret = JSObject()
        ret.put("downloadsBytes", downloadsBytes)
        ret.put("downloadsCount", downloadsCount)
        ret.put("cacheBytes", cacheBytes)
        ret.put("cacheCount", cacheCount)
        call.resolve(ret)
    }

    @PluginMethod
    fun clearAudioCache(call: PluginCall) {
        var clearedBytes = 0L
        LocalStreamProxy.getAudioCacheDir(context)?.listFiles { f -> f.isFile && f.name.endsWith(".m4a") }?.forEach {
            val size = it.length()
            if (it.delete()) clearedBytes += size
        }
        val ret = JSObject()
        ret.put("clearedBytes", clearedBytes)
        call.resolve(ret)
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        val videoId = call.getString("videoId", "") ?: ""
        activeCancels[videoId]?.set(true)
        LocalStreamProxy.getDownloadsDir(context)?.let { dir ->
            val tmp = File(dir, "$videoId.m4a.tmp")
            if (tmp.exists()) tmp.delete()
        }
        val ret = JSObject()
        ret.put("cancelled", true)
        call.resolve(ret)
    }

    @PluginMethod
    fun downloadTrackToDisk(call: PluginCall) {
        val videoId = call.getString("videoId", "") ?: ""
        val url = call.getString("url", "") ?: ""
        val userAgent = call.getString("userAgent", LocalStreamProxy.DEFAULT_USER_AGENT)
            ?: LocalStreamProxy.DEFAULT_USER_AGENT

        if (!LocalStreamProxy.isSafeVideoId(videoId)) {
            call.reject("Invalid videoId")
            return
        }
        if (url.isEmpty()) {
            call.reject("Download URL is required")
            return
        }

        val downloadsDir = LocalStreamProxy.getDownloadsDir(context)
        if (downloadsDir == null) {
            call.reject("Storage directory unavailable")
            return
        }

        val finalFile = File(downloadsDir, "$videoId.m4a")
        if (finalFile.exists() && finalFile.length() > 0L) {
            val port = LocalStreamProxy.start(context)
            val secret = LocalStreamProxy.secret
            val ret = JSObject()
            ret.put("videoId", videoId)
            ret.put("bytesDownloaded", finalFile.length())
            ret.put("localUrl", "http://127.0.0.1:$port/local/$videoId?k=$secret")
            call.resolve(ret)
            return
        }

        val tmpFile = File(downloadsDir, "$videoId.m4a.tmp")
        val cancelFlag = AtomicBoolean(false)
        activeCancels[videoId] = cancelFlag

        downloadExecutor.execute {
            var totalBytes = -1L
            var downloaded = 0L
            try {
                // Probe total length first
                val probeConn = URL(url).openConnection() as HttpURLConnection
                probeConn.requestMethod = "GET"
                probeConn.setRequestProperty("User-Agent", userAgent)
                probeConn.setRequestProperty("Range", "bytes=0-1")
                probeConn.connectTimeout = 10000
                probeConn.readTimeout = 10000
                probeConn.connect()

                val cr = probeConn.getHeaderField("Content-Range")
                if (!cr.isNullOrEmpty() && cr.contains('/')) {
                    totalBytes = cr.substringAfterLast('/').trim().toLongOrNull() ?: -1L
                }
                if (totalBytes <= 0L) {
                    totalBytes = probeConn.contentLengthLong
                }
                try { probeConn.inputStream.close() } catch (_: Exception) {}
                probeConn.disconnect()

                if (tmpFile.exists()) tmpFile.delete()
                FileOutputStream(tmpFile).use { fos ->
                    val buffer = ByteArray(16384)
                    var pos = 0L
                    var lastPercent = -1

                    while (!cancelFlag.get()) {
                        val conn = URL(url).openConnection() as HttpURLConnection
                        conn.requestMethod = "GET"
                        conn.setRequestProperty("User-Agent", userAgent)
                        val chunkEnd = if (totalBytes > 0L) minOf(pos + CHUNK_SIZE - 1L, totalBytes - 1L) else pos + CHUNK_SIZE - 1L
                        conn.setRequestProperty("Range", "bytes=$pos-$chunkEnd")
                        conn.connectTimeout = 10000
                        conn.readTimeout = 15000
                        conn.connect()

                        val status = conn.responseCode
                        if (status != 200 && status != 206) {
                            conn.disconnect()
                            throw RuntimeException("Upstream HTTP $status while downloading")
                        }

                        var chunkRead = 0L
                        try {
                            conn.inputStream.use { input ->
                                var read = input.read(buffer)
                                while (read != -1) {
                                    if (cancelFlag.get()) break
                                    fos.write(buffer, 0, read)
                                    chunkRead += read.toLong()
                                    downloaded += read.toLong()
                                    if (totalBytes > 0L) {
                                        val pct = ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                                        if (pct != lastPercent) {
                                            lastPercent = pct
                                            emitDownloadProgress(videoId, downloaded, totalBytes, pct)
                                        }
                                    }
                                    read = input.read(buffer)
                                }
                            }
                        } finally {
                            conn.disconnect()
                        }

                        if (cancelFlag.get()) break
                        if (chunkRead <= 0L) break
                        pos += chunkRead
                        if (totalBytes > 0L && pos >= totalBytes) break
                        if (status == 200) break
                    }
                    fos.flush()
                }

                if (cancelFlag.get()) {
                    if (tmpFile.exists()) tmpFile.delete()
                    call.reject("Download cancelled")
                    return@execute
                }

                if (totalBytes > 0L && downloaded < totalBytes) {
                    if (tmpFile.exists()) tmpFile.delete()
                    call.reject("Incomplete download ($downloaded / $totalBytes bytes)")
                    return@execute
                }

                if (!tmpFile.renameTo(finalFile)) {
                    if (tmpFile.exists()) tmpFile.delete()
                    call.reject("Failed to commit downloaded file")
                    return@execute
                }

                emitDownloadProgress(videoId, downloaded, if (totalBytes > 0L) totalBytes else downloaded, 100)
                val port = LocalStreamProxy.start(context)
                val secret = LocalStreamProxy.secret
                val ret = JSObject()
                ret.put("videoId", videoId)
                ret.put("bytesDownloaded", downloaded)
                ret.put("localUrl", "http://127.0.0.1:$port/local/$videoId?k=$secret")
                call.resolve(ret)
            } catch (e: Exception) {
                if (tmpFile.exists()) tmpFile.delete()
                call.reject("Download failed: ${e.message}")
            } finally {
                activeCancels.remove(videoId)
            }
        }
    }
}
