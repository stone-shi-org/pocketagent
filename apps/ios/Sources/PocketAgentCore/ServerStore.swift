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

/// Pure policy determining whether an authenticated, origin-validated `syncNavState`
/// bridge message should update a saved profile's `ServerKind` (PA-448).
///
/// Rules:
/// - Requires `isAuthenticated == true` and `sourceOrigin == profileOrigin` (non-nil).
/// - `payload.isHub == true` promotes any non-hub profile (`.unknown` or `.standalone`) to `.hub`.
/// - `payload.isHub == false` promotes to `.standalone` ONLY when `currentKind == .unknown`
///   and `payload != .empty` (ignoring the empty reset `apps/web` emits on logout immediately
///   before `setAuthenticated(false)`). Never downgrades a known `.hub` to `.standalone`.
public enum ServerKindReconciliationPolicy {
    public static func resolveFromNavState(
        currentKind: ServerKind,
        payload: NavStateSyncPayload,
        isAuthenticated: Bool,
        sourceOrigin: Origin?,
        profileOrigin: Origin?
    ) -> ServerKind? {
        guard isAuthenticated,
              let sourceOrigin,
              let profileOrigin,
              sourceOrigin == profileOrigin else {
            return nil
        }
        if payload.isHub {
            return currentKind != .hub ? .hub : nil
        }
        guard currentKind == .unknown, payload != .empty else {
            return nil
        }
        return .standalone
    }
}

private struct PersistedServerState: Codable {
    var profiles: [ServerProfile]
    var activeProfileID: UUID?
}

/// Classification of a server profile mutation used by `ServerLifecycleCleanupPolicy`
/// to decide what credentials/caches must be revoked while protecting unsent user data.
public enum ServerProfileMutationKind: Equatable, Hashable, Sendable {
    /// Same normalized origin (`scheme`, `host`, `port`) — covers display-name renames,
    /// kind updates, path-only URL edits, and same-URL iCloud ID reconciliation.
    /// Must revoke and discard NOTHING.
    case sameOriginMetadataOrPathEdit
    /// Normalized origin (`scheme`, `host`, or `port`) changed locally or via iCloud sync.
    case originChanged
    /// Profile truly removed (deleted locally or via iCloud tombstone; URL no longer
    /// present in the saved server list).
    case deleted
}

/// Deterministic, Foundation-only cleanup plan for server edits and deletions.
///
/// Data-safety invariants (PA-365 Round 2):
/// - Same-origin edits (label rename, kind change, path-only URL edit, or same-URL
///   iCloud ID reconciliation) revoke and discard NOTHING.
/// - Real origin changes and true deletions immediately revoke credentials and
///   read-only caches (mTLS identity, mirrored session cookies, APNs push registration,
///   Live Activities, cached offline note bodies, hints, entity cache, Spotlight,
///   Command Palette, Handoff, Diagnostics, widget snapshot, WebKit cache).
/// - Unsent user data (queued offline captures, active or pending meeting audio
///   recordings, and queued Knowledge Studio study updates) is NEVER silently deleted:
///   instead it is detached and bound to its original server label & origin so it can
///   never auto-flush to a different origin and stays visible for Export / explicit Discard.
public struct ServerCleanupPlan: Equatable, Hashable, Sendable {
    public let mutation: ServerProfileMutationKind
    public let revokeMTLSIdentity: Bool
    public let clearMirroredCookies: Bool
    public let unregisterPushAndLiveActivities: Bool
    public let clearReadOnlyCaches: Bool
    public let silentlyDeleteUnsentCaptures: Bool
    public let silentlyDeleteMeetingRecordings: Bool
    public let silentlyDeleteUnsentStudyUpdates: Bool
    public let detachUnsentDataToPreviousOrigin: Bool

