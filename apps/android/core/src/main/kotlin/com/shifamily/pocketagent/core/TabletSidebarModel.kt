package com.shifamily.pocketagent.core

import java.util.Locale
import java.util.TimeZone

/**
 * One coding chat inside the wide tablet sidebar's project tree (`PA-452`, mirroring
 * Swift `MacSidebarChat`).
 *
 * `/api/projects` decides *where* a chat belongs, while `/api/sessions` carries live
 * metadata (pin, stop, auto-approve). Whenever both describe the same chat, [Session]
 * is preferred over [Reference].
 */
sealed class TabletSidebarChat {
    abstract val id: String

    data class Session(val item: FleetSessionItem) : TabletSidebarChat() {
        override val id: String = item.id
    }

    data class Reference(val ref: FleetProjectChatRef) : TabletSidebarChat() {
        override val id: String = ref.id
    }

    /** Same rule as web & Mac: anything with a live/busy/approval/unread signal is active. */
    val isActive: Boolean
        get() = when (this) {
            is Session -> item.isLive || item.isBusy || item.effectiveAwaitingApproval || item.unread
            is Reference -> ref.isLive || ref.isBusy || ref.awaitingApproval || ref.unread
        }

    val awaitingApproval: Boolean
        get() = when (this) {
            is Session -> item.effectiveAwaitingApproval
            is Reference -> ref.awaitingApproval
        }

    internal fun matches(query: String): Boolean = when (this) {
        is Session -> listOf(item.displayTitle, item.agentDisplayName, item.model.orEmpty())
            .any { it.lowercase(Locale.US).contains(query) }

        is Reference -> listOf(ref.title, ref.agentDisplayName)
            .any { it.lowercase(Locale.US).contains(query) }
    }

    internal fun directoryMatches(query: String): Boolean = when (this) {
        is Session -> item.workspaceLabel.lowercase(Locale.US).contains(query)
        is Reference -> false
    }
}

/**
 * Flattened row of the wide sidebar's project tree (mirroring `MacSidebarProjectLine`).
 * Flat rows keep LazyColumn selection, indentation, and pagination clean and fast.
 */
sealed class TabletSidebarProjectLine {
    abstract val id: String

    data class Folder(
        val project: FleetProjectItem,
        val depth: Int,
        val isExpanded: Boolean,
        val chatCount: Int,
        val awaitingApproval: Boolean,
    ) : TabletSidebarProjectLine() {
        override val id: String = "folder:${project.id}"
    }

    data class Chat(
        val chat: TabletSidebarChat,
        val depth: Int,
    ) : TabletSidebarProjectLine() {
        override val id: String = "chat:${chat.id}"
    }

    data class MoreChats(
        val projectId: String,
        val hidden: Int,
        val depth: Int,
    ) : TabletSidebarProjectLine() {
        override val id: String = "more-chats:$projectId"
    }

    data class MoreProjects(
        val hidden: Int,
    ) : TabletSidebarProjectLine() {
        override val id: String = "more-projects"
    }

    data object OtherSessionsHeader : TabletSidebarProjectLine() {
        override val id: String = "other-sessions"
    }
}

data class CollapsedFolderStatus(
    val needsYou: Boolean,
    val isRunning: Boolean,
    val isUnread: Boolean,
)

/**
 * Pure-JVM layout & tree-flattening rules mirroring Swift `MacSidebarModel` and web
 * `DesktopShell` (`PA-452`):
 * - Section order: Host Picker, Search, Inbox, Activity, conditional attention-only rows,
 *   then **Pocket Agents** (with Scheduled & Document Workspaces), **Shell**, **Notes**,
 *   **Projects** (flattened tree with nested worktrees and 5-item active-preserving pagination).
 * - Disappearing rows (folder collapse or search filter) never mutate or clear the open target.
 */
object TabletSidebarModel {
    const val CHAT_PAGE_SIZE: Int = 5
    const val PROJECT_PAGE_SIZE: Int = 5

    /**
     * Mirrors server `isShellSession` / Swift `MacSidebarModel.isShell`:
     * true shells (`agent == "shell"`) and adopted tmux panes belong in **Shell**;
     * coding agents running inside a PTY belong in **Projects**.
     */
    fun isShell(session: FleetSessionItem): Boolean =
        session.adopted || session.agent == "shell"

