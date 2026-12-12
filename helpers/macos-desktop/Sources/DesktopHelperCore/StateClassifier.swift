import Foundation

/// Pure snapshot of macOS GUI session and TCC permission states.
/// Populated by `MacSessionProbe` using non-prompting preflight APIs only
/// (`CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`,
/// `CGSessionCopyCurrentDictionary`, `IsSecureEventInputEnabled`,
/// `CGDisplayIsAsleep`).
public struct MacSessionSnapshot: Equatable, Sendable {
    public let hasSessionDictionary: Bool
    public let onConsole: Bool
    public let loginDone: Bool
    public let screenIsLocked: Bool
    public let screenRecordingGranted: Bool
    public let accessibilityGranted: Bool
    public let displayAsleep: Bool
    public let secureInputEnabled: Bool

    public init(
        hasSessionDictionary: Bool = true,
        onConsole: Bool = true,
        loginDone: Bool = true,
        screenIsLocked: Bool = false,
        screenRecordingGranted: Bool = true,
        accessibilityGranted: Bool = true,
        displayAsleep: Bool = false,
        secureInputEnabled: Bool = false
    ) {
        self.hasSessionDictionary = hasSessionDictionary
        self.onConsole = onConsole
        self.loginDone = loginDone
        self.screenIsLocked = screenIsLocked
        self.screenRecordingGranted = screenRecordingGranted
        self.accessibilityGranted = accessibilityGranted
        self.displayAsleep = displayAsleep
        self.secureInputEnabled = secureInputEnabled
    }
}

/// Which OS capabilities an operation requires.
public enum DesktopOperationRequirement: Equatable, Sendable {
    /// Health probe: checks console, login, lock, BOTH TCC grants, display awake, and secure input.
    case health
    /// ScreenCaptureKit capture: requires Screen Recording and an awake display.
    case screenCapture
    /// Window enumeration via CoreGraphics: requires an unlocked console GUI session.
    case windowList
    /// Accessibility tree inspection / invoke / window focus: requires Accessibility permission.
    case accessibility
    /// Pointer movement/click/scroll via CGEvent: requires Accessibility permission.
    case pointerInput
    /// Keyboard typing/chords via CGEvent: requires Accessibility permission and non-secure input.
    case keyboardInput
}

/// Pure, unit-testable classifier mapping `MacSessionSnapshot` + operation
/// requirement to canonical `DesktopErrorPayload` and `DesktopHealthDto`.
public enum StateClassifier {
    public static func parseSessionDictionary(
        _ dict: [String: Any]?,
        onConsoleKey: String = "kCGSSessionOnConsoleKey",
        loginDoneKey: String = "kCGSessionLoginDoneKey",
        screenLockedKey: String = "CGSSessionScreenIsLocked"
    ) -> (hasSessionDictionary: Bool, onConsole: Bool, loginDone: Bool, screenIsLocked: Bool) {
        guard let dict else {
            return (false, false, false, false)
        }
        let onConsole = boolValue(dict[onConsoleKey] ?? dict["kCGSessionOnConsoleKey"], defaultValue: false)
        let loginDone = boolValue(dict[loginDoneKey], defaultValue: false)
        let screenIsLocked = boolValue(dict[screenLockedKey], defaultValue: false)
        return (true, onConsole, loginDone, screenIsLocked)
    }

    public static func missingPermissions(
        snapshot: MacSessionSnapshot,
        for requirement: DesktopOperationRequirement
    ) -> [DesktopMissingPermission] {
        var missing: [DesktopMissingPermission] = []
        switch requirement {
        case .health:
            if !snapshot.screenRecordingGranted {
                missing.append(.screenRecording)
            }
            if !snapshot.accessibilityGranted {
                missing.append(.accessibility)
            }
        case .screenCapture:
            if !snapshot.screenRecordingGranted {
                missing.append(.screenRecording)
            }
        case .accessibility, .pointerInput, .keyboardInput:
            if !snapshot.accessibilityGranted {
                missing.append(.accessibility)
            }
        case .windowList:
            break
        }
        return missing
    }

