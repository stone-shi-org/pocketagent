#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit

/// Registers and resolves Home Screen app-icon Quick Actions (`UIApplicationShortcutItem`)
/// for PA-357 (Quick Capture, Voice Mode, Attention Inbox, Scan Document).
///
/// Uses zero paid entitlements (`FreeDev` + `PaidRelease` compatible) and routes
/// every cold-launch (`connectionOptions.shortcutItem`) and warm-launch
/// (`windowScene(_:performActionFor:completionHandler:)`) shortcut through
/// `PendingIntentRouter` + `DeepLinkRouter` so `AppLockPolicy` defers execution
/// strictly until unlock whenever App Lock is active.
@MainActor
public enum HomeQuickActionsManager {
    public static func makeShortcutItems() -> [UIApplicationShortcutItem] {
        HomeQuickAction.allCases.map { action in
            UIApplicationShortcutItem(
                type: action.rawValue,
                localizedTitle: action.title,
                localizedSubtitle: action.subtitle,
                icon: UIApplicationShortcutIcon(systemImageName: action.symbolName),
                userInfo: action.userInfo as [String: NSSecureCoding]
            )
        }
    }

    /// Registers all four Home Screen Quick Actions dynamically on `application`.
    public static func registerShortcutItems(on application: UIApplication = .shared) {
        application.shortcutItems = makeShortcutItems()
    }

    /// Converts an incoming `UIApplicationShortcutItem` into a validated
    /// `PocketAgentDeepLink` routed via `DeepLinkRouter`.
    public static func resolveDeepLink(for shortcutItem: UIApplicationShortcutItem) -> PocketAgentDeepLink? {
        var stringUserInfo: [String: Any]?
        if let raw = shortcutItem.userInfo {
            var dict: [String: Any] = [:]
            for (key, value) in raw {
                dict[key] = value
            }
            stringUserInfo = dict
        }
        return HomeQuickAction.resolveDeepLink(
            type: shortcutItem.type,
            userInfo: stringUserInfo
        )
    }

    /// Enqueues a shortcut item into `PendingIntentRouter` (deduplicating repeated
    /// cold-launch callbacks for the same shortcut).
    @discardableResult
    public static func handleShortcutItem(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        guard let link = resolveDeepLink(for: shortcutItem) else {
            return false
        }
        if PendingIntentRouter.shared.pending?.deepLink == link {
            return true
        }
        PendingIntentRouter.shared.enqueue(link)
        return true
    }
}
#endif
