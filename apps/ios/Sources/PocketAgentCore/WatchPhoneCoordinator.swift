import Foundation

// MARK: - iPhone-Side Watch Relay Seams & Helpers

/// Provides saved server profiles and opaque `serverId` bindings (from `RemotePushManager`)
/// so wrist approval resolution enforces the exact same `serverId`-bound server verification
/// rules as PA-337 lock-screen actions.
public struct WatchServerIdentitySnapshot: Equatable, Sendable {
    public let profiles: [ServerProfile]
    public let serverIDsByURL: [String: String]
    public let pendingUnregisterURLs: Set<String>

    public init(
        profiles: [ServerProfile],
        serverIDsByURL: [String: String] = [:],
        pendingUnregisterURLs: Set<String> = []
    ) {
        self.profiles = profiles
        self.serverIDsByURL = serverIDsByURL
        self.pendingUnregisterURLs = pendingUnregisterURLs
    }
}

public protocol WatchServerIdentityProvider: Sendable {
    func currentServerIdentity() async -> WatchServerIdentitySnapshot
}

public struct StaticWatchServerIdentityProvider: WatchServerIdentityProvider, Sendable {
    public let snapshot: WatchServerIdentitySnapshot

    public init(snapshot: WatchServerIdentitySnapshot) {
        self.snapshot = snapshot
    }

    public func currentServerIdentity() async -> WatchServerIdentitySnapshot {
        snapshot
    }
}

/// Authoritative in-memory record of a live pending approval held strictly on iPhone.
///
/// The watch ONLY receives the sanitized `WatchPendingApprovalCard` projection
/// (`approvalId`, `agentKind`, `hostLabel`, `createdAtEpochSec`) — never `target`,
/// `sessionId`, `chatId`, `origin`, or `serverID`.
public struct WatchTrackedApproval: Equatable, Hashable, Sendable {
    public let approvalId: String
    public let target: ApprovalDecisionTarget
    public let agentKind: WatchAgentKind
    public let hostLabel: String
    public let profileID: UUID
    public let origin: Origin
    public let serverID: String?
    public let createdAt: Date

    public init(
        approvalId: String,
        target: ApprovalDecisionTarget,
        agentKind: WatchAgentKind,
        hostLabel: String,
        profileID: UUID,
        origin: Origin,
        serverID: String? = nil,
        createdAt: Date = Date()
    ) {
        self.approvalId = approvalId
        self.target = target
        self.agentKind = agentKind
        self.hostLabel = WatchPrivacySanitizer.sanitizeLabel(
            hostLabel,
            fallback: "Server",
            maxCodePoints: WatchCompanionLimits.maxHostLabelLength
        )
        self.profileID = profileID
        self.origin = origin
        self.serverID = serverID.flatMap(NotificationRoutingPayload.sanitizeOpaqueID)
        self.createdAt = createdAt
    }

    public var watchCard: WatchPendingApprovalCard {
        WatchPendingApprovalCard(
            approvalId: approvalId,
            agentKind: agentKind,
            hostLabel: hostLabel,
            createdAtEpochSec: Int64(createdAt.timeIntervalSince1970)
        )
    }
}

/// Bounded in-memory replay cache rejecting duplicate nonces across Watch requests.
public struct WatchNonceReplayTracker: Equatable, Sendable {
    private var seenOrder: [String] = []
    private var seenAtByNonce: [String: Date] = [:]
    public let maxEntries: Int
    public let retentionSeconds: TimeInterval

    public init(
        maxEntries: Int = WatchCompanionLimits.maxReplayCacheEntries,
        retentionSeconds: TimeInterval = WatchCompanionLimits.replayRetentionSeconds
    ) {
        self.maxEntries = max(1, maxEntries)
        self.retentionSeconds = max(1, retentionSeconds)
    }

    public var count: Int { seenAtByNonce.count }

    public mutating func prune(now: Date) {
        seenOrder.removeAll { nonce in
            guard let seenAt = seenAtByNonce[nonce] else { return true }
            if now.timeIntervalSince(seenAt) > retentionSeconds {
                seenAtByNonce.removeValue(forKey: nonce)
                return true
            }
            return false
        }
    }

    /// Returns `true` if `nonce` is fresh and records it; returns `false` if already seen.
    @discardableResult
    public mutating func acceptIfFresh(_ nonce: String, now: Date) -> Bool {
        prune(now: now)
        guard seenAtByNonce[nonce] == nil else {
            return false
        }
        seenAtByNonce[nonce] = now
        seenOrder.append(nonce)
        while seenOrder.count > maxEntries {
            let oldest = seenOrder.removeFirst()
            seenAtByNonce.removeValue(forKey: oldest)
        }
        return true
    }

    public mutating func clear() {
        seenOrder.removeAll()
        seenAtByNonce.removeAll()
    }
}

// MARK: - Type Bridges (WatchCompanion <-> WidgetSummary / NativeChrome / CaptureDestination)

