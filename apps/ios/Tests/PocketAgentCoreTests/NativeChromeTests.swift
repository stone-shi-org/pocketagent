import XCTest
@testable import PocketAgentCore

final class NativeChromeTests: XCTestCase {
    // MARK: - Bottom Dock State Machine

    func testDockVisibilityFollowsTopLevelRoutesKeyboardAndAppLock() {
        var dock = NativeDockStateMachine()
        XCTAssertFalse(dock.isVisible)
        XCTAssertFalse(dock.shouldReserveBottomInset)
        XCTAssertTrue(dock.shouldShowFloatingEdgeSwitcher)

        // Authenticated top-level Home view shows dock and hides redundant edge switcher.
        dock.isAuthenticated = true
        dock.nav = NavStateSyncPayload(
            routeKind: .home,
            isHub: true,
            activeTab: .home,
            pendingApprovals: 2,
            runningAgents: 1,
            showDock: true
        )
        XCTAssertTrue(dock.isVisible)
        XCTAssertTrue(dock.shouldReserveBottomInset)
        XCTAssertFalse(dock.shouldShowFloatingEdgeSwitcher)
        XCTAssertEqual(dock.visibleTabs, [.home, .agents, .notes, .hub])
        XCTAssertEqual(dock.pendingApprovalsBadgeText, "2")

        // Collapses automatically on Chat, Terminal, Notes Breakout, Ink Breakout, and Other
        // even if `showDock` is erroneously set to true.
        for collapsedKind: NativeNavRouteKind in [.chat, .terminal, .notesBreakout, .inkBreakout, .other] {
            dock.nav = NavStateSyncPayload(
                routeKind: collapsedKind,
                isHub: true,
                activeTab: nil,
                pendingApprovals: 1,
                runningAgents: 1,
                showDock: true
            )
            XCTAssertFalse(dock.isVisible, "Dock must collapse on \(collapsedKind)")
            XCTAssertFalse(dock.shouldReserveBottomInset)
            XCTAssertTrue(dock.shouldShowFloatingEdgeSwitcher)
        }

        // Restores on top-level Agents/Notes/Hub views.
        for topLevel: NativeNavRouteKind in [.home, .agents, .notes, .hub] {
            dock.nav = NavStateSyncPayload(
                routeKind: topLevel,
                isHub: false,
                activeTab: .home,
                pendingApprovals: 0,
                runningAgents: 0,
                showDock: true
            )
            XCTAssertTrue(dock.isVisible, "Dock should show on \(topLevel)")
            XCTAssertEqual(dock.visibleTabs, [.home, .agents, .notes])
        }

        // Collapses when soft keyboard opens and restores when dismissed.
        dock.isKeyboardVisible = true
        XCTAssertFalse(dock.isVisible)
        XCTAssertFalse(dock.shouldReserveBottomInset)
        dock.isKeyboardVisible = false
        XCTAssertTrue(dock.isVisible)

        // Collapses and denies tab/quick-capture actions while App Lock is active.
        dock.isLocked = true
        XCTAssertFalse(dock.isVisible)
        XCTAssertFalse(dock.shouldShowFloatingEdgeSwitcher)
        XCTAssertNil(dock.actionForTabTap(.agents))
        XCTAssertNil(dock.actionForQuickCapture())
        dock.isLocked = false

        // Non-Hub server omits Hub tab and ignores Hub tap.
        XCTAssertNil(dock.actionForTabTap(.hub))
        XCTAssertEqual(
            dock.actionForTabTap(.agents),
            NativeChromeActionPayload(action: .dockTab, tab: .agents, source: .dock)
        )
        XCTAssertEqual(
            dock.actionForQuickCapture(),
            NativeChromeActionPayload(action: .quickCapture, source: .dock)
        )

        // Badge caps cleanly at "99+".
        dock.nav = NavStateSyncPayload(
            routeKind: .home,
            isHub: true,
            activeTab: .home,
            pendingApprovals: 142,
            runningAgents: 0,
            showDock: true
        )
        XCTAssertEqual(dock.pendingApprovalsBadgeText, "99+")

        // Sheet presentation or load error hides dock.
        dock.isPresentedAsSheet = true
        XCTAssertFalse(dock.isVisible)
        dock.isPresentedAsSheet = false
        dock.hasLoadError = true
        XCTAssertFalse(dock.isVisible)
        dock.hasLoadError = false

        // Logout / server switch clears all dock nav state.
        dock.clearOnLogoutOrServerSwitch()
        XCTAssertFalse(dock.isAuthenticated)
        XCTAssertFalse(dock.isVisible)
        XCTAssertEqual(dock.nav, .empty)
    }

