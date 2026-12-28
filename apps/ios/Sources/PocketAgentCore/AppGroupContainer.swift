import Foundation

/// Compile-time and runtime configuration for the shared App Group container and
/// Keychain access group shared between the main app, Share Extension, and Widget Extension.
///
/// `FreeDev` and default SwiftPM/`xtool` builds keep `isPaidRelease == false` so
/// neither paid entitlement is requested or passed to Keychain queries (`errSecMissingEntitlement`).
public enum AppGroupConfig {
    public static let suiteName = "group.com.shifamily.pocketagent"
    public static let keychainAccessGroupSuffix = "com.shifamily.pocketagent.shared"
    public static let sharedSessionKeychainService = "com.shifamily.pocketagent.shared-session"
    public static let appIdentifierPrefixInfoPlistKey = "PocketAgentAppIdentifierPrefix"
    public static let fallbackDirectoryName = "PocketAgentShared"

    #if PAID_RELEASE
    public static let isPaidRelease = true
    #else
    public static let isPaidRelease = false
    #endif

    /// Builds `<AppIdentifierPrefix>com.shifamily.pocketagent.shared` for `kSecAttrAccessGroup`
    /// only when running a `PaidRelease` build whose `Info.plist` carries an expanded team prefix.
    /// Returns `nil` on `FreeDev`, SwiftPM/`xtool`, or when Xcode did not expand `$(AppIdentifierPrefix)`.
    public static func resolveKeychainAccessGroup(
        appIdentifierPrefix: String? = Bundle.main.object(forInfoDictionaryKey: appIdentifierPrefixInfoPlistKey) as? String,
        isPaidRelease: Bool = AppGroupConfig.isPaidRelease
    ) -> String? {
        guard isPaidRelease, let rawPrefix = appIdentifierPrefix else {
            return nil
        }
        let trimmed = rawPrefix.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("$"),
              !trimmed.contains("("),
              !trimmed.contains(")"),
              trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return nil
        }
        let normalizedPrefix = trimmed.hasSuffix(".") ? trimmed : "\(trimmed)."
        return "\(normalizedPrefix)\(keychainAccessGroupSuffix)"
    }
}

/// Resolution outcome describing whether shared files reside inside the real
/// App Group container or the local sandbox fallback directory.
public struct ResolvedAppGroupContainer: Equatable, Hashable, Sendable {
    public let rootURL: URL
    public let isUsingAppGroup: Bool

    public init(rootURL: URL, isUsingAppGroup: Bool) {
        self.rootURL = rootURL
        self.isUsingAppGroup = isUsingAppGroup
    }

    public var paths: AppGroupPaths {
        AppGroupPaths(rootURL: rootURL)
    }
}

/// Resolves the shared App Group container directory with a deterministic fallback
/// whenever the App Group is unavailable (e.g., `FreeDev`, SwiftPM/`xtool`, or unit tests).
public enum AppGroupContainerResolver {
    public static func resolve(
        suiteName: String = AppGroupConfig.suiteName,
        preferAppGroup: Bool = AppGroupConfig.isPaidRelease,
        containerURLProvider: (String) -> URL? = { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) },
        fallbackRootURL: URL? = nil
    ) -> ResolvedAppGroupContainer {
        if preferAppGroup, let groupURL = containerURLProvider(suiteName) {
            return ResolvedAppGroupContainer(rootURL: groupURL.standardizedFileURL, isUsingAppGroup: true)
        }
        let fallback = (fallbackRootURL ?? defaultFallbackRootURL()).standardizedFileURL
        return ResolvedAppGroupContainer(rootURL: fallback, isUsingAppGroup: false)
    }

    public static func defaultFallbackRootURL(fileManager: FileManager = .default) -> URL {
        if let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            return appSupport.appendingPathComponent(AppGroupConfig.fallbackDirectoryName, isDirectory: true)
        }
        return fileManager.temporaryDirectory.appendingPathComponent(AppGroupConfig.fallbackDirectoryName, isDirectory: true)
    }
}

