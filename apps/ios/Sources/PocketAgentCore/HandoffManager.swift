import Combine
import Foundation

/// Constants shared by Apple Handoff Continuity publishing and incoming route
/// validation (`PA-358`, `FreeDev` + `PaidRelease`).
public enum HandoffConstants {
    /// Declared in `NSUserActivityTypes` inside both `Info.plist` and `Info-PaidRelease.plist`.
    public static let activityType = "com.shifamily.pocketagent.view-route"
    public static let originUserInfoKey = "origin"
    public static let routeUserInfoKey = "route"
    /// Opt-in `UserDefaults` preference key (strictly `false` by default).
    public static let enabledDefaultsKey = "com.shifamily.pocketagent.handoff.enabled.v1"
    public static let maxRouteLength = 512
    public static let maxURLLength = 1024
}

/// Validated, strictly privacy-minimal outgoing Handoff payload.
///
/// Contains only the canonical same-origin `webpageURL` (`#/...` SPA route),
/// serialized origin, and a fixed generic title — never auth tokens, cookies,
/// prompts, note bodies, or terminal content.
public struct HandoffPayload: Codable, Equatable, Hashable, Sendable {
    public let origin: String
    public let hashRoute: String
    public let webpageURL: URL
    public let title: String

    public init(
        origin: String,
        hashRoute: String,
        webpageURL: URL,
        title: String
    ) {
        self.origin = origin
        self.hashRoute = hashRoute
        self.webpageURL = webpageURL
        self.title = title
    }
}

/// Validated incoming Handoff target matched against a saved `ServerStore` profile
/// via `OriginGuard` (never auto-connecting to unknown URLs).
public struct HandoffActivityTarget: Equatable, Hashable, Sendable {
    public let serverProfileID: UUID
    public let origin: Origin
    public let hashRoute: String
    public let webpageURL: URL

    public init(
        serverProfileID: UUID,
        origin: Origin,
        hashRoute: String,
        webpageURL: URL
    ) {
        self.serverProfileID = serverProfileID
        self.origin = origin
        self.hashRoute = hashRoute
        self.webpageURL = webpageURL
    }
}

/// Rejection reasons for incoming Handoff `NSUserActivity` validation.
public enum HandoffIncomingValidationError: Error, Equatable, Sendable {
    case wrongActivityType
    case missingWebpageURL
    case unsafeURL
    case untrustedOrigin
    case originMismatch
    case unsafeRoute
    case routeMismatch
}

/// Pure Foundation-only encoder and validator for PocketAgent Handoff Continuity.
public enum HandoffCodec {
    private static let sensitiveQueryParamNames: Set<String> = [
        "token",
        "secret",
        "auth",
        "authorization",
        "password",
        "passwd",
        "key",
        "apikey",
        "api_key",
        "cookie",
        "session",
        "sid",
        "prompt",
        "command",
        "cmd",
        "diff",
        "body",
        "code",
        "state",
        "access_token",
        "refresh_token",
        "id_token",
    ]

    /// Maps a canonical `#/...` hash route to a strictly fixed generic activity title
    /// so Bluetooth LE Handoff broadcasts never leak note titles, session names, or prompts.
    public static func genericTitle(forHashRoute hashRoute: String) -> String {
        let stripped = stripHostPrefix(from: hashRoute)
        let path = stripped.split(separator: "?", maxSplits: 1).first.map(String.init) ?? stripped

        if path.hasPrefix("#/breakout/ink/") {
            return "PocketAgent · Ink Notebook"
        }
        if path.hasPrefix("#/breakout/notes/") || path.hasPrefix("#/notes/") || path == "#/notes" {
            return "PocketAgent · Note"
        }
        if path.hasPrefix("#/planner/") || path == "#/planner" {
            return "PocketAgent · Chat"
        }
        if path.hasPrefix("#/s/") || path.hasPrefix("#/c/") {
            return "PocketAgent · Session"
        }
        if path == "#/agents" || path == "#/hub/agents" {
            return "PocketAgent · Agents"
        }
        if path == "#/hub" || path.hasPrefix("#/hub/") {
            return "PocketAgent · Hub"
        }
        if path == "#/settings" || path.hasPrefix("#/settings/") {
            return "PocketAgent · Settings"
        }
        return "PocketAgent"
    }

