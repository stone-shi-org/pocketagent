import Foundation
import XCTest
@testable import PocketAgentCore

private final class MockLauncherHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    var recordedRequests: [URLRequest] = []
    var handler: (@Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse))?

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        let fn = lock.withLock { () -> (@Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse))? in
            recordedRequests.append(request)
            return handler
        }
        guard let fn else {
            throw HeadlessClientError.networkUnavailable("No mock handler configured.")
        }
        return try await fn(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        throw HeadlessClientError.networkUnavailable("Unexpected SSE call.")
    }

    func snapshotRequests() -> [URLRequest] {
        lock.withLock { recordedRequests }
    }
}

private struct MockLauncherCookieProvider: SessionCookieProvider, Sendable {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

final class NativeSessionLauncherTests: XCTestCase {
    private static func makeHTTP(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    private static func makeProfile(url: String = "https://hub.example.com", kind: ServerKind = .hub) throws -> ServerProfile {
        try ServerProfile(name: "Test Server", urlString: url, kind: kind)
    }

    // MARK: - Payload Validation & Default skipPermissions == false

    func testCodingSessionDefaultsToSkipPermissionsFalseAndValidatesWirePayload() throws {
        let draft = NativeCodingSessionLaunchDraft(
            agent: "claude",
            cwd: "/workspace/app",
            transport: .structured,
            model: "  claude-sonnet-4-6  ",
            title: "  Fix build  ",
            cols: 999,
            rows: 2,
            initialPrompt: "  Run tests please  "
        )
        // Default must strictly be false.
        XCTAssertFalse(draft.skipPermissions)

        let claude = NativeLaunchAgentOption(
            id: "claude",
            displayName: "Claude Code",
            available: true,
            transports: [.structured, .terminal],
            defaultTransport: .structured,
            supportsSkipPermissions: true
        )

        let validated = try NativeSessionLauncherValidator.validateCodingSession(
            draft: draft,
            agentOption: claude
        )
        XCTAssertFalse(validated.sessionPayload.skipPermissions)
        XCTAssertEqual(validated.sessionPayload.agent, "claude")
        XCTAssertEqual(validated.sessionPayload.cwd, "/workspace/app")
        XCTAssertEqual(validated.sessionPayload.transport, "structured")
        XCTAssertEqual(validated.sessionPayload.model, "claude-sonnet-4-6")
        XCTAssertEqual(validated.sessionPayload.title, "Fix build")
        XCTAssertEqual(validated.sessionPayload.cols, NativeSessionLauncherLimits.maxCols)
        XCTAssertEqual(validated.sessionPayload.rows, NativeSessionLauncherLimits.minRows)
        XCTAssertEqual(validated.sanitizedInitialPrompt, "Run tests please")
        XCTAssertNil(validated.worktreePayload)

        let json = try JSONEncoder().encode(validated.sessionPayload)
        let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: json) as? [String: Any])
        XCTAssertEqual(dict["skipPermissions"] as? Bool, false)
    }

