import Foundation

/// APNs delivery environment matching `NativePushEnvironment` in `packages/protocol/src/push.ts`.
public enum NativePushEnvironment: String, Codable, Equatable, Hashable, Sendable {
    case sandbox
    case production
}

/// Compile-time APNs build configuration.
///
/// `FreeDev` and default SwiftPM/xtool builds leave APNs disabled so free Personal
/// Team installs stay completely free of paid entitlements (`aps-environment`).
/// `PaidRelease` (defined in `project.yml`) opts into remote notifications.
public enum NativePushConfig {
    public static let defaultBundleID = "com.shifamily.pocketagent"
    public static let relayURLInfoPlistKey = "PocketAgentAPNsRelayURL"
    public static let registerPath = "/api/push/native/register"
    public static let unregisterPath = "/api/push/native/unregister"
    public static let sessionCookieNames: Set<String> = ["pocketagent_sid", "pocketagent_hub_sid"]

    #if PAID_RELEASE
    public static let isApnsBuildEnabled = true
    #else
    public static let isApnsBuildEnabled = false
    #endif

    #if DEBUG || APNS_SANDBOX
    public static let buildEnvironment: NativePushEnvironment = .sandbox
    #else
    public static let buildEnvironment: NativePushEnvironment = .production
    #endif
}

/// Hex encoding and validation helpers for raw APNs device tokens delivered by UIKit.
public enum NativePushTokenEncoder {
    public static let minHexLength = 32
    public static let maxHexLength = 512

