import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
@testable import PocketAgentUI
#endif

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

        // 2. Assert every serialized profile key is strictly within the non-secret allowlist
        //    (no cookies, tokens, lastConnectedAt, mTLS, etc.); optional color tags omit when nil.
        let profiles = try XCTUnwrap(jsonObject["profiles"] as? [[String: Any]])
        XCTAssertEqual(profiles.count, 1)
        let requiredProfileKeys: Set<String> = ["id", "name", "urlString", "kind", "updatedAtEpochMs"]
        XCTAssertEqual(Set(profiles[0].keys), requiredProfileKeys)
        XCTAssertTrue(Set(profiles[0].keys).isSubset(of: ICloudSyncSchemaGuard.allowedProfileKeys))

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

    // MARK: - Synced Profile Cleanup Diff, Same-URL ID Reconciliation & Unsent Data Preservation

    @MainActor
    func testApplyMergedProfilesReconcilesSameURLIDAsRenameAndRunsCleanupOnlyForTrueRemovalsAndOriginChanges() throws {
        @MainActor
        final class RecordingCleanupHandler: ServerProfileCleanupHandling {
            struct DeletedEvent: Equatable {
                let profileID: UUID
                let urlString: String
                let wasActive: Bool
                let remainingIDs: [UUID]
            }
            struct OriginChangedEvent: Equatable {
                let profileID: UUID
                let oldURL: String
                let newURL: String
                let wasActive: Bool
            }

            var deletedEvents: [DeletedEvent] = []
            var originChangedEvents: [OriginChangedEvent] = []
            let mtlsStore: InMemoryMTLSIdentityStore

            init(mtlsStore: InMemoryMTLSIdentityStore) {
                self.mtlsStore = mtlsStore
            }

            func handleServerDeleted(
                _ profile: ServerProfile,
                remainingProfiles: [ServerProfile],
                wasActive: Bool
            ) {
                deletedEvents.append(
                    DeletedEvent(
                        profileID: profile.id,
                        urlString: profile.urlString,
                        wasActive: wasActive,
                        remainingIDs: remainingProfiles.map(\.id)
                    )
                )
                mtlsStore.handleServerDeleted(profile)
            }

            func handleServerOriginChanged(
                previous: ServerProfile,
                updated: ServerProfile,
                remainingProfiles: [ServerProfile],
                wasActive: Bool
            ) {
                originChangedEvents.append(
                    OriginChangedEvent(
                        profileID: updated.id,
                        oldURL: previous.urlString,
                        newURL: updated.urlString,
                        wasActive: wasActive
                    )
                )
                mtlsStore.handleServerOriginChanged(
                    profileID: previous.id,
                    oldOrigin: previous.origin,
                    newOrigin: updated.origin
                )
            }
        }

        let mtlsStore = InMemoryMTLSIdentityStore()
        let recorder = RecordingCleanupHandler(mtlsStore: mtlsStore)
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        store.cleanupHandler = recorder

        // Seed 5 local profiles covering all 5 merge cases:
        // 1. pDeleted: truly removed remotely (active) -> delete cleanup runs
        // 2. pOriginChanged: same ID, normalized origin changed remotely -> origin-change cleanup runs
        // 3. pSameURLDifferentID: same exact URL, remote device had a different winning ID ->
        //    treated as RENAME keeping local ID with ZERO delete cleanup (preserves mTLS cert & state!)
        // 4. pPathOnlyEdit: same ID, same origin, path changed -> ZERO cleanup
        // 5. pRenamedOnly: same ID, same URL, display name changed -> ZERO cleanup
        let pDeleted = try store.add(
            name: "Deleted Hub",
            urlString: "https://deleted.example.com",
            kind: .hub,
            lastVersion: "1.0.0",
            select: true
        )
        let pOriginChanged = try store.add(
            name: "Migrated Server",
            urlString: "https://old-host.example.com",
            kind: .standalone,
            lastVersion: "2.0.0",
            select: false
        )
        let pSameURLDifferentID = try store.add(
            name: "Shared Hub (iPhone)",
            urlString: "https://shared.example.com",
            kind: .hub,
            lastVersion: "3.0.0",
            select: false
        )
        let pPathOnlyEdit = try store.add(
            name: "Path Server",
            urlString: "https://path.example.com",
            kind: .standalone,
            lastVersion: "3.5.0",
            select: false
        )
        let pRenamedOnly = try store.add(
            name: "Renamed Server",
            urlString: "https://keep.example.com",
            kind: .standalone,
            lastVersion: "4.0.0",
            select: false
        )
        XCTAssertTrue(store.select(id: pDeleted.id))

        for profile in store.profiles {
            if let origin = profile.origin {
                mtlsStore.register(profileID: profile.id, origin: origin)
            }
        }

        let remoteWinningID = UUID()
        let mergedIncoming: [ServerProfile] = [
            try ServerProfile(
                id: pOriginChanged.id,
                name: "Migrated Server",
                urlString: "https://new-host.example.com",
                kind: .standalone,
                updatedAtEpochMs: 20_000
            ),
            try ServerProfile(
                id: remoteWinningID,
                name: "Shared Hub (iPad)",
                urlString: "https://shared.example.com",
                kind: .hub,
                updatedAtEpochMs: 20_000
            ),
            try ServerProfile(
                id: pPathOnlyEdit.id,
                name: "Path Server",
                urlString: "https://path.example.com/pocketagent",
                kind: .standalone,
                updatedAtEpochMs: 20_000
            ),
            try ServerProfile(
                id: pRenamedOnly.id,
                name: "Renamed Server v2",
                urlString: "https://keep.example.com",
                kind: .standalone,
                updatedAtEpochMs: 20_000
            ),
        ]

        let diff = store.applyMergedProfiles(mergedIncoming)
        XCTAssertTrue(diff.hasLifecycleChanges)

        // 1. ONLY the truly removed profile (`pDeleted`) triggers delete cleanup.
        XCTAssertEqual(recorder.deletedEvents.map(\.profileID), [pDeleted.id])
        XCTAssertTrue(recorder.deletedEvents[0].wasActive)
        XCTAssertFalse(mtlsStore.hasIdentity(forProfileID: pDeleted.id))

        // 2. ONLY the real origin-changed profile (`pOriginChanged`) triggers origin-change cleanup.
        XCTAssertEqual(recorder.originChangedEvents.count, 1)
        XCTAssertEqual(recorder.originChangedEvents[0].profileID, pOriginChanged.id)
        XCTAssertEqual(recorder.originChangedEvents[0].oldURL, "https://old-host.example.com")
        XCTAssertEqual(recorder.originChangedEvents[0].newURL, "https://new-host.example.com")
        XCTAssertFalse(mtlsStore.hasIdentity(forProfileID: pOriginChanged.id))
        XCTAssertNil(
            store.profile(id: pOriginChanged.id)?.lastVersion,
            "Device-local lastVersion from old origin must not carry over to a different origin"
        )

        // 3. Same-URL different-ID merge (`pSameURLDifferentID`) keeps local ID, applies
        //    remote label rename, runs ZERO delete cleanup, and preserves mTLS identity & local metadata!
        XCTAssertEqual(diff.reboundProfiles, [
            ServerProfileIDRebinding(
                localID: pSameURLDifferentID.id,
                remoteID: remoteWinningID,
                urlString: "https://shared.example.com"
            ),
        ])
        XCTAssertNotNil(store.profile(id: pSameURLDifferentID.id))
        XCTAssertNil(store.profile(id: remoteWinningID))
        XCTAssertEqual(store.profile(id: pSameURLDifferentID.id)?.name, "Shared Hub (iPad)")
        XCTAssertEqual(store.profile(id: pSameURLDifferentID.id)?.lastVersion, "3.0.0")
        XCTAssertTrue(
            mtlsStore.hasIdentity(forProfileID: pSameURLDifferentID.id),
            "Same-URL iCloud ID reconciliation must NEVER revoke the user's mTLS certificate"
        )

        // 4. Same-origin path-only edit triggers ZERO cleanup and keeps mTLS cert & local metadata.
        XCTAssertTrue(mtlsStore.hasIdentity(forProfileID: pPathOnlyEdit.id))
        XCTAssertEqual(store.profile(id: pPathOnlyEdit.id)?.urlString, "https://path.example.com/pocketagent")
        XCTAssertEqual(store.profile(id: pPathOnlyEdit.id)?.lastVersion, "3.5.0")

        // 5. Display-name-only rename triggers ZERO cleanup and keeps mTLS cert & local metadata.
        XCTAssertTrue(mtlsStore.hasIdentity(forProfileID: pRenamedOnly.id))
        XCTAssertEqual(store.profile(id: pRenamedOnly.id)?.name, "Renamed Server v2")
        XCTAssertEqual(store.profile(id: pRenamedOnly.id)?.lastVersion, "4.0.0")
    }

    @MainActor
    func testTwoDeviceEnablingICloudOnSameServerKeepsLocalIDAndStillPropagatesLaterEditsAndDeletes() throws {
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

        @MainActor
        final class CountingCleanup: ServerProfileCleanupHandling {
            var deletedIDs: [UUID] = []
            var originChangedIDs: [UUID] = []
            func handleServerDeleted(_ profile: ServerProfile, remainingProfiles: [ServerProfile], wasActive: Bool) {
                deletedIDs.append(profile.id)
            }
            func handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile, remainingProfiles: [ServerProfile], wasActive: Bool) {
                originChangedIDs.append(updated.id)
            }
        }

        let cleanupA = CountingCleanup()
        let storeA = ServerStore(persistence: InMemoryServerStorePersistence())
        storeA.cleanupHandler = cleanupA
        let storeB = ServerStore(persistence: InMemoryServerStorePersistence())

        // Both devices independently added the same server BEFORE turning on iCloud sync.
        let localA = try storeA.add(name: "Hub (iPhone)", urlString: "https://hub.example.com", kind: .hub, lastVersion: "1.5.0")
        let localB = try storeB.add(name: "Hub (iPad)", urlString: "https://hub.example.com", kind: .hub, lastVersion: "1.5.0")
        XCTAssertNotEqual(localA.id, localB.id)

        // Advance wall clock past both add() timestamps so Device B's update is
        // strictly newer in millisecond LWW even on fast CPUs (PA-417).
        let minTimestamp1 = max(localA.updatedAtEpochMs, localB.updatedAtEpochMs)
        while Int64(Date().timeIntervalSince1970 * 1000) <= minTimestamp1 {
            Thread.sleep(forTimeInterval: 0.001)
        }

        // Device B has a newer timestamp and pushes first.
        let updatedB1 = try storeB.update(id: localB.id, name: "Hub Primary", urlString: "https://hub.example.com", kind: .hub)
        _ = try engineB.sync(localProfiles: storeB.profiles, localMacros: [], isLocked: false, nowEpochMs: 10_000)

        // Device A enables iCloud sync and merges:
        // MUST keep localA.id, adopt name "Hub Primary", and run ZERO delete cleanup!
        let syncA1 = try engineA.sync(localProfiles: storeA.profiles, localMacros: [], isLocked: false, nowEpochMs: 11_000)
        let diffA1 = storeA.applyMergedProfiles(syncA1.mergedProfiles)
        XCTAssertTrue(cleanupA.deletedIDs.isEmpty)
        XCTAssertTrue(cleanupA.originChangedIDs.isEmpty)
        XCTAssertFalse(diffA1.hasLifecycleChanges)
        XCTAssertEqual(storeA.profiles.map(\.id), [localA.id])
        XCTAssertEqual(storeA.profile(id: localA.id)?.name, "Hub Primary")
        XCTAssertEqual(storeA.profile(id: localA.id)?.lastVersion, "1.5.0")

        while Int64(Date().timeIntervalSince1970 * 1000) <= updatedB1.updatedAtEpochMs {
            Thread.sleep(forTimeInterval: 0.001)
        }

        // Device B later edits the server's URL to a new origin and pushes.
        _ = try storeB.update(id: localB.id, name: "Hub Primary", urlString: "https://hub-v2.example.com", kind: .hub)
        _ = try engineB.sync(localProfiles: storeB.profiles, localMacros: [], isLocked: false, nowEpochMs: 20_000)

        // Device A syncs: canonical alias maps remote localB.id back to localA.id ->
        // detected as origin change on localA.id (NOT delete + add)!
        let syncA2 = try engineA.sync(localProfiles: storeA.profiles, localMacros: [], isLocked: false, nowEpochMs: 21_000)
        storeA.applyMergedProfiles(syncA2.mergedProfiles)
        XCTAssertTrue(cleanupA.deletedIDs.isEmpty)
        XCTAssertEqual(cleanupA.originChangedIDs, [localA.id])
        XCTAssertEqual(storeA.profile(id: localA.id)?.urlString, "https://hub-v2.example.com")

        // Device B later deletes the server -> tombstone propagates to Device A as a true removal!
        let deletedAt = Int64(Date().timeIntervalSince1970 * 1000) + 60_000
        storeB.delete(id: localB.id)
        engineB.recordProfileDeleted(id: localB.id, atEpochMs: deletedAt)
        _ = try engineB.sync(localProfiles: storeB.profiles, localMacros: [], isLocked: false, nowEpochMs: deletedAt + 1_000)

        let syncA3 = try engineA.sync(localProfiles: storeA.profiles, localMacros: [], isLocked: false, nowEpochMs: deletedAt + 2_000)
        storeA.applyMergedProfiles(syncA3.mergedProfiles)
        XCTAssertEqual(cleanupA.deletedIDs, [localA.id])
        XCTAssertTrue(storeA.profiles.isEmpty)
    }

    func testServerLifecycleCleanupPolicyNeverSilentlyDeletesUnsentUserData() throws {
        let base = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com:8443")
        let renamed = try ServerProfile(id: base.id, name: "Renamed Hub", urlString: "https://hub.example.com:8443")
        let pathEdited = try ServerProfile(id: base.id, name: "Home Hub", urlString: "https://hub.example.com:8443/subpath")
        let hostChanged = try ServerProfile(id: base.id, name: "Home Hub", urlString: "https://other.example.com:8443")
        let portChanged = try ServerProfile(id: base.id, name: "Home Hub", urlString: "https://hub.example.com:9443")
        let downgraded = try ServerProfile(id: base.id, name: "Home Hub", urlString: "http://hub.example.com:8443")

        // Label rename and path-only edits share the same origin -> revoke and discard NOTHING.
        for sameOriginProfile in [renamed, pathEdited] {
            XCTAssertEqual(
                ServerLifecycleCleanupPolicy.classifyEdit(previous: base, updated: sameOriginProfile),
                .sameOriginMetadataOrPathEdit
            )
            let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: base, updated: sameOriginProfile)
            XCTAssertFalse(plan.hasAnyAction)
            XCTAssertFalse(plan.revokeMTLSIdentity)
            XCTAssertFalse(plan.clearMirroredCookies)
            XCTAssertFalse(plan.unregisterPushAndLiveActivities)
            XCTAssertFalse(plan.clearReadOnlyCaches)
            XCTAssertFalse(plan.silentlyDeleteUnsentCaptures)
            XCTAssertFalse(plan.silentlyDeleteMeetingRecordings)
            XCTAssertFalse(plan.silentlyDeleteUnsentStudyUpdates)
            XCTAssertFalse(plan.detachUnsentDataToPreviousOrigin)
        }

        // Real origin changes (host, port, scheme) and true deletions revoke credentials/caches
        // while NEVER silently deleting unsent captures, meeting recordings, or study updates.
        for originChangedProfile in [hostChanged, portChanged, downgraded] {
            XCTAssertEqual(
                ServerLifecycleCleanupPolicy.classifyEdit(previous: base, updated: originChangedProfile),
                .originChanged
            )
            let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: base, updated: originChangedProfile)
            XCTAssertTrue(plan.revokeMTLSIdentity)
            XCTAssertTrue(plan.clearMirroredCookies)
            XCTAssertTrue(plan.unregisterPushAndLiveActivities)
            XCTAssertTrue(plan.clearReadOnlyCaches)
            XCTAssertFalse(plan.silentlyDeleteUnsentCaptures)
            XCTAssertFalse(plan.silentlyDeleteMeetingRecordings)
            XCTAssertFalse(plan.silentlyDeleteUnsentStudyUpdates)
            XCTAssertTrue(plan.detachUnsentDataToPreviousOrigin)
        }

        let deletePlan = ServerLifecycleCleanupPolicy.plan(for: .deleted)
        XCTAssertTrue(deletePlan.revokeMTLSIdentity)
        XCTAssertTrue(deletePlan.clearMirroredCookies)
        XCTAssertTrue(deletePlan.unregisterPushAndLiveActivities)
        XCTAssertTrue(deletePlan.clearReadOnlyCaches)
        XCTAssertFalse(deletePlan.silentlyDeleteUnsentCaptures)
        XCTAssertFalse(deletePlan.silentlyDeleteMeetingRecordings)
        XCTAssertFalse(deletePlan.silentlyDeleteUnsentStudyUpdates)
        XCTAssertTrue(deletePlan.detachUnsentDataToPreviousOrigin)
    }

    func testOriginChangeAndDeletionDetachUnsentCapturesRecordingsAndStudyUpdatesWithoutDeletionOrCrossOriginLeak() async throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa365-unsent-preserve-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let oldProfile = try ServerProfile(name: "Old Hub", urlString: "https://old.example.com")
        let newProfile = try ServerProfile(id: oldProfile.id, name: "Old Hub", urlString: "https://new.example.com")

        // 1. Seed queued offline capture.
        let captureStore = OfflineCaptureQueueStore(paths: AppGroupPaths(rootURL: tempRoot.appendingPathComponent("group", isDirectory: true)))
        let enqueued = captureStore.enqueue(
            CaptureDraft(
                profileID: oldProfile.id,
                vaultID: "vault-1",
                destination: .dailyNote,
                text: "Important unsent note",
                originSerialized: oldProfile.origin?.serialized,
                serverLabel: oldProfile.name
            )
        )
        guard case .enqueued(let captureItem) = enqueued else {
            return XCTFail("Expected capture enqueue")
        }

        // 2. Seed BOTH a finalized pending meeting recording AND an active in-progress recording.
        let meetingStore = MeetingRecorderStore(
            stagingDirectoryURL: tempRoot.appendingPathComponent("meetings", isDirectory: true)
        )
        let pendingBegun = try meetingStore.beginSession(
            profileID: oldProfile.id,
            vaultID: "vault-1",
            title: "Design Review",
            originSerialized: oldProfile.origin?.serialized,
            serverLabel: oldProfile.name,
            isLocked: false
        )
        try Data(repeating: 0x55, count: 1024).write(to: pendingBegun.fileURL)
        _ = try meetingStore.stopSession(
            sessionID: pendingBegun.session.id,
            activeChunkID: pendingBegun.chunk.id,
            elapsedChunkSeconds: 12
        )

        let activeBegun = try meetingStore.beginSession(
            profileID: oldProfile.id,
            vaultID: "vault-1",
            title: "Live Lecture",
            originSerialized: oldProfile.origin?.serialized,
            serverLabel: oldProfile.name,
            isLocked: false
        )
        try Data(repeating: 0x66, count: 2048).write(to: activeBegun.fileURL)

        // 3. Seed unsent Knowledge Studio study mastery update.
        let studyQueue = OfflineStudySyncQueue(
            rootDirectoryURL: tempRoot.appendingPathComponent("study-queue", isDirectory: true)
        )
        _ = studyQueue.enqueue(
            serverId: oldProfile.id.uuidString.lowercased(),
            vaultId: "vault-1",
            path: "notes/lesson.md",
            noteTitle: "Lesson 1",
            mastery: 3,
            originSerialized: oldProfile.origin?.serialized,
            serverLabel: oldProfile.name
        )

        // Execute origin-change detachment (as invoked by local edit or iCloud merge).
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: oldProfile,
            mutation: .originChanged
        )
        XCTAssertTrue(reason.contains("Old Hub"))
        XCTAssertTrue(reason.contains("https://old.example.com"))

        XCTAssertEqual(
            captureStore.detachItemsFromServer(
                forProfileID: oldProfile.id,
                previousProfileName: oldProfile.name,
                previousOrigin: oldProfile.origin,
                reason: reason
            ),
            1
        )
        XCTAssertEqual(
            meetingStore.detachSessionsFromServer(
                forProfileID: oldProfile.id,
                previousProfileName: oldProfile.name,
                previousOrigin: oldProfile.origin,
                reason: reason
            ),
            2
        )
        XCTAssertEqual(
            studyQueue.detachItemsFromServer(
                serverID: oldProfile.id.uuidString.lowercased(),
                previousProfileName: oldProfile.name,
                previousOrigin: oldProfile.origin,
                reason: reason
            ),
            1
        )

        // Verify captures: preserved, detached, NEVER flushed to `newProfile`.
        XCTAssertEqual(captureStore.allItems().count, 1)
        XCTAssertEqual(captureStore.detachedItems().map(\.id), [captureItem.id])
        XCTAssertTrue(captureStore.dueItems(forProfileID: newProfile.id).isEmpty)
        XCTAssertEqual(captureStore.scopedCounts(forActiveProfileID: newProfile.id).detachedCount, 1)

        final class NeverDeliverCaptureTransport: CaptureTransport, @unchecked Sendable {
            var deliveredCount = 0
            func deliver(item: QueuedCaptureItem, profile: ServerProfile, store: OfflineCaptureQueueStore) async -> CaptureDeliveryResult {
                deliveredCount += 1
                return .succeeded
            }
        }
        let captureTransport = NeverDeliverCaptureTransport()
        let flushReport = await CaptureQueueFlusher(store: captureStore, transport: captureTransport).flush(for: newProfile)
        XCTAssertEqual(flushReport.attempted, 0)
        XCTAssertEqual(captureTransport.deliveredCount, 0)

        // Verify meeting recordings: BOTH pending and active audio files remain intact on disk,
        // active recording was NOT aborted, and upload to `newProfile` is strictly refused!
        XCTAssertTrue(FileManager.default.fileExists(atPath: pendingBegun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: activeBegun.fileURL.path))
        XCTAssertEqual(meetingStore.activeSession()?.id, activeBegun.session.id)
        XCTAssertEqual(meetingStore.detachedSessions().map(\.id), [pendingBegun.session.id])
        XCTAssertTrue(meetingStore.pendingUploadSessions(forProfileID: newProfile.id, origin: newProfile.origin).isEmpty)

        struct DummyCookieProvider: SessionCookieProvider {
            func cookieHeader(for url: URL) async -> String? { "pocketagent_sid=test" }
        }
        struct UnusedTransport: HeadlessHTTPTransport {
            func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
                XCTFail("Upload must never hit network for a detached/origin-mismatched recording")
                throw URLError(.cancelled)
            }
            func streamSSE(
                for request: URLRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: @Sendable (String) -> Bool
            ) async throws -> HTTPURLResponse {
                XCTFail("Upload must never stream SSE for a detached/origin-mismatched recording")
                throw URLError(.cancelled)
            }
        }
        struct UnusedTranscoder: MeetingAudioTranscoder {
            func decodeToPCM16Mono16kHz(fileURL: URL) async throws -> (pcmData: Data, durationMs: Int) {
                XCTFail("Transcoder must never run for a detached/origin-mismatched recording")
                return (Data(), 0)
            }
        }
        let uploader = MeetingRecorderUploader(
            store: meetingStore,
            transport: UnusedTransport(),
            cookieProvider: DummyCookieProvider(),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: UnusedTranscoder()
        )
        do {
            _ = try await uploader.upload(sessionID: pendingBegun.session.id, profile: newProfile)
            XCTFail("Expected serverProfileMismatch for detached recording")
        } catch {
            XCTAssertEqual(error as? MeetingRecorderError, .serverProfileMismatch)
        }

        // Verify study updates: preserved, detached, NEVER flushed to `newProfile`.
        XCTAssertEqual(studyQueue.detachedItems().count, 1)
        XCTAssertTrue(studyQueue.allItems(forServerID: newProfile.id.uuidString.lowercased()).isEmpty)

        final class NeverSyncStudyTransport: StudyMasteryTransport, @unchecked Sendable {
            var syncedCount = 0
            func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
                syncedCount += 1
                return .succeeded(newVersion: "v2", mastery: update.mastery, lastReviewed: nil, nextReview: nil)
            }
        }
        let studyTransport = NeverSyncStudyTransport()
        let studyFlush = await studyQueue.flush(for: newProfile, transport: studyTransport)
        XCTAssertEqual(studyFlush.attempted, 0)
        XCTAssertEqual(studyTransport.syncedCount, 0)

        // Explicit user discard removes detached items cleanly.
        captureStore.discardDetachedItems()
        XCTAssertTrue(captureStore.detachedItems().isEmpty)
        XCTAssertTrue(meetingStore.discardSession(id: pendingBegun.session.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: pendingBegun.fileURL.path))
        studyQueue.discardDetachedItems()
        XCTAssertTrue(studyQueue.detachedItems().isEmpty)
    }

    // MARK: - Round 3: Detached Items Survive Logout, Toggle-Off & Active-Server Bulk Clear

    @MainActor
    func testLogoutAndOfflineCacheToggleOffPreserveDetachedStudyUpdatesUntilExplicitDiscard() throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa365-round3-study-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let oldProfile = try ServerProfile(name: "Old Hub", urlString: "https://old.example.com")
        let newProfile = try ServerProfile(id: oldProfile.id, name: "Old Hub", urlString: "https://new.example.com")
        let otherProfile = try ServerProfile(name: "Other Server", urlString: "https://other.example.com")

        let serverA = oldProfile.id.uuidString.lowercased()
        let serverB = otherProfile.id.uuidString.lowercased()

        // 1. Core `OfflineStudySyncQueue` check (runs on both iOS and macOS).
        let studyQueue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot.appendingPathComponent("core-study", isDirectory: true))
        let detachedItem = try XCTUnwrap(
            studyQueue.enqueue(
                serverId: serverA,
                vaultId: "vault-1",
                path: "notes/detached-lesson.md",
                noteTitle: "Detached Lesson",
                mastery: 4,
                originSerialized: oldProfile.origin?.serialized,
                serverLabel: oldProfile.name
            )
        )
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(previousProfile: oldProfile, mutation: .originChanged)
        XCTAssertEqual(
            studyQueue.detachItemsFromServer(
                serverID: serverA,
                previousProfileName: oldProfile.name,
                previousOrigin: oldProfile.origin,
                reason: reason
            ),
            1
        )
        // Also enqueue a fresh active update for the same profile ID (new origin) and another server.
        _ = try XCTUnwrap(
            studyQueue.enqueue(
                serverId: serverA,
                vaultId: "vault-1",
                path: "notes/new-origin-lesson.md",
                noteTitle: "New Origin Lesson",
                mastery: 2,
                originSerialized: newProfile.origin?.serialized,
                serverLabel: newProfile.name
            )
        )
        _ = try XCTUnwrap(
            studyQueue.enqueue(
                serverId: serverB,
                vaultId: "vault-2",
                path: "notes/other-lesson.md",
                noteTitle: "Other Lesson",
                mastery: 1,
                originSerialized: otherProfile.origin?.serialized,
                serverLabel: otherProfile.name
            )
        )

        // Logout (`wipeServer`) removes active items for serverA, NOT detached items!
        studyQueue.wipeServer(serverID: serverA)
        XCTAssertTrue(studyQueue.allItems(forServerID: serverA).isEmpty)
        XCTAssertEqual(studyQueue.detachedItems().map(\.id), [detachedItem.id])
        XCTAssertEqual(studyQueue.allItems(forServerID: serverB).count, 1)

        // Turning offline cache OFF (`wipeAll`) removes active items across all servers, NOT detached items!
        studyQueue.wipeAll()
        XCTAssertTrue(studyQueue.allItems(forServerID: serverB).isEmpty)
        XCTAssertEqual(studyQueue.detachedItems().map(\.id), [detachedItem.id])

        // Explicit confirmed discard removes detached items.
        studyQueue.discardDetachedItems()
        XCTAssertTrue(studyQueue.detachedItems().isEmpty)

        // 2. End-to-end `OfflineNotesStore` lifecycle check on iOS:
        //    detach on origin change -> immediate `handleLogout` -> `setEnabled(false)` -> explicit discard.
        #if canImport(UIKit)
        let (defaults, suite) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let uiCache = OfflineNotesCache(
            rootDirectoryURL: tempRoot.appendingPathComponent("ui-cache", isDirectory: true),
            defaults: defaults
        )
        let uiQueue = OfflineStudySyncQueue(
            rootDirectoryURL: tempRoot.appendingPathComponent("ui-study", isDirectory: true)
        )
        let notesStore = OfflineNotesStore(cache: uiCache, studyQueue: uiQueue)
        notesStore.setEnabled(true, activeProfile: oldProfile, isLocked: false)
        _ = uiQueue.enqueue(
            serverId: serverA,
            vaultId: "vault-1",
            path: "notes/ui-lesson.md",
            noteTitle: "UI Lesson",
            mastery: 3,
            originSerialized: oldProfile.origin?.serialized,
            serverLabel: oldProfile.name
        )

        // Origin change detaches the study update.
        notesStore.handleServerOriginChanged(previous: oldProfile, updated: newProfile)
        XCTAssertEqual(notesStore.detachedStudyUpdates.count, 1)

        // New origin isn't signed in yet -> WebView emits `setAuthenticated(false)` -> `handleLogout`.
        notesStore.handleLogout(for: newProfile)
        XCTAssertEqual(
            notesStore.detachedStudyUpdates.count,
            1,
            "Signing out right after a URL origin change must NOT wipe detached study updates"
        )
        XCTAssertEqual(uiQueue.detachedItems().count, 1)

        // Turning "Cache Recent Notes Offline" OFF must also preserve detached study updates.
        notesStore.setEnabled(false, activeProfile: newProfile, isLocked: false)
        XCTAssertEqual(
            notesStore.detachedStudyUpdates.count,
            1,
            "Toggling offline notes cache OFF must NOT wipe detached study updates"
        )
        XCTAssertEqual(uiQueue.detachedItems().count, 1)

        // Only explicit discard removes them.
        notesStore.discardDetachedStudyUpdates()
        XCTAssertTrue(notesStore.detachedStudyUpdates.isEmpty)
        XCTAssertTrue(uiQueue.detachedItems().isEmpty)
        #endif
    }

    func testCaptureQueueRemoveAllForProfilePreservesDetachedCapturesAndAttachments() throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa365-round3-capture-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let oldProfile = try ServerProfile(name: "Old Hub", urlString: "https://old.example.com")
        let newProfile = try ServerProfile(id: oldProfile.id, name: "Old Hub", urlString: "https://new.example.com")
        let captureStore = OfflineCaptureQueueStore(
            paths: AppGroupPaths(rootURL: tempRoot.appendingPathComponent("group", isDirectory: true))
        )

        // 1. Enqueue capture with attachment on old origin, then detach it on origin change.
        let detachedEnqueue = captureStore.enqueue(
            CaptureDraft(
                profileID: oldProfile.id,
                vaultID: "vault-1",
                destination: .dailyNote,
                text: "Preserved old capture",
                attachments: [
                    CaptureAttachmentPayload(
                        fileName: "old-photo.jpg",
                        mimeType: "image/jpeg",
                        data: Data(repeating: 0x11, count: 256)
                    ),
                ],
                originSerialized: oldProfile.origin?.serialized,
                serverLabel: oldProfile.name
            )
        )
        guard case .enqueued(let detachedItem) = detachedEnqueue else {
            return XCTFail("Expected detached capture enqueue")
        }
        let detachedAttachmentURL = captureStore.attachmentURL(for: try XCTUnwrap(detachedItem.attachments.first))
        XCTAssertTrue(FileManager.default.fileExists(atPath: detachedAttachmentURL.path))

        let detachReason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: oldProfile,
            mutation: .originChanged
        )
        XCTAssertEqual(
            captureStore.detachItemsFromServer(
                forProfileID: oldProfile.id,
                previousProfileName: oldProfile.name,
                previousOrigin: oldProfile.origin,
                reason: detachReason
            ),
            1
        )

        // 2. Enqueue a new active capture with attachment for the SAME profile ID (new origin).
        let activeEnqueue = captureStore.enqueue(
            CaptureDraft(
                profileID: newProfile.id,
                vaultID: "vault-1",
                destination: .dailyNote,
                text: "Active new-origin capture",
                attachments: [
                    CaptureAttachmentPayload(
                        fileName: "new-photo.jpg",
                        mimeType: "image/jpeg",
                        data: Data(repeating: 0x22, count: 256)
                    ),
                ],
                originSerialized: newProfile.origin?.serialized,
                serverLabel: newProfile.name
            )
        )
        guard case .enqueued(let activeItem) = activeEnqueue else {
            return XCTFail("Expected active capture enqueue")
        }
        let activeAttachmentURL = captureStore.attachmentURL(for: try XCTUnwrap(activeItem.attachments.first))
        XCTAssertTrue(FileManager.default.fileExists(atPath: activeAttachmentURL.path))

        // 3. Diagnostics "Discard All Captures for Active Server" (`removeAll(forProfileID:)`)
        //    must delete ONLY the active capture and its attachment, preserving the detached
        //    capture AND its attachment file intact!
        captureStore.removeAll(forProfileID: newProfile.id)
        XCTAssertTrue(captureStore.items(forProfileID: newProfile.id).isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: activeAttachmentURL.path))

        XCTAssertEqual(captureStore.detachedItems().map(\.id), [detachedItem.id])
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: detachedAttachmentURL.path),
            "Detached capture attachment file must survive active-server removeAll(forProfileID:)"
        )

        // Orphan pruning must also recognize the detached item's attachment as still referenced.
        XCTAssertEqual(captureStore.pruneOrphanedAttachmentFiles(gracePeriodSeconds: 0), 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: detachedAttachmentURL.path))

        // 4. Explicit confirmed discard removes the detached capture and its attachment file.
        captureStore.discardDetachedItems()
        XCTAssertTrue(captureStore.detachedItems().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: detachedAttachmentURL.path))
    }

    // MARK: - Macro Ordering, Reset Tombstones & Unified Secret Filter (PA-365 Round 1)

    @MainActor
    func testMacroSyncPreservesDragReorderAndMergesContentIndependently() throws {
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

        var clockA: Int64 = 1_000
        let macrosA = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: {
            clockA += 100
            return clockA
        })
        var clockB: Int64 = 1_000
        let macrosB = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: {
            clockB += 100
            return clockB
        })

        // Device A adds `custom.zzz` and drags it to index 0 (ahead of `default.git-status`).
        let added = try macrosA.add(label: "ZZZ First", sequence: "echo zzz", sendEnter: true, id: "custom.zzz")
        macrosA.move(fromOffsets: IndexSet(integer: macrosA.macros.count - 1), toOffset: 0)
        // Also move `default.ctrl-c` to index 1.
        if let ctrlCIdx = macrosA.macros.firstIndex(where: { $0.id == "default.ctrl-c" }) {
            macrosA.move(fromOffsets: IndexSet(integer: ctrlCIdx), toOffset: 1)
        }
        let expectedOrder = macrosA.macros.map(\.id)
        XCTAssertEqual(expectedOrder.first, added.id)
        XCTAssertEqual(expectedOrder[1], "default.ctrl-c")

        // Meanwhile Device B edits `default.git-status` label at t=1100 (without reordering).
        _ = try macrosB.update(
            id: "default.git-status",
            label: "git st",
            sequence: "git status -sb",
            sendEnter: true
        )

        // Device A pushes its drag order; Device B syncs.
        _ = try engineA.sync(localProfiles: [], localMacros: macrosA.macros, isLocked: false, nowEpochMs: 2_000)
        let resB = try engineB.sync(localProfiles: [], localMacros: macrosB.macros, isLocked: false, nowEpochMs: 2_100)
        let resA = try engineA.sync(localProfiles: [], localMacros: macrosA.macros, isLocked: false, nowEpochMs: 2_200)

        // Both devices converge to the exact same drag order AND keep Device B's content edit!
        XCTAssertEqual(resB.mergedMacros.map(\.id), expectedOrder)
        XCTAssertEqual(resA.mergedMacros.map(\.id), expectedOrder)
        let mergedGitStatus = try XCTUnwrap(resA.mergedMacros.first { $0.id == "default.git-status" })
        XCTAssertEqual(mergedGitStatus.label, "git st")
        XCTAssertEqual(mergedGitStatus.sequence, "git status -sb")

        // Commutativity check at the merger level.
        let localPayload = ICloudSyncPayload(
            updatedAtEpochMs: 2_000,
            macros: try macrosA.macros.map { try SyncedTerminalMacroRecord(macro: $0) }
        )
        let remotePayload = ICloudSyncPayload(
            updatedAtEpochMs: 2_000,
            macros: try macrosB.macros.map { try SyncedTerminalMacroRecord(macro: $0) }
        )
        let ab = ICloudSyncMerger.merge(local: localPayload, remote: remotePayload, nowEpochMs: 3_000)
        let ba = ICloudSyncMerger.merge(local: remotePayload, remote: localPayload, nowEpochMs: 3_000)
        XCTAssertEqual(ab, ba)
    }

    @MainActor
    func testResetToDefaultsRecordsTombstonesSoCustomMacrosDoNotResurrectFromICloud() throws {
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

        var clockA: Int64 = 5_000
        let macrosA = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: {
            clockA += 100
            return clockA
        })
        var clockB: Int64 = 10_000
        let macrosB = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence(), nowProvider: {
            clockB += 100
            return clockB
        })
        macrosB.onMacrosDeleted = { ids, deletedAt in
            engineB.recordMacrosDeleted(ids: ids, atEpochMs: deletedAt)
        }

        // Device A adds two custom macros and deletes one default macro (`default.tmux-ls`).
        _ = try macrosA.add(label: "Deploy", sequence: "pnpm build", sendEnter: true, id: "custom.deploy")
        _ = try macrosA.add(label: "Logs", sequence: "tail -f app.log", sendEnter: true, id: "custom.logs")
        macrosA.delete(id: "default.tmux-ls")
        engineA.recordMacroDeleted(id: "default.tmux-ls", atEpochMs: 5_500)

        // Device A pushes; Device B pulls.
        _ = try engineA.sync(localProfiles: [], localMacros: macrosA.macros, isLocked: false, nowEpochMs: 6_000)
        let pullB = try engineB.sync(localProfiles: [], localMacros: macrosB.macros, isLocked: false, nowEpochMs: 6_100)
        try macrosB.importSnapshot(
            TerminalMacroCatalogSnapshot(updatedAtEpochMs: 6_100, macros: pullB.mergedMacros)
        )
        XCTAssertTrue(macrosB.macros.contains(where: { $0.id == "custom.deploy" }))
        XCTAssertTrue(macrosB.macros.contains(where: { $0.id == "custom.logs" }))
        XCTAssertFalse(macrosB.macros.contains(where: { $0.id == "default.tmux-ls" }))

        // Device B taps "Reset to Default Macros" at t=10_100 -> must record tombstones for custom macros
        // AND stamp the restored defaults with t=10_100 so `default.tmux-ls` is restored!
        macrosB.resetToDefaults()
        let recordedTombstones = Set(engineB.loadTombstones().macroTombstones.map(\.id))
        XCTAssertTrue(recordedTombstones.contains("custom.deploy"))
        XCTAssertTrue(recordedTombstones.contains("custom.logs"))

        // Device B pushes, then Device A syncs -> custom macros MUST NOT resurrect; all 5 defaults present in default order.
        let syncB = try engineB.sync(localProfiles: [], localMacros: macrosB.macros, isLocked: false, nowEpochMs: 11_000)
        let syncA = try engineA.sync(localProfiles: [], localMacros: macrosA.macros, isLocked: false, nowEpochMs: 11_100)

        let expectedDefaultIDs = TerminalMacroStore.defaultMacros.map(\.id)
        XCTAssertEqual(syncB.mergedMacros.map(\.id), expectedDefaultIDs)
        XCTAssertEqual(syncA.mergedMacros.map(\.id), expectedDefaultIDs)
    }

    @MainActor
    func testLocalValidationAndSyncSecretFilterAreConsistentAndNeverSilentlyDropLocalMacros() throws {
        // 1. Parity matrix: local `TerminalMacroStore.add` and `SyncedTerminalMacroRecord`
        //    must make the exact same accept/reject decision for every input.
        let cases: [(sequence: String, shouldReject: Bool)] = [
            ("curl -H 'Cookie: session=abc' https://example.com", true),
            ("curl -H 'Set-Cookie: sid=123' https://example.com", true),
            ("echo pocketagent_sid=deadbeef", true),
            ("echo pocketagent_hub_sid=deadbeef", true),
            ("curl -H 'Authorization: Basic dXNlcjpwYXNz' https://example.com", true),
            ("curl -H 'Authorization: Bearer tok123' https://example.com", true),
            ("echo pah_1234567890abcdef", true),
            ("git status -sb", false),
            ("curl -I https://example.com/health", false),
            ("tmux list-sessions", false),
        ]

        let store = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence())
        for (idx, item) in cases.enumerated() {
            let localAccepted: Bool
            do {
                _ = try store.add(label: "Case \(idx)", sequence: item.sequence, sendEnter: true, id: "custom.case-\(idx)")
                localAccepted = true
            } catch TerminalMacroValidationError.secretLikeContent {
                localAccepted = false
            }

            let syncAccepted: Bool
            do {
                _ = try SyncedTerminalMacroRecord(
                    id: "custom.case-\(idx)",
                    label: "Case \(idx)",
                    sequence: item.sequence,
                    sendEnter: true,
                    updatedAtEpochMs: 1_000
                )
                syncAccepted = true
            } catch ICloudSyncError.forbiddenSecretDetected {
                syncAccepted = false
            }

            XCTAssertEqual(
                localAccepted,
                !item.shouldReject,
                "Unexpected local validation result for: \(item.sequence)"
            )
            XCTAssertEqual(
                localAccepted,
                syncAccepted,
                "Local validation and iCloud sync filter must never disagree for: \(item.sequence)"
            )
        }

        // 2. Even if an unvalidated secret-like macro is passed directly to `engine.sync`,
        //    it must NEVER be written to KVS AND must produce an explicit visible warning
        //    rather than being silently dropped.
        let (defaults, suite) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let kvs = InMemoryICloudKeyValueStore()
        let engine = ICloudProfileSyncEngine(defaults: defaults, kvs: kvs, allowCloudBinding: true)
        XCTAssertTrue(engine.setEnabled(true, isLocked: false))

        let taintedMacro = TerminalMacro(
            id: "custom.legacy-cookie",
            label: "Debug Curl",
            sequence: "curl -H 'Cookie: pocketagent_sid=supersecretvalue' https://hub.example.com",
            sendEnter: true,
            updatedAtEpochMs: 2_000
        )
        let validMacro = TerminalMacro(
            id: "custom.safe",
            label: "Git Log",
            sequence: "git log -n 5 --oneline",
            sendEnter: true,
            updatedAtEpochMs: 2_000
        )

        let result = try engine.sync(
            localProfiles: [],
            localMacros: [taintedMacro, validMacro],
            isLocked: false,
            nowEpochMs: 3_000
        )

        XCTAssertEqual(result.excludedLocalMacroIDs, ["custom.legacy-cookie"])
        XCTAssertEqual(result.warnings.count, 1)
        XCTAssertTrue(result.warnings[0].contains("Debug Curl"))
        XCTAssertFalse(
            result.warnings[0].contains("supersecretvalue"),
            "Warning text must never leak secret command content"
        )
        XCTAssertEqual(result.mergedMacros.map(\.id), ["custom.safe"])

        let rawKVS = try XCTUnwrap(kvs.data(forKey: ICloudSyncConfig.kvsPayloadKey))
        let kvsString = try XCTUnwrap(String(data: rawKVS, encoding: .utf8))
        XCTAssertFalse(kvsString.contains("supersecretvalue"))
        XCTAssertFalse(kvsString.contains("pocketagent_sid"))
    }
}
