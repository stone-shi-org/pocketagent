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
    public static let macOSDefaultBundleID = "com.shifamily.pocketagent.macos"
    public static let relayURLInfoPlistKey = "PocketAgentAPNsRelayURL"
    public static let registerPath = "/api/push/native/register"
    public static let unregisterPath = "/api/push/native/unregister"
    public static let statusPath = "/api/push/status"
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

/// Subset of `GET /api/push/status` decoded by the iOS client to learn the server's opaque `serverId`.
public struct NativePushStatusResponse: Codable, Equatable, Sendable {
    public struct NativeBlock: Codable, Equatable, Sendable {
        public let enabled: Bool?
        public let mode: String?
        public let devices: Int?
        public let liveActivities: Int?
        public let serverId: String?

        public init(
            enabled: Bool? = nil,
            mode: String? = nil,
            devices: Int? = nil,
            liveActivities: Int? = nil,
            serverId: String? = nil
        ) {
            self.enabled = enabled
            self.mode = mode
            self.devices = devices
            self.liveActivities = liveActivities
            self.serverId = serverId
        }
    }

    public let native: NativeBlock?

    public init(native: NativeBlock? = nil) {
        self.native = native
    }
}

/// Pure, platform-neutral specification of a single `UNNotificationAction`.
///
/// Kept in `PocketAgentCore` so unit tests verify `.authenticationRequired` and `.foreground`
/// flags without requiring UIKit or `UserNotifications`.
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

/// Pure, platform-neutral specification of a `UNNotificationCategory`.
public struct NotificationCategorySpec: Equatable, Hashable, Sendable {
    public let identifier: String
    public let actions: [ApprovalCategoryActionSpec]

    public init(identifier: String, actions: [ApprovalCategoryActionSpec]) {
        self.identifier = identifier
        self.actions = actions
    }
}

/// Canonical approval notification category definitions.
///
/// - `APPROVAL_CATEGORY` is used ONLY when a notification carries an actionable `approvalId`.
///   Both `Allow` and `Deny` require authentication (Face ID / Touch ID / passcode) and run
///   without `.foreground` so a decision can be submitted directly via `URLSession` from the
///   lock screen or Apple Watch (falling back to opening the session if re-auth is required).
/// - `APPROVAL_OPEN_CATEGORY` is used for approval notifications without an `approvalId`
///   (web-originated local notifications via `nativeBridge.notify` and remote `AskUserQuestion`
///   prompts). It exposes only a foreground `Open` action so tapping never stalls silently in
///   the background while leaving the agent waiting.
public enum ApprovalCategorySpec {
    public static let categoryIdentifier = NotificationIdentifiers.approvalCategory
    public static let openOnlyCategoryIdentifier = NotificationIdentifiers.approvalOpenCategory

    public static let openActionSpec = ApprovalCategoryActionSpec(
        identifier: NotificationIdentifiers.openAction,
        title: "Open",
        authenticationRequired: false,
        destructive: false,
        foreground: true
    )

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
        openActionSpec,
    ]

    public static let openOnlyActions: [ApprovalCategoryActionSpec] = [openActionSpec]

    public static let allCategories: [NotificationCategorySpec] = [
        NotificationCategorySpec(identifier: categoryIdentifier, actions: actions),
        NotificationCategorySpec(identifier: openOnlyCategoryIdentifier, actions: openOnlyActions),
    ]

    /// Selects the appropriate category identifier for a notification kind.
    public static func categoryIdentifier(
        for kind: NativeNotificationKind,
        hasApprovalID: Bool
    ) -> String? {
        guard kind == .approval else { return nil }
        return hasApprovalID ? categoryIdentifier : openOnlyCategoryIdentifier
    }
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
    case serverMismatch
    case unverifiedServer
    case notFoundUnverified
    case failed

    /// Maps an HTTP status code from the target server/Hub, ensuring 404 is treated as
    /// `.alreadyResolved` ONLY when the target server's opaque identity matched the push payload.
    public static func fromHTTPStatus(
        _ statusCode: Int,
        verifiedServerIdentity: Bool
    ) -> ApprovalActionOutcome {
        switch statusCode {
        case 200...299:
            return .resolved
        case 401, 403:
            return .needsReauth
        case 404:
            return verifiedServerIdentity ? .alreadyResolved : .notFoundUnverified
        case 409:
            return .requiresInApp
        default:
            return .failed
        }
    }

    /// Only remove the delivered notification when the originating server confirmed resolution.
    public var shouldDismissDeliveredNotification: Bool {
        self == .resolved || self == .alreadyResolved
    }
}