    /**
     * Keeps every active item, then fills idle slots in order up to [pageSize], so
     * pagination can hide idle rows but never running work or waiting approvals.
     */
    fun <T> limit(
        items: List<T>,
        pageSize: Int,
        isActive: (T) -> Boolean,
    ): Pair<List<T>, Int> {
        if (items.size <= pageSize) return items to 0
        var idleSlots = maxOf(0, pageSize - items.count(isActive))
        val shown = ArrayList<T>(items.size)
        for (item in items) {
            if (isActive(item)) {
                shown.add(item)
            } else if (idleSlots > 0) {
                shown.add(item)
                idleSlots -= 1
            }
        }
        return shown to (items.size - shown.size)
    }

    fun projectLines(
        projects: List<FleetProjectItem>,
        sessions: List<FleetSessionItem>,
        searchQuery: String = "",
        collapsedProjectIds: Set<String> = emptySet(),
        showAllChatsProjectIds: Set<String> = emptySet(),
        showAllProjects: Boolean = false,
    ): List<TabletSidebarProjectLine> {
        val query = searchQuery.trim().lowercase(Locale.US)
        val isSearching = query.isNotEmpty()
        val pool = SessionPool(sessions)

        // Two-pass placement: explicit server project chats win over same-directory adoption.
        val placed = projects.map { pool.place(it) }
        val nodes = placed.map { pool.adoptByDirectory(it) }

        val visible = if (isSearching) nodes.mapNotNull { it.filtered(query) } else nodes
        val (shownProjects, hiddenProjects) = if (isSearching || showAllProjects) {
            visible to 0
        } else {
            limit(visible, pageSize = PROJECT_PAGE_SIZE) { it.isActive }
        }

        val lines = ArrayList<TabletSidebarProjectLine>()
        fun append(node: ProjectNode, depth: Int) {
            val isExpanded = isSearching || node.project.id !in collapsedProjectIds
            lines.add(
                TabletSidebarProjectLine.Folder(
                    project = node.project,
                    depth = depth,
                    isExpanded = isExpanded,
                    chatCount = node.totalChatCount,
                    awaitingApproval = node.awaitingApproval,
                ),
            )
            if (!isExpanded) return
            val (shownChats, hiddenChats) = if (isSearching || node.project.id in showAllChatsProjectIds) {
                node.chats to 0
            } else {
                limit(node.chats, pageSize = CHAT_PAGE_SIZE) { it.isActive }
            }
            for (chat in shownChats) {
                lines.add(TabletSidebarProjectLine.Chat(chat = chat, depth = depth + 1))
            }
            if (hiddenChats > 0) {
                lines.add(
                    TabletSidebarProjectLine.MoreChats(
                        projectId = node.project.id,
                        hidden = hiddenChats,
                        depth = depth + 1,
                    ),
                )
            }
            for (worktree in node.worktrees) {
                append(worktree, depth = depth + 1)
            }
        }

        for (node in shownProjects) {
            append(node, depth = 0)
        }
        if (hiddenProjects > 0) {
            lines.add(TabletSidebarProjectLine.MoreProjects(hidden = hiddenProjects))
        }

        val others = pool.unclaimed()
            .filter { projects.isEmpty() || it.isLive || it.effectiveAwaitingApproval }
            .map { TabletSidebarChat.Session(it) }
            .filter { !isSearching || it.matches(query) || it.directoryMatches(query) }

        if (others.isNotEmpty()) {
            lines.add(TabletSidebarProjectLine.OtherSessionsHeader)
            for (other in others) {
                lines.add(TabletSidebarProjectLine.Chat(chat = other, depth = 0))
            }
        }
        return lines
    }

