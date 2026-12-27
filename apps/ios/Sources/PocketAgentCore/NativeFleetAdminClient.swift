import Combine
import Foundation

// MARK: - Native Fleet Admin Console Client, Models & Store (PA-403)
//
// Strictly Foundation-only (shared by iOS 17+ `PocketAgentCore` and macOS 14+
// `PocketAgentCoreMac`), memory-only, zero paid entitlements.
//
// Security & operational invariants:
// 1. Restart payload strictness: `POST [/h/<hostId>]/api/admin/restart` sends
//    `{"force": <Bool>}` ONLY — never an image, tag, version, URL, or path.
// 2. Closed-enum Agent CLI IDs: `POST [/h/<hostId>]/api/agents/install` accepts
//    ONLY `InstallableAgentCLIID` + `AgentInstallAction` — never raw executables,
//    argv, package names, or URLs.
// 3. Zero-secret redaction: Provider, Custom Claude Profile, Model, and outbound
//    MCP Server models omit all secret fields and pass URLs/errors/descriptions
//    through `ZeroSecretRedactor`.
// 4. Strictly memory-only: all host health, drain states, CLI statuses, install
//    logs, and provider/MCP snapshots are wiped immediately on App Lock, logout,
//    server switch, or server deletion.

// MARK: - Zero-Secret Redactor

public enum ZeroSecretRedactor {
    private static let redactedPlaceholder = "[REDACTED]"

    private static let sensitiveQueryParamNames: Set<String> = [
        "api_key", "apikey", "key", "token", "access_token", "refresh_token",
        "secret", "webhook_secret", "bearer", "authorization", "auth",
        "password", "passwd", "pwd", "cookie", "sid", "session_id",
        "pocketagent_sid", "pocketagent_hub_sid", "device_secret",
    ]

    private static let secretTokenPrefixes: [String] = [
        "pah_", "pam_", "pan_", "phm_", "pax_", "pab_", "pad_",
        "sk-ant-", "sk-proj-", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_",
        "xoxb-", "xoxp-", "xoxa-", "aiza", "whsec_", "rk_live_", "sk_live_",
    ]

    /// Scrubs any secret-like tokens, bearer headers, cookies, PEM keys, inline
    /// credentials, or sensitive query parameters from a string before display.
    public static func redact(_ raw: String) -> String {
        guard !raw.isEmpty else { return raw }
        var text = raw

        // 1. PEM private key blocks.
        text = replacingMatches(
            in: text,
            pattern: #"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"#,
            with: redactedPlaceholder
        )
        text = replacingMatches(
            in: text,
            pattern: #"-----BEGIN [A-Z0-9 ]+-----"#,
            with: redactedPlaceholder
        )

        // 2. Embedded URL userinfo (`https://user:pass@host` -> `https://[REDACTED]@host`).
        text = replacingMatches(
            in: text,
            pattern: #"(https?://)([^/\s@]+)@"#,
            with: "$1[REDACTED]@"
        )

        // 3. Authorization Bearer / Basic headers and Cookie / Set-Cookie headers.
        text = replacingMatches(
            in: text,
            pattern: #"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}"#,
            with: "$1 [REDACTED]"
        )
        text = replacingMatches(
            in: text,
            pattern: #"(?i)\b(set-cookie|cookie)\s*:\s*[^\r\n]+"#,
            with: "$1: [REDACTED]"
        )
        text = replacingMatches(
            in: text,
            pattern: #"(?i)\b(pocketagent_sid|pocketagent_hub_sid)=[^\s;,'"&]+"#,
            with: "$1=[REDACTED]"
        )

        // 4. Key-value secret assignments (`api_key=...`, `token: ...`, `secret=...`).
        text = replacingMatches(
            in: text,
            pattern: #"(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|webhook[_-]?secret|client[_-]?secret|auth[_-]?token|device[_-]?secret|secret|password|passwd|token)\s*([=:])\s*['"]?[^\s'",;&\)\}]+['"]?"#,
            with: "$1$2[REDACTED]"
        )

        // 5. Known high-entropy vendor/PocketAgent token prefixes.
        text = replacingMatches(
            in: text,
            pattern: #"\b(?:pah_|pam_|pan_|phm_|pax_|pab_|pad_|whsec_|sk-ant-|sk-proj-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|xoxb-|xoxp-|AIza)[A-Za-z0-9._-]{8,}"#,
            with: redactedPlaceholder
        )

        return text
    }

    public static func redactOptional(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return redact(trimmed)
    }

    /// Sanitizes an endpoint URL for read-only display: strips embedded userinfo
    /// credentials, redacts sensitive query parameter values, and scrubs any
    /// remaining secret patterns.
    public static func sanitizeURLForDisplay(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        guard var components = URLComponents(string: trimmed) else {
            return redact(trimmed)
        }
        components.user = nil
        components.password = nil
        components.fragment = nil

        if let items = components.queryItems, !items.isEmpty {
            components.queryItems = items.map { item in
                let lowerName = item.name.lowercased()
                let value = item.value ?? ""
                if sensitiveQueryParamNames.contains(lowerName) || containsSecret(value) {
                    return URLQueryItem(name: item.name, value: "REDACTED")
                }
                return URLQueryItem(name: item.name, value: redact(value))
            }
        }

        let rebuilt = components.string ?? trimmed
        return redact(rebuilt)
    }

    /// Returns true if the text contains a recognizable secret, credential, cookie,
    /// or embedded URL password pattern.
    public static func containsSecret(_ text: String) -> Bool {
        let lower = text.lowercased()
        if lower.contains("-----begin ")
            || lower.contains("pocketagent_sid=")
            || lower.contains("pocketagent_hub_sid=")
            || lower.contains("set-cookie:")
            || lower.contains("cookie:")
            || lower.contains("bearer ") {
            // Allow already-redacted placeholders.
            if text == redact(text) && !lower.contains("-----begin ") {
                return false
            }
            return true
        }

        if let regex = try? NSRegularExpression(pattern: #"https?://[^/\s@]+@"#),
           regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil {
            if !text.contains("://[REDACTED]@") {
                return true
            }
        }

        let separators = CharacterSet(charactersIn: " \t\r\n=:\"'()?&;/#,{}")
        for token in text.components(separatedBy: separators) where token.count >= 12 {
            let tLower = token.lowercased()
            for prefix in secretTokenPrefixes where tLower.hasPrefix(prefix) {
                return true
            }
        }
        return false
    }

    private static func replacingMatches(
        in text: String,
        pattern: String,
        with template: String
    ) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return text
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: template)
    }
}

// MARK: - Semver Version Drift & Protocol Negotiation (Parity with `packages/protocol`)

public enum FleetSemver {
    private struct Parsed: Equatable {
        let major: Int
        let minor: Int
        let patch: Int
        let prerelease: [String]
    }

    private static func parse(_ raw: String) -> Parsed? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Strip build metadata (+sha) per semver §11.
        let withoutBuild: String
        if let plusIdx = trimmed.firstIndex(of: "+") {
            let buildPart = String(trimmed[trimmed.index(after: plusIdx)...])
            guard !buildPart.isEmpty, isValidIdentifierList(buildPart) else { return nil }
            withoutBuild = String(trimmed[..<plusIdx])
        } else {
            withoutBuild = trimmed
        }

        let corePart: String
        let prerelease: [String]
        if let dashIdx = withoutBuild.firstIndex(of: "-") {
            corePart = String(withoutBuild[..<dashIdx])
            let pre = String(withoutBuild[withoutBuild.index(after: dashIdx)...])
            guard !pre.isEmpty, isValidIdentifierList(pre) else { return nil }
            prerelease = pre.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        } else {
            corePart = withoutBuild
            prerelease = []
        }

        let parts = corePart.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3,
              parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
              let major = Int(parts[0]),
              let minor = Int(parts[1]),
              let patch = Int(parts[2]) else {
            return nil
        }
        return Parsed(major: major, minor: minor, patch: patch, prerelease: prerelease)
    }

    private static func isValidIdentifierList(_ value: String) -> Bool {
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let ok = (v >= 48 && v <= 57) // 0-9
                || (v >= 65 && v <= 90)   // A-Z
                || (v >= 97 && v <= 122)  // a-z
                || v == 45 || v == 46     // - or .
            if !ok { return false }
        }
        return true
    }

    /// Semver precedence: negative if `a < b`, positive if `a > b`, `0` if equal, `nil` if unparseable.
    public static func compare(_ a: String, _ b: String) -> Int? {
        guard let left = parse(a), let right = parse(b) else { return nil }
        if left.major != right.major { return left.major < right.major ? -1 : 1 }
        if left.minor != right.minor { return left.minor < right.minor ? -1 : 1 }
        if left.patch != right.patch { return left.patch < right.patch ? -1 : 1 }
        return comparePrerelease(left.prerelease, right.prerelease)
    }

    private static func comparePrerelease(_ a: [String], _ b: [String]) -> Int {
        if a.isEmpty && b.isEmpty { return 0 }
        if a.isEmpty { return 1 }
        if b.isEmpty { return -1 }

        for i in 0..<min(a.count, b.count) {
            let idA = a[i]
            let idB = b[i]
            if idA == idB { continue }
            let numA = isNumeric(idA)
            let numB = isNumeric(idB)
            if numA && !numB { return -1 }
            if !numA && numB { return 1 }
            if numA && numB, let nA = Int(idA), let nB = Int(idB) {
                return nA < nB ? -1 : 1
            }
            return idA < idB ? -1 : 1
        }
        if a.count == b.count { return 0 }
        return a.count < b.count ? -1 : 1
    }

    private static func isNumeric(_ s: String) -> Bool {
        !s.isEmpty && s.allSatisfy(\.isASCII) && s.allSatisfy(\.isNumber)
    }

    public static func latestKnownVersion(_ versions: [String?]) -> String? {
        var best: String?
        for raw in versions {
            guard let version = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !version.isEmpty,
                  parse(version) != nil else {
                continue
            }
            if let currentBest = best {
                if let cmp = compare(version, currentBest), cmp > 0 {
                    best = version
                }
            } else {
                best = version
            }
        }
        return best
    }
}

public enum FleetVersionDriftState: String, Equatable, Hashable, Sendable {
    case current
    case behind
    case ahead
    case unknown
}

public struct FleetVersionDrift: Equatable, Hashable, Sendable {
    public let state: FleetVersionDriftState
    public let hostVersion: String?
    public let latestVersion: String?

    public init(state: FleetVersionDriftState, hostVersion: String?, latestVersion: String?) {
        self.state = state
        self.hostVersion = hostVersion
        self.latestVersion = latestVersion
    }

    public static func detect(hostVersion: String?, latestVersion: String?) -> FleetVersionDrift {
        let host = hostVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
        let latest = latestVersion?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normHost = (host?.isEmpty == false) ? host : nil
        let normLatest = (latest?.isEmpty == false) ? latest : nil
        guard let normHost, let normLatest,
              let cmp = FleetSemver.compare(normHost, normLatest) else {
            return FleetVersionDrift(state: .unknown, hostVersion: normHost, latestVersion: normLatest)
        }
        if cmp < 0 {
            return FleetVersionDrift(state: .behind, hostVersion: normHost, latestVersion: normLatest)
        }
        if cmp > 0 {
            return FleetVersionDrift(state: .ahead, hostVersion: normHost, latestVersion: normLatest)
        }
        return FleetVersionDrift(state: .current, hostVersion: normHost, latestVersion: normLatest)
    }
}

public enum FleetProtocolIncompatibilityReason: String, Equatable, Hashable, Sendable {
    case belowMin = "below_min"
    case aboveMax = "above_max"
    case unreachable
}

public struct FleetHostCompatibility: Equatable, Hashable, Sendable {
    public let compatible: Bool
    public let reason: FleetProtocolIncompatibilityReason?
    public let clientVersion: Int
    public let hostRange: ProtocolRange?

    public init(
        compatible: Bool,
        reason: FleetProtocolIncompatibilityReason?,
        clientVersion: Int,
        hostRange: ProtocolRange?
    ) {
        self.compatible = compatible
        self.reason = reason
        self.clientVersion = clientVersion
        self.hostRange = hostRange
    }