    /// Encodes an active same-origin PocketAgent SPA URL into a privacy-safe `HandoffPayload`.
    ///
    /// Rejects off-origin URLs (e.g. third-party SSO redirects), `/code/` or `/api/` paths,
    /// embedded URL credentials, sensitive query parameters, and secret-like strings.
    public static func encodePayload(
        profile: ServerProfile,
        currentURL: URL
    ) -> HandoffPayload? {
        guard let originGuard = OriginGuard(allowedURLString: profile.urlString),
              originGuard.isSameOriginNavigation(url: currentURL) else {
            return nil
        }
        guard let components = URLComponents(url: currentURL, resolvingAgainstBaseURL: true) else {
            return nil
        }
        // Never advertise URLs with embedded userinfo or pre-fragment query strings.
        guard components.user == nil,
              components.password == nil,
              (components.percentEncodedQuery ?? "").isEmpty else {
            return nil
        }
        // Only advertise PocketAgent SPA routes at `/` (never `/code/`, `/api/`, or raw files).
        let path = components.percentEncodedPath
        guard path.isEmpty || path == "/" else {
            return nil
        }

        let rawHash: String
        if let fragment = components.percentEncodedFragment, !fragment.isEmpty {
            rawHash = "#\(fragment)"
        } else {
            rawHash = "#/"
        }

        guard let safeHash = sanitizeHashRoute(rawHash) else {
            return nil
        }

        guard let webpageURL = DeepLinkRouter.buildURL(
            baseURLString: profile.urlString,
            hashOrPath: safeHash
        ),
            webpageURL.absoluteString.utf8.count <= HandoffConstants.maxURLLength,
            originGuard.isSameOriginNavigation(url: webpageURL) else {
            return nil
        }

        return HandoffPayload(
            origin: originGuard.allowedOrigin.serialized,
            hashRoute: safeHash,
            webpageURL: webpageURL,
            title: genericTitle(forHashRoute: safeHash)
        )
    }

    /// Builds an `NSUserActivity` eligible strictly for Handoff (never Spotlight or public indexing).
    public static func makeUserActivity(from payload: HandoffPayload) -> NSUserActivity {
        let activity = NSUserActivity(activityType: HandoffConstants.activityType)
        activity.title = payload.title
        activity.webpageURL = payload.webpageURL
        activity.isEligibleForHandoff = true
        activity.isEligibleForSearch = false
        activity.isEligibleForPublicIndexing = false
        #if os(iOS) || os(watchOS)
        activity.isEligibleForPrediction = false
        #endif
        activity.userInfo = [
            HandoffConstants.originUserInfoKey: payload.origin,
            HandoffConstants.routeUserInfoKey: payload.hashRoute,
        ]
        activity.requiredUserInfoKeys = [
            HandoffConstants.originUserInfoKey,
            HandoffConstants.routeUserInfoKey,
        ]
        return activity
    }

    /// Validates an incoming Handoff `NSUserActivity` against saved `ServerStore` profiles
    /// using `OriginGuard`. Never accepts unknown origins or auto-connects to unsaved servers.
    public static func validateIncoming(
        _ activity: NSUserActivity,
        savedProfiles: [ServerProfile]
    ) -> Result<HandoffActivityTarget, HandoffIncomingValidationError> {
        validateIncoming(
            activityType: activity.activityType,
            webpageURL: activity.webpageURL,
            userInfo: activity.userInfo,
            savedProfiles: savedProfiles
        )
    }

