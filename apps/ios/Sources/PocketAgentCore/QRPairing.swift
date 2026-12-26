import Foundation

/// Validated, strictly zero-secret QR pairing payload parsed from
/// `pocketagent://pair?url=<encoded_origin>&name=<optional_label>`.
///
/// Security invariant (PA-357): QR codes NEVER carry master tokens, bearer
/// credentials, device secrets, or session cookies. Onboarding always validates
/// the origin, runs `GET /health`, requires explicit user confirmation, and
/// completes PA-224 Device Auth (`POST /api/auth/device/start` -> `poll`).
public struct QRPairingPayload: Equatable, Hashable, Sendable {
    public let normalizedURLString: String
    public let origin: Origin
    public let name: String?

    public init(normalizedURLString: String, origin: Origin, name: String? = nil) {
        self.normalizedURLString = normalizedURLString
        self.origin = origin
        self.name = name
    }
}

/// Errors returned by `QRPairingParser` when rejecting malformed, off-scheme,
/// or secret-bearing QR payloads.
public enum QRPairingError: Error, Equatable, LocalizedError, Sendable {
    case empty
    case tooLong
    case malformedURI
    case invalidScheme
    case invalidHost
    case embeddedCredentials
    case fragmentNotAllowed
    case missingURL
    case duplicateQueryParameter(String)
    case disallowedQueryParameter(String)
    case secretDetected
    case invalidURL(ServerURLValidationError)
    case nonOriginURL

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "QR code is empty."
        case .tooLong:
            return "QR code payload is too long."
        case .malformedURI:
            return "QR code is not a valid PocketAgent pairing link."
        case .invalidScheme:
            return "QR code must use the pocketagent:// scheme."
        case .invalidHost:
            return "QR code must be a pocketagent://pair link."
        case .embeddedCredentials:
            return "Rejected QR code containing embedded credentials."
        case .fragmentNotAllowed:
            return "Rejected QR code containing a URL fragment."
        case .missingURL:
            return "QR code is missing the server URL."
        case .duplicateQueryParameter(let key):
            return "QR code contains duplicate \"\(key)\" parameter."
        case .disallowedQueryParameter(let key):
            return "Rejected QR code with unsupported parameter \"\(key)\"."
        case .secretDetected:
            return "Rejected QR code because PocketAgent pairing QR codes never carry tokens, cookies, or secrets."
        case .invalidURL(let error):
            return error.errorDescription ?? "QR code contains an invalid server URL."
        case .nonOriginURL:
            return "QR code server URL must be a base http:// or https:// origin with no path."
        }
    }
}

/// Strict parser and validator for zero-secret `pocketagent://pair` QR codes.
public enum QRPairingParser {
    public static let maxURILength = 2048
    public static let maxNameCodePoints = 64

    public static let allowedQueryParameters: Set<String> = ["url", "name"]

    private static let secretQueryParameterNames: Set<String> = [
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
    ]

    private static let credentialPrefixes: [String] = [
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
    ]

    public static func parse(_ url: URL) -> Result<QRPairingPayload, QRPairingError> {
        parse(url.absoluteString)
    }

