package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM unit tests for [SessionTabModel] (`PA-453`). */
class SessionTabModelTest {

    private fun coding(id: String, hostId: String? = null, title: String = "Session $id") =
        FastPathTargetSelection.CodingSession(
            sessionId = id,
            hostId = hostId,
            title = title,
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
        )

    private fun planner(id: String, hostId: String? = null, title: String = "Chat $id") =
        FastPathTargetSelection.PlannerChat(
            chatId = id,
            hostId = hostId,
            title = title,
            workspaceName = "Assistant",
        )

    private fun terminal(id: String, hostId: String? = null) =
        FastPathTargetSelection.TerminalSession(
            sessionId = id,
            hostId = hostId,
            title = "Shell $id",
            cwd = "/repo",
        )

    private fun vault(id: String, hostId: String? = null, initialNote: String? = null) =
        FastPathTargetSelection.NotesVault(
            vaultId = id,
            hostId = hostId,
            name = "Vault $id",
            initialNotePath = initialNote,
        )

    private fun docWs(id: String, hostId: String? = null) =
        FastPathTargetSelection.DocWorkspace(
            workspaceId = id,
            hostId = hostId,
            name = "Docs $id",
        )

    @Test
    fun tabBarHiddenWithFewerThanTwoTabsOrLocked() {
        var state = SessionTabState()
        assertFalse(state.shouldShowTabBar)

        val (s1, _) = state.openPreview(coding("s1"))
        state = s1
        assertFalse(state.shouldShowTabBar)
        assertEquals(1, state.tabs.size)

        val (s2, _) = state.openPermanent(planner("p1"))
        state = s2
        assertTrue(state.shouldShowTabBar)
        assertEquals(2, state.tabs.size)

        val (lockedState, lockMut) = state.setLocked(true)
        assertFalse(lockedState.shouldShowTabBar)
        assertTrue(lockedState.tabs.isEmpty())
        assertEquals(2, lockMut.closedTabIds.size)
        assertNull(lockedState.activeTab)
    }

    @Test
    fun previewTabReplacesInPlaceUnlessDirtyOrProtected() {
        val t1 = coding("s1")
        val t2 = coding("s2")
        val t3 = vault("v1")
        val t4 = docWs("d1")

        var state = SessionTabState()
        state = state.openPreview(t1).first
        assertEquals(1, state.tabs.size)
        assertTrue(state.tabs[0].isPreview)

        // Single-tap replaces preview slot in place
        val (s2, mut2) = state.openPreview(t2)
        state = s2
        assertEquals(1, state.tabs.size)
        assertEquals(t2.id, state.tabs[0].id)
        assertTrue(state.tabs[0].isPreview)
        assertEquals(listOf(t1.id), mut2.closedTabIds)

        // Dedupe re-opening same target preserves preview state
        val (s2Again, mutAgain) = state.openPreview(t2)
        state = s2Again
        assertEquals(1, state.tabs.size)
        assertTrue(mutAgain.closedTabIds.isEmpty())

        // Opening permanent promotes preview in place when matching, or appends
        state = state.openPermanent(t3).first
        assertEquals(2, state.tabs.size)
        assertTrue(state.tabs[0].isPreview)
        assertFalse(state.tabs[1].isPreview)

        // Dirty/protected preview is promoted to permanent instead of overwritten
        val (sProtected, mutProtected) = state.openPreview(t4, protectedPreviewIds = setOf(t2.id))
        state = sProtected
        assertEquals(3, state.tabs.size)
        assertFalse(state.tabs[0].isPreview)
        assertEquals(t2.id, state.tabs[0].id)
        assertTrue(state.tabs[2].isPreview)
        assertEquals(t4.id, state.tabs[2].id)
        assertTrue(mutProtected.closedTabIds.isEmpty())

        // Double-tap / editing pins preview tab in place
        val (sPinned, didPin) = state.pinPreviewTab(t4.id)
        assertTrue(didPin)
        assertFalse(sPinned.tab(t4.id)!!.isPreview)
    }

