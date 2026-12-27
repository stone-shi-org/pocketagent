import Foundation

/// Strictly zero-secret cross-device route handoff QR payload (PA-397).
///
/// Format:
/// `pocketagent://handoff?url=<encoded_origin>&route=<encoded_hash_route>`
///
/// Security invariants:
/// - Carries ONLY the normalized server origin (`http(s)://host[:port]`) and an
///   opaque `#/...` SPA hash route.
/// - NEVER carries tokens, cookies, credentials, prompts, note bodies, diffs, or
///   `/code/` paths.
/// - Receiving devices never auto-connect to unknown servers: saved servers matching
///   `origin` navigate directly after unlock; unknown servers open onboarding prefilled
///   for `/health` probe + explicit user confirmation.
public struct RouteHandoffQRPayload: Equatable, Hashable, Sendable {
    public let origin: Origin
    public let normalizedOriginString: String
    public let hashRoute: String

    public init(origin: Origin, hashRoute: String) {
        self.origin = origin
        self.normalizedOriginString = origin.serialized
        self.hashRoute = hashRoute
    }

    /// Canonical `pocketagent://handoff?url=...&route=...` URI ready for QR encoding.
    public var uriString: String {
        RouteHandoffQRBuilder.encodeURI(origin: origin, hashRoute: hashRoute)
    }
}

public enum RouteHandoffQRError: Error, Equatable, LocalizedError, Sendable {
    case empty
    case tooLong
    case malformedURI
    case invalidScheme
    case invalidHost
    case embeddedCredentials
    case fragmentNotAllowed
    case missingOrigin
    case missingRoute
    case duplicateQueryParameter(String)
    case disallowedQueryParameter(String)
    case secretDetected
    case invalidOrigin(ServerURLValidationError)
    case nonOriginURL
    case invalidRoute
    case disallowedRouteQueryParameter(String)
    case originMismatch

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "Route handoff QR payload is empty."
        case .tooLong:
            return "Route handoff QR payload exceeds the maximum safe length."
        case .malformedURI:
            return "QR code is not a valid PocketAgent route handoff link."
        case .invalidScheme:
            return "Route handoff QR must use the pocketagent:// scheme."
        case .invalidHost:
            return "Route handoff QR must use the pocketagent://handoff host."
        case .embeddedCredentials:
            return "Rejected route QR containing embedded credentials."
        case .fragmentNotAllowed:
            return "Rejected route QR with an unencoded outer URL fragment."
        case .missingOrigin:
            return "Route handoff QR is missing the server origin."
        case .missingRoute:
            return "Route handoff QR is missing the route."
        case .duplicateQueryParameter(let key):
            return "Route handoff QR contains duplicate \"\(key)\" parameter."
        case .disallowedQueryParameter(let key):
            return "Rejected route QR with unsupported parameter \"\(key)\"."
        case .secretDetected:
            return "Rejected route QR because PocketAgent handoff QR codes never carry tokens, cookies, prompts, or secrets."
        case .invalidOrigin(let err):
            return err.errorDescription ?? "Route handoff QR contains an invalid server origin."
        case .nonOriginURL:
            return "Route handoff QR server URL must be a base http:// or https:// origin with no path."
        case .invalidRoute:
            return "Route handoff QR contains an invalid or disallowed route."
        case .disallowedRouteQueryParameter(let key):
            return "Rejected route QR with unsupported route parameter \"\(key)\"."
        case .originMismatch:
            return "Current page origin does not match the active PocketAgent server."
        }
    }
}

/// Validates and constructs strictly zero-secret `pocketagent://handoff` route QR URIs.
public enum RouteHandoffQRBuilder {
    public static let maxURILength = 1024
    public static let maxRouteLength = 512

    /// Closed set of safe non-sensitive query keys permitted inside an opaque `#/...` route.
    /// Everything else (especially `token`, `cookie`, `prompt`, `text`, `auth`, etc.) is rejected.
    public static let allowedRouteQueryKeys: [String: Set<String>] = [
        "date": ["today"],
        "tab": ["diff", "artifacts"],
    ]

    public static func build(
        origin: Origin,
        hashRoute: String
    ) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        let originString = origin.serialized
        guard let normalized = try? ServerURLNormalizer.normalize(originString),
              normalized == originString else {
            return .failure(.nonOriginURL)
        }
        guard !RouteHandoffQRParser.containsForbiddenSecret(originString) else {
            return .failure(.secretDetected)
        }

