import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Files | Tags Switcher & Hierarchical Tags Tree (iOS / iPadOS / macOS, PA-458)

/// Segmented `Files | Tags` sidebar switcher shared across iOS, iPadOS, and macOS.
public struct SharedNotesSidebarModePicker: View {
    @Binding public var selection: NativeNotesSidebarMode
    public let tagCount: Int
    public let isLocked: Bool

    public init(
        selection: Binding<NativeNotesSidebarMode>,
        tagCount: Int = 0,
        isLocked: Bool = false
    ) {
        self._selection = selection
        self.tagCount = tagCount
        self.isLocked = isLocked
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        Picker("Sidebar View", selection: $selection) {
            Text("Files").tag(NativeNotesSidebarMode.files)
            Text(tagCount > 0 ? "Tags (\(tagCount))" : "Tags").tag(NativeNotesSidebarMode.tags)
        }
        .pickerStyle(.segmented)
        .disabled(isLocked)
        .accessibilityIdentifier("\(prefix).sidebarModePicker")
    }
}

/// Hierarchical nested `#area/subtopic` Tags tree view with count/A-Z sort, tag filter
/// search, and matching notes list when a tag is selected.
public struct SharedNotesTagsTreeView: View {
    public let nodes: [NativeTagTreeNode]
    public let totalTagCount: Int
    @Binding public var filterQuery: String
    public let sortMode: NativeTagSortMode
    public let selectedTag: String?
    public let matchingPaths: [String]
    public let activeDocumentPath: String?
    public let isLoadingTags: Bool
    public let isLoadingMatches: Bool
    public let errorMessage: String?
    public let isLocked: Bool
    public let onToggleSortMode: () -> Void
    public let onSelectTag: (String) -> Void
    public let onClearTag: () -> Void
    public let onOpenNotePath: (String) -> Void
    public let onRefresh: (@Sendable () async -> Void)?

    @State private var collapsedTags: Set<String> = []

