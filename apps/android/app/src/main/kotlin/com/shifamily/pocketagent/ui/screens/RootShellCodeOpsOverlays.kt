package com.shifamily.pocketagent.ui.screens

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.ai.OnDeviceSummaryManager
import com.shifamily.pocketagent.ai.OnDeviceSummarySheet
import com.shifamily.pocketagent.ai.OnDeviceSummaryUiState
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.AttentionInboxWebEventKind
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStoreRegistry
import com.shifamily.pocketagent.core.DismissApprovalBannerPayload
import com.shifamily.pocketagent.core.ExternalDisplayScalingMetrics
import com.shifamily.pocketagent.core.FastPathAskAgentResolution
import com.shifamily.pocketagent.core.FastPathAskAgentRouter
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.FastPathRouterState
import com.shifamily.pocketagent.core.FastPathSurface
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FlashcardStudyRequest
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChromeActionKind
import com.shifamily.pocketagent.core.NativeChromeActionPayload
import com.shifamily.pocketagent.core.NativeChromeActionSource
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.OpsConsoleOpenRequest
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.diagnostics.DiagnosticsHealthTracker
import com.shifamily.pocketagent.diagnostics.DiagnosticsScreen
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.notifications.LiveUpdateNotificationManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.offline.OfflineNotesCoordinator
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.offline.OfflineReaderScreen
import com.shifamily.pocketagent.palette.CommandPaletteDialog
import com.shifamily.pocketagent.palette.CommandPaletteStore
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.ui.chrome.NativeChromeStore
import com.shifamily.pocketagent.ui.code.NativeCodeReaderScreen
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.fastpath.NativeHomeScreen
import com.shifamily.pocketagent.ui.handoff.RouteHandoffQRDialog
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.notes.NativeFlashcardStudyScreen
import com.shifamily.pocketagent.ui.ops.NativeCiLogScreen
import com.shifamily.pocketagent.ui.ops.NativeCronWebhooksScreen
import com.shifamily.pocketagent.ui.terminal.TerminalMacroEditorSheet
import com.shifamily.pocketagent.ui.voice.VoiceModeScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Single state holder for PA-408 modal overlays inside `RootShellScreen` so the outer
 * composable lambda captures one object instead of separate `MutableState` slots.
 */
@Stable
internal class RootShellCodeOpsState {
    var activeFileBrowserRequest by mutableStateOf<FileBrowserOpenRequest?>(null)
    var activeCiLogRequest by mutableStateOf<CiLogViewerRequest?>(null)
    var activeOpsConsoleRequest by mutableStateOf<OpsConsoleOpenRequest?>(null)

    val hasAny: Boolean
        get() = activeFileBrowserRequest != null ||
            activeCiLogRequest != null ||
            activeOpsConsoleRequest != null

    fun clearAll() {
        activeFileBrowserRequest = null
        activeCiLogRequest = null
        activeOpsConsoleRequest = null
    }
}

/**
 * Single stable bundle of long-lived stores & managers shared by extracted secondary overlays
 * so `RootShellScreen`'s outer `ExternalDisplayScaleWrapper` lambda stays well under JVM's
 * 64 KB `Code` attribute limit (and avoids capturing dozens of individual arguments).
 */
@Stable
internal class RootShellOverlayServices(
    val store: ServerStore,
    val lastRouteStore: LastRouteStore,
    val chromeStore: NativeChromeStore,
    val attentionInboxStore: AttentionInboxStore,
    val commandPaletteStore: CommandPaletteStore,
    val diffViewerStoreRegistry: DiffViewerStoreRegistry,
    val fastPathRouter: FastPathRouter,
    val nativeHomeStore: NativeHomeStore,
    val nativeChatStore: NativeChatStore,
    val nativeNotesStore: NativeNotesBrowserStore,
    val nativeStudyDeckStore: NativeStudyDeckStore,
    val nativeFileBrowserStore: NativeFileBrowserStore,
    val nativeCiLogStore: NativeCiLogStore,
    val nativeOpsConsoleStore: NativeOpsConsoleStore,
    val terminalMacroStore: TerminalMacroStore,
    val quickLookTempStaging: QuickLookTempStaging,
    val sessionCookieMirror: EncryptedSessionCookieMirror,
    val offlineNotesCoordinator: OfflineNotesCoordinator,
    val captureQueueCoordinator: CaptureQueueCoordinator,
    val audioFocusManager: AudioFocusManager,
    val appSearchIndexManager: AppSearchIndexManager,
    val connectivityObserver: ConnectivityObserver,
    val webCacheManager: WebCacheManager,
    val localNotificationManager: LocalNotificationManager,
    val liveUpdateNotificationManager: LiveUpdateNotificationManager,
    val nativePushCoordinator: NativePushCoordinator,
    val widgetCoordinator: PocketAgentWidgetCoordinator,
    val diagnosticsHealthTracker: DiagnosticsHealthTracker,
    val onDeviceSummaryManager: OnDeviceSummaryManager?,
    val codeOpsState: RootShellCodeOpsState,
    val supportsNativeInk: Boolean,
    val reducedMotion: Boolean,
)

