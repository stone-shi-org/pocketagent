package com.shifamily.pocketagent.ui.tablet

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Label
import androidx.compose.material.icons.automirrored.rounded.ManageSearch
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.KeyboardCommandKey
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.MonitorHeart
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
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
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetAutoApproveDisclosure
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.FleetPlannerChatItem
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.FleetSessionRowFormatter
import com.shifamily.pocketagent.core.FleetVaultItem
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeVaultTreeBuilder
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TabletSidebarAttentionRow
import com.shifamily.pocketagent.core.TabletSidebarAttentionToolKind
import com.shifamily.pocketagent.core.TabletSidebarChat
import com.shifamily.pocketagent.core.TabletSidebarDotTone
import com.shifamily.pocketagent.core.TabletSidebarModel
import com.shifamily.pocketagent.core.TabletSidebarProjectLine
import com.shifamily.pocketagent.core.TabletSidebarRowFormatter
import com.shifamily.pocketagent.core.TabletSidebarTopSummary
import com.shifamily.pocketagent.core.TabletSidebarTrailingDot
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.partitionPlannerChats
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.chrome.HostColorTagPickerDialog
import com.shifamily.pocketagent.ui.chrome.NativeChatStatusDot
import com.shifamily.pocketagent.ui.chrome.pocketSecondaryClick
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.launch

/** Immutable callback bundle for [TabletWideSidebar] & row helpers (keeps Compose lambdas compact). */
@Immutable
data class TabletWideSidebarCallbacks(
    val onToggleSidebar: () -> Unit,
    val onSelectTarget: (FastPathTargetSelection) -> Unit,
    val onOpenTargetInNewTab: (FastPathTargetSelection) -> Unit = onSelectTarget,
    val onOpenAttentionInbox: (AttentionInboxSection?) -> Unit,
    val onOpenActivity: () -> Unit,
    val onOpenWebRoute: (String, WebViewHandoffReason) -> Unit,
    val onOpenInNewWindow: (String) -> Unit,
    val onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    val onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    val onOpenBrowser: (NativeBrowserOpenRequest) -> Unit,
    val onOpenWorktreeManager: (String?, String?) -> Unit,
    val onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Unit,
    val onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Unit,
    val onOpenServerSwitcher: () -> Unit,
    val onOpenCommandPalette: () -> Unit,
    val onOpenGlobalSearch: (String?) -> Unit,
    val onOpenOfflineReader: () -> Unit,
    val onOpenFleetAdmin: (String?) -> Unit,
    val onStartFlashcardStudy: (String, String, String?, String?) -> Unit,
    val onOpenImportTriage: (String, String, String?) -> Unit,
    val onTogglePinSession: (FleetSessionItem) -> Unit,
    val onTogglePinPlannerChat: (FleetPlannerChatItem) -> Unit,
    val onRequestStopSession: (FleetSessionItem) -> Unit,
    val onRequestReattachSession: ((FleetSessionItem) -> Unit)? = null,
    val onRequestDiscardNoteDraft: () -> Unit,
    val onResumeUnsavedNoteDraft: (String, String?, String, String) -> Unit,
    val onSetHostColorTag: (String, HostColorTag?) -> Unit,
    val onSelectHost: (String) -> Unit,
    val onRefreshAll: () -> Unit,
    val onHaptic: (NativeHapticStyle) -> Unit,
)

/** Transient sidebar tree expand/collapse & pagination state (never clears the open target). */
@Immutable
data class TabletWideSidebarTreeState(
    val collapsedProjectIds: Set<String>,
    val showAllChatsProjectIds: Set<String>,
    val showsAllProjects: Boolean,
    val isScheduledChatsExpanded: Boolean,
    val isDocWorkspacesExpanded: Boolean,
    val onToggleProjectCollapsed: (String) -> Unit,
    val onExpandProjectChats: (String) -> Unit,
    val onShowAllProjects: () -> Unit,
    val onToggleScheduledChats: () -> Unit,
    val onToggleDocWorkspaces: () -> Unit,
)

private enum class TabletSidebarSection {
    POCKET_AGENTS,
    SHELL,
    NOTES,
    PROJECTS,
}

