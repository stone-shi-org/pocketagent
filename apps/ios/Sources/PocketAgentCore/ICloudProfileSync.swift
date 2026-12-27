import Foundation

/// Configuration, limits, and key constants for opt-in `PaidRelease` iCloud KVS
/// sync of strictly non-secret server profiles and terminal command macros (PA-365).
public enum ICloudSyncConfig {
    public static let schemaVersion = 1
    public static let enabledDefaultsKey = "com.shifamily.pocketagent.icloudSync.enabled.v1"
    public static let tombstonesDefaultsKey = "com.shifamily.pocketagent.icloudSync.tombstones.v1"
    public static let profileAliasesDefaultsKey = "com.shifamily.pocketagent.icloudSync.profileAliases.v1"
    public static let kvsPayloadKey = "com.shifamily.pocketagent.sync.payload.v1"

    /// Tombstones older than 30 days are pruned deterministically during merge.
    public static let tombstoneRetentionMs: Int64 = 30 * 24 * 60 * 60 * 1000
    public static let maxProfiles = 64
    public static let maxMacros = TerminalMacroLimits.maxMacros
    public static let maxTombstones = 128
    public static let maxPayloadBytes = 64 * 1024
    public static let maxProfileNameLength = 80
}

public enum ICloudSyncError: Error, Equatable, LocalizedError, Sendable {
    case syncDisabled
    case unsupportedBuildTier
    case appLocked
    case unsupportedSchemaVersion(Int)
    case disallowedKey(String)
    case forbiddenSecretDetected(String)
    case invalidProfileURL(String)
    case payloadTooLarge(bytes: Int)
    case malformedPayload

    public var errorDescription: String? {
        switch self {
        case .syncDisabled:
            return "iCloud sync is turned off."
        case .unsupportedBuildTier:
            return "iCloud sync is available only in PaidRelease builds."
        case .appLocked:
            return "Unlock PocketAgent to sync server profiles and macros."
        case .unsupportedSchemaVersion(let version):
            return "Unsupported iCloud sync schema version \(version)."
        case .disallowedKey(let key):
            return "Refused unexpected iCloud sync field \"\(key)\"."
        case .forbiddenSecretDetected(let detail):
            return "Refused to write or load secret-like content in iCloud sync (\(detail))."
        case .invalidProfileURL(let url):
            return "Refused invalid server URL in iCloud sync: \(url)."
        case .payloadTooLarge(let bytes):
            return "iCloud sync payload (\(bytes) bytes) exceeds the \(ICloudSyncConfig.maxPayloadBytes)-byte cap."
        case .malformedPayload:
            return "iCloud sync payload could not be decoded."
        }
    }
}

/// Strictly non-secret server profile record eligible for iCloud KVS sync.
///
/// Zero-secret invariant: carries ONLY `id`, display `name`, normalized base `urlString`
/// (never containing credentials, queries, or fragments), `kind`, optional non-secret
/// `colorTag` / `hostColorTags` (PA-397), and `updatedAtEpochMs`.
/// Cookies, session IDs, auth tokens, APNs tokens, and mTLS client identities are
/// NEVER represented in this schema.
public struct SyncedServerProfileRecord: Codable, Equatable, Hashable, Sendable {
    public let id: UUID
    public let name: String
    public let urlString: String
    public let kind: ServerKind
    public let updatedAtEpochMs: Int64
    public let colorTag: HostColorTag?
    public let hostColorTags: [String: HostColorTag]?

    public init(
        id: UUID,
        name: String,
        urlString: String,
        kind: ServerKind = .unknown,
        updatedAtEpochMs: Int64,
        colorTag: HostColorTag? = nil,
        hostColorTags: [String: HostColorTag]? = nil
    ) throws {
        let normalizedURL: String
        do {
            normalizedURL = try ServerURLNormalizer.normalize(urlString)
        } catch {
            throw ICloudSyncError.invalidProfileURL(urlString)
        }
        let cleanName = Self.sanitizeName(name, fallbackURL: normalizedURL)
        if ICloudSyncSchemaGuard.containsSecretPattern(cleanName) {
            throw ICloudSyncError.forbiddenSecretDetected("profile.name")
        }
        let cleanedHostTags: [String: HostColorTag]?
        if let rawTags = hostColorTags, !rawTags.isEmpty {
            let sanitized = HostColorTagValidator.sanitizeHostColorTags(rawTags)
            guard sanitized.count == rawTags.count else {
                throw ICloudSyncError.malformedPayload
            }
            cleanedHostTags = sanitized
        } else {
            cleanedHostTags = nil
        }
        self.id = id
        self.name = cleanName
        self.urlString = normalizedURL
        self.kind = kind
        self.updatedAtEpochMs = max(0, updatedAtEpochMs)
        self.colorTag = colorTag
        self.hostColorTags = cleanedHostTags
    }

    public init(profile: ServerProfile) throws {
        try self.init(
            id: profile.id,
            name: profile.name,
            urlString: profile.urlString,
            kind: profile.kind,
            updatedAtEpochMs: profile.updatedAtEpochMs,
            colorTag: profile.colorTag,
            hostColorTags: profile.hostColorTags.isEmpty ? nil : profile.hostColorTags
        )
    }

    public func toServerProfile() throws -> ServerProfile {
        let createdDate = Date(timeIntervalSince1970: TimeInterval(updatedAtEpochMs) / 1000.0)
        return try ServerProfile(
            id: id,
            name: name,
            urlString: urlString,
            kind: kind,
            lastVersion: nil,
            lastConnectedAt: nil,
            createdAt: createdDate,
            updatedAtEpochMs: updatedAtEpochMs,
            colorTag: colorTag,
            hostColorTags: hostColorTags ?? [:]
        )
    }

    private static func sanitizeName(_ raw: String, fallbackURL: String) -> String {
        var scalars = String.UnicodeScalarView()
        var lastWasSpace = true
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" {
                continue
            }
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastWasSpace {
                    scalars.append(" ")
                    lastWasSpace = true
                }
                continue
            }
            scalars.append(scalar)
            lastWasSpace = false
            if scalars.count >= ICloudSyncConfig.maxProfileNameLength {
                break
            }
        }
        let trimmed = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? ServerURLNormalizer.defaultDisplayName(for: fallbackURL) : trimmed
    }
}