/// Canonical file locations inside the shared App Group (or fallback) container.
///
/// Privacy & security invariant: NEVER store terminal logs, chat transcripts,
/// session cookies, auth tokens, passwords, or APNs keys under these paths.
/// Secrets belong strictly in the Keychain access group; staged capture files
/// are deleted immediately once flushed or discarded.
public struct AppGroupPaths: Equatable, Hashable, Sendable {
    public let rootURL: URL

    public init(rootURL: URL) {
        self.rootURL = rootURL.standardizedFileURL
    }

    public var serverSnapshotURL: URL {
        rootURL.appendingPathComponent("shared-servers.json", isDirectory: false)
    }

    public var captureQueueDirectoryURL: URL {
        rootURL.appendingPathComponent("capture-queue", isDirectory: true)
    }

    public var captureQueueIndexURL: URL {
        captureQueueDirectoryURL.appendingPathComponent("queue.json", isDirectory: false)
    }

    public var captureQueueLockURL: URL {
        captureQueueDirectoryURL.appendingPathComponent("queue.lock", isDirectory: false)
    }

    public var captureAttachmentsDirectoryURL: URL {
        captureQueueDirectoryURL.appendingPathComponent("attachments", isDirectory: true)
    }

    public var widgetSnapshotURL: URL {
        rootURL.appendingPathComponent("widget-summary.json", isDirectory: false)
    }

    public var widgetRefreshStateURL: URL {
        rootURL.appendingPathComponent("widget-refresh-state.json", isDirectory: false)
    }

    public var appLockStateURL: URL {
        rootURL.appendingPathComponent("app-lock-state.json", isDirectory: false)
    }

    public var pendingLaunchURL: URL {
        rootURL.appendingPathComponent("pending-launch.json", isDirectory: false)
    }

    public var captureHintsURL: URL {
        rootURL.appendingPathComponent("capture-hints.json", isDirectory: false)
    }

    public var entityCacheURL: URL {
        rootURL.appendingPathComponent("entity-cache.json", isDirectory: false)
    }

    public func ensureDirectoriesExist(fileManager: FileManager = .default) throws {
        try MacFileProtection.createProtectedDirectory(at: rootURL, fileManager: fileManager)
        try MacFileProtection.createProtectedDirectory(at: captureQueueDirectoryURL, fileManager: fileManager)
        try MacFileProtection.createProtectedDirectory(at: captureAttachmentsDirectoryURL, fileManager: fileManager)
    }
}

/// Enforces restrictive POSIX permissions (`0700` directories, `0600` files) and
/// `isExcludedFromBackup = true` on macOS wherever iOS `FileProtectionType` is skipped
/// (PA-417). Safe no-op on iOS/watchOS where `FileProtectionType` handles protection.
public enum MacFileProtection {
    public static let directoryMode: Int = 0o700
    public static let fileMode: Int = 0o600

    public static func createProtectedDirectory(
        at url: URL,
        fileManager: FileManager = .default
    ) throws {
        #if os(macOS)
        try fileManager.createDirectory(
            at: url,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: directoryMode)]
        )
        protectDirectory(at: url, fileManager: fileManager)
        #else
        try fileManager.createDirectory(at: url, withIntermediateDirectories: true)
        #endif
    }

    public static func protectDirectory(
        at url: URL,
        fileManager: FileManager = .default
    ) {
        #if os(macOS)
        try? fileManager.setAttributes(
            [.posixPermissions: NSNumber(value: directoryMode)],
            ofItemAtPath: url.path
        )
        excludeFromBackup(at: url)
        #endif
    }

    public static func protectFile(
        at url: URL,
        fileManager: FileManager = .default
    ) {
        #if os(macOS)
        try? fileManager.setAttributes(
            [.posixPermissions: NSNumber(value: fileMode)],
            ofItemAtPath: url.path
        )
        excludeFromBackup(at: url)
        #endif
    }

    public static func protectItem(
        at url: URL,
        fileManager: FileManager = .default
    ) {
        #if os(macOS)
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: url.path, isDirectory: &isDir) else { return }
        if isDir.boolValue {
            protectDirectory(at: url, fileManager: fileManager)
        } else {
            protectFile(at: url, fileManager: fileManager)
        }
        #endif
    }

    private static func excludeFromBackup(at url: URL) {
        #if os(macOS)
        var mutableURL = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
        #endif
    }
}

