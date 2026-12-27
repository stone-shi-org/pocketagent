package com.shifamily.pocketagent

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.runtime.mutableStateOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.HomeQuickAction
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativePushRoutingPayload
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.shortcuts.AppShortcutsManager
import com.shifamily.pocketagent.ui.screens.RootShellScreen
import com.shifamily.pocketagent.ui.screens.ShellActivityHooks
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.applyWindowTaskTitle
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
    private var webViewController: PocketWebViewController? = null
    private var shellHooks: ShellActivityHooks? = null
    private val hardwareKeyRouter = HardwareKeyRouter()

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
            }
        }

        setContent {
            PocketAgentTheme {
                RootShellScreen(
                    activity = this,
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
                    quickLookTempStaging = app.quickLookTempStaging,
                    commandPaletteStore = app.commandPaletteStore,
                    attentionInboxStore = app.attentionInboxStore,
                    offlineNotesCoordinator = app.offlineNotesCoordinator,
                    watchDataLayerBridge = app.watchDataLayerBridge,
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

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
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

    override fun onResume() {
        super.onResume()
        app.appLockManager.refreshAvailability()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        applyKeepScreenOn(app.keepAwakeManager.shouldKeepScreenOn)
        webViewController?.onResume()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Protect the OS Recents snapshot and task label captured right as the user leaves when App Lock is enabled.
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
