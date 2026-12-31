import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
@testable import PocketAgentUI
import CoreGraphics
#endif

@MainActor
final class IPadTabsAndInspectorTests: XCTestCase {

    private struct StubCookieProvider: SessionCookieProvider {
        func cookieHeader(for url: URL) async -> String? { nil }
    }

    private func makeOfflineCache() -> OfflineNotesCache {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("ipad-tabs-tests-\(UUID().uuidString)", isDirectory: true)
        return OfflineNotesCache(rootDirectoryURL: dir)
    }

    private func makeTabStore(
        isLocked: Bool = false,
        maxConnectedTabs: Int = MacSessionTabLimits.defaultMaxConnectedTabs,
        protectsActiveTurnDraftAndQueueFromEviction: Bool = true
    ) -> MacSessionTabStore {
        MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeOfflineCache(),
            isLocked: isLocked,
            maxConnectedTabs: maxConnectedTabs,
            protectsActiveTurnDraftAndQueueFromEviction: protectsActiveTurnDraftAndQueueFromEviction,
            networkOnlineProvider: { true }
        )
    }

    private func terminalTarget(_ id: String, title: String? = nil, hostID: String? = nil) -> FastPathTargetSelection {
        .terminalSession(
            sessionID: id,
            hostID: hostID,
            title: title ?? "Shell \(id)",
            agentDisplayName: "Shell",
            cwd: "/workspace/pocketagent",
            isLive: true,
            adopted: false,
            skipPermissionsEnabled: false
        )
    }

    private func codingTarget(_ id: String, title: String? = nil, hostID: String? = nil) -> FastPathTargetSelection {
        .codingSession(
            sessionID: id,
            hostID: hostID,
            title: title ?? "Session \(id)",
            agentDisplayName: "Claude Code",
            cwd: "/workspace/pocketagent",
            isLive: true,
            skipPermissionsEnabled: false
        )
    }

    private func plannerTarget(_ id: String, title: String? = nil) -> FastPathTargetSelection {
        .plannerChat(
            chatID: id,
            hostID: nil,
            title: title ?? "Chat \(id)",
            workspaceName: "Pocket Agent",
            skipToolApprovalsEnabled: false
        )
    }

    // MARK: - Shared MacSessionTabStore: Eviction Protection (Running, Draft, Queue)

    func testTabWithDraftIsNotSilentlyEvictedOrOverwritten() {
        let store = makeTabStore(maxConnectedTabs: 2)
        let profileID = UUID()

        let t1 = codingTarget("s1")
        let t2 = codingTarget("s2")
        let t3 = codingTarget("s3")
        let t4 = codingTarget("s4")

        // Open t1 as preview and give it a draft -> must be protected from preview overwrite & LRU eviction.
        store.openPreview(t1)
        store.prefillDraftInMemory("Fix the sidebar layout", profileID: profileID, targetID: t1.id)
        XCTAssertTrue(store.evictionProtectedTabIDs.contains(t1.id))

        // Opening t2 as preview promotes t1 instead of silently replacing it.
        let r2 = store.openPreview(t2)
        XCTAssertTrue(r2.closedTabIDs.isEmpty)
        XCTAssertEqual(store.state.tabs.map(\.id), [t1.id, t2.id])
        XCTAssertFalse(store.state.tabs[0].isPreview)

        // Open t3 & t4 permanently, giving t3 a draft too so connectedTabIDs exceeds
        // maxConnectedTabs (t1 + t3 protected, t4 active -> 3 connected > 2).
        // Idle t2 gets evicted, while t1 & t3 (both have drafts) MUST remain connected!
        let r3 = store.openPermanent(t3)
        XCTAssertTrue(r3.evictedTabIDs.contains(t2.id))
        XCTAssertFalse(r3.evictedTabIDs.contains(t1.id))
        XCTAssertTrue(store.state.isConnected(t1.id))
        store.prefillDraftInMemory("Second draft", profileID: profileID, targetID: t3.id)

        let r4 = store.openPermanent(t4)
        XCTAssertFalse(r4.evictedTabIDs.contains(t1.id))
        XCTAssertFalse(r4.evictedTabIDs.contains(t3.id))
        XCTAssertTrue(store.state.isConnected(t1.id))
        XCTAssertTrue(store.state.isConnected(t3.id))
        XCTAssertEqual(store.state.connectedTabIDs.count, 3)
        XCTAssertEqual(store.draftText(forProfileID: profileID, targetID: t1.id), "Fix the sidebar layout")

        // Once t1's draft is cleared, excess connected tabs trim cleanly back to maxConnectedTabs.
        let key = NativePromptSessionKey(profileID: profileID, targetID: t1.id)
        store.promptQueueStore.clearDraft(for: key)
        store.chatStore(for: t1.id).draftText = ""
        XCTAssertFalse(store.evictionProtectedTabIDs.contains(t1.id))

        let trimmed = store.evictExcessConnectedTabsIfNeeded()
        XCTAssertTrue(trimmed.evictedTabIDs.contains(t1.id))
        XCTAssertEqual(store.state.connectedTabIDs.count, 2)
    }

    func testTabWithQueuedPromptIsNotSilentlyEvicted() throws {
        let store = makeTabStore(maxConnectedTabs: 2)
        let profileID = UUID()

        let t1 = codingTarget("s1")
        let t2 = codingTarget("s2")
        let t3 = codingTarget("s3")

        store.openPermanent(t1)
        let key = NativePromptSessionKey(profileID: profileID, targetID: t1.id)
        _ = try store.promptQueueStore.enqueueSessionLocalFollowUp("Run tests next", for: key)
        XCTAssertTrue(store.evictionProtectedTabIDs.contains(t1.id))

        store.openPermanent(t2)
        let r3 = store.openPermanent(t3)
        XCTAssertFalse(r3.evictedTabIDs.contains(t1.id))
        XCTAssertTrue(store.state.isConnected(t1.id))
        XCTAssertTrue(r3.evictedTabIDs.contains(t2.id))
    }

    func testPerWindowTabStoresAreCompletelyIndependentAndPreserveDraftAndScroll() {
        let windowA = makeTabStore()
        let windowB = makeTabStore()
        let profileID = UUID()

        let t1 = codingTarget("s1")
        let t2 = plannerTarget("p1")
        let t3 = codingTarget("s3")

        windowA.openPermanent(t1)
        windowA.openPermanent(t2)
        windowB.openPermanent(t3)

        XCTAssertEqual(windowA.state.tabs.map(\.id), [t1.id, t2.id])
        XCTAssertTrue(windowA.state.shouldShowTabBar)
        XCTAssertEqual(windowB.state.tabs.map(\.id), [t3.id])
        XCTAssertFalse(windowB.state.shouldShowTabBar)

        // Switching tabs in windowA preserves each chat's draft and scroll position.
        windowA.prefillDraftInMemory("Draft for s1", profileID: profileID, targetID: t1.id)
        windowA.updateScrollState(MacTabScrollState(scrollOffsetY: 412, isPinnedToBottom: false), for: t1.id)
        windowA.prefillDraftInMemory("Draft for p1", profileID: profileID, targetID: t2.id)
        windowA.updateScrollState(MacTabScrollState(scrollOffsetY: 88, isPinnedToBottom: false), for: t2.id)

        windowA.selectTab(id: t1.id)
        XCTAssertEqual(windowA.draftText(forProfileID: profileID, targetID: t1.id), "Draft for s1")
        XCTAssertEqual(windowA.scrollState(for: t1.id).scrollOffsetY, 412)
        XCTAssertEqual(windowA.scrollState(for: t1.id).isPinnedToBottom, false)

        windowA.selectTab(id: t2.id)
        XCTAssertEqual(windowA.draftText(forProfileID: profileID, targetID: t2.id), "Draft for p1")
        XCTAssertEqual(windowA.scrollState(for: t2.id).scrollOffsetY, 88)

        // Window B remains completely unaffected.
        XCTAssertNil(windowB.draftText(forProfileID: profileID, targetID: t1.id))
    }

    func testTabStoreHidesAndWipesOnAppLockLogoutAndServerSwitch() {
        let store = makeTabStore()
        let profileID = UUID()
        let t1 = codingTarget("s1")
        let t2 = codingTarget("s2")

        store.openPermanent(t1)
        store.openPermanent(t2)
        store.prefillDraftInMemory("Secret draft", profileID: profileID, targetID: t1.id)
        store.updateScrollState(MacTabScrollState(scrollOffsetY: 320, isPinnedToBottom: false), for: t1.id)
        XCTAssertTrue(store.state.shouldShowTabBar)

        // App Lock wipes tabs, scroll states, and drafts immediately.
        store.setLocked(true)
        XCTAssertTrue(store.state.tabs.isEmpty)
        XCTAssertFalse(store.state.shouldShowTabBar)
        XCTAssertNil(store.activeTab)
        XCTAssertNil(store.draftText(forProfileID: profileID, targetID: t1.id))
        XCTAssertEqual(store.scrollState(for: t1.id), .default)

        // Unlock, reopen, then test logout wipe.
        store.setLocked(false)
        store.openPermanent(t1)
        store.openPermanent(t2)
        store.setAuthenticated(false)
        XCTAssertTrue(store.state.tabs.isEmpty)
        XCTAssertFalse(store.state.shouldShowTabBar)

        // Re-authenticate, reopen, then test server switch wipe.
        store.setAuthenticated(true)
        store.openPermanent(t1)
        store.openPermanent(t2)
        store.handleServerSwitched()
        XCTAssertTrue(store.state.tabs.isEmpty)
        XCTAssertNil(store.activeTab)
    }

    // MARK: - Inspector Rotation, Scroll Memory, Width Preference & Wipes

    func testRotatingWithInspectorOpenPreservesTabAndScrollPositionAndRemembersWidth() {
        let suiteName = "com.shifamily.pocketagent.tests.pa445.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = WorkspaceSplitPreferencesStore(defaults: defaults)
        let inspector = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .ipadLandscape)

        // Default wide iPad landscape tab is .info, default ratio is 0.62 (matching 11" mock).
        XCTAssertEqual(inspector.selectedTab, .info)
        XCTAssertEqual(
            inspector.primaryRatio,
            WorkspaceSplitLayoutCalculator.ipadLandscapeDefaultPrimaryRatio,
            accuracy: 0.0001
        )

        // Open inspector on Files tab, scroll down, and resize width.
        inspector.openInspector(tab: .code, isLocked: false)
        inspector.saveScrollOffset(240, for: .code, scopeID: "chat:local:s1")
        inspector.setPrimaryRatio(0.56, persist: true)
        XCTAssertEqual(inspector.selectedTab, .code)
        XCTAssertEqual(inspector.scrollOffset(for: .code, scopeID: "chat:local:s1"), 240)

        // Rotate landscape -> portrait (sheet) while open: MUST preserve .code tab AND scroll offset!
        inspector.updateDeviceClass(.ipadPortrait)
        XCTAssertTrue(inspector.isInspectorOpen)
        XCTAssertEqual(inspector.selectedTab, .code)
        XCTAssertEqual(inspector.scrollOffset(for: .code, scopeID: "chat:local:s1"), 240)

        // Rotate portrait -> landscape (docked) while open: tab, scroll offset, and remembered width all intact!
        inspector.updateDeviceClass(.ipadLandscape)
        XCTAssertTrue(inspector.isInspectorOpen)
        XCTAssertEqual(inspector.selectedTab, .code)
        XCTAssertEqual(inspector.scrollOffset(for: .code, scopeID: "chat:local:s1"), 240)
        XCTAssertEqual(inspector.primaryRatio, 0.56, accuracy: 0.0001)

        // Double-tap reset restores default landscape width and remembers it across restart.
        inspector.resetPrimaryRatio(persist: true)
        XCTAssertEqual(
            inspector.primaryRatio,
            WorkspaceSplitLayoutCalculator.ipadLandscapeDefaultPrimaryRatio,
            accuracy: 0.0001
        )
        let restarted = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .ipadLandscape)
        XCTAssertEqual(
            restarted.primaryRatio,
            WorkspaceSplitLayoutCalculator.ipadLandscapeDefaultPrimaryRatio,
            accuracy: 0.0001
        )

        // Verify zero session/content keys were written to UserDefaults (UI prefs only).
        let persistedKeys = defaults.dictionaryRepresentation().keys.filter {
            $0.hasPrefix(WorkspaceSplitPreferencesStore.keyPrefix)
        }
        XCTAssertFalse(persistedKeys.isEmpty)
        for key in persistedKeys {
            XCTAssertFalse(key.contains("s1"))
            XCTAssertFalse(key.contains("chat"))
        }

        // App Lock hides and wipes scroll offsets, pending files, and open state immediately.
        inspector.openDiffFile("Sources/Foo.swift", isLocked: false)
        inspector.openCodeFile("Sources/Bar.swift", isLocked: false)
        inspector.setLocked(true)
        XCTAssertFalse(inspector.isInspectorOpen)
        XCTAssertNil(inspector.pendingDiffFilePath)
        XCTAssertNil(inspector.pendingCodeFilePath)
        XCTAssertNil(inspector.scrollOffset(for: .code, scopeID: "chat:local:s1"))
    }

    #if canImport(UIKit)
    // MARK: - 11-inch iPad Landscape Default Fit & Responsive Degradation Priority

    func testElevenInchLandscapeFitsSidebarChatAndInspectorAndYieldsInspectorBeforeSidebar() {
        // 1. 11-inch iPad landscape (1180 x 820): sidebar + chat + inspector ALL fit together.
        let ipad11Landscape = CGSize(width: 1180, height: 820)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: ipad11Landscape))
        let sidebarInset = IPadWideLayoutPolicy.dockedLeadingInset(
            containerSize: ipad11Landscape,
            isSidebarOpen: true
        )
        let detailWidth = Double(ipad11Landscape.width - sidebarInset)
        XCTAssertGreaterThanOrEqual(detailWidth, WorkspaceSplitLayoutCalculator.wideIPadMinDockedDetailWidth)
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(
                containerSize: ipad11Landscape,
                isSidebarOpen: true
            ),
            .dockedSideBySide
        )
        let panes = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: detailWidth,
            primaryRatio: WorkspaceSplitLayoutCalculator.ipadLandscapeDefaultPrimaryRatio,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertGreaterThanOrEqual(panes.primaryWidth, 450, "Chat stays comfortably wide")
        XCTAssertGreaterThanOrEqual(panes.inspectorWidth, 300, "Inspector stays comfortably wide")

        // 2. Smaller landscape window (900 x 700): INSPECTOR gives way FIRST (sheet),
        //    while SIDEBAR stays docked!
        let mediumLandscape = CGSize(width: 900, height: 700)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: mediumLandscape))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(
                containerSize: mediumLandscape,
                isSidebarOpen: true
            ),
            .sheet
        )

        // 3. Even smaller landscape window (720 x 640): SIDEBAR gives way SECOND (overlay).
        let narrowLandscape = CGSize(width: 720, height: 640)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: narrowLandscape))
        XCTAssertEqual(
            IPadWideLayoutPolicy.dockedLeadingInset(containerSize: narrowLandscape, isSidebarOpen: true),
            0
        )

        // 4. Portrait (820 x 1180): sidebar is overlay and inspector is ALWAYS sheet.
        let ipad11Portrait = CGSize(width: 820, height: 1180)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: ipad11Portrait))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(
                containerSize: ipad11Portrait,
                isSidebarOpen: false
            ),
            .sheet
        )

        // 5. Divider hit target >= 44 pt and inspector supported over chat, terminal, AND web.
        XCTAssertGreaterThanOrEqual(IPadWideLayoutPolicy.inspectorDividerHitWidth, 44)
        XCTAssertGreaterThanOrEqual(IPadWideLayoutPolicy.minTapTargetSize, 44)
        XCTAssertGreaterThanOrEqual(IPadWideLayoutPolicy.tabBarHeight, IPadWideLayoutPolicy.minTapTargetSize)
        XCTAssertTrue(IPadWideLayoutPolicy.supportsInspector(for: .codingSession))
        XCTAssertTrue(IPadWideLayoutPolicy.supportsInspector(for: .plannerChat))
        XCTAssertTrue(IPadWideLayoutPolicy.supportsInspector(for: .terminal))
        XCTAssertTrue(IPadWideLayoutPolicy.supportsInspector(for: .fullWeb))
    }

    func testTabBarScrollCompensationFiresOnlyOnTabBarToggleNotComposerGrowth() {
        var state = ChatTabBarScrollCompensationState(initialTabBarVisible: false)
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        // Composer grows by 1 or 2 lines (-22 pt / -44 pt) without a tab-bar toggle: MUST NOT fire.
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -22, now: t0))
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -44, now: t0))

        // Tab bar appears (false -> true): height shrinks by 52 pt -> fires ONCE.
        state.recordTabBarVisibility(true, now: t0)
        XCTAssertFalse(state.shouldCompensate(deltaHeight: 52, now: t0.addingTimeInterval(0.05)), "Wrong sign must not fire")
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -20, now: t0.addingTimeInterval(0.05)), "Too small for tab bar")
        XCTAssertTrue(state.shouldCompensate(deltaHeight: -52, now: t0.addingTimeInterval(0.05)))
        // Subsequent composer line growth right after must NOT fire.
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -44, now: t0.addingTimeInterval(0.10)))

        // Tab bar disappears (true -> false): height grows by 52 pt -> fires ONCE.
        let t1 = t0.addingTimeInterval(2.0)
        state.recordTabBarVisibility(false, now: t1)
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -52, now: t1.addingTimeInterval(0.05)))
        XCTAssertTrue(state.shouldCompensate(deltaHeight: 52, now: t1.addingTimeInterval(0.05)))

        // Expired toggle window (> 0.35 s) must NOT fire later when composer resizes.
        let t2 = t0.addingTimeInterval(5.0)
        state.recordTabBarVisibility(true, now: t2)
        XCTAssertFalse(state.shouldCompensate(deltaHeight: -52, now: t2.addingTimeInterval(0.50)))
    }
    #endif

    // MARK: - Round 1 Rework: Deferred Sheet Actions, Terminal Scrollback Survival & Mac Eviction Isolation

    func testInspectorSheetDefersWorktreeBrowserVoiceParentAndSubagentActionsAndWipesOnLockSwitch() {
        let suiteName = "com.shifamily.pocketagent.tests.pa445.defer.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = WorkspaceInspectorStore(
            preferences: WorkspaceSplitPreferencesStore(defaults: defaults),
            initialDeviceClass: .ipadPortrait
        )
        let profileA = UUID()
        let profileB = UUID()

        let actions: [WorkspaceInspectorDeferredAction] = [
            .openWorktreeManager(hostID: "homesrv", cwd: "/workspace/pocketagent"),
            .selectTarget(plannerTarget("parent-1", title: "Parent Chat")),
            .selectTarget(codingTarget("subagent-1", title: "Subagent")),
            .openDocWorkspace(workspaceID: "ws-1", workspaceName: "Docs", hostID: "homesrv"),
            .openBrowser(NativeBrowserOpenRequest(
                browserID: "b-1",
                hostID: "homesrv",
                hostLabel: "homesrv",
                label: "Shared Browser"
            )),
            .openVoiceMode,
            .openMacroEditor,
        ]

        for action in actions {
            store.openInspector(tab: .info, isLocked: false)
            XCTAssertTrue(store.isInspectorOpen)

            let queued = store.requestDeferredActionFromSheet(
                action,
                profileID: profileA,
                isLocked: false,
                isAuthenticated: true
            )
            XCTAssertTrue(queued)
            XCTAssertFalse(store.isInspectorOpen, "Sheet must dismiss before executing \(action)")
            XCTAssertTrue(store.hasPendingSheetAction)

            let ticket = store.takePendingActionOnSheetDismiss(
                isLocked: false,
                isAuthenticated: true,
                activeProfileID: profileA
            )
            XCTAssertEqual(ticket?.action, action)
            XCTAssertFalse(store.hasPendingSheetAction)
            XCTAssertTrue(
                ticket.map {
                    store.shouldExecuteDeferredAction(
                        $0,
                        isLocked: false,
                        isAuthenticated: true,
                        activeProfileID: profileA
                    )
                } == true
            )
        }

        // App Lock and server switch invalidate any queued or taken ticket immediately.
        store.openInspector(tab: .info, isLocked: false)
        XCTAssertTrue(store.requestDeferredActionFromSheet(
            .openVoiceMode,
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        store.setLocked(true)
        XCTAssertFalse(store.hasPendingSheetAction)
        XCTAssertNil(store.takePendingActionOnSheetDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileA
        ))

        store.setLocked(false)
        store.openInspector(tab: .info, isLocked: false)
        XCTAssertTrue(store.requestDeferredActionFromSheet(
            .openWorktreeManager(hostID: nil, cwd: "/workspace/pocketagent"),
            profileID: profileA,
            isLocked: false,
            isAuthenticated: true
        ))
        XCTAssertNil(store.takePendingActionOnSheetDismiss(
            isLocked: false,
            isAuthenticated: true,
            activeProfileID: profileB
        ))
    }

    func testPooledTerminalRetainsScrollbackAcrossTabSwitchesAndLayoutSwapsAndWipesOnCloseLockLogoutSwitch() {
        let store = makeTabStore(maxConnectedTabs: 4)
        let termTarget = terminalTarget("shell-1", title: "homesrv")
        let chatTarget = codingTarget("chat-1", title: "Fix sidebar")

        // Open terminal tab and populate scrollback buffer
        store.openPermanent(termTarget)
        let termStore = store.terminalStore(for: termTarget.id)
        for line in 1...40 {
            termStore.engine.feed("scrollback-line-\(line)\r\n")
        }
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 100, maxChars: 16_384).contains("scrollback-line-1"))
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 100, maxChars: 16_384).contains("scrollback-line-40"))

        // Switch to chat tab and back: terminal stays connected in pool and scrollback survives.
        store.openPermanent(chatTarget)
        XCTAssertTrue(store.state.isConnected(termTarget.id))
        XCTAssertTrue(store.terminalStore(for: termTarget.id) === termStore)
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 100, maxChars: 16_384).contains("scrollback-line-40"))

        store.selectTab(id: termTarget.id)
        XCTAssertTrue(store.activeTerminalStore === termStore)
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 100, maxChars: 16_384).contains("scrollback-line-1"))

        // Real close wipes the pooled terminal store's scrollback immediately.
        store.closeTab(id: termTarget.id)
        XCTAssertFalse(store.state.isConnected(termTarget.id))
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 100, maxChars: 16_384).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        // Reopen and verify App Lock, logout, and server switch all wipe terminal scrollback.
        for wipeAction in [
            { store.setLocked(true); store.setLocked(false) },
            { store.setAuthenticated(false); store.setAuthenticated(true) },
            { store.handleServerSwitched() },
        ] {
            store.openPermanent(termTarget)
            let s = store.terminalStore(for: termTarget.id)
            s.engine.feed("sensitive-pty-output\r\n")
            XCTAssertTrue(s.engine.exportRecentPlainText(maxLines: 50, maxChars: 4_096).contains("sensitive-pty-output"))
            wipeAction()
            XCTAssertFalse(store.state.isConnected(termTarget.id))
            XCTAssertTrue(s.engine.exportRecentPlainText(maxLines: 50, maxChars: 4_096).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    func testMacModeTabStorePreservesStrictFourTabLRUEvictionForDraftAndQueuedTabs() throws {
        let store = makeTabStore(
            maxConnectedTabs: 4,
            protectsActiveTurnDraftAndQueueFromEviction: false
        )
        let profileID = UUID()

        let targets = (1...5).map { codingTarget("mac-\($0)") }
        store.openPermanent(targets[0])
        let key0 = NativePromptSessionKey(profileID: profileID, targetID: targets[0].id)
        store.prefillDraftInMemory("Mac draft on tab 1", profileID: profileID, targetID: targets[0].id)
        _ = try store.promptQueueStore.enqueueSessionLocalFollowUp("Mac queued prompt", for: key0)

        // On macOS, drafts and queued prompts do NOT prevent LRU eviction past 4 connected tabs.
        XCTAssertFalse(store.evictionProtectedTabIDs.contains(targets[0].id))

        for idx in 1...4 {
            _ = store.openPermanent(targets[idx])
        }
        XCTAssertEqual(store.state.connectedTabIDs.count, 4, "Mac keeps strict <= 4 connected tabs")
        XCTAssertFalse(store.state.isConnected(targets[0].id), "Oldest tab evicts on Mac")
        // Draft remains safely preserved in shared promptQueueStore even after eviction.
        XCTAssertEqual(store.draftText(forProfileID: profileID, targetID: targets[0].id), "Mac draft on tab 1")
    }
}
