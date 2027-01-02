import Combine
import Foundation

/// Shared cadence and cooldown constants for foreground/active auto-refresh in `NativeHomeStore` (PA-462).
public enum NativeHomeAutoRefreshPolicy {
    /// Active desktop / macOS foreground poll interval (5 s, matching Web `useHostFleet`).
    public static let desktopPollIntervalSeconds: TimeInterval = 5.0
    /// Active mobile (iPhone / iPad) foreground poll interval (10 s).
    public static let mobilePollIntervalSeconds: TimeInterval = 10.0
    /// Short cooldown on foreground / window resume so cold-launch refreshes do not double-fetch.
    public static let foregroundResumeCooldownSeconds: TimeInterval = 2.5
    /// Staleness threshold when returning from a single-column detail chat or opening an overlay sidebar.
    public static let detailReturnStaleThresholdSeconds: TimeInterval = 5.0
    /// Mobile usage silent refresh cadence (every N home polls = ~30 s on 10 s mobile interval).
    public static let mobileUsageRefreshEveryNPolls: Int = 3
    /// Desktop usage silent refresh cadence (every N home polls = ~30 s on 5 s desktop interval).
    public static let desktopUsageRefreshEveryNPolls: Int = 6
}

/// Observable store driving `NativeHomeView`, `IPadWideShellView`, and `MacNativeHomeView`
/// (PA-361, PA-462, PA-465).
///
/// Security & privacy invariants:
/// - **Memory-only fleet state**: never writes host lists, sessions, Pocket Agent chats,
///   projects, approvals, or search queries to disk, `UserDefaults`, App Group, Spotlight,
///   or logs.
/// - **Device-local last-used Hub host only (PA-465)**: persists only the opaque
///   `selectedHostID` keyed by `serverProfile.id` in strictly app-private, device-local
///   storage (`UserDefaultsLastUsedHostStore`, never App Group / iCloud / Spotlight) so cold
///   launches and App Lock lock → unlock cycles resume the last-used Hub host while still
///   wiping all live in-memory fleet data while locked. Cleared immediately on logout
///   (`setAuthenticated(false)`), server delete (`handleServerDeleted()`), and server
///   URL/origin changes; standalone servers are never persisted.
/// - **Immediate wipe & poll cancellation**: cleared and all active polling / in-flight
///   refresh tasks cancelled immediately on App Lock, logout (`setAuthenticated(false)`),
///   server switch, and server delete, with a monotonic `stateGeneration` counter
///   discarding any stale in-flight async responses.
/// - **401 handoff**: flags `requiresWebLogin = true` and notifies `onUnauthorized`
///   so `FastPathRouter` seamlessly transitions into `WKWebView` login.
/// - **Never auto-approve**: `resolveApproval(...)` strictly requires
///   `explicitUserAction == true` and unlocked state.
@MainActor
public final class NativeHomeStore: ObservableObject {
    @Published public private(set) var hosts: [FleetHostItem] = []
    @Published public private(set) var selectedHostID: String?
    @Published public private(set) var pendingApprovals: [FleetPendingApprovalItem] = []
    @Published public private(set) var sessions: [FleetSessionItem] = []
    @Published public private(set) var shells: [FleetSessionItem] = []
    @Published public private(set) var plannerChats: [FleetPlannerChatItem] = []
    @Published public private(set) var projects: [FleetProjectItem] = []
    @Published public private(set) var vaults: [FleetVaultItem] = []
    @Published public private(set) var browsers: [NativeBrowserTreeEntry] = []

    @Published public var searchQuery: String = ""
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var hasLoadedOnce: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var requiresWebLogin: Bool = false
    /// Timestamp of the last completed refresh (kept non-`@Published` so unchanged
    /// silent background polls emit zero spurious SwiftUI list diffs).
    public private(set) var lastRefreshedAt: Date?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var inFlightActionIDs: Set<String> = []

    public var onUnauthorized: (@MainActor () -> Void)?

