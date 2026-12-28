import Foundation

/// Constants and hard caps for the opt-in Offline Notes & Knowledge Studio Reader (`PA-352`).
///
/// Privacy & security invariants:
/// - **Strictly OFF by default** (`enabledDefaultsKey` defaults to `false`).
/// - Stores ONLY Markdown notes & Knowledge Studio lesson metadata — NEVER
///   terminal logs, chat transcripts, or secrets.
/// - Stored strictly inside app-private Application Support (NOT the App Group)
///   with iOS `NSFileProtectionComplete` (`.completeFileProtection`) and
///   `isExcludedFromBackup = true` so note bodies never enter iCloud backups
///   and stay encrypted while the device is locked.
/// - Wiped immediately per server on logout or server deletion, and wiped
///   completely across all servers when the opt-in toggle is turned off.
public enum OfflineNotesLimits {
    public static let enabledDefaultsKey = "com.shifamily.pocketagent.offlineNotes.enabled.v1"
    public static let cacheDirectoryName = "PocketAgentOfflineNotes"

    public static let maxNotesPerServer = 50
    public static let maxBytesPerServer = 10 * 1024 * 1024 // 10 MiB
    public static let maxServerIDLength = 128
    public static let maxVaultIDLength = 128
    public static let maxHostIDLength = 128
    public static let maxTitleLength = 120
    public static let maxVaultNameLength = 120
    public static let maxTrackLength = 120
    public static let maxPathLength = 512
    public static let maxVersionLength = 128
    public static let minVersionLength = 8
    /// Single-note markdown ceiling matching the 64 KB JS<->Swift bridge budget
    /// (leaves headroom for JSON envelope & metadata fields).
    public static let maxBridgeMarkdownBytes = 56 * 1024
    public static let minMasteryLevel = 0
    public static let maxMasteryLevel = 4
    public static let maxStudyQueueItems = 200
    public static let maxStudySyncAttempts = 5
}

/// Validated `syncOfflineNote` bridge payload.
public struct OfflineNoteSyncRequest: Codable, Equatable, Hashable, Sendable {
    public let serverId: String
    public let hostId: String?
    public let vaultId: String
    public let vaultName: String?
    public let path: String
    public let title: String
    public let markdown: String
    public let version: String?
    public let mastery: Int?
    public let lastReviewed: String?
    public let nextReview: String?
    public let track: String?
    public let trackTitle: String?
    public let updatedAtMs: Int64
    public let truncated: Bool

    public init(
        serverId: String,
        hostId: String? = nil,
        vaultId: String,
        vaultName: String? = nil,
        path: String,
        title: String,
        markdown: String,
        version: String? = nil,
        mastery: Int? = nil,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        track: String? = nil,
        trackTitle: String? = nil,
        updatedAtMs: Int64,
        truncated: Bool = false
    ) {
        self.serverId = serverId
        self.hostId = hostId
        self.vaultId = vaultId
        self.vaultName = vaultName
        self.path = path
        self.title = title
        self.markdown = markdown
        self.version = version
        self.mastery = mastery
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.track = track
        self.trackTitle = trackTitle
        self.updatedAtMs = updatedAtMs
        self.truncated = truncated
    }
}

/// Reason attached to `pocketagent:native-offline-notes-resync`.
public enum OfflineNotesResyncReason: String, Codable, Equatable, Hashable, Sendable {
    case enabled
    case unlocked
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-offline-notes-resync')`.
public struct OfflineNotesResyncEventPayload: Codable, Equatable, Sendable {
    public let reason: OfflineNotesResyncReason

