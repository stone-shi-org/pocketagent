import Foundation

// MARK: - Build Tier

/// Active iOS build configuration tier surfaced in Diagnostics (PA-359).
///
/// Reflects the XcodeGen configurations in `apps/ios/project.yml`:
/// - `FreeDev`: `DEBUG` + `FREE_DEV` (free Personal Team debug, or SwiftPM debug)
/// - `FreeRelease`: `FREE_DEV` without `DEBUG` (free Personal Team `-O` release)
/// - `PaidRelease`: `PAID_RELEASE` ($99/yr Apple Developer Program with APNs, App Group, extensions)
public enum BuildTier: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case freeDev = "FreeDev"
    case freeRelease = "FreeRelease"
    case paidRelease = "PaidRelease"

    public static var current: BuildTier {
        #if PAID_RELEASE
        return .paidRelease
        #elseif DEBUG
        return .freeDev
        #else
        return .freeRelease
        #endif
    }

    public var supportsPaidCapabilities: Bool {
        self == .paidRelease
    }
}

// MARK: - Diagnostics Enums

/// Human-readable live `NWPathMonitor` state displayed in Diagnostics.
public enum DiagnosticsNetworkState: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case wifi = "Wi-Fi"
    case cellular = "Cellular"
    case vpnTailscale = "VPN/Tailscale"
    case wired = "Wired"
    case other = "Online (Other)"
    case offline = "Offline"

    public static func from(isOnline: Bool, interfaceType: NetworkInterfaceType) -> DiagnosticsNetworkState {
        guard isOnline else { return .offline }
        switch interfaceType {
        case .wifi:
            return .wifi
        case .cellular:
            return .cellular
        case .vpn:
            return .vpnTailscale
        case .wired:
            return .wired
        case .other:
            return .other
        case .none:
            return .offline
        }
    }

    public var isOnline: Bool {
        self != .offline
    }
}

/// Sanitized outcome of the latest `GET /health` probe.
public enum DiagnosticsHealthStatus: Equatable, Hashable, Sendable {
    case notChecked
    case checking
    case healthy
    case failed(String)

    public var displayLabel: String {
        switch self {
        case .notChecked:
            return "Not checked"
        case .checking:
            return "Checking…"
        case .healthy:
            return "Healthy"
        case .failed(let reason):
            return "Failed (\(DiagnosticsSanitizer.sanitizeShortReason(reason)))"
        }
    }

    public static func fromFailure(_ failure: HealthProbeFailure) -> DiagnosticsHealthStatus {
        switch failure.kind {
        case .invalidURL:
            return .failed("Invalid URL")
        case .tlsError:
            return .failed("TLS error")
        case .atsBlocked:
            return .failed("ATS blocked")
        case .offline:
            return .failed("Offline")
        case .unreachable:
            return .failed("Unreachable")
        case .timeout:
            return .failed("Timed out")
        case .httpStatus(let code):
            return .failed("HTTP \(code)")
        case .unexpectedResponse:
            return .failed("Unexpected response")
        }
    }
}

/// Last-run summary reported by `WebCacheManager` / `AssetPrefetcher`.
public enum AssetPrefetchRunStatus: Equatable, Hashable, Sendable {
    case neverRun
    case running(targetCount: Int)
    case completed(warmedCount: Int, cacheHitCount: Int, failedCount: Int, finishedAt: Date)
    case cleared(at: Date)

    public var shortLabel: String {
        switch self {
        case .neverRun:
            return "Not run"
        case .running(let targetCount):
            return "Warming \(max(0, targetCount)) asset\(targetCount == 1 ? "" : "s")…"
        case .completed(let warmed, let hits, let failed, _):
            return "Warmed \(max(0, warmed)) (\(max(0, hits)) cached, \(max(0, failed)) failed)"
        case .cleared:
            return "Cache cleared"
        }
    }

    public func reportLabel() -> String {
        switch self {
        case .neverRun:
            return "Not run"
        case .running(let targetCount):
            return "Running (\(max(0, targetCount)) targets)"
        case .completed(let warmed, let hits, let failed, let finishedAt):
            return "Warmed \(max(0, warmed)) (\(max(0, hits)) cached, \(max(0, failed)) failed) at \(DiagnosticsSanitizer.formatISO8601(finishedAt))"
        case .cleared(let at):
            return "Cleared at \(DiagnosticsSanitizer.formatISO8601(at))"
        }
    }
}

