import Foundation

/// Value passed to `WindowGroup(for: WindowLaunchRequest.self)` (and `NSUserActivity`)
/// to open an independent PocketAgent `UIWindowScene` on iPadOS Split View / Stage Manager.
public struct WindowLaunchRequest: Codable, Hashable, Sendable, Identifiable {
    public static let sceneID = "com.shifamily.pocketagent.window"
    public static let activityType = "com.shifamily.pocketagent.open-window"
    public static let activityPayloadKey = "windowLaunchRequest"

    public let id: UUID
    public let profileID: UUID?
    public let urlString: String
    public let isBreakout: Bool

    public init(
        id: UUID = UUID(),
        profileID: UUID? = nil,
        urlString: String,
        isBreakout: Bool = false
    ) {
        self.id = id
        self.profileID = profileID
        self.urlString = urlString
        self.isBreakout = isBreakout
    }

    public var url: URL? {
        URL(string: urlString)
    }

    public func makeUserActivity() -> NSUserActivity {
        let activity = NSUserActivity(activityType: Self.activityType)
        activity.targetContentIdentifier = urlString
        if let encoded = try? JSONEncoder().encode(self) {
            activity.userInfo = [Self.activityPayloadKey: encoded]
        }
        return activity
    }

    public static func from(userActivity: NSUserActivity) -> WindowLaunchRequest? {
        guard userActivity.activityType == activityType,
              let data = userActivity.userInfo?[activityPayloadKey] as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(WindowLaunchRequest.self, from: data)
    }
}

/// Outcome of classifying a `window.open` / `target="_blank"` or `openWindow()` URL.
public enum NewWindowRoutingDecision: Equatable, Sendable {
    /// Open a real new `UIWindowScene` on iPad (Split View / Stage Manager).
    case openNewScene(URL)
    /// Present an in-app modal sheet sharing `WKWebsiteDataStore.default()` (iPhone breakouts).
    case presentInAppSheet(URL)
    /// Load in-place inside the current `WKWebView`.
    case navigateInPlace(URL)
    /// Present `SFSafariViewController` for external `http(s)` links.
    case openInSafariViewController(URL)
    /// Hand off `mailto:` / `tel:` to `UIApplication.shared.open`.
    case openSystemURL(URL)
    /// Reject unsafe or unsupported URLs.
    case ignore
}

/// Pure routing policy for `window.open`, `target="_blank"`, and bridge `openWindow`.
public enum URLRoutingPolicy {
    public static func isBreakoutOrMultiWindowURL(_ url: URL) -> Bool {
        if url.path == "/code" || url.path.hasPrefix("/code/") {
            return true
        }
        if let fragment = url.fragment, !fragment.isEmpty {
            let hash = fragment.hasPrefix("#") ? fragment : "#\(fragment)"
            if DeepLinkRouter.isBreakoutHash(hash) {
                return true
            }
            if DeepLinkRouter.extractHostID(from: hash) != nil {
                return true
            }
        }
        return false
    }

    public static func classifyNewWindow(
        url: URL,
        originGuard: OriginGuard?,
        supportsMultipleScenes: Bool
    ) -> NewWindowRoutingDecision {
        guard let scheme = url.scheme?.lowercased() else {
            return .ignore
        }
        if scheme == "mailto" || scheme == "tel" {
            return .openSystemURL(url)
        }
        guard scheme == "http" || scheme == "https" else {
            return .ignore
        }

        if let originGuard, originGuard.isSameOriginNavigation(url: url) {
            if supportsMultipleScenes {
                return .openNewScene(url)
            }
            if isBreakoutOrMultiWindowURL(url) {
                return .presentInAppSheet(url)
            }
            return .navigateInPlace(url)
        }

        return .openInSafariViewController(url)
    }

    public static func classifyExternalLink(
        url: URL,
        originGuard: OriginGuard?
    ) -> NewWindowRoutingDecision {
        guard let scheme = url.scheme?.lowercased() else {
            return .ignore
        }
        if scheme == "mailto" || scheme == "tel" {
            return .openSystemURL(url)
        }
        guard scheme == "http" || scheme == "https" else {
            return .ignore
        }
        if let originGuard, originGuard.isSameOriginNavigation(url: url) {
            return .navigateInPlace(url)
        }
        return .openInSafariViewController(url)
    }

    /// Resolves a `hashOrUrl` string passed to `nativeBridge.openWindow(...)` against `profile`.
    public static func resolveBridgeWindowURL(
        hashOrUrl: String,
        profile: ServerProfile,
        originGuard: OriginGuard?
    ) -> URL? {
        let trimmed = hashOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            guard let url = URL(string: trimmed),
                  originGuard?.isSameOriginNavigation(url: url) == true else {
                return nil
            }
            return url
        }
        return DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: trimmed)
    }
}
