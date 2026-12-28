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