/**
 * Shared strictly-pre-fill Ask Agent delivery used by both `NativeDiffViewerScreen` and
 * `NativeCodeReaderScreen`. Never auto-sends; never dispatches to a hidden WebView.
 */
internal fun deliverAskAgentPayload(
    isLocked: Boolean,
    activeProfile: ServerProfile,
    fastPathRouter: FastPathRouter,
    nativeChatStore: NativeChatStore,
    nativeHomeStore: NativeHomeStore,
    controller: PocketWebViewController,
    payload: DiffViewerAskAgentPayload,
    unavailableMessage: String,
): DiffViewerAskAgentDeliveryOutcome = when (
    val decision = FastPathAskAgentRouter.resolve(
        isLocked = isLocked,
        fastPathState = fastPathRouter.currentState,
        chatTarget = nativeChatStore.currentState.target,
        homeState = nativeHomeStore.currentState,
        payload = payload,
    )
) {
    FastPathAskAgentResolution.PrefillActiveNativeComposer -> {
        if (nativeChatStore.prefillAskAgentForMatchingTarget(payload)) {
            DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer
        } else {
            DiffViewerAskAgentDeliveryOutcome.Unavailable(unavailableMessage)
        }
    }

    is FastPathAskAgentResolution.OpenMatchingNativeTargetAndPrefill -> {
        if (nativeChatStore.stageAskAgentPrefillForTarget(
                profileId = activeProfile.id,
                target = decision.target,
                payload = payload,
            )
        ) {
            fastPathRouter.selectNativeTarget(decision.target)
            DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer
        } else {
            DiffViewerAskAgentDeliveryOutcome.Unavailable(unavailableMessage)
        }
    }

    FastPathAskAgentResolution.DispatchToVisibleWebView -> {
        if (controller.dispatchDiffAskAgent(payload)) {
            DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView
        } else {
            DiffViewerAskAgentDeliveryOutcome.Unavailable(unavailableMessage)
        }
    }

    is FastPathAskAgentResolution.Unavailable -> {
        DiffViewerAskAgentDeliveryOutcome.Unavailable(decision.reason)
    }
}