    public static func negotiate(
        clientVersion: Int = NativeChatProtocolConstants.wsProtocolVersion,
        hostRange: ProtocolRange?
    ) -> FleetHostCompatibility {
        guard let hostRange else {
            return FleetHostCompatibility(
                compatible: false,
                reason: .unreachable,
                clientVersion: clientVersion,
                hostRange: nil
            )
        }
        if clientVersion < hostRange.min {
            return FleetHostCompatibility(
                compatible: false,
                reason: .belowMin,
                clientVersion: clientVersion,
                hostRange: hostRange
            )
        }
        if clientVersion > hostRange.max {
            return FleetHostCompatibility(
                compatible: false,
                reason: .aboveMax,
                clientVersion: clientVersion,
                hostRange: hostRange
            )
        }
        return FleetHostCompatibility(
            compatible: true,
            reason: nil,
            clientVersion: clientVersion,
            hostRange: hostRange
        )
    }
}

public enum FleetHostVersionStatus: String, Equatable, Hashable, Sendable {
    case incompatible
    case behind
    case ok

    /// Precedence matching `hostVersionStatus` in `packages/protocol/src/version-drift.ts`:
    /// protocol incompatibility always wins over advisory version drift.
    public static func resolve(
        compatibility: FleetHostCompatibility,
        drift: FleetVersionDrift
    ) -> FleetHostVersionStatus {
        if !compatibility.compatible {
            return .incompatible
        }
        return drift.state == .behind ? .behind : .ok
    }
}

// MARK: - Host Health, Drain State & Strict Restart Models

public enum FleetDrainBlockerKind: String, Codable, Equatable, Hashable, Sendable {
    case session
    case plannerChat = "planner_chat"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = FleetDrainBlockerKind(rawValue: raw) ?? .unknown
    }
}

public enum FleetDrainBlockerReason: String, Codable, Equatable, Hashable, Sendable {
    case midTurn = "mid_turn"
    case awaitingApproval = "awaiting_approval"
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = FleetDrainBlockerReason(rawValue: raw) ?? .unknown
    }

    public var displayLabel: String {
        switch self {
        case .midTurn: return "Mid-turn"
        case .awaitingApproval: return "Waiting for approval"
        case .unknown: return "Busy"
        }
    }
}

/// Mirrors `DrainBlocker` in `packages/protocol/src/admin.ts`.
public struct FleetDrainBlockerDTO: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let kind: FleetDrainBlockerKind
    public let id: String
    public let title: String
    public let reason: FleetDrainBlockerReason
    public let agentDisplayName: String?
    public let cwd: String?
    public let since: Int64?
    public let detail: String?

    public init(
        kind: FleetDrainBlockerKind,
        id: String,
        title: String,
        reason: FleetDrainBlockerReason,
        agentDisplayName: String? = nil,
        cwd: String? = nil,
        since: Int64? = nil,
        detail: String? = nil
    ) {
        self.kind = kind
        self.id = id
        self.title = title
        self.reason = reason
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.since = since
        self.detail = detail
    }
}

/// Mirrors `DrainStateResponse` in `packages/protocol/src/admin.ts`.
public struct FleetDrainStateDTO: Codable, Equatable, Hashable, Sendable {
    public let restartSupported: Bool
    public let blockers: [FleetDrainBlockerDTO]
    public let durableTurnsHumanEnabled: Bool?
    public let durableTurnsUnattendedEnabled: Bool?
    public let returnToConsoleSupported: Bool?

    public init(
        restartSupported: Bool,
        blockers: [FleetDrainBlockerDTO] = [],
        durableTurnsHumanEnabled: Bool? = nil,
        durableTurnsUnattendedEnabled: Bool? = nil,
        returnToConsoleSupported: Bool? = nil
    ) {
        self.restartSupported = restartSupported
        self.blockers = blockers
        self.durableTurnsHumanEnabled = durableTurnsHumanEnabled
        self.durableTurnsUnattendedEnabled = durableTurnsUnattendedEnabled
        self.returnToConsoleSupported = returnToConsoleSupported
    }

    public var isBlocked: Bool {
        !blockers.isEmpty
    }
}

/// Strict PA-69 restart request body: carries ONLY `force`.
///
/// Never add image, version, tag, URL, or artifact fields here — the server
/// never replaces its own code; its supervisor handles restarts on whatever
/// unit/image was configured at deploy time.
public struct FleetRestartRequestBody: Encodable, Equatable, Sendable {
    public let force: Bool

    private enum CodingKeys: String, CodingKey {
        case force
    }

    public init(force: Bool) {
        self.force = force
    }
}

/// Mirrors `RestartAcceptedResponse` in `packages/protocol/src/admin.ts`.
public struct FleetRestartAcceptedDTO: Codable, Equatable, Sendable {
    public let accepted: Bool
    public let forced: Bool
    public let overridden: [FleetDrainBlockerDTO]
    public let exitCode: Int

    public init(accepted: Bool, forced: Bool, overridden: [FleetDrainBlockerDTO], exitCode: Int) {
        self.accepted = accepted
        self.forced = forced
        self.overridden = overridden
        self.exitCode = exitCode
    }
}

/// Proof token that BOTH steps of the 2-step destructive restart confirmation
/// succeeded while App Lock was inactive.
public struct FleetRestartConfirmationToken: Equatable, Sendable {
    public let hostID: String?
    public let targetHostName: String
    public let force: Bool

    internal init(hostID: String?, targetHostName: String, force: Bool) {
        self.hostID = hostID
        self.targetHostName = targetHostName
        self.force = force
    }
}

public enum FleetRestartConfirmationGate {
    public static func verify(
        hostID: String?,
        targetHostName: String,
        force: Bool,
        isLocked: Bool,
        step1WarningReviewed: Bool,
        step2DestructiveConfirmed: Bool
    ) -> Result<FleetRestartConfirmationToken, NativeFleetAdminError> {
        guard AppLockPolicy.allowsFleetAdminMutation(isLocked: isLocked) else {
            return .failure(.appLocked)
        }
        let cleanedName = targetHostName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedName.isEmpty else {
            return .failure(.confirmationRequired("Target host name is required before restarting."))
        }
        guard step1WarningReviewed && step2DestructiveConfirmed else {
            return .failure(.confirmationRequired("Complete both destructive confirmation steps before restarting \(cleanedName)."))
        }
        return .success(FleetRestartConfirmationToken(
            hostID: hostID,
            targetHostName: cleanedName,
            force: force
        ))
    }
}

/// Combined health, drift, sessions, and drain summary for one host (Hub backend or standalone).
public struct FleetAdminHostSummary: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    /// Nil for standalone server; non-nil Hub host slug for `/h/<hostId>/api/...`.
    public let hubHostID: String?
    public let label: String
    public let baseUrl: String
    public let enabled: Bool
    public let isDefault: Bool
    public let online: Bool
    public let version: String?
    public let protocolRange: ProtocolRange?
    public let uptimeSeconds: Double?
    public let lastCheckedAt: Int64?
    public let error: String?
    public let runningSessions: Int?
    public let pendingApprovalsCount: Int
    public let platform: String?
    public let arch: String?
    public let identityChanged: Bool
    public let compatibility: FleetHostCompatibility
    public let drift: FleetVersionDrift
    public let versionStatus: FleetHostVersionStatus
    public var drainState: FleetDrainStateDTO?

    public init(
        id: String,
        hubHostID: String?,
        label: String,
        baseUrl: String,
        enabled: Bool = true,
        isDefault: Bool = false,
        online: Bool,
        version: String? = nil,
        protocolRange: ProtocolRange? = nil,
        uptimeSeconds: Double? = nil,
        lastCheckedAt: Int64? = nil,
        error: String? = nil,
        runningSessions: Int? = nil,
        pendingApprovalsCount: Int = 0,
        platform: String? = nil,
        arch: String? = nil,
        identityChanged: Bool = false,
        compatibility: FleetHostCompatibility,
        drift: FleetVersionDrift,
        versionStatus: FleetHostVersionStatus,
        drainState: FleetDrainStateDTO? = nil
    ) {
        self.id = id
        self.hubHostID = hubHostID
        self.label = label
        self.baseUrl = ZeroSecretRedactor.sanitizeURLForDisplay(baseUrl)
        self.enabled = enabled
        self.isDefault = isDefault
        self.online = online
        self.version = version
        self.protocolRange = protocolRange
        self.uptimeSeconds = uptimeSeconds
        self.lastCheckedAt = lastCheckedAt
        self.error = ZeroSecretRedactor.redactOptional(error)
        self.runningSessions = runningSessions.map { max(0, $0) }
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
        self.platform = platform
        self.arch = arch
        self.identityChanged = identityChanged
        self.compatibility = compatibility
        self.drift = drift
        self.versionStatus = versionStatus
        self.drainState = drainState
    }
}

// MARK: - Closed-Enum Agent CLI Installer / Updater Models

/// Strict closed-enum set of installable/updatable coding agent CLI identifiers.
///
/// Mirrors `INSTALLABLE_AGENT_IDS` in `packages/protocol/src/agent-install.ts`
/// (`claude`, `codex`, `opencode`, `agy`, `pi`).
///
/// The iOS/macOS client NEVER sends raw executable paths, argv arrays, shell
/// snippets, npm package names, or installer URLs — only an ID from this closed
/// enum plus an `AgentInstallAction`.
public enum InstallableAgentCLIID: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case claude
    case codex
    case opencode
    case agy
    case pi

    public var id: String { rawValue }

    public var defaultDisplayName: String {
        switch self {
        case .claude: return "Claude Code"
        case .codex: return "Codex"
        case .opencode: return "opencode"
        case .agy: return "Antigravity CLI"
        case .pi: return "pi"
        }
    }

    /// Strictly parses an exact lowercase closed-enum ID, rejecting paths, spaces,
    /// flags, npm scopes, or any unknown identifier.
    public static func parse(_ raw: String) -> InstallableAgentCLIID? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed == raw,
              !trimmed.isEmpty,
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains(" "),
              !trimmed.contains("@") else {
            return nil
        }
        return InstallableAgentCLIID(rawValue: trimmed)
    }
}

/// Closed-enum action sent to `POST [/h/<hostId>]/api/agents/install`.
public enum AgentInstallAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case install
    case update
    case removePrefixCopy = "remove-prefix-copy"

    public var displayLabel: String {
        switch self {
        case .install: return "Install"
        case .update: return "Update"
        case .removePrefixCopy: return "Remove Legacy Copy"
        }
    }
}

/// Strict request body for `POST [/h/<hostId>]/api/agents/install`.
/// Contains ONLY closed-enum `id` and `target` — never an executable, argv, or URL.
public struct AgentInstallRequestBody: Encodable, Equatable, Sendable {
    public let id: InstallableAgentCLIID
    public let target: AgentInstallAction

    private enum CodingKeys: String, CodingKey {
        case id
        case target
    }

    public init(id: InstallableAgentCLIID, target: AgentInstallAction) {
        self.id = id
        self.target = target
    }
}

public enum AgentCLISetupState: String, Codable, Equatable, Hashable, Sendable {
    case notInstalled = "not-installed"
    case signedOut = "signed-out"
    case ready
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = AgentCLISetupState(rawValue: raw) ?? .unknown
    }

    public var displayLabel: String {
        switch self {
        case .notInstalled: return "Not Installed"
        case .signedOut: return "Signed Out"
        case .ready: return "Ready"
        case .unknown: return "Unknown"
        }
    }
}

