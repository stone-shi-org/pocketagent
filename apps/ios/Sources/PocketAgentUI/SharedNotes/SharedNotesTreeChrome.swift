import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Browser Tree Chrome (iOS / iPadOS / macOS, PA-456)

/// Shared instant search box rendered at the top of the Notes browser sidebar on both
/// iOS/iPadOS and macOS.
public struct SharedNotesSearchField: View {
    @Binding public var query: String
    public let placeholder: String
    public let isSearchingOnline: Bool

    public init(
        query: Binding<String>,
        placeholder: String = "Search notes & titles…",
        isSearchingOnline: Bool
    ) {
        self._query = query
        self.placeholder = placeholder
        self.isSearchingOnline = isSearchingOnline
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let radius: CGFloat = NotesPlatform.isMac ? 7 : 10
        HStack(spacing: NotesPlatform.isMac ? 6 : 8) {
            Image(systemName: "magnifyingglass")
                .font(NotesPlatform.isMac ? .caption : .footnote)
                .foregroundStyle(NotesPlatformColor.textDim)
            TextField(placeholder, text: $query)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .notesNoAutocapitalization()
                .accessibilityIdentifier("\(prefix).searchField")
            if isSearchingOnline {
                ProgressView().controlSize(.mini)
            } else if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(NotesPlatform.isMac ? .caption : .footnote)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, NotesPlatform.isMac ? 8 : 10)
        .padding(.vertical, NotesPlatform.isMac ? 6 : 8)
        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .stroke(NotesPlatformColor.border, lineWidth: 1)
        )
    }
}

/// Shared merged instant-local + online full-text search results list.
public struct SharedNotesSearchResultsList: View {
    public let query: String
    public let results: [NativeNoteSearchResult]
    public let activeDocumentPath: String?
    public let onSelectPath: (String) -> Void

