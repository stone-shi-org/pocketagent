package com.shifamily.pocketagent.ui.screens

import android.content.Context
import android.net.Uri
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableIntState
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.ai.OnDeviceSummaryUiState
import com.shifamily.pocketagent.audio.SpokenCueService
import com.shifamily.pocketagent.audio.SpokenCueUiState
import com.shifamily.pocketagent.bubble.BubbleNotificationManager
import com.shifamily.pocketagent.capture.NativeQuickCaptureSheet
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.BubbleStateMachine
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.ClientIdentityStore
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.DesktopChromeMode
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DesktopWindowLaunchTarget
import com.shifamily.pocketagent.core.DesktopWindowRegistry
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.DisplayEnvironmentKind
import com.shifamily.pocketagent.core.ExternalDisplayScalingMetrics
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathRouterState
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FlashcardStudyRequest
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HardwareKeyFocusTarget
import com.shifamily.pocketagent.core.HardwareKeyRouterPolicy
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.display.KeepAwakeUiState
import com.shifamily.pocketagent.core.LiveConnectionUiState
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.MTLSPassphraseZeroizer
import com.shifamily.pocketagent.core.NativeApprovalBannerDecision
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeFleetAdminTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OriginCookieExpiryPlanner
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PiPStatusStateMachine
import com.shifamily.pocketagent.core.PredictiveBackDecision
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.RemotePushUiState
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ScopedCaptureQueueCounts
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerLifecycleCleanupPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStoreMergeDiff
import com.shifamily.pocketagent.core.ServerStoreSnapshot
import com.shifamily.pocketagent.core.SessionRouteExtractor
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.ShellSurfacePolicy
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadEligibilityPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.ThemeSurfacePayload
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.core.WindowTitleStateMachine
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.download.AuthenticatedDownloadManager
import com.shifamily.pocketagent.download.DownloadBannerState
import com.shifamily.pocketagent.drop.DropZoneOverlay
import com.shifamily.pocketagent.drop.NativeDropOverlayState
import com.shifamily.pocketagent.drop.pocketAgentDropTarget
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.meeting.MeetingRecorderCoordinator
import com.shifamily.pocketagent.meeting.MeetingRecorderScreen
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.network.ConnectivityUiState
import com.shifamily.pocketagent.network.LocalNetworkPermission
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.pip.PiPStatusCoordinator
import com.shifamily.pocketagent.pip.PiPStatusScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerScreen
import com.shifamily.pocketagent.search.AppSearchUiState
import com.shifamily.pocketagent.security.AppLockAwareActivityLauncher
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.security.ExternalAutomationManager
import com.shifamily.pocketagent.security.ExternalAutomationUiState
import com.shifamily.pocketagent.shortcuts.PocketAgentEntityCoordinator
import com.shifamily.pocketagent.sync.ProfileBackupManager
import com.shifamily.pocketagent.sync.ProfileBackupUiState
import com.shifamily.pocketagent.ui.chrome.ApprovalBanner
import com.shifamily.pocketagent.ui.chrome.DesktopCollapsibleSidebar
import com.shifamily.pocketagent.ui.chrome.DesktopWindowHeaderBar
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.LiveStatusPill
import com.shifamily.pocketagent.ui.chrome.NativeBottomDock
import com.shifamily.pocketagent.ui.chrome.VoiceHUD
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTabletopNav
import com.shifamily.pocketagent.ui.terminal.TerminalTouchTrackpadOverlay
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import com.shifamily.pocketagent.watch.WatchDataLayerBridge
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Long-lived managers and window dependencies shared across [RootShellViewport] subsections.
 * Extracting the viewport tree out of `RootShellScreen`'s outer `ExternalDisplayScaleWrapper`
 * lambda keeps every generated Compose lambda compact and prevents ART DEX bytecode
 * verification failures (`VerifyError`) in release builds.
 */
@Stable
internal class RootShellViewportDeps(
    val activity: FragmentActivity,
    val context: Context,
    val coroutineScope: CoroutineScope,
    val windowInstanceId: String,
    val windowTabStore: SessionTabStore?,
    val windowInspectorHandle: WorkspaceInspectorWindowHandle,
    val windowInspectorDiffStore: DiffViewerStore,
    val services: RootShellOverlayServices,
    val shellState: WebShellState,
    val controller: PocketWebViewController,
    val dropOverlayState: NativeDropOverlayState,
    val hardwareKeyRouter: HardwareKeyRouter,
    val hapticsManager: HapticsManager,
    val spokenCueService: SpokenCueService,
    val clientIdentityStore: ClientIdentityStore?,
    val profileBackupManager: ProfileBackupManager?,
    val bubbleNotificationManager: BubbleNotificationManager?,
    val desktopWindowRegistry: DesktopWindowRegistry?,
    val meetingRecorderCoordinator: MeetingRecorderCoordinator?,
    val entityCoordinator: PocketAgentEntityCoordinator?,
    val externalAutomationManager: ExternalAutomationManager,
    val watchDataLayerBridge: WatchDataLayerBridge?,
    val pipStatusCoordinator: PiPStatusCoordinator,
    val downloadManager: AuthenticatedDownloadManager,
    val safCreateDocLauncher: AppLockAwareActivityLauncher<Pair<String, String>>,
    val backupExportLauncher: AppLockAwareActivityLauncher<Pair<String, String>>,
    val backupImportLauncher: AppLockAwareActivityLauncher<Array<String>>,
)

/** Per-recomposition collected state snapshots consumed by [RootShellViewport]. */
internal class RootShellViewportSnapshots(
    val storeSnapshot: ServerStoreSnapshot,
    val activeProfile: ServerProfile?,
    val appLockState: AppLockUiState,
    val appSearchState: AppSearchUiState,
    val keepAwakeState: KeepAwakeUiState,
    val spokenCueState: SpokenCueUiState,
    val offlineNotesState: OfflineNotesUiState,
    val externalAutomationState: ExternalAutomationUiState,
    val profileBackupState: ProfileBackupUiState,
    val bubbleState: BubbleStateMachine,
    val meetingRecorderState: MeetingRecorderUiState,
    val pipState: PiPStatusStateMachine,
    val liveConnectionState: LiveConnectionUiState,
    val remotePushState: RemotePushUiState,
    val captureQueueCounts: ScopedCaptureQueueCounts,
    val fastPathState: FastPathRouterState,
    val connectivityState: ConnectivityUiState,
    val onDeviceSummaryState: OnDeviceSummaryUiState,
    val downloadBanner: DownloadBannerState?,
    val layoutProfile: DeviceLayoutProfile,
    val latestLayoutProfile: DeviceLayoutProfile,
    val externalDisplayMetrics: ExternalDisplayScalingMetrics,
    val desktopChromeMode: DesktopChromeMode,
    val usesWideTabletLayout: Boolean,
    val usesSessionTabPool: Boolean,
    val webBackDecision: PredictiveBackDecision,
    val effectiveSurface: ThemeSurfacePayload,
    val backgroundColor: Color,
    val postureLabel: String,
    val activeOriginGuard: OriginGuard?,
    val hasNativeModal: Boolean,
    val hasLocalNetworkPermission: Boolean,
    val isInPictureInPictureMode: Boolean,
    val webControllerRef: PocketWebViewController?,
    val predictiveBackProgress: PredictiveBackProgressState?,
)

/** Stable holder wrapping `RootShellScreen`'s remembered modal & shell `MutableState`s. */
@Stable
internal class RootShellViewportState(
    showingSwitcherState: MutableState<Boolean>,
    showingDiagnosticsState: MutableState<Boolean>,
    showingShortcutHudState: MutableState<Boolean>,
    showingCommandPaletteState: MutableState<Boolean>,
    showingOfflineReaderState: MutableState<Boolean>,
    showingQuickCaptureState: MutableState<Boolean>,
    quickCaptureAutoScanState: MutableState<Boolean>,
    quickCaptureInitialHostIdState: MutableState<String?>,
    showingMeetingRecorderState: MutableState<Boolean>,
    meetingRecorderInitialHostIdState: MutableState<String?>,
    meetingRecorderInitialVaultIdState: MutableState<String?>,
    showingAttentionInboxState: MutableState<Boolean>,
    attentionInboxSectionState: MutableState<AttentionInboxSection?>,
    onboardingModeState: MutableState<ServerOnboardingMode?>,
    inAppSheetUrlState: MutableState<String?>,
    activeInkRequestState: MutableState<NativeInkRequest?>,
    activeQuickLookRequestState: MutableState<QuickLookRequest?>,
    activeLiveTextRequestState: MutableState<LiveTextScanRequest?>,
    liveTextForFastPathComposerState: MutableState<Boolean>,
    activeDiffViewerRequestState: MutableState<DiffViewerOpenRequest?>,
    activeFlashcardStudyRequestState: MutableState<FlashcardStudyRequest?>,
    activeRouteHandoffPayloadState: MutableState<RouteHandoffQRPayload?>,
    showingOnDeviceSummaryState: MutableState<Boolean>,
    showingMacroEditorState: MutableState<Boolean>,
    isTrackpadEnabledState: MutableState<Boolean>,
    trackpadModeState: MutableState<TerminalTrackpadScrollMode>,
    windowTitleMachineState: MutableState<WindowTitleStateMachine>,
    pendingSafSourceState: MutableState<DownloadBannerState.Completed?>,
    pendingEnableLiveConnectionState: MutableState<Boolean>,
    pendingEnableUnifiedPushState: MutableState<Boolean>,
    pendingEnableFcmState: MutableState<Boolean>,
    pendingEnableFloatingBubblesState: MutableState<Boolean>,
    desktopSidebarCollapsedState: MutableState<Boolean>,
    didUserToggleSidebarState: MutableState<Boolean>,
    reloadTokenState: MutableIntState,
    tabletopExpandedFullScreenState: MutableState<Boolean>,
    pendingBackupExportUriState: MutableState<Uri?>,
    pendingBackupImportUriState: MutableState<Uri?>,
    backupPassphraseInputState: MutableState<String>,
) {
    var showingSwitcher by showingSwitcherState
    var showingDiagnostics by showingDiagnosticsState
    var showingShortcutHud by showingShortcutHudState
    var showingCommandPalette by showingCommandPaletteState
    var showingOfflineReader by showingOfflineReaderState
    var showingQuickCapture by showingQuickCaptureState
    var quickCaptureAutoScan by quickCaptureAutoScanState
    var quickCaptureInitialHostId by quickCaptureInitialHostIdState
    var showingMeetingRecorder by showingMeetingRecorderState
    var meetingRecorderInitialHostId by meetingRecorderInitialHostIdState
    var meetingRecorderInitialVaultId by meetingRecorderInitialVaultIdState
    var showingAttentionInbox by showingAttentionInboxState
    var attentionInboxSection by attentionInboxSectionState
    var onboardingMode by onboardingModeState
    var inAppSheetUrl by inAppSheetUrlState
    var activeInkRequest by activeInkRequestState
    var activeQuickLookRequest by activeQuickLookRequestState
    var activeLiveTextRequest by activeLiveTextRequestState
    var liveTextForFastPathComposer by liveTextForFastPathComposerState
    var activeDiffViewerRequest by activeDiffViewerRequestState
    var activeFlashcardStudyRequest by activeFlashcardStudyRequestState
    var activeRouteHandoffPayload by activeRouteHandoffPayloadState
    var showingOnDeviceSummary by showingOnDeviceSummaryState
    var showingMacroEditor by showingMacroEditorState
    var isTrackpadEnabled by isTrackpadEnabledState
    var trackpadMode by trackpadModeState
    var windowTitleMachine by windowTitleMachineState
    var pendingSafSource by pendingSafSourceState
    var pendingEnableLiveConnection by pendingEnableLiveConnectionState
    var pendingEnableUnifiedPush by pendingEnableUnifiedPushState
    var pendingEnableFcm by pendingEnableFcmState
    var pendingEnableFloatingBubbles by pendingEnableFloatingBubblesState
    var desktopSidebarCollapsed by desktopSidebarCollapsedState
    var didUserToggleSidebar by didUserToggleSidebarState
    var reloadToken by reloadTokenState
    var tabletopExpandedFullScreen by tabletopExpandedFullScreenState
    var pendingBackupExportUri by pendingBackupExportUriState
    var pendingBackupImportUri by pendingBackupImportUriState
    var backupPassphraseInput by backupPassphraseInputState
}