@Composable
internal fun RootShellNativeHomeSlot(
    activity: FragmentActivity,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    fastPathState: FastPathRouterState,
    layoutProfile: DeviceLayoutProfile,
    offlineNotesState: OfflineNotesUiState,
    onDeviceSummaryState: OnDeviceSummaryUiState,
    isOnline: Boolean,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    originGuardProvider: () -> OriginGuard?,
    onOpenServerSwitcher: () -> Unit,
    onOpenInbox: () -> Unit,
    onOpenWebRoute: (hashRoute: String, profile: ServerProfile) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Unit,
    onOpenVoiceMode: () -> Unit,
    onStartLiveTextForComposer: (LiveTextScanRequest) -> Unit,
    onStartFlashcardStudy: (String?, String, String?, String?) -> Unit,
    onShareRouteQrResult: (RouteHandoffQRResult) -> Unit,
    onShowOnDeviceSummary: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    NativeHomeScreen(
        activity = activity,
        homeStore = services.nativeHomeStore,
        chatStore = services.nativeChatStore,
        profile = activeProfile,
        selectedTarget = fastPathState.selectedTarget,
        layoutProfile = layoutProfile,
        isLocked = isLocked,
        audioFocusManager = services.audioFocusManager,
        onSelectTarget = { target: FastPathTargetSelection? ->
            if (target == null || target.isNotesVault) {
                services.nativeChatStore.closeActiveTarget()
            }
            services.fastPathRouter.selectNativeTarget(target)
        },
        onOpenServerSwitcher = onOpenServerSwitcher,
        onOpenInbox = onOpenInbox,
        onOpenWebViewRoute = { hashRoute, reason ->
            services.fastPathRouter.handoffToWebView(reason)
            onOpenWebRoute(hashRoute, activeProfile)
        },
        onOpenAdjacentWindow = { hashRoute ->
            val fullUrl = DeepLinkRouter.buildUrl(activeProfile.urlString, hashRoute)
            val guard = originGuardProvider() ?: OriginGuard.fromUrlString(activeProfile.urlString)
            if (fullUrl != null) {
                val launched = MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = activeProfile.id,
                        urlString = fullUrl,
                        isBreakout = true,
                    ),
                    originGuard = guard,
                    isLocked = isLockedLiveProvider(),
                )
                if (!launched) {
                    services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                    onOpenWebRoute(hashRoute, activeProfile)
                }
            }
        },
        onOpenDiffViewer = { diffReq ->
            if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLockedLiveProvider())) {
                onOpenDiffViewer(diffReq)
            }
        },
        onOpenFileBrowser = onOpenFileBrowser,
        onOpenOpsConsole = onOpenOpsConsole,
        onOpenVoiceMode = onOpenVoiceMode,
        onRequestLiveTextOcrForComposer = {
            if (AppLockPolicy.allowsLiveTextScanner(isLocked = isLockedLiveProvider()) &&
                LiveTextScannerCapabilityHelper.hasCameraHardware(activity)
            ) {
                onStartLiveTextForComposer(LiveTextScanRequest(requestId = "fastpath-ocr-${UUID.randomUUID()}"))
            }
        },
        notesStore = services.nativeNotesStore,
        captureQueueCoordinator = services.captureQueueCoordinator,
        offlineCachedNotes = offlineNotesState.cachedNotes,
        isOnline = isOnline,
        onStartFlashcardStudy = { vId, vName, hId, fPath ->
            onStartFlashcardStudy(vId, vName, hId, fPath)
        },
        onShareRouteQr = { target ->
            onShareRouteQrResult(RouteHandoffQRBuilder.build(activeProfile, target.fullWebHashRoute))
        },
        onShareHashRouteQr = { hashRoute ->
            onShareRouteQrResult(RouteHandoffQRBuilder.build(activeProfile, hashRoute))
        },
        showSummarizeAction = services.onDeviceSummaryManager != null &&
            onDeviceSummaryState.shouldShowAction(isLocked),
        onSummarizeNote = { text, sourceTitle ->
            val lockedNow = isLockedLiveProvider()
            val mgr = services.onDeviceSummaryManager
            if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                onShowOnDeviceSummary()
                mgr.summarize(
                    rawText = text,
                    kind = OnDeviceSummaryKind.VOICE_NOTE,
                    sourceTitle = sourceTitle,
                    isLocked = lockedNow,
                )
            }
        },
        onSetHostColorTag = { hostId: String, tag: HostColorTag? ->
            services.store.setHostColorTag(activeProfile.id, hostId, tag)
        },
        onHaptic = onHaptic,
        modifier = Modifier.fillMaxSize(),
    )
}

/**
 * Renders the secondary modal overlays (Attention Inbox, Command Palette, Offline Reader,
 * Flashcard Study, Diff Viewer, Code Reader, Ops Console, CI Log Viewer, Macro Editor,
 * Voice Mode, Keyboard Shortcut HUD, Diagnostics, Route Handoff QR, and On-Device Summary)
 * in exact z-order outside `RootShellScreen`'s main composable lambda.
 */
