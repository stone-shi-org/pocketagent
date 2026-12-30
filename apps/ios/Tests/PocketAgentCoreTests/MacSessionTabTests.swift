import Foundation
@testable import PocketAgentCore
import XCTest

final class MacSessionTabTests: XCTestCase {
    private func codingTarget(
        _ id: String,
        host: String? = nil,
        title: String? = nil
    ) -> FastPathTargetSelection {
        .codingSession(
            sessionID: id,
            hostID: host,
            title: title ?? "Coding \(id)",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )
    }

    private func plannerTarget(
        _ id: String,
        host: String? = nil,
        title: String? = nil
    ) -> FastPathTargetSelection {
        .plannerChat(
            chatID: id,
            hostID: host,
            title: title ?? "Planner \(id)",
            workspaceName: "Default"
        )
    }

    private func terminalTarget(
        _ id: String,
        host: String? = nil,
        title: String? = nil
    ) -> FastPathTargetSelection {
        .terminalSession(
            sessionID: id,
            hostID: host,
            title: title ?? "Shell \(id)",
            agentDisplayName: "Shell",
            cwd: "/src/app",
            isLive: true
        )
    }

    private func notesTarget(
        _ vaultID: String,
        host: String? = nil,
        name: String? = nil,
        notePath: String? = nil
    ) -> FastPathTargetSelection {
        .notesVault(
            vaultID: vaultID,
            hostID: host,
            name: name ?? "Vault \(vaultID)",
            initialNotePath: notePath
        )
    }

    // MARK: - Open & Quiet Single-Tab Visibility

    func testTabBarHiddenWithZeroOrOneOpenItemAndShownWithTwoOrMore() {
        var state = MacSessionTabState()
        XCTAssertFalse(state.shouldShowTabBar)
        XCTAssertNil(state.activeTabID)

        let t1 = codingTarget("s1")
        state.openPreview(t1)
        XCTAssertEqual(state.tabs.count, 1)
        XCTAssertEqual(state.activeTabID, t1.id)
        XCTAssertFalse(state.shouldShowTabBar, "Single chat must stay quiet with no tab bar")

        let t2 = terminalTarget("term1")
        state.openPermanent(t2)
        XCTAssertEqual(state.tabs.count, 2)
        XCTAssertEqual(state.activeTabID, t2.id)
        XCTAssertTrue(state.shouldShowTabBar, "Tab bar appears at 2+ open items")

        state.closeTab(id: t2.id)
        XCTAssertEqual(state.tabs.count, 1)
        XCTAssertFalse(state.shouldShowTabBar, "Tab bar hides again when back to 1 item")
    }

    // MARK: - Preview Replace & Pin on Double Click