public extension WatchReachability {
    init(widgetReachability: WidgetReachability) {
        switch widgetReachability {
        case .online: self = .online
        case .degraded: self = .degraded
        case .offline: self = .offline
        case .unauthenticated: self = .unauthenticated
        case .unconfigured: self = .unconfigured
        case .locked: self = .locked
        }
    }
}

public extension WatchAgentKind {
    init(nativeKind: NativeApprovalAgentKind) {
        switch nativeKind {
        case .coding: self = .coding
        case .pocket: self = .pocket
        }
    }
}

public extension WatchCaptureDestination {
    var captureDestination: CaptureDestination {
        switch self {
        case .dailyNote: return .dailyNote
        case .inboxNote: return .inboxNote
        }
    }
}

// MARK: - Minimal Private Decoders (discard titles, prompts, transcripts, commands, paths)

private struct WatchHubHostDetailDTO: Decodable {
    let hostId: String
    let label: String
    let online: Bool
    let status: String
    let summary: AgentStatusSummaryDTO?
}

private struct WatchHubSummaryWithHostsDTO: Decodable {
    let totals: HubAgentSummaryTotalsDTO
    let hosts: [WatchHubHostDetailDTO]
    let computedAt: Int64
}

private struct WatchMinimalSessionsResponseDTO: Decodable {
    struct Item: Decodable {
        let id: String
        let pendingApprovalsCount: Int?
        let pendingApprovalId: String?
    }
    let sessions: [Item]
}

private struct WatchMinimalPlannerChatsResponseDTO: Decodable {
    struct Item: Decodable {
        let id: String
        let awaitingApproval: Bool?
        let pendingApprovalId: String?
    }
    let chats: [Item]
}

private struct WatchMinimalVaultsResponseDTO: Decodable {
    let vaults: [SharedVaultHint]
}

// MARK: - Foundation-Only iPhone Coordinator

