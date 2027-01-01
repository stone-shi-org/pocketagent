package com.shifamily.pocketagent.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Surface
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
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
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DiffViewerStore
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
import com.shifamily.pocketagent.core.FileBrowserRouteParser
import com.shifamily.pocketagent.core.FlashcardStudyRequest
import com.shifamily.pocketagent.core.FleetAdminOpenRequest
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HardwareKeyFocusTarget
import com.shifamily.pocketagent.core.HardwareKeyRouterPolicy
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.ImportTriageOpenRequest
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.NativeAnnotationsAskAIFormatter
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserStore
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChromeActionKind
import com.shifamily.pocketagent.core.NativeChromeActionPayload
import com.shifamily.pocketagent.core.NativeChromeActionSource
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeDeviceApprovalStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.NativeGlobalSearchStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeImportTriageStore
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeSessionLaunchDestination
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLaunchResult
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeSessionLauncherStore
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeWorktreeManagerStore
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.OpsConsoleOpenRequest
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PdfAnnotationService
import com.shifamily.pocketagent.core.PdfAnnotationStoreRegistry
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.SessionRouteExtractor
import com.shifamily.pocketagent.core.SessionTabSecurityBoundaryReason
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.SessionTabStoreRegistry
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TerminalKeyEncoder
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.core.WorkspaceInspectorStoreRegistry
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator
import com.shifamily.pocketagent.core.WorktreeManagerOpenRequest
import com.shifamily.pocketagent.diagnostics.DiagnosticsHealthTracker
import com.shifamily.pocketagent.diagnostics.DiagnosticsScreen
import com.shifamily.pocketagent.display.KeepAwakeManager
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
import com.shifamily.pocketagent.pdf.NativePdfAnnotatorScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.ui.admin.NativeDeviceApprovalScreen
import com.shifamily.pocketagent.ui.admin.NativeFleetAdminScreen
import com.shifamily.pocketagent.ui.browser.NativeBrowserScreen
import com.shifamily.pocketagent.ui.chrome.NativeChromeStore
import com.shifamily.pocketagent.ui.chrome.TabletopControlDeck
import com.shifamily.pocketagent.ui.code.NativeCodeReaderScreen
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.fastpath.ChatImageCache
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
import com.shifamily.pocketagent.ui.fastpath.NativeChatScreen
import com.shifamily.pocketagent.ui.fastpath.NativeHomeScreen
import com.shifamily.pocketagent.ui.fastpath.NativeNewSessionSheet
import com.shifamily.pocketagent.ui.fastpath.NativeUsageDetailSheet
import com.shifamily.pocketagent.ui.fastpath.buildWorkspaceSplitContext
import com.shifamily.pocketagent.ui.handoff.RouteHandoffQRDialog
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.notes.NativeFlashcardStudyScreen
import com.shifamily.pocketagent.ui.notes.NativeImportTriageScreen
import com.shifamily.pocketagent.ui.notes.NativeNotesBrowserScreen
import com.shifamily.pocketagent.ui.ops.NativeCiLogScreen
import com.shifamily.pocketagent.ui.ops.NativeCronWebhooksScreen
import com.shifamily.pocketagent.ui.search.NativeGlobalSearchScreen
import com.shifamily.pocketagent.ui.tablet.TabletWideShellKeyCommand
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTabletopNav
import com.shifamily.pocketagent.ui.terminal.TerminalMacroBar
import com.shifamily.pocketagent.ui.terminal.TerminalMacroEditorSheet
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.voice.VoiceModeScreen
import com.shifamily.pocketagent.ui.workspace.NativeWorktreeManagerScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.util.UUID

/** Launch request opening `NativeNewSessionSheet` (`PA-406`). */
internal data class NewSessionSheetRequest(
    val id: String = UUID.randomUUID().toString(),
    val kind: NativeSessionLaunchKind = NativeSessionLaunchKind.CODING_SESSION,
    val hostId: String? = null,
    val prefillCwd: String? = null,
)

/**
 * Single state holder for PA-408 & PA-406 modal overlays inside `RootShellScreen` so the outer
 * composable lambda captures one object instead of separate `MutableState` slots.
 */
@Stable
internal class RootShellCodeOpsState {
    var activeFileBrowserRequest by mutableStateOf<FileBrowserOpenRequest?>(null)
    var activeCiLogRequest by mutableStateOf<CiLogViewerRequest?>(null)
    var activeOpsConsoleRequest by mutableStateOf<OpsConsoleOpenRequest?>(null)
    var activeNewSessionRequest by mutableStateOf<NewSessionSheetRequest?>(null)
    var showingUsageDetail by mutableStateOf(false)
    var activeFleetAdminRequest by mutableStateOf<FleetAdminOpenRequest?>(null)
    var showingDeviceApproval by mutableStateOf(false)
    var activeImportTriageRequest by mutableStateOf<ImportTriageOpenRequest?>(null)
    var activeWorktreeManagerRequest by mutableStateOf<WorktreeManagerOpenRequest?>(null)
    var activeBrowserRequest by mutableStateOf<NativeBrowserOpenRequest?>(null)
    var showingGlobalSearch by mutableStateOf(false)
    var activeGlobalSearchTarget by mutableStateOf<FastPathTargetSelection?>(null)
    var primaryNativeTerminalFocused by mutableStateOf(false)
    var primaryTextInputFocused by mutableStateOf(false)
    var wideShellKeyCommand by mutableStateOf<TabletWideShellKeyCommand?>(null)
    var activePdfAnnotatorRequest by mutableStateOf<PdfAnnotatorOpenRequest?>(null)
    var activePdfAnnotatorFromBridge by mutableStateOf(false)
    var pendingPdfReplacementRequest by mutableStateOf<PdfAnnotatorOpenRequest?>(null)

    val hasAny: Boolean
        get() = activeFileBrowserRequest != null ||
            activeCiLogRequest != null ||
            activeOpsConsoleRequest != null ||
            activeNewSessionRequest != null ||
            showingUsageDetail ||
            activeFleetAdminRequest != null ||
            showingDeviceApproval ||
            activeImportTriageRequest != null ||
            activeWorktreeManagerRequest != null ||
            activeBrowserRequest != null ||
            showingGlobalSearch ||
            activeGlobalSearchTarget != null ||
            activePdfAnnotatorRequest != null

