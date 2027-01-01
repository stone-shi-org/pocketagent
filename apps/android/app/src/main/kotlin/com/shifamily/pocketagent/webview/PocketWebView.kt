package com.shifamily.pocketagent.webview

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Rect
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.DragEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup
import android.webkit.ClientCertRequest
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.core.AppLockAction
import com.shifamily.pocketagent.core.AppLockGatedEvent
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AppSearchResyncEventPayload
import com.shifamily.pocketagent.core.AppSearchResyncReason
import com.shifamily.pocketagent.core.AssetPrefetcher
import com.shifamily.pocketagent.core.AttentionInboxWebEventPayload
import com.shifamily.pocketagent.core.BlobTransferAssembler
import com.shifamily.pocketagent.core.BlobTransferStep
import com.shifamily.pocketagent.core.BridgeBootstrapConfig
import com.shifamily.pocketagent.core.BridgeCapabilities
import com.shifamily.pocketagent.core.BridgeDecodeResult
import com.shifamily.pocketagent.core.BridgeFrameContext
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.BridgeMessageDecoder
import com.shifamily.pocketagent.core.CommandPaletteResyncEventPayload
import com.shifamily.pocketagent.core.CommandPaletteResyncReason
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.DownloadRequestValidator
import com.shifamily.pocketagent.core.DownloadValidationResult
import com.shifamily.pocketagent.core.DropPayloadValidator
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.InPageDownloadFailureReason
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LocalNetworkClassifier
import com.shifamily.pocketagent.core.MTLSChallengeDecision
import com.shifamily.pocketagent.core.MTLSChallengeHandler
import com.shifamily.pocketagent.core.MTLSChallengeRequest
import com.shifamily.pocketagent.core.NativeChromeActionKind
import com.shifamily.pocketagent.core.NativeChromeActionPayload
import com.shifamily.pocketagent.core.NativeChromeActionSource
import com.shifamily.pocketagent.core.PdfAnnotatorCancelReason
import com.shifamily.pocketagent.core.PdfAnnotatorResultPayload
import com.shifamily.pocketagent.core.NativeDropEventPayload
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.NativeKeyEventPayload
import com.shifamily.pocketagent.core.NetworkChangeEventPayload
import com.shifamily.pocketagent.core.OfflineNotesResyncEventPayload
import com.shifamily.pocketagent.core.OfflineNotesResyncReason
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginCookieExpiryPlanner
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.PredictiveBackDecision
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TerminalPinchQuantizer
import com.shifamily.pocketagent.core.TerminalZoomEventPayload
import com.shifamily.pocketagent.core.ThemeSurfacePayload
import com.shifamily.pocketagent.core.WebFileChooserMimePolicy
import com.shifamily.pocketagent.core.WebMediaPermissionDecision
import com.shifamily.pocketagent.core.WebMediaPermissionPolicy
import com.shifamily.pocketagent.core.WebMediaResource
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.network.LocalNetworkPermission
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URI
import java.util.UUID

@Stable
class WebShellState {
    var isLoading: Boolean by mutableStateOf(false)
    var estimatedProgress: Float by mutableFloatStateOf(0f)
    var currentUrl: String? by mutableStateOf(null)
    var loadError: HealthProbeFailure? by mutableStateOf(null)
    var hasLoadedOnce: Boolean by mutableStateOf(false)
    var hasFinishedInitialPaint: Boolean by mutableStateOf(false)
    var themeSurface: ThemeSurfacePayload by mutableStateOf(ThemeSurfacePayload.DEFAULT_LIGHT)
    var isAuthenticated: Boolean by mutableStateOf(false)
    var canGoBack: Boolean by mutableStateOf(false)
    var swipeBackEnabled: Boolean by mutableStateOf(false)
    var isTerminalFocused: Boolean by mutableStateOf(false)
}

/**
 * Controller managing a persistent Chromium [WebView] instance locked to the active
 * [ServerProfile]'s exact origin.
 *
 * - Persists `HttpOnly` session cookies in Chromium's [CookieManager] (explicitly flushed).
 * - Injects `assets/BridgeScript.js` via `WebViewCompat.addDocumentStartJavaScript` strictly
 *   on `originGuard.allowedOriginRules()`, exposing Phase 1 capabilities (`localNotify`,
 *   `audioSession`, and live `multiWindow`).
 * - Receives JS -> Kotlin bridge messages via `WebViewCompat.addWebMessageListener` strictly
 *   on `originGuard.allowedOriginRules()`, verifying `isMainFrame` + [OriginGuard] +
 *   [BridgeMessageDecoder] + [AppLockPolicy].
 * - Dispatches origin-verified `pocketagent:native-key` and `pocketagent:navigate` events
 *   with `cancelable: true` so `TerminalPage` and web fallback handlers coordinate cleanly.
 * - Routes `window.open` / `target="_blank"` through `WebViewTransport` and hands downloads
 *   to `onDownloadRequest` (same-origin OkHttp / cross-origin Custom Tabs without cookies).
 */