    public static func validateIncoming(
        activityType: String,
        webpageURL: URL?,
        userInfo: [AnyHashable: Any]?,
        savedProfiles: [ServerProfile]
    ) -> Result<HandoffActivityTarget, HandoffIncomingValidationError> {
        guard activityType == HandoffConstants.activityType else {
            return .failure(.wrongActivityType)
        }
        guard let webpageURL else {
            return .failure(.missingWebpageURL)
        }
        guard webpageURL.absoluteString.utf8.count <= HandoffConstants.maxURLLength,
              let components = URLComponents(url: webpageURL, resolvingAgainstBaseURL: true),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.user == nil,
              components.password == nil,
              (components.percentEncodedQuery ?? "").isEmpty else {
            return .failure(.unsafeURL)
        }

        let path = components.percentEncodedPath
        guard path.isEmpty || path == "/" else {
            return .failure(.unsafeURL)
        }

        // Exact (scheme, host, port) OriginGuard match against saved ServerStore profiles.
        var matchedProfile: ServerProfile?
        var matchedOrigin: Origin?
        for profile in savedProfiles {
            if let guardObj = OriginGuard(allowedURLString: profile.urlString),
               guardObj.isSameOriginNavigation(url: webpageURL) {
                matchedProfile = profile
                matchedOrigin = guardObj.allowedOrigin
                break
            }
        }
        guard let profile = matchedProfile, let origin = matchedOrigin else {
            return .failure(.untrustedOrigin)
        }

        // Reject spoofed/mismatched `userInfo["origin"]` if present.
        if let rawOrigin = userInfo?[HandoffConstants.originUserInfoKey] {
            guard let originString = rawOrigin as? String,
                  let declaredOrigin = Origin(urlString: originString),
                  declaredOrigin == origin else {
                return .failure(.originMismatch)
            }
        }

        let rawURLHash: String
        if let fragment = components.percentEncodedFragment, !fragment.isEmpty {
            rawURLHash = "#\(fragment)"
        } else {
            rawURLHash = "#/"
        }
        guard let safeURLHash = sanitizeHashRoute(rawURLHash) else {
            return .failure(.unsafeRoute)
        }

        // Reject spoofed/mismatched `userInfo["route"]` if present.
        if let rawRoute = userInfo?[HandoffConstants.routeUserInfoKey] {
            guard let routeString = rawRoute as? String,
                  let safeDeclaredRoute = sanitizeHashRoute(routeString) else {
                return .failure(.unsafeRoute)
            }
            guard safeDeclaredRoute == safeURLHash else {
                return .failure(.routeMismatch)
            }
        }

        guard let canonicalURL = DeepLinkRouter.buildURL(
            baseURLString: profile.urlString,
            hashOrPath: safeURLHash
        ) else {
            return .failure(.unsafeURL)
        }

        return .success(HandoffActivityTarget(
            serverProfileID: profile.id,
            origin: origin,
            hashRoute: safeURLHash,
            webpageURL: canonicalURL
        ))
    }

    public static func sanitizeHashRoute(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= HandoffConstants.maxRouteLength,
              trimmed.utf8.count <= HandoffConstants.maxRouteLength,
              let normalized = DeepLinkRouter.normalizeHashRoute(trimmed),
              normalized.count <= HandoffConstants.maxRouteLength,
              normalized.utf8.count <= HandoffConstants.maxRouteLength,
              !containsSensitiveQueryParameter(normalized),
              !containsSecretLikeSegment(normalized) else {
            return nil
        }
        return normalized
    }

    private static func containsSecretLikeSegment(_ route: String) -> Bool {
        if SpotlightRequestValidator.looksLikeSecret(route) {
            return true
        }
        let decoded = route.removingPercentEncoding ?? route
        if SpotlightRequestValidator.looksLikeSecret(decoded) {
            return true
        }
        let pieces = decoded.split { ch in
            ch == "/" || ch == "?" || ch == "&" || ch == "=" || ch == "#" || ch.isWhitespace
        }
        for piece in pieces {
            if SpotlightRequestValidator.looksLikeSecret(String(piece)) {
                return true
            }
        }
        return false
    }

    private static func containsSensitiveQueryParameter(_ route: String) -> Bool {
        guard let qIndex = route.firstIndex(of: "?") else { return false }
        let query = String(route[route.index(after: qIndex)...])
        for pair in query.split(separator: "&") {
            let name = pair.split(separator: "=", maxSplits: 1).first.map(String.init) ?? ""
            if sensitiveQueryParamNames.contains(name.lowercased()) {
                return true
            }
        }
        return false
    }

    private static func stripHostPrefix(from hash: String) -> String {
        guard hash.hasPrefix("#/h/") else { return hash }
        let after = hash.dropFirst(4)
        if let slash = after.firstIndex(of: "/") {
            return "#\(after[slash...])"
        }
        return "#/"
    }
}

/// Pure, Foundation-only state machine governing opt-in Handoff publication and
/// immediate invalidation on App Lock, logout, disconnect, or toggle-off.
public struct HandoffState: Equatable, Sendable {
    public var isEnabled: Bool
    public var isAuthenticated: Bool
    public var isLocked: Bool
    public var isConnected: Bool
    public var activeProfile: ServerProfile?
    public var currentURL: URL?

    public init(
        isEnabled: Bool = false,
        isAuthenticated: Bool = false,
        isLocked: Bool = false,
        isConnected: Bool = true,
        activeProfile: ServerProfile? = nil,
        currentURL: URL? = nil
    ) {
        self.isEnabled = isEnabled
        self.isAuthenticated = isAuthenticated
        self.isLocked = isLocked
        self.isConnected = isConnected
        self.activeProfile = activeProfile
        self.currentURL = currentURL
    }

