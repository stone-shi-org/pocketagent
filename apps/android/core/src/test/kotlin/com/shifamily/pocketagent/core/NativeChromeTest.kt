package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeChromeTest {

    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/",
    )

    // ========================================================================
    // 1. Adaptive Bottom Dock / Navigation Rail State Machine
    // ========================================================================

    @Test
    fun dockVisibilityFollowsRoutesAdaptiveLayoutImeAndAppLock() {
        var dock = NativeDockStateMachine()
        assertFalse(dock.isVisible)
        assertFalse(dock.isBottomDockVisible)
        assertFalse(dock.isNavigationRailVisible)
        assertFalse(dock.shouldReserveBottomInset)
        assertTrue(dock.shouldShowTopServerBar)

        // Authenticated top-level Home on compact phone shows floating Bottom Dock and reserves bottom inset.
        dock = dock.copy(
            isAuthenticated = true,
            layoutMode = NativeDockLayoutMode.BOTTOM_DOCK,
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.HOME,
                isHub = true,
                activeTab = NativeDockTab.HOME,
                pendingApprovals = 2,
                runningAgents = 1,
                showDock = true,
            ),
        )
        assertTrue(dock.isVisible)
        assertTrue(dock.isBottomDockVisible)
        assertFalse(dock.isNavigationRailVisible)
        assertTrue(dock.shouldReserveBottomInset)
        assertFalse(dock.shouldShowTopServerBar)
        assertEquals(
            listOf(NativeDockTab.HOME, NativeDockTab.AGENTS, NativeDockTab.NOTES, NativeDockTab.HUB),
            dock.visibleTabs,
        )
        assertEquals("2", dock.pendingApprovalsBadgeText)

        // Adapts cleanly to persistent NavigationRail on tablet / unfolded foldable (no bottom inset overlap).
        val railDock = dock.copy(layoutMode = NativeDockLayoutMode.NAVIGATION_RAIL)
        assertTrue(railDock.isVisible)
        assertFalse(railDock.isBottomDockVisible)
        assertTrue(railDock.isNavigationRailVisible)
        assertFalse(railDock.shouldReserveBottomInset)
        assertFalse(railDock.shouldShowTopServerBar)

        // Collapses automatically on Chat, Terminal, Notes Breakout, Ink Breakout, and Other
        // even if the web client erroneously sends showDock = true.
        val collapsedKinds = listOf(
            NativeNavRouteKind.CHAT,
            NativeNavRouteKind.TERMINAL,
            NativeNavRouteKind.NOTES_BREAKOUT,
            NativeNavRouteKind.INK_BREAKOUT,
            NativeNavRouteKind.OTHER,
        )
        for (kind in collapsedKinds) {
            val collapsed = dock.copy(
                nav = dock.nav.copy(routeKind = kind, activeTab = null, showDock = true),
            )
            assertFalse("Dock must collapse on $kind", collapsed.isVisible)
            assertFalse(collapsed.shouldReserveBottomInset)
            assertTrue(collapsed.shouldShowTopServerBar)
        }

        // Restores across all top-level views (Home, Agents, Notes, Hub).
        for (topLevel in listOf(
            NativeNavRouteKind.HOME,
            NativeNavRouteKind.AGENTS,
            NativeNavRouteKind.NOTES,
            NativeNavRouteKind.HUB,
        )) {
            val shown = dock.copy(
                nav = NavStateSyncPayload(
                    routeKind = topLevel,
                    isHub = false,
                    activeTab = NativeDockTab.HOME,
                    pendingApprovals = 0,
                    runningAgents = 0,
                    showDock = true,
                ),
            )
            assertTrue("Dock should show on $topLevel", shown.isVisible)
            assertEquals(listOf(NativeDockTab.HOME, NativeDockTab.AGENTS, NativeDockTab.NOTES), shown.visibleTabs)
            assertNull(shown.pendingApprovalsBadgeText)
        }

        // Collapses immediately when IME soft keyboard opens, removing bottom inset without jumping top bar.
        assertFalse(NativeDockStateMachine.isSoftKeyboardOpen(0f))
        assertFalse(NativeDockStateMachine.isSoftKeyboardOpen(48f))
        assertTrue(NativeDockStateMachine.isSoftKeyboardOpen(80f))
        assertTrue(NativeDockStateMachine.isSoftKeyboardOpen(280f))
        assertFalse(NativeDockStateMachine.isSoftKeyboardOpen(Float.NaN))

        val withIme = dock.copy(isKeyboardVisible = true)
        assertFalse(withIme.isVisible)
        assertFalse(withIme.shouldReserveBottomInset)
        assertFalse(withIme.shouldShowTopServerBar)

        // Collapses and denies every interactive action while App Lock is active.
        val locked = dock.copy(isLocked = true)
        assertFalse(locked.isVisible)
        assertFalse(locked.shouldReserveBottomInset)
        assertFalse(locked.shouldShowTopServerBar)
        assertNull(locked.actionForTabTap(NativeDockTab.AGENTS))
        assertNull(locked.actionForQuickCapture())
        assertNull(locked.actionForVoiceTap())
        assertNull(locked.inboxTargetHashRoute())

        // Non-Hub omits Hub tab and ignores Hub tap; valid taps return exact chrome actions.
        val standalone = dock.copy(nav = dock.nav.copy(isHub = false))
        assertNull(standalone.actionForTabTap(NativeDockTab.HUB))
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.DOCK_TAB,
                tab = NativeDockTab.AGENTS,
                source = NativeChromeActionSource.DOCK,
            ),
            standalone.actionForTabTap(NativeDockTab.AGENTS),
        )
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.QUICK_CAPTURE,
                source = NativeChromeActionSource.DOCK,
            ),
            standalone.actionForQuickCapture(),
        )
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_START,
                source = NativeChromeActionSource.DOCK,
            ),
            standalone.actionForVoiceTap(),
        )
        assertEquals("#/agents", standalone.inboxTargetHashRoute())
        assertEquals("#/hub/agents", dock.inboxTargetHashRoute())

        // Badge caps cleanly at "99+".
        assertEquals("99+", dock.copy(nav = dock.nav.copy(pendingApprovals = 142)).pendingApprovalsBadgeText)

        // Sheet presentation or load error hides dock and removes bottom inset.
        assertFalse(dock.copy(isPresentedAsSheet = true).isVisible)
        assertFalse(dock.copy(hasLoadError = true).isVisible)
        assertFalse(dock.copy(hasLoadError = true).shouldReserveBottomInset)

        // Logout / server switch clears all dock state.
        val cleared = dock.clearedOnLogoutOrServerSwitch()
        assertFalse(cleared.isAuthenticated)
        assertFalse(cleared.isVisible)
        assertEquals(NavStateSyncPayload.EMPTY, cleared.nav)
    }

    @Test
    fun resolvesAdaptiveDockVsNavigationRailAcrossPixelFoldAndTablet() {
        // Pixel phone (411x915 dp) -> Bottom Dock
        val pixel = DeviceLayoutClassifier.classify(windowWidthDp = 411, windowHeightDp = 915)
        assertEquals(NativeDockLayoutMode.BOTTOM_DOCK, NativeDockStateMachine.resolveLayoutMode(pixel))

        // Closed foldable cover screen (411x900 dp) -> Bottom Dock
        val foldClosed = DeviceLayoutClassifier.classify(
            windowWidthDp = 411,
            windowHeightDp = 900,
            maxDisplayWidthDp = 411,
            maxDisplayHeightDp = 900,
            hasObservedFoldingFeature = true,
        )
        assertEquals(DeviceLayoutKind.FOLD_CLOSED, foldClosed.layoutKind)
        assertEquals(NativeDockLayoutMode.BOTTOM_DOCK, NativeDockStateMachine.resolveLayoutMode(foldClosed))

        // Unfolded foldable (790x820 dp, FLAT) -> NavigationRail
        val foldOpen = DeviceLayoutClassifier.classify(
            windowWidthDp = 790,
            windowHeightDp = 820,
            foldingFeature = FoldingFeatureSnapshot(
                state = FoldingFeatureState.FLAT,
                orientation = FoldingFeatureOrientation.VERTICAL,
            ),
            hasObservedFoldingFeature = true,
        )
        assertEquals(NativeDockLayoutMode.NAVIGATION_RAIL, NativeDockStateMachine.resolveLayoutMode(foldOpen))

        // Tablet full screen (1280x800 dp) -> NavigationRail
        val tablet = DeviceLayoutClassifier.classify(windowWidthDp = 1280, windowHeightDp = 800)
        assertEquals(NativeDockLayoutMode.NAVIGATION_RAIL, NativeDockStateMachine.resolveLayoutMode(tablet))

        // Narrow split-screen window on tablet (420x800 dp) -> falls back to Bottom Dock
        val narrowSplit = DeviceLayoutClassifier.classify(
            windowWidthDp = 420,
            windowHeightDp = 800,
            maxDisplayWidthDp = 1280,
            maxDisplayHeightDp = 800,
            isInMultiWindowMode = true,
        )
        assertEquals(NativeDockLayoutMode.BOTTOM_DOCK, NativeDockStateMachine.resolveLayoutMode(narrowSplit))
    }

    // ========================================================================
    // 2. Approval Banner Queue (FIFO, App Lock Deferral, Never-Auto-Approve)
    // ========================================================================

    @Test
    fun approvalBannerQueueDedupFifoAndExplicitHumanDecisionsOnly() {
        var queue = NativeApprovalBannerQueue()
        val first = ApprovalBannerPayload(
            approvalId = "ap-1",
            sessionId = "sess-1",
            hostId = "dev01",
            agentKind = NativeApprovalAgentKind.CODING,
            url = "#/h/dev01/s/sess-1",
        )
        val second = ApprovalBannerPayload(
            approvalId = "ap-2",
            sessionId = "chat-2",
            hostId = null,
            agentKind = NativeApprovalAgentKind.POCKET,
            url = "#/planner/chat-2",
        )

        // Strictly fixed generic copy (never commands/diffs/prompts/paths).
        assertEquals("Coding Agent — Approval needed", first.agentKind.bannerTitle)
        assertEquals("Pocket Agent — Approval needed", second.agentKind.bannerTitle)

        val (q1, r1) = queue.enqueue(first, isLocked = false)
        assertEquals(ApprovalBannerEnqueueResult.PRESENTED, r1)
        val (q2, r2) = q1.enqueue(first, isLocked = false)
        assertEquals(ApprovalBannerEnqueueResult.DUPLICATE, r2)
        val (q3, r3) = q2.enqueue(second, isLocked = false)
        assertEquals(ApprovalBannerEnqueueResult.QUEUED, r3)
        queue = q3

        assertEquals(first, queue.currentBanner(isLocked = false))
        assertEquals(1, queue.additionalQueuedCount(isLocked = false))

        // Explicit Allow emits approval-allow and advances FIFO to second banner.
        val (q4, allowAction) = queue.triggerDecision(NativeApprovalBannerDecision.ALLOW, isLocked = false)
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.APPROVAL_ALLOW,
                approvalId = "ap-1",
                sessionId = "sess-1",
                hostId = "dev01",
                agentKind = NativeApprovalAgentKind.CODING,
                url = "#/h/dev01/s/sess-1",
                source = NativeChromeActionSource.APPROVAL_BANNER,
            ),
            allowAction,
        )
        assertEquals(second, q4.currentBanner(isLocked = false))
        assertEquals(0, q4.additionalQueuedCount(isLocked = false))

        // Explicit Deny emits approval-deny and empties queue.
        val (q5, denyAction) = q4.triggerDecision(NativeApprovalBannerDecision.DENY, isLocked = false)
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.APPROVAL_DENY,
                approvalId = "ap-2",
                sessionId = "chat-2",
                hostId = null,
                agentKind = NativeApprovalAgentKind.POCKET,
                url = "#/planner/chat-2",
                source = NativeChromeActionSource.APPROVAL_BANNER,
            ),
            denyAction,
        )
        assertNull(q5.currentBanner(isLocked = false))

        // Open and local hide-without-decision never auto-approve.
        val (q6, _) = q5.enqueue(first, isLocked = false)
        val (q7, _) = q6.enqueue(second, isLocked = false)
        val (q8, openAction) = q7.triggerDecision(NativeApprovalBannerDecision.OPEN, isLocked = false)
        assertEquals(NativeChromeActionKind.APPROVAL_OPEN, openAction?.action)
        assertEquals(second, q8.currentBanner(isLocked = false))
        val (q9, dismissed) = q8.dismissCurrentLocallyWithoutDecision(isLocked = false)
        assertTrue(dismissed)
        assertNull(q9.currentBanner(isLocked = false))
    }

    @Test
    fun approvalBannerDefersWhileLockedDeniesDecisionsAndHonorsDismissWhileLocked() {
        var queue = NativeApprovalBannerQueue()
        val lockedA = ApprovalBannerPayload(
            approvalId = "ap-locked-a",
            sessionId = "s-a",
            agentKind = NativeApprovalAgentKind.CODING,
            url = "#/s/s-a",
        )
        val lockedB = ApprovalBannerPayload(
            approvalId = "ap-locked-b",
            sessionId = "c-b",
            agentKind = NativeApprovalAgentKind.POCKET,
            url = "#/planner/c-b",
        )

        // While locked: banners defer (never displayed), and Open/Allow/Deny/local-dismiss are strictly denied.
        val (q1, resA) = queue.enqueue(lockedA, isLocked = true)
        assertEquals(ApprovalBannerEnqueueResult.DEFERRED_WHILE_LOCKED, resA)
        val (q2, resB) = q1.enqueue(lockedB, isLocked = true)
        assertEquals(ApprovalBannerEnqueueResult.DEFERRED_WHILE_LOCKED, resB)
        queue = q2

        assertNull(queue.currentBanner(isLocked = true))
        assertEquals(0, queue.additionalQueuedCount(isLocked = true))
        assertNull(queue.triggerDecision(NativeApprovalBannerDecision.ALLOW, isLocked = true).second)
        assertNull(queue.triggerDecision(NativeApprovalBannerDecision.DENY, isLocked = true).second)
        assertNull(queue.triggerDecision(NativeApprovalBannerDecision.OPEN, isLocked = true).second)
        assertFalse(queue.dismissCurrentLocallyWithoutDecision(isLocked = true).second)

        // Dismiss arriving while locked removes the resolved approval so it never flashes on unlock.
        val (q3, removedA) = queue.dismiss("ap-locked-a")
        assertTrue(removedA)
        assertFalse(q3.dismiss("ap-nonexistent").second)

        // Promoting while still locked is a no-op.
        val (qStillLocked, alertWhileLocked) = q3.promoteDeferredOnUnlock(isLocked = true)
        assertFalse(alertWhileLocked)
        assertEquals(1, qStillLocked.deferredQueue.size)

        // Unlocking promotes only the still-pending banner and signals a warning haptic.
        val (qUnlocked, shouldAlert) = qStillLocked.promoteDeferredOnUnlock(isLocked = false)
        assertTrue(shouldAlert)
        assertEquals(lockedB, qUnlocked.currentBanner(isLocked = false))
        assertEquals(0, qUnlocked.additionalQueuedCount(isLocked = false))

        // Re-locking hides visible banner and denies Allow/Deny until unlocked again (never auto-approves).
        assertNull(qUnlocked.currentBanner(isLocked = true))
        assertNull(qUnlocked.triggerDecision(NativeApprovalBannerDecision.ALLOW, isLocked = true).second)
        assertEquals(lockedB, qUnlocked.currentBanner(isLocked = false))

        // Bounded queue capacity cap is enforced cleanly.
        var capped = qUnlocked
        for (idx in 0 until (NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH + 5)) {
            capped = capped.enqueue(
                ApprovalBannerPayload(
                    approvalId = "ap-cap-$idx",
                    sessionId = "s-$idx",
                    agentKind = NativeApprovalAgentKind.CODING,
                    url = "#/s/s-$idx",
                ),
                isLocked = false,
            ).first
        }
        assertEquals(NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH, capped.visibleQueue.size)

        // Logout / server switch clears both visible and deferred queues.
        val cleared = capped.enqueue(lockedA, isLocked = true).first.cleared()
        assertTrue(cleared.visibleQueue.isEmpty())
        assertTrue(cleared.deferredQueue.isEmpty())
    }

    // ========================================================================
    // 3. Voice HUD & MediaSession Bluetooth Controls Lifecycle
    // ========================================================================

    @Test
    fun voiceHudMediaSessionAndBluetoothRemoteCommandLifecycle() {
        var hud = NativeVoiceHUDStateMachine()
        assertFalse(hud.isHudVisible(isLocked = false))
        assertFalse(hud.shouldRegisterMediaSession)
        assertTrue(hud.supportedMediaCommands.isEmpty())
        assertNull(hud.nowPlayingSnapshot)
        assertNull(hud.actionForRemoteCommand(NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE, isLocked = false))

        // Acquire voice lease and sync Gemini Live active state.
        hud = hud.withAudioLease(true).withVoiceSync(
            VoiceStateSyncPayload(
                active = true,
                mode = NativeVoiceMode.GEMINI_LIVE,
                muted = false,
                level = 0.35,
            ),
        )
        assertTrue(hud.isHudVisible(isLocked = false))
        assertFalse(hud.isHudVisible(isLocked = true))
        assertTrue(hud.shouldRegisterMediaSession)
        assertEquals(
            setOf(
                NativeMediaSessionCommand.COMMAND_PLAY_PAUSE,
                NativeMediaSessionCommand.COMMAND_STOP,
            ),
            hud.supportedMediaCommands,
        )
        assertEquals(
            VoiceNowPlayingSnapshot(
                title = "Gemini Live",
                subtitle = "PocketAgent · Live",
                playbackRate = 1.0,
                isLiveStream = true,
            ),
            hud.nowPlayingSnapshot,
        )

        // Reactive bar levels rise above baseline and peak at the center bar.
        val activeBars = NativeVoiceHUDStateMachine.barLevels(level = 0.35, muted = false, barCount = 5)
        assertEquals(5, activeBars.size)
        assertTrue(activeBars[2] > activeBars[0])
        assertTrue(activeBars.all { it in 0.18..1.0 })

        // Muting flattens bars and updates MediaSession metadata to paused/muted.
        hud = hud.withVoiceSync(hud.voice.copy(muted = true))
        val mutedBars = NativeVoiceHUDStateMachine.barLevels(level = 0.35, muted = true, barCount = 5)
        assertEquals(listOf(0.18, 0.18, 0.18, 0.18, 0.18), mutedBars)
        assertEquals(0.0, hud.nowPlayingSnapshot!!.playbackRate, 0.0001)
        assertEquals("PocketAgent · Muted", hud.nowPlayingSnapshot?.subtitle)
        assertFalse(hud.nowPlayingSnapshot!!.isPlaying)

        // HUD buttons work unlocked, denied while locked.
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
                source = NativeChromeActionSource.VOICE_HUD,
            ),
            hud.actionForHudToggleMute(isLocked = false),
        )
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_STOP,
                source = NativeChromeActionSource.VOICE_HUD,
            ),
            hud.actionForHudStop(isLocked = false),
        )
        assertNull(hud.actionForHudToggleMute(isLocked = true))
        assertNull(hud.actionForHudStop(isLocked = true))

        // Bluetooth earbud MediaSession commands route strictly while lease is held.
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
                source = NativeChromeActionSource.REMOTE_COMMAND,
            ),
            hud.actionForRemoteCommand(NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE, isLocked = false),
        )
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_STOP,
                source = NativeChromeActionSource.REMOTE_COMMAND,
            ),
            hud.actionForRemoteCommand(NativeRemoteMediaCommand.STOP, isLocked = true),
        )
        // App Lock blocks unmuting when currently muted, but allows muting when unmuted.
        assertNull(hud.actionForRemoteCommand(NativeRemoteMediaCommand.PLAY, isLocked = true))
        assertNull(hud.actionForRemoteCommand(NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE, isLocked = true))
        val unmutedHud = hud.withVoiceSync(hud.voice.copy(muted = false))
        assertEquals(
            NativeChromeActionKind.VOICE_MUTE,
            unmutedHud.actionForRemoteCommand(NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE, isLocked = true)?.action,
        )

        // PTT mode supports Stop, not Mute.
        val pttHud = hud.withVoiceSync(
            VoiceStateSyncPayload(active = true, mode = NativeVoiceMode.PTT, muted = false, level = 0.5),
        )
        assertNull(pttHud.actionForHudToggleMute(isLocked = false))
        assertEquals(NativeChromeActionKind.VOICE_STOP, pttHud.actionForHudStop(isLocked = false)?.action)

        // Releasing voice lease immediately clears MediaSession, Now Playing metadata, HUD, and remote controls.
        val released = hud.withAudioLease(false)
        assertFalse(released.shouldRegisterMediaSession)
        assertTrue(released.supportedMediaCommands.isEmpty())
        assertNull(released.nowPlayingSnapshot)
        assertFalse(released.isHudVisible(isLocked = false))
        assertNull(released.actionForRemoteCommand(NativeRemoteMediaCommand.STOP, isLocked = false))
    }

    // ========================================================================
    // 4. Tablet / Foldable Breakout Live Status Pill
    // ========================================================================

    @Test
    fun liveStatusPillVisibilityLabelsCornerSnappingAndActions() {
        var pill = NativeLiveStatusPillStateMachine(isLargeScreen = true, isAuthenticated = true)
        pill = pill.copy(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.HOME,
                isHub = false,
                activeTab = NativeDockTab.HOME,
                pendingApprovals = 1,
                runningAgents = 2,
                showDock = true,
            ),
        )
        // Hidden outside Notes/Ink Breakout.
        assertFalse(pill.isVisible)

        // Visible in Ink Breakout with 1 running agent.
        pill = pill.copy(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.INK_BREAKOUT,
                isHub = false,
                activeTab = NativeDockTab.NOTES,
                pendingApprovals = 0,
                runningAgents = 1,
                showDock = false,
            ),
        )
        assertTrue(pill.isVisible)
        assertEquals("1 agent running", pill.statusLabel)
        assertEquals(1, pill.collapsedBadgeCount)
        assertFalse(pill.hasPendingApprovals)
        assertEquals("#/agents", pill.agentsTargetHashRoute)
        assertEquals(
            NativeChromeActionPayload(
                action = NativeChromeActionKind.STATUS_PILL_OPEN_AGENTS,
                url = "#/agents",
                source = NativeChromeActionSource.STATUS_PILL,
            ),
            pill.actionForTapOpenAgents(),
        )

        // Visible in Notes Breakout with Hub approval waiting.
        pill = pill.copy(
            nav = NavStateSyncPayload(
                routeKind = NativeNavRouteKind.NOTES_BREAKOUT,
                isHub = true,
                activeTab = NativeDockTab.NOTES,
                pendingApprovals = 1,
                runningAgents = 0,
                showDock = false,
            ),
        )
        assertTrue(pill.isVisible)
        assertEquals("1 approval waiting", pill.statusLabel)
        assertTrue(pill.hasPendingApprovals)
        assertEquals("#/hub/agents", pill.agentsTargetHashRoute)

        // Combined counts label.
        pill = pill.copy(
            nav = pill.nav.copy(pendingApprovals = 2, runningAgents = 3),
        )
        assertEquals("2 approvals waiting · 3 running", pill.statusLabel)
        assertEquals(2, pill.collapsedBadgeCount)

        // Snaps cleanly across all four corners.
        assertEquals(
            LiveStatusPillCorner.TOP_START,
            NativeLiveStatusPillStateMachine.snapToCorner(
                currentCorner = LiveStatusPillCorner.BOTTOM_END,
                dragDeltaX = -700f,
                dragDeltaY = -700f,
                containerWidthPx = 1000f,
                containerHeightPx = 1000f,
            ),
        )
        assertEquals(
            LiveStatusPillCorner.TOP_END,
            NativeLiveStatusPillStateMachine.snapToCorner(
                currentCorner = LiveStatusPillCorner.BOTTOM_END,
                dragDeltaX = 0f,
                dragDeltaY = -600f,
                containerWidthPx = 1000f,
                containerHeightPx = 1000f,
            ),
        )
        assertEquals(
            LiveStatusPillCorner.BOTTOM_START,
            NativeLiveStatusPillStateMachine.snapToCorner(
                currentCorner = LiveStatusPillCorner.TOP_END,
                dragDeltaX = -650f,
                dragDeltaY = 650f,
                containerWidthPx = 1000f,
                containerHeightPx = 1000f,
            ),
        )

        // Hidden on compact phone, while locked, on load error, or when counts are zero.
        assertFalse(pill.copy(isLargeScreen = false).isVisible)
        val lockedPill = pill.copy(isLocked = true)
        assertFalse(lockedPill.isVisible)
        assertNull(lockedPill.actionForTapOpenAgents())
        assertFalse(pill.copy(hasLoadError = true).isVisible)

        val zeroPill = pill.copy(nav = pill.nav.copy(pendingApprovals = 0, runningAgents = 0))
        assertFalse(zeroPill.isVisible)
        assertNull(zeroPill.statusLabel)

        val cleared = pill.copy(isCollapsed = true).clearedOnLogoutOrServerSwitch()
        assertFalse(cleared.isAuthenticated)
        assertFalse(cleared.isVisible)
        assertFalse(cleared.isCollapsed)
    }

    // ========================================================================
    // 5. Strict Allowlist Payload Validators via BridgeMessageDecoder
    // ========================================================================

    @Test
    fun decodesValidChromeBridgePayloadsAndRejectsSensitiveOrMalformedFields() {
        // Valid syncNavState
        val navOk = BridgeMessageDecoder.decode(
            """{"type":"syncNavState","routeKind":"notes","isHub":true,"activeTab":"notes","pendingApprovals":3,"runningAgents":2,"showDock":true}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.SyncNavState(
                    NavStateSyncPayload(
                        routeKind = NativeNavRouteKind.NOTES,
                        isHub = true,
                        activeTab = NativeDockTab.NOTES,
                        pendingApprovals = 3,
                        runningAgents = 2,
                        showDock = true,
                    ),
                ),
            ),
            navOk,
        )

        // Reject extra field (filePath), out-of-range counts, float counts, boolean counts, invalid routeKind
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("filePath")),
            BridgeMessageDecoder.decode(
                """{"type":"syncNavState","routeKind":"notes","isHub":false,"activeTab":null,"pendingApprovals":0,"runningAgents":0,"showDock":true,"filePath":"/etc/passwd"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("pendingApprovals")),
            BridgeMessageDecoder.decode(
                """{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":1000,"runningAgents":0,"showDock":true}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("runningAgents")),
            BridgeMessageDecoder.decode(
                """{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":0,"runningAgents":-1,"showDock":true}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("pendingApprovals")),
            BridgeMessageDecoder.decode(
                """{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":1.5,"runningAgents":0,"showDock":true}""",
                allowedFrame,
                guard,
            ),
        )

        // Valid showApprovalBanner (relative hash & same-origin URL with fragment)
        val bannerOk = BridgeMessageDecoder.decode(
            """{"type":"showApprovalBanner","approvalId":"req_123","sessionId":"sess.456","hostId":"dev-01","agentKind":"coding","url":"#/h/dev-01/s/sess.456"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.ShowApprovalBanner(
                    ApprovalBannerPayload(
                        approvalId = "req_123",
                        sessionId = "sess.456",
                        hostId = "dev-01",
                        agentKind = NativeApprovalAgentKind.CODING,
                        url = "#/h/dev-01/s/sess.456",
                    ),
                ),
            ),
            bannerOk,
        )
        val sameOriginBanner = BridgeMessageDecoder.decode(
            """{"type":"showApprovalBanner","approvalId":"req_2","sessionId":"chat_2","agentKind":"pocket","url":"https://hub.example.com/#/planner/chat_2"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.ShowApprovalBanner(
                    ApprovalBannerPayload(
                        approvalId = "req_2",
                        sessionId = "chat_2",
                        hostId = null,
                        agentKind = NativeApprovalAgentKind.POCKET,
                        url = "#/planner/chat_2",
                    ),
                ),
            ),
            sameOriginBanner,
        )

        // Reject sensitive fields (command, diff, prompt), oversized ID (> 128), cross-origin URL, traversal, sensitive query param
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("command")),
            BridgeMessageDecoder.decode(
                """{"type":"showApprovalBanner","approvalId":"a1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","command":"rm -rf /"}""",
                allowedFrame,
                guard,
            ),
        )
        val longId = "a".repeat(129)
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("approvalId")),
            BridgeMessageDecoder.decode(
                """{"type":"showApprovalBanner","approvalId":"$longId","sessionId":"s1","agentKind":"coding","url":"#/s/s1"}""",
                allowedFrame,
                guard,
            ),
        )
        val crossOriginBanner = BridgeMessageDecoder.decode(
            """{"type":"showApprovalBanner","approvalId":"a1","sessionId":"s1","agentKind":"coding","url":"https://evil.example/#/s/s1"}""",
            allowedFrame,
            guard,
        )
        assertTrue((crossOriginBanner as? BridgeDecodeResult.Failure)?.error is BridgeMessageError.UnsafeUrl)

        val sensitiveQueryBanner = BridgeMessageDecoder.decode(
            """{"type":"showApprovalBanner","approvalId":"a1","sessionId":"s1","agentKind":"coding","url":"#/s/s1?prompt=secret"}""",
            allowedFrame,
            guard,
        )
        assertTrue((sensitiveQueryBanner as? BridgeDecodeResult.Failure)?.error is BridgeMessageError.UnsafeUrl)

        val encodedSensitiveQuery = BridgeMessageDecoder.decode(
            """{"type":"showApprovalBanner","approvalId":"a1","sessionId":"s1","agentKind":"coding","url":"#/s/s1?%74oken=xyz"}""",
            allowedFrame,
            guard,
        )
        assertTrue((encodedSensitiveQuery as? BridgeDecodeResult.Failure)?.error is BridgeMessageError.UnsafeUrl)

        // Valid dismissApprovalBanner & rejection of invalid ID
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.DismissApprovalBanner(DismissApprovalBannerPayload("req_123")),
            ),
            BridgeMessageDecoder.decode(
                """{"type":"dismissApprovalBanner","approvalId":"req_123"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("approvalId")),
            BridgeMessageDecoder.decode(
                """{"type":"dismissApprovalBanner","approvalId":"bad/id"}""",
                allowedFrame,
                guard,
            ),
        )

        // Valid syncVoiceState (with optional playbackLevel/phase/turnEvent/caption)
        val voiceOk = BridgeMessageDecoder.decode(
            """{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.42,"playbackLevel":0.25,"phase":"listening","turnEvent":"speech-start"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.SyncVoiceState(
                    VoiceStateSyncPayload(
                        active = true,
                        mode = NativeVoiceMode.GEMINI_LIVE,
                        muted = false,
                        level = 0.42,
                        playbackLevel = 0.25,
                        phase = NativeVoicePhase.LISTENING,
                        turnEvent = NativeVoiceTurnEvent.SPEECH_START,
                    ),
                ),
            ),
            voiceOk,
        )

        // Active without mode rejected, out-of-range level rejected, disallowed transcript field rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("mode")),
            BridgeMessageDecoder.decode(
                """{"type":"syncVoiceState","active":true,"mode":null,"muted":false,"level":0.2}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("level")),
            BridgeMessageDecoder.decode(
                """{"type":"syncVoiceState","active":true,"mode":"ptt","muted":false,"level":1.5}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("transcript")),
            BridgeMessageDecoder.decode(
                """{"type":"syncVoiceState","active":true,"mode":"dictation","muted":false,"level":0.1,"transcript":"secret text"}""",
                allowedFrame,
                guard,
            ),
        )

        // NativeChromeActionPayload JSON serialization omits nulls and preserves exact wire keys.
        val json = NativeChromeActionPayload(
            action = NativeChromeActionKind.APPROVAL_ALLOW,
            approvalId = "ap-1",
            sessionId = "s-1",
            agentKind = NativeApprovalAgentKind.CODING,
            url = "#/s/s-1",
            source = NativeChromeActionSource.APPROVAL_BANNER,
        ).toJson()
        assertTrue(json.contains("\"action\":\"approval-allow\""))
        assertTrue(json.contains("\"source\":\"approval-banner\""))
        assertFalse(json.contains("\"hostId\""))
        assertFalse(json.contains("\"tab\""))
    }

    @Test
    fun appLockPolicyGatesAllChromeBridgeMessagesAndInteractiveActions() {
        val navMsg = BridgeMessage.SyncNavState(NavStateSyncPayload.EMPTY)
        val showMsg = BridgeMessage.ShowApprovalBanner(
            ApprovalBannerPayload("ap-1", "s-1", null, NativeApprovalAgentKind.CODING, "#/s/s-1"),
        )
        val dismissMsg = BridgeMessage.DismissApprovalBanner(DismissApprovalBannerPayload("ap-1"))
        val voiceMsg = BridgeMessage.SyncVoiceState(VoiceStateSyncPayload.INACTIVE)

        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(navMsg, isLocked = true))
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(showMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(dismissMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(voiceMsg, isLocked = true))

        // Every interactive chrome action is strictly denied while locked and allowed when unlocked.
        for (kind in NativeChromeActionKind.entries) {
            assertEquals("Expected $kind denied while locked", AppLockAction.DENY, AppLockPolicy.evaluate(kind, isLocked = true))
            assertFalse(AppLockPolicy.allows(kind, isLocked = true))
            assertEquals("Expected $kind allowed while unlocked", AppLockAction.ALLOW, AppLockPolicy.evaluate(kind, isLocked = false))
            assertTrue(AppLockPolicy.allows(kind, isLocked = false))
        }

        // Phase 3C capabilities enable nativeChrome.
        val caps = BridgeCapabilities.forAndroidPhase3C(supportsMultiWindow = true)
        assertTrue(caps.nativeChrome)
        assertTrue(caps.haptics)
        assertTrue(caps.liveActivities)
        assertTrue(caps.audioSession)
        assertTrue(caps.localNotify)
        assertTrue(caps.multiWindow)
        assertNotNull(BridgeBootstrapConfig(BridgePlatform.ANDROID_TABLET, "0.1.0", "https://hub.example.com", capabilities = caps).toJson())
    }
}
