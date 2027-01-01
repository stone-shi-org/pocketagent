import Combine
import Foundation

/// Strictly memory-only observable store driving `NativeHomeView` (PA-361).
///
/// Security & privacy invariants:
/// - **Memory-only**: never writes hosts, sessions, Pocket Agent chats, projects,
///   approvals, or search queries to disk, `UserDefaults`, App Group, Spotlight, or logs.
/// - **Immediate wipe**: cleared on App Lock, logout (`setAuthenticated(false)`),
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
    @Published public private(set) var lastRefreshedAt: Date?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var inFlightActionIDs: Set<String> = []

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeFleetService
    private var stateGeneration: UInt64 = 0
    private var activeRefreshToken: UInt64 = 0
    private var mutationVersion: UInt64 = 0

    public init(service: NativeFleetService) {
        self.service = service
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

    public func clearAll() {
        stateGeneration &+= 1
        activeRefreshToken &+= 1
        mutationVersion &+= 1
        hosts = []
        selectedHostID = nil
        pendingApprovals = []
        sessions = []
        shells = []
        plannerChats = []
        projects = []
        vaults = []
        browsers = []
        searchQuery = ""
        isLoading = false
        hasLoadedOnce = false
        errorMessage = nil
        partialWarnings = []
        requiresWebLogin = false
        lastRefreshedAt = nil
        inFlightActionIDs = []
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
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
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
        hostIDOverride: String? = nil,
        now: Date = Date()
    ) async {
        guard AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            return
        }

        let targetHost = hostIDOverride ?? selectedHostID
        let startGeneration = stateGeneration
        activeRefreshToken &+= 1
        let myToken = activeRefreshToken
        let startMutationVersion = mutationVersion

        isLoading = true
        errorMessage = nil
        requiresWebLogin = false

        do {
            let snapshot = try await service.fetchHomeSnapshot(
                profile: profile,
                selectedHostID: profile.kind != .standalone ? targetHost : nil
            )
            guard !isLocked, stateGeneration == startGeneration else { return }
            if activeRefreshToken == myToken {
                isLoading = false
            }
            guard activeRefreshToken == myToken, mutationVersion == startMutationVersion else {
                return
            }

            hosts = snapshot.hosts
            selectedHostID = snapshot.selectedHostID
            pendingApprovals = snapshot.pendingApprovals
            sessions = snapshot.sessions
            shells = snapshot.shells
            plannerChats = snapshot.plannerChats
            projects = snapshot.projects
            vaults = snapshot.vaults
            browsers = snapshot.browsers
            partialWarnings = snapshot.partialWarnings
            hasLoadedOnce = true
            lastRefreshedAt = now
            requiresWebLogin = false
        } catch let error as NativeFleetError where error == .unauthorized {
            guard !isLocked, stateGeneration == startGeneration, activeRefreshToken == myToken else { return }
            clearAll()
            requiresWebLogin = true
            errorMessage = error.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGeneration, activeRefreshToken == myToken else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    public func selectHost(_ hostID: String, profile: ServerProfile?) async {
        guard !isLocked, AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else { return }
        selectedHostID = hostID
        await refresh(for: profile, hostIDOverride: hostID)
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
