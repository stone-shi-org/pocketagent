package com.shifamily.pocketagent.ui.fastpath

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.BrokenImage
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeChatImageLimits
import com.shifamily.pocketagent.core.NativeInlineImageData
import com.shifamily.pocketagent.core.NativeMarkdownImageResolution
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.max

/**
 * Target passed to [com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen] when a user
 * taps an inline or same-origin server image inside a native chat message.
 */
sealed class ChatImagePreviewTarget {
    data class ServerImage(
        val url: String,
        val filename: String,
        val mimeType: String,
    ) : ChatImagePreviewTarget()

    data class InlineImage(
        val inlineData: NativeInlineImageData,
        val filename: String,
    ) : ChatImagePreviewTarget()

    /** Rendered offline Mermaid diagram PNG bytes inspected in [com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen]. */
    data class RenderedImage(
        val pngBytes: ByteArray,
        val filename: String,
        val mimeType: String = "image/png",
    ) : ChatImagePreviewTarget() {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is RenderedImage) return false
            return filename == other.filename && mimeType == other.mimeType && pngBytes.contentEquals(other.pngBytes)
        }

        override fun hashCode(): Int {
            var result = pngBytes.contentHashCode()
            result = 31 * result + filename.hashCode()
            result = 31 * result + mimeType.hashCode()
            return result
        }
    }
}

/**
 * Strictly RAM-only, authenticated, same-origin image fetcher and bitmap cache for native chat
 * (`PA-450`).
 *
 * Security & memory invariants:
 * - Zero disk caching: uses an in-memory [LruCache] only, capped at [MAX_CACHE_BYTES] (48 MiB).
 * - Verifies [OriginGuard.isSameOriginNavigation] on the initial URL and every redirect hop
 *   (`followRedirects = false`, `CookieJar.NO_COOKIES`), attaching only session cookies via
 *   [PushCookieFilter.extractSessionCookieHeader] and mTLS via [MTLSClientRegistry.applyMtls].
 * - Enforces [NativeChatImageLimits.MAX_IMAGE_BYTES] (12 MiB) on both `Content-Length` and
 *   streamed bytes before decoding.
 * - Decodes off the main thread with two-pass `BitmapFactory` downsampling (`<= 2560 px` edge).
 * - Remote `http(s)` URLs are NEVER passed here; they render strictly as safe links.
 * - [wipeAll] immediately evicts all bitmaps, cancels all in-flight fetches, and increments
 *   [currentWipeGeneration] so any in-flight decode cannot repopulate the cache after App Lock,
 *   logout, server switch, URL edit, server delete, or `Application.onTrimMemory`.
 * - Never calls `Bitmap.recycle()` on cached bitmaps that Compose `Image` may still draw.
 */
object ChatImageCache {
    const val MAX_CACHE_BYTES: Int = 48 * 1024 * 1024
    const val MAX_DECODED_EDGE_PX: Int = 2560
    private const val MAX_REDIRECTS: Int = 5

    private data class CachedBitmapEntry(
        val bitmap: Bitmap,
        val byteSize: Int,
    )

    private val lock = Any()
    private var wipeGeneration: Long = 0L
    private var cachedBytes: Long = 0L
    private val inFlight = HashMap<String, Deferred<Bitmap?>>()
    private val fetchScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lruEntries = LinkedHashMap<String, CachedBitmapEntry>(16, 0.75f, true)

