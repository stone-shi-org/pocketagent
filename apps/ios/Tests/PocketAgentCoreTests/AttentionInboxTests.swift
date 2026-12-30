import Foundation
import XCTest
@testable import PocketAgentCore

private final class MockInboxTransport: HeadlessHTTPTransport, @unchecked Sendable {
    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let query: String?
        let bodyString: String?
        let cookieHeader: String?
    }

    private let lock = NSLock()
    private var requests: [RecordedRequest] = []
    private let handler: @Sendable (URLRequest) throws -> (Data, Int, [String: String])

    init(handler: @escaping @Sendable (URLRequest) throws -> (Data, Int, [String: String])) {
        self.handler = handler
    }

    var recordedRequests: [RecordedRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        record(request)
        let (data, status, headers) = try handler(request)
        let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, response)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        let (_, response) = try await data(for: request, originGuard: originGuard)
        return response
    }

    private func record(_ request: URLRequest) {
        lock.lock()
        defer { lock.unlock() }
        requests.append(RecordedRequest(
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            query: request.url?.query,
            bodyString: request.httpBody.flatMap { String(data: $0, encoding: .utf8) },
            cookieHeader: request.value(forHTTPHeaderField: "Cookie")
        ))
    }
}

private struct StaticCookieProvider: SessionCookieProvider {
    let cookie: String?
    func cookieHeader(for url: URL) async -> String? { cookie }
}

private final class StubAttentionInboxService: AttentionInboxService, @unchecked Sendable {
    private let lock = NSLock()
    var snapshotResult: Result<AttentionInboxSnapshot, Error> = .success(AttentionInboxSnapshot())
    var approvalOutcome: AttentionApprovalActionOutcome = .resolved(approvalID: "ap-1", decision: .allow)
    var ciOutcome: AttentionCISendOutcome = .sent(watchID: "w-1", delivery: "sent", targetRoute: "#/s/s-1")
    var ciMarkSeenOutcome: AttentionCIMarkSeenOutcome = .marked(markedCount: 1)
    var toggleOutcome: AttentionDigestToggleOutcome = .toggled(line: 10, checked: true, newVersion: "ver-22222222")
    var fetchDelayNs: UInt64 = 0
    var approvalDelayNs: UInt64 = 0

    private var _approvalCalls: [(itemID: String, decision: AttentionApprovalDecision)] = []
    private var _ciCalls: [String] = []
    private var _markSeenCalls: [[String]?] = []
    private var _toggleCalls: [(path: String, line: Int, baseVersion: String)] = []
    private var _fetchCount = 0

    var approvalCalls: [(itemID: String, decision: AttentionApprovalDecision)] {
        lock.lock()
        defer { lock.unlock() }
        return _approvalCalls
    }
    var ciCalls: [String] {
        lock.lock()
        defer { lock.unlock() }
        return _ciCalls
    }
    var markSeenCalls: [[String]?] {
        lock.lock()
        defer { lock.unlock() }
        return _markSeenCalls
    }
    var toggleCalls: [(path: String, line: Int, baseVersion: String)] {
        lock.lock()
        defer { lock.unlock() }
        return _toggleCalls
    }
    var fetchCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _fetchCount
    }

    private func takeFetchConfig() -> (UInt64, Result<AttentionInboxSnapshot, Error>) {
        lock.lock()
        defer { lock.unlock() }
        _fetchCount += 1
        return (fetchDelayNs, snapshotResult)
    }

    private func recordApprovalAndTakeConfig(
        itemID: String,
        decision: AttentionApprovalDecision
    ) -> (UInt64, AttentionApprovalActionOutcome) {
        lock.lock()
        defer { lock.unlock() }
        _approvalCalls.append((itemID, decision))
        return (approvalDelayNs, approvalOutcome)
    }

    private func recordCIAndTakeOutcome(watchID: String) -> AttentionCISendOutcome {
        lock.lock()
        defer { lock.unlock() }
        _ciCalls.append(watchID)
        return ciOutcome
    }

    private func recordToggleAndTakeOutcome(
        path: String,
        line: Int,
        baseVersion: String
    ) -> AttentionDigestToggleOutcome {
        lock.lock()
        defer { lock.unlock() }
        _toggleCalls.append((path, line, baseVersion))
        return toggleOutcome
    }

    func fetchSnapshot(
        profile: ServerProfile,
        activeHostID: String?,
        asOfDate: String
    ) async throws -> AttentionInboxSnapshot {
        let (delay, res) = takeFetchConfig()
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        return try res.get()
    }

    func submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) async -> AttentionApprovalActionOutcome {
        let (delay, outcome) = recordApprovalAndTakeConfig(itemID: item.id, decision: decision)
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        return outcome
    }

    func sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem
    ) async -> AttentionCISendOutcome {
        recordCIAndTakeOutcome(watchID: item.watchID)
    }

    func markCIFailuresSeen(
        profile: ServerProfile,
        items: [AttentionCIFailureItem]?
    ) async -> AttentionCIMarkSeenOutcome {
        lock.withLock {
            _markSeenCalls.append(items?.map(\.watchID))
            return ciMarkSeenOutcome
        }
    }

    func toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int
    ) async -> AttentionDigestToggleOutcome {
        recordToggleAndTakeOutcome(path: digest.path, line: line, baseVersion: digest.version)
    }
}

