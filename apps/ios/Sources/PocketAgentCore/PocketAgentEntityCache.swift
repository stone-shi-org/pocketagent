import Foundation

// MARK: - Non-Sensitive Entity Metadata Cache for Dynamic Siri & Shortcuts Pickers (PA-363)

/// Closed set of PocketAgent object kinds exposed via dynamic `AppEntity` pickers.
public enum PocketAgentEntityKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case host = "host"
    case pocketAgent = "pocket-agent"
    case notesVault = "notes-vault"

    public var displayName: String {
        switch self {
        case .host: return "Host"
        case .pocketAgent: return "Pocket Agent"
        case .notesVault: return "Notes Vault"
        }
    }
}

/// Hard caps for cached non-sensitive entity metadata (strictly IDs, display names, and kinds).
public enum PocketAgentEntityLimits {
    public static let maxIDLength = 128
    public static let maxDisplayNameScalars = 120
    public static let maxHosts = 64
    public static let maxBots = 128
    public static let maxVaults = 128
    public static let maxHubHostsToProbe = 16
}

/// Encodes and decodes globally unique composite entity IDs so multi-host Hubs never
/// collide when two hosts share a default workspace or vault ID.
public enum PocketAgentEntityIDCodec {
    public static let separator = "::"

    public static func encode(hostID: String?, itemID: String) -> String {
        guard let hostID, !hostID.isEmpty else { return itemID }
        return "\(hostID)\(separator)\(itemID)"
    }

    public static func decode(_ compositeID: String) -> (hostID: String?, itemID: String) {
        guard let range = compositeID.range(of: separator) else {
            return (nil, compositeID)
        }
        let host = String(compositeID[..<range.lowerBound])
        let item = String(compositeID[range.upperBound...])
        guard !host.isEmpty, !item.isEmpty else {
            return (nil, compositeID)
        }
        return (host, item)
    }
}

/// Strict sanitizer guaranteeing cached entity metadata holds ONLY valid IDs,
/// single-line non-secret display names, and closed kinds — never prompts,
/// transcripts, note bodies, or credentials.
public enum PocketAgentEntitySanitizer {
    public static func sanitizeID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= PocketAgentEntityLimits.maxIDLength,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains(".."),
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        return trimmed
    }

    public static func sanitizeDisplayName(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .filter { !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty,
              !SpotlightRequestValidator.looksLikeSecret(cleaned) else {
            return nil
        }
        return String(cleaned.unicodeScalars.prefix(PocketAgentEntityLimits.maxDisplayNameScalars))
    }
}

/// Cached non-sensitive Hub host metadata (`id`, `displayName`, `kind`, `isDefault`).
public struct CachedHostEntityRecord: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let displayName: String
    public let kind: PocketAgentEntityKind
    public let isDefault: Bool

    public init?(
        id: String,
        displayName: String,
        isDefault: Bool = false
    ) {
        guard let cleanID = PocketAgentEntitySanitizer.sanitizeID(id),
              let cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) else {
            return nil
        }
        self.id = cleanID
        self.displayName = cleanName
        self.kind = .host
        self.isDefault = isDefault
    }
}

/// Cached non-sensitive Pocket Agent metadata (`id`, `workspaceID`, `displayName`, `kind`, optional host).
public struct CachedBotEntityRecord: Codable, Equatable, Hashable, Identifiable, Sendable {
    /// Composite ID (`hostID::workspaceID` on Hub, `workspaceID` standalone) for unambiguous Shortcuts identity.
    public let id: String
    public let workspaceID: String
    public let displayName: String
    public let kind: PocketAgentEntityKind
    public let hostID: String?
    public let hostLabel: String?
    public let isDefault: Bool

    public init?(
        workspaceID: String,
        displayName: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        isDefault: Bool = false
    ) {
        guard let cleanWorkspaceID = PocketAgentEntitySanitizer.sanitizeID(workspaceID),
              let cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) else {
            return nil
        }
        let cleanHostID = PocketAgentEntitySanitizer.sanitizeID(hostID)
        let cleanHostLabel = cleanHostID != nil
            ? PocketAgentEntitySanitizer.sanitizeDisplayName(hostLabel)
            : nil
        self.id = PocketAgentEntityIDCodec.encode(hostID: cleanHostID, itemID: cleanWorkspaceID)
        self.workspaceID = cleanWorkspaceID
        self.displayName = cleanName
        self.kind = .pocketAgent
        self.hostID = cleanHostID
        self.hostLabel = cleanHostLabel
        self.isDefault = isDefault
    }
}

