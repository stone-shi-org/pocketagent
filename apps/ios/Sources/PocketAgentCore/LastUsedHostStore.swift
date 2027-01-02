import Foundation

// MARK: - Per-Device Last-Used Hub Host Persistence (PA-465)
//
// Shared by iOS/iPadOS (`PocketAgentCore`) and macOS (`PocketAgentCoreMac`).
//
// Storage & Security Invariants:
// - Persists ONLY the opaque `selectedHostID` keyed by `serverProfile.id` in strictly
//   app-private, device-local `UserDefaults` (`UserDefaults.standard` by default,
//   injectable for deterministic unit tests).
// - NEVER writes to App Group `UserDefaults`, iCloud (`NSUbiquitousKeyValueStore`),
//   CoreSpotlight, or logs.
// - Never persists host lists, sessions, chats, approvals, or credentials.
// - Survives cold launches and App Lock lock -> unlock cycles (callers refuse reads/writes
//   while locked via `AppLockPolicy`, while keeping the opaque host ID preference intact).
// - Cleared immediately for a profile on logout (`setAuthenticated(false)`), server delete
//   (`handleServerDeleted()`), and server URL/origin changes.

public enum LastUsedHostValidator {
    /// Bounded cap on stored server entries so preferences cannot grow unbounded.
    public static let maxEntries: Int = 64
    /// Default app-private `UserDefaults` key.
    public static let defaultStorageKey: String = "com.shifamily.pocketagent.lastUsedHubHostByServer.v1"

    /// Normalizes a server profile ID (`UUID.uuidString` or opaque string) to a canonical
    /// lowercase lookup key, rejecting empty, overlong, or control-character strings.
    public static func normalizeServerID(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 128,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        return trimmed
    }

    /// Validates an opaque Hub host ID using the same safe path-segment rules as
    /// `FastPathRouteBuilder` (rejecting empty, `.`, `..`, path/query/fragment delimiters,
    /// control characters, and values over 128 UTF-8 bytes).
    public static func sanitizeHostID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 128,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        return trimmed
    }
}

/// Persistence seam for the per-device last-used Hub host ID keyed by server profile ID.
public protocol LastUsedHostStoring: Sendable {
    func loadHostID(forServerID serverID: String) -> String?
    func saveHostID(_ hostID: String, forServerID serverID: String)
    func clearHostID(forServerID serverID: String)
    func clearAll()
}

public extension LastUsedHostStoring {
    func loadHostID(forServerID serverID: UUID) -> String? {
        loadHostID(forServerID: serverID.uuidString)
    }

    func saveHostID(_ hostID: String, forServerID serverID: UUID) {
        saveHostID(hostID, forServerID: serverID.uuidString)
    }

    func clearHostID(forServerID serverID: UUID) {
        clearHostID(forServerID: serverID.uuidString)
    }
}

/// Thread-safe in-memory implementation for isolated unit tests and default `NativeHomeStore`
/// initialization without polluting process-global `UserDefaults.standard`.
public final class InMemoryLastUsedHostStore: LastUsedHostStoring, @unchecked Sendable {
    private let lock = NSLock()
    private let maxEntries: Int
    private var entries: [String: String] = [:]

    public init(
        initialEntries: [String: String] = [:],
        maxEntries: Int = LastUsedHostValidator.maxEntries
    ) {
        self.maxEntries = max(1, maxEntries)
        for (rawServer, rawHost) in initialEntries {
            guard let server = LastUsedHostValidator.normalizeServerID(rawServer),
                  let host = LastUsedHostValidator.sanitizeHostID(rawHost) else {
                continue
            }
            entries[server] = host
        }
        pruneLocked(preserving: nil)
    }

    public func loadHostID(forServerID serverID: String) -> String? {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID) else { return nil }
        return lock.withLock {
            LastUsedHostValidator.sanitizeHostID(entries[key])
        }
    }

    public func saveHostID(_ hostID: String, forServerID serverID: String) {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID),
              let cleanHost = LastUsedHostValidator.sanitizeHostID(hostID) else {
            return
        }
        lock.withLock {
            entries[key] = cleanHost
            pruneLocked(preserving: key)
        }
    }

    public func clearHostID(forServerID serverID: String) {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID) else { return }
        lock.withLock {
            entries.removeValue(forKey: key)
        }
    }

    public func clearAll() {
        lock.withLock {
            entries.removeAll()
        }
    }

    private func pruneLocked(preserving preservedKey: String?) {
        guard entries.count > maxEntries else { return }
        let sortedKeys = entries.keys.sorted()
        var overflow = entries.count - maxEntries
        for key in sortedKeys where overflow > 0 {
            if key == preservedKey { continue }
            entries.removeValue(forKey: key)
            overflow -= 1
        }
    }
}

/// Strictly app-private, device-local `UserDefaults` persistence for last-used Hub host IDs
/// (`PA-465`). Never uses App Group suites, iCloud KVS, or Spotlight.
public final class UserDefaultsLastUsedHostStore: LastUsedHostStoring, @unchecked Sendable {
    public static let shared = UserDefaultsLastUsedHostStore(defaults: .standard)

    private let lock = NSLock()
    private let defaults: UserDefaults
    private let storageKey: String
    private let maxEntries: Int

    public init(
        defaults: UserDefaults = .standard,
        storageKey: String = LastUsedHostValidator.defaultStorageKey,
        maxEntries: Int = LastUsedHostValidator.maxEntries
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
        self.maxEntries = max(1, maxEntries)
    }

    public func loadHostID(forServerID serverID: String) -> String? {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID) else { return nil }
        return lock.withLock {
            let map = readSanitizedMapLocked()
            return map[key]
        }
    }

    public func saveHostID(_ hostID: String, forServerID serverID: String) {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID),
              let cleanHost = LastUsedHostValidator.sanitizeHostID(hostID) else {
            return
        }
        lock.withLock {
            var map = readSanitizedMapLocked()
            if map[key] == cleanHost { return }
            map[key] = cleanHost
            prune(&map, preserving: key)
            defaults.set(map, forKey: storageKey)
        }
    }

    public func clearHostID(forServerID serverID: String) {
        guard let key = LastUsedHostValidator.normalizeServerID(serverID) else { return }
        lock.withLock {
            var map = readSanitizedMapLocked()
            guard map.removeValue(forKey: key) != nil else { return }
            if map.isEmpty {
                defaults.removeObject(forKey: storageKey)
            } else {
                defaults.set(map, forKey: storageKey)
            }
        }
    }

    public func clearAll() {
        lock.withLock {
            defaults.removeObject(forKey: storageKey)
        }
    }

    private func readSanitizedMapLocked() -> [String: String] {
        guard let raw = defaults.dictionary(forKey: storageKey) else {
            return [:]
        }
        var result: [String: String] = [:]
        result.reserveCapacity(min(raw.count, maxEntries))
        for (rawKey, rawValue) in raw {
            guard let stringValue = rawValue as? String,
                  let key = LastUsedHostValidator.normalizeServerID(rawKey),
                  let cleanHost = LastUsedHostValidator.sanitizeHostID(stringValue) else {
                continue
            }
            result[key] = cleanHost
        }
        return result
    }

    private func prune(_ map: inout [String: String], preserving preservedKey: String?) {
        guard map.count > maxEntries else { return }
        let sortedKeys = map.keys.sorted()
        var overflow = map.count - maxEntries
        for key in sortedKeys where overflow > 0 {
            if key == preservedKey { continue }
            map.removeValue(forKey: key)
            overflow -= 1
        }
    }
}
