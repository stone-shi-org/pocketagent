#if canImport(UIKit)
import Combine
import Foundation
import LocalAuthentication

/// Optional Face ID / Touch ID / device-passcode unlock gate backed by `UserDefaults`.
@MainActor
public final class AppLockManager: ObservableObject {
    public static let defaultsKey = "com.shifamily.pocketagent.appLock.enabled"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isLocked: Bool
    @Published public private(set) var isAuthenticating = false
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var biometryDisplayName: String = "Passcode"
    @Published public private(set) var biometrySystemImage: String = "lock.fill"
    @Published public private(set) var isDeviceAuthenticationAvailable: Bool = false

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let enabled = defaults.bool(forKey: Self.defaultsKey)
        self.isEnabled = enabled
        self.isLocked = enabled
        refreshAvailability()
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

    public func lockIfEnabled() {
        guard isEnabled, !isAuthenticating else { return }
        isLocked = true
        lastErrorMessage = nil
    }

    public func unlock() async {
        guard isLocked, !isAuthenticating else { return }
        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            // If the user removed their device passcode after enabling App Lock,
            // surface the reason without trapping them silently.
            lastErrorMessage = availabilityError?.localizedDescription
                ?? "Set up Face ID, Touch ID, or a device passcode in iOS Settings to unlock."
            return
        }

        isAuthenticating = true
        lastErrorMessage = nil
        defer { isAuthenticating = false }

        do {
            let success = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Unlock PocketAgent to access your saved servers and sessions."
            )
            if success {
                isLocked = false
                lastErrorMessage = nil
            }
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .systemCancel, .appCancel:
                lastErrorMessage = nil
            default:
                lastErrorMessage = error.localizedDescription
            }
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Toggles App Lock. Enabling first verifies device authentication so a user
    /// cannot lock themselves out on an unconfigured simulator or device.
    @discardableResult
    public func setEnabled(_ enabled: Bool) async -> Bool {
        lastErrorMessage = nil
        if !enabled {
            isEnabled = false
            isLocked = false
            defaults.set(false, forKey: Self.defaultsKey)
            return true
        }

        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            lastErrorMessage = availabilityError?.localizedDescription
                ?? "Face ID, Touch ID, or a device passcode is required to enable App Lock."
            return false
        }

        isAuthenticating = true
        defer { isAuthenticating = false }

        do {
            let verified = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Confirm your identity to require \(biometryDisplayName) when opening PocketAgent."
            )
            if verified {
                isEnabled = true
                isLocked = false
                defaults.set(true, forKey: Self.defaultsKey)
                return true
            }
            return false
        } catch let error as LAError {
            if error.code != .userCancel && error.code != .systemCancel && error.code != .appCancel {
                lastErrorMessage = error.localizedDescription
            }
            return false
        } catch {
            lastErrorMessage = error.localizedDescription
            return false
        }
    }
}
#endif
