import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Git Sync Status Pill & Control Sheet (iOS / iPadOS / macOS, PA-458)

/// Compact Git Sync status pill for the Notes browser header showing branch, ahead/behind,
/// clean/syncing/paused/conflict/error state, plus a 1-tap Sync Now button.
public struct SharedNotesGitSyncPill: View {
    public let vault: NativeNoteVault?
    public let syncStatus: NativeVaultSyncStatus?
    public let isSyncing: Bool
    public let isOnline: Bool
    public let isLocked: Bool
    public let onTapPill: () -> Void
    public let onSyncNow: () -> Void

    public init(
        vault: NativeNoteVault?,
        syncStatus: NativeVaultSyncStatus?,
        isSyncing: Bool,
        isOnline: Bool,
        isLocked: Bool,
        onTapPill: @escaping () -> Void,
        onSyncNow: @escaping () -> Void
    ) {
        self.vault = vault
        self.syncStatus = syncStatus
        self.isSyncing = isSyncing
        self.isOnline = isOnline
        self.isLocked = isLocked
        self.onTapPill = onTapPill
        self.onSyncNow = onSyncNow
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if !isLocked, let vault, vault.isGitRepo {
            let badge = NativeVaultSyncFormatter.describeBadge(
                status: syncStatus,
                isSyncingLocally: isSyncing
            )
            let branch = NativeVaultSyncFormatter.branchDisplayLabel(vault: vault, status: syncStatus)
            let tone = badge?.tone ?? .muted
            let tint = colorForTone(tone)
            let canSyncNow = NativeVaultSyncFormatter.canTriggerSyncNow(
                status: syncStatus,
                isSyncingLocally: isSyncing,
                isOnline: isOnline,
                isLocked: isLocked
            )

            HStack(spacing: 6) {
                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onTapPill()
                } label: {
                    HStack(spacing: 5) {
                        if isSyncing || syncStatus?.state == .syncing {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: iconForState(syncStatus))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(tint)
                        }

                        if let branch, !branch.isEmpty {
                            Text(branch)
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(NotesPlatformColor.text)
                                .lineLimit(1)
                        }

                        if let badge {
                            Text(badge.label)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(tint)
                                .lineLimit(1)
                            if let ab = badge.aheadBehind, !ab.isEmpty {
                                Text(ab)
                                    .font(.caption2.monospacedDigit().weight(.bold))
                                    .foregroundStyle(NotesPlatformColor.accent)
                            }
                        } else {
                            Text("Git Sync")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                    }
                    .padding(.horizontal, 9)
                    .frame(minHeight: NotesPlatform.isMac ? 26 : 36)
                    .background(tint.opacity(0.11), in: Capsule())
                    .overlay(Capsule().stroke(tint.opacity(0.28), lineWidth: 0.75))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .notesPointerCapsule()
                .help(badge?.title ?? "Git sync status")
                .accessibilityIdentifier("\(prefix).gitSyncPill")

                if syncStatus?.state != .noRemote && syncStatus?.hasRemote != false {
                    Button {
                        guard canSyncNow else { return }
                        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                        onSyncNow()
                    } label: {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(canSyncNow ? NotesPlatformColor.accent : NotesPlatformColor.textDim)
                            .frame(
                                minWidth: NotesPlatform.isMac ? 26 : 38,
                                minHeight: NotesPlatform.isMac ? 26 : 38
                            )
                            .background(NotesPlatformColor.background, in: Circle())
                            .overlay(Circle().stroke(NotesPlatformColor.border, lineWidth: 0.75))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSyncNow)
                    .help("Sync vault now")
                    .accessibilityLabel("Sync Now")
                    .accessibilityIdentifier("\(prefix).gitSyncNowQuickButton")
                }
            }
        }
    }

    private func iconForState(_ status: NativeVaultSyncStatus?) -> String {
        guard let status else { return "arrow.triangle.branch" }
        switch status.state {
        case .conflict: return "exclamationmark.triangle.fill"
        case .error: return "xmark.octagon.fill"
        case .paused: return "pause.circle.fill"
        case .noRemote: return "laptopcomputer"
        case .syncing: return "arrow.triangle.2.circlepath"
        case .idle:
            return status.paused ? "pause.circle.fill" : "checkmark.circle.fill"
        }
    }