/** Callbacks routing viewport user actions back to `RootShellScreen`'s coordination logic. */
internal class RootShellViewportActions(
    val currentHardwareFocusTarget: () -> HardwareKeyFocusTarget,
    val handleHardwareAction: (HardwareKeyAction) -> Boolean,
    val tryOpenNativeAgentsTabInFastPath: () -> Boolean,
    val tryOpenNativeNotesTabInFastPath: () -> Boolean,
    val openAttentionInboxIfUnlocked: (AttentionInboxSection?, ServerProfile?) -> Unit,
    val openVoiceModeOverlay: (ServerProfile?, NativeVoiceMode?, String?, String?, Boolean) -> Unit,
    val launchNewAdjacentWindowForCurrentPage: () -> Unit,
    val launchIndependentDesktopWindow: (DesktopWindowLaunchTarget) -> Unit,
    val dispatchResolvedRoute: (String, DeepLinkAction?, Boolean, String?, ServerProfile?) -> Unit,
    val openFileBrowserIfUnlocked: (FileBrowserOpenRequest) -> Unit,
    val openCiLogViewerIfUnlocked: (CiLogViewerRequest) -> Unit,
    val openOpsConsoleIfUnlocked: (NativeOpsConsoleTab, String?) -> Unit,
    val openFleetAdminIfUnlocked: (NativeFleetAdminTab, String?) -> Unit,
    val openDeviceApprovalIfUnlocked: () -> Unit,
    val openFlashcardStudyIfUnlocked: (String?, String, String?, String?) -> Unit,
    val handleDownloadStart: (String, String, String, String, PocketWebViewController?) -> Unit,
    val handleCommandPaletteSelection: (CommandPaletteItem, Boolean) -> Unit,
    val routeIncomingEvent: (DeferredUnlockEvent) -> Unit,
    val canAcceptNativeDropNow: () -> Boolean,
    val requestPostNotificationsOnce: () -> Unit,
    val requestLocalNetworkPermission: () -> Unit,
    val openAppSettingsForLocalNetwork: () -> Unit,
)

@Composable
internal fun RootShellViewport(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
) {
    val services = deps.services
    val appLockManager = services.appLockManager

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(snapshots.backgroundColor)
            .onPreviewKeyEvent { keyEvent ->
                if (uiState.onboardingMode != null ||
                    uiState.showingSwitcher ||
                    uiState.showingShortcutHud ||
                    uiState.showingCommandPalette ||
                    uiState.showingOfflineReader ||
                    uiState.showingQuickCapture ||
                    uiState.showingMeetingRecorder ||
                    uiState.showingAttentionInbox ||
                    uiState.activeInkRequest != null ||
                    uiState.activeQuickLookRequest != null ||
                    uiState.activeLiveTextRequest != null ||
                    uiState.activeDiffViewerRequest != null ||
                    services.codeOpsState.hasAny ||
                    uiState.activeFlashcardStudyRequest != null ||
                    uiState.activeRouteHandoffPayload != null ||
                    uiState.showingOnDeviceSummary ||
                    uiState.showingMacroEditor
                ) {
                    false
                } else {
                    deps.hardwareKeyRouter.handleComposeKeyEvent(
                        composeEvent = keyEvent,
                        supportsMultiWindow = snapshots.latestLayoutProfile.supportsMultiWindow,
                        isTerminalFocused = HardwareKeyRouterPolicy.isTerminalFocused(actions.currentHardwareFocusTarget()),
                        isLocked = appLockManager.isLocked,
                        isAppLockEnabled = appLockManager.isEnabled,
                        onAction = { action -> actions.handleHardwareAction(action) },
                    )
                }
            },
    ) {
        val activeProfile = snapshots.activeProfile
        if (activeProfile != null) {
            RootShellActiveServerContent(
                activeProfile = activeProfile,
                deps = deps,
                snapshots = snapshots,
                uiState = uiState,
                actions = actions,
            )
        } else if (!snapshots.appLockState.isLocked) {
            ServerOnboardingScreen(
                mode = ServerOnboardingMode.Initial,
                store = services.store,
                sessionCookieMirror = services.sessionCookieMirror,
                clientIdentityStore = deps.clientIdentityStore,
                isLocked = snapshots.appLockState.isLocked,
                onHaptic = { style ->
                    deps.hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = snapshots.webControllerRef?.webView,
                    )
                },
                onPairingCookiesInjected = {
                    services.store.activeProfile?.origin?.let {
                        services.sessionCookieMirror.syncFromCookieManager(it)
                    }
                    services.fastPathRouter.handleAuthenticatedChanged(true)
                    uiState.reloadToken += 1
                },
                onComplete = { /* activeProfile automatically switches to the newly added server */ },
            )
        }

        RootShellInAppSheetAndDownloadOverlays(
            deps = deps,
            snapshots = snapshots,
            uiState = uiState,
            actions = actions,
        )

        RootShellOnboardingOverlay(
            deps = deps,
            snapshots = snapshots,
            uiState = uiState,
        )

        RootShellServerSwitcherOverlay(
            deps = deps,
            snapshots = snapshots,
            uiState = uiState,
            actions = actions,
        )

        RootShellBackupPassphraseDialog(
            deps = deps,
            snapshots = snapshots,
            uiState = uiState,
        )

        RootShellMediaAndCaptureOverlays(
            deps = deps,
            snapshots = snapshots,
            uiState = uiState,
        )

        RootShellSecondaryOverlays(
            windowInstanceId = deps.windowInstanceId,
            services = services,
            activeProfile = activeProfile,
            allProfiles = snapshots.storeSnapshot.profiles,
            shellState = deps.shellState,
            controller = deps.controller,
            layoutProfile = snapshots.layoutProfile,
            externalDisplayMetrics = snapshots.externalDisplayMetrics,
            isDarkSurface = snapshots.effectiveSurface.prefersLightStatusBarContent,
            isOnline = snapshots.connectivityState.isOnline,
            isLocked = snapshots.appLockState.isLocked,
            isAppLockEnabled = snapshots.appLockState.isEnabled,
            isLockedLiveProvider = { appLockManager.isLocked },
            fastPathState = snapshots.fastPathState,
            offlineNotesState = snapshots.offlineNotesState,
            onDeviceSummaryState = snapshots.onDeviceSummaryState,
            showingAttentionInbox = uiState.showingAttentionInbox,
            attentionInboxSection = uiState.attentionInboxSection,
            onDismissAttentionInbox = {
                uiState.showingAttentionInbox = false
                uiState.attentionInboxSection = null
            },
            showingCommandPalette = uiState.showingCommandPalette,
            onDismissCommandPalette = { uiState.showingCommandPalette = false },
            onSelectCommandPaletteItem = actions.handleCommandPaletteSelection,
            showingOfflineReader = uiState.showingOfflineReader,
            onDismissOfflineReader = { uiState.showingOfflineReader = false },
            activeFlashcardStudyRequest = uiState.activeFlashcardStudyRequest,
            onDismissFlashcardStudy = { uiState.activeFlashcardStudyRequest = null },
            onStartFlashcardStudy = actions.openFlashcardStudyIfUnlocked,
            activeDiffViewerRequest = uiState.activeDiffViewerRequest,
            onSetDiffViewerRequest = { uiState.activeDiffViewerRequest = it },
            onOpenFileBrowser = actions.openFileBrowserIfUnlocked,
            onOpenCiLogViewer = actions.openCiLogViewerIfUnlocked,
            onOpenOpsConsole = actions.openOpsConsoleIfUnlocked,
            showingMacroEditor = uiState.showingMacroEditor,
            onDismissMacroEditor = { uiState.showingMacroEditor = false },
            showingShortcutHud = uiState.showingShortcutHud,
            onDismissShortcutHud = { uiState.showingShortcutHud = false },
            showingDiagnostics = uiState.showingDiagnostics,
            onDismissDiagnostics = { uiState.showingDiagnostics = false },
            activeRouteHandoffPayload = uiState.activeRouteHandoffPayload,
            onRouteHandoffResult = { res ->
                when (res) {
                    is RouteHandoffQRResult.Success -> uiState.activeRouteHandoffPayload = res.payload
                    is RouteHandoffQRResult.Failure -> services.toastPresenter.show(
                        NativeToastPayload(NativeToastKind.INFO, res.error.userMessage),
                        isLocked = appLockManager.isLocked,
                    )
                }
            },
            onDismissRouteHandoff = { uiState.activeRouteHandoffPayload = null },
            showingOnDeviceSummary = uiState.showingOnDeviceSummary,
            onShowOnDeviceSummary = { uiState.showingOnDeviceSummary = true },
            onDismissOnDeviceSummary = { uiState.showingOnDeviceSummary = false },
            onDispatchResolvedRoute = { hashRoute, action, adjacent, prof ->
                actions.dispatchResolvedRoute(hashRoute, action, adjacent, null, prof)
            },
            coroutineScope = deps.coroutineScope,
            onHaptic = { style ->
                deps.hapticsManager.trigger(
                    style = style,
                    isLocked = appLockManager.isLocked,
                    view = snapshots.webControllerRef?.webView,
                )
            },
        )

        if (snapshots.isInPictureInPictureMode) {
            PiPStatusScreen(
                state = snapshots.pipState,
                modifier = Modifier.fillMaxSize(),
            )
        } else if (snapshots.appLockState.isLocked) {
            LockScreenOverlay(
                appLockState = snapshots.appLockState,
                onUnlockClick = { appLockManager.requestUnlock(deps.activity) },
            )
        }
    }
}