    public init(
        mutation: ServerProfileMutationKind,
        revokeMTLSIdentity: Bool,
        clearMirroredCookies: Bool,
        unregisterPushAndLiveActivities: Bool,
        clearReadOnlyCaches: Bool,
        silentlyDeleteUnsentCaptures: Bool,
        silentlyDeleteMeetingRecordings: Bool,
        silentlyDeleteUnsentStudyUpdates: Bool,
        detachUnsentDataToPreviousOrigin: Bool
    ) {
        self.mutation = mutation
        self.revokeMTLSIdentity = revokeMTLSIdentity
        self.clearMirroredCookies = clearMirroredCookies
        self.unregisterPushAndLiveActivities = unregisterPushAndLiveActivities
        self.clearReadOnlyCaches = clearReadOnlyCaches
        self.silentlyDeleteUnsentCaptures = silentlyDeleteUnsentCaptures
        self.silentlyDeleteMeetingRecordings = silentlyDeleteMeetingRecordings
        self.silentlyDeleteUnsentStudyUpdates = silentlyDeleteUnsentStudyUpdates
        self.detachUnsentDataToPreviousOrigin = detachUnsentDataToPreviousOrigin
    }

    public var hasAnyAction: Bool {
        revokeMTLSIdentity
            || clearMirroredCookies
            || unregisterPushAndLiveActivities
            || clearReadOnlyCaches
            || silentlyDeleteUnsentCaptures
            || silentlyDeleteMeetingRecordings
            || silentlyDeleteUnsentStudyUpdates
            || detachUnsentDataToPreviousOrigin
    }
}

/// Pure Foundation decision policy for server profile edits, iCloud merge
/// reconciliation, and deletions.
public enum ServerLifecycleCleanupPolicy {
    /// Classifies an update to an existing profile (`previous` -> `updated`).
    ///
    /// Strictly compares normalized origins (`scheme`, `host`, `port`): a path-only
    /// edit or label/kind rename with the same origin returns `.sameOriginMetadataOrPathEdit`
    /// and revokes/discards nothing.
    public static func classifyEdit(
        previous: ServerProfile,
        updated: ServerProfile
    ) -> ServerProfileMutationKind {
        guard previous.origin != updated.origin else {
            return .sameOriginMetadataOrPathEdit
        }
        return .originChanged
    }

    /// Returns `true` when an incoming remote profile with a different ID represents
    /// the exact same server URL (normalized origin + path) as an existing local profile
    /// and should therefore be treated as a rename keeping the local profile ID rather
    /// than a delete + add.
    public static func isSameURLIDReconciliation(
        local: ServerProfile,
        incoming: ServerProfile
    ) -> Bool {
        local.id != incoming.id
            && local.origin == incoming.origin
            && local.urlString == incoming.urlString
    }

    public static func plan(for mutation: ServerProfileMutationKind) -> ServerCleanupPlan {
        switch mutation {
        case .sameOriginMetadataOrPathEdit:
            return ServerCleanupPlan(
                mutation: .sameOriginMetadataOrPathEdit,
                revokeMTLSIdentity: false,
                clearMirroredCookies: false,
                unregisterPushAndLiveActivities: false,
                clearReadOnlyCaches: false,
                silentlyDeleteUnsentCaptures: false,
                silentlyDeleteMeetingRecordings: false,
                silentlyDeleteUnsentStudyUpdates: false,
                detachUnsentDataToPreviousOrigin: false
            )
        case .originChanged:
            return ServerCleanupPlan(
                mutation: .originChanged,
                revokeMTLSIdentity: true,
                clearMirroredCookies: true,
                unregisterPushAndLiveActivities: true,
                clearReadOnlyCaches: true,
                silentlyDeleteUnsentCaptures: false,
                silentlyDeleteMeetingRecordings: false,
                silentlyDeleteUnsentStudyUpdates: false,
                detachUnsentDataToPreviousOrigin: true
            )
        case .deleted:
            return ServerCleanupPlan(
                mutation: .deleted,
                revokeMTLSIdentity: true,
                clearMirroredCookies: true,
                unregisterPushAndLiveActivities: true,
                clearReadOnlyCaches: true,
                silentlyDeleteUnsentCaptures: false,
                silentlyDeleteMeetingRecordings: false,
                silentlyDeleteUnsentStudyUpdates: false,
                detachUnsentDataToPreviousOrigin: true
            )
        }
    }

