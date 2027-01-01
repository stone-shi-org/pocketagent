import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
@testable import PocketAgentUI
import CoreGraphics
import UniformTypeIdentifiers
#endif

private final class AtomicDeinitFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false

    func mark() {
        lock.lock()
        flag = true
        lock.unlock()
    }

    var value: Bool {
        lock.lock()
        defer { lock.unlock() }
        return flag
    }
}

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
        protectsActiveTurnDraftAndQueueFromEviction: Bool = true,
        enablesMacNativeChatOptIns: Bool = true,
        chatServiceFactory: (@MainActor () -> NativeChatService)? = nil
    ) -> MacSessionTabStore {
        MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeOfflineCache(),
            isLocked: isLocked,
            maxConnectedTabs: maxConnectedTabs,
            protectsActiveTurnDraftAndQueueFromEviction: protectsActiveTurnDraftAndQueueFromEviction,
            enablesMacNativeChatOptIns: enablesMacNativeChatOptIns,
            chatServiceFactory: chatServiceFactory,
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

    // MARK: - Round 2 Rework Tests (PA-445)

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<50 {
            if condition() { return }
            await Task.yield()
        }
        for _ in 0..<50 {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
    }

    func testEndedSessionSendDisabledOnIPhoneFallbackAndCompactIPadPooledIncludingWideToCompactAndEnabledOnMacWide() async throws {
        let profile = try ServerProfile(
            id: UUID(),
            name: "Server A",
            urlString: "https://server-a.example.com",
            kind: .standalone
        )
        let endedTarget = FastPathTargetSelection.codingSession(
            sessionID: "s-ended-r2",
            hostID: nil,
            title: "Ended Session",
            agentDisplayName: "Claude Code",
            cwd: "/workspace/pocketagent",
            isLive: false,
            skipPermissionsEnabled: true
        )
        let endedDetail = NativeChatSessionMetadata(
            id: "s-ended-r2",
            title: "Ended Session",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/workspace/pocketagent",
            status: "exited",
            transport: "structured",
            agentSessionId: "ag-resume-r2",
            skipPermissionsEnabled: true
        )

        // 1. iPhone / fallback path (`enablesMacNativeChatOptIns: false`, `useTabPool: false`).
        let iosService = ParityMockChatService()
        iosService.sessionDetail = endedDetail
        let iosTabStore = makeTabStore(
            protectsActiveTurnDraftAndQueueFromEviction: true,
            enablesMacNativeChatOptIns: false,
            chatServiceFactory: { iosService }
        )

        let iphoneFallbackStore = iosTabStore.resolveChatStore(for: endedTarget, useTabPool: false)
        XCTAssertTrue(iphoneFallbackStore === iosTabStore.fallbackChatStore)
        XCTAssertFalse(iphoneFallbackStore.supportsInPlaceResume)
        await iphoneFallbackStore.open(target: endedTarget, profile: profile)
        await waitUntil { iphoneFallbackStore.sessionMetadata != nil }
        iphoneFallbackStore.draftText = "Recovered draft on iPhone"
        XCTAssertFalse(iphoneFallbackStore.sessionIsLive)
        XCTAssertFalse(iphoneFallbackStore.canResumeInComposer)
        XCTAssertFalse(iphoneFallbackStore.canSendCurrentDraft, "iPhone Send must stay disabled for ended sessions")
        await iphoneFallbackStore.sendDraft(profile: profile)
        XCTAssertTrue(iosService.resumePayloads.isEmpty, "iPhone fallback store must never resume ended sessions")

        // 2. Compact iPad pooled path (`enablesMacNativeChatOptIns: false`, `useTabPool: true`).
        iosTabStore.openPermanent(endedTarget)
        let compactPooledStore = iosTabStore.resolveChatStore(for: endedTarget, useTabPool: true)
        XCTAssertFalse(compactPooledStore === iosTabStore.fallbackChatStore)
        XCTAssertFalse(compactPooledStore.supportsInPlaceResume)
        await compactPooledStore.open(target: endedTarget, profile: profile)
        await waitUntil { compactPooledStore.sessionMetadata != nil }
        compactPooledStore.draftText = "Ask Agent draft on compact iPad"
        XCTAssertFalse(compactPooledStore.canResumeInComposer)
        XCTAssertFalse(compactPooledStore.canSendCurrentDraft, "Compact iPad pooled Send must stay disabled")
        await compactPooledStore.sendDraft(profile: profile)
        XCTAssertTrue(iosService.resumePayloads.isEmpty)

        // 3. Wide iPad (`MacNativeChatView` opts in) -> enables in-place resume,
        //    then wide -> compact (`NativeChatView` opts out) -> turns resume OFF again.
        compactPooledStore.setMacNativeChatOptIns(true)
        XCTAssertTrue(compactPooledStore.supportsInPlaceResume)
        XCTAssertTrue(compactPooledStore.canResumeInComposer)
        XCTAssertTrue(compactPooledStore.canSendCurrentDraft, "Wide iPad MacNativeChatView can resume ended sessions")

        // Simulate wide -> compact layout transition mounting `NativeChatView`.
        compactPooledStore.setMacNativeChatOptIns(false)
        XCTAssertFalse(compactPooledStore.supportsInPlaceResume)
        XCTAssertFalse(compactPooledStore.canResumeInComposer)
        XCTAssertFalse(compactPooledStore.canSendCurrentDraft, "Wide -> compact transition must disable Send for ended sessions")
        await compactPooledStore.sendDraft(profile: profile)
        XCTAssertTrue(iosService.resumePayloads.isEmpty, "Compact iPad must not resume after wide -> compact")

        // 4. Mac path (default `enablesMacNativeChatOptIns: true`) keeps in-place resume enabled.
        let macService = ParityMockChatService()
        macService.sessionDetail = endedDetail
        let macTabStore = makeTabStore(
            protectsActiveTurnDraftAndQueueFromEviction: false,
            chatServiceFactory: { macService }
        )
        XCTAssertTrue(macTabStore.fallbackChatStore.supportsInPlaceResume)
        macTabStore.openPermanent(endedTarget)
        let macPooledStore = macTabStore.resolveChatStore(for: endedTarget, useTabPool: true)
        XCTAssertTrue(macPooledStore.supportsInPlaceResume)
        await macPooledStore.open(target: endedTarget, profile: profile)
        await waitUntil { macPooledStore.sessionMetadata != nil }
        macPooledStore.draftText = "Resume from Mac composer"
        XCTAssertTrue(macPooledStore.canResumeInComposer)
        XCTAssertTrue(macPooledStore.canSendCurrentDraft, "Mac path must still be able to resume ended sessions")
        await macPooledStore.sendDraft(profile: profile)
        XCTAssertEqual(macService.resumePayloads.count, 1)
    }

    func testPrivateTabReorderPayloadRejectedByChatDropPlainTextRejectedByTabDropAndCancelResetsState() async {
        // 1. Private `.ownProcess` provider carries ONLY the custom UTI, never plain text.
        let deinitFlag = AtomicDeinitFlag()
        autoreleasepool {
            let provider = IPadSessionTabDragPayload.makeOwnProcessItemProvider {
                deinitFlag.mark()
            }
            XCTAssertEqual(provider.registeredTypeIdentifiers, [IPadSessionTabDragPayload.typeIdentifier])
            XCTAssertTrue(provider.hasItemConformingToTypeIdentifier(IPadSessionTabDragPayload.typeIdentifier))
            XCTAssertFalse(provider.hasItemConformingToTypeIdentifier("public.plain-text"))
            XCTAssertFalse(provider.hasItemConformingToTypeIdentifier("public.text"))
            XCTAssertFalse(provider.hasItemConformingToTypeIdentifier("public.url"))
            XCTAssertFalse(provider.hasItemConformingToTypeIdentifier("public.image"))
            XCTAssertFalse(provider.hasItemConformingToTypeIdentifier("com.adobe.pdf"))
            XCTAssertTrue(DropPayloadValidator.isInternalTabReorderPayload(
                registeredTypeIdentifiers: provider.registeredTypeIdentifiers
            ))

            // Even if a candidate somehow slipped through, DropPayloadValidator drops it.
            let batch = DropPayloadValidator.validate(candidates: [
                RawDropCandidate(
                    kind: .text,
                    mimeType: "text/plain",
                    registeredTypeIdentifiers: [IPadSessionTabDragPayload.typeIdentifier],
                    text: "pa-tab-reorder"
                ),
            ])
            XCTAssertTrue(batch.items.isEmpty)
        }
        // Releasing the provider (as UIKit does on drag cancel) immediately invokes cleanup.
        XCTAssertTrue(deinitFlag.value, "Provider deinit must trigger cancel cleanup")

        #if canImport(UIKit)
        // Verify UTType does not conform to any chat drop type and DropTargetController rejects it.
        XCTAssertFalse(IPadSessionTabDragPayload.utType.conforms(to: .plainText))
        XCTAssertFalse(IPadSessionTabDragPayload.utType.conforms(to: .text))
        XCTAssertFalse(IPadSessionTabDragPayload.utType.conforms(to: .url))
        XCTAssertFalse(IPadSessionTabDragPayload.utType.conforms(to: .image))
        XCTAssertFalse(IPadSessionTabDragPayload.utType.conforms(to: .pdf))

        let uiProvider = IPadSessionTabDragPayload.makeOwnProcessItemProvider {}
        let extracted = await DropTargetController.extractValidatedBatch(
            from: [uiProvider],
            isAllowed: { true }
        )
        XCTAssertTrue(extracted?.items.isEmpty ?? true, "Chat/WebView drop must never accept tab reorder payload")
        #endif

        // 2. Drag state rejects plain-text drags, accepts valid tab drags, and resets on cancel.
        var dragState = IPadTabReorderDragState()
        let token1 = dragState.beginDrag(tabID: "tab-1", isLocked: false)
        XCTAssertNotNil(token1)
        XCTAssertEqual(dragState.draggingTabID, "tab-1")

        // Plain-text drag over tab bar (`hasTabReorderPayload == false`) must NOT reorder tabs.
        XCTAssertFalse(dragState.canAcceptDrop(isLocked: false, hasTabReorderPayload: false))
        XCTAssertNil(dragState.resolvedMoveSourceTabID(
            targetTabID: "tab-2",
            isLocked: false,
            hasTabReorderPayload: false
        ))

        // Valid tab-reorder payload reorders when unlocked, blocked when locked.
        XCTAssertTrue(dragState.canAcceptDrop(isLocked: false, hasTabReorderPayload: true))
        XCTAssertEqual(
            dragState.resolvedMoveSourceTabID(
                targetTabID: "tab-2",
                isLocked: false,
                hasTabReorderPayload: true
            ),
            "tab-1"
        )
        XCTAssertFalse(dragState.canAcceptDrop(isLocked: true, hasTabReorderPayload: true))
        XCTAssertNil(dragState.resolvedMoveSourceTabID(
            targetTabID: "tab-2",
            isLocked: true,
            hasTabReorderPayload: true
        ))

        // Cancel via provider deinit token clears dragging state cleanly.
        dragState.updateTranslation(18)
        dragState.endDrag(token: token1)
        XCTAssertNil(dragState.draggingTabID)
        XCTAssertNil(dragState.activeSessionToken)
        XCTAssertEqual(dragState.dragTranslationX, 0)

        // Stale token from an earlier drag never clobbers a newer drag.
        let token2 = dragState.beginDrag(tabID: "tab-3", isLocked: false)
        dragState.endDrag(token: token1)
        XCTAssertEqual(dragState.draggingTabID, "tab-3")
        dragState.reconcileTabs(["tab-1", "tab-2"])
        XCTAssertNil(dragState.draggingTabID, "Removing the dragged tab must reset drag state")
        _ = token2
    }

    func testActiveServerURLEditTriggersFullWipeOfTabsScrollMemoryAndInspector() {
        let profileA = UUID()
        let profileB = UUID()

        // Fresh onboarding (nil -> first server) does not trigger a wipe.
        XCTAssertFalse(ActiveServerContextKey.requiresServerSwitchWipe(
            from: ActiveServerContextKey(profileID: nil, urlString: nil),
            to: ActiveServerContextKey(profileID: profileA, urlString: "https://a.example.com")
        ))
        // Unchanged profile + URL does not trigger a wipe.
        XCTAssertFalse(ActiveServerContextKey.requiresServerSwitchWipe(
            from: ActiveServerContextKey(profileID: profileA, urlString: "https://a.example.com"),
            to: ActiveServerContextKey(profileID: profileA, urlString: "https://a.example.com")
        ))
        // Editing the active server's URL (same profileID, new URL) MUST trigger the full wipe.
        let beforeEdit = ActiveServerContextKey(profileID: profileA, urlString: "https://old.example.com")
        let afterEdit = ActiveServerContextKey(profileID: profileA, urlString: "https://new.example.com")
        XCTAssertTrue(ActiveServerContextKey.requiresServerSwitchWipe(from: beforeEdit, to: afterEdit))
        // Switching profiles or deleting the last profile also triggers the wipe.
        XCTAssertTrue(ActiveServerContextKey.requiresServerSwitchWipe(
            from: beforeEdit,
            to: ActiveServerContextKey(profileID: profileB, urlString: "https://b.example.com")
        ))
        XCTAssertTrue(ActiveServerContextKey.requiresServerSwitchWipe(
            from: beforeEdit,
            to: ActiveServerContextKey(profileID: nil, urlString: nil)
        ))

        // Populate tabs, draft, terminal scrollback, scroll memory, and inspector state, then wipe.
        let tabStore = makeTabStore(enablesMacNativeChatOptIns: false)
        let chatTarget = codingTarget("s-old-server")
        let termTarget = terminalTarget("sh-old-server")
        tabStore.openPermanent(chatTarget)
        tabStore.openPermanent(termTarget)
        tabStore.prefillDraftInMemory("Sensitive old server draft", profileID: profileA, targetID: chatTarget.id)
        let termStore = tabStore.terminalStore(for: termTarget.id)
        termStore.engine.feed("old-server-secret-output\r\n")

        let inspectorPrefs = WorkspaceSplitPreferencesStore(
            defaults: UserDefaults(suiteName: "test-url-edit-\(UUID().uuidString)")!
        )
        let inspectorStore = WorkspaceInspectorStore(preferences: inspectorPrefs)
        inspectorStore.openInspector(tab: .code, isLocked: false)
        inspectorStore.openCodeFile("src/secret.swift", isLocked: false)

        #if canImport(UIKit)
        let scrollMemory = NativeChatScrollMemory()
        scrollMemory.save(anchorID: "event-42", for: chatTarget.id)
        scrollMemory.save(
            tabScrollState: MacTabScrollState(scrollOffsetY: 320, isPinnedToBottom: false),
            for: chatTarget.id
        )
        #endif

        if ActiveServerContextKey.requiresServerSwitchWipe(from: beforeEdit, to: afterEdit) {
            tabStore.handleServerSwitched()
            #if canImport(UIKit)
            scrollMemory.clearAll()
            #endif
            inspectorStore.clearTransientState()
        }

        XCTAssertTrue(tabStore.state.tabs.isEmpty)
        XCTAssertNil(tabStore.activeTarget)
        XCTAssertNil(tabStore.draftText(forProfileID: profileA, targetID: chatTarget.id))
        XCTAssertTrue(termStore.engine.exportRecentPlainText(maxLines: 50, maxChars: 4_096).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        #if canImport(UIKit)
        XCTAssertNil(scrollMemory.anchorID(for: chatTarget.id))
        XCTAssertNil(scrollMemory.tabScrollState(for: chatTarget.id))
        #endif
        XCTAssertFalse(inspectorStore.isInspectorOpen)
        XCTAssertNil(inspectorStore.pendingCodeFilePath)
    }

    func testSetLockedFalseAndSetAuthenticatedTrueForwardToPooledStores() {
        let store = makeTabStore(isLocked: false, enablesMacNativeChatOptIns: false)
        let chatTarget = codingTarget("s-pool-auth")
        let termTarget = terminalTarget("sh-pool-auth")
        store.openPermanent(chatTarget)
        store.openPermanent(termTarget)

        let pooledChat = store.chatStore(for: chatTarget.id)
        let pooledTerm = store.terminalStore(for: termTarget.id)

        // Simulate a pooled store whose lock/auth flag diverged, then verify forwarding clears it.
        pooledChat.setLocked(true)
        pooledTerm.setLocked(true)
        store.setLocked(false)
        XCTAssertFalse(pooledChat.isLocked, "setLocked(false) must reach pooled chat stores")
        XCTAssertFalse(pooledTerm.isLocked, "setLocked(false) must reach pooled terminal stores")

        pooledChat.setAuthenticated(false)
        store.setAuthenticated(true)
        XCTAssertFalse(pooledChat.requiresWebLogin)
    }

    // MARK: - Round 3 & Round 4 Rework Tests (PA-445)

    func testDeleteAllServersThenAddOneRestoresNativeHomeForIPadDefaultOnAndIPhoneOptInWhileRespectingExplicitOff() {
        let profileA = UUID()
        let profileP = UUID()
        let profileN = UUID()
        let emptyKey = ActiveServerContextKey(profileID: nil, urlString: nil)
        let firstServerKey = ActiveServerContextKey(profileID: profileA, urlString: "https://first.example.com")
        let serverP = ActiveServerProfileSummary(id: profileP, urlString: "https://pinned.example.com")
        let serverN = ActiveServerProfileSummary(id: profileN, urlString: "https://added.example.com")

        // Adding the first server does NOT trigger a server-switch wipe (so sheets are not dismissed),
        // but DOES trigger initial server activation via `ActiveServerContextTransition.evaluate`.
        XCTAssertFalse(ActiveServerContextKey.requiresServerSwitchWipe(from: emptyKey, to: firstServerKey))
        XCTAssertTrue(ActiveServerContextKey.requiresInitialServerActivation(from: emptyKey, to: firstServerKey))

        func applyDecision(_ decision: ActiveServerContextDecision, _ router: FastPathRouter) {
            switch decision.action {
            case .none:
                break
            case .activateFirstServer:
                router.handleServerSwitched()
            case .wipeAndReset(_, let remainingEmpty):
                if remainingEmpty {
                    router.handleServerDeleted(remainingEmpty: true)
                } else {
                    router.handleServerSwitched()
                }
            }
        }

        // 1. iPad default-on install (unpinned): delete all servers -> add first server -> returns to .native.
        let ipadSuite = "test-pa445-r4-ipad-default-\(UUID().uuidString)"
        let ipadDefaults = UserDefaults(suiteName: ipadSuite)!
        let ipadRouter = FastPathRouter(
            defaults: ipadDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(ipadRouter.isFastPathEnabled)
        XCTAssertEqual(ipadRouter.activeSurface, .native)

        let deleteAllUnpinned = ActiveServerContextTransition.evaluate(
            previousHandledContext: firstServerKey,
            pinnedProfileID: nil,
            globalActiveProfileID: nil,
            availableProfiles: []
        )
        XCTAssertEqual(deleteAllUnpinned.action, .wipeAndReset(previous: firstServerKey, remainingEmpty: true))
        XCTAssertEqual(deleteAllUnpinned.nextHandledContext, emptyKey)
        applyDecision(deleteAllUnpinned, ipadRouter)
        XCTAssertEqual(ipadRouter.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(ipadRouter.shouldShowNativeSurface)

        let addFirstUnpinned = ActiveServerContextTransition.evaluate(
            previousHandledContext: deleteAllUnpinned.nextHandledContext,
            pinnedProfileID: deleteAllUnpinned.reconciledPinnedProfileID,
            globalActiveProfileID: profileN,
            availableProfiles: [serverN]
        )
        XCTAssertEqual(addFirstUnpinned.action, .activateFirstServer)
        XCTAssertNil(addFirstUnpinned.reconciledPinnedProfileID)
        applyDecision(addFirstUnpinned, ipadRouter)
        XCTAssertEqual(ipadRouter.activeSurface, .native, "iPad default-on must return to native Home after delete-all + add-server")
        XCTAssertTrue(ipadRouter.shouldShowNativeSurface)

        // 2. Second iPad window with a stale pin `profileP`: delete all servers -> add first server ->
        // clears stale pin and restores `.native` (even if the stale pin were still passed on add-one).
        let pinnedWindowSuite = "test-pa445-r4-ipad-stale-pin-\(UUID().uuidString)"
        let pinnedWindowDefaults = UserDefaults(suiteName: pinnedWindowSuite)!
        let pinnedWindowRouter = FastPathRouter(
            defaults: pinnedWindowDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        let pinnedContext = ActiveServerContextKey(profileID: profileP, urlString: serverP.urlString)
        let deleteAllPinned = ActiveServerContextTransition.evaluate(
            previousHandledContext: pinnedContext,
            pinnedProfileID: profileP,
            globalActiveProfileID: nil,
            availableProfiles: []
        )
        XCTAssertEqual(deleteAllPinned.action, .wipeAndReset(previous: pinnedContext, remainingEmpty: true))
        XCTAssertNil(deleteAllPinned.reconciledPinnedProfileID, "Deleting all servers must clear a window's stale pinnedProfileID")
        XCTAssertEqual(deleteAllPinned.nextHandledContext, emptyKey)
        applyDecision(deleteAllPinned, pinnedWindowRouter)
        XCTAssertEqual(pinnedWindowRouter.activeSurface, .webView(.fastPathDisabled))

        // Even if a stale `pinnedProfileID` were still present when the new server is added,
        // `evaluate` reconciles it to nil and still activates the first server.
        let addAfterStalePin = ActiveServerContextTransition.evaluate(
            previousHandledContext: emptyKey,
            pinnedProfileID: profileP,
            globalActiveProfileID: profileN,
            availableProfiles: [serverN]
        )
        XCTAssertNil(addAfterStalePin.reconciledPinnedProfileID)
        XCTAssertEqual(addAfterStalePin.action, .activateFirstServer)
        applyDecision(addAfterStalePin, pinnedWindowRouter)
        XCTAssertEqual(pinnedWindowRouter.activeSurface, .native, "Second window with stale pin must return to native Home after delete-all + add-one")

        // 3. iPhone user who opted into Fast-Path: delete all servers -> add first server -> returns to .native.
        let iphoneSuite = "test-pa445-r4-iphone-optin-\(UUID().uuidString)"
        let iphoneDefaults = UserDefaults(suiteName: iphoneSuite)!
        let iphoneRouter = FastPathRouter(
            defaults: iphoneDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: false)
        )
        XCTAssertFalse(iphoneRouter.isFastPathEnabled)
        iphoneRouter.setFastPathEnabled(true)
        XCTAssertEqual(iphoneRouter.activeSurface, .native)

        applyDecision(deleteAllUnpinned, iphoneRouter)
        XCTAssertEqual(iphoneRouter.activeSurface, .webView(.fastPathDisabled))

        applyDecision(addFirstUnpinned, iphoneRouter)
        XCTAssertEqual(iphoneRouter.activeSurface, .native, "Opted-in iPhone must return to native Home after delete-all + add-server")
        XCTAssertTrue(iphoneRouter.shouldShowNativeSurface)

        // 4. Stored explicit Fast-Path OFF on iPad is still respected after delete-all + add-server.
        let explicitOffSuite = "test-pa445-r4-explicit-off-\(UUID().uuidString)"
        let explicitOffDefaults = UserDefaults(suiteName: explicitOffSuite)!
        explicitOffDefaults.set(false, forKey: FastPathRouter.enabledPreferenceKey)
        let offRouter = FastPathRouter(
            defaults: explicitOffDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertFalse(offRouter.isFastPathEnabled)
        XCTAssertEqual(offRouter.activeSurface, .webView(.fastPathDisabled))

        applyDecision(deleteAllUnpinned, offRouter)
        applyDecision(addFirstUnpinned, offRouter)
        XCTAssertFalse(offRouter.isFastPathEnabled)
        XCTAssertEqual(offRouter.activeSurface, .webView(.fastPathDisabled), "Explicit Fast-Path OFF must remain respected")
        XCTAssertFalse(offRouter.shouldShowNativeSurface)
    }

    func testActiveServerContextTransitionCoversPinnedAndUnpinnedWipesWithoutDoubleWipe() {
        let idA = UUID()
        let idB = UUID()
        let idP = UUID()
        let idG = UUID()
        let idX = UUID()

        let serverA = ActiveServerProfileSummary(id: idA, urlString: "https://a.example.com")
        let serverB = ActiveServerProfileSummary(id: idB, urlString: "https://b.example.com")
        let serverP = ActiveServerProfileSummary(id: idP, urlString: "https://p.example.com")
        let serverPEdited = ActiveServerProfileSummary(id: idP, urlString: "https://p-new.example.com")
        let serverG = ActiveServerProfileSummary(id: idG, urlString: "https://g.example.com")
        let serverX = ActiveServerProfileSummary(id: idX, urlString: "https://x.example.com")

        let ctxA = ActiveServerContextKey(profileID: idA, urlString: serverA.urlString)
        let ctxB = ActiveServerContextKey(profileID: idB, urlString: serverB.urlString)
        let ctxP = ActiveServerContextKey(profileID: idP, urlString: serverP.urlString)
        let ctxPEdited = ActiveServerContextKey(profileID: idP, urlString: serverPEdited.urlString)
        let ctxG = ActiveServerContextKey(profileID: idG, urlString: serverG.urlString)
        let ctxX = ActiveServerContextKey(profileID: idX, urlString: serverX.urlString)

        // 1. Unpinned A -> B wipes once, and a second onChange trigger for the same context is a no-op.
        let switchAB = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxA,
            pinnedProfileID: nil,
            globalActiveProfileID: idB,
            availableProfiles: [serverA, serverB]
        )
        XCTAssertEqual(switchAB.action, .wipeAndReset(previous: ctxA, remainingEmpty: false))
        XCTAssertEqual(switchAB.nextHandledContext, ctxB)
        let duplicateAB = ActiveServerContextTransition.evaluate(
            previousHandledContext: switchAB.nextHandledContext,
            pinnedProfileID: nil,
            globalActiveProfileID: idB,
            availableProfiles: [serverA, serverB]
        )
        XCTAssertEqual(duplicateAB.action, .none, "Second trigger for the already-handled context must not double-wipe")

        // 2. Renaming server A (same ID and URL) does not wipe.
        let renameA = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxA,
            pinnedProfileID: nil,
            globalActiveProfileID: idA,
            availableProfiles: [serverA, serverB]
        )
        XCTAssertEqual(renameA.action, .none)

        // 3. Pinned P -> G via switcher (global was already G; onDismiss clears pin): must wipe P using old urlP.
        let pinnedToGSwitcher = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: nil,
            globalActiveProfileID: idG,
            availableProfiles: [serverP, serverG]
        )
        XCTAssertEqual(pinnedToGSwitcher.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        XCTAssertEqual(pinnedToGSwitcher.nextHandledContext, ctxG)

        // 4. Pinned P -> G via handoff/Spotlight/deep link/notification:
        // synchronous wipe runs BEFORE dispatchResolvedRoute, then SwiftUI onChange sees `.none` (route preserved).
        let handoffPToG = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: nil,
            globalActiveProfileID: idG,
            availableProfiles: [serverP, serverG]
        )
        XCTAssertEqual(handoffPToG.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        let postDispatchOnChangeG = ActiveServerContextTransition.evaluate(
            previousHandledContext: handoffPToG.nextHandledContext,
            pinnedProfileID: nil,
            globalActiveProfileID: idG,
            availableProfiles: [serverP, serverG]
        )
        XCTAssertEqual(postDispatchOnChangeG.action, .none, "onChange after synchronous handoff wipe must not wipe the dispatched route")

        // 5. Handoff from pinned P to server X (other than global G):
        // synchronous select(X) + unpin wipes P before dispatchResolvedRoute; subsequent global & context onChange are no-ops.
        let handoffPToX = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: nil,
            globalActiveProfileID: idX,
            availableProfiles: [serverP, serverG, serverX]
        )
        XCTAssertEqual(handoffPToX.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        XCTAssertEqual(handoffPToX.nextHandledContext, ctxX)
        let postDispatchGlobalOnChange = ActiveServerContextTransition.evaluate(
            previousHandledContext: handoffPToX.nextHandledContext,
            pinnedProfileID: nil,
            globalActiveProfileID: idX,
            availableProfiles: [serverP, serverG, serverX]
        )
        XCTAssertEqual(postDispatchGlobalOnChange.action, .none, "No second wipe after handoff to a non-global server")

        // 6. Pinned P deleted (while global is G): clears stale pin, wipes P with old urlP,
        // and subsequent global switch G -> X works cleanly because pin is nil.
        let deletePinnedP = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: idP,
            globalActiveProfileID: idG,
            availableProfiles: [serverG, serverX]
        )
        XCTAssertNil(deletePinnedP.reconciledPinnedProfileID, "Deleting pinned server P must clear pinnedProfileID")
        XCTAssertEqual(deletePinnedP.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        XCTAssertEqual(deletePinnedP.nextHandledContext, ctxG)
        let followUpGlobalSwitch = ActiveServerContextTransition.evaluate(
            previousHandledContext: deletePinnedP.nextHandledContext,
            pinnedProfileID: deletePinnedP.reconciledPinnedProfileID,
            globalActiveProfileID: idX,
            availableProfiles: [serverG, serverX]
        )
        XCTAssertEqual(followUpGlobalSwitch.action, .wipeAndReset(previous: ctxG, remainingEmpty: false))

        // 7. Pinned P deleted while P was ALSO the global server (and G takes over):
        // clears stale pin and wipes using OLD urlP (not urlG!) so LiveActivityManager targets P.
        let deletePinnedAndGlobalP = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: idP,
            globalActiveProfileID: idG,
            availableProfiles: [serverG]
        )
        XCTAssertNil(deletePinnedAndGlobalP.reconciledPinnedProfileID)
        XCTAssertEqual(deletePinnedAndGlobalP.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        if case .wipeAndReset(let prev, let empty) = deletePinnedAndGlobalP.action {
            XCTAssertEqual(prev.profileID, idP)
            XCTAssertEqual(prev.urlString, serverP.urlString, "Teardown must use the OLD server URL, not the newly active G URL")
            XCTAssertFalse(empty)
        } else {
            XCTFail("Expected wipeAndReset when pinned+global server P is deleted")
        }

        // 8. URL edit from pinned window:
        // (a) onboarding onComplete clears pin while global is G -> P to G wipes P.
        let urlEditClearedPinToG = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: nil,
            globalActiveProfileID: idG,
            availableProfiles: [serverPEdited, serverG]
        )
        XCTAssertEqual(urlEditClearedPinToG.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        // (b) onboarding onComplete clears pin while global is P (with edited URL) -> P(old) to P(new) wipes P.
        let urlEditClearedPinSameID = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: nil,
            globalActiveProfileID: idP,
            availableProfiles: [serverPEdited, serverG]
        )
        XCTAssertEqual(urlEditClearedPinSameID.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        XCTAssertEqual(urlEditClearedPinSameID.nextHandledContext, ctxPEdited)
        // (c) URL edit of P from another window while THIS window stays pinned to P -> wipes P and keeps pin.
        let urlEditExternalWhilePinned = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: idP,
            globalActiveProfileID: idG,
            availableProfiles: [serverPEdited, serverG]
        )
        XCTAssertEqual(urlEditExternalWhilePinned.reconciledPinnedProfileID, idP)
        XCTAssertEqual(urlEditExternalWhilePinned.action, .wipeAndReset(previous: ctxP, remainingEmpty: false))
        XCTAssertEqual(urlEditExternalWhilePinned.nextHandledContext, ctxPEdited)

        // 9. Unrelated global switch G -> X while THIS window remains pinned to P -> no wipe.
        let unrelatedGlobalSwitch = ActiveServerContextTransition.evaluate(
            previousHandledContext: ctxP,
            pinnedProfileID: idP,
            globalActiveProfileID: idX,
            availableProfiles: [serverP, serverG, serverX]
        )
        XCTAssertEqual(unrelatedGlobalSwitch.reconciledPinnedProfileID, idP)
        XCTAssertEqual(unrelatedGlobalSwitch.action, .none)

        // 10. End-to-end wipe check on MacSessionTabStore + WorkspaceInspectorStore when decision is `.wipeAndReset`.
        let tabStore = makeTabStore(isLocked: false, enablesMacNativeChatOptIns: false)
        let chatTarget = codingTarget("s-pinned-wipe")
        let termTarget = terminalTarget("sh-pinned-wipe")
        tabStore.openPermanent(chatTarget)
        tabStore.openPermanent(termTarget)
        tabStore.prefillDraftInMemory("secret pinned draft", profileID: idP, targetID: chatTarget.id)
        let pooledTerm = tabStore.terminalStore(for: termTarget.id)
        pooledTerm.engine.feed("pinned-server-secret-output\r\n")
        let inspectorPrefs = WorkspaceSplitPreferencesStore(
            defaults: UserDefaults(suiteName: "test-pa445-r4-insp-\(UUID().uuidString)")!
        )
        let inspectorStore = WorkspaceInspectorStore(preferences: inspectorPrefs)
        inspectorStore.openInspector(tab: .code, isLocked: false)

        if case .wipeAndReset = deletePinnedP.action {
            tabStore.handleServerSwitched()
            inspectorStore.clearTransientState()
        }
        XCTAssertTrue(tabStore.state.tabs.isEmpty)
        XCTAssertNil(tabStore.draftText(forProfileID: idP, targetID: chatTarget.id))
        XCTAssertTrue(pooledTerm.engine.exportRecentPlainText(maxLines: 20, maxChars: 2048).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        XCTAssertFalse(inspectorStore.isInspectorOpen)
    }
}
