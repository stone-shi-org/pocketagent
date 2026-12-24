import XCTest
@testable import PocketAgentCore

final class WidgetAndLiveActivityTests: XCTestCase {
    private let sampleToken = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

    func testWidgetDecodesStandaloneProtocolJSONAndMapsCounts() throws {
        let json = """
        {
          "needYou": 2,
          "running": 3,
          "unread": 1,
          "idle": 4,
          "queued": 1,
          "byKind": {
            "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 4 },
            "pocket": { "needYou": 1, "running": 1, "unread": 1 }
          },
          "computedAt": 1750000000000,
          "futureUnknownField": true
        }
        """
        let dto = try JSONDecoder().decode(AgentStatusSummaryDTO.self, from: Data(json.utf8))
        let profile = try ServerProfile(name: "HomeSrv", urlString: "https://pa.example.com", kind: .standalone)
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let snap = WidgetSummaryMapper.fromStandalone(dto, profile: profile, fetchedAt: now)

        XCTAssertEqual(WidgetSummaryMapper.endpointPath(for: .standalone), "/api/agents/summary")
        XCTAssertEqual(snap.reachability, .online)
        XCTAssertEqual(snap.pendingApprovals, 2)
        XCTAssertEqual(snap.activeAgents, 3)
        XCTAssertEqual(snap.activeCodingAgents, 2)
        XCTAssertEqual(snap.activePocketAgents, 1)
        XCTAssertEqual(snap.unreadCount, 1)
        XCTAssertEqual(snap.queuedCount, 1)
        XCTAssertEqual(WidgetSummaryMapper.nextRefreshDate(for: snap, now: now), now.addingTimeInterval(300))
        XCTAssertFalse(snap.isStale(at: now.addingTimeInterval(600)))
        XCTAssertTrue(snap.isStale(at: now.addingTimeInterval(900)))
    }

