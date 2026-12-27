package com.shifamily.pocketagent.cache

import android.content.Context
import android.webkit.WebResourceResponse
import com.shifamily.pocketagent.core.AssetCacheConfig
import com.shifamily.pocketagent.core.AssetPrefetchRunStatus
import com.shifamily.pocketagent.core.AssetPrefetcher
import com.shifamily.pocketagent.core.AssetResponseMetadata
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PrefetchedAssetIndex
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.network.MTLSClientRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.CookieJar
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Manages PocketAgent's persistent 100 MiB OkHttp disk cache, cookie-free static asset
 * prefetcher, same-origin WebView static asset serving, and targeted/full cache eviction
 * (PA-373, mirroring iOS PA-346 `WebCacheManager`).
 *
 * Design invariants:
 * - Never intercepts main-frame documents (`/` / `/index.html`), `/api/...`, `/h/...`,
 *   `/code/...`, `/mcp`, `/sw.js`, non-GET methods, `Range` requests, or cross-origin URLs,
 *   keeping Chromium `HttpOnly` session cookies, WebAuthn, routing, and [OriginGuard] intact.
 * - Uses a strictly cookie-free (`CookieJar.NO_COOKIES`), redirect-blocking
 *   (`followRedirects(false)`, `followSslRedirects(false)`) [OkHttpClient] backed by a
 *   100 MiB persistent disk [Cache] inside `context.cacheDir` (excluded from Android Auto Backup).
 * - Never caches responses with `Set-Cookie`, `Cache-Control: no-store` / `private`,
 *   non-200 statuses, disallowed paths, or oversized bodies (> 15 MiB).
 * - Clearing caches (`clearAllWebCache` / `evictCacheForProfile`) preserves `CookieManager`
 *   `HttpOnly` login cookies so the user stays signed in.
 */
