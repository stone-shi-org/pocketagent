package com.shifamily.pocketagent.ui.screens

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.runtime.withFrameNanos
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.ai.OnDeviceSummaryManager
import com.shifamily.pocketagent.ai.OnDeviceSummarySheet
import com.shifamily.pocketagent.ai.OnDeviceSummaryUiState
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.SpokenCueService
import com.shifamily.pocketagent.bubble.BubbleNotificationManager
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.capture.NativeQuickCaptureSheet
import com.shifamily.pocketagent.core.AppLockAction
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionApprovalItem
import com.shifamily.pocketagent.core.AttentionInboxClient
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.AttentionInboxWebEventKind
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.BubbleStateMachine
import com.shifamily.pocketagent.core.ClientIdentityStore
import com.shifamily.pocketagent.core.CommandPaletteBuiltInAction
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeferredUnlockBuffer
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.DesktopChromeMode
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DesktopWindowInstanceState
import com.shifamily.pocketagent.core.DesktopWindowLaunchTarget
import com.shifamily.pocketagent.core.DesktopWindowRegistry
import com.shifamily.pocketagent.core.DesktopWindowRole
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStoreRegistry
import com.shifamily.pocketagent.core.FastPathAskAgentResolution
import com.shifamily.pocketagent.core.FastPathAskAgentRouter
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.FastPathSurface
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FlashcardStudyRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeFleetClient
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesClient
import com.shifamily.pocketagent.core.NativeStudyDeckClient
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.NativeVaultTreeBuilder
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.DismissApprovalBannerPayload
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.DownloadValidationResult
import com.shifamily.pocketagent.core.DropEligibilityPolicy
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.LiveTextPostAuthDecision
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LiveTextScannerPolicy
import com.shifamily.pocketagent.core.MTLSPassphraseZeroizer
import com.shifamily.pocketagent.core.NativeApprovalBannerDecision
import com.shifamily.pocketagent.core.NativeChromeActionKind
import com.shifamily.pocketagent.core.NativeChromeActionPayload
import com.shifamily.pocketagent.core.NativeChromeActionSource
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkDeviceSupportPolicy
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativeThemeSurfaceKind
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.NewWindowRoutingDecision
import com.shifamily.pocketagent.core.NotificationTapResolution
import com.shifamily.pocketagent.core.NotificationTapTargetResolver
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginCookieExpiryPlanner
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PiPRemoteActionEffect
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.core.QRPairingPayload
import com.shifamily.pocketagent.core.QuickAction
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookLimits
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerLifecycleCleanupPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerStoreMergeDiff
import com.shifamily.pocketagent.core.SessionDiffApiClient
import com.shifamily.pocketagent.core.SessionRouteExtractor
import com.shifamily.pocketagent.core.ShellSurfacePolicy
import com.shifamily.pocketagent.core.SpokenCuePolicy
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.TerminalPinchEligibilityPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadEligibilityPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.ThemeSurfacePayload
import com.shifamily.pocketagent.core.ThemeSurfaceRgb
import com.shifamily.pocketagent.core.URLRoutingPolicy
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WindowTitleStateMachine
import com.shifamily.pocketagent.diagnostics.DiagnosticsHealthTracker
import com.shifamily.pocketagent.diagnostics.DiagnosticsScreen
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.download.AuthenticatedDownloadManager
import com.shifamily.pocketagent.download.CreateDocumentWithMimeContract
import com.shifamily.pocketagent.download.DownloadBannerState
import com.shifamily.pocketagent.download.handleWebDownloadRequest
import com.shifamily.pocketagent.drop.DropZoneOverlay
import com.shifamily.pocketagent.drop.NativeDropOverlayState
import com.shifamily.pocketagent.drop.pocketAgentDropTarget
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.meeting.MeetingRecorderCoordinator
import com.shifamily.pocketagent.meeting.MeetingRecorderScreen
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.ink.rememberHasStylusHardware
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.notifications.LiveUpdateNotificationManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.offline.OfflineNotesCoordinator
import com.shifamily.pocketagent.offline.OfflineReaderScreen
import com.shifamily.pocketagent.palette.CommandPaletteDialog
import com.shifamily.pocketagent.palette.CommandPaletteStore
import com.shifamily.pocketagent.pip.PiPStatusCoordinator
import com.shifamily.pocketagent.pip.PiPStatusScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.scanner.LiveTextScannerScreen
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.security.ExternalAutomationManager
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.security.rememberWebViewFileChooserLauncher
import com.shifamily.pocketagent.security.rememberWebViewMediaPermissionLauncher
import com.shifamily.pocketagent.shortcuts.PocketAgentEntityCoordinator
import com.shifamily.pocketagent.sync.ProfileBackupManager
import com.shifamily.pocketagent.sync.ProfileBackupUiState
import com.shifamily.pocketagent.ui.chrome.ApprovalBanner
import com.shifamily.pocketagent.ui.chrome.DesktopCollapsibleSidebar
import com.shifamily.pocketagent.ui.chrome.DesktopWindowHeaderBar
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.LiveStatusPill
import com.shifamily.pocketagent.ui.chrome.NativeBottomDock
import com.shifamily.pocketagent.ui.chrome.NativeChromeStore
import com.shifamily.pocketagent.ui.chrome.TabletopControlDeck
import com.shifamily.pocketagent.ui.chrome.VoiceHUD
import com.shifamily.pocketagent.fastpath.FastPathNetworkFactory
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.fastpath.NativeHomeScreen
import com.shifamily.pocketagent.ui.handoff.RouteHandoffQRDialog
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.notes.NativeFlashcardStudyScreen
import com.shifamily.pocketagent.ui.layout.ExternalDisplayScaleWrapper
import com.shifamily.pocketagent.ui.layout.rememberDeviceLayoutProfile
import com.shifamily.pocketagent.ui.layout.rememberExternalDisplayMetrics
import com.shifamily.pocketagent.ui.terminal.TerminalMacroBar
import com.shifamily.pocketagent.ui.terminal.TerminalMacroEditorSheet
import com.shifamily.pocketagent.ui.terminal.TerminalTouchTrackpadOverlay
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.SystemBarSurfaceSyncEffect
import com.shifamily.pocketagent.ui.theme.WindowTitleSyncEffect
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import com.shifamily.pocketagent.ui.voice.VoiceModeScreen
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import com.shifamily.pocketagent.watch.WatchDataLayerBridge
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.launch
import java.io.File
import java.util.UUID

/** Callbacks exposing live key-handling & layout state to the hosting [FragmentActivity]. */
data class ShellActivityHooks(
    val handleHardwareAction: (HardwareKeyAction) -> Boolean,
    val supportsMultiWindow: () -> Boolean,
    val isTerminalFocused: () -> Boolean,
    val isShowingNativeModal: () -> Boolean,
    val isShowingShortcutHud: () -> Boolean = { false },
    val dismissShortcutHud: () -> Unit = {},
)

/**
 * Top-level universal Phone / Foldable / Tablet shell coordinating onboarding, the persistent
 * Chromium [PocketWebViewHost], multi-window breakouts, hardware keyboard shortcuts,
 * [AudioFocusManager], authenticated [OkHttp] downloads + SAF export, [DeepLinkRouter],
 * [LocalNotificationManager], [ServerSwitcherSheet], and [LockScreenOverlay].
 */
