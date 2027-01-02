import Foundation
@testable import PocketAgentCore
import XCTest

private final class StubMacStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    func sendPrompt(text: String, attachmentIDs: [String]) async throws {}
    func sendInterrupt() async throws {}
    func close() {}
}

private final class StubMacChatService: NativeChatService, @unchecked Sendable {
    var historyEvents: [NativeChatEvent] = []
    var resolvePlannerError: Error?
    var resolveSessionError: Error?
    var socket = StubMacStructuredSocket()

    func fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async throws -> [NativeChatEvent] {
        historyEvents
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
    ) async throws {}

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
    ) async throws {
        if let err = resolvePlannerError {
            throw err
        }
    }

    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}

    func resolveSessionPermission(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        requestID: String,
        choice: NativeChatApprovalChoice
    ) async throws {
        if let err = resolveSessionError {
            throw err
        }
    }

    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        onFrame(.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: []))
        return socket
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        "att_stub000000000001"
    }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
}

private final class StubMacFleetService: NativeFleetService, @unchecked Sendable {
    var result: Result<NativeFleetSnapshot, Error> = .success(NativeFleetSnapshot())

    func fetchHomeSnapshot(
        profile: ServerProfile,
        selectedHostID: String?
    ) async throws -> NativeFleetSnapshot {
        try result.get()
    }

    func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String?,
        conversationID: String?
    ) async throws -> Bool {
        pinned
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
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> FleetReattachSessionResult {
        throw NativeFleetError.notConfigured
    }

    func resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        .resolved(approvalID: item.approvalID ?? "a1", decision: allow ? .allow : .deny)
    }
}

final class MacFastPathTests: XCTestCase {
    private static func makeProfile(
        url: String = "https://hub.example.com",
        name: String = "Home Hub",
        kind: ServerKind = .hub
    ) throws -> ServerProfile {
        try ServerProfile(name: name, urlString: url, kind: kind)
    }

