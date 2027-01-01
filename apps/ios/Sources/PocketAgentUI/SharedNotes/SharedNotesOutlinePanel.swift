import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Outline / Table of Contents Panel (iOS / iPadOS / macOS, PA-457)

/// Compact trigger button showing Outline icon + heading count in the note reader header.
public struct SharedNotesOutlineTriggerButton: View {
    public let headingCount: Int
    public let isActive: Bool
    public let isLocked: Bool
    public let action: () -> Void

    public init(
        headingCount: Int,
        isActive: Bool = false,
        isLocked: Bool = false,
        action: @escaping () -> Void
    ) {
        self.headingCount = headingCount
        self.isActive = isActive
        self.isLocked = isLocked
        self.action = action
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        Button {
            guard !isLocked else { return }
            NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
            action()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "list.bullet.indent")
                    .font(.caption.weight(.semibold))
                Text("Outline")
                    .font(.caption.weight(.semibold))
                if headingCount > 0 {
                    Text("\(headingCount)")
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
            .frame(minWidth: NotesPlatform.isMac ? 26 : 44, minHeight: NotesPlatform.isMac ? 26 : 44)
            .background(
                isActive ? NotesPlatformColor.accent : NotesPlatformColor.accent.opacity(0.10),
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .notesPointerCapsule()
        .disabled(isLocked)
        .help("Toggle Note Outline / Table of Contents (⌘⇧O)")
        .accessibilityLabel("Outline: \(headingCount) headings")
        .accessibilityIdentifier("\(prefix).outlineButton")
    }
}

/// Collapsible Table of Contents (H1–H6) panel with heading depth indentation,
/// per-heading collapse/expand carets, level quick-filter buttons, and smooth jump-to-heading.
public struct SharedNotesOutlinePanel: View {
    public let headings: [NativeNoteOutlineHeading]
    public let activeHeadingID: String?
    public let isLocked: Bool
    public let isSheet: Bool
    public let onSelectHeading: (NativeNoteOutlineHeading) -> Void
    public let onClose: () -> Void

    @State private var collapsedIDs: Set<String> = []

    public init(
        headings: [NativeNoteOutlineHeading],
        activeHeadingID: String? = nil,
        isLocked: Bool = false,
        isSheet: Bool = false,
        onSelectHeading: @escaping (NativeNoteOutlineHeading) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.headings = headings
        self.activeHeadingID = activeHeadingID
        self.isLocked = isLocked
        self.isSheet = isSheet
        self.onSelectHeading = onSelectHeading
        self.onClose = onClose
    }

    private var minLevel: Int {
        headings.map(\.level).min() ?? 1
    }

    private var collapsibleLevels: [Int] {
        Array(Set(headings.filter(\.hasChildren).map(\.level))).sorted()
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if isLocked {
            Color.clear
        } else {
            VStack(spacing: 0) {
                headerBar
                if !collapsibleLevels.isEmpty {
                    Divider()
                    levelFilterStrip
                }
                Divider()
                if headings.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "list.bullet.indent")
                            .font(.title3)
                            .foregroundStyle(NotesPlatformColor.textDim)
                        Text("No headings in this note.")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(20)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(headings.enumerated()), id: \.element.id) { idx, heading in
                                if NativeNoteOutlineExtractor.isHeadingVisible(
                                    in: headings,
                                    at: idx,
                                    collapsedIDs: collapsedIDs
                                ) {
                                    outlineRow(heading: heading, prefix: prefix)
                                }
                            }
                        }
                        .padding(8)
                    }
                }
            }
            .background(NotesPlatformColor.elevated)
            .accessibilityIdentifier("\(prefix).outlinePanel")
            .onChange(of: headings) { _, next in
                let valid = Set(next.map(\.id))
                collapsedIDs = collapsedIDs.intersection(valid)
            }
        }
    }

    private var headerBar: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        return HStack(spacing: 8) {
            Image(systemName: "list.bullet.indent")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.accent)
            Text("Outline")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.text)
            Text("\(headings.count)")
                .font(.caption2.weight(.bold).monospacedDigit())
                .foregroundStyle(NotesPlatformColor.textDim)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(NotesPlatformColor.background, in: Capsule())
            Spacer(minLength: 4)
            Button {
                onClose()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .frame(
                        minWidth: NotesPlatform.isMac ? 24 : 44,
                        minHeight: NotesPlatform.isMac ? 24 : 44
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close Outline")
            .accessibilityIdentifier("\(prefix).outlineCloseButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, NotesPlatform.isMac ? 8 : 6)
    }

    private var levelFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(collapsibleLevels.prefix(4), id: \.self) { lvl in
                    let targetSet = NativeNoteOutlineExtractor.collapseToLevel(headings: headings, maxLevel: lvl)
                    let isSelected = !collapsedIDs.isEmpty && collapsedIDs == targetSet
                    Button {
                        NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                        collapsedIDs = targetSet
                    } label: {
                        Text("H\(lvl)")
                            .font(.caption2.weight(.semibold).monospaced())
                            .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.textDim)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .frame(minHeight: NotesPlatform.isMac ? 22 : 34)
                            .background(
                                isSelected ? NotesPlatformColor.accent : NotesPlatformColor.background,
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                }

                let allExpanded = collapsedIDs.isEmpty
                Button {
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    collapsedIDs.removeAll()
                } label: {
                    Text("All")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(allExpanded ? Color.white : NotesPlatformColor.textDim)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .frame(minHeight: NotesPlatform.isMac ? 22 : 34)
                        .background(
                            allExpanded ? NotesPlatformColor.accent : NotesPlatformColor.background,
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
        }
    }

    private func outlineRow(heading: NativeNoteOutlineHeading, prefix: String) -> some View {
        let indent = CGFloat(max(0, heading.level - minLevel)) * 14
        let isCollapsed = collapsedIDs.contains(heading.id)
        let isActive = activeHeadingID == heading.id

        return HStack(spacing: 4) {
            if heading.hasChildren {
                Button {
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    if isCollapsed {
                        collapsedIDs.remove(heading.id)
                    } else {
                        collapsedIDs.insert(heading.id)
                    }
                } label: {
                    Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(
                            width: NotesPlatform.isMac ? 18 : 32,
                            height: NotesPlatform.isMac ? 24 : 44
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isCollapsed ? "Expand \(heading.text)" : "Collapse \(heading.text)")
            } else {
                Spacer()
                    .frame(width: NotesPlatform.isMac ? 18 : 14)
            }

            Button {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                onSelectHeading(heading)
                if isSheet {
                    onClose()
                }
            } label: {
                HStack(spacing: 6) {
                    Text("H\(heading.level)")
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(isActive ? NotesPlatformColor.accent : NotesPlatformColor.textDim.opacity(0.75))
                    Text(heading.text)
                        .font(heading.level <= 2 ? .caption.weight(.semibold) : .caption)
                        .foregroundStyle(isActive ? NotesPlatformColor.accent : NotesPlatformColor.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 2)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, NotesPlatform.isMac ? 5 : 8)
                .frame(maxWidth: .infinity, minHeight: NotesPlatform.isMac ? 26 : 44, alignment: .leading)
                .background(
                    isActive ? NotesPlatformColor.accent.opacity(0.12) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("\(prefix).outlineItem.\(heading.id)")
        }
        .padding(.leading, indent)
    }
}
