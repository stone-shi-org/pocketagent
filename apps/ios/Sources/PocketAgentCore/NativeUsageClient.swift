import Combine
import Foundation

// MARK: - Native 120 Hz Usage & Quota Models (PA-393, Strictly In-Memory)

/// Closed set of recognized rate-limit quota providers rendered in SwiftUI rings.
/// Unknown providers reported by newer or custom servers are cleanly ignored
/// during decoding without failing valid sibling entries.
public enum NativeUsageProviderKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case claude
    case codex
    case agy
    case gemini

    /// Two-letter gauge badge matching `UsageBar.tsx` (`CC`, `CX`, `AG`, `GM`).
    public var abbreviation: String {
        switch self {
        case .claude: return "CC"
        case .codex: return "CX"
        case .agy: return "AG"
        case .gemini: return "GM"
        }
    }

    public var defaultDisplayName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .agy: return "Antigravity CLI"
        case .gemini: return "Gemini"
        }
    }

    public static func from(rawAgentID: String) -> NativeUsageProviderKind? {
        let normalized = rawAgentID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalized {
        case "claude", "claude-code": return .claude
        case "codex": return .codex
        case "agy", "antigravity": return .agy
        case "gemini", "gemini-cli": return .gemini
        default: return nil
        }
    }
}

public enum NativeUsageSeverity: String, Equatable, Hashable, Sendable {
    case ok
    case warn
    case danger

    public static let warnThreshold: Double = 80
    public static let dangerThreshold: Double = 95

    public static func classify(percentUsed: Double) -> NativeUsageSeverity {
        if percentUsed >= dangerThreshold { return .danger }
        if percentUsed >= warnThreshold { return .warn }
        return .ok
    }
}

public enum NativeUsageError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to view usage and quotas."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to view usage and quotas."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .networkError(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        case .decodingError(let message):
            return message.isEmpty ? "Unexpected usage response format." : message
        }
    }
}

/// Optional spend/token breakdown reported by a provider or window when available.
public struct NativeUsageSpendBreakdown: Equatable, Hashable, Sendable {
    public let spendUsd: Double?
    public let budgetUsd: Double?
    public let totalTokens: Int?
    public let inputTokens: Int?
    public let outputTokens: Int?

    public init(
        spendUsd: Double? = nil,
        budgetUsd: Double? = nil,
        totalTokens: Int? = nil,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil
    ) {
        self.spendUsd = spendUsd
        self.budgetUsd = budgetUsd
        self.totalTokens = totalTokens
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
    }

    public var hasAnyMetric: Bool {
        spendUsd != nil || budgetUsd != nil || totalTokens != nil || inputTokens != nil || outputTokens != nil
    }
}

/// One quota window matching `UsageWindowInfo` in `packages/protocol/src/http.ts`.
public struct NativeUsageWindow: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let percentUsed: Double
    public let resetsAtLabel: String?
    public let timezone: String?
    public let resetsAtEpochSec: Double?
    public let spend: NativeUsageSpendBreakdown?

    public init(
        id: String? = nil,
        label: String,
        percentUsed: Double,
        resetsAtLabel: String? = nil,
        timezone: String? = nil,
        resetsAtEpochSec: Double? = nil,
        spend: NativeUsageSpendBreakdown? = nil
    ) {
        let clamped = Self.clampPercent(percentUsed)
        self.id = id ?? "\(label):\(Int(clamped.rounded()))"
        self.label = label
        self.percentUsed = clamped
        self.resetsAtLabel = resetsAtLabel
        self.timezone = timezone
        self.resetsAtEpochSec = resetsAtEpochSec
        self.spend = spend
    }

    public var severity: NativeUsageSeverity {
        NativeUsageSeverity.classify(percentUsed: percentUsed)
    }

    public var percentRemaining: Double {
        max(0, 100 - percentUsed)
    }

    public var roundedPercentUsed: Int {
        Int(percentUsed.rounded())
    }

    public static func clampPercent(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(100, max(0, value))
    }
}