    public static func parse(_ raw: String) -> Result<QRPairingPayload, QRPairingError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failure(.empty)
        }
        guard trimmed.count <= maxURILength else {
            return .failure(.tooLong)
        }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return .failure(.malformedURI)
        }

        // Check raw authority for embedded credentials before URLComponents can normalize.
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

        guard let host = components.host?.lowercased(), host == "pair" else {
            return .failure(.invalidHost)
        }

        if !components.path.isEmpty && components.path != "/" {
            return .failure(.invalidHost)
        }

        if components.percentEncodedFragment != nil {
            return .failure(.fragmentNotAllowed)
        }

        guard let queryItems = components.queryItems, !queryItems.isEmpty else {
            return .failure(.missingURL)
        }

        var seenKeys: Set<String> = []
        var rawURLValue: String?
        var rawNameValue: String?

        for item in queryItems {
            let lowerKey = item.name.lowercased()
            if secretQueryParameterNames.contains(lowerKey) {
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
                rawURLValue = item.value
            case "name":
                rawNameValue = item.value
            default:
                break
            }
        }

        guard let rawURLValue else {
            return .failure(.missingURL)
        }
        let trimmedURL = rawURLValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedURL.isEmpty else {
            return .failure(.missingURL)
        }
        if containsSecretPattern(trimmedURL) {
            return .failure(.secretDetected)
        }

        let normalized: String
        do {
            normalized = try ServerURLNormalizer.normalize(trimmedURL)
        } catch let error as ServerURLValidationError {
            if error == .credentialsNotAllowed {
                return .failure(.embeddedCredentials)
            }
            return .failure(.invalidURL(error))
        } catch {
            return .failure(.invalidURL(.invalidURL))
        }

        guard let origin = Origin(urlString: normalized),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let parsedURL = URL(string: normalized),
              originGuard.isAllowed(url: parsedURL, isMainFrame: true) else {
            return .failure(.invalidURL(.invalidURL))
        }

        // Enforce that `url` is strictly an origin (no sub-path, query, or fragment).
        guard normalized == origin.serialized else {
            return .failure(.nonOriginURL)
        }

        let safeName: String?
        if let rawNameValue {
            switch sanitizeLabel(rawNameValue) {
            case .success(let cleaned):
                safeName = cleaned
            case .failure(let error):
                return .failure(error)
            }
        } else {
            safeName = nil
        }

        return .success(QRPairingPayload(
            normalizedURLString: normalized,
            origin: origin,
            name: safeName
        ))
    }

    public static func containsSecretPattern(_ text: String) -> Bool {
        let lower = text.lowercased()
        if lower.contains("-----begin ")
            || lower.contains("bearer ")
            || lower.contains("pocketagent_sid=")
            || lower.contains("pocketagent_hub_sid=")
            || lower.contains("set-cookie")
            || lower.contains("cookie:") {
            return true
        }
        let separators = CharacterSet(charactersIn: " \t\r\n=:\"'()?&;/#")
        for token in text.components(separatedBy: separators) where !token.isEmpty {
            let tLower = token.lowercased()
            for prefix in credentialPrefixes {
                if tLower.hasPrefix(prefix) && token.count >= 12 {
                    return true
                }
            }
            if (tLower.hasPrefix("sk-") || tLower.hasPrefix("ghp_") || tLower.hasPrefix("xoxb-"))
                && token.count >= 20 {
                return true
            }
        }
        return false
    }

    public static func sanitizeLabel(_ raw: String) -> Result<String?, QRPairingError> {
        if containsSecretPattern(raw) {
            return .failure(.secretDetected)
        }
        var scalars = String.UnicodeScalarView()
        var count = 0
        var lastWasSpace = true
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" {
                continue
            }
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastWasSpace && count < maxNameCodePoints {
                    scalars.append(" ")
                    count += 1
                    lastWasSpace = true
                }
                continue
            }
            if count >= maxNameCodePoints {
                break
            }
            scalars.append(scalar)
            count += 1
            lastWasSpace = false
        }
        let cleaned = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty {
            return .success(nil)
        }
        if containsSecretPattern(cleaned) {
            return .failure(.secretDetected)
        }
        return .success(cleaned)
    }
}

// MARK: - PA-224 Device Auth Wire Contracts & Cookie Extraction

/// Mirrors `DeviceAuthStartResponse` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthStartResponseDTO: Codable, Equatable, Sendable {
    public let userCode: String
    public let deviceSecret: String
    public let expiresAt: Int64
    public let pollIntervalMs: Int

    public init(userCode: String, deviceSecret: String, expiresAt: Int64, pollIntervalMs: Int) {
        self.userCode = userCode
        self.deviceSecret = deviceSecret
        self.expiresAt = expiresAt
        self.pollIntervalMs = pollIntervalMs
    }
}

/// Mirrors `DeviceAuthPollResponse` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthPollResponseDTO: Codable, Equatable, Sendable {
    public let status: String
    public let ok: Bool?
    public let expiresAt: Int64?

    public init(status: String, ok: Bool? = nil, expiresAt: Int64? = nil) {
        self.status = status
        self.ok = ok
        self.expiresAt = expiresAt
    }
}

