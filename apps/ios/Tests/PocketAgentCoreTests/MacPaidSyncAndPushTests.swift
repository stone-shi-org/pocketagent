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

    // MARK: - Post-Mutation Deferred Sync (PA-429 Round 2 Review Fix)

    @MainActor
    private final class SpyServerProfileCleanupHandler: ServerProfileCleanupHandling {
        var deletedProfileIDs: [UUID] = []
        var originChangedProfileIDs: [UUID] = []
        var remainingCountsOnDelete: [Int] = []

        func handleServerDeleted(
            _ profile: ServerProfile,
            remainingProfiles: [ServerProfile],
            wasActive: Bool
        ) {
            _ = wasActive
            deletedProfileIDs.append(profile.id)
            remainingCountsOnDelete.append(remainingProfiles.count)
        }

        func handleServerOriginChanged(
            previous: ServerProfile,
            updated: ServerProfile,
            remainingProfiles: [ServerProfile],
            wasActive: Bool
        ) {
            _ = previous
            _ = remainingProfiles
            _ = wasActive
            originChangedProfileIDs.append(updated.id)
        }
    }

    /// Waits for all work already queued on `DispatchQueue.main` to finish.
    @MainActor
    private func drainMainQueue() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async {
                continuation.resume()
            }
        }
    }

    private func decodeKVSPayload(from kvs: InMemoryICloudKeyValueStore) throws -> ICloudSyncPayload {
        let data = try XCTUnwrap(kvs.data(forKey: ICloudSyncConfig.kvsPayloadKey))
        return try ICloudSyncSchemaGuard.decodeAndValidate(data)
    }

    @MainActor
    func testICloudCoordinatorPushesPostChangeValuesForServerAddEditAndColorTags() async throws {
        let suite = "test.pa429.coord.server.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let kvs = InMemoryICloudKeyValueStore()
        let engine = ICloudProfileSyncEngine(defaults: defaults, kvs: kvs, allowCloudBinding: true)
        let serverStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let macroStore = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: { 10_000 })
        let cleanup = SpyServerProfileCleanupHandler()

        let coordinator = MacICloudProfileSyncCoordinator(engine: engine)
        coordinator.bind(
            serverStore: serverStore,
            macroStore: macroStore,
            cleanupHandler: cleanup,
            isLockedProvider: { false }
        )
        coordinator.setEnabled(true, isLocked: false)
        let writesAfterEnable = kvs.writeCallCount
        XCTAssertEqual(writesAfterEnable, 1)

        // 1. Add server -> must NOT push stale pre-add snapshot synchronously inside willSet;
        //    after main-queue turn, KVS payload reflects the newly added server immediately.
        let alpha = try serverStore.add(
            name: "Alpha",
            urlString: "https://alpha.example.com",
            kind: .standalone
        )
        XCTAssertEqual(kvs.writeCallCount, writesAfterEnable, "Sync must defer past @Published willSet")
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesAfterEnable + 1)
        let payloadAfterAdd = try decodeKVSPayload(from: kvs)
        XCTAssertEqual(payloadAfterAdd.profiles.map(\.id), [alpha.id])
        XCTAssertEqual(payloadAfterAdd.profiles.map(\.name), ["Alpha"])
        XCTAssertEqual(payloadAfterAdd.profiles.map(\.urlString), ["https://alpha.example.com"])

        // 2. Edit server name & colorTag -> KVS payload immediately reflects post-edit values.
        let writesBeforeEdit = kvs.writeCallCount
        _ = try serverStore.update(
            id: alpha.id,
            name: "Alpha Renamed",
            urlString: "https://alpha.example.com",
            kind: .hub,
            colorTag: .amber
        )
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeEdit + 1)
        let payloadAfterEdit = try decodeKVSPayload(from: kvs)
        XCTAssertEqual(payloadAfterEdit.profiles.first?.name, "Alpha Renamed")
        XCTAssertEqual(payloadAfterEdit.profiles.first?.kind, .hub)
        XCTAssertEqual(payloadAfterEdit.profiles.first?.colorTag, .amber)

        // 3. Set per-host color tag -> KVS payload reflects updated hostColorTags.
        let writesBeforeHostTag = kvs.writeCallCount
        serverStore.setHostColorTag(.green, forHostID: "mbp", onServerID: alpha.id)
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeHostTag + 1)
        let payloadAfterHostTag = try decodeKVSPayload(from: kvs)
        XCTAssertEqual(payloadAfterHostTag.profiles.first?.hostColorTags, ["mbp": .green])

        // 4. Extra main-queue turns must never trigger a re-entrant sync loop.
        let stableWriteCount = kvs.writeCallCount
        await drainMainQueue()
        await drainMainQueue()
        XCTAssertEqual(kvs.writeCallCount, stableWriteCount)
        XCTAssertTrue(cleanup.deletedProfileIDs.isEmpty)
        XCTAssertTrue(cleanup.originChangedProfileIDs.isEmpty)
    }

    @MainActor
    func testICloudCoordinatorPushesPostChangeValuesForMacroAddEditMoveDeleteAndReset() async throws {
        let suite = "test.pa429.coord.macro.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        var clockMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
        let kvs = InMemoryICloudKeyValueStore()
        let engine = ICloudProfileSyncEngine(defaults: defaults, kvs: kvs, allowCloudBinding: true)
        let serverStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let macroStore = TerminalMacroStore(
            persistence: InMemoryTerminalMacroPersistence(),
            nowProvider: {
                clockMs += 100
                return clockMs
            }
        )

        let coordinator = MacICloudProfileSyncCoordinator(engine: engine)
        coordinator.bind(
            serverStore: serverStore,
            macroStore: macroStore,
            cleanupHandler: nil,
            isLockedProvider: { false }
        )
        coordinator.setEnabled(true, isLocked: false)

        // 1. Add macro -> KVS reflects post-add macro.
        let writesBeforeAdd = kvs.writeCallCount
        let custom = try macroStore.add(label: "cargo test", sequence: "cargo test", sendEnter: true)
        XCTAssertEqual(kvs.writeCallCount, writesBeforeAdd)
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeAdd + 1)
        var payload = try decodeKVSPayload(from: kvs)
        XCTAssertTrue(payload.macros.contains(where: { $0.id == custom.id && $0.label == "cargo test" }))

        // 2. Edit macro -> KVS reflects post-edit label/sequence.
        let writesBeforeEdit = kvs.writeCallCount
        _ = try macroStore.update(id: custom.id, label: "cargo check", sequence: "cargo check", sendEnter: false)
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeEdit + 1)
        payload = try decodeKVSPayload(from: kvs)
        XCTAssertTrue(
            payload.macros.contains(where: {
                $0.id == custom.id && $0.label == "cargo check" && $0.sequence == "cargo check" && !$0.sendEnter
            })
        )

        // 3. Reorder macro (mutates @Published macros multiple times in one move()) -> coalesces to ONE post-move write.
        let writesBeforeMove = kvs.writeCallCount
        let lastIndex = macroStore.macros.count - 1
        macroStore.move(fromOffsets: IndexSet(integer: lastIndex), toOffset: 0)
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeMove + 1)
        payload = try decodeKVSPayload(from: kvs)
        XCTAssertEqual(payload.macros.first?.id, custom.id)
        XCTAssertEqual(payload.macros.first?.sortOrder, 0)

        // 4. Delete macro -> $macros fires BEFORE onMacrosDeleted records tombstone, so deferral must
        //    coalesce both and push post-delete list + tombstone without resurrecting `custom` from KVS.
        let writesBeforeDelete = kvs.writeCallCount
        macroStore.delete(id: custom.id)
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeDelete + 1)
        payload = try decodeKVSPayload(from: kvs)
        XCTAssertFalse(payload.macros.contains(where: { $0.id == custom.id }))
        XCTAssertTrue(payload.macroTombstones.contains(where: { $0.id == custom.id }))
        XCTAssertFalse(macroStore.macros.contains(where: { $0.id == custom.id }))

        // 5. Reset to defaults -> custom macro removed + tombstone pushed in a single coalesced sync.
        let extra = try macroStore.add(label: "pnpm lint", sequence: "pnpm lint", sendEnter: true)
        await drainMainQueue()
        let writesBeforeReset = kvs.writeCallCount
        macroStore.resetToDefaults()
        await drainMainQueue()

        XCTAssertEqual(kvs.writeCallCount, writesBeforeReset + 1)
        payload = try decodeKVSPayload(from: kvs)
        XCTAssertFalse(payload.macros.contains(where: { $0.id == extra.id }))
        XCTAssertTrue(payload.macroTombstones.contains(where: { $0.id == extra.id }))
        XCTAssertEqual(payload.macros.count, TerminalMacroStore.defaultMacros.count)
    }

    @MainActor
    func testICloudCoordinatorServerDeleteRecordsTombstoneWithoutNestedMergeOrOverwrite() async throws {
        let suiteMac = "test.pa429.coord.del.mac.\(UUID().uuidString)"
        let suiteIOS = "test.pa429.coord.del.ios.\(UUID().uuidString)"
        let defaultsMac = try XCTUnwrap(UserDefaults(suiteName: suiteMac))
        let defaultsIOS = try XCTUnwrap(UserDefaults(suiteName: suiteIOS))
        defer {
            defaultsMac.removePersistentDomain(forName: suiteMac)
            defaultsIOS.removePersistentDomain(forName: suiteIOS)
        }

        let sharedKVS = InMemoryICloudKeyValueStore()
        let macEngine = ICloudProfileSyncEngine(defaults: defaultsMac, kvs: sharedKVS, allowCloudBinding: true)
        let iosEngine = ICloudProfileSyncEngine(defaults: defaultsIOS, kvs: sharedKVS, allowCloudBinding: true)

        let macStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let serverA = try macStore.add(name: "Server A", urlString: "https://a.example.com", kind: .standalone)
        let serverB = try macStore.add(name: "Server B", urlString: "https://b.example.com", kind: .standalone)
        let macMacros = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: { 10_000 })
        let cleanup = SpyServerProfileCleanupHandler()

        let coordinator = MacICloudProfileSyncCoordinator(engine: macEngine)
        coordinator.bind(
            serverStore: macStore,
            macroStore: macMacros,
            cleanupHandler: cleanup,
            isLockedProvider: { false }
        )
        coordinator.setEnabled(true, isLocked: false)

        // Concurrently, iOS adds a third server `serverRemote` to the shared KVS so that Mac's next
        // sync will merge `serverRemote` into `macStore` via `applyMergedProfiles`.
        XCTAssertTrue(iosEngine.setEnabled(true, isLocked: false))
        let iosStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let iosInitial = try iosEngine.sync(localProfiles: iosStore.profiles, localMacros: [], isLocked: false)
        iosStore.applyMergedProfiles(iosInitial.mergedProfiles)
        let serverRemote = try iosStore.add(
            name: "Server Remote",
            urlString: "https://remote.example.com",
            kind: .hub
        )
        _ = try iosEngine.sync(localProfiles: iosStore.profiles, localMacros: [], isLocked: false)

        // Perform local delete on Mac (exact sequence used by `MacAppState.deleteServer(id:)`).
        let writesBeforeDelete = sharedKVS.writeCallCount
        coordinator.recordProfileDeleted(id: serverA.id, pushImmediately: false)
        macStore.delete(id: serverA.id)

        // Immediately after `delete(id:)` unwinds (before main-queue drain):
        // - NO nested `applyMergedProfiles` or `cleanupHandler` fired inside `willSet`.
        // - `macStore.profiles` reflects `[serverB]`.
        XCTAssertEqual(sharedKVS.writeCallCount, writesBeforeDelete)
        XCTAssertEqual(macStore.profiles.map(\.id), [serverB.id])
        XCTAssertTrue(cleanup.deletedProfileIDs.isEmpty)

        // After the deferred post-mutation sync runs:
        // - KVS has `[serverB, serverRemote]` and tombstone for `serverA`.
        // - `macStore.profiles` retains BOTH `serverB` and `serverRemote` (NOT overwritten by delete!).
        // - `cleanupHandler.handleServerDeleted` was NOT spuriously fired for locally deleted `serverA`.
        await drainMainQueue()

        XCTAssertEqual(sharedKVS.writeCallCount, writesBeforeDelete + 1)
        let payload = try decodeKVSPayload(from: sharedKVS)
        XCTAssertEqual(Set(payload.profiles.map(\.id)), Set([serverB.id, serverRemote.id]))
        XCTAssertFalse(payload.profiles.contains(where: { $0.id == serverA.id }))
        XCTAssertTrue(payload.profileTombstones.contains(where: { $0.id == serverA.id.uuidString.lowercased() }))
        XCTAssertEqual(Set(macStore.profiles.map(\.id)), Set([serverB.id, serverRemote.id]))
        XCTAssertTrue(cleanup.deletedProfileIDs.isEmpty)

        // Applying `mergedProfiles` during the deferred sync must NOT schedule another sync loop.
        let writesAfterMerge = sharedKVS.writeCallCount
        await drainMainQueue()
        await drainMainQueue()
        XCTAssertEqual(sharedKVS.writeCallCount, writesAfterMerge)
    }

    @MainActor
    func testICloudCoordinatorRemoteDeleteInvokesCleanupAndAppLockCancelsDeferredPush() async throws {
        let suiteMac = "test.pa429.coord.remotedel.mac.\(UUID().uuidString)"
        let suiteIOS = "test.pa429.coord.remotedel.ios.\(UUID().uuidString)"
        let defaultsMac = try XCTUnwrap(UserDefaults(suiteName: suiteMac))
        let defaultsIOS = try XCTUnwrap(UserDefaults(suiteName: suiteIOS))
        defer {
            defaultsMac.removePersistentDomain(forName: suiteMac)
            defaultsIOS.removePersistentDomain(forName: suiteIOS)
        }

        let sharedKVS = InMemoryICloudKeyValueStore()
        let macEngine = ICloudProfileSyncEngine(defaults: defaultsMac, kvs: sharedKVS, allowCloudBinding: true)
        let iosEngine = ICloudProfileSyncEngine(defaults: defaultsIOS, kvs: sharedKVS, allowCloudBinding: true)

        let macStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let serverA = try macStore.add(name: "Server A", urlString: "https://a.example.com", kind: .standalone)
        let serverB = try macStore.add(name: "Server B", urlString: "https://b.example.com", kind: .standalone)
        let macMacros = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: { 10_000 })
        let cleanup = SpyServerProfileCleanupHandler()
        var isLocked = false

        let coordinator = MacICloudProfileSyncCoordinator(engine: macEngine)
        coordinator.bind(
            serverStore: macStore,
            macroStore: macMacros,
            cleanupHandler: cleanup,
            isLockedProvider: { isLocked }
        )
        coordinator.setEnabled(true, isLocked: false)

        // Remote device deletes `serverB` and syncs tombstone to KVS.
        XCTAssertTrue(iosEngine.setEnabled(true, isLocked: false))
        let iosStore = ServerStore(persistence: InMemoryServerStorePersistence())
        let iosInitial = try iosEngine.sync(localProfiles: iosStore.profiles, localMacros: [], isLocked: false)
        iosStore.applyMergedProfiles(iosInitial.mergedProfiles)
        iosEngine.recordProfileDeleted(id: serverB.id)
        iosStore.delete(id: serverB.id)
        _ = try iosEngine.sync(localProfiles: iosStore.profiles, localMacros: [], isLocked: false)

        // Mac syncs remote deletion -> `serverB` is removed and cleanup handler runs once without re-triggering sync.
        let writesBeforeRemoteSync = sharedKVS.writeCallCount
        coordinator.syncNow(isLocked: false)
        XCTAssertEqual(macStore.profiles.map(\.id), [serverA.id])
        XCTAssertEqual(cleanup.deletedProfileIDs, [serverB.id])
        XCTAssertEqual(cleanup.remainingCountsOnDelete, [1])
        XCTAssertEqual(sharedKVS.writeCallCount, writesBeforeRemoteSync + 1)

        await drainMainQueue()
        await drainMainQueue()
        XCTAssertEqual(sharedKVS.writeCallCount, writesBeforeRemoteSync + 1)

        // If App Lock engages AFTER a mutation queues a deferred push, the deferred push fails closed.
        let writesBeforeLockedMutation = sharedKVS.writeCallCount
        _ = try macStore.add(name: "Locked Server", urlString: "https://locked.example.com", kind: .standalone)
        isLocked = true
        await drainMainQueue()
        XCTAssertEqual(sharedKVS.writeCallCount, writesBeforeLockedMutation)
    }
}
