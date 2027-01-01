#if canImport(UIKit)
import Combine
import Foundation
import LocalAuthentication
import PocketAgentCore

/// Thread-safe mirror of live App Lock state for headless background `AppIntents`.
///
/// Defaults to locked whenever App Lock is enabled in `UserDefaults`, so a cold
/// background Siri/Shortcuts invocation without an unlocked foreground scene
/// always refuses execution until the user unlocks PocketAgent.
public final class AppLockRuntimeTracker: @unchecked Sendable {
    public static let shared = AppLockRuntimeTracker()

    private let lock = NSLock()
    private var syncedState: AppLockState?

    public init() {}

    public func update(isEnabled: Bool, isLocked: Bool) {
        lock.lock()
        syncedState = AppLockState(isEnabled: isEnabled, isLocked: isLocked)
        lock.unlock()
    }

    public func isLockedForHeadlessExecution(defaults: UserDefaults = .standard) -> Bool {
        lock.lock()
        let current = syncedState
        lock.unlock()

        let persistedEnabled = defaults.bool(forKey: AppLockManager.defaultsKey)
        if let current {
            let effectiveEnabled = current.isEnabled || persistedEnabled
            let effectiveLocked = current.isLocked || (persistedEnabled && !current.isEnabled)
            return !AppLockPolicy.allowsHeadlessExecution(
                state: AppLockState(isEnabled: effectiveEnabled, isLocked: effectiveLocked)
            )
        }
        return persistedEnabled
    }
}

/// Optional Face ID / Touch ID / device-passcode unlock gate backed by `UserDefaults`.
///
/// Both enabling and disabling App Lock require device-owner authentication via
/// `AppLockPolicy`, and toggle attempts are refused while `isLocked` is true.
@MainActor
public final class AppLockManager: ObservableObject {
    public nonisolated static let defaultsKey = "com.shifamily.pocketagent.appLock.enabled"

    @Published public private(set) var isEnabled: Bool {
        didSet { syncRuntimeTracker() }
    }
    @Published public private(set) var isLocked: Bool {
        didSet { syncRuntimeTracker() }
    }
    @Published public private(set) var isAuthenticating = false
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var biometryDisplayName: String = "Passcode"
    @Published public private(set) var biometrySystemImage: String = "lock.fill"
    @Published public private(set) var isDeviceAuthenticationAvailable: Bool = false