    public init(
        query: String,
        results: [NativeNoteSearchResult],
        activeDocumentPath: String?,
        onSelectPath: @escaping (String) -> Void
    ) {
        self.query = query
        self.results = results
        self.activeDocumentPath = activeDocumentPath
        self.onSelectPath = onSelectPath
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let radius: CGFloat = NotesPlatform.isMac ? 6 : 9
        Group {
            if results.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                    Text("No notes match \"\(query)\"")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(18)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        ForEach(results) { hit in
                            let isSelected = activeDocumentPath == hit.path
                            Button {
                                onSelectPath(hit.path)
                            } label: {
                                VStack(alignment: .leading, spacing: NotesPlatform.isMac ? 2 : 3) {
                                    HStack(spacing: 6) {
                                        Image(systemName: NotesFileIcon.systemImage(for: hit.path))
                                            .font(.caption)
                                            .foregroundStyle(
                                                isSelected && NotesPlatform.isMac
                                                    ? Color.white
                                                    : NotesPlatformColor.accent
                                            )
                                        Text(hit.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(
                                                isSelected && NotesPlatform.isMac
                                                    ? Color.white
                                                    : NotesPlatformColor.text
                                            )
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    Text(hit.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(
                                            isSelected && NotesPlatform.isMac
                                                ? Color.white.opacity(0.85)
                                                : NotesPlatformColor.textDim
                                        )
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if !hit.snippet.isEmpty && hit.snippet != NativeNotesPathPolicy.parentDir(of: hit.path) {
                                        Text(hit.snippet)
                                            .font(.caption2)
                                            .foregroundStyle(
                                                isSelected && NotesPlatform.isMac
                                                    ? Color.white.opacity(0.80)
                                                    : NotesPlatformColor.textDim
                                            )
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.horizontal, NotesPlatform.isMac ? 8 : 10)
                                .padding(.vertical, NotesPlatform.isMac ? 6 : 7)
                                .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
                                .background(
                                    isSelected
                                        ? (NotesPlatform.isMac ? NotesPlatformColor.accent : NotesPlatformColor.accent.opacity(0.12))
                                        : NotesPlatformColor.background,
                                    in: RoundedRectangle(cornerRadius: radius, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("\(prefix).searchResult.\(hit.path)")
                        }
                    }
                    .padding(NotesPlatform.isMac ? 6 : 8)
                }
            }
        }
    }
}

/// Shared hierarchical folder/file vault tree list supporting persisted expand/collapse,
/// pin & star badges, dirty-draft indicators, ≥44 pt iOS touch targets, pull-to-refresh,
/// and cross-platform folder & file context menus.
public struct SharedNotesTreeListView<FolderMenu: View, FileMenu: View>: View {
    public let nodes: [NativeVaultTreeNode]
    public let expandedFolderPaths: Set<String>
    public let activeDocumentPath: String?
    public let dirtyDocumentPath: String?
    public let isLocked: Bool
    public let hasFolderContextMenu: Bool
    public let hasFileContextMenu: Bool
    public let onToggleFolder: (String) -> Void
    public let onSelectFile: (String) -> Void
    public let onRefresh: (@Sendable () async -> Void)?
    public let folderContextMenu: (NativeVaultTreeNode) -> FolderMenu
    public let fileContextMenu: (NativeVaultTreeNode) -> FileMenu

    public init(
        nodes: [NativeVaultTreeNode],
        expandedFolderPaths: Set<String>,
        activeDocumentPath: String?,
        dirtyDocumentPath: String? = nil,
        isLocked: Bool,
        hasFolderContextMenu: Bool = false,
        hasFileContextMenu: Bool = false,
        onToggleFolder: @escaping (String) -> Void,
        onSelectFile: @escaping (String) -> Void,
        onRefresh: (@Sendable () async -> Void)? = nil,
        @ViewBuilder folderContextMenu: @escaping (NativeVaultTreeNode) -> FolderMenu,
        @ViewBuilder fileContextMenu: @escaping (NativeVaultTreeNode) -> FileMenu
    ) {
        self.nodes = nodes
        self.expandedFolderPaths = expandedFolderPaths
        self.activeDocumentPath = activeDocumentPath
        self.dirtyDocumentPath = dirtyDocumentPath
        self.isLocked = isLocked
        self.hasFolderContextMenu = hasFolderContextMenu
        self.hasFileContextMenu = hasFileContextMenu
        self.onToggleFolder = onToggleFolder
        self.onSelectFile = onSelectFile
        self.onRefresh = onRefresh
        self.folderContextMenu = folderContextMenu
        self.fileContextMenu = fileContextMenu
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: NotesPlatform.isMac ? 1 : 2) {
                ForEach(nodes) { node in
                    treeNodeView(node, depth: 0)
                }
            }
            .padding(.vertical, NotesPlatform.isMac ? 6 : 8)
            .padding(.horizontal, NotesPlatform.isMac ? 6 : 8)
        }
        .notesRefreshable(onRefresh)
    }

    private func treeNodeView(_ node: NativeVaultTreeNode, depth: Int) -> AnyView {
        let prefix = NotesPlatform.accessibilityPrefix

        if node.isDir {
            let isExpanded = expandedFolderPaths.contains(node.path)
            let row = Button {
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                onToggleFolder(node.path)
            } label: {
                HStack(spacing: NotesPlatform.isMac ? 5 : 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(width: NotesPlatform.isMac ? 11 : 12)
                    Image(systemName: isExpanded ? "folder.fill" : "folder")
                        .font(NotesPlatform.isMac ? .caption : .footnote)
                        .foregroundStyle(NotesPlatformColor.accent)
                    Text(node.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(NotesPlatformColor.text)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text("\(node.children.count)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .padding(.leading, CGFloat(depth) * 14 + (NotesPlatform.isMac ? 6 : 8))
                .padding(.trailing, NotesPlatform.isMac ? 6 : 8)
                .padding(.vertical, NotesPlatform.isMac ? 5 : 7)
                .frame(minHeight: NotesPlatform.treeRowMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("\(prefix).folder.\(node.path)")

            return AnyView(
                VStack(alignment: .leading, spacing: NotesPlatform.isMac ? 1 : 2) {
                    if hasFolderContextMenu {
                        row.contextMenu { folderContextMenu(node) }
                    } else {
                        row
                    }

                    if isExpanded {
                        ForEach(node.children) { child in
                            treeNodeView(child, depth: depth + 1)
                        }
                    }
                }
            )
        }

        let isSelected = activeDocumentPath == node.path
        let prefersWeb = NativeNotesPathPolicy.prefersFullWebEditor(node.path)
        let isDirtyHere = dirtyDocumentPath == node.path
        let radius: CGFloat = NotesPlatform.isMac ? 6 : 9

        let fileButton = Button {
            onSelectFile(node.path)
        } label: {
            HStack(spacing: NotesPlatform.isMac ? 6 : 7) {
                Image(systemName: NotesFileIcon.systemImage(for: node.path))
                    .font(NotesPlatform.isMac ? .caption : .footnote)
                    .foregroundStyle(
                        isSelected
                            ? Color.white
                            : (prefersWeb ? NotesPlatformColor.warn : NotesPlatformColor.accent)
                    )
                    .frame(width: NotesPlatform.isMac ? 14 : 16)

                if node.entry?.pinned == true {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.accent)
                }

                if node.entry?.starred == true {
                    Image(systemName: "star.fill")
                        .font(.caption2)
                        .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.warn)
                }

                Text(NativeNotesPathPolicy.displayTitle(for: node.path))
                    .font(.subheadline.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if isDirtyHere {
                    Circle()
                        .fill(isSelected ? Color.white : NotesPlatformColor.warn)
                        .frame(width: 6, height: 6)
                } else if prefersWeb {
                    Text("Web")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isSelected ? Color.white.opacity(0.88) : NotesPlatformColor.textDim)
                }
            }
            .padding(.leading, CGFloat(depth) * 14 + (NotesPlatform.isMac ? 20 : 22))
            .padding(.trailing, NotesPlatform.isMac ? 8 : 10)
            .padding(.vertical, NotesPlatform.isMac ? 5 : 7)
            .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
            .background(
                isSelected ? NotesPlatformColor.accent : Color.clear,
                in: RoundedRectangle(cornerRadius: radius, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .notesPointerHighlight(cornerRadius: radius)
        .accessibilityIdentifier("\(prefix).file.\(node.path)")

        return AnyView(
            Group {
                if hasFileContextMenu {
                    fileButton.contextMenu { fileContextMenu(node) }
                } else {
                    fileButton
                }
            }
        )
    }
}

/// Shared empty-vault placeholder used when no files are found in the current vault/filter.
public struct SharedNotesEmptyVaultView: View {
    public let isOfflineMode: Bool
    public let title: String?
    public let message: String?
    public let openWebLabel: String
    public let onOpenFullWeb: () -> Void

    public init(
        isOfflineMode: Bool,
        title: String? = nil,
        message: String? = nil,
        openWebLabel: String = NotesPlatform.isMac ? "Open in Full Web" : "Open Full Editor in WebView",
        onOpenFullWeb: @escaping () -> Void
    ) {
        self.isOfflineMode = isOfflineMode
        self.title = title
        self.message = message
        self.openWebLabel = openWebLabel
        self.onOpenFullWeb = onOpenFullWeb
    }

    public var body: some View {
        VStack(spacing: NotesPlatform.isMac ? 8 : 10) {
            Image(systemName: isOfflineMode ? "wifi.slash" : "folder")
                .font(.system(size: NotesPlatform.isMac ? 28 : 32))
                .foregroundStyle(NotesPlatformColor.textDim)
            Text(title ?? (isOfflineMode ? "No cached notes offline" : "No notes found in this vault"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.text)
            if let message, !message.isEmpty {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .multilineTextAlignment(.center)
            }
            Button(openWebLabel, action: onOpenFullWeb)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .padding(NotesPlatform.isMac ? 20 : 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