/// Cached non-sensitive Notes vault metadata (`id`, `vaultID`, `displayName`, `kind`, optional host).
public struct CachedVaultEntityRecord: Codable, Equatable, Hashable, Identifiable, Sendable {
    /// Composite ID (`hostID::vaultID` on Hub, `vaultID` standalone) for unambiguous Shortcuts identity.
    public let id: String
    public let vaultID: String
    public let displayName: String
    public let kind: PocketAgentEntityKind
    public let hostID: String?
    public let hostLabel: String?

    public init?(
        vaultID: String,
        displayName: String,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) {
        guard let cleanVaultID = PocketAgentEntitySanitizer.sanitizeID(vaultID),
              let cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(displayName) else {
            return nil
        }
        let cleanHostID = PocketAgentEntitySanitizer.sanitizeID(hostID)
        let cleanHostLabel = cleanHostID != nil
            ? PocketAgentEntitySanitizer.sanitizeDisplayName(hostLabel)
            : nil
        self.id = PocketAgentEntityIDCodec.encode(hostID: cleanHostID, itemID: cleanVaultID)
        self.vaultID = cleanVaultID
        self.displayName = cleanName
        self.kind = .notesVault
        self.hostID = cleanHostID
        self.hostLabel = cleanHostLabel
    }
}

/// Strictly non-sensitive entity snapshot cached for the active server/Hub.
/// Cleared immediately on logout, server switch, or server deletion.
public struct PocketAgentEntityCacheSnapshot: Codable, Equatable, Sendable {
    public static let currentVersion = 1

    public let version: Int
    public let profileID: UUID
    public let hosts: [CachedHostEntityRecord]
    public let bots: [CachedBotEntityRecord]
    public let vaults: [CachedVaultEntityRecord]
    public let updatedAt: Date

    public init(
        profileID: UUID,
        hosts: [CachedHostEntityRecord] = [],
        bots: [CachedBotEntityRecord] = [],
        vaults: [CachedVaultEntityRecord] = [],
        updatedAt: Date = Date()
    ) {
        self.version = Self.currentVersion
        self.profileID = profileID
        self.hosts = Array(Self.dedupByID(hosts).prefix(PocketAgentEntityLimits.maxHosts))
        self.bots = Array(Self.dedupByID(bots).prefix(PocketAgentEntityLimits.maxBots))
        self.vaults = Array(Self.dedupByID(vaults).prefix(PocketAgentEntityLimits.maxVaults))
        self.updatedAt = updatedAt
    }

    private static func dedupByID<T: Identifiable>(_ items: [T]) -> [T] where T.ID == String {
        var seen: Set<String> = []
        var out: [T] = []
        for item in items where seen.insert(item.id).inserted {
            out.append(item)
        }
        return out
    }
}

/// Thread-safe persistent store for `PocketAgentEntityCacheSnapshot` (non-sensitive
/// IDs, display names, and kinds only; excluded from iCloud backup; wiped on logout
/// and server switch).
public final class PocketAgentEntityCacheStore: @unchecked Sendable {
    public let fileURL: URL

    private let lock = NSLock()
    private let fileManager: FileManager

    public init(fileURL: URL, fileManager: FileManager = .default) {
        self.fileURL = fileURL.standardizedFileURL
        self.fileManager = fileManager
    }

    public convenience init(paths: AppGroupPaths, fileManager: FileManager = .default) {
        self.init(fileURL: paths.entityCacheURL, fileManager: fileManager)
    }

