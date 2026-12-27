import Foundation
import Testing
@testable import PocketAgentCore

@Suite("HostColorTag & Per-Host Safety Badges (PA-397)")
struct HostColorTagTests {
    @Test("All six closed color tags serialize and decode deterministically")
    func closedEnumCodableRoundTrip() throws {
        #expect(HostColorTag.allCases.count == 6)
        let expectedRaw = ["blue", "green", "amber", "red", "purple", "slate"]
        #expect(HostColorTag.allCases.map(\.rawValue) == expectedRaw)

        for tag in HostColorTag.allCases {
            let data = try JSONEncoder().encode(tag)
            let decoded = try JSONDecoder().decode(HostColorTag.self, from: data)
            #expect(decoded == tag)
            #expect(!tag.displayName.isEmpty)
            #expect(tag.hexRGB.hasPrefix("#"))
            #expect(tag.hexRGB.count == 7)
        }
    }

    @Test("ServerProfile preserves colorTag and hostColorTags across Codable round-trip and stays backward compatible")
    func serverProfileCodableAndBackwardCompat() throws {
        let profile = try ServerProfile(
            name: "Production Hub",
            urlString: "https://hub.example.com",
            kind: .hub,
            colorTag: .red,
            hostColorTags: [
                "prod-01": .red,
                "staging-02": .amber,
                "dev-box": .green,
            ]
        )

        let encoded = try JSONEncoder().encode(profile)
        let decoded = try JSONDecoder().decode(ServerProfile.self, from: encoded)
        #expect(decoded.colorTag == .red)
        #expect(decoded.hostColorTags == [
            "prod-01": .red,
            "staging-02": .amber,
            "dev-box": .green,
        ])

        // Legacy profile JSON without colorTag / hostColorTags decodes cleanly.
        let legacyJSON = """
        {
          "id": "\(UUID().uuidString)",
          "name": "Legacy Server",
          "urlString": "https://legacy.example.com",
          "kind": "standalone",
          "createdAt": 1700000000
        }
        """
        let legacy = try JSONDecoder().decode(ServerProfile.self, from: Data(legacyJSON.utf8))
        #expect(legacy.colorTag == nil)
        #expect(legacy.hostColorTags.isEmpty)
    }

    @Test("HostColorTagResolver prefers per-Hub-host tag over server-level tag")
    func resolverPrecedence() throws {
        let profile = try ServerProfile(
            name: "Home Hub",
            urlString: "https://hub.example.com",
            kind: .hub,
            colorTag: .blue,
            hostColorTags: ["prod": .red]
        )

        #expect(HostColorTagResolver.resolveTag(for: profile, hostID: "prod") == .red)
        #expect(HostColorTagResolver.resolveTag(for: profile, hostID: "dev") == .blue)
        #expect(HostColorTagResolver.resolveTag(for: profile, hostID: nil) == .blue)

        let prodBadge = HostColorTagResolver.resolveBadge(for: profile, hostID: "prod", hostLabel: "Production")
        #expect(prodBadge == HostColorBadgeInfo(tag: .red, label: "Production"))

        let untagged = try ServerProfile(name: "Plain", urlString: "https://plain.example.com")
        #expect(HostColorTagResolver.resolveTag(for: untagged, hostID: nil) == nil)
        #expect(HostColorTagResolver.resolveBadge(for: untagged, hostID: nil) == nil)
    }

    @Test("ServerStore updates server and Hub host color tags as same-origin metadata edits")
    @MainActor
    func serverStoreColorTagUpdates() throws {
        let persistence = InMemoryServerStorePersistence()
        let store = ServerStore(persistence: persistence)
        let added = try store.add(
            name: "Hub",
            urlString: "https://hub.example.com",
            kind: .hub,
            colorTag: .slate
        )
        #expect(added.colorTag == .slate)

        store.setColorTag(.purple, forServerID: added.id)
        store.setHostColorTag(.red, forHostID: "prod-eu", onServerID: added.id)
        store.setHostColorTag(.green, forHostID: "sandbox", onServerID: added.id)

        let reloaded = ServerStore(persistence: persistence)
        let loaded = try #require(reloaded.profile(id: added.id))
        #expect(loaded.colorTag == .purple)
        #expect(loaded.hostColorTags == ["prod-eu": .red, "sandbox": .green])

        // Editing only colorTag is a same-origin metadata edit — revokes nothing.
        let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: added, updated: loaded)
        #expect(plan.mutation == .sameOriginMetadataOrPathEdit)
        #expect(!plan.hasAnyAction)

        // Clearing a host tag removes only that host key.
        reloaded.setHostColorTag(nil, forHostID: "prod-eu", onServerID: added.id)
        #expect(reloaded.profile(id: added.id)?.hostColorTags == ["sandbox": .green])
    }

    @Test("ICloudProfileSync schema encodes/decodes colorTag and hostColorTags and rejects invalid or secret entries")
    func iCloudSyncColorTagSchemaValidation() throws {
        let profile = try ServerProfile(
            name: "Fleet Hub",
            urlString: "https://fleet.example.com",
            kind: .hub,
            updatedAtEpochMs: 1_700_000_000_000,
            colorTag: .amber,
            hostColorTags: ["prod": .red, "dev": .green]
        )
        let record = try SyncedServerProfileRecord(profile: profile)
        let payload = ICloudSyncPayload(
            schemaVersion: ICloudSyncConfig.schemaVersion,
            updatedAtEpochMs: 1_700_000_000_000,
            profiles: [record]
        )

        let bytes = try ICloudSyncSchemaGuard.encodeAndValidate(payload)
        let decoded = try ICloudSyncSchemaGuard.decodeAndValidate(bytes)
        #expect(decoded.profiles.count == 1)
        #expect(decoded.profiles[0].colorTag == .amber)
        #expect(decoded.profiles[0].hostColorTags == ["prod": .red, "dev": .green])

        // Reject unknown color tag value in raw KVS payload.
        let invalidColorJSON = """
        {
          "schemaVersion": 1,
          "updatedAtEpochMs": 1700000000000,
          "profiles": [{
            "id": "\(UUID().uuidString)",
            "name": "Bad Color",
            "urlString": "https://fleet.example.com",
            "kind": "hub",
            "updatedAtEpochMs": 1700000000000,
            "colorTag": "neonpink"
          }],
          "profileTombstones": [],
          "macros": [],
          "macroTombstones": []
        }
        """
        #expect(throws: ICloudSyncError.malformedPayload) {
            _ = try ICloudSyncSchemaGuard.decodeAndValidate(Data(invalidColorJSON.utf8))
        }

        // Reject secret-like key inside hostColorTags.
        let secretKeyJSON = """
        {
          "schemaVersion": 1,
          "updatedAtEpochMs": 1700000000000,
          "profiles": [{
            "id": "\(UUID().uuidString)",
            "name": "Leak Attempt",
            "urlString": "https://fleet.example.com",
            "kind": "hub",
            "updatedAtEpochMs": 1700000000000,
            "hostColorTags": { "auth_token": "red" }
          }],
          "profileTombstones": [],
          "macros": [],
          "macroTombstones": []
        }
        """
        do {
            _ = try ICloudSyncSchemaGuard.decodeAndValidate(Data(secretKeyJSON.utf8))
            Issue.record("Expected forbiddenSecretDetected error for secret hostColorTags key")
        } catch let err as ICloudSyncError {
            if case .forbiddenSecretDetected = err {
                // Expected
            } else {
                Issue.record("Unexpected error: \(err)")
            }
        }
    }
}
