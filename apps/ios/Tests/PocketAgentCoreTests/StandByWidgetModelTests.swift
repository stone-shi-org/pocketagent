import Foundation
import XCTest
@testable import PocketAgentCore

final class StandByWidgetModelTests: XCTestCase {
    private let sampleDate = Date(timeIntervalSince1970: 1_766_700_000)

    // MARK: - 1. High-Contrast State Mapping (idle / running / approval-needed / ci-failed / offline / restricted)

    func testMapsAllCoreOperationalAndRestrictedStatesWithPriorityOrdering() {
        // 1. Idle (online, zero approvals, zero CI failures, zero active agents)
        let idleSnap = WidgetSummarySnapshot(
            serverName: "Secret Internal Server",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 0,
            ciRunningCount: 0,
            ciPassedCount: 3,
            ciFailedCount: 0,
            fetchedAt: sampleDate
        )
        let idleModel = StandByWidgetModel.from(snapshot: idleSnap)
        XCTAssertEqual(idleModel.state, .idle)
        XCTAssertEqual(idleModel.tone, .green)
        XCTAssertEqual(idleModel.heroCount, 0)
        XCTAssertFalse(idleModel.hasBlockingApprovalAlert)
        XCTAssertEqual(idleModel.ciBadge, .passed(3))
        XCTAssertEqual(idleModel.primaryDeepLinkURL.absoluteString, "pocketagent://agents")
        XCTAssertEqual(idleModel.lastUpdatedDate, sampleDate)

        // 2. Running (active agents > 0, no approvals, no CI failure)
        let runningSnap = WidgetSummarySnapshot(
            serverName: "Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 4,
            onlineHosts: 3,
            totalHosts: 3,
            ciRunningCount: 1,
            ciPassedCount: 2,
            ciFailedCount: 0,
            fetchedAt: sampleDate
        )
        let runningModel = StandByWidgetModel.from(snapshot: runningSnap)
        XCTAssertEqual(runningModel.state, .running)
        XCTAssertEqual(runningModel.tone, .blue)
        XCTAssertEqual(runningModel.heroCount, 4)
        XCTAssertEqual(runningModel.activeAgentsCount, 4)
        XCTAssertEqual(runningModel.ciBadge, .running(1))
        XCTAssertEqual(runningModel.hostsCountBadge, "3/3 HOSTS")
        XCTAssertEqual(runningModel.primaryDeepLinkURL.absoluteString, "pocketagent://agents")

        // Running also triggers when activeAgents == 0 but CI build is actively running.
        let ciOnlyRunningSnap = WidgetSummarySnapshot(
            serverName: "Hub",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 0,
            ciRunningCount: 2,
            fetchedAt: sampleDate
        )
        XCTAssertEqual(StandByWidgetModel.mapState(for: ciOnlyRunningSnap), .running)

        // 3. Approval-needed (highest priority over CI failure and running)
        let approvalSnap = WidgetSummarySnapshot(
            serverName: "Hub",
            serverKind: .hub,
            reachability: .degraded,
            pendingApprovals: 2,
            activeAgents: 5,
            onlineHosts: 2,
            totalHosts: 3,
            ciRunningCount: 0,
            ciPassedCount: 1,
            ciFailedCount: 1,
            fetchedAt: sampleDate
        )
        let approvalModel = StandByWidgetModel.from(snapshot: approvalSnap)
        XCTAssertEqual(approvalModel.state, .approvalNeeded)
        XCTAssertEqual(approvalModel.tone, .amber)
        XCTAssertEqual(approvalModel.heroCount, 2)
        XCTAssertEqual(approvalModel.pendingApprovalsCount, 2)
        XCTAssertEqual(approvalModel.activeAgentsCount, 5)
        XCTAssertTrue(approvalModel.hasBlockingApprovalAlert)
        // CI failure badge remains visible alongside blocking approval alert!
        XCTAssertEqual(approvalModel.ciBadge, .failed(1))
        XCTAssertEqual(approvalModel.primaryDeepLinkURL.absoluteString, "pocketagent://inbox")
        XCTAssertEqual(approvalModel.inboxDeepLinkURL.absoluteString, "pocketagent://inbox")
        XCTAssertEqual(approvalModel.agentsDeepLinkURL.absoluteString, "pocketagent://agents")

        // 4. CI-failed (priority over running/idle when approvals == 0)
        let ciFailSnap = WidgetSummarySnapshot(
            serverName: "HomeSrv",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 3,
            ciRunningCount: 1,
            ciPassedCount: 4,
            ciFailedCount: 2,
            fetchedAt: sampleDate
        )
        let ciFailModel = StandByWidgetModel.from(snapshot: ciFailSnap)
        XCTAssertEqual(ciFailModel.state, .ciFailed)
        XCTAssertEqual(ciFailModel.tone, .red)
        XCTAssertEqual(ciFailModel.heroCount, 2)
        XCTAssertEqual(ciFailModel.activeAgentsCount, 3)
        XCTAssertFalse(ciFailModel.hasBlockingApprovalAlert)
        XCTAssertEqual(ciFailModel.ciBadge, .failed(2))
        XCTAssertEqual(ciFailModel.ciBadge.shortLabel, "CI 2 FAIL")
        XCTAssertEqual(ciFailModel.primaryDeepLinkURL.absoluteString, "pocketagent://inbox")

        // 5. Offline (never reports online/running even if cached counts exist)
        let offlineSnap = WidgetSummarySnapshot(
            serverName: "HomeSrv",
            serverKind: .standalone,
            reachability: .offline,
            pendingApprovals: 1,
            activeAgents: 2,
            ciFailedCount: 1,
            fetchedAt: sampleDate,
            lastErrorMessage: "Offline"
        )
        let offlineModel = StandByWidgetModel.from(snapshot: offlineSnap)
        XCTAssertEqual(offlineModel.state, .offline)
        XCTAssertEqual(offlineModel.tone, .red)
        XCTAssertFalse(offlineModel.isRestricted)
        XCTAssertEqual(offlineModel.primaryDeepLinkURL.absoluteString, "pocketagent://agents")

        // 6. Restricted states (locked / unauthenticated / unconfigured) hide all counts, CI, and timestamps.
        for (reachability, expectedState) in [
            (WidgetReachability.locked, StandByMonitorState.locked),
            (WidgetReachability.unauthenticated, StandByMonitorState.unauthenticated),
            (WidgetReachability.unconfigured, StandByMonitorState.unconfigured),
        ] {
            let restrictedSnap = WidgetSummarySnapshot(
                serverName: "Secret Server Name",
                serverKind: .hub,
                reachability: reachability,
                pendingApprovals: 9,
                activeAgents: 7,
                onlineHosts: 2,
                totalHosts: 2,
                ciRunningCount: 2,
                ciPassedCount: 4,
                ciFailedCount: 3,
                fetchedAt: sampleDate
            )
            let restrictedModel = StandByWidgetModel.from(snapshot: restrictedSnap)
            XCTAssertEqual(restrictedModel.state, expectedState)
            XCTAssertTrue(restrictedModel.isRestricted)
            XCTAssertNil(restrictedModel.heroCount)
            XCTAssertEqual(restrictedModel.activeAgentsCount, 0)
            XCTAssertEqual(restrictedModel.pendingApprovalsCount, 0)
            XCTAssertFalse(restrictedModel.hasBlockingApprovalAlert)
            XCTAssertEqual(restrictedModel.ciBadge, .hidden)
            XCTAssertNil(restrictedModel.hostsCountBadge)
            XCTAssertNil(restrictedModel.lastUpdatedDate)
            let rendered = restrictedModel.allRenderedStrings.joined(separator: " ")
            XCTAssertFalse(rendered.contains("9"))
            XCTAssertFalse(rendered.contains("7"))
            XCTAssertFalse(rendered.contains("Secret"))
        }
    }

