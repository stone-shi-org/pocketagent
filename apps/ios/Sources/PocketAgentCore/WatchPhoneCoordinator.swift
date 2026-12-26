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

    public func contains(_ nonce: String, now: Date) -> Bool {
        guard let seenAt = seenAtByNonce[nonce] else { return false }
        return now.timeIntervalSince(seenAt) <= retentionSeconds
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

/// Outcome of a `WatchPhoneCoordinator.refreshFromServerOutcome` call.
/// Distinguishes a live committed refresh from one abandoned due to an intervening
/// wipe (App Lock, logout, server switch, or server delete).
public enum WatchRefreshResult: Equatable, Sendable {
    case refreshed(WatchSummaryPayload)
    case abandoned(currentSummary: WatchSummaryPayload)

    public var summary: WatchSummaryPayload {
        switch self {
        case .refreshed(let summary), .abandoned(let summary):
            return summary
        }
    }

    public var wasAbandoned: Bool {
        if case .abandoned = self { return true }
        return false
    }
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
/// 3. A monotonic `stateGeneration` counter is bumped on every wipe/invalidation path
///    (App Lock engage, logout, server switch, server delete). Async refreshes,
///    approval decisions, and voice captures capture `stateGeneration` on entry and
///    verify BOTH `stateGeneration` AND `lockChecker` after every `await` — abandoning
///    stale results without writing approvals, consuming nonces, sending POSTs, or
///    publishing unlocked summaries.
/// 4. Wrist Allow/Deny validates `approvalId` against the authoritative in-memory
///    pending set, checks expiry + replay nonce, binds to the server via
///    `NativePushServerMatcher` (origin + opaque `serverId` + not detaching), and
///    submits through `NativePushRequestBuilder.approvalDecisionRequest` +
///    `HeadlessHTTPTransport` (`SameOriginRedirectDelegate` refuses cross-origin redirects).
/// 5. Logout, server switch, server delete, and App Lock engage immediately clear
///    tracked approvals and produce a neutral/empty summary for `updateApplicationContext`.
/// 6. Latest summary is retained in memory so Watch session activation / reachability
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

    private var stateGeneration: UInt64 = 0
    private var activeProfile: ServerProfile?
    private var isAuthenticated: Bool = false
    private var trackedApprovals: [String: WatchTrackedApproval] = [:]
    private var replayTracker = WatchNonceReplayTracker()
    private var inFlightNonces: Set<String> = []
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

    public func currentStateGeneration() -> UInt64 {
        stateGeneration
    }

    public func currentLatestSummary() -> WatchSummaryPayload {
        latestSummary
    }

    public func currentTrackedApprovalIDs() -> Set<String> {
        Set(trackedApprovals.keys)
    }

    public func isNonceRecorded(_ nonce: String, now: Date = Date()) -> Bool {
        replayTracker.contains(nonce, now: now)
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
            return wipeForLock(now: now)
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
        let profileChanged = self.activeProfile?.id != activeProfile?.id
            || self.activeProfile?.urlString != activeProfile?.urlString
        self.activeProfile = activeProfile
        if isLocked || lockChecker.isLockedForHeadlessExecution() {
            // Clear watch-exposed cards immediately, bump generation, and push neutral locked state.
            return wipeForLock(now: now)
        }
        if profileChanged {
            bumpGeneration()
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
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
            if self.activeProfile?.id != profile.id || self.activeProfile?.urlString != profile.urlString {
                bumpGeneration()
                trackedApprovals.removeAll()
                latestWidgetSnapshot = nil
            }
            self.activeProfile = profile
        }
        self.isAuthenticated = authenticated
        if !authenticated {
            bumpGeneration()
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
        if changed || profile == nil {
            bumpGeneration()
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            isAuthenticated = false
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return wipeForLock(now: now)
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
        bumpGeneration()
        trackedApprovals = trackedApprovals.filter { $0.value.profileID != deletedProfile.id }
        if latestWidgetSnapshot?.profileID == deletedProfile.id {
            latestWidgetSnapshot = nil
        }
        if activeProfile?.id == deletedProfile.id {
            activeProfile = remainingActiveProfile
            isAuthenticated = false
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return wipeForLock(now: now)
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
                bumpGeneration()
                trackedApprovals.removeAll()
            }
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() || snapshot.reachability == .locked {
            return wipeForLock(now: now)
        }
        latestWidgetSnapshot = snapshot
        if snapshot.reachability == .unauthenticated || snapshot.reachability == .unconfigured {
            bumpGeneration()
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
            bumpGeneration()
            trackedApprovals.removeAll()
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return wipeForLock(now: now)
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
            return wipeForLock(now: now)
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
            bumpGeneration()
            trackedApprovals.removeAll()
            activeProfile = profile
        }
        if lockChecker.isLockedForHeadlessExecution() {
            return wipeForLock(now: now)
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
        await refreshFromServerOutcome(profile: profile, now: now).summary
    }

    /// Generation- and lock-safe refresh returning `.abandoned` whenever an intervening
    /// wipe (App Lock engage, logout, server switch, or server delete) occurred during
    /// any suspended `await` — ensuring stale approvals/summaries are never written back.
    public func refreshFromServerOutcome(
        profile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> WatchRefreshResult {
        if lockChecker.isLockedForHeadlessExecution() {
            return .refreshed(wipeForLock(now: now))
        }

        let effectiveProfile = profile ?? activeProfile
        if let profile {
            if activeProfile?.id != profile.id || activeProfile?.urlString != profile.urlString {
                bumpGeneration()
                trackedApprovals.removeAll()
                latestWidgetSnapshot = nil
            }
            activeProfile = profile
        }

        guard let active = effectiveProfile else {
            bumpGeneration()
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            return .refreshed(recordOutboundSummary(.unconfigured(at: now)))
        }

        guard let baseURL = active.url,
              let origin = active.origin,
              let originGuard = OriginGuard(allowedURLString: active.urlString) else {
            return .refreshed(recordOutboundSummary(.offline(serverLabel: active.name, at: now)))
        }

        // Capture generation AFTER resolving initial target state and BEFORE first `await`.
        let startGeneration = stateGeneration

        let cookieHeader = await cookieProvider.cookieHeader(for: baseURL)
        if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
            return .abandoned(currentSummary: abandoned)
        }

        guard let cookieHeader,
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            bumpGeneration()
            isAuthenticated = false
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            return .refreshed(recordOutboundSummary(.unauthenticated(serverLabel: active.name, at: now)))
        }

        guard let summaryReq = WidgetSummaryClient.makeRequest(for: active, cookieHeader: cookieHeader) else {
            return .refreshed(recordOutboundSummary(.offline(serverLabel: active.name, at: now)))
        }

        let summaryData: Data
        let summaryHTTP: HTTPURLResponse
        do {
            (summaryData, summaryHTTP) = try await transport.data(for: summaryReq, originGuard: originGuard)
        } catch {
            if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
                return .abandoned(currentSummary: abandoned)
            }
            return .refreshed(recordOutboundSummary(.offline(serverLabel: active.name, at: now)))
        }

        if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
            return .abandoned(currentSummary: abandoned)
        }

        if summaryHTTP.statusCode == 401 || summaryHTTP.statusCode == 403 {
            bumpGeneration()
            isAuthenticated = false
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
            return .refreshed(recordOutboundSummary(.unauthenticated(serverLabel: active.name, at: now)))
        }
        guard (200...299).contains(summaryHTTP.statusCode) else {
            return .refreshed(recordOutboundSummary(.offline(serverLabel: active.name, at: now)))
        }

        let identity = await serverIdentityProvider.currentServerIdentity()
        if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
            return .abandoned(currentSummary: abandoned)
        }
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
                    if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
                        return .abandoned(currentSummary: abandoned)
                    }
                    let codingNeed = host.summary?.byKind.coding.needYou ?? 0
                    let pocketNeed = host.summary?.byKind.pocket.needYou ?? 0
                    guard let hostItems = await fetchMinimalApprovalsForHost(
                        profile: active,
                        origin: origin,
                        originGuard: originGuard,
                        cookieHeader: cookieHeader,
                        hostID: host.hostId,
                        hostLabel: host.label,
                        serverID: boundServerID,
                        includeCoding: codingNeed > 0,
                        includePocket: pocketNeed > 0,
                        expectedGeneration: startGeneration,
                        now: now
                    ) else {
                        let current = currentSafeSummaryAfterCheck(now: now)
                        return .abandoned(currentSummary: current)
                    }
                    for item in hostItems {
                        freshApprovals[item.approvalId] = item
                    }
                }
            }

            // Final gate immediately before committing approvals and publishing summary.
            if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
                return .abandoned(currentSummary: abandoned)
            }

            isAuthenticated = true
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
            return .refreshed(recordOutboundSummary(payload))
        }

        guard let standaloneDTO = try? decoder.decode(AgentStatusSummaryDTO.self, from: summaryData) else {
            return .refreshed(recordOutboundSummary(.offline(serverLabel: active.name, at: now)))
        }

        var freshApprovals: [String: WatchTrackedApproval] = [:]
        if standaloneDTO.needYou > 0 {
            guard let items = await fetchMinimalApprovalsForHost(
                profile: active,
                origin: origin,
                originGuard: originGuard,
                cookieHeader: cookieHeader,
                hostID: nil,
                hostLabel: active.name,
                serverID: boundServerID,
                includeCoding: standaloneDTO.byKind.coding.needYou > 0,
                includePocket: standaloneDTO.byKind.pocket.needYou > 0,
                expectedGeneration: startGeneration,
                now: now
            ) else {
                let current = currentSafeSummaryAfterCheck(now: now)
                return .abandoned(currentSummary: current)
            }
            for item in items {
                freshApprovals[item.approvalId] = item
            }
        }

        // Final gate immediately before committing approvals and publishing summary.
        if let abandoned = abandonedSummaryIfInvalid(startGeneration: startGeneration, now: now) {
            return .abandoned(currentSummary: abandoned)
        }

        isAuthenticated = true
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
        return .refreshed(recordOutboundSummary(payload))
    }

    // MARK: - Wrist Approve / Deny Resolution

    /// Processes an explicit Allow/Deny decision from the Apple Watch detail
    /// confirmation screen. Never auto-approves, always enforces App Lock fail-closed,
    /// generation stability across every `await`, expiry, nonce replay protection,
    /// pending-set membership, `serverId` binding, and cross-origin redirect refusal.
    public func handleApprovalDecision(
        _ request: WatchApprovalDecisionRequest,
        fallbackProfile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> (response: WatchApprovalDecisionResponse, updatedSummary: WatchSummaryPayload) {
        let startGeneration = stateGeneration

        // 1. App Lock gating (fail-closed).
        if lockChecker.isLockedForHeadlessExecution() {
            let locked = wipeForLock(now: now)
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
            return (resp, currentSafeSummaryAfterCheck(now: now))
        }

        // 3. Non-mutating replay / concurrent in-flight nonce check.
        //    The nonce is committed to `replayTracker` only after the final `await`
        //    and final App Lock + generation check immediately before sending the POST,
        //    so a lock/wipe during cookie or identity lookup never burns a nonce.
        if replayTracker.contains(request.nonce, now: now) || inFlightNonces.contains(request.nonce) {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .duplicate,
                message: "Decision already processed."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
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

        inFlightNonces.insert(request.nonce)
        defer { inFlightNonces.remove(request.nonce) }

        let cookieHeader = await cookieProvider.cookieHeader(for: baseURL)
        if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
        }

        guard let cookieHeader,
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            bumpGeneration()
            isAuthenticated = false
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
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
        if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
        }

        // Re-verify `approvalId` is still pending and unchanged after the identity await.
        guard let currentTracked = trackedApprovals[request.approvalId],
              currentTracked == tracked else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .expired,
                message: "Approval is no longer pending."
            )
            return (resp, rebuildCurrentSummary(now: now))
        }

        let match = NativePushServerMatcher.resolve(
            profiles: identity.profiles,
            activeProfile: profile,
            serverIDsByURL: identity.serverIDsByURL,
            pendingUnregisterURLs: identity.pendingUnregisterURLs,
            payloadServerID: currentTracked.serverID,
            expectedOrigin: currentTracked.origin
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

        // 7. Build HTTP request & enforce final fail-closed gate right before sending POST
        //    (strictly synchronous: zero `await`s between this check and transport dispatch).
        let allow = request.decision == .allow
        guard let httpReq = NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: matchedProfile.urlString,
            target: currentTracked.target,
            allow: allow,
            cookieHeader: cookieHeader
        ) else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Invalid approval endpoint."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
        }

        if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
        }
        guard replayTracker.acceptIfFresh(request.nonce, now: now) else {
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .duplicate,
                message: "Decision already processed."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
        }

        let statusCode: Int
        do {
            if currentTracked.target.expectsStreamingResponse {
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
            if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
                return aborted
            }
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Blocked cross-origin redirect."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
        } catch {
            if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
                return aborted
            }
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Could not reach server."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
        }

        // Re-check generation and App Lock after the POST await so an intervening wipe
        // is NEVER overwritten with unlocked/stale summary state.
        if let aborted = abortedDecisionIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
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
            bumpGeneration()
            isAuthenticated = false
            trackedApprovals.removeAll()
            latestWidgetSnapshot = nil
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
            return (resp, currentSafeSummaryAfterCheck(now: now))

        case .serverMismatch, .unverifiedServer, .notFoundUnverified, .failed:
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .error,
                message: "Server error (\(statusCode))."
            )
            return (resp, currentSafeSummaryAfterCheck(now: now))
        }
    }

    // MARK: - Wrist Voice Capture -> OfflineCaptureQueueStore

    /// Accepts a bounded, surrogate-safe voice note from Apple Watch and enqueues it
    /// into `OfflineCaptureQueueStore` (Daily Note or Inbox). Strictly refuses while
    /// App Lock is enabled and locked or if a wipe occurs across any `await`.
    public func handleVoiceCapture(
        _ request: WatchVoiceCaptureRequest,
        fallbackProfile: ServerProfile? = nil,
        now: Date = Date()
    ) async -> WatchVoiceCaptureResponse {
        let startGeneration = stateGeneration

        // 1. App Lock gating (fail-closed).
        if lockChecker.isLockedForHeadlessExecution() {
            _ = wipeForLock(now: now)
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

        // 4. Non-mutating replay / concurrent in-flight nonce check.
        if replayTracker.contains(request.nonce, now: now) || inFlightNonces.contains(request.nonce) {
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

        inFlightNonces.insert(request.nonce)
        defer { inFlightNonces.remove(request.nonce) }

        let cookieHeader = await cookieProvider.cookieHeader(for: baseURL)
        if let aborted = abortedVoiceCaptureIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
        }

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
            cookieHeader: cookieHeader,
            expectedGeneration: startGeneration
        )
        if let aborted = abortedVoiceCaptureIfInvalid(request: request, startGeneration: startGeneration, now: now) {
            return aborted
        }
        guard let vaultID = resolved.vaultID else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: request.destination,
                message: "Open Notes on iPhone once to choose a vault."
            )
        }

        // 7. Commit nonce and enqueue synchronously after final lock + generation gate.
        guard replayTracker.acceptIfFresh(request.nonce, now: now) else {
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .deduplicated,
                destination: request.destination,
                message: "Already saved to \(request.destination.displayName)."
            )
        }

        let draft = CaptureDraft(
            captureID: "watch-\(request.nonce)",
            profileID: profile.id,
            hostID: resolved.hostID,
            vaultID: vaultID,
            destination: request.destination.captureDestination,
            text: cleanText,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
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

    private func bumpGeneration() {
        stateGeneration &+= 1
    }

    @discardableResult
    private func wipeForLock(now: Date) -> WatchSummaryPayload {
        bumpGeneration()
        trackedApprovals.removeAll()
        latestWidgetSnapshot = nil
        return recordOutboundSummary(.locked(at: now))
    }

    private func currentSafeSummaryAfterCheck(now: Date) -> WatchSummaryPayload {
        if lockChecker.isLockedForHeadlessExecution() {
            if latestSummary.reachability != .locked || !trackedApprovals.isEmpty {
                return wipeForLock(now: now)
            }
            return latestSummary
        }
        return latestSummary
    }

    private func abandonedSummaryIfInvalid(
        startGeneration: UInt64,
        now: Date
    ) -> WatchSummaryPayload? {
        if lockChecker.isLockedForHeadlessExecution() {
            return currentSafeSummaryAfterCheck(now: now)
        }
        if stateGeneration != startGeneration {
            return latestSummary
        }
        return nil
    }

    private func abortedDecisionIfInvalid(
        request: WatchApprovalDecisionRequest,
        startGeneration: UInt64,
        now: Date
    ) -> (response: WatchApprovalDecisionResponse, updatedSummary: WatchSummaryPayload)? {
        if lockChecker.isLockedForHeadlessExecution() {
            let locked = currentSafeSummaryAfterCheck(now: now)
            let resp = WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: .refusedLocked,
                message: "Unlock PocketAgent on iPhone to continue."
            )
            return (resp, locked)
        }
        guard stateGeneration != startGeneration else { return nil }
        let summary = latestSummary
        let status: WatchApprovalResultStatus
        let message: String
        switch summary.reachability {
        case .locked:
            status = .refusedLocked
            message = "Unlock PocketAgent on iPhone to continue."
        case .unauthenticated, .unconfigured:
            status = .refusedSignedOut
            message = "Sign in to PocketAgent on iPhone."
        case .online, .degraded, .offline:
            status = .expired
            message = "Approval is no longer pending."
        }
        return (
            WatchApprovalDecisionResponse(
                approvalId: request.approvalId,
                nonce: request.nonce,
                status: status,
                message: message
            ),
            summary
        )
    }

    private func abortedVoiceCaptureIfInvalid(
        request: WatchVoiceCaptureRequest,
        startGeneration: UInt64,
        now: Date
    ) -> WatchVoiceCaptureResponse? {
        if lockChecker.isLockedForHeadlessExecution() {
            _ = currentSafeSummaryAfterCheck(now: now)
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedLocked,
                destination: request.destination,
                message: "Unlock PocketAgent on iPhone to save notes."
            )
        }
        guard stateGeneration != startGeneration else { return nil }
        switch latestSummary.reachability {
        case .locked:
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedLocked,
                destination: request.destination,
                message: "Unlock PocketAgent on iPhone to save notes."
            )
        case .unauthenticated, .unconfigured:
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .refusedSignedOut,
                destination: request.destination,
                message: "Sign in to PocketAgent on iPhone."
            )
        case .online, .degraded, .offline:
            return WatchVoiceCaptureResponse(
                nonce: request.nonce,
                status: .error,
                destination: request.destination,
                message: "Server changed. Try again on Watch."
            )
        }
    }

    private func recordOutboundSummary(_ summary: WatchSummaryPayload) -> WatchSummaryPayload {
        if lockChecker.isLockedForHeadlessExecution(), summary.reachability != .locked {
            let locked = WatchSummaryPayload.locked(at: summary.updatedAt)
            latestSummary = locked
            hasPendingSummaryPush = true
            return locked
        }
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
        expectedGeneration: UInt64,
        now: Date
    ) async -> [WatchTrackedApproval]? {
        var found: [WatchTrackedApproval] = []
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)

        if includeCoding,
           let req = makeAuthenticatedGet(
               baseURLString: profile.urlString,
               path: "\(prefix)/api/sessions",
               cookieHeader: cookieHeader
           ) {
            let codingResult = try? await transport.data(for: req, originGuard: originGuard)
            if stateGeneration != expectedGeneration || lockChecker.isLockedForHeadlessExecution() {
                return nil
            }
            if let (data, http) = codingResult,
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
        }

        if includePocket,
           let req = makeAuthenticatedGet(
               baseURLString: profile.urlString,
               path: "\(prefix)/api/planner/chats",
               cookieHeader: cookieHeader
           ) {
            if stateGeneration != expectedGeneration || lockChecker.isLockedForHeadlessExecution() {
                return nil
            }
            let pocketResult = try? await transport.data(for: req, originGuard: originGuard)
            if stateGeneration != expectedGeneration || lockChecker.isLockedForHeadlessExecution() {
                return nil
            }
            if let (data, http) = pocketResult,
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
        }

        return found
    }

    private func resolveHostAndVaultForCapture(
        profile: ServerProfile,
        cookieHeader: String?,
        expectedGeneration: UInt64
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
           ) {
            let result = try? await transport.data(for: vaultsReq, originGuard: originGuard)
            guard stateGeneration == expectedGeneration,
                  !lockChecker.isLockedForHeadlessExecution() else {
                return (hostID, nil)
            }
            if let (data, http) = result,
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