@Composable
fun RootShellScreen(
    activity: FragmentActivity,
    store: ServerStore,
    appLockManager: AppLockManager,
    audioFocusManager: AudioFocusManager,
    spokenCueService: SpokenCueService = remember(activity, audioFocusManager) {
        SpokenCueService(activity, audioFocusManager)
    },
    localNotificationManager: LocalNotificationManager,
    liveUpdateNotificationManager: LiveUpdateNotificationManager,
    nativePushCoordinator: NativePushCoordinator,
    captureQueueCoordinator: CaptureQueueCoordinator,
    widgetCoordinator: PocketAgentWidgetCoordinator,
    webCacheManager: WebCacheManager,
    hapticsManager: HapticsManager,
    appSearchIndexManager: AppSearchIndexManager,
    connectivityObserver: ConnectivityObserver,
    keepAwakeManager: KeepAwakeManager,
    sessionCookieMirror: EncryptedSessionCookieMirror = remember(activity) { EncryptedSessionCookieMirror(activity) },
    externalAutomationManager: ExternalAutomationManager = remember(activity) { ExternalAutomationManager(activity) },
    quickLookTempStaging: QuickLookTempStaging = remember(activity) {
        QuickLookTempStaging(File(activity.cacheDir, QuickLookLimits.TEMP_DIRECTORY_NAME))
    },
    commandPaletteStore: CommandPaletteStore = remember { CommandPaletteStore(initialLocked = appLockManager.isLocked) },
    attentionInboxStore: AttentionInboxStore = remember(sessionCookieMirror) {
        AttentionInboxStore(
            service = AttentionInboxClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    offlineNotesCoordinator: OfflineNotesCoordinator = remember(activity, store) {
        OfflineNotesCoordinator(activity, store, sessionCookieMirror)
    },
    watchDataLayerBridge: WatchDataLayerBridge? = null,
    pipStatusCoordinator: PiPStatusCoordinator = remember(activity) {
        PiPStatusCoordinator(
            context = activity,
            initialLocked = appLockManager.isLocked,
            initialAppLockEnabled = appLockManager.isEnabled,
        )
    },
    diagnosticsHealthTracker: DiagnosticsHealthTracker = remember { DiagnosticsHealthTracker() },
    clientIdentityStore: ClientIdentityStore? = MTLSClientRegistry.store,
    profileBackupManager: ProfileBackupManager? = null,
    bubbleNotificationManager: BubbleNotificationManager? = null,
    desktopWindowRegistry: DesktopWindowRegistry? = null,
    meetingRecorderCoordinator: MeetingRecorderCoordinator? = null,
    entityCoordinator: PocketAgentEntityCoordinator? = null,
    terminalMacroStore: TerminalMacroStore = remember { TerminalMacroStore() },
    diffViewerStoreRegistry: DiffViewerStoreRegistry = remember(sessionCookieMirror) {
        DiffViewerStoreRegistry(
            service = SessionDiffApiClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    fastPathRouter: FastPathRouter = remember { FastPathRouter(initialLocked = appLockManager.isLocked) },
    nativeHomeStore: NativeHomeStore = remember(sessionCookieMirror) {
        NativeHomeStore(
            service = NativeFleetClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeChatStore: NativeChatStore = remember(sessionCookieMirror) {
        NativeChatStore(
            service = NativeChatClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                webSocketFactory = FastPathNetworkFactory.createStructuredWebSocketFactory(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeNotesStore: NativeNotesBrowserStore = remember(sessionCookieMirror, offlineNotesCoordinator) {
        NativeNotesBrowserStore(
            service = NativeNotesClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            offlineCache = offlineNotesCoordinator.cache,
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeStudyDeckStore: NativeStudyDeckStore = remember(sessionCookieMirror, offlineNotesCoordinator) {
        NativeStudyDeckStore(
            service = NativeStudyDeckClient(
                transport = OkHttpSameOriginTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            offlineCache = offlineNotesCoordinator.cache,
            studyQueue = offlineNotesCoordinator.studyQueue,
            initialLocked = appLockManager.isLocked,
        )
    },
    onDeviceSummaryManager: OnDeviceSummaryManager? = null,
    isInPictureInPictureMode: Boolean = false,
    lastRouteStore: LastRouteStore,
    hardwareKeyRouter: HardwareKeyRouter,
    incomingEvent: DeferredUnlockEvent?,
    onIncomingEventConsumed: () -> Unit,
    onControllerReady: (PocketWebViewController?) -> Unit,
    onActivityHooksReady: (ShellActivityHooks?) -> Unit,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val reducedMotion = rememberReducedMotionEnabled()
    val storeSnapshot by store.state.collectAsState()
    val appLockState by appLockManager.uiState.collectAsState()
    val appSearchState by appSearchIndexManager.uiState.collectAsState()
    val keepAwakeState by keepAwakeManager.uiState.collectAsState()
    val spokenCueState by spokenCueService.uiState.collectAsState()
    val offlineNotesState by offlineNotesCoordinator.uiState.collectAsState()
    val externalAutomationState by externalAutomationManager.uiState.collectAsState()
    val profileBackupState by (profileBackupManager?.uiState?.collectAsState()
        ?: remember { mutableStateOf(ProfileBackupUiState()) })
    val bubbleState by (bubbleNotificationManager?.state?.collectAsState()
        ?: remember { mutableStateOf(BubbleStateMachine()) })
    val meetingRecorderState by (meetingRecorderCoordinator?.uiState?.collectAsState()
        ?: remember { mutableStateOf(MeetingRecorderUiState()) })
    val pipState by pipStatusCoordinator.state.collectAsState()
    val liveConnectionState by nativePushCoordinator.liveConnectionState.collectAsState()
    val remotePushState by nativePushCoordinator.remotePushState.collectAsState()
    val captureQueueCounts by captureQueueCoordinator.queueCounts.collectAsState()
    val fastPathState by fastPathRouter.state.collectAsState()
    val connectivityState by connectivityObserver.uiState.collectAsState()
    val onDeviceSummaryState by (onDeviceSummaryManager?.uiState?.collectAsState()
        ?: remember { mutableStateOf(OnDeviceSummaryUiState()) })
    val layoutProfile = rememberDeviceLayoutProfile()
    val externalDisplayMetrics = rememberExternalDisplayMetrics(layoutProfile)
    val hasStylusHardware = rememberHasStylusHardware()
    val supportsNativeInk = remember(layoutProfile, hasStylusHardware) {
        NativeInkDeviceSupportPolicy.supportsNativeInk(layoutProfile, hasStylusHardware)
    }
    val activeProfile = storeSnapshot.activeProfile

    val windowInstanceId = remember { "main-${UUID.randomUUID()}" }
    val shellState = remember { WebShellState() }
    val toastPresenter = remember(coroutineScope) { ToastPresenter(coroutineScope) }
    val deferredUnlock = remember { DeferredUnlockBuffer() }
    val downloadManager = remember(activity) {
        AuthenticatedDownloadManager(
            context = activity,
            isLockedProvider = { appLockManager.isLocked },
        )
    }
    val downloadBanner by downloadManager.bannerState.collectAsState()

    var showingSwitcher by remember { mutableStateOf(false) }
    var showingDiagnostics by remember { mutableStateOf(false) }
    var showingShortcutHud by remember { mutableStateOf(false) }
    var showingCommandPalette by remember { mutableStateOf(false) }
    var showingOfflineReader by remember { mutableStateOf(false) }
    var showingQuickCapture by remember { mutableStateOf(false) }
    var quickCaptureAutoScan by remember { mutableStateOf(false) }
    var showingMeetingRecorder by remember { mutableStateOf(false) }
    var meetingRecorderInitialHostId by remember { mutableStateOf<String?>(null) }
    var meetingRecorderInitialVaultId by remember { mutableStateOf<String?>(null) }
    var showingAttentionInbox by remember { mutableStateOf(false) }
    var attentionInboxSection by remember { mutableStateOf<AttentionInboxSection?>(null) }
    var pendingInboxOpenForProfileId by remember { mutableStateOf<String?>(null) }
    val dropOverlayState = remember { NativeDropOverlayState() }
    var quickCaptureInitialHostId by remember { mutableStateOf<String?>(null) }
    var onboardingMode by remember { mutableStateOf<ServerOnboardingMode?>(null) }
    var inAppSheetUrl by remember { mutableStateOf<String?>(null) }
    var activeInkRequest by remember { mutableStateOf<NativeInkRequest?>(null) }
    var activeQuickLookRequest by remember { mutableStateOf<QuickLookRequest?>(null) }
    var activeLiveTextRequest by remember { mutableStateOf<LiveTextScanRequest?>(null) }
    var liveTextForFastPathComposer by remember { mutableStateOf(false) }
    var activeDiffViewerRequest by remember { mutableStateOf<DiffViewerOpenRequest?>(null) }
    var activeFlashcardStudyRequest by remember { mutableStateOf<FlashcardStudyRequest?>(null) }
    var activeRouteHandoffPayload by remember { mutableStateOf<RouteHandoffQRPayload?>(null) }
    var showingOnDeviceSummary by remember { mutableStateOf(false) }
    var showingMacroEditor by remember { mutableStateOf(false) }
    var isTrackpadEnabled by remember { mutableStateOf(false) }
    var trackpadMode by remember { mutableStateOf(TerminalTrackpadScrollMode.ARROWS) }
    var windowTitleMachine by remember {
        mutableStateOf(WindowTitleStateMachine(isLocked = appLockManager.isLocked))
    }
    var pendingSafSource by remember { mutableStateOf<DownloadBannerState.Completed?>(null) }
    var pendingEnableLiveConnection by remember { mutableStateOf(false) }
    var pendingEnableUnifiedPush by remember { mutableStateOf(false) }
    var pendingEnableFcm by remember { mutableStateOf(false) }
    var pendingEnableFloatingBubbles by remember { mutableStateOf(false) }
    val desktopChromeMode = remember(layoutProfile, externalDisplayMetrics) {
        DesktopChromePolicy.resolveChromeMode(layoutProfile, externalDisplayMetrics)
    }
    var desktopSidebarCollapsed by remember {
        mutableStateOf(DesktopChromePolicy.defaultSidebarCollapsed(layoutProfile, externalDisplayMetrics))
    }
    var didUserToggleSidebar by remember { mutableStateOf(false) }
    LaunchedEffect(desktopChromeMode, layoutProfile.windowWidthDp) {
        if (!didUserToggleSidebar) {
            desktopSidebarCollapsed = DesktopChromePolicy.defaultSidebarCollapsed(layoutProfile, externalDisplayMetrics)
        }
    }
    var reloadToken by remember { mutableIntStateOf(0) }
    var didAutoPromptUnlock by remember { mutableStateOf(false) }
    var previousActiveProfileId by remember { mutableStateOf<String?>(null) }
    var previousActiveProfileUrl by remember { mutableStateOf<String?>(null) }
    var webControllerRef by remember { mutableStateOf<PocketWebViewController?>(null) }
    var predictiveBackProgress by remember { mutableStateOf<PredictiveBackProgressState?>(null) }
    var tabletopExpandedFullScreen by remember { mutableStateOf(false) }
    var pendingBackupExportUri by remember { mutableStateOf<Uri?>(null) }
    var pendingBackupImportUri by remember { mutableStateOf<Uri?>(null) }
    var backupPassphraseInput by remember { mutableStateOf("") }

    LaunchedEffect(layoutProfile.isTabletopPosture) {
        if (!layoutProfile.isTabletopPosture) {
            tabletopExpandedFullScreen = false
        }
    }

    val documentScannerLauncher = rememberDocumentScannerLauncher(
        activity = activity,
        isLockedProvider = { appLockManager.isLocked },
        onResult = { payload ->
            webControllerRef?.dispatchNativeScanResult(payload)
        },
    )

    val chromeStore = remember(windowInstanceId, keepAwakeManager) {
        NativeChromeStore(
            initialLayoutMode = NativeDockStateMachine.resolveLayoutMode(layoutProfile),
            initialLargeScreen = layoutProfile.supportsMultiWindow,
            isPresentedAsSheet = false,
            initialLocked = appLockManager.isLocked,
            keepAwakeManager = keepAwakeManager,
            onDockInsetVisibilityChanged = { visible ->
                webControllerRef?.syncNativeDockVisibilityAttribute(visible)
            },
            onVoiceNowPlayingChanged = { snapshot ->
                audioFocusManager.updateNowPlaying(windowInstanceId, snapshot)
            },
            onWarningHaptic = {
                hapticsManager.trigger(
                    style = NativeHapticStyle.WARNING,
                    isLocked = appLockManager.isLocked,
                    view = webControllerRef?.webView,
                )
            },
            onVoiceModeHaptic = { style ->
                hapticsManager.trigger(
                    style = style,
                    isLocked = appLockManager.isLocked,
                    view = webControllerRef?.webView,
                )
            },
        )
    }

    // Track IME soft keyboard visibility before `.imePadding()` consumes the window insets.
    val density = LocalDensity.current
    val imeBottomPx = WindowInsets.ime.getBottom(density)
    val navBarsBottomPx = WindowInsets.navigationBars.getBottom(density)
    val imeVisibleHeightDp = with(density) { (imeBottomPx - navBarsBottomPx).coerceAtLeast(0).toDp() }
    val isSoftKeyboardOpen = NativeDockStateMachine.isSoftKeyboardOpen(imeVisibleHeightDp.value)

    val latestLayoutProfile by rememberUpdatedState(layoutProfile)
    val latestSupportsNativeInk by rememberUpdatedState(supportsNativeInk)
    val latestActiveProfile by rememberUpdatedState(activeProfile)
    val hasNativeModalNow = onboardingMode != null ||
        showingSwitcher ||
        showingDiagnostics ||
        showingShortcutHud ||
        showingCommandPalette ||
        showingOfflineReader ||
        showingQuickCapture ||
        showingMeetingRecorder ||
        showingAttentionInbox ||
        chromeStore.isVoiceModePresented ||
        inAppSheetUrl != null ||
        activeInkRequest != null ||
        activeQuickLookRequest != null ||
        activeLiveTextRequest != null ||
        activeDiffViewerRequest != null ||
        activeFlashcardStudyRequest != null ||
        activeRouteHandoffPayload != null ||
        showingOnDeviceSummary ||
        showingMacroEditor
    val latestHasNativeModal by rememberUpdatedState(hasNativeModalNow)

    val notificationPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        localNotificationManager.onPermissionResult(granted)
        if (pendingEnableLiveConnection) {
            pendingEnableLiveConnection = false
            if (granted) {
                nativePushCoordinator.setBackgroundLiveConnectionEnabled(true)
            }
        }
        if (pendingEnableUnifiedPush) {
            pendingEnableUnifiedPush = false
            if (granted) {
                nativePushCoordinator.setUnifiedPushEnabled(true)
            }
        }
        if (pendingEnableFcm) {
            pendingEnableFcm = false
            if (granted) {
                nativePushCoordinator.setFcmEnabled(true)
            }
        }
        if (pendingEnableFloatingBubbles) {
            pendingEnableFloatingBubbles = false
            if (granted) {
                bubbleNotificationManager?.setEnabled(true)
            }
        }
    }

    val safCreateDocLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
        contract = CreateDocumentWithMimeContract(),
    ) { destUri ->
        val source = pendingSafSource
        pendingSafSource = null
        if (destUri != null && source != null && !appLockManager.isLocked) {
            downloadManager.copyToSafUri(
                sourceUri = source.savedUri,
                destinationUri = destUri,
                filename = source.filename,
                mimeType = source.mimeType,
            )
        }
    }

    val backupExportLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
        contract = CreateDocumentWithMimeContract(),
    ) { destUri ->
        if (destUri != null && AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
            backupPassphraseInput = ""
            pendingBackupExportUri = destUri
        }
    }

    val backupImportLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_OPEN_DOCUMENT,
        contract = ActivityResultContracts.OpenDocument(),
    ) { srcUri ->
        if (srcUri != null && AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
            backupPassphraseInput = ""
            pendingBackupImportUri = srcUri
        }
    }

    val webFileChooserLauncher = rememberWebViewFileChooserLauncher(
        isLockedProvider = { appLockManager.isLocked },
    )
    val webMediaPermissionLauncher = rememberWebViewMediaPermissionLauncher()

    fun requestPostNotificationsOnce() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    fun routeNewWindowUrl(urlString: String) {
        val profile = latestActiveProfile ?: return
        val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
        val decision = URLRoutingPolicy.classifyNewWindow(
            urlString = urlString,
            originGuard = guard,
            supportsMultiWindow = latestLayoutProfile.supportsMultiWindow,
        )
        when (decision) {
            is NewWindowRoutingDecision.OpenAdjacentWindow -> {
                val launched = MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = profile.id,
                        urlString = decision.urlString,
                        isBreakout = decision.isBreakout,
                    ),
                    originGuard = guard,
                    isLocked = appLockManager.isLocked,
                )
                if (!launched) {
                    inAppSheetUrl = decision.urlString
                }
            }

            is NewWindowRoutingDecision.PresentInAppSheet -> {
                if (!appLockManager.isLocked) {
                    inAppSheetUrl = decision.urlString
                }
            }

            is NewWindowRoutingDecision.NavigateInPlace -> {
                webControllerRef?.loadSameOriginUrl(decision.urlString)
            }

            is NewWindowRoutingDecision.OpenCustomTab -> {
                webControllerRef?.openExternalUrlInCustomTab(decision.urlString)
            }

            is NewWindowRoutingDecision.OpenSystemUrl -> {
                webControllerRef?.openSystemUrl(decision.urlString)
            }

            NewWindowRoutingDecision.Ignore -> Unit
        }
    }

    fun launchNewAdjacentWindowForCurrentPage() {
        val profile = latestActiveProfile ?: return
        val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
        val current = shellState.currentUrl?.takeIf { guard?.isSameOriginNavigation(it) == true }
            ?: profile.urlString
        MultiWindowLauncher.launchAdjacentWindow(
            activity = activity,
            request = WindowLaunchRequest(
                profileId = profile.id,
                urlString = current,
                isBreakout = URLRoutingPolicy.isBreakoutOrMultiWindowUrl(current),
            ),
            originGuard = guard,
            isLocked = appLockManager.isLocked,
        )
    }

    fun launchIndependentDesktopWindow(target: DesktopWindowLaunchTarget) {
        val profile = latestActiveProfile ?: return
        val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
        val current = shellState.currentUrl?.takeIf { guard?.isSameOriginNavigation(it) == true }
            ?: profile.urlString
        MultiWindowLauncher.launchIndependentWindow(
            activity = activity,
            target = target,
            profile = profile,
            currentUrl = current,
            originGuard = guard,
            isLocked = appLockManager.isLocked,
        )
    }

    fun dispatchResolvedRoute(
        hashRoute: String,
        action: DeepLinkAction?,
        prefersAdjacentWindow: Boolean,
        notificationTag: String? = null,
        targetProfile: ServerProfile? = null,
    ) {
        val profile = targetProfile ?: store.activeProfile ?: latestActiveProfile ?: return
        val guard = OriginGuard.fromUrlString(profile.urlString)

        if (prefersAdjacentWindow && latestLayoutProfile.supportsMultiWindow) {
            val fullUrl = DeepLinkRouter.buildUrl(profile.urlString, hashRoute)
            if (fullUrl != null) {
                val launched = MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = profile.id,
                        urlString = fullUrl,
                        isBreakout = true,
                    ),
                    originGuard = guard,
                    isLocked = appLockManager.isLocked,
                )
                if (launched) return
            }
        }

        if (action == DeepLinkAction.NATIVE_CAPTURE) {
            if (!appLockManager.isLocked) {
                quickCaptureInitialHostId = DeepLinkRouter.extractHostId(hashRoute)
                quickCaptureAutoScan = false
                showingQuickCapture = true
            }
            return
        }

        if (action == DeepLinkAction.SCAN_DOCUMENT) {
            if (!appLockManager.isLocked) {
                quickCaptureInitialHostId = DeepLinkRouter.extractHostId(hashRoute)
                quickCaptureAutoScan = true
                showingQuickCapture = true
            }
            return
        }

        if (action == DeepLinkAction.MEETING_RECORDER) {
            if (AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockManager.isLocked)) {
                showingSwitcher = false
                showingDiagnostics = false
                showingShortcutHud = false
                showingCommandPalette = false
                showingOfflineReader = false
                showingQuickCapture = false
                showingAttentionInbox = false
                meetingRecorderInitialHostId = DeepLinkRouter.extractHostId(hashRoute)
                meetingRecorderInitialVaultId = null
                showingMeetingRecorder = true
            }
            return
        }

        if (action == DeepLinkAction.OPEN_INBOX) {
            if (AppLockPolicy.allowsAttentionInboxPresentation(isLocked = appLockManager.isLocked)) {
                showingSwitcher = false
                showingDiagnostics = false
                showingShortcutHud = false
                showingCommandPalette = false
                showingOfflineReader = false
                showingQuickCapture = false
                attentionInboxSection = null
                showingAttentionInbox = true
            }
            return
        }

        val actionWire = action?.wireName

        val dispatched = webControllerRef?.dispatchNavigateEvent(
            route = hashRoute.ifEmpty { null },
            action = actionWire,
            notificationTag = notificationTag,
            expectedProfileId = profile.id,
        ) == true

        if (!dispatched && hashRoute.isNotEmpty() && webControllerRef?.currentOriginGuard?.allowedOrigin == profile.origin) {
            val fullUrl = DeepLinkRouter.buildUrl(profile.urlString, hashRoute)
            if (fullUrl != null) {
                webControllerRef?.loadSameOriginUrl(fullUrl)
            }
        }
    }

    fun tryOpenNativeNotesTabInFastPath(): Boolean {
        if (!fastPathRouter.currentState.isFastPathEnabled ||
            !AppLockPolicy.allowsNativeNotesPresentation(isLocked = appLockManager.isLocked)
        ) {
            return false
        }
        val firstVault = nativeHomeStore.currentState.vaults.firstOrNull()
            ?: NativeVaultTreeBuilder.syntheticFleetVaults(offlineNotesCoordinator.uiState.value.cachedNotes)
                .firstOrNull()
            ?: return false
        nativeChatStore.closeActiveTarget()
        fastPathRouter.selectNativeTarget(
            FastPathTargetSelection.NotesVault(
                vaultId = firstVault.vaultId,
                hostId = firstVault.hostId,
                name = firstVault.name,
            ),
        )
        return true
    }

    fun selectDockTabNow(tab: com.shifamily.pocketagent.core.NativeDockTab): Boolean {
        if (appLockManager.isLocked) return false
        val profile = latestActiveProfile ?: return false
        val isHub = chromeStore.dock.nav.isHub || profile.kind == ServerKind.HUB
        if (tab == com.shifamily.pocketagent.core.NativeDockTab.HUB && !isHub) {
            return false
        }
        if (tab == com.shifamily.pocketagent.core.NativeDockTab.NOTES && tryOpenNativeNotesTabInFastPath()) {
            return true
        }
        val chromeAction = chromeStore.dock.actionForTabTap(tab)
        if (chromeAction != null && webControllerRef?.dispatchNativeChromeAction(chromeAction) == true) {
            return true
        }
        val hash = DesktopChromePolicy.hashRouteForTab(tab, isHub = isHub)
        dispatchResolvedRoute(
            hashRoute = hash,
            action = null,
            prefersAdjacentWindow = false,
            targetProfile = profile,
        )
        return true
    }

    fun openFlashcardStudyIfUnlocked(
        vaultId: String?,
        vaultName: String,
        hostId: String?,
        focusPath: String?,
    ) {
        if (!AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = appLockManager.isLocked)) return
        if ((store.activeProfile ?: latestActiveProfile) == null) return
        showingSwitcher = false
        showingDiagnostics = false
        showingShortcutHud = false
        showingCommandPalette = false
        showingOfflineReader = false
        activeFlashcardStudyRequest = null
        showingQuickCapture = false
        showingAttentionInbox = false
        attentionInboxSection = null
        activeDiffViewerRequest = null
        onboardingMode = null
        inAppSheetUrl = null
        activeFlashcardStudyRequest = FlashcardStudyRequest(
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            focusPath = focusPath,
        )
    }

    fun openAttentionInboxIfUnlocked(
        section: AttentionInboxSection? = null,
        profile: ServerProfile? = store.activeProfile ?: latestActiveProfile,
    ) {
        if (!AppLockPolicy.allowsAttentionInboxPresentation(isLocked = appLockManager.isLocked)) return
        if (profile == null) return
        showingSwitcher = false
        showingDiagnostics = false
        showingShortcutHud = false
        showingCommandPalette = false
        showingOfflineReader = false
        activeFlashcardStudyRequest = null
        showingQuickCapture = false
        onboardingMode = null
        inAppSheetUrl = null
        attentionInboxSection = section
        showingAttentionInbox = true
    }

    fun openVoiceModeOverlay(
        profile: ServerProfile?,
        mode: NativeVoiceMode? = null,
        hostLabel: String? = null,
        hostId: String? = null,
        triggerWebStart: Boolean,
    ) {
        if (!AppLockPolicy.allowsVoiceModePresentation(isLocked = appLockManager.isLocked)) return
        val active = profile ?: return
        showingSwitcher = false
        showingDiagnostics = false
        showingShortcutHud = false
        showingCommandPalette = false
        showingOfflineReader = false
        activeFlashcardStudyRequest = null
        showingQuickCapture = false
        showingAttentionInbox = false
        onboardingMode = null
        inAppSheetUrl = null
        val effectiveHost = hostLabel ?: SpokenCuePolicy.validateHostLabel(active.name)
        val opened = chromeStore.openVoiceMode(
            mode = mode ?: chromeStore.voice.voice.mode,
            hostLabel = effectiveHost,
        )
        if (!opened || !triggerWebStart) return
        val resolved = DeepLinkRouter.resolve(
            action = QuickAction.VOICE_MODE,
            context = lastRouteStore.contextFor(active),
            hostId = hostId,
        )
        dispatchResolvedRoute(
            hashRoute = resolved.hashRoute,
            action = DeepLinkAction.VOICE_MODE,
            prefersAdjacentWindow = false,
        )
    }

    fun handleDeepLinkNow(link: PocketAgentDeepLink) {
        when (link) {
            PocketAgentDeepLink.OpenSwitcher -> {
                if (!appLockManager.isLocked) {
                    showingSwitcher = true
                }
            }

            is PocketAgentDeepLink.PrefillServer -> {
                val existing = store.profileMatchingUrl(link.urlString)
                if (existing != null) {
                    store.select(existing.id)
                } else {
                    onboardingMode = ServerOnboardingMode.Add(
                        prefillUrl = link.urlString,
                        prefillName = link.name,
                    )
                }
            }

            is PocketAgentDeepLink.PairServer -> {
                val origin = Origin.fromUrlString(link.urlString)
                if (origin != null) {
                    showingSwitcher = false
                    showingAttentionInbox = false
                    onboardingMode = ServerOnboardingMode.Pair(
                        QRPairingPayload(
                            normalizedUrlString = link.urlString,
                            origin = origin,
                            name = link.name,
                        ),
                    )
                }
            }

            is PocketAgentDeepLink.OpenSpotlightTarget -> {
                val matchingProfile = store.profiles.firstOrNull {
                    it.id.equals(link.target.serverId, ignoreCase = true)
                }
                if (matchingProfile != null && matchingProfile.id != store.activeProfileId) {
                    store.select(matchingProfile.id)
                }
                val profile = matchingProfile ?: store.activeProfile ?: latestActiveProfile ?: return
                val resolved = DeepLinkRouter.resolve(link, lastRouteStore.contextFor(profile)) ?: return
                dispatchResolvedRoute(
                    hashRoute = resolved.hashRoute,
                    action = resolved.action,
                    prefersAdjacentWindow = resolved.prefersAdjacentWindowOnLargeScreen,
                    targetProfile = profile,
                )
            }

            is PocketAgentDeepLink.OpenDiffViewer -> {
                if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked) &&
                    latestActiveProfile != null
                ) {
                    showingSwitcher = false
                    showingDiagnostics = false
                    showingShortcutHud = false
                    showingCommandPalette = false
                    showingOfflineReader = false
                    activeFlashcardStudyRequest = null
                    showingQuickCapture = false
                    showingAttentionInbox = false
                    showingMacroEditor = false
                    activeRouteHandoffPayload = null
                    showingOnDeviceSummary = false
                    activeDiffViewerRequest = link.request
                }
            }

            is PocketAgentDeepLink.HandoffRoute -> {
                val payload = link.payload
                val matched = store.profiles.firstOrNull { it.origin == payload.origin }
                if (matched != null) {
                    showingSwitcher = false
                    showingDiagnostics = false
                    showingShortcutHud = false
                    showingCommandPalette = false
                    showingOfflineReader = false
                    activeFlashcardStudyRequest = null
                    showingQuickCapture = false
                    showingAttentionInbox = false
                    showingMacroEditor = false
                    activeRouteHandoffPayload = null
                    showingOnDeviceSummary = false
                    onboardingMode = null
                    inAppSheetUrl = null
                    if (matched.id != store.activeProfileId) {
                        store.select(matched.id)
                    }
                    if (fastPathRouter.currentState.shouldShowNativeSurface) {
                        fastPathRouter.handoffToWebView(WebViewHandoffReason.ROUTE)
                    }
                    dispatchResolvedRoute(
                        hashRoute = payload.hashRoute,
                        action = null,
                        prefersAdjacentWindow = false,
                        targetProfile = matched,
                    )
                } else {
                    showingSwitcher = false
                    activeRouteHandoffPayload = null
                    onboardingMode = ServerOnboardingMode.Add(
                        prefillUrl = payload.normalizedOriginString,
                    )
                    toastPresenter.show(
                        NativeToastPayload(
                            NativeToastKind.INFO,
                            "Add this server to open the handed-off view",
                        ),
                        isLocked = appLockManager.isLocked,
                    )
                }
            }

            is PocketAgentDeepLink.OpenRoute,
            is PocketAgentDeepLink.RunQuickAction,
            -> {
                if (link is PocketAgentDeepLink.RunQuickAction && link.action == QuickAction.NATIVE_CAPTURE) {
                    if (!appLockManager.isLocked) {
                        quickCaptureInitialHostId = link.hostId
                        quickCaptureAutoScan = false
                        showingQuickCapture = true
                    }
                    return
                }
                if (link is PocketAgentDeepLink.RunQuickAction && link.action == QuickAction.SCAN_DOCUMENT) {
                    if (!appLockManager.isLocked) {
                        quickCaptureInitialHostId = link.hostId
                        quickCaptureAutoScan = true
                        showingQuickCapture = true
                    }
                    return
                }
                if (link is PocketAgentDeepLink.RunQuickAction && link.action == QuickAction.MEETING_RECORDER) {
                    if (AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockManager.isLocked)) {
                        showingSwitcher = false
                        showingDiagnostics = false
                        showingShortcutHud = false
                        showingCommandPalette = false
                        showingOfflineReader = false
                        showingQuickCapture = false
                        showingAttentionInbox = false
                        meetingRecorderInitialHostId = link.hostId
                        meetingRecorderInitialVaultId = link.vaultId
                        showingMeetingRecorder = true
                    }
                    return
                }
                if (link is PocketAgentDeepLink.RunQuickAction && link.action == QuickAction.OPEN_INBOX) {
                    openAttentionInboxIfUnlocked(section = null)
                    return
                }
                if (link is PocketAgentDeepLink.RunQuickAction && link.action == QuickAction.VOICE_MODE) {
                    openVoiceModeOverlay(
                        profile = latestActiveProfile,
                        hostId = link.hostId,
                        triggerWebStart = true,
                    )
                    return
                }
                val profile = latestActiveProfile ?: return
                val ctx = lastRouteStore.contextFor(profile)
                val resolved = DeepLinkRouter.resolve(link, ctx) ?: return
                dispatchResolvedRoute(
                    hashRoute = resolved.hashRoute,
                    action = resolved.action,
                    prefersAdjacentWindow = resolved.prefersAdjacentWindowOnLargeScreen,
                )
            }
        }
    }

    fun handleNotificationTapNow(tap: DeferredUnlockEvent.NotificationTap) {
        val resolution = NotificationTapTargetResolver.resolve(
            tap = tap,
            profiles = store.profiles,
            currentActiveProfileId = store.activeProfileId,
            fallbackOriginForServerId = nativePushCoordinator.originForServerId(tap.serverId),
        )
        if (resolution !is NotificationTapResolution.Navigate) return

        if (resolution.requiresServerSwitch) {
            store.select(resolution.targetProfile.id)
        }
        // Always compare against the store's live newly-selected profile (never stale recomposition state).
        val selectedProfile = store.activeProfile ?: return
        if (selectedProfile.id != resolution.targetProfile.id) {
            return
        }

        if (resolution.action == DeepLinkAction.OPEN_INBOX || resolution.hashRoute == "#/inbox") {
            if (resolution.requiresServerSwitch) {
                pendingInboxOpenForProfileId = selectedProfile.id
            } else {
                openAttentionInboxIfUnlocked(section = null, profile = selectedProfile)
            }
            return
        }

        showingSwitcher = false
        showingDiagnostics = false
        showingShortcutHud = false
        inAppSheetUrl = null

        dispatchResolvedRoute(
            hashRoute = resolution.hashRoute,
            action = resolution.action,
            prefersAdjacentWindow = resolution.prefersAdjacentWindow,
            notificationTag = resolution.notificationTag,
            targetProfile = selectedProfile,
        )
    }

    fun routeIncomingEvent(event: DeferredUnlockEvent) {
        when (deferredUnlock.enqueue(event, isLocked = appLockManager.isLocked)) {
            AppLockAction.ALLOW -> when (event) {
                is DeferredUnlockEvent.DeepLink -> handleDeepLinkNow(event.link)
                is DeferredUnlockEvent.NotificationTap -> handleNotificationTapNow(event)
            }

            AppLockAction.DEFER_UNTIL_UNLOCKED,
            AppLockAction.DENY,
            -> Unit
        }
    }

    fun handleHardwareAction(action: HardwareKeyAction): Boolean {
        if (appLockManager.isLocked) return false
        if (onboardingMode != null) return false
        return when (action) {
            is HardwareKeyAction.ForwardToWeb -> {
                webControllerRef?.dispatchNativeKey(action.payload) == true
            }

            is HardwareKeyAction.SelectTab -> {
                selectDockTabNow(action.tab)
            }

            HardwareKeyAction.OpenCommandPalette -> {
                if (latestActiveProfile == null) {
                    false
                } else {
                    showingSwitcher = false
                    showingShortcutHud = false
                    showingCommandPalette = !showingCommandPalette
                    true
                }
            }

            HardwareKeyAction.Reload -> {
                reloadToken += 1
                true
            }

            HardwareKeyAction.NavigateBack -> {
                webControllerRef?.goBackSameOriginOrDispatchFallback() == true
            }

            HardwareKeyAction.NewWindow -> {
                if (!latestLayoutProfile.supportsMultiWindow) {
                    false
                } else {
                    launchNewAdjacentWindowForCurrentPage()
                    true
                }
            }

            HardwareKeyAction.OpenServerSwitcher -> {
                showingShortcutHud = false
                showingSwitcher = !showingSwitcher
                true
            }

            HardwareKeyAction.ToggleShortcutHud -> {
                showingSwitcher = false
                showingShortcutHud = !showingShortcutHud
                true
            }

            HardwareKeyAction.LockApp -> {
                if (appLockManager.isEnabled) {
                    showingShortcutHud = false
                    showingSwitcher = false
                    appLockManager.lockIfEnabled()
                    true
                } else {
                    false
                }
            }
        }
    }

    fun handleDownloadStart(
        url: String,
        userAgent: String,
        contentDisposition: String,
        mimeType: String,
        sourceController: PocketWebViewController? = webControllerRef,
    ) {
        val effectiveController = sourceController ?: webControllerRef
        val guard = effectiveController?.currentOriginGuard
            ?: (store.activeProfile ?: latestActiveProfile)?.let { OriginGuard.fromUrlString(it.urlString) }
        val pageUrl = effectiveController?.currentLiveUrl
            ?: if (effectiveController == webControllerRef) shellState.currentUrl else null
        handleWebDownloadRequest(
            url = url,
            userAgent = userAgent,
            contentDisposition = contentDisposition,
            mimeType = mimeType,
            originGuard = guard,
            pageUrl = pageUrl,
            downloadManager = downloadManager,
            webController = effectiveController,
        )
    }

    fun handleCommandPaletteSelection(item: CommandPaletteItem, openInNewWindow: Boolean) {
        if (appLockManager.isLocked) return
        showingCommandPalette = false
        val profile = latestActiveProfile ?: return

        when (item.builtInAction) {
            CommandPaletteBuiltInAction.QUICK_CAPTURE -> {
                quickCaptureInitialHostId = null
                showingQuickCapture = true
                return
            }

            CommandPaletteBuiltInAction.SWITCH_SERVER -> {
                showingSwitcher = true
                return
            }

            CommandPaletteBuiltInAction.NEW_WINDOW -> {
                if (latestLayoutProfile.supportsMultiWindow) {
                    launchNewAdjacentWindowForCurrentPage()
                }
                return
            }

            CommandPaletteBuiltInAction.OPEN_OFFLINE_READER -> {
                if (offlineNotesCoordinator.isEnabled) {
                    showingOfflineReader = true
                }
                return
            }

            CommandPaletteBuiltInAction.OPEN_APPROVALS -> {
                val approvalsHash = if (profile.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
                dispatchResolvedRoute(
                    hashRoute = approvalsHash,
                    action = null,
                    prefersAdjacentWindow = openInNewWindow && latestLayoutProfile.supportsMultiWindow,
                )
                return
            }

            null -> Unit
        }

        val targetServerId = item.serverProfileId
        if (targetServerId != null) {
            val targetProfile = store.profile(targetServerId) ?: return
            val hasNestedRoute = item.route.isNotBlank() && item.route != "#/"
            if (openInNewWindow && latestLayoutProfile.supportsMultiWindow) {
                val targetUrl = DeepLinkRouter.buildUrl(targetProfile.urlString, item.route)
                    ?: targetProfile.urlString
                val guard = OriginGuard.fromUrlString(targetProfile.urlString)
                MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = targetProfile.id,
                        urlString = targetUrl,
                        isBreakout = hasNestedRoute,
                    ),
                    originGuard = guard,
                    isLocked = appLockManager.isLocked,
                )
            } else {
                if (targetProfile.id != store.activeProfileId) {
                    store.select(targetProfile.id)
                }
                if (hasNestedRoute) {
                    dispatchResolvedRoute(
                        hashRoute = item.route,
                        action = null,
                        prefersAdjacentWindow = false,
                        targetProfile = targetProfile,
                    )
                }
            }
            return
        }

        dispatchResolvedRoute(
            hashRoute = item.route,
            action = null,
            prefersAdjacentWindow = openInNewWindow && latestLayoutProfile.supportsMultiWindow,
        )
    }

    fun canAcceptNativeDropNow(): Boolean {
        val profile = latestActiveProfile
        val guard = webControllerRef?.currentOriginGuard
            ?: profile?.let { OriginGuard.fromUrlString(it.urlString) }
        return DropEligibilityPolicy.canAcceptDrop(
            isLocked = appLockManager.isLocked,
            hasActiveServer = profile != null,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = latestHasNativeModal,
            currentUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl,
            originGuard = guard,
        )
    }

    val controller = remember(activity, webCacheManager) {
        PocketWebViewController(
            context = activity,
            shellState = shellState,
            isLockedProvider = { appLockManager.isLocked },
            isSpotlightEnabledProvider = { appSearchIndexManager.isEnabled },
            isOfflineNotesEnabledProvider = { offlineNotesCoordinator.isEnabled },
            isNativeDropEligibleProvider = { canAcceptNativeDropNow() },
            webCacheManager = webCacheManager,
            hapticsManager = hapticsManager,
            isTerminalPinchEligibleProvider = {
                val profile = latestActiveProfile
                val guard = webControllerRef?.currentOriginGuard
                    ?: profile?.let { OriginGuard.fromUrlString(it.urlString) }
                TerminalPinchEligibilityPolicy.shouldEnablePinch(
                    isLocked = appLockManager.isLocked,
                    hasActiveServer = profile != null,
                    hasLoadError = shellState.loadError != null,
                    hasNativeModal = latestHasNativeModal,
                    isTerminalFocused = shellState.isTerminalFocused,
                    navRouteKind = chromeStore.dock.nav.routeKind,
                    currentUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl,
                    originGuard = guard,
                )
            },
            onDidFinishLoad = { profileId, epochMs ->
                store.updateProbeMetadata(id = profileId, connectedAtEpochMs = epochMs)
                val loadedProfile = store.profile(profileId) ?: latestActiveProfile
                if (loadedProfile != null) {
                    loadedProfile.origin?.let { sessionCookieMirror.syncFromCookieManager(it) }
                    nativePushCoordinator.onActiveProfileChanged(loadedProfile)
                }
            },
            onLaunchFileChooser = { intent, callback ->
                webFileChooserLauncher.launch(intent, callback)
            },
            onRequestMediaPermissions = { permissions, callback ->
                webMediaPermissionLauncher.request(permissions, callback)
            },
            onBridgeMessage = { message ->
                when (message) {
                    is BridgeMessage.SetAuthenticated -> {
                        chromeStore.setAuthenticated(message.authenticated)
                        pipStatusCoordinator.setAuthenticated(message.authenticated)
                        spokenCueService.setAuthenticated(message.authenticated)
                        windowTitleMachine = windowTitleMachine.withAuthenticated(message.authenticated)
                        nativePushCoordinator.setAuthenticated(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                        )
                        bubbleNotificationManager?.onAuthenticatedChanged(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                        )
                        entityCoordinator?.onAuthenticatedChanged(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                        )
                        if (!message.authenticated) {
                            activeRouteHandoffPayload = null
                            showingOnDeviceSummary = false
                            onDeviceSummaryManager?.clearAll()
                            latestActiveProfile?.id?.let { desktopWindowRegistry?.detachWindowsOnLogout(it) }
                        }
                        captureQueueCoordinator.onAuthenticated(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                        )
                        widgetCoordinator.onAuthenticated(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                        )
                        watchDataLayerBridge?.handleAuthenticatedChanged(
                            authenticated = message.authenticated,
                            profile = latestActiveProfile,
                            isLocked = appLockManager.isLocked,
                        )
                        if (!message.authenticated) {
                            appLockManager.clearExpectedExternalActivityLease()
                            toastPresenter.dismiss()
                            webControllerRef?.clearPendingNetworkChange()
                            webControllerRef?.clearPendingCommandPaletteResync()
                            webControllerRef?.clearPendingOfflineNotesResync()
                            webControllerRef?.clearPendingNavigate()
                            keepAwakeManager.handleLogout(
                                ownerId = windowInstanceId,
                                profileId = latestActiveProfile?.id,
                            )
                            liveUpdateNotificationManager.clearAll()
                            appSearchIndexManager.handleLogout(latestActiveProfile)
                            commandPaletteStore.handleLogout(latestActiveProfile)
                            attentionInboxStore.setAuthenticated(false)
                            offlineNotesCoordinator.handleLogout(latestActiveProfile)
                            externalAutomationManager.handleLogout()
                            diffViewerStoreRegistry.handleLogout()
                            fastPathRouter.handleAuthenticatedChanged(false)
                            nativeHomeStore.setAuthenticated(false)
                            nativeChatStore.setAuthenticated(false)
                            nativeNotesStore.setAuthenticated(false)
                            nativeStudyDeckStore.setAuthenticated(false)
                            activeDiffViewerRequest = null
                            activeFlashcardStudyRequest = null
                            showingMacroEditor = false
                            isTrackpadEnabled = false
                            showingCommandPalette = false
                            showingOfflineReader = false
                            showingAttentionInbox = false
                        } else {
                            latestActiveProfile?.origin?.let { sessionCookieMirror.syncFromCookieManager(it) }
                            appSearchIndexManager.handleLogin(
                                profile = latestActiveProfile,
                                isLocked = appLockManager.isLocked,
                            )
                            commandPaletteStore.handleLogin(latestActiveProfile)
                            attentionInboxStore.setAuthenticated(true)
                            offlineNotesCoordinator.handleLogin(
                                profile = latestActiveProfile,
                                isLocked = appLockManager.isLocked,
                            )
                            nativeHomeStore.setAuthenticated(true)
                            nativeChatStore.setAuthenticated(true)
                            nativeNotesStore.setAuthenticated(true)
                            nativeStudyDeckStore.setAuthenticated(true)
                            fastPathRouter.handleAuthenticatedChanged(true)
                        }
                    }

                    is BridgeMessage.SyncCommandPaletteIndex -> {
                        if (appLockManager.isLocked) {
                            commandPaletteStore.deferWebItems(message.request, latestActiveProfile)
                        } else {
                            commandPaletteStore.syncWebItems(
                                request = message.request,
                                profile = latestActiveProfile,
                                isLockedOverride = appLockManager.isLocked,
                            )
                        }
                    }

                    is BridgeMessage.SyncOfflineNote -> {
                        offlineNotesCoordinator.receiveOfflineNote(
                            request = message.request,
                            profile = latestActiveProfile,
                            isLocked = appLockManager.isLocked,
                        )
                    }

                    is BridgeMessage.SyncSpotlightItems -> {
                        if (appLockManager.isLocked) {
                            appSearchIndexManager.deferWebItems(message.request, latestActiveProfile)
                        } else {
                            appSearchIndexManager.syncWebItems(
                                request = message.request,
                                profile = latestActiveProfile,
                                isLocked = appLockManager.isLocked,
                            )
                        }
                    }

                    is BridgeMessage.OpenDocumentScanner -> {
                        val req = message.request
                        when {
                            appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativeScanResult(
                                    DocumentScanResultPayload.cancelled(
                                        req.requestId,
                                        DocumentScanCancelReason.LOCKED,
                                    ),
                                )
                            }

                            showingSwitcher ||
                                showingShortcutHud ||
                                showingCommandPalette ||
                                showingOfflineReader ||
                                activeFlashcardStudyRequest != null ||
                                showingQuickCapture ||
                                onboardingMode != null ||
                                inAppSheetUrl != null ||
                                activeInkRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                documentScannerLauncher.isActive -> {
                                webControllerRef?.dispatchNativeScanResult(
                                    DocumentScanResultPayload.cancelled(
                                        req.requestId,
                                        DocumentScanCancelReason.BUSY,
                                    ),
                                )
                            }

                            else -> {
                                documentScannerLauncher.launch(req)
                            }
                        }
                    }

                    is BridgeMessage.OpenLiveTextScanner -> {
                        val req = message.request
                        val isBusy = showingSwitcher ||
                            showingShortcutHud ||
                            showingCommandPalette ||
                            showingOfflineReader ||
                            activeFlashcardStudyRequest != null ||
                            showingQuickCapture ||
                            showingAttentionInbox ||
                            chromeStore.isVoiceModePresented ||
                            onboardingMode != null ||
                            inAppSheetUrl != null ||
                            activeInkRequest != null ||
                            activeQuickLookRequest != null ||
                            activeLiveTextRequest != null ||
                            documentScannerLauncher.isActive
                        when (
                            val decision = LiveTextScannerPolicy.evaluateLaunch(
                                isLocked = appLockManager.isLocked,
                                isBusyWithOtherModal = isBusy,
                                hasCameraHardware = LiveTextScannerCapabilityHelper.hasCameraHardware(activity),
                            )
                        ) {
                            LiveTextPostAuthDecision.Present -> {
                                activeLiveTextRequest = req
                            }

                            is LiveTextPostAuthDecision.Cancel -> {
                                webControllerRef?.dispatchNativeLiveTextResult(
                                    LiveTextScanResultPayload.cancelled(req.requestId, decision.reason),
                                )
                            }

                            LiveTextPostAuthDecision.DropStale -> Unit
                        }
                    }

                    is BridgeMessage.SetPiPMonitor -> {
                        if (!appLockManager.isLocked || !message.active) {
                            pipStatusCoordinator.requestExplicitPiP(message.active)
                        }
                    }

                    is BridgeMessage.SyncPiPStatus -> {
                        pipStatusCoordinator.applyStatus(message.payload)
                    }

                    is BridgeMessage.OpenQuickLook -> {
                        val req = message.request
                        when {
                            appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativeQuickLookResult(
                                    QuickLookResultPayload.cancelled(
                                        req.requestId,
                                        QuickLookCancelReason.LOCKED,
                                    ),
                                )
                            }

                            showingSwitcher ||
                                showingShortcutHud ||
                                showingCommandPalette ||
                                showingOfflineReader ||
                                activeFlashcardStudyRequest != null ||
                                showingQuickCapture ||
                                onboardingMode != null ||
                                inAppSheetUrl != null ||
                                activeInkRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                documentScannerLauncher.isActive -> {
                                webControllerRef?.dispatchNativeQuickLookResult(
                                    QuickLookResultPayload.cancelled(
                                        req.requestId,
                                        QuickLookCancelReason.BUSY,
                                    ),
                                )
                            }

                            else -> {
                                activeQuickLookRequest = req
                            }
                        }
                    }

                    is BridgeMessage.SyncNavState -> {
                        chromeStore.applyNavState(message.payload)
                        pipStatusCoordinator.applyNavCounts(
                            runningAgents = message.payload.runningAgents,
                            pendingApprovals = message.payload.pendingApprovals,
                            isHub = message.payload.isHub,
                        )
                    }

                    is BridgeMessage.ShowApprovalBanner -> {
                        chromeStore.applyShowApprovalBanner(message.payload)
                        watchDataLayerBridge?.handleApprovalBannerShown(
                            banner = message.payload,
                            profile = latestActiveProfile,
                            isLocked = appLockManager.isLocked,
                        )
                        if (bubbleNotificationManager?.isEnabled == true && !appLockManager.isLocked) {
                            val active = latestActiveProfile
                            if (active != null) {
                                bubbleNotificationManager.postApprovalBubble(
                                    item = AttentionApprovalItem(
                                        approvalId = message.payload.approvalId,
                                        sessionId = message.payload.sessionId,
                                        hostId = message.payload.hostId,
                                        hostLabel = active.name,
                                        agentKind = message.payload.agentKind,
                                        title = message.payload.agentKind.shortLabel,
                                        route = message.payload.url,
                                    ),
                                    profile = active,
                                    autoExpand = false,
                                )
                            }
                        }
                    }

                    is BridgeMessage.DismissApprovalBanner -> {
                        chromeStore.applyDismissApprovalBanner(message.payload)
                        watchDataLayerBridge?.handleApprovalBannerDismissed(
                            approvalId = message.payload.approvalId,
                            isLocked = appLockManager.isLocked,
                        )
                        bubbleNotificationManager?.onApprovalResolved(message.payload.approvalId)
                    }

                    is BridgeMessage.SyncVoiceState -> {
                        chromeStore.applyVoiceState(message.payload)
                        pipStatusCoordinator.applyVoiceState(
                            active = message.payload.active,
                            muted = message.payload.muted,
                            supportsMute = message.payload.mode?.supportsMute != false,
                        )
                    }

                    is BridgeMessage.OpenVoiceMode -> {
                        openVoiceModeOverlay(
                            profile = latestActiveProfile,
                            mode = message.request.mode,
                            hostLabel = message.request.hostLabel,
                            triggerWebStart = false,
                        )
                    }

                    is BridgeMessage.AnnounceStatusCue -> {
                        spokenCueService.announce(message.request)
                    }

                    is BridgeMessage.OpenAttentionInbox -> {
                        openAttentionInboxIfUnlocked(section = message.request.section)
                    }

                    is BridgeMessage.OpenDiffViewer -> {
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked) &&
                            latestActiveProfile != null
                        ) {
                            showingSwitcher = false
                            showingDiagnostics = false
                            showingShortcutHud = false
                            showingCommandPalette = false
                            showingOfflineReader = false
                            showingQuickCapture = false
                            showingAttentionInbox = false
                            showingMacroEditor = false
                            activeDiffViewerRequest = message.request
                        }
                    }

                    is BridgeMessage.SetTerminalTrackpadMode -> {
                        if (!message.request.enabled) {
                            isTrackpadEnabled = false
                        } else if (AppLockPolicy.allowsTerminalTrackpad(isLocked = appLockManager.isLocked)) {
                            trackpadMode = message.request.mode
                            isTrackpadEnabled = true
                        }
                    }

                    is BridgeMessage.SyncLiveActivity -> {
                        liveUpdateNotificationManager.onBridgeSync(
                            request = message.request,
                            serverOrigin = latestActiveProfile?.origin,
                        )
                        widgetCoordinator.onLiveActivitySignal()
                    }

                    is BridgeMessage.EndLiveActivity -> {
                        liveUpdateNotificationManager.onBridgeEnd(message.request)
                        widgetCoordinator.onLiveActivitySignal()
                    }

                    BridgeMessage.OpenServerSwitcher -> {
                        if (!appLockManager.isLocked) {
                            showingSwitcher = true
                        }
                    }

                    is BridgeMessage.OpenNativeInkSheet -> {
                        val req = message.request
                        when {
                            appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativeInkResult(
                                    NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.DISMISSED),
                                )
                            }

                            !latestSupportsNativeInk -> {
                                webControllerRef?.dispatchNativeInkResult(
                                    NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.UNAVAILABLE),
                                )
                            }

                            activeInkRequest != null ||
                                activeLiveTextRequest != null ||
                                showingSwitcher ||
                                showingCommandPalette ||
                                showingOfflineReader ||
                                activeFlashcardStudyRequest != null ||
                                onboardingMode != null ||
                                inAppSheetUrl != null -> {
                                webControllerRef?.dispatchNativeInkResult(
                                    NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.BUSY),
                                )
                            }

                            else -> {
                                activeInkRequest = req
                            }
                        }
                    }

                    is BridgeMessage.SetAudioActive -> {
                        audioFocusManager.setWebVoiceActive(
                            instanceId = windowInstanceId,
                            active = message.active,
                        )
                        chromeStore.applyAudioLease(message.active)
                        if (!message.active) {
                            pipStatusCoordinator.applyVoiceState(active = false, muted = false, supportsMute = true)
                        }
                    }

                    is BridgeMessage.Notify -> {
                        val origin = latestActiveProfile?.origin
                        val suppressDuplicateLiveApproval = origin != null &&
                            message.payload.kind == NativeNotificationKind.APPROVAL &&
                            nativePushCoordinator.isLiveConnectedTo(origin)
                        if (origin != null && !suppressDuplicateLiveApproval) {
                            localNotificationManager.schedule(
                                payload = message.payload,
                                serverOrigin = origin,
                                requestPermissionOnce = { requestPostNotificationsOnce() },
                            )
                        }
                    }

                    is BridgeMessage.OpenWindow -> {
                        val profile = latestActiveProfile
                        val guard = webControllerRef?.currentOriginGuard
                            ?: profile?.let { OriginGuard.fromUrlString(it.urlString) }
                        if (profile != null) {
                            val resolvedUrl = URLRoutingPolicy.resolveBridgeWindowUrl(
                                hashOrUrl = message.hashOrUrl,
                                profile = profile,
                                originGuard = guard,
                            )
                            if (resolvedUrl != null) {
                                routeNewWindowUrl(resolvedUrl)
                            }
                        }
                    }

                    is BridgeMessage.Haptic -> {
                        hapticsManager.trigger(
                            style = message.style,
                            isLocked = appLockManager.isLocked,
                            view = webControllerRef?.webView,
                        )
                    }

                    is BridgeMessage.ShowToast -> {
                        toastPresenter.show(message.payload, isLocked = appLockManager.isLocked)
                    }

                    is BridgeMessage.SetWindowTitle -> {
                        windowTitleMachine = windowTitleMachine.apply(message.payload)
                    }

                    is BridgeMessage.SetKeepAwake -> {
                        keepAwakeManager.setWebLease(
                            active = message.active,
                            ownerId = windowInstanceId,
                            profileId = latestActiveProfile?.id,
                        )
                    }

                    else -> Unit
                }
            },
            onDeepLink = { link -> routeIncomingEvent(DeferredUnlockEvent.DeepLink(link)) },
            onNewWindowUrl = { targetUrl -> routeNewWindowUrl(targetUrl) },
            onDownloadRequest = { url, userAgent, disposition, mime ->
                handleDownloadStart(url, userAgent, disposition, mime)
            },
            onVisitedUrl = { profileId, url ->
                lastRouteStore.recordUrl(url, profileId)
                val hash = DeepLinkRouter.extractHashRoute(url, allowedOrigin = latestActiveProfile?.origin)
                if (hash != null) {
                    desktopWindowRegistry?.updateRoute(windowInstanceId, hash)
                }
            },
        )
    }

    DisposableEffect(controller) {
        webControllerRef = controller
        onControllerReady(controller)
        desktopWindowRegistry?.registerWindow(
            DesktopWindowInstanceState(
                windowId = windowInstanceId,
                profileId = latestActiveProfile?.id,
                originSerialized = latestActiveProfile?.origin?.serialized,
                currentRoute = "#/",
                role = DesktopWindowRole.MAIN,
                sidebarCollapsed = desktopSidebarCollapsed,
                isFocused = true,
            ),
        )
        audioFocusManager.registerRemoteCommandHandler(windowInstanceId) { command ->
            val action = chromeStore.voice.actionForRemoteCommand(
                command = command,
                isLocked = appLockManager.isLocked,
            )
            if (action != null) {
                webControllerRef?.dispatchNativeChromeAction(action)
            }
        }
        onActivityHooksReady(
            ShellActivityHooks(
                handleHardwareAction = { action -> handleHardwareAction(action) },
                supportsMultiWindow = { latestLayoutProfile.supportsMultiWindow },
                isTerminalFocused = { shellState.isTerminalFocused },
                isShowingNativeModal = {
                    onboardingMode != null ||
                        showingSwitcher ||
                        showingShortcutHud ||
                        showingCommandPalette ||
                        showingOfflineReader ||
                        showingQuickCapture ||
                        showingMeetingRecorder ||
                        showingAttentionInbox ||
                        chromeStore.isVoiceModePresented ||
                        inAppSheetUrl != null ||
                        activeInkRequest != null ||
                        activeQuickLookRequest != null ||
                        activeLiveTextRequest != null ||
                        activeDiffViewerRequest != null ||
                        activeFlashcardStudyRequest != null ||
                        showingMacroEditor
                },
                isShowingShortcutHud = { showingShortcutHud },
                dismissShortcutHud = { showingShortcutHud = false },
            ),
        )
        onDispose {
            onActivityHooksReady(null)
            onControllerReady(null)
            toastPresenter.dismiss()
            chromeStore.releaseVoiceModeKeepAwakeLease()
            keepAwakeManager.releaseWebOwner(windowInstanceId)
            audioFocusManager.unregisterRemoteCommandHandler(windowInstanceId)
            audioFocusManager.releaseInstance(windowInstanceId)
            chromeStore.resetStateOnLogoutOrServerSwitch()
            downloadManager.cancelAllAndClear()
            desktopWindowRegistry?.unregisterWindow(windowInstanceId)
            controller.destroy()
        }
    }

    LaunchedEffect(connectivityObserver, controller) {
        connectivityObserver.networkChangeEvents.collect { payload ->
            controller.handleNetworkChange(payload)
            nativeChatStore.handleNetworkPathChanged(
                isOnline = payload.online,
                profile = latestActiveProfile,
            )
        }
    }

    // PA-387: Silently pre-warm Chromium WebView off-screen AFTER frame 1 when cold-starting
    // in Native Fast-Path mode so frame 0 paints pure Compose with zero WebView overhead.
    LaunchedEffect(activeProfile?.id, fastPathState.shouldShowNativeSurface, appLockState.isLocked) {
        if (activeProfile != null && fastPathState.shouldShowNativeSurface && !appLockState.isLocked) {
            withFrameNanos { }
            fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile = true)
        }
    }

    LaunchedEffect(shellState.hasFinishedInitialPaint) {
        if (shellState.hasFinishedInitialPaint) {
            fastPathRouter.markWebViewReady()
        }
    }

    DisposableEffect(nativeChatStore, fastPathRouter) {
        nativeChatStore.onRequiresFullView = { route ->
            fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
            dispatchResolvedRoute(
                hashRoute = route,
                action = null,
                prefersAdjacentWindow = false,
            )
        }
        nativeChatStore.onApprovalHaptic = { style ->
            hapticsManager.trigger(
                style = style,
                isLocked = appLockManager.isLocked,
                view = webControllerRef?.webView,
            )
        }
        onDispose {
            nativeChatStore.onRequiresFullView = null
            nativeChatStore.onApprovalHaptic = null
        }
    }

    LaunchedEffect(pipStatusCoordinator, controller) {
        pipStatusCoordinator.remoteActionEffects.collect { effect ->
            if (appLockManager.isLocked) return@collect
            when (effect) {
                is PiPRemoteActionEffect.DispatchChromeAction -> {
                    controller.dispatchNativeChromeAction(effect.payload)
                }

                is PiPRemoteActionEffect.OpenAgentsRoute -> {
                    dispatchResolvedRoute(
                        hashRoute = effect.hashRoute,
                        action = null,
                        prefersAdjacentWindow = false,
                    )
                }

                PiPRemoteActionEffect.OpenVoiceMode -> {
                    if (activity.isInPictureInPictureMode) {
                        try {
                            val expandIntent = Intent(
                                Intent.ACTION_VIEW,
                                Uri.parse("pocketagent://voice-mode"),
                                activity,
                                activity::class.java,
                            ).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                            activity.startActivity(expandIntent)
                        } catch (_: Exception) {
                            openVoiceModeOverlay(profile = latestActiveProfile, triggerWebStart = true)
                        }
                    } else {
                        openVoiceModeOverlay(profile = latestActiveProfile, triggerWebStart = true)
                    }
                }

                PiPRemoteActionEffect.Deny -> Unit
            }
        }
    }

    LaunchedEffect(layoutProfile) {
        chromeStore.setLayoutProfile(layoutProfile)
    }

    LaunchedEffect(isSoftKeyboardOpen) {
        chromeStore.setKeyboardVisible(isSoftKeyboardOpen)
    }

    LaunchedEffect(shellState.loadError) {
        chromeStore.setHasLoadError(shellState.loadError != null)
        if (shellState.loadError != null) {
            keepAwakeManager.releaseWebOwner(windowInstanceId)
        }
    }

    // Incoming intent deep links or notification taps
    LaunchedEffect(incomingEvent) {
        if (incomingEvent != null) {
            routeIncomingEvent(incomingEvent)
            onIncomingEventConsumed()
        }
    }

    // Dismiss active ink/scan/capture/viewer sheets and sync Background Live Connection, Live Updates,
    // widgets, AppSearch buffers, and capture queue counts when the active server actually changes
    // (never clobbering a cold-start pocketagent://native-capture sheet on initial composition).
    LaunchedEffect(activeProfile?.id, activeProfile?.urlString) {
        val prevId = previousActiveProfileId
        val prevUrl = previousActiveProfileUrl
        val serverChanged = prevId != null &&
            (prevId != activeProfile?.id || prevUrl != activeProfile.urlString)
        previousActiveProfileId = activeProfile?.id
        previousActiveProfileUrl = activeProfile?.urlString

        if (serverChanged) {
            if (prevId != activeProfile?.id) {
                appSearchIndexManager.handleServerSwitched(prevId)
                commandPaletteStore.handleServerSwitched(prevId)
                keepAwakeManager.handleServerSwitched(previousProfileId = prevId)
                windowTitleMachine = windowTitleMachine.resetForServerSwitch()
                toastPresenter.dismiss()
                controller.clearPendingNetworkChange()
                controller.clearPendingCommandPaletteResync()
                controller.clearPendingOfflineNotesResync()
                controller.clearPendingNavigateUnlessFor(activeProfile?.id)
            }
            if (activeInkRequest != null) {
                activeInkRequest = null
            }
            val openQl = activeQuickLookRequest
            if (openQl != null) {
                activeQuickLookRequest = null
                controller.dispatchNativeQuickLookResult(
                    QuickLookResultPayload.cancelled(openQl.requestId, QuickLookCancelReason.DISMISSED),
                )
            }
            val openLt = activeLiveTextRequest
            if (openLt != null) {
                activeLiveTextRequest = null
                val wasForComposer = liveTextForFastPathComposer
                liveTextForFastPathComposer = false
                if (!wasForComposer) {
                    controller.dispatchNativeLiveTextResult(
                        LiveTextScanResultPayload.cancelled(openLt.requestId, LiveTextScanCancelReason.DISMISSED),
                    )
                }
            }
            showingCommandPalette = false
            showingOfflineReader = false
            showingQuickCapture = false
            quickCaptureAutoScan = false
            showingAttentionInbox = false
            attentionInboxSection = null
            activeDiffViewerRequest = null
            activeFlashcardStudyRequest = null
            activeRouteHandoffPayload = null
            showingOnDeviceSummary = false
            onDeviceSummaryManager?.clearAll()
            showingMacroEditor = false
            isTrackpadEnabled = false
            inAppSheetUrl = null
            appLockManager.clearExpectedExternalActivityLease()
            attentionInboxStore.handleServerSwitched()
            diffViewerStoreRegistry.handleServerSwitched()
            fastPathRouter.handleServerSwitched()
            nativeHomeStore.handleServerSwitched()
            nativeChatStore.handleServerSwitched()
            nativeNotesStore.handleServerSwitched()
            nativeStudyDeckStore.handleServerSwitched()
            dropOverlayState.clear()
            documentScannerLauncher.cancelActive(DocumentScanCancelReason.DISMISSED)
            chromeStore.resetStateOnLogoutOrServerSwitch()
            pipStatusCoordinator.resetOnServerSwitchOrDelete()
            spokenCueService.handleServerSwitched()
            liveUpdateNotificationManager.clearAll()
            widgetCoordinator.onServerSwitchedOrCleared()
            watchDataLayerBridge?.handleServerSwitched(
                toProfile = activeProfile,
                isLocked = appLockManager.isLocked,
            )
        }
        if (pendingInboxOpenForProfileId != null && pendingInboxOpenForProfileId == activeProfile?.id) {
            pendingInboxOpenForProfileId = null
            openAttentionInboxIfUnlocked(section = null, profile = activeProfile)
        }
        offlineNotesCoordinator.refreshForProfile(activeProfile, isLocked = appLockManager.isLocked)
        nativePushCoordinator.onActiveProfileChanged(activeProfile)
        bubbleNotificationManager?.onActiveProfileChanged(activeProfile)
        desktopWindowRegistry?.bindWindowToServer(
            windowId = windowInstanceId,
            profileId = activeProfile?.id,
            originSerialized = activeProfile?.origin?.serialized,
        )
        captureQueueCoordinator.onActiveProfileChanged(activeProfile)
    }

    LaunchedEffect(commandPaletteStore, controller) {
        commandPaletteStore.resyncEvents.collect { reason ->
            controller.requestCommandPaletteResync(reason)
        }
    }

    LaunchedEffect(offlineNotesCoordinator, controller) {
        offlineNotesCoordinator.resyncEvents.collect { reason ->
            controller.requestOfflineNotesResync(reason)
        }
    }

    LaunchedEffect(offlineNotesState.isEnabled, controller) {
        if (!offlineNotesState.isEnabled) {
            controller.clearPendingOfflineNotesResync()
        }
    }

    LaunchedEffect(appSearchIndexManager, controller) {
        appSearchIndexManager.resyncEvents.collect { reason ->
            controller.requestSpotlightResync(reason)
        }
    }

    LaunchedEffect(appSearchState.isEnabled, controller) {
        if (!appSearchState.isEnabled) {
            controller.clearPendingSpotlightResync()
        }
    }

    // Keep live WebView state cleanly refreshed when a lock-screen/notification Allow/Deny resolves.
    LaunchedEffect(nativePushCoordinator) {
        nativePushCoordinator.approvalResolvedEvents.collect { resolved ->
            resolved.approvalId?.let {
                chromeStore.dismissApprovalById(it)
                bubbleNotificationManager?.onApprovalResolved(it)
            }
            val currentOrigin = latestActiveProfile?.origin?.serialized
            if (!appLockManager.isLocked &&
                resolved.originSerialized != null &&
                resolved.originSerialized == currentOrigin
            ) {
                // Live WebSocket updates active session state immediately; dispatch a subtle
                // confirmation pill only if unlocked and active.
                val msg = if (resolved.allow) "Approval allowed" else "Approval denied"
                toastPresenter.show(
                    NativeToastPayload(NativeToastKind.SUCCESS, msg),
                    isLocked = appLockManager.isLocked,
                )
            }
        }
    }

    // Dismiss overlays, release audio/downloads & prompt unlock when locked; drain deferred events when unlocked.
    LaunchedEffect(appLockState.isLocked) {
        controller.setLockedMode(appLockState.isLocked)
        chromeStore.setLocked(appLockState.isLocked)
        attentionInboxStore.setLocked(appLockState.isLocked)
        windowTitleMachine = windowTitleMachine.withLocked(appLockState.isLocked)
        if (appLockState.isLocked) {
            toastPresenter.dismiss()
            val openInk = activeInkRequest
            activeInkRequest = null
            if (openInk != null) {
                controller.dispatchNativeInkResult(
                    NativeInkResultPayload.cancelled(openInk.requestId, NativeInkCancelReason.DISMISSED),
                )
            }
            val openQl = activeQuickLookRequest
            activeQuickLookRequest = null
            if (openQl != null) {
                controller.dispatchNativeQuickLookResult(
                    QuickLookResultPayload.cancelled(openQl.requestId, QuickLookCancelReason.LOCKED),
                )
            }
            val openLt = activeLiveTextRequest
            activeLiveTextRequest = null
            val wasForComposer = liveTextForFastPathComposer
            liveTextForFastPathComposer = false
            if (openLt != null && !wasForComposer) {
                controller.dispatchNativeLiveTextResult(
                    LiveTextScanResultPayload.cancelled(openLt.requestId, LiveTextScanCancelReason.LOCKED),
                )
            }
            showingQuickCapture = false
            quickCaptureAutoScan = false
            showingMeetingRecorder = false
            showingAttentionInbox = false
            attentionInboxSection = null
            pendingInboxOpenForProfileId = null
            activeDiffViewerRequest = null
            activeFlashcardStudyRequest = null
            activeRouteHandoffPayload = null
            showingOnDeviceSummary = false
            onDeviceSummaryManager?.setLocked(true)
            showingMacroEditor = false
            isTrackpadEnabled = false
            diffViewerStoreRegistry.setLocked(true)
            fastPathRouter.setLocked(true)
            nativeHomeStore.setLocked(true)
            nativeChatStore.setLocked(true)
            nativeNotesStore.setLocked(true)
            nativeStudyDeckStore.setLocked(true)
            showingSwitcher = false
            showingDiagnostics = false
            showingShortcutHud = false
            showingCommandPalette = false
            showingOfflineReader = false
            dropOverlayState.clear()
            onboardingMode = null
            inAppSheetUrl = null
            pendingSafSource = null
            pendingBackupExportUri = null
            pendingBackupImportUri = null
            backupPassphraseInput = ""
            shellState.isTerminalFocused = false
            documentScannerLauncher.cancelActive(DocumentScanCancelReason.LOCKED)
            audioFocusManager.releaseAll(
                preserveMeetingRecorder = meetingRecorderCoordinator?.hasActiveRecording == true,
            )
            chromeStore.applyAudioLease(false)
            downloadManager.cancelAllAndClear()
            if (!didAutoPromptUnlock) {
                didAutoPromptUnlock = true
                appLockManager.requestUnlock(activity)
            }
        } else {
            didAutoPromptUnlock = false
            when (val deferred = deferredUnlock.takeIfUnlocked(isLocked = false)) {
                is DeferredUnlockEvent.DeepLink -> handleDeepLinkNow(deferred.link)
                is DeferredUnlockEvent.NotificationTap -> handleNotificationTapNow(deferred)
                null -> Unit
            }
        }
    }

    // Android 14+ Predictive Back wired to `setSwipeBackEnabled(enabled)` and `PredictiveBackPolicy`:
    // pops safe detail routes via `pocketagent:navigate` `action: "back"`, protects Notes/Ink/xterm/`/code/`,
    // and lets Android show Predictive Back-to-Home cleanly on top-level home routes.
    val hasNativeModal = onboardingMode != null ||
        showingSwitcher ||
        showingDiagnostics ||
        showingShortcutHud ||
        showingCommandPalette ||
        showingOfflineReader ||
        showingQuickCapture ||
        showingMeetingRecorder ||
        showingAttentionInbox ||
        chromeStore.isVoiceModePresented ||
        inAppSheetUrl != null ||
        activeInkRequest != null ||
        activeQuickLookRequest != null ||
        activeLiveTextRequest != null ||
        activeDiffViewerRequest != null ||
        activeFlashcardStudyRequest != null ||
        activeRouteHandoffPayload != null ||
        showingOnDeviceSummary ||
        showingMacroEditor
    val activeOriginGuard = remember(activeProfile?.urlString) {
        activeProfile?.urlString?.let { OriginGuard.fromUrlString(it) }
    }
    val backDecision = remember(
        appLockState.isLocked,
        activeProfile,
        shellState.loadError,
        hasNativeModal,
        fastPathState.shouldShowNativeSurface,
        shellState.swipeBackEnabled,
        shellState.currentUrl,
        activeOriginGuard,
    ) {
        PredictiveBackPolicy.evaluate(
            isLocked = appLockState.isLocked,
            hasActiveServer = activeProfile != null,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = hasNativeModal || fastPathState.shouldShowNativeSurface,
            swipeBackEnabledFromWeb = shellState.swipeBackEnabled,
            currentUrl = shellState.currentUrl,
            originGuard = activeOriginGuard,
        )
    }
    val excludeEdgeGestures = remember(
        appLockState.isLocked,
        activeProfile,
        shellState.loadError,
        hasNativeModal,
        fastPathState.shouldShowNativeSurface,
        shellState.swipeBackEnabled,
        shellState.currentUrl,
        activeOriginGuard,
    ) {
        PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
            isLocked = appLockState.isLocked,
            hasActiveServer = activeProfile != null,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = hasNativeModal || fastPathState.shouldShowNativeSurface,
            swipeBackEnabledFromWeb = shellState.swipeBackEnabled,
            currentUrl = shellState.currentUrl,
            originGuard = activeOriginGuard,
        )
    }

    WebViewPredictiveBackEffect(
        decision = backDecision,
        excludeEdgeGestures = excludeEdgeGestures,
        controller = controller,
        hapticsManager = hapticsManager,
        isLockedProvider = { appLockManager.isLocked },
        onProgressChange = { predictiveBackProgress = it },
    )

    val effectiveSurface = remember(
        activeProfile,
        appLockState.isLocked,
        shellState.loadError,
        shellState.themeSurface,
        chromeStore.isVoiceModePresented,
        fastPathState.shouldShowNativeSurface,
    ) {
        if (chromeStore.isVoiceModePresented && !appLockState.isLocked) {
            ThemeSurfacePayload(
                surface = NativeThemeSurfaceKind.DARK,
                backgroundHex = "#0a0f1c",
                rgb = ThemeSurfaceRgb(10, 15, 28),
            )
        } else if (fastPathState.shouldShowNativeSurface) {
            ThemeSurfacePayload(
                surface = NativeThemeSurfaceKind.LIGHT,
                backgroundHex = "#ffffff",
                rgb = ThemeSurfaceRgb(255, 255, 255),
            )
        } else {
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = activeProfile != null,
                isLocked = appLockState.isLocked,
                hasLoadError = shellState.loadError != null,
                requested = shellState.themeSurface,
            )
        }
    }

    SystemBarSurfaceSyncEffect(
        activity = activity,
        effectiveSurface = effectiveSurface,
    )

    val effectiveWindowTitle = remember(activeProfile, windowTitleMachine) {
        if (activeProfile == null) WindowTitlePayload.DEFAULT else windowTitleMachine.effective
    }
    WindowTitleSyncEffect(
        activity = activity,
        effectiveTitle = effectiveWindowTitle,
    )

    val targetBackgroundColor = remember(effectiveSurface) {
        parseHexColorOrDefault(effectiveSurface.backgroundHex, PocketColors.Background)
    }
    val backgroundColor by animateColorAsState(
        targetValue = targetBackgroundColor,
        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 160),
        label = "shellSurfaceBackground",
    )

    val postureLabel = remember(layoutProfile, externalDisplayMetrics) {
        val base = formatPostureLabel(layoutProfile.layoutKind, layoutProfile.supportsMultiWindow)
        if (externalDisplayMetrics.environment == com.shifamily.pocketagent.core.DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY) {
            "$base · External / Desktop Display"
        } else {
            base
        }
    }

    ExternalDisplayScaleWrapper(metrics = externalDisplayMetrics) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(backgroundColor)
            .onPreviewKeyEvent { keyEvent ->
                if (onboardingMode != null ||
                    showingSwitcher ||
                    showingShortcutHud ||
                    showingCommandPalette ||
                    showingOfflineReader ||
                    showingQuickCapture ||
                    showingMeetingRecorder ||
                    showingAttentionInbox ||
                    activeInkRequest != null ||
                    activeQuickLookRequest != null ||
                    activeLiveTextRequest != null ||
                    activeDiffViewerRequest != null ||
                    activeFlashcardStudyRequest != null ||
                    activeRouteHandoffPayload != null ||
                    showingOnDeviceSummary ||
                    showingMacroEditor
                ) {
                    false
                } else {
                    hardwareKeyRouter.handleComposeKeyEvent(
                        composeEvent = keyEvent,
                        supportsMultiWindow = latestLayoutProfile.supportsMultiWindow,
                        isTerminalFocused = shellState.isTerminalFocused,
                        isLocked = appLockManager.isLocked,
                        isAppLockEnabled = appLockManager.isEnabled,
                        onAction = { action -> handleHardwareAction(action) },
                    )
                }
            },
    ) {
        if (activeProfile != null) {
            val isDarkChrome = effectiveSurface.prefersLightStatusBarContent
            val barFg = if (isDarkChrome) PocketColors.ConsoleText else PocketColors.Text
            val barSubFg = if (isDarkChrome) PocketColors.ConsoleText.copy(alpha = 0.72f) else PocketColors.TextDim
            val barBorder = if (isDarkChrome) Color.White.copy(alpha = 0.12f) else PocketColors.Border

            val triggerChromeHaptic: (NativeHapticStyle) -> Unit = { style ->
                hapticsManager.trigger(
                    style = style,
                    isLocked = appLockManager.isLocked,
                    view = webControllerRef?.webView,
                )
            }
            val handleDockTabTap: (com.shifamily.pocketagent.core.NativeDockTab) -> Unit = { tab ->
                if (tab == com.shifamily.pocketagent.core.NativeDockTab.NOTES && tryOpenNativeNotesTabInFastPath()) {
                    triggerChromeHaptic(NativeHapticStyle.LIGHT)
                } else {
                    chromeStore.dock.actionForTabTap(tab)?.let { action ->
                        controller.dispatchNativeChromeAction(action)
                    }
                }
            }
            val handleDockInboxTap: () -> Unit = {
                openAttentionInboxIfUnlocked(section = null)
            }
            val handleDockVoiceTap: () -> Unit = {
                openVoiceModeOverlay(
                    profile = activeProfile,
                    triggerWebStart = !chromeStore.voice.voice.active,
                )
            }
            val handleDockQuickCaptureTap: () -> Unit = {
                if (!appLockManager.isLocked) {
                    quickCaptureInitialHostId = null
                    showingQuickCapture = true
                }
            }
            val handleDockSwitcherTap: () -> Unit = {
                if (!appLockManager.isLocked) {
                    showingSwitcher = true
                }
            }
            val handleLiveStatusPillOpenAgents: () -> Unit = {
                val action = chromeStore.livePill.actionForTapOpenAgents()
                if (action != null) {
                    val targetHash = action.url ?: chromeStore.livePill.agentsTargetHashRoute
                    var launchedAdjacent = false
                    if (latestLayoutProfile.supportsMultiWindow) {
                        val fullUrl = DeepLinkRouter.buildUrl(activeProfile.urlString, targetHash)
                        val guard = webControllerRef?.currentOriginGuard
                            ?: OriginGuard.fromUrlString(activeProfile.urlString)
                        if (fullUrl != null) {
                            launchedAdjacent = MultiWindowLauncher.launchAdjacentWindow(
                                activity = activity,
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

            val isTabletopSplitActive = layoutProfile.isTabletopPosture &&
                !tabletopExpandedFullScreen &&
                !appLockState.isLocked &&
                !hasNativeModal &&
                !fastPathState.shouldShowNativeSurface
            val isBottomDockEffectivelyVisible = chromeStore.dock.isBottomDockVisible &&
                !hasNativeModal &&
                !isTabletopSplitActive &&
                !fastPathState.shouldShowNativeSurface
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
                        ?: nativeHomeStore.currentState.selectedHostId
                        ?: lastRouteStore.snapshot(activeProfile.id).lastHostId
                } else {
                    currentActiveHashRoute?.let { DeepLinkRouter.extractHostId(it) }
                        ?: lastRouteStore.snapshot(activeProfile.id).lastHostId
                }
            }
            val activeColorBadge: HostColorBadgeInfo? = remember(activeProfile, currentActiveHostId) {
                HostColorTagResolver.resolveBadge(
                    profile = activeProfile,
                    hostId = currentActiveHostId,
                )
            }
            val showSummarizeActionNow = onDeviceSummaryManager != null &&
                onDeviceSummaryState.shouldShowAction(appLockState.isLocked)

            fun presentRouteHandoffResult(result: RouteHandoffQRResult) {
                if (!AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) return
                when (result) {
                    is RouteHandoffQRResult.Success -> {
                        activeRouteHandoffPayload = result.payload
                    }

                    is RouteHandoffQRResult.Failure -> {
                        toastPresenter.show(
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
                        ?: FastPathRouteBuilder.homeHash(nativeHomeStore.currentState.selectedHostId)
                    RouteHandoffQRBuilder.build(activeProfile, hash)
                } else {
                    val liveUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl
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
                val mgr = onDeviceSummaryManager ?: return
                if (!mgr.current.shouldShowAction(appLockManager.isLocked)) return
                showingOnDeviceSummary = true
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

            val isTerminalControlsEligibleNow = TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = appLockState.isLocked,
                hasActiveServer = true,
                hasLoadError = shellState.loadError != null,
                hasNativeModal = hasNativeModal,
                isTerminalFocused = shellState.isTerminalFocused,
                navRouteKind = chromeStore.dock.nav.routeKind,
                currentUrl = shellState.currentUrl,
                originGuard = activeOriginGuard,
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

            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding()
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
                AnimatedVisibility(
                    visible = chromeStore.dock.isNavigationRailVisible &&
                        !hasNativeModal &&
                        !isTabletopSplitActive &&
                        !fastPathState.shouldShowNativeSurface,
                    enter = if (reducedMotion) EnterTransition.None else expandHorizontally() + fadeIn(),
                    exit = if (reducedMotion) ExitTransition.None else shrinkHorizontally() + fadeOut(),
                ) {
                    DesktopCollapsibleSidebar(
                        state = chromeStore.dock,
                        collapsed = desktopSidebarCollapsed,
                        isDarkSurface = isDarkChrome,
                        isVoiceActive = chromeStore.isVoiceHudVisible,
                        supportsMultiWindow = layoutProfile.supportsMultiWindow,
                        isBubblesEnabled = bubbleState.isEnabled,
                        reducedMotion = reducedMotion,
                        onSelectTab = handleDockTabTap,
                        onOpenTabInNewWindow = { tab ->
                            val launchTarget = when (tab) {
                                com.shifamily.pocketagent.core.NativeDockTab.HOME -> DesktopWindowLaunchTarget.CURRENT_PAGE
                                com.shifamily.pocketagent.core.NativeDockTab.AGENTS -> DesktopWindowLaunchTarget.AGENTS
                                com.shifamily.pocketagent.core.NativeDockTab.NOTES -> DesktopWindowLaunchTarget.NOTES
                                com.shifamily.pocketagent.core.NativeDockTab.HUB -> DesktopWindowLaunchTarget.HUB
                            }
                            launchIndependentDesktopWindow(launchTarget)
                        },
                        onPinTabAsBubble = { tab ->
                            val isHub = chromeStore.dock.nav.isHub || activeProfile.kind == ServerKind.HUB
                            val hash = DesktopChromePolicy.hashRouteForTab(tab, isHub = isHub)
                            bubbleNotificationManager?.pinPocketAgentChatBubble(
                                profile = activeProfile,
                                hashRoute = hash,
                                hostId = lastRouteStore.snapshot(activeProfile.id).lastHostId,
                                label = "${activeProfile.name} · ${tab.title}",
                                autoExpand = true,
                            )
                        },
                        onOpenInbox = handleDockInboxTap,
                        onTriggerVoice = handleDockVoiceTap,
                        onOpenCommandPalette = {
                            if (!appLockManager.isLocked) {
                                showingSwitcher = false
                                showingShortcutHud = false
                                showingCommandPalette = true
                            }
                        },
                        onOpenNewWindow = { launchIndependentDesktopWindow(DesktopWindowLaunchTarget.CURRENT_PAGE) },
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
                    if (desktopChromeMode != DesktopChromeMode.COMPACT &&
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
                            chromeMode = desktopChromeMode,
                            serverName = activeProfile.name,
                            serverKindLabel = activeProfile.kind.displayName,
                            colorBadge = activeColorBadge,
                            hasLoadError = shellState.loadError != null,
                            isAppLockEnabled = appLockState.isEnabled,
                            isLocked = appLockState.isLocked,
                            isDarkSurface = isDarkChrome,
                            supportsMultiWindow = layoutProfile.supportsMultiWindow,
                            isBubblesEnabled = bubbleState.isEnabled,
                            isSidebarCollapsed = desktopSidebarCollapsed,
                            isSecondaryWindow = false,
                            hasDiffTarget = headerDiffTarget != null,
                            onToggleSidebar = {
                                didUserToggleSidebar = true
                                desktopSidebarCollapsed = !desktopSidebarCollapsed
                                desktopWindowRegistry?.setSidebarCollapsed(windowInstanceId, desktopSidebarCollapsed)
                            },
                            onOpenServerSwitcher = handleDockSwitcherTap,
                            onQuickCapture = handleDockQuickCaptureTap,
                            onOpenCommandPalette = {
                                if (!appLockManager.isLocked) {
                                    showingSwitcher = false
                                    showingShortcutHud = false
                                    showingCommandPalette = true
                                }
                            },
                            onOpenDiff = {
                                if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked)) {
                                    val nativeDiffReq = if (fastPathState.shouldShowNativeSurface) {
                                        nativeChatStore.currentState.target?.diffViewerRequest
                                    } else {
                                        null
                                    }
                                    val sessionDiffReq = nativeDiffReq ?: run {
                                        val currentHash = (webControllerRef?.currentLiveUrl ?: shellState.currentUrl)?.let {
                                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                                        }
                                        SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
                                    }
                                    if (sessionDiffReq != null) {
                                        activeDiffViewerRequest = sessionDiffReq
                                    } else {
                                        toastPresenter.show(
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
                                    reloadToken += 1
                                }
                            },
                            onOpenNewWindow = { target -> launchIndependentDesktopWindow(target) },
                            onPinFloatingBubble = {
                                val currentHash = shellState.currentUrl?.let {
                                    DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                                }
                                bubbleNotificationManager?.pinPocketAgentChatBubble(
                                    profile = activeProfile,
                                    hashRoute = currentHash,
                                    hostId = lastRouteStore.snapshot(activeProfile.id).lastHostId,
                                    label = activeProfile.name,
                                    autoExpand = true,
                                )
                            },
                            onOpenKeyboardShortcuts = {
                                if (!appLockManager.isLocked) {
                                    showingSwitcher = false
                                    showingShortcutHud = true
                                }
                            },
                            onHaptic = triggerChromeHaptic,
                        )
                    } else if (chromeStore.dock.shouldShowTopServerBar &&
                        !isTabletopSplitActive &&
                        !fastPathState.shouldShowNativeSurface
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(36.dp)
                                .pocketHoverAndFocusRing(
                                    shape = androidx.compose.foundation.shape.RoundedCornerShape(6.dp),
                                    isDarkSurface = isDarkChrome,
                                    enabled = !appLockState.isLocked,
                                )
                                .clickable(enabled = !appLockState.isLocked) {
                                    if (!appLockManager.isLocked) {
                                        showingSwitcher = true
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
                            androidx.compose.material3.Surface(
                                shape = androidx.compose.foundation.shape.RoundedCornerShape(999.dp),
                                color = if (isDarkChrome) Color.White.copy(alpha = 0.14f) else PocketColors.Background,
                                border = androidx.compose.foundation.BorderStroke(
                                    1.dp,
                                    if (isDarkChrome) Color.White.copy(alpha = 0.18f) else PocketColors.BorderStrong,
                                ),
                                onClick = {
                                    fastPathRouter.returnToNativeHome()
                                    hapticsManager.trigger(
                                        style = NativeHapticStyle.LIGHT,
                                        isLocked = appLockManager.isLocked,
                                        view = webControllerRef?.webView,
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
                                activity = activity,
                                coroutineScope = coroutineScope,
                                overlayState = dropOverlayState,
                                isEligibleProvider = { canAcceptNativeDropNow() },
                                onDropValidated = { batch ->
                                    if (!batch.isEmpty) {
                                        val dispatched = controller.dispatchNativeDrop(batch.eventPayload)
                                        if (dispatched) {
                                            triggerChromeHaptic(NativeHapticStyle.SUCCESS)
                                        }
                                        batch.warningMessage?.let { warn ->
                                            toastPresenter.show(
                                                NativeToastPayload(NativeToastKind.INFO, warn),
                                                isLocked = appLockManager.isLocked,
                                            )
                                        }
                                    } else {
                                        batch.warningMessage?.let { warn ->
                                            triggerChromeHaptic(NativeHapticStyle.WARNING)
                                            toastPresenter.show(
                                                NativeToastPayload(NativeToastKind.INFO, warn),
                                                isLocked = appLockManager.isLocked,
                                            )
                                        }
                                    }
                                },
                            ),
                    ) {
                        if (fastPathState.shouldMountWebView) {
                            PocketWebViewHost(
                                controller = controller,
                                profile = activeProfile,
                                layoutProfile = layoutProfile,
                                reloadToken = reloadToken,
                                supportsNativeInk = supportsNativeInk,
                                modifier = Modifier
                                    .fillMaxSize()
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

                        if (fastPathState.shouldShowNativeSurface) {
                            NativeHomeScreen(
                                activity = activity,
                                homeStore = nativeHomeStore,
                                chatStore = nativeChatStore,
                                profile = activeProfile,
                                selectedTarget = fastPathState.selectedTarget,
                                layoutProfile = layoutProfile,
                                isLocked = appLockState.isLocked,
                                audioFocusManager = audioFocusManager,
                                onSelectTarget = { target ->
                                    if (target == null || target.isNotesVault) {
                                        nativeChatStore.closeActiveTarget()
                                    }
                                    fastPathRouter.selectNativeTarget(target)
                                },
                                onOpenServerSwitcher = {
                                    if (!appLockManager.isLocked) {
                                        showingSwitcher = true
                                    }
                                },
                                onOpenInbox = {
                                    openAttentionInboxIfUnlocked(section = null, profile = activeProfile)
                                },
                                onOpenWebViewRoute = { hashRoute, reason ->
                                    fastPathRouter.handoffToWebView(reason)
                                    dispatchResolvedRoute(
                                        hashRoute = hashRoute,
                                        action = null,
                                        prefersAdjacentWindow = false,
                                        targetProfile = activeProfile,
                                    )
                                },
                                onOpenAdjacentWindow = { hashRoute ->
                                    val fullUrl = DeepLinkRouter.buildUrl(activeProfile.urlString, hashRoute)
                                    val guard = webControllerRef?.currentOriginGuard
                                        ?: OriginGuard.fromUrlString(activeProfile.urlString)
                                    if (fullUrl != null) {
                                        val launched = MultiWindowLauncher.launchAdjacentWindow(
                                            activity = activity,
                                            request = WindowLaunchRequest(
                                                profileId = activeProfile.id,
                                                urlString = fullUrl,
                                                isBreakout = true,
                                            ),
                                            originGuard = guard,
                                            isLocked = appLockManager.isLocked,
                                        )
                                        if (!launched) {
                                            fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                                            dispatchResolvedRoute(
                                                hashRoute = hashRoute,
                                                action = null,
                                                prefersAdjacentWindow = false,
                                                targetProfile = activeProfile,
                                            )
                                        }
                                    }
                                },
                                onOpenDiffViewer = { diffReq ->
                                    if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked)) {
                                        activeDiffViewerRequest = diffReq
                                    }
                                },
                                onOpenVoiceMode = {
                                    openVoiceModeOverlay(
                                        profile = activeProfile,
                                        triggerWebStart = !chromeStore.voice.voice.active,
                                    )
                                },
                                onRequestLiveTextOcrForComposer = {
                                    if (AppLockPolicy.allowsLiveTextScanner(isLocked = appLockManager.isLocked) &&
                                        LiveTextScannerCapabilityHelper.hasCameraHardware(activity)
                                    ) {
                                        liveTextForFastPathComposer = true
                                        activeLiveTextRequest = LiveTextScanRequest(
                                            requestId = "fastpath-ocr-${UUID.randomUUID()}",
                                        )
                                    }
                                },
                                notesStore = nativeNotesStore,
                                captureQueueCoordinator = captureQueueCoordinator,
                                offlineCachedNotes = offlineNotesState.cachedNotes,
                                isOnline = connectivityState.isOnline,
                                onStartFlashcardStudy = { vId, vName, hId, fPath ->
                                    openFlashcardStudyIfUnlocked(vId, vName, hId, fPath)
                                },
                                onShareRouteQr = { target ->
                                    presentRouteHandoffResult(
                                        RouteHandoffQRBuilder.build(activeProfile, target.fullWebHashRoute),
                                    )
                                },
                                onShareHashRouteQr = { hashRoute ->
                                    presentRouteHandoffResult(
                                        RouteHandoffQRBuilder.build(activeProfile, hashRoute),
                                    )
                                },
                                showSummarizeAction = onDeviceSummaryManager != null &&
                                    onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                                onSummarizeNote = { text, sourceTitle ->
                                    val mgr = onDeviceSummaryManager
                                    if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                                        showingOnDeviceSummary = true
                                        mgr.summarize(
                                            rawText = text,
                                            kind = OnDeviceSummaryKind.VOICE_NOTE,
                                            sourceTitle = sourceTitle,
                                            isLocked = appLockManager.isLocked,
                                        )
                                    }
                                },
                                onSetHostColorTag = { hostId, tag ->
                                    store.setHostColorTag(activeProfile.id, hostId, tag)
                                },
                                onHaptic = triggerChromeHaptic,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }

                        LaunchedEffect(isTerminalControlsEligibleNow) {
                            if (!isTerminalControlsEligibleNow && isTrackpadEnabled) {
                                isTrackpadEnabled = false
                            }
                        }
                        if (isTerminalControlsEligibleNow && isTrackpadEnabled && !isTabletopSplitActive) {
                            TerminalTouchTrackpadOverlay(
                                mode = trackpadMode,
                                isLocked = appLockState.isLocked,
                                onEmitStep = { step ->
                                    controller.dispatchNativeKey(step.nativeKeyPayload)
                                },
                                onToggleMode = {
                                    trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                        TerminalTrackpadScrollMode.TMUX_SCROLL
                                    } else {
                                        TerminalTrackpadScrollMode.ARROWS
                                    }
                                },
                                onDisable = { isTrackpadEnabled = false },
                                onHaptic = triggerChromeHaptic,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }

                        DropZoneOverlay(
                            visible = dropOverlayState.isHovering && canAcceptNativeDropNow(),
                            itemCount = dropOverlayState.hoveringItemCount,
                            reducedMotion = reducedMotion,
                            modifier = Modifier.fillMaxSize(),
                        )

                        if (!appLockState.isLocked && shellState.loadError == null && !fastPathState.shouldShowNativeSurface) {
                            LaunchSkeletonOverlay(
                                visible = ShellSurfacePolicy.shouldShowLaunchSkeleton(
                                    hasActiveProfile = true,
                                    isLocked = appLockState.isLocked,
                                    hasLoadError = shellState.loadError != null,
                                    hasFinishedInitialPaint = shellState.hasFinishedInitialPaint,
                                ),
                                isSplitLayout = layoutProfile.supportsMultiWindow,
                                modifier = Modifier.fillMaxSize(),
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
                                    .height(2.dp)
                                    .align(Alignment.TopCenter),
                            )
                        }

                        val loadError = shellState.loadError
                        if (loadError != null && !appLockState.isLocked && !fastPathState.shouldShowNativeSurface) {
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
                                        reloadToken += 1
                                    }
                                },
                                onSwitchServer = {
                                    if (!appLockManager.isLocked) {
                                        showingSwitcher = true
                                    }
                                },
                                onQuickCapture = {
                                    if (!appLockManager.isLocked) {
                                        quickCaptureInitialHostId = null
                                        showingQuickCapture = true
                                    }
                                },
                                onOpenOfflineReader = if (offlineNotesState.isEnabled && offlineNotesState.stats.noteCount > 0) {
                                    {
                                        if (!appLockManager.isLocked) {
                                            showingOfflineReader = true
                                        }
                                    }
                                } else {
                                    null
                                },
                                offlineNotesCount = offlineNotesState.stats.noteCount,
                            )
                        }

                        // Top native chrome overlays: ApprovalBanner + VoiceHUD (hidden under lock/error)
                        if (!appLockState.isLocked && loadError == null && !hasNativeModal) {
                            Column(
                                modifier = Modifier
                                    .align(Alignment.TopCenter)
                                    .padding(top = 8.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                ToastOverlay(
                                    toast = toastPresenter.currentToast,
                                    isDarkSurface = isDarkChrome,
                                    reducedMotion = reducedMotion,
                                )

                                AnimatedVisibility(
                                    visible = chromeStore.currentApprovalBanner != null,
                                    enter = if (reducedMotion) EnterTransition.None else slideInVertically { -it } + fadeIn(),
                                    exit = if (reducedMotion) ExitTransition.None else slideOutVertically { -it } + fadeOut(),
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
                                    enter = if (reducedMotion) EnterTransition.None else slideInVertically { -it } + fadeIn(),
                                    exit = if (reducedMotion) ExitTransition.None else slideOutVertically { -it } + fadeOut(),
                                ) {
                                    VoiceHUD(
                                        voice = chromeStore.voice.voice,
                                        isExpanded = chromeStore.isVoiceExpanded,
                                        isLocked = appLockState.isLocked,
                                        isDarkSurface = isDarkChrome,
                                        reducedMotion = reducedMotion,
                                        audioOutputRouteLabel = audioFocusManager.currentOutputRouteLabel,
                                        onToggleMute = {
                                            chromeStore.voice.actionForHudToggleMute(isLocked = appLockManager.isLocked)
                                                ?.let { controller.dispatchNativeChromeAction(it) }
                                        },
                                        onStop = {
                                            chromeStore.voice.actionForHudStop(isLocked = appLockManager.isLocked)
                                                ?.let { controller.dispatchNativeChromeAction(it) }
                                        },
                                        onToggleExpanded = {
                                            openVoiceModeOverlay(
                                                profile = activeProfile,
                                                triggerWebStart = false,
                                            )
                                        },
                                        onHaptic = triggerChromeHaptic,
                                    )
                                }
                            }
                        }

                        // Tablet / Foldable Breakout LiveStatusPill
                        if (chromeStore.livePill.isVisible && !hasNativeModal) {
                            LiveStatusPill(
                                state = chromeStore.livePill,
                                isDarkSurface = isDarkChrome,
                                onOpenAgents = handleLiveStatusPillOpenAgents,
                                onToggleCollapsed = {
                                    chromeStore.setLivePillCollapsed(!chromeStore.livePill.isCollapsed)
                                },
                                onHaptic = triggerChromeHaptic,
                                canStartPiP = pipState.canEnterPiP,
                                onPopOutPiP = {
                                    if (!appLockManager.isLocked) {
                                        pipStatusCoordinator.requestExplicitPiP(true)
                                    }
                                },
                                modifier = Modifier.fillMaxSize(),
                            )
                        }

                        // Compact floating Material 3 Bottom Dock (pixel / closed fold / narrow split-screen)
                        androidx.compose.animation.AnimatedVisibility(
                            visible = isBottomDockEffectivelyVisible,
                            enter = if (reducedMotion) EnterTransition.None else slideInVertically { it } + fadeIn(),
                            exit = if (reducedMotion) ExitTransition.None else slideOutVertically { it } + fadeOut(),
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
                                state = predictiveBackProgress,
                                reducedMotion = reducedMotion,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }

                    if (isTerminalControlsEligibleNow && !isTabletopSplitActive) {
                        TerminalMacroBar(
                            macroStore = terminalMacroStore,
                            isTrackpadEnabled = isTrackpadEnabled,
                            trackpadMode = trackpadMode,
                            isLocked = appLockState.isLocked,
                            colorBadge = activeColorBadge,
                            onShareRouteQr = { presentRouteHandoffForCurrentView() },
                            showSummarizeAction = showSummarizeActionNow,
                            onSummarizeTerminalLog = { triggerTerminalLogSummaryNow() },
                            onToggleTrackpad = { isTrackpadEnabled = !isTrackpadEnabled },
                            onToggleTrackpadMode = {
                                trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                    TerminalTrackpadScrollMode.TMUX_SCROLL
                                } else {
                                    TerminalTrackpadScrollMode.ARROWS
                                }
                            },
                            onTriggerMacro = { macro ->
                                controller.dispatchNativeKey(macro.nativeKeyPayload)
                            },
                            onOpenEditor = {
                                if (!appLockManager.isLocked) {
                                    showingMacroEditor = true
                                }
                            },
                            onHaptic = triggerChromeHaptic,
                        )
                    }

                    if (isTabletopSplitActive) {
                        val currentHashForTabletop = shellState.currentUrl?.let {
                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProfile.origin)
                        }
                        val tabletopDiffReq = SessionRouteExtractor.extractDiffRequestFromHash(currentHashForTabletop)
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(tabletopBottomWeight),
                        ) {
                            TabletopControlDeck(
                                serverName = activeProfile.name,
                                dockState = chromeStore.dock,
                                isDarkSurface = isDarkChrome,
                                isVoiceActive = chromeStore.isVoiceHudVisible,
                                isLocked = appLockState.isLocked,
                                isTerminalActive = isTerminalControlsEligibleNow,
                                canOpenDiff = tabletopDiffReq != null,
                                colorBadge = activeColorBadge,
                                canReturnToNativeHome = fastPathState.canReturnToNativeHome,
                                onReturnToNativeHome = { fastPathRouter.returnToNativeHome() },
                                onShareRouteQr = { presentRouteHandoffForCurrentView() },
                                showSummarizeTerminalLog = showSummarizeActionNow,
                                onSummarizeTerminalLog = { triggerTerminalLogSummaryNow() },
                                macroStore = terminalMacroStore,
                                trackpadMode = trackpadMode,
                                onToggleTrackpadMode = {
                                    trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                        TerminalTrackpadScrollMode.TMUX_SCROLL
                                    } else {
                                        TerminalTrackpadScrollMode.ARROWS
                                    }
                                },
                                onEmitTrackpadStep = { step ->
                                    controller.dispatchNativeKey(step.nativeKeyPayload)
                                },
                                onTriggerMacro = { macro ->
                                    controller.dispatchNativeKey(macro.nativeKeyPayload)
                                },
                                onSendQuickKey = { payload ->
                                    controller.dispatchNativeKey(payload)
                                },
                                onOpenMacroEditor = {
                                    if (!appLockManager.isLocked) {
                                        showingMacroEditor = true
                                    }
                                },
                                onOpenDiff = {
                                    if (!appLockManager.isLocked && tabletopDiffReq != null) {
                                        activeDiffViewerRequest = tabletopDiffReq
                                    }
                                },
                                onSelectTab = handleDockTabTap,
                                onOpenInbox = handleDockInboxTap,
                                onTriggerVoice = handleDockVoiceTap,
                                onOpenCommandPalette = {
                                    if (!appLockManager.isLocked) {
                                        showingSwitcher = false
                                        showingShortcutHud = false
                                        showingCommandPalette = true
                                    }
                                },
                                onOpenServerSwitcher = handleDockSwitcherTap,
                                onQuickCapture = handleDockQuickCaptureTap,
                                onOpenAdjacentWindow = { launchNewAdjacentWindowForCurrentPage() },
                                onExpandFullScreen = { tabletopExpandedFullScreen = true },
                                onHaptic = triggerChromeHaptic,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }
                }
            }
        } else if (!appLockState.isLocked) {
            ServerOnboardingScreen(
                mode = ServerOnboardingMode.Initial,
                store = store,
                sessionCookieMirror = sessionCookieMirror,
                clientIdentityStore = clientIdentityStore,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onPairingCookiesInjected = { reloadToken += 1 },
                onComplete = { /* activeProfile automatically switches to the newly added server */ },
            )
        }

        // Phone / closed-foldable in-app sheet for same-origin breakouts or raw artifacts.
        val sheetTarget = inAppSheetUrl
        if (sheetTarget != null && activeProfile != null && !appLockState.isLocked) {
            InAppWebSheet(
                profile = activeProfile,
                targetUrl = sheetTarget,
                layoutProfile = layoutProfile,
                webCacheManager = webCacheManager,
                hapticsManager = hapticsManager,
                connectivityObserver = connectivityObserver,
                keepAwakeManager = keepAwakeManager,
                supportsNativeInk = supportsNativeInk,
                isLockedProvider = { appLockManager.isLocked },
                onDownloadRequest = { url, userAgent, disposition, mime, sheetController ->
                    handleDownloadStart(
                        url = url,
                        userAgent = userAgent,
                        contentDisposition = disposition,
                        mimeType = mime,
                        sourceController = sheetController,
                    )
                },
                onBridgeMessage = { message ->
                    if (message is BridgeMessage.SetAudioActive) {
                        audioFocusManager.setWebVoiceActive("sheet-$windowInstanceId", message.active)
                    }
                },
                onOpenVoiceMode = { req ->
                    inAppSheetUrl = null
                    openVoiceModeOverlay(
                        profile = activeProfile,
                        mode = req.mode,
                        hostLabel = req.hostLabel,
                        triggerWebStart = false,
                    )
                },
                onAnnounceStatusCue = { req ->
                    spokenCueService.announce(req)
                },
                onOpenAttentionInbox = { req ->
                    inAppSheetUrl = null
                    openAttentionInboxIfUnlocked(section = req.section)
                },
                onDeepLink = { link ->
                    inAppSheetUrl = null
                    routeIncomingEvent(DeferredUnlockEvent.DeepLink(link))
                },
                onDismiss = {
                    audioFocusManager.releaseInstance("sheet-$windowInstanceId")
                    inAppSheetUrl = null
                },
            )
        }

        val activeBanner = downloadBanner
        if (activeBanner != null && !appLockState.isLocked) {
            val isTerminalBarVisibleForBanner = activeProfile != null &&
                !layoutProfile.isTabletopPosture &&
                !hasNativeModal &&
                TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                    isLocked = appLockState.isLocked,
                    hasActiveServer = true,
                    hasLoadError = shellState.loadError != null,
                    hasNativeModal = hasNativeModal,
                    isTerminalFocused = shellState.isTerminalFocused,
                    navRouteKind = chromeStore.dock.nav.routeKind,
                    currentUrl = shellState.currentUrl,
                    originGuard = activeOriginGuard,
                )
            DownloadBanner(
                state = activeBanner,
                onSaveAsSaf = { completed ->
                    pendingSafSource = completed
                    if (!safCreateDocLauncher.launch(completed.filename to completed.mimeType)) {
                        pendingSafSource = null
                    }
                },
                onDismiss = { downloadManager.dismissBanner() },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(
                        bottom = when {
                            inAppSheetUrl != null -> 0.dp
                            chromeStore.dock.isBottomDockVisible && !fastPathState.shouldShowNativeSurface -> 76.dp
                            isTerminalBarVisibleForBanner -> 52.dp
                            else -> 0.dp
                        },
                    ),
            )
        }

        // Modal Add / Pair / Edit Server onboarding sheet when triggered from Switcher or deep link.
        val activeOnboarding = onboardingMode
        if (activeOnboarding != null && !appLockState.isLocked) {
            ServerOnboardingScreen(
                mode = activeOnboarding,
                store = store,
                sessionCookieMirror = sessionCookieMirror,
                clientIdentityStore = clientIdentityStore,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onPairingCookiesInjected = { reloadToken += 1 },
                onComplete = { saved ->
                    if (activeOnboarding is ServerOnboardingMode.Edit) {
                        val mutation = ServerLifecycleCleanupPolicy.classifyEdit(activeOnboarding.profile, saved)
                        val cleanupPlan = ServerLifecycleCleanupPolicy.plan(mutation)
                        if (cleanupPlan.revokeMtlsIdentity) {
                            clientIdentityStore?.handleServerOriginChanged(
                                profileId = activeOnboarding.profile.id,
                                oldOrigin = activeOnboarding.profile.origin,
                                newOrigin = saved.origin,
                            )
                        }
                        if (cleanupPlan.clearWebCaches) {
                            webCacheManager.evictCacheForProfile(
                                profile = activeOnboarding.profile,
                                remainingProfiles = store.profiles,
                                clearWebViewCache = { controller.clearWebCachePreservingCookies() },
                            )
                        }
                        if (cleanupPlan.clearSessionState) {
                            diagnosticsHealthTracker.remove(activeOnboarding.profile.id)
                            nativePushCoordinator.onServerDetaching(activeOnboarding.profile)
                            captureQueueCoordinator.onServerOriginChanged(activeOnboarding.profile)
                            meetingRecorderCoordinator?.handleServerOriginChanged(activeOnboarding.profile, saved)
                            entityCoordinator?.onServerDeletedOrOriginChanged(activeOnboarding.profile.id)
                            appSearchIndexManager.handleServerDeleted(activeOnboarding.profile)
                            commandPaletteStore.handleServerDeleted(activeOnboarding.profile)
                            attentionInboxStore.handleServerDeleted()
                            diffViewerStoreRegistry.handleServerDeleted()
                            activeDiffViewerRequest = null
                            nativeNotesStore.handleServerDeleted()
                            nativeStudyDeckStore.handleServerDeleted()
                            activeFlashcardStudyRequest = null
                            offlineNotesCoordinator.handleServerOriginChanged(activeOnboarding.profile, saved)
                            keepAwakeManager.handleServerDeleted(
                                profileId = activeOnboarding.profile.id,
                                wasActiveProfile = true,
                                remainingProfilesEmpty = false,
                            )
                            appLockManager.clearExpectedExternalActivityLease()
                            windowTitleMachine = windowTitleMachine.resetForServerSwitch()
                            toastPresenter.dismiss()
                            pipStatusCoordinator.resetOnServerSwitchOrDelete()
                            liveUpdateNotificationManager.clearAll()
                            bubbleNotificationManager?.onActiveProfileChanged(saved)
                            widgetCoordinator.onServerSwitchedOrCleared()
                            watchDataLayerBridge?.handleServerSwitched(
                                toProfile = saved,
                                isLocked = appLockManager.isLocked,
                            )
                            val oldOrigin = activeOnboarding.profile.origin
                            if (oldOrigin != null &&
                                OriginCookieExpiryPlanner.shouldExpireOriginCookies(oldOrigin, store.profiles)
                            ) {
                                controller.clearSessionCookiesForOrigin(
                                    origin = oldOrigin,
                                    profileUrlString = activeOnboarding.profile.urlString,
                                )
                                sessionCookieMirror.clearOrigin(oldOrigin)
                            }
                            lastRouteStore.clear(saved.id)
                            localNotificationManager.cancelAll()
                        }
                    }
                    onboardingMode = null
                },
                onCancel = { onboardingMode = null },
            )
        }

        fun runCleanupForMergeDiff(diff: ServerStoreMergeDiff) {
            for (removed in diff.removedProfiles) {
                clientIdentityStore?.handleServerDeleted(removed)
                diagnosticsHealthTracker.remove(removed.id)
                nativePushCoordinator.onServerDetaching(removed)
                bubbleNotificationManager?.onServerDeleted(removed.id)
                desktopWindowRegistry?.detachWindowsForDeletedProfile(removed.id)
                captureQueueCoordinator.onServerDeleted(removed)
                meetingRecorderCoordinator?.handleServerDeleted(removed)
                entityCoordinator?.onServerDeletedOrOriginChanged(removed.id)
                appSearchIndexManager.handleServerDeleted(removed)
                commandPaletteStore.handleServerDeleted(removed)
                offlineNotesCoordinator.handleServerDeleted(removed)
                lastRouteStore.clear(removed.id)
                val origin = removed.origin
                if (origin != null && OriginCookieExpiryPlanner.shouldExpireOriginCookies(origin, store.profiles)) {
                    PocketWebViewController.expireCookiesForOrigin(origin = origin, profileUrlString = removed.urlString)
                    sessionCookieMirror.clearOrigin(origin)
                }
                webCacheManager.evictCacheForProfile(
                    profile = removed,
                    remainingProfiles = store.profiles,
                    clearWebViewCache = { controller.clearWebCachePreservingCookies() },
                )
            }
            for ((previous, updated) in diff.originChangedProfiles) {
                clientIdentityStore?.handleServerOriginChanged(
                    profileId = previous.id,
                    oldOrigin = previous.origin,
                    newOrigin = updated.origin,
                )
                diagnosticsHealthTracker.remove(previous.id)
                nativePushCoordinator.onServerDetaching(previous)
                bubbleNotificationManager?.onServerDeleted(previous.id)
                desktopWindowRegistry?.detachWindowsForDeletedProfile(previous.id)
                captureQueueCoordinator.onServerOriginChanged(previous)
                meetingRecorderCoordinator?.handleServerOriginChanged(previous, updated)
                entityCoordinator?.onServerDeletedOrOriginChanged(previous.id)
                appSearchIndexManager.handleServerDeleted(previous)
                commandPaletteStore.handleServerDeleted(previous)
                offlineNotesCoordinator.handleServerOriginChanged(previous, updated)
                lastRouteStore.clear(previous.id)
                val oldOrigin = previous.origin
                if (oldOrigin != null && OriginCookieExpiryPlanner.shouldExpireOriginCookies(oldOrigin, store.profiles)) {
                    PocketWebViewController.expireCookiesForOrigin(origin = oldOrigin, profileUrlString = previous.urlString)
                    sessionCookieMirror.clearOrigin(oldOrigin)
                }
                webCacheManager.evictCacheForProfile(
                    profile = previous,
                    remainingProfiles = store.profiles,
                    clearWebViewCache = { controller.clearWebCachePreservingCookies() },
                )
            }
            if (diff.activeProfileWasRemoved) {
                attentionInboxStore.handleServerDeleted()
                diffViewerStoreRegistry.handleServerDeleted()
                activeDiffViewerRequest = null
                nativeNotesStore.handleServerDeleted()
                nativeStudyDeckStore.handleServerDeleted()
                activeFlashcardStudyRequest = null
                windowTitleMachine = windowTitleMachine.resetForServerSwitch()
                toastPresenter.dismiss()
                chromeStore.resetStateOnLogoutOrServerSwitch()
                pipStatusCoordinator.resetOnServerSwitchOrDelete()
                spokenCueService.handleServerSwitched()
                liveUpdateNotificationManager.clearAll()
                widgetCoordinator.onServerSwitchedOrCleared()
                localNotificationManager.cancelAll()
            }
        }

        if (showingSwitcher && !appLockState.isLocked) {
            LaunchedEffect(Unit) {
                nativePushCoordinator.refreshRemotePushStatus()
                profileBackupManager?.refreshBackendAvailability()
            }
            val mtlsProfileIds = remember(storeSnapshot.profiles, clientIdentityStore, showingSwitcher) {
                clientIdentityStore?.allMetadata()?.map { it.profileId }?.toSet().orEmpty()
            }
            ServerSwitcherSheet(
                profiles = storeSnapshot.profiles,
                activeProfileId = storeSnapshot.activeProfileId,
                currentUrl = shellState.currentUrl,
                appLockState = appLockState,
                liveConnectionState = liveConnectionState,
                remotePushState = remotePushState,
                captureQueueCounts = captureQueueCounts,
                canPostPromotedLiveUpdates = liveUpdateNotificationManager.canPostPromotedNotifications(),
                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                layoutPostureLabel = postureLabel,
                appSearchEnabled = appSearchState.isEnabled,
                keepAwakeState = keepAwakeState,
                spokenCueState = spokenCueState,
                offlineNotesState = offlineNotesState,
                externalAutomationState = externalAutomationState,
                profileBackupState = profileBackupState,
                mtlsProfileIds = mtlsProfileIds,
                floatingBubblesEnabled = bubbleState.isEnabled,
                osBubblesAllowed = bubbleNotificationManager?.areOsBubblesAllowed() != false,
                fastPathEnabled = fastPathState.isFastPathEnabled,
                onToggleFastPath = { requested ->
                    if (!appLockManager.isLocked) {
                        activeProfile?.origin?.let { sessionCookieMirror.syncFromCookieManager(it) }
                        fastPathRouter.setFastPathEnabled(requested)
                        if (requested) {
                            showingSwitcher = false
                        }
                    }
                },
                onShareRouteQr = if (activeProfile != null) {
                    {
                        if (AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) {
                            val result = if (fastPathState.shouldShowNativeSurface) {
                                val hash = fastPathState.selectedTarget?.fullWebHashRoute
                                    ?: FastPathRouteBuilder.homeHash(nativeHomeStore.currentState.selectedHostId)
                                RouteHandoffQRBuilder.build(activeProfile, hash)
                            } else {
                                val liveUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl
                                if (!liveUrl.isNullOrBlank()) {
                                    RouteHandoffQRBuilder.buildFromCurrentUrl(currentUrl = liveUrl, profile = activeProfile)
                                } else {
                                    RouteHandoffQRBuilder.build(activeProfile, "#/")
                                }
                            }
                            when (result) {
                                is RouteHandoffQRResult.Success -> activeRouteHandoffPayload = result.payload
                                is RouteHandoffQRResult.Failure -> toastPresenter.show(
                                    NativeToastPayload(NativeToastKind.INFO, result.error.userMessage),
                                    isLocked = appLockManager.isLocked,
                                )
                            }
                        }
                    }
                } else {
                    null
                },
                onDeviceSummaryState = onDeviceSummaryState,
                onToggleOnDeviceSummaries = { requested ->
                    onDeviceSummaryManager?.setEnabled(requested, isLocked = appLockManager.isLocked)
                },
                onToggleFloatingBubbles = { requested ->
                    if (!requested) {
                        pendingEnableFloatingBubbles = false
                        bubbleNotificationManager?.setEnabled(false)
                    } else if (localNotificationManager.hasNotificationPermission()) {
                        bubbleNotificationManager?.setEnabled(true)
                    } else {
                        pendingEnableFloatingBubbles = true
                        localNotificationManager.markPermissionRequested()
                        requestPostNotificationsOnce()
                    }
                },
                onOpenFloatingBubbleNow = {
                    val active = activeProfile
                    if (active != null && !appLockManager.isLocked) {
                        val currentHash = shellState.currentUrl?.let {
                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = active.origin)
                        }
                        bubbleNotificationManager?.pinPocketAgentChatBubble(
                            profile = active,
                            hashRoute = currentHash,
                            hostId = lastRouteStore.snapshot(active.id).lastHostId,
                            label = active.name,
                            autoExpand = true,
                        )
                    }
                },
                onOpenBubbleSettings = {
                    bubbleNotificationManager?.buildBubbleSettingsIntent()?.let { intent ->
                        try {
                            appLockManager.markOneShotExternalActivityLaunched()
                            context.startActivity(intent)
                        } catch (_: Exception) {
                        }
                    }
                },
                onOpenNewWindow = { launchNewAdjacentWindowForCurrentPage() },
                onOpenCommandPalette = {
                    if (!appLockManager.isLocked) {
                        showingCommandPalette = true
                    }
                },
                onOpenMeetingRecorder = if (meetingRecorderCoordinator != null && entityCoordinator != null) {
                    {
                        if (AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockManager.isLocked)) {
                            meetingRecorderInitialHostId = activeProfile?.let { lastRouteStore.snapshot(it.id).lastHostId }
                            meetingRecorderInitialVaultId = null
                            showingMeetingRecorder = true
                        }
                    }
                } else {
                    null
                },
                meetingRecorderActive = meetingRecorderState.isRecording || meetingRecorderState.isPaused,
                meetingRecorderPendingCount = meetingRecorderState.pendingUploadCountFor(activeProfile?.id),
                onOpenKeyboardShortcuts = {
                    if (!appLockManager.isLocked) {
                        showingShortcutHud = true
                    }
                },
                onOpenDiagnostics = {
                    if (AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockManager.isLocked)) {
                        showingDiagnostics = true
                    }
                },
                onToggleAppSearch = { requested ->
                    appSearchIndexManager.setEnabled(
                        enabled = requested,
                        profiles = store.profiles,
                        isLocked = appLockManager.isLocked,
                    )
                },
                onToggleKeepAwake = { requested ->
                    keepAwakeManager.setUserToggle(requested)
                },
                onToggleSpokenCues = { requested ->
                    spokenCueService.setEnabled(requested)
                },
                onToggleSpokenCuesWhileLocked = { requested ->
                    spokenCueService.setAllowWhileLocked(requested)
                },
                onToggleOfflineNotes = { requested ->
                    offlineNotesCoordinator.setEnabled(
                        enabled = requested,
                        activeProfile = activeProfile,
                        isLocked = appLockManager.isLocked,
                    )
                },
                onOpenOfflineReader = {
                    if (!appLockManager.isLocked && offlineNotesCoordinator.isEnabled) {
                        showingOfflineReader = true
                    }
                },
                onClearOfflineNotes = {
                    offlineNotesCoordinator.clearCachedNotes(activeProfile)
                },
                onDiscardDetachedStudyUpdates = {
                    offlineNotesCoordinator.discardDetachedStudyUpdates()
                },
                onToggleExternalAutomation = { requested ->
                    externalAutomationManager.setEnabled(
                        enabled = requested,
                        isLocked = appLockManager.isLocked,
                    )
                },
                onCopyExternalAutomationKey = {
                    externalAutomationManager.secretForCopy(isLocked = appLockManager.isLocked)
                },
                onRotateExternalAutomationKey = {
                    externalAutomationManager.rotateSecret(isLocked = appLockManager.isLocked)
                },
                onToggleProfileBackupSync = { requested ->
                    profileBackupManager?.setEnabled(requested)
                },
                onExportEncryptedBackup = {
                    if (AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
                        backupExportLauncher.launch("pocketagent-profiles-backup.json" to "application/json")
                    }
                },
                onImportEncryptedBackup = {
                    if (AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
                        backupImportLauncher.launch(arrayOf("application/json", "application/octet-stream"))
                    }
                },
                onSyncProfilesNow = {
                    if (profileBackupManager != null && AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockManager.isLocked)) {
                        coroutineScope.launch {
                            profileBackupManager.syncWithBackendNow(onMergeCleanup = { diff ->
                                runCleanupForMergeDiff(diff)
                            })
                        }
                    }
                },
                onSelectServer = { selected ->
                    store.select(selected.id)
                },
                onAddServer = {
                    showingSwitcher = false
                    onboardingMode = ServerOnboardingMode.Add()
                },
                onEditServer = { target ->
                    showingSwitcher = false
                    onboardingMode = ServerOnboardingMode.Edit(target)
                },
                onDeleteServer = { target ->
                    val wasActive = target.id == store.activeProfileId
                    clientIdentityStore?.handleServerDeleted(target)
                    profileBackupManager?.recordProfileDeleted(target.id)
                    diagnosticsHealthTracker.remove(target.id)
                    nativePushCoordinator.onServerDetaching(target)
                    bubbleNotificationManager?.onServerDeleted(target.id)
                    desktopWindowRegistry?.detachWindowsForDeletedProfile(target.id)
                    captureQueueCoordinator.onServerDeleted(target)
                    meetingRecorderCoordinator?.handleServerDeleted(target)
                    entityCoordinator?.onServerDeletedOrOriginChanged(target.id)
                    appSearchIndexManager.handleServerDeleted(target)
                    commandPaletteStore.handleServerDeleted(target)
                    attentionInboxStore.handleServerDeleted()
                    diffViewerStoreRegistry.handleServerDeleted()
                    fastPathRouter.handleServerDeleted(remainingEmpty = store.profiles.size <= 1)
                    nativeHomeStore.handleServerDeleted()
                    nativeChatStore.handleServerDeleted()
                    nativeNotesStore.handleServerDeleted()
                    nativeStudyDeckStore.handleServerDeleted()
                    activeDiffViewerRequest = null
                    activeFlashcardStudyRequest = null
                    activeRouteHandoffPayload = null
                    showingOnDeviceSummary = false
                    onDeviceSummaryManager?.clearAll()
                    showingMacroEditor = false
                    isTrackpadEnabled = false
                    offlineNotesCoordinator.handleServerDeleted(target)
                    store.delete(target.id)
                    appLockManager.clearExpectedExternalActivityLease()
                    val deletedOrigin = target.origin
                    if (deletedOrigin != null &&
                        OriginCookieExpiryPlanner.shouldExpireOriginCookies(deletedOrigin, store.profiles)
                    ) {
                        PocketWebViewController.expireCookiesForOrigin(
                            origin = deletedOrigin,
                            profileUrlString = target.urlString,
                        )
                        sessionCookieMirror.clearOrigin(deletedOrigin)
                    }
                    watchDataLayerBridge?.handleServerDeleted(
                        deletedProfile = target,
                        remainingActiveProfile = store.activeProfile,
                    )
                    keepAwakeManager.handleServerDeleted(
                        profileId = target.id,
                        wasActiveProfile = wasActive,
                        remainingProfilesEmpty = store.profiles.isEmpty(),
                    )
                    lastRouteStore.clear(target.id)
                    webCacheManager.evictCacheForProfile(
                        profile = target,
                        remainingProfiles = store.profiles,
                        clearWebViewCache = { controller.clearWebCachePreservingCookies() },
                    )
                    if (wasActive) {
                        windowTitleMachine = windowTitleMachine.resetForServerSwitch()
                        toastPresenter.dismiss()
                        chromeStore.resetStateOnLogoutOrServerSwitch()
                        pipStatusCoordinator.resetOnServerSwitchOrDelete()
                        spokenCueService.handleServerSwitched()
                        liveUpdateNotificationManager.clearAll()
                        widgetCoordinator.onServerSwitchedOrCleared()
                        localNotificationManager.cancelAll()
                    }
                    if (store.profiles.isEmpty()) {
                        externalAutomationManager.handleAllServersDeleted()
                    }
                    if (store.activeProfile == null) {
                        showingSwitcher = false
                    }
                },
                onReload = {
                    reloadToken += 1
                },
                onClearWebCache = {
                    webCacheManager.clearAllWebCache {
                        controller.clearWebCachePreservingCookies()
                    }
                },
                onRetryCapturesNow = {
                    captureQueueCoordinator.retryActiveServerNow()
                },
                onDiscardDetachedCaptures = {
                    captureQueueCoordinator.discardDetachedItems()
                },
                onOpenLiveUpdateSettings = {
                    liveUpdateNotificationManager.buildPromotionSettingsIntent()?.let { intent ->
                        try {
                            appLockManager.markOneShotExternalActivityLaunched()
                            context.startActivity(intent)
                        } catch (_: Exception) {
                        }
                    }
                },
                onToggleLiveConnection = { requested ->
                    if (!requested) {
                        pendingEnableLiveConnection = false
                        nativePushCoordinator.setBackgroundLiveConnectionEnabled(false)
                    } else if (localNotificationManager.hasNotificationPermission()) {
                        nativePushCoordinator.setBackgroundLiveConnectionEnabled(true)
                    } else {
                        pendingEnableLiveConnection = true
                        localNotificationManager.markPermissionRequested()
                        requestPostNotificationsOnce()
                    }
                },
                onToggleUnifiedPush = { requested ->
                    if (!requested) {
                        pendingEnableUnifiedPush = false
                        nativePushCoordinator.setUnifiedPushEnabled(false)
                    } else if (localNotificationManager.hasNotificationPermission()) {
                        nativePushCoordinator.setUnifiedPushEnabled(true)
                    } else {
                        pendingEnableUnifiedPush = true
                        localNotificationManager.markPermissionRequested()
                        requestPostNotificationsOnce()
                    }
                },
                onToggleFcm = { requested ->
                    if (!requested) {
                        pendingEnableFcm = false
                        nativePushCoordinator.setFcmEnabled(false)
                    } else if (localNotificationManager.hasNotificationPermission()) {
                        nativePushCoordinator.setFcmEnabled(true)
                    } else {
                        pendingEnableFcm = true
                        localNotificationManager.markPermissionRequested()
                        requestPostNotificationsOnce()
                    }
                },
                onToggleAppLock = { requested ->
                    appLockManager.requestToggle(activity, requested)
                },
                onLockNow = {
                    appLockManager.lockIfEnabled()
                },
                onDismiss = { showingSwitcher = false },
            )
        }

        val exportUri = pendingBackupExportUri
        val importUri = pendingBackupImportUri
        if ((exportUri != null || importUri != null) &&
            profileBackupManager != null &&
            AppLockPolicy.allowsProfileBackupAndSync(isLocked = appLockState.isLocked)
        ) {
            val isExport = exportUri != null
            AlertDialog(
                onDismissRequest = {
                    pendingBackupExportUri = null
                    pendingBackupImportUri = null
                    backupPassphraseInput = ""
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
                            value = backupPassphraseInput,
                            onValueChange = { backupPassphraseInput = it },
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
                            val passChars = backupPassphraseInput.toCharArray()
                            backupPassphraseInput = ""
                            val targetExport = exportUri
                            val targetImport = importUri
                            pendingBackupExportUri = null
                            pendingBackupImportUri = null
                            coroutineScope.launch {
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
                                            onMergeCleanup = { diff -> runCleanupForMergeDiff(diff) },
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
                            pendingBackupExportUri = null
                            pendingBackupImportUri = null
                            backupPassphraseInput = ""
                        },
                        modifier = Modifier.testTag("backup.cancelButton"),
                    ) {
                        Text("Cancel")
                    }
                },
            )
        }

        val inkRequest = activeInkRequest
        if (inkRequest != null && activeProfile != null && !appLockState.isLocked) {
            NativeInkSheet(
                request = inkRequest,
                onDone = { result ->
                    if (activeInkRequest?.requestId == inkRequest.requestId) {
                        activeInkRequest = null
                        controller.dispatchNativeInkResult(result)
                    }
                },
                onCancel = { reason ->
                    if (activeInkRequest?.requestId == inkRequest.requestId) {
                        activeInkRequest = null
                        controller.dispatchNativeInkResult(
                            NativeInkResultPayload.cancelled(inkRequest.requestId, reason),
                        )
                    }
                },
            )
        }

        val qlRequest = activeQuickLookRequest
        val qlOriginGuard = activeProfile?.urlString?.let { OriginGuard.fromUrlString(it) }
        if (qlRequest != null && qlOriginGuard != null && !appLockState.isLocked) {
            NativeArtifactViewerScreen(
                request = qlRequest,
                originGuard = qlOriginGuard,
                staging = quickLookTempStaging,
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
                isLocked = appLockState.isLocked,
                onResult = { payload ->
                    if (activeQuickLookRequest?.requestId == qlRequest.requestId) {
                        activeQuickLookRequest = null
                        controller.dispatchNativeQuickLookResult(payload)
                    }
                },
            )
        }

        val liveTextRequest = activeLiveTextRequest
        if (liveTextRequest != null && !appLockState.isLocked) {
            LiveTextScannerScreen(
                request = liveTextRequest,
                isLocked = appLockState.isLocked,
                onComplete = { payload ->
                    if (activeLiveTextRequest?.requestId == liveTextRequest.requestId) {
                        activeLiveTextRequest = null
                        val forComposer = liveTextForFastPathComposer
                        liveTextForFastPathComposer = false
                        if (forComposer) {
                            val extracted = payload.text?.trim()
                            if (payload.status == "ok" && !extracted.isNullOrEmpty() && !appLockManager.isLocked) {
                                nativeChatStore.appendCapturedText(extracted)
                            }
                        } else {
                            controller.dispatchNativeLiveTextResult(payload)
                        }
                    }
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
            )
        }

        if (showingQuickCapture && !appLockState.isLocked) {
            NativeQuickCaptureSheet(
                activity = activity,
                profile = activeProfile,
                initialHostId = quickCaptureInitialHostId,
                autoOpenDocumentScanner = quickCaptureAutoScan,
                isLocked = appLockState.isLocked,
                isOfflineHintInitial = shellState.loadError != null,
                captureQueueCoordinator = captureQueueCoordinator,
                audioFocusManager = audioFocusManager,
                showSummarizeAction = onDeviceSummaryManager != null &&
                    onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                onSummarizeVoiceNote = { text, sourceTitle ->
                    val mgr = onDeviceSummaryManager
                    if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                        showingOnDeviceSummary = true
                        mgr.summarize(
                            rawText = text,
                            kind = OnDeviceSummaryKind.VOICE_NOTE,
                            sourceTitle = sourceTitle,
                            isLocked = appLockManager.isLocked,
                        )
                    }
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    quickCaptureAutoScan = false
                    showingQuickCapture = false
                },
                onCompleted = { toastMessage ->
                    quickCaptureAutoScan = false
                    showingQuickCapture = false
                    toastPresenter.show(
                        NativeToastPayload(NativeToastKind.SUCCESS, toastMessage),
                        isLocked = appLockManager.isLocked,
                    )
                },
            )
        }

        if (showingMeetingRecorder &&
            meetingRecorderCoordinator != null &&
            entityCoordinator != null &&
            !appLockState.isLocked
        ) {
            MeetingRecorderScreen(
                coordinator = meetingRecorderCoordinator,
                entityCoordinator = entityCoordinator,
                captureQueueCoordinator = captureQueueCoordinator,
                appLockManager = appLockManager,
                hapticsManager = hapticsManager,
                profile = activeProfile,
                initialHostId = meetingRecorderInitialHostId,
                initialVaultId = meetingRecorderInitialVaultId,
                showSummarizeAction = onDeviceSummaryManager != null &&
                    onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                onSummarizeVoiceNote = { text, sourceTitle ->
                    val mgr = onDeviceSummaryManager
                    if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                        showingOnDeviceSummary = true
                        mgr.summarize(
                            rawText = text,
                            kind = OnDeviceSummaryKind.VOICE_NOTE,
                            sourceTitle = sourceTitle,
                            isLocked = appLockManager.isLocked,
                        )
                    }
                },
                onDismiss = { showingMeetingRecorder = false },
            )
        }

        if (showingAttentionInbox && activeProfile != null && !appLockState.isLocked) {
            AttentionInboxScreen(
                inboxStore = attentionInboxStore,
                profile = activeProfile,
                activeHostId = lastRouteStore.snapshot(activeProfile.id).lastHostId,
                initialSection = attentionInboxSection,
                isLocked = appLockState.isLocked,
                windowWidthDp = layoutProfile.windowWidthDp,
                onOpenRoute = { rawRoute ->
                    val resolved = DeepLinkRouter.resolve(
                        rawRoute = rawRoute,
                        context = lastRouteStore.contextFor(activeProfile),
                    )
                    if (resolved != null) {
                        dispatchResolvedRoute(
                            hashRoute = resolved.hashRoute,
                            action = resolved.action,
                            prefersAdjacentWindow = resolved.prefersAdjacentWindowOnLargeScreen,
                        )
                    }
                },
                onOpenDiff = { diffReq ->
                    if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = appLockManager.isLocked)) {
                        showingAttentionInbox = false
                        attentionInboxSection = null
                        activeDiffViewerRequest = diffReq
                    }
                },
                onStartFlashcardStudy = { vId, vName, hId, fPath ->
                    openFlashcardStudyIfUnlocked(vId, vName, hId, fPath)
                },
                onInboxWebEvent = { payload ->
                    controller.dispatchAttentionInboxAction(payload)
                    if (payload.kind == AttentionInboxWebEventKind.APPROVAL_RESOLVED) {
                        payload.approvalId?.let { id ->
                            chromeStore.applyDismissApprovalBanner(DismissApprovalBannerPayload(approvalId = id))
                        }
                        widgetCoordinator.onLiveActivitySignal()
                    }
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    showingAttentionInbox = false
                    attentionInboxSection = null
                },
            )
        }

        if (showingCommandPalette && activeProfile != null && !appLockState.isLocked) {
            CommandPaletteDialog(
                paletteStore = commandPaletteStore,
                activeProfile = activeProfile,
                allProfiles = storeSnapshot.profiles,
                isMultiWindowSupported = layoutProfile.supportsMultiWindow,
                hasOfflineNotes = offlineNotesState.isEnabled && offlineNotesState.stats.noteCount > 0,
                isLocked = appLockState.isLocked,
                isDarkSurface = effectiveSurface.prefersLightStatusBarContent,
                windowWidthDp = layoutProfile.windowWidthDp,
                windowHeightDp = layoutProfile.windowHeightDp,
                audioFocusManager = audioFocusManager,
                appSearchIndexManager = appSearchIndexManager,
                onSelectItem = { item, openInNewWindow ->
                    handleCommandPaletteSelection(item, openInNewWindow)
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingCommandPalette = false },
            )
        }

        if (showingOfflineReader && activeProfile != null && !appLockState.isLocked) {
            OfflineReaderScreen(
                offlineNotesCoordinator = offlineNotesCoordinator,
                captureQueueCoordinator = captureQueueCoordinator,
                profile = activeProfile,
                isLocked = appLockState.isLocked,
                showSummarizeAction = onDeviceSummaryManager != null &&
                    onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                onSummarizeNote = { text, sourceTitle ->
                    val mgr = onDeviceSummaryManager
                    if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                        showingOnDeviceSummary = true
                        mgr.summarize(
                            rawText = text,
                            kind = OnDeviceSummaryKind.VOICE_NOTE,
                            sourceTitle = sourceTitle,
                            isLocked = appLockManager.isLocked,
                        )
                    }
                },
                onOpenInWebView = { hashRoute ->
                    showingOfflineReader = false
                    fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                    dispatchResolvedRoute(
                        hashRoute = hashRoute,
                        action = null,
                        prefersAdjacentWindow = false,
                        targetProfile = activeProfile,
                    )
                },
                onStartFlashcardStudy = { vId, vName, hId, fPath ->
                    openFlashcardStudyIfUnlocked(vId, vName, hId, fPath)
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingOfflineReader = false },
            )
        }

        val studyReq = activeFlashcardStudyRequest
        if (studyReq != null && activeProfile != null && !appLockState.isLocked) {
            LaunchedEffect(fastPathState.activeSurface) {
                if (fastPathState.activeSurface == FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED)) {
                    activeFlashcardStudyRequest = null
                }
            }
            NativeFlashcardStudyScreen(
                studyStore = nativeStudyDeckStore,
                request = studyReq,
                profile = activeProfile,
                isOnline = connectivityState.isOnline,
                isLocked = appLockState.isLocked,
                onOpenFullEditor = { hashRoute ->
                    activeFlashcardStudyRequest = null
                    nativeStudyDeckStore.clearAll()
                    fastPathRouter.handoffToWebView(WebViewHandoffReason.NOTES)
                    dispatchResolvedRoute(
                        hashRoute = hashRoute,
                        action = null,
                        prefersAdjacentWindow = false,
                        targetProfile = activeProfile,
                    )
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { activeFlashcardStudyRequest = null },
            )
        }

        val diffReq = activeDiffViewerRequest
        if (diffReq != null && activeProfile != null && !appLockState.isLocked) {
            val viewerStoreOwnerId = remember(windowInstanceId, diffReq.id) {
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
                request = diffReq,
                isLocked = appLockState.isLocked,
                supportsSplitDiff = layoutProfile.supportsMultiWindow || layoutProfile.windowWidthDp >= 720,
                quickLookTempStaging = quickLookTempStaging,
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
                colorBadge = HostColorTagResolver.resolveBadge(
                    profile = activeProfile,
                    hostId = diffReq.hostId,
                ),
                onShareRouteQr = {
                    if (AppLockPolicy.allowsRouteHandoffQR(isLocked = appLockManager.isLocked)) {
                        when (val res = RouteHandoffQRBuilder.buildForDiff(activeProfile, diffReq)) {
                            is RouteHandoffQRResult.Success -> activeRouteHandoffPayload = res.payload
                            is RouteHandoffQRResult.Failure -> toastPresenter.show(
                                NativeToastPayload(NativeToastKind.INFO, res.error.userMessage),
                                isLocked = appLockManager.isLocked,
                            )
                        }
                    }
                },
                showSummarizeAction = onDeviceSummaryManager != null &&
                    onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                onSummarizeDiff = { doc ->
                    val mgr = onDeviceSummaryManager
                    if (mgr != null && mgr.current.shouldShowAction(appLockManager.isLocked)) {
                        val formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(doc)
                        showingOnDeviceSummary = true
                        mgr.summarize(
                            rawText = formatted,
                            kind = OnDeviceSummaryKind.GIT_DIFF,
                            sourceTitle = "Git Diff (${doc.files.size} file${if (doc.files.size == 1) "" else "s"})",
                            isLocked = appLockManager.isLocked,
                        )
                    }
                },
                onAskAgent = { payload ->
                    when (
                        val decision = FastPathAskAgentRouter.resolve(
                            isLocked = appLockManager.isLocked,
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
                                DiffViewerAskAgentDeliveryOutcome.Unavailable(
                                    "Session composer is not open right now — copy the line or open the session first.",
                                )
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
                                DiffViewerAskAgentDeliveryOutcome.Unavailable(
                                    "Session composer is not open right now — copy the line or open the session first.",
                                )
                            }
                        }

                        FastPathAskAgentResolution.DispatchToVisibleWebView -> {
                            val dispatched = controller.dispatchDiffAskAgent(payload)
                            if (dispatched) {
                                DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView
                            } else {
                                DiffViewerAskAgentDeliveryOutcome.Unavailable(
                                    "Session composer is not open right now — copy the line or open the session first.",
                                )
                            }
                        }

                        is FastPathAskAgentResolution.Unavailable -> {
                            DiffViewerAskAgentDeliveryOutcome.Unavailable(decision.reason)
                        }
                    }
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    activeDiffViewerRequest = null
                    diffViewerStoreRegistry.releaseStore(viewerStoreOwnerId)
                },
            )
        }

        if (showingMacroEditor && !appLockState.isLocked) {
            TerminalMacroEditorSheet(
                macroStore = terminalMacroStore,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingMacroEditor = false },
            )
        }

        if (chromeStore.isVoiceModePresented && activeProfile != null && !appLockState.isLocked) {
            VoiceModeScreen(
                state = chromeStore.voiceMode,
                windowWidthDp = layoutProfile.windowWidthDp,
                reducedMotion = reducedMotion,
                onPrimaryTap = {
                    chromeStore.voiceMode.actionForPrimaryTap(isLocked = appLockManager.isLocked)
                        ?.let { controller.dispatchNativeChromeAction(it) }
                },
                onToggleMute = {
                    chromeStore.voiceMode.actionForToggleMute(isLocked = appLockManager.isLocked)
                        ?.let { controller.dispatchNativeChromeAction(it) }
                },
                onEnd = {
                    val stopAction = chromeStore.endVoiceModeSession()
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
                    chromeStore.dismissVoiceMode()
                    controller.dispatchNativeChromeAction(
                        NativeChromeActionPayload(
                            action = NativeChromeActionKind.VOICE_MODE_CLOSE,
                            source = NativeChromeActionSource.VOICE_MODE,
                        ),
                    )
                },
                onOpenApprovals = {
                    chromeStore.dismissVoiceMode()
                    val targetHash = if (activeProfile.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
                    dispatchResolvedRoute(
                        hashRoute = targetHash,
                        action = DeepLinkAction.APPROVAL_OPEN,
                        prefersAdjacentWindow = false,
                    )
                },
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
            )
        }

        if (showingShortcutHud && !appLockState.isLocked) {
            KeyboardShortcutHudOverlay(
                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                isAppLockEnabled = appLockState.isEnabled,
                isLocked = appLockState.isLocked,
                windowWidthDp = layoutProfile.windowWidthDp,
                onDismiss = { showingShortcutHud = false },
            )
        }

        if (showingDiagnostics && AppLockPolicy.allowsDiagnosticsPresentation(isLocked = appLockState.isLocked)) {
            DiagnosticsScreen(
                serverStore = store,
                connectivityObserver = connectivityObserver,
                webCacheManager = webCacheManager,
                captureQueueCoordinator = captureQueueCoordinator,
                offlineNotesCoordinator = offlineNotesCoordinator,
                localNotificationManager = localNotificationManager,
                liveUpdateNotificationManager = liveUpdateNotificationManager,
                nativePushCoordinator = nativePushCoordinator,
                healthTracker = diagnosticsHealthTracker,
                layoutProfile = layoutProfile,
                externalDisplayMetrics = externalDisplayMetrics,
                supportsNativeInk = supportsNativeInk,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingDiagnostics = false },
            )
        }

        val handoffPayload = activeRouteHandoffPayload
        if (handoffPayload != null && activeProfile != null && !appLockState.isLocked) {
            val handoffHostId = DeepLinkRouter.extractHostId(handoffPayload.hashRoute)
            RouteHandoffQRDialog(
                payload = handoffPayload,
                serverName = activeProfile.name,
                colorBadge = HostColorTagResolver.resolveBadge(
                    profile = activeProfile,
                    hostId = handoffHostId,
                ),
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { activeRouteHandoffPayload = null },
            )
        }

        if (showingOnDeviceSummary && onDeviceSummaryManager != null && !appLockState.isLocked) {
            val summaryHostId = activeProfile?.let { prof ->
                val hash = shellState.currentUrl?.let {
                    DeepLinkRouter.extractHashRoute(it, allowedOrigin = prof.origin)
                }
                hash?.let { DeepLinkRouter.extractHostId(it) }
                    ?: lastRouteStore.snapshot(prof.id).lastHostId
            }
            OnDeviceSummarySheet(
                manager = onDeviceSummaryManager,
                colorBadge = activeProfile?.let { prof ->
                    HostColorTagResolver.resolveBadge(profile = prof, hostId = summaryHostId)
                },
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    hapticsManager.trigger(
                        style = style,
                        isLocked = appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    showingOnDeviceSummary = false
                    onDeviceSummaryManager.clearAll()
                },
            )
        }

        if (isInPictureInPictureMode) {
            PiPStatusScreen(
                state = pipState,
                modifier = Modifier.fillMaxSize(),
            )
        } else if (appLockState.isLocked) {
            LockScreenOverlay(
                appLockState = appLockState,
                onUnlockClick = { appLockManager.requestUnlock(activity) },
            )
        }
    }
    }
}

internal fun formatPostureLabel(kind: DeviceLayoutKind, supportsMultiWindow: Boolean): String {
    val base = when (kind) {
        DeviceLayoutKind.PHONE -> "Phone Layout"
        DeviceLayoutKind.FOLD_CLOSED -> "Foldable · Closed"
        DeviceLayoutKind.FOLD_OPEN -> "Foldable · Open"
        DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP -> "Foldable · Tabletop"
        DeviceLayoutKind.FOLD_HALF_OPENED_BOOK -> "Foldable · Half-Opened"
        DeviceLayoutKind.TABLET -> "Tablet Layout"
    }
    return if (supportsMultiWindow) "$base · Multi-Window Ready" else base
}

internal fun parseHexColorOrDefault(hex: String, fallback: Color): Color = try {
    Color(android.graphics.Color.parseColor(hex))
} catch (_: Exception) {
    fallback
}
