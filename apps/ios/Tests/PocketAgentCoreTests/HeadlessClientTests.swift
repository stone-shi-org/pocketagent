import XCTest
@testable import PocketAgentCore

private struct FakeHeadlessTransport: HeadlessHTTPTransport {
    typealias DataHandler = @Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse)
    typealias SSEHandler = @Sendable (URLRequest, OriginGuard, Int, @Sendable (String) -> Bool) async throws -> HTTPURLResponse

    let dataHandler: DataHandler
    let sseHandler: SSEHandler?

    init(
        dataHandler: @escaping DataHandler,
        sseHandler: SSEHandler? = nil
    ) {
        self.dataHandler = dataHandler
        self.sseHandler = sseHandler
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        try await dataHandler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        if let sseHandler {
            return try await sseHandler(request, originGuard, maxBytes, onLine)
        }
        throw HeadlessClientError.networkUnavailable("SSE handler not configured")
    }
}

private struct StaticCookieProvider: SessionCookieProvider {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

private final class RequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var requests: [URLRequest] = []

    func record(_ req: URLRequest) {
        lock.lock()
        requests.append(req)
        lock.unlock()
    }

    var all: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }
}

private final class LockedRequestBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: URLRequest?

    init(_ initial: URLRequest? = nil) {
        self.value = initial
    }

    func set(_ newValue: URLRequest?) {
        lock.lock()
        value = newValue
        lock.unlock()
    }

    func get() -> URLRequest? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

