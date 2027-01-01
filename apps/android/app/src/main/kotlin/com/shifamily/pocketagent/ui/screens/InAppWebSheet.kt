package com.shifamily.pocketagent.ui.screens

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.core.AttentionInboxOpenRequest
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.LiveTextPostAuthDecision
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LiveTextScannerPolicy
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.NativeNavRouteKind
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PdfAnnotatorCancelReason
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.PdfAnnotatorResultPayload
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookLimits
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SpokenCueRequest
import com.shifamily.pocketagent.core.TerminalPinchEligibilityPolicy
import com.shifamily.pocketagent.core.VoiceModeOpenRequest
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WindowTitleStateMachine
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.pdf.NativePdfAnnotatorScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.scanner.LiveTextScannerScreen
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.security.rememberWebViewFileChooserLauncher
import com.shifamily.pocketagent.security.rememberWebViewMediaPermissionLauncher
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import java.io.File
import java.util.UUID

/**
 * Dismissible in-app WebView overlay used on compact phones / closed foldables when
 * `URLRoutingPolicy` classifies a same-origin breakout, `/code/`, or raw artifact URL
 * as `PresentInAppSheet` (preserving Chromium cookies and the main shell underneath).
 */
@Composable
fun InAppWebSheet(
    profile: ServerProfile,
    targetUrl: String,
    layoutProfile: DeviceLayoutProfile,
    webCacheManager: WebCacheManager? = null,
    hapticsManager: HapticsManager? = null,
    connectivityObserver: ConnectivityObserver? = null,
    keepAwakeManager: KeepAwakeManager? = null,
    supportsNativeInk: Boolean = false,
    isLockedProvider: () -> Boolean,
    onDownloadRequest: (
        url: String,
        userAgent: String,
        contentDisposition: String,
        mimeType: String,
        sourceController: PocketWebViewController?,
    ) -> Unit,
    onBridgeMessage: (BridgeMessage) -> Unit,
    onOpenVoiceMode: (VoiceModeOpenRequest) -> Unit = {},
    onAnnounceStatusCue: (SpokenCueRequest) -> Unit = {},
    onOpenAttentionInbox: (AttentionInboxOpenRequest) -> Unit = {},
    onDeepLink: (PocketAgentDeepLink) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val effectiveHaptics = remember(context, hapticsManager) { hapticsManager ?: HapticsManager(context) }
    val reducedMotion = rememberReducedMotionEnabled()
    val sheetOwnerId = remember(targetUrl) { "sheet-${UUID.randomUUID()}" }
    val sheetState = remember(targetUrl) { WebShellState() }
    val toastPresenter = remember(coroutineScope, targetUrl) { ToastPresenter(coroutineScope) }
    val latestSupportsNativeInk by rememberUpdatedState(supportsNativeInk)
    var reloadToken by remember(targetUrl) { mutableIntStateOf(0) }
    var activeInkRequest by remember(targetUrl) { mutableStateOf<NativeInkRequest?>(null) }
    var activePdfAnnotatorRequest by remember(targetUrl) { mutableStateOf<PdfAnnotatorOpenRequest?>(null) }
    var activeQuickLookRequest by remember(targetUrl) { mutableStateOf<QuickLookRequest?>(null) }
    var activeLiveTextRequest by remember(targetUrl) { mutableStateOf<LiveTextScanRequest?>(null) }
    var sheetControllerRef by remember(targetUrl) { mutableStateOf<PocketWebViewController?>(null) }
    var predictiveBackProgress by remember(targetUrl) { mutableStateOf<PredictiveBackProgressState?>(null) }
    var navRouteKind by remember(targetUrl) { mutableStateOf(NativeNavRouteKind.OTHER) }
    var windowTitleMachine by remember(targetUrl) {
        mutableStateOf(WindowTitleStateMachine(isLocked = isLockedProvider()))
    }
    val sheetQuickLookStaging = remember(context) {
        QuickLookTempStaging(File(context.cacheDir, QuickLookLimits.TEMP_DIRECTORY_NAME))
    }
    val sheetCookieMirror = remember(context) { EncryptedSessionCookieMirror(context) }
    val latestHasNativeModal by rememberUpdatedState(
        activeInkRequest != null ||
            activePdfAnnotatorRequest != null ||
            activeQuickLookRequest != null ||
            activeLiveTextRequest != null,
    )
    val hostActivity = context as? FragmentActivity
    val webFileChooserLauncher = rememberWebViewFileChooserLauncher(
        isLockedProvider = isLockedProvider,
    )
    val webMediaPermissionLauncher = rememberWebViewMediaPermissionLauncher()
    val documentScannerLauncher = if (hostActivity != null) {
        rememberDocumentScannerLauncher(
            activity = hostActivity,
            isLockedProvider = isLockedProvider,
            onResult = { payload -> sheetControllerRef?.dispatchNativeScanResult(payload) },
        )
    } else {
        null
    }

    val sheetController = remember(profile.id, targetUrl) {
        PocketWebViewController(
            context = context,
            shellState = sheetState,
            isLockedProvider = isLockedProvider,
            webCacheManager = webCacheManager,
            hapticsManager = effectiveHaptics,
            isTerminalPinchEligibleProvider = {
                val guard = sheetControllerRef?.currentOriginGuard
                    ?: OriginGuard.fromUrlString(profile.urlString)
                TerminalPinchEligibilityPolicy.shouldEnablePinch(
                    isLocked = isLockedProvider(),
                    hasActiveServer = true,
                    hasLoadError = sheetState.loadError != null,
                    hasNativeModal = latestHasNativeModal,
                    isTerminalFocused = sheetState.isTerminalFocused,
                    navRouteKind = navRouteKind,
                    currentUrl = sheetControllerRef?.currentLiveUrl ?: sheetState.currentUrl ?: targetUrl,
                    originGuard = guard,
                )
            },
            initialUrlOverride = targetUrl,
            onDidFinishLoad = { _, _ -> },
            onLaunchFileChooser = { intent, callback ->
                webFileChooserLauncher.launch(intent, callback)
            },
            onRequestMediaPermissions = { permissions, callback ->
                webMediaPermissionLauncher.request(permissions, callback)
            },
            onBridgeMessage = { message ->
                if (message is BridgeMessage.OpenNativeInkSheet) {
                    val req = message.request
                    when {
                        isLockedProvider() -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.DISMISSED),
                            )
                        }

                        !latestSupportsNativeInk -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.UNAVAILABLE),
                            )
                        }

                        activeInkRequest != null -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.BUSY),
                            )
                        }

                        else -> {
                            activeInkRequest = req
                        }
                    }
                } else if (message is BridgeMessage.OpenPdfAnnotator) {
                    val req = message.request
                    when {
                        isLockedProvider() -> {
                            sheetControllerRef?.dispatchNativePdfAnnotatorResult(
                                PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.LOCKED),
                            )
                        }

                        !latestSupportsNativeInk -> {
                            sheetControllerRef?.dispatchNativePdfAnnotatorResult(
                                PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.UNAVAILABLE),
                            )
                        }

                        activeInkRequest != null ||
                            activePdfAnnotatorRequest != null ||
                            activeQuickLookRequest != null -> {
                            sheetControllerRef?.dispatchNativePdfAnnotatorResult(
                                PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.BUSY),
                            )
                        }

                        else -> {
                            activePdfAnnotatorRequest = req
                        }
                    }
                } else if (message is BridgeMessage.OpenDocumentScanner) {
                    val req = message.request
                    val launcher = documentScannerLauncher
                    when {
                        isLockedProvider() -> {
                            sheetControllerRef?.dispatchNativeScanResult(
                                DocumentScanResultPayload.cancelled(req.requestId, DocumentScanCancelReason.LOCKED),
                            )
                        }

                        launcher == null -> {
                            sheetControllerRef?.dispatchNativeScanResult(
                                DocumentScanResultPayload.cancelled(req.requestId, DocumentScanCancelReason.UNAVAILABLE),
                            )
                        }

                        activeInkRequest != null ||
                            activeQuickLookRequest != null ||
                            activeLiveTextRequest != null ||
                            launcher.isActive -> {
                            sheetControllerRef?.dispatchNativeScanResult(
                                DocumentScanResultPayload.cancelled(req.requestId, DocumentScanCancelReason.BUSY),
                            )
                        }

                        else -> {
                            launcher.launch(req)
                        }
                    }
                } else if (message is BridgeMessage.OpenLiveTextScanner) {
                    val req = message.request
                    when (
                        val decision = LiveTextScannerPolicy.evaluateLaunch(
                            isLocked = isLockedProvider(),
                            isBusyWithOtherModal = activeInkRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                documentScannerLauncher?.isActive == true,
                            hasCameraHardware = LiveTextScannerCapabilityHelper.hasCameraHardware(context),
                        )
                    ) {
                        LiveTextPostAuthDecision.Present -> {
                            activeLiveTextRequest = req
                        }

                        is LiveTextPostAuthDecision.Cancel -> {
                            sheetControllerRef?.dispatchNativeLiveTextResult(
                                LiveTextScanResultPayload.cancelled(req.requestId, decision.reason),
                            )
                        }

                        LiveTextPostAuthDecision.DropStale -> Unit
                    }
                } else if (message is BridgeMessage.OpenQuickLook) {
                    val req = message.request
                    when {
                        isLockedProvider() -> {
                            sheetControllerRef?.dispatchNativeQuickLookResult(
                                QuickLookResultPayload.cancelled(req.requestId, QuickLookCancelReason.LOCKED),
                            )
                        }

                        activeInkRequest != null || activeQuickLookRequest != null -> {
                            sheetControllerRef?.dispatchNativeQuickLookResult(
                                QuickLookResultPayload.cancelled(req.requestId, QuickLookCancelReason.BUSY),
                            )
                        }

                        else -> {
                            activeQuickLookRequest = req
                        }
                    }
                } else if (message is BridgeMessage.Haptic) {
                    effectiveHaptics.trigger(
                        style = message.style,
                        isLocked = isLockedProvider(),
                        view = sheetControllerRef?.webView,
                    )
                } else if (message is BridgeMessage.ShowToast) {
                    toastPresenter.show(message.payload, isLocked = isLockedProvider())
                } else if (message is BridgeMessage.SetWindowTitle) {
                    windowTitleMachine = windowTitleMachine.apply(message.payload)
                } else if (message is BridgeMessage.SetAuthenticated) {
                    windowTitleMachine = windowTitleMachine.withAuthenticated(message.authenticated)
                    if (!message.authenticated) {
                        (context.applicationContext as? PocketAgentApplication)?.let { app ->
                            app.appLockManager.clearExpectedExternalActivityLease()
                            app.wipeAllNativeStoresOnLogout(loggedOutServerId = profile.id)
                        }
                        toastPresenter.dismiss()
                        sheetControllerRef?.clearPendingNetworkChange()
                        keepAwakeManager?.handleLogout(ownerId = sheetOwnerId, profileId = profile.id)
                    }
                } else if (message is BridgeMessage.SetKeepAwake) {
                    keepAwakeManager?.setWebLease(
                        active = message.active,
                        ownerId = sheetOwnerId,
                        profileId = profile.id,
                    )
                } else if (message is BridgeMessage.SyncNavState) {
                    navRouteKind = message.payload.routeKind
                } else if (message is BridgeMessage.OpenVoiceMode) {
                    if (!isLockedProvider()) {
                        onOpenVoiceMode(message.request)
                    }
                } else if (message is BridgeMessage.AnnounceStatusCue) {
                    onAnnounceStatusCue(message.request)
                } else if (message is BridgeMessage.OpenAttentionInbox) {
                    if (!isLockedProvider()) {
                        onOpenAttentionInbox(message.request)
                    }
                } else {
                    onBridgeMessage(message)
                }
            },
            onDeepLink = onDeepLink,
            onNewWindowUrl = { _ -> },
            onDownloadRequest = { url, userAgent, disposition, mime ->
                onDownloadRequest(url, userAgent, disposition, mime, sheetControllerRef)
            },
            onVisitedUrl = { _, _ -> },
        )
    }

    DisposableEffect(sheetController) {
        sheetControllerRef = sheetController
        onDispose {
            toastPresenter.dismiss()
            keepAwakeManager?.releaseWebOwner(sheetOwnerId)
            sheetControllerRef = null
            activeInkRequest = null
            activeQuickLookRequest = null
            activeLiveTextRequest = null
            sheetController.destroy()
        }
    }

    LaunchedEffect(connectivityObserver, sheetController) {
        connectivityObserver?.networkChangeEvents?.collect { payload ->
            sheetController.handleNetworkChange(payload)
        }
    }

    LaunchedEffect(sheetState.loadError) {
        if (sheetState.loadError != null) {
            keepAwakeManager?.releaseWebOwner(sheetOwnerId)
        }
    }

    val sheetOriginGuard = remember(profile.urlString) {
        OriginGuard.fromUrlString(profile.urlString)
    }
    val sheetBackDecision = remember(
        activeInkRequest,
        activeQuickLookRequest,
        sheetState.loadError,
        sheetState.swipeBackEnabled,
        sheetState.currentUrl,
        sheetOriginGuard,
    ) {
        PredictiveBackPolicy.evaluate(
            isLocked = isLockedProvider(),
            hasActiveServer = true,
            hasLoadError = sheetState.loadError != null,
            hasNativeModal = activeInkRequest != null || activeQuickLookRequest != null,
            swipeBackEnabledFromWeb = sheetState.swipeBackEnabled,
            currentUrl = sheetState.currentUrl ?: targetUrl,
            originGuard = sheetOriginGuard,
        )
    }
    val sheetExcludeEdgeGestures = remember(
        activeInkRequest,
        activeQuickLookRequest,
        sheetState.loadError,
        sheetState.swipeBackEnabled,
        sheetState.currentUrl,
        sheetOriginGuard,
    ) {
        PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
            isLocked = isLockedProvider(),
            hasActiveServer = true,
            hasLoadError = sheetState.loadError != null,
            hasNativeModal = activeInkRequest != null || activeQuickLookRequest != null,
            swipeBackEnabledFromWeb = sheetState.swipeBackEnabled,
            currentUrl = sheetState.currentUrl ?: targetUrl,
            originGuard = sheetOriginGuard,
        )
    }

    WebViewPredictiveBackEffect(
        decision = sheetBackDecision,
        excludeEdgeGestures = sheetExcludeEdgeGestures,
        controller = sheetController,
        hapticsManager = effectiveHaptics,
        isLockedProvider = isLockedProvider,
        onProgressChange = { predictiveBackProgress = it },
        fallbackDismissHandler = if (activeInkRequest == null && activeQuickLookRequest == null) {
            {
                if (!sheetController.goBackIfPossible()) {
                    onDismiss()
                }
            }
        } else {
            null
        },
    )

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                if (native.action == AndroidKeyEvent.ACTION_DOWN &&
                    native.keyCode == AndroidKeyEvent.KEYCODE_K &&
                    (native.isCtrlPressed xor native.isMetaPressed) &&
                    !native.isAltPressed &&
                    !native.isShiftPressed &&
                    !isLockedProvider() &&
                    activeInkRequest == null &&
                    activeQuickLookRequest == null
                ) {
                    // PA-379: Embedded sheets fall back to web Ctrl+K / Meta+K shortcut.
                    sheetController.dispatchNativeKey(
                        HardwareKeyCatalog.commandPaletteFallbackWebPayload(sheetState.isTerminalFocused),
                    )
                } else {
                    false
                }
            }
            .testTag("inAppWebSheet"),
        color = PocketColors.Background,
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("inAppWebSheet.closeButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Close",
                            tint = PocketColors.Text,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    val sheetHeaderTitle = when {
                        isLockedProvider() || windowTitleMachine.isLoggedOut -> WindowTitlePayload.DEFAULT.title
                        windowTitleMachine.effective != WindowTitlePayload.DEFAULT -> windowTitleMachine.effective.formatTaskLabel()
                        else -> profile.name
                    }
                    Text(
                        text = sheetHeaderTitle,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(
                    onClick = { reloadToken += 1 },
                    modifier = Modifier.testTag("inAppWebSheet.reloadButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Reload",
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            HorizontalDivider(color = PocketColors.Border)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                PocketWebViewHost(
                    controller = sheetController,
                    profile = profile,
                    layoutProfile = layoutProfile,
                    reloadToken = reloadToken,
                    supportsNativeInk = supportsNativeInk,
                    modifier = Modifier.fillMaxSize(),
                )
                if (sheetState.isLoading) {
                    LinearProgressIndicator(
                        progress = { sheetState.estimatedProgress.coerceIn(0.08f, 1f) },
                        color = PocketColors.Accent,
                        trackColor = Color.Transparent,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(2.dp)
                            .align(Alignment.TopCenter),
                    )
                }
                val inkRequest = activeInkRequest
                if (inkRequest != null && !isLockedProvider()) {
                    NativeInkSheet(
                        request = inkRequest,
                        onDone = { result ->
                            if (activeInkRequest?.requestId == inkRequest.requestId) {
                                activeInkRequest = null
                                sheetController.dispatchNativeInkResult(result)
                            }
                        },
                        onCancel = { reason ->
                            if (activeInkRequest?.requestId == inkRequest.requestId) {
                                activeInkRequest = null
                                sheetController.dispatchNativeInkResult(
                                    NativeInkResultPayload.cancelled(inkRequest.requestId, reason),
                                )
                            }
                        },
                    )
                }

                val pdfRequest = activePdfAnnotatorRequest
                val appCtx = context.applicationContext as? PocketAgentApplication
                if (pdfRequest != null && appCtx != null && !isLockedProvider()) {
                    NativePdfAnnotatorScreen(
                        request = pdfRequest,
                        profile = profile,
                        service = appCtx.pdfAnnotationService,
                        storeRegistry = appCtx.pdfAnnotationStoreRegistry,
                        isLocked = isLockedProvider(),
                        onClose = { payload ->
                            if (activePdfAnnotatorRequest?.requestId == pdfRequest.requestId) {
                                activePdfAnnotatorRequest = null
                                sheetController.dispatchNativePdfAnnotatorResult(payload)
                            }
                        },
                        onUnauthorized = {
                            appCtx.fastPathRouter.handleUnauthorizedHandoff()
                            sheetController.reload()
                        },
                        onHaptic = { style ->
                            effectiveHaptics.trigger(
                                style = style,
                                isLocked = isLockedProvider(),
                                view = sheetControllerRef?.webView,
                            )
                        },
                    )
                }

                val qlRequest = activeQuickLookRequest
                if (qlRequest != null && sheetOriginGuard != null && !isLockedProvider()) {
                    NativeArtifactViewerScreen(
                        request = qlRequest,
                        originGuard = sheetOriginGuard,
                        staging = sheetQuickLookStaging,
                        cookieHeaderProvider = { origin ->
                            sheetCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                        isLocked = isLockedProvider(),
                        onResult = { payload ->
                            if (activeQuickLookRequest?.requestId == qlRequest.requestId) {
                                activeQuickLookRequest = null
                                sheetController.dispatchNativeQuickLookResult(payload)
                            }
                        },
                    )
                }

                val liveTextRequest = activeLiveTextRequest
                if (liveTextRequest != null && !isLockedProvider()) {
                    LiveTextScannerScreen(
                        request = liveTextRequest,
                        isLocked = isLockedProvider(),
                        onComplete = { payload ->
                            if (activeLiveTextRequest?.requestId == liveTextRequest.requestId) {
                                activeLiveTextRequest = null
                                sheetController.dispatchNativeLiveTextResult(payload)
                            }
                        },
                        onHaptic = { style ->
                            effectiveHaptics.trigger(
                                style = style,
                                isLocked = isLockedProvider(),
                                view = sheetControllerRef?.webView,
                            )
                        },
                    )
                }

                if (!isLockedProvider() && activeInkRequest == null && activeQuickLookRequest == null) {
                    ToastOverlay(
                        toast = toastPresenter.currentToast,
                        isDarkSurface = sheetState.themeSurface.prefersLightStatusBarContent,
                        reducedMotion = reducedMotion,
                        modifier = Modifier
                            .align(Alignment.TopCenter)
                            .padding(top = 8.dp),
                    )
                }

                PredictiveBackEdgeIndicator(
                    state = predictiveBackProgress,
                    reducedMotion = reducedMotion,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}