/// Outcome paired with the originating server's origin (when known) for fallback deep-linking.
public struct ApprovalActionResult: Equatable, Sendable {
    public let outcome: ApprovalActionOutcome
    public let targetOrigin: Origin?

    public init(outcome: ApprovalActionOutcome, targetOrigin: Origin? = nil) {
        self.outcome = outcome
        self.targetOrigin = targetOrigin
    }
}

/// Queued APNs unregister request persisted until the server acknowledges it (or it expires).
public struct PendingNativePushUnregister: Codable, Equatable, Hashable, Sendable {
    public let serverURLString: String
    public let deviceToken: String
    public let enqueuedAt: Date

    public init(serverURLString: String, deviceToken: String, enqueuedAt: Date = Date()) {
        self.serverURLString = (try? ServerURLNormalizer.normalize(serverURLString)) ?? serverURLString
        self.deviceToken = deviceToken.lowercased()
        self.enqueuedAt = enqueuedAt
    }

    public var dedupeKey: String {
        "\(serverURLString)|\(deviceToken)"
    }
}

/// Persisted registration bookkeeping (stored in Keychain, never `UserDefaults`).
public struct NativePushRegistrationState: Codable, Equatable, Sendable {
    public static let maxPendingUnregisters = 32
    public static let maxPendingAgeSeconds: TimeInterval = 7 * 24 * 60 * 60

    public var registeredServerURL: String?
    public var registeredDeviceToken: String?
    /// Timestamp of the last successful APNs token sync with the server (non-secret).
    public var lastRegisteredAt: Date?
    /// Maps normalized server URL -> opaque `serverId` from `GET /api/push/status`.
    public var serverIDsByURL: [String: String]
    /// Unregister requests awaiting retry after transient failure (offline / 5xx / 429).
    public var pendingUnregisters: [PendingNativePushUnregister]

    public init(
        registeredServerURL: String? = nil,
        registeredDeviceToken: String? = nil,
        lastRegisteredAt: Date? = nil,
        serverIDsByURL: [String: String] = [:],
        pendingUnregisters: [PendingNativePushUnregister] = []
    ) {
        self.registeredServerURL = registeredServerURL
        self.registeredDeviceToken = registeredDeviceToken
        self.lastRegisteredAt = lastRegisteredAt
        self.serverIDsByURL = serverIDsByURL
        self.pendingUnregisters = pendingUnregisters
    }

    public func serverID(for serverURL: String) -> String? {
        serverIDsByURL[Self.normalizeURL(serverURL)]
    }

    public func pendingUnregisterURLs() -> Set<String> {
        Set(pendingUnregisters.map(\.serverURLString))
    }

    public mutating func recordRegistration(
        serverURL: String,
        deviceToken: String,
        serverID: String? = nil,
        at now: Date = Date()
    ) {
        let normalized = Self.normalizeURL(serverURL)
        let lowerToken = deviceToken.lowercased()
        registeredServerURL = normalized
        registeredDeviceToken = lowerToken
        lastRegisteredAt = now
        if let serverID, let valid = NotificationRoutingPayload.sanitizeOpaqueID(serverID) {
            serverIDsByURL[normalized] = valid
        }
        pendingUnregisters.removeAll {
            $0.serverURLString == normalized && $0.deviceToken == lowerToken
        }
    }

    public mutating func recordServerID(_ serverID: String, for serverURL: String) {
        guard let valid = NotificationRoutingPayload.sanitizeOpaqueID(serverID) else { return }
        serverIDsByURL[Self.normalizeURL(serverURL)] = valid
    }