/// Platform-neutral mirror of `UNAuthorizationStatus`.
public enum DiagnosticsNotificationAuthStatus: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case notDetermined = "Not Determined"
    case denied = "Denied"
    case authorized = "Authorized"
    case provisional = "Provisional"
    case ephemeral = "Ephemeral"
    case unknown = "Unknown"
}

/// Sanitized APNs registration state. Never stores a full APNs token.
public enum DiagnosticsAPNsState: Equatable, Hashable, Sendable {
    case unavailableInBuildTier
    case unregistered
    case tokenPendingSync
    case registered
    case failed(String)

    public var displayLabel: String {
        switch self {
        case .unavailableInBuildTier:
            return "Disabled (PaidRelease only)"
        case .unregistered:
            return "Not registered"
        case .tokenPendingSync:
            return "Token ready (pending sync)"
        case .registered:
            return "Registered"
        case .failed(let reason):
            return "Error (\(DiagnosticsSanitizer.sanitizeShortReason(reason)))"
        }
    }
}

// MARK: - Section Snapshots

public struct DiagnosticsConnectivitySnapshot: Equatable, Sendable {
    /// Origin-only URL (`scheme://host[:port]`) — never path, query, fragment, or userinfo.
    public let serverOrigin: String?
    public let serverMode: ServerKind
    public let lastHealthLatencyMs: Int?
    public let lastHealthCheckedAt: Date?
    public let lastHealthStatus: DiagnosticsHealthStatus
    public let serverVersion: String?
    public let appVersion: String
    public let networkState: DiagnosticsNetworkState
    public let reconnectCount: Int

    public init(
        serverOrigin: String?,
        serverMode: ServerKind = .unknown,
        lastHealthLatencyMs: Int? = nil,
        lastHealthCheckedAt: Date? = nil,
        lastHealthStatus: DiagnosticsHealthStatus = .notChecked,
        serverVersion: String? = nil,
        appVersion: String = "0.1.0",
        networkState: DiagnosticsNetworkState = .offline,
        reconnectCount: Int = 0
    ) {
        self.serverOrigin = DiagnosticsSanitizer.originOnly(serverOrigin)
        self.serverMode = serverMode
        self.lastHealthLatencyMs = lastHealthLatencyMs.map { max(0, $0) }
        self.lastHealthCheckedAt = lastHealthCheckedAt
        if case .failed(let reason) = lastHealthStatus {
            self.lastHealthStatus = .failed(DiagnosticsSanitizer.sanitizeShortReason(reason))
        } else {
            self.lastHealthStatus = lastHealthStatus
        }
        self.serverVersion = DiagnosticsSanitizer.sanitizeVersion(serverVersion)
        self.appVersion = DiagnosticsSanitizer.sanitizeVersion(appVersion) ?? "unknown"
        self.networkState = networkState
        self.reconnectCount = max(0, reconnectCount)
    }
}

public struct DiagnosticsCacheSnapshot: Equatable, Sendable {
    public let urlCacheMemoryUsageBytes: Int
    public let urlCacheMemoryCapacityBytes: Int
    public let urlCacheDiskUsageBytes: Int
    public let urlCacheDiskCapacityBytes: Int
    public let urlCacheHitCount: Int
    public let assetPrefetchStatus: AssetPrefetchRunStatus
    public let pendingCaptureCount: Int
    public let failedCaptureCount: Int
    /// Queued/failed captures belonging to non-active saved servers (not affected by active-server Retry/Discard).
    public let otherServersCaptureCount: Int
    public let offlineNotesEnabled: Bool
    public let offlineNotesCount: Int
    public let offlineNotesBytes: Int