        switch RouteHandoffQRParser.validateOpaqueHashRoute(hashRoute) {
        case .success(let safeRoute):
            let uri = encodeURI(origin: origin, hashRoute: safeRoute)
            guard uri.count <= maxURILength else {
                return .failure(.tooLong)
            }
            // Round-trip verify through parser so builder can NEVER emit an invalid or secret URI.
            return RouteHandoffQRParser.parse(uri)
        case .failure(let error):
            return .failure(error)
        }
    }

    public static func build(
        profile: ServerProfile,
        hashRoute: String
    ) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        guard let origin = profile.origin else {
            return .failure(.invalidOrigin(.invalidURL))
        }
        return build(origin: origin, hashRoute: hashRoute)
    }

    /// Builds a zero-secret handoff QR from the WebView's current URL, verifying
    /// `OriginGuard` matches `profile.origin` and stripping any query string from
    /// the outer HTTP URL so only `profile.origin` + the validated `#/...` route are encoded.
    public static func build(
        fromCurrentURL currentURL: URL?,
        profile: ServerProfile
    ) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        guard let origin = profile.origin,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failure(.invalidOrigin(.invalidURL))
        }

        guard let currentURL else {
            return build(origin: origin, hashRoute: "#/")
        }

        guard originGuard.isSameOriginNavigation(url: currentURL) else {
            return .failure(.originMismatch)
        }

        let path = currentURL.path
        if path == "/code" || path.hasPrefix("/code/") {
            return .failure(.invalidRoute)
        }

        let rawRoute: String
        if let fragment = currentURL.fragment, !fragment.isEmpty {
            rawRoute = "#\(fragment)"
        } else {
            rawRoute = "#/"
        }
        return build(origin: origin, hashRoute: rawRoute)
    }

    /// Builds a zero-secret handoff QR for a `NativeDiffViewerView` session or planner chat.
    public static func buildForDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest
    ) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        let baseHash: String
        switch request.kind {
        case .session:
            baseHash = FastPathRouteBuilder.sessionHash(
                sessionID: request.sessionId,
                hostID: request.hostId
            )
        case .plannerChat:
            baseHash = FastPathRouteBuilder.plannerChatHash(
                chatID: request.sessionId,
                hostID: request.hostId
            )
        }
        return build(profile: profile, hashRoute: baseHash)
    }

    public static func encodeURI(origin: Origin, hashRoute: String) -> String {
        var components = URLComponents()
        components.scheme = "pocketagent"
        components.host = "handoff"
        components.queryItems = [
            URLQueryItem(name: "url", value: origin.serialized),
            URLQueryItem(name: "route", value: hashRoute),
        ]
        return components.string ?? "pocketagent://handoff"
    }
}

/// Strict parser and zero-secret validator for `pocketagent://handoff?url=...&route=...` QR codes.
public enum RouteHandoffQRParser {
    public static let allowedQueryParameters: Set<String> = ["url", "route"]

    private static let forbiddenParameterNames: Set<String> = [
        "token",
        "secret",
        "auth",
        "authorization",
        "cookie",
        "cookies",
        "session",
        "sessionid",
        "session_id",
        "sid",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "password",
        "passwd",
        "pwd",
        "pass",
        "key",
        "apikey",
        "api_key",
        "access_token",
        "refresh_token",
        "bearer",
        "credential",
        "credentials",
        "devicesecret",
        "device_secret",
        "usercode",
        "user_code",
        "mastertoken",
        "master_token",
        "prompt",
        "prompts",
        "message",
        "messages",
        "text",
        "body",
        "content",
        "note",
        "transcript",
        "diff",
    ]

