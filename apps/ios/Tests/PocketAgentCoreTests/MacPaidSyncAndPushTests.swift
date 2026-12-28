import Foundation
import XCTest
@testable import PocketAgentCore

final class MacPaidSyncAndPushTests: XCTestCase {
    // MARK: - Identifiers & Wire Contract

    func testIdentifiersAndMacOSBundleWireContract() throws {
        XCTAssertEqual(MacPaidPushIdentifiers.macOSBundleID, "com.shifamily.pocketagent.macos")
        XCTAssertEqual(NativePushConfig.macOSDefaultBundleID, "com.shifamily.pocketagent.macos")
        XCTAssertEqual(NativePushConfig.defaultBundleID, "com.shifamily.pocketagent")
        XCTAssertEqual(
            MacPaidPushIdentifiers.sharedICloudKVSEntitlementValue,
            "$(TeamIdentifierPrefix)com.shifamily.pocketagent"
        )
        XCTAssertEqual(MacPaidPushIdentifiers.apnsEntitlementKey, "com.apple.developer.aps-environment")
        XCTAssertEqual(
            MacPaidPushIdentifiers.iCloudKVSEntitlementKey,
            "com.apple.developer.ubiquity-kvstore-identifier"
        )

        let upperToken = String(repeating: "A1B2C3D4", count: 8)
        let body = NativePushRegisterRequest(
            deviceToken: upperToken,
            environment: .production,
            bundleId: NativePushConfig.macOSDefaultBundleID,
            relayUrl: nil
        )
        XCTAssertEqual(body.platform, "ios") // Reuses existing APNs wire contract; zero new backend endpoints
        XCTAssertEqual(body.deviceToken, upperToken.lowercased())
        XCTAssertEqual(body.bundleId, "com.shifamily.pocketagent.macos")

        let req = try XCTUnwrap(
            NativePushRequestBuilder.registerRequest(
                baseURLString: "https://hub.example.com",
                body: body,
                cookieHeader: "pocketagent_hub_sid=opaque-session"
            )
        )
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://hub.example.com/api/push/native/register")
        XCTAssertFalse(req.httpShouldHandleCookies)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=opaque-session")
        XCTAssertNil(req.value(forHTTPHeaderField: "Origin"))

        let decoded = try JSONDecoder().decode(NativePushRegisterRequest.self, from: try XCTUnwrap(req.httpBody))
        XCTAssertEqual(decoded.bundleId, "com.shifamily.pocketagent.macos")
        XCTAssertEqual(decoded.platform, "ios")
    }

    // MARK: - APNs Registration & Lifecycle Policy