    func testSingleClickReplacesPreviewSlotInPlaceAndReportsClosedPreviewID() {
        var state = MacSessionTabState()
        let p1 = codingTarget("s1")
        let a = plannerTarget("p1")
        let b = terminalTarget("term1")
        let c = notesTarget("v1", notePath: "Inbox.md")

        state.openPermanent(p1)
        let firstPreview = state.openPreview(a)
        XCTAssertEqual(state.tabs.map(\.id), [p1.id, a.id])
        XCTAssertEqual(state.tabs[1].isPreview, true)
        XCTAssertEqual(firstPreview.closedTabIDs, [])

        // Second permanent tab appended after preview slot.
        state.openPermanent(b)
        XCTAssertEqual(state.tabs.map(\.id), [p1.id, a.id, b.id])
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, true, false])

        // Next single click replaces the preview slot IN PLACE (index 1), not appending.
        let replaced = state.openPreview(c)
        XCTAssertEqual(state.tabs.map(\.id), [p1.id, c.id, b.id])
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, true, false])
        XCTAssertEqual(state.activeTabID, c.id)
        XCTAssertEqual(replaced.closedTabIDs, [a.id])
        XCTAssertFalse(state.isConnected(a.id))
        XCTAssertTrue(state.isConnected(c.id))
    }

    func testProtectedPreviewTabWithUnsavedNoteIsPromotedInsteadOfOverwritten() {
        var state = MacSessionTabState()
        let dirtyNotes = notesTarget("v1", notePath: "Draft.md")
        let chat = codingTarget("s1")

        state.openPreview(dirtyNotes)
        XCTAssertTrue(state.tabs[0].isPreview)

        let result = state.openPreview(chat, protectedPreviewIDs: [dirtyNotes.id])
        XCTAssertEqual(result.closedTabIDs, [])
        XCTAssertEqual(state.tabs.map(\.id), [dirtyNotes.id, chat.id])
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, true])
        XCTAssertEqual(state.activeTabID, chat.id)
    }

    func testDoubleClickPinsPreviewTabInPlaceSoNextSingleClickOpensNewPreview() {
        var state = MacSessionTabState()
        let a = codingTarget("s1")
        let b = terminalTarget("t1")
        let c = notesTarget("v1")

        // Single click opens A as preview.
        state.openPreview(a)
        XCTAssertTrue(state.tabs[0].isPreview)

        // Double click promotes A to permanent in the exact same slot.
        let promoted = state.openPermanent(a)
        XCTAssertEqual(promoted.closedTabIDs, [])
        XCTAssertEqual(state.tabs.map(\.id), [a.id])
        XCTAssertEqual(state.tabs[0].isPreview, false)

        // Next single click opens B as a brand new preview tab beside A.
        state.openPreview(b)
        XCTAssertEqual(state.tabs.map(\.id), [a.id, b.id])
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, true])

        // Double-clicking the tab itself via `pinPreviewTab` keeps B open too.
        XCTAssertTrue(state.pinPreviewTab(id: b.id))
        XCTAssertFalse(state.pinPreviewTab(id: b.id), "Already permanent returns false")
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, false])

        // Next single click opens C as a third tab in preview mode.
        state.openPreview(c)
        XCTAssertEqual(state.tabs.map(\.id), [a.id, b.id, c.id])
        XCTAssertEqual(state.tabs.map(\.isPreview), [false, false, true])
    }

    // MARK: - Deduplication & Multi-Host Qualification

    func testDedupeFocusesExistingTabWithoutCreatingDuplicatesAndQualifiesByHost() {
        var state = MacSessionTabState()
        let hostA = codingTarget("same-id", host: "dev01", title: "Session on dev01")
        let hostB = codingTarget("same-id", host: "dev02", title: "Session on dev02")
        let notes1 = notesTarget("main", host: "dev01", notePath: "A.md")
        let notes2 = notesTarget("main", host: "dev01", notePath: "B.md")

        state.openPermanent(hostA)
        state.openPermanent(hostB)
        XCTAssertEqual(state.tabs.count, 2, "Same session ID on two Hub hosts must not collide")
        XCTAssertTrue(state.spansMultipleHosts)

        // Single-clicking an already-open tab focuses it without turning it into preview.
        state.openPreview(hostA)
        XCTAssertEqual(state.tabs.count, 2)
        XCTAssertEqual(state.activeTabID, hostA.id)
        XCTAssertEqual(state.tab(id: hostA.id)?.isPreview, false)

        // Opening another note inside the same vault deduplicates to the single vault tab
        // and updates its active note path.
        state.openPreview(notes1)
        XCTAssertEqual(state.tabs.count, 3)
        XCTAssertEqual(state.tab(id: notes1.id)?.scrollState.activeNotePath, "A.md")

        state.openPermanent(notes2)
        XCTAssertEqual(state.tabs.count, 3, "Same vault on same host must deduplicate")
        XCTAssertEqual(state.tab(id: notes1.id)?.isPreview, false)
        XCTAssertEqual(state.tab(id: notes1.id)?.scrollState.activeNotePath, "B.md")
    }

    // MARK: - Close, Close Others & Tab Cycling

    func testCloseSelectsNeighborFallbackAndLeavesOtherTabsUntouched() {
        var state = MacSessionTabState()
        let a = codingTarget("a")
        let b = terminalTarget("b")
        let c = notesTarget("c")

        state.openPermanent(a)
        state.openPermanent(b)
        state.openPermanent(c)

        // Closing non-active tab keeps active tab unchanged.
        state.selectTab(id: a.id)
        let closeB = state.closeTab(id: b.id)
        XCTAssertEqual(closeB.closedTabIDs, [b.id])
        XCTAssertEqual(state.tabs.map(\.id), [a.id, c.id])
        XCTAssertEqual(state.activeTabID, a.id)

        // Closing active tab at index 0 falls forward to the tab sliding into index 0.
        let closeA = state.closeTab(id: a.id)
        XCTAssertEqual(closeA.closedTabIDs, [a.id])
        XCTAssertEqual(state.tabs.map(\.id), [c.id])
        XCTAssertEqual(state.activeTabID, c.id)

        // Re-add two tabs, select last, close last -> falls back to preceding tab.
        state.openPermanent(a)
        state.openPermanent(b)
        XCTAssertEqual(state.activeTabID, b.id)
        state.closeTab(id: b.id)
        XCTAssertEqual(state.tabs.map(\.id), [c.id, a.id])
        XCTAssertEqual(state.activeTabID, a.id)

        // Closing final remaining tab yields nil active tab.
        state.closeTab(id: a.id)
        state.closeTab(id: c.id)
        XCTAssertTrue(state.tabs.isEmpty)
        XCTAssertNil(state.activeTabID)
    }

    func testCloseOthersKeepsSelectedAndProtectedTabs() {
        var state = MacSessionTabState()
        let a = codingTarget("a")
        let b = notesTarget("b")
        let c = terminalTarget("c")
        let d = plannerTarget("d")

        state.openPermanent(a)
        state.openPermanent(b)
        state.openPermanent(c)
        state.openPermanent(d)

        let partial = state.closeOtherTabs(keeping: c.id, protectedIDs: [b.id])
        XCTAssertEqual(partial.closedTabIDs, [a.id, d.id])
        XCTAssertEqual(state.tabs.map(\.id), [b.id, c.id])
        XCTAssertEqual(state.activeTabID, c.id)

        let full = state.closeOtherTabs(keeping: c.id)
        XCTAssertEqual(full.closedTabIDs, [b.id])
        XCTAssertEqual(state.tabs.map(\.id), [c.id])
        XCTAssertEqual(state.activeTabID, c.id)
        XCTAssertFalse(state.shouldShowTabBar)
    }

    func testNextAndPreviousTabWrapAroundCleanly() {
        var state = MacSessionTabState()
        let a = codingTarget("a")
        let b = terminalTarget("b")
        let c = notesTarget("c")

        state.openPermanent(a)
        state.selectNextTab()
        XCTAssertEqual(state.activeTabID, a.id)

        state.openPermanent(b)
        state.openPermanent(c)
        XCTAssertEqual(state.activeTabID, c.id)

        state.selectNextTab()
        XCTAssertEqual(state.activeTabID, a.id, "Next wraps from last to first")

        state.selectPreviousTab()
        XCTAssertEqual(state.activeTabID, c.id, "Previous wraps from first to last")

        state.selectPreviousTab()
        XCTAssertEqual(state.activeTabID, b.id)
    }

    // MARK: - Reorder

    func testReorderByIDsAndDragMovePreservesAllTabsAndActiveSelection() {
        var state = MacSessionTabState()
        let a = codingTarget("a")
        let b = terminalTarget("b")
        let c = notesTarget("c")
        let d = plannerTarget("d")

        state.openPermanent(a)
        state.openPermanent(b)
        state.openPermanent(c)
        state.openPermanent(d)
        state.selectTab(id: b.id)

        XCTAssertTrue(state.moveTab(movingID: d.id, toTargetID: a.id))
        XCTAssertEqual(state.tabs.map(\.id), [d.id, a.id, b.id, c.id])
        XCTAssertEqual(state.activeTabID, b.id)

        // Full orderedIDs reorder ignores unknown/duplicate IDs and keeps omitted tabs at the tail.
        state.reorder(orderedIDs: [c.id, "unknown", a.id, c.id])
        XCTAssertEqual(state.tabs.map(\.id), [c.id, a.id, d.id, b.id])
        XCTAssertEqual(state.activeTabID, b.id)
    }

    // MARK: - Bounded LRU Eviction & Scroll Preservation (10 Tabs Open)

    func testLRUEvictionCapsConnectedTabsAtFourAcrossTenOpenTabsAndReconnectsOnSelect() {
        var state = MacSessionTabState(maxConnectedTabs: 4)
        let targets = (1...10).map { codingTarget("s\($0)") }

        for (idx, target) in targets.enumerated() {
            let result = state.openPermanent(target)
            state.updateScrollState(
                MacTabScrollState(scrollOffsetY: Double((idx + 1) * 120), isPinnedToBottom: false),
                for: target.id
            )
            XCTAssertLessThanOrEqual(state.connectedTabIDs.count, 4)
            if idx < 4 {
                XCTAssertEqual(result.evictedTabIDs, [])
            } else {
                XCTAssertEqual(result.evictedTabIDs, [targets[idx - 4].id])
            }
        }

        XCTAssertEqual(state.tabs.count, 10)
        XCTAssertEqual(state.connectedTabIDs, [targets[6].id, targets[7].id, targets[8].id, targets[9].id])
        XCTAssertFalse(state.isConnected(targets[0].id))

        // Scroll state of evicted tab #1 is still preserved strictly in memory.
        XCTAssertEqual(state.tab(id: targets[0].id)?.scrollState.scrollOffsetY, 120)
        XCTAssertEqual(state.tab(id: targets[0].id)?.scrollState.isPinnedToBottom, false)

        // Selecting evicted tab #1 reconnects it and evicts LRU tab #7 (`targets[6]`).
        let reselect = state.selectTab(id: targets[0].id)
        XCTAssertEqual(reselect.evictedTabIDs, [targets[6].id])
        XCTAssertEqual(state.activeTabID, targets[0].id)
        XCTAssertEqual(state.connectedTabIDs, [targets[7].id, targets[8].id, targets[9].id, targets[0].id])
        XCTAssertTrue(state.isConnected(targets[0].id))
        XCTAssertFalse(state.isConnected(targets[6].id))

        // Closing the active tab falls back to its neighbor (tab #2, which was evicted),
        // reconnecting tab #2 while keeping connected count <= 4.
        let closeRes = state.closeTab(id: targets[0].id)
        XCTAssertEqual(closeRes.closedTabIDs, [targets[0].id])
        XCTAssertEqual(state.activeTabID, targets[1].id)
        XCTAssertTrue(state.isConnected(targets[1].id))
        XCTAssertLessThanOrEqual(state.connectedTabIDs.count, 4)
    }

    // MARK: - App Lock, Logout & Server Switch Wipes

    func testAppLockAndLogoutWipeAllTabsAndRefuseMutationsWhileLocked() {
        var state = MacSessionTabState(maxConnectedTabs: 4)
        let a = codingTarget("a")
        let b = terminalTarget("b")
        let c = notesTarget("c", notePath: "Secret.md")

        state.openPermanent(a)
        state.openPermanent(b)
        state.openPermanent(c)
        XCTAssertTrue(state.shouldShowTabBar)

        // App Lock immediately hides and wipes every open tab and reports all closed IDs.
        let lockRes = state.setLocked(true)
        XCTAssertTrue(state.isLocked)
        XCTAssertFalse(state.shouldShowTabBar)
        XCTAssertTrue(state.tabs.isEmpty)
        XCTAssertNil(state.activeTabID)
        XCTAssertTrue(state.connectedTabIDs.isEmpty)
        XCTAssertEqual(lockRes.closedTabIDs, [a.id, b.id, c.id])

        // Mutations while locked are strictly ignored.
        state.openPermanent(a)
        state.openPreview(b)
        XCTAssertTrue(state.tabs.isEmpty)
        XCTAssertFalse(state.shouldShowTabBar)

        // Unlocking allows fresh tabs; logout / server switch wipes all immediately.
        state.setLocked(false)
        state.openPermanent(a)
        state.openPermanent(b)
        XCTAssertEqual(state.tabs.count, 2)

        let wipeRes = state.wipeAll()
        XCTAssertTrue(state.tabs.isEmpty)
        XCTAssertNil(state.activeTabID)
        XCTAssertTrue(state.connectedTabIDs.isEmpty)
        XCTAssertEqual(wipeRes.closedTabIDs, [a.id, b.id])
    }

    // MARK: - Status Dots Reusing `MacSidebarTrailingDot`

    func testBackgroundAndEvictedTabsReuseSidebarTrailingDotPriority() {
        let runningSession = FleetSessionItem(
            sessionID: "s-run",
            title: "Build",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            workspaceLabel: "app",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            awaitingApproval: false,
            unread: false
        )
        let unreadSession = FleetSessionItem(
            sessionID: "s-unread",
            title: "Review",
            agent: "codex",
            agentDisplayName: "Codex",
            cwd: "/src/app",
            workspaceLabel: "app",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: false,
            awaitingApproval: false,
            unread: true
        )
        let waitingPlanner = FleetPlannerChatItem(
            chatID: "p-wait",
            hostID: "dev02",
            workspaceName: "Default",
            title: "Deploy",
            isBusy: true,
            awaitingApproval: false,
            unread: true
        )
        let inboxApproval = AttentionApprovalItem(
            approvalID: "apr-1",
            sessionID: "p-wait",
            hostID: "dev02",
            agentKind: .pocket,
            title: "Deploy",
            route: "#/h/dev02/planner/p-wait"
        )
        let idleShell = FleetSessionItem(
            sessionID: "sh-1",
            title: "zsh",
            agent: "shell",
            agentDisplayName: "Shell",
            cwd: "/src/app",
            workspaceLabel: "app",
            transport: .terminal,
            status: "running",
            isLive: true,
            isBusy: false
        )

        let runningTab = MacSessionTab(target: codingTarget("s-run"), isPreview: false)
        let unreadTab = MacSessionTab(target: codingTarget("s-unread"), isPreview: false)
        let waitingTab = MacSessionTab(target: plannerTarget("p-wait", host: "dev02"), isPreview: false)
        let shellTab = MacSessionTab(target: terminalTarget("sh-1"), isPreview: false)
        let notesTab = MacSessionTab(target: notesTarget("v1"), isPreview: false)

        // Evicted (connectedLiveStatus == nil) background tabs still show running, unread, needs-you.
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: runningTab,
                sessions: [runningSession, unreadSession],
                shells: [idleShell],
                plannerChats: [waitingPlanner],
                projects: []
            ),
            .active(.running)
        )
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: unreadTab,
                sessions: [runningSession, unreadSession],
                shells: [idleShell],
                plannerChats: [waitingPlanner],
                projects: []
            ),
            .active(.unread)
        )
        // Orange strictly beats blue even when the planner chat is also running + unread.
        let waitingDot = MacSessionTabStatusResolver.resolveDot(
            for: waitingTab,
            sessions: [],
            shells: [],
            plannerChats: [waitingPlanner],
            projects: [],
            inboxApprovals: [inboxApproval]
        )
        XCTAssertEqual(waitingDot, .needsYou)
        XCTAssertEqual(waitingDot.tone, .orange)

        // Idle live shell and notes vault stay calm (no dot).
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: shellTab,
                sessions: [],
                shells: [idleShell],
                plannerChats: [],
                projects: []
            ),
            .none
        )
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: notesTab,
                sessions: [],
                shells: [],
                plannerChats: [],
                projects: []
            ),
            .none
        )

        // Connected live status upgrades an idle tab immediately, and lock suppresses all dots.
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: runningTab,
                sessions: [],
                shells: [],
                plannerChats: [],
                projects: [],
                connectedLiveStatus: MacTabConnectedLiveStatus(needsYou: true, isRunning: true)
            ),
            .needsYou
        )
        XCTAssertEqual(
            MacSessionTabStatusResolver.resolveDot(
                for: waitingTab,
                sessions: [],
                shells: [],
                plannerChats: [waitingPlanner],
                projects: [],
                inboxApprovals: [inboxApproval],
                isLocked: true
            ),
            .none
        )
    }

    // MARK: - Unsaved Note Close Guard Planner

    func testUnsavedNoteCloseGuardPromptsForMatchingVaultOnly() {
        var state = MacSessionTabState()
        let chat = codingTarget("s1")
        let dirtyVault = notesTarget("v1", host: "dev01", notePath: "Plan.md")
        let otherVault = notesTarget("v1", host: "dev02", notePath: "Other.md")
        let term = terminalTarget("t1")

        state.openPermanent(chat)
        state.openPermanent(dirtyVault)
        state.openPermanent(otherVault)
        state.openPermanent(term)

        let unsaved = MacTabUnsavedNoteSnapshot(
            vaultID: "v1",
            hostID: "dev01",
            summary: "Plan (Vault v1 · dev01)",
            canSave: true,
            hasConflict: false
        )

        // Closing another host's vault with the same vaultID closes immediately without prompt.
        XCTAssertEqual(
            MacSessionTabClosePlanner.planClose(
                candidateTabIDs: [otherVault.id],
                in: state,
                unsavedNote: unsaved
            ),
            .closeImmediately([otherVault.id])
        )

        // Closing the dirty vault pauses to ask the user.
        XCTAssertEqual(
            MacSessionTabClosePlanner.planClose(
                candidateTabIDs: [dirtyVault.id],
                in: state,
                unsavedNote: unsaved
            ),
            .closeCleanThenPrompt(
                cleanTabIDs: [],
                dirtyTabID: dirtyVault.id,
                remainingAfterDirty: [],
                unsavedNote: unsaved
            )
        )

        // Close Others from terminal closes clean tabs before dirty vault and pauses on dirty vault.
        let others = state.closeableOtherTabIDs(keeping: term.id)
        XCTAssertEqual(
            MacSessionTabClosePlanner.planClose(
                candidateTabIDs: others,
                in: state,
                unsavedNote: unsaved
            ),
            .closeCleanThenPrompt(
                cleanTabIDs: [chat.id],
                dirtyTabID: dirtyVault.id,
                remainingAfterDirty: [otherVault.id],
                unsavedNote: unsaved
            )
        )

        // Close Others keeping the dirty vault closes every other clean tab immediately.
        let keepingDirty = state.closeableOtherTabIDs(keeping: dirtyVault.id)
        XCTAssertEqual(
            MacSessionTabClosePlanner.planClose(
                candidateTabIDs: keepingDirty,
                in: state,
                unsavedNote: unsaved
            ),
            .closeImmediately([chat.id, otherVault.id, term.id])
        )
    }

    // MARK: - Shortcuts & Menu Capabilities

    func testControlTabShortcutMatcherAndMenuCapabilities() {
        XCTAssertEqual(
            MacSessionTabShortcutMatcher.matchControlTabEvent(
                keyCode: MacSessionTabShortcutMatcher.keyCodeTab,
                modifiers: [.control],
                isLocked: false,
                tabCount: 2
            ),
            .nextTab
        )
        XCTAssertEqual(
            MacSessionTabShortcutMatcher.matchControlTabEvent(
                keyCode: MacSessionTabShortcutMatcher.keyCodeTab,
                modifiers: [.control, .shift],
                isLocked: false,
                tabCount: 3
            ),
            .previousTab
        )
        // Ignored when single tab or locked.
        XCTAssertNil(
            MacSessionTabShortcutMatcher.matchControlTabEvent(
                keyCode: MacSessionTabShortcutMatcher.keyCodeTab,
                modifiers: [.control],
                isLocked: false,
                tabCount: 1
            )
        )
        XCTAssertNil(
            MacSessionTabShortcutMatcher.matchControlTabEvent(
                keyCode: MacSessionTabShortcutMatcher.keyCodeTab,
                modifiers: [.control],
                isLocked: true,
                tabCount: 4
            )
        )

        var state = MacSessionTabState()
        state.openPreview(codingTarget("s1"))

        // Single clean tab -> Close Tab (Cmd+W) disabled so system Close Window handles Cmd+W.
        let singleClean = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            hasAttachedSheet: false,
            state: state,
            activeTabHasUnsavedNote: false
        )
        XCTAssertFalse(singleClean.canCloseTab)
        XCTAssertFalse(singleClean.canCycleTabs)
        XCTAssertTrue(singleClean.canMoveTabToNewWindow)
        XCTAssertTrue(singleClean.canPinActivePreviewTab)

        // Single dirty note tab -> Close Tab enabled so Cmd+W asks before discarding edits.
        let singleDirty = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            hasAttachedSheet: false,
            state: state,
            activeTabHasUnsavedNote: true
        )
        XCTAssertTrue(singleDirty.canCloseTab)

        // Two tabs -> Close Tab & cycling enabled unless sheet attached or locked.
        state.openPermanent(terminalTarget("t1"))
        let twoTabs = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            hasAttachedSheet: false,
            state: state,
            activeTabHasUnsavedNote: false
        )
        XCTAssertTrue(twoTabs.canCloseTab)
        XCTAssertTrue(twoTabs.canCycleTabs)
        XCTAssertTrue(twoTabs.canCloseOtherTabs)

        let sheetOpen = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            hasAttachedSheet: true,
            state: state,
            activeTabHasUnsavedNote: false
        )
        XCTAssertEqual(sheetOpen, .empty)
    }

    func testMenuCapabilitiesDisabledWhileShowingMissionControl() {
        var state = MacSessionTabState()
        state.openPermanent(codingTarget("s1"))
        state.openPreview(terminalTarget("t1"))

        // While Activity (Mission Control) covers the tabs, every tab action is disabled
        // so Cmd+W, Close Other Tabs, Keep Tab Open, Move Tab to New Window, and tab
        // cycling never operate on invisible background tabs.
        let hiddenWhileActivity = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            isShowingMissionControl: true,
            hasAttachedSheet: false,
            state: state,
            activeTabHasUnsavedNote: false
        )
        XCTAssertEqual(hiddenWhileActivity, .empty)
        XCTAssertFalse(hiddenWhileActivity.canCloseTab)
        XCTAssertFalse(hiddenWhileActivity.canCycleTabs)
        XCTAssertFalse(hiddenWhileActivity.canCloseOtherTabs)
        XCTAssertFalse(hiddenWhileActivity.canMoveTabToNewWindow)
        XCTAssertFalse(hiddenWhileActivity.canPinActivePreviewTab)
        XCTAssertEqual(hiddenWhileActivity.tabCount, 0)
        XCTAssertNil(
            MacSessionTabShortcutMatcher.matchControlTabEvent(
                keyCode: MacSessionTabShortcutMatcher.keyCodeTab,
                modifiers: [.control],
                isLocked: false,
                tabCount: hiddenWhileActivity.tabCount
            )
        )

        // Even a single dirty note tab stays protected from Cmd+W while Activity is covering it.
        var singleDirtyState = MacSessionTabState()
        singleDirtyState.openPermanent(notesTarget("v1", notePath: "Draft.md"))
        let dirtyHiddenWhileActivity = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            isShowingMissionControl: true,
            hasAttachedSheet: false,
            state: singleDirtyState,
            activeTabHasUnsavedNote: true
        )
        XCTAssertEqual(dirtyHiddenWhileActivity, .empty)

        // Leaving Activity immediately restores all applicable tab menu capabilities.
        let restored = MacWindowTabMenuCapabilities.build(
            isLocked: false,
            isNativeFastPathActive: true,
            isShowingMissionControl: false,
            hasAttachedSheet: false,
            state: state,
            activeTabHasUnsavedNote: false
        )
        XCTAssertTrue(restored.canCloseTab)
        XCTAssertTrue(restored.canCycleTabs)
        XCTAssertTrue(restored.canCloseOtherTabs)
        XCTAssertTrue(restored.canMoveTabToNewWindow)
        XCTAssertTrue(restored.canPinActivePreviewTab)
        XCTAssertEqual(restored.tabCount, 2)
    }

    @MainActor
    func testStagedAttachmentsSurviveLRUEvictionAndMoveAndWipeOnSecurityBoundaries() async throws {
        let profile = try ServerProfile(
            name: "QA",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = MockTabChatService()
        let promptQueueStore = NativePromptQueueStore()
        var tabState = MacSessionTabState(maxConnectedTabs: 2)

        let t1 = codingTarget("s1")
        let t2 = codingTarget("s2")
        let t3 = codingTarget("s3")
        let key1 = NativePromptSessionKey(profileID: profile.id, targetID: t1.id)
        let key2 = NativePromptSessionKey(profileID: profile.id, targetID: t2.id)

        let shot = NativeChatComposerAttachment(
            fileName: "screenshot.png",
            mimeType: "image/png",
            data: Data([0x89, 0x50, 0x4E, 0x47]),
            systemImage: "photo"
        )
        let spec = NativeChatComposerAttachment(
            fileName: "spec.pdf",
            mimeType: "application/pdf",
            data: Data("pdf-bytes".utf8),
            systemImage: "doc.fill"
        )

        // Open t1 (draft + attachment) and t2 (attachment-only, empty draft).
        tabState.openPermanent(t1)
        let store1 = NativeChatStore(service: service, promptQueueStore: promptQueueStore)
        store1.preservesStagedAttachmentsInMemory = true
        await store1.open(target: t1, profile: profile)
        store1.draftText = "Check this screenshot"
        store1.addAttachment(shot)
        store1.addAttachment(spec)
        store1.removeAttachment(id: spec.id)
        XCTAssertEqual(store1.stagedAttachments, [shot])
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key1), [shot])

        tabState.openPermanent(t2)
        let store2 = NativeChatStore(service: service, promptQueueStore: promptQueueStore)
        store2.preservesStagedAttachmentsInMemory = true
        await store2.open(target: t2, profile: profile)
        store2.addAttachment(spec)
        XCTAssertEqual(store2.draftText, "")
        XCTAssertEqual(store2.stagedAttachments, [spec])
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key2), [spec])

        // Opening t3 exceeds maxConnectedTabs (2) and LRU-evicts t1.
        let evict1 = tabState.openPermanent(t3)
        XCTAssertEqual(evict1.evictedTabIDs, [t1.id])
        store1.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)
        XCTAssertTrue(store1.stagedAttachments.isEmpty)
        XCTAssertEqual(promptQueueStore.draft(for: key1), "Check this screenshot")
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key1), [shot])

        // Re-selecting t1 evicts t2 (attachment-only) and reconnects t1 in a fresh store.
        let evict2 = tabState.selectTab(id: t1.id)
        XCTAssertEqual(evict2.evictedTabIDs, [t2.id])
        store2.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)
        XCTAssertTrue(store2.stagedAttachments.isEmpty)
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key2), [spec])

        let reconnected1 = NativeChatStore(service: service, promptQueueStore: promptQueueStore)
        reconnected1.preservesStagedAttachmentsInMemory = true
        await reconnected1.open(target: t1, profile: profile)
        XCTAssertEqual(reconnected1.draftText, "Check this screenshot")
        XCTAssertEqual(reconnected1.stagedAttachments, [shot])

        // Reconnecting attachment-only t2 restores its staged attachment without draft text.
        _ = tabState.selectTab(id: t2.id)
        let reconnected2 = NativeChatStore(service: service, promptQueueStore: promptQueueStore)
        reconnected2.preservesStagedAttachmentsInMemory = true
        await reconnected2.open(target: t2, profile: profile)
        XCTAssertEqual(reconnected2.draftText, "")
        XCTAssertEqual(reconnected2.stagedAttachments, [spec])

        // Move to New Window handoff: prefill into a brand-new window's queue store and
        // clear the source window's entry without touching sibling tab t2.
        let destinationQueueStore = NativePromptQueueStore()
        let destinationStore = NativeChatStore(service: service, promptQueueStore: destinationQueueStore)
        destinationStore.preservesStagedAttachmentsInMemory = true
        destinationStore.prefillDraftInMemory("Check this screenshot", profileID: profile.id, targetID: t1.id)
        destinationStore.prefillStagedAttachmentsInMemory([shot], profileID: profile.id, targetID: t1.id)
        await destinationStore.open(target: t1, profile: profile)
        XCTAssertEqual(destinationStore.draftText, "Check this screenshot")
        XCTAssertEqual(destinationStore.stagedAttachments, [shot])

        promptQueueStore.clearDraft(for: key1)
        promptQueueStore.clearStagedAttachments(for: key1)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key1).isEmpty)
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key2), [spec])

        // Security wipes: App Lock immediately wipes and refuses writes while locked.
        promptQueueStore.setLocked(true)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key2).isEmpty)
        XCTAssertEqual(promptQueueStore.stagedAttachmentSessionCount, 0)
        promptQueueStore.saveStagedAttachments([spec], for: key2)
        XCTAssertEqual(promptQueueStore.stagedAttachmentSessionCount, 0)
        promptQueueStore.setLocked(false)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key2).isEmpty)

        // Logout, server switch, and server delete each wipe all staged attachments immediately.
        promptQueueStore.saveStagedAttachments([shot], for: key1)
        XCTAssertEqual(promptQueueStore.stagedAttachments(for: key1), [shot])
        promptQueueStore.setAuthenticated(false)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key1).isEmpty)

        promptQueueStore.saveStagedAttachments([shot], for: key1)
        promptQueueStore.handleServerSwitched()
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key1).isEmpty)

        promptQueueStore.saveStagedAttachments([shot], for: key1)
        promptQueueStore.handleServerDeleted()
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key1).isEmpty)
    }

    @MainActor
    func testDefaultNativeChatStoreClearsStagedAttachmentsWhenSwitchingChats() async throws {
        let profile = try ServerProfile(
            name: "QA",
            urlString: "https://server.example.com",
            kind: .standalone
        )
        let service = MockTabChatService()
        let promptQueueStore = NativePromptQueueStore()
        let store = NativeChatStore(service: service, promptQueueStore: promptQueueStore)

        // Default (`preservesStagedAttachmentsInMemory == false`) keeps iPhone/iPad
        // single-store behavior unchanged: switching chats clears staged attachments
        // and never retains attachment bytes in `promptQueueStore`.
        XCTAssertFalse(store.preservesStagedAttachmentsInMemory)

        let t1 = codingTarget("ios-s1")
        let t2 = codingTarget("ios-s2")
        let key1 = NativePromptSessionKey(profileID: profile.id, targetID: t1.id)
        let key2 = NativePromptSessionKey(profileID: profile.id, targetID: t2.id)
        let shot = NativeChatComposerAttachment(
            fileName: "photo.png",
            mimeType: "image/png",
            data: Data([0x89, 0x50, 0x4E, 0x47]),
            systemImage: "photo"
        )

        await store.open(target: t1, profile: profile)
        store.draftText = "Keep draft only"
        store.addAttachment(shot)
        XCTAssertEqual(store.stagedAttachments, [shot])
        XCTAssertEqual(promptQueueStore.stagedAttachmentSessionCount, 0)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key1).isEmpty)

        // Switching to t2 clears staged attachments without persisting them in RAM.
        await store.open(target: t2, profile: profile)
        XCTAssertTrue(store.stagedAttachments.isEmpty)
        XCTAssertEqual(promptQueueStore.stagedAttachmentSessionCount, 0)

        // Returning to t1 recovers the draft text as before, while staged attachments stay empty.
        await store.open(target: t1, profile: profile)
        XCTAssertEqual(store.draftText, "Keep draft only")
        XCTAssertTrue(store.stagedAttachments.isEmpty)
        XCTAssertEqual(promptQueueStore.stagedAttachmentSessionCount, 0)

        // Prefill is a no-op and pre-existing queue entries are not restored when flag is false.
        store.prefillStagedAttachmentsInMemory([shot], profileID: profile.id, targetID: t2.id)
        XCTAssertTrue(promptQueueStore.stagedAttachments(for: key2).isEmpty)
        promptQueueStore.saveStagedAttachments([shot], for: key2)
        await store.open(target: t2, profile: profile)
        XCTAssertTrue(store.stagedAttachments.isEmpty)
    }

    func testDragReorderMidpointGeometryMatchesWebBehavior() {
        let frames = [
            MacTabFrameBounds(minX: 0, width: 100),   // mid = 50
            MacTabFrameBounds(minX: 104, width: 100), // mid = 154
            MacTabFrameBounds(minX: 208, width: 100), // mid = 258
        ]
        // Dragging tab 1 inside its own bounds never teleports it.
        XCTAssertEqual(MacSessionTabDragLayout.targetIndex(pointerX: 180, fromIndex: 1, tabFrames: frames), 1)
        // Crossing tab 0's midpoint moves left to index 0.
        XCTAssertEqual(MacSessionTabDragLayout.targetIndex(pointerX: 40, fromIndex: 1, tabFrames: frames), 0)
        // Crossing tab 2's midpoint moves right to index 2.
        XCTAssertEqual(MacSessionTabDragLayout.targetIndex(pointerX: 265, fromIndex: 1, tabFrames: frames), 2)
    }

    // MARK: - PA-440: In-Flight Resume / Initial Prompt Eviction Protection

    func testEvictionProtectedTabsSkipLRUExceedCapBrieflyTrimWhenReleasedAndWipeOnSecurityBoundaries() {
        var state = MacSessionTabState(maxConnectedTabs: 4)
        let t1 = codingTarget("s1")
        let t2 = codingTarget("s2")
        let t3 = codingTarget("s3")
        let t4 = codingTarget("s4")
        let t5 = codingTarget("s5")
        let t6 = codingTarget("s6")

        _ = state.openPermanent(t1)
        _ = state.openPermanent(t2)
        _ = state.openPermanent(t3)
        _ = state.openPermanent(t4)
        XCTAssertEqual(state.connectedTabIDs, [t1.id, t2.id, t3.id, t4.id])

        // 1. Single protected LRU tab (t1) is skipped; t2 is evicted instead.
        let openT5 = state.openPermanent(t5, evictionProtectedIDs: [t1.id])
        XCTAssertEqual(openT5.evictedTabIDs, [t2.id])
        XCTAssertTrue(state.isConnected(t1.id))
        XCTAssertFalse(state.isConnected(t2.id))
        XCTAssertEqual(state.connectedTabIDs, [t1.id, t3.id, t4.id, t5.id])

        // 2. When all 4 background tabs are protected, opening t6 briefly exceeds maxConnectedTabs (5 > 4).
        let allFourProtected: Set<String> = [t1.id, t3.id, t4.id, t5.id]
        let openT6 = state.openPermanent(t6, evictionProtectedIDs: allFourProtected)
        XCTAssertEqual(openT6.evictedTabIDs, [])
        XCTAssertEqual(state.connectedTabIDs.count, 5)
        XCTAssertEqual(state.connectedTabIDs, [t1.id, t3.id, t4.id, t5.id, t6.id])

        // Selecting an evicted tab (t2) while those 4 stay protected evicts the unprotected t6,
        // keeping all 4 protected tabs + active t2 connected (count stays 5).
        let reselectT2 = state.selectTab(id: t2.id, evictionProtectedIDs: allFourProtected)
        XCTAssertEqual(reselectT2.evictedTabIDs, [t6.id])
        XCTAssertEqual(state.connectedTabIDs, [t1.id, t3.id, t4.id, t5.id, t2.id])

        // 3. Once t1 finishes/fails and drops out of evictionProtectedIDs, trimming brings count back to 4.
        let trimAfterT1Done = state.evictExcessConnectedTabs(evictionProtectedIDs: [t3.id, t4.id, t5.id])
        XCTAssertEqual(trimAfterT1Done.evictedTabIDs, [t1.id])
        XCTAssertEqual(state.connectedTabIDs, [t3.id, t4.id, t5.id, t2.id])
        XCTAssertFalse(state.isConnected(t1.id))

        // 4. Background replaceTab replaces t3 in place without stealing focus from active t2,
        // keeping the replacement tab connected and protected.
        let t3Resumed = codingTarget("s3-live")
        let bgReplace = state.replaceTab(
            id: t3.id,
            with: t3Resumed,
            evictionProtectedIDs: [t4.id, t5.id, t3Resumed.id],
            preserveActiveIfInactive: true
        )
        XCTAssertEqual(bgReplace.closedTabIDs, [t3.id])
        XCTAssertEqual(state.activeTabID, t2.id, "Background resume must not steal focus from the active tab")
        XCTAssertTrue(state.isConnected(t3Resumed.id))
        XCTAssertFalse(state.isConnected(t3.id))
        XCTAssertEqual(state.index(of: t3Resumed.id), 2)

        // 5. Protected preview tab is promoted rather than overwritten by a sidebar single-click.
        var previewState = MacSessionTabState(maxConnectedTabs: 4)
        let previewResuming = codingTarget("prev-resuming")
        let nextPreview = codingTarget("next-preview")
        _ = previewState.openPreview(previewResuming)
        XCTAssertEqual(previewState.tab(id: previewResuming.id)?.isPreview, true)
        let previewRes = previewState.openPreview(nextPreview, evictionProtectedIDs: [previewResuming.id])
        XCTAssertEqual(previewRes.closedTabIDs, [])
        XCTAssertEqual(previewState.tabs.map(\.id), [previewResuming.id, nextPreview.id])
        XCTAssertEqual(previewState.tab(id: previewResuming.id)?.isPreview, false)

        // 6. App Lock and wipeAll immediately wipe everything including protected tabs.
        let lockRes = state.setLocked(true)
        XCTAssertTrue(state.tabs.isEmpty)
        XCTAssertTrue(state.connectedTabIDs.isEmpty)
        XCTAssertNil(state.activeTabID)
        XCTAssertTrue(lockRes.closedTabIDs.contains(t3Resumed.id))
        XCTAssertTrue(lockRes.closedTabIDs.contains(t4.id))

        let wipeRes = previewState.wipeAll()
        XCTAssertTrue(previewState.tabs.isEmpty)
        XCTAssertTrue(previewState.connectedTabIDs.isEmpty)
        XCTAssertEqual(wipeRes.closedTabIDs, [previewResuming.id, nextPreview.id])
    }
}

private final class MockTabStructuredSocket: NativeStructuredSessionSocket {
    func sendPrompt(text: String, attachmentIDs: [String]) async throws {}
    func sendInterrupt() async throws {}
    func close() {}
}

private struct MockTabChatService: NativeChatService {
    func fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async throws -> [NativeChatEvent] {
        []
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func sendPlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String],
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func queuePlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> Int {
        0
    }

    func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func interruptPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws {}

    func resolveSessionPermission(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        requestID: String,
        choice: NativeChatApprovalChoice
    ) async throws {}

    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        MockTabStructuredSocket()
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        "att-mock"
    }

    func markRead(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async {}
}