    public static func planForEdit(
        previous: ServerProfile,
        updated: ServerProfile
    ) -> ServerCleanupPlan {
        plan(for: classifyEdit(previous: previous, updated: updated))
    }

    public static func detachedServerReason(
        previousProfile: ServerProfile,
        mutation: ServerProfileMutationKind
    ) -> String {
        let originText = previousProfile.origin?.serialized ?? previousProfile.urlString
        let label = previousProfile.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let serverDesc = label.isEmpty || label == originText ? originText : "\(label) (\(originText))"
        switch mutation {
        case .originChanged:
            return "Belongs to \(serverDesc) — server URL changed. Export or discard."
        case .deleted:
            return "Belongs to \(serverDesc) — server was removed. Export or discard."
        case .sameOriginMetadataOrPathEdit:
            return ""
        }
    }
}

/// Records a same-URL profile reconciliation where a winning remote profile ID
/// was mapped onto the existing local profile ID to preserve all ID-keyed local state.
public struct ServerProfileIDRebinding: Equatable, Hashable, Sendable {
    public let localID: UUID
    public let remoteID: UUID
    public let urlString: String

    public init(localID: UUID, remoteID: UUID, urlString: String) {
        self.localID = localID
        self.remoteID = remoteID
        self.urlString = urlString
    }
}

/// Describes a saved server profile whose normalized origin (`scheme`, `host`, or `port`)
/// changed during an iCloud merge or remote sync update.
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

/// Deterministic diff computed when `ServerStore.applyMergedProfiles(_:)` reconciles
/// the local profile list with a synced snapshot.
///
/// - `reboundProfiles`: Same-URL (exact normalized origin + path) profiles whose remote
///   ID differed from the local ID; treated as a rename keeping the local ID with ZERO
///   delete/origin-change cleanup.
/// - `removedProfiles`: Truly deleted profiles whose URL is no longer present.
/// - `originChangedProfiles`: Surviving profiles whose normalized origin (`scheme`/`host`/`port`)
///   changed; path-only or label-only edits produce ZERO lifecycle cleanup.
public struct ServerProfileMergeDiff: Equatable, Sendable {
    public let removedProfiles: [ServerProfile]
    public let originChangedProfiles: [ServerProfileOriginChange]
    public let reboundProfiles: [ServerProfileIDRebinding]
    public let previousActiveProfileID: UUID?
    public let remainingProfiles: [ServerProfile]

    public init(
        removedProfiles: [ServerProfile] = [],
        originChangedProfiles: [ServerProfileOriginChange] = [],
        reboundProfiles: [ServerProfileIDRebinding] = [],
        previousActiveProfileID: UUID? = nil,
        remainingProfiles: [ServerProfile] = []
    ) {
        self.removedProfiles = removedProfiles
        self.originChangedProfiles = originChangedProfiles
        self.reboundProfiles = reboundProfiles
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
    public nonisolated static let defaultPersistenceKey = "com.shifamily.pocketagent.servers.v1"

    /// Thread-safe, non-UI reader for headless background callers (such as in-app macOS
    /// and iOS `AppIntents` / `EntityQuery` lookups) that need the persisted server list
    /// without instantiating an `@MainActor` `ServerStore` or booting `WKWebView`.
    public nonisolated static func loadPersistedState(
        defaults: UserDefaults = .standard,
        key: String = ServerStore.defaultPersistenceKey
    ) -> (profiles: [ServerProfile], activeProfile: ServerProfile?) {
        guard let data = defaults.data(forKey: key),
              let decoded = try? JSONDecoder().decode(PersistedServerState.self, from: data),
              !decoded.profiles.isEmpty else {
            return ([], nil)
        }
        let active: ServerProfile?
        if let activeID = decoded.activeProfileID,
           let matched = decoded.profiles.first(where: { $0.id == activeID }) {
            active = matched
        } else {
            active = decoded.profiles.first
        }
        return (decoded.profiles, active)
    }

    /// Convenience helper returning the currently active persisted `ServerProfile`.
    public nonisolated static func loadPersistedActiveProfile(
        defaults: UserDefaults = .standard,
        key: String = ServerStore.defaultPersistenceKey
    ) -> ServerProfile? {
        loadPersistedState(defaults: defaults, key: key).activeProfile
    }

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
        colorTag: HostColorTag? = nil,
        hostColorTags: [String: HostColorTag] = [:],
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
                updatedAtEpochMs: Int64(now.timeIntervalSince1970 * 1000),
                colorTag: colorTag,
                hostColorTags: hostColorTags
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
        lastVersion: String? = nil,
        colorTag: HostColorTag?? = nil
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
        if let colorTag {
            updated.colorTag = colorTag
        }
        updated.updatedAtEpochMs = Int64(Date().timeIntervalSince1970 * 1000)
        profiles[index] = updated
        persist()
        return updated
    }

