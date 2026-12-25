#if canImport(UIKit)
import PocketAgentCore
import UIKit

/// Pre-prepared UIKit haptic feedback wrapper invoked by `NativeBridgeHandler`
/// and native edge-swipe navigation.
///
/// Always enforces `AppLockPolicy` so no haptic pulse ever fires while App Lock
/// is active. Works on both `FreeDev` and `PaidRelease` builds with zero paid
/// entitlements.
@MainActor
public final class HapticsManager {
    public static let shared = HapticsManager()

    private let lightImpact = UIImpactFeedbackGenerator(style: .light)
    private let mediumImpact = UIImpactFeedbackGenerator(style: .medium)
    private let heavyImpact = UIImpactFeedbackGenerator(style: .heavy)
    private let selectionFeedback = UISelectionFeedbackGenerator()
    private let notificationFeedback = UINotificationFeedbackGenerator()

    public init() {
        prepareAll()
    }

    /// Pre-warms every Taptic Engine generator so interactive taps fire with
    /// minimal latency.
    public func prepareAll() {
        lightImpact.prepare()
        mediumImpact.prepare()
        heavyImpact.prepare()
        selectionFeedback.prepare()
        notificationFeedback.prepare()
    }

    /// Triggers a single tactile pulse for `style`, unless App Lock is active.
    public func trigger(_ style: NativeHapticStyle, isLocked: Bool) {
        guard AppLockPolicy.allows(bridgeMessage: .haptic(style), isLocked: isLocked) else {
            return
        }
        switch style {
        case .light:
            lightImpact.impactOccurred()
            lightImpact.prepare()
        case .medium:
            mediumImpact.impactOccurred()
            mediumImpact.prepare()
        case .heavy:
            heavyImpact.impactOccurred()
            heavyImpact.prepare()
        case .selection:
            selectionFeedback.selectionChanged()
            selectionFeedback.prepare()
        case .success:
            notificationFeedback.notificationOccurred(.success)
            notificationFeedback.prepare()
        case .warning:
            notificationFeedback.notificationOccurred(.warning)
            notificationFeedback.prepare()
        case .error:
            notificationFeedback.notificationOccurred(.error)
            notificationFeedback.prepare()
        }
    }
}
#endif