/// Sendable representation of an `HttpOnly` session cookie issued by
/// `POST /api/auth/device/poll` for injection into `WKWebsiteDataStore.default()`.
public struct DeviceAuthSessionCookie: Equatable, Hashable, Sendable {
    public let name: String
    public let value: String
    public let domain: String
    public let path: String
    public let isSecure: Bool
    public let isHTTPOnly: Bool
    public let sameSitePolicy: String?
    public let expiresDate: Date?

    public init(
        name: String,
        value: String,
        domain: String,
        path: String,
        isSecure: Bool,
        isHTTPOnly: Bool,
        sameSitePolicy: String? = nil,
        expiresDate: Date? = nil
    ) {
        self.name = name
        self.value = value
        self.domain = domain
        self.path = path
        self.isSecure = isSecure
        self.isHTTPOnly = isHTTPOnly
        self.sameSitePolicy = sameSitePolicy
        self.expiresDate = expiresDate
    }

    public func makeHTTPCookie() -> HTTPCookie? {
        var props: [HTTPCookiePropertyKey: Any] = [
            .name: name,
            .value: value,
            .domain: domain,
            .path: path,
            .version: 0,
        ]
        if isSecure {
            props[.secure] = "TRUE"
        }
        if isHTTPOnly {
            props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE"
        }
        if let sameSitePolicy, !sameSitePolicy.isEmpty {
            props[.sameSitePolicy] = sameSitePolicy
        }
        if let expiresDate {
            props[.expires] = expiresDate
        }
        return HTTPCookie(properties: props)
    }
}

/// Extracts strictly same-origin PocketAgent session cookies (`pocketagent_sid`
/// or `pocketagent_hub_sid`) from a PA-224 poll response's `Set-Cookie` headers.
public enum DeviceAuthCookieExtractor {
    public struct ExtractionResult: Equatable, Sendable {
        public let cookies: [DeviceAuthSessionCookie]
        public let secureCookieOverPlainHTTP: Bool

        public init(cookies: [DeviceAuthSessionCookie], secureCookieOverPlainHTTP: Bool) {
            self.cookies = cookies
            self.secureCookieOverPlainHTTP = secureCookieOverPlainHTTP
        }
    }

    public static func extract(
        from response: HTTPURLResponse,
        for requestURL: URL,
        originGuard: OriginGuard
    ) -> ExtractionResult {
        guard originGuard.isSameOriginNavigation(url: requestURL) else {
            return ExtractionResult(cookies: [], secureCookieOverPlainHTTP: false)
        }

        var stringHeaders: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            if let k = key as? String, let v = value as? String {
                let normalizedKey = k.lowercased() == "set-cookie" ? "Set-Cookie" : k
                if let existing = stringHeaders[normalizedKey], normalizedKey == "Set-Cookie" {
                    stringHeaders[normalizedKey] = "\(existing), \(v)"
                } else {
                    stringHeaders[normalizedKey] = v
                }
            }
        }

        let parsed = HTTPCookie.cookies(withResponseHeaderFields: stringHeaders, for: requestURL)
        let expectedHost = originGuard.allowedOrigin.host.lowercased()
        let isPlainHTTP = originGuard.allowedOrigin.scheme == "http"

        var extracted: [DeviceAuthSessionCookie] = []
        var sawSecureOverHTTP = false

        for cookie in parsed {
            guard NativePushConfig.sessionCookieNames.contains(cookie.name),
                  !cookie.value.isEmpty else {
                continue
            }
            let normalizedDomain = cookie.domain
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
                .trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard normalizedDomain == expectedHost else {
                continue
            }
            if isPlainHTTP && cookie.isSecure {
                sawSecureOverHTTP = true
            }
            extracted.append(DeviceAuthSessionCookie(
                name: cookie.name,
                value: cookie.value,
                domain: expectedHost,
                path: cookie.path.isEmpty ? "/" : cookie.path,
                isSecure: cookie.isSecure,
                isHTTPOnly: cookie.isHTTPOnly,
                sameSitePolicy: cookie.sameSitePolicy?.rawValue,
                expiresDate: cookie.expiresDate
            ))
        }

        return ExtractionResult(
            cookies: extracted,
            secureCookieOverPlainHTTP: sawSecureOverHTTP
        )
    }
}