class PocketWebViewController(
    context: Context,
    val shellState: WebShellState,
    private val isLockedProvider: () -> Boolean,
    private val isSpotlightEnabledProvider: () -> Boolean = { false },
    private val isOfflineNotesEnabledProvider: () -> Boolean = { false },
    private val isNativeDropEligibleProvider: () -> Boolean = { false },
    private val webCacheManager: WebCacheManager? = null,
    private val hapticsManager: HapticsManager? = null,
    private val isTerminalPinchEligibleProvider: () -> Boolean = { false },
    private val initialUrlOverride: String? = null,
    private val onDidFinishLoad: (profileId: String, epochMs: Long) -> Unit,
    private val onBridgeMessage: (BridgeMessage) -> Unit,
    private val onDeepLink: (PocketAgentDeepLink) -> Unit,
    private val onNewWindowUrl: (String) -> Unit = {},
    private val onDownloadRequest: (
        url: String,
        userAgent: String,
        contentDisposition: String,
        mimeType: String,
    ) -> Unit = { _, _, _, _ -> },
    private val onVisitedUrl: (profileId: String, url: String) -> Unit = { _, _ -> },
    private val onLaunchFileChooser: ((intent: Intent, onResult: (Array<Uri>?) -> Unit) -> Boolean)? = null,
    private val onRequestMediaPermissions: ((permissions: Array<String>, onResult: (Map<String, Boolean>) -> Unit) -> Boolean)? = null,
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val bridgeTemplate: String by lazy {
        appContext.assets.open(BRIDGE_ASSET_NAME).bufferedReader(Charsets.UTF_8).use { it.readText() }
    }
    private val keyPayloadJson = Json { encodeDefaults = true }

    private var activeProfile: ServerProfile? = null
    @Volatile
    private var activeOriginGuard: OriginGuard? = null
    private var activeLayoutProfile: DeviceLayoutProfile = DeviceLayoutClassifier.classify(412, 915)
    private var activeSupportsNativeInk: Boolean = false
    private var scriptHandler: ScriptHandler? = null
    private var webMessageListenerRegistered: Boolean = false
    private var blobMessageListenerRegistered: Boolean = false
    private var activeBlobTransfer: ActiveBlobTransfer? = null
    private var installedBridgeProfileId: String? = null
    private var installedBridgeOrigin: String? = null
    private var lastLoadedProfileId: String? = null
    private var lastLoadedUrl: String? = null
    private var lastPrefetchedSignature: String? = null
    private var initialPaintFallbackRunnable: Runnable? = null
    private var initialPaintCeilingRunnable: Runnable? = null
    private var revealRequestSeq: Long = 0L
    private var excludeEdgeSystemGestures: Boolean = false
    private var nativeDockInsetVisible: Boolean = false
    private var pendingSpotlightResyncReason: AppSearchResyncReason? = null
    private var pendingCommandPaletteResyncReason: CommandPaletteResyncReason? = null
    private var pendingOfflineNotesResyncReason: OfflineNotesResyncReason? = null
    private var pendingNetworkChange: NetworkChangeEventPayload? = null
    private var pendingNavigateRequest: PendingNavigateRequest? = null
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingWebPermissionAllowedResources: Set<WebMediaResource> = emptySet()
    private val terminalPinchQuantizer = TerminalPinchQuantizer()
    private var isTerminalPinchInProgress: Boolean = false
    private var consumedMultiTouchGesture: Boolean = false
    private lateinit var terminalScaleGestureDetector: ScaleGestureDetector
    private val layoutChangeListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
        applySystemGestureExclusionRects()
    }
    @Volatile
    private var isDestroyed: Boolean = false

    val currentOriginGuard: OriginGuard?
        get() = activeOriginGuard

    val currentLiveUrl: String?
        get() = if (isDestroyed) null else webView.url

    val webView: WebView = createConfiguredWebView(context)

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun createConfiguredWebView(context: Context): WebView {
        if (BuildConfig.DEBUG && !webContentsDebuggingEnabled) {
            WebView.setWebContentsDebuggingEnabled(true)
            webContentsDebuggingEnabled = true
        }
        terminalScaleGestureDetector = ScaleGestureDetector(
            context,
            object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
                override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
                    if (!canTerminalPinchNow()) return false
                    terminalPinchQuantizer.begin()
                    isTerminalPinchInProgress = true
                    consumedMultiTouchGesture = true
                    return true
                }

                override fun onScale(detector: ScaleGestureDetector): Boolean {
                    if (!canTerminalPinchNow()) {
                        cancelActiveTerminalPinch()
                        return false
                    }
                    val steps = terminalPinchQuantizer.updateIncrementalFactor(detector.scaleFactor.toDouble())
                    for (delta in steps) {
                        if (!canTerminalPinchNow()) break
                        hapticsManager?.trigger(
                            style = NativeHapticStyle.SELECTION,
                            isLocked = isLockedProvider(),
                            view = webView,
                        )
                        dispatchTerminalZoom(TerminalZoomEventPayload(delta = delta))
                    }
                    return true
                }

                override fun onScaleEnd(detector: ScaleGestureDetector) {
                    terminalPinchQuantizer.end()
                    isTerminalPinchInProgress = false
                }
            },
        ).apply {
            // Prevent single-finger double-tap-and-drag from zooming a terminal unexpectedly.
            isQuickScaleEnabled = false
        }

        return PocketDropAwareWebView(
            context = context,
            shouldYieldDragToCompose = { event ->
                if (isLockedProvider()) {
                    // Never allow drag-and-drop into WebView while App Lock is active.
                    true
                } else if (isNativeDropEligibleProvider()) {
                    val desc = event.clipDescription
                    val mimes = if (desc != null) {
                        (0 until desc.mimeTypeCount).mapNotNull { desc.getMimeType(it) }
                    } else {
                        emptyList()
                    }
                    DropPayloadValidator.supportsAnyClipMimeType(mimes)
                } else {
                    false
                }
            },
        ).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(android.graphics.Color.WHITE)

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                allowFileAccess = false
                allowContentAccess = false
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = false
                useWideViewPort = true
                loadWithOverviewMode = true
                builtInZoomControls = false
                displayZoomControls = false
                cacheMode = WebSettings.LOAD_DEFAULT
            }

            val cookieManager = CookieManager.getInstance()
            cookieManager.setAcceptCookie(true)
            cookieManager.setAcceptThirdPartyCookies(this, false)

            setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
                if (isDestroyed || isLockedProvider()) return@setDownloadListener
                onDownloadRequest(
                    url.orEmpty(),
                    userAgent.orEmpty(),
                    contentDisposition.orEmpty(),
                    mimetype.orEmpty(),
                )
            }

            webViewClient = PocketWebViewClient()
            webChromeClient = PocketWebChromeClient()
            setOnTouchListener { _, event -> handleWebViewTouch(event) }
            addOnLayoutChangeListener(layoutChangeListener)

            if (isLockedProvider()) {
                visibility = View.INVISIBLE
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                isFocusable = false
                isFocusableInTouchMode = false
            }
        }
    }

    fun bindServer(
        profile: ServerProfile,
        layoutProfile: DeviceLayoutProfile,
        supportsNativeInk: Boolean = false,
        forceReload: Boolean = false,
    ) {
        if (isDestroyed) return
        val guard = OriginGuard.fromUrlString(profile.urlString)
        val desiredUrl = initialUrlOverride?.takeIf { guard?.isSameOriginNavigation(it) == true }
            ?: profile.urlString
        val profileChanged = lastLoadedProfileId != profile.id || lastLoadedUrl != desiredUrl
        val layoutChanged = activeLayoutProfile.bridgePlatform != layoutProfile.bridgePlatform ||
            activeLayoutProfile.supportsMultiWindow != layoutProfile.supportsMultiWindow ||
            activeLayoutProfile.layoutKind != layoutProfile.layoutKind ||
            activeSupportsNativeInk != supportsNativeInk

        activeProfile = profile
        activeOriginGuard = guard
        activeLayoutProfile = layoutProfile
        activeSupportsNativeInk = supportsNativeInk

        val desiredOrigin = guard?.allowedOrigin?.serialized
        val bridgeOriginChanged = installedBridgeProfileId != profile.id || installedBridgeOrigin != desiredOrigin
        if (bridgeOriginChanged) {
            completePendingFileChooser(null)
            cancelPendingWebPermissionRequest()
            // Only (re-)register WebMessageListener and DocumentStartJavaScript when the profile
            // or allowed origin actually changes. Removing/re-adding them mid-navigation on posture
            // updates triggers a Chromium WebView native crash (OriginMatcher / JsCommunicationHost).
            installOriginScopedBridge(
                profile = profile,
                originGuard = guard,
                layoutProfile = layoutProfile,
                supportsNativeInk = supportsNativeInk,
            )
            installedBridgeProfileId = profile.id
            installedBridgeOrigin = desiredOrigin
        } else if (!profileChanged && layoutChanged && guard != null) {
            // Live foldable open/half/close, tablet split-screen, or stylus attach/detach: update
            // `platform`, `capabilities.multiWindow`, `capabilities.pencilKit`, posture attribute,
            // and root CSS classes in-place without reloading the page or touching listener registrations.
            syncLiveLayout(layoutProfile, supportsNativeInk, guard)
        }

        if (profileChanged || forceReload) {
            shellState.loadError = null
            shellState.isLoading = true
            shellState.estimatedProgress = 0.08f
            shellState.swipeBackEnabled = false
            shellState.isTerminalFocused = false
            lastPrefetchedSignature = null
            if (profileChanged) {
                cancelInitialPaintTimers()
                cancelActiveTerminalPinch()
                cancelActiveBlobTransfer(notifyError = false)
                clearPendingNavigateUnlessFor(profile.id)
                pendingNetworkChange = null
                shellState.hasLoadedOnce = false
                shellState.hasFinishedInitialPaint = false
                shellState.isAuthenticated = false
                shellState.currentUrl = desiredUrl
                applyThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)
            }
            lastLoadedProfileId = profile.id
            lastLoadedUrl = desiredUrl
            webView.loadUrl(desiredUrl)
        }
    }

    fun loadSameOriginUrl(urlString: String) {
        if (isDestroyed || isLockedProvider()) return
        val guard = activeOriginGuard ?: return
        if (!guard.isSameOriginNavigation(urlString)) return
        shellState.loadError = null
        shellState.currentUrl = urlString
        webView.loadUrl(urlString)
    }

    fun reload() {
        if (isDestroyed) return
        val profile = activeProfile ?: return
        shellState.loadError = null
        shellState.isLoading = true
        shellState.estimatedProgress = 0.08f
        shellState.swipeBackEnabled = false
        lastPrefetchedSignature = null
        val current = webView.url
        val guard = activeOriginGuard
        if (current != null && guard != null && guard.isSameOriginNavigation(current)) {
            webView.reload()
        } else {
            val target = initialUrlOverride?.takeIf { guard?.isSameOriginNavigation(it) == true }
                ?: profile.urlString
            webView.loadUrl(target)
        }
    }

    fun clearWebCachePreservingCookies() {
        if (isDestroyed) return
        lastPrefetchedSignature = null
        webView.clearCache(true)
    }

    /**
     * Expires cookies strictly for [origin] in Chromium's [CookieManager] without calling
     * `removeAllCookies` (so other saved PocketAgent servers remain signed in).
     */
    fun clearSessionCookiesForOrigin(
        origin: Origin,
        profileUrlString: String? = null,
        clearWebViewHistoryAndCache: Boolean = true,
    ) {
        expireCookiesForOrigin(origin = origin, profileUrlString = profileUrlString)
        if (!isDestroyed && clearWebViewHistoryAndCache) {
            webView.clearCache(true)
            webView.clearHistory()
        }
    }

    fun flushCookies() {
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
            // Ignore flush errors during process teardown.
        }
    }

    fun goBackIfPossible(): Boolean {
        if (isDestroyed) return false
        if (webView.canGoBack()) {
            val history = webView.copyBackForwardList()
            val prevIndex = history.currentIndex - 1
            val prevUrl = if (prevIndex >= 0) history.getItemAtIndex(prevIndex)?.url else null
            val guard = activeOriginGuard
            if (prevUrl != null && guard != null && guard.isSameOriginNavigation(prevUrl)) {
                webView.goBack()
                return true
            }
        }
        return false
    }

    /** Goes back inside same-origin WebView history or dispatches `Ctrl+[` web fallback. */
    fun goBackSameOriginOrDispatchFallback(): Boolean {
        if (isLockedProvider()) return false
        if (goBackIfPossible()) return true
        return dispatchNativeKey(HardwareKeyCatalog.navigateBackFallbackWebPayload)
    }

    /**
     * Dispatches `pocketagent:navigate` `{ action: "back" }` for Android 14+ Predictive Back
     * only after re-verifying live URL provenance, App Lock state, and [PredictiveBackPolicy].
     */
    fun dispatchSwipeBackIfAllowed(): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val liveUrl = webView.url ?: return false
        val decision = PredictiveBackPolicy.evaluate(
            isLocked = false,
            hasActiveServer = activeProfile != null,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = false,
            swipeBackEnabledFromWeb = shellState.swipeBackEnabled,
            currentUrl = liveUrl,
            originGuard = guard,
        )
        if (decision != PredictiveBackDecision.DISPATCH_WEB_BACK) return false
        return dispatchNavigateEvent(route = null, action = "back")
    }

    /**
     * Updates Android's OS edge-gesture exclusion band on the WebView so finger strokes
     * near screen edges in Ink canvases, Notes sidebars, xterm terminals, and `/code/`
     * are delivered to the WebView instead of triggering OS edge-back.
     */
    fun setExcludeEdgeSystemGestures(exclude: Boolean) {
        if (isDestroyed) return
        if (excludeEdgeSystemGestures == exclude) return
        excludeEdgeSystemGestures = exclude
        applySystemGestureExclusionRects()
    }

    private fun applySystemGestureExclusionRects() {
        if (isDestroyed) return
        if (!excludeEdgeSystemGestures || webView.width <= 0 || webView.height <= 0) {
            webView.systemGestureExclusionRects = emptyList()
            return
        }
        val density = webView.resources.displayMetrics.density
        val edgeWidthPx = (48f * density).toInt().coerceAtMost(webView.width / 4)
        // Android caps system gesture exclusion height to 200dp per vertical edge.
        val bandHeightPx = (200f * density).toInt().coerceAtMost(webView.height)
        val top = ((webView.height - bandHeightPx) / 2).coerceAtLeast(0)
        val bottom = (top + bandHeightPx).coerceAtMost(webView.height)
        if (edgeWidthPx <= 0 || bottom <= top) {
            webView.systemGestureExclusionRects = emptyList()
            return
        }
        webView.systemGestureExclusionRects = listOf(
            Rect(0, top, edgeWidthPx, bottom),
            Rect(webView.width - edgeWidthPx, top, webView.width, bottom),
        )
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-key` `CustomEvent`
     * (`cancelable: true`) to the active main frame. Blocked while App Lock is active.
     */
    fun dispatchNativeKey(payload: NativeKeyEventPayload): Boolean {
        if (isDestroyed) return false
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLockedProvider())) {
            return false
        }
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = keyPayloadJson.encodeToString(payload)
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-key', {
                  detail: $detailJson,
                  cancelable: true
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:navigate` `CustomEvent`
     * (`cancelable: true`) to the active main frame. Blocked while App Lock is active.
     *
     * When called during cold start before initial page load finishes (`!shellState.hasLoadedOnce`),
     * buffers the request strictly in memory (cleared on lock, logout, server switch, or destroy)
     * and delivers it once `onPageFinished` confirms the allowed main-frame origin.
     */
    fun dispatchNavigateEvent(
        route: String?,
        action: String? = null,
        notificationTag: String? = null,
        expectedProfileId: String? = null,
    ): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard
        val currentUrl = webView.url
        val isTargetProfileBound = expectedProfileId == null || expectedProfileId == activeProfile?.id
        if (!shellState.hasLoadedOnce || !isTargetProfileBound || guard == null || currentUrl == null) {
            pendingNavigateRequest = PendingNavigateRequest(
                expectedProfileId = expectedProfileId ?: activeProfile?.id,
                route = route,
                action = action,
                notificationTag = notificationTag,
            )
            return true
        }
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (isCodePath(currentUrl) && route == null && action == "voice-mode") {
            val baseProfile = activeProfile
            if (baseProfile != null) {
                pendingNavigateRequest = PendingNavigateRequest(
                    expectedProfileId = expectedProfileId ?: baseProfile.id,
                    route = null,
                    action = action,
                    notificationTag = notificationTag,
                )
                val targetUrl = com.shifamily.pocketagent.core.DeepLinkRouter.buildUrl(
                    baseProfile.urlString,
                    "#/",
                )
                if (targetUrl != null) {
                    loadSameOriginUrl(targetUrl)
                    return true
                }
            }
            return false
        }
        pendingNavigateRequest = null
        return evaluateNavigateEventJs(
            guard = guard,
            route = route,
            action = action,
            notificationTag = notificationTag,
        )
    }

    fun clearPendingNavigate() {
        pendingNavigateRequest = null
    }

    /**
     * Clears any buffered navigation unless it was explicitly queued for [profileId]
     * (e.g. a cross-server notification tap or Spotlight target switching to [profileId]).
     */
    fun clearPendingNavigateUnlessFor(profileId: String?) {
        val pending = pendingNavigateRequest ?: return
        if (profileId == null || pending.expectedProfileId != profileId) {
            pendingNavigateRequest = null
        }
    }

    fun flushPendingNavigateIfNeeded(): Boolean {
        if (isDestroyed || isLockedProvider() || !shellState.hasLoadedOnce) return false
        val pending = pendingNavigateRequest ?: return false
        val profile = activeProfile ?: return false
        if (pending.expectedProfileId != null && pending.expectedProfileId != profile.id) {
            pendingNavigateRequest = null
            return false
        }
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        pendingNavigateRequest = null
        return evaluateNavigateEventJs(
            guard = guard,
            route = pending.route,
            action = pending.action,
            notificationTag = pending.notificationTag,
        )
    }

    private fun evaluateNavigateEventJs(
        guard: OriginGuard,
        route: String?,
        action: String?,
        notificationTag: String?,
    ): Boolean {
        val detailJson = Json.encodeToString(
            buildJsonObject {
                if (route != null) put("route", route)
                if (action != null) put("action", action)
                if (notificationTag != null) put("notificationTag", notificationTag)
            },
        )
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:navigate', {
                  detail: $detailJson,
                  cancelable: true
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-diff-ask-agent` `CustomEvent`
     * to pre-fill the active session's `PromptBox` (or insert a bracketed-paste reference
     * into a PTY terminal). Strictly pre-fill only — NEVER auto-sends. Denied while locked.
     */
    fun dispatchDiffAskAgent(payload: DiffViewerAskAgentPayload): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-diff-ask-agent', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:attention-inbox-action` `CustomEvent`
     * to the active main frame after a native Attention Inbox action mutates server state
     * (approval resolved, CI failure sent, or digest task toggled) so the open SPA refreshes.
     * Strictly denied while App Lock is active.
     */
    fun dispatchAttentionInboxAction(payload: AttentionInboxWebEventPayload): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:attention-inbox-action', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-chrome-action` `CustomEvent`
     * to the active main frame for Bottom Dock / Navigation Rail taps, Quick Capture,
     * Approval Banner Open/Allow/Deny, Voice HUD / MediaSession controls, and Live Status Pill.
     *
     * Interactive UI actions are strictly refused while App Lock is active; only remote
     * Bluetooth voice silence/stop actions (`VOICE_STOP` / `VOICE_MUTE`) are permitted if
     * an active voice lease existed before locking.
     */
    fun dispatchNativeChromeAction(payload: NativeChromeActionPayload): Boolean {
        if (isDestroyed) return false
        val allowWhileLocked = payload.source == NativeChromeActionSource.REMOTE_COMMAND &&
            (payload.action == NativeChromeActionKind.VOICE_STOP ||
                payload.action == NativeChromeActionKind.VOICE_MUTE)
        if (isLockedProvider() && !allowWhileLocked) {
            return false
        }
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-chrome-action', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Syncs `html.android-native[data-native-dock='visible']` on the active allowed main frame
     * strictly while the floating compact Bottom Dock overlays the WebView bottom edge.
     */
    fun syncNativeDockVisibilityAttribute(visible: Boolean) {
        nativeDockInsetVisible = visible
        if (isDestroyed) return
        val guard = activeOriginGuard ?: return
        val currentUrl = webView.url ?: return
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return
        val effectiveVisible = visible && !isCodePath(currentUrl)
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = if (effectiveVisible) {
            """
                (function() {
                  try {
                    if (window !== window.top || window.location.origin !== $expectedOrigin) return;
                    if (document.documentElement) {
                      document.documentElement.setAttribute('data-native-dock', 'visible');
                    }
                  } catch (_) {}
                })();
            """.trimIndent()
        } else {
            """
                (function() {
                  try {
                    if (window !== window.top || window.location.origin !== $expectedOrigin) return;
                    if (document.documentElement) {
                      document.documentElement.removeAttribute('data-native-dock');
                    }
                  } catch (_) {}
                })();
            """.trimIndent()
        }
        webView.evaluateJavascript(js, null)
    }

    /**
     * Extracts visible terminal text from the active allowed main frame strictly in RAM for
     * opt-in on-device AI summarization (`PA-410`). Denied while App Lock is active, never logged,
     * never written to disk, and bounded before returning to Kotlin.
     */
    fun extractVisibleTerminalTextForSummary(onResult: (String) -> Unit) {
        if (isDestroyed || isLockedProvider()) {
            onResult("")
            return
        }
        val guard = activeOriginGuard ?: run {
            onResult("")
            return
        }
        val currentUrl = webView.url ?: run {
            onResult("")
            return
        }
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) {
            onResult("")
            return
        }
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top || window.location.origin !== $expectedOrigin) return '';
                var rows = document.querySelectorAll('.xterm-rows');
                var text = '';
                if (rows && rows.length > 0) {
                  for (var i = 0; i < rows.length; i++) {
                    var t = (rows[i].innerText || rows[i].textContent || '').trim();
                    if (t.length > text.length) text = t;
                  }
                }
                if (!text) {
                  var pre = document.querySelector('.terminal, [data-terminal], pre');
                  if (pre) text = (pre.innerText || pre.textContent || '').trim();
                }
                if (text.length > 16000) text = text.slice(text.length - 16000);
                return text;
              } catch (_) {
                return '';
              }
            })();
        """.trimIndent()
        webView.evaluateJavascript(js) { rawJson ->
            if (isDestroyed || isLockedProvider() || rawJson.isNullOrBlank() || rawJson == "null") {
                onResult("")
                return@evaluateJavascript
            }
            val decoded = try {
                Json.decodeFromString<String>(rawJson)
            } catch (_: Exception) {
                ""
            }
            onResult(decoded)
        }
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-ink-result` `CustomEvent`
     * to the active main frame carrying an in-memory PNG + normalized vector JSON payload
     * (or cancellation reason).
     */
    fun dispatchNativeInkResult(payload: NativeInkResultPayload): Boolean {
        if (isDestroyed) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-ink-result', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-pdf-annotator-result` `CustomEvent`
     * to the active main frame when the native PDF + Jetpack Ink annotator closes (PA-382).
     */
    fun dispatchNativePdfAnnotatorResult(payload: PdfAnnotatorResultPayload): Boolean {
        if (isDestroyed) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-pdf-annotator-result', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-scan-result` `CustomEvent`
     * to the active main frame carrying a bounded in-memory PDF or JPEG payload (or cancel reason).
     */
    fun dispatchNativeScanResult(payload: DocumentScanResultPayload): Boolean {
        if (isDestroyed) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-scan-result', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-live-text-result` `CustomEvent`
     * to the active main frame carrying sanitized in-memory OCR / barcode text (or cancel reason).
     * Never writes recognized text to disk or logs.
     */
    fun dispatchNativeLiveTextResult(payload: LiveTextScanResultPayload): Boolean {
        if (isDestroyed) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-live-text-result', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-quicklook-result` `CustomEvent`
     * to the active main frame carrying an in-memory marked-up PDF/image (`<= 12 MiB`) or
     * cancellation reason (PA-378).
     */
    fun dispatchNativeQuickLookResult(payload: QuickLookResultPayload): Boolean {
        if (isDestroyed) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-quicklook-result', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Queues and (when unlocked, enabled, and loaded on the allowed origin) dispatches an
     * `OriginGuard`-checked `pocketagent:native-spotlight-resync` `CustomEvent` to the web app.
     */
    fun requestSpotlightResync(reason: AppSearchResyncReason) {
        if (isDestroyed) return
        pendingSpotlightResyncReason = reason
        flushPendingSpotlightResyncIfNeeded()
    }

    fun clearPendingSpotlightResync() {
        pendingSpotlightResyncReason = null
    }

    /**
     * Queues and (when unlocked and loaded on the allowed origin) dispatches an
     * `OriginGuard`-checked `pocketagent:native-command-palette-resync` `CustomEvent`
     * so `useHostFleet.ts` repopulates the in-memory `Ctrl+K` Command Palette index.
     */
    fun requestCommandPaletteResync(reason: CommandPaletteResyncReason) {
        if (isDestroyed) return
        pendingCommandPaletteResyncReason = reason
        flushPendingCommandPaletteResyncIfNeeded()
    }

    fun clearPendingCommandPaletteResync() {
        pendingCommandPaletteResyncReason = null
    }

    fun flushPendingCommandPaletteResyncIfNeeded(): Boolean {
        if (isDestroyed || isLockedProvider() || !shellState.hasLoadedOnce) return false
        val reason = pendingCommandPaletteResyncReason ?: return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        pendingCommandPaletteResyncReason = null
        val detailJson = CommandPaletteResyncEventPayload(reason).toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-command-palette-resync', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Queues and (when enabled, unlocked, and loaded on the allowed origin) dispatches an
     * `OriginGuard`-checked `pocketagent:native-offline-notes-resync` `CustomEvent` so the
     * currently open Markdown note caches immediately after enabling or unlocking.
     */
    fun requestOfflineNotesResync(reason: OfflineNotesResyncReason) {
        if (isDestroyed) return
        pendingOfflineNotesResyncReason = reason
        flushPendingOfflineNotesResyncIfNeeded()
    }

    fun clearPendingOfflineNotesResync() {
        pendingOfflineNotesResyncReason = null
    }

    fun flushPendingOfflineNotesResyncIfNeeded(): Boolean {
        if (isDestroyed) return false
        if (!isOfflineNotesEnabledProvider()) {
            pendingOfflineNotesResyncReason = null
            return false
        }
        if (isLockedProvider() || !shellState.hasLoadedOnce) return false
        val reason = pendingOfflineNotesResyncReason ?: return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        pendingOfflineNotesResyncReason = null
        val detailJson = OfflineNotesResyncEventPayload(reason).toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-offline-notes-resync', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:native-drop` `CustomEvent`
     * (`cancelable: true`) to `PromptBox` and `NotesVaultPage`. Strictly denied while
     * locked, off-origin, or on `/code/`.
     */
    fun dispatchNativeDrop(payload: NativeDropEventPayload): Boolean {
        if (isDestroyed || isLockedProvider() || payload.items.isEmpty()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-drop', {
                  detail: $detailJson,
                  cancelable: true
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Handles a debounced online/interface-switch transition from `ConnectivityObserver`.
     *
     * Defers strictly in memory while App Lock is active or before initial page load completes,
     * and dispatches `OriginGuard`-checked `pocketagent:network-change` once eligible so
     * `ws-client.ts` and SSE hooks immediately reset reconnect backoff.
     */
    fun handleNetworkChange(payload: NetworkChangeEventPayload) {
        if (isDestroyed || !payload.online) return
        if (isLockedProvider() || !shellState.hasLoadedOnce) {
            pendingNetworkChange = payload
            return
        }
        dispatchNetworkChangeIfEligible(payload)
    }

    fun clearPendingNetworkChange() {
        pendingNetworkChange = null
    }

    fun flushPendingNetworkChangeIfNeeded(): Boolean {
        if (isDestroyed || isLockedProvider() || !shellState.hasLoadedOnce) return false
        val pending = pendingNetworkChange ?: return false
        pendingNetworkChange = null
        return dispatchNetworkChangeIfEligible(pending)
    }

    private fun dispatchNetworkChangeIfEligible(payload: NetworkChangeEventPayload): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:network-change', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    /**
     * Dispatches an `OriginGuard`-checked `pocketagent:terminal-zoom` `CustomEvent`
     * with a discrete 1 pt step to the active PTY terminal main frame (PA-377).
     */
    fun dispatchTerminalZoom(payload: TerminalZoomEventPayload): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (isCodePath(currentUrl) || PredictiveBackPolicy.isProtectedNotesOrInkUrl(currentUrl)) return false

        val detailJson = payload.toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:terminal-zoom', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    private fun canTerminalPinchNow(): Boolean {
        if (isDestroyed || isLockedProvider()) return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (isCodePath(currentUrl) || PredictiveBackPolicy.isProtectedNotesOrInkUrl(currentUrl)) {
            return false
        }
        return isTerminalPinchEligibleProvider()
    }

    private fun cancelActiveTerminalPinch() {
        terminalPinchQuantizer.end()
        isTerminalPinchInProgress = false
        consumedMultiTouchGesture = false
    }

    private fun handleWebViewTouch(event: MotionEvent): Boolean {
        if (!canTerminalPinchNow()) {
            if (isTerminalPinchInProgress || consumedMultiTouchGesture || terminalPinchQuantizer.isGestureActive) {
                cancelActiveTerminalPinch()
            }
            return false
        }

        val action = event.actionMasked
        val enteringMultiTouch = !consumedMultiTouchGesture && event.pointerCount >= 2
        if (enteringMultiTouch) {
            consumedMultiTouchGesture = true
            // Cancel any in-progress single-finger touch sequence inside Chromium so xterm
            // does not leave finger 1 stuck pressed while pinching.
            val cancelEvent = MotionEvent.obtain(event)
            try {
                cancelEvent.action = MotionEvent.ACTION_CANCEL
                webView.onTouchEvent(cancelEvent)
            } finally {
                cancelEvent.recycle()
            }
        }

        terminalScaleGestureDetector.onTouchEvent(event)

        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            val wasMultiTouch = consumedMultiTouchGesture || isTerminalPinchInProgress
            cancelActiveTerminalPinch()
            return wasMultiTouch
        }
        return consumedMultiTouchGesture || isTerminalPinchInProgress || terminalScaleGestureDetector.isInProgress
    }

    fun flushPendingSpotlightResyncIfNeeded(): Boolean {
        if (isDestroyed) return false
        if (!isSpotlightEnabledProvider()) {
            pendingSpotlightResyncReason = null
            return false
        }
        if (isLockedProvider() || !shellState.hasLoadedOnce) return false
        val reason = pendingSpotlightResyncReason ?: return false
        val guard = activeOriginGuard ?: return false
        val currentUrl = webView.url ?: return false
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return false

        pendingSpotlightResyncReason = null
        val detailJson = AppSearchResyncEventPayload(reason).toSafeJavaScriptJson()
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('pocketagent:native-spotlight-resync', {
                  detail: $detailJson
                }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
        return true
    }

    fun openExternalUrlInCustomTab(urlString: String) {
        if (!AppLockPolicy.allows(AppLockGatedEvent.EXTERNAL_NAVIGATION, isLocked = isLockedProvider())) {
            return
        }
        val uri = Uri.parse(urlString)
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return

        val customTabsIntent = CustomTabsIntent.Builder()
            .setShowTitle(true)
            .build()
        customTabsIntent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        (appContext as? PocketAgentApplication)?.appLockManager?.markOneShotExternalActivityLaunched()
        try {
            customTabsIntent.launchUrl(appContext, uri)
        } catch (_: ActivityNotFoundException) {
            try {
                val fallback = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                appContext.startActivity(fallback)
            } catch (_: Exception) {
                // No browser installed on device.
            }
        }
    }

    fun openSystemUrl(urlString: String) {
        if (!AppLockPolicy.allows(AppLockGatedEvent.EXTERNAL_NAVIGATION, isLocked = isLockedProvider())) {
            return
        }
        val uri = Uri.parse(urlString)
        val scheme = uri.scheme?.lowercase()
        if (scheme != "mailto" && scheme != "tel") return
        (appContext as? PocketAgentApplication)?.appLockManager?.markOneShotExternalActivityLaunched()
        try {
            val intent = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            appContext.startActivity(intent)
        } catch (_: Exception) {
        }
    }

    fun onPause() {
        if (isDestroyed) return
        flushCookies()
        webView.onPause()
    }

    fun onResume() {
        if (isDestroyed) return
        webView.onResume()
    }

    /**
     * Hides the WebView completely from TalkBack/accessibility services, focus traversal,
     * and visual rendering while locked (preserving live DOM/WebSocket state), and restores
     * it cleanly upon unlock.
     */
    fun setLockedMode(locked: Boolean) {
        if (isDestroyed) return
        if (locked) {
            shellState.isTerminalFocused = false
            pendingNavigateRequest = null
            cancelActiveBlobTransfer(notifyError = false)
            cancelActiveTerminalPinch()
            completePendingFileChooser(null)
            cancelPendingWebPermissionRequest()
            webView.visibility = View.INVISIBLE
            webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            webView.clearFocus()
            webView.isFocusable = false
            webView.isFocusableInTouchMode = false
        } else {
            webView.visibility = View.VISIBLE
            webView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
            webView.isFocusable = true
            webView.isFocusableInTouchMode = true
            flushPendingSpotlightResyncIfNeeded()
            flushPendingCommandPaletteResyncIfNeeded()
            flushPendingOfflineNotesResyncIfNeeded()
            flushPendingNetworkChangeIfNeeded()
            flushPendingNavigateIfNeeded()
        }
    }

    fun destroy() {
        if (isDestroyed) return
        isDestroyed = true
        completePendingFileChooser(null)
        cancelPendingWebPermissionRequest()
        cancelInitialPaintTimers()
        cancelActiveTerminalPinch()
        cancelActiveBlobTransfer(notifyError = false)
        pendingNetworkChange = null
        pendingNavigateRequest = null
        flushCookies()
        removeOriginScopedBridge()
        webView.setOnTouchListener(null)
        webView.removeOnLayoutChangeListener(layoutChangeListener)
        webView.systemGestureExclusionRects = emptyList()
        webView.setDownloadListener(null)
        webView.stopLoading()
        webView.destroy()
    }

    /**
     * Fetches a validated same-origin `blob:` URL in-page over the origin-scoped
     * [BLOB_DOWNLOAD_CHANNEL_NAME] `WebMessageListener`, streaming bounded chunks through
     * [BlobTransferAssembler]. Strictly refused while locked, destroyed, or off-origin.
     */
    fun fetchSameOriginBlob(
        blobUrl: String,
        contentDisposition: String?,
        mimeType: String?,
        onStarted: (filename: String) -> Unit,
        onCompleted: (bytes: ByteArray, filename: String, mimeType: String) -> Unit,
        onFailed: (InPageDownloadFailureReason) -> Unit,
    ) {
        if (isDestroyed || isLockedProvider()) return
        val guard = activeOriginGuard
        val currentUrl = webView.url
        val validation = DownloadRequestValidator.validate(
            urlString = blobUrl,
            originGuard = guard,
            isLocked = isLockedProvider(),
            pageUrl = currentUrl,
        )
        if (validation !is DownloadValidationResult.AllowedSameOriginBlob || guard == null) {
            val reason = when (validation) {
                DownloadValidationResult.OffOriginPageDenied -> InPageDownloadFailureReason.OFF_ORIGIN
                DownloadValidationResult.InvalidUrl -> InPageDownloadFailureReason.INVALID_URL
                else -> InPageDownloadFailureReason.FETCH_FAILED
            }
            onFailed(reason)
            return
        }
        if (!blobMessageListenerRegistered) {
            onFailed(InPageDownloadFailureReason.FETCH_FAILED)
            return
        }

        cancelActiveBlobTransfer(notifyError = false)
        val requestId = UUID.randomUUID().toString()
        val assembler = BlobTransferAssembler(
            expectedRequestId = requestId,
            maxBytes = DownloadRequestValidator.MAX_IN_PAGE_DOWNLOAD_BYTES,
            fallbackContentDisposition = contentDisposition,
            fallbackMimeType = mimeType,
        )
        val timeoutRunnable = Runnable {
            val current = activeBlobTransfer
            if (current != null && current.requestId == requestId) {
                activeBlobTransfer = null
                if (!isDestroyed && !isLockedProvider()) {
                    current.onFailed(InPageDownloadFailureReason.TIMEOUT)
                }
            }
        }
        activeBlobTransfer = ActiveBlobTransfer(
            requestId = requestId,
            assembler = assembler,
            timeoutRunnable = timeoutRunnable,
            onStarted = onStarted,
            onCompleted = onCompleted,
            onFailed = onFailed,
        )
        mainHandler.postDelayed(timeoutRunnable, BLOB_DOWNLOAD_TIMEOUT_MS)

        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val reqIdJson = Json.encodeToString(requestId)
        val blobUrlJson = Json.encodeToString(validation.blobUrl)
        val maxBytes = DownloadRequestValidator.MAX_IN_PAGE_DOWNLOAD_BYTES
        val js = """
            (function() {
              try {
                if (window !== window.top || window.location.origin !== $expectedOrigin) return;
                var ch = window.$BLOB_DOWNLOAD_CHANNEL_NAME;
                if (!ch || typeof ch.postMessage !== 'function') return;
                var reqId = $reqIdJson;
                var blobUrl = $blobUrlJson;
                var maxBytes = $maxBytes;
                var helper = window.__paAndroidDownloadHelper;
                var meta = helper && typeof helper.consumeBlob === 'function'
                  ? helper.consumeBlob(blobUrl)
                  : null;
                function send(obj) {
                  try { ch.postMessage(JSON.stringify(obj)); } catch (_) {}
                }
                function bytesToBase64(bytes) {
                  var parts = [];
                  var step = 32768;
                  for (var i = 0; i < bytes.length; i += step) {
                    var sub = bytes.subarray(i, Math.min(i + step, bytes.length));
                    parts.push(String.fromCharCode.apply(null, sub));
                  }
                  return btoa(parts.join(''));
                }
                function readSliceBytes(slice) {
                  if (typeof slice.arrayBuffer === 'function') {
                    return slice.arrayBuffer().then(function(ab) { return new Uint8Array(ab); });
                  }
                  return new Promise(function(resolve, reject) {
                    var reader = new FileReader();
                    reader.onload = function() {
                      if (reader.result instanceof ArrayBuffer) {
                        resolve(new Uint8Array(reader.result));
                      } else {
                        reject(new Error('Unexpected FileReader result'));
                      }
                    };
                    reader.onerror = function() {
                      reject(reader.error || new Error('FileReader failed'));
                    };
                    reader.readAsArrayBuffer(slice);
                  });
                }
                (async function() {
                  try {
                    if (!meta) {
                      send({ requestId: reqId, type: 'error', reason: 'fetch_failed' });
                      return;
                    }
                    if (meta.oversized) {
                      send({ requestId: reqId, type: 'error', reason: 'too_large' });
                      return;
                    }
                    var blob = meta.blob;
                    if (!blob || typeof blob.size !== 'number') {
                      send({ requestId: reqId, type: 'error', reason: 'fetch_failed' });
                      return;
                    }
                    var totalSize = blob.size;
                    if (totalSize > maxBytes) {
                      send({ requestId: reqId, type: 'error', reason: 'too_large' });
                      return;
                    }
                    send({
                      requestId: reqId,
                      type: 'start',
                      totalBytes: totalSize,
                      mimeType: (typeof blob.type === 'string' && blob.type) ? blob.type : (meta.mimeType || ''),
                      filename: (typeof meta.filename === 'string') ? meta.filename : ''
                    });
                    var chunkSize = 262144;
                    var idx = 0;
                    if (typeof blob.slice === 'function') {
                      for (var off = 0; off < totalSize; off += chunkSize) {
                        var end = Math.min(off + chunkSize, totalSize);
                        var chunkBytes = await readSliceBytes(blob.slice(off, end));
                        if (off + chunkBytes.byteLength > maxBytes) {
                          send({ requestId: reqId, type: 'error', reason: 'too_large' });
                          return;
                        }
                        send({
                          requestId: reqId,
                          type: 'chunk',
                          index: idx,
                          dataBase64: bytesToBase64(chunkBytes)
                        });
                        idx += 1;
                      }
                    } else {
                      var allBytes = await readSliceBytes(blob);
                      if (allBytes.byteLength > maxBytes) {
                        send({ requestId: reqId, type: 'error', reason: 'too_large' });
                        return;
                      }
                      for (var off2 = 0; off2 < allBytes.byteLength; off2 += chunkSize) {
                        var sliceBytes = allBytes.subarray(off2, Math.min(off2 + chunkSize, allBytes.byteLength));
                        send({
                          requestId: reqId,
                          type: 'chunk',
                          index: idx,
                          dataBase64: bytesToBase64(sliceBytes)
                        });
                        idx += 1;
                      }
                    }
                    send({ requestId: reqId, type: 'end' });
                  } catch (_) {
                    send({ requestId: reqId, type: 'error', reason: 'fetch_failed' });
                  } finally {
                    try { if (meta && typeof meta.release === 'function') meta.release(); } catch (_) {}
                  }
                })();
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    /**
     * Reads any `<a download="...">` filename captured by `BridgeScript.js` for a `data:`
     * download click on the allowed main frame, then invokes [callback] with the optional name.
     */
    fun peekDataDownloadFilename(dataUrl: String, callback: (String?) -> Unit) {
        if (isDestroyed || isLockedProvider()) {
            callback(null)
            return
        }
        val guard = activeOriginGuard
        val currentUrl = webView.url
        if (guard == null || currentUrl == null || !guard.isAllowed(currentUrl, isMainFrame = true)) {
            callback(null)
            return
        }
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val prefixJson = Json.encodeToString(dataUrl.take(128))
        val length = dataUrl.length
        val js = """
            (function() {
              try {
                if (window !== window.top || window.location.origin !== $expectedOrigin) return null;
                var helper = window.__paAndroidDownloadHelper;
                if (!helper || typeof helper.consumeDataFilename !== 'function') return null;
                return helper.consumeDataFilename($prefixJson, $length);
              } catch (_) {
                return null;
              }
            })();
        """.trimIndent()
        webView.evaluateJavascript(js) { rawJson ->
            if (isDestroyed || isLockedProvider()) return@evaluateJavascript
            val name = try {
                if (rawJson.isNullOrBlank() || rawJson == "null") null else Json.decodeFromString<String>(rawJson)
            } catch (_: Exception) {
                null
            }
            callback(name?.takeIf { it.isNotBlank() })
        }
    }

    private fun cancelActiveBlobTransfer(notifyError: Boolean) {
        val current = activeBlobTransfer ?: return
        activeBlobTransfer = null
        mainHandler.removeCallbacks(current.timeoutRunnable)
        if (notifyError && !isDestroyed && !isLockedProvider()) {
            current.onFailed(InPageDownloadFailureReason.FETCH_FAILED)
        }
    }

    private fun completePendingFileChooser(uris: Array<Uri>?) {
        val callback = pendingFilePathCallback ?: return
        pendingFilePathCallback = null
        try {
            callback.onReceiveValue(uris)
        } catch (_: Exception) {
        }
    }

    private fun cancelPendingWebPermissionRequest() {
        val request = pendingWebPermissionRequest ?: return
        pendingWebPermissionRequest = null
        pendingWebPermissionAllowedResources = emptySet()
        try {
            request.deny()
        } catch (_: Exception) {
        }
    }

    private fun hasAndroidPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(appContext, permission) == PackageManager.PERMISSION_GRANTED

    private fun toWebKitPermissionResources(resources: Set<WebMediaResource>): Array<String> =
        buildList {
            if (WebMediaResource.AUDIO in resources) add(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
            if (WebMediaResource.VIDEO in resources) add(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
        }.toTypedArray()

    private fun toAndroidRuntimePermissions(resources: Set<WebMediaResource>): Array<String> =
        buildList {
            if (WebMediaResource.AUDIO in resources) add(Manifest.permission.RECORD_AUDIO)
            if (WebMediaResource.VIDEO in resources) add(Manifest.permission.CAMERA)
        }.toTypedArray()

    private fun applyThemeSurface(payload: ThemeSurfacePayload) {
        if (shellState.themeSurface != payload) {
            shellState.themeSurface = payload
        }
        if (!isDestroyed) {
            webView.setBackgroundColor(payload.rgb.argbInt)
        }
    }

    private fun cancelInitialPaintTimers() {
        initialPaintFallbackRunnable?.let { mainHandler.removeCallbacks(it) }
        initialPaintFallbackRunnable = null
        initialPaintCeilingRunnable?.let { mainHandler.removeCallbacks(it) }
        initialPaintCeilingRunnable = null
    }

    private fun scheduleCommittedFallbackReveal() {
        if (isDestroyed || shellState.hasFinishedInitialPaint || initialPaintFallbackRunnable != null) {
            return
        }
        val fallback = Runnable {
            if (!isDestroyed) {
                shellState.hasFinishedInitialPaint = true
            }
            initialPaintFallbackRunnable = null
        }
        initialPaintFallbackRunnable = fallback
        mainHandler.postDelayed(fallback, INITIAL_PAINT_FALLBACK_TIMEOUT_MS)
    }

    private fun revealAfterFirstPaint() {
        if (isDestroyed || shellState.hasFinishedInitialPaint) return
        cancelInitialPaintTimers()
        val seq = ++revealRequestSeq
        val ceiling = Runnable {
            if (!isDestroyed && revealRequestSeq == seq) {
                shellState.hasFinishedInitialPaint = true
                initialPaintCeilingRunnable = null
            }
        }
        initialPaintCeilingRunnable = ceiling
        mainHandler.postDelayed(ceiling, INITIAL_PAINT_REVEAL_CEILING_MS)

        try {
            webView.postVisualStateCallback(
                seq,
                object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        if (!isDestroyed && requestId == revealRequestSeq) {
                            cancelInitialPaintTimers()
                            shellState.hasFinishedInitialPaint = true
                        }
                    }
                },
            )
        } catch (_: Exception) {
            cancelInitialPaintTimers()
            shellState.hasFinishedInitialPaint = true
        }
    }

    private fun scheduleAssetPrefetchIfEligible() {
        val cacheManager = webCacheManager ?: return
        if (isDestroyed) return
        val guard = activeOriginGuard ?: return
        val currentUrl = webView.url ?: return
        if (!guard.isAllowed(currentUrl, isMainFrame = true) || isCodePath(currentUrl)) return

        val currentPath = try {
            URI(currentUrl).rawPath.orEmpty()
        } catch (_: Exception) {
            ""
        }
        val signature = "${guard.allowedOrigin.serialized}|$currentPath"
        if (lastPrefetchedSignature == signature) return
        lastPrefetchedSignature = signature

        val snapshotScript = AssetPrefetcher.makeAssetTagsSnapshotScript(guard.allowedOrigin)
        webView.evaluateJavascript(snapshotScript) { rawJson ->
            if (isDestroyed || rawJson.isNullOrBlank() || rawJson == "null") return@evaluateJavascript
            val html = try {
                Json.decodeFromString<String>(rawJson)
            } catch (_: Exception) {
                return@evaluateJavascript
            }
            if (html.isNotEmpty()) {
                cacheManager.warmAssets(
                    html = html,
                    baseUrl = currentUrl,
                    originGuard = guard,
                )
            }
        }
    }

    private fun isCodePath(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val path = try {
            URI(url).rawPath.orEmpty()
        } catch (_: Exception) {
            ""
        }
        return path == "/code" || path.startsWith("/code/")
    }

    private fun removeOriginScopedBridge() {
        cancelActiveBlobTransfer(notifyError = false)
        try {
            scriptHandler?.remove()
        } catch (_: Exception) {
        }
        scriptHandler = null

        if (webMessageListenerRegistered && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.removeWebMessageListener(webView, BRIDGE_CHANNEL_NAME)
            } catch (_: Exception) {
            }
        }
        if (blobMessageListenerRegistered && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.removeWebMessageListener(webView, BLOB_DOWNLOAD_CHANNEL_NAME)
            } catch (_: Exception) {
            }
        }
        webMessageListenerRegistered = false
        blobMessageListenerRegistered = false
        installedBridgeProfileId = null
        installedBridgeOrigin = null
    }

    private fun installOriginScopedBridge(
        profile: ServerProfile,
        originGuard: OriginGuard?,
        layoutProfile: DeviceLayoutProfile,
        supportsNativeInk: Boolean,
    ) {
        removeOriginScopedBridge()
        if (originGuard == null) return

        val allowedOrigins = originGuard.allowedOriginRules()
        val supportsLiveText = LiveTextScannerCapabilityHelper.shouldAdvertise(appContext)
        val supportsPiP = try {
            appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        } catch (_: Exception) {
            false
        }
        val config = BridgeBootstrapConfig(
            platform = layoutProfile.bridgePlatform,
            appVersion = BuildConfig.VERSION_NAME,
            allowedOrigin = originGuard.allowedOrigin.serialized,
            serverId = profile.id,
            posture = layoutProfile.layoutKind.wireValue,
            capabilities = BridgeCapabilities.forAndroidPhase6B(
                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                supportsNativeInk = supportsNativeInk,
                supportsLiveActivities = true,
                supportsHaptics = true,
                supportsNativeChrome = true,
                supportsDocumentScanner = true,
                supportsSpotlight = true,
                supportsQuickLook = true,
                supportsCommandPalette = true,
                supportsNativeDrop = true,
                supportsOfflineNotes = true,
                supportsVoiceMode = true,
                supportsSpokenCues = true,
                supportsAttentionInbox = true,
                supportsLiveTextScanner = supportsLiveText,
                supportsPiPStatusMonitor = supportsPiP,
                supportsDiffViewer = true,
                supportsTerminalControls = true,
                supportsPdfAnnotator = supportsNativeInk,
            ),
        )

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                webView,
                BRIDGE_CHANNEL_NAME,
                allowedOrigins,
            ) { view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, _ ->
                if (isDestroyed) return@addWebMessageListener
                val guard = activeOriginGuard
                val frameContext = BridgeFrameContext(
                    sourceOrigin = sourceOrigin.toString(),
                    isMainFrame = isMainFrame,
                    frameUrl = if (isMainFrame) view.url else null,
                )
                val decoded = BridgeMessageDecoder.decode(
                    rawMessage = message.data,
                    frameContext = frameContext,
                    originGuard = guard,
                )
                if (decoded is BridgeDecodeResult.Success) {
                    val decodedMessage = decoded.message
                    val action = AppLockPolicy.evaluate(decodedMessage, isLocked = isLockedProvider())
                    if (action == AppLockAction.ALLOW) {
                        when (decodedMessage) {
                            is BridgeMessage.SetAuthenticated -> {
                                shellState.isAuthenticated = decodedMessage.authenticated
                                flushCookies()
                            }

                            is BridgeMessage.SetThemeSurface -> {
                                applyThemeSurface(decodedMessage.payload)
                                if (!shellState.hasFinishedInitialPaint) {
                                    revealAfterFirstPaint()
                                }
                            }

                            is BridgeMessage.SetTerminalFocused -> {
                                shellState.isTerminalFocused = decodedMessage.focused
                            }

                            is BridgeMessage.SetSwipeBackEnabled -> {
                                shellState.swipeBackEnabled = if (decodedMessage.enabled) {
                                    PredictiveBackPolicy.canArmSwipeBack(
                                        isLocked = isLockedProvider(),
                                        currentUrl = view.url,
                                        originGuard = guard,
                                    )
                                } else {
                                    false
                                }
                            }

                            else -> Unit
                        }
                        onBridgeMessage(decodedMessage)
                    } else if (action == AppLockAction.DEFER_UNTIL_UNLOCKED &&
                        (decodedMessage is BridgeMessage.ShowApprovalBanner ||
                            decodedMessage is BridgeMessage.SyncSpotlightItems ||
                            decodedMessage is BridgeMessage.SyncCommandPaletteIndex ||
                            decodedMessage is BridgeMessage.SetKeepAwake)
                    ) {
                        // Forward strictly in memory so NativeChromeStore / AppSearchIndexManager /
                        // CommandPaletteStore / KeepAwakeManager buffers without showing UI,
                        // triggering haptics, setting FLAG_KEEP_SCREEN_ON, or writing to disk while locked.
                        onBridgeMessage(decodedMessage)
                    } else if (decodedMessage is BridgeMessage.OpenNativeInkSheet) {
                        // Resolve the caller's pending Promise cleanly without ever opening the sheet under App Lock.
                        dispatchNativeInkResult(
                            NativeInkResultPayload.cancelled(
                                requestId = decodedMessage.request.requestId,
                                reason = NativeInkCancelReason.DISMISSED,
                            ),
                        )
                    } else if (decodedMessage is BridgeMessage.OpenDocumentScanner) {
                        // Resolve the caller's pending Promise cleanly without launching ML Kit while locked.
                        dispatchNativeScanResult(
                            DocumentScanResultPayload.cancelled(
                                requestId = decodedMessage.request.requestId,
                                reason = DocumentScanCancelReason.LOCKED,
                            ),
                        )
                    } else if (decodedMessage is BridgeMessage.OpenLiveTextScanner) {
                        // Resolve the caller's pending Promise cleanly without opening camera OCR while locked.
                        dispatchNativeLiveTextResult(
                            LiveTextScanResultPayload.cancelled(
                                requestId = decodedMessage.request.requestId,
                                reason = LiveTextScanCancelReason.LOCKED,
                            ),
                        )
                    } else if (decodedMessage is BridgeMessage.OpenQuickLook) {
                        // Resolve the caller's pending Promise cleanly without downloading or opening while locked.
                        dispatchNativeQuickLookResult(
                            QuickLookResultPayload.cancelled(
                                requestId = decodedMessage.request.requestId,
                                reason = QuickLookCancelReason.LOCKED,
                            ),
                        )
                    } else if (decodedMessage is BridgeMessage.OpenPdfAnnotator) {
                        // Resolve the caller's pending Promise cleanly without opening PDF annotator while locked.
                        dispatchNativePdfAnnotatorResult(
                            PdfAnnotatorResultPayload.cancelled(
                                requestId = decodedMessage.request.requestId,
                                reason = PdfAnnotatorCancelReason.LOCKED,
                            ),
                        )
                    }
                }
            }
            webMessageListenerRegistered = true

            WebViewCompat.addWebMessageListener(
                webView,
                BLOB_DOWNLOAD_CHANNEL_NAME,
                allowedOrigins,
            ) { view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, _ ->
                if (isDestroyed || isLockedProvider() || !isMainFrame) return@addWebMessageListener
                val guard = activeOriginGuard ?: return@addWebMessageListener
                if (!guard.isAllowed(sourceOrigin.toString(), isMainFrame = true)) return@addWebMessageListener
                val liveUrl = view.url ?: return@addWebMessageListener
                if (!guard.isAllowed(liveUrl, isMainFrame = true)) return@addWebMessageListener
                val transfer = activeBlobTransfer ?: return@addWebMessageListener

                when (val step = transfer.assembler.acceptMessage(message.data)) {
                    BlobTransferStep.Ignored -> Unit
                    BlobTransferStep.Continue -> Unit
                    is BlobTransferStep.Started -> {
                        transfer.onStarted(step.filename)
                    }

                    is BlobTransferStep.Completed -> {
                        if (activeBlobTransfer === transfer) {
                            activeBlobTransfer = null
                            mainHandler.removeCallbacks(transfer.timeoutRunnable)
                            transfer.onCompleted(step.bytes, step.filename, step.mimeType)
                        }
                    }

                    is BlobTransferStep.Failed -> {
                        if (activeBlobTransfer === transfer) {
                            activeBlobTransfer = null
                            mainHandler.removeCallbacks(transfer.timeoutRunnable)
                            transfer.onFailed(step.reason)
                        }
                    }
                }
            }
            blobMessageListenerRegistered = true
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            val wrappedScript = "var __PA_BRIDGE_CONFIG__ = ${config.toJson()};\n$bridgeTemplate"
            scriptHandler = WebViewCompat.addDocumentStartJavaScript(
                webView,
                wrappedScript,
                allowedOrigins,
            )
        }
    }

    private fun syncLiveLayout(
        layoutProfile: DeviceLayoutProfile,
        supportsNativeInk: Boolean,
        guard: OriginGuard,
    ) {
        if (isDestroyed) return
        val currentUrl = webView.url ?: return
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val detailJson = Json.encodeToString(
            buildJsonObject {
                put("platform", layoutProfile.bridgePlatform.wireValue)
                put("multiWindow", layoutProfile.supportsMultiWindow)
                put("pencilKit", supportsNativeInk)
                put("pdfAnnotator", supportsNativeInk)
                put("posture", layoutProfile.layoutKind.wireValue)
            },
        )
        val js = """
            (function() {
              try {
                if (window !== window.top || window.location.origin !== $expectedOrigin) return;
                window.dispatchEvent(new CustomEvent('__pa_android_layout_sync', { detail: $detailJson }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    private inner class PocketWebViewClient : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            if (isDestroyed) return null
            val cacheManager = webCacheManager ?: return null
            return cacheManager.interceptStaticAssetRequest(
                url = request.url?.toString(),
                method = request.method,
                isMainFrame = request.isForMainFrame,
                requestHeaders = request.requestHeaders,
                originGuard = activeOriginGuard,
            )
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url ?: return true
            val urlString = uri.toString()
            val scheme = uri.scheme?.lowercase().orEmpty()

            if (scheme == "pocketagent") {
                val parsed = PocketAgentDeepLink.parse(urlString)
                if (parsed != null) {
                    onDeepLink(parsed)
                }
                return true
            }

            if (scheme == "mailto" || scheme == "tel") {
                if (request.isForMainFrame) {
                    openSystemUrl(urlString)
                }
                return true
            }

            if (scheme != "http" && scheme != "https") {
                // Block javascript:, file:, content:, intent:, etc.
                return true
            }

            val guard = activeOriginGuard
            if (guard != null && guard.isSameOriginNavigation(urlString)) {
                return false
            }

            // Cross-origin navigation or redirect: never keep it in the origin-locked WebView.
            if (request.isForMainFrame) {
                openExternalUrlInCustomTab(urlString)
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            super.onPageStarted(view, url, favicon)
            cancelActiveTerminalPinch()
            cancelActiveBlobTransfer(notifyError = false)
            shellState.isLoading = true
            shellState.currentUrl = url
            shellState.canGoBack = view.canGoBack()
            shellState.swipeBackEnabled = false
            shellState.isTerminalFocused = false
            val guard = activeOriginGuard
            if (url == null || guard == null || !guard.isAllowed(url, isMainFrame = true) || isCodePath(url)) {
                applyThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)
            }
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            super.doUpdateVisitedHistory(view, url, isReload)
            shellState.currentUrl = url
            shellState.canGoBack = view.canGoBack()
            val profile = activeProfile
            val guard = activeOriginGuard
            if (url == null || guard == null || !guard.isAllowed(url, isMainFrame = true) || isCodePath(url)) {
                cancelActiveTerminalPinch()
                shellState.swipeBackEnabled = false
                applyThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)
            } else if (PredictiveBackPolicy.isProtectedNotesOrInkUrl(url)) {
                cancelActiveTerminalPinch()
                shellState.swipeBackEnabled = false
            }
            if (profile != null && url != null && guard != null && guard.isSameOriginNavigation(url)) {
                onVisitedUrl(profile.id, url)
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String?) {
            super.onPageCommitVisible(view, url)
            val guard = activeOriginGuard
            if (url != null && guard != null && guard.isSameOriginNavigation(url)) {
                if (isCodePath(url)) {
                    applyThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)
                    syncNativeDockVisibilityAttribute(false)
                } else {
                    syncNativeDockVisibilityAttribute(nativeDockInsetVisible)
                }
                syncLiveLayout(activeLayoutProfile, activeSupportsNativeInk, guard)
            } else {
                applyThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)
            }
            scheduleCommittedFallbackReveal()
        }

        override fun onPageFinished(view: WebView, url: String?) {
            super.onPageFinished(view, url)
            shellState.isLoading = false
            shellState.estimatedProgress = 1f
            shellState.currentUrl = url
            shellState.canGoBack = view.canGoBack()

            // Persist HttpOnly session cookies immediately after every page navigation.
            flushCookies()

            val profile = activeProfile
            val guard = activeOriginGuard
            if (profile != null && shellState.loadError == null && url != null && guard != null && guard.isSameOriginNavigation(url)) {
                shellState.hasLoadedOnce = true
                syncLiveLayout(activeLayoutProfile, activeSupportsNativeInk, guard)
                syncNativeDockVisibilityAttribute(nativeDockInsetVisible)
                onVisitedUrl(profile.id, url)
                onDidFinishLoad(profile.id, System.currentTimeMillis())
                scheduleAssetPrefetchIfEligible()
                flushPendingSpotlightResyncIfNeeded()
                flushPendingCommandPaletteResyncIfNeeded()
                flushPendingOfflineNotesResyncIfNeeded()
                flushPendingNetworkChangeIfNeeded()
                flushPendingNavigateIfNeeded()
            }
            revealAfterFirstPaint()
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
        ) {
            super.onReceivedError(view, request, error)
            if (!request.isForMainFrame) return
            val failingUrl = request.url?.toString()
            cancelInitialPaintTimers()
            shellState.isLoading = false
            shellState.hasFinishedInitialPaint = true
            shellState.loadError = mapWebViewError(error.errorCode, error.description?.toString(), failingUrl)
        }

        override fun onReceivedHttpError(
            view: WebView,
            request: WebResourceRequest,
            errorResponse: WebResourceResponse,
        ) {
            super.onReceivedHttpError(view, request, errorResponse)
            if (!request.isForMainFrame) return
            val status = errorResponse.statusCode
            if (status >= 500) {
                cancelInitialPaintTimers()
                shellState.isLoading = false
                shellState.hasFinishedInitialPaint = true
                shellState.loadError = HealthProbeFailure(
                    kind = HealthProbeErrorKind.HttpStatus(status),
                    title = "Server returned HTTP $status",
                    message = "The PocketAgent server responded with HTTP $status.",
                    guidance = "Check the server or reverse proxy logs and retry.",
                )
            }
        }

        override fun onReceivedClientCertRequest(
            view: WebView,
            request: ClientCertRequest,
        ) {
            val guard = activeOriginGuard
            val locked = isLockedProvider()
            val challenge = MTLSChallengeRequest(
                host = request.host.orEmpty(),
                port = request.port,
                scheme = "https",
                keyTypes = request.keyTypes?.toList().orEmpty(),
                isLocked = locked,
            )
            val lookup = MTLSClientRegistry.lookup
            val decision = MTLSChallengeHandler.evaluateWithStore(
                challenge = challenge,
                originGuard = guard,
                store = lookup,
            )
            when (decision) {
                is MTLSChallengeDecision.UseClientIdentity -> {
                    val credential = lookup.credentialForOrigin(decision.origin)
                    if (credential != null && !isLockedProvider()) {
                        request.proceed(credential.privateKey, credential.certificateChain)
                    } else {
                        request.ignore()
                    }
                }

                MTLSChallengeDecision.CancelAfterPriorFailure -> request.cancel()

                MTLSChallengeDecision.RejectWhileLocked,
                MTLSChallengeDecision.RejectWrongOrigin,
                MTLSChallengeDecision.NoIdentityConfigured,
                -> request.ignore()
            }
        }

        override fun onReceivedSslError(
            view: WebView,
            handler: SslErrorHandler,
            error: SslError,
        ) {
            // Never call handler.proceed(): preserve strict TLS verification and guide users to
            // install private/self-signed CAs under Android User Certificates (trusted via network_security_config.xml).
            handler.cancel()
            cancelInitialPaintTimers()
            shellState.isLoading = false
            shellState.hasFinishedInitialPaint = true
            shellState.loadError = HealthProbeFailure(
                kind = HealthProbeErrorKind.TlsError,
                title = "TLS certificate could not be verified",
                message = "Chromium rejected the server's TLS certificate (code ${error.primaryError}).",
                guidance = "Verify the hostname matches the certificate. For a self-signed or private CA, install the CA certificate in Android Settings → Security → Encryption & credentials → Install a certificate → CA certificate.",
            )
        }
    }

    private inner class PocketWebChromeClient : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            super.onProgressChanged(view, newProgress)
            shellState.estimatedProgress = (newProgress / 100f).coerceIn(0f, 1f)
            if (newProgress >= 100) {
                shellState.isLoading = false
            }
        }

        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean {
            val guard = activeOriginGuard
            val launcher = onLaunchFileChooser
            if (isDestroyed ||
                isLockedProvider() ||
                launcher == null ||
                guard == null ||
                !guard.isAllowed(webView.url, isMainFrame = true)
            ) {
                try {
                    filePathCallback.onReceiveValue(null)
                } catch (_: Throwable) {
                }
                return true
            }

            // Guarantee single-completion if an older chooser callback was somehow left dangling.
            completePendingFileChooser(null)
            pendingFilePathCallback = filePathCallback

            val mimeSpec = WebFileChooserMimePolicy.resolve(
                rawAcceptTypes = fileChooserParams.acceptTypes?.toList().orEmpty(),
                extensionResolver = { ext ->
                    MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                },
            )
            val allowMultiple = fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mimeSpec.primaryType
                if (mimeSpec.extraMimeTypes.isNotEmpty()) {
                    putExtra(Intent.EXTRA_MIME_TYPES, mimeSpec.extraMimeTypes.toTypedArray())
                }
                if (allowMultiple) {
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
            }

            val launched = try {
                launcher(intent) { uris ->
                    if (isDestroyed || isLockedProvider()) {
                        completePendingFileChooser(null)
                    } else {
                        completePendingFileChooser(uris)
                    }
                }
            } catch (_: Throwable) {
                false
            }
            if (!launched) {
                completePendingFileChooser(null)
            }
            return true
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val guard = activeOriginGuard
            val originStr = request.origin?.toString()
            val requestedMedia = buildSet {
                for (res in request.resources) {
                    when (res) {
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> add(WebMediaResource.AUDIO)
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> add(WebMediaResource.VIDEO)
                    }
                }
            }
            val originAllowed = !isDestroyed &&
                guard != null &&
                guard.isAllowedOriginString(originStr, isMainFrame = true, frameUrl = webView.url)

            when (
                val decision = WebMediaPermissionPolicy.evaluateInitial(
                    requestedResources = requestedMedia,
                    isLocked = isLockedProvider(),
                    isOriginAllowed = originAllowed,
                    hasRecordAudioPermission = hasAndroidPermission(Manifest.permission.RECORD_AUDIO),
                    hasCameraPermission = hasAndroidPermission(Manifest.permission.CAMERA),
                )
            ) {
                WebMediaPermissionDecision.Deny -> {
                    try {
                        request.deny()
                    } catch (_: Exception) {
                    }
                }

                is WebMediaPermissionDecision.GrantNow -> {
                    try {
                        request.grant(toWebKitPermissionResources(decision.resources))
                    } catch (_: Exception) {
                    }
                }

                is WebMediaPermissionDecision.RequestRuntimePermissions -> {
                    val permRequester = onRequestMediaPermissions
                    if (permRequester == null) {
                        val alreadyGranted = WebMediaPermissionPolicy.resolveAfterRuntimePrompt(
                            requestedResources = decision.requestedAllowedResources,
                            isLocked = isLockedProvider(),
                            isOriginAllowed = originAllowed,
                            hasRecordAudioPermission = hasAndroidPermission(Manifest.permission.RECORD_AUDIO),
                            hasCameraPermission = hasAndroidPermission(Manifest.permission.CAMERA),
                        )
                        try {
                            if (alreadyGranted.isNotEmpty()) {
                                request.grant(toWebKitPermissionResources(alreadyGranted))
                            } else {
                                request.deny()
                            }
                        } catch (_: Exception) {
                        }
                        return
                    }

                    cancelPendingWebPermissionRequest()
                    pendingWebPermissionRequest = request
                    pendingWebPermissionAllowedResources = decision.requestedAllowedResources
                    val androidPerms = toAndroidRuntimePermissions(decision.missingResources)

                    val launched = try {
                        permRequester(androidPerms) { grantMap ->
                            if (pendingWebPermissionRequest !== request) return@permRequester
                            pendingWebPermissionRequest = null
                            val requestedSet = pendingWebPermissionAllowedResources
                            pendingWebPermissionAllowedResources = emptySet()

                            val liveGuard = activeOriginGuard
                            val stillAllowedOrigin = !isDestroyed &&
                                liveGuard != null &&
                                liveGuard.isAllowedOriginString(
                                    request.origin?.toString(),
                                    isMainFrame = true,
                                    frameUrl = webView.url,
                                )
                            val hasAudio = hasAndroidPermission(Manifest.permission.RECORD_AUDIO) ||
                                grantMap[Manifest.permission.RECORD_AUDIO] == true
                            val hasCamera = hasAndroidPermission(Manifest.permission.CAMERA) ||
                                grantMap[Manifest.permission.CAMERA] == true

                            val grantedResources = WebMediaPermissionPolicy.resolveAfterRuntimePrompt(
                                requestedResources = requestedSet,
                                isLocked = isLockedProvider(),
                                isOriginAllowed = stillAllowedOrigin,
                                hasRecordAudioPermission = hasAudio,
                                hasCameraPermission = hasCamera,
                            )
                            try {
                                if (grantedResources.isNotEmpty()) {
                                    request.grant(toWebKitPermissionResources(grantedResources))
                                } else {
                                    request.deny()
                                }
                            } catch (_: Exception) {
                            }
                        }
                    } catch (_: Throwable) {
                        false
                    }
                    if (!launched && pendingWebPermissionRequest === request) {
                        cancelPendingWebPermissionRequest()
                    }
                }
            }
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            if (pendingWebPermissionRequest === request) {
                pendingWebPermissionRequest = null
                pendingWebPermissionAllowedResources = emptySet()
            }
        }

        override fun onCreateWindow(
            view: WebView,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?,
        ): Boolean {
            if (!isUserGesture || isDestroyed || isLockedProvider()) return false

            val transport = resultMsg?.obj as? WebView.WebViewTransport
            if (transport == null) {
                val hitUrl = view.hitTestResult.extra
                if (!hitUrl.isNullOrBlank()) {
                    onNewWindowUrl(hitUrl)
                }
                return false
            }

            // Capture window.open(url) / target="_blank" URLs reliably even from <button> click
            // handlers (Notes Breakout, Ink Breakout, Artifacts) where hitTestResult.extra is null.
            val tempWebView = WebView(view.context).apply {
                settings.javaScriptEnabled = false
                settings.allowFileAccess = false
                settings.allowContentAccess = false
            }
            var cleanedUp = false
            val cleanup = Runnable {
                if (!cleanedUp) {
                    cleanedUp = true
                    try {
                        tempWebView.stopLoading()
                        tempWebView.destroy()
                    } catch (_: Exception) {
                    }
                }
            }
            tempWebView.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    tempView: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    if (!cleanedUp) {
                        mainHandler.removeCallbacks(cleanup)
                        val targetUrl = request.url?.toString()
                        cleanup.run()
                        if (!targetUrl.isNullOrBlank()) {
                            onNewWindowUrl(targetUrl)
                        }
                    }
                    return true
                }
            }
            mainHandler.postDelayed(cleanup, TEMP_WINDOW_CLEANUP_TIMEOUT_MS)
            transport.webView = tempWebView
            resultMsg.sendToTarget()
            return true
        }
    }

    private fun mapWebViewError(errorCode: Int, description: String?, failingUrl: String?): HealthProbeFailure {
        val desc = description?.takeIf { it.isNotBlank() } ?: "Unable to load page."
        val isLoopback = failingUrl?.let { Origin.fromUrlString(it)?.host }
            ?.let { LocalNetworkClassifier.isLoopback(it) } == true
        val hasLocalNetPerm = LocalNetworkPermission.isGranted(webView.context)
        if (LocalNetworkPermission.isRequiredOnThisDevice() &&
            HealthProbeFailure.isLocalNetworkPermissionWebError(
                description = desc,
                errorCode = errorCode,
                hasLocalNetworkPermission = hasLocalNetPerm,
            )
        ) {
            return HealthProbeFailure.localNetworkPermissionRequired(
                detail = "Android blocked access to this local network server ($desc).",
            )
        }

        return when (errorCode) {
            WebViewClient.ERROR_TIMEOUT -> HealthProbeFailure(
                kind = HealthProbeErrorKind.Timeout,
                title = "Connection timed out",
                message = desc,
                guidance = if (isLoopback) {
                    "On Android, localhost points to the device itself. Use your server's LAN/Tailscale IP (or 10.0.2.2 on an emulator)."
                } else {
                    "Confirm PocketAgent is running and reachable from this network."
                },
            )

            WebViewClient.ERROR_FAILED_SSL_HANDSHAKE -> HealthProbeFailure(
                kind = HealthProbeErrorKind.TlsError,
                title = "TLS handshake failed",
                message = desc,
                guidance = "Install private or self-signed CA certificates under Android Settings → Security → Encryption & credentials → CA certificate.",
            )

            WebViewClient.ERROR_HOST_LOOKUP,
            WebViewClient.ERROR_CONNECT,
            -> HealthProbeFailure(
                kind = HealthProbeErrorKind.Unreachable,
                title = "Server unreachable",
                message = desc,
                guidance = if (isLoopback) {
                    "On Android, localhost points to the device itself. Use your server's LAN/Tailscale IP (or 10.0.2.2 on an emulator)."
                } else {
                    "Check the server URL, port, Wi-Fi/Tailscale connectivity, and firewall."
                },
            )

            else -> HealthProbeFailure(
                kind = HealthProbeErrorKind.Offline,
                title = "Could not load server",
                message = desc,
                guidance = "Check your network connection and retry, or switch to another saved server.",
            )
        }
    }

    private data class PendingNavigateRequest(
        val expectedProfileId: String?,
        val route: String?,
        val action: String?,
        val notificationTag: String?,
    )

    private class ActiveBlobTransfer(
        val requestId: String,
        val assembler: BlobTransferAssembler,
        val timeoutRunnable: Runnable,
        val onStarted: (filename: String) -> Unit,
        val onCompleted: (bytes: ByteArray, filename: String, mimeType: String) -> Unit,
        val onFailed: (InPageDownloadFailureReason) -> Unit,
    )

    companion object {
        const val BRIDGE_CHANNEL_NAME = "__pocketAgentAndroidChannel"
        const val BLOB_DOWNLOAD_CHANNEL_NAME = "__pocketAgentAndroidBlobChannel"
        private const val BRIDGE_ASSET_NAME = "BridgeScript.js"
        private const val BLOB_DOWNLOAD_TIMEOUT_MS = 30_000L
        private const val TEMP_WINDOW_CLEANUP_TIMEOUT_MS = 5_000L
        private const val INITIAL_PAINT_FALLBACK_TIMEOUT_MS = 6_000L
        private const val INITIAL_PAINT_REVEAL_CEILING_MS = 220L

        @Volatile
        private var webContentsDebuggingEnabled: Boolean = false

        /**
         * Expires cookies strictly for [origin] in Chromium's [CookieManager] without calling
         * `removeAllCookies`, preserving authenticated sessions on all other saved servers.
         */
        fun expireCookiesForOrigin(origin: Origin, profileUrlString: String? = null) {
            try {
                val cm = CookieManager.getInstance()
                val rawOrigin = cm.getCookie(origin.serialized)
                val rawProfile = profileUrlString
                    ?.takeIf { it.isNotBlank() && it != origin.serialized }
                    ?.let { cm.getCookie(it) }
                val combinedRaw = listOfNotNull(rawOrigin, rawProfile)
                    .filter { it.isNotBlank() }
                    .joinToString("; ")
                val plan = OriginCookieExpiryPlanner.buildExpiryPlan(
                    origin = origin,
                    rawCookieHeader = combinedRaw.ifBlank { null },
                    profileUrlString = profileUrlString,
                )
                for (header in plan.setCookieHeaders) {
                    cm.setCookie(plan.targetUrl, header)
                }
                cm.flush()
            } catch (_: Exception) {
            }
        }
    }
}

/**
 * WebView subclass that yields eligible external drag-and-drop sessions to the wrapping Compose
 * `Modifier.dragAndDropTarget` (and refuses all drops while App Lock is active) so Chromium's
 * internal HTML5 drop target never swallows cross-app split-screen drops from Chrome, Files,
 * Photos, or Gmail.
 */
private class PocketDropAwareWebView(
    context: Context,
    private val shouldYieldDragToCompose: (DragEvent) -> Boolean,
) : WebView(context) {
    override fun onDragEvent(event: DragEvent?): Boolean {
        if (event != null && event.action == DragEvent.ACTION_DRAG_STARTED && shouldYieldDragToCompose(event)) {
            return false
        }
        return super.onDragEvent(event)
    }
}

@Composable
fun PocketWebViewHost(
    controller: PocketWebViewController,
    profile: ServerProfile,
    layoutProfile: DeviceLayoutProfile,
    reloadToken: Int,
    modifier: Modifier = Modifier,
    supportsNativeInk: Boolean = false,
) {
    LaunchedEffect(
        profile.id,
        profile.urlString,
        layoutProfile.bridgePlatform,
        layoutProfile.supportsMultiWindow,
        layoutProfile.layoutKind,
        supportsNativeInk,
    ) {
        controller.bindServer(
            profile = profile,
            layoutProfile = layoutProfile,
            supportsNativeInk = supportsNativeInk,
            forceReload = false,
        )
    }

    LaunchedEffect(reloadToken) {
        if (reloadToken > 0) {
            controller.reload()
        }
    }

    DisposableEffect(controller) {
        onDispose {
            controller.flushCookies()
        }
    }

    AndroidView(
        factory = {
            (controller.webView.parent as? ViewGroup)?.removeView(controller.webView)
            controller.webView
        },
        modifier = modifier,
    )
}
