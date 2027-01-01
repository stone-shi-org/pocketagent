import Foundation

// MARK: - Persisted Per-Vault Native Notes Tree & Last-Note Preferences (PA-455)
//
// Shared by iOS/iPadOS (`PocketAgentCore`) and macOS (`PocketAgentCoreMac`).
//
// Storage & Security Invariants:
// - Persists strictly in app-private `UserDefaults` (`UserDefaults.standard` by default,
//   injectable for deterministic unit tests). NEVER writes to App Group `UserDefaults`
//   or `NSUbiquitousKeyValueStore` (iCloud).
// - Scoped strictly by `(serverID, hostID, vaultID)` with bounded LRU eviction
//   (`defaultMaxVaults = 64`).
// - Every folder and note path is validated through `NativeNotesPathPolicy.normalizeSafeVaultPath`
//   so `.obsidian/`, `.git/`, traversal (`..`), absolute paths, and control characters
//   can never be persisted or loaded.
// - App Lock fail-closed invariant: `load(...)` and all write/remap helpers immediately
//   refuse access (returning `.empty` / no-op WITHOUT reading `UserDefaults`) whenever
//   `isLocked == true` (`AppLockPolicy.allowsNativeNotesPresentation(isLocked:)`).
// - Lifecycle wipes (`wipeServer(serverID:)`, `wipeAll()`) ALWAYS execute immediately
//   regardless of App Lock state on logout, server deletion, URL/origin change, or
//   full sign-out.

public enum NativeNotesTreePreferencesLimits {
    /// Default bounded LRU cap matching Web `vault-last-note-pref.ts` (`MAX_ENTRIES = 64`).
    public static let defaultMaxVaults: Int = 64
    /// Maximum number of expanded folder paths persisted per vault.
    public static let maxExpandedFoldersPerVault: Int = 512
    /// Default app-private `UserDefaults` key.
    public static let defaultStorageKey: String = "com.shifamily.pocketagent.nativeNotesTreePrefs.v1"
}

/// Canonical `(serverID, hostID, vaultID)` scope isolating persisted Native Notes
/// tree state and last-opened note across servers, Hub hosts, and vaults.
public struct NativeNotesVaultScope: Equatable, Hashable, Codable, Sendable {
    public let serverID: String
    public let hostID: String?
    public let vaultID: String

    public init?(serverID: String, hostID: String? = nil, vaultID: String) {
        let normServer = Self.normalizeServerID(serverID)
        let normVault = Self.normalizeVaultID(vaultID)
        guard let normServer, let normVault else { return nil }
        self.serverID = normServer
        self.hostID = Self.normalizeHostID(hostID)
        self.vaultID = normVault
    }

    public init?(serverID: UUID, hostID: String? = nil, vaultID: String) {
        self.init(serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID)
    }

    public static func normalizeServerID(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty, trimmed.utf8.count <= 128 else { return nil }
        return trimmed
    }

    public static func normalizeHostID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 128 else { return nil }
        return trimmed
    }

    public static func normalizeVaultID(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 256 else { return nil }
        return trimmed
    }
}

/// Per-vault persisted tree & last-note UI preference state.
///
/// On a brand-new vault with no saved preference, `expandedFolderPaths` is empty
/// (all folders start collapsed; `artifacts/` and top-level folders are never
/// force-opened), `lastOpenedNotePath` is `nil`, and `showsTreeSidebar` is `nil`
/// (deferring to the platform default `true`).
public struct NativeNotesVaultTreeState: Equatable, Hashable, Sendable {
    public var expandedFolderPaths: Set<String>
    public var lastOpenedNotePath: String?
    public var showsTreeSidebar: Bool?

    public static let empty = NativeNotesVaultTreeState()

    public init(
        expandedFolderPaths: Set<String> = [],
        lastOpenedNotePath: String? = nil,
        showsTreeSidebar: Bool? = nil
    ) {
        self.expandedFolderPaths = Self.sanitizeFolders(expandedFolderPaths)
        self.lastOpenedNotePath = lastOpenedNotePath.flatMap(NativeNotesPathPolicy.normalizeSafeVaultPath)
        self.showsTreeSidebar = showsTreeSidebar
    }

