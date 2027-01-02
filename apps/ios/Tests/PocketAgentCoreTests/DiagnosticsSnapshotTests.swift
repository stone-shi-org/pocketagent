import Foundation
import XCTest
@testable import PocketAgentCore

final class DiagnosticsSnapshotTests: XCTestCase {
    private let fullApnsToken = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

    func testFormattedSanitizedReportIncludesAllRequiredSectionsAndValues() {
        let capturedAt = Date(timeIntervalSince1970: 1_766_700_000)
        let checkedAt = Date(timeIntervalSince1970: 1_766_699_950)
        let syncedAt = Date(timeIntervalSince1970: 1_766_699_000)
        let prefetchedAt = Date(timeIntervalSince1970: 1_766_699_500)

        let snapshot = DiagnosticsSnapshot(
            connectivity: DiagnosticsConnectivitySnapshot(
                // Deliberately include userinfo, path, query secret, and fragment to verify origin-only stripping.
                serverOrigin: "https://admin:supersecret@hub.example.com:8788/api/sessions?token=pah_leakme#/s/private-note",
                serverMode: .hub,
                lastHealthLatencyMs: 38,
                lastHealthCheckedAt: checkedAt,
                lastHealthStatus: .healthy,
                serverVersion: "0.4.2",
                appVersion: "0.1.0",
                networkState: DiagnosticsNetworkState.from(isOnline: true, interfaceType: .vpn),
                reconnectCount: 3
            ),
            cache: DiagnosticsCacheSnapshot(
                urlCacheMemoryUsageBytes: 1_572_864,
                urlCacheMemoryCapacityBytes: 16 * 1024 * 1024,
                urlCacheDiskUsageBytes: 12_582_912,
                urlCacheDiskCapacityBytes: 100 * 1024 * 1024,
                urlCacheHitCount: 19,
                assetPrefetchStatus: .completed(
                    warmedCount: 14,
                    cacheHitCount: 9,
                    failedCount: 0,
                    finishedAt: prefetchedAt
                ),
                pendingCaptureCount: 2,
                failedCaptureCount: 1,
                otherServersCaptureCount: 3,
                offlineNotesEnabled: true,
                offlineNotesCount: 7,
                offlineNotesBytes: 98_304
            ),
            push: DiagnosticsPushSnapshot(
                buildTier: .paidRelease,
                notificationAuthorization: .authorized,
                apnsState: .registered,
                apnsRawOrPrefixedToken: fullApnsToken,
                apnsLastSyncedAt: syncedAt,
                activeLiveActivityCount: 2
            ),
            capabilities: DiagnosticsCapabilitiesSnapshot(
                haptics: true,
                pencilKit: true,
                documentScanner: true,
                liveTextScanner: true,
                quickLook: true
            ),
            capturedAt: capturedAt
        )

        XCTAssertEqual(snapshot.connectivity.serverOrigin, "https://hub.example.com:8788")
        XCTAssertEqual(snapshot.push.apnsTokenPrefix, "00112233…")

        let report = snapshot.formattedSanitizedReport()

        XCTAssertTrue(report.contains("[Connectivity & Server]"))
        XCTAssertTrue(report.contains("Server Origin: https://hub.example.com:8788"))
        XCTAssertTrue(report.contains("Server Mode: PocketAgent Hub"))
        XCTAssertTrue(report.contains("Last /health Latency: 38 ms"))
        XCTAssertTrue(report.contains("Server Version: 0.4.2"))
        XCTAssertTrue(report.contains("App Version: 0.1.0"))
        XCTAssertTrue(report.contains("Network State: VPN/Tailscale"))
        XCTAssertTrue(report.contains("Reconnect Counter: 3"))

        XCTAssertTrue(report.contains("[Cache & Offline]"))
        XCTAssertTrue(report.contains("URLCache Memory: 1.5 MB / 16.0 MB"))
        XCTAssertTrue(report.contains("URLCache Disk: 12.0 MB / 100.0 MB"))
        XCTAssertTrue(report.contains("Prefetch Cache Hits (This Launch): 19"))
        XCTAssertTrue(report.contains("Asset Prefetcher: Warmed 14 (9 cached, 0 failed)"))
        XCTAssertTrue(report.contains("Offline Capture Queue (Active Server): 2 pending, 1 failed (3 on other servers)"))
        XCTAssertTrue(report.contains("Offline Notes Cache: Enabled (7 notes, 96.0 KB)"))

        XCTAssertTrue(report.contains("[Push & Capabilities]"))
        XCTAssertTrue(report.contains("Build Tier: PaidRelease"))
        XCTAssertTrue(report.contains("Notifications: Authorized"))
        XCTAssertTrue(report.contains("APNs Registration: Registered"))
        XCTAssertTrue(report.contains("APNs Token Prefix: 00112233…"))
        XCTAssertTrue(report.contains("APNs Last Registered (Active Server):"))
        XCTAssertTrue(report.contains("Active Live Activities: 2"))
        XCTAssertTrue(report.contains("Capabilities: haptics=on, pencilKit=on, documentScanner=on, liveTextScanner=on, quickLook=on"))

        // Verify stripped URL credentials/paths/queries and full APNs token NEVER appear.
        XCTAssertFalse(report.contains("admin"))
        XCTAssertFalse(report.contains("supersecret"))
        XCTAssertFalse(report.contains("pah_leakme"))
        XCTAssertFalse(report.contains("private-note"))
        XCTAssertFalse(report.contains(fullApnsToken))
        XCTAssertFalse(report.contains("445566778899aabb"))
        XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(report))
    }

    func testRedactsAllSecretTokensCookiesAuthorizationHeadersAndUserContent() {
        let fakeCookie = "pocketagent_sid=s3cr3tCook1eValu3XYZ1234567890"
        let fakeHubCookie = "pocketagent_hub_sid=hubCook1eSecret987654321"
        let fakeAuthHeader = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        let fakeHostCred = "pah_0123456789abcdef0123456789abcdef"
        let fakeMcpToken = "pam_99887766554433221100ffeeddccbbaa"
        let fakeNoteBody = "# Confidential Architecture Note\nSecret roadmap body"
        let fakeChatBody = "Please run rm -rf /tmp/secret && cat ~/.ssh/id_rsa"

        // Attempt to smuggle secrets into every string-accepting field of DiagnosticsSnapshot.
        let dirtyInputs: [(label: String, snapshot: DiagnosticsSnapshot, forbidden: [String])] = [
            (
                "rawCookieAndAuthHeaderInStatusAndVersion",
                DiagnosticsSnapshot(
                    connectivity: DiagnosticsConnectivitySnapshot(
                        serverOrigin: "https://user:pass123@pa.example.com/notes/secret.md?cookie=\(fakeCookie)",
                        serverMode: .standalone,
                        lastHealthStatus: .failed(fakeAuthHeader),
                        serverVersion: fakeHostCred,
                        appVersion: fakeCookie,
                        networkState: .wifi,
                        reconnectCount: 1
                    ),
                    cache: DiagnosticsCacheSnapshot(),
                    push: DiagnosticsPushSnapshot(
                        buildTier: .freeDev,
                        notificationAuthorization: .denied,
                        apnsState: .failed("Cookie: \(fakeHubCookie)"),
                        apnsRawOrPrefixedToken: fakeMcpToken,
                        activeLiveActivityCount: 0
                    ),
                    capabilities: DiagnosticsCapabilitiesSnapshot()
                ),
                [
                    "pass123",
                    "secret.md",
                    fakeCookie,
                    fakeHubCookie,
                    fakeAuthHeader,
                    "Bearer",
                    "Authorization",
                    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
                    fakeHostCred,
                    fakeMcpToken,
                    "pocketagent_sid",
                    "pocketagent_hub_sid",
                ]
            ),
            (
                "rawApnsTokenAndUserContentInErrorReasons",
                DiagnosticsSnapshot(
                    connectivity: DiagnosticsConnectivitySnapshot(
                        serverOrigin: "http://192.168.1.50:8787",
                        serverMode: .standalone,
                        lastHealthStatus: .failed("token=\(fullApnsToken) \(fakeNoteBody)"),
                        serverVersion: "0.1.0",
                        appVersion: "0.1.0",
                        networkState: .cellular,
                        reconnectCount: 0
                    ),
                    cache: DiagnosticsCacheSnapshot(),
                    push: DiagnosticsPushSnapshot(
                        buildTier: .paidRelease,
                        notificationAuthorization: .authorized,
                        apnsState: .failed("password=hunter2 \(fakeChatBody)"),
                        apnsRawOrPrefixedToken: fullApnsToken,
                        activeLiveActivityCount: 1
                    ),
                    capabilities: DiagnosticsCapabilitiesSnapshot()
                ),
                [
                    fullApnsToken,
                    "445566778899aabbccddeeff",
                    "Confidential Architecture Note",
                    "Secret roadmap body",
                    "hunter2",
                    "rm -rf",
                    "id_rsa",
                ]
            ),
        ]

        for entry in dirtyInputs {
            let report = entry.snapshot.formattedSanitizedReport()
            for secret in entry.forbidden {
                XCTAssertFalse(
                    report.contains(secret),
                    "Case '\(entry.label)' leaked forbidden substring '\(secret)' in report:\n\(report)"
                )
            }
            XCTAssertFalse(
                DiagnosticsSanitizer.containsSensitivePattern(report),
                "Case '\(entry.label)' still matched sensitive pattern in report:\n\(report)"
            )
        }

        // Direct post-hoc scrubber verification for raw headers, cookies, PEMs, and credential prefixes.
        let syntheticDirtyReport = """
        PocketAgent Diagnostics (Sanitized)
        Header: Authorization: Bearer super-secret-jwt-value
        Cookie: pocketagent_sid=abc123456789
        Set-Cookie: pocketagent_hub_sid=xyz987654321; HttpOnly
        Token: \(fullApnsToken)
        Cred: pah_secretvalue1234567890
        Key: -----BEGIN PRIVATE KEY-----
        Safe Line: App Version: 0.1.0
        """
        let scrubbed = DiagnosticsSanitizer.scrubReportText(syntheticDirtyReport)
        XCTAssertTrue(scrubbed.contains("Safe Line: App Version: 0.1.0"))
        XCTAssertFalse(scrubbed.contains("super-secret-jwt-value"))
        XCTAssertFalse(scrubbed.contains("pocketagent_sid"))
        XCTAssertFalse(scrubbed.contains("pocketagent_hub_sid"))
        XCTAssertFalse(scrubbed.contains(fullApnsToken))
        XCTAssertFalse(scrubbed.contains("pah_secretvalue"))
        XCTAssertFalse(scrubbed.contains("BEGIN PRIVATE KEY"))
        XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(scrubbed))
    }

    func testSanitizerOriginOnlyAndTokenPrefixValidation() {
        // Origin-only stripping
        XCTAssertEqual(
            DiagnosticsSanitizer.originOnly("https://HUB.EXAMPLE.COM:443/api/notes/secret?a=1#frag"),
            "https://hub.example.com"
        )
        XCTAssertEqual(
            DiagnosticsSanitizer.originOnly("http://100.64.0.10:8787/h/homesrv/s/123"),
            "http://100.64.0.10:8787"
        )
        XCTAssertEqual(
            DiagnosticsSanitizer.originOnly("http://192.168.1.5:80/foo"),
            "http://192.168.1.5"
        )
        XCTAssertNil(DiagnosticsSanitizer.originOnly("javascript:alert(1)"))
        XCTAssertNil(DiagnosticsSanitizer.originOnly("file:///etc/passwd"))
        XCTAssertNil(DiagnosticsSanitizer.originOnly(nil))

        // APNs token prefix only — accepts valid hex tokens or already-redacted 8-hex prefix, rejects secrets.
        XCTAssertEqual(
            DiagnosticsSanitizer.redactedTokenPrefix(fullApnsToken.uppercased()),
            "00112233…"
        )
        XCTAssertEqual(
            DiagnosticsSanitizer.redactedTokenPrefix("a1b2c3d4…"),
            "a1b2c3d4…"
        )
        XCTAssertEqual(
            DiagnosticsSanitizer.redactedTokenPrefix("A1B2C3D4..."),
            "a1b2c3d4…"
        )
        XCTAssertNil(DiagnosticsSanitizer.redactedTokenPrefix("pah_0123456789abcdef0123456789abcdef"))
        XCTAssertNil(DiagnosticsSanitizer.redactedTokenPrefix("pocketagent_sid=deadbeef"))
        XCTAssertNil(DiagnosticsSanitizer.redactedTokenPrefix("short"))
        XCTAssertNil(DiagnosticsSanitizer.redactedTokenPrefix("001122334455…")) // too long for prefix

        // Network state mapping covers Wi-Fi, Cellular, VPN/Tailscale, Wired, Other, and Offline.
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .wifi), .wifi)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .cellular), .cellular)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .vpn), .vpnTailscale)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .wired), .wired)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .other), .other)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: false, interfaceType: .wifi), .offline)
        XCTAssertEqual(DiagnosticsNetworkState.from(isOnline: true, interfaceType: .none), .offline)
    }

    func testBuildTierAndHealthProbeLatencyAndNativePushLastRegisteredTimestamp() async throws {
        // FreeDev / SwiftPM debug maps to `.freeDev` (or `.freeRelease` in release SwiftPM).
        #if PAID_RELEASE
        XCTAssertEqual(BuildTier.current, .paidRelease)
        XCTAssertTrue(BuildTier.current.supportsPaidCapabilities)
        #elseif DEBUG
        XCTAssertEqual(BuildTier.current, .freeDev)
        XCTAssertFalse(BuildTier.current.supportsPaidCapabilities)
        #else
        XCTAssertEqual(BuildTier.current, .freeRelease)
        XCTAssertFalse(BuildTier.current.supportsPaidCapabilities)
        #endif

        // HealthProbeClient records non-negative latencyMs.
        struct InstantTransport: HTTPTransport {
            func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let url = request.url!
                if url.path == "/health" {
                    let body = #"{"status":"ok","version":"0.5.0","protocol":{"min":1,"max":3},"uptimeSeconds":12}"#
                    return (
                        Data(body.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                    )
                }
                return (
                    Data("{}".utf8),
                    HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
                )
            }
        }
        let probe = try await HealthProbeClient(transport: InstantTransport())
            .probe(rawURLString: "https://pa.example.com")
            .get()
        XCTAssertNotNil(probe.latencyMs)
        XCTAssertGreaterThanOrEqual(probe.latencyMs ?? -1, 0)

        // NativePushRegistrationState records lastRegisteredAt, clears it on unregister,
        // and decodes legacy JSON without it.
        var pushState = NativePushRegistrationState()
        let syncTime = Date(timeIntervalSince1970: 1_766_700_000)
        pushState.recordRegistration(
            serverURL: "https://pa.example.com",
            deviceToken: fullApnsToken,
            at: syncTime
        )
        XCTAssertEqual(pushState.lastRegisteredAt, syncTime)

        pushState.enqueueUnregister(serverURL: "https://pa.example.com", deviceToken: fullApnsToken)
        XCTAssertNil(pushState.lastRegisteredAt)

        let legacyJSON = """
        {"registeredServerURL":"https://pa.example.com","registeredDeviceToken":"\(fullApnsToken)","serverIDsByURL":{},"pendingUnregisters":[]}
        """
        let decodedLegacy = try JSONDecoder().decode(NativePushRegistrationState.self, from: Data(legacyJSON.utf8))
        XCTAssertNil(decodedLegacy.lastRegisteredAt)
        XCTAssertEqual(decodedLegacy.registeredServerURL, "https://pa.example.com")
    }

    func testScopedCaptureQueueCountsMatchActiveServerActionsAndIsolateOtherServers() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("DiagnosticsScopedQueueTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = OfflineCaptureQueueStore(paths: AppGroupPaths(rootURL: dir))
        let serverA = UUID()
        let serverB = UUID()

        // Scenario: 2 captures queued for server B while server A is active.
        guard case .enqueued = store.enqueue(CaptureDraft(
            profileID: serverB,
            vaultID: "v1",
            destination: .dailyNote,
            text: "Note 1 for B"
        )), case .enqueued = store.enqueue(CaptureDraft(
            profileID: serverB,
            vaultID: "v1",
            destination: .inboxNote,
            text: "Note 2 for B"
        )) else {
            return XCTFail("Expected both server B captures to enqueue")
        }

        // Active server A must report 0 active captures (so Retry Now & Discard are disabled)
        // and 2 captures on other servers.
        let countsForA = store.scopedCounts(forActiveProfileID: serverA)
        XCTAssertEqual(countsForA.activePending, 0)
        XCTAssertEqual(countsForA.activeFailed, 0)
        XCTAssertEqual(countsForA.activeTotal, 0)
        XCTAssertEqual(countsForA.otherServersTotal, 2)
        XCTAssertEqual(countsForA.allServersTotal, 2)

        // Discarding active server A leaves server B's captures completely untouched.
        store.removeAll(forProfileID: serverA)
        XCTAssertEqual(store.scopedCounts(forActiveProfileID: serverB).activeTotal, 2)

        // Add 1 pending + 1 permanently failed item on server A.
        guard case .enqueued = store.enqueue(CaptureDraft(
            profileID: serverA,
            vaultID: "v1",
            destination: .dailyNote,
            text: "Pending for A"
        )), case .enqueued(let failItem) = store.enqueue(CaptureDraft(
            profileID: serverA,
            vaultID: "v1",
            destination: .inboxNote,
            text: "Permanent failure for A"
        )) else {
            return XCTFail("Expected server A captures to enqueue")
        }
        _ = store.markFailed(id: failItem.id, error: "400 bad request", retryable: false)

        let mixedForA = store.scopedCounts(forActiveProfileID: serverA)
        XCTAssertEqual(mixedForA.activePending, 1)
        XCTAssertEqual(mixedForA.activeFailed, 1)
        XCTAssertEqual(mixedForA.activeTotal, 2)
        XCTAssertEqual(mixedForA.otherServersTotal, 2)

        // Switching active server to B flips active vs other-servers counts cleanly.
        let mixedForB = store.scopedCounts(forActiveProfileID: serverB)
        XCTAssertEqual(mixedForB.activePending, 2)
        XCTAssertEqual(mixedForB.activeFailed, 0)
        XCTAssertEqual(mixedForB.activeTotal, 2)
        XCTAssertEqual(mixedForB.otherServersTotal, 2)

        // No active server (nil) puts all items under otherServersTotal with activeTotal == 0.
        let countsForNil = store.scopedCounts(forActiveProfileID: nil)
        XCTAssertEqual(countsForNil.activeTotal, 0)
        XCTAssertEqual(countsForNil.otherServersTotal, 4)

        // Discarding server A deletes ONLY server A's 2 items; server B keeps its 2 items.
        store.removeAll(forProfileID: serverA)
        XCTAssertEqual(store.scopedCounts(forActiveProfileID: serverA), ScopedCaptureQueueCounts(activePending: 0, activeFailed: 0, otherServersTotal: 2))
        XCTAssertEqual(store.scopedCounts(forActiveProfileID: serverB), ScopedCaptureQueueCounts(activePending: 2, activeFailed: 0, otherServersTotal: 0))
    }

    func testBoundaryAnchoredSecretDetectionPreservesHostnamesLikeDeskHostWhileRedactingSKTokens() {
        let safeHostOrigins = [
            "https://desk-host.local:8787",
            "https://task-runner.tailnet.ts.net",
            "http://disk-01.local:8788",
            "https://mask-box.example.com",
            "https://sk-box.local:8787",
        ]

        for origin in safeHostOrigins {
            XCTAssertFalse(
                DiagnosticsSanitizer.containsSensitivePattern(origin),
                "Hostname origin '\(origin)' should not trigger secret redaction"
            )
            let snap = DiagnosticsSnapshot(
                connectivity: DiagnosticsConnectivitySnapshot(
                    serverOrigin: origin,
                    serverMode: .standalone,
                    serverVersion: "0.1.0",
                    appVersion: "0.1.0",
                    networkState: .wifi
                ),
                cache: DiagnosticsCacheSnapshot(),
                push: DiagnosticsPushSnapshot(),
                capabilities: DiagnosticsCapabilitiesSnapshot()
            )
            let report = snap.formattedSanitizedReport()
            XCTAssertTrue(
                report.contains("Server Origin: \(origin)"),
                "Expected '\(origin)' preserved intact in report:\n\(report)"
            )
        }

        // Real `sk-...` API keys at token boundaries MUST still be detected and redacted.
        let secretSamples = [
            "sk-1234567890abcdef",
            "sk-proj-abc123456789xyz",
            "sk-ant-api03-abcdef123456",
            "Error using key sk-live-9876543210abcd",
            "value=sk-test_1234567890",
        ]
        for sample in secretSamples {
            XCTAssertTrue(
                DiagnosticsSanitizer.containsSensitivePattern(sample),
                "Expected real sk- token '\(sample)' to be flagged as sensitive"
            )
            let scrubbed = DiagnosticsSanitizer.scrubReportText("Detail: \(sample)")
            XCTAssertEqual(scrubbed, "Detail: [redacted]")
            XCTAssertFalse(scrubbed.contains("sk-"))
        }
    }

    func testSanitizeVersionPreservesFormattedBuildVersionAndRejectsProse() {
        let validSamples = [
            "0.1.0 (c658852 · 2027-01-01 15:44 UTC)",
            "0.1.0 (c658852 · 2027-01-01 07:44 PST)",
            "0.1.0 (c658852 · 2027-07-01 08:44 PDT)",
            "0.1.0 (c658852 · 2027-01-02 00:44 JST)",
            "0.1.0 (c658852 · 2027-01-02 00:44 GMT+9)",
            "0.1.0 (c658852 · 2027-01-01 21:14 GMT+5:30)",
            "0.1.0 (c658852 · 2027-01-01 07:44 GMT-08:00)",
            "0.1.0 (c658852 · 2027-01-01 07:44 -08:00)",
            "0.1.0 (dev)",
            "1.2.3-rc.1+42",
        ]
        for sample in validSamples {
            XCTAssertEqual(
                DiagnosticsSanitizer.sanitizeVersion(sample),
                sample,
                "Expected formatted build version '\(sample)' to be preserved"
            )
        }

        // Prose, paths, and credentials must remain rejected.
        XCTAssertNil(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (User prompt: secret)"))
        XCTAssertNil(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (pah_0123456789abcdef)"))
        XCTAssertNil(DiagnosticsSanitizer.sanitizeVersion("User prompt: hello"))
        XCTAssertNil(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (c658852 · /etc/passwd)"))
        XCTAssertNil(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (c658852 · 2027-01-01 07:44 Bearer secret)"))

        let formatted = "0.1.0 (c658852 · 2027-01-01 07:44 PST)"
        let snapshot = DiagnosticsSnapshot(
            connectivity: DiagnosticsConnectivitySnapshot(
                serverOrigin: "https://pa.example.com",
                serverMode: .standalone,
                serverVersion: "0.1.0+c658852",
                appVersion: formatted,
                networkState: .wifi
            ),
            cache: DiagnosticsCacheSnapshot(),
            push: DiagnosticsPushSnapshot(),
            capabilities: DiagnosticsCapabilitiesSnapshot()
        )
        XCTAssertEqual(snapshot.connectivity.appVersion, formatted)
        let report = snapshot.formattedSanitizedReport()
        XCTAssertTrue(report.contains("App Version: \(formatted)"))
        XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(report))
    }
}