    public func load() -> PocketAgentEntityCacheSnapshot? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(
                  PocketAgentEntityCacheSnapshot.self,
                  from: data
              ) else {
            return nil
        }
        return decoded
    }

    /// Loads the cached entity snapshot ONLY if it belongs to `activeProfileID`.
    public func load(forProfileID activeProfileID: UUID) -> PocketAgentEntityCacheSnapshot? {
        guard let snapshot = load(), snapshot.profileID == activeProfileID else {
            return nil
        }
        return snapshot
    }

    public func save(_ snapshot: PocketAgentEntityCacheSnapshot) throws {
        lock.lock()
        defer { lock.unlock() }
        let data = try SharedContainerFileIO.makeEncoder().encode(snapshot)
        try SharedContainerFileIO.writeAtomically(data, to: fileURL, fileManager: fileManager)
        var mutableURL = fileURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
    }

    /// Clears the cache unconditionally (called on logout, server switch, or removing all servers).
    public func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        try? fileManager.removeItem(at: fileURL)
    }

    /// Clears the cache if it belongs to `profileID`.
    public func clear(forProfileID profileID: UUID) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(
                  PocketAgentEntityCacheSnapshot.self,
                  from: data
              ),
              decoded.profileID == profileID else {
            return
        }
        try? fileManager.removeItem(at: fileURL)
    }
}

// MARK: - EntityQuery Lookup & Filtering Engine

/// Pure Foundation query engine backing `PocketAgentHostEntityQuery`,
/// `PocketAgentBotEntityQuery`, and `PocketAgentVaultEntityQuery`.
///
/// Enforces `AppLockPolicy.allowsEntityQuery` (throwing `HeadlessClientError.appLocked`
/// whenever App Lock is active) and scopes every lookup strictly to the active server profile.
public struct PocketAgentEntityQueryEngine: Sendable {
    public let store: PocketAgentEntityCacheStore
    public let lockChecker: HeadlessAppLockChecker
    public let activeProfileIDProvider: @Sendable () -> UUID?

    public init(
        store: PocketAgentEntityCacheStore,
        lockChecker: HeadlessAppLockChecker,
        activeProfileIDProvider: @escaping @Sendable () -> UUID?
    ) {
        self.store = store
        self.lockChecker = lockChecker
        self.activeProfileIDProvider = activeProfileIDProvider
    }

    // MARK: Hosts

    public func hosts(forIdentifiers identifiers: [String]) throws -> [CachedHostEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        let byID = Dictionary(uniqueKeysWithValues: snapshot.hosts.map { ($0.id, $0) })
        return identifiers.compactMap { byID[$0] }
    }

    public func matchingHosts(_ query: String) throws -> [CachedHostEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.filterAndRank(
            snapshot.hosts,
            query: query,
            name: \.displayName,
            secondary: { _ in nil },
            isDefault: \.isDefault
        )
    }

    public func suggestedHosts() throws -> [CachedHostEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.sortDefaultFirst(snapshot.hosts, name: \.displayName, isDefault: \.isDefault)
    }

    // MARK: Pocket Agents (Bots)

    public func bots(forIdentifiers identifiers: [String]) throws -> [CachedBotEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        let byID = Dictionary(uniqueKeysWithValues: snapshot.bots.map { ($0.id, $0) })
        return identifiers.compactMap { id in
            if let exact = byID[id] { return exact }
            // Graceful lookup if an unqualified workspaceID was stored from standalone mode.
            return snapshot.bots.first { $0.workspaceID == id }
        }
    }

    public func matchingBots(_ query: String) throws -> [CachedBotEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.filterAndRank(
            snapshot.bots,
            query: query,
            name: \.displayName,
            secondary: \.hostLabel,
            isDefault: \.isDefault
        )
    }

    public func suggestedBots() throws -> [CachedBotEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.sortDefaultFirst(snapshot.bots, name: \.displayName, isDefault: \.isDefault)
    }

    // MARK: Notes Vaults

    public func vaults(forIdentifiers identifiers: [String]) throws -> [CachedVaultEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        let byID = Dictionary(uniqueKeysWithValues: snapshot.vaults.map { ($0.id, $0) })
        return identifiers.compactMap { id in
            if let exact = byID[id] { return exact }
            return snapshot.vaults.first { $0.vaultID == id }
        }
    }