    public init(reason: OfflineNotesResyncReason) {
        self.reason = reason
    }
}

/// Strict allowlist validator for `syncOfflineNote` bridge messages.
public enum OfflineNoteRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "serverId",
        "hostId",
        "vaultId",
        "vaultName",
        "path",
        "title",
        "markdown",
        "version",
        "mastery",
        "lastReviewed",
        "nextReview",
        "track",
        "trackTitle",
        "updatedAt",
        "truncated",
    ]

    public static func isValidOpaqueID(_ value: String, maxLength: Int = 128) -> Bool {
        guard !value.isEmpty,
              value.utf8.count <= maxLength,
              !value.contains("..") else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
    }

    public static func isValidISODate(_ value: String) -> Bool {
        guard value.count == 10 else { return false }
        let chars = Array(value)
        guard chars[4] == "-", chars[7] == "-" else { return false }
        let yStr = String(chars[0...3])
        let mStr = String(chars[5...6])
        let dStr = String(chars[8...9])
        guard let y = Int(yStr), let m = Int(mStr), let d = Int(dStr),
              (1970...2999).contains(y), (1...12).contains(m), (1...31).contains(d) else {
            return false
        }
        return true
    }

    /// Validates that `raw` is a clean vault-relative Markdown path (`.md` or `.markdown`)
    /// with zero traversal (`..`), zero `.obsidian/` or `.git/` segments, and zero control chars.
    public static func normalizeMarkdownPath(_ raw: String) -> String? {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= OfflineNotesLimits.maxPathLength,
              !trimmed.hasPrefix("/"),
              !trimmed.hasSuffix("/"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !segments.isEmpty else { return nil }
        for seg in segments {
            if seg.isEmpty || seg == "." || seg == ".." {
                return nil
            }
            let lower = seg.lowercased()
            if lower == ".obsidian" || lower == ".git" {
                return nil
            }
        }
        let lowerPath = trimmed.lowercased()
        guard lowerPath.hasSuffix(".md") || lowerPath.hasSuffix(".markdown") else {
            return nil
        }
        return trimmed
    }

    public static func normalizeSingleLine(_ raw: String, maxScalars: Int) -> String? {
        guard raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.unicodeScalars.count <= maxScalars,
              trimmed.count <= maxScalars else {
            return nil
        }
        return trimmed
    }

    /// Validates and returns a clean optimistic-concurrency note version (`baseVersion`),
    /// returning `nil` when missing, empty, too short/long, or containing disallowed characters.
    public static func sanitizeVersion(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= OfflineNotesLimits.minVersionLength,
              trimmed.count <= OfflineNotesLimits.maxVersionLength,
              trimmed.unicodeScalars.allSatisfy({
                  ($0 >= "A" && $0 <= "Z")
                      || ($0 >= "a" && $0 <= "z")
                      || ($0 >= "0" && $0 <= "9")
                      || $0 == "_" || $0 == "-"
              }) else {
            return nil
        }
        return trimmed
    }

    public static func decode(from rawDict: [String: Any]) throws -> OfflineNoteSyncRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawServerID = rawDict["serverId"] as? String else {
            throw BridgeMessageError.invalidField("serverId")
        }
        let serverID = rawServerID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard SpotlightRequestValidator.isValidServerID(serverID) else {
            throw BridgeMessageError.invalidField("serverId")
        }

        let hostID: String?
        if let rawHost = rawDict["hostId"], !(rawHost is NSNull) {
            guard let hostString = rawHost as? String else {
                throw BridgeMessageError.invalidField("hostId")
            }
            let trimmed = hostString.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                hostID = nil
            } else {
                guard isValidOpaqueID(trimmed, maxLength: OfflineNotesLimits.maxHostIDLength) else {
                    throw BridgeMessageError.invalidField("hostId")
                }
                hostID = trimmed
            }
        } else {
            hostID = nil
        }

        guard let rawVaultID = rawDict["vaultId"] as? String else {
            throw BridgeMessageError.invalidField("vaultId")
        }
        let vaultID = rawVaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOpaqueID(vaultID, maxLength: OfflineNotesLimits.maxVaultIDLength) else {
            throw BridgeMessageError.invalidField("vaultId")
        }

        let vaultName: String?
        if let rawVaultName = rawDict["vaultName"], !(rawVaultName is NSNull) {
            guard let nameStr = rawVaultName as? String else {
                throw BridgeMessageError.invalidField("vaultName")
            }
            let trimmed = nameStr.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                vaultName = nil
            } else {
                guard let clean = normalizeSingleLine(trimmed, maxScalars: OfflineNotesLimits.maxVaultNameLength) else {
                    throw BridgeMessageError.invalidField("vaultName")
                }
                vaultName = clean
            }
        } else {
            vaultName = nil
        }

        guard let rawPath = rawDict["path"] as? String,
              let path = normalizeMarkdownPath(rawPath) else {
            throw BridgeMessageError.invalidField("path")
        }

        guard let rawTitle = rawDict["title"] as? String,
              let title = normalizeSingleLine(rawTitle, maxScalars: OfflineNotesLimits.maxTitleLength) else {
            throw BridgeMessageError.invalidField("title")
        }

        guard let markdown = rawDict["markdown"] as? String,
              !markdown.contains("\0"),
              markdown.utf8.count <= OfflineNotesLimits.maxBridgeMarkdownBytes else {
            throw BridgeMessageError.invalidField("markdown")
        }

        let version: String?
        if let rawVersion = rawDict["version"], !(rawVersion is NSNull) {
            guard let versionStr = rawVersion as? String else {
                throw BridgeMessageError.invalidField("version")
            }
            let trimmed = versionStr.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                version = nil
            } else {
                guard trimmed.count >= OfflineNotesLimits.minVersionLength,
                      trimmed.count <= OfflineNotesLimits.maxVersionLength,
                      trimmed.unicodeScalars.allSatisfy({
                          ($0 >= "A" && $0 <= "Z")
                              || ($0 >= "a" && $0 <= "z")
                              || ($0 >= "0" && $0 <= "9")
                              || $0 == "_" || $0 == "-"
                      }) else {
                    throw BridgeMessageError.invalidField("version")
                }
                version = trimmed
            }
        } else {
            version = nil
        }

        let mastery: Int?
        if let rawMastery = rawDict["mastery"], !(rawMastery is NSNull) {
            guard let number = rawMastery as? NSNumber,
                  CFGetTypeID(number) != CFBooleanGetTypeID() else {
                throw BridgeMessageError.invalidField("mastery")
            }
            let doubleVal = number.doubleValue
            guard doubleVal.isFinite,
                  doubleVal.rounded(.towardZero) == doubleVal,
                  doubleVal >= Double(OfflineNotesLimits.minMasteryLevel),
                  doubleVal <= Double(OfflineNotesLimits.maxMasteryLevel) else {
                throw BridgeMessageError.invalidField("mastery")
            }
            mastery = Int(doubleVal)
        } else {
            mastery = nil
        }

        let lastReviewed: String?
        if let rawLast = rawDict["lastReviewed"], !(rawLast is NSNull) {
            guard let str = rawLast as? String else {
                throw BridgeMessageError.invalidField("lastReviewed")
            }
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                lastReviewed = nil
            } else {
                guard isValidISODate(trimmed) else {
                    throw BridgeMessageError.invalidField("lastReviewed")
                }
                lastReviewed = trimmed
            }
        } else {
            lastReviewed = nil
        }

        let nextReview: String?
        if let rawNext = rawDict["nextReview"], !(rawNext is NSNull) {
            guard let str = rawNext as? String else {
                throw BridgeMessageError.invalidField("nextReview")
            }
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                nextReview = nil
            } else {
                guard isValidISODate(trimmed) else {
                    throw BridgeMessageError.invalidField("nextReview")
                }
                nextReview = trimmed
            }
        } else {
            nextReview = nil
        }

        let track: String?
        if let rawTrack = rawDict["track"], !(rawTrack is NSNull) {
            guard let str = rawTrack as? String else {
                throw BridgeMessageError.invalidField("track")
            }
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                track = nil
            } else {
                guard let clean = normalizeSingleLine(trimmed, maxScalars: OfflineNotesLimits.maxTrackLength) else {
                    throw BridgeMessageError.invalidField("track")
                }
                track = clean
            }
        } else {
            track = nil
        }

        let trackTitle: String?
        if let rawTrackTitle = rawDict["trackTitle"], !(rawTrackTitle is NSNull) {
            guard let str = rawTrackTitle as? String else {
                throw BridgeMessageError.invalidField("trackTitle")
            }
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                trackTitle = nil
            } else {
                guard let clean = normalizeSingleLine(trimmed, maxScalars: OfflineNotesLimits.maxTrackLength) else {
                    throw BridgeMessageError.invalidField("trackTitle")
                }
                trackTitle = clean
            }
        } else {
            trackTitle = nil
        }

        let updatedAtMs: Int64
        if let rawUpdated = rawDict["updatedAt"], !(rawUpdated is NSNull) {
            if let number = rawUpdated as? NSNumber,
               CFGetTypeID(number) != CFBooleanGetTypeID() {
                let d = number.doubleValue
                guard d.isFinite, d >= 0, d <= Double(Int64.max / 2) else {
                    throw BridgeMessageError.invalidField("updatedAt")
                }
                updatedAtMs = Int64(d.rounded(.towardZero))
            } else if let isoStr = rawUpdated as? String {
                let formatter = ISO8601DateFormatter()
                formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                let fallbackFormatter = ISO8601DateFormatter()
                if let parsed = formatter.date(from: isoStr) ?? fallbackFormatter.date(from: isoStr) {
                    updatedAtMs = Int64(max(0, parsed.timeIntervalSince1970 * 1000))
                } else {
                    throw BridgeMessageError.invalidField("updatedAt")
                }
            } else {
                throw BridgeMessageError.invalidField("updatedAt")
            }
        } else {
            throw BridgeMessageError.invalidField("updatedAt")
        }

        let truncated: Bool
        if let rawTruncated = rawDict["truncated"], !(rawTruncated is NSNull) {
            guard let number = rawTruncated as? NSNumber,
                  CFGetTypeID(number) == CFBooleanGetTypeID() else {
                throw BridgeMessageError.invalidField("truncated")
            }
            truncated = number.boolValue
        } else {
            truncated = false
        }

        return OfflineNoteSyncRequest(
            serverId: serverID,
            hostId: hostID,
            vaultId: vaultID,
            vaultName: vaultName,
            path: path,
            title: title,
            markdown: markdown,
            version: version,
            mastery: mastery,
            lastReviewed: lastReviewed,
            nextReview: nextReview,
            track: track,
            trackTitle: trackTitle,
            updatedAtMs: updatedAtMs,
            truncated: truncated
        )
    }
}

/// Cached Markdown note + optional Knowledge Studio lesson metadata.
public struct OfflineCachedNote: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let serverId: String
    public let hostId: String?
    public let vaultId: String
    public let vaultName: String?
    public let path: String
    public var title: String
    public var markdown: String
    public var version: String?
    public var mastery: Int?
    public var lastReviewed: String?
    public var nextReview: String?
    public var track: String?
    public var trackTitle: String?
    public var updatedAtMs: Int64
    public var cachedAt: Date
    public var lastAccessedAt: Date
    public var truncated: Bool
    public var approximateBytes: Int

    public init(
        id: String,
        serverId: String,
        hostId: String? = nil,
        vaultId: String,
        vaultName: String? = nil,
        path: String,
        title: String,
        markdown: String,
        version: String? = nil,
        mastery: Int? = nil,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        track: String? = nil,
        trackTitle: String? = nil,
        updatedAtMs: Int64,
        cachedAt: Date = Date(),
        lastAccessedAt: Date = Date(),
        truncated: Bool = false,
        approximateBytes: Int? = nil
    ) {
        self.id = id
        self.serverId = serverId
        self.hostId = hostId
        self.vaultId = vaultId
        self.vaultName = vaultName
        self.path = path
        self.title = title
        self.markdown = markdown
        self.version = version
        self.mastery = mastery
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.track = track
        self.trackTitle = trackTitle
        self.updatedAtMs = updatedAtMs
        self.cachedAt = cachedAt
        self.lastAccessedAt = lastAccessedAt
        self.truncated = truncated
        self.approximateBytes = approximateBytes ?? Self.estimateBytes(
            title: title,
            path: path,
            markdown: markdown,
            vaultName: vaultName,
            track: track,
            trackTitle: trackTitle
        )
    }

    public var isStudyLesson: Bool {
        mastery != nil || track != nil || nextReview != nil || lastReviewed != nil
    }

    public static func makeNoteID(hostId: String?, vaultId: String, path: String) -> String {
        let canonical = "\(hostId ?? "")|\(vaultId)|\(path)"
        return CaptureQueueDedup.fnv1a128Hex(Data(canonical.utf8))
    }

    public static func estimateBytes(
        title: String,
        path: String,
        markdown: String,
        vaultName: String?,
        track: String?,
        trackTitle: String?
    ) -> Int {
        title.utf8.count
            + path.utf8.count
            + markdown.utf8.count
            + (vaultName?.utf8.count ?? 0)
            + (track?.utf8.count ?? 0)
            + (trackTitle?.utf8.count ?? 0)
            + 256
    }

    public static func masteryDisplayName(for level: Int) -> String {
        switch level {
        case 0: return "Unseen"
        case 1: return "Intuition"
        case 2: return "Core Mechanics"
        case 3: return "Applied / Coded"
        case 4: return "Teach-ready"
        default: return "Level \(level)"
        }
    }
}

/// Summary statistics for cached offline notes belonging to a server.
public struct OfflineNotesCacheStats: Equatable, Sendable {
    public let noteCount: Int
    public let lessonCount: Int
    public let totalBytes: Int