/**
 * Quiet Mac-style wide sidebar (`PA-452`, mirroring iOS `IPadWideSidebarView`):
 * - Pinned top: Hide Sidebar button, Host Picker dropdown, capsule Search field.
 * - Scrollable list: Inbox, Activity (`N running`), conditional attention-only tool rows,
 *   **Pocket Agents** (with Scheduled & Document Workspaces), **Shell**, **Notes**,
 *   **Projects** (`TabletSidebarModel.projectLines` with worktrees & 5-item pagination).
 * - Pinned bottom: [TabletSidebarUsageFooter].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TabletWideSidebar(
    profile: ServerProfile,
    homeStore: NativeHomeStore,
    activeChatSessionMetadata: com.shifamily.pocketagent.core.NativeChatSessionMetadata? = null,
    activeChatPlannerMetadata: com.shifamily.pocketagent.core.NativeChatPlannerMetadata? = null,
    activeChatObservedSpend: com.shifamily.pocketagent.core.NativeUsageSpendBreakdown? = null,
    noteEditorStore: NativeNoteEditorStore,
    docWorkspacesStore: NativeDocWorkspacesStore,
    usageStore: NativeUsageStore,
    attentionInboxStore: AttentionInboxStore,
    offlineNotesState: OfflineNotesUiState,
    selectedTarget: FastPathTargetSelection?,
    isShowingMissionControl: Boolean,
    isShowingFullWeb: Boolean,
    useNativeTerminal: Boolean,
    isOnline: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    reducedMotion: Boolean,
    treeState: TabletWideSidebarTreeState,
    callbacks: TabletWideSidebarCallbacks,
    onSearchFocusChanged: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val homeState by homeStore.state.collectAsState()
    val editorState by noteEditorStore.state.collectAsState()
    val docsState by docWorkspacesStore.state.collectAsState()
    val inboxState by attentionInboxStore.state.collectAsState()
    val scope = rememberCoroutineScope()

    var collapsedSections by remember { mutableStateOf(emptySet<TabletSidebarSection>()) }
    var editingColorHost by remember { mutableStateOf<FleetHostItem?>(null) }

    val topSummary = remember(
        isLocked,
        profile.kind,
        homeState.hosts,
        homeState.selectedHostId,
        homeState.sessions,
        homeState.plannerChats,
        homeState.pendingApprovals,
        homeState.browsers,
        inboxState.approvals,
        inboxState.browserHelps,
        inboxState.ciFailures,
        inboxState.dueReviews,
        inboxState.digest,
        isOnline,
        offlineNotesState,
    ) {
        val homeToolApprovals = homeState.pendingApprovals.count { it.browserId == null }
        val homeBrowserHelpCount = maxOf(
            homeState.browsers.sumOf { it.safePendingHelp },
            homeState.pendingApprovals.count { it.browserId != null },
        )
        TabletSidebarTopSummary.build(
            isLocked = isLocked,
            isHub = profile.kind == ServerKind.HUB,
            hosts = homeState.hosts,
            selectedHostId = homeState.selectedHostId,
            sessions = homeState.sessions,
            plannerChats = homeState.plannerChats,
            homePendingApprovalsCount = homeToolApprovals,
            inboxApprovalsCount = inboxState.approvals.size,
            inboxBrowserHelpsCount = inboxState.browserHelps.size,
            homeBrowsersPendingHelpCount = homeBrowserHelpCount,
            failedCiCount = inboxState.ciFailures.size,
            dueReviewsCount = inboxState.dueReviews.size,
            uncheckedDigestCount = inboxState.digest?.uncheckedCount ?: 0,
            isOnline = isOnline,
            isOfflineReaderEnabled = offlineNotesState.isEnabled,
            offlineCachedNoteCount = offlineNotesState.stats.noteCount,
            offlinePendingMasteryCount = offlineNotesState.pendingMasteryCount,
            offlineConflictMasteryCount = offlineNotesState.conflictMasteryCount,
        )
    }

    val pendingPlannerApprovalKeys = remember(homeState.pendingApprovals) {
        homeState.pendingApprovals
            .filter { it.agentKind == NativeApprovalAgentKind.POCKET }
            .mapTo(HashSet()) { "${it.hostId ?: "local"}:${it.sessionId}" }
    }
    val pendingPlannerApprovalChatIds = remember(homeState.pendingApprovals) {
        homeState.pendingApprovals
            .filter { it.agentKind == NativeApprovalAgentKind.POCKET }
            .mapTo(HashSet()) { it.sessionId }
    }

    val projectSessions = remember(isLocked, homeState.sessions, homeState.shells) {
        if (isLocked) emptyList() else homeState.sessions + homeState.shells.filterNot(TabletSidebarModel::isShell)
    }
    val shellRows = remember(homeState.filteredShells) {
        homeState.filteredShells.filter(TabletSidebarModel::isShell)
    }
    val effectiveVaults = remember(
        isLocked,
        homeState.filteredVaults,
        homeState.searchQuery,
        offlineNotesState.isEnabled,
        offlineNotesState.cachedNotes,
    ) {
        if (isLocked) {
            emptyList()
        } else if (homeState.filteredVaults.isNotEmpty()) {
            homeState.filteredVaults
        } else if (offlineNotesState.isEnabled) {
            val synthetic = NativeVaultTreeBuilder.syntheticFleetVaults(offlineNotesState.cachedNotes)
            val q = homeState.searchQuery.trim().lowercase()
            if (q.isEmpty()) synthetic else synthetic.filter { it.name.lowercase().contains(q) }
        } else {
            emptyList()
        }
    }
    val filteredDocWorkspaces = remember(docsState, homeState.searchQuery) {
        docsState.filteredWorkspaces(homeState.searchQuery)
    }
    val plannerPartition = remember(homeState.filteredPlannerChats, homeState.plannerChats) {
        partitionPlannerChats(
            visible = homeState.filteredPlannerChats,
            all = homeState.plannerChats,
        )
    }
    val projectLines = remember(
        isLocked,
        homeState.projects,
        projectSessions,
        homeState.searchQuery,
        treeState.collapsedProjectIds,
        treeState.showAllChatsProjectIds,
        treeState.showsAllProjects,
    ) {
        if (isLocked) {
            emptyList()
        } else {
            TabletSidebarModel.projectLines(
                projects = homeState.projects,
                sessions = projectSessions,
                searchQuery = homeState.searchQuery,
                collapsedProjectIds = treeState.collapsedProjectIds,
                showAllChatsProjectIds = treeState.showAllChatsProjectIds,
                showAllProjects = treeState.showsAllProjects,
            )
        }
    }

    val plannerAutoApproveMode = remember(homeState.filteredPlannerChats) {
        FleetSessionRowFormatter.autoApproveDisclosure(
            homeState.filteredPlannerChats.map { it.skipToolApprovalsEnabled },
        )
    }
    val shellAutoApproveMode = remember(shellRows) {
        FleetSessionRowFormatter.autoApproveDisclosure(shellRows.map { it.skipPermissionsEnabled })
    }
    val projectSessionAutoApproveMode = remember(projectSessions) {
        FleetSessionRowFormatter.autoApproveDisclosure(projectSessions.map { it.skipPermissionsEnabled })
    }

    val openChatUsageContext = remember(
        isLocked,
        selectedTarget,
        activeChatSessionMetadata,
        activeChatPlannerMetadata,
        homeState.sessions,
        homeState.shells,
        homeState.plannerChats,
    ) {
        resolveOpenChatUsageContext(
            isLocked = isLocked,
            selectedTarget = selectedTarget,
            sessionMetadata = activeChatSessionMetadata,
            plannerMetadata = activeChatPlannerMetadata,
            sessions = homeState.sessions,
            shells = homeState.shells,
            plannerChats = homeState.plannerChats,
        )
    }

    val shape = RoundedCornerShape(TabletWideLayoutPolicy.SIDEBAR_CORNER_RADIUS_DP.dp)
    val isEmptyContent = homeState.filteredPlannerChats.isEmpty() &&
        filteredDocWorkspaces.isEmpty() &&
        shellRows.isEmpty() &&
        effectiveVaults.isEmpty() &&
        projectLines.isEmpty()

    fun toggleSection(section: TabletSidebarSection) {
        callbacks.onHaptic(NativeHapticStyle.SELECTION)
        collapsedSections = if (section in collapsedSections) {
            collapsedSections - section
        } else {
            collapsedSections + section
        }
    }

    Surface(
        shape = shape,
        color = colors.SidebarSurface,
        border = BorderStroke(1.dp, colors.Border),
        shadowElevation = if (colors.isDark) 10.dp else 6.dp,
        modifier = modifier
            .fillMaxHeight()
            .testTag("tabletWide.sidebar"),
    ) {
        Column(modifier = Modifier.fillMaxHeight()) {
            TabletSidebarTopChrome(
                profile = profile,
                hosts = homeState.hosts,
                selectedHostId = homeState.selectedHostId,
                searchQuery = homeState.searchQuery,
                isLoading = homeState.isLoading,
                hasLoadedOnce = homeState.hasLoadedOnce,
                isOnline = isOnline,
                isOfflineReaderEnabled = offlineNotesState.isEnabled,
                isLocked = isLocked,
                isMultiWindowSupported = isMultiWindowSupported,
                summary = topSummary,
                onSearchQueryChange = { homeStore.updateSearchQuery(it) },
                onSearchFocusChanged = onSearchFocusChanged,
                onOpenHostColorDialog = { editingColorHost = it },
                callbacks = callbacks,
            )

            PullToRefreshBox(
                isRefreshing = homeState.isLoading && homeState.hasLoadedOnce,
                onRefresh = {
                    if (!isLocked) {
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        callbacks.onRefreshAll()
                    }
                },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                LazyColumn(
                    contentPadding = PaddingValues(top = 2.dp, bottom = 10.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .fillMaxHeight()
                        .testTag("tabletWide.sidebar.list"),
                ) {
                    // 1. Inbox, Activity, and conditional attention-only tool rows
                    item(key = "top.inbox") {
                        TabletSidebarInboxRow(
                            summary = topSummary,
                            isLocked = isLocked,
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                callbacks.onOpenAttentionInbox(null)
                            },
                        )
                    }
                    item(key = "top.activity") {
                        TabletSidebarActivityRow(
                            summary = topSummary,
                            isSelected = isShowingMissionControl && !isShowingFullWeb,
                            isLocked = isLocked,
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                callbacks.onOpenActivity()
                            },
                        )
                    }
                    items(
                        items = topSummary.attentionRows,
                        key = { "attention.${it.id}" },
                    ) { row ->
                        TabletSidebarAttentionToolRow(
                            row = row,
                            isLocked = isLocked,
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                handleAttentionRowTap(
                                    kind = row.kind,
                                    isLocked = isLocked,
                                    selectedHostId = homeState.selectedHostId,
                                    browsers = homeState.browsers,
                                    dueReviews = inboxState.dueReviews,
                                    effectiveVaults = effectiveVaults,
                                    callbacks = callbacks,
                                )
                            },
                        )
                    }

                    // Conditional search-all row
                    if (!isLocked && homeState.isSearching) {
                        item(key = "top.searchAll") {
                            TabletSidebarRowSurface(
                                isSelected = false,
                                accessibilityLabel = "Search all transcripts and notes for ${homeState.searchQuery.trim()}",
                                testTag = "tabletWide.sidebar.searchAllRow",
                                onClick = {
                                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                    callbacks.onOpenGlobalSearch(homeState.searchQuery.trim())
                                },
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.ManageSearch,
                                    contentDescription = null,
                                    tint = colors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = "Search all transcripts & notes",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.Accent,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }

                    // Conditional unsaved note draft notice
                    if (!isLocked && editorState.hasUnsavedChanges) {
                        val draftVaultId = editorState.vaultId
                        val draftPath = editorState.notePath
                        if (!draftVaultId.isNullOrBlank() && !draftPath.isNullOrBlank()) {
                            item(key = "top.unsavedNoteDraft") {
                                TabletSidebarUnsavedDraftCard(
                                    vaultName = editorState.vaultName ?: "Notes",
                                    notePath = draftPath,
                                    onResume = {
                                        callbacks.onResumeUnsavedNoteDraft(
                                            draftVaultId,
                                            editorState.hostId,
                                            editorState.vaultName ?: "Notes",
                                            draftPath,
                                        )
                                    },
                                    onDiscard = callbacks.onRequestDiscardNoteDraft,
                                )
                            }
                        }
                    }

                    // Conditional error & partial warning banners
                    val errorMsg = homeState.errorMessage
                    if (!errorMsg.isNullOrBlank() && !homeState.requiresWebLogin) {
                        item(key = "top.errorBanner") {
                            TabletSidebarErrorBanner(
                                message = errorMsg,
                                onRetry = callbacks.onRefreshAll,
                            )
                        }
                    }
                    if (homeState.partialWarnings.isNotEmpty()) {
                        items(
                            items = homeState.partialWarnings,
                            key = { "warn.$it" },
                        ) { warning ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Info,
                                    contentDescription = null,
                                    tint = colors.TextDim,
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = warning,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.TextDim,
                                )
                            }
                        }
                    }

                    // 2. Pocket Agents (regular, collapsible Scheduled, collapsible Document Workspaces)
                    if (homeState.filteredPlannerChats.isNotEmpty() || filteredDocWorkspaces.isNotEmpty()) {
                        val agentsExpanded = TabletSidebarSection.POCKET_AGENTS !in collapsedSections
                        item(key = "section.pocketAgents") {
                            TabletSidebarSectionHeader(
                                title = "Pocket Agents",
                                expanded = agentsExpanded,
                                showAutoApproveShield = plannerAutoApproveMode == FleetAutoApproveDisclosure.SECTION_HEADER,
                                testTag = "tabletWide.sidebar.section.pocketAgents",
                                onToggle = { toggleSection(TabletSidebarSection.POCKET_AGENTS) },
                            )
                        }
                        if (agentsExpanded) {
                            items(
                                items = plannerPartition.regular,
                                key = { "planner.${it.id}" },
                            ) { chat ->
                                val target = chat.nativeChatTarget
                                val pendingKey = "${chat.hostId ?: "local"}:${chat.chatId}"
                                TabletSidebarPlannerChatRow(
                                    chat = chat,
                                    isSelected = !isShowingFullWeb && !isShowingMissionControl && selectedTarget == target,
                                    showAutoApproveShield = plannerAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                        chat.skipToolApprovalsEnabled,
                                    hasPendingApprovalOverride = pendingKey in pendingPlannerApprovalKeys,
                                    isLocked = isLocked,
                                    isMultiWindowSupported = isMultiWindowSupported,
                                    callbacks = callbacks,
                                )
                            }

                            if (plannerPartition.scheduled.isNotEmpty()) {
                                val scheduledOpen = homeState.isSearching || treeState.isScheduledChatsExpanded
                                item(key = "planner.scheduledFolder") {
                                    val dot = TabletSidebarTrailingDot.forCollapsedScheduledFolder(
                                        partition = plannerPartition,
                                        isExpanded = scheduledOpen,
                                        pendingApprovalChatIds = pendingPlannerApprovalChatIds,
                                    )
                                    val scheduledA11y = listOfNotNull(
                                        "Scheduled",
                                        "${plannerPartition.scheduled.size} chats",
                                        if (scheduledOpen) "Expanded" else "Collapsed",
                                        dot.accessibilityLabel,
                                    ).joinToString(", ")
                                    TabletSidebarRowSurface(
                                        isSelected = false,
                                        accessibilityLabel = scheduledA11y,
                                        testTag = "tabletWide.sidebar.scheduledFolder",
                                        enabled = !isLocked,
                                        onClick = {
                                            callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                            treeState.onToggleScheduledChats()
                                        },
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Schedule,
                                            contentDescription = null,
                                            tint = colors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = "Scheduled",
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.Text,
                                            maxLines = 1,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Text(
                                            text = plannerPartition.scheduled.size.toString(),
                                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                            color = colors.TextDim,
                                        )
                                        TabletSidebarTrailingDotView(dot)
                                        Icon(
                                            imageVector = if (scheduledOpen) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                                            contentDescription = null,
                                            tint = colors.TextDim,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                }
                                if (scheduledOpen) {
                                    items(
                                        items = plannerPartition.scheduled,
                                        key = { "planner.sched.${it.id}" },
                                    ) { chat ->
                                        val target = chat.nativeChatTarget
                                        val pendingKey = "${chat.hostId ?: "local"}:${chat.chatId}"
                                        TabletSidebarPlannerChatRow(
                                            chat = chat,
                                            isSelected = !isShowingFullWeb && !isShowingMissionControl && selectedTarget == target,
                                            showAutoApproveShield = plannerAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                                chat.skipToolApprovalsEnabled,
                                            hasPendingApprovalOverride = pendingKey in pendingPlannerApprovalKeys,
                                            isLocked = isLocked,
                                            isMultiWindowSupported = isMultiWindowSupported,
                                            indent = 16.dp,
                                            callbacks = callbacks,
                                        )
                                    }
                                }
                            }

                            if (filteredDocWorkspaces.isNotEmpty()) {
                                val docsOpen = homeState.isSearching || treeState.isDocWorkspacesExpanded
                                item(key = "planner.docWorkspacesFolder") {
                                    TabletSidebarRowSurface(
                                        isSelected = false,
                                        accessibilityLabel = "Document Workspaces, ${filteredDocWorkspaces.size}, ${if (docsOpen) "Expanded" else "Collapsed"}",
                                        testTag = "tabletWide.sidebar.docWorkspacesFolder",
                                        enabled = !isLocked,
                                        onClick = {
                                            callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                            treeState.onToggleDocWorkspaces()
                                        },
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Folder,
                                            contentDescription = null,
                                            tint = colors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = "Document Workspaces",
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.Text,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Text(
                                            text = filteredDocWorkspaces.size.toString(),
                                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                            color = colors.TextDim,
                                        )
                                        Icon(
                                            imageVector = if (docsOpen) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                                            contentDescription = null,
                                            tint = colors.TextDim,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                }
                                if (docsOpen) {
                                    items(
                                        items = filteredDocWorkspaces,
                                        key = { "docws.${it.id}" },
                                    ) { workspace ->
                                        val isSelected = !isShowingFullWeb &&
                                            !isShowingMissionControl &&
                                            selectedTarget is FastPathTargetSelection.DocWorkspace &&
                                            selectedTarget.workspaceId == workspace.workspaceId &&
                                            selectedTarget.hostId == workspace.hostId
                                        TabletSidebarDocWorkspaceRow(
                                            workspace = workspace,
                                            isSelected = isSelected,
                                            isLocked = isLocked,
                                            callbacks = callbacks,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // 3. Shell (true shells & adopted tmux panes only)
                    if (shellRows.isNotEmpty()) {
                        val shellExpanded = TabletSidebarSection.SHELL !in collapsedSections
                        item(key = "section.shell") {
                            TabletSidebarSectionHeader(
                                title = "Shell",
                                expanded = shellExpanded,
                                showAutoApproveShield = shellAutoApproveMode == FleetAutoApproveDisclosure.SECTION_HEADER,
                                testTag = "tabletWide.sidebar.section.shell",
                                onToggle = { toggleSection(TabletSidebarSection.SHELL) },
                            )
                        }
                        if (shellExpanded) {
                            items(
                                items = shellRows,
                                key = { "shell.${it.id}" },
                            ) { shell ->
                                val isSelected = !isShowingFullWeb &&
                                    !isShowingMissionControl &&
                                    selectedTarget is FastPathTargetSelection.TerminalSession &&
                                    selectedTarget.sessionId == shell.sessionId &&
                                    selectedTarget.hostId == shell.hostId
                                TabletSidebarTerminalRow(
                                    shell = shell,
                                    isSelected = isSelected,
                                    useNativeTerminal = useNativeTerminal,
                                    showAutoApproveShield = shellAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                        shell.skipPermissionsEnabled,
                                    isLocked = isLocked,
                                    isMultiWindowSupported = isMultiWindowSupported,
                                    callbacks = callbacks,
                                )
                            }
                        }
                    }

                    // 4. Notes vaults
                    if (effectiveVaults.isNotEmpty()) {
                        val notesExpanded = TabletSidebarSection.NOTES !in collapsedSections
                        item(key = "section.notes") {
                            TabletSidebarSectionHeader(
                                title = "Notes",
                                expanded = notesExpanded,
                                testTag = "tabletWide.sidebar.section.notes",
                                onToggle = { toggleSection(TabletSidebarSection.NOTES) },
                            )
                        }
                        if (notesExpanded) {
                            items(
                                items = effectiveVaults,
                                key = { "vault.${it.id}" },
                            ) { vault ->
                                val isSelected = !isShowingFullWeb &&
                                    !isShowingMissionControl &&
                                    selectedTarget is FastPathTargetSelection.NotesVault &&
                                    selectedTarget.vaultId == vault.vaultId &&
                                    selectedTarget.hostId == vault.hostId
                                TabletSidebarVaultRow(
                                    vault = vault,
                                    isSelected = isSelected,
                                    isLocked = isLocked,
                                    isMultiWindowSupported = isMultiWindowSupported,
                                    callbacks = callbacks,
                                )
                            }
                        }
                    }

                    // 5. Projects (flattened tree with worktrees & 5-item active-preserving pagination)
                    if (projectLines.isNotEmpty()) {
                        val projectsExpanded = TabletSidebarSection.PROJECTS !in collapsedSections
                        item(key = "section.projects") {
                            TabletSidebarSectionHeader(
                                title = "Projects",
                                expanded = projectsExpanded,
                                showAutoApproveShield = projectSessionAutoApproveMode == FleetAutoApproveDisclosure.SECTION_HEADER,
                                testTag = "tabletWide.sidebar.section.projects",
                                onToggle = { toggleSection(TabletSidebarSection.PROJECTS) },
                            )
                        }
                        if (projectsExpanded) {
                            items(
                                items = projectLines,
                                key = { "proj.${it.id}" },
                            ) { line ->
                                when (line) {
                                    is TabletSidebarProjectLine.Folder -> {
                                        TabletSidebarProjectFolderRow(
                                            project = line.project,
                                            sessions = projectSessions,
                                            depth = line.depth,
                                            isExpanded = line.isExpanded,
                                            chatCount = line.chatCount,
                                            awaitingApproval = line.awaitingApproval,
                                            isLocked = isLocked,
                                            callbacks = callbacks,
                                            onToggleExpanded = {
                                                treeState.onToggleProjectCollapsed(line.project.id)
                                            },
                                        )
                                    }

                                    is TabletSidebarProjectLine.Chat -> when (val chat = line.chat) {
                                        is TabletSidebarChat.Session -> {
                                            val isSelected = !isShowingFullWeb &&
                                                !isShowingMissionControl &&
                                                matchesSelectedSession(selectedTarget, chat.item)
                                            TabletSidebarCodingSessionRow(
                                                session = chat.item,
                                                isSelected = isSelected,
                                                useNativeTerminal = useNativeTerminal,
                                                showAutoApproveShield = projectSessionAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                                    chat.item.skipPermissionsEnabled,
                                                depth = line.depth,
                                                isLocked = isLocked,
                                                isMultiWindowSupported = isMultiWindowSupported,
                                                callbacks = callbacks,
                                            )
                                        }

                                        is TabletSidebarChat.Reference -> {
                                            val isSelected = !isShowingFullWeb &&
                                                !isShowingMissionControl &&
                                                matchesSelectedProjectChatRef(selectedTarget, chat.ref)
                                            TabletSidebarProjectChatRefRow(
                                                ref = chat.ref,
                                                isSelected = isSelected,
                                                useNativeTerminal = useNativeTerminal,
                                                depth = line.depth,
                                                isLocked = isLocked,
                                                isMultiWindowSupported = isMultiWindowSupported,
                                                callbacks = callbacks,
                                            )
                                        }
                                    }

                                    is TabletSidebarProjectLine.MoreChats -> {
                                        TabletSidebarRowSurface(
                                            isSelected = false,
                                            accessibilityLabel = "Show ${line.hidden} more chats",
                                            testTag = "tabletWide.sidebar.moreChats.${line.projectId}",
                                            enabled = !isLocked,
                                            indent = (line.depth * 14).dp,
                                            onClick = {
                                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                                treeState.onExpandProjectChats(line.projectId)
                                            },
                                        ) {
                                            Text(
                                                text = "Show ${line.hidden} more…",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = colors.Accent,
                                                maxLines = 1,
                                            )
                                        }
                                    }

                                    is TabletSidebarProjectLine.MoreProjects -> {
                                        TabletSidebarRowSurface(
                                            isSelected = false,
                                            accessibilityLabel = "Show ${line.hidden} more projects",
                                            testTag = "tabletWide.sidebar.moreProjects",
                                            enabled = !isLocked,
                                            onClick = {
                                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                                treeState.onShowAllProjects()
                                            },
                                        ) {
                                            Text(
                                                text = "Show ${line.hidden} more projects…",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = colors.Accent,
                                                maxLines = 1,
                                            )
                                        }
                                    }

                                    TabletSidebarProjectLine.OtherSessionsHeader -> {
                                        Text(
                                            text = "Other Sessions",
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.TextDim,
                                            modifier = Modifier.padding(start = 18.dp, top = 8.dp, bottom = 2.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Empty / loading fallback states
                    if (homeState.hasLoadedOnce && isEmptyContent && homeState.errorMessage == null) {
                        item(key = "state.empty") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp, vertical = 20.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = if (homeState.isSearching) "No matching chats" else "No active sessions",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.Text,
                                )
                                Text(
                                    text = if (homeState.isSearching) {
                                        "Try a different filter or search all transcripts above."
                                    } else {
                                        "Use the toolbar New menu to launch a session or chat."
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.TextDim,
                                )
                            }
                        }
                    } else if (!homeState.hasLoadedOnce && homeState.isLoading) {
                        item(key = "state.loading") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp, vertical = 20.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(
                                    strokeWidth = 2.dp,
                                    color = colors.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = "Loading workspace…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.TextDim,
                                )
                            }
                        }
                    }
                }
            }

            // Pinned bottom usage line (list scrolls behind it; hidden while locked)
            TabletSidebarUsageFooter(
                usageStore = usageStore,
                profile = profile,
                isLocked = isLocked,
                selectedHostId = homeState.selectedHostId,
                openChatHostId = openChatUsageContext.hostId,
                openChatAgentId = openChatUsageContext.agentId,
                openChatModelId = openChatUsageContext.modelId,
                knownHosts = homeState.hosts,
                observedSessionSpend = activeChatObservedSpend,
                reducedMotion = reducedMotion,
                onHaptic = callbacks.onHaptic,
            )
        }
    }

    val colorHost = editingColorHost
    if (colorHost != null && !isLocked) {
        HostColorTagPickerDialog(
            hostLabel = colorHost.label,
            currentTag = profile.hostColorTags[colorHost.id],
            serverFallbackTag = profile.colorTag,
            onSelect = { tag ->
                callbacks.onSetHostColorTag(colorHost.id, tag)
            },
            onDismiss = { editingColorHost = null },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TabletSidebarTopChrome(
    profile: ServerProfile,
    hosts: List<FleetHostItem>,
    selectedHostId: String?,
    searchQuery: String,
    isLoading: Boolean,
    hasLoadedOnce: Boolean,
    isOnline: Boolean,
    isOfflineReaderEnabled: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    summary: TabletSidebarTopSummary,
    onSearchQueryChange: (String) -> Unit,
    onSearchFocusChanged: (Boolean) -> Unit,
    onOpenHostColorDialog: (FleetHostItem) -> Unit,
    callbacks: TabletWideSidebarCallbacks,
) {
    val colors = LocalPocketColors.current
    var showHostMenu by remember { mutableStateOf(false) }

    LaunchedEffect(isLocked) {
        if (isLocked) onSearchFocusChanged(false)
    }
    DisposableEffect(Unit) {
        onDispose { onSearchFocusChanged(false) }
    }

    val activeHost = remember(hosts, selectedHostId) {
        hosts.firstOrNull { it.id == selectedHostId }
            ?: hosts.firstOrNull { it.isDefault }
            ?: hosts.firstOrNull()
    }
    val displayTitle = if (profile.kind == ServerKind.HUB && activeHost != null && activeHost.label.isNotBlank()) {
        activeHost.label
    } else {
        profile.name
    }
    val isOffline = (profile.kind == ServerKind.HUB && activeHost?.online == false) || !isOnline
    val otherApprovals = summary.otherHubHostApprovalsCount
    val serverAddress = profile.origin?.host ?: profile.urlString

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp, bottom = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        // Row 1: Right-aligned Hide Sidebar icon button (>= 48x48 dp)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp),
            horizontalArrangement = Arrangement.End,
        ) {
            DesktopTooltipBox(
                tooltipText = "Hide Sidebar",
                shortcutHint = "Ctrl+Alt+S",
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(10.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked,
                        )
                        .clickable(enabled = !isLocked, role = Role.Button) {
                            callbacks.onHaptic(NativeHapticStyle.LIGHT)
                            callbacks.onToggleSidebar()
                        }
                        .testTag("tabletWide.sidebar.toggleButton")
                        .semantics { contentDescription = "Hide Sidebar" },
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ViewSidebar,
                        contentDescription = null,
                        tint = colors.TextDim,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }

        // Row 2: Host Picker Dropdown (>= 48 dp height)
        Box(modifier = Modifier.padding(horizontal = 8.dp)) {
            DesktopTooltipBox(
                tooltipText = "Switch Host or Server",
                shortcutHint = "Ctrl+Shift+S",
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(10.dp),
                            isDarkSurface = colors.isDark,
                            enabled = !isLocked,
                        )
                        .pocketSecondaryClick(enabled = !isLocked) {
                            callbacks.onHaptic(NativeHapticStyle.LIGHT)
                            showHostMenu = true
                        }
                        .combinedClickable(
                            enabled = !isLocked,
                            role = Role.Button,
                            onClick = {
                                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                showHostMenu = true
                            },
                            onLongClick = {
                                callbacks.onHaptic(NativeHapticStyle.LIGHT)
                                showHostMenu = true
                            },
                        )
                        .padding(horizontal = 10.dp, vertical = 6.dp)
                        .testTag("tabletWide.sidebar.hostPicker")
                        .semantics(mergeDescendants = true) {
                            contentDescription = if (otherApprovals > 0) {
                                "$displayTitle, $otherApprovals waiting on another host"
                            } else {
                                displayTitle
                            }
                        },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = if (profile.kind == ServerKind.HUB) Icons.Rounded.Dns else Icons.Rounded.Computer,
                        contentDescription = null,
                        tint = colors.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = displayTitle,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = colors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (isOffline) {
                        Text(
                            text = "Offline",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                            maxLines = 1,
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (isLoading && !hasLoadedOnce) {
                        CircularProgressIndicator(
                            strokeWidth = 1.75.dp,
                            color = colors.Accent,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                    if (otherApprovals > 0) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = otherApprovals.toString(),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                color = colors.Warn,
                            )
                            NativeChatStatusDot(
                                state = TabletSidebarTrailingDot.APPROVAL,
                                size = 8.dp,
                                includeSemantics = false,
                            )
                        }
                    }
                    Icon(
                        imageVector = Icons.Rounded.UnfoldMore,
                        contentDescription = null,
                        tint = colors.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            DropdownMenu(
                expanded = showHostMenu && !isLocked,
                onDismissRequest = { showHostMenu = false },
                containerColor = colors.Background,
                modifier = Modifier.testTag("tabletWide.sidebar.hostMenu"),
            ) {
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(
                                text = profile.name,
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (serverAddress != profile.name) {
                                Text(
                                    text = serverAddress,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    },
                    enabled = false,
                    onClick = {},
                )

                if (profile.kind == ServerKind.HUB && hosts.isNotEmpty()) {
                    HorizontalDivider(color = colors.Border)
                    for (host in hosts) {
                        val isSelectedHost = host.id == activeHost?.id
                        DropdownMenuItem(
                            leadingIcon = if (isSelectedHost) {
                                { Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.Accent) }
                            } else {
                                null
                            },
                            text = {
                                Text(
                                    text = TabletSidebarRowFormatter.hostMenuLabel(host),
                                    color = if (host.enabled) colors.Text else colors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            },
                            enabled = host.enabled,
                            onClick = {
                                showHostMenu = false
                                callbacks.onHaptic(NativeHapticStyle.SELECTION)
                                callbacks.onSelectHost(host.id)
                            },
                            modifier = Modifier.testTag("tabletWide.sidebar.host.${host.id}"),
                        )
                    }

                    if (activeHost != null) {
                        HorizontalDivider(color = colors.Border)
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null, tint = colors.Text) },
                            text = { Text("Open ${activeHost.label} in Web", color = colors.Text) },
                            onClick = {
                                showHostMenu = false
                                callbacks.onOpenWebRoute(
                                    FastPathRouteBuilder.homeHash(hostId = activeHost.id),
                                    WebViewHandoffReason.FULL_WEB_VIEW,
                                )
                            },
                        )
                        if (isMultiWindowSupported) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, tint = colors.Text) },
                                text = { Text("Open in New Window", color = colors.Text) },
                                onClick = {
                                    showHostMenu = false
                                    callbacks.onOpenInNewWindow(FastPathRouteBuilder.homeHash(hostId = activeHost.id))
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.Label, contentDescription = null, tint = colors.Text) },
                            text = { Text("Safety Color Tag…", color = colors.Text) },
                            onClick = {
                                showHostMenu = false
                                onOpenHostColorDialog(activeHost)
                            },
                        )
                    }
                }

                HorizontalDivider(color = colors.Border)
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.Text) },
                    text = { Text("Refresh", color = colors.Text) },
                    enabled = !isLoading,
                    onClick = {
                        showHostMenu = false
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        callbacks.onRefreshAll()
                    },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Dns, contentDescription = null, tint = colors.Text) },
                    text = { Text("Switch Server & Settings…", color = colors.Text) },
                    onClick = { showHostMenu = false; callbacks.onOpenServerSwitcher() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.KeyboardCommandKey, contentDescription = null, tint = colors.Text) },
                    text = { Text("Command Palette…", color = colors.Text) },
                    onClick = { showHostMenu = false; callbacks.onOpenCommandPalette() },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.AutoMirrored.Rounded.ManageSearch, contentDescription = null, tint = colors.Text) },
                    text = { Text("Global Search…", color = colors.Text) },
                    onClick = {
                        showHostMenu = false
                        val q = searchQuery.trim().ifEmpty { null }
                        callbacks.onOpenGlobalSearch(q)
                    },
                )
                DropdownMenuItem(
                    leadingIcon = { Icon(Icons.Rounded.Schedule, contentDescription = null, tint = colors.Text) },
                    text = { Text("Ops Console…", color = colors.Text) },
                    onClick = { showHostMenu = false; callbacks.onOpenOpsConsole(NativeOpsConsoleTab.CRON, selectedHostId) },
                )
                if (profile.kind == ServerKind.HUB) {
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.Rounded.Memory, contentDescription = null, tint = colors.Text) },
                        text = { Text("Fleet Admin…", color = colors.Text) },
                        onClick = { showHostMenu = false; callbacks.onOpenFleetAdmin(selectedHostId) },
                    )
                }
                if (isOfflineReaderEnabled) {
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.AutoMirrored.Rounded.MenuBook, contentDescription = null, tint = colors.Text) },
                        text = { Text("Offline Reader…", color = colors.Text) },
                        onClick = { showHostMenu = false; callbacks.onOpenOfflineReader() },
                    )
                }
            }
        }

        // Row 3: Capsule Search field (>= 48 dp touch target)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .clip(CircleShape)
                .background(colors.Elevated, CircleShape)
                .border(0.75.dp, colors.Border, CircleShape)
                .padding(start = 12.dp, end = if (searchQuery.isNotEmpty()) 2.dp else 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Search,
                contentDescription = null,
                tint = colors.TextDim,
                modifier = Modifier.size(16.dp),
            )
            Box(modifier = Modifier.weight(1f)) {
                if (searchQuery.isEmpty()) {
                    Text(
                        text = "Search",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.TextDim,
                        maxLines = 1,
                    )
                }
                BasicTextField(
                    value = searchQuery,
                    onValueChange = { if (!isLocked) onSearchQueryChange(it) },
                    enabled = !isLocked,
                    singleLine = true,
                    textStyle = MaterialTheme.typography.bodySmall.copy(color = colors.Text),
                    cursorBrush = SolidColor(colors.Accent),
                    modifier = Modifier
                        .fillMaxWidth()
                        .onFocusChanged { onSearchFocusChanged(it.isFocused) }
                        .testTag("tabletWide.sidebar.searchField")
                        .semantics { contentDescription = "Filter sidebar" },
                )
            }
            if (searchQuery.isNotEmpty() && !isLocked) {
                DesktopTooltipBox(tooltipText = "Clear Search") {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .clip(CircleShape)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = colors.isDark,
                                enabled = true,
                            )
                            .clickable(role = Role.Button) { onSearchQueryChange("") }
                            .testTag("tabletWide.sidebar.clearSearchButton")
                            .semantics { contentDescription = "Clear search" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = null,
                            tint = colors.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TabletSidebarInboxRow(
    summary: TabletSidebarTopSummary,
    isLocked: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    DesktopTooltipBox(
        tooltipText = "Attention Inbox",
        shortcutHint = "Ctrl+Shift+I",
    ) {
        TabletSidebarRowSurface(
            isSelected = false,
            accessibilityLabel = summary.inboxAccessibilityLabel,
            testTag = "tabletWide.sidebar.inboxRow",
            enabled = !isLocked,
            onClick = onClick,
        ) {
            Icon(
                imageVector = Icons.Rounded.Inbox,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Inbox",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.Text,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (summary.inboxCount > 0) {
                Text(
                    text = if (summary.inboxCount > 99) "99+" else summary.inboxCount.toString(),
                    style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                    color = if (summary.inboxNeedsYou) colors.Warn else colors.TextDim,
                )
            }
            TabletSidebarTrailingDotView(summary.inboxDot)
        }
    }
}

@Composable
private fun TabletSidebarActivityRow(
    summary: TabletSidebarTopSummary,
    isSelected: Boolean,
    isLocked: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    DesktopTooltipBox(
        tooltipText = "Activity",
        shortcutHint = "Ctrl+Shift+M",
    ) {
        TabletSidebarRowSurface(
            isSelected = isSelected,
            accessibilityLabel = summary.activityAccessibilityLabel,
            testTag = "tabletWide.sidebar.activityRow",
            enabled = !isLocked,
            onClick = onClick,
        ) {
            Icon(
                imageVector = Icons.Rounded.MonitorHeart,
                contentDescription = null,
                tint = colors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = "Activity",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.Text,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (summary.activityRunningCount > 0) {
                Text(
                    text = "${summary.activityRunningCount} running",
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                    color = colors.TextDim,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun TabletSidebarAttentionToolRow(
    row: TabletSidebarAttentionRow,
    isLocked: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPocketColors.current
    val icon = when (row.kind) {
        TabletSidebarAttentionToolKind.OPS_CONSOLE -> Icons.Rounded.Schedule
        TabletSidebarAttentionToolKind.SHARED_BROWSERS -> Icons.Rounded.Language
        TabletSidebarAttentionToolKind.FLASHCARDS -> Icons.Rounded.Style
        TabletSidebarAttentionToolKind.OFFLINE_READER -> Icons.AutoMirrored.Rounded.MenuBook
    }
    val tag = when (row.kind) {
        TabletSidebarAttentionToolKind.OPS_CONSOLE -> "tabletWide.sidebar.opsConsoleRow"
        TabletSidebarAttentionToolKind.SHARED_BROWSERS -> "tabletWide.sidebar.sharedBrowsersRow"
        TabletSidebarAttentionToolKind.FLASHCARDS -> "tabletWide.sidebar.flashcardsRow"
        TabletSidebarAttentionToolKind.OFFLINE_READER -> "tabletWide.sidebar.offlineReaderRow"
    }
    TabletSidebarRowSurface(
        isSelected = false,
        accessibilityLabel = row.accessibilityLabel,
        testTag = tag,
        enabled = !isLocked,
        onClick = onClick,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.Accent,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = row.title,
            style = MaterialTheme.typography.bodyMedium,
            color = colors.Text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        val detailText = row.detailLabel
        if (!detailText.isNullOrBlank()) {
            Text(
                text = detailText,
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
            )
        } else if (row.safeCount > 0) {
            Text(
                text = if (row.safeCount > 99) "99+" else row.safeCount.toString(),
                style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                color = if (row.dot.tone == TabletSidebarDotTone.ORANGE) colors.Warn else colors.TextDim,
            )
        }
        TabletSidebarTrailingDotView(row.dot)
    }
}

@Composable
private fun TabletSidebarUnsavedDraftCard(
    vaultName: String,
    notePath: String,
    onResume: () -> Unit,
    onDiscard: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Warn.copy(alpha = if (colors.isDark) 0.18f else 0.12f),
        border = BorderStroke(1.dp, colors.Warn.copy(alpha = 0.40f)),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .testTag("tabletWide.sidebar.unsavedNoteDraft"),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.EditNote,
                    contentDescription = null,
                    tint = colors.Warn,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = "Unsaved Note Draft",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                )
            }
            Text(
                text = "$vaultName · $notePath",
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                TextButton(
                    onClick = onResume,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                        ),
                ) {
                    Text("Resume", fontSize = 12.sp, color = colors.Accent)
                }
                TextButton(
                    onClick = onDiscard,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(8.dp),
                            isDarkSurface = colors.isDark,
                        ),
                ) {
                    Text("Discard", fontSize = 12.sp, color = colors.Danger)
                }
            }
        }
    }
}

@Composable
private fun TabletSidebarErrorBanner(
    message: String,
    onRetry: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Warn.copy(alpha = if (colors.isDark) 0.16f else 0.10f),
        border = BorderStroke(1.dp, colors.Warn.copy(alpha = 0.35f)),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.WarningAmber,
                contentDescription = null,
                tint = colors.Warn,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.labelSmall,
                color = colors.Text,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TextButton(
                onClick = onRetry,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                modifier = Modifier
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                    .pocketHoverAndFocusRing(
                        shape = RoundedCornerShape(8.dp),
                        isDarkSurface = colors.isDark,
                    ),
            ) {
                Text("Retry", fontSize = 12.sp, color = colors.Accent)
            }
        }
    }
}

private fun handleAttentionRowTap(
    kind: TabletSidebarAttentionToolKind,
    isLocked: Boolean,
    selectedHostId: String?,
    browsers: List<com.shifamily.pocketagent.core.NativeBrowserTreeEntry>,
    dueReviews: List<com.shifamily.pocketagent.core.AttentionDueReviewItem>,
    effectiveVaults: List<FleetVaultItem>,
    callbacks: TabletWideSidebarCallbacks,
) {
    when (kind) {
        TabletSidebarAttentionToolKind.OPS_CONSOLE -> {
            if (AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked)) {
                callbacks.onOpenOpsConsole(NativeOpsConsoleTab.CI_BUILDS, selectedHostId)
            }
        }

        TabletSidebarAttentionToolKind.SHARED_BROWSERS -> {
            if (AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLocked)) {
                val waiting = browsers.firstOrNull { it.safePendingHelp > 0 }
                if (waiting != null) {
                    callbacks.onOpenBrowser(waiting.openRequest)
                } else {
                    callbacks.onOpenAttentionInbox(AttentionInboxSection.APPROVALS)
                }
            }
        }

        TabletSidebarAttentionToolKind.FLASHCARDS -> {
            if (AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = isLocked)) {
                val due = dueReviews.firstOrNull()
                val firstVault = effectiveVaults.firstOrNull()
                when {
                    due != null -> callbacks.onStartFlashcardStudy(due.vaultId, due.vaultName, due.hostId, due.path)
                    firstVault != null -> callbacks.onStartFlashcardStudy(firstVault.vaultId, firstVault.name, firstVault.hostId, null)
                }
            }
        }

        TabletSidebarAttentionToolKind.OFFLINE_READER -> {
            if (!isLocked) {
                callbacks.onOpenOfflineReader()
            }
        }
    }
}

private data class OpenChatUsageContext(
    val hostId: String? = null,
    val agentId: String? = null,
    val modelId: String? = null,
)

private fun resolveOpenChatUsageContext(
    isLocked: Boolean,
    selectedTarget: FastPathTargetSelection?,
    sessionMetadata: com.shifamily.pocketagent.core.NativeChatSessionMetadata?,
    plannerMetadata: com.shifamily.pocketagent.core.NativeChatPlannerMetadata?,
    sessions: List<FleetSessionItem>,
    shells: List<FleetSessionItem>,
    plannerChats: List<FleetPlannerChatItem>,
): OpenChatUsageContext {
    if (isLocked || selectedTarget == null) return OpenChatUsageContext()
    return when (selectedTarget) {
        is FastPathTargetSelection.CodingSession -> {
            val meta = sessionMetadata?.takeIf { it.id == selectedTarget.sessionId }
            val session = sessions.firstOrNull {
                it.sessionId == selectedTarget.sessionId && it.hostId == selectedTarget.hostId
            }
            OpenChatUsageContext(
                hostId = selectedTarget.hostId,
                agentId = meta?.agent ?: session?.agent ?: selectedTarget.agentDisplayName,
                modelId = meta?.model ?: session?.model,
            )
        }

        is FastPathTargetSelection.TerminalSession -> {
            val session = (shells + sessions).firstOrNull {
                it.sessionId == selectedTarget.sessionId && it.hostId == selectedTarget.hostId
            }
            OpenChatUsageContext(
                hostId = selectedTarget.hostId,
                agentId = session?.agent ?: selectedTarget.agentDisplayName,
                modelId = session?.model,
            )
        }

        is FastPathTargetSelection.Conversation -> OpenChatUsageContext(
            hostId = selectedTarget.hostId,
            agentId = selectedTarget.agentDisplayName,
            modelId = null,
        )

        is FastPathTargetSelection.PlannerChat -> {
            val meta = plannerMetadata?.takeIf { it.id == selectedTarget.chatId }
            val chat = plannerChats.firstOrNull {
                it.chatId == selectedTarget.chatId && it.hostId == selectedTarget.hostId
            }
            OpenChatUsageContext(
                hostId = selectedTarget.hostId,
                agentId = null,
                modelId = meta?.lastModelId ?: chat?.lastModelId,
            )
        }

        is FastPathTargetSelection.NotesVault,
        is FastPathTargetSelection.DocWorkspace,
        -> OpenChatUsageContext()
    }
}

private fun matchesSelectedSession(
    selectedTarget: FastPathTargetSelection?,
    session: FleetSessionItem,
): Boolean = when (selectedTarget) {
    is FastPathTargetSelection.CodingSession ->
        selectedTarget.sessionId == session.sessionId && selectedTarget.hostId == session.hostId

    is FastPathTargetSelection.TerminalSession ->
        selectedTarget.sessionId == session.sessionId && selectedTarget.hostId == session.hostId

    else -> false
}

private fun matchesSelectedProjectChatRef(
    selectedTarget: FastPathTargetSelection?,
    ref: com.shifamily.pocketagent.core.FleetProjectChatRef,
): Boolean = when (selectedTarget) {
    is FastPathTargetSelection.CodingSession ->
        ref.sessionId != null && selectedTarget.sessionId == ref.sessionId && selectedTarget.hostId == ref.hostId

    is FastPathTargetSelection.TerminalSession ->
        ref.sessionId != null && selectedTarget.sessionId == ref.sessionId && selectedTarget.hostId == ref.hostId

    is FastPathTargetSelection.Conversation ->
        ref.conversationId != null &&
            selectedTarget.conversationId == ref.conversationId &&
            selectedTarget.hostId == ref.hostId

    else -> false
}
