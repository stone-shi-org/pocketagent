#if canImport(UIKit)
import CoreGraphics
import Foundation
import SwiftUI
import UIKit
import XCTest
@testable import PocketAgentCore
@testable import PocketAgentUI

@MainActor
final class IPadWideShellTests: XCTestCase {
    // MARK: - Wide iPad Activation Policy

    func testUsesWideIPadLayoutStrictlyRequiresPadRegularFastPathUnlockedProfile() {
        // Active on iPad regular width with Fast-Path enabled, profile active, unlocked
        XCTAssertTrue(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )

        // Active on Full Web handoffs from Fast-Path so the one-row toolbar & sidebar stay consistent
        XCTAssertTrue(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .webView(.fullWebView)
            )
        )
        XCTAssertTrue(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .webView(.notes)
            )
        )

        // Compact width on iPad (Slide Over, small Split View) keeps NativeHomeView unchanged
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: false,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )

        // iPhone (even landscape Plus/Pro Max regular width) is never affected
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: false,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )

        // Fast-Path off by default until PA-446 -> wide iPad layout stays inactive
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: false,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )

        // Locked, no profile, authRequired, and fastPathDisabled all stay inactive
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: true,
                activeSurface: .native
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: false,
                isLocked: false,
                activeSurface: .native
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .webView(.authRequired)
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .webView(.fastPathDisabled)
            )
        )
    }

    // MARK: - Orientation & Sidebar Visibility State Machine

    func testSidebarStartsOpenInLandscapeHiddenInPortraitAndClosesOnSelectionInPortrait() {
        var state = IPadSidebarVisibilityState()

        // Initial portrait launch -> hidden
        state.applyOrientation(isLandscape: false)
        XCTAssertFalse(state.isOpen)

        // Open via button or edge swipe -> visible
        state.open()
        XCTAssertTrue(state.isOpen)

        // Picking a row in portrait closes the overlaid sidebar
        state.handleNavigationSelection(isLandscape: false)
        XCTAssertFalse(state.isOpen)

        // Rotating portrait -> landscape opens the sidebar
        state.applyOrientation(isLandscape: true)
        XCTAssertTrue(state.isOpen)

        // Picking a row in landscape keeps the docked sidebar open
        state.handleNavigationSelection(isLandscape: true)
        XCTAssertTrue(state.isOpen)

        // User can hide the sidebar in landscape; same-orientation resize preserves choice
        state.toggle()
        XCTAssertFalse(state.isOpen)
        state.applyOrientation(isLandscape: true)
        XCTAssertFalse(state.isOpen)

        // Rotating landscape -> portrait keeps sidebar hidden
        state.applyOrientation(isLandscape: false)
        XCTAssertFalse(state.isOpen)
    }

    func testDockedLeadingInsetAppliesOnlyInLandscapeWhenOpen() {
        let landscape = CGSize(width: 1180, height: 820)
        let portrait = CGSize(width: 820, height: 1180)

        let insetOpenLandscape = IPadWideLayoutPolicy.dockedLeadingInset(
            containerSize: landscape,
            isSidebarOpen: true
        )
        XCTAssertGreaterThan(insetOpenLandscape, 250)

        XCTAssertEqual(
            IPadWideLayoutPolicy.dockedLeadingInset(containerSize: landscape, isSidebarOpen: false),
            0
        )
        XCTAssertEqual(
            IPadWideLayoutPolicy.dockedLeadingInset(containerSize: portrait, isSidebarOpen: true),
            0
        )
        XCTAssertEqual(
            IPadWideLayoutPolicy.dockedLeadingInset(containerSize: portrait, isSidebarOpen: false),
            0
        )
    }

    // MARK: - Edge Swipe Conflict Protection

    func testEdgeSwipeDisabledOnTerminalFullWebNotesLockedSidebarOpenAndModal() {
        // Safe native surfaces when unlocked, closed, no modal
        for safeSurface: MacToolbarSurfaceKind in [.codingSession, .plannerChat, .conversation, .docWorkspace, .missionControl, .home] {
            XCTAssertTrue(
                IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                    surface: safeSurface,
                    isLocked: false,
                    isSidebarOpen: false,
                    hasModalOverlay: false
                ),
                "Expected edge swipe enabled on \(safeSurface)"
            )
        }

        // Must never conflict with Terminal, Full Web (Ink/PDF/web), or Notes
        for conflictedSurface: MacToolbarSurfaceKind in [.terminal, .fullWeb, .notes] {
            XCTAssertFalse(
                IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                    surface: conflictedSurface,
                    isLocked: false,
                    isSidebarOpen: false,
                    hasModalOverlay: false
                ),
                "Expected edge swipe disabled on \(conflictedSurface)"
            )
        }

        // Must never trigger when locked, already open, or under a modal sheet
        XCTAssertFalse(
            IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface: .codingSession,
                isLocked: true,
                isSidebarOpen: false,
                hasModalOverlay: false
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface: .codingSession,
                isLocked: false,
                isSidebarOpen: true,
                hasModalOverlay: false
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.allowsSidebarEdgeSwipe(
                surface: .codingSession,
                isLocked: false,
                isSidebarOpen: false,
                hasModalOverlay: true
            )
        )
    }

    // MARK: - Disappearing Sidebar Row Never Closes Open Chat

    func testCollapsingFolderOrFilteringSidebarDoesNotClearSelectedChat() {
        let suiteName = "IPadWideShellTests.disappearing.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(defaults: defaults)
        router.setFastPathEnabled(true)

        let session = FleetSessionItem(
            sessionID: "sess-1",
            title: "Fix sidebar selection",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            workspaceLabel: "pocketagent",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            awaitingApproval: false,
            unread: false,
            pinned: false
        )
        let project = FleetProjectItem(
            cwd: "/src/pocketagent",
            name: "pocketagent",
            workspaceLabel: "pocketagent",
            isGitRepo: true,
            gitBranch: "master",
            chats: [
                FleetProjectChatRef(
                    id: "ref-1",
                    sessionID: "sess-1",
                    conversationID: nil,
                    title: "Fix sidebar selection",
                    agentDisplayName: "Claude Code",
                    transport: .structured,
                    isLive: true,
                    isBusy: true,
                    cwd: "/src/pocketagent"
                ),
            ]
        )

        guard let target = session.nativeChatTarget else {
            return XCTFail("Expected structured session to produce nativeChatTarget")
        }
        router.selectNativeTarget(target)
        XCTAssertEqual(router.selectedTarget, target)

        // Collapse folder -> chat row disappears from `MacSidebarModel.projectLines`
        let collapsedLines = MacSidebarModel.projectLines(
            projects: [project],
            sessions: [session],
            searchQuery: "",
            collapsedProjectIDs: [project.id]
        )
        XCTAssertFalse(collapsedLines.contains {
            if case .chat(.session(let item), _) = $0 { return item.sessionID == "sess-1" }
            return false
        })
        XCTAssertEqual(router.selectedTarget, target)

        // Search filter that excludes the open chat -> chat row disappears
        let filteredLines = MacSidebarModel.projectLines(
            projects: [project],
            sessions: [session],
            searchQuery: "unrelated-query",
            collapsedProjectIDs: []
        )
        XCTAssertTrue(filteredLines.isEmpty)
        XCTAssertEqual(router.selectedTarget, target)
    }

    // MARK: - Scroll Position Memory & Wipe Invariants

    func testChatScrollMemoryPersistsPerTargetAndWipesOnClearAll() {
        let memory = NativeChatScrollMemory()
        memory.save(anchorID: "msg:turn-4", for: "session:local:s1")
        memory.save(anchorID: NativeChatScrollMemory.bottomAnchorID, for: "planner:local:p1")

        XCTAssertEqual(memory.anchorID(for: "session:local:s1"), "msg:turn-4")
        XCTAssertEqual(memory.anchorID(for: "planner:local:p1"), NativeChatScrollMemory.bottomAnchorID)
        XCTAssertEqual(memory.count, 2)

        memory.clear(targetID: "session:local:s1")
        XCTAssertNil(memory.anchorID(for: "session:local:s1"))
        XCTAssertEqual(memory.count, 1)

        // App Lock / logout / server switch wipes all saved scroll anchors
        memory.clearAll()
        XCTAssertEqual(memory.count, 0)
        XCTAssertNil(memory.anchorID(for: "planner:local:p1"))
    }

    // MARK: - Multi-Window Independence

    func testTwoIPadWindowsMaintainIndependentOpenChatsSidebarAndScrollState() {
        let suiteName = "IPadWideShellTests.multiwin.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let routerWindowA = FastPathRouter(defaults: defaults)
        let routerWindowB = FastPathRouter(defaults: defaults)
        routerWindowA.setFastPathEnabled(true)
        routerWindowB.setFastPathEnabled(true)

        let chatA = FastPathTargetSelection.codingSession(
            sessionID: "sess-a",
            hostID: nil,
            title: "Fix sidebar selection",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            isLive: true
        )
        let chatB = FastPathTargetSelection.plannerChat(
            chatID: "plan-b",
            hostID: nil,
            title: "Weekly digest",
            workspaceName: "Default"
        )

        routerWindowA.selectNativeTarget(chatA)
        routerWindowB.selectNativeTarget(chatB)

        XCTAssertEqual(routerWindowA.selectedTarget, chatA)
        XCTAssertEqual(routerWindowB.selectedTarget, chatB)
        XCTAssertNotEqual(routerWindowA.selectedTarget, routerWindowB.selectedTarget)

        var sidebarA = IPadSidebarVisibilityState(isLandscape: true)
        var sidebarB = IPadSidebarVisibilityState(isLandscape: true)
        sidebarA.close()
        XCTAssertFalse(sidebarA.isOpen)
        XCTAssertTrue(sidebarB.isOpen)

        let scrollA = NativeChatScrollMemory()
        let scrollB = NativeChatScrollMemory()
        scrollA.save(anchorID: "msg:10", for: chatA.id)
        scrollB.save(anchorID: "msg:2", for: chatB.id)
        XCTAssertEqual(scrollA.anchorID(for: chatA.id), "msg:10")
        XCTAssertNil(scrollA.anchorID(for: chatB.id))
        XCTAssertEqual(scrollB.anchorID(for: chatB.id), "msg:2")
    }

    // MARK: - App Lock Redaction for Titles, Sidebar Summary, and Usage Line

    func testAppLockRedactsToolbarTitleSidebarSummaryAndUsageLine() {
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-secret",
            hostID: nil,
            title: "Secret Production Incident",
            agentDisplayName: "Claude Code",
            cwd: "/src/secret-repo",
            isLive: true
        )

        let lockedTitle = MacToolbarModel.resolveTitle(
            isLocked: true,
            hasActiveProfile: true,
            profileName: "homesrv",
            profileHost: "homesrv.local",
            selectedHostLabel: "homesrv",
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target
        )
        XCTAssertEqual(lockedTitle, .lockedRedacted)
        XCTAssertEqual(lockedTitle.title, WindowTitleConstants.defaultTitle)
        XCTAssertNil(lockedTitle.subtitle)

        let unlockedTitle = MacToolbarModel.resolveTitle(
            isLocked: false,
            hasActiveProfile: true,
            profileName: "homesrv",
            profileHost: "homesrv.local",
            selectedHostLabel: "homesrv",
            isHub: false,
            isShowingNativeFastPath: true,
            isShowingMissionControl: false,
            selectedTarget: target
        )
        XCTAssertEqual(unlockedTitle.title, "Secret Production Incident")
        XCTAssertEqual(unlockedTitle.subtitle, "secret-repo")

        let lockedSummary = MacSidebarTopSummary.build(
            isLocked: true,
            isHub: false,
            hosts: [],
            selectedHostID: nil,
            sessions: [],
            plannerChats: [],
            homePendingApprovalsCount: 3,
            inboxApprovalsCount: 3,
            inboxBrowserHelpsCount: 1,
            homeBrowsersPendingHelpCount: 1,
            failedCICount: 2,
            dueReviewsCount: 4,
            uncheckedDigestCount: 2,
            isOnline: true,
            isOfflineReaderEnabled: false,
            offlineCachedNoteCount: 0,
            offlinePendingMasteryCount: 0,
            offlineConflictMasteryCount: 0
        )
        XCTAssertEqual(lockedSummary, .empty)

        let provider = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [
                NativeUsageWindow(id: "5h", label: "5-hour limit", percentUsed: 84, resetsAtLabel: "in 1h 20m"),
            ]
        )
        XCTAssertNil(
            MacSidebarUsageLineBuilder.build(
                isLocked: true,
                providers: [provider],
                isHub: false,
                selectedHostID: nil
            )
        )
        let unlockedUsage = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [provider],
            isHub: false,
            selectedHostID: nil
        )
        XCTAssertEqual(unlockedUsage?.providerDisplayName, "Claude")
        XCTAssertEqual(unlockedUsage?.roundedPercent, 84)
        XCTAssertEqual(unlockedUsage?.isWarning, true)
    }

    // MARK: - Tap Targets Meet 44 pt Minimum

    func testLayoutConstantsEnforce44ptTouchMinimumAndNonOverlappingToolbar() {
        XCTAssertGreaterThanOrEqual(IPadWideLayoutPolicy.minTapTargetSize, 44)
        XCTAssertGreaterThanOrEqual(IPadWideLayoutPolicy.toolbarHeight, 44)
        XCTAssertGreaterThan(IPadWideLayoutPolicy.sidebarTopPadding, 0)
    }

    // MARK: - Round 1 Rework Invariants (Wide Dock Suppression & Adaptive Theme)

    func testWideLayoutDockSuppressionClearsEffectiveDockAndNotifiesWebBridge() {
        let store = NativeChromeStore(isIPad: true, isPresentedAsSheet: false, isLocked: false)
        defer { store.teardown() }

        var emittedVisibility: [Bool] = []
        store.onDockVisibilityChanged = { visible in
            emittedVisibility.append(visible)
        }

        store.setAuthenticated(true)
        store.applyNavState(NavStateSyncPayload(
            routeKind: .home,
            isHub: false,
            activeTab: .home,
            pendingApprovals: 0,
            runningAgents: 0,
            showDock: true
        ))
        XCTAssertTrue(store.isEffectiveDockVisible)
        XCTAssertTrue(store.shouldReserveDockBottomInset)
        XCTAssertEqual(emittedVisibility, [true])

        // Entering wide iPad layout suppresses dock visibility and clears data-native-dock
        store.setDockSuppressedForWideLayout(true)
        XCTAssertFalse(store.isEffectiveDockVisible)
        XCTAssertFalse(store.shouldReserveDockBottomInset)
        XCTAssertEqual(emittedVisibility, [true, false])

        // Subsequent web nav syncs while wide must NOT re-enable the bottom dock inset
        store.applyNavState(NavStateSyncPayload(
            routeKind: .agents,
            isHub: false,
            activeTab: .agents,
            pendingApprovals: 1,
            runningAgents: 2,
            showDock: true
        ))
        XCTAssertFalse(store.isEffectiveDockVisible)
        XCTAssertFalse(store.shouldReserveDockBottomInset)
        XCTAssertEqual(emittedVisibility, [true, false])

        // Leaving wide layout (e.g. Slide Over / compact) restores bottom dock + inset
        store.setDockSuppressedForWideLayout(false)
        XCTAssertTrue(store.isEffectiveDockVisible)
        XCTAssertTrue(store.shouldReserveDockBottomInset)
        XCTAssertEqual(emittedVisibility, [true, false, true])
    }

    func testPocketThemeAdaptsBetweenLightAndDarkWithoutChangingLightPalette() {
        let lightTraits = UITraitCollection(userInterfaceStyle: .light)
        let darkTraits = UITraitCollection(userInterfaceStyle: .dark)

        func rgba(_ color: UIColor, traits: UITraitCollection) -> (CGFloat, CGFloat, CGFloat) {
            var r: CGFloat = 0
            var g: CGFloat = 0
            var b: CGFloat = 0
            var a: CGFloat = 0
            color.resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
            return (r, g, b)
        }

        // Light mode preserves exact pre-redesign hex values (iPhone & compact iPad unchanged)
        let lightBg = rgba(UIColor(PocketTheme.background), traits: lightTraits)
        XCTAssertEqual(lightBg.0, 1.0, accuracy: 0.005)
        XCTAssertEqual(lightBg.1, 1.0, accuracy: 0.005)
        XCTAssertEqual(lightBg.2, 1.0, accuracy: 0.005)

        let lightText = rgba(UIColor(PocketTheme.text), traits: lightTraits)
        XCTAssertLessThan(lightText.0, 0.1)

        // Dark mode uses dark surfaces and high-contrast light text
        let darkBg = rgba(UIColor(PocketTheme.background), traits: darkTraits)
        XCTAssertLessThan(darkBg.0, 0.2)
        XCTAssertLessThan(darkBg.1, 0.2)
        XCTAssertLessThan(darkBg.2, 0.2)

        let darkElevated = rgba(UIColor(PocketTheme.elevated), traits: darkTraits)
        XCTAssertLessThan(darkElevated.0, darkBg.0)

        let darkText = rgba(UIColor(PocketTheme.text), traits: darkTraits)
        XCTAssertGreaterThan(darkText.0, 0.9)
        XCTAssertGreaterThan(darkText.1, 0.9)
        XCTAssertGreaterThan(darkText.2, 0.9)
    }
}
#endif
