package com.shifamily.pocketagent.pdf

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.pdf.PdfRenderer
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.system.ErrnoException
import android.system.OsConstants
import android.util.LruCache
import com.shifamily.pocketagent.core.PdfAnnotationLimits
import com.shifamily.pocketagent.core.PdfPageMetrics
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Zero-unencrypted-temp-file `PdfRenderer` wrapper for PA-382.
 *
 * Keeps raw PDF bytes strictly in RAM and exposes a seekable `ParcelFileDescriptor` to
 * Android's `PdfRenderer` via `StorageManager.openProxyFileDescriptor` (public API 26+,
 * well below `minSdk 31`). Never writes unencrypted PDF bytes to flash/cacheDir, and
 * overwrites the backing `ByteArray` with zeros immediately on [close] (or App Lock).
 */
class InMemoryPdfDocument private constructor(
    private val rawBytes: ByteArray,
    private val proxyThread: HandlerThread,
    private val pfd: ParcelFileDescriptor,
    private val renderer: PdfRenderer,
    val pageMetrics: List<PdfPageMetrics>,
) : Closeable {

    val pageCount: Int
        get() = pageMetrics.size

    private val closed = AtomicBoolean(false)
    private val renderMutex = Mutex()
    private val resourceLock = Any()
    private var activeRenders: Int = 0
    private var resourcesReleased: Boolean = false

    // Bounded ~24 MiB in-memory rendered page bitmap cache; never calls Bitmap.recycle() so
    // Compose RenderThread finishes drawing safely before ART collects evicted bitmaps.
    private val bitmapCache = object : LruCache<Pair<Int, Int>, Bitmap>(MAX_CACHE_BYTES) {
        override fun sizeOf(key: Pair<Int, Int>, value: Bitmap): Int =
            max(1, value.allocationByteCount)
    }

    /**
     * Renders 0-based [pageIndex] to a crisp white-backed `ARGB_8888` bitmap scaled cleanly
     * to [targetWidthPx] (clamped to `[320, 2048]` px). Returns `null` if closed or out of bounds.
     */
    suspend fun renderPage(
        pageIndex: Int,
        targetWidthPx: Int,
    ): Bitmap? {
        if (closed.get() || pageIndex !in 0 until pageCount) return null
        val quantizedWidth = quantizeWidth(targetWidthPx)
        val cacheKey = pageIndex to quantizedWidth
        synchronized(bitmapCache) {
            bitmapCache.get(cacheKey)?.let { cached ->
                if (!cached.isRecycled) return cached
            }
        }

        return withContext(Dispatchers.IO) {
            renderMutex.withLock {
                if (closed.get()) return@withLock null
                synchronized(bitmapCache) {
                    bitmapCache.get(cacheKey)?.let { cached ->
                        if (!cached.isRecycled) return@withLock cached
                    }
                }
                val acquired = synchronized(resourceLock) {
                    if (closed.get() || resourcesReleased) {
                        false
                    } else {
                        activeRenders += 1
                        true
                    }
                }
                if (!acquired) return@withLock null
                try {
                    renderer.openPage(pageIndex).use { page ->
                        val pageW = max(1, page.width)
                        val pageH = max(1, page.height)
                        val scale = min(
                            quantizedWidth.toFloat() / pageW.toFloat(),
                            MAX_BITMAP_EDGE_PX.toFloat() / max(pageW, pageH).toFloat(),
                        ).coerceIn(0.25f, 4f)
                        val outW = max(1, (pageW * scale).roundToInt()).coerceAtMost(MAX_BITMAP_EDGE_PX)
                        val outH = max(1, (pageH * scale).roundToInt()).coerceAtMost(MAX_BITMAP_EDGE_PX)

                        val bmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
                        Canvas(bmp).drawColor(Color.WHITE)
                        val matrix = Matrix().apply {
                            setScale(outW.toFloat() / pageW.toFloat(), outH.toFloat() / pageH.toFloat())
                        }
                        page.render(bmp, null, matrix, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        if (!closed.get()) {
                            synchronized(bitmapCache) {
                                bitmapCache.put(cacheKey, bmp)
                            }
                        }
                        bmp
                    }
                } catch (_: OutOfMemoryError) {
                    synchronized(bitmapCache) { bitmapCache.evictAll() }
                    null
                } catch (_: Exception) {
                    null
                } finally {
                    val shouldRelease = synchronized(resourceLock) {
                        activeRenders -= 1
                        if (closed.get() && activeRenders == 0 && !resourcesReleased) {
                            resourcesReleased = true
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldRelease) {
                        releaseNativeResources()
                    }
                }
            }
        }
    }

    /**
     * Immediately marks the document closed and evicts cached bitmaps. Safely closes `PdfRenderer`,
     * `ParcelFileDescriptor`, proxy thread, and zeros RAM PDF bytes once any in-flight `renderPage`
     * finishes so `PdfRenderer` is never closed concurrently while rendering.
     */
    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        synchronized(bitmapCache) {
            bitmapCache.evictAll()
        }
        val shouldReleaseNow = synchronized(resourceLock) {
            if (activeRenders == 0 && !resourcesReleased) {
                resourcesReleased = true
                true
            } else {
                false
            }
        }
        if (shouldReleaseNow) {
            releaseNativeResources()
        }
    }

    private fun releaseNativeResources() {
        try {
            renderer.close()
        } catch (_: Exception) {
        }
        try {
            pfd.close()
        } catch (_: Exception) {
        }
        try {
            proxyThread.quitSafely()
        } catch (_: Exception) {
        }
        rawBytes.fill(0)
    }

    private fun quantizeWidth(widthPx: Int): Int {
        val clamped = widthPx.coerceIn(MIN_BITMAP_WIDTH_PX, MAX_BITMAP_EDGE_PX)
        return ((clamped + 63) / 64) * 64
    }

    companion object {
        private const val MIN_BITMAP_WIDTH_PX: Int = 320
        private const val MAX_BITMAP_EDGE_PX: Int = 2048
        private const val MAX_CACHE_BYTES: Int = 24 * 1024 * 1024 // 24 MiB

        /**
         * Opens [pdfBytes] strictly in RAM via `StorageManager.openProxyFileDescriptor`.
         * Takes ownership of a defensive copy (or caller's buffer) and zeros it on close or error.
         */
        @Throws(IOException::class)
        fun open(context: Context, pdfBytes: ByteArray): InMemoryPdfDocument {
            if (pdfBytes.isEmpty() || pdfBytes.size > PdfAnnotationLimits.MAX_PDF_BYTES) {
                throw IOException("PDF byte size out of bounds.")
            }
            val storageManager = context.getSystemService(StorageManager::class.java)
                ?: throw IOException("StorageManager unavailable for in-memory PDF descriptor.")

            val ownedBytes = pdfBytes.copyOf()
            val thread = HandlerThread("pa-pdf-proxy").apply { start() }
            val handler = Handler(thread.looper)

            val callback = object : ProxyFileDescriptorCallback() {
                override fun onGetSize(): Long = ownedBytes.size.toLong()

                override fun onRead(offset: Long, size: Int, data: ByteArray): Int {
                    if (offset < 0 || size < 0) {
                        throw ErrnoException("onRead", OsConstants.EINVAL)
                    }
                    if (offset >= ownedBytes.size.toLong() || size == 0) {
                        return 0
                    }
                    val available = (ownedBytes.size.toLong() - offset).coerceAtMost(size.toLong()).toInt()
                    System.arraycopy(ownedBytes, offset.toInt(), data, 0, available)
                    return available
                }

                override fun onRelease() {
                    ownedBytes.fill(0)
                }
            }

            var pfd: ParcelFileDescriptor? = null
            var renderer: PdfRenderer? = null
            try {
                pfd = storageManager.openProxyFileDescriptor(
                    ParcelFileDescriptor.MODE_READ_ONLY,
                    callback,
                    handler,
                )
                renderer = PdfRenderer(pfd)
                val count = renderer.pageCount.coerceAtMost(PdfAnnotationLimits.MAX_PAGES)
                if (count <= 0) {
                    throw IOException("PDF contains zero pages.")
                }
                val metrics = ArrayList<PdfPageMetrics>(count)
                for (i in 0 until count) {
                    renderer.openPage(i).use { page ->
                        val w = if (page.width > 0) page.width.toDouble() else 612.0
                        val h = if (page.height > 0) page.height.toDouble() else 792.0
                        metrics.add(
                            PdfPageMetrics(
                                pageNumber = i + 1,
                                widthPt = w,
                                heightPt = h,
                                rotationDegrees = 0,
                            ),
                        )
                    }
                }
                return InMemoryPdfDocument(
                    rawBytes = ownedBytes,
                    proxyThread = thread,
                    pfd = pfd,
                    renderer = renderer,
                    pageMetrics = metrics,
                )
            } catch (err: Throwable) {
                try {
                    renderer?.close()
                } catch (_: Exception) {
                }
                try {
                    pfd?.close()
                } catch (_: Exception) {
                }
                try {
                    thread.quitSafely()
                } catch (_: Exception) {
                }
                ownedBytes.fill(0)
                if (err is IOException) throw err
                throw IOException(err.message ?: "Could not open PDF document.", err)
            }
        }
    }
}
