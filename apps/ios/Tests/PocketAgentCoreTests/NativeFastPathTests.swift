import Foundation
import XCTest
@testable import PocketAgentCore

// MARK: - Test Doubles

private final class MockFastPathHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    var recordedRequests: [URLRequest] = []
    var dataHandler: (@Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse))?
    var sseHandler: (@Sendable (URLRequest, OriginGuard, @Sendable (String) -> Bool) async throws -> HTTPURLResponse)?

    private func recordAndGetDataHandler(_ request: URLRequest) -> (@Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse))? {
        lock.withLock {
            recordedRequests.append(request)
            return dataHandler
        }
    }

    private func recordAndGetSSEHandler(_ request: URLRequest) -> (@Sendable (URLRequest, OriginGuard, @Sendable (String) -> Bool) async throws -> HTTPURLResponse)? {
        lock.withLock {
            recordedRequests.append(request)
            return sseHandler
        }
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        guard let handler = recordAndGetDataHandler(request) else {
            throw HeadlessClientError.networkUnavailable("No mock data handler configured.")
        }
        return try await handler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        guard let handler = recordAndGetSSEHandler(request) else {
            throw HeadlessClientError.networkUnavailable("No mock SSE handler configured.")
        }
        return try await handler(request, originGuard, onLine)
    }

    func paths() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return recordedRequests.compactMap { $0.url?.path }
    }
}

private struct MockFastPathCookieProvider: SessionCookieProvider, Sendable {
    let header: String?

    func cookieHeader(for url: URL) async -> String? {
        header
    }
}

private final class DetectedServerKindRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(UUID, ServerKind)] = []

    func record(profileID: UUID, kind: ServerKind) {
        lock.withLock {
            entries.append((profileID, kind))
        }
    }

    func snapshot() -> [(UUID, ServerKind)] {
        lock.withLock { entries }
    }
}

private final class MockStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    private let lock = NSLock()
    var sentPrompts: [(text: String, attachments: [String])] = []
    var interruptCount = 0
    var closed = false

    private func recordPrompt(text: String, attachmentIDs: [String]) {
        lock.withLock {
            sentPrompts.append((text, attachmentIDs))
        }
    }

    private func recordInterrupt() {
        lock.withLock {
            interruptCount += 1
        }
    }

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {
        recordPrompt(text: text, attachmentIDs: attachmentIDs)
    }

    func sendInterrupt() async throws {
        recordInterrupt()
    }

    func close() {
        lock.withLock {
            closed = true
        }
    }
}

private final class MockNativeChatService: NativeChatService, @unchecked Sendable {
    var historyResult: Result<[NativeChatEvent], Error> = .success([])
    var sendEvents: [NativeChatEvent] = []
    var approvalEvents: [NativeChatEvent] = []
    var resolveSessionPermissionError: Error?
    var resolvedApprovals: [(id: String, choice: NativeChatApprovalChoice)] = []
    var mockSocket = MockStructuredSocket()

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        try historyResult.get()
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        // Stay suspended until cancelled like a real long-lived SSE observer.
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
        for event in sendEvents {
            onEvent(event)
        }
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
    ) async throws {
        resolvedApprovals.append((approvalID, choice))
        for event in approvalEvents {
            onEvent(event)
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
        if let err = resolveSessionPermissionError {
            throw err
        }
        resolvedApprovals.append((requestID, choice))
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
        return mockSocket
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        "att_mock1234567890ab"
    }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
}

// MARK: - Tests

final class NativeFastPathTests: XCTestCase {
    private static func makeHTTPResponse(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    /// Polls for a condition instead of sleeping a fixed time: the test runner coalesces
    /// timers, so a 15 ms backoff has been measured waking after more than 80 ms.
    @MainActor
    private static func waitUntil(
        timeout: TimeInterval = 5,
        _ condition: @MainActor () -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    private static func makeProfile(url: String = "https://hub.example.com", kind: ServerKind = .hub) throws -> ServerProfile {
        try ServerProfile(name: "Test Server", urlString: url, kind: kind)
    }

    // MARK: 1. FastPathRouter & AppLockPolicy

    @MainActor
    func testFastPathRouterOptInToggleDeferredPrewarmAndAppLockGating() {
        let suiteName = "com.shifamily.pocketagent.fastpath.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(defaults: defaults)
        // Opt-in: off by default.
        XCTAssertFalse(router.isFastPathEnabled)
        XCTAssertFalse(router.shouldShowNativeSurface)
        XCTAssertTrue(router.shouldMountWebView)

        // Enable opt-in mode.
        router.setFastPathEnabled(true)
        XCTAssertTrue(router.isFastPathEnabled)
        XCTAssertTrue(router.shouldShowNativeSurface)
        // Before deferred prewarm begins, WebView is NOT mounted on frame 0!
        XCTAssertFalse(router.shouldMountWebView)
        XCTAssertEqual(router.warmupState, .idle)

        // Deferred prewarm after first SwiftUI frame renders.
        router.beginDeferredWebViewPrewarm(hasActiveProfile: true)
        XCTAssertEqual(router.warmupState, .warming)
        XCTAssertTrue(router.shouldMountWebView)
        XCTAssertTrue(router.isPrewarmingOffscreen)

        router.markWebViewReady()
        XCTAssertEqual(router.warmupState, .ready)

        // Handoff to WebView for terminal, then return to Native Home.
        router.handoffToWebView(reason: .terminal)
        XCTAssertFalse(router.shouldShowNativeSurface)
        XCTAssertTrue(router.canReturnToNativeHome)
        router.returnToNativeHome()
        XCTAssertTrue(router.shouldShowNativeSurface)

        // App Lock clears selection, hides native surface, and blocks new selections.
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: "dev01",
            title: "Plan",
            workspaceName: "Default"
        )
        router.selectNativeTarget(target)
        XCTAssertEqual(router.selectedTarget, target)

        router.setLocked(true)
        XCTAssertNil(router.selectedTarget)
        XCTAssertFalse(router.shouldShowNativeSurface)
        XCTAssertFalse(AppLockPolicy.allowsFastPathPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsFastPathNetworkActivity(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsFastPathApprovalDecision(isLocked: true))
        router.selectNativeTarget(target)
        XCTAssertNil(router.selectedTarget)

        // Unlock restores native home surface (without resurrecting cleared selection).
        router.setLocked(false)
        XCTAssertTrue(router.shouldShowNativeSurface)
        XCTAssertNil(router.selectedTarget)

        // 401 handoff transitions to WebView login and returns automatically on auth.
        router.handleUnauthorizedHandoff()
        XCTAssertEqual(router.activeSurface, .webView(.authRequired))
        XCTAssertFalse(router.canReturnToNativeHome)
        router.handleAuthenticatedChanged(true)
        XCTAssertEqual(router.activeSurface, .native)

        // Verify ONLY the boolean flag is persisted in UserDefaults (no chat/session data).
        let persisted = defaults.dictionaryRepresentation()
        XCTAssertEqual(persisted[FastPathRouter.enabledPreferenceKey] as? Bool, true)
    }

    func testFastPathTargetRoutesAndDiffViewerRequests() {
        let coding = FastPathTargetSelection.codingSession(
            sessionID: "sess-42",
            hostID: "homesrv",
            title: "Fix build",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )
        XCTAssertEqual(coding.fullWebHashRoute, "#/h/homesrv/s/sess-42")
        XCTAssertEqual(coding.diffViewerRequest?.sessionId, "sess-42")
        XCTAssertEqual(coding.diffViewerRequest?.hostId, "homesrv")
        XCTAssertEqual(coding.diffViewerRequest?.kind, .session)
        XCTAssertEqual(coding.diffViewerRequest?.initialTab, .diff)

        let planner = FastPathTargetSelection.plannerChat(
            chatID: "p-9",
            hostID: nil,
            title: "Sprint",
            workspaceName: "Pocket Agent"
        )
        XCTAssertEqual(planner.fullWebHashRoute, "#/planner/p-9")
        XCTAssertEqual(planner.diffViewerRequest?.kind, .plannerChat)
        XCTAssertEqual(planner.diffViewerRequest?.initialTab, .artifacts)
    }

    // MARK: 2. NativeFleetClient JSON Parsing, Hub Prefixing & 401 Handoff

    func testNativeFleetClientHubPrefixingAndJSONParsing() async throws {
        let profile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            let path = url.path
            let json: String
            switch path {
            case "/api/hub/hosts":
                json = """
                {
                  "hosts": [
                    {
                      "id": "dev-linux",
                      "label": "Dev Linux",
                      "baseUrl": "http://10.0.0.5:8787",
                      "enabled": true,
                      "isDefault": true,
                      "status": { "online": true, "version": "1.9.0", "error": null }
                    },
                    {
                      "id": "mbp-build",
                      "label": "MacBook Pro",
                      "baseUrl": "http://10.0.0.9:8787",
                      "enabled": true,
                      "isDefault": false,
                      "status": { "online": false, "version": null, "error": "Timeout" }
                    }
                  ]
                }
                """
            case "/api/hub/agents/summary":
                json = """
                {
                  "hosts": [
                    {
                      "hostId": "dev-linux",
                      "label": "Dev Linux",
                      "online": true,
                      "status": "ok",
                      "summary": { "running": 2, "needYou": 1, "unread": 0, "queued": 0 }
                    }
                  ]
                }
                """
            case "/h/dev-linux/api/projects":
                json = """
                {
                  "host": { "id": "h1", "name": "dev-linux", "version": "1.9.0", "online": true },
                  "projects": [
                    {
                      "cwd": "/src/pocket",
                      "name": "pocket",
                      "workspaceLabel": "~/src/pocket",
                      "isGitRepo": true,
                      "gitBranch": "epic/pa-360",
                      "gitStatus": "dirty",
                      "hidden": false,
                      "isWorkspace": true,
                      "chats": [
                        {
                          "id": "sess-1",
                          "sessionId": "sess-1",
                          "conversationId": "conv-1",
                          "title": "PA-361 Fast Path",
                          "agent": "claude",
                          "agentDisplayName": "Claude Code",
                          "transport": "structured",
                          "status": "running",
                          "live": true,
                          "updatedAt": 1700000000000,
                          "pinned": true
                        }
                      ],
                      "worktrees": []
                    }
                  ],
                  "shells": [
                    {
                      "id": "sh-1",
                      "sessionId": "sh-1",
                      "title": "zsh",
                      "agent": "shell",
                      "agentDisplayName": "Shell",
                      "transport": "terminal",
                      "status": "running",
                      "live": true,
                      "cwd": "/src/pocket",
                      "cwdLabel": "~/src/pocket",
                      "adopted": false,
                      "updatedAt": 1700000000001
                    }
                  ]
                }
                """
            case "/h/dev-linux/api/sessions":
                json = """
                {
                  "sessions": [
                    {
                      "id": "sess-1",
                      "title": "PA-361 Fast Path",
                      "agent": "claude",
                      "agentDisplayName": "Claude Code",
                      "cwd": "/src/pocket",
                      "workspaceLabel": "~/src/pocket",
                      "status": "running",
                      "transport": "structured",
                      "agentSessionId": "conv-1",
                      "busy": true,
                      "pendingApprovalsCount": 1,
                      "pendingApprovalId": "perm-101",
                      "unread": false,
                      "skipPermissionsEnabled": false,
                      "model": "Opus 4.6",
                      "adopted": false,
                      "lastActivityAt": 1700000000000
                    }
                  ]
                }
                """
            case "/h/dev-linux/api/planner/chats":
                json = """
                {
                  "chats": [
                    {
                      "id": "chat-7",
                      "workspaceId": "ws-default",
                      "workspaceName": "Pocket Agent",
                      "title": "Morning Triage",
                      "busy": false,
                      "awaitingApproval": true,
                      "pendingApprovalId": "ap-77",
                      "unread": true,
                      "pinned": true,
                      "skipToolApprovalsEnabled": false,
                      "lastActivityAt": 1700000000500
                    }
                  ]
                }
                """
            case "/h/dev-linux/api/notes/vaults":
                json = """
                { "vaults": [{ "id": "v1", "name": "Engineering Wiki", "pinned": false }] }
                """
            default:
                return (Data("{}".utf8), Self.makeHTTPResponse(url: url, status: 404))
            }
            return (Data(json.utf8), Self.makeHTTPResponse(url: url, status: 200))
        }

        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_hub_sid=test-cookie")
        )
        let snapshot = try await client.fetchHomeSnapshot(profile: profile, selectedHostID: nil)

        // Verify Hub `/h/<hostId>/` prefixing was applied.
        let paths = transport.paths()
        XCTAssertTrue(paths.contains("/api/hub/hosts"))
        XCTAssertTrue(paths.contains("/h/dev-linux/api/projects"))
        XCTAssertTrue(paths.contains("/h/dev-linux/api/sessions"))
        XCTAssertTrue(paths.contains("/h/dev-linux/api/planner/chats"))
        XCTAssertTrue(paths.contains("/h/dev-linux/api/notes/vaults"))

        XCTAssertEqual(snapshot.hosts.count, 2)
        XCTAssertEqual(snapshot.selectedHostID, "dev-linux")
        XCTAssertTrue(snapshot.hosts[0].online)
        XCTAssertFalse(snapshot.hosts[1].online)
        XCTAssertEqual(snapshot.hosts[0].runningCount, 2)

        XCTAssertEqual(snapshot.sessions.count, 1)
        XCTAssertTrue(snapshot.sessions[0].pinned, "Pin state from /api/projects merges onto /api/sessions")
        XCTAssertEqual(snapshot.sessions[0].hashRoute, "#/h/dev-linux/s/sess-1")
        XCTAssertEqual(snapshot.shells.count, 1)
        XCTAssertTrue(snapshot.shells[0].isTerminal)

        XCTAssertEqual(snapshot.plannerChats.count, 1)
        XCTAssertEqual(snapshot.plannerChats[0].displayTitle, "Morning Triage")
        XCTAssertEqual(snapshot.plannerChats[0].hashRoute, "#/h/dev-linux/planner/chat-7")

        XCTAssertEqual(snapshot.pendingApprovals.count, 2)
        XCTAssertEqual(snapshot.projects.count, 1)
        XCTAssertEqual(snapshot.projects[0].gitBranch, "epic/pa-360")
        XCTAssertEqual(snapshot.vaults.count, 1)
        XCTAssertEqual(snapshot.vaults[0].hashRoute, "#/h/dev-linux/notes/v1")
    }