    public var isAllDefault: Bool {
        expandedFolderPaths.isEmpty && lastOpenedNotePath == nil && showsTreeSidebar == nil
    }

    /// Returns a copy with all folder/note paths remapped for a rename or move
    /// (`fromPath` -> `toPath`), preserving sibling prefixes (e.g. `"Interview2"` is
    /// untouched when renaming `"Interview"`).
    public func remappingForRename(fromPath: String, toPath: String) -> NativeNotesVaultTreeState {
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            return self
        }
        let remappedExpanded = NativeNotesTreePathHelper.remapFolderPathsOnRename(
            expandedFolderPaths,
            fromPath: cleanFrom,
            toPath: cleanTo
        )
        let remappedLastNote = lastOpenedNotePath.flatMap {
            NativeNotesTreePathHelper.remapPathOnRename($0, fromPath: cleanFrom, toPath: cleanTo)
        }
        return NativeNotesVaultTreeState(
            expandedFolderPaths: remappedExpanded,
            lastOpenedNotePath: remappedLastNote,
            showsTreeSidebar: showsTreeSidebar
        )
    }

    /// Returns a copy with any expanded folder paths or `lastOpenedNotePath` equal to
    /// or inside `deletedPath` removed (without touching sibling prefixes).
    public func removingUnderDeletedPath(_ deletedPath: String) -> NativeNotesVaultTreeState {
        guard let cleanDeleted = NativeNotesPathPolicy.normalizeSafeVaultPath(deletedPath) else {
            return self
        }
        let prunedExpanded = NativeNotesTreePathHelper.removeFolderPathsUnder(
            expandedFolderPaths,
            deletedPath: cleanDeleted
        )
        let prunedLastNote: String? = {
            guard let current = lastOpenedNotePath else { return nil }
            if NativeNotesTreePathHelper.isPathEqualOrDescendant(current, of: cleanDeleted) {
                return nil
            }
            return current
        }()
        return NativeNotesVaultTreeState(
            expandedFolderPaths: prunedExpanded,
            lastOpenedNotePath: prunedLastNote,
            showsTreeSidebar: showsTreeSidebar
        )
    }

    fileprivate static func sanitizeFolders<S: Sequence>(_ raw: S) -> Set<String> where S.Element == String {
        var sanitized: [String] = []
        var seen: Set<String> = []
        for item in raw {
            guard let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(item) else { continue }
            if seen.insert(clean).inserted {
                sanitized.append(clean)
            }
        }
        sanitized.sort()
        if sanitized.count > NativeNotesTreePreferencesLimits.maxExpandedFoldersPerVault {
            sanitized = Array(sanitized.prefix(NativeNotesTreePreferencesLimits.maxExpandedFoldersPerVault))
        }
        return Set(sanitized)
    }
}

