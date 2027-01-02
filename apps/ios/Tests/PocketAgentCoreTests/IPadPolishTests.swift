import Combine
import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import CoreGraphics
import SwiftUI
import UIKit
@testable import PocketAgentUI
#endif

private final class FirstOpenStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var _sentPrompts: [String] = []
    private var _onFrame: (@Sendable (NativeStructuredWSFrame) -> Void)?

    var sentPrompts: [String] { lock.withLock { _sentPrompts } }
    var onFrame: (@Sendable (NativeStructuredWSFrame) -> Void)? {
        get { lock.withLock { _onFrame } }
        set { lock.withLock { _onFrame = newValue } }
    }

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {
        lock.withLock { _sentPrompts.append(text) }
    }
    func sendInterrupt() async throws {}
    func close() {}
}

private final class FirstOpenMockChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    private var _historyByTargetID: [String: [NativeChatEvent]] = [:]
    private var _sentPlannerMessages: [(chatID: String, content: String)] = []
    private var _socketsBySessionID: [String: FirstOpenStructuredSocket] = [:]
    private var _plannerDetail: NativeChatPlannerMetadata?
    private var _docWorkspaces: [NativeChatAttachedDocWorkspace] = []
    private var _docWorkspaceFileCount: Int = 0
    private var _geminiLiveStatus: NativeChatGeminiLiveStatus = .default
    private var _plannerSubagents: [NativeChatBackgroundTaskItem] = []

    func setHistory(_ events: [NativeChatEvent], forTargetID id: String) {
        lock.withLock { _historyByTargetID[id] = events }
    }

    func setPlannerInfo(
        detail: NativeChatPlannerMetadata?,
        docWorkspaces: [NativeChatAttachedDocWorkspace],
        fileCount: Int,
        geminiLive: NativeChatGeminiLiveStatus,
        subagents: [NativeChatBackgroundTaskItem]
    ) {
        lock.withLock {
            _plannerDetail = detail
            _docWorkspaces = docWorkspaces
            _docWorkspaceFileCount = fileCount
            _geminiLiveStatus = geminiLive
            _plannerSubagents = subagents
        }
    }

    var sentPlannerMessages: [(chatID: String, content: String)] {
        lock.withLock { _sentPlannerMessages }
    }

    func socket(forSessionID sessionID: String) -> FirstOpenStructuredSocket? {
        lock.withLock { _socketsBySessionID[sessionID] }
    }

    func fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async throws -> [NativeChatEvent] {
        lock.withLock { _historyByTargetID[target.id] ?? [] }
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
    }

    func sendPlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String],
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        lock.withLock { _sentPlannerMessages.append((chatID, content)) }
        onEvent(.text(id: "reply-\(chatID)-\(content)", text: "Ack: \(content)", interim: false))
    }

    func queuePlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> Int {
        1
    }

    func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {}

    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}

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
        let sock = FirstOpenStructuredSocket()
        sock.onFrame = onFrame
        lock.withLock { _socketsBySessionID[sessionID] = sock }
        onFrame(.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: []))
        return sock
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        "att_firstopen00001"
    }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}

    func fetchPlannerChatDetail(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> NativeChatPlannerMetadata? {
        lock.withLock { _plannerDetail }
    }

    func fetchPlannerSubagents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeChatBackgroundTaskItem] {
        lock.withLock { _plannerSubagents }
    }

    func fetchDocWorkspaces(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatAttachedDocWorkspace] {
        lock.withLock { _docWorkspaces }
    }

    func fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?
    ) async throws -> (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int) {
        lock.withLock {
            let ws = _docWorkspaces.first { $0.id == workspaceID }
            return (ws, _docWorkspaceFileCount)
        }
    }

    func fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostID: String?,
        workspaceID: String?
    ) async throws -> NativeChatGeminiLiveStatus {
        lock.withLock { _geminiLiveStatus }
    }
}

private final class ResizeMockTerminalSocket: NativeTerminalSocket, @unchecked Sendable {
    func sendInput(_ data: String) async throws {}
    func sendResize(cols: Int, rows: Int, force: Bool) async throws {}
    func sendSignal(_ signal: NativeTerminalSignal) async throws {}
    func sendPing() async throws {}
    func detachAndClose() {}
    func close() {}
}

private final class ResizeMockTerminalService: NativeTerminalService, @unchecked Sendable {
    private let lock = NSLock()
    private var _onFrame: (@Sendable (NativeTerminalWSFrame) -> Void)?

    func connectTerminalSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Bool,
        onFrame: @escaping @Sendable (NativeTerminalWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeTerminalError?) -> Void
    ) async throws -> NativeTerminalSocket {
        lock.withLock { _onFrame = onFrame }
        return ResizeMockTerminalSocket()
    }

    func stopSession(profile: ServerProfile, hostID: String?, sessionID: String) async throws {}

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> NativeTerminalSessionInfo {
        throw NativeTerminalError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> NativeTerminalSessionInfo {
        throw NativeTerminalError.notConfigured
    }

    func emit(_ frame: NativeTerminalWSFrame) {
        let cb = lock.withLock { _onFrame }
        cb?(frame)
    }
}

/// Unit tests for PA-446 polish: iPad Mac keyboard shortcuts (tabs, inspector, sidebar,
/// New, Diff), multitasking wide <-> narrow transitions with a running turn, 10 open
/// tabs performance / chrome-signature throttling, and 13-inch / external display layout.
@MainActor
final class IPadPolishTests: XCTestCase {
    private struct StubCookieProvider: SessionCookieProvider {
        func cookieHeader(for url: URL) async -> String? {
            "pocketagent_sid=stub"
        }
    }