    public static func classify(
        snapshot: MacSessionSnapshot,
        for requirement: DesktopOperationRequirement
    ) -> DesktopErrorPayload? {
        if !snapshot.hasSessionDictionary || !snapshot.onConsole {
            return DesktopErrorPayload(
                code: DesktopErrorCodes.notOnConsole,
                message: "PocketAgent is not running inside an active macOS GUI console session.",
                hint: "Install and run PocketAgent via the per-user LaunchAgent (scripts/macos/pocketagent-launchagent.sh install) while logged in at the Mac console."
            )
        }

        if !snapshot.loginDone {
            return DesktopErrorPayload(
                code: DesktopErrorCodes.loginWindow,
                message: "macOS is currently at the login window; no active user desktop session is available.",
                hint: "Log in at the Mac console (or enable automatic login for an always-on Mac) so the LaunchAgent runs in an active Aqua session."
            )
        }

        if snapshot.screenIsLocked {
            return DesktopErrorPayload(
                code: DesktopErrorCodes.screenLocked,
                message: "The macOS screen is locked and needs a person at the machine.",
                hint: "Unlock the Mac directly at the console before retrying."
            )
        }

        let missing = missingPermissions(snapshot: snapshot, for: requirement)
        if !missing.isEmpty {
            let names = missing.map(\.label).joined(separator: " and ")
            let paths = missing.map { "\($0.label): \($0.settingsPath)" }.joined(separator: "; ")
            return DesktopErrorPayload(
                code: DesktopErrorCodes.permissionDenied,
                message: "macOS \(names) permission is missing for the responsible parent process running PocketAgent Desktop Helper.",
                hint: "Grant access to the Node binary that runs PocketAgent (the LaunchAgent's responsible process) in \(paths). The helper never requests or modifies TCC permissions automatically.",
                missingPermissions: missing
            )
        }

        if (requirement == .health || requirement == .screenCapture) && snapshot.displayAsleep {
            return DesktopErrorPayload(
                code: DesktopErrorCodes.displayAsleep,
                message: "The macOS display is asleep and cannot be captured.",
                hint: "Wake the display or install the LaunchAgent with --keep-awake (scripts/macos/pocketagent-launchagent.sh install --keep-awake)."
            )
        }

        if (requirement == .health || requirement == .keyboardInput) && snapshot.secureInputEnabled {
            return DesktopErrorPayload(
                code: DesktopErrorCodes.secureInputEnabled,
                message: "macOS Secure Event Input is enabled (a password field, keychain dialog, or app with Secure Keyboard Entry is active). Keyboard input is refused.",
                hint: "Ask a person at the machine to complete the secure prompt or disable Secure Keyboard Entry."
            )
        }

        return nil
    }

    public static func capabilityState(forErrorCode code: String) -> String {
        switch code {
        case DesktopErrorCodes.permissionDenied:
            return "permission_missing"
        case DesktopErrorCodes.screenLocked, DesktopErrorCodes.loginWindow, DesktopErrorCodes.secureDesktop:
            return "secure-desktop"
        case DesktopErrorCodes.notOnConsole:
            return "not-on-console"
        case DesktopErrorCodes.sessionDisconnected:
            return "disconnected"
        default:
            return "unavailable"
        }
    }

    public static func buildHealth(snapshot: MacSessionSnapshot) -> DesktopHealthDto {
        if let err = classify(snapshot: snapshot, for: .health) {
            return DesktopHealthDto(
                ok: false,
                state: capabilityState(forErrorCode: err.code),
                code: err.code,
                message: err.message,
                hint: err.hint,
                missingPermissions: err.missingPermissions,
                dpiAware: true,
                screenRecordingGranted: snapshot.screenRecordingGranted,
                accessibilityGranted: snapshot.accessibilityGranted,
                secureInputEnabled: snapshot.secureInputEnabled
            )
        }

        return DesktopHealthDto(
            ok: true,
            state: "ready",
            dpiAware: true,
            screenRecordingGranted: snapshot.screenRecordingGranted,
            accessibilityGranted: snapshot.accessibilityGranted,
            secureInputEnabled: snapshot.secureInputEnabled
        )
    }

    private static func boolValue(_ raw: Any?, defaultValue: Bool) -> Bool {
        if let b = raw as? Bool { return b }
        if let n = raw as? NSNumber { return n.boolValue }
        return defaultValue
    }
}