/// Strictly non-secret terminal command macro record eligible for iCloud KVS sync.
public struct SyncedTerminalMacroRecord: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let sequence: String
    public let sendEnter: Bool
    public let updatedAtEpochMs: Int64
    public let sortOrder: Int
    public let orderUpdatedAtEpochMs: Int64

    private enum CodingKeys: String, CodingKey {
        case id
        case label
        case sequence
        case sendEnter
        case updatedAtEpochMs
        case sortOrder
        case orderUpdatedAtEpochMs
    }

    public init(
        id: String,
        label: String,
        sequence: String,
        sendEnter: Bool,
        updatedAtEpochMs: Int64,
        sortOrder: Int = 0,
        orderUpdatedAtEpochMs: Int64 = 0
    ) throws {
        guard TerminalMacroValidator.isValidID(id) else {
            throw ICloudSyncError.malformedPayload
        }
        let cleanLabel: String
        let cleanSequence: String
        do {
            cleanLabel = try TerminalMacroValidator.validateLabel(label)
            cleanSequence = try TerminalMacroValidator.validateSequence(sequence)
        } catch TerminalMacroValidationError.secretLikeContent {
            throw ICloudSyncError.forbiddenSecretDetected("macro")
        } catch {
            throw ICloudSyncError.malformedPayload
        }
        self.id = id
        self.label = cleanLabel
        self.sequence = cleanSequence
        self.sendEnter = sendEnter
        self.updatedAtEpochMs = max(0, updatedAtEpochMs)
        self.sortOrder = max(0, sortOrder)
        self.orderUpdatedAtEpochMs = max(0, orderUpdatedAtEpochMs)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let id = try container.decode(String.self, forKey: .id)
        let label = try container.decode(String.self, forKey: .label)
        let sequence = try container.decode(String.self, forKey: .sequence)
        let sendEnter = try container.decodeIfPresent(Bool.self, forKey: .sendEnter) ?? false
        let updatedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .updatedAtEpochMs) ?? 0
        let sortOrder = try container.decodeIfPresent(Int.self, forKey: .sortOrder) ?? 0
        let orderUpdatedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .orderUpdatedAtEpochMs) ?? 0
        try self.init(
            id: id,
            label: label,
            sequence: sequence,
            sendEnter: sendEnter,
            updatedAtEpochMs: updatedAtEpochMs,
            sortOrder: sortOrder,
            orderUpdatedAtEpochMs: orderUpdatedAtEpochMs
        )
    }

    public init(macro: TerminalMacro) throws {
        try self.init(
            id: macro.id,
            label: macro.label,
            sequence: macro.sequence,
            sendEnter: macro.sendEnter,
            updatedAtEpochMs: macro.updatedAtEpochMs,
            sortOrder: macro.sortOrder,
            orderUpdatedAtEpochMs: macro.orderUpdatedAtEpochMs
        )
    }

    public func toTerminalMacro() -> TerminalMacro {
        TerminalMacro(
            id: id,
            label: label,
            sequence: sequence,
            sendEnter: sendEnter,
            updatedAtEpochMs: updatedAtEpochMs,
            sortOrder: sortOrder,
            orderUpdatedAtEpochMs: orderUpdatedAtEpochMs
        )
    }
}

/// Deterministic deletion marker preventing deleted profiles or macros from
/// resurrecting across devices until pruned past `ICloudSyncConfig.tombstoneRetentionMs`.
public struct SyncTombstone: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let deletedAtEpochMs: Int64

    public init(id: String, deletedAtEpochMs: Int64) {
        self.id = id
        self.deletedAtEpochMs = max(0, deletedAtEpochMs)
    }
}

/// Versioned iCloud KVS envelope containing strictly non-secret server profiles,
/// terminal macros, and deletion tombstones.
public struct ICloudSyncPayload: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let updatedAtEpochMs: Int64
    public let profiles: [SyncedServerProfileRecord]
    public let profileTombstones: [SyncTombstone]
    public let macros: [SyncedTerminalMacroRecord]
    public let macroTombstones: [SyncTombstone]

    public init(
        schemaVersion: Int = ICloudSyncConfig.schemaVersion,
        updatedAtEpochMs: Int64 = 0,
        profiles: [SyncedServerProfileRecord] = [],
        profileTombstones: [SyncTombstone] = [],
        macros: [SyncedTerminalMacroRecord] = [],
        macroTombstones: [SyncTombstone] = []
    ) {
        self.schemaVersion = schemaVersion
        self.updatedAtEpochMs = max(0, updatedAtEpochMs)
        self.profiles = profiles
        self.profileTombstones = profileTombstones
        self.macros = macros
        self.macroTombstones = macroTombstones
    }
}

// MARK: - Strict Zero-Secret Schema Guard

/// Defense-in-depth schema and content validator run on every outbound write to
/// and inbound read from iCloud KVS.
///
/// Guarantees that cookies, session IDs, tokens, APNs tokens, mTLS identities,
/// Spotlight indexes, notes, transcripts, and offline captures can NEVER be
/// serialized into or accepted from the iCloud KVS payload.
public enum ICloudSyncSchemaGuard {
    public static let allowedRootKeys: Set<String> = [
        "schemaVersion",
        "updatedAtEpochMs",
        "profiles",
        "profileTombstones",
        "macros",
        "macroTombstones",
    ]

    public static let allowedProfileKeys: Set<String> = [
        "id",
        "name",
        "urlString",
        "kind",
        "updatedAtEpochMs",
        "colorTag",
        "hostColorTags",
    ]

    public static let allowedMacroKeys: Set<String> = [
        "id",
        "label",
        "sequence",
        "sendEnter",
        "updatedAtEpochMs",
        "sortOrder",
        "orderUpdatedAtEpochMs",
    ]

    public static let allowedTombstoneKeys: Set<String> = [
        "id",
        "deletedAtEpochMs",
    ]