    private func colorForTone(_ tone: NativeVaultSyncBadgeTone) -> Color {
        switch tone {
        case .ok: return NotesPlatformColor.ok
        case .info: return NotesPlatformColor.accent
        case .warn: return NotesPlatformColor.warn
        case .danger: return NotesPlatformColor.danger
        case .muted: return NotesPlatformColor.textDim
        }
    }
}

/// Detailed Git Sync sheet/popover with branch/upstream info, last sync time, 1-tap Sync Now,
/// Pause/Resume toggle, and clear conflict indicator linking to the Full Web conflict resolver.
public struct SharedNotesGitSyncDetailSheet: View {
    public let vault: NativeNoteVault?
    public let syncStatus: NativeVaultSyncStatus?
    public let conflicts: NativeVaultSyncConflictsSnapshot?
    public let isSyncing: Bool
    public let isUpdatingPause: Bool
    public let isLoadingStatus: Bool
    public let actionError: String?
    public let isOnline: Bool
    public let isLocked: Bool
    public let onSyncNow: () -> Void
    public let onTogglePause: () -> Void
    public let onRefreshStatus: () -> Void
    public let onOpenFullWebConflicts: () -> Void
    public let onDismiss: () -> Void

    public init(
        vault: NativeNoteVault?,
        syncStatus: NativeVaultSyncStatus?,
        conflicts: NativeVaultSyncConflictsSnapshot?,
        isSyncing: Bool,
        isUpdatingPause: Bool,
        isLoadingStatus: Bool,
        actionError: String?,
        isOnline: Bool,
        isLocked: Bool,
        onSyncNow: @escaping () -> Void,
        onTogglePause: @escaping () -> Void,
        onRefreshStatus: @escaping () -> Void,
        onOpenFullWebConflicts: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.vault = vault
        self.syncStatus = syncStatus
        self.conflicts = conflicts
        self.isSyncing = isSyncing
        self.isUpdatingPause = isUpdatingPause
        self.isLoadingStatus = isLoadingStatus
        self.actionError = actionError
        self.isOnline = isOnline
        self.isLocked = isLocked
        self.onSyncNow = onSyncNow
        self.onTogglePause = onTogglePause
        self.onRefreshStatus = onRefreshStatus
        self.onOpenFullWebConflicts = onOpenFullWebConflicts
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if isLocked {
            Color.clear
        } else {
            let badge = NativeVaultSyncFormatter.describeBadge(status: syncStatus, isSyncingLocally: isSyncing)
            let branch = NativeVaultSyncFormatter.branchDisplayLabel(vault: vault, status: syncStatus)
            let canSync = NativeVaultSyncFormatter.canTriggerSyncNow(
                status: syncStatus,
                isSyncingLocally: isSyncing,
                isOnline: isOnline,
                isLocked: isLocked
            )
            let conflictFiles: [NativeVaultSyncConflictFileSummary] = {
                if let detailFiles = conflicts?.files, !detailFiles.isEmpty {
                    return detailFiles.map {
                        NativeVaultSyncConflictFileSummary(
                            path: $0.path,
                            localStatus: $0.localStatus,
                            remoteStatus: $0.remoteStatus,
                            isBinary: $0.isBinary
                        )
                    }
                }
                return syncStatus?.conflict?.files ?? []
            }()

            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.triangle.branch")
                        .foregroundStyle(NotesPlatformColor.accent)
                    Text("Git Sync")
                        .font(.headline)
                        .foregroundStyle(NotesPlatformColor.text)
                    if let badge {
                        Text(badge.label)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(colorForTone(badge.tone))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(colorForTone(badge.tone).opacity(0.12), in: Capsule())
                    }
                    Spacer()
                    Button {
                        onRefreshStatus()
                    } label: {
                        if isLoadingStatus {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(isLoadingStatus || !isOnline)
                    .accessibilityLabel("Refresh sync status")

                    Button("Done") {
                        onDismiss()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .keyboardShortcut(.escape, modifiers: [])
                }

                Divider()

                // Metadata rows
                VStack(alignment: .leading, spacing: 8) {
                    if let branch {
                        metaRow("Branch", value: branch, monospaced: true)
                    }
                    if let upstream = syncStatus?.upstreamRef, !upstream.isEmpty {
                        metaRow("Upstream", value: upstream, monospaced: true)
                    }
                    metaRow(
                        "Last sync",
                        value: NativeVaultSyncFormatter.formatRelativeSyncTime(epochMs: syncStatus?.lastSyncAt)
                    )
                    metaRow(
                        "Ahead / behind",
                        value: NativeVaultSyncFormatter.formatAheadBehind(
                            ahead: syncStatus?.ahead ?? 0,
                            behind: syncStatus?.behind ?? 0
                        ) ?? "Clean (in sync)"
                    )
                    if let dirty = syncStatus?.dirtyCount, dirty > 0 {
                        metaRow("Local changes", value: "\(dirty) uncommitted")
                    }
                }
                .padding(12)
                .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(NotesPlatformColor.border, lineWidth: 0.75)
                )

                if let err = actionError ?? syncStatus?.lastError, !err.isEmpty {
                    SharedNotesBannerCard(
                        icon: "exclamationmark.triangle.fill",
                        tint: NotesPlatformColor.danger,
                        message: err,
                        identifier: "\(prefix).gitSyncErrorBanner"
                    )
                }

                // Conflict alert & Full Web Resolver handoff
                if syncStatus?.hasConflicts == true {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(NotesPlatformColor.danger)
                            Text("Merge conflict paused sync")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NotesPlatformColor.danger)
                        }
                        if !conflictFiles.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(conflictFiles.prefix(8)) { file in
                                    HStack(spacing: 6) {
                                        Text(file.path)
                                            .font(.caption.monospaced())
                                            .foregroundStyle(NotesPlatformColor.text)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer()
                                        Text("\(file.localStatus.rawValue)/\(file.remoteStatus.rawValue)")
                                            .font(.caption2)
                                            .foregroundStyle(NotesPlatformColor.textDim)
                                    }
                                }
                            }
                        }
                        Button {
                            onDismiss()
                            onOpenFullWebConflicts()
                        } label: {
                            Label("Resolve Conflicts in Full Web", systemImage: "safari")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 28 : 40)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NotesPlatformColor.danger)
                        .accessibilityIdentifier("\(prefix).resolveConflictsFullWebButton")
                    }
                    .padding(12)
                    .background(NotesPlatformColor.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(NotesPlatformColor.danger.opacity(0.30), lineWidth: 1)
                    )
                }

                // Primary action buttons
                HStack(spacing: 10) {
                    Button {
                        guard canSync else { return }
                        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                        onSyncNow()
                    } label: {
                        HStack(spacing: 6) {
                            if isSyncing || syncStatus?.state == .syncing {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.triangle.2.circlepath")
                            }
                            Text(isSyncing || syncStatus?.state == .syncing ? "Syncing…" : "Sync Now")
                                .font(.subheadline.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 28 : 40)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NotesPlatformColor.accent)
                    .disabled(!canSync)
                    .accessibilityIdentifier("\(prefix).gitSyncNowButton")

                    if syncStatus?.state != .noRemote && syncStatus?.hasRemote != false {
                        let isPaused = syncStatus?.isEffectivelyPaused == true
                        Button {
                            guard !isUpdatingPause, isOnline, !isLocked else { return }
                            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                            onTogglePause()
                        } label: {
                            HStack(spacing: 5) {
                                if isUpdatingPause {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                }
                                Text(isPaused ? "Resume" : "Pause")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 28 : 40)
                        }
                        .buttonStyle(.bordered)
                        .disabled(isUpdatingPause || !isOnline || isLocked)
                        .accessibilityIdentifier("\(prefix).gitSyncPauseToggleButton")
                    }
                }
            }
            .padding(16)
            .frame(minWidth: NotesPlatform.isMac ? 340 : nil)
            .background(NotesPlatformColor.elevated)
            .accessibilityIdentifier("\(prefix).gitSyncDetailSheet")
        }
    }

    private func metaRow(_ label: String, value: String, monospaced: Bool = false) -> some View {
        HStack {
            Text(label)
                .font(.caption)
                .foregroundStyle(NotesPlatformColor.textDim)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? .caption.monospaced().weight(.medium) : .caption.weight(.medium))
                .foregroundStyle(NotesPlatformColor.text)
                .lineLimit(1)
                .truncationMode(.middle)
        }
    }

    private func colorForTone(_ tone: NativeVaultSyncBadgeTone) -> Color {
        switch tone {
        case .ok: return NotesPlatformColor.ok
        case .info: return NotesPlatformColor.accent
        case .warn: return NotesPlatformColor.warn
        case .danger: return NotesPlatformColor.danger
        case .muted: return NotesPlatformColor.textDim
        }
    }
}
