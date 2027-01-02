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
import androidx.compose.foundation.isSystemInDarkTheme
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.shifamily.pocketagent.PocketAgentApplication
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
import com.shifamily.pocketagent.core.FleetAdminOpenRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChatClient
import com.shifamily.pocketagent.core.NativeAnnotationsClient
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.PdfAnnotationClient
import com.shifamily.pocketagent.core.PdfAnnotationLimits
import com.shifamily.pocketagent.core.PdfAnnotationService
import com.shifamily.pocketagent.core.PdfAnnotationStoreRegistry
import com.shifamily.pocketagent.core.PdfAnnotatorCancelReason
import com.shifamily.pocketagent.core.PdfAnnotatorResultPayload
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeDailyNoteRoutingPolicy
import com.shifamily.pocketagent.core.NativeDeviceApprovalClient
import com.shifamily.pocketagent.core.NativeDeviceApprovalStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesClient
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeFleetAdminClient
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.NativeFleetAdminTab
import com.shifamily.pocketagent.core.NativeBrowserClient
import com.shifamily.pocketagent.core.NativeBrowserStore
import com.shifamily.pocketagent.core.NativeGlobalSearchClient
import com.shifamily.pocketagent.core.NativeGlobalSearchStore
import com.shifamily.pocketagent.core.NativeFleetClient
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeImportTriageClient
import com.shifamily.pocketagent.core.NativeImportTriageStore
import com.shifamily.pocketagent.core.NativeMissionControlClient
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorClient
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesClient
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLauncherClient
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeSessionLauncherStore
import com.shifamily.pocketagent.core.NativeStudyDeckClient
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.NativeUsageClient
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeVaultTreeBuilder
import com.shifamily.pocketagent.core.NativeWorktreeClient
import com.shifamily.pocketagent.core.NativeWorktreeManagerStore
import com.shifamily.pocketagent.core.SessionTabSecurityBoundaryReason
import com.shifamily.pocketagent.core.SessionTabStoreRegistry
import com.shifamily.pocketagent.core.WorkspaceInspectorStoreRegistry
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FileBrowserRouteParser
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeFileBrowserClient
import com.shifamily.pocketagent.core.NativeFileBrowserStore
import com.shifamily.pocketagent.core.NativeOpsClient
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeTerminalClient
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.OpsConsoleOpenRequest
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
import com.shifamily.pocketagent.core.HardwareKeyDispatchTarget
import com.shifamily.pocketagent.core.HardwareKeyFocusTarget
import com.shifamily.pocketagent.core.HardwareKeyRouterPolicy
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeResult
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
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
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
import com.shifamily.pocketagent.fastpath.SharedPreferencesLastUsedHostStore
import com.shifamily.pocketagent.fastpath.SharedPreferencesNativeNotesTreePreferenceStore
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.meeting.MeetingRecorderCoordinator
import com.shifamily.pocketagent.meeting.MeetingRecorderScreen
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.ink.rememberHasStylusHardware
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.network.ConnectivityObserver
import com.shifamily.pocketagent.network.LocalNetworkPermission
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
import com.shifamily.pocketagent.ui.fastpath.ChatImageCache
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
import com.shifamily.pocketagent.ui.fastpath.NativeHomeScreen
import com.shifamily.pocketagent.ui.handoff.RouteHandoffQRDialog
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.notes.NativeFlashcardStudyScreen
import com.shifamily.pocketagent.ui.layout.ExternalDisplayScaleWrapper
import com.shifamily.pocketagent.ui.layout.rememberDeviceLayoutProfile
import com.shifamily.pocketagent.ui.layout.rememberExternalDisplayMetrics
import com.shifamily.pocketagent.ui.tablet.TabletWideShellKeyCommand
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTabletopNav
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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
    nativeHomeStore: NativeHomeStore = remember(sessionCookieMirror, store, activity) {
        NativeHomeStore(
            service = NativeFleetClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
                onDetectedServerKind = { profileId, kind ->
                    store.updateProbeMetadata(id = profileId, kind = kind)
                },
            ),
            initialLocked = appLockManager.isLocked,
            lastUsedHostStore = SharedPreferencesLastUsedHostStore(activity.applicationContext),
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
    nativeTerminalStore: NativeTerminalStore = remember(sessionCookieMirror) {
        NativeTerminalStore(
            service = NativeTerminalClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeBrowserStore: NativeBrowserStore = remember(sessionCookieMirror) {
        NativeBrowserStore(
            service = NativeBrowserClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                webSocketFactory = FastPathNetworkFactory.createBrowserWebSocketFactory(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeGlobalSearchStore: NativeGlobalSearchStore = remember(sessionCookieMirror) {
        NativeGlobalSearchStore(
            service = NativeGlobalSearchClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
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
    nativeNotesTreePreferences: NativeNotesTreePreferences = remember(activity) {
        NativeNotesTreePreferences(
            store = SharedPreferencesNativeNotesTreePreferenceStore(activity.applicationContext),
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
    nativeNoteEditorStore: NativeNoteEditorStore = remember(sessionCookieMirror) {
        NativeNoteEditorStore(
            service = NativeNoteEditorClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 5 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeAnnotationsStore: NativeAnnotationsStore = remember(sessionCookieMirror) {
        NativeAnnotationsStore(
            service = NativeAnnotationsClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeImportTriageStore: NativeImportTriageStore = remember(sessionCookieMirror) {
        NativeImportTriageStore(
            service = NativeImportTriageClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeDocWorkspacesStore: NativeDocWorkspacesStore = remember(sessionCookieMirror) {
        NativeDocWorkspacesStore(
            service = NativeDocWorkspacesClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    pdfAnnotationService: PdfAnnotationService = remember(sessionCookieMirror) {
        PdfAnnotationClient(
            transport = OkHttpSameOriginTransport(
                client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
                maxResponseBytes = PdfAnnotationLimits.MAX_PDF_BYTES,
            ),
            cookieHeaderProvider = { origin ->
                sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
            },
        )
    },
    pdfAnnotationStoreRegistry: PdfAnnotationStoreRegistry = remember(pdfAnnotationService) {
        PdfAnnotationStoreRegistry(
            service = pdfAnnotationService,
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeFileBrowserStore: NativeFileBrowserStore = remember(sessionCookieMirror) {
        NativeFileBrowserStore(
            service = NativeFileBrowserClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeCiLogStore: NativeCiLogStore = remember(sessionCookieMirror) {
        NativeCiLogStore(
            service = NativeOpsClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeOpsConsoleStore: NativeOpsConsoleStore = remember(sessionCookieMirror) {
        NativeOpsConsoleStore(
            service = NativeOpsClient(
                transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeDeviceApprovalStore: NativeDeviceApprovalStore = remember(sessionCookieMirror) {
        NativeDeviceApprovalStore(
            service = NativeDeviceApprovalClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeFleetAdminStore: NativeFleetAdminStore = remember(sessionCookieMirror) {
        NativeFleetAdminStore(
            service = NativeFleetAdminClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeSessionLauncherService: NativeSessionLauncherService = remember(sessionCookieMirror) {
        NativeSessionLauncherClient(
            transport = FastPathNetworkFactory.createStreamingHttpTransport(),
            cookieHeaderProvider = { origin ->
                sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
            },
        )
    },
    nativeSessionLauncherStore: NativeSessionLauncherStore = remember(nativeSessionLauncherService) {
        NativeSessionLauncherStore(
            service = nativeSessionLauncherService,
            initialLocked = appLockManager.isLocked,
        )
    },
    workspaceInspectorRegistry: WorkspaceInspectorStoreRegistry = remember(sessionCookieMirror) {
        WorkspaceInspectorStoreRegistry(
            fileBrowserStoreFactory = { initialLocked ->
                NativeFileBrowserStore(
                    service = NativeFileBrowserClient(
                        transport = OkHttpSameOriginTransport(maxResponseBytes = 2 * 1024 * 1024),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                )
            },
            pairedTerminalStoreFactory = { initialLocked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                        webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                )
            },
            initialLocked = appLockManager.isLocked,
        )
    },
    sessionTabStoreRegistry: SessionTabStoreRegistry = remember(sessionCookieMirror) {
        SessionTabStoreRegistry(
            chatStoreFactory = { initialLocked, sharedQueueStore ->
                NativeChatStore(
                    service = NativeChatClient(
                        transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                        webSocketFactory = FastPathNetworkFactory.createStructuredWebSocketFactory(),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                    promptQueueStore = sharedQueueStore,
                )
            },
            terminalStoreFactory = { initialLocked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                        webSocketFactory = FastPathNetworkFactory.createTerminalWebSocketFactory(),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                )
            },
            notesStoreFactory = { initialLocked ->
                NativeNotesBrowserStore(
                    service = NativeNotesClient(
                        transport = OkHttpSameOriginTransport(
                            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
                        ),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                        sseTransport = FastPathNetworkFactory.createStreamingHttpTransport(),
                    ),
                    offlineCache = offlineNotesCoordinator.cache,
                    initialLocked = initialLocked,
                )
            },
            annotationsStoreFactory = { initialLocked ->
                NativeAnnotationsStore(
                    service = NativeAnnotationsClient(
                        transport = OkHttpSameOriginTransport(
                            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
                            maxResponseBytes = 5 * 1024 * 1024,
                        ),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                )
            },
            docWorkspacesStoreFactory = { initialLocked ->
                NativeDocWorkspacesStore(
                    service = NativeDocWorkspacesClient(
                        transport = OkHttpSameOriginTransport(
                            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 60),
                            maxResponseBytes = 5 * 1024 * 1024,
                        ),
                        cookieHeaderProvider = { origin ->
                            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                        },
                    ),
                    initialLocked = initialLocked,
                )
            },
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeWorktreeManagerStore: NativeWorktreeManagerStore = remember(sessionCookieMirror, nativeSessionLauncherService) {
        NativeWorktreeManagerStore(
            service = NativeWorktreeClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            launcherService = nativeSessionLauncherService,
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeMissionControlStore: NativeMissionControlStore = remember(sessionCookieMirror) {
        NativeMissionControlStore(
            service = NativeMissionControlClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    nativeUsageStore: NativeUsageStore = remember(sessionCookieMirror) {
        NativeUsageStore(
            service = NativeUsageClient(
                transport = FastPathNetworkFactory.createStreamingHttpTransport(),
                cookieHeaderProvider = { origin ->
                    sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
            ),
            initialLocked = appLockManager.isLocked,
        )
    },
    tabletChatScrollMemory: TabletChatScrollMemory = remember { TabletChatScrollMemory() },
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

    val showingSwitcherState = remember { mutableStateOf(false) }
    var showingSwitcher by showingSwitcherState
    val showingDiagnosticsState = remember { mutableStateOf(false) }
    var showingDiagnostics by showingDiagnosticsState
    val showingShortcutHudState = remember { mutableStateOf(false) }
    var showingShortcutHud by showingShortcutHudState
    val showingCommandPaletteState = remember { mutableStateOf(false) }
    var showingCommandPalette by showingCommandPaletteState
    val showingOfflineReaderState = remember { mutableStateOf(false) }
    var showingOfflineReader by showingOfflineReaderState
    val showingQuickCaptureState = remember { mutableStateOf(false) }
    var showingQuickCapture by showingQuickCaptureState
    val quickCaptureAutoScanState = remember { mutableStateOf(false) }
    var quickCaptureAutoScan by quickCaptureAutoScanState
    val showingMeetingRecorderState = remember { mutableStateOf(false) }
    var showingMeetingRecorder by showingMeetingRecorderState
    val meetingRecorderInitialHostIdState = remember { mutableStateOf<String?>(null) }
    var meetingRecorderInitialHostId by meetingRecorderInitialHostIdState
    val meetingRecorderInitialVaultIdState = remember { mutableStateOf<String?>(null) }
    var meetingRecorderInitialVaultId by meetingRecorderInitialVaultIdState
    val showingAttentionInboxState = remember { mutableStateOf(false) }
    var showingAttentionInbox by showingAttentionInboxState
    val attentionInboxSectionState = remember { mutableStateOf<AttentionInboxSection?>(null) }
    var attentionInboxSection by attentionInboxSectionState
    var pendingInboxOpenForProfileId by remember { mutableStateOf<String?>(null) }
    val dropOverlayState = remember { NativeDropOverlayState() }
    val quickCaptureInitialHostIdState = remember { mutableStateOf<String?>(null) }
    var quickCaptureInitialHostId by quickCaptureInitialHostIdState
    val onboardingModeState = remember { mutableStateOf<ServerOnboardingMode?>(null) }
    var onboardingMode by onboardingModeState
    val inAppSheetUrlState = remember { mutableStateOf<String?>(null) }
    var inAppSheetUrl by inAppSheetUrlState
    val activeInkRequestState = remember { mutableStateOf<NativeInkRequest?>(null) }
    var activeInkRequest by activeInkRequestState
    val activeQuickLookRequestState = remember { mutableStateOf<QuickLookRequest?>(null) }
    var activeQuickLookRequest by activeQuickLookRequestState
    val activeLiveTextRequestState = remember { mutableStateOf<LiveTextScanRequest?>(null) }
    var activeLiveTextRequest by activeLiveTextRequestState
    val liveTextForFastPathComposerState = remember { mutableStateOf(false) }
    var liveTextForFastPathComposer by liveTextForFastPathComposerState
    val activeDiffViewerRequestState = remember { mutableStateOf<DiffViewerOpenRequest?>(null) }
    var activeDiffViewerRequest by activeDiffViewerRequestState
    val codeOpsState = remember { RootShellCodeOpsState() }
    val chatScrollMemory = tabletChatScrollMemory
    val activeFlashcardStudyRequestState = remember { mutableStateOf<FlashcardStudyRequest?>(null) }
    var activeFlashcardStudyRequest by activeFlashcardStudyRequestState
    val activeRouteHandoffPayloadState = remember { mutableStateOf<RouteHandoffQRPayload?>(null) }
    var activeRouteHandoffPayload by activeRouteHandoffPayloadState
    val showingOnDeviceSummaryState = remember { mutableStateOf(false) }
    var showingOnDeviceSummary by showingOnDeviceSummaryState
    val showingMacroEditorState = remember { mutableStateOf(false) }
    var showingMacroEditor by showingMacroEditorState
    val isTrackpadEnabledState = remember { mutableStateOf(false) }
    var isTrackpadEnabled by isTrackpadEnabledState
    val trackpadModeState = remember { mutableStateOf(TerminalTrackpadScrollMode.ARROWS) }
    var trackpadMode by trackpadModeState
    val windowTitleMachineState = remember {
        mutableStateOf(WindowTitleStateMachine(isLocked = appLockManager.isLocked))
    }
    var windowTitleMachine by windowTitleMachineState
    val pendingSafSourceState = remember { mutableStateOf<DownloadBannerState.Completed?>(null) }
    var pendingSafSource by pendingSafSourceState
    val pendingEnableLiveConnectionState = remember { mutableStateOf(false) }
    var pendingEnableLiveConnection by pendingEnableLiveConnectionState
    val pendingEnableUnifiedPushState = remember { mutableStateOf(false) }
    var pendingEnableUnifiedPush by pendingEnableUnifiedPushState
    val pendingEnableFcmState = remember { mutableStateOf(false) }
    var pendingEnableFcm by pendingEnableFcmState
    val pendingEnableFloatingBubblesState = remember { mutableStateOf(false) }
    var pendingEnableFloatingBubbles by pendingEnableFloatingBubblesState
    val desktopChromeMode = remember(layoutProfile, externalDisplayMetrics) {
        DesktopChromePolicy.resolveChromeMode(layoutProfile, externalDisplayMetrics)
    }
    val isDesktopOrFreeform = externalDisplayMetrics.environment ==
        com.shifamily.pocketagent.core.DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY
    val usesSessionTabPool = remember(layoutProfile, desktopChromeMode, isDesktopOrFreeform) {
        TabletWideLayoutPolicy.usesSessionTabPool(
            layoutProfile = layoutProfile,
            desktopChromeMode = desktopChromeMode,
            isDesktopOrFreeform = isDesktopOrFreeform,
        )
    }
    val usesWideTabletLayout = remember(
        layoutProfile,
        desktopChromeMode,
        isDesktopOrFreeform,
        fastPathState.isFastPathEnabled,
        activeProfile,
        appLockState.isLocked,
        fastPathState.activeSurface,
    ) {
        TabletWideLayoutPolicy.usesWideTabletLayout(
            layoutProfile = layoutProfile,
            desktopChromeMode = desktopChromeMode,
            isDesktopOrFreeform = isDesktopOrFreeform,
            isFastPathEnabled = fastPathState.isFastPathEnabled,
            hasActiveProfile = activeProfile != null,
            isLocked = appLockState.isLocked,
            activeSurface = fastPathState.activeSurface,
        )
    }
    // Own the window's SessionTabStore and WorkspaceInspector handles at RootShellScreen lifetime
    // so fold <-> unfold and split-screen width transitions NEVER wipe pooled tabs, drafts,
    // scrollback, or inspector state (`PA-454`).
    var hasAcquiredWindowTabPool by remember(windowInstanceId) { mutableStateOf(false) }
    if (usesSessionTabPool || usesWideTabletLayout) {
        hasAcquiredWindowTabPool = true
    }
    val windowTabStore = if (hasAcquiredWindowTabPool) {
        remember(sessionTabStoreRegistry, windowInstanceId) {
            sessionTabStoreRegistry.acquireStore(windowInstanceId)
        }
    } else {
        null
    }
    val windowInspectorHandle = remember(workspaceInspectorRegistry, windowInstanceId) {
        workspaceInspectorRegistry.acquireHandle(windowInstanceId)
    }
    val windowInspectorDiffOwnerId = remember(windowInstanceId) { "window-inspector-diff-$windowInstanceId" }
    val windowInspectorDiffStore = remember(diffViewerStoreRegistry, windowInspectorDiffOwnerId) {
        diffViewerStoreRegistry.acquireStore(windowInspectorDiffOwnerId)
    }
    DisposableEffect(
        sessionTabStoreRegistry,
        workspaceInspectorRegistry,
        diffViewerStoreRegistry,
        windowInstanceId,
        windowInspectorDiffOwnerId,
    ) {
        onDispose {
            sessionTabStoreRegistry.releaseStore(windowInstanceId)
            workspaceInspectorRegistry.releaseHandle(windowInstanceId)
            diffViewerStoreRegistry.releaseStore(windowInspectorDiffOwnerId)
        }
    }
    val latestUsesSessionTabPool by rememberUpdatedState(usesSessionTabPool)
    val latestUsesWideTabletLayout by rememberUpdatedState(usesWideTabletLayout)
    val latestWindowTabStore by rememberUpdatedState(windowTabStore)
    val latestDesktopChromeMode by rememberUpdatedState(desktopChromeMode)
    val desktopSidebarCollapsedState = remember {
        mutableStateOf(DesktopChromePolicy.defaultSidebarCollapsed(layoutProfile, externalDisplayMetrics))
    }
    var desktopSidebarCollapsed by desktopSidebarCollapsedState
    val didUserToggleSidebarState = remember { mutableStateOf(false) }
    var didUserToggleSidebar by didUserToggleSidebarState
    LaunchedEffect(desktopChromeMode, layoutProfile.windowWidthDp) {
        if (!didUserToggleSidebar) {
            desktopSidebarCollapsed = DesktopChromePolicy.defaultSidebarCollapsed(layoutProfile, externalDisplayMetrics)
        }
    }
    val reloadTokenState = remember { mutableIntStateOf(0) }
    var reloadToken by reloadTokenState
    var didAutoPromptUnlock by remember { mutableStateOf(false) }
    var previousActiveProfileId by remember { mutableStateOf<String?>(null) }
    var previousActiveProfileUrl by remember { mutableStateOf<String?>(null) }
    var webControllerRef by remember { mutableStateOf<PocketWebViewController?>(null) }
    var predictiveBackProgress by remember { mutableStateOf<PredictiveBackProgressState?>(null) }
    val tabletopExpandedFullScreenState = remember { mutableStateOf(false) }
    var tabletopExpandedFullScreen by tabletopExpandedFullScreenState
    val pendingBackupExportUriState = remember { mutableStateOf<Uri?>(null) }
    var pendingBackupExportUri by pendingBackupExportUriState
    val pendingBackupImportUriState = remember { mutableStateOf<Uri?>(null) }
    var pendingBackupImportUri by pendingBackupImportUriState
    val backupPassphraseInputState = remember { mutableStateOf("") }
    var backupPassphraseInput by backupPassphraseInputState

    val viewportState = remember {
        RootShellViewportState(
            showingSwitcherState = showingSwitcherState,
            showingDiagnosticsState = showingDiagnosticsState,
            showingShortcutHudState = showingShortcutHudState,
            showingCommandPaletteState = showingCommandPaletteState,
            showingOfflineReaderState = showingOfflineReaderState,
            showingQuickCaptureState = showingQuickCaptureState,
            quickCaptureAutoScanState = quickCaptureAutoScanState,
            quickCaptureInitialHostIdState = quickCaptureInitialHostIdState,
            showingMeetingRecorderState = showingMeetingRecorderState,
            meetingRecorderInitialHostIdState = meetingRecorderInitialHostIdState,
            meetingRecorderInitialVaultIdState = meetingRecorderInitialVaultIdState,
            showingAttentionInboxState = showingAttentionInboxState,
            attentionInboxSectionState = attentionInboxSectionState,
            onboardingModeState = onboardingModeState,
            inAppSheetUrlState = inAppSheetUrlState,
            activeInkRequestState = activeInkRequestState,
            activeQuickLookRequestState = activeQuickLookRequestState,
            activeLiveTextRequestState = activeLiveTextRequestState,
            liveTextForFastPathComposerState = liveTextForFastPathComposerState,
            activeDiffViewerRequestState = activeDiffViewerRequestState,
            activeFlashcardStudyRequestState = activeFlashcardStudyRequestState,
            activeRouteHandoffPayloadState = activeRouteHandoffPayloadState,
            showingOnDeviceSummaryState = showingOnDeviceSummaryState,
            showingMacroEditorState = showingMacroEditorState,
            isTrackpadEnabledState = isTrackpadEnabledState,
            trackpadModeState = trackpadModeState,
            windowTitleMachineState = windowTitleMachineState,
            pendingSafSourceState = pendingSafSourceState,
            pendingEnableLiveConnectionState = pendingEnableLiveConnectionState,
            pendingEnableUnifiedPushState = pendingEnableUnifiedPushState,
            pendingEnableFcmState = pendingEnableFcmState,
            pendingEnableFloatingBubblesState = pendingEnableFloatingBubblesState,
            desktopSidebarCollapsedState = desktopSidebarCollapsedState,
            didUserToggleSidebarState = didUserToggleSidebarState,
            reloadTokenState = reloadTokenState,
            tabletopExpandedFullScreenState = tabletopExpandedFullScreenState,
            pendingBackupExportUriState = pendingBackupExportUriState,
            pendingBackupImportUriState = pendingBackupImportUriState,
            backupPassphraseInputState = backupPassphraseInputState,
        )
    }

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
        codeOpsState.hasAny ||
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

    val shellLifecycleOwner = LocalLifecycleOwner.current
    var hasLocalNetworkPermission by remember(context) {
        mutableStateOf(LocalNetworkPermission.isGranted(context))
    }
    var promptedLocalNetworkProfileId by remember { mutableStateOf<String?>(null) }
    val localNetworkPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val nowGranted = granted || LocalNetworkPermission.isGranted(context)
        hasLocalNetworkPermission = nowGranted
        if (nowGranted && !appLockManager.isLocked) {
            reloadToken += 1
            activeProfile?.let { prof ->
                if (fastPathRouter.currentState.isFastPathEnabled) {
                    coroutineScope.launch { nativeHomeStore.refresh(prof) }
                }
            }
        }
    }

    fun requestLocalNetworkPermission() {
        if (!LocalNetworkPermission.isRequiredOnThisDevice()) {
            hasLocalNetworkPermission = true
            return
        }
        promptedLocalNetworkProfileId = activeProfile?.id ?: "__global__"
        localNetworkPermissionLauncher.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
    }

    fun openAppSettingsForLocalNetwork() {
        try {
            appLockManager.markOneShotExternalActivityLaunched()
            context.startActivity(LocalNetworkPermission.buildAppSettingsIntent(context))
        } catch (_: Exception) {
        }
    }

    DisposableEffect(shellLifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                val nowGranted = LocalNetworkPermission.isGranted(context)
                if (nowGranted && !hasLocalNetworkPermission) {
                    hasLocalNetworkPermission = true
                    if (!appLockManager.isLocked) {
                        reloadToken += 1
                        activeProfile?.let { prof ->
                            if (fastPathRouter.currentState.isFastPathEnabled) {
                                coroutineScope.launch { nativeHomeStore.refresh(prof) }
                            }
                        }
                    }
                }
            }
        }
        shellLifecycleOwner.lifecycle.addObserver(observer)
        onDispose { shellLifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(activeProfile?.id, shellState.loadError, hasLocalNetworkPermission, appLockState.isLocked) {
        val profile = activeProfile ?: return@LaunchedEffect
        val err = shellState.loadError ?: return@LaunchedEffect
        if (appLockState.isLocked) return@LaunchedEffect
        if (!LocalNetworkPermission.isRequiredOnThisDevice() || hasLocalNetworkPermission) return@LaunchedEffect
        if (err.kind == HealthProbeErrorKind.LocalNetworkPermission &&
            promptedLocalNetworkProfileId != profile.id
        ) {
            promptedLocalNetworkProfileId = profile.id
            localNetworkPermissionLauncher.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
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

    fun tryOpenNativeDailyNoteInFastPath(
        requestedVaultId: String? = null,
        requestedHostId: String? = null,
    ): Boolean {
        val profile = latestActiveProfile ?: return false
        val isHub = chromeStore.dock.nav.isHub || profile.kind == ServerKind.HUB
        val ctx = lastRouteStore.contextFor(profile)
        val availableVaults = nativeHomeStore.currentState.vaults.ifEmpty {
            NativeVaultTreeBuilder.syntheticFleetVaults(offlineNotesCoordinator.uiState.value.cachedNotes)
        }
        val useTabPool = latestUsesSessionTabPool || latestUsesWideTabletLayout
        val activeTabStore = if (useTabPool) {
            latestWindowTabStore ?: sessionTabStoreRegistry.getStore(windowInstanceId)
        } else {
            null
        }
        NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled = fastPathRouter.currentState.isFastPathEnabled,
            isLocked = appLockManager.isLocked,
            requestedVaultId = requestedVaultId,
            requestedHostId = requestedHostId,
            useSessionTabPool = useTabPool,
            tabStore = activeTabStore,
            fastPathRouter = fastPathRouter,
            appLevelNotesStore = nativeNotesStore,
            appLevelChatStore = nativeChatStore,
            availableVaults = availableVaults,
            defaultVaultIdHint = ctx.defaultVaultId,
            defaultHostIdHint = ctx.defaultHostId,
            isHub = isHub,
        ) ?: return false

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
        inAppSheetUrl = null
        return true
    }

    fun tryOpenNativeAgentsTabInFastPath(hostId: String? = null): Boolean {
        if (!fastPathRouter.currentState.isFastPathEnabled ||
            !AppLockPolicy.allowsMissionControlPresentation(isLocked = appLockManager.isLocked)
        ) {
            return false
        }
        hostId?.let { nativeMissionControlStore.setSelectedHostFilterId(it) }
        fastPathRouter.openMissionControl()
        return true
    }

    fun selectDockTabNow(tab: com.shifamily.pocketagent.core.NativeDockTab): Boolean {
        if (appLockManager.isLocked) return false
        val profile = latestActiveProfile ?: return false
        val isHub = chromeStore.dock.nav.isHub || profile.kind == ServerKind.HUB
        if (tab == com.shifamily.pocketagent.core.NativeDockTab.HUB && !isHub) {
            return false
        }
        if (tab == com.shifamily.pocketagent.core.NativeDockTab.AGENTS && tryOpenNativeAgentsTabInFastPath()) {
            return true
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

    fun openFileBrowserIfUnlocked(request: FileBrowserOpenRequest) {
        if (!AppLockPolicy.allowsFileBrowserPresentation(isLocked = appLockManager.isLocked)) return
        if ((store.activeProfile ?: latestActiveProfile) == null) return
        codeOpsState.activeFileBrowserRequest = request
    }

    fun openCiLogViewerIfUnlocked(request: CiLogViewerRequest) {
        if (!AppLockPolicy.allowsCiLogViewerPresentation(isLocked = appLockManager.isLocked)) return
        if ((store.activeProfile ?: latestActiveProfile) == null) return
        codeOpsState.activeCiLogRequest = request
    }

    fun openOpsConsoleIfUnlocked(
        initialTab: NativeOpsConsoleTab = NativeOpsConsoleTab.CRON,
        initialHostId: String? = null,
    ) {
        if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = appLockManager.isLocked)) return
        val prof = store.activeProfile ?: latestActiveProfile ?: return
        val resolvedHost = initialHostId?.trim()?.ifEmpty { null }
            ?: nativeHomeStore.currentState.selectedHostId
            ?: lastRouteStore.snapshot(prof.id).lastHostId
        showingSwitcher = false
        showingAttentionInbox = false
        attentionInboxSection = null
        codeOpsState.activeOpsConsoleRequest = OpsConsoleOpenRequest(
            initialTab = initialTab,
            initialHostId = resolvedHost,
        )
    }

    fun openFleetAdminIfUnlocked(
        initialTab: NativeFleetAdminTab = NativeFleetAdminTab.HOSTS,
        initialHostId: String? = null,
    ) {
        if (!AppLockPolicy.allowsFleetAdminPresentation(isLocked = appLockManager.isLocked)) return
        val prof = store.activeProfile ?: latestActiveProfile ?: return
        val resolvedHost = initialHostId?.trim()?.ifEmpty { null }
            ?: nativeHomeStore.currentState.selectedHostId
            ?: lastRouteStore.snapshot(prof.id).lastHostId
        showingSwitcher = false
        showingAttentionInbox = false
        attentionInboxSection = null
        codeOpsState.activeFleetAdminRequest = FleetAdminOpenRequest(
            initialTab = initialTab,
            initialHostId = resolvedHost,
        )
    }

    fun openDeviceApprovalIfUnlocked() {
        if (!AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = appLockManager.isLocked)) return
        if ((store.activeProfile ?: latestActiveProfile) == null) return
        showingSwitcher = false
        showingAttentionInbox = false
        attentionInboxSection = null
        codeOpsState.showingDeviceApproval = true
    }

    fun openGlobalSearchIfUnlocked(initialQuery: String? = null): Boolean {
        if (!AppLockPolicy.allowsGlobalSearchPresentation(isLocked = appLockManager.isLocked)) return false
        if ((store.activeProfile ?: latestActiveProfile) == null) return false
        showingCommandPalette = false
        showingSwitcher = false
        showingShortcutHud = false
        val trimmed = initialQuery?.trim().orEmpty()
        if (trimmed.isNotEmpty()) {
            nativeGlobalSearchStore.setQuery(trimmed)
        }
        codeOpsState.showingGlobalSearch = true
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

            is PocketAgentDeepLink.OpenPdfAnnotator -> {
                if (AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = appLockManager.isLocked) &&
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
                    if (codeOpsState.activePdfAnnotatorRequest != null) {
                        // Route replacement through NativePdfAnnotatorScreen's unsaved-ink flush/discard guard.
                        val currentId = codeOpsState.activePdfAnnotatorRequest?.requestId
                        val distinctReq = if (link.request.requestId == currentId) {
                            link.request.copy(requestId = "${link.request.requestId}_${UUID.randomUUID().toString().take(8)}")
                        } else {
                            link.request
                        }
                        codeOpsState.pendingPdfReplacementRequest = distinctReq
                    } else {
                        codeOpsState.activePdfAnnotatorFromBridge = false
                        codeOpsState.activePdfAnnotatorRequest = link.request
                    }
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
                if (link is PocketAgentDeepLink.RunQuickAction &&
                    link.action == QuickAction.OPEN_AGENTS &&
                    tryOpenNativeAgentsTabInFastPath(hostId = link.hostId)
                ) {
                    return
                }
                if (link is PocketAgentDeepLink.RunQuickAction &&
                    link.action == QuickAction.OPEN_DAILY_NOTE &&
                    tryOpenNativeDailyNoteInFastPath(
                        requestedVaultId = link.vaultId,
                        requestedHostId = link.hostId,
                    )
                ) {
                    return
                }
                if (link is PocketAgentDeepLink.OpenRoute) {
                    val dailyTarget = NativeDailyNoteRoutingPolicy.parseDailyNoteHashRoute(link.rawRoute)
                    if (dailyTarget != null &&
                        tryOpenNativeDailyNoteInFastPath(
                            requestedVaultId = dailyTarget.first,
                            requestedHostId = dailyTarget.second ?: link.hostId,
                        )
                    ) {
                        return
                    }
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

    fun currentHardwareFocusTarget(): HardwareKeyFocusTarget {
        val activeTerminal = sessionTabStoreRegistry.getStore(windowInstanceId)?.activeTerminalStore
            ?: nativeTerminalStore
        return resolveWindowHardwareKeyFocusTarget(
            isLocked = appLockManager.isLocked,
            fastPathState = fastPathRouter.currentState,
            primaryTerminalStore = activeTerminal,
            isPrimaryTerminalViewFocused = codeOpsState.primaryNativeTerminalFocused,
            inspectorHandle = workspaceInspectorRegistry.getHandle(windowInstanceId),
            isWebTerminalFocused = shellState.isTerminalFocused,
            isWideTabletShellActive = latestUsesWideTabletLayout,
            isPrimaryTextInputFocused = codeOpsState.primaryTextInputFocused,
        )
    }

    fun handleHardwareAction(action: HardwareKeyAction): Boolean {
        if (appLockManager.isLocked) return false
        if (onboardingMode != null) return false
        when (HardwareKeyRouterPolicy.resolveDispatchTarget(action, currentHardwareFocusTarget())) {
            HardwareKeyDispatchTarget.PRIMARY_NATIVE_TERMINAL -> {
                val activeTerminal = sessionTabStoreRegistry.getStore(windowInstanceId)?.activeTerminalStore
                    ?: nativeTerminalStore
                return dispatchHardwareActionToNativeTerminal(action, activeTerminal) == true
            }

            HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL -> {
                val paired = workspaceInspectorRegistry.getHandle(windowInstanceId)?.pairedTerminalStore
                return paired != null && dispatchHardwareActionToNativeTerminal(action, paired) == true
            }

            HardwareKeyDispatchTarget.PASS_THROUGH_TO_FOCUSED_VIEW -> {
                return false
            }

            HardwareKeyDispatchTarget.SHELL -> Unit
        }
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

            HardwareKeyAction.OpenGlobalSearch -> {
                if (codeOpsState.showingGlobalSearch) {
                    codeOpsState.showingGlobalSearch = false
                    nativeGlobalSearchStore.clearAll()
                    true
                } else {
                    openGlobalSearchIfUnlocked()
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

            HardwareKeyAction.ToggleWorkspaceInspector -> {
                val fp = fastPathRouter.currentState
                val target = fp.selectedTarget
                val hasWideTabWindow = latestUsesWideTabletLayout || sessionTabStoreRegistry.getStore(windowInstanceId) != null
                val supportsInspector = when {
                    fp.shouldShowNativeSurface && !fp.isShowingMissionControl ->
                        target != null && !target.isNotesVault && !target.isDocWorkspace
                    !fp.shouldShowNativeSurface && hasWideTabWindow -> true
                    else -> false
                }
                if (supportsInspector && AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = false)) {
                    workspaceInspectorRegistry.getHandle(windowInstanceId)?.inspectorStore?.toggleInspector()
                    true
                } else {
                    false
                }
            }

            HardwareKeyAction.ToggleSidebar -> {
                if (latestUsesWideTabletLayout) {
                    codeOpsState.wideShellKeyCommand = TabletWideShellKeyCommand(action = action)
                    true
                } else if (latestDesktopChromeMode != DesktopChromeMode.COMPACT) {
                    didUserToggleSidebar = true
                    desktopSidebarCollapsed = !desktopSidebarCollapsed
                    desktopWindowRegistry?.setSidebarCollapsed(windowInstanceId, desktopSidebarCollapsed)
                    true
                } else {
                    false
                }
            }

            HardwareKeyAction.NewTab,
            HardwareKeyAction.NewCodingSession,
            -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsSessionLauncherPresentation(isLocked = false)
                ) {
                    false
                } else {
                    showingSwitcher = false
                    showingShortcutHud = false
                    showingCommandPalette = false
                    codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
                        kind = NativeSessionLaunchKind.CODING_SESSION,
                        hostId = nativeHomeStore.currentState.selectedHostId,
                    )
                    true
                }
            }

            HardwareKeyAction.NewPocketAgentChat -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsSessionLauncherPresentation(isLocked = false)
                ) {
                    false
                } else {
                    showingSwitcher = false
                    showingShortcutHud = false
                    showingCommandPalette = false
                    codeOpsState.activeNewSessionRequest = NewSessionSheetRequest(
                        kind = NativeSessionLaunchKind.POCKET_AGENT,
                        hostId = nativeHomeStore.currentState.selectedHostId,
                    )
                    true
                }
            }

            HardwareKeyAction.CloseTab,
            HardwareKeyAction.PreviousTab,
            HardwareKeyAction.NextTab,
            HardwareKeyAction.KeepTabOpen,
            HardwareKeyAction.CloseOtherTabs,
            -> {
                if (latestUsesWideTabletLayout) {
                    codeOpsState.wideShellKeyCommand = TabletWideShellKeyCommand(action = action)
                    true
                } else {
                    false
                }
            }

            HardwareKeyAction.OpenQuickCapture -> {
                if (latestActiveProfile == null) {
                    false
                } else {
                    showingSwitcher = false
                    showingShortcutHud = false
                    quickCaptureInitialHostId = nativeHomeStore.currentState.selectedHostId
                    quickCaptureAutoScan = false
                    showingQuickCapture = true
                    true
                }
            }

            HardwareKeyAction.OpenVoiceMode -> {
                val prof = latestActiveProfile ?: return false
                if (!AppLockPolicy.allowsVoiceModePresentation(isLocked = false)) {
                    false
                } else {
                    openVoiceModeOverlay(
                        profile = prof,
                        triggerWebStart = !chromeStore.voice.voice.active,
                    )
                    true
                }
            }

            HardwareKeyAction.OpenMeetingRecorder -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = false)
                ) {
                    false
                } else {
                    showingSwitcher = false
                    showingShortcutHud = false
                    meetingRecorderInitialHostId = nativeHomeStore.currentState.selectedHostId
                    meetingRecorderInitialVaultId = null
                    showingMeetingRecorder = true
                    true
                }
            }

            HardwareKeyAction.OpenDiff -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsDiffViewerPresentation(isLocked = false)
                ) {
                    false
                } else if (latestUsesWideTabletLayout) {
                    codeOpsState.wideShellKeyCommand = TabletWideShellKeyCommand(action = action)
                    true
                } else {
                    val activeProf = latestActiveProfile ?: return false
                    val fp = fastPathRouter.currentState
                    val req = if (fp.shouldShowNativeSurface) {
                        fp.selectedTarget?.diffViewerRequest
                    } else {
                        val hash = (webControllerRef?.currentLiveUrl ?: shellState.currentUrl)?.let {
                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = activeProf.origin)
                        }
                        SessionRouteExtractor.extractDiffRequestFromHash(hash)
                    }
                    if (req != null) {
                        activeDiffViewerRequest = req
                        true
                    } else {
                        false
                    }
                }
            }

            HardwareKeyAction.OpenFiles -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsFileBrowserPresentation(isLocked = false)
                ) {
                    false
                } else if (latestUsesWideTabletLayout) {
                    codeOpsState.wideShellKeyCommand = TabletWideShellKeyCommand(action = action)
                    true
                } else {
                    val target = fastPathRouter.currentState.selectedTarget
                    val req = when (target) {
                        is FastPathTargetSelection.CodingSession -> FileBrowserOpenRequest.forSession(
                            sessionId = target.sessionId,
                            hostId = target.hostId,
                            title = target.title,
                            cwd = target.cwd,
                            transport = DiffViewerSessionTransport.STRUCTURED,
                        )

                        is FastPathTargetSelection.TerminalSession -> FileBrowserOpenRequest.forSession(
                            sessionId = target.sessionId,
                            hostId = target.hostId,
                            title = target.title,
                            cwd = target.cwd,
                            transport = DiffViewerSessionTransport.TERMINAL,
                        )

                        else -> null
                    }
                    if (req != null) {
                        openFileBrowserIfUnlocked(req)
                        true
                    } else {
                        false
                    }
                }
            }

            HardwareKeyAction.OpenAttentionInbox -> {
                val prof = latestActiveProfile ?: return false
                if (!AppLockPolicy.allowsAttentionInboxPresentation(isLocked = false)) {
                    false
                } else {
                    openAttentionInboxIfUnlocked(section = null, profile = prof)
                    true
                }
            }

            HardwareKeyAction.OpenActivity -> {
                val prof = latestActiveProfile ?: return false
                if (tryOpenNativeAgentsTabInFastPath()) {
                    true
                } else {
                    val hash = FastPathRouteBuilder.agentsHash(
                        serverKind = prof.kind,
                        hostId = nativeHomeStore.currentState.selectedHostId,
                    )
                    dispatchResolvedRoute(hashRoute = hash, action = null, prefersAdjacentWindow = false, targetProfile = prof)
                    true
                }
            }

            HardwareKeyAction.OpenOpsConsole -> {
                if (latestActiveProfile == null ||
                    !AppLockPolicy.allowsOpsConsolePresentation(isLocked = false)
                ) {
                    false
                } else {
                    openOpsConsoleIfUnlocked(
                        initialTab = NativeOpsConsoleTab.CRON,
                        initialHostId = nativeHomeStore.currentState.selectedHostId,
                    )
                    true
                }
            }

            HardwareKeyAction.ToggleFullWeb -> {
                val prof = latestActiveProfile ?: return false
                if (latestUsesWideTabletLayout) {
                    codeOpsState.wideShellKeyCommand = TabletWideShellKeyCommand(action = action)
                    true
                } else if (fastPathRouter.currentState.shouldShowNativeSurface) {
                    val route = fastPathRouter.currentState.selectedTarget?.fullWebHashRoute
                        ?: FastPathRouteBuilder.homeHash(nativeHomeStore.currentState.selectedHostId)
                    fastPathRouter.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
                    dispatchResolvedRoute(hashRoute = route, action = null, prefersAdjacentWindow = false, targetProfile = prof)
                    true
                } else if (fastPathRouter.currentState.canReturnToNativeHome) {
                    fastPathRouter.returnToNativeHome()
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
            CommandPaletteBuiltInAction.GLOBAL_SEARCH -> {
                openGlobalSearchIfUnlocked()
                return
            }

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
                            offlineNotesCoordinator.handleLogout(latestActiveProfile)
                            externalAutomationManager.handleLogout()
                            PocketAgentApplication.wipeAllNativeStoresOnLogout(
                                attentionInboxStore = attentionInboxStore,
                                diffViewerStoreRegistry = diffViewerStoreRegistry,
                                fastPathRouter = fastPathRouter,
                                nativeHomeStore = nativeHomeStore,
                                nativeChatStore = nativeChatStore,
                                nativeTerminalStore = nativeTerminalStore,
                                nativeBrowserStore = nativeBrowserStore,
                                nativeGlobalSearchStore = nativeGlobalSearchStore,
                                nativeNotesStore = nativeNotesStore,
                                nativeNotesTreePreferences = nativeNotesTreePreferences,
                                loggedOutServerId = latestActiveProfile?.id,
                                nativeStudyDeckStore = nativeStudyDeckStore,
                                nativeNoteEditorStore = nativeNoteEditorStore,
                                nativeAnnotationsStore = nativeAnnotationsStore,
                                pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
                                nativeImportTriageStore = nativeImportTriageStore,
                                nativeDocWorkspacesStore = nativeDocWorkspacesStore,
                                nativeFileBrowserStore = nativeFileBrowserStore,
                                nativeCiLogStore = nativeCiLogStore,
                                nativeOpsConsoleStore = nativeOpsConsoleStore,
                                nativeDeviceApprovalStore = nativeDeviceApprovalStore,
                                nativeFleetAdminStore = nativeFleetAdminStore,
                                nativeSessionLauncherStore = nativeSessionLauncherStore,
                                nativeMissionControlStore = nativeMissionControlStore,
                                nativeUsageStore = nativeUsageStore,
                                workspaceInspectorRegistry = workspaceInspectorRegistry,
                                sessionTabStoreRegistry = sessionTabStoreRegistry,
                                nativeWorktreeManagerStore = nativeWorktreeManagerStore,
                                tabletChatScrollMemory = chatScrollMemory,
                                onDeviceSummaryManager = onDeviceSummaryManager,
                            )
                            activeDiffViewerRequest = null
                            codeOpsState.clearAll()
                            chatScrollMemory.clearAll()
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
                            nativeTerminalStore.setAuthenticated(true)
                            nativeBrowserStore.setAuthenticated(true)
                            nativeGlobalSearchStore.setAuthenticated(true)
                            nativeNotesStore.setAuthenticated(true)
                            nativeStudyDeckStore.setAuthenticated(true)
                            nativeFileBrowserStore.setAuthenticated(true)
                            nativeCiLogStore.setAuthenticated(true)
                            nativeOpsConsoleStore.setAuthenticated(true)
                            syncMissionControlStoresAuth(nativeSessionLauncherStore, nativeMissionControlStore, nativeUsageStore, true)
                            syncFleetAdminStoresAuth(nativeDeviceApprovalStore, nativeFleetAdminStore, true)
                            syncNotesDocsStoresAuth(
                                nativeNoteEditorStore,
                                nativeAnnotationsStore,
                                nativeImportTriageStore,
                                nativeDocWorkspacesStore,
                                true,
                            )
                            syncWorkspaceStoresAuth(workspaceInspectorRegistry, nativeWorktreeManagerStore, true)
                            sessionTabStoreRegistry.setAuthenticated(true)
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
                        val active = latestActiveProfile
                        if (active != null) {
                            store.reconcileKindFromNavState(
                                id = active.id,
                                payload = message.payload,
                                isAuthenticated = shellState.isAuthenticated,
                                sourceOrigin = webControllerRef?.currentOriginGuard?.allowedOrigin,
                            )
                        }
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
                                codeOpsState.activePdfAnnotatorRequest != null ||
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

                    is BridgeMessage.OpenPdfAnnotator -> {
                        val req = message.request
                        when {
                            appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativePdfAnnotatorResult(
                                    PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.LOCKED),
                                )
                            }

                            !latestSupportsNativeInk -> {
                                webControllerRef?.dispatchNativePdfAnnotatorResult(
                                    PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.UNAVAILABLE),
                                )
                            }

                            activeInkRequest != null ||
                                codeOpsState.activePdfAnnotatorRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                showingSwitcher ||
                                showingCommandPalette ||
                                showingOfflineReader ||
                                activeFlashcardStudyRequest != null ||
                                onboardingMode != null ||
                                inAppSheetUrl != null -> {
                                webControllerRef?.dispatchNativePdfAnnotatorResult(
                                    PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.BUSY),
                                )
                            }

                            else -> {
                                codeOpsState.activePdfAnnotatorFromBridge = true
                                codeOpsState.activePdfAnnotatorRequest = req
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
                isTerminalFocused = {
                    HardwareKeyRouterPolicy.isTerminalFocused(currentHardwareFocusTarget())
                },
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
                        codeOpsState.hasAny ||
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
            nativeTerminalStore.handleNetworkPathChanged(
                isOnline = payload.online,
                profile = latestActiveProfile,
            )
            sessionTabStoreRegistry.recordNetworkReachability(
                isOnline = payload.online,
                profile = latestActiveProfile,
            )
            if (!payload.online) {
                nativeHomeStore.stopPolling()
            } else if (!appLockManager.isLocked) {
                nativeBrowserStore.handleNetworkPathRecovered()
                if (AppLockPolicy.allowsFastPathNetworkActivity(isLocked = false) &&
                    fastPathRouter.currentState.shouldShowNativeSurface
                ) {
                    latestActiveProfile?.let { prof ->
                        coroutineScope.launch {
                            nativeHomeStore.refresh(profile = prof, silent = true)
                        }
                    }
                }
            }
        }
    }

    // PA-448: Lightweight background HealthProbe reconciliation whenever the active profile's
    // ServerKind is UNKNOWN (e.g. saved without tapping Test Connection, or legacy profile).
    // Never blocks saving offline and skips all network activity while App Lock is active.
    LaunchedEffect(
        activeProfile?.id,
        activeProfile?.urlString,
        activeProfile?.kind,
        appLockState.isLocked,
        connectivityState.isOnline,
    ) {
        val profile = activeProfile ?: return@LaunchedEffect
        if (appLockState.isLocked || profile.kind != ServerKind.UNKNOWN || !connectivityState.isOnline) {
            return@LaunchedEffect
        }
        val result = withContext(Dispatchers.IO) {
            HealthProbeClient(OkHttpSameOriginTransport()).probe(profile.urlString)
        }
        if (result is HealthProbeResult.Success && result.value.kind != ServerKind.UNKNOWN) {
            val current = store.profile(profile.id)
            if (current != null && current.urlString == profile.urlString) {
                store.updateProbeMetadata(
                    id = profile.id,
                    kind = result.value.kind,
                    version = result.value.version,
                )
            }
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

    LaunchedEffect(fastPathState.shouldShowNativeSurface, fastPathState.selectedTarget) {
        if (!fastPathState.shouldShowNativeSurface || fastPathState.selectedTarget?.isTerminalSession != true) {
            nativeTerminalStore.disconnectAndWipe()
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
            val openPdf = codeOpsState.activePdfAnnotatorRequest
            val pdfWasBridge = codeOpsState.activePdfAnnotatorFromBridge
            if (openPdf != null && pdfWasBridge) {
                controller.dispatchNativePdfAnnotatorResult(
                    PdfAnnotatorResultPayload.cancelled(openPdf.requestId, PdfAnnotatorCancelReason.LOCKED),
                )
            }
            activeDiffViewerRequest = null
            codeOpsState.clearAll()
            chatScrollMemory.clearAll()
            pdfAnnotationStoreRegistry.handleServerSwitched()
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
            ChatImageCache.wipeAll()
            ChatSandboxedRichRenderer.wipeAll()
            nativeTerminalStore.handleServerSwitched()
            nativeBrowserStore.handleServerSwitched()
            nativeGlobalSearchStore.handleServerSwitched()
            nativeNotesStore.handleServerSwitched()
            nativeStudyDeckStore.handleServerSwitched()
            nativeFileBrowserStore.handleServerSwitched()
            nativeCiLogStore.handleServerSwitched()
            nativeOpsConsoleStore.handleServerSwitched()
            syncMissionControlStoresSwitched(nativeSessionLauncherStore, nativeMissionControlStore, nativeUsageStore)
            syncFleetAdminStoresSwitched(nativeDeviceApprovalStore, nativeFleetAdminStore)
            syncNotesDocsStoresSwitched(
                nativeNoteEditorStore,
                nativeAnnotationsStore,
                nativeImportTriageStore,
                nativeDocWorkspacesStore,
            )
            syncWorkspaceStoresSwitched(workspaceInspectorRegistry, nativeWorktreeManagerStore)
            sessionTabStoreRegistry.wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.SERVER_SWITCH)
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
        if (prevId == null &&
            activeProfile != null &&
            fastPathRouter.currentState.isFastPathEnabled &&
            fastPathRouter.currentState.activeSurface == FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED)
        ) {
            // Fresh server added after deleting the last server: re-enter Native Home smoothly.
            fastPathRouter.handleServerSwitched()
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
            val openPdf = codeOpsState.activePdfAnnotatorRequest
            val pdfWasBridge = codeOpsState.activePdfAnnotatorFromBridge
            if (openPdf != null && pdfWasBridge) {
                controller.dispatchNativePdfAnnotatorResult(
                    PdfAnnotatorResultPayload.cancelled(openPdf.requestId, PdfAnnotatorCancelReason.LOCKED),
                )
            }
            activeDiffViewerRequest = null
            codeOpsState.clearAll()
            pdfAnnotationStoreRegistry.setLocked(true)
            activeFlashcardStudyRequest = null
            activeRouteHandoffPayload = null
            showingOnDeviceSummary = false
            onDeviceSummaryManager?.setLocked(true)
            showingMacroEditor = false
            isTrackpadEnabled = false
            diffViewerStoreRegistry.setLocked(true)
            chatScrollMemory.clearAll()
            fastPathRouter.setLocked(true)
            nativeHomeStore.setLocked(true)
            nativeChatStore.setLocked(true)
            nativeTerminalStore.setLocked(true)
            nativeBrowserStore.setLocked(true)
            nativeGlobalSearchStore.setLocked(true)
            nativeNotesStore.setLocked(true)
            nativeStudyDeckStore.setLocked(true)
            nativeFileBrowserStore.setLocked(true)
            nativeCiLogStore.setLocked(true)
            nativeOpsConsoleStore.setLocked(true)
            syncMissionControlStoresLocked(nativeSessionLauncherStore, nativeMissionControlStore, nativeUsageStore, true)
            syncFleetAdminStoresLocked(nativeDeviceApprovalStore, nativeFleetAdminStore, true)
            syncNotesDocsStoresLocked(
                nativeNoteEditorStore,
                nativeAnnotationsStore,
                nativeImportTriageStore,
                nativeDocWorkspacesStore,
                true,
            )
            syncWorkspaceStoresLocked(workspaceInspectorRegistry, nativeWorktreeManagerStore, true)
            sessionTabStoreRegistry.setLocked(true)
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
            pdfAnnotationStoreRegistry.setLocked(false)
            sessionTabStoreRegistry.setLocked(false)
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
        codeOpsState.hasAny ||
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

    val useAdaptiveDarkTheme = isSystemInDarkTheme() &&
        TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(
            layoutProfile = layoutProfile,
            desktopChromeMode = desktopChromeMode,
            isDesktopOrFreeform = isDesktopOrFreeform,
        )

    val effectiveSurface = remember(
        activeProfile,
        appLockState.isLocked,
        shellState.loadError,
        shellState.themeSurface,
        chromeStore.isVoiceModePresented,
        fastPathState,
        layoutProfile,
        useAdaptiveDarkTheme,
        usesWideTabletLayout,
    ) {
        if (chromeStore.isVoiceModePresented && !appLockState.isLocked) {
            ThemeSurfacePayload(
                surface = NativeThemeSurfaceKind.DARK,
                backgroundHex = "#0a0f1c",
                rgb = ThemeSurfaceRgb(10, 15, 28),
            )
        } else if (isNativeTerminalFullScreen(fastPathState, layoutProfile) && !usesWideTabletLayout) {
            ThemeSurfacePayload.DEFAULT_TERMINAL
        } else if (fastPathState.shouldShowNativeSurface || usesWideTabletLayout) {
            if (useAdaptiveDarkTheme) {
                ThemeSurfacePayload.DEFAULT_DARK
            } else {
                ThemeSurfacePayload.DEFAULT_LIGHT
            }
        } else if (appLockState.isLocked || activeProfile == null) {
            if (useAdaptiveDarkTheme) {
                ThemeSurfacePayload.DEFAULT_DARK
            } else {
                ThemeSurfacePayload.DEFAULT_LIGHT
            }
        } else {
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = true,
                isLocked = false,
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

    val overlayServices = remember(
        store,
        lastRouteStore,
        chromeStore,
        attentionInboxStore,
        commandPaletteStore,
        diffViewerStoreRegistry,
        fastPathRouter,
        nativeHomeStore,
        nativeChatStore,
        nativeTerminalStore,
        nativeBrowserStore,
        nativeGlobalSearchStore,
        nativeNotesStore,
        nativeNotesTreePreferences,
        nativeStudyDeckStore,
        nativeNoteEditorStore,
        nativeAnnotationsStore,
        pdfAnnotationService,
        pdfAnnotationStoreRegistry,
        nativeImportTriageStore,
        nativeDocWorkspacesStore,
        nativeFileBrowserStore,
        nativeCiLogStore,
        nativeOpsConsoleStore,
        nativeDeviceApprovalStore,
        nativeFleetAdminStore,
        appLockManager,
        nativeSessionLauncherService,
        nativeSessionLauncherStore,
        nativeMissionControlStore,
        nativeUsageStore,
        workspaceInspectorRegistry,
        sessionTabStoreRegistry,
        nativeWorktreeManagerStore,
        chatScrollMemory,
        terminalMacroStore,
        keepAwakeManager,
        toastPresenter,
        quickLookTempStaging,
        sessionCookieMirror,
        offlineNotesCoordinator,
        captureQueueCoordinator,
        audioFocusManager,
        appSearchIndexManager,
        connectivityObserver,
        webCacheManager,
        localNotificationManager,
        liveUpdateNotificationManager,
        nativePushCoordinator,
        widgetCoordinator,
        diagnosticsHealthTracker,
        onDeviceSummaryManager,
        codeOpsState,
        supportsNativeInk,
        reducedMotion,
    ) {
        RootShellOverlayServices(
            store = store,
            lastRouteStore = lastRouteStore,
            chromeStore = chromeStore,
            attentionInboxStore = attentionInboxStore,
            commandPaletteStore = commandPaletteStore,
            diffViewerStoreRegistry = diffViewerStoreRegistry,
            fastPathRouter = fastPathRouter,
            nativeHomeStore = nativeHomeStore,
            nativeChatStore = nativeChatStore,
            nativeTerminalStore = nativeTerminalStore,
            nativeBrowserStore = nativeBrowserStore,
            nativeGlobalSearchStore = nativeGlobalSearchStore,
            nativeNotesStore = nativeNotesStore,
            nativeNotesTreePreferences = nativeNotesTreePreferences,
            nativeStudyDeckStore = nativeStudyDeckStore,
            nativeNoteEditorStore = nativeNoteEditorStore,
            nativeAnnotationsStore = nativeAnnotationsStore,
            pdfAnnotationService = pdfAnnotationService,
            pdfAnnotationStoreRegistry = pdfAnnotationStoreRegistry,
            nativeImportTriageStore = nativeImportTriageStore,
            nativeDocWorkspacesStore = nativeDocWorkspacesStore,
            nativeFileBrowserStore = nativeFileBrowserStore,
            nativeCiLogStore = nativeCiLogStore,
            nativeOpsConsoleStore = nativeOpsConsoleStore,
            nativeDeviceApprovalStore = nativeDeviceApprovalStore,
            nativeFleetAdminStore = nativeFleetAdminStore,
            appLockManager = appLockManager,
            nativeSessionLauncherService = nativeSessionLauncherService,
            nativeSessionLauncherStore = nativeSessionLauncherStore,
            nativeMissionControlStore = nativeMissionControlStore,
            nativeUsageStore = nativeUsageStore,
            workspaceInspectorRegistry = workspaceInspectorRegistry,
            sessionTabStoreRegistry = sessionTabStoreRegistry,
            nativeWorktreeManagerStore = nativeWorktreeManagerStore,
            chatScrollMemory = chatScrollMemory,
            terminalMacroStore = terminalMacroStore,
            keepAwakeManager = keepAwakeManager,
            toastPresenter = toastPresenter,
            quickLookTempStaging = quickLookTempStaging,
            sessionCookieMirror = sessionCookieMirror,
            offlineNotesCoordinator = offlineNotesCoordinator,
            captureQueueCoordinator = captureQueueCoordinator,
            audioFocusManager = audioFocusManager,
            appSearchIndexManager = appSearchIndexManager,
            connectivityObserver = connectivityObserver,
            webCacheManager = webCacheManager,
            localNotificationManager = localNotificationManager,
            liveUpdateNotificationManager = liveUpdateNotificationManager,
            nativePushCoordinator = nativePushCoordinator,
            widgetCoordinator = widgetCoordinator,
            diagnosticsHealthTracker = diagnosticsHealthTracker,
            onDeviceSummaryManager = onDeviceSummaryManager,
            codeOpsState = codeOpsState,
            supportsNativeInk = supportsNativeInk,
            reducedMotion = reducedMotion,
        )
    }

    val viewportDeps = RootShellViewportDeps(
        activity = activity,
        context = context,
        coroutineScope = coroutineScope,
        windowInstanceId = windowInstanceId,
        windowTabStore = windowTabStore,
        windowInspectorHandle = windowInspectorHandle,
        windowInspectorDiffStore = windowInspectorDiffStore,
        services = overlayServices,
        shellState = shellState,
        controller = controller,
        dropOverlayState = dropOverlayState,
        hardwareKeyRouter = hardwareKeyRouter,
        hapticsManager = hapticsManager,
        spokenCueService = spokenCueService,
        clientIdentityStore = clientIdentityStore,
        profileBackupManager = profileBackupManager,
        bubbleNotificationManager = bubbleNotificationManager,
        desktopWindowRegistry = desktopWindowRegistry,
        meetingRecorderCoordinator = meetingRecorderCoordinator,
        entityCoordinator = entityCoordinator,
        externalAutomationManager = externalAutomationManager,
        watchDataLayerBridge = watchDataLayerBridge,
        pipStatusCoordinator = pipStatusCoordinator,
        downloadManager = downloadManager,
        safCreateDocLauncher = safCreateDocLauncher,
        backupExportLauncher = backupExportLauncher,
        backupImportLauncher = backupImportLauncher,
    )
    val viewportSnapshots = RootShellViewportSnapshots(
        storeSnapshot = storeSnapshot,
        activeProfile = activeProfile,
        appLockState = appLockState,
        appSearchState = appSearchState,
        keepAwakeState = keepAwakeState,
        spokenCueState = spokenCueState,
        offlineNotesState = offlineNotesState,
        externalAutomationState = externalAutomationState,
        profileBackupState = profileBackupState,
        bubbleState = bubbleState,
        meetingRecorderState = meetingRecorderState,
        pipState = pipState,
        liveConnectionState = liveConnectionState,
        remotePushState = remotePushState,
        captureQueueCounts = captureQueueCounts,
        fastPathState = fastPathState,
        connectivityState = connectivityState,
        onDeviceSummaryState = onDeviceSummaryState,
        downloadBanner = downloadBanner,
        layoutProfile = layoutProfile,
        latestLayoutProfile = latestLayoutProfile,
        externalDisplayMetrics = externalDisplayMetrics,
        desktopChromeMode = desktopChromeMode,
        usesWideTabletLayout = usesWideTabletLayout,
        usesSessionTabPool = usesSessionTabPool,
        webBackDecision = backDecision,
        effectiveSurface = effectiveSurface,
        backgroundColor = backgroundColor,
        postureLabel = postureLabel,
        activeOriginGuard = activeOriginGuard,
        hasNativeModal = hasNativeModal,
        hasLocalNetworkPermission = hasLocalNetworkPermission,
        isInPictureInPictureMode = isInPictureInPictureMode,
        webControllerRef = webControllerRef,
        predictiveBackProgress = predictiveBackProgress,
    )
    val viewportActions = RootShellViewportActions(
        currentHardwareFocusTarget = ::currentHardwareFocusTarget,
        handleHardwareAction = ::handleHardwareAction,
        tryOpenNativeAgentsTabInFastPath = { tryOpenNativeAgentsTabInFastPath() },
        tryOpenNativeNotesTabInFastPath = ::tryOpenNativeNotesTabInFastPath,
        openAttentionInboxIfUnlocked = { section, profile ->
            openAttentionInboxIfUnlocked(
                section = section,
                profile = profile ?: store.activeProfile ?: latestActiveProfile,
            )
        },
        openVoiceModeOverlay = { profile, mode, hostLabel, hostId, triggerWebStart ->
            openVoiceModeOverlay(
                profile = profile,
                mode = mode,
                hostLabel = hostLabel,
                hostId = hostId,
                triggerWebStart = triggerWebStart,
            )
        },
        launchNewAdjacentWindowForCurrentPage = ::launchNewAdjacentWindowForCurrentPage,
        launchIndependentDesktopWindow = ::launchIndependentDesktopWindow,
        dispatchResolvedRoute = { hashRoute, action, prefersAdjacentWindow, notificationTag, targetProfile ->
            dispatchResolvedRoute(
                hashRoute = hashRoute,
                action = action,
                prefersAdjacentWindow = prefersAdjacentWindow,
                notificationTag = notificationTag,
                targetProfile = targetProfile,
            )
        },
        openFileBrowserIfUnlocked = ::openFileBrowserIfUnlocked,
        openCiLogViewerIfUnlocked = ::openCiLogViewerIfUnlocked,
        openOpsConsoleIfUnlocked = ::openOpsConsoleIfUnlocked,
        openFleetAdminIfUnlocked = ::openFleetAdminIfUnlocked,
        openDeviceApprovalIfUnlocked = ::openDeviceApprovalIfUnlocked,
        openFlashcardStudyIfUnlocked = ::openFlashcardStudyIfUnlocked,
        handleDownloadStart = ::handleDownloadStart,
        handleCommandPaletteSelection = ::handleCommandPaletteSelection,
        routeIncomingEvent = ::routeIncomingEvent,
        canAcceptNativeDropNow = ::canAcceptNativeDropNow,
        requestPostNotificationsOnce = ::requestPostNotificationsOnce,
        requestLocalNetworkPermission = ::requestLocalNetworkPermission,
        openAppSettingsForLocalNetwork = ::openAppSettingsForLocalNetwork,
    )

    ExternalDisplayScaleWrapper(metrics = externalDisplayMetrics) {
        RootShellViewport(
            deps = viewportDeps,
            snapshots = viewportSnapshots,
            uiState = viewportState,
            actions = viewportActions,
        )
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
