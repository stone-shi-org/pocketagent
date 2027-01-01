package com.shifamily.pocketagent

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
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
import androidx.compose.material3.Text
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.ai.OnDeviceSummarySheet
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AppSearchDomain
import com.shifamily.pocketagent.core.AppSearchIndexItem
import com.shifamily.pocketagent.core.AppSearchItemKind
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxWebEventKind
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.CommandPaletteBuiltInAction
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DesktopChromeMode
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DesktopWindowInstanceState
import com.shifamily.pocketagent.core.DesktopWindowLaunchTarget
import com.shifamily.pocketagent.core.DesktopWindowRole
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DismissApprovalBannerPayload
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.DownloadValidationResult
import com.shifamily.pocketagent.core.DropEligibilityPolicy
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.LiveTextPostAuthDecision
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LiveTextScannerPolicy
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
import com.shifamily.pocketagent.core.NativeThemeSurfaceKind
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NewWindowRoutingDecision
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PdfAnnotatorCancelReason
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.PdfAnnotatorResultPayload
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionRouteExtractor
import com.shifamily.pocketagent.core.ShellSurfacePolicy
import com.shifamily.pocketagent.core.SpokenCuePolicy
import com.shifamily.pocketagent.core.TerminalPinchEligibilityPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadEligibilityPolicy
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.ThemeSurfacePayload
import com.shifamily.pocketagent.core.ThemeSurfaceRgb
import com.shifamily.pocketagent.core.URLRoutingPolicy
import com.shifamily.pocketagent.core.WindowLaunchRequest
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WindowTitleStateMachine
import com.shifamily.pocketagent.download.AuthenticatedDownloadManager
import com.shifamily.pocketagent.download.CreateDocumentWithMimeContract
import com.shifamily.pocketagent.download.DownloadBannerState
import com.shifamily.pocketagent.download.handleWebDownloadRequest
import com.shifamily.pocketagent.drop.DropZoneOverlay
import com.shifamily.pocketagent.drop.NativeDropOverlayState
import com.shifamily.pocketagent.drop.pocketAgentDropTarget
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.ink.rememberHasStylusHardware
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.multiwindow.MultiWindowLauncher
import com.shifamily.pocketagent.offline.OfflineReaderScreen
import com.shifamily.pocketagent.palette.CommandPaletteDialog
import com.shifamily.pocketagent.pdf.NativePdfAnnotatorScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerCapabilityHelper
import com.shifamily.pocketagent.scanner.LiveTextScannerScreen
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.security.rememberWebViewFileChooserLauncher
import com.shifamily.pocketagent.security.rememberWebViewMediaPermissionLauncher
import com.shifamily.pocketagent.ui.chrome.ApprovalBanner
import com.shifamily.pocketagent.ui.chrome.DesktopWindowHeaderBar
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.LiveStatusPill
import com.shifamily.pocketagent.ui.chrome.NativeChromeStore
import com.shifamily.pocketagent.ui.chrome.VoiceHUD
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.handoff.RouteHandoffQRDialog
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.layout.ExternalDisplayScaleWrapper
import com.shifamily.pocketagent.ui.layout.rememberDeviceLayoutProfile
import com.shifamily.pocketagent.ui.layout.rememberExternalDisplayMetrics
import com.shifamily.pocketagent.ui.screens.ConnectionBanner
import com.shifamily.pocketagent.ui.screens.DownloadBanner
import com.shifamily.pocketagent.ui.screens.KeyboardShortcutHudOverlay
import com.shifamily.pocketagent.ui.screens.LaunchSkeletonOverlay
import com.shifamily.pocketagent.ui.screens.LockScreenOverlay
import com.shifamily.pocketagent.ui.screens.PredictiveBackEdgeIndicator
import com.shifamily.pocketagent.ui.screens.PredictiveBackProgressState
import com.shifamily.pocketagent.ui.screens.ShellActivityHooks
import com.shifamily.pocketagent.ui.screens.ToastOverlay
import com.shifamily.pocketagent.ui.screens.ToastPresenter
import com.shifamily.pocketagent.ui.screens.WebViewPredictiveBackEffect
import com.shifamily.pocketagent.ui.screens.parseHexColorOrDefault
import com.shifamily.pocketagent.ui.screens.rememberReducedMotionEnabled
import com.shifamily.pocketagent.ui.search.NativeGlobalSearchScreen
import com.shifamily.pocketagent.ui.terminal.TerminalMacroBar
import com.shifamily.pocketagent.ui.terminal.TerminalMacroEditorSheet
import com.shifamily.pocketagent.ui.terminal.TerminalTouchTrackpadOverlay
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.SystemBarSurfaceSyncEffect
import com.shifamily.pocketagent.ui.theme.WindowTitleSyncEffect
import com.shifamily.pocketagent.ui.theme.applyWindowTaskTitle
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import com.shifamily.pocketagent.ui.voice.VoiceModeScreen
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Secondary multi-window / Split-Screen breakout Activity launched adjacent to [MainActivity]
 * (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`)
 * for Notes/Ink Breakout windows and Agent sessions on tablets and unfolded foldables.
 *
 * Non-exported (`android:exported="false"`), shares process-scoped [ServerStore],
 * [AppLockManager], [AudioFocusManager], and Chromium `CookieManager`, enforces
 * `OriginGuard` and `FLAG_SECURE`, and owns an independent audio lease ID so closing
 * this window cannot wedge the main window's microphone or focus.
 */
class BreakoutActivity : AppCompatActivity() {

    private var webViewController: PocketWebViewController? = null
    private var shellHooks: ShellActivityHooks? = null
    private val hardwareKeyRouter = HardwareKeyRouter()

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        val profileId = intent?.getStringExtra(MultiWindowLauncher.EXTRA_PROFILE_ID)
        val targetUrl = intent?.getStringExtra(MultiWindowLauncher.EXTRA_TARGET_URL)
        val isBreakout = intent?.getBooleanExtra(MultiWindowLauncher.EXTRA_IS_BREAKOUT, false) == true
        val windowRole = DesktopWindowRole.fromWire(intent?.getStringExtra(MultiWindowLauncher.EXTRA_WINDOW_ROLE))

        val profile = profileId?.let { app.serverStore.profile(it) } ?: app.serverStore.activeProfile
        val originGuard = profile?.let { OriginGuard.fromUrlString(it.urlString) }
        if (profile == null ||
            targetUrl.isNullOrBlank() ||
            originGuard == null ||
            !originGuard.isSameOriginNavigation(targetUrl)
        ) {
            finish()
            return
        }

        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        applyKeepScreenOn(app.keepAwakeManager.shouldKeepScreenOn)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    app.appLockManager.uiState.collect { state ->
                        applyFlagSecure(state.shouldSetFlagSecure)
                    }
                }
                launch {
                    app.keepAwakeManager.uiState.collect { state ->
                        applyKeepScreenOn(state.shouldKeepScreenOn)
                    }
                }
            }
        }

        setContent {
            PocketAgentTheme {
                BreakoutShellScreen(
                    activity = this,
                    app = app,
                    profile = profile,
                    targetUrl = targetUrl,
                    isBreakout = isBreakout,
                    windowRole = windowRole,
                    hardwareKeyRouter = hardwareKeyRouter,
                    onControllerReady = { controller -> webViewController = controller },
                    onActivityHooksReady = { hooks -> shellHooks = hooks },
                    onCloseWindow = { finish() },
                )
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val hooks = shellHooks
        if (hooks != null) {
            if (hooks.isShowingShortcutHud() && event.action == KeyEvent.ACTION_DOWN) {
                val isDismissKey = event.keyCode == KeyEvent.KEYCODE_ESCAPE ||
                    (event.keyCode == KeyEvent.KEYCODE_SLASH && (event.isCtrlPressed || event.isMetaPressed))
                if (isDismissKey) {
                    hooks.dismissShortcutHud()
                    return true
                }
            }
            if (!hooks.isShowingNativeModal()) {
                val handled = hardwareKeyRouter.handleAndroidKeyEvent(
                    event = event,
                    supportsMultiWindow = hooks.supportsMultiWindow(),
                    isTerminalFocused = hooks.isTerminalFocused(),
                    isLocked = app.appLockManager.isLocked,
                    isAppLockEnabled = app.appLockManager.isEnabled,
                    onAction = hooks.handleHardwareAction,
                )
                if (handled) return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onKeyShortcut(keyCode: Int, event: KeyEvent): Boolean {
        if (app.appLockManager.isLocked) return true
        val hooks = shellHooks
        if (hooks != null) {
            if (hooks.isShowingShortcutHud() && event.action == KeyEvent.ACTION_DOWN) {
                if (event.keyCode == KeyEvent.KEYCODE_SLASH && (event.isCtrlPressed || event.isMetaPressed)) {
                    hooks.dismissShortcutHud()
                    return true
                }
            }
            if (!hooks.isShowingNativeModal()) {
                val handled = hardwareKeyRouter.handleAndroidKeyEvent(
                    event = event,
                    supportsMultiWindow = hooks.supportsMultiWindow(),
                    isTerminalFocused = hooks.isTerminalFocused(),
                    isLocked = app.appLockManager.isLocked,
                    isAppLockEnabled = app.appLockManager.isEnabled,
                    onAction = hooks.handleHardwareAction,
                )
                if (handled) return true
            }
        }
        return super.onKeyShortcut(keyCode, event)
    }

    override fun onProvideKeyboardShortcuts(
        data: MutableList<KeyboardShortcutGroup>,
        menu: Menu?,
        deviceId: Int,
    ) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val hooks = shellHooks ?: return
        val groups = hardwareKeyRouter.buildKeyboardShortcutGroups(
            supportsMultiWindow = hooks.supportsMultiWindow(),
            isLocked = app.appLockManager.isLocked,
            isAppLockEnabled = app.appLockManager.isEnabled,
        )
        data.addAll(groups)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        app.appLockManager.onUnexpectedExternalIntent()
    }

    override fun onResume() {
        super.onResume()
        app.appLockManager.onActivityResumed()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        applyKeepScreenOn(app.keepAwakeManager.shouldKeepScreenOn)
        webViewController?.onResume()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            applyFlagSecure(true)
            applyWindowTaskTitle(this, WindowTitlePayload.DEFAULT)
        }
    }

    override fun onPause() {
        webViewController?.onPause()
        super.onPause()
    }

    override fun onStop() {
        webViewController?.flushCookies()
        super.onStop()
    }

    private fun applyFlagSecure(secure: Boolean) {
        if (secure) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

    private fun applyKeepScreenOn(keepScreenOn: Boolean) {
        if (keepScreenOn) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }
}

@Composable
private fun BreakoutShellScreen(
    activity: FragmentActivity,
    app: PocketAgentApplication,
    profile: ServerProfile,
    targetUrl: String,
    isBreakout: Boolean,
    windowRole: DesktopWindowRole = DesktopWindowRole.CUSTOM,
    hardwareKeyRouter: HardwareKeyRouter,
    onControllerReady: (PocketWebViewController?) -> Unit,
    onActivityHooksReady: (ShellActivityHooks?) -> Unit,
    onCloseWindow: () -> Unit,
) {
    val coroutineScope = rememberCoroutineScope()
    val appLockState by app.appLockManager.uiState.collectAsState()
    val layoutProfile = rememberDeviceLayoutProfile()
    val externalDisplayMetrics = rememberExternalDisplayMetrics(layoutProfile)
    val hasStylusHardware = rememberHasStylusHardware()
    val supportsNativeInk = remember(layoutProfile, hasStylusHardware) {
        NativeInkDeviceSupportPolicy.supportsNativeInk(layoutProfile, hasStylusHardware)
    }
    val latestLayoutProfile by rememberUpdatedState(layoutProfile)
    val latestSupportsNativeInk by rememberUpdatedState(supportsNativeInk)

    val windowInstanceId = remember { "breakout-${UUID.randomUUID()}" }
    val shellState = remember { WebShellState() }
    val toastPresenter = remember(coroutineScope) { ToastPresenter(coroutineScope) }
    val downloadManager = remember(activity) {
        AuthenticatedDownloadManager(
            context = activity,
            isLockedProvider = { app.appLockManager.isLocked },
        )
    }
    val downloadBanner by downloadManager.bannerState.collectAsState()

    var pendingSafSource by remember { mutableStateOf<DownloadBannerState.Completed?>(null) }
    var activeInkRequest by remember { mutableStateOf<NativeInkRequest?>(null) }
    var activePdfAnnotatorRequest by remember { mutableStateOf<PdfAnnotatorOpenRequest?>(null) }
    var activeQuickLookRequest by remember { mutableStateOf<QuickLookRequest?>(null) }
    var activeLiveTextRequest by remember { mutableStateOf<LiveTextScanRequest?>(null) }
    var activeDiffViewerRequest by remember { mutableStateOf<DiffViewerOpenRequest?>(null) }
    var activeRouteHandoffPayload by remember { mutableStateOf<RouteHandoffQRPayload?>(null) }
    var showingOnDeviceSummary by remember { mutableStateOf(false) }
    var showingMacroEditor by remember { mutableStateOf(false) }
    var isTrackpadEnabled by remember { mutableStateOf(false) }
    var trackpadMode by remember { mutableStateOf(TerminalTrackpadScrollMode.ARROWS) }
    var showingShortcutHud by remember { mutableStateOf(false) }
    var showingCommandPalette by remember { mutableStateOf(false) }
    var showingGlobalSearch by remember { mutableStateOf(false) }
    var showingOfflineReader by remember { mutableStateOf(false) }
    var showingAttentionInbox by remember { mutableStateOf(false) }
    var attentionInboxSection by remember { mutableStateOf<AttentionInboxSection?>(null) }
    val dropOverlayState = remember { NativeDropOverlayState() }
    var reloadToken by remember { mutableIntStateOf(0) }
    var webControllerRef by remember { mutableStateOf<PocketWebViewController?>(null) }
    var predictiveBackProgress by remember { mutableStateOf<PredictiveBackProgressState?>(null) }
    var windowTitleMachine by remember {
        mutableStateOf(WindowTitleStateMachine(isLocked = app.appLockManager.isLocked))
    }
    val appSearchState by app.appSearchIndexManager.uiState.collectAsState()
    val offlineNotesState by app.offlineNotesCoordinator.uiState.collectAsState()
    val storeSnapshot by app.serverStore.state.collectAsState()
    val bubbleState by app.bubbleNotificationManager.state.collectAsState()
    val onDeviceSummaryState by app.onDeviceSummaryManager.uiState.collectAsState()
    val liveProfile = storeSnapshot.profiles.firstOrNull { it.id == profile.id } ?: profile
    val breakoutHostId = remember(shellState.currentUrl, targetUrl, liveProfile.origin) {
        val hash = (shellState.currentUrl ?: targetUrl).let {
            DeepLinkRouter.extractHashRoute(it, allowedOrigin = liveProfile.origin)
        }
        hash?.let { DeepLinkRouter.extractHostId(it) }
            ?: app.lastRouteStore.snapshot(liveProfile.id).lastHostId
    }
    val breakoutColorBadge = remember(liveProfile, breakoutHostId) {
        HostColorTagResolver.resolveBadge(profile = liveProfile, hostId = breakoutHostId)
    }
    LaunchedEffect(appLockState.isLocked) {
        if (appLockState.isLocked) {
            activeRouteHandoffPayload = null
            showingOnDeviceSummary = false
        }
    }
    val desktopChromeMode = remember(layoutProfile, externalDisplayMetrics) {
        DesktopChromePolicy.resolveChromeMode(layoutProfile, externalDisplayMetrics)
    }

    // Close secondary window immediately if its bound server profile was deleted or origin changed.
    LaunchedEffect(storeSnapshot.profiles) {
        val liveProfile = storeSnapshot.profiles.firstOrNull { it.id == profile.id }
        if (liveProfile == null || liveProfile.origin != profile.origin) {
            onCloseWindow()
        }
    }

    DisposableEffect(windowInstanceId) {
        val initialHash = DeepLinkRouter.extractHashRoute(targetUrl, allowedOrigin = profile.origin) ?: "#/"
        app.desktopWindowRegistry.registerWindow(
            DesktopWindowInstanceState(
                windowId = windowInstanceId,
                profileId = profile.id,
                originSerialized = profile.origin?.serialized,
                currentRoute = initialHash,
                role = windowRole,
                isBreakout = isBreakout,
                isFocused = true,
            ),
        )
        onDispose {
            app.desktopWindowRegistry.unregisterWindow(windowInstanceId)
        }
    }

    val documentScannerLauncher = rememberDocumentScannerLauncher(
        activity = activity,
        isLockedProvider = { app.appLockManager.isLocked },
        onResult = { payload ->
            webControllerRef?.dispatchNativeScanResult(payload)
        },
    )

    val chromeStore = remember(windowInstanceId) {
        NativeChromeStore(
            initialLayoutMode = NativeDockStateMachine.resolveLayoutMode(layoutProfile),
            initialLargeScreen = layoutProfile.supportsMultiWindow,
            isPresentedAsSheet = true,
            initialLocked = app.appLockManager.isLocked,
            keepAwakeManager = app.keepAwakeManager,
            onVoiceNowPlayingChanged = { snapshot ->
                app.audioFocusManager.updateNowPlaying(windowInstanceId, snapshot)
            },
            onWarningHaptic = {
                app.hapticsManager.trigger(
                    style = NativeHapticStyle.WARNING,
                    isLocked = app.appLockManager.isLocked,
                    view = webControllerRef?.webView,
                )
            },
            onVoiceModeHaptic = { style ->
                app.hapticsManager.trigger(
                    style = style,
                    isLocked = app.appLockManager.isLocked,
                    view = webControllerRef?.webView,
                )
            },
        )
    }

    val latestHasNativeModal by rememberUpdatedState(
        activeInkRequest != null ||
            activePdfAnnotatorRequest != null ||
            activeQuickLookRequest != null ||
            activeLiveTextRequest != null ||
            showingShortcutHud ||
            showingCommandPalette ||
            showingGlobalSearch ||
            showingOfflineReader ||
            showingAttentionInbox ||
            chromeStore.isVoiceModePresented,
    )

    val notificationPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        app.localNotificationManager.onPermissionResult(granted)
    }

    val safCreateDocLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
        contract = CreateDocumentWithMimeContract(),
    ) { destUri ->
        val source = pendingSafSource
        pendingSafSource = null
        if (destUri != null && source != null && !app.appLockManager.isLocked) {
            downloadManager.copyToSafUri(
                sourceUri = source.savedUri,
                destinationUri = destUri,
                filename = source.filename,
                mimeType = source.mimeType,
            )
        }
    }

    val webFileChooserLauncher = rememberWebViewFileChooserLauncher(
        isLockedProvider = { app.appLockManager.isLocked },
    )
    val webMediaPermissionLauncher = rememberWebViewMediaPermissionLauncher()

    fun routeSecondaryNewWindow(urlString: String) {
        val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
        when (val decision = URLRoutingPolicy.classifyNewWindow(urlString, guard, latestLayoutProfile.supportsMultiWindow)) {
            is NewWindowRoutingDecision.OpenAdjacentWindow -> {
                MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = profile.id,
                        urlString = decision.urlString,
                        isBreakout = decision.isBreakout,
                    ),
                    originGuard = guard,
                    isLocked = app.appLockManager.isLocked,
                )
            }

            is NewWindowRoutingDecision.NavigateInPlace -> {
                webControllerRef?.loadSameOriginUrl(decision.urlString)
            }

            is NewWindowRoutingDecision.PresentInAppSheet -> {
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

    fun handleHardwareAction(action: HardwareKeyAction): Boolean {
        if (app.appLockManager.isLocked) return false
        return when (action) {
            is HardwareKeyAction.ForwardToWeb -> {
                webControllerRef?.dispatchNativeKey(action.payload) == true
            }

            is HardwareKeyAction.SelectTab -> {
                val isHub = chromeStore.dock.nav.isHub || profile.kind == ServerKind.HUB
                if (action.tab == com.shifamily.pocketagent.core.NativeDockTab.HUB && !isHub) {
                    false
                } else {
                    val hash = DesktopChromePolicy.hashRouteForTab(action.tab, isHub = isHub)
                    val dispatched = webControllerRef?.dispatchNavigateEvent(route = hash) == true
                    if (!dispatched) {
                        DeepLinkRouter.buildUrl(profile.urlString, hash)?.let {
                            webControllerRef?.loadSameOriginUrl(it)
                        }
                    }
                    app.desktopWindowRegistry.updateRoute(windowInstanceId, hash)
                    true
                }
            }

            HardwareKeyAction.OpenCommandPalette -> {
                showingShortcutHud = false
                showingGlobalSearch = false
                app.nativeGlobalSearchStore.clearAll()
                showingCommandPalette = !showingCommandPalette
                true
            }

            HardwareKeyAction.OpenGlobalSearch -> {
                if (AppLockPolicy.allowsGlobalSearchPresentation(isLocked = app.appLockManager.isLocked)) {
                    showingShortcutHud = false
                    showingCommandPalette = false
                    val next = !showingGlobalSearch
                    showingGlobalSearch = next
                    if (!next) {
                        app.nativeGlobalSearchStore.clearAll()
                    }
                    true
                } else {
                    false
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
                    val current = shellState.currentUrl ?: targetUrl
                    routeSecondaryNewWindow(current)
                    true
                }
            }

            HardwareKeyAction.OpenServerSwitcher -> false

            HardwareKeyAction.ToggleShortcutHud -> {
                showingShortcutHud = !showingShortcutHud
                true
            }

            HardwareKeyAction.LockApp -> {
                if (app.appLockManager.isEnabled) {
                    showingShortcutHud = false
                    app.appLockManager.lockIfEnabled()
                    true
                } else {
                    false
                }
            }

            HardwareKeyAction.ToggleWorkspaceInspector,
            HardwareKeyAction.ToggleSidebar,
            HardwareKeyAction.NewTab,
            HardwareKeyAction.CloseTab,
            HardwareKeyAction.PreviousTab,
            HardwareKeyAction.NextTab,
            HardwareKeyAction.KeepTabOpen,
            HardwareKeyAction.CloseOtherTabs,
            HardwareKeyAction.NewCodingSession,
            HardwareKeyAction.NewPocketAgentChat,
            HardwareKeyAction.OpenQuickCapture,
            HardwareKeyAction.OpenVoiceMode,
            HardwareKeyAction.OpenMeetingRecorder,
            HardwareKeyAction.OpenDiff,
            HardwareKeyAction.OpenFiles,
            HardwareKeyAction.OpenAttentionInbox,
            HardwareKeyAction.OpenActivity,
            HardwareKeyAction.OpenOpsConsole,
            HardwareKeyAction.ToggleFullWeb,
            -> false
        }
    }

    fun canAcceptNativeDropNow(): Boolean {
        val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
        return DropEligibilityPolicy.canAcceptDrop(
            isLocked = app.appLockManager.isLocked,
            hasActiveServer = true,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = latestHasNativeModal,
            currentUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl ?: targetUrl,
            originGuard = guard,
        )
    }

    fun handleCommandPaletteSelection(item: CommandPaletteItem, openInNewWindow: Boolean) {
        if (app.appLockManager.isLocked) return
        showingCommandPalette = false
        when (item.builtInAction) {
            CommandPaletteBuiltInAction.NEW_WINDOW -> {
                if (latestLayoutProfile.supportsMultiWindow) {
                    routeSecondaryNewWindow(shellState.currentUrl ?: targetUrl)
                }
                return
            }

            CommandPaletteBuiltInAction.OPEN_OFFLINE_READER -> {
                if (app.offlineNotesCoordinator.isEnabled) {
                    showingOfflineReader = true
                }
                return
            }

            CommandPaletteBuiltInAction.OPEN_APPROVALS -> {
                val hash = if (profile.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
                if (openInNewWindow && latestLayoutProfile.supportsMultiWindow) {
                    DeepLinkRouter.buildUrl(profile.urlString, hash)?.let { routeSecondaryNewWindow(it) }
                } else {
                    webControllerRef?.dispatchNavigateEvent(route = hash)
                }
                return
            }

            CommandPaletteBuiltInAction.GLOBAL_SEARCH -> {
                if (AppLockPolicy.allowsGlobalSearchPresentation(isLocked = app.appLockManager.isLocked)) {
                    showingShortcutHud = false
                    showingGlobalSearch = true
                }
                return
            }

            CommandPaletteBuiltInAction.QUICK_CAPTURE,
            CommandPaletteBuiltInAction.SWITCH_SERVER,
            -> return

            null -> Unit
        }
        val targetProfileId = item.serverProfileId
        if (targetProfileId != null) {
            val targetProf = app.serverStore.profile(targetProfileId) ?: return
            val hasNestedRoute = item.route.isNotBlank() && item.route != "#/"
            val targetUrl = DeepLinkRouter.buildUrl(targetProf.urlString, item.route)
                ?: targetProf.urlString
            if (openInNewWindow && latestLayoutProfile.supportsMultiWindow) {
                MultiWindowLauncher.launchAdjacentWindow(
                    activity = activity,
                    request = WindowLaunchRequest(
                        profileId = targetProf.id,
                        urlString = targetUrl,
                        isBreakout = hasNestedRoute,
                    ),
                    originGuard = OriginGuard.fromUrlString(targetProf.urlString),
                    isLocked = app.appLockManager.isLocked,
                )
            } else if (targetProf.id == profile.id && hasNestedRoute) {
                val dispatched = webControllerRef?.dispatchNavigateEvent(route = item.route) == true
                if (!dispatched) {
                    DeepLinkRouter.buildUrl(profile.urlString, item.route)?.let {
                        webControllerRef?.loadSameOriginUrl(it)
                    }
                }
            } else {
                app.serverStore.select(targetProf.id)
                if (hasNestedRoute) {
                    val deepLinkUri = AppSearchDomain.buildDeepLinkUri(
                        serverId = targetProf.id,
                        item = AppSearchIndexItem(
                            id = AppSearchDomain.opaqueServerItemId(targetProf.id),
                            kind = AppSearchItemKind.NOTE,
                            title = item.title,
                            route = item.route,
                        ),
                    )
                    activity.startActivity(
                        Intent(activity, MainActivity::class.java).apply {
                            action = Intent.ACTION_VIEW
                            data = Uri.parse(deepLinkUri)
                            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        },
                    )
                }
            }
            return
        }
        if (openInNewWindow && latestLayoutProfile.supportsMultiWindow) {
            DeepLinkRouter.buildUrl(profile.urlString, item.route)?.let { routeSecondaryNewWindow(it) }
        } else {
            val dispatched = webControllerRef?.dispatchNavigateEvent(route = item.route) == true
            if (!dispatched) {
                DeepLinkRouter.buildUrl(profile.urlString, item.route)?.let {
                    webControllerRef?.loadSameOriginUrl(it)
                }
            }
        }
    }

    val controller = remember(activity, profile.id, targetUrl) {
        PocketWebViewController(
            context = activity,
            shellState = shellState,
            isLockedProvider = { app.appLockManager.isLocked },
            isSpotlightEnabledProvider = { app.appSearchIndexManager.isEnabled },
            isOfflineNotesEnabledProvider = { app.offlineNotesCoordinator.isEnabled },
            isNativeDropEligibleProvider = { canAcceptNativeDropNow() },
            webCacheManager = app.webCacheManager,
            hapticsManager = app.hapticsManager,
            isTerminalPinchEligibleProvider = {
                val guard = webControllerRef?.currentOriginGuard
                    ?: OriginGuard.fromUrlString(profile.urlString)
                TerminalPinchEligibilityPolicy.shouldEnablePinch(
                    isLocked = app.appLockManager.isLocked,
                    hasActiveServer = true,
                    hasLoadError = shellState.loadError != null,
                    hasNativeModal = latestHasNativeModal,
                    isTerminalFocused = shellState.isTerminalFocused,
                    navRouteKind = chromeStore.dock.nav.routeKind,
                    currentUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl ?: targetUrl,
                    originGuard = guard,
                )
            },
            initialUrlOverride = targetUrl,
            onDidFinishLoad = { profileId, epochMs ->
                app.serverStore.updateProbeMetadata(id = profileId, connectedAtEpochMs = epochMs)
                profile.origin?.let { app.sessionCookieMirror.syncFromCookieManager(it) }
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
                        app.spokenCueService.setAuthenticated(message.authenticated)
                        windowTitleMachine = windowTitleMachine.withAuthenticated(message.authenticated)
                        app.bubbleNotificationManager.onAuthenticatedChanged(
                            authenticated = message.authenticated,
                            profile = profile,
                        )
                        if (message.authenticated) {
                            app.appSearchIndexManager.handleLogin(profile, isLocked = app.appLockManager.isLocked)
                            app.commandPaletteStore.handleLogin(profile)
                            app.offlineNotesCoordinator.handleLogin(profile, isLocked = app.appLockManager.isLocked)
                        } else {
                            activeRouteHandoffPayload = null
                            showingOnDeviceSummary = false
                            app.desktopWindowRegistry.detachWindowsOnLogout(profile.id)
                            app.appLockManager.clearExpectedExternalActivityLease()
                            toastPresenter.dismiss()
                            webControllerRef?.clearPendingNetworkChange()
                            webControllerRef?.clearPendingCommandPaletteResync()
                            webControllerRef?.clearPendingOfflineNotesResync()
                            app.keepAwakeManager.handleLogout(
                                ownerId = windowInstanceId,
                                profileId = profile.id,
                            )
                            app.liveUpdateNotificationManager.clearAll()
                            app.appSearchIndexManager.handleLogout(profile)
                            app.commandPaletteStore.handleLogout(profile)
                            app.offlineNotesCoordinator.handleLogout(profile)
                            app.externalAutomationManager.handleLogout()
                            app.wipeAllNativeStoresOnLogout(loggedOutServerId = profile.id)
                            activeDiffViewerRequest = null
                            showingMacroEditor = false
                            isTrackpadEnabled = false
                            showingCommandPalette = false
                            showingGlobalSearch = false
                            showingOfflineReader = false
                            showingAttentionInbox = false
                        }
                    }

                    is BridgeMessage.SyncCommandPaletteIndex -> {
                        if (app.appLockManager.isLocked) {
                            app.commandPaletteStore.deferWebItems(message.request, profile)
                        } else {
                            app.commandPaletteStore.syncWebItems(
                                request = message.request,
                                profile = profile,
                                isLockedOverride = app.appLockManager.isLocked,
                            )
                        }
                    }

                    is BridgeMessage.SyncOfflineNote -> {
                        app.offlineNotesCoordinator.receiveOfflineNote(
                            request = message.request,
                            profile = profile,
                            isLocked = app.appLockManager.isLocked,
                        )
                    }

                    is BridgeMessage.SyncSpotlightItems -> {
                        if (app.appLockManager.isLocked) {
                            app.appSearchIndexManager.deferWebItems(message.request, profile)
                        } else {
                            app.appSearchIndexManager.syncWebItems(
                                request = message.request,
                                profile = profile,
                                isLocked = app.appLockManager.isLocked,
                            )
                        }
                    }

                    is BridgeMessage.OpenDocumentScanner -> {
                        val req = message.request
                        when {
                            app.appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativeScanResult(
                                    DocumentScanResultPayload.cancelled(
                                        req.requestId,
                                        DocumentScanCancelReason.LOCKED,
                                    ),
                                )
                            }

                            activeInkRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                showingShortcutHud ||
                                showingCommandPalette ||
                                showingGlobalSearch ||
                                showingOfflineReader ||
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
                        val isBusy = activeInkRequest != null ||
                            activeQuickLookRequest != null ||
                            activeLiveTextRequest != null ||
                            showingShortcutHud ||
                            showingCommandPalette ||
                            showingGlobalSearch ||
                            showingOfflineReader ||
                            showingAttentionInbox ||
                            chromeStore.isVoiceModePresented ||
                            documentScannerLauncher.isActive
                        when (
                            val decision = LiveTextScannerPolicy.evaluateLaunch(
                                isLocked = app.appLockManager.isLocked,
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
                        if (!app.appLockManager.isLocked || !message.active) {
                            app.pipStatusCoordinator.requestExplicitPiP(message.active)
                        }
                    }

                    is BridgeMessage.SyncPiPStatus -> {
                        app.pipStatusCoordinator.applyStatus(message.payload)
                    }

                    is BridgeMessage.OpenQuickLook -> {
                        val req = message.request
                        when {
                            app.appLockManager.isLocked -> {
                                webControllerRef?.dispatchNativeQuickLookResult(
                                    QuickLookResultPayload.cancelled(
                                        req.requestId,
                                        QuickLookCancelReason.LOCKED,
                                    ),
                                )
                            }

                            activeInkRequest != null ||
                                activeQuickLookRequest != null ||
                                activeLiveTextRequest != null ||
                                showingShortcutHud ||
                                showingCommandPalette ||
                                showingGlobalSearch ||
                                showingOfflineReader ||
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
                        app.pipStatusCoordinator.applyNavCounts(
                            runningAgents = message.payload.runningAgents,
                            pendingApprovals = message.payload.pendingApprovals,
                            isHub = message.payload.isHub,
                        )
                        app.serverStore.reconcileKindFromNavState(
                            id = profile.id,
                            payload = message.payload,
                            isAuthenticated = shellState.isAuthenticated,
                            sourceOrigin = webControllerRef?.currentOriginGuard?.allowedOrigin,
                        )
                    }

                    is BridgeMessage.ShowApprovalBanner -> {
                        chromeStore.applyShowApprovalBanner(message.payload)
                        app.watchDataLayerBridge.handleApprovalBannerShown(
                            banner = message.payload,
                            profile = profile,
                            isLocked = app.appLockManager.isLocked,
                        )
                    }

                    is BridgeMessage.DismissApprovalBanner -> {
                        chromeStore.applyDismissApprovalBanner(message.payload)
                        app.watchDataLayerBridge.handleApprovalBannerDismissed(
                            approvalId = message.payload.approvalId,
                            isLocked = app.appLockManager.isLocked,
                        )
                    }

                    is BridgeMessage.SyncVoiceState -> {
                        chromeStore.applyVoiceState(message.payload)
                        app.pipStatusCoordinator.applyVoiceState(
                            active = message.payload.active,
                            muted = message.payload.muted,
                            supportsMute = message.payload.mode?.supportsMute != false,
                        )
                    }

                    is BridgeMessage.OpenVoiceMode -> {
                        if (!app.appLockManager.isLocked) {
                            showingShortcutHud = false
                            showingCommandPalette = false
                            showingGlobalSearch = false
                            app.nativeGlobalSearchStore.clearAll()
                            showingOfflineReader = false
                            chromeStore.openVoiceMode(
                                mode = message.request.mode,
                                hostLabel = message.request.hostLabel
                                    ?: SpokenCuePolicy.validateHostLabel(profile.name),
                            )
                        }
                    }

                    is BridgeMessage.AnnounceStatusCue -> {
                        app.spokenCueService.announce(message.request)
                    }

                    is BridgeMessage.OpenAttentionInbox -> {
                        if (AppLockPolicy.allowsAttentionInboxPresentation(isLocked = app.appLockManager.isLocked)) {
                            showingShortcutHud = false
                            showingCommandPalette = false
                            showingGlobalSearch = false
                            app.nativeGlobalSearchStore.clearAll()
                            showingOfflineReader = false
                            attentionInboxSection = message.request.section
                            showingAttentionInbox = true
                        }
                    }

                    is BridgeMessage.OpenDiffViewer -> {
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = app.appLockManager.isLocked)) {
                            showingShortcutHud = false
                            showingCommandPalette = false
                            showingGlobalSearch = false
                            app.nativeGlobalSearchStore.clearAll()
                            showingOfflineReader = false
                            showingAttentionInbox = false
                            showingMacroEditor = false
                            activeDiffViewerRequest = message.request
                        }
                    }

                    is BridgeMessage.SetTerminalTrackpadMode -> {
                        if (!message.request.enabled) {
                            isTrackpadEnabled = false
                        } else if (AppLockPolicy.allowsTerminalTrackpad(isLocked = app.appLockManager.isLocked)) {
                            trackpadMode = message.request.mode
                            isTrackpadEnabled = true
                        }
                    }

                    is BridgeMessage.SetAudioActive -> {
                        app.audioFocusManager.setWebVoiceActive(windowInstanceId, message.active)
                        chromeStore.applyAudioLease(message.active)
                    }

                    is BridgeMessage.SyncLiveActivity -> {
                        app.liveUpdateNotificationManager.onBridgeSync(
                            request = message.request,
                            serverOrigin = profile.origin,
                        )
                        app.widgetCoordinator.onLiveActivitySignal()
                    }

                    is BridgeMessage.EndLiveActivity -> {
                        app.liveUpdateNotificationManager.onBridgeEnd(message.request)
                        app.widgetCoordinator.onLiveActivitySignal()
                    }

                    is BridgeMessage.OpenNativeInkSheet -> {
                        val req = message.request
                        when {
                            app.appLockManager.isLocked -> {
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
                                activePdfAnnotatorRequest != null ||
                                showingCommandPalette ||
                                showingGlobalSearch ||
                                showingOfflineReader -> {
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
                            app.appLockManager.isLocked -> {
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
                                activePdfAnnotatorRequest != null ||
                                activeQuickLookRequest != null ||
                                showingCommandPalette ||
                                showingGlobalSearch ||
                                showingOfflineReader -> {
                                webControllerRef?.dispatchNativePdfAnnotatorResult(
                                    PdfAnnotatorResultPayload.cancelled(req.requestId, PdfAnnotatorCancelReason.BUSY),
                                )
                            }

                            else -> {
                                activePdfAnnotatorRequest = req
                            }
                        }
                    }

                    is BridgeMessage.Notify -> {
                        val origin = profile.origin
                        if (origin != null) {
                            app.localNotificationManager.schedule(
                                payload = message.payload,
                                serverOrigin = origin,
                                requestPermissionOnce = {
                                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                    }
                                },
                            )
                        }
                    }

                    is BridgeMessage.OpenWindow -> {
                        val guard = webControllerRef?.currentOriginGuard
                            ?: OriginGuard.fromUrlString(profile.urlString)
                        val resolved = URLRoutingPolicy.resolveBridgeWindowUrl(
                            hashOrUrl = message.hashOrUrl,
                            profile = profile,
                            originGuard = guard,
                        )
                        if (resolved != null) {
                            routeSecondaryNewWindow(resolved)
                        }
                    }

                    is BridgeMessage.Haptic -> {
                        app.hapticsManager.trigger(
                            style = message.style,
                            isLocked = app.appLockManager.isLocked,
                            view = webControllerRef?.webView,
                        )
                    }

                    is BridgeMessage.ShowToast -> {
                        toastPresenter.show(message.payload, isLocked = app.appLockManager.isLocked)
                    }

                    is BridgeMessage.SetWindowTitle -> {
                        windowTitleMachine = windowTitleMachine.apply(message.payload)
                    }

                    is BridgeMessage.SetKeepAwake -> {
                        app.keepAwakeManager.setWebLease(
                            active = message.active,
                            ownerId = windowInstanceId,
                            profileId = profile.id,
                        )
                    }

                    else -> Unit
                }
            },
            onDeepLink = { _ -> },
            onNewWindowUrl = { url -> routeSecondaryNewWindow(url) },
            onDownloadRequest = { url, userAgent, disposition, mime ->
                val guard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString)
                handleWebDownloadRequest(
                    url = url,
                    userAgent = userAgent,
                    contentDisposition = disposition,
                    mimeType = mime,
                    originGuard = guard,
                    pageUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl,
                    downloadManager = downloadManager,
                    webController = webControllerRef,
                )
            },
            onVisitedUrl = { profileId, url ->
                app.lastRouteStore.recordUrl(url, profileId)
            },
        )
    }

    DisposableEffect(controller) {
        webControllerRef = controller
        onControllerReady(controller)
        app.audioFocusManager.registerRemoteCommandHandler(windowInstanceId) { command ->
            val action = chromeStore.voice.actionForRemoteCommand(
                command = command,
                isLocked = app.appLockManager.isLocked,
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
                    activeInkRequest != null ||
                        activeQuickLookRequest != null ||
                        activeLiveTextRequest != null ||
                        showingShortcutHud ||
                        showingCommandPalette ||
                        showingGlobalSearch ||
                        showingOfflineReader ||
                        showingAttentionInbox ||
                        chromeStore.isVoiceModePresented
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
            app.keepAwakeManager.releaseWebOwner(windowInstanceId)
            app.audioFocusManager.unregisterRemoteCommandHandler(windowInstanceId)
            app.audioFocusManager.releaseInstance(windowInstanceId)
            chromeStore.resetStateOnLogoutOrServerSwitch()
            downloadManager.cancelAllAndClear()
            controller.destroy()
        }
    }

    LaunchedEffect(app.connectivityObserver, controller) {
        app.connectivityObserver.networkChangeEvents.collect { payload ->
            controller.handleNetworkChange(payload)
        }
    }

    LaunchedEffect(layoutProfile) {
        chromeStore.setLayoutProfile(layoutProfile)
    }

    LaunchedEffect(shellState.loadError) {
        chromeStore.setHasLoadError(shellState.loadError != null)
        if (shellState.loadError != null) {
            app.keepAwakeManager.releaseWebOwner(windowInstanceId)
        }
    }

    LaunchedEffect(app.nativePushCoordinator) {
        app.nativePushCoordinator.approvalResolvedEvents.collect { resolved ->
            resolved.approvalId?.let { chromeStore.dismissApprovalById(it) }
        }
    }

    LaunchedEffect(app.appSearchIndexManager, controller) {
        app.appSearchIndexManager.resyncEvents.collect { reason ->
            controller.requestSpotlightResync(reason)
        }
    }

    LaunchedEffect(appSearchState.isEnabled, controller) {
        if (!appSearchState.isEnabled) {
            controller.clearPendingSpotlightResync()
        }
    }

    LaunchedEffect(app.commandPaletteStore, controller) {
        app.commandPaletteStore.resyncEvents.collect { reason ->
            controller.requestCommandPaletteResync(reason)
        }
    }

    LaunchedEffect(app.offlineNotesCoordinator, controller) {
        app.offlineNotesCoordinator.resyncEvents.collect { reason ->
            controller.requestOfflineNotesResync(reason)
        }
    }

    LaunchedEffect(offlineNotesState.isEnabled, controller) {
        if (!offlineNotesState.isEnabled) {
            controller.clearPendingOfflineNotesResync()
        }
    }

    LaunchedEffect(appLockState.isLocked) {
        controller.setLockedMode(appLockState.isLocked)
        chromeStore.setLocked(appLockState.isLocked)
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
            val openPdf = activePdfAnnotatorRequest
            activePdfAnnotatorRequest = null
            if (openPdf != null) {
                controller.dispatchNativePdfAnnotatorResult(
                    PdfAnnotatorResultPayload.cancelled(openPdf.requestId, PdfAnnotatorCancelReason.LOCKED),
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
            if (openLt != null) {
                controller.dispatchNativeLiveTextResult(
                    LiveTextScanResultPayload.cancelled(openLt.requestId, LiveTextScanCancelReason.LOCKED),
                )
            }
            showingShortcutHud = false
            showingCommandPalette = false
            showingGlobalSearch = false
            showingOfflineReader = false
            showingAttentionInbox = false
            attentionInboxSection = null
            activeDiffViewerRequest = null
            showingMacroEditor = false
            isTrackpadEnabled = false
            app.diffViewerStoreRegistry.setLocked(true)
            app.nativeFileBrowserStore.setLocked(true)
            app.nativeCiLogStore.setLocked(true)
            app.nativeOpsConsoleStore.setLocked(true)
            app.nativeDeviceApprovalStore.setLocked(true)
            app.nativeFleetAdminStore.setLocked(true)
            app.nativeNoteEditorStore.setLocked(true)
            app.nativeAnnotationsStore.setLocked(true)
            app.nativeImportTriageStore.setLocked(true)
            app.nativeDocWorkspacesStore.setLocked(true)
            app.nativeTerminalStore.setLocked(true)
            app.nativeBrowserStore.setLocked(true)
            app.nativeGlobalSearchStore.setLocked(true)
            app.workspaceInspectorRegistry.setLocked(true)
            app.nativeWorktreeManagerStore.setLocked(true)
            dropOverlayState.clear()
            documentScannerLauncher.cancelActive(DocumentScanCancelReason.LOCKED)
            pendingSafSource = null
            shellState.isTerminalFocused = false
            app.audioFocusManager.releaseAll(
                preserveMeetingRecorder = app.meetingRecorderCoordinator.hasActiveRecording,
            )
            chromeStore.applyAudioLease(false)
            downloadManager.cancelAllAndClear()
        }
    }

    val breakoutOriginGuard = remember(profile.urlString) {
        OriginGuard.fromUrlString(profile.urlString)
    }
    val backDecision = remember(
        appLockState.isLocked,
        shellState.loadError,
        activeInkRequest,
        activeQuickLookRequest,
        showingShortcutHud,
        showingCommandPalette,
        showingGlobalSearch,
        showingOfflineReader,
        showingAttentionInbox,
        chromeStore.isVoiceModePresented,
        shellState.swipeBackEnabled,
        shellState.currentUrl,
        breakoutOriginGuard,
    ) {
        PredictiveBackPolicy.evaluate(
            isLocked = appLockState.isLocked,
            hasActiveServer = true,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = activeInkRequest != null ||
                activeQuickLookRequest != null ||
                showingShortcutHud ||
                showingCommandPalette ||
                showingGlobalSearch ||
                showingOfflineReader ||
                showingAttentionInbox ||
                chromeStore.isVoiceModePresented,
            swipeBackEnabledFromWeb = shellState.swipeBackEnabled,
            currentUrl = shellState.currentUrl ?: targetUrl,
            originGuard = breakoutOriginGuard,
        )
    }
    val excludeEdgeGestures = remember(
        appLockState.isLocked,
        shellState.loadError,
        activeInkRequest,
        activeQuickLookRequest,
        showingShortcutHud,
        showingCommandPalette,
        showingGlobalSearch,
        showingOfflineReader,
        showingAttentionInbox,
        chromeStore.isVoiceModePresented,
        shellState.swipeBackEnabled,
        shellState.currentUrl,
        breakoutOriginGuard,
    ) {
        PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
            isLocked = appLockState.isLocked,
            hasActiveServer = true,
            hasLoadError = shellState.loadError != null,
            hasNativeModal = activeInkRequest != null ||
                activeQuickLookRequest != null ||
                showingShortcutHud ||
                showingCommandPalette ||
                showingGlobalSearch ||
                showingOfflineReader ||
                showingAttentionInbox ||
                chromeStore.isVoiceModePresented,
            swipeBackEnabledFromWeb = shellState.swipeBackEnabled,
            currentUrl = shellState.currentUrl ?: targetUrl,
            originGuard = breakoutOriginGuard,
        )
    }

    WebViewPredictiveBackEffect(
        decision = backDecision,
        excludeEdgeGestures = excludeEdgeGestures,
        controller = controller,
        hapticsManager = app.hapticsManager,
        isLockedProvider = { app.appLockManager.isLocked },
        onProgressChange = { predictiveBackProgress = it },
    )

    val reducedMotion = rememberReducedMotionEnabled()
    val effectiveSurface = remember(
        appLockState.isLocked,
        shellState.loadError,
        shellState.themeSurface,
        chromeStore.isVoiceModePresented,
    ) {
        if (chromeStore.isVoiceModePresented && !appLockState.isLocked) {
            ThemeSurfacePayload(
                surface = NativeThemeSurfaceKind.DARK,
                backgroundHex = "#0a0f1c",
                rgb = ThemeSurfaceRgb(10, 15, 28),
            )
        } else {
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = true,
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

    val effectiveWindowTitle = windowTitleMachine.effective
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
        label = "breakoutSurfaceBackground",
    )

    ExternalDisplayScaleWrapper(metrics = externalDisplayMetrics) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(backgroundColor)
            .onPreviewKeyEvent { keyEvent ->
                if (activeInkRequest != null ||
                    activeQuickLookRequest != null ||
                    activeLiveTextRequest != null ||
                    showingShortcutHud ||
                    showingCommandPalette ||
                    showingGlobalSearch ||
                    showingOfflineReader ||
                    chromeStore.isVoiceModePresented
                ) {
                    false
                } else {
                    hardwareKeyRouter.handleComposeKeyEvent(
                        composeEvent = keyEvent,
                        supportsMultiWindow = latestLayoutProfile.supportsMultiWindow,
                        isTerminalFocused = shellState.isTerminalFocused,
                        isLocked = app.appLockManager.isLocked,
                        isAppLockEnabled = app.appLockManager.isEnabled,
                        onAction = { action -> handleHardwareAction(action) },
                    )
                }
            }
            .testTag("breakout.root"),
    ) {
        val isDarkChrome = effectiveSurface.prefersLightStatusBarContent
        val barFg = if (isDarkChrome) PocketColors.ConsoleText else PocketColors.Text
        val barSubFg = if (isDarkChrome) PocketColors.ConsoleText.copy(alpha = 0.72f) else PocketColors.TextDim
        val barBorder = if (isDarkChrome) Color.White.copy(alpha = 0.12f) else PocketColors.Border

        Column(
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
            if (desktopChromeMode != DesktopChromeMode.COMPACT) {
                val windowSubtitle = when {
                    appLockState.isLocked || windowTitleMachine.isLoggedOut -> null
                    effectiveWindowTitle != WindowTitlePayload.DEFAULT -> effectiveWindowTitle.formatTaskLabel()
                    windowRole != DesktopWindowRole.CUSTOM -> windowRole.displayLabel
                    isBreakout -> "Breakout"
                    else -> "Window"
                }
                val headerDiffTarget = remember(shellState.currentUrl, targetUrl, profile.origin) {
                    val currentHash = (shellState.currentUrl ?: targetUrl).let {
                        DeepLinkRouter.extractHashRoute(it, allowedOrigin = profile.origin)
                    }
                    SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
                }
                DesktopWindowHeaderBar(
                    chromeMode = desktopChromeMode,
                    serverName = liveProfile.name,
                    serverKindLabel = liveProfile.kind.displayName,
                    windowSubtitle = windowSubtitle,
                    colorBadge = breakoutColorBadge,
                    hasLoadError = shellState.loadError != null,
                    isAppLockEnabled = appLockState.isEnabled,
                    isLocked = appLockState.isLocked,
                    isDarkSurface = isDarkChrome,
                    supportsMultiWindow = layoutProfile.supportsMultiWindow,
                    isBubblesEnabled = bubbleState.isEnabled,
                    isSidebarCollapsed = true,
                    isSecondaryWindow = true,
                    hasDiffTarget = headerDiffTarget != null,
                    onQuickCapture = {
                        val captureIntent = Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse("pocketagent://native-capture"),
                            activity,
                            MainActivity::class.java,
                        ).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        activity.startActivity(captureIntent)
                    },
                    onOpenCommandPalette = {
                        if (!app.appLockManager.isLocked) {
                            showingShortcutHud = false
                            showingCommandPalette = true
                        }
                    },
                    onOpenDiff = {
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = app.appLockManager.isLocked)) {
                            val currentHash = (webControllerRef?.currentLiveUrl ?: shellState.currentUrl ?: targetUrl).let {
                                DeepLinkRouter.extractHashRoute(it, allowedOrigin = profile.origin)
                            }
                            val sessionDiffReq = SessionRouteExtractor.extractDiffRequestFromHash(currentHash)
                            if (sessionDiffReq != null) {
                                activeDiffViewerRequest = sessionDiffReq
                            } else {
                                toastPresenter.show(
                                    NativeToastPayload(
                                        NativeToastKind.INFO,
                                        "Open a session or chat to view diff",
                                    ),
                                    isLocked = app.appLockManager.isLocked,
                                )
                            }
                        }
                    },
                    onReload = {
                        if (!app.appLockManager.isLocked) {
                            reloadToken += 1
                        }
                    },
                    onOpenNewWindow = { target ->
                        MultiWindowLauncher.launchIndependentWindow(
                            activity = activity,
                            target = target,
                            profile = profile,
                            currentUrl = shellState.currentUrl ?: targetUrl,
                            originGuard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString),
                            isLocked = app.appLockManager.isLocked,
                        )
                    },
                    onPinFloatingBubble = {
                        val currentHash = (shellState.currentUrl ?: targetUrl).let {
                            DeepLinkRouter.extractHashRoute(it, allowedOrigin = profile.origin)
                        }
                        app.bubbleNotificationManager.pinPocketAgentChatBubble(
                            profile = profile,
                            hashRoute = currentHash,
                            label = profile.name,
                            autoExpand = true,
                        )
                    },
                    onOpenKeyboardShortcuts = {
                        if (!app.appLockManager.isLocked) {
                            showingShortcutHud = true
                        }
                    },
                    onCloseWindow = onCloseWindow,
                    onHaptic = { style ->
                        app.hapticsManager.trigger(
                            style = style,
                            isLocked = app.appLockManager.isLocked,
                            view = webControllerRef?.webView,
                        )
                    },
                )
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(38.dp)
                        .padding(horizontal = 8.dp)
                        .testTag("breakout.topBar"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    val headerTitle = when {
                        appLockState.isLocked || windowTitleMachine.isLoggedOut -> WindowTitlePayload.DEFAULT.title
                        effectiveWindowTitle != WindowTitlePayload.DEFAULT -> effectiveWindowTitle.formatTaskLabel()
                        isBreakout -> "${profile.name} · Breakout"
                        else -> "${profile.name} · Window"
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier
                            .weight(1f)
                            .padding(start = 6.dp),
                    ) {
                        Text(
                            text = headerTitle,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = barFg,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .testTag("breakout.windowTitle"),
                        )
                        if (breakoutColorBadge != null && !appLockState.isLocked) {
                            HostColorBadgePill(
                                badge = breakoutColorBadge,
                                isDarkSurface = isDarkChrome,
                                compact = true,
                            )
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = { reloadToken += 1 },
                            enabled = !appLockState.isLocked,
                            modifier = Modifier
                                .pocketHoverAndFocusRing(
                                    shape = androidx.compose.foundation.shape.CircleShape,
                                    isDarkSurface = isDarkChrome,
                                    enabled = !appLockState.isLocked,
                                )
                                .testTag("breakout.reloadButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = "Reload",
                                tint = barSubFg,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        IconButton(
                            onClick = onCloseWindow,
                            modifier = Modifier
                                .pocketHoverAndFocusRing(
                                    shape = androidx.compose.foundation.shape.CircleShape,
                                    isDarkSurface = isDarkChrome,
                                )
                                .testTag("breakout.closeButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Close Window",
                                tint = barSubFg,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
                HorizontalDivider(color = barBorder)
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .pocketAgentDropTarget(
                        activity = activity,
                        coroutineScope = coroutineScope,
                        overlayState = dropOverlayState,
                        isEligibleProvider = { canAcceptNativeDropNow() },
                        onDropValidated = { batch ->
                            if (!batch.isEmpty) {
                                val dispatched = controller.dispatchNativeDrop(batch.eventPayload)
                                if (dispatched) {
                                    app.hapticsManager.trigger(
                                        style = NativeHapticStyle.SUCCESS,
                                        isLocked = app.appLockManager.isLocked,
                                        view = webControllerRef?.webView,
                                    )
                                }
                                batch.warningMessage?.let { warn ->
                                    toastPresenter.show(
                                        NativeToastPayload(NativeToastKind.INFO, warn),
                                        isLocked = app.appLockManager.isLocked,
                                    )
                                }
                            } else {
                                batch.warningMessage?.let { warn ->
                                    app.hapticsManager.trigger(
                                        style = NativeHapticStyle.WARNING,
                                        isLocked = app.appLockManager.isLocked,
                                        view = webControllerRef?.webView,
                                    )
                                    toastPresenter.show(
                                        NativeToastPayload(NativeToastKind.INFO, warn),
                                        isLocked = app.appLockManager.isLocked,
                                    )
                                }
                            }
                        },
                    ),
            ) {
                PocketWebViewHost(
                    controller = controller,
                    profile = profile,
                    layoutProfile = layoutProfile,
                    reloadToken = reloadToken,
                    supportsNativeInk = supportsNativeInk,
                    modifier = Modifier.fillMaxSize(),
                )

                val breakoutTerminalEligible = TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                    isLocked = appLockState.isLocked,
                    hasActiveServer = true,
                    hasLoadError = shellState.loadError != null,
                    hasNativeModal = activeInkRequest != null ||
                        activeQuickLookRequest != null ||
                        activeLiveTextRequest != null ||
                        activeDiffViewerRequest != null ||
                        showingMacroEditor ||
                        showingShortcutHud ||
                        showingCommandPalette ||
                        showingOfflineReader ||
                        showingAttentionInbox ||
                        chromeStore.isVoiceModePresented,
                    isTerminalFocused = shellState.isTerminalFocused,
                    navRouteKind = chromeStore.dock.nav.routeKind,
                    currentUrl = shellState.currentUrl ?: targetUrl,
                    originGuard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString),
                )
                LaunchedEffect(breakoutTerminalEligible) {
                    if (!breakoutTerminalEligible && isTrackpadEnabled) {
                        isTrackpadEnabled = false
                    }
                }
                if (breakoutTerminalEligible && isTrackpadEnabled) {
                    TerminalTouchTrackpadOverlay(
                        mode = trackpadMode,
                        isLocked = appLockState.isLocked,
                        onEmitStep = { step -> controller.dispatchNativeKey(step.nativeKeyPayload) },
                        onToggleMode = {
                            trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                TerminalTrackpadScrollMode.TMUX_SCROLL
                            } else {
                                TerminalTrackpadScrollMode.ARROWS
                            }
                        },
                        onDisable = { isTrackpadEnabled = false },
                        onHaptic = { style ->
                            app.hapticsManager.trigger(
                                style = style,
                                isLocked = app.appLockManager.isLocked,
                                view = webControllerRef?.webView,
                            )
                        },
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                DropZoneOverlay(
                    visible = dropOverlayState.isHovering && canAcceptNativeDropNow(),
                    itemCount = dropOverlayState.hoveringItemCount,
                    reducedMotion = reducedMotion,
                    modifier = Modifier.fillMaxSize(),
                )

                if (!appLockState.isLocked && shellState.loadError == null) {
                    LaunchSkeletonOverlay(
                        visible = ShellSurfacePolicy.shouldShowLaunchSkeleton(
                            hasActiveProfile = true,
                            isLocked = appLockState.isLocked,
                            hasLoadError = shellState.loadError != null,
                            hasFinishedInitialPaint = shellState.hasFinishedInitialPaint,
                        ),
                        isSplitLayout = false,
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                if (shellState.isLoading && shellState.hasFinishedInitialPaint && !appLockState.isLocked) {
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
                if (loadError != null && !appLockState.isLocked) {
                    ConnectionBanner(
                        failure = loadError,
                        serverName = profile.name,
                        serverUrl = shellState.currentUrl ?: targetUrl,
                        onRetry = {
                            if (!app.appLockManager.isLocked) {
                                reloadToken += 1
                            }
                        },
                        onSwitchServer = onCloseWindow,
                        onOpenOfflineReader = if (offlineNotesState.isEnabled && offlineNotesState.stats.noteCount > 0) {
                            {
                                if (!app.appLockManager.isLocked) {
                                    showingOfflineReader = true
                                }
                            }
                        } else {
                            null
                        },
                        offlineNotesCount = offlineNotesState.stats.noteCount,
                    )
                }

                val triggerChromeHaptic: (NativeHapticStyle) -> Unit = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                }

                if (!appLockState.isLocked && loadError == null && activeInkRequest == null) {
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
                                        profile = liveProfile,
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
                                audioOutputRouteLabel = app.audioFocusManager.currentOutputRouteLabel,
                                onToggleMute = {
                                    chromeStore.voice.actionForHudToggleMute(isLocked = app.appLockManager.isLocked)
                                        ?.let { controller.dispatchNativeChromeAction(it) }
                                },
                                onStop = {
                                    chromeStore.voice.actionForHudStop(isLocked = app.appLockManager.isLocked)
                                        ?.let { controller.dispatchNativeChromeAction(it) }
                                },
                                onToggleExpanded = {
                                    if (!app.appLockManager.isLocked) {
                                        chromeStore.openVoiceMode(
                                            mode = chromeStore.voice.voice.mode,
                                            hostLabel = SpokenCuePolicy.validateHostLabel(profile.name),
                                        )
                                    }
                                },
                                onHaptic = triggerChromeHaptic,
                            )
                        }
                    }
                }

                // Tablet / Foldable Breakout LiveStatusPill
                if (chromeStore.livePill.isVisible && activeInkRequest == null) {
                    LiveStatusPill(
                        state = chromeStore.livePill,
                        isDarkSurface = isDarkChrome,
                        onOpenAgents = {
                            val action = chromeStore.livePill.actionForTapOpenAgents()
                            if (action != null) {
                                val targetHash = action.url ?: chromeStore.livePill.agentsTargetHashRoute
                                var launchedAdjacent = false
                                if (latestLayoutProfile.supportsMultiWindow) {
                                    val fullUrl = DeepLinkRouter.buildUrl(profile.urlString, targetHash)
                                    val guard = webControllerRef?.currentOriginGuard
                                        ?: OriginGuard.fromUrlString(profile.urlString)
                                    if (fullUrl != null) {
                                        launchedAdjacent = MultiWindowLauncher.launchAdjacentWindow(
                                            activity = activity,
                                            request = WindowLaunchRequest(
                                                profileId = profile.id,
                                                urlString = fullUrl,
                                                isBreakout = false,
                                            ),
                                            originGuard = guard,
                                            isLocked = app.appLockManager.isLocked,
                                        )
                                    }
                                }
                                if (!launchedAdjacent) {
                                    controller.dispatchNativeChromeAction(action)
                                }
                            }
                        },
                        onToggleCollapsed = {
                            chromeStore.setLivePillCollapsed(!chromeStore.livePill.isCollapsed)
                        },
                        onHaptic = triggerChromeHaptic,
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                val activeBanner = downloadBanner
                if (activeBanner != null && !appLockState.isLocked) {
                    DownloadBanner(
                        state = activeBanner,
                        onSaveAsSaf = { completed ->
                            pendingSafSource = completed
                            if (!safCreateDocLauncher.launch(completed.filename to completed.mimeType)) {
                                pendingSafSource = null
                            }
                        },
                        onDismiss = { downloadManager.dismissBanner() },
                        modifier = Modifier.align(Alignment.BottomCenter),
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

            val breakoutTerminalBarEligible = TerminalTrackpadEligibilityPolicy.shouldEnableTerminalControls(
                isLocked = appLockState.isLocked,
                hasActiveServer = true,
                hasLoadError = shellState.loadError != null,
                hasNativeModal = activeInkRequest != null ||
                    activeQuickLookRequest != null ||
                    activeLiveTextRequest != null ||
                    activeDiffViewerRequest != null ||
                    showingMacroEditor ||
                    showingShortcutHud ||
                    showingCommandPalette ||
                    showingGlobalSearch ||
                    showingOfflineReader ||
                    showingAttentionInbox ||
                    chromeStore.isVoiceModePresented,
                isTerminalFocused = shellState.isTerminalFocused,
                navRouteKind = chromeStore.dock.nav.routeKind,
                currentUrl = shellState.currentUrl ?: targetUrl,
                originGuard = webControllerRef?.currentOriginGuard ?: OriginGuard.fromUrlString(profile.urlString),
            )
            if (breakoutTerminalBarEligible) {
                TerminalMacroBar(
                    macroStore = app.terminalMacroStore,
                    isTrackpadEnabled = isTrackpadEnabled,
                    trackpadMode = trackpadMode,
                    isLocked = appLockState.isLocked,
                    colorBadge = breakoutColorBadge,
                    onShareRouteQr = {
                        if (AppLockPolicy.allowsRouteHandoffQR(isLocked = app.appLockManager.isLocked)) {
                            val liveUrl = webControllerRef?.currentLiveUrl ?: shellState.currentUrl ?: targetUrl
                            when (val res = RouteHandoffQRBuilder.buildFromCurrentUrl(currentUrl = liveUrl, profile = liveProfile)) {
                                is RouteHandoffQRResult.Success -> activeRouteHandoffPayload = res.payload
                                is RouteHandoffQRResult.Failure -> toastPresenter.show(
                                    NativeToastPayload(NativeToastKind.INFO, res.error.userMessage),
                                    isLocked = app.appLockManager.isLocked,
                                )
                            }
                        }
                    },
                    showSummarizeAction = onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                    onSummarizeTerminalLog = {
                        if (onDeviceSummaryState.shouldShowAction(app.appLockManager.isLocked)) {
                            controller.extractVisibleTerminalTextForSummary { text ->
                                showingOnDeviceSummary = true
                                app.onDeviceSummaryManager.summarize(
                                    rawText = text,
                                    kind = OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
                                    sourceTitle = "Terminal Output",
                                    isLocked = app.appLockManager.isLocked,
                                )
                            }
                        }
                    },
                    onToggleTrackpad = { isTrackpadEnabled = !isTrackpadEnabled },
                    onToggleTrackpadMode = {
                        trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                            TerminalTrackpadScrollMode.TMUX_SCROLL
                        } else {
                            TerminalTrackpadScrollMode.ARROWS
                        }
                    },
                    onTriggerMacro = { macro -> controller.dispatchNativeKey(macro.nativeKeyPayload) },
                    onOpenEditor = {
                        if (!app.appLockManager.isLocked) {
                            showingMacroEditor = true
                        }
                    },
                    onHaptic = { style ->
                        app.hapticsManager.trigger(
                            style = style,
                            isLocked = app.appLockManager.isLocked,
                            view = webControllerRef?.webView,
                        )
                    },
                )
            }
        }

        val inkRequest = activeInkRequest
        if (inkRequest != null && !appLockState.isLocked) {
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

        val pdfRequest = activePdfAnnotatorRequest
        if (pdfRequest != null && !appLockState.isLocked) {
            NativePdfAnnotatorScreen(
                request = pdfRequest,
                profile = liveProfile,
                service = app.pdfAnnotationService,
                storeRegistry = app.pdfAnnotationStoreRegistry,
                isLocked = appLockState.isLocked,
                onClose = { payload ->
                    if (activePdfAnnotatorRequest?.requestId == pdfRequest.requestId) {
                        activePdfAnnotatorRequest = null
                        controller.dispatchNativePdfAnnotatorResult(payload)
                    }
                },
                onUnauthorized = {
                    app.fastPathRouter.handleUnauthorizedHandoff()
                    controller.reload()
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
            )
        }

        val qlRequest = activeQuickLookRequest
        if (qlRequest != null && breakoutOriginGuard != null && !appLockState.isLocked) {
            NativeArtifactViewerScreen(
                request = qlRequest,
                originGuard = breakoutOriginGuard,
                staging = app.quickLookTempStaging,
                cookieHeaderProvider = { origin ->
                    app.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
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
                        controller.dispatchNativeLiveTextResult(payload)
                    }
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
            )
        }

        if (showingCommandPalette && !appLockState.isLocked) {
            CommandPaletteDialog(
                paletteStore = app.commandPaletteStore,
                activeProfile = profile,
                allProfiles = storeSnapshot.profiles,
                isMultiWindowSupported = layoutProfile.supportsMultiWindow,
                hasOfflineNotes = offlineNotesState.isEnabled && offlineNotesState.stats.noteCount > 0,
                isLocked = appLockState.isLocked,
                isDarkSurface = effectiveSurface.prefersLightStatusBarContent,
                windowWidthDp = layoutProfile.windowWidthDp,
                windowHeightDp = layoutProfile.windowHeightDp,
                audioFocusManager = app.audioFocusManager,
                appSearchIndexManager = app.appSearchIndexManager,
                onSelectItem = { item, openInNewWindow ->
                    handleCommandPaletteSelection(item, openInNewWindow)
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingCommandPalette = false },
            )
        }

        if (showingOfflineReader && !appLockState.isLocked) {
            OfflineReaderScreen(
                offlineNotesCoordinator = app.offlineNotesCoordinator,
                captureQueueCoordinator = app.captureQueueCoordinator,
                profile = profile,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingOfflineReader = false },
            )
        }

        if (chromeStore.isVoiceModePresented && !appLockState.isLocked) {
            VoiceModeScreen(
                state = chromeStore.voiceMode,
                windowWidthDp = layoutProfile.windowWidthDp,
                reducedMotion = reducedMotion,
                onPrimaryTap = {
                    chromeStore.voiceMode.actionForPrimaryTap(isLocked = app.appLockManager.isLocked)
                        ?.let { controller.dispatchNativeChromeAction(it) }
                },
                onToggleMute = {
                    chromeStore.voiceMode.actionForToggleMute(isLocked = app.appLockManager.isLocked)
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
                    val hash = if (profile.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
                    webControllerRef?.dispatchNavigateEvent(route = hash)
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
            )
        }

        if (showingAttentionInbox && !appLockState.isLocked) {
            AttentionInboxScreen(
                inboxStore = app.attentionInboxStore,
                profile = profile,
                activeHostId = app.lastRouteStore.snapshot(profile.id).lastHostId,
                initialSection = attentionInboxSection,
                isLocked = appLockState.isLocked,
                windowWidthDp = layoutProfile.windowWidthDp,
                onOpenRoute = { rawRoute ->
                    val resolved = DeepLinkRouter.resolve(
                        rawRoute = rawRoute,
                        context = app.lastRouteStore.contextFor(profile),
                    )
                    if (resolved != null) {
                        val dispatched = webControllerRef?.dispatchNavigateEvent(route = resolved.hashRoute) == true
                        if (!dispatched) {
                            DeepLinkRouter.buildUrl(profile.urlString, resolved.hashRoute)?.let {
                                webControllerRef?.loadSameOriginUrl(it)
                            }
                        }
                    }
                },
                onOpenDiff = { diffReq ->
                    if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = app.appLockManager.isLocked)) {
                        showingAttentionInbox = false
                        attentionInboxSection = null
                        activeDiffViewerRequest = diffReq
                    }
                },
                onInboxWebEvent = { payload ->
                    controller.dispatchAttentionInboxAction(payload)
                    if (payload.kind == AttentionInboxWebEventKind.APPROVAL_RESOLVED) {
                        payload.approvalId?.let { id ->
                            chromeStore.applyDismissApprovalBanner(DismissApprovalBannerPayload(approvalId = id))
                        }
                        app.widgetCoordinator.onLiveActivitySignal()
                    }
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    showingAttentionInbox = false
                    attentionInboxSection = null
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

        val breakoutDiffReq = activeDiffViewerRequest
        if (breakoutDiffReq != null && !appLockState.isLocked) {
            val breakoutViewerStoreOwnerId = remember(windowInstanceId, breakoutDiffReq.id) {
                "breakout-$windowInstanceId-${UUID.randomUUID()}"
            }
            val breakoutViewerStore = remember(app.diffViewerStoreRegistry, breakoutViewerStoreOwnerId) {
                app.diffViewerStoreRegistry.acquireStore(breakoutViewerStoreOwnerId)
            }
            DisposableEffect(app.diffViewerStoreRegistry, breakoutViewerStoreOwnerId) {
                onDispose {
                    app.diffViewerStoreRegistry.releaseStore(breakoutViewerStoreOwnerId)
                }
            }
            NativeDiffViewerScreen(
                diffStore = breakoutViewerStore,
                profile = profile,
                request = breakoutDiffReq,
                isLocked = appLockState.isLocked,
                supportsSplitDiff = layoutProfile.supportsMultiWindow || layoutProfile.windowWidthDp >= 720,
                quickLookTempStaging = app.quickLookTempStaging,
                cookieHeaderProvider = { origin ->
                    app.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
                },
                colorBadge = HostColorTagResolver.resolveBadge(
                    profile = liveProfile,
                    hostId = breakoutDiffReq.hostId,
                ),
                onShareRouteQr = {
                    if (AppLockPolicy.allowsRouteHandoffQR(isLocked = app.appLockManager.isLocked)) {
                        when (val res = RouteHandoffQRBuilder.buildForDiff(liveProfile, breakoutDiffReq)) {
                            is RouteHandoffQRResult.Success -> activeRouteHandoffPayload = res.payload
                            is RouteHandoffQRResult.Failure -> toastPresenter.show(
                                NativeToastPayload(NativeToastKind.INFO, res.error.userMessage),
                                isLocked = app.appLockManager.isLocked,
                            )
                        }
                    }
                },
                showSummarizeAction = onDeviceSummaryState.shouldShowAction(appLockState.isLocked),
                onSummarizeDiff = { doc ->
                    if (onDeviceSummaryState.shouldShowAction(app.appLockManager.isLocked)) {
                        showingOnDeviceSummary = true
                        app.onDeviceSummaryManager.summarize(
                            rawText = OnDeviceSummaryPolicy.formatGitDiffForSummary(doc),
                            kind = OnDeviceSummaryKind.GIT_DIFF,
                            sourceTitle = "Git Diff (${doc.files.size} file${if (doc.files.size == 1) "" else "s"})",
                            isLocked = app.appLockManager.isLocked,
                        )
                    }
                },
                onAskAgent = { payload ->
                    val dispatched = controller.dispatchDiffAskAgent(payload)
                    if (dispatched) {
                        DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView
                    } else {
                        DiffViewerAskAgentDeliveryOutcome.Unavailable(
                            "Session composer is not open right now — copy the line or open the session first.",
                        )
                    }
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    activeDiffViewerRequest = null
                    app.diffViewerStoreRegistry.releaseStore(breakoutViewerStoreOwnerId)
                },
            )
        }

        if (showingMacroEditor && !appLockState.isLocked) {
            TerminalMacroEditorSheet(
                macroStore = app.terminalMacroStore,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { showingMacroEditor = false },
            )
        }

        val breakoutHandoff = activeRouteHandoffPayload
        if (breakoutHandoff != null && !appLockState.isLocked) {
            RouteHandoffQRDialog(
                payload = breakoutHandoff,
                serverName = liveProfile.name,
                colorBadge = HostColorTagResolver.resolveBadge(
                    profile = liveProfile,
                    hostId = DeepLinkRouter.extractHostId(breakoutHandoff.hashRoute),
                ),
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = { activeRouteHandoffPayload = null },
            )
        }

        if (showingOnDeviceSummary && !appLockState.isLocked) {
            OnDeviceSummarySheet(
                manager = app.onDeviceSummaryManager,
                colorBadge = breakoutColorBadge,
                isLocked = appLockState.isLocked,
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                onDismiss = {
                    showingOnDeviceSummary = false
                    app.onDeviceSummaryManager.clearAll()
                },
            )
        }

        if (showingGlobalSearch &&
            AppLockPolicy.allowsGlobalSearchPresentation(isLocked = appLockState.isLocked)
        ) {
            val breakoutHomeSnapshot by app.nativeHomeStore.state.collectAsState()
            val breakoutVaultNames = remember(breakoutHomeSnapshot.vaults) {
                breakoutHomeSnapshot.vaults.map { it.name }
            }
            fun navigateBreakoutToHash(hashRoute: String) {
                showingGlobalSearch = false
                app.nativeGlobalSearchStore.clearAll()
                val dispatched = webControllerRef?.dispatchNavigateEvent(route = hashRoute) == true
                if (!dispatched) {
                    DeepLinkRouter.buildUrl(liveProfile.urlString, hashRoute)?.let {
                        webControllerRef?.loadSameOriginUrl(it)
                    }
                }
                app.desktopWindowRegistry.updateRoute(windowInstanceId, hashRoute)
            }
            NativeGlobalSearchScreen(
                searchStore = app.nativeGlobalSearchStore,
                profile = liveProfile,
                isLocked = appLockState.isLocked,
                knownHosts = breakoutHomeSnapshot.hosts,
                knownVaultNames = breakoutVaultNames,
                onSelectTranscriptHit = { hit ->
                    if (!app.appLockManager.isLocked) {
                        navigateBreakoutToHash(hit.fullWebHashRoute())
                    } else {
                        showingGlobalSearch = false
                        app.nativeGlobalSearchStore.clearAll()
                    }
                },
                onSelectNoteHit = { hit ->
                    if (!app.appLockManager.isLocked) {
                        navigateBreakoutToHash(hit.fullWebHashRoute())
                    } else {
                        showingGlobalSearch = false
                        app.nativeGlobalSearchStore.clearAll()
                    }
                },
                onOpenFullWebView = { hashRoute, _ ->
                    if (!app.appLockManager.isLocked) {
                        navigateBreakoutToHash(hashRoute)
                    } else {
                        showingGlobalSearch = false
                        app.nativeGlobalSearchStore.clearAll()
                    }
                },
                onDismiss = {
                    showingGlobalSearch = false
                    app.nativeGlobalSearchStore.clearAll()
                },
                onHaptic = { style ->
                    app.hapticsManager.trigger(
                        style = style,
                        isLocked = app.appLockManager.isLocked,
                        view = webControllerRef?.webView,
                    )
                },
                modifier = Modifier.fillMaxSize(),
            )
        }

        if (appLockState.isLocked) {
            LockScreenOverlay(
                appLockState = appLockState,
                onUnlockClick = { app.appLockManager.requestUnlock(activity) },
            )
        }
    }
    }
}