@Composable
private fun RootShellActiveServerContent(
    activeProfile: ServerProfile,
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val chromeStore = services.chromeStore
    val controller = deps.controller
    val shellState = deps.shellState
    val appLockState = snapshots.appLockState
    val fastPathState = snapshots.fastPathState
    val layoutProfile = snapshots.layoutProfile
    val hasNativeModal = snapshots.hasNativeModal

    val isDarkChrome = snapshots.effectiveSurface.prefersLightStatusBarContent
    val triggerChromeHaptic: (NativeHapticStyle) -> Unit = { style ->
        deps.hapticsManager.trigger(
            style = style,
            isLocked = appLockManager.isLocked,
            view = snapshots.webControllerRef?.webView,
        )
    }
    val handleDockTabTap: (NativeDockTab) -> Unit = { tab ->
        if (tab == NativeDockTab.AGENTS && actions.tryOpenNativeAgentsTabInFastPath()) {
            triggerChromeHaptic(NativeHapticStyle.LIGHT)
        } else if (tab == NativeDockTab.NOTES && actions.tryOpenNativeNotesTabInFastPath()) {
            triggerChromeHaptic(NativeHapticStyle.LIGHT)
        } else {
            chromeStore.dock.actionForTabTap(tab)?.let { action ->
                controller.dispatchNativeChromeAction(action)
            }
        }
    }
    val handleDockInboxTap: () -> Unit = {
        actions.openAttentionInboxIfUnlocked(null, null)
    }
    val handleDockVoiceTap: () -> Unit = {
        actions.openVoiceModeOverlay(
            activeProfile,
            null,
            null,
            null,
            !chromeStore.voice.voice.active,
        )
    }
    val handleDockQuickCaptureTap: () -> Unit = {
        if (!appLockManager.isLocked) {
            uiState.quickCaptureInitialHostId = null
            uiState.showingQuickCapture = true
        }
    }
    val handleDockSwitcherTap: () -> Unit = {
        if (!appLockManager.isLocked) {
            uiState.showingSwitcher = true
        }
    }
    val handleLiveStatusPillOpenAgents: () -> Unit = {
        val action = chromeStore.livePill.actionForTapOpenAgents()
        if (action != null) {
            val targetHash = action.url ?: chromeStore.livePill.agentsTargetHashRoute
            var launchedAdjacent = false
            if (snapshots.latestLayoutProfile.supportsMultiWindow) {
                val fullUrl = DeepLinkRouter.buildUrl(activeProfile.urlString, targetHash)
                val guard = snapshots.webControllerRef?.currentOriginGuard
                    ?: OriginGuard.fromUrlString(activeProfile.urlString)
                if (fullUrl != null) {
                    launchedAdjacent = MultiWindowLauncher.launchAdjacentWindow(
                        activity = deps.activity,
                        request = WindowLaunchRequest(
                            profileId = activeProfile.id,
                            urlString = fullUrl,
                            isBreakout = false,
                        ),
                        originGuard = guard,
                        isLocked = appLockManager.isLocked,
                    )
                }
            }
            if (!launchedAdjacent) {
                controller.dispatchNativeChromeAction(action)
            }
        }
    }

    val usesWideTabletLayout = snapshots.usesWideTabletLayout
    var wideDockedLeadingInsetDp by remember { mutableIntStateOf(0) }
    var wideDockedTrailingInsetDp by remember { mutableIntStateOf(0) }
    LaunchedEffect(usesWideTabletLayout) {
        if (!usesWideTabletLayout) {
            wideDockedLeadingInsetDp = 0
            wideDockedTrailingInsetDp = 0
        }
    }

    val isTabletopSplitActive = layoutProfile.isTabletopPosture &&
        !uiState.tabletopExpandedFullScreen &&
        !appLockState.isLocked &&
        !hasNativeModal &&
        !fastPathState.shouldShowNativeSurface
    val isBottomDockEffectivelyVisible = chromeStore.dock.isBottomDockVisible &&
        !hasNativeModal &&
        !isTabletopSplitActive &&
        !fastPathState.shouldShowNativeSurface &&
        !usesWideTabletLayout
    LaunchedEffect(isBottomDockEffectivelyVisible, controller) {
        controller.syncNativeDockVisibilityAttribute(isBottomDockEffectivelyVisible)
    }

    val currentActiveHashRoute = remember(shellState.currentUrl, activeProfile.origin) {
        shellState.currentUrl?.let {
            DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
        }
    }
    val currentActiveHostId = remember(
        currentActiveHashRoute,
        activeProfile.id,
        fastPathState.shouldShowNativeSurface,
        fastPathState.selectedTarget,
    ) {
        if (fastPathState.shouldShowNativeSurface) {
            fastPathState.selectedTarget?.hostId
                ?: services.nativeHomeStore.currentState.selectedHostId
                ?: services.lastRouteStore.snapshot(activeProfile.id).lastHostId
        } else {
            currentActiveHashRoute?.let { DeepLinkRouter.extractHostId(it) }
                ?: services.lastRouteStore.snapshot(activeProfile.id).lastHostId
        }
    }
    val activeColorBadge: HostColorBadgeInfo? = remember(activeProfile, currentActiveHostId) {
        HostColorTagResolver.resolveBadge(
            profile = activeProfile,
            hostId = currentActiveHostId,
        )
    }
    val showSummarizeActionNow = services.onDeviceSummaryManager != null &&
        snapshots.onDeviceSummaryState.shouldShowAction(appLockState.isLocked)

    fun presentRouteHandoffResult(result: RouteHandoffQRResult) {
        if (!AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) return
        when (result) {
            is RouteHandoffQRResult.Success -> {
                uiState.activeRouteHandoffPayload = result.payload
            }

            is RouteHandoffQRResult.Failure -> {
                services.toastPresenter.show(
                    NativeToastPayload(NativeToastKind.INFO, result.error.userMessage),
                    isLocked = appLockManager.isLocked,
                )
            }
        }
    }

    fun presentRouteHandoffForCurrentView() {
        if (!AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) return
        val result = if (fastPathState.shouldShowNativeSurface) {
            val hash = fastPathState.selectedTarget?.fullWebHashRoute
                ?: FastPathRouteBuilder.homeHash(services.nativeHomeStore.currentState.selectedHostId)
            RouteHandoffQRBuilder.build(activeProfile, hash)
        } else {
            val liveUrl = snapshots.webControllerRef?.currentLiveUrl ?: shellState.currentUrl
            if (!liveUrl.isNullOrBlank()) {
                RouteHandoffQRBuilder.buildFromCurrentUrl(currentUrl = liveUrl, profile = activeProfile)
            } else {
                RouteHandoffQRBuilder.build(activeProfile, "#/")
            }
        }
        presentRouteHandoffResult(result)
    }

    fun triggerOnDeviceSummaryNow(
        rawText: String,
        kind: OnDeviceSummaryKind,
        sourceTitle: String,
    ) {
        val mgr = services.onDeviceSummaryManager ?: return
        if (!mgr.current.shouldShowAction(appLockManager.isLocked)) return
        uiState.showingOnDeviceSummary = true
        mgr.summarize(
            rawText = rawText,
            kind = kind,
            sourceTitle = sourceTitle,
            isLocked = appLockManager.isLocked,
        )
    }

    fun triggerTerminalLogSummaryNow() {
        if (!showSummarizeActionNow || appLockManager.isLocked) return
        controller.extractVisibleTerminalTextForSummary { text ->
            triggerOnDeviceSummaryNow(
                rawText = text,
                kind = OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
                sourceTitle = "Terminal Output",
            )
        }
    }

    val isTerminalControlsEligibleNow = !fastPathState.shouldShowNativeSurface &&
        TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
            isLocked = appLockState.isLocked,
            hasActiveServer = true,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = hasNativeModal,
            isTerminalFocused = shellState.isTerminalFocused,
            navRouteKind = chromeStore.dock.nav.routeKind,
            currentUrl = shellState.currentUrl,
            originGuard = snapshots.activeOriginGuard,
        )
    val foldingFeature = layoutProfile.foldingFeature
    val tabletopTopWeight = if (isTabletopSplitActive) {
        if (foldingFeature != null &&
            foldingFeature.hasValidHorizontalHingeBounds &&
            layoutProfile.windowHeightDp > 0
        ) {
            (foldingFeature.hingeTopDp.toFloat() / layoutProfile.windowHeightDp.toFloat())
                .coerceIn(0.38f, 0.62f)
        } else {
            0.55f
        }
    } else {
        1f
    }
    val tabletopBottomWeight = (1f - tabletopTopWeight).coerceIn(0.38f, 0.62f)
    val sharedTabletopNav = NativeTerminalTabletopNav(
        dockState = chromeStore.dock,
        isVoiceActive = chromeStore.isVoiceHudVisible,
        onSelectTab = handleDockTabTap,
        onOpenInbox = handleDockInboxTap,
        onTriggerVoice = handleDockVoiceTap,
        onOpenCommandPalette = {
            if (!appLockManager.isLocked) {
                uiState.showingSwitcher = false
                uiState.showingShortcutHud = false
                uiState.showingCommandPalette = true
            }
        },
        onOpenServerSwitcher = handleDockSwitcherTap,
        onQuickCapture = handleDockQuickCaptureTap,
        onOpenAdjacentWindow = { actions.launchNewAdjacentWindowForCurrentPage() },
    )
    val toggleTrackpadModeNow = {
        uiState.trackpadMode = if (uiState.trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
            TerminalTrackpadScrollMode.TMUX_SCROLL
        } else {
            TerminalTrackpadScrollMode.ARROWS
        }
    }

    Row(
        modifier = Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .then(
                if (appLockState.isLocked) {
                    Modifier
                        .alpha(0f)
                        .clearAndSetSemantics { hideFromAccessibility() }
                } else {
                    Modifier
                },
            ),
    ) {
        // Expanded screens (tablet / unfolded fold / DeX / ChromeOS): persistent collapsible desktop sidebar
        // Suppressed when PA-452 TabletWideShellScreen provides the unified Mac-style wide sidebar.
        AnimatedVisibility(
            visible = chromeStore.dock.isNavigationRailVisible &&
                !hasNativeModal &&
                !isTabletopSplitActive &&
                !fastPathState.shouldShowNativeSurface &&
                !usesWideTabletLayout,
            enter = if (services.reducedMotion) EnterTransition.None else expandHorizontally() + fadeIn(),
            exit = if (services.reducedMotion) ExitTransition.None else shrinkHorizontally() + fadeOut(),
        ) {
            DesktopCollapsibleSidebar(
                state = chromeStore.dock,
                collapsed = uiState.desktopSidebarCollapsed,
                isDarkSurface = isDarkChrome,
                isVoiceActive = chromeStore.isVoiceHudVisible,
                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                isBubblesEnabled = snapshots.bubbleState.isEnabled,
                reducedMotion = services.reducedMotion,
                onSelectTab = handleDockTabTap,
                onOpenTabInNewWindow = { tab ->
                    val launchTarget = when (tab) {
                        NativeDockTab.HOME -> DesktopWindowLaunchTarget.CURRENT_PAGE
                        NativeDockTab.AGENTS -> DesktopWindowLaunchTarget.AGENTS
                        NativeDockTab.NOTES -> DesktopWindowLaunchTarget.NOTES
                        NativeDockTab.HUB -> DesktopWindowLaunchTarget.HUB
                    }
                    actions.launchIndependentDesktopWindow(launchTarget)
                },
                onPinTabAsBubble = { tab ->
                    val isHub = chromeStore.dock.nav.isHub || activeProfile.kind == ServerKind.HUB
                    val hash = DesktopChromePolicy.hashRouteForTab(tab, isHub = isHub)
                    deps.bubbleNotificationManager?.pinPocketAgentChatBubble(
                        profile = activeProfile,
                        hashRoute = hash,
                        hostId = services.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                        label = "${activeProfile.name} · ${tab.title}",
                        autoExpand = true,
                    )
                },
                onOpenInbox = handleDockInboxTap,
                onTriggerVoice = handleDockVoiceTap,
                onOpenCommandPalette = {
                    if (!appLockManager.isLocked) {
                        uiState.showingSwitcher = false
                        uiState.showingShortcutHud = false
                        uiState.showingCommandPalette = true
                    }
                },
                onOpenNewWindow = { actions.launchIndependentDesktopWindow(DesktopWindowLaunchTarget.CURRENT_PAGE) },
                onOpenServerSwitcher = handleDockSwitcherTap,
                onQuickCapture = handleDockQuickCaptureTap,
                onHaptic = triggerChromeHaptic,
            )
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight(),
        ) {
            RootShellTopHeaderBars(
                activeProfile = activeProfile,
                activeColorBadge = activeColorBadge,
                isDarkChrome = isDarkChrome,
                isTabletopSplitActive = isTabletopSplitActive,
                deps = deps,
                snapshots = snapshots,
                uiState = uiState,
                actions = actions,
                handleDockSwitcherTap = handleDockSwitcherTap,
                handleDockQuickCaptureTap = handleDockQuickCaptureTap,
                triggerChromeHaptic = triggerChromeHaptic,
            )

            Box(
                modifier = Modifier
                    .weight(tabletopTopWeight)
                    .fillMaxWidth()
                    .then(
                        if (isTabletopSplitActive) {
                            Modifier.testTag("shell.tabletopSplitTopPane")
                        } else {
                            Modifier
                        },
                    )
                    .pocketAgentDropTarget(
                        activity = deps.activity,
                        coroutineScope = deps.coroutineScope,
                        overlayState = deps.dropOverlayState,
                        isEligibleProvider = { actions.canAcceptNativeDropNow() },
                        onDropValidated = { batch ->
                            if (!batch.isEmpty) {
                                val dispatched = controller.dispatchNativeDrop(batch.eventPayload)
                                if (dispatched) {
                                    triggerChromeHaptic(NativeHapticStyle.SUCCESS)
                                }
                                batch.warningMessage?.let { warn ->
                                    services.toastPresenter.show(
                                        NativeToastPayload(NativeToastKind.INFO, warn),
                                        isLocked = appLockManager.isLocked,
                                    )
                                }
                            } else {
                                batch.warningMessage?.let { warn ->
                                    triggerChromeHaptic(NativeHapticStyle.WARNING)
                                    services.toastPresenter.show(
                                        NativeToastPayload(NativeToastKind.INFO, warn),
                                        isLocked = appLockManager.isLocked,
                                    )
                                }
                            }
                        },
                    ),
            ) {
                RootShellMainWorkspaceStage(
                    activeProfile = activeProfile,
                    isDarkChrome = isDarkChrome,
                    isTabletopSplitActive = isTabletopSplitActive,
                    isBottomDockEffectivelyVisible = isBottomDockEffectivelyVisible,
                    isTerminalControlsEligibleNow = isTerminalControlsEligibleNow,
                    wideDockedLeadingInsetDp = wideDockedLeadingInsetDp,
                    onWideDockedLeadingInsetChanged = { wideDockedLeadingInsetDp = it },
                    wideDockedTrailingInsetDp = wideDockedTrailingInsetDp,
                    onWideDockedTrailingInsetChanged = { wideDockedTrailingInsetDp = it },
                    sharedTabletopNav = sharedTabletopNav,
                    deps = deps,
                    snapshots = snapshots,
                    uiState = uiState,
                    actions = actions,
                    handleDockTabTap = handleDockTabTap,
                    handleDockInboxTap = handleDockInboxTap,
                    handleDockVoiceTap = handleDockVoiceTap,
                    handleDockSwitcherTap = handleDockSwitcherTap,
                    handleDockQuickCaptureTap = handleDockQuickCaptureTap,
                    handleLiveStatusPillOpenAgents = handleLiveStatusPillOpenAgents,
                    presentRouteHandoffResult = ::presentRouteHandoffResult,
                    triggerChromeHaptic = triggerChromeHaptic,
                )
            }

            if (isTerminalControlsEligibleNow && !isTabletopSplitActive) {
                RootShellWebTerminalMacroBar(
                    services = services,
                    currentUrl = shellState.currentUrl,
                    isTrackpadEnabled = uiState.isTrackpadEnabled,
                    trackpadMode = uiState.trackpadMode,
                    isLocked = appLockState.isLocked,
                    isLockedLiveProvider = { appLockManager.isLocked },
                    colorBadge = activeColorBadge,
                    showSummarizeAction = showSummarizeActionNow,
                    controller = controller,
                    onOpenFileBrowser = actions.openFileBrowserIfUnlocked,
                    onShareRouteQr = { presentRouteHandoffForCurrentView() },
                    onSummarizeTerminalLog = { triggerTerminalLogSummaryNow() },
                    onToggleTrackpad = { uiState.isTrackpadEnabled = !uiState.isTrackpadEnabled },
                    onToggleTrackpadMode = toggleTrackpadModeNow,
                    onOpenEditor = { uiState.showingMacroEditor = true },
                    onHaptic = triggerChromeHaptic,
                )
            }

            if (isTabletopSplitActive) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(tabletopBottomWeight),
                ) {
                    RootShellTabletopDeckSlot(
                        services = services,
                        activeProfile = activeProfile,
                        currentUrl = shellState.currentUrl,
                        isDarkSurface = isDarkChrome,
                        isLocked = appLockState.isLocked,
                        isLockedLiveProvider = { appLockManager.isLocked },
                        isTerminalActive = isTerminalControlsEligibleNow,
                        colorBadge = activeColorBadge,
                        canReturnToNativeHome = fastPathState.canReturnToNativeHome,
                        showSummarizeAction = showSummarizeActionNow,
                        trackpadMode = uiState.trackpadMode,
                        controller = controller,
                        tabletopNav = sharedTabletopNav,
                        onShareRouteQr = { presentRouteHandoffForCurrentView() },
                        onSummarizeTerminalLog = { triggerTerminalLogSummaryNow() },
                        onToggleTrackpadMode = toggleTrackpadModeNow,
                        onOpenEditor = { uiState.showingMacroEditor = true },
                        onOpenDiff = { uiState.activeDiffViewerRequest = it },
                        onExpandFullScreen = { uiState.tabletopExpandedFullScreen = true },
                        onHaptic = triggerChromeHaptic,
                    )
                }
            }
        }
    }
}