    /// Updates a server's optional safety color tag (same-origin metadata edit;
    /// never revokes credentials or caches).
    public func setColorTag(_ colorTag: HostColorTag?, forServerID id: UUID) {
        guard let index = profiles.firstIndex(where: { $0.id == id }) else { return }
        guard profiles[index].colorTag != colorTag else { return }
        var updated = profiles[index]
        updated.colorTag = colorTag
        updated.updatedAtEpochMs = Int64(Date().timeIntervalSince1970 * 1000)
        profiles[index] = updated
        persist()
    }

    /// Updates an individual Hub host's optional safety color tag (same-origin metadata edit).
    public func setHostColorTag(_ colorTag: HostColorTag?, forHostID hostID: String, onServerID id: UUID) {
        guard HostColorTagValidator.isValidHostID(hostID),
              let index = profiles.firstIndex(where: { $0.id == id }) else {
            return
        }
        var updated = profiles[index]
        if let colorTag {
            guard updated.hostColorTags[hostID] != colorTag else { return }
            updated.hostColorTags[hostID] = colorTag
            updated.hostColorTags = HostColorTagValidator.sanitizeHostColorTags(updated.hostColorTags)
        } else {
            guard updated.hostColorTags.removeValue(forKey: hostID) != nil else { return }
        }
        updated.updatedAtEpochMs = Int64(Date().timeIntervalSince1970 * 1000)
        profiles[index] = updated
        persist()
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
        guard updated != profiles[index] else { return }
        profiles[index] = updated
        persist()
    }