    /// Encodes raw APNs token bytes as lowercase contiguous hexadecimal (no spaces or brackets).
    public static func hexString(from data: Data) -> String {
        guard !data.isEmpty else { return "" }
        let digits: [UInt8] = Array("0123456789abcdef".utf8)
        var out: [UInt8] = []
        out.reserveCapacity(data.count * 2)
        for byte in data {
            out.append(digits[Int(byte >> 4)])
            out.append(digits[Int(byte & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    public static func isValidHexToken(_ token: String) -> Bool {
        let count = token.count
        guard count >= minHexLength, count <= maxHexLength, count.isMultiple(of: 2) else {
            return false
        }
        return token.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39) // 0-9
                || (scalar.value >= 0x41 && scalar.value <= 0x46) // A-F
                || (scalar.value >= 0x61 && scalar.value <= 0x66) // a-f
        }
    }
}

/// Wire body for `POST /api/push/native/register` (mirrors `NativePushRegisterBody` in `packages/protocol/src/push.ts`).
public struct NativePushRegisterRequest: Codable, Equatable, Sendable {
    public let platform: String
    public let deviceToken: String
    public let environment: NativePushEnvironment
    public let bundleId: String
    public let relayUrl: String?

    public init(
        deviceToken: String,
        environment: NativePushEnvironment,
        bundleId: String = NativePushConfig.defaultBundleID,
        relayUrl: String? = nil
    ) {
        self.platform = "ios"
        self.deviceToken = deviceToken.lowercased()
        self.environment = environment
        self.bundleId = bundleId
        self.relayUrl = relayUrl
    }
}

/// Wire body for `POST /api/push/native/unregister` (mirrors `NativePushUnregisterBody` in `packages/protocol/src/push.ts`).
public struct NativePushUnregisterRequest: Codable, Equatable, Sendable {
    public let platform: String
    public let deviceToken: String

    public init(deviceToken: String) {
        self.platform = "ios"
        self.deviceToken = deviceToken.lowercased()
    }
}

/// Pure, platform-neutral specification of a single `UNNotificationAction` inside `APPROVAL_CATEGORY`.
///
/// Kept in `PocketAgentCore` so unit tests verify `.authenticationRequired` is strictly
/// enforced on both Allow and Deny actions without requiring UIKit or `UserNotifications`.
public struct ApprovalCategoryActionSpec: Equatable, Hashable, Sendable {
    public let identifier: String
    public let title: String
    public let authenticationRequired: Bool
    public let destructive: Bool
    public let foreground: Bool

    public init(
        identifier: String,
        title: String,
        authenticationRequired: Bool,
        destructive: Bool,
        foreground: Bool
    ) {
        self.identifier = identifier
        self.title = title
        self.authenticationRequired = authenticationRequired
        self.destructive = destructive
        self.foreground = foreground
    }
}

/// Canonical `APPROVAL_CATEGORY` action definitions for lock-screen and Apple Watch alerts.
///
/// Both `Allow` and `Deny` MUST require authentication (Face ID / Touch ID / passcode) so
/// an unlocked-free notification can never approve or deny a tool call. Neither forces
/// `.foreground`, allowing direct execution via `URLSession` when a valid session cookie
/// exists (falling back to opening the session route if re-authentication is required).
public enum ApprovalCategorySpec {
    public static let categoryIdentifier = NotificationIdentifiers.approvalCategory

    public static let actions: [ApprovalCategoryActionSpec] = [
        ApprovalCategoryActionSpec(
            identifier: NotificationIdentifiers.allowAction,
            title: "Allow",
            authenticationRequired: true,
            destructive: false,
            foreground: false
        ),
        ApprovalCategoryActionSpec(
            identifier: NotificationIdentifiers.denyAction,
            title: "Deny",
            authenticationRequired: true,
            destructive: true,
            foreground: false
        ),
        ApprovalCategoryActionSpec(
            identifier: NotificationIdentifiers.openAction,
            title: "Open",
            authenticationRequired: false,
            destructive: false,
            foreground: true
        ),
    ]
}

/// Concrete backend/Hub endpoint target for resolving a pending approval directly from a notification action.
public enum ApprovalDecisionTarget: Equatable, Hashable, Sendable {
    case session(sessionID: String, approvalID: String, hostID: String?)
    case planner(chatID: String, approvalID: String, hostID: String?)

    public var hostID: String? {
        switch self {
        case .session(_, _, let hostID), .planner(_, _, let hostID):
            return hostID
        }
    }

    public func endpointPath() -> String {
        let prefix: String
        if let hostID {
            prefix = "/h/\(Self.encodeSegment(hostID))"
        } else {
            prefix = ""
        }
        switch self {
        case .session(let sessionID, let approvalID, _):
            return "\(prefix)/api/sessions/\(Self.encodeSegment(sessionID))/permissions/\(Self.encodeSegment(approvalID))"
        case .planner(let chatID, let approvalID, _):
            return "\(prefix)/api/planner/chats/\(Self.encodeSegment(chatID))/approvals/\(Self.encodeSegment(approvalID))"
        }
    }

    public func requestBody(allow: Bool) -> [String: String] {
        switch self {
        case .session:
            return ["decision": allow ? "allow" : "deny"]
        case .planner:
            return ["decision": allow ? "allow_once" : "deny"]
        }
    }

    public var expectsStreamingResponse: Bool {
        switch self {
        case .session:
            return false
        case .planner:
            return true
        }
    }

    private static func encodeSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

/// Result of attempting to submit a lock-screen Allow/Deny decision over `URLSession`.
public enum ApprovalActionOutcome: Equatable, Sendable {
    case resolved
    case alreadyResolved
    case needsReauth
    case requiresInApp
    case failed
}

/// Parsed opaque routing metadata extracted from a local or remote APNs notification `userInfo`.
public struct NotificationRoutingPayload: Equatable, Sendable {
    public let url: String?
    public let origin: Origin?
    public let tag: String?
    public let kind: String?
    public let hostID: String?
    public let sessionID: String?
    public let approvalID: String?

    public init(
        url: String?,
        origin: Origin? = nil,
        tag: String? = nil,
        kind: String? = nil,
        hostID: String? = nil,
        sessionID: String? = nil,
        approvalID: String? = nil
    ) {
        self.url = url
        self.origin = origin
        self.tag = Self.nonEmpty(tag)
        self.kind = Self.nonEmpty(kind)
        self.hostID = Self.sanitizeOpaqueID(hostID)
        self.sessionID = Self.sanitizeOpaqueID(sessionID)
        self.approvalID = Self.sanitizeOpaqueID(approvalID)
    }

    /// Extracts string fields from an untyped `UNNotificationContent.userInfo` dictionary.
    public init(userInfo: [AnyHashable: Any]) {
        let rawURL = userInfo["url"] as? String
        let rawOrigin = userInfo["origin"] as? String
        let rawTag = userInfo["tag"] as? String
        let rawKind = userInfo["kind"] as? String
        let rawHostID = userInfo["hostId"] as? String
        let rawSessionID = userInfo["sessionId"] as? String
        let rawApprovalID = userInfo["approvalId"] as? String

        self.init(
            url: rawURL,
            origin: rawOrigin.flatMap(Origin.init(urlString:)),
            tag: rawTag,
            kind: rawKind,
            hostID: rawHostID,
            sessionID: rawSessionID,
            approvalID: rawApprovalID
        )
    }

    /// Resolves the canonical `#/...` hash route for opening the notification or falling back on re-auth.
    public func resolveHashRoute(allowedOrigin: Origin? = nil) -> String? {
        let guardOrigin = allowedOrigin ?? origin
        let baseHash: String?
        if let url, !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let extracted = DeepLinkRouter.extractHashRoute(from: url, allowedOrigin: guardOrigin) else {
                return nil
            }
            baseHash = extracted
        } else {
            baseHash = nil
        }

        if let baseHash, baseHash != "#/" {
            if let hostID, DeepLinkRouter.extractHostID(from: baseHash) == nil, !DeepLinkRouter.isHubGlobalHash(baseHash) {
                return "#/h/\(Self.encodeSegment(hostID))\(baseHash.dropFirst())"
            }
            return baseHash
        }

        if let sessionID {
            let suffix = "/s/\(Self.encodeSegment(sessionID))"
            if let hostID {
                return "#/h/\(Self.encodeSegment(hostID))\(suffix)"
            }
            return "#\(suffix)"
        }

        if let hostID, baseHash == "#/" {
            return "#/h/\(Self.encodeSegment(hostID))"
        }

        return baseHash
    }

    /// Resolves an actionable HTTP approval endpoint when `approvalID` and a session/planner route are present.
    public func resolveApprovalTarget(hashRoute: String? = nil) -> ApprovalDecisionTarget? {
        guard let approvalID else { return nil }
        let route = hashRoute ?? resolveHashRoute()
        let effectiveHostID = route.flatMap(DeepLinkRouter.extractHostID(from:)) ?? hostID

        if let route {
            let stripped = Self.stripHostPrefix(from: route)
            if stripped.hasPrefix("#/planner/") {
                let rawID = String(stripped.dropFirst("#/planner/".count))
                    .prefix { $0 != "/" && $0 != "?" }
                if let chatID = Self.decodeOpaqueID(String(rawID)) {
                    return .planner(chatID: chatID, approvalID: approvalID, hostID: effectiveHostID)
                }
            } else if stripped.hasPrefix("#/s/") {
                let rawID = String(stripped.dropFirst("#/s/".count))
                    .prefix { $0 != "/" && $0 != "?" }
                if let sid = Self.decodeOpaqueID(String(rawID)) {
                    return .session(sessionID: sid, approvalID: approvalID, hostID: effectiveHostID)
                }
            } else if stripped.hasPrefix("#/browser/") {
                // Browser handoffs are never binary Allow/Deny decisions.
                return nil
            }
        }

        if let sessionID {
            return .session(sessionID: sessionID, approvalID: approvalID, hostID: effectiveHostID)
        }
        return nil
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func sanitizeOpaqueID(_ raw: String?) -> String? {
        guard let trimmed = nonEmpty(raw),
              trimmed.count <= 128,
              trimmed != ".",
              trimmed != ".." else {
            return nil
        }
        let valid = trimmed.unicodeScalars.allSatisfy { s in
            (s.value >= 0x30 && s.value <= 0x39)
                || (s.value >= 0x41 && s.value <= 0x5a)
                || (s.value >= 0x61 && s.value <= 0x7a)
                || s.value == 0x2e || s.value == 0x5f || s.value == 0x3a || s.value == 0x2d
        }
        return valid ? trimmed : nil
    }

    private static func decodeOpaqueID(_ raw: String) -> String? {
        let decoded = raw.removingPercentEncoding ?? raw
        return sanitizeOpaqueID(decoded)
    }

    private static func stripHostPrefix(from hash: String) -> String {
        guard hash.hasPrefix("#/h/") else { return hash }
        let after = hash.dropFirst(4)
        if let slash = after.firstIndex(of: "/") {
            return "#\(after[slash...])"
        }
        return "#/"
    }

    private static func encodeSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

/// Filters `HTTPCookie` arrays strictly to PocketAgent session cookies belonging to `url`.
public enum NativePushCookieFilter {
    public static func matchingSessionCookies(
        from cookies: [HTTPCookie],
        for url: URL,
        now: Date = Date()
    ) -> [HTTPCookie] {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else {
            return []
        }
        let isHTTPS = scheme == "https"
        let requestPath = url.path.isEmpty ? "/" : url.path

        return cookies.filter { cookie in
            guard NativePushConfig.sessionCookieNames.contains(cookie.name) else {
                return false
            }
            if cookie.isSecure && !isHTTPS {
                return false
            }
            if let expires = cookie.expiresDate, expires <= now {
                return false
            }
            let cookieDomain = cookie.domain.lowercased()
            let domainMatches: Bool
            if cookieDomain.hasPrefix(".") {
                let bare = String(cookieDomain.dropFirst())
                domainMatches = host == bare || host.hasSuffix(cookieDomain)
            } else {
                domainMatches = host == cookieDomain
            }
            guard domainMatches else { return false }

            let cookiePath = cookie.path.isEmpty ? "/" : cookie.path
            if cookiePath == "/" {
                return true
            }
            if requestPath == cookiePath {
                return true
            }
            return cookiePath.hasSuffix("/")
                ? requestPath.hasPrefix(cookiePath)
                : requestPath.hasPrefix("\(cookiePath)/")
        }
    }

    /// Formats a `Cookie` header value containing only matching PocketAgent session cookies.
    public static func cookieHeader(
        from cookies: [HTTPCookie],
        for url: URL,
        now: Date = Date()
    ) -> String? {
        let matched = matchingSessionCookies(from: cookies, for: url, now: now)
        guard !matched.isEmpty else { return nil }
        return HTTPCookie.requestHeaderFields(with: matched)["Cookie"]
    }
}

/// Builds authenticated `URLRequest`s for native push registration and lock-screen approval decisions.
///
/// Omits the `Origin` header (standard for native non-browser `URLSession` calls; matched by
/// `isOriginAllowed` in `packages/node-kit/src/origin.ts`) and explicitly passes `cookieHeader`
/// from `WKWebsiteDataStore.default().httpCookieStore` with `httpShouldHandleCookies = false`
/// so cookies from `URLSession.shared`'s default jar can never bleed across origins.
public enum NativePushRequestBuilder {
    public static func registerRequest(
        baseURLString: String,
        body: NativePushRegisterRequest,
        cookieHeader: String?
    ) -> URLRequest? {
        makeJSONPost(
            baseURLString: baseURLString,
            path: NativePushConfig.registerPath,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    public static func unregisterRequest(
        baseURLString: String,
        body: NativePushUnregisterRequest,
        cookieHeader: String?
    ) -> URLRequest? {
        makeJSONPost(
            baseURLString: baseURLString,
            path: NativePushConfig.unregisterPath,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    public static func approvalDecisionRequest(
        baseURLString: String,
        target: ApprovalDecisionTarget,
        allow: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        makeJSONPost(
            baseURLString: baseURLString,
            path: target.endpointPath(),
            body: target.requestBody(allow: allow),
            cookieHeader: cookieHeader
        )
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String?
    ) -> URLRequest? {
        guard let normalizedBase = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalizedBase)\(path)") else {
            return nil
        }
        guard let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty {
            request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        request.httpBody = encoded
        return request
    }
}
