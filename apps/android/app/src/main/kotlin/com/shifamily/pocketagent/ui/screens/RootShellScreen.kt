package com.shifamily.pocketagent.ui.screens

import android.app.Activity
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.core.AppLockAction
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeferredUnlockBuffer
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.QuickAction
import com.shifamily.pocketagent.core.ServerLifecycleCleanupPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.ui.layout.rememberDeviceFormFactor
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState

/**
 * Top-level universal Phone / Foldable / Tablet shell coordinating onboarding, the persistent
 * Chromium [PocketWebViewHost], [ConnectionBanner], [ServerSwitcherSheet], and [LockScreenOverlay].
 */
@Composable
fun RootShellScreen(
    activity: FragmentActivity,
    store: ServerStore,
    appLockManager: AppLockManager,
    incomingDeepLink: PocketAgentDeepLink?,
    onDeepLinkConsumed: () -> Unit,
    onControllerReady: (PocketWebViewController?) -> Unit,
) {
    val context = LocalContext.current
    val storeSnapshot by store.state.collectAsState()
    val appLockState by appLockManager.uiState.collectAsState()
    val formFactor = rememberDeviceFormFactor()
    val activeProfile = storeSnapshot.activeProfile

    val shellState = remember { WebShellState() }
    val deferredUnlock = remember { DeferredUnlockBuffer() }
    var showingSwitcher by remember { mutableStateOf(false) }
    var onboardingMode by remember { mutableStateOf<ServerOnboardingMode?>(null) }
    var reloadToken by remember { mutableIntStateOf(0) }
    var didAutoPromptUnlock by remember { mutableStateOf(false) }

    var webControllerRef by remember { mutableStateOf<PocketWebViewController?>(null) }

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
                onboardingMode = ServerOnboardingMode.Add(
                    prefillUrl = link.urlString,
                    prefillName = link.name,
                )
            }

            is PocketAgentDeepLink.OpenRoute -> {
                webControllerRef?.dispatchNavigateEvent(route = link.rawRoute)
            }

            is PocketAgentDeepLink.RunQuickAction -> {
                val route = when (link.action) {
                    QuickAction.OPEN_AGENTS -> "#/agents"
                    QuickAction.OPEN_INK_NOTEBOOK -> "#/notes"
                    QuickAction.OPEN_DAILY_NOTE -> "#/notes"
                    else -> "#/"
                }
                val actionWire = when (link.action) {
                    QuickAction.QUICK_CAPTURE -> DeepLinkAction.QUICK_CAPTURE.wireName
                    QuickAction.VOICE_ASSIST -> DeepLinkAction.VOICE_ASSIST.wireName
                    QuickAction.OPEN_DAILY_NOTE -> DeepLinkAction.OPEN_DAILY_NOTE.wireName
                    QuickAction.SCAN_DOCUMENT -> DeepLinkAction.SCAN_DOCUMENT.wireName
                    else -> null
                }
                webControllerRef?.dispatchNavigateEvent(route = route, action = actionWire)
            }
        }
    }

    fun routeDeepLink(link: PocketAgentDeepLink) {
        when (deferredUnlock.enqueue(DeferredUnlockEvent.DeepLink(link), isLocked = appLockManager.isLocked)) {
            AppLockAction.ALLOW -> handleDeepLinkNow(link)
            AppLockAction.DEFER_UNTIL_UNLOCKED,
            AppLockAction.DENY,
            -> Unit
        }
    }

    val controller = remember(activity) {
        PocketWebViewController(
            context = activity,
            shellState = shellState,
            isLockedProvider = { appLockManager.isLocked },
            onDidFinishLoad = { profileId, epochMs ->
                store.updateProbeMetadata(id = profileId, connectedAtEpochMs = epochMs)
            },
            onBridgeMessage = { message ->
                when (message) {
                    BridgeMessage.OpenServerSwitcher -> {
                        if (!appLockManager.isLocked) {
                            showingSwitcher = true
                        }
                    }

                    is BridgeMessage.ShowToast -> {
                        Toast.makeText(context, message.payload.message, Toast.LENGTH_SHORT).show()
                    }

                    is BridgeMessage.SetKeepAwake -> {
                        val window = (context as? Activity)?.window
                        if (window != null) {
                            if (message.active) {
                                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            } else {
                                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                            }
                        }
                    }

                    else -> Unit
                }
            },
            onDeepLink = { link -> routeDeepLink(link) },
        )
    }

    DisposableEffect(controller) {
        webControllerRef = controller
        onControllerReady(controller)
        onDispose {
            onControllerReady(null)
            controller.destroy()
        }
    }

    // Incoming intent deep links
    LaunchedEffect(incomingDeepLink) {
        if (incomingDeepLink != null) {
            routeDeepLink(incomingDeepLink)
            onDeepLinkConsumed()
        }
    }

    // Dismiss sheets & prompt unlock when locked; drain deferred deep links when unlocked.
    LaunchedEffect(appLockState.isLocked) {
        if (appLockState.isLocked) {
            showingSwitcher = false
            onboardingMode = null
            if (!didAutoPromptUnlock) {
                didAutoPromptUnlock = true
                appLockManager.requestUnlock(activity)
            }
        } else {
            didAutoPromptUnlock = false
            when (val deferred = deferredUnlock.takeIfUnlocked(isLocked = false)) {
                is DeferredUnlockEvent.DeepLink -> handleDeepLinkNow(deferred.link)
                null -> Unit
            }
        }
    }

    // Hardware/gesture Back inside WebView navigates back cleanly when unlocked.
    BackHandler(enabled = !appLockState.isLocked && onboardingMode == null && !showingSwitcher && shellState.canGoBack) {
        controller.goBackIfPossible()
    }

    val backgroundColor = remember(activeProfile, appLockState.isLocked, shellState.loadError, shellState.themeSurface) {
        if (activeProfile != null && !appLockState.isLocked && shellState.loadError == null) {
            parseHexColorOrDefault(shellState.themeSurface.backgroundHex, PocketColors.Background)
        } else {
            PocketColors.Background
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(backgroundColor),
    ) {
        if (activeProfile != null) {
            val isDarkChrome = shellState.loadError == null && shellState.themeSurface.prefersLightStatusBarContent
            val barFg = if (isDarkChrome) PocketColors.ConsoleText else PocketColors.Text
            val barSubFg = if (isDarkChrome) PocketColors.ConsoleText.copy(alpha = 0.72f) else PocketColors.TextDim
            val barBorder = if (isDarkChrome) Color.White.copy(alpha = 0.12f) else PocketColors.Border

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding(),
            ) {
                // Compact non-overlapping native server bar giving consistent 1-tap access
                // to ServerSwitcherSheet on every form factor (phone, foldable, tablet) and route.
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(36.dp)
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
                        )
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

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                ) {
                    PocketWebViewHost(
                        controller = controller,
                        profile = activeProfile,
                        platform = formFactor.bridgePlatform,
                        reloadToken = reloadToken,
                        modifier = Modifier.fillMaxSize(),
                    )

                    if (shellState.isLoading && !appLockState.isLocked) {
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
                        )
                    }
                }
            }
        } else if (!appLockState.isLocked) {
            ServerOnboardingScreen(
                mode = ServerOnboardingMode.Initial,
                store = store,
                onComplete = { /* activeProfile automatically switches to the newly added server */ },
            )
        }

        // Modal Add / Edit Server onboarding sheet when triggered from Switcher or deep link.
        val activeOnboarding = onboardingMode
        if (activeOnboarding != null && !appLockState.isLocked) {
            ServerOnboardingScreen(
                mode = activeOnboarding,
                store = store,
                onComplete = { saved ->
                    if (activeOnboarding is ServerOnboardingMode.Edit) {
                        val mutation = ServerLifecycleCleanupPolicy.classifyEdit(activeOnboarding.profile, saved)
                        if (ServerLifecycleCleanupPolicy.plan(mutation).clearSessionState) {
                            controller.clearSessionCookiesAndState()
                        }
                    }
                    onboardingMode = null
                },
                onCancel = { onboardingMode = null },
            )
        }

        if (showingSwitcher && !appLockState.isLocked) {
            ServerSwitcherSheet(
                profiles = storeSnapshot.profiles,
                activeProfileId = storeSnapshot.activeProfileId,
                currentUrl = shellState.currentUrl,
                appLockState = appLockState,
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
                    store.delete(target.id)
                    if (wasActive) {
                        controller.clearWebCachePreservingCookies()
                    }
                    if (store.activeProfile == null) {
                        showingSwitcher = false
                    }
                },
                onReload = {
                    reloadToken += 1
                },
                onClearWebCache = {
                    controller.clearWebCachePreservingCookies()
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

        if (appLockState.isLocked) {
            LockScreenOverlay(
                appLockState = appLockState,
                onUnlockClick = { appLockManager.requestUnlock(activity) },
            )
        }
    }
}

private fun parseHexColorOrDefault(hex: String, fallback: Color): Color = try {
    Color(android.graphics.Color.parseColor(hex))
} catch (_: Exception) {
    fallback
}
