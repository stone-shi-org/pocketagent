import Foundation

// MARK: - Protocol wire mirrors (`packages/protocol/src/agent-summary.ts`)

public struct CodingAgentStatusCountsDTO: Codable, Equatable, Hashable, Sendable {
    public let needYou: Int
    public let running: Int
    public let unread: Int
    public let idle: Int

    public init(needYou: Int = 0, running: Int = 0, unread: Int = 0, idle: Int = 0) {
        self.needYou = needYou
        self.running = running
        self.unread = unread
        self.idle = idle
    }
}

public struct PocketAgentStatusCountsDTO: Codable, Equatable, Hashable, Sendable {
    public let needYou: Int
    public let running: Int
    public let unread: Int

    public init(needYou: Int = 0, running: Int = 0, unread: Int = 0) {
        self.needYou = needYou
        self.running = running
        self.unread = unread
    }
}

public struct AgentStatusByKindDTO: Codable, Equatable, Hashable, Sendable {
    public let coding: CodingAgentStatusCountsDTO
    public let pocket: PocketAgentStatusCountsDTO

    public init(coding: CodingAgentStatusCountsDTO = .init(), pocket: PocketAgentStatusCountsDTO = .init()) {
        self.coding = coding
        self.pocket = pocket
    }
}

/// Mirrors `AgentStatusSummary` from `GET /api/agents/summary` (counts only).
public struct AgentStatusSummaryDTO: Codable, Equatable, Hashable, Sendable {
    public let needYou: Int
    public let running: Int
    public let unread: Int
    public let idle: Int
    public let queued: Int
    public let byKind: AgentStatusByKindDTO
    public let computedAt: Int64

    public init(
        needYou: Int,
        running: Int,
        unread: Int,
        idle: Int,
        queued: Int,
        byKind: AgentStatusByKindDTO,
        computedAt: Int64
    ) {
        self.needYou = needYou
        self.running = running
        self.unread = unread
        self.idle = idle
        self.queued = queued
        self.byKind = byKind
        self.computedAt = computedAt
    }
}

public struct HubAgentSummaryTotalsDTO: Codable, Equatable, Hashable, Sendable {
    public let needYou: Int
    public let running: Int
    public let unread: Int
    public let idle: Int
    public let queued: Int
    public let byKind: AgentStatusByKindDTO

    public init(
        needYou: Int,
        running: Int,
        unread: Int,
        idle: Int,
        queued: Int,
        byKind: AgentStatusByKindDTO
    ) {
        self.needYou = needYou
        self.running = running
        self.unread = unread
        self.idle = idle
        self.queued = queued
        self.byKind = byKind
    }
}

public struct HubAgentSummaryHostDTO: Codable, Equatable, Hashable, Sendable {
    public let hostId: String
    public let label: String
    public let online: Bool
    public let platform: String?
    public let status: String
    public let fetchedAt: Int64?

    public init(
        hostId: String,
        label: String,
        online: Bool,
        platform: String? = nil,
        status: String,
        fetchedAt: Int64? = nil
    ) {
        self.hostId = hostId
        self.label = label
        self.online = online
        self.platform = platform
        self.status = status
        self.fetchedAt = fetchedAt
    }
}

/// Mirrors `HubAgentSummaryResponse` from `GET /api/hub/agents/summary` (counts only).
public struct HubAgentSummaryResponseDTO: Codable, Equatable, Hashable, Sendable {
    public let totals: HubAgentSummaryTotalsDTO
    public let hosts: [HubAgentSummaryHostDTO]
    public let computedAt: Int64

    public init(totals: HubAgentSummaryTotalsDTO, hosts: [HubAgentSummaryHostDTO], computedAt: Int64) {
        self.totals = totals
        self.hosts = hosts
        self.computedAt = computedAt
    }
}

// MARK: - Widget presentation model

public enum WidgetReachability: String, Codable, Equatable, Hashable, Sendable {
    case online
    case degraded
    case offline
    case unauthenticated
    case unconfigured
    case locked