public enum DeviceAuthPollOutcome: Equatable, Sendable {
    case pending(expiresAtMs: Int64)
    case approved(
        expiresAtMs: Int64,
        cookies: [DeviceAuthSessionCookie],
        secureCookieOverPlainHTTP: Bool
    )
    case denied
    case expired
}

public enum DeviceAuthClientError: Error, Equatable, LocalizedError, Sendable {
    case invalidOrigin
    case crossOriginRedirectRefused
    case tooManyPending
    case rateLimited
    case forbiddenOrigin
    case serverError(statusCode: Int, message: String)
    case invalidResponse
    case networkUnavailable(String)

    public var errorDescription: String? {
        switch self {
        case .invalidOrigin:
            return "The server URL is invalid."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect during device sign-in."
        case .tooManyPending:
            return "Too many pending device sign-in requests on this server. Wait a few minutes and try again."
        case .rateLimited:
            return "Too many sign-in attempts. Wait a minute and try again."
        case .forbiddenOrigin:
            return "The server rejected this origin for device sign-in."
        case .serverError(let status, let message):
            return message.isEmpty ? "Server returned HTTP \(status)." : message
        case .invalidResponse:
            return "Server returned an unexpected device sign-in response."
        case .networkUnavailable(let message):
            return message.isEmpty ? "Could not reach the server." : message
        }
    }
}

/// Pure request builders for PA-224 Device Auth (`POST /api/auth/device/start` & `/poll`).
///
/// Omits `Origin` (matching `isOriginAllowed`'s native-client contract) and disables
/// automatic `HTTPCookieStorage` so extracted `Set-Cookie` values are strictly checked
/// against `OriginGuard` before injecting into `WKWebsiteDataStore.default()`.
public enum DeviceAuthRequestBuilder {
    public static func startRequest(
        baseURLString: String,
        userAgent: String? = nil
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)/api/auth/device/start") else {
            return nil
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let userAgent, !userAgent.isEmpty {
            request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        }
        request.httpBody = Data("{}".utf8)
        return request
    }

    public static func pollRequest(
        baseURLString: String,
        deviceSecret: String,
        userAgent: String? = nil
    ) -> URLRequest? {
        struct PollBody: Encodable {
            let deviceSecret: String
        }
        guard !deviceSecret.isEmpty,
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)/api/auth/device/poll"),
              let body = try? JSONEncoder().encode(PollBody(deviceSecret: deviceSecret)) else {
            return nil
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let userAgent, !userAgent.isEmpty {
            request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        }
        request.httpBody = body
        return request
    }
}

/// Foundation-only PA-224 Device Auth client enforcing `OriginGuard` and
/// `SameOriginRedirectDelegate` on both `start` and `poll`.
public struct DeviceAuthClient: Sendable {
    private let transport: HeadlessHTTPTransport

    public init(transport: HeadlessHTTPTransport = URLSessionHeadlessTransport()) {
        self.transport = transport
    }

    public func start(
        baseURLString: String,
        userAgent: String? = nil
    ) async throws -> DeviceAuthStartResponseDTO {
        guard let originGuard = OriginGuard(allowedURLString: baseURLString),
              let request = DeviceAuthRequestBuilder.startRequest(
                  baseURLString: baseURLString,
                  userAgent: userAgent
              ) else {
            throw DeviceAuthClientError.invalidOrigin
        }

        let (data, http) = try await perform(request: request, originGuard: originGuard)
        try validateHTTPStatus(http.statusCode, data: data)

        guard let dto = try? JSONDecoder().decode(DeviceAuthStartResponseDTO.self, from: data),
              !dto.userCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !dto.deviceSecret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              dto.pollIntervalMs > 0 else {
            throw DeviceAuthClientError.invalidResponse
        }
        return dto
    }