final class AttentionInboxTests: XCTestCase {
    private static func makeProfile(kind: ServerKind = .standalone) throws -> ServerProfile {
        try ServerProfile(
            name: kind == .hub ? "Home Hub" : "Dev Box",
            urlString: kind == .hub ? "https://hub.example.com" : "http://192.168.1.50:8787",
            kind: kind
        )
    }

    private static func makeSampleSnapshot() -> AttentionInboxSnapshot {
        let approval1 = AttentionApprovalItem(
            approvalID: "ap-coding-1",
            sessionID: "sess-1",
            hostID: nil,
            hostLabel: nil,
            agentKind: .coding,
            title: "Fix build scripts",
            route: "#/s/sess-1",
            pendingCount: 1
        )
        let approvalQuestion = AttentionApprovalItem(
            approvalID: nil,
            sessionID: "sess-q",
            hostID: nil,
            hostLabel: nil,
            agentKind: .coding,
            title: "AskUserQuestion prompt",
            route: "#/s/sess-q",
            pendingCount: 1
        )
        let ciFailure = AttentionCIFailureItem(
            watchID: "watch-42",
            hostID: "dev01",
            hostLabel: "dev01",
            repoName: "agents-remote-control",
            branch: "epic/pa-333",
            buildKey: "PA-PD-242",
            chatTitle: "Phase 5B build",
            chatKind: "session",
            sessionID: "sess-ci",
            chatRoute: "#/h/dev01/s/sess-ci"
        )
        let dueReview = AttentionDueReviewItem(
            vaultID: "v-ml",
            vaultName: "ML Wiki",
            path: "curriculum/transformers.md",
            title: "Attention Is All You Need",
            trackTitle: "Deep Learning",
            mastery: 2,
            overdueDays: 3,
            nextReview: "2026-12-22",
            route: "#/notes/v-ml/curriculum/transformers.md"
        )
        let digest = AttentionDigestDocument(
            vaultID: "v-ml",
            vaultName: "ML Wiki",
            path: "inbox/digest-2026-12-25.md",
            version: "sha256_version_0001",
            route: "#/notes/v-ml/inbox/digest-2026-12-25.md",
            items: [
                AttentionDigestCheckboxItem(line: 10, checked: false, label: "FlashAttention-3", section: "VIP · Primary"),
                AttentionDigestCheckboxItem(line: 11, checked: true, label: "LoRA Review", section: "VIP · Primary"),
            ]
        )
        return AttentionInboxSnapshot(
            approvals: [approval1, approvalQuestion],
            ciFailures: [ciFailure],
            dueReviews: [dueReview],
            digest: digest
        )
    }

    // MARK: - Store State Management & Approval Gating