    // MARK: - 2. Night Mode & StandBy Full-Bleed Rendering Invariants

    func testStandByNightModeRenderingInvariants() {
        let snap = WidgetSummarySnapshot(
            serverName: "Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 1,
            activeAgents: 2,
            ciFailedCount: 1,
            fetchedAt: sampleDate
        )

        // Daytime StandBy (container background removed, fullColor)
        let standByDay = StandByWidgetModel.from(
            snapshot: snap,
            showsContainerBackground: false,
            renderingMode: .fullColor
        ).renderPolicy
        XCTAssertTrue(standByDay.isStandByFullBleed)
        XCTAssertFalse(standByDay.isNightModeTinted)
        XCTAssertTrue(standByDay.usesTransparentCardFill)
        XCTAssertEqual(standByDay.cardFillOpacity, 0.0)
        XCTAssertGreaterThan(standByDay.heroNumberFontSizeSmall, 50.0)
        XCTAssertTrue(standByDay.accentsHeroContent)
        XCTAssertTrue(standByDay.requiresIconAndTextDistinction)

        // StandBy Night Mode (monochrome red tint: accented & vibrant)
        for nightMode in [StandByWidgetRenderingMode.accented, .vibrant] {
            let policy = StandByWidgetModel.from(
                snapshot: snap,
                showsContainerBackground: false,
                renderingMode: nightMode
            ).renderPolicy
            XCTAssertTrue(policy.isStandByFullBleed)
            XCTAssertTrue(policy.isNightModeTinted)
            XCTAssertTrue(policy.usesTransparentCardFill, "Night Mode must never render solid card slabs")
            XCTAssertEqual(policy.cardFillOpacity, 0.0)
            XCTAssertGreaterThan(policy.borderStrokeOpacity, standByDay.borderStrokeOpacity)
            XCTAssertTrue(policy.accentsHeroContent)
            XCTAssertTrue(policy.requiresIconAndTextDistinction)
        }

        // Home Screen fullColor retains dark card fill and slightly tighter hero typography.
        let homeFullColor = StandByWidgetModel.from(
            snapshot: snap,
            showsContainerBackground: true,
            renderingMode: .fullColor
        ).renderPolicy
        XCTAssertFalse(homeFullColor.isStandByFullBleed)
        XCTAssertFalse(homeFullColor.isNightModeTinted)
        XCTAssertFalse(homeFullColor.usesTransparentCardFill)
        XCTAssertGreaterThan(homeFullColor.cardFillOpacity, 0.0)
        XCTAssertLessThan(homeFullColor.heroNumberFontSizeSmall, standByDay.heroNumberFontSizeSmall)

        // Even with container background shown, tinted/vibrant mode suppresses opaque card fills.
        let homeTinted = StandByWidgetModel.from(
            snapshot: snap,
            showsContainerBackground: true,
            renderingMode: .accented
        ).renderPolicy
        XCTAssertTrue(homeTinted.isNightModeTinted)
        XCTAssertTrue(homeTinted.usesTransparentCardFill)
        XCTAssertEqual(homeTinted.cardFillOpacity, 0.0)

        // Non-color-only invariant: every operational state has a UNIQUE SF Symbol AND non-empty badge text
        // so monochrome Night Mode red tint never makes states indistinguishable.
        let operationalStates: [StandByMonitorState] = [
            .approvalNeeded, .ciFailed, .running, .idle, .offline, .locked,
        ]
        let icons = Set(operationalStates.map(\.systemImage))
        let badges = Set(operationalStates.map(\.badgeTitle))
        XCTAssertEqual(icons.count, operationalStates.count, "Every StandBy state must have a distinct SF Symbol")
        XCTAssertEqual(badges.count, operationalStates.count, "Every StandBy state must have a distinct badge label")
        for state in StandByMonitorState.allCases {
            XCTAssertFalse(state.systemImage.isEmpty)
            XCTAssertFalse(state.badgeTitle.isEmpty)
        }
    }