    /**
     * Summarizes whether any chat in [project] or its nested worktrees needs approval,
     * is running, or is unread so collapsed folders can show at most one trailing dot.
     */
    fun collapsedFolderStatus(
        project: FleetProjectItem,
        sessions: List<FleetSessionItem>,
    ): CollapsedFolderStatus {
        val claimedIds = HashSet<String>()
        var needsYou = false
        var isRunning = false
        var isUnread = false

        fun inspect(node: FleetProjectItem) {
            for (ref in node.chats) {
                val match = sessions.firstOrNull { session ->
                    if (session.id in claimedIds || session.hostId != ref.hostId) return@firstOrNull false
                    (ref.sessionId != null && session.sessionId == ref.sessionId) ||
                        (ref.conversationId != null && session.conversationId == ref.conversationId)
                }
                if (match != null) {
                    claimedIds.add(match.id)
                    if (match.effectiveAwaitingApproval) needsYou = true
                    if (match.isLive && match.isBusy) isRunning = true
                    if (match.unread) isUnread = true
                } else {
                    if (ref.awaitingApproval) needsYou = true
                    if (ref.isBusy) isRunning = true
                    if (ref.unread) isUnread = true
                }
            }
            for (session in sessions) {
                if (session.id in claimedIds) continue
                if ((session.isLive || session.effectiveAwaitingApproval) &&
                    session.hostId == node.hostId &&
                    session.cwd.isNotEmpty() &&
                    session.cwd == node.cwd
                ) {
                    claimedIds.add(session.id)
                    if (session.effectiveAwaitingApproval) needsYou = true
                    if (session.isLive && session.isBusy) isRunning = true
                    if (session.unread) isUnread = true
                }
            }
            for (wt in node.worktrees) {
                inspect(wt)
            }
        }

        inspect(project)
        return CollapsedFolderStatus(
            needsYou = needsYou,
            isRunning = isRunning,
            isUnread = isUnread,
        )
    }

    private data class ProjectNode(
        val project: FleetProjectItem,
        val chats: List<TabletSidebarChat>,
        val worktrees: List<ProjectNode>,
    ) {
        val isActive: Boolean
            get() = chats.any { it.isActive } || worktrees.any { it.isActive }

        val awaitingApproval: Boolean
            get() = chats.any { it.awaitingApproval } || worktrees.any { it.awaitingApproval }

        val totalChatCount: Int
            get() = chats.size + worktrees.sumOf { it.totalChatCount }

        fun filtered(query: String): ProjectNode? {
            val fields = listOf(project.name, project.workspaceLabel, project.gitBranch.orEmpty())
            if (fields.any { it.lowercase(Locale.US).contains(query) }) return this
            val matchingChats = chats.filter { it.matches(query) }
            val matchingWorktrees = worktrees.mapNotNull { it.filtered(query) }
            if (matchingChats.isEmpty() && matchingWorktrees.isEmpty()) return null
            return copy(chats = matchingChats, worktrees = matchingWorktrees)
        }
    }

    private class SessionPool(private val sessions: List<FleetSessionItem>) {
        private val claimed = HashSet<String>()

        fun unclaimed(): List<FleetSessionItem> = sessions.filter { it.id !in claimed }

        fun place(project: FleetProjectItem): ProjectNode {
            val chats = ArrayList<TabletSidebarChat>(project.chats.size)
            for (ref in project.chats) {
                val free = unclaimed().filter { it.hostId == ref.hostId }
                val match = free.firstOrNull { ref.sessionId != null && it.sessionId == ref.sessionId }
                    ?: free.firstOrNull { ref.conversationId != null && it.conversationId == ref.conversationId }
                if (match != null) {
                    claimed.add(match.id)
                    chats.add(TabletSidebarChat.Session(match))
                } else {
                    chats.add(TabletSidebarChat.Reference(ref))
                }
            }
            val worktrees = project.worktrees.map { place(it) }
            return ProjectNode(project = project, chats = chats, worktrees = worktrees)
        }

        fun adoptByDirectory(node: ProjectNode): ProjectNode {
            val extra = unclaimed().filter {
                (it.isLive || it.effectiveAwaitingApproval) &&
                    it.hostId == node.project.hostId &&
                    it.cwd.isNotEmpty() &&
                    it.cwd == node.project.cwd
            }
            for (item in extra) claimed.add(item.id)
            val combinedChats = extra.map { TabletSidebarChat.Session(it) } + node.chats
            val updatedWorktrees = node.worktrees.map { adoptByDirectory(it) }
            return node.copy(chats = combinedChats, worktrees = updatedWorktrees)
        }
    }
}

