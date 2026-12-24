import Foundation

/// Interactive entry points gated by App Lock while `isLocked` is true.
public enum AppLockGatedEvent: String, Equatable, Hashable, Sendable, CaseIterable {
    case deepLink
    case userActivity
    case pendingIntent
    case keyCommand
    case bridgeAction
    case modalPresentation
    case externalNavigation
    case mediaCapture
    case windowCreation
}

/// Disposition for an incoming event evaluated against App Lock state.
public enum AppLockAction: Equatable, Sendable {
    case allow
    case deny
    case deferUntilUnlocked
}

/// Whether toggling App Lock requires fresh device-owner authentication.
public enum AppLockAuthRequirement: Equatable, Sendable {
    case noChange
    case requireAuthentication
}

/// Resulting App Lock state after an enable/disable toggle attempt resolves.
public struct AppLockState: Equatable, Sendable {
    public var isEnabled: Bool
    public var isLocked: Bool

    public init(isEnabled: Bool, isLocked: Bool) {
        self.isEnabled = isEnabled
        self.isLocked = isLocked
    }
}

/// Pure, Foundation-only App Lock gating rules shared across `PocketAgentUI`
/// and unit-tested directly in `PocketAgentCoreTests`.
public enum AppLockPolicy {
    /// Returns whether an event may execute immediately.
    public static func allows(_ event: AppLockGatedEvent, isLocked: Bool) -> Bool {
        evaluate(event, isLocked: isLocked) == .allow
    }

    /// Classifies how an event should be handled while locked vs unlocked.
    ///
    /// Deep links (`onOpenURL`), user activities, hardware key commands, JS bridge
    /// actions, UIKit/SwiftUI modal presentations, external navigations, media
    /// capture prompts, and new-window requests are all denied while locked.
    /// `pendingIntent` (AppIntents / notification taps queued in `PendingIntentRouter`)
    /// is deferred without consuming or executing until the user unlocks.
    public static func evaluate(_ event: AppLockGatedEvent, isLocked: Bool) -> AppLockAction {
        guard isLocked else { return .allow }
        switch event {
        case .pendingIntent:
            return .deferUntilUnlocked
        case .deepLink,
             .userActivity,
             .keyCommand,
             .bridgeAction,
             .modalPresentation,
             .externalNavigation,
             .mediaCapture,
             .windowCreation:
            return .deny
        }
    }

    /// Both enabling and disabling App Lock require device-owner authentication
    /// so neither a stray toggle tap nor a bypass path can disable protection.
    public static func authenticationRequirement(
        currentEnabled: Bool,
        requestedEnabled: Bool
    ) -> AppLockAuthRequirement {
        currentEnabled == requestedEnabled ? .noChange : .requireAuthentication
    }

    /// Rejects toggle attempts while locked or while another authentication
    /// prompt is already in flight.
    public static func shouldAllowToggleAttempt(
        state: AppLockState,
        requestedEnabled: Bool,
        isAuthenticating: Bool
    ) -> Bool {
        guard !state.isLocked, !isAuthenticating else { return false }
        return state.isEnabled != requestedEnabled
    }

    /// Computes the next `AppLockState` after an authentication prompt finishes.
    ///
    /// If the app became locked while the prompt was open (e.g. backgrounded),
    /// or if authentication failed/was cancelled, the current state is preserved.
    public static func resolveToggle(
        stateAfterAuth: AppLockState,
        requestedEnabled: Bool,
        authenticationSucceeded: Bool
    ) -> AppLockState {
        guard authenticationSucceeded, !stateAfterAuth.isLocked else {
            return stateAfterAuth
        }
        return AppLockState(isEnabled: requestedEnabled, isLocked: false)
    }

    /// Locks whenever App Lock is enabled and the app moves to the background,
    /// including if a disable/enable authentication prompt was still open.
    public static func shouldLockOnBackground(isEnabled: Bool) -> Bool {
        isEnabled
    }

    /// Prevents queued SwiftUI follow-up sheets (e.g. Add Server after switcher
    /// dismissal) from promoting when the switcher was dismissed due to locking.
    public static func shouldPromotePendingSheet(isLocked: Bool, hasPendingSheet: Bool) -> Bool {
        !isLocked && hasPendingSheet
    }

    /// Controls whether a queued `PendingIntentRouter` link may execute once unlocked.
    /// Switcher and prefill links are never executed through the deferred intent path.
    public static func shouldConsumePendingIntent(
        deepLink: PocketAgentDeepLink,
        isLocked: Bool
    ) -> Bool {
        guard !isLocked else { return false }
        switch deepLink {
        case .openRoute, .quickAction:
            return true
        case .openSwitcher, .prefillServer:
            return false
        }
    }
}