    func testSkipPermissionsRejectedWhenAgentDoesNotSupportItAndAllowedWhenOptedIn() throws {
        let unsupportedAgent = NativeLaunchAgentOption(
            id: "gemini",
            displayName: "Gemini",
            available: true,
            transports: [.structured],
            defaultTransport: .structured,
            supportsSkipPermissions: false
        )
        let disallowedDraft = NativeCodingSessionLaunchDraft(
            agent: "gemini",
            cwd: "/workspace/app",
            transport: .structured,
            skipPermissions: true
        )
        XCTAssertThrowsError(
            try NativeSessionLauncherValidator.validateCodingSession(
                draft: disallowedDraft,
                agentOption: unsupportedAgent
            )
        ) { error in
            guard case NativeSessionLauncherError.invalidPayload = error else {
                return XCTFail("Expected invalidPayload, got \(error)")
            }
        }

        // Shell strictly forbids skipPermissions and forces terminal transport (dropping initialPrompt).
        let shellDraft = NativeCodingSessionLaunchDraft(
            agent: "shell",
            cwd: "/workspace/app",
            transport: .structured,
            skipPermissions: false,
            initialPrompt: "rm -rf /"
        )
        let shellValidated = try NativeSessionLauncherValidator.validateCodingSession(draft: shellDraft)
        XCTAssertEqual(shellValidated.sessionPayload.transport, "terminal")
        XCTAssertFalse(shellValidated.sessionPayload.skipPermissions)
        XCTAssertNil(shellValidated.sanitizedInitialPrompt, "Raw PTY terminals must never auto-execute initial prompts")

        // Explicit opt-in works when agent supports skipPermissions.
        let supportedAgent = NativeLaunchAgentOption(
            id: "claude",
            displayName: "Claude Code",
            available: true,
            transports: [.structured, .terminal],
            defaultTransport: .structured,
            supportsSkipPermissions: true
        )
        let optInDraft = NativeCodingSessionLaunchDraft(
            agent: "claude",
            cwd: "/workspace/app",
            transport: .structured,
            skipPermissions: true
        )
        let optInValidated = try NativeSessionLauncherValidator.validateCodingSession(
            draft: optInDraft,
            agentOption: supportedAgent
        )
        XCTAssertTrue(optInValidated.sessionPayload.skipPermissions)
    }

    func testWorktreeValidationRejectsEmptyOrMalformedBranchName() throws {
        var badDraft = NativeCodingSessionLaunchDraft(
            agent: "claude",
            cwd: "/workspace/repo",
            worktreeMode: .newWorktree,
            branchMode: .new,
            branchName: "   "
        )
        XCTAssertThrowsError(try NativeSessionLauncherValidator.validateCodingSession(draft: badDraft))

        badDraft.branchName = "feature..escape"
        XCTAssertThrowsError(try NativeSessionLauncherValidator.validateCodingSession(draft: badDraft))

        badDraft.branchName = "feature/pa-393"
        let ok = try NativeSessionLauncherValidator.validateCodingSession(draft: badDraft)
        XCTAssertEqual(ok.worktreePayload?.branchMode, "new")
        XCTAssertEqual(ok.worktreePayload?.branchName, "feature/pa-393")
    }

    func testPocketChatValidationNeverIncludesSkipPermissions() throws {
        let draft = NativePocketChatLaunchDraft(
            hostID: "dev01",
            workspaceID: "ws_default",
            modelID: "model_sonnet",
            title: "  Release prep  ",
            initialPrompt: "  Summarize today's commits  "
        )
        let validated = try NativeSessionLauncherValidator.validatePocketChat(draft: draft)
        XCTAssertEqual(validated.chatPayload.workspaceId, "ws_default")
        XCTAssertEqual(validated.chatPayload.modelId, "model_sonnet")
        XCTAssertEqual(validated.chatPayload.title, "Release prep")
        XCTAssertEqual(validated.sanitizedInitialPrompt, "Summarize today's commits")

        let json = try JSONEncoder().encode(validated.chatPayload)
        let dict = try XCTUnwrap(JSONSerialization.jsonObject(with: json) as? [String: Any])
        XCTAssertNil(dict["skipPermissions"])
    }

    // MARK: - Destination Routing (NativeChat vs NativeTerminal vs WebView)