    public var shortLabel: String {
        switch self {
        case .online:
            return "Online"
        case .degraded:
            return "Partial"
        case .offline:
            return "Offline"
        case .unauthenticated:
            return "Sign in"
        case .unconfigured:
            return "Set up"
        case .locked:
            return "Locked"
        }
    }
}

/// Counts-only CI build summary extracted from `GET /api/ci/agent-builds` or
/// `GET /api/hub/ci/agent-builds`. Strips all repo names, branches, build keys,
/// and chat titles so zero private strings ever reach widgets or App Group files.
public struct WidgetCIBuildCounts: Codable, Equatable, Hashable, Sendable {
    public static let zero = WidgetCIBuildCounts(running: 0, passed: 0, failed: 0)

    public let running: Int
    public let passed: Int
    public let failed: Int

    public init(running: Int = 0, passed: Int = 0, failed: Int = 0) {
        self.running = max(0, running)
        self.passed = max(0, passed)
        self.failed = max(0, failed)
    }

    public static func fromStates(_ states: [String]) -> WidgetCIBuildCounts {
        fromEnvelope(
            items: states.map { (state: $0, unseen: nil) },
            unseenFailedCount: nil
        )
    }

    /// Aggregates counts-only CI build totals from `/api/ci/agent-builds` or
    /// `/api/hub/ci/agent-builds`. When `unseenFailedCount` (or per-item `unseen`)
    /// is provided by the server, already-seen failures are excluded from `failed`
    /// so triaged failures do not keep StandBy stuck in red `CI FAILED`.
    public static func fromEnvelope(
        items: [(state: String, unseen: Bool?)],
        unseenFailedCount: Int?
    ) -> WidgetCIBuildCounts {
        var running = 0
        var passed = 0
        var failedFromItems = 0
        for item in items {
            switch item.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "running", "waiting", "queued":
                running += 1
            case "passed":
                passed += 1
            case "failed":
                if item.unseen ?? true {
                    failedFromItems += 1
                }
            default:
                break
            }
        }
        let effectiveFailed = unseenFailedCount.map { max(0, $0) } ?? failedFromItems
        return WidgetCIBuildCounts(running: running, passed: passed, failed: effectiveFailed)
    }

    /// Aggregates counts-only CI build totals from a Hub `GET /api/hub/ci/agent-builds`
    /// response (`HubAgentBuildsResponse`), validating per-host probe statuses in `hosts[]`.
    ///
    /// Hub returns HTTP 200 even when hosts are `unreachable` or `unavailable` and omits
    /// their builds from `items`. Unseen failures reported by `ok` hosts are always surfaced;
    /// if there are none and any host is non-`ok` (or no host is `ok`), returns `nil` (unknown)
    /// so `WidgetSummaryMapper.resolveCIStatus` retains previous known counts (with age) or
    /// hides the CI badge instead of turning an unreachable host into "CI OK".
    public static func fromHubEnvelope(
        items: [(state: String, unseen: Bool?)],
        unseenFailedCount: Int?,
        hostStatuses: [String]?
    ) -> WidgetCIBuildCounts? {
        guard let hostStatuses, !hostStatuses.isEmpty else {
            return nil
        }
        let normalizedStatuses = hostStatuses.map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        let okHostCount = normalizedStatuses.filter { $0 == "ok" }.count
        guard okHostCount > 0 else {
            return nil
        }
        let counts = fromEnvelope(items: items, unseenFailedCount: unseenFailedCount)
        if counts.failed > 0 {
            return counts
        }
        if okHostCount < normalizedStatuses.count {
            return nil
        }
        return counts
    }
}

