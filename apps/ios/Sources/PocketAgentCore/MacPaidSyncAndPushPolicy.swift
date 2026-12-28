import Combine
import Foundation

/// Canonical identifiers for macOS `PaidRelease` iCloud KVS sync & native APNs push (PA-429).
///
/// Kept in Foundation-only `PocketAgentCore` (no AppKit/UIKit/UserNotifications imports) so
/// `PocketAgentCoreTests` (`x86sim`), `PocketAgentCoreMacTests`, and app extensions share and
/// unit-test every policy directly.
public enum MacPaidPushIdentifiers {
    public static let macOSBundleID = NativePushConfig.macOSDefaultBundleID
    /// Shared with iOS `com.shifamily.pocketagent` so iPhone, iPad, and Mac read/write
    /// the exact same iCloud Key-Value Storage namespace under the same Apple Developer Team.
    public static let sharedICloudKVStoreSuffix = "com.shifamily.pocketagent"
    public static let sharedICloudKVSEntitlementValue = "$(TeamIdentifierPrefix)com.shifamily.pocketagent"

    /// macOS APNs entitlement key (macOS uses `com.apple.developer.aps-environment`;
    /// iOS uses `aps-environment`).
    public static let apnsEntitlementKey = "com.apple.developer.aps-environment"
    public static let iCloudKVSEntitlementKey = "com.apple.developer.ubiquity-kvstore-identifier"
    public static let timeSensitiveEntitlementKey = "com.apple.developer.usernotifications.time-sensitive"

    /// App-private Keychain service storing the macOS APNs hex device token and registration state
    /// (never `UserDefaults`, App Group, iCloud KVS, or logs).
    public static let keychainService = "com.shifamily.pocketagent.macos.apns"
    public static let tokenAccount = "device-token"
    public static let stateAccount = "registration-state-v1"
}

/// Lifecycle events evaluated by `MacAPNsRegistrationPolicy`.
public enum MacAPNsLifecycleEvent: Equatable, Hashable, Sendable, CaseIterable {
    case logout
    case http401Unauthenticated
    case serverDeleted
    case serverOriginChanged
    case serverSwitched
    case tokenRotated
    case appLocked
    case appUnlocked
    case sameOriginProfileRenamed
}

/// Deterministic, Foundation-only APNs registration & lifecycle policy for `PocketAgentMacPaid`.
///
/// Invariants:
/// - `FreeDev` / `FreeRelease` (`isPaidRelease == false`) NEVER calls `registerForRemoteNotifications`
///   or registers device tokens.
/// - Refuses starting new remote notification registration or syncing tokens while App Lock is active
///   or signed out.
/// - Enqueues unregistration on logout, HTTP 401, server deletion, origin edit, server switch,
///   and token rotation (retrying transient failures in Keychain per `NativePushRegistrationState`).
public enum MacAPNsRegistrationPolicy {
    public static func canRegisterForRemoteNotifications(
        isPaidRelease: Bool,
        isAuthenticated: Bool,
        isLocked: Bool
    ) -> Bool {
        isPaidRelease && isAuthenticated && !isLocked
    }

    public static func canSyncDeviceTokenToServer(
        isPaidRelease: Bool,
        isAuthenticated: Bool,
        isLocked: Bool,
        hasActiveProfile: Bool,
        hasValidToken: Bool
    ) -> Bool {
        isPaidRelease && isAuthenticated && !isLocked && hasActiveProfile && hasValidToken
    }

    public static func shouldUnregister(on event: MacAPNsLifecycleEvent) -> Bool {
        switch event {
        case .logout,
             .http401Unauthenticated,
             .serverDeleted,
             .serverOriginChanged,
             .serverSwitched,
             .tokenRotated:
            return true
        case .appLocked,
             .appUnlocked,
             .sameOriginProfileRenamed:
            return false
        }
    }