@Composable
internal fun RootShellSecondaryOverlays(
    windowInstanceId: String,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile?,
    allProfiles: List<ServerProfile>,
    shellState: WebShellState,
    controller: PocketWebViewController,
    layoutProfile: DeviceLayoutProfile,
    externalDisplayMetrics: ExternalDisplayScalingMetrics,
    isDarkSurface: Boolean,
    isOnline: Boolean,
    isLocked: Boolean,
    isAppLockEnabled: Boolean,
    isLockedLiveProvider: () -> Boolean,
    fastPathState: FastPathRouterState,
    offlineNotesState: OfflineNotesUiState,
    onDeviceSummaryState: OnDeviceSummaryUiState,
    showingAttentionInbox: Boolean,
    attentionInboxSection: AttentionInboxSection?,
    onDismissAttentionInbox: () -> Unit,
    showingCommandPalette: Boolean,
    onDismissCommandPalette: () -> Unit,
    onSelectCommandPaletteItem: (CommandPaletteItem, Boolean) -> Unit,
    showingOfflineReader: Boolean,
    onDismissOfflineReader: () -> Unit,
    activeFlashcardStudyRequest: FlashcardStudyRequest?,
    onDismissFlashcardStudy: () -> Unit,
    onStartFlashcardStudy: (String?, String, String?, String?) -> Unit,
    activeDiffViewerRequest: DiffViewerOpenRequest?,
    onSetDiffViewerRequest: (DiffViewerOpenRequest?) -> Unit,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onOpenCiLogViewer: (CiLogViewerRequest) -> Unit,
    onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Unit,
    showingMacroEditor: Boolean,
    onDismissMacroEditor: () -> Unit,
    showingShortcutHud: Boolean,
    onDismissShortcutHud: () -> Unit,
    showingDiagnostics: Boolean,
    onDismissDiagnostics: () -> Unit,
    activeRouteHandoffPayload: RouteHandoffQRPayload?,
    onRouteHandoffResult: (RouteHandoffQRResult) -> Unit,
    onDismissRouteHandoff: () -> Unit,
    showingOnDeviceSummary: Boolean,
    onShowOnDeviceSummary: () -> Unit,
    onDismissOnDeviceSummary: () -> Unit,
    onDispatchResolvedRoute: (String, DeepLinkAction?, Boolean, ServerProfile?) -> Unit,
    coroutineScope: CoroutineScope,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val supportsSplitLayout = layoutProfile.supportsMultiWindow || layoutProfile.windowWidthDp >= 720

    if (showingAttentionInbox && activeProfile != null && !isLocked) {
        AttentionInboxScreen(
            inboxStore = services.attentionInboxStore,
            profile = activeProfile,
            activeHostId = services.lastRouteStore.snapshot(activeProfile.id).lastHostId,
            initialSection = attentionInboxSection,
            isLocked = isLocked,
            windowWidthDp = layoutProfile.windowWidthDp,
            onOpenRoute = { rawRoute ->
                val resolved = DeepLinkRouter.resolve(
                    rawRoute = rawRoute,
                    context = services.lastRouteStore.contextFor(activeProfile),
                )
                if (resolved != null) {
                    onDispatchResolvedRoute(
                        resolved.hashRoute,
                        resolved.action,
                        resolved.prefersAdjacentWindowOnLargeScreen,
                        null,
                    )
                }
            },
            onOpenDiff = { diffReq ->
                if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLockedLiveProvider())) {
                    onDismissAttentionInbox()
                    onSetDiffViewerRequest(diffReq)
                }
            },
            onOpenCiLogViewer = { ciReq ->
                onDismissAttentionInbox()
                onOpenCiLogViewer(ciReq)
            },
            onOpenOpsConsole = { tab, hostId ->
                onOpenOpsConsole(tab, hostId)
            },
            onStartFlashcardStudy = { vId, vName, hId, fPath ->
                onStartFlashcardStudy(vId, vName, hId, fPath)
            },
            onInboxWebEvent = { payload ->
                controller.dispatchAttentionInboxAction(payload)
                if (payload.kind == AttentionInboxWebEventKind.APPROVAL_RESOLVED) {
                    payload.approvalId?.let { id ->
                        services.chromeStore.applyDismissApprovalBanner(DismissApprovalBannerPayload(approvalId = id))
                    }
                    services.widgetCoordinator.onLiveActivitySignal()
                }
            },
            onHaptic = onHaptic,
            onDismiss = onDismissAttentionInbox,
        )
    }

    if (showingCommandPalette && activeProfile != null && !isLocked) {
        CommandPaletteDialog(
            paletteStore = services.commandPaletteStore,
            activeProfile = activeProfile,
            allProfiles = allProfiles,
            isMultiWindowSupported = layoutProfile.supportsMultiWindow,
            hasOfflineNotes = offlineNotesState.isEnabled && offlineNotesState.stats.noteCount > 0,
            isLocked = isLocked,
            isDarkSurface = isDarkSurface,
            windowWidthDp = layoutProfile.windowWidthDp,
            windowHeightDp = layoutProfile.windowHeightDp,
            audioFocusManager = services.audioFocusManager,
            appSearchIndexManager = services.appSearchIndexManager,
            onSelectItem = onSelectCommandPaletteItem,
            onHaptic = onHaptic,
            onDismiss = onDismissCommandPalette,
        )
    }

    if (showingOfflineReader && activeProfile != null && !isLocked) {
        OfflineReaderScreen(
            offlineNotesCoordinator = services.offlineNotesCoordinator,
            captureQueueCoordinator = services.captureQueueCoordinator,
            profile = activeProfile,
            isLocked = isLocked,
            showSummarizeAction = services.onDeviceSummaryManager != null &&
                onDeviceSummaryState.shouldShowAction(isLocked),
            onSummarizeNote = { text, sourceTitle ->
                val lockedNow = isLockedLiveProvider()
                val mgr = services.onDeviceSummaryManager
                if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                    onShowOnDeviceSummary()
                    mgr.summarize(
                        rawText = text,
                        kind = OnDeviceSummaryKind.VOICE_NOTE,
                        sourceTitle = sourceTitle,
                        isLocked = lockedNow,
                    )
                }
            },
            onOpenInWebView = { hashRoute ->
                onDismissOfflineReader()
                services.fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                onDispatchResolvedRoute(hashRoute, null, false, activeProfile)
            },
            onStartFlashcardStudy = { vId, vName, hId, fPath ->
                onStartFlashcardStudy(vId, vName, hId, fPath)
            },
            onHaptic = onHaptic,
            onDismiss = onDismissOfflineReader,
        )
    }

    if (activeFlashcardStudyRequest != null && activeProfile != null && !isLocked) {
        LaunchedEffect(fastPathState.activeSurface) {
            if (fastPathState.activeSurface == FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED)) {
                onDismissFlashcardStudy()
            }
        }
        NativeFlashcardStudyScreen(
            studyStore = services.nativeStudyDeckStore,
            request = activeFlashcardStudyRequest,
            profile = activeProfile,
            isOnline = isOnline,
            isLocked = isLocked,
            onOpenFullEditor = { hashRoute ->
                onDismissFlashcardStudy()
                services.nativeStudyDeckStore.clearAll()
                services.fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                onDispatchResolvedRoute(hashRoute, null, false, activeProfile)
            },
            onHaptic = onHaptic,
            onDismiss = onDismissFlashcardStudy,
        )
    }

    if (activeProfile != null && !isLocked) {
        RootShellCodeOpsOverlays(
            windowInstanceId = windowInstanceId,
            activeProfile = activeProfile,
            isLocked = isLocked,
            isLockedLiveProvider = isLockedLiveProvider,
            supportsSplitLayout = supportsSplitLayout,
            activeDiffViewerRequest = activeDiffViewerRequest,
            onClearDiffViewer = { onSetDiffViewerRequest(null) },
            codeOpsState = services.codeOpsState,
            diffViewerStoreRegistry = services.diffViewerStoreRegistry,
            nativeFileBrowserStore = services.nativeFileBrowserStore,
            nativeCiLogStore = services.nativeCiLogStore,
            nativeOpsConsoleStore = services.nativeOpsConsoleStore,
            fastPathRouter = services.fastPathRouter,
            nativeHomeStore = services.nativeHomeStore,
            nativeChatStore = services.nativeChatStore,
            controller = controller,
            quickLookTempStaging = services.quickLookTempStaging,
            sessionCookieMirror = services.sessionCookieMirror,
            onDeviceSummaryManager = services.onDeviceSummaryManager,
            onDeviceSummaryState = onDeviceSummaryState,
            onShowOnDeviceSummary = onShowOnDeviceSummary,
            onRouteHandoffResult = onRouteHandoffResult,
            onOpenFileBrowser = onOpenFileBrowser,
            onOpenCiLogViewer = onOpenCiLogViewer,
            onOpenWebRoute = { hashRoute, prof ->
                onDispatchResolvedRoute(hashRoute, null, false, prof)
            },
            coroutineScope = coroutineScope,
            onHaptic = onHaptic,
        )
    }

    if (showingMacroEditor && !isLocked) {
        TerminalMacroEditorSheet(
            macroStore = services.terminalMacroStore,
            isLocked = isLocked,
            onHaptic = onHaptic,
            onDismiss = onDismissMacroEditor,
        )
    }

    if (services.chromeStore.isVoiceModePresented && activeProfile != null && !isLocked) {
        VoiceModeScreen(
            state = services.chromeStore.voiceMode,
            windowWidthDp = layoutProfile.windowWidthDp,
            reducedMotion = services.reducedMotion,
            onPrimaryTap = {
                services.chromeStore.voiceMode.actionForPrimaryTap(isLocked = isLockedLiveProvider())
                    ?.let { controller.dispatchNativeChromeAction(it) }
            },
            onToggleMute = {
                services.chromeStore.voiceMode.actionForToggleMute(isLocked = isLockedLiveProvider())
                    ?.let { controller.dispatchNativeChromeAction(it) }
            },
            onEnd = {
                val stopAction = services.chromeStore.endVoiceModeSession()
                if (stopAction != null) {
                    controller.dispatchNativeChromeAction(stopAction)
                } else {
                    controller.dispatchNativeChromeAction(
                        NativeChromeActionPayload(
                            action = NativeChromeActionKind.VOICE_MODE_CLOSE,
                            source = NativeChromeActionSource.VOICE_MODE,
                        ),
                    )
                }
            },
            onMinimize = {
                services.chromeStore.dismissVoiceMode()
                controller.dispatchNativeChromeAction(
                    NativeChromeActionPayload(
                        action = NativeChromeActionKind.VOICE_MODE_CLOSE,
                        source = NativeChromeActionSource.VOICE_MODE,
                    ),
                )
            },
            onOpenApprovals = {
                services.chromeStore.dismissVoiceMode()
                val targetHash = if (activeProfile.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
                onDispatchResolvedRoute(targetHash, DeepLinkAction.APPROVAL_OPEN, false, null)
            },
            onHaptic = onHaptic,
        )
    }

    if (showingShortcutHud && !isLocked) {
        KeyboardShortcutHudOverlay(
            supportsMultiWindow = layoutProfile.supportsMultiWindow,
            isAppLockEnabled = isAppLockEnabled,
            isLocked = isLocked,
            windowWidthDp = layoutProfile.windowWidthDp,
            onDismiss = onDismissShortcutHud,
        )
    }

    if (showingDiagnostics && AppLockPolicy.allowsDiagnosticsPresentation(isLocked = isLocked)) {
        DiagnosticsScreen(
            serverStore = services.store,
            connectivityObserver = services.connectivityObserver,
            webCacheManager = services.webCacheManager,
            captureQueueCoordinator = services.captureQueueCoordinator,
            offlineNotesCoordinator = services.offlineNotesCoordinator,
            localNotificationManager = services.localNotificationManager,
            liveUpdateNotificationManager = services.liveUpdateNotificationManager,
            nativePushCoordinator = services.nativePushCoordinator,
            healthTracker = services.diagnosticsHealthTracker,
            layoutProfile = layoutProfile,
            externalDisplayMetrics = externalDisplayMetrics,
            supportsNativeInk = services.supportsNativeInk,
            isLocked = isLocked,
            onHaptic = onHaptic,
            onDismiss = onDismissDiagnostics,
        )
    }

    if (activeRouteHandoffPayload != null && activeProfile != null && !isLocked) {
        val handoffHostId = DeepLinkRouter.extractHostId(activeRouteHandoffPayload.hashRoute)
        RouteHandoffQRDialog(
            payload = activeRouteHandoffPayload,
            serverName = activeProfile.name,
            colorBadge = HostColorTagResolver.resolveBadge(
                profile = activeProfile,
                hostId = handoffHostId,
            ),
            isLocked = isLocked,
            onHaptic = onHaptic,
            onDismiss = onDismissRouteHandoff,
        )
    }

    val summaryMgr = services.onDeviceSummaryManager
    if (showingOnDeviceSummary && summaryMgr != null && !isLocked) {
        val summaryHostId = activeProfile?.let { prof ->
            val hash = shellState.currentUrl?.let {
                DeepLinkRouter.extractHashRoute(it, allowedOrigin = prof.origin)
            }
            hash?.let { DeepLinkRouter.extractHostId(it) }
                ?: services.lastRouteStore.snapshot(prof.id).lastHostId
        }
        OnDeviceSummarySheet(
            manager = summaryMgr,
            colorBadge = activeProfile?.let { prof ->
                HostColorTagResolver.resolveBadge(profile = prof, hostId = summaryHostId)
            },
            isLocked = isLocked,
            onHaptic = onHaptic,
            onDismiss = {
                onDismissOnDeviceSummary()
                summaryMgr.clearAll()
            },
        )
    }
}