    func testLaunchResultRoutesStructuredTerminalAndPocketCorrectly() {
        let structured = NativeSessionLaunchResult(
            kind: .codingSession,
            id: "sess-1",
            hostID: "h1",
            title: "Claude",
            agentDisplayName: "Claude Code",
            cwd: "/repo",
            transport: .structured,
            skipPermissionsEnabled: false,
            hashRoute: "#/h/h1/s/sess-1",
            initialPrompt: "Hello"
        )
        if case .nativeChat(let target, let prompt) = structured.destination(useNativeTerminal: true) {
            XCTAssertTrue(target.isCodingSession)
            XCTAssertEqual(prompt, "Hello")
        } else {
            XCTFail("Expected .nativeChat for structured session")
        }

        let terminal = NativeSessionLaunchResult(
            kind: .codingSession,
            id: "sess-pty",
            hostID: nil,
            title: "Shell",
            agentDisplayName: "Shell",
            cwd: "/repo",
            transport: .terminal,
            hashRoute: "#/s/sess-pty"
        )
        if case .nativeTerminal(let target) = terminal.destination(useNativeTerminal: true) {
            XCTAssertTrue(target.isTerminalSession)
        } else {
            XCTFail("Expected .nativeTerminal when PA-394 native terminal is enabled")
        }
        if case .webView(let route, let reason) = terminal.destination(useNativeTerminal: false) {
            XCTAssertEqual(route, "#/s/sess-pty")
            XCTAssertEqual(reason, .terminal)
        } else {
            XCTFail("Expected .webView fallback when native terminal is disabled")
        }

        let pocket = NativeSessionLaunchResult(
            kind: .pocketAgent,
            id: "chat-9",
            hostID: "h1",
            title: "Ops",
            agentDisplayName: "Default",
            hashRoute: "#/h/h1/planner/chat-9",
            initialPrompt: "Check builds"
        )
        if case .nativeChat(let target, let prompt) = pocket.destination(useNativeTerminal: true) {
            XCTAssertTrue(target.isPlannerChat)
            XCTAssertEqual(prompt, "Check builds")
        } else {
            XCTFail("Expected .nativeChat for Pocket Agent chat")
        }
    }

    // MARK: - Authenticated Client, Hub Routing & App Lock Wipe