final class HeadlessClientTests: XCTestCase {
    private var tempRoot: URL!
    private var paths: AppGroupPaths!
    private var queueStore: OfflineCaptureQueueStore!
    private var hintsStore: SharedCaptureHintsStore!
    private var standaloneProfile: ServerProfile!
    private var hubProfile: ServerProfile!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-Headless-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        paths = AppGroupPaths(rootURL: tempRoot)
        queueStore = OfflineCaptureQueueStore(paths: paths)
        hintsStore = SharedCaptureHintsStore(paths: paths)
        standaloneProfile = try ServerProfile(name: "Workbox", urlString: "https://workbox.example.com", kind: .standalone)
        hubProfile = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    private static func httpResponse(url: URL, status: Int, headers: [String: String] = [:]) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    }

    func testCheckStatusResolvesStandaloneAndHubSummaryURLsAndFormatsCountsOnly() async throws {
        let recorder = RequestRecorder()
        let standaloneJSON = """
        {
          "needYou": 1,
          "running": 2,
          "unread": 3,
          "idle": 1,
          "queued": 0,
          "byKind": {
            "coding": { "needYou": 1, "running": 1, "unread": 2, "idle": 1 },
            "pocket": { "needYou": 0, "running": 1, "unread": 1 }
          },
          "computedAt": 1750000000
        }
        """
        let hubJSON = """
        {
          "totals": {
            "needYou": 0,
            "running": 3,
            "unread": 0,
            "idle": 2,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 0, "running": 2, "unread": 0, "idle": 2 },
              "pocket": { "needYou": 0, "running": 1, "unread": 0 }
            }
          },
          "hosts": [
            { "hostId": "mac01", "label": "MacBook", "online": true, "status": "ok", "fetchedAt": 1750000000 },
            { "hostId": "lin01", "label": "Linux", "online": false, "status": "unreachable", "fetchedAt": 1750000000 }
          ],
          "computedAt": 1750000000
        }
        """

        let transport = FakeHeadlessTransport { req, _ in
            recorder.record(req)
            let url = req.url!
            if url.path == "/api/hub/agents/summary" {
                return (Data(hubJSON.utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data(standaloneJSON.utf8), Self.httpResponse(url: url, status: 200))
        }

        let client = HeadlessClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: queueStore,
            hintsStore: hintsStore
        )

        let standalone = try await client.checkStatus(profile: standaloneProfile)
        XCTAssertEqual(standalone.runningAgents, 2)
        XCTAssertEqual(standalone.pendingApprovals, 1)
        XCTAssertEqual(standalone.spokenSummary, "2 agents running, 1 waiting for approval.")

        let hub = try await client.checkStatus(profile: hubProfile)
        XCTAssertEqual(hub.runningAgents, 3)
        XCTAssertEqual(hub.pendingApprovals, 0)
        XCTAssertEqual(hub.onlineHosts, 1)
        XCTAssertEqual(hub.totalHosts, 2)
        XCTAssertEqual(hub.spokenSummary, "3 agents running, no approvals waiting. 1 host is offline.")

        XCTAssertEqual(recorder.all.map { $0.url?.path }, ["/api/agents/summary", "/api/hub/agents/summary"])
        XCTAssertNil(recorder.all[0].value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(recorder.all[0].value(forHTTPHeaderField: "Cookie"), "pocketagent_sid=valid")
    }

    func testRefusesAllHeadlessOperationsWhenLockedOrSignedOutWithZeroNetworkCalls() async throws {
        let recorder = RequestRecorder()
        let transport = FakeHeadlessTransport { req, _ in
            recorder.record(req)
            return (Data(), Self.httpResponse(url: req.url!, status: 200))
        }

        // 1. App Lock locked -> immediate `.appLocked` with "Unlock PocketAgent to continue."
        let lockedClient = HeadlessClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: true),
            queueStore: queueStore,
            hintsStore: hintsStore
        )
        do {
            _ = try await lockedClient.checkStatus(profile: standaloneProfile)
            XCTFail("Expected appLocked")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
            XCTAssertTrue(err.localizedDescription.contains("Unlock PocketAgent to continue"))
        }
        do {
            _ = try await lockedClient.capture(profile: standaloneProfile, text: "hello", destination: .daily)
            XCTFail("Expected appLocked")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
        }
        do {
            _ = try await lockedClient.askPocketAgent(profile: standaloneProfile, prompt: "hi")
            XCTFail("Expected appLocked")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .appLocked)
        }
        XCTAssertEqual(recorder.all.count, 0)
        XCTAssertEqual(queueStore.allItems().count, 0)

        // 2. Signed out (nil cookie) -> immediate `.signedOut` with zero network calls and zero offline queue writes
        let signedOutClient = HeadlessClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(header: nil),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: queueStore,
            hintsStore: hintsStore
        )
        do {
            _ = try await signedOutClient.checkStatus(profile: standaloneProfile)
            XCTFail("Expected signedOut")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .signedOut)
            XCTAssertTrue(err.localizedDescription.contains("Unlock PocketAgent to continue"))
        }
        do {
            _ = try await signedOutClient.capture(profile: standaloneProfile, text: "hello", destination: .daily)
            XCTFail("Expected signedOut")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .signedOut)
        }
        XCTAssertEqual(recorder.all.count, 0)
        XCTAssertEqual(queueStore.allItems().count, 0)

        // 3. HTTP 401 from server -> `.signedOut`
        let unauthorizedClient = HeadlessClient(
            transport: FakeHeadlessTransport { req, _ in
                (Data(), Self.httpResponse(url: req.url!, status: 401))
            },
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=expired"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: queueStore,
            hintsStore: hintsStore
        )
        do {
            _ = try await unauthorizedClient.checkStatus(profile: standaloneProfile)
            XCTFail("Expected signedOut on HTTP 401")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .signedOut)
        }
    }

    func testCaptureDirectAndOfflineQueueFallback() async throws {
        try hintsStore.save(SharedCaptureHints(
            profileID: hubProfile.id,
            hosts: [SharedHostHint(id: "dev01", label: "Dev", isDefault: true)],
            vaultsByHost: ["dev01": [SharedVaultHint(id: "vault-main", name: "Notes")]],
            lastHostID: "dev01",
            lastVaultID: "vault-main"
        ))

        // Online clip succeeds against `/h/dev01/api/notes/vaults/vault-main/clip`
        let recorder = RequestRecorder()
        let onlineClient = HeadlessClient(
            transport: FakeHeadlessTransport { req, _ in
                recorder.record(req)
                return (Data(#"{"deduplicated":false}"#.utf8), Self.httpResponse(url: req.url!, status: 201))
            },
            cookieProvider: StaticCookieProvider(header: "pocketagent_hub_sid=ok"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: queueStore,
            hintsStore: hintsStore
        )

        let clipResult = try await onlineClient.capture(
            profile: hubProfile,
            text: "Great paper",
            urlString: "https://arxiv.org/abs/2501.00001",
            destination: .clip
        )
        if case .sent(let dest, let dedup, let dialog) = clipResult {
            XCTAssertEqual(dest, .clip)
            XCTAssertFalse(dedup)
            XCTAssertEqual(dialog, "Clipped to Notes.")
        } else {
            XCTFail("Expected .sent, got \(clipResult)")
        }
        XCTAssertEqual(recorder.all.first?.url?.path, "/h/dev01/api/notes/vaults/vault-main/clip")

        // Offline capture falls back to `OfflineCaptureQueueStore`
        let offlineClient = HeadlessClient(
            transport: FakeHeadlessTransport { _, _ in
                throw URLError(.notConnectedToInternet)
            },
            cookieProvider: StaticCookieProvider(header: "pocketagent_hub_sid=ok"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: queueStore,
            hintsStore: hintsStore
        )

        let queuedResult = try await offlineClient.capture(
            profile: hubProfile,
            text: "Remember to benchmark latency",
            destination: .daily
        )
        if case .queuedOffline(let dest, let itemID, let dialog) = queuedResult {
            XCTAssertEqual(dest, .daily)
            XCTAssertTrue(dialog.lowercased().contains("offline"))
            let items = queueStore.allItems()
            XCTAssertEqual(items.count, 1)
            XCTAssertEqual(items[0].id, itemID)
            XCTAssertEqual(items[0].hostID, "dev01")
            XCTAssertEqual(items[0].vaultID, "vault-main")
            XCTAssertEqual(items[0].destination, .dailyNote)
            XCTAssertEqual(items[0].text, "Remember to benchmark latency")
        } else {
            XCTFail("Expected .queuedOffline, got \(queuedResult)")
        }
    }

    func testAskPocketAgentResolvesAgentParsesSSEReplyAndNeverAutoApproves() async throws {
        let recorder = RequestRecorder()
        let workspacesJSON = """
        {
          "workspaces": [
            { "id": "ws-default", "name": "General", "isDefault": true },
            { "id": "ws-wiki", "name": "Wiki Mentor", "isDefault": false }
          ]
        }
        """

        // Case 1: Normal completion with interim text ignored + final answer snippet returned
        let okTransport = FakeHeadlessTransport(
            dataHandler: { req, _ in
                recorder.record(req)
                if req.url?.path == "/api/planner/workspaces" {
                    return (Data(workspacesJSON.utf8), Self.httpResponse(url: req.url!, status: 200))
                }
                if req.url?.path == "/api/planner/chats" {
                    let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
                    XCTAssertEqual(body?["workspaceId"] as? String, "ws-wiki")
                    return (Data(#"{"id":"chat-42"}"#.utf8), Self.httpResponse(url: req.url!, status: 201))
                }
                return (Data(), Self.httpResponse(url: req.url!, status: 404))
            },
            sseHandler: { req, _, _, onLine in
                recorder.record(req)
                XCTAssertEqual(req.url?.path, "/api/planner/chats/chat-42/messages")
                let lines = [
                    #"data: {"kind":"text","id":"t1","text":"Let me check...","interim":true}"#,
                    #"data: {"kind":"tool_use","id":"u1","name":"read_file","input":{},"summary":"Read notes"}"#,
                    #"data: {"kind":"text_delta","id":"t2","text":"You have 3 due reviews "}"#,
                    #"data: {"kind":"text","id":"t2","text":"You have 3 due reviews today."}"#,
                    #"data: {"kind":"turn_complete","stopReason":"end_turn","isError":false}"#,
                ]
                for line in lines {
                    if !onLine(line) { break }
                }
                return Self.httpResponse(url: req.url!, status: 200)
            }
        )

        let client = HeadlessClient(
            transport: okTransport,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=ok"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false)
        )
        let answer = try await client.askPocketAgent(
            profile: standaloneProfile,
            prompt: "What is due today?",
            agentName: "wiki mentor"
        )
        XCTAssertEqual(answer.chatID, "chat-42")
        XCTAssertEqual(answer.agentName, "Wiki Mentor")
        XCTAssertFalse(answer.needsApproval)
        XCTAssertEqual(answer.dialog, "You have 3 due reviews today.")

        // Case 2: Permission request -> stops immediately, NEVER calls approval endpoint
        let approvalRecorder = RequestRecorder()
        let approvalTransport = FakeHeadlessTransport(
            dataHandler: { req, _ in
                approvalRecorder.record(req)
                if req.url?.path == "/api/planner/workspaces" {
                    return (Data(workspacesJSON.utf8), Self.httpResponse(url: req.url!, status: 200))
                }
                if req.url?.path == "/api/planner/chats" {
                    return (Data(#"{"id":"chat-99"}"#.utf8), Self.httpResponse(url: req.url!, status: 201))
                }
                return (Data(), Self.httpResponse(url: req.url!, status: 404))
            },
            sseHandler: { req, _, _, onLine in
                approvalRecorder.record(req)
                let lines = [
                    #"data: {"kind":"text_delta","id":"t1","text":"Running tool..."}"#,
                    #"data: {"kind":"permission_request","id":"perm-1","toolName":"run_command","title":"Run git push"}"#,
                    #"data: {"kind":"text","id":"t2","text":"SHOULD NOT BE CONSUMED"}"#,
                ]
                for line in lines {
                    if !onLine(line) { break }
                }
                return Self.httpResponse(url: req.url!, status: 200)
            }
        )
        let approvalClient = HeadlessClient(
            transport: approvalTransport,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=ok"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false)
        )
        let pending = try await approvalClient.askPocketAgent(
            profile: standaloneProfile,
            prompt: "Push the release branch"
        )
        XCTAssertTrue(pending.needsApproval)
        XCTAssertEqual(pending.dialog, "Approval needed — open PocketAgent to review.")
        // Confirm no approval endpoint was ever called.
        XCTAssertFalse(approvalRecorder.all.contains { $0.url?.path.contains("/approvals/") == true })

        // Case 3: Unknown agentName fails explicitly instead of running wrong agent
        do {
            _ = try await client.askPocketAgent(
                profile: standaloneProfile,
                prompt: "Hello",
                agentName: "NonExistentAgent"
            )
            XCTFail("Expected agentNotFound")
        } catch let err as HeadlessClientError {
            XCTAssertEqual(err, .agentNotFound("NonExistentAgent"))
        }
    }

    func testSameOriginRedirectDelegateRefusesCrossOriginRedirects() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let dummyTask = session.dataTask(with: URL(string: "https://hub.example.com/api/agents/summary")!)

        // Same-origin redirect allowed
        let sameReq = URLRequest(url: URL(string: "https://hub.example.com/api/v2/summary")!)
        let sameResp = Self.httpResponse(url: URL(string: "https://hub.example.com/api/agents/summary")!, status: 302)
        let allowedBox = LockedRequestBox()
        delegate.urlSession(session, task: dummyTask, willPerformHTTPRedirection: sameResp, newRequest: sameReq) { req in
            allowedBox.set(req)
        }
        XCTAssertEqual(allowedBox.get()?.url, sameReq.url)
        XCTAssertFalse(delegate.didBlockCrossOriginRedirect)

        // Cross-origin redirect refused (never forwards cookie)
        let evilReq = URLRequest(url: URL(string: "https://evil.example.com/steal")!)
        let blockedBox = LockedRequestBox(evilReq)
        delegate.urlSession(session, task: dummyTask, willPerformHTTPRedirection: sameResp, newRequest: evilReq) { req in
            blockedBox.set(req)
        }
        XCTAssertNil(blockedBox.get())
        XCTAssertTrue(delegate.didBlockCrossOriginRedirect)
    }

    func testAskPocketAgentStreamTimeoutReturnsStillWorkingInsteadOfHanging() async throws {
        let workspacesJSON = """
        {
          "workspaces": [
            { "id": "ws-default", "name": "General", "isDefault": true }
          ]
        }
        """

        let slowTransport = FakeHeadlessTransport(
            dataHandler: { req, _ in
                if req.url?.path == "/api/planner/workspaces" {
                    return (Data(workspacesJSON.utf8), Self.httpResponse(url: req.url!, status: 200))
                }
                if req.url?.path == "/api/planner/chats" {
                    return (Data(#"{"id":"chat-slow"}"#.utf8), Self.httpResponse(url: req.url!, status: 201))
                }
                return (Data(), Self.httpResponse(url: req.url!, status: 404))
            },
            sseHandler: { req, _, _, onLine in
                _ = onLine(#"data: {"kind":"text","id":"t1","text":"Working on it...","interim":true}"#)
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return Self.httpResponse(url: req.url!, status: 200)
            }
        )

        let client = HeadlessClient(
            transport: slowTransport,
            cookieProvider: StaticCookieProvider(header: "pocketagent_sid=ok"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            askStreamTimeoutSeconds: 0.1
        )
        let started = Date()
        let result = try await client.askPocketAgent(
            profile: standaloneProfile,
            prompt: "Run a long analysis"
        )
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.0)
        XCTAssertEqual(result.chatID, "chat-slow")
        XCTAssertTrue(result.timedOut)
        XCTAssertFalse(result.needsApproval)
        XCTAssertTrue(result.dialog.contains("still working"))
        XCTAssertTrue(result.dialog.contains("open PocketAgent"))
    }

    func testSnippetTruncationPreservesMultiScalarEmoji() {
        let longEmoji = String(repeating: "a", count: 10) + "🚀🔥"
        let truncated = HeadlessPlannerStreamOutcome.formatSnippet(longEmoji, maxCodePoints: 11)
        XCTAssertEqual(truncated, "aaaaaaaaaa🚀…")
    }
}
