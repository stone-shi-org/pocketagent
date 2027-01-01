import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - File Version History Sheet with Native Diff Compare & Explicit Restore (PA-459)

/// Lists file version snapshots from `GET .../doc-workspaces/:id/files/versions`,
/// compares any version via `GET .../versions/compare` inside the native diff viewer
/// (`NativeDiffViewerView` on iOS/iPadOS, `MacNativeDiffViewerView` on macOS), and
/// restores a version ONLY after an explicit confirmation alert (`POST .../versions/:id/restore`).
public struct SharedNotesVersionHistorySheet: View {
    @ObservedObject public var tier2Store: NativeNotesTier2Store
    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let notePath: String
    public let isLocked: Bool
    /// When `true`, Quick Edit currently holds unsaved in-memory edits for `notePath`.
    /// Restoring displays an explicit warning and requires confirming draft discard.
    public let hasUnsavedLocalDraft: Bool
    /// Platform-supplied native diff viewer (`NativeDiffViewerView` / `MacNativeDiffViewerView`).
    public let nativeDiffViewerBuilder: ((NativeDocVersionCompareSnapshot, @escaping () -> Void) -> AnyView)?
    public let onVersionRestored: (_ confirmedDiscardDraft: Bool) -> Void
    public let onDismiss: () -> Void

    @State private var pendingRestoreVersion: NativeDocFileVersion?
    @State private var showingCompareDiff = false

