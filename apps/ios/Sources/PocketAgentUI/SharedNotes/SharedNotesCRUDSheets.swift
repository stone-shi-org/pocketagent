import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Notes CRUD Bar, Filter Toggle, Undo Toast, Remote SSE Banner & Sheets (PA-456)

/// Shared filter toggle (`All` / `Starred` / `Pinned`) + quick CRUD action buttons
/// (`New Note`, `New Folder`, `Trash`) + compact live-SSE status dot rendered in the
/// browser tree sidebar across iOS/iPadOS and macOS.
public struct SharedNotesBrowserActionBar: View {
    public let selectedFilter: NativeVaultTreeFilter
    public let starredCount: Int
    public let pinnedCount: Int
    public let sseState: NativeVaultSSEState
    public let isOfflineMode: Bool
    public let isMutating: Bool
    public let isLocked: Bool
    public let onSelectFilter: (NativeVaultTreeFilter) -> Void
    public let onNewNote: () -> Void
    public let onNewFolder: () -> Void
    public let onOpenTrash: () -> Void

    public init(
        selectedFilter: NativeVaultTreeFilter,
        starredCount: Int,
        pinnedCount: Int,
        sseState: NativeVaultSSEState,
        isOfflineMode: Bool,
        isMutating: Bool,
        isLocked: Bool,
        onSelectFilter: @escaping (NativeVaultTreeFilter) -> Void,
        onNewNote: @escaping () -> Void,
        onNewFolder: @escaping () -> Void,
        onOpenTrash: @escaping () -> Void
    ) {
        self.selectedFilter = selectedFilter
        self.starredCount = starredCount
        self.pinnedCount = pinnedCount
        self.sseState = sseState
        self.isOfflineMode = isOfflineMode
        self.isMutating = isMutating
        self.isLocked = isLocked
        self.onSelectFilter = onSelectFilter
        self.onNewNote = onNewNote
        self.onNewFolder = onNewFolder
        self.onOpenTrash = onOpenTrash
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let minTap: CGFloat = NotesPlatform.isMac ? 26 : 44

        VStack(spacing: NotesPlatform.isMac ? 6 : 6) {
            // Virtual All / Starred / Pinned filter strip
            HStack(spacing: 4) {
                filterPill(.all, count: nil, prefix: prefix)
                filterPill(.starred, count: starredCount, prefix: prefix)
                filterPill(.pinned, count: pinnedCount, prefix: prefix)
            }

            // New Note / New Folder / Trash + Live SSE badge
            HStack(spacing: 6) {
                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onNewNote()
                } label: {
                    Label("Note", systemImage: "doc.badge.plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)
                        .padding(.horizontal, NotesPlatform.isMac ? 8 : 10)
                        .frame(minHeight: minTap)
                        .background(NotesPlatformColor.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isLocked || isOfflineMode || isMutating)
                .help("New Markdown Note")
                .accessibilityIdentifier("\(prefix).newNoteButton")

                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onNewFolder()
                } label: {
                    Label("Folder", systemImage: "folder.badge.plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.text)
                        .padding(.horizontal, NotesPlatform.isMac ? 8 : 10)
                        .frame(minHeight: minTap)
                        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(NotesPlatformColor.border, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(isLocked || isOfflineMode || isMutating)
                .help("New Folder")
                .accessibilityIdentifier("\(prefix).newFolderButton")

                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onOpenTrash()
                } label: {
                    Image(systemName: "trash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTap, minHeight: minTap)
                        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(NotesPlatformColor.border, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(isLocked || isOfflineMode)
                .help("Open Vault Trash")
                .accessibilityLabel("Vault Trash")
                .accessibilityIdentifier("\(prefix).trashButton")

                Spacer(minLength: 2)

                sseIndicator
            }
        }
    }

    private func filterPill(_ filter: NativeVaultTreeFilter, count: Int?, prefix: String) -> some View {
        let isSelected = selectedFilter == filter
        let minTap: CGFloat = NotesPlatform.isMac ? 24 : 44
        let badge = (count ?? 0) > 0 ? " \(count!)" : ""
        return Button {
            guard !isLocked else { return }
            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
            onSelectFilter(filter)
        } label: {
            HStack(spacing: 3) {
                Image(systemName: filter.systemImage)
                    .font(.caption2.weight(.semibold))
                Text("\(filter.label)\(badge)")
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.text)
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: minTap)
            .background(
                isSelected ? NotesPlatformColor.accent : NotesPlatformColor.background,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isSelected ? Color.clear : NotesPlatformColor.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("\(prefix).filter.\(filter.rawValue)")
    }

    @ViewBuilder
    private var sseIndicator: some View {
        switch sseState {
        case .connected:
            HStack(spacing: 4) {
                Circle().fill(NotesPlatformColor.ok).frame(width: 6, height: 6)
                Text("Live")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .help("Live reload connected")
            .accessibilityLabel("Live reload connected")
        case .connecting, .reconnecting:
            HStack(spacing: 4) {
                Circle().fill(NotesPlatformColor.warn).frame(width: 6, height: 6)
                Text("Sync…")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .help("Reconnecting live reload")
        case .disconnected:
            EmptyView()
        }
    }
}

/// 1-tap Undo toast banner shown after renaming or moving a file/folder.
public struct SharedNotesUndoToastBar: View {
    public let toast: NativeVaultUndoToast
    public let isBusy: Bool
    public let isLocked: Bool
    public let onUndo: () -> Void
    public let onDismiss: () -> Void

    public init(
        toast: NativeVaultUndoToast,
        isBusy: Bool,
        isLocked: Bool,
        onUndo: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.toast = toast
        self.isBusy = isBusy
        self.isLocked = isLocked
        self.onUndo = onUndo
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        HStack(spacing: 8) {
            Image(systemName: "arrow.uturn.backward.circle.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.accent)

            Text(toast.summary)
                .font(.caption.weight(.medium))
                .foregroundStyle(NotesPlatformColor.text)
                .lineLimit(2)

            Spacer(minLength: 4)

            Button {
                guard !isLocked, !isBusy else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                onUndo()
            } label: {
                if isBusy {
                    ProgressView().controlSize(.mini)
                } else {
                    Text("Undo")
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.mini)
            .tint(NotesPlatformColor.accent)
            .disabled(isLocked || isBusy)
            .accessibilityIdentifier("\(prefix).undoRenameButton")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss undo toast")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NotesPlatformColor.accent.opacity(0.10))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("\(prefix).undoToastBanner")
    }
}

/// Non-destructive banner rendered inside Quick Editor when SSE detects a remote edit
/// while the user has unsaved local edits ("Updated remotely — Reload / Compare").
public struct SharedNotesRemoteUpdateBanner: View {
    public let notice: NativeRemoteNoteUpdateNotice
    public let isLoadingCompare: Bool
    public let isLocked: Bool
    public let onReload: () -> Void
    public let onCompare: () -> Void
    public let onDismiss: () -> Void

    public init(
        notice: NativeRemoteNoteUpdateNotice,
        isLoadingCompare: Bool,
        isLocked: Bool,
        onReload: @escaping () -> Void,
        onCompare: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.notice = notice
        self.isLoadingCompare = isLoadingCompare
        self.isLocked = isLocked
        self.onReload = onReload
        self.onCompare = onCompare
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        HStack(spacing: 8) {
            Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.warn)

            Text("Updated remotely by \(notice.actorLabel) — Reload or Compare")
                .font(.caption.weight(.medium))
                .foregroundStyle(NotesPlatformColor.text)
                .lineLimit(2)

            Spacer(minLength: 4)

            Button("Reload") {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                onReload()
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .disabled(isLocked || isLoadingCompare)
            .accessibilityIdentifier("\(prefix).remoteUpdateReloadButton")

            Button {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                onCompare()
            } label: {
                if isLoadingCompare {
                    ProgressView().controlSize(.mini)
                } else {
                    Text("Compare")
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.mini)
            .tint(NotesPlatformColor.warn)
            .disabled(isLocked || isLoadingCompare)
            .accessibilityIdentifier("\(prefix).remoteUpdateCompareButton")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss remote update banner")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(NotesPlatformColor.warn.opacity(0.14))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("\(prefix).remoteUpdateBanner")
    }
}

/// Shared context menu builder for vault folders and files across iOS/iPadOS and macOS.
@MainActor
public enum SharedNotesContextMenus {
    @ViewBuilder
    public static func folderMenu(
        node: NativeVaultTreeNode,
        isOfflineMode: Bool,
        onNewNoteInFolder: @escaping @MainActor (String) -> Void,
        onNewSubfolder: @escaping @MainActor (String) -> Void,
        onRenameFolder: @escaping @MainActor (NativeVaultTreeNode) -> Void,
        onDeleteFolder: @escaping @MainActor (NativeVaultTreeNode) -> Void
    ) -> some View {
        if !isOfflineMode {
            Button {
                onNewNoteInFolder(node.path)
            } label: {
                Label("New Note Here", systemImage: "doc.badge.plus")
            }

            Button {
                onNewSubfolder(node.path)
            } label: {
                Label("New Subfolder", systemImage: "folder.badge.plus")
            }

            Divider()

            Button {
                onRenameFolder(node)
            } label: {
                Label("Rename / Move…", systemImage: "pencil")
            }

            Button(role: .destructive) {
                onDeleteFolder(node)
            } label: {
                Label("Move to Trash", systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    public static func fileMenu(
        node: NativeVaultTreeNode,
        isOfflineMode: Bool,
        onOpenNative: @escaping @MainActor (String) -> Void,
        onTogglePin: @escaping @MainActor (String) -> Void,
        onToggleStar: @escaping @MainActor (String) -> Void,
        onRenameFile: @escaping @MainActor (NativeVaultTreeNode) -> Void,
        onDeleteFile: @escaping @MainActor (NativeVaultTreeNode) -> Void,
        onOpenFullWeb: @escaping @MainActor (String) -> Void,
        onOpenInNewWindow: (@MainActor (String) -> Void)? = nil
    ) -> some View {
        let prefersWeb = NativeNotesPathPolicy.prefersFullWebEditor(node.path)
        let isPinned = node.entry?.pinned == true
        let isStarred = node.entry?.starred == true

        if !prefersWeb {
            Button {
                onOpenNative(node.path)
            } label: {
                Label("Open in Native Reader", systemImage: "doc.text")
            }
        }

        if !isOfflineMode {
            Divider()

            Button {
                onTogglePin(node.path)
            } label: {
                Label(isPinned ? "Unpin Note" : "Pin Note", systemImage: isPinned ? "pin.slash" : "pin")
            }

            Button {
                onToggleStar(node.path)
            } label: {
                Label(isStarred ? "Unstar Note" : "Star Note", systemImage: isStarred ? "star.slash" : "star")
            }

            Divider()

            Button {
                onRenameFile(node)
            } label: {
                Label("Rename / Move…", systemImage: "pencil")
            }

            Button(role: .destructive) {
                onDeleteFile(node)
            } label: {
                Label("Move to Trash", systemImage: "trash")
            }
        }

        Divider()

        Button {
            onOpenFullWeb(node.path)
        } label: {
            Label("Open in Full Web", systemImage: "safari")
        }

        if let onOpenInNewWindow {
            Button {
                onOpenInNewWindow(node.path)
            } label: {
                Label("Open in New Window", systemImage: "rectangle.badge.plus")
            }
        }
    }
}

// MARK: - Create Note / Create Folder Sheet

public enum SharedNotesCreateKind: Equatable, Sendable {
    case note
    case folder
}

public struct SharedNotesCreateEntryRequest: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let kind: SharedNotesCreateKind
    public let parentFolder: String?

    public init(kind: SharedNotesCreateKind, parentFolder: String? = nil) {
        self.kind = kind
        self.parentFolder = parentFolder
    }
}

public struct SharedNotesCreateEntrySheet: View {
    public let request: SharedNotesCreateEntryRequest
    public let isLocked: Bool
    public let onClose: () -> Void
    public let onSubmit: @MainActor (_ rawName: String, _ parentFolder: String?) async -> Bool

    @State private var nameInput: String = ""
    @State private var isSubmitting: Bool = false
    @State private var submitError: String?

    public init(
        request: SharedNotesCreateEntryRequest,
        isLocked: Bool,
        onClose: @escaping () -> Void,
        onSubmit: @escaping @MainActor (_ rawName: String, _ parentFolder: String?) async -> Bool
    ) {
        self.request = request
        self.isLocked = isLocked
        self.onClose = onClose
        self.onSubmit = onSubmit
    }

    private var normalizedPreviewPath: String? {
        let trimmed = nameInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        switch request.kind {
        case .note:
            return NativeNotesPathPolicy.normalizeNewNotePath(trimmed, parentFolder: request.parentFolder)
        case .folder:
            return NativeNotesPathPolicy.normalizeNewFolderPath(trimmed, parentFolder: request.parentFolder)
        }
    }

    private var validationError: String? {
        let trimmed = nameInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if normalizedPreviewPath == nil {
            return "Protected or invalid path. Paths cannot contain '..', '.obsidian', '.git', '.annotations', or '.pocketagent-notes'."
        }
        return nil
    }

    public var body: some View {
        let title = request.kind == .note ? "New Note" : "New Folder"
        let placeholder = request.kind == .note ? "Meeting Notes (or folder/note.md)" : "Projects/2027"
        let prefix = NotesPlatform.accessibilityPrefix

        SharedNotesModalContainer(
            title: title,
            subtitle: request.parentFolder.map { "Inside \($0)/" } ?? "Vault root",
            idealMacSize: CGSize(width: 440, height: 240),
            onClose: onClose
        ) {
            VStack(alignment: .leading, spacing: 14) {
                if let parent = request.parentFolder, !parent.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "folder.fill")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.accent)
                        Text("Location: \(parent)/")
                            .font(.caption.monospaced())
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(request.kind == .note ? "Note name or path" : "Folder name or path")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)

                    TextField(placeholder, text: $nameInput)
                        .textFieldStyle(.roundedBorder)
                        .notesNoAutocapitalization()
                        .onSubmit { submit() }
                        .accessibilityIdentifier("\(prefix).createEntryField")
                }

                if let preview = normalizedPreviewPath {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.ok)
                        Text(preview)
                            .font(.caption.monospaced())
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                if let err = validationError ?? submitError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 4)

                HStack {
                    Spacer()
                    Button("Cancel", action: onClose)
                        .buttonStyle(.bordered)
                    Button {
                        submit()
                    } label: {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(request.kind == .note ? "Create Note" : "Create Folder")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NotesPlatformColor.accent)
                    .disabled(isLocked || isSubmitting || normalizedPreviewPath == nil)
                    .accessibilityIdentifier("\(prefix).createEntryConfirmButton")
                }
            }
            .padding(16)
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onClose() }
        }
    }

    private func submit() {
        guard !isLocked, !isSubmitting, normalizedPreviewPath != nil else { return }
        isSubmitting = true
        submitError = nil
        Task { @MainActor in
            let ok = await onSubmit(nameInput, request.parentFolder)
            isSubmitting = false
            if ok {
                onClose()
            } else {
                submitError = "Could not create \(request.kind == .note ? "note" : "folder"). Check if it already exists."
            }
        }
    }
}

// MARK: - Rename / Move Sheet with Wikilink-Rewrite Preview

public struct SharedNotesRenameRequest: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let fromPath: String
    public let isDir: Bool

    public init(fromPath: String, isDir: Bool) {
        self.fromPath = fromPath
        self.isDir = isDir
    }
}

public struct SharedNotesRenameMoveSheet: View {
    public let request: SharedNotesRenameRequest
    public let isLocked: Bool
    public let onClose: () -> Void
    public let onPreview: @MainActor (_ fromPath: String, _ toPath: String) async -> NativeRenamePreview?
    public let onConfirm: @MainActor (_ fromPath: String, _ toPath: String, _ updateLinks: Bool) async -> Bool

    @State private var targetInput: String
    @State private var updateLinks: Bool = true
    @State private var preview: NativeRenamePreview?
    @State private var isPreviewing: Bool = false
    @State private var isExecuting: Bool = false
    @State private var localError: String?

    public init(
        request: SharedNotesRenameRequest,
        isLocked: Bool,
        onClose: @escaping () -> Void,
        onPreview: @escaping @MainActor (_ fromPath: String, _ toPath: String) async -> NativeRenamePreview?,
        onConfirm: @escaping @MainActor (_ fromPath: String, _ toPath: String, _ updateLinks: Bool) async -> Bool
    ) {
        self.request = request
        self.isLocked = isLocked
        self.onClose = onClose
        self.onPreview = onPreview
        self.onConfirm = onConfirm
        self._targetInput = State(initialValue: request.fromPath)
    }

    private var validatedTargetPath: String? {
        NativeNotesPathPolicy.normalizeRenameTargetPath(
            fromPath: request.fromPath,
            targetInput: targetInput,
            isDir: request.isDir
        )
    }

    private var pathValidationError: String? {
        let trimmed = targetInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != request.fromPath else { return nil }
        if validatedTargetPath == nil {
            return "Invalid or protected target path (cannot use '..', '.obsidian', '.git', '.annotations', '.pocketagent-notes', or move a folder into itself)."
        }
        return nil
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        SharedNotesModalContainer(
            title: request.isDir ? "Rename / Move Folder" : "Rename / Move Note",
            subtitle: "From \(request.fromPath)",
            idealMacSize: CGSize(width: 540, height: 420),
            onClose: onClose
        ) {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("New path (edit name or folder prefix)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    TextField(request.fromPath, text: $targetInput)
                        .textFieldStyle(.roundedBorder)
                        .notesNoAutocapitalization()
                        .onChange(of: targetInput) { _, _ in
                            preview = nil
                            localError = nil
                        }
                        .accessibilityIdentifier("\(prefix).renameTargetField")
                }

                Toggle("Update inbound wikilinks & markdown links", isOn: $updateLinks)
                    .font(.subheadline)
                    .accessibilityIdentifier("\(prefix).renameUpdateLinksToggle")

                if let err = pathValidationError ?? localError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let preview {
                    previewSummaryCard(preview)
                }

                Spacer(minLength: 4)

                HStack(spacing: 10) {
                    Spacer()
                    Button("Cancel", action: onClose)
                        .buttonStyle(.bordered)

                    if preview == nil {
                        Button {
                            runPreview()
                        } label: {
                            if isPreviewing {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("Preview Links")
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NotesPlatformColor.accent)
                        .disabled(isLocked || isPreviewing || validatedTargetPath == nil)
                        .accessibilityIdentifier("\(prefix).renamePreviewButton")
                    } else {
                        Button {
                            runRename()
                        } label: {
                            if isExecuting {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("Rename / Move")
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NotesPlatformColor.accent)
                        .disabled(isLocked || isExecuting || validatedTargetPath == nil)
                        .accessibilityIdentifier("\(prefix).renameConfirmButton")
                    }
                }
            }
            .padding(16)
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onClose() }
        }
    }

    private func previewSummaryCard(_ preview: NativeRenamePreview) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: preview.affectedNoteCount > 0 ? "link.badge.plus" : "checkmark.circle.fill")
                    .foregroundStyle(preview.affectedNoteCount > 0 ? NotesPlatformColor.accent : NotesPlatformColor.ok)
                Text(
                    preview.affectedNoteCount == 0
                        ? "No other notes link to this item."
                        : "\(preview.affectedNoteCount) note\(preview.affectedNoteCount == 1 ? "" : "s") affected (\(preview.totalLinkUpdates) link rewrite\(preview.totalLinkUpdates == 1 ? "" : "s"))."
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.text)
            }

            if !preview.affectedNotes.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(preview.affectedNotes.prefix(12)) { note in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(note.path)
                                        .font(.caption2.monospaced().weight(.semibold))
                                        .foregroundStyle(NotesPlatformColor.text)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    Spacer()
                                    Text("\(note.linkCount) link\(note.linkCount == 1 ? "" : "s")")
                                        .font(.caption2)
                                        .foregroundStyle(NotesPlatformColor.textDim)
                                }
                                if let sample = note.samples.first {
                                    Text("L\(sample.line): \(sample.before) → \(sample.after)")
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(NotesPlatformColor.textDim)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            .padding(.vertical, 3)
                        }
                    }
                }
                .frame(maxHeight: 150)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(NotesPlatformColor.border, lineWidth: 1))
    }

    private func runPreview() {
        guard !isLocked, !isPreviewing, let toPath = validatedTargetPath else { return }
        isPreviewing = true
        localError = nil
        Task { @MainActor in
            let result = await onPreview(request.fromPath, toPath)
            isPreviewing = false
            if let result {
                preview = result
            } else {
                localError = "Could not preview rename. Check that the target path does not already exist."
            }
        }
    }

    private func runRename() {
        guard !isLocked, !isExecuting, let toPath = validatedTargetPath else { return }
        isExecuting = true
        localError = nil
        Task { @MainActor in
            let ok = await onConfirm(request.fromPath, toPath, updateLinks)
            isExecuting = false
            if ok {
                onClose()
            } else {
                localError = "Rename failed. Check for conflicts or refresh the vault."
            }
        }
    }
}

// MARK: - Trash Sheet (List, Restore with Overwrite Guard, Purge & Empty Trash)

public struct SharedNotesTrashSheet: View {
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    public let profile: ServerProfile
    public let isLocked: Bool
    public let onClose: () -> Void

    @State private var pendingOverwriteEntry: NativeTrashEntry?
    @State private var pendingPurgeEntry: NativeTrashEntry?
    @State private var confirmingEmptyTrash: Bool = false

    public init(
        notesStore: NativeNotesBrowserStore,
        profile: ServerProfile,
        isLocked: Bool,
        onClose: @escaping () -> Void
    ) {
        self.notesStore = notesStore
        self.profile = profile
        self.isLocked = isLocked
        self.onClose = onClose
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        SharedNotesModalContainer(
            title: "Vault Trash",
            subtitle: notesStore.activeVault?.name,
            idealMacSize: CGSize(width: 560, height: 440),
            onClose: onClose
        ) {
            VStack(spacing: 0) {
                if let err = notesStore.trashErrorMessage {
                    SharedNotesBannerCard(
                        icon: "exclamationmark.circle.fill",
                        tint: NotesPlatformColor.danger,
                        message: err,
                        identifier: "\(prefix).trashErrorBanner"
                    )
                    .padding(12)
                }

                if notesStore.isLoadingTrash && notesStore.trashEntries.isEmpty {
                    VStack(spacing: 8) {
                        ProgressView()
                        Text("Loading Trash…")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if notesStore.trashEntries.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "trash")
                            .font(.largeTitle)
                            .foregroundStyle(NotesPlatformColor.textDim)
                        Text("Trash is empty")
                            .font(.headline)
                            .foregroundStyle(NotesPlatformColor.text)
                        Text("Deleted notes and files appear here for recovery.")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(24)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 8) {
                            ForEach(notesStore.trashEntries) { entry in
                                trashRow(entry, prefix: prefix)
                            }
                        }
                        .padding(12)
                    }
                }

                if !notesStore.trashEntries.isEmpty {
                    Divider()
                    HStack {
                        Text("\(notesStore.trashEntries.count) item\(notesStore.trashEntries.count == 1 ? "" : "s")")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                        Spacer()
                        Button(role: .destructive) {
                            confirmingEmptyTrash = true
                        } label: {
                            Label("Empty Trash", systemImage: "trash.slash")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .disabled(isLocked || notesStore.isMutatingVault)
                        .accessibilityIdentifier("\(prefix).emptyTrashButton")
                    }
                    .padding(12)
                    .background(NotesPlatformColor.elevated)
                }
            }
        }
        .task {
            guard !isLocked else { return }
            await notesStore.loadTrash(profile: profile)
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onClose() }
        }
        .alert(
            "Overwrite Existing File?",
            isPresented: Binding(
                get: { pendingOverwriteEntry != nil && !isLocked },
                set: { if !$0 { pendingOverwriteEntry = nil } }
            )
        ) {
            Button("Overwrite & Restore", role: .destructive) {
                if let entry = pendingOverwriteEntry {
                    pendingOverwriteEntry = nil
                    Task { @MainActor in
                        _ = await notesStore.restoreTrashEntry(profile: profile, entry: entry, overwrite: true)
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                pendingOverwriteEntry = nil
            }
        } message: {
            Text("A file already exists at \"\(pendingOverwriteEntry?.relPath ?? "")\". Replace it with the trashed copy?")
        }
        .alert(
            "Permanently Delete Item?",
            isPresented: Binding(
                get: { pendingPurgeEntry != nil && !isLocked },
                set: { if !$0 { pendingPurgeEntry = nil } }
            )
        ) {
            Button("Purge Permanently", role: .destructive) {
                if let entry = pendingPurgeEntry {
                    pendingPurgeEntry = nil
                    Task { @MainActor in
                        _ = await notesStore.purgeTrashEntry(profile: profile, versionId: entry.versionId)
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                pendingPurgeEntry = nil
            }
        } message: {
            Text("Permanently purge \"\(pendingPurgeEntry?.relPath ?? "")\"? This cannot be undone.")
        }
        .alert(
            "Empty Vault Trash?",
            isPresented: Binding(
                get: { confirmingEmptyTrash && !isLocked },
                set: { confirmingEmptyTrash = $0 }
            )
        ) {
            Button("Empty Trash", role: .destructive) {
                confirmingEmptyTrash = false
                Task { @MainActor in
                    _ = await notesStore.emptyTrash(profile: profile)
                }
            }
            Button("Cancel", role: .cancel) {
                confirmingEmptyTrash = false
            }
        } message: {
            Text("Permanently purge all \(notesStore.trashEntries.count) item(s) in Trash? This cannot be undone.")
        }
    }

    private func trashRow(_ entry: NativeTrashEntry, prefix: String) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: NotesFileIcon.systemImage(for: entry.relPath))
                .foregroundStyle(NotesPlatformColor.textDim)
                .frame(width: 20)

            VStack(alignment: .leading, spacing: 2) {
                Text(entry.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(NotesPlatformColor.text)
                    .lineLimit(1)
                Text(entry.relPath)
                    .font(.caption2.monospaced())
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text("\(MacOfflineCachePolicy.formatBytes(entry.size)) · deleted by \(entry.actor)")
                    .font(.caption2)
                    .foregroundStyle(NotesPlatformColor.textDim)
            }

            Spacer(minLength: 4)

            Button("Restore") {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                Task { @MainActor in
                    let result = await notesStore.restoreTrashEntry(profile: profile, entry: entry, overwrite: false)
                    if case .failure(let err) = result {
                        if case .versionConflict = err {
                            pendingOverwriteEntry = entry
                        } else if case .serverError(let code, _) = err, code == 409 {
                            pendingOverwriteEntry = entry
                        }
                    }
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .tint(NotesPlatformColor.accent)
            .disabled(isLocked || notesStore.isMutatingVault)
            .accessibilityIdentifier("\(prefix).trashRestore.\(entry.versionId)")

            Button(role: .destructive) {
                pendingPurgeEntry = entry
            } label: {
                Image(systemName: "trash.slash")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isLocked || notesStore.isMutatingVault)
            .accessibilityLabel("Purge \(entry.name)")
            .accessibilityIdentifier("\(prefix).trashPurge.\(entry.versionId)")
        }
        .padding(10)
        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous)
                .stroke(NotesPlatformColor.border, lineWidth: 1)
        )
    }
}