    /// Validates an optional `PocketAgentAPNsRelayURL` value from `Info.plist`.
    /// Accepts only `https://` URLs with a non-empty host and zero embedded credentials.
    public static func validateRelayURL(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048 else { return nil }
        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        return trimmed
    }
}

/// Deterministic resolution of an explicit user click on a macOS notification (`UNNotificationResponse`).
public enum MacNotificationActionResolution: Equatable, Sendable {
    case ignore
    case openMainWindow
    case openInbox(hostID: String?, serverID: String?, origin: Origin?)
    case openRoute(hashRoute: String, hostID: String?, serverID: String?, origin: Origin?)
    case deferMainWindowForUnlock
    case deferInboxForUnlock(hostID: String?, serverID: String?, origin: Origin?)
    case deferForUnlock(hashRoute: String, hostID: String?, serverID: String?, origin: Origin?)
    case submitApprovalDecision(
        target: ApprovalDecisionTarget,
        allow: Bool,
        fallbackHashRoute: String,
        hostID: String?,
        serverID: String?,
        origin: Origin?
    )
}

/// Fail-closed macOS notification action policy (PA-429).
///
/// Security & approval invariants:
/// - NEVER auto-approves: `.submitApprovalDecision` is produced ONLY when the user explicitly
///   clicks `ALLOW_ACTION` or `DENY_ACTION`, App Lock is unlocked (`isLocked == false`), AND
///   the notification carries a valid actionable `approvalId` (never for `AskUserQuestion`,
///   web-originated local notifications, or browser handoffs).
/// - Fails closed under App Lock (`isLocked == true`): clicking Allow, Deny, Open, or the
///   notification banner NEVER submits an approval decision; it defers opening the route until
///   unlock so the user authenticates with Touch ID / password and confirms explicitly in-app.
/// - Rejects cross-origin or malformed notification URLs (returns `.ignore`).
public enum MacNotificationActionPolicy {
    /// Matches `UNNotificationDefaultActionIdentifier`.
    public static let defaultActionIdentifier = "com.apple.UNNotificationDefaultActionIdentifier"
    /// Matches `UNNotificationDismissActionIdentifier`.
    public static let dismissActionIdentifier = "com.apple.UNNotificationDismissActionIdentifier"

    public static func resolve(
        actionIdentifier: String,
        payload: NotificationRoutingPayload,
        isLocked: Bool
    ) -> MacNotificationActionResolution {
        if actionIdentifier == dismissActionIdentifier {
            return .ignore
        }

        if actionIdentifier == NotificationIdentifiers.allowAction
            || actionIdentifier == NotificationIdentifiers.denyAction {
            guard let hashRoute = payload.resolveHashRoute(allowedOrigin: payload.origin) else {
                return .ignore
            }
            // Fail closed while App Lock is active: never submit an Allow/Deny decision while locked.
            if isLocked {
                return .deferForUnlock(
                    hashRoute: hashRoute,
                    hostID: payload.hostID,
                    serverID: payload.serverID,
                    origin: payload.origin
                )
            }
            let allow = (actionIdentifier == NotificationIdentifiers.allowAction)
            if let target = payload.resolveApprovalTarget(hashRoute: hashRoute) {
                return .submitApprovalDecision(
                    target: target,
                    allow: allow,
                    fallbackHashRoute: hashRoute,
                    hostID: payload.hostID,
                    serverID: payload.serverID,
                    origin: payload.origin
                )
            }
            // Defense-in-depth: missing `approvalId` or browser handoff opens in-app for explicit review.
            return .openRoute(
                hashRoute: hashRoute,
                hostID: payload.hostID,
                serverID: payload.serverID,
                origin: payload.origin
            )
        }

        if actionIdentifier == NotificationIdentifiers.openAction
            || actionIdentifier == defaultActionIdentifier {
            if payload.requestsAttentionInbox {
                return isLocked
                    ? .deferInboxForUnlock(
                        hostID: payload.hostID,
                        serverID: payload.serverID,
                        origin: payload.origin
                    )
                    : .openInbox(
                        hostID: payload.hostID,
                        serverID: payload.serverID,
                        origin: payload.origin
                    )
            }

            if let hashRoute = payload.resolveHashRoute(allowedOrigin: payload.origin) {
                return isLocked
                    ? .deferForUnlock(
                        hashRoute: hashRoute,
                        hostID: payload.hostID,
                        serverID: payload.serverID,
                        origin: payload.origin
                    )
                    : .openRoute(
                        hashRoute: hashRoute,
                        hostID: payload.hostID,
                        serverID: payload.serverID,
                        origin: payload.origin
                    )
            }

            // If a non-empty URL was explicitly provided and failed validation (e.g. cross-origin
            // or non-http scheme), refuse cleanly rather than opening the app.
            if let rawURL = payload.url?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawURL.isEmpty {
                return .ignore
            }

            return isLocked ? .deferMainWindowForUnlock : .openMainWindow
        }

        return .ignore
    }

