package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TabletSidebarModelTest {

    private fun session(
        id: String,
        conversation: String? = null,
        host: String? = null,
        agent: String = "claude",
        cwd: String = "/src/app",
        transport: FleetSessionTransport = FleetSessionTransport.STRUCTURED,
        live: Boolean = true,
        busy: Boolean = false,
        awaiting: Boolean = false,
        unread: Boolean = false,
        adopted: Boolean = false,
    ): FleetSessionItem = FleetSessionItem(
        sessionId = id,
        conversationId = conversation,
        hostId = host,
        title = "Session $id",
        agent = agent,
        agentDisplayName = "Claude Code",
        cwd = cwd,
        workspaceLabel = cwd,
        transport = transport,
        status = if (live) "running" else "exited",
        isLive = live,
        isBusy = busy,
        awaitingApproval = awaiting,
        unread = unread,
        adopted = adopted,
    )

    private fun ref(
        id: String,
        session: String? = null,
        conversation: String? = null,
        live: Boolean = false,
        busy: Boolean = false,
        awaiting: Boolean = false,
        unread: Boolean = false,
    ): FleetProjectChatRef = FleetProjectChatRef(
        rawId = id,
        sessionId = session,
        conversationId = conversation,
        title = "Chat $id",
        agentDisplayName = "Claude Code",
        isLive = live,
        isBusy = busy,
        awaitingApproval = awaiting,
        unread = unread,
        cwd = "/src/app",
    )

    private fun project(
        name: String,
        chats: List<FleetProjectChatRef> = emptyList(),
        worktrees: List<FleetProjectItem> = emptyList(),
    ): FleetProjectItem = FleetProjectItem(
        cwd = "/src/$name",
        name = name,
        workspaceLabel = name,
        chats = chats,
        worktrees = worktrees,
    )

    private fun chatIds(lines: List<TabletSidebarProjectLine>): List<String> =
        lines.mapNotNull { line ->
            val chat = (line as? TabletSidebarProjectLine.Chat)?.chat ?: return@mapNotNull null
            when (chat) {
                is TabletSidebarChat.Session -> "session:${chat.item.sessionId}"
                is TabletSidebarChat.Reference -> "ref:${chat.ref.title}"
            }
        }

    @Test
    fun onlyRealShellsAndAdoptedPanesAreShells() {
        assertTrue(TabletSidebarModel.isShell(session("a", agent = "shell", transport = FleetSessionTransport.TERMINAL)))
        assertTrue(TabletSidebarModel.isShell(session("b", transport = FleetSessionTransport.TERMINAL, adopted = true)))
        assertFalse(TabletSidebarModel.isShell(session("c", transport = FleetSessionTransport.TERMINAL)))
    }

    @Test
    fun chatsMatchSessionsBySessionIdThenConversationIdRespectingHost() {
        val lines = TabletSidebarModel.projectLines(
            projects = listOf(
                project(
                    "app",
                    chats = listOf(
                        ref("1", session = "s1"),
                        ref("2", conversation = "c2"),
                        ref("3", conversation = "c3"),
                    ),
                ),
            ),
            sessions = listOf(session("s1"), session("s2", conversation = "c2")),
        )
        assertEquals(listOf("session:s1", "session:s2", "ref:Chat 3"), chatIds(lines))
        assertFalse(lines.contains(TabletSidebarProjectLine.OtherSessionsHeader))

        // Session on a different Hub host must not match a local project ref
        val crossHost = TabletSidebarModel.projectLines(
            projects = listOf(project("app", chats = listOf(ref("1", session = "s1")))),
            sessions = listOf(session("s1", host = "other")),
        )
        assertEquals(listOf("ref:Chat 1", "session:s1"), chatIds(crossHost))
        assertTrue(crossHost.contains(TabletSidebarProjectLine.OtherSessionsHeader))
    }

    @Test
    fun worktreeChatsAreNestedAndUnclaimedLiveSessionsStayReachable() {
        val tree = project("app", worktrees = listOf(project("app-wt", chats = listOf(ref("1", session = "s1")))))
        val lines = TabletSidebarModel.projectLines(projects = listOf(tree), sessions = listOf(session("s1", awaiting = true)))
        assertEquals(3, lines.size)
        val root = lines[0] as TabletSidebarProjectLine.Folder
        val wt = lines[1] as TabletSidebarProjectLine.Folder
        val chat = lines[2] as TabletSidebarProjectLine.Chat
        assertEquals(0, root.depth)
        assertTrue(root.awaitingApproval)
        assertEquals(1, root.chatCount)
        assertEquals(1, wt.depth)
        assertTrue(wt.awaitingApproval)
        assertEquals(2, chat.depth)

        // Same-directory live session is adopted; elsewhere live stays under Other Sessions; finished stays hidden
        val adoptedLines = TabletSidebarModel.projectLines(
            projects = listOf(project("app")),
            sessions = listOf(
                session("same-dir"),
                session("elsewhere", cwd = "/tmp/x"),
                session("finished", cwd = "/tmp/x", live = false),
            ),
        )
        assertEquals(listOf("session:same-dir", "session:elsewhere"), chatIds(adoptedLines))

        // When projects list failed / is empty, every session stays reachable
        val fallbackLines = TabletSidebarModel.projectLines(
            projects = emptyList(),
            sessions = listOf(session("old", live = false)),
        )
        assertEquals(TabletSidebarProjectLine.OtherSessionsHeader, fallbackLines.first())
        assertEquals(listOf("session:old"), chatIds(fallbackLines))
    }

    @Test
    fun paginationNeverHidesActiveChatsOrProjects() {
        val chats = (1..7).map { ref("$it", live = it == 7) }
        val projects = (1..6).map { project("p$it") } + project("busy", chats = chats)
        val lines = TabletSidebarModel.projectLines(projects = projects, sessions = emptyList())
        assertEquals(listOf("ref:Chat 1", "ref:Chat 2", "ref:Chat 3", "ref:Chat 4", "ref:Chat 7"), chatIds(lines))
        assertTrue(lines.contains(TabletSidebarProjectLine.MoreChats(projects[6].id, hidden = 2, depth = 1)))
        assertEquals(TabletSidebarProjectLine.MoreProjects(hidden = 2), lines.last())

        val expanded = TabletSidebarModel.projectLines(
            projects = projects,
            sessions = emptyList(),
            showAllChatsProjectIds = setOf(projects[6].id),
            showAllProjects = true,
        )
        assertEquals(7, chatIds(expanded).size)
        assertEquals(14, expanded.size)
    }

    @Test
    fun collapsingFolderOrSearchFilteringNeverClearsSelectedRouterTarget() {
        val router = FastPathRouter(InMemoryFastPathPreferenceStore(initialEnabled = true))
        val liveSession = session("s1", busy = true)
        val app = project("app", chats = listOf(ref("1", session = "s1", live = true, busy = true)))
        val target = liveSession.nativeChatTarget!!
        router.selectNativeTarget(target)

        // Collapse folder -> chat row disappears from lines, router target stays untouched
        val collapsed = TabletSidebarModel.projectLines(
            projects = listOf(app),
            sessions = listOf(liveSession),
            collapsedProjectIds = setOf(app.id),
        )
        assertEquals(1, collapsed.size)
        assertEquals(target, router.currentState.selectedTarget)

        // Search filter excludes open chat -> lines empty, router target stays untouched
        val filtered = TabletSidebarModel.projectLines(
            projects = listOf(app),
            sessions = listOf(liveSession),
            searchQuery = "unrelated-filter",
        )
        assertTrue(filtered.isEmpty())
        assertEquals(target, router.currentState.selectedTarget)

        // Search opens collapsed folders and matches chat title or folder name
        val searchByChat = TabletSidebarModel.projectLines(
            projects = listOf(app, project("web", chats = listOf(ref("2")))),
            sessions = emptyList(),
            searchQuery = " CHAT 2 ",
            collapsedProjectIds = setOf(app.id),
        )
        assertEquals(listOf("ref:Chat 2"), chatIds(searchByChat))
    }

    @Test
    fun trailingDotPriorityMatchesWebFourStateScheme() {
        val both = TabletSidebarTrailingDot.resolve(needsYou = true, isRunning = true, isUnread = true, isLiveIdle = true)
        assertEquals(TabletSidebarTrailingDot.APPROVAL, both)
        assertEquals(TabletSidebarDotTone.ORANGE, both.tone)
        assertEquals("Waiting for approval", both.accessibilityLabel)
        assertTrue(both.isVisible)

        val running = TabletSidebarTrailingDot.resolve(needsYou = false, isRunning = true, isUnread = false)
        assertEquals(TabletSidebarTrailingDot.RUNNING, running)
        assertEquals(TabletSidebarDotTone.BLUE, running.tone)
        assertEquals("Running", running.accessibilityLabel)

        val unread = TabletSidebarTrailingDot.resolve(needsYou = false, isRunning = false, isUnread = true, isLiveIdle = true)
        assertEquals(TabletSidebarTrailingDot.UNREAD, unread)
        assertEquals(TabletSidebarDotTone.GREEN, unread.tone)
        assertEquals("Unread reply", unread.accessibilityLabel)

        val runningUnread = TabletSidebarTrailingDot.resolve(needsYou = false, isRunning = true, isUnread = true)
        assertEquals(TabletSidebarTrailingDot.RUNNING, runningUnread)
        assertEquals("Running", runningUnread.accessibilityLabel)

        val liveIdle = TabletSidebarTrailingDot.resolve(needsYou = false, isRunning = false, isUnread = false, isLiveIdle = true)
        assertEquals(TabletSidebarTrailingDot.IDLE, liveIdle)
        assertEquals(TabletSidebarDotTone.YELLOW, liveIdle.tone)
        assertEquals("Live, idle", liveIdle.accessibilityLabel)
        assertFalse(liveIdle.isPulsing)

        val none = TabletSidebarTrailingDot.resolve(needsYou = false, isRunning = false, isUnread = false)
        assertEquals(TabletSidebarTrailingDot.NONE, none)
        assertNull(none.tone)
        assertFalse(none.isVisible)

        // Live & idle session shows steady yellow IDLE; finished shows NONE; collapsed project rolls up highest priority
        assertEquals(TabletSidebarTrailingDot.IDLE, TabletSidebarTrailingDot.forSession(session("idle", live = true, busy = false)))
        assertEquals(TabletSidebarTrailingDot.NONE, TabletSidebarTrailingDot.forSession(session("done", live = false, busy = false)))
        val busyWtSession = session("s-wt", cwd = "/src/app-wt", live = true, busy = true)
        val tree = project("app", worktrees = listOf(project("app-wt", chats = listOf(ref("1", session = "s-wt")))))
        assertEquals(
            TabletSidebarTrailingDot.NONE,
            TabletSidebarTrailingDot.forCollapsedProject(tree, listOf(busyWtSession), isExpanded = true, awaitingApproval = false),
        )
        assertEquals(
            TabletSidebarTrailingDot.RUNNING,
            TabletSidebarTrailingDot.forCollapsedProject(tree, listOf(busyWtSession), isExpanded = false, awaitingApproval = false),
        )
        assertEquals(
            TabletSidebarTrailingDot.APPROVAL,
            TabletSidebarTrailingDot.forCollapsedProject(tree, listOf(busyWtSession), isExpanded = false, awaitingApproval = true),
        )

        // Collapsed Scheduled folder summarizes approval > running > unread
        val schedBusy = FleetPlannerChatItem(chatId = "sc-1", workspaceName = "Ops", isBusy = true)
        val partition = FleetPlannerChatPartition(regular = emptyList(), scheduled = listOf(schedBusy))
        assertEquals(
            TabletSidebarTrailingDot.RUNNING,
            TabletSidebarTrailingDot.forCollapsedScheduledFolder(partition, isExpanded = false),
        )
        assertEquals(
            TabletSidebarTrailingDot.APPROVAL,
            TabletSidebarTrailingDot.forCollapsedScheduledFolder(partition, isExpanded = false, pendingApprovalChatIds = setOf("sc-1")),
        )
        assertEquals(
            TabletSidebarTrailingDot.NONE,
            TabletSidebarTrailingDot.forCollapsedScheduledFolder(partition, isExpanded = true, pendingApprovalChatIds = setOf("sc-1")),
        )
    }

    @Test
    fun topSummaryBuildsConditionalAttentionRowsAndWipesWhenLocked() {
        val hosts = listOf(
            FleetHostItem(id = "h1", label = "Primary", isDefault = true, online = true, runningCount = 2, pendingApprovalsCount = 1),
            FleetHostItem(id = "h2", label = "GPU Box", online = true, runningCount = 1, pendingApprovalsCount = 3),
        )
        val active = TabletSidebarTopSummary.build(
            isLocked = false,
            isHub = true,
            hosts = hosts,
            selectedHostId = "h1",
            sessions = listOf(session("s1", busy = true)),
            plannerChats = emptyList(),
            homePendingApprovalsCount = 1,
            inboxApprovalsCount = 1,
            inboxBrowserHelpsCount = 2,
            homeBrowsersPendingHelpCount = 0,
            failedCiCount = 1,
            dueReviewsCount = 4,
            uncheckedDigestCount = 1,
            isOnline = true,
            isOfflineReaderEnabled = true,
            offlineCachedNoteCount = 5,
            offlinePendingMasteryCount = 0,
            offlineConflictMasteryCount = 1,
        )

        assertEquals(3, active.otherHubHostApprovalsCount)
        assertEquals("Approvals waiting on GPU Box (3)", active.otherHubHostApprovalsTooltip)
        assertEquals(3, active.activityRunningCount)
        assertEquals(4 + 2 + 1 + 4 + 1, active.inboxCount)
        assertTrue(active.inboxNeedsYou)
        assertEquals(TabletSidebarTrailingDot.APPROVAL, active.inboxDot)
        assertEquals(
            listOf(
                TabletSidebarAttentionToolKind.OPS_CONSOLE,
                TabletSidebarAttentionToolKind.SHARED_BROWSERS,
                TabletSidebarAttentionToolKind.FLASHCARDS,
                TabletSidebarAttentionToolKind.OFFLINE_READER,
            ),
            active.attentionRows.map { it.kind },
        )

        // Quiet state has zero attention rows and zero dots
        val quiet = TabletSidebarTopSummary.build(
            isLocked = false,
            isHub = false,
            hosts = emptyList(),
            selectedHostId = null,
            sessions = emptyList(),
            plannerChats = emptyList(),
            homePendingApprovalsCount = 0,
            inboxApprovalsCount = 0,
            inboxBrowserHelpsCount = 0,
            homeBrowsersPendingHelpCount = 0,
            failedCiCount = 0,
            dueReviewsCount = 0,
            uncheckedDigestCount = 0,
            isOnline = true,
            isOfflineReaderEnabled = false,
            offlineCachedNoteCount = 0,
            offlinePendingMasteryCount = 0,
            offlineConflictMasteryCount = 0,
        )
        assertTrue(quiet.attentionRows.isEmpty())
        assertEquals(0, quiet.inboxCount)
        assertEquals(TabletSidebarTrailingDot.NONE, quiet.inboxDot)

        // Offline + cached notes surfaces Offline Reader row
        val offline = TabletSidebarTopSummary.build(
            isLocked = false,
            isHub = false,
            hosts = emptyList(),
            selectedHostId = null,
            sessions = emptyList(),
            plannerChats = emptyList(),
            homePendingApprovalsCount = 0,
            inboxApprovalsCount = 0,
            inboxBrowserHelpsCount = 0,
            homeBrowsersPendingHelpCount = 0,
            failedCiCount = 0,
            dueReviewsCount = 0,
            uncheckedDigestCount = 0,
            isOnline = false,
            isOfflineReaderEnabled = true,
            offlineCachedNoteCount = 3,
            offlinePendingMasteryCount = 0,
            offlineConflictMasteryCount = 0,
        )
        assertEquals(listOf(TabletSidebarAttentionToolKind.OFFLINE_READER), offline.attentionRows.map { it.kind })
        assertEquals("Offline", offline.attentionRows.single().detailLabel)

        // Locked MUST redact everything to EMPTY
        val locked = TabletSidebarTopSummary.build(
            isLocked = true,
            isHub = true,
            hosts = hosts,
            selectedHostId = "h1",
            sessions = listOf(session("s1", busy = true, awaiting = true)),
            plannerChats = emptyList(),
            homePendingApprovalsCount = 5,
            inboxApprovalsCount = 5,
            inboxBrowserHelpsCount = 2,
            homeBrowsersPendingHelpCount = 2,
            failedCiCount = 3,
            dueReviewsCount = 7,
            uncheckedDigestCount = 2,
            isOnline = false,
            isOfflineReaderEnabled = true,
            offlineCachedNoteCount = 10,
            offlinePendingMasteryCount = 2,
            offlineConflictMasteryCount = 1,
        )
        assertEquals(TabletSidebarTopSummary.EMPTY, locked)
    }
}
