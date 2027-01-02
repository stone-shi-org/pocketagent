#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore

/// Single source of truth for per-server local state cleanup when a profile is
/// deleted (locally or via iCloud sync), replaced by a new ID during iCloud
/// deduplication, or edited to a different origin.
@MainActor
public final class ServerProfileLifecycleCleanup: ServerProfileCleanupHandling {
    public static let shared = ServerProfileLifecycleCleanup()

    public init() {}

    public func handleServerDeleted(
        _ profile: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    ) {
        RemotePushManager.shared.unregister(from: profile)
        LiveActivityManager.shared.handleServerDeleted(profile)
        SharedContainerCoordinator.shared.handleServerDeleted(profile)
        SpotlightIndexManager.shared.handleServerDeleted(profile)
        CommandPaletteStore.shared.handleServerDeleted(profile)
        OfflineNotesStore.shared.handleServerDeleted(profile)
        NativeNotesTreePreferences.shared.wipeServer(serverID: profile.id)
        UserDefaultsLastUsedHostStore.shared.clearHostID(forServerID: profile.id)
        if remainingProfiles.isEmpty {
            NativeNotesTreePreferences.shared.wipeAll()
            UserDefaultsLastUsedHostStore.shared.clearAll()
        }
        HandoffManager.shared.handleServerDeleted(profile)
        DiagnosticsHealthTracker.shared.remove(for: profile.id)
        if wasActive {
            PiPStatusMonitor.shared.resetOnServerSwitchOrDelete()
        }
        KeepAwakeManager.shared.handleServerDeleted(
            profileID: profile.id,
            wasActiveProfile: wasActive,
            remainingProfilesEmpty: remainingProfiles.isEmpty
        )
        Task {
            await WebCacheManager.shared.evictCache(
                for: profile,
                remainingProfiles: remainingProfiles
            )
        }
    }

    public func handleServerOriginChanged(
        previous: ServerProfile,
        updated: ServerProfile,
        remainingProfiles: [ServerProfile],
        wasActive: Bool
    ) {
        let plan = ServerLifecycleCleanupPolicy.planForEdit(previous: previous, updated: updated)
        guard plan.hasAnyAction else {
            // Same-origin edits (label rename, kind change, path-only edit) revoke
            // and discard nothing.
            return
        }
        // Origin-aware mTLS revocation: revokes any identity bound to the old origin
        // while preserving a replacement identity already imported for `updated.origin`.
        if plan.revokeMTLSIdentity {
            ClientIdentityStore.shared.handleServerOriginChanged(
                profileID: previous.id,
                oldOrigin: previous.origin,
                newOrigin: updated.origin
            )
        }
        if plan.unregisterPushAndLiveActivities {
            RemotePushManager.shared.unregister(from: previous)
            LiveActivityManager.shared.handleServerDeleted(previous)
        }
        SharedContainerCoordinator.shared.handleServerOriginChanged(
            previous: previous,
            updated: updated
        )
        if plan.clearReadOnlyCaches {
            SpotlightIndexManager.shared.handleServerDeleted(previous)
            CommandPaletteStore.shared.handleServerDeleted(previous)
            OfflineNotesStore.shared.handleServerOriginChanged(previous: previous, updated: updated)
            NativeNotesTreePreferences.shared.wipeServer(serverID: previous.id)
            UserDefaultsLastUsedHostStore.shared.clearHostID(forServerID: previous.id)
            HandoffManager.shared.handleServerDeleted(previous)
            DiagnosticsHealthTracker.shared.remove(for: previous.id)
            if wasActive {
                PiPStatusMonitor.shared.resetOnServerSwitchOrDelete()
            }
            Task {
                await WebCacheManager.shared.evictCache(
                    for: previous,
                    remainingProfiles: remainingProfiles
                )
            }
        }
    }
}

/// Coordinates opt-in `PaidRelease` iCloud KVS sync between `ServerStore`,
/// `TerminalMacroStore`, and `NSUbiquitousKeyValueStore` (PA-365).
///
/// On `FreeDev` / `FreeRelease` builds, `isSupportedOnCurrentBuild` is `false` and
/// `NSUbiquitousKeyValueStore` is never compiled or accessed.
/// Strictly OFF by default and paused/refused while App Lock is active.
@MainActor
public final class ICloudProfileSyncManager: ObservableObject {
    public static let shared = ICloudProfileSyncManager()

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
    private var externalChangeCancellable: AnyCancellable?

    public init(engine: ICloudProfileSyncEngine = ICloudProfileSyncEngine()) {
        self.engine = engine
        self.isEnabled = engine.isEnabled
        installExternalObserverIfSupported()
    }

    public func bind(
        serverStore: ServerStore,
        macroStore: TerminalMacroStore,
        cleanupHandler: any ServerProfileCleanupHandling = ServerProfileLifecycleCleanup.shared,
        isLockedProvider: @escaping () -> Bool
    ) {
        self.serverStore = serverStore
        self.macroStore = macroStore
        self.cleanupHandler = cleanupHandler
        self.isLockedProvider = isLockedProvider
        serverStore.cleanupHandler = cleanupHandler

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
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        engine.recordProfileDeleted(id: id, atEpochMs: atEpochMs)
        pushLocalChangesIfEligible()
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
                    cleanupHandler: cleanupHandler ?? ServerProfileLifecycleCleanup.shared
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
            lastErrorMessage = error.localizedDescription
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