    public static let forbiddenSecretKeys: Set<String> = [
        "cookie",
        "cookies",
        "cookieheader",
        "sessionid",
        "session_id",
        "sid",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "token",
        "authtoken",
        "auth_token",
        "apnstoken",
        "apns_token",
        "devicetoken",
        "device_token",
        "identity",
        "mtls",
        "mtlsidentity",
        "privatekey",
        "private_key",
        "p12",
        "pfx",
        "pkcs12",
        "persistentref",
        "passphrase",
        "password",
        "secret",
        "authorization",
        "bearer",
        "spotlight",
        "spotlightitems",
        "notes",
        "notebody",
        "markdown",
        "transcript",
        "transcripts",
        "terminaloutput",
        "terminal_output",
        "offlinecaptures",
        "captures",
        "attachments",
        "prompt",
        "prompts",
    ]

    /// Delegates strictly to `TerminalMacroValidator.looksLikeSecret` so local
    /// macro validation and iCloud KVS sync enforce the exact same secret rules
    /// (preventing any locally accepted macro from ever being rejected or dropped
    /// during iCloud sync).
    public static func containsSecretPattern(_ text: String) -> Bool {
        TerminalMacroValidator.looksLikeSecret(text)
    }

    /// Validates `payload` against the strict non-secret schema and serializes it
    /// to deterministic JSON bytes ready for iCloud KVS.
    public static func encodeAndValidate(_ payload: ICloudSyncPayload) throws -> Data {
        guard payload.schemaVersion == ICloudSyncConfig.schemaVersion else {
            throw ICloudSyncError.unsupportedSchemaVersion(payload.schemaVersion)
        }
        guard payload.profiles.count <= ICloudSyncConfig.maxProfiles,
              payload.macros.count <= ICloudSyncConfig.maxMacros,
              payload.profileTombstones.count <= ICloudSyncConfig.maxTombstones,
              payload.macroTombstones.count <= ICloudSyncConfig.maxTombstones else {
            throw ICloudSyncError.payloadTooLarge(bytes: ICloudSyncConfig.maxPayloadBytes + 1)
        }

        // Re-validate every record before encoding so structurally constructed
        // values can never bypass validation.
        for profile in payload.profiles {
            _ = try SyncedServerProfileRecord(
                id: profile.id,
                name: profile.name,
                urlString: profile.urlString,
                kind: profile.kind,
                updatedAtEpochMs: profile.updatedAtEpochMs,
                colorTag: profile.colorTag,
                hostColorTags: profile.hostColorTags
            )
        }
        for macro in payload.macros {
            _ = try SyncedTerminalMacroRecord(
                id: macro.id,
                label: macro.label,
                sequence: macro.sequence,
                sendEnter: macro.sendEnter,
                updatedAtEpochMs: macro.updatedAtEpochMs,
                sortOrder: macro.sortOrder,
                orderUpdatedAtEpochMs: macro.orderUpdatedAtEpochMs
            )
        }

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(payload)
        guard data.count <= ICloudSyncConfig.maxPayloadBytes else {
            throw ICloudSyncError.payloadTooLarge(bytes: data.count)
        }
        try inspectSerializedJSON(data)
        return data
    }

    /// Validates raw JSON bytes from iCloud KVS against the strict key allowlist,
    /// forbidden-secret scanner, and schema version before decoding.
    public static func decodeAndValidate(_ data: Data) throws -> ICloudSyncPayload {
        guard !data.isEmpty else {
            throw ICloudSyncError.malformedPayload
        }
        guard data.count <= ICloudSyncConfig.maxPayloadBytes else {
            throw ICloudSyncError.payloadTooLarge(bytes: data.count)
        }
        try inspectSerializedJSON(data)

        let decoded: ICloudSyncPayload
        do {
            decoded = try JSONDecoder().decode(ICloudSyncPayload.self, from: data)
        } catch {
            throw ICloudSyncError.malformedPayload
        }

        guard decoded.schemaVersion == ICloudSyncConfig.schemaVersion else {
            throw ICloudSyncError.unsupportedSchemaVersion(decoded.schemaVersion)
        }

        var cleanProfiles: [SyncedServerProfileRecord] = []
        for profile in decoded.profiles.prefix(ICloudSyncConfig.maxProfiles) {
            let validated = try SyncedServerProfileRecord(
                id: profile.id,
                name: profile.name,
                urlString: profile.urlString,
                kind: profile.kind,
                updatedAtEpochMs: profile.updatedAtEpochMs,
                colorTag: profile.colorTag,
                hostColorTags: profile.hostColorTags
            )
            cleanProfiles.append(validated)
        }

        var cleanMacros: [SyncedTerminalMacroRecord] = []
        for macro in decoded.macros.prefix(ICloudSyncConfig.maxMacros) {
            let validated = try SyncedTerminalMacroRecord(
                id: macro.id,
                label: macro.label,
                sequence: macro.sequence,
                sendEnter: macro.sendEnter,
                updatedAtEpochMs: macro.updatedAtEpochMs,
                sortOrder: macro.sortOrder,
                orderUpdatedAtEpochMs: macro.orderUpdatedAtEpochMs
            )
            cleanMacros.append(validated)
        }

        return ICloudSyncPayload(
            schemaVersion: decoded.schemaVersion,
            updatedAtEpochMs: decoded.updatedAtEpochMs,
            profiles: cleanProfiles,
            profileTombstones: Array(decoded.profileTombstones.prefix(ICloudSyncConfig.maxTombstones)),
            macros: cleanMacros,
            macroTombstones: Array(decoded.macroTombstones.prefix(ICloudSyncConfig.maxTombstones))
        )
    }

    /// Inspects raw JSON bytes to guarantee zero disallowed/secret keys or secret values.
    public static func inspectSerializedJSON(_ data: Data) throws {
        guard let root = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw ICloudSyncError.malformedPayload
        }

        try validateDictionaryKeys(root, allowed: allowedRootKeys)

