import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Notes Modal Container, Conflict Sheet & Inspector Chrome (PA-456)

/// Adaptive cross-platform modal sheet container (inline `NavigationStack` on iOS/iPadOS,
/// structured title header with Escape shortcut on macOS) used by SharedNotes CRUD and
/// inspector sheets.
public struct SharedNotesModalContainer<Content: View>: View {
    public let title: String
    public let subtitle: String?
    public let idealMacSize: CGSize
    public let onClose: () -> Void
    public let content: () -> Content

    public init(
        title: String,
        subtitle: String? = nil,
        idealMacSize: CGSize = CGSize(width: 520, height: 420),
        onClose: @escaping () -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.subtitle = subtitle
        self.idealMacSize = idealMacSize
        self.onClose = onClose
        self.content = content
    }

    public var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.headline)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button("Close", action: onClose)
                    .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(NotesPlatformColor.elevated)
            Divider()
            content()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(
            minWidth: min(idealMacSize.width, 420),
            idealWidth: idealMacSize.width,
            minHeight: min(idealMacSize.height, 260),
            idealHeight: idealMacSize.height
        )
        #else
        NavigationStack {
            content()
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Close", action: onClose)
                    }
                }
        }
        #endif
    }
}

/// Shared HTTP 409 conflict & remote-update comparison sheet rendered across iOS/iPadOS
/// and macOS whenever the quick-editor detects a stale `baseVersion` or a remote SSE edit
/// on a dirty draft.
public struct SharedNoteConflictComparisonSheet: View {
    public let title: String
    public let subtitle: String
    public let localDraft: String
    public let serverContent: String?
    public let serverLabel: String
    public let isReloading: Bool
    public let showOverwriteAction: Bool
    public let onClose: () -> Void
    public let onReloadServer: () -> Void
    public let onOverwriteWithMine: (() -> Void)?

    public init(
        title: String = "Resolve Version Conflict",
        subtitle: String = "This note was updated on the server while you were editing. Choose whether to reload the server's latest copy or explicitly overwrite it with your edits.",
        localDraft: String,
        serverContent: String?,
        serverLabel: String = "Latest Server Version",
        isReloading: Bool = false,
        showOverwriteAction: Bool = true,
        onClose: @escaping () -> Void,
        onReloadServer: @escaping () -> Void,
        onOverwriteWithMine: (() -> Void)? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self.localDraft = localDraft
        self.serverContent = serverContent
        self.serverLabel = serverLabel
        self.isReloading = isReloading
        self.showOverwriteAction = showOverwriteAction
        self.onClose = onClose
        self.onReloadServer = onReloadServer
        self.onOverwriteWithMine = onOverwriteWithMine
    }

    public init(
        conflict: NativeNoteEditorConflict,
        isReloading: Bool = false,
        onClose: @escaping () -> Void,
        onReloadServer: @escaping () -> Void,
        onOverwriteWithMine: @escaping () -> Void
    ) {
        let suffix = conflict.actorLabel.map { " (\($0))" } ?? ""
        self.init(
            localDraft: conflict.localDraft,
            serverContent: conflict.serverContent,
            serverLabel: "Latest Server Version\(suffix)",
            isReloading: isReloading,
            showOverwriteAction: true,
            onClose: onClose,
            onReloadServer: onReloadServer,
            onOverwriteWithMine: onOverwriteWithMine
        )
    }

    public var body: some View {
        SharedNotesModalContainer(
            title: title,
            subtitle: subtitle,
            idealMacSize: CGSize(width: 820, height: 540),
            onClose: onClose
        ) {
            #if os(macOS)
            VStack(alignment: .leading, spacing: 12) {
                HSplitView {
                    draftComparisonPane(
                        heading: "Your Local Draft",
                        tint: NotesPlatformColor.accent,
                        text: localDraft
                    )
                    .frame(minWidth: 260)

                    draftComparisonPane(
                        heading: serverLabel,
                        tint: NotesPlatformColor.warn,
                        text: serverContent ?? "(Unable to preview server content — click Reload Server to refresh)"
                    )
                    .frame(minWidth: 260)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                HStack(spacing: 10) {
                    Spacer()
                    actionButtons
                }
            }
            .padding(16)
            #else
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(NotesPlatformColor.textDim)

                    draftComparisonPane(
                        heading: "Your Local Draft",
                        tint: NotesPlatformColor.accent,
                        text: localDraft
                    )

                    draftComparisonPane(
                        heading: serverLabel,
                        tint: NotesPlatformColor.warn,
                        text: serverContent ?? "(Unable to preview server content — tap Reload Server to refresh)"
                    )

                    HStack(spacing: 10) {
                        actionButtons
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(NotesPlatformColor.elevated)
            #endif
        }
    }

    private func draftComparisonPane(heading: String, tint: Color, text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(heading)
                .font(.caption.weight(.bold))
                .foregroundStyle(tint)
            #if os(macOS)
            ScrollView {
                Text(text)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(NotesPlatformColor.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(10)
            }
            .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(NotesPlatformColor.border, lineWidth: 1))
            #else
            Text(text)
                .font(.caption.monospaced())
                .foregroundStyle(NotesPlatformColor.text)
                .textSelection(.enabled)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(NotesPlatformColor.border, lineWidth: 1))
            #endif
        }
    }

    @ViewBuilder
    private var actionButtons: some View {
        Button {
            onReloadServer()
        } label: {
            Label("Reload Server", systemImage: "arrow.clockwise")
                .frame(maxWidth: NotesPlatform.isMac ? nil : .infinity)
        }
        .buttonStyle(.bordered)
        .disabled(isReloading)

        if showOverwriteAction, let onOverwriteWithMine {
            Button(role: .destructive) {
                onOverwriteWithMine()
            } label: {
                Label("Overwrite with Mine", systemImage: "exclamationmark.triangle")
                    .frame(maxWidth: NotesPlatform.isMac ? nil : .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(NotesPlatformColor.warn)
            .disabled(isReloading)
        }
    }
}

/// Compact cross-platform note metadata inspector card for inspector panels and sheets.
public struct SharedNotesInspectorMetadataView: View {
    public let document: NativeNoteDocument

    public init(document: NativeNoteDocument) {
        self.document = document
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            metadataRow(label: "Path", value: document.path, monospaced: true)
            metadataRow(label: "Size", value: MacOfflineCachePolicy.formatBytes(document.size), monospaced: false)
            if !document.version.isEmpty {
                metadataRow(label: "Version", value: String(document.version.prefix(12)), monospaced: true)
            }
            if let actor = document.lastActor, !actor.isEmpty {
                metadataRow(label: "Last Editor", value: actor, monospaced: false)
            }
            if !document.frontmatter.tags.isEmpty {
                metadataRow(
                    label: "Tags",
                    value: document.frontmatter.tags.map { "#\($0)" }.joined(separator: ", "),
                    monospaced: false
                )
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous)
                .stroke(NotesPlatformColor.border, lineWidth: 1)
        )
    }

    private func metadataRow(label: String, value: String, monospaced: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.textDim)
                .frame(width: 78, alignment: .leading)
            Text(value)
                .font(monospaced ? .caption.monospaced() : .caption)
                .foregroundStyle(NotesPlatformColor.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