    public static func parse(_ url: URL) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        parse(url.absoluteString)
    }

    public static func parse(_ raw: String) -> Result<RouteHandoffQRPayload, RouteHandoffQRError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failure(.empty)
        }
        guard trimmed.count <= RouteHandoffQRBuilder.maxURILength else {
            return .failure(.tooLong)
        }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return .failure(.malformedURI)
        }

        // Reject raw embedded credentials before URLComponents can normalize.
        if let schemeSep = trimmed.range(of: "://") {
            let afterScheme = trimmed[schemeSep.upperBound...]
            let authority = afterScheme.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
            if authority.contains("@") {
                return .failure(.embeddedCredentials)
            }
        }

        guard let components = URLComponents(string: trimmed) else {
            return .failure(.malformedURI)
        }

        guard let scheme = components.scheme?.lowercased(), scheme == "pocketagent" else {
            return .failure(.invalidScheme)
        }

        if components.user != nil || components.password != nil {
            return .failure(.embeddedCredentials)
        }

        guard let host = components.host?.lowercased(), host == "handoff" else {
            return .failure(.invalidHost)
        }

        if !components.path.isEmpty && components.path != "/" {
            return .failure(.invalidHost)
        }

        if components.percentEncodedFragment != nil {
            return .failure(.fragmentNotAllowed)
        }

        guard let queryItems = components.queryItems, !queryItems.isEmpty else {
            return .failure(.missingOrigin)
        }

        var seenKeys: Set<String> = []
        var rawOriginValue: String?
        var rawRouteValue: String?

        for item in queryItems {
            let lowerKey = item.name.lowercased()
            if forbiddenParameterNames.contains(lowerKey) {
                return .failure(.secretDetected)
            }
            guard allowedQueryParameters.contains(lowerKey) else {
                return .failure(.disallowedQueryParameter(item.name))
            }
            if seenKeys.contains(lowerKey) {
                return .failure(.duplicateQueryParameter(lowerKey))
            }
            seenKeys.insert(lowerKey)

            switch lowerKey {
            case "url":
                rawOriginValue = item.value
            case "route":
                rawRouteValue = item.value
            default:
                break
            }
        }

        guard let rawOriginValue else {
            return .failure(.missingOrigin)
        }
        let trimmedOrigin = rawOriginValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedOrigin.isEmpty else {
            return .failure(.missingOrigin)
        }
        if containsForbiddenSecret(trimmedOrigin) {
            return .failure(.secretDetected)
        }

        let normalizedOrigin: String
        do {
            normalizedOrigin = try ServerURLNormalizer.normalize(trimmedOrigin)
        } catch let error as ServerURLValidationError {
            if error == .credentialsNotAllowed {
                return .failure(.embeddedCredentials)
            }
            return .failure(.invalidOrigin(error))
        } catch {
            return .failure(.invalidOrigin(.invalidURL))
        }

        guard let origin = Origin(urlString: normalizedOrigin),
              let originGuard = OriginGuard(allowedURLString: normalizedOrigin),
              let parsedOriginURL = URL(string: normalizedOrigin),
              originGuard.isAllowed(url: parsedOriginURL, isMainFrame: true) else {
            return .failure(.invalidOrigin(.invalidURL))
        }

        guard normalizedOrigin == origin.serialized else {
            return .failure(.nonOriginURL)
        }

        guard let rawRouteValue else {
            return .failure(.missingRoute)
        }

        switch validateOpaqueHashRoute(rawRouteValue) {
        case .success(let safeRoute):
            return .success(RouteHandoffQRPayload(origin: origin, hashRoute: safeRoute))
        case .failure(let error):
            return .failure(error)
        }
    }

    public static func validateOpaqueHashRoute(_ raw: String) -> Result<String, RouteHandoffQRError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failure(.missingRoute)
        }
        guard trimmed.count <= RouteHandoffQRBuilder.maxRouteLength else {
            return .failure(.tooLong)
        }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            return .failure(.invalidRoute)
        }
        guard !trimmed.contains("\\"), !trimmed.contains("..") else {
            return .failure(.invalidRoute)
        }

        if containsForbiddenSecret(trimmed) {
            return .failure(.secretDetected)
        }

        // Must be an opaque SPA hash route starting with `#/`.
        guard trimmed.hasPrefix("#/") else {
            return .failure(.invalidRoute)
        }

        guard let normalized = DeepLinkRouter.normalizeHashRoute(trimmed) else {
            return .failure(.invalidRoute)
        }

        let body = String(normalized.dropFirst(1)) // strip leading '#'
        let parts = body.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let routePath = String(parts[0])

        // Reject `/code/` or non-SPA paths and reject double-encoded or scheme-injected segments.
        let lowerPath = routePath.lowercased()
        if lowerPath == "/code"
            || lowerPath.hasPrefix("/code/")
            || lowerPath.contains("://")
            || lowerPath.contains("javascript:")
            || lowerPath.contains("data:") {
            return .failure(.invalidRoute)
        }

        // Validate every path segment against secret/token leaks.
        for segment in routePath.split(separator: "/") {
            let seg = String(segment)
            let decodedSeg = seg.removingPercentEncoding ?? seg
            if decodedSeg.contains("..") || decodedSeg.contains("\\") {
                return .failure(.invalidRoute)
            }
            if containsForbiddenSecret(decodedSeg) {
                return .failure(.secretDetected)
            }
        }

        // If a query string is present inside the hash route, strictly enforce the closed
        // non-secret allowlist (`date=today`, `tab=diff|artifacts`) and reject everything else.
        if parts.count == 2 {
            let queryString = String(parts[1])
            guard !queryString.isEmpty else {
                return .failure(.invalidRoute)
            }
            guard let queryComps = URLComponents(string: "https://route.invalid/?\(queryString)"),
                  let items = queryComps.queryItems, !items.isEmpty else {
                return .failure(.invalidRoute)
            }
            var seenRouteKeys: Set<String> = []
            for item in items {
                let key = item.name.lowercased()
                let value = (item.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if forbiddenParameterNames.contains(key) || containsForbiddenSecret(value) {
                    return .failure(.secretDetected)
                }
                guard let allowedValues = RouteHandoffQRBuilder.allowedRouteQueryKeys[key] else {
                    return .failure(.disallowedRouteQueryParameter(item.name))
                }
                if seenRouteKeys.contains(key) {
                    return .failure(.duplicateQueryParameter(key))
                }
                seenRouteKeys.insert(key)
                guard allowedValues.contains(value.lowercased()) else {
                    return .failure(.disallowedRouteQueryParameter(item.name))
                }
            }
        }

        return .success(normalized)
    }

    public static func containsForbiddenSecret(_ text: String) -> Bool {
        if QRPairingParser.containsSecretPattern(text) || ICloudSyncSchemaGuard.containsSecretPattern(text) {
            return true
        }
        let lower = text.lowercased()
        if lower.contains("authorization=")
            || lower.contains("cookie=")
            || lower.contains("token=")
            || lower.contains("secret=")
            || lower.contains("password=")
            || lower.contains("prompt=")
            || lower.contains("eyj") && text.contains(".") && text.count >= 40 {
            return true
        }
        return false
    }
}