        if let profiles = root["profiles"] as? [[String: Any]] {
            for entry in profiles {
                try validateDictionaryKeys(entry, allowed: allowedProfileKeys)
                try scanValuesForSecrets(entry)
                if let rawColorTag = entry["colorTag"] {
                    guard let tagStr = rawColorTag as? String,
                          HostColorTag(rawValue: tagStr) != nil else {
                        throw ICloudSyncError.malformedPayload
                    }
                }
                if let rawHostTags = entry["hostColorTags"] {
                    guard let map = rawHostTags as? [String: Any] else {
                        throw ICloudSyncError.malformedPayload
                    }
                    _ = try HostColorTagValidator.validateStrictRawMap(map)
                }
            }
        } else if root["profiles"] != nil {
            throw ICloudSyncError.malformedPayload
        }

        if let macros = root["macros"] as? [[String: Any]] {
            for entry in macros {
                try validateDictionaryKeys(entry, allowed: allowedMacroKeys)
                try scanValuesForSecrets(entry)
            }
        } else if root["macros"] != nil {
            throw ICloudSyncError.malformedPayload
        }

        if let tombs = root["profileTombstones"] as? [[String: Any]] {
            for entry in tombs {
                try validateDictionaryKeys(entry, allowed: allowedTombstoneKeys)
                try scanValuesForSecrets(entry)
            }
        } else if root["profileTombstones"] != nil {
            throw ICloudSyncError.malformedPayload
        }

        if let tombs = root["macroTombstones"] as? [[String: Any]] {
            for entry in tombs {
                try validateDictionaryKeys(entry, allowed: allowedTombstoneKeys)
                try scanValuesForSecrets(entry)
            }
        } else if root["macroTombstones"] != nil {
            throw ICloudSyncError.malformedPayload
        }
    }

    private static func validateDictionaryKeys(
        _ dict: [String: Any],
        allowed: Set<String>
    ) throws {
        for key in dict.keys.sorted() {
            let lower = key.lowercased()
            if forbiddenSecretKeys.contains(lower) {
                throw ICloudSyncError.forbiddenSecretDetected(key)
            }
            if !allowed.contains(key) {
                throw ICloudSyncError.disallowedKey(key)
            }
        }
    }

    private static func scanValuesForSecrets(_ dict: [String: Any]) throws {
        for (key, value) in dict {
            if let str = value as? String {
                if containsSecretPattern(str) {
                    throw ICloudSyncError.forbiddenSecretDetected(key)
                }
            }
        }
    }
}

// MARK: - Deterministic Last-Write-Wins Merger with Tombstone Pruning

/// Commutative, associative, idempotent last-write-wins merge engine for
/// non-secret `ServerProfile`s and `TerminalMacro`s with bounded tombstone pruning.
public enum ICloudSyncMerger {
    public static func merge(
        local: ICloudSyncPayload,
        remote: ICloudSyncPayload,
        nowEpochMs: Int64,
        tombstoneRetentionMs: Int64 = ICloudSyncConfig.tombstoneRetentionMs
    ) -> ICloudSyncPayload {
        let mergedProfileTombstones = mergeAndPruneTombstones(
            local: local.profileTombstones,
            remote: remote.profileTombstones,
            nowEpochMs: nowEpochMs,
            retentionMs: tombstoneRetentionMs,
            caseInsensitiveID: true
        )
        let mergedMacroTombstones = mergeAndPruneTombstones(
            local: local.macroTombstones,
            remote: remote.macroTombstones,
            nowEpochMs: nowEpochMs,
            retentionMs: tombstoneRetentionMs,
            caseInsensitiveID: false
        )

        let profileTombstoneMap = Dictionary(
            uniqueKeysWithValues: mergedProfileTombstones.map { ($0.id.lowercased(), $0.deletedAtEpochMs) }
        )
        let macroTombstoneMap = Dictionary(
            uniqueKeysWithValues: mergedMacroTombstones.map { ($0.id, $0.deletedAtEpochMs) }
        )

        let mergedProfiles = mergeProfiles(
            local: local.profiles,
            remote: remote.profiles,
            tombstones: profileTombstoneMap
        )
        let mergedMacros = mergeMacros(
            local: local.macros,
            remote: remote.macros,
            tombstones: macroTombstoneMap
        )

        let maxTimestamp = max(
            local.updatedAtEpochMs,
            remote.updatedAtEpochMs,
            mergedProfiles.map(\.updatedAtEpochMs).max() ?? 0,
            mergedMacros.map(\.updatedAtEpochMs).max() ?? 0,
            mergedMacros.map(\.orderUpdatedAtEpochMs).max() ?? 0,
            mergedProfileTombstones.map(\.deletedAtEpochMs).max() ?? 0,
            mergedMacroTombstones.map(\.deletedAtEpochMs).max() ?? 0
        )

        return ICloudSyncPayload(
            schemaVersion: ICloudSyncConfig.schemaVersion,
            updatedAtEpochMs: maxTimestamp,
            profiles: mergedProfiles,
            profileTombstones: mergedProfileTombstones,
            macros: mergedMacros,
            macroTombstones: mergedMacroTombstones
        )
    }

    public static func mergeAndPruneTombstones(
        local: [SyncTombstone],
        remote: [SyncTombstone],
        nowEpochMs: Int64,
        retentionMs: Int64 = ICloudSyncConfig.tombstoneRetentionMs,
        caseInsensitiveID: Bool
    ) -> [SyncTombstone] {
        var latestByID: [String: SyncTombstone] = [:]
        let cutoff = nowEpochMs - max(0, retentionMs)

        for entry in local + remote {
            let trimmedID = entry.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedID.isEmpty else { continue }
            let canonicalID = caseInsensitiveID ? trimmedID.lowercased() : trimmedID
            guard entry.deletedAtEpochMs >= cutoff else { continue }
            if let existing = latestByID[canonicalID] {
                if entry.deletedAtEpochMs > existing.deletedAtEpochMs {
                    latestByID[canonicalID] = SyncTombstone(
                        id: canonicalID,
                        deletedAtEpochMs: entry.deletedAtEpochMs
                    )
                }
            } else {
                latestByID[canonicalID] = SyncTombstone(
                    id: canonicalID,
                    deletedAtEpochMs: entry.deletedAtEpochMs
                )
            }
        }

        // Retain newest tombstones up to maxTombstones, then sort deterministically by id.
        let capped = latestByID.values
            .sorted { lhs, rhs in
                if lhs.deletedAtEpochMs != rhs.deletedAtEpochMs {
                    return lhs.deletedAtEpochMs > rhs.deletedAtEpochMs
                }
                return lhs.id < rhs.id
            }
            .prefix(ICloudSyncConfig.maxTombstones)

        return capped.sorted { $0.id < $1.id }
    }

