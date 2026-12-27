import Foundation
import XCTest
@testable import PocketAgentCore

private final class MockUsageHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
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
        throw HeadlessClientError.networkUnavailable("Unexpected SSE")
    }
}

private struct MockUsageCookieProvider: SessionCookieProvider, Sendable {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

final class NativeUsageClientTests: XCTestCase {
    private static func makeHTTP(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    // MARK: - JSON Decoding & Cleanly Ignoring Unknown Providers

    func testDecodesKnownProvidersAndIgnoresUnknownAndMalformedEntriesCleanly() throws {
        let json = """
        {
          "usage": [
            {
              "agent": "claude",
              "agentDisplayName": "Claude",
              "available": true,
              "percentUsed": 46,
              "windowLabel": "5-hour",
              "resetsAtLabel": "Aug 13, 4:29pm",
              "timezone": "America/Los_Angeles",
              "windows": [
                {"label": "Weekly", "percentUsed": 30, "resetsAtLabel": "Aug 20, 4:29pm", "timezone": "America/Los_Angeles"},
                {"label": "5-hour", "percentUsed": 46, "resetsAtLabel": "Aug 13, 4:29pm", "timezone": "America/Los_Angeles"}
              ],
              "updatedAt": "2026-12-26T12:00:00.000Z",
              "error": null,
              "futureExtraField": {"nested": true}
            },
            {
              "agent": "codex",
              "agentDisplayName": "Codex",
              "available": true,
              "percentUsed": 84,
              "windowLabel": "5-hour",
              "resetsAtLabel": "Aug 13, 6:00pm",
              "timezone": "UTC",
              "windows": [
                {"label": "5-hour", "percentUsed": 84, "resetsAtLabel": "Aug 13, 6:00pm", "timezone": "UTC"},
                {"label": "7-day", "percentUsed": 22, "resetsAtLabel": "Aug 20, 12:00am", "timezone": "UTC"}
              ],
              "spendUsd": 12.34,
              "totalTokens": 450000,
              "updatedAt": "2026-12-26T12:00:00.000Z",
              "error": null
            },
            {
              "agent": "mystery-future-provider",
              "agentDisplayName": "Future AI",
              "available": true,
              "percentUsed": 99,
              "windowLabel": "Daily",
              "resetsAtLabel": null,
              "timezone": null,
              "windows": [{"label": "Daily", "percentUsed": 99}],
              "updatedAt": "2026-12-26T12:00:00.000Z",
              "error": null
            },
            {
              "agent": "another_unknown_vendor",
              "available": false,
              "percentUsed": null,
              "updatedAt": "2026-12-26T12:00:00.000Z"
            },
            {
              "brokenEntry": 123
            }
          ]
        }
        """

        let decoded = try NativeUsageParser.decodeUsageResponse(data: Data(json.utf8))
        XCTAssertEqual(decoded.providers.count, 2)
        XCTAssertEqual(decoded.ignoredProviderCount, 2)
        XCTAssertEqual(decoded.malformedEntryCount, 1)

        let claude = try XCTUnwrap(decoded.providers.first(where: { $0.provider == .claude }))
        XCTAssertEqual(claude.abbreviation, "CC")
        XCTAssertEqual(claude.worstSeverity, .ok)
        // Outer ring MUST be 5-hour (46%), inner ring Weekly (30%) matching UsageBar.tsx.
        XCTAssertEqual(claude.ringSpecs.count, 2)
        XCTAssertEqual(claude.ringSpecs[0].window.label, "5-hour")
        XCTAssertEqual(claude.ringSpecs[0].window.roundedPercentUsed, 46)
        XCTAssertEqual(claude.ringSpecs[0].radius44, NativeUsageGaugeLayout.outerRadius44)
        XCTAssertEqual(claude.ringSpecs[1].window.label, "Weekly")
        XCTAssertEqual(claude.ringSpecs[1].window.roundedPercentUsed, 30)
        XCTAssertEqual(claude.ringSpecs[1].radius44, NativeUsageGaugeLayout.innerRadius44)

        let codex = try XCTUnwrap(decoded.providers.first(where: { $0.provider == .codex }))
        XCTAssertEqual(codex.abbreviation, "CX")
        XCTAssertEqual(codex.worstSeverity, .warn)
        XCTAssertEqual(codex.spend?.spendUsd, 12.34)
        XCTAssertEqual(codex.spend?.totalTokens, 450_000)
    }

    func testAgyFourTierModelRingsMatchWebGeometryAndDangerThreshold() throws {
        let json = """
        {
          "usage": [
            {
              "agent": "agy",
              "agentDisplayName": "Antigravity CLI",
              "available": true,
              "percentUsed": 96,
              "windowLabel": "Pro 20h",
              "resetsAtLabel": "Dec 27, 1:00am",
              "timezone": "UTC",
              "windows": [
                {"label": "Pro 20h", "percentUsed": 96, "resetsAtLabel": "Dec 27, 1:00am", "timezone": "UTC"},
                {"label": "Flash 20h", "percentUsed": 40, "resetsAtLabel": "Dec 27, 1:00am", "timezone": "UTC"},
                {"label": "Flash Lite 20h", "percentUsed": 10, "resetsAtLabel": "Dec 27, 1:00am", "timezone": "UTC"},
                {"label": "Third-Party 20h", "percentUsed": 25, "resetsAtLabel": "Dec 27, 1:00am", "timezone": "UTC"}
              ],
              "updatedAt": "2026-12-26T12:00:00.000Z",
              "error": null
            }
          ]
        }
        """

        let decoded = try NativeUsageParser.decodeUsageResponse(data: Data(json.utf8))
        let agy = try XCTUnwrap(decoded.providers.first)
        XCTAssertEqual(agy.abbreviation, "AG")
        XCTAssertTrue(agy.isDenseFourRing)
        XCTAssertEqual(agy.worstSeverity, .danger)
        XCTAssertEqual(agy.ringSpecs.count, 4)
        XCTAssertEqual(agy.ringSpecs.map(\.radius44), NativeUsageGaugeLayout.fourRingRadii44)
        XCTAssertEqual(agy.ringSpecs.map(\.window.label), ["Pro 20h", "Flash 20h", "Flash Lite 20h", "Third-Party 20h"])
    }

    func testResetCountdownFormattingHandlesEpochAndUnparseableLabelsGracefully() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let in2h15m = NativeUsageWindow(
            label: "5-hour",
            percentUsed: 50,
            resetsAtLabel: "soon",
            resetsAtEpochSec: now.timeIntervalSince1970 + (2 * 3600) + (15 * 60)
        )
        XCTAssertEqual(NativeUsageGaugeLayout.formatResetCountdown(for: in2h15m, now: now), "in 2h 15m")

        let garbage = NativeUsageWindow(
            label: "Weekly",
            percentUsed: 20,
            resetsAtLabel: "next lunar cycle"
        )
        XCTAssertNil(NativeUsageGaugeLayout.formatResetCountdown(for: garbage, now: now))
    }

