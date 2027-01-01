package com.shifamily.pocketagent

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.os.Looper
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DisplayEnvironmentKind
import com.shifamily.pocketagent.core.HomeQuickAction
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativePushRoutingPayload
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.shortcuts.AppShortcutsManager
import com.shifamily.pocketagent.ui.layout.rememberDeviceLayoutProfile
import com.shifamily.pocketagent.ui.layout.rememberExternalDisplayMetrics
import com.shifamily.pocketagent.ui.screens.RootShellScreen
import com.shifamily.pocketagent.ui.screens.ShellActivityHooks
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.applyWindowTaskTitle
import com.shifamily.pocketagent.ui.theme.rememberHighContrastEnabled
import com.shifamily.pocketagent.webview.PocketWebViewController
import kotlinx.coroutines.launch

/**
 * Primary universal shell Activity for Android Phones, Foldables, and Tablets.
 *
 * - Extends [AppCompatActivity] (`FragmentActivity`) for `BiometricPrompt`.
 * - Coordinates `WindowManager.LayoutParams.FLAG_SECURE` whenever App Lock is active (and
 *   proactively on user-leave when App Lock is enabled).
 * - Routes `pocketagent://` deep links and local notification taps through `DeferredUnlockBuffer`.
 * - Captures closed-catalog hardware keyboard shortcuts via `dispatchKeyEvent` / `onKeyShortcut`
 *   / Compose `onPreviewKeyEvent` and exposes them in Android's `Meta+/` shortcut HUD
 *   (`onProvideKeyboardShortcuts`), blocking all routing while App Lock is active.
 */
class MainActivity : AppCompatActivity() {