/// Platform-neutral specification for Keychain queries storing mirrored session cookies
/// in the shared Keychain access group (never in `UserDefaults` or the App Group filesystem).
public struct SharedKeychainQuerySpec: Equatable, Hashable, Sendable {
    public let service: String
    public let account: String
    public let accessGroup: String?
    public let accessibleAfterFirstUnlockThisDeviceOnly: Bool

    /// On macOS, `kSecAttrAccessGroup` is honored strictly by the modern Data Protection
    /// Keychain (`kSecUseDataProtectionKeychain = true`), which requires a provisioned
    /// `keychain-access-groups` entitlement (`PaidRelease` only). Free/ad-hoc macOS builds
    /// leave `accessGroup == nil` and stay on the app-private legacy Keychain.
    public var usesDataProtectionKeychainOnMacOS: Bool {
        accessGroup != nil
    }

    public init(
        originSerialized: String,
        service: String = AppGroupConfig.sharedSessionKeychainService,
        accessGroup: String? = AppGroupConfig.resolveKeychainAccessGroup()
    ) {
        self.service = service
        self.account = originSerialized.lowercased()
        self.accessGroup = accessGroup
        self.accessibleAfterFirstUnlockThisDeviceOnly = true
    }

    public static func make(
        for origin: Origin,
        appIdentifierPrefix: String? = Bundle.main.object(forInfoDictionaryKey: AppGroupConfig.appIdentifierPrefixInfoPlistKey) as? String,
        isPaidRelease: Bool = AppGroupConfig.isPaidRelease
    ) -> SharedKeychainQuerySpec {
        SharedKeychainQuerySpec(
            originSerialized: origin.serialized,
            accessGroup: AppGroupConfig.resolveKeychainAccessGroup(
                appIdentifierPrefix: appIdentifierPrefix,
                isPaidRelease: isPaidRelease
            )
        )
    }
}

/// Serialized PocketAgent session cookie record persisted strictly inside Keychain
/// (never in the App Group filesystem or logs).
public struct SharedSessionCookieRecord: Codable, Equatable, Hashable, Sendable {
    public let origin: String
    public let cookieHeader: String
    public let expiresAtEpochSec: Int?
    public let updatedAtEpochSec: Int

    public init(
        origin: String,
        cookieHeader: String,
        expiresAtEpochSec: Int? = nil,
        updatedAtEpochSec: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.origin = origin.lowercased()
        self.cookieHeader = cookieHeader
        self.expiresAtEpochSec = expiresAtEpochSec
        self.updatedAtEpochSec = updatedAtEpochSec
    }

    public func isExpired(at date: Date = Date()) -> Bool {
        guard let expiresAtEpochSec else { return false }
        return date.timeIntervalSince1970 >= TimeInterval(expiresAtEpochSec)
    }
}

/// Abstraction over session-cookie retrieval so `CaptureQueueFlusher` and
/// `WidgetSummaryClient` stay Foundation-only (main app reads `WKWebsiteDataStore`;
/// extensions read the shared Keychain access group).
public protocol SessionCookieProvider: Sendable {
    func cookieHeader(for url: URL) async -> String?
}

/// Helper for atomic, data-protected JSON writes inside the shared container.
enum SharedContainerFileIO {
    static func writeAtomically(_ data: Data, to url: URL, fileManager: FileManager = .default) throws {
        let dir = url.deletingLastPathComponent()
        try MacFileProtection.createProtectedDirectory(at: dir, fileManager: fileManager)
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try data.write(to: url, options: options)
        MacFileProtection.protectFile(at: url, fileManager: fileManager)
    }

    static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        encoder.dateEncodingStrategy = .secondsSince1970
        return encoder
    }

    static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return decoder
    }
}

/// Read-only snapshot of saved `ServerProfile` metadata mirrored into the shared container.
/// Contains connection metadata only — never cookies, tokens, passwords, or logs.
public struct SharedServerSnapshot: Codable, Equatable, Sendable {
    public static let currentVersion = 1

    public let version: Int
    public let profiles: [ServerProfile]
    public let activeProfileID: UUID?
    /// Non-secret profile IDs that have an mTLS client certificate configured in the main
    /// app's Keychain (used by Share Extension to emit a clear "open PocketAgent to send"
    /// message if the client identity is not accessible from the extension process).
    public let mtlsProfileIDs: Set<UUID>
    public let updatedAt: Date