/// Combined catalog + installed/available version status for one closed-enum CLI.
public struct AgentCLIStatusItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: InstallableAgentCLIID
    public let displayName: String
    public let method: String
    public let source: String
    public let updateDescription: String
    public let unavailableReason: String?
    public let notes: [String]
    public let available: Bool
    public let setupState: AgentCLISetupState
    public let setupDetail: String?
    public let installedVersion: String?
    public let latestVersion: String?
    public let hasUpdate: Bool
    public let officialInstall: Bool?
    public let otherCopiesCount: Int
    public let hasRemovablePrefixCopy: Bool
    public let binOverridden: Bool
    public let lastInstallOk: Bool?
    public let lastInstallError: String?

    public init(
        id: InstallableAgentCLIID,
        displayName: String,
        method: String,
        source: String,
        updateDescription: String = "",
        unavailableReason: String? = nil,
        notes: [String] = [],
        available: Bool = false,
        setupState: AgentCLISetupState = .unknown,
        setupDetail: String? = nil,
        installedVersion: String? = nil,
        latestVersion: String? = nil,
        hasUpdate: Bool = false,
        officialInstall: Bool? = nil,
        otherCopiesCount: Int = 0,
        hasRemovablePrefixCopy: Bool = false,
        binOverridden: Bool = false,
        lastInstallOk: Bool? = nil,
        lastInstallError: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.method = method
        self.source = ZeroSecretRedactor.sanitizeURLForDisplay(source)
        self.updateDescription = updateDescription
        self.unavailableReason = ZeroSecretRedactor.redactOptional(unavailableReason)
        self.notes = notes
        self.available = available
        self.setupState = setupState
        self.setupDetail = ZeroSecretRedactor.redactOptional(setupDetail)
        self.installedVersion = installedVersion
        self.latestVersion = latestVersion
        self.hasUpdate = hasUpdate
        self.officialInstall = officialInstall
        self.otherCopiesCount = max(0, otherCopiesCount)
        self.hasRemovablePrefixCopy = hasRemovablePrefixCopy
        self.binOverridden = binOverridden
        self.lastInstallOk = lastInstallOk
        self.lastInstallError = ZeroSecretRedactor.redactOptional(lastInstallError)
    }

    public var isInstallSupported: Bool {
        method != "unavailable"
    }

    public var primaryAction: AgentInstallAction {
        available ? .update : .install
    }
}

/// Decoded SSE event from `POST [/h/<hostId>]/api/agents/install`.
public enum AgentInstallProgressEvent: Equatable, Sendable {
    case started(
        id: InstallableAgentCLIID,
        source: String,
        action: AgentInstallAction,
        version: String?,
        attached: Bool
    )
    case log(seq: Int, text: String, truncated: Bool)
    case finished(ok: Bool, error: String?, setupState: AgentCLISetupState)
}

/// Resilient SSE parser for `AgentInstallEvent` frames, redacting any secret-like
/// patterns from streamed installer logs before storing in memory.
public struct AgentInstallSSEParser: Sendable {
    private var dataLines: [String] = []

    public init() {}

    public mutating func feedLine(_ rawLine: String) -> AgentInstallProgressEvent? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            return nil
        }
        if line.hasPrefix("data:") {
            var payload = String(line.dropFirst("data:".count))
            if payload.hasPrefix(" ") {
                payload.removeFirst()
            }
            dataLines.append(payload)
            if dataLines.count == 1,
               let data = payload.data(using: .utf8),
               let parsed = Self.parseJSON(data) {
                dataLines.removeAll(keepingCapacity: true)
                return parsed
            }
        }
        return nil
    }

    public mutating func flush() -> AgentInstallProgressEvent? {
        guard !dataLines.isEmpty else { return nil }
        let joined = dataLines.joined(separator: "\n")
        dataLines.removeAll(keepingCapacity: true)
        guard let data = joined.data(using: .utf8) else { return nil }
        return Self.parseJSON(data)
    }

    public static func parseJSON(_ data: Data) -> AgentInstallProgressEvent? {
        struct Envelope: Decodable {
            let kind: String
            let id: String?
            let source: String?
            let packageName: String?
            let action: String?
            let version: String?
            let attached: Bool?
            let seq: Int?
            let text: String?
            let truncated: Bool?
            let ok: Bool?
            let error: String?
            let setupState: AgentCLISetupState?
        }

        guard let env = try? JSONDecoder().decode(Envelope.self, from: data) else {
            return nil
        }
        switch env.kind {
        case "install_started":
            guard let rawID = env.id,
                  let cliID = InstallableAgentCLIID.parse(rawID),
                  let rawAction = env.action,
                  let action = AgentInstallAction(rawValue: rawAction) else {
                return nil
            }
            let src = ZeroSecretRedactor.sanitizeURLForDisplay(env.source ?? env.packageName ?? "")
            return .started(
                id: cliID,
                source: src,
                action: action,
                version: env.version,
                attached: env.attached ?? false
            )

        case "install_log":
            let text = ZeroSecretRedactor.redact(env.text ?? "")
            return .log(
                seq: env.seq ?? 0,
                text: text,
                truncated: env.truncated ?? false
            )

        case "install_finished":
            return .finished(
                ok: env.ok ?? false,
                error: ZeroSecretRedactor.redactOptional(env.error),
                setupState: env.setupState ?? .unknown
            )

        default:
            return nil
        }
    }
}

/// Strictly in-memory live progress state for an in-flight or recently completed
/// agent CLI install/update job, scoped to a specific target host (bounded log
/// ring; wiped on lock/logout/switch).
public struct AgentInstallLiveJobState: Equatable, Sendable {
    public static let maxLogLines = 300

    public let hostID: String?
    public let hostLabel: String?
    public let cliID: InstallableAgentCLIID
    public let action: AgentInstallAction
    public var source: String
    public var isRunning: Bool
    public var attachedToExisting: Bool
    public var lastSeq: Int
    public var truncated: Bool
    public var logLines: [String]
    public var finishedOK: Bool?
    public var errorMessage: String?
    public var finalSetupState: AgentCLISetupState?

    public init(
        hostID: String? = nil,
        hostLabel: String? = nil,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        source: String = "",
        isRunning: Bool = true,
        attachedToExisting: Bool = false,
        lastSeq: Int = 0,
        truncated: Bool = false,
        logLines: [String] = [],
        finishedOK: Bool? = nil,
        errorMessage: String? = nil,
        finalSetupState: AgentCLISetupState? = nil
    ) {
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.cliID = cliID
        self.action = action
        self.source = source
        self.isRunning = isRunning
        self.attachedToExisting = attachedToExisting
        self.lastSeq = lastSeq
        self.truncated = truncated
        self.logLines = logLines
        self.finishedOK = finishedOK
        self.errorMessage = errorMessage
        self.finalSetupState = finalSetupState
    }

    public mutating func apply(_ event: AgentInstallProgressEvent) {
        switch event {
        case .started(_, let src, _, _, let attached):
            if !src.isEmpty { source = src }
            attachedToExisting = attached
            isRunning = true

        case .log(let seq, let text, let wasTruncated):
            lastSeq = max(lastSeq, seq)
            if wasTruncated { truncated = true }
            let splitLines = text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .components(separatedBy: "\n")
                .filter { !$0.isEmpty }
            for line in splitLines {
                logLines.append(ZeroSecretRedactor.redact(line))
            }
            if logLines.count > Self.maxLogLines {
                logLines.removeFirst(logLines.count - Self.maxLogLines)
                truncated = true
            }

        case .finished(let ok, let error, let setupState):
            isRunning = false
            finishedOK = ok
            errorMessage = ZeroSecretRedactor.redactOptional(error)
            finalSetupState = setupState
        }
    }
}

// MARK: - Zero-Secret Providers, Models & MCP Health Inspector Models

public enum ProviderHealthStatus: String, Equatable, Hashable, Sendable {
    case healthy
    case degraded
    case unreadableKey
    case unconfigured

    public var displayLabel: String {
        switch self {
        case .healthy: return "Healthy"
        case .degraded: return "Degraded"
        case .unreadableKey: return "Key Unreadable"
        case .unconfigured: return "Not Configured"
        }
    }
}

/// Strictly zero-secret view model for a configured Pocket Agent LLM provider.
/// Never carries an API key, OAuth token, or secret ciphertext.
public struct InspectedLLMProviderItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let kind: String
    public let baseUrl: String
    public let endpoints: [String]
    public let hasApiKey: Bool
    public let keyUnreadable: Bool
    public let allowUnattended: Bool
    public let authMode: String?
    public let planType: String?
    public let lastTestedAt: Int64?
    public let lastError: String?
    public let healthStatus: ProviderHealthStatus

    public init(
        id: String,
        label: String,
        kind: String,
        baseUrl: String,
        endpoints: [String] = [],
        hasApiKey: Bool,
        keyUnreadable: Bool = false,
        allowUnattended: Bool = false,
        authMode: String? = nil,
        planType: String? = nil,
        lastTestedAt: Int64? = nil,
        lastError: String? = nil
    ) {
        self.id = id
        self.label = ZeroSecretRedactor.redact(label)
        self.kind = kind
        self.baseUrl = ZeroSecretRedactor.sanitizeURLForDisplay(baseUrl)
        self.endpoints = endpoints
        self.hasApiKey = hasApiKey
        self.keyUnreadable = keyUnreadable
        self.allowUnattended = allowUnattended
        self.authMode = authMode
        self.planType = ZeroSecretRedactor.redactOptional(planType)
        self.lastTestedAt = lastTestedAt
        let scrubbedError = ZeroSecretRedactor.redactOptional(lastError)
        self.lastError = scrubbedError

        if keyUnreadable {
            self.healthStatus = .unreadableKey
        } else if scrubbedError != nil {
            self.healthStatus = .degraded
        } else if hasApiKey || authMode != nil || kind == "ollama" || kind == "live-stt" || kind == "openai-compatible" {
            self.healthStatus = .healthy
        } else {
            self.healthStatus = .unconfigured
        }
    }
}

/// Strictly zero-secret view model for a Custom Claude Code provider profile.
/// Never carries an API key.
public struct InspectedCustomClaudeProfileItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let providerKind: String
    public let baseUrl: String
    public let models: [String]
    public let defaultModel: String
    public let smallModel: String?
    public let allowUnattended: Bool
    public let supportsEffort: Bool

    public init(
        id: String,
        name: String,
        providerKind: String,
        baseUrl: String,
        models: [String],
        defaultModel: String,
        smallModel: String? = nil,
        allowUnattended: Bool = false,
        supportsEffort: Bool = true
    ) {
        self.id = id
        self.name = ZeroSecretRedactor.redact(name)
        self.providerKind = providerKind
        self.baseUrl = ZeroSecretRedactor.sanitizeURLForDisplay(baseUrl)
        self.models = models.map { ZeroSecretRedactor.redact($0) }
        self.defaultModel = ZeroSecretRedactor.redact(defaultModel)
        self.smallModel = ZeroSecretRedactor.redactOptional(smallModel)
        self.allowUnattended = allowUnattended
        self.supportsEffort = supportsEffort
    }
}

/// Read-only summary of a configured Pocket Agent model.
public struct InspectedModelSummaryItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let providerId: String
    public let modelId: String
    public let label: String
    public let capabilities: [String]
    public let supportsEffort: Bool
    public let contextWindow: Int?
    public let defaultForAgents: [String]

    public init(
        id: String,
        providerId: String,
        modelId: String,
        label: String,
        capabilities: [String] = ["chat"],
        supportsEffort: Bool = true,
        contextWindow: Int? = nil,
        defaultForAgents: [String] = []
    ) {
        self.id = id
        self.providerId = providerId
        self.modelId = ZeroSecretRedactor.redact(modelId)
        self.label = ZeroSecretRedactor.redact(label)
        self.capabilities = capabilities.isEmpty ? ["chat"] : capabilities
        self.supportsEffort = supportsEffort
        self.contextWindow = contextWindow
        self.defaultForAgents = defaultForAgents
    }
}

/// Read-only summary of a coding agent's default model/effort configuration.
public struct InspectedAgentDefaultModelItem: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { agentID }
    public let agentID: String
    public let displayName: String
    public let available: Bool
    public let defaultModel: String?
    public let defaultEffort: String?

    public init(
        agentID: String,
        displayName: String,
        available: Bool,
        defaultModel: String?,
        defaultEffort: String?
    ) {
        self.agentID = agentID
        self.displayName = ZeroSecretRedactor.redact(displayName)
        self.available = available
        self.defaultModel = ZeroSecretRedactor.redactOptional(defaultModel)
        self.defaultEffort = ZeroSecretRedactor.redactOptional(defaultEffort)
    }
}