    private val defaultHttpClient: OkHttpClient by lazy {
        MTLSClientRegistry.applyMtls(
            OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS),
        ).build()
    }

    val currentWipeGeneration: Long
        get() = synchronized(lock) { wipeGeneration }

    val cachedEntryCount: Int
        get() = synchronized(lock) { lruEntries.size }

    private fun putLocked(key: String, bitmap: Bitmap) {
        val size = try {
            max(1, bitmap.allocationByteCount)
        } catch (_: Throwable) {
            1
        }
        if (size > MAX_CACHE_BYTES) return
        lruEntries.remove(key)?.let { old -> cachedBytes = (cachedBytes - old.byteSize).coerceAtLeast(0L) }
        lruEntries[key] = CachedBitmapEntry(bitmap = bitmap, byteSize = size)
        cachedBytes += size.toLong()
        val iter = lruEntries.entries.iterator()
        while (cachedBytes > MAX_CACHE_BYTES.toLong() && iter.hasNext()) {
            val eldest = iter.next()
            cachedBytes = (cachedBytes - eldest.value.byteSize).coerceAtLeast(0L)
            iter.remove()
        }
    }

    /**
     * Immediately wipes all cached bitmaps and cancels every in-flight fetch.
     * Invoked on App Lock, logout, server switch, URL edit, server delete, and `onTrimMemory`.
     */
    fun wipeAll() {
        val jobsToCancel: List<Deferred<Bitmap?>>
        synchronized(lock) {
            wipeGeneration += 1L
            lruEntries.clear()
            cachedBytes = 0L
            jobsToCancel = inFlight.values.toList()
            inFlight.clear()
        }
        for (job in jobsToCancel) {
            job.cancel()
        }
    }

    /** Inserts a test bitmap directly into RAM cache (internal for unit tests). */
    internal fun putForTesting(key: String, bitmap: Bitmap) {
        synchronized(lock) {
            putLocked(key, bitmap)
        }
    }

    suspend fun loadSameOriginImage(
        url: String,
        originGuard: OriginGuard,
        cookieHeaderProvider: (Origin) -> String?,
        isLockedProvider: () -> Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): Bitmap? {
        if (isLockedProvider() || !originGuard.isSameOriginNavigation(url)) return null
        val cacheKey = "url:${originGuard.allowedOrigin}|$url"

        val deferred = synchronized(lock) {
            val cached = lruEntries[cacheKey]?.bitmap
            if (cached != null) return cached
            val gen = wipeGeneration
            val active = inFlight[cacheKey]
            if (active != null && active.isActive) {
                active
            } else {
                val created = fetchScope.async {
                    try {
                        val bytes = fetchSameOriginBytes(
                            initialUrl = url,
                            originGuard = originGuard,
                            cookieHeaderProvider = cookieHeaderProvider,
                            isLockedProvider = isLockedProvider,
                            client = client,
                        ) ?: return@async null
                        if (isLockedProvider()) return@async null
                        val bmp = decodeDownsampledBitmap(bytes, MAX_DECODED_EDGE_PX) ?: return@async null
                        synchronized(lock) {
                            if (wipeGeneration == gen && !isLockedProvider()) {
                                putLocked(cacheKey, bmp)
                            }
                        }
                        bmp
                    } finally {
                        synchronized(lock) {
                            inFlight.remove(cacheKey)
                        }
                    }
                }
                inFlight[cacheKey] = created
                created
            }
        }
        return try {
            val result = deferred.await()
            if (isLockedProvider()) null else result
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            null
        }
    }

    suspend fun decodeInlineImage(
        cacheKey: String,
        inlineData: NativeInlineImageData,
        isLockedProvider: () -> Boolean,
    ): Bitmap? {
        if (isLockedProvider()) return null
        val fullKey = "inline:$cacheKey"
        val gen = synchronized(lock) {
            lruEntries[fullKey]?.bitmap?.let { return it }
            wipeGeneration
        }
        return withContext(Dispatchers.IO) {
            if (isLockedProvider()) return@withContext null
            val bytes = inlineData.decodedBytes() ?: return@withContext null
            if (isLockedProvider()) return@withContext null
            val bmp = decodeDownsampledBitmap(bytes, MAX_DECODED_EDGE_PX) ?: return@withContext null
            synchronized(lock) {
                if (wipeGeneration == gen && !isLockedProvider()) {
                    putLocked(fullKey, bmp)
                }
            }
            if (isLockedProvider()) null else bmp
        }
    }

    private suspend fun fetchSameOriginBytes(
        initialUrl: String,
        originGuard: OriginGuard,
        cookieHeaderProvider: (Origin) -> String?,
        isLockedProvider: () -> Boolean,
        client: OkHttpClient,
    ): ByteArray? = withContext(Dispatchers.IO) {
        var currentUrl = initialUrl
        var redirects = 0
        try {
            while (true) {
                ensureActive()
                if (isLockedProvider()) return@withContext null
                if (!originGuard.isSameOriginNavigation(currentUrl)) return@withContext null

                val cookieHeader = PushCookieFilter.extractSessionCookieHeader(
                    cookieHeaderProvider(originGuard.allowedOrigin),
                )
                val reqBuilder = Request.Builder()
                    .url(currentUrl)
                    .get()
                if (!cookieHeader.isNullOrBlank()) {
                    reqBuilder.header("Cookie", cookieHeader)
                }

                val call = client.newCall(reqBuilder.build())
                executeCancellable(call).use { response ->
                    val status = response.code
                    if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                        if (redirects >= MAX_REDIRECTS) return@withContext null
                        when (
                            val decision = SameOriginRedirectPolicy.evaluateRedirect(
                                currentUrl,
                                response.header("Location"),
                                originGuard,
                            )
                        ) {
                            is RedirectDecision.AllowSameOrigin -> {
                                currentUrl = decision.resolvedUrl
                                redirects += 1
                                continue
                            }

                            is RedirectDecision.RefuseCrossOrigin,
                            RedirectDecision.InvalidLocation,
                            -> return@withContext null
                        }
                    }

                    if (status !in 200..299) return@withContext null
                    val body = response.body ?: return@withContext null
                    val declaredLength = body.contentLength()
                    if (declaredLength > NativeChatImageLimits.MAX_IMAGE_BYTES.toLong()) {
                        return@withContext null
                    }

                    val initialCap = if (declaredLength in 1L..NativeChatImageLimits.MAX_IMAGE_BYTES.toLong()) {
                        declaredLength.toInt()
                    } else {
                        16 * 1024
                    }
                    val out = ByteArrayOutputStream(initialCap)
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    body.byteStream().use { stream ->
                        while (true) {
                            ensureActive()
                            if (isLockedProvider()) {
                                call.cancel()
                                return@withContext null
                            }
                            val n = stream.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > NativeChatImageLimits.MAX_IMAGE_BYTES) {
                                call.cancel()
                                return@withContext null
                            }
                            out.write(buf, 0, n)
                        }
                    }
                    val bytes = out.toByteArray()
                    return@withContext if (bytes.isNotEmpty() && !isLockedProvider()) bytes else null
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IOException) {
            return@withContext null
        } catch (_: Exception) {
            return@withContext null
        }
        @Suppress("UNREACHABLE_CODE")
        return@withContext null
    }

    private suspend fun executeCancellable(call: Call): okhttp3.Response =
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation {
                try {
                    call.cancel()
                } catch (_: Exception) {
                }
            }
            try {
                val response = call.execute()
                if (cont.isActive) {
                    cont.resume(response)
                } else {
                    response.close()
                }
            } catch (err: Throwable) {
                if (cont.isActive) {
                    cont.resumeWithException(err)
                }
            }
        }

    internal fun decodeDownsampledBitmap(bytes: ByteArray, maxEdgePx: Int): Bitmap? {
        if (bytes.isEmpty() || bytes.size > NativeChatImageLimits.MAX_IMAGE_BYTES) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            val rawW = bounds.outWidth
            val rawH = bounds.outHeight
            if (rawW <= 0 || rawH <= 0) return null

            var sampleSize = 1
            val longest = max(rawW, rawH)
            while (longest / (sampleSize * 2) >= maxEdgePx) {
                sampleSize *= 2
            }
            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sampleSize
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
        } catch (_: OutOfMemoryError) {
            null
        } catch (_: Exception) {
            null
        }
    }
}