    public init(
        tier2Store: NativeNotesTier2Store,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        notePath: String,
        isLocked: Bool,
        hasUnsavedLocalDraft: Bool = false,
        nativeDiffViewerBuilder: ((NativeDocVersionCompareSnapshot, @escaping () -> Void) -> AnyView)? = nil,
        onVersionRestored: @escaping (_ confirmedDiscardDraft: Bool) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.tier2Store = tier2Store
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.notePath = notePath
        self.isLocked = isLocked
        self.hasUnsavedLocalDraft = hasUnsavedLocalDraft
        self.nativeDiffViewerBuilder = nativeDiffViewerBuilder
        self.onVersionRestored = onVersionRestored
        self.onDismiss = onDismiss
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 28 : 44 }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "clock.arrow.circlepath")
                    .foregroundStyle(NotesPlatformColor.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Version History")
                        .font(.headline)
                        .foregroundStyle(NotesPlatformColor.text)
                    Text(notePath)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(1)
                }
                Spacer()
                Button {
                    Task {
                        await tier2Store.loadFileVersions(
                            profile: profile,
                            vaultID: vaultID,
                            hostID: hostID,
                            path: notePath
                        )
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .disabled(tier2Store.isLoadingVersions || isLocked)

                Button {
                    tier2Store.clearVersionHistoryState()
                    onDismiss()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close version history")
            }

            if hasUnsavedLocalDraft {
                SharedNotesBannerCard(
                    icon: "exclamationmark.triangle.fill",
                    tint: NotesPlatformColor.warn,
                    message: "Quick Edit has unsaved changes. Restoring a version will discard your unsaved draft.",
                    identifier: "\(NotesPlatform.accessibilityPrefix).versions.unsavedDraftWarning"
                )
            }

            if let err = tier2Store.versionsError {
                SharedNotesBannerCard(
                    icon: "exclamationmark.circle.fill",
                    tint: NotesPlatformColor.danger,
                    message: err,
                    identifier: "\(NotesPlatform.accessibilityPrefix).versions.error"
                )
            } else if let status = tier2Store.versionStatusMessage {
                SharedNotesBannerCard(
                    icon: "checkmark.circle.fill",
                    tint: NotesPlatformColor.ok,
                    message: status,
                    identifier: "\(NotesPlatform.accessibilityPrefix).versions.status"
                )
            }

            if tier2Store.isLoadingVersions && tier2Store.fileVersions == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading version history…")
                        .font(.subheadline)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let snapshot = tier2Store.fileVersions {
                let visible = snapshot.versions.filter { !$0.tombstone }
                if visible.isEmpty {
                    Text("No saved versions recorded yet for this file.")
                        .font(.callout)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .padding(.vertical, 24)
                        .frame(maxWidth: .infinity, alignment: .center)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            ForEach(visible) { ver in
                                let isCurrent = snapshot.currentSha256 == ver.sha256
                                versionRow(ver, isCurrent: isCurrent)
                            }
                        }
                    }
                }
            } else {
                Spacer()
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 480 : nil, minHeight: NotesPlatform.isMac ? 400 : nil)
        .background(NotesPlatformColor.background)
        .task {
            if !isLocked {
                await tier2Store.loadFileVersions(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    path: notePath
                )
            }
        }
        .onDisappear {
            tier2Store.clearVersionHistoryState()
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                tier2Store.clearVersionHistoryState()
                showingCompareDiff = false
                onDismiss()
            }
        }
        .sheet(isPresented: Binding(
            get: { showingCompareDiff && !isLocked && tier2Store.activeVersionCompare != nil },
            set: { next in
                showingCompareDiff = next
                if !next { tier2Store.dismissActiveVersionCompare() }
            }
        )) {
            if let cmp = tier2Store.activeVersionCompare {
                if let builder = nativeDiffViewerBuilder {
                    builder(cmp) {
                        showingCompareDiff = false
                        tier2Store.dismissActiveVersionCompare()
                    }
                } else {
                    fallbackDiffView(compare: cmp)
                }
            }
        }
        .alert(
            hasUnsavedLocalDraft ? "Discard Unsaved Draft & Restore?" : "Restore Version?",
            isPresented: Binding(
                get: { pendingRestoreVersion != nil && !isLocked },
                set: { if !$0 { pendingRestoreVersion = nil } }
            ),
            presenting: pendingRestoreVersion
        ) { ver in
            let confirmedDiscard = hasUnsavedLocalDraft
            Button(confirmedDiscard ? "Discard Draft & Restore" : "Restore Version", role: .destructive) {
                Task {
                    let restored = await tier2Store.restoreVersion(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        versionID: ver.id,
                        target: "version",
                        explicitConfirmation: true
                    )
                    if restored != nil {
                        NotesPlatform.triggerHaptic(.success, isLocked: isLocked)
                        onVersionRestored(confirmedDiscard)
                        onDismiss()
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { ver in
            if hasUnsavedLocalDraft {
                Text("You have unsaved Quick Edit changes to \"\(NativeNotesPathPolicy.baseName(of: notePath))\". Restoring the snapshot from \(formatTimestamp(ver.createdAt)) will discard your unsaved draft. A new version entry will be saved so history is preserved.")
            } else {
                Text("Restore \"\(NativeNotesPathPolicy.baseName(of: notePath))\" to the snapshot from \(formatTimestamp(ver.createdAt))? A new version entry will be saved so history is preserved.")
            }
        }
        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).versionHistorySheet")
    }

    private func versionRow(_ ver: NativeDocFileVersion, isCurrent: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(formatTimestamp(ver.createdAt))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.text)
                if isCurrent {
                    Text("Current")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.ok)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NotesPlatformColor.ok.opacity(0.14), in: Capsule())
                }
                Spacer()
                Text(ByteCountFormatter.string(fromByteCount: Int64(ver.size), countStyle: .file))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NotesPlatformColor.textDim)
            }

            HStack(spacing: 6) {
                Text(ver.actor)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.accent)
                if !ver.summary.isEmpty {
                    Text("· \(ver.summary)")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(2)
                }
            }

            HStack(spacing: 8) {
                Button {
                    Task {
                        let cmp = await tier2Store.compareVersion(
                            profile: profile,
                            vaultID: vaultID,
                            hostID: hostID,
                            beforeVersionID: ver.id,
                            afterVersionID: ver.id
                        )
                        if cmp != nil && !isLocked {
                            showingCompareDiff = true
                        }
                    }
                } label: {
                    Label("Compare Diff", systemImage: "doc.text.magnifyingglass")
                        .font(.caption.weight(.semibold))
                        .frame(minHeight: minTouch)
                }
                .buttonStyle(.bordered)
                .disabled(tier2Store.isLoadingCompare || isLocked)
                .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).versions.compare.\(ver.id)")

                if !isCurrent {
                    Button {
                        pendingRestoreVersion = ver
                    } label: {
                        Label("Restore…", systemImage: "arrow.uturn.backward")
                            .font(.caption.weight(.semibold))
                            .frame(minHeight: minTouch)
                    }
                    .buttonStyle(.bordered)
                    .disabled(tier2Store.isRestoringVersion || isLocked)
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).versions.restore.\(ver.id)")
                }
                Spacer()
            }
        }
        .padding(10)
        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func fallbackDiffView(compare: NativeDocVersionCompareSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Diff · \(compare.relPath)")
                    .font(.headline)
                Spacer()
                Button("Done") {
                    showingCompareDiff = false
                    tier2Store.dismissActiveVersionCompare()
                }
            }
            Text(compare.summary)
                .font(.caption)
                .foregroundStyle(NotesPlatformColor.textDim)
            ScrollView([.vertical, .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(compare.diffLines.enumerated()), id: \.offset) { _, line in
                        let prefix = line.type == .add ? "+" : (line.type == .del ? "-" : " ")
                        let bg: Color = line.type == .add
                            ? Color.green.opacity(0.16)
                            : (line.type == .del ? Color.red.opacity(0.16) : Color.clear)
                        Text("\(prefix)\(line.text)")
                            .font(.system(size: 12, design: .monospaced))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(bg)
                    }
                }
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 540 : nil, minHeight: NotesPlatform.isMac ? 420 : nil)
    }

    private func formatTimestamp(_ ms: Int64) -> String {
        guard ms > 0 else { return "Unknown time" }
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        return date.formatted(date: .abbreviated, time: .shortened)
    }
}