    public init(noteCount: Int = 0, lessonCount: Int = 0, totalBytes: Int = 0) {
        self.noteCount = noteCount
        self.lessonCount = lessonCount
        self.totalBytes = totalBytes
    }
}

private struct OfflineNotesIndexEnvelope: Codable {
    var version: Int = 1
    var entries: [OfflineNoteMetadataEntry]
}

private struct OfflineNoteMetadataEntry: Codable, Equatable {
    let id: String
    let serverId: String
    let hostId: String?
    let vaultId: String
    let vaultName: String?
    let path: String
    var title: String
    var version: String?
    var mastery: Int?
    var lastReviewed: String?
    var nextReview: String?
    var track: String?
    var trackTitle: String?
    var updatedAtMs: Int64
    var cachedAt: Date
    var lastAccessedAt: Date
    var truncated: Bool
    var approximateBytes: Int
    let bodyFileName: String
}

/// Opt-in, data-protected, per-server LRU disk cache for recently opened Markdown
/// notes and Knowledge Studio lesson metadata.
///
/// - Strictly OFF by default (`isEnabled == false`). Calling `upsert` while disabled
///   is a strict no-op and writes zero files.
/// - Files are written with `.completeFileProtection` on iOS and marked
///   `isExcludedFromBackup = true`.
/// - Enforces both `maxNotesPerServer` (default 50) and `maxBytesPerServer` (default 10 MiB)
///   using least-recently-used eviction.
public final class OfflineNotesCache: @unchecked Sendable {
    public let rootDirectoryURL: URL
    public let maxNotesPerServer: Int
    public let maxBytesPerServer: Int

    private let lock = NSLock()
    private let fileManager = FileManager.default
    private let defaults: UserDefaults
    private let enabledKey: String

    public init(
        rootDirectoryURL: URL? = nil,
        defaults: UserDefaults = .standard,
        enabledKey: String = OfflineNotesLimits.enabledDefaultsKey,
        maxNotesPerServer: Int = OfflineNotesLimits.maxNotesPerServer,
        maxBytesPerServer: Int = OfflineNotesLimits.maxBytesPerServer
    ) {
        self.rootDirectoryURL = (rootDirectoryURL ?? Self.defaultRootDirectoryURL()).standardizedFileURL
        self.defaults = defaults
        self.enabledKey = enabledKey
        self.maxNotesPerServer = max(1, maxNotesPerServer)
        self.maxBytesPerServer = max(1024, maxBytesPerServer)
    }

