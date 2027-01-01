import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Backlinks & Outgoing Links Panel (iOS / iPadOS / macOS, PA-458)

/// Compact trigger button showing Backlinks + Outgoing counts in the note reader header.
public struct SharedNotesBacklinksTriggerButton: View {
    public let linkedCount: Int
    public let unlinkedCount: Int
    public let outgoingCount: Int
    public let isLoading: Bool
    public let isActive: Bool
    public let isLocked: Bool
    public let action: () -> Void

    public init(
        linkedCount: Int,
        unlinkedCount: Int,
        outgoingCount: Int,
        isLoading: Bool = false,
        isActive: Bool = false,
        isLocked: Bool = false,
        action: @escaping () -> Void
    ) {
        self.linkedCount = linkedCount
        self.unlinkedCount = unlinkedCount
        self.outgoingCount = outgoingCount
        self.isLoading = isLoading
        self.isActive = isActive
        self.isLocked = isLocked
        self.action = action
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let total = linkedCount + unlinkedCount
        Button {
            guard !isLocked else { return }
            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
            action()
        } label: {
            HStack(spacing: 4) {
                if isLoading {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "link")
                        .font(.caption.weight(.semibold))
                }
                Text("Backlinks")
                    .font(.caption.weight(.semibold))
                if total > 0 || outgoingCount > 0 {
                    Text(outgoingCount > 0 ? "\(total)·\(outgoingCount)" : "\(total)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                            (isActive ? Color.white.opacity(0.22) : NotesPlatformColor.accent.opacity(0.14)),
                            in: Capsule()
                        )
                }
            }
            .foregroundStyle(isActive ? Color.white : NotesPlatformColor.accent)
            .padding(.horizontal, 9)
            .padding(.vertical, NotesPlatform.isMac ? 4 : 6)
            .frame(minHeight: NotesPlatform.isMac ? 26 : 36)
            .background(
                isActive ? NotesPlatformColor.accent : NotesPlatformColor.accent.opacity(0.10),
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .notesPointerCapsule()
        .disabled(isLocked)
        .help("Toggle Backlinks & Outgoing Links (⌘⇧B)")
        .accessibilityLabel("Backlinks: \(linkedCount) linked, \(unlinkedCount) unlinked, \(outgoingCount) outgoing")
        .accessibilityIdentifier("\(prefix).backlinksButton")
    }
}

/// Collapsible Backlinks side-panel / sheet displaying Linked mentions (with highlighted
/// line context), Unlinked mentions, and Outgoing links. Tapping any mention opens that
/// note and scrolls straight to the matching line.
public struct SharedNotesBacklinksPanel: View {
    public let backlinks: NativeNoteBacklinksSnapshot?
    public let localLinks: NativeNoteLocalLinksSnapshot?
    public let isLoading: Bool
    public let errorMessage: String?
    public let isLocked: Bool
    public let isSheet: Bool
    public let onSelectMention: (_ sourcePath: String, _ line: Int?) -> Void
    public let onRefresh: (() -> Void)?
    public let onClose: (() -> Void)?

    @State private var linkedExpanded: Bool = true
    @State private var unlinkedExpanded: Bool = false
    @State private var outgoingExpanded: Bool = false
    @State private var collapsedGroups: Set<String> = []