    public func poll(
        baseURLString: String,
        deviceSecret: String,
        userAgent: String? = nil
    ) async throws -> DeviceAuthPollOutcome {
        guard let originGuard = OriginGuard(allowedURLString: baseURLString),
              let request = DeviceAuthRequestBuilder.pollRequest(
                  baseURLString: baseURLString,
                  deviceSecret: deviceSecret,
                  userAgent: userAgent
              ),
              let pollURL = request.url else {
            throw DeviceAuthClientError.invalidOrigin
        }

        let (data, http) = try await perform(request: request, originGuard: originGuard)
        try validateHTTPStatus(http.statusCode, data: data)

        guard let dto = try? JSONDecoder().decode(DeviceAuthPollResponseDTO.self, from: data) else {
            throw DeviceAuthClientError.invalidResponse
        }

        switch dto.status {
        case "pending":
            guard let expiresAt = dto.expiresAt else {
                throw DeviceAuthClientError.invalidResponse
            }
            return .pending(expiresAtMs: expiresAt)

        case "approved":
            guard dto.ok == true, let expiresAt = dto.expiresAt else {
                throw DeviceAuthClientError.invalidResponse
            }
            let extracted = DeviceAuthCookieExtractor.extract(
                from: http,
                for: pollURL,
                originGuard: originGuard
            )
            return .approved(
                expiresAtMs: expiresAt,
                cookies: extracted.cookies,
                secureCookieOverPlainHTTP: extracted.secureCookieOverPlainHTTP
            )

        case "denied":
            return .denied

        case "expired":
            return .expired

        default:
            throw DeviceAuthClientError.invalidResponse
        }
    }

    private func perform(
        request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch let error as HeadlessClientError {
            switch error {
            case .crossOriginRedirectRefused:
                throw DeviceAuthClientError.crossOriginRedirectRefused
            default:
                throw DeviceAuthClientError.networkUnavailable(error.localizedDescription)
            }
        } catch {
            throw DeviceAuthClientError.networkUnavailable(error.localizedDescription)
        }
    }

    private func validateHTTPStatus(_ statusCode: Int, data: Data) throws {
        guard (200...299).contains(statusCode) else {
            let parsed = parseErrorEnvelope(data)
            if statusCode == 429 {
                if parsed.code == "too_many_pending" {
                    throw DeviceAuthClientError.tooManyPending
                }
                throw DeviceAuthClientError.rateLimited
            }
            if statusCode == 403 && parsed.code == "forbidden_origin" {
                throw DeviceAuthClientError.forbiddenOrigin
            }
            throw DeviceAuthClientError.serverError(
                statusCode: statusCode,
                message: parsed.message ?? "Device sign-in failed (HTTP \(statusCode))."
            )
        }
    }

    private func parseErrorEnvelope(_ data: Data) -> (code: String?, message: String?) {
        struct Envelope: Decodable {
            struct Body: Decodable {
                let code: String?
                let message: String?
            }
            let error: Body?
        }
        let decoded = try? JSONDecoder().decode(Envelope.self, from: data)
        return (decoded?.error?.code, decoded?.error?.message)
    }
}

// MARK: - PA-224 QR Pairing State Machine (Pure, Deterministic, Foundation-only)

/// Explicit phase of zero-secret QR onboarding + PA-224 Device Auth.
public enum DeviceAuthPairingState: Equatable, Sendable {
    case idle
    case probing(QRPairingPayload)
    /// Explicit user confirmation gate: server has been probed via `GET /health`
    /// but is NOT saved and device auth is NOT started until the user confirms.
    case awaitingConfirmation(payload: QRPairingPayload, probe: HealthProbeSuccess)
    case probeFailed(payload: QRPairingPayload, failure: HealthProbeFailure)
    case startingAuth(payload: QRPairingPayload)
    case waitingForApproval(
        payload: QRPairingPayload,
        userCode: String,
        deviceSecret: String,
        expiresAtMs: Int64,
        pollIntervalMs: Int
    )
    case approved(
        payload: QRPairingPayload,
        cookies: [DeviceAuthSessionCookie],
        expiresAtMs: Int64
    )
    case denied(payload: QRPairingPayload)
    case expired(payload: QRPairingPayload)
    case failed(payload: QRPairingPayload?, message: String, canRetry: Bool)

    public var payload: QRPairingPayload? {
        switch self {
        case .idle:
            return nil
        case .probing(let payload),
             .awaitingConfirmation(let payload, _),
             .probeFailed(let payload, _),
             .startingAuth(let payload),
             .waitingForApproval(let payload, _, _, _, _),
             .approved(let payload, _, _),
             .denied(let payload),
             .expired(let payload):
            return payload
        case .failed(let payload, _, _):
            return payload
        }
    }

    public var activeDeviceSecret: String? {
        if case .waitingForApproval(_, _, let secret, _, _) = self {
            return secret
        }
        return nil
    }