@Composable
internal fun RootShellCodeOpsOverlays(
    windowInstanceId: String,
    activeProfile: ServerProfile,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    supportsSplitLayout: Boolean,
    activeDiffViewerRequest: DiffViewerOpenRequest?,
    onClearDiffViewer: () -> Unit,
    codeOpsState: RootShellCodeOpsState,
    diffViewerStoreRegistry: DiffViewerStoreRegistry,
    nativeFileBrowserStore: NativeFileBrowserStore,
    nativeCiLogStore: NativeCiLogStore,
    nativeOpsConsoleStore: NativeOpsConsoleStore,
    fastPathRouter: FastPathRouter,
    nativeHomeStore: NativeHomeStore,
    nativeChatStore: NativeChatStore,
    controller: PocketWebViewController,
    quickLookTempStaging: QuickLookTempStaging,
    sessionCookieMirror: EncryptedSessionCookieMirror,
    onDeviceSummaryManager: OnDeviceSummaryManager?,
    onDeviceSummaryState: OnDeviceSummaryUiState,
    onShowOnDeviceSummary: () -> Unit,
    onRouteHandoffResult: (RouteHandoffQRResult) -> Unit,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onOpenCiLogViewer: (CiLogViewerRequest) -> Unit,
    onOpenWebRoute: (hashRoute: String, profile: ServerProfile) -> Unit,
    coroutineScope: CoroutineScope,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    if (activeDiffViewerRequest != null) {
        val viewerStoreOwnerId = remember(windowInstanceId, activeDiffViewerRequest.id) {
            "main-$windowInstanceId-${UUID.randomUUID()}"
        }
        val viewerStore = remember(diffViewerStoreRegistry, viewerStoreOwnerId) {
            diffViewerStoreRegistry.acquireStore(viewerStoreOwnerId)
        }
        DisposableEffect(diffViewerStoreRegistry, viewerStoreOwnerId) {
            onDispose {
                diffViewerStoreRegistry.releaseStore(viewerStoreOwnerId)
            }
        }
        NativeDiffViewerScreen(
            diffStore = viewerStore,
            profile = activeProfile,
            request = activeDiffViewerRequest,
            isLocked = isLocked,
            supportsSplitDiff = supportsSplitLayout,
            quickLookTempStaging = quickLookTempStaging,
            cookieHeaderProvider = { origin ->
                sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
            },
            colorBadge = HostColorTagResolver.resolveBadge(
                profile = activeProfile,
                hostId = activeDiffViewerRequest.hostId,
            ),
            onOpenFileBrowser = onOpenFileBrowser,
            onShareRouteQr = {
                if (AppLockPolicy.allowsRouteHandoffQR(isLocked = isLockedLiveProvider())) {
                    onRouteHandoffResult(RouteHandoffQRBuilder.buildForDiff(activeProfile, activeDiffViewerRequest))
                }
            },
            showSummarizeAction = onDeviceSummaryManager != null &&
                onDeviceSummaryState.shouldShowAction(isLocked),
            onSummarizeDiff = { doc ->
                val lockedNow = isLockedLiveProvider()
                val mgr = onDeviceSummaryManager
                if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                    val formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(doc)
                    onShowOnDeviceSummary()
                    mgr.summarize(
                        rawText = formatted,
                        kind = OnDeviceSummaryKind.GIT_DIFF,
                        sourceTitle = "Git Diff (${doc.files.size} file${if (doc.files.size == 1) "" else "s"})",
                        isLocked = lockedNow,
                    )
                }
            },
            onAskAgent = { payload ->
                deliverAskAgentPayload(
                    isLocked = isLockedLiveProvider(),
                    activeProfile = activeProfile,
                    fastPathRouter = fastPathRouter,
                    nativeChatStore = nativeChatStore,
                    nativeHomeStore = nativeHomeStore,
                    controller = controller,
                    payload = payload,
                    unavailableMessage = "Session composer is not open right now — copy the line or open the session first.",
                )
            },
            onHaptic = onHaptic,
            onDismiss = {
                onClearDiffViewer()
                diffViewerStoreRegistry.releaseStore(viewerStoreOwnerId)
            },
        )
    }

    val fileBrowserReq = codeOpsState.activeFileBrowserRequest
    if (fileBrowserReq != null) {
        NativeCodeReaderScreen(
            fileBrowserStore = nativeFileBrowserStore,
            profile = activeProfile,
            request = fileBrowserReq,
            isLocked = isLocked,
            supportsDualPane = supportsSplitLayout,
            colorBadge = HostColorTagResolver.resolveBadge(
                profile = activeProfile,
                hostId = fileBrowserReq.source.hostId,
            ),
            onAskAgent = { payload ->
                deliverAskAgentPayload(
                    isLocked = isLockedLiveProvider(),
                    activeProfile = activeProfile,
                    fastPathRouter = fastPathRouter,
                    nativeChatStore = nativeChatStore,
                    nativeHomeStore = nativeHomeStore,
                    controller = controller,
                    payload = payload,
                    unavailableMessage = "Session composer is not open right now — copy the snippet or open the session first.",
                )
            },
            onAskAgentDelivered = onClearDiffViewer,
            onRequestSignIn = {
                codeOpsState.activeFileBrowserRequest = null
                onClearDiffViewer()
                fastPathRouter.handleUnauthorizedHandoff()
            },
            onHaptic = onHaptic,
            onDismiss = {
                codeOpsState.activeFileBrowserRequest = null
            },
        )
    }

    val opsReq = codeOpsState.activeOpsConsoleRequest
    if (opsReq != null) {
        val homeSnapshot by nativeHomeStore.state.collectAsState()
        NativeCronWebhooksScreen(
            opsStore = nativeOpsConsoleStore,
            profile = activeProfile,
            availableHosts = homeSnapshot.hosts,
            initialHostId = opsReq.initialHostId,
            initialTab = opsReq.initialTab,
            isLocked = isLocked,
            onRefreshHosts = {
                if (!isLockedLiveProvider()) {
                    coroutineScope.launch { nativeHomeStore.refresh(profile = activeProfile) }
                }
            },
            onOpenCiLogViewer = onOpenCiLogViewer,
            onOpenRoute = { hashRoute ->
                codeOpsState.activeOpsConsoleRequest = null
                codeOpsState.activeCiLogRequest = null
                fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                onOpenWebRoute(hashRoute, activeProfile)
            },
            onRequestSignIn = {
                codeOpsState.activeOpsConsoleRequest = null
                codeOpsState.activeCiLogRequest = null
                fastPathRouter.handleUnauthorizedHandoff()
            },
            onHaptic = onHaptic,
            onDismiss = {
                codeOpsState.activeOpsConsoleRequest = null
            },
        )
    }

    val ciLogReq = codeOpsState.activeCiLogRequest
    if (ciLogReq != null) {
        NativeCiLogScreen(
            ciLogStore = nativeCiLogStore,
            profile = activeProfile,
            request = ciLogReq,
            isLocked = isLocked,
            colorBadge = HostColorTagResolver.resolveBadge(
                profile = activeProfile,
                hostId = ciLogReq.hostId,
                hostLabel = ciLogReq.hostLabel,
            ),
            onOpenRoute = { hashRoute ->
                codeOpsState.activeCiLogRequest = null
                codeOpsState.activeOpsConsoleRequest = null
                fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                onOpenWebRoute(hashRoute, activeProfile)
            },
            onRequestSignIn = {
                codeOpsState.activeCiLogRequest = null
                codeOpsState.activeOpsConsoleRequest = null
                fastPathRouter.handleUnauthorizedHandoff()
            },
            onHaptic = onHaptic,
            onDismiss = {
                codeOpsState.activeCiLogRequest = null
            },
        )
    }
}