// ---- Quiet Trailing Dot Priority (Orange strictly beats Blue; Idle shows None) ----

enum class TabletSidebarDotTone(val wireValue: String) {
    ORANGE("orange"),
    BLUE("blue"),
}

enum class TabletSidebarActiveDotReason(val wireValue: String) {
    RUNNING("running"),
    UNREAD("unread"),
    RUNNING_AND_UNREAD("runningAndUnread"),
}

/**
 * At most ONE trailing indicator dot per sidebar row:
 * 1. [NeedsYou] (orange): awaiting approval or human help.
 * 2. [Active] (blue): running or unread.
 * 3. [None]: idle (no dot even if live and idle).
 */
sealed class TabletSidebarTrailingDot {
    data object None : TabletSidebarTrailingDot()
    data class Active(val reason: TabletSidebarActiveDotReason) : TabletSidebarTrailingDot()
    data object NeedsYou : TabletSidebarTrailingDot()

    val tone: TabletSidebarDotTone?
        get() = when (this) {
            None -> null
            is Active -> TabletSidebarDotTone.BLUE
            NeedsYou -> TabletSidebarDotTone.ORANGE
        }

    val isVisible: Boolean
        get() = this != None

    val accessibilityLabel: String?
        get() = when (this) {
            None -> null
            NeedsYou -> "Needs your approval"
            is Active -> when (reason) {
                TabletSidebarActiveDotReason.RUNNING -> "Running"
                TabletSidebarActiveDotReason.UNREAD -> "Unread"
                TabletSidebarActiveDotReason.RUNNING_AND_UNREAD -> "Running, unread"
            }
        }

    companion object {
        fun resolve(
            needsYou: Boolean,
            isRunning: Boolean,
            isUnread: Boolean,
        ): TabletSidebarTrailingDot = when {
            needsYou -> NeedsYou
            isRunning && isUnread -> Active(TabletSidebarActiveDotReason.RUNNING_AND_UNREAD)
            isRunning -> Active(TabletSidebarActiveDotReason.RUNNING)
            isUnread -> Active(TabletSidebarActiveDotReason.UNREAD)
            else -> None
        }

        fun forSession(session: FleetSessionItem): TabletSidebarTrailingDot = resolve(
            needsYou = session.effectiveAwaitingApproval,
            isRunning = session.isLive && session.isBusy,
            isUnread = session.unread,
        )

        fun forProjectChat(ref: FleetProjectChatRef): TabletSidebarTrailingDot = resolve(
            needsYou = ref.awaitingApproval,
            isRunning = ref.isBusy,
            isUnread = ref.unread,
        )

        fun forPlannerChat(
            chat: FleetPlannerChatItem,
            hasPendingApprovalOverride: Boolean = false,
        ): TabletSidebarTrailingDot = resolve(
            needsYou = chat.awaitingApproval || hasPendingApprovalOverride,
            isRunning = chat.isBusy,
            isUnread = chat.unread,
        )

        fun forCollapsedProject(
            project: FleetProjectItem,
            sessions: List<FleetSessionItem>,
            isExpanded: Boolean,
            awaitingApproval: Boolean,
        ): TabletSidebarTrailingDot {
            if (isExpanded) return None
            val subtree = TabletSidebarModel.collapsedFolderStatus(project, sessions)
            return resolve(
                needsYou = awaitingApproval || subtree.needsYou,
                isRunning = subtree.isRunning,
                isUnread = subtree.isUnread,
            )
        }

        fun forCollapsedScheduledFolder(
            partition: FleetPlannerChatPartition,
            isExpanded: Boolean,
            pendingApprovalChatIds: Set<String> = emptySet(),
        ): TabletSidebarTrailingDot {
            if (isExpanded) return None
            val needsYou = partition.scheduledApprovalCount > 0 ||
                partition.scheduled.any { it.chatId in pendingApprovalChatIds }
            val isRunning = partition.scheduledBusyCount > 0
            val isUnread = partition.scheduled.any { it.unread }
            return resolve(needsYou = needsYou, isRunning = isRunning, isUnread = isUnread)
        }
    }
}