/// Geometry descriptor for one concentric circular arc inside a 44×44 usage gauge,
/// matching `gaugeRings()` in `apps/web/src/components/UsageBar.tsx` 1:1.
public struct NativeUsageRingSpec: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let window: NativeUsageWindow
    /// Radius in 44×44 gauge coordinate space (`19.0`, `13.5`, or 4-ring `20.2...10.0`).
    public let radius44: Double
    /// Stroke width in 44×44 gauge coordinate space (`3.5`, `3.0`, or `1.8`).
    public let strokeWidth44: Double

    public init(
        index: Int,
        window: NativeUsageWindow,
        radius44: Double,
        strokeWidth44: Double
    ) {
        self.id = "\(index):\(window.id)"
        self.window = window
        self.radius44 = radius44
        self.strokeWidth44 = strokeWidth44
    }

    public var fractionUsed: Double {
        min(1.0, max(0.0, window.percentUsed / 100.0))
    }

    public var severity: NativeUsageSeverity {
        window.severity
    }
}

/// One provider's rate-limit usage snapshot (standalone or scoped to a Hub host).
public struct NativeUsageProviderSnapshot: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let provider: NativeUsageProviderKind
    public let agentID: String
    public let displayName: String
    public let available: Bool
    public let percentUsed: Double?
    public let windowLabel: String?
    public let resetsAtLabel: String?
    public let timezone: String?
    public let windows: [NativeUsageWindow]
    public let updatedAt: String?
    public let error: String?
    public let hostID: String?
    public let hostLabel: String?
    public let spend: NativeUsageSpendBreakdown?

    public init(
        provider: NativeUsageProviderKind,
        agentID: String? = nil,
        displayName: String? = nil,
        available: Bool,
        percentUsed: Double? = nil,
        windowLabel: String? = nil,
        resetsAtLabel: String? = nil,
        timezone: String? = nil,
        windows: [NativeUsageWindow] = [],
        updatedAt: String? = nil,
        error: String? = nil,
        hostID: String? = nil,
        hostLabel: String? = nil,
        spend: NativeUsageSpendBreakdown? = nil
    ) {
        let resolvedAgent = agentID ?? provider.rawValue
        self.id = "\(hostID ?? "local"):\(resolvedAgent)"
        self.provider = provider
        self.agentID = resolvedAgent
        let trimmedName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.displayName = trimmedName.isEmpty ? provider.defaultDisplayName : trimmedName
        self.available = available
        self.percentUsed = percentUsed.map(NativeUsageWindow.clampPercent)
        self.windowLabel = windowLabel
        self.resetsAtLabel = resetsAtLabel
        self.timezone = timezone
        self.windows = windows
        self.updatedAt = updatedAt
        self.error = error
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.spend = spend
    }

    public var abbreviation: String {
        provider.abbreviation
    }

    /// Effective non-empty window list (synthesizing one window from top-level fields
    /// when `windows` is omitted, matching `windowsOf()` in `UsageBar.tsx`).
    public var effectiveWindows: [NativeUsageWindow] {
        if !windows.isEmpty {
            return windows
        }
        guard let percentUsed else { return [] }
        return [
            NativeUsageWindow(
                label: windowLabel ?? "",
                percentUsed: percentUsed,
                resetsAtLabel: resetsAtLabel,
                timezone: timezone,
                spend: spend
            )
        ]
    }

    public var isRenderable: Bool {
        available && !effectiveWindows.isEmpty
    }

    /// Concentric circular rings matching `UsageBar.tsx`'s `gaugeRings()` logic.
    public var ringSpecs: [NativeUsageRingSpec] {
        NativeUsageGaugeLayout.gaugeRings(provider: provider, windows: effectiveWindows)
    }

    public var worstPercentUsed: Double {
        let fromRings = ringSpecs.map(\.window.percentUsed).max()
        return fromRings ?? percentUsed ?? 0
    }

    public var worstSeverity: NativeUsageSeverity {
        NativeUsageSeverity.classify(percentUsed: worstPercentUsed)
    }

    public var isDenseFourRing: Bool {
        ringSpecs.count > 2
    }
}

public struct NativeUsageDecodeResult: Equatable, Sendable {
    public let providers: [NativeUsageProviderSnapshot]
    public let ignoredProviderCount: Int
    public let malformedEntryCount: Int

