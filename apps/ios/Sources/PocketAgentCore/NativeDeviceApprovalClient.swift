import Combine
import Foundation

// MARK: - PA-224 Native Pending Device Approval & Active Sessions (PA-403)
//
// Strictly Foundation-only (shared by iOS 17+ `PocketAgentCore` and macOS 14+
// `PocketAgentCoreMac`), memory-only, and compliant with every PA-224 invariant:
// - Never auto-approves; no timeout ever decays into approval.
// - Every approve/deny/revoke decision requires BOTH an explicit human action AND
//   a fresh biometric/device-owner confirmation (`LAContext`), gated via
//   `DeviceApprovalConfirmationGate`.
// - All requests target the root server origin (`/api/auth/device/*`,
//   `/api/auth/sessions*`) — NEVER proxied under `/h/<hostId>/`.
// - The `XXXX-XXXX` user code is sent ONLY in the JSON request body — NEVER in
//   a URL path or query parameter, and never logged.
// - All in-memory state is wiped immediately on App Lock, logout, server switch,
//   or server deletion.

// MARK: - Code Formatting, User-Agent Labeling & Countdown Helpers

public enum DeviceApprovalCodeFormatter {
    public static let codeCharacterCount = 8

    /// Formats user-typed or pasted input into canonical `XXXX-XXXX` (max 8
    /// uppercase ASCII alphanumerics), discarding spaces, dashes, and noise.
    public static func format(_ raw: String) -> String {
        let cleaned = stripNonAlphanumerics(raw)
        if cleaned.count <= 4 {
            return cleaned
        }
        let prefix = cleaned.prefix(4)
        let suffix = cleaned.dropFirst(4)
        return "\(prefix)-\(suffix)"
    }

    /// Strips everything outside ASCII `A-Z` / `0-9`, uppercased, capped to 8 chars.
    public static func stripNonAlphanumerics(_ raw: String) -> String {
        var out = ""
        out.reserveCapacity(codeCharacterCount)
        for scalar in raw.uppercased().unicodeScalars {
            guard out.count < codeCharacterCount else { break }
            let v = scalar.value
            if (v >= 65 && v <= 90) || (v >= 48 && v <= 57) {
                out.unicodeScalars.append(scalar)
            }
        }
        return out
    }

    /// True when the input contains all 8 code characters (`XXXX-XXXX`).
    public static func isComplete(_ raw: String) -> Bool {
        stripNonAlphanumerics(raw).count == codeCharacterCount
    }

    /// True when the input is at least 4 characters (matches server/web lookup threshold).
    public static func isLookupReady(_ raw: String) -> Bool {
        stripNonAlphanumerics(raw).count >= 4
    }
}

public enum DeviceApprovalUserAgentParser {
    /// Human-readable device + client summary derived from a `User-Agent` header.
    /// Mirrors `formatUserAgentSummary` in `apps/web/src/agent/device-auth.ts`
    /// while also recognizing native `PocketAgent` iOS/iPadOS/macOS clients.
    public static func summarize(_ userAgent: String?) -> String {
        guard let raw = userAgent?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return "Unknown device"
        }

        let client: String
        if raw.localizedCaseInsensitiveContains("PocketAgentMac") {
            client = "PocketAgent Mac"
        } else if raw.localizedCaseInsensitiveContains("PocketAgent") {
            client = "PocketAgent App"
        } else if raw.contains("Edg/") {
            client = "Edge"
        } else if raw.contains("OPR/") || raw.contains("Opera") {
            client = "Opera"
        } else if raw.contains("Firefox/") {
            client = "Firefox"
        } else if raw.contains("CriOS/") || raw.contains("Chrome/") {
            client = "Chrome"
        } else if raw.contains("Safari/") {
            client = "Safari"
        } else if raw.localizedCaseInsensitiveContains("curl/") {
            client = "curl"
        } else {
            client = "Browser"
        }

        let platform: String?
        if raw.contains("iPhone") {
            platform = "iPhone"
        } else if raw.contains("iPad") {
            platform = "iPad"
        } else if raw.contains("Android") {
            platform = "Android"
        } else if raw.contains("Macintosh") || raw.contains("Mac OS X") || raw.contains("macOS") {
            platform = "macOS"
        } else if raw.contains("Windows") {
            platform = "Windows"
        } else if raw.contains("Linux") {
            platform = "Linux"
        } else {
            platform = nil
        }