    // MARK: - 3. Zero Private Strings & Deep-Link Parsing

    func testZeroPrivateStringsLeakIntoStandByModelAndDeepLinksParseCleanly() throws {
        let sensitiveSnap = WidgetSummarySnapshot(
            serverName: "Private-Prod-Box pah_1234567890abcdef",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 1,
            activeAgents: 2,
            onlineHosts: 1,
            totalHosts: 2,
            ciRunningCount: 0,
            ciPassedCount: 1,
            ciFailedCount: 1,
            fetchedAt: sampleDate,
            lastErrorMessage: "Internal host error detail"
        )
        let model = StandByWidgetModel.from(snapshot: sensitiveSnap)
        let combined = model.allRenderedStrings.joined(separator: " | ")

        XCTAssertFalse(combined.contains("Private-Prod-Box"))
        XCTAssertFalse(combined.contains("pah_"))
        XCTAssertFalse(combined.contains("Internal host"))
        XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(combined))

        // Verify inbox & agents deep links parse cleanly and defer under App Lock.
        let inboxLink = try XCTUnwrap(PocketAgentDeepLink.parse(WidgetDeepLinks.inboxURL()))
        XCTAssertEqual(inboxLink, .quickAction(.openInbox, hostID: nil))
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: inboxLink, isLocked: true), .deferUntilUnlocked)

        let agentsLink = try XCTUnwrap(PocketAgentDeepLink.parse(WidgetDeepLinks.agentsURL()))
        XCTAssertEqual(agentsLink, .quickAction(.openAgents, hostID: nil))
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: agentsLink, isLocked: true), .deferUntilUnlocked)
    }

    // MARK: - 4. Counts-Only CI Fetching, Failure Retention, Unknown State & Backward-Compatible Decoding

    func testWidgetSummaryClientFetchesCountsOnlyCIStatusRetainsPriorOnFailureHidesUnknownAndDecodesLegacy() async throws {
        final class MockTransport: HeadlessHTTPTransport, @unchecked Sendable {
            let handler: @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)
            init(handler: @escaping @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)) {
                self.handler = handler
            }
            func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
                try handler(request)
            }
            func streamSSE(
                for request: URLRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: @Sendable (String) -> Bool
            ) async throws -> HTTPURLResponse {
                fatalError("Unexpected SSE call")
            }
        }
        struct StaticCookie: SessionCookieProvider, Sendable {
            let cookie: String
            func cookieHeader(for url: URL) async -> String? { cookie }
        }

        let summaryJSON = """
        {
          "needYou": 0,
          "running": 2,
          "unread": 0,
          "idle": 1,
          "queued": 0,
          "byKind": {
            "coding": { "needYou": 0, "running": 2, "unread": 0, "idle": 1 },
            "pocket": { "needYou": 0, "running": 0, "unread": 0 }
          },
          "computedAt": 1766700000000
        }
        """
        let ciJSON = """
        {
          "items": [
            { "id": "w1", "repoName": "secret-repo-alpha", "branch": "feat/private-auth", "chatTitle": "Secret Chat", "state": "failed", "unseen": true },
            { "id": "w2", "repoName": "secret-repo-beta", "branch": "main", "chatTitle": "Deploy", "state": "passed", "unseen": false },
            { "id": "w3", "repoName": "secret-repo-gamma", "branch": "dev", "chatTitle": "Build", "state": "running", "unseen": false },
            { "id": "w4", "repoName": "secret-repo-delta", "branch": "old", "chatTitle": "Cancelled", "state": "cancelled", "unseen": false }
          ],
          "unseenFailedCount": 1,
          "unseenCount": 1
        }
        """

        let profile = try ServerProfile(name: "HomeSrv", urlString: "https://pa.example.com", kind: .standalone)
        let t0 = sampleDate
        let transport = MockTransport { req in
            let url = req.url!
            let http = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            if url.path == "/api/agents/summary" {
                return (Data(summaryJSON.utf8), http)
            }
            if url.path == "/api/ci/agent-builds" {
                return (Data(ciJSON.utf8), http)
            }
            XCTFail("Unexpected request path: \(url.path)")
            return (Data(), HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!)
        }

        // Case A: Successful CI fetch updates counts and marks ciStatusKnown == true.
        let client = WidgetSummaryClient(transport: transport, cookieProvider: StaticCookie(cookie: "pocketagent_sid=ok"))
        let snap = await client.fetchSummary(for: profile, includeCIStatus: true, now: t0)
        XCTAssertEqual(snap.reachability, .online)
        XCTAssertEqual(snap.activeAgents, 2)
        XCTAssertTrue(snap.ciStatusKnown)
        XCTAssertEqual(snap.ciFetchedAt, t0)
        XCTAssertEqual(snap.ciFailedCount, 1)
        XCTAssertEqual(snap.ciPassedCount, 1)
        XCTAssertEqual(snap.ciRunningCount, 1)
        let failedModel = StandByWidgetModel.from(snapshot: snap)
        XCTAssertEqual(failedModel.state, .ciFailed)
        XCTAssertEqual(failedModel.ciBadge, .failed(1))
        XCTAssertEqual(failedModel.ciUpdatedDate, t0)

        // Verify zero private CI strings survived into encoded snapshot JSON.
        let encodedSnapshot = String(decoding: try JSONEncoder().encode(snap), as: UTF8.self)
        XCTAssertFalse(encodedSnapshot.contains("secret-repo"))
        XCTAssertFalse(encodedSnapshot.contains("private-auth"))
        XCTAssertFalse(encodedSnapshot.contains("Secret Chat"))

        // Case B: Subsequent CI fetch timeout/failure with previous failed counts for SAME profile
        // MUST retain the previous failed counts & original ciFetchedAt age — NEVER flip to "CI OK"!
        let t1 = t0.addingTimeInterval(180)
        let timeoutTransport = MockTransport { req in
            let url = req.url!
            if url.path == "/api/agents/summary" {
                return (
                    Data(summaryJSON.utf8),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                )
            }
            throw URLError(.timedOut)
        }
        let timeoutClient = WidgetSummaryClient(transport: timeoutTransport, cookieProvider: StaticCookie(cookie: "pocketagent_sid=ok"))
        let retainedSnap = await timeoutClient.fetchSummary(
            for: profile,
            previous: snap,
            includeCIStatus: true,
            now: t1
        )
        XCTAssertEqual(retainedSnap.reachability, .online)
        XCTAssertTrue(retainedSnap.ciStatusKnown)
        XCTAssertEqual(retainedSnap.ciFailedCount, 1)
        XCTAssertEqual(retainedSnap.ciPassedCount, 1)
        XCTAssertEqual(retainedSnap.ciRunningCount, 1)
        XCTAssertEqual(retainedSnap.ciFetchedAt, t0, "Retained CI status must preserve original ciFetchedAt age")
        XCTAssertEqual(retainedSnap.fetchedAt, t1)

        let retainedModel = StandByWidgetModel.from(snapshot: retainedSnap)
        XCTAssertEqual(retainedModel.state, .ciFailed)
        XCTAssertEqual(retainedModel.ciBadge, .failed(1))
        XCTAssertEqual(retainedModel.ciUpdatedDate, t0)
        XCTAssertFalse(retainedModel.allRenderedStrings.contains("CI OK"))

        // A different profile must NOT inherit the previous profile's failed CI counts on failure.
        let otherProfile = try ServerProfile(name: "Other", urlString: "https://other.example.com", kind: .standalone)
        let otherOnFail = await timeoutClient.fetchSummary(
            for: otherProfile,
            previous: snap,
            includeCIStatus: true,
            now: t1
        )
        XCTAssertFalse(otherOnFail.ciStatusKnown)
        XCTAssertNil(otherOnFail.ciFetchedAt)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: otherOnFail).ciBadge, .hidden)

        // Case C: CI fetch failure (404 / 500 / timeout) with NO previous CI counts hides the badge
        // and NEVER renders "CI OK".
        let hubProfile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let hubSummaryJSON = """
        {
          "totals": {
            "needYou": 0,
            "running": 1,
            "unread": 0,
            "idle": 0,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 0, "running": 1, "unread": 0, "idle": 0 },
              "pocket": { "needYou": 0, "running": 0, "unread": 0 }
            }
          },
          "hosts": [
            { "hostId": "h1", "label": "Alpha", "online": true, "platform": "linux", "status": "ok", "fetchedAt": 1766700000000 }
          ],
          "computedAt": 1766700000000
        }
        """
        let hubTransport = MockTransport { req in
            let url = req.url!
            if url.path == "/api/hub/agents/summary" {
                return (
                    Data(hubSummaryJSON.utf8),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                )
            }
            XCTAssertEqual(url.path, "/api/hub/ci/agent-builds")
            return (
                Data(),
                HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            )
        }
        let hubClient = WidgetSummaryClient(transport: hubTransport, cookieProvider: StaticCookie(cookie: "pocketagent_hub_sid=ok"))
        let hubSnap = await hubClient.fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t0)
        XCTAssertEqual(hubSnap.reachability, .online)
        XCTAssertEqual(hubSnap.activeAgents, 1)
        XCTAssertFalse(hubSnap.ciStatusKnown)
        XCTAssertNil(hubSnap.ciFetchedAt)
        XCTAssertEqual(hubSnap.ciFailedCount, 0)
        XCTAssertEqual(hubSnap.ciPassedCount, 0)
        XCTAssertEqual(hubSnap.ciRunningCount, 0)
        let hubUnknownCIModel = StandByWidgetModel.from(snapshot: hubSnap)
        XCTAssertEqual(hubUnknownCIModel.state, .running)
        XCTAssertEqual(hubUnknownCIModel.ciBadge, .hidden)
        XCTAssertFalse(hubUnknownCIModel.ciBadge.isVisible)
        XCTAssertNil(hubUnknownCIModel.ciUpdatedDate)
        XCTAssertFalse(hubUnknownCIModel.allRenderedStrings.contains("CI OK"))

        // Case D: Subsequent successful fetch with 0 unseen failures updates counts cleanly
        // (and excludes already-seen failures so StandBy leaves red CI FAILED once triaged).
        let t2 = t1.addingTimeInterval(60)
        let triagedCIJSON = """
        {
          "items": [
            { "id": "w1", "state": "failed", "unseen": false },
            { "id": "w2", "state": "passed", "unseen": false }
          ],
          "unseenFailedCount": 0,
          "unseenCount": 0
        }
        """
        let recoveryTransport = MockTransport { req in
            let url = req.url!
            let http = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            if url.path == "/api/agents/summary" {
                return (Data(summaryJSON.utf8), http)
            }
            return (Data(triagedCIJSON.utf8), http)
        }
        let recoveryClient = WidgetSummaryClient(transport: recoveryTransport, cookieProvider: StaticCookie(cookie: "pocketagent_sid=ok"))
        let recoveredSnap = await recoveryClient.fetchSummary(
            for: profile,
            previous: retainedSnap,
            includeCIStatus: true,
            now: t2
        )
        XCTAssertTrue(recoveredSnap.ciStatusKnown)
        XCTAssertEqual(recoveredSnap.ciFetchedAt, t2)
        XCTAssertEqual(recoveredSnap.ciFailedCount, 0)
        XCTAssertEqual(recoveredSnap.ciPassedCount, 1)
        let recoveredModel = StandByWidgetModel.from(snapshot: recoveredSnap)
        XCTAssertEqual(recoveredModel.state, .running)
        XCTAssertEqual(recoveredModel.ciBadge, .passed(1))
        XCTAssertEqual(recoveredModel.ciUpdatedDate, t2)

        // Successful fetch with genuinely empty items marks ciStatusKnown == true -> "CI OK".
        let emptyCITransport = MockTransport { req in
            let url = req.url!
            let http = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            if url.path == "/api/agents/summary" {
                return (Data(summaryJSON.utf8), http)
            }
            return (Data(#"{"items":[],"unseenFailedCount":0,"unseenCount":0}"#.utf8), http)
        }
        let emptyCIClient = WidgetSummaryClient(transport: emptyCITransport, cookieProvider: StaticCookie(cookie: "pocketagent_sid=ok"))
        let emptyCISnap = await emptyCIClient.fetchSummary(for: profile, previous: nil, includeCIStatus: true, now: t2)
        XCTAssertTrue(emptyCISnap.ciStatusKnown)
        XCTAssertEqual(emptyCISnap.ciFetchedAt, t2)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: emptyCISnap).ciBadge, .idle)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: emptyCISnap).ciBadge.shortLabel, "CI OK")

        // Case E: Legacy widget-summary.json without ciStatusKnown / ciFetchedAt decodes cleanly.
        let legacyZeroJSON = """
        {
          "serverName": "Legacy",
          "serverKind": "standalone",
          "reachability": "online",
          "pendingApprovals": 1,
          "activeAgents": 2,
          "activeCodingAgents": 2,
          "activePocketAgents": 0,
          "unreadCount": 0,
          "queuedCount": 0,
          "onlineHosts": 1,
          "totalHosts": 1,
          "fetchedAt": 1766700000
        }
        """
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let legacyZeroSnap = try decoder.decode(WidgetSummarySnapshot.self, from: Data(legacyZeroJSON.utf8))
        XCTAssertEqual(legacyZeroSnap.pendingApprovals, 1)
        XCTAssertEqual(legacyZeroSnap.ciRunningCount, 0)
        XCTAssertEqual(legacyZeroSnap.ciPassedCount, 0)
        XCTAssertEqual(legacyZeroSnap.ciFailedCount, 0)
        XCTAssertFalse(legacyZeroSnap.ciStatusKnown, "Legacy snapshot without CI fields must decode as unknown")
        XCTAssertNil(legacyZeroSnap.ciFetchedAt)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: legacyZeroSnap).ciBadge, .hidden)

        // Legacy snapshot that already had non-zero ciFailedCount but no ciStatusKnown field preserves failure.
        let legacyFailedJSON = """
        {
          "serverName": "LegacyFail",
          "serverKind": "standalone",
          "reachability": "online",
          "pendingApprovals": 0,
          "activeAgents": 1,
          "activeCodingAgents": 1,
          "activePocketAgents": 0,
          "unreadCount": 0,
          "queuedCount": 0,
          "onlineHosts": 1,
          "totalHosts": 1,
          "ciRunningCount": 0,
          "ciPassedCount": 0,
          "ciFailedCount": 2,
          "fetchedAt": 1766700000
        }
        """
        let legacyFailedSnap = try decoder.decode(WidgetSummarySnapshot.self, from: Data(legacyFailedJSON.utf8))
        XCTAssertTrue(legacyFailedSnap.ciStatusKnown)
        XCTAssertEqual(legacyFailedSnap.ciFailedCount, 2)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: legacyFailedSnap).ciBadge, .failed(2))
    }

    // MARK: - 5. Hub Per-Host CI Probe Status Handling (All-Unreachable, Partly-Unreachable, All-OK)

    func testHubCIBuildStatusRespectsHostProbeStatusesAndNeverFlipsUnreachableHostToCIOK() async throws {
        final class HubMockTransport: HeadlessHTTPTransport, @unchecked Sendable {
            let handler: @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)
            init(handler: @escaping @Sendable (URLRequest) throws -> (Data, HTTPURLResponse)) {
                self.handler = handler
            }
            func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
                try handler(request)
            }
            func streamSSE(
                for request: URLRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: @Sendable (String) -> Bool
            ) async throws -> HTTPURLResponse {
                fatalError("Unexpected SSE call")
            }
        }
        struct StaticCookie: SessionCookieProvider, Sendable {
            let cookie: String
            func cookieHeader(for url: URL) async -> String? { cookie }
        }

        let hubProfile = try ServerProfile(name: "Fleet Hub", urlString: "https://hub.example.com", kind: .hub)
        let t0 = sampleDate
        let t1 = t0.addingTimeInterval(180)
        let t2 = t1.addingTimeInterval(180)
        let t3 = t2.addingTimeInterval(180)

        let hubSummaryJSON = """
        {
          "totals": {
            "needYou": 0,
            "running": 0,
            "unread": 0,
            "idle": 1,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 0, "running": 0, "unread": 0, "idle": 1 },
              "pocket": { "needYou": 0, "running": 0, "unread": 0 }
            }
          },
          "hosts": [
            { "hostId": "dev01", "label": "Dev Box", "online": true, "platform": "linux", "status": "ok", "fetchedAt": 1766700000000 },
            { "hostId": "mac01", "label": "Mac Mini", "online": true, "platform": "darwin", "status": "ok", "fetchedAt": 1766700000000 }
          ],
          "computedAt": 1766700000000
        }
        """

        func makeHubClient(ciResponseJSON: String) -> WidgetSummaryClient {
            let transport = HubMockTransport { req in
                let url = req.url!
                let http = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                if url.path == "/api/hub/agents/summary" {
                    return (Data(hubSummaryJSON.utf8), http)
                }
                XCTAssertEqual(url.path, "/api/hub/ci/agent-builds")
                return (Data(ciResponseJSON.utf8), http)
            }
            return WidgetSummaryClient(
                transport: transport,
                cookieProvider: StaticCookie(cookie: "pocketagent_hub_sid=ok")
            )
        }

        // Real HubAgentBuildsResponse fixture: all hosts ok, dev01 reports 1 unseen failure.
        let allOKWithFailureJSON = """
        {
          "items": [
            {
              "id": "ciw-dev-dup",
              "hostId": "dev01",
              "label": "Dev Box",
              "hostLabel": "Dev Box",
              "chatUrl": "/#/h/dev01/s/sess-dev-1",
              "repoPath": "/src/secret-app",
              "repoName": "secret-hub-repo",
              "remote": "origin",
              "remoteUrl": null,
              "branch": "feat/hub-secret",
              "sha": "0123456789abcdef0123456789abcdef01234567",
              "pushedAt": 1766700000000,
              "chatKind": "session",
              "sessionId": "sess-dev-1",
              "conversationId": null,
              "chatId": null,
              "chatTitle": "Secret Hub Session",
              "state": "failed",
              "builds": [],
              "primaryBuildKey": "PA-PD-242",
              "primaryCiUrl": null,
              "startedAt": 1766700000000,
              "finishedAt": 1766700050000,
              "seenAt": null,
              "unseen": true
            }
          ],
          "unseenFailedCount": 1,
          "unseenCount": 1,
          "hosts": [
            {
              "hostId": "dev01",
              "label": "Dev Box",
              "online": true,
              "status": "ok",
              "itemCount": 1,
              "unseenFailedCount": 1,
              "unseenCount": 1,
              "fetchedAt": 1766700050000
            },
            {
              "hostId": "mac01",
              "label": "Mac Mini",
              "online": true,
              "status": "ok",
              "itemCount": 0,
              "unseenFailedCount": 0,
              "unseenCount": 0,
              "fetchedAt": 1766700050000
            }
          ],
          "computedAt": 1766700060000
        }
        """

        // 1. All-ok Hub response with a failure sets ciStatusKnown == true and strips private fields.
        let initialFailSnap = await makeHubClient(ciResponseJSON: allOKWithFailureJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t0)
        XCTAssertTrue(initialFailSnap.ciStatusKnown)
        XCTAssertEqual(initialFailSnap.ciFailedCount, 1)
        XCTAssertEqual(initialFailSnap.ciFetchedAt, t0)
        let initialModel = StandByWidgetModel.from(snapshot: initialFailSnap)
        XCTAssertEqual(initialModel.state, .ciFailed)
        XCTAssertEqual(initialModel.ciBadge, .failed(1))
        let encodedHubSnap = String(decoding: try JSONEncoder().encode(initialFailSnap), as: UTF8.self)
        XCTAssertFalse(encodedHubSnap.contains("secret-hub-repo"))
        XCTAssertFalse(encodedHubSnap.contains("Secret Hub Session"))
        XCTAssertFalse(encodedHubSnap.contains("Dev Box"))

        // 2. Partly-unreachable Hub response (HTTP 200!): dev01 (which had the failure) goes
        // unreachable so Hub omits its builds and returns items: [] / unseenFailedCount: 0 while
        // mac01 is ok. StandBy MUST retain previous CI FAILED with original t0 age — NEVER "CI OK"!
        let partlyUnreachableZeroFailuresJSON = """
        {
          "items": [],
          "unseenFailedCount": 0,
          "unseenCount": 0,
          "hosts": [
            {
              "hostId": "dev01",
              "label": "Dev Box",
              "online": false,
              "status": "unreachable",
              "fetchedAt": 1766700050000
            },
            {
              "hostId": "mac01",
              "label": "Mac Mini",
              "online": true,
              "status": "ok",
              "itemCount": 0,
              "unseenFailedCount": 0,
              "unseenCount": 0,
              "fetchedAt": 1766700240000
            }
          ],
          "computedAt": 1766700240000
        }
        """
        let retainedOnPartialSnap = await makeHubClient(ciResponseJSON: partlyUnreachableZeroFailuresJSON)
            .fetchSummary(for: hubProfile, previous: initialFailSnap, includeCIStatus: true, now: t1)
        XCTAssertTrue(retainedOnPartialSnap.ciStatusKnown)
        XCTAssertEqual(retainedOnPartialSnap.ciFailedCount, 1)
        XCTAssertEqual(retainedOnPartialSnap.ciFetchedAt, t0, "Original CI failure age must be preserved")
        XCTAssertEqual(retainedOnPartialSnap.fetchedAt, t1)
        let retainedPartialModel = StandByWidgetModel.from(snapshot: retainedOnPartialSnap)
        XCTAssertEqual(retainedPartialModel.state, .ciFailed)
        XCTAssertEqual(retainedPartialModel.ciBadge, .failed(1))
        XCTAssertEqual(retainedPartialModel.ciUpdatedDate, t0)
        XCTAssertFalse(retainedPartialModel.allRenderedStrings.contains("CI OK"))

        // Same partly-unreachable (no failures + 1 unreachable) with NO prior snapshot MUST hide badge.
        let freshPartialUnknownSnap = await makeHubClient(ciResponseJSON: partlyUnreachableZeroFailuresJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t1)
        XCTAssertFalse(freshPartialUnknownSnap.ciStatusKnown)
        XCTAssertNil(freshPartialUnknownSnap.ciFetchedAt)
        let freshPartialModel = StandByWidgetModel.from(snapshot: freshPartialUnknownSnap)
        XCTAssertEqual(freshPartialModel.ciBadge, .hidden)
        XCTAssertFalse(freshPartialModel.allRenderedStrings.contains("CI OK"))

        // Partly-unavailable (e.g. legacy host 404 -> status: "unavailable", fetchedAt: null) with
        // no failures also returns unknown (never "CI OK").
        let partlyUnavailableJSON = """
        {
          "items": [
            {
              "id": "ciw-mac-pass",
              "hostId": "mac01",
              "label": "Mac Mini",
              "hostLabel": "Mac Mini",
              "chatUrl": "/#/h/mac01/s/sess-mac-1",
              "repoPath": "/src/app",
              "repoName": "app",
              "remote": "origin",
              "remoteUrl": null,
              "branch": "main",
              "sha": "0123456789abcdef0123456789abcdef01234567",
              "pushedAt": 1766700000000,
              "chatKind": "session",
              "sessionId": "sess-mac-1",
              "conversationId": null,
              "chatId": null,
              "chatTitle": "Build",
              "state": "passed",
              "builds": [],
              "primaryBuildKey": "PA-PD-243",
              "primaryCiUrl": null,
              "startedAt": 1766700000000,
              "finishedAt": 1766700050000,
              "seenAt": 1766700060000,
              "unseen": false
            }
          ],
          "unseenFailedCount": 0,
          "unseenCount": 0,
          "hosts": [
            {
              "hostId": "mac01",
              "label": "Mac Mini",
              "online": true,
              "status": "ok",
              "itemCount": 1,
              "unseenFailedCount": 0,
              "unseenCount": 0,
              "fetchedAt": 1766700240000
            },
            {
              "hostId": "old01",
              "label": "Legacy Box",
              "online": true,
              "status": "unavailable",
              "fetchedAt": null
            }
          ],
          "computedAt": 1766700240000
        }
        """
        let partialUnavailableSnap = await makeHubClient(ciResponseJSON: partlyUnavailableJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t1)
        XCTAssertFalse(partialUnavailableSnap.ciStatusKnown)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: partialUnavailableSnap).ciBadge, .hidden)

        // 3. Partly-unreachable Hub response where an `ok` host STILL reports a real unseen failure:
        // failures from ok hosts MUST still be reported!
        let partlyUnreachableWithOKFailureJSON = """
        {
          "items": [
            {
              "id": "ciw-mac-fail",
              "hostId": "mac01",
              "label": "Mac Mini",
              "hostLabel": "Mac Mini",
              "chatUrl": "/#/h/mac01/s/sess-mac-2",
              "repoPath": "/src/app",
              "repoName": "app",
              "remote": "origin",
              "remoteUrl": null,
              "branch": "main",
              "sha": "0123456789abcdef0123456789abcdef01234567",
              "pushedAt": 1766700200000,
              "chatKind": "session",
              "sessionId": "sess-mac-2",
              "conversationId": null,
              "chatId": null,
              "chatTitle": "Build",
              "state": "failed",
              "builds": [],
              "primaryBuildKey": "PA-PD-244",
              "primaryCiUrl": null,
              "startedAt": 1766700200000,
              "finishedAt": 1766700230000,
              "seenAt": null,
              "unseen": true
            }
          ],
          "unseenFailedCount": 1,
          "unseenCount": 1,
          "hosts": [
            {
              "hostId": "dev01",
              "label": "Dev Box",
              "online": false,
              "status": "unreachable",
              "fetchedAt": 1766700050000
            },
            {
              "hostId": "old01",
              "label": "Legacy Box",
              "online": true,
              "status": "unavailable",
              "fetchedAt": null
            },
            {
              "hostId": "mac01",
              "label": "Mac Mini",
              "online": true,
              "status": "ok",
              "itemCount": 1,
              "unseenFailedCount": 1,
              "unseenCount": 1,
              "fetchedAt": 1766700240000
            }
          ],
          "computedAt": 1766700240000
        }
        """
        let partialFailureSnap = await makeHubClient(ciResponseJSON: partlyUnreachableWithOKFailureJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t2)
        XCTAssertTrue(partialFailureSnap.ciStatusKnown)
        XCTAssertEqual(partialFailureSnap.ciFailedCount, 1)
        XCTAssertEqual(partialFailureSnap.ciFetchedAt, t2)
        let partialFailureModel = StandByWidgetModel.from(snapshot: partialFailureSnap)
        XCTAssertEqual(partialFailureModel.state, .ciFailed)
        XCTAssertEqual(partialFailureModel.ciBadge, .failed(1))

        // 4. All-unreachable / all-unavailable Hub response (HTTP 200, items: []):
        // - With previous failure -> retains failure + age (never "CI OK").
        // - Without previous -> hides CI badge (never "CI OK").
        let allUnreachableJSON = """
        {
          "items": [],
          "unseenFailedCount": 0,
          "unseenCount": 0,
          "hosts": [
            {
              "hostId": "dev01",
              "label": "Dev Box",
              "online": false,
              "status": "unreachable",
              "fetchedAt": 1766700050000
            },
            {
              "hostId": "old01",
              "label": "Legacy Box",
              "online": true,
              "status": "unavailable",
              "fetchedAt": null
            }
          ],
          "computedAt": 1766700400000
        }
        """
        let retainedAllUnreachable = await makeHubClient(ciResponseJSON: allUnreachableJSON)
            .fetchSummary(for: hubProfile, previous: partialFailureSnap, includeCIStatus: true, now: t3)
        XCTAssertTrue(retainedAllUnreachable.ciStatusKnown)
        XCTAssertEqual(retainedAllUnreachable.ciFailedCount, 1)
        XCTAssertEqual(retainedAllUnreachable.ciFetchedAt, t2)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: retainedAllUnreachable).ciBadge, .failed(1))

        let freshAllUnreachable = await makeHubClient(ciResponseJSON: allUnreachableJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t3)
        XCTAssertFalse(freshAllUnreachable.ciStatusKnown)
        XCTAssertNil(freshAllUnreachable.ciFetchedAt)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: freshAllUnreachable).ciBadge, .hidden)

        // Zero enabled hosts (no host can report CI at all) -> unknown, hides CI badge.
        let zeroHostsJSON = """
        {
          "items": [],
          "unseenFailedCount": 0,
          "unseenCount": 0,
          "hosts": [],
          "computedAt": 1766700400000
        }
        """
        let zeroHostsSnap = await makeHubClient(ciResponseJSON: zeroHostsJSON)
            .fetchSummary(for: hubProfile, previous: nil, includeCIStatus: true, now: t3)
        XCTAssertFalse(zeroHostsSnap.ciStatusKnown)
        XCTAssertEqual(StandByWidgetModel.from(snapshot: zeroHostsSnap).ciBadge, .hidden)

        // 5. All-ok Hub response with 0 failures and empty items -> ciStatusKnown == true ("CI OK").
        let allOKCleanJSON = """
        {
          "items": [],
          "unseenFailedCount": 0,
          "unseenCount": 0,
          "hosts": [
            {
              "hostId": "dev01",
              "label": "Dev Box",
              "online": true,
              "status": "ok",
              "itemCount": 0,
              "unseenFailedCount": 0,
              "unseenCount": 0,
              "fetchedAt": 1766700420000
            },
            {
              "hostId": "mac01",
              "label": "Mac Mini",
              "online": true,
              "status": "ok",
              "itemCount": 0,
              "unseenFailedCount": 0,
              "unseenCount": 0,
              "fetchedAt": 1766700420000
            }
          ],
          "computedAt": 1766700420000
        }
        """
        let allOKCleanSnap = await makeHubClient(ciResponseJSON: allOKCleanJSON)
            .fetchSummary(for: hubProfile, previous: retainedAllUnreachable, includeCIStatus: true, now: t3)
        XCTAssertTrue(allOKCleanSnap.ciStatusKnown)
        XCTAssertEqual(allOKCleanSnap.ciFailedCount, 0)
        XCTAssertEqual(allOKCleanSnap.ciPassedCount, 0)
        XCTAssertEqual(allOKCleanSnap.ciRunningCount, 0)
        XCTAssertEqual(allOKCleanSnap.ciFetchedAt, t3)
        let allOKCleanModel = StandByWidgetModel.from(snapshot: allOKCleanSnap)
        XCTAssertEqual(allOKCleanModel.state, .idle)
        XCTAssertEqual(allOKCleanModel.ciBadge, .idle)
        XCTAssertEqual(allOKCleanModel.ciBadge.shortLabel, "CI OK")

        // Direct unit assertions on WidgetCIBuildCounts.fromHubEnvelope edge cases.
        XCTAssertNil(WidgetCIBuildCounts.fromHubEnvelope(items: [], unseenFailedCount: 0, hostStatuses: nil))
        XCTAssertNil(WidgetCIBuildCounts.fromHubEnvelope(items: [], unseenFailedCount: 0, hostStatuses: []))
        XCTAssertNil(WidgetCIBuildCounts.fromHubEnvelope(items: [], unseenFailedCount: 0, hostStatuses: ["unreachable", "unavailable"]))
        XCTAssertNil(WidgetCIBuildCounts.fromHubEnvelope(items: [(state: "passed", unseen: false)], unseenFailedCount: 0, hostStatuses: ["ok", "unreachable"]))
        XCTAssertEqual(
            WidgetCIBuildCounts.fromHubEnvelope(items: [(state: "failed", unseen: true)], unseenFailedCount: 1, hostStatuses: ["ok", "unreachable"]),
            WidgetCIBuildCounts(running: 0, passed: 0, failed: 1)
        )
        XCTAssertEqual(
            WidgetCIBuildCounts.fromHubEnvelope(items: [], unseenFailedCount: 0, hostStatuses: ["ok", "ok"]),
            .zero
        )
    }
}
