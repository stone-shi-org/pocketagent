import Foundation
import XCTest
@testable import PocketAgentCore

final class WidgetInteractivityTests: XCTestCase {
    // MARK: - Mocks

    private final class MockTransport: HeadlessHTTPTransport, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var recordedRequests: [URLRequest] = []
        var handler: @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)

        init(handler: @escaping @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)) {
            self.handler = handler
        }

        var allRequests: [URLRequest] {
            lock.lock()
            defer { lock.unlock() }
            return recordedRequests
        }

        private func record(_ request: URLRequest) {
            lock.lock()
            recordedRequests.append(request)
            lock.unlock()
        }

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            record(request)
            return try handler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            fatalError("Unexpected SSE call in widget summary tests")
        }
    }

    private struct StaticCookieProvider: SessionCookieProvider, Sendable {
        let cookie: String?

        func cookieHeader(for url: URL) async -> String? {
            cookie
        }
    }

    private func makeTempPaths() throws -> (paths: AppGroupPaths, cleanup: () -> Void) {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("WidgetInteractivityTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return (AppGroupPaths(rootURL: dir), { try? FileManager.default.removeItem(at: dir) })
    }

    private static func makeResponse(url: URL, statusCode: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    private let standaloneSummaryJSON = """
    {
      "needYou": 2,
      "running": 3,
      "unread": 1,
      "idle": 4,
      "queued": 0,
      "byKind": {
        "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 4 },
        "pocket": { "needYou": 1, "running": 1, "unread": 1 }
      },
      "computedAt": 1750000000000
    }
    """

    private let hubSummaryJSON = """
    {
      "totals": {
        "needYou": 1,
        "running": 4,
        "unread": 2,
        "idle": 1,
        "queued": 0,
        "byKind": {
          "coding": { "needYou": 1, "running": 3, "unread": 1, "idle": 1 },
          "pocket": { "needYou": 0, "running": 1, "unread": 1 }
        }
      },
      "hosts": [
        { "hostId": "h1", "label": "Alpha", "online": true, "platform": "linux", "status": "ok", "fetchedAt": 1750000000000 },
        { "hostId": "h2", "label": "Beta", "online": true, "platform": "darwin", "status": "ok", "fetchedAt": 1750000000000 }
      ],
      "computedAt": 1750000000000
    }
    """

    // MARK: - 1. Configuration Intent Defaults & Closed Shortcut Allowlist

    func testWidgetConfigurationDefaultsAndStrictShortcutAllowlist() throws {
        let defaultConfig = WidgetStatusConfiguration()
        XCTAssertEqual(WidgetStatusConfiguration.defaultPinnedShortcut, WidgetPinnedShortcut.none)
        XCTAssertEqual(defaultConfig.pinnedShortcut, WidgetPinnedShortcut.none)
        XCTAssertFalse(defaultConfig.pinnedShortcut.isActionable)
        XCTAssertNil(defaultConfig.pinnedShortcut.deepLinkURL)

        // Every pinned shortcut is strictly a safe read/open action (never approve/deny/mutate).
        XCTAssertEqual(
            Set(WidgetPinnedShortcut.allCases),
            Set([WidgetPinnedShortcut.none, .openApprovals, .openDailyNote, .openInkNotebook])
        )
        XCTAssertEqual(WidgetPinnedShortcut.openApprovals.deepLinkURL?.absoluteString, "pocketagent://agents")
        XCTAssertEqual(WidgetPinnedShortcut.openDailyNote.deepLinkURL?.absoluteString, "pocketagent://daily-note")
        XCTAssertEqual(WidgetPinnedShortcut.openInkNotebook.deepLinkURL?.absoluteString, "pocketagent://ink")

        for shortcut in WidgetPinnedShortcut.allCases {
            if shortcut == .none {
                XCTAssertNil(shortcut.deepLinkURL)
                continue
            }
            XCTAssertTrue(shortcut.isActionable)
            XCTAssertFalse(shortcut.displayTitle.isEmpty)
            XCTAssertFalse(shortcut.shortTitle.isEmpty)
            XCTAssertFalse(shortcut.systemImage.isEmpty)
            let url = try XCTUnwrap(shortcut.deepLinkURL)
            XCTAssertEqual(url.scheme, "pocketagent")
            let parsed = try XCTUnwrap(PocketAgentDeepLink.parse(url))
            guard case .quickAction(let action, _) = parsed else {
                return XCTFail("Expected pinned shortcut \(shortcut) to parse as a safe quickAction")
            }
            XCTAssertTrue(
                [QuickAction.openAgents, .openDailyNote, .openInkNotebook].contains(action),
                "Unexpected pinned shortcut action \(action)"
            )
        }
    }

    // MARK: - 2. Deep-Link URL Generation & DeepLinkRouter Handling

    func testWidgetDeepLinkURLGenerationAndHostSanitization() {
        XCTAssertEqual(WidgetDeepLinks.nativeCaptureURL().absoluteString, "pocketagent://native-capture")
        XCTAssertEqual(WidgetDeepLinks.quickCaptureFallbackURL().absoluteString, "pocketagent://quick-capture")
        XCTAssertEqual(WidgetDeepLinks.voiceURL().absoluteString, "pocketagent://voice")
        XCTAssertEqual(WidgetDeepLinks.agentsURL().absoluteString, "pocketagent://agents")
        XCTAssertEqual(WidgetDeepLinks.dailyNoteURL().absoluteString, "pocketagent://daily-note")
        XCTAssertEqual(WidgetDeepLinks.inkNotebookURL().absoluteString, "pocketagent://ink")

        XCTAssertEqual(WidgetSummaryMapper.nativeCaptureURL().absoluteString, "pocketagent://native-capture")
        XCTAssertEqual(WidgetSummaryMapper.approvalsURL().absoluteString, "pocketagent://agents")
        XCTAssertEqual(WidgetSummaryMapper.quickCaptureURL().absoluteString, "pocketagent://quick-capture")

        // Valid host scoping appends `?host=<id>`.
        XCTAssertEqual(
            WidgetDeepLinks.voiceURL(hostID: "dev02").absoluteString,
            "pocketagent://voice?host=dev02"
        )
        XCTAssertEqual(
            WidgetDeepLinks.agentsURL(hostID: "dev02").absoluteString,
            "pocketagent://agents?host=dev02"
        )
        XCTAssertEqual(
            WidgetDeepLinks.nativeCaptureURL(hostID: "dev02").absoluteString,
            "pocketagent://native-capture?host=dev02"
        )

        // Malicious or malformed host IDs are dropped rather than corrupting deep links.
        for badHost in ["", "   ", "..", ".", "../evil", "a/b", "a\\b", "x?y=1", "x#frag", "bad\nhost"] {
            XCTAssertEqual(
                WidgetDeepLinks.voiceURL(hostID: badHost).absoluteString,
                "pocketagent://voice",
                "Expected unsafe host '\(badHost)' to be dropped"
            )
        }
    }

    func testDeepLinkRouterHandlesVoiceDailyNoteAgentsAndDefersWhileLocked() throws {
        // Parse voice & daily-note links + shorthand routes.
        XCTAssertEqual(
            PocketAgentDeepLink.parse(WidgetDeepLinks.voiceURL()),
            .quickAction(.voiceAssist, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(WidgetDeepLinks.voiceURL(hostID: "dev02")),
            .quickAction(.voiceAssist, hostID: "dev02")
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://voice-assist")!),
            .quickAction(.voiceAssist, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://open?route=voice")!),
            .quickAction(.voiceAssist, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(WidgetDeepLinks.dailyNoteURL()),
            .quickAction(.openDailyNote, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://open?route=daily-note")!),
            .quickAction(.openDailyNote, hostID: nil)
        )

        let standalone = DeepLinkContext(serverKind: .standalone, defaultVaultID: "v-main")
        let hub = DeepLinkContext(serverKind: .hub, defaultVaultID: nil)

        // Voice route resolution (standalone + host-scoped).
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.voiceURL(), context: standalone),
            ResolvedRoute(hashRoute: "#/", action: .voiceAssist)
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.voiceURL(hostID: "dev02"), context: hub),
            ResolvedRoute(hashRoute: "#/h/dev02", action: .voiceAssist)
        )

        // Daily note resolution: direct `#/notes/<vault>?date=today` when vault is cached,
        // fallback `#/` + `.openDailyNote` when uncached, and rejects traversal vault IDs.
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.dailyNoteURL(), context: standalone),
            ResolvedRoute(hashRoute: "#/notes/v-main?date=today", action: .openDailyNote)
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(
                url: WidgetDeepLinks.dailyNoteURL(hostID: "dev02"),
                context: DeepLinkContext(serverKind: .hub, defaultVaultID: "v-work")
            ),
            ResolvedRoute(hashRoute: "#/h/dev02/notes/v-work?date=today", action: .openDailyNote)
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.dailyNoteURL(), context: hub),
            ResolvedRoute(hashRoute: "#/", action: .openDailyNote)
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(
                url: WidgetDeepLinks.dailyNoteURL(),
                context: DeepLinkContext(serverKind: .standalone, defaultVaultID: "../etc")
            ),
            ResolvedRoute(hashRoute: "#/", action: .openDailyNote)
        )

        // Agents resolution (Hub vs standalone).
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.agentsURL(), context: hub),
            ResolvedRoute(hashRoute: "#/hub/agents")
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: WidgetDeepLinks.agentsURL(), context: standalone),
            ResolvedRoute(hashRoute: "#/agents")
        )

        // App Lock deferral: voice, agents, native-capture, and daily-note MUST defer while locked
        // (never execute immediately, never start the mic while locked) and drain on unlock.
        let controlURLs = [
            WidgetDeepLinks.voiceURL(),
            WidgetDeepLinks.agentsURL(),
            WidgetDeepLinks.nativeCaptureURL(),
            WidgetDeepLinks.dailyNoteURL(),
        ]
        for url in controlURLs {
            let parsed = try XCTUnwrap(PocketAgentDeepLink.parse(url))
            XCTAssertEqual(AppLockPolicy.evaluate(deepLink: parsed, isLocked: true), .deferUntilUnlocked)
            XCTAssertFalse(AppLockPolicy.allows(deepLink: parsed, isLocked: true))
            XCTAssertEqual(AppLockPolicy.evaluate(deepLink: parsed, isLocked: false), .allow)

            var buffer = DeferredUnlockBuffer()
            XCTAssertEqual(buffer.enqueue(.deepLink(parsed), isLocked: true), .deferUntilUnlocked)
            XCTAssertNil(buffer.takeIfUnlocked(isLocked: true), "Must not execute \(url) while locked")
            XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(parsed))
        }
    }

    // MARK: - 3. Summary Refresh Throttling, App Lock Refusal & Error Handling

    func testManualRefreshSucceedsAndThrottlesRepeatedTapsWithClockSkewSafety() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }

        let profile = try ServerProfile(name: "HomeSrv", urlString: "https://pa.example.com", kind: .standalone)
        try SharedServerSnapshotStore(paths: paths).save(
            SharedServerSnapshot(profiles: [profile], activeProfileID: profile.id)
        )

        let body = Data(standaloneSummaryJSON.utf8)
        let transport = MockTransport { req, _ in
            return (body, Self.makeResponse(url: req.url!, statusCode: 200))
        }

        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=ok"),
            transport: transport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 15
        )

        let t0 = Date(timeIntervalSince1970: 1_750_000_000)
        let first = await coordinator.refreshManual(now: t0)
        guard case .refreshed(let snap1) = first else {
            return XCTFail("Expected .refreshed, got \(first)")
        }
        XCTAssertEqual(snap1.reachability, .online)
        XCTAssertEqual(snap1.pendingApprovals, 2)
        XCTAssertEqual(snap1.activeAgents, 3)
        XCTAssertNil(snap1.lastErrorMessage)
        XCTAssertTrue(first.shouldReloadTimelines)
        XCTAssertEqual(transport.allRequests.count, 1)
        XCTAssertEqual(transport.allRequests.first?.url?.absoluteString, "https://pa.example.com/api/agents/summary")
        XCTAssertEqual(transport.allRequests.first?.value(forHTTPHeaderField: "Cookie"), "pocketagent_sid=ok")

        // Tap again 4 seconds later -> throttled, zero network call, counts preserved.
        let second = await coordinator.refreshManual(now: t0.addingTimeInterval(4))
        guard case .throttled(let snap2, let retryAfter) = second else {
            return XCTFail("Expected .throttled, got \(second)")
        }
        XCTAssertEqual(snap2, snap1)
        XCTAssertEqual(retryAfter, 11)
        XCTAssertFalse(second.shouldReloadTimelines)
        XCTAssertEqual(transport.allRequests.count, 1)

        // Tap after cooldown elapses (15s) -> hits network again.
        let third = await coordinator.refreshManual(now: t0.addingTimeInterval(15))
        guard case .refreshed = third else {
            return XCTFail("Expected .refreshed after cooldown, got \(third)")
        }
        XCTAssertEqual(transport.allRequests.count, 2)

        // Backward clock skew never locks out manual refreshes.
        let skewed = await coordinator.refreshManual(now: t0.addingTimeInterval(-30))
        guard case .refreshed = skewed else {
            return XCTFail("Expected .refreshed under backward clock skew, got \(skewed)")
        }
        XCTAssertEqual(transport.allRequests.count, 3)
    }

    func testManualAndTimelineRefreshRefuseWhenAppLockEnabledAndLockedOrCorrupt() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }

        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        try SharedServerSnapshotStore(paths: paths).save(
            SharedServerSnapshot(profiles: [profile], activeProfileID: profile.id)
        )
        // Seed a previous online snapshot with non-zero counts to verify locking clears them.
        try WidgetSummarySnapshotStore(paths: paths).save(
            WidgetSummarySnapshot(
                profileID: profile.id,
                serverName: profile.name,
                serverKind: .hub,
                reachability: .online,
                pendingApprovals: 5,
                activeAgents: 3
            )
        )
        // Mirror App Lock enabled + locked into shared App Group state.
        let lockStore = SharedAppLockStateStore(paths: paths)
        try lockStore.save(SharedAppLockState(isEnabled: true, isLocked: true))

        let hubBody = Data(hubSummaryJSON.utf8)
        let transport = MockTransport { req, _ in
            return (hubBody, Self.makeResponse(url: req.url!, statusCode: 200))
        }

        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_hub_sid=ok"),
            transport: transport,
            minimumRefreshInterval: 15
        )

        let t0 = Date(timeIntervalSince1970: 1_750_000_000)
        let lockedManual = await coordinator.refreshManual(now: t0)
        guard case .refused(let reason, let lockedSnap, _) = lockedManual else {
            return XCTFail("Expected .refused(.locked), got \(lockedManual)")
        }
        XCTAssertEqual(reason, .locked)
        XCTAssertEqual(lockedSnap.reachability, .locked)
        XCTAssertEqual(lockedSnap.pendingApprovals, 0)
        XCTAssertEqual(lockedSnap.activeAgents, 0)
        XCTAssertEqual(transport.allRequests.count, 0)

        // Timeline refresh also refuses while locked without making a network request.
        let lockedTimeline = await coordinator.refreshForTimeline(now: t0.addingTimeInterval(1))
        XCTAssertEqual(lockedTimeline.reachability, .locked)
        XCTAssertEqual(lockedTimeline.pendingApprovals, 0)
        XCTAssertEqual(transport.allRequests.count, 0)

        // Corrupt lock-state file fails CLOSED (treated as locked).
        try Data("{corrupt json".utf8).write(to: paths.appLockStateURL)
        XCTAssertTrue(SharedAppLockStateChecker(paths: paths).isLockedForHeadlessExecution())
        let corruptOutcome = await coordinator.refreshManual(now: t0.addingTimeInterval(2))
        guard case .refused(.locked, _, _) = corruptOutcome else {
            return XCTFail("Expected fail-closed .locked on corrupt lock state, got \(corruptOutcome)")
        }
        XCTAssertEqual(transport.allRequests.count, 0)

        // Unlocking immediately allows refresh (locked refusal did NOT consume throttle window).
        try lockStore.save(SharedAppLockState(isEnabled: true, isLocked: false))
        let unlockedOutcome = await coordinator.refreshManual(now: t0.addingTimeInterval(3))
        guard case .refreshed(let liveSnap) = unlockedOutcome else {
            return XCTFail("Expected .refreshed after unlock, got \(unlockedOutcome)")
        }
        XCTAssertEqual(liveSnap.reachability, .online)
        XCTAssertEqual(liveSnap.pendingApprovals, 1)
        XCTAssertEqual(liveSnap.activeAgents, 4)
        XCTAssertEqual(liveSnap.onlineHosts, 2)
        XCTAssertEqual(liveSnap.totalHosts, 2)
        XCTAssertEqual(transport.allRequests.count, 1)
        XCTAssertEqual(transport.allRequests.first?.url?.absoluteString, "https://hub.example.com/api/hub/agents/summary")
    }

    func testRefreshHandlesSignedOutCrossOriginRedirectOfflineServerErrorAndBadJSON() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }

        let profile = try ServerProfile(name: "HomeSrv", urlString: "https://pa.example.com", kind: .standalone)
        try SharedServerSnapshotStore(paths: paths).save(
            SharedServerSnapshot(profiles: [profile], activeProfileID: profile.id)
        )
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        // 1. Signed out (no cookie) -> refused with zero network call.
        let noOpTransport = MockTransport { _, _ in
            throw HeadlessClientError.signedOut
        }
        let signedOutCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: nil),
            transport: noOpTransport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 0
        )
        let signedOut = await signedOutCoord.refreshManual(now: t0)
        guard case .refused(.unauthenticated, let unauthSnap, _) = signedOut else {
            return XCTFail("Expected .unauthenticated refusal, got \(signedOut)")
        }
        XCTAssertEqual(unauthSnap.reachability, .unauthenticated)
        XCTAssertEqual(noOpTransport.allRequests.count, 0)

        // Seed a valid online snapshot first so error paths verify previous-count preservation.
        let prior = WidgetSummarySnapshot(
            profileID: profile.id,
            serverName: profile.name,
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 3,
            activeAgents: 2,
            fetchedAt: t0
        )
        try WidgetSummarySnapshotStore(paths: paths).save(prior)

        // 2. Cross-origin redirect refused -> never leaks cookie, reports "Redirect blocked".
        let redirectTransport = MockTransport { _, _ in
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let redirectCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=secret"),
            transport: redirectTransport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 0
        )
        let redirectOutcome = await redirectCoord.refreshManual(now: t0.addingTimeInterval(20))
        guard case .failed(.crossOriginRedirectRefused, let redirectSnap, _) = redirectOutcome else {
            return XCTFail("Expected crossOriginRedirectRefused failure, got \(redirectOutcome)")
        }
        XCTAssertEqual(redirectSnap.reachability, .offline)
        XCTAssertEqual(redirectSnap.lastErrorMessage, "Redirect blocked")
        XCTAssertEqual(redirectSnap.pendingApprovals, 3)

        // 3. HTTP 502 server error -> offline with sanitized status message.
        let serverErrorTransport = MockTransport { req, _ in
            (Data("internal stack trace secret".utf8), Self.makeResponse(url: req.url!, statusCode: 502))
        }
        let serverErrorCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=secret"),
            transport: serverErrorTransport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 0
        )
        let serverErrOutcome = await serverErrorCoord.refreshManual(now: t0.addingTimeInterval(40))
        guard case .failed(.serverError, let serverErrSnap, _) = serverErrOutcome else {
            return XCTFail("Expected serverError failure, got \(serverErrOutcome)")
        }
        XCTAssertEqual(serverErrSnap.reachability, .offline)
        XCTAssertEqual(serverErrSnap.lastErrorMessage, "Server error (502)")
        XCTAssertFalse(serverErrSnap.lastErrorMessage?.contains("stack trace") ?? false)

        // 4. Malformed JSON -> offline with "Invalid response".
        let badJSONTransport = MockTransport { req, _ in
            (Data("{bad".utf8), Self.makeResponse(url: req.url!, statusCode: 200))
        }
        let badJSONCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=secret"),
            transport: badJSONTransport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 0
        )
        let badJSONOutcome = await badJSONCoord.refreshManual(now: t0.addingTimeInterval(60))
        guard case .failed(.invalidResponse, let badJSONSnap, _) = badJSONOutcome else {
            return XCTFail("Expected invalidResponse failure, got \(badJSONOutcome)")
        }
        XCTAssertEqual(badJSONSnap.lastErrorMessage, "Invalid response")

        // 5. HTTP 401 -> refused (.unauthenticated) and zeroes counts.
        let expiredTransport = MockTransport { req, _ in
            (Data(), Self.makeResponse(url: req.url!, statusCode: 401))
        }
        let expiredCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=expired"),
            transport: expiredTransport,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            minimumRefreshInterval: 0
        )
        let expiredOutcome = await expiredCoord.refreshManual(now: t0.addingTimeInterval(80))
        guard case .refused(.unauthenticated, let expiredSnap, _) = expiredOutcome else {
            return XCTFail("Expected unauthenticated refusal on 401, got \(expiredOutcome)")
        }
        XCTAssertEqual(expiredSnap.reachability, .unauthenticated)
        XCTAssertEqual(expiredSnap.pendingApprovals, 0)
    }

    func testSharedPendingLaunchStoreEnforcesAllowlistFreshnessAndConsumeOnce() throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let store = SharedPendingLaunchStore(paths: paths)
        let now = Date(timeIntervalSince1970: 1_750_000_000)

        // Disallowed URLs (external, switcher, prefill) are rejected.
        XCTAssertFalse(store.saveIfAllowed(URL(string: "https://evil.example.com")!, now: now))
        XCTAssertFalse(store.saveIfAllowed(URL(string: "pocketagent://switch")!, now: now))
        XCTAssertFalse(store.saveIfAllowed(URL(string: "pocketagent://connect?url=https%3A%2F%2Fevil.example.com")!, now: now))
        XCTAssertNil(store.consumeIfFresh(now: now))

        // Allowed quick-action URL is saved and consumed once while fresh.
        XCTAssertTrue(store.saveIfAllowed(WidgetDeepLinks.nativeCaptureURL(), now: now))
        XCTAssertEqual(store.consumeIfFresh(now: now.addingTimeInterval(10)), WidgetDeepLinks.nativeCaptureURL())
        XCTAssertNil(store.consumeIfFresh(now: now.addingTimeInterval(11)))

        // Stale URLs expire cleanly.
        XCTAssertTrue(store.saveIfAllowed(WidgetDeepLinks.voiceURL(), now: now))
        XCTAssertNil(store.consumeIfFresh(now: now.addingTimeInterval(120)))
    }

    private final class AsyncWidgetGate: @unchecked Sendable {
        private let lock = NSLock()
        private var arrived = false
        private var released = false
        private var arrivalCont: CheckedContinuation<Void, Never>?
        private var releaseCont: CheckedContinuation<Void, Never>?

        private func registerEnter(_ cont: CheckedContinuation<Void, Never>) -> (CheckedContinuation<Void, Never>?, Bool) {
            lock.lock()
            defer { lock.unlock() }
            arrived = true
            let waiter = arrivalCont
            arrivalCont = nil
            let shouldResumeNow = released
            if !shouldResumeNow {
                releaseCont = cont
            }
            return (waiter, shouldResumeNow)
        }

        private func registerWait(_ cont: CheckedContinuation<Void, Never>) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if arrived { return true }
            arrivalCont = cont
            return false
        }

        func enterAndWait() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                let (waiter, shouldResumeNow) = registerEnter(cont)
                waiter?.resume()
                if shouldResumeNow {
                    cont.resume()
                }
            }
        }

        func waitArrival() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                if registerWait(cont) {
                    cont.resume()
                }
            }
        }

        func release() {
            lock.lock()
            released = true
            let waiter = releaseCont
            releaseCont = nil
            lock.unlock()
            waiter?.resume()
        }
    }

    private final class MutableWidgetLockChecker: HeadlessAppLockChecker, @unchecked Sendable {
        private let lock = NSLock()
        private var value = false

        func setLocked(_ locked: Bool) {
            lock.lock()
            value = locked
            lock.unlock()
        }

        func isLockedForHeadlessExecution() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return value
        }
    }

    private final class GatedWidgetTransport: HeadlessHTTPTransport, @unchecked Sendable {
        let gate: AsyncWidgetGate
        let body: Data

        init(gate: AsyncWidgetGate, body: Data) {
            self.gate = gate
            self.body = body
        }

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            await gate.enterAndWait()
            return (body, WidgetInteractivityTests.makeResponse(url: request.url!, statusCode: 200))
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

    func testWidgetRefreshRefusesAndDoesNotWriteUnlockedSnapshotWhenLockedMidFlight() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let profile = try ServerProfile(name: "HomeSrv", urlString: "https://pa.example.com", kind: .standalone)
        try SharedServerSnapshotStore(paths: paths).save(
            SharedServerSnapshot(profiles: [profile], activeProfileID: profile.id)
        )

        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        // 1. Manual refresh locked mid-flight must write locked snapshot (never unlocked counts).
        let manualGate = AsyncWidgetGate()
        let lockChecker = MutableWidgetLockChecker()
        let manualCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=ok"),
            transport: GatedWidgetTransport(gate: manualGate, body: Data(standaloneSummaryJSON.utf8)),
            lockChecker: lockChecker,
            minimumRefreshInterval: 0
        )
        let manualTask = Task { await manualCoord.refreshManual(now: t0) }
        await manualGate.waitArrival()
        lockChecker.setLocked(true)
        manualGate.release()
        let manualOutcome = await manualTask.value

        guard case .refused(.locked, let manualSnap, _) = manualOutcome else {
            return XCTFail("Expected .refused(.locked), got \(manualOutcome)")
        }
        XCTAssertEqual(manualSnap.reachability, .locked)
        XCTAssertEqual(manualSnap.pendingApprovals, 0)
        XCTAssertEqual(WidgetSummarySnapshotStore(paths: paths).load()?.reachability, .locked)

        // 2. Timeline refresh locked mid-flight must also keep locked snapshot on disk.
        lockChecker.setLocked(false)
        let timelineGate = AsyncWidgetGate()
        let timelineCoord = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=ok"),
            transport: GatedWidgetTransport(gate: timelineGate, body: Data(standaloneSummaryJSON.utf8)),
            lockChecker: lockChecker,
            minimumRefreshInterval: 0
        )
        let timelineTask = Task { await timelineCoord.refreshForTimeline(now: t0.addingTimeInterval(30)) }
        await timelineGate.waitArrival()
        lockChecker.setLocked(true)
        timelineGate.release()
        let timelineSnap = await timelineTask.value

        XCTAssertEqual(timelineSnap.reachability, .locked)
        XCTAssertEqual(timelineSnap.pendingApprovals, 0)
        XCTAssertEqual(WidgetSummarySnapshotStore(paths: paths).load()?.reachability, .locked)
    }
}