    public init(
        providers: [NativeUsageProviderSnapshot],
        ignoredProviderCount: Int = 0,
        malformedEntryCount: Int = 0
    ) {
        self.providers = providers
        self.ignoredProviderCount = ignoredProviderCount
        self.malformedEntryCount = malformedEntryCount
    }
}

public struct NativeUsageSnapshot: Equatable, Sendable {
    public let providers: [NativeUsageProviderSnapshot]
    public let ignoredProviderCount: Int
    public let partialWarnings: [String]
    public let fetchedAt: Date

    public init(
        providers: [NativeUsageProviderSnapshot] = [],
        ignoredProviderCount: Int = 0,
        partialWarnings: [String] = [],
        fetchedAt: Date = Date()
    ) {
        self.providers = providers
        self.ignoredProviderCount = ignoredProviderCount
        self.partialWarnings = partialWarnings
        self.fetchedAt = fetchedAt
    }

    public var renderableProviders: [NativeUsageProviderSnapshot] {
        providers.filter(\.isRenderable)
    }
}

// MARK: - Gauge Geometry & Reset Countdown Helpers (Matching Web `UsageBar.tsx`)

public enum NativeUsageGaugeLayout {
    public static let outerRadius44: Double = 19.0
    public static let innerRadius44: Double = 13.5
    public static let outerStroke44: Double = 3.5
    public static let innerStroke44: Double = 3.0
    public static let fourRingRadii44: [Double] = [20.2, 16.8, 13.4, 10.0]
    public static let fourRingStroke44: Double = 1.8

    public static func isFiveHourLabel(_ label: String) -> Bool {
        let lower = label.lowercased()
        let pattern = #"\b5[\s-]?h(?:our)?s?\b"#
        return lower.range(of: pattern, options: .regularExpression) != nil
    }

    public static func isWeeklyLabel(_ label: String) -> Bool {
        let lower = label.lowercased()
        let pattern = #"\b(?:week(?:ly)?|7[\s-]?d(?:ays?)?)\b"#
        return lower.range(of: pattern, options: .regularExpression) != nil
    }

    public static func collapsedWindows(
        provider: NativeUsageProviderKind,
        windows: [NativeUsageWindow]
    ) -> [NativeUsageWindow] {
        let fiveHour = windows.filter { isFiveHourLabel($0.label) }
        if provider != .agy {
            return fiveHour.isEmpty ? windows : fiveHour
        }
        let gemini5h = fiveHour.filter { $0.label.localizedCaseInsensitiveContains("gemini") }
        if !gemini5h.isEmpty { return gemini5h }
        return fiveHour.isEmpty ? windows : fiveHour
    }