    public init(
        urlCacheMemoryUsageBytes: Int = 0,
        urlCacheMemoryCapacityBytes: Int = AssetCacheConfig.memoryCapacityBytes,
        urlCacheDiskUsageBytes: Int = 0,
        urlCacheDiskCapacityBytes: Int = AssetCacheConfig.diskCapacityBytes,
        urlCacheHitCount: Int = 0,
        assetPrefetchStatus: AssetPrefetchRunStatus = .neverRun,
        pendingCaptureCount: Int = 0,
        failedCaptureCount: Int = 0,
        otherServersCaptureCount: Int = 0,
        offlineNotesEnabled: Bool = false,
        offlineNotesCount: Int = 0,
        offlineNotesBytes: Int = 0
    ) {
        self.urlCacheMemoryUsageBytes = max(0, urlCacheMemoryUsageBytes)
        self.urlCacheMemoryCapacityBytes = max(0, urlCacheMemoryCapacityBytes)
        self.urlCacheDiskUsageBytes = max(0, urlCacheDiskUsageBytes)
        self.urlCacheDiskCapacityBytes = max(0, urlCacheDiskCapacityBytes)
        self.urlCacheHitCount = max(0, urlCacheHitCount)
        self.assetPrefetchStatus = assetPrefetchStatus
        self.pendingCaptureCount = max(0, pendingCaptureCount)
        self.failedCaptureCount = max(0, failedCaptureCount)
        self.otherServersCaptureCount = max(0, otherServersCaptureCount)
        self.offlineNotesEnabled = offlineNotesEnabled
        self.offlineNotesCount = max(0, offlineNotesCount)
        self.offlineNotesBytes = max(0, offlineNotesBytes)
    }

    public var totalQueuedCaptureCount: Int {
        pendingCaptureCount + failedCaptureCount
    }
}

public struct DiagnosticsPushSnapshot: Equatable, Sendable {
    public let buildTier: BuildTier
    public let notificationAuthorization: DiagnosticsNotificationAuthStatus
    public let apnsState: DiagnosticsAPNsState
    /// Strictly an 8-hex-character prefix + ellipsis (e.g. `a1b2c3d4…`), never a full token.
    public let apnsTokenPrefix: String?
    public let apnsLastSyncedAt: Date?
    public let activeLiveActivityCount: Int

    public init(
        buildTier: BuildTier = .current,
        notificationAuthorization: DiagnosticsNotificationAuthStatus = .notDetermined,
        apnsState: DiagnosticsAPNsState = .unavailableInBuildTier,
        apnsRawOrPrefixedToken: String? = nil,
        apnsLastSyncedAt: Date? = nil,
        activeLiveActivityCount: Int = 0
    ) {
        self.buildTier = buildTier
        self.notificationAuthorization = notificationAuthorization
        if case .failed(let reason) = apnsState {
            self.apnsState = .failed(DiagnosticsSanitizer.sanitizeShortReason(reason))
        } else {
            self.apnsState = apnsState
        }
        self.apnsTokenPrefix = DiagnosticsSanitizer.redactedTokenPrefix(apnsRawOrPrefixedToken)
        self.apnsLastSyncedAt = apnsLastSyncedAt
        self.activeLiveActivityCount = max(0, activeLiveActivityCount)
    }
}

public struct DiagnosticsCapabilitiesSnapshot: Equatable, Sendable {
    public let haptics: Bool
    public let pencilKit: Bool
    public let documentScanner: Bool
    public let liveTextScanner: Bool
    public let quickLook: Bool

    public init(
        haptics: Bool = true,
        pencilKit: Bool = false,
        documentScanner: Bool = false,
        liveTextScanner: Bool = false,
        quickLook: Bool = true
    ) {
        self.haptics = haptics
        self.pencilKit = pencilKit
        self.documentScanner = documentScanner
        self.liveTextScanner = liveTextScanner
        self.quickLook = quickLook
    }

    public var orderedEntries: [(name: String, enabled: Bool)] {
        [
            ("haptics", haptics),
            ("pencilKit", pencilKit),
            ("documentScanner", documentScanner),
            ("liveTextScanner", liveTextScanner),
            ("quickLook", quickLook),
        ]
    }
}

/// Complete, strictly sanitized on-device diagnostics snapshot (PA-359).
///
/// Privacy & security invariants:
/// - Contains ONLY operational metadata (origin-only URL, versions, network state,
///   cache sizes, queue counts, build tier, APNs 8-hex-char prefix & sync time,
///   Live Activity count, capability booleans).
/// - NEVER holds or outputs raw tokens, cookies, `Authorization` headers, host
///   credentials, terminal output, chat transcripts, prompts, or note content.
public struct DiagnosticsSnapshot: Equatable, Sendable {
    public let connectivity: DiagnosticsConnectivitySnapshot
    public let cache: DiagnosticsCacheSnapshot
    public let push: DiagnosticsPushSnapshot
    public let capabilities: DiagnosticsCapabilitiesSnapshot
    public let capturedAt: Date

