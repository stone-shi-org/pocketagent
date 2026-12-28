#if os(macOS)
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Git Worktree Manager view for `PocketAgentMac` (PA-401).
///
/// Shares Foundation-only `NativeWorktreeClient` / `NativeWorktreeManagerStore`
/// from `PocketAgentCoreMac`, enforcing the exact same invariants as iOS/iPadOS:
/// - Cookie/Hub authenticated via `OriginGuard` + `SameOriginRedirectDelegate`.
/// - Explicit Hub host picker and visible target-host badge on Hub profiles so all
///   requests route under `/h/<hostId>/api/...` (never `hostID: nil` on a Hub).
/// - Displays active worktrees, branch names, dirty/ahead/behind status, and live
///   session occupancy (one-agent-per-working-tree invariant).
/// - Creates new branch/worktree and optionally launches a session using the host's
///   loaded agent catalog (with explicit `forcesSkipPermissions` disclosure when forced).
/// - Deletes local worktrees and remote branches ONLY behind explicit destructive
///   confirmation dialogs showing exact branch names and dirty-file warnings.
/// - Strictly memory-only; wiped immediately on logout, server switch, or dismiss.
public struct MacWorktreeManagerView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var store: NativeWorktreeManagerStore

    public let initialHostID: String?
    public let onOpenLaunchedRoute: ((String) -> Void)?

    @State private var selectedRepoCwd: String = ""
    @State private var branchMode: NativeLaunchBranchMode = .new
    @State private var branchName: String = ""
    @State private var launchAfterCreate: Bool = true
    @State private var selectedAgentID: String = ""
    @State private var selectedTransport: FleetSessionTransport = .structured
    @State private var showCreateForm: Bool = false

    public init(
        appState: MacAppState,
        initialHostID: String? = nil,
        onOpenLaunchedRoute: ((String) -> Void)? = nil
    ) {
        self.appState = appState
        self.initialHostID = initialHostID
        self.onOpenLaunchedRoute = onOpenLaunchedRoute
        let cookieProvider = appState.cookieProvider
        _store = StateObject(
            wrappedValue: NativeWorktreeManagerStore(
                service: NativeWorktreeClient(cookieProvider: cookieProvider),
                launcherService: NativeSessionLauncherClient(cookieProvider: cookieProvider)
            )
        )
    }

    private var profile: ServerProfile? {
        appState.serverStore.activeProfile
    }

    private var effectiveHostID: String? {
        guard profile?.kind == .hub else { return nil }
        return store.selectedHostID ?? initialHostID
    }

    private var targetHostDisplayName: String {
        if let selected = store.selectedHostSummary {
            return selected.label
        }
        if let hostID = effectiveHostID, !hostID.isEmpty {
            return hostID
        }
        return profile?.name ?? "No server selected"
    }

    private var effectiveAgents: [NativeLaunchAgentOption] {
        let installed = store.availableAgents.filter(\.available)
        if !installed.isEmpty {
            return installed
        }
        return [
            NativeLaunchAgentOption(
                id: "shell",
                displayName: "Shell",
                description: "Interactive PTY shell",
                available: true,
                transports: [.terminal],
                defaultTransport: .terminal,
                supportsSkipPermissions: false,
                forcesSkipPermissions: false
            ),
        ]
    }

    private var preferredDefaultAgent: NativeLaunchAgentOption? {
        effectiveAgents.first(where: { !$0.isShell }) ?? effectiveAgents.first
    }

    private var selectedLaunchAgent: NativeLaunchAgentOption? {
        effectiveAgents.first(where: { $0.id == selectedAgentID }) ?? preferredDefaultAgent
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Label("Git Worktrees", systemImage: "arrow.triangle.branch")
                    .font(.headline)

                if let profile {
                    if let badge = HostColorTagResolver.resolveBadge(
                        for: profile,
                        hostID: effectiveHostID,
                        hostLabel: targetHostDisplayName
                    ) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    } else {
                        Text(targetHostDisplayName)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.12), in: Capsule())
                    }
                }

                Spacer()

                if profile?.kind == .hub && !store.enabledHubHosts.isEmpty {
                    Picker(
                        "Target Host",
                        selection: Binding(
                            get: { effectiveHostID ?? "" },
                            set: { newHost in
                                guard !newHost.isEmpty, let profile else { return }
                                Task {
                                    await store.switchHost(to: newHost, profile: profile)
                                    syncSelectedAgentWithLoadedCatalog()
                                }
                            }
                        )
                    ) {
                        ForEach(store.enabledHubHosts) { host in
                            Text(host.online ? host.label : "\(host.label) (Offline)")
                                .tag(host.id)
                        }
                    }
                    .labelsHidden()
                    .frame(maxWidth: 180)
                }

                Button {
                    guard let profile, appState.isAuthenticated else { return }
                    Task {
                        await store.refresh(profile: profile, hostID: effectiveHostID)
                        syncSelectedAgentWithLoadedCatalog()
                    }
                } label: {
                    if store.isLoading || store.isMutating {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(profile == nil || !appState.isAuthenticated || store.isLoading || store.isMutating)
                .help("Refresh Git Worktrees")
            }

            if !appState.isAuthenticated {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Signed Out", systemImage: "lock.fill")
                        .font(.subheadline.weight(.semibold))
                    Text("Sign in to \(profile?.name ?? "your PocketAgent server") in the main window to manage git worktrees. All worktree data has been cleared from memory.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(.vertical, 8)
            } else {
                if let status = store.statusMessage {
                    Label(status, systemImage: "checkmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.green)
                }

                if let error = store.errorMessage {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.red)
                }

                Divider()

                if store.repositories.isEmpty && !store.isLoading {
                    VStack(spacing: 8) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                        Text("No Git repositories found on \(targetHostDisplayName)")
                            .font(.subheadline.weight(.medium))
                        Text("Add a git project folder on this host to manage isolated worktrees.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    List {
                        ForEach(store.repositories) { group in
                            Section(header: HStack {
                                Text(group.mainCheckout.name)
                                Spacer()
                                Button("New Worktree…") {
                                    selectedRepoCwd = group.mainCheckout.cwd
                                    branchMode = .new
                                    branchName = ""
                                    launchAfterCreate = true
                                    syncSelectedAgentWithLoadedCatalog()
                                    showCreateForm = true
                                }
                                .controlSize(.small)
                            }) {
                                worktreeRow(group.mainCheckout)
                                ForEach(group.worktrees) { wt in
                                    worktreeRow(wt)
                                }
                            }
                        }
                    }
                    .listStyle(.inset)
                }
            }
        }
        .padding(14)
        .frame(minWidth: 360, minHeight: 340)
        .task(id: "\(profile?.id.uuidString ?? "none"):\(initialHostID ?? "auto")") {
            store.setAuthenticated(appState.isAuthenticated)
            guard let profile, appState.isAuthenticated else {
                store.clearAll()
                return
            }
            await store.refresh(profile: profile, hostID: initialHostID)
            syncSelectedAgentWithLoadedCatalog()
        }
        .onChange(of: store.availableAgents) { _, _ in
            syncSelectedAgentWithLoadedCatalog()
        }
        .onChange(of: profile?.id) { _, _ in
            showCreateForm = false
            store.handleServerSwitched()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            showCreateForm = false
            store.setAuthenticated(false)
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            showCreateForm = false
            store.clearAll()
        }
        .onChange(of: appState.isLocked) { _, locked in
            store.setLocked(locked)
            if locked {
                showCreateForm = false
                store.clearAll()
            }
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            store.setAuthenticated(authenticated)
            if !authenticated {
                showCreateForm = false
            } else if let profile {
                Task {
                    await store.refresh(profile: profile, hostID: effectiveHostID)
                    syncSelectedAgentWithLoadedCatalog()
                }
            }
        }
        .onDisappear {
            showCreateForm = false
            store.clearAll()
        }
        .sheet(isPresented: $showCreateForm) {
            createSheet
        }
        .confirmationDialog(
            "Delete worktree on branch \"\(store.entryPendingDeleteConfirmation?.displayBranchName ?? "")\"?",
            isPresented: Binding(
                get: { store.entryPendingDeleteConfirmation != nil && appState.isAuthenticated },
                set: { if !$0 { store.cancelDeleteConfirmation() } }
            ),
            titleVisibility: .visible
        ) {
            if let entry = store.entryPendingDeleteConfirmation, let profile {
                Button("Delete Local Worktree \"\(entry.displayBranchName)\"", role: .destructive) {
                    let exactBranch = entry.displayBranchName
                    let host = effectiveHostID
                    Task {
                        _ = await store.confirmDeleteWorktree(
                            entry: entry,
                            confirmedBranchName: exactBranch,
                            profile: profile,
                            hostID: host
                        )
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                store.cancelDeleteConfirmation()
            }
        } message: {
            if let entry = store.entryPendingDeleteConfirmation {
                Text(entry.destructiveDeleteConfirmationMessage)
            }
        }
        .confirmationDialog(
            "Also delete remote branch \"\(store.pendingRemoteBranchOffer?.remote.qualifiedDisplayName ?? "")\"?",
            isPresented: Binding(
                get: { store.pendingRemoteBranchOffer != nil && appState.isAuthenticated },
                set: { if !$0 { store.dismissRemoteBranchOffer() } }
            ),
            titleVisibility: .visible
        ) {
            if let offer = store.pendingRemoteBranchOffer, let profile {
                Button("Delete Remote Branch \"\(offer.remote.qualifiedDisplayName)\"", role: .destructive) {
                    let qualified = offer.remote.qualifiedDisplayName
                    Task {
                        _ = await store.confirmDeleteRemoteBranch(
                            offer: offer,
                            confirmedQualifiedName: qualified,
                            profile: profile
                        )
                    }
                }
            }
            Button("Keep Remote Branch", role: .cancel) {
                store.dismissRemoteBranchOffer()
            }
        } message: {
            if let offer = store.pendingRemoteBranchOffer {
                Text("Local worktree and branch \"\(offer.localBranch)\" were removed. Delete \(offer.remote.qualifiedDisplayName) from remote?")
            }
        }
    }

    private func worktreeRow(_ entry: WorktreeEntryItem) -> some View {
        HStack(spacing: 8) {
            Image(systemName: entry.isMainCheckout ? "folder.badge.gearshape" : "arrow.triangle.branch")
                .foregroundStyle(entry.isMainCheckout ? .secondary : Color.accentColor)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(entry.displayBranchName)
                        .font(.subheadline.monospaced().weight(.medium))
                    if entry.isMainCheckout {
                        Text("Main")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(entry.gitStatus.displayLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(entry.isDirty ? .orange : (entry.gitStatus == .clean ? .green : .secondary))
                    if let ab = entry.aheadBehindLabel {
                        Text(ab)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Color.accentColor)
                    }
                }
                Text(entry.workspaceLabel)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if entry.isOccupied {
                    Text("Occupied by \(entry.liveOccupants.map(\.title).joined(separator: ", "))")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                }
            }
            Spacer()
            if !entry.isMainCheckout {
                Button(role: .destructive) {
                    store.requestDeleteConfirmation(for: entry)
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.borderless)
                .disabled(!entry.canDeleteLocally || store.isMutating)
                .help(entry.deleteBlockedReason ?? "Delete worktree")
            }
        }
        .padding(.vertical, 2)
    }

    private var createSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Create Git Worktree")
                    .font(.headline)
                Spacer()
                Text(targetHostDisplayName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Picker("Branch Mode", selection: $branchMode) {
                ForEach(NativeLaunchBranchMode.allCases, id: \.self) { mode in
                    Text(mode.displayTitle).tag(mode)
                }
            }
            .pickerStyle(.segmented)

            if branchMode == .new {
                TextField("feature/my-branch", text: $branchName)
                    .textFieldStyle(.roundedBorder)
            }

            Divider()

            Toggle("Launch Session in New Worktree", isOn: $launchAfterCreate)

            if launchAfterCreate {
                Picker("Agent", selection: $selectedAgentID) {
                    ForEach(effectiveAgents) { agent in
                        Text(agent.displayName).tag(agent.id)
                    }
                }
                .onChange(of: selectedAgentID) { _, newID in
                    if let agent = effectiveAgents.first(where: { $0.id == newID }) {
                        selectedTransport = agent.defaultTransport
                    }
                }

                if let agent = selectedLaunchAgent, agent.supportsTransportChoice {
                    Picker("Transport", selection: $selectedTransport) {
                        if agent.transports.contains(.structured) {
                            Text("Structured Chat").tag(FleetSessionTransport.structured)
                        }
                        if agent.transports.contains(.terminal) {
                            Text("PTY Terminal").tag(FleetSessionTransport.terminal)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                if let agent = selectedLaunchAgent, agent.forcesSkipPermissions {
                    Label {
                        Text(
                            agent.approvalDisclosure?.isEmpty == false
                                ? agent.approvalDisclosure!
                                : NativeSessionLauncherValidator.forcesSkipPermissionsBanner(agentDisplayName: agent.displayName)
                        )
                        .font(.caption)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                    }
                } else {
                    Label("Tool approvals stay enabled (never auto-approved).", systemImage: "checkmark.shield.fill")
                        .font(.caption)
                        .foregroundStyle(.green)
                }
            }

            HStack {
                Button("Cancel") {
                    showCreateForm = false
                }
                Spacer()
                Button(launchAfterCreate ? "Create & Launch" : "Create Worktree") {
                    guard let profile else { return }
                    let cwd = selectedRepoCwd
                    let mode = branchMode
                    let name = branchName
                    let host = effectiveHostID
                    let agentToLaunch = launchAfterCreate ? selectedLaunchAgent : nil
                    let transport = selectedTransport
                    Task {
                        if let outcome = await store.createWorktree(
                            profile: profile,
                            hostID: host,
                            projectCwd: cwd,
                            branchMode: mode,
                            branchName: name,
                            launchAgent: agentToLaunch,
                            launchTransport: transport
                        ) {
                            showCreateForm = false
                            if let launched = outcome.launchedSession {
                                onOpenLaunchedRoute?(launched.hashRoute)
                            }
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    store.isMutating
                        || (branchMode == .new && branchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                )
            }
        }
        .padding(18)
        .frame(width: 420)
    }

    private func syncSelectedAgentWithLoadedCatalog() {
        if let existing = effectiveAgents.first(where: { $0.id == selectedAgentID }),
           (!existing.isShell || effectiveAgents.allSatisfy(\.isShell)) {
            if !existing.transports.contains(selectedTransport) {
                selectedTransport = existing.defaultTransport
            }
            return
        }
        if let preferred = preferredDefaultAgent {
            selectedAgentID = preferred.id
            selectedTransport = preferred.defaultTransport
        }
    }
}
#endif
