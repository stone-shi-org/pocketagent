import Combine
import Foundation

public enum ServerStoreError: Error, Equatable, LocalizedError, Sendable {
    case invalidURL(ServerURLValidationError)
    case duplicateURL(String)
    case notFound

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let error):
            return error.errorDescription
        case .duplicateURL(let url):
            return "A server with URL \(url) is already saved."
        case .notFound:
            return "The selected server could not be found."
        }
    }
}

public protocol ServerStorePersistence: Sendable {
    func load() -> Data?
    func save(_ data: Data)
}

public final class UserDefaultsServerStorePersistence: ServerStorePersistence, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = "com.shifamily.pocketagent.servers.v1") {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> Data? {
        defaults.data(forKey: key)
    }

    public func save(_ data: Data) {
        defaults.set(data, forKey: key)
    }
}

public final class InMemoryServerStorePersistence: ServerStorePersistence, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Data?

    public init(initialData: Data? = nil) {
        self.storage = initialData
    }

    public func load() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    public func save(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        storage = data
    }
}

private struct PersistedServerState: Codable {
    var profiles: [ServerProfile]
    var activeProfileID: UUID?
}

/// Describes a saved server profile whose normalized URL/origin changed during an
/// iCloud merge or remote sync update.
public struct ServerProfileOriginChange: Equatable, Sendable {
    public let previous: ServerProfile
    public let updated: ServerProfile

    public init(previous: ServerProfile, updated: ServerProfile) {
        self.previous = previous
        self.updated = updated
    }

    public var profileID: UUID { updated.id }
    public var oldOrigin: Origin? { previous.origin }
    public var newOrigin: Origin? { updated.origin }
}

/// Deterministic diff computed when `ServerStore.applyMergedProfiles(_:)` replaces
/// the local profile list so lifecycle cleanup runs for every removed profile
/// (including same-URL ID replacements) and every origin-changed profile.
public struct ServerProfileMergeDiff: Equatable, Sendable {
    public let removedProfiles: [ServerProfile]
    public let originChangedProfiles: [ServerProfileOriginChange]
    public let previousActiveProfileID: UUID?
    public let remainingProfiles: [ServerProfile]

    public init(
        removedProfiles: [ServerProfile] = [],
        originChangedProfiles: [ServerProfileOriginChange] = [],
        previousActiveProfileID: UUID? = nil,
        remainingProfiles: [ServerProfile] = []
    ) {
        self.removedProfiles = removedProfiles
        self.originChangedProfiles = originChangedProfiles
        self.previousActiveProfileID = previousActiveProfileID
        self.remainingProfiles = remainingProfiles
    }

    public var hasLifecycleChanges: Bool {
        !removedProfiles.isEmpty || !originChangedProfiles.isEmpty
    }
}

/// Lifecycle cleanup seam invoked when saved server profiles are removed (including
/// ID replacement during merge deduplication) or changed to a different origin.
@MainActor
public protocol ServerProfileCleanupHandling: AnyObject {
    func handleServerDeleted(
        _ profile: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    )
    func handleServerOriginChanged(
        previous: ServerProfile,
        updated: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    )
}

/// Manages the ordered list of saved PocketAgent servers and the active selection.
@MainActor
public final class ServerStore: ObservableObject {
    @Published public private(set) var profiles: [ServerProfile]
    @Published public private(set) var activeProfileID: UUID?
    /// Optional cleanup handler invoked automatically by `applyMergedProfiles(_:)`
    /// whenever synced merges delete profiles, replace profile IDs, or change URLs.
    public weak var cleanupHandler: (any ServerProfileCleanupHandling)?

    private let persistence: ServerStorePersistence

    public init(persistence: ServerStorePersistence = UserDefaultsServerStorePersistence()) {
        self.persistence = persistence
        if let data = persistence.load(),
           let decoded = try? JSONDecoder().decode(PersistedServerState.self, from: data) {
            self.profiles = decoded.profiles
            if let activeID = decoded.activeProfileID,
               decoded.profiles.contains(where: { $0.id == activeID }) {
                self.activeProfileID = activeID
            } else {
                self.activeProfileID = decoded.profiles.first?.id
            }
        } else {
            self.profiles = []
            self.activeProfileID = nil
        }
    }

    public var activeProfile: ServerProfile? {
        guard let activeProfileID else { return nil }
        return profiles.first { $0.id == activeProfileID }
    }

