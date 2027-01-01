package com.shifamily.pocketagent.ui.fastpath

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color as AndroidColor
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.shifamily.pocketagent.core.NativeChatImageLimits
import com.shifamily.pocketagent.core.NativeRichContentLimits
import com.shifamily.pocketagent.core.NativeRichRenderKind
import com.shifamily.pocketagent.core.NativeRichRendererSecurityPolicy
import com.shifamily.pocketagent.core.RichRendererBundledAssets
import com.shifamily.pocketagent.core.SandboxedRichWebViewSettingsPolicy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Density-scaled rasterized output from [ChatSandboxedRichRenderer]. Strictly RAM-only. */
@Immutable
data class RichRenderedSnapshot(
    val imageBitmap: ImageBitmap,
    val logicalWidthDp: Float,
    val logicalHeightDp: Float,
    val descentDp: Float,
    val pngBytes: ByteArray?,
    val estimatedBytes: Int,
)

private data class RichRenderJsMetrics(
    val ok: Boolean,
    val widthDp: Double,
    val heightDp: Double,
    val descentDp: Double,
)

private sealed class RenderAttemptOutcome {
    data class Success(
        val bitmap: Bitmap,
        val metrics: RichRenderJsMetrics,
        val logicalWidthDp: Float,
        val logicalHeightDp: Float,
    ) : RenderAttemptOutcome()

    /** Malformed input, syntax error, lock, or blank frame: WebView remains healthy. */
    data object FailedCleanly : RenderAttemptOutcome()
}

/**
 * Single shared, hardened, strictly offline off-screen Android `WebView` snapshot renderer
 * for Mermaid diagrams and KaTeX math (`PA-451`, mirroring macOS/iPad `MacSandboxedRichRenderer`).
 *
 * Security & isolation invariants:
 * - Zero per-block WebViews inside `LazyColumn`; one shared off-screen WebView serialized via
 *   [renderMutex] produces cached density-scaled [ImageBitmap] snapshots.
 * - Loads HTML shell strictly via `loadDataWithBaseURL(null, html, "text/html", "utf-8", null)`
 *   (opaque `null` origin so `CookieManager` never attaches server session cookies) AND isolates
 *   into a dedicated non-default WebView profile when `WebViewFeature.MULTI_PROFILE` is supported,
 *   destroyed and deleted on [wipeAll].
 * - `blockNetworkLoads = true`, `blockNetworkImage = true`, `allowFileAccess = false`,
 *   `allowContentAccess = false`, `domStorageEnabled = false`, `databaseEnabled = false`,
 *   `cacheMode = LOAD_NO_CACHE`, `setSupportMultipleWindows(false)`.
 * - Fail-closed `WebViewClient`: `shouldInterceptRequest` unconditionally returns empty HTTP 403;
 *   `shouldOverrideUrlLoading` cancels every navigation; `onRenderProcessGone` tears down the
 *   WebView cleanly so callers fall back to monospaced source.
 * - Per-session random 128-bit nonce CSP with zero `'unsafe-eval'`, zero `@JavascriptInterface`
 *   bridges (one-way `evaluateJavascript` with JSON-encoded inputs), Mermaid
 *   `securityLevel: 'strict'` + `htmlLabels: false` + SVG DOM sanitization, KaTeX `trust: false`
 *   + `maxSize: 500`, and a hard 5-second timeout destroying the WebView on hang.
 * - Memory-only RAM LRU cache (~32 MiB / 60 entries), wiped immediately on App Lock, logout,
 *   server switch, URL edit, server deletion, and `Application.onTrimMemory`.
 */
object ChatSandboxedRichRenderer {
    private val policy: SandboxedRichWebViewSettingsPolicy
        get() = NativeRichRendererSecurityPolicy.webViewPolicy

    private data class CachedEntry(
        val snapshot: RichRenderedSnapshot,
        val byteSize: Int,
    )

    private val lock = Any()
    private val renderMutex = Mutex()
    private val renderScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val jobSeq = AtomicLong(0L)
    private val visualStateSeq = AtomicLong(0L)
    private val secureRandom = SecureRandom()

    private var wipeGeneration: Long = 0L
    private var totalBytes: Long = 0L
    private val lruEntries = LinkedHashMap<String, CachedEntry>(16, 0.75f, true)
    private val inFlight = HashMap<String, Deferred<RichRenderedSnapshot?>>()

    // Asset presence & cached source strings (loaded lazily on Dispatchers.IO).
    @Volatile
    private var appContextRef: Context? = null
    @Volatile
    private var activeActivityRef: WeakReference<Activity>? = null
    @Volatile
    private var lifecycleBound: Boolean = false
    @Volatile
    private var assetProbeDone: Boolean = false
    @Volatile
    private var hasMermaidFile: Boolean = false
    @Volatile
    private var hasKaTeXFiles: Boolean = false
    @Volatile
    private var loadedAssets: RichRendererBundledAssets? = null

