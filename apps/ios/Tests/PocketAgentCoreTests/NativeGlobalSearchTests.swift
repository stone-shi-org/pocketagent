import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeGlobalSearchTests: XCTestCase {
    // MARK: - Test Doubles

    private struct StaticCookieProvider: SessionCookieProvider {
        let cookie: String?
        func cookieHeader(for url: URL) async -> String? { cookie }
    }

    private final class MockHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
        typealias Handler = @Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse)

        private let lock = NSLock()
        private var recordedRequests: [URLRequest] = []
        private let handler: Handler

        init(handler: @escaping Handler) {
            self.handler = handler
        }

        var requests: [URLRequest] {
            lock.withLock { recordedRequests }
        }

        func data(
            for request: URLRequest,
            originGuard: OriginGuard
        ) async throws -> (Data, HTTPURLResponse) {
            lock.withLock { recordedRequests.append(request) }
            return try await handler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            throw HeadlessClientError.networkUnavailable("Not used")
        }
    }

    private final class MockGlobalSearchService: NativeGlobalSearchService, @unchecked Sendable {
        private let lock = NSLock()
        private var _transcriptCallCount = 0
        private var _notesCallCount = 0
        private var _statusCallCount = 0
        private var _recordedQueries: [String] = []

        var onSearchTranscripts: (@Sendable (ServerProfile, String, NativeGlobalSearchQueryOptions) async throws -> NativeGlobalSearchTranscriptResponse)?
        var onFetchStatus: (@Sendable (ServerProfile, String?) async throws -> NativeTranscriptSearchStatus)?
        var onSearchNotes: (@Sendable (ServerProfile, String, NativeGlobalSearchQueryOptions) async throws -> NativeGlobalSearchNotesResponse)?

        var transcriptCallCount: Int { lock.withLock { _transcriptCallCount } }
        var notesCallCount: Int { lock.withLock { _notesCallCount } }
        var statusCallCount: Int { lock.withLock { _statusCallCount } }
        var recordedQueries: [String] { lock.withLock { _recordedQueries } }

        func searchTranscripts(
            profile: ServerProfile,
            query: String,
            options: NativeGlobalSearchQueryOptions
        ) async throws -> NativeGlobalSearchTranscriptResponse {
            lock.withLock {
                _transcriptCallCount += 1
                _recordedQueries.append("tx:\(query)")
            }
            if let onSearchTranscripts {
                return try await onSearchTranscripts(profile, query, options)
            }
            return NativeGlobalSearchTranscriptResponse(query: query)
        }

        func fetchTranscriptStatus(
            profile: ServerProfile,
            hostID: String?
        ) async throws -> NativeTranscriptSearchStatus {
            lock.withLock { _statusCallCount += 1 }
            if let onFetchStatus {
                return try await onFetchStatus(profile, hostID)
            }
            return NativeTranscriptSearchStatus(mode: .keyword, state: .idle, sourceCount: 4, chunkCount: 42)
        }

        func searchNotes(
            profile: ServerProfile,
            query: String,
            options: NativeGlobalSearchQueryOptions
        ) async throws -> NativeGlobalSearchNotesResponse {
            lock.withLock {
                _notesCallCount += 1
                _recordedQueries.append("notes:\(query)")
            }
            if let onSearchNotes {
                return try await onSearchNotes(profile, query, options)
            }
            return NativeGlobalSearchNotesResponse(query: query)
        }
    }

    private final class AsyncGate: @unchecked Sendable {
        private let lock = NSLock()
        private var isOpen = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func wait() async {
            await withCheckedContinuation { continuation in
                let shouldResumeImmediately: Bool = lock.withLock {
                    if isOpen { return true }
                    waiters.append(continuation)
                    return false
                }
                if shouldResumeImmediately {
                    continuation.resume()
                }
            }
        }

        func open() {
            let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
                isOpen = true
                let list = waiters
                waiters.removeAll()
                return list
            }
            for waiter in pending {
                waiter.resume()
            }
        }
    }

    private static func makeHTTPResponse(url: String, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(
            url: URL(string: url)!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
    }

    private func makeStandaloneProfile() throws -> ServerProfile {
        try ServerProfile(name: "Dev Server", urlString: "https://dev.example.com", kind: .standalone)
    }

    private func makeHubProfile() throws -> ServerProfile {
        try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
    }

    // MARK: - 1. Standalone & Hub Request Builders

    func testStandaloneRequestBuildersEncodeFiltersDateWindowAndCookieWithoutCache() throws {
        let nowMs: Int64 = 1_750_000_000_000
        let options = NativeGlobalSearchQueryOptions(
            scope: .all,
            hostID: "ignored-in-standalone",
            agentFilter: .claude,
            vaultFilter: "Demo Vault",
            dateWindow: .days7,
            sort: .recent,
            includeHidden: false,
            limit: 25
        )

        let txReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "  auth middleware  ",
            options: options,
            nowMs: nowMs,
            cookieHeader: "pa_session=secret"
        ))
        XCTAssertEqual(txReq.httpMethod, "POST")
        XCTAssertEqual(txReq.url?.absoluteString, "https://dev.example.com/api/transcripts/search")
        XCTAssertEqual(txReq.cachePolicy, .reloadIgnoringLocalCacheData)
        XCTAssertFalse(txReq.httpShouldHandleCookies)
        XCTAssertEqual(txReq.value(forHTTPHeaderField: "Cookie"), "pa_session=secret")
        XCTAssertNil(txReq.value(forHTTPHeaderField: "Origin"))

        let txBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(txReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(txBody["query"] as? String, "auth middleware")
        XCTAssertNil(txBody["hosts"])
        XCTAssertEqual(txBody["kind"] as? String, "coding")
        XCTAssertEqual(txBody["agents"] as? [String], ["claude"])
        XCTAssertEqual((txBody["dateFrom"] as? NSNumber)?.int64Value, nowMs - 7 * 86_400_000)
        XCTAssertEqual(txBody["sort"] as? String, "recent")
        XCTAssertEqual(txBody["groupByChat"] as? Bool, true)
        XCTAssertEqual(txBody["limit"] as? Int, 25)

        // Planner agent filter sets kind = "planner" and omits coding agents list.
        let plannerReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "roadmap",
            options: NativeGlobalSearchQueryOptions(agentFilter: .planner),
            nowMs: nowMs,
            cookieHeader: "pa_session=secret"
        ))
        let plannerBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(plannerReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(plannerBody["kind"] as? String, "planner")
        XCTAssertNil(plannerBody["agents"])

        // Gemini chip queries both agy and gemini agent IDs.
        let geminiReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "diff",
            options: NativeGlobalSearchQueryOptions(agentFilter: .gemini),
            nowMs: nowMs,
            cookieHeader: "pa_session=secret"
        ))
        let geminiBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(geminiReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(geminiBody["agents"] as? [String], ["agy", "gemini"])

        // Standalone status endpoint
        let statusReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
            baseURLString: "https://dev.example.com",
            hostID: nil,
            cookieHeader: "pa_session=secret"
        ))
        XCTAssertEqual(statusReq.httpMethod, "GET")
        XCTAssertEqual(statusReq.url?.absoluteString, "https://dev.example.com/api/transcripts/search/status")

        // Standalone notes search endpoint
        let notesReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.notesSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "nebula",
            options: options,
            cookieHeader: "pa_session=secret"
        ))
        XCTAssertEqual(notesReq.httpMethod, "POST")
        XCTAssertEqual(notesReq.url?.absoluteString, "https://dev.example.com/api/notes/search")
        let notesBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(notesReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(notesBody["query"] as? String, "nebula")
        XCTAssertEqual(notesBody["vaults"] as? [String], ["Demo Vault"])
        XCTAssertNil(notesBody["hosts"])

        // Blank query rejected.
        XCTAssertNil(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "   \n ",
            cookieHeader: "pa_session=secret"
        ))
        XCTAssertNil(NativeGlobalSearchRequestBuilder.notesSearchRequest(
            baseURLString: "https://dev.example.com",
            serverKind: .standalone,
            query: "",
            cookieHeader: "pa_session=secret"
        ))
    }

    func testHubRequestBuildersTargetHubEndpointsAndSanitizeHostFilter() throws {
        let options = NativeGlobalSearchQueryOptions(
            scope: .all,
            hostID: "dev01",
            agentFilter: .codex,
            vaultFilter: "Engineering",
            dateWindow: .days30,
            sort: .relevance,
            limit: 40
        )

        let txReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://hub.example.com",
            serverKind: .hub,
            query: "rollback",
            options: options,
            cookieHeader: "pa_hub=tok"
        ))
        XCTAssertEqual(txReq.url?.absoluteString, "https://hub.example.com/api/hub/transcripts/search")
        let txBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(txReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(txBody["hosts"] as? [String], ["dev01"])
        XCTAssertEqual(txBody["agents"] as? [String], ["codex"])

        let notesReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.notesSearchRequest(
            baseURLString: "https://hub.example.com",
            serverKind: .hub,
            query: "architecture",
            options: options,
            cookieHeader: "pa_hub=tok"
        ))
        XCTAssertEqual(notesReq.url?.absoluteString, "https://hub.example.com/api/hub/notes/search")
        let notesBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(notesReq.httpBody)) as? [String: Any]
        )
        XCTAssertEqual(notesBody["hosts"] as? [String], ["dev01"])
        XCTAssertEqual(notesBody["vaults"] as? [String], ["Engineering"])

        // Hub per-host status route
        let statusReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            cookieHeader: "pa_hub=tok"
        ))
        XCTAssertEqual(statusReq.url?.absoluteString, "https://hub.example.com/h/dev01/api/transcripts/search/status")

        // Path-traversal host ID is stripped cleanly.
        let unsafeOptions = NativeGlobalSearchQueryOptions(hostID: "../evil")
        let safeReq = try XCTUnwrap(NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: "https://hub.example.com",
            serverKind: .hub,
            query: "safe",
            options: unsafeOptions,
            cookieHeader: "pa_hub=tok"
        ))
        let safeBody = try XCTUnwrap(
            try JSONSerialization.jsonObject(with: XCTUnwrap(safeReq.httpBody)) as? [String: Any]
        )
        XCTAssertNil(safeBody["hosts"])
    }

    // MARK: - 2. Standalone & Hub Response Decoding

    func testStandaloneTranscriptAndNotesResponseDecodingAndTargetResolution() throws {
        let txJSON = """
        {
          "query": "sqlite fts5",
          "mode": "hybrid",
          "degradedReason": null,
          "status": {
            "mode": "embeddings",
            "state": "idle",
            "sourceCount": 14,
            "chunkCount": 210,
            "embeddedCount": 210,
            "pendingEmbeddings": 0,
            "backfill": {
              "pending": 0,
              "completed": 14,
              "failed": 0,
              "running": false,
              "lastError": null
            },
            "embeddingConfigured": true,
            "embeddingProviderLabel": "OpenAI",
            "embeddingBaseUrl": "https://api.openai.com/v1",
            "embeddingModelId": "text-embedding-3-small",
            "embeddingMaxAgeDays": 90,
            "degradedError": null
          },
          "hits": [
            {
              "sourceKey": "claude:sess-1",
              "kind": "coding",
              "agent": "claude",
              "agentDisplayName": "Claude Code",
              "title": "Build FTS5 Index",
              "sessionId": "sess-1",
              "conversationId": "conv-1",
              "plannerChatId": null,
              "plannerWorkspaceId": null,
              "plannerWorkspaceName": null,
              "cwd": "/srv/repo",
              "workspaceLabel": "pocketagent",
              "gitBranch": "feat/search",
              "live": true,
              "turnIndex": 3,
              "eventId": "evt-42",
              "turnAt": 1750000000000,
              "updatedAt": 1750000005000,
              "snippet": "Added <mark>SQLite FTS5</mark> chunker with BM25 ranking",
              "toolSummary": "Edit chunker.ts",
              "score": 0.94,
              "matchType": "hybrid",
              "additionalMatches": 2
            },
            {
              "sourceKey": "planner:chat-9",
              "kind": "planner",
              "agent": "planner",
              "agentDisplayName": "Pocket Agent",
              "title": "Release Plan",
              "sessionId": null,
              "conversationId": null,
              "plannerChatId": "chat-9",
              "plannerWorkspaceId": "ws-1",
              "plannerWorkspaceName": "Engineering",
              "cwd": null,
              "workspaceLabel": null,
              "gitBranch": null,
              "live": false,
              "turnIndex": 1,
              "eventId": "msg-7",
              "turnAt": 1749999000000,
              "updatedAt": 1749999000000,
              "snippet": "Verify <mark>SQLite</mark> migrations",
              "toolSummary": null,
              "score": 0.81,
              "matchType": "keyword",
              "additionalMatches": 0
            }
          ]
        }
        """

        let txDecoded = try NativeGlobalSearchDecoder.decodeTranscriptSearch(
            from: Data(txJSON.utf8),
            isHub: false
        )
        XCTAssertEqual(txDecoded.query, "sqlite fts5")
        XCTAssertEqual(txDecoded.mode, .hybrid)
        XCTAssertEqual(txDecoded.status?.sourceCount, 14)
        XCTAssertEqual(txDecoded.status?.chunkCount, 210)
        XCTAssertNil(txDecoded.status?.compactStatusNotice)
        XCTAssertEqual(txDecoded.hits.count, 2)

        let firstHit = txDecoded.hits[0]
        XCTAssertEqual(firstHit.turnIndex, 3)
        XCTAssertEqual(firstHit.eventID, "evt-42")
        XCTAssertEqual(firstHit.additionalMatches, 2)
        XCTAssertEqual(firstHit.matchType, .hybrid)
        if case .codingSession(let sid, let hid, _, _, _, let live, _) = firstHit.resolveNativeTarget() {
            XCTAssertEqual(sid, "sess-1")
            XCTAssertNil(hid)
            XCTAssertTrue(live)
        } else {
            XCTFail("Expected live codingSession target")
        }
        XCTAssertEqual(firstHit.fullWebHashRoute(), "#/s/sess-1?turn=3&event=evt-42")

        let secondHit = txDecoded.hits[1]
        if case .plannerChat(let cid, _, _, let ws, _) = secondHit.resolveNativeTarget() {
            XCTAssertEqual(cid, "chat-9")
            XCTAssertEqual(ws, "Engineering")
        } else {
            XCTFail("Expected plannerChat target")
        }
        XCTAssertEqual(secondHit.fullWebHashRoute(), "#/planner/chat-9?turn=1&event=msg-7")

        let notesJSON = """
        {
          "query": "nebula",
          "mode": "keyword",
          "degradedReason": null,
          "vaultsSearched": [
            { "id": "v1", "name": "Demo Vault", "indexMode": "keyword", "searchMode": "keyword", "degradedReason": null }
          ],
          "results": [
            {
              "vaultId": "v1",
              "vault": "Demo Vault",
              "path": "projects/nebula.md",
              "kind": "markdown",
              "version": "sha-123",
              "ordinal": 0,
              "location": "§Architecture",
              "snippet": "Project Nebula uses a zero-WebView native shell.",
              "score": 0.91,
              "matchType": "keyword"
            },
            {
              "vaultId": "v1",
              "vault": "Demo Vault",
              "path": ".obsidian/app.json",
              "kind": "markdown",
              "version": "sha-bad",
              "ordinal": 1,
              "location": "",
              "snippet": "protected",
              "score": 0.5,
              "matchType": "keyword"
            }
          ]
        }
        """

        let notesDecoded = try NativeGlobalSearchDecoder.decodeNotesSearch(
            from: Data(notesJSON.utf8),
            isHub: false
        )
        XCTAssertEqual(notesDecoded.vaultNamesSearched, ["Demo Vault"])
        // Protected `.obsidian/` entry is filtered out automatically.
        XCTAssertEqual(notesDecoded.hits.count, 1)
        let noteHit = notesDecoded.hits[0]
        XCTAssertEqual(noteHit.displayTitle, "nebula")
        XCTAssertEqual(noteHit.location, "§Architecture")
        if case .notesVault(let vid, let hid, let name, let initialPath) = noteHit.resolveNativeTarget() {
            XCTAssertEqual(vid, "v1")
            XCTAssertNil(hid)
            XCTAssertEqual(name, "Demo Vault")
            XCTAssertEqual(initialPath, "projects/nebula.md")
        } else {
            XCTFail("Expected notesVault target with initialNotePath")
        }
    }

    func testHubResponsesDecodeHealthyHitsAlongsideErrorsAndUnsupportedHosts() throws {
        let hubTxJSON = """
        {
          "query": "deploy",
          "hits": [
            {
              "host": "prod01",
              "hostLabel": "Prod 01",
              "deepLink": "/#/h/prod01/chat/conv-99?turn=2&event=ev-9",
              "sourceKey": "claude:conv-99",
              "kind": "coding",
              "agent": "claude",
              "agentDisplayName": "Claude Code",
              "title": "Blue/Green Deploy",
              "sessionId": null,
              "conversationId": "conv-99",
              "plannerChatId": null,
              "plannerWorkspaceId": null,
              "plannerWorkspaceName": null,
              "cwd": "/srv/app",
              "workspaceLabel": "app",
              "gitBranch": "main",
              "live": false,
              "turnIndex": 2,
              "eventId": "ev-9",
              "turnAt": 1750000100000,
              "updatedAt": 1750000100000,
              "snippet": "Completed <mark>deploy</mark> rollout cleanly",
              "toolSummary": null,
              "score": 0.95,
              "matchType": "keyword",
              "additionalMatches": 1
            }
          ],
          "unsupported": [
            { "host": "legacy01", "label": "Legacy Box", "reason": "Upgrade host to support transcript search." }
          ],
          "errors": [
            { "host": "offline02", "label": "Offline Mac", "error": "Connection timed out." }
          ],
          "hostsSearched": [
            { "host": "prod01", "label": "Prod 01", "status": "ok", "hitCount": 1, "searchMode": "keyword" },
            { "host": "legacy01", "label": "Legacy Box", "status": "unsupported", "hitCount": 0, "reason": "Upgrade host" },
            { "host": "offline02", "label": "Offline Mac", "status": "error", "hitCount": 0, "reason": "Timeout" }
          ]
        }
        """

        let decodedTx = try NativeGlobalSearchDecoder.decodeTranscriptSearch(
            from: Data(hubTxJSON.utf8),
            isHub: true
        )
        XCTAssertEqual(decodedTx.hits.count, 1)
        XCTAssertEqual(decodedTx.hits[0].hostID, "prod01")
        XCTAssertEqual(decodedTx.hits[0].hostLabel, "Prod 01")
        XCTAssertEqual(decodedTx.hits[0].fullWebHashRoute(), "#/h/prod01/chat/conv-99?turn=2&event=ev-9")
        if case .conversation(let cid, let hid, _, _, _) = decodedTx.hits[0].resolveNativeTarget() {
            XCTAssertEqual(cid, "conv-99")
            XCTAssertEqual(hid, "prod01")
        } else {
            XCTFail("Expected historical Claude conversation target")
        }
        XCTAssertEqual(decodedTx.hostIssues.count, 2)
        XCTAssertTrue(decodedTx.hostIssues.contains { $0.kind == .error && $0.hostID == "offline02" })
        XCTAssertTrue(decodedTx.hostIssues.contains { $0.kind == .unsupported && $0.hostID == "legacy01" })

        let hubNotesJSON = """
        {
          "query": "deploy",
          "results": [
            {
              "host": "prod01",
              "hostLabel": "Prod 01",
              "vaultId": "v-ops",
              "vault": "Ops Runbooks",
              "path": "runbooks/deploy.md",
              "kind": "markdown",
              "version": "v1",
              "ordinal": 0,
              "location": "§Checklist",
              "snippet": "Verify canary metrics before deploy promotion.",
              "score": 0.88,
              "matchType": "keyword",
              "deepLink": "/#/h/prod01/notes/v-ops/runbooks/deploy.md"
            }
          ],
          "unsupported": [],
          "errors": [
            { "host": "offline02", "label": "Offline Mac", "error": "Host unreachable." }
          ],
          "hostsSearched": [
            {
              "host": "prod01",
              "label": "Prod 01",
              "status": "ok",
              "hitCount": 1,
              "vaultsSearched": [{ "id": "v-ops", "name": "Ops Runbooks" }]
            }
          ]
        }
        """

        let decodedNotes = try NativeGlobalSearchDecoder.decodeNotesSearch(
            from: Data(hubNotesJSON.utf8),
            isHub: true
        )
        XCTAssertEqual(decodedNotes.hits.count, 1)
        XCTAssertEqual(decodedNotes.hits[0].hostID, "prod01")
        XCTAssertEqual(decodedNotes.hits[0].fullWebHashRoute(), "#/h/prod01/notes/v-ops/runbooks/deploy.md")
        XCTAssertEqual(decodedNotes.vaultNamesSearched, ["Ops Runbooks"])
        XCTAssertEqual(decodedNotes.hostIssues.count, 1)
        XCTAssertEqual(decodedNotes.hostIssues[0].hostID, "offline02")
    }

    // MARK: - 3. Safe Highlighted Snippet Parsing

    func testSnippetParserSplitsMarksAndHighlightsPlainNotesSafelyWithoutHTML() {
        let marked = GlobalSearchSnippetParser.parse(
            "Fixed <mark>OAuth</mark> refresh and <script>alert(1)</script> <mark>cookie</mark> path"
        )
        XCTAssertEqual(marked, [
            GlobalSearchSnippetSegment(text: "Fixed ", isHighlighted: false),
            GlobalSearchSnippetSegment(text: "OAuth", isHighlighted: true),
            GlobalSearchSnippetSegment(text: " refresh and <script>alert(1)</script> ", isHighlighted: false),
            GlobalSearchSnippetSegment(text: "cookie", isHighlighted: true),
            GlobalSearchSnippetSegment(text: " path", isHighlighted: false),
        ])

        // Unclosed <mark> stays plain text rather than crashing or dropping characters.
        let unclosed = GlobalSearchSnippetParser.parse("Hello <mark>unclosed")
        XCTAssertEqual(unclosed, [
            GlobalSearchSnippetSegment(text: "Hello <mark>unclosed", isHighlighted: false),
        ])

        // Notes plain excerpt falls back to case-insensitive term highlighting.
        let notesSegments = GlobalSearchSnippetParser.parse(
            "Project Nebula uses SwiftUI search.",
            fallbackHighlightQuery: "nebula swiftui"
        )
        XCTAssertEqual(notesSegments.filter(\.isHighlighted).map(\.text), ["Nebula", "SwiftUI"])
        XCTAssertEqual(notesSegments.map(\.text).joined(), "Project Nebula uses SwiftUI search.")
    }

    // MARK: - 4. OriginGuard, Redirect Refusal & Auth Checks

    func testClientRefusesCrossOriginRedirectsAndMissingCookies() async throws {
        let profile = try makeStandaloneProfile()

        // Missing cookie fails closed with zero network calls.
        let spyTransport = MockHTTPTransport { _, _ in
            XCTFail("Transport must not be called when cookie is missing")
            return (Data(), HTTPURLResponse())
        }
        let noCookieClient = NativeGlobalSearchClient(
            transport: spyTransport,
            cookieProvider: StaticCookieProvider(cookie: nil)
        )
        do {
            _ = try await noCookieClient.searchTranscripts(
                profile: profile,
                query: "hello",
                options: NativeGlobalSearchQueryOptions()
            )
            XCTFail("Expected unauthorized")
        } catch let err as NativeGlobalSearchError {
            XCTAssertEqual(err, .unauthorized)
        }
        XCTAssertTrue(spyTransport.requests.isEmpty)

        // Cross-origin redirect maps strictly to `.crossOriginRedirectRefused`.
        let redirectTransport = MockHTTPTransport { _, _ in
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let redirectClient = NativeGlobalSearchClient(
            transport: redirectTransport,
            cookieProvider: StaticCookieProvider(cookie: "pa_session=ok")
        )
        do {
            _ = try await redirectClient.searchNotes(
                profile: profile,
                query: "hello",
                options: NativeGlobalSearchQueryOptions()
            )
            XCTFail("Expected crossOriginRedirectRefused")
        } catch let err as NativeGlobalSearchError {
            XCTAssertEqual(err, .crossOriginRedirectRefused)
        }

        // HTTP 404 maps to `.unsupported`.
        let notFoundTransport = MockHTTPTransport { req, _ in
            (Data(#"{"error":{"message":"Not found"}}"#.utf8), Self.makeHTTPResponse(url: req.url!.absoluteString, status: 404))
        }
        let notFoundClient = NativeGlobalSearchClient(
            transport: notFoundTransport,
            cookieProvider: StaticCookieProvider(cookie: "pa_session=ok")
        )
        do {
            _ = try await notFoundClient.searchTranscripts(
                profile: profile,
                query: "hello",
                options: NativeGlobalSearchQueryOptions()
            )
            XCTFail("Expected unsupported")
        } catch let err as NativeGlobalSearchError {
            if case .unsupported = err {
                // expected
            } else {
                XCTFail("Unexpected error: \(err)")
            }
        }
    }

    // MARK: - 5. Store Partial-Host & Partial-Source Failure Resilience

    @MainActor
    func testStorePreservesHealthyResultsDuringPartialHostAndPartialSourceFailures() async throws {
        let hubProfile = try makeHubProfile()
        let service = MockGlobalSearchService()

        service.onSearchTranscripts = { _, query, _ in
            NativeGlobalSearchTranscriptResponse(
                query: query,
                hits: [
                    NativeGlobalSearchTranscriptHit(
                        sourceKey: "claude:s1",
                        kind: "coding",
                        agent: "claude",
                        agentDisplayName: "Claude Code",
                        title: "Healthy Host Chat",
                        sessionID: "s1",
                        isLive: true,
                        turnIndex: 1,
                        snippet: "Matched <mark>phoenix</mark> pipeline",
                        hostID: "host-a",
                        hostLabel: "Host A"
                    ),
                ],
                hostIssues: [
                    NativeGlobalSearchHostIssue(
                        kind: .error,
                        source: .transcripts,
                        hostID: "host-b",
                        hostLabel: "Host B",
                        message: "Host offline"
                    ),
                ]
            )
        }

        // Notes endpoint completely fails while Transcripts succeeds on Host A.
        service.onSearchNotes = { _, _, _ in
            throw NativeGlobalSearchError.networkError("Notes gateway timed out")
        }

        let store = NativeGlobalSearchStore(service: service, debounceNanoseconds: 0)
        store.query = "phoenix"
        await store.searchImmediately(profile: hubProfile)

        XCTAssertFalse(store.isSearching)
        XCTAssertTrue(store.hasExecutedSearch)
        XCTAssertNil(store.errorMessage)
        XCTAssertEqual(store.transcriptHits.count, 1)
        XCTAssertEqual(store.transcriptHits.first?.hostID, "host-a")
        XCTAssertTrue(store.noteHits.isEmpty)
        XCTAssertEqual(store.hostErrorIssues.count, 1)
        XCTAssertEqual(store.hostErrorIssues.first?.hostID, "host-b")
        XCTAssertEqual(store.sourceWarnings.count, 1)
        XCTAssertTrue(store.sourceWarnings[0].contains("Notes search unavailable"))

        // Scope `.notes` only calls notes endpoint; scope `.chats` only calls transcripts.
        store.scope = .chats
        await store.searchImmediately(profile: hubProfile)
        XCTAssertEqual(service.transcriptCallCount, 2)
        XCTAssertEqual(service.notesCallCount, 1)
    }

    // MARK: - 6. Debounce & Query Cancellation

    @MainActor
    func testStoreCancelsStaleSearchAndPreventsSlowResponseFromOverwritingNewerQuery() async throws {
        let profile = try makeStandaloneProfile()
        let service = MockGlobalSearchService()

        let slowStartedGate = AsyncGate()
        let slowReleaseGate = AsyncGate()

        service.onSearchTranscripts = { _, query, _ in
            if query == "alpha" {
                slowStartedGate.open()
                await slowReleaseGate.wait()
                return NativeGlobalSearchTranscriptResponse(
                    query: query,
                    hits: [
                        NativeGlobalSearchTranscriptHit(
                            sourceKey: "stale",
                            kind: "coding",
                            agent: "claude",
                            agentDisplayName: "Claude",
                            title: "Stale Alpha Hit",
                            sessionID: "s-stale",
                            snippet: "stale"
                        ),
                    ]
                )
            }
            return NativeGlobalSearchTranscriptResponse(
                query: query,
                hits: [
                    NativeGlobalSearchTranscriptHit(
                        sourceKey: "fresh",
                        kind: "coding",
                        agent: "claude",
                        agentDisplayName: "Claude",
                        title: "Fresh Beta Hit",
                        sessionID: "s-fresh",
                        snippet: "fresh <mark>beta</mark>"
                    ),
                ]
            )
        }
        service.onSearchNotes = { _, query, _ in
            NativeGlobalSearchNotesResponse(query: query)
        }

        let store = NativeGlobalSearchStore(service: service, debounceNanoseconds: 20_000_000)
        store.query = "alpha"
        store.scheduleSearch(profile: profile)

        await slowStartedGate.wait()

        // User types a new query before "alpha" finishes.
        store.query = "beta"
        await store.searchImmediately(profile: profile)

        // Release the slow stale "alpha" request AFTER "beta" has already populated results.
        slowReleaseGate.open()
        try? await Task.sleep(nanoseconds: 40_000_000)

        XCTAssertEqual(store.transcriptHits.map(\.sourceKey), ["fresh"])
        XCTAssertEqual(store.transcriptHits.first?.title, "Fresh Beta Hit")
    }

    // MARK: - 7. App Lock, Logout, Server Switch & Delete Memory Wipes

    @MainActor
    func testAppLockLogoutServerSwitchAndDeleteImmediatelyWipeAllSearchMemory() async throws {
        XCTAssertTrue(AppLockPolicy.allowsGlobalSearchPresentation(isLocked: false))
        XCTAssertTrue(AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsGlobalSearchPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked: true))

        let profile = try makeStandaloneProfile()
        let service = MockGlobalSearchService()
        service.onSearchTranscripts = { _, query, _ in
            NativeGlobalSearchTranscriptResponse(
                query: query,
                mode: .keyword,
                status: NativeTranscriptSearchStatus(mode: .keyword, state: .idle, sourceCount: 3, chunkCount: 9),
                hits: [
                    NativeGlobalSearchTranscriptHit(
                        sourceKey: "claude:1",
                        kind: "coding",
                        agent: "claude",
                        agentDisplayName: "Claude",
                        title: "Secret Production Chat",
                        sessionID: "s1",
                        snippet: "Sensitive <mark>token</mark> snippet"
                    ),
                ]
            )
        }
        service.onSearchNotes = { _, query, _ in
            NativeGlobalSearchNotesResponse(
                query: query,
                vaultNamesSearched: ["Private Vault"],
                hits: [
                    NativeGlobalSearchNoteHit(
                        vaultID: "v1",
                        vaultName: "Private Vault",
                        path: "secret.md",
                        snippet: "Private note excerpt"
                    ),
                ]
            )
        }

        let store = NativeGlobalSearchStore(service: service, debounceNanoseconds: 0)
        store.seedKnownVaultNames(["Private Vault"])
        store.query = "token"
        store.agentFilter = .claude
        store.dateWindow = .days7
        await store.searchImmediately(profile: profile)

        XCTAssertEqual(store.transcriptHits.count, 1)
        XCTAssertEqual(store.noteHits.count, 1)
        XCTAssertNotNil(store.transcriptStatus)
        XCTAssertEqual(store.discoveredVaultNames, ["Private Vault"])

        // 1) App Lock immediately wipes everything and blocks network calls.
        let callsBeforeLock = service.transcriptCallCount + service.notesCallCount
        store.setLocked(true)
        XCTAssertEqual(store.query, "")
        XCTAssertTrue(store.transcriptHits.isEmpty)
        XCTAssertTrue(store.noteHits.isEmpty)
        XCTAssertNil(store.transcriptStatus)
        XCTAssertTrue(store.discoveredVaultNames.isEmpty)
        XCTAssertEqual(store.agentFilter, .all)
        XCTAssertEqual(store.dateWindow, .any)
        XCTAssertFalse(store.hasExecutedSearch)

        store.query = "should-not-run"
        store.scheduleSearch(profile: profile)
        await store.searchImmediately(profile: profile)
        await store.refreshTranscriptStatus(profile: profile)
        XCTAssertEqual(service.transcriptCallCount + service.notesCallCount, callsBeforeLock)
        XCTAssertEqual(service.statusCallCount, 0)
        XCTAssertEqual(store.query, "")

        // 2) Unlock + repopulate, then Logout (`setAuthenticated(false)`) wipes everything.
        store.setLocked(false)
        store.query = "token"
        await store.searchImmediately(profile: profile)
        XCTAssertEqual(store.transcriptHits.count, 1)

        store.setAuthenticated(false)
        XCTAssertEqual(store.query, "")
        XCTAssertTrue(store.transcriptHits.isEmpty)
        XCTAssertTrue(store.noteHits.isEmpty)
        XCTAssertTrue(store.requiresWebLogin)

        // 3) Server switch wipes everything.
        store.setAuthenticated(true)
        store.query = "token"
        await store.searchImmediately(profile: profile)
        XCTAssertEqual(store.noteHits.count, 1)
        store.handleServerSwitched()
        XCTAssertEqual(store.query, "")
        XCTAssertTrue(store.transcriptHits.isEmpty)
        XCTAssertTrue(store.noteHits.isEmpty)

        // 4) Server delete wipes everything.
        store.query = "token"
        await store.searchImmediately(profile: profile)
        XCTAssertEqual(store.transcriptHits.count, 1)
        store.handleServerDeleted()
        XCTAssertEqual(store.query, "")
        XCTAssertTrue(store.transcriptHits.isEmpty)
        XCTAssertTrue(store.noteHits.isEmpty)

        // 5) 401 unauthorized response triggers wipe + `onUnauthorized`.
        var unauthorizedCalled = false
        store.onUnauthorized = { unauthorizedCalled = true }
        service.onSearchTranscripts = { _, _, _ in throw NativeGlobalSearchError.unauthorized }
        store.query = "token"
        await store.searchImmediately(profile: profile)
        XCTAssertTrue(unauthorizedCalled)
        XCTAssertTrue(store.requiresWebLogin)
        XCTAssertEqual(store.query, "")
        XCTAssertTrue(store.transcriptHits.isEmpty)
        XCTAssertTrue(store.noteHits.isEmpty)
    }

    // MARK: - 8. Chat Turn Jump Resolution

    func testChatJumpTargetResolverMatchesEventIDFirstThenTurnIndex() {
        let profileID = UUID()
        let timeline: [NativeChatTimelineItem] = [
            .message(id: "u_1", role: .user, text: "First question", attachmentNames: [], isStreaming: false, isInterim: false),
            .message(id: "t_1", role: .assistant, text: "First answer", attachmentNames: [], isStreaming: false, isInterim: false),
            .message(id: "u_2", role: .user, text: "Second question", attachmentNames: [], isStreaming: false, isInterim: false),
            .toolCall(NativeChatToolCallItem(id: "tool-9", name: "Bash", summary: "Run tests")),
            .message(id: "t_2", role: .assistant, text: "Second answer", attachmentNames: [], isStreaming: false, isInterim: false),
        ]

        // Matches unprefixed eventID against `u_2`.
        let byEvent = NativeChatStore.resolveJumpTargetTimelineItemID(
            in: timeline,
            target: NativeChatJumpTarget(profileID: profileID, targetID: "s1", turnIndex: 0, eventID: "2")
        )
        XCTAssertEqual(byEvent, "msg:u_2")

        // Matches exact prefixed assistant eventID `t_2`.
        let byExactAssistant = NativeChatStore.resolveJumpTargetTimelineItemID(
            in: timeline,
            target: NativeChatJumpTarget(profileID: profileID, targetID: "s1", turnIndex: 0, eventID: "t_2")
        )
        XCTAssertEqual(byExactAssistant, "msg:t_2")

        // Matches exact tool event ID.
        let byTool = NativeChatStore.resolveJumpTargetTimelineItemID(
            in: timeline,
            target: NativeChatJumpTarget(profileID: profileID, targetID: "s1", turnIndex: 0, eventID: "tool-9")
        )
        XCTAssertEqual(byTool, "tool:tool-9")

        // Falls back to turnIndex when eventID is absent or not found in window.
        let byTurn = NativeChatStore.resolveJumpTargetTimelineItemID(
            in: timeline,
            target: NativeChatJumpTarget(profileID: profileID, targetID: "s1", turnIndex: 1, eventID: "missing-id")
        )
        XCTAssertEqual(byTurn, "msg:u_2")
    }

    @MainActor
    func testRefreshTranscriptStatusQueriesStandaloneAndHubPerHostStatus() async throws {
        let standalone = try makeStandaloneProfile()
        let hub = try makeHubProfile()
        let service = MockGlobalSearchService()
        service.onFetchStatus = { _, hostID in
            if hostID == "dev01" {
                return NativeTranscriptSearchStatus(
                    mode: .keyword,
                    state: .backfilling,
                    sourceCount: 5,
                    chunkCount: 80,
                    backfill: NativeTranscriptSearchBackfillStatus(pending: 3, completed: 2, failed: 0, running: true)
                )
            }
            return NativeTranscriptSearchStatus(mode: .embeddings, state: .idle, sourceCount: 12, chunkCount: 150)
        }

        let store = NativeGlobalSearchStore(service: service, debounceNanoseconds: 0)
        await store.refreshTranscriptStatus(profile: standalone)
        XCTAssertEqual(store.transcriptStatus?.sourceCount, 12)
        XCTAssertNil(store.transcriptStatus?.compactStatusNotice)

        // Hub without selected host skips status fetch cleanly.
        await store.refreshTranscriptStatus(profile: hub, hostID: nil)
        XCTAssertNil(store.transcriptStatus)
        XCTAssertEqual(service.statusCallCount, 1)

        // Hub with selected host fetches `/h/dev01/api/transcripts/search/status`.
        await store.refreshTranscriptStatus(profile: hub, hostID: "dev01")
        XCTAssertEqual(service.statusCallCount, 2)
        XCTAssertEqual(store.transcriptStatus?.state, .backfilling)
        XCTAssertTrue(store.transcriptStatus?.compactStatusNotice?.contains("3 pending") == true)
    }

    // MARK: - 9. Jump-to-Turn Across Reopen & Repeated Note Tap Regression Tests

    private struct StubChatServiceForJump: NativeChatService {
        let history: [NativeChatEvent]

        func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
            history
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
        ) async throws -> Int { 0 }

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
            throw NativeChatError.networkError("Unused in jump test")
        }

        func uploadAttachment(
            profile: ServerProfile,
            hostID: String?,
            fileName: String,
            mimeType: String,
            data: Data
        ) async throws -> String { "att-1" }

        func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}
    }

    private struct StubNotesServiceForNonce: NativeNotesService {
        func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault] { [] }
        func fetchVaultTree(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultTreeSnapshot {
            throw NativeNotesError.notConfigured
        }
        func readNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument {
            throw NativeNotesError.notConfigured
        }
        func toggleTask(profile: ServerProfile, vaultID: String, path: String, line: Int, baseVersion: String, hostID: String?) async -> NativeTaskToggleOutcome {
            .failed("unused")
        }
        func captureQuickBullet(
            profile: ServerProfile,
            vaultID: String,
            text: String,
            captureID: String,
            attachmentIDs: [String]?,
            hostID: String?
        ) async -> NativeQuickAppendOutcome {
            .failed("unused")
        }
        func searchNotes(profile: ServerProfile, vaultID: String, query: String, hostID: String?) async throws -> [NativeNoteSearchResult] { [] }
    }

    @MainActor
    func testJumpToTurnPersistsAcrossDisconnectAndHighlightsOnReopen() async throws {
        let profile = try makeStandaloneProfile()
        let history: [NativeChatEvent] = [
            .userPrompt(id: "u_1", text: "First prompt", attachmentNames: []),
            .text(id: "t_1", text: "First reply", interim: false),
            .userPrompt(id: "u_2", text: "Second prompt", attachmentNames: []),
            .text(id: "t_2", text: "Second reply matching search", interim: false),
        ]
        let chatTarget = FastPathTargetSelection.conversation(
            conversationID: "conv-reopen-1",
            hostID: nil,
            title: "Reopen Test Chat",
            agentDisplayName: "Claude",
            cwd: "/srv/repo"
        )

        let chatStore = NativeChatStore(service: StubChatServiceForJump(history: history))

        // 1. Open chat once so timeline & target are populated.
        await chatStore.open(target: chatTarget, profile: profile)
        XCTAssertEqual(chatStore.timeline.count, 4)
        XCTAssertNil(chatStore.highlightedTimelineItemID)

        // 2. Close / dismiss the chat view — timeline remains in store, but view is detached.
        chatStore.disconnectStreamsForDisappear(targetID: chatTarget.id)
        XCTAssertEqual(chatStore.timeline.count, 4)
        XCTAssertNil(chatStore.highlightedTimelineItemID)

        // 3. Request a jump while detached — MUST remain pending (not consumed with no view listening).
        let tickBeforeJump = chatStore.jumpScrollTick
        chatStore.requestJumpToTurn(
            profileID: profile.id,
            targetID: chatTarget.id,
            turnIndex: 1,
            eventID: "t_2"
        )
        XCTAssertNil(chatStore.highlightedTimelineItemID)
        XCTAssertEqual(chatStore.jumpScrollTick, tickBeforeJump)

        // 4. Reopen the same chat — pending jump is now resolved and highlighted.
        await chatStore.open(target: chatTarget, profile: profile)
        XCTAssertEqual(chatStore.highlightedTimelineItemID, "msg:t_2")
        XCTAssertEqual(chatStore.jumpScrollTick, tickBeforeJump + 1)

        // 5. While view IS live/attached, requesting another jump in the same chat resolves immediately.
        let tickWhileLive = chatStore.jumpScrollTick
        chatStore.requestJumpToTurn(
            profileID: profile.id,
            targetID: chatTarget.id,
            turnIndex: 0,
            eventID: "u_1"
        )
        XCTAssertEqual(chatStore.highlightedTimelineItemID, "msg:u_1")
        XCTAssertEqual(chatStore.jumpScrollTick, tickWhileLive + 1)
    }

    @MainActor
    func testNoteOpenRequestNonceIncrementsForRepeatedTapsAndObeysAppLock() {
        let notesStore = NativeNotesBrowserStore(service: StubNotesServiceForNonce())
        XCTAssertEqual(notesStore.openNoteRequestNonce, 0)

        notesStore.bumpOpenNoteRequestNonce()
        XCTAssertEqual(notesStore.openNoteRequestNonce, 1)

        notesStore.bumpOpenNoteRequestNonce()
        XCTAssertEqual(notesStore.openNoteRequestNonce, 2)

        notesStore.setLocked(true)
        XCTAssertEqual(notesStore.openNoteRequestNonce, 0)
        notesStore.bumpOpenNoteRequestNonce()
        XCTAssertEqual(notesStore.openNoteRequestNonce, 0)
    }
}