    public static func defaultRootDirectoryURL(fileManager: FileManager = .default) -> URL {
        if let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            return appSupport.appendingPathComponent(OfflineNotesLimits.cacheDirectoryName, isDirectory: true)
        }
        return fileManager.temporaryDirectory.appendingPathComponent(OfflineNotesLimits.cacheDirectoryName, isDirectory: true)
    }

    /// Opt-in toggle — strictly `false` by default until the user enables it.
    public var isEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return defaults.bool(forKey: enabledKey)
    }

    /// Enables or disables offline note caching. Disabling immediately wipes every
    /// cached note across all servers from disk.
    public func setEnabled(_ enabled: Bool) {
        lock.lock()
        defer { lock.unlock() }
        defaults.set(enabled, forKey: enabledKey)
        if !enabled {
            wipeAllLocked()
        }
    }

    /// Caches or updates a validated Markdown note for `serverID`.
    /// Strict no-op returning `nil` when the opt-in toggle is OFF.
    @discardableResult
    public func upsert(
        _ request: OfflineNoteSyncRequest,
        forServerID serverID: String,
        now: Date = Date()
    ) -> OfflineCachedNote? {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else {
            return nil
        }
        let normalizedServerID = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(normalizedServerID),
              let cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(request.path) else {
            return nil
        }

        let noteID = OfflineCachedNote.makeNoteID(
            hostId: request.hostId,
            vaultId: request.vaultId,
            path: cleanPath
        )
        let bodyData = Data(request.markdown.utf8)
        let entryBytes = OfflineCachedNote.estimateBytes(
            title: request.title,
            path: cleanPath,
            markdown: request.markdown,
            vaultName: request.vaultName,
            track: request.track,
            trackTitle: request.trackTitle
        )
        // Refuse storing a single entry that by itself exceeds the per-server byte budget.
        guard entryBytes <= maxBytesPerServer else {
            return nil
        }

        let serverDir = serverDirectoryURL(forNormalizedServerID: normalizedServerID)
        let bodiesDir = serverDir.appendingPathComponent("bodies", isDirectory: true)
        let bodyFileName = "\(noteID).md"
        let bodyURL = bodiesDir.appendingPathComponent(bodyFileName, isDirectory: false)

        do {
            try ensureProtectedExcludedDirectory(rootDirectoryURL)
            try ensureProtectedExcludedDirectory(serverDir)
            try ensureProtectedExcludedDirectory(bodiesDir)
            try writeProtectedExcluded(bodyData, to: bodyURL)

            var index = loadIndexLocked(forNormalizedServerID: normalizedServerID)
            let cachedAt: Date
            if let existingIdx = index.entries.firstIndex(where: { $0.id == noteID }) {
                cachedAt = index.entries[existingIdx].cachedAt
                index.entries.remove(at: existingIdx)
            } else {
                cachedAt = now
            }

            let entry = OfflineNoteMetadataEntry(
                id: noteID,
                serverId: normalizedServerID,
                hostId: request.hostId,
                vaultId: request.vaultId,
                vaultName: request.vaultName,
                path: cleanPath,
                title: request.title,
                version: request.version,
                mastery: request.mastery,
                lastReviewed: request.lastReviewed,
                nextReview: request.nextReview,
                track: request.track,
                trackTitle: request.trackTitle,
                updatedAtMs: request.updatedAtMs,
                cachedAt: cachedAt,
                lastAccessedAt: now,
                truncated: request.truncated,
                approximateBytes: entryBytes,
                bodyFileName: bodyFileName
            )
            index.entries.append(entry)

            evictLRULocked(&index, bodiesDir: bodiesDir, protectedID: noteID)
            try saveIndexLocked(index, forNormalizedServerID: normalizedServerID)

            return OfflineCachedNote(
                id: entry.id,
                serverId: entry.serverId,
                hostId: entry.hostId,
                vaultId: entry.vaultId,
                vaultName: entry.vaultName,
                path: entry.path,
                title: entry.title,
                markdown: request.markdown,
                version: entry.version,
                mastery: entry.mastery,
                lastReviewed: entry.lastReviewed,
                nextReview: entry.nextReview,
                track: entry.track,
                trackTitle: entry.trackTitle,
                updatedAtMs: entry.updatedAtMs,
                cachedAt: entry.cachedAt,
                lastAccessedAt: entry.lastAccessedAt,
                truncated: entry.truncated,
                approximateBytes: entry.approximateBytes
            )
        } catch {
            return nil
        }
    }

    /// Lists cached notes for `serverID` sorted most-recently-accessed first.
    /// Returns `[]` whenever the opt-in toggle is OFF.
    public func notes(forServerID serverID: String) -> [OfflineCachedNote] {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else { return [] }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return [] }

        let index = loadIndexLocked(forNormalizedServerID: key)
        let bodiesDir = serverDirectoryURL(forNormalizedServerID: key)
            .appendingPathComponent("bodies", isDirectory: true)

        var result: [OfflineCachedNote] = []
        result.reserveCapacity(index.entries.count)
        for entry in index.entries {
            let bodyURL = bodiesDir.appendingPathComponent(entry.bodyFileName, isDirectory: false)
            guard let data = try? Data(contentsOf: bodyURL),
                  let markdown = String(data: data, encoding: .utf8) else {
                continue
            }
            result.append(OfflineCachedNote(
                id: entry.id,
                serverId: entry.serverId,
                hostId: entry.hostId,
                vaultId: entry.vaultId,
                vaultName: entry.vaultName,
                path: entry.path,
                title: entry.title,
                markdown: markdown,
                version: entry.version,
                mastery: entry.mastery,
                lastReviewed: entry.lastReviewed,
                nextReview: entry.nextReview,
                track: entry.track,
                trackTitle: entry.trackTitle,
                updatedAtMs: entry.updatedAtMs,
                cachedAt: entry.cachedAt,
                lastAccessedAt: entry.lastAccessedAt,
                truncated: entry.truncated,
                approximateBytes: entry.approximateBytes
            ))
        }
        return result.sorted { lhs, rhs in
            if lhs.lastAccessedAt != rhs.lastAccessedAt {
                return lhs.lastAccessedAt > rhs.lastAccessedAt
            }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
    }

    /// Marks a cached note as recently accessed (updating LRU order) and returns it.
    @discardableResult
    public func touch(
        noteID: String,
        forServerID serverID: String,
        now: Date = Date()
    ) -> OfflineCachedNote? {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else { return nil }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return nil }

        var index = loadIndexLocked(forNormalizedServerID: key)
        guard let pos = index.entries.firstIndex(where: { $0.id == noteID }) else { return nil }
        index.entries[pos].lastAccessedAt = now
        let entry = index.entries[pos]
        try? saveIndexLocked(index, forNormalizedServerID: key)

        let bodyURL = serverDirectoryURL(forNormalizedServerID: key)
            .appendingPathComponent("bodies", isDirectory: true)
            .appendingPathComponent(entry.bodyFileName, isDirectory: false)
        guard let data = try? Data(contentsOf: bodyURL),
              let markdown = String(data: data, encoding: .utf8) else {
            return nil
        }
        return OfflineCachedNote(
            id: entry.id,
            serverId: entry.serverId,
            hostId: entry.hostId,
            vaultId: entry.vaultId,
            vaultName: entry.vaultName,
            path: entry.path,
            title: entry.title,
            markdown: markdown,
            version: entry.version,
            mastery: entry.mastery,
            lastReviewed: entry.lastReviewed,
            nextReview: entry.nextReview,
            track: entry.track,
            trackTitle: entry.trackTitle,
            updatedAtMs: entry.updatedAtMs,
            cachedAt: entry.cachedAt,
            lastAccessedAt: entry.lastAccessedAt,
            truncated: entry.truncated,
            approximateBytes: entry.approximateBytes
        )
    }

    /// Updates cached Knowledge Studio mastery / review / version metadata in place
    /// (called after local offline edit or confirmed server sync).
    public func updateLessonMetadata(
        forServerID serverID: String,
        hostId: String?,
        vaultId: String,
        path: String,
        mastery: Int?,
        lastReviewed: String?,
        nextReview: String?,
        version: String? = nil
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else { return }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return }

        let noteID = OfflineCachedNote.makeNoteID(hostId: hostId, vaultId: vaultId, path: path)
        var index = loadIndexLocked(forNormalizedServerID: key)
        guard let pos = index.entries.firstIndex(where: { $0.id == noteID }) else { return }
        if let mastery {
            index.entries[pos].mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, mastery))
        }
        if let lastReviewed {
            index.entries[pos].lastReviewed = lastReviewed
        }
        if let nextReview {
            index.entries[pos].nextReview = nextReview
        }
        if let version, !version.isEmpty {
            index.entries[pos].version = version
        }
        try? saveIndexLocked(index, forNormalizedServerID: key)
    }

    /// Returns the cached SHA-256 note version for `(serverID, hostId, vaultId, path)`
    /// without reading the Markdown body from disk.
    public func cachedVersion(
        forServerID serverID: String,
        hostId: String?,
        vaultId: String,
        path: String
    ) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else { return nil }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return nil }
        let noteID = OfflineCachedNote.makeNoteID(hostId: hostId, vaultId: vaultId, path: path)
        let index = loadIndexLocked(forNormalizedServerID: key)
        return index.entries.first(where: { $0.id == noteID })?.version
    }

    public func stats(forServerID serverID: String) -> OfflineNotesCacheStats {
        lock.lock()
        defer { lock.unlock() }
        guard defaults.bool(forKey: enabledKey) else { return OfflineNotesCacheStats() }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return OfflineNotesCacheStats() }
        let index = loadIndexLocked(forNormalizedServerID: key)
        let lessons = index.entries.filter {
            $0.mastery != nil || $0.track != nil || $0.nextReview != nil || $0.lastReviewed != nil
        }.count
        let totalBytes = index.entries.reduce(0) { $0 + $1.approximateBytes }
        return OfflineNotesCacheStats(
            noteCount: index.entries.count,
            lessonCount: lessons,
            totalBytes: totalBytes
        )
    }

    /// Immediately wipes all cached notes for `serverID`.
    public func wipeServer(serverID: String) {
        lock.lock()
        defer { lock.unlock() }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(key) else { return }
        let dir = serverDirectoryURL(forNormalizedServerID: key)
        try? fileManager.removeItem(at: dir)
    }

    /// Immediately wipes all cached notes for all servers from disk.
    public func wipeAll() {
        lock.lock()
        defer { lock.unlock() }
        wipeAllLocked()
    }

    /// Returns the per-server directory URL for tests inspecting backup exclusion / cleanup.
    public func serverDirectoryURL(forServerID serverID: String) -> URL {
        serverDirectoryURL(forNormalizedServerID: serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    // MARK: - Internal helpers

    private func wipeAllLocked() {
        try? fileManager.removeItem(at: rootDirectoryURL)
    }

    private func serverDirectoryURL(forNormalizedServerID key: String) -> URL {
        rootDirectoryURL.appendingPathComponent(key, isDirectory: true)
    }

    private func indexURL(forNormalizedServerID key: String) -> URL {
        serverDirectoryURL(forNormalizedServerID: key).appendingPathComponent("index.json", isDirectory: false)
    }

    private func loadIndexLocked(forNormalizedServerID key: String) -> OfflineNotesIndexEnvelope {
        let url = indexURL(forNormalizedServerID: key)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(OfflineNotesIndexEnvelope.self, from: data) else {
            return OfflineNotesIndexEnvelope(entries: [])
        }
        return decoded
    }

    private func saveIndexLocked(_ index: OfflineNotesIndexEnvelope, forNormalizedServerID key: String) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(index)
        try writeProtectedExcluded(data, to: indexURL(forNormalizedServerID: key))
    }

    private func evictLRULocked(
        _ index: inout OfflineNotesIndexEnvelope,
        bodiesDir: URL,
        protectedID: String
    ) {
        func totalBytes() -> Int {
            index.entries.reduce(0) { $0 + $1.approximateBytes }
        }
        while index.entries.count > maxNotesPerServer || totalBytes() > maxBytesPerServer {
            // Find the least recently accessed entry other than the newly inserted one.
            let candidate = index.entries
                .enumerated()
                .filter { $0.element.id != protectedID }
                .min { lhs, rhs in
                    if lhs.element.lastAccessedAt != rhs.element.lastAccessedAt {
                        return lhs.element.lastAccessedAt < rhs.element.lastAccessedAt
                    }
                    return lhs.element.id < rhs.element.id
                }
            guard let victim = candidate else { break }
            let removed = index.entries.remove(at: victim.offset)
            let bodyURL = bodiesDir.appendingPathComponent(removed.bodyFileName, isDirectory: false)
            try? fileManager.removeItem(at: bodyURL)
        }
    }

    private func ensureProtectedExcludedDirectory(_ dirURL: URL) throws {
        var mutableURL = dirURL
        try MacFileProtection.createProtectedDirectory(at: mutableURL, fileManager: fileManager)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
    }

    private func writeProtectedExcluded(_ data: Data, to fileURL: URL) throws {
        var mutableURL = fileURL
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtection]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try data.write(to: mutableURL, options: options)
        MacFileProtection.protectFile(at: mutableURL, fileManager: fileManager)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
    }
}

// MARK: - Offline Study Sync Queue (`PATCH /api/notes/vaults/:id/learning/mastery`)

public enum OfflineStudySyncStatus: String, Codable, Equatable, Hashable, Sendable {
    case pending
    case conflict
    case failedRetryable = "failed_retryable"
    case failedPermanent = "failed_permanent"
}

