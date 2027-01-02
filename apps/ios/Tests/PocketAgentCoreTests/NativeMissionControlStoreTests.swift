import Foundation
import XCTest
@testable import PocketAgentCore

private final class MockMissionControlService: NativeMissionControlService, @unchecked Sendable {
    var snapshotResult: Result<MissionControlSnapshot, Error> = .success(MissionControlSnapshot())
    var approvalOutcome: AttentionApprovalActionOutcome = .resolved(approvalID: "ap-1", decision: .allow)
    var resolvedCalls: [(cardID: String, expectedApprovalID: String, allow: Bool)] = []
    var stoppedCardIDs: [String] = []
    var fetchCount: Int = 0

    func fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> MissionControlSnapshot {
        fetchCount += 1
        return try snapshotResult.get()
    }

    func resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalID: String,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        resolvedCalls.append((card.id, expectedApprovalID, allow))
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
            expectedApprovalID: "ap-ok",
            allow: true,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(nonExplicit, .requiresExplicitUserAction)
        XCTAssertTrue(service.resolvedCalls.isEmpty)

        // 2. Truncated approval fails closed on inline Allow (requires Full View), while Deny still works.
        XCTAssertFalse(truncatedApproval.allowsInlineApproval)
        XCTAssertFalse(truncatedApproval.allowsInlineApproval(isInputExpanded: true))
        let truncatedAllow = await store.resolveApproval(
            cardID: truncatedApproval.id,
            expectedApprovalID: "ap-trunc",
            allow: true,
            explicitUserAction: true,
            isInputExpanded: true,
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
            expectedApprovalID: "ap-ok",
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(okOutcome, .resolved(approvalID: "ap-1", decision: .allow))
        XCTAssertEqual(service.resolvedCalls.first?.expectedApprovalID, "ap-ok")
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
            expectedApprovalID: "ap-ok",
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
        let outcome = await client.resolveApproval(
            profile: profile,
            card: card,
            expectedApprovalID: "req-409",
            allow: true
        )
        XCTAssertEqual(outcome, .requiresInApp(route: "#/s/s-409"))
    }

    // MARK: - Round 1 Rework: Long-Input Visibility, Approval ID Binding & Exact Preview Matching

    @MainActor
    func testLongMultiLineInputRequiresFullExpansionBeforeInlineAllowAndTruncatedAlwaysRefuses() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let service = MockMissionControlService()

        // 16-line command where lines 1-14 look harmless and line 15 is destructive (`rm -rf`).
        var lines = (1...14).map { "echo step \($0)" }
        lines.append("rm -rf /important/production/data")
        lines.append("echo done")
        let hiddenDestructiveCommand = lines.joined(separator: "\n")

        let longCard = MissionControlCard(
            kind: .codingSession,
            itemID: "s-long",
            title: "Multi-line script",
            agentDisplayName: "Claude Code",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-long",
            approvalToolName: "Bash",
            approvalInputPreview: hiddenDestructiveCommand,
            isApprovalPreviewLoaded: true,
            isApprovalInputTruncated: false,
            approvalInputTotalChars: hiddenDestructiveCommand.count,
            approvalHasQuestions: false
        )

        // Card whose server-reported total length exceeds preview length (hidden tail).
        let mismatchLengthCard = MissionControlCard(
            kind: .codingSession,
            itemID: "s-mismatch",
            title: "Hidden tail",
            agentDisplayName: "Claude Code",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-mismatch",
            approvalToolName: "Bash",
            approvalInputPreview: "echo hi",
            isApprovalPreviewLoaded: true,
            isApprovalInputTruncated: false,
            approvalInputTotalChars: 20_000,
            approvalHasQuestions: false
        )

        XCTAssertTrue(longCard.approvalPreviewNeedsExpansion)
        XCTAssertEqual(longCard.approvalInputLineCount, 16)
        // Collapsed state MUST disable inline Allow so line 15 (`rm -rf`) cannot be approved unseen.
        XCTAssertFalse(longCard.allowsInlineApproval)
        XCTAssertFalse(longCard.allowsInlineApproval(isInputExpanded: false))
        // Expanded scrollable view shows all 16 lines with zero line limit -> inline Allow unlocks.
        XCTAssertTrue(longCard.allowsInlineApproval(isInputExpanded: true))