    private val pendingIncomingEvent = mutableStateOf<DeferredUnlockEvent?>(null)
    private val isInPiPModeState = mutableStateOf(false)
    private var webViewController: PocketWebViewController? = null
    private var shellHooks: ShellActivityHooks? = null
    private val hardwareKeyRouter = HardwareKeyRouter()
    private val pipParamsSyncHost: (com.shifamily.pocketagent.core.PiPStatusStateMachine) -> Unit = { pipState ->
        if (Looper.myLooper() == Looper.getMainLooper()) {
            syncPictureInPictureParams(pipState)
        } else {
            runOnUiThread { syncPictureInPictureParams(pipState) }
        }
    }

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        applyKeepScreenOn(app.keepAwakeManager.shouldKeepScreenOn)
        handleIncomingIntent(intent)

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
                launch {
                    app.pipStatusCoordinator.state.collect { pipState ->
                        syncPictureInPictureParams(pipState)
                        if (pipState.shouldExitPiP && isInPictureInPictureMode) {
                            if (pipState.isLocked) {
                                applyFlagSecure(true)
                                applyWindowTaskTitle(this@MainActivity, WindowTitlePayload.DEFAULT)
                            }
                            webViewController?.onPause()
                            try {
                                moveTaskToBack(true)
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
                launch {
                    app.pipStatusCoordinator.enterPiPRequests.collect {
                        enterPictureInPictureIfAllowed()
                    }
                }
            }
        }

        setContent {
            val layoutProfile = rememberDeviceLayoutProfile()
            val externalMetrics = rememberExternalDisplayMetrics(layoutProfile)
            val desktopChromeMode = remember(layoutProfile, externalMetrics) {
                DesktopChromePolicy.resolveChromeMode(layoutProfile, externalMetrics)
            }
            val isDesktopOrFreeform = externalMetrics.environment ==
                DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY
            val useAdaptiveDarkTheme = isSystemInDarkTheme() &&
                TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(
                    layoutProfile = layoutProfile,
                    desktopChromeMode = desktopChromeMode,
                    isDesktopOrFreeform = isDesktopOrFreeform,
                )
            val useHighContrast = rememberHighContrastEnabled()
            PocketAgentTheme(darkTheme = useAdaptiveDarkTheme, highContrast = useHighContrast) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .semantics { testTagsAsResourceId = true },
                ) {
                    RootShellScreen(
                        activity = this@MainActivity,
                    store = app.serverStore,
                    appLockManager = app.appLockManager,
                    audioFocusManager = app.audioFocusManager,
                    spokenCueService = app.spokenCueService,
                    localNotificationManager = app.localNotificationManager,
                    liveUpdateNotificationManager = app.liveUpdateNotificationManager,
                    nativePushCoordinator = app.nativePushCoordinator,
                    captureQueueCoordinator = app.captureQueueCoordinator,
                    widgetCoordinator = app.widgetCoordinator,
                    webCacheManager = app.webCacheManager,
                    hapticsManager = app.hapticsManager,
                    appSearchIndexManager = app.appSearchIndexManager,
                    connectivityObserver = app.connectivityObserver,
                    keepAwakeManager = app.keepAwakeManager,
                    sessionCookieMirror = app.sessionCookieMirror,
                    externalAutomationManager = app.externalAutomationManager,
                    quickLookTempStaging = app.quickLookTempStaging,
                    commandPaletteStore = app.commandPaletteStore,
                    attentionInboxStore = app.attentionInboxStore,
                    offlineNotesCoordinator = app.offlineNotesCoordinator,
                    watchDataLayerBridge = app.watchDataLayerBridge,
                    pipStatusCoordinator = app.pipStatusCoordinator,
                    diagnosticsHealthTracker = app.diagnosticsHealthTracker,
                    clientIdentityStore = app.clientIdentityStore,
                    profileBackupManager = app.profileBackupManager,
                    bubbleNotificationManager = app.bubbleNotificationManager,
                    desktopWindowRegistry = app.desktopWindowRegistry,
                    meetingRecorderCoordinator = app.meetingRecorderCoordinator,
                    entityCoordinator = app.entityCoordinator,
                    terminalMacroStore = app.terminalMacroStore,
                    diffViewerStoreRegistry = app.diffViewerStoreRegistry,
                    fastPathRouter = app.fastPathRouter,
                    nativeHomeStore = app.nativeHomeStore,
                    nativeChatStore = app.nativeChatStore,
                    nativeTerminalStore = app.nativeTerminalStore,
                    nativeBrowserStore = app.nativeBrowserStore,
                    nativeGlobalSearchStore = app.nativeGlobalSearchStore,
                    nativeNotesStore = app.nativeNotesStore,
                    nativeNotesTreePreferences = app.nativeNotesTreePreferences,
                    nativeStudyDeckStore = app.nativeStudyDeckStore,
                    nativeNoteEditorStore = app.nativeNoteEditorStore,
                    nativeAnnotationsStore = app.nativeAnnotationsStore,
                    nativeImportTriageStore = app.nativeImportTriageStore,
                    nativeDocWorkspacesStore = app.nativeDocWorkspacesStore,
                    nativeFileBrowserStore = app.nativeFileBrowserStore,
                    nativeCiLogStore = app.nativeCiLogStore,
                    nativeOpsConsoleStore = app.nativeOpsConsoleStore,
                    nativeDeviceApprovalStore = app.nativeDeviceApprovalStore,
                    nativeFleetAdminStore = app.nativeFleetAdminStore,
                    nativeSessionLauncherService = app.nativeSessionLauncherService,
                    nativeSessionLauncherStore = app.nativeSessionLauncherStore,
                    nativeMissionControlStore = app.nativeMissionControlStore,
                    nativeUsageStore = app.nativeUsageStore,
                    workspaceInspectorRegistry = app.workspaceInspectorRegistry,
                    sessionTabStoreRegistry = app.sessionTabStoreRegistry,
                    nativeWorktreeManagerStore = app.nativeWorktreeManagerStore,
                    tabletChatScrollMemory = app.tabletChatScrollMemory,
                    pdfAnnotationService = app.pdfAnnotationService,
                    pdfAnnotationStoreRegistry = app.pdfAnnotationStoreRegistry,
                    onDeviceSummaryManager = app.onDeviceSummaryManager,
                    isInPictureInPictureMode = isInPiPModeState.value,
                    lastRouteStore = app.lastRouteStore,
                    hardwareKeyRouter = hardwareKeyRouter,
                    incomingEvent = pendingIncomingEvent.value,
                    onIncomingEventConsumed = { pendingIncomingEvent.value = null },
                    onControllerReady = { controller -> webViewController = controller },
                    onActivityHooksReady = { hooks -> shellHooks = hooks },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // Never let an external launcher/deep-link/notification trigger ride on an
        // in-flight expected-external-activity lease.
        app.appLockManager.onUnexpectedExternalIntent()
        handleIncomingIntent(intent)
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

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration,
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        isInPiPModeState.value = isInPictureInPictureMode
        app.pipStatusCoordinator.setInPictureInPictureMode(isInPictureInPictureMode)
        if (!isInPictureInPictureMode) {
            if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                webViewController?.onResume()
            }
            applyFlagSecure(
                app.appLockManager.uiState.value.shouldSetFlagSecure ||
                    app.pipStatusCoordinator.state.value.isLocked,
            )
        } else {
            val pipState = app.pipStatusCoordinator.state.value
            syncPictureInPictureParams(pipState)
            if (pipState.shouldExitPiP) {
                if (pipState.isLocked) {
                    applyFlagSecure(true)
                    applyWindowTaskTitle(this, WindowTitlePayload.DEFAULT)
                }
                webViewController?.onPause()
                try {
                    moveTaskToBack(true)
                } catch (_: Exception) {
                }
            } else if (!app.appLockManager.isLocked) {
                // On API 31+ auto-PiP, onPause() can run right before isInPictureInPictureMode flips
                // true; resume WebView so live SSE/WebSocket syncPiPStatus updates (including idle
                // transitions and live count changes) keep driving the PiP mini-monitor while visible.
                webViewController?.onResume()
            }
        }
    }

    override fun onStart() {
        super.onStart()
        app.pipStatusCoordinator.setParamsSyncHost(pipParamsSyncHost)
        syncPictureInPictureParams(app.pipStatusCoordinator.state.value)
    }

    override fun onResume() {
        super.onResume()
        app.appLockManager.onActivityResumed()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        applyKeepScreenOn(app.keepAwakeManager.shouldKeepScreenOn)
        syncPictureInPictureParams(app.pipStatusCoordinator.state.value)
        webViewController?.onResume()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Protect the OS Recents snapshot and task label captured right as the user leaves when App Lock is enabled.
        // Never bypass App Lock's FLAG_SECURE / background locking by auto-entering PiP while App Lock is enabled.
        // Do NOT call enterPictureInPictureMode() here because onUserLeaveHint() also fires for
        // app-initiated startActivity() flows (Document Scanner, SAF Save As, file chooser,
        // Custom Tabs, permission prompts, camera). Rely exclusively on API 31+
        // PictureInPictureParams.Builder.setAutoEnterEnabled(...) (minSdk 31), which Android
        // applies only for genuine user-initiated leave gestures (Home / Recents) and which we
        // set to false whenever App Lock is enabled/locked, idle, or an external-activity lease
        // is in flight.
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            applyFlagSecure(true)
            applyWindowTaskTitle(this, WindowTitlePayload.DEFAULT)
        }
    }

    override fun onPause() {
        webViewController?.flushCookies()
        if (!isInPictureInPictureMode) {
            webViewController?.onPause()
        }
        super.onPause()
    }

    override fun onStop() {
        webViewController?.onPause()
        webViewController?.flushCookies()
        super.onStop()
    }

    override fun onDestroy() {
        app.pipStatusCoordinator.clearParamsSyncHost(pipParamsSyncHost)
        super.onDestroy()
    }

    private fun syncPictureInPictureParams(
        pipState: com.shifamily.pocketagent.core.PiPStatusStateMachine,
    ) {
        if (!app.pipStatusCoordinator.isPiPSupportedOnDevice || isDestroyed) return
        try {
            setPictureInPictureParams(
                app.pipStatusCoordinator.buildPictureInPictureParams(this, pipState),
            )
        } catch (_: Exception) {
        }
    }

    private fun enterPictureInPictureIfAllowed() {
        if (!app.pipStatusCoordinator.isPiPSupportedOnDevice || isInPictureInPictureMode) return
        val pipState = app.pipStatusCoordinator.state.value
        if (!pipState.canEnterPiP || pipState.hasExternalActivityLease) return
        try {
            enterPictureInPictureMode(
                app.pipStatusCoordinator.buildPictureInPictureParams(this, pipState),
            )
        } catch (_: Exception) {
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return

        if (intent.action == LocalNotificationManager.ACTION_OPEN_FROM_NOTIFICATION) {
            val rawHash = intent.getStringExtra(LocalNotificationManager.EXTRA_HASH_ROUTE) ?: return
            val safeHash = DeepLinkRouter.normalizeHashRoute(rawHash) ?: return
            val origin = intent.getStringExtra(LocalNotificationManager.EXTRA_ORIGIN)
            val serverId = NativePushRoutingPayload.sanitizeOpaqueId(
                intent.getStringExtra(LocalNotificationManager.EXTRA_SERVER_ID),
            )
            val tag = intent.getStringExtra(LocalNotificationManager.EXTRA_TAG)
            val kind = intent.getStringExtra(LocalNotificationManager.EXTRA_KIND)
                ?.let { NativeNotificationKind.fromWire(it) }
                ?: NativeNotificationKind.INFO
            val actionOverride = intent.getStringExtra(LocalNotificationManager.EXTRA_ACTION_OVERRIDE)
                ?.let { wire -> DeepLinkAction.entries.firstOrNull { it.wireName == wire } }
            pendingIncomingEvent.value = DeferredUnlockEvent.NotificationTap(
                hashRoute = safeHash,
                expectedOriginSerialized = origin,
                notificationTag = tag,
                kind = kind,
                serverId = serverId,
                actionOverride = actionOverride,
            )
            return
        }

        val shortcutIdExtra = intent.getStringExtra(HomeQuickAction.EXTRA_SHORTCUT_ID)
        val dataUri = intent.dataString
        if (!shortcutIdExtra.isNullOrBlank()) {
            HomeQuickAction.fromShortcutId(shortcutIdExtra)?.let { action ->
                AppShortcutsManager.reportShortcutUsed(this, action)
            }
            val resolvedShortcutLink = HomeQuickAction.resolveDeepLink(
                shortcutId = shortcutIdExtra,
                fallbackUri = dataUri,
            ) ?: return
            pendingIncomingEvent.value = DeferredUnlockEvent.DeepLink(resolvedShortcutLink)
            return
        }

        if (dataUri == null) return
        val parsed = PocketAgentDeepLink.parse(dataUri) ?: return
        if (parsed is PocketAgentDeepLink.RunQuickAction) {
            HomeQuickAction.fromQuickAction(parsed.action)?.let { action ->
                AppShortcutsManager.reportShortcutUsed(this, action)
            }
        }
        pendingIncomingEvent.value = DeferredUnlockEvent.DeepLink(parsed)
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
