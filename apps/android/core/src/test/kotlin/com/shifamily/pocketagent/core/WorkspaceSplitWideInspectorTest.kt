package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM unit tests for PA-453 wide tablet 5-tab inspector layout, queue, scroll memory, and route parsing. */
class WorkspaceSplitWideInspectorTest {

    @Test
    fun wideTabletShrinkingYieldsInspectorBeforeSidebarAndPortraitAlwaysUsesSheet() {
        // 1280x800 landscape tablet: sidebar docks (~304 dp), detail = 976 dp >= 660 dp -> inspector docks!
        assertTrue(TabletWideLayoutPolicy.canDockSidebar(1280, 800))
        assertEquals(
            WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE,
            TabletWideLayoutPolicy.inspectorPresentationMode(1280, 800, isSidebarOpen = true),
        )

        // Shrinking landscape window (900x700): sidebar still docks (>= 760 dp, width=252+16=268),
        // detail = 632 dp < 660 dp -> inspector yields to SHEET FIRST while sidebar stays docked!
        assertTrue(TabletWideLayoutPolicy.canDockSidebar(900, 700))
        assertEquals(
            WorkspaceSplitPresentationMode.SHEET,
            TabletWideLayoutPolicy.inspectorPresentationMode(900, 700, isSidebarOpen = true),
        )
        // Hiding the sidebar in 900x700 restores detail = 900 dp >= 660 dp -> inspector docks!
        assertEquals(
            WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE,
            TabletWideLayoutPolicy.inspectorPresentationMode(900, 700, isSidebarOpen = false),
        )

        // Even narrower landscape (720x600): sidebar collapses to overlay (< 760 dp)
        assertFalse(TabletWideLayoutPolicy.canDockSidebar(720, 600))

        // Portrait ALWAYS presents inspector as SHEET regardless of width
        assertEquals(
            WorkspaceSplitPresentationMode.SHEET,
            TabletWideLayoutPolicy.inspectorPresentationMode(800, 1280, isSidebarOpen = false),
        )
        assertEquals(
            WorkspaceSplitPresentationMode.SHEET,
            TabletWideLayoutPolicy.inspectorPresentationMode(1000, 1400, isSidebarOpen = false),
        )
    }

    @Test
    fun wideTabsDefaultToInfoAndLandscapeRatioDefaultsToSixtyTwoPercent() {
        assertEquals(
            listOf(
                WorkspaceInspectorTab.INFO,
                WorkspaceInspectorTab.DIFF,
                WorkspaceInspectorTab.CODE,
                WorkspaceInspectorTab.ARTIFACTS,
                WorkspaceInspectorTab.TERMINAL,
            ),
            WorkspaceInspectorTab.WIDE_TABS,
        )
        assertEquals("Changes", WorkspaceInspectorTab.DIFF.wideTitle)
        assertEquals("Files", WorkspaceInspectorTab.CODE.wideTitle)

        val prefs = InMemoryWorkspaceSplitPreferenceStore()
        assertEquals(WorkspaceInspectorTab.INFO, prefs.loadTab(WorkspaceDeviceClass.TABLET_LANDSCAPE))
        assertEquals(WorkspaceInspectorTab.INFO, prefs.loadTab(WorkspaceDeviceClass.TABLET_PORTRAIT))
        assertEquals(WorkspaceInspectorTab.INFO, prefs.loadTab(WorkspaceDeviceClass.DESKTOP))
        assertEquals(0.62, prefs.loadPrimaryRatio(WorkspaceDeviceClass.TABLET_LANDSCAPE), 1e-6)
        assertEquals(0.54, prefs.loadPrimaryRatio(WorkspaceDeviceClass.TABLET_PORTRAIT), 1e-6)
    }