    public static func ringWindows(
        provider: NativeUsageProviderKind,
        windows: [NativeUsageWindow]
    ) -> (outer: NativeUsageWindow?, inner: NativeUsageWindow?) {
        guard let outer = collapsedWindows(provider: provider, windows: windows).first else {
            return (nil, nil)
        }
        let rest = windows.filter { $0 != outer }
        let weekly = rest.filter { isWeeklyLabel($0.label) }
        let strippedGroup = outer.label
            .replacingOccurrences(of: #"\b5[\s-]?h(?:our)?s?\b"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let sameGroup = strippedGroup.isEmpty
            ? nil
            : weekly.first(where: { $0.label.lowercased().contains(strippedGroup) })
        return (outer, sameGroup ?? weekly.first ?? rest.first)
    }

    public static func gaugeRings(
        provider: NativeUsageProviderKind,
        windows: [NativeUsageWindow]
    ) -> [NativeUsageRingSpec] {
        let hasLegacy5hOrWeekly = windows.contains { isFiveHourLabel($0.label) || isWeeklyLabel($0.label) }
        if provider == .agy && !hasLegacy5hOrWeekly && windows.count > 2 {
            return Array(windows.prefix(fourRingRadii44.count)).enumerated().map { idx, window in
                NativeUsageRingSpec(
                    index: idx,
                    window: window,
                    radius44: fourRingRadii44[idx],
                    strokeWidth44: fourRingStroke44
                )
            }
        }
        let pair = ringWindows(provider: provider, windows: windows)
        var specs: [NativeUsageRingSpec] = []
        if let outer = pair.outer {
            specs.append(NativeUsageRingSpec(
                index: 0,
                window: outer,
                radius44: outerRadius44,
                strokeWidth44: outerStroke44
            ))
        }
        if let inner = pair.inner {
            specs.append(NativeUsageRingSpec(
                index: 1,
                window: inner,
                radius44: innerRadius44,
                strokeWidth44: innerStroke44
            ))
        }
        return specs
    }

    /// Best-effort relative reset countdown (e.g. `"in 2h 14m"` or `"in 4d 3h"`).
    /// Returns `nil` cleanly when the label cannot be parsed unambiguously, so the
    /// UI falls back to displaying the verbatim `resetsAtLabel`.
    public static func formatResetCountdown(
        for window: NativeUsageWindow,
        now: Date = Date()
    ) -> String? {
        let targetDate: Date?
        if let epochSec = window.resetsAtEpochSec, epochSec.isFinite {
            targetDate = Date(timeIntervalSince1970: epochSec)
        } else if let label = window.resetsAtLabel {
            targetDate = parseResetLabelDate(label, timezoneIdentifier: window.timezone, now: now)
        } else {
            targetDate = nil
        }
        guard let targetDate else { return nil }
        let delta = targetDate.timeIntervalSince(now)
        if delta <= 0 {
            return "resetting soon"
        }
        let totalMinutes = Int(ceil(delta / 60.0))
        if totalMinutes < 60 {
            return "in \(max(1, totalMinutes))m"
        }
        let hours = totalMinutes / 60
        let remMin = totalMinutes % 60
        if hours < 24 {
            return remMin > 0 ? "in \(hours)h \(remMin)m" : "in \(hours)h"
        }
        let days = hours / 24
        let remHours = hours % 24
        return remHours > 0 ? "in \(days)d \(remHours)h" : "in \(days)d"
    }

    private static func parseResetLabelDate(
        _ rawLabel: String,
        timezoneIdentifier: String?,
        now: Date
    ) -> Date? {
        let trimmed = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let tz = timezoneIdentifier.flatMap(TimeZone.init(identifier:)) ?? TimeZone.current

        // Try ISO 8601 first.
        let iso = ISO8601DateFormatter()
        if let parsed = iso.date(from: trimmed) {
            return parsed
        }

        // Normalize `"Aug 13, 4:29pm"` -> `"Aug 13, 4:29 PM"` and parse against current/next year.
        let normalized = trimmed
            .replacingOccurrences(of: #"(?i)(\d)(am|pm)\b"#, with: "$1 $2", options: .regularExpression)
            .uppercased()

        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let currentYear = cal.component(.year, from: now)

        let formats = [
            "MMM d, h:mm a",
            "MMM d, h a",
            "MMMM d, h:mm a",
            "h:mm a",
            "h a",
        ]
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = tz

        for fmt in formats {
            formatter.dateFormat = fmt
            guard let parsed = formatter.date(from: normalized) else { continue }
            var comps = cal.dateComponents([.month, .day, .hour, .minute], from: parsed)
            if fmt == "h:mm a" || fmt == "h a" {
                let today = cal.dateComponents([.year, .month, .day], from: now)
                comps.year = today.year
                comps.month = today.month
                comps.day = today.day
                if let candidate = cal.date(from: comps) {
                    if candidate.timeIntervalSince(now) < -60 {
                        return cal.date(byAdding: .day, value: 1, to: candidate)
                    }
                    return candidate
                }
            } else {
                comps.year = currentYear
                if let candidate = cal.date(from: comps) {
                    // Handle year rollover (e.g. Dec 30 -> Jan 3).
                    if candidate.timeIntervalSince(now) < -30 * 86_400 {
                        comps.year = currentYear + 1
                        return cal.date(from: comps)
                    }
                    return candidate
                }
            }
        }
        return nil
    }
}

// MARK: - Defensive Forward-Compatible JSON Decoding

public enum NativeUsageParser {
    /// Decodes `GET [/h/<hostId>]/api/usage` (`{ "usage": [...] }`).
    ///
    /// Guarantees:
    /// - Unknown providers (any `agent` not in `NativeUsageProviderKind`) are cleanly
    ///   ignored without throwing or breaking valid sibling providers.
    /// - Extra unknown keys on providers or windows are cleanly ignored.
    /// - Individual malformed array elements are skipped rather than failing the whole payload.
    public static func decodeUsageResponse(
        data: Data,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) throws -> NativeUsageDecodeResult {
        let envelope: RawUsageEnvelopeDTO
        do {
            envelope = try JSONDecoder().decode(RawUsageEnvelopeDTO.self, from: data)
        } catch {
            throw NativeUsageError.decodingError("Invalid usage JSON envelope.")
        }

        var providers: [NativeUsageProviderSnapshot] = []
        var ignoredCount = 0
        var malformedCount = 0

        for element in envelope.usage {
            guard let raw = element.value else {
                malformedCount += 1
                continue
            }
            guard let providerKind = NativeUsageProviderKind.from(rawAgentID: raw.agent) else {
                ignoredCount += 1
                continue
            }

            let windows: [NativeUsageWindow] = (raw.windows ?? []).compactMap { wElem in
                guard let w = wElem.value else { return nil }
                let wSpend = NativeUsageSpendBreakdown(
                    spendUsd: w.spendUsd ?? w.costUsd,
                    budgetUsd: w.budgetUsd,
                    totalTokens: w.totalTokens ?? w.tokensUsed,
                    inputTokens: w.inputTokens,
                    outputTokens: w.outputTokens
                )
                return NativeUsageWindow(
                    label: w.label ?? "",
                    percentUsed: w.percentUsed,
                    resetsAtLabel: w.resetsAtLabel,
                    timezone: w.timezone,
                    resetsAtEpochSec: w.resetsAtEpochSec ?? w.resetsAt,
                    spend: wSpend.hasAnyMetric ? wSpend : nil
                )
            }

            let providerSpend = NativeUsageSpendBreakdown(
                spendUsd: raw.spendUsd ?? raw.costUsd ?? raw.totalCostUsd,
                budgetUsd: raw.budgetUsd,
                totalTokens: raw.totalTokens ?? raw.tokensUsed,
                inputTokens: raw.inputTokens,
                outputTokens: raw.outputTokens
            )

            providers.append(NativeUsageProviderSnapshot(
                provider: providerKind,
                agentID: raw.agent,
                displayName: raw.agentDisplayName,
                available: raw.available,
                percentUsed: raw.percentUsed,
                windowLabel: raw.windowLabel,
                resetsAtLabel: raw.resetsAtLabel,
                timezone: raw.timezone,
                windows: windows,
                updatedAt: raw.updatedAt,
                error: raw.error,
                hostID: hostID,
                hostLabel: hostLabel,
                spend: providerSpend.hasAnyMetric ? providerSpend : nil
            ))
        }

        return NativeUsageDecodeResult(
            providers: providers,
            ignoredProviderCount: ignoredCount,
            malformedEntryCount: malformedCount
        )
    }

    /// Aggregates multiple hosts' usage lists while preserving canonical provider ordering
    /// (`claude`, `codex`, `agy`, `gemini`) and host attribution.
    public static func sortProviders(_ providers: [NativeUsageProviderSnapshot]) -> [NativeUsageProviderSnapshot] {
        let order = NativeUsageProviderKind.allCases
        return providers.sorted { lhs, rhs in
            if lhs.hostLabel != rhs.hostLabel {
                return (lhs.hostLabel ?? "") < (rhs.hostLabel ?? "")
            }
            let lIdx = order.firstIndex(of: lhs.provider) ?? Int.max
            let rIdx = order.firstIndex(of: rhs.provider) ?? Int.max
            if lIdx != rIdx { return lIdx < rIdx }
            return lhs.displayName < rhs.displayName
        }
    }
}

private struct LossyDecodable<T: Decodable>: Decodable {
    let value: T?

    init(from decoder: Decoder) {
        self.value = try? T(from: decoder)
    }
}

private struct RawUsageWindowDTO: Decodable {
    let label: String?
    let percentUsed: Double
    let resetsAtLabel: String?
    let timezone: String?
    let resetsAtEpochSec: Double?
    let resetsAt: Double?
    let spendUsd: Double?
    let costUsd: Double?
    let budgetUsd: Double?
    let totalTokens: Int?
    let tokensUsed: Int?
    let inputTokens: Int?
    let outputTokens: Int?
}

private struct RawUsageProviderDTO: Decodable {
    let agent: String
    let agentDisplayName: String?
    let available: Bool
    let percentUsed: Double?
    let windowLabel: String?
    let resetsAtLabel: String?
    let timezone: String?
    let windows: [LossyDecodable<RawUsageWindowDTO>]?
    let updatedAt: String?
    let error: String?
    let spendUsd: Double?
    let costUsd: Double?
    let totalCostUsd: Double?
    let budgetUsd: Double?
    let totalTokens: Int?
    let tokensUsed: Int?
    let inputTokens: Int?
    let outputTokens: Int?
}

private struct RawUsageEnvelopeDTO: Decodable {
    let usage: [LossyDecodable<RawUsageProviderDTO>]
}

private struct UsageHubHostsDTO: Decodable {
    struct StatusDTO: Decodable {
        let online: Bool
    }
    struct EntryDTO: Decodable {
        let id: String
        let label: String
        let enabled: Bool?
        let status: StatusDTO?
    }
    let hosts: [EntryDTO]
}

// MARK: - Request Builder & Authenticated Client

public enum NativeUsageRequestBuilder {
    public static func usageRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/usage") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }
}

public protocol NativeUsageService: Sendable {
    func fetchUsageSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> NativeUsageSnapshot
}

/// Cookie-authenticated `GET [/h/<hostId>]/api/usage` client with Hub multi-host
/// aggregation (`FreeDev` + `PaidRelease`, Foundation-only for iOS 17+ & macOS 14+).
public final class NativeUsageClient: NativeUsageService, @unchecked Sendable {
    public static let maxConcurrentHubHosts = 12

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchUsageSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = []
    ) async throws -> NativeUsageSnapshot {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeUsageError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeUsageError.unauthorized
        }

        let targets: [(hostID: String?, hostLabel: String?)]
        if profile.kind == .hub {
            var onlineHosts = knownHosts.filter { $0.enabled && $0.online }
            if onlineHosts.isEmpty,
               let hostsReq = NativeFleetRequestBuilder.hubHostsRequest(
                   baseURLString: normalized,
                   cookieHeader: cookieHeader
               ) {
                let (data, _) = try await perform(hostsReq, originGuard: originGuard)
                if let dto = try? JSONDecoder().decode(UsageHubHostsDTO.self, from: data) {
                    onlineHosts = dto.hosts
                        .filter { ($0.enabled ?? true) && ($0.status?.online ?? false) }
                        .map { FleetHostItem(id: $0.id, label: $0.label, online: true) }
                }
            }
            targets = onlineHosts.prefix(Self.maxConcurrentHubHosts).map { ($0.id, $0.label) }
            if targets.isEmpty {
                return NativeUsageSnapshot(providers: [], ignoredProviderCount: 0, partialWarnings: [], fetchedAt: Date())
            }
        } else {
            targets = [(nil, nil)]
        }

        var allProviders: [NativeUsageProviderSnapshot] = []
        var totalIgnored = 0
        var warnings: [String] = []

        try await withThrowingTaskGroup(of: (providers: [NativeUsageProviderSnapshot], ignored: Int, warning: String?).self) { group in
            for target in targets {
                group.addTask {
                    guard let req = NativeUsageRequestBuilder.usageRequest(
                        baseURLString: normalized,
                        hostID: target.hostID,
                        cookieHeader: cookieHeader
                    ) else {
                        return ([], 0, nil)
                    }
                    do {
                        let (data, _) = try await self.perform(req, originGuard: originGuard)
                        let decoded = try NativeUsageParser.decodeUsageResponse(
                            data: data,
                            hostID: target.hostID,
                            hostLabel: target.hostLabel
                        )
                        return (decoded.providers, decoded.ignoredProviderCount, nil)
                    } catch let err as NativeUsageError where err == .unauthorized || err == .crossOriginRedirectRefused {
                        throw err
                    } catch {
                        let label = target.hostLabel ?? "Host"
                        return ([], 0, "\(label): usage unavailable.")
                    }
                }
            }

            for try await result in group {
                allProviders.append(contentsOf: result.providers)
                totalIgnored += result.ignored
                if let warning = result.warning {
                    warnings.append(warning)
                }
            }
        }

        return NativeUsageSnapshot(
            providers: NativeUsageParser.sortProviders(allProviders),
            ignoredProviderCount: totalIgnored,
            partialWarnings: warnings,
            fetchedAt: Date()
        )
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeUsageError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeUsageError.unauthorized
            default:
                throw NativeUsageError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeUsageError.networkError(error.localizedDescription)
        }