    @MainActor
    func testHubOptionsFetchLaunchAndAppLockWipe() async throws {
        let profile = try Self.makeProfile(url: "https://hub.example.com", kind: .hub)
        let transport = MockLauncherHTTPTransport()
        transport.handler = { req, _ in
            let url = req.url!
            let path = url.path
            switch (req.httpMethod ?? "GET", path) {
            case ("GET", "/api/hub/hosts"):
                let body = """
                {"hosts":[{"id":"dev01","label":"Dev 01","enabled":true,"isDefault":true,"status":{"online":true,"version":"1.2.3"}}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/workspaces"):
                let body = """
                {"workspaces":[{"path":"/src/app","name":"app","isRoot":true,"isGitRepo":true}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/capabilities"):
                let body = """
                {"capabilitiesVersion":1,"platform":"linux","arch":"x64","osVersion":"6.8","description":"","tags":[],"agents":[{"id":"claude","displayName":"Claude Code","available":true,"setupState":"ready","setupDetail":null,"transports":["structured","terminal"],"structured":true}],"executables":[],"projects":[],"pocketAgents":[{"id":"pa-1","name":"Default","defaultModelId":"m-1","identityPrompt":null,"enabledTools":[],"skills":[]}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/agents"):
                let body = """
                {"agents":[{"id":"claude","displayName":"Claude Code","description":"Claude","available":true,"transports":["structured","terminal"],"defaultTransport":"structured","supportsSkipPermissions":true,"forcesSkipPermissions":false,"defaultModel":"claude-sonnet-4-6","cachedModels":[{"value":"claude-sonnet-4-6","displayName":"Sonnet 4.6"}],"staticModels":[],"providerDisclosure":null},{"id":"shell","displayName":"Shell","description":"PTY","available":true,"transports":["terminal"],"defaultTransport":"terminal","supportsSkipPermissions":false,"forcesSkipPermissions":false,"defaultModel":null,"cachedModels":[],"staticModels":[],"providerDisclosure":null}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/planner/workspaces"):
                let body = """
                {"workspaces":[{"id":"pa-1","name":"Default","path":"/pa","isDefault":true,"defaultModelId":"m-1"}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/planner/models"):
                let body = """
                {"models":[{"id":"m-1","modelId":"gpt-5","label":"GPT-5","capabilities":["chat"]}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("GET", "/h/dev01/api/projects"):
                let body = """
                {"projects":[{"cwd":"/src/app","name":"app","isGitRepo":true,"gitBranch":"main","worktrees":[]}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case ("POST", "/h/dev01/api/sessions"):
                let resp = """
                {"id":"sess-created-1","title":"New Session","agent":"claude","agentDisplayName":"Claude Code","cwd":"/src/app","transport":"structured","skipPermissionsEnabled":false,"adopted":false}
                """
                return (Data(resp.utf8), Self.makeHTTP(url: url, status: 201))
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeSessionLauncherClient(
            transport: transport,
            cookieProvider: MockLauncherCookieProvider(header: "pocketagent_hub_sid=ok")
        )
        let store = NativeSessionLauncherStore(service: client)
        await store.loadOptions(profile: profile, initialKind: .codingSession)

        XCTAssertEqual(store.selectedHostID, "dev01")
        XCTAssertEqual(store.selectedAgentID, "claude")
        XCTAssertEqual(store.selectedWorkspacePath, "/src/app")
        XCTAssertFalse(store.skipPermissions)

        // Turning skipPermissions on then switching agent MUST reset skipPermissions back to false.
        store.skipPermissions = true
        store.selectAgent("shell")
        XCTAssertFalse(store.skipPermissions)
        store.selectAgent("claude")
        XCTAssertFalse(store.skipPermissions)

        store.initialPrompt = "Inspect the failing test"
        let created = await store.submit(profile: profile)
        XCTAssertEqual(created?.id, "sess-created-1")
        XCTAssertEqual(created?.hostID, "dev01")
        XCTAssertEqual(created?.initialPrompt, "Inspect the failing test")
        XCTAssertFalse(created?.skipPermissionsEnabled ?? true)

        let postReq = try XCTUnwrap(transport.snapshotRequests().first(where: { $0.httpMethod == "POST" && $0.url?.path == "/h/dev01/api/sessions" }))
        let postBody = try XCTUnwrap(postReq.httpBody)
        let postDict = try XCTUnwrap(JSONSerialization.jsonObject(with: postBody) as? [String: Any])
        XCTAssertEqual(postDict["skipPermissions"] as? Bool, false)
        XCTAssertEqual(postDict["agent"] as? String, "claude")
        XCTAssertEqual(postDict["cwd"] as? String, "/src/app")

        // Engaging App Lock must wipe all loaded options & drafts immediately.
        store.setLocked(true)
        XCTAssertTrue(store.workspaces.isEmpty)
        XCTAssertTrue(store.agents.isEmpty)
        XCTAssertTrue(store.initialPrompt.isEmpty)
        XCTAssertFalse(store.skipPermissions)
        let lockedSubmit = await store.submit(profile: profile)
        XCTAssertNil(lockedSubmit)
    }

    @MainActor
    func testWorktreeCreationAndPocketChatLaunchEndpoints() async throws {
        let profile = try Self.makeProfile(url: "https://standalone.example.com", kind: .standalone)
        let transport = MockLauncherHTTPTransport()
        transport.handler = { req, _ in
            let url = req.url!
            switch (req.httpMethod ?? "GET", url.path) {
            case ("POST", "/api/projects/worktree"):
                return (Data(#"{"cwd":"/src/app/.worktrees/pa-393","branch":"feature/pa-393"}"#.utf8), Self.makeHTTP(url: url, status: 201))
            case ("POST", "/api/sessions"):
                return (Data(#"{"id":"sess-wt-1","title":"WT Session","agent":"claude","agentDisplayName":"Claude Code","cwd":"/src/app/.worktrees/pa-393","transport":"structured","skipPermissionsEnabled":false}"#.utf8), Self.makeHTTP(url: url, status: 201))
            case ("POST", "/api/planner/chats"):
                return (Data(#"{"id":"pchat-7","workspaceId":"ws-1","workspaceName":"Ops Bot","title":"Daily Check","skipToolApprovalsEnabled":false}"#.utf8), Self.makeHTTP(url: url, status: 201))
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeSessionLauncherClient(
            transport: transport,
            cookieProvider: MockLauncherCookieProvider(header: "pocketagent_sid=ok")
        )

        // 1. New worktree + session launch passes returned worktree cwd into POST /api/sessions.
        let wtDraft = NativeCodingSessionLaunchDraft(
            agent: "claude",
            cwd: "/src/app",
            transport: .structured,
            worktreeMode: .newWorktree,
            branchMode: .new,
            branchName: "feature/pa-393"
        )
        let wtResult = try await client.launchCodingSession(profile: profile, draft: wtDraft)
        XCTAssertEqual(wtResult.id, "sess-wt-1")
        XCTAssertEqual(wtResult.cwd, "/src/app/.worktrees/pa-393")

        let reqs = transport.snapshotRequests()
        XCTAssertEqual(reqs.map { $0.url?.path }, ["/api/projects/worktree", "/api/sessions"])
        let sessBody = try XCTUnwrap(reqs[1].httpBody)
        let sessDict = try XCTUnwrap(JSONSerialization.jsonObject(with: sessBody) as? [String: Any])
        XCTAssertEqual(sessDict["cwd"] as? String, "/src/app/.worktrees/pa-393")
        XCTAssertEqual(sessDict["skipPermissions"] as? Bool, false)

        // 2. Pocket Agent chat creation posts to /api/planner/chats with zero skipPermissions field.
        let paDraft = NativePocketChatLaunchDraft(
            workspaceID: "ws-1",
            modelID: "m-1",
            title: "Daily Check",
            initialPrompt: "Check CI status"
        )
        let paResult = try await client.launchPocketChat(profile: profile, draft: paDraft)
        XCTAssertEqual(paResult.kind, .pocketAgent)
        XCTAssertEqual(paResult.id, "pchat-7")
        XCTAssertEqual(paResult.initialPrompt, "Check CI status")
    }

    // MARK: - Round 1 Rework: Launch Prompt Preservation on Stream / Send Failure

    private final class MockLaunchSocket: NativeStructuredSessionSocket, @unchecked Sendable {
        private let lock = NSLock()
        var sentPrompts: [String] = []
        var failNextSendError: Error?
        var onSendAttempt: (@MainActor @Sendable () -> Void)?

        func sendPrompt(text: String, attachmentIDs: [String]) async throws {
            let hook = lock.withLock { onSendAttempt }
            if let hook {
                await hook()
            }
            let err: Error? = lock.withLock {
                if let e = failNextSendError {
                    failNextSendError = nil
                    return e
                }
                sentPrompts.append(text)
                return nil
            }
            if let err { throw err }
        }

        func sendInterrupt() async throws {}
        func close() {}
    }

    private final class MockLaunchChatService: NativeChatService, @unchecked Sendable {
        var connectError: Error?
        var socket = MockLaunchSocket()
        var plannerSendError: Error?
        var plannerSentMessages: [String] = []

        func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
            []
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
            if let plannerSendError {
                throw plannerSendError
            }
            plannerSentMessages.append(content)
            onEvent(.userPrompt(id: "u-1", text: content, attachmentNames: []))
        }

        func queuePlannerMessage(
            profile: ServerProfile,
            chatID: String,
            hostID: String?,
            content: String,
            attachmentIDs: [String]
        ) async throws -> Int { 1 }

        func cancelPlannerQueuedPrompt(profile: ServerProfile, chatID: String, hostID: String?, promptID: String) async throws {}
        func cancelSessionQueuedPrompt(profile: ServerProfile, sessionID: String, hostID: String?, promptID: String) async throws {}
        func resolvePlannerApproval(profile: ServerProfile, chatID: String, hostID: String?, approvalID: String, choice: NativeChatApprovalChoice, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
        func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}
        func resolveSessionPermission(profile: ServerProfile, sessionID: String, hostID: String?, requestID: String, choice: NativeChatApprovalChoice) async throws {}

        func connectStructuredSession(
            profile: ServerProfile,
            sessionID: String,
            hostID: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
            onClosed: @escaping @Sendable (NativeChatError?) -> Void
        ) async throws -> NativeStructuredSessionSocket {
            if let connectError {
                throw connectError
            }
            return socket
        }

        func uploadAttachment(profile: ServerProfile, hostID: String?, fileName: String, mimeType: String, data: Data) async throws -> String {
            "att-1"
        }

        func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
    }

    @MainActor
    func testLaunchPromptRestoredIntoDraftWhenStreamFailsToConnectAndClearedOnlyOnSuccess() async throws {
        let profile = try Self.makeProfile(url: "https://standalone.example.com", kind: .standalone)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "sess-launch-fail",
            hostID: nil,
            title: "New Session",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )

        let service = MockLaunchChatService()
        service.connectError = NativeChatError.networkError("WebSocket connect failed")
        let slowBackoff = NativeChatReconnectBackoffPolicy(
            baseDelayNs: 60_000_000_000,
            maxDelayNs: 60_000_000_000
        )
        let store = NativeChatStore(service: service, reconnectBackoff: slowBackoff)

        // 1. Queue initial launch prompt, then fail stream connection during `open`.
        store.queueInitialPromptForLaunch(
            "Run swift test and inspect failures",
            profileID: profile.id,
            targetID: target.id
        )
        await store.open(target: target, profile: profile)

        // Prompt must NOT be lost: restored strictly in memory into the draft so user can retry.
        XCTAssertTrue(service.socket.sentPrompts.isEmpty)
        XCTAssertEqual(store.draftText, "Run swift test and inspect failures")
        XCTAssertNotNil(store.errorMessage)

        // 2. When stream subsequently connects, socket.sendPrompt failure STILL preserves draft.
        service.connectError = nil
        service.socket.failNextSendError = NativeChatError.networkError("Write timeout")
        await store.open(target: target, profile: profile)
        XCTAssertEqual(store.draftText, "Run swift test and inspect failures")
        await store.sendDraft(profile: profile)
        XCTAssertTrue(service.socket.sentPrompts.isEmpty)
        XCTAssertEqual(store.draftText, "Run swift test and inspect failures")

        // 3. Successful retry sends the prompt and ONLY THEN clears the draft.
        await store.sendDraft(profile: profile)
        XCTAssertEqual(service.socket.sentPrompts, ["Run swift test and inspect failures"])
        XCTAssertEqual(store.draftText, "")

        // 4. Pocket Agent launch prompt is also restored in memory when POST fails before delivery.
        let paTarget = FastPathTargetSelection.plannerChat(
            chatID: "pchat-fail",
            hostID: nil,
            title: "Ops Bot",
            workspaceName: "Ops"
        )
        service.plannerSendError = NativeChatError.networkError("Server unreachable")
        store.queueInitialPromptForLaunch(
            "Summarize today's CI failures",
            profileID: profile.id,
            targetID: paTarget.id
        )
        await store.open(target: paTarget, profile: profile)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(service.plannerSentMessages.isEmpty)
        XCTAssertEqual(store.draftText, "Summarize today's CI failures")

        // 5. App Lock, logout, server switch, and server delete wipe the restored draft unconditionally.
        store.setLocked(true)
        XCTAssertEqual(store.draftText, "")
        store.setLocked(false)
        // Re-opening after unlock must NOT resurrect the wiped draft.
        service.plannerSendError = nil
        await store.open(target: paTarget, profile: profile)
        XCTAssertEqual(store.draftText, "")

        // Mid-flight App Lock while sendPrompt fails MUST NEVER restore the prompt into draft.
        service.socket.failNextSendError = NativeChatError.networkError("Dropped mid-send")
        service.socket.onSendAttempt = { [weak store] in
            store?.setLocked(true)
        }
        store.queueInitialPromptForLaunch(
            "Secret prompt wiped on lock",
            profileID: profile.id,
            targetID: target.id
        )
        await store.open(target: target, profile: profile)
        XCTAssertEqual(store.draftText, "")

        // Unlock, fail again, then verify logout / server switch / server delete each wipe unconditionally.
        service.socket.onSendAttempt = nil
        store.setLocked(false)
        for wipeAction in ["logout", "switch", "delete"] {
            service.connectError = NativeChatError.networkError("Offline")
            store.queueInitialPromptForLaunch(
                "Prompt before \(wipeAction)",
                profileID: profile.id,
                targetID: target.id
            )
            await store.open(target: target, profile: profile)
            XCTAssertEqual(store.draftText, "Prompt before \(wipeAction)")

            switch wipeAction {
            case "logout":
                store.setAuthenticated(false)
                store.setAuthenticated(true)
            case "switch":
                store.handleServerSwitched()
            default:
                store.handleServerDeleted()
            }
            XCTAssertEqual(store.draftText, "", "Expected \(wipeAction) to wipe restored draft")
        }
    }
}