    private enum CodingKeys: String, CodingKey {
        case version
        case profiles
        case activeProfileID
        case mtlsProfileIDs
        case updatedAt
    }

    public init(
        profiles: [ServerProfile],
        activeProfileID: UUID?,
        mtlsProfileIDs: Set<UUID> = [],
        updatedAt: Date = Date()
    ) {
        self.version = Self.currentVersion
        self.profiles = profiles
        if let activeProfileID, profiles.contains(where: { $0.id == activeProfileID }) {
            self.activeProfileID = activeProfileID
        } else {
            self.activeProfileID = profiles.first?.id
        }
        let validIDs = Set(profiles.map(\.id))
        self.mtlsProfileIDs = mtlsProfileIDs.intersection(validIDs)
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.version = try container.decodeIfPresent(Int.self, forKey: .version) ?? Self.currentVersion
        let decodedProfiles = try container.decode([ServerProfile].self, forKey: .profiles)
        self.profiles = decodedProfiles
        let decodedActive = try container.decodeIfPresent(UUID.self, forKey: .activeProfileID)
        if let decodedActive, decodedProfiles.contains(where: { $0.id == decodedActive }) {
            self.activeProfileID = decodedActive
        } else {
            self.activeProfileID = decodedProfiles.first?.id
        }
        let validIDs = Set(decodedProfiles.map(\.id))
        let decodedMTLS = try container.decodeIfPresent(Set<UUID>.self, forKey: .mtlsProfileIDs) ?? []
        self.mtlsProfileIDs = decodedMTLS.intersection(validIDs)
        self.updatedAt = try container.decodeIfPresent(Date.self, forKey: .updatedAt) ?? Date()
    }

    public var activeProfile: ServerProfile? {
        guard let activeProfileID else { return nil }
        return profiles.first { $0.id == activeProfileID }
    }

    public func hasMTLSIdentity(forProfileID profileID: UUID) -> Bool {
        mtlsProfileIDs.contains(profileID)
    }
}

public struct SharedServerSnapshotStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    public func load() -> SharedServerSnapshot? {
        guard let data = try? Data(contentsOf: paths.serverSnapshotURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(SharedServerSnapshot.self, from: data) else {
            return nil
        }
        return decoded
    }

    public func save(_ snapshot: SharedServerSnapshot) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(snapshot)
        try SharedContainerFileIO.writeAtomically(data, to: paths.serverSnapshotURL)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: paths.serverSnapshotURL)
    }
}

/// Minimal non-secret Hub host descriptor cached for the Share Sheet picker offline.
public struct SharedHostHint: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let isDefault: Bool
    public let enabled: Bool

    public init(id: String, label: String, isDefault: Bool = false, enabled: Bool = true) {
        self.id = id
        self.label = label
        self.isDefault = isDefault
        self.enabled = enabled
    }
}

/// Minimal non-secret Notes vault descriptor cached for the Share Sheet picker offline.
public struct SharedVaultHint: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// Cached Share Sheet destination hints (host IDs/labels and vault IDs/names only).
/// Never stores chat titles, transcripts, terminal logs, note bodies, or secrets.
public struct SharedCaptureHints: Codable, Equatable, Sendable {
    public static let currentVersion = 1
    public static let defaultHostKey = "__default__"

    public let version: Int
    public let profileID: UUID
    public var hosts: [SharedHostHint]
    public var vaultsByHost: [String: [SharedVaultHint]]
    public var lastHostID: String?
    public var lastVaultID: String?
    public var lastDestination: CaptureDestination?
    public var updatedAt: Date

    public init(
        profileID: UUID,
        hosts: [SharedHostHint] = [],
        vaultsByHost: [String: [SharedVaultHint]] = [:],
        lastHostID: String? = nil,
        lastVaultID: String? = nil,
        lastDestination: CaptureDestination? = nil,
        updatedAt: Date = Date()
    ) {
        self.version = Self.currentVersion
        self.profileID = profileID
        self.hosts = hosts
        self.vaultsByHost = vaultsByHost
        self.lastHostID = lastHostID
        self.lastVaultID = lastVaultID
        self.lastDestination = lastDestination
        self.updatedAt = updatedAt
    }