/// Pure, Foundation-only path helpers shared by iOS, iPadOS, and macOS Notes browsers
/// (ancestor expansion, rename/delete remapping, and initial/last-note resolution).
public enum NativeNotesTreePathHelper {
    /// Returns ordered ancestor folder paths for a vault-relative note path
    /// (e.g. `"a/b/note.md"` -> `["a", "a/b"]`; `"README.md"` -> `[]`).
    /// Rejects traversal / `.obsidian/` / invalid paths.
    public static func ancestorFolders(of notePath: String) -> [String] {
        guard let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            return []
        }
        let segments = clean.split(separator: "/").map(String.init)
        guard segments.count > 1 else { return [] }
        var result: [String] = []
        result.reserveCapacity(segments.count - 1)
        var prefix = ""
        for seg in segments.dropLast() {
            prefix = prefix.isEmpty ? seg : "\(prefix)/\(seg)"
            result.append(prefix)
        }
        return result
    }

    public static func isPathEqualOrDescendant(_ path: String, of ancestorPath: String) -> Bool {
        path == ancestorPath || path.hasPrefix("\(ancestorPath)/")
    }

    /// Remaps a single path when a folder or file moves from `fromPath` to `toPath`.
    /// Leaves unrelated sibling prefixes untouched (e.g. `"Interview2/a.md"` when moving `"Interview"`).
    public static func remapPathOnRename(
        _ path: String,
        fromPath: String,
        toPath: String
    ) -> String? {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else { return nil }
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            return cleanPath
        }
        if cleanPath == cleanFrom {
            return cleanTo
        }
        let prefix = "\(cleanFrom)/"
        if cleanPath.hasPrefix(prefix) {
            let suffix = String(cleanPath.dropFirst(prefix.count))
            return NativeNotesPathPolicy.normalizeSafeVaultPath("\(cleanTo)/\(suffix)")
        }
        return cleanPath
    }

    /// Remaps a set of expanded folder paths on folder rename/move (`fromPath` -> `toPath`).
    public static func remapFolderPathsOnRename(
        _ paths: Set<String>,
        fromPath: String,
        toPath: String
    ) -> Set<String> {
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo,
              !paths.isEmpty else {
            return paths
        }
        var next: Set<String> = []
        for dir in paths {
            if let remapped = remapPathOnRename(dir, fromPath: cleanFrom, toPath: cleanTo) {
                next.insert(remapped)
            }
        }
        return next
    }

    /// Removes a deleted folder and all of its descendants from an expanded-folder set
    /// without touching sibling prefixes.
    public static func removeFolderPathsUnder(
        _ paths: Set<String>,
        deletedPath: String
    ) -> Set<String> {
        guard let cleanDeleted = NativeNotesPathPolicy.normalizeSafeVaultPath(deletedPath),
              !paths.isEmpty else {
            return paths
        }
        var next: Set<String> = []
        for dir in paths {
            guard let cleanDir = NativeNotesPathPolicy.normalizeSafeVaultPath(dir) else { continue }
            if isPathEqualOrDescendant(cleanDir, of: cleanDeleted) {
                continue
            }
            next.insert(cleanDir)
        }
        return next
    }
}

/// Resolution outcome when opening a Native Notes vault deciding whether to open an
/// explicit target, reopen the persisted last-opened note, or show an empty reader
/// (never force-opening unrelated folders or triggering 404s for deleted notes).
public enum NativeNotesInitialNoteResolution: Equatable, Sendable {
    case openExplicit(String)
    case reopenRemembered(String)
    case none(clearStaleLastNote: Bool)
}

public enum NativeNotesInitialNoteResolver {
    public static func resolve(
        explicitInitialNotePath: String?,
        tabActiveNotePath: String? = nil,
        persistedLastOpenedNotePath: String?,
        entries: [NativeVaultTreeEntry],
        isOfflineMode: Bool,
        isTreeTruncated: Bool = false,
        hasTreeError: Bool = false
    ) -> NativeNotesInitialNoteResolution {
        if let explicit = explicitInitialNotePath.flatMap(NativeNotesPathPolicy.normalizeSafeVaultPath) {
            return .openExplicit(explicit)
        }

        let normalizedTab = tabActiveNotePath.flatMap(NativeNotesPathPolicy.normalizeSafeVaultPath)
        let normalizedPersisted = persistedLastOpenedNotePath.flatMap(NativeNotesPathPolicy.normalizeSafeVaultPath)
        guard let candidate = normalizedTab ?? normalizedPersisted else {
            return .none(clearStaleLastNote: false)
        }

        let fileExistsInTree = entries.contains { entry in
            !entry.isDir && NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) == candidate
        }
        if fileExistsInTree {
            if NativeNotesPathPolicy.prefersFullWebEditor(candidate) {
                return .none(clearStaleLastNote: false)
            }
            return .reopenRemembered(candidate)
        }

        // Only prune a persisted last-opened note when an online, non-truncated,
        // error-free vault tree confirms the file no longer exists.
        let confirmedMissing = !isOfflineMode
            && !isTreeTruncated
            && !hasTreeError
            && normalizedPersisted == candidate
        return .none(clearStaleLastNote: confirmedMissing)
    }
}

// MARK: - Persisted UserDefaults Store (Bounded LRU, Thread-Safe, App-Private Only)

private struct PersistedVaultTreeRecord: Codable, Equatable {
    var serverID: String
    var hostID: String?
    var vaultID: String
    var expandedFolderPaths: [String]
    var lastOpenedNotePath: String?
    var showsTreeSidebar: Bool?
}

private struct PersistedVaultTreeEnvelope: Codable, Equatable {
    var version: Int = 1
    /// Ordered oldest-to-newest for deterministic bounded LRU eviction.
    var entries: [PersistedVaultTreeRecord] = []
}