    private static func mergeProfiles(
        local: [SyncedServerProfileRecord],
        remote: [SyncedServerProfileRecord],
        tombstones: [String: Int64]
    ) -> [SyncedServerProfileRecord] {
        var byID: [UUID: SyncedServerProfileRecord] = [:]
        for candidate in local + remote {
            guard let sanitized = try? SyncedServerProfileRecord(
                id: candidate.id,
                name: candidate.name,
                urlString: candidate.urlString,
                kind: candidate.kind,
                updatedAtEpochMs: candidate.updatedAtEpochMs,
                colorTag: candidate.colorTag,
                hostColorTags: candidate.hostColorTags
            ) else {
                continue
            }
            if let existing = byID[sanitized.id] {
                byID[sanitized.id] = pickWinningProfile(existing, sanitized)
            } else {
                byID[sanitized.id] = sanitized
            }
        }

        // Apply tombstones: deletion wins when deletedAtEpochMs >= updatedAtEpochMs.
        let surviving = byID.values.filter { record in
            if let deletedAt = tombstones[record.id.uuidString.lowercased()],
               deletedAt >= record.updatedAtEpochMs {
                return false
            }
            return true
        }

        // Resolve same-URL collisions across independently configured devices
        // deterministically so the merged list never contains duplicate URLs.
        var byURL: [String: SyncedServerProfileRecord] = [:]
        for record in surviving {
            if let existing = byURL[record.urlString] {
                byURL[record.urlString] = pickWinningProfile(existing, record)
            } else {
                byURL[record.urlString] = record
            }
        }

        return byURL.values
            .sorted { lhs, rhs in
                if lhs.urlString != rhs.urlString {
                    return lhs.urlString < rhs.urlString
                }
                return lhs.id.uuidString < rhs.id.uuidString
            }
            .prefix(ICloudSyncConfig.maxProfiles)
            .map { $0 }
    }

    private static func pickWinningProfile(
        _ a: SyncedServerProfileRecord,
        _ b: SyncedServerProfileRecord
    ) -> SyncedServerProfileRecord {
        if a.updatedAtEpochMs != b.updatedAtEpochMs {
            return a.updatedAtEpochMs > b.updatedAtEpochMs ? a : b
        }
        if a.urlString != b.urlString {
            return a.urlString < b.urlString ? a : b
        }
        if a.name != b.name {
            return a.name < b.name ? a : b
        }
        if a.kind.rawValue != b.kind.rawValue {
            // Prefer concrete kind (`hub`/`standalone`) over `unknown` deterministically.
            if a.kind == .unknown { return b }
            if b.kind == .unknown { return a }
            return a.kind.rawValue < b.kind.rawValue ? a : b
        }
        return a.id.uuidString <= b.id.uuidString ? a : b
    }

    private static func mergeMacros(
        local: [SyncedTerminalMacroRecord],
        remote: [SyncedTerminalMacroRecord],
        tombstones: [String: Int64]
    ) -> [SyncedTerminalMacroRecord] {
        var byID: [String: SyncedTerminalMacroRecord] = [:]
        for candidate in local + remote {
            guard let sanitized = try? SyncedTerminalMacroRecord(
                id: candidate.id,
                label: candidate.label,
                sequence: candidate.sequence,
                sendEnter: candidate.sendEnter,
                updatedAtEpochMs: candidate.updatedAtEpochMs,
                sortOrder: candidate.sortOrder,
                orderUpdatedAtEpochMs: candidate.orderUpdatedAtEpochMs
            ) else {
                continue
            }
            if let existing = byID[sanitized.id] {
                byID[sanitized.id] = mergeSingleMacro(existing, sanitized)
            } else {
                byID[sanitized.id] = sanitized
            }
        }

        // Tombstones compare strictly against content `updatedAtEpochMs` so dragging
        // another macro (which bumps `orderUpdatedAtEpochMs`) never resurrects a deleted macro.
        let surviving = byID.values.filter { record in
            if let deletedAt = tombstones[record.id],
               deletedAt >= record.updatedAtEpochMs {
                return false
            }
            return true
        }

        // Deterministic explicit order preservation: `sortOrder` ascending, then
        // `orderUpdatedAtEpochMs` ascending, then `id` ascending.
        return surviving
            .sorted { lhs, rhs in
                if lhs.sortOrder != rhs.sortOrder {
                    return lhs.sortOrder < rhs.sortOrder
                }
                if lhs.orderUpdatedAtEpochMs != rhs.orderUpdatedAtEpochMs {
                    return lhs.orderUpdatedAtEpochMs < rhs.orderUpdatedAtEpochMs
                }
                return lhs.id < rhs.id
            }
            .prefix(ICloudSyncConfig.maxMacros)
            .map { $0 }
    }

    /// Commutatively and associatively merges two versions of the same macro ID,
    /// resolving content fields by `updatedAtEpochMs` (LWW) and explicit display
    /// `sortOrder` independently by `orderUpdatedAtEpochMs` (LWW).
    private static func mergeSingleMacro(
        _ a: SyncedTerminalMacroRecord,
        _ b: SyncedTerminalMacroRecord
    ) -> SyncedTerminalMacroRecord {
        let contentWinner = pickWinningMacroContent(a, b)
        let orderWinner = pickWinningMacroOrder(a, b)
        if let combined = try? SyncedTerminalMacroRecord(
            id: contentWinner.id,
            label: contentWinner.label,
            sequence: contentWinner.sequence,
            sendEnter: contentWinner.sendEnter,
            updatedAtEpochMs: contentWinner.updatedAtEpochMs,
            sortOrder: orderWinner.sortOrder,
            orderUpdatedAtEpochMs: orderWinner.orderUpdatedAtEpochMs
        ) {
            return combined
        }
        return contentWinner
    }