    public init(
        connectivity: DiagnosticsConnectivitySnapshot,
        cache: DiagnosticsCacheSnapshot,
        push: DiagnosticsPushSnapshot,
        capabilities: DiagnosticsCapabilitiesSnapshot,
        capturedAt: Date = Date()
    ) {
        self.connectivity = connectivity
        self.cache = cache
        self.push = push
        self.capabilities = capabilities
        self.capturedAt = capturedAt
    }

    /// Formats a deterministic, strictly redacted plain-text diagnostic report
    /// safe to copy to the clipboard and paste into bug reports.
    public func formattedSanitizedReport() -> String {
        let originText = connectivity.serverOrigin ?? "None"
        let latencyText = connectivity.lastHealthLatencyMs.map { "\($0) ms" } ?? "N/A"
        let healthCheckedText = connectivity.lastHealthCheckedAt.map(DiagnosticsSanitizer.formatISO8601) ?? "Never"
        let serverVersionText = connectivity.serverVersion ?? "Unknown"

        let memUsed = DiagnosticsSanitizer.formatByteCount(cache.urlCacheMemoryUsageBytes)
        let memCap = DiagnosticsSanitizer.formatByteCount(cache.urlCacheMemoryCapacityBytes)
        let diskUsed = DiagnosticsSanitizer.formatByteCount(cache.urlCacheDiskUsageBytes)
        let diskCap = DiagnosticsSanitizer.formatByteCount(cache.urlCacheDiskCapacityBytes)
        let offlineNotesBytesText = DiagnosticsSanitizer.formatByteCount(cache.offlineNotesBytes)
        let offlineNotesModeText = cache.offlineNotesEnabled ? "Enabled" : "Disabled"

        let tokenPrefixText = push.apnsTokenPrefix ?? "None"
        let lastSyncedText = push.apnsLastSyncedAt.map(DiagnosticsSanitizer.formatISO8601) ?? "Never"
        let capabilitiesText = capabilities.orderedEntries
            .map { "\($0.name)=\($0.enabled ? "on" : "off")" }
            .joined(separator: ", ")

        let lines: [String] = [
            "PocketAgent Diagnostics (Sanitized)",
            "Captured: \(DiagnosticsSanitizer.formatISO8601(capturedAt))",
            "",
            "[Connectivity & Server]",
            "Server Origin: \(originText)",
            "Server Mode: \(connectivity.serverMode.displayName)",
            "Health Status: \(connectivity.lastHealthStatus.displayLabel)",
            "Last /health Latency: \(latencyText)",
            "Last /health Check: \(healthCheckedText)",
            "Server Version: \(serverVersionText)",
            "App Version: \(connectivity.appVersion)",
            "Network State: \(connectivity.networkState.rawValue)",
            "Reconnect Counter: \(connectivity.reconnectCount)",
            "",
            "[Cache & Offline]",
            "URLCache Memory: \(memUsed) / \(memCap)",
            "URLCache Disk: \(diskUsed) / \(diskCap)",
            "Prefetch Cache Hits (This Launch): \(cache.urlCacheHitCount)",
            "Asset Prefetcher: \(cache.assetPrefetchStatus.reportLabel())",
            cache.otherServersCaptureCount > 0
                ? "Offline Capture Queue (Active Server): \(cache.pendingCaptureCount) pending, \(cache.failedCaptureCount) failed (\(cache.otherServersCaptureCount) on other servers)"
                : "Offline Capture Queue (Active Server): \(cache.pendingCaptureCount) pending, \(cache.failedCaptureCount) failed",
            "Offline Notes Cache: \(offlineNotesModeText) (\(cache.offlineNotesCount) notes, \(offlineNotesBytesText))",
            "",
            "[Push & Capabilities]",
            "Build Tier: \(push.buildTier.rawValue)",
            "Notifications: \(push.notificationAuthorization.rawValue)",
            "APNs Registration: \(push.apnsState.displayLabel)",
            "APNs Token Prefix: \(tokenPrefixText)",
            "APNs Last Registered (Active Server): \(lastSyncedText)",
            "Active Live Activities: \(push.activeLiveActivityCount)",
            "Capabilities: \(capabilitiesText)",
        ]

        return DiagnosticsSanitizer.scrubReportText(lines.joined(separator: "\n"))
    }
}