    func testWidgetDecodesHubProtocolJSONWithDegradedHostAndDeepLinks() throws {
        let json = """
        {
          "totals": {
            "needYou": 0,
            "running": 0,
            "unread": 0,
            "idle": 2,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 0, "running": 0, "unread": 0, "idle": 2 },
              "pocket": { "needYou": 0, "running": 0, "unread": 0 }
            }
          },
          "hosts": [
            { "hostId": "h1", "label": "One", "online": true, "platform": "linux", "status": "ok", "fetchedAt": 1750000000000 },
            { "hostId": "h2", "label": "Two", "online": false, "platform": "darwin", "status": "unreachable", "fetchedAt": null }
          ],
          "computedAt": 1750000000000
        }
        """
        let dto = try JSONDecoder().decode(HubAgentSummaryResponseDTO.self, from: Data(json.utf8))
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let snap = WidgetSummaryMapper.fromHub(dto, profile: profile, fetchedAt: now)

        XCTAssertEqual(WidgetSummaryMapper.endpointPath(for: .hub), "/api/hub/agents/summary")
        XCTAssertEqual(snap.reachability, .degraded)
        XCTAssertEqual(snap.onlineHosts, 1)
        XCTAssertEqual(snap.totalHosts, 2)
        XCTAssertEqual(WidgetSummaryMapper.nextRefreshDate(for: snap, now: now), now.addingTimeInterval(900))

        // Offline preserves previous counts for same profile
        let offline = WidgetSummaryMapper.offline(profile: profile, previous: snap, fetchedAt: now.addingTimeInterval(60))
        XCTAssertEqual(offline.reachability, .offline)
        XCTAssertEqual(offline.onlineHosts, 0)
        XCTAssertEqual(offline.totalHosts, 2)

        XCTAssertEqual(WidgetSummaryMapper.approvalsURL().absoluteString, "pocketagent://agents")
        XCTAssertEqual(WidgetSummaryMapper.quickCaptureURL().absoluteString, "pocketagent://quick-capture")
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://approvals")!),
            .quickAction(.openAgents, hostID: nil)
        )
    }

    func testLiveActivityContentStateDecodesNodeApnsJSONAndMapsStates() throws {
        // Exact JSON shape emitted by `buildApnsLiveActivityNotification` (default JSONDecoder!)
        let apnsContentStateJSON = """
        {
          "phase": "waiting_approval",
          "statusLabel": "Waiting for approval",
          "pendingApprovals": 2,
          "progressPct": null,
          "startedAtEpochSec": 1750000000,
          "updatedAtEpochSec": 1750000090
        }
        """
        let state = try JSONDecoder().decode(LiveActivityContentState.self, from: Data(apnsContentStateJSON.utf8))
        XCTAssertEqual(state.phase, .waitingApproval)
        XCTAssertEqual(state.statusLabel, "Waiting for approval")
        XCTAssertEqual(state.pendingApprovals, 2)
        XCTAssertNil(state.progressPct)
        XCTAssertEqual(state.startedDate, Date(timeIntervalSince1970: 1_750_000_000))
        XCTAssertEqual(state.updatedDate, Date(timeIntervalSince1970: 1_750_000_090))

        // CI state mapping
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "waiting"), .queued)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "queued"), .queued)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "running"), .running)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "passed"), .passed)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "failed"), .failed)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "cancelled"), .cancelled)
        XCTAssertEqual(LiveActivityMapper.phase(fromCiBuildState: "no-build"), .noBuild)
        XCTAssertNil(LiveActivityMapper.phase(fromCiBuildState: "bogus"))

        // Agent state mapping
        XCTAssertEqual(LiveActivityMapper.phase(fromAgentState: "running", awaitingApproval: true), .waitingApproval)
        XCTAssertEqual(LiveActivityMapper.phase(fromAgentState: "resuming"), .running)
        XCTAssertEqual(LiveActivityMapper.phase(fromAgentState: "turn-complete"), .completed)

        // Terminal flags
        XCTAssertFalse(LiveActivityPhase.running.isTerminal)
        XCTAssertFalse(LiveActivityPhase.waitingApproval.isTerminal)
        XCTAssertTrue(LiveActivityPhase.completed.isTerminal)
        XCTAssertTrue(LiveActivityPhase.passed.isTerminal)
        XCTAssertTrue(LiveActivityPhase.failed.isTerminal)

        // Deep link URL
        let deep = LiveActivityMapper.deepLinkURL(deepLinkHash: "#/s/sess-1", hostID: "mac01")
        XCTAssertEqual(deep.scheme, "pocketagent")
        XCTAssertEqual(deep.host, "open")
        let resolved = DeepLinkRouter.resolve(url: deep, context: DeepLinkContext(serverKind: .hub))
        XCTAssertEqual(resolved?.hashRoute, "#/h/mac01/s/sess-1")
    }

    func testLiveActivityRegisterRequestAndBridgeDecoding() throws {
        let reg = LiveActivityRegisterRequest(
            pushToken: sampleToken.uppercased(),
            activityKind: .ci,
            targetID: "watch-42",
            hostID: "mac01",
            environment: .production
        )
        let req = try XCTUnwrap(LiveActivityMapper.registerRequest(
            baseURLString: "https://hub.example.com",
            body: reg,
            cookieHeader: "pocketagent_hub_sid=tok"
        ))
        XCTAssertEqual(req.url?.absoluteString, "https://hub.example.com/api/push/native/live-activity/register")
        XCTAssertFalse(req.httpShouldHandleCookies)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(req.httpBody)) as? [String: Any])
        XCTAssertEqual(json["pushToken"] as? String, sampleToken)
        XCTAssertEqual(json["activityKind"] as? String, "ci")
        XCTAssertEqual(json["targetId"] as? String, "watch-42")
        XCTAssertEqual(json["hostId"] as? String, "mac01")

        // BridgeMessageDecoder syncLiveActivity + endLiveActivity
        let syncJSON = """
        {
          "type": "syncLiveActivity",
          "activityKind": "agent",
          "targetId": "sess-7",
          "displayTitle": "Refactor\\nAuth",
          "deepLinkHash": "#/s/sess-7",
          "phase": "running",
          "pendingApprovals": 0,
          "startedAtEpochSec": 1750000000
        }
        """
        let decoded = try BridgeMessageDecoder.decode(jsonString: syncJSON)
        guard case .syncLiveActivity(let syncReq) = decoded else {
            return XCTFail("Expected syncLiveActivity")
        }
        XCTAssertEqual(syncReq.displayTitle, "Refactor Auth")
        XCTAssertEqual(syncReq.phase, .running)

        let badTarget = """
        {"type":"syncLiveActivity","activityKind":"agent","targetId":"../evil","displayTitle":"x","deepLinkHash":"#/s/1","phase":"running"}
        """
        XCTAssertThrowsError(try BridgeMessageDecoder.decode(jsonString: badTarget))

        let endJSON = """
        {"type":"endLiveActivity","activityKind":"ci","targetId":"watch-42","phase":"passed","immediate":true}
        """
        guard case .endLiveActivity(let endReq) = try BridgeMessageDecoder.decode(jsonString: endJSON) else {
            return XCTFail("Expected endLiveActivity")
        }
        XCTAssertEqual(endReq.phase, .passed)
        XCTAssertTrue(endReq.immediate)
    }
}