    /// True ONLY once PA-224 Device Auth has been approved with valid same-origin
    /// session cookies. Prevents saving or selecting a `ServerProfile` prematurely
    /// (which on fresh install would unmount onboarding and cancel device auth,
    /// or leave a half-saved profile on cancel/denial/expiry).
    public var shouldCommitProfile: Bool {
        if case .approved = self {
            return true
        }
        return false
    }
}

/// Confirmed QR pairing target held strictly in view-local memory while PA-224
/// Device Auth is in progress, so `ServerStore` is not mutated until approval
/// succeeds (or the user explicitly chooses manual sign-in).
public struct PendingQRPairingTarget: Equatable, Sendable {
    public let payload: QRPairingPayload
    public let probe: HealthProbeSuccess
    public let displayName: String

    public init(
        payload: QRPairingPayload,
        probe: HealthProbeSuccess,
        displayName: String
    ) {
        self.payload = payload
        self.probe = probe
        self.displayName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var resolvedNameForNewProfile: String {
        if !displayName.isEmpty {
            return displayName
        }
        return payload.name ?? ""
    }
}

/// Commits a confirmed `PendingQRPairingTarget` into `ServerStore` (updating an
/// existing profile with the same origin URL or adding a new profile) and selects it.
@MainActor
public enum QRPairingProfileCommitter {
    public static func commit(
        target: PendingQRPairingTarget,
        into store: ServerStore
    ) throws -> ServerProfile {
        if let existing = store.profile(matchingURL: target.payload.normalizedURLString) {
            let updated = try store.update(
                id: existing.id,
                name: target.displayName.isEmpty ? existing.name : target.displayName,
                urlString: target.payload.normalizedURLString,
                kind: target.probe.kind == .unknown ? existing.kind : target.probe.kind,
                lastVersion: target.probe.version
            )
            store.select(id: updated.id)
            return updated
        }
        return try store.add(
            name: target.resolvedNameForNewProfile,
            urlString: target.payload.normalizedURLString,
            kind: target.probe.kind,
            lastVersion: target.probe.version,
            select: true
        )
    }
}

/// Pure Foundation state machine governing QR scan -> `/health` probe ->
/// explicit user confirmation -> PA-224 `start` -> `poll` -> cookie handoff.
///
/// Security invariants:
/// - Never saves a server or calls `/api/auth/device/start` before explicit user confirmation.
/// - Never decays a timeout or expiry into `.approved`.
/// - Keeps `deviceSecret` strictly in memory and wipes it on every terminal transition or reset.
/// - Refuses `.approved` when no matching same-origin session cookie was issued (or when a
///   `Secure` cookie was returned over plain HTTP, surfacing clear `POCKETAGENT_COOKIE_SECURE` guidance).
public struct DeviceAuthPairingStateMachine: Equatable, Sendable {
    public static let minPollIntervalMs = 500
    public static let maxPollIntervalMs = 15_000

    public private(set) var state: DeviceAuthPairingState = .idle

    public init(state: DeviceAuthPairingState = .idle) {
        self.state = state
    }

    public mutating func receiveScannedPayload(_ payload: QRPairingPayload) {
        state = .probing(payload)
    }

    public mutating func receiveProbeSuccess(_ probe: HealthProbeSuccess) {
        guard case .probing(let payload) = state else { return }
        // Require the probed URL to match the scanned origin exactly.
        guard probe.normalizedURLString == payload.normalizedURLString else {
            state = .failed(
                payload: payload,
                message: "Health probe resolved to a different origin.",
                canRetry: true
            )
            return
        }
        state = .awaitingConfirmation(payload: payload, probe: probe)
    }

    public mutating func receiveProbeFailure(_ failure: HealthProbeFailure) {
        guard case .probing(let payload) = state else { return }
        state = .probeFailed(payload: payload, failure: failure)
    }

    /// Explicit human confirmation gate: only transitions from `.awaitingConfirmation`
    /// (or retry from `.denied`/`.expired`/`.failed` for an already-confirmed payload).
    @discardableResult
    public mutating func confirmAndStartAuth(explicitUserConfirmation: Bool) -> QRPairingPayload? {
        guard explicitUserConfirmation else { return nil }
        switch state {
        case .awaitingConfirmation(let payload, _):
            state = .startingAuth(payload: payload)
            return payload
        case .denied(let payload), .expired(let payload):
            state = .startingAuth(payload: payload)
            return payload
        case .failed(let payload?, _, true):
            state = .startingAuth(payload: payload)
            return payload
        default:
            return nil
        }
    }