// MARK: - Strict Sanitizer & Redactor

/// Defense-in-depth sanitizer ensuring zero credentials, cookies, tokens,
/// `Authorization` headers, URL paths/queries, or user content can leak through
/// `DiagnosticsSnapshot` or copied bug-triage summaries.
public enum DiagnosticsSanitizer {
    public static let apnsPrefixHexLength = 8
    public static let maxShortReasonLength = 64
    public static let maxVersionLength = 64

    private static let forbiddenSubstringsLower: [String] = [
        "authorization:",
        "authorization ",
        "bearer ",
        "basic ",
        "cookie:",
        "set-cookie:",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "-----begin",
        "password=",
        "passwd=",
        "secret=",
        "token=",
        "apikey=",
        "api_key=",
        "access_token=",
        "refresh_token=",
    ]

    /// Credential prefixes that must appear at a token boundary (start of string or
    /// preceded by a non-alphanumeric character) so hostnames like `desk-host` never
    /// false-positive while real tokens (`sk-...`, `pah_...`, `ghp_...`) are redacted.
    private static let boundarySecretPrefixesLower: [String] = [
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
    ]

    /// Extracts strictly `scheme://host[:port]` from an arbitrary URL string,
    /// stripping userinfo, path, query parameters, and fragments.
    /// Rejects non-HTTP(S) schemes and invalid hosts.
    public static func originOnly(_ rawURLString: String?) -> String? {
        guard let rawURLString else { return nil }
        let trimmed = rawURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }

        let formattedHost = host.contains(":") ? "[\(host)]" : host
        if let port = components.port {
            guard (1...65535).contains(port) else { return nil }
            if port == ServerURLNormalizer.defaultPort(for: scheme) {
                return "\(scheme)://\(formattedHost)"
            }
            return "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    /// Reduces a raw hex APNs device token to an 8-hex-character prefix + ellipsis
    /// (e.g. `00112233…`). Rejects non-hex strings so arbitrary secrets can never
    /// be partially echoed.
    public static func redactedTokenPrefix(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Accept already-redacted `xxxxxxxx…` or `xxxxxxxx...` form if strictly 8 hex chars.
        if trimmed.hasSuffix("…") {
            let core = String(trimmed.dropLast())
            if isExactlyPrefixHex(core) {
                return "\(core.lowercased())…"
            }
            return nil
        }
        if trimmed.hasSuffix("...") {
            let core = String(trimmed.dropLast(3))
            if isExactlyPrefixHex(core) {
                return "\(core.lowercased())…"
            }
            return nil
        }

        guard NativePushTokenEncoder.isValidHexToken(trimmed) else {
            return nil
        }
        let prefix = String(trimmed.lowercased().prefix(apnsPrefixHexLength))
        return "\(prefix)…"
    }

    /// Validates a short semver-like version string (`0.1.0`, `1.2.3-rc.1+42`) or a
    /// formatted native build version (`0.1.0 (c658852 · 2027-01-01 15:44 UTC)`, `0.1.0 (dev)`).
    public static func sanitizeVersion(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= maxVersionLength,
              !containsSensitivePattern(trimmed) else {
            return nil
        }
        if isBareVersionToken(trimmed) {
            return trimmed
        }
        if isFormattedBuildVersion(trimmed) {
            return trimmed
        }
        return nil
    }

    private static func isBareVersionToken(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 40 else { return false }
        return value.unicodeScalars.allSatisfy { s in
            (s.value >= 0x30 && s.value <= 0x39) // 0-9
                || (s.value >= 0x41 && s.value <= 0x5a) // A-Z
                || (s.value >= 0x61 && s.value <= 0x7a) // a-z
                || s == "." || s == "-" || s == "_" || s == "+"
        }
    }

    /// Accepts `<semver> (<sha>)` and `<semver> (<sha> · <YYYY-MM-DD HH:mm <TZ>>)`
    /// without allowing arbitrary free-form prose, paths, or credential pairs.
    private static func isFormattedBuildVersion(_ value: String) -> Bool {
        guard value.hasSuffix(")"),
              let openIdx = value.firstIndex(of: "("),
              openIdx > value.startIndex else {
            return false
        }
        let prefix = value[..<openIdx]
        guard prefix.hasSuffix(" ") else { return false }
        let baseVersion = String(prefix.dropLast())
        guard isBareVersionToken(baseVersion) else { return false }

        let innerStart = value.index(after: openIdx)
        let innerEnd = value.index(before: value.endIndex)
        guard innerStart < innerEnd else { return false }
        let inner = String(value[innerStart..<innerEnd])

        let parts = inner.components(separatedBy: " · ")
        guard parts.count == 1 || parts.count == 2 else { return false }

        let sha = parts[0]
        guard !sha.isEmpty, sha.count <= 16,
              sha.unicodeScalars.allSatisfy({ s in
                  (s.value >= 0x30 && s.value <= 0x39)
                      || (s.value >= 0x41 && s.value <= 0x5a)
                      || (s.value >= 0x61 && s.value <= 0x7a)
                      || s == "-" || s == "_" || s == "."
              }) else {
            return false
        }

        if parts.count == 2 {
            let stamp = parts[1]
            guard isValidBuildTimestamp(stamp) else { return false }
        }
        return true
    }

    /// Matches `YYYY-MM-DD HH:mm <TZ>` (device local timezone or UTC) or `YYYY-MM-DDTHH:mm:ssZ`.
    private static func isValidBuildTimestamp(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        // `YYYY-MM-DDTHH:mm:ssZ` (20 ASCII bytes)
        if bytes.count == 20 {
            let isoDigits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
            if isoDigits.allSatisfy({ bytes[$0] >= 0x30 && bytes[$0] <= 0x39 })
                && bytes[4] == 0x2d // '-'
                && bytes[7] == 0x2d // '-'
                && bytes[10] == 0x54 // 'T'
                && bytes[13] == 0x3a // ':'
                && bytes[16] == 0x3a // ':'
                && bytes[19] == 0x5a // 'Z'
            {
                return true
            }
        }
        // `YYYY-MM-DD HH:mm <TZ>` (17-byte prefix + 1..12-byte ASCII TZ suffix)
        guard bytes.count >= 18, bytes.count <= 29 else { return false }
        let spacedDigits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15]
        guard spacedDigits.allSatisfy({ bytes[$0] >= 0x30 && bytes[$0] <= 0x39 })
            && bytes[4] == 0x2d // '-'
            && bytes[7] == 0x2d // '-'
            && bytes[10] == 0x20 // ' '
            && bytes[13] == 0x3a // ':'
            && bytes[16] == 0x20 // ' '
        else {
            return false
        }
        let tzSuffix = String(decoding: bytes[17...], as: UTF8.self)
        return isValidTimeZoneSuffix(tzSuffix)
    }