        if let platform {
            if client == "PocketAgent Mac" && platform == "macOS" {
                return client
            }
            return "\(client) on \(platform)"
        }
        return client
    }
}

public enum DeviceApprovalCountdown {
    /// Formats remaining TTL until `expiresAtMs` as `M:SS`, or `"Expired"` once reached.
    public static func formatRemaining(expiresAtMs: Int64, nowMs: Int64) -> String {
        let diffMs = expiresAtMs - nowMs
        guard diffMs > 0 else { return "Expired" }
        let totalSec = Int((diffMs + 999) / 1000)
        let mins = totalSec / 60
        let secs = totalSec % 60
        return String(format: "%d:%02d", mins, secs)
    }

    public static func isExpired(expiresAtMs: Int64, nowMs: Int64) -> Bool {
        expiresAtMs <= nowMs
    }
}

// MARK: - Wire DTOs (Strictly Non-Secret)

/// Mirrors `DeviceAuthPendingInfo` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthPendingRequestDTO: Codable, Equatable, Hashable, Sendable {
    public let userCode: String
    public let userAgent: String?
    public let ip: String
    public let createdAt: Int64
    public let expiresAt: Int64

    public init(
        userCode: String,
        userAgent: String?,
        ip: String,
        createdAt: Int64,
        expiresAt: Int64
    ) {
        self.userCode = userCode
        self.userAgent = userAgent
        self.ip = ip
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public var deviceLabel: String {
        DeviceApprovalUserAgentParser.summarize(userAgent)
    }

    public func isExpired(at nowMs: Int64) -> Bool {
        DeviceApprovalCountdown.isExpired(expiresAtMs: expiresAt, nowMs: nowMs)
    }

    public func remainingText(at nowMs: Int64) -> String {
        DeviceApprovalCountdown.formatRemaining(expiresAtMs: expiresAt, nowMs: nowMs)
    }
}

/// Mirrors `DeviceAuthLookupResponse` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthLookupResponseDTO: Codable, Equatable, Sendable {
    public let request: DeviceAuthPendingRequestDTO

    public init(request: DeviceAuthPendingRequestDTO) {
        self.request = request
    }
}

/// Mirrors `DeviceAuthApproveResponse` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthApproveResponseDTO: Codable, Equatable, Sendable {
    public let ok: Bool
    public let userAgent: String?
    public let ip: String
    public let createdAt: Int64
    public let expiresAt: Int64

    public init(
        ok: Bool,
        userAgent: String?,
        ip: String,
        createdAt: Int64,
        expiresAt: Int64
    ) {
        self.ok = ok
        self.userAgent = userAgent
        self.ip = ip
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public var deviceLabel: String {
        DeviceApprovalUserAgentParser.summarize(userAgent)
    }
}

/// Mirrors `DeviceAuthDenyResponse` in `packages/protocol/src/device-auth.ts`.
public struct DeviceAuthDenyResponseDTO: Codable, Equatable, Sendable {
    public let ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}

/// Mirrors `AuthSessionSummary` in `packages/protocol/src/device-auth.ts`.
/// Uses non-reversible SHA-256 derived public `id` & `idPrefix`; never holds raw cookies.
public struct AuthSessionSummaryDTO: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let idPrefix: String
    public let userAgent: String?
    public let createdAt: Int64
    public let lastSeenAt: Int64
    public let expiresAt: Int64
    public let current: Bool

    public init(
        id: String,
        idPrefix: String,
        userAgent: String?,
        createdAt: Int64,
        lastSeenAt: Int64,
        expiresAt: Int64,
        current: Bool
    ) {
        self.id = id
        self.idPrefix = idPrefix
        self.userAgent = userAgent
        self.createdAt = createdAt
        self.lastSeenAt = lastSeenAt
        self.expiresAt = expiresAt
        self.current = current
    }

    public var deviceLabel: String {
        DeviceApprovalUserAgentParser.summarize(userAgent)
    }
}

