#if os(macOS)
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Git Worktree Manager view for `PocketAgentMac` (PA-401).
///
/// Shares Foundation-only `NativeWorktreeClient` / `NativeWorktreeManagerStore`
/// from `PocketAgentCoreMac`, enforcing the exact same invariants as iOS/iPadOS:
/// - Cookie/Hub authenticated via `OriginGuard` + `SameOriginRedirectDelegate`.
/// - Displays active worktrees, branch names, dirty/ahead/behind status, and live
///   session occupancy (one-agent-per-working-tree invariant).
/// - Creates new branch/worktree and optionally launches a session (`skipPermissions: false`).
/// - Deletes local worktrees and remote branches ONLY behind explicit destructive
///   confirmation dialogs showing exact branch names and dirty-file warnings.
/// - Strictly memory-only; wiped on server switch or dismiss.
public struct MacWorktreeManagerView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var store: NativeWorktreeManagerStore

    @State private var selectedRepoCwd: String = ""
    @State private var branchMode: NativeLaunchBranchMode = .new
    @State private var branchName: String = ""
    @State private var showCreateForm: Bool = false

    public init(appState: MacAppState) {
        self.appState = appState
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

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Git Worktrees", systemImage: "arrow.triangle.branch")
                    .font(.headline)
                Spacer()
                Button {
                    guard let profile else { return }
                    Task { await store.refresh(profile: profile, hostID: nil) }
                } label: {
                    if store.isLoading || store.isMutating {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(profile == nil || store.isLoading || store.isMutating)
                .help("Refresh Git Worktrees")
            }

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
                    Text("No Git repositories found")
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
        .padding(14)
        .frame(minWidth: 320, minHeight: 340)
        .task(id: profile?.id) {
            guard let profile else {
                store.clearAll()
                return
            }
            await store.refresh(profile: profile, hostID: nil)
        }
        .onDisappear {
            store.clearAll()
        }
        .sheet(isPresented: $showCreateForm) {
            createSheet
        }
        .confirmationDialog(
            "Delete worktree on branch \"\(store.entryPendingDeleteConfirmation?.displayBranchName ?? "")\"?",
            isPresented: Binding(
                get: { store.entryPendingDeleteConfirmation != nil },
                set: { if !$0 { store.cancelDeleteConfirmation() } }
            ),
            titleVisibility: .visible
        ) {
            if let entry = store.entryPendingDeleteConfirmation, let profile {
                Button("Delete Local Worktree \"\(entry.displayBranchName)\"", role: .destructive) {
                    let exactBranch = entry.displayBranchName
                    Task {
                        _ = await store.confirmDeleteWorktree(
                            entry: entry,
                            confirmedBranchName: exactBranch,
                            profile: profile,
                            hostID: nil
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
                get: { store.pendingRemoteBranchOffer != nil },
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
            Text("Create Git Worktree")
                .font(.headline)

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

            HStack {
                Button("Cancel") {
                    showCreateForm = false
                }
                Spacer()
                Button("Create Worktree") {
                    guard let profile else { return }
                    let cwd = selectedRepoCwd
                    let mode = branchMode
                    let name = branchName
                    Task {
                        if await store.createWorktree(
                            profile: profile,
                            hostID: nil,
                            projectCwd: cwd,
                            branchMode: mode,
                            branchName: name
                        ) != nil {
                            showCreateForm = false
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(store.isMutating || (branchMode == .new && branchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            }
        }
        .padding(18)
        .frame(width: 380)
    }
}
#endif