    fun clearAll() {
        activeFileBrowserRequest = null
        activeCiLogRequest = null
        activeOpsConsoleRequest = null
        activeNewSessionRequest = null
        showingUsageDetail = false
        activeFleetAdminRequest = null
        showingDeviceApproval = false
        activeImportTriageRequest = null
        activeWorktreeManagerRequest = null
        activeBrowserRequest = null
        showingGlobalSearch = false
        activeGlobalSearchTarget = null
        primaryNativeTerminalFocused = false
        primaryTextInputFocused = false
        wideShellKeyCommand = null
        activePdfAnnotatorRequest = null
        activePdfAnnotatorFromBridge = false
        pendingPdfReplacementRequest = null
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
    val nativeTerminalStore: NativeTerminalStore,
    val nativeBrowserStore: NativeBrowserStore,
    val nativeGlobalSearchStore: NativeGlobalSearchStore,
    val nativeNotesStore: NativeNotesBrowserStore,
    val nativeNotesTreePreferences: NativeNotesTreePreferences,
    val nativeStudyDeckStore: NativeStudyDeckStore,
    val nativeNoteEditorStore: NativeNoteEditorStore,
    val nativeAnnotationsStore: NativeAnnotationsStore,
    val pdfAnnotationService: PdfAnnotationService,
    val pdfAnnotationStoreRegistry: PdfAnnotationStoreRegistry,
    val nativeImportTriageStore: NativeImportTriageStore,
    val nativeDocWorkspacesStore: NativeDocWorkspacesStore,
    val nativeFileBrowserStore: NativeFileBrowserStore,
    val nativeCiLogStore: NativeCiLogStore,
    val nativeOpsConsoleStore: NativeOpsConsoleStore,
    val nativeDeviceApprovalStore: NativeDeviceApprovalStore,
    val nativeFleetAdminStore: NativeFleetAdminStore,
    val appLockManager: AppLockManager,
    val nativeSessionLauncherService: NativeSessionLauncherService,
    val nativeSessionLauncherStore: NativeSessionLauncherStore,
    val nativeMissionControlStore: NativeMissionControlStore,
    val nativeUsageStore: NativeUsageStore,
    val workspaceInspectorRegistry: WorkspaceInspectorStoreRegistry,
    val sessionTabStoreRegistry: SessionTabStoreRegistry,
    val nativeWorktreeManagerStore: NativeWorktreeManagerStore,
    val chatScrollMemory: TabletChatScrollMemory,
    val terminalMacroStore: TerminalMacroStore,
    val keepAwakeManager: KeepAwakeManager,
    val toastPresenter: ToastPresenter,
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

internal fun isNativeTerminalFullScreen(
    fastPathState: FastPathRouterState,
    layoutProfile: DeviceLayoutProfile,
): Boolean {
    if (!fastPathState.shouldShowNativeSurface ||
        fastPathState.isShowingMissionControl ||
        !fastPathState.shouldUseNativeTerminal ||
        fastPathState.selectedTarget !is FastPathTargetSelection.TerminalSession
    ) {
        return false
    }
    if (layoutProfile.isTabletopPosture) return true
    val isDualPane = layoutProfile.windowWidthDp >= 720 ||
        layoutProfile.layoutKind == DeviceLayoutKind.TABLET ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_OPEN ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_HALF_OPENED_BOOK
    return !isDualPane
}

internal fun isNativeTerminalFocusedNow(
    fastPathState: FastPathRouterState,
    terminalStore: NativeTerminalStore,
    isLocked: Boolean,
): Boolean = !isLocked &&
    fastPathState.shouldShowNativeSurface &&
    fastPathState.shouldUseNativeTerminal &&
    fastPathState.selectedTarget is FastPathTargetSelection.TerminalSession &&
    !terminalStore.currentState.isSelectionModeActive

/**
 * Resolves the live hardware keyboard focus target for the current window by combining
 * actual per-view focus state across the primary terminal, the workspace inspector's paired
 * terminal, inspector text inputs (e.g., Code Reader search), and the WebView terminal.
 */
internal fun resolveWindowHardwareKeyFocusTarget(
    isLocked: Boolean,
    fastPathState: FastPathRouterState,
    primaryTerminalStore: NativeTerminalStore,
    isPrimaryTerminalViewFocused: Boolean,
    inspectorHandle: WorkspaceInspectorWindowHandle?,
    isWebTerminalFocused: Boolean,
    isWideTabletShellActive: Boolean = false,
    isPrimaryTextInputFocused: Boolean = false,
): HardwareKeyFocusTarget {
    val selectedTarget = fastPathState.selectedTarget
    val hasPrimaryNativeTerminal = fastPathState.shouldShowNativeSurface &&
        fastPathState.shouldUseNativeTerminal &&
        selectedTarget is FastPathTargetSelection.TerminalSession
    val inspectorState = inspectorHandle?.inspectorStore?.currentState
    val isInspectorOpen = inspectorState?.isInspectorOpen == true
    val isInspectorTerminalTabActive = if (isInspectorOpen) {
        if (isWideTabletShellActive) {
            inspectorState.selectedTab == WorkspaceInspectorTab.TERMINAL
        } else if (selectedTarget != null) {
            val splitContext = buildWorkspaceSplitContext(selectedTarget)
            if (splitContext != null) {
                WorkspaceSplitLayoutCalculator.resolveTab(
                    preferred = inspectorState.selectedTab,
                    available = splitContext.availableTabs,
                ) == WorkspaceInspectorTab.TERMINAL
            } else {
                inspectorState.selectedTab == WorkspaceInspectorTab.TERMINAL
            }
        } else {
            false
        }
    } else {
        false
    }
    val pairedTerminalStore = inspectorHandle?.pairedTerminalStore
    return HardwareKeyRouterPolicy.resolveFocusTarget(
        isLocked = isLocked,
        isFastPathNativeSurface = fastPathState.shouldShowNativeSurface,
        hasPrimaryNativeTerminal = hasPrimaryNativeTerminal,
        isPrimaryTerminalSelectionMode = primaryTerminalStore.currentState.isSelectionModeActive,
        isPrimaryTerminalViewFocused = isPrimaryTerminalViewFocused,
        isInspectorOpen = isInspectorOpen,
        isInspectorTerminalTabActive = isInspectorTerminalTabActive,
        hasBoundPairedTerminal = inspectorState?.pairedTerminal != null,
        isPairedTerminalSelectionMode = pairedTerminalStore?.currentState?.isSelectionModeActive == true,
        isPairedTerminalViewFocused = inspectorState?.isPairedTerminalFocused == true,
        isInspectorTextInputFocused = inspectorState?.isInspectorTextInputFocused == true,
        isWebTerminalFocused = isWebTerminalFocused,
        isPrimaryTextInputFocused = isPrimaryTextInputFocused,
    )
}

/**
 * Routes closed-catalog hardware keyboard actions directly to [NativeTerminalStore]
 * when `NativeTerminalScreen` is focused (PA-407), keeping `RootShellScreen` lean.
 * Returns `null` when the shell should handle the action normally (e.g. LockApp, Switcher).
 */
internal fun dispatchHardwareActionToNativeTerminal(
    action: HardwareKeyAction,
    terminalStore: NativeTerminalStore,
): Boolean? = when (action) {
    is HardwareKeyAction.ForwardToWeb -> {
        val payload = action.payload
        val seq = payload.sequence
            ?: when {
                payload.key.equals("Escape", ignoreCase = true) -> "\u001B"
                payload.ctrlKey -> TerminalKeyEncoder.ctrlSequence(payload.key)?.let { c ->
                    if (payload.altKey) TerminalKeyEncoder.metaSequence(c) else c
                }
                payload.altKey && payload.key.length == 1 -> TerminalKeyEncoder.metaSequence(payload.key)
                else -> null
            }
        if (seq != null) terminalStore.sendInput(seq) else false
    }

    HardwareKeyAction.OpenCommandPalette -> {
        // Ctrl+K / Meta+K performs mode-preserving scrollback & visible screen clear inside PTY.
        terminalStore.clearScrollbackAndVisibleScreen()
        true
    }

    HardwareKeyAction.NavigateBack -> {
        // Ctrl+[ sends ESC (0x1B) inside an active terminal (vim/tmux).
        terminalStore.sendInput("\u001B")
    }

    else -> null
}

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
    nativeTerminalStore: NativeTerminalStore? = null,
): DiffViewerAskAgentDeliveryOutcome {
    val fastPathState = fastPathRouter.currentState
    val selected = fastPathState.selectedTarget
    if (!isLocked &&
        fastPathState.shouldShowNativeSurface &&
        selected is FastPathTargetSelection.TerminalSession &&
        selected.matchesDiffAskAgentPayload(payload) &&
        nativeTerminalStore != null
    ) {
        return if (nativeTerminalStore.insertSanitizedPromptReference(payload.promptText)) {
            DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer
        } else {
            DiffViewerAskAgentDeliveryOutcome.Unavailable(unavailableMessage)
        }
    }
    return when (
        val decision = FastPathAskAgentRouter.resolve(
            isLocked = isLocked,
            fastPathState = fastPathState,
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
}

internal fun wipeAllNativeStoresOnServerDeleted(services: RootShellOverlayServices) {
    ChatImageCache.wipeAll()
    ChatSandboxedRichRenderer.wipeAll()
    services.chatScrollMemory.clearAll()
    services.attentionInboxStore.handleServerDeleted()
    services.diffViewerStoreRegistry.handleServerDeleted()
    services.nativeChatStore.handleServerDeleted()
    services.nativeTerminalStore.handleServerDeleted()
    services.nativeBrowserStore.handleServerDeleted()
    services.nativeGlobalSearchStore.handleServerDeleted()
    services.nativeNotesStore.handleServerDeleted()
    services.nativeStudyDeckStore.handleServerDeleted()
    services.nativeNoteEditorStore.handleServerDeleted()
    services.nativeAnnotationsStore.handleServerDeleted()
    services.pdfAnnotationStoreRegistry.handleServerDeleted()
    services.nativeImportTriageStore.handleServerDeleted()
    services.nativeDocWorkspacesStore.handleServerDeleted()
    services.nativeFileBrowserStore.handleServerDeleted()
    services.nativeCiLogStore.handleServerDeleted()
    services.nativeOpsConsoleStore.handleServerDeleted()
    services.nativeDeviceApprovalStore.handleServerDeleted()
    services.nativeFleetAdminStore.handleServerDeleted()
    services.nativeSessionLauncherStore.handleServerDeleted()
    services.nativeMissionControlStore.handleServerDeleted()
    services.nativeUsageStore.handleServerDeleted()
    services.workspaceInspectorRegistry.handleServerDeleted()
    services.sessionTabStoreRegistry.wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.SERVER_DELETE)
    services.nativeWorktreeManagerStore.handleServerDeleted()
}

internal fun syncMissionControlStoresAuth(
    launcher: NativeSessionLauncherStore,
    mission: NativeMissionControlStore,
    usage: NativeUsageStore,
    authenticated: Boolean,
) {
    launcher.setAuthenticated(authenticated)
    mission.setAuthenticated(authenticated)
    usage.setAuthenticated(authenticated)
}

internal fun syncMissionControlStoresSwitched(
    launcher: NativeSessionLauncherStore,
    mission: NativeMissionControlStore,
    usage: NativeUsageStore,
) {
    launcher.handleServerSwitched()
    mission.handleServerSwitched()
    usage.handleServerSwitched()
}

internal fun syncMissionControlStoresLocked(
    launcher: NativeSessionLauncherStore,
    mission: NativeMissionControlStore,
    usage: NativeUsageStore,
    locked: Boolean,
) {
    launcher.setLocked(locked)
    mission.setLocked(locked)
    usage.setLocked(locked)
}

internal fun syncFleetAdminStoresAuth(
    deviceApproval: NativeDeviceApprovalStore,
    fleetAdmin: NativeFleetAdminStore,
    authenticated: Boolean,
) {
    deviceApproval.setAuthenticated(authenticated)
    fleetAdmin.setAuthenticated(authenticated)
}

internal fun syncFleetAdminStoresSwitched(
    deviceApproval: NativeDeviceApprovalStore,
    fleetAdmin: NativeFleetAdminStore,
) {
    deviceApproval.handleServerSwitched()
    fleetAdmin.handleServerSwitched()
}

internal fun syncFleetAdminStoresLocked(
    deviceApproval: NativeDeviceApprovalStore,
    fleetAdmin: NativeFleetAdminStore,
    locked: Boolean,
) {
    deviceApproval.setLocked(locked)
    fleetAdmin.setLocked(locked)
}

internal fun syncNotesDocsStoresAuth(
    editor: NativeNoteEditorStore,
    annotations: NativeAnnotationsStore,
    imports: NativeImportTriageStore,
    docs: NativeDocWorkspacesStore,
    authenticated: Boolean,
) {
    editor.setAuthenticated(authenticated)
    annotations.setAuthenticated(authenticated)
    imports.setAuthenticated(authenticated)
    docs.setAuthenticated(authenticated)
}

internal fun syncNotesDocsStoresSwitched(
    editor: NativeNoteEditorStore,
    annotations: NativeAnnotationsStore,
    imports: NativeImportTriageStore,
    docs: NativeDocWorkspacesStore,
) {
    editor.handleServerSwitched()
    annotations.handleServerSwitched()
    imports.handleServerSwitched()
    docs.handleServerSwitched()
}

internal fun syncNotesDocsStoresLocked(
    editor: NativeNoteEditorStore,
    annotations: NativeAnnotationsStore,
    imports: NativeImportTriageStore,
    docs: NativeDocWorkspacesStore,
    locked: Boolean,
) {
    editor.setLocked(locked)
    annotations.setLocked(locked)
    imports.setLocked(locked)
    docs.setLocked(locked)
}

internal fun syncWorkspaceStoresAuth(
    inspectorRegistry: WorkspaceInspectorStoreRegistry,
    worktrees: NativeWorktreeManagerStore,
    authenticated: Boolean,
) {
    inspectorRegistry.setAuthenticated(authenticated)
    worktrees.setAuthenticated(authenticated)
}

internal fun syncWorkspaceStoresSwitched(
    inspectorRegistry: WorkspaceInspectorStoreRegistry,
    worktrees: NativeWorktreeManagerStore,
) {
    inspectorRegistry.handleServerSwitched()
    worktrees.handleServerSwitched()
}

internal fun syncWorkspaceStoresLocked(
    inspectorRegistry: WorkspaceInspectorStoreRegistry,
    worktrees: NativeWorktreeManagerStore,
    locked: Boolean,
) {
    inspectorRegistry.setLocked(locked)
    worktrees.setLocked(locked)
}

@Composable
internal fun RootShellWebTerminalMacroBar(
    services: RootShellOverlayServices,
    currentUrl: String?,
    isTrackpadEnabled: Boolean,
    trackpadMode: TerminalTrackpadScrollMode,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    colorBadge: HostColorBadgeInfo?,
    showSummarizeAction: Boolean,
    controller: PocketWebViewController,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onShareRouteQr: () -> Unit,
    onSummarizeTerminalLog: () -> Unit,
    onToggleTrackpad: () -> Unit,
    onToggleTrackpadMode: () -> Unit,
    onOpenEditor: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val parsedTerminalSession = remember(currentUrl) {
        FileBrowserRouteParser.parseSessionFromUrl(currentUrl)
    }
    TerminalMacroBar(
        macroStore = services.terminalMacroStore,
        isTrackpadEnabled = isTrackpadEnabled,
        trackpadMode = trackpadMode,
        isLocked = isLocked,
        colorBadge = colorBadge,
        onOpenFileBrowser = parsedTerminalSession?.let { parsed ->
            {
                onOpenFileBrowser(
                    FileBrowserOpenRequest.forSession(
                        sessionId = parsed.sessionId,
                        hostId = parsed.hostId,
                        title = "Workspace Files",
                        transport = DiffViewerSessionTransport.TERMINAL,
                    ),
                )
            }
        },
        onShareRouteQr = onShareRouteQr,
        showSummarizeAction = showSummarizeAction,
        onSummarizeTerminalLog = onSummarizeTerminalLog,
        onToggleTrackpad = onToggleTrackpad,
        onToggleTrackpadMode = onToggleTrackpadMode,
        onTriggerMacro = { macro -> controller.dispatchNativeKey(macro.nativeKeyPayload) },
        onOpenEditor = { if (!isLockedLiveProvider()) onOpenEditor() },
        onHaptic = onHaptic,
    )
}

@Composable
internal fun RootShellTabletopDeckSlot(
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    currentUrl: String?,
    isDarkSurface: Boolean,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    isTerminalActive: Boolean,
    colorBadge: HostColorBadgeInfo?,
    canReturnToNativeHome: Boolean,
    showSummarizeAction: Boolean,
    trackpadMode: TerminalTrackpadScrollMode,
    controller: PocketWebViewController,
    tabletopNav: NativeTerminalTabletopNav,
    onShareRouteQr: () -> Unit,
    onSummarizeTerminalLog: () -> Unit,
    onToggleTrackpadMode: () -> Unit,
    onOpenEditor: () -> Unit,
    onOpenDiff: (DiffViewerOpenRequest) -> Unit,
    onExpandFullScreen: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val currentHash = currentUrl?.let { DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin) }
    val tabletopDiffReq = SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
    TabletopControlDeck(
        serverName = activeProfile.name,
        dockState = tabletopNav.dockState,
        isDarkSurface = isDarkSurface,
        isVoiceActive = tabletopNav.isVoiceActive,
        isLocked = isLocked,
        isTerminalActive = isTerminalActive,
        canOpenDiff = tabletopDiffReq != null,
        colorBadge = colorBadge,
        canReturnToNativeHome = canReturnToNativeHome,
        onReturnToNativeHome = { services.fastPathRouter.returnToNativeHome() },
        onShareRouteQr = onShareRouteQr,
        showSummarizeTerminalLog = showSummarizeAction,
        onSummarizeTerminalLog = onSummarizeTerminalLog,
        macroStore = services.terminalMacroStore,
        trackpadMode = trackpadMode,
        onToggleTrackpadMode = onToggleTrackpadMode,
        onEmitTrackpadStep = { step -> controller.dispatchNativeKey(step.nativeKeyPayload) },
        onTriggerMacro = { macro -> controller.dispatchNativeKey(macro.nativeKeyPayload) },
        onSendQuickKey = { payload -> controller.dispatchNativeKey(payload) },
        onOpenMacroEditor = { if (!isLockedLiveProvider()) onOpenEditor() },
        onOpenDiff = {
            if (!isLockedLiveProvider() && tabletopDiffReq != null) onOpenDiff(tabletopDiffReq)
        },
        onSelectTab = tabletopNav.onSelectTab,
        onOpenInbox = tabletopNav.onOpenInbox,
        onTriggerVoice = tabletopNav.onTriggerVoice,
        onOpenCommandPalette = tabletopNav.onOpenCommandPalette,
        onOpenServerSwitcher = tabletopNav.onOpenServerSwitcher,
        onQuickCapture = tabletopNav.onQuickCapture,
        onOpenAdjacentWindow = tabletopNav.onOpenAdjacentWindow,
        onExpandFullScreen = onExpandFullScreen,
        onHaptic = onHaptic,
        modifier = Modifier.fillMaxSize(),
    )
}

@Composable
internal fun RootShellNativeHomeSlot(
    activity: FragmentActivity,
    windowInstanceId: String,
    usesSessionTabPool: Boolean,
    tabStore: SessionTabStore?,
    inspectorHandle: WorkspaceInspectorWindowHandle,
    inspectorDiffStore: DiffViewerStore,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    fastPathState: FastPathRouterState,
    layoutProfile: DeviceLayoutProfile,
    isDesktopOrFreeform: Boolean,
    controller: PocketWebViewController,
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
    onOpenMacroEditor: () -> Unit,
    tabletopNav: NativeTerminalTabletopNav? = null,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val pooledStore = if (usesSessionTabPool) tabStore else null
    val selectedTarget = fastPathState.selectedTarget
    val effectiveChatStore = remember(pooledStore, selectedTarget?.id, services.nativeChatStore) {
        pooledStore?.resolveChatStore(selectedTarget, useTabPool = true) ?: services.nativeChatStore
    }
    val effectiveTerminalStore = remember(pooledStore, selectedTarget?.id, services.nativeTerminalStore) {
        pooledStore?.resolveTerminalStore(selectedTarget, useTabPool = true) ?: services.nativeTerminalStore
    }
    val effectiveNotesStore = remember(pooledStore, selectedTarget?.id, services.nativeNotesStore) {
        pooledStore?.resolveNotesStore(selectedTarget, useTabPool = true) ?: services.nativeNotesStore
    }
    val effectiveAnnotationsStore = remember(pooledStore, selectedTarget?.id, services.nativeAnnotationsStore) {
        pooledStore?.resolveAnnotationsStore(selectedTarget, useTabPool = true) ?: services.nativeAnnotationsStore
    }
    val effectiveDocWorkspacesStore = remember(pooledStore, selectedTarget?.id, services.nativeDocWorkspacesStore) {
        pooledStore?.resolveDocWorkspacesStore(selectedTarget, useTabPool = true) ?: services.nativeDocWorkspacesStore
    }

    // Keep the shared window tab pool synchronized while a tablet or foldable operates in compact
    // split-screen or folded posture so live streams, drafts, scroll positions, and PTY scrollback
    // survive fold <-> unfold and split-screen resize transitions (`PA-454`).
    LaunchedEffect(pooledStore, selectedTarget, isLocked) {
        if (pooledStore != null && !isLocked && selectedTarget != null && pooledStore.activeTarget != selectedTarget) {
            pooledStore.openPreview(selectedTarget)
        }
    }
    DisposableEffect(pooledStore, effectiveChatStore) {
        if (pooledStore != null) {
            effectiveChatStore.onRequiresFullView = { route ->
                services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                onOpenWebRoute(route, activeProfile)
            }
            effectiveChatStore.onApprovalHaptic = { style ->
                onHaptic(style)
            }
        }
        onDispose {
            if (pooledStore != null) {
                effectiveChatStore.onRequiresFullView = null
                effectiveChatStore.onApprovalHaptic = null
            }
        }
    }

    NativeHomeScreen(
        activity = activity,
        homeStore = services.nativeHomeStore,
        chatStore = effectiveChatStore,
        profile = activeProfile,
        selectedTarget = selectedTarget,
        layoutProfile = layoutProfile,
        isLocked = isLocked,
        audioFocusManager = services.audioFocusManager,
        onSelectTarget = { target: FastPathTargetSelection? ->
            if (pooledStore != null) {
                if (target != null && !isLockedLiveProvider()) {
                    pooledStore.openPreview(target)
                }
                if (target == null || !target.isTerminalSession) {
                    services.codeOpsState.primaryNativeTerminalFocused = false
                }
            } else {
                if (target == null || target.isNotesVault || target.isDocWorkspace || target.isTerminalSession) {
                    services.nativeChatStore.closeActiveTarget()
                }
                if (target == null || !target.isTerminalSession) {
                    services.codeOpsState.primaryNativeTerminalFocused = false
                    services.nativeTerminalStore.disconnectAndWipe()
                }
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
        notesStore = effectiveNotesStore,
        notesTreePreferences = services.nativeNotesTreePreferences,
        noteEditorStore = services.nativeNoteEditorStore,
        annotationsStore = effectiveAnnotationsStore,
        docWorkspacesStore = effectiveDocWorkspacesStore,
        quickLookTempStaging = services.quickLookTempStaging,
        cookieHeaderProvider = { origin ->
            services.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
        onOpenImportTriage = { vId, vName, hId ->
            if (AppLockPolicy.allowsImportTriagePresentation(isLocked = isLockedLiveProvider())) {
                services.codeOpsState.activeImportTriageRequest = ImportTriageOpenRequest(
                    vaultId = vId,
                    vaultName = vName,
                    hostId = hId,
                )
            }
        },
        onOpenPdfAnnotator = if (services.supportsNativeInk) {
            { req ->
                if (AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = isLockedLiveProvider())) {
                    services.codeOpsState.activePdfAnnotatorFromBridge = false
                    services.codeOpsState.activePdfAnnotatorRequest = req
                }
            }
        } else {
            null
        },
        onAskVaultAI = { vId, promptText, hId ->
            handleAskVaultAIFromNotes(
                activity = activity,
                services = services,
                activeProfile = activeProfile,
                vaultId = vId,
                promptText = promptText,
                hostId = hId,
                isLockedLiveProvider = isLockedLiveProvider,
                windowInstanceId = if (pooledStore != null) windowInstanceId else null,
            )
        },
        terminalStore = effectiveTerminalStore,
        missionControlStore = services.nativeMissionControlStore,
        usageStore = services.nativeUsageStore,
        isShowingMissionControl = fastPathState.isShowingMissionControl,
        onOpenMissionControl = {
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsMissionControlPresentation(isLocked = false)
            ) {
                services.fastPathRouter.openMissionControl()
            }
        },
        onCloseMissionControl = {
            services.fastPathRouter.closeMissionControl()
        },
        onOpenNewSession = { kind, hostId, prefillCwd ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsSessionLauncherPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
                    kind = kind,
                    hostId = hostId,
                    prefillCwd = prefillCwd,
                )
            }
        },
        onOpenUsageDetail = {
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsUsagePresentation(isLocked = false)
            ) {
                services.codeOpsState.showingUsageDetail = true
            }
        },
        macroStore = services.terminalMacroStore,
        keepAwakeManager = services.keepAwakeManager,
        isNativeTerminalEnabled = fastPathState.shouldUseNativeTerminal,
        tabletopNav = tabletopNav,
        onOpenMacroEditor = onOpenMacroEditor,
        onSummarizeTerminalLog = { text ->
            val lockedNow = isLockedLiveProvider()
            val mgr = services.onDeviceSummaryManager
            if (mgr != null && mgr.current.shouldShowAction(lockedNow)) {
                onShowOnDeviceSummary()
                mgr.summarize(
                    rawText = text,
                    kind = OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
                    sourceTitle = "Terminal Output",
                    isLocked = lockedNow,
                )
            }
        },
        onShowToast = { toast ->
            services.toastPresenter.show(toast, isLocked = isLockedLiveProvider())
        },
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
        workspaceInspectorHandle = inspectorHandle,
        inspectorDiffStore = inspectorDiffStore,
        sessionLauncherService = services.nativeSessionLauncherService,
        isDesktopOrFreeform = isDesktopOrFreeform,
        onAskAgent = { payload ->
            deliverAskAgentPayload(
                isLocked = isLockedLiveProvider(),
                activeProfile = activeProfile,
                fastPathRouter = services.fastPathRouter,
                nativeChatStore = effectiveChatStore,
                nativeHomeStore = services.nativeHomeStore,
                controller = controller,
                payload = payload,
                unavailableMessage = "Open the matching coding session or terminal to pre-fill Ask Agent.",
                nativeTerminalStore = effectiveTerminalStore,
            )
        },
        onOpenWorktreeManager = { hId, focusedCwd ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeWorktreeManagerRequest = WorktreeManagerOpenRequest(
                    hostId = hId,
                    focusedProjectCwd = focusedCwd,
                )
            }
        },
        onOpenBrowser = { req ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsNativeBrowserPresentation(isLocked = false)
            ) {
                services.codeOpsState.activeBrowserRequest = req
            }
        },
        onOpenGlobalSearch = { initialQuery ->
            if (!isLockedLiveProvider() &&
                AppLockPolicy.allowsGlobalSearchPresentation(isLocked = false)
            ) {
                val trimmed = initialQuery?.trim().orEmpty()
                if (trimmed.isNotEmpty()) {
                    services.nativeGlobalSearchStore.setQuery(trimmed)
                }
                services.codeOpsState.showingGlobalSearch = true
            }
        },
        onPrimaryTerminalFocusChanged = { focused ->
            services.codeOpsState.primaryNativeTerminalFocused = focused
        },
        isManagedByTabPool = pooledStore != null,
        scrollMemory = if (pooledStore != null) services.chatScrollMemory else null,
        shouldKeepChatStreamOnDisappear = if (pooledStore != null) {
            { tabId ->
                pooledStore.currentState.isConnected(tabId) &&
                    !isLockedLiveProvider() &&
                    services.fastPathRouter.currentState.shouldShowNativeSurface
            }
        } else {
            null
        },
        shouldKeepTerminalConnectionOnDisappear = if (pooledStore != null) {
            { tabId ->
                pooledStore.currentState.isConnected(tabId) &&
                    !isLockedLiveProvider() &&
                    services.fastPathRouter.currentState.shouldShowNativeSurface
            }
        } else {
            null
        },
        onChatDraftDidBecomeNonEmpty = if (pooledStore != null) {
            { tabId -> pooledStore.pinPreviewTab(tabId) }
        } else {
            null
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
    val hasOverlayAboveGlobalSearchTarget = showingAttentionInbox ||
        showingCommandPalette ||
        showingOfflineReader ||
        activeFlashcardStudyRequest != null ||
        activeDiffViewerRequest != null ||
        services.codeOpsState.activeFileBrowserRequest != null ||
        services.codeOpsState.activeCiLogRequest != null ||
        services.codeOpsState.activeOpsConsoleRequest != null ||
        services.codeOpsState.activeNewSessionRequest != null ||
        services.codeOpsState.showingUsageDetail ||
        services.codeOpsState.activeFleetAdminRequest != null ||
        services.codeOpsState.showingDeviceApproval ||
        services.codeOpsState.activeImportTriageRequest != null ||
        services.codeOpsState.activeWorktreeManagerRequest != null ||
        showingMacroEditor ||
        services.chromeStore.isVoiceModePresented ||
        showingShortcutHud ||
        showingDiagnostics ||
        activeRouteHandoffPayload != null ||
        showingOnDeviceSummary ||
        services.codeOpsState.activeBrowserRequest != null ||
        services.codeOpsState.showingGlobalSearch

    // Compose search-opened chat/note targets BEFORE DiffViewer, FileBrowser, Import Triage,
    // Flashcards, and Shared Browser so actions launched from a search result render on top
    // and receive Back presses first when Fast-Path is disabled.
    if (activeProfile != null &&
        AppLockPolicy.allowsGlobalSearchPresentation(isLocked = isLocked)
    ) {
        RootShellGlobalSearchTargetOverlay(
            services = services,
            activeProfile = activeProfile,
            isOnline = isOnline,
            isLocked = isLocked,
            isLockedLiveProvider = isLockedLiveProvider,
            hasOverlayAboveTarget = hasOverlayAboveGlobalSearchTarget,
            onSetDiffViewerRequest = onSetDiffViewerRequest,
            onOpenFileBrowser = onOpenFileBrowser,
            onStartFlashcardStudy = onStartFlashcardStudy,
            onDispatchResolvedRoute = onDispatchResolvedRoute,
            onHaptic = onHaptic,
        )
    }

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
            onOpenDeviceApproval = {
                if (AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLockedLiveProvider())) {
                    onDismissAttentionInbox()
                    services.codeOpsState.showingDeviceApproval = true
                }
            },
            onOpenBrowser = { req ->
                if (AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLockedLiveProvider())) {
                    onDismissAttentionInbox()
                    services.codeOpsState.activeBrowserRequest = req
                }
            },
            onOpenImportTriage = {
                if (AppLockPolicy.allowsImportTriagePresentation(isLocked = isLockedLiveProvider())) {
                    val activeVault = services.nativeNotesStore.currentState.activeVault
                    val firstHomeVault = services.nativeHomeStore.currentState.vaults.firstOrNull()
                    val vId = activeVault?.vaultId ?: firstHomeVault?.vaultId
                    val vName = activeVault?.name ?: firstHomeVault?.name
                    val hId = activeVault?.hostId ?: firstHomeVault?.hostId
                    if (vId != null && vName != null) {
                        onDismissAttentionInbox()
                        services.codeOpsState.activeImportTriageRequest = ImportTriageOpenRequest(
                            vaultId = vId,
                            vaultName = vName,
                            hostId = hId,
                        )
                    } else {
                        services.toastPresenter.show(
                            NativeToastPayload(
                                kind = NativeToastKind.INFO,
                                message = "No Notes vault available for import triage.",
                            ),
                            isLocked = isLockedLiveProvider(),
                        )
                    }
                }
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
        val activeWindowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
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
            nativeChatStore = activeWindowTabStore?.activeChatStore ?: services.nativeChatStore,
            nativeTerminalStore = activeWindowTabStore?.activeTerminalStore ?: services.nativeTerminalStore,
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

        RootShellMissionControlOverlays(
            windowInstanceId = windowInstanceId,
            services = services,
            activeProfile = activeProfile,
            isLocked = isLocked,
            isLockedLiveProvider = isLockedLiveProvider,
            fastPathState = fastPathState,
            onOpenWebRoute = { hashRoute, prof ->
                onDispatchResolvedRoute(hashRoute, null, false, prof)
            },
            coroutineScope = coroutineScope,
            onHaptic = onHaptic,
        )

        RootShellFleetAdminOverlays(
            services = services,
            activeProfile = activeProfile,
            isLocked = isLocked,
            isLockedLiveProvider = isLockedLiveProvider,
            onHaptic = onHaptic,
        )

        val triageReq = services.codeOpsState.activeImportTriageRequest
        if (triageReq != null && AppLockPolicy.allowsImportTriagePresentation(isLocked = isLocked)) {
            NativeImportTriageScreen(
                store = services.nativeImportTriageStore,
                request = triageReq,
                profile = activeProfile,
                isLocked = isLocked,
                onHaptic = onHaptic,
                onDismiss = { services.codeOpsState.activeImportTriageRequest = null },
            )
        }

        val pdfReq = services.codeOpsState.activePdfAnnotatorRequest
        if (pdfReq != null && AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = isLocked)) {
            androidx.compose.runtime.key(pdfReq.requestId) {
                NativePdfAnnotatorScreen(
                    request = pdfReq,
                    profile = activeProfile,
                    service = services.pdfAnnotationService,
                    storeRegistry = services.pdfAnnotationStoreRegistry,
                    isLocked = isLocked,
                    onClose = { payload ->
                        val fromBridge = services.codeOpsState.activePdfAnnotatorFromBridge
                        if (services.codeOpsState.activePdfAnnotatorRequest?.requestId == pdfReq.requestId) {
                            services.codeOpsState.activePdfAnnotatorRequest = null
                            services.codeOpsState.activePdfAnnotatorFromBridge = false
                            services.codeOpsState.pendingPdfReplacementRequest = null
                        }
                        if (fromBridge) {
                            controller.dispatchNativePdfAnnotatorResult(payload)
                        }
                    },
                    onOpenFullWeb = { hashRoute ->
                        services.fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                        onDispatchResolvedRoute(hashRoute, null, false, activeProfile)
                    },
                    onUnauthorized = { services.fastPathRouter.handleUnauthorizedHandoff() },
                    pendingReplacementRequest = services.codeOpsState.pendingPdfReplacementRequest,
                    onReplacementHandled = { accepted, replacement ->
                        services.codeOpsState.pendingPdfReplacementRequest = null
                        if (accepted) {
                            services.codeOpsState.activePdfAnnotatorFromBridge = false
                            services.codeOpsState.activePdfAnnotatorRequest = replacement
                        }
                    },
                    onHaptic = onHaptic,
                )
            }
        }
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

    val browserReq = services.codeOpsState.activeBrowserRequest
    if (browserReq != null &&
        activeProfile != null &&
        AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLocked)
    ) {
        NativeBrowserScreen(
            browserStore = services.nativeBrowserStore,
            profile = activeProfile,
            request = browserReq,
            isLocked = isLocked,
            isAppLockEnabled = isAppLockEnabled,
            onOpenFullWebView = { hashRoute ->
                val needsAuth = services.nativeBrowserStore.currentState.requiresWebLogin
                services.codeOpsState.activeBrowserRequest = null
                services.nativeBrowserStore.disconnectAndWipe()
                if (!needsAuth) {
                    services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                }
                onDispatchResolvedRoute(hashRoute, null, false, activeProfile)
            },
            onHelpResolved = { helpId, outcome ->
                services.nativeChatStore.markBrowserHelpResolvedLocally(helpId, outcome)
                services.sessionTabStoreRegistry.markBrowserHelpResolvedLocally(helpId, outcome)
                services.attentionInboxStore.removeBrowserHelpLocally(helpId, browserReq.browserId)
                coroutineScope.launch {
                    services.nativeHomeStore.refresh(profile = activeProfile)
                    services.attentionInboxStore.refresh(
                        profile = activeProfile,
                        activeHostId = services.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                    )
                }
            },
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.activeBrowserRequest = null
                services.nativeBrowserStore.disconnectAndWipe()
            },
            modifier = Modifier.fillMaxSize(),
        )
    }

    if (activeProfile != null &&
        AppLockPolicy.allowsGlobalSearchPresentation(isLocked = isLocked)
    ) {
        RootShellGlobalSearchScreenOverlay(
            windowInstanceId = windowInstanceId,
            services = services,
            activeProfile = activeProfile,
            fastPathState = fastPathState,
            isLocked = isLocked,
            isLockedLiveProvider = isLockedLiveProvider,
            onDispatchResolvedRoute = onDispatchResolvedRoute,
            onHaptic = onHaptic,
        )
    }
}