/// Mirrors `AuthSessionListResponse` in `packages/protocol/src/device-auth.ts`.
public struct AuthSessionListResponseDTO: Codable, Equatable, Sendable {
    public let sessions: [AuthSessionSummaryDTO]

    public init(sessions: [AuthSessionSummaryDTO]) {
        self.sessions = sessions
    }
}

/// Mirrors `RevokeAuthSessionResponse` in `packages/protocol/src/device-auth.ts`.
public struct RevokeAuthSessionResponseDTO: Codable, Equatable, Sendable {
    public let ok: Bool
    public let revokedCurrent: Bool

    public init(ok: Bool, revokedCurrent: Bool) {
        self.ok = ok
        self.revokedCurrent = revokedCurrent
    }
}

// MARK: - Explicit Human + Biometric Confirmation Gate (PA-224 Invariant)

public enum DeviceApprovalDecision: String, Equatable, Hashable, Sendable {
    case approve
    case deny
}

public enum NativeDeviceApprovalError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case signedOut
    case cookieSessionRequired
    case invalidCodeFormat
    case invalidOrExpiredCode(String)
    case expiredRequest
    case explicitHumanConfirmationRequired
    case biometricConfirmationRequired
    case rateLimited
    case crossOriginRedirectRefused
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to review or approve device sign-in requests."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .signedOut:
            return "Sign in to this server before approving another device."
        case .cookieSessionRequired:
            return "Device approval requires an active browser cookie session on this server."
        case .invalidCodeFormat:
            return "Enter the 8-character XXXX-XXXX verification code shown on the other device."
        case .invalidOrExpiredCode(let msg):
            return msg.isEmpty ? "Invalid or expired device code." : msg
        case .expiredRequest:
            return "This device sign-in code has expired. Start a fresh request on the other device."
        case .explicitHumanConfirmationRequired:
            return "Explicit human confirmation is required before approving or denying a device."
        case .biometricConfirmationRequired:
            return "Biometric or device passcode confirmation is required before completing this action."
        case .rateLimited:
            return "Too many attempts. Wait a minute and try again."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Could not reach your PocketAgent server." : msg
        case .decodingError(let msg):
            return msg.isEmpty ? "Unexpected server response format." : msg
        }
    }
}

/// Proof token that BOTH explicit human action AND fresh biometric/device-owner
/// verification (`LAContext`) succeeded for a specific non-expired PA-224 request.
///
/// Initializer is `internal` so callers MUST obtain tokens exclusively through
/// `DeviceApprovalConfirmationGate.verify(...)`.
public struct DeviceApprovalConfirmationToken: Equatable, Sendable {
    public let userCode: String
    public let decision: DeviceApprovalDecision
    public let verifiedAtMs: Int64

    internal init(userCode: String, decision: DeviceApprovalDecision, verifiedAtMs: Int64) {
        self.userCode = userCode
        self.decision = decision
        self.verifiedAtMs = verifiedAtMs
    }
}

/// Pure, Foundation-only confirmation gate enforcing every PA-224 & PA-403 invariant:
/// - App Lock must be unlocked.
/// - Explicit human action must be true (never auto-approved or timer-triggered).
/// - Fresh `LAContext` biometric / device-owner authentication must have succeeded.
/// - The looked-up request must NOT be expired (no timeout ever decays into approval).
public enum DeviceApprovalConfirmationGate {
    public static func verify(
        request: DeviceAuthPendingRequestDTO,
        decision: DeviceApprovalDecision,
        isLocked: Bool,
        explicitHumanAction: Bool,
        biometricAuthenticated: Bool,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> Result<DeviceApprovalConfirmationToken, NativeDeviceApprovalError> {
        guard AppLockPolicy.allowsDeviceApprovalAction(isLocked: isLocked) else {
            return .failure(.appLocked)
        }
        guard explicitHumanAction else {
            return .failure(.explicitHumanConfirmationRequired)
        }
        guard biometricAuthenticated else {
            return .failure(.biometricConfirmationRequired)
        }
        guard !request.isExpired(at: nowMs) else {
            return .failure(.expiredRequest)
        }
        let formattedCode = DeviceApprovalCodeFormatter.format(request.userCode)
        guard DeviceApprovalCodeFormatter.isComplete(formattedCode) else {
            return .failure(.invalidCodeFormat)
        }
        return .success(DeviceApprovalConfirmationToken(
            userCode: formattedCode,
            decision: decision,
            verifiedAtMs: nowMs
        ))
    }

    public static func verifySessionRevocation(
        sessionPublicID: String,
        isLocked: Bool,
        explicitHumanAction: Bool,
        biometricAuthenticated: Bool
    ) -> Result<String, NativeDeviceApprovalError> {
        guard AppLockPolicy.allowsDeviceApprovalAction(isLocked: isLocked) else {
            return .failure(.appLocked)
        }
        guard explicitHumanAction else {
            return .failure(.explicitHumanConfirmationRequired)
        }
        guard biometricAuthenticated else {
            return .failure(.biometricConfirmationRequired)
        }
        let trimmed = sessionPublicID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NativeChromeValidator.isValidOpaqueID(trimmed) else {
            return .failure(.invalidCodeFormat)
        }
        return .success(trimmed)
    }
}

// MARK: - Strict Origin-Root Request Builders (Never Proxied Under `/h/<hostId>/`)

public enum NativeDeviceApprovalRequestBuilder {
    private struct UserCodeBody: Encodable {
        let userCode: String
    }