    /// Moves a server registration into `pendingUnregisters` so failed unregisters are persisted
    /// and retried instead of being silently dropped.
    public mutating func enqueueUnregister(
        serverURL: String,
        deviceToken: String,
        now: Date = Date()
    ) {
        let normalized = Self.normalizeURL(serverURL)
        let lowerToken = deviceToken.lowercased()
        if registeredServerURL == normalized,
           registeredDeviceToken == nil || registeredDeviceToken == lowerToken {
            registeredServerURL = nil
            registeredDeviceToken = nil
            lastRegisteredAt = nil
        }
        guard NativePushTokenEncoder.isValidHexToken(lowerToken) else { return }
        let entry = PendingNativePushUnregister(
            serverURLString: normalized,
            deviceToken: lowerToken,
            enqueuedAt: now
        )
        if !pendingUnregisters.contains(where: { $0.dedupeKey == entry.dedupeKey }) {
            pendingUnregisters.append(entry)
        }
        if pendingUnregisters.count > Self.maxPendingUnregisters {
            pendingUnregisters.removeFirst(pendingUnregisters.count - Self.maxPendingUnregisters)
        }
    }

    public mutating func markUnregisterCompleted(
        serverURL: String,
        deviceToken: String,
        pruneServerIDIfUnused: Bool = false
    ) {
        let normalized = Self.normalizeURL(serverURL)
        let lowerToken = deviceToken.lowercased()
        pendingUnregisters.removeAll {
            $0.serverURLString == normalized && $0.deviceToken == lowerToken
        }
        if pruneServerIDIfUnused,
           registeredServerURL != normalized,
           !pendingUnregisters.contains(where: { $0.serverURLString == normalized }) {
            serverIDsByURL.removeValue(forKey: normalized)
        }
    }

    public mutating func pruneExpiredPendingUnregisters(now: Date = Date()) {
        pendingUnregisters.removeAll {
            now.timeIntervalSince($0.enqueuedAt) > Self.maxPendingAgeSeconds
        }
    }

    /// Drops a pending unregister on 2xx (removed) or 401/403/404 (session already revoked and
    /// cleaned up server-side, or route unavailable). Retries on 429, 5xx, and network errors.
    public static func shouldDropPendingUnregister(httpStatus: Int) -> Bool {
        switch httpStatus {
        case 200...299, 401, 403, 404:
            return true
        default:
            return false
        }
    }

    private static func normalizeURL(_ raw: String) -> String {
        (try? ServerURLNormalizer.normalize(raw)) ?? raw
    }
}

/// Persistence seam for `NativePushRegistrationState` (Keychain in production, in-memory in tests).
public protocol NativePushStatePersistence: Sendable {
    func load() -> Data?
    func save(_ data: Data)
}

public final class InMemoryNativePushStatePersistence: NativePushStatePersistence, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Data?

    public init(initialData: Data? = nil) {
        self.storage = initialData
    }

    public func load() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    public func save(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        storage = data
    }
}

/// Result of matching a notification payload against saved servers using opaque server identity.
public enum ApprovalServerMatchResult: Equatable, Sendable {
    case matched(profile: ServerProfile, verifiedIdentity: Bool)
    case mismatched(suggestedProfile: ServerProfile?)
    case unverified(suggestedProfile: ServerProfile?)
}

/// Strictly binds a lock-screen approval decision to the server that issued the notification.
///
/// Prevents a stale push from server A (e.g. after switching A -> B while A's unregister is still
/// pending retry) from being POSTed to server B and dismissed as `.alreadyResolved` on B's 404.
public enum NativePushServerMatcher {
    public static func resolve(
        profiles: [ServerProfile],
        activeProfile: ServerProfile?,
        serverIDsByURL: [String: String],
        pendingUnregisterURLs: Set<String> = [],
        payloadServerID: String?,
        expectedOrigin: Origin?
    ) -> ApprovalServerMatchResult {
        let normalizedMap = Dictionary(
            serverIDsByURL.map { key, value in
                (((try? ServerURLNormalizer.normalize(key)) ?? key), value)
            },
            uniquingKeysWith: { _, latest in latest }
        )
        let normalizedPending = Set(
            pendingUnregisterURLs.map { (try? ServerURLNormalizer.normalize($0)) ?? $0 }
        )

        if let expectedOrigin {
            guard let profile = profiles.first(where: { $0.origin == expectedOrigin }) else {
                return .mismatched(suggestedProfile: nil)
            }
            if let payloadServerID {
                guard let stored = normalizedMap[profile.urlString] else {
                    return .unverified(suggestedProfile: profile)
                }
                guard stored == payloadServerID else {
                    return .mismatched(suggestedProfile: nil)
                }
            }
            if normalizedPending.contains(profile.urlString) {
                return .mismatched(suggestedProfile: profile)
            }
            return .matched(profile: profile, verifiedIdentity: true)
        }

        guard let payloadServerID else {
            return .unverified(suggestedProfile: activeProfile)
        }

        let matches = profiles.filter { normalizedMap[$0.urlString] == payloadServerID }
        guard !matches.isEmpty else {
            return .mismatched(suggestedProfile: nil)
        }

        let chosen: ServerProfile
        if let activeProfile, matches.contains(where: { $0.id == activeProfile.id }) {
            chosen = activeProfile
        } else {
            chosen = matches[0]
        }

        if normalizedPending.contains(chosen.urlString) {
            return .mismatched(suggestedProfile: chosen)
        }
        return .matched(profile: chosen, verifiedIdentity: true)
    }

