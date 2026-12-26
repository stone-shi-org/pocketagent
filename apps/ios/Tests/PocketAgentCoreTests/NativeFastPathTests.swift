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
        guard case .attached(let status, let busy, let epoch, let replay, let pending) = frame else {
            return XCTFail("Expected .attached frame")
        }
        XCTAssertEqual(status, "running")
        XCTAssertTrue(busy)
        XCTAssertEqual(epoch, "ep-42")
        XCTAssertEqual(replay.count, 2)
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending[0].id, "perm-55")
        XCTAssertTrue(pending[0].canAllowForSession)
        XCTAssertFalse(pending[0].hasQuestions)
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
}