@Composable
private fun RootShellGlobalSearchTargetOverlay(
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    isOnline: Boolean,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    hasOverlayAboveTarget: Boolean,
    onSetDiffViewerRequest: (DiffViewerOpenRequest?) -> Unit,
    onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    onStartFlashcardStudy: (String?, String, String?, String?) -> Unit,
    onDispatchResolvedRoute: (String, DeepLinkAction?, Boolean, ServerProfile?) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val hostActivity = LocalContext.current as? FragmentActivity
    val searchTarget = services.codeOpsState.activeGlobalSearchTarget
    if (searchTarget != null && !isLocked) {
        Surface(
            color = PocketColors.Background,
            tonalElevation = 0.dp,
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .testTag("globalSearch.targetOverlay"),
        ) {
            if (searchTarget is FastPathTargetSelection.NotesVault) {
                BackHandler(enabled = !hasOverlayAboveTarget) {
                    services.codeOpsState.activeGlobalSearchTarget = null
                    services.nativeNotesStore.closeActiveDocument()
                }
                NativeNotesBrowserScreen(
                    notesStore = services.nativeNotesStore,
                    captureQueueCoordinator = services.captureQueueCoordinator,
                    profile = activeProfile,
                    vaultId = searchTarget.vaultId,
                    vaultName = searchTarget.name,
                    hostId = searchTarget.hostId,
                    initialNotePath = searchTarget.initialNotePath,
                    isOnline = isOnline,
                    isLocked = isLocked,
                    treePreferences = services.nativeNotesTreePreferences,
                    showBackButton = true,
                    audioFocusManager = services.audioFocusManager,
                    onBack = {
                        services.codeOpsState.activeGlobalSearchTarget = null
                        services.nativeNotesStore.closeActiveDocument()
                    },
                    onOpenFullWebView = { hash ->
                        services.codeOpsState.activeGlobalSearchTarget = null
                        services.nativeNotesStore.closeActiveDocument()
                        services.fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                        onDispatchResolvedRoute(hash, null, false, activeProfile)
                    },
                    onStartFlashcardStudy = { vId, vName, hId, fPath ->
                        onStartFlashcardStudy(vId, vName, hId, fPath)
                    },
                    editorStore = services.nativeNoteEditorStore,
                    annotationsStore = services.nativeAnnotationsStore,
                    onOpenImportTriage = { vId, vName, hId ->
                        if (AppLockPolicy.allowsImportTriagePresentation(isLocked = isLockedLiveProvider())) {
                            services.codeOpsState.activeImportTriageRequest = ImportTriageOpenRequest(
                                vaultId = vId,
                                vaultName = vName,
                                hostId = hId,
                            )
                        }
                    },
                    onOpenPdfAnnotator = if (services.supportsNativeInk) {
                        { req ->
                            if (AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = isLockedLiveProvider())) {
                                services.codeOpsState.activePdfAnnotatorFromBridge = false
                                services.codeOpsState.activePdfAnnotatorRequest = req
                            }
                        }
                    } else {
                        null
                    },
                    quickLookTempStaging = services.quickLookTempStaging,
                    cookieHeaderProvider = { origin ->
                        services.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                    },
                    onResumeDraftTarget = { vId, vName, hId, nPath ->
                        services.nativeNotesStore.bumpOpenNoteRequestNonce()
                        services.codeOpsState.activeGlobalSearchTarget = FastPathTargetSelection.NotesVault(
                            vaultId = vId,
                            hostId = hId,
                            name = vName,
                            initialNotePath = nPath,
                        )
                    },
                    onHaptic = onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            } else if (hostActivity != null) {
                BackHandler(enabled = !hasOverlayAboveTarget) {
                    services.codeOpsState.activeGlobalSearchTarget = null
                    services.nativeChatStore.closeActiveTarget()
                }
                NativeChatScreen(
                    activity = hostActivity,
                    chatStore = services.nativeChatStore,
                    target = searchTarget,
                    profile = activeProfile,
                    isLocked = isLocked,
                    showBackButton = true,
                    audioFocusManager = services.audioFocusManager,
                    onBack = {
                        services.codeOpsState.activeGlobalSearchTarget = null
                        services.nativeChatStore.closeActiveTarget()
                    },
                    onOpenFullWebView = { hash ->
                        services.codeOpsState.activeGlobalSearchTarget = null
                        services.nativeChatStore.closeActiveTarget()
                        services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                        onDispatchResolvedRoute(hash, null, false, activeProfile)
                    },
                    onOpenDiffViewer = { req ->
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLockedLiveProvider())) {
                            onSetDiffViewerRequest(req)
                        }
                    },
                    onOpenFileBrowser = onOpenFileBrowser,
                    onOpenBrowser = { req ->
                        if (AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLockedLiveProvider())) {
                            services.codeOpsState.activeBrowserRequest = req
                        }
                    },
                    onOpenVoiceMode = {
                        onDispatchResolvedRoute(
                            searchTarget.fullWebHashRoute,
                            DeepLinkAction.VOICE_MODE,
                            false,
                            activeProfile,
                        )
                    },
                    onRequestLiveTextOcr = {
                        services.toastPresenter.show(
                            NativeToastPayload(
                                kind = NativeToastKind.INFO,
                                message = "Enable Native Fast-Path or open Full Web View for Live Text OCR.",
                            ),
                            isLocked = isLockedLiveProvider(),
                        )
                    },
                    onSessionResumed = { resumed ->
                        services.codeOpsState.activeGlobalSearchTarget = resumed
                    },
                    cookieHeaderProvider = { origin ->
                        services.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                    },
                    quickLookTempStaging = services.quickLookTempStaging,
                    usageProviders = services.nativeUsageStore.currentState.providers,
                    onHaptic = onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}

@Composable
private fun RootShellGlobalSearchScreenOverlay(
    windowInstanceId: String,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    fastPathState: FastPathRouterState,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    onDispatchResolvedRoute: (String, DeepLinkAction?, Boolean, ServerProfile?) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val hostActivity = LocalContext.current as? FragmentActivity
    val homeSnapshot by services.nativeHomeStore.state.collectAsState()
    val knownVaultNames = remember(homeSnapshot.vaults) {
        homeSnapshot.vaults.map { it.name }
    }

    if (services.codeOpsState.showingGlobalSearch && !isLocked) {
        NativeGlobalSearchScreen(
            searchStore = services.nativeGlobalSearchStore,
            profile = activeProfile,
            isLocked = isLocked,
            knownHosts = homeSnapshot.hosts,
            knownVaultNames = knownVaultNames,
            onSelectTranscriptHit = { hit ->
                if (isLockedLiveProvider() ||
                    !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = false)
                ) {
                    services.codeOpsState.showingGlobalSearch = false
                    services.nativeGlobalSearchStore.clearAll()
                    return@NativeGlobalSearchScreen
                }
                val knownSkipApprovals = if (hit.isPlannerChat) {
                    homeSnapshot.plannerChats.firstOrNull { chat ->
                        chat.chatId == hit.plannerChatId && chat.hostId == hit.hostId
                    }?.skipToolApprovalsEnabled == true
                } else {
                    homeSnapshot.sessions.firstOrNull { session ->
                        session.sessionId == hit.sessionId && session.hostId == hit.hostId
                    }?.skipPermissionsEnabled == true
                }
                val target = hit.resolveNativeTarget(skipApprovalsEnabled = knownSkipApprovals)
                if (target == null) {
                    services.codeOpsState.showingGlobalSearch = false
                    services.nativeGlobalSearchStore.clearAll()
                    services.fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                    onDispatchResolvedRoute(hit.fullWebHashRoute(), null, false, activeProfile)
                    return@NativeGlobalSearchScreen
                }
                services.nativeChatStore.requestJumpToTurn(
                    profileId = activeProfile.id,
                    targetId = target.id,
                    turnIndex = hit.turnIndex,
                    eventId = hit.eventId,
                )
                services.sessionTabStoreRegistry.getStore(windowInstanceId)?.requestJumpToTurn(
                    profileId = activeProfile.id,
                    targetId = target.id,
                    turnIndex = hit.turnIndex,
                    eventId = hit.eventId,
                )
                services.codeOpsState.showingGlobalSearch = false
                services.nativeGlobalSearchStore.clearAll()
                if (fastPathState.isFastPathEnabled) {
                    services.codeOpsState.activeGlobalSearchTarget = null
                    services.nativeTerminalStore.disconnectAndWipe()
                    services.fastPathRouter.returnToNativeHome()
                    services.fastPathRouter.selectNativeTarget(target)
                } else if (hostActivity != null) {
                    services.codeOpsState.activeGlobalSearchTarget = target
                } else {
                    onDispatchResolvedRoute(hit.fullWebHashRoute(), null, false, activeProfile)
                }
            },
            onSelectNoteHit = { hit ->
                if (isLockedLiveProvider() ||
                    !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = false)
                ) {
                    services.codeOpsState.showingGlobalSearch = false
                    services.nativeGlobalSearchStore.clearAll()
                    return@NativeGlobalSearchScreen
                }
                val target = hit.resolveNativeTarget()
                if (target == null) {
                    services.codeOpsState.showingGlobalSearch = false
                    services.nativeGlobalSearchStore.clearAll()
                    services.fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                    onDispatchResolvedRoute(hit.fullWebHashRoute(), null, false, activeProfile)
                    return@NativeGlobalSearchScreen
                }
                services.nativeNotesStore.bumpOpenNoteRequestNonce()
                val windowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
                windowTabStore?.notesStore(target.id)?.bumpOpenNoteRequestNonce()
                services.codeOpsState.showingGlobalSearch = false
                services.nativeGlobalSearchStore.clearAll()
                if (fastPathState.isFastPathEnabled) {
                    services.codeOpsState.activeGlobalSearchTarget = null
                    if (windowTabStore == null) {
                        services.nativeChatStore.closeActiveTarget()
                        services.nativeTerminalStore.disconnectAndWipe()
                    } else {
                        windowTabStore.openPermanent(target)
                    }
                    services.fastPathRouter.returnToNativeHome()
                    services.fastPathRouter.selectNativeTarget(target)
                } else {
                    services.codeOpsState.activeGlobalSearchTarget = target
                }
            },
            onOpenFullWebView = { hashRoute, reason ->
                services.codeOpsState.showingGlobalSearch = false
                services.codeOpsState.activeGlobalSearchTarget = null
                services.nativeGlobalSearchStore.clearAll()
                services.fastPathRouter.handoffToWebView(reason)
                onDispatchResolvedRoute(hashRoute, null, false, activeProfile)
            },
            onDismiss = {
                services.codeOpsState.showingGlobalSearch = false
                services.nativeGlobalSearchStore.clearAll()
            },
            onHaptic = onHaptic,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

@Composable
private fun RootShellMissionControlOverlays(
    windowInstanceId: String,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    fastPathState: FastPathRouterState,
    onOpenWebRoute: (hashRoute: String, profile: ServerProfile) -> Unit,
    coroutineScope: CoroutineScope,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val homeSnapshot by services.nativeHomeStore.state.collectAsState()
    val chatSnapshot by services.nativeChatStore.state.collectAsState()

    val launchReq = services.codeOpsState.activeNewSessionRequest
    if (launchReq != null && AppLockPolicy.allowsSessionLauncherPresentation(isLocked = isLocked)) {
        NativeNewSessionSheet(
            store = services.nativeSessionLauncherStore,
            profile = activeProfile,
            initialKind = launchReq.kind,
            initialHostId = launchReq.hostId,
            prefillCwd = launchReq.prefillCwd,
            knownHosts = homeSnapshot.hosts,
            isLocked = isLocked,
            onCreated = { result: NativeSessionLaunchResult ->
                services.codeOpsState.activeNewSessionRequest = null
                services.nativeSessionLauncherStore.clearAll()
                if (isLockedLiveProvider()) return@NativeNewSessionSheet

                when (val dest = result.destination(useNativeTerminal = fastPathState.shouldUseNativeTerminal)) {
                    is NativeSessionLaunchDestination.NativeChat -> {
                        val windowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
                        if (windowTabStore == null) {
                            services.nativeTerminalStore.disconnectAndWipe()
                        }
                        val launchPrompt = dest.initialPrompt
                        if (!launchPrompt.isNullOrEmpty()) {
                            services.nativeChatStore.queueInitialPromptForLaunch(
                                prompt = launchPrompt,
                                profileId = activeProfile.id,
                                targetId = dest.target.id,
                            )
                            windowTabStore?.queueInitialPromptForLaunch(
                                text = launchPrompt,
                                profileId = activeProfile.id,
                                targetId = dest.target.id,
                            )
                        }
                        windowTabStore?.openPermanent(dest.target)
                        services.fastPathRouter.selectNativeTarget(dest.target)
                    }

                    is NativeSessionLaunchDestination.NativeTerminal -> {
                        val windowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
                        if (windowTabStore == null) {
                            services.nativeChatStore.closeActiveTarget()
                        }
                        windowTabStore?.openPermanent(dest.target)
                        services.fastPathRouter.selectNativeTarget(dest.target)
                    }

                    is NativeSessionLaunchDestination.WebView -> {
                        services.fastPathRouter.handoffToWebView(dest.reason)
                        onOpenWebRoute(dest.hashRoute, activeProfile)
                    }
                }

                coroutineScope.launch {
                    services.nativeHomeStore.refresh(profile = activeProfile)
                    if (services.fastPathRouter.currentState.isShowingMissionControl) {
                        services.nativeMissionControlStore.refresh(
                            profile = activeProfile,
                            knownHosts = services.nativeHomeStore.currentState.hosts,
                            silent = true,
                        )
                    }
                }
            },
            onOpenWebCompose = { route ->
                services.codeOpsState.activeNewSessionRequest = null
                services.nativeSessionLauncherStore.clearAll()
                services.fastPathRouter.handoffToWebView(WebViewHandoffReason.COMPOSE)
                onOpenWebRoute(route, activeProfile)
            },
            onOpenWorktreeManager = { hId, focusedCwd ->
                if (!isLockedLiveProvider() &&
                    AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = false)
                ) {
                    services.codeOpsState.activeNewSessionRequest = null
                    services.nativeSessionLauncherStore.clearAll()
                    services.codeOpsState.activeWorktreeManagerRequest = WorktreeManagerOpenRequest(
                        hostId = hId,
                        focusedProjectCwd = focusedCwd,
                    )
                }
            },
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.activeNewSessionRequest = null
                services.nativeSessionLauncherStore.clearAll()
            },
        )
    }

    if (services.codeOpsState.showingUsageDetail && AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
        NativeUsageDetailSheet(
            usageStore = services.nativeUsageStore,
            profile = activeProfile,
            knownHosts = homeSnapshot.hosts,
            observedSessionSpend = chatSnapshot.observedSessionSpend,
            isLocked = isLocked,
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.showingUsageDetail = false
            },
        )
    }

    val worktreeReq = services.codeOpsState.activeWorktreeManagerRequest
    if (worktreeReq != null && AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
        NativeWorktreeManagerScreen(
            store = services.nativeWorktreeManagerStore,
            profile = activeProfile,
            hostId = worktreeReq.hostId,
            focusedProjectCwd = worktreeReq.focusedProjectCwd,
            knownHosts = homeSnapshot.hosts,
            isLocked = isLocked,
            onOpenSession = { target ->
                services.codeOpsState.activeWorktreeManagerRequest = null
                if (!isLockedLiveProvider()) {
                    val windowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
                    if (windowTabStore != null) {
                        windowTabStore.openPermanent(target)
                    } else if (target.isTerminalSession) {
                        services.nativeChatStore.closeActiveTarget()
                    } else {
                        services.nativeTerminalStore.disconnectAndWipe()
                    }
                    services.fastPathRouter.selectNativeTarget(target)
                }
            },
            onCreatedAndLaunched = { result ->
                services.codeOpsState.activeWorktreeManagerRequest = null
                if (isLockedLiveProvider()) return@NativeWorktreeManagerScreen
                val windowTabStore = services.sessionTabStoreRegistry.getStore(windowInstanceId)
                when (val dest = result.destination(useNativeTerminal = fastPathState.shouldUseNativeTerminal)) {
                    is NativeSessionLaunchDestination.NativeChat -> {
                        if (windowTabStore != null) {
                            windowTabStore.openPermanent(dest.target)
                        } else {
                            services.nativeTerminalStore.disconnectAndWipe()
                        }
                        services.fastPathRouter.selectNativeTarget(dest.target)
                    }

                    is NativeSessionLaunchDestination.NativeTerminal -> {
                        if (windowTabStore != null) {
                            windowTabStore.openPermanent(dest.target)
                        } else {
                            services.nativeChatStore.closeActiveTarget()
                        }
                        services.fastPathRouter.selectNativeTarget(dest.target)
                    }

                    is NativeSessionLaunchDestination.WebView -> {
                        services.fastPathRouter.handoffToWebView(dest.reason)
                        onOpenWebRoute(dest.hashRoute, activeProfile)
                    }
                }
                coroutineScope.launch {
                    services.nativeHomeStore.refresh(profile = activeProfile)
                }
            },
            onLaunchNewSessionInWorktree = { cwd, hId ->
                services.codeOpsState.activeWorktreeManagerRequest = null
                if (!isLockedLiveProvider() &&
                    AppLockPolicy.allowsSessionLauncherPresentation(isLocked = false)
                ) {
                    services.codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
                        kind = NativeSessionLaunchKind.CODING_SESSION,
                        hostId = hId,
                        prefillCwd = cwd,
                    )
                }
            },
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.activeWorktreeManagerRequest = null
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
    nativeTerminalStore: NativeTerminalStore,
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
                    nativeTerminalStore = nativeTerminalStore,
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
                    nativeTerminalStore = nativeTerminalStore,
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

@Composable
internal fun RootShellFleetAdminOverlays(
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    isLocked: Boolean,
    isLockedLiveProvider: () -> Boolean,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val fleetReq = services.codeOpsState.activeFleetAdminRequest
    if (fleetReq != null && AppLockPolicy.allowsFleetAdminPresentation(isLocked = isLocked)) {
        NativeFleetAdminScreen(
            adminStore = services.nativeFleetAdminStore,
            profile = activeProfile,
            initialHostId = fleetReq.initialHostId,
            initialTab = fleetReq.initialTab,
            isLocked = isLocked,
            onOpenDeviceApproval = {
                if (AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLockedLiveProvider())) {
                    services.codeOpsState.showingDeviceApproval = true
                }
            },
            onRequestSignIn = {
                services.codeOpsState.activeFleetAdminRequest = null
                services.codeOpsState.showingDeviceApproval = false
                services.fastPathRouter.handleUnauthorizedHandoff()
            },
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.activeFleetAdminRequest = null
            },
        )
    }

    if (services.codeOpsState.showingDeviceApproval &&
        AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked)
    ) {
        val appLockUiState by services.appLockManager.uiState.collectAsState()
        NativeDeviceApprovalScreen(
            approvalStore = services.nativeDeviceApprovalStore,
            profile = activeProfile,
            isLocked = isLocked,
            authDisplayName = appLockUiState.authDisplayName,
            onRefreshAuthAvailability = { services.appLockManager.refreshAvailability() },
            onRequestSignIn = {
                services.codeOpsState.showingDeviceApproval = false
                services.codeOpsState.activeFleetAdminRequest = null
                services.fastPathRouter.handleUnauthorizedHandoff()
            },
            onHaptic = onHaptic,
            onDismiss = {
                services.codeOpsState.showingDeviceApproval = false
            },
        )
    }
}

