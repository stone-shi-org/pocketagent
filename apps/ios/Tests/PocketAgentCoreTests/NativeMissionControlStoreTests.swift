import Foundation
import XCTest
@testable import PocketAgentCore

private final class MockMissionControlService: NativeMissionControlService, @unchecked Sendable {
    var snapshotResult: Result<MissionControlSnapshot, Error> = .success(MissionControlSnapshot())
    var approvalOutcome: AttentionApprovalActionOutcome = .resolved(approvalID: "ap-1", decision: .allow)
    var resolvedCalls: [(cardID: String, allow: Bool)] = []
    var stoppedCardIDs: [String] = []

    func fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> MissionControlSnapshot {
        try snapshotResult.get()
    }

    func resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        resolvedCalls.append((card.id, allow))
        return approvalOutcome
    }

    func stopCard(profile: ServerProfile, card: MissionControlCard) async throws {
        stoppedCardIDs.append(card.id)
    }
}

private final class MockMissionHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    var handler: (@Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse))?

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        guard let handler else { throw HeadlessClientError.networkUnavailable("Missing handler") }
        return try await handler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        guard let handler else { throw HeadlessClientError.networkUnavailable("Missing handler") }
        let (_, resp) = try await handler(request, originGuard)
        return resp
    }
}

private struct MockMissionCookieProvider: SessionCookieProvider, Sendable {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

final class NativeMissionControlStoreTests: XCTestCase {
    private static func makeProfile(kind: ServerKind = .hub) throws -> ServerProfile {
        try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: kind)
    }