    /// Builds `POST /api/auth/device/lookup` with `userCode` strictly in JSON body
    /// (never in the URL, never proxied through `/h/<hostId>/`).
    public static func lookupRequest(
        baseURLString: String,
        userCode: String,
        cookieHeader: String
    ) -> URLRequest? {
        let formatted = DeviceApprovalCodeFormatter.format(userCode)
        guard DeviceApprovalCodeFormatter.isLookupReady(formatted) else { return nil }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "/api/auth/device/lookup",
            body: UserCodeBody(userCode: formatted),
            cookieHeader: cookieHeader
        )
    }

    /// Builds `POST /api/auth/device/approve` requiring a verified confirmation token.
    public static func approveRequest(
        baseURLString: String,
        confirmation: DeviceApprovalConfirmationToken,
        cookieHeader: String
    ) -> URLRequest? {
        guard confirmation.decision == .approve else { return nil }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "/api/auth/device/approve",
            body: UserCodeBody(userCode: confirmation.userCode),
            cookieHeader: cookieHeader
        )
    }

    /// Builds `POST /api/auth/device/deny` requiring a verified confirmation token.
    public static func denyRequest(
        baseURLString: String,
        confirmation: DeviceApprovalConfirmationToken,
        cookieHeader: String
    ) -> URLRequest? {
        guard confirmation.decision == .deny else { return nil }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "/api/auth/device/deny",
            body: UserCodeBody(userCode: confirmation.userCode),
            cookieHeader: cookieHeader
        )
    }

    /// Builds `GET /api/auth/sessions` on the root origin (never proxied).
    public static func listSessionsRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)/api/auth/sessions") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    /// Builds `DELETE /api/auth/sessions/:id` on the root origin (never proxied).
    public static func revokeSessionRequest(
        baseURLString: String,
        sessionPublicID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionPublicID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let encodedID = AttentionInboxRequestBuilder.encodeSegment(sessionPublicID)
        guard let url = URL(string: "\(normalized)/api/auth/sessions/\(encodedID)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "DELETE"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let payload = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = payload
        return req
    }
}

// MARK: - Service Protocol & Network Client

public protocol NativeDeviceApprovalServicing: Sendable {
    func lookupDevice(
        profile: ServerProfile,
        userCode: String
    ) async throws -> DeviceAuthPendingRequestDTO

    func approveDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthApproveResponseDTO

    func denyDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthDenyResponseDTO

    func fetchActiveSessions(
        profile: ServerProfile
    ) async throws -> [AuthSessionSummaryDTO]

    func revokeSession(
        profile: ServerProfile,
        sessionPublicID: String
    ) async throws -> RevokeAuthSessionResponseDTO
}

public struct NativeDeviceApprovalClient: NativeDeviceApprovalServicing, Sendable {
    private let cookieProvider: SessionCookieProvider
    private let transport: HeadlessHTTPTransport

    public init(
        cookieProvider: SessionCookieProvider,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport()
    ) {
        self.cookieProvider = cookieProvider
        self.transport = transport
    }

