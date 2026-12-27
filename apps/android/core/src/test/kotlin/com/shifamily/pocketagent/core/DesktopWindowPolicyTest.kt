package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DesktopWindowPolicyTest {

    private val profileA = ServerProfile(
        id = "srv-a",
        name = "Alpha",
        urlString = "https://alpha.example.test",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_000L,
    )
    private val profileB = ServerProfile(
        id = "srv-b",
        name = "Hub Beta",
        urlString = "https://beta.example.test",
        kind = ServerKind.HUB,
        createdAtEpochMs = 2_000L,
    )

    @Test
    fun multiWindowRegistryIsolatesPerWindowRoutesSidebarTitlesAndFocus() {
        val registry = DesktopWindowRegistry()
        registry.registerWindow(
            DesktopWindowInstanceState(
                windowId = "win-main",
                profileId = profileA.id,
                originSerialized = profileA.origin!!.serialized,
                currentRoute = "#/agents",
                role = DesktopWindowRole.MAIN,
                sidebarCollapsed = false,
                isFocused = true,
                title = "Agents",
            ),
        )
        registry.registerWindow(
            DesktopWindowInstanceState(
                windowId = "win-notes",
                profileId = profileA.id,
                originSerialized = profileA.origin!!.serialized,
                currentRoute = "#/notes",
                role = DesktopWindowRole.NOTES,
                sidebarCollapsed = true,
                isFocused = true,
                isBreakout = true,
                title = "Notes",
            ),
        )
        registry.registerWindow(
            DesktopWindowInstanceState(
                windowId = "win-terminal",
                profileId = profileB.id,
                originSerialized = profileB.origin!!.serialized,
                currentRoute = "#/hub/agents",
                role = DesktopWindowRole.TERMINAL,
                sidebarCollapsed = false,
                isFocused = false,
                isBreakout = true,
                title = "Terminal",
            ),
        )

        assertEquals(3, registry.windowCount)
        assertFalse(registry.window("win-main")!!.isFocused)
        assertTrue(registry.window("win-notes")!!.isFocused)

        // Mutating win-notes route, sidebar, and title MUST NOT affect win-main or win-terminal
        registry.updateRoute("win-notes", "#/notes/daily")
        registry.setSidebarCollapsed("win-notes", false)
        registry.setWindowTitle("win-notes", "Daily Note", isLocked = false)

        assertEquals("#/notes/daily", registry.window("win-notes")!!.currentRoute)
        assertFalse(registry.window("win-notes")!!.sidebarCollapsed)
        assertEquals("Daily Note", registry.window("win-notes")!!.title)

        assertEquals("#/agents", registry.window("win-main")!!.currentRoute)
        assertFalse(registry.window("win-main")!!.sidebarCollapsed)
        assertEquals("Agents", registry.window("win-main")!!.title)

        assertEquals("#/hub/agents", registry.window("win-terminal")!!.currentRoute)
        assertEquals("Terminal", registry.window("win-terminal")!!.title)

        // App Lock redacts ALL window titles while preserving layout isolation
        registry.redactAllForAppLock()
        assertTrue(registry.snapshot().all { it.title == WindowTitlePayload.DEFAULT.title })
        assertEquals("#/notes/daily", registry.window("win-notes")!!.currentRoute)
        assertEquals("#/hub/agents", registry.window("win-terminal")!!.currentRoute)

        // Deleting profileA closes/detaches ONLY profileA's windows; profileB's window stays untouched
        val closedIds = registry.detachWindowsForDeletedProfile(profileA.id)
        assertEquals(listOf("win-notes"), closedIds)
        assertNull(registry.window("win-notes"))
        assertNull(registry.window("win-main")!!.profileId)
        assertEquals("#/", registry.window("win-main")!!.currentRoute)

        val untouchedB = registry.window("win-terminal")!!
        assertEquals(profileB.id, untouchedB.profileId)
        assertEquals("#/hub/agents", untouchedB.currentRoute)
    }

    @Test
    fun resolvesDesktopChromeModeHeaderActionsAndRightClickContextMenusWithAppLockGating() {
        val phoneLayout = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
        val phoneDisplay = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 412,
                windowHeightDp = 915,
                layoutKind = phoneLayout.layoutKind,
            ),
        )
        assertEquals(DesktopChromeMode.COMPACT, DesktopChromePolicy.resolveChromeMode(phoneLayout, phoneDisplay))
        assertTrue(
            DesktopChromePolicy.headerActions(
                chromeMode = DesktopChromeMode.COMPACT,
                isLocked = false,
                hasActiveServer = true,
                supportsMultiWindow = false,
                isBubblesEnabled = true,
                isSidebarCollapsed = true,
            ).isEmpty(),
        )

        val tabletDesktopLayout = DeviceLayoutClassifier.classify(
            windowWidthDp = 1280,
            windowHeightDp = 800,
            isInMultiWindowMode = true,
        )
        val tabletDesktopDisplay = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 1280,
                windowHeightDp = 800,
                layoutKind = tabletDesktopLayout.layoutKind,
                isDesktopOrFreeformMode = true,
                hasPointerHardware = true,
            ),
        )
        assertEquals(
            DesktopChromeMode.DESKTOP_FULL,
            DesktopChromePolicy.resolveChromeMode(tabletDesktopLayout, tabletDesktopDisplay),
        )
        assertFalse(DesktopChromePolicy.defaultSidebarCollapsed(tabletDesktopLayout, tabletDesktopDisplay))

        val actions = DesktopChromePolicy.headerActions(
            chromeMode = DesktopChromeMode.DESKTOP_FULL,
            isLocked = false,
            hasActiveServer = true,
            supportsMultiWindow = true,
            isBubblesEnabled = true,
            isSidebarCollapsed = false,
            hasDiffTarget = true,
        )
        val actionKinds = actions.map { it.action }
        assertTrue(DesktopHeaderAction.TOGGLE_SIDEBAR in actionKinds)
        assertTrue(DesktopHeaderAction.QUICK_CAPTURE in actionKinds)
        assertTrue(DesktopHeaderAction.COMMAND_PALETTE in actionKinds)
        assertTrue(DesktopHeaderAction.DIFF in actionKinds)
        assertTrue(DesktopHeaderAction.RELOAD in actionKinds)
        assertTrue(DesktopHeaderAction.NEW_WINDOW in actionKinds)
        assertTrue(DesktopHeaderAction.PIN_BUBBLE in actionKinds)
        assertTrue(actions.all { it.tooltip.isNotBlank() })
        assertTrue(actions.first { it.action == DesktopHeaderAction.DIFF }.enabled)

        // Without an open session/chat target, Diff header button is disabled with explanatory tooltip
        val actionsWithoutDiffTarget = DesktopChromePolicy.headerActions(
            chromeMode = DesktopChromeMode.DESKTOP_FULL,
            isLocked = false,
            hasActiveServer = true,
            supportsMultiWindow = true,
            isBubblesEnabled = true,
            isSidebarCollapsed = false,
            hasDiffTarget = false,
        )
        val disabledDiff = actionsWithoutDiffTarget.first { it.action == DesktopHeaderAction.DIFF }
        assertFalse(disabledDiff.enabled)
        assertTrue(disabledDiff.tooltip.contains("session or chat", ignoreCase = true))

        // App Lock removes all header actions and right-click context menus
        assertTrue(
            DesktopChromePolicy.headerActions(
                chromeMode = DesktopChromeMode.DESKTOP_FULL,
                isLocked = true,
                hasActiveServer = true,
                supportsMultiWindow = true,
                isBubblesEnabled = true,
                isSidebarCollapsed = false,
            ).isEmpty(),
        )
        assertTrue(
            DesktopChromePolicy.buildTabContextMenu(
                tab = NativeDockTab.NOTES,
                isLocked = true,
                supportsMultiWindow = true,
                isBubblesEnabled = true,
            ).isEmpty(),
        )
        assertTrue(
            DesktopChromePolicy.buildHeaderContextMenu(
                isLocked = true,
                supportsMultiWindow = true,
                isBubblesEnabled = true,
            ).isEmpty(),
        )

        val tabMenu = DesktopChromePolicy.buildTabContextMenu(
            tab = NativeDockTab.AGENTS,
            isLocked = false,
            supportsMultiWindow = true,
            isBubblesEnabled = true,
        )
        assertEquals(
            listOf(
                DesktopContextMenuActionKind.OPEN_HERE,
                DesktopContextMenuActionKind.OPEN_IN_NEW_WINDOW,
                DesktopContextMenuActionKind.PIN_CHAT_BUBBLE,
            ),
            tabMenu.map { it.kind },
        )
    }

    @Test
    fun resolvesSideBySideLaunchRequestsAndEnforcesOriginAndAppLock() {
        val guardA = OriginGuard.fromUrlString(profileA.urlString)!!

        val notesReq = DesktopChromePolicy.resolveLaunchRequest(
            target = DesktopWindowLaunchTarget.NOTES,
            profile = profileA,
            currentUrl = "https://alpha.example.test/#/agents",
            originGuard = guardA,
            isLocked = false,
        )
        assertNotNull(notesReq)
        assertEquals("https://alpha.example.test/#/notes", notesReq!!.urlString)
        assertTrue(notesReq.isBreakout)

        val hubAgentsReq = DesktopChromePolicy.resolveLaunchRequest(
            target = DesktopWindowLaunchTarget.AGENTS,
            profile = profileB,
            currentUrl = null,
            originGuard = OriginGuard.fromUrlString(profileB.urlString),
            isLocked = false,
        )
        assertNotNull(hubAgentsReq)
        assertEquals("https://beta.example.test/#/hub/agents", hubAgentsReq!!.urlString)

        // App Lock blocks new window creation
        assertNull(
            DesktopChromePolicy.resolveLaunchRequest(
                target = DesktopWindowLaunchTarget.NOTES,
                profile = profileA,
                currentUrl = null,
                originGuard = guardA,
                isLocked = true,
            ),
        )
    }

    @Test
    fun hardwareKeyCatalogSupportsCtrl1Through4TabSwitchingAndBlocksWhileLocked() {
        val expected = listOf(
            "1" to NativeDockTab.HOME,
            "2" to NativeDockTab.AGENTS,
            "3" to NativeDockTab.NOTES,
            "4" to NativeDockTab.HUB,
        )
        for ((digit, tab) in expected) {
            val ctrlMatch = HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character(digit), ctrlPressed = true),
                supportsMultiWindow = true,
            )
            assertEquals(HardwareKeyAction.SelectTab(tab), ctrlMatch?.action)

            val metaMatch = HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character(digit), metaPressed = true),
                supportsMultiWindow = true,
            )
            assertEquals(HardwareKeyAction.SelectTab(tab), metaMatch?.action)

            val lockedMatch = HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character(digit), ctrlPressed = true),
                supportsMultiWindow = true,
                isLocked = true,
            )
            assertNull("Ctrl+$digit must be blocked while App Lock is active", lockedMatch)
        }
    }
}