public enum MCPServerHealthState: String, Equatable, Hashable, Sendable {
    case connected
    case degraded
    case cooldown
    case disabled
    case neverConnected

    public var displayLabel: String {
        switch self {
        case .connected: return "Connected"
        case .degraded: return "Degraded"
        case .cooldown: return "Cooldown"
        case .disabled: return "Disabled"
        case .neverConnected: return "Not Tested"
        }
    }
}

/// Strictly zero-secret view model for an outbound MCP server registry.
/// Carries auth *kind* (`none`/`bearer`/`header`) and optional header *name*,
/// NEVER any bearer token, header value, or secret.
public struct InspectedMCPServerItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let description: String?
    public let transport: String
    public let url: String
    public let authKind: String
    public let headerName: String?
    public let enabled: Bool
    public let toolCount: Int
    public let lastConnectedAt: Int64?
    public let lastError: String?
    public let cooldownUntil: Int64?
    public let protocolEra: String?
    public let protocolVersion: String?
    public let healthState: MCPServerHealthState

    public init(
        id: String,
        name: String,
        description: String? = nil,
        transport: String,
        url: String,
        authKind: String,
        headerName: String? = nil,
        enabled: Bool,
        toolCount: Int,
        lastConnectedAt: Int64? = nil,
        lastError: String? = nil,
        cooldownUntil: Int64? = nil,
        protocolEra: String? = nil,
        protocolVersion: String? = nil,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.id = id
        self.name = ZeroSecretRedactor.redact(name)
        self.description = ZeroSecretRedactor.redactOptional(description)
        self.transport = transport
        self.url = ZeroSecretRedactor.sanitizeURLForDisplay(url)
        self.authKind = authKind
        self.headerName = ZeroSecretRedactor.redactOptional(headerName)
        self.enabled = enabled
        self.toolCount = max(0, toolCount)
        self.lastConnectedAt = lastConnectedAt
        let scrubbedError = ZeroSecretRedactor.redactOptional(lastError)
        self.lastError = scrubbedError
        self.cooldownUntil = cooldownUntil
        self.protocolEra = protocolEra
        self.protocolVersion = protocolVersion

        if !enabled {
            self.healthState = .disabled
        } else if let cooldownUntil, cooldownUntil > nowMs {
            self.healthState = .cooldown
        } else if scrubbedError != nil {
            self.healthState = .degraded
        } else if lastConnectedAt != nil {
            self.healthState = .connected
        } else {
            self.healthState = .neverConnected
        }
    }

    public var authBadgeLabel: String {
        switch authKind {
        case "bearer": return "Bearer (hidden)"
        case "header":
            if let headerName, !headerName.isEmpty {
                return "Header: \(headerName) (hidden)"
            }
            return "Header (hidden)"
        default: return "No Auth"
        }
    }
}

/// Strictly memory-only read-only snapshot of Providers, Custom Claude profiles,
/// Default Models, and outbound MCP servers for one host.
public struct ProvidersAndMCPHealthSnapshot: Equatable, Sendable {
    public let providers: [InspectedLLMProviderItem]
    public let customClaudeProfiles: [InspectedCustomClaudeProfileItem]
    public let models: [InspectedModelSummaryItem]
    public let agentDefaultModels: [InspectedAgentDefaultModelItem]
    public let mcpServers: [InspectedMCPServerItem]
    public let encryptionAvailable: Bool?
    public let partialWarnings: [String]

    public init(
        providers: [InspectedLLMProviderItem] = [],
        customClaudeProfiles: [InspectedCustomClaudeProfileItem] = [],
        models: [InspectedModelSummaryItem] = [],
        agentDefaultModels: [InspectedAgentDefaultModelItem] = [],
        mcpServers: [InspectedMCPServerItem] = [],
        encryptionAvailable: Bool? = nil,
        partialWarnings: [String] = []
    ) {
        self.providers = providers
        self.customClaudeProfiles = customClaudeProfiles
        self.models = models
        self.agentDefaultModels = agentDefaultModels
        self.mcpServers = mcpServers
        self.encryptionAvailable = encryptionAvailable
        self.partialWarnings = partialWarnings.map { ZeroSecretRedactor.redact($0) }
    }

    public var isEmpty: Bool {
        providers.isEmpty
            && customClaudeProfiles.isEmpty
            && models.isEmpty
            && agentDefaultModels.isEmpty
            && mcpServers.isEmpty
    }
}

// MARK: - Errors

public enum NativeFleetAdminError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case signedOut
    case hostSelectionRequired
    case confirmationRequired(String)
    case invalidAgentID
    case restartUnsupported(String)
    case drainBlocked(message: String, blockers: [FleetDrainBlockerDTO])
    case conflict(String)
    case crossOriginRedirectRefused
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to open the Fleet Admin Console."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .signedOut:
            return "Sign in required to manage hosts, agent CLIs, and providers."
        case .hostSelectionRequired:
            return "Select a Hub host to inspect drain state, update CLIs, or check providers."
        case .confirmationRequired(let msg):
            return msg
        case .invalidAgentID:
            return "Only closed-enum agent CLI identifiers may be installed or updated."
        case .restartUnsupported(let msg):
            return msg.isEmpty
                ? "This server is not running under a supervisor that supports remote restart."
                : msg
        case .drainBlocked(let message, _):
            return message.isEmpty ? "Active work is blocking a clean restart." : message
        case .conflict(let msg):
            return msg.isEmpty ? "Another operation is already in progress." : msg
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

// MARK: - Strict Request Builders

public enum NativeFleetAdminRequestBuilder {
    public static func hubHostsRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(baseURLString: baseURLString, path: "/api/hub/hosts", cookieHeader: cookieHeader)
    }

    public static func hubAgentsSummaryRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(baseURLString: baseURLString, path: "/api/hub/agents/summary", cookieHeader: cookieHeader)
    }

    /// Builds `GET /health` (standalone) or `GET /h/<hostId>/health` (Hub).
    ///
    /// On a Hub, `/h/<hostId>/health` proxies straight to the backend's live `/health`
    /// endpoint (`apps/hub/src/proxy/allowlist.ts`) and requires the Hub session cookie
    /// (`apps/hub/src/app.ts`), avoiding the Hub registry's 30 s cached `online` flag.
    public static func healthRequest(
        baseURLString: String,
        hostID: String? = nil,
        cookieHeader: String? = nil
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        guard let url = URL(string: "\(normalized)\(prefix)/health") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        return req
    }

    public static func hostsInfoRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/hosts", cookieHeader: cookieHeader)
    }

    public static func drainStateRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/admin/drain-state", cookieHeader: cookieHeader)
    }

    /// Strict PA-69 restart request: body encodes ONLY `{"force": <Bool>}`.
    public static func restartRequest(
        baseURLString: String,
        hostID: String?,
        force: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/admin/restart",
            body: FleetRestartRequestBody(force: force),
            cookieHeader: cookieHeader
        )
    }

    public static func installableAgentsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/agents/installable", cookieHeader: cookieHeader)
    }

    public static func agentsListRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/agents", cookieHeader: cookieHeader)
    }

    public static func refreshAgentsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        struct EmptyBody: Encodable {}
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/agents/refresh",
            body: EmptyBody(),
            cookieHeader: cookieHeader,
            timeoutInterval: 45
        )
    }

    /// Strict closed-enum install/update request: body encodes ONLY `{"id": ..., "target": ...}`.
    public static func installOrUpdateAgentRequest(
        baseURLString: String,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        afterSeq: Int = 0,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let query = afterSeq > 0 ? "?afterSeq=\(afterSeq)" : ""
        guard var req = makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/agents/install\(query)",
            body: AgentInstallRequestBody(id: cliID, target: action),
            cookieHeader: cookieHeader,
            timeoutInterval: 600
        ) else {
            return nil
        }
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return req
    }

    public static func plannerProvidersRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/providers", cookieHeader: cookieHeader)
    }

    public static func plannerModelsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/models", cookieHeader: cookieHeader)
    }

    public static func plannerWorkspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/workspaces", cookieHeader: cookieHeader)
    }

    public static func customClaudeProvidersRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/custom-claude-providers", cookieHeader: cookieHeader)
    }

    public static func mcpRegistriesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/mcp-registries", cookieHeader: cookieHeader)
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String,
        timeoutInterval: TimeInterval = 15
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let payload = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutInterval)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = payload
        return req
    }
}

// MARK: - Zero-Secret JSON Decoders (Pure, Unit-Tested)

public enum NativeFleetAdminDecoder {
    public static func decodeHostsFromHub(
        hostsData: Data,
        summaryData: Data? = nil,
        clientProtocolVersion: Int = NativeChatProtocolConstants.wsProtocolVersion
    ) throws -> [FleetAdminHostSummary] {
        struct HubHostStatusWire: Decodable {
            let online: Bool
            let version: String?
            let protocolRange: ProtocolRange?
            let lastCheckedAt: Int64?
            let error: String?

            enum CodingKeys: String, CodingKey {
                case online, version, lastCheckedAt, error
                case protocolRange = "protocol"
            }
        }
        struct HubHostEntryWire: Decodable {
            let id: String
            let label: String
            let baseUrl: String
            let enabled: Bool
            let isDefault: Bool
            let identityChanged: Bool?
            let status: HubHostStatusWire
        }
        struct HubHostListWire: Decodable {
            let hosts: [HubHostEntryWire]
            let latestRelease: String?
        }

        let decoded: HubHostListWire
        do {
            decoded = try JSONDecoder().decode(HubHostListWire.self, from: hostsData)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode Hub host list.")
        }

        var runningByHost: [String: Int] = [:]
        var approvalsByHost: [String: Int] = [:]
        if let summaryData {
            struct HostSummaryWire: Decodable {
                let hostId: String
                let summary: InnerSummary?
                struct InnerSummary: Decodable {
                    let runningCount: Int?
                    let waitingApprovalCount: Int?
                }
            }
            struct HubSummaryWire: Decodable {
                let hosts: [HostSummaryWire]?
            }
            if let summary = try? JSONDecoder().decode(HubSummaryWire.self, from: summaryData),
               let entries = summary.hosts {
                for entry in entries {
                    if let r = entry.summary?.runningCount {
                        runningByHost[entry.hostId] = r
                    }
                    if let a = entry.summary?.waitingApprovalCount {
                        approvalsByHost[entry.hostId] = a
                    }
                }
            }
        }

        let latestVersion = decoded.latestRelease
            ?? FleetSemver.latestKnownVersion(decoded.hosts.map { $0.status.version })

        return decoded.hosts.map { entry in
            let compat = FleetHostCompatibility.negotiate(
                clientVersion: clientProtocolVersion,
                hostRange: entry.status.online ? entry.status.protocolRange : nil
            )
            let drift = FleetVersionDrift.detect(
                hostVersion: entry.status.version,
                latestVersion: latestVersion
            )
            let versionStatus = FleetHostVersionStatus.resolve(compatibility: compat, drift: drift)
            return FleetAdminHostSummary(
                id: entry.id,
                hubHostID: entry.id,
                label: entry.label,
                baseUrl: entry.baseUrl,
                enabled: entry.enabled,
                isDefault: entry.isDefault,
                online: entry.status.online,
                version: entry.status.version,
                protocolRange: entry.status.protocolRange,
                uptimeSeconds: nil,
                lastCheckedAt: entry.status.lastCheckedAt,
                error: entry.status.error,
                runningSessions: runningByHost[entry.id],
                pendingApprovalsCount: approvalsByHost[entry.id] ?? 0,
                platform: nil,
                arch: nil,
                identityChanged: entry.identityChanged ?? false,
                compatibility: compat,
                drift: drift,
                versionStatus: versionStatus,
                drainState: nil
            )
        }
    }

