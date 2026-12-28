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
/// Delegates store observation, post-mutation coalesced deferral, re-entrancy
/// suppression, and merge execution to Foundation-only `MacICloudProfileSyncCoordinator`
/// while adding `#if PAID_RELEASE`-only `NSUbiquitousKeyValueStore` external-change
/// observation.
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

    public var isEnabled: Bool { coordinator.isEnabled }
    public var isSyncing: Bool { coordinator.isSyncing }
    public var lastSyncedAt: Date? { coordinator.lastSyncedAt }
    public var lastErrorMessage: String? { coordinator.lastErrorMessage }
    public var lastWarningMessage: String? { coordinator.lastWarningMessage }

    private let coordinator: MacICloudProfileSyncCoordinator
    private var isLockedProvider: () -> Bool = { false }
    private var forwardCancellable: AnyCancellable?
    private var externalChangeCancellable: AnyCancellable?

    public init(engine: ICloudProfileSyncEngine = ICloudProfileSyncEngine()) {
        self.coordinator = MacICloudProfileSyncCoordinator(engine: engine)
        self.forwardCancellable = coordinator.objectWillChange
            .sink { [weak self] _ in
                self?.objectWillChange.send()
            }
        installExternalObserverIfSupported()
    }

    public func bind(
        serverStore: ServerStore,
        macroStore: TerminalMacroStore = .shared,
        cleanupHandler: any ServerProfileCleanupHandling,
        isLockedProvider: @escaping () -> Bool
    ) {
        self.isLockedProvider = isLockedProvider
        coordinator.bind(
            serverStore: serverStore,
            macroStore: macroStore,
            cleanupHandler: cleanupHandler,
            isLockedProvider: isLockedProvider
        )
    }

    public func setEnabled(_ enabled: Bool, isLocked: Bool) {
        coordinator.setEnabled(enabled, isLocked: isLocked)
    }

    public func recordProfileDeleted(
        id: UUID,
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        pushImmediately: Bool = true
    ) {
        coordinator.recordProfileDeleted(
            id: id,
            atEpochMs: atEpochMs,
            pushImmediately: pushImmediately
        )
    }

    public func recordMacroDeleted(
        id: String,
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        coordinator.recordMacroDeleted(id: id, atEpochMs: atEpochMs)
    }

    public func recordMacrosDeleted(
        ids: [String],
        atEpochMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        coordinator.recordMacrosDeleted(ids: ids, atEpochMs: atEpochMs)
    }

    public func pushLocalChangesIfEligible() {
        coordinator.pushLocalChangesIfEligible()
    }

    public func syncNow(isLocked: Bool) {
        coordinator.syncNow(isLocked: isLocked)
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