/// Thread-safe, app-private `UserDefaults`-backed store persisting per-vault Native Notes
/// tree expansion, last-opened note path, and sidebar visibility (`PA-455`).
///
/// Shared across iOS, iPadOS, and macOS via `PocketAgentCore`. Never writes to App Group
/// containers or iCloud KVS.
public final class NativeNotesTreePreferences: @unchecked Sendable {
    public static let shared = NativeNotesTreePreferences()

    private let lock = NSLock()
    private let defaults: UserDefaults
    private let storageKey: String
    public let maxVaults: Int

    public init(
        defaults: UserDefaults = .standard,
        storageKey: String = NativeNotesTreePreferencesLimits.defaultStorageKey,
        maxVaults: Int = NativeNotesTreePreferencesLimits.defaultMaxVaults
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
        self.maxVaults = max(1, maxVaults)
    }

    // MARK: - Read (Strictly Gated by App Lock)

    /// Loads persisted tree & last-note state for `(serverID, hostID, vaultID)`.
    ///
    /// Returns `.empty` immediately WITHOUT reading `UserDefaults` whenever `isLocked == true`.
    public func load(
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return .empty
        }
        lock.lock()
        defer { lock.unlock() }
        let envelope = readEnvelopeLocked()
        guard let record = envelope.entries.first(where: { matches($0, scope: scope) }) else {
            return .empty
        }
        return NativeNotesVaultTreeState(
            expandedFolderPaths: Set(record.expandedFolderPaths),
            lastOpenedNotePath: record.lastOpenedNotePath,
            showsTreeSidebar: record.showsTreeSidebar
        )
    }

    public func load(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        load(serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    // MARK: - Write & Granular Updates (Strictly Gated by App Lock)

    public func save(
        _ state: NativeNotesVaultTreeState,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        mutateVaultLocked(scope: scope) { _ in state }
    }

    public func save(
        _ state: NativeNotesVaultTreeState,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        save(state, serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    public func setExpandedFolderPaths(
        _ paths: Set<String>,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        mutateVaultLocked(scope: scope) { current in
            NativeNotesVaultTreeState(
                expandedFolderPaths: paths,
                lastOpenedNotePath: current.lastOpenedNotePath,
                showsTreeSidebar: current.showsTreeSidebar
            )
        }
    }

    public func setExpandedFolderPaths(
        _ paths: Set<String>,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        setExpandedFolderPaths(paths, serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    @discardableResult
    public func setFolderExpanded(
        _ folderPath: String,
        expanded: Bool,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> Set<String> {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID),
              let cleanFolder = NativeNotesPathPolicy.normalizeSafeVaultPath(folderPath) else {
            return []
        }
        lock.lock()
        defer { lock.unlock() }
        var updatedExpanded: Set<String> = []
        mutateVaultLocked(scope: scope) { current in
            var next = current.expandedFolderPaths
            if expanded {
                next.insert(cleanFolder)
            } else {
                next.remove(cleanFolder)
            }
            let nextState = NativeNotesVaultTreeState(
                expandedFolderPaths: next,
                lastOpenedNotePath: current.lastOpenedNotePath,
                showsTreeSidebar: current.showsTreeSidebar
            )
            updatedExpanded = nextState.expandedFolderPaths
            return nextState
        }
        return updatedExpanded
    }

    @discardableResult
    public func setFolderExpanded(
        _ folderPath: String,
        expanded: Bool,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> Set<String> {
        setFolderExpanded(
            folderPath,
            expanded: expanded,
            serverID: serverID.uuidString,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: isLocked
        )
    }

    public func setLastOpenedNotePath(
        _ notePath: String?,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return
        }
        let cleanPath: String?
        if let notePath {
            guard let normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
                return
            }
            cleanPath = normalized
        } else {
            cleanPath = nil
        }
        lock.lock()
        defer { lock.unlock() }
        mutateVaultLocked(scope: scope) { current in
            NativeNotesVaultTreeState(
                expandedFolderPaths: current.expandedFolderPaths,
                lastOpenedNotePath: cleanPath,
                showsTreeSidebar: current.showsTreeSidebar
            )
        }
    }

    public func setLastOpenedNotePath(
        _ notePath: String?,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        setLastOpenedNotePath(notePath, serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    public func clearLastOpenedNotePath(
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        setLastOpenedNotePath(nil, serverID: serverID, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    public func clearLastOpenedNotePath(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        setLastOpenedNotePath(nil, serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    public func setShowsTreeSidebar(
        _ shows: Bool,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        mutateVaultLocked(scope: scope) { current in
            NativeNotesVaultTreeState(
                expandedFolderPaths: current.expandedFolderPaths,
                lastOpenedNotePath: current.lastOpenedNotePath,
                showsTreeSidebar: shows
            )
        }
    }

    public func setShowsTreeSidebar(
        _ shows: Bool,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) {
        setShowsTreeSidebar(shows, serverID: serverID.uuidString, hostID: hostID, vaultID: vaultID, isLocked: isLocked)
    }

    // MARK: - Path Remapping Helpers for Folder/Note Rename & Delete (Ready for CRUD)

    /// Remaps persisted `expandedFolderPaths` and `lastOpenedNotePath` for a vault when
    /// a folder or file is renamed or moved (`fromPath` -> `toPath`).
    @discardableResult
    public func remapPathsForRename(
        fromPath: String,
        toPath: String,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return .empty
        }
        lock.lock()
        defer { lock.unlock() }
        let envelope = readEnvelopeLocked()
        guard let existing = envelope.entries.first(where: { matches($0, scope: scope) }) else {
            return .empty
        }
        let current = NativeNotesVaultTreeState(
            expandedFolderPaths: Set(existing.expandedFolderPaths),
            lastOpenedNotePath: existing.lastOpenedNotePath,
            showsTreeSidebar: existing.showsTreeSidebar
        )
        let remapped = current.remappingForRename(fromPath: fromPath, toPath: toPath)
        if remapped != current {
            mutateVaultLocked(scope: scope) { _ in remapped }
        }
        return remapped
    }

    @discardableResult
    public func remapPathsForRename(
        fromPath: String,
        toPath: String,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        remapPathsForRename(
            fromPath: fromPath,
            toPath: toPath,
            serverID: serverID.uuidString,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: isLocked
        )
    }

    /// Removes persisted `expandedFolderPaths` and clears `lastOpenedNotePath` if equal
    /// to or nested under `deletedPath`.
    @discardableResult
    public func removePathsUnderDeleted(
        _ deletedPath: String,
        serverID: String,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let scope = NativeNotesVaultScope(serverID: serverID, hostID: hostID, vaultID: vaultID) else {
            return .empty
        }
        lock.lock()
        defer { lock.unlock() }
        let envelope = readEnvelopeLocked()
        guard let existing = envelope.entries.first(where: { matches($0, scope: scope) }) else {
            return .empty
        }
        let current = NativeNotesVaultTreeState(
            expandedFolderPaths: Set(existing.expandedFolderPaths),
            lastOpenedNotePath: existing.lastOpenedNotePath,
            showsTreeSidebar: existing.showsTreeSidebar
        )
        let pruned = current.removingUnderDeletedPath(deletedPath)
        if pruned != current {
            mutateVaultLocked(scope: scope) { _ in pruned }
        }
        return pruned
    }

    @discardableResult
    public func removePathsUnderDeleted(
        _ deletedPath: String,
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        isLocked: Bool
    ) -> NativeNotesVaultTreeState {
        removePathsUnderDeleted(
            deletedPath,
            serverID: serverID.uuidString,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: isLocked
        )
    }

    // MARK: - Lifecycle Wipes (Always Execute Immediately, Even While Locked)

    /// Immediately wipes all persisted folder trees, last-opened notes, and sidebar states
    /// belonging to `serverID` (called on logout, server deletion, or URL/origin change).
    public func wipeServer(serverID: String) {
        guard let normServer = NativeNotesVaultScope.normalizeServerID(serverID) else { return }
        lock.lock()
        defer { lock.unlock() }
        var envelope = readEnvelopeLocked()
        let before = envelope.entries.count
        envelope.entries.removeAll { $0.serverID == normServer }
        guard envelope.entries.count != before else { return }
        writeEnvelopeLocked(envelope)
    }

    public func wipeServer(serverID: UUID) {
        wipeServer(serverID: serverID.uuidString)
    }

    /// Immediately removes all persisted Native Notes tree & last-note preferences across
    /// every server (called on full sign-out or when the final server profile is deleted).
    public func wipeAll() {
        lock.lock()
        defer { lock.unlock() }
        defaults.removeObject(forKey: storageKey)
    }

    /// Returns the count of currently stored vault entries (intended for tests/diagnostics;
    /// exposes zero paths or vault IDs).
    public var persistedVaultCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return readEnvelopeLocked().entries.count
    }

    // MARK: - Private Storage Helpers

    private func matches(_ record: PersistedVaultTreeRecord, scope: NativeNotesVaultScope) -> Bool {
        record.serverID == scope.serverID
            && record.hostID == scope.hostID
            && record.vaultID == scope.vaultID
    }

    private func mutateVaultLocked(
        scope: NativeNotesVaultScope,
        transform: (NativeNotesVaultTreeState) -> NativeNotesVaultTreeState
    ) {
        var envelope = readEnvelopeLocked()
        let existingState: NativeNotesVaultTreeState
        if let idx = envelope.entries.firstIndex(where: { matches($0, scope: scope) }) {
            let rec = envelope.entries.remove(at: idx)
            existingState = NativeNotesVaultTreeState(
                expandedFolderPaths: Set(rec.expandedFolderPaths),
                lastOpenedNotePath: rec.lastOpenedNotePath,
                showsTreeSidebar: rec.showsTreeSidebar
            )
        } else {
            existingState = .empty
        }

        let nextState = transform(existingState)
        if !nextState.isAllDefault {
            let record = PersistedVaultTreeRecord(
                serverID: scope.serverID,
                hostID: scope.hostID,
                vaultID: scope.vaultID,
                expandedFolderPaths: nextState.expandedFolderPaths.sorted(),
                lastOpenedNotePath: nextState.lastOpenedNotePath,
                showsTreeSidebar: nextState.showsTreeSidebar
            )
            envelope.entries.append(record)
            if envelope.entries.count > maxVaults {
                envelope.entries = Array(envelope.entries.suffix(maxVaults))
            }
        }
        writeEnvelopeLocked(envelope)
    }

    private func readEnvelopeLocked() -> PersistedVaultTreeEnvelope {
        guard let data = defaults.data(forKey: storageKey), !data.isEmpty else {
            return PersistedVaultTreeEnvelope()
        }
        guard let decoded = try? JSONDecoder().decode(PersistedVaultTreeEnvelope.self, from: data),
              decoded.version == 1 else {
            return PersistedVaultTreeEnvelope()
        }
        var seen: Set<NativeNotesVaultScope> = []
        var cleanEntries: [PersistedVaultTreeRecord] = []
        for rec in decoded.entries {
            guard let scope = NativeNotesVaultScope(
                serverID: rec.serverID,
                hostID: rec.hostID,
                vaultID: rec.vaultID
            ) else {
                continue
            }
            let sanitized = NativeNotesVaultTreeState(
                expandedFolderPaths: Set(rec.expandedFolderPaths),
                lastOpenedNotePath: rec.lastOpenedNotePath,
                showsTreeSidebar: rec.showsTreeSidebar
            )
            guard !sanitized.isAllDefault else { continue }
            if seen.contains(scope) {
                cleanEntries.removeAll { matches($0, scope: scope) }
            } else {
                seen.insert(scope)
            }
            cleanEntries.append(
                PersistedVaultTreeRecord(
                    serverID: scope.serverID,
                    hostID: scope.hostID,
                    vaultID: scope.vaultID,
                    expandedFolderPaths: sanitized.expandedFolderPaths.sorted(),
                    lastOpenedNotePath: sanitized.lastOpenedNotePath,
                    showsTreeSidebar: sanitized.showsTreeSidebar
                )
            )
        }
        if cleanEntries.count > maxVaults {
            cleanEntries = Array(cleanEntries.suffix(maxVaults))
        }
        return PersistedVaultTreeEnvelope(version: 1, entries: cleanEntries)
    }

    private func writeEnvelopeLocked(_ envelope: PersistedVaultTreeEnvelope) {
        if envelope.entries.isEmpty {
            defaults.removeObject(forKey: storageKey)
            return
        }
        if let data = try? JSONEncoder().encode(envelope) {
            defaults.set(data, forKey: storageKey)
        }
    }
}