// ---- Top Navigation Summary & Conditional Attention-Only Tool Rows ----

enum class TabletSidebarAttentionToolKind(val wireValue: String) {
    OPS_CONSOLE("opsConsole"),
    SHARED_BROWSERS("sharedBrowsers"),
    FLASHCARDS("flashcards"),
    OFFLINE_READER("offlineReader"),
}

data class TabletSidebarAttentionRow(
    val kind: TabletSidebarAttentionToolKind,
    val title: String,
    val count: Int,
    val detailLabel: String? = null,
    val dot: TabletSidebarTrailingDot,
    val tooltip: String,
    val accessibilityLabel: String,
) {
    val id: String = kind.wireValue
    val safeCount: Int = maxOf(0, count)
}

/**
 * Pure summary driving the sidebar's top Inbox, Activity, host-switcher other-host approval
 * notice, and conditional attention-only tool rows (`PA-452`).
 *
 * Invariant: when locked or when nothing waits, zero orange/red flags and empty [attentionRows].
 */
data class TabletSidebarTopSummary(
    val inboxCount: Int,
    val inboxNeedsYou: Boolean,
    val inboxDot: TabletSidebarTrailingDot,
    val inboxAccessibilityLabel: String,
    val inboxTooltip: String,
    val activityRunningCount: Int,
    val activityAccessibilityLabel: String,
    val activityTooltip: String,
    val otherHubHostApprovalsCount: Int,
    val otherHubHostApprovalsTooltip: String?,
    val attentionRows: List<TabletSidebarAttentionRow>,
) {
    companion object {
        val EMPTY = TabletSidebarTopSummary(
            inboxCount = 0,
            inboxNeedsYou = false,
            inboxDot = TabletSidebarTrailingDot.None,
            inboxAccessibilityLabel = "Inbox",
            inboxTooltip = "Attention Inbox",
            activityRunningCount = 0,
            activityAccessibilityLabel = "Activity",
            activityTooltip = "Activity — Mission Control",
            otherHubHostApprovalsCount = 0,
            otherHubHostApprovalsTooltip = null,
            attentionRows = emptyList(),
        )

        fun build(
            isLocked: Boolean,
            isHub: Boolean,
            hosts: List<FleetHostItem>,
            selectedHostId: String?,
            sessions: List<FleetSessionItem>,
            plannerChats: List<FleetPlannerChatItem>,
            homePendingApprovalsCount: Int,
            inboxApprovalsCount: Int,
            inboxBrowserHelpsCount: Int,
            homeBrowsersPendingHelpCount: Int,
            failedCiCount: Int,
            dueReviewsCount: Int,
            uncheckedDigestCount: Int,
            isOnline: Boolean,
            isOfflineReaderEnabled: Boolean,
            offlineCachedNoteCount: Int,
            offlinePendingMasteryCount: Int,
            offlineConflictMasteryCount: Int,
        ): TabletSidebarTopSummary {
            if (isLocked) return EMPTY

            val activeHost = hosts.firstOrNull { it.id == selectedHostId }
                ?: hosts.firstOrNull { it.isDefault }
                ?: hosts.firstOrNull()

            val otherHostsWithApprovals = if (isHub) {
                hosts.filter { it.id != activeHost?.id && it.safePendingApprovalsCount > 0 }
            } else {
                emptyList()
            }
            val otherHubCount = otherHostsWithApprovals.sumOf { it.safePendingApprovalsCount }
            val otherHubTooltip = if (otherHubCount > 0) {
                val labels = otherHostsWithApprovals.joinToString(", ") {
                    "${it.label} (${it.safePendingApprovalsCount})"
                }
                "Approvals waiting on $labels"
            } else {
                null
            }

            val totalHubApprovals = if (isHub) hosts.sumOf { it.safePendingApprovalsCount } else 0
            val effectiveApprovals = maxOf(
                maxOf(0, inboxApprovalsCount),
                maxOf(maxOf(0, homePendingApprovalsCount), totalHubApprovals),
            )
            val effectiveBrowserHelps = maxOf(
                maxOf(0, inboxBrowserHelpsCount),
                maxOf(0, homeBrowsersPendingHelpCount),
            )
            val safeFailedCi = maxOf(0, failedCiCount)
            val safeDueReviews = maxOf(0, dueReviewsCount)
            val safeDigest = maxOf(0, uncheckedDigestCount)

            val inboxCount = effectiveApprovals + effectiveBrowserHelps + safeFailedCi + safeDueReviews + safeDigest
            val inboxNeedsYou = effectiveApprovals > 0 || effectiveBrowserHelps > 0 || safeFailedCi > 0
            val inboxDot = if (inboxNeedsYou) TabletSidebarTrailingDot.NeedsYou else TabletSidebarTrailingDot.None

            val inboxParts = mutableListOf<String>()
            if (effectiveApprovals > 0) {
                inboxParts.add("$effectiveApprovals approval${if (effectiveApprovals == 1) "" else "s"}")
            }
            if (effectiveBrowserHelps > 0) {
                inboxParts.add("$effectiveBrowserHelps browser help")
            }
            if (safeFailedCi > 0) {
                inboxParts.add("$safeFailedCi failed CI")
            }
            if (safeDueReviews > 0) {
                inboxParts.add("$safeDueReviews due review${if (safeDueReviews == 1) "" else "s"}")
            }
            if (safeDigest > 0) {
                inboxParts.add("$safeDigest digest item${if (safeDigest == 1) "" else "s"}")
            }
            val inboxTooltip = if (inboxParts.isEmpty()) {
                "Attention Inbox"
            } else {
                "Attention Inbox — ${inboxParts.joinToString(", ")}"
            }
            val inboxA11y = if (inboxCount > 0) {
                "Inbox, $inboxCount waiting${if (inboxNeedsYou) ", needs your attention" else ""}"
            } else {
                "Inbox"
            }

            val localRunning = sessions.count { it.isLive && it.isBusy } + plannerChats.count { it.isBusy }
            val hubRunning = if (isHub) hosts.sumOf { it.safeRunningCount } else 0
            val activityRunning = maxOf(localRunning, hubRunning)
            val activityTooltip = if (activityRunning > 0) {
                "Activity — Mission Control, $activityRunning running"
            } else {
                "Activity — Mission Control"
            }
            val activityA11y = if (activityRunning > 0) {
                "Activity, $activityRunning running"
            } else {
                "Activity"
            }

            val attentionRows = mutableListOf<TabletSidebarAttentionRow>()

            if (safeFailedCi > 0) {
                val noun = if (safeFailedCi == 1) "failed CI build" else "failed CI builds"
                attentionRows.add(
                    TabletSidebarAttentionRow(
                        kind = TabletSidebarAttentionToolKind.OPS_CONSOLE,
                        title = "Ops Console",
                        count = safeFailedCi,
                        dot = TabletSidebarTrailingDot.NeedsYou,
                        tooltip = "Ops Console — $safeFailedCi $noun",
                        accessibilityLabel = "Ops Console, $safeFailedCi $noun",
                    ),
                )
            }

            if (effectiveBrowserHelps > 0) {
                val noun = if (effectiveBrowserHelps == 1) "browser needs help" else "browsers need help"
                attentionRows.add(
                    TabletSidebarAttentionRow(
                        kind = TabletSidebarAttentionToolKind.SHARED_BROWSERS,
                        title = "Shared Browsers",
                        count = effectiveBrowserHelps,
                        dot = TabletSidebarTrailingDot.NeedsYou,
                        tooltip = "Shared Browsers — $effectiveBrowserHelps $noun",
                        accessibilityLabel = "Shared Browsers, $effectiveBrowserHelps $noun",
                    ),
                )
            }

            if (safeDueReviews > 0) {
                val noun = if (safeDueReviews == 1) "card due" else "cards due"
                attentionRows.add(
                    TabletSidebarAttentionRow(
                        kind = TabletSidebarAttentionToolKind.FLASHCARDS,
                        title = "Flashcards",
                        count = safeDueReviews,
                        dot = TabletSidebarTrailingDot.None,
                        tooltip = "Flashcard Study — $safeDueReviews $noun",
                        accessibilityLabel = "Flashcards, $safeDueReviews $noun",
                    ),
                )
            }

            val safeConflicts = maxOf(0, offlineConflictMasteryCount)
            val safePendingSync = maxOf(0, offlinePendingMasteryCount)
            val safeOfflineNotes = maxOf(0, offlineCachedNoteCount)
            when {
                safeConflicts > 0 -> {
                    val noun = if (safeConflicts == 1) "sync conflict" else "sync conflicts"
                    attentionRows.add(
                        TabletSidebarAttentionRow(
                            kind = TabletSidebarAttentionToolKind.OFFLINE_READER,
                            title = "Offline Reader",
                            count = safeConflicts,
                            dot = TabletSidebarTrailingDot.NeedsYou,
                            tooltip = "Offline Reader — $safeConflicts $noun",
                            accessibilityLabel = "Offline Reader, $safeConflicts $noun",
                        ),
                    )
                }

                safePendingSync > 0 -> {
                    val noun = if (safePendingSync == 1) "update pending sync" else "updates pending sync"
                    attentionRows.add(
                        TabletSidebarAttentionRow(
                            kind = TabletSidebarAttentionToolKind.OFFLINE_READER,
                            title = "Offline Reader",
                            count = safePendingSync,
                            dot = TabletSidebarTrailingDot.Active(TabletSidebarActiveDotReason.UNREAD),
                            tooltip = "Offline Reader — $safePendingSync $noun",
                            accessibilityLabel = "Offline Reader, $safePendingSync $noun",
                        ),
                    )
                }

                !isOnline && isOfflineReaderEnabled && safeOfflineNotes > 0 -> {
                    val noun = if (safeOfflineNotes == 1) "cached note" else "cached notes"
                    attentionRows.add(
                        TabletSidebarAttentionRow(
                            kind = TabletSidebarAttentionToolKind.OFFLINE_READER,
                            title = "Offline Reader",
                            count = safeOfflineNotes,
                            detailLabel = "Offline",
                            dot = TabletSidebarTrailingDot.None,
                            tooltip = "Offline Reader — Offline, $safeOfflineNotes $noun available",
                            accessibilityLabel = "Offline Reader, offline, $safeOfflineNotes $noun",
                        ),
                    )
                }
            }

            return TabletSidebarTopSummary(
                inboxCount = inboxCount,
                inboxNeedsYou = inboxNeedsYou,
                inboxDot = inboxDot,
                inboxAccessibilityLabel = inboxA11y,
                inboxTooltip = inboxTooltip,
                activityRunningCount = activityRunning,
                activityAccessibilityLabel = activityA11y,
                activityTooltip = activityTooltip,
                otherHubHostApprovalsCount = otherHubCount,
                otherHubHostApprovalsTooltip = otherHubTooltip,
                attentionRows = attentionRows,
            )
        }
    }
}