/// Counts-only snapshot rendered by Home Screen, Lock Screen, and StandBy widgets
/// and cached in `widget-summary.json`. Never stores prompts, titles, paths, logs, or secrets.
public struct WidgetSummarySnapshot: Codable, Equatable, Hashable, Sendable {
    public let profileID: UUID?
    public let serverName: String
    public let serverKind: ServerKind
    public let reachability: WidgetReachability
    public let pendingApprovals: Int
    public let activeAgents: Int
    public let activeCodingAgents: Int
    public let activePocketAgents: Int
    public let unreadCount: Int
    public let queuedCount: Int
    public let onlineHosts: Int
    public let totalHosts: Int
    public let ciRunningCount: Int
    public let ciPassedCount: Int
    public let ciFailedCount: Int
    /// Whether `ciRunningCount` / `ciPassedCount` / `ciFailedCount` come from a successful
    /// CI build-watch fetch (rather than an unattempted or failed fetch). Never renders
    /// unknown CI status as "CI OK" on StandBy.
    public let ciStatusKnown: Bool
    /// Timestamp of the last successful CI build-watch fetch (preserved with its true age
    /// when a later agent summary succeeds while the CI endpoint times out).
    public let ciFetchedAt: Date?
    public let fetchedAt: Date
    /// Short, fixed/sanitized non-sensitive error label (e.g. `"Offline"`, `"Redirect blocked"`,
    /// `"Server error (502)"`), never containing response bodies, URLs, prompts, or secrets.
    public let lastErrorMessage: String?

    public init(
        profileID: UUID? = nil,
        serverName: String,
        serverKind: ServerKind = .unknown,
        reachability: WidgetReachability,
        pendingApprovals: Int = 0,
        activeAgents: Int = 0,
        activeCodingAgents: Int = 0,
        activePocketAgents: Int = 0,
        unreadCount: Int = 0,
        queuedCount: Int = 0,
        onlineHosts: Int = 0,
        totalHosts: Int = 0,
        ciRunningCount: Int = 0,
        ciPassedCount: Int = 0,
        ciFailedCount: Int = 0,
        ciStatusKnown: Bool? = nil,
        ciFetchedAt: Date? = nil,
        fetchedAt: Date = Date(),
        lastErrorMessage: String? = nil
    ) {
        self.profileID = profileID
        self.serverName = serverName
        self.serverKind = serverKind
        self.reachability = reachability
        self.pendingApprovals = max(0, pendingApprovals)
        self.activeAgents = max(0, activeAgents)
        self.activeCodingAgents = max(0, activeCodingAgents)
        self.activePocketAgents = max(0, activePocketAgents)
        self.unreadCount = max(0, unreadCount)
        self.queuedCount = max(0, queuedCount)
        self.onlineHosts = max(0, onlineHosts)
        self.totalHosts = max(0, totalHosts)
        let clampedRunning = max(0, ciRunningCount)
        let clampedPassed = max(0, ciPassedCount)
        let clampedFailed = max(0, ciFailedCount)
        self.ciRunningCount = clampedRunning
        self.ciPassedCount = clampedPassed
        self.ciFailedCount = clampedFailed
        let resolvedCIKnown: Bool
        switch reachability {
        case .locked, .unauthenticated, .unconfigured:
            resolvedCIKnown = false
        case .online, .degraded, .offline:
            if let explicit = ciStatusKnown {
                resolvedCIKnown = explicit
            } else {
                resolvedCIKnown = (clampedRunning > 0 || clampedPassed > 0 || clampedFailed > 0)
            }
        }
        self.ciStatusKnown = resolvedCIKnown
        self.ciFetchedAt = resolvedCIKnown ? (ciFetchedAt ?? fetchedAt) : nil
        self.fetchedAt = fetchedAt
        self.lastErrorMessage = WidgetSummaryMapper.sanitizeErrorMessage(lastErrorMessage)
    }