    private static func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suite = "com.shifamily.pocketagent.tests.macfastpath.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        return (defaults, suite)
    }

    // MARK: - Window Launch Routing Policy

    func testShouldStartInWebViewForRootVsDeepRoutesAndBreakouts() throws {
        let profile = try Self.makeProfile(url: "https://hub.example.com")

        XCTAssertFalse(MacFastPathPolicy.shouldStartInWebView(launchRequest: nil, profile: profile))
        XCTAssertFalse(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com", isBreakout: false),
            profile: profile
        ))
        XCTAssertFalse(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/", isBreakout: false),
            profile: profile
        ))
        XCTAssertFalse(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/#/", isBreakout: false),
            profile: profile
        ))

        XCTAssertTrue(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com", isBreakout: true),
            profile: profile
        ))
        XCTAssertTrue(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/#/s/sess-1", isBreakout: false),
            profile: profile
        ))
        XCTAssertTrue(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/#/h/mbp/planner/c-1", isBreakout: false),
            profile: profile
        ))
        XCTAssertTrue(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/code/workspace", isBreakout: false),
            profile: profile
        ))
        XCTAssertTrue(MacFastPathPolicy.shouldStartInWebView(
            launchRequest: WindowLaunchRequest(urlString: "https://hub.example.com/?tab=agents", isBreakout: false),
            profile: profile
        ))
    }

    // MARK: - Window Title, Load Error Suppression & Unauthorized Reload

    func testEffectiveNativeWindowTitleRedactsWhenLocked() {
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: "dev01",
            title: "Secret Production Fix",
            agentDisplayName: "Claude Code",
            cwd: "/srv/prod",
            isLive: true
        )

        let locked = MacFastPathPolicy.effectiveNativeWindowTitle(
            profileName: "Prod Hub",
            selectedTarget: target,
            isLocked: true
        )
        XCTAssertEqual(locked, .defaultTitle)

        let unlockedTarget = MacFastPathPolicy.effectiveNativeWindowTitle(
            profileName: "Prod Hub",
            selectedTarget: target,
            isLocked: false
        )
        XCTAssertEqual(unlockedTarget.title, "Secret Production Fix")
        XCTAssertEqual(unlockedTarget.subtitle, "prod")

        let unlockedHome = MacFastPathPolicy.effectiveNativeWindowTitle(
            profileName: "Prod Hub",
            selectedTarget: nil,
            isLocked: false
        )
        XCTAssertEqual(unlockedHome.title, "Prod Hub")
        XCTAssertNil(unlockedHome.subtitle)
    }

    func testWebLoadErrorAndUnauthorizedReloadPolicies() {
        XCTAssertFalse(MacFastPathPolicy.shouldShowWebLoadError(isHiddenForFastPath: true, isLocked: false, error: "Offline"))
        XCTAssertFalse(MacFastPathPolicy.shouldShowWebLoadError(isHiddenForFastPath: false, isLocked: true, error: "Offline"))
        XCTAssertFalse(MacFastPathPolicy.shouldShowWebLoadError(isHiddenForFastPath: false, isLocked: false, error: nil))
        XCTAssertFalse(MacFastPathPolicy.shouldShowWebLoadError(isHiddenForFastPath: false, isLocked: false, error: "   "))
        XCTAssertTrue(MacFastPathPolicy.shouldShowWebLoadError(isHiddenForFastPath: false, isLocked: false, error: "Timed out"))

        XCTAssertTrue(MacFastPathPolicy.shouldReloadWebViewOnUnauthorized(
            wasAuthenticated: true, warmupState: .ready, isLocked: false
        ))
        XCTAssertFalse(MacFastPathPolicy.shouldReloadWebViewOnUnauthorized(
            wasAuthenticated: false, warmupState: .ready, isLocked: false
        ))
        XCTAssertFalse(MacFastPathPolicy.shouldReloadWebViewOnUnauthorized(
            wasAuthenticated: true, warmupState: .warming, isLocked: false
        ))
        XCTAssertFalse(MacFastPathPolicy.shouldReloadWebViewOnUnauthorized(
            wasAuthenticated: true, warmupState: .ready, isLocked: true
        ))
    }

    func testHandoffReasonLabels() {
        XCTAssertEqual(MacFastPathPolicy.handoffReasonLabel(.fullWebView), "Full Web")
        XCTAssertEqual(MacFastPathPolicy.handoffReasonLabel(.terminal), "Terminal (Web)")
        XCTAssertEqual(MacFastPathPolicy.handoffReasonLabel(.notes), "Notes (Web)")
        XCTAssertEqual(MacFastPathPolicy.handoffReasonLabel(.compose), "New Session (Web)")
    }

    // MARK: - Ask Agent Pre-Fill Resolution (Never Auto-Sends)

    func testResolveAskAgentTargetMatchesActiveBackgroundAndFallsBack() {
        let structuredSession = FleetSessionItem(
            sessionID: "s-1",
            hostID: "h1",
            title: "Refactor",
            agent: "claude",
            agentDisplayName: "Claude",
            cwd: "/repo",
            workspaceLabel: "repo",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: false
        )
        let terminalSession = FleetSessionItem(
            sessionID: "s-term",
            hostID: "h1",
            title: "zsh",
            agent: "shell",
            agentDisplayName: "Shell",
            cwd: "/repo",
            workspaceLabel: "repo",
            transport: .terminal,
            status: "running",
            isLive: true,
            isBusy: false
        )
        let planner = FleetPlannerChatItem(
            chatID: "p-1",
            hostID: "h1",
            workspaceName: "Default",
            title: "Planner"
        )
        let activeCoding = structuredSession.nativeChatTarget!

        let samePayload = DiffViewerAskAgentPayload(
            sessionId: "s-1",
            hostId: "h1",
            kind: .session,
            filePath: "main.swift",
            lineNumber: 12,
            promptText: "Check main.swift:12"
        )
        XCTAssertEqual(
            MacFastPathPolicy.resolveAskAgentTarget(
                payload: samePayload,
                activeTarget: activeCoding,
                sessions: [structuredSession, terminalSession],
                plannerChats: [planner],
                isLocked: false
            ),
            .appendToActive
        )

        // Locked always refuses and falls back.
        XCTAssertEqual(
            MacFastPathPolicy.resolveAskAgentTarget(
                payload: samePayload,
                activeTarget: activeCoding,
                sessions: [structuredSession],
                plannerChats: [planner],
                isLocked: true
            ),
            .fallbackCopyOrWeb
        )

        // Background structured session resolves to prefillAndSelect.
        XCTAssertEqual(
            MacFastPathPolicy.resolveAskAgentTarget(
                payload: samePayload,
                activeTarget: planner.nativeChatTarget,
                sessions: [structuredSession, terminalSession],
                plannerChats: [planner],
                isLocked: false
            ),
            .prefillAndSelect(activeCoding)
        )

        // Background planner chat resolves to prefillAndSelect.
        let plannerPayload = DiffViewerAskAgentPayload(
            sessionId: "p-1",
            hostId: "h1",
            kind: .plannerChat,
            filePath: "spec.md",
            lineNumber: 4,
            promptText: "Check spec.md:4"
        )
        XCTAssertEqual(
            MacFastPathPolicy.resolveAskAgentTarget(
                payload: plannerPayload,
                activeTarget: activeCoding,
                sessions: [structuredSession],
                plannerChats: [planner],
                isLocked: false
            ),
            .prefillAndSelect(planner.nativeChatTarget)
        )

        // Terminal session cannot be pre-filled in NativeChatView.
        let termPayload = DiffViewerAskAgentPayload(
            sessionId: "s-term",
            hostId: "h1",
            kind: .session,
            filePath: "a.sh",
            lineNumber: 1,
            promptText: "Check a.sh:1"
        )
        XCTAssertEqual(
            MacFastPathPolicy.resolveAskAgentTarget(
                payload: termPayload,
                activeTarget: activeCoding,
                sessions: [structuredSession, terminalSession],
                plannerChats: [planner],
                isLocked: false
            ),
            .fallbackCopyOrWeb
        )
    }

    // MARK: - 401 Handoff, Auto-Return & Default-OFF Toggle

    @MainActor
    func testFastPathDefaultsOffAnd401HandsOffThenReturnsOnAuth() async throws {
        let (defaults, suite) = Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let router = FastPathRouter(defaults: defaults)
        XCTAssertFalse(router.isFastPathEnabled)
        XCTAssertEqual(router.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(router.canReturnToNativeHome)

        router.setFastPathEnabled(true)
        XCTAssertTrue(router.shouldShowNativeSurface)
        XCTAssertFalse(router.shouldMountWebView)

        let fleetService = StubMacFleetService()
        fleetService.result = .failure(NativeFleetError.unauthorized)
        let homeStore = NativeHomeStore(service: fleetService)
        homeStore.onUnauthorized = {
            router.handleUnauthorizedHandoff()
        }

        let profile = try Self.makeProfile()
        await homeStore.refresh(for: profile)

        XCTAssertTrue(homeStore.requiresWebLogin)
        XCTAssertEqual(router.activeSurface, .webView(.authRequired))
        XCTAssertTrue(router.shouldMountWebView)
        XCTAssertFalse(router.canReturnToNativeHome)

        // Authentication succeeds -> automatically returns to Native Home.
        router.handleAuthenticatedChanged(true)
        XCTAssertTrue(router.shouldShowNativeSurface)
        XCTAssertEqual(router.activeSurface, .native)
    }

    // MARK: - Approval 409 / Questions -> Full Web Handoff

    @MainActor
    func testPlannerAndCodingApproval409HandsOffToFullWeb() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let service = StubMacChatService()
        let store = NativeChatStore(service: service)
        var handoffRoutes: [String] = []
        store.onRequiresFullView = { handoffRoutes.append($0) }

        // 1. Planner chat HTTP 409 (mapped to .busy on SSE) -> Full Web & isStreaming reset.
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-409",
            hostID: nil,
            title: "Planner",
            workspaceName: "Default"
        )
        await store.open(target: plannerTarget, profile: profile)
        store.applyEvent(.permissionRequest(NativeChatApprovalRequest(
            id: "appr-1",
            toolName: "run_cmd",
            title: "Run command"
        )), source: .activeTurn)
        service.resolvePlannerError = NativeChatError.busy("Conflict")

        let plannerOK = await store.resolveApproval(
            approvalID: "appr-1",
            choice: .allowOnce,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertFalse(plannerOK)
        XCTAssertFalse(store.isStreaming)
        XCTAssertEqual(handoffRoutes.last, "#/planner/chat-409")

        // 2. Coding session HTTP 409 (.busy) -> Full Web.
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-409",
            hostID: "mbp",
            title: "Coding",
            agentDisplayName: "Claude",
            cwd: "/src",
            isLive: true
        )
        await store.open(target: codingTarget, profile: profile)
        store.applyEvent(.permissionRequest(NativeChatApprovalRequest(
            id: "perm-1",
            toolName: "Bash",
            title: "Run tests"
        )), source: .structuredWS)
        service.resolveSessionError = NativeChatError.busy("Conflict")

        let codingOK = await store.resolveApproval(
            approvalID: "perm-1",
            choice: .allowOnce,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertFalse(codingOK)
        XCTAssertEqual(handoffRoutes.last, "#/h/mbp/s/sess-409")
    }

    // MARK: - Strictly Memory-Only Wipes (Lock, Logout, Server Switch, Deletion)

    @MainActor
    func testMemoryOnlyWipesAcrossLockLogoutSwitchAndDelete() async throws {
        let profile = try Self.makeProfile()
        let fleetService = StubMacFleetService()
        fleetService.result = .success(NativeFleetSnapshot(
            hosts: [FleetHostItem(id: "mbp", label: "MBP", online: true)],
            selectedHostID: "mbp",
            sessions: [FleetSessionItem(
                sessionID: "s-1",
                hostID: "mbp",
                title: "Build Mac",
                agent: "claude",
                agentDisplayName: "Claude",
                cwd: "/repo",
                workspaceLabel: "repo",
                transport: .structured,
                status: "running",
                isLive: true,
                isBusy: false
            )]
        ))
        let homeStore = NativeHomeStore(service: fleetService)
        let chatService = StubMacChatService()
        let queueStore = NativePromptQueueStore()
        let chatStore = NativeChatStore(service: chatService, promptQueueStore: queueStore)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: "mbp",
            title: "Build Mac",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        func seed() async throws {
            await homeStore.refresh(for: profile)
            await chatStore.open(target: target, profile: profile)
            chatStore.applyEvent(.userPrompt(id: "u-img", text: "", attachmentNames: [], hasImage: true), source: .history)
            chatStore.draftText = "unsent secret draft"
            if let key = chatStore.activeSessionKey {
                _ = try queueStore.enqueueSessionLocalFollowUp("queued secret", for: key)
            }
            XCTAssertFalse(homeStore.sessions.isEmpty)
            XCTAssertTrue(chatStore.promptHasImageIDs.contains("msg:u-img"))
            XCTAssertEqual(queueStore.draftCount, 1)
            if let key = chatStore.activeSessionKey {
                XCTAssertEqual(queueStore.queuedCount(for: key), 1)
            }
        }

        func assertWiped() {
            let key = NativePromptSessionKey(profileID: profile.id, targetID: target.id)
            XCTAssertTrue(homeStore.sessions.isEmpty)
            XCTAssertTrue(homeStore.hosts.isEmpty)
            XCTAssertTrue(chatStore.timeline.isEmpty)
            XCTAssertTrue(chatStore.promptHasImageIDs.isEmpty)
            XCTAssertTrue(chatStore.draftText.isEmpty)
            XCTAssertEqual(queueStore.draftCount, 0)
            XCTAssertEqual(queueStore.queuedCount(for: key), 0)
        }

        // App Lock
        try await seed()
        homeStore.setLocked(true)
        chatStore.setLocked(true)
        assertWiped()
        homeStore.setLocked(false)
        chatStore.setLocked(false)

        // Logout
        try await seed()
        homeStore.setAuthenticated(false)
        chatStore.setAuthenticated(false)
        assertWiped()
        homeStore.setAuthenticated(true)
        chatStore.setAuthenticated(true)

        // Server switch
        try await seed()
        homeStore.handleServerSwitched()
        chatStore.handleServerSwitched()
        assertWiped()

        // Server deletion
        try await seed()
        homeStore.handleServerDeleted()
        chatStore.handleServerDeleted()
        assertWiped()
    }
}