// ---- Tooltips, Host Menu Labels, and Accessibility Formatters ----

object TabletSidebarRowFormatter {
    fun hostMenuLabel(host: FleetHostItem): String {
        val parts = mutableListOf(host.label)
        if (!host.enabled) {
            parts.add("Disabled")
        } else if (!host.online) {
            parts.add("Offline")
        } else {
            val details = mutableListOf<String>()
            if (host.safePendingApprovalsCount > 0) {
                details.add("${host.safePendingApprovalsCount} waiting")
            }
            if (host.safeRunningCount > 0) {
                details.add("${host.safeRunningCount} running")
            }
            if (details.isNotEmpty()) {
                parts.add(details.joinToString(", "))
            }
        }
        return parts.joinToString(" · ")
    }

    fun sessionTooltip(
        session: FleetSessionItem,
        nowMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        val lines = mutableListOf(session.displayTitle)
        val fullPath = trimmed(session.cwd) ?: trimmed(session.workspaceLabel)
        if (fullPath != null) lines.add(fullPath)
        val details = mutableListOf<String>()
        trimmed(session.agentDisplayName)?.let { details.add(it) }
        trimmed(session.model)?.let { details.add(it) }
        if (session.isTerminal) details.add(if (session.isLive) "Live Terminal" else "Terminal")
        val rel = FleetSessionRowFormatter.compactRelativeTime(session.updatedAtMs, nowMs, timeZone)
        if (rel.isNotEmpty()) details.add(rel)
        when {
            session.effectiveAwaitingApproval -> details.add("Needs approval")
            session.isLive && session.isBusy -> details.add("Running")
            session.unread -> details.add("Unread")
        }
        if (session.skipPermissionsEnabled) details.add("Auto-approve")
        if (details.isNotEmpty()) lines.add(details.joinToString(" · "))
        return lines.joinToString("\n")
    }