    // MARK: - Approval Banner Queue

    func testApprovalBannerQueueDedupFIFOAndExplicitDecisions() {
        var queue = NativeApprovalBannerQueue()
        let first = ApprovalBannerPayload(
            approvalId: "ap-1",
            sessionId: "sess-1",
            hostId: "dev01",
            agentKind: .coding,
            url: "#/h/dev01/s/sess-1"
        )
        let second = ApprovalBannerPayload(
            approvalId: "ap-2",
            sessionId: "chat-2",
            hostId: nil,
            agentKind: .pocket,
            url: "#/planner/chat-2"
        )

        XCTAssertEqual(first.agentKind.bannerTitle, "Coding Agent — Approval needed")
        XCTAssertEqual(second.agentKind.bannerTitle, "Pocket Agent — Approval needed")

        XCTAssertEqual(queue.enqueue(first, isLocked: false), .presented)
        XCTAssertEqual(queue.enqueue(first, isLocked: false), .duplicate)
        XCTAssertEqual(queue.enqueue(second, isLocked: false), .queued)
        XCTAssertEqual(queue.currentBanner(isLocked: false), first)
        XCTAssertEqual(queue.additionalQueuedCount(isLocked: false), 1)

        // Explicit Allow emits chrome action and advances FIFO to second banner.
        let allowAction = queue.triggerDecision(.allow, isLocked: false)
        XCTAssertEqual(
            allowAction,
            NativeChromeActionPayload(
                action: .approvalAllow,
                approvalId: "ap-1",
                sessionId: "sess-1",
                hostId: "dev01",
                agentKind: .coding,
                url: "#/h/dev01/s/sess-1",
                source: .approvalBanner
            )
        )
        XCTAssertEqual(queue.currentBanner(isLocked: false), second)
        XCTAssertEqual(queue.additionalQueuedCount(isLocked: false), 0)

        // Explicit Deny emits deny action and empties queue.
        let denyAction = queue.triggerDecision(.deny, isLocked: false)
        XCTAssertEqual(
            denyAction,
            NativeChromeActionPayload(
                action: .approvalDeny,
                approvalId: "ap-2",
                sessionId: "chat-2",
                hostId: nil,
                agentKind: .pocket,
                url: "#/planner/chat-2",
                source: .approvalBanner
            )
        )
        XCTAssertNil(queue.currentBanner(isLocked: false))

        // Open action and local dismiss-without-decision never auto-approve.
        XCTAssertEqual(queue.enqueue(first, isLocked: false), .presented)
        XCTAssertEqual(queue.enqueue(second, isLocked: false), .queued)
        let openAction = queue.triggerDecision(.open, isLocked: false)
        XCTAssertEqual(openAction?.action, .approvalOpen)
        XCTAssertEqual(queue.currentBanner(isLocked: false), second)
        XCTAssertTrue(queue.dismissCurrentLocallyWithoutDecision(isLocked: false))
        XCTAssertNil(queue.currentBanner(isLocked: false))
    }

