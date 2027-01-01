package com.shifamily.pocketagent.bubble

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Forum
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.NotificationsActive
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionApprovalItem
import com.shifamily.pocketagent.core.AttentionBrowserHelpItem
import com.shifamily.pocketagent.core.BubbleApprovalDecision
import com.shifamily.pocketagent.core.BubbleApprovalGateResult
import com.shifamily.pocketagent.core.BubbleKind
import com.shifamily.pocketagent.core.BubbleMetadataSanitizer
import com.shifamily.pocketagent.core.BubbleSurfaceMode
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.DesktopWindowInstanceState
import com.shifamily.pocketagent.core.DesktopWindowRole
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.browser.NativeBrowserScreen
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.layout.rememberDeviceLayoutProfile
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.applyWindowTaskTitle
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Embedded Android Notification Bubble Activity (`android:allowEmbedded="true"`,
 * `android:resizeableActivity="true"`, `android:exported="false"`) for urgent approval
 * triage and pinned Pocket Agent chat floating over other apps (`PA-390`).
 *
 * Security invariants:
 * - Applies `FLAG_SECURE` whenever App Lock is active (and on `onUserLeaveHint` when enabled).
 * - Strictly gated by [AppLockPolicy]: displays a neutral redacted lock surface requiring
 *   biometric/device unlock before showing any approval or chat content.
 * - Explicit human Allow / Deny buttons only (zero timers, never auto-approves).
 * - Immediately closes on logout, server switch, server delete, or toggle OFF.
 */