    private let defaults: UserDefaults
    private var activeContext: LAContext?

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let enabled = defaults.bool(forKey: Self.defaultsKey)
        self.isEnabled = enabled
        self.isLocked = enabled
        syncRuntimeTracker()
        refreshAvailability()
    }

    private func syncRuntimeTracker() {
        AppLockRuntimeTracker.shared.update(isEnabled: isEnabled, isLocked: isLocked)
        let paths = AppGroupContainerResolver.resolve().paths
        let sharedStore = SharedAppLockStateStore(paths: paths)
        try? sharedStore.save(SharedAppLockState(isEnabled: isEnabled, isLocked: isLocked))
    }

    /// Queries `LAContext` once and caches the result so SwiftUI `body` passes
    /// do not spawn repeated synchronous `CoreAuthentication` XPC calls.
    public func refreshAvailability() {
        let context = LAContext()
        var bioError: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError) {
            isDeviceAuthenticationAvailable = true
            switch context.biometryType {
            case .faceID:
                biometryDisplayName = "Face ID"
                biometrySystemImage = "faceid"
            case .touchID:
                biometryDisplayName = "Touch ID"
                biometrySystemImage = "touchid"
            case .opticID:
                biometryDisplayName = "Optic ID"
                biometrySystemImage = "opticid"
            case .none:
                biometryDisplayName = "Passcode"
                biometrySystemImage = "lock.fill"
            @unknown default:
                biometryDisplayName = "Biometrics"
                biometrySystemImage = "lock.fill"
            }
            return
        }

        var passcodeError: NSError?
        isDeviceAuthenticationAvailable = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &passcodeError)
        biometryDisplayName = "Passcode"
        biometrySystemImage = "lock.fill"
    }

    /// Locks the app whenever App Lock is enabled and invalidates any in-flight
    /// toggle/unlock `LAContext` so an unfinished disable prompt cannot complete
    /// after returning from the background.
    public func lockIfEnabled() {
        guard AppLockPolicy.shouldLockOnBackground(isEnabled: isEnabled) else { return }
        activeContext?.invalidate()
        activeContext = nil
        isLocked = true
        lastErrorMessage = nil
    }

    #if DEBUG
    func _setLockedForTesting(_ locked: Bool) {
        if locked {
            isEnabled = true
        }
        isLocked = locked
    }
    #endif

    public func unlock() async {
        guard isLocked, !isAuthenticating else { return }
        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            lastErrorMessage = availabilityError?.localizedDescription
                ?? "Set up Face ID, Touch ID, or a device passcode in iOS Settings to unlock."
            return
        }

        isAuthenticating = true
        activeContext = context
        lastErrorMessage = nil
        defer {
            if activeContext === context {
                activeContext = nil
            }
            isAuthenticating = false
        }

        do {
            let success = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Unlock PocketAgent to access your saved servers and sessions."
            )
            // Only honor the result if this context was not invalidated by a
            // subsequent background lock while awaiting authentication.
            if success, activeContext === context {
                isLocked = false
                lastErrorMessage = nil
            }
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .systemCancel, .appCancel, .invalidContext:
                lastErrorMessage = nil
            default:
                lastErrorMessage = error.localizedDescription
            }
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Toggles App Lock. Both enabling and disabling require fresh device-owner
    /// authentication, and attempts while locked or authenticating are refused.
    @discardableResult
    public func setEnabled(_ enabled: Bool) async -> Bool {
        lastErrorMessage = nil
        let currentState = AppLockState(isEnabled: isEnabled, isLocked: isLocked)

        if AppLockPolicy.authenticationRequirement(currentEnabled: isEnabled, requestedEnabled: enabled) == .noChange {
            return !isLocked
        }

        guard AppLockPolicy.shouldAllowToggleAttempt(
            state: currentState,
            requestedEnabled: enabled,
            isAuthenticating: isAuthenticating
        ) else {
            objectWillChange.send()
            return false
        }

        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            lastErrorMessage = availabilityError?.localizedDescription
                ?? (enabled
                    ? "Face ID, Touch ID, or a device passcode is required to enable App Lock."
                    : "Face ID, Touch ID, or a device passcode is required to disable App Lock.")
            objectWillChange.send()
            return false
        }

        let reason = enabled
            ? "Confirm your identity to require \(biometryDisplayName) when opening PocketAgent."
            : "Confirm your identity to turn off \(biometryDisplayName) for PocketAgent."

        isAuthenticating = true
        activeContext = context
        defer {
            if activeContext === context {
                activeContext = nil
            }
            isAuthenticating = false
        }

        do {
            let verified = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: reason
            )
            let stateAfterAuth = AppLockState(isEnabled: isEnabled, isLocked: isLocked)
            let nextState = AppLockPolicy.resolveToggle(
                stateAfterAuth: stateAfterAuth,
                requestedEnabled: enabled,
                authenticationSucceeded: verified && activeContext === context
            )
            if nextState.isEnabled != isEnabled {
                isEnabled = nextState.isEnabled
                isLocked = nextState.isLocked
                defaults.set(nextState.isEnabled, forKey: Self.defaultsKey)
                return true
            }
            objectWillChange.send()
            return false
        } catch let error as LAError {
            if error.code != .userCancel
                && error.code != .systemCancel
                && error.code != .appCancel
                && error.code != .invalidContext {
                lastErrorMessage = error.localizedDescription
            }
            objectWillChange.send()
            return false
        } catch {
            lastErrorMessage = error.localizedDescription
            objectWillChange.send()
            return false
        }
    }
}
#endif