@Composable
private fun RootShellTopHeaderBars(
    activeProfile: ServerProfile,
    activeColorBadge: HostColorBadgeInfo?,
    isDarkChrome: Boolean,
    isTabletopSplitActive: Boolean,
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
    handleDockSwitcherTap: () -> Unit,
    handleDockQuickCaptureTap: () -> Unit,
    triggerChromeHaptic: (NativeHapticStyle) -> Unit,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val shellState = deps.shellState
    val appLockState = snapshots.appLockState
    val fastPathState = snapshots.fastPathState
    val barFg = if (isDarkChrome) PocketColors.ConsoleText else PocketColors.Text
    val barSubFg = if (isDarkChrome) PocketColors.ConsoleText.copy(alpha = 0.72f) else PocketColors.TextDim
    val barBorder = if (isDarkChrome) Color.White.copy(alpha = 0.12f) else PocketColors.Border

    if (snapshots.usesWideTabletLayout) {
        // Unified TabletWideToolbar replaces DesktopWindowHeaderBar, compact server bar,
        // and NativeHomeReturnBar across Native Fast-Path and Full Web handoffs (PA-452).
        return
    }

    if (snapshots.desktopChromeMode != DesktopChromeMode.COMPACT &&
        !isTabletopSplitActive &&
        !fastPathState.shouldShowNativeSurface
    ) {
        val headerDiffTarget = remember(shellState.currentUrl, activeProfile.origin) {
            val currentHash = shellState.currentUrl?.let {
                DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
            }
            SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
        }
        DesktopWindowHeaderBar(
            chromeMode = snapshots.desktopChromeMode,
            serverName = activeProfile.name,
            serverKindLabel = activeProfile.kind.displayName,
            colorBadge = activeColorBadge,
            hasLoadError = shellState.loadError != null,
            isAppLockEnabled = appLockState.isEnabled,
            isLocked = appLockState.isLocked,
            isDarkSurface = isDarkChrome,
            supportsMultiWindow = snapshots.layoutProfile.supportsMultiWindow,
            isBubblesEnabled = snapshots.bubbleState.isEnabled,
            isSidebarCollapsed = uiState.desktopSidebarCollapsed,
            isSecondaryWindow = false,
            hasDiffTarget = headerDiffTarget != null,
            onToggleSidebar = {
                uiState.didUserToggleSidebar = true
                uiState.desktopSidebarCollapsed = !uiState.desktopSidebarCollapsed
                deps.desktopWindowRegistry?.setSidebarCollapsed(deps.windowInstanceId, uiState.desktopSidebarCollapsed)
            },
            onOpenServerSwitcher = handleDockSwitcherTap,
            onQuickCapture = handleDockQuickCaptureTap,
            onOpenCommandPalette = {
                if (!appLockManager.isLocked) {
                    uiState.showingSwitcher = false
                    uiState.showingShortcutHud = false
                    uiState.showingCommandPalette = true
                }
            },
            onOpenDiff = {
                if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked)) {
                    val nativeDiffReq = if (fastPathState.shouldShowNativeSurface) {
                        services.nativeChatStore.currentState.target?.diffViewerRequest
                    } else {
                        null
                    }
                    val sessionDiffReq = nativeDiffReq ?: run {
                        val currentHash = (snapshots.webControllerRef?.currentLiveUrl ?: shellState.currentUrl)?.let {
                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                        }
                        SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
                    }
                    if (sessionDiffReq != null) {
                        uiState.activeDiffViewerRequest = sessionDiffReq
                    } else {
                        services.toastPresenter.show(
                            NativeToastPayload(
                                NativeToastKind.INFO,
                                "Open a session or chat to view diff",
                            ),
                            isLocked = appLockManager.isLocked,
                        )
                    }
                }
            },
            onReload = {
                if (!appLockManager.isLocked) {
                    uiState.reloadToken += 1
                }
            },
            onOpenNewWindow = { target -> actions.launchIndependentDesktopWindow(target) },
            onPinFloatingBubble = {
                val currentHash = shellState.currentUrl?.let {
                    DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                }
                deps.bubbleNotificationManager?.pinPocketAgentChatBubble(
                    profile = activeProfile,
                    hashRoute = currentHash,
                    hostId = services.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                    label = activeProfile.name,
                    autoExpand = true,
                )
            },
            onOpenKeyboardShortcuts = {
                if (!appLockManager.isLocked) {
                    uiState.showingSwitcher = false
                    uiState.showingShortcutHud = true
                }
            },
            onHaptic = triggerChromeHaptic,
        )
    } else if (services.chromeStore.dock.shouldShowTopServerBar &&
        !isTabletopSplitActive &&
        !fastPathState.shouldShowNativeSurface
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(36.dp)
                .pocketHoverAndFocusRing(
                    shape = RoundedCornerShape(6.dp),
                    isDarkSurface = isDarkChrome,
                    enabled = !appLockState.isLocked,
                )
                .clickable(enabled = !appLockState.isLocked) {
                    if (!appLockManager.isLocked) {
                        uiState.showingSwitcher = true
                    }
                }
                .padding(horizontal = 14.dp)
                .testTag("shell.serverSwitcherButton")
                .semantics { contentDescription = "Open Server Switcher" },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier.weight(1f),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(
                            if (shellState.loadError != null) PocketColors.Danger else PocketColors.Ok,
                            CircleShape,
                        ),
                )
                Text(
                    text = activeProfile.name,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = barFg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (activeColorBadge != null) {
                    HostColorBadgePill(
                        badge = activeColorBadge,
                        isDarkSurface = isDarkChrome,
                        compact = true,
                    )
                }
                Icon(
                    imageVector = Icons.Rounded.KeyboardArrowDown,
                    contentDescription = null,
                    tint = barSubFg,
                    modifier = Modifier.size(16.dp),
                )
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (appLockState.isEnabled) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = "App Lock enabled",
                        tint = barSubFg,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Text(
                    text = activeProfile.kind.displayName,
                    style = MaterialTheme.typography.labelSmall,
                    color = barSubFg,
                    maxLines = 1,
                )
            }
        }
        HorizontalDivider(color = barBorder)
    }

    // PA-387 / PA-410: Dedicated non-overlapping "Native Home" return bar when viewing
    // a terminal, Notes/Ink, or Full Web View handed off from Native Fast-Path.
    if (fastPathState.canReturnToNativeHome && !isTabletopSplitActive) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(38.dp)
                .background(if (isDarkChrome) PocketColors.Console else PocketColors.Elevated)
                .padding(horizontal = 10.dp)
                .testTag("shell.nativeHomeReturnBar"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = if (isDarkChrome) Color.White.copy(alpha = 0.14f) else PocketColors.Background,
                border = BorderStroke(
                    1.dp,
                    if (isDarkChrome) Color.White.copy(alpha = 0.18f) else PocketColors.BorderStrong,
                ),
                onClick = {
                    services.fastPathRouter.returnToNativeHome()
                    deps.hapticsManager.trigger(
                        style = NativeHapticStyle.LIGHT,
                        isLocked = appLockManager.isLocked,
                        view = snapshots.webControllerRef?.webView,
                    )
                },
                modifier = Modifier
                    .testTag("shell.nativeHomeReturnPill")
                    .semantics { contentDescription = "Return to Native Home" },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = null,
                        tint = barFg,
                        modifier = Modifier.size(14.dp),
                    )
                    Icon(
                        imageVector = Icons.Rounded.Home,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Native Home",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = barFg,
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (activeColorBadge != null) {
                    HostColorBadgePill(
                        badge = activeColorBadge,
                        isDarkSurface = isDarkChrome,
                        compact = true,
                    )
                }
                Text(
                    text = activeProfile.name,
                    style = MaterialTheme.typography.labelSmall,
                    color = barSubFg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        HorizontalDivider(color = barBorder)
    }
}

