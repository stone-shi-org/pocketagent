import XCTest
@testable import PocketAgentCore

@MainActor
final class HandoffManagerTests: XCTestCase {
    private var defaults: UserDefaults!
    private var suiteName: String!
    private var hubProfile: ServerProfile!
    private var localProfile: ServerProfile!
    private var serverStore: ServerStore!

    override func setUpWithError() throws {
        suiteName = "com.shifamily.pocketagent.tests.handoff.\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defaults.removePersistentDomain(forName: suiteName)

        let persistence = InMemoryServerStorePersistence()
        serverStore = ServerStore(persistence: persistence)
        hubProfile = try serverStore.add(
            name: "Home Hub",
            urlString: "https://hub.example.com",
            kind: .hub
        )
        localProfile = try serverStore.add(
            name: "Mac Mini",
            urlString: "http://100.64.0.10:8787",
            kind: .standalone,
            select: false
        )
    }

    override func tearDownWithError() throws {
        if let suiteName {
            defaults?.removePersistentDomain(forName: suiteName)
        }
    }

    func testEncodesSameOriginRouteWithGenericTitleAndZeroSecrets() throws {
        let routeURL = try XCTUnwrap(URL(string: "https://hub.example.com/#/h/homesrv/s/sess-42"))
        let payload = try XCTUnwrap(HandoffCodec.encodePayload(profile: hubProfile, currentURL: routeURL))

        XCTAssertEqual(payload.origin, "https://hub.example.com")
        XCTAssertEqual(payload.hashRoute, "#/h/homesrv/s/sess-42")
        XCTAssertEqual(payload.webpageURL.absoluteString, "https://hub.example.com/#/h/homesrv/s/sess-42")
        XCTAssertEqual(payload.title, "PocketAgent · Session")

        let activity = HandoffCodec.makeUserActivity(from: payload)
        XCTAssertEqual(activity.activityType, HandoffConstants.activityType)
        XCTAssertEqual(activity.activityType, "com.shifamily.pocketagent.view-route")
        XCTAssertTrue(activity.isEligibleForHandoff)
        XCTAssertFalse(activity.isEligibleForSearch)
        XCTAssertFalse(activity.isEligibleForPublicIndexing)
        #if os(iOS) || os(watchOS)
        XCTAssertFalse(activity.isEligibleForPrediction)
        #endif
        XCTAssertEqual(activity.webpageURL, payload.webpageURL)
        XCTAssertEqual(activity.title, "PocketAgent · Session")

        // Strictly origin + route only in userInfo (never tokens, cookies, prompts, or terminal content).
        let keys = Set((activity.userInfo?.keys.compactMap { $0 as? String }) ?? [])
        XCTAssertEqual(keys, [HandoffConstants.originUserInfoKey, HandoffConstants.routeUserInfoKey])
        XCTAssertEqual(activity.userInfo?[HandoffConstants.originUserInfoKey] as? String, "https://hub.example.com")
        XCTAssertEqual(activity.userInfo?[HandoffConstants.routeUserInfoKey] as? String, "#/h/homesrv/s/sess-42")

        // Verify generic titles across route types never embed private titles.
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/h/dev01/notes/v1/SecretPlan.md"), "PocketAgent · Note")
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/breakout/ink/v1/Sketch.ink.md"), "PocketAgent · Ink Notebook")
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/h/dev01/planner/chat-9"), "PocketAgent · Chat")
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/hub/agents"), "PocketAgent · Agents")
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/hub"), "PocketAgent · Hub")
        XCTAssertEqual(HandoffCodec.genericTitle(forHashRoute: "#/"), "PocketAgent")
    }

    func testEncodePayloadRejectsCrossOriginCodePathsCredentialsAndSensitiveParams() throws {
        let rejectedURLs = [
            "https://evil.example.com/#/s/sess-1",
            "https://evil.hub.example.com/#/s/sess-1",
            "http://hub.example.com/#/s/sess-1",
            "https://hub.example.com:8443/#/s/sess-1",
            "https://user:pass@hub.example.com/#/s/sess-1",
            "https://hub.example.com/code/?folder=/src",
            "https://hub.example.com/api/sessions?token=abc",
            "https://hub.example.com/?token=leak#/s/1",
            "https://hub.example.com/#/s/1?token=pah_0123456789abcdef",
            "https://hub.example.com/#/notes/v1/x.md?cookie=sid123",
            "https://hub.example.com/#/notes/v1/pah_0123456789abcdef.md",
            "https://hub.example.com/#/../etc/passwd",
        ]
        for raw in rejectedURLs {
            let url = try XCTUnwrap(URL(string: raw))
            XCTAssertNil(
                HandoffCodec.encodePayload(profile: hubProfile, currentURL: url),
                "Expected HandoffCodec.encodePayload to reject \(raw)"
            )
        }
    }

