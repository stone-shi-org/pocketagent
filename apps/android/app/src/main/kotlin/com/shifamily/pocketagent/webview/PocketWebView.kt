package com.shifamily.pocketagent.webview

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Message
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.AppLockAction
import com.shifamily.pocketagent.core.AppLockGatedEvent
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.BridgeBootstrapConfig
import com.shifamily.pocketagent.core.BridgeCapabilities
import com.shifamily.pocketagent.core.BridgeDecodeResult
import com.shifamily.pocketagent.core.BridgeFrameContext
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.BridgeMessageDecoder
import com.shifamily.pocketagent.core.BridgePlatform
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ThemeSurfacePayload
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Stable
class WebShellState {
    var isLoading: Boolean by mutableStateOf(false)
    var estimatedProgress: Float by mutableFloatStateOf(0f)
    var currentUrl: String? by mutableStateOf(null)
    var loadError: HealthProbeFailure? by mutableStateOf(null)
    var hasLoadedOnce: Boolean by mutableStateOf(false)
    var themeSurface: ThemeSurfacePayload by mutableStateOf(ThemeSurfacePayload.DEFAULT_LIGHT)
    var isAuthenticated: Boolean by mutableStateOf(false)
    var canGoBack: Boolean by mutableStateOf(false)
}

/**
 * Controller managing a single persistent Chromium [WebView] instance locked to the
 * active [ServerProfile]'s exact origin.
 *
 * - Persists `HttpOnly` session cookies in Chromium's [CookieManager] (explicitly flushed).
 * - Injects `assets/BridgeScript.js` via `WebViewCompat.addDocumentStartJavaScript` strictly
 *   on `originGuard.allowedOriginRules()`.
 * - Receives JS -> Kotlin bridge messages via `WebViewCompat.addWebMessageListener` strictly
 *   on `originGuard.allowedOriginRules()`, double-checking `isMainFrame` + [OriginGuard] +
 *   [BridgeMessageDecoder] + [AppLockPolicy].
 * - Enforces same-origin navigation/redirect rules and hands external HTTP(S) links to
 *   Chrome Custom Tabs.
 */
