package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TabletWideLayoutPolicyTest {

    private val phonePortrait = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
    private val phoneLandscape = DeviceLayoutClassifier.classify(windowWidthDp = 915, windowHeightDp = 412)
    private val foldClosed = DeviceLayoutClassifier.classify(
        windowWidthDp = 412,
        windowHeightDp = 900,
        hasObservedFoldingFeature = true,
    )
    private val foldOpen = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.FLAT,
            orientation = FoldingFeatureOrientation.VERTICAL,
            isSeparating = false,
            hingeLeftDp = 418,
            hingeRightDp = 423,
        ),
    )
    private val foldBook = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.HALF_OPENED,
            orientation = FoldingFeatureOrientation.VERTICAL,
            isSeparating = true,
            hingeLeftDp = 410,
            hingeRightDp = 431,
        ),
    )
    private val foldTabletop = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.HALF_OPENED,
            orientation = FoldingFeatureOrientation.HORIZONTAL,
            isSeparating = true,
            hingeTopDp = 390,
            hingeBottomDp = 402,
        ),
    )
    private val tabletLandscape = DeviceLayoutClassifier.classify(windowWidthDp = 1280, windowHeightDp = 800)
    private val tabletPortrait = DeviceLayoutClassifier.classify(windowWidthDp = 800, windowHeightDp = 1280)
    private val tabletNarrowSplit = DeviceLayoutClassifier.classify(
        windowWidthDp = 520,
        windowHeightDp = 800,
        maxDisplayWidthDp = 1280,
        maxDisplayHeightDp = 800,
        isInMultiWindowMode = true,
    )
    private val tabletWideSplit = DeviceLayoutClassifier.classify(
        windowWidthDp = 640,
        windowHeightDp = 800,
        maxDisplayWidthDp = 1280,
        maxDisplayHeightDp = 800,
        isInMultiWindowMode = true,
    )
    private val dexFreeformWindow = DeviceLayoutProfile(
        windowWidthDp = 720,
        windowHeightDp = 440,
        maxDisplayWidthDp = 1920,
        maxDisplayHeightDp = 1080,
        layoutKind = DeviceLayoutKind.TABLET,
        isInMultiWindowMode = true,
    )

    @Test
    fun activatesStrictlyOnWideUnlockedFastPathAndPreservesTabletopAndPhone() {
        for (wideProfile in listOf(tabletLandscape, tabletPortrait, tabletWideSplit, foldOpen, foldBook)) {
            assertTrue(
                "Expected wide layout active for $wideProfile",
                TabletWideLayoutPolicy.usesWideTabletLayout(
                    layoutProfile = wideProfile,
                    desktopChromeMode = DesktopChromeMode.DESKTOP_FULL,
                    isFastPathEnabled = true,
                    hasActiveProfile = true,
                    isLocked = false,
                    activeSurface = FastPathSurface.Native,
                ),
            )
        }

        // Full Web handoffs keep the wide shell frame consistent
        assertTrue(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.WebView(WebViewHandoffReason.FULL_WEB_VIEW),
            ),
        )
        assertTrue(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletPortrait,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.WebView(WebViewHandoffReason.NOTES),
            ),
        )

        // DeX / freeform >= 600 dp activates even with compact window height
        assertTrue(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = dexFreeformWindow,
                desktopChromeMode = DesktopChromeMode.DESKTOP_FULL,
                isDesktopOrFreeform = true,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.Native,
            ),
        )

        // Foldable Tabletop MUST stay prioritized for TabletopControlDeck
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = foldTabletop,
                desktopChromeMode = DesktopChromeMode.DESKTOP_FULL,
                isDesktopOrFreeform = false,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.Native,
            ),
        )

        // Phone portrait, phone landscape, closed fold, and < 600dp narrow split stay on compact NativeHomeScreen
        for (compactProfile in listOf(phonePortrait, phoneLandscape, foldClosed, tabletNarrowSplit)) {
            assertFalse(
                "Expected compact layout for $compactProfile",
                TabletWideLayoutPolicy.usesWideTabletLayout(
                    layoutProfile = compactProfile,
                    desktopChromeMode = DesktopChromeMode.COMPACT,
                    isDesktopOrFreeform = false,
                    isFastPathEnabled = true,
                    hasActiveProfile = true,
                    isLocked = false,
                    activeSurface = FastPathSurface.Native,
                ),
            )
        }

        // Disabled Fast-Path, locked, missing profile, authRequired, and fastPathDisabled all stay inactive
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = false,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.Native,
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = true,
                activeSurface = FastPathSurface.Native,
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = true,
                hasActiveProfile = false,
                isLocked = false,
                activeSurface = FastPathSurface.Native,
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED),
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.usesWideTabletLayout(
                layoutProfile = tabletLandscape,
                isFastPathEnabled = true,
                hasActiveProfile = true,
                isLocked = false,
                activeSurface = FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED),
            ),
        )
    }

    @Test
    fun dockingSidebarWidthAndLeadingInsetRules() {
        // Landscape >= 760 dp docks; portrait and landscape < 760 dp overlay
        assertTrue(TabletWideLayoutPolicy.canDockSidebar(widthDp = 1280, heightDp = 800))
        assertTrue(TabletWideLayoutPolicy.canDockSidebar(widthDp = 760, heightDp = 600))
        assertFalse(TabletWideLayoutPolicy.canDockSidebar(widthDp = 759, heightDp = 600))
        assertFalse(TabletWideLayoutPolicy.canDockSidebar(widthDp = 800, heightDp = 1280))
        assertFalse(TabletWideLayoutPolicy.canDockSidebar(widthDp = 800, heightDp = 800))

        // Sidebar width clamped to 252..288 dp (default 280 when <= 0)
        assertEquals(280, TabletWideLayoutPolicy.sidebarWidthDp(0))
        assertEquals(252, TabletWideLayoutPolicy.sidebarWidthDp(760))
        assertEquals(280, TabletWideLayoutPolicy.sidebarWidthDp(1000))
        assertEquals(288, TabletWideLayoutPolicy.sidebarWidthDp(1280))
        assertEquals(288, TabletWideLayoutPolicy.sidebarWidthDp(2000))

        // Docked inset applies strictly in dockable landscape when open
        assertEquals(
            10 + 288 + 6,
            TabletWideLayoutPolicy.dockedLeadingInsetDp(widthDp = 1280, heightDp = 800, isSidebarOpen = true),
        )
        assertEquals(
            0,
            TabletWideLayoutPolicy.dockedLeadingInsetDp(widthDp = 1280, heightDp = 800, isSidebarOpen = false),
        )
        assertEquals(
            0,
            TabletWideLayoutPolicy.dockedLeadingInsetDp(widthDp = 800, heightDp = 1280, isSidebarOpen = true),
        )
        assertEquals(
            0,
            TabletWideLayoutPolicy.dockedLeadingInsetDp(widthDp = 700, heightDp = 600, isSidebarOpen = true),
        )

        // Auto-close on selection applies in portrait and < 760 dp landscape, never docked landscape
        assertFalse(TabletWideLayoutPolicy.shouldCloseSidebarAfterSelection(widthDp = 1280, heightDp = 800))
        assertTrue(TabletWideLayoutPolicy.shouldCloseSidebarAfterSelection(widthDp = 800, heightDp = 1280))
        assertTrue(TabletWideLayoutPolicy.shouldCloseSidebarAfterSelection(widthDp = 720, heightDp = 600))
    }

    @Test
    fun sidebarVisibilityStateMachineHandlesRotationsTogglesAndSelections() {
        var state = TabletSidebarVisibilityState()

        // Launch in portrait -> closed
        state = state.applyContainerSize(widthDp = 800, heightDp = 1280)
        assertFalse(state.isOpen)

        // Open manually, pick row in portrait -> auto-closes
        state = state.open()
        assertTrue(state.isOpen)
        state = state.handleNavigationSelection(canDockSidebar = false)
        assertFalse(state.isOpen)

        // Rotate to landscape >= 760 dp -> docks open
        state = state.applyContainerSize(widthDp = 1280, heightDp = 800)
        assertTrue(state.isOpen)

        // Pick row in docked landscape -> stays open
        state = state.handleNavigationSelection(canDockSidebar = true)
        assertTrue(state.isOpen)

        // Hide sidebar manually in landscape; resizing within landscape preserves user's hidden choice
        state = state.toggle()
        assertFalse(state.isOpen)
        state = state.applyContainerSize(widthDp = 1100, heightDp = 780)
        assertFalse(state.isOpen)

        // Shrink below 760 dp -> overlay mode, stays closed; widen back >= 760 dp -> re-opens docked
        state = state.applyContainerSize(widthDp = 720, heightDp = 600)
        assertFalse(state.isOpen)
        state = state.applyContainerSize(widthDp = 1280, heightDp = 800)
        assertTrue(state.isOpen)
    }

    @Test
    fun edgeSwipeDisabledOnTerminalFullWebNotesLockedOpenOrModal() {
        for (safeSurface in listOf(
            TabletToolbarSurfaceKind.CODING_SESSION,
            TabletToolbarSurfaceKind.PLANNER_CHAT,
            TabletToolbarSurfaceKind.CONVERSATION,
            TabletToolbarSurfaceKind.DOC_WORKSPACE,
            TabletToolbarSurfaceKind.MISSION_CONTROL,
            TabletToolbarSurfaceKind.HOME,
        )) {
            assertTrue(
                "Expected edge swipe enabled on $safeSurface",
                TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
                    surface = safeSurface,
                    isLocked = false,
                    isSidebarOpen = false,
                    hasModalOverlay = false,
                ),
            )
        }

        for (protectedSurface in listOf(
            TabletToolbarSurfaceKind.TERMINAL,
            TabletToolbarSurfaceKind.FULL_WEB,
            TabletToolbarSurfaceKind.NOTES,
        )) {
            assertFalse(
                "Expected edge swipe disabled on $protectedSurface",
                TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
                    surface = protectedSurface,
                    isLocked = false,
                    isSidebarOpen = false,
                    hasModalOverlay = false,
                ),
            )
        }

        assertFalse(
            TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface = TabletToolbarSurfaceKind.CODING_SESSION,
                isLocked = true,
                isSidebarOpen = false,
                hasModalOverlay = false,
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface = TabletToolbarSurfaceKind.CODING_SESSION,
                isLocked = false,
                isSidebarOpen = true,
                hasModalOverlay = false,
            ),
        )
        assertFalse(
            TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface = TabletToolbarSurfaceKind.CODING_SESSION,
                isLocked = false,
                isSidebarOpen = false,
                hasModalOverlay = true,
            ),
        )
    }

    @Test
    fun inspectorSupportAndAdaptiveDarkThemeRules() {
        assertTrue(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.CODING_SESSION))
        assertTrue(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.PLANNER_CHAT))
        assertTrue(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.CONVERSATION))
        assertTrue(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.TERMINAL))
        assertTrue(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.FULL_WEB))
        assertFalse(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.NOTES))
        assertFalse(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.DOC_WORKSPACE))
        assertFalse(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.MISSION_CONTROL))
        assertFalse(TabletWideLayoutPolicy.supportsInspector(TabletToolbarSurfaceKind.HOME))

        assertTrue(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(tabletLandscape))
        assertTrue(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(foldOpen))
        assertTrue(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(dexFreeformWindow, isDesktopOrFreeform = true))
        assertFalse(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(phonePortrait))
        assertFalse(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(foldClosed))
        assertFalse(TabletWideLayoutPolicy.supportsAdaptiveDarkTheme(foldTabletop))
    }

    @Test
    fun scrollMemoryStoresPerTargetAndWipesCompletely() {
        val mem = TabletChatScrollMemory()
        mem.save("session:local:s1", firstVisibleItemIndex = 12, firstVisibleItemScrollOffset = 48)
        mem.save("planner:local:p1", firstVisibleItemIndex = 3, firstVisibleItemScrollOffset = 0)

        assertEquals(TabletChatScrollPosition(12, 48), mem.position("session:local:s1"))
        assertEquals(TabletChatScrollPosition(3, 0), mem.position("planner:local:p1"))
        assertEquals(2, mem.count)

        mem.clear("session:local:s1")
        assertNull(mem.position("session:local:s1"))
        assertEquals(1, mem.count)

        mem.clearAll()
        assertEquals(0, mem.count)
        assertNull(mem.position("planner:local:p1"))
    }
}
