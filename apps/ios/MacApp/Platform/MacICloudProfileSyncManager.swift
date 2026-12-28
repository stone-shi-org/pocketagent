#if os(macOS)
import Combine
import Foundation
import PocketAgentCore

/// Coordinates opt-in `PaidRelease` iCloud KVS sync between `ServerStore`,
/// `TerminalMacroStore`, and `NSUbiquitousKeyValueStore` on macOS (PA-429).
///
/// Mirrors iOS `ICloudProfileSyncManager` (PA-365) and shares the exact same
/// `$(TeamIdentifierPrefix)com.shifamily.pocketagent` iCloud KVS container so
/// server lists, host color tags, and non-secret terminal macros stay in sync
/// across iPhone, iPad, and Mac.
///
/// Security & build-tier invariants:
/// - On `FreeDev` / `FreeRelease` (`PocketAgentMac`), `isSupportedOnCurrentBuild`
///   is `false` and `NSUbiquitousKeyValueStore` is never compiled or accessed.
/// - Strictly OFF by default (`isEnabled == false`).
/// - Refuses all KVS reads/writes while App Lock is active (`isLocked == true`).
/// - Every outbound write and inbound read passes `ICloudSyncSchemaGuard`:
///   cookies, session IDs, auth tokens, APNs tokens, mTLS client certificates,
///   Spotlight indexes, notes, transcripts, and offline captures NEVER enter KVS.
@MainActor
public final class MacICloudProfileSyncManager: ObservableObject {
    public static let shared = MacICloudProfileSyncManager()

    public static var isSupportedOnCurrentBuild: Bool {
        ICloudProfileSyncEngine.isSupportedOnCurrentBuild
    }

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isSyncing = false
    @Published public private(set) var lastSyncedAt: Date?
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var lastWarningMessage: String?

    private let engine: ICloudProfileSyncEngine
    private weak var serverStore: ServerStore?
    private weak var macroStore: TerminalMacroStore?
    private weak var cleanupHandler: (any ServerProfileCleanupHandling)?
    private var isLockedProvider: () -> Bool = { false }
    private var isApplyingRemoteMerge = false
    private var cancellables: Set<AnyCancellable> = []
    private var externalChangeCancellable: AnyCancellable?

    public init(engine: ICloudProfileSyncEngine = ICloudProfileSyncEngine()) {
        self.engine = engine
        self.isEnabled = engine.isEnabled
        installExternalObserverIfSupported()
    }

    public func bind(
        serverStore: ServerStore,
        macroStore: TerminalMacroStore = .shared,
        cleanupHandler: any ServerProfileCleanupHandling,
        isLockedProvider: @escaping () -> Bool
    ) {
        self.serverStore = serverStore
        self.macroStore = macroStore
        self.cleanupHandler = cleanupHandler
        self.isLockedProvider = isLockedProvider
        serverStore.cleanupHandler = cleanupHandler

        cancellables.removeAll()

        serverStore.$profiles
            .dropFirst()
            .sink { [weak self] _ in
                self?.pushLocalChangesIfEligible()
            }
            .store(in: &cancellables)

        macroStore.$macros
            .dropFirst()
            .sink { [weak self] _ in
                self?.pushLocalChangesIfEligible()
            }
            .store(in: &cancellables)

        macroStore.onMacrosDeleted = { [weak self] macroIDs, deletedAtMs in
            self?.recordMacrosDeleted(ids: macroIDs, atEpochMs: deletedAtMs)
        }

        if isEnabled && !isLockedProvider() {
            syncNow(isLocked: false)
        }
    }

    public func setEnabled(_ enabled: Bool, isLocked: Bool) {
        guard Self.isSupportedOnCurrentBuild else {
            isEnabled = false
            return
        }
        guard !isLocked else { return }
        if engine.setEnabled(enabled, isLocked: isLocked) {
            isEnabled = engine.isEnabled
            lastErrorMessage = nil
            lastWarningMessage = nil
            if isEnabled {
                syncNow(isLocked: isLocked)
            }
        }
    }

    public func recordProfileDeleted(
        id: UUID,
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        pushImmediately: Bool = true
    ) {
        engine.recordProfileDeleted(id: id, atEpochMs: atEpochMs)
        if pushImmediately {
            pushLocalChangesIfEligible()
        }
    }

    public func recordMacroDeleted(
        id: String,
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        recordMacrosDeleted(ids: [id], atEpochMs: atEpochMs)
    }

    public func recordMacrosDeleted(
        ids: [String],
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        engine.recordMacrosDeleted(ids: ids, atEpochMs: atEpochMs)
        pushLocalChangesIfEligible()
    }

    public func pushLocalChangesIfEligible() {
        guard !isApplyingRemoteMerge,
              Self.isSupportedOnCurrentBuild,
              isEnabled,
              !isLockedProvider() else {
            return
        }
        syncNow(isLocked: false)
    }

    public func syncNow(isLocked: Bool) {
        guard Self.isSupportedOnCurrentBuild, isEnabled, !isLocked else { return }
        guard let serverStore, let macroStore else { return }
        guard !isSyncing else { return }

        isSyncing = true
        lastErrorMessage = nil
        defer { isSyncing = false }

        do {
            let result = try engine.sync(
                localProfiles: serverStore.profiles,
                localMacros: macroStore.macros,
                isLocked: isLocked
            )
            isApplyingRemoteMerge = true
            defer { isApplyingRemoteMerge = false }

            if serverStore.profiles.map(\.id) != result.mergedProfiles.map(\.id)
                || serverStore.profiles.map(\.urlString) != result.mergedProfiles.map(\.urlString)
                || serverStore.profiles.map(\.name) != result.mergedProfiles.map(\.name)
                || serverStore.profiles.map(\.kind) != result.mergedProfiles.map(\.kind)
                || serverStore.profiles.map(\.colorTag) != result.mergedProfiles.map(\.colorTag)
                || serverStore.profiles.map(\.hostColorTags) != result.mergedProfiles.map(\.hostColorTags) {
                serverStore.applyMergedProfiles(
                    result.mergedProfiles,
                    cleanupHandler: cleanupHandler
                )
            }
            if macroStore.macros != result.mergedMacros {
                try? macroStore.importSnapshot(
                    TerminalMacroCatalogSnapshot(
                        schemaVersion: TerminalMacroLimits.schemaVersion,
                        updatedAtEpochMs: result.syncedAtEpochMs,
                        macros: result.mergedMacros
                    )
                )
            }
            lastWarningMessage = result.warnings.isEmpty ? nil : result.warnings.joined(separator: " ")
            lastSyncedAt = Date(timeIntervalSince1970: TimeInterval(result.syncedAtEpochMs) / 1000.0)
        } catch {
            lastErrorMessage = DiagnosticsSanitizer.sanitizeShortReason(error.localizedDescription)
        }
    }

    private func installExternalObserverIfSupported() {
        #if PAID_RELEASE
        guard Self.isSupportedOnCurrentBuild else { return }
        externalChangeCancellable = NotificationCenter.default
            .publisher(
                for: NSUbiquitousKeyValueStore.didChangeExternallyNotification,
                object: NSUbiquitousKeyValueStore.default
            )
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self, self.isEnabled, !self.isLockedProvider() else { return }
                self.syncNow(isLocked: false)
            }
        #endif
    }
}
#endif