    @Test
    fun closeTabFocusesNeighborAndCloseOthersKeepsTarget() {
        val t1 = coding("s1")
        val t2 = planner("p2")
        val t3 = terminal("sh3")
        var state = SessionTabState()
        state = state.openPermanent(t1).first
        state = state.openPermanent(t2).first
        state = state.openPermanent(t3).first
        state = state.selectTab(t2.id).first

        // Closing active middle tab focuses neighbor sliding into its slot (t3)
        val (afterCloseMid, mutMid) = state.closeTab(t2.id)
        assertEquals(listOf(t1.id, t3.id), afterCloseMid.tabs.map { it.id })
        assertEquals(t3.id, afterCloseMid.activeTabId)
        assertEquals(listOf(t2.id), mutMid.closedTabIds)

        // Closing last active tab focuses preceding tab (t1)
        val (afterCloseLast, _) = afterCloseMid.closeTab(t3.id)
        assertEquals(t1.id, afterCloseLast.activeTabId)

        // Close others keeps only keepId (and any protected IDs)
        var multi = SessionTabState()
        multi = multi.openPermanent(t1).first
        multi = multi.openPermanent(t2).first
        multi = multi.openPermanent(t3).first
        val (afterCloseOthers, mutOthers) = multi.closeOtherTabs(keepingId = t2.id)
        assertEquals(listOf(t2.id), afterCloseOthers.tabs.map { it.id })
        assertEquals(t2.id, afterCloseOthers.activeTabId)
        assertEquals(listOf(t1.id, t3.id), mutOthers.closedTabIds)
    }

    @Test
    fun boundedLruEvictsOldestUnprotectedAndRespectsEvictionProtection() {
        var state = SessionTabState(maxConnectedTabs = 2)
        val t1 = coding("s1")
        val t2 = coding("s2")
        val t3 = coding("s3")
        val t4 = coding("s4")

        state = state.openPermanent(t1).first
        state = state.openPermanent(t2).first
        assertEquals(listOf(t1.id, t2.id), state.connectedTabIds)

        // Opening t3 while t1 is protected evicts t2 instead of t1
        val (s3, mut3) = state.openPermanent(t3, evictionProtectedIds = setOf(t1.id))
        state = s3
        assertEquals(listOf(t2.id), mut3.evictedTabIds)
        assertTrue(state.isConnected(t1.id))
        assertTrue(state.isConnected(t3.id))
        assertFalse(state.isConnected(t2.id))

        // Opening t4 while both t1 and t3 are protected allows temporary overage without silent drop
        val (s4, mut4) = state.openPermanent(t4, evictionProtectedIds = setOf(t1.id, t3.id))
        state = s4
        assertTrue(mut4.evictedTabIds.isEmpty())
        assertEquals(3, state.connectedTabIds.size)

        // Once t1 becomes idle, evictExcessConnectedTabs trims back down to cap=2
        val (sTrimmed, mutTrimmed) = state.evictExcessConnectedTabs(evictionProtectedIds = setOf(t3.id))
        assertEquals(listOf(t1.id), mutTrimmed.evictedTabIds)
        assertEquals(listOf(t3.id, t4.id), sTrimmed.connectedTabIds)
    }

    @Test
    fun spansMultipleHostsOnlyWhenTabsSpanDifferentHosts() {
        var state = SessionTabState()
        state = state.openPermanent(coding("s1", hostId = "h1")).first
        state = state.openPermanent(coding("s2", hostId = "h1")).first
        assertFalse(state.spansMultipleHosts)

        state = state.openPermanent(coding("s3", hostId = "h2")).first
        assertTrue(state.spansMultipleHosts)
    }

    @Test
    fun statusDotResolverCoversBothConnectedAndEvictedTabsWithOrangeBeforeBlue() {
        val t1 = coding("s1", hostId = "h1")
        val tab1 = SessionTab(target = t1, isPreview = false)
        val busySession = FleetSessionItem(
            sessionId = "s1",
            hostId = "h1",
            title = "Fix bug",
            agent = "claude",
            agentDisplayName = "Claude",
            cwd = "/repo",
            workspaceLabel = "repo",
            transport = FleetSessionTransport.STRUCTURED,
            status = "running",
            isLive = true,
            isBusy = true,
            awaitingApproval = false,
            unread = false,
        )
        // Evicted tab (connectedLiveStatus == null) still resolves blue running dot from fleet
        val blueDot = SessionTabStatusResolver.resolveDot(
            tab = tab1,
            sessions = listOf(busySession),
            shells = emptyList(),
            plannerChats = emptyList(),
            projects = emptyList(),
            connectedLiveStatus = null,
            isLocked = false,
        )
        assertEquals(TabletSidebarDotTone.BLUE, blueDot.tone)

        // Orange (needsYou) beats blue
        val orangeDot = SessionTabStatusResolver.resolveDot(
            tab = tab1,
            sessions = listOf(busySession),
            shells = emptyList(),
            plannerChats = emptyList(),
            projects = emptyList(),
            connectedLiveStatus = TabConnectedLiveStatus(needsYou = true, isRunning = true),
            isLocked = false,
        )
        assertEquals(TabletSidebarDotTone.ORANGE, orangeDot.tone)

        // Locked always hides dot
        val lockedDot = SessionTabStatusResolver.resolveDot(
            tab = tab1,
            sessions = listOf(busySession),
            shells = emptyList(),
            plannerChats = emptyList(),
            projects = emptyList(),
            connectedLiveStatus = TabConnectedLiveStatus(needsYou = true),
            isLocked = true,
        )
        assertEquals(TabletSidebarTrailingDot.NONE, lockedDot)

        // Live & idle session tab surfaces steady yellow IDLE
        val idleSession = busySession.copy(isBusy = false, unread = false, awaitingApproval = false)
        val idleDot = SessionTabStatusResolver.resolveDot(
            tab = tab1,
            sessions = listOf(idleSession),
            shells = emptyList(),
            plannerChats = emptyList(),
            projects = emptyList(),
            isLocked = false,
        )
        assertEquals(TabletSidebarTrailingDot.IDLE, idleDot)
        assertEquals(TabletSidebarDotTone.YELLOW, idleDot.tone)

        // Unread session tab surfaces pulsing green UNREAD
        val unreadSession = idleSession.copy(unread = true)
        val unreadDot = SessionTabStatusResolver.resolveDot(
            tab = tab1,
            sessions = listOf(unreadSession),
            shells = emptyList(),
            plannerChats = emptyList(),
            projects = emptyList(),
            isLocked = false,
        )
        assertEquals(TabletSidebarTrailingDot.UNREAD, unreadDot)
        assertEquals(TabletSidebarDotTone.GREEN, unreadDot.tone)
    }