    private static func pickWinningMacroContent(
        _ a: SyncedTerminalMacroRecord,
        _ b: SyncedTerminalMacroRecord
    ) -> SyncedTerminalMacroRecord {
        if a.updatedAtEpochMs != b.updatedAtEpochMs {
            return a.updatedAtEpochMs > b.updatedAtEpochMs ? a : b
        }
        if a.label != b.label {
            return a.label < b.label ? a : b
        }
        if a.sequence != b.sequence {
            return a.sequence < b.sequence ? a : b
        }
        if a.sendEnter != b.sendEnter {
            return a.sendEnter ? a : b
        }
        return a
    }

    private static func pickWinningMacroOrder(
        _ a: SyncedTerminalMacroRecord,
        _ b: SyncedTerminalMacroRecord
    ) -> SyncedTerminalMacroRecord {
        let aOrderTS = a.orderUpdatedAtEpochMs > 0 ? a.orderUpdatedAtEpochMs : a.updatedAtEpochMs
        let bOrderTS = b.orderUpdatedAtEpochMs > 0 ? b.orderUpdatedAtEpochMs : b.updatedAtEpochMs
        if aOrderTS != bOrderTS {
            return aOrderTS > bOrderTS ? a : b
        }
        if a.sortOrder != b.sortOrder {
            return a.sortOrder < b.sortOrder ? a : b
        }
        if a.orderUpdatedAtEpochMs != b.orderUpdatedAtEpochMs {
            return a.orderUpdatedAtEpochMs > b.orderUpdatedAtEpochMs ? a : b
        }
        return a
    }
}

// MARK: - Key-Value Store Seam & Sync Engine

/// Abstraction over `NSUbiquitousKeyValueStore` so the sync engine can be exhaustively
/// unit-tested on `x86sim` without requiring iCloud entitlements.
public protocol ICloudKeyValueStoring: Sendable {
    func data(forKey key: String) -> Data?
    func set(_ data: Data?, forKey key: String)
    @discardableResult
    func synchronize() -> Bool
}

/// In-memory KVS double for unit tests.
public final class InMemoryICloudKeyValueStore: ICloudKeyValueStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]
    public private(set) var synchronizeCallCount = 0
    public private(set) var writeCallCount = 0

    public init(initial: [String: Data] = [:]) {
        self.storage = initial
    }

    public func data(forKey key: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage[key]
    }

    public func set(_ data: Data?, forKey key: String) {
        lock.lock()
        writeCallCount += 1
        if let data {
            storage[key] = data
        } else {
            storage.removeValue(forKey: key)
        }
        lock.unlock()
    }

    @discardableResult
    public func synchronize() -> Bool {
        lock.lock()
        synchronizeCallCount += 1
        lock.unlock()
        return true
    }
}

#if PAID_RELEASE
/// Live `NSUbiquitousKeyValueStore` adapter compiled strictly in `PaidRelease` builds.
/// `FreeDev` / `FreeRelease` never reference `NSUbiquitousKeyValueStore` or iCloud entitlements.
public final class UbiquitousICloudKeyValueStore: ICloudKeyValueStoring, @unchecked Sendable {
    public static let shared = UbiquitousICloudKeyValueStore()

    private let store: NSUbiquitousKeyValueStore

    public init(store: NSUbiquitousKeyValueStore = .default) {
        self.store = store
    }

    public func data(forKey key: String) -> Data? {
        store.data(forKey: key)
    }

    public func set(_ data: Data?, forKey key: String) {
        store.set(data, forKey: key)
    }

    @discardableResult
    public func synchronize() -> Bool {
        store.synchronize()
    }
}
#endif

/// Persisted local deletion tombstones (IDs + deletion timestamps only — zero secrets).
public struct ICloudSyncTombstoneLedger: Codable, Equatable, Sendable {
    public var profileTombstones: [SyncTombstone]
    public var macroTombstones: [SyncTombstone]

    public init(
        profileTombstones: [SyncTombstone] = [],
        macroTombstones: [SyncTombstone] = []
    ) {
        self.profileTombstones = profileTombstones
        self.macroTombstones = macroTombstones
    }
}

/// Outcome of a completed iCloud KVS merge & push cycle.
public struct ICloudSyncResult: Equatable, Sendable {
    public let mergedProfiles: [ServerProfile]
    public let mergedMacros: [TerminalMacro]
    public let payload: ICloudSyncPayload
    public let serializedByteCount: Int
    public let syncedAtEpochMs: Int64
    /// IDs of any local macros that failed schema/secret validation and were withheld
    /// from iCloud KVS with a visible warning rather than silently dropped.
    public let excludedLocalMacroIDs: [String]
    /// Non-secret user-visible warnings produced during sync (never contains secrets).
    public let warnings: [String]

    public init(
        mergedProfiles: [ServerProfile],
        mergedMacros: [TerminalMacro],
        payload: ICloudSyncPayload,
        serializedByteCount: Int,
        syncedAtEpochMs: Int64,
        excludedLocalMacroIDs: [String] = [],
        warnings: [String] = []
    ) {
        self.mergedProfiles = mergedProfiles
        self.mergedMacros = mergedMacros
        self.payload = payload
        self.serializedByteCount = serializedByteCount
        self.syncedAtEpochMs = syncedAtEpochMs
        self.excludedLocalMacroIDs = excludedLocalMacroIDs
        self.warnings = warnings
    }
}

/// Opt-in iCloud non-secret profile & macro sync engine.
///
/// Invariants:
/// - Strictly OFF by default (`isEnabled == false`).
/// - Refuses all KVS reads and writes while disabled, while App Lock is locked, or
///   when `allowCloudBinding == false` (`FreeDev` / `FreeRelease`).
/// - Every outbound write and inbound read passes `ICloudSyncSchemaGuard`.
public final class ICloudProfileSyncEngine: @unchecked Sendable {
    #if PAID_RELEASE
    public static let isSupportedOnCurrentBuild = true
    #else
    public static let isSupportedOnCurrentBuild = false
    #endif