    /// Validates a compact ASCII timezone label (`PST`, `UTC`, `GMT+9`, `GMT+5:30`,
    /// `GMT-08:00`, `-08:00`, `+0530`, `Z`) with no spaces or prose.
    public static func isValidTimeZoneSuffix(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard !bytes.isEmpty, bytes.count <= 12 else { return false }
        if value == "Z" { return true }

        // Short abbreviation (`UTC`, `PST`, `PDT`, `JST`, `ChST`, `AEST`)
        if (2...5).contains(bytes.count),
           bytes[0] >= 0x41 && bytes[0] <= 0x5a,
           bytes.dropFirst().allSatisfy({ ($0 >= 0x41 && $0 <= 0x5a) || ($0 >= 0x61 && $0 <= 0x7a) }) {
            return true
        }

        // Offset-qualified `GMT+H[:MM]` / `GMT-HH:MM` / `UTC+H[:MM]`
        if value.hasPrefix("GMT") || value.hasPrefix("UTC") {
            let offsetBytes = Array(bytes.dropFirst(3))
            return isSignedHourMinuteOffset(offsetBytes, allowSingleHourDigit: true)
        }

        // Numeric offset (`+05:30`, `-08:00`, `+0800`)
        return isSignedHourMinuteOffset(bytes, allowSingleHourDigit: false)
    }

