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
        }
    }
}

/// Counts-only snapshot rendered by Home Screen & Lock Screen widgets and cached
/// in `widget-summary.json`. Never stores prompts, titles, paths, logs, or secrets.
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
    public let fetchedAt: Date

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
        fetchedAt: Date = Date()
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
        self.fetchedAt = fetchedAt
    }

    public func isStale(at now: Date = Date(), maxAgeSeconds: TimeInterval = 900) -> Bool {
        now.timeIntervalSince(fetchedAt) >= maxAgeSeconds
    }

    public var hasAttention: Bool {
        pendingApprovals > 0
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

    public static func fromStandalone(
        _ dto: AgentStatusSummaryDTO,
        profile: ServerProfile,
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
            fetchedAt: fetchedAt
        )
    }

    public static func fromHub(
        _ dto: HubAgentSummaryResponseDTO,
        profile: ServerProfile,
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
        fetchedAt: Date = Date()
    ) -> WidgetSummarySnapshot {
        let sameProfile = previous?.profileID == profile.id ? previous : nil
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
            fetchedAt: sameProfile?.fetchedAt ?? fetchedAt
        )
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
        case .unauthenticated, .unconfigured:
            interval = 1800
        }
        return now.addingTimeInterval(interval)
    }

    public static func approvalsURL(hostID: String? = nil) -> URL {
        if let hostID, !hostID.isEmpty,
           var comps = URLComponents(string: "pocketagent://agents") {
            comps.queryItems = [URLQueryItem(name: "host", value: hostID)]
            if let url = comps.url { return url }
        }
        return URL(string: "pocketagent://agents")!
    }

    public static func quickCaptureURL(hostID: String? = nil) -> URL {
        if let hostID, !hostID.isEmpty,
           var comps = URLComponents(string: "pocketagent://quick-capture") {
            comps.queryItems = [URLQueryItem(name: "host", value: hostID)]
            if let url = comps.url { return url }
        }
        return URL(string: "pocketagent://quick-capture")!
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

/// Lightweight authenticated `URLSession` client fetching `GET /api/agents/summary`
/// (standalone) or `GET /api/hub/agents/summary` (Hub) for Home & Lock Screen widgets.
public struct WidgetSummaryClient: @unchecked Sendable {
    private let session: URLSession
    private let cookieProvider: SessionCookieProvider

    public init(session: URLSession = .shared, cookieProvider: SessionCookieProvider) {
        self.session = session
        self.cookieProvider = cookieProvider
    }

    public static func makeRequest(for profile: ServerProfile, cookieHeader: String) -> URLRequest? {
        let path = WidgetSummaryMapper.endpointPath(for: profile.kind)
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let url = URL(string: "\(normalized)\(path)") else {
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
        now: Date = Date()
    ) async -> WidgetSummarySnapshot {
        guard let baseURL = profile.url,
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            return WidgetSummaryMapper.unauthenticated(profile: profile, fetchedAt: now)
        }
        guard let request = Self.makeRequest(for: profile, cookieHeader: cookieHeader) else {
            return WidgetSummaryMapper.offline(profile: profile, previous: previous, fetchedAt: now)
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return WidgetSummaryMapper.offline(profile: profile, previous: previous, fetchedAt: now)
            }
            if http.statusCode == 401 || http.statusCode == 403 {
                return WidgetSummaryMapper.unauthenticated(profile: profile, fetchedAt: now)
            }
            guard (200...299).contains(http.statusCode) else {
                return WidgetSummaryMapper.offline(profile: profile, previous: previous, fetchedAt: now)
            }
            let decoder = JSONDecoder()
            if profile.kind == .hub {
                if let hubDTO = try? decoder.decode(HubAgentSummaryResponseDTO.self, from: data) {
                    return WidgetSummaryMapper.fromHub(hubDTO, profile: profile, fetchedAt: now)
                }
            } else if let standaloneDTO = try? decoder.decode(AgentStatusSummaryDTO.self, from: data) {
                return WidgetSummaryMapper.fromStandalone(standaloneDTO, profile: profile, fetchedAt: now)
            }
            return WidgetSummaryMapper.offline(profile: profile, previous: previous, fetchedAt: now)
        } catch {
            return WidgetSummaryMapper.offline(profile: profile, previous: previous, fetchedAt: now)
        }
    }
}