    public init(
        nodes: [NativeTagTreeNode],
        totalTagCount: Int,
        filterQuery: Binding<String>,
        sortMode: NativeTagSortMode,
        selectedTag: String?,
        matchingPaths: [String],
        activeDocumentPath: String?,
        isLoadingTags: Bool,
        isLoadingMatches: Bool,
        errorMessage: String?,
        isLocked: Bool,
        onToggleSortMode: @escaping () -> Void,
        onSelectTag: @escaping (String) -> Void,
        onClearTag: @escaping () -> Void,
        onOpenNotePath: @escaping (String) -> Void,
        onRefresh: (@Sendable () async -> Void)? = nil
    ) {
        self.nodes = nodes
        self.totalTagCount = totalTagCount
        self._filterQuery = filterQuery
        self.sortMode = sortMode
        self.selectedTag = selectedTag
        self.matchingPaths = matchingPaths
        self.activeDocumentPath = activeDocumentPath
        self.isLoadingTags = isLoadingTags
        self.isLoadingMatches = isLoadingMatches
        self.errorMessage = errorMessage
        self.isLocked = isLocked
        self.onToggleSortMode = onToggleSortMode
        self.onSelectTag = onSelectTag
        self.onClearTag = onClearTag
        self.onOpenNotePath = onOpenNotePath
        self.onRefresh = onRefresh
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if isLocked {
            Color.clear
        } else {
            VStack(spacing: 0) {
                // Filter + Sort controls
                HStack(spacing: 6) {
                    SharedNotesSearchField(
                        query: $filterQuery,
                        placeholder: "Filter tags…",
                        isSearchingOnline: isLoadingTags
                    )

                    Button {
                        guard !isLocked else { return }
                        NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                        onToggleSortMode()
                    } label: {
                        Text(sortMode.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.accent)
                            .padding(.horizontal, 9)
                            .frame(minHeight: NotesPlatform.isMac ? 28 : 38)
                            .background(NotesPlatformColor.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(sortMode == .count ? "Sorted by count; click to sort A–Z" : "Sorted A–Z; click to sort by count")
                    .accessibilityIdentifier("\(prefix).tagsSortButton")
                }
                .padding(.horizontal, NotesPlatform.isMac ? 10 : 12)
                .padding(.bottom, 8)

                if let selectedTag {
                    activeTagFilterBar(selectedTag)
                }

                if let errorMessage, !errorMessage.isEmpty {
                    SharedNotesBannerCard(
                        icon: "exclamationmark.triangle.fill",
                        tint: NotesPlatformColor.danger,
                        message: errorMessage,
                        identifier: "\(prefix).tagsErrorBanner"
                    )
                    .padding(.horizontal, 10)
                    .padding(.bottom, 6)
                }

                Divider()

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: NotesPlatform.isMac ? 2 : 3) {
                        if let selectedTag {
                            matchingNotesSection(tag: selectedTag)
                            Divider().padding(.vertical, 6)
                        }

                        if isLoadingTags && totalTagCount == 0 {
                            VStack(spacing: 8) {
                                ProgressView()
                                Text("Loading tags…")
                                    .font(.caption)
                                    .foregroundStyle(NotesPlatformColor.textDim)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(20)
                        } else if nodes.isEmpty {
                            VStack(spacing: 8) {
                                Image(systemName: "number")
                                    .font(.title3)
                                    .foregroundStyle(NotesPlatformColor.textDim)
                                Text(totalTagCount == 0 ? "No tags in this vault yet." : "No matching tags.")
                                    .font(.caption)
                                    .foregroundStyle(NotesPlatformColor.textDim)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(20)
                        } else {
                            ForEach(nodes) { node in
                                tagNodeView(node, depth: 0)
                            }
                        }
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, NotesPlatform.isMac ? 6 : 8)
                }
                .notesRefreshable(onRefresh)
            }
            .accessibilityIdentifier("\(prefix).tagsTreeView")
        }
    }

    private func activeTagFilterBar(_ tag: String) -> some View {
        let prefix = NotesPlatform.accessibilityPrefix
        return HStack(spacing: 6) {
            Image(systemName: "tag.fill")
                .font(.caption2)
                .foregroundStyle(NotesPlatformColor.accent)
            Text("#\(tag)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.text)
                .lineLimit(1)
                .truncationMode(.middle)
            if isLoadingMatches {
                ProgressView().controlSize(.mini)
            } else {
                Text("(\(matchingPaths.count))")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            Spacer(minLength: 4)
            Button("Clear") {
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                onClearTag()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(NotesPlatformColor.accent)
            .buttonStyle(.plain)
            .accessibilityIdentifier("\(prefix).clearTagFilterButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(NotesPlatformColor.accent.opacity(0.10))
    }

    @ViewBuilder
    private func matchingNotesSection(tag: String) -> some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let radius: CGFloat = NotesPlatform.isMac ? 6 : 9
        VStack(alignment: .leading, spacing: 4) {
            Text("Notes tagged #\(tag)")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.textDim)
                .padding(.horizontal, 6)
                .padding(.top, 2)

            if isLoadingMatches && matchingPaths.isEmpty {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Finding matching notes…")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .padding(8)
            } else if matchingPaths.isEmpty {
                Text("No notes match #\(tag).")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .padding(8)
            } else {
                ForEach(matchingPaths, id: \.self) { path in
                    let isSelected = activeDocumentPath == path
                    let folder = NativeNotesPathPolicy.parentDir(of: path)
                    Button {
                        guard !isLocked else { return }
                        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                        onOpenNotePath(path)
                    } label: {
                        HStack(spacing: 7) {
                            Image(systemName: NotesFileIcon.systemImage(for: path))
                                .font(.caption)
                                .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.accent)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(NativeNotesPathPolicy.displayTitle(for: path))
                                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                                    .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.text)
                                    .lineLimit(1)
                                if !folder.isEmpty {
                                    Text(folder)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(isSelected ? Color.white.opacity(0.85) : NotesPlatformColor.textDim)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            Spacer(minLength: 4)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, NotesPlatform.isMac ? 5 : 7)
                        .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
                        .background(
                            isSelected ? NotesPlatformColor.accent : NotesPlatformColor.background,
                            in: RoundedRectangle(cornerRadius: radius, style: .continuous)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("\(prefix).tagMatch.\(path)")
                }
            }
        }
    }

    private func tagNodeView(_ node: NativeTagTreeNode, depth: Int) -> AnyView {
        let hasChildren = !node.children.isEmpty
        let isCollapsed = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && collapsedTags.contains(node.fullTag)
        let isActive = selectedTag == node.fullTag
        let radius: CGFloat = NotesPlatform.isMac ? 6 : 9
        let prefix = NotesPlatform.accessibilityPrefix

        return AnyView(
            VStack(alignment: .leading, spacing: NotesPlatform.isMac ? 1 : 2) {
                HStack(spacing: 4) {
                    if hasChildren {
                        Button {
                            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                            if collapsedTags.contains(node.fullTag) {
                                collapsedTags.remove(node.fullTag)
                            } else {
                                collapsedTags.insert(node.fullTag)
                            }
                        } label: {
                            Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(isActive ? Color.white : NotesPlatformColor.textDim)
                                .frame(width: NotesPlatform.isMac ? 16 : 28, height: NotesPlatform.treeRowMinHeight)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(isCollapsed ? "Expand #\(node.fullTag)" : "Collapse #\(node.fullTag)")
                    } else {
                        Spacer()
                            .frame(width: NotesPlatform.isMac ? 16 : 12)
                    }

                    Button {
                        guard !isLocked else { return }
                        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                        if isActive {
                            onClearTag()
                        } else {
                            onSelectTag(node.fullTag)
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Text("#\(depth == 0 ? node.fullTag : node.segment)")
                                .font(.subheadline.weight(isActive ? .semibold : .regular))
                                .foregroundStyle(isActive ? Color.white : NotesPlatformColor.text)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 4)
                            Text("\(node.count)")
                                .font(.caption2.monospacedDigit().weight(.medium))
                                .foregroundStyle(isActive ? Color.white.opacity(0.9) : NotesPlatformColor.textDim)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(
                                    isActive ? Color.white.opacity(0.20) : NotesPlatformColor.background,
                                    in: Capsule()
                                )
                        }
                        .padding(.trailing, 8)
                        .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("\(prefix).tag.\(node.fullTag)")
                }
                .padding(.leading, CGFloat(depth) * 14 + 4)
                .background(
                    isActive ? NotesPlatformColor.accent : Color.clear,
                    in: RoundedRectangle(cornerRadius: radius, style: .continuous)
                )

                if hasChildren && !isCollapsed {
                    ForEach(node.children) { child in
                        tagNodeView(child, depth: depth + 1)
                    }
                }
            }
        )
    }
}