    private let lock = NSLock()
    private let defaults: UserDefaults
    private let enabledKey: String
    private let tombstonesKey: String
    private let profileAliasesKey: String
    private let kvs: (any ICloudKeyValueStoring)?
    public let allowCloudBinding: Bool

    public init(
        defaults: UserDefaults = .standard,
        enabledKey: String = ICloudSyncConfig.enabledDefaultsKey,
        tombstonesKey: String = ICloudSyncConfig.tombstonesDefaultsKey,
        profileAliasesKey: String = ICloudSyncConfig.profileAliasesDefaultsKey,
        kvs: (any ICloudKeyValueStoring)? = nil,
        allowCloudBinding: Bool = ICloudProfileSyncEngine.isSupportedOnCurrentBuild
    ) {
        self.defaults = defaults
        self.enabledKey = enabledKey
        self.tombstonesKey = tombstonesKey
        self.profileAliasesKey = profileAliasesKey
        self.allowCloudBinding = allowCloudBinding
        if let kvs {
            self.kvs = kvs
        } else {
            #if PAID_RELEASE
            self.kvs = allowCloudBinding ? UbiquitousICloudKeyValueStore.shared : nil
            #else
            self.kvs = nil
            #endif
        }
    }

    /// Opt-in preference — strictly `false` by default and always `false` on unsupported tiers.
    public var isEnabled: Bool {
        guard allowCloudBinding else { return false }
        lock.lock()
        defer { lock.unlock() }
        return defaults.bool(forKey: enabledKey)
    }

    @discardableResult
    public func setEnabled(_ enabled: Bool, isLocked: Bool) -> Bool {
        guard allowCloudBinding, !isLocked else { return false }
        lock.lock()
        defaults.set(enabled, forKey: enabledKey)
        lock.unlock()
        return true
    }

    public func loadTombstones() -> ICloudSyncTombstoneLedger {
        lock.lock()
        defer { lock.unlock() }
        return loadTombstonesLocked()
    }

    public func recordProfileDeleted(
        id: UUID,
        atEpochMs nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        lock.lock()
        defer { lock.unlock() }
        var aliases = loadProfileAliasesLocked()
        var tombstonesToRecord = [SyncTombstone(id: id.uuidString.lowercased(), deletedAtEpochMs: nowEpochMs)]
        if let canonicalID = aliases.removeValue(forKey: id) {
            tombstonesToRecord.append(
                SyncTombstone(id: canonicalID.uuidString.lowercased(), deletedAtEpochMs: nowEpochMs)
            )
            saveProfileAliasesLocked(aliases)
        }
        var ledger = loadTombstonesLocked()
        ledger.profileTombstones = ICloudSyncMerger.mergeAndPruneTombstones(
            local: ledger.profileTombstones,
            remote: tombstonesToRecord,
            nowEpochMs: nowEpochMs,
            caseInsensitiveID: true
        )
        saveTombstonesLocked(ledger)
    }

    public func recordMacroDeleted(
        id: String,
        atEpochMs nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        recordMacrosDeleted(ids: [id], atEpochMs: nowEpochMs)
    }

    public func recordMacrosDeleted(
        ids: [String],
        atEpochMs nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        let validIDs = ids.filter { TerminalMacroValidator.isValidID($0) }
        guard !validIDs.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        var ledger = loadTombstonesLocked()
        let newTombstones = validIDs.map { SyncTombstone(id: $0, deletedAtEpochMs: nowEpochMs) }
        ledger.macroTombstones = ICloudSyncMerger.mergeAndPruneTombstones(
            local: ledger.macroTombstones,
            remote: newTombstones,
            nowEpochMs: nowEpochMs,
            caseInsensitiveID: false
        )
        saveTombstonesLocked(ledger)
    }