    public func lookupDevice(
        profile: ServerProfile,
        userCode: String
    ) async throws -> DeviceAuthPendingRequestDTO {
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeDeviceApprovalRequestBuilder.lookupRequest(
            baseURLString: profile.urlString,
            userCode: userCode,
            cookieHeader: cookie
        ) else {
            throw NativeDeviceApprovalError.invalidCodeFormat
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(DeviceAuthLookupResponseDTO.self, from: data).request
        } catch {
            throw NativeDeviceApprovalError.decodingError("Could not read device sign-in details.")
        }
    }

    public func approveDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthApproveResponseDTO {
        guard confirmation.decision == .approve else {
            throw NativeDeviceApprovalError.explicitHumanConfirmationRequired
        }
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeDeviceApprovalRequestBuilder.approveRequest(
            baseURLString: profile.urlString,
            confirmation: confirmation,
            cookieHeader: cookie
        ) else {
            throw NativeDeviceApprovalError.invalidCodeFormat
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(DeviceAuthApproveResponseDTO.self, from: data)
        } catch {
            throw NativeDeviceApprovalError.decodingError("Could not read approval confirmation.")
        }
    }

    public func denyDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthDenyResponseDTO {
        guard confirmation.decision == .deny else {
            throw NativeDeviceApprovalError.explicitHumanConfirmationRequired
        }
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeDeviceApprovalRequestBuilder.denyRequest(
            baseURLString: profile.urlString,
            confirmation: confirmation,
            cookieHeader: cookie
        ) else {
            throw NativeDeviceApprovalError.invalidCodeFormat
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(DeviceAuthDenyResponseDTO.self, from: data)
        } catch {
            throw NativeDeviceApprovalError.decodingError("Could not read denial confirmation.")
        }
    }

    public func fetchActiveSessions(
        profile: ServerProfile
    ) async throws -> [AuthSessionSummaryDTO] {
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeDeviceApprovalRequestBuilder.listSessionsRequest(
            baseURLString: profile.urlString,
            cookieHeader: cookie
        ) else {
            throw NativeDeviceApprovalError.notConfigured
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(AuthSessionListResponseDTO.self, from: data).sessions
        } catch {
            throw NativeDeviceApprovalError.decodingError("Could not read active login sessions.")
        }
    }

    public func revokeSession(
        profile: ServerProfile,
        sessionPublicID: String
    ) async throws -> RevokeAuthSessionResponseDTO {
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeDeviceApprovalRequestBuilder.revokeSessionRequest(
            baseURLString: profile.urlString,
            sessionPublicID: sessionPublicID,
            cookieHeader: cookie
        ) else {
            throw NativeDeviceApprovalError.invalidCodeFormat
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(RevokeAuthSessionResponseDTO.self, from: data)
        } catch {
            throw NativeDeviceApprovalError.decodingError("Could not read session sign-out confirmation.")
        }
    }