/// Coordinates all iPhone-side Apple Watch companion logic strictly in Foundation
/// so `PocketAgentCoreTests` covers every security, privacy, replay, lock, expiry,
/// approval resolution, voice-capture, wipe, and resync path on `x86sim`.
///
/// Security invariants:
/// 1. Watch NEVER receives credentials, cookies, tokens, URLs, commands, prompts,
///    transcripts, or file bodies — ONLY counts, reachability, opaque IDs, and
///    sanitized short labels.
/// 2. App Lock is enforced fail-closed (`lockChecker.isLockedForHeadlessExecution()`):
///    approvals and voice captures are refused while locked, and locking immediately
///    pushes a `.locked` summary clearing pending cards on the watch.
/// 3. Wrist Allow/Deny validates `approvalId` against the authoritative in-memory
///    pending set, checks expiry + replay nonce, binds to the server via
///    `NativePushServerMatcher` (origin + opaque `serverId` + not detaching), and
///    submits through `NativePushRequestBuilder.approvalDecisionRequest` +
///    `HeadlessHTTPTransport` (`SameOriginRedirectDelegate` refuses cross-origin redirects).
/// 4. Logout, server switch, server delete, and App Lock engage immediately clear
///    tracked approvals and produce a neutral/empty summary for `updateApplicationContext`.
/// 5. Latest summary is retained in memory so Watch session activation / reachability
///    changes resync automatically instead of silently dropping updates.
public actor WatchPhoneCoordinator {
    private static let maxTrackedApprovalsInMemory = WatchCompanionLimits.maxPendingApprovalCards * 4
    private static let maxHubHostsToQuery = 8

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    private let lockChecker: HeadlessAppLockChecker
    private let queueStore: OfflineCaptureQueueStore
    private let hintsStore: SharedCaptureHintsStore
    private let serverIdentityProvider: WatchServerIdentityProvider

    private var activeProfile: ServerProfile?
    private var isAuthenticated: Bool = false
    private var trackedApprovals: [String: WatchTrackedApproval] = [:]
    private var replayTracker = WatchNonceReplayTracker()
    private var latestWidgetSnapshot: WidgetSummarySnapshot?
    private var latestSummary: WatchSummaryPayload = .unconfigured()
    private var hasPendingSummaryPush: Bool = false

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        lockChecker: HeadlessAppLockChecker,
        queueStore: OfflineCaptureQueueStore,
        hintsStore: SharedCaptureHintsStore,
        serverIdentityProvider: WatchServerIdentityProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.lockChecker = lockChecker
        self.queueStore = queueStore
        self.hintsStore = hintsStore
        self.serverIdentityProvider = serverIdentityProvider
    }

    // MARK: - Introspection & Defer-or-Resync

    public func currentLatestSummary() -> WatchSummaryPayload {
        latestSummary
    }

    public func currentTrackedApprovalIDs() -> Set<String> {
        Set(trackedApprovals.keys)
    }

    public func needsSummaryPush() -> Bool {
        hasPendingSummaryPush
    }

    public func markSummaryPushed() {
        hasPendingSummaryPush = false
    }

    /// Returns the safe summary to push when `WCSession` activates or becomes reachable.
    /// Re-checks `lockChecker` so a previously unlocked summary can never leak after locking.
    public func summaryForResync(now: Date = Date()) -> WatchSummaryPayload {
        if lockChecker.isLockedForHeadlessExecution() {
            let locked = WatchSummaryPayload.locked(at: now)
            latestSummary = locked
            return locked
        }
        return latestSummary
    }

    // MARK: - Lifecycle & Wipe Paths

    @discardableResult
    public func handleAppLockChanged(
        isLocked: Bool,
        activeProfile: ServerProfile?,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        self.activeProfile = activeProfile
        if isLocked || lockChecker.isLockedForHeadlessExecution() {
            // Clear watch-exposed cards immediately and push neutral locked state.
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        return rebuildCurrentSummary(now: now)
    }

    @discardableResult
    public func handleAuthenticatedChanged(
        _ authenticated: Bool,
        profile: ServerProfile?,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        if let profile {
            self.activeProfile = profile
        }
        self.isAuthenticated = authenticated
        if !authenticated {
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            if lockChecker.isLockedForHeadlessExecution() {
                return recordOutboundSummary(.locked(at: now))
            }
            guard let target = self.activeProfile else {
                return recordOutboundSummary(.unconfigured(at: now))
            }
            return recordOutboundSummary(.unauthenticated(serverLabel: target.name, at: now))
        }
        return rebuildCurrentSummary(now: now)
    }

    @discardableResult
    public func handleServerSwitched(
        to profile: ServerProfile?,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        let changed = activeProfile?.id != profile?.id || activeProfile?.urlString != profile?.urlString
        activeProfile = profile
        if changed {
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            isAuthenticated = false
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return recordOutboundSummary(.locked(at: now))
        }
        guard let profile else {
            return recordOutboundSummary(.unconfigured(at: now))
        }
        return recordOutboundSummary(
            WatchSummaryPayload(
                reachability: .offline,
                serverLabel: profile.name,
                updatedAtEpochSec: Int64(now.timeIntervalSince1970)
            )
        )
    }

    @discardableResult
    public func handleServerDeleted(
        _ deletedProfile: ServerProfile,
        remainingActiveProfile: ServerProfile?,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        trackedApprovals = trackedApprovals.filter { $0.value.profileID != deletedProfile.id }
        if latestWidgetSnapshot?.profileID == deletedProfile.id {
            latestWidgetSnapshot = nil
        }
        if activeProfile?.id == deletedProfile.id {
            activeProfile = remainingActiveProfile
            isAuthenticated = false
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return recordOutboundSummary(.locked(at: now))
        }
        guard let remaining = activeProfile else {
            return recordOutboundSummary(.unconfigured(at: now))
        }
        return rebuildCurrentSummary(now: now, fallbackProfile: remaining)
    }

    // MARK: - Live Updates from Bridge / Widget Summary

    @discardableResult
    public func applyWidgetSummarySnapshot(
        _ snapshot: WidgetSummarySnapshot,
        profile: ServerProfile?,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        if let profile {
            if activeProfile?.id != profile.id {
                trackedApprovals.removeAll()
            }
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() || snapshot.reachability == .locked {
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            return recordOutboundSummary(.locked(at: now))
        }
        latestWidgetSnapshot = snapshot
        if snapshot.reachability == .unauthenticated {
            isAuthenticated = false
            trackedApprovals.removeAll()
        } else if snapshot.reachability == .unconfigured {
            isAuthenticated = false
            trackedApprovals.removeAll()
        } else if snapshot.reachability == .online || snapshot.reachability == .degraded {
            isAuthenticated = true
            if snapshot.pendingApprovals == 0 {
                trackedApprovals.removeAll()
            }
        }
        return rebuildCurrentSummary(now: now)
    }

    /// Registers an active pending approval observed from the web bridge (`showApprovalBanner`).
    @discardableResult
    public func upsertBridgeApproval(
        _ banner: ApprovalBannerPayload,
        profile: ServerProfile,
        serverID: String? = nil,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        if activeProfile?.id != profile.id {
            trackedApprovals.removeAll()
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        guard let origin = profile.origin else {
            return latestSummary
        }
        let routing = NotificationRoutingPayload(
            url: banner.url,
            origin: origin,
            serverID: serverID,
            hostID: banner.hostId,
            sessionID: banner.sessionId,
            approvalID: banner.approvalId
        )
        guard let target = routing.resolveApprovalTarget() else {
            return latestSummary
        }
        let hostLabel = resolveHostLabel(hostID: banner.hostId, profile: profile)
        let tracked = WatchTrackedApproval(
            approvalId: banner.approvalId,
            target: target,
            agentKind: WatchAgentKind(nativeKind: banner.agentKind),
            hostLabel: hostLabel,
            profileID: profile.id,
            origin: origin,
            serverID: serverID,
            createdAt: trackedApprovals[banner.approvalId]?.createdAt ?? now
        )
        upsertTrackedApproval(tracked)
        isAuthenticated = true
        return rebuildCurrentSummary(now: now)
    }

    @discardableResult
    public func dismissBridgeApproval(
        approvalID: String,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        trackedApprovals.removeValue(forKey: approvalID)
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        return rebuildCurrentSummary(now: now)
    }

    /// Directly seeds a tracked approval (used by live server sync and unit tests).
    @discardableResult
    public func trackApproval(
        _ tracked: WatchTrackedApproval,
        profile: ServerProfile,
        now: Date = Date()
    ) -> WatchSummaryPayload {
        if activeProfile?.id != profile.id {
            trackedApprovals.removeAll()
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        upsertTrackedApproval(tracked)
        return rebuildCurrentSummary(now: now)
    }

    // MARK: - Authenticated Live Refresh (Watch `request_sync` / Foreground Refresh)

    /// Refreshes counts-only status (`GET /api/agents/summary` or `/api/hub/agents/summary`)
    /// and minimal pending approval IDs (`GET [/h/<id>]/api/sessions` & `/api/planner/chats`)
    /// using the iPhone's Keychain/WebKit session cookie and `SameOriginRedirectDelegate`.
    @discardableResult
    public func refreshFromServer(
        profile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> WatchSummaryPayload {
        let effectiveProfile = profile ?? activeProfile
        if let profile {
            if activeProfile?.id != profile.id {
                trackedApprovals.removeAll()
            }
            activeProfile = profile
        }

        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }

        guard let active = effectiveProfile else {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.unconfigured(at: now))
        }

        guard let baseURL = active.url,
              let origin = active.origin,
              let originGuard = OriginGuard(allowedURLString: active.urlString) else {
            return recordOutboundSummary(.offline(serverLabel: active.name, at: now))
        }

        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            isAuthenticated = false
            trackedApprovals.removeAll()
            return recordOutboundSummary(.unauthenticated(serverLabel: active.name, at: now))
        }

        guard let summaryReq = WidgetSummaryClient.makeRequest(for: active, cookieHeader: cookieHeader) else {
            return recordOutboundSummary(.offline(serverLabel: active.name, at: now))
        }

        let summaryData: Data
        let summaryHTTP: HTTPURLResponse
        do {
            (summaryData, summaryHTTP) = try await transport.data(for: summaryReq, originGuard: originGuard)
        } catch {
            return recordOutboundSummary(.offline(serverLabel: active.name, at: now))
        }

        if summaryHTTP.statusCode == 401 || summaryHTTP.statusCode == 403 {
            isAuthenticated = false
            trackedApprovals.removeAll()
            return recordOutboundSummary(.unauthenticated(serverLabel: active.name, at: now))
        }
        guard (200...299).contains(summaryHTTP.statusCode) else {
            return recordOutboundSummary(.offline(serverLabel: active.name, at: now))
        }

        isAuthenticated = true
        let identity = await serverIdentityProvider.currentServerIdentity()
        let boundServerID = identity.serverIDsByURL[active.urlString]

        let decoder = JSONDecoder()
        if active.kind == .hub,
           let hubDTO = try? decoder.decode(WatchHubSummaryWithHostsDTO.self, from: summaryData) {
            let totalHosts = hubDTO.hosts.count
            let onlineHosts = hubDTO.hosts.filter { $0.online && $0.status == "ok" }.count
            let reachability: WatchReachability = (totalHosts > 0 && onlineHosts < totalHosts) ? .degraded : .online

            var freshApprovals: [String: WatchTrackedApproval] = [:]
            if hubDTO.totals.needYou > 0 {
                let candidateHosts = hubDTO.hosts
                    .filter { $0.online && $0.status == "ok" && ($0.summary?.needYou ?? 0) > 0 }
                    .prefix(Self.maxHubHostsToQuery)
                for host in candidateHosts {
                    let codingNeed = host.summary?.byKind.coding.needYou ?? 0
                    let pocketNeed = host.summary?.byKind.pocket.needYou ?? 0
                    let hostItems = await fetchMinimalApprovalsForHost(
                        profile: active,
                        origin: origin,
                        originGuard: originGuard,
                        cookieHeader: cookieHeader,
                        hostID: host.hostId,
                        hostLabel: host.label,
                        serverID: boundServerID,
                        includeCoding: codingNeed > 0,
                        includePocket: pocketNeed > 0,
                        now: now
                    )
                    for item in hostItems {
                        freshApprovals[item.approvalId] = item
                    }
                }
            }
            reconcileTrackedApprovals(freshApprovals, forProfileID: active.id)

            let payload = WatchSummaryPayload(
                reachability: reachability,
                serverLabel: active.name,
                pendingApprovalsCount: hubDTO.totals.needYou,
                runningAgentsCount: hubDTO.totals.running,
                codingAgentsCount: hubDTO.totals.byKind.coding.running,
                pocketAgentsCount: hubDTO.totals.byKind.pocket.running,
                onlineHosts: onlineHosts,
                totalHosts: totalHosts,
                pendingApprovals: projectedWatchCards(),
                updatedAtEpochSec: Int64(now.timeIntervalSince1970)
            )
            return recordOutboundSummary(payload)
        }

        guard let standaloneDTO = try? decoder.decode(AgentStatusSummaryDTO.self, from: summaryData) else {
            return recordOutboundSummary(.offline(serverLabel: active.name, at: now))
        }

        var freshApprovals: [String: WatchTrackedApproval] = [:]
        if standaloneDTO.needYou > 0 {
            let items = await fetchMinimalApprovalsForHost(
                profile: active,
                origin: origin,
                originGuard: originGuard,
                cookieHeader: cookieHeader,
                hostID: nil,
                hostLabel: active.name,
                serverID: boundServerID,
                includeCoding: standaloneDTO.byKind.coding.needYou > 0,
                includePocket: standaloneDTO.byKind.pocket.needYou > 0,
                now: now
            )
            for item in items {
                freshApprovals[item.approvalId] = item
            }
        }
        reconcileTrackedApprovals(freshApprovals, forProfileID: active.id)

        let payload = WatchSummaryPayload(
            reachability: .online,
            serverLabel: active.name,
            pendingApprovalsCount: standaloneDTO.needYou,
            runningAgentsCount: standaloneDTO.running,
            codingAgentsCount: standaloneDTO.byKind.coding.running,
            pocketAgentsCount: standaloneDTO.byKind.pocket.running,
            onlineHosts: 1,
            totalHosts: 1,
            pendingApprovals: projectedWatchCards(),
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        return recordOutboundSummary(payload)
    }

    // MARK: - Wrist Approve / Deny Resolution

    /// Processes an explicit Allow/Deny decision from the Apple Watch detail
    /// confirmation screen. Never auto-approves, always enforces App Lock fail-closed,
    /// expiry, nonce replay protection, pending-set membership, `serverId` binding,
    /// and cross-origin redirect refusal.
    public func handleApprovalDecision(
        _ request: WatchApprovalDecisionRequest,
        fallbackProfile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> (response: WatchApprovalDecisionResponse, updatedSummary: WatchSummaryPayload) {
        // 1. App Lock gating (fail-closed).
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            let locked = recordOutboundSummary(.locked(at: now))
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedLocked,
                message: "Unlock PocketAgent on iPhone to continue."
            )
            return (resp, locked)
        }

        // 2. Expiry & clock-skew check.
        let age = now.timeIntervalSince(request.sentAt)
        if age > WatchCompanionLimits.approvalActionTTLSeconds
            || age < -WatchCompanionLimits.maxClockSkewForwardSeconds {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .expired,
                message: "Request expired. Refresh on Watch."
            )
            return (resp, latestSummary)
        }

        // 3. Replay / duplicate nonce protection.
        guard replayTracker.acceptIfFresh(request.nonce, now: now) else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .duplicate,
                message: "Decision already processed."
            )
            return (resp, latestSummary)
        }

        // 4. Signed-in & active profile check.
        let resolvedProfile = activeProfile ?? fallbackProfile
        guard let profile = resolvedProfile,
              let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            let summary = recordOutboundSummary(.unconfigured(at: now))
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedSignedOut,
                message: "Sign in to PocketAgent on iPhone."
            )
            return (resp, summary)
        }

        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            isAuthenticated = false
            trackedApprovals.removeAll()
            let summary = recordOutboundSummary(.unauthenticated(serverLabel: profile.name, at: now))
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedSignedOut,
                message: "Sign in to PocketAgent on iPhone."
            )
            return (resp, summary)
        }

        // 5. Validate `approvalId` against the authoritative currently pending set.
        guard let tracked = trackedApprovals[request.approvalId],
              tracked.profileID == profile.id,
              tracked.origin == profile.origin else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .expired,
                message: "Approval is no longer pending."
            )
            return (resp, rebuildCurrentSummary(now: now))
        }

        // 6. Server identity (`serverId` + origin + non-detaching) verification matching PA-337.
        let identity = await serverIdentityProvider.currentServerIdentity()
        let match = NativePushServerMatcher.resolve(
            profiles: identity.profiles,
            activeProfile: profile,
            serverIDsByURL: identity.serverIDsByURL,
            pendingUnregisterURLs: identity.pendingUnregisterURLs,
            payloadServerID: tracked.serverID,
            expectedOrigin: tracked.origin
        )
        let matchedProfile: ServerProfile
        let verifiedIdentity: Bool
        switch match {
        case .matched(let matched, let verified) where matched.id == profile.id:
            matchedProfile = matched
            verifiedIdentity = verified
        case .matched, .mismatched, .unverified:
            trackedApprovals.removeValue(forKey: request.approvalId)
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Server changed. Refresh on Watch."
            )
            return (resp, rebuildCurrentSummary(now: now))
        }

        // 7. Submit through the exact existing approval resolution path with SameOriginRedirectDelegate.
        let allow = request.decision == .allow
        guard let httpReq = NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: matchedProfile.urlString,
            target: tracked.target,
            allow: allow,
            cookieHeader: cookieHeader
        ) else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Invalid approval endpoint."
            )
            return (resp, latestSummary)
        }

        let statusCode: Int
        do {
            if tracked.target.expectsStreamingResponse {
                let http = try await transport.streamSSE(
                    for: httpReq,
                    originGuard: originGuard,
                    maxBytes: 4096,
                    onLine: { _ in false }
                )
                statusCode = http.statusCode
            } else {
                let (_, http) = try await transport.data(for: httpReq, originGuard: originGuard)
                statusCode = http.statusCode
            }
        } catch HeadlessClientError.crossOriginRedirectRefused {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Blocked cross-origin redirect."
            )
            return (resp, latestSummary)
        } catch {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Could not reach server."
            )
            return (resp, latestSummary)
        }

        let outcome = ApprovalActionOutcome.fromHTTPStatus(
            statusCode,
            verifiedServerIdentity: verifiedIdentity
        )

        switch outcome {
        case .resolved:
            isAuthenticated = true
            trackedApprovals.removeValue(forKey: request.approvalId)
            let summary = rebuildSummaryAfterLocalRemoval(profile: matchedProfile, now: now)
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .resolved,
                message: allow ? "Allowed." : "Denied."
            )
            return (resp, summary)

        case .alreadyResolved:
            isAuthenticated = true
            trackedApprovals.removeValue(forKey: request.approvalId)
            let summary = rebuildSummaryAfterLocalRemoval(profile: matchedProfile, now: now)
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .alreadyResolved,
                message: "Already resolved."
            )
            return (resp, summary)

        case .needsReauth:
            isAuthenticated = false
            trackedApprovals.removeAll()
            let summary = recordOutboundSummary(.unauthenticated(serverLabel: matchedProfile.name, at: now))
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedSignedOut,
                message: "Sign in to PocketAgent on iPhone."
            )
            return (resp, summary)

        case .requiresInApp:
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedRequiresInApp,
                message: "Answer this prompt on iPhone."
            )
            return (resp, latestSummary)

        case .serverMismatch, .unverifiedServer, .notFoundUnverified, .failed:
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Server error (\(statusCode))."
            )
            return (resp, latestSummary)
        }
    }

    // MARK: - Wrist Voice Capture -> OfflineCaptureQueueStore

    /// Accepts a bounded, surrogate-safe voice note from Apple Watch and enqueues it
    /// into `OfflineCaptureQueueStore` (Daily Note or Inbox). Strictly refuses while
    /// App Lock is enabled and locked.
    public func handleVoiceCapture(
        _ request: WatchVoiceCaptureRequest,
        fallbackProfile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> WatchVoiceCaptureResponse {
        // 1. App Lock gating (fail-closed).
        if lockChecker.isLockedForHeadlessExecution() {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedLocked,
                destination: request.destination,
                message: "Unlock PocketAgent on iPhone to save notes."
            )
        }

        // 2. Expiry & clock-skew check.
        let age = now.timeIntervalSince(request.sentAt)
        if age > WatchCompanionLimits.voiceCaptureTTLSeconds
            || age < -WatchCompanionLimits.maxClockSkewForwardSeconds {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .invalid,
                destination: request.destination,
                message: "Voice note expired. Try again."
            )
        }

        // 3. Surrogate-safe validation & code-point truncation.
        guard let cleanText = WatchPrivacySanitizer.sanitizeVoiceNoteText(
            request.text,
            maxCodePoints: WatchCompanionLimits.maxVoiceNoteCodePoints
        ) else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .invalid,
                destination: request.destination,
                message: "Nothing to save."
            )
        }

        // 4. Replay / duplicate nonce check.
        guard replayTracker.acceptIfFresh(request.nonce, now: now) else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .deduplicated,
                destination: request.destination,
                message: "Already saved to \(request.destination.displayName)."
            )
        }

        // 5. Require configured & signed-in server profile.
        let resolvedProfile = activeProfile ?? fallbackProfile
        guard let profile = resolvedProfile,
              let baseURL = profile.url else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedSignedOut,
                destination: request.destination,
                message: "Connect a server in PocketAgent on iPhone."
            )
        }

        let cookieHeader = await cookieProvider.cookieHeader(for: baseURL)
        let hasValidCookie = cookieHeader.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        guard isAuthenticated || hasValidCookie else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedSignedOut,
                destination: request.destination,
                message: "Sign in to PocketAgent on iPhone."
            )
        }

        // 6. Resolve cached (or live) host + vault destination.
        let resolved = await resolveHostAndVaultForCapture(
            profile: profile,
            cookieHeader: cookieHeader
        )
        guard let vaultID = resolved.vaultID else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: request.destination,
                message: "Open Notes on iPhone once to choose a vault."
            )
        }

        // 7. Enqueue into `OfflineCaptureQueueStore` (reusing existing Daily Note / Inbox flow).
        let draft = CaptureDraft(
            captureID: "watch-\(request.nonce)",
            profileID: profile.id,
            hostID: resolved.hostID,
            vaultID: vaultID,
            destination: request.destination.captureDestination,
            text: cleanText
        )

        switch queueStore.enqueue(draft, now: now) {
        case .enqueued:
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .queued,
                destination: request.destination,
                message: "Saved to \(request.destination.displayName)."
            )
        case .deduplicated:
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .deduplicated,
                destination: request.destination,
                message: "Already saved to \(request.destination.displayName)."
            )
        case .rejected(let reason):
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: request.destination,
                message: WatchPrivacySanitizer.sanitizeMessage(
                    reason.localizedDescription,
                    fallback: "Could not save note."
                )
            )
        }
    }

    // MARK: - Private Helpers

    private func recordOutboundSummary(_ summary: WatchSummaryPayload) -> WatchSummaryPayload {
        latestSummary = summary
        hasPendingSummaryPush = true
        return summary
    }

    private func upsertTrackedApproval(_ tracked: WatchTrackedApproval) {
        trackedApprovals[tracked.approvalId] = tracked
        if trackedApprovals.count > Self.maxTrackedApprovalsInMemory {
            let sortedOldestFirst = trackedApprovals.values.sorted { $0.createdAt < $1.createdAt }
            let excess = trackedApprovals.count - Self.maxTrackedApprovalsInMemory
            for item in sortedOldestFirst.prefix(excess) {
                trackedApprovals.removeValue(forKey: item.approvalId)
            }
        }
    }

    private func reconcileTrackedApprovals(
        _ fresh: [String: WatchTrackedApproval],
        forProfileID profileID: UUID
    ) {
        // Preserve original first-seen `createdAt` for approvals still pending.
        var merged: [String: WatchTrackedApproval] = [:]
        for (id, item) in fresh {
            if let existing = trackedApprovals[id], existing.profileID == profileID {
                merged[id] = WatchTrackedApproval(
                    approvalId: item.approvalId,
                    target: item.target,
                    agentKind: item.agentKind,
                    hostLabel: item.hostLabel,
                    profileID: item.profileID,
                    origin: item.origin,
                    serverID: item.serverID,
                    createdAt: existing.createdAt
                )
            } else {
                merged[id] = item
            }
        }
        trackedApprovals = merged
    }

    private func projectedWatchCards() -> [WatchPendingApprovalCard] {
        trackedApprovals.values
            .sorted { lhs, rhs in
                if lhs.createdAt != rhs.createdAt {
                    return lhs.createdAt > rhs.createdAt
                }
                return lhs.approvalId < rhs.approvalId
            }
            .prefix(WatchCompanionLimits.maxPendingApprovalCards)
            .map(\.watchCard)
    }

    private func rebuildCurrentSummary(
        now: Date,
        fallbackProfile: ServerProfile? = nil
    ) -> WatchSummaryPayload {
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        guard let profile = activeProfile ?? fallbackProfile else {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.unconfigured(at: now))
        }

        let cards = projectedWatchCards()
        if let snap = latestWidgetSnapshot, snap.profileID == profile.id {
            let reach = WatchReachability(widgetReachability: snap.reachability)
            let effectivePending = reach.isRestricted ? 0 : max(snap.pendingApprovals, cards.count)
            let payload = WatchSummaryPayload(
                reachability: reach,
                serverLabel: profile.name,
                pendingApprovalsCount: effectivePending,
                runningAgentsCount: snap.activeAgents,
                codingAgentsCount: snap.activeCodingAgents,
                pocketAgentsCount: snap.activePocketAgents,
                onlineHosts: snap.onlineHosts,
                totalHosts: snap.totalHosts,
                pendingApprovals: cards,
                updatedAtEpochSec: Int64(now.timeIntervalSince1970)
            )
            return recordOutboundSummary(payload)
        }

        let reach: WatchReachability = isAuthenticated ? .online : .unauthenticated
        let payload = WatchSummaryPayload(
            reachability: reach,
            serverLabel: profile.name,
            pendingApprovalsCount: cards.count,
            runningAgentsCount: latestSummary.runningAgentsCount,
            codingAgentsCount: latestSummary.codingAgentsCount,
            pocketAgentsCount: latestSummary.pocketAgentsCount,
            onlineHosts: profile.kind == .hub ? latestSummary.onlineHosts : (reach == .online ? 1 : 0),
            totalHosts: profile.kind == .hub ? latestSummary.totalHosts : 1,
            pendingApprovals: cards,
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        return recordOutboundSummary(payload)
    }

    private func rebuildSummaryAfterLocalRemoval(
        profile: ServerProfile,
        now: Date
    ) -> WatchSummaryPayload {
        if lockChecker.isLockedForHeadlessExecution() {
            trackedApprovals.removeAll()
            return recordOutboundSummary(.locked(at: now))
        }
        let cards = projectedWatchCards()
        let nextCount = max(cards.count, max(0, latestSummary.pendingApprovalsCount - 1))
        let reachability: WatchReachability = latestSummary.reachability.isRestricted
            ? .online
            : latestSummary.reachability
        let payload = WatchSummaryPayload(
            reachability: reachability,
            serverLabel: profile.name,
            pendingApprovalsCount: nextCount,
            runningAgentsCount: latestSummary.runningAgentsCount,
            codingAgentsCount: latestSummary.codingAgentsCount,
            pocketAgentsCount: latestSummary.pocketAgentsCount,
            onlineHosts: profile.kind == .hub ? latestSummary.onlineHosts : max(1, latestSummary.onlineHosts),
            totalHosts: profile.kind == .hub ? latestSummary.totalHosts : max(1, latestSummary.totalHosts),
            pendingApprovals: cards,
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        return recordOutboundSummary(payload)
    }

    private func resolveHostLabel(hostID: String?, profile: ServerProfile) -> String {
        if let hostID,
           let hints = hintsStore.load(forProfileID: profile.id),
           let host = hints.hosts.first(where: { $0.id == hostID }) {
            return WatchPrivacySanitizer.sanitizeLabel(
                host.label,
                fallback: profile.name,
                maxCodePoints: WatchCompanionLimits.maxHostLabelLength
            )
        }
        return WatchPrivacySanitizer.sanitizeLabel(
            profile.name,
            fallback: "Server",
            maxCodePoints: WatchCompanionLimits.maxHostLabelLength
        )
    }

    private func fetchMinimalApprovalsForHost(
        profile: ServerProfile,
        origin: Origin,
        originGuard: OriginGuard,
        cookieHeader: String,
        hostID: String?,
        hostLabel: String,
        serverID: String?,
        includeCoding: Bool,
        includePocket: Bool,
        now: Date
    ) async -> [WatchTrackedApproval] {
        var found: [WatchTrackedApproval] = []
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)

        if includeCoding,
           let req = makeAuthenticatedGet(
               baseURLString: profile.urlString,
               path: "\(prefix)/api/sessions",
               cookieHeader: cookieHeader
           ),
           let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
           (200...299).contains(http.statusCode),
           let decoded = try? JSONDecoder().decode(WatchMinimalSessionsResponseDTO.self, from: data) {
            for session in decoded.sessions {
                guard (session.pendingApprovalsCount ?? 0) > 0,
                      let approvalID = NotificationRoutingPayload.sanitizeOpaqueID(session.pendingApprovalId),
                      let sessionID = NotificationRoutingPayload.sanitizeOpaqueID(session.id) else {
                    continue
                }
                found.append(
                    WatchTrackedApproval(
                        approvalId: approvalID,
                        target: .session(sessionID: sessionID, approvalID: approvalID, hostID: hostID),
                        agentKind: .coding,
                        hostLabel: hostLabel,
                        profileID: profile.id,
                        origin: origin,
                        serverID: serverID,
                        createdAt: now
                    )
                )
            }
        }

        if includePocket,
           let req = makeAuthenticatedGet(
               baseURLString: profile.urlString,
               path: "\(prefix)/api/planner/chats",
               cookieHeader: cookieHeader
           ),
           let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
           (200...299).contains(http.statusCode),
           let decoded = try? JSONDecoder().decode(WatchMinimalPlannerChatsResponseDTO.self, from: data) {
            for chat in decoded.chats {
                guard chat.awaitingApproval == true,
                      let approvalID = NotificationRoutingPayload.sanitizeOpaqueID(chat.pendingApprovalId),
                      let chatID = NotificationRoutingPayload.sanitizeOpaqueID(chat.id) else {
                    continue
                }
                found.append(
                    WatchTrackedApproval(
                        approvalId: approvalID,
                        target: .planner(chatID: chatID, approvalID: approvalID, hostID: hostID),
                        agentKind: .pocket,
                        hostLabel: hostLabel,
                        profileID: profile.id,
                        origin: origin,
                        serverID: serverID,
                        createdAt: now
                    )
                )
            }
        }

        return found
    }

    private func resolveHostAndVaultForCapture(
        profile: ServerProfile,
        cookieHeader: String?
    ) async -> (hostID: String?, vaultID: String?) {
        let hints = hintsStore.load(forProfileID: profile.id)
        let hostID: String?
        if profile.kind == .hub {
            hostID = hints?.lastHostID
                ?? hints?.hosts.first(where: \.isDefault)?.id
                ?? hints?.hosts.first?.id
        } else {
            hostID = nil
        }

        let cachedVaults = hints?.vaults(forHostID: hostID) ?? []
        if let lastVault = hints?.lastVaultID,
           cachedVaults.isEmpty || cachedVaults.contains(where: { $0.id == lastVault }) {
            return (hostID, lastVault)
        }
        if let firstCached = cachedVaults.first?.id {
            return (hostID, firstCached)
        }

        // Best-effort live vault fetch when online with a valid cookie.
        if let cookieHeader,
           !cookieHeader.isEmpty,
           let originGuard = OriginGuard(allowedURLString: profile.urlString),
           let vaultsReq = CaptureRequestBuilder.listVaultsRequest(
               baseURLString: profile.urlString,
               hostID: hostID,
               cookieHeader: cookieHeader
           ),
           let (data, http) = try? await transport.data(for: vaultsReq, originGuard: originGuard),
           (200...299).contains(http.statusCode),
           let decoded = try? JSONDecoder().decode(WatchMinimalVaultsResponseDTO.self, from: data),
           let first = decoded.vaults.first {
            var updatedHints = hints ?? SharedCaptureHints(profileID: profile.id)
            let key = hostID ?? SharedCaptureHints.defaultHostKey
            updatedHints.vaultsByHost[key] = decoded.vaults
            updatedHints.updatedAt = Date()
            try? hintsStore.save(updatedHints)
            return (hostID, first.id)
        }

        return (hostID, nil)
    }

    private func makeAuthenticatedGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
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
}
