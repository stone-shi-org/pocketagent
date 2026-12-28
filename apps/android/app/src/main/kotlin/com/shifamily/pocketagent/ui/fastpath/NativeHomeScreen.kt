package com.shifamily.pocketagent.ui.fastpath

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Palette
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.FleetPendingApprovalItem
import com.shifamily.pocketagent.core.FleetPlannerChatItem
import com.shifamily.pocketagent.core.FleetProjectItem
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.FleetVaultItem
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeVaultTreeBuilder
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.HostColorTagPickerDialog
import com.shifamily.pocketagent.ui.notes.NativeNotesBrowserScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTabletopNav
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * 120 Hz zero-WebView adaptive Jetpack Compose Home/Fleet browser (`PA-387`).
 *
 * Adaptive layout (`ListDetailPane`):
 * - **Phone / Closed Fold** (`pixel`, `fold-closed`, `< 720dp`): push stack toggling cleanly
 *   between the Home/Fleet browser and [NativeChatScreen] with `BackHandler`.
 * - **Tablet & Unfolded / Book Fold** (`tablet`, `fold-open`, `fold-book`, `>= 720dp`):
 *   persistent dual-pane ListDetail layout with Home/Fleet sidebar on the left and
 *   [NativeChatScreen] on the right.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeHomeScreen(
    activity: FragmentActivity,
    homeStore: NativeHomeStore,
    chatStore: NativeChatStore,
    profile: ServerProfile,
    selectedTarget: FastPathTargetSelection?,
    layoutProfile: DeviceLayoutProfile,
    isLocked: Boolean,
    audioFocusManager: AudioFocusManager,
    onSelectTarget: (FastPathTargetSelection?) -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onOpenInbox: () -> Unit,
    onOpenWebViewRoute: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    onOpenAdjacentWindow: (hashRoute: String) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)? = null,
    onOpenOpsConsole: ((NativeOpsConsoleTab, String?) -> Unit)? = null,
    onOpenVoiceMode: () -> Unit,
    onRequestLiveTextOcrForComposer: () -> Unit,
    notesStore: NativeNotesBrowserStore? = null,
    terminalStore: NativeTerminalStore? = null,
    macroStore: TerminalMacroStore? = null,
    keepAwakeManager: KeepAwakeManager? = null,
    isNativeTerminalEnabled: Boolean = false,
    tabletopNav: NativeTerminalTabletopNav? = null,
    onOpenMacroEditor: (() -> Unit)? = null,
    onSummarizeTerminalLog: ((String) -> Unit)? = null,
    onShowToast: ((NativeToastPayload) -> Unit)? = null,
    captureQueueCoordinator: CaptureQueueCoordinator? = null,
    offlineCachedNotes: List<OfflineCachedNote> = emptyList(),
    isOnline: Boolean = true,
    onStartFlashcardStudy: ((vaultId: String, vaultName: String, hostId: String?, focusPath: String?) -> Unit)? = null,
    onShareRouteQr: ((FastPathTargetSelection) -> Unit)? = null,
    onShareHashRouteQr: ((String) -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onSetHostColorTag: ((hostId: String, tag: HostColorTag?) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val homeState by homeStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    var confirmingStopSession by remember { mutableStateOf<FleetSessionItem?>(null) }
    var editingHostColor by remember { mutableStateOf<FleetHostItem?>(null) }

    val canUseNativeTerminal = isNativeTerminalEnabled &&
        terminalStore != null &&
        macroStore != null &&
        keepAwakeManager != null

    val isDualPane = layoutProfile.windowWidthDp >= 720 ||
        layoutProfile.layoutKind == DeviceLayoutKind.TABLET ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_OPEN ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_HALF_OPENED_BOOK

    val isTerminalFullWidth = selectedTarget is FastPathTargetSelection.TerminalSession &&
        canUseNativeTerminal &&
        (!isDualPane || layoutProfile.isTabletopPosture)

    // Initial refresh when unlocked for this server profile.
    LaunchedEffect(profile.id, isLocked) {
        if (!isLocked) {
            homeStore.refresh(profile = profile)
        }
    }

    // Back press on single-pane compact screens (or full-width tabletop terminal) pops back to list.
    BackHandler(enabled = selectedTarget != null && (!isDualPane || isTerminalFullWidth)) {
        onSelectTarget(null)
    }

    if (isTerminalFullWidth) {
        NativeTerminalScreen(
            terminalStore = terminalStore,
            macroStore = macroStore,
            keepAwakeManager = keepAwakeManager,
            profile = profile,
            sessionId = selectedTarget.sessionId,
            hostId = selectedTarget.hostId,
            initialTitle = selectedTarget.title,
            agentDisplayName = selectedTarget.agentDisplayName,
            cwd = selectedTarget.cwd,
            isLive = selectedTarget.isLive,
            adopted = selectedTarget.adopted,
            skipPermissionsEnabled = selectedTarget.skipPermissionsEnabled,
            layoutProfile = layoutProfile,
            isLocked = isLocked,
            showBackButton = true,
            showSummarizeAction = showSummarizeAction,
            tabletopNav = tabletopNav,
            onBack = { onSelectTarget(null) },
            onOpenWebFallback = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.TERMINAL) },
            onOpenDiffViewer = onOpenDiffViewer,
            onOpenFileBrowser = onOpenFileBrowser,
            onOpenMacroEditor = { onOpenMacroEditor?.invoke() },
            onShareRouteQr = onShareHashRouteQr,
            onSummarizeTerminalLog = onSummarizeTerminalLog,
            onShowToast = { toast -> onShowToast?.invoke(toast) },
            onSessionStopped = {
                onSelectTarget(null)
                scope.launch { homeStore.refresh(profile = profile) }
            },
            onHaptic = onHaptic,
            modifier = modifier.fillMaxSize(),
        )
        return
    }

    if (!isDualPane && selectedTarget != null) {
        if (selectedTarget is FastPathTargetSelection.NotesVault &&
            notesStore != null &&
            captureQueueCoordinator != null
        ) {
            NativeNotesBrowserScreen(
                notesStore = notesStore,
                captureQueueCoordinator = captureQueueCoordinator,
                profile = profile,
                vaultId = selectedTarget.vaultId,
                vaultName = selectedTarget.name,
                hostId = selectedTarget.hostId,
                initialNotePath = selectedTarget.initialNotePath,
                isOnline = isOnline,
                isLocked = isLocked,
                showBackButton = true,
                audioFocusManager = audioFocusManager,
                onBack = { onSelectTarget(null) },
                onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.NOTES) },
                onStartFlashcardStudy = { vId, vName, hId, fPath ->
                    onStartFlashcardStudy?.invoke(vId, vName, hId, fPath)
                },
                onShareRouteQr = onShareHashRouteQr,
                showSummarizeAction = showSummarizeAction,
                onSummarizeNote = onSummarizeNote,
                onHaptic = onHaptic,
                modifier = modifier.fillMaxSize(),
            )
        } else {
            NativeChatScreen(
                activity = activity,
                chatStore = chatStore,
                target = selectedTarget,
                profile = profile,
                isLocked = isLocked,
                showBackButton = true,
                audioFocusManager = audioFocusManager,
                onBack = { onSelectTarget(null) },
                onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                onOpenDiffViewer = onOpenDiffViewer,
                onOpenFileBrowser = onOpenFileBrowser,
                onOpenVoiceMode = onOpenVoiceMode,
                onRequestLiveTextOcr = onRequestLiveTextOcrForComposer,
                onShareRouteQr = onShareRouteQr?.let { cb -> { cb(selectedTarget) } },
                onHaptic = onHaptic,
                modifier = modifier.fillMaxSize(),
            )
        }
        return
    }

    Row(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .testTag(if (isDualPane) "fastpath.home.dualPane" else "fastpath.home.singlePane"),
    ) {
        // ---- Left / Primary List Pane ----
        Column(
            modifier = if (isDualPane) {
                Modifier
                    .width(if (layoutProfile.windowWidthDp >= 1000) 390.dp else 340.dp)
                    .fillMaxHeight()
                    .testTag("fastpath.home.listPane")
            } else {
                Modifier
                    .fillMaxSize()
                    .testTag("fastpath.home.listPane")
            },
        ) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    onClick = onOpenServerSwitcher,
                    modifier = Modifier
                        .weight(1f)
                        .testTag("fastpath.home.serverButton"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .background(
                                    if (homeState.errorMessage != null) PocketColors.Danger else PocketColors.Ok,
                                    CircleShape,
                                ),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = profile.name,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                val headerBadge = HostColorTagResolver.resolveBadge(
                                    profile = profile,
                                    hostId = homeState.selectedHostId,
                                    hostLabel = homeState.selectedHostLabel,
                                )
                                if (headerBadge != null) {
                                    HostColorBadgePill(
                                        badge = headerBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                }
                            }
                            val hostLabel = homeState.selectedHostLabel ?: profile.kind.displayName
                            Text(
                                text = hostLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = "Switch server",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                if (onOpenOpsConsole != null) {
                    IconButton(
                        onClick = {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenOpsConsole(NativeOpsConsoleTab.CRON, homeState.selectedHostId)
                            }
                        },
                        enabled = !isLocked,
                        modifier = Modifier
                            .testTag("fastpath.home.opsConsoleButton")
                            .semantics { contentDescription = "Cron, Webhooks and CI Ops Console" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Schedule,
                            contentDescription = "Ops Console",
                            tint = PocketColors.Text,
                        )
                    }
                }

                IconButton(
                    onClick = onOpenInbox,
                    modifier = Modifier.testTag("fastpath.home.inboxButton"),
                ) {
                    val approvalCount = homeState.pendingApprovals.size
                    BadgedBox(
                        badge = {
                            if (approvalCount > 0) {
                                Badge(containerColor = PocketColors.Warn) {
                                    Text(approvalCount.toString(), color = Color.White)
                                }
                            }
                        },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Inbox,
                            contentDescription = "Attention Inbox",
                            tint = PocketColors.Text,
                        )
                    }
                }

                IconButton(
                    onClick = {
                        scope.launch { homeStore.refresh(profile = profile) }
                        onHaptic(NativeHapticStyle.LIGHT)
                    },
                    modifier = Modifier.testTag("fastpath.home.refreshButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Refresh",
                        tint = PocketColors.Text,
                    )
                }

                OutlinedButton(
                    onClick = {
                        onOpenWebViewRoute(
                            FastPathRouteBuilder.homeHash(homeState.selectedHostId),
                            WebViewHandoffReason.FULL_WEB_VIEW,
                        )
                    },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, PocketColors.BorderStrong),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("fastpath.home.fullWebButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Language,
                        contentDescription = null,
                        tint = PocketColors.Text,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("Web", style = MaterialTheme.typography.labelMedium, color = PocketColors.Text)
                }
            }

            // Instant search bar
            OutlinedTextField(
                value = homeState.searchQuery,
                onValueChange = { homeStore.updateSearchQuery(it) },
                placeholder = { Text("Search sessions, chats, vaults, projects…", maxLines = 1) },
                leadingIcon = {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                },
                trailingIcon = {
                    if (homeState.searchQuery.isNotEmpty()) {
                        IconButton(onClick = { homeStore.updateSearchQuery("") }) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Clear search",
                                tint = PocketColors.TextDim,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = PocketColors.Accent,
                    unfocusedBorderColor = PocketColors.Border,
                    focusedContainerColor = PocketColors.Elevated.copy(alpha = 0.55f),
                    unfocusedContainerColor = PocketColors.Elevated.copy(alpha = 0.55f),
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp)
                    .padding(bottom = 8.dp)
                    .testTag("fastpath.home.searchField"),
            )

            HorizontalDivider(color = PocketColors.Border)

            PullToRefreshBox(
                isRefreshing = homeState.isLoading,
                onRefresh = {
                    scope.launch { homeStore.refresh(profile = profile) }
                },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                val approvals = homeState.filteredPendingApprovals
                val hosts = homeState.filteredHosts
                val sessions = homeState.filteredSessions
                val shells = homeState.filteredShells
                val plannerChats = homeState.filteredPlannerChats
                val vaults = remember(homeState.filteredVaults, offlineCachedNotes, homeState.searchQuery, isLocked) {
                    if (isLocked) {
                        emptyList()
                    } else if (homeState.filteredVaults.isNotEmpty()) {
                        homeState.filteredVaults
                    } else {
                        val synthetic = NativeVaultTreeBuilder.syntheticFleetVaults(offlineCachedNotes)
                        val q = homeState.searchQuery.trim().lowercase()
                        if (q.isEmpty()) synthetic else synthetic.filter { it.name.lowercase().contains(q) }
                    }
                }
                val projects = homeState.filteredProjects

                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("fastpath.home.list"),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!homeState.errorMessage.isNullOrBlank()) {
                        item(key = "home.error") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = PocketColors.Danger.copy(alpha = 0.10f),
                                border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.3f)),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.WarningAmber,
                                        contentDescription = null,
                                        tint = PocketColors.Danger,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = homeState.errorMessage.orEmpty(),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.Danger,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    // 1. Pending Approvals
                    if (approvals.isNotEmpty()) {
                        item(key = "header.approvals") {
                            HomeSectionHeader(
                                title = "Pending Approvals",
                                count = approvals.size,
                                accentColor = PocketColors.Warn,
                            )
                        }
                        items(approvals, key = { "appr:${it.id}" }) { approval ->
                            HomePendingApprovalRow(
                                item = approval,
                                colorBadge = HostColorTagResolver.resolveBadge(
                                    profile = profile,
                                    hostId = approval.hostId,
                                    hostLabel = approval.hostLabel,
                                ),
                                isBusy = approval.id in homeState.inFlightActionIds,
                                onOpenNativeChat = { onSelectTarget(approval.nativeChatTarget) },
                                onOpenFullView = {
                                    onOpenWebViewRoute(approval.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                },
                                onDecide = { allow ->
                                    scope.launch {
                                        val outcome = homeStore.resolveApproval(
                                            itemId = approval.id,
                                            allow = allow,
                                            explicitUserAction = true,
                                            profile = profile,
                                        )
                                        when (outcome) {
                                            is AttentionApprovalActionOutcome.Resolved ->
                                                onHaptic(if (allow) NativeHapticStyle.SUCCESS else NativeHapticStyle.WARNING)
                                            is AttentionApprovalActionOutcome.RequiresInApp ->
                                                onOpenWebViewRoute(outcome.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                            else -> Unit
                                        }
                                    }
                                },
                            )
                        }
                    }

                    // 2. Hosts (Hub deployments)
                    if (hosts.isNotEmpty()) {
                        item(key = "header.hosts") {
                            HomeSectionHeader(title = "Hosts", count = hosts.size)
                        }
                        items(hosts, key = { "host:${it.id}" }) { host ->
                            HomeHostRow(
                                host = host,
                                colorBadge = HostColorTagResolver.resolveBadge(
                                    profile = profile,
                                    hostId = host.id,
                                    hostLabel = host.label,
                                ),
                                isSelected = host.id == homeState.selectedHostId,
                                onSelect = {
                                    scope.launch { homeStore.selectHost(host.id, profile) }
                                    onHaptic(NativeHapticStyle.SELECTION)
                                },
                                onEditColorTag = if (onSetHostColorTag != null) {
                                    { editingHostColor = host }
                                } else {
                                    null
                                },
                            )
                        }
                    }

                    // 3. Coding Agents / Sessions
                    if (sessions.isNotEmpty()) {
                        item(key = "header.sessions") {
                            HomeSectionHeader(title = "Coding Agents", count = sessions.size)
                        }
                        items(sessions, key = { "sess:${it.id}" }) { session ->
                            val sessionTargetId = session.nativeChatTarget?.id
                                ?: if (canUseNativeTerminal) session.nativeTerminalTarget?.id else null
                            HomeSessionRow(
                                session = session,
                                isSelected = sessionTargetId != null && selectedTarget?.id == sessionTargetId,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                onTap = {
                                    val nativeTarget = session.nativeChatTarget
                                        ?: if (canUseNativeTerminal) session.nativeTerminalTarget else null
                                    if (nativeTarget != null) {
                                        onSelectTarget(nativeTarget)
                                    } else {
                                        onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinSession(session, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onRequestStop = { confirmingStopSession = session },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                },
                                onOpenTerminal = {
                                    val termTarget = if (canUseNativeTerminal) session.nativeTerminalTarget else null
                                    if (termTarget != null) {
                                        onSelectTarget(termTarget)
                                    } else {
                                        onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(session.hashRoute) },
                                onViewDiff = { session.diffViewerRequest?.let(onOpenDiffViewer) },
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        cb(
                                            FileBrowserOpenRequest.forSession(
                                                sessionId = session.sessionId,
                                                hostId = session.hostId,
                                                title = session.title.ifBlank { session.agentDisplayName },
                                                cwd = session.cwd.ifBlank { null },
                                                transport = if (session.isTerminal) {
                                                    DiffViewerSessionTransport.TERMINAL
                                                } else {
                                                    DiffViewerSessionTransport.STRUCTURED
                                                },
                                            ),
                                        )
                                    }
                                },
                            )
                        }
                    }

                    // 4. Pocket Agents
                    if (plannerChats.isNotEmpty()) {
                        item(key = "header.planner") {
                            HomeSectionHeader(title = "Pocket Agents", count = plannerChats.size)
                        }
                        items(plannerChats, key = { "planner:${it.id}" }) { chat ->
                            HomePlannerChatRow(
                                chat = chat,
                                isSelected = selectedTarget?.id == chat.nativeChatTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                onTap = { onSelectTarget(chat.nativeChatTarget) },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinPlannerChat(chat, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(chat.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(chat.hashRoute) },
                                onViewDiff = { chat.diffViewerRequest?.let(onOpenDiffViewer) },
                            )
                        }
                    }

                    // 5. Terminals / Shells
                    if (shells.isNotEmpty()) {
                        item(key = "header.shells") {
                            HomeSectionHeader(title = "Terminals", count = shells.size)
                        }
                        items(shells, key = { "shell:${it.id}" }) { shell ->
                            val shellTarget = if (canUseNativeTerminal) shell.nativeTerminalTarget else null
                            HomeSessionRow(
                                session = shell,
                                isSelected = shellTarget != null && selectedTarget?.id == shellTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                onTap = {
                                    if (shellTarget != null) {
                                        onSelectTarget(shellTarget)
                                    } else {
                                        onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinSession(shell, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onRequestStop = { confirmingStopSession = shell },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                },
                                onOpenTerminal = {
                                    if (shellTarget != null) {
                                        onSelectTarget(shellTarget)
                                    } else {
                                        onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(shell.hashRoute) },
                                onViewDiff = { shell.diffViewerRequest?.let(onOpenDiffViewer) },
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        cb(
                                            FileBrowserOpenRequest.forSession(
                                                sessionId = shell.sessionId,
                                                hostId = shell.hostId,
                                                title = shell.title.ifBlank { shell.agentDisplayName },
                                                cwd = shell.cwd.ifBlank { null },
                                                transport = DiffViewerSessionTransport.TERMINAL,
                                            ),
                                        )
                                    }
                                },
                            )
                        }
                    }

                    // 6. Notes Vaults
                    if (vaults.isNotEmpty()) {
                        item(key = "header.vaults") {
                            HomeSectionHeader(title = "Notes Vaults", count = vaults.size)
                        }
                        items(vaults, key = { "vault:${it.id}" }) { vault ->
                            val vaultTarget = FastPathTargetSelection.NotesVault(
                                vaultId = vault.vaultId,
                                hostId = vault.hostId,
                                name = vault.name,
                            )
                            HomeVaultRow(
                                vault = vault,
                                isSelected = selectedTarget?.id == vaultTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                canOpenNativeReader = notesStore != null && captureQueueCoordinator != null,
                                onTap = {
                                    if (notesStore != null && captureQueueCoordinator != null) {
                                        onSelectTarget(vaultTarget)
                                    } else {
                                        onOpenWebViewRoute(vault.hashRoute, WebViewHandoffReason.NOTES)
                                    }
                                },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(vault.hashRoute, WebViewHandoffReason.NOTES)
                                },
                                onStartFlashcardStudy = onStartFlashcardStudy?.let { cb ->
                                    { cb(vault.vaultId, vault.name, vault.hostId, null) }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(vault.hashRoute) },
                            )
                        }
                    }

                    // 7. Projects
                    if (projects.isNotEmpty()) {
                        item(key = "header.projects") {
                            HomeSectionHeader(title = "Projects", count = projects.size)
                        }
                        items(projects, key = { "proj:${it.id}" }) { project ->
                            HomeProjectRow(
                                project = project,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                isLocked = isLocked,
                                useNativeTerminal = canUseNativeTerminal,
                                onOpenChatTarget = { target -> onSelectTarget(target) },
                                onOpenWebRoute = { route, reason -> onOpenWebViewRoute(route, reason) },
                                onOpenAdjacent = onOpenAdjacentWindow,
                                onViewDiff = onOpenDiffViewer,
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        cb(projectFileBrowserRequest(project))
                                    }
                                },
                            )
                        }
                    }

                    if (homeState.isEffectivelyEmpty && vaults.isEmpty() && !homeState.isLoading) {
                        item(key = "home.empty") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 36.dp, horizontal = 16.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = if (homeState.searchQuery.isNotBlank()) {
                                        "No matching sessions, chats, or projects."
                                    } else {
                                        "No active sessions or chats yet."
                                    },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.TextDim,
                                )
                                OutlinedButton(
                                    onClick = {
                                        onOpenWebViewRoute(
                                            FastPathRouteBuilder.composeHash(hostId = homeState.selectedHostId),
                                            WebViewHandoffReason.COMPOSE,
                                        )
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                ) {
                                    Text("Start New Session in Full View")
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- Right Detail Pane (Dual-Pane Tablet / Unfolded Fold) ----
        if (isDualPane) {
            VerticalDivider(color = PocketColors.Border)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    .testTag("fastpath.home.detailPane"),
            ) {
                if (selectedTarget != null) {
                    if (selectedTarget is FastPathTargetSelection.TerminalSession &&
                        terminalStore != null &&
                        macroStore != null &&
                        keepAwakeManager != null
                    ) {
                        NativeTerminalScreen(
                            terminalStore = terminalStore,
                            macroStore = macroStore,
                            keepAwakeManager = keepAwakeManager,
                            profile = profile,
                            sessionId = selectedTarget.sessionId,
                            hostId = selectedTarget.hostId,
                            initialTitle = selectedTarget.title,
                            agentDisplayName = selectedTarget.agentDisplayName,
                            cwd = selectedTarget.cwd,
                            isLive = selectedTarget.isLive,
                            adopted = selectedTarget.adopted,
                            skipPermissionsEnabled = selectedTarget.skipPermissionsEnabled,
                            layoutProfile = layoutProfile,
                            isLocked = isLocked,
                            showBackButton = false,
                            showSummarizeAction = showSummarizeAction,
                            tabletopNav = tabletopNav,
                            onBack = { onSelectTarget(null) },
                            onOpenWebFallback = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.TERMINAL) },
                            onOpenDiffViewer = onOpenDiffViewer,
                            onOpenFileBrowser = onOpenFileBrowser,
                            onOpenMacroEditor = { onOpenMacroEditor?.invoke() },
                            onShareRouteQr = onShareHashRouteQr,
                            onSummarizeTerminalLog = onSummarizeTerminalLog,
                            onShowToast = { toast -> onShowToast?.invoke(toast) },
                            onSessionStopped = {
                                onSelectTarget(null)
                                scope.launch { homeStore.refresh(profile = profile) }
                            },
                            onHaptic = onHaptic,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else if (selectedTarget is FastPathTargetSelection.NotesVault &&
                        notesStore != null &&
                        captureQueueCoordinator != null
                    ) {
                        NativeNotesBrowserScreen(
                            notesStore = notesStore,
                            captureQueueCoordinator = captureQueueCoordinator,
                            profile = profile,
                            vaultId = selectedTarget.vaultId,
                            vaultName = selectedTarget.name,
                            hostId = selectedTarget.hostId,
                            initialNotePath = selectedTarget.initialNotePath,
                            isOnline = isOnline,
                            isLocked = isLocked,
                            showBackButton = false,
                            audioFocusManager = audioFocusManager,
                            onBack = { onSelectTarget(null) },
                            onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.NOTES) },
                            onStartFlashcardStudy = { vId, vName, hId, fPath ->
                                onStartFlashcardStudy?.invoke(vId, vName, hId, fPath)
                            },
                            onShareRouteQr = onShareHashRouteQr,
                            showSummarizeAction = showSummarizeAction,
                            onSummarizeNote = onSummarizeNote,
                            onHaptic = onHaptic,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        NativeChatScreen(
                            activity = activity,
                            chatStore = chatStore,
                            target = selectedTarget,
                            profile = profile,
                            isLocked = isLocked,
                            showBackButton = false,
                            audioFocusManager = audioFocusManager,
                            onBack = { onSelectTarget(null) },
                            onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                            onOpenDiffViewer = onOpenDiffViewer,
                            onOpenFileBrowser = onOpenFileBrowser,
                            onOpenVoiceMode = onOpenVoiceMode,
                            onRequestLiveTextOcr = onRequestLiveTextOcrForComposer,
                            onShareRouteQr = onShareRouteQr?.let { cb -> { cb(selectedTarget) } },
                            onHaptic = onHaptic,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                } else {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        PocketAgentBrandMark(size = 56.dp)
                        Spacer(Modifier.height(14.dp))
                        Text(
                            text = "Native Fast-Path Ready",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = "Select a Coding Agent, Pocket Agent chat, or Notes vault on the left for instant 120 Hz reading and streaming, or open a terminal / full editor in pre-warmed WebView.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                        if (onOpenOpsConsole != null) {
                            Spacer(Modifier.height(14.dp))
                            OutlinedButton(
                                onClick = {
                                    if (!isLocked) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        onOpenOpsConsole(NativeOpsConsoleTab.CRON, homeState.selectedHostId)
                                    }
                                },
                                enabled = !isLocked,
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier.testTag("fastpath.home.detailOpsConsoleButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Schedule,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text("Ops Console", color = PocketColors.Text)
                            }
                        }
                    }
                }
            }
        }
    }

    // Per-Hub-host Safety Color Tag picker dialog
    val colorTarget = editingHostColor
    if (colorTarget != null && onSetHostColorTag != null && !isLocked) {
        HostColorTagPickerDialog(
            hostLabel = colorTarget.label,
            currentTag = profile.hostColorTags[colorTarget.id],
            serverFallbackTag = profile.colorTag,
            onSelect = { tag ->
                onSetHostColorTag(colorTarget.id, tag)
                onHaptic(NativeHapticStyle.SELECTION)
            },
            onDismiss = { editingHostColor = null },
        )
    }

    // Explicit Stop Session confirmation dialog
    val stopTarget = confirmingStopSession
    if (stopTarget != null) {
        AlertDialog(
            onDismissRequest = { confirmingStopSession = null },
            title = { Text("Stop Session?") },
            text = {
                Text("Terminate \"${stopTarget.displayTitle}\"? Running commands in this session will stop.")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingStopSession = null
                        scope.launch {
                            homeStore.stopSession(stopTarget, profile)
                            if (selectedTarget?.id == stopTarget.nativeChatTarget?.id) {
                                onSelectTarget(null)
                            }
                        }
                        onHaptic(NativeHapticStyle.WARNING)
                    },
                    modifier = Modifier.testTag("fastpath.home.confirmStopButton"),
                ) {
                    Text("Stop Session", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingStopSession = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun HomeSectionHeader(
    title: String,
    count: Int,
    accentColor: Color = PocketColors.TextDim,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 6.dp, bottom = 2.dp, start = 4.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = accentColor,
        )
        Text(
            text = count.toString(),
            style = MaterialTheme.typography.labelSmall,
            color = accentColor,
        )
    }
}

@Composable
private fun HomePendingApprovalRow(
    item: FleetPendingApprovalItem,
    colorBadge: HostColorBadgeInfo? = null,
    isBusy: Boolean,
    onOpenNativeChat: () -> Unit,
    onOpenFullView: () -> Unit,
    onDecide: (allow: Boolean) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.5.dp, PocketColors.Warn),
        onClick = onOpenNativeChat,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.approval.${item.id}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = null,
                    tint = PocketColors.Warn,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = item.title,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(
                                badge = colorBadge,
                                isDarkSurface = false,
                                compact = true,
                            )
                        }
                    }
                    val meta = buildList {
                        add(item.subtitle)
                        item.toolName?.let { add(it) }
                        item.hostLabel?.let { add(it) }
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            val inputPrev = item.inputPreview
            if (!inputPrev.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 160.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(PocketColors.Console)
                        .verticalScroll(rememberScrollState())
                        .padding(8.dp),
                ) {
                    Text(
                        text = inputPrev,
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.ConsoleText,
                    )
                }
            }

            if (!item.allowsInlineApproval) {
                val inspectReason = when {
                    !item.isPreviewLoaded ->
                        "Open chat or Full View to inspect command before allowing."
                    item.hasQuestions ->
                        "Interactive prompt — tap Inspect to answer in Full View."
                    item.isInputTruncated ->
                        "Command was truncated (${item.inputTotalChars ?: 0} chars) — tap Inspect to review in Full View before allowing."
                    !item.fitsHomeInlinePreview ->
                        "Command is too long for quick Home approval — tap Inspect to review in full before allowing."
                    else ->
                        "Tap Inspect to review this approval before allowing."
                }
                Text(
                    text = inspectReason,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Warn,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (item.canDecideDirectly) {
                    OutlinedButton(
                        enabled = !isBusy,
                        onClick = { onDecide(false) },
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Danger),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("fastpath.home.approval.deny.${item.sessionId}"),
                    ) {
                        Text("Deny", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                    }
                }
                if (item.allowsInlineApproval) {
                    Button(
                        enabled = !isBusy,
                        onClick = { onDecide(true) },
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Ok),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("fastpath.home.approval.allow.${item.sessionId}"),
                    ) {
                        Text("Allow", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                } else {
                    Button(
                        onClick = onOpenFullView,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("Inspect", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@Composable
private fun HomeHostRow(
    host: FleetHostItem,
    colorBadge: HostColorBadgeInfo? = null,
    isSelected: Boolean,
    onSelect: () -> Unit,
    onEditColorTag: (() -> Unit)? = null,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (isSelected) PocketColors.Accent.copy(alpha = 0.08f) else PocketColors.Elevated,
        border = BorderStroke(1.dp, if (isSelected) PocketColors.Accent else PocketColors.Border),
        onClick = onSelect,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.host.${host.id}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Computer,
                contentDescription = null,
                tint = if (host.online) PocketColors.Accent else PocketColors.TextDim,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = host.label,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (colorBadge != null) {
                        HostColorBadgePill(
                            badge = colorBadge,
                            isDarkSurface = false,
                            compact = true,
                        )
                    }
                }
                val sub = buildList {
                    add(if (host.online) "Online" else "Offline")
                    host.version?.let { add("v$it") }
                    if (host.safeRunningCount > 0) add("${host.safeRunningCount} running")
                    if (host.safePendingApprovalsCount > 0) add("${host.safePendingApprovalsCount} approvals")
                }.joinToString(" · ")
                Text(
                    text = sub,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (onEditColorTag != null) {
                IconButton(
                    onClick = onEditColorTag,
                    modifier = Modifier
                        .size(30.dp)
                        .testTag("fastpath.home.hostColor.${host.id}"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Palette,
                        contentDescription = "Set safety color tag for ${host.label}",
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
            if (isSelected) {
                Icon(
                    imageVector = Icons.Rounded.Check,
                    contentDescription = "Selected host",
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun HomeSessionRow(
    session: FleetSessionItem,
    isSelected: Boolean,
    supportsMultiWindow: Boolean,
    onTap: () -> Unit,
    onTogglePin: () -> Unit,
    onRequestStop: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onOpenTerminal: () -> Unit,
    onOpenAdjacent: () -> Unit,
    onViewDiff: () -> Unit,
    onBrowseFiles: (() -> Unit)? = null,
) {
    var menuExpanded by remember { mutableStateOf(false) }

    val swipeState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    onTogglePin()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    if (session.isLive) {
                        onRequestStop()
                    } else {
                        onOpenTerminal()
                    }
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = swipeState,
        backgroundContent = {
            if (swipeState.dismissDirection == SwipeToDismissBoxValue.Settled) {
                Spacer(Modifier.fillMaxSize())
            } else {
                val isStart = swipeState.dismissDirection == SwipeToDismissBoxValue.StartToEnd
                val bg = if (isStart) {
                    Color(0xFFE5F0FF)
                } else if (session.isLive) {
                    Color(0xFFFDECEB)
                } else {
                    PocketColors.Elevated
                }
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(bg)
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (isStart) Arrangement.Start else Arrangement.End,
                ) {
                    if (isStart) {
                        Icon(Icons.Rounded.PushPin, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(if (session.pinned) "Unpin" else "Pin", color = PocketColors.Accent, style = MaterialTheme.typography.labelMedium)
                    } else {
                        Text(
                            if (session.isLive) "Stop" else "Terminal",
                            color = if (session.isLive) PocketColors.Danger else PocketColors.Text,
                            style = MaterialTheme.typography.labelMedium,
                        )
                        Spacer(Modifier.width(6.dp))
                        Icon(
                            if (session.isLive) Icons.Rounded.Stop else Icons.Rounded.Terminal,
                            contentDescription = null,
                            tint = if (session.isLive) PocketColors.Danger else PocketColors.Text,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        },
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = if (isSelected) Color(0xFFEEF4FF) else PocketColors.Background,
            border = BorderStroke(1.dp, if (isSelected) PocketColors.Accent else PocketColors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    onClick = onTap,
                    onLongClick = { menuExpanded = true },
                )
                .testTag("fastpath.home.session.${session.sessionId}"),
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val icon: ImageVector = if (session.isTerminal) Icons.Rounded.Terminal else Icons.Rounded.Code
                val dotColor = when {
                    session.effectiveAwaitingApproval -> PocketColors.Warn
                    session.isBusy -> PocketColors.Accent
                    session.isLive -> PocketColors.Ok
                    else -> PocketColors.TextDim
                }
                Box(contentAlignment = Alignment.BottomEnd) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = PocketColors.Text,
                        modifier = Modifier.size(20.dp),
                    )
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .background(dotColor, CircleShape),
                    )
                }
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (session.pinned) {
                            Icon(
                                imageVector = Icons.Rounded.PushPin,
                                contentDescription = "Pinned",
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                        Text(
                            text = session.displayTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = if (session.unread || isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val meta = buildList {
                        add(session.agentDisplayName)
                        if (session.workspaceLabel.isNotBlank()) add(session.workspaceLabel)
                        if (session.isBusy) add("Running")
                        else if (session.effectiveAwaitingApproval) add("Approval needed")
                        else if (session.isLive) add("Live")
                        else add(session.status)
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box {
                    IconButton(
                        onClick = { menuExpanded = true },
                        modifier = Modifier
                            .size(34.dp)
                            .testTag("fastpath.home.sessionMenu.${session.sessionId}"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreVert,
                            contentDescription = "Session options",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        if (!session.isTerminal) {
                            DropdownMenuItem(
                                text = { Text("Open Native Chat") },
                                onClick = {
                                    menuExpanded = false
                                    onTap()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                            text = { Text("Open Full Web View") },
                            onClick = {
                                menuExpanded = false
                                onOpenFullWeb()
                            },
                        )
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.Terminal, contentDescription = null) },
                            text = { Text("Open in Terminal") },
                            onClick = {
                                menuExpanded = false
                                onOpenTerminal()
                            },
                        )
                        if (supportsMultiWindow) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                                text = { Text("Open Adjacent Multi-Window") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenAdjacent()
                                },
                            )
                        }
                        if (onBrowseFiles != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.FolderOpen, contentDescription = null) },
                                text = { Text("Browse Workspace Files") },
                                onClick = {
                                    menuExpanded = false
                                    onBrowseFiles()
                                },
                            )
                        }
                        if (session.diffViewerRequest != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null) },
                                text = { Text("View Diff") },
                                onClick = {
                                    menuExpanded = false
                                    onViewDiff()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null) },
                            text = { Text(if (session.pinned) "Unpin" else "Pin") },
                            onClick = {
                                menuExpanded = false
                                onTogglePin()
                            },
                        )
                        if (session.isLive) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Stop, contentDescription = null, tint = PocketColors.Danger) },
                                text = { Text("Stop Session", color = PocketColors.Danger) },
                                onClick = {
                                    menuExpanded = false
                                    onRequestStop()
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun HomePlannerChatRow(
    chat: FleetPlannerChatItem,
    isSelected: Boolean,
    supportsMultiWindow: Boolean,
    onTap: () -> Unit,
    onTogglePin: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onOpenAdjacent: () -> Unit,
    onViewDiff: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }

    val swipeState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    onTogglePin()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    onOpenFullWeb()
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = swipeState,
        backgroundContent = {
            if (swipeState.dismissDirection == SwipeToDismissBoxValue.Settled) {
                Spacer(Modifier.fillMaxSize())
            } else {
                val isStart = swipeState.dismissDirection == SwipeToDismissBoxValue.StartToEnd
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(Color(0xFFE5F0FF))
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (isStart) Arrangement.Start else Arrangement.End,
                ) {
                    Text(
                        if (isStart) (if (chat.pinned) "Unpin" else "Pin") else "Full View",
                        color = PocketColors.Accent,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        },
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = if (isSelected) Color(0xFFEEF4FF) else PocketColors.Background,
            border = BorderStroke(1.dp, if (isSelected) PocketColors.Accent else PocketColors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    onClick = onTap,
                    onLongClick = { menuExpanded = true },
                )
                .testTag("fastpath.home.planner.${chat.chatId}"),
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.AutoAwesome,
                    contentDescription = null,
                    tint = if (chat.awaitingApproval) PocketColors.Warn else PocketColors.Accent,
                    modifier = Modifier.size(20.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (chat.pinned) {
                            Icon(
                                imageVector = Icons.Rounded.PushPin,
                                contentDescription = "Pinned",
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                        Text(
                            text = chat.displayTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = if (chat.unread || isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val sub = buildList {
                        add(chat.workspaceName)
                        if (chat.awaitingApproval) add("Approval needed")
                        else if (chat.isBusy) add("Thinking…")
                    }.joinToString(" · ")
                    Text(
                        text = sub,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box {
                    IconButton(
                        onClick = { menuExpanded = true },
                        modifier = Modifier.size(34.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreVert,
                            contentDescription = "Pocket Agent options",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text("Open Native Chat") },
                            onClick = {
                                menuExpanded = false
                                onTap()
                            },
                        )
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                            text = { Text("Open Full Web View") },
                            onClick = {
                                menuExpanded = false
                                onOpenFullWeb()
                            },
                        )
                        if (supportsMultiWindow) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                                text = { Text("Open Adjacent Multi-Window") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenAdjacent()
                                },
                            )
                        }
                        if (chat.diffViewerRequest != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null) },
                                text = { Text("View Artifacts") },
                                onClick = {
                                    menuExpanded = false
                                    onViewDiff()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null) },
                            text = { Text(if (chat.pinned) "Unpin" else "Pin") },
                            onClick = {
                                menuExpanded = false
                                onTogglePin()
                            },
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HomeVaultRow(
    vault: FleetVaultItem,
    isSelected: Boolean = false,
    supportsMultiWindow: Boolean,
    canOpenNativeReader: Boolean = true,
    onTap: () -> Unit,
    onOpenFullWeb: () -> Unit = onTap,
    onStartFlashcardStudy: (() -> Unit)? = null,
    onOpenAdjacent: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (isSelected) PocketColors.Accent.copy(alpha = 0.10f) else PocketColors.Background,
        border = BorderStroke(
            1.dp,
            if (isSelected) PocketColors.Accent.copy(alpha = 0.55f) else PocketColors.Border,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(
                onClick = onTap,
                onLongClick = { menuExpanded = true },
            )
            .testTag("fastpath.home.vault.${vault.vaultId}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                contentDescription = null,
                tint = PocketColors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = vault.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (isSelected) PocketColors.Accent else PocketColors.Text,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = if (canOpenNativeReader) "Reader" else "Notes / Ink",
                style = MaterialTheme.typography.labelSmall,
                color = if (isSelected) PocketColors.Accent else PocketColors.TextDim,
            )
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = PocketColors.TextDim,
                modifier = Modifier.size(18.dp),
            )
            DropdownMenu(
                expanded = menuExpanded,
                onDismissRequest = { menuExpanded = false },
            ) {
                if (canOpenNativeReader) {
                    DropdownMenuItem(
                        text = { Text("Open Native Notes Reader") },
                        onClick = {
                            menuExpanded = false
                            onTap()
                        },
                    )
                }
                if (onStartFlashcardStudy != null) {
                    DropdownMenuItem(
                        text = { Text("Flashcard Study Mode") },
                        onClick = {
                            menuExpanded = false
                            onStartFlashcardStudy()
                        },
                    )
                }
                DropdownMenuItem(
                    text = { Text("Open Full Editor / Ink") },
                    onClick = {
                        menuExpanded = false
                        onOpenFullWeb()
                    },
                )
                if (supportsMultiWindow) {
                    DropdownMenuItem(
                        text = { Text("Open Adjacent Multi-Window") },
                        onClick = {
                            menuExpanded = false
                            onOpenAdjacent()
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun HomeProjectRow(
    project: FleetProjectItem,
    supportsMultiWindow: Boolean,
    isLocked: Boolean = false,
    useNativeTerminal: Boolean = false,
    onOpenChatTarget: (FastPathTargetSelection) -> Unit,
    onOpenWebRoute: (String, WebViewHandoffReason) -> Unit,
    onOpenAdjacent: (String) -> Unit,
    onViewDiff: (DiffViewerOpenRequest) -> Unit,
    onBrowseFiles: (() -> Unit)? = null,
) {
    var expanded by remember(project.id) { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated.copy(alpha = 0.6f),
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.project.${project.name}"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .combinedClickable(
                        onClick = {
                            if (project.chats.isNotEmpty()) {
                                expanded = !expanded
                            } else {
                                onOpenWebRoute(project.composeHashRoute, WebViewHandoffReason.COMPOSE)
                            }
                        },
                        onLongClick = {
                            onOpenWebRoute(project.composeHashRoute, WebViewHandoffReason.COMPOSE)
                        },
                    )
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Folder,
                    contentDescription = null,
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = project.name,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val meta = buildList {
                        project.gitBranch?.takeIf { it.isNotBlank() }?.let { add(it) }
                        if (project.liveChatCount > 0) add("${project.liveChatCount} live")
                        if (project.totalChatCount > 0) add("${project.totalChatCount} chats")
                    }.joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Text(
                            text = meta,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (onBrowseFiles != null && project.cwd.isNotBlank()) {
                    IconButton(
                        onClick = onBrowseFiles,
                        enabled = !isLocked,
                        modifier = Modifier
                            .size(32.dp)
                            .testTag("fastpath.home.project.files.${project.name}")
                            .semantics { contentDescription = "Browse files in ${project.name}" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.FolderOpen,
                            contentDescription = "Browse files",
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                Icon(
                    imageVector = Icons.Rounded.ChevronRight,
                    contentDescription = null,
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }

            if (expanded && project.chats.isNotEmpty()) {
                HorizontalDivider(color = PocketColors.Border)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PocketColors.Background)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    project.chats.take(6).forEach { chat ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .combinedClickable(
                                    onClick = {
                                        val nativeTarget = chat.nativeChatTarget
                                            ?: if (useNativeTerminal) chat.nativeTerminalTarget else null
                                        if (nativeTarget != null) {
                                            onOpenChatTarget(nativeTarget)
                                        } else {
                                            onOpenWebRoute(chat.hashRoute, WebViewHandoffReason.TERMINAL)
                                        }
                                    },
                                    onLongClick = {
                                        val diff = chat.diffViewerRequest
                                        if (diff != null) {
                                            onViewDiff(diff)
                                        } else if (supportsMultiWindow) {
                                            onOpenAdjacent(chat.hashRoute)
                                        }
                                    },
                                )
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(6.dp)
                                    .background(
                                        if (chat.isLive) PocketColors.Ok else PocketColors.TextDim,
                                        CircleShape,
                                    ),
                            )
                            Text(
                                text = chat.title,
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = chat.agentDisplayName,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun projectFileBrowserRequest(project: FleetProjectItem): FileBrowserOpenRequest {
    val linked = project.chats.firstOrNull { it.isLive && !it.isTerminal && !it.sessionId.isNullOrBlank() }
        ?: project.chats.firstOrNull { it.isLive && !it.sessionId.isNullOrBlank() }
        ?: project.worktrees.asSequence()
            .flatMap { it.chats.asSequence() }
            .firstOrNull { it.isLive && !it.isTerminal && !it.sessionId.isNullOrBlank() }
    val transport = when {
        linked == null -> null
        linked.isTerminal -> DiffViewerSessionTransport.TERMINAL
        else -> DiffViewerSessionTransport.STRUCTURED
    }
    return FileBrowserOpenRequest.forWorkspace(
        cwd = project.cwd,
        hostId = project.hostId,
        name = project.name,
        askAgentSessionId = linked?.sessionId,
        askAgentTransport = transport,
    )
}
