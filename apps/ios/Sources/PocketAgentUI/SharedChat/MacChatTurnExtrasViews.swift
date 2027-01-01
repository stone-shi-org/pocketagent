import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Per-Turn Changed Files & Undo Row (PA-441 Part 1)

/// Quiet collapsed single-line changed-files disclosure under a finished turn
/// (e.g. `"3 files changed, +24 -6"`), expanding to the clickable file list that
/// opens the selected file in the Inspector's Changes tab.
///
/// "Undo this turn" is displayed strictly where `NativeTurnUndoPolicy` allows
/// (Pocket Agent turns with server-reported `changedFiles` and a `turnId`),
/// guarded by explicit user confirmation + single-flight execution.
struct MacTurnChangedFilesRow: View {
    let turnGroupID: String
    let summary: NativeTurnChangedFilesSummary
    let isPlannerChat: Bool
    let isBusy: Bool
    let isLocked: Bool
    let isExpanded: Bool
    let inFlightUndoTurnID: String?
    let undoErrorMessage: String?
    let onToggleExpanded: () -> Void
    let onOpenFileInInspector: (NativeTurnChangedFileEntry) -> Void
    let onRequestUndo: (String, [NativeTurnChangedFileEntry]) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var showsUndoButton: Bool {
        NativeTurnUndoPolicy.canShowUndoButton(
            isPlannerChat: isPlannerChat,
            hasDocFiles: summary.hasDocWorkspaceFiles,
            turnID: summary.turnID,
            undone: summary.undone
        )
    }

    private var showsUndoneBadge: Bool {
        NativeTurnUndoPolicy.canShowUndoneBadge(
            isPlannerChat: isPlannerChat,
            hasDocFiles: summary.hasDocWorkspaceFiles,
            undone: summary.undone
        )
    }

    private var isUndoEnabled: Bool {
        NativeTurnUndoPolicy.isUndoActionEnabled(
            isPlannerChat: isPlannerChat,
            hasDocFiles: summary.hasDocWorkspaceFiles,
            turnID: summary.turnID,
            undone: summary.undone,
            isBusy: isBusy,
            isLocked: isLocked,
            inFlightTurnID: inFlightUndoTurnID
        )
    }

    private var isThisTurnUndoing: Bool {
        guard let turnID = summary.turnID, let active = inFlightUndoTurnID else { return false }
        return turnID == active
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Button(action: onToggleExpanded) {
                    HStack(spacing: 6) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 10, alignment: .center)

                        Text(summary.collapsedSummaryText)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .chatPlatformTouchTarget()
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(summary.accessibilitySummaryLabel(isExpanded: isExpanded))
                .accessibilityIdentifier("macNativeChat.changedFiles.toggle.\(turnGroupID)")

                if showsUndoneBadge {
                    Text("Undone")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("macNativeChat.changedFiles.undone.\(summary.turnID ?? turnGroupID)")
                } else if showsUndoButton, let turnID = summary.turnID {
                    Button {
                        guard isUndoEnabled else { return }
                        onRequestUndo(turnID, summary.files)
                    } label: {
                        HStack(spacing: 4) {
                            if isThisTurnUndoing {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.uturn.backward")
                                    .font(.caption2)
                            }
                            Text(isThisTurnUndoing ? "Undoing…" : "Undo this turn")
                                .font(.caption)
                        }
                        .foregroundStyle(isUndoEnabled ? Color.secondary : ChatPlatformColors.tertiaryLabel)
                        .chatPlatformTouchTarget()
                    }
                    .buttonStyle(.plain)
                    .disabled(!isUndoEnabled)
                    .help("Restore every workspace file touched by this turn to its state before the turn")
                    .accessibilityLabel("Undo this turn")
                    .accessibilityIdentifier("macNativeChat.changedFiles.undo.\(turnID)")
                }

                Spacer(minLength: 0)
            }
            .padding(.vertical, 2)