    private func makeTempCache() -> OfflineNotesCache {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PA446PolishTests-\(UUID().uuidString)", isDirectory: true)
        let suiteName = "PA446PolishTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        return OfflineNotesCache(rootDirectoryURL: dir, defaults: defaults)
    }

    private func codingTarget(_ id: String, title: String? = nil) -> FastPathTargetSelection {
        .codingSession(
            sessionID: id,
            hostID: nil,
            title: title ?? "Session \(id)",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )
    }

    // MARK: - 1. Keyboard Shortcuts: Tabs, Inspector, Sidebar, New, Diff & App Lock Blocking

    func testIPadMacShortcutsDoNotClashWithSystemShortcutsAndBlockUnderAppLock() {
        let padSpecs = HardwareKeyCatalog.specs(isPad: true, isLocked: false)
        let byID = Dictionary(uniqueKeysWithValues: padSpecs.map { ($0.id, $0) })

        // Tabs
        XCTAssertEqual(byID["cmd-t"]?.action, .newTab)
        XCTAssertEqual(byID["cmd-w"]?.action, .closeTab)
        XCTAssertEqual(byID["cmd-shift-left-bracket"]?.action, .previousTab)
        XCTAssertEqual(byID["cmd-shift-right-bracket"]?.action, .nextTab)

        // Inspector, Sidebar, Diff, Files
        XCTAssertEqual(byID["cmd-opt-i"]?.action, .toggleWorkspaceInspector)
        XCTAssertEqual(byID["cmd-ctrl-s"]?.action, .toggleSidebar)
        XCTAssertEqual(byID["cmd-shift-d"]?.action, .openDiff)
        XCTAssertEqual(byID["cmd-shift-o"]?.action, .openFiles)

        // New menu actions
        XCTAssertEqual(byID["cmd-shift-n"]?.action, .newCodingSession)
        XCTAssertEqual(byID["cmd-opt-n"]?.action, .newPocketAgentChat)
        XCTAssertEqual(byID["cmd-opt-k"]?.action, .openQuickCapture)
        XCTAssertEqual(byID["cmd-opt-v"]?.action, .openVoiceMode)
        XCTAssertEqual(byID["cmd-opt-r"]?.action, .openMeetingRecorder)

        // None may clash with iPadOS system shortcuts (⌘H, ⌘Q, ⌘Space, ⌘Tab, ⌘⇧V, ⌥Space)
        for spec in padSpecs {
            if spec.modifiers == [.command] {
                XCTAssertNotEqual(spec.input, .character("h"))
                XCTAssertNotEqual(spec.input, .character("q"))
                XCTAssertNotEqual(spec.input, .character(" "))
                XCTAssertNotEqual(spec.input, .character("\t"))
            }
            if spec.modifiers == [.command, .shift] {
                XCTAssertNotEqual(spec.input, .character("v"), "⌘⇧V clashes with Paste and Match Style")
            }
            if spec.modifiers == [.alternate] {
                XCTAssertNotEqual(spec.input, .character(" "), "⌥Space clashes with non-breaking space")
            }
        }

        // Every shortcut is completely blocked when App Lock is active
        XCTAssertTrue(HardwareKeyCatalog.specs(isPad: true, isLocked: true).isEmpty)
        for spec in padSpecs {
            XCTAssertNil(HardwareKeyCatalog.spec(id: spec.id, isLocked: true))
        }
    }

    // MARK: - 2. Performance with 10 Open Tabs & High-Frequency Streaming Isolation

    func testTenOpenTabsMaintainBoundedPoolAndSuppressPerKeystrokeOuterChromeRerenders() async {
        let store = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            maxConnectedTabs: 4,
            networkOnlineProvider: { true }
        )

        // Open 10 permanent tabs (simulating a heavy iPad multi-session workflow)
        var targets: [FastPathTargetSelection] = []
        for idx in 1...10 {
            let target = codingTarget("s\(idx)", title: "Chat \(idx)")
            targets.append(target)
            _ = store.openPermanent(target)
        }

        XCTAssertEqual(store.state.tabs.count, 10)
        XCTAssertTrue(store.state.shouldShowTabBar)
        XCTAssertEqual(store.state.connectedTabIDs.count, 4, "LRU pool stays bounded to 4 live stores across 10 open tabs")
        XCTAssertEqual(store.activeTarget, targets[9])

        // Cycle through tabs via keyboard actions (previousTab / nextTab)
        _ = store.selectPreviousTab()
        XCTAssertEqual(store.activeTarget, targets[8])
        _ = store.selectNextTab()
        XCTAssertEqual(store.activeTarget, targets[9])

        // Typing into the active tab's composer draft must NOT spam `MacSessionTabStore.objectWillChange`
        let activeChat = store.activeChatStore
        var outerChangeCount = 0
        let cancellable = store.objectWillChange.sink { _ in
            outerChangeCount += 1
        }
        defer { cancellable.cancel() }