    /// Runs a deterministic two-way merge between local non-secret state and iCloud KVS.
    public func sync(
        localProfiles: [ServerProfile],
        localMacros: [TerminalMacro],
        isLocked: Bool,
        nowEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> ICloudSyncResult {
        guard allowCloudBinding, let kvs else {
            throw ICloudSyncError.unsupportedBuildTier
        }
        guard isEnabled else {
            throw ICloudSyncError.syncDisabled
        }
        guard !isLocked else {
            throw ICloudSyncError.appLocked
        }

        let ledger = loadTombstones()
        lock.lock()
        var aliases = loadProfileAliasesLocked()
        lock.unlock()

        var syncedLocalProfiles: [SyncedServerProfileRecord] = []
        var warnings: [String] = []
        for profile in localProfiles {
            // Translate any locally preserved profile ID to its canonical iCloud sync ID
            // so future renames, URL edits, and deletion tombstones match across devices
            // without ever wiping or migrating local ID-keyed state (mTLS cert, cookies,
            // captures, offline notes, meeting recordings).
            let canonicalID = aliases[profile.id] ?? profile.id
            do {
                syncedLocalProfiles.append(
                    try SyncedServerProfileRecord(
                        id: canonicalID,
                        name: profile.name,
                        urlString: profile.urlString,
                        kind: profile.kind,
                        updatedAtEpochMs: profile.updatedAtEpochMs,
                        colorTag: profile.colorTag,
                        hostColorTags: profile.hostColorTags.isEmpty ? nil : profile.hostColorTags
                    )
                )
            } catch {
                warnings.append("Skipped syncing server \"\(profile.urlString)\": \(error.localizedDescription)")
            }
        }

        var syncedLocalMacros: [SyncedTerminalMacroRecord] = []
        var excludedLocalMacroIDs: [String] = []
        for macro in localMacros {
            do {
                syncedLocalMacros.append(try SyncedTerminalMacroRecord(macro: macro))
            } catch {
                excludedLocalMacroIDs.append(macro.id)
                let safeName = ICloudSyncSchemaGuard.containsSecretPattern(macro.label)
                    ? macro.id
                    : macro.label
                warnings.append("Skipped syncing macro \"\(safeName)\": \(error.localizedDescription)")
            }
        }

        let localPayload = ICloudSyncPayload(
            schemaVersion: ICloudSyncConfig.schemaVersion,
            updatedAtEpochMs: nowEpochMs,
            profiles: syncedLocalProfiles,
            profileTombstones: ledger.profileTombstones,
            macros: syncedLocalMacros,
            macroTombstones: ledger.macroTombstones
        )

        _ = kvs.synchronize()
        let remotePayload: ICloudSyncPayload
        if let rawRemote = kvs.data(forKey: ICloudSyncConfig.kvsPayloadKey) {
            if let decoded = try? ICloudSyncSchemaGuard.decodeAndValidate(rawRemote) {
                remotePayload = decoded
            } else {
                // Corrupt or secret-tainted remote blob is discarded safely rather than
                // injecting unsafe fields into local stores.
                remotePayload = ICloudSyncPayload()
            }
        } else {
            remotePayload = ICloudSyncPayload()
        }

        let merged = ICloudSyncMerger.merge(
            local: localPayload,
            remote: remotePayload,
            nowEpochMs: nowEpochMs
        )

        let serialized = try ICloudSyncSchemaGuard.encodeAndValidate(merged)
        kvs.set(serialized, forKey: ICloudSyncConfig.kvsPayloadKey)
        _ = kvs.synchronize()

        // Reconcile canonical KVS profile IDs back to existing local profile IDs so
        // same-URL deduplication acts as a non-destructive rename on the local device.
        let localByID = Dictionary(uniqueKeysWithValues: localProfiles.map { ($0.id, $0) })
        let localByURL = Dictionary(uniqueKeysWithValues: localProfiles.map { ($0.urlString, $0) })
        let mergedCanonicalIDs = Set(merged.profiles.map(\.id))

        var localIDByCanonical: [UUID: UUID] = [:]
        for (localID, canonicalID) in aliases where localByID[localID] != nil {
            localIDByCanonical[canonicalID] = localID
        }

        var nextAliases: [UUID: UUID] = [:]
        var profilesOut: [ServerProfile] = []
        var usedLocalIDs: Set<UUID> = []

        for record in merged.profiles {
            guard var profile = try? record.toServerProfile() else { continue }
            if let existingLocalID = localIDByCanonical[record.id],
               !usedLocalIDs.contains(existingLocalID) {
                if let rebound = try? ServerProfile(
                    id: existingLocalID,
                    name: profile.name,
                    urlString: profile.urlString,
                    kind: profile.kind,
                    lastVersion: nil,
                    lastConnectedAt: nil,
                    createdAt: profile.createdAt,
                    updatedAtEpochMs: profile.updatedAtEpochMs,
                    colorTag: profile.colorTag,
                    hostColorTags: profile.hostColorTags
                ) {
                    profile = rebound
                    if existingLocalID != record.id {
                        nextAliases[existingLocalID] = record.id
                    }
                }
            } else if localByID[record.id] == nil,
                      let localSameURL = localByURL[record.urlString],
                      !mergedCanonicalIDs.contains(localSameURL.id),
                      !usedLocalIDs.contains(localSameURL.id),
                      localSameURL.origin == profile.origin,
                      localSameURL.urlString == profile.urlString {
                if let rebound = try? ServerProfile(
                    id: localSameURL.id,
                    name: profile.name,
                    urlString: profile.urlString,
                    kind: profile.kind,
                    lastVersion: nil,
                    lastConnectedAt: nil,
                    createdAt: localSameURL.createdAt,
                    updatedAtEpochMs: profile.updatedAtEpochMs,
                    colorTag: profile.colorTag,
                    hostColorTags: profile.hostColorTags
                ) {
                    profile = rebound
                    nextAliases[localSameURL.id] = record.id
                }
            }
            usedLocalIDs.insert(profile.id)
            profilesOut.append(profile)
        }

        lock.lock()
        saveTombstonesLocked(ICloudSyncTombstoneLedger(
            profileTombstones: merged.profileTombstones,
            macroTombstones: merged.macroTombstones
        ))
        saveProfileAliasesLocked(nextAliases)
        lock.unlock()

        let macrosOut = merged.macros.map { $0.toTerminalMacro() }

        return ICloudSyncResult(
            mergedProfiles: profilesOut,
            mergedMacros: macrosOut,
            payload: merged,
            serializedByteCount: serialized.count,
            syncedAtEpochMs: nowEpochMs,
            excludedLocalMacroIDs: excludedLocalMacroIDs,
            warnings: warnings
        )
    }

    private func loadTombstonesLocked() -> ICloudSyncTombstoneLedger {
        guard let data = defaults.data(forKey: tombstonesKey),
              let decoded = try? JSONDecoder().decode(ICloudSyncTombstoneLedger.self, from: data) else {
            return ICloudSyncTombstoneLedger()
        }
        return decoded
    }

    private func saveTombstonesLocked(_ ledger: ICloudSyncTombstoneLedger) {
        if let encoded = try? JSONEncoder().encode(ledger) {
            defaults.set(encoded, forKey: tombstonesKey)
        }
    }

    private func loadProfileAliasesLocked() -> [UUID: UUID] {
        guard let data = defaults.data(forKey: profileAliasesKey),
              let raw = try? JSONDecoder().decode([String: String].self, from: data) else {
            return [:]
        }
        var out: [UUID: UUID] = [:]
        for (k, v) in raw {
            if let localID = UUID(uuidString: k), let canonicalID = UUID(uuidString: v) {
                out[localID] = canonicalID
            }
        }
        return out
    }

    private func saveProfileAliasesLocked(_ aliases: [UUID: UUID]) {
        if aliases.isEmpty {
            defaults.removeObject(forKey: profileAliasesKey)
            return
        }
        let raw = Dictionary(uniqueKeysWithValues: aliases.map {
            ($0.key.uuidString.lowercased(), $0.value.uuidString.lowercased())
        })
        if let encoded = try? JSONEncoder().encode(raw) {
            defaults.set(encoded, forKey: profileAliasesKey)
        }
    }
}