    private static func makeHTTP(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    // MARK: - Kanban Bucketing Rules

    func testKanbanBucketingGroupsNeedsYouRunningAndIdleRecentProperly() {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        let approvalCoding = MissionControlCard(
            kind: .codingSession,
            itemID: "s-ap",
            hostID: "dev01",
            hostLabel: "Dev 01",
            title: "Deploy script",
            agentDisplayName: "Claude Code",
            model: "Opus 4.6",
            isLive: true,
            isBusy: true,
            updatedAtMs: nowMs - 5_000,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "req-1",
            approvalToolName: "Bash",
            approvalInputPreview: "echo hi",
            isApprovalPreviewLoaded: true
        )
        let approvalPocket = MissionControlCard(
            kind: .pocketAgent,
            itemID: "p-ap",
            hostID: "dev02",
            hostLabel: "Dev 02",
            title: "Pinned Triage",
            agentDisplayName: "Ops Bot",
            isLive: true,
            isBusy: true,
            updatedAtMs: nowMs - 10_000,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-p1",
            pinned: true
        )
        let runningCoding = MissionControlCard(
            kind: .codingSession,
            itemID: "s-run",
            hostID: "dev01",
            hostLabel: "Dev 01",
            title: "Build iOS app",
            agentDisplayName: "Claude Code",
            model: "Sonnet 4.6",
            isLive: true,
            isBusy: true,
            busySinceMs: nowMs - 125_000,
            updatedAtMs: nowMs - 2_000
        )
        let unreadIdle = MissionControlCard(
            kind: .codingSession,
            itemID: "s-unread",
            hostID: "dev01",
            hostLabel: "Dev 01",
            title: "Refactored parser",
            agentDisplayName: "Codex",
            isLive: true,
            isBusy: false,
            updatedAtMs: nowMs - 30_000,
            unread: true
        )
        let readIdle = MissionControlCard(
            kind: .codingSession,
            itemID: "s-idle",
            hostID: "dev02",
            hostLabel: "Dev 02",
            title: "Old session",
            agentDisplayName: "Claude Code",
            isLive: true,
            isBusy: false,
            updatedAtMs: nowMs - 1_000,
            unread: false
        )

        let buckets = MissionControlBucketer.bucket(
            cards: [readIdle, runningCoding, approvalCoding, unreadIdle, approvalPocket]
        )

        // Needs You pins pinned approvals first, then newest.
        XCTAssertEqual(buckets.needsYou.map(\.itemID), ["p-ap", "s-ap"])
        // Running holds active turns with formatted elapsed timer.
        XCTAssertEqual(buckets.running.map(\.itemID), ["s-run"])
        let elapsed = runningCoding.formattedElapsed(now: Date(timeIntervalSince1970: Double(nowMs) / 1000.0))
        XCTAssertEqual(elapsed, "2m 05s")
        // Idle / Recent puts unread finished turns ahead of read idle sessions.
        XCTAssertEqual(buckets.idleRecent.map(\.itemID), ["s-unread", "s-idle"])
        XCTAssertEqual(buckets.preferredInitialColumn, .needsYou)

        // Host filter narrows cleanly across all 3 columns.
        let dev01Only = MissionControlBucketer.bucket(
            cards: [readIdle, runningCoding, approvalCoding, unreadIdle, approvalPocket],
            hostFilterID: "dev01"
        )
        XCTAssertEqual(dev01Only.needsYou.map(\.itemID), ["s-ap"])
        XCTAssertEqual(dev01Only.running.map(\.itemID), ["s-run"])
        XCTAssertEqual(dev01Only.idleRecent.map(\.itemID), ["s-unread"])
    }

    // MARK: - Approval Invariants, Stop Confirmation & App Lock Wipe

    @MainActor
    func testApprovalInvariantsStopConfirmationAndAppLockWipe() async throws {
        let profile = try Self.makeProfile()
        let service = MockMissionControlService()

        let loadedApproval = MissionControlCard(
            kind: .codingSession,
            itemID: "s-ok",
            title: "Safe approval",
            agentDisplayName: "Claude",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-ok",
            approvalToolName: "Bash",
            approvalInputPreview: "swift test",
            isApprovalPreviewLoaded: true,
            isApprovalInputTruncated: false,
            approvalHasQuestions: false
        )
        let truncatedApproval = MissionControlCard(
            kind: .codingSession,
            itemID: "s-trunc",
            title: "Huge command",
            agentDisplayName: "Claude",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-trunc",
            approvalToolName: "Bash",
            approvalInputPreview: "long...",
            isApprovalPreviewLoaded: true,
            isApprovalInputTruncated: true,
            approvalHasQuestions: false
        )
        service.snapshotResult = .success(MissionControlSnapshot(cards: [loadedApproval, truncatedApproval]))

        let store = NativeMissionControlStore(service: service)
        await store.refresh(for: profile)
        XCTAssertEqual(store.needsYouCards.count, 2)

        // 1. Never auto-approves without explicitUserAction == true.
        let nonExplicit = await store.resolveApproval(
            cardID: loadedApproval.id,
            allow: true,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(nonExplicit, .requiresExplicitUserAction)
        XCTAssertTrue(service.resolvedCalls.isEmpty)

        // 2. Truncated approval fails closed on inline Allow (requires Full View), while Deny still works.
        XCTAssertFalse(truncatedApproval.allowsInlineApproval)
        let truncatedAllow = await store.resolveApproval(
            cardID: truncatedApproval.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        if case .requiresInApp(let route) = truncatedAllow {
            XCTAssertEqual(route, "#/s/s-trunc")
        } else {
            XCTFail("Expected .requiresInApp for truncated approval Allow")
        }

        // 3. Valid explicit Allow resolves and moves card out of Needs You.
        let okOutcome = await store.resolveApproval(
            cardID: loadedApproval.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(okOutcome, .resolved(approvalID: "ap-1", decision: .allow))
        XCTAssertEqual(store.needsYouCards.map(\.itemID), ["s-trunc"])

        // 4. Stop strictly requires explicit user confirmation.
        let unconfirmedStop = await store.stopCard(
            cardID: loadedApproval.id,
            confirmedByUser: false,
            profile: profile
        )
        XCTAssertFalse(unconfirmedStop)
        XCTAssertTrue(service.stoppedCardIDs.isEmpty)

        let confirmedStop = await store.stopCard(
            cardID: loadedApproval.id,
            confirmedByUser: true,
            profile: profile
        )
        XCTAssertTrue(confirmedStop)
        XCTAssertEqual(service.stoppedCardIDs, [loadedApproval.id])

        // 5. App Lock immediately wipes all cards, hosts, and blocks approvals & refreshes.
        store.searchQuery = "Claude"
        store.setLocked(true)
        XCTAssertTrue(store.allCards.isEmpty)
        XCTAssertTrue(store.needsYouCards.isEmpty)
        XCTAssertTrue(store.runningCards.isEmpty)
        XCTAssertTrue(store.idleRecentCards.isEmpty)
        XCTAssertTrue(store.searchQuery.isEmpty)

        let lockedDecision = await store.resolveApproval(
            cardID: loadedApproval.id,
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(lockedDecision, .deniedWhileLocked)

        await store.refresh(for: profile)
        XCTAssertTrue(store.allCards.isEmpty)
        XCTAssertFalse(AppLockPolicy.allowsMissionControlPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsMissionControlApprovalDecision(isLocked: true))
    }

    func testHttp409ReturnsRequiresInAppFullViewRoute() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockMissionHTTPTransport()
        transport.handler = { req, _ in
            return (Data("{}".utf8), Self.makeHTTP(url: req.url!, status: 409))
        }
        let client = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let card = MissionControlCard(
            kind: .codingSession,
            itemID: "s-409",
            title: "Question",
            agentDisplayName: "Claude",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "req-409",
            isApprovalPreviewLoaded: true
        )
        let outcome = await client.resolveApproval(profile: profile, card: card, allow: true)
        XCTAssertEqual(outcome, .requiresInApp(route: "#/s/s-409"))
    }

    @MainActor
    func testFastPathRouterMissionControlStateClearsOnLockAndTargetSelect() {
        let suite = "com.shifamily.pocketagent.mc.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let router = FastPathRouter(defaults: defaults)
        router.setFastPathEnabled(true)
        router.openMissionControl()
        XCTAssertTrue(router.isShowingMissionControl)

        router.selectNativeTarget(.codingSession(
            sessionID: "s1",
            hostID: nil,
            title: "Chat",
            agentDisplayName: "Claude",
            cwd: "/src",
            isLive: true
        ))
        XCTAssertFalse(router.isShowingMissionControl)

        router.openMissionControl()
        XCTAssertTrue(router.isShowingMissionControl)
        router.setLocked(true)
        XCTAssertFalse(router.isShowingMissionControl)
        router.openMissionControl()
        XCTAssertFalse(router.isShowingMissionControl)
    }

    func testMultiHostHubClientFanoutAndApprovalEnrichment() async throws {
        let profile = try Self.makeProfile(kind: .hub)
        let transport = MockMissionHTTPTransport()
        transport.handler = { req, _ in
            let url = req.url!
            switch url.path {
            case "/api/hub/hosts":
                let body = """
                {"hosts":[
                  {"id":"h1","label":"Host One","enabled":true,"isDefault":true,"status":{"online":true}},
                  {"id":"h2","label":"Host Two","enabled":true,"isDefault":false,"status":{"online":true}}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h1/api/sessions":
                let body = """
                {"sessions":[
                  {"id":"s1","title":"Approval Task","agent":"claude","agentDisplayName":"Claude Code","cwd":"/app","workspaceLabel":"app","status":"running","transport":"structured","busy":true,"busySince":1700000000000,"pendingApprovalsCount":1,"pendingApprovalId":"perm-1","model":"Sonnet 4.6"}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h1/api/sessions/s1/permissions":
                let body = """
                {"permissions":[
                  {"kind":"permission_request","id":"perm-1","toolName":"Bash","title":"Run Bash","displayName":"Bash","input":{"command":"pnpm test"},"canAllowForSession":true}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h2/api/sessions":
                let body = """
                {"sessions":[
                  {"id":"s2","title":"Running Task","agent":"codex","agentDisplayName":"Codex","cwd":"/srv","workspaceLabel":"srv","status":"running","transport":"structured","busy":true,"busySince":1700000000000,"pendingApprovalsCount":0,"model":"GPT-5"}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h1/api/planner/chats", "/h/h2/api/planner/chats":
                return (Data(#"{"chats":[]}"#.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h1/api/projects", "/h/h2/api/projects":
                return (Data(#"{"projects":[]}"#.utf8), Self.makeHTTP(url: url, status: 200))
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_hub_sid=ok")
        )
        let snapshot = try await client.fetchBoardSnapshot(profile: profile)
        XCTAssertEqual(snapshot.hosts.count, 2)
        let buckets = MissionControlBucketer.bucket(cards: snapshot.cards)
        XCTAssertEqual(buckets.needsYou.count, 1)
        XCTAssertEqual(buckets.running.count, 1)

        let apCard = try XCTUnwrap(buckets.needsYou.first)
        XCTAssertEqual(apCard.hostID, "h1")
        XCTAssertEqual(apCard.approvalToolName, "Bash")
        XCTAssertTrue(apCard.isApprovalPreviewLoaded)
        XCTAssertTrue(apCard.allowsInlineApproval)

        let runCard = try XCTUnwrap(buckets.running.first)
        XCTAssertEqual(runCard.hostID, "h2")
        XCTAssertEqual(runCard.model, "GPT-5")
    }
}