class BubbleActivity : AppCompatActivity() {

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    private val windowInstanceId = "bubble-${UUID.randomUUID()}"
    private var initialKindState = mutableStateOf(BubbleKind.APPROVAL)
    private var initialRouteState = mutableStateOf<String?>(null)
    private var initialServerIdState = mutableStateOf<String?>(null)
    private var initialOriginState = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        parseIntentExtras(intent)
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)

        app.desktopWindowRegistry.registerWindow(
            DesktopWindowInstanceState(
                windowId = windowInstanceId,
                profileId = initialServerIdState.value ?: app.serverStore.activeProfileId,
                originSerialized = initialOriginState.value ?: app.serverStore.activeProfile?.origin?.serialized,
                currentRoute = initialRouteState.value ?: "#/agents",
                role = DesktopWindowRole.AGENTS,
                isBubble = true,
                title = WindowTitlePayload.DEFAULT.title,
            ),
        )

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    app.appLockManager.uiState.collect { state ->
                        applyFlagSecure(state.shouldSetFlagSecure)
                        if (state.isLocked) {
                            applyWindowTaskTitle(this@BubbleActivity, WindowTitlePayload.DEFAULT)
                        }
                    }
                }
            }
        }

        setContent {
            PocketAgentTheme {
                BubbleOverlayScreen(
                    activity = this,
                    app = app,
                    initialKind = initialKindState.value,
                    requestedServerId = initialServerIdState.value,
                    requestedOrigin = initialOriginState.value,
                    requestedHashRoute = initialRouteState.value,
                    onOpenInMainApp = { profile, hashRoute, isApproval ->
                        openMainAppRoute(profile, hashRoute, isApproval)
                    },
                    onDismissBubble = {
                        app.bubbleNotificationManager.dismissAllByUser()
                        finish()
                    },
                    onCloseSelf = { finish() },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        parseIntentExtras(intent)
    }

    override fun onResume() {
        super.onResume()
        app.appLockManager.onActivityResumed()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            applyFlagSecure(true)
            applyWindowTaskTitle(this, WindowTitlePayload.DEFAULT)
            app.nativeBrowserStore.setLocked(true)
        }
    }

    override fun onDestroy() {
        app.desktopWindowRegistry.unregisterWindow(windowInstanceId)
        super.onDestroy()
    }

    private fun parseIntentExtras(intent: Intent?) {
        if (intent == null) return
        val kind = BubbleKind.fromWire(intent.getStringExtra(BubbleNotificationManager.EXTRA_BUBBLE_KIND))
        if (kind != null) {
            initialKindState.value = kind
            app.bubbleNotificationManager.switchSurfaceKind(kind)
        }
        initialServerIdState.value = intent.getStringExtra(BubbleNotificationManager.EXTRA_SERVER_ID)
        initialOriginState.value = intent.getStringExtra(BubbleNotificationManager.EXTRA_ORIGIN)
        initialRouteState.value = intent.getStringExtra(BubbleNotificationManager.EXTRA_HASH_ROUTE)
            ?.let { DeepLinkRouter.normalizeHashRoute(it) }
    }

    private fun openMainAppRoute(profile: ServerProfile, hashRoute: String, isApproval: Boolean) {
        val openIntent = app.localNotificationManager.buildOpenActivityIntent(
            hashRoute = hashRoute,
            originSerialized = profile.origin?.serialized,
            serverId = profile.id,
            tag = null,
            kind = if (isApproval) NativeNotificationKind.APPROVAL else NativeNotificationKind.INFO,
            actionOverride = if (isApproval) DeepLinkAction.APPROVAL_OPEN.wireName else null,
        )
        try {
            startActivity(openIntent)
        } catch (_: Exception) {
        }
    }

    private fun applyFlagSecure(secure: Boolean) {
        if (secure) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}

@Composable
private fun BubbleOverlayScreen(
    activity: FragmentActivity,
    app: PocketAgentApplication,
    initialKind: BubbleKind,
    requestedServerId: String?,
    requestedOrigin: String?,
    requestedHashRoute: String?,
    onOpenInMainApp: (ServerProfile, String, Boolean) -> Unit,
    onDismissBubble: () -> Unit,
    onCloseSelf: () -> Unit,
) {
    val coroutineScope = rememberCoroutineScope()
    val appLockState by app.appLockManager.uiState.collectAsState()
    val bubbleState by app.bubbleNotificationManager.state.collectAsState()
    val inboxState by app.attentionInboxStore.state.collectAsState()
    val storeSnapshot by app.serverStore.state.collectAsState()
    val activeProfile = storeSnapshot.activeProfile

    var activeTab by remember(initialKind) { mutableStateOf(initialKind) }
    var statusMessage by remember { mutableStateOf<String?>(null) }
    var inFlightIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var activeBrowserRequest by remember { mutableStateOf<NativeBrowserOpenRequest?>(null) }

    val serverMismatch = remember(activeProfile, requestedServerId, requestedOrigin) {
        if (activeProfile == null) {
            true
        } else if (requestedServerId != null && requestedServerId != activeProfile.id) {
            true
        } else if (requestedOrigin != null && requestedOrigin != activeProfile.origin?.serialized) {
            true
        } else {
            false
        }
    }

    // Close immediately when Floating Bubbles are disabled, signed out, or server changed/deleted.
    LaunchedEffect(bubbleState.effectiveSurfaceMode, serverMismatch, appLockState.isLocked) {
        if (appLockState.isLocked) {
            activeBrowserRequest = null
            app.nativeBrowserStore.setLocked(true)
        }
        if (!appLockState.isLocked &&
            (bubbleState.effectiveSurfaceMode == BubbleSurfaceMode.DISABLED ||
                bubbleState.effectiveSurfaceMode == BubbleSurfaceMode.SIGNED_OUT ||
                serverMismatch)
        ) {
            activeBrowserRequest = null
            app.nativeBrowserStore.disconnectAndWipe()
            onCloseSelf()
        }
    }

    // Refresh live approvals strictly when unlocked, enabled, and authenticated.
    LaunchedEffect(activeProfile?.id, appLockState.isLocked, bubbleState.isEnabled, bubbleState.isAuthenticated) {
        val profile = activeProfile
        if (profile != null &&
            !appLockState.isLocked &&
            bubbleState.isEnabled &&
            bubbleState.isAuthenticated &&
            !serverMismatch
        ) {
            app.attentionInboxStore.refresh(
                profile = profile,
                activeHostId = app.lastRouteStore.snapshot(profile.id).lastHostId,
            )
            app.bubbleNotificationManager.syncPendingApprovals(app.attentionInboxStore.current.approvals)
        }
    }

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .imePadding()
            .testTag("bubble.root"),
        color = PocketColors.Background,
        contentColor = PocketColors.Text,
    ) {
        when {
            appLockState.isLocked || bubbleState.effectiveSurfaceMode == BubbleSurfaceMode.REDACTED_LOCKED -> {
                BubbleLockedRedactedCard(
                    onUnlockClick = { app.appLockManager.requestUnlock(activity) },
                    onDismiss = onDismissBubble,
                )
            }

            activeProfile == null ||
                !bubbleState.isEnabled ||
                !bubbleState.isAuthenticated ||
                serverMismatch -> {
                BubbleNeutralDismissCard(
                    message = "Floating bubble closed for security.",
                    onClose = onCloseSelf,
                )
            }

            activeBrowserRequest != null &&
                AppLockPolicy.allowsNativeBrowserPresentation(isLocked = appLockState.isLocked) -> {
                val browserReq = activeBrowserRequest!!
                NativeBrowserScreen(
                    browserStore = app.nativeBrowserStore,
                    profile = activeProfile,
                    request = browserReq,
                    isLocked = appLockState.isLocked,
                    isAppLockEnabled = app.appLockManager.isEnabled,
                    applySystemBarPadding = false,
                    onOpenFullWebView = { hashRoute ->
                        activeBrowserRequest = null
                        app.nativeBrowserStore.disconnectAndWipe()
                        onOpenInMainApp(activeProfile, hashRoute, false)
                    },
                    onHelpResolved = { helpId, outcome ->
                        app.nativeChatStore.markBrowserHelpResolvedLocally(helpId, outcome)
                        app.sessionTabStoreRegistry.markBrowserHelpResolvedLocally(helpId, outcome)
                        app.attentionInboxStore.removeBrowserHelpLocally(helpId, browserReq.browserId)
                        statusMessage = if (outcome == com.shifamily.pocketagent.core.NativeBrowserHelpOutcome.DONE) {
                            "Browser handed back to agent."
                        } else {
                            "Browser handoff cancelled."
                        }
                        coroutineScope.launch {
                            app.attentionInboxStore.refresh(
                                profile = activeProfile,
                                activeHostId = app.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                            )
                        }
                    },
                    onHaptic = { style ->
                        app.hapticsManager.trigger(
                            style = style,
                            isLocked = app.appLockManager.isLocked,
                            view = null,
                        )
                    },
                    onDismiss = {
                        activeBrowserRequest = null
                        app.nativeBrowserStore.disconnectAndWipe()
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }

            else -> {
                val mergedApprovals = remember(inboxState.approvals, bubbleState.visibleApprovals) {
                    val byId = LinkedHashMap<String, AttentionApprovalItem>()
                    for (item in inboxState.approvals) {
                        byId[item.approvalId ?: item.id] = item
                    }
                    for (item in bubbleState.visibleApprovals) {
                        byId.putIfAbsent(item.approvalId ?: item.id, item)
                    }
                    byId.values.toList()
                }
                val chatRoute = bubbleState.visiblePinnedChat?.hashRoute
                    ?: requestedHashRoute
                    ?: "#/agents"

                Column(modifier = Modifier.fillMaxSize()) {
                    // Compact bubble header bar
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(PocketColors.Elevated)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = bubbleState.effectiveHeaderTitle,
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.testTag("bubble.headerTitle"),
                            )
                            val activeBubbleBadge = remember(activeProfile, app.lastRouteStore.snapshot(activeProfile.id).lastHostId) {
                                HostColorTagResolver.resolveBadge(
                                    profile = activeProfile,
                                    hostId = app.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                                )
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = activeProfile.name,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (activeBubbleBadge != null) {
                                    HostColorBadgePill(
                                        badge = activeBubbleBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                }
                            }
                        }
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            IconButton(
                                onClick = {
                                    coroutineScope.launch {
                                        app.attentionInboxStore.refresh(
                                            profile = activeProfile,
                                            activeHostId = app.lastRouteStore.snapshot(activeProfile.id).lastHostId,
                                        )
                                        app.bubbleNotificationManager.syncPendingApprovals(
                                            app.attentionInboxStore.current.approvals,
                                        )
                                    }
                                },
                                modifier = Modifier
                                    .size(34.dp)
                                    .testTag("bubble.refreshButton")
                                    .semantics { contentDescription = "Refresh bubble" },
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                            IconButton(
                                onClick = {
                                    onOpenInMainApp(
                                        activeProfile,
                                        if (activeTab == BubbleKind.APPROVAL) "#/agents" else chatRoute,
                                        activeTab == BubbleKind.APPROVAL,
                                    )
                                },
                                modifier = Modifier
                                    .size(34.dp)
                                    .testTag("bubble.openMainButton")
                                    .semantics { contentDescription = "Open in PocketAgent" },
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                    contentDescription = "Open in App",
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                            IconButton(
                                onClick = onDismissBubble,
                                modifier = Modifier
                                    .size(34.dp)
                                    .testTag("bubble.dismissButton")
                                    .semantics { contentDescription = "Dismiss floating bubble" },
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Dismiss",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }

                    // Mode switcher: Urgent Approvals vs Pinned Pocket Agent Chat
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(PocketColors.Elevated)
                            .padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = activeTab == BubbleKind.APPROVAL,
                            onClick = { activeTab = BubbleKind.APPROVAL },
                            label = {
                                val count = mergedApprovals.size + inboxState.browserHelps.size
                                Text(if (count > 0) "Approvals ($count)" else "Approvals")
                            },
                            leadingIcon = {
                                Icon(
                                    imageVector = Icons.Rounded.NotificationsActive,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                            },
                            modifier = Modifier.testTag("bubble.tabApprovals"),
                        )
                        FilterChip(
                            selected = activeTab == BubbleKind.POCKET_AGENT_CHAT,
                            onClick = { activeTab = BubbleKind.POCKET_AGENT_CHAT },
                            label = { Text("Pocket Agent") },
                            leadingIcon = {
                                Icon(
                                    imageVector = Icons.Rounded.Forum,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                            },
                            modifier = Modifier.testTag("bubble.tabChat"),
                        )
                    }
                    HorizontalDivider(color = PocketColors.Border)

                    statusMessage?.let { msg ->
                        Text(
                            text = msg,
                            style = MaterialTheme.typography.labelMedium,
                            color = PocketColors.Accent,
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(PocketColors.Accent.copy(alpha = 0.08f))
                                .padding(horizontal = 12.dp, vertical = 6.dp)
                                .testTag("bubble.statusBanner"),
                        )
                    }

                    when (activeTab) {
                        BubbleKind.APPROVAL -> {
                            BubbleApprovalList(
                                profile = activeProfile,
                                approvals = mergedApprovals,
                                browserHelps = inboxState.browserHelps,
                                isLoading = inboxState.isLoading,
                                inFlightIds = inFlightIds,
                                onOpenBrowser = { req ->
                                    if (!app.appLockManager.isLocked &&
                                        AppLockPolicy.allowsNativeBrowserPresentation(isLocked = false)
                                    ) {
                                        activeBrowserRequest = req
                                    }
                                },
                                onOpenBrowserInMainApp = { route ->
                                    onOpenInMainApp(activeProfile, route, false)
                                },
                                onExplicitDecision = { item, decision ->
                                    if (decision == BubbleApprovalDecision.OPEN_IN_APP) {
                                        onOpenInMainApp(activeProfile, item.route, true)
                                        return@BubbleApprovalList
                                    }
                                    val key = item.approvalId ?: item.id
                                    inFlightIds = inFlightIds + key
                                    statusMessage = null
                                    coroutineScope.launch {
                                        try {
                                            val result = app.bubbleNotificationManager.submitExplicitApprovalDecision(
                                                inboxStore = app.attentionInboxStore,
                                                item = item,
                                                decision = decision,
                                                explicitUserAction = true,
                                            )
                                            when (result) {
                                                BubbleApprovalGateResult.ALLOWED -> {
                                                    app.hapticsManager.trigger(
                                                        style = NativeHapticStyle.SUCCESS,
                                                        isLocked = app.appLockManager.isLocked,
                                                        view = null,
                                                    )
                                                    statusMessage = if (decision == BubbleApprovalDecision.ALLOW) {
                                                        "Approval allowed."
                                                    } else {
                                                        "Approval denied."
                                                    }
                                                }

                                                BubbleApprovalGateResult.DENIED_REQUIRES_IN_APP -> {
                                                    onOpenInMainApp(activeProfile, item.route, true)
                                                }

                                                BubbleApprovalGateResult.DENIED_LOCKED -> {
                                                    statusMessage = "Unlock PocketAgent first."
                                                }

                                                else -> {
                                                    statusMessage = "Approval could not be resolved here — open in PocketAgent."
                                                }
                                            }
                                        } finally {
                                            inFlightIds = inFlightIds - key
                                        }
                                    }
                                },
                            )
                        }

                        BubbleKind.POCKET_AGENT_CHAT -> {
                            BubblePinnedChatWebPane(
                                activity = activity,
                                app = app,
                                profile = activeProfile,
                                hashRoute = chatRoute,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BubbleLockedRedactedCard(
    onUnlockClick: () -> Unit,
    onDismiss: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp)
            .testTag("bubble.lockedCard"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Surface(
            shape = CircleShape,
            color = PocketColors.Elevated,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.size(56.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.Lock,
                    contentDescription = "Locked",
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(28.dp),
                )
            }
        }
        Spacer(modifier = Modifier.height(14.dp))
        Text(
            text = BubbleMetadataSanitizer.REDACTED_LOCKED_TITLE,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.Text,
        )
        Spacer(modifier = Modifier.height(6.dp))
        Text(
            text = BubbleMetadataSanitizer.REDACTED_LOCKED_BODY,
            style = MaterialTheme.typography.bodySmall,
            color = PocketColors.TextDim,
            textAlign = TextAlign.Center,
        )
        Spacer(modifier = Modifier.height(18.dp))
        Button(
            onClick = onUnlockClick,
            colors = ButtonDefaults.buttonColors(
                containerColor = PocketColors.Accent,
                contentColor = PocketColors.OnAccent,
            ),
            modifier = Modifier.testTag("bubble.unlockButton"),
        ) {
            Text("Unlock PocketAgent")
        }
        Spacer(modifier = Modifier.height(8.dp))
        OutlinedButton(
            onClick = onDismiss,
            border = BorderStroke(1.dp, PocketColors.BorderStrong),
            modifier = Modifier.testTag("bubble.lockedDismissButton"),
        ) {
            Text("Dismiss Bubble", color = PocketColors.TextDim)
        }
    }
}

@Composable
private fun BubbleNeutralDismissCard(
    message: String,
    onClose: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            color = PocketColors.TextDim,
            textAlign = TextAlign.Center,
        )
        Spacer(modifier = Modifier.height(12.dp))
        OutlinedButton(onClick = onClose) {
            Text("Close")
        }
    }
}

@Composable
private fun BubbleApprovalList(
    profile: ServerProfile,
    approvals: List<AttentionApprovalItem>,
    browserHelps: List<AttentionBrowserHelpItem>,
    isLoading: Boolean,
    inFlightIds: Set<String>,
    onOpenBrowser: (NativeBrowserOpenRequest) -> Unit,
    onOpenBrowserInMainApp: (String) -> Unit,
    onExplicitDecision: (AttentionApprovalItem, BubbleApprovalDecision) -> Unit,
) {
    if (isLoading && approvals.isEmpty() && browserHelps.isEmpty()) {
        Box(
            modifier = Modifier.fillMaxSize(),
            contentAlignment = Alignment.Center,
        ) {
            CircularProgressIndicator(color = PocketColors.Accent, modifier = Modifier.size(28.dp))
        }
        return
    }

    if (approvals.isEmpty() && browserHelps.isEmpty()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(24.dp)
                .testTag("bubble.emptyApprovals"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                text = "All caught up",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Text,
            )
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = "No pending approvals right now. Explicit human confirmation is always required — approvals never time out or auto-allow.",
                style = MaterialTheme.typography.bodySmall,
                color = PocketColors.TextDim,
                textAlign = TextAlign.Center,
            )
        }
        return
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .testTag("bubble.approvalList"),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        items(browserHelps, key = { "browserHelp.${it.id}" }) { help ->
            NativeBrowserHelpInlineCard(
                title = help.chatTitle,
                reason = help.reason,
                subtitle = help.hostLabel,
                hostBadge = HostColorTagResolver.resolveBadge(
                    profile = profile,
                    hostId = help.hostId,
                    hostLabel = help.hostLabel,
                ),
                pendingCount = help.safePendingCount,
                onOpenBrowser = { onOpenBrowser(help.openRequest) },
                onOpenFullWeb = { onOpenBrowserInMainApp(help.route) },
                testTagPrefix = "bubble.browserHelp.${help.id}",
            )
        }
        items(approvals, key = { it.id }) { item ->
            val key = item.approvalId ?: item.id
            val busy = key in inFlightIds
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = PocketColors.Elevated,
                border = BorderStroke(1.dp, PocketColors.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("bubble.approvalCard.${item.approvalId ?: item.id}"),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = item.agentKind.bannerTitle,
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                val itemBadge = HostColorTagResolver.resolveBadge(
                                    profile = profile,
                                    hostId = item.hostId,
                                    hostLabel = item.hostLabel,
                                )
                                if (itemBadge != null) {
                                    HostColorBadgePill(
                                        badge = itemBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                }
                            }
                            val subtitle = listOfNotNull(item.hostLabel, item.title)
                                .filter { it.isNotBlank() }
                                .joinToString(" · ")
                            if (subtitle.isNotBlank()) {
                                Text(
                                    text = subtitle,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (busy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.Accent,
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (item.canSwipeDecide) {
                            Button(
                                onClick = { onExplicitDecision(item, BubbleApprovalDecision.ALLOW) },
                                enabled = !busy,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = PocketColors.Ok,
                                    contentColor = Color.White,
                                ),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("bubble.allowButton.${item.approvalId}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Check,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.size(4.dp))
                                Text("Allow")
                            }
                            OutlinedButton(
                                onClick = { onExplicitDecision(item, BubbleApprovalDecision.DENY) },
                                enabled = !busy,
                                border = BorderStroke(1.dp, PocketColors.Danger),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("bubble.denyButton.${item.approvalId}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = null,
                                    tint = PocketColors.Danger,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.size(4.dp))
                                Text("Deny", color = PocketColors.Danger)
                            }
                        }
                        OutlinedButton(
                            onClick = { onExplicitDecision(item, BubbleApprovalDecision.OPEN_IN_APP) },
                            enabled = !busy,
                            border = BorderStroke(1.dp, PocketColors.BorderStrong),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("bubble.openApprovalButton.${item.approvalId ?: item.id}"),
                        ) {
                            Text("Open", color = PocketColors.Text)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BubblePinnedChatWebPane(
    activity: FragmentActivity,
    app: PocketAgentApplication,
    profile: ServerProfile,
    hashRoute: String,
) {
    val layoutProfile = rememberDeviceLayoutProfile()
    val shellState = remember { WebShellState() }
    val reloadToken by remember { mutableIntStateOf(0) }
    val targetUrl = remember(profile.urlString, hashRoute) {
        val guard = OriginGuard.fromUrlString(profile.urlString)
        val built = DeepLinkRouter.buildUrl(profile.urlString, hashRoute) ?: profile.urlString
        if (guard?.isSameOriginNavigation(built) == true) built else profile.urlString
    }

    val controller = remember(activity, profile.id, targetUrl) {
        PocketWebViewController(
            context = activity,
            shellState = shellState,
            isLockedProvider = { app.appLockManager.isLocked },
            webCacheManager = app.webCacheManager,
            hapticsManager = app.hapticsManager,
            initialUrlOverride = targetUrl,
            onDidFinishLoad = { _, _ -> },
            onBridgeMessage = { _ -> },
            onDeepLink = { _ -> },
            onNewWindowUrl = { _ -> },
            onDownloadRequest = { _, _, _, _ -> },
        )
    }

    DisposableEffect(controller) {
        onDispose {
            controller.destroy()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .testTag("bubble.chatWebPane"),
    ) {
        PocketWebViewHost(
            controller = controller,
            profile = profile,
            layoutProfile = layoutProfile,
            reloadToken = reloadToken,
            supportsNativeInk = false,
            modifier = Modifier.fillMaxSize(),
        )
    }
}