    func testApprovalBannerDefersWhileLockedDeniesActionsAndHonorsDismissWhileLocked() {
        var queue = NativeApprovalBannerQueue()
        let lockedA = ApprovalBannerPayload(
            approvalId: "ap-locked-a",
            sessionId: "s-a",
            agentKind: .coding,
            url: "#/s/s-a"
        )
        let lockedB = ApprovalBannerPayload(
            approvalId: "ap-locked-b",
            sessionId: "c-b",
            agentKind: .pocket,
            url: "#/planner/c-b"
        )

        // While locked: banners are deferred (never displayed), and actions are strictly denied.
        XCTAssertEqual(queue.enqueue(lockedA, isLocked: true), .deferredWhileLocked)
        XCTAssertEqual(queue.enqueue(lockedB, isLocked: true), .deferredWhileLocked)
        XCTAssertNil(queue.currentBanner(isLocked: true))
        XCTAssertEqual(queue.additionalQueuedCount(isLocked: true), 0)
        XCTAssertNil(queue.triggerDecision(.allow, isLocked: true))
        XCTAssertNil(queue.triggerDecision(.deny, isLocked: true))
        XCTAssertNil(queue.triggerDecision(.open, isLocked: true))
        XCTAssertFalse(queue.dismissCurrentLocallyWithoutDecision(isLocked: true))

        // Dismiss arriving while locked removes the resolved approval before unlock.
        XCTAssertTrue(queue.dismiss(approvalID: "ap-locked-a"))
        XCTAssertFalse(queue.dismiss(approvalID: "ap-nonexistent"))

        // Promotion while still locked is a no-op.
        XCTAssertFalse(queue.promoteDeferredOnUnlock(isLocked: true))

        // Unlocking promotes only the still-pending banner and requests a warning haptic.
        XCTAssertTrue(queue.promoteDeferredOnUnlock(isLocked: false))
        XCTAssertEqual(queue.currentBanner(isLocked: false), lockedB)
        XCTAssertEqual(queue.additionalQueuedCount(isLocked: false), 0)

        // Locking hides visible banner and denies Allow/Deny until unlocked again.
        XCTAssertNil(queue.currentBanner(isLocked: true))
        XCTAssertNil(queue.triggerDecision(.allow, isLocked: true))
        XCTAssertEqual(queue.currentBanner(isLocked: false), lockedB)

        // Queue capacity cap is enforced cleanly.
        for idx in 0..<(NativeChromeLimits.maxApprovalQueueDepth + 5) {
            queue.enqueue(
                ApprovalBannerPayload(
                    approvalId: "ap-cap-\(idx)",
                    sessionId: "s-\(idx)",
                    agentKind: .coding,
                    url: "#/s/s-\(idx)"
                ),
                isLocked: false
            )
        }
        XCTAssertEqual(queue.visibleQueue.count, NativeChromeLimits.maxApprovalQueueDepth)

        // Logout / server switch clears both visible and deferred queues.
        queue.enqueue(lockedA, isLocked: true)
        queue.clearAll()
        XCTAssertTrue(queue.visibleQueue.isEmpty)
        XCTAssertTrue(queue.deferredQueue.isEmpty)
    }

    // MARK: - Voice HUD & Remote Command Lifecycle

    func testVoiceHUDNowPlayingAndRemoteCommandLifecycle() {
        var hud = NativeVoiceHUDStateMachine()
        XCTAssertFalse(hud.isHUDVisible(isLocked: false))
        XCTAssertFalse(hud.shouldRegisterRemoteCommands)
        XCTAssertNil(hud.nowPlayingSnapshot)
        XCTAssertNil(hud.actionForRemoteCommand(.togglePlayPause, isLocked: false))

        // Acquire voice lease and sync Gemini Live active state.
        hud.setAudioLease(true)
        hud.applyVoiceSync(VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: false, level: 0.35))
        XCTAssertTrue(hud.isHUDVisible(isLocked: false))
        XCTAssertFalse(hud.isHUDVisible(isLocked: true))
        XCTAssertTrue(hud.shouldRegisterRemoteCommands)
        XCTAssertEqual(
            hud.nowPlayingSnapshot,
            VoiceNowPlayingSnapshot(
                title: "Gemini Live",
                subtitle: "PocketAgent · Live",
                playbackRate: 1.0,
                isLiveStream: true
            )
        )

        // Reactive bar levels rise above baseline and peak at the center bar.
        let activeBars = NativeVoiceHUDStateMachine.barLevels(level: 0.35, muted: false, barCount: 5)
        XCTAssertEqual(activeBars.count, 5)
        XCTAssertGreaterThan(activeBars[2], activeBars[0])
        XCTAssertTrue(activeBars.allSatisfy { $0 >= 0.18 && $0 <= 1.0 })