    /// Fixed generic fallback notice strings when a background notification approval action
    /// cannot be confirmed directly. Never includes commands, diffs, prompts, or secrets.
    public static func genericFallbackNotice(for outcome: ApprovalActionOutcome) -> (title: String, body: String) {
        switch outcome {
        case .needsReauth:
            return ("Sign in required", "Open PocketAgent to finish responding to the approval.")
        case .serverMismatch:
            return ("Different server", "This approval belongs to another server. Open PocketAgent to respond.")
        case .unverifiedServer:
            return ("Open PocketAgent", "Could not verify which server sent this approval. Open PocketAgent to confirm.")
        case .notFoundUnverified:
            return ("Approval not confirmed", "Could not confirm the approval status. Open PocketAgent to check.")
        case .requiresInApp:
            return ("Open PocketAgent", "This prompt must be answered inside PocketAgent.")
        case .failed, .resolved, .alreadyResolved:
            return ("Open PocketAgent", "Could not send your decision. Open PocketAgent to respond.")
        }
    }
}

// MARK: - Post-Mutation iCloud KVS Sync Coordinator (PA-429)

/// Coordinates opt-in iCloud KVS sync between `ServerStore`, `TerminalMacroStore`,
/// and `ICloudProfileSyncEngine` without firing re-entrant syncs inside Combine's
/// `@Published` `willSet` (PA-429 Round 2 review fix).
///
/// Key invariants:
/// - `@Published` `$profiles` and `$macros` emit inside `willSet` BEFORE storage updates
///   and BEFORE `TerminalMacroStore.onMacrosDeleted` records macro tombstones. Sinks
///   therefore check `!isApplyingRemoteMerge` synchronously (dropping emissions caused by
///   `applyMergedProfiles` / `importSnapshot` immediately so remote merges never trigger an
///   infinite loop) and coalesce local mutations into a single deferred main-queue sync
///   that runs strictly AFTER the outer mutation, `persist()`, and tombstone recording finish.
/// - Re-checks `engine.allowCloudBinding`, `isEnabled`, and `!isLockedProvider()` inside the
///   deferred callback so App Lock activation or disabling sync before the next turn still
///   fails closed with zero KVS writes.
/// - Kept in Foundation-only `PocketAgentCore` (no AppKit/`NSUbiquitousKeyValueStore`) so
///   add, edit, delete, tombstone propagation, non-reentrancy, and remote cleanup are
///   unit-tested directly in `PocketAgentCoreTests` and `PocketAgentCoreMacTests`.
@MainActor
public final class MacICloudProfileSyncCoordinator: ObservableObject {
    public typealias DeferredMainScheduler = @Sendable (@escaping @MainActor @Sendable () -> Void) -> Void