    public func matchingVaults(_ query: String) throws -> [CachedVaultEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.filterAndRank(
            snapshot.vaults,
            query: query,
            name: \.displayName,
            secondary: \.hostLabel,
            isDefault: { _ in false }
        )
    }

    public func suggestedVaults() throws -> [CachedVaultEntityRecord] {
        let snapshot = try requireUnlockedSnapshot()
        guard let snapshot else { return [] }
        return Self.sortDefaultFirst(snapshot.vaults, name: \.displayName, isDefault: { _ in false })
    }

    // MARK: Helpers

    private func requireUnlockedSnapshot() throws -> PocketAgentEntityCacheSnapshot? {
        guard AppLockPolicy.allowsEntityQuery(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            throw HeadlessClientError.appLocked
        }
        guard let activeProfileID = activeProfileIDProvider() else {
            return nil
        }
        return store.load(forProfileID: activeProfileID)
    }

    private static func sortDefaultFirst<T>(
        _ items: [T],
        name: (T) -> String,
        isDefault: (T) -> Bool
    ) -> [T] {
        items.sorted { lhs, rhs in
            if isDefault(lhs) != isDefault(rhs) {
                return isDefault(lhs)
            }
            return name(lhs).localizedCaseInsensitiveCompare(name(rhs)) == .orderedAscending
        }
    }

    private static func filterAndRank<T>(
        _ items: [T],
        query: String,
        name: (T) -> String,
        secondary: (T) -> String?,
        isDefault: (T) -> Bool
    ) -> [T] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else {
            return sortDefaultFirst(items, name: name, isDefault: isDefault)
        }

        let scored: [(item: T, rank: Int)] = items.compactMap { item in
            let primary = name(item).lowercased()
            let sec = secondary(item)?.lowercased() ?? ""
            if primary == needle {
                return (item, 0)
            }
            if primary.hasPrefix(needle) {
                return (item, 1)
            }
            if primary.contains(needle) {
                return (item, 2)
            }
            if !sec.isEmpty && sec.contains(needle) {
                return (item, 3)
            }
            return nil
        }

        return scored
            .sorted { lhs, rhs in
                if lhs.rank != rhs.rank { return lhs.rank < rhs.rank }
                if isDefault(lhs.item) != isDefault(rhs.item) { return isDefault(lhs.item) }
                return name(lhs.item).localizedCaseInsensitiveCompare(name(rhs.item)) == .orderedAscending
            }
            .map(\.item)
    }
}

// MARK: - Foreground Entity Refresher

/// Refreshes strictly non-sensitive Hosts, Pocket Agents, and Notes Vaults metadata from
/// existing server/Hub endpoints (`/api/hub/hosts`, `/api/planner/workspaces`, `/api/notes/vaults`).
///
/// Clears cached entities immediately on HTTP 401/403 (logged out) and skips refresh while locked.
public struct PocketAgentEntityRefresher: Sendable {
    public let store: PocketAgentEntityCacheStore
    public let transport: HeadlessHTTPTransport
    public let cookieProvider: SessionCookieProvider
    public let lockChecker: HeadlessAppLockChecker

    public init(
        store: PocketAgentEntityCacheStore,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        lockChecker: HeadlessAppLockChecker
    ) {
        self.store = store
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.lockChecker = lockChecker
    }