        if http.statusCode == 401 {
            throw NativeUsageError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            throw NativeUsageError.serverError(
                statusCode: http.statusCode,
                message: "Server returned HTTP \(http.statusCode)."
            )
        }
        return (data, http)
    }
}

// MARK: - Strictly In-Memory Store Driving `NativeUsageView`

@MainActor
public final class NativeUsageStore: ObservableObject {
    @Published public private(set) var providers: [NativeUsageProviderSnapshot] = []
    @Published public private(set) var ignoredProviderCount: Int = 0
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var hasLoadedOnce: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var lastRefreshedAt: Date?
    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeUsageService
    private var stateGeneration: UInt64 = 0
    private var activeRefreshToken: UInt64 = 0

    public init(service: NativeUsageService) {
        self.service = service
    }

    public var renderableProviders: [NativeUsageProviderSnapshot] {
        guard !isLocked else { return [] }
        return providers.filter(\.isRenderable)
    }

    /// Providers scoped to a specific Hub host when `selectedHostID` is set (or all
    /// aggregated Hub providers when `selectedHostID == nil` or no host-specific match exists).
    public func renderableProviders(forHostID hostID: String?) -> [NativeUsageProviderSnapshot] {
        guard !isLocked else { return [] }
        let renderable = renderableProviders
        guard let hostID, !hostID.isEmpty else { return renderable }
        let matching = renderable.filter { $0.hostID == hostID }
        return matching.isEmpty ? renderable : matching
    }