    /// True while a periodic foreground poll task owned by this store is running.
    public var isPollingActive: Bool {
        pollTask != nil
    }

    @MainActor
    private final class InFlightRefresh {
        let generation: UInt64
        let token: UInt64
        let profileID: UUID
        let hostID: String?
        let silent: Bool
        var task: Task<Void, Never>?
        var isFinished: Bool = false
        var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]

        init(
            generation: UInt64,
            token: UInt64,
            profileID: UUID,
            hostID: String?,
            silent: Bool
        ) {
            self.generation = generation
            self.token = token
            self.profileID = profileID
            self.hostID = hostID
            self.silent = silent
        }

        func cancelWaiter(_ id: UUID) {
            if let continuation = waiters.removeValue(forKey: id) {
                continuation.resume()
            }
        }

        func finish() {
            guard !isFinished else { return }
            isFinished = true
            let pending = Array(waiters.values)
            waiters.removeAll()
            for continuation in pending {
                continuation.resume()
            }
        }
    }

    private let service: NativeFleetService
    private let lastUsedHostStore: any LastUsedHostStoring
    private let clock: @Sendable () -> Date
    private let sleepProvider: (@Sendable (TimeInterval) async throws -> Void)?
    private var lastProfileID: UUID?
    private var stateGeneration: UInt64 = 0
    private var activeRefreshToken: UInt64 = 0
    private var mutationVersion: UInt64 = 0
    private var lastRefreshAttemptAt: Date?
    private var inFlightRefresh: InFlightRefresh?
    private var pollToken: UInt64 = 0
    nonisolated(unsafe) private var pollTask: Task<Void, Never>?
    nonisolated(unsafe) private var activeFetchTask: Task<Void, Never>?

    public init(
        service: NativeFleetService,
        lastUsedHostStore: any LastUsedHostStoring = InMemoryLastUsedHostStore(),
        clock: @escaping @Sendable () -> Date = { Date() },
        sleep: (@Sendable (TimeInterval) async throws -> Void)? = nil
    ) {
        self.service = service
        self.lastUsedHostStore = lastUsedHostStore
        self.clock = clock
        self.sleepProvider = sleep
    }

    deinit {
        pollTask?.cancel()
        activeFetchTask?.cancel()
    }

    // MARK: - Instant Local Search Filtering

    private var normalizedQuery: String {
        searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public var filteredPendingApprovals: [FleetPendingApprovalItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return pendingApprovals }
        return pendingApprovals.filter { item in
            item.title.lowercased().contains(q)
                || item.subtitle.lowercased().contains(q)
                || (item.hostLabel?.lowercased().contains(q) ?? false)
        }
    }

    public var filteredHosts: [FleetHostItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return hosts }
        return hosts.filter { host in
            host.label.lowercased().contains(q)
                || host.id.lowercased().contains(q)
                || (host.version?.lowercased().contains(q) ?? false)
        }
    }

    public var filteredSessions: [FleetSessionItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return sessions }
        return sessions.filter { s in
            s.displayTitle.lowercased().contains(q)
                || s.agentDisplayName.lowercased().contains(q)
                || s.workspaceLabel.lowercased().contains(q)
                || (s.model?.lowercased().contains(q) ?? false)
        }
    }

    public var filteredShells: [FleetSessionItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return shells }
        return shells.filter { s in
            s.displayTitle.lowercased().contains(q)
                || s.workspaceLabel.lowercased().contains(q)
        }
    }

    public var isSearching: Bool {
        !normalizedQuery.isEmpty
    }

    public var filteredPlannerChats: [FleetPlannerChatItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return plannerChats }
        return plannerChats.filter { c in
            c.displayTitle.lowercased().contains(q)
                || c.workspaceName.lowercased().contains(q)
        }
    }

    public var partitionedPlannerChats: FleetPlannerChatPartition {
        FleetPlannerChatItem.partition(visible: filteredPlannerChats, all: plannerChats)
    }

    public var filteredProjects: [FleetProjectItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return projects }
        return projects.filter { p in
            p.name.lowercased().contains(q)
                || p.workspaceLabel.lowercased().contains(q)
                || (p.gitBranch?.lowercased().contains(q) ?? false)
                || p.chats.contains { $0.title.lowercased().contains(q) }
        }
    }

    public var filteredVaults: [FleetVaultItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return vaults }
        return vaults.filter { $0.name.lowercased().contains(q) }
    }

    public var filteredBrowsers: [NativeBrowserTreeEntry] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return browsers }
        return browsers.filter {
            $0.label.lowercased().contains(q) || $0.id.lowercased().contains(q)
        }
    }

    public var isEffectivelyEmpty: Bool {
        filteredPendingApprovals.isEmpty
            && filteredHosts.isEmpty
            && filteredSessions.isEmpty
            && filteredShells.isEmpty
            && filteredPlannerChats.isEmpty
            && filteredProjects.isEmpty
            && filteredVaults.isEmpty
            && filteredBrowsers.isEmpty
    }

    public var selectedHostLabel: String? {
        guard let selectedHostID else { return nil }
        return hosts.first(where: { $0.id == selectedHostID })?.label ?? selectedHostID
    }

    // MARK: - Lifecycle & Privacy Wipes

    private func cancelInFlightRefresh() {
        if let existing = inFlightRefresh {
            inFlightRefresh = nil
            existing.task?.cancel()
            existing.finish()
        }
        activeFetchTask?.cancel()
        activeFetchTask = nil
    }

    public func stopPolling() {
        pollToken &+= 1
        pollTask?.cancel()
        pollTask = nil
    }

    public func clearAll() {
        stopPolling()
        cancelInFlightRefresh()
        stateGeneration &+= 1
        activeRefreshToken &+= 1
        mutationVersion &+= 1
        if !hosts.isEmpty { hosts = [] }
        if selectedHostID != nil { selectedHostID = nil }
        if !pendingApprovals.isEmpty { pendingApprovals = [] }
        if !sessions.isEmpty { sessions = [] }
        if !shells.isEmpty { shells = [] }
        if !plannerChats.isEmpty { plannerChats = [] }
        if !projects.isEmpty { projects = [] }
        if !vaults.isEmpty { vaults = [] }
        if !browsers.isEmpty { browsers = [] }
        if !searchQuery.isEmpty { searchQuery = "" }
        if isLoading { isLoading = false }
        if hasLoadedOnce { hasLoadedOnce = false }
        if errorMessage != nil { errorMessage = nil }
        if !partialWarnings.isEmpty { partialWarnings = [] }
        if requiresWebLogin { requiresWebLogin = false }
        lastRefreshedAt = nil
        lastRefreshAttemptAt = nil
        if !inFlightActionIDs.isEmpty { inFlightActionIDs = [] }
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool, serverID: UUID? = nil) {
        if !authenticated {
            if let targetID = serverID ?? lastProfileID {
                lastUsedHostStore.clearHostID(forServerID: targetID)
            }
            if serverID == nil || serverID == lastProfileID {
                lastProfileID = nil
            }
            clearAll()
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        lastProfileID = nil
        clearAll()
    }

    public func handleServerDeleted(serverID: UUID? = nil) {
        if let targetID = serverID ?? lastProfileID {
            lastUsedHostStore.clearHostID(forServerID: targetID)
        }
        if serverID == nil || serverID == lastProfileID {
            lastProfileID = nil
        }
        clearAll()
    }

    /// Removes the persisted last-used Hub host preference for a specific server profile
    /// without clearing unrelated active in-memory state (e.g. non-active server removal
    /// or origin edit).
    public func clearPersistedHost(forServerID serverID: UUID) {
        lastUsedHostStore.clearHostID(forServerID: serverID)
    }

    /// Removes all persisted last-used Hub host preferences (e.g. full sign-out or all
    /// servers deleted).
    public func clearAllPersistedHosts() {
        lastUsedHostStore.clearAll()
    }

    // MARK: - Refresh & Periodic Polling (PA-462)

    /// Refreshes the native fleet snapshot.
    ///
    /// - Parameters:
    ///   - profile: Active server profile (`nil` clears memory).
    ///   - hostIDOverride: Optional explicit Hub host ID (defaults to `selectedHostID`).
    ///   - silent: When `true`, avoids toggling `isLoading = true` and preserves existing
    ///     lists and error state on transient failures (HTTP `401` still wipes & triggers
    ///     `onUnauthorized`).
    ///   - now: Optional timestamp override (defaults to the store's clock).
    public func refresh(
        for profile: ServerProfile?,
        hostIDOverride: String? = nil,
        silent: Bool = false,
        now: Date? = nil
    ) async {
        guard !Task.isCancelled else { return }
        guard AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            lastProfileID = nil
            clearAll()
            return
        }

        let isSameProfile = (lastProfileID == profile.id)
        if !isSameProfile {
            // Never leak a previous server profile's in-memory selectedHostID if the
            // caller switches profiles directly without an intervening handleServerSwitched().
            if selectedHostID != nil { selectedHostID = nil }
            lastProfileID = profile.id
        }

        let effectiveHost: String?
        if profile.kind == .standalone {
            effectiveHost = nil
        } else if let explicit = hostIDOverride {
            effectiveHost = LastUsedHostValidator.sanitizeHostID(explicit)
        } else if isSameProfile, let inMemory = selectedHostID {
            effectiveHost = inMemory
        } else {
            effectiveHost = lastUsedHostStore.loadHostID(forServerID: profile.id)
        }
        let startGeneration = stateGeneration

        if let existing = inFlightRefresh,
           !existing.isFinished,
           existing.generation == startGeneration {
            if silent {
                // Periodic/background silent ticks always coalesce with any in-flight
                // refresh for the same profile (manual pull-to-refresh, host switch, or
                // earlier silent poll) so they never overlap or invalidate user actions.
                if existing.profileID == profile.id {
                    await waitForInFlight(existing)
                    return
                }
            } else if !existing.silent,
                      existing.profileID == profile.id,
                      existing.hostID == effectiveHost {
                // Coalesce identical concurrent manual refreshes for the same profile & host.
                await waitForInFlight(existing)
                return
            }
            // Supersede stale silent refresh or prior host/profile fetch immediately.
            cancelInFlightRefresh()
        }

        activeRefreshToken &+= 1
        let myToken = activeRefreshToken
        let startMutationVersion = mutationVersion
        let attemptTimestamp = now ?? clock()
        lastRefreshAttemptAt = attemptTimestamp

        if !silent {
            if !isLoading { isLoading = true }
            if errorMessage != nil { errorMessage = nil }
            if requiresWebLogin { requiresWebLogin = false }
        }

        let record = InFlightRefresh(
            generation: startGeneration,
            token: myToken,
            profileID: profile.id,
            hostID: effectiveHost,
            silent: silent
        )
        inFlightRefresh = record

        let fetchTask = Task { @MainActor [weak self] in
            guard let self else {
                record.finish()
                return
            }
            defer {
                if self.inFlightRefresh === record {
                    self.inFlightRefresh = nil
                }
                if self.activeFetchTask == record.task {
                    self.activeFetchTask = nil
                }
                record.finish()
            }

            do {
                let snapshot = try await self.service.fetchHomeSnapshot(
                    profile: profile,
                    selectedHostID: effectiveHost
                )
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == startGeneration else {
                    return
                }
                if !silent, self.activeRefreshToken == myToken, self.isLoading {
                    self.isLoading = false
                }
                guard self.activeRefreshToken == myToken,
                      self.mutationVersion == startMutationVersion else {
                    return
                }

                self.applySnapshot(snapshot, for: profile, refreshedAt: now ?? self.clock())
            } catch is CancellationError {
                if !silent,
                   self.stateGeneration == startGeneration,
                   self.activeRefreshToken == myToken,
                   self.isLoading {
                    self.isLoading = false
                }
            } catch let error as NativeFleetError where error == .unauthorized {
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == startGeneration,
                      self.activeRefreshToken == myToken else {
                    return
                }
                self.clearAll()
                self.requiresWebLogin = true
                self.errorMessage = error.errorDescription
                self.onUnauthorized?()
            } catch {
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == startGeneration,
                      self.activeRefreshToken == myToken else {
                    return
                }
                if !silent {
                    if self.isLoading { self.isLoading = false }
                    self.errorMessage = error.localizedDescription
                }
                // When `silent == true`, preserve existing list data and error state cleanly.
            }
        }
        record.task = fetchTask
        activeFetchTask = fetchTask

        await waitForInFlight(record)
    }

    /// Triggers a silent refresh only when no refresh is already in flight and the
    /// elapsed time since the last refresh (or attempt) meets `minAge`.
    ///
    /// Used for foreground resume (2.5 s cooldown preventing double-fetch on launch)
    /// and returning from single-column detail views (5 s staleness threshold).
    @discardableResult
    public func refreshIfStale(
        for profile: ServerProfile?,
        minAge: TimeInterval,
        now: Date? = nil
    ) async -> Bool {
        guard AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              let profile else {
            return false
        }
        if let existing = inFlightRefresh,
           !existing.isFinished,
           existing.generation == stateGeneration,
           existing.profileID == profile.id {
            return false
        }
        let currentNow = now ?? clock()
        if let reference = lastRefreshedAt ?? lastRefreshAttemptAt {
            let elapsed = currentNow.timeIntervalSince(reference)
            if elapsed >= 0 && elapsed < minAge {
                return false
            }
        }
        await refresh(for: profile, silent: true, now: now)
        return true
    }

    /// Starts periodic silent polling for active, unlocked, online sessions.
    ///
    /// Immediately refuses while locked (`AppLockPolicy.allowsFastPathNetworkActivity`),
    /// skips ticks while offline, and cancels automatically on `stopPolling()`, `clearAll()`,
    /// `setLocked(true)`, `setAuthenticated(false)`, `handleServerSwitched()`, or
    /// `handleServerDeleted()`.
    public func startPolling(
        interval: TimeInterval = NativeHomeAutoRefreshPolicy.mobilePollIntervalSeconds,
        profileProvider: @escaping @MainActor () -> ServerProfile?,
        isOnlineProvider: @escaping @MainActor () -> Bool = { true },
        onPollCycleCompleted: (@MainActor (Int) async -> Void)? = nil
    ) {
        stopPolling()
        guard AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            return
        }
        let startGeneration = stateGeneration
        pollToken &+= 1
        let myPollToken = pollToken
        let clampedInterval = max(0.01, interval)
        let sleepFn = self.sleepProvider

        pollTask = Task { @MainActor [weak self] in
            var cycle = 0
            defer {
                if let self, self.pollToken == myPollToken {
                    self.pollTask = nil
                }
            }
            while !Task.isCancelled {
                do {
                    if let sleepFn {
                        try await sleepFn(clampedInterval)
                    } else {
                        let nanos = UInt64(clampedInterval * 1_000_000_000)
                        try await Task.sleep(nanoseconds: nanos)
                    }
                } catch {
                    break
                }
                guard !Task.isCancelled,
                      let self,
                      self.pollToken == myPollToken,
                      self.stateGeneration == startGeneration,
                      !self.isLocked,
                      AppLockPolicy.allowsFastPathNetworkActivity(isLocked: self.isLocked),
                      AppLockPolicy.allowsFastPathPresentation(isLocked: self.isLocked),
                      !self.requiresWebLogin else {
                    break
                }
                guard isOnlineProvider(), let profile = profileProvider() else {
                    continue
                }
                await self.refresh(for: profile, silent: true)
                guard !Task.isCancelled,
                      self.pollToken == myPollToken,
                      self.stateGeneration == startGeneration,
                      !self.isLocked,
                      !self.requiresWebLogin else {
                    break
                }
                cycle += 1
                if let onPollCycleCompleted {
                    await onPollCycleCompleted(cycle)
                }
            }
        }
    }

    /// Structured-concurrency polling runner for SwiftUI `.task(id:)` modifiers.
    public func runPolling(
        interval: TimeInterval = NativeHomeAutoRefreshPolicy.mobilePollIntervalSeconds,
        profileProvider: @escaping @MainActor () -> ServerProfile?,
        isOnlineProvider: @escaping @MainActor () -> Bool = { true },
        onPollCycleCompleted: (@MainActor (Int) async -> Void)? = nil
    ) async {
        startPolling(
            interval: interval,
            profileProvider: profileProvider,
            isOnlineProvider: isOnlineProvider,
            onPollCycleCompleted: onPollCycleCompleted
        )
        guard let task = pollTask else { return }
        let myPollToken = pollToken
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            Task { @MainActor [weak self] in
                guard let self, self.pollToken == myPollToken else { return }
                self.stopPolling()
            }
        }
    }

    private func applySnapshot(
        _ snapshot: NativeFleetSnapshot,
        for profile: ServerProfile,
        refreshedAt: Date
    ) {
        let resolvedHostID = profile.kind == .standalone ? nil : snapshot.selectedHostID
        if hosts != snapshot.hosts { hosts = snapshot.hosts }
        if selectedHostID != resolvedHostID { selectedHostID = resolvedHostID }
        if pendingApprovals != snapshot.pendingApprovals { pendingApprovals = snapshot.pendingApprovals }
        if sessions != snapshot.sessions { sessions = snapshot.sessions }
        if shells != snapshot.shells { shells = snapshot.shells }
        if plannerChats != snapshot.plannerChats { plannerChats = snapshot.plannerChats }
        if projects != snapshot.projects { projects = snapshot.projects }
        if vaults != snapshot.vaults { vaults = snapshot.vaults }
        if browsers != snapshot.browsers { browsers = snapshot.browsers }
        if partialWarnings != snapshot.partialWarnings { partialWarnings = snapshot.partialWarnings }
        if !hasLoadedOnce { hasLoadedOnce = true }
        if errorMessage != nil { errorMessage = nil }
        if requiresWebLogin { requiresWebLogin = false }
        lastRefreshedAt = refreshedAt
        if profile.kind != .standalone,
           let persistedHost = LastUsedHostValidator.sanitizeHostID(resolvedHostID) {
            lastUsedHostStore.saveHostID(persistedHost, forServerID: profile.id)
        }
    }

    private func waitForInFlight(_ record: InFlightRefresh) async {
        if record.isFinished { return }
        if Task.isCancelled {
            if record.waiters.isEmpty && !record.isFinished {
                record.task?.cancel()
                record.finish()
                if inFlightRefresh === record {
                    inFlightRefresh = nil
                }
                if !record.silent && activeRefreshToken == record.token && isLoading {
                    isLoading = false
                }
            }
            return
        }
        let waiterID = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if record.isFinished || Task.isCancelled {
                    continuation.resume()
                } else {
                    record.waiters[waiterID] = continuation
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                record.cancelWaiter(waiterID)
                if record.waiters.isEmpty && !record.isFinished {
                    record.task?.cancel()
                    record.finish()
                    if self?.inFlightRefresh === record {
                        self?.inFlightRefresh = nil
                    }
                    if let self, !record.silent && self.activeRefreshToken == record.token && self.isLoading {
                        self.isLoading = false
                    }
                }
            }
        }
    }

    public func selectHost(_ hostID: String, profile: ServerProfile?) async {
        guard !isLocked, AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else { return }
        if let profile, profile.kind == .standalone {
            lastProfileID = profile.id
            if selectedHostID != nil { selectedHostID = nil }
            await refresh(for: profile, hostIDOverride: nil)
            return
        }
        let sanitized = LastUsedHostValidator.sanitizeHostID(hostID)
        if let profile {
            lastProfileID = profile.id
            if let sanitized {
                lastUsedHostStore.saveHostID(sanitized, forServerID: profile.id)
            }
        }
        selectedHostID = sanitized
        await refresh(for: profile, hostIDOverride: sanitized)
    }

    // MARK: - Swipe & Context Actions

    public func togglePinSession(_ item: FleetSessionItem, profile: ServerProfile?) async {
        guard !isLocked, AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile else { return }
        guard !inFlightActionIDs.contains(item.id) else { return }

        let startGeneration = stateGeneration
        let targetPinned = !item.pinned
        inFlightActionIDs.insert(item.id)
        defer { inFlightActionIDs.remove(item.id) }

        do {
            let confirmed = try await service.setPinned(
                profile: profile,
                hostID: item.hostID,
                kind: .session,
                id: item.sessionID,
                pinned: targetPinned,
                sessionID: item.sessionID,
                conversationID: item.conversationID
            )
            guard !isLocked, stateGeneration == startGeneration else { return }
            mutationVersion &+= 1
            if let idx = sessions.firstIndex(where: { $0.id == item.id }) {
                sessions[idx].pinned = confirmed
                sessions = NativeFleetClient.sortSessions(sessions)
            }
            if let idx = shells.firstIndex(where: { $0.id == item.id }) {
                shells[idx].pinned = confirmed
                shells = NativeFleetClient.sortSessions(shells)
            }
        } catch let err as NativeFleetError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGeneration else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGeneration else { return }
            errorMessage = error.localizedDescription
        }
    }

    public func togglePinPlannerChat(_ item: FleetPlannerChatItem, profile: ServerProfile?) async {
        guard !isLocked, AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile else { return }
        guard !inFlightActionIDs.contains(item.id) else { return }

        let startGeneration = stateGeneration
        let targetPinned = !item.pinned
        inFlightActionIDs.insert(item.id)
        defer { inFlightActionIDs.remove(item.id) }

        do {
            let confirmed = try await service.setPinned(
                profile: profile,
                hostID: item.hostID,
                kind: .planner,
                id: item.chatID,
                pinned: targetPinned,
                sessionID: nil,
                conversationID: nil
            )
            guard !isLocked, stateGeneration == startGeneration else { return }
            mutationVersion &+= 1
            if let idx = plannerChats.firstIndex(where: { $0.id == item.id }) {
                plannerChats[idx].pinned = confirmed
                plannerChats = NativeFleetClient.sortPlannerChats(plannerChats)
            }
        } catch let err as NativeFleetError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGeneration else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGeneration else { return }
            errorMessage = error.localizedDescription
        }
    }

    /// Terminates a live session strictly after explicit user confirmation in the UI.
    public func stopSession(_ item: FleetSessionItem, profile: ServerProfile?) async -> Bool {
        guard !isLocked, AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile else { return false }
        guard !inFlightActionIDs.contains(item.id) else { return false }

        let startGeneration = stateGeneration
        inFlightActionIDs.insert(item.id)
        defer { inFlightActionIDs.remove(item.id) }

        do {
            try await service.stopSession(
                profile: profile,
                hostID: item.hostID,
                sessionID: item.sessionID
            )
            guard !isLocked, stateGeneration == startGeneration else { return false }
            mutationVersion &+= 1
            await refresh(for: profile, hostIDOverride: selectedHostID)
            return true
        } catch let err as NativeFleetError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGeneration else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == startGeneration else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Outcome of attempting to re-attach an adopted tmux shell session from Home / Sidebar.
    public enum FleetReattachOutcome: Equatable, Sendable {
        case attached(FleetReattachSessionResult)
        case missingTarget(AdoptedTmuxRecreatePrompt)
        case failed(String)
        case unauthorized
        case blocked
    }

    public func reattachAdoptedSession(
        _ item: FleetSessionItem,
        profile: ServerProfile?
    ) async -> FleetReattachOutcome {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile,
              let targetID = item.adoptTargetID,
              !targetID.isEmpty else {
            return .blocked
        }
        guard !inFlightActionIDs.contains(item.id) else { return .blocked }

        let startGeneration = stateGeneration
        inFlightActionIDs.insert(item.id)
        defer { inFlightActionIDs.remove(item.id) }

        do {
            let created = try await service.reattachAdoptedSession(
                profile: profile,
                hostID: item.hostID,
                agent: item.agent.isEmpty ? "shell" : item.agent,
                cwd: item.cwd,
                cols: 80,
                rows: 24,
                adoptTargetID: targetID
            )
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            mutationVersion &+= 1
            await refresh(for: profile, hostIDOverride: selectedHostID)
            return .attached(created)
        } catch let err as NativeFleetError {
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            switch err {
            case .unauthorized:
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
                return .unauthorized
            case .missingAdoptTarget:
                let name = AdoptedTmuxSessionHelper.extractSessionName(
                    adoptSessionName: item.adoptSessionName,
                    title: item.displayTitle
                )
                return .missingTarget(
                    AdoptedTmuxRecreatePrompt(
                        sessionName: name,
                        cwd: item.cwd,
                        cwdLabel: item.workspaceLabel.isEmpty ? nil : item.workspaceLabel
                    )
                )
            default:
                errorMessage = err.localizedDescription
                return .failed(err.localizedDescription)
            }
        } catch {
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            errorMessage = error.localizedDescription
            return .failed(error.localizedDescription)
        }
    }

    public func recreateAndAttachAdoptedSession(
        _ item: FleetSessionItem,
        prompt: AdoptedTmuxRecreatePrompt,
        profile: ServerProfile?
    ) async -> FleetReattachOutcome {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile else {
            return .blocked
        }
        guard !inFlightActionIDs.contains(item.id) else { return .blocked }

        let startGeneration = stateGeneration
        inFlightActionIDs.insert(item.id)
        defer { inFlightActionIDs.remove(item.id) }

        do {
            let created = try await service.recreateAndAttachAdoptedSession(
                profile: profile,
                hostID: item.hostID,
                sessionName: prompt.sessionName,
                cwd: prompt.cwd
            )
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            mutationVersion &+= 1
            await refresh(for: profile, hostIDOverride: selectedHostID)
            return .attached(created)
        } catch let err as NativeFleetError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return .unauthorized
        } catch {
            guard !isLocked, stateGeneration == startGeneration else { return .blocked }
            errorMessage = error.localizedDescription
            return .failed(error.localizedDescription)
        }
    }

    /// Resolves a pending approval strictly on explicit human action (never auto-approving).
    @discardableResult
    public func resolveApproval(
        itemID: String,
        allow: Bool,
        explicitUserAction: Bool,
        profile: ServerProfile?
    ) async -> AttentionApprovalActionOutcome {
        guard explicitUserAction else {
            return .requiresExplicitUserAction
        }
        guard !isLocked, AppLockPolicy.allowsFastPathApprovalDecision(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard let item = pendingApprovals.first(where: { $0.id == itemID }) else {
            return .notPending
        }
        if allow {
            guard item.allowsInlineApproval else {
                return .requiresInApp(route: item.route)
            }
        } else {
            guard item.canDecideDirectly else {
                return .requiresInApp(route: item.route)
            }
        }
        guard !inFlightActionIDs.contains(itemID) else {
            return .failed("Approval decision already in progress.")
        }

        let startGeneration = stateGeneration
        inFlightActionIDs.insert(itemID)
        defer { inFlightActionIDs.remove(itemID) }

        let outcome = await service.resolvePendingApproval(
            profile: profile,
            item: item,
            allow: allow
        )
        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        switch outcome {
        case .resolved, .alreadyResolved:
            mutationVersion &+= 1
            pendingApprovals.removeAll { $0.id == itemID }
        case .needsReauth:
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        case .requiresInApp, .failed, .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration:
            break
        }
        return outcome
    }
}