    /// Reconciles a saved profile's `ServerKind` from an authenticated, origin-validated
    /// `syncNavState` bridge message (PA-448). Returns the newly persisted kind if changed,
    /// or `nil` when unchanged or rejected by `ServerKindReconciliationPolicy`.
    @discardableResult
    public func reconcileKindFromNavState(
        id: UUID,
        payload: NavStateSyncPayload,
        isAuthenticated: Bool,
        sourceOrigin: Origin?
    ) -> ServerKind? {
        guard let existing = profile(id: id) else { return nil }
        guard let nextKind = ServerKindReconciliationPolicy.resolveFromNavState(
            currentKind: existing.kind,
            payload: payload,
            isAuthenticated: isAuthenticated,
            sourceOrigin: sourceOrigin,
            profileOrigin: existing.origin
        ) else {
            return nil
        }
        updateProbeMetadata(id: id, kind: nextKind)
        return nextKind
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
    /// opt-in `PaidRelease` iCloud KVS sync) while:
    /// - Treating same-URL (exact normalized origin + path) remote ID differences as a
    ///   rename that **keeps the local profile ID**, preserving all ID-keyed local state
    ///   (mTLS certificate, cookies, queued captures, offline notes, study queue, active
    ///   & pending meeting recordings) with ZERO delete cleanup.
    /// - Preserving device-local metadata (`lastVersion`, `lastConnectedAt`, `createdAt`,
    ///   `activeProfileID`) whenever the profile's normalized origin is unchanged (including
    ///   path-only or label-only edits).
    /// - Running lifecycle cleanup strictly for true removals (URL no longer present) and
    ///   real origin changes (`scheme`, `host`, or `port` changed).
    @discardableResult
    public func applyMergedProfiles(
        _ merged: [ServerProfile],
        cleanupHandler overrideHandler: (any ServerProfileCleanupHandling)? = nil
    ) -> ServerProfileMergeDiff {
        let oldProfiles = profiles
        let oldActiveID = activeProfileID
        let existingByID = Dictionary(uniqueKeysWithValues: oldProfiles.map { ($0.id, $0) })
        let existingByURL = Dictionary(uniqueKeysWithValues: oldProfiles.map { ($0.urlString, $0) })

        // First deduplicate incoming profiles by ID and URL so we know exact IDs present.
        var dedupedIncoming: [ServerProfile] = []
        var incomingSeenIDs: Set<UUID> = []
        var incomingSeenURLs: Set<String> = []
        for incoming in merged {
            guard !incomingSeenIDs.contains(incoming.id),
                  !incomingSeenURLs.contains(incoming.urlString) else {
                continue
            }
            incomingSeenIDs.insert(incoming.id)
            incomingSeenURLs.insert(incoming.urlString)
            dedupedIncoming.append(incoming)
        }

        var next: [ServerProfile] = []
        var reboundProfiles: [ServerProfileIDRebinding] = []
        var emittedIDs: Set<UUID> = []

        for incoming in dedupedIncoming {
            var resolved: ServerProfile
            if let localByID = existingByID[incoming.id] {
                resolved = incoming
                if localByID.origin == incoming.origin {
                    if resolved.lastVersion == nil {
                        resolved.lastVersion = localByID.lastVersion
                    }
                    if resolved.lastConnectedAt == nil {
                        resolved.lastConnectedAt = localByID.lastConnectedAt
                    }
                    if resolved.kind == .unknown && localByID.kind != .unknown {
                        resolved.kind = localByID.kind
                    }
                }
            } else if let localSameURL = existingByURL[incoming.urlString],
                      !incomingSeenIDs.contains(localSameURL.id),
                      !emittedIDs.contains(localSameURL.id),
                      ServerLifecycleCleanupPolicy.isSameURLIDReconciliation(
                          local: localSameURL,
                          incoming: incoming
                      ) {
                // Same normalized URL (origin + path), different remote ID (e.g. both
                // devices configured the same server before enabling iCloud sync):
                // keep the local profile ID and map the winning remote metadata onto it
                // so ZERO ID-keyed local state (mTLS cert, cookies, captures, recordings,
                // offline notes) is deleted or broken.
                var rebound = localSameURL
                rebound.name = incoming.name
                rebound.urlString = incoming.urlString
                if incoming.kind != .unknown {
                    rebound.kind = incoming.kind
                }
                if let incomingVersion = incoming.lastVersion {
                    rebound.lastVersion = incomingVersion
                }
                if let incomingConnected = incoming.lastConnectedAt {
                    rebound.lastConnectedAt = incomingConnected
                }
                rebound.colorTag = incoming.colorTag
                rebound.hostColorTags = HostColorTagValidator.sanitizeHostColorTags(incoming.hostColorTags)
                rebound.updatedAtEpochMs = max(localSameURL.updatedAtEpochMs, incoming.updatedAtEpochMs)
                resolved = rebound
                reboundProfiles.append(
                    ServerProfileIDRebinding(
                        localID: localSameURL.id,
                        remoteID: incoming.id,
                        urlString: incoming.urlString
                    )
                )
            } else {
                resolved = incoming
            }

            guard !emittedIDs.contains(resolved.id) else { continue }
            emittedIDs.insert(resolved.id)
            next.append(resolved)
        }

        let nextByID = Dictionary(uniqueKeysWithValues: next.map { ($0.id, $0) })
        var removedProfiles: [ServerProfile] = []
        var originChangedProfiles: [ServerProfileOriginChange] = []
        for old in oldProfiles {
            if let updated = nextByID[old.id] {
                if ServerLifecycleCleanupPolicy.classifyEdit(previous: old, updated: updated) == .originChanged {
                    originChangedProfiles.append(
                        ServerProfileOriginChange(previous: old, updated: updated)
                    )
                }
            } else {
                // Truly removed: profile ID is gone and was not reconciled to a same-URL profile.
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
            reboundProfiles: reboundProfiles,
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
