#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore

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

    private let engine: ICloudProfileSyncEngine
    private weak var serverStore: ServerStore?
    private weak var macroStore: TerminalMacroStore?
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
        isLockedProvider: @escaping () -> Bool
    ) {
        self.serverStore = serverStore
        self.macroStore = macroStore
        self.isLockedProvider = isLockedProvider

        macroStore.onMacroDeleted = { [weak self] macroID, deletedAtMs in
            self?.recordMacroDeleted(id: macroID, atEpochMs: deletedAtMs)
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
        engine.recordMacroDeleted(id: id, atEpochMs: atEpochMs)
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
                || serverStore.profiles.map(\.name) != result.mergedProfiles.map(\.name) {
                serverStore.applyMergedProfiles(result.mergedProfiles)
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