    private enum CodingKeys: String, CodingKey {
        case profileID
        case serverName
        case serverKind
        case reachability
        case pendingApprovals
        case activeAgents
        case activeCodingAgents
        case activePocketAgents
        case unreadCount
        case queuedCount
        case onlineHosts
        case totalHosts
        case ciRunningCount
        case ciPassedCount
        case ciFailedCount
        case ciStatusKnown
        case ciFetchedAt
        case fetchedAt
        case lastErrorMessage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.profileID = try c.decodeIfPresent(UUID.self, forKey: .profileID)
        self.serverName = try c.decode(String.self, forKey: .serverName)
        self.serverKind = try c.decode(ServerKind.self, forKey: .serverKind)
        self.reachability = try c.decode(WidgetReachability.self, forKey: .reachability)
        self.pendingApprovals = max(0, try c.decode(Int.self, forKey: .pendingApprovals))
        self.activeAgents = max(0, try c.decode(Int.self, forKey: .activeAgents))
        self.activeCodingAgents = max(0, try c.decode(Int.self, forKey: .activeCodingAgents))
        self.activePocketAgents = max(0, try c.decode(Int.self, forKey: .activePocketAgents))
        self.unreadCount = max(0, try c.decode(Int.self, forKey: .unreadCount))
        self.queuedCount = max(0, try c.decode(Int.self, forKey: .queuedCount))
        self.onlineHosts = max(0, try c.decode(Int.self, forKey: .onlineHosts))
        self.totalHosts = max(0, try c.decode(Int.self, forKey: .totalHosts))
        let decodedRunning = max(0, try c.decodeIfPresent(Int.self, forKey: .ciRunningCount) ?? 0)
        let decodedPassed = max(0, try c.decodeIfPresent(Int.self, forKey: .ciPassedCount) ?? 0)
        let decodedFailed = max(0, try c.decodeIfPresent(Int.self, forKey: .ciFailedCount) ?? 0)
        self.ciRunningCount = decodedRunning
        self.ciPassedCount = decodedPassed
        self.ciFailedCount = decodedFailed
        let decodedFetchedAt = try c.decode(Date.self, forKey: .fetchedAt)
        self.fetchedAt = decodedFetchedAt
        let isRestricted = (self.reachability == .locked || self.reachability == .unauthenticated || self.reachability == .unconfigured)
        if isRestricted {
            self.ciStatusKnown = false
            self.ciFetchedAt = nil
        } else if let explicitKnown = try c.decodeIfPresent(Bool.self, forKey: .ciStatusKnown) {
            self.ciStatusKnown = explicitKnown
            self.ciFetchedAt = explicitKnown
                ? (try c.decodeIfPresent(Date.self, forKey: .ciFetchedAt))
                : nil
        } else {
            // Backward compatibility for legacy widget-summary.json files persisted before
            // `ciStatusKnown` existed: treat all-zero legacy snapshots as unknown so StandBy
            // hides the CI badge instead of fabricating "CI OK".
            let inferredKnown = (decodedRunning > 0 || decodedPassed > 0 || decodedFailed > 0)
            self.ciStatusKnown = inferredKnown
            self.ciFetchedAt = inferredKnown
                ? (try c.decodeIfPresent(Date.self, forKey: .ciFetchedAt))
                : nil
        }
        self.lastErrorMessage = WidgetSummaryMapper.sanitizeErrorMessage(
            try c.decodeIfPresent(String.self, forKey: .lastErrorMessage)
        )
    }

    public func isStale(at now: Date = Date(), maxAgeSeconds: TimeInterval = 900) -> Bool {
        now.timeIntervalSince(fetchedAt) >= maxAgeSeconds
    }

    public var hasAttention: Bool {
        pendingApprovals > 0
    }

    public var hasCIFailure: Bool {
        ciStatusKnown && ciFailedCount > 0
    }
}

/// Pure mapping, deep-link, and refresh-cadence logic for Home & Lock Screen widgets.
public enum WidgetSummaryMapper {
    public static func endpointPath(for kind: ServerKind) -> String {
        switch kind {
        case .hub:
            return "/api/hub/agents/summary"
        case .standalone, .unknown:
            return "/api/agents/summary"
        }
    }

    public static func ciEndpointPath(for kind: ServerKind) -> String {
        switch kind {
        case .hub:
            return "/api/hub/ci/agent-builds"
        case .standalone, .unknown:
            return "/api/ci/agent-builds"
        }
    }

