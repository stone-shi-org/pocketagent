import Foundation

/// Home Screen app-icon long-press Quick Actions (`UIApplicationShortcutItem`)
/// compatible with both `FreeDev` (free Personal Team) and `PaidRelease`
/// (zero paid entitlements required).
///
/// Order matches the static `UIApplicationShortcutItems` in `Info.plist` and
/// `Info-PaidRelease.plist` as well as dynamic registration on launch.
public enum HomeQuickAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case quickCapture = "com.shifamily.pocketagent.native-capture"
    case voiceMode = "com.shifamily.pocketagent.voice-mode"
    case attentionInbox = "com.shifamily.pocketagent.inbox"
    case scanDocument = "com.shifamily.pocketagent.scan-document"

    public var title: String {
        switch self {
        case .quickCapture:
            return "Quick Capture"
        case .voiceMode:
            return "Voice Mode"
        case .attentionInbox:
            return "Attention Inbox"
        case .scanDocument:
            return "Scan Document"
        }
    }

    public var subtitle: String {
        switch self {
        case .quickCapture:
            return "Note or voice memo"
        case .voiceMode:
            return "Full-screen hands-free voice"
        case .attentionInbox:
            return "Approvals, CI & daily digest"
        case .scanDocument:
            return "Scan PDF or whiteboard"
        }
    }

    public var symbolName: String {
        switch self {
        case .quickCapture:
            return "square.and.pencil"
        case .voiceMode:
            return "waveform.circle.fill"
        case .attentionInbox:
            return "tray.full.fill"
        case .scanDocument:
            return "doc.viewfinder.fill"
        }
    }

    public var quickAction: QuickAction {
        switch self {
        case .quickCapture:
            return .nativeCapture
        case .voiceMode:
            return .voiceMode
        case .attentionInbox:
            return .openInbox
        case .scanDocument:
            return .scanDocument
        }
    }

    public var deepLinkURLString: String {
        "pocketagent://\(quickAction.rawValue)"
    }

    public var deepLinkURL: URL {
        // Hard-coded static literals above are always valid URLs.
        URL(string: deepLinkURLString)!
    }

    public var deepLink: PocketAgentDeepLink {
        .quickAction(quickAction, hostID: nil)
    }

    public var userInfo: [String: String] {
        ["url": deepLinkURLString]
    }

    /// Resolves a `UIApplicationShortcutItem`'s `(type, userInfo)` into a validated
    /// `PocketAgentDeepLink` routed via `DeepLinkRouter`.
    ///
    /// Checks the closed `HomeQuickAction` type identifier first, then falls back
    /// to a validated `pocketagent://` URL in `userInfo["url"]`. Never returns
    /// `.openSwitcher`, `.prefillServer`, or `.pairServer` from shortcut userInfo.
    public static func resolveDeepLink(
        type: String,
        userInfo: [String: Any]? = nil
    ) -> PocketAgentDeepLink? {
        if let action = HomeQuickAction(rawValue: type) {
            let hostID = extractOptionalHostID(from: userInfo)
            return .quickAction(action.quickAction, hostID: hostID)
        }
        guard let urlString = userInfo?["url"] as? String,
              let url = URL(string: urlString),
              let parsed = PocketAgentDeepLink.parse(url) else {
            return nil
        }
        switch parsed {
        case .quickAction, .openRoute, .openDiffViewer:
            return parsed
        case .openSwitcher, .prefillServer, .pairServer, .handoffRoute:
            return nil
        }
    }

    /// Evaluates App Lock disposition for a Home Screen Quick Action.
    /// Strictly deferred until unlock whenever App Lock is active (`AppLockPolicy`).
    public static func appLockDisposition(
        for action: HomeQuickAction,
        isLocked: Bool
    ) -> AppLockAction {
        AppLockPolicy.evaluate(deepLink: action.deepLink, isLocked: isLocked)
    }

    private static func extractOptionalHostID(from userInfo: [String: Any]?) -> String? {
        guard let urlString = userInfo?["url"] as? String,
              let url = URL(string: urlString),
              let parsed = PocketAgentDeepLink.parse(url) else {
            return nil
        }
        if case .quickAction(_, let hostID) = parsed {
            return hostID
        }
        return nil
    }
}