    public static func profile(
        forServerID serverID: String?,
        profiles: [ServerProfile],
        activeProfile: ServerProfile?,
        serverIDsByURL: [String: String]
    ) -> ServerProfile? {
        guard let serverID else { return nil }
        let normalizedMap = Dictionary(
            serverIDsByURL.map { key, value in
                (((try? ServerURLNormalizer.normalize(key)) ?? key), value)
            },
            uniquingKeysWith: { _, latest in latest }
        )
        let matches = profiles.filter { normalizedMap[$0.urlString] == serverID }
        if let activeProfile, matches.contains(where: { $0.id == activeProfile.id }) {
            return activeProfile
        }
        return matches.first
    }
}

/// Parsed opaque routing metadata extracted from a local or remote APNs notification `userInfo`.
public struct NotificationRoutingPayload: Equatable, Sendable {
    public let url: String?
    public let origin: Origin?
    public let tag: String?
    public let kind: String?
    public let serverID: String?
    public let hostID: String?
    public let sessionID: String?
    public let approvalID: String?

    public init(
        url: String?,
        origin: Origin? = nil,
        tag: String? = nil,
        kind: String? = nil,
        serverID: String? = nil,
        hostID: String? = nil,
        sessionID: String? = nil,
        approvalID: String? = nil
    ) {
        self.url = url
        self.origin = origin
        self.tag = Self.nonEmpty(tag)
        self.kind = Self.nonEmpty(kind)
        self.serverID = Self.sanitizeOpaqueID(serverID)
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
        let rawServerID = userInfo["serverId"] as? String
        let rawHostID = userInfo["hostId"] as? String
        let rawSessionID = userInfo["sessionId"] as? String
        let rawApprovalID = userInfo["approvalId"] as? String

        self.init(
            url: rawURL,
            origin: rawOrigin.flatMap(Origin.init(urlString:)),
            tag: rawTag,
            kind: rawKind,
            serverID: rawServerID,
            hostID: rawHostID,
            sessionID: rawSessionID,
            approvalID: rawApprovalID
        )
    }

    /// True when a notification specifically targets the native Attention & Triage Inbox
    /// (e.g., `pocketagent://inbox`, `#/inbox`, or `kind` of `inbox` / `digest`).
    public var requestsAttentionInbox: Bool {
        if let rawURL = url?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            if rawURL.hasPrefix("pocketagent://inbox")
                || rawURL.hasPrefix("pocketagent://attention")
                || rawURL == "#/inbox"
                || rawURL == "/#/inbox" {
                return true
            }
        }
        if let kind = kind?.lowercased(), kind == "inbox" || kind == "digest" {
            return true
        }
        return false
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

    public static func sanitizeOpaqueID(_ raw: String?) -> String? {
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

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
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

/// Builds authenticated `URLRequest`s for native push registration, status lookup, and lock-screen approval decisions.
///
/// Omits the `Origin` header (standard for native non-browser `URLSession` calls; matched by
/// `isOriginAllowed` in `packages/node-kit/src/origin.ts`) and explicitly passes `cookieHeader`
/// from `WKWebsiteDataStore.default().httpCookieStore` with `httpShouldHandleCookies = false`
/// so cookies from `URLSession.shared`'s default jar can never bleed across origins.
public enum NativePushRequestBuilder {
    public static func statusRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalizedBase = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalizedBase)\(NativePushConfig.statusPath)") else {
            return nil
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !cookieHeader.isEmpty {
            request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        return request
    }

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