    /// Resolves CI counts after a fetch attempt: uses `fetched` on success, retains
    /// previous known CI counts (with their original `ciFetchedAt` age) for the same
    /// non-locked profile when a CI fetch fails, or returns `(nil, nil)` (unknown).
    public static func resolveCIStatus(
        fetched: WidgetCIBuildCounts?,
        profileID: UUID,
        previous: WidgetSummarySnapshot?,
        now: Date
    ) -> (counts: WidgetCIBuildCounts?, fetchedAt: Date?) {
        if let fetched {
            return (fetched, now)
        }
        if let previous,
           previous.profileID == profileID,
           previous.reachability != .locked,
           previous.ciStatusKnown {
            return (
                WidgetCIBuildCounts(
                    running: previous.ciRunningCount,
                    passed: previous.ciPassedCount,
                    failed: previous.ciFailedCount
                ),
                previous.ciFetchedAt ?? previous.fetchedAt
            )
        }
        return (nil, nil)
    }

    public static func fromStandalone(
        _ dto: AgentStatusSummaryDTO,
        profile: ServerProfile,
        ciCounts: WidgetCIBuildCounts? = nil,
        ciFetchedAt: Date? = nil,
        fetchedAt: Date = Date()
    ) -> WidgetSummarySnapshot {
        WidgetSummarySnapshot(
            profileID: profile.id,
            serverName: profile.name,
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: dto.needYou,
            activeAgents: dto.running,
            activeCodingAgents: dto.byKind.coding.running,
            activePocketAgents: dto.byKind.pocket.running,
            unreadCount: dto.unread,
            queuedCount: dto.queued,
            onlineHosts: 1,
            totalHosts: 1,
            ciRunningCount: ciCounts?.running ?? 0,
            ciPassedCount: ciCounts?.passed ?? 0,
            ciFailedCount: ciCounts?.failed ?? 0,
            ciStatusKnown: ciCounts != nil,
            ciFetchedAt: ciCounts != nil ? (ciFetchedAt ?? fetchedAt) : nil,
            fetchedAt: fetchedAt
        )
    }

    public static func fromHub(
        _ dto: HubAgentSummaryResponseDTO,
        profile: ServerProfile,
        ciCounts: WidgetCIBuildCounts? = nil,
        ciFetchedAt: Date? = nil,
        fetchedAt: Date = Date()
    ) -> WidgetSummarySnapshot {
        let total = dto.hosts.count
        let healthy = dto.hosts.filter { $0.online && $0.status == "ok" }.count
        let reachability: WidgetReachability = (total > 0 && healthy < total) ? .degraded : .online
        return WidgetSummarySnapshot(
            profileID: profile.id,
            serverName: profile.name,
            serverKind: .hub,
            reachability: reachability,
            pendingApprovals: dto.totals.needYou,
            activeAgents: dto.totals.running,
            activeCodingAgents: dto.totals.byKind.coding.running,
            activePocketAgents: dto.totals.byKind.pocket.running,
            unreadCount: dto.totals.unread,
            queuedCount: dto.totals.queued,
            onlineHosts: healthy,
            totalHosts: total,
            ciRunningCount: ciCounts?.running ?? 0,
            ciPassedCount: ciCounts?.passed ?? 0,
            ciFailedCount: ciCounts?.failed ?? 0,
            ciStatusKnown: ciCounts != nil,
            ciFetchedAt: ciCounts != nil ? (ciFetchedAt ?? fetchedAt) : nil,
            fetchedAt: fetchedAt
        )
    }

    public static func unauthenticated(profile: ServerProfile, fetchedAt: Date = Date()) -> WidgetSummarySnapshot {
        WidgetSummarySnapshot(
            profileID: profile.id,
            serverName: profile.name,
            serverKind: profile.kind,
            reachability: .unauthenticated,
            fetchedAt: fetchedAt
        )
    }