internal fun handleAskVaultAIFromNotes(
    activity: FragmentActivity,
    services: RootShellOverlayServices,
    activeProfile: ServerProfile,
    vaultId: String,
    promptText: String,
    hostId: String?,
    isLockedLiveProvider: () -> Boolean,
    windowInstanceId: String? = null,
) {
    val lockedNow = isLockedLiveProvider()
    if (!AppLockPolicy.allowsAnnotationsPresentation(isLocked = lockedNow) ||
        !AppLockPolicy.allowsFastPathPresentation(isLocked = lockedNow)
    ) {
        return
    }
    val chats = services.nativeHomeStore.currentState.plannerChats
    val matching = chats.firstOrNull {
        NativeAnnotationsAskAIFormatter.matchesVaultChat(
            chatHostId = it.hostId,
            chatWorkspaceId = it.workspaceId,
            targetHostId = hostId,
            targetVaultId = vaultId,
        )
    }
    if (matching != null) {
        val target = FastPathTargetSelection.PlannerChat(
            chatId = matching.chatId,
            hostId = matching.hostId,
            title = matching.title.orEmpty(),
            workspaceName = matching.workspaceName,
            skipToolApprovalsEnabled = matching.skipToolApprovalsEnabled,
        )
        services.nativeChatStore.prefillDraftInMemory(
            text = promptText,
            profileId = activeProfile.id,
            targetId = target.id,
        )
        if (windowInstanceId != null) {
            services.sessionTabStoreRegistry.getStore(windowInstanceId)?.let { tabStore ->
                tabStore.prefillDraftInMemory(
                    text = promptText,
                    profileId = activeProfile.id,
                    targetId = target.id,
                )
                tabStore.openPermanent(target)
            }
        }
        services.fastPathRouter.selectNativeTarget(target)
        services.toastPresenter.show(
            NativeToastPayload(
                kind = NativeToastKind.SUCCESS,
                message = "Pre-filled Vault AI composer (not sent)",
            ),
            isLocked = lockedNow,
        )
    } else {
        try {
            val cm = activity.getSystemService(android.content.ClipboardManager::class.java)
            cm?.setPrimaryClip(android.content.ClipData.newPlainText("Vault AI prompt", promptText))
        } catch (_: Exception) {
        }
        services.codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
            kind = NativeSessionLaunchKind.POCKET_AGENT,
            hostId = hostId,
        )
        services.toastPresenter.show(
            NativeToastPayload(
                kind = NativeToastKind.INFO,
                message = "Copied quoted anchor — start a Pocket Agent chat",
            ),
            isLocked = lockedNow,
        )
    }
}