    // Main-thread-only WebView host state.
    private var webView: WebView? = null
    private var hostContainer: NonInteractiveRichHostFrame? = null
    private var hostAttachedActivityRef: WeakReference<Activity>? = null
    private var initialShellDeferred: CompletableDeferred<Boolean>? = null
    private var hasLoadedInitialShell: Boolean = false
    @Volatile
    private var usedMultiProfile: Boolean = false

    val currentWipeGeneration: Long
        get() = synchronized(lock) { wipeGeneration }

    val cachedEntryCount: Int
        get() = synchronized(lock) { lruEntries.size }

    val totalCachedBytes: Long
        get() = synchronized(lock) { totalBytes }

    /**
     * Binds [Application] context and a weak Activity lifecycle tracker so the single shared
     * off-screen WebView can attach cleanly behind the active Activity window without ever
     * leaking an Activity reference.
     */
    fun bindApplication(app: Application) {
        appContextRef = app.applicationContext
        if (lifecycleBound) return
        lifecycleBound = true
        app.registerActivityLifecycleCallbacks(
            object : Application.ActivityLifecycleCallbacks {
                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
                    activeActivityRef = WeakReference(activity)
                }

                override fun onActivityStarted(activity: Activity) {
                    activeActivityRef = WeakReference(activity)
                }

                override fun onActivityResumed(activity: Activity) {
                    activeActivityRef = WeakReference(activity)
                }

                override fun onActivityPaused(activity: Activity) = Unit
                override fun onActivityStopped(activity: Activity) = Unit
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

                override fun onActivityDestroyed(activity: Activity) {
                    if (activeActivityRef?.get() === activity) {
                        activeActivityRef = null
                    }
                    if (hostAttachedActivityRef?.get() === activity) {
                        detachHostContainerFromParent()
                    }
                }
            },
        )
    }

    /** Fast metadata check (does not read asset bytes on the UI thread). */
    fun hasBundledMermaidAsset(context: Context): Boolean {
        ensureAssetProbe(context)
        return hasMermaidFile
    }

    /** Fast metadata check (does not read asset bytes on the UI thread). */
    fun hasBundledKaTeXAssets(context: Context): Boolean {
        ensureAssetProbe(context)
        return hasKaTeXFiles
    }

    private fun ensureAssetProbe(context: Context) {
        if (appContextRef == null) {
            appContextRef = context.applicationContext
        }
        if (assetProbeDone) return
        synchronized(lock) {
            if (assetProbeDone) return
            val files = runCatching {
                context.applicationContext.assets.list(SandboxedRichWebViewSettingsPolicy.ASSET_DIR)?.toSet()
            }.getOrNull().orEmpty()
            hasMermaidFile = "mermaid.min.js" in files
            hasKaTeXFiles = ("katex.min.js" in files) && ("katex-inlined.min.css" in files)
            assetProbeDone = true
        }
    }

    /** Synchronous RAM LRU lookup (updates recency order). */
    fun cachedSnapshot(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Boolean,
        isHighContrast: Boolean = false,
        maxWidthDp: Float,
        density: Float,
    ): RichRenderedSnapshot? {
        val cleanSource = NativeRichRendererSecurityPolicy.validateSource(source, kind) ?: return null
        val key = NativeRichRendererSecurityPolicy.cacheKey(
            kind = kind,
            source = cleanSource,
            isDark = isDark,
            isHighContrast = isHighContrast,
            maxWidthBucketDp = NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp),
            densityBucket = (density * 100f).roundToInt(),
        )
        return synchronized(lock) { lruEntries[key]?.snapshot }
    }

    /** Inserts a test entry directly into RAM cache (internal for unit tests). */
    internal fun putForTesting(key: String, snapshot: RichRenderedSnapshot) {
        synchronized(lock) { putLocked(key, snapshot) }
    }

    /**
     * Immediately purges the memory-only bitmap LRU cache, cancels all pending/in-flight renders,
     * destroys the off-screen sandboxed `WebView`, and deletes the dedicated `MULTI_PROFILE`
     * WebView profile (if created).
     *
     * Invoked on App Lock, logout, server switch, URL edit, server deletion, and `onTrimMemory`.
     * Safe to invoke from any thread and under pure-JVM unit tests (`:app:testDebugUnitTest`).
     */
    fun wipeAll() {
        val jobsToCancel: List<Deferred<RichRenderedSnapshot?>>
        synchronized(lock) {
            wipeGeneration += 1L
            lruEntries.clear()
            totalBytes = 0L
            jobsToCancel = inFlight.values.toList()
            inFlight.clear()
        }
        for (job in jobsToCancel) {
            job.cancel()
        }
        runOnMainIfAvailable {
            teardownWebViewOnMain(deleteDedicatedProfile = true)
        }
    }

    suspend fun renderMermaid(
        context: Context,
        source: String,
        isDark: Boolean,
        isHighContrast: Boolean = false,
        maxWidthDp: Float,
        density: Float,
        isLockedProvider: () -> Boolean,
    ): RichRenderedSnapshot? = enqueueRender(
        context = context,
        kind = NativeRichRenderKind.MERMAID,
        source = source,
        isDark = isDark,
        isHighContrast = isHighContrast,
        maxWidthDp = maxWidthDp,
        density = density,
        isLockedProvider = isLockedProvider,
    )

    suspend fun renderMath(
        context: Context,
        tex: String,
        displayMode: Boolean,
        isDark: Boolean,
        isHighContrast: Boolean = false,
        maxWidthDp: Float,
        density: Float,
        isLockedProvider: () -> Boolean,
    ): RichRenderedSnapshot? = enqueueRender(
        context = context,
        kind = if (displayMode) NativeRichRenderKind.MATH_BLOCK else NativeRichRenderKind.MATH_INLINE,
        source = tex,
        isDark = isDark,
        isHighContrast = isHighContrast,
        maxWidthDp = maxWidthDp,
        density = density,
        isLockedProvider = isLockedProvider,
    )

    // ---- Serialized Queue & Bounded Memory-Only LRU Cache ----

    private suspend fun enqueueRender(
        context: Context,
        kind: NativeRichRenderKind,
        source: String,
        isDark: Boolean,
        isHighContrast: Boolean,
        maxWidthDp: Float,
        density: Float,
        isLockedProvider: () -> Boolean,
    ): RichRenderedSnapshot? {
        if (isLockedProvider()) return null
        val cleanSource = NativeRichRendererSecurityPolicy.validateSource(source, kind) ?: return null
        ensureAssetProbe(context)
        val available = when (kind) {
            NativeRichRenderKind.MERMAID -> hasMermaidFile
            NativeRichRenderKind.MATH_BLOCK,
            NativeRichRenderKind.MATH_INLINE,
            -> hasKaTeXFiles
        }
        if (!available) return null

        val widthBucket = NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp)
        val safeDensity = density.coerceIn(1.0f, 4.5f)
        val densityBucket = (safeDensity * 100f).roundToInt()
        val key = NativeRichRendererSecurityPolicy.cacheKey(
            kind = kind,
            source = cleanSource,
            isDark = isDark,
            isHighContrast = isHighContrast,
            maxWidthBucketDp = widthBucket,
            densityBucket = densityBucket,
        )

        val appCtx = appContextRef ?: context.applicationContext.also { appContextRef = it }

        val deferred = synchronized(lock) {
            lruEntries[key]?.snapshot?.let { return it }
            val capturedGen = wipeGeneration
            val active = inFlight[key]
            if (active != null && active.isActive) {
                active
            } else {
                val created = renderScope.async {
                    try {
                        renderMutex.withLock {
                            if (wipeGeneration != capturedGen || isLockedProvider()) {
                                return@withLock null
                            }
                            synchronized(lock) {
                                lruEntries[key]?.snapshot?.let { return@withLock it }
                            }
                            val snapshot = performSandboxedRender(
                                appContext = appCtx,
                                kind = kind,
                                source = cleanSource,
                                isDark = isDark,
                                maxWidthDp = widthBucket,
                                density = safeDensity,
                                capturedGen = capturedGen,
                                isLockedProvider = isLockedProvider,
                            )
                            if (snapshot != null && wipeGeneration == capturedGen && !isLockedProvider()) {
                                synchronized(lock) {
                                    if (wipeGeneration == capturedGen && !isLockedProvider()) {
                                        putLocked(key, snapshot)
                                    }
                                }
                                snapshot
                            } else {
                                null
                            }
                        }
                    } finally {
                        synchronized(lock) {
                            inFlight.remove(key)
                        }
                    }
                }
                inFlight[key] = created
                created
            }
        }

        return try {
            val result = deferred.await()
            if (isLockedProvider()) null else result
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        }
    }

    private fun putLocked(key: String, snapshot: RichRenderedSnapshot) {
        val size = max(1, snapshot.estimatedBytes)
        if (size > NativeRichContentLimits.MAX_CACHE_BYTES) return
        lruEntries.remove(key)?.let { old ->
            totalBytes = (totalBytes - old.byteSize).coerceAtLeast(0L)
        }
        lruEntries[key] = CachedEntry(snapshot = snapshot, byteSize = size)
        totalBytes += size.toLong()
        val iter = lruEntries.entries.iterator()
        while ((lruEntries.size > NativeRichContentLimits.MAX_CACHE_ENTRIES ||
                totalBytes > NativeRichContentLimits.MAX_CACHE_BYTES.toLong()) &&
            iter.hasNext()
        ) {
            val eldest = iter.next()
            totalBytes = (totalBytes - eldest.value.byteSize).coerceAtLeast(0L)
            iter.remove()
        }
    }

    // ---- Sandboxed Off-Screen WebView Execution ----

    private suspend fun performSandboxedRender(
        appContext: Context,
        kind: NativeRichRenderKind,
        source: String,
        isDark: Boolean,
        maxWidthDp: Int,
        density: Float,
        capturedGen: Long,
        isLockedProvider: () -> Boolean,
    ): RichRenderedSnapshot? {
        val assets = loadAssetsOnIo(appContext)
        val hasRequired = when (kind) {
            NativeRichRenderKind.MERMAID -> assets.hasMermaid
            NativeRichRenderKind.MATH_BLOCK,
            NativeRichRenderKind.MATH_INLINE,
            -> assets.hasKaTeX
        }
        if (!hasRequired || wipeGeneration != capturedGen || isLockedProvider()) {
            return null
        }

        val outcome: RenderAttemptOutcome? = withTimeoutOrNull(policy.renderTimeoutMs) {
            withContext(Dispatchers.Main.immediate) {
                val ready = ensureSandboxedWebViewReadyOnMain(
                    appContext = appContext,
                    assets = assets,
                    capturedGen = capturedGen,
                    isLockedProvider = isLockedProvider,
                )
                val wv = webView
                if (!ready || wv == null || wipeGeneration != capturedGen || isLockedProvider()) {
                    return@withContext RenderAttemptOutcome.FailedCleanly
                }

                val viewportWDp = maxWidthDp.coerceIn(240, NativeRichContentLimits.MAX_RENDERED_DIMENSION_DP.toInt())
                val viewportHDp = if (kind == NativeRichRenderKind.MATH_INLINE) 220 else 1_200
                val initialWPx = ceil(viewportWDp * density).toInt().coerceIn(240, NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
                val initialHPx = ceil(viewportHDp * density).toInt().coerceIn(200, NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
                resizeWebViewOnMain(wv, initialWPx, initialHPx)

                val jobId = jobSeq.incrementAndGet()
                val startScript = NativeRichRendererSecurityPolicy.buildStartRenderScript(
                    jobId = jobId,
                    kind = kind,
                    source = source,
                    isDark = isDark,
                    maxWidthDp = viewportWDp,
                )
                val started = evaluateJsStringOnMain(wv, startScript)
                if (started == null || wipeGeneration != capturedGen || isLockedProvider()) {
                    return@withContext RenderAttemptOutcome.FailedCleanly
                }

                val metrics = pollRenderCompletionOnMain(
                    webView = wv,
                    jobId = jobId,
                    capturedGen = capturedGen,
                    isLockedProvider = isLockedProvider,
                ) ?: return@withContext RenderAttemptOutcome.FailedCleanly

                if (!metrics.ok || metrics.widthDp <= 1.0 || metrics.heightDp <= 1.0) {
                    return@withContext RenderAttemptOutcome.FailedCleanly
                }

                val clampedWDp = ceil(metrics.widthDp).coerceIn(1.0, NativeRichContentLimits.MAX_RENDERED_DIMENSION_DP)
                val clampedHDp = ceil(metrics.heightDp).coerceIn(1.0, NativeRichContentLimits.MAX_RENDERED_DIMENSION_DP)
                val targetWPx = ceil(clampedWDp * density).toInt().coerceAtLeast(1)
                val targetHPx = ceil(clampedHDp * density).toInt().coerceAtLeast(1)

                val needResizeW = max(initialWPx, min(NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX, targetWPx + ceil(16f * density).toInt()))
                val needResizeH = max(initialHPx, min(NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX, targetHPx + ceil(16f * density).toInt()))
                if (needResizeW > initialWPx || needResizeH > initialHPx) {
                    resizeWebViewOnMain(wv, needResizeW, needResizeH)
                }

                awaitVisualStateCommitOnMain(wv)
                if (wipeGeneration != capturedGen || isLockedProvider() || webView !== wv) {
                    return@withContext RenderAttemptOutcome.FailedCleanly
                }

                var rawBitmap = captureBitmapOnMain(
                    webView = wv,
                    targetWPx = targetWPx,
                    targetHPx = targetHPx,
                ) ?: return@withContext RenderAttemptOutcome.FailedCleanly

                val hasContent = withContext(Dispatchers.Default) { hasVisiblePixels(rawBitmap) }
                if (!hasContent) {
                    // Retry once after an extra paint frame in case Chromium just committed font glyphs.
                    delay(60L)
                    if (wipeGeneration != capturedGen || isLockedProvider() || webView !== wv) {
                        return@withContext RenderAttemptOutcome.FailedCleanly
                    }
                    awaitVisualStateCommitOnMain(wv)
                    rawBitmap = captureBitmapOnMain(
                        webView = wv,
                        targetWPx = targetWPx,
                        targetHPx = targetHPx,
                    ) ?: return@withContext RenderAttemptOutcome.FailedCleanly
                    val retryVisible = withContext(Dispatchers.Default) { hasVisiblePixels(rawBitmap) }
                    if (!retryVisible) {
                        return@withContext RenderAttemptOutcome.FailedCleanly
                    }
                }

                RenderAttemptOutcome.Success(
                    bitmap = rawBitmap,
                    metrics = metrics,
                    logicalWidthDp = clampedWDp.toFloat(),
                    logicalHeightDp = clampedHDp.toFloat(),
                )
            }
        }

        if (outcome == null) {
            // Hard 5-second timeout: tear down wedged WebView so pathological input cannot stall future renders.
            if (wipeGeneration == capturedGen) {
                withContext(Dispatchers.Main.immediate) {
                    teardownWebViewOnMain(deleteDedicatedProfile = false)
                }
            }
            return null
        }

        if (outcome !is RenderAttemptOutcome.Success || wipeGeneration != capturedGen || isLockedProvider()) {
            return null
        }

        val bitmap = outcome.bitmap
        val metrics = outcome.metrics
        val pngBytes = if (kind == NativeRichRenderKind.MERMAID || kind == NativeRichRenderKind.MATH_BLOCK) {
            withContext(Dispatchers.Default) {
                encodeThemedMermaidPng(bitmap = bitmap, isDark = isDark, density = density)
            }
        } else {
            null
        }
        val estBytes = max(4_096, bitmap.allocationByteCount + (pngBytes?.size ?: 0))
        val descentDp = metrics.descentDp.toFloat().coerceIn(0f, outcome.logicalHeightDp)
        return RichRenderedSnapshot(
            imageBitmap = bitmap.asImageBitmap(),
            logicalWidthDp = outcome.logicalWidthDp,
            logicalHeightDp = outcome.logicalHeightDp,
            descentDp = descentDp,
            pngBytes = pngBytes,
            estimatedBytes = estBytes,
        )
    }

    private suspend fun loadAssetsOnIo(appContext: Context): RichRendererBundledAssets {
        loadedAssets?.let { return it }
        return withContext(Dispatchers.IO) {
            loadedAssets?.let { return@withContext it }
            val assets = RichRendererBundledAssets(
                mermaidJs = readAssetTextOrNull(appContext, SandboxedRichWebViewSettingsPolicy.MERMAID_ASSET_PATH),
                katexJs = readAssetTextOrNull(appContext, SandboxedRichWebViewSettingsPolicy.KATEX_JS_ASSET_PATH),
                katexCss = readAssetTextOrNull(appContext, SandboxedRichWebViewSettingsPolicy.KATEX_CSS_ASSET_PATH),
            )
            loadedAssets = assets
            assets
        }
    }

    private fun readAssetTextOrNull(context: Context, assetPath: String): String? =
        runCatching {
            context.assets.open(assetPath).bufferedReader(Charsets.UTF_8).use { it.readText() }
                .takeIf { it.isNotEmpty() }
        }.getOrNull()

    @SuppressLint("SetJavaScriptEnabled")
    private suspend fun ensureSandboxedWebViewReadyOnMain(
        appContext: Context,
        assets: RichRendererBundledAssets,
        capturedGen: Long,
        isLockedProvider: () -> Boolean,
    ): Boolean {
        val existing = webView
        if (existing != null && hasLoadedInitialShell) {
            attachHostContainerIfActivityAvailable()
            return true
        }

        teardownWebViewOnMain(deleteDedicatedProfile = false)
        if (wipeGeneration != capturedGen || isLockedProvider()) return false

        val html = withContext(Dispatchers.Default) {
            val nonceBytes = ByteArray(NativeRichContentLimits.MIN_NONCE_BYTES)
            secureRandom.nextBytes(nonceBytes)
            val nonce = NativeRichRendererSecurityPolicy.encodeNonceHex(nonceBytes)
            NativeRichRendererSecurityPolicy.buildSandboxedShellHtml(nonce = nonce, assets = assets)
        }
        if (wipeGeneration != capturedGen || isLockedProvider()) return false

        val wv = try {
            WebView(MutableContextWrapper(appContext))
        } catch (_: Throwable) {
            return false
        }

        // Dedicated non-default WebView profile (isolated cookies/storage) when MULTI_PROFILE is supported.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            runCatching {
                WebViewCompat.setProfile(wv, policy.profileName)
                val profile = WebViewCompat.getProfile(wv)
                profile.cookieManager.setAcceptCookie(policy.acceptCookiesOnDedicatedProfile)
                profile.cookieManager.setAcceptThirdPartyCookies(wv, policy.acceptThirdPartyCookies)
                usedMultiProfile = true
            }
        } else {
            // Never alter default CookieManager.setAcceptCookie(false) globally; keep per-WebView only.
            runCatching {
                CookieManager.getInstance().setAcceptThirdPartyCookies(wv, policy.acceptThirdPartyCookies)
            }
        }

        applyHardenedSettings(wv)

        wv.setBackgroundColor(AndroidColor.TRANSPARENT)
        wv.setLayerType(View.LAYER_TYPE_SOFTWARE, null)
        wv.isHorizontalScrollBarEnabled = false
        wv.isVerticalScrollBarEnabled = false
        wv.isFocusable = false
        wv.isFocusableInTouchMode = false
        wv.isClickable = false
        wv.isLongClickable = false
        wv.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS

        val loadDeferred = CompletableDeferred<Boolean>()
        initialShellDeferred = loadDeferred
        hasLoadedInitialShell = false

        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                if (NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                        url = request?.url?.toString(),
                        isForMainFrame = request?.isForMainFrame == true,
                        hasLoadedInitialShell = hasLoadedInitialShell,
                    )
                ) {
                    return null
                }
                // Fail-closed: unconditionally deny EVERY subresource/network/file request with HTTP 403.
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    policy.interceptedRequestHttpStatus,
                    "Forbidden",
                    mapOf("Cache-Control" to "no-store"),
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?,
            ): Boolean {
                // Fail-closed: cancel every navigation attempt from inside the sandboxed shell.
                return policy.cancelAllOverrideUrlNavigations
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (webView === view) {
                    hasLoadedInitialShell = true
                    loadDeferred.complete(true)
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?,
            ) {
                if (webView === view && request?.isForMainFrame == true && !hasLoadedInitialShell) {
                    loadDeferred.complete(false)
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?,
            ) {
                if (webView === view && request?.isForMainFrame == true && !hasLoadedInitialShell) {
                    loadDeferred.complete(false)
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?,
            ): Boolean {
                loadDeferred.complete(false)
                if (webView === view) {
                    teardownWebViewOnMain(deleteDedicatedProfile = false)
                }
                return true
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                result?.cancel()
                return true
            }

            override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                result?.cancel()
                return true
            }

            override fun onJsPrompt(
                view: WebView?,
                url: String?,
                message: String?,
                defaultValue: String?,
                result: JsPromptResult?,
            ): Boolean {
                result?.cancel()
                return true
            }

            override fun onJsBeforeUnload(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                result?.cancel()
                return true
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: android.os.Message?,
            ): Boolean = false

            override fun onPermissionRequest(request: PermissionRequest?) {
                request?.deny()
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?,
            ) {
                callback?.invoke(origin, false, false)
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<android.net.Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean = false
        }

        val container = NonInteractiveRichHostFrame(appContext).apply {
            alpha = 0.01f
            isFocusable = false
            isFocusableInTouchMode = false
            isClickable = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            addView(wv, FrameLayout.LayoutParams(680, 800))
        }

        webView = wv
        hostContainer = container
        attachHostContainerIfActivityAvailable()
        resizeWebViewOnMain(wv, 680, 800)

        // Opaque `null` origin so CookieManager never attaches server session cookies.
        wv.loadDataWithBaseURL(
            policy.loadBaseUrl,
            html,
            policy.loadMimeType,
            policy.loadEncoding,
            policy.loadHistoryUrl,
        )

        val loaded = loadDeferred.await()
        if (!loaded || wipeGeneration != capturedGen || isLockedProvider() || webView !== wv) {
            teardownWebViewOnMain(deleteDedicatedProfile = false)
            return false
        }
        return true
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun applyHardenedSettings(wv: WebView) {
        wv.settings.apply {
            javaScriptEnabled = policy.javaScriptEnabled
            blockNetworkLoads = policy.blockNetworkLoads
            blockNetworkImage = policy.blockNetworkImage
            allowFileAccess = policy.allowFileAccess
            allowContentAccess = policy.allowContentAccess
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = policy.allowFileAccessFromFileURLs
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = policy.allowUniversalAccessFromFileURLs
            domStorageEnabled = policy.domStorageEnabled
            @Suppress("DEPRECATION")
            databaseEnabled = policy.databaseEnabled
            cacheMode = WebSettings.LOAD_NO_CACHE
            setSupportMultipleWindows(policy.supportMultipleWindows)
            javaScriptCanOpenWindowsAutomatically = policy.javaScriptCanOpenWindowsAutomatically
            @Suppress("DEPRECATION")
            setGeolocationEnabled(policy.geolocationEnabled)
            mediaPlaybackRequiresUserGesture = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            safeBrowsingEnabled = true
            useWideViewPort = false
            loadWithOverviewMode = false
            textZoom = 100
        }
    }

    private fun attachHostContainerIfActivityAvailable() {
        val container = hostContainer ?: return
        val activity = activeActivityRef?.get()?.takeIf { !it.isDestroyed && !it.isFinishing } ?: return
        if (hostAttachedActivityRef?.get() === activity && container.parent != null) {
            return
        }
        detachHostContainerFromParent()
        val contentRoot = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
        runCatching {
            // Index 0 places the 0.01-alpha non-interactive host strictly behind opaque Compose content
            // while remaining within the active window's viewport so Chromium actively composites frames.
            contentRoot.addView(
                container,
                0,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ),
            )
            hostAttachedActivityRef = WeakReference(activity)
        }
    }

    private fun detachHostContainerFromParent() {
        val container = hostContainer
        val parent = container?.parent as? ViewGroup
        if (container != null && parent != null) {
            runCatching { parent.removeView(container) }
        }
        hostAttachedActivityRef = null
    }

    private fun resizeWebViewOnMain(wv: WebView, widthPx: Int, heightPx: Int) {
        val w = widthPx.coerceIn(1, NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
        val h = heightPx.coerceIn(1, NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
        val lp = wv.layoutParams
        if (lp == null || lp.width != w || lp.height != h) {
            wv.layoutParams = FrameLayout.LayoutParams(w, h)
        }
        val wSpec = View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY)
        val hSpec = View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY)
        wv.measure(wSpec, hSpec)
        wv.layout(0, 0, w, h)
        wv.scrollTo(0, 0)
    }

    private suspend fun evaluateJsStringOnMain(wv: WebView, script: String): String? {
        val result = CompletableDeferred<String?>()
        try {
            wv.evaluateJavascript(script) { value ->
                result.complete(value)
            }
        } catch (_: Throwable) {
            result.complete(null)
        }
        return result.await()
    }

    private suspend fun pollRenderCompletionOnMain(
        webView: WebView,
        jobId: Long,
        capturedGen: Long,
        isLockedProvider: () -> Boolean,
    ): RichRenderJsMetrics? {
        val pollScript = NativeRichRendererSecurityPolicy.buildPollRenderScript(jobId)
        var attempts = 0
        while (wipeGeneration == capturedGen && !isLockedProvider() && this.webView === webView) {
            val raw = evaluateJsStringOnMain(webView, pollScript) ?: return null
            val parsed = parsePollEnvelope(raw)
            when (parsed) {
                is PollResult.Done -> return parsed.metrics
                PollResult.Stale -> return null
                PollResult.Pending -> {
                    attempts += 1
                    delay(if (attempts < 10) 16L else 30L)
                }
            }
        }
        return null
    }

    private sealed class PollResult {
        data object Pending : PollResult()
        data object Stale : PollResult()
        data class Done(val metrics: RichRenderJsMetrics) : PollResult()
    }

    private fun parsePollEnvelope(rawJsResult: String): PollResult {
        return try {
            // `evaluateJavascript` returns a JSON-encoded string literal (e.g. `"{\"status\":\"done\",...}"`).
            val unquoted = Json.decodeFromString<String>(rawJsResult)
            val obj = Json.parseToJsonElement(unquoted).jsonObject
            when (obj["status"]?.jsonPrimitive?.contentOrNull) {
                "pending" -> PollResult.Pending
                "done" -> {
                    val res = obj["result"] as? JsonObject
                    val ok = res?.get("ok")?.jsonPrimitive?.booleanOrNull == true
                    val w = res?.get("width")?.jsonPrimitive?.doubleOrNull ?: 0.0
                    val h = res?.get("height")?.jsonPrimitive?.doubleOrNull ?: 0.0
                    val d = res?.get("descent")?.jsonPrimitive?.doubleOrNull ?: 0.0
                    PollResult.Done(RichRenderJsMetrics(ok = ok, widthDp = w, heightDp = h, descentDp = d))
                }
                else -> PollResult.Stale
            }
        } catch (_: Throwable) {
            PollResult.Stale
        }
    }

    private suspend fun awaitVisualStateCommitOnMain(wv: WebView) {
        val visualDone = CompletableDeferred<Unit>()
        val reqId = visualStateSeq.incrementAndGet()
        runCatching {
            wv.postVisualStateCallback(
                reqId,
                object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        visualDone.complete(Unit)
                    }
                },
            )
        }.onFailure {
            visualDone.complete(Unit)
        }
        withTimeoutOrNull(180L) {
            visualDone.await()
        }
        // One extra display frame for software rasterization of newly loaded glyphs/paths.
        delay(20L)
    }

    private fun captureBitmapOnMain(
        webView: WebView,
        targetWPx: Int,
        targetHPx: Int,
    ): Bitmap? {
        val maxEdge = NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX
        val scale = min(
            1f,
            min(
                maxEdge.toFloat() / max(1, targetWPx).toFloat(),
                maxEdge.toFloat() / max(1, targetHPx).toFloat(),
            ),
        )
        val outW = max(1, (targetWPx * scale).roundToInt())
        val outH = max(1, (targetHPx * scale).roundToInt())

        return try {
            val bmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            if (scale < 0.999f) {
                canvas.scale(scale, scale)
            }
            webView.draw(canvas)
            bmp
        } catch (_: OutOfMemoryError) {
            null
        } catch (_: Throwable) {
            null
        }
    }

    private fun hasVisiblePixels(bitmap: Bitmap): Boolean {
        val w = bitmap.width
        val h = bitmap.height
        if (w <= 0 || h <= 0) return false
        val stepX = max(1, w / 48)
        val stepY = max(1, h / 48)
        var y = 0
        while (y < h) {
            var x = 0
            while (x < w) {
                if ((bitmap.getPixel(x, y) ushr 24) > 8) {
                    return true
                }
                x += stepX
            }
            y += stepY
        }
        return false
    }

    /**
     * Composites a transparent Mermaid snapshot onto an opaque theme-matched background with
     * breathing room so tap-to-zoom in [com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen]
     * and system Share always maintain crisp contrast in both light and dark themes.
     */
    private fun encodeThemedMermaidPng(
        bitmap: Bitmap,
        isDark: Boolean,
        density: Float,
    ): ByteArray? {
        val pad = (16f * density).roundToInt().coerceIn(12, 48)
        val outW = (bitmap.width + pad * 2).coerceAtMost(NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
        val outH = (bitmap.height + pad * 2).coerceAtMost(NativeRichContentLimits.MAX_RENDERED_BITMAP_EDGE_PX)
        val composed = try {
            Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        } catch (_: OutOfMemoryError) {
            return null
        }
        return try {
            val canvas = Canvas(composed)
            canvas.drawColor(if (isDark) 0xFF1A1D24.toInt() else AndroidColor.WHITE)
            canvas.drawBitmap(bitmap, pad.toFloat(), pad.toFloat(), null)
            val stream = ByteArrayOutputStream(32 * 1024)
            if (!composed.compress(Bitmap.CompressFormat.PNG, 100, stream)) return null
            val bytes = stream.toByteArray()
            if (bytes.isEmpty() || bytes.size > NativeChatImageLimits.MAX_IMAGE_BYTES) null else bytes
        } catch (_: Throwable) {
            null
        } finally {
            composed.recycle()
        }
    }

    private fun teardownWebViewOnMain(deleteDedicatedProfile: Boolean) {
        val pending = initialShellDeferred
        initialShellDeferred = null
        hasLoadedInitialShell = false
        pending?.complete(false)

        detachHostContainerFromParent()
        val wv = webView
        webView = null
        hostContainer = null
        if (wv != null) {
            runCatching {
                wv.stopLoading()
                wv.webViewClient = WebViewClient()
                wv.webChromeClient = null
                wv.loadUrl("about:blank")
                (wv.parent as? ViewGroup)?.removeView(wv)
                wv.clearCache(true)
                wv.clearHistory()
                wv.destroy()
            }
        }

        if (deleteDedicatedProfile && usedMultiProfile) {
            usedMultiProfile = false
            runCatching {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    val store = ProfileStore.getInstance()
                    store.getProfile(policy.profileName)?.let { profile ->
                        runCatching { profile.cookieManager.removeAllCookies(null) }
                        runCatching { profile.webStorage.deleteAllData() }
                    }
                    store.deleteProfile(policy.profileName)
                }
            }
        }
    }

    private fun runOnMainIfAvailable(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull() ?: return
        if (Looper.myLooper() === mainLooper) {
            block()
        } else {
            Handler(mainLooper).post(block)
        }
    }

    /** Zero-interaction container preserving explicit child WebView dimensions without clipping. */
    private class NonInteractiveRichHostFrame(context: Context) : FrameLayout(context) {
        override fun onInterceptTouchEvent(ev: MotionEvent?): Boolean = false
        override fun dispatchTouchEvent(ev: MotionEvent?): Boolean = false

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            var maxW = 1
            var maxH = 1
            for (i in 0 until childCount) {
                val child = getChildAt(i)
                val lp = child.layoutParams
                val cw = if (lp != null && lp.width > 0) lp.width else 680
                val ch = if (lp != null && lp.height > 0) lp.height else 800
                child.measure(
                    MeasureSpec.makeMeasureSpec(cw, MeasureSpec.EXACTLY),
                    MeasureSpec.makeMeasureSpec(ch, MeasureSpec.EXACTLY),
                )
                if (cw > maxW) maxW = cw
                if (ch > maxH) maxH = ch
            }
            setMeasuredDimension(maxW, maxH)
        }
    }
}