class WebCacheManager(
    context: Context,
    cacheDirectoryOverride: File? = null,
    cacheCapacityBytes: Long = AssetCacheConfig.DISK_CACHE_CAPACITY_BYTES,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val cacheDirectory: File = (
        cacheDirectoryOverride ?: File(appContext.cacheDir, AssetCacheConfig.DISK_CACHE_SUBDIRECTORY)
        ).apply { mkdirs() }

    private val httpCache: Cache = Cache(cacheDirectory, cacheCapacityBytes)

    /**
     * Network-level guard ensuring OkHttp's `CacheInterceptor` never persists a response
     * carrying `Set-Cookie`, a non-200 status, or a non-public path to disk.
     */
    private val cacheGuardNetworkInterceptor = Interceptor { chain ->
        val request = chain.request()
        val response = chain.proceed(request)
        val hasSetCookie = response.headers("Set-Cookie").isNotEmpty()
        val pathAllowed = AssetPrefetcher.isAllowedPublicAssetPath(
            path = request.url.encodedPath,
            allowedPrefixes = AssetPrefetcher.ALL_ALLOWED_PREFIXES,
        )
        if (response.code != 200 || hasSetCookie || !pathAllowed) {
            response.newBuilder()
                .removeHeader("Set-Cookie")
                .header("Cache-Control", "no-store")
                .build()
        } else {
            response
        }
    }

    /**
     * Cookie-free, redirect-blocking OkHttp client backed by the persistent 100 MiB [httpCache].
     * Uses OkHttp's transparent Gzip support so responses are cached compactly and returned
     * decompressed to Chromium's `WebResourceResponse`.
     */
    private val prefetchClient: OkHttpClient = MTLSClientRegistry.applyMtls(
        OkHttpClient.Builder()
            .cache(httpCache)
            .cookieJar(CookieJar.NO_COOKIES)
            .followRedirects(false)
            .followSslRedirects(false)
            .addNetworkInterceptor(cacheGuardNetworkInterceptor)
            .connectTimeout(AssetCacheConfig.REQUEST_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .readTimeout(AssetCacheConfig.REQUEST_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .writeTimeout(AssetCacheConfig.REQUEST_TIMEOUT_SECONDS, TimeUnit.SECONDS),
    ).build()

    private val assetIndex = PrefetchedAssetIndex()
    private val activeJobsByOrigin = ConcurrentHashMap<String, Job>()
    private val hitCounter = AtomicLong(0L)

    private val _cacheHitCount = MutableStateFlow(0L)
    val cacheHitCount: StateFlow<Long> = _cacheHitCount.asStateFlow()

    private val _lastPrefetchStatus = MutableStateFlow<AssetPrefetchRunStatus>(AssetPrefetchRunStatus.NeverRun)
    val lastPrefetchStatus: StateFlow<AssetPrefetchRunStatus> = _lastPrefetchStatus.asStateFlow()

    /**
     * Serves validated, same-origin public static assets (`/assets/...` and `/fonts/...`)
     * to `WebViewClient.shouldInterceptRequest` via the persistent 100 MiB OkHttp cache.
     *
     * Runs on Chromium's IO background thread. Returns `null` on any non-eligible request
     * or fallback condition (non-200, redirect, `Set-Cookie`, `no-store`, network failure)
     * so Chromium handles it natively without breaking cookies or error UI.
     */
    fun interceptStaticAssetRequest(
        url: String?,
        method: String?,
        isMainFrame: Boolean,
        requestHeaders: Map<String, String>?,
        originGuard: OriginGuard?,
    ): WebResourceResponse? {
        val hasRangeHeader = requestHeaders?.keys?.any { it.equals("Range", ignoreCase = true) } == true
        if (!AssetPrefetcher.isEligibleForStaticAssetCache(
                url = url,
                method = method,
                isMainFrame = isMainFrame,
                hasRangeHeader = hasRangeHeader,
                originGuard = originGuard,
            )
        ) {
            return null
        }

        val guard = originGuard ?: return null
        val validatedUrl = AssetPrefetcher.validateAssetUrl(
            rawRef = url.orEmpty(),
            baseUrl = url.orEmpty(),
            originGuard = guard,
            allowedPrefixes = AssetPrefetcher.ALL_ALLOWED_PREFIXES,
        ) ?: return null

        val okRequest = Request.Builder()
            .url(validatedUrl)
            .get()
            .build()

        return try {
            prefetchClient.newCall(okRequest).execute().use { response ->
                if (response.code != 200 || response.isRedirect) {
                    return null
                }
                val body = response.body ?: return null
                val bytes = readBoundedBytes(body.byteStream(), AssetCacheConfig.MAX_SINGLE_ASSET_BYTES)
                    ?: return null
                val metadata = AssetResponseMetadata(
                    statusCode = response.code,
                    finalUrl = response.request.url.toString(),
                    dataLength = bytes.size,
                    headers = response.headers.toMultimap(),
                )
                if (!AssetPrefetcher.shouldCacheResponse(metadata, guard)) {
                    removeSingleUrlFromCache(validatedUrl)
                    return null
                }

                if (response.cacheResponse != null && response.networkResponse == null) {
                    _cacheHitCount.value = hitCounter.incrementAndGet()
                }
                assetIndex.record(listOf(validatedUrl), guard.allowedOrigin)

                val mediaType = body.contentType()
                val mimeType = if (mediaType != null) {
                    "${mediaType.type}/${mediaType.subtype}"
                } else {
                    inferStaticMimeType(validatedUrl) ?: return null
                }
                val encoding = mediaType?.charset()?.name()

                val safeHeaders = LinkedHashMap<String, String>()
                for (headerName in SAFE_FORWARDED_HEADERS) {
                    val value = response.header(headerName)
                    if (!value.isNullOrBlank()) {
                        safeHeaders[headerName] = value
                    }
                }

                // Preserve same-origin CORS compatibility for `<script type="module" crossorigin>`
                // and `<link rel="preload" as="font" crossorigin>` on Chromium WebView.
                val requestOrigin = requestHeaders?.entries
                    ?.firstOrNull { it.key.equals("Origin", ignoreCase = true) }
                    ?.value
                if (requestOrigin != null &&
                    requestOrigin == guard.allowedOrigin.serialized &&
                    !safeHeaders.containsKey("Access-Control-Allow-Origin")
                ) {
                    safeHeaders["Access-Control-Allow-Origin"] = guard.allowedOrigin.serialized
                }

                WebResourceResponse(
                    mimeType,
                    encoding,
                    200,
                    "OK",
                    safeHeaders,
                    ByteArrayInputStream(bytes),
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Parses same-origin `/assets/...` and `/fonts/...` tags from [html] and warms any
     * uncached entries into the persistent 100 MiB OkHttp disk cache using the cookie-free,
     * redirect-blocking client.
     */
    fun warmAssets(
        html: String,
        baseUrl: String,
        originGuard: OriginGuard,
    ) {
        val targets = AssetPrefetcher.extractAssetTargets(
            html = html,
            baseUrl = baseUrl,
            originGuard = originGuard,
        )
        if (targets.isEmpty()) return

        val origin = originGuard.allowedOrigin
        val originKey = origin.serialized
        activeJobsByOrigin.remove(originKey)?.cancel()
        _lastPrefetchStatus.value = AssetPrefetchRunStatus.Running(targetCount = targets.size)

        val job = scope.launch {
            val warmedUrls = ArrayList<String>(targets.size)
            var hits = 0
            var failed = 0

            for (target in targets) {
                if (!isActive) return@launch
                val validatedUrl = AssetPrefetcher.validateAssetUrl(
                    rawRef = target.url,
                    baseUrl = baseUrl,
                    originGuard = originGuard,
                    allowedPrefixes = AssetPrefetcher.ALL_ALLOWED_PREFIXES,
                ) ?: continue

                // Skip network I/O when the immutable asset is already warm in OkHttp's disk cache.
                if (isCachedFresh(validatedUrl)) {
                    warmedUrls.add(validatedUrl)
                    hits += 1
                    _cacheHitCount.value = hitCounter.incrementAndGet()
                    continue
                }

                try {
                    val req = Request.Builder()
                        .url(validatedUrl)
                        .get()
                        .build()
                    prefetchClient.newCall(req).execute().use { response ->
                        if (!isActive) return@launch
                        val body = response.body
                        val bytes = if (response.code == 200 && !response.isRedirect && body != null) {
                            readBoundedBytes(body.byteStream(), AssetCacheConfig.MAX_SINGLE_ASSET_BYTES)
                        } else {
                            null
                        }
                        val metadata = AssetResponseMetadata(
                            statusCode = response.code,
                            finalUrl = response.request.url.toString(),
                            dataLength = bytes?.size ?: 0,
                            headers = response.headers.toMultimap(),
                        )
                        if (bytes != null && AssetPrefetcher.shouldCacheResponse(metadata, originGuard)) {
                            warmedUrls.add(validatedUrl)
                            if (response.cacheResponse != null && response.networkResponse == null) {
                                hits += 1
                                _cacheHitCount.value = hitCounter.incrementAndGet()
                            }
                        } else {
                            removeSingleUrlFromCache(validatedUrl)
                            failed += 1
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    failed += 1
                }
            }

            if (!isActive) return@launch
            if (warmedUrls.isNotEmpty()) {
                assetIndex.record(warmedUrls, origin)
            }
            _lastPrefetchStatus.value = AssetPrefetchRunStatus.Completed(
                warmedCount = warmedUrls.size,
                cacheHitCount = hits,
                failedCount = failed,
                finishedAtEpochMs = System.currentTimeMillis(),
            )
        }

        activeJobsByOrigin[originKey] = job
    }

    /**
     * Evicts cached static assets for a deleted or origin-edited [ServerProfile] without
     * disturbing session cookies or cached assets belonging to remaining saved servers.
     */
    fun evictCacheForProfile(
        profile: ServerProfile,
        remainingProfiles: List<ServerProfile>,
        clearWebViewCache: () -> Unit,
    ) {
        val origin = profile.origin ?: return
        val originKey = origin.serialized
        activeJobsByOrigin.remove(originKey)?.cancel()

        val originStillInUse = remainingProfiles.any { it.origin == origin }
        val hostStillInUse = remainingProfiles.any { it.origin?.host == origin.host }

        scope.launch {
            if (remainingProfiles.isEmpty()) {
                evictAllOkHttpCache()
                assetIndex.removeAll()
            } else if (!originStillInUse) {
                assetIndex.remove(origin)
                evictOriginFromOkHttpCache(origin)
            }

            if (!hostStillInUse || remainingProfiles.isEmpty()) {
                withContext(Dispatchers.Main.immediate) {
                    clearWebViewCache()
                }
            }
        }
    }

    /**
     * Evicts all cached static web assets (persistent 100 MiB OkHttp cache + Chromium
     * WebView disk cache) while strictly preserving `CookieManager` `HttpOnly` login cookies
     * so the user stays signed in.
     */
    suspend fun clearAllWebCache(clearWebViewCache: () -> Unit) {
        for (job in activeJobsByOrigin.values) {
            job.cancel()
        }
        activeJobsByOrigin.clear()

        withContext(NonCancellable + Dispatchers.IO) {
            evictAllOkHttpCache()
            assetIndex.removeAll()
        }

        hitCounter.set(0L)
        _cacheHitCount.value = 0L
        _lastPrefetchStatus.value = AssetPrefetchRunStatus.Cleared(System.currentTimeMillis())

        withContext(NonCancellable + Dispatchers.Main.immediate) {
            clearWebViewCache()
        }
    }

    /** Current on-disk byte size of the persistent OkHttp static asset cache. */
    fun diskCacheSizeBytes(): Long = try {
        httpCache.size()
    } catch (_: Exception) {
        0L
    }

    /**
     * Best-effort bounded on-disk byte size of Chromium WebView's own HTTP cache directories
     * (runs on a background dispatcher; returns strictly a byte count, never file paths).
     */
    fun webViewCacheSizeBytes(): Long {
        val candidates = listOf(
            File(appContext.cacheDir, "WebView"),
            File(appContext.dataDir, "app_webview/Default/Cache"),
            File(appContext.dataDir, "app_webview/Default/Code Cache"),
        )
        var totalBytes = 0L
        var visited = 0
        val maxEntries = 4096

        fun walk(file: File, depth: Int) {
            if (depth > 8 || visited >= maxEntries || !file.exists()) return
            visited += 1
            if (file.isFile) {
                totalBytes += file.length().coerceAtLeast(0L)
                return
            }
            val children = try {
                file.listFiles()
            } catch (_: Exception) {
                null
            } ?: return
            for (child in children) {
                if (visited >= maxEntries) break
                walk(child, depth + 1)
            }
        }

        for (dir in candidates) {
            if (dir.exists()) {
                walk(dir, 0)
            }
        }
        return totalBytes
    }

    /** Snapshot of URLs currently present in the persistent OkHttp cache (best-effort). */
    fun cachedUrlsSnapshot(): List<String> = try {
        val out = ArrayList<String>()
        val iter = httpCache.urls()
        while (iter.hasNext()) {
            out.add(iter.next())
        }
        out
    } catch (_: Exception) {
        emptyList()
    }

    private fun isCachedFresh(url: String): Boolean {
        val probe = Request.Builder()
            .url(url)
            .cacheControl(CacheControl.FORCE_CACHE)
            .get()
            .build()
        return try {
            prefetchClient.newCall(probe).execute().use { resp ->
                resp.code == 200
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun evictOriginFromOkHttpCache(origin: Origin) {
        try {
            val iter = httpCache.urls()
            while (iter.hasNext()) {
                val url = iter.next()
                if (Origin.fromUrlString(url) == origin) {
                    iter.remove()
                }
            }
            httpCache.flush()
        } catch (_: Exception) {
            // Best-effort eviction; ignore transient disk I/O errors.
        }
    }

    private fun removeSingleUrlFromCache(url: String) {
        try {
            val iter = httpCache.urls()
            while (iter.hasNext()) {
                if (iter.next() == url) {
                    iter.remove()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun evictAllOkHttpCache() {
        try {
            httpCache.evictAll()
            httpCache.flush()
        } catch (_: Exception) {
        }
    }

    private fun readBoundedBytes(stream: InputStream, maxBytes: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (true) {
            val read = stream.read(buf)
            if (read <= 0) break
            total += read
            if (total > maxBytes) {
                return null
            }
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    private fun inferStaticMimeType(url: String): String? {
        val lower = url.lowercase()
        return when {
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            lower.endsWith(".ttf") -> "font/ttf"
            lower.endsWith(".otf") -> "font/otf"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".wasm") -> "application/wasm"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".webp") -> "image/webp"
            else -> null
        }
    }

    companion object {
        private val SAFE_FORWARDED_HEADERS = listOf(
            "Content-Type",
            "Cache-Control",
            "ETag",
            "Last-Modified",
            "Vary",
            "Access-Control-Allow-Origin",
            "Access-Control-Allow-Methods",
            "Access-Control-Allow-Headers",
            "Cross-Origin-Resource-Policy",
            "Timing-Allow-Origin",
        )
    }
}