    @MainActor
    func testRefreshPopulatesStateAndNeverAutoApproves() async throws {
        let profile = try Self.makeProfile()
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        let store = AttentionInboxStore(service: service)

        await store.refresh(for: profile, asOfDate: "2026-12-25")

        XCTAssertEqual(store.approvals.count, 2)
        XCTAssertEqual(store.ciFailures.count, 1)
        XCTAssertEqual(store.dueReviews.count, 1)
        XCTAssertEqual(store.digest?.items.count, 2)
        // 2 approvals + 1 CI + 1 due review + 1 unchecked digest item = 5
        XCTAssertEqual(store.totalBadgeCount, 5)
        XCTAssertFalse(store.isLoading)

        // NEVER auto-approve: explicitUserAction == false is strictly rejected with zero API calls.
        let approvalID = store.approvals[0].id
        let rejected = await store.resolveApproval(
            itemID: approvalID,
            decision: .allow,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(rejected, .requiresExplicitUserAction)
        XCTAssertTrue(service.approvalCalls.isEmpty)
        XCTAssertEqual(store.approvals.count, 2)

        // Question prompt without direct approvalID requires in-app open (never binary Allow/Deny).
        let questionID = store.approvals[1].id
        let questionOutcome = await store.resolveApproval(
            itemID: questionID,
            decision: .allow,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(questionOutcome, .requiresInApp(route: "#/s/sess-q"))
        XCTAssertTrue(service.approvalCalls.isEmpty)

        // Explicit swipe-right Allow resolves and removes the approval item.
        service.approvalOutcome = .resolved(approvalID: "ap-coding-1", decision: .allow)
        let allowed = await store.resolveApproval(
            itemID: approvalID,
            decision: .allow,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowed, .resolved(approvalID: "ap-coding-1", decision: .allow))
        XCTAssertEqual(service.approvalCalls.count, 1)
        XCTAssertEqual(service.approvalCalls[0].decision, .allow)
        XCTAssertEqual(store.approvals.count, 1)
    }

    @MainActor
    func testSwipeDenyAndAppLockLogoutServerSwitchWipeMemoryState() async throws {
        let profile = try Self.makeProfile()
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        let store = AttentionInboxStore(service: service)

        await store.refresh(for: profile)
        XCTAssertEqual(store.approvals.count, 2)

        // Engaging App Lock immediately wipes all in-memory state and refuses approvals.
        let targetID = store.approvals[0].id
        store.setLocked(true)
        XCTAssertTrue(store.isEmpty)
        XCTAssertEqual(store.totalBadgeCount, 0)
        XCTAssertNil(store.digest)

        let deniedLocked = await store.resolveApproval(
            itemID: targetID,
            decision: .deny,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(deniedLocked, .deniedWhileLocked)
        XCTAssertTrue(service.approvalCalls.isEmpty)

        // Refresh while locked is also refused without calling the network.
        let fetchesBefore = service.fetchCount
        await store.refresh(for: profile)
        XCTAssertEqual(service.fetchCount, fetchesBefore)
        XCTAssertTrue(store.isEmpty)

        // Unlock -> refresh -> explicit swipe-left Deny works.
        store.setLocked(false)
        await store.refresh(for: profile)
        XCTAssertEqual(store.approvals.count, 2)

        service.approvalOutcome = .resolved(approvalID: "ap-coding-1", decision: .deny)
        let denyResult = await store.resolveApproval(
            itemID: store.approvals[0].id,
            decision: .deny,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(denyResult, .resolved(approvalID: "ap-coding-1", decision: .deny))
        XCTAssertEqual(service.approvalCalls.last?.decision, .deny)

        // Logout wipes everything immediately.
        store.setAuthenticated(false)
        XCTAssertTrue(store.isEmpty)
        XCTAssertNil(store.digest)

        // Reload then server switch wipes everything immediately.
        store.setAuthenticated(true)
        await store.refresh(for: profile)
        XCTAssertFalse(store.isEmpty)
        store.handleServerSwitched()
        XCTAssertTrue(store.isEmpty)
    }

    @MainActor
    func testInFlightRefreshIsDiscardedIfLockedMidFlight() async throws {
        let profile = try Self.makeProfile()
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        service.fetchDelayNs = 80_000_000
        let store = AttentionInboxStore(service: service)

        let task = Task {
            await store.refresh(for: profile)
        }
        try? await Task.sleep(nanoseconds: 15_000_000)
        store.setLocked(true)
        await task.value

        // Post-await generation check guarantees stale data never repopulates after lock.
        XCTAssertTrue(store.isEmpty)
        XCTAssertNil(store.digest)
        XCTAssertFalse(store.isLoading)
    }

    @MainActor
    func testInFlightRefreshDoesNotResurrectJustResolvedApproval() async throws {
        let profile = try Self.makeProfile()
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        let store = AttentionInboxStore(service: service)

        // Initial load populates 2 approvals (ap-coding-1 + question prompt).
        await store.refresh(for: profile)
        XCTAssertEqual(store.approvals.count, 2)
        let targetID = store.approvals[0].id

        // Start a slow refresh whose stale response still contains `ap-coding-1`.
        service.fetchDelayNs = 80_000_000
        let staleRefreshTask = Task {
            await store.refresh(for: profile)
        }
        try? await Task.sleep(nanoseconds: 15_000_000)

        // Resolve `ap-coding-1` while the refresh is still in flight.
        service.approvalOutcome = .resolved(approvalID: "ap-coding-1", decision: .allow)
        let outcome = await store.resolveApproval(
            itemID: targetID,
            decision: .allow,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(outcome, .resolved(approvalID: "ap-coding-1", decision: .allow))
        XCTAssertEqual(store.approvals.count, 1)

        // Stale refresh finishes: it must NOT restore `ap-coding-1`, and `isLoading` clears.
        await staleRefreshTask.value
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(store.approvals.count, 1)
        XCTAssertFalse(store.approvals.contains(where: { $0.id == targetID }))
    }

    // MARK: - CI Action Dispatch & Digest Checkbox Updates

    @MainActor
    func testSendCIFailureUpdatesRowAndBlocksWhileLocked() async throws {
        let profile = try Self.makeProfile(kind: .hub)
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        service.ciOutcome = .sent(
            watchID: "watch-42",
            delivery: "queued",
            targetRoute: "#/h/dev01/s/sess-resumed"
        )
        let store = AttentionInboxStore(service: service)
        await store.refresh(for: profile)

        let ciID = try XCTUnwrap(store.ciFailures.first?.id)
        let outcome = await store.sendCIFailure(itemID: ciID, profile: profile)
        XCTAssertEqual(
            outcome,
            .sent(watchID: "watch-42", delivery: "queued", targetRoute: "#/h/dev01/s/sess-resumed")
        )
        XCTAssertEqual(service.ciCalls, ["watch-42"])
        XCTAssertEqual(
            store.ciFailures.first?.sendState,
            .sent(delivery: "queued", targetRoute: "#/h/dev01/s/sess-resumed")
        )

        store.setLocked(true)
        let lockedOutcome = await store.sendCIFailure(itemID: ciID, profile: profile)
        XCTAssertEqual(lockedOutcome, .deniedWhileLocked)
    }

    @MainActor
    func testDigestCheckboxToggleUpdatesVersionAndHandlesConflict() async throws {
        let profile = try Self.makeProfile()
        let service = StubAttentionInboxService()
        service.snapshotResult = .success(Self.makeSampleSnapshot())
        service.toggleOutcome = .toggled(line: 10, checked: true, newVersion: "sha256_version_0002")
        let store = AttentionInboxStore(service: service)
        await store.refresh(for: profile)

        let result = await store.toggleDigestCheckbox(line: 10, profile: profile)
        XCTAssertEqual(result, .toggled(line: 10, checked: true, newVersion: "sha256_version_0002"))
        XCTAssertEqual(service.toggleCalls.count, 1)
        XCTAssertEqual(service.toggleCalls[0].path, "inbox/digest-2026-12-25.md")
        XCTAssertEqual(service.toggleCalls[0].line, 10)
        XCTAssertEqual(service.toggleCalls[0].baseVersion, "sha256_version_0001")
        XCTAssertEqual(store.digest?.version, "sha256_version_0002")
        XCTAssertEqual(store.digest?.items.first(where: { $0.line == 10 })?.checked, true)
        XCTAssertEqual(store.digest?.checkedCount, 2)

        // HTTP 409 conflict triggers a clean reload rather than silently overwriting.
        let fetchesBefore = service.fetchCount
        service.toggleOutcome = .conflictReloaded
        let conflict = await store.toggleDigestCheckbox(line: 10, profile: profile)
        XCTAssertEqual(conflict, .conflictReloaded)
        XCTAssertEqual(service.fetchCount, fetchesBefore + 1)

        // Locked state denies checkbox toggles.
        store.setLocked(true)
        let lockedToggle = await store.toggleDigestCheckbox(line: 10, profile: profile)
        XCTAssertEqual(lockedToggle, .deniedWhileLocked)
    }

    // MARK: - Digest Markdown Parser & HTTP Client Integration

    func testDigestMarkdownParserSkipsFrontmatterAndCodeFencesWithExactLineNumbers() {
        let markdown = """
        ---
        type: digest
        date: 2026-12-25
        ---

        # Feed Digest — 2026-12-25

        ## VIP · Primary Sources

        - [ ] [FlashAttention-3](https://arxiv.org/abs/2407.08608) — arXiv
        - [x] DeepSeek-R1 Technical Report

        ```markdown
        - [ ] Ignore checkbox inside fenced code block
        ```

        ## Triage · Commentary
        1. [ ] [Inference Scaling Laws](https://example.com/blog)
        """

        let items = AttentionDigestParser.parseChecklistItems(from: markdown)
        XCTAssertEqual(items.count, 3)

        XCTAssertEqual(items[0].line, 10)
        XCTAssertFalse(items[0].checked)
        XCTAssertEqual(items[0].label, "FlashAttention-3")
        XCTAssertEqual(items[0].url, "https://arxiv.org/abs/2407.08608")
        XCTAssertEqual(items[0].section, "VIP · Primary Sources")

        XCTAssertEqual(items[1].line, 11)
        XCTAssertTrue(items[1].checked)
        XCTAssertEqual(items[1].label, "DeepSeek-R1 Technical Report")
        XCTAssertNil(items[1].url)

        XCTAssertEqual(items[2].line, 18)
        XCTAssertFalse(items[2].checked)
        XCTAssertEqual(items[2].label, "Inference Scaling Laws")
        XCTAssertEqual(items[2].section, "Triage · Commentary")
    }

    func testFindLatestDigestPathPicksNewestInboxDigestFile() {
        let entries = [
            AttentionVaultTreeEntry(path: "inbox/digest-2026-12-20.md", name: "digest-2026-12-20.md", isDir: false, mtimeMs: 100),
            AttentionVaultTreeEntry(path: "inbox/digest-2026-12-25.md", name: "digest-2026-12-25.md", isDir: false, mtimeMs: 200),
            AttentionVaultTreeEntry(path: "inbox/nested/digest-2026-12-30.md", name: "digest-2026-12-30.md", isDir: false, mtimeMs: 300),
            AttentionVaultTreeEntry(path: "notes/digest-2026-12-31.md", name: "digest-2026-12-31.md", isDir: false, mtimeMs: 400),
        ]
        XCTAssertEqual(
            AttentionDigestParser.findLatestDigestPath(in: entries, inboxFolder: "inbox"),
            "inbox/digest-2026-12-25.md"
        )
    }

    func testInboxClientFetchesStandaloneApprovalsCIAndDigestUsingRealVaultConfigShape() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockInboxTransport { request in
            let path = request.url?.path ?? ""
            switch path {
            case "/api/sessions":
                return (Data(#"{"sessions":[{"id":"s1","title":"Refactor iOS","pendingApprovalsCount":1,"pendingApprovalId":"perm-1"}]}"#.utf8), 200, [:])
            case "/api/planner/chats":
                return (Data(#"{"chats":[{"id":"p1","title":"Research agent","awaitingApproval":true,"pendingApprovalId":"plan-ap-1"}]}"#.utf8), 200, [:])
            case "/api/ci/agent-builds":
                return (Data(#"{"items":[{"id":"w1","repoName":"pocketagent","branch":"main","chatKind":"session","sessionId":"s1","conversationId":null,"chatId":null,"chatTitle":"Refactor iOS","state":"failed","primaryBuildKey":"PA-101","finishedAt":1700000000}]}"#.utf8), 200, [:])
            case "/api/notes/vaults":
                // Real `NoteVaultListResponse` shape (`packages/protocol/src/notes.ts`):
                // NO `knowledge` field on `NoteVaultInfo`. Vault 1 is a plain vault; Vault 2
                // has Knowledge Studio enabled via `/api/notes/vaults/v-ml/config` with custom inbox folder.
                return (Data(#"{"vaults":[{"id":"v-personal","name":"Personal","path":"/tmp/personal","workspaceLabel":"Personal","createdAt":1700000000,"kind":"notes","indexEnabled":true,"indexMode":"hybrid","autoApproveEdits":false,"inboxDir":"Inbox","versionStoreAvailable":true,"defaultWorktreeMode":"none","isGitRepo":true,"gitBranch":"main","gitStatus":null,"obsidianConfig":{}},{"id":"v-ml","name":"ML Wiki","path":"/tmp/ml","workspaceLabel":"ML Wiki","createdAt":1700000100,"kind":"notes","indexEnabled":true,"indexMode":"hybrid","autoApproveEdits":false,"inboxDir":"Inbox","versionStoreAvailable":true,"defaultWorktreeMode":"none","isGitRepo":true,"gitBranch":"main","gitStatus":null,"obsidianConfig":{}}]}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-personal/config":
                // Real `VaultConfigResponse` (`packages/protocol/src/notes-config.ts`) without Knowledge Studio.
                return (Data(#"{"vaultId":"v-personal","exists":false,"version":null,"tier":"ok","sectionTiers":{},"malformed":false,"error":null,"readOnly":false,"readOnlySections":[],"requiredFormatVersion":null,"requiredRelease":null,"config":{"formatVersion":"1.0","minReaderVersion":"1.0","folderIcons":{},"dashboards":{}},"raw":null}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-ml/config":
                // Real `VaultConfigResponse` with Knowledge Studio enabled + custom inbox folder.
                return (Data(#"{"vaultId":"v-ml","exists":true,"version":"cfgver123456","tier":"ok","sectionTiers":{"knowledge":"ok"},"malformed":false,"error":null,"readOnly":false,"readOnlySections":[],"requiredFormatVersion":null,"requiredRelease":null,"config":{"formatVersion":"1.0","minReaderVersion":"1.0","folderIcons":{},"dashboards":{},"knowledge":{"formatVersion":"1.0","minReaderVersion":"1.0","enabled":true,"folders":{"raw":"raw","wiki":"wiki","curriculum":"curriculum","inbox":"triage-inbox","labs":"labs"},"staleDays":90,"sources":[]}},"raw":null}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-ml/learning/status":
                return (Data(#"{"vaultId":"v-ml","asOf":"2026-12-25","stats":{"trackCount":1,"totalLessons":2,"masteredCount":0,"inProgressCount":1,"unseenCount":1,"dueCount":1,"overdueCount":1,"unlockedNextCount":1},"tracks":[],"dueForReview":[{"path":"curriculum/rl.md","title":"Policy Gradients","track":"rl","trackTitle":"RL","order":1,"mastery":2,"lastReviewed":"2026-12-10","nextReview":"2026-12-24","due":true,"overdueDays":1,"unlocked":true,"prereqs":[]}],"unlockedNext":[]}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-ml/tree":
                // Includes a decoy default `inbox/digest-2026-12-30.md` that MUST be ignored
                // because `v-ml` configures `knowledge.folders.inbox = "triage-inbox"`.
                return (Data(#"{"vault":{"id":"v-ml","name":"ML Wiki"},"entries":[{"path":"inbox/digest-2026-12-30.md","name":"digest-2026-12-30.md","isDir":false,"size":100,"mtimeMs":2000},{"path":"triage-inbox/digest-2026-12-25.md","name":"digest-2026-12-25.md","isDir":false,"size":120,"mtimeMs":1000}],"hasBrief":false}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-ml/note":
                let query = request.url?.query ?? ""
                guard query.contains("triage-inbox") else {
                    return (Data(#"{"error":{"code":"not_found","message":"Wrong inbox folder requested"}}"#.utf8), 404, [:])
                }
                return (Data(###"{"path":"triage-inbox/digest-2026-12-25.md","name":"digest-2026-12-25.md","version":"abcdef123456","size":64,"mtimeMs":1000,"content":"## Picks\n- [ ] [Paper A](https://arxiv.org/abs/2501.00001)\n"}"###.utf8), 200, [:])
            case "/api/sessions/s1/permissions/perm-1":
                return (Data(#"{"ok":true}"#.utf8), 200, [:])
            case "/api/ci/agent-builds/w1/send-failure":
                return (Data(#"{"ok":true,"watchId":"w1","chatKind":"session","sessionId":"s1","chatId":null,"delivery":"sent"}"#.utf8), 200, [:])
            case "/api/notes/vaults/v-ml/tasks/toggle":
                return (Data(#"{"ok":true,"path":"triage-inbox/digest-2026-12-25.md","version":"fedcba654321","line":2,"statusChar":"x","status":"done","recurrenceCreated":false,"nextTask":null,"warning":null}"#.utf8), 200, [:])
            default:
                return (Data("{}".utf8), 404, [:])
            }
        }
        let client = AttentionInboxClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=testcookie")
        )

        let snapshot = try await client.fetchSnapshot(
            profile: profile,
            activeHostID: nil,
            asOfDate: "2026-12-25"
        )
        XCTAssertTrue(snapshot.partialErrors.isEmpty, "Unexpected partial errors: \(snapshot.partialErrors)")
        XCTAssertEqual(snapshot.approvals.count, 2)
        XCTAssertEqual(snapshot.ciFailures.count, 1)
        XCTAssertEqual(snapshot.dueReviews.count, 1)
        XCTAssertEqual(snapshot.dueReviews[0].vaultID, "v-ml")
        XCTAssertEqual(snapshot.digest?.vaultID, "v-ml")
        XCTAssertEqual(snapshot.digest?.path, "triage-inbox/digest-2026-12-25.md")
        XCTAssertEqual(snapshot.digest?.items.count, 1)
        XCTAssertEqual(snapshot.digest?.items[0].line, 2)

        // Confirm both vaults' `/config` endpoints were checked (never reading a nonexistent `knowledge` key on `/vaults`).
        let paths = transport.recordedRequests.map(\.path)
        XCTAssertTrue(paths.contains("/api/notes/vaults/v-personal/config"))
        XCTAssertTrue(paths.contains("/api/notes/vaults/v-ml/config"))
        XCTAssertFalse(paths.contains("/api/notes/vaults/v-personal/learning/status"))

        // Verify approval decision submission sends Allow JSON body with cookie.
        let decisionOutcome = await client.submitApprovalDecision(
            profile: profile,
            item: snapshot.approvals[0],
            decision: .allow
        )
        XCTAssertEqual(decisionOutcome, .resolved(approvalID: "perm-1", decision: .allow))

        // Verify CI send-failure posts to the expected route.
        let ciOutcome = await client.sendCIFailureToAgent(profile: profile, item: snapshot.ciFailures[0])
        XCTAssertEqual(ciOutcome, .sent(watchID: "w1", delivery: "sent", targetRoute: "#/s/s1"))

        // Verify digest toggle posts exact path/line/baseVersion to the Knowledge Studio vault.
        let toggleOutcome = await client.toggleDigestCheckbox(
            profile: profile,
            digest: try XCTUnwrap(snapshot.digest),
            line: 2
        )
        XCTAssertEqual(toggleOutcome, .toggled(line: 2, checked: true, newVersion: "fedcba654321"))
    }

    func testInboxClientSurfacesPartialErrorsWhenCIOrKnowledgeEndpointsFail() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockInboxTransport { request in
            switch request.url?.path ?? "" {
            case "/api/sessions":
                return (Data(#"{"sessions":[]}"#.utf8), 200, [:])
            case "/api/planner/chats":
                return (Data(#"{"chats":[]}"#.utf8), 200, [:])
            case "/api/ci/agent-builds":
                return (Data(#"{"error":{"code":"internal","message":"CI store down"}}"#.utf8), 500, [:])
            case "/api/notes/vaults":
                return (Data(#"{"vaults":[{"id":"v1","name":"KB","inboxDir":"Inbox"}]}"#.utf8), 200, [:])
            case "/api/notes/vaults/v1/config":
                return (Data(#"{"vaultId":"v1","exists":true,"config":{"knowledge":{"enabled":true,"folders":{"inbox":"inbox"}}}}"#.utf8), 200, [:])
            case "/api/notes/vaults/v1/learning/status":
                return (Data(#"{"error":{"code":"internal","message":"index unavailable"}}"#.utf8), 503, [:])
            case "/api/notes/vaults/v1/tree":
                return (Data(#"{"error":{"code":"internal","message":"disk read failed"}}"#.utf8), 500, [:])
            default:
                return (Data("{}".utf8), 404, [:])
            }
        }
        let client = AttentionInboxClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=testcookie")
        )

        let snapshot = try await client.fetchSnapshot(
            profile: profile,
            activeHostID: nil,
            asOfDate: "2026-12-25"
        )
        XCTAssertTrue(snapshot.ciFailures.isEmpty)
        XCTAssertTrue(snapshot.dueReviews.isEmpty)
        XCTAssertNil(snapshot.digest)
        XCTAssertEqual(snapshot.partialErrors.count, 3)
        XCTAssertTrue(snapshot.partialErrors.contains(where: { $0.contains("CI") }))
        XCTAssertTrue(snapshot.partialErrors.contains(where: { $0.contains("learning reviews") }))
        XCTAssertTrue(snapshot.partialErrors.contains(where: { $0.contains("digest") }))
    }

    func testNotificationRoutingPayloadDetectsInboxTargetsWithoutBreakingApprovals() {
        let inboxURL = NotificationRoutingPayload(url: "pocketagent://inbox", kind: "info")
        XCTAssertTrue(inboxURL.requestsAttentionInbox)

        let inboxHash = NotificationRoutingPayload(url: "#/inbox", kind: "info")
        XCTAssertTrue(inboxHash.requestsAttentionInbox)

        let digestKind = NotificationRoutingPayload(url: "#/notes/v1", kind: "digest")
        XCTAssertTrue(digestKind.requestsAttentionInbox)

        let normalApproval = NotificationRoutingPayload(
            url: "#/s/sess-1",
            kind: "approval",
            sessionID: "sess-1",
            approvalID: "ap-1"
        )
        XCTAssertFalse(normalApproval.requestsAttentionInbox)
    }

    func testBridgeDecoderValidatesOpenAttentionInbox() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let frame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/agents")
        )

        let valid = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openAttentionInbox","section":"approvals"}"#,
            frame: frame,
            originGuard: originGuard
        )
        XCTAssertEqual(valid, .openAttentionInbox(AttentionInboxOpenRequest(section: .approvals)))

        let bare = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openAttentionInbox"}"#,
            frame: frame,
            originGuard: originGuard
        )
        XCTAssertEqual(bare, .openAttentionInbox(AttentionInboxOpenRequest(section: nil)))

        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openAttentionInbox","token":"secret"}"#,
                frame: frame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("token"))
        }

        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openAttentionInbox","section":"unknown"}"#,
                frame: frame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("section"))
        }
    }

    // MARK: - PA-431 §5: CI Failure Unseen/SeenAt Filtering & Dismiss / Clear All

    func testFetchCIFailuresFiltersByUnseenAndSeenAtWithLegacyFallback() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let ciPayload = #"""
        {
          "items": [
            {
              "id": "w-unseen-true",
              "repoName": "repo-a",
              "branch": "main",
              "chatKind": "session",
              "sessionId": "s1",
              "chatTitle": "Unseen true",
              "state": "failed",
              "unseen": true,
              "seenAt": null
            },
            {
              "id": "w-unseen-false",
              "repoName": "repo-b",
              "branch": "main",
              "chatKind": "session",
              "sessionId": "s2",
              "chatTitle": "Already seen flag",
              "state": "failed",
              "unseen": false,
              "seenAt": 1700000000000
            },
            {
              "id": "w-seen-at-only",
              "repoName": "repo-c",
              "branch": "main",
              "chatKind": "session",
              "sessionId": "s3",
              "chatTitle": "SeenAt populated without unseen field",
              "state": "failed",
              "seenAt": 1700000001234
            },
            {
              "id": "w-legacy-absent",
              "repoName": "repo-d",
              "branch": "main",
              "chatKind": "session",
              "sessionId": "s4",
              "chatTitle": "Legacy backend omits unseen and seenAt",
              "state": "failed"
            },
            {
              "id": "w-passed-unseen",
              "repoName": "repo-e",
              "branch": "main",
              "chatKind": "session",
              "sessionId": "s5",
              "chatTitle": "Passed build",
              "state": "passed",
              "unseen": true,
              "seenAt": null
            }
          ]
        }
        """#
        let transport = MockInboxTransport { request in
            switch request.url?.path ?? "" {
            case "/api/sessions": return (Data(#"{"sessions":[]}"#.utf8), 200, [:])
            case "/api/planner/chats": return (Data(#"{"chats":[]}"#.utf8), 200, [:])
            case "/api/ci/agent-builds": return (Data(ciPayload.utf8), 200, [:])
            case "/api/notes/vaults": return (Data(#"{"vaults":[]}"#.utf8), 200, [:])
            default: return (Data("{}".utf8), 404, [:])
            }
        }
        let client = AttentionInboxClient(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=testcookie")
        )

        let snapshot = try await client.fetchSnapshot(profile: profile, activeHostID: nil, asOfDate: "2026-12-29")
        XCTAssertEqual(snapshot.ciFailures.map(\.watchID), ["w-unseen-true", "w-legacy-absent"])
    }

    func testMarkCIFailuresSeenStandaloneAndHubRequestBodies() async throws {
        let standalone = try Self.makeProfile(kind: .standalone)
        let hub = try Self.makeProfile(kind: .hub)

        let standaloneTransport = MockInboxTransport { _ in
            (Data(#"{"ok":true,"marked":1}"#.utf8), 200, [:])
        }
        let standaloneClient = AttentionInboxClient(
            transport: standaloneTransport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=testcookie")
        )
        let singleItem = AttentionCIFailureItem(
            watchID: "watch-101",
            hostID: nil,
            repoName: "pocketagent",
            branch: "feature/ui",
            chatTitle: "UI fixes",
            chatRoute: "#/s/s1"
        )

        let standaloneSingle = await standaloneClient.markCIFailuresSeen(profile: standalone, items: [singleItem])
        XCTAssertEqual(standaloneSingle, .marked(markedCount: 1))
        let req1 = try XCTUnwrap(standaloneTransport.recordedRequests.last)
        XCTAssertEqual(req1.method, "POST")
        XCTAssertEqual(req1.path, "/api/ci/agent-builds/seen")
        let json1 = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data((req1.bodyString ?? "").utf8)) as? [String: Any]
        )
        XCTAssertEqual(json1["ids"] as? [String], ["watch-101"])

        let standaloneAll = await standaloneClient.markCIFailuresSeen(profile: standalone, items: nil)
        XCTAssertEqual(standaloneAll, .marked(markedCount: 1))
        let req2 = try XCTUnwrap(standaloneTransport.recordedRequests.last)
        XCTAssertEqual(req2.path, "/api/ci/agent-builds/seen")
        XCTAssertEqual(req2.bodyString, "{}")

        // Hub request uses `POST /api/hub/ci/agent-builds/seen` with `items: [{ hostId, id }]` (or `{}` for clear all).
        let hubTransport = MockInboxTransport { _ in
            (Data(#"{"ok":true,"marked":2,"results":[{"hostId":"dev01","ok":true,"marked":2}]}"#.utf8), 200, [:])
        }
        let hubClient = AttentionInboxClient(
            transport: hubTransport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_hub_sid=hubcookie")
        )
        let hubItem = AttentionCIFailureItem(
            watchID: "watch-202",
            hostID: "dev01",
            hostLabel: "dev01",
            repoName: "pocketagent",
            branch: "master",
            chatTitle: "Hub build",
            chatRoute: "#/h/dev01/s/s2"
        )

        let hubSingle = await hubClient.markCIFailuresSeen(profile: hub, items: [hubItem])
        XCTAssertEqual(hubSingle, .marked(markedCount: 2))
        let req3 = try XCTUnwrap(hubTransport.recordedRequests.last)
        XCTAssertEqual(req3.method, "POST")
        XCTAssertEqual(req3.path, "/api/hub/ci/agent-builds/seen")
        let json3 = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data((req3.bodyString ?? "").utf8)) as? [String: Any]
        )
        let itemsArr = try XCTUnwrap(json3["items"] as? [[String: String]])
        XCTAssertEqual(itemsArr.count, 1)
        XCTAssertEqual(itemsArr[0]["hostId"], "dev01")
        XCTAssertEqual(itemsArr[0]["id"], "watch-202")

        let hubAll = await hubClient.markCIFailuresSeen(profile: hub, items: nil)
        XCTAssertEqual(hubAll, .marked(markedCount: 2))
        let req4 = try XCTUnwrap(hubTransport.recordedRequests.last)
        XCTAssertEqual(req4.path, "/api/hub/ci/agent-builds/seen")
        XCTAssertEqual(req4.bodyString, "{}")

        // 401/403 maps cleanly to `.needsReauth`.
        let unauthTransport = MockInboxTransport { _ in (Data(), 401, [:]) }
        let unauthClient = AttentionInboxClient(
            transport: unauthTransport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=expired")
        )
        let unauthOutcome = await unauthClient.markCIFailuresSeen(profile: standalone, items: [singleItem])
        XCTAssertEqual(unauthOutcome, .needsReauth)
    }

    @MainActor
    func testStoreDismissAndClearAllCIFailuresRespectLockAndReauth() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let service = StubAttentionInboxService()
        let ci1 = AttentionCIFailureItem(watchID: "w1", repoName: "repo1", branch: "main", chatTitle: "T1", chatRoute: "#/s/1")
        let ci2 = AttentionCIFailureItem(watchID: "w2", repoName: "repo2", branch: "main", chatTitle: "T2", chatRoute: "#/s/2")
        service.snapshotResult = .success(AttentionInboxSnapshot(ciFailures: [ci1, ci2]))

        let store = AttentionInboxStore(service: service)
        await store.refresh(for: profile)
        XCTAssertEqual(store.ciFailures.count, 2)
        XCTAssertEqual(store.totalBadgeCount, 2)

        // Dismiss one row updates list & badge count.
        let singleOutcome = await store.dismissCIFailure(itemID: ci1.id, profile: profile)
        XCTAssertEqual(singleOutcome, .marked(markedCount: 1))
        XCTAssertEqual(store.ciFailures.map(\.watchID), ["w2"])
        XCTAssertEqual(store.totalBadgeCount, 1)
        XCTAssertEqual(service.markSeenCalls.last ?? [], ["w1"])

        // Locked refuses dismiss & clearAll with zero network calls.
        store.setLocked(true)
        let lockedDismiss = await store.dismissCIFailure(itemID: ci2.id, profile: profile)
        XCTAssertEqual(lockedDismiss, .deniedWhileLocked)
        let lockedClear = await store.clearAllCIFailures(profile: profile)
        XCTAssertEqual(lockedClear, .deniedWhileLocked)

        // Unlock -> refresh -> Clear all sends `items == nil` (`{}`) and empties list.
        store.setLocked(false)
        await store.refresh(for: profile)
        XCTAssertEqual(store.ciFailures.count, 2)

        let clearAllOutcome = await store.clearAllCIFailures(profile: profile)
        XCTAssertEqual(clearAllOutcome, .marked(markedCount: 1))
        XCTAssertTrue(store.ciFailures.isEmpty)
        XCTAssertEqual(store.totalBadgeCount, 0)
        XCTAssertEqual(service.markSeenCalls.count, 2)
        XCTAssertNil(service.markSeenCalls[1])

        // Reauth (401/403) clears state and marks store signed out.
        await store.refresh(for: profile)
        service.ciMarkSeenOutcome = .needsReauth
        let reauthOutcome = await store.dismissCIFailure(itemID: ci1.id, profile: profile)
        XCTAssertEqual(reauthOutcome, .needsReauth)
        XCTAssertFalse(store.isAuthenticated)
        XCTAssertTrue(store.ciFailures.isEmpty)
    }
}