    public func vaults(forHostID hostID: String?) -> [SharedVaultHint] {
        let key = hostID ?? Self.defaultHostKey
        return vaultsByHost[key] ?? []
    }
}

public struct SharedCaptureHintsStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    public func loadAll() -> [UUID: SharedCaptureHints] {
        guard let data = try? Data(contentsOf: paths.captureHintsURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode([String: SharedCaptureHints].self, from: data) else {
            return [:]
        }
        var out: [UUID: SharedCaptureHints] = [:]
        for (key, value) in decoded {
            if let uuid = UUID(uuidString: key) {
                out[uuid] = value
            }
        }
        return out
    }

    public func load(forProfileID profileID: UUID) -> SharedCaptureHints? {
        loadAll()[profileID]
    }

    public func save(_ hints: SharedCaptureHints) throws {
        var all = loadAll()
        all[hints.profileID] = hints
        let keyed = Dictionary(uniqueKeysWithValues: all.map { ($0.key.uuidString, $0.value) })
        let data = try SharedContainerFileIO.makeEncoder().encode(keyed)
        try SharedContainerFileIO.writeAtomically(data, to: paths.captureHintsURL)
    }

    public func remove(forProfileID profileID: UUID) {
        var all = loadAll()
        guard all.removeValue(forKey: profileID) != nil else { return }
        let keyed = Dictionary(uniqueKeysWithValues: all.map { ($0.key.uuidString, $0.value) })
        if let data = try? SharedContainerFileIO.makeEncoder().encode(keyed) {
            try? SharedContainerFileIO.writeAtomically(data, to: paths.captureHintsURL)
        }
    }
}

/// Non-secret mirror of App Lock state stored in the shared App Group so extensions
/// (such as WidgetKit interactive refresh intents) refuse network fetches and never
/// expose counts while App Lock is enabled and locked.
public struct SharedAppLockState: Codable, Equatable, Hashable, Sendable {
    public let isEnabled: Bool
    public let isLocked: Bool
    public let updatedAt: Date

    public init(isEnabled: Bool, isLocked: Bool, updatedAt: Date = Date()) {
        self.isEnabled = isEnabled
        self.isLocked = isLocked
        self.updatedAt = updatedAt
    }

    public var appLockState: AppLockState {
        AppLockState(isEnabled: isEnabled, isLocked: isLocked)
    }
}

public struct SharedAppLockStateStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    public func load() -> SharedAppLockState? {
        guard case .success(let state) = loadStrict() else {
            return nil
        }
        return state
    }

    /// Distinguishes an absent file (`success(nil)`, App Lock not yet enabled/synced)
    /// from an unreadable or corrupt file (`failure`), allowing callers to fail closed.
    public func loadStrict() -> Result<SharedAppLockState?, Error> {
        let url = paths.appLockStateURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            return .success(nil)
        }
        do {
            let data = try Data(contentsOf: url)
            let decoded = try SharedContainerFileIO.makeDecoder().decode(SharedAppLockState.self, from: data)
            return .success(decoded)
        } catch {
            return .failure(error)
        }
    }

    public func save(_ state: SharedAppLockState) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(state)
        try SharedContainerFileIO.writeAtomically(data, to: paths.appLockStateURL)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: paths.appLockStateURL)
    }
}

/// Cross-process `HeadlessAppLockChecker` reading `SharedAppLockStateStore`.
/// Fails closed (reports locked) if the persisted state file exists but is corrupt.
public struct SharedAppLockStateChecker: HeadlessAppLockChecker, Sendable {
    public let store: SharedAppLockStateStore

    public init(paths: AppGroupPaths) {
        self.store = SharedAppLockStateStore(paths: paths)
    }

    public init(store: SharedAppLockStateStore) {
        self.store = store
    }

    public func isLockedForHeadlessExecution() -> Bool {
        switch store.loadStrict() {
        case .failure:
            // Fail closed: a corrupt lock-state file must never bypass App Lock.
            return true
        case .success(let state?):
            return !AppLockPolicy.allowsHeadlessExecution(state: state.appLockState)
        case .success(nil):
            return false
        }
    }
}