    // MARK: - Lifecycle & Privacy Wipes

    public func clearAll() {
        stateGeneration &+= 1
        activeRefreshToken &+= 1
        providers = []
        ignoredProviderCount = 0
        isLoading = false
        hasLoadedOnce = false
        errorMessage = nil
        partialWarnings = []
        lastRefreshedAt = nil
    }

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

    // MARK: - Refresh

    public func refresh(
        for profile: ServerProfile?,
        knownHosts: [FleetHostItem] = [],
        silent: Bool = false
    ) async {
        guard AppLockPolicy.allowsUsagePresentation(isLocked: isLocked),
              AppLockPolicy.allowsUsageNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            return
        }

        let capturedGen = stateGeneration
        activeRefreshToken &+= 1
        let myToken = activeRefreshToken

        if !silent || !hasLoadedOnce {
            isLoading = true
        }
        errorMessage = nil

        do {
            let snapshot = try await service.fetchUsageSnapshot(
                profile: profile,
                knownHosts: knownHosts
            )
            guard !isLocked, stateGeneration == capturedGen, activeRefreshToken == myToken else { return }
            providers = snapshot.providers
            ignoredProviderCount = snapshot.ignoredProviderCount
            partialWarnings = snapshot.partialWarnings
            hasLoadedOnce = true
            lastRefreshedAt = snapshot.fetchedAt
            isLoading = false
        } catch let err as NativeUsageError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen, activeRefreshToken == myToken else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == capturedGen, activeRefreshToken == myToken else { return }
            isLoading = false
            // Mirror web `UsageBar.tsx`: usage failure is non-fatal and never blocks Home.
            errorMessage = error.localizedDescription
        }
    }
}