    public static func decodeStandaloneHost(
        profile: ServerProfile,
        health: HealthPayload?,
        hostsInfoData: Data?,
        drainState: FleetDrainStateDTO?,
        clientProtocolVersion: Int = NativeChatProtocolConstants.wsProtocolVersion
    ) -> FleetAdminHostSummary {
        struct HostInfoWire: Decodable {
            let id: String
            let name: String
            let version: String
            let protocolRange: ProtocolRange
            let online: Bool
            let runningSessions: Int?
            let platform: String?
            let arch: String?

            enum CodingKeys: String, CodingKey {
                case id, name, version, online, runningSessions, platform, arch
                case protocolRange = "protocol"
            }
        }
        struct HostListWire: Decodable {
            let hosts: [HostInfoWire]
        }

        let hostInfo = hostsInfoData
            .flatMap { try? JSONDecoder().decode(HostListWire.self, from: $0) }?
            .hosts
            .first

        let version = hostInfo?.version ?? health?.version
        let protocolRange = hostInfo?.protocolRange ?? health?.protocolRange
        let online = (hostInfo?.online ?? false) || (health?.status == "ok")
        let compat = FleetHostCompatibility.negotiate(
            clientVersion: clientProtocolVersion,
            hostRange: online ? protocolRange : nil
        )
        let drift = FleetVersionDrift.detect(hostVersion: version, latestVersion: version)
        let status = FleetHostVersionStatus.resolve(compatibility: compat, drift: drift)

        return FleetAdminHostSummary(
            id: hostInfo?.id ?? profile.id.uuidString,
            hubHostID: nil,
            label: hostInfo?.name.isEmpty == false ? hostInfo!.name : profile.name,
            baseUrl: profile.urlString,
            enabled: true,
            isDefault: true,
            online: online,
            version: version,
            protocolRange: protocolRange,
            uptimeSeconds: health?.uptimeSeconds,
            lastCheckedAt: Int64(Date().timeIntervalSince1970 * 1000),
            error: online ? nil : "Host did not respond to health check.",
            runningSessions: hostInfo?.runningSessions,
            pendingApprovalsCount: drainState?.blockers.filter { $0.reason == .awaitingApproval }.count ?? 0,
            platform: hostInfo?.platform,
            arch: hostInfo?.arch,
            identityChanged: false,
            compatibility: compat,
            drift: drift,
            versionStatus: status,
            drainState: drainState
        )
    }

    public static func decodeAgentCLIStatuses(
        installableData: Data,
        agentsData: Data?
    ) throws -> [AgentCLIStatusItem] {
        struct InstallableWire: Decodable {
            let id: String
            let displayName: String
            let method: String
            let source: String
            let updateDescription: String?
            let unavailableReason: String?
            let notes: [String]?
        }
        struct InstallableListWire: Decodable {
            let agents: [InstallableWire]
        }
        struct BinaryCopyWire: Decodable {
            let kind: String
        }
        struct AgentInfoWire: Decodable {
            let id: String
            let displayName: String
            let available: Bool
            let setupState: AgentCLISetupState?
            let setupDetail: String?
            let installedVersion: String?
            let latestVersion: String?
            let hasUpdate: Bool?
            let officialInstall: Bool?
            let otherCopies: [BinaryCopyWire]?
            let binOverridden: Bool?
            let lastInstallOk: Bool?
            let lastInstallError: String?
        }
        struct AgentListWire: Decodable {
            let agents: [AgentInfoWire]
        }

        let catalog: InstallableListWire
        do {
            catalog = try JSONDecoder().decode(InstallableListWire.self, from: installableData)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode installable agent CLI catalog.")
        }

        var infoByID: [String: AgentInfoWire] = [:]
        if let agentsData,
           let parsedAgents = try? JSONDecoder().decode(AgentListWire.self, from: agentsData) {
            for agent in parsedAgents.agents {
                infoByID[agent.id] = agent
            }
        }

        var items: [AgentCLIStatusItem] = []
        for entry in catalog.agents {
            // Closed-enum enforcement: ignore any unknown or unsafe CLI id.
            guard let cliID = InstallableAgentCLIID.parse(entry.id) else {
                continue
            }
            let info = infoByID[cliID.rawValue]
            let otherCopies = info?.otherCopies ?? []
            items.append(AgentCLIStatusItem(
                id: cliID,
                displayName: entry.displayName.isEmpty ? cliID.defaultDisplayName : entry.displayName,
                method: entry.method,
                source: entry.source,
                updateDescription: entry.updateDescription ?? "",
                unavailableReason: entry.unavailableReason,
                notes: entry.notes ?? [],
                available: info?.available ?? false,
                setupState: info?.setupState ?? (info?.available == true ? .unknown : .notInstalled),
                setupDetail: info?.setupDetail,
                installedVersion: info?.installedVersion,
                latestVersion: info?.latestVersion,
                hasUpdate: info?.hasUpdate ?? false,
                officialInstall: info?.officialInstall,
                otherCopiesCount: otherCopies.count,
                hasRemovablePrefixCopy: otherCopies.contains { $0.kind == "install-prefix" },
                binOverridden: info?.binOverridden ?? false,
                lastInstallOk: info?.lastInstallOk,
                lastInstallError: info?.lastInstallError
            ))
        }
        return items
    }