    private func resolveAuthContext(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        guard let url = URL(string: profile.urlString),
              let originGuard = OriginGuard(allowedURL: url) else {
            throw NativeDeviceApprovalError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: url),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeDeviceApprovalError.signedOut
        }
        return (originGuard, cookie)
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
                throw NativeDeviceApprovalError.crossOriginRedirectRefused
            default:
                throw NativeDeviceApprovalError.networkError(error.localizedDescription)
            }
        } catch {
            throw NativeDeviceApprovalError.networkError(error.localizedDescription)
        }
    }

    private func validateStatus(_ statusCode: Int, data: Data) throws {
        guard (200...299).contains(statusCode) else {
            let envelope = parseErrorEnvelope(data)
            let safeMessage = ZeroSecretRedactor.redact(envelope.message ?? "")
            switch statusCode {
            case 401:
                throw NativeDeviceApprovalError.signedOut
            case 403:
                if envelope.code == "cookie_session_required" {
                    throw NativeDeviceApprovalError.cookieSessionRequired
                }
                throw NativeDeviceApprovalError.serverError(statusCode: 403, message: safeMessage)
            case 404:
                throw NativeDeviceApprovalError.invalidOrExpiredCode(safeMessage)
            case 429:
                throw NativeDeviceApprovalError.rateLimited
            default:
                throw NativeDeviceApprovalError.serverError(statusCode: statusCode, message: safeMessage)
            }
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

// MARK: - Strictly In-Memory Store (`@MainActor`)

@MainActor
public final class NativeDeviceApprovalStore: ObservableObject {
    @Published public var codeInput: String = ""
    @Published public private(set) var pendingRequest: DeviceAuthPendingRequestDTO?
    @Published public private(set) var activeSessions: [AuthSessionSummaryDTO] = []
    @Published public private(set) var isLookingUp = false
    @Published public private(set) var isSubmittingDecision = false
    @Published public private(set) var isLoadingSessions = false
    @Published public private(set) var revokingSessionIDs: Set<String> = []
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var noticeMessage: String?
    @Published public private(set) var isLocked = false

    private let service: NativeDeviceApprovalServicing
    private var generation: UInt64 = 0

    public init(service: NativeDeviceApprovalServicing) {
        self.service = service
    }

    public func updateCodeInput(_ raw: String) {
        guard !isLocked else {
            codeInput = ""
            return
        }
        codeInput = DeviceApprovalCodeFormatter.format(raw)
        if errorMessage != nil {
            errorMessage = nil
        }
    }

    public func cancelPendingReview() {
        pendingRequest = nil
        errorMessage = nil
    }

    public func lookup(profile: ServerProfile?, rawCode: String? = nil) async {
        guard AppLockPolicy.allowsDeviceApprovalAction(isLocked: isLocked) else {
            errorMessage = NativeDeviceApprovalError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            errorMessage = NativeDeviceApprovalError.notConfigured.localizedDescription
            return
        }
        let formatted = DeviceApprovalCodeFormatter.format(rawCode ?? codeInput)
        codeInput = formatted
        guard DeviceApprovalCodeFormatter.isLookupReady(formatted) else {
            errorMessage = NativeDeviceApprovalError.invalidCodeFormat.localizedDescription
            return
        }

        let opGen = generation
        isLookingUp = true
        errorMessage = nil
        noticeMessage = nil
        defer {
            if generation == opGen {
                isLookingUp = false
            }
        }

        do {
            let found = try await service.lookupDevice(profile: profile, userCode: formatted)
            guard generation == opGen, !isLocked else { return }
            pendingRequest = found
        } catch {
            guard generation == opGen, !isLocked else { return }
            pendingRequest = nil
            errorMessage = error.localizedDescription
        }
    }

    /// Approves the currently reviewed PA-224 request ONLY when BOTH explicit human
    /// confirmation AND fresh biometric/device-owner authentication (`LAContext`)
    /// have succeeded. Never auto-approves.
    @discardableResult
    public func approvePending(
        profile: ServerProfile?,
        explicitHumanAction: Bool,
        biometricAuthenticated: Bool,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) async -> Bool {
        guard let request = pendingRequest else {
            errorMessage = NativeDeviceApprovalError.invalidCodeFormat.localizedDescription
            return false
        }
        guard let profile else {
            errorMessage = NativeDeviceApprovalError.notConfigured.localizedDescription
            return false
        }

        let gate = DeviceApprovalConfirmationGate.verify(
            request: request,
            decision: .approve,
            isLocked: isLocked,
            explicitHumanAction: explicitHumanAction,
            biometricAuthenticated: biometricAuthenticated,
            nowMs: nowMs
        )
        let confirmation: DeviceApprovalConfirmationToken
        switch gate {
        case .success(let token):
            confirmation = token
        case .failure(let err):
            errorMessage = err.localizedDescription
            return false
        }

        let opGen = generation
        isSubmittingDecision = true
        errorMessage = nil
        noticeMessage = nil
        defer {
            if generation == opGen {
                isSubmittingDecision = false
            }
        }

        do {
            let res = try await service.approveDevice(profile: profile, confirmation: confirmation)
            guard generation == opGen, !isLocked else { return false }
            pendingRequest = nil
            codeInput = ""
            noticeMessage = "Approved \(res.deviceLabel) (\(res.ip)). The new device will finish signing in automatically."
            await loadActiveSessions(profile: profile)
            return true
        } catch {
            guard generation == opGen, !isLocked else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Denies the currently reviewed PA-224 request ONLY after explicit human +
    /// biometric/device-owner confirmation.
    @discardableResult
    public func denyPending(
        profile: ServerProfile?,
        explicitHumanAction: Bool,
        biometricAuthenticated: Bool,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) async -> Bool {
        guard let request = pendingRequest else {
            errorMessage = NativeDeviceApprovalError.invalidCodeFormat.localizedDescription
            return false
        }
        guard let profile else {
            errorMessage = NativeDeviceApprovalError.notConfigured.localizedDescription
            return false
        }

        let gate = DeviceApprovalConfirmationGate.verify(
            request: request,
            decision: .deny,
            isLocked: isLocked,
            explicitHumanAction: explicitHumanAction,
            biometricAuthenticated: biometricAuthenticated,
            nowMs: nowMs
        )
        let confirmation: DeviceApprovalConfirmationToken
        switch gate {
        case .success(let token):
            confirmation = token
        case .failure(let err):
            errorMessage = err.localizedDescription
            return false
        }

        let opGen = generation
        isSubmittingDecision = true
        errorMessage = nil
        noticeMessage = nil
        defer {
            if generation == opGen {
                isSubmittingDecision = false
            }
        }

        do {
            _ = try await service.denyDevice(profile: profile, confirmation: confirmation)
            guard generation == opGen, !isLocked else { return false }
            pendingRequest = nil
            codeInput = ""
            noticeMessage = "Device sign-in request denied."
            return true
        } catch {
            guard generation == opGen, !isLocked else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func loadActiveSessions(profile: ServerProfile?) async {
        guard AppLockPolicy.allowsDeviceApprovalAction(isLocked: isLocked),
              let profile else {
            return
        }
        let opGen = generation
        isLoadingSessions = true
        defer {
            if generation == opGen {
                isLoadingSessions = false
            }
        }

        do {
            let sessions = try await service.fetchActiveSessions(profile: profile)
            guard generation == opGen, !isLocked else { return }
            activeSessions = sessions
        } catch {
            guard generation == opGen, !isLocked else { return }
            // Keep existing sessions cleared on auth errors so stale rows never linger.
            if let approvalErr = error as? NativeDeviceApprovalError,
               approvalErr == .signedOut || approvalErr == .cookieSessionRequired {
                activeSessions = []
                errorMessage = approvalErr.localizedDescription
            }
        }
    }

    @discardableResult
    public func revokeSession(
        profile: ServerProfile?,
        sessionPublicID: String,
        explicitHumanAction: Bool,
        biometricAuthenticated: Bool
    ) async -> RevokeAuthSessionResponseDTO? {
        guard let profile else {
            errorMessage = NativeDeviceApprovalError.notConfigured.localizedDescription
            return nil
        }
        let gate = DeviceApprovalConfirmationGate.verifySessionRevocation(
            sessionPublicID: sessionPublicID,
            isLocked: isLocked,
            explicitHumanAction: explicitHumanAction,
            biometricAuthenticated: biometricAuthenticated
        )
        let validatedID: String
        switch gate {
        case .success(let id):
            validatedID = id
        case .failure(let err):
            errorMessage = err.localizedDescription
            return nil
        }

        let opGen = generation
        revokingSessionIDs.insert(validatedID)
        errorMessage = nil
        defer {
            if generation == opGen {
                revokingSessionIDs.remove(validatedID)
            }
        }

        do {
            let outcome = try await service.revokeSession(profile: profile, sessionPublicID: validatedID)
            guard generation == opGen, !isLocked else { return nil }
            activeSessions.removeAll { $0.id == validatedID }
            noticeMessage = outcome.revokedCurrent
                ? "Signed out this session."
                : "Signed out the selected device session."
            return outcome
        } catch {
            guard generation == opGen, !isLocked else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Immediate Memory Wipe (App Lock, Logout, Server Switch/Delete)

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    public func clearAll() {
        generation &+= 1
        codeInput = ""
        pendingRequest = nil
        activeSessions = []
        isLookingUp = false
        isSubmittingDecision = false
        isLoadingSessions = false
        revokingSessionIDs.removeAll()
        errorMessage = nil
        noticeMessage = nil
    }
}
