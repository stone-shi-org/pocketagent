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

    // MARK: - Synced Profile Cleanup Diff (Deletions, Origin Changes, ID Changes)

    @MainActor
    func testApplyMergedProfilesRunsCleanupForDeletionsOriginChangesAndChangedProfileIDs() throws {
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

        // Seed 4 local profiles covering all 4 merge cases:
        // 1. pDeleted: remotely deleted (active)
        // 2. pOriginChanged: same ID, URL changed remotely
        // 3. pIDReplaced: same URL, superseded by another device's profile ID
        // 4. pRenamedOnly: same ID, same URL, display name changed only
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
        let pIDReplaced = try store.add(
            name: "Deduped Hub",
            urlString: "https://shared.example.com",
            kind: .hub,
            lastVersion: "3.0.0",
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

        let replacementID = UUID()
        let mergedIncoming: [ServerProfile] = [
            try ServerProfile(
                id: pOriginChanged.id,
                name: "Migrated Server",
                urlString: "https://new-host.example.com",
                kind: .standalone,
                updatedAtEpochMs: 20_000
            ),
            try ServerProfile(
                id: replacementID,
                name: "Deduped Hub (iPad)",
                urlString: "https://shared.example.com",
                kind: .hub,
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

        // Both the deleted profile AND the ID-replaced profile must invoke delete cleanup.
        XCTAssertEqual(Set(recorder.deletedEvents.map(\.profileID)), Set([pDeleted.id, pIDReplaced.id]))
        let deletedActiveEvent = try XCTUnwrap(recorder.deletedEvents.first { $0.profileID == pDeleted.id })
        XCTAssertTrue(deletedActiveEvent.wasActive)
        let idReplacedEvent = try XCTUnwrap(recorder.deletedEvents.first { $0.profileID == pIDReplaced.id })
        XCTAssertFalse(idReplacedEvent.wasActive)

        // The origin-changed profile must invoke origin-change cleanup and NOT keep old lastVersion.
        XCTAssertEqual(recorder.originChangedEvents.count, 1)
        XCTAssertEqual(recorder.originChangedEvents[0].profileID, pOriginChanged.id)
        XCTAssertEqual(recorder.originChangedEvents[0].oldURL, "https://old-host.example.com")
        XCTAssertEqual(recorder.originChangedEvents[0].newURL, "https://new-host.example.com")
        XCTAssertNil(
            store.profile(id: pOriginChanged.id)?.lastVersion,
            "Device-local lastVersion from old origin must not carry over to a different origin"
        )

        // Rename-only profile must NOT trigger cleanup and keeps both its mTLS identity and local metadata.
        XCTAssertTrue(mtlsStore.hasIdentity(forProfileID: pRenamedOnly.id))
        XCTAssertEqual(store.profile(id: pRenamedOnly.id)?.lastVersion, "4.0.0")
        XCTAssertEqual(store.profile(id: pRenamedOnly.id)?.name, "Renamed Server v2")

        // Deleted, origin-changed, and ID-replaced profiles all had their mTLS identities revoked.
        XCTAssertFalse(mtlsStore.hasIdentity(forProfileID: pDeleted.id))
        XCTAssertFalse(mtlsStore.hasIdentity(forProfileID: pOriginChanged.id))
        XCTAssertFalse(mtlsStore.hasIdentity(forProfileID: pIDReplaced.id))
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