            if let undoErrorMessage, !undoErrorMessage.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemRed)
                    Text(undoErrorMessage)
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemRed)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.leading, 16)
                .accessibilityIdentifier("macNativeChat.changedFiles.undoError.\(summary.turnID ?? turnGroupID)")
            }

            if isExpanded {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle()
                        .fill(ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : 0.60))
                        .frame(width: 1.5)
                        .padding(.leading, 4)

                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(summary.files) { file in
                            changedFileRow(file)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.bottom, 2)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.changedFiles.\(turnGroupID)")
    }

    private func changedFileRow(_ file: NativeTurnChangedFileEntry) -> some View {
        Button {
            guard !isLocked else { return }
            onOpenFileInInspector(file)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(file.relPath)
                    .font(.caption.monospaced())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)

                if file.tombstone {
                    Text("(deleted)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else if file.inWorktree {
                    let branchSuffix = file.worktreeBranch.map { ": \($0)" } ?? ""
                    Text("(worktree\(branchSuffix))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                if let summaryText = file.summary, !summaryText.isEmpty, file.isFromDocWorkspace {
                    Text("— \(summaryText)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: 6)

                if let added = file.addedLines, added > 0 {
                    Text("+\(added)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ChatPlatformColors.systemGreen)
                }
                if let removed = file.removedLines, removed > 0 {
                    Text("-\(removed)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ChatPlatformColors.systemRed)
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .chatPlatformTouchTarget()
            .background(
                Color.primary.opacity(colorScheme == .dark ? 0.04 : 0.025),
                in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
            .overlay {
                if isIncreaseContrast {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .stroke(ChatPlatformColors.separator.opacity(0.65), lineWidth: 0.75)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isLocked)
        .help("Open \(file.relPath) in the Inspector's Changes tab")
        .accessibilityLabel("Open \(file.relPath) in Changes tab")
        .accessibilityIdentifier("macNativeChat.changedFile.\(file.relPath)")
    }
}

// MARK: - `@` Workspace File Mention Picker Popover (PA-441 Part 2)

/// Floating file list rendered directly above the composer when typing `@` (PA-441 Part 2).
/// Matches `MacSlashCommandPickerView` styling and keyboard/mouse behavior, reusing
/// `MacComposerKeyEventMonitor`'s IME-safe (`hasMarkedText()`) handling.
struct MacFileMentionPickerView: View {
    let files: [String]
    let selectedIndex: Int
    let isLoading: Bool
    var maxListHeight: CGFloat = 220
    let onSelectIndex: (Int) -> Void
    let onPickFile: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if isLoading && files.isEmpty {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Loading workspace files…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
            } else {
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(files.enumerated()), id: \.element) { index, filePath in
                                mentionRow(filePath, index: index, isSelected: index == selectedIndex)
                                    .id(filePath)
                            }
                        }
                        .padding(6)
                    }
                    .frame(maxHeight: maxListHeight)
                    .onChange(of: selectedIndex) { _, newIdx in
                        guard newIdx >= 0, newIdx < files.count else { return }
                        proxy.scrollTo(files[newIdx])
                    }
                }
            }
        }
        .background {
            if reduceTransparency {
                shape.fill(ChatPlatformColors.controlBackground)
            } else {
                shape.fill(.regularMaterial)
            }
        }
        .overlay(
            shape.stroke(
                ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : 0.60),
                lineWidth: isIncreaseContrast ? 1.25 : 0.75
            )
        )
        .shadow(
            color: .black.opacity(colorScheme == .dark ? 0.30 : 0.10),
            radius: 10,
            x: 0,
            y: 4
        )
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Workspace files")
        .accessibilityIdentifier("macNativeChat.mentionPicker")
    }

    private func mentionRow(
        _ filePath: String,
        index: Int,
        isSelected: Bool
    ) -> some View {
        Button {
            onPickFile(filePath)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "doc.text")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("@\(filePath)")
                    .font(.callout.monospaced())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .chatPlatformTouchTarget()
            .background(
                isSelected
                    ? Color.accentColor.opacity(colorScheme == .dark ? 0.22 : 0.14)
                    : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            if hovering {
                onSelectIndex(index)
            }
        }
        .accessibilityLabel("Mention file \(filePath)")
        .accessibilityIdentifier("macNativeChat.mentionOption.\(index)")
    }
}

// MARK: - Page Watch `page_delta` Quiet Collapsed Row (PA-441 Part 4)

/// Quiet collapsed disclosure row for `page_delta` Page Watch events, mirroring web
/// `PageDeltaCard` (`apps/web/src/components/Transcript.tsx`).
///
/// Security invariant: Page text, titles, URLs, tags, and transcripts are UNTRUSTED.
/// Every string is rendered strictly via `Text(verbatim:)` — zero Markdown parsing,
/// zero clickable links, zero HTML/WebView rendering.
struct MacPageDeltaRow: View {
    let item: NativeChatPageDeltaItem
    let isExpanded: Bool
    let onToggle: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button(action: onToggle) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 10, alignment: .center)

                    Text(verbatim: item.sourceLabel)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    Text(verbatim: item.tabLabel)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if let region = item.regionLabel, !region.isEmpty {
                        Text(verbatim: "· \(region)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    if let counts = item.countsSummary, !counts.isEmpty {
                        Text(verbatim: "· \(counts)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }

                    if !item.hostLabel.isEmpty {
                        Text(verbatim: "· \(item.hostLabel)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    Spacer(minLength: 4)
                }
                .padding(.vertical, 2)
                .chatPlatformTouchTarget()
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!item.hasExpandableBody)
            .accessibilityLabel(item.accessibilityLabel(isExpanded: isExpanded))
            .accessibilityIdentifier("macNativeChat.pageDelta.\(item.id)")

            if isExpanded && item.hasExpandableBody {
                HStack(alignment: .top, spacing: 10) {
                    Rectangle()
                        .fill(ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.90 : 0.65))
                        .frame(width: 1.5)
                        .padding(.leading, 4)

                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 4) {
                            if !item.url.isEmpty {
                                Text(verbatim: item.url)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }

                            ForEach(Array(item.added.enumerated()), id: \.offset) { _, block in
                                Text(verbatim: "+ [\(block.tag)] \(block.text)")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }

                            ForEach(Array(item.updated.enumerated()), id: \.offset) { _, block in
                                Text(verbatim: "~ [\(block.tag)] \(block.text)")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }

                            if !item.removedKeys.isEmpty && item.added.isEmpty && item.updated.isEmpty {
                                Text(verbatim: "Removed \(item.removedKeys.count) section\(item.removedKeys.count == 1 ? "" : "s")")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            if let transcript = item.text, !transcript.isEmpty {
                                Text(verbatim: transcript)
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 220)
                }
                .padding(.bottom, 2)
                .accessibilityIdentifier("macNativeChat.pageDeltaBody.\(item.id)")
            }
        }
    }
}