    func testAPNsRegistrationPolicyGuardsFreeTierAuthAndAppLock() {
        // PaidRelease + authenticated + unlocked -> allowed
        XCTAssertTrue(
            MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
                isPaidRelease: true,
                isAuthenticated: true,
                isLocked: false
            )
        )
        // FreeDev / FreeRelease -> strictly denied
        XCTAssertFalse(
            MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
                isPaidRelease: false,
                isAuthenticated: true,
                isLocked: false
            )
        )
        // Signed out -> strictly denied
        XCTAssertFalse(
            MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
                isPaidRelease: true,
                isAuthenticated: false,
                isLocked: false
            )
        )
        // App Lock active -> strictly denied
        XCTAssertFalse(
            MacAPNsRegistrationPolicy.canRegisterForRemoteNotifications(
                isPaidRelease: true,
                isAuthenticated: true,
                isLocked: true
            )
        )

        XCTAssertTrue(
            MacAPNsRegistrationPolicy.canSyncDeviceTokenToServer(
                isPaidRelease: true,
                isAuthenticated: true,
                isLocked: false,
                hasActiveProfile: true,
                hasValidToken: true
            )
        )
        XCTAssertFalse(
            MacAPNsRegistrationPolicy.canSyncDeviceTokenToServer(
                isPaidRelease: true,
                isAuthenticated: true,
                isLocked: false,
                hasActiveProfile: false,
                hasValidToken: true
            )
        )
        XCTAssertFalse(
            MacAPNsRegistrationPolicy.canSyncDeviceTokenToServer(
                isPaidRelease: true,
                isAuthenticated: true,
                isLocked: false,
                hasActiveProfile: true,
                hasValidToken: false
            )
        )
    }

    func testAPNsLifecycleUnregisterEventsAndRelayURLValidation() {
        for event in [
            MacAPNsLifecycleEvent.logout,
            .http401Unauthenticated,
            .serverDeleted,
            .serverOriginChanged,
            .serverSwitched,
            .tokenRotated,
        ] {
            XCTAssertTrue(
                MacAPNsRegistrationPolicy.shouldUnregister(on: event),
                "Expected unregister on \(event)"
            )
        }
        for event in [
            MacAPNsLifecycleEvent.appLocked,
            .appUnlocked,
            .sameOriginProfileRenamed,
        ] {
            XCTAssertFalse(
                MacAPNsRegistrationPolicy.shouldUnregister(on: event),
                "Expected no unregister on \(event)"
            )
        }

        XCTAssertEqual(
            MacAPNsRegistrationPolicy.validateRelayURL("  https://relay.example.com/v1/apns  "),
            "https://relay.example.com/v1/apns"
        )
        XCTAssertNil(MacAPNsRegistrationPolicy.validateRelayURL(nil))
        XCTAssertNil(MacAPNsRegistrationPolicy.validateRelayURL(""))
        XCTAssertNil(MacAPNsRegistrationPolicy.validateRelayURL("http://relay.example.com/v1/apns"))
        XCTAssertNil(MacAPNsRegistrationPolicy.validateRelayURL("https://user:pass@relay.example.com/v1/apns"))
    }

    // MARK: - Notification Action Policy (Fail-Closed App Lock & Never Auto-Approve)

    func testNotificationActionFailsClosedWhileAppLockActive() {
        let payload = NotificationRoutingPayload(
            url: "/#/h/mbp/s/sess-42",
            origin: nil,
            tag: "approval-sess-42",
            kind: "approval",
            serverID: "srv1234567890abcdef",
            hostID: "mbp",
            sessionID: "sess-42",
            approvalID: "perm-99"
        )

        // Allow and Deny clicks MUST fail closed while App Lock is active (never submit decision!)
        let allowWhileLocked = MacNotificationActionPolicy.resolve(
            actionIdentifier: NotificationIdentifiers.allowAction,
            payload: payload,
            isLocked: true
        )
        XCTAssertEqual(
            allowWhileLocked,
            .deferForUnlock(
                hashRoute: "#/h/mbp/s/sess-42",
                hostID: "mbp",
                serverID: "srv1234567890abcdef",
                origin: nil
            )
        )

        let denyWhileLocked = MacNotificationActionPolicy.resolve(
            actionIdentifier: NotificationIdentifiers.denyAction,
            payload: payload,
            isLocked: true
        )
        XCTAssertEqual(
            denyWhileLocked,
            .deferForUnlock(
                hashRoute: "#/h/mbp/s/sess-42",
                hostID: "mbp",
                serverID: "srv1234567890abcdef",
                origin: nil
            )
        )

        // Dismiss is always ignored
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: MacNotificationActionPolicy.dismissActionIdentifier,
                payload: payload,
                isLocked: false
            ),
            .ignore
        )
    }

    func testNotificationActionExplicitAllowDenyWhenUnlockedAndSafeFallbacks() {
        let sessionPayload = NotificationRoutingPayload(
            url: "/#/h/mbp/s/sess-42",
            kind: "approval",
            serverID: "srv1234567890abcdef",
            hostID: "mbp",
            sessionID: "sess-42",
            approvalID: "perm-99"
        )

        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: NotificationIdentifiers.allowAction,
                payload: sessionPayload,
                isLocked: false
            ),
            .submitApprovalDecision(
                target: .session(sessionID: "sess-42", approvalID: "perm-99", hostID: "mbp"),
                allow: true,
                fallbackHashRoute: "#/h/mbp/s/sess-42",
                hostID: "mbp",
                serverID: "srv1234567890abcdef",
                origin: nil
            )
        )

        let plannerPayload = NotificationRoutingPayload(
            url: "/#/planner/chat-7",
            kind: "approval",
            serverID: "srv1234567890abcdef",
            approvalID: "appr-7"
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: NotificationIdentifiers.denyAction,
                payload: plannerPayload,
                isLocked: false
            ),
            .submitApprovalDecision(
                target: .planner(chatID: "chat-7", approvalID: "appr-7", hostID: nil),
                allow: false,
                fallbackHashRoute: "#/planner/chat-7",
                hostID: nil,
                serverID: "srv1234567890abcdef",
                origin: nil
            )
        )

        // Missing approvalId (local notification / AskUserQuestion) must NEVER produce submitApprovalDecision
        let noApprovalIDPayload = NotificationRoutingPayload(
            url: "/#/s/sess-42",
            kind: "approval",
            sessionID: "sess-42",
            approvalID: nil
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: NotificationIdentifiers.allowAction,
                payload: noApprovalIDPayload,
                isLocked: false
            ),
            .openRoute(hashRoute: "#/s/sess-42", hostID: nil, serverID: nil, origin: nil)
        )

        // Browser handoffs are never binary Allow/Deny
        let browserPayload = NotificationRoutingPayload(
            url: "/#/browser/br-1",
            kind: "browser-help",
            approvalID: "help-1"
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: NotificationIdentifiers.allowAction,
                payload: browserPayload,
                isLocked: false
            ),
            .openRoute(hashRoute: "#/browser/br-1", hostID: nil, serverID: nil, origin: nil)
        )

        // Malicious or cross-origin URLs are strictly ignored
        let evilOrigin = Origin(urlString: "https://trusted.example.com")
        let crossOriginPayload = NotificationRoutingPayload(
            url: "https://evil.example.com/#/s/sess-1",
            origin: evilOrigin,
            kind: "approval",
            approvalID: "perm-1"
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: NotificationIdentifiers.allowAction,
                payload: crossOriginPayload,
                isLocked: false
            ),
            .ignore
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: MacNotificationActionPolicy.defaultActionIdentifier,
                payload: NotificationRoutingPayload(url: "javascript:alert(1)"),
                isLocked: false
            ),
            .ignore
        )

        // Inbox notifications defer while locked and open inbox while unlocked
        let inboxPayload = NotificationRoutingPayload(
            url: "pocketagent://inbox",
            kind: "digest",
            serverID: "srv1",
            hostID: "dev01"
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: MacNotificationActionPolicy.defaultActionIdentifier,
                payload: inboxPayload,
                isLocked: true
            ),
            .deferInboxForUnlock(hostID: "dev01", serverID: "srv1", origin: nil)
        )
        XCTAssertEqual(
            MacNotificationActionPolicy.resolve(
                actionIdentifier: MacNotificationActionPolicy.defaultActionIdentifier,
                payload: inboxPayload,
                isLocked: false
            ),
            .openInbox(hostID: "dev01", serverID: "srv1", origin: nil)
        )
    }

    func testGenericFallbackNoticeContainsNoSecrets() {
        for outcome in [
            ApprovalActionOutcome.needsReauth,
            .serverMismatch,
            .unverifiedServer,
            .notFoundUnverified,
            .requiresInApp,
            .failed,
            .resolved,
            .alreadyResolved,
        ] {
            let notice = MacNotificationActionPolicy.genericFallbackNotice(for: outcome)
            XCTAssertFalse(notice.title.isEmpty)
            XCTAssertFalse(notice.body.isEmpty)
            XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(notice.title))
            XCTAssertFalse(DiagnosticsSanitizer.containsSensitivePattern(notice.body))
        }
    }

    // MARK: - Cross-Device iOS <-> macOS iCloud KVS Sync & Zero-Secret Enforcement

    @MainActor
    func testCrossDeviceIOSAndMacOSICloudSyncDefaultOffLockGatedAndZeroSecrets() throws {
        let suiteIOS = "test.pa429.icloud.ios.\(UUID().uuidString)"
        let suiteMac = "test.pa429.icloud.mac.\(UUID().uuidString)"
        let defaultsIOS = try XCTUnwrap(UserDefaults(suiteName: suiteIOS))
        let defaultsMac = try XCTUnwrap(UserDefaults(suiteName: suiteMac))
        defer {
            defaultsIOS.removePersistentDomain(forName: suiteIOS)
            defaultsMac.removePersistentDomain(forName: suiteMac)
        }

        let sharedKVS = InMemoryICloudKeyValueStore()

        // Free tier refuses binding and never reads/writes KVS
        let freeMacEngine = ICloudProfileSyncEngine(
            defaults: defaultsMac,
            kvs: sharedKVS,
            allowCloudBinding: false
        )
        XCTAssertFalse(freeMacEngine.isEnabled)
        XCTAssertFalse(freeMacEngine.setEnabled(true, isLocked: false))
        XCTAssertThrowsError(
            try freeMacEngine.sync(localProfiles: [], localMacros: [], isLocked: false)
        ) { error in
            XCTAssertEqual(error as? ICloudSyncError, .unsupportedBuildTier)
        }
        XCTAssertEqual(sharedKVS.writeCallCount, 0)

        // PaidRelease defaults OFF and refuses enabling or syncing while App Lock is active
        let iosEngine = ICloudProfileSyncEngine(
            defaults: defaultsIOS,
            kvs: sharedKVS,
            allowCloudBinding: true
        )
        let macEngine = ICloudProfileSyncEngine(
            defaults: defaultsMac,
            kvs: sharedKVS,
            allowCloudBinding: true
        )
        XCTAssertFalse(macEngine.isEnabled)
        XCTAssertFalse(macEngine.setEnabled(true, isLocked: true))
        XCTAssertFalse(macEngine.isEnabled)

        XCTAssertTrue(iosEngine.setEnabled(true, isLocked: false))
        XCTAssertTrue(macEngine.setEnabled(true, isLocked: false))
        XCTAssertThrowsError(
            try macEngine.sync(localProfiles: [], localMacros: [], isLocked: true)
        ) { error in
            XCTAssertEqual(error as? ICloudSyncError, .appLocked)
        }

        // iOS saves a Hub profile with colorTag + hostColorTags + custom macro
        let iosStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let hubProfile = try iosStore.add(
            name: "Home Hub",
            urlString: "https://hub.example.com",
            kind: .hub,
            colorTag: .blue,
            hostColorTags: ["mbp": .green, "homesrv": .amber]
        )
        let iosMacros = TerminalMacroStore(
            persistence: InMemoryTerminalMacroPersistence(),
            nowProvider: { 10_000 }
        )
        let customMacro = try iosMacros.add(label: "pnpm test", sequence: "pnpm test", sendEnter: true)

        _ = try iosEngine.sync(
            localProfiles: iosStore.profiles,
            localMacros: iosMacros.macros,
            isLocked: false,
            nowEpochMs: 20_000
        )

        // Inspect raw KVS bytes: must pass strict zero-secret schema validation
        let rawKVSBytes = try XCTUnwrap(sharedKVS.data(forKey: ICloudSyncConfig.kvsPayloadKey))
        XCTAssertNoThrow(try ICloudSyncSchemaGuard.inspectSerializedJSON(rawKVSBytes))

        // Mac syncs from shared KVS and receives the Hub profile, host colors, and custom macro
        let macStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let macMacros = TerminalMacroStore(
            persistence: InMemoryTerminalMacroPersistence(),
            nowProvider: { 5_000 }
        )
        let macSyncResult = try macEngine.sync(
            localProfiles: macStore.profiles,
            localMacros: macMacros.macros,
            isLocked: false,
            nowEpochMs: 25_000
        )
        macStore.applyMergedProfiles(macSyncResult.mergedProfiles)
        try macMacros.importSnapshot(
            TerminalMacroCatalogSnapshot(
                schemaVersion: TerminalMacroLimits.schemaVersion,
                updatedAtEpochMs: macSyncResult.syncedAtEpochMs,
                macros: macSyncResult.mergedMacros
            )
        )

        XCTAssertEqual(macStore.profiles.count, 1)
        XCTAssertEqual(macStore.profiles[0].id, hubProfile.id)
        XCTAssertEqual(macStore.profiles[0].urlString, "https://hub.example.com")
        XCTAssertEqual(macStore.profiles[0].colorTag, .blue)
        XCTAssertEqual(macStore.profiles[0].hostColorTags, ["mbp": .green, "homesrv": .amber])
        XCTAssertTrue(macMacros.macros.contains(where: { $0.id == customMacro.id && $0.label == "pnpm test" }))

        // Mac deletes the custom macro -> tombstone propagates back to iOS without resurrecting
        macMacros.delete(id: customMacro.id)
        macEngine.recordMacrosDeleted(ids: [customMacro.id], atEpochMs: 30_000)
        _ = try macEngine.sync(
            localProfiles: macStore.profiles,
            localMacros: macMacros.macros,
            isLocked: false,
            nowEpochMs: 30_000
        )

        let iosAfterDelete = try iosEngine.sync(
            localProfiles: iosStore.profiles,
            localMacros: iosMacros.macros,
            isLocked: false,
            nowEpochMs: 35_000
        )
        XCTAssertFalse(iosAfterDelete.mergedMacros.contains(where: { $0.id == customMacro.id }))

        // Secret-bearing KVS blobs are strictly rejected by schema guard
        let taintedJSON = Data(#"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"apnsToken":"deadbeef"}"#.utf8)
        XCTAssertThrowsError(try ICloudSyncSchemaGuard.decodeAndValidate(taintedJSON)) { error in
            XCTAssertEqual(error as? ICloudSyncError, .forbiddenSecretDetected("apnsToken"))
        }
    }
}
