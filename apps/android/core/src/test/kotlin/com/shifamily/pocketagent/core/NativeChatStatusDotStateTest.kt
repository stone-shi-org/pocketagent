package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeChatStatusDotStateTest {

    @Test
    fun fourStatePriorityOrderTonesPulseCyclesAndAccessibilityLabels() {
        assertTrue(NativeChatStatusDotState.NONE.priority < NativeChatStatusDotState.IDLE.priority)
        assertTrue(NativeChatStatusDotState.IDLE.priority < NativeChatStatusDotState.UNREAD.priority)
        assertTrue(NativeChatStatusDotState.UNREAD.priority < NativeChatStatusDotState.RUNNING.priority)
        assertTrue(NativeChatStatusDotState.RUNNING.priority < NativeChatStatusDotState.APPROVAL.priority)

        // Approval: orange, 0.9s pulsing
        assertEquals(NativeChatStatusDotTone.ORANGE, NativeChatStatusDotState.APPROVAL.tone)
        assertEquals(900, NativeChatStatusDotState.APPROVAL.pulseDurationMillis)
        assertTrue(NativeChatStatusDotState.APPROVAL.isPulsing)
        assertTrue(NativeChatStatusDotState.APPROVAL.isVisible)
        assertEquals("Waiting for approval", NativeChatStatusDotState.APPROVAL.accessibilityLabel)

        // Running: blue, 1.2s pulsing
        assertEquals(NativeChatStatusDotTone.BLUE, NativeChatStatusDotState.RUNNING.tone)
        assertEquals(1200, NativeChatStatusDotState.RUNNING.pulseDurationMillis)
        assertTrue(NativeChatStatusDotState.RUNNING.isPulsing)
        assertTrue(NativeChatStatusDotState.RUNNING.isVisible)
        assertEquals("Running", NativeChatStatusDotState.RUNNING.accessibilityLabel)

        // Unread: green, 1.6s pulsing
        assertEquals(NativeChatStatusDotTone.GREEN, NativeChatStatusDotState.UNREAD.tone)
        assertEquals(1600, NativeChatStatusDotState.UNREAD.pulseDurationMillis)
        assertTrue(NativeChatStatusDotState.UNREAD.isPulsing)
        assertTrue(NativeChatStatusDotState.UNREAD.isVisible)
        assertEquals("Unread reply", NativeChatStatusDotState.UNREAD.accessibilityLabel)

        // Live & idle: yellow, steady (not pulsing)
        assertEquals(NativeChatStatusDotTone.YELLOW, NativeChatStatusDotState.IDLE.tone)
        assertNull(NativeChatStatusDotState.IDLE.pulseDurationMillis)
        assertFalse(NativeChatStatusDotState.IDLE.isPulsing)
        assertTrue(NativeChatStatusDotState.IDLE.isVisible)
        assertEquals("Live, idle", NativeChatStatusDotState.IDLE.accessibilityLabel)

        // None: hidden
        assertNull(NativeChatStatusDotState.NONE.tone)
        assertNull(NativeChatStatusDotState.NONE.pulseDurationMillis)
        assertFalse(NativeChatStatusDotState.NONE.isPulsing)
        assertFalse(NativeChatStatusDotState.NONE.isVisible)
        assertNull(NativeChatStatusDotState.NONE.accessibilityLabel)

        // Highest priority rollup helper
        assertEquals(NativeChatStatusDotState.NONE, NativeChatStatusDotState.highestPriority(emptyList()))
        assertEquals(
            NativeChatStatusDotState.IDLE,
            NativeChatStatusDotState.highestPriority(listOf(NativeChatStatusDotState.NONE, NativeChatStatusDotState.IDLE)),
        )
        assertEquals(
            NativeChatStatusDotState.UNREAD,
            NativeChatStatusDotState.highestPriority(listOf(NativeChatStatusDotState.IDLE, NativeChatStatusDotState.UNREAD)),
        )
        assertEquals(
            NativeChatStatusDotState.RUNNING,
            NativeChatStatusDotState.highestPriority(
                listOf(NativeChatStatusDotState.UNREAD, NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.IDLE),
            ),
        )
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.highestPriority(
                listOf(
                    NativeChatStatusDotState.IDLE,
                    NativeChatStatusDotState.RUNNING,
                    NativeChatStatusDotState.APPROVAL,
                    NativeChatStatusDotState.UNREAD,
                ),
            ),
        )
    }

    @Test
    fun codingSessionsAndShellsMatchProtocolChatDotState() {
        // Non-live coding session always returns NONE regardless of stale flags
        val finished = makeSession(id = "fin", live = false, busy = true, awaiting = true, unread = true)
        assertEquals(NativeChatStatusDotState.NONE, NativeChatStatusDotState.forSession(finished))

        // Live priority order: approval > running > unread > idle
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.forSession(makeSession(id = "s1", live = true, busy = true, awaiting = true, unread = true)),
        )
        assertEquals(
            NativeChatStatusDotState.RUNNING,
            NativeChatStatusDotState.forSession(makeSession(id = "s2", live = true, busy = true, awaiting = false, unread = true)),
        )
        assertEquals(
            NativeChatStatusDotState.UNREAD,
            NativeChatStatusDotState.forSession(makeSession(id = "s3", live = true, busy = false, awaiting = false, unread = true)),
        )
        assertEquals(
            NativeChatStatusDotState.IDLE,
            NativeChatStatusDotState.forSession(makeSession(id = "s4", live = true, busy = false, awaiting = false, unread = false)),
        )

        // Pending approval override upgrades live session to APPROVAL
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.forSession(
                makeSession(id = "s5", live = true, busy = false),
                hasPendingApprovalOverride = true,
            ),
        )

        // Shells & adopted PTY sessions follow the same 4-state scheme
        assertEquals(
            NativeChatStatusDotState.IDLE,
            NativeChatStatusDotState.forSession(
                makeSession(id = "sh1", agent = "shell", transport = FleetSessionTransport.TERMINAL, live = true),
            ),
        )
        assertEquals(
            NativeChatStatusDotState.IDLE,
            NativeChatStatusDotState.forSession(
                makeSession(id = "sh2", transport = FleetSessionTransport.TERMINAL, live = true, adopted = true),
            ),
        )
        assertEquals(
            NativeChatStatusDotState.RUNNING,
            NativeChatStatusDotState.forSession(
                makeSession(id = "sh3", agent = "shell", transport = FleetSessionTransport.TERMINAL, live = true, busy = true),
            ),
        )
        assertEquals(
            NativeChatStatusDotState.NONE,
            NativeChatStatusDotState.forSession(
                makeSession(id = "sh4", agent = "shell", transport = FleetSessionTransport.TERMINAL, live = false),
            ),
        )
    }

    @Test
    fun plannerChatsMatchProtocolPlannerChatDotState() {
        // Read non-busy Pocket Agent chat has NO dot (never IDLE)
        val quiet = FleetPlannerChatItem(chatId = "p0", workspaceName = "Default")
        assertEquals(NativeChatStatusDotState.NONE, NativeChatStatusDotState.forPlannerChat(quiet))

        val unread = FleetPlannerChatItem(chatId = "p1", workspaceName = "Default", unread = true)
        assertEquals(NativeChatStatusDotState.UNREAD, NativeChatStatusDotState.forPlannerChat(unread))

        val busy = FleetPlannerChatItem(chatId = "p2", workspaceName = "Default", isBusy = true, unread = true)
        assertEquals(NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.forPlannerChat(busy))

        val wakeTimer = FleetPlannerChatItem(
            chatId = "p3",
            workspaceName = "Default",
            unread = true,
            hasPendingWakeTimer = true,
        )
        val subagents = FleetPlannerChatItem(
            chatId = "p4",
            workspaceName = "Default",
            pendingSubagentsCount = 2,
        )
        assertEquals(NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.forPlannerChat(wakeTimer))
        assertEquals(NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.forPlannerChat(subagents))

        val approval = FleetPlannerChatItem(
            chatId = "p5",
            workspaceName = "Default",
            isBusy = true,
            awaitingApproval = true,
            unread = true,
            hasPendingWakeTimer = true,
            pendingSubagentsCount = 1,
        )
        assertEquals(NativeChatStatusDotState.APPROVAL, NativeChatStatusDotState.forPlannerChat(approval))
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.forPlannerChat(quiet, hasPendingApprovalOverride = true),
        )
    }

    @Test
    fun collapsedProjectAndScheduledFolderRollupPriority() {
        val finishedRef = makeRef(id = "r-fin", live = false)
        val idleRef = makeRef(id = "r-idle", session = "s-idle", live = true)
        val unreadRef = makeRef(id = "r-unread", session = "s-unread", live = true, unread = true)
        val runningRef = makeRef(id = "r-run", session = "s-run", live = true, busy = true)
        val approvalRef = makeRef(id = "r-apr", session = "s-apr", live = true, awaiting = true)

        val idleSession = makeSession(id = "s-idle", cwd = "/src/app", live = true)
        val unreadSession = makeSession(id = "s-unread", cwd = "/src/app-wt", live = true, unread = true)
        val runningSession = makeSession(id = "s-run", cwd = "/src/app-wt", live = true, busy = true)
        val approvalSession = makeSession(id = "s-apr", cwd = "/src/app-wt", live = true, busy = true, awaiting = true)

        // Finished chats only -> NONE
        assertEquals(
            NativeChatStatusDotState.NONE,
            NativeChatStatusDotState.forCollapsedProject(
                project = makeProject("app", chats = listOf(finishedRef)),
                sessions = emptyList(),
                isExpanded = false,
            ),
        )

        // Live & idle child -> steady yellow IDLE when collapsed, NONE when expanded
        val idleProject = makeProject("app", chats = listOf(finishedRef, idleRef))
        assertEquals(
            NativeChatStatusDotState.IDLE,
            NativeChatStatusDotState.forCollapsedProject(idleProject, listOf(idleSession), isExpanded = false),
        )
        assertEquals(
            NativeChatStatusDotState.NONE,
            NativeChatStatusDotState.forCollapsedProject(idleProject, listOf(idleSession), isExpanded = true),
        )

        // Unread child in nested worktree beats idle in root -> UNREAD
        val unreadTree = makeProject("app", chats = listOf(idleRef), worktrees = listOf(makeProject("app-wt", chats = listOf(unreadRef))))
        assertEquals(
            NativeChatStatusDotState.UNREAD,
            NativeChatStatusDotState.forCollapsedProject(unreadTree, listOf(idleSession, unreadSession), isExpanded = false),
        )

        // Running beats unread + idle -> RUNNING
        val runningTree = makeProject(
            "app",
            chats = listOf(idleRef),
            worktrees = listOf(makeProject("app-wt", chats = listOf(unreadRef, runningRef))),
        )
        assertEquals(
            NativeChatStatusDotState.RUNNING,
            NativeChatStatusDotState.forCollapsedProject(
                runningTree,
                listOf(idleSession, unreadSession, runningSession),
                isExpanded = false,
            ),
        )

        // Approval beats running + unread + idle -> APPROVAL
        val approvalTree = makeProject(
            "app",
            chats = listOf(idleRef),
            worktrees = listOf(makeProject("app-wt", chats = listOf(unreadRef, runningRef, approvalRef))),
        )
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.forCollapsedProject(
                approvalTree,
                listOf(idleSession, unreadSession, runningSession, approvalSession),
                isExpanded = false,
            ),
        )

        // Same-cwd adopted live session rolls up cleanly
        val adoptedSession = makeSession(id = "s-adopted", cwd = "/src/app", live = true, unread = true)
        assertEquals(
            NativeChatStatusDotState.UNREAD,
            NativeChatStatusDotState.forCollapsedProject(
                makeProject("app"),
                listOf(adoptedSession),
                isExpanded = false,
            ),
        )

        // Collapsed Scheduled Pocket Agents folder: approval > running > unread > none
        val quiet = FleetPlannerChatItem(chatId = "sc-0", workspaceName = "Ops")
        val unreadPlanner = FleetPlannerChatItem(chatId = "sc-1", workspaceName = "Ops", unread = true)
        val waitingPlanner = FleetPlannerChatItem(chatId = "sc-2", workspaceName = "Ops", hasPendingWakeTimer = true)
        val approvalPlanner = FleetPlannerChatItem(chatId = "sc-3", workspaceName = "Ops", awaitingApproval = true)

        assertEquals(
            NativeChatStatusDotState.NONE,
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(emptyList(), listOf(quiet)),
                isExpanded = false,
            ),
        )
        assertEquals(
            NativeChatStatusDotState.UNREAD,
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(emptyList(), listOf(quiet, unreadPlanner)),
                isExpanded = false,
            ),
        )
        assertEquals(
            NativeChatStatusDotState.RUNNING,
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(emptyList(), listOf(unreadPlanner, waitingPlanner)),
                isExpanded = false,
            ),
        )
        assertEquals(
            NativeChatStatusDotState.APPROVAL,
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(emptyList(), listOf(unreadPlanner, waitingPlanner, approvalPlanner)),
                isExpanded = false,
            ),
        )
        assertEquals(
            NativeChatStatusDotState.NONE,
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(emptyList(), listOf(approvalPlanner)),
                isExpanded = true,
            ),
        )
    }

    @Test
    fun fleetClientDecodesPlannerPendingWakeTimerAndSubagentsCount() = runTest {
        val profile = ServerProfile(
            id = "srv-standalone",
            name = "Standalone",
            urlString = "https://agent.example.test",
            kind = ServerKind.STANDALONE,
            createdAtEpochMs = 1_700_000_000_000L,
        )
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                val body = when {
                    request.url.endsWith("/api/projects") -> """{"projects":[],"shells":[]}"""
                    request.url.endsWith("/api/sessions") -> """{"sessions":[]}"""
                    request.url.endsWith("/api/notes/vaults") -> """{"vaults":[]}"""
                    request.url.endsWith("/api/planner/chats") -> """
                        {
                          "chats": [
                            {
                              "id": "p-timer",
                              "workspaceName": "Default",
                              "busy": false,
                              "awaitingApproval": false,
                              "unread": false,
                              "pendingWakeTimer": { "dueAt": 1700000100000, "delaySeconds": 60 },
                              "pendingSubagentsCount": 0
                            },
                            {
                              "id": "p-sub",
                              "workspaceName": "Default",
                              "busy": false,
                              "awaitingApproval": false,
                              "unread": false,
                              "pendingWakeTimer": null,
                              "pendingSubagentsCount": 2
                            },
                            {
                              "id": "p-quiet",
                              "workspaceName": "Default",
                              "busy": false,
                              "awaitingApproval": false,
                              "unread": false,
                              "pendingWakeTimer": null,
                              "pendingSubagentsCount": 0
                            }
                          ]
                        }
                    """.trimIndent()
                    else -> "{}"
                }
                return HttpResponse(200, body.toByteArray())
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val client = NativeFleetClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=test-cookie" },
        )
        val snap = client.fetchHomeSnapshot(profile)
        val byId = snap.plannerChats.associateBy { it.chatId }

        val timerChat = byId.getValue("p-timer")
        assertTrue(timerChat.hasPendingWakeTimer)
        assertEquals(0, timerChat.pendingSubagentsCount)
        assertEquals(NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.forPlannerChat(timerChat))

        val subChat = byId.getValue("p-sub")
        assertFalse(subChat.hasPendingWakeTimer)
        assertEquals(2, subChat.pendingSubagentsCount)
        assertEquals(NativeChatStatusDotState.RUNNING, NativeChatStatusDotState.forPlannerChat(subChat))

        val quietChat = byId.getValue("p-quiet")
        assertFalse(quietChat.hasPendingWakeTimer)
        assertEquals(0, quietChat.pendingSubagentsCount)
        assertEquals(NativeChatStatusDotState.NONE, NativeChatStatusDotState.forPlannerChat(quietChat))
    }

    private fun makeSession(
        id: String,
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
        title = "Session $id",
        agent = agent,
        agentDisplayName = if (agent == "shell") "Shell" else "Claude Code",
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

    private fun makeRef(
        id: String,
        session: String? = null,
        live: Boolean = false,
        busy: Boolean = false,
        awaiting: Boolean = false,
        unread: Boolean = false,
    ): FleetProjectChatRef = FleetProjectChatRef(
        rawId = id,
        sessionId = session,
        title = "Chat $id",
        agentDisplayName = "Claude Code",
        isLive = live,
        isBusy = busy,
        awaitingApproval = awaiting,
        unread = unread,
        cwd = "/src/app",
    )

    private fun makeProject(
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
}
