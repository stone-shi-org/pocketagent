#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Always-Visible Labelled Toolbar Attention Item (PA-433)

/// Labelled toolbar button shown strictly while an attention-worthy condition is active:
/// - Auto-approve / auto-approved edits (orange, text label; stays in toolbar until PA-436)
/// - Desktop control attached (orange, text label)
/// - Provider notices (orange, text label)
/// - Live microphone or active/paused meeting recording (red / orange, text label)
///
/// Uses system text styles and semantic AppKit colors so light, dark, Increase Contrast,
/// Reduce Transparency, and Reduce Motion all render cleanly.
struct MacToolbarAttentionButton: View {
    let item: MacToolbarAttentionItem
    let standingNotices: [NativeDisclosureItem]
    let isDisabled: Bool
    let onActivateAudio: () -> Void
    let onOpenInspectorInfo: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var showingNoticePopover = false

    private var tint: Color {
        switch item.tone {
        case .orange: return Color(nsColor: .systemOrange)
        case .red: return Color(nsColor: .systemRed)
        }
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        Button {
            guard !isDisabled else { return }
            if item.kind.isStandingNotice {
                showingNoticePopover.toggle()
            } else {
                onActivateAudio()
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: item.systemImage)
                    .font(.caption.weight(.semibold))
                Text(item.label)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(
                tint.opacity(isIncreaseContrast ? 0.20 : 0.12),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    tint.opacity(isIncreaseContrast ? 0.72 : 0.34),
                    lineWidth: isIncreaseContrast ? 1.25 : 0.75
                )
            )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .popover(isPresented: $showingNoticePopover, arrowEdge: .bottom) {
            MacToolbarDisclosuresPopover(
                primaryItem: item,
                allNotices: standingNotices,
                onOpenInspectorInfo: {
                    showingNoticePopover = false
                    onOpenInspectorInfo()
                }
            )
        }
        .onChange(of: isDisabled) { _, disabled in
            if disabled { showingNoticePopover = false }
        }
        .help(item.tooltip)
        .accessibilityLabel("\(item.label). \(item.detail)")
        .accessibilityIdentifier("macShell.attention.\(item.kind.rawValue)")
    }
}

/// Popover showing the full explanation for active standing notices when the user clicks
/// an orange toolbar notice button (Auto-approve, Edits auto-approved, Desktop control,
/// or Provider notice). Standing notices also live in the Inspector Info tab (PA-434).
struct MacToolbarDisclosuresPopover: View {
    let primaryItem: MacToolbarAttentionItem
    let allNotices: [NativeDisclosureItem]
    let onOpenInspectorInfo: () -> Void

    var body: some View {
        let notices = NativeDisclosureBuilder.sort(allNotices)
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(notices.count > 1 ? "Active Notices (\(notices.count))" : "Active Notice")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Open Info") {
                    onOpenInspectorInfo()
                }
                .buttonStyle(.link)
                .font(.caption)
                .accessibilityIdentifier("macShell.disclosuresPopover.openInfo")
            }

            if notices.isEmpty {
                noticeRow(
                    icon: primaryItem.systemImage,
                    label: primaryItem.label,
                    detail: primaryItem.detail,
                    tint: primaryItem.tone == .red ? Color(nsColor: .systemRed) : Color(nsColor: .systemOrange)
                )
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(notices) { notice in
                        noticeRow(
                            icon: notice.icon.sfSymbolName,
                            label: notice.label,
                            detail: notice.detail,
                            tint: notice.variant == .info ? .secondary : Color(nsColor: .systemOrange)
                        )
                    }
                }
            }
        }
        .padding(12)
        .frame(width: 340, alignment: .leading)
        .accessibilityIdentifier("macShell.disclosuresPopover")
    }

    private func noticeRow(icon: String, label: String, detail: String, tint: Color) -> some View {
        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1, style: .continuous)
                .fill(tint)
                .frame(width: 2.5)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: icon)
                        .font(.caption)
                        .foregroundStyle(tint)
                    Text(label)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(tint == .secondary ? .primary : tint)
                }
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - Single Status Line Above the Chat Message Box (PA-433)