    @discardableResult
    public func refresh(
        for profile: ServerProfile,
        isStillActive: @Sendable () -> Bool = { true },
        now: Date = Date()
    ) async -> PocketAgentEntityCacheSnapshot? {
        guard AppLockPolicy.allowsEntityQuery(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            return nil
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return nil
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            store.clear(forProfileID: profile.id)
            return nil
        }

        var hosts: [CachedHostEntityRecord] = []
        var bots: [CachedBotEntityRecord] = []
        var vaults: [CachedVaultEntityRecord] = []
        var didReceiveAnySuccess = false

        if profile.kind == .hub {
            if let hostsReq = CaptureRequestBuilder.listHubHostsRequest(
                baseURLString: profile.urlString,
                cookieHeader: cookieHeader
            ),
               let (data, http) = try? await transport.data(for: hostsReq, originGuard: originGuard) {
                if http.statusCode == 401 || http.statusCode == 403 {
                    store.clearAll()
                    return nil
                }
                if (200...299).contains(http.statusCode) {
                    didReceiveAnySuccess = true
                    struct HostsEnv: Decodable { let hosts: [SharedHostHint] }
                    let parsed = (try? JSONDecoder().decode(HostsEnv.self, from: data))?.hosts ?? []
                    hosts = parsed
                        .filter(\.enabled)
                        .compactMap { CachedHostEntityRecord(id: $0.id, displayName: $0.label, isDefault: $0.isDefault) }
                }
            }

            let orderedHosts = hosts
                .sorted { lhs, rhs in
                    if lhs.isDefault != rhs.isDefault { return lhs.isDefault }
                    return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
                }
                .prefix(PocketAgentEntityLimits.maxHubHostsToProbe)

            for host in orderedHosts {
                guard isStillActive() else { return nil }
                let (hostBots, hostVaults, authExpired, hostSuccess) = await fetchHostEntities(
                    baseURLString: profile.urlString,
                    hostID: host.id,
                    hostLabel: host.displayName,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
                if authExpired {
                    store.clearAll()
                    return nil
                }
                if hostSuccess { didReceiveAnySuccess = true }
                bots.append(contentsOf: hostBots)
                vaults.append(contentsOf: hostVaults)
            }
        } else {
            let (standaloneBots, standaloneVaults, authExpired, ok) = await fetchHostEntities(
                baseURLString: profile.urlString,
                hostID: nil,
                hostLabel: nil,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
            if authExpired {
                store.clearAll()
                return nil
            }
            if ok { didReceiveAnySuccess = true }
            bots = standaloneBots
            vaults = standaloneVaults
        }

        guard didReceiveAnySuccess,
              isStillActive(),
              AppLockPolicy.allowsEntityQuery(isLocked: lockChecker.isLockedForHeadlessExecution()) else {
            return nil
        }

        let snapshot = PocketAgentEntityCacheSnapshot(
            profileID: profile.id,
            hosts: hosts,
            bots: bots,
            vaults: vaults,
            updatedAt: now
        )
        try? store.save(snapshot)
        return snapshot
    }

    private func fetchHostEntities(
        baseURLString: String,
        hostID: String?,
        hostLabel: String?,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> (bots: [CachedBotEntityRecord], vaults: [CachedVaultEntityRecord], authExpired: Bool, anySuccess: Bool) {
        var bots: [CachedBotEntityRecord] = []
        var vaults: [CachedVaultEntityRecord] = []
        var anySuccess = false

        if let wsReq = HeadlessRequestBuilder.listPlannerWorkspacesRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
           let (data, http) = try? await transport.data(for: wsReq, originGuard: originGuard) {
            if http.statusCode == 401 || http.statusCode == 403 {
                return ([], [], true, false)
            }
            if (200...299).contains(http.statusCode) {
                anySuccess = true
                struct WSItem: Decodable {
                    let id: String
                    let name: String
                    let isDefault: Bool?
                }
                struct WSEnv: Decodable { let workspaces: [WSItem] }
                let list = (try? JSONDecoder().decode(WSEnv.self, from: data))?.workspaces ?? []
                bots = list.compactMap {
                    CachedBotEntityRecord(
                        workspaceID: $0.id,
                        displayName: $0.name,
                        hostID: hostID,
                        hostLabel: hostLabel,
                        isDefault: $0.isDefault == true
                    )
                }
            }
        }

        if let vaultsReq = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
           let (data, http) = try? await transport.data(for: vaultsReq, originGuard: originGuard) {
            if http.statusCode == 401 || http.statusCode == 403 {
                return ([], [], true, false)
            }
            if (200...299).contains(http.statusCode) {
                anySuccess = true
                struct VaultsEnv: Decodable { let vaults: [SharedVaultHint] }
                let list = (try? JSONDecoder().decode(VaultsEnv.self, from: data))?.vaults ?? []
                vaults = list.compactMap {
                    CachedVaultEntityRecord(
                        vaultID: $0.id,
                        displayName: $0.name,
                        hostID: hostID,
                        hostLabel: hostLabel
                    )
                }
            }
        }

        return (bots, vaults, false, anySuccess)
    }
}