    private static func isSignedHourMinuteOffset(_ bytes: [UInt8], allowSingleHourDigit: Bool) -> Bool {
        guard let first = bytes.first, first == 0x2b || first == 0x2d else { return false } // '+' or '-'
        let rest = Array(bytes.dropFirst())
        let isDigit: (UInt8) -> Bool = { $0 >= 0x30 && $0 <= 0x39 }

        // `H` or `HH` (only when `GMT`/`UTC` prefixed)
        if allowSingleHourDigit && (rest.count == 1 || rest.count == 2) && rest.allSatisfy(isDigit) {
            return true
        }
        // `H:MM`
        if allowSingleHourDigit && rest.count == 4
            && isDigit(rest[0]) && rest[1] == 0x3a && isDigit(rest[2]) && isDigit(rest[3]) {
            return true
        }
        // `HH:MM`
        if rest.count == 5
            && isDigit(rest[0]) && isDigit(rest[1]) && rest[2] == 0x3a && isDigit(rest[3]) && isDigit(rest[4]) {
            return true
        }
        // `HHMM`
        if rest.count == 4 && rest.allSatisfy(isDigit) {
            return true
        }
        return false
    }

    /// Sanitizes a short diagnostic status/error label, replacing any sensitive
    /// pattern or embedded credentials/URLs with `[redacted]`.
    public static func sanitizeShortReason(_ raw: String?, maxLength: Int = maxShortReasonLength) -> String {
        guard let raw else { return "Unknown" }
        let filteredScalars = raw.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
        }
        let collapsed = String(String.UnicodeScalarView(filteredScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty else { return "Unknown" }
        if containsSensitivePattern(collapsed) {
            return "[redacted]"
        }
        // Never allow raw URLs with paths/queries/userinfo inside error descriptions.
        let lower = collapsed.lowercased()
        if lower.contains("http://") || lower.contains("https://") || lower.contains("://") {
            return "[redacted]"
        }
        let limit = max(8, maxLength)
        if collapsed.count <= limit {
            return collapsed
        }
        return String(collapsed.prefix(limit - 1)) + "…"
    }

    /// Returns `true` if `text` contains any known secret, credential, cookie,
    /// `Authorization` header, JWT, PEM block, or long raw hex/base64 secret.
    public static func containsSensitivePattern(_ text: String) -> Bool {
        let lower = text.lowercased()
        for needle in forbiddenSubstringsLower where lower.contains(needle) {
            return true
        }
        if containsBoundarySecretPrefix(in: lower) {
            return true
        }
        if containsSKSecretToken(in: lower) {
            return true
        }
        if containsJWT(in: text) {
            return true
        }
        if containsLongHexRun(in: text, minLength: 24) {
            return true
        }
        if containsLongOpaqueToken(in: text, minLength: 40) {
            return true
        }
        return false
    }

    /// Final defense-in-depth scrubber applied to the full plain-text summary.
    /// Any line matching a sensitive pattern has its value replaced with `[redacted]`.
    public static func scrubReportText(_ text: String) -> String {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let scrubbed = lines.map { line -> String in
            guard containsSensitivePattern(line) else { return line }
            if let colon = line.firstIndex(of: ":") {
                let label = String(line[...colon])
                if !containsSensitivePattern(label) {
                    return "\(label) [redacted]"
                }
            }
            return "[redacted]"
        }
        return scrubbed.joined(separator: "\n")
    }

    /// Locale-independent byte formatter (`0 B`, `512 B`, `1.5 KB`, `16.0 MB`, `1.2 GB`).
    public static func formatByteCount(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kib = Double(clamped) / 1024.0
        if kib < 1024.0 {
            return String(format: "%.1f KB", locale: Locale(identifier: "en_US_POSIX"), kib)
        }
        let mib = kib / 1024.0
        if mib < 1024.0 {
            return String(format: "%.1f MB", locale: Locale(identifier: "en_US_POSIX"), mib)
        }
        let gib = mib / 1024.0
        return String(format: "%.2f GB", locale: Locale(identifier: "en_US_POSIX"), gib)
    }

    /// Deterministic UTC ISO-8601 timestamp (`yyyy-MM-dd'T'HH:mm:ss'Z'`).
    public static func formatISO8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    // MARK: - Private pattern detectors

    private static func isExactlyPrefixHex(_ value: String) -> Bool {
        guard value.count == apnsPrefixHexLength else { return false }
        return value.unicodeScalars.allSatisfy(isHexScalar)
    }

    private static func isHexScalar(_ s: Unicode.Scalar) -> Bool {
        (s.value >= 0x30 && s.value <= 0x39)
            || (s.value >= 0x41 && s.value <= 0x46)
            || (s.value >= 0x61 && s.value <= 0x66)
    }

    private static func isASCIIAlphaNum(_ byte: UInt8) -> Bool {
        (byte >= 0x30 && byte <= 0x39)
            || (byte >= 0x41 && byte <= 0x5a)
            || (byte >= 0x61 && byte <= 0x7a)
    }

    private static func isSecretTokenBodyByte(_ byte: UInt8) -> Bool {
        isASCIIAlphaNum(byte) || byte == 0x2d || byte == 0x5f // `-`, `_`
    }

    private static func containsBoundarySecretPrefix(in lower: String) -> Bool {
        let bytes = Array(lower.utf8)
        for prefix in boundarySecretPrefixesLower {
            let needle = Array(prefix.utf8)
            guard bytes.count >= needle.count else { continue }
            var idx = 0
            while idx <= bytes.count - needle.count {
                if bytes[idx] == needle[0] {
                    var matched = true
                    for offset in 1..<needle.count where bytes[idx + offset] != needle[offset] {
                        matched = false
                        break
                    }
                    if matched {
                        let boundaryBefore = (idx == 0) || !isASCIIAlphaNum(bytes[idx - 1])
                        if boundaryBefore {
                            return true
                        }
                    }
                }
                idx += 1
            }
        }
        return false
    }

    /// Detects `sk-...` API keys (OpenAI / Anthropic / Stripe) strictly at token
    /// boundaries with a realistic key suffix (`>= 8` token chars) so hostnames like
    /// `desk-host.local` or `sk-box.local` are never falsely redacted.
    private static func containsSKSecretToken(in lower: String) -> Bool {
        let bytes = Array(lower.utf8)
        let needle: [UInt8] = [0x73, 0x6b, 0x2d] // "sk-"
        guard bytes.count >= needle.count + 8 else { return false }
        var idx = 0
        while idx <= bytes.count - needle.count {
            if bytes[idx] == needle[0]
                && bytes[idx + 1] == needle[1]
                && bytes[idx + 2] == needle[2] {
                let boundaryBefore = (idx == 0) || !isASCIIAlphaNum(bytes[idx - 1])
                if boundaryBefore {
                    var suffixLen = 0
                    var cursor = idx + needle.count
                    while cursor < bytes.count && isSecretTokenBodyByte(bytes[cursor]) {
                        suffixLen += 1
                        cursor += 1
                    }
                    if suffixLen >= 8 {
                        return true
                    }
                }
            }
            idx += 1
        }
        return false
    }

    private static func containsLongHexRun(in text: String, minLength: Int) -> Bool {
        var run = 0
        for scalar in text.unicodeScalars {
            if isHexScalar(scalar) {
                run += 1
                if run >= minLength {
                    return true
                }
            } else {
                run = 0
            }
        }
        return false
    }

    private static func containsJWT(in text: String) -> Bool {
        // Matches `eyJ<b64>.eyJ<b64>.<sig>` or any 3-segment base64url starting with `eyJ`.
        let tokens = text.split(whereSeparator: { $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == ";" || $0 == "," })
        for token in tokens where token.hasPrefix("eyJ") {
            let parts = token.split(separator: ".", omittingEmptySubsequences: false)
            if parts.count == 3,
               parts[0].count >= 8,
               parts[1].count >= 8,
               parts[2].count >= 8 {
                return true
            }
        }
        return false
    }

    private static func containsLongOpaqueToken(in text: String, minLength: Int) -> Bool {
        let tokens = text.split(whereSeparator: { $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == ";" || $0 == "," || $0 == "(" || $0 == ")" })
        for rawToken in tokens {
            let token = String(rawToken)
            guard token.count >= minLength else { continue }
            // Skip known safe origin URLs (`https://...`) and ISO-8601 timestamps.
            let lower = token.lowercased()
            if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
                continue
            }
            var hasUpper = false
            var hasLower = false
            var hasDigit = false
            var allBase64URL = true
            for s in token.unicodeScalars {
                if s.value >= 0x41 && s.value <= 0x5a {
                    hasUpper = true
                } else if s.value >= 0x61 && s.value <= 0x7a {
                    hasLower = true
                } else if s.value >= 0x30 && s.value <= 0x39 {
                    hasDigit = true
                } else if s == "-" || s == "_" || s == "+" || s == "/" || s == "=" {
                    continue
                } else {
                    allBase64URL = false
                    break
                }
            }
            if allBase64URL && hasUpper && hasLower && hasDigit {
                return true
            }
        }
        return false
    }
}