    /// Decodes strictly zero-secret LLM provider rows, dropping any unknown/secret
    /// JSON keys and scrubbing URLs and error strings.
    public static func decodeLLMProviders(
        from data: Data
    ) throws -> (providers: [InspectedLLMProviderItem], encryptionAvailable: Bool?) {
        struct ProviderWire: Decodable {
            let id: String
            let label: String
            let kind: String
            let baseUrl: String
            let endpoints: [String]?
            let hasApiKey: Bool
            let keyUnreadable: Bool?
            let allowUnattended: Bool?
            let authMode: String?
            let planType: String?
            let lastTestedAt: Int64?
            let lastError: String?
        }
        struct ResponseWire: Decodable {
            let providers: [ProviderWire]
            let encryptionAvailable: Bool?
        }

        let decoded: ResponseWire
        do {
            decoded = try JSONDecoder().decode(ResponseWire.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode configured LLM providers.")
        }

        let items = decoded.providers.map { p in
            InspectedLLMProviderItem(
                id: p.id,
                label: p.label,
                kind: p.kind,
                baseUrl: p.baseUrl,
                endpoints: p.endpoints ?? [],
                hasApiKey: p.hasApiKey,
                keyUnreadable: p.keyUnreadable ?? false,
                allowUnattended: p.allowUnattended ?? false,
                authMode: p.authMode,
                planType: p.planType,
                lastTestedAt: p.lastTestedAt,
                lastError: p.lastError
            )
        }
        return (items, decoded.encryptionAvailable)
    }

    /// Decodes strictly zero-secret Custom Claude Code provider profiles.
    public static func decodeCustomClaudeProfiles(
        from data: Data
    ) throws -> [InspectedCustomClaudeProfileItem] {
        struct CustomClaudeWire: Decodable {
            let id: String
            let name: String
            let providerKind: String
            let baseUrl: String
            let models: [String]
            let defaultModel: String
            let smallModel: String?
            let allowUnattended: Bool?
            let supportsEffort: Bool?
        }
        struct ResponseWire: Decodable {
            let providers: [CustomClaudeWire]
        }

        let decoded: ResponseWire
        do {
            decoded = try JSONDecoder().decode(ResponseWire.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode custom Claude profiles.")
        }

        return decoded.providers.map { p in
            InspectedCustomClaudeProfileItem(
                id: p.id,
                name: p.name,
                providerKind: p.providerKind,
                baseUrl: p.baseUrl,
                models: p.models,
                defaultModel: p.defaultModel,
                smallModel: p.smallModel,
                allowUnattended: p.allowUnattended ?? false,
                supportsEffort: p.supportsEffort ?? true
            )
        }
    }

    /// Decodes configured Pocket Agent models and annotates which Pocket Agents
    /// select each model as their default.
    public static func decodePlannerModels(
        modelsData: Data,
        workspacesData: Data? = nil
    ) throws -> [InspectedModelSummaryItem] {
        struct ModelWire: Decodable {
            let id: String
            let providerId: String
            let modelId: String
            let label: String
            let capabilities: [String]?
            let supportsEffort: Bool?
            let contextWindow: Int?
        }
        struct ModelsResponseWire: Decodable {
            let models: [ModelWire]
        }
        struct WorkspaceWire: Decodable {
            let name: String
            let defaultModelId: String?
        }
        struct WorkspacesResponseWire: Decodable {
            let workspaces: [WorkspaceWire]
        }

        let decoded: ModelsResponseWire
        do {
            decoded = try JSONDecoder().decode(ModelsResponseWire.self, from: modelsData)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode configured models.")
        }

        var defaultAgentsByModelID: [String: [String]] = [:]
        if let workspacesData,
           let ws = try? JSONDecoder().decode(WorkspacesResponseWire.self, from: workspacesData) {
            for workspace in ws.workspaces {
                if let modelID = workspace.defaultModelId, !modelID.isEmpty {
                    defaultAgentsByModelID[modelID, default: []].append(workspace.name)
                }
            }
        }

        return decoded.models.map { m in
            InspectedModelSummaryItem(
                id: m.id,
                providerId: m.providerId,
                modelId: m.modelId,
                label: m.label,
                capabilities: m.capabilities ?? ["chat"],
                supportsEffort: m.supportsEffort ?? true,
                contextWindow: m.contextWindow,
                defaultForAgents: defaultAgentsByModelID[m.id] ?? []
            )
        }
    }

    /// Decodes coding agent default models from `GET [/h/<hostId>]/api/agents`.
    public static func decodeAgentDefaultModels(from agentsData: Data) -> [InspectedAgentDefaultModelItem] {
        struct AgentWire: Decodable {
            let id: String
            let displayName: String
            let available: Bool
            let defaultModel: String?
            let defaultEffort: String?
        }
        struct ResponseWire: Decodable {
            let agents: [AgentWire]
        }
        guard let decoded = try? JSONDecoder().decode(ResponseWire.self, from: agentsData) else {
            return []
        }
        return decoded.agents
            .filter { $0.id != "shell" }
            .map { agent in
                InspectedAgentDefaultModelItem(
                    agentID: agent.id,
                    displayName: agent.displayName,
                    available: agent.available,
                    defaultModel: agent.defaultModel,
                    defaultEffort: agent.defaultEffort
                )
            }
    }

    /// Decodes strictly zero-secret outbound MCP server health rows.
    public static func decodeMCPServers(
        from data: Data,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> [InspectedMCPServerItem] {
        struct RegistryWire: Decodable {
            let id: String
            let name: String
            let description: String?
            let transport: String
            let url: String
            let authKind: String
            let headerName: String?
            let enabled: Bool
            let toolCount: Int
            let lastConnectedAt: Int64?
            let lastError: String?
            let cooldownUntil: Int64?
            let protocolEra: String?
            let protocolVersion: String?
        }
        struct ResponseWire: Decodable {
            let registries: [RegistryWire]
        }

        let decoded: ResponseWire
        do {
            decoded = try JSONDecoder().decode(ResponseWire.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode outbound MCP registries.")
        }

        return decoded.registries.map { reg in
            InspectedMCPServerItem(
                id: reg.id,
                name: reg.name,
                description: reg.description,
                transport: reg.transport,
                url: reg.url,
                authKind: reg.authKind,
                headerName: reg.headerName,
                enabled: reg.enabled,
                toolCount: reg.toolCount,
                lastConnectedAt: reg.lastConnectedAt,
                lastError: reg.lastError,
                cooldownUntil: reg.cooldownUntil,
                protocolEra: reg.protocolEra,
                protocolVersion: reg.protocolVersion,
                nowMs: nowMs
            )
        }
    }
}

// MARK: - Service Protocol & Network Client

public protocol NativeFleetAdminServicing: Sendable {
    func fetchFleetHosts(profile: ServerProfile) async throws -> [FleetAdminHostSummary]

    func fetchDrainState(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> FleetDrainStateDTO

    func probeHealth(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> HealthPayload

    func restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken
    ) async throws -> FleetRestartAcceptedDTO

    func fetchAgentCLIStatuses(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [AgentCLIStatusItem]

    func refreshAgentCLIs(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [AgentCLIStatusItem]

    func installOrUpdateAgentCLI(
        profile: ServerProfile,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        onEvent: @escaping @Sendable (AgentInstallProgressEvent) -> Void
    ) async throws

    func fetchProvidersAndMCPHealth(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> ProvidersAndMCPHealthSnapshot
}

public struct NativeFleetAdminClient: NativeFleetAdminServicing, Sendable {
    private let cookieProvider: SessionCookieProvider
    private let transport: HeadlessHTTPTransport

    public init(
        cookieProvider: SessionCookieProvider,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport()
    ) {
        self.cookieProvider = cookieProvider
        self.transport = transport
    }

    public func fetchFleetHosts(profile: ServerProfile) async throws -> [FleetAdminHostSummary] {
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)

        if profile.kind == .hub {
            guard let hostsReq = NativeFleetAdminRequestBuilder.hubHostsRequest(
                baseURLString: profile.urlString,
                cookieHeader: cookie
            ) else {
                throw NativeFleetAdminError.notConfigured
            }
            let (hostsData, hostsHTTP) = try await perform(request: hostsReq, originGuard: originGuard)
            try validateStatus(hostsHTTP.statusCode, data: hostsData)

            var summaryData: Data?
            if let summaryReq = NativeFleetAdminRequestBuilder.hubAgentsSummaryRequest(
                baseURLString: profile.urlString,
                cookieHeader: cookie
            ),
               let (sData, sHTTP) = try? await perform(request: summaryReq, originGuard: originGuard),
               (200...299).contains(sHTTP.statusCode) {
                summaryData = sData
            }

            return try NativeFleetAdminDecoder.decodeHostsFromHub(
                hostsData: hostsData,
                summaryData: summaryData
            )
        }

        // Standalone server: combine GET /health, GET /api/hosts, and GET /api/admin/drain-state.
        let health = try? await probeHealth(profile: profile, hostID: nil)
        var hostsData: Data?
        if let hostsReq = NativeFleetAdminRequestBuilder.hostsInfoRequest(
            baseURLString: profile.urlString,
            hostID: nil,
            cookieHeader: cookie
        ) {
            let (data, http) = try await perform(request: hostsReq, originGuard: originGuard)
            try validateStatus(http.statusCode, data: data)
            hostsData = data
        }
        let drainState = try? await fetchDrainState(profile: profile, hostID: nil)
        return [
            NativeFleetAdminDecoder.decodeStandaloneHost(
                profile: profile,
                health: health,
                hostsInfoData: hostsData,
                drainState: drainState
            )
        ]
    }

    public func fetchDrainState(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> FleetDrainStateDTO {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeFleetAdminRequestBuilder.drainStateRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(FleetDrainStateDTO.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode host drain state.")
        }
    }

    public func probeHealth(
        profile: ServerProfile,
        hostID: String? = nil
    ) async throws -> HealthPayload {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        guard let url = URL(string: profile.urlString),
              let originGuard = OriginGuard(allowedURL: url) else {
            throw NativeFleetAdminError.notConfigured
        }
        // Hub `/h/<hostId>/health` requires a Hub session cookie (`apps/hub/src/app.ts`).
        let cookie: String?
        if effectiveHost != nil {
            guard let header = await cookieProvider.cookieHeader(for: url),
                  !header.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw NativeFleetAdminError.signedOut
            }
            cookie = header
        } else {
            cookie = nil
        }
        guard let req = NativeFleetAdminRequestBuilder.healthRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)
        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(HealthPayload.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode /health response.")
        }
    }

    public func restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken
    ) async throws -> FleetRestartAcceptedDTO {
        let effectiveHost = try validatedHostID(for: profile, hostID: confirmation.hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeFleetAdminRequestBuilder.restartRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            force: confirmation.force,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (data, http) = try await perform(request: req, originGuard: originGuard)

        if http.statusCode == 409 {
            struct RefusedWire: Decodable {
                struct ErrBody: Decodable {
                    let code: String?
                    let message: String?
                }
                let error: ErrBody?
                let blockers: [FleetDrainBlockerDTO]?
            }
            let refused = try? JSONDecoder().decode(RefusedWire.self, from: data)
            throw NativeFleetAdminError.drainBlocked(
                message: ZeroSecretRedactor.redact(refused?.error?.message ?? "Active work is blocking restart."),
                blockers: refused?.blockers ?? []
            )
        }
        if http.statusCode == 501 {
            let envelope = parseErrorEnvelope(data)
            throw NativeFleetAdminError.restartUnsupported(ZeroSecretRedactor.redact(envelope.message ?? ""))
        }

        try validateStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(FleetRestartAcceptedDTO.self, from: data)
        } catch {
            throw NativeFleetAdminError.decodingError("Could not decode restart confirmation.")
        }
    }

    public func fetchAgentCLIStatuses(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [AgentCLIStatusItem] {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let installableReq = NativeFleetAdminRequestBuilder.installableAgentsRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (installableData, installableHTTP) = try await perform(request: installableReq, originGuard: originGuard)
        try validateStatus(installableHTTP.statusCode, data: installableData)

        var agentsData: Data?
        if let agentsReq = NativeFleetAdminRequestBuilder.agentsListRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ),
           let (aData, aHTTP) = try? await perform(request: agentsReq, originGuard: originGuard),
           (200...299).contains(aHTTP.statusCode) {
            agentsData = aData
        }

        return try NativeFleetAdminDecoder.decodeAgentCLIStatuses(
            installableData: installableData,
            agentsData: agentsData
        )
    }

    public func refreshAgentCLIs(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [AgentCLIStatusItem] {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let refreshReq = NativeFleetAdminRequestBuilder.refreshAgentsRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (agentsData, agentsHTTP) = try await perform(request: refreshReq, originGuard: originGuard)
        try validateStatus(agentsHTTP.statusCode, data: agentsData)

        guard let installableReq = NativeFleetAdminRequestBuilder.installableAgentsRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.notConfigured
        }
        let (installableData, installableHTTP) = try await perform(request: installableReq, originGuard: originGuard)
        try validateStatus(installableHTTP.statusCode, data: installableData)

        return try NativeFleetAdminDecoder.decodeAgentCLIStatuses(
            installableData: installableData,
            agentsData: agentsData
        )
    }

    public func installOrUpdateAgentCLI(
        profile: ServerProfile,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        onEvent: @escaping @Sendable (AgentInstallProgressEvent) -> Void
    ) async throws {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)
        guard let req = NativeFleetAdminRequestBuilder.installOrUpdateAgentRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cliID: cliID,
            action: action,
            cookieHeader: cookie
        ) else {
            throw NativeFleetAdminError.invalidAgentID
        }

        let sseConfig = URLSessionConfiguration.ephemeral
        sseConfig.httpShouldSetCookies = false
        sseConfig.httpCookieAcceptPolicy = .never
        sseConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        sseConfig.timeoutIntervalForRequest = 60
        sseConfig.timeoutIntervalForResource = 600
        let sseTransport = URLSessionHeadlessTransport(configuration: sseConfig)
        final class ParserBox: @unchecked Sendable {
            private let lock = NSLock()
            private var parser = AgentInstallSSEParser()
            private var finished = false

            func feed(_ line: String) -> (event: AgentInstallProgressEvent?, shouldContinue: Bool) {
                lock.lock()
                defer { lock.unlock() }
                let ev = parser.feedLine(line)
                if case .finished = ev {
                    finished = true
                    return (ev, false)
                }
                return (ev, !finished)
            }

            func flush() -> AgentInstallProgressEvent? {
                lock.lock()
                defer { lock.unlock() }
                return parser.flush()
            }
        }

        let box = ParserBox()
        let http: HTTPURLResponse
        do {
            http = try await sseTransport.streamSSE(
                for: req,
                originGuard: originGuard,
                maxBytes: 2 * 1024 * 1024
            ) { line in
                let result = box.feed(line)
                if let event = result.event {
                    onEvent(event)
                }
                return result.shouldContinue
            }
        } catch let err as HeadlessClientError {
            if err == .crossOriginRedirectRefused {
                throw NativeFleetAdminError.crossOriginRedirectRefused
            }
            throw NativeFleetAdminError.networkError(err.localizedDescription)
        } catch {
            throw NativeFleetAdminError.networkError(error.localizedDescription)
        }

        if let trailing = box.flush() {
            onEvent(trailing)
        }

        if !(200...299).contains(http.statusCode) {
            switch http.statusCode {
            case 401:
                throw NativeFleetAdminError.signedOut
            case 409:
                throw NativeFleetAdminError.conflict("Another agent install or update is already in progress, or the host home directory is not writable.")
            default:
                throw NativeFleetAdminError.serverError(
                    statusCode: http.statusCode,
                    message: "Agent \(action.displayLabel.lowercased()) failed (HTTP \(http.statusCode))."
                )
            }
        }
    }

    public func fetchProvidersAndMCPHealth(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> ProvidersAndMCPHealthSnapshot {
        let effectiveHost = try validatedHostID(for: profile, hostID: hostID)
        let (originGuard, cookie) = try await resolveAuthContext(for: profile)

        var providers: [InspectedLLMProviderItem] = []
        var customClaude: [InspectedCustomClaudeProfileItem] = []
        var models: [InspectedModelSummaryItem] = []
        var agentDefaultModels: [InspectedAgentDefaultModelItem] = []
        var mcpServers: [InspectedMCPServerItem] = []
        var encryptionAvailable: Bool?
        var warnings: [String] = []
        var sawAuthFailure = false

        // 1. LLM Providers
        if let req = NativeFleetAdminRequestBuilder.plannerProvidersRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) {
            do {
                let (data, http) = try await perform(request: req, originGuard: originGuard)
                if http.statusCode == 401 {
                    sawAuthFailure = true
                } else if (200...299).contains(http.statusCode) {
                    let parsed = try NativeFleetAdminDecoder.decodeLLMProviders(from: data)
                    providers = parsed.providers
                    encryptionAvailable = parsed.encryptionAvailable
                } else {
                    warnings.append("LLM providers returned HTTP \(http.statusCode).")
                }
            } catch {
                warnings.append("Could not load LLM providers.")
            }
        }

        if sawAuthFailure {
            throw NativeFleetAdminError.signedOut
        }

        // 2. Custom Claude Profiles
        if let req = NativeFleetAdminRequestBuilder.customClaudeProvidersRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) {
            do {
                let (data, http) = try await perform(request: req, originGuard: originGuard)
                if (200...299).contains(http.statusCode) {
                    customClaude = try NativeFleetAdminDecoder.decodeCustomClaudeProfiles(from: data)
                } else if http.statusCode != 404 {
                    warnings.append("Custom Claude profiles returned HTTP \(http.statusCode).")
                }
            } catch {
                warnings.append("Could not load custom Claude profiles.")
            }
        }

        // 3. Pocket Agent Models + Workspaces (default model attribution)
        var workspacesData: Data?
        if let wsReq = NativeFleetAdminRequestBuilder.plannerWorkspacesRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ),
           let (wData, wHTTP) = try? await perform(request: wsReq, originGuard: originGuard),
           (200...299).contains(wHTTP.statusCode) {
            workspacesData = wData
        }

        if let req = NativeFleetAdminRequestBuilder.plannerModelsRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) {
            do {
                let (data, http) = try await perform(request: req, originGuard: originGuard)
                if (200...299).contains(http.statusCode) {
                    models = try NativeFleetAdminDecoder.decodePlannerModels(
                        modelsData: data,
                        workspacesData: workspacesData
                    )
                } else if http.statusCode != 404 {
                    warnings.append("Models catalog returned HTTP \(http.statusCode).")
                }
            } catch {
                warnings.append("Could not load configured models.")
            }
        }

        // 4. Coding agent default models
        if let req = NativeFleetAdminRequestBuilder.agentsListRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ),
           let (data, http) = try? await perform(request: req, originGuard: originGuard),
           (200...299).contains(http.statusCode) {
            agentDefaultModels = NativeFleetAdminDecoder.decodeAgentDefaultModels(from: data)
        }