@Composable
private fun BoxScope.RootShellMainWorkspaceStage(
    activeProfile: ServerProfile,
    isDarkChrome: Boolean,
    isTabletopSplitActive: Boolean,
    isBottomDockEffectivelyVisible: Boolean,
    isTerminalControlsEligibleNow: Boolean,
    wideDockedLeadingInsetDp: Int,
    onWideDockedLeadingInsetChanged: (Int) -> Unit,
    wideDockedTrailingInsetDp: Int,
    onWideDockedTrailingInsetChanged: (Int) -> Unit,
    sharedTabletopNav: NativeTerminalTabletopNav,
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
    handleDockTabTap: (NativeDockTab) -> Unit,
    handleDockInboxTap: () -> Unit,
    handleDockVoiceTap: () -> Unit,
    handleDockSwitcherTap: () -> Unit,
    handleDockQuickCaptureTap: () -> Unit,
    handleLiveStatusPillOpenAgents: () -> Unit,
    presentRouteHandoffResult: (RouteHandoffQRResult) -> Unit,
    triggerChromeHaptic: (NativeHapticStyle) -> Unit,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val chromeStore = services.chromeStore
    val controller = deps.controller
    val shellState = deps.shellState
    val appLockState = snapshots.appLockState
    val fastPathState = snapshots.fastPathState
    val layoutProfile = snapshots.layoutProfile
    val hasNativeModal = snapshots.hasNativeModal

    val usesWideTabletLayout = snapshots.usesWideTabletLayout
    val animatedWideWebStartInset by animateDpAsState(
        targetValue = if (usesWideTabletLayout && !fastPathState.shouldShowNativeSurface) {
            wideDockedLeadingInsetDp.dp
        } else {
            0.dp
        },
        animationSpec = tween(durationMillis = if (services.reducedMotion) 0 else 220),
        label = "wideWebStartInset",
    )
    val animatedWideWebEndInset by animateDpAsState(
        targetValue = if (usesWideTabletLayout && !fastPathState.shouldShowNativeSurface) {
            wideDockedTrailingInsetDp.dp
        } else {
            0.dp
        },
        animationSpec = tween(durationMillis = if (services.reducedMotion) 0 else 220),
        label = "wideWebEndInset",
    )
    val wideWebTopInset = if (usesWideTabletLayout && !fastPathState.shouldShowNativeSurface) {
        TabletWideLayoutPolicy.TOOLBAR_HEIGHT_DP.dp
    } else {
        0.dp
    }

    if (fastPathState.shouldMountWebView) {
        PocketWebViewHost(
            controller = controller,
            profile = activeProfile,
            layoutProfile = layoutProfile,
            reloadToken = uiState.reloadToken,
            supportsNativeInk = services.supportsNativeInk,
            modifier = Modifier
                .fillMaxSize()
                .padding(top = wideWebTopInset, start = animatedWideWebStartInset, end = animatedWideWebEndInset)
                .then(
                    if (fastPathState.isPrewarmingOffscreen) {
                        Modifier
                            .alpha(0f)
                            .clearAndSetSemantics { hideFromAccessibility() }
                    } else {
                        Modifier.testTag("shell.webViewContainer")
                    },
                ),
        )
    }

    val loadError = shellState.loadError
    if (!appLockState.isLocked && loadError == null && !fastPathState.shouldShowNativeSurface) {
        LaunchSkeletonOverlay(
            visible = ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = true,
                isLocked = appLockState.isLocked,
                hasLoadError = false,
                hasFinishedInitialPaint = shellState.hasFinishedInitialPaint,
            ),
            isSplitLayout = layoutProfile.supportsMultiWindow,
            modifier = Modifier
                .fillMaxSize()
                .padding(top = wideWebTopInset, start = animatedWideWebStartInset, end = animatedWideWebEndInset),
        )
    }

    if (shellState.isLoading &&
        shellState.hasFinishedInitialPaint &&
        !appLockState.isLocked &&
        !fastPathState.shouldShowNativeSurface
    ) {
        LinearProgressIndicator(
            progress = { shellState.estimatedProgress.coerceIn(0.08f, 1f) },
            color = PocketColors.Accent,
            trackColor = Color.Transparent,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = wideWebTopInset, start = animatedWideWebStartInset, end = animatedWideWebEndInset)
                .height(2.dp)
                .align(Alignment.TopCenter),
        )
    }

    if (loadError != null && !appLockState.isLocked && !fastPathState.shouldShowNativeSurface) {
        val canRequestLocalNet = LocalNetworkPermission.isRequiredOnThisDevice() &&
            !snapshots.hasLocalNetworkPermission &&
            (loadError.kind == HealthProbeErrorKind.LocalNetworkPermission ||
                loadError.kind == HealthProbeErrorKind.Unreachable ||
                loadError.kind == HealthProbeErrorKind.Offline ||
                loadError.kind == HealthProbeErrorKind.Timeout)
        ConnectionBanner(
            failure = loadError,
            serverName = activeProfile.name,
            serverUrl = if (shellState.hasLoadedOnce) {
                shellState.currentUrl ?: activeProfile.urlString
            } else {
                activeProfile.urlString
            },
            onRetry = {
                if (!appLockManager.isLocked) {
                    uiState.reloadToken += 1
                }
            },
            onSwitchServer = {
                if (!appLockManager.isLocked) {
                    uiState.showingSwitcher = true
                }
            },
            onRequestLocalNetworkPermission = if (canRequestLocalNet) {
                {
                    if (!appLockManager.isLocked) {
                        actions.requestLocalNetworkPermission()
                    }
                }
            } else {
                null
            },
            onOpenAppSettings = if (canRequestLocalNet) {
                {
                    if (!appLockManager.isLocked) {
                        actions.openAppSettingsForLocalNetwork()
                    }
                }
            } else {
                null
            },
            onQuickCapture = {
                if (!appLockManager.isLocked) {
                    uiState.quickCaptureInitialHostId = null
                    uiState.showingQuickCapture = true
                }
            },
            onOpenOfflineReader = if (snapshots.offlineNotesState.isEnabled &&
                snapshots.offlineNotesState.stats.noteCount > 0
            ) {
                {
                    if (!appLockManager.isLocked) {
                        uiState.showingOfflineReader = true
                    }
                }
            } else {
                null
            },
            offlineNotesCount = snapshots.offlineNotesState.stats.noteCount,
            modifier = Modifier
                .fillMaxSize()
                .padding(top = wideWebTopInset, start = animatedWideWebStartInset, end = animatedWideWebEndInset),
        )
    }

    if (usesWideTabletLayout && deps.windowTabStore != null) {
        RootShellTabletWideSlot(
            activity = deps.activity,
            windowInstanceId = deps.windowInstanceId,
            tabStore = deps.windowTabStore,
            inspectorHandle = deps.windowInspectorHandle,
            inspectorDiffStore = deps.windowInspectorDiffStore,
            webBackDecision = snapshots.webBackDecision,
            services = services,
            activeProfile = activeProfile,
            fastPathState = fastPathState,
            layoutProfile = layoutProfile,
            isDesktopOrFreeform = snapshots.externalDisplayMetrics.environment ==
                DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY,
            controller = controller,
            offlineNotesState = snapshots.offlineNotesState,
            meetingRecorderState = snapshots.meetingRecorderState,
            onDeviceSummaryState = snapshots.onDeviceSummaryState,
            webWindowTitle = uiState.windowTitleMachine.effective,
            currentWebUrl = snapshots.webControllerRef?.currentLiveUrl ?: shellState.currentUrl,
            isKeepAwakeActive = snapshots.keepAwakeState.isUserToggleEnabled,
            canEnableKeepAwake = snapshots.keepAwakeState.canEnable,
            isOnline = snapshots.connectivityState.isOnline,
            isLocked = appLockState.isLocked,
            hasModalOverlay = hasNativeModal,
            isLockedLiveProvider = { appLockManager.isLocked },
            originGuardProvider = { snapshots.webControllerRef?.currentOriginGuard },
            onDockedLeadingInsetChanged = onWideDockedLeadingInsetChanged,
            onDockedTrailingInsetChanged = onWideDockedTrailingInsetChanged,
            onReloadWebView = {
                if (!appLockManager.isLocked) {
                    uiState.reloadToken += 1
                }
            },
            onOpenServerSwitcher = {
                if (!appLockManager.isLocked) uiState.showingSwitcher = true
            },
            onOpenInbox = { section ->
                actions.openAttentionInboxIfUnlocked(section, activeProfile)
            },
            onOpenCommandPalette = {
                if (!appLockManager.isLocked) {
                    uiState.showingSwitcher = false
                    uiState.showingShortcutHud = false
                    uiState.showingCommandPalette = true
                }
            },
            onOpenQuickCapture = { hostId ->
                if (!appLockManager.isLocked) {
                    uiState.quickCaptureInitialHostId = hostId
                    uiState.showingQuickCapture = true
                }
            },
            onOpenOfflineReader = {
                if (!appLockManager.isLocked) {
                    uiState.showingOfflineReader = true
                }
            },
            onOpenFleetAdmin = actions.openFleetAdminIfUnlocked,
            onOpenWebRoute = { hashRoute, prof ->
                actions.dispatchResolvedRoute(hashRoute, null, false, null, prof)
            },
            onOpenDiffViewer = { uiState.activeDiffViewerRequest = it },
            onOpenFileBrowser = actions.openFileBrowserIfUnlocked,
            onOpenOpsConsole = actions.openOpsConsoleIfUnlocked,
            onOpenVoiceMode = {
                actions.openVoiceModeOverlay(
                    activeProfile,
                    null,
                    null,
                    null,
                    !chromeStore.voice.voice.active,
                )
            },
            onOpenMeetingRecorder = { hostId ->
                if (!appLockManager.isLocked) {
                    uiState.meetingRecorderInitialHostId = hostId
                    uiState.meetingRecorderInitialVaultId = null
                    uiState.showingMeetingRecorder = true
                }
            },
            onStartLiveTextForComposer = { req ->
                uiState.liveTextForFastPathComposer = true
                uiState.activeLiveTextRequest = req
            },
            onStartFlashcardStudy = actions.openFlashcardStudyIfUnlocked,
            onShareRouteQrResult = presentRouteHandoffResult,
            onShowOnDeviceSummary = { uiState.showingOnDeviceSummary = true },
            onOpenMacroEditor = { if (!appLockManager.isLocked) uiState.showingMacroEditor = true },
            onToggleKeepAwake = {
                if (!appLockManager.isLocked) {
                    services.keepAwakeManager.setUserToggle(!snapshots.keepAwakeState.isUserToggleEnabled)
                }
            },
            onHaptic = triggerChromeHaptic,
        )
    } else if (fastPathState.shouldShowNativeSurface) {
        RootShellNativeHomeSlot(
            activity = deps.activity,
            windowInstanceId = deps.windowInstanceId,
            usesSessionTabPool = snapshots.usesSessionTabPool,
            tabStore = deps.windowTabStore,
            inspectorHandle = deps.windowInspectorHandle,
            inspectorDiffStore = deps.windowInspectorDiffStore,
            services = services,
            activeProfile = activeProfile,
            fastPathState = fastPathState,
            layoutProfile = layoutProfile,
            isDesktopOrFreeform = snapshots.externalDisplayMetrics.environment ==
                DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY,
            controller = controller,
            offlineNotesState = snapshots.offlineNotesState,
            onDeviceSummaryState = snapshots.onDeviceSummaryState,
            isOnline = snapshots.connectivityState.isOnline,
            isLocked = appLockState.isLocked,
            isLockedLiveProvider = { appLockManager.isLocked },
            originGuardProvider = { snapshots.webControllerRef?.currentOriginGuard },
            onOpenServerSwitcher = {
                if (!appLockManager.isLocked) uiState.showingSwitcher = true
            },
            onOpenInbox = {
                actions.openAttentionInboxIfUnlocked(null, activeProfile)
            },
            onOpenWebRoute = { hashRoute, prof ->
                actions.dispatchResolvedRoute(hashRoute, null, false, null, prof)
            },
            onOpenDiffViewer = { uiState.activeDiffViewerRequest = it },
            onOpenFileBrowser = actions.openFileBrowserIfUnlocked,
            onOpenOpsConsole = actions.openOpsConsoleIfUnlocked,
            onOpenVoiceMode = {
                actions.openVoiceModeOverlay(
                    activeProfile,
                    null,
                    null,
                    null,
                    !chromeStore.voice.voice.active,
                )
            },
            onStartLiveTextForComposer = { req ->
                uiState.liveTextForFastPathComposer = true
                uiState.activeLiveTextRequest = req
            },
            onStartFlashcardStudy = actions.openFlashcardStudyIfUnlocked,
            onShareRouteQrResult = presentRouteHandoffResult,
            onShowOnDeviceSummary = { uiState.showingOnDeviceSummary = true },
            onOpenMacroEditor = { if (!appLockManager.isLocked) uiState.showingMacroEditor = true },
            tabletopNav = sharedTabletopNav,
            onHaptic = triggerChromeHaptic,
        )
    }

    LaunchedEffect(isTerminalControlsEligibleNow) {
        if (!isTerminalControlsEligibleNow && uiState.isTrackpadEnabled) {
            uiState.isTrackpadEnabled = false
        }
    }
    if (isTerminalControlsEligibleNow && uiState.isTrackpadEnabled && !isTabletopSplitActive) {
        TerminalTouchTrackpadOverlay(
            mode = uiState.trackpadMode,
            isLocked = appLockState.isLocked,
            onEmitStep = { step ->
                controller.dispatchNativeKey(step.nativeKeyPayload)
            },
            onToggleMode = {
                uiState.trackpadMode = if (uiState.trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                    TerminalTrackpadScrollMode.TMUX_SCROLL
                } else {
                    TerminalTrackpadScrollMode.ARROWS
                }
            },
            onDisable = { uiState.isTrackpadEnabled = false },
            onHaptic = triggerChromeHaptic,
            modifier = Modifier.fillMaxSize(),
        )
    }

    DropZoneOverlay(
        visible = deps.dropOverlayState.isHovering && actions.canAcceptNativeDropNow(),
        itemCount = deps.dropOverlayState.hoveringItemCount,
        reducedMotion = services.reducedMotion,
        modifier = Modifier.fillMaxSize(),
    )

    // Top native chrome overlays: ApprovalBanner + VoiceHUD (hidden under lock/error)
    if (!appLockState.isLocked && loadError == null && !hasNativeModal) {
        Column(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .padding(
                    top = if (usesWideTabletLayout) {
                        (TabletWideLayoutPolicy.TOOLBAR_HEIGHT_DP + 8).dp
                    } else {
                        8.dp
                    },
                ),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ToastOverlay(
                toast = services.toastPresenter.currentToast,
                isDarkSurface = isDarkChrome,
                reducedMotion = services.reducedMotion,
            )

            AnimatedVisibility(
                visible = chromeStore.currentApprovalBanner != null,
                enter = if (services.reducedMotion) EnterTransition.None else slideInVertically { -it } + fadeIn(),
                exit = if (services.reducedMotion) ExitTransition.None else slideOutVertically { -it } + fadeOut(),
            ) {
                val banner = chromeStore.currentApprovalBanner
                if (banner != null) {
                    ApprovalBanner(
                        banner = banner,
                        additionalQueuedCount = chromeStore.additionalApprovalCount,
                        isLocked = appLockState.isLocked,
                        isDarkSurface = isDarkChrome,
                        colorBadge = HostColorTagResolver.resolveBadge(
                            profile = activeProfile,
                            hostId = banner.hostId,
                        ),
                        onOpen = {
                            chromeStore.triggerApprovalDecision(NativeApprovalBannerDecision.OPEN)
                                ?.let { controller.dispatchNativeChromeAction(it) }
                        },
                        onAllow = {
                            chromeStore.triggerApprovalDecision(NativeApprovalBannerDecision.ALLOW)
                                ?.let { controller.dispatchNativeChromeAction(it) }
                        },
                        onDeny = {
                            chromeStore.triggerApprovalDecision(NativeApprovalBannerDecision.DENY)
                                ?.let { controller.dispatchNativeChromeAction(it) }
                        },
                        onHideLocally = { chromeStore.dismissCurrentApprovalLocally() },
                        onHaptic = triggerChromeHaptic,
                        windowWidthDp = layoutProfile.windowWidthDp,
                    )
                }
            }

            AnimatedVisibility(
                visible = chromeStore.isVoiceHudVisible,
                enter = if (services.reducedMotion) EnterTransition.None else slideInVertically { -it } + fadeIn(),
                exit = if (services.reducedMotion) ExitTransition.None else slideOutVertically { -it } + fadeOut(),
            ) {
                VoiceHUD(
                    voice = chromeStore.voice.voice,
                    isExpanded = chromeStore.isVoiceExpanded,
                    isLocked = appLockState.isLocked,
                    isDarkSurface = isDarkChrome,
                    reducedMotion = services.reducedMotion,
                    audioOutputRouteLabel = services.audioFocusManager.currentOutputRouteLabel,
                    onToggleMute = {
                        chromeStore.voice.actionForHudToggleMute(isLocked = appLockManager.isLocked)
                            ?.let { controller.dispatchNativeChromeAction(it) }
                    },
                    onStop = {
                        chromeStore.voice.actionForHudStop(isLocked = appLockManager.isLocked)
                            ?.let { controller.dispatchNativeChromeAction(it) }
                    },
                    onToggleExpanded = {
                        actions.openVoiceModeOverlay(activeProfile, null, null, null, false)
                    },
                    onHaptic = triggerChromeHaptic,
                )
            }
        }
    }

    // Tablet / Foldable Breakout LiveStatusPill (suppressed under unified wide tablet shell)
    if (chromeStore.livePill.isVisible && !hasNativeModal && !usesWideTabletLayout) {
        LiveStatusPill(
            state = chromeStore.livePill,
            isDarkSurface = isDarkChrome,
            onOpenAgents = handleLiveStatusPillOpenAgents,
            onToggleCollapsed = {
                chromeStore.setLivePillCollapsed(!chromeStore.livePill.isCollapsed)
            },
            onHaptic = triggerChromeHaptic,
            canStartPiP = snapshots.pipState.canEnterPiP,
            onPopOutPiP = {
                if (!appLockManager.isLocked) {
                    deps.pipStatusCoordinator.requestExplicitPiP(true)
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
    }

    // Compact floating Material 3 Bottom Dock (pixel / closed fold / narrow split-screen)
    AnimatedVisibility(
        visible = isBottomDockEffectivelyVisible,
        enter = if (services.reducedMotion) EnterTransition.None else slideInVertically { it } + fadeIn(),
        exit = if (services.reducedMotion) ExitTransition.None else slideOutVertically { it } + fadeOut(),
        modifier = Modifier.align(Alignment.BottomCenter),
    ) {
        NativeBottomDock(
            state = chromeStore.dock,
            isDarkSurface = isDarkChrome,
            isVoiceActive = chromeStore.isVoiceHudVisible,
            onSelectTab = handleDockTabTap,
            onOpenInbox = handleDockInboxTap,
            onTriggerVoice = handleDockVoiceTap,
            onOpenServerSwitcher = handleDockSwitcherTap,
            onQuickCapture = handleDockQuickCaptureTap,
            onHaptic = triggerChromeHaptic,
        )
    }

    if (!appLockState.isLocked) {
        PredictiveBackEdgeIndicator(
            state = snapshots.predictiveBackProgress,
            reducedMotion = services.reducedMotion,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

@Composable
private fun BoxScope.RootShellInAppSheetAndDownloadOverlays(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val activeProfile = snapshots.activeProfile
    val appLockState = snapshots.appLockState

    // Phone / closed-foldable in-app sheet for same-origin breakouts or raw artifacts.
    val sheetTarget = uiState.inAppSheetUrl
    if (sheetTarget != null && activeProfile != null && !appLockState.isLocked) {
        InAppWebSheet(
            profile = activeProfile,
            targetUrl = sheetTarget,
            layoutProfile = snapshots.layoutProfile,
            webCacheManager = services.webCacheManager,
            hapticsManager = deps.hapticsManager,
            connectivityObserver = services.connectivityObserver,
            keepAwakeManager = services.keepAwakeManager,
            supportsNativeInk = services.supportsNativeInk,
            isLockedProvider = { appLockManager.isLocked },
            onDownloadRequest = { url, userAgent, disposition, mime, sheetController ->
                actions.handleDownloadStart(url, userAgent, disposition, mime, sheetController)
            },
            onBridgeMessage = { message ->
                if (message is BridgeMessage.SetAudioActive) {
                    services.audioFocusManager.setWebVoiceActive("sheet-${deps.windowInstanceId}", message.active)
                }
            },
            onOpenVoiceMode = { req ->
                uiState.inAppSheetUrl = null
                actions.openVoiceModeOverlay(activeProfile, req.mode, req.hostLabel, null, false)
            },
            onAnnounceStatusCue = { req ->
                deps.spokenCueService.announce(req)
            },
            onOpenAttentionInbox = { req ->
                uiState.inAppSheetUrl = null
                actions.openAttentionInboxIfUnlocked(req.section, null)
            },
            onDeepLink = { link ->
                uiState.inAppSheetUrl = null
                actions.routeIncomingEvent(DeferredUnlockEvent.DeepLink(link))
            },
            onDismiss = {
                services.audioFocusManager.releaseInstance("sheet-${deps.windowInstanceId}")
                uiState.inAppSheetUrl = null
            },
        )
    }

    val activeBanner = snapshots.downloadBanner
    if (activeBanner != null && !appLockState.isLocked) {
        val isTerminalBarVisibleForBanner = activeProfile != null &&
            !snapshots.layoutProfile.isTabletopPosture &&
            !snapshots.hasNativeModal &&
            TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = appLockState.isLocked,
                hasActiveServer = true,
                hasLoadError = deps.shellState.loadError != null,
                hasNativeModal = snapshots.hasNativeModal,
                isTerminalFocused = deps.shellState.isTerminalFocused,
                navRouteKind = services.chromeStore.dock.nav.routeKind,
                currentUrl = deps.shellState.currentUrl,
                originGuard = snapshots.activeOriginGuard,
            )
        DownloadBanner(
            state = activeBanner,
            onSaveAsSaf = { completed ->
                uiState.pendingSafSource = completed
                if (!deps.safCreateDocLauncher.launch(completed.filename to completed.mimeType)) {
                    uiState.pendingSafSource = null
                }
            },
            onDismiss = { deps.downloadManager.dismissBanner() },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .padding(
                    bottom = when {
                        uiState.inAppSheetUrl != null -> 0.dp
                        services.chromeStore.dock.isBottomDockVisible && !snapshots.fastPathState.shouldShowNativeSurface -> 76.dp
                        isTerminalBarVisibleForBanner -> 52.dp
                        else -> 0.dp
                    },
                ),
        )
    }
}

@Composable
private fun RootShellOnboardingOverlay(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val activeOnboarding = uiState.onboardingMode
    if (activeOnboarding == null || snapshots.appLockState.isLocked) return

    ServerOnboardingScreen(
        mode = activeOnboarding,
        store = services.store,
        sessionCookieMirror = services.sessionCookieMirror,
        clientIdentityStore = deps.clientIdentityStore,
        isLocked = snapshots.appLockState.isLocked,
        onHaptic = { style ->
            deps.hapticsManager.trigger(
                style = style,
                isLocked = appLockManager.isLocked,
                view = snapshots.webControllerRef?.webView,
            )
        },
        onPairingCookiesInjected = { uiState.reloadToken += 1 },
        onComplete = { saved ->
            if (activeOnboarding is ServerOnboardingMode.Edit) {
                val mutation = ServerLifecycleCleanupPolicy.classifyEdit(activeOnboarding.profile, saved)
                val cleanupPlan = ServerLifecycleCleanupPolicy.plan(mutation)
                if (cleanupPlan.revokeMtlsIdentity) {
                    deps.clientIdentityStore?.handleServerOriginChanged(
                        profileId = activeOnboarding.profile.id,
                        oldOrigin = activeOnboarding.profile.origin,
                        newOrigin = saved.origin,
                    )
                }
                if (cleanupPlan.clearWebCaches) {
                    services.webCacheManager.evictCacheForProfile(
                        profile = activeOnboarding.profile,
                        remainingProfiles = services.store.profiles,
                        clearWebViewCache = { deps.controller.clearWebCachePreservingCookies() },
                    )
                }
                if (cleanupPlan.clearSessionState) {
                    services.diagnosticsHealthTracker.remove(activeOnboarding.profile.id)
                    services.nativePushCoordinator.onServerDetaching(activeOnboarding.profile)
                    services.captureQueueCoordinator.onServerOriginChanged(activeOnboarding.profile)
                    deps.meetingRecorderCoordinator?.handleServerOriginChanged(activeOnboarding.profile, saved)
                    deps.entityCoordinator?.onServerDeletedOrOriginChanged(activeOnboarding.profile.id)
                    services.appSearchIndexManager.handleServerDeleted(activeOnboarding.profile)
                    services.commandPaletteStore.handleServerDeleted(activeOnboarding.profile)
                    wipeAllNativeStoresOnServerDeleted(services)
                    uiState.activeDiffViewerRequest = null
                    services.codeOpsState.clearAll()
                    uiState.activeFlashcardStudyRequest = null
                    services.offlineNotesCoordinator.handleServerOriginChanged(activeOnboarding.profile, saved)
                    services.nativeNotesTreePreferences.wipeServer(activeOnboarding.profile.id)
                    services.nativeHomeStore.clearPersistedHost(activeOnboarding.profile.id)
                    services.keepAwakeManager.handleServerDeleted(
                        profileId = activeOnboarding.profile.id,
                        wasActiveProfile = true,
                        remainingProfilesEmpty = false,
                    )
                    appLockManager.clearExpectedExternalActivityLease()
                    uiState.windowTitleMachine = uiState.windowTitleMachine.resetForServerSwitch()
                    services.toastPresenter.dismiss()
                    deps.pipStatusCoordinator.resetOnServerSwitchOrDelete()
                    services.liveUpdateNotificationManager.clearAll()
                    deps.bubbleNotificationManager?.onActiveProfileChanged(saved)
                    services.widgetCoordinator.onServerSwitchedOrCleared()
                    deps.watchDataLayerBridge?.handleServerSwitched(
                        toProfile = saved,
                        isLocked = appLockManager.isLocked,
                    )
                    val oldOrigin = activeOnboarding.profile.origin
                    if (oldOrigin != null &&
                        OriginCookieExpiryPlanner.shouldExpireOriginCookies(oldOrigin, services.store.profiles)
                    ) {
                        deps.controller.clearSessionCookiesForOrigin(
                            origin = oldOrigin,
                            profileUrlString = activeOnboarding.profile.urlString,
                        )
                        services.sessionCookieMirror.clearOrigin(oldOrigin)
                    }
                    services.lastRouteStore.clear(saved.id)
                    services.localNotificationManager.cancelAll()
                } else if (activeOnboarding.profile.urlString != saved.urlString) {
                    services.nativeNotesTreePreferences.wipeServer(activeOnboarding.profile.id)
                    services.nativeHomeStore.clearPersistedHost(activeOnboarding.profile.id)
                }
            }
            uiState.onboardingMode = null
        },
        onCancel = { uiState.onboardingMode = null },
    )
}

private fun runCleanupForMergeDiff(
    diff: ServerStoreMergeDiff,
    deps: RootShellViewportDeps,
    uiState: RootShellViewportState,
) {
    val services = deps.services
    for (removed in diff.removedProfiles) {
        deps.clientIdentityStore?.handleServerDeleted(removed)
        services.diagnosticsHealthTracker.remove(removed.id)
        services.nativePushCoordinator.onServerDetaching(removed)
        deps.bubbleNotificationManager?.onServerDeleted(removed.id)
        deps.desktopWindowRegistry?.detachWindowsForDeletedProfile(removed.id)
        services.captureQueueCoordinator.onServerDeleted(removed)
        deps.meetingRecorderCoordinator?.handleServerDeleted(removed)
        deps.entityCoordinator?.onServerDeletedOrOriginChanged(removed.id)
        services.appSearchIndexManager.handleServerDeleted(removed)
        services.commandPaletteStore.handleServerDeleted(removed)
        services.offlineNotesCoordinator.handleServerDeleted(removed)
        services.nativeNotesTreePreferences.wipeServer(removed.id)
        services.nativeHomeStore.clearPersistedHost(removed.id)
        services.lastRouteStore.clear(removed.id)
        val origin = removed.origin
        if (origin != null && OriginCookieExpiryPlanner.shouldExpireOriginCookies(origin, services.store.profiles)) {
            PocketWebViewController.expireCookiesForOrigin(origin = origin, profileUrlString = removed.urlString)
            services.sessionCookieMirror.clearOrigin(origin)
        }
        services.webCacheManager.evictCacheForProfile(
            profile = removed,
            remainingProfiles = services.store.profiles,
            clearWebViewCache = { deps.controller.clearWebCachePreservingCookies() },
        )
    }
    for ((previous, updated) in diff.originChangedProfiles) {
        deps.clientIdentityStore?.handleServerOriginChanged(
            profileId = previous.id,
            oldOrigin = previous.origin,
            newOrigin = updated.origin,
        )
        services.diagnosticsHealthTracker.remove(previous.id)
        services.nativePushCoordinator.onServerDetaching(previous)
        deps.bubbleNotificationManager?.onServerDeleted(previous.id)
        deps.desktopWindowRegistry?.detachWindowsForDeletedProfile(previous.id)
        services.captureQueueCoordinator.onServerOriginChanged(previous)
        deps.meetingRecorderCoordinator?.handleServerOriginChanged(previous, updated)
        deps.entityCoordinator?.onServerDeletedOrOriginChanged(previous.id)
        services.appSearchIndexManager.handleServerDeleted(previous)
        services.commandPaletteStore.handleServerDeleted(previous)
        services.offlineNotesCoordinator.handleServerOriginChanged(previous, updated)
        services.nativeNotesTreePreferences.wipeServer(previous.id)
        services.nativeHomeStore.clearPersistedHost(previous.id)
        services.lastRouteStore.clear(previous.id)
        val oldOrigin = previous.origin
        if (oldOrigin != null && OriginCookieExpiryPlanner.shouldExpireOriginCookies(oldOrigin, services.store.profiles)) {
            PocketWebViewController.expireCookiesForOrigin(origin = oldOrigin, profileUrlString = previous.urlString)
            services.sessionCookieMirror.clearOrigin(oldOrigin)
        }
        services.webCacheManager.evictCacheForProfile(
            profile = previous,
            remainingProfiles = services.store.profiles,
            clearWebViewCache = { deps.controller.clearWebCachePreservingCookies() },
        )
    }
    if (services.store.profiles.isEmpty()) {
        services.nativeNotesTreePreferences.wipeAll()
        services.nativeHomeStore.clearAllPersistedHosts()
    }
    if (diff.activeProfileWasRemoved) {
        wipeAllNativeStoresOnServerDeleted(services)
        uiState.activeDiffViewerRequest = null
        services.codeOpsState.clearAll()
        uiState.activeFlashcardStudyRequest = null
        uiState.windowTitleMachine = uiState.windowTitleMachine.resetForServerSwitch()
        services.toastPresenter.dismiss()
        services.chromeStore.resetStateOnLogoutOrServerSwitch()
        deps.pipStatusCoordinator.resetOnServerSwitchOrDelete()
        deps.spokenCueService.handleServerSwitched()
        services.liveUpdateNotificationManager.clearAll()
        services.widgetCoordinator.onServerSwitchedOrCleared()
        services.localNotificationManager.cancelAll()
    }
}

@Composable
private fun RootShellServerSwitcherOverlay(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
    actions: RootShellViewportActions,
) {
    if (!uiState.showingSwitcher || snapshots.appLockState.isLocked) return

    val services = deps.services
    val appLockManager = services.appLockManager
    val activeProfile = snapshots.activeProfile
    val storeSnapshot = snapshots.storeSnapshot

    LaunchedEffect(Unit) {
        services.nativePushCoordinator.refreshRemotePushStatus()
        deps.profileBackupManager?.refreshBackendAvailability()
    }
    val mtlsProfileIds = remember(storeSnapshot.profiles, deps.clientIdentityStore, uiState.showingSwitcher) {
        deps.clientIdentityStore?.allMetadata()?.map { it.profileId }?.toSet().orEmpty()
    }
    ServerSwitcherSheet(
        profiles = storeSnapshot.profiles,
        activeProfileId = storeSnapshot.activeProfileId,
        currentUrl = deps.shellState.currentUrl,
        appLockState = snapshots.appLockState,
        liveConnectionState = snapshots.liveConnectionState,
        remotePushState = snapshots.remotePushState,
        captureQueueCounts = snapshots.captureQueueCounts,
        canPostPromotedLiveUpdates = services.liveUpdateNotificationManager.canPostPromotedNotifications(),
        supportsMultiWindow = snapshots.layoutProfile.supportsMultiWindow,
        layoutPostureLabel = snapshots.postureLabel,
        appSearchEnabled = snapshots.appSearchState.isEnabled,
        keepAwakeState = snapshots.keepAwakeState,
        spokenCueState = snapshots.spokenCueState,
        offlineNotesState = snapshots.offlineNotesState,
        externalAutomationState = snapshots.externalAutomationState,
        profileBackupState = snapshots.profileBackupState,
        mtlsProfileIds = mtlsProfileIds,
        floatingBubblesEnabled = snapshots.bubbleState.isEnabled,
        osBubblesAllowed = deps.bubbleNotificationManager?.areOsBubblesAllowed() != false,
        fastPathEnabled = snapshots.fastPathState.isFastPathEnabled,
        onToggleFastPath = { requested ->
            if (!appLockManager.isLocked) {
                activeProfile?.origin?.let { services.sessionCookieMirror.syncFromCookieManager(it) }
                services.fastPathRouter.setFastPathEnabled(requested)
                if (!requested) {
                    services.nativeTerminalStore.disconnectAndWipe()
                } else {
                    uiState.showingSwitcher = false
                }
            }
        },
        nativeTerminalEnabled = snapshots.fastPathState.isNativeTerminalEnabled,
        onToggleNativeTerminal = { requested ->
            if (!appLockManager.isLocked) {
                services.fastPathRouter.setNativeTerminalEnabled(requested)
                if (!requested) services.nativeTerminalStore.disconnectAndWipe()
            }
        },
        onShareRouteQr = if (activeProfile != null) {
            {
                if (AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) {
                    val result = if (snapshots.fastPathState.shouldShowNativeSurface) {
                        val hash = snapshots.fastPathState.selectedTarget?.fullWebHashRoute
                            ?: FastPathRouteBuilder.homeHash(services.nativeHomeStore.currentState.selectedHostId)
                        RouteHandoffQRBuilder.build(activeProfile, hash)
                    } else {
                        val liveUrl = snapshots.webControllerRef?.currentLiveUrl ?: deps.shellState.currentUrl
                        if (!liveUrl.isNullOrBlank()) {
                            RouteHandoffQRBuilder.buildFromCurrentUrl(currentUrl = liveUrl, profile = activeProfile)
                        } else {
                            RouteHandoffQRBuilder.build(activeProfile, "#/")
                        }
                    }
                    when (result) {
                        is RouteHandoffQRResult.Success -> uiState.activeRouteHandoffPayload = result.payload
                        is RouteHandoffQRResult.Failure -> services.toastPresenter.show(
                            NativeToastPayload(NativeToastKind.INFO, result.error.userMessage),
                            isLocked = appLockManager.isLocked,
                        )
                    }
                }
            }
        } else {
            null
        },
        onDeviceSummaryState = snapshots.onDeviceSummaryState,
        onToggleOnDeviceSummaries = { requested ->
            services.onDeviceSummaryManager?.setEnabled(requested, isLocked = appLockManager.isLocked)
        },
        onToggleFloatingBubbles = { requested ->
            if (!requested) {
                uiState.pendingEnableFloatingBubbles = false
                deps.bubbleNotificationManager?.setEnabled(false)
            } else if (services.localNotificationManager.hasNotificationPermission()) {
                deps.bubbleNotificationManager?.setEnabled(true)
            } else {
                uiState.pendingEnableFloatingBubbles = true
                services.localNotificationManager.markPermissionRequested()
                actions.requestPostNotificationsOnce()
            }
        },
        onOpenFloatingBubbleNow = {
            if (activeProfile != null && !appLockManager.isLocked) {
                val currentHash = deps.shellState.currentUrl?.let {
                    DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                }
                deps.bubbleNotificationManager?.pinPocketAgentChatBubble(
                    profile = activeProfile,
                    hashRoute = currentHash,
                    hostId = services.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                    label = activeProfile.name,
                    autoExpand = true,
                )
            }
        },
        onOpenBubbleSettings = {
            deps.bubbleNotificationManager?.buildBubbleSettingsIntent()?.let { intent ->
                try {
                    appLockManager.markOneShotExternalActivityLaunched()
                    deps.context.startActivity(intent)
                } catch (_: Exception) {
                }
            }
        },
        onOpenNewWindow = { actions.launchNewAdjacentWindowForCurrentPage() },
        onOpenCommandPalette = {
            if (!appLockManager.isLocked) {
                uiState.showingCommandPalette = true
            }
        },
        onOpenMeetingRecorder = if (deps.meetingRecorderCoordinator != null && deps.entityCoordinator != null) {
            {
                if (AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockManager.isLocked)) {
                    uiState.meetingRecorderInitialHostId =
                        activeProfile?.let { services.lastRouteStore.snapshot(it.id).lastHostId }
                    uiState.meetingRecorderInitialVaultId = null
                    uiState.showingMeetingRecorder = true
                }
            }
        } else {
            null
        },
        meetingRecorderActive = snapshots.meetingRecorderState.isRecording || snapshots.meetingRecorderState.isPaused,
        meetingRecorderPendingCount = snapshots.meetingRecorderState.pendingUploadCountFor(activeProfile?.id),
        onOpenOpsConsole = if (activeProfile != null) {
            { actions.openOpsConsoleIfUnlocked(NativeOpsConsoleTab.CRON, null) }
        } else {
            null
        },
        onOpenFleetAdmin = if (activeProfile != null) {
            { actions.openFleetAdminIfUnlocked(NativeFleetAdminTab.HOSTS, null) }
        } else {
            null
        },
        onOpenDeviceApproval = if (activeProfile != null) {
            { actions.openDeviceApprovalIfUnlocked() }
        } else {
            null
        },
        onOpenKeyboardShortcuts = {
            if (!appLockManager.isLocked) {
                uiState.showingShortcutHud = true
            }
        },
        onOpenDiagnostics = {
            if (AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockManager.isLocked)) {
                uiState.showingDiagnostics = true
            }
        },
        onToggleAppSearch = { requested ->
            services.appSearchIndexManager.setEnabled(
                enabled = requested,
                profiles = services.store.profiles,
                isLocked = appLockManager.isLocked,
            )
        },
        onToggleKeepAwake = { requested ->
            services.keepAwakeManager.setUserToggle(requested)
        },
        onToggleSpokenCues = { requested ->
            deps.spokenCueService.setEnabled(requested)
        },
        onToggleSpokenCuesWhileLocked = { requested ->
            deps.spokenCueService.setAllowWhileLocked(requested)
        },
        onToggleOfflineNotes = { requested ->
            services.offlineNotesCoordinator.setEnabled(
                enabled = requested,
                activeProfile = activeProfile,
                isLocked = appLockManager.isLocked,
            )
        },
        onOpenOfflineReader = {
            if (!appLockManager.isLocked && services.offlineNotesCoordinator.isEnabled) {
                uiState.showingOfflineReader = true
            }
        },
        onClearOfflineNotes = {
            services.offlineNotesCoordinator.clearCachedNotes(activeProfile)
        },
        onDiscardDetachedStudyUpdates = {
            services.offlineNotesCoordinator.discardDetachedStudyUpdates()
        },
        onToggleExternalAutomation = { requested ->
            deps.externalAutomationManager.setEnabled(
                enabled = requested,
                isLocked = appLockManager.isLocked,
            )
        },
        onCopyExternalAutomationKey = {
            deps.externalAutomationManager.secretForCopy(isLocked = appLockManager.isLocked)
        },
        onRotateExternalAutomationKey = {
            deps.externalAutomationManager.rotateSecret(isLocked = appLockManager.isLocked)
        },
        onToggleProfileBackupSync = { requested ->
            deps.profileBackupManager?.setEnabled(requested)
        },
        onExportEncryptedBackup = {
            if (AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
                deps.backupExportLauncher.launch("pocketagent-profiles-backup.json" to "application/json")
            }
        },
        onImportEncryptedBackup = {
            if (AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
                deps.backupImportLauncher.launch(arrayOf("application/json", "application/octet-stream"))
            }
        },
        onSyncProfilesNow = {
            if (deps.profileBackupManager != null &&
                AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)
            ) {
                deps.coroutineScope.launch {
                    deps.profileBackupManager.syncWithBackendNow(onMergeCleanup = { diff ->
                        runCleanupForMergeDiff(diff, deps, uiState)
                    })
                }
            }
        },
        onSelectServer = { selected ->
            services.store.select(selected.id)
        },
        onAddServer = {
            uiState.showingSwitcher = false
            uiState.onboardingMode = ServerOnboardingMode.Add()
        },
        onEditServer = { target ->
            uiState.showingSwitcher = false
            uiState.onboardingMode = ServerOnboardingMode.Edit(target)
        },
        onDeleteServer = { target ->
            val wasActive = target.id == services.store.activeProfileId
            deps.clientIdentityStore?.handleServerDeleted(target)
            deps.profileBackupManager?.recordProfileDeleted(target.id)
            services.diagnosticsHealthTracker.remove(target.id)
            services.nativePushCoordinator.onServerDetaching(target)
            deps.bubbleNotificationManager?.onServerDeleted(target.id)
            deps.desktopWindowRegistry?.detachWindowsForDeletedProfile(target.id)
            services.captureQueueCoordinator.onServerDeleted(target)
            deps.meetingRecorderCoordinator?.handleServerDeleted(target)
            deps.entityCoordinator?.onServerDeletedOrOriginChanged(target.id)
            services.appSearchIndexManager.handleServerDeleted(target)
            services.commandPaletteStore.handleServerDeleted(target)
            wipeAllNativeStoresOnServerDeleted(services)
            services.fastPathRouter.handleServerDeleted(remainingEmpty = services.store.profiles.size <= 1)
            services.nativeHomeStore.handleServerDeleted(serverId = target.id)
            services.nativeChatStore.handleServerDeleted()
            uiState.activeDiffViewerRequest = null
            services.codeOpsState.clearAll()
            uiState.activeFlashcardStudyRequest = null
            uiState.activeRouteHandoffPayload = null
            uiState.showingOnDeviceSummary = false
            services.onDeviceSummaryManager?.clearAll()
            uiState.showingMacroEditor = false
            uiState.isTrackpadEnabled = false
            services.offlineNotesCoordinator.handleServerDeleted(target)
            services.nativeNotesTreePreferences.wipeServer(target.id)
            services.store.delete(target.id)
            appLockManager.clearExpectedExternalActivityLease()
            val deletedOrigin = target.origin
            if (deletedOrigin != null &&
                OriginCookieExpiryPlanner.shouldExpireOriginCookies(deletedOrigin, services.store.profiles)
            ) {
                PocketWebViewController.expireCookiesForOrigin(
                    origin = deletedOrigin,
                    profileUrlString = target.urlString,
                )
                services.sessionCookieMirror.clearOrigin(deletedOrigin)
            }
            deps.watchDataLayerBridge?.handleServerDeleted(
                deletedProfile = target,
                remainingActiveProfile = services.store.activeProfile,
            )
            services.keepAwakeManager.handleServerDeleted(
                profileId = target.id,
                wasActiveProfile = wasActive,
                remainingProfilesEmpty = services.store.profiles.isEmpty(),
            )
            services.lastRouteStore.clear(target.id)
            services.webCacheManager.evictCacheForProfile(
                profile = target,
                remainingProfiles = services.store.profiles,
                clearWebViewCache = { deps.controller.clearWebCachePreservingCookies() },
            )
            if (wasActive) {
                uiState.windowTitleMachine = uiState.windowTitleMachine.resetForServerSwitch()
                services.toastPresenter.dismiss()
                services.chromeStore.resetStateOnLogoutOrServerSwitch()
                deps.pipStatusCoordinator.resetOnServerSwitchOrDelete()
                deps.spokenCueService.handleServerSwitched()
                services.liveUpdateNotificationManager.clearAll()
                services.widgetCoordinator.onServerSwitchedOrCleared()
                services.localNotificationManager.cancelAll()
            }
            if (services.store.profiles.isEmpty()) {
                services.nativeNotesTreePreferences.wipeAll()
                services.nativeHomeStore.clearAllPersistedHosts()
                deps.externalAutomationManager.handleAllServersDeleted()
            }
            if (services.store.activeProfile == null) {
                uiState.showingSwitcher = false
            }
        },
        onReload = {
            uiState.reloadToken += 1
        },
        onClearWebCache = {
            services.webCacheManager.clearAllWebCache {
                deps.controller.clearWebCachePreservingCookies()
            }
        },
        onRetryCapturesNow = {
            services.captureQueueCoordinator.retryActiveServerNow()
        },
        onDiscardDetachedCaptures = {
            services.captureQueueCoordinator.discardDetachedItems()
        },
        onOpenLiveUpdateSettings = {
            services.liveUpdateNotificationManager.buildPromotionSettingsIntent()?.let { intent ->
                try {
                    appLockManager.markOneShotExternalActivityLaunched()
                    deps.context.startActivity(intent)
                } catch (_: Exception) {
                }
            }
        },
        onToggleLiveConnection = { requested ->
            if (!requested) {
                uiState.pendingEnableLiveConnection = false
                services.nativePushCoordinator.setBackgroundLiveConnectionEnabled(false)
            } else if (services.localNotificationManager.hasNotificationPermission()) {
                services.nativePushCoordinator.setBackgroundLiveConnectionEnabled(true)
            } else {
                uiState.pendingEnableLiveConnection = true
                services.localNotificationManager.markPermissionRequested()
                actions.requestPostNotificationsOnce()
            }
        },
        onToggleUnifiedPush = { requested ->
            if (!requested) {
                uiState.pendingEnableUnifiedPush = false
                services.nativePushCoordinator.setUnifiedPushEnabled(false)
            } else if (services.localNotificationManager.hasNotificationPermission()) {
                services.nativePushCoordinator.setUnifiedPushEnabled(true)
            } else {
                uiState.pendingEnableUnifiedPush = true
                services.localNotificationManager.markPermissionRequested()
                actions.requestPostNotificationsOnce()
            }
        },
        onToggleFcm = { requested ->
            if (!requested) {
                uiState.pendingEnableFcm = false
                services.nativePushCoordinator.setFcmEnabled(false)
            } else if (services.localNotificationManager.hasNotificationPermission()) {
                services.nativePushCoordinator.setFcmEnabled(true)
            } else {
                uiState.pendingEnableFcm = true
                services.localNotificationManager.markPermissionRequested()
                actions.requestPostNotificationsOnce()
            }
        },
        onToggleAppLock = { requested ->
            appLockManager.requestToggle(deps.activity, requested)
        },
        onLockNow = {
            appLockManager.lockIfEnabled()
        },
        onDismiss = { uiState.showingSwitcher = false },
    )
}

@Composable
private fun RootShellBackupPassphraseDialog(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
) {
    val exportUri = uiState.pendingBackupExportUri
    val importUri = uiState.pendingBackupImportUri
    val profileBackupManager = deps.profileBackupManager ?: return
    if ((exportUri == null && importUri == null) ||
        !AppLockPolicy.allowsProfileBackupAndSync(isLocked = snapshots.appLockState.isLocked)
    ) {
        return
    }

    val isExport = exportUri != null
    AlertDialog(
        onDismissRequest = {
            uiState.pendingBackupExportUri = null
            uiState.pendingBackupImportUri = null
            uiState.backupPassphraseInput = ""
        },
        title = {
            Text(if (isExport) "Encrypt Profile Backup" else "Decrypt Profile Backup")
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = if (isExport) {
                        "Choose a passphrase (at least 8 characters) to encrypt ONLY normalized server URLs, labels, and non-secret terminal macros (AES-256-GCM). Zero cookies, tokens, or .p12 certs are included."
                    } else {
                        "Enter the backup passphrase to decrypt and merge server URLs, labels, and non-secret macros. Secret-tainted fields are rejected automatically."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
                OutlinedTextField(
                    value = uiState.backupPassphraseInput,
                    onValueChange = { uiState.backupPassphraseInput = it },
                    label = { Text("Backup Passphrase") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Done,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("backup.passphraseField"),
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val passChars = uiState.backupPassphraseInput.toCharArray()
                    uiState.backupPassphraseInput = ""
                    val targetExport = exportUri
                    val targetImport = importUri
                    uiState.pendingBackupExportUri = null
                    uiState.pendingBackupImportUri = null
                    deps.coroutineScope.launch {
                        try {
                            if (targetExport != null) {
                                profileBackupManager.exportEncryptedBackupToUri(
                                    destinationUri = targetExport,
                                    passphrase = passChars,
                                )
                            } else if (targetImport != null) {
                                profileBackupManager.importEncryptedBackupFromUri(
                                    sourceUri = targetImport,
                                    passphrase = passChars,
                                    onMergeCleanup = { diff -> runCleanupForMergeDiff(diff, deps, uiState) },
                                )
                            }
                        } finally {
                            MTLSPassphraseZeroizer.zeroize(passChars)
                        }
                    }
                },
                modifier = Modifier.testTag("backup.confirmButton"),
            ) {
                Text(if (isExport) "Encrypt & Export" else "Decrypt & Import", fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(
                onClick = {
                    uiState.pendingBackupExportUri = null
                    uiState.pendingBackupImportUri = null
                    uiState.backupPassphraseInput = ""
                },
                modifier = Modifier.testTag("backup.cancelButton"),
            ) {
                Text("Cancel")
            }
        },
    )
}

@Composable
private fun RootShellMediaAndCaptureOverlays(
    deps: RootShellViewportDeps,
    snapshots: RootShellViewportSnapshots,
    uiState: RootShellViewportState,
) {
    val services = deps.services
    val appLockManager = services.appLockManager
    val activeProfile = snapshots.activeProfile
    val appLockState = snapshots.appLockState

    val inkRequest = uiState.activeInkRequest
    if (inkRequest != null && activeProfile != null && !appLockState.isLocked) {
        NativeInkSheet(
            request = inkRequest,
            onDone = { result ->
                if (uiState.activeInkRequest?.requestId == inkRequest.requestId) {
                    uiState.activeInkRequest = null
                    deps.controller.dispatchNativeInkResult(result)
                }
            },
            onCancel = { reason ->
                if (uiState.activeInkRequest?.requestId == inkRequest.requestId) {
                    uiState.activeInkRequest = null
                    deps.controller.dispatchNativeInkResult(
                        NativeInkResultPayload.cancelled(inkRequest.requestId, reason),
                    )
                }
            },
        )
    }

    val qlRequest = uiState.activeQuickLookRequest
    val qlOriginGuard = activeProfile?.urlString?.let { OriginGuard.fromUrlString(it) }
    if (qlRequest != null && qlOriginGuard != null && !appLockState.isLocked) {
        NativeArtifactViewerScreen(
            request = qlRequest,
            originGuard = qlOriginGuard,
            staging = services.quickLookTempStaging,
            cookieHeaderProvider = { origin ->
                services.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
            },
            isLocked = appLockState.isLocked,
            onResult = { payload ->
                if (uiState.activeQuickLookRequest?.requestId == qlRequest.requestId) {
                    uiState.activeQuickLookRequest = null
                    deps.controller.dispatchNativeQuickLookResult(payload)
                }
            },
        )
    }

    val liveTextRequest = uiState.activeLiveTextRequest
    if (liveTextRequest != null && !appLockState.isLocked) {
        LiveTextScannerScreen(
            request = liveTextRequest,
            isLocked = appLockState.isLocked,
            onComplete = { payload ->
                if (uiState.activeLiveTextRequest?.requestId == liveTextRequest.requestId) {
                    uiState.activeLiveTextRequest = null
                    val forComposer = uiState.liveTextForFastPathComposer
                    uiState.liveTextForFastPathComposer = false
                    if (forComposer) {
                        val extracted = payload.text?.trim()
                        if (payload.status == "ok" && !extracted.isNullOrEmpty() && !appLockManager.isLocked) {
                            val activeChat = services.sessionTabStoreRegistry
                                .getStore(deps.windowInstanceId)
                                ?.activeChatStore
                                ?: services.nativeChatStore
                            activeChat.appendCapturedText(extracted)
                        }
                    } else {
                        deps.controller.dispatchNativeLiveTextResult(payload)
                    }
                }
            },
            onHaptic = { style ->
                deps.hapticsManager.trigger(
                    style = style,
                    isLocked = appLockManager.isLocked,
                    view = snapshots.webControllerRef?.webView,
                )
            },
        )
    }

    if (uiState.showingQuickCapture && !appLockState.isLocked) {
        NativeQuickCaptureSheet(
            activity = deps.activity,
            profile = activeProfile,
            initialHostId = uiState.quickCaptureInitialHostId,
            autoOpenDocumentScanner = uiState.quickCaptureAutoScan,
            isLocked = appLockState.isLocked,
            isOfflineHintInitial = deps.shellState.loadError != null,
            captureQueueCoordinator = services.captureQueueCoordinator,
            audioFocusManager = services.audioFocusManager,
            showSummarizeAction = services.onDeviceSummaryManager != null &&
                snapshots.onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
            onSummarizeVoiceNote = { text, sourceTitle ->
                val mgr = services.onDeviceSummaryManager
                if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                    uiState.showingOnDeviceSummary = true
                    mgr.summarize(
                        rawText = text,
                        kind = OnDeviceSummaryKind.VOICE_NOTE,
                        sourceTitle = sourceTitle,
                        isLocked = appLockManager.isLocked,
                    )
                }
            },
            onHaptic = { style ->
                deps.hapticsManager.trigger(
                    style = style,
                    isLocked = appLockManager.isLocked,
                    view = snapshots.webControllerRef?.webView,
                )
            },
            onDismiss = {
                uiState.quickCaptureAutoScan = false
                uiState.showingQuickCapture = false
            },
            onCompleted = { toastMessage ->
                uiState.quickCaptureAutoScan = false
                uiState.showingQuickCapture = false
                services.toastPresenter.show(
                    NativeToastPayload(NativeToastKind.SUCCESS, toastMessage),
                    isLocked = appLockManager.isLocked,
                )
            },
        )
    }

    if (uiState.showingMeetingRecorder &&
        deps.meetingRecorderCoordinator != null &&
        deps.entityCoordinator != null &&
        !appLockState.isLocked
    ) {
        MeetingRecorderScreen(
            coordinator = deps.meetingRecorderCoordinator,
            entityCoordinator = deps.entityCoordinator,
            captureQueueCoordinator = services.captureQueueCoordinator,
            appLockManager = appLockManager,
            hapticsManager = deps.hapticsManager,
            profile = activeProfile,
            initialHostId = uiState.meetingRecorderInitialHostId,
            initialVaultId = uiState.meetingRecorderInitialVaultId,
            showSummarizeAction = services.onDeviceSummaryManager != null &&
                snapshots.onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
            onSummarizeVoiceNote = { text, sourceTitle ->
                val mgr = services.onDeviceSummaryManager
                if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                    uiState.showingOnDeviceSummary = true
                    mgr.summarize(
                        rawText = text,
                        kind = OnDeviceSummaryKind.VOICE_NOTE,
                        sourceTitle = sourceTitle,
                        isLocked = appLockManager.isLocked,
                    )
                }
            },
            onDismiss = { uiState.showingMeetingRecorder = false },
        )
    }
}