    fun projectChatTooltip(
        ref: FleetProjectChatRef,
        nowMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        val lines = mutableListOf(ref.title)
        trimmed(ref.cwd)?.let { lines.add(it) }
        val details = mutableListOf<String>()
        trimmed(ref.agentDisplayName)?.let { details.add(it) }
        val rel = FleetSessionRowFormatter.compactRelativeTime(ref.updatedAtMs, nowMs, timeZone)
        if (rel.isNotEmpty()) details.add(rel)
        when {
            ref.awaitingApproval -> details.add("Needs approval")
            ref.isBusy -> details.add("Running")
            ref.unread -> details.add("Unread")
        }
        if (details.isNotEmpty()) lines.add(details.joinToString(" · "))
        return lines.joinToString("\n")
    }

    fun plannerChatTooltip(
        chat: FleetPlannerChatItem,
        nowMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        val lines = mutableListOf(chat.displayTitle)
        val details = mutableListOf<String>()
        trimmed(chat.workspaceName)?.let { details.add(it) }
        trimmed(chat.lastModelId)?.let { details.add(it) }
        val rel = FleetSessionRowFormatter.compactRelativeTime(chat.lastActivityAtMs, nowMs, timeZone)
        if (rel.isNotEmpty()) details.add(rel)
        when {
            chat.awaitingApproval -> details.add("Needs approval")
            chat.isBusy -> details.add("Running")
            chat.unread -> details.add("Unread")
        }
        if (chat.skipToolApprovalsEnabled) details.add("Auto-approve")
        if (details.isNotEmpty()) lines.add(details.joinToString(" · "))
        return lines.joinToString("\n")
    }