    public mutating func receiveStartSuccess(
        _ response: DeviceAuthStartResponseDTO,
        nowMs: Int64
    ) {
        guard case .startingAuth(let payload) = state else { return }
        let code = response.userCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret = response.deviceSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty, !secret.isEmpty else {
            state = .failed(
                payload: payload,
                message: "Server returned an incomplete device sign-in code.",
                canRetry: true
            )
            return
        }
        guard response.expiresAt > nowMs else {
            state = .expired(payload: payload)
            return
        }
        let clampedInterval = min(
            max(response.pollIntervalMs, Self.minPollIntervalMs),
            Self.maxPollIntervalMs
        )
        state = .waitingForApproval(
            payload: payload,
            userCode: code,
            deviceSecret: secret,
            expiresAtMs: response.expiresAt,
            pollIntervalMs: clampedInterval
        )
    }

    public mutating func receiveStartFailure(_ error: Error) {
        guard case .startingAuth(let payload) = state else { return }
        state = .failed(
            payload: payload,
            message: error.localizedDescription,
            canRetry: true
        )
    }

    public mutating func receivePollOutcome(
        _ outcome: DeviceAuthPollOutcome,
        nowMs: Int64
    ) {
        guard case .waitingForApproval(
            let payload,
            let userCode,
            let deviceSecret,
            let currentExpiresAtMs,
            let pollIntervalMs
        ) = state else {
            return
        }

        switch outcome {
        case .pending(let serverExpiresAtMs):
            let effectiveExpiry = min(currentExpiresAtMs, serverExpiresAtMs)
            if nowMs >= effectiveExpiry {
                state = .expired(payload: payload)
            } else {
                state = .waitingForApproval(
                    payload: payload,
                    userCode: userCode,
                    deviceSecret: deviceSecret,
                    expiresAtMs: effectiveExpiry,
                    pollIntervalMs: pollIntervalMs
                )
            }

        case .approved(let expiresAtMs, let cookies, let secureCookieOverPlainHTTP):
            if secureCookieOverPlainHTTP {
                state = .failed(
                    payload: payload,
                    message: "Approved, but the server set a Secure session cookie over plain HTTP. Set POCKETAGENT_COOKIE_SECURE=false on the server or connect via HTTPS.",
                    canRetry: false
                )
                return
            }
            guard !cookies.isEmpty else {
                state = .failed(
                    payload: payload,
                    message: "Approved, but no valid session cookie was received for \(payload.origin.serialized).",
                    canRetry: true
                )
                return
            }
            // Wipes `deviceSecret` on transition to `.approved`.
            state = .approved(payload: payload, cookies: cookies, expiresAtMs: expiresAtMs)

        case .denied:
            // Wipes `deviceSecret` on transition to `.denied`.
            state = .denied(payload: payload)

        case .expired:
            // Wipes `deviceSecret` on transition to `.expired`.
            state = .expired(payload: payload)
        }
    }

    public mutating func checkLocalExpiry(nowMs: Int64) {
        guard case .waitingForApproval(let payload, _, _, let expiresAtMs, _) = state else {
            return
        }
        if nowMs >= expiresAtMs {
            // Expiry NEVER decays into approval.
            state = .expired(payload: payload)
        }
    }

    public mutating func receivePollFailure(_ error: Error) {
        guard case .waitingForApproval(let payload, _, _, _, _) = state else { return }
        if let clientError = error as? DeviceAuthClientError {
            switch clientError {
            case .crossOriginRedirectRefused, .forbiddenOrigin, .invalidOrigin:
                state = .failed(payload: payload, message: clientError.localizedDescription, canRetry: false)
                return
            case .rateLimited, .networkUnavailable, .serverError, .invalidResponse, .tooManyPending:
                // Transient poll failure leaves waiting state intact so next poll retries.
                return
            }
        }
    }

    public mutating func reset() {
        state = .idle
    }
}