        // Hidden tail / truncated payload MUST NEVER allow inline Allow even when expanded.
        XCTAssertTrue(mismatchLengthCard.hasHiddenOrTruncatedInput)
        XCTAssertFalse(mismatchLengthCard.allowsInlineApproval(isInputExpanded: false))
        XCTAssertFalse(mismatchLengthCard.allowsInlineApproval(isInputExpanded: true))

        service.snapshotResult = .success(MissionControlSnapshot(cards: [longCard, mismatchLengthCard]))
        service.approvalOutcome = .resolved(approvalID: "ap-long", decision: .allow)
        let store = NativeMissionControlStore(service: service)
        await store.refresh(for: profile)

        // 1. Attempting Allow while collapsed (full input not shown) is strictly refused.
        let collapsedAllow = await store.resolveApproval(
            cardID: longCard.id,
            expectedApprovalID: "ap-long",
            allow: true,
            explicitUserAction: true,
            isInputExpanded: false,
            profile: profile
        )
        XCTAssertEqual(collapsedAllow, .requiresInApp(route: "#/s/s-long"))
        XCTAssertTrue(service.resolvedCalls.isEmpty)

        // 2. Attempting Allow on hidden-tail card even when expanded is strictly refused.
        let mismatchAllow = await store.resolveApproval(
            cardID: mismatchLengthCard.id,
            expectedApprovalID: "ap-mismatch",
            allow: true,
            explicitUserAction: true,
            isInputExpanded: true,
            profile: profile
        )
        XCTAssertEqual(mismatchAllow, .requiresInApp(route: "#/s/s-mismatch"))
        XCTAssertTrue(service.resolvedCalls.isEmpty)

        // 3. Deny still works on collapsed long-input card (safe fail-closed rejection).
        service.approvalOutcome = .resolved(approvalID: "ap-mismatch", decision: .deny)
        let collapsedDeny = await store.resolveApproval(
            cardID: mismatchLengthCard.id,
            expectedApprovalID: "ap-mismatch",
            allow: false,
            explicitUserAction: true,
            isInputExpanded: false,
            profile: profile
        )
        XCTAssertEqual(collapsedDeny, .resolved(approvalID: "ap-mismatch", decision: .deny))
        XCTAssertEqual(service.resolvedCalls.count, 1)
        XCTAssertEqual(service.resolvedCalls[0].expectedApprovalID, "ap-mismatch")
        XCTAssertEqual(service.resolvedCalls[0].allow, false)