    fun projectTooltip(project: FleetProjectItem): String {
        val lines = mutableListOf(project.name)
        val path = trimmed(project.cwd) ?: trimmed(project.workspaceLabel)
        if (path != null) lines.add(path)
        val details = mutableListOf<String>()
        trimmed(project.gitBranch)?.let { details.add(it) }
        trimmed(project.gitStatus)?.let { details.add(it) }
        if (project.liveChatCount > 0) details.add("${project.liveChatCount} live")
        if (details.isNotEmpty()) lines.add(details.joinToString(" · "))
        return lines.joinToString("\n")
    }

    fun codingSessionAccessibilityLabel(
        session: FleetSessionItem,
        showAutoApproveShield: Boolean,
        dot: TabletSidebarTrailingDot,
    ): String {
        val parts = mutableListOf(session.displayTitle)
        val agent = trimmed(session.agentDisplayName)
        parts.add(if (agent != null) "$agent chat" else "Coding chat")
        if (session.pinned) parts.add("Pinned")
        if (showAutoApproveShield) parts.add("Auto-approve enabled")
        dot.accessibilityLabel?.let { parts.add(it) }
        return parts.joinToString(", ")
    }

    fun projectChatAccessibilityLabel(
        ref: FleetProjectChatRef,
        dot: TabletSidebarTrailingDot,
    ): String {
        val parts = mutableListOf(ref.title)
        val agent = trimmed(ref.agentDisplayName)
        parts.add(
            when {
                ref.isTerminal && agent != null -> "$agent terminal"
                ref.isTerminal -> "Terminal"
                agent != null -> "$agent chat"
                else -> "Coding chat"
            },
        )
        if (ref.pinned) parts.add("Pinned")
        dot.accessibilityLabel?.let { parts.add(it) }
        return parts.joinToString(", ")
    }

    private fun trimmed(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }
}