    // MARK: - Hub Multi-Host Aggregation & App Lock / Logout Wipe

    @MainActor
    func testHubAggregationAndImmediateAppLockWipe() async throws {
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let transport = MockUsageHTTPTransport()
        transport.handler = { req, _ in
            let url = req.url!
            switch url.path {
            case "/api/hub/hosts":
                let body = """
                {"hosts":[
                  {"id":"h1","label":"Mac Mini","enabled":true,"status":{"online":true}},
                  {"id":"h2","label":"Linux Box","enabled":true,"status":{"online":true}},
                  {"id":"h3","label":"Offline Box","enabled":true,"status":{"online":false}}
                ]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h1/api/usage":
                let body = """
                {"usage":[{"agent":"claude","agentDisplayName":"Claude","available":true,"percentUsed":35,"windowLabel":"5-hour","windows":[{"label":"5-hour","percentUsed":35}],"updatedAt":"2026-12-26T12:00:00Z","error":null}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            case "/h/h2/api/usage":
                let body = """
                {"usage":[{"agent":"codex","agentDisplayName":"Codex","available":true,"percentUsed":62,"windowLabel":"7-day","windows":[{"label":"7-day","percentUsed":62}],"updatedAt":"2026-12-26T12:00:00Z","error":null},{"agent":"unrecognized-cli","available":true,"percentUsed":50}]}
                """
                return (Data(body.utf8), Self.makeHTTP(url: url, status: 200))
            default:
                return (Data("{}".utf8), Self.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeUsageClient(
            transport: transport,
            cookieProvider: MockUsageCookieProvider(header: "pocketagent_hub_sid=ok")
        )
        let store = NativeUsageStore(service: client)
        await store.refresh(for: profile)

        XCTAssertEqual(store.renderableProviders.count, 2)
        XCTAssertEqual(store.ignoredProviderCount, 1)
        XCTAssertEqual(store.renderableProviders(forHostID: "h1").map(\.provider), [.claude])
        XCTAssertEqual(store.renderableProviders(forHostID: "h2").map(\.provider), [.codex])

        // App Lock wipes immediately and blocks refreshes.
        store.setLocked(true)
        XCTAssertTrue(store.providers.isEmpty)
        XCTAssertTrue(store.renderableProviders.isEmpty)
        await store.refresh(for: profile)
        XCTAssertTrue(store.providers.isEmpty)
        XCTAssertFalse(AppLockPolicy.allowsUsagePresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsUsageNetworkActivity(isLocked: true))

        // Unlock + refresh restores, then logout / server switch wipes immediately.
        store.setLocked(false)
        await store.refresh(for: profile)
        XCTAssertEqual(store.renderableProviders.count, 2)
        store.setAuthenticated(false)
        XCTAssertTrue(store.providers.isEmpty)

        store.setAuthenticated(true)
        await store.refresh(for: profile)
        XCTAssertEqual(store.renderableProviders.count, 2)
        store.handleServerSwitched()
        XCTAssertTrue(store.providers.isEmpty)
    }

    func testSingleWindowFallbackAndLegacyAgyGrouping() throws {
        let json = """
        {
          "usage": [
            {
              "agent": "gemini",
              "agentDisplayName": "Gemini",
              "available": true,
              "percentUsed": 150,
              "windowLabel": "Daily",
              "resetsAtLabel": "Dec 27, 8:00am",
              "timezone": "UTC",
              "updatedAt": "2026-12-26T12:00:00Z",
              "error": null
            },
            {
              "agent": "agy",
              "agentDisplayName": "Antigravity CLI",
              "available": true,
              "percentUsed": 20,
              "windows": [
                {"label": "Claude/GPT 5h", "percentUsed": 5},
                {"label": "Claude/GPT weekly", "percentUsed": 12},
                {"label": "Gemini Models 5h", "percentUsed": 20},
                {"label": "Gemini Models weekly", "percentUsed": 8}
              ],
              "updatedAt": "2026-12-26T12:00:00Z",
              "error": null
            }
          ]
        }
        """
        let decoded = try NativeUsageParser.decodeUsageResponse(data: Data(json.utf8))
        let gemini = try XCTUnwrap(decoded.providers.first(where: { $0.provider == .gemini }))
        XCTAssertEqual(gemini.abbreviation, "GM")
        XCTAssertEqual(gemini.effectiveWindows.count, 1)
        XCTAssertEqual(gemini.effectiveWindows[0].roundedPercentUsed, 100) // clamped to 100
        XCTAssertEqual(gemini.worstSeverity, .danger)

        let agy = try XCTUnwrap(decoded.providers.first(where: { $0.provider == .agy }))
        XCTAssertFalse(agy.isDenseFourRing)
        XCTAssertEqual(agy.ringSpecs.count, 2)
        XCTAssertEqual(agy.ringSpecs[0].window.label, "Gemini Models 5h")
        XCTAssertEqual(agy.ringSpecs[1].window.label, "Gemini Models weekly")
    }
}