/// Queued offline Knowledge Studio mastery / review-date update waiting to flush
/// to `PATCH /api/notes/vaults/:id/learning/mastery` with `baseVersion` conflict awareness.
public struct QueuedMasteryUpdate: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let serverId: String
    public let hostId: String?
    public let vaultId: String
    public let path: String
    public var noteTitle: String
    public var mastery: Int
    public var lastReviewed: String?
    public var nextReview: String?
    /// SHA-256 note version captured when the note was cached; nil only after
    /// explicit user conflict override ("Apply Mine").
    public var baseVersion: String?
    /// Monotonically increasing local edit revision bumped on every merge/update
    /// so an in-flight flush completion never deletes or clobbers a newer tap.
    public var revision: Int
    public var status: OfflineStudySyncStatus
    public var attemptCount: Int
    public var lastError: String?
    public var conflictServerVersion: String?
    public var conflictActorLabel: String?
    public let createdAt: Date
    public var updatedAt: Date
    /// Serialized origin (`scheme://host[:port]`) where this offline study edit was made.
    public var originSerialized: String?
    /// Non-secret display label of the originating server.
    public var serverLabel: String?
    /// Non-nil when the originating server was removed or changed to a different origin.
    /// Detached updates are NEVER silently deleted and NEVER flushed to a different origin.
    public var detachedFromServerReason: String?

    private enum CodingKeys: String, CodingKey {
        case id
        case serverId
        case hostId
        case vaultId
        case path
        case noteTitle
        case mastery
        case lastReviewed
        case nextReview
        case baseVersion
        case revision
        case status
        case attemptCount
        case lastError
        case conflictServerVersion
        case conflictActorLabel
        case createdAt
        case updatedAt
        case originSerialized
        case serverLabel
        case detachedFromServerReason
    }

    public init(
        id: UUID = UUID(),
        serverId: String,
        hostId: String? = nil,
        vaultId: String,
        path: String,
        noteTitle: String,
        mastery: Int,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        baseVersion: String? = nil,
        revision: Int = 1,
        status: OfflineStudySyncStatus = .pending,
        attemptCount: Int = 0,
        lastError: String? = nil,
        conflictServerVersion: String? = nil,
        conflictActorLabel: String? = nil,
        createdAt: Date = Date(),
        updatedAt: Date? = nil,
        originSerialized: String? = nil,
        serverLabel: String? = nil,
        detachedFromServerReason: String? = nil
    ) {
        self.id = id
        self.serverId = serverId.lowercased()
        self.hostId = hostId
        self.vaultId = vaultId
        self.path = path
        self.noteTitle = noteTitle
        self.mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, mastery))
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.baseVersion = baseVersion
        self.revision = max(1, revision)
        self.status = status
        self.attemptCount = max(0, attemptCount)
        self.lastError = lastError
        self.conflictServerVersion = conflictServerVersion
        self.conflictActorLabel = conflictActorLabel
        self.createdAt = createdAt
        self.updatedAt = updatedAt ?? createdAt
        self.originSerialized = originSerialized?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.serverLabel = serverLabel
        self.detachedFromServerReason = detachedFromServerReason
    }

    /// Backward-compatible decoder defaulting `revision` to `1` for persisted queue
    /// entries written before revision tracking was added.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(UUID.self, forKey: .id)
        self.serverId = try container.decode(String.self, forKey: .serverId).lowercased()
        self.hostId = try container.decodeIfPresent(String.self, forKey: .hostId)
        self.vaultId = try container.decode(String.self, forKey: .vaultId)
        self.path = try container.decode(String.self, forKey: .path)
        self.noteTitle = try container.decode(String.self, forKey: .noteTitle)
        let rawMastery = try container.decode(Int.self, forKey: .mastery)
        self.mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, rawMastery))
        self.lastReviewed = try container.decodeIfPresent(String.self, forKey: .lastReviewed)
        self.nextReview = try container.decodeIfPresent(String.self, forKey: .nextReview)
        self.baseVersion = try container.decodeIfPresent(String.self, forKey: .baseVersion)
        let rawRevision = try container.decodeIfPresent(Int.self, forKey: .revision) ?? 1
        self.revision = max(1, rawRevision)
        self.status = try container.decode(OfflineStudySyncStatus.self, forKey: .status)
        self.attemptCount = max(0, try container.decode(Int.self, forKey: .attemptCount))
        self.lastError = try container.decodeIfPresent(String.self, forKey: .lastError)
        self.conflictServerVersion = try container.decodeIfPresent(String.self, forKey: .conflictServerVersion)
        self.conflictActorLabel = try container.decodeIfPresent(String.self, forKey: .conflictActorLabel)
        self.createdAt = try container.decode(Date.self, forKey: .createdAt)
        self.updatedAt = try container.decode(Date.self, forKey: .updatedAt)
        self.originSerialized = try container.decodeIfPresent(String.self, forKey: .originSerialized)?.lowercased()
        self.serverLabel = try container.decodeIfPresent(String.self, forKey: .serverLabel)
        self.detachedFromServerReason = try container.decodeIfPresent(String.self, forKey: .detachedFromServerReason)
    }

    public var isDetachedFromServer: Bool {
        detachedFromServerReason != nil
    }

    public var noteKey: String {
        "\(serverId)|\(hostId ?? "")|\(vaultId)|\(path)"
    }
}

/// Outcome of attempting to sync one `QueuedMasteryUpdate` to the server.
public enum StudyMasterySyncOutcome: Equatable, Sendable {
    case succeeded(newVersion: String, mastery: Int, lastReviewed: String?, nextReview: String?)
    case versionConflict(serverVersion: String?, actorLabel: String?, message: String)
    case needsAuth
    case connectivityFailure(String)
    case retryableFailure(String)
    case permanentFailure(String)
}

/// Summary report returned after flushing `OfflineStudySyncQueue`.
public struct StudySyncFlushReport: Equatable, Sendable {
    public let attempted: Int
    public let succeeded: Int
    public let conflicts: Int
    public let retryableFailures: Int
    public let permanentFailures: Int
    public let pausedForAuth: Bool
    public let pausedForOffline: Bool
    public let remainingPending: Int

    public init(
        attempted: Int = 0,
        succeeded: Int = 0,
        conflicts: Int = 0,
        retryableFailures: Int = 0,
        permanentFailures: Int = 0,
        pausedForAuth: Bool = false,
        pausedForOffline: Bool = false,
        remainingPending: Int = 0
    ) {
        self.attempted = attempted
        self.succeeded = succeeded
        self.conflicts = conflicts
        self.retryableFailures = retryableFailures
        self.permanentFailures = permanentFailures
        self.pausedForAuth = pausedForAuth
        self.pausedForOffline = pausedForOffline
        self.remainingPending = remainingPending
    }
}

/// Pure request builder matching `PATCH /api/notes/vaults/:id/learning/mastery`
/// (`UpdateNoteMasteryRequest` in `packages/protocol/src/notes.ts`).
public enum StudyMasteryRequestBuilder {
    public static func makePatchRequest(
        baseURLString: String,
        update: QueuedMasteryUpdate,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(update.path) else {
            return nil
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        let encodedVault = update.vaultId.addingPercentEncoding(withAllowedCharacters: allowed) ?? update.vaultId
        let prefix = CaptureRequestBuilder.hostPrefix(for: update.hostId)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encodedVault)/learning/mastery") else {
            return nil
        }

        struct PatchBody: Encodable {
            let path: String
            let mastery: Int
            let lastReviewed: String?
            let nextReview: String?
            let baseVersion: String?
        }

        let body = PatchBody(
            path: cleanPath,
            mastery: update.mastery,
            lastReviewed: update.lastReviewed,
            nextReview: update.nextReview,
            baseVersion: update.baseVersion
        )

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "PATCH"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let encoded = try? encoder.encode(body) else { return nil }
        req.httpBody = encoded
        return req
    }

    public static func parseResponse(statusCode: Int, data: Data) -> StudyMasterySyncOutcome {
        if (200...299).contains(statusCode) {
            struct SuccessBody: Decodable {
                let version: String
                let mastery: Int
                let lastReviewed: String?
                let nextReview: String?
            }
            if let parsed = try? JSONDecoder().decode(SuccessBody.self, from: data) {
                return .succeeded(
                    newVersion: parsed.version,
                    mastery: parsed.mastery,
                    lastReviewed: parsed.lastReviewed,
                    nextReview: parsed.nextReview
                )
            }
            return .permanentFailure("Unexpected server response for mastery update.")
        }

        if statusCode == 401 || statusCode == 403 {
            return .needsAuth
        }

        struct ErrorEnvelope: Decodable {
            struct ConflictDetail: Decodable {
                let currentVersion: String?
                let actorLabel: String?
            }
            struct Inner: Decodable {
                let code: String?
                let message: String?
                let conflict: ConflictDetail?
            }
            let error: Inner?
        }
        let decodedErr = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
        let errCode = decodedErr?.error?.code
        let errMessage = decodedErr?.error?.message ?? "HTTP \(statusCode)"

        if statusCode == 409 && (errCode == "version_conflict" || errCode == nil) {
            return .versionConflict(
                serverVersion: decodedErr?.error?.conflict?.currentVersion,
                actorLabel: decodedErr?.error?.conflict?.actorLabel,
                message: errMessage
            )
        }

        if statusCode == 408 || statusCode == 429 || (500...599).contains(statusCode) {
            return .retryableFailure(errMessage)
        }

        return .permanentFailure(errMessage)
    }
}

/// Transport seam for flushing `OfflineStudySyncQueue` (reuses `SameOriginRedirectDelegate`
/// in production so session cookies are strictly sent only to the configured origin).
public protocol StudyMasteryTransport: Sendable {
    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome
}