    public init(
        backlinks: NativeNoteBacklinksSnapshot?,
        localLinks: NativeNoteLocalLinksSnapshot?,
        isLoading: Bool,
        errorMessage: String?,
        isLocked: Bool,
        isSheet: Bool = false,
        onSelectMention: @escaping (_ sourcePath: String, _ line: Int?) -> Void,
        onRefresh: (() -> Void)? = nil,
        onClose: (() -> Void)? = nil
    ) {
        self.backlinks = backlinks
        self.localLinks = localLinks
        self.isLoading = isLoading
        self.errorMessage = errorMessage
        self.isLocked = isLocked
        self.isSheet = isSheet
        self.onSelectMention = onSelectMention
        self.onRefresh = onRefresh
        self.onClose = onClose
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if isLocked {
            Color.clear
        } else {
            VStack(spacing: 0) {
                headerBar
                Divider()
                summaryPillsBar
                Divider()
                contentBody
            }
            .background(NotesPlatformColor.elevated)
            .accessibilityIdentifier("\(prefix).backlinksPanel")
            .onChange(of: backlinks?.targetPath) { _, _ in
                collapsedGroups.removeAll()
                if let bl = backlinks, bl.linkedCount == 0 && bl.unlinkedCount > 0 {
                    unlinkedExpanded = true
                }
            }
        }
    }

    private var headerBar: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        return HStack(spacing: 8) {
            Image(systemName: "link")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.accent)
            Text("Backlinks")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.text)
            if isLoading {
                ProgressView().controlSize(.mini)
            }
            Spacer(minLength: 4)
            if let onRefresh {
                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onRefresh()
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: NotesPlatform.isMac ? 24 : 44, minHeight: NotesPlatform.isMac ? 24 : 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
                .accessibilityLabel("Refresh backlinks")
                .accessibilityIdentifier("\(prefix).backlinksRefreshButton")
            }
            if let onClose {
                Button {
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: NotesPlatform.isMac ? 24 : 44, minHeight: NotesPlatform.isMac ? 24 : 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close backlinks")
                .accessibilityIdentifier("\(prefix).backlinksCloseButton")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, NotesPlatform.isMac ? 8 : 4)
        .background(NotesPlatformColor.background)
    }

    private var summaryPillsBar: some View {
        let linked = backlinks?.linkedCount ?? 0
        let unlinked = backlinks?.unlinkedCount ?? 0
        let outgoing = localLinks?.outgoingCount ?? 0
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                countChip(label: "\(linked) linked", tint: NotesPlatformColor.accent)
                countChip(label: "\(unlinked) unlinked", tint: NotesPlatformColor.textDim)
                countChip(label: "\(outgoing) outgoing", tint: NotesPlatformColor.ok)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
        .background(NotesPlatformColor.elevated)
    }