    public func profile(id: UUID) -> ServerProfile? {
        profiles.first { $0.id == id }
    }

    public func profile(matchingURL rawURL: String) -> ServerProfile? {
        guard let normalized = try? ServerURLNormalizer.normalize(rawURL) else { return nil }
        return profiles.first { $0.urlString == normalized }
    }

    @discardableResult
    public func add(
        id: UUID = UUID(),
        name: String,
        urlString: String,
        kind: ServerKind = .unknown,
        lastVersion: String? = nil,
        select: Bool = true
    ) throws -> ServerProfile {
        let now = Date()
        let profile: ServerProfile
        do {
            profile = try ServerProfile(
                id: id,
                name: name,
                urlString: urlString,
                kind: kind,
                lastVersion: lastVersion,
                createdAt: now,
                updatedAtEpochMs: Int64(now.timeIntervalSince1970 * 1000)
            )
        } catch let error as ServerURLValidationError {
            throw ServerStoreError.invalidURL(error)
        }

        if profiles.contains(where: { $0.urlString == profile.urlString }) {
            throw ServerStoreError.duplicateURL(profile.urlString)
        }

        profiles.append(profile)
        if select || activeProfileID == nil {
            activeProfileID = profile.id
        }
        persist()
        return profile
    }

    @discardableResult
    public func update(
        id: UUID,
        name: String,
        urlString: String,
        kind: ServerKind? = nil,
        lastVersion: String? = nil
    ) throws -> ServerProfile {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else {
            throw ServerStoreError.notFound
        }

        let normalized: String
        do {
            normalized = try ServerURLNormalizer.normalize(urlString)
        } catch let error as ServerURLValidationError {
            throw ServerStoreError.invalidURL(error)
        }

        if profiles.contains(where: { $0.id != id && $0.urlString == normalized }) {
            throw ServerStoreError.duplicateURL(normalized)
        }

        var updated = profiles[index]
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.name = trimmedName.isEmpty ? ServerURLNormalizer.defaultDisplayName(for: normalized) : trimmedName
        updated.urlString = normalized
        if let kind {
            updated.kind = kind
        }
        if let lastVersion {
            updated.lastVersion = lastVersion
        }
        updated.updatedAtEpochMs = Int64(Date().timeIntervalSince1970 * 1000)
        profiles[index] = updated
        persist()
        return updated
    }

    public func updateProbeMetadata(
        id: UUID,
        kind: ServerKind? = nil,
        version: String? = nil,
        connectedAt: Date? = nil
    ) {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { return }
        var updated = profiles[index]
        if let kind, kind != .unknown {
            updated.kind = kind
        }
        if let version {
            updated.lastVersion = version
        }
        if let connectedAt {
            updated.lastConnectedAt = connectedAt
        }
        profiles[index] = updated
        persist()
    }

    /// Reorders profiles using the same `(fromOffsets, toOffset)` semantics as SwiftUI `List.onMove`.
    public func move(fromOffsets source: IndexSet, toOffset destination: Int) {
        let validSource = source.filter { profiles.indices.contains($0) }.sorted()
        guard !validSource.isEmpty else { return }

        let moving = validSource.map { profiles[$0] }
        let clampedDestination = max(0, min(destination, profiles.count))
        let removedBeforeDestination = validSource.filter { $0 < clampedDestination }.count
        let insertIndex = clampedDestination - removedBeforeDestination

        for index in validSource.reversed() {
            profiles.remove(at: index)
        }
        profiles.insert(contentsOf: moving, at: max(0, min(insertIndex, profiles.count)))
        persist()
    }

    public func delete(id: UUID) {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { return }
        delete(atOffsets: IndexSet(integer: index))
    }

    public func delete(atOffsets offsets: IndexSet) {
        let sorted = offsets.filter { profiles.indices.contains($0) }.sorted()
        guard !sorted.isEmpty else { return }

        let wasActiveDeleted = activeProfileID.map { id in
            sorted.contains { profiles[$0].id == id }
        } ?? false
        let firstDeletedIndex = sorted[0]

        for index in sorted.reversed() {
            profiles.remove(at: index)
        }

        if wasActiveDeleted {
            if profiles.isEmpty {
                activeProfileID = nil
            } else {
                let fallbackIndex = min(firstDeletedIndex, profiles.count - 1)
                activeProfileID = profiles[fallbackIndex].id
            }
        }
        persist()
    }