class PocketWebViewController(
    context: Context,
    val shellState: WebShellState,
    private val isLockedProvider: () -> Boolean,
    private val onDidFinishLoad: (profileId: String, epochMs: Long) -> Unit,
    private val onBridgeMessage: (BridgeMessage) -> Unit,
    private val onDeepLink: (PocketAgentDeepLink) -> Unit,
) {
    private val appContext = context.applicationContext
    private val bridgeTemplate: String by lazy {
        appContext.assets.open(BRIDGE_ASSET_NAME).bufferedReader(Charsets.UTF_8).use { it.readText() }
    }

    private var activeProfile: ServerProfile? = null
    private var activeOriginGuard: OriginGuard? = null
    private var activePlatform: BridgePlatform = BridgePlatform.ANDROID
    private var scriptHandler: ScriptHandler? = null
    private var webMessageListenerRegistered: Boolean = false
    private var lastLoadedProfileId: String? = null
    private var lastLoadedUrl: String? = null

    val webView: WebView = createConfiguredWebView(context)

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(context: Context): WebView {
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        return WebView(context).apply {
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

            webViewClient = PocketWebViewClient()
            webChromeClient = PocketWebChromeClient()
        }
    }

    fun bindServer(profile: ServerProfile, platform: BridgePlatform, forceReload: Boolean = false) {
        val guard = OriginGuard.fromUrlString(profile.urlString)
        val profileChanged = lastLoadedProfileId != profile.id || lastLoadedUrl != profile.urlString
        val platformChanged = activePlatform != platform

        activeProfile = profile
        activeOriginGuard = guard
        activePlatform = platform

        if (profileChanged || platformChanged) {
            installOriginScopedBridge(profile = profile, originGuard = guard, platform = platform)
        }

        if (!profileChanged && platformChanged && guard != null) {
            // Live foldable open/close or tablet rotation: update the tablet CSS class in-place
            // without reloading the active page or dropping terminal/chat WebSockets.
            syncLiveTabletClass(platform == BridgePlatform.ANDROID_TABLET, guard)
        }

        if (profileChanged || forceReload) {
            shellState.loadError = null
            shellState.isLoading = true
            shellState.estimatedProgress = 0.08f
            if (profileChanged) {
                shellState.hasLoadedOnce = false
                shellState.currentUrl = profile.urlString
                shellState.themeSurface = ThemeSurfacePayload.DEFAULT_LIGHT
            }
            lastLoadedProfileId = profile.id
            lastLoadedUrl = profile.urlString
            webView.loadUrl(profile.urlString)
        }
    }

    fun reload() {
        val profile = activeProfile ?: return
        shellState.loadError = null
        shellState.isLoading = true
        shellState.estimatedProgress = 0.08f
        val current = webView.url
        val guard = activeOriginGuard
        if (current != null && guard != null && guard.isSameOriginNavigation(current)) {
            webView.reload()
        } else {
            webView.loadUrl(profile.urlString)
        }
    }

    fun clearWebCachePreservingCookies() {
        webView.clearCache(true)
    }

    fun clearSessionCookiesAndState() {
        CookieManager.getInstance().removeAllCookies(null)
        CookieManager.getInstance().flush()
        webView.clearCache(true)
        webView.clearHistory()
    }

    fun flushCookies() {
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
            // Ignore flush errors during process teardown.
        }
    }

    fun goBackIfPossible(): Boolean {
        if (webView.canGoBack()) {
            webView.goBack()
            return true
        }
        return false
    }

    fun dispatchNavigateEvent(route: String?, action: String? = null) {
        val guard = activeOriginGuard ?: return
        val currentUrl = webView.url ?: return
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return
        if (isLockedProvider()) return

        val detailJson = Json.encodeToString(
            buildJsonObject {
                if (route != null) put("route", route)
                if (action != null) put("action", action)
            },
        )
        val js = """
            (function() {
              try {
                if (window !== window.top) return;
                if (window.location.origin !== ${Json.encodeToString(guard.allowedOrigin.serialized)}) return;
                window.dispatchEvent(new CustomEvent('pocketagent:navigate', { detail: $detailJson }));
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    fun onPause() {
        flushCookies()
        webView.onPause()
    }

    fun onResume() {
        webView.onResume()
    }

    fun destroy() {
        flushCookies()
        removeOriginScopedBridge()
        webView.stopLoading()
        webView.destroy()
    }

    private fun removeOriginScopedBridge() {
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
        webMessageListenerRegistered = false
    }

    private fun installOriginScopedBridge(
        profile: ServerProfile,
        originGuard: OriginGuard?,
        platform: BridgePlatform,
    ) {
        removeOriginScopedBridge()
        if (originGuard == null) return

        val allowedOrigins = originGuard.allowedOriginRules()
        val config = BridgeBootstrapConfig(
            platform = platform,
            appVersion = BuildConfig.VERSION_NAME,
            allowedOrigin = originGuard.allowedOrigin.serialized,
            serverId = profile.id,
            capabilities = BridgeCapabilities(),
        )

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                webView,
                BRIDGE_CHANNEL_NAME,
                allowedOrigins,
            ) { view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, _ ->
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
                                shellState.themeSurface = decodedMessage.payload
                            }

                            else -> Unit
                        }
                        onBridgeMessage(decodedMessage)
                    }
                }
            }
            webMessageListenerRegistered = true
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

    private fun syncLiveTabletClass(isTablet: Boolean, guard: OriginGuard) {
        val currentUrl = webView.url ?: return
        if (!guard.isAllowed(currentUrl, isMainFrame = true)) return
        val expectedOrigin = Json.encodeToString(guard.allowedOrigin.serialized)
        val js = """
            (function() {
              try {
                if (window !== window.top || window.location.origin !== $expectedOrigin) return;
                var root = document.documentElement;
                if (!root || !root.classList) return;
                root.classList.add('android-native');
                root.classList.toggle('android-native-tablet', ${if (isTablet) "true" else "false"});
              } catch (_) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    private fun openExternalUrlInCustomTab(urlString: String) {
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

    private inner class PocketWebViewClient : WebViewClient() {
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
            shellState.isLoading = true
            shellState.currentUrl = url
            shellState.canGoBack = view.canGoBack()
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
                onDidFinishLoad(profile.id, System.currentTimeMillis())
            }
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
        ) {
            super.onReceivedError(view, request, error)
            if (!request.isForMainFrame) return
            val failingUrl = request.url?.toString()
            shellState.isLoading = false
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
                shellState.isLoading = false
                shellState.loadError = HealthProbeFailure(
                    kind = HealthProbeErrorKind.HttpStatus(status),
                    title = "Server returned HTTP $status",
                    message = "The PocketAgent server responded with HTTP $status.",
                    guidance = "Check the server or reverse proxy logs and retry.",
                )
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
            shellState.isLoading = false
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

        override fun onPermissionRequest(request: PermissionRequest) {
            val guard = activeOriginGuard
            val originStr = request.origin?.toString()
            val allowedResources = request.resources.filter {
                it == PermissionRequest.RESOURCE_AUDIO_CAPTURE ||
                    it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
            }
            if (guard != null &&
                !isLockedProvider() &&
                allowedResources.isNotEmpty() &&
                guard.isAllowedOriginString(originStr, isMainFrame = true, frameUrl = webView.url)
            ) {
                request.grant(allowedResources.toTypedArray())
            } else {
                request.deny()
            }
        }

        override fun onCreateWindow(
            view: WebView,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?,
        ): Boolean {
            if (!isUserGesture) return false
            val targetUrl = view.hitTestResult.extra ?: return false
            val guard = activeOriginGuard
            if (guard != null && guard.isSameOriginNavigation(targetUrl)) {
                view.loadUrl(targetUrl)
            } else {
                openExternalUrlInCustomTab(targetUrl)
            }
            return false
        }
    }

    private fun mapWebViewError(errorCode: Int, description: String?, failingUrl: String?): HealthProbeFailure {
        val desc = description?.takeIf { it.isNotBlank() } ?: "Unable to load page."
        val isLoopback = failingUrl?.let { com.shifamily.pocketagent.core.Origin.fromUrlString(it)?.host }
            ?.let { com.shifamily.pocketagent.core.LocalNetworkClassifier.isLoopback(it) } == true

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

    companion object {
        const val BRIDGE_CHANNEL_NAME = "__pocketAgentAndroidChannel"
        private const val BRIDGE_ASSET_NAME = "BridgeScript.js"
    }
}

@Composable
fun PocketWebViewHost(
    controller: PocketWebViewController,
    profile: ServerProfile,
    platform: BridgePlatform,
    reloadToken: Int,
    modifier: Modifier = Modifier,
) {
    LaunchedEffect(profile.id, profile.urlString, platform) {
        controller.bindServer(profile = profile, platform = platform, forceReload = false)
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