    public nonisolated static let defaultDeferredScheduler: DeferredMainScheduler = { work in
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                work()
            }
        }
    }

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isSyncing = false
    @Published public private(set) var lastSyncedAt: Date?
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var lastWarningMessage: String?

    private let engine: ICloudProfileSyncEngine
    private let scheduleDeferred: DeferredMainScheduler
    private weak var serverStore: ServerStore?
    private weak var macroStore: TerminalMacroStore?
    private weak var cleanupHandler: (any ServerProfileCleanupHandling)?
    private var isLockedProvider: () -> Bool = { false }
    private var isApplyingRemoteMerge = false
    private var hasPendingLocalPush = false
    private var cancellables: Set<AnyCancellable> = []

    public init(
        engine: ICloudProfileSyncEngine = ICloudProfileSyncEngine(),
        scheduleDeferred: @escaping DeferredMainScheduler = MacICloudProfileSyncCoordinator.defaultDeferredScheduler
    ) {
        self.engine = engine
        self.scheduleDeferred = scheduleDeferred
        self.isEnabled = engine.isEnabled
    }

    public var allowCloudBinding: Bool {
        engine.allowCloudBinding
    }

    public func bind(
        serverStore: ServerStore,
        macroStore: TerminalMacroStore = .shared,
        cleanupHandler: (any ServerProfileCleanupHandling)? = nil,
        isLockedProvider: @escaping () -> Bool
    ) {
        self.serverStore = serverStore
        self.macroStore = macroStore
        self.cleanupHandler = cleanupHandler
        self.isLockedProvider = isLockedProvider
        if let cleanupHandler {
            serverStore.cleanupHandler = cleanupHandler
        }

        cancellables.removeAll()
        hasPendingLocalPush = false

        serverStore.$profiles
            .dropFirst()
            .sink { [weak self] _ in
                self?.scheduleLocalPushAfterMutation()
            }
            .store(in: &cancellables)

        macroStore.$macros
            .dropFirst()
            .sink { [weak self] _ in
                self?.scheduleLocalPushAfterMutation()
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
        guard engine.allowCloudBinding else {
            isEnabled = false
            hasPendingLocalPush = false
            return
        }
        guard !isLocked else { return }
        if engine.setEnabled(enabled, isLocked: isLocked) {
            isEnabled = engine.isEnabled
            lastErrorMessage = nil
            lastWarningMessage = nil
            if isEnabled {
                syncNow(isLocked: isLocked)
            } else {
                hasPendingLocalPush = false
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
            scheduleLocalPushAfterMutation()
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
        scheduleLocalPushAfterMutation()
    }

    public func pushLocalChangesIfEligible() {
        scheduleLocalPushAfterMutation()
    }

    /// Schedules a single coalesced sync after the current synchronous store mutation
    /// (`willSet` -> storage update -> `persist()` -> tombstone hooks) unwinds.
    ///
    /// Checking `!isApplyingRemoteMerge` synchronously inside the `@Published` sink ensures
    /// writes performed by `applyMergedProfiles` / `importSnapshot` are ignored immediately
    /// and can never schedule a follow-up sync loop.
    private func scheduleLocalPushAfterMutation() {
        guard !isApplyingRemoteMerge,
              engine.allowCloudBinding,
              isEnabled,
              !isLockedProvider() else {
            return
        }
        guard !hasPendingLocalPush else { return }
        hasPendingLocalPush = true
        scheduleDeferred { [weak self] in
            self?.flushPendingLocalPush()
        }
    }

    private func flushPendingLocalPush() {
        guard hasPendingLocalPush else { return }
        hasPendingLocalPush = false
        guard !isApplyingRemoteMerge,
              engine.allowCloudBinding,
              isEnabled,
              !isLockedProvider() else {
            return
        }
        syncNow(isLocked: false)
    }

    public func syncNow(isLocked: Bool) {
        guard engine.allowCloudBinding, isEnabled, !isLocked else { return }
        guard let serverStore, let macroStore else { return }
        guard !isSyncing else { return }

        // Consume any pending deferred local push since this sync already reads
        // the latest settled store state.
        hasPendingLocalPush = false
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
}