    @Test
    fun unsavedNoteClosePlannerPausesOnDirtyNotesTab() {
        val t1 = coding("s1")
        val t2 = vault("v1", hostId = "h1", initialNote = "daily.md")
        val t3 = planner("p3")
        var state = SessionTabState()
        state = state.openPermanent(t1).first
        state = state.openPermanent(t2).first
        state = state.openPermanent(t3).first

        val dirty = TabUnsavedNoteSnapshot(
            vaultId = "v1",
            hostId = "h1",
            summary = "daily.md",
            canSave = true,
            hasConflict = false,
        )
        val plan = SessionTabClosePlanner.planClose(
            candidateTabIds = listOf(t1.id, t2.id, t3.id),
            state = state,
            unsavedNote = dirty,
        )
        assertTrue(plan is TabCloseActionPlan.CloseCleanThenPrompt)
        val promptPlan = plan as TabCloseActionPlan.CloseCleanThenPrompt
        assertEquals(listOf(t1.id), promptPlan.cleanTabIds)
        assertEquals(t2.id, promptPlan.dirtyTabId)
        assertEquals(listOf(t3.id), promptPlan.remainingAfterDirty)
    }

    @Test
    fun dragMidpointLayoutAndReorderStateHandleMovesAndCancel() {
        val frames = listOf(
            TabFrameBounds(0.0, 100.0),   // mid 50
            TabFrameBounds(100.0, 100.0), // mid 150
            TabFrameBounds(200.0, 100.0), // mid 250
        )
        assertEquals(2, SessionTabDragLayout.targetIndex(pointerX = 260.0, fromIndex = 0, tabFrames = frames))
        assertEquals(0, SessionTabDragLayout.targetIndex(pointerX = 40.0, fromIndex = 2, tabFrames = frames))
        assertEquals(1, SessionTabDragLayout.targetIndex(pointerX = 140.0, fromIndex = 1, tabFrames = frames))

        val (started, token) = TabReorderDragState().beginDrag("t1", isLocked = false)
        assertNotNull(token)
        assertEquals("t1", started.draggingTabId)
        val moved = started.updateTranslation(18.0)
        assertEquals(18.0, moved.dragTranslationX, 1e-6)
        val reconciled = moved.reconcileTabs(setOf("t2", "t3"))
        assertNull(reconciled.draggingTabId)

        // Blocked while locked
        val (lockedDrag, lockedToken) = TabReorderDragState().beginDrag("t1", isLocked = true)
        assertNull(lockedToken)
        assertNull(lockedDrag.draggingTabId)
    }

    @Test
    fun activeServerContextKeyDetectsSwitchAndUrlEdit() {
        val a1 = ActiveServerContextKey("srv-1", "https://a.local")
        val a2 = ActiveServerContextKey("srv-1", "https://a2.local")
        val b1 = ActiveServerContextKey("srv-2", "https://b.local")
        val none = ActiveServerContextKey(null, null)

        assertFalse(ActiveServerContextKey.requiresServerSwitchWipe(none, a1))
        assertFalse(ActiveServerContextKey.requiresServerSwitchWipe(a1, a1))
        assertTrue(ActiveServerContextKey.requiresServerSwitchWipe(a1, b1))
        assertTrue(ActiveServerContextKey.requiresServerSwitchWipe(a1, a2))
        assertTrue(ActiveServerContextKey.requiresUrlEditWipe(a1, a2))
        assertFalse(ActiveServerContextKey.requiresUrlEditWipe(a1, b1))
    }
}