public struct URLSessionStudyMasteryTransport: StudyMasteryTransport, @unchecked Sendable {
    private let configuration: URLSessionConfiguration
    private let cookieProvider: SessionCookieProvider

    public init(
        configuration: URLSessionConfiguration? = nil,
        cookieProvider: SessionCookieProvider
    ) {
        if let configuration {
            self.configuration = configuration
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.timeoutIntervalForRequest = 20
            cfg.timeoutIntervalForResource = 30
            self.configuration = cfg
        }
        self.cookieProvider = cookieProvider
    }

    public func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .permanentFailure("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            return .needsAuth
        }
        guard let request = StudyMasteryRequestBuilder.makePatchRequest(
            baseURLString: profile.urlString,
            update: update,
            cookieHeader: cookieHeader
        ),
              let targetURL = request.url,
              originGuard.isSameOriginNavigation(url: targetURL) else {
            return .permanentFailure("Could not construct safe mastery request.")
        }

        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await session.data(for: request)
            if delegate.didBlockCrossOriginRedirect {
                return .permanentFailure("Refused unexpected cross-origin redirect.")
            }
            guard let http = response as? HTTPURLResponse else {
                return .connectivityFailure("No HTTP response from server.")
            }
            if (300...399).contains(http.statusCode),
               let location = http.value(forHTTPHeaderField: "Location"),
               let redirectURL = URL(string: location, relativeTo: targetURL)?.absoluteURL,
               !originGuard.isSameOriginNavigation(url: redirectURL) {
                return .permanentFailure("Refused unexpected cross-origin redirect.")
            }
            return StudyMasteryRequestBuilder.parseResponse(statusCode: http.statusCode, data: data)
        } catch {
            if delegate.didBlockCrossOriginRedirect {
                return .permanentFailure("Refused unexpected cross-origin redirect.")
            }
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain,
               [
                   NSURLErrorNotConnectedToInternet,
                   NSURLErrorTimedOut,
                   NSURLErrorCannotFindHost,
                   NSURLErrorCannotConnectToHost,
                   NSURLErrorNetworkConnectionLost,
                   NSURLErrorDNSLookupFailed,
                   NSURLErrorDataNotAllowed,
                   NSURLErrorInternationalRoamingOff,
               ].contains(nsErr.code) {
                return .connectivityFailure(error.localizedDescription)
            }
            return .retryableFailure(error.localizedDescription)
        }
    }
}

private struct StudySyncQueueEnvelope: Codable {
    var version: Int = 1
    var items: [QueuedMasteryUpdate]
}

/// Persistent, data-protected queue for offline Knowledge Studio mastery and review
/// updates with `baseVersion` conflict awareness and per-note coalescing.
public final class OfflineStudySyncQueue: @unchecked Sendable {
    public let queueFileURL: URL
    public let maxItems: Int

    private let lock = NSLock()
    private let fileManager = FileManager.default
    /// Single-flight guard keyed by normalized `serverId` so concurrent flushes
    /// can never double-send the same item.
    private var inFlightServerIDs: Set<String> = []

    public init(
        rootDirectoryURL: URL? = nil,
        maxItems: Int = OfflineNotesLimits.maxStudyQueueItems
    ) {
        let base = (rootDirectoryURL ?? OfflineNotesCache.defaultRootDirectoryURL()).standardizedFileURL
        self.queueFileURL = base.appendingPathComponent("study-sync-queue.json", isDirectory: false)
        self.maxItems = max(1, maxItems)
    }

    public func allItems(forServerID serverID: String? = nil) -> [QueuedMasteryUpdate] {
        lock.lock()
        defer { lock.unlock() }
        let items = loadEnvelopeLocked().items
        guard let serverID else { return items }
        let key = serverID.lowercased()
        return items.filter { $0.serverId == key && !$0.isDetachedFromServer }
    }

    public func detachedItems() -> [QueuedMasteryUpdate] {
        lock.lock()
        defer { lock.unlock() }
        return loadEnvelopeLocked().items
            .filter(\.isDetachedFromServer)
            .sorted { $0.createdAt < $1.createdAt }
    }