    @Test
    fun rotationPreservesActiveTabWhenOpenAndPerTabScrollPositionsInRam() {
        val prefs = InMemoryWorkspaceSplitPreferenceStore()
        val store = WorkspaceInspectorStore(
            preferences = prefs,
            initialDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE,
        )
        store.openInspector(WorkspaceInspectorTab.CODE)
        store.saveScrollPosition(
            tab = WorkspaceInspectorTab.CODE,
            scopeId = "chat:local:s1",
            position = WorkspaceInspectorScrollPosition(firstVisibleItemIndex = 14, firstVisibleItemScrollOffset = 80),
        )

        // Rotating landscape -> portrait while open keeps active tab CODE and scroll position
        store.updateDeviceClass(WorkspaceDeviceClass.TABLET_PORTRAIT)
        assertEquals(WorkspaceInspectorTab.CODE, store.currentState.selectedTab)
        val saved = store.scrollPosition(WorkspaceInspectorTab.CODE, "chat:local:s1")
        assertNotNull(saved)
        assertEquals(14, saved!!.firstVisibleItemIndex)
        assertEquals(80, saved.firstVisibleItemScrollOffset)

        // Locking wipes scroll positions immediately
        store.setLocked(true)
        assertNull(store.scrollPosition(WorkspaceInspectorTab.CODE, "chat:local:s1"))
    }

    @Test
    fun dividerSteppedRatioAndResetRespectBounds() {
        val store = WorkspaceInspectorStore(initialDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE)
        assertEquals(0.62, store.currentState.primaryRatio, 1e-6)

        store.adjustInspectorWidth(
            direction = WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection.WIDEN_INSPECTOR,
            totalWidthDp = 1000.0,
            stepWidthDp = 50.0,
            dividerWidthDp = WorkspaceSplitLayoutCalculator.WIDE_DIVIDER_WIDTH_DP,
        )
        assertTrue(store.currentState.primaryRatio < 0.62)

        store.resetPrimaryRatio()
        assertEquals(0.62, store.currentState.primaryRatio, 1e-6)
    }

    @Test
    fun pendingActionQueueExecutesOnDismissAndInvalidatesOnLockOrProfileSwitch() {
        val store = WorkspaceInspectorStore()
        store.openInspector(WorkspaceInspectorTab.INFO)

        val queued = store.requestDeferredActionFromSheet(
            action = WorkspaceInspectorDeferredAction.OpenVoiceMode,
            profileId = "srv-a",
        )
        assertTrue(queued)
        assertFalse(store.currentState.isInspectorOpen)
        assertTrue(store.hasPendingSheetAction)

        // Taking on dismiss for matching profile succeeds
        val ticket = store.takePendingActionOnSheetDismiss(activeProfileId = "srv-a")
        assertNotNull(ticket)
        assertEquals(WorkspaceInspectorDeferredAction.OpenVoiceMode, ticket!!.action)
        assertTrue(store.shouldExecuteDeferredAction(ticket, activeProfileId = "srv-a"))

        // Locking invalidates even an already-taken ticket
        store.setLocked(true)
        assertFalse(store.shouldExecuteDeferredAction(ticket, activeProfileId = "srv-a"))
        store.setLocked(false)

        // Profile mismatch rejects takeOnDismiss
        store.openInspector(WorkspaceInspectorTab.INFO)
        assertTrue(
            store.requestDeferredActionFromSheet(
                action = WorkspaceInspectorDeferredAction.OpenWorktreeManager("h1", "/repo"),
                profileId = "srv-a",
            ),
        )
        assertNull(store.takePendingActionOnSheetDismiss(activeProfileId = "srv-b"))
    }

    @Test
    fun inspectorRouteParserParsesFullWebSessionAndPlannerRoutes() {
        val origin = Origin.fromUrlString("https://pa.local")
        val s = WorkspaceInspectorRouteParser.parseUrl("https://pa.local/#/s/sess-123?tab=chat", origin)
        assertNull(s.hostId)
        assertEquals("sess-123", s.sessionId)
        assertEquals(DiffViewerTargetKind.SESSION, s.kind)
        assertNotNull(s.diffRequest)

        val hubPlanner = WorkspaceInspectorRouteParser.parseUrl("https://pa.local/#/h/host-1/planner/chat-9", origin)
        assertEquals("host-1", hubPlanner.hostId)
        assertEquals("chat-9", hubPlanner.sessionId)
        assertEquals(DiffViewerTargetKind.PLANNER_CHAT, hubPlanner.kind)
        assertEquals(DiffViewerTab.ARTIFACTS, hubPlanner.diffRequest?.initialTab)

        // Off-origin URL is refused when origin is provided
        val offOrigin = WorkspaceInspectorRouteParser.parseUrl("https://evil.example/#/s/sess-123", origin)
        assertNull(offOrigin.sessionId)
    }
}