    public static func offline(
        profile: ServerProfile,
        previous: WidgetSummarySnapshot? = nil,
        fetchedAt: Date = Date(),
        errorMessage: String? = nil
    ) -> WidgetSummarySnapshot {
        let sameProfile = previous?.profileID == profile.id && previous?.reachability != .locked ? previous : nil
        return WidgetSummarySnapshot(
            profileID: profile.id,
            serverName: profile.name,
            serverKind: profile.kind,
            reachability: .offline,
            pendingApprovals: sameProfile?.pendingApprovals ?? 0,
            activeAgents: sameProfile?.activeAgents ?? 0,
            activeCodingAgents: sameProfile?.activeCodingAgents ?? 0,
            activePocketAgents: sameProfile?.activePocketAgents ?? 0,
            unreadCount: sameProfile?.unreadCount ?? 0,
            queuedCount: sameProfile?.queuedCount ?? 0,
            onlineHosts: 0,
            totalHosts: sameProfile?.totalHosts ?? (profile.kind == .hub ? 0 : 1),
            ciRunningCount: sameProfile?.ciRunningCount ?? 0,
            ciPassedCount: sameProfile?.ciPassedCount ?? 0,
            ciFailedCount: sameProfile?.ciFailedCount ?? 0,
            ciStatusKnown: sameProfile?.ciStatusKnown ?? false,
            ciFetchedAt: sameProfile?.ciFetchedAt,
            fetchedAt: sameProfile?.fetchedAt ?? fetchedAt,
            lastErrorMessage: errorMessage ?? "Offline"
        )
    }

    public static func locked(
        profile: ServerProfile? = nil,
        fetchedAt: Date = Date()
    ) -> WidgetSummarySnapshot {
        WidgetSummarySnapshot(
            profileID: profile?.id,
            serverName: profile?.name ?? "PocketAgent",
            serverKind: profile?.kind ?? .unknown,
            reachability: .locked,
            fetchedAt: fetchedAt,
            lastErrorMessage: "Unlock PocketAgent"
        )
    }

    public static func sanitizeErrorMessage(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw
            .unicodeScalars
            .filter { !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0) }
        let trimmed = String(String.UnicodeScalarView(cleaned))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return String(trimmed.prefix(WidgetRefreshPolicy.maxErrorMessageLength))
    }

    public static func unconfigured(at now: Date = Date()) -> WidgetSummarySnapshot {
        WidgetSummarySnapshot(
            serverName: "PocketAgent",
            serverKind: .unknown,
            reachability: .unconfigured,
            fetchedAt: now
        )
    }

    public static func placeholder(at now: Date = Date()) -> WidgetSummarySnapshot {
        WidgetSummarySnapshot(
            serverName: "PocketAgent",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 1,
            activeAgents: 2,
            activeCodingAgents: 1,
            activePocketAgents: 1,
            unreadCount: 0,
            queuedCount: 0,
            onlineHosts: 1,
            totalHosts: 1,
            ciRunningCount: 0,
            ciPassedCount: 2,
            ciFailedCount: 0,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
    }

    public static func nextRefreshDate(for snapshot: WidgetSummarySnapshot, now: Date = Date()) -> Date {
        let interval: TimeInterval
        switch snapshot.reachability {
        case .online, .degraded:
            interval = (snapshot.pendingApprovals > 0 || snapshot.activeAgents > 0) ? 300 : 900
        case .offline:
            interval = 600
        case .unauthenticated, .unconfigured, .locked:
            interval = 1800
        }
        return now.addingTimeInterval(interval)
    }

    public static func approvalsURL(hostID: String? = nil) -> URL {
        WidgetDeepLinks.agentsURL(hostID: hostID)
    }

    public static func quickCaptureURL(hostID: String? = nil) -> URL {
        WidgetDeepLinks.quickCaptureFallbackURL(hostID: hostID)
    }

    public static func nativeCaptureURL(hostID: String? = nil) -> URL {
        WidgetDeepLinks.nativeCaptureURL(hostID: hostID)
    }
}

public struct WidgetSummarySnapshotStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    public func load() -> WidgetSummarySnapshot? {
        guard let data = try? Data(contentsOf: paths.widgetSnapshotURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(WidgetSummarySnapshot.self, from: data) else {
            return nil
        }
        return decoded
    }

    public func save(_ snapshot: WidgetSummarySnapshot) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(snapshot)
        try SharedContainerFileIO.writeAtomically(data, to: paths.widgetSnapshotURL)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: paths.widgetSnapshotURL)
    }
}

/// Outcome of a single `WidgetSummaryClient` fetch attempt.
public struct WidgetSummaryFetchOutcome: Equatable, Sendable {
    public let snapshot: WidgetSummarySnapshot
    public let failureReason: WidgetRefreshFailureReason?
    public let didAttemptNetwork: Bool