    /// Enqueues or coalesces a mastery/review update for `(serverId, hostId, vaultId, path)`.
    ///
    /// Coalescing preserves the original `baseVersion` so concurrent server edits
    /// since the note was cached are never silently overwritten.
    @discardableResult
    public func enqueue(
        serverId: String,
        hostId: String? = nil,
        vaultId: String,
        path: String,
        noteTitle: String,
        mastery: Int,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        baseVersion: String? = nil,
        originSerialized: String? = nil,
        serverLabel: String? = nil,
        now: Date = Date()
    ) -> QueuedMasteryUpdate? {
        guard let cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(path) else {
            return nil
        }
        let normalizedServerID = serverId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard SpotlightRequestValidator.isValidServerID(normalizedServerID),
              OfflineNoteRequestValidator.isValidOpaqueID(vaultId) else {
            return nil
        }

        lock.lock()
        defer { lock.unlock() }

        var envelope = loadEnvelopeLocked()
        let noteKey = "\(normalizedServerID)|\(hostId ?? "")|\(vaultId)|\(cleanPath)"

        if let existingIdx = envelope.items.firstIndex(where: { $0.noteKey == noteKey && !$0.isDetachedFromServer }) {
            var updated = envelope.items[existingIdx]
            updated.noteTitle = noteTitle
            updated.mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, mastery))
            if let lastReviewed {
                updated.lastReviewed = lastReviewed
            }
            if let nextReview {
                updated.nextReview = nextReview
            }
            if updated.baseVersion == nil, let baseVersion {
                updated.baseVersion = baseVersion
            }
            if updated.originSerialized == nil, let originSerialized {
                updated.originSerialized = originSerialized.lowercased()
            }
            if updated.serverLabel == nil, let serverLabel {
                updated.serverLabel = serverLabel
            }
            updated.revision += 1
            updated.status = .pending
            updated.attemptCount = 0
            updated.lastError = nil
            updated.conflictServerVersion = nil
            updated.conflictActorLabel = nil
            updated.updatedAt = now
            envelope.items[existingIdx] = updated
            try? saveEnvelopeLocked(envelope)
            return updated
        }

        guard envelope.items.count < maxItems else {
            return nil
        }

        let item = QueuedMasteryUpdate(
            serverId: normalizedServerID,
            hostId: hostId,
            vaultId: vaultId,
            path: cleanPath,
            noteTitle: noteTitle,
            mastery: mastery,
            lastReviewed: lastReviewed,
            nextReview: nextReview,
            baseVersion: baseVersion,
            revision: 1,
            status: .pending,
            createdAt: now,
            updatedAt: now,
            originSerialized: originSerialized,
            serverLabel: serverLabel
        )
        envelope.items.append(item)
        try? saveEnvelopeLocked(envelope)
        return item
    }

    /// Parks an existing queued mastery update into `.conflict` with the server's reported
    /// latest version so background flushes do not touch it until the user explicitly confirms,
    /// and so `resolveConflictApplyMine` always has the exact confirmed `conflictServerVersion`.
    @discardableResult
    public func parkConflict(
        id: UUID,
        serverVersion: String?,
        actorLabel: String?,
        message: String,
        now: Date = Date()
    ) -> QueuedMasteryUpdate? {
        lock.lock()
        defer { lock.unlock() }
        var envelope = loadEnvelopeLocked()
        guard let idx = envelope.items.firstIndex(where: { $0.id == id }) else { return nil }
        let trimmedVersion = serverVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
        envelope.items[idx].status = .conflict
        envelope.items[idx].conflictServerVersion = (trimmedVersion?.isEmpty == false) ? trimmedVersion : nil
        envelope.items[idx].conflictActorLabel = actorLabel
        envelope.items[idx].lastError = String(message.prefix(240))
        envelope.items[idx].updatedAt = now
        let updated = envelope.items[idx]
        try? saveEnvelopeLocked(envelope)
        return updated
    }

    /// Explicitly resolves a `409 version_conflict` by adopting `confirmedServerVersion`
    /// (or the persisted `conflictServerVersion`) as `baseVersion` so the user's chosen
    /// mastery applies against the version they confirmed without silently overwriting
    /// any newer server edit — strictly requires explicit user confirmation.
    @discardableResult
    public func resolveConflictApplyMine(
        id: UUID,
        confirmedServerVersion: String? = nil,
        now: Date = Date()
    ) -> QueuedMasteryUpdate? {
        lock.lock()
        defer { lock.unlock() }
        var envelope = loadEnvelopeLocked()
        guard let idx = envelope.items.firstIndex(where: { $0.id == id }) else { return nil }
        let trimmedConfirmed = confirmedServerVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetBaseVersion = (trimmedConfirmed?.isEmpty == false)
            ? trimmedConfirmed
            : envelope.items[idx].conflictServerVersion
        envelope.items[idx].baseVersion = targetBaseVersion
        envelope.items[idx].revision += 1
        envelope.items[idx].status = .pending
        envelope.items[idx].attemptCount = 0
        envelope.items[idx].lastError = nil
        envelope.items[idx].conflictServerVersion = nil
        envelope.items[idx].conflictActorLabel = nil
        envelope.items[idx].updatedAt = now
        let updated = envelope.items[idx]
        try? saveEnvelopeLocked(envelope)
        return updated
    }

    public func remove(id: UUID) {
        lock.lock()
        defer { lock.unlock() }
        var envelope = loadEnvelopeLocked()
        let before = envelope.items.count
        envelope.items.removeAll { $0.id == id }
        if envelope.items.count != before {
            if envelope.items.isEmpty {
                try? fileManager.removeItem(at: queueFileURL)
            } else {
                try? saveEnvelopeLocked(envelope)
            }
        }
    }

    /// Removes all non-detached queued updates (including parked `.conflict` items)
    /// belonging to `(serverId, hostId, vaultId, path)`. Returns the number removed.
    /// Writes nothing to disk when no matching entry exists or the queue file is absent.
    @discardableResult
    public func removeForNote(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String
    ) -> Int {
        lock.lock()
        defer { lock.unlock() }
        guard fileManager.fileExists(atPath: queueFileURL.path) else {
            return 0
        }
        let cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(path)
            ?? path.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedServerID = serverId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetKey = "\(normalizedServerID)|\(hostId ?? "")|\(vaultId)|\(cleanPath)"
        var envelope = loadEnvelopeLocked()
        let before = envelope.items.count
        envelope.items.removeAll { !$0.isDetachedFromServer && $0.noteKey == targetKey }
        let removed = before - envelope.items.count
        if removed > 0 {
            if envelope.items.isEmpty {
                try? fileManager.removeItem(at: queueFileURL)
            } else {
                try? saveEnvelopeLocked(envelope)
            }
        }
        return removed
    }

    /// Detaches unsent study updates bound to `serverID` when the server's origin changes
    /// or the server is deleted. Preserves unsent user study progress (never silently deleting
    /// it) while guaranteeing detached updates can never flush to a different origin.
    @discardableResult
    public func detachItemsFromServer(
        serverID: String,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        now: Date = Date()
    ) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let key = serverID.lowercased()
        var envelope = loadEnvelopeLocked()
        var count = 0
        for idx in envelope.items.indices where envelope.items[idx].serverId == key && !envelope.items[idx].isDetachedFromServer {
            if envelope.items[idx].originSerialized == nil {
                envelope.items[idx].originSerialized = previousOrigin?.serialized.lowercased()
            }
            if envelope.items[idx].serverLabel == nil {
                envelope.items[idx].serverLabel = previousProfileName
            }
            envelope.items[idx].detachedFromServerReason = reason
            envelope.items[idx].lastError = reason
            envelope.items[idx].updatedAt = now
            count += 1
        }
        if count > 0 {
            try? saveEnvelopeLocked(envelope)
        }
        return count
    }

    /// Explicitly discards all detached study updates belonging to removed or URL-changed servers.
    public func discardDetachedItems() {
        lock.lock()
        defer { lock.unlock() }
        var envelope = loadEnvelopeLocked()
        let before = envelope.items.count
        envelope.items.removeAll(where: \.isDetachedFromServer)
        if envelope.items.count != before {
            if envelope.items.isEmpty {
                try? fileManager.removeItem(at: queueFileURL)
            } else {
                try? saveEnvelopeLocked(envelope)
            }
        }
    }

    /// Wipes study updates for `serverID`.
    ///
    /// By default (`includeDetached == false`), preserves items detached from a removed
    /// or URL-changed server so logout (including right after an origin edit when the
    /// new origin is not yet signed in) never silently destroys preserved user edits;
    /// detached items are removed only via explicit `discardDetachedItems()`.
    public func wipeServer(serverID: String, includeDetached: Bool = false) {
        lock.lock()
        defer { lock.unlock() }
        let key = serverID.lowercased()
        var envelope = loadEnvelopeLocked()
        let before = envelope.items.count
        envelope.items.removeAll { item in
            item.serverId == key && (includeDetached || !item.isDetachedFromServer)
        }
        if envelope.items.count != before {
            if envelope.items.isEmpty {
                try? fileManager.removeItem(at: queueFileURL)
            } else {
                try? saveEnvelopeLocked(envelope)
            }
        }
    }

    /// Wipes queued study updates across all servers.
    ///
    /// By default (`includeDetached == false`), preserves detached items belonging to
    /// removed or URL-changed servers so toggling the offline cache OFF never silently
    /// destroys preserved unsent edits; detached items are removed only via explicit
    /// `discardDetachedItems()`.
    public func wipeAll(includeDetached: Bool = false) {
        lock.lock()
        defer { lock.unlock() }
        if includeDetached {
            try? fileManager.removeItem(at: queueFileURL)
            return
        }
        var envelope = loadEnvelopeLocked()
        let before = envelope.items.count
        envelope.items.removeAll { !$0.isDetachedFromServer }
        if envelope.items.isEmpty {
            try? fileManager.removeItem(at: queueFileURL)
        } else if envelope.items.count != before {
            try? saveEnvelopeLocked(envelope)
        }
    }

    /// Flushes due queued mastery updates for `profile` via `transport`.
    ///
    /// Guarantees:
    /// - Single-flight per `serverId` so concurrent flushes cannot double-send items.
    /// - Revision-checked completions on success, `409 version_conflict`, and all
    ///   failure paths so a newer local mastery tap made while a PATCH is in flight
    ///   is never deleted or clobbered by the older response: on success with a
    ///   newer local revision, the item remains `.pending` with `baseVersion`
    ///   advanced to the server's `newVersion` and the cache retains the newer
    ///   local values.
    /// - Never overwrites a `409 version_conflict` automatically — parks it in
    ///   `.conflict` until the user explicitly chooses **Apply Mine** or **Discard**.
    public func flush(
        for profile: ServerProfile,
        transport: StudyMasteryTransport,
        cache: OfflineNotesCache? = nil,
        now: Date = Date()
    ) async -> StudySyncFlushReport {
        let serverID = profile.id.uuidString.lowercased()
        guard acquireFlushSlot(forServerID: serverID) else {
            return StudySyncFlushReport(
                remainingPending: pendingCount(forServerID: serverID)
            )
        }
        defer { releaseFlushSlot(forServerID: serverID) }

        let dueIDs = allItems(forServerID: serverID)
            .filter { $0.status == .pending || $0.status == .failedRetryable }
            .map(\.id)
        guard !dueIDs.isEmpty else {
            return StudySyncFlushReport(
                remainingPending: pendingCount(forServerID: serverID)
            )
        }

        var attempted = 0
        var succeeded = 0
        var conflicts = 0
        var retryableFailures = 0
        var permanentFailures = 0
        var pausedForAuth = false
        var pausedForOffline = false

        let targetOrigin = profile.origin?.serialized.lowercased()
        for candidateID in dueIDs {
            if Task.isCancelled { break }
            // Re-read the latest queued snapshot right before sending so we send the
            // freshest revision (and skip items wiped/removed/detached while an earlier item ran).
            guard let sentItem = currentDueItem(id: candidateID, serverID: serverID) else {
                continue
            }
            if let boundOrigin = sentItem.originSerialized,
               let targetOrigin,
               boundOrigin != targetOrigin {
                _ = detachItemsFromServer(
                    serverID: serverID,
                    previousProfileName: sentItem.serverLabel ?? boundOrigin,
                    previousOrigin: Origin(urlString: boundOrigin),
                    reason: "Belongs to \(sentItem.serverLabel ?? boundOrigin) (\(boundOrigin)) — server URL changed. Discard explicitly when no longer needed.",
                    now: now
                )
                continue
            }
            let sentRevision = sentItem.revision
            attempted += 1
            let outcome = await transport.sync(update: sentItem, profile: profile)

            switch outcome {
            case .succeeded(let newVersion, let mastery, let lastReviewed, let nextReview):
                let handled = applySuccess(
                    sentItem: sentItem,
                    sentRevision: sentRevision,
                    serverID: serverID,
                    newVersion: newVersion,
                    mastery: mastery,
                    lastReviewed: lastReviewed,
                    nextReview: nextReview,
                    cache: cache
                )
                if handled {
                    succeeded += 1
                }

            case .versionConflict(let serverVersion, let actorLabel, let message):
                if applyConflictIfUnchanged(
                    id: sentItem.id,
                    expectedRevision: sentRevision,
                    serverVersion: serverVersion,
                    actorLabel: actorLabel,
                    message: message,
                    now: now
                ) {
                    conflicts += 1
                }

            case .needsAuth:
                markNeedsAuthIfUnchanged(
                    id: sentItem.id,
                    expectedRevision: sentRevision,
                    now: now
                )
                pausedForAuth = true

            case .connectivityFailure(let message):
                if markConnectivityFailureIfUnchanged(
                    id: sentItem.id,
                    expectedRevision: sentRevision,
                    message: message,
                    now: now
                ) {
                    retryableFailures += 1
                }
                pausedForOffline = true

            case .retryableFailure(let message):
                if let finalStatus = markRetryableFailureIfUnchanged(
                    id: sentItem.id,
                    expectedRevision: sentRevision,
                    message: message,
                    now: now
                ) {
                    if finalStatus == .failedPermanent {
                        permanentFailures += 1
                    } else {
                        retryableFailures += 1
                    }
                }

            case .permanentFailure(let message):
                if markPermanentFailureIfUnchanged(
                    id: sentItem.id,
                    expectedRevision: sentRevision,
                    message: message,
                    now: now
                ) {
                    permanentFailures += 1
                }
            }

            if pausedForAuth || pausedForOffline {
                break
            }
        }

        return StudySyncFlushReport(
            attempted: attempted,
            succeeded: succeeded,
            conflicts: conflicts,
            retryableFailures: retryableFailures,
            permanentFailures: permanentFailures,
            pausedForAuth: pausedForAuth,
            pausedForOffline: pausedForOffline,
            remainingPending: pendingCount(forServerID: serverID)
        )
    }

    // MARK: - Internal state transitions

    private func acquireFlushSlot(forServerID serverID: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if inFlightServerIDs.contains(serverID) {
            return false
        }
        inFlightServerIDs.insert(serverID)
        return true
    }

    private func releaseFlushSlot(forServerID serverID: String) {
        lock.lock()
        defer { lock.unlock() }
        inFlightServerIDs.remove(serverID)
    }

    public func pendingCount(forServerID serverID: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let key = serverID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return loadEnvelopeLocked().items.filter {
            $0.serverId == key
                && !$0.isDetachedFromServer
                && ($0.status == .pending || $0.status == .failedRetryable)
        }.count
    }

    private func currentDueItem(id: UUID, serverID: String) -> QueuedMasteryUpdate? {
        lock.lock()
        defer { lock.unlock() }
        guard let item = loadEnvelopeLocked().items.first(where: { $0.id == id && $0.serverId == serverID }),
              !item.isDetachedFromServer,
              item.status == .pending || item.status == .failedRetryable else {
            return nil
        }
        return item
    }

    /// Atomically applies a successful PATCH response under `lock`:
    /// - If the item's revision is unchanged, removes it and updates the cache with
    ///   the server's confirmed values + `newVersion`.
    /// - If a newer local edit bumped `revision` while the PATCH was in flight,
    ///   keeps the item `.pending` with `baseVersion = newVersion` and updates the
    ///   cache using the NEWER local values + `newVersion` so the tap is never lost
    ///   and the next flush does not hit a guaranteed 409.
    private func applySuccess(
        sentItem: QueuedMasteryUpdate,
        sentRevision: Int,
        serverID: String,
        newVersion: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        cache: OfflineNotesCache?
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        var envelope = loadEnvelopeLocked()
        guard let idx = envelope.items.firstIndex(where: { $0.id == sentItem.id }) else {
            // Item was wiped/discarded while in flight; do not revive or clobber cache.
            return false
        }

        var current = envelope.items[idx]
        if current.revision == sentRevision {
            envelope.items.remove(at: idx)
            if envelope.items.isEmpty {
                try? fileManager.removeItem(at: queueFileURL)
            } else {
                try? saveEnvelopeLocked(envelope)
            }
            cache?.updateLessonMetadata(
                forServerID: serverID,
                hostId: sentItem.hostId,
                vaultId: sentItem.vaultId,
                path: sentItem.path,
                mastery: mastery,
                lastReviewed: lastReviewed,
                nextReview: nextReview,
                version: newVersion
            )
            return true
        }

        // Newer local edit arrived while this PATCH was in flight.
        if !newVersion.isEmpty {
            current.baseVersion = newVersion
        }
        current.status = .pending
        current.attemptCount = 0
        current.lastError = nil
        current.conflictServerVersion = nil
        current.conflictActorLabel = nil
        envelope.items[idx] = current
        try? saveEnvelopeLocked(envelope)

        cache?.updateLessonMetadata(
            forServerID: serverID,
            hostId: current.hostId,
            vaultId: current.vaultId,
            path: current.path,
            mastery: current.mastery,
            lastReviewed: current.lastReviewed,
            nextReview: current.nextReview,
            version: newVersion.isEmpty ? nil : newVersion
        )
        return true
    }

    @discardableResult
    private func applyConflictIfUnchanged(
        id: UUID,
        expectedRevision: Int,
        serverVersion: String?,
        actorLabel: String?,
        message: String,
        now: Date
    ) -> Bool {
        updateItemIfRevisionMatches(id: id, expectedRevision: expectedRevision) { item in
            item.status = .conflict
            item.conflictServerVersion = serverVersion
            item.conflictActorLabel = actorLabel
            item.lastError = String(message.prefix(240))
            item.updatedAt = now
        }
    }

    private func markNeedsAuthIfUnchanged(id: UUID, expectedRevision: Int, now: Date) {
        updateItemIfRevisionMatches(id: id, expectedRevision: expectedRevision) { item in
            item.status = .pending
            item.lastError = "Sign in to PocketAgent to sync study updates."
            item.updatedAt = now
        }
    }

    @discardableResult
    private func markConnectivityFailureIfUnchanged(
        id: UUID,
        expectedRevision: Int,
        message: String,
        now: Date
    ) -> Bool {
        updateItemIfRevisionMatches(id: id, expectedRevision: expectedRevision) { item in
            item.status = .failedRetryable
            item.lastError = String(message.prefix(240))
            item.updatedAt = now
        }
    }

    @discardableResult
    private func markRetryableFailureIfUnchanged(
        id: UUID,
        expectedRevision: Int,
        message: String,
        now: Date
    ) -> OfflineStudySyncStatus? {
        var resulting: OfflineStudySyncStatus?
        let matched = updateItemIfRevisionMatches(id: id, expectedRevision: expectedRevision) { item in
            item.attemptCount += 1
            item.lastError = String(message.prefix(240))
            item.updatedAt = now
            if item.attemptCount >= OfflineNotesLimits.maxStudySyncAttempts {
                item.status = .failedPermanent
            } else {
                item.status = .failedRetryable
            }
            resulting = item.status
        }
        return matched ? resulting : nil
    }

    @discardableResult
    private func markPermanentFailureIfUnchanged(
        id: UUID,
        expectedRevision: Int,
        message: String,
        now: Date
    ) -> Bool {
        updateItemIfRevisionMatches(id: id, expectedRevision: expectedRevision) { item in
            item.status = .failedPermanent
            item.lastError = String(message.prefix(240))
            item.updatedAt = now
        }
    }

    @discardableResult
    private func updateItemIfRevisionMatches(
        id: UUID,
        expectedRevision: Int,
        mutate: (inout QueuedMasteryUpdate) -> Void
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var envelope = loadEnvelopeLocked()
        guard let idx = envelope.items.firstIndex(where: { $0.id == id }),
              envelope.items[idx].revision == expectedRevision else {
            return false
        }
        mutate(&envelope.items[idx])
        try? saveEnvelopeLocked(envelope)
        return true
    }

    private func loadEnvelopeLocked() -> StudySyncQueueEnvelope {
        guard let data = try? Data(contentsOf: queueFileURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(StudySyncQueueEnvelope.self, from: data) else {
            return StudySyncQueueEnvelope(items: [])
        }
        return decoded
    }

    private func saveEnvelopeLocked(_ envelope: StudySyncQueueEnvelope) throws {
        var dir = queueFileURL.deletingLastPathComponent()
        try MacFileProtection.createProtectedDirectory(at: dir, fileManager: fileManager)
        var dirValues = URLResourceValues()
        dirValues.isExcludedFromBackup = true
        try? dir.setResourceValues(dirValues)

        let data = try SharedContainerFileIO.makeEncoder().encode(envelope)
        var mutableURL = queueFileURL
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtection]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try data.write(to: mutableURL, options: options)
        MacFileProtection.protectFile(at: mutableURL, fileManager: fileManager)
        var fileValues = URLResourceValues()
        fileValues.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(fileValues)
    }
}