        // 5. Outbound MCP Registries
        if let req = NativeFleetAdminRequestBuilder.mcpRegistriesRequest(
            baseURLString: profile.urlString,
            hostID: effectiveHost,
            cookieHeader: cookie
        ) {
            do {
                let (data, http) = try await perform(request: req, originGuard: originGuard)
                if (200...299).contains(http.statusCode) {
                    mcpServers = try NativeFleetAdminDecoder.decodeMCPServers(from: data)
                } else if http.statusCode != 404 {
                    warnings.append("MCP servers returned HTTP \(http.statusCode).")
                }
            } catch {
                warnings.append("Could not load outbound MCP server health.")
            }
        }

        return ProvidersAndMCPHealthSnapshot(
            providers: providers,
            customClaudeProfiles: customClaude,
            models: models,
            agentDefaultModels: agentDefaultModels,
            mcpServers: mcpServers,
            encryptionAvailable: encryptionAvailable,
            partialWarnings: warnings
        )
    }

    private func validatedHostID(for profile: ServerProfile, hostID: String?) throws -> String? {
        if profile.kind == .hub {
            guard let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty,
                  NativeChromeValidator.isValidOpaqueID(trimmed) else {
                throw NativeFleetAdminError.hostSelectionRequired
            }
            return trimmed
        }
        return nil
    }

    private func resolveAuthContext(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        guard let url = URL(string: profile.urlString),
              let originGuard = OriginGuard(allowedURL: url) else {
            throw NativeFleetAdminError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: url),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeFleetAdminError.signedOut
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
                throw NativeFleetAdminError.crossOriginRedirectRefused
            default:
                throw NativeFleetAdminError.networkError(error.localizedDescription)
            }
        } catch {
            throw NativeFleetAdminError.networkError(error.localizedDescription)
        }
    }

    private func validateStatus(_ statusCode: Int, data: Data) throws {
        guard (200...299).contains(statusCode) else {
            let envelope = parseErrorEnvelope(data)
            let safeMessage = ZeroSecretRedactor.redact(envelope.message ?? "")
            switch statusCode {
            case 401:
                throw NativeFleetAdminError.signedOut
            case 409:
                throw NativeFleetAdminError.conflict(safeMessage)
            default:
                throw NativeFleetAdminError.serverError(statusCode: statusCode, message: safeMessage)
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

// MARK: - Post-Restart Liveness Proof Tracker (Pure, Unit-Tested)

/// Verifies that a host actually restarted into a **new** process rather than
/// accepting a stale Hub `online` flag or the old, still-draining process.
///
/// Proof of a new process requires at least one of:
/// 1. Observing a down-then-up transition (`recordProbeFailure()` followed by a
///    subsequent `status == "ok"` `/health` response), OR
/// 2. Observing `uptimeSeconds` strictly decrease relative to a known baseline
///    (captured before `POST /api/admin/restart`) or an earlier post-restart probe.
public struct FleetRestartLivenessTracker: Equatable, Sendable {
    public private(set) var baselineUptimeSeconds: Double?
    public private(set) var lastObservedUptimeSeconds: Double?
    public private(set) var observedDown: Bool

    public init(baselineUptimeSeconds: Double? = nil) {
        self.baselineUptimeSeconds = baselineUptimeSeconds
        self.lastObservedUptimeSeconds = baselineUptimeSeconds
        self.observedDown = false
    }

    public mutating func recordProbeFailure() {
        observedDown = true
    }

    /// Evaluates a live `GET [/h/<hostId>]/health` payload.
    ///
    /// Returns `true` ONLY once a new process is proven online; returns `false`
    /// while the old, still-draining process keeps answering with monotonically
    /// non-decreasing uptime.
    public mutating func recordProbeSuccess(_ payload: HealthPayload) -> Bool {
        guard payload.status == "ok" else {
            observedDown = true
            return false
        }
        if observedDown {
            lastObservedUptimeSeconds = payload.uptimeSeconds
            return true
        }
        if let priorUptime = lastObservedUptimeSeconds ?? baselineUptimeSeconds,
           payload.uptimeSeconds < priorUptime {
            lastObservedUptimeSeconds = payload.uptimeSeconds
            return true
        }
        // Still the old process (or first observation without a pre-restart baseline):
        // record the high-water uptime so a subsequent reset proves restart.
        if let existing = lastObservedUptimeSeconds {
            lastObservedUptimeSeconds = max(existing, payload.uptimeSeconds)
        } else {
            lastObservedUptimeSeconds = payload.uptimeSeconds
        }
        return false
    }
}

// MARK: - Strictly In-Memory Store (`@MainActor`)

public enum FleetHostRestartPhase: Equatable, Sendable {
    case idle
    case restarting(hostLabel: String)
    case backOnline(hostLabel: String, version: String)
    case timedOut(hostLabel: String)
}

@MainActor
public final class NativeFleetAdminStore: ObservableObject {
    @Published public private(set) var hosts: [FleetAdminHostSummary] = []
    @Published public private(set) var selectedHostID: String?
    @Published public private(set) var drainStateByHostKey: [String: FleetDrainStateDTO] = [:]
    @Published public private(set) var cliStatuses: [AgentCLIStatusItem] = []
    @Published public private(set) var installJobsByHostKey: [String: AgentInstallLiveJobState] = [:]
    @Published public private(set) var providersHealth: ProvidersAndMCPHealthSnapshot?
    @Published public private(set) var restartPhase: FleetHostRestartPhase = .idle

    @Published public private(set) var isLoadingHosts = false
    @Published public private(set) var isLoadingDrainState = false
    @Published public private(set) var isRestarting = false
    @Published public private(set) var isLoadingCLIs = false
    @Published public private(set) var isRefreshingCLIs = false
    @Published public private(set) var isLoadingProviders = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var noticeMessage: String?
    @Published public private(set) var isLocked = false

    private let service: NativeFleetAdminServicing
    private let restartPollInitialDelayNs: UInt64
    private let restartPollIntervalNs: UInt64
    private let restartPollMaxAttempts: Int
    private var generation: UInt64 = 0
    private var hostScopeGeneration: UInt64 = 0
    private var installTasksByHostKey: [String: Task<Void, Never>] = [:]
    private var restartPollTask: Task<Void, Never>?

    public init(
        service: NativeFleetAdminServicing,
        restartPollInitialDelayNs: UInt64 = 2_500_000_000,
        restartPollIntervalNs: UInt64 = 2_000_000_000,
        restartPollMaxAttempts: Int = 45
    ) {
        self.service = service
        self.restartPollInitialDelayNs = restartPollInitialDelayNs
        self.restartPollIntervalNs = restartPollIntervalNs
        self.restartPollMaxAttempts = max(1, restartPollMaxAttempts)
    }

    public static func hostCacheKey(for hostID: String?) -> String {
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "__standalone__" : trimmed
    }

    public static func requiresHostSelection(for profile: ServerProfile?, hostID: String?) -> Bool {
        guard let profile, profile.kind == .hub else { return false }
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty
    }

    /// Live or most recent CLI install/update job scoped strictly to `selectedHostID`.
    /// Switching hosts never leaks Host A's progress or running lock onto Host B.
    public var activeInstallJob: AgentInstallLiveJobState? {
        installJobsByHostKey[Self.hostCacheKey(for: selectedHostID)]
    }

    public func installJob(forHostID hostID: String?) -> AgentInstallLiveJobState? {
        installJobsByHostKey[Self.hostCacheKey(for: hostID)]
    }

    public var activeDrainState: FleetDrainStateDTO? {
        drainStateByHostKey[Self.hostCacheKey(for: selectedHostID)]
    }

    public var selectedHostSummary: FleetAdminHostSummary? {
        if let selectedHostID {
            return hosts.first { $0.hubHostID == selectedHostID || $0.id == selectedHostID }
        }
        return hosts.first
    }

    public func selectHost(id: String?) {
        guard !isLocked else { return }
        let normalized = id?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextID = (normalized?.isEmpty == false) ? normalized : nil
        guard nextID != selectedHostID else { return }
        hostScopeGeneration &+= 1
        selectedHostID = nextID
        cliStatuses = []
        providersHealth = nil
        isLoadingCLIs = false
        isRefreshingCLIs = false
        isLoadingProviders = false
        errorMessage = nil
    }

    public func refreshHosts(profile: ServerProfile?, preferredHostID: String? = nil) async {
        guard AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: isLocked) else {
            errorMessage = NativeFleetAdminError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            errorMessage = NativeFleetAdminError.notConfigured.localizedDescription
            return
        }

        let opGen = generation
        isLoadingHosts = true
        errorMessage = nil
        defer {
            if generation == opGen {
                isLoadingHosts = false
            }
        }

        do {
            let loaded = try await service.fetchFleetHosts(profile: profile)
            guard generation == opGen, !isLocked else { return }
            hosts = loaded
            for host in loaded {
                if let ds = host.drainState {
                    drainStateByHostKey[Self.hostCacheKey(for: host.hubHostID)] = ds
                }
            }

            let previousSelected = selectedHostID
            let nextSelected: String?
            if profile.kind == .hub {
                if let preferredHostID,
                   loaded.contains(where: { $0.hubHostID == preferredHostID && $0.enabled }) {
                    nextSelected = preferredHostID
                } else if let current = selectedHostID,
                          loaded.contains(where: { $0.hubHostID == current && $0.enabled }) {
                    nextSelected = current
                } else {
                    nextSelected = loaded.first(where: { $0.isDefault && $0.enabled })?.hubHostID
                        ?? loaded.first(where: { $0.enabled && $0.online })?.hubHostID
                        ?? loaded.first(where: { $0.enabled })?.hubHostID
                }
            } else {
                nextSelected = nil
            }

            if nextSelected != previousSelected {
                hostScopeGeneration &+= 1
                selectedHostID = nextSelected
                cliStatuses = []
                providersHealth = nil
                isLoadingCLIs = false
                isRefreshingCLIs = false
                isLoadingProviders = false
            } else {
                selectedHostID = nextSelected
            }

            // Load drain state for the currently selected host if online.
            if let selected = selectedHostSummary, selected.online, selected.drainState == nil {
                await refreshDrainState(profile: profile, hostID: selected.hubHostID)
            }
        } catch {
            guard generation == opGen, !isLocked else { return }
            errorMessage = error.localizedDescription
        }
    }

    public func refreshDrainState(profile: ServerProfile?, hostID: String?) async {
        guard AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: isLocked),
              let profile else {
            return
        }
        if Self.requiresHostSelection(for: profile, hostID: hostID) {
            return
        }

        let effectiveHostID = profile.kind == .hub ? hostID : nil
        let targetKey = Self.hostCacheKey(for: effectiveHostID)
        let opGen = generation
        isLoadingDrainState = true
        defer {
            if generation == opGen {
                isLoadingDrainState = false
            }
        }

        do {
            let state = try await service.fetchDrainState(profile: profile, hostID: effectiveHostID)
            guard generation == opGen, !isLocked else { return }
            drainStateByHostKey[targetKey] = state
            if let idx = hosts.firstIndex(where: { Self.hostCacheKey(for: $0.hubHostID) == targetKey }) {
                hosts[idx].drainState = state
            }
        } catch {
            guard generation == opGen, !isLocked else { return }
            if Self.hostCacheKey(for: selectedHostID) == targetKey {
                errorMessage = error.localizedDescription
            }
        }
    }

    /// Triggers `POST [/h/<hostId>]/api/admin/restart` with `{ force }` ONLY,
    /// strictly gated behind the 2-step destructive confirmation gate.
    @discardableResult
    public func requestHostRestart(
        profile: ServerProfile?,
        hostID: String?,
        targetHostName: String,
        force: Bool,
        step1WarningReviewed: Bool,
        step2DestructiveConfirmed: Bool
    ) async -> FleetRestartAcceptedDTO? {
        guard let profile else {
            errorMessage = NativeFleetAdminError.notConfigured.localizedDescription
            return nil
        }

        let effectiveHostID = profile.kind == .hub ? hostID : nil
        let gate = FleetRestartConfirmationGate.verify(
            hostID: effectiveHostID,
            targetHostName: targetHostName,
            force: force,
            isLocked: isLocked,
            step1WarningReviewed: step1WarningReviewed,
            step2DestructiveConfirmed: step2DestructiveConfirmed
        )
        let confirmation: FleetRestartConfirmationToken
        switch gate {
        case .success(let token):
            confirmation = token
        case .failure(let err):
            errorMessage = err.localizedDescription
            return nil
        }

        let opGen = generation
        isRestarting = true
        errorMessage = nil
        noticeMessage = nil
        defer {
            if generation == opGen {
                isRestarting = false
            }
        }

        // Capture a pre-restart live `/health` uptime baseline so post-restart
        // polling never mistakes the old, still-draining process for a fresh boot.
        let cachedUptime = hosts.first(where: { $0.hubHostID == effectiveHostID })?.uptimeSeconds
        let baselineHealth = try? await service.probeHealth(profile: profile, hostID: effectiveHostID)
        guard generation == opGen, !isLocked else { return nil }
        let baselineUptime = baselineHealth?.uptimeSeconds ?? cachedUptime

        do {
            let accepted = try await service.restartHost(profile: profile, confirmation: confirmation)
            guard generation == opGen, !isLocked else { return nil }
            noticeMessage = accepted.forced
                ? "Restart requested for \(confirmation.targetHostName) (forced drain, exit \(accepted.exitCode))."
                : "Clean drain & restart requested for \(confirmation.targetHostName) (exit \(accepted.exitCode))."
            restartPhase = .restarting(hostLabel: confirmation.targetHostName)
            startPostRestartHealthPoll(
                profile: profile,
                hostID: effectiveHostID,
                hostLabel: confirmation.targetHostName,
                baselineUptimeSeconds: baselineUptime,
                opGen: opGen
            )
            return accepted
        } catch let err as NativeFleetAdminError {
            guard generation == opGen, !isLocked else { return nil }
            if case .drainBlocked(let message, let blockers) = err {
                let key = Self.hostCacheKey(for: effectiveHostID)
                let existing = drainStateByHostKey[key]
                let updated = FleetDrainStateDTO(
                    restartSupported: existing?.restartSupported ?? true,
                    blockers: blockers,
                    durableTurnsHumanEnabled: existing?.durableTurnsHumanEnabled,
                    durableTurnsUnattendedEnabled: existing?.durableTurnsUnattendedEnabled,
                    returnToConsoleSupported: existing?.returnToConsoleSupported
                )
                drainStateByHostKey[key] = updated
                if let idx = hosts.firstIndex(where: { Self.hostCacheKey(for: $0.hubHostID) == key }) {
                    hosts[idx].drainState = updated
                }
                errorMessage = message
            } else {
                errorMessage = err.localizedDescription
            }
            return nil
        } catch {
            guard generation == opGen, !isLocked else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    public func refreshAgentCLIs(profile: ServerProfile?, hostID: String?, probeRemote: Bool = false) async {
        guard AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: isLocked) else {
            errorMessage = NativeFleetAdminError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            errorMessage = NativeFleetAdminError.notConfigured.localizedDescription
            return
        }
        if Self.requiresHostSelection(for: profile, hostID: hostID) {
            errorMessage = NativeFleetAdminError.hostSelectionRequired.localizedDescription
            return
        }

        let effectiveHostID = profile.kind == .hub ? hostID : nil
        let targetKey = Self.hostCacheKey(for: effectiveHostID)
        if profile.kind == .hub {
            if selectedHostID == nil {
                selectedHostID = effectiveHostID
            } else if Self.hostCacheKey(for: selectedHostID) != targetKey {
                // Request targets a non-selected host: ignore rather than clobbering active view.
                return
            }
        }

        let opGen = generation
        let opHostGen = hostScopeGeneration
        if probeRemote {
            isRefreshingCLIs = true
        } else {
            isLoadingCLIs = true
        }
        errorMessage = nil
        defer {
            if generation == opGen && hostScopeGeneration == opHostGen {
                isLoadingCLIs = false
                isRefreshingCLIs = false
            }
        }

        do {
            let items: [AgentCLIStatusItem]
            if probeRemote {
                items = try await service.refreshAgentCLIs(profile: profile, hostID: effectiveHostID)
            } else {
                items = try await service.fetchAgentCLIStatuses(profile: profile, hostID: effectiveHostID)
            }
            guard generation == opGen,
                  hostScopeGeneration == opHostGen,
                  Self.hostCacheKey(for: selectedHostID) == targetKey,
                  !isLocked else {
                return
            }
            cliStatuses = items
        } catch {
            guard generation == opGen,
                  hostScopeGeneration == opHostGen,
                  Self.hostCacheKey(for: selectedHostID) == targetKey,
                  !isLocked else {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    public func startAgentCLIInstallOrUpdate(
        profile: ServerProfile?,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction
    ) {
        guard AppLockPolicy.allowsFleetAdminMutation(isLocked: isLocked) else {
            errorMessage = NativeFleetAdminError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            errorMessage = NativeFleetAdminError.notConfigured.localizedDescription
            return
        }
        if Self.requiresHostSelection(for: profile, hostID: hostID) {
            errorMessage = NativeFleetAdminError.hostSelectionRequired.localizedDescription
            return
        }

        let effectiveHostID = profile.kind == .hub ? hostID : nil
        let targetKey = Self.hostCacheKey(for: effectiveHostID)
        if profile.kind == .hub,
           selectedHostID != nil,
           Self.hostCacheKey(for: selectedHostID) != targetKey {
            return
        }
        if installJobsByHostKey[targetKey]?.isRunning == true {
            errorMessage = NativeFleetAdminError.conflict("An agent CLI install or update is already running on this host.").localizedDescription
            return
        }

        installTasksByHostKey[targetKey]?.cancel()
        let opGen = generation
        let targetLabel = hosts.first(where: { Self.hostCacheKey(for: $0.hubHostID) == targetKey })?.label
            ?? effectiveHostID
            ?? profile.name
        errorMessage = nil
        noticeMessage = nil
        installJobsByHostKey[targetKey] = AgentInstallLiveJobState(
            hostID: effectiveHostID,
            hostLabel: targetLabel,
            cliID: cliID,
            action: action,
            isRunning: true
        )

        installTasksByHostKey[targetKey] = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.generation == opGen {
                    self.installTasksByHostKey[targetKey] = nil
                }
            }
            do {
                try await self.service.installOrUpdateAgentCLI(
                    profile: profile,
                    hostID: effectiveHostID,
                    cliID: cliID,
                    action: action
                ) { [weak self] event in
                    Task { @MainActor [weak self] in
                        guard let self, self.generation == opGen, !self.isLocked else { return }
                        self.installJobsByHostKey[targetKey]?.apply(event)
                    }
                }
                guard self.generation == opGen, !self.isLocked else { return }
                if self.installJobsByHostKey[targetKey]?.isRunning == true {
                    self.installJobsByHostKey[targetKey]?.isRunning = false
                }
                // Only refresh the visible CLI list if the user is still viewing this host.
                if Self.hostCacheKey(for: self.selectedHostID) == targetKey {
                    await self.refreshAgentCLIs(profile: profile, hostID: effectiveHostID, probeRemote: false)
                }
            } catch {
                guard self.generation == opGen, !self.isLocked else { return }
                self.installJobsByHostKey[targetKey]?.isRunning = false
                self.installJobsByHostKey[targetKey]?.finishedOK = false
                self.installJobsByHostKey[targetKey]?.errorMessage = error.localizedDescription
                if Self.hostCacheKey(for: self.selectedHostID) == targetKey {
                    self.errorMessage = error.localizedDescription
                }
            }
        }
    }

    public func refreshProvidersAndMCP(profile: ServerProfile?, hostID: String?) async {
        guard AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: isLocked) else {
            errorMessage = NativeFleetAdminError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            errorMessage = NativeFleetAdminError.notConfigured.localizedDescription
            return
        }
        if Self.requiresHostSelection(for: profile, hostID: hostID) {
            errorMessage = NativeFleetAdminError.hostSelectionRequired.localizedDescription
            return
        }

        let effectiveHostID = profile.kind == .hub ? hostID : nil
        let targetKey = Self.hostCacheKey(for: effectiveHostID)
        if profile.kind == .hub {
            if selectedHostID == nil {
                selectedHostID = effectiveHostID
            } else if Self.hostCacheKey(for: selectedHostID) != targetKey {
                return
            }
        }

        let opGen = generation
        let opHostGen = hostScopeGeneration
        isLoadingProviders = true
        errorMessage = nil
        defer {
            if generation == opGen && hostScopeGeneration == opHostGen {
                isLoadingProviders = false
            }
        }

        do {
            let snapshot = try await service.fetchProvidersAndMCPHealth(profile: profile, hostID: effectiveHostID)
            guard generation == opGen,
                  hostScopeGeneration == opHostGen,
                  Self.hostCacheKey(for: selectedHostID) == targetKey,
                  !isLocked else {
                return
            }
            providersHealth = snapshot
        } catch {
            guard generation == opGen,
                  hostScopeGeneration == opHostGen,
                  Self.hostCacheKey(for: selectedHostID) == targetKey,
                  !isLocked else {
                return
            }
            providersHealth = nil
            errorMessage = error.localizedDescription
        }
    }

    private func startPostRestartHealthPoll(
        profile: ServerProfile,
        hostID: String?,
        hostLabel: String,
        baselineUptimeSeconds: Double?,
        opGen: UInt64
    ) {
        restartPollTask?.cancel()
        let initialDelay = restartPollInitialDelayNs
        let pollInterval = restartPollIntervalNs
        let maxAttempts = restartPollMaxAttempts

        restartPollTask = Task { @MainActor [weak self] in
            if initialDelay > 0 {
                try? await Task.sleep(nanoseconds: initialDelay)
            }
            var tracker = FleetRestartLivenessTracker(baselineUptimeSeconds: baselineUptimeSeconds)

            for attempt in 0..<maxAttempts {
                guard let self, self.generation == opGen, !self.isLocked, !Task.isCancelled else { return }
                do {
                    // Always probe live `/health` (`/h/<hostId>/health` on Hub) instead of
                    // trusting Hub's 30 s cached `online` flag, and require proof of a new
                    // process (uptime reset or observed down-then-up) before reporting back online.
                    let health = try await self.service.probeHealth(profile: profile, hostID: hostID)
                    guard self.generation == opGen, !self.isLocked, !Task.isCancelled else { return }
                    if tracker.recordProbeSuccess(health) {
                        self.restartPhase = .backOnline(hostLabel: hostLabel, version: health.version)
                        await self.refreshHosts(profile: profile, preferredHostID: self.selectedHostID)
                        if profile.kind == .hub, let hostID {
                            await self.refreshDrainState(profile: profile, hostID: hostID)
                        }
                        return
                    }
                } catch {
                    tracker.recordProbeFailure()
                }
                if attempt + 1 < maxAttempts, pollInterval > 0 {
                    try? await Task.sleep(nanoseconds: pollInterval)
                }
            }
            guard let self, self.generation == opGen, !self.isLocked, !Task.isCancelled else { return }
            self.restartPhase = .timedOut(hostLabel: hostLabel)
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
        hostScopeGeneration &+= 1
        for (_, task) in installTasksByHostKey {
            task.cancel()
        }
        installTasksByHostKey.removeAll()
        installJobsByHostKey.removeAll()
        restartPollTask?.cancel()
        restartPollTask = nil
        hosts = []
        selectedHostID = nil
        drainStateByHostKey = [:]
        cliStatuses = []
        providersHealth = nil
        restartPhase = .idle
        isLoadingHosts = false
        isLoadingDrainState = false
        isRestarting = false
        isLoadingCLIs = false
        isRefreshingCLIs = false
        isLoadingProviders = false
        errorMessage = nil
        noticeMessage = nil
    }
}