    @MainActor
    func testNativeFleet401TriggersUnauthorizedHandoffAndClearsHomeStore() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            (Data("{\"error\":{\"code\":\"unauthorized\"}}".utf8), Self.makeHTTPResponse(url: request.url!, status: 401))
        }
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=expired")
        )
        let store = NativeHomeStore(service: client)
        var didTriggerUnauthorized = false
        store.onUnauthorized = { didTriggerUnauthorized = true }

        await store.refresh(for: profile)

        XCTAssertTrue(didTriggerUnauthorized)
        XCTAssertTrue(store.requiresWebLogin)
        XCTAssertTrue(store.sessions.isEmpty)
        XCTAssertTrue(store.plannerChats.isEmpty)
    }

    @MainActor
    func testNativeFleetClientSelfHealsUnknownToHubOn200AndLoadsHosts() async throws {
        let serverStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let unknownHub = try serverStore.add(
            name: "Home Hub",
            urlString: "https://hub.example.com",
            kind: .unknown
        )
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            let json: String
            switch url.path {
            case "/api/hub/hosts":
                json = """
                {
                  "hosts": [
                    { "id": "agent-01", "label": "Agent 01", "enabled": true, "isDefault": true, "status": { "online": true, "version": "1.9.0" } },
                    { "id": "mbp", "label": "MacBook Pro", "enabled": true, "isDefault": false, "status": { "online": true, "version": "1.9.0" } }
                  ]
                }
                """
            case "/api/hub/agents/summary":
                json = """
                {
                  "hosts": [
                    { "hostId": "agent-01", "label": "Agent 01", "online": true, "summary": { "running": 2, "needYou": 0 } },
                    { "hostId": "mbp", "label": "MacBook Pro", "online": true, "summary": { "running": 1, "needYou": 1 } }
                  ]
                }
                """
            case "/h/agent-01/api/projects":
                json = #"{"projects":[]}"#
            case "/h/agent-01/api/sessions":
                json = #"{"sessions":[]}"#
            case "/h/agent-01/api/planner/chats":
                json = #"{"chats":[]}"#
            case "/h/agent-01/api/notes/vaults":
                json = #"{"vaults":[{"id":"v1","name":"Notes"}]}"#
            case "/h/mbp/api/sessions":
                json = #"{"sessions":[{"id":"mbp-s1","title":"Build IPA","agent":"claude","agentDisplayName":"Claude","status":"running","pendingApprovalsCount":1,"pendingApprovalId":"perm-mbp"}]}"#
            case "/h/mbp/api/planner/chats":
                json = #"{"chats":[]}"#
            case "/h/mbp/api/sessions/mbp-s1/permissions":
                json = #"{"permissions":[{"kind":"permission_request","id":"perm-mbp","toolName":"Bash","input":{"command":"xcodebuild"}}]}"#
            default:
                return (Data("{}".utf8), Self.makeHTTPResponse(url: url, status: 404))
            }
            return (Data(json.utf8), Self.makeHTTPResponse(url: url, status: 200))
        }

        let recorder = DetectedServerKindRecorder()
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_hub_sid=ok"),
            onDetectedServerKind: { profileID, kind in
                recorder.record(profileID: profileID, kind: kind)
            }
        )

        let snap = try await client.fetchHomeSnapshot(profile: unknownHub)
        let recorded = recorder.snapshot()
        XCTAssertEqual(recorded.count, 1)
        XCTAssertEqual(recorded.first?.0, unknownHub.id)
        XCTAssertEqual(recorded.first?.1, .hub)

        serverStore.updateProbeMetadata(id: unknownHub.id, kind: recorded.first?.1)
        XCTAssertEqual(serverStore.profile(id: unknownHub.id)?.kind, .hub)
        XCTAssertEqual(snap.hosts.count, 2)
        XCTAssertEqual(snap.selectedHostID, "agent-01")
        XCTAssertEqual(snap.vaults.count, 1)
        // Sibling host approval scan also ran during the upgraded UNKNOWN -> HUB fetch.
        XCTAssertEqual(snap.pendingApprovals.count, 1)
        XCTAssertEqual(snap.pendingApprovals.first?.hostID, "mbp")
        // Only a single /api/hub/hosts request was issued.
        let paths = transport.paths()
        XCTAssertEqual(paths.filter { $0 == "/api/hub/hosts" }.count, 1)
        XCTAssertTrue(paths.contains("/h/agent-01/api/sessions"))
    }

    @MainActor
    func testNativeFleetClientSelfHealsUnknownToStandaloneOn404() async throws {
        let unknownStandalone = try Self.makeProfile(url: "https://dev.example.com", kind: .unknown)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            switch url.path {
            case "/api/hub/hosts":
                return (Data(#"{"error":{"code":"not_found"}}"#.utf8), Self.makeHTTPResponse(url: url, status: 404))
            case "/api/projects":
                return (Data(#"{"projects":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case "/api/sessions":
                return (Data(#"{"sessions":[{"id":"s1","title":"Local session","agent":"claude","agentDisplayName":"Claude","status":"running","transport":"structured"}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case "/api/planner/chats":
                return (Data(#"{"chats":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case "/api/notes/vaults":
                return (Data(#"{"vaults":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            default:
                return (Data("{}".utf8), Self.makeHTTPResponse(url: url, status: 404))
            }
        }

        let recorder = DetectedServerKindRecorder()
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=ok"),
            onDetectedServerKind: { profileID, kind in
                recorder.record(profileID: profileID, kind: kind)
            }
        )

        let snap = try await client.fetchHomeSnapshot(profile: unknownStandalone)
        let recorded = recorder.snapshot()
        XCTAssertEqual(recorded.count, 1)
        XCTAssertEqual(recorded.first?.0, unknownStandalone.id)
        XCTAssertEqual(recorded.first?.1, .standalone)
        XCTAssertTrue(snap.hosts.isEmpty)
        XCTAssertNil(snap.selectedHostID)
        XCTAssertEqual(snap.sessions.map(\.sessionID), ["s1"])
    }

    func testNativeFleetClientRefusesCrossOriginRedirectOnUnknownProbeWithoutPersistingKind() async throws {
        let unknownProfile = try Self.makeProfile(url: "https://hub.example.com", kind: .unknown)
        let recorder = DetectedServerKindRecorder()

        let redirectTransport = MockFastPathHTTPTransport()
        redirectTransport.dataHandler = { _, _ in
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let redirectClient = NativeFleetClient(
            transport: redirectTransport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=ok"),
            onDetectedServerKind: { profileID, kind in
                recorder.record(profileID: profileID, kind: kind)
            }
        )

        do {
            _ = try await redirectClient.fetchHomeSnapshot(profile: unknownProfile)
            XCTFail("Expected crossOriginRedirectRefused")
        } catch let error as NativeFleetError {
            XCTAssertEqual(error, .crossOriginRedirectRefused)
        }
        XCTAssertEqual(recorder.snapshot().count, 0)

        // 401 and malformed 200 (missing "hosts" array) also must not persist any kind.
        let unauthTransport = MockFastPathHTTPTransport()
        unauthTransport.dataHandler = { request, _ in
            (Data(), Self.makeHTTPResponse(url: request.url!, status: 401))
        }
        let unauthClient = NativeFleetClient(
            transport: unauthTransport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=expired"),
            onDetectedServerKind: { profileID, kind in
                recorder.record(profileID: profileID, kind: kind)
            }
        )
        do {
            _ = try await unauthClient.fetchHomeSnapshot(profile: unknownProfile)
            XCTFail("Expected unauthorized")
        } catch let error as NativeFleetError {
            XCTAssertEqual(error, .unauthorized)
        }
        XCTAssertEqual(recorder.snapshot().count, 0)

        let malformedTransport = MockFastPathHTTPTransport()
        malformedTransport.dataHandler = { request, _ in
            let url = request.url!
            switch url.path {
            case "/api/hub/hosts":
                return (Data(#"{"ok":true}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            default:
                return (Data(#"{"projects":[],"sessions":[],"chats":[],"vaults":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            }
        }
        let malformedClient = NativeFleetClient(
            transport: malformedTransport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=ok"),
            onDetectedServerKind: { profileID, kind in
                recorder.record(profileID: profileID, kind: kind)
            }
        )
        let snap = try await malformedClient.fetchHomeSnapshot(profile: unknownProfile)
        XCTAssertTrue(snap.hosts.isEmpty)
        XCTAssertEqual(recorder.snapshot().count, 0)
    }

    @MainActor
    func testNativeHomeStoreRefusesAutoApprovalAndClearsOnLockLogoutSwitch() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let path = request.url!.path
            if path == "/api/sessions" {
                let json = """
                {
                  "sessions": [
                    {
                      "id": "s1",
                      "title": "Build",
                      "agent": "claude",
                      "agentDisplayName": "Claude",
                      "cwd": "/repo",
                      "workspaceLabel": "repo",
                      "status": "running",
                      "transport": "structured",
                      "busy": true,
                      "pendingApprovalsCount": 1,
                      "pendingApprovalId": "perm-1"
                    }
                  ]
                }
                """
                return (Data(json.utf8), Self.makeHTTPResponse(url: request.url!, status: 200))
            }
            return (Data("{\"projects\":[],\"chats\":[],\"vaults\":[]}".utf8), Self.makeHTTPResponse(url: request.url!, status: 200))
        }
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=valid")
        )
        let store = NativeHomeStore(service: client)
        await store.refresh(for: profile)
        XCTAssertEqual(store.pendingApprovals.count, 1)

        // Never auto-approve: explicitUserAction=false must fail without hitting network.
        let approvalID = store.pendingApprovals[0].id
        let nonExplicitOutcome = await store.resolveApproval(
            itemID: approvalID,
            allow: true,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(nonExplicitOutcome, .requiresExplicitUserAction)
        XCTAssertEqual(store.pendingApprovals.count, 1)

        // Lock clears all in-memory home lists immediately and denies approval decisions.
        store.setLocked(true)
        XCTAssertTrue(store.sessions.isEmpty)
        XCTAssertTrue(store.pendingApprovals.isEmpty)
        let lockedOutcome = await store.resolveApproval(
            itemID: approvalID,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(lockedOutcome, .deniedWhileLocked)

        // Unlock + reload, then verify logout and server switch clear memory.
        store.setLocked(false)
        await store.refresh(for: profile)
        XCTAssertEqual(store.sessions.count, 1)
        store.setAuthenticated(false)
        XCTAssertTrue(store.sessions.isEmpty)
        XCTAssertTrue(store.requiresWebLogin)

        store.setAuthenticated(true)
        await store.refresh(for: profile)
        XCTAssertEqual(store.sessions.count, 1)
        store.handleServerSwitched()
        XCTAssertTrue(store.sessions.isEmpty)
    }

    // MARK: 3. NativeChatClient SSE/WS Parsing, Hub Prefixing & 401 Handoff

    func testNativeChatSSEParserHandlesDeltasHeartbeatsMultilineAndUnknownEvents() {
        var parser = NativeChatSSEParser()
        XCTAssertNil(parser.feedLine(": ping"))
        XCTAssertNil(parser.feedLine(""))

        let delta = parser.feedLine(#"data: {"kind":"text_delta","id":"m1","text":"Hello "}"#)
        XCTAssertEqual(delta, .textDelta(id: "m1", text: "Hello "))

        let unknown = parser.feedLine(#"data: {"kind":"future_event_v99","foo":"bar"}"#)
        XCTAssertEqual(unknown, .unknown(kind: "future_event_v99"))

        // Multi-line data payload split across lines flushed on blank separator.
        XCTAssertNil(parser.feedLine(#"data: {"kind":"notice","#))
        XCTAssertNil(parser.feedLine(#"data: "level":"info","text":"Ready"}"#))
        let flushed = parser.feedLine("")
        XCTAssertEqual(flushed, .notice(level: "info", text: "Ready"))

        // Malformed JSON never crashes.
        XCTAssertNil(parser.feedLine("data: {not-valid-json"))
        XCTAssertNil(parser.feedLine(""))
    }

    func testNativeChatRequestBuilderHubPrefixingAndWebSocketFrames() {
        let histReq = NativeChatRequestBuilder.plannerHistoryRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev-1",
            chatID: "chat-9",
            cookieHeader: "pocketagent_hub_sid=abc"
        )
        XCTAssertEqual(histReq?.url?.absoluteString, "https://hub.example.com/h/dev-1/api/planner/chats/chat-9/history")
        XCTAssertEqual(histReq?.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=abc")

        let eventsReq = NativeChatRequestBuilder.plannerEventsRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev-1",
            chatID: "chat-9",
            cookieHeader: "pocketagent_hub_sid=abc"
        )
        XCTAssertEqual(eventsReq?.url?.absoluteString, "https://hub.example.com/h/dev-1/api/planner/chats/chat-9/events")
        XCTAssertEqual(eventsReq?.value(forHTTPHeaderField: "Accept"), "text/event-stream")

        let wsReq = NativeChatRequestBuilder.sessionWebSocketRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev-1",
            cookieHeader: "pocketagent_hub_sid=abc"
        )
        XCTAssertEqual(
            wsReq?.url?.absoluteString,
            "wss://hub.example.com/h/dev-1/api/ws?v=\(NativeChatProtocolConstants.wsProtocolVersion)"
        )
        XCTAssertNil(wsReq?.value(forHTTPHeaderField: "Origin"))

        let attachedJSON = """
        {
          "type": "attached",
          "session": { "status": "running", "busy": true, "epoch": "ep-42" },
          "agentReplay": {
            "events": [
              { "seq": 1, "event": { "kind": "user_prompt", "id": "u1", "text": "Hi" } },
              { "seq": 2, "event": { "kind": "text", "id": "a1", "text": "Hello!" } }
            ],
            "fromSeq": 0,
            "toSeq": 2,
            "truncated": false
          },
          "pendingPermissions": [
            {
              "kind": "permission_request",
              "id": "perm-55",
              "toolName": "Bash",
              "input": { "command": "pnpm test" },
              "title": "Run pnpm test",
              "displayName": "Bash",
              "filePath": null,
              "reason": null,
              "canAllowForSession": true,
              "questions": null
            }
          ]
        }
        """
        let frame = NativeStructuredWSFrame.parse(text: attachedJSON)
        guard case .attached(let status, let busy, let epoch, let replay, let pending, let replayTruncated) = frame else {
            return XCTFail("Expected .attached frame")
        }
        XCTAssertEqual(status, "running")
        XCTAssertTrue(busy)
        XCTAssertEqual(epoch, "ep-42")
        XCTAssertEqual(replay.count, 2)
        XCTAssertFalse(replayTruncated)
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending[0].id, "perm-55")
        XCTAssertTrue(pending[0].canAllowForSession)
        XCTAssertFalse(pending[0].hasQuestions)
        XCTAssertFalse(pending[0].isInputTruncated)
        XCTAssertTrue(pending[0].allowsInlineApproval)
    }

    func testNativeChatClient401HandoffOnHistoryAndSSE() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            (Data(), Self.makeHTTPResponse(url: request.url!, status: 401))
        }
        transport.sseHandler = { request, _, _ in
            Self.makeHTTPResponse(url: request.url!, status: 401)
        }
        let client = NativeChatClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=stale")
        )
        let target = FastPathTargetSelection.plannerChat(
            chatID: "c1",
            hostID: nil,
            title: "Chat",
            workspaceName: "Default"
        )

        do {
            _ = try await client.fetchHistory(profile: profile, target: target)
            XCTFail("Expected unauthorized")
        } catch let err as NativeChatError {
            XCTAssertEqual(err, .unauthorized)
        }

        do {
            try await client.sendPlannerMessage(
                profile: profile,
                chatID: "c1",
                hostID: nil,
                content: "hello",
                onEvent: { _ in }
            )
            XCTFail("Expected unauthorized on SSE POST")
        } catch let err as NativeChatError {
            XCTAssertEqual(err, .unauthorized)
        }
    }

    // MARK: 4. NativeChatStore Delta Merging, Approval Card State & Memory-Only Clearing

    @MainActor
    func testNativeChatStoreStreamingDeltaMergingToolCallsAndExplicitApprovalOnly() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let mockService = MockNativeChatService()
        mockService.approvalEvents = [
            .permissionResolved(id: "ap-1", decision: "allow", message: nil),
            .toolResult(id: "tr-1", toolUseID: "tu-1", content: "OK", truncated: false, isError: false),
            .textDelta(id: "m-2", text: "All "),
            .textDelta(id: "m-2", text: "done!"),
            .text(id: "m-2", text: "All done!", interim: false),
            .turnComplete(isError: false, durationMs: 420, inputTokens: 100, outputTokens: 20, costUsd: nil, completedAtMs: nil),
        ]
        let store = NativeChatStore(service: mockService)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-1",
            hostID: nil,
            title: "Test Chat",
            workspaceName: "Default"
        )
        await store.open(target: target, profile: profile)

        // Stream incremental deltas and verify clean merge without token doubling on final `.text`.
        store.applyEvent(.userPrompt(id: "u1", text: "Run tests", attachmentNames: []), source: .activeTurn)
        store.applyEvent(.textDelta(id: "m-1", text: "Checking "), source: .activeTurn)
        store.applyEvent(.textDelta(id: "m-1", text: "now..."), source: .activeTurn)
        // Duplicate keyed event from observer must be ignored.
        store.applyEvent(.userPrompt(id: "u1", text: "Run tests", attachmentNames: []), source: .observer)
        store.applyEvent(.text(id: "m-1", text: "Checking now...", interim: true), source: .activeTurn)

        XCTAssertEqual(store.timeline.count, 2)
        if case .message(_, .assistant, let text, _, let streaming, let interim) = store.timeline[1] {
            XCTAssertEqual(text, "Checking now...")
            XCTAssertFalse(streaming)
            XCTAssertTrue(interim)
        } else {
            XCTFail("Expected finalized assistant message")
        }

        // Collapsible tool call transitions from `.running` -> `.ok`.
        store.applyEvent(.toolUse(id: "tu-1", name: "exec_command", summary: "pnpm test", filePath: nil, inputPreview: "{\"cmd\":\"pnpm test\"}"), source: .activeTurn)
        if case .toolCall(let tool) = store.timeline.last {
            XCTAssertEqual(tool.status, .running)
        } else {
            XCTFail("Expected running tool call")
        }

        // Pending approval card arrives — MUST require explicit user action and NEVER auto-approve.
        let req = NativeChatApprovalRequest(
            id: "ap-1",
            toolName: "exec_command",
            title: "Run pnpm test",
            rememberScopes: ["workspace"]
        )
        store.applyEvent(.permissionRequest(req), source: .activeTurn)
        XCTAssertEqual(store.pendingApprovals.count, 1)

        // Non-explicit call is strictly refused.
        let refusedAuto = await store.resolveApproval(
            approvalID: "ap-1",
            choice: .allowOnce,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertFalse(refusedAuto)
        XCTAssertEqual(store.pendingApprovals.count, 1)
        XCTAssertTrue(mockService.resolvedApprovals.isEmpty)

        // Locked state also strictly refuses approval even if explicitUserAction == true.
        store.setLocked(true)
        XCTAssertTrue(store.timeline.isEmpty, "App Lock must wipe chat timeline immediately")
        XCTAssertTrue(store.pendingApprovals.isEmpty, "App Lock must wipe pending approvals immediately")
        XCTAssertTrue(store.draftText.isEmpty)

        // Unlock, re-open, and explicitly confirm Allow.
        store.setLocked(false)
        await store.open(target: target, profile: profile)
        store.applyEvent(.toolUse(id: "tu-1", name: "exec_command", summary: "pnpm test", filePath: nil, inputPreview: nil), source: .activeTurn)
        store.applyEvent(.permissionRequest(req), source: .activeTurn)

        let approved = await store.resolveApproval(
            approvalID: "ap-1",
            choice: .allowOnce,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertTrue(approved)
        XCTAssertTrue(store.pendingApprovals.isEmpty)
        XCTAssertEqual(mockService.resolvedApprovals.count, 1)
        XCTAssertEqual(mockService.resolvedApprovals[0].choice, .allowOnce)

        // Verify tool result updated the tool pill to `.ok` and final streaming text merged cleanly.
        let toolItem = store.timeline.compactMap { item -> NativeChatToolCallItem? in
            if case .toolCall(let t) = item { return t }
            return nil
        }.first
        XCTAssertEqual(toolItem?.status, .ok)
        XCTAssertEqual(toolItem?.outputPreview, "OK")

        // Verify logout & server switch wipe everything from memory.
        store.draftText = "unsent secret draft"
        store.setAuthenticated(false)
        XCTAssertTrue(store.timeline.isEmpty)
        XCTAssertTrue(store.draftText.isEmpty)
        XCTAssertTrue(store.requiresWebLogin)

        store.setAuthenticated(true)
        await store.open(target: target, profile: profile)
        store.applyEvent(.userPrompt(id: "u2", text: "hi", attachmentNames: []), source: .activeTurn)
        XCTAssertFalse(store.timeline.isEmpty)
        store.handleServerSwitched()
        XCTAssertTrue(store.timeline.isEmpty)
    }

    // MARK: 5. Markdown Block Parser & Syntax Highlighter

    func testMarkdownBlockParserAndSyntaxHighlighter() {
        let md = """
        Here is a fix:

        ```swift
        // Compute total
        public func sum(_ a: Int) -> Int {
            return a + 42
        }
        ```

        Let me know!
        """
        let segments = NativeMarkdownBlockParser.parse(md)
        XCTAssertEqual(segments.count, 3)
        if case .prose(_, let p0) = segments[0] {
            XCTAssertEqual(p0, "Here is a fix:")
        } else { XCTFail("Expected prose segment 0") }

        if case .codeBlock(_, let lang, let code) = segments[1] {
            XCTAssertEqual(lang, "swift")
            XCTAssertTrue(code.contains("public func sum"))
        } else { XCTFail("Expected codeBlock segment 1") }

        if case .prose(_, let p2) = segments[2] {
            XCTAssertEqual(p2, "Let me know!")
        } else { XCTFail("Expected prose segment 2") }

        // Streaming unclosed fence renders cleanly as a live code block.
        let streamingSegments = NativeMarkdownBlockParser.parse("Intro\n```ts\nconst x = \"hi\"")
        XCTAssertEqual(streamingSegments.count, 2)
        if case .codeBlock(_, let lang, let code) = streamingSegments[1] {
            XCTAssertEqual(lang, "ts")
            XCTAssertEqual(code, "const x = \"hi\"")
        } else { XCTFail("Expected live codeBlock") }

        let tokens = NativeCodeHighlighter.tokenizeLine(#"let msg = "ok" // done"#)
        XCTAssertTrue(tokens.contains(where: { $0.kind == .keyword && $0.text == "let" }))
        XCTAssertTrue(tokens.contains(where: { $0.kind == .string && $0.text == "\"ok\"" }))
        XCTAssertTrue(tokens.contains(where: { $0.kind == .comment }))
    }

    @MainActor
    func testNativeHomeStoreLocalSearchPinAndStopActions() async throws {
        let profile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            let method = request.httpMethod ?? "GET"
            switch (method, url.path) {
            case ("GET", "/api/hub/hosts"):
                return (Data(#"{"hosts":[{"id":"h1","label":"Alpha Box","enabled":true,"isDefault":true,"status":{"online":true,"version":"2.0"}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/hub/agents/summary"):
                return (Data(#"{"hosts":[{"hostId":"h1","label":"Alpha Box","online":true,"status":"ok","summary":{"running":1,"needYou":0,"unread":0,"queued":0}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/h1/api/sessions"):
                return (Data(#"{"sessions":[{"id":"s-alpha","title":"Refactor SwiftUI","agent":"claude","agentDisplayName":"Claude Code","cwd":"/src/ios","workspaceLabel":"ios","status":"running","transport":"structured","busy":false,"pendingApprovalsCount":0}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/h1/api/planner/chats"):
                return (Data(#"{"chats":[{"id":"p-beta","workspaceName":"Release Desk","title":"Ship Notes","pinned":false}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/h1/api/projects"):
                return (Data(#"{"projects":[{"cwd":"/src/ios","name":"pocket-ios","workspaceLabel":"~/src/ios","isGitRepo":true,"gitBranch":"epic/pa-360","chats":[],"worktrees":[]}],"shells":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/h1/api/notes/vaults"):
                return (Data(#"{"vaults":[{"id":"v-docs","name":"Architecture Vault"}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("POST", "/h/h1/api/chats/pin"):
                return (Data(#"{"ok":true,"pinned":true}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("DELETE", "/h/h1/api/sessions/s-alpha"):
                return (Data(#"{"ok":true}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            default:
                return (Data("{}".utf8), Self.makeHTTPResponse(url: url, status: 404))
            }
        }
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_hub_sid=ok")
        )
        let store = NativeHomeStore(service: client)
        await store.refresh(for: profile)

        // Instant local search narrows sections without network calls.
        let callsBeforeSearch = transport.paths().count
        store.searchQuery = "swiftui"
        XCTAssertEqual(store.filteredSessions.count, 1)
        XCTAssertEqual(store.filteredPlannerChats.count, 0)
        XCTAssertEqual(store.filteredProjects.count, 0)
        store.searchQuery = "architecture"
        XCTAssertEqual(store.filteredVaults.count, 1)
        XCTAssertEqual(transport.paths().count, callsBeforeSearch)
        store.searchQuery = ""

        // Swipe Pin updates session & planner chat via Hub-prefixed POST /api/chats/pin.
        await store.togglePinSession(store.sessions[0], profile: profile)
        XCTAssertTrue(store.sessions[0].pinned)
        await store.togglePinPlannerChat(store.plannerChats[0], profile: profile)
        XCTAssertTrue(store.plannerChats[0].pinned)

        // Confirmed Stop sends Hub-prefixed DELETE /api/sessions/:id.
        let stopped = await store.stopSession(store.sessions[0], profile: profile)
        XCTAssertTrue(stopped)
        XCTAssertTrue(transport.paths().contains("/h/h1/api/chats/pin"))
        XCTAssertTrue(transport.paths().contains("/h/h1/api/sessions/s-alpha"))
    }

    @MainActor
    func testStructuredCodingSessionApprovalAndQuestionFullViewHandoff() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let mockService = MockNativeChatService()
        mockService.resolveSessionPermissionError = NativeChatError.requiresInApp("Answer in app")
        let store = NativeChatStore(service: mockService)
        var handoffRoute: String?
        store.onRequiresFullView = { route in handoffRoute = route }

        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-99",
            hostID: "dev-1",
            title: "Coding Session",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )
        await store.open(target: target, profile: profile)

        // Interactive AskUserQuestion approval card triggers Full View handoff rather than auto-deciding.
        let questionReq = NativeChatApprovalRequest(
            id: "perm-q",
            toolName: "AskUserQuestion",
            title: "Choose deployment target",
            hasQuestions: true
        )
        store.applyEvent(.permissionRequest(questionReq), source: .structuredWS)
        let resolvedQ = await store.resolveApproval(
            approvalID: "perm-q",
            choice: .allowOnce,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertFalse(resolvedQ)
        XCTAssertEqual(handoffRoute, "#/h/dev-1/s/sess-99")

        // Server 409 requiresInApp also triggers Full View handoff cleanly.
        handoffRoute = nil
        let bashReq = NativeChatApprovalRequest(
            id: "perm-bash",
            toolName: "Bash",
            title: "Run tests",
            canAllowForSession: true,
            hasQuestions: false
        )
        store.applyEvent(.permissionRequest(bashReq), source: .structuredWS)
        let resolvedBash = await store.resolveApproval(
            approvalID: "perm-bash",
            choice: .allowSession,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertFalse(resolvedBash)
        XCTAssertEqual(handoffRoute, "#/h/dev-1/s/sess-99")

        // Sending a prompt on a live structured session routes over the WS socket.
        store.draftText = "Check build logs"
        await store.sendDraft(profile: profile)
        XCTAssertTrue(store.draftText.isEmpty)
        XCTAssertEqual(mockService.mockSocket.sentPrompts.count, 1)
        XCTAssertEqual(mockService.mockSocket.sentPrompts[0].text, "Check build logs")
    }

    // MARK: 6. Rework Round 1 — WS Max Message Size, Reconnect & Approval Truncation Safety

    func testStructuredWebSocketConfiguresMaximumMessageSizeForLargeReplayFrames() async throws {
        // Server OUTPUT_BUFFER_BYTES max is 64 MiB (`apps/server/src/config/index.ts`).
        XCTAssertGreaterThanOrEqual(
            NativeChatProtocolConstants.wsMaxMessageBytes,
            64 * 1024 * 1024,
            "wsMaxMessageBytes must cover the server's 64 MiB maximum replay buffer"
        )
        XCTAssertEqual(NativeChatProtocolConstants.wsMaxMessageBytes, 72 * 1024 * 1024)

        // Direct factory helper raises maximumMessageSize far above URLSessionWebSocketTask's 1 MiB default.
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let req = URLRequest(url: URL(string: "wss://hub.example.com/api/ws?v=21")!)
        let configuredTask = NativeChatClient.makeConfiguredWebSocketTask(session: session, request: req)
        XCTAssertEqual(configuredTask.maximumMessageSize, NativeChatProtocolConstants.wsMaxMessageBytes)
        configuredTask.cancel()

        // Full NativeChatClient -> URLSessionStructuredSocket path configures the task before starting.
        let box = LockedIntBox()
        let client = NativeChatClient(
            transport: MockFastPathHTTPTransport(),
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=ok"),
            onWebSocketTaskCreated: { task in
                box.set(task.maximumMessageSize)
            }
        )
        let profile = try Self.makeProfile(url: "https://hub.example.com", kind: .standalone)
        let socket = try await client.connectStructuredSession(
            profile: profile,
            sessionID: "sess-big",
            hostID: nil,
            afterSeq: nil,
            epoch: nil,
            onFrame: { _ in },
            onClosed: { _ in }
        )
        socket.close()
        XCTAssertEqual(box.get(), NativeChatProtocolConstants.wsMaxMessageBytes)
    }

    func testReconnectBackoffPolicyDoublesAndCapsSafely() {
        let policy = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 1_000_000_000,
            maxDelayNs: 30_000_000_000
        )
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 1), 1_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 2), 2_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 3), 4_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 4), 8_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 5), 16_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 6), 30_000_000_000)
        XCTAssertEqual(policy.delayNanoseconds(forAttempt: 100), 30_000_000_000)
    }

    @MainActor
    func testStructuredSessionReconnectsAfterDropResumesAfterSeqAndResetsOnEpochChange() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ReconnectableMockChatService()
        let fastBackoff = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 15_000_000,
            maxDelayNs: 60_000_000
        )
        let store = NativeChatStore(service: service, reconnectBackoff: fastBackoff)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-live",
            hostID: nil,
            title: "Build",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            isLive: true
        )

        // Connection 1 attaches at epoch "ep-1" with seq 1..2.
        service.enqueueConnectScript { _, _ in
            (
                .attached(
                    status: "running",
                    busy: false,
                    epoch: "ep-1",
                    replayEvents: [
                        SequencedNativeChatEvent(seq: 1, event: .userPrompt(id: "u1", text: "First", attachmentNames: [])),
                        SequencedNativeChatEvent(seq: 2, event: .text(id: "a1", text: "Hello", interim: false)),
                    ],
                    pendingPermissions: [],
                    replayTruncated: false
                ),
                nil
            )
        }
        // Connection 2 resumes same epoch with overlapping seq 2 (must dedupe) + new seq 3.
        service.enqueueConnectScript { _, _ in
            (
                .attached(
                    status: "running",
                    busy: false,
                    epoch: "ep-1",
                    replayEvents: [
                        SequencedNativeChatEvent(seq: 2, event: .text(id: "a1", text: "Hello", interim: false)),
                        SequencedNativeChatEvent(seq: 3, event: .text(id: "a2", text: "After reconnect", interim: false)),
                    ],
                    pendingPermissions: [],
                    replayTruncated: false
                ),
                nil
            )
        }
        // Connection 3 comes back on a NEW epoch "ep-2" (server restart) -> must reset stale timeline!
        service.enqueueConnectScript { _, _ in
            (
                .attached(
                    status: "running",
                    busy: false,
                    epoch: "ep-2",
                    replayEvents: [
                        SequencedNativeChatEvent(seq: 1, event: .text(id: "a-fresh", text: "Fresh epoch", interim: false)),
                    ],
                    pendingPermissions: [],
                    replayTruncated: true
                ),
                nil
            )
        }

        await store.open(target: target, profile: profile)
        try await Self.waitUntil { store.isConnectedStream && store.timeline.count == 2 }
        XCTAssertTrue(store.isConnectedStream)
        XCTAssertEqual(store.timeline.count, 2)
        XCTAssertEqual(service.connectCalls.count, 1)
        XCTAssertNil(service.connectCalls[0].afterSeq)

        // Simulate socket drop -> backoff triggers connection 2 with afterSeq=2, epoch="ep-1".
        service.dropLatestSocket(error: .networkError("Connection reset"))
        try await Self.waitUntil {
            service.connectCalls.count == 2 && store.isConnectedStream && store.timeline.count == 3
        }

        XCTAssertEqual(service.connectCalls.count, 2)
        XCTAssertEqual(service.connectCalls[1].afterSeq, 2)
        XCTAssertEqual(service.connectCalls[1].epoch, "ep-1")
        XCTAssertTrue(store.isConnectedStream)
        XCTAssertFalse(store.isReconnecting)
        // Seq 2 was deduplicated; only u1, a1, a2 exist.
        XCTAssertEqual(store.timeline.count, 3)

        // Verify sending works again on the reconnected socket.
        store.draftText = "Next step"
        await store.sendDraft(profile: profile)
        XCTAssertEqual(service.latestSocket?.sentPrompts.last?.text, "Next step")

        // Drop again -> connection 3 arrives with epoch "ep-2", clearing stale "ep-1" timeline.
        service.dropLatestSocket(error: .networkError("Server restarted"))
        try await Self.waitUntil {
            service.connectCalls.count == 3 && store.isConnectedStream && store.timeline.count == 1
        }

        XCTAssertEqual(service.connectCalls.count, 3)
        XCTAssertEqual(service.connectCalls[2].afterSeq, 3)
        XCTAssertEqual(service.connectCalls[2].epoch, "ep-1")
        XCTAssertTrue(store.isConnectedStream)
        XCTAssertEqual(store.timeline.count, 1)
        if case .message(let id, .assistant, let text, _, _, _) = store.timeline[0] {
            XCTAssertEqual(id, "a-fresh")
            XCTAssertEqual(text, "Fresh epoch")
        } else {
            XCTFail("Expected reset timeline containing only ep-2 message")
        }
    }

    @MainActor
    func testPlannerObserverReconnectRefetchesHistoryWithoutDuplicatesAndRecoversApproval() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ReconnectableMockChatService()
        let fastBackoff = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 15_000_000,
            maxDelayNs: 60_000_000
        )
        let store = NativeChatStore(service: service, reconnectBackoff: fastBackoff)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-reconnect",
            hostID: nil,
            title: "Ops",
            workspaceName: "Default"
        )

        let missedApproval = NativeChatApprovalRequest(
            id: "ap-missed",
            toolName: "exec_command",
            title: "Deploy release",
            inputSummary: "pnpm release"
        )
        service.setHistorySequence([
            [
                .userPrompt(id: "u1", text: "Ship it", attachmentNames: []),
                .text(id: "a1", text: "Checking...", interim: false),
                .turnComplete(isError: false, durationMs: 100, inputTokens: 10, outputTokens: 5, costUsd: nil, completedAtMs: nil),
            ],
            [
                .userPrompt(id: "u1", text: "Ship it", attachmentNames: []),
                .text(id: "a1", text: "Checking...", interim: false),
                .turnComplete(isError: false, durationMs: 100, inputTokens: 10, outputTokens: 5, costUsd: nil, completedAtMs: nil),
                .text(id: "a2", text: "Approval required.", interim: false),
                .permissionRequest(missedApproval),
            ],
        ])
        // First SSE observer fails with network error; second stays connected.
        service.setSSEScript([.fail(.networkError("Wi-Fi dropped")), .hold])

        await store.open(target: target, profile: profile)
        try await Self.waitUntil {
            service.sseSubscribeCount >= 2 && store.isConnectedStream && store.timeline.count == 4
        }
        // Settle so an unwanted extra reconnect would still be caught by the exact counts below.
        try await Task.sleep(nanoseconds: 100_000_000)

        // Should have fetched history twice (initial + reconnect) and re-attached SSE twice.
        XCTAssertEqual(service.historyFetchCount, 2)
        XCTAssertEqual(service.sseSubscribeCount, 2)
        XCTAssertTrue(store.isConnectedStream)
        XCTAssertFalse(store.isReconnecting)
        // Zero duplicate timeline items (u1, a1, turnFooter, a2 = 4 items).
        XCTAssertEqual(store.timeline.count, 4)
        // Missed approval request was recovered from refetched history!
        XCTAssertEqual(store.pendingApprovals.map(\.id), ["ap-missed"])

        // Foreground + network recovery triggers reconnect cleanly without duplicating messages.
        store.handleSceneDidEnterBackground()
        store.handleSceneDidBecomeActive(profile: profile)
        try await Self.waitUntil { service.historyFetchCount >= 3 && store.timeline.count == 4 }
        XCTAssertGreaterThanOrEqual(service.historyFetchCount, 3)
        XCTAssertEqual(store.timeline.count, 4)
    }

    @MainActor
    func testNoReconnectWhileLockedAndCancelOnClearOrLogoutOrSwitch() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ReconnectableMockChatService()
        let slowBackoff = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 250_000_000,
            maxDelayNs: 500_000_000
        )
        let store = NativeChatStore(service: service, reconnectBackoff: slowBackoff)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-lock",
            hostID: nil,
            title: "Sensitive",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )

        service.enqueueConnectScript { _, _ in
            (.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: [], replayTruncated: false), nil)
        }
        await store.open(target: target, profile: profile)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(service.connectCalls.count, 1)

        // Drop socket to schedule backoff reconnect, then immediately engage App Lock.
        service.dropLatestSocket(error: .networkError("Drop"))
        try await Task.sleep(nanoseconds: 10_000_000)
        XCTAssertTrue(store.isReconnecting)

        store.setLocked(true)
        XCTAssertNil(store.target)
        XCTAssertFalse(store.isReconnecting)

        // Foreground & network-online triggers while locked MUST NOT reconnect.
        store.handleSceneDidBecomeActive(profile: profile)
        store.handleNetworkPathChanged(isOnline: true, profile: profile)
        try await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertEqual(service.connectCalls.count, 1, "App Lock must cancel pending reconnect and refuse foreground/network triggers")

        // Even after unlock, wiped state stays wiped (no phantom reconnect).
        store.setLocked(false)
        store.handleSceneDidBecomeActive(profile: profile)
        store.handleNetworkPathChanged(isOnline: true, profile: profile)
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(service.connectCalls.count, 1)

        // Re-open, drop to schedule reconnect, then call clearAll() -> pending reconnect cancelled!
        service.enqueueConnectScript { _, _ in
            (.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: [], replayTruncated: false), nil)
        }
        await store.open(target: target, profile: profile)
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertEqual(service.connectCalls.count, 2)

        service.dropLatestSocket(error: .networkError("Drop 2"))
        for _ in 0..<20 where !store.isReconnecting {
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertTrue(store.isReconnecting)
        store.clearAll()
        try await Task.sleep(nanoseconds: 320_000_000)
        XCTAssertEqual(service.connectCalls.count, 2, "clearAll() must cancel any scheduled reconnect")
    }

    @MainActor
    func testApprovalCardTruncationFlagDisablesAllowAndPermitsDenyAndFullView() async throws {
        // 1. Medium-long command (600 chars, previously truncated at 240) is now preserved in full!
        let mediumCmd = String(repeating: "echo step && ", count: 46) + "echo done"
        XCTAssertGreaterThan(mediumCmd.count, 500)
        let mediumEvent = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "ap-med",
            "toolName": "Bash",
            "title": "Run build steps",
            "input": ["command": mediumCmd],
            "rememberScopes": ["workspace", "global"],
        ])
        guard case .permissionRequest(let medReq) = mediumEvent else {
            return XCTFail("Expected permissionRequest")
        }
        XCTAssertEqual(medReq.inputSummary, mediumCmd)
        XCTAssertFalse(medReq.isInputTruncated)
        XCTAssertEqual(medReq.inputTotalChars, mediumCmd.count)
        XCTAssertTrue(medReq.allowsInlineApproval)

        // 2. Oversized command (> 16 KiB) with hidden dangerous tail is flagged truncated & disables Allow!
        let hugeCmd = String(repeating: "a", count: NativeChatProtocolConstants.maxApprovalInputChars + 250) + "; rm -rf /"
        let hugeEvent = NativeChatEventParser.parse(dictionary: [
            "kind": "permission_request",
            "id": "ap-huge",
            "toolName": "Bash",
            "title": "Run long script",
            "input": ["command": hugeCmd],
            "canAllowForSession": true,
            "rememberScopes": ["workspace", "global"],
        ])
        guard case .permissionRequest(let hugeReq) = hugeEvent else {
            return XCTFail("Expected huge permissionRequest")
        }
        XCTAssertTrue(hugeReq.isInputTruncated)
        XCTAssertEqual(hugeReq.inputTotalChars, hugeCmd.count)
        XCTAssertFalse(hugeReq.allowsInlineApproval)

        // 3. NativeChatStore strictly refuses ALL allow choices on truncated approvals (never sends to server)
        //    and routes to Full View, while still permitting immediate explicit Deny!
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let mockService = MockNativeChatService()
        let store = NativeChatStore(service: mockService)
        var handoffRoute: String?
        store.onRequiresFullView = { route in handoffRoute = route }

        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-trunc",
            hostID: "dev01",
            title: "Audit",
            workspaceName: "Default"
        )
        await store.open(target: target, profile: profile)
        store.applyEvent(.permissionRequest(hugeReq), source: .activeTurn)

        for disallowedChoice in [NativeChatApprovalChoice.allowOnce, .allowWorkspace, .allowGlobal, .allowSession] {
            handoffRoute = nil
            let ok = await store.resolveApproval(
                approvalID: "ap-huge",
                choice: disallowedChoice,
                explicitUserAction: true,
                profile: profile
            )
            XCTAssertFalse(ok, "Truncated approval must refuse \(disallowedChoice)")
            XCTAssertEqual(handoffRoute, "#/h/dev01/planner/chat-trunc")
            XCTAssertTrue(mockService.resolvedApprovals.isEmpty)
        }

        // Explicit Deny STILL succeeds immediately on truncated approval!
        let denied = await store.resolveApproval(
            approvalID: "ap-huge",
            choice: .deny,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertTrue(denied)
        XCTAssertEqual(mockService.resolvedApprovals.count, 1)
        XCTAssertEqual(mockService.resolvedApprovals[0].choice, .deny)
    }

    @MainActor
    func testNativeHomePendingApprovalEnrichmentAndTruncatedAllowDisabled() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let hugeCommand = String(repeating: "x", count: NativeChatProtocolConstants.maxApprovalInputChars + 100)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            switch url.path {
            case "/api/planner/chats":
                return (Data(#"{"chats":[{"id":"c-safe","workspaceName":"Ops","title":"Safe Chat","awaitingApproval":true,"pendingApprovalId":"ap-safe"},{"id":"c-huge","workspaceName":"Ops","title":"Huge Chat","awaitingApproval":true,"pendingApprovalId":"ap-huge"}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case "/api/planner/chats/c-safe/history":
                return (Data(#"{"events":[{"kind":"permission_request","id":"ap-safe","toolName":"exec_command","displayName":"Shell Exec","title":"Run tests","input":{"command":"pnpm test"}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case "/api/planner/chats/c-huge/history":
                let payload = try JSONSerialization.data(withJSONObject: [
                    "events": [[
                        "kind": "permission_request",
                        "id": "ap-huge",
                        "toolName": "exec_command",
                        "displayName": "Shell Exec",
                        "title": "Run huge script",
                        "input": ["command": hugeCommand],
                    ]],
                ])
                return (payload, Self.makeHTTPResponse(url: url, status: 200))
            default:
                return (Data(#"{"sessions":[],"projects":[],"vaults":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            }
        }
        transport.sseHandler = { request, _, _ in
            Self.makeHTTPResponse(url: request.url!, status: 200)
        }

        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_sid=ok")
        )
        let store = NativeHomeStore(service: client)
        await store.refresh(for: profile)

        XCTAssertEqual(store.pendingApprovals.count, 2)
        let safeItem = try XCTUnwrap(store.pendingApprovals.first(where: { $0.approvalID == "ap-safe" }))
        let hugeItem = try XCTUnwrap(store.pendingApprovals.first(where: { $0.approvalID == "ap-huge" }))

        XCTAssertEqual(safeItem.toolName, "Shell Exec")
        XCTAssertEqual(safeItem.inputPreview, "pnpm test")
        XCTAssertFalse(safeItem.isInputTruncated)
        XCTAssertTrue(safeItem.allowsInlineApproval)

        XCTAssertEqual(hugeItem.toolName, "Shell Exec")
        XCTAssertTrue(hugeItem.isInputTruncated)
        XCTAssertFalse(hugeItem.allowsInlineApproval)

        // Allow on truncated home approval MUST refuse and route to Full View without hitting POST.
        let allowTruncOutcome = await store.resolveApproval(
            itemID: hugeItem.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowTruncOutcome, .requiresInApp(route: "#/planner/c-huge"))
        XCTAssertFalse(transport.paths().contains("/api/planner/chats/c-huge/approvals/ap-huge"))

        // Deny on truncated home approval succeeds immediately.
        let denyTruncOutcome = await store.resolveApproval(
            itemID: hugeItem.id,
            allow: false,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(denyTruncOutcome, .resolved(approvalID: "ap-huge", decision: .deny))
    }

    // MARK: 7. Rework Round 2 — Network Change While Locked & Fail-Closed Home Approval Enrichment

    @MainActor
    func testNetworkNotificationWhileLockedDoesNotBlockStreamAfterUnlockAndReopen() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ReconnectableMockChatService()
        let store = NativeChatStore(
            service: service,
            reconnectBackoff: NativeChatReconnectBackoffPolicy(baseDelayNs: 10_000_000, maxDelayNs: 40_000_000)
        )

        // 1. Structured coding session: open -> lock -> network notification while locked -> unlock -> reopen.
        let codingTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-net-lock",
            hostID: nil,
            title: "Coding",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )
        service.enqueueConnectScript { _, _ in
            (.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: [], replayTruncated: false), nil)
        }
        service.enqueueConnectScript { _, _ in
            (.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: [], replayTruncated: false), nil)
        }

        await store.open(target: codingTarget, profile: profile)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(service.connectCalls.count, 1)
        XCTAssertTrue(store.isConnectedStream)

        // Engage App Lock, then simulate Wi-Fi/cellular/VPN notification arriving while locked.
        store.setLocked(true)
        store.recordNetworkReachability(isOnline: true)
        store.handleNetworkPathChanged(isOnline: true, profile: nil)
        try await Task.sleep(nanoseconds: 35_000_000)
        // Must NEVER connect while locked.
        XCTAssertEqual(service.connectCalls.count, 1)

        // Unlock and reopen the coding session -> live WS stream MUST start immediately!
        store.setLocked(false)
        await store.open(target: codingTarget, profile: profile)
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(service.connectCalls.count, 2)
        XCTAssertTrue(store.isConnectedStream)

        // 2. Pocket Agent SSE chat: offline -> lock (clearAll resets reachability) -> network event while locked -> unlock -> reopen.
        let plannerTarget = FastPathTargetSelection.plannerChat(
            chatID: "chat-net-lock",
            hostID: nil,
            title: "Ops",
            workspaceName: "Default"
        )
        service.setSSEScript([.hold, .hold])
        await store.open(target: plannerTarget, profile: profile)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(service.sseSubscribeCount, 1)
        XCTAssertTrue(store.isConnectedStream)

        // Go briefly offline, then lock, then receive online notification while locked, then unlock & reopen.
        store.handleNetworkPathChanged(isOnline: false, profile: profile)
        store.setLocked(true)
        store.recordNetworkReachability(isOnline: true)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(service.sseSubscribeCount, 1)

        store.setLocked(false)
        await store.open(target: plannerTarget, profile: profile)
        try await Task.sleep(nanoseconds: 35_000_000)
        XCTAssertEqual(service.sseSubscribeCount, 2)
        XCTAssertTrue(store.isConnectedStream)
    }

    @MainActor
    func testNativeHomeApprovalsUseRealServerShapesEnrichCodingSessionsAndFailClosedOnFailureOrOverBudget() async throws {
        let profile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let hugeCmd = String(repeating: "z", count: NativeChatProtocolConstants.maxApprovalInputChars + 200)
        let transport = MockFastPathHTTPTransport()
        transport.dataHandler = { request, _ in
            let url = request.url!
            let method = request.httpMethod ?? "GET"
            switch (method, url.path) {
            case ("GET", "/api/hub/hosts"):
                return (Data(#"{"hosts":[{"id":"dev01","label":"Dev 01","enabled":true,"isDefault":true,"status":{"online":true,"version":"1.9.0"}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/api/hub/agents/summary"):
                return (Data(#"{"hosts":[{"hostId":"dev01","label":"Dev 01","online":true,"status":"ok","summary":{"running":4,"needYou":7,"unread":0,"queued":0}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/sessions"):
                // Real SessionInfo shape: ONLY pendingApprovalsCount & pendingApprovalId (no invented preview fields).
                return (Data(#"""
                {
                  "sessions": [
                    {"id":"s-ok","title":"Safe Coding","agent":"claude","agentDisplayName":"Claude Code","cwd":"/repo","workspaceLabel":"repo","status":"running","transport":"structured","busy":true,"pendingApprovalsCount":1,"pendingApprovalId":"perm-ok"},
                    {"id":"s-trunc","title":"Trunc Coding","agent":"claude","agentDisplayName":"Claude Code","cwd":"/repo","workspaceLabel":"repo","status":"running","transport":"structured","busy":true,"pendingApprovalsCount":1,"pendingApprovalId":"perm-trunc"},
                    {"id":"s-fail","title":"Old Server Coding","agent":"claude","agentDisplayName":"Claude Code","cwd":"/repo","workspaceLabel":"repo","status":"running","transport":"structured","busy":true,"pendingApprovalsCount":1,"pendingApprovalId":"perm-fail"}
                  ]
                }
                """#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/planner/chats"):
                // Real PlannerChat shape: ONLY awaitingApproval & pendingApprovalId (4 chats -> total 7 pending approvals, exceeding budget of 5).
                return (Data(#"""
                {
                  "chats": [
                    {"id":"p-ok","workspaceName":"Ops","title":"Pocket OK","awaitingApproval":true,"pendingApprovalId":"ap-ok"},
                    {"id":"p-fail","workspaceName":"Ops","title":"Pocket History Fail","awaitingApproval":true,"pendingApprovalId":"ap-fail"},
                    {"id":"p-over1","workspaceName":"Ops","title":"Over Budget 1","awaitingApproval":true,"pendingApprovalId":"ap-over1"},
                    {"id":"p-over2","workspaceName":"Ops","title":"Over Budget 2","awaitingApproval":true,"pendingApprovalId":"ap-over2"}
                  ]
                }
                """#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/sessions/s-ok/permissions"):
                return (Data(#"""
                {
                  "permissions": [{
                    "kind": "permission_request",
                    "id": "perm-ok",
                    "toolName": "Bash",
                    "input": {"command": "git status && pnpm test"},
                    "title": "Run shell command",
                    "displayName": "Bash",
                    "filePath": null,
                    "reason": null,
                    "canAllowForSession": true,
                    "questions": null
                  }]
                }
                """#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/sessions/s-trunc/permissions"):
                let payload = try JSONSerialization.data(withJSONObject: [
                    "permissions": [[
                        "kind": "permission_request",
                        "id": "perm-trunc",
                        "toolName": "Bash",
                        "input": ["command": hugeCmd],
                        "title": "Run huge command",
                        "displayName": "Bash",
                        "filePath": NSNull(),
                        "reason": NSNull(),
                        "canAllowForSession": false,
                        "questions": NSNull(),
                    ]],
                ])
                return (payload, Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/sessions/s-fail/permissions"):
                // Older server or transient failure -> must fail closed (Allow disabled!).
                return (Data(#"{"error":{"code":"not_found"}}"#.utf8), Self.makeHTTPResponse(url: url, status: 404))
            case ("GET", "/h/dev01/api/planner/chats/p-ok/history"):
                return (Data(#"{"events":[{"kind":"permission_request","id":"ap-ok","toolName":"exec_command","displayName":"Exec","title":"Run check","input":{"command":"ls -la"}}]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("GET", "/h/dev01/api/planner/chats/p-fail/history"):
                return (Data(#"{"error":{"code":"internal"}}"#.utf8), Self.makeHTTPResponse(url: url, status: 500))
            case ("POST", "/h/dev01/api/sessions/s-ok/permissions/perm-ok"):
                return (Data(#"{"ok":true}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            case ("POST", "/h/dev01/api/sessions/s-fail/permissions/perm-fail"):
                return (Data(#"{"ok":true}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            default:
                return (Data(#"{"projects":[],"shells":[],"vaults":[]}"#.utf8), Self.makeHTTPResponse(url: url, status: 200))
            }
        }
        transport.sseHandler = { request, _, _ in
            Self.makeHTTPResponse(url: request.url!, status: 200)
        }

        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockFastPathCookieProvider(header: "pocketagent_hub_sid=ok")
        )
        let store = NativeHomeStore(service: client)
        await store.refresh(for: profile)

        XCTAssertEqual(store.pendingApprovals.count, 7)

        // 1. Coding session enriched via real GET /h/dev01/api/sessions/s-ok/permissions -> Allow enabled!
        let codingOk = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "s-ok" }))
        XCTAssertTrue(codingOk.isPreviewLoaded)
        XCTAssertEqual(codingOk.toolName, "Bash")
        XCTAssertEqual(codingOk.inputPreview, "git status && pnpm test")
        XCTAssertFalse(codingOk.isInputTruncated)
        XCTAssertTrue(codingOk.allowsInlineApproval)

        // 2. Coding session with >16 KB command -> loaded, truncated, Allow disabled!
        let codingTrunc = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "s-trunc" }))
        XCTAssertTrue(codingTrunc.isPreviewLoaded)
        XCTAssertTrue(codingTrunc.isInputTruncated)
        XCTAssertFalse(codingTrunc.allowsInlineApproval)

        // 3. Coding session whose /permissions fetch returned 404 -> FAIL CLOSED (Allow disabled)!
        let codingFail = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "s-fail" }))
        XCTAssertFalse(codingFail.isPreviewLoaded)
        XCTAssertNil(codingFail.toolName)
        XCTAssertNil(codingFail.inputPreview)
        XCTAssertFalse(codingFail.allowsInlineApproval)

        // 4. Pocket Agent #4 enriched within budget of 5 -> Allow enabled!
        let pocketOk = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "p-ok" }))
        XCTAssertTrue(pocketOk.isPreviewLoaded)
        XCTAssertEqual(pocketOk.toolName, "Exec")
        XCTAssertEqual(pocketOk.inputPreview, "ls -la")
        XCTAssertTrue(pocketOk.allowsInlineApproval)

        // 5. Pocket Agent #5 whose history fetch failed -> FAIL CLOSED (Allow disabled)!
        let pocketFail = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "p-fail" }))
        XCTAssertFalse(pocketFail.isPreviewLoaded)
        XCTAssertFalse(pocketFail.allowsInlineApproval)

        // 6 & 7. Over-budget approvals (> maxInlineApprovalEnrichments == 5) -> FAIL CLOSED (Allow disabled, never fetched)!
        let over1 = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "p-over1" }))
        let over2 = try XCTUnwrap(store.pendingApprovals.first(where: { $0.sessionID == "p-over2" }))
        XCTAssertFalse(over1.isPreviewLoaded)
        XCTAssertFalse(over1.allowsInlineApproval)
        XCTAssertFalse(over2.isPreviewLoaded)
        XCTAssertFalse(over2.allowsInlineApproval)
        XCTAssertFalse(transport.paths().contains("/h/dev01/api/planner/chats/p-over1/history"))
        XCTAssertFalse(transport.paths().contains("/h/dev01/api/planner/chats/p-over2/history"))

        // Verify store refuses Allow on failed-enrichment & over-budget rows (zero POST), while Deny succeeds!
        let allowFailOutcome = await store.resolveApproval(
            itemID: codingFail.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowFailOutcome, .requiresInApp(route: "#/h/dev01/s/s-fail"))
        XCTAssertFalse(transport.paths().contains("/h/dev01/api/sessions/s-fail/permissions/perm-fail"))

        let allowOverOutcome = await store.resolveApproval(
            itemID: over1.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowOverOutcome, .requiresInApp(route: "#/h/dev01/planner/p-over1"))
        XCTAssertFalse(transport.paths().contains("/h/dev01/api/planner/chats/p-over1/approvals/ap-over1"))

        // Deny on un-enriched coding approval still works immediately.
        let denyFailOutcome = await store.resolveApproval(
            itemID: codingFail.id,
            allow: false,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(denyFailOutcome, .resolved(approvalID: "perm-fail", decision: .deny))

        // Explicit Allow on enriched, bounded coding approval succeeds.
        let allowOkOutcome = await store.resolveApproval(
            itemID: codingOk.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowOkOutcome, .resolved(approvalID: "perm-ok", decision: .allow))
    }

    // MARK: - PA-462: Silent Auto-Refresh, In-Flight Coalescing & Foreground Polling

    @MainActor
    func testNativeHomeStoreSilentRefreshAvoidsLoadingSpinnerAndPreservesDataOnTransientError() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ControlledMockFleetService()

        let initialSession = FleetSessionItem(
            sessionID: "s-1",
            title: "Initial Session",
            agent: "claude",
            agentDisplayName: "Claude",
            cwd: "/repo",
            workspaceLabel: "repo",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: false
        )
        let updatedSession = FleetSessionItem(
            sessionID: "s-2",
            title: "Started On Web",
            agent: "claude",
            agentDisplayName: "Claude",
            cwd: "/repo",
            workspaceLabel: "repo",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true
        )

        service.enqueueResult(.success(NativeFleetSnapshot(sessions: [initialSession])))
        let store = NativeHomeStore(service: service)
        await store.refresh(for: profile)
        XCTAssertTrue(store.hasLoadedOnce)
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(store.sessions.map(\.sessionID), ["s-1"])

        // Silent refresh while gated mid-flight must NEVER toggle isLoading = true.
        let silentGate = AsyncSignalGate()
        service.enqueueGatedResult(
            gate: silentGate,
            result: .success(NativeFleetSnapshot(sessions: [initialSession, updatedSession]))
        )
        let silentTask = Task { @MainActor in
            await store.refresh(for: profile, silent: true)
        }
        await silentGate.waitUntilEntered()
        XCTAssertFalse(store.isLoading, "Silent refresh must not toggle isLoading")
        silentGate.release()
        await silentTask.value

        XCTAssertFalse(store.isLoading)
        XCTAssertNil(store.errorMessage)
        XCTAssertEqual(store.sessions.map(\.sessionID), ["s-1", "s-2"])

        // Transient error on silent refresh preserves existing data and does not set errorMessage.
        service.enqueueResult(.failure(NativeFleetError.networkError("transient timeout")))
        await store.refresh(for: profile, silent: true)
        XCTAssertFalse(store.isLoading)
        XCTAssertNil(store.errorMessage)
        XCTAssertEqual(store.sessions.map(\.sessionID), ["s-1", "s-2"])

        // HTTP 401 on silent refresh still enforces immediate wipe + onUnauthorized handoff.
        var didTriggerUnauthorized = false
        store.onUnauthorized = { didTriggerUnauthorized = true }
        service.enqueueResult(.failure(NativeFleetError.unauthorized))
        await store.refresh(for: profile, silent: true)
        XCTAssertTrue(didTriggerUnauthorized)
        XCTAssertTrue(store.requiresWebLogin)
        XCTAssertTrue(store.sessions.isEmpty)
    }

    @MainActor
    func testNativeHomeStoreCoalescesInFlightRefreshesAndSupersedesOnManualOrHostSwitch() async throws {
        let hubProfile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let service = ControlledMockFleetService()
        let store = NativeHomeStore(service: service)

        let hostA = FleetHostItem(id: "host-a", label: "Host A", enabled: true, isDefault: true, online: true)
        let hostB = FleetHostItem(id: "host-b", label: "Host B", enabled: true, isDefault: false, online: true)
        let sessionA = FleetSessionItem(
            sessionID: "sa-1", title: "Host A Chat", agent: "claude", agentDisplayName: "Claude",
            cwd: "/a", workspaceLabel: "a", transport: .structured, status: "running", isLive: true, isBusy: false
        )
        let sessionB = FleetSessionItem(
            sessionID: "sb-1", title: "Host B Chat", agent: "claude", agentDisplayName: "Claude",
            cwd: "/b", workspaceLabel: "b", transport: .structured, status: "running", isLive: true, isBusy: false
        )

        // 1. Overlapping silent + silent coalesces into a single fetch.
        let gate1 = AsyncSignalGate()
        service.enqueueGatedResult(
            gate: gate1,
            result: .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-a", sessions: [sessionA]))
        )
        let s1 = Task { @MainActor in await store.refresh(for: hubProfile, silent: true) }
        await gate1.waitUntilEntered()
        let s2 = Task { @MainActor in await store.refresh(for: hubProfile, silent: true) }
        await Task.yield()
        XCTAssertEqual(service.fetchCount, 1)
        gate1.release()
        await s1.value
        await s2.value
        XCTAssertEqual(service.fetchCount, 1)
        XCTAssertEqual(store.selectedHostID, "host-a")
        XCTAssertEqual(store.sessions.map(\.sessionID), ["sa-1"])

        // 2. In-flight manual refresh + overlapping silent tick coalesces (no extra fetch, manual preserved).
        let gate2 = AsyncSignalGate()
        service.enqueueGatedResult(
            gate: gate2,
            result: .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-a", sessions: [sessionA]))
        )
        let manualTask = Task { @MainActor in await store.refresh(for: hubProfile, silent: false) }
        await gate2.waitUntilEntered()
        XCTAssertTrue(store.isLoading)
        let overlappingSilent = Task { @MainActor in await store.refresh(for: hubProfile, silent: true) }
        await Task.yield()
        XCTAssertEqual(service.fetchCount, 2)
        gate2.release()
        await manualTask.value
        await overlappingSilent.value
        XCTAssertEqual(service.fetchCount, 2)
        XCTAssertFalse(store.isLoading)

        // 3. In-flight silent refresh on host-a superseded by selectHost("host-b"); late host-a response discarded.
        let slowHostAGate = AsyncSignalGate()
        service.enqueueGatedResult(
            gate: slowHostAGate,
            result: .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-a", sessions: [sessionA]))
        )
        service.enqueueResult(
            .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-b", sessions: [sessionB]))
        )
        let staleSilent = Task { @MainActor in await store.refresh(for: hubProfile, silent: true) }
        await slowHostAGate.waitUntilEntered()

        await store.selectHost("host-b", profile: hubProfile)
        XCTAssertEqual(store.selectedHostID, "host-b")
        XCTAssertEqual(store.sessions.map(\.sessionID), ["sb-1"])

        // Release stale host-a response after host-b already settled; must NOT clobber host-b.
        slowHostAGate.release()
        await staleSilent.value
        XCTAssertEqual(store.selectedHostID, "host-b")
        XCTAssertEqual(store.sessions.map(\.sessionID), ["sb-1"])
        XCTAssertEqual(service.requestedHostIDs.last ?? nil, "host-b")

        // 4. In-flight silent refresh superseded immediately by manual refresh (silent: false).
        let slowSilentGate = AsyncSignalGate()
        let freshSession = FleetSessionItem(
            sessionID: "sb-fresh", title: "Fresh Manual", agent: "claude", agentDisplayName: "Claude",
            cwd: "/b", workspaceLabel: "b", transport: .structured, status: "running", isLive: true, isBusy: true
        )
        service.enqueueGatedResult(
            gate: slowSilentGate,
            result: .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-b", sessions: [sessionB]))
        )
        service.enqueueResult(
            .success(NativeFleetSnapshot(hosts: [hostA, hostB], selectedHostID: "host-b", sessions: [freshSession]))
        )
        let slowSilentTask = Task { @MainActor in await store.refresh(for: hubProfile, silent: true) }
        await slowSilentGate.waitUntilEntered()
        XCTAssertFalse(store.isLoading)

        await store.refresh(for: hubProfile, silent: false)
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(store.sessions.map(\.sessionID), ["sb-fresh"])

        slowSilentGate.release()
        await slowSilentTask.value
        XCTAssertEqual(store.sessions.map(\.sessionID), ["sb-fresh"])
    }

    @MainActor
    func testNativeHomeStoreRefreshIfStaleCooldownAndAppLockSuppression() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let clockBox = LockedDateBox(Date(timeIntervalSince1970: 1_000))
        let service = ControlledMockFleetService()
        service.defaultSnapshot = NativeFleetSnapshot()
        let store = NativeHomeStore(service: service, clock: { clockBox.get() })

        await store.refresh(for: profile)
        XCTAssertEqual(service.fetchCount, 1)

        // Within foreground resume cooldown (1.0 s < 2.5 s) -> suppressed.
        clockBox.advance(by: 1.0)
        let tooSoon = await store.refreshIfStale(
            for: profile,
            minAge: NativeHomeAutoRefreshPolicy.foregroundResumeCooldownSeconds
        )
        XCTAssertFalse(tooSoon)
        XCTAssertEqual(service.fetchCount, 1)

        // Past foreground resume cooldown (3.0 s >= 2.5 s) -> executes silently.
        clockBox.advance(by: 2.0)
        let resumed = await store.refreshIfStale(
            for: profile,
            minAge: NativeHomeAutoRefreshPolicy.foregroundResumeCooldownSeconds
        )
        XCTAssertTrue(resumed)
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(service.fetchCount, 2)

        // Locked state suppresses refreshIfStale completely.
        store.setLocked(true)
        clockBox.advance(by: 60.0)
        let whileLocked = await store.refreshIfStale(for: profile, minAge: 0)
        XCTAssertFalse(whileLocked)
        XCTAssertEqual(service.fetchCount, 2)
    }

    @MainActor
    func testNativeHomeStorePollingTicksSilentlyPausesOfflineAndCancelsOnLockLogoutSwitchDelete() async throws {
        let profile = try Self.makeProfile(url: "https://server.example.com", kind: .standalone)
        let service = ControlledMockFleetService()
        let newSession = FleetSessionItem(
            sessionID: "web-s1", title: "From Web", agent: "claude", agentDisplayName: "Claude",
            cwd: "/repo", workspaceLabel: "repo", transport: .structured, status: "running", isLive: true, isBusy: true
        )
        service.defaultSnapshot = NativeFleetSnapshot(sessions: [newSession])

        var isOnline = true
        var observedCycles: [Int] = []
        let sleepGate = ControlledSleepGate()
        let store = NativeHomeStore(
            service: service,
            sleep: { _ in try await sleepGate.sleepOnce() }
        )

        // 1. Refuses to start while locked.
        store.setLocked(true)
        store.startPolling(
            interval: 10.0,
            profileProvider: { profile },
            isOnlineProvider: { isOnline }
        )
        XCTAssertFalse(store.isPollingActive)
        store.setLocked(false)

        // 2. Starts polling when unlocked, skips while offline, ticks silently when online.
        store.startPolling(
            interval: 10.0,
            profileProvider: { profile },
            isOnlineProvider: { isOnline },
            onPollCycleCompleted: { cycle in
                observedCycles.append(cycle)
            }
        )
        XCTAssertTrue(store.isPollingActive)

        // Tick 1 while offline -> skipped (zero fetches).
        isOnline = false
        await sleepGate.waitUntilSleeping(count: 1)
        sleepGate.releaseNext()
        await sleepGate.waitUntilSleeping(count: 2)
        XCTAssertEqual(service.fetchCount, 0)
        XCTAssertTrue(observedCycles.isEmpty)

        // Tick 2 while online -> silent refresh populates session and notifies cycle 1.
        isOnline = true
        sleepGate.releaseNext()
        await sleepGate.waitUntilSleeping(count: 3)
        XCTAssertEqual(service.fetchCount, 1)
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(store.sessions.map(\.sessionID), ["web-s1"])
        XCTAssertEqual(observedCycles, [1])

        // 3. App Lock immediately cancels active poll task and wipes data.
        store.setLocked(true)
        XCTAssertFalse(store.isPollingActive)
        XCTAssertTrue(store.sessions.isEmpty)
        sleepGate.releaseAll()
        await Task.yield()
        XCTAssertEqual(service.fetchCount, 1)

        // 4. Logout cancels polling immediately.
        store.setLocked(false)
        store.startPolling(interval: 10.0, profileProvider: { profile })
        XCTAssertTrue(store.isPollingActive)
        store.setAuthenticated(false)
        XCTAssertFalse(store.isPollingActive)
        XCTAssertTrue(store.requiresWebLogin)

        // 5. Server switch and server delete cancel polling immediately.
        store.setAuthenticated(true)
        store.startPolling(interval: 10.0, profileProvider: { profile })
        XCTAssertTrue(store.isPollingActive)
        store.handleServerSwitched()
        XCTAssertFalse(store.isPollingActive)

        store.startPolling(interval: 10.0, profileProvider: { profile })
        XCTAssertTrue(store.isPollingActive)
        store.handleServerDeleted()
        XCTAssertFalse(store.isPollingActive)
    }
}

// MARK: - PA-462 Auto-Refresh Test Doubles

private final class LockedDateBox: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ date: Date) {
        self.current = date
    }

    func get() -> Date {
        lock.withLock { current }
    }

    func advance(by seconds: TimeInterval) {
        lock.withLock { current = current.addingTimeInterval(seconds) }
    }
}

private final class AsyncSignalGate: @unchecked Sendable {
    private let lock = NSLock()
    private var entered = false
    private var released = false
    private var enterWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func enterAndWait() async {
        let shouldWait: Bool = lock.withLock {
            entered = true
            let waiters = enterWaiters
            enterWaiters.removeAll()
            for w in waiters { w.resume() }
            return !released
        }
        if !shouldWait { return }
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let alreadyReleased = lock.withLock { () -> Bool in
                if released { return true }
                releaseWaiters.append(cont)
                return false
            }
            if alreadyReleased {
                cont.resume()
            }
        }
    }

    func waitUntilEntered() async {
        let already = lock.withLock { entered }
        if already { return }
        await withCheckedContinuation { cont in
            let resumeNow = lock.withLock { () -> Bool in
                if entered { return true }
                enterWaiters.append(cont)
                return false
            }
            if resumeNow { cont.resume() }
        }
    }

    func release() {
        let waiters = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            released = true
            let list = releaseWaiters
            releaseWaiters.removeAll()
            return list
        }
        for w in waiters { w.resume() }
    }
}

private final class ControlledSleepGate: @unchecked Sendable {
    private let lock = NSLock()
    private var sleepCount = 0
    private var countWaiters: [(Int, CheckedContinuation<Void, Never>)] = []
    private var sleeperWaiters: [(UUID, CheckedContinuation<Void, Error>)] = []

    func sleepOnce() async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                if Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                    return
                }
                let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
                    sleepCount += 1
                    sleeperWaiters.append((id, cont))
                    var matched: [CheckedContinuation<Void, Never>] = []
                    countWaiters.removeAll { target, waiter in
                        if sleepCount >= target {
                            matched.append(waiter)
                            return true
                        }
                        return false
                    }
                    return matched
                }
                for w in toResume { w.resume() }
            }
        } onCancel: {
            let cont: CheckedContinuation<Void, Error>? = lock.withLock {
                if let idx = sleeperWaiters.firstIndex(where: { $0.0 == id }) {
                    return sleeperWaiters.remove(at: idx).1
                }
                return nil
            }
            cont?.resume(throwing: CancellationError())
        }
    }

    func waitUntilSleeping(count: Int) async {
        let already = lock.withLock { sleepCount >= count }
        if already { return }
        await withCheckedContinuation { cont in
            let resumeNow = lock.withLock { () -> Bool in
                if sleepCount >= count { return true }
                countWaiters.append((count, cont))
                return false
            }
            if resumeNow { cont.resume() }
        }
    }

    func releaseNext() {
        let cont: CheckedContinuation<Void, Error>? = lock.withLock {
            sleeperWaiters.isEmpty ? nil : sleeperWaiters.removeFirst().1
        }
        cont?.resume()
    }

    func releaseAll() {
        let list = lock.withLock { () -> [(UUID, CheckedContinuation<Void, Error>)] in
            let items = sleeperWaiters
            sleeperWaiters.removeAll()
            return items
        }
        for (_, cont) in list { cont.resume() }
    }
}

private final class ControlledMockFleetService: NativeFleetService, @unchecked Sendable {
    private enum ScriptedStep {
        case immediate(Result<NativeFleetSnapshot, Error>)
        case gated(AsyncSignalGate, Result<NativeFleetSnapshot, Error>)
    }

    private let lock = NSLock()
    private var steps: [ScriptedStep] = []
    private var _fetchCount = 0
    private var _requestedHostIDs: [String?] = []
    var defaultSnapshot = NativeFleetSnapshot()

    var fetchCount: Int {
        lock.withLock { _fetchCount }
    }

    var requestedHostIDs: [String?] {
        lock.withLock { _requestedHostIDs }
    }

    func enqueueResult(_ result: Result<NativeFleetSnapshot, Error>) {
        lock.withLock { steps.append(.immediate(result)) }
    }

    func enqueueGatedResult(gate: AsyncSignalGate, result: Result<NativeFleetSnapshot, Error>) {
        lock.withLock { steps.append(.gated(gate, result)) }
    }

    func fetchHomeSnapshot(profile: ServerProfile, selectedHostID: String?) async throws -> NativeFleetSnapshot {
        let step: ScriptedStep? = lock.withLock {
            _fetchCount += 1
            _requestedHostIDs.append(selectedHostID)
            return steps.isEmpty ? nil : steps.removeFirst()
        }
        switch step {
        case .immediate(let result):
            return try result.get()
        case .gated(let gate, let result):
            await gate.enterAndWait()
            return try result.get()
        case nil:
            return defaultSnapshot
        }
    }

    func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String?,
        conversationID: String?
    ) async throws -> Bool { pinned }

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
        .resolved(approvalID: item.approvalID ?? "ap", decision: allow ? .allow : .deny)
    }
}

// MARK: - Reconnect Test Doubles

private final class LockedIntBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int?

    func set(_ newValue: Int) {
        lock.withLock { value = newValue }
    }

    func get() -> Int? {
        lock.withLock { value }
    }
}

private final class ReconnectableMockChatService: NativeChatService, @unchecked Sendable {
    struct ConnectCall: Sendable {
        let sessionID: String
        let afterSeq: Int?
        let epoch: String?
    }

    enum SSEStep: Sendable {
        case fail(NativeChatError)
        case hold
    }

    private let lock = NSLock()
    private var _connectCalls: [ConnectCall] = []
    private var _connectScripts: [@Sendable (Int?, String?) -> (NativeStructuredWSFrame?, NativeChatError?)] = []
    private var _latestOnClosed: (@Sendable (NativeChatError?) -> Void)?
    private var _latestSocket: MockStructuredSocket?
    private var _historySequence: [[NativeChatEvent]] = []
    private var _historyFetchCount = 0
    private var _sseSteps: [SSEStep] = []
    private var _sseSubscribeCount = 0

    var connectCalls: [ConnectCall] { lock.withLock { _connectCalls } }
    var latestSocket: MockStructuredSocket? { lock.withLock { _latestSocket } }
    var historyFetchCount: Int { lock.withLock { _historyFetchCount } }
    var sseSubscribeCount: Int { lock.withLock { _sseSubscribeCount } }

    func enqueueConnectScript(_ script: @escaping @Sendable (Int?, String?) -> (NativeStructuredWSFrame?, NativeChatError?)) {
        lock.withLock { _connectScripts.append(script) }
    }

    func setHistorySequence(_ seq: [[NativeChatEvent]]) {
        lock.withLock { _historySequence = seq }
    }

    func setSSEScript(_ steps: [SSEStep]) {
        lock.withLock { _sseSteps = steps }
    }

    func dropLatestSocket(error: NativeChatError?) {
        let cb: (@Sendable (NativeChatError?) -> Void)? = lock.withLock {
            let fn = _latestOnClosed
            _latestOnClosed = nil
            return fn
        }
        cb?(error)
    }

    private func nextHistory() -> [NativeChatEvent] {
        lock.withLock {
            let idx = _historyFetchCount
            _historyFetchCount += 1
            guard !_historySequence.isEmpty else { return [] }
            return _historySequence[min(idx, _historySequence.count - 1)]
        }
    }

    private func nextSSEStep() -> SSEStep {
        lock.withLock {
            let idx = _sseSubscribeCount
            _sseSubscribeCount += 1
            guard !_sseSteps.isEmpty else { return .hold }
            return _sseSteps[min(idx, _sseSteps.count - 1)]
        }
    }

    private func recordConnect(
        sessionID: String,
        afterSeq: Int?,
        epoch: String?,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) -> (MockStructuredSocket, (@Sendable (Int?, String?) -> (NativeStructuredWSFrame?, NativeChatError?))?) {
        lock.withLock {
            let idx = _connectCalls.count
            _connectCalls.append(ConnectCall(sessionID: sessionID, afterSeq: afterSeq, epoch: epoch))
            let sock = MockStructuredSocket()
            _latestSocket = sock
            _latestOnClosed = onClosed
            let script = idx < _connectScripts.count ? _connectScripts[idx] : nil
            return (sock, script)
        }
    }

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        nextHistory()
    }

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        switch nextSSEStep() {
        case .fail(let err):
            throw err
        case .hold:
            try await Task.sleep(nanoseconds: 5_000_000_000)
        }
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
    ) async throws -> Int { 1 }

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
        let (sock, script) = recordConnect(sessionID: sessionID, afterSeq: afterSeq, epoch: epoch, onClosed: onClosed)
        if let script {
            let (frame, err) = script(afterSeq, epoch)
            if let err { throw err }
            if let frame { onFrame(frame) }
        }
        return sock
    }

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String { "att_mock" }

    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
}
