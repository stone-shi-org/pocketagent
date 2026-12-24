#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import UserNotifications

/// Coordinates `UNUserNotificationCenter` categories, local fallback notifications for
/// `WKWebView`, and delegate handling for both local notifications and remote APNs pushes.
///
/// Registers `APPROVAL_CATEGORY` from `ApprovalCategorySpec`:
/// - `Allow`: `.authenticationRequired` (Face ID / Touch ID / passcode; never auto-approves).
/// - `Deny`: `[.authenticationRequired, .destructive]`.
/// - `Open`: `[.foreground]`.
///
/// When an authenticated lock-screen `Allow` / `Deny` action carries an opaque `approvalId`,
/// it is submitted directly via `RemotePushManager` (`URLSession` using the stored `HttpOnly`
/// session cookie). If re-authentication is required, the prompt is an `AskUserQuestion`, or
/// the notification has no `approvalId`, the handler falls back to deep-linking the session
/// route (`#/h/<hostId>/s/<sessionId>`) for explicit in-app confirmation.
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

        let actions = ApprovalCategorySpec.actions.map { spec -> UNNotificationAction in
            var options: UNNotificationActionOptions = []
            if spec.authenticationRequired { options.insert(.authenticationRequired) }
            if spec.destructive { options.insert(.destructive) }
            if spec.foreground { options.insert(.foreground) }
            return UNNotificationAction(
                identifier: spec.identifier,
                title: spec.title,
                options: options
            )
        }
        let approvalCategory = UNNotificationCategory(
            identifier: ApprovalCategorySpec.categoryIdentifier,
            actions: actions,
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
                content.categoryIdentifier = ApprovalCategorySpec.categoryIdentifier
                content.interruptionLevel = .timeSensitive
            }

            let identifier = payload.tag ?? UUID().uuidString
            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }

    /// Posts a local follow-up alert when a background lock-screen Allow/Deny requires opening the app.
    fileprivate func postFallbackNoticeIfBackgrounded(
        title: String,
        body: String,
        hashRoute: String,
        hostID: String?,
        origin: Origin?,
        tag: String?
    ) async {
        guard UIApplication.shared.applicationState != .active else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        var info: [String: String] = [
            Self.urlKey: hashRoute,
            Self.kindKey: NativeNotificationKind.approval.rawValue,
        ]
        if let origin { info[Self.originKey] = origin.serialized }
        if let tag { info[Self.tagKey] = tag }
        if let hostID { info["hostId"] = hostID }
        content.userInfo = info
        let request = UNNotificationRequest(
            identifier: "approval-fallback-\(tag ?? UUID().uuidString)",
            content: content,
            trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(request)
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

        // Extract only Sendable string fields from `userInfo` before crossing actor boundaries.
        let payload = NotificationRoutingPayload(userInfo: response.notification.request.content.userInfo)
        let deliveredIdentifier = response.notification.request.identifier

        guard let hashRoute = payload.resolveHashRoute(allowedOrigin: payload.origin) else {
            return
        }

        if actionID == NotificationIdentifiers.allowAction || actionID == NotificationIdentifiers.denyAction {
            let allow = (actionID == NotificationIdentifiers.allowAction)
            if let target = payload.resolveApprovalTarget(hashRoute: hashRoute) {
                let outcome = await RemotePushManager.shared.submitApprovalDecision(
                    target: target,
                    allow: allow,
                    expectedOrigin: payload.origin
                )

                switch outcome {
                case .resolved, .alreadyResolved:
                    center.removeDeliveredNotifications(withIdentifiers: [deliveredIdentifier])
                    return
                case .needsReauth:
                    let fallback = PendingNavigationRequest(
                        deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
                        actionOverride: allow ? .approvalReviewAllow : .approvalReviewDeny,
                        notificationTag: payload.tag,
                        expectedOrigin: payload.origin
                    )
                    await MainActor.run {
                        PendingIntentRouter.shared.enqueue(fallback)
                    }
                    await LocalNotificationService.shared.postFallbackNoticeIfBackgrounded(
                        title: "Sign in required",
                        body: "Open PocketAgent to finish responding to the approval.",
                        hashRoute: hashRoute,
                        hostID: payload.hostID,
                        origin: payload.origin,
                        tag: payload.tag
                    )
                    return
                case .requiresInApp, .failed:
                    let fallback = PendingNavigationRequest(
                        deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
                        actionOverride: allow ? .approvalReviewAllow : .approvalReviewDeny,
                        notificationTag: payload.tag,
                        expectedOrigin: payload.origin
                    )
                    await MainActor.run {
                        PendingIntentRouter.shared.enqueue(fallback)
                    }
                    await LocalNotificationService.shared.postFallbackNoticeIfBackgrounded(
                        title: "Open PocketAgent",
                        body: outcome == .requiresInApp
                            ? "This prompt must be answered inside PocketAgent."
                            : "Could not send your decision. Open PocketAgent to respond.",
                        hashRoute: hashRoute,
                        hostID: payload.hostID,
                        origin: payload.origin,
                        tag: payload.tag
                    )
                    return
                }
            }

            // Local notification fallback or prompt without `approvalId`: never auto-approve;
            // open the session so the operator explicitly confirms in-app.
            let request = PendingNavigationRequest(
                deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
                actionOverride: allow ? .approvalReviewAllow : .approvalReviewDeny,
                notificationTag: payload.tag,
                expectedOrigin: payload.origin
            )
            await MainActor.run {
                PendingIntentRouter.shared.enqueue(request)
            }
            return
        }

        let actionOverride: DeepLinkAction?
        switch actionID {
        case NotificationIdentifiers.openAction, UNNotificationDefaultActionIdentifier:
            actionOverride = (payload.kind == NativeNotificationKind.approval.rawValue) ? .approvalOpen : nil
        default:
            actionOverride = nil
        }

        let request = PendingNavigationRequest(
            deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
            actionOverride: actionOverride,
            notificationTag: payload.tag,
            expectedOrigin: payload.origin
        )
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(request)
        }
    }
}
#endif