        // Muting flattens bars and updates Now Playing playbackRate to 0.0.
        hud.applyVoiceSync(VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: true, level: 0.35))
        let mutedBars = NativeVoiceHUDStateMachine.barLevels(level: 0.35, muted: true, barCount: 5)
        XCTAssertEqual(mutedBars, [0.18, 0.18, 0.18, 0.18, 0.18])
        XCTAssertEqual(hud.nowPlayingSnapshot?.playbackRate, 0.0)
        XCTAssertEqual(hud.nowPlayingSnapshot?.subtitle, "PocketAgent · Muted")

        // HUD buttons work unlocked, denied while locked.
        XCTAssertEqual(
            hud.actionForHUDToggleMute(isLocked: false),
            NativeChromeActionPayload(action: .voiceToggleMute, source: .voiceHud)
        )
        XCTAssertEqual(
            hud.actionForHUDStop(isLocked: false),
            NativeChromeActionPayload(action: .voiceStop, source: .voiceHud)
        )
        XCTAssertNil(hud.actionForHUDToggleMute(isLocked: true))
        XCTAssertNil(hud.actionForHUDStop(isLocked: true))

        // AirPods / Lock Screen remote commands route while lease is held.
        XCTAssertEqual(
            hud.actionForRemoteCommand(.togglePlayPause, isLocked: false),
            NativeChromeActionPayload(action: .voiceToggleMute, source: .remoteCommand)
        )
        XCTAssertEqual(
            hud.actionForRemoteCommand(.stop, isLocked: true),
            NativeChromeActionPayload(action: .voiceStop, source: .remoteCommand)
        )
        // App Lock blocks unmute while muted.
        XCTAssertNil(hud.actionForRemoteCommand(.play, isLocked: true))
        XCTAssertNil(hud.actionForRemoteCommand(.togglePlayPause, isLocked: true))

        // PTT mode supports stop, not mute.
        hud.applyVoiceSync(VoiceStateSyncPayload(active: true, mode: .ptt, muted: false, level: 0.5))
        XCTAssertNil(hud.actionForHUDToggleMute(isLocked: false))
        XCTAssertEqual(hud.actionForHUDStop(isLocked: false)?.action, .voiceStop)

        // Releasing voice lease immediately clears Now Playing metadata, HUD, and remote controls.
        hud.setAudioLease(false)
        XCTAssertFalse(hud.shouldRegisterRemoteCommands)
        XCTAssertNil(hud.nowPlayingSnapshot)
        XCTAssertFalse(hud.isHUDVisible(isLocked: false))
        XCTAssertNil(hud.actionForRemoteCommand(.stop, isLocked: false))
    }

    // MARK: - iPad Live Status Pill

    func testIPadLiveStatusPillVisibilityLabelsAndActions() {
        var pill = NativeLiveStatusPillStateMachine(isIPad: true, isAuthenticated: true)
        pill.nav = NavStateSyncPayload(
            routeKind: .home,
            isHub: false,
            activeTab: .home,
            pendingApprovals: 1,
            runningAgents: 2,
            showDock: true
        )
        // Hidden outside Notes/Ink Breakout.
        XCTAssertFalse(pill.isVisible)

        // Visible in Ink Breakout with 1 running agent.
        pill.nav = NavStateSyncPayload(
            routeKind: .inkBreakout,
            isHub: false,
            activeTab: .notes,
            pendingApprovals: 0,
            runningAgents: 1,
            showDock: false
        )
        XCTAssertTrue(pill.isVisible)
        XCTAssertEqual(pill.statusLabel, "1 agent running")
        XCTAssertEqual(pill.collapsedBadgeCount, 1)
        XCTAssertFalse(pill.hasPendingApprovals)
        XCTAssertEqual(pill.agentsTargetHashRoute, "#/agents")
        XCTAssertEqual(
            pill.actionForTapOpenAgents(),
            NativeChromeActionPayload(action: .statusPillOpenAgents, url: "#/agents", source: .statusPill)
        )

        // Visible in Notes Breakout with Hub approval waiting.
        pill.nav = NavStateSyncPayload(
            routeKind: .notesBreakout,
            isHub: true,
            activeTab: .notes,
            pendingApprovals: 1,
            runningAgents: 0,
            showDock: false
        )
        XCTAssertTrue(pill.isVisible)
        XCTAssertEqual(pill.statusLabel, "1 approval waiting")
        XCTAssertTrue(pill.hasPendingApprovals)
        XCTAssertEqual(pill.agentsTargetHashRoute, "#/hub/agents")

        // Combined counts label.
        pill.nav = NavStateSyncPayload(
            routeKind: .inkBreakout,
            isHub: true,
            activeTab: .notes,
            pendingApprovals: 2,
            runningAgents: 3,
            showDock: false
        )
        XCTAssertEqual(pill.statusLabel, "2 approvals waiting · 3 running")
        XCTAssertEqual(pill.collapsedBadgeCount, 2)

        // Hidden on iPhone, when counts are zero, or when locked.
        pill.isIPad = false
        XCTAssertFalse(pill.isVisible)
        pill.isIPad = true
        pill.isLocked = true
        XCTAssertFalse(pill.isVisible)
        XCTAssertNil(pill.actionForTapOpenAgents())
        pill.isLocked = false

        pill.nav = NavStateSyncPayload(
            routeKind: .inkBreakout,
            isHub: true,
            activeTab: .notes,
            pendingApprovals: 0,
            runningAgents: 0,
            showDock: false
        )
        XCTAssertFalse(pill.isVisible)
        XCTAssertNil(pill.statusLabel)

        pill.clearOnLogoutOrServerSwitch()
        XCTAssertFalse(pill.isAuthenticated)
        XCTAssertFalse(pill.isVisible)
    }
}