        // 4. Once expanded into the unclipped scrollable full-input view, explicit Allow succeeds.
        service.approvalOutcome = .resolved(approvalID: "ap-long", decision: .allow)
        let expandedAllow = await store.resolveApproval(
            cardID: longCard.id,
            expectedApprovalID: "ap-long",
            allow: true,
            explicitUserAction: true,
            isInputExpanded: true,
            profile: profile
        )
        XCTAssertEqual(expandedAllow, .resolved(approvalID: "ap-long", decision: .allow))
        XCTAssertEqual(service.resolvedCalls.count, 2)
        XCTAssertEqual(service.resolvedCalls[1].expectedApprovalID, "ap-long")
        XCTAssertEqual(service.resolvedCalls[1].allow, true)
    }

    @MainActor
    func testResolveApprovalRefusesAndReloadsWhenApprovalSwappedBetweenRenderAndTap() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let service = MockMissionControlService()

        let initialCard = MissionControlCard(
            kind: .codingSession,
            itemID: "s-swap",
            title: "Build Agent",
            agentDisplayName: "Claude Code",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-safe-1",
            approvalToolName: "Bash",
            approvalInputPreview: "git status",
            isApprovalPreviewLoaded: true
        )
        let swappedCard = MissionControlCard(
            kind: .codingSession,
            itemID: "s-swap",
            title: "Build Agent",
            agentDisplayName: "Claude Code",
            isLive: true,
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: "ap-danger-2",
            approvalToolName: "Bash",
            approvalInputPreview: "rm -rf /",
            isApprovalPreviewLoaded: true
        )
        // Binding keys MUST differ so UI resets expanded state on approval swap.
        XCTAssertNotEqual(initialCard.approvalBindingKey, swappedCard.approvalBindingKey)

        service.snapshotResult = .success(MissionControlSnapshot(cards: [initialCard]))
        let store = NativeMissionControlStore(service: service)
        await store.refresh(for: profile)
        XCTAssertEqual(store.needsYouCards.first?.pendingApprovalID, "ap-safe-1")

        // Background poll swaps in `ap-danger-2` just before the user's tap for `ap-safe-1` lands.
        service.snapshotResult = .success(MissionControlSnapshot(cards: [swappedCard]))
        await store.refresh(for: profile, silent: true)
        XCTAssertEqual(store.needsYouCards.first?.pendingApprovalID, "ap-danger-2")
        let fetchesBeforeTap = service.fetchCount

        // Stale Allow tap bound to rendered `ap-safe-1` MUST be refused, send zero action, and reload.
        let staleAllow = await store.resolveApproval(
            cardID: initialCard.id,
            expectedApprovalID: "ap-safe-1",
            allow: true,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(staleAllow, .staleGeneration)
        XCTAssertTrue(service.resolvedCalls.isEmpty)
        XCTAssertEqual(service.fetchCount, fetchesBeforeTap + 1)
        XCTAssertNotNil(store.errorMessage)
        XCTAssertEqual(store.needsYouCards.first?.pendingApprovalID, "ap-danger-2")

        // Stale Deny tap bound to rendered `ap-safe-1` MUST also be refused without acting on `ap-danger-2`.
        let staleDeny = await store.resolveApproval(
            cardID: initialCard.id,
            expectedApprovalID: "ap-safe-1",
            allow: false,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(staleDeny, .staleGeneration)
        XCTAssertTrue(service.resolvedCalls.isEmpty)
        XCTAssertEqual(service.fetchCount, fetchesBeforeTap + 2)

        // Direct client-level check also refuses mismatched approval ID without hitting HTTP transport.
        let transport = MockMissionHTTPTransport()
        transport.handler = { _, _ in
            XCTFail("HTTP transport must not be called when expectedApprovalID mismatches card")
            throw HeadlessClientError.networkUnavailable("should not be reached")
        }
        let client = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let clientOutcome = await client.resolveApproval(
            profile: profile,
            card: swappedCard,
            expectedApprovalID: "ap-safe-1",
            allow: true
        )
        XCTAssertEqual(clientOutcome, .staleGeneration)
    }

    func testApprovalPreviewEnrichmentRequiresExactIDAndNeverFallsBackToAnotherRequest() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockMissionHTTPTransport()
        transport.handler = { req, _ in
            let url = req.url!
            switch url.path {
            case "/api/sessions":
                // s-mismatch expects `perm-1`, while /permissions only has `perm-2`.
                // s-nil has awaitingApproval (`pendingApprovalsCount: 1`) with no actionable `pendingApprovalId`.
                let body = """
                {"sessions":[
                  {"id":"s-mismatch","title":"Mismatched","agent":"claude","agentDisplayName":"Claude Code","cwd":"/app","status":"running","transport":"structured","busy":true,"pendingApprovalsCount":1,"pendingApprovalId":"perm-1"},
                  {"id":"s-nil","title":"Question Only","agent":"claude","agentDisplayName":"Claude Code","cwd":"/app","status":"running","transport":"structured","busy":true,"pendingApprovalsCount":1}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/api/sessions/s-mismatch/permissions":
                let body = """
                {"permissions":[
                  {"kind":"permission_request","id":"perm-2","toolName":"Bash","title":"Other","displayName":"Bash","input":{"command":"echo harmless"}}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/api/sessions/s-nil/permissions":
                let body = """
                {"permissions":[
                  {"kind":"permission_request","id":"perm-other","toolName":"Bash","title":"Other","displayName":"Bash","input":{"command":"echo other"}}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/api/planner/chats":
                let body = """
                {"chats":[
                  {"id":"chat-mismatch","workspaceName":"Ops","title":"Pocket Check","awaitingApproval":true,"pendingApprovalId":"pa-1","busy":true}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/api/planner/chats/chat-mismatch/history":
                let body = """
                {"events":[
                  {"kind":"permission_request","id":"pa-2","toolName":"read_file","title":"Read","displayName":"Read","input":{"path":"README.md"}}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/api/projects":
                return (Data(#"{"projects":[]}"#.utf8), Self.makeHTTP(url: url, status: 200))
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let snapshot = try await client.fetchBoardSnapshot(profile: profile)

        let sessionMismatch = try XCTUnwrap(snapshot.cards.first(where: { $0.itemID == "s-mismatch" }))
        XCTAssertEqual(sessionMismatch.pendingApprovalID, "perm-1")
        XCTAssertFalse(sessionMismatch.isApprovalPreviewLoaded)
        XCTAssertNil(sessionMismatch.approvalInputPreview)
        XCTAssertFalse(sessionMismatch.allowsInlineApproval(isInputExpanded: true))

        let sessionNil = try XCTUnwrap(snapshot.cards.first(where: { $0.itemID == "s-nil" }))
        XCTAssertNil(sessionNil.pendingApprovalID)
        XCTAssertFalse(sessionNil.isApprovalPreviewLoaded)
        XCTAssertFalse(sessionNil.allowsInlineApproval(isInputExpanded: true))

        let pocketMismatch = try XCTUnwrap(snapshot.cards.first(where: { $0.itemID == "chat-mismatch" }))
        XCTAssertEqual(pocketMismatch.pendingApprovalID, "pa-1")
        XCTAssertFalse(pocketMismatch.isApprovalPreviewLoaded)
        XCTAssertNil(pocketMismatch.approvalInputPreview)
        XCTAssertFalse(pocketMismatch.allowsInlineApproval(isInputExpanded: true))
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

    func testFleetAndMissionControlDeduplicateSessionsAndSupersededApprovals() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockMissionHTTPTransport()
        transport.handler = { request, _ in
            let url = try XCTUnwrap(request.url)
            let json: String
            switch url.path {
            case "/api/sessions":
                json = """
                {
                  "sessions": [
                    {"id":"s-old-killed","title":"Dup Chat","agent":"agy","status":"killed","transport":"structured","agentSessionId":"conv-1","lastActivityAt":2000,"pendingApprovalsCount":1,"pendingApprovalId":"stale-ap"},
                    {"id":"s-live","title":"Dup Chat","agent":"agy","status":"running","transport":"structured","agentSessionId":"conv-1","lastActivityAt":1500},
                    {"id":"s-dead-1","title":"Old Chat","agent":"agy","status":"killed","transport":"structured","agentSessionId":"conv-2","lastActivityAt":1000},
                    {"id":"s-dead-2","title":"Old Chat","agent":"agy","status":"exited","transport":"structured","agentSessionId":"conv-2","lastActivityAt":3000},
                    {"id":"s-resuming","title":"Boot Chat","agent":"claude","status":"killed","resuming":true,"transport":"structured","agentSessionId":"conv-3","lastActivityAt":1000},
                    {"id":"s-resuming-old","title":"Boot Chat","agent":"claude","status":"killed","resuming":false,"transport":"structured","agentSessionId":"conv-3","lastActivityAt":4000},
                    {"id":"sh-old","title":"tmux","agent":"shell","status":"exited","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","lastActivityAt":1000},
                    {"id":"sh-live","title":"tmux","agent":"shell","status":"running","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","lastActivityAt":2000}
                  ]
                }
                """
            case "/api/projects":
                json = """
                {
                  "projects": [
                    {
                      "cwd": "/repo",
                      "name": "Repo",
                      "chats": [
                        {"id":"c1","sessionId":"s-old-killed","conversationId":"conv-1","pinned":true},
                        {"id":"c2","sessionId":"s-dead-1","pinned":true}
                      ]
                    }
                  ],
                  "shells": [
                    {"id":"sh-proj","sessionId":"sh-proj","title":"tmux","agent":"shell","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","live":false,"status":"exited","pinned":true,"updatedAt":500}
                  ]
                }
                """
            case "/api/planner/chats":
                json = #"{"chats":[]}"#
            case "/api/notes/vaults":
                json = #"{"vaults":[]}"#
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
            return (Data(json.utf8), Self.makeHTTP(url: url, status: 200))
        }

        let fleetClient = NativeFleetClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let fleet = try await fleetClient.fetchHomeSnapshot(profile: profile, selectedHostID: nil)
        XCTAssertEqual(fleet.sessions.map(\.sessionID), ["s-live", "s-dead-2", "s-resuming"])
        XCTAssertEqual(fleet.sessions.map(\.pinned), [true, true, false])
        XCTAssertEqual(fleet.shells.map(\.sessionID), ["sh-live"])
        XCTAssertEqual(fleet.shells.first?.pinned, true)
        XCTAssertTrue(fleet.pendingApprovals.isEmpty)

        let missionClient = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let board = try await missionClient.fetchBoardSnapshot(profile: profile)
        let cardsByID = Dictionary(uniqueKeysWithValues: board.cards.map { ($0.itemID, $0) })
        XCTAssertEqual(Set(cardsByID.keys), Set(["s-live", "s-dead-2", "s-resuming", "sh-live"]))
        XCTAssertEqual(cardsByID["s-live"]?.pinned, true)
        XCTAssertEqual(cardsByID["s-dead-2"]?.pinned, true)
        XCTAssertEqual(cardsByID["s-resuming"]?.pinned, false)
        XCTAssertTrue(board.cards.allSatisfy { !$0.awaitingApproval })
    }

    func testMissionControlExcludesScheduledTasksAndTheirSubagentsAndSessions() async throws {
        let profile = try Self.makeProfile(kind: .standalone)
        let transport = MockMissionHTTPTransport()
        transport.handler = { request, _ in
            let url = try XCTUnwrap(request.url)
            let json: String
            switch url.path {
            case "/api/sessions":
                json = """
                {
                  "sessions": [
                    {"id":"s-regular","title":"Regular Coding","agent":"claude","status":"running","transport":"structured","busy":true,"lastActivityAt":2000},
                    {"id":"s-cron-direct","title":"Nightly Lint","agent":"claude","status":"running","transport":"structured","busy":true,"cronJobId":"cron-1","lastActivityAt":2500},
                    {"id":"s-cron-from-pa","title":"Cron Worker","agent":"claude","status":"running","transport":"structured","busy":true,"plannerChatId":"p-cron","lastActivityAt":2600},
                    {"id":"s-cron-from-sub","title":"Cron Sub Worker","agent":"claude","status":"running","transport":"structured","busy":true,"plannerChatId":"p-cron-sub","lastActivityAt":2700},
                    {"id":"s-empty-cron","title":"Empty Cron","agent":"claude","status":"running","transport":"structured","busy":true,"cronJobId":"","lastActivityAt":2100}
                  ]
                }
                """
            case "/api/planner/chats":
                json = """
                {
                  "chats": [
                    {"id":"p-regular","title":"User PA Chat","busy":false,"unread":true,"lastActivityAt":3000},
                    {"id":"p-cron","title":"Daily Digest","cronJobId":"cron-1","busy":true,"awaitingApproval":true,"pendingApprovalId":"ap-1","lastActivityAt":3100},
                    {"id":"p-cron-sub","title":"Digest Helper","parentChatId":"p-cron","busy":true,"unread":true,"lastActivityAt":3200},
                    {"id":"p-cycle-a","title":"Cycle A","parentChatId":"p-cycle-b","unread":true,"lastActivityAt":3300},
                    {"id":"p-cycle-b","title":"Cycle B","parentChatId":"p-cycle-a","unread":true,"lastActivityAt":3400}
                  ]
                }
                """
            case "/api/projects":
                json = #"{"projects":[]}"#
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
            return (Data(json.utf8), Self.makeHTTP(url: url, status: 200))
        }

        let missionClient = NativeMissionControlClient(
            transport: transport,
            cookieProvider: MockMissionCookieProvider(header: "pocketagent_sid=ok")
        )
        let board = try await missionClient.fetchBoardSnapshot(profile: profile)
        XCTAssertEqual(
            Set(board.cards.map(\.itemID)),
            Set(["s-regular", "s-empty-cron", "p-regular", "p-cycle-a", "p-cycle-b"])
        )
    }
}