    private func countChip(label: String, tint: Color) -> some View {
        Text(label)
            .font(.caption2.weight(.semibold).monospacedDigit())
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint.opacity(0.11), in: Capsule())
    }

    @ViewBuilder
    private var contentBody: some View {
        if let errorMessage, !errorMessage.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(NotesPlatformColor.danger)
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .multilineTextAlignment(.center)
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if backlinks == nil && isLoading {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading backlinks…")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let linkedGroups = backlinks?.linked ?? []
            let unlinkedGroups = backlinks?.unlinked ?? []
            let outgoingNodes = localLinks?.outgoing ?? []

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    // Linked mentions
                    sectionHeader(
                        title: "Linked mentions",
                        count: backlinks?.linkedCount ?? 0,
                        isExpanded: linkedExpanded,
                        identifier: "linkedSection"
                    ) {
                        withAnimation(.easeInOut(duration: 0.16)) { linkedExpanded.toggle() }
                    }

                    if linkedExpanded {
                        if linkedGroups.isEmpty {
                            emptyHint("No linked mentions point to this note yet.")
                        } else {
                            ForEach(linkedGroups) { group in
                                linkedFileGroupView(group)
                            }
                        }
                    }

                    Divider().padding(.vertical, 2)

                    // Unlinked mentions
                    sectionHeader(
                        title: "Unlinked mentions",
                        count: backlinks?.unlinkedCount ?? 0,
                        isExpanded: unlinkedExpanded,
                        identifier: "unlinkedSection"
                    ) {
                        withAnimation(.easeInOut(duration: 0.16)) { unlinkedExpanded.toggle() }
                    }

                    if unlinkedExpanded {
                        if unlinkedGroups.isEmpty {
                            emptyHint("No unlinked mentions found in this vault.")
                        } else {
                            ForEach(unlinkedGroups) { group in
                                unlinkedFileGroupView(group)
                            }
                        }
                    }

                    Divider().padding(.vertical, 2)

                    // Outgoing links
                    sectionHeader(
                        title: "Outgoing links",
                        count: outgoingNodes.count,
                        isExpanded: outgoingExpanded,
                        identifier: "outgoingSection"
                    ) {
                        withAnimation(.easeInOut(duration: 0.16)) { outgoingExpanded.toggle() }
                    }

                    if outgoingExpanded {
                        if outgoingNodes.isEmpty {
                            emptyHint("This note does not link to other vault notes yet.")
                        } else {
                            ForEach(outgoingNodes) { node in
                                outgoingLinkRow(node)
                            }
                        }
                    }
                }
                .padding(12)
            }
        }
    }

    private func sectionHeader(
        title: String,
        count: Int,
        isExpanded: Bool,
        identifier: String,
        onToggle: @escaping () -> Void
    ) -> some View {
        let prefix = NotesPlatform.accessibilityPrefix
        return Button {
            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
            onToggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .frame(width: 12)
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.text)
                Spacer()
                Text("\(count)")
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(NotesPlatformColor.background, in: Capsule())
            }
            .frame(minHeight: NotesPlatform.isMac ? 26 : 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("\(prefix).backlinks.\(identifier)")
    }

    private func linkedFileGroupView(_ group: NativeNoteBacklinkFileGroup) -> some View {
        let key = "linked:\(group.sourcePath)"
        let isCollapsed = collapsedGroups.contains(key)
        let folder = NativeNotesPathPolicy.parentDir(of: group.sourcePath)
        let prefix = NotesPlatform.accessibilityPrefix

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button {
                    toggleGroup(key)
                } label: {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(width: NotesPlatform.isMac ? 18 : 32, height: NotesPlatform.isMac ? 22 : 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isCollapsed ? "Expand \(group.sourceTitle)" : "Collapse \(group.sourceTitle)")

                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                    onSelectMention(group.sourcePath, group.matches.first?.line)
                } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(group.sourceTitle)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.text)
                            .lineLimit(1)
                        if !folder.isEmpty {
                            Text(folder)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NotesPlatformColor.textDim)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 24 : 40, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Text("\(group.matches.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NotesPlatformColor.textDim)
            }

            if !isCollapsed {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(group.matches) { match in
                        Button {
                            guard !isLocked else { return }
                            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                            onSelectMention(group.sourcePath, match.line)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 5) {
                                    Text("L\(match.line)")
                                        .font(.caption2.monospaced().weight(.semibold))
                                        .foregroundStyle(NotesPlatformColor.accent)
                                    if match.isEmbed {
                                        metaTag("embed")
                                    }
                                    if let heading = match.heading, !heading.isEmpty {
                                        metaTag("#\(heading)")
                                    }
                                    if let blockRef = match.blockRef, !blockRef.isEmpty {
                                        metaTag("#^\(blockRef)")
                                    }
                                    Spacer(minLength: 0)
                                }
                                Text(highlightedSnippet(match.context, start: match.matchStart, end: match.matchEnd))
                                    .font(.caption)
                                    .foregroundStyle(NotesPlatformColor.text)
                                    .multilineTextAlignment(.leading)
                                    .lineLimit(3)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
                            .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(NotesPlatformColor.border, lineWidth: 0.75)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("\(prefix).backlinkMatch.\(group.sourcePath).\(match.line)")
                    }
                }
                .padding(.leading, 14)
            }
        }
    }

    private func unlinkedFileGroupView(_ group: NativeNoteUnlinkedMentionFileGroup) -> some View {
        let key = "unlinked:\(group.sourcePath)"
        let isCollapsed = collapsedGroups.contains(key)
        let folder = NativeNotesPathPolicy.parentDir(of: group.sourcePath)
        let targetTitleLower = (backlinks?.targetTitle ?? "").lowercased()
        let prefix = NotesPlatform.accessibilityPrefix

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Button {
                    toggleGroup(key)
                } label: {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(width: NotesPlatform.isMac ? 18 : 32, height: NotesPlatform.isMac ? 22 : 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                    onSelectMention(group.sourcePath, group.matches.first?.line)
                } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(group.sourceTitle)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.text)
                            .lineLimit(1)
                        if !folder.isEmpty {
                            Text(folder)
                                .font(.caption2.monospaced())
                                .foregroundStyle(NotesPlatformColor.textDim)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 24 : 40, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Text("\(group.matches.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(NotesPlatformColor.textDim)
            }

            if !isCollapsed {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(group.matches) { match in
                        Button {
                            guard !isLocked else { return }
                            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                            onSelectMention(group.sourcePath, match.line)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 5) {
                                    Text("L\(match.line)")
                                        .font(.caption2.monospaced().weight(.semibold))
                                        .foregroundStyle(NotesPlatformColor.warn)
                                    if !match.matchedTerm.isEmpty && match.matchedTerm.lowercased() != targetTitleLower {
                                        metaTag("alias: \(match.matchedTerm)")
                                    }
                                    Spacer(minLength: 0)
                                }
                                Text(highlightedSnippet(match.context, start: match.matchStart, end: match.matchEnd))
                                    .font(.caption)
                                    .foregroundStyle(NotesPlatformColor.text)
                                    .multilineTextAlignment(.leading)
                                    .lineLimit(3)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
                            .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(NotesPlatformColor.border, lineWidth: 0.75)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("\(prefix).unlinkedMatch.\(group.sourcePath).\(match.line)")
                    }
                }
                .padding(.leading, 14)
            }
        }
    }

    private func outgoingLinkRow(_ node: NativeNoteLocalLinkNode) -> some View {
        let folder = NativeNotesPathPolicy.parentDir(of: node.path)
        return Button {
            guard !isLocked else { return }
            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
            onSelectMention(node.path, nil)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "arrow.up.right.square")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.accent)
                VStack(alignment: .leading, spacing: 1) {
                    Text(node.title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NotesPlatformColor.text)
                        .lineLimit(1)
                    if !folder.isEmpty {
                        Text(folder)
                            .font(.caption2.monospaced())
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer(minLength: 4)
                if node.count > 1 {
                    Text("×\(node.count)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
            .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(NotesPlatformColor.border, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
    }

    private func metaTag(_ text: String) -> some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(NotesPlatformColor.textDim)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(NotesPlatformColor.elevated, in: Capsule())
    }

    private func emptyHint(_ text: String) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(NotesPlatformColor.textDim)
            .padding(.vertical, 4)
            .padding(.horizontal, 6)
    }

    private func toggleGroup(_ key: String) {
        if collapsedGroups.contains(key) {
            collapsedGroups.remove(key)
        } else {
            collapsedGroups.insert(key)
        }
    }

    private func highlightedSnippet(_ context: String, start: Int, end: Int) -> AttributedString {
        let chars = Array(context)
        let safeStart = max(0, min(chars.count, start))
        let safeEnd = max(safeStart, min(chars.count, end))
        guard safeEnd > safeStart else {
            return AttributedString(context)
        }
        var out = AttributedString()
        if safeStart > 0 {
            out.append(AttributedString(String(chars[0..<safeStart])))
        }
        var matchAttr = AttributedString(String(chars[safeStart..<safeEnd]))
        matchAttr.backgroundColor = NotesPlatformColor.accent.opacity(0.22)
        matchAttr.foregroundColor = NotesPlatformColor.accent
        out.append(matchAttr)
        if safeEnd < chars.count {
            out.append(AttributedString(String(chars[safeEnd..<chars.count])))
        }
        return out
    }
}
