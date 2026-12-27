#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native Git Worktree Manager sheet (PA-401).
///
/// Accessible from `NativeHomeView` project context menus, `NativeNewSessionSheet`,
/// and `NativeWorkspaceSplitView`. Backed strictly by existing authenticated cookie/Hub
/// endpoints (`GET [/h/<hostId>]/api/workspaces`, `GET .../api/projects`,
/// `POST .../api/projects/worktree`, `POST .../worktree/delete`,
/// `POST .../worktree/delete-remote`).
///
/// Safety invariants:
/// - Shows active worktrees, branch names, dirty/ahead/behind status, and live session
///   occupancy (respecting the one-agent-per-working-tree invariant).
/// - Creating a new branch/worktree and launching a session in one flow strictly defaults
///   `skipPermissions` to `false`.
/// - Deleting a local worktree or remote branch is ONLY permitted behind an explicit
///   destructive confirmation dialog displaying the exact branch name and dirty-file warning.
/// - Strictly memory-only; hidden and wiped immediately on App Lock.
public struct NativeWorktreeManagerView: View {
    @ObservedObject public var store: NativeWorktreeManagerStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let hostID: String?
    public let focusedProjectCwd: String?
    public let availableAgents: [NativeLaunchAgentOption]
    public let onOpenSession: (FastPathTargetSelection) -> Void
    public let onCreatedAndLaunched: (NativeSessionLaunchResult) -> Void
    public let onLaunchNewSessionInWorktree: (String, String?) -> Void
    public let onDismiss: () -> Void

    @State private var createTargetRepo: WorktreeRepositoryGroup?
    @State private var branchMode: NativeLaunchBranchMode = .new
    @State private var branchName: String = ""
    @State private var launchAfterCreate: Bool = true
    @State private var selectedAgentID: String = ""
    @State private var selectedTransport: FleetSessionTransport = .structured

    public init(
        store: NativeWorktreeManagerStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        hostID: String?,
        focusedProjectCwd: String? = nil,
        availableAgents: [NativeLaunchAgentOption] = [],
        onOpenSession: @escaping (FastPathTargetSelection) -> Void,
        onCreatedAndLaunched: @escaping (NativeSessionLaunchResult) -> Void,
        onLaunchNewSessionInWorktree: @escaping (String, String?) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.appLock = appLock
        self.profile = profile
        self.hostID = hostID
        self.focusedProjectCwd = focusedProjectCwd
        self.availableAgents = availableAgents
        self.onOpenSession = onOpenSession
        self.onCreatedAndLaunched = onCreatedAndLaunched
        self.onLaunchNewSessionInWorktree = onLaunchNewSessionInWorktree
        self.onDismiss = onDismiss
    }

    private var orderedRepositories: [WorktreeRepositoryGroup] {
        guard let focused = focusedProjectCwd, !focused.isEmpty else {
            return store.repositories
        }
        return store.repositories.sorted { lhs, rhs in
            let lhsMatch = lhs.mainCheckout.cwd == focused || lhs.worktrees.contains(where: { $0.cwd == focused })
            let rhsMatch = rhs.mainCheckout.cwd == focused || rhs.worktrees.contains(where: { $0.cwd == focused })
            if lhsMatch != rhsMatch { return lhsMatch }
            return lhs.mainCheckout.name.localizedCaseInsensitiveCompare(rhs.mainCheckout.name) == .orderedAscending
        }
    }

    private var effectiveHostID: String? {
        profile.kind == .hub ? (store.selectedHostID ?? hostID) : nil
    }