    @discardableResult
    public func select(id: UUID?) -> Bool {
        guard let id else {
            activeProfileID = nil
            persist()
            return true
        }
        guard profiles.contains(where: { $0.id == id }) else {
            return false
        }
        activeProfileID = id
        persist()
        return true
    }

    /// Replaces the saved list with a deterministically merged profile array (e.g. from
    /// opt-in `PaidRelease` iCloud KVS sync) while preserving device-local metadata
    /// (`lastVersion`, `lastConnectedAt`, and `activeProfileID` when still present and
    /// same-origin) and running lifecycle cleanup for every removed profile (including
    /// changed profile IDs) and every origin-changed profile.
    @discardableResult
    public func applyMergedProfiles(
        _ merged: [ServerProfile],
        cleanupHandler overrideHandler: (any ServerProfileCleanupHandling)? = nil
    ) -> ServerProfileMergeDiff {
        let oldProfiles = profiles
        let oldActiveID = activeProfileID
        let existingByID = Dictionary(uniqueKeysWithValues: oldProfiles.map { ($0.id, $0) })
        let existingByURL = Dictionary(uniqueKeysWithValues: oldProfiles.map { ($0.urlString, $0) })

        var next: [ServerProfile] = []
        var seenURLs: Set<String> = []
        var seenIDs: Set<UUID> = []
        for incoming in merged {
            guard !seenIDs.contains(incoming.id),
                  !seenURLs.contains(incoming.urlString) else {
                continue
            }
            var resolved = incoming
            if let local = existingByID[incoming.id] ?? existingByURL[incoming.urlString],
               local.origin == incoming.origin && local.urlString == incoming.urlString {
                if resolved.lastVersion == nil {
                    resolved.lastVersion = local.lastVersion
                }
                if resolved.lastConnectedAt == nil {
                    resolved.lastConnectedAt = local.lastConnectedAt
                }
                if resolved.kind == .unknown && local.kind != .unknown {
                    resolved.kind = local.kind
                }
            }
            seenIDs.insert(resolved.id)
            seenURLs.insert(resolved.urlString)
            next.append(resolved)
        }

        let nextByID = Dictionary(uniqueKeysWithValues: next.map { ($0.id, $0) })
        var removedProfiles: [ServerProfile] = []
        var originChangedProfiles: [ServerProfileOriginChange] = []
        for old in oldProfiles {
            if let updated = nextByID[old.id] {
                if old.origin != updated.origin || old.urlString != updated.urlString {
                    originChangedProfiles.append(
                        ServerProfileOriginChange(previous: old, updated: updated)
                    )
                }
            } else {
                // Covers both remote deletions and same-URL ID replacements so orphaned
                // ID-keyed local state (mTLS metadata, capture queue, offline notes,
                // hints, Spotlight, push, cookies) is always cleaned up.
                removedProfiles.append(old)
            }
        }

        profiles = next
        if let activeID = activeProfileID,
           next.contains(where: { $0.id == activeID }) {
            // Keep existing active selection.
        } else if let prevActiveURL = activeProfileID.flatMap({ existingByID[$0]?.urlString }),
                  let matchedByURL = next.first(where: { $0.urlString == prevActiveURL }) {
            activeProfileID = matchedByURL.id
        } else {
            activeProfileID = next.first?.id
        }
        persist()

        let diff = ServerProfileMergeDiff(
            removedProfiles: removedProfiles,
            originChangedProfiles: originChangedProfiles,
            previousActiveProfileID: oldActiveID,
            remainingProfiles: next
        )

        if let handler = overrideHandler ?? self.cleanupHandler {
            for removed in diff.removedProfiles {
                handler.handleServerDeleted(
                    removed,
                    remainingProfiles: next,
                    wasActive: removed.id == oldActiveID
                )
            }
            for change in diff.originChangedProfiles {
                handler.handleServerOriginChanged(
                    previous: change.previous,
                    updated: change.updated,
                    remainingProfiles: next,
                    wasActive: change.profileID == oldActiveID
                )
            }
        }

        return diff
    }

    private func persist() {
        let state = PersistedServerState(profiles: profiles, activeProfileID: activeProfileID)
        if let encoded = try? JSONEncoder().encode(state) {
            persistence.save(encoded)
        }
    }
}
