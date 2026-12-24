#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UserNotifications

/// Local notification fallback for `WKWebView` where `window.Notification` is unavailable.
///
/// Works on a free Apple ID (no APNs entitlement) while the app is active or kept alive
/// in background-audio mode. Registers `APPROVAL_CATEGORY` with `Open` plus prototype
/// `Allow` / `Deny` actions carrying `.authenticationRequired` — tapping any action
/// unlocks and navigates into the session so the operator explicitly confirms in-app
/// (upholding the never-auto-approve invariant).
@MainActor
public final class LocalNotificationService: NSObject {
    public static let shared = LocalNotificationService()

    private nonisolated static let urlKey = "url"
    private nonisolated static let originKey = "origin"
    private nonisolated static let tagKey = "tag"
    private nonisolated static let kindKey = "kind"

    private var isConfigured = false

    public override init() {
        super.init()
    }

    /// Registers `UNUserNotificationCenter` delegate and `APPROVAL_CATEGORY`.
    public func configure() {
        guard !isConfigured else { return }
        isConfigured = true

        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let openAction = UNNotificationAction(
            identifier: NotificationIdentifiers.openAction,
            title: "Open",
            options: [.foreground]
        )
        let allowAction = UNNotificationAction(
            identifier: NotificationIdentifiers.allowAction,
            title: "Allow",
            options: [.authenticationRequired, .foreground]
        )
        let denyAction = UNNotificationAction(
            identifier: NotificationIdentifiers.denyAction,
            title: "Deny",
            options: [.authenticationRequired, .destructive, .foreground]
        )
        let approvalCategory = UNNotificationCategory(
            identifier: NotificationIdentifiers.approvalCategory,
            actions: [openAction, allowAction, denyAction],
            intentIdentifiers: [],
            options: []
        )
        center.setNotificationCategories([approvalCategory])
    }

    /// Schedules an immediate local notification after ensuring permission (asked once).
    public func schedule(_ payload: NativeNotificationPayload, serverOrigin: Origin) {
        configure()
        let center = UNUserNotificationCenter.current()

        Task { @MainActor in
            let settings = await center.notificationSettings()
            let authorized: Bool
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                authorized = true
            case .notDetermined:
                authorized = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            case .denied:
                authorized = false
            @unknown default:
                authorized = false
            }
            guard authorized else { return }

            let content = UNMutableNotificationContent()
            content.title = payload.title
            content.body = payload.body
            content.sound = .default
            content.userInfo = [
                Self.urlKey: payload.url,
                Self.originKey: serverOrigin.serialized,
                Self.tagKey: payload.tag ?? "",
                Self.kindKey: payload.kind.rawValue,
            ]
            if payload.kind == .approval {
                content.categoryIdentifier = NotificationIdentifiers.approvalCategory
            }

            let identifier = payload.tag ?? UUID().uuidString
            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }
}

extension LocalNotificationService: UNUserNotificationCenterDelegate {
    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let actionID = response.actionIdentifier
        guard actionID != UNNotificationDismissActionIdentifier else { return }

        let userInfo = response.notification.request.content.userInfo
        let rawURL = userInfo[LocalNotificationService.urlKey] as? String
        let originString = userInfo[LocalNotificationService.originKey] as? String
        let tag = (userInfo[LocalNotificationService.tagKey] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let kind = userInfo[LocalNotificationService.kindKey] as? String

        let expectedOrigin = originString.flatMap(Origin.init(urlString:))
        guard let rawURL,
              let hashRoute = DeepLinkRouter.extractHashRoute(from: rawURL, allowedOrigin: expectedOrigin) else {
            return
        }

        let actionOverride: DeepLinkAction?
        switch actionID {
        case NotificationIdentifiers.allowAction:
            // Prototype action: never auto-approve from a notification tap;
            // unlock and open the approval prompt so the user explicitly confirms.
            actionOverride = .approvalReviewAllow
        case NotificationIdentifiers.denyAction:
            actionOverride = .approvalReviewDeny
        case NotificationIdentifiers.openAction, UNNotificationDefaultActionIdentifier:
            actionOverride = (kind == NativeNotificationKind.approval.rawValue) ? .approvalOpen : nil
        default:
            actionOverride = nil
        }

        let request = PendingNavigationRequest(
            deepLink: .openRoute(rawRoute: hashRoute, hostID: nil),
            actionOverride: actionOverride,
            notificationTag: tag,
            expectedOrigin: expectedOrigin
        )
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(request)
        }
    }
}
#endif