    public init(
        snapshot: WidgetSummarySnapshot,
        failureReason: WidgetRefreshFailureReason? = nil,
        didAttemptNetwork: Bool
    ) {
        self.snapshot = snapshot
        self.failureReason = failureReason
        self.didAttemptNetwork = didAttemptNetwork
    }
}

/// Lightweight authenticated client fetching `GET /api/agents/summary` (standalone)
/// or `GET /api/hub/agents/summary` (Hub) for Home & Lock Screen widgets.
///
/// Always validates target URLs against `OriginGuard` and refuses cross-origin
/// redirects via `HeadlessHTTPTransport` / `SameOriginRedirectDelegate` so session
/// cookies can never be forwarded to a different origin.
public struct WidgetSummaryClient: Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public init(session: URLSession, cookieProvider: SessionCookieProvider) {
        let cfg = (session.configuration.copy() as? URLSessionConfiguration) ?? .ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.transport = URLSessionHeadlessTransport(configuration: cfg)
        self.cookieProvider = cookieProvider
    }

    public static func makeRequest(for profile: ServerProfile, cookieHeader: String) -> URLRequest? {
        makeGETRequest(
            for: profile,
            path: WidgetSummaryMapper.endpointPath(for: profile.kind),
            cookieHeader: cookieHeader
        )
    }

    public static func makeCIRequest(for profile: ServerProfile, cookieHeader: String) -> URLRequest? {
        makeGETRequest(
            for: profile,
            path: WidgetSummaryMapper.ciEndpointPath(for: profile.kind),
            cookieHeader: cookieHeader
        )
    }

    private static func makeGETRequest(
        for profile: ServerProfile,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: "\(normalized)\(path)"),
              originGuard.isSameOriginNavigation(url: url) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public func fetchSummary(
        for profile: ServerProfile,
        previous: WidgetSummarySnapshot? = nil,
        includeCIStatus: Bool = false,
        now: Date = Date()
    ) async -> WidgetSummarySnapshot {
        await fetchSummaryOutcome(
            for: profile,
            previous: previous,
            includeCIStatus: includeCIStatus,
            now: now
        ).snapshot
    }

    public func fetchSummaryOutcome(
        for profile: ServerProfile,
        previous: WidgetSummarySnapshot? = nil,
        includeCIStatus: Bool = false,
        now: Date = Date()
    ) async -> WidgetSummaryFetchOutcome {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.offline(
                    profile: profile,
                    previous: previous,
                    fetchedAt: now,
                    errorMessage: "Invalid server URL"
                ),
                failureReason: .networkUnavailable,
                didAttemptNetwork: false
            )
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.unauthenticated(profile: profile, fetchedAt: now),
                failureReason: .unauthenticated,
                didAttemptNetwork: false
            )
        }
        guard let request = Self.makeRequest(for: profile, cookieHeader: cookieHeader) else {
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.offline(
                    profile: profile,
                    previous: previous,
                    fetchedAt: now,
                    errorMessage: "Invalid server URL"
                ),
                failureReason: .networkUnavailable,
                didAttemptNetwork: false
            )
        }
        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return WidgetSummaryFetchOutcome(
                    snapshot: WidgetSummaryMapper.unauthenticated(profile: profile, fetchedAt: now),
                    failureReason: .unauthenticated,
                    didAttemptNetwork: true
                )
            }
            guard (200...299).contains(http.statusCode) else {
                return WidgetSummaryFetchOutcome(
                    snapshot: WidgetSummaryMapper.offline(
                        profile: profile,
                        previous: previous,
                        fetchedAt: now,
                        errorMessage: "Server error (\(http.statusCode))"
                    ),
                    failureReason: .serverError,
                    didAttemptNetwork: true
                )
            }
            let decoder = JSONDecoder()
            if profile.kind == .hub {
                if let hubDTO = try? decoder.decode(HubAgentSummaryResponseDTO.self, from: data) {
                    let fetchedCI: WidgetCIBuildCounts? = includeCIStatus
                        ? await fetchCIBuildCounts(for: profile, originGuard: originGuard, cookieHeader: cookieHeader)
                        : nil
                    let resolvedCI = WidgetSummaryMapper.resolveCIStatus(
                        fetched: fetchedCI,
                        profileID: profile.id,
                        previous: previous,
                        now: now
                    )
                    return WidgetSummaryFetchOutcome(
                        snapshot: WidgetSummaryMapper.fromHub(
                            hubDTO,
                            profile: profile,
                            ciCounts: resolvedCI.counts,
                            ciFetchedAt: resolvedCI.fetchedAt,
                            fetchedAt: now
                        ),
                        failureReason: nil,
                        didAttemptNetwork: true
                    )
                }
            } else if let standaloneDTO = try? decoder.decode(AgentStatusSummaryDTO.self, from: data) {
                let fetchedCI: WidgetCIBuildCounts? = includeCIStatus
                    ? await fetchCIBuildCounts(for: profile, originGuard: originGuard, cookieHeader: cookieHeader)
                    : nil
                let resolvedCI = WidgetSummaryMapper.resolveCIStatus(
                    fetched: fetchedCI,
                    profileID: profile.id,
                    previous: previous,
                    now: now
                )
                return WidgetSummaryFetchOutcome(
                    snapshot: WidgetSummaryMapper.fromStandalone(
                        standaloneDTO,
                        profile: profile,
                        ciCounts: resolvedCI.counts,
                        ciFetchedAt: resolvedCI.fetchedAt,
                        fetchedAt: now
                    ),
                    failureReason: nil,
                    didAttemptNetwork: true
                )
            }
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.offline(
                    profile: profile,
                    previous: previous,
                    fetchedAt: now,
                    errorMessage: "Invalid response"
                ),
                failureReason: .invalidResponse,
                didAttemptNetwork: true
            )
        } catch HeadlessClientError.crossOriginRedirectRefused {
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.offline(
                    profile: profile,
                    previous: previous,
                    fetchedAt: now,
                    errorMessage: "Redirect blocked"
                ),
                failureReason: .crossOriginRedirectRefused,
                didAttemptNetwork: true
            )
        } catch {
            return WidgetSummaryFetchOutcome(
                snapshot: WidgetSummaryMapper.offline(
                    profile: profile,
                    previous: previous,
                    fetchedAt: now,
                    errorMessage: "Offline"
                ),
                failureReason: .networkUnavailable,
                didAttemptNetwork: true
            )
        }
    }

    /// Fetches counts-only CI build totals. Returns `nil` (unknown) on any HTTP error,
    /// timeout, network failure, redirect block, decode failure, or Hub host-probe
    /// degradation (`unreachable`/`unavailable` with no failures reported by `ok` hosts,
    /// or zero `ok` hosts) so callers never conflate an unreachable host with "CI OK".
    private func fetchCIBuildCounts(
        for profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> WidgetCIBuildCounts? {
        struct CIBuildItemStateOnlyDTO: Decodable {
            let state: String
            let unseen: Bool?
        }
        struct HubCIBuildHostStatusOnlyDTO: Decodable {
            let status: String
        }
        struct CIBuildsEnvelopeDTO: Decodable {
            let items: [CIBuildItemStateOnlyDTO]
            let unseenFailedCount: Int?
            let hosts: [HubCIBuildHostStatusOnlyDTO]?
        }

        guard let request = Self.makeCIRequest(for: profile, cookieHeader: cookieHeader) else {
            return nil
        }
        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            guard (200...299).contains(http.statusCode),
                  let decoded = try? JSONDecoder().decode(CIBuildsEnvelopeDTO.self, from: data) else {
                return nil
            }
            let items = decoded.items.map { (state: $0.state, unseen: $0.unseen) }
            if profile.kind == .hub {
                return WidgetCIBuildCounts.fromHubEnvelope(
                    items: items,
                    unseenFailedCount: decoded.unseenFailedCount,
                    hostStatuses: decoded.hosts?.map(\.status)
                )
            }
            return WidgetCIBuildCounts.fromEnvelope(
                items: items,
                unseenFailedCount: decoded.unseenFailedCount
            )
        } catch {
            return nil
        }
    }
}