        for i in 0..<25 {
            activeChat.draftText = "Streaming draft keystroke \(i)"
        }
        await Task.yield()
        try? await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertEqual(
            outerChangeCount,
            0,
            "High-frequency draftText edits must not re-render outer shell / 10-tab strip"
        )
    }

    // MARK: - 3. Multitasking: Wide <-> Narrow Transition Preserves Active & Background Tabs

    func testWideToNarrowNavigationPreservesDraftProtectedTabWithoutClobbering() {
        let store = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            maxConnectedTabs: 4,
            networkOnlineProvider: { true }
        )

        let tabA = codingTarget("running-a", title: "Active Turn A")
        let tabB = codingTarget("compact-b", title: "Compact Pick B")

        // Open Tab A in wide mode and stage an unsent draft (simulating active turn / work in progress)
        _ = store.openPreview(tabA)
        let storeA = store.chatStore(for: tabA.id)
        storeA.draftText = "Keep working on PA-446"
        XCTAssertTrue(store.evictionProtectedTabIDs.contains(tabA.id))

        // Transition to compact/narrow mode and pick Chat B:
        // RootShellView syncs via `openPreview(tabB)`, which promotes protected Tab A
        // instead of overwriting Tab A's pooled store.
        _ = store.openPreview(tabB)
        XCTAssertEqual(store.state.tabs.map(\.id), [tabA.id, tabB.id])
        XCTAssertEqual(store.activeTarget, tabB)
        XCTAssertTrue(store.chatStore(for: tabA.id) === storeA, "Tab A's store instance must remain untouched")
        XCTAssertFalse(store.chatStore(for: tabB.id) === storeA, "Tab B must receive its own distinct store")
        XCTAssertEqual(storeA.draftText, "Keep working on PA-446")

        // Transition back to wide mode: both tabs remain intact and Tab A is still connected
        XCTAssertTrue(store.state.isConnected(tabA.id))
        XCTAssertTrue(store.state.isConnected(tabB.id))
    }

    // MARK: - 4. External Display & 13-inch iPad Widths

    #if canImport(UIKit)
    func testThirteenInchAndExternalDisplayWidthsKeepSidebarAndInspectorBalanced() {
        // 13-inch iPad Pro portrait (1032x1376): sidebar overlay, inspector sheet
        let pro13Portrait = CGSize(width: 1032, height: 1376)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: pro13Portrait))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: pro13Portrait, isSidebarOpen: false),
            .sheet
        )

        // 13-inch iPad Pro landscape (1376x1032): sidebar docked (capped at 288 pt), inspector docked
        let pro13Landscape = CGSize(width: 1376, height: 1032)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: pro13Landscape))
        XCTAssertEqual(IPadWideLayoutPolicy.sidebarWidth(forContainerWidth: pro13Landscape.width), 288)
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: pro13Landscape, isSidebarOpen: true),
            .dockedSideBySide
        )

        // External 2560x1440 monitor: sidebar stays capped at 288 pt, inspector docks cleanly,
        // and centered popover anchor stays strictly inside safe area.
        let external4K = CGSize(width: 2560, height: 1440)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: external4K))
        XCTAssertEqual(IPadWideLayoutPolicy.sidebarWidth(forContainerWidth: external4K.width), 288)
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: external4K, isSidebarOpen: true),
            .dockedSideBySide
        )

        let anchor = ExternalDisplayLayout.centeredPopoverAnchor(
            boundsWidth: 2560,
            boundsHeight: 1440,
            safeTop: 24,
            safeBottom: 20,
            safeLeading: 0,
            safeTrailing: 0
        )
        XCTAssertEqual(anchor.x, 1280, accuracy: 0.5)
        XCTAssertEqual(anchor.y, 722, accuracy: 0.5)

        // Narrow Stage Manager / Split View (678x1024): sidebar overlay, inspector sheet
        let narrowSplit = CGSize(width: 678, height: 1024)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: narrowSplit))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: narrowSplit, isSidebarOpen: false),
            .sheet
        )
    }
    #endif

    // MARK: - 5. On By Default on iPad Only (PA-446)

    func testNewIPadInstallDefaultsFastPathAndNativeTerminalOn() {
        let suiteName = "PA446DefaultOn.iPadFresh.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertNil(defaults.object(forKey: FastPathRouter.enabledPreferenceKey))
        XCTAssertNil(defaults.object(forKey: FastPathRouter.nativeTerminalEnabledPreferenceKey))

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(router.isFastPathEnabled, "Fresh iPad install must default Native Fast-Path ON")
        XCTAssertEqual(router.activeSurface, .native)
        XCTAssertTrue(router.shouldShowNativeSurface)
        XCTAssertTrue(router.isNativeTerminalEnabled, "Native PTY Terminal defaults ON when unset")
        XCTAssertTrue(router.shouldUseNativeTerminal, "Native PTY Terminal follows Fast-Path ON default on iPad")

        #if canImport(UIKit)
        XCTAssertTrue(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: router.isFastPathEnabled,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: router.activeSurface
            ),
            "Fresh regular-width iPad install opens the redesigned native layout immediately"
        )
        #endif
    }

    func testIPadWhereUserTurnedSwitchOffStaysOffAcrossRelaunch() {
        let suiteName = "PA446DefaultOn.iPadOptOut.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        // User starts on iPad (default ON), then turns Native Fast-Path OFF.
        let initial = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(initial.isFastPathEnabled)
        initial.setFastPathEnabled(false)
        XCTAssertNotNil(defaults.object(forKey: FastPathRouter.enabledPreferenceKey))
        XCTAssertEqual(defaults.bool(forKey: FastPathRouter.enabledPreferenceKey), false)

        // Relaunching on iPad must honor the explicit stored `false` (not override with default ON).
        let relaunched = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertFalse(relaunched.isFastPathEnabled, "Explicitly turned-off iPad must stay OFF")
        XCTAssertEqual(relaunched.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(relaunched.shouldShowNativeSurface)
        XCTAssertFalse(relaunched.shouldUseNativeTerminal, "Native PTY Terminal stays inactive when Fast-Path is OFF")

        // Pre-existing explicit `false` written by an older version before PA-446 is also respected.
        let legacySuite = "PA446DefaultOn.iPadLegacyFalse.\(UUID().uuidString)"
        let legacyDefaults = UserDefaults(suiteName: legacySuite)!
        defer { legacyDefaults.removePersistentDomain(forName: legacySuite) }
        legacyDefaults.set(false, forKey: FastPathRouter.enabledPreferenceKey)

        let upgraded = FastPathRouter(
            defaults: legacyDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertFalse(upgraded.isFastPathEnabled)
        XCTAssertEqual(upgraded.activeSurface, .webView(.fastPathDisabled))
    }

    func testNewIPhoneInstallStaysOffByDefaultUnchanged() {
        let suiteName = "PA446DefaultOn.iPhoneFresh.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: false)
        )
        XCTAssertFalse(router.isFastPathEnabled, "iPhone must stay OFF by default")
        XCTAssertEqual(router.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(router.shouldShowNativeSurface)
        XCTAssertFalse(router.shouldUseNativeTerminal)
    }

    func testIPadNativePTYTerminalExplicitOffPreservedWhileFastPathStaysOn() {
        let suiteName = "PA446DefaultOn.iPadTerminalOff.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(router.shouldUseNativeTerminal)
        router.setNativeTerminalEnabled(false)
        XCTAssertTrue(router.isFastPathEnabled)
        XCTAssertFalse(router.shouldUseNativeTerminal)

        let relaunched = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(relaunched.isFastPathEnabled)
        XCTAssertFalse(relaunched.isNativeTerminalEnabled)
        XCTAssertFalse(relaunched.shouldUseNativeTerminal)
    }

    func testIPadFirstTimeSignInAndOneTapFullWebHandoffWorkWithDefaultOn() {
        let suiteName = "PA446DefaultOn.iPadFirstSignIn.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertEqual(router.activeSurface, .native)

        // First-time sign-in hits 401 -> hands off cleanly to full-screen WebView login
        router.handleUnauthorizedHandoff()
        XCTAssertEqual(router.activeSurface, .webView(.authRequired))
        XCTAssertTrue(router.shouldMountWebView)
        XCTAssertFalse(router.canReturnToNativeHome)
        #if canImport(UIKit)
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: router.isFastPathEnabled,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: router.activeSurface
            ),
            "Auth-required login screen must render full-screen without wide native overlay"
        )
        #endif

        // Completing WebView login returns automatically to the native layout
        router.handleAuthenticatedChanged(true)
        XCTAssertEqual(router.activeSurface, .native)
        XCTAssertTrue(router.shouldShowNativeSurface)

        // Full Web stays one tap away and returns cleanly to Native Home
        router.handoffToWebView(reason: .fullWebView)
        XCTAssertEqual(router.activeSurface, .webView(.fullWebView))
        XCTAssertTrue(router.canReturnToNativeHome)
        router.returnToNativeHome()
        XCTAssertEqual(router.activeSurface, .native)
    }

    // MARK: - 6. First-Open Chat Transcript & Send (iPhone, Compact iPad, Wide iPad) + A -> B -> A

    private func makeProfile() throws -> ServerProfile {
        try ServerProfile(name: "Test Server", urlString: "https://pa.example.com", kind: .standalone)
    }

    private func transcriptTexts(in store: NativeChatStore) -> [String] {
        store.timeline.compactMap { item in
            if case .message(_, _, let text, _, _, _) = item {
                return text
            }
            return nil
        }
    }

    func testFirstOpenChatShowsTranscriptAndEnablesSendOnIPhoneAndSwitchesABA() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let chatA = codingTarget("chat-a", title: "Chat A")
        let chatB = FastPathTargetSelection.plannerChat(
            chatID: "planner-b",
            hostID: nil,
            title: "Chat B",
            workspaceName: "Default"
        )
        service.setHistory([
            .userPrompt(id: "u-a", text: "Hello from A", attachmentNames: []),
            .text(id: "r-a", text: "Transcript A loaded", interim: false),
        ], forTargetID: chatA.id)
        service.setHistory([
            .userPrompt(id: "u-b", text: "Hello from B", attachmentNames: []),
            .text(id: "r-b", text: "Transcript B loaded", interim: false),
        ], forTargetID: chatB.id)

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )

        // iPhone: useTabPool == false always resolves fallbackChatStore (no tab pool created)
        let storeFirstA = tabStore.resolveChatStore(for: chatA, useTabPool: false)
        XCTAssertTrue(storeFirstA === tabStore.fallbackChatStore)
        await storeFirstA.open(target: chatA, profile: profile)
        XCTAssertTrue(tabStore.state.tabs.isEmpty, "iPhone must not populate the multi-tab pool")
        XCTAssertTrue(transcriptTexts(in: storeFirstA).contains("Transcript A loaded"))
        storeFirstA.draftText = "First send on A"
        XCTAssertTrue(storeFirstA.canSendCurrentDraft, "Send must be enabled immediately on first open")
        await storeFirstA.sendDraft(profile: profile)
        XCTAssertEqual(service.socket(forSessionID: "chat-a")?.sentPrompts, ["First send on A"])

        // Switch iPhone to Chat B
        let storeB = tabStore.resolveChatStore(for: chatB, useTabPool: false)
        XCTAssertTrue(storeB === tabStore.fallbackChatStore)
        await storeB.open(target: chatB, profile: profile)
        XCTAssertTrue(transcriptTexts(in: storeB).contains("Transcript B loaded"))
        XCTAssertFalse(transcriptTexts(in: storeB).contains("Transcript A loaded"))
        storeB.draftText = "Message to B"
        XCTAssertTrue(storeB.canSendCurrentDraft)
        await storeB.sendDraft(profile: profile)
        try? await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(service.sentPlannerMessages.last?.chatID, "planner-b")
        XCTAssertEqual(service.sentPlannerMessages.last?.content, "Message to B")

        // Switch iPhone back to Chat A
        let storeBackA = tabStore.resolveChatStore(for: chatA, useTabPool: false)
        XCTAssertTrue(storeBackA === tabStore.fallbackChatStore)
        await storeBackA.open(target: chatA, profile: profile)
        XCTAssertTrue(transcriptTexts(in: storeBackA).contains("Transcript A loaded"))
        storeBackA.draftText = "Second send on A"
        XCTAssertTrue(storeBackA.canSendCurrentDraft)
    }

    func testFirstOpenChatShowsTranscriptAndEnablesSendOnCompactIPadAndSwitchesABA() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let chatA = codingTarget("compact-a", title: "Compact A")
        let chatB = codingTarget("compact-b", title: "Compact B")
        service.setHistory([
            .userPrompt(id: "ca-u", text: "Compact prompt A", attachmentNames: []),
            .text(id: "ca-r", text: "Compact transcript A", interim: false),
        ], forTargetID: chatA.id)
        service.setHistory([
            .userPrompt(id: "cb-u", text: "Compact prompt B", attachmentNames: []),
            .text(id: "cb-r", text: "Compact transcript B", interim: false),
        ], forTargetID: chatB.id)

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )

        // Compact iPad renders BEFORE `.onChange(of: selectedTarget)` calls `openPreview`.
        // Resolving by `target.id` BEFORE first render guarantees the view and `openPreview`
        // share the EXACT SAME store instance (never blank on first open).
        let preRenderA = tabStore.resolveChatStore(for: chatA, useTabPool: true)
        await preRenderA.open(target: chatA, profile: profile)
        _ = tabStore.openPreview(chatA)
        let postOnChangeA = tabStore.resolveChatStore(for: chatA, useTabPool: true)

        XCTAssertTrue(preRenderA === postOnChangeA, "First render and openPreview must bind the exact same store")
        XCTAssertTrue(transcriptTexts(in: postOnChangeA).contains("Compact transcript A"))
        postOnChangeA.draftText = "Compact send A"
        XCTAssertTrue(postOnChangeA.canSendCurrentDraft)
        await postOnChangeA.sendDraft(profile: profile)
        XCTAssertEqual(service.socket(forSessionID: "compact-a")?.sentPrompts, ["Compact send A"])

        // Leave a draft on A so A stays protected in the pool when picking B
        postOnChangeA.draftText = "Unsent draft on A"

        // Pick Chat B in compact iPad: resolve B BEFORE render, open B, then openPreview(B)
        let preRenderB = tabStore.resolveChatStore(for: chatB, useTabPool: true)
        XCTAssertFalse(preRenderB === postOnChangeA, "Chat B must NOT load into Chat A's store")
        await preRenderB.open(target: chatB, profile: profile)
        _ = tabStore.openPreview(chatB)
        let postOnChangeB = tabStore.resolveChatStore(for: chatB, useTabPool: true)

        XCTAssertTrue(preRenderB === postOnChangeB)
        XCTAssertTrue(transcriptTexts(in: postOnChangeB).contains("Compact transcript B"))
        postOnChangeB.draftText = "Compact send B"
        XCTAssertTrue(postOnChangeB.canSendCurrentDraft)
        await postOnChangeB.sendDraft(profile: profile)
        XCTAssertEqual(service.socket(forSessionID: "compact-b")?.sentPrompts, ["Compact send B"])
        // Chat A's store must remain completely intact!
        XCTAssertTrue(transcriptTexts(in: postOnChangeA).contains("Compact transcript A"))
        XCTAssertEqual(postOnChangeA.draftText, "Unsent draft on A")

        // Switch back to Chat A
        let backA = tabStore.resolveChatStore(for: chatA, useTabPool: true)
        XCTAssertTrue(backA === postOnChangeA)
        _ = tabStore.openPreview(chatA)
        await backA.resumeOrOpen(target: chatA, profile: profile)
        XCTAssertTrue(transcriptTexts(in: backA).contains("Compact transcript A"))
        XCTAssertTrue(backA.canSendCurrentDraft)
    }

    func testFirstOpenChatShowsTranscriptAndEnablesSendOnWideIPadAndSwitchesABA() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let chatA = codingTarget("wide-a", title: "Wide A")
        let chatB = codingTarget("wide-b", title: "Wide B")
        service.setHistory([
            .userPrompt(id: "wa-u", text: "Wide prompt A", attachmentNames: []),
            .text(id: "wa-r", text: "Wide transcript A", interim: false),
        ], forTargetID: chatA.id)
        service.setHistory([
            .userPrompt(id: "wb-u", text: "Wide prompt B", attachmentNames: []),
            .text(id: "wb-r", text: "Wide transcript B", interim: false),
        ], forTargetID: chatB.id)

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )

        // Wide iPad: open A -> open B -> back to A
        _ = tabStore.openPreview(chatA)
        let storeA = tabStore.resolveChatStore(for: chatA, useTabPool: true)
        await storeA.resumeOrOpen(target: chatA, profile: profile)
        XCTAssertTrue(transcriptTexts(in: storeA).contains("Wide transcript A"))
        storeA.draftText = "Wide send A"
        XCTAssertTrue(storeA.canSendCurrentDraft)
        await storeA.sendDraft(profile: profile)
        XCTAssertEqual(service.socket(forSessionID: "wide-a")?.sentPrompts, ["Wide send A"])

        _ = tabStore.openPermanent(chatB)
        let storeB = tabStore.resolveChatStore(for: chatB, useTabPool: true)
        await storeB.resumeOrOpen(target: chatB, profile: profile)
        XCTAssertTrue(transcriptTexts(in: storeB).contains("Wide transcript B"))
        storeB.draftText = "Wide send B"
        XCTAssertTrue(storeB.canSendCurrentDraft)
        await storeB.sendDraft(profile: profile)
        XCTAssertEqual(service.socket(forSessionID: "wide-b")?.sentPrompts, ["Wide send B"])

        _ = tabStore.selectTab(id: chatA.id)
        let backA = tabStore.resolveChatStore(for: chatA, useTabPool: true)
        XCTAssertTrue(backA === storeA)
        await backA.resumeOrOpen(target: chatA, profile: profile)
        XCTAssertTrue(transcriptTexts(in: backA).contains("Wide transcript A"))
        backA.draftText = "Wide follow-up A"
        XCTAssertTrue(backA.canSendCurrentDraft)
    }

    #if canImport(UIKit)
    private final class HostedChatHarnessState: ObservableObject {
        @Published var target: FastPathTargetSelection
        @Published var chatStore: NativeChatStore

        init(target: FastPathTargetSelection, chatStore: NativeChatStore) {
            self.target = target
            self.chatStore = chatStore
        }
    }

    private struct HostedNativeChatHarnessView: View {
        @ObservedObject var state: HostedChatHarnessState
        let usageStore: NativeUsageStore
        let appLock: AppLockManager
        let scrollMemory: NativeChatScrollMemory
        let profile: ServerProfile

        var body: some View {
            NavigationStack {
                IOSSharedChatHostView(
                    chatStore: state.chatStore,
                    usageStore: usageStore,
                    appLock: appLock,
                    scrollMemory: scrollMemory,
                    profile: profile,
                    target: state.target,
                    isManagedByTabPool: false,
                    showsCompactNavigationChrome: true,
                    shouldKeepStreamOnDisappear: { false },
                    onOpenFullWebView: { _ in },
                    onOpenVoiceMode: {},
                    onToast: { _ in }
                )
            }
        }
    }

    private struct HostedWideIPadChatHarnessView: View {
        @ObservedObject var state: HostedChatHarnessState
        let usageStore: NativeUsageStore
        let appLock: AppLockManager
        let scrollMemory: NativeChatScrollMemory
        let profile: ServerProfile

        var body: some View {
            IOSSharedChatHostView(
                chatStore: state.chatStore,
                usageStore: usageStore,
                appLock: appLock,
                scrollMemory: scrollMemory,
                profile: profile,
                target: state.target,
                isManagedByTabPool: true,
                showsCompactNavigationChrome: false,
                shouldKeepStreamOnDisappear: { true },
                onOpenFullWebView: { _ in },
                onOpenVoiceMode: {},
                onToast: { _ in }
            )
        }
    }

    private func waitUntil(
        timeout: TimeInterval = 5.0,
        condition: @escaping @MainActor () -> Bool
    ) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        return condition()
    }

    func testSwiftUINativeChatViewFirstOpenStoreSwapAndABASwitch() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let chatA = codingTarget("ui-a", title: "UI Chat A")
        let chatB = codingTarget("ui-b", title: "UI Chat B")
        service.setHistory([
            .userPrompt(id: "ui-a-u", text: "UI prompt A", attachmentNames: []),
            .text(id: "ui-a-r", text: "UI transcript A", interim: false),
        ], forTargetID: chatA.id)
        service.setHistory([
            .userPrompt(id: "ui-b-u", text: "UI prompt B", attachmentNames: []),
            .text(id: "ui-b-r", text: "UI transcript B", interim: false),
        ], forTargetID: chatB.id)

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )
        let lockSuite = "PA446UIHarness.Native.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let scrollMemory = NativeChatScrollMemory()

        let harness = HostedChatHarnessState(
            target: chatA,
            chatStore: tabStore.resolveChatStore(for: chatA, useTabPool: false)
        )
        let host = UIHostingController(
            rootView: HostedNativeChatHarnessView(
                state: harness,
                usageStore: usageStore,
                appLock: appLock,
                scrollMemory: scrollMemory,
                profile: profile
            )
        )
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        // First open of Chat A must load its transcript and enable Send automatically via .task
        let loadedA = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("UI transcript A")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedA, "IOSSharedChatHostView first open must load transcript A")
        harness.chatStore.draftText = "Send from UI A"
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)

        // Defense-in-depth: swapping chatStore instance for the SAME target.id must re-run .task
        let freshStoreForSameTarget = NativeChatStore(service: service)
        freshStoreForSameTarget.setLocked(false)
        harness.chatStore = freshStoreForSameTarget
        let loadedFreshA = await waitUntil { [self] in
            self.transcriptTexts(in: freshStoreForSameTarget).contains("UI transcript A")
                && freshStoreForSameTarget.isConnectedStream
        }
        XCTAssertTrue(loadedFreshA, ".task(id:) keyed on store identity must open a swapped store for the same target")
        freshStoreForSameTarget.draftText = "Send after store swap"
        XCTAssertTrue(freshStoreForSameTarget.canSendCurrentDraft)

        // Switch Chat A -> Chat B -> back to Chat A
        harness.chatStore = tabStore.resolveChatStore(for: chatB, useTabPool: false)
        harness.target = chatB
        let loadedB = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("UI transcript B")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedB, "Switching to Chat B must load transcript B")
        harness.chatStore.draftText = "Send from UI B"
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)

        harness.chatStore = tabStore.resolveChatStore(for: chatA, useTabPool: false)
        harness.target = chatA
        let loadedBackA = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("UI transcript A")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedBackA, "Switching back to Chat A must load transcript A")
        harness.chatStore.draftText = "Send back on UI A"
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)
    }

    func testSwiftUIWideIPadSharedChatFirstOpenAndABASwitch() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let chatA = codingTarget("wide-ui-a", title: "Wide UI A")
        let chatB = codingTarget("wide-ui-b", title: "Wide UI B")
        service.setHistory([
            .userPrompt(id: "wua-u", text: "Wide UI prompt A", attachmentNames: []),
            .text(id: "wua-r", text: "Wide UI transcript A", interim: false),
        ], forTargetID: chatA.id)
        service.setHistory([
            .userPrompt(id: "wub-u", text: "Wide UI prompt B", attachmentNames: []),
            .text(id: "wub-r", text: "Wide UI transcript B", interim: false),
        ], forTargetID: chatB.id)

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )
        let usageStore = NativeUsageStore(service: NativeUsageClient(cookieProvider: StubCookieProvider()))
        let lockSuite = "PA446UIHarness.Wide.\(UUID().uuidString)"
        let lockDefaults = UserDefaults(suiteName: lockSuite)!
        defer { lockDefaults.removePersistentDomain(forName: lockSuite) }
        let appLock = AppLockManager(defaults: lockDefaults)
        let scrollMemory = NativeChatScrollMemory()

        _ = tabStore.openPreview(chatA)
        let harness = HostedChatHarnessState(
            target: chatA,
            chatStore: tabStore.resolveChatStore(for: chatA, useTabPool: true)
        )
        let host = UIHostingController(
            rootView: HostedWideIPadChatHarnessView(
                state: harness,
                usageStore: usageStore,
                appLock: appLock,
                scrollMemory: scrollMemory,
                profile: profile
            )
        )
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1024, height: 768))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        let loadedA = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("Wide UI transcript A")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedA, "Wide iPad shared chat first open must load transcript A")
        harness.chatStore.draftText = "Wide UI send A"
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)

        _ = tabStore.openPermanent(chatB)
        harness.chatStore = tabStore.resolveChatStore(for: chatB, useTabPool: true)
        harness.target = chatB
        let loadedB = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("Wide UI transcript B")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedB, "Wide iPad switching to Chat B must load transcript B")
        harness.chatStore.draftText = "Wide UI send B"
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)

        _ = tabStore.selectTab(id: chatA.id)
        harness.chatStore = tabStore.resolveChatStore(for: chatA, useTabPool: true)
        harness.target = chatA
        let loadedBackA = await waitUntil { [self] in
            self.transcriptTexts(in: harness.chatStore).contains("Wide UI transcript A")
                && harness.chatStore.isConnectedStream
        }
        XCTAssertTrue(loadedBackA, "Wide iPad switching back to Chat A must show transcript A")
        XCTAssertTrue(harness.chatStore.canSendCurrentDraft)
    }
    #endif

    // MARK: - 7. Info Tab & Mac Terminal Chrome Signatures (No Stale Inspector or Text Size)

    func testChatChromeSignatureTracksInfoTabFieldsAndContentChangesWhileIgnoringDraftAndStreamTicks() async throws {
        let profile = try makeProfile()
        let service = FirstOpenMockChatService()
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "info-planner",
            hostID: nil,
            title: "Info Planner",
            workspaceName: "Main"
        )
        let detail = NativeChatPlannerMetadata(
            id: "info-planner",
            workspaceId: "ws-1",
            workspaceName: "Main",
            title: "Info Planner",
            docWorkspaceId: "doc-1",
            docWorkspaceName: "Specs"
        )
        let initialSubagent = NativeChatBackgroundTaskItem.subagentSession(
            id: "sub-1",
            sessionID: "sess-1",
            title: "Worker 1",
            subtitle: "Running",
            running: true,
            hostID: nil,
            cwd: "/src",
            agentDisplayName: "Claude",
            skipPermissionsEnabled: false
        )
        service.setPlannerInfo(
            detail: detail,
            docWorkspaces: [NativeChatAttachedDocWorkspace(id: "doc-1", name: "Specs")],
            fileCount: 3,
            geminiLive: NativeChatGeminiLiveStatus(selectedForAgent: false, serverAvailable: true),
            subagents: [initialSubagent]
        )

        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            chatServiceFactory: { service },
            networkOnlineProvider: { true }
        )
        _ = tabStore.openPermanent(plannerTarget)
        let chatStore = tabStore.chatStore(for: plannerTarget.id)
        await chatStore.open(target: plannerTarget, profile: profile)
        await chatStore.refreshHeaderMetadata(profile: profile)
        try? await Task.sleep(nanoseconds: 30_000_000)

        let sigBefore = MacTabChatChromeSignature(store: chatStore)
        XCTAssertEqual(sigBefore.docWorkspaces.count, 1)
        XCTAssertEqual(sigBefore.attachedDocWorkspaceFileCount, 3)
        XCTAssertEqual(sigBefore.geminiLiveStatus, NativeChatGeminiLiveStatus(selectedForAgent: false, serverAvailable: true))
        XCTAssertEqual(sigBefore.backgroundTasks, [initialSubagent])

        var outerChanges = 0
        let cancellable = tabStore.objectWillChange.sink { _ in outerChanges += 1 }
        defer { cancellable.cancel() }

        // 1) Update docWorkspaces + file count + Gemini Live + subagent content (SAME subagent count = 1!)
        let updatedSubagent = NativeChatBackgroundTaskItem.subagentSession(
            id: "sub-1",
            sessionID: "sess-1",
            title: "Worker 1",
            subtitle: "Done",
            running: false,
            hostID: nil,
            cwd: "/src",
            agentDisplayName: "Claude",
            skipPermissionsEnabled: false
        )
        service.setPlannerInfo(
            detail: detail,
            docWorkspaces: [
                NativeChatAttachedDocWorkspace(id: "doc-1", name: "Specs"),
                NativeChatAttachedDocWorkspace(id: "doc-2", name: "Design Docs"),
            ],
            fileCount: 7,
            geminiLive: NativeChatGeminiLiveStatus(selectedForAgent: true, serverAvailable: true),
            subagents: [updatedSubagent]
        )
        await chatStore.refreshHeaderMetadata(profile: profile)
        try? await Task.sleep(nanoseconds: 30_000_000)

        let sigAfterInfo = MacTabChatChromeSignature(store: chatStore)
        XCTAssertNotEqual(sigBefore, sigAfterInfo)
        XCTAssertEqual(sigAfterInfo.docWorkspaces.count, 2)
        XCTAssertEqual(sigAfterInfo.attachedDocWorkspaceFileCount, 7)
        XCTAssertTrue(sigAfterInfo.geminiLiveStatus.isConfigured)
        XCTAssertEqual(sigAfterInfo.backgroundTasks, [updatedSubagent])
        XCTAssertGreaterThan(outerChanges, 0, "Info tab updates must trigger MacSessionTabStore.objectWillChange")

        // 2) Coding session touchedFiles content change (even when count stays identical) must update signature
        let codingT = codingTarget("info-coding", title: "Info Coding")
        service.setHistory([
            .toolUse(id: "t1", name: "Edit", summary: "Edit a.swift", filePath: "Sources/A.swift", inputPreview: nil),
        ], forTargetID: codingT.id)
        _ = tabStore.openPermanent(codingT)
        let codingStore = tabStore.chatStore(for: codingT.id)
        await codingStore.open(target: codingT, profile: profile)
        try? await Task.sleep(nanoseconds: 30_000_000)
        let sigCodingA = MacTabChatChromeSignature(store: codingStore)
        XCTAssertEqual(sigCodingA.touchedFiles, ["Sources/A.swift"])

        // Reload with same count (1) but a DIFFERENT touched file path
        service.setHistory([
            .toolUse(id: "t2", name: "Edit", summary: "Edit b.swift", filePath: "Sources/B.swift", inputPreview: nil),
        ], forTargetID: codingT.id)
        let changesBeforeFileSwap = outerChanges
        await codingStore.open(target: codingT, profile: profile)
        try? await Task.sleep(nanoseconds: 30_000_000)
        let sigCodingB = MacTabChatChromeSignature(store: codingStore)
        XCTAssertEqual(sigCodingB.touchedFiles, ["Sources/B.swift"])
        XCTAssertNotEqual(sigCodingA, sigCodingB, "Same-count touchedFiles content change must change signature")
        XCTAssertGreaterThan(outerChanges, changesBeforeFileSwap)

        // 3) High-frequency streaming deltas & draft edits must NOT spam outer chrome redraws
        // Prime one assistant message and enter streaming (`isStreaming == true`) once so
        // subsequent high-frequency token deltas and draft edits keep chrome signature constant.
        service.socket(forSessionID: "info-coding")?.onFrame?(.agentEvent(seq: 1, event: .text(id: "stream-1", text: "Hello", interim: false)))
        service.socket(forSessionID: "info-coding")?.onFrame?(.agentEvent(seq: 2, event: .textDelta(id: "stream-1", text: " world")))
        try? await Task.sleep(nanoseconds: 40_000_000)
        let changesBeforeStream = outerChanges

        for i in 0..<20 {
            service.socket(forSessionID: "info-coding")?.onFrame?(.agentEvent(seq: i + 3, event: .textDelta(id: "stream-1", text: " tok\(i)")))
            codingStore.draftText = "Draft \(i)"
        }
        try? await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(
            outerChanges,
            changesBeforeStream,
            "Streaming text deltas and draft keystrokes must NOT re-render outer chrome"
        )
    }

    func testTerminalChromeSignatureTracksColsAndRowsResizeWhileIgnoringPTYOutputTicks() async throws {
        let profile = try makeProfile()
        let termService = ResizeMockTerminalService()
        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            terminalServiceFactory: { termService },
            networkOnlineProvider: { true }
        )

        let termTarget = FastPathTargetSelection.terminalSession(
            sessionID: "term-1",
            hostID: nil,
            title: "Shell",
            agentDisplayName: "Shell",
            cwd: "/src",
            isLive: true
        )
        _ = tabStore.openPermanent(termTarget)
        let termStore = tabStore.terminalStore(for: termTarget.id)
        termStore.attach(profile: profile, sessionID: "term-1", hostID: nil, title: "Shell")
        try? await Task.sleep(nanoseconds: 25_000_000)
        termService.emit(.attached(
            session: NativeTerminalSessionInfo(id: "term-1", title: "Shell", cols: 80, rows: 24),
            replayData: "",
            fromSeq: 0,
            toSeq: 0,
            truncated: false
        ))
        try? await Task.sleep(nanoseconds: 30_000_000)

        let sig80x24 = MacTabTerminalChromeSignature(store: termStore)
        XCTAssertEqual(sig80x24.cols, 80)
        XCTAssertEqual(sig80x24.rows, 24)

        var outerChanges = 0
        let cancellable = tabStore.objectWillChange.sink { _ in outerChanges += 1 }
        defer { cancellable.cancel() }

        // Resizing the terminal viewport must update MacTabTerminalChromeSignature (cols & rows)
        // and fire MacSessionTabStore.objectWillChange so Mac's "Text Size (cols×rows)" stays fresh.
        termStore.updateViewportGridSize(TerminalGridSize(cols: 132, rows: 40))
        try? await Task.sleep(nanoseconds: 30_000_000)

        let sig132x40 = MacTabTerminalChromeSignature(store: termStore)
        XCTAssertEqual(sig132x40.cols, 132)
        XCTAssertEqual(sig132x40.rows, 40)
        XCTAssertNotEqual(sig80x24, sig132x40)
        XCTAssertGreaterThan(outerChanges, 0, "Terminal cols/rows resize must emit MacSessionTabStore.objectWillChange")

        // High-frequency PTY output (bufferRevision changes without cols/rows change) must NOT redraw outer chrome
        let changesBeforeOutput = outerChanges
        for seq in 1...15 {
            termService.emit(.output(sessionID: "term-1", seq: seq, data: "line \(seq)\r\n"))
        }
        try? await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(
            outerChanges,
            changesBeforeOutput,
            "High-frequency PTY output must NOT trigger outer shell/menu redraws"
        )
    }
}
