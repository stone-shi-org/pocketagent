import Foundation
import XCTest
@testable import PocketAgentCore

final class ICloudProfileSyncTests: XCTestCase {
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suite = "com.shifamily.pocketagent.tests.icloud.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return (defaults, suite)
    }

    // MARK: - Opt-In Default OFF, Build Tier & App Lock Gating

    func testDefaultsToOffAndNeverTouchesKVSUntilOptedIn() throws {
        let (defaults, suite) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let kvs = InMemoryICloudKeyValueStore()
        let engine = ICloudProfileSyncEngine(
            defaults: defaults,
            kvs: kvs,
            allowCloudBinding: true
        )

        // Strictly OFF by default.
        XCTAssertFalse(engine.isEnabled)

        let profile = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com")
        let sampleMacros = [
            TerminalMacro(
                id: "default.git-status",
                label: "git status",
                sequence: "git status",
                sendEnter: true,
                updatedAtEpochMs: 1
            ),
        ]
        XCTAssertThrowsError(
            try engine.sync(
                localProfiles: [profile],
                localMacros: sampleMacros,
                isLocked: false,
                nowEpochMs: 1_700_000_000_000
            )
        ) { error in
            XCTAssertEqual(error as? ICloudSyncError, .syncDisabled)
        }
        XCTAssertEqual(kvs.writeCallCount, 0)
        XCTAssertEqual(kvs.synchronizeCallCount, 0)
        XCTAssertNil(kvs.data(forKey: ICloudSyncConfig.kvsPayloadKey))
    }

    func testFreeDevBuildTierRefusesEnablingOrSyncing() throws {
        let (defaults, suite) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let kvs = InMemoryICloudKeyValueStore()
        let freeEngine = ICloudProfileSyncEngine(
            defaults: defaults,
            kvs: kvs,
            allowCloudBinding: false
        )

        XCTAssertFalse(freeEngine.isEnabled)
        XCTAssertFalse(freeEngine.setEnabled(true, isLocked: false))
        XCTAssertFalse(freeEngine.isEnabled)

        XCTAssertThrowsError(
            try freeEngine.sync(
                localProfiles: [],
                localMacros: [],
                isLocked: false,
                nowEpochMs: 1_700_000_000_000
            )
        ) { error in
            XCTAssertEqual(error as? ICloudSyncError, .unsupportedBuildTier)
        }
        XCTAssertEqual(kvs.writeCallCount, 0)
    }

    func testAppLockBlocksEnablingAndSyncing() throws {
        let (defaults, suite) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let kvs = InMemoryICloudKeyValueStore()
        let engine = ICloudProfileSyncEngine(
            defaults: defaults,
            kvs: kvs,
            allowCloudBinding: true
        )

        // Cannot toggle while locked.
        XCTAssertFalse(engine.setEnabled(true, isLocked: true))
        XCTAssertFalse(engine.isEnabled)

        // Enable while unlocked, then lock -> sync must refuse without touching KVS.
        XCTAssertTrue(engine.setEnabled(true, isLocked: false))
        XCTAssertTrue(engine.isEnabled)

        XCTAssertThrowsError(
            try engine.sync(
                localProfiles: [],
                localMacros: [],
                isLocked: true,
                nowEpochMs: 1_700_000_000_000
            )
        ) { error in
            XCTAssertEqual(error as? ICloudSyncError, .appLocked)
        }
        XCTAssertEqual(kvs.writeCallCount, 0)
    }

    // MARK: - Conflict-Free Deterministic LWW Merge & Tombstone Pruning

    func testDeterministicLWWMergeCommutativeAssociativeAndIdempotent() throws {
        let sharedID = UUID()
        let onlyLocalID = UUID()
        let onlyRemoteID = UUID()

        let localPayload = ICloudSyncPayload(
            updatedAtEpochMs: 2_000,
            profiles: [
                try SyncedServerProfileRecord(
                    id: sharedID,
                    name: "Hub Old Name",
                    urlString: "https://hub.example.com",
                    kind: .hub,
                    updatedAtEpochMs: 1_000
                ),
                try SyncedServerProfileRecord(
                    id: onlyLocalID,
                    name: "Mac Studio",
                    urlString: "http://192.168.1.50:8787",
                    kind: .standalone,
                    updatedAtEpochMs: 2_000
                ),
            ],
            macros: [
                try SyncedTerminalMacroRecord(
                    id: "custom.deploy",
                    label: "Deploy v1",
                    sequence: "pnpm build",
                    sendEnter: true,
                    updatedAtEpochMs: 1_000
                ),
                try SyncedTerminalMacroRecord(
                    id: "custom.logs",
                    label: "Tail Logs",
                    sequence: "journalctl -f",
                    sendEnter: true,
                    updatedAtEpochMs: 2_000
                ),
            ]
        )

        let remotePayload = ICloudSyncPayload(
            updatedAtEpochMs: 3_000,
            profiles: [
                try SyncedServerProfileRecord(
                    id: sharedID,
                    name: "Hub Renamed",
                    urlString: "https://hub.example.com",
                    kind: .hub,
                    updatedAtEpochMs: 3_000
                ),
                try SyncedServerProfileRecord(
                    id: onlyRemoteID,
                    name: "Homesrv",
                    urlString: "https://homesrv.example.com",
                    kind: .standalone,
                    updatedAtEpochMs: 2_500
                ),
            ],
            macros: [
                try SyncedTerminalMacroRecord(
                    id: "custom.deploy",
                    label: "Deploy v2",
                    sequence: "pnpm build && pnpm test",
                    sendEnter: true,
                    updatedAtEpochMs: 3_000
                ),
            ]
        )

        let mergedAB = ICloudSyncMerger.merge(local: localPayload, remote: remotePayload, nowEpochMs: 5_000)
        let mergedBA = ICloudSyncMerger.merge(local: remotePayload, remote: localPayload, nowEpochMs: 5_000)
        let mergedIdempotent = ICloudSyncMerger.merge(local: mergedAB, remote: mergedAB, nowEpochMs: 5_000)

        XCTAssertEqual(mergedAB, mergedBA, "Merge must be commutative")
        XCTAssertEqual(mergedAB, mergedIdempotent, "Merge must be idempotent")

        XCTAssertEqual(mergedAB.profiles.count, 3)
        let winningHub = try XCTUnwrap(mergedAB.profiles.first { $0.id == sharedID })
        XCTAssertEqual(winningHub.name, "Hub Renamed")

        XCTAssertEqual(mergedAB.macros.count, 2)
        let winningMacro = try XCTUnwrap(mergedAB.macros.first { $0.id == "custom.deploy" })
        XCTAssertEqual(winningMacro.label, "Deploy v2")
        XCTAssertEqual(winningMacro.sequence, "pnpm build && pnpm test")
    }

    func testDeduplicatesSameURLAddedOnTwoDevicesIndependently() throws {
        let idA = UUID()
        let idB = UUID()

        let deviceA = ICloudSyncPayload(
            updatedAtEpochMs: 1_000,
            profiles: [
                try SyncedServerProfileRecord(
                    id: idA,
                    name: "Home (iPhone)",
                    urlString: "https://hub.example.com:443/",
                    kind: .hub,
                    updatedAtEpochMs: 1_000
                ),
            ]
        )
        let deviceB = ICloudSyncPayload(
            updatedAtEpochMs: 2_000,
            profiles: [
                try SyncedServerProfileRecord(
                    id: idB,
                    name: "Home (iPad)",
                    urlString: "HTTPS://HUB.EXAMPLE.COM",
                    kind: .hub,
                    updatedAtEpochMs: 2_000
                ),
            ]
        )

        let merged1 = ICloudSyncMerger.merge(local: deviceA, remote: deviceB, nowEpochMs: 3_000)
        let merged2 = ICloudSyncMerger.merge(local: deviceB, remote: deviceA, nowEpochMs: 3_000)
        XCTAssertEqual(merged1, merged2)
        XCTAssertEqual(merged1.profiles.count, 1)
        XCTAssertEqual(merged1.profiles.first?.id, idB)
        XCTAssertEqual(merged1.profiles.first?.name, "Home (iPad)")
    }

    func testTombstonesPropagateDeletionsResurrectOnNewerEditAndPruneWhenExpired() throws {
        let deletedProfileID = UUID()
        let resurrectedProfileID = UUID()
        let now: Int64 = 100 * 24 * 60 * 60 * 1000 // day 100
        let staleTime: Int64 = now - ICloudSyncConfig.tombstoneRetentionMs - 60_000
        let recentTime: Int64 = now - 5_000

        let local = ICloudSyncPayload(
            updatedAtEpochMs: now,
            profiles: [
                try SyncedServerProfileRecord(
                    id: deletedProfileID,
                    name: "Old Server",
                    urlString: "https://old.example.com",
                    kind: .standalone,
                    updatedAtEpochMs: recentTime - 10_000
                ),
                try SyncedServerProfileRecord(
                    id: resurrectedProfileID,
                    name: "Re-added Server",
                    urlString: "https://readded.example.com",
                    kind: .hub,
                    updatedAtEpochMs: recentTime + 2_000
                ),
            ],
            profileTombstones: [
                SyncTombstone(id: UUID().uuidString.lowercased(), deletedAtEpochMs: staleTime),
            ],
            macros: [
                try SyncedTerminalMacroRecord(
                    id: "custom.removed",
                    label: "Removed",
                    sequence: "echo bye",
                    sendEnter: true,
                    updatedAtEpochMs: recentTime - 5_000
                ),
            ],
            macroTombstones: [
                SyncTombstone(id: "custom.very-old", deletedAtEpochMs: staleTime),
            ]
        )

        let remote = ICloudSyncPayload(
            updatedAtEpochMs: now,
            profileTombstones: [
                SyncTombstone(id: deletedProfileID.uuidString.lowercased(), deletedAtEpochMs: recentTime),
                SyncTombstone(id: resurrectedProfileID.uuidString.lowercased(), deletedAtEpochMs: recentTime),
            ],
            macroTombstones: [
                SyncTombstone(id: "custom.removed", deletedAtEpochMs: recentTime),
            ]
        )

        let merged = ICloudSyncMerger.merge(local: local, remote: remote, nowEpochMs: now)

        // Deleted server & macro must be gone; newer re-added server survives.
        XCTAssertEqual(merged.profiles.map(\.id), [resurrectedProfileID])
        XCTAssertTrue(merged.macros.isEmpty)

        // Stale tombstones (> 30d old) pruned; recent tombstones retained.
        XCTAssertEqual(
            Set(merged.profileTombstones.map(\.id)),
            Set([deletedProfileID.uuidString.lowercased(), resurrectedProfileID.uuidString.lowercased()])
        )
        XCTAssertEqual(merged.macroTombstones.map(\.id), ["custom.removed"])
    }

    @MainActor
    func testTwoDeviceSyncRoundTripPreservesLocalMetadataAndPropagatesDeletions() throws {
        let (defaultsA, suiteA) = makeIsolatedDefaults()
        let (defaultsB, suiteB) = makeIsolatedDefaults()
        defer {
            defaultsA.removePersistentDomain(forName: suiteA)
            defaultsB.removePersistentDomain(forName: suiteB)
        }

        let sharedKVS = InMemoryICloudKeyValueStore()
        let engineA = ICloudProfileSyncEngine(defaults: defaultsA, kvs: sharedKVS, allowCloudBinding: true)
        let engineB = ICloudProfileSyncEngine(defaults: defaultsB, kvs: sharedKVS, allowCloudBinding: true)
        XCTAssertTrue(engineA.setEnabled(true, isLocked: false))
        XCTAssertTrue(engineB.setEnabled(true, isLocked: false))

        let storeA = ServerStore(persistence: InMemoryServerStorePersistence())
        let storeB = ServerStore(persistence: InMemoryServerStorePersistence())
        let macrosA = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: { 10_000 })
        let macrosB = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: { 10_000 })

        let p1 = try storeA.add(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub, lastVersion: "1.2.3")
        _ = try macrosA.add(label: "Build", sequence: "pnpm build", sendEnter: true, id: "custom.build")

        // Device A pushes.
        let resA1 = try engineA.sync(
            localProfiles: storeA.profiles,
            localMacros: macrosA.macros,
            isLocked: false,
            nowEpochMs: 10_000
        )
        XCTAssertGreaterThan(resA1.serializedByteCount, 0)

        // Device B pulls & merges.
        let resB1 = try engineB.sync(
            localProfiles: storeB.profiles,
            localMacros: macrosB.macros,
            isLocked: false,
            nowEpochMs: 11_000
        )
        storeB.applyMergedProfiles(resB1.mergedProfiles)
        XCTAssertEqual(storeB.profiles.map(\.urlString), ["https://hub.example.com"])
        XCTAssertTrue(resB1.mergedMacros.contains(where: { $0.id == "custom.build" }))

        // Device B deletes `custom.build` and records tombstone, then syncs.
        engineB.recordMacroDeleted(id: "custom.build", atEpochMs: 12_000)
        let remainingMacrosB = resB1.mergedMacros.filter { $0.id != "custom.build" }
        _ = try engineB.sync(
            localProfiles: storeB.profiles,
            localMacros: remainingMacrosB,
            isLocked: false,
            nowEpochMs: 12_000
        )

        // Device A syncs again -> deletion propagates, and Device A keeps its local `lastVersion`.
        let resA2 = try engineA.sync(
            localProfiles: storeA.profiles,
            localMacros: macrosA.macros,
            isLocked: false,
            nowEpochMs: 13_000
        )
        storeA.applyMergedProfiles(resA2.mergedProfiles)
        XCTAssertFalse(resA2.mergedMacros.contains(where: { $0.id == "custom.build" }))
        XCTAssertEqual(storeA.profile(id: p1.id)?.lastVersion, "1.2.3")
    }

    // MARK: - Explicit Zero-Secret Schema Invariant Assertions

    func testSerializedKVSPayloadContainsStrictlyAllowlistedNonSecretKeysOnly() throws {
        let profile = try ServerProfile(
            name: "Production Hub",
            urlString: "https://hub.example.com:8443",
            kind: .hub,
            lastVersion: "2.0.0",
            lastConnectedAt: Date()
        )
        let payload = ICloudSyncPayload(
            updatedAtEpochMs: 50_000,
            profiles: [try SyncedServerProfileRecord(profile: profile)],
            profileTombstones: [SyncTombstone(id: UUID().uuidString.lowercased(), deletedAtEpochMs: 49_000)],
            macros: [
                try SyncedTerminalMacroRecord(
                    id: "default.git-status",
                    label: "git status",
                    sequence: "git status",
                    sendEnter: true,
                    updatedAtEpochMs: 50_000
                ),
            ],
            macroTombstones: [SyncTombstone(id: "custom.old", deletedAtEpochMs: 48_000)]
        )

        let data = try ICloudSyncSchemaGuard.encodeAndValidate(payload)
        let jsonObject = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])

        // 1. Assert exact top-level key allowlist.
        XCTAssertEqual(Set(jsonObject.keys), ICloudSyncSchemaGuard.allowedRootKeys)

        // 2. Assert exact profile key allowlist (no cookies, tokens, lastConnectedAt, mTLS, etc.).
        let profiles = try XCTUnwrap(jsonObject["profiles"] as? [[String: Any]])
        XCTAssertEqual(profiles.count, 1)
        XCTAssertEqual(Set(profiles[0].keys), ICloudSyncSchemaGuard.allowedProfileKeys)

        // 3. Assert exact macro key allowlist.
        let macros = try XCTUnwrap(jsonObject["macros"] as? [[String: Any]])
        XCTAssertEqual(macros.count, 1)
        XCTAssertEqual(Set(macros[0].keys), ICloudSyncSchemaGuard.allowedMacroKeys)

        // 4. Assert exact tombstone key allowlist.
        let pTombs = try XCTUnwrap(jsonObject["profileTombstones"] as? [[String: Any]])
        XCTAssertEqual(Set(pTombs[0].keys), ICloudSyncSchemaGuard.allowedTombstoneKeys)

        // 5. Assert none of the forbidden secret/private categories appear anywhere in the JSON.
        let rawString = try XCTUnwrap(String(data: data, encoding: .utf8)).lowercased()
        for forbidden in [
            "cookie", "pocketagent_sid", "pocketagent_hub_sid", "sessionid",
            "token", "apns", "devicetoken", "mtls", "privatekey", "p12", "pfx",
            "passphrase", "spotlight", "transcript", "terminaloutput", "notebody",
            "offlinecapture", "lastconnectedat", "lastversion",
        ] {
            XCTAssertFalse(rawString.contains(forbidden), "Serialized KVS payload must never contain \"\(forbidden)\"")
        }
    }

    func testSchemaGuardRejectsAllForbiddenSecretKeysAndSecretValues() {
        let forbiddenInjections: [(String, String)] = [
            ("cookies field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"cookies":"pocketagent_sid=abc"}"#),
            ("sessionId field in profile", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","name":"Hub","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1,"sessionId":"sid-123"}],"profileTombstones":[],"macros":[],"macroTombstones":[]}"#),
            ("apnsToken field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"apnsToken":"deadbeef"}"#),
            ("mTLS p12 field in profile", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","name":"Hub","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1,"p12":"MII..."}],"profileTombstones":[],"macros":[],"macroTombstones":[]}"#),
            ("spotlight field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"spotlight":[]}"#),
            ("notes field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"notes":[]}"#),
            ("transcripts field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"transcripts":[]}"#),
            ("offlineCaptures field at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"offlineCaptures":[]}"#),
            ("Bearer token smuggled in profile name", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","name":"Bearer supersecret123456","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}"#),
            ("Cookie smuggled in macro sequence", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[{"id":"custom.leak","label":"Leak","sequence":"curl -H 'Cookie: pocketagent_sid=xyz123456'","sendEnter":true,"updatedAtEpochMs":1}],"macroTombstones":[]}"#),
            ("Hub token prefix smuggled in macro", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[{"id":"custom.tok","label":"Tok","sequence":"echo pah_1234567890abcdef","sendEnter":true,"updatedAtEpochMs":1}],"macroTombstones":[]}"#),
            ("Credentials in URL", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","name":"Bad","urlString":"https://user:pass@hub.example.com","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}"#),
            ("Query token in URL", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","name":"Bad","urlString":"https://hub.example.com?token=secret","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}"#),
            ("Unknown extra key at root", #"{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"unexpectedField":true}"#),
        ]

        for (label, json) in forbiddenInjections {
            XCTAssertThrowsError(
                try ICloudSyncSchemaGuard.decodeAndValidate(Data(json.utf8)),
                "Schema guard must reject: \(label)"
            )
        }
    }
}