private sealed class ChatImageLoadUiState {
    data object Loading : ChatImageLoadUiState()
    data class Loaded(val bitmap: Bitmap) : ChatImageLoadUiState()
    data object Failed : ChatImageLoadUiState()
}

/**
 * Renders a validated same-origin server image fetched strictly into RAM via [ChatImageCache].
 * Tapping opens [com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen].
 */
@Composable
fun ChatServerImageView(
    resolution: NativeMarkdownImageResolution.SameOriginServer,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isLocked: Boolean,
    onOpenPreview: (ChatImagePreviewTarget) -> Unit,
    modifier: Modifier = Modifier,
) {
    val wipeGen = ChatImageCache.currentWipeGeneration
    var loadState by remember(resolution.url, isLocked, wipeGen) {
        mutableStateOf<ChatImageLoadUiState>(ChatImageLoadUiState.Loading)
    }

    LaunchedEffect(resolution.url, originGuard, isLocked, wipeGen) {
        if (isLocked || originGuard == null || cookieHeaderProvider == null) {
            loadState = ChatImageLoadUiState.Failed
            return@LaunchedEffect
        }
        if (resolution.mimeType.equals("image/svg+xml", ignoreCase = true)) {
            // BitmapFactory does not decode SVGs; display a clean tappable pill that opens the viewer.
            loadState = ChatImageLoadUiState.Failed
            return@LaunchedEffect
        }
        loadState = ChatImageLoadUiState.Loading
        val bmp = ChatImageCache.loadSameOriginImage(
            url = resolution.url,
            originGuard = originGuard,
            cookieHeaderProvider = cookieHeaderProvider,
            isLockedProvider = { isLocked },
        )
        loadState = if (bmp != null && !isLocked) {
            ChatImageLoadUiState.Loaded(bmp)
        } else {
            ChatImageLoadUiState.Failed
        }
    }

    val openTarget = remember(resolution) {
        ChatImagePreviewTarget.ServerImage(
            url = resolution.url,
            filename = resolution.filename,
            mimeType = resolution.mimeType,
        )
    }

    when (val state = loadState) {
        ChatImageLoadUiState.Loading -> {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = modifier
                    .widthIn(min = 120.dp, max = 320.dp)
                    .heightIn(min = 64.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(
                        color = LocalPocketColors.current.Accent,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = resolution.filename,
                        style = MaterialTheme.typography.labelMedium,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        is ChatImageLoadUiState.Loaded -> {
            ChatDecodedBitmapThumbnail(
                bitmap = state.bitmap,
                caption = resolution.altText.takeIf { it.isNotBlank() && it != resolution.filename },
                contentDesc = resolution.altText.ifBlank { resolution.filename },
                onClick = { if (!isLocked) onOpenPreview(openTarget) },
                testTag = "fastpath.chat.serverImage",
                modifier = modifier,
            )
        }

        ChatImageLoadUiState.Failed -> {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = modifier
                    .heightIn(min = 48.dp)
                    .clickable(enabled = !isLocked, role = Role.Button) { onOpenPreview(openTarget) }
                    .testTag("fastpath.chat.serverImageFallback"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Image,
                        contentDescription = null,
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = resolution.altText.ifBlank { resolution.filename },
                        style = MaterialTheme.typography.labelMedium,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/**
 * Renders an inline base64 image from `user_prompt.image` or `tool_result.image` strictly in RAM.
 */
@Composable
fun ChatInlineImageView(
    cacheKey: String,
    inlineData: NativeInlineImageData,
    filename: String,
    isLocked: Boolean,
    onOpenPreview: (ChatImagePreviewTarget) -> Unit,
    modifier: Modifier = Modifier,
) {
    val wipeGen = ChatImageCache.currentWipeGeneration
    var loadState by remember(cacheKey, isLocked, wipeGen) {
        mutableStateOf<ChatImageLoadUiState>(ChatImageLoadUiState.Loading)
    }

    LaunchedEffect(cacheKey, inlineData, isLocked, wipeGen) {
        if (isLocked) {
            loadState = ChatImageLoadUiState.Failed
            return@LaunchedEffect
        }
        loadState = ChatImageLoadUiState.Loading
        val bmp = ChatImageCache.decodeInlineImage(
            cacheKey = cacheKey,
            inlineData = inlineData,
            isLockedProvider = { isLocked },
        )
        loadState = if (bmp != null && !isLocked) {
            ChatImageLoadUiState.Loaded(bmp)
        } else {
            ChatImageLoadUiState.Failed
        }
    }

    val openTarget = remember(inlineData, filename) {
        ChatImagePreviewTarget.InlineImage(inlineData = inlineData, filename = filename)
    }

    when (val state = loadState) {
        ChatImageLoadUiState.Loading -> {
            Box(
                modifier = modifier
                    .size(width = 120.dp, height = 72.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(LocalPocketColors.current.Elevated),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    color = LocalPocketColors.current.Accent,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(18.dp),
                )
            }
        }

        is ChatImageLoadUiState.Loaded -> {
            ChatDecodedBitmapThumbnail(
                bitmap = state.bitmap,
                caption = null,
                contentDesc = filename,
                onClick = { if (!isLocked) onOpenPreview(openTarget) },
                testTag = "fastpath.chat.inlineImage",
                modifier = modifier,
            )
        }

        ChatImageLoadUiState.Failed -> {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = modifier.heightIn(min = 48.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.BrokenImage,
                        contentDescription = null,
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = filename,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/**
 * Renders a remote `http(s)` Markdown image strictly as a safe clickable link.
 * NEVER auto-fetches remote image bytes (zero tracking pixels / SSRF / IP leak).
 */
@Composable
fun ChatRemoteImageLinkPill(
    resolution: NativeMarkdownImageResolution.RemoteLink,
    modifier: Modifier = Modifier,
) {
    val uriHandler = LocalUriHandler.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = modifier
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button) {
                runCatching { uriHandler.openUri(resolution.url) }
            }
            .testTag("fastpath.chat.remoteImageLink"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                contentDescription = null,
                tint = LocalPocketColors.current.Accent,
                modifier = Modifier.size(16.dp),
            )
            Column(modifier = Modifier.weight(1f, fill = false)) {
                Text(
                    text = resolution.label,
                    style = MaterialTheme.typography.labelMedium,
                    color = LocalPocketColors.current.Accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "External image (not loaded automatically)",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** Calm pill for local/artifact image paths that cannot be resolved safely. */
@Composable
fun ChatUnavailableImagePill(
    resolution: NativeMarkdownImageResolution.Unavailable,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = modifier.testTag("fastpath.chat.unavailableImage"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.BrokenImage,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = resolution.altText.ifBlank { resolution.name },
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ChatDecodedBitmapThumbnail(
    bitmap: Bitmap,
    caption: String?,
    contentDesc: String,
    onClick: () -> Unit,
    testTag: String,
    modifier: Modifier = Modifier,
) {
    val imageBitmap = remember(bitmap) { bitmap.asImageBitmap() }
    Column(
        modifier = modifier.widthIn(max = 420.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = LocalPocketColors.current.Elevated,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier
                .clip(RoundedCornerShape(12.dp))
                .heightIn(min = 48.dp, max = 320.dp)
                .clickable(role = Role.Button, onClick = onClick)
                .semantics { contentDescription = "Open image: $contentDesc" }
                .testTag(testTag),
        ) {
            Image(
                bitmap = imageBitmap,
                contentDescription = contentDesc,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp, max = 320.dp),
            )
        }
        if (!caption.isNullOrBlank()) {
            Text(
                text = caption,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