    /// Computes the active `HandoffPayload` that may be advertised right now,
    /// or `nil` when Handoff must be invalidated immediately.
    public var effectivePayload: HandoffPayload? {
        guard isEnabled,
              isAuthenticated,
              !isLocked,
              isConnected,
              let activeProfile,
              let currentURL else {
            return nil
        }
        return HandoffCodec.encodePayload(profile: activeProfile, currentURL: currentURL)
    }

    public mutating func clearSessionRoute() {
        isAuthenticated = false
        currentURL = nil
    }

    public mutating func resetForServerSwitch() {
        isAuthenticated = false
        activeProfile = nil
        currentURL = nil
    }
}

/// Manages opt-in Apple Handoff Continuity `NSUserActivity` publication and
/// immediate invalidation on App Lock, logout, disconnect, or server switch (`PA-358`).
@MainActor
public final class HandoffManager: ObservableObject {
    public static let shared = HandoffManager()
    public nonisolated static let preferenceDidChangeNotification = Notification.Name(
        "com.shifamily.pocketagent.handoff.preferenceDidChange"
    )
    public nonisolated static let enabledUserInfoKey = "enabled"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var publishedPayload: HandoffPayload?

    public private(set) var currentActivity: NSUserActivity?
    public private(set) var invalidationCount: Int = 0
    public var onActivityChanged: ((NSUserActivity?) -> Void)?

    private let defaults: UserDefaults
    private var state: HandoffState

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let storedEnabled = defaults.bool(forKey: HandoffConstants.enabledDefaultsKey)
        self.isEnabled = storedEnabled
        self.state = HandoffState(isEnabled: storedEnabled)
    }

    public func setEnabled(_ enabled: Bool) {
        defaults.set(enabled, forKey: HandoffConstants.enabledDefaultsKey)
        isEnabled = enabled
        state.isEnabled = enabled
        reconcileActivity()
        NotificationCenter.default.post(
            name: Self.preferenceDidChangeNotification,
            object: self,
            userInfo: [Self.enabledUserInfoKey: enabled]
        )
    }

    /// Mirrors an opt-in preference change from another `HandoffManager` instance
    /// (e.g. `ServerSwitcherView` toggling `HandoffManager.shared` while an iPad scene
    /// owns its own per-scene `HandoffManager`).
    public func syncEnabledPreference(_ enabled: Bool) {
        guard isEnabled != enabled || state.isEnabled != enabled else { return }
        isEnabled = enabled
        state.isEnabled = enabled
        reconcileActivity()
    }

    public func setLocked(_ locked: Bool) {
        state.isLocked = locked
        reconcileActivity()
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if authenticated {
            state.isAuthenticated = true
        } else {
            state.clearSessionRoute()
        }
        reconcileActivity()
    }

    public func setConnected(_ connected: Bool) {
        state.isConnected = connected
        reconcileActivity()
    }

    public func updateRoute(profile: ServerProfile?, currentURL: URL?) {
        state.activeProfile = profile
        state.currentURL = currentURL
        reconcileActivity()
    }

    public func handleServerSwitched() {
        state.resetForServerSwitch()
        reconcileActivity()
    }

    public func handleServerDeleted(_ profile: ServerProfile) {
        if state.activeProfile?.id == profile.id {
            state.resetForServerSwitch()
            reconcileActivity()
        }
    }

    /// Immediately resigns and invalidates any published Handoff `NSUserActivity`.
    public func invalidate() {
        if let existing = currentActivity {
            existing.resignCurrent()
            existing.invalidate()
            currentActivity = nil
            invalidationCount += 1
        }
        if publishedPayload != nil {
            publishedPayload = nil
        }
        onActivityChanged?(nil)
    }

    private func reconcileActivity() {
        guard let nextPayload = state.effectivePayload else {
            invalidate()
            return
        }
        if publishedPayload == nextPayload, currentActivity != nil {
            return
        }
        if let existing = currentActivity {
            existing.resignCurrent()
            existing.invalidate()
            currentActivity = nil
            invalidationCount += 1
        }
        let activity = HandoffCodec.makeUserActivity(from: nextPayload)
        activity.becomeCurrent()
        currentActivity = activity
        publishedPayload = nextPayload
        onActivityChanged?(activity)
    }
}
