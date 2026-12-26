#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import UserNotifications

/// Coordinates `UNUserNotificationCenter` categories, local fallback notifications for
/// `WKWebView`, and delegate handling for both local notifications and remote APNs pushes.
///
/// Registers both categories from `ApprovalCategorySpec`:
/// - `APPROVAL_CATEGORY` (for actionable remote approvals carrying `approvalId`):
///   `Allow` (`.authenticationRequired`), `Deny` (`[.authenticationRequired, .destructive]`),
///   and `Open` (`.foreground`).
/// - `APPROVAL_OPEN_CATEGORY` (for web-originated local notifications and remote prompts without
///   `approvalId`, such as `AskUserQuestion`): `Open` (`.foreground`) only, so tapping always
///   brings the app forward instead of silently queuing a decision while the agent waits.
///
/// When an authenticated lock-screen `Allow` / `Deny` action carries an opaque `approvalId`,
/// it is submitted directly via `RemotePushManager` (`URLSession` using the stored `HttpOnly`
/// session cookie) ONLY after verifying the target server's opaque `serverId`. Otherwise, or
/// on re-auth / mismatch / `409` / error, the notification is NOT dismissed as resolved; the
/// handler queues a deep link to the originating session (gated by `AppLockPolicy` in
/// `RootShellView`) and posts an explicit fallback notice when backgrounded.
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

    /// Registers `UNUserNotificationCenter` delegate and approval categories.
    public func configure() {
        guard !isConfigured else { return }
        isConfigured = true

        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let categories = Set(ApprovalCategorySpec.allCategories.map { categorySpec in
            let actions = categorySpec.actions.map { spec -> UNNotificationAction in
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
            return UNNotificationCategory(
                identifier: categorySpec.identifier,
                actions: actions,
                intentIdentifiers: [],
                options: []
            )
        })
        center.setNotificationCategories(categories)
    }

    /// Schedules an immediate local notification after ensuring permission (asked once).
    ///
    /// Local notifications from `nativeBridge.notify` carry no `approvalId`, so `.approval`
    /// alerts receive `APPROVAL_OPEN_CATEGORY` (foreground `Open` only; never auto-approves).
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
            if let categoryID = ApprovalCategorySpec.categoryIdentifier(
                for: payload.kind,
                hasApprovalID: false
            ) {
                content.categoryIdentifier = categoryID
            }
            if payload.kind == .approval {
                content.interruptionLevel = .timeSensitive
            }

            let identifier = payload.tag ?? UUID().uuidString
            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }

    /// Posts a local follow-up alert when a background notification action requires opening the app.
    fileprivate func postFallbackNoticeIfBackgrounded(
        title: String,
        body: String,
        hashRoute: String,
        hostID: String?,
        origin: Origin?,
        serverID: String?,
        tag: String?
    ) async {
        guard UIApplication.shared.applicationState != .active else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = ApprovalCategorySpec.openOnlyCategoryIdentifier
        var info: [String: String] = [
            Self.urlKey: hashRoute,
            Self.kindKey: NativeNotificationKind.approval.rawValue,
        ]
        if let origin { info[Self.originKey] = origin.serialized }
        if let serverID { info["serverId"] = serverID }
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

        if payload.requestsAttentionInbox,
           actionID == NotificationIdentifiers.openAction || actionID == UNNotificationDefaultActionIdentifier {
            let resolvedOrigin: Origin?
            if let origin = payload.origin {
                resolvedOrigin = origin
            } else {
                resolvedOrigin = await RemotePushManager.shared.origin(forServerID: payload.serverID)
            }
            let inboxRequest = PendingNavigationRequest(
                deepLink: .quickAction(.openInbox, hostID: payload.hostID),
                actionOverride: .openInbox,
                notificationTag: payload.tag,
                expectedOrigin: resolvedOrigin
            )
            await MainActor.run {
                PendingIntentRouter.shared.enqueue(inboxRequest)
            }
            return
        }

        guard let hashRoute = payload.resolveHashRoute(allowedOrigin: payload.origin) else {
            return
        }

        if actionID == NotificationIdentifiers.allowAction || actionID == NotificationIdentifiers.denyAction {
            let allow = (actionID == NotificationIdentifiers.allowAction)
            if let target = payload.resolveApprovalTarget(hashRoute: hashRoute) {
                let result = await RemotePushManager.shared.submitApprovalDecision(
                    target: target,
                    allow: allow,
                    expectedOrigin: payload.origin,
                    payloadServerID: payload.serverID
                )

                if result.outcome.shouldDismissDeliveredNotification {
                    center.removeDeliveredNotifications(withIdentifiers: [deliveredIdentifier])
                    return
                }

                let targetOrigin = result.targetOrigin ?? payload.origin
                let fallback = PendingNavigationRequest(
                    deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
                    actionOverride: allow ? .approvalReviewAllow : .approvalReviewDeny,
                    notificationTag: payload.tag,
                    expectedOrigin: targetOrigin
                )
                await MainActor.run {
                    PendingIntentRouter.shared.enqueue(fallback)
                }

                let (noticeTitle, noticeBody): (String, String)
                switch result.outcome {
                case .needsReauth:
                    noticeTitle = "Sign in required"
                    noticeBody = "Open PocketAgent to finish responding to the approval."
                case .serverMismatch:
                    noticeTitle = "Different server"
                    noticeBody = "This approval belongs to another server. Open PocketAgent to respond."
                case .unverifiedServer:
                    noticeTitle = "Open PocketAgent"
                    noticeBody = "Could not verify which server sent this approval. Open PocketAgent to confirm."
                case .notFoundUnverified:
                    noticeTitle = "Approval not confirmed"
                    noticeBody = "Could not confirm the approval status. Open PocketAgent to check."
                case .requiresInApp:
                    noticeTitle = "Open PocketAgent"
                    noticeBody = "This prompt must be answered inside PocketAgent."
                case .failed, .resolved, .alreadyResolved:
                    noticeTitle = "Open PocketAgent"
                    noticeBody = "Could not send your decision. Open PocketAgent to respond."
                }
                await LocalNotificationService.shared.postFallbackNoticeIfBackgrounded(
                    title: noticeTitle,
                    body: noticeBody,
                    hashRoute: hashRoute,
                    hostID: payload.hostID,
                    origin: targetOrigin,
                    serverID: payload.serverID,
                    tag: payload.tag
                )
                return
            }

            // Defense-in-depth for any notification carrying Allow/Deny without an `approvalId`:
            // never auto-approve and never silently stall while backgrounded — queue the route
            // and post an explicit foreground-Open notice so the user confirms in-app.
            let fallbackOrigin: Origin?
            if let origin = payload.origin {
                fallbackOrigin = origin
            } else {
                fallbackOrigin = await RemotePushManager.shared.origin(forServerID: payload.serverID)
            }
            let request = PendingNavigationRequest(
                deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
                actionOverride: allow ? .approvalReviewAllow : .approvalReviewDeny,
                notificationTag: payload.tag,
                expectedOrigin: fallbackOrigin
            )
            await MainActor.run {
                PendingIntentRouter.shared.enqueue(request)
            }
            await LocalNotificationService.shared.postFallbackNoticeIfBackgrounded(
                title: "Open PocketAgent",
                body: "Open PocketAgent to review and confirm this approval.",
                hashRoute: hashRoute,
                hostID: payload.hostID,
                origin: fallbackOrigin,
                serverID: payload.serverID,
                tag: payload.tag
            )
            return
        }

        let actionOverride: DeepLinkAction?
        switch actionID {
        case NotificationIdentifiers.openAction, UNNotificationDefaultActionIdentifier:
            actionOverride = (payload.kind == NativeNotificationKind.approval.rawValue) ? .approvalOpen : nil
        default:
            actionOverride = nil
        }

        let resolvedOrigin: Origin?
        if let origin = payload.origin {
            resolvedOrigin = origin
        } else {
            resolvedOrigin = await RemotePushManager.shared.origin(forServerID: payload.serverID)
        }

        let request = PendingNavigationRequest(
            deepLink: .openRoute(rawRoute: hashRoute, hostID: payload.hostID),
            actionOverride: actionOverride,
            notificationTag: payload.tag,
            expectedOrigin: resolvedOrigin
        )
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(request)
        }
    }
}
#endif
