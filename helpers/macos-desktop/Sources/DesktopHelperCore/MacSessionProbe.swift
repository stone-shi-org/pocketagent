import Foundation

#if os(macOS)
import ApplicationServices
import Carbon
import CoreGraphics
#endif

/// Abstraction over macOS session + TCC probing so `McpToolDispatcher` and
/// controllers can be unit-tested with deterministic snapshots.
public protocol SessionStateProviding: Sendable {
    func snapshot() -> MacSessionSnapshot
    func requireReady(for requirement: DesktopOperationRequirement) throws
}

public extension SessionStateProviding {
    func requireReady(for requirement: DesktopOperationRequirement) throws {
        let snap = snapshot()
        if let err = StateClassifier.classify(snapshot: snap, for: requirement) {
            throw DesktopHelperError(payload: err)
        }
    }
}

#if os(macOS)
/// Live macOS session & TCC state prober.
///
/// TCC INVARIANT (PA-279):
/// - Calls ONLY non-prompting preflight APIs (`CGPreflightScreenCaptureAccess()`,
///   `AXIsProcessTrusted()`).
/// - NEVER calls `CGRequestScreenCaptureAccess()`, NEVER calls
///   `AXIsProcessTrustedWithOptions` with `kAXTrustedCheckOptionPrompt: true`,
///   NEVER runs `tccutil`, NEVER runs AppleScript prompts, and NEVER touches
///   the TCC database.
public final class MacSessionProbe: SessionStateProviding, @unchecked Sendable {
    public init() {}

    public func snapshot() -> MacSessionSnapshot {
        let rawDict = CGSessionCopyCurrentDictionary() as? [String: Any]
        let parsed = StateClassifier.parseSessionDictionary(rawDict)

        // Non-prompting TCC preflight checks only.
        let screenRecordingGranted = CGPreflightScreenCaptureAccess()
        let accessibilityGranted = AXIsProcessTrusted()

        // Carbon HIToolbox check for Secure Keyboard Entry / password dialogs.
        let secureInputEnabled = IsSecureEventInputEnabled()

        let displayAsleep = Self.areAllActiveDisplaysAsleep()

        return MacSessionSnapshot(
            hasSessionDictionary: parsed.hasSessionDictionary,
            onConsole: parsed.onConsole,
            loginDone: parsed.loginDone,
            screenIsLocked: parsed.screenIsLocked,
            screenRecordingGranted: screenRecordingGranted,
            accessibilityGranted: accessibilityGranted,
            displayAsleep: displayAsleep,
            secureInputEnabled: secureInputEnabled
        )
    }

    public static func isDisplayAsleep(_ displayId: CGDirectDisplayID) -> Bool {
        CGDisplayIsAsleep(displayId) != 0
    }

    public static func areAllActiveDisplaysAsleep() -> Bool {
        var displayCount: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
            // Fall back to main display check when active list is empty.
            return CGDisplayIsAsleep(CGMainDisplayID()) != 0
        }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
        guard CGGetActiveDisplayList(displayCount, &displays, &displayCount) == .success, displayCount > 0 else {
            return CGDisplayIsAsleep(CGMainDisplayID()) != 0
        }
        for index in 0..<Int(displayCount) {
            if CGDisplayIsAsleep(displays[index]) == 0 {
                return false
            }
        }
        return true
    }
}
#endif