    func testManagerIsOptInAndInvalidatesImmediatelyOnLockLogoutDisconnectAndToggleOff() throws {
        let manager = HandoffManager(defaults: defaults)
        var observedActivities: [NSUserActivity?] = []
        manager.onActivityChanged = { activity in
            observedActivities.append(activity)
        }

        // Default OFF (opt-in): never publishes until explicitly enabled.
        XCTAssertFalse(manager.isEnabled)
        let noteURL = try XCTUnwrap(URL(string: "https://hub.example.com/#/h/homesrv/notes/v1/Lesson.md"))
        manager.setAuthenticated(true)
        manager.setConnected(true)
        manager.updateRoute(profile: hubProfile, currentURL: noteURL)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)

        // Enabling publishes an eligible Handoff activity immediately.
        manager.setEnabled(true)
        XCTAssertTrue(manager.isEnabled)
        XCTAssertNotNil(manager.currentActivity)
        XCTAssertEqual(manager.publishedPayload?.webpageURL, noteURL)
        XCTAssertEqual(manager.publishedPayload?.title, "PocketAgent · Note")
        XCTAssertEqual(observedActivities.last??.webpageURL, noteURL)

        // App Lock immediately invalidates the active NSUserActivity.
        let invalidationsBeforeLock = manager.invalidationCount
        manager.setLocked(true)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)
        XCTAssertEqual(manager.invalidationCount, invalidationsBeforeLock + 1)
        XCTAssertNil(observedActivities.last ?? nil)

        // Route updates while locked must never publish.
        let chatURL = try XCTUnwrap(URL(string: "https://hub.example.com/#/h/homesrv/planner/c-7"))
        manager.updateRoute(profile: hubProfile, currentURL: chatURL)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)

        // Unlocking resumes Handoff for the latest authenticated route.
        manager.setLocked(false)
        XCTAssertNotNil(manager.currentActivity)
        XCTAssertEqual(manager.publishedPayload?.webpageURL, chatURL)
        XCTAssertEqual(manager.publishedPayload?.title, "PocketAgent · Chat")

        // Disconnect invalidates immediately; reconnect restores.
        let invalidationsBeforeDisconnect = manager.invalidationCount
        manager.setConnected(false)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)
        XCTAssertEqual(manager.invalidationCount, invalidationsBeforeDisconnect + 1)

        manager.setConnected(true)
        XCTAssertNotNil(manager.currentActivity)
        XCTAssertEqual(manager.publishedPayload?.webpageURL, chatURL)

        // Logout invalidates immediately and clears stored route so re-auth without route does not republish stale URL.
        let invalidationsBeforeLogout = manager.invalidationCount
        manager.setAuthenticated(false)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)
        XCTAssertEqual(manager.invalidationCount, invalidationsBeforeLogout + 1)

        manager.setAuthenticated(true)
        XCTAssertNil(manager.currentActivity, "Stale pre-logout route must not republish after logout")

        // Fresh route after login publishes, then toggling opt-in OFF invalidates immediately.
        manager.updateRoute(profile: hubProfile, currentURL: noteURL)
        XCTAssertNotNil(manager.currentActivity)
        let invalidationsBeforeDisable = manager.invalidationCount
        manager.setEnabled(false)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)
        XCTAssertEqual(manager.invalidationCount, invalidationsBeforeDisable + 1)
    }

    func testIncomingHandoffValidatesOriginAgainstSavedServerStoreAndRejectsUnknownURLs() throws {
        // 1. Valid incoming activity matching saved Hub profile.
        let payload = try XCTUnwrap(HandoffCodec.encodePayload(
            profile: hubProfile,
            currentURL: try XCTUnwrap(URL(string: "https://hub.example.com/#/h/dev01/notes/v1/ML.md"))
        ))
        let validActivity = HandoffCodec.makeUserActivity(from: payload)
        let resolvedResult = DeepLinkRouter.resolveHandoffActivity(
            validActivity,
            savedProfiles: serverStore.profiles
        ) { profile in
            DeepLinkContext(serverKind: profile.kind)
        }
        guard case .success(let resolved) = resolvedResult else {
            return XCTFail("Expected valid Handoff activity to resolve, got \(resolvedResult)")
        }
        XCTAssertEqual(resolved.serverProfileID, hubProfile.id)
        XCTAssertEqual(resolved.origin.serialized, "https://hub.example.com")
        XCTAssertEqual(resolved.resolvedRoute.hashRoute, "#/h/dev01/notes/v1/ML.md")

        // 2. Valid incoming activity matching second saved standalone profile with custom port.
        let localPayload = try XCTUnwrap(HandoffCodec.encodePayload(
            profile: localProfile,
            currentURL: try XCTUnwrap(URL(string: "http://100.64.0.10:8787/#/s/term-9"))
        ))
        let localActivity = HandoffCodec.makeUserActivity(from: localPayload)
        let localResolved = DeepLinkRouter.parseHandoffActivity(localActivity, savedProfiles: serverStore.profiles)
        guard case .success(let localTarget) = localResolved else {
            return XCTFail("Expected saved standalone profile Handoff to succeed, got \(localResolved)")
        }
        XCTAssertEqual(localTarget.serverProfileID, localProfile.id)
        XCTAssertEqual(localTarget.hashRoute, "#/s/term-9")

        // 3. Rejects unknown / unsaved server origin (never auto-connects).
        let unknownActivity = NSUserActivity(activityType: HandoffConstants.activityType)
        unknownActivity.webpageURL = URL(string: "https://untrusted.example.com/#/s/1")
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(unknownActivity, savedProfiles: serverStore.profiles),
            .failure(.untrustedOrigin)
        )

        // 4. Rejects scheme downgrade, subdomain spoof, and port mismatch against saved profiles.
        for badURL in [
            "http://hub.example.com/#/s/1",
            "https://evil.hub.example.com/#/s/1",
            "https://hub.example.com:8443/#/s/1",
            "http://100.64.0.10:9999/#/s/1",
        ] {
            let act = NSUserActivity(activityType: HandoffConstants.activityType)
            act.webpageURL = URL(string: badURL)
            XCTAssertEqual(
                DeepLinkRouter.parseHandoffActivity(act, savedProfiles: serverStore.profiles),
                .failure(.untrustedOrigin),
                "Expected untrustedOrigin for \(badURL)"
            )
        }

        // 5. Rejects wrong activityType, missing webpageURL, spoofed userInfo origin/route, and sensitive params.
        let wrongType = NSUserActivity(activityType: "com.example.other")
        wrongType.webpageURL = URL(string: "https://hub.example.com/#/agents")
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(wrongType, savedProfiles: serverStore.profiles),
            .failure(.wrongActivityType)
        )

        let missingURL = NSUserActivity(activityType: HandoffConstants.activityType)
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(missingURL, savedProfiles: serverStore.profiles),
            .failure(.missingWebpageURL)
        )

        let spoofedOrigin = NSUserActivity(activityType: HandoffConstants.activityType)
        spoofedOrigin.webpageURL = URL(string: "https://hub.example.com/#/agents")
        spoofedOrigin.userInfo = [HandoffConstants.originUserInfoKey: "https://evil.example.com"]
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(spoofedOrigin, savedProfiles: serverStore.profiles),
            .failure(.originMismatch)
        )

        let spoofedRoute = NSUserActivity(activityType: HandoffConstants.activityType)
        spoofedRoute.webpageURL = URL(string: "https://hub.example.com/#/agents")
        spoofedRoute.userInfo = [
            HandoffConstants.originUserInfoKey: "https://hub.example.com",
            HandoffConstants.routeUserInfoKey: "#/settings",
        ]
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(spoofedRoute, savedProfiles: serverStore.profiles),
            .failure(.routeMismatch)
        )

        let secretParam = NSUserActivity(activityType: HandoffConstants.activityType)
        secretParam.webpageURL = URL(string: "https://hub.example.com/#/agents?token=leak")
        XCTAssertEqual(
            DeepLinkRouter.parseHandoffActivity(secretParam, savedProfiles: serverStore.profiles),
            .failure(.unsafeRoute)
        )
    }

    func testExternalDisplayLayoutScalingAndPopoverAnchoring() {
        // Compact iPhone / narrow Slide Over stays inside viewport bounds.
        let compact = ExternalDisplayLayout.commandPaletteMetrics(
            sceneWidth: 390,
            sceneHeight: 844,
            isCompactWidth: true
        )
        XCTAssertLessThanOrEqual(compact.maxWidth, 390)
        XCTAssertLessThanOrEqual(compact.maxListHeight, 340)

        // Wide external monitor expands Command Palette & Approval Banner comfortably beyond cramped phone widths.
        let external = ExternalDisplayLayout.commandPaletteMetrics(
            sceneWidth: 1920,
            sceneHeight: 1080,
            isCompactWidth: false
        )
        XCTAssertGreaterThan(external.maxWidth, 620)
        XCTAssertLessThanOrEqual(external.maxWidth, 760)
        XCTAssertGreaterThan(external.maxListHeight, 440)
        XCTAssertGreaterThan(ExternalDisplayLayout.approvalBannerMaxWidth(sceneWidth: 1920), 460)
        XCTAssertEqual(ExternalDisplayLayout.voiceModeCaptionMaxWidth(sceneWidth: 1920), 680)

        // UIActivityViewController popover anchor stays centered inside safe area on large displays.
        let anchor = ExternalDisplayLayout.centeredPopoverAnchor(
            boundsWidth: 2560,
            boundsHeight: 1440,
            safeTop: 24,
            safeBottom: 20,
            safeLeading: 0,
            safeTrailing: 0
        )
        XCTAssertEqual(anchor.x, 1280, accuracy: 0.5)
        XCTAssertEqual(anchor.y, 722, accuracy: 0.5)

        // In-app breakout sheet scales proportionally on wide scenes without overflowing.
        let sheet = ExternalDisplayLayout.inAppSheetPreferredSize(sceneWidth: 1920, sceneHeight: 1080)
        XCTAssertGreaterThanOrEqual(sheet.width, 900)
        XCTAssertLessThanOrEqual(sheet.width, 1080)
        XCTAssertLessThanOrEqual(sheet.height, 940)
    }
}