    private var effectiveAgents: [NativeLaunchAgentOption] {
        let source = store.availableAgents.isEmpty ? availableAgents : store.availableAgents
        let installed = source.filter(\.available)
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
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedPlaceholder
                } else {
                    List {
                        if let status = store.statusMessage {
                            Section {
                                HStack(spacing: 8) {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(PocketTheme.ok)
                                    Text(status)
                                        .font(.footnote)
                                        .foregroundStyle(PocketTheme.text)
                                }
                            }
                            .accessibilityIdentifier("worktreeManager.statusBanner")
                        }

                        if let err = store.errorMessage {
                            Section {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .foregroundStyle(PocketTheme.danger)
                                    Text(err)
                                        .font(.footnote)
                                        .foregroundStyle(PocketTheme.text)
                                }
                            }
                            .accessibilityIdentifier("worktreeManager.errorBanner")
                        }

                        if store.isLoading && store.repositories.isEmpty {
                            Section {
                                HStack(spacing: 10) {
                                    ProgressView()
                                    Text("Loading git repositories & worktrees…")
                                        .font(.subheadline)
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                                .frame(maxWidth: .infinity, alignment: .center)
                                .padding(.vertical, 16)
                            }
                        } else if orderedRepositories.isEmpty {
                            Section {
                                VStack(spacing: 8) {
                                    Image(systemName: "arrow.triangle.branch")
                                        .font(.title2)
                                        .foregroundStyle(PocketTheme.textDim)
                                    Text("No Git repositories found")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PocketTheme.text)
                                    Text("Add a git workspace on this host to create isolated worktrees.")
                                        .font(.caption)
                                        .foregroundStyle(PocketTheme.textDim)
                                        .multilineTextAlignment(.center)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 24)
                            }
                            .accessibilityIdentifier("worktreeManager.emptyState")
                        } else {
                            ForEach(orderedRepositories) { group in
                                repositorySection(group)
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                    .background(PocketTheme.elevated)
                    .refreshable {
                        guard !appLock.isLocked else { return }
                        await store.refresh(profile: profile, hostID: hostID)
                    }
                }
            }
            .navigationTitle("Git Worktrees")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await store.refresh(profile: profile, hostID: hostID)
                        }
                    } label: {
                        if store.isLoading || store.isMutating {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || store.isLoading || store.isMutating)
                    .accessibilityLabel("Refresh worktrees")
                    .accessibilityIdentifier("worktreeManager.refreshButton")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        onDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("worktreeManager.doneButton")
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("worktreeManager.sheet")
        .task(id: "\(profile.id.uuidString):\(hostID ?? "local")") {
            guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else {
                store.clearAll()
                onDismiss()
                return
            }
            await store.refresh(profile: profile, hostID: hostID)
            syncSelectedAgentWithLoadedCatalog()
        }
        .onChange(of: store.availableAgents) { _, _ in
            syncSelectedAgentWithLoadedCatalog()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                createTargetRepo = nil
                branchName = ""
                store.clearAll()
                onDismiss()
            }
        }
        .sheet(
            item: Binding(
                get: { appLock.isLocked ? nil : createTargetRepo },
                set: { createTargetRepo = appLock.isLocked ? nil : $0 }
            )
        ) { repo in
            createWorktreeSheet(for: repo)
        }
        // Destructive Confirmation Dialog 1: Local Worktree + Branch Deletion
        .confirmationDialog(
            "Delete worktree on branch \"\(store.entryPendingDeleteConfirmation?.displayBranchName ?? "")\"?",
            isPresented: Binding(
                get: { store.entryPendingDeleteConfirmation != nil && !appLock.isLocked },
                set: { if !$0 { store.cancelDeleteConfirmation() } }
            ),
            titleVisibility: .visible
        ) {
            if let entry = store.entryPendingDeleteConfirmation {
                Button(
                    "Delete Local Worktree \"\(entry.displayBranchName)\"",
                    role: .destructive
                ) {
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    let exactBranch = entry.displayBranchName
                    Task {
                        _ = await store.confirmDeleteWorktree(
                            entry: entry,
                            confirmedBranchName: exactBranch,
                            profile: profile,
                            hostID: effectiveHostID
                        )
                    }
                }
                .accessibilityIdentifier("worktreeManager.confirmDeleteLocalButton")
            }
            Button("Cancel", role: .cancel) {
                store.cancelDeleteConfirmation()
            }
        } message: {
            if let entry = store.entryPendingDeleteConfirmation {
                Text(entry.destructiveDeleteConfirmationMessage)
            }
        }
        // Destructive Confirmation Dialog 2: Explicit Follow-Up Remote Branch Deletion
        .confirmationDialog(
            "Also delete remote branch \"\(store.pendingRemoteBranchOffer?.remote.qualifiedDisplayName ?? "")\"?",
            isPresented: Binding(
                get: { store.pendingRemoteBranchOffer != nil && !appLock.isLocked },
                set: { if !$0 { store.dismissRemoteBranchOffer() } }
            ),
            titleVisibility: .visible
        ) {
            if let offer = store.pendingRemoteBranchOffer {
                Button(
                    "Delete Remote Branch \"\(offer.remote.qualifiedDisplayName)\"",
                    role: .destructive
                ) {
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    let qualified = offer.remote.qualifiedDisplayName
                    Task {
                        _ = await store.confirmDeleteRemoteBranch(
                            offer: offer,
                            confirmedQualifiedName: qualified,
                            profile: profile
                        )
                    }
                }
                .accessibilityIdentifier("worktreeManager.confirmDeleteRemoteButton")
            }
            Button("Keep Remote Branch", role: .cancel) {
                store.dismissRemoteBranchOffer()
            }
        } message: {
            if let offer = store.pendingRemoteBranchOffer {
                Text("The local worktree and branch \"\(offer.localBranch)\" were deleted. Permanently delete \(offer.remote.qualifiedDisplayName) from the remote?")
            }
        }
    }

    // MARK: - Repository Section & Rows

    private func repositorySection(_ group: WorktreeRepositoryGroup) -> some View {
        Section {
            worktreeRow(group.mainCheckout)

            ForEach(group.worktrees) { wt in
                worktreeRow(wt)
            }

            Button {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                branchMode = .new
                branchName = ""
                launchAfterCreate = true
                syncSelectedAgentWithLoadedCatalog()
                createTargetRepo = group
            } label: {
                Label("New Worktree…", systemImage: "plus.circle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
            }
            .disabled(store.isMutating || appLock.isLocked)
            .accessibilityIdentifier("worktreeManager.newWorktreeButton.\(group.mainCheckout.name)")
        } header: {
            HStack(spacing: 6) {
                Text(group.mainCheckout.name)
                Spacer()
                Text("\(group.worktrees.count) linked")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
            }
        } footer: {
            if group.totalLiveOccupants > 0 {
                Text("One agent per working tree: occupied worktrees show their live session and cannot be deleted until stopped.")
                    .font(.caption2)
            }
        }
    }

    private func worktreeRow(_ entry: WorktreeEntryItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: entry.isMainCheckout ? "folder.badge.gearshape" : "arrow.triangle.branch")
                    .font(.subheadline)
                    .foregroundStyle(entry.isMainCheckout ? PocketTheme.text : PocketTheme.accent)
                    .frame(width: 20)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(entry.displayBranchName)
                            .font(.subheadline.monospaced().weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)

                        if entry.isMainCheckout {
                            Text("Main")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.elevated, in: Capsule())
                        }

                        if let commit = entry.gitCommit, !commit.isEmpty {
                            Text(commit)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }

                    Text(entry.workspaceLabel)
                        .font(.caption2.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    // Status + Occupancy Badges
                    HStack(spacing: 6) {
                        statusBadge(for: entry)

                        if let ab = entry.aheadBehindLabel {
                            Text(ab)
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                        }

                        if entry.isOccupied {
                            Label(
                                entry.hasBusyAgent ? "Occupied (Active)" : "Occupied",
                                systemImage: "person.fill.checkmark"
                            )
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(entry.hasBusyAgent ? PocketTheme.accent : PocketTheme.ok)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background((entry.hasBusyAgent ? PocketTheme.accent : PocketTheme.ok).opacity(0.12), in: Capsule())
                        } else {
                            Text("Available")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.textDim)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.elevated, in: Capsule())
                        }

                        if entry.queuedCount > 0 {
                            Text("+\(entry.queuedCount) queued")
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }
                }

                Spacer(minLength: 4)

                HStack(spacing: 6) {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onDismiss()
                        onLaunchNewSessionInWorktree(entry.cwd, effectiveHostID)
                    } label: {
                        Image(systemName: "play.circle.fill")
                            .font(.title3)
                            .foregroundStyle(PocketTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked)
                    .accessibilityLabel("Start session in \(entry.displayBranchName)")
                    .accessibilityIdentifier("worktreeManager.launchButton.\(entry.displayBranchName)")

                    if !entry.isMainCheckout {
                        Button(role: .destructive) {
                            HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                            store.requestDeleteConfirmation(for: entry)
                        } label: {
                            Image(systemName: "trash")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(entry.canDeleteLocally ? PocketTheme.danger : PocketTheme.textDim.opacity(0.45))
                                .padding(6)
                        }
                        .buttonStyle(.plain)
                        .disabled(!entry.canDeleteLocally || store.isMutating || appLock.isLocked)
                        .accessibilityLabel("Delete worktree \(entry.displayBranchName)")
                        .accessibilityIdentifier("worktreeManager.deleteButton.\(entry.displayBranchName)")
                    }
                }
            }

            if !entry.liveOccupants.isEmpty {
                ForEach(entry.liveOccupants) { occupant in
                    Button {
                        guard let sid = occupant.sessionID else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        let target: FastPathTargetSelection
                        if occupant.transport == .terminal {
                            target = .terminalSession(
                                sessionID: sid,
                                hostID: hostID,
                                title: occupant.title,
                                agentDisplayName: occupant.agentDisplayName,
                                cwd: entry.cwd,
                                isLive: occupant.isLive
                            )
                        } else {
                            target = .codingSession(
                                sessionID: sid,
                                hostID: hostID,
                                title: occupant.title,
                                agentDisplayName: occupant.agentDisplayName,
                                cwd: entry.cwd,
                                isLive: occupant.isLive
                            )
                        }
                        onDismiss()
                        onOpenSession(target)
                    } label: {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(occupant.awaitingApproval ? PocketTheme.warn : (occupant.isBusy ? PocketTheme.accent : PocketTheme.ok))
                                .frame(width: 7, height: 7)
                            Text(occupant.title)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(1)
                            Text("· \(occupant.agentDisplayName)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                            Spacer()
                            if occupant.sessionID != nil {
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 7))
                    }
                    .buttonStyle(.plain)
                    .padding(.leading, 28)
                }
            }

            if let blocked = entry.deleteBlockedReason, !entry.isMainCheckout {
                Text(blocked)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(.leading, 28)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("worktreeManager.row.\(entry.displayBranchName)")
    }

    @ViewBuilder
    private func statusBadge(for entry: WorktreeEntryItem) -> some View {
        let color: Color = {
            switch entry.gitStatus {
            case .dirty: return PocketTheme.warn
            case .unpushed: return PocketTheme.accent
            case .clean: return PocketTheme.ok
            case .unknown: return PocketTheme.textDim
            }
        }()
        let label: String = {
            if entry.isDirty, let count = entry.dirtyFileCount, count > 0 {
                return "Dirty (\(count))"
            }
            return entry.gitStatus.displayLabel
        }()
        HStack(spacing: 4) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(color)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(color.opacity(0.12), in: Capsule())
    }

    // MARK: - Create Worktree (+ Optional Launch Session) Sheet

    private func createWorktreeSheet(for repo: WorktreeRepositoryGroup) -> some View {
        NavigationStack {
            Form {
                Section("Repository") {
                    LabeledContent("Project", value: repo.mainCheckout.name)
                    LabeledContent("Base Branch", value: repo.mainCheckout.displayBranchName)
                }

                Section("Branch") {
                    Picker("Branch Mode", selection: $branchMode) {
                        ForEach(NativeLaunchBranchMode.allCases, id: \.self) { mode in
                            Text(mode.displayTitle).tag(mode)
                        }
                    }
                    .accessibilityIdentifier("worktreeManager.create.branchModePicker")

                    if branchMode == .new {
                        TextField("feature/my-worktree", text: $branchName)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.subheadline.monospaced())
                            .accessibilityIdentifier("worktreeManager.create.branchNameField")
                    } else {
                        Text("Creates a fresh branch in .worktrees/ forked from \(repo.mainCheckout.displayBranchName).")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }

                Section("Session Launch") {
                    Toggle("Launch Session in New Worktree", isOn: $launchAfterCreate)
                        .accessibilityIdentifier("worktreeManager.create.launchToggle")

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
                        .accessibilityIdentifier("worktreeManager.create.agentPicker")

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
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.warn)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Unattended CLI Mode")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PocketTheme.warn)
                                    Text(
                                        agent.approvalDisclosure?.isEmpty == false
                                            ? agent.approvalDisclosure!
                                            : NativeSessionLauncherValidator.forcesSkipPermissionsBanner(agentDisplayName: agent.displayName)
                                    )
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.text)
                                }
                            }
                            .padding(.vertical, 4)
                            .accessibilityIdentifier("worktreeManager.create.forcesSkipDisclosure")
                        } else {
                            Label("Tool approvals stay enabled (never auto-approved).", systemImage: "checkmark.shield.fill")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.ok)
                                .accessibilityIdentifier("worktreeManager.create.approvalsEnabledDisclosure")
                        }

                        if let providerDisclosure = selectedLaunchAgent?.providerDisclosure,
                           !providerDisclosure.isEmpty {
                            Text(providerDisclosure)
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                }
            }
            .navigationTitle("New Worktree")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        createTargetRepo = nil
                    }
                    .disabled(store.isMutating)
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button(launchAfterCreate ? "Create & Launch" : "Create") {
                        HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                        let agentToLaunch = launchAfterCreate ? selectedLaunchAgent : nil
                        let transport = selectedTransport
                        let requestedMode = branchMode
                        let requestedBranch = branchName
                        Task {
                            if let outcome = await store.createWorktree(
                                profile: profile,
                                hostID: effectiveHostID,
                                projectCwd: repo.mainCheckout.cwd,
                                branchMode: requestedMode,
                                branchName: requestedBranch,
                                launchAgent: agentToLaunch,
                                launchTransport: transport
                            ) {
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                createTargetRepo = nil
                                if let launched = outcome.launchedSession {
                                    onDismiss()
                                    onCreatedAndLaunched(launched)
                                }
                            }
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(
                        store.isMutating
                            || (branchMode == .new && branchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    )
                    .accessibilityIdentifier("worktreeManager.create.submitButton")
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .presentationDetents([.medium, .large])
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

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to manage git worktrees.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
    }
}
#endif