/// One quiet line directly above the message composer, shown strictly while
/// disconnected/reconnecting, resuming, rate-limited, or displaying an error.
struct MacComposerStatusLineView: View {
    let status: MacComposerStatusLine
    let isSchedulingContinue: Bool
    let isDisabled: Bool
    let onScheduleContinue: () -> Void
    let onStop: (() -> Void)?
    let onOpenFullWeb: () -> Void
    let onDismissDictationError: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private var tint: Color {
        switch status.tone {
        case .orange: return Color(nsColor: .systemOrange)
        case .red: return Color(nsColor: .systemRed)
        case .secondary: return .secondary
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            if status.showProgress {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Image(systemName: status.systemImage)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tint)
            }

            Text(status.text)
                .font(.caption.weight(.medium))
                .foregroundStyle(status.tone == .secondary ? .secondary : .primary)
                .lineLimit(1)
                .truncationMode(.tail)
                .help(status.text)

            Spacer(minLength: 6)

            if status.showsScheduleContinue {
                if status.isContinueScheduled {
                    Label("Scheduled", systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                } else {
                    Button(isSchedulingContinue ? "Scheduling…" : "Continue after reset") {
                        onScheduleContinue()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(isDisabled || isSchedulingContinue)
                    .accessibilityIdentifier("macNativeChat.rateLimit.scheduleButton")
                }
            }

            if status.showsStopAction, let onStop {
                Button("Stop", role: .destructive, action: onStop)
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(isDisabled)
                    .accessibilityIdentifier("macNativeChat.statusLine.stopButton")
            }

            if status.showsDismissDictationError {
                Button("Dismiss", action: onDismissDictationError)
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("macNativeChat.statusLine.dismissButton")
            }

            if status.showsOpenFullWebAction {
                Button("Open Full Web", action: onOpenFullWeb)
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(isDisabled)
                    .accessibilityIdentifier("macNativeChat.statusLine.fullWebButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(tint.opacity(colorSchemeContrast == .increased ? 0.16 : 0.08))
        .overlay(alignment: .top) {
            Divider()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.composerStatusLine.\(status.id)")
    }
}

// MARK: - Agent Mode Picker Popover (Used by MacWorkspaceInspectorInfoView, PA-434)

struct MacAgentModePopover: View {
    let modes: [NativeAgentModeInfo]
    let currentModeID: String?
    let skipPermissionsEnabled: Bool
    let onPick: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Agent Mode")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)

            if skipPermissionsEnabled {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.caption)
                        .foregroundStyle(Color(nsColor: .systemOrange))
                        .padding(.top, 1)
                    Text(NativeDisclosureBuilder.skipPermissionsModeNote)
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .background(
                    Color(nsColor: .systemOrange).opacity(0.10),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(Color(nsColor: .systemOrange).opacity(0.30), lineWidth: 1)
                )
            }

            VStack(alignment: .leading, spacing: 2) {
                ForEach(modes) { mode in
                    let isCurrent = mode.id == currentModeID
                    Button {
                        onPick(mode.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(mode.name)
                                    .font(.callout.weight(isCurrent ? .semibold : .medium))
                                    .foregroundStyle(.primary)
                                if mode.isAutoApproving {
                                    Text("Auto-approves")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Color(nsColor: .systemOrange))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color(nsColor: .systemOrange).opacity(0.14), in: Capsule())
                                }
                                Spacer(minLength: 8)
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            if !mode.description.isEmpty {
                                Text(mode.description)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isCurrent ? Color.accentColor.opacity(0.10) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macNativeChat.modeOption.\(mode.id)")
                }
            }
        }
        .padding(10)
        .frame(width: 310)
    }
}

// MARK: - Host Directory Picker Sheet for Pocket Agent Document Workspaces (Used by Inspector Info Tab)

struct MacDocWorkspaceFolderPickerSheet: View {
    let isLocked: Bool
    let onBrowse: (String?) async throws -> NativeBrowseDirectoryResponse
    let onPick: (String, Bool) -> Void
    let onCancel: () -> Void

    @State private var current: NativeBrowseDirectoryResponse?
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var newFolderName = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("New Document Workspace Folder")
                        .font(.headline)
                    Text("Pick an existing directory on the host or create a new folder to attach to this Pocket Agent chat.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Cancel", action: onCancel)
                    .keyboardShortcut(.escape, modifiers: [])
            }

            if let errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(Color(nsColor: .systemRed))
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(Color(nsColor: .systemRed))
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .systemRed).opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
            }

            if isLoading && current == nil {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Loading directories…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 220, alignment: .center)
            } else if let current {
                HStack(spacing: 8) {
                    Button {
                        if let parent = current.parent {
                            Task { await loadDirectory(parent) }
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                    }
                    .disabled(current.parent == nil || isLoading || isLocked)
                    .help("Up one level")

                    Text(current.label)
                        .font(.callout.monospaced())
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(current.path)

                    Spacer()

                    Button("Use This Folder") {
                        onPick(current.path, false)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isLocked)
                }

                HStack(spacing: 8) {
                    TextField("New folder in \(current.label)", text: $newFolderName)
                        .textFieldStyle(.roundedBorder)
                        .disabled(isLocked)
                        .onSubmit {
                            submitNewFolder(in: current)
                        }
                    Button("Create & Attach") {
                        submitNewFolder(in: current)
                    }
                    .disabled(
                        isLocked
                            || newFolderName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || newFolderName.contains("/")
                            || newFolderName.contains("\\")
                    )
                }

                List(current.entries) { entry in
                    Button {
                        Task { await loadDirectory(entry.path) }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "folder")
                                .foregroundStyle(Color.accentColor)
                            Text(entry.name)
                                .font(.body)
                                .foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                }
                .listStyle(.inset)
                .frame(minHeight: 220)
            }
        }
        .padding(16)
        .frame(width: 500, height: 420)
        .task {
            await loadDirectory(nil)
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onCancel() }
        }
    }

    private func loadDirectory(_ path: String?) async {
        guard !isLocked else { return }
        isLoading = true
        errorMessage = nil
        do {
            current = try await onBrowse(path)
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func submitNewFolder(in dir: NativeBrowseDirectoryResponse) {
        let trimmed = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("/"), !trimmed.contains("\\"), !isLocked else { return }
        let base = dir.path.hasSuffix("/") ? String(dir.path.dropLast()) : dir.path
        let joined = base.isEmpty ? "/\(trimmed)" : "\(base)/\(trimmed)"
        onPick(joined, true)
    }
}
#endif
