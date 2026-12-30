#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

private struct MacTabFramePreferenceKey: PreferenceKey {
    static let defaultValue: [String: MacTabFrameBounds] = [:]

    static func reduce(
        value: inout [String: MacTabFrameBounds],
        nextValue: () -> [String: MacTabFrameBounds]
    ) {
        value.merge(nextValue(), uniquingKeysWith: { _, rhs in rhs })
    }
}

/// Quiet, HIG-aligned macOS session tab strip rendered strictly inside the main
/// detail area whenever two or more items are open (PA-437).
///
/// Design rules:
/// - Hidden completely when fewer than two items are open or while App Lock is active.
/// - Reuses `MacSidebarTrailingDot` via `MacSessionTabStatusResolver` so tabs display
///   the exact same orange (needs you) and accent-blue (running/unread) status dots
///   and VoiceOver copy as the sidebar — including for LRU-evicted background tabs.
/// - Preview tab renders its title in italics; double-clicking promotes/pins it in place.
/// - System text styles only (zero fixed point sizes), zero glass (glass stays strictly
///   on floating controls), adapts cleanly to light, dark, Increase Contrast, Reduce
///   Transparency, and Reduce Motion.
/// - Drag-to-reorder uses midpoint crossing (`MacSessionTabDragLayout`) with zero
///   external pasteboard/drag payload exposure; context menu provides Close, Close Others,
///   and Move to New Window (plus Keep Tab Open for preview tabs).
public struct MacSessionTabBarView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var tabStore: MacSessionTabStore
    @ObservedObject var homeStore: NativeHomeStore
    @ObservedObject var noteEditorStore: NativeNoteEditorStore

    public let onSelectTab: (String) -> Void
    public let onPinPreviewTab: (String) -> Void
    public let onRequestCloseTab: (String) -> Void
    public let onRequestCloseOtherTabs: (String) -> Void
    public let onRequestMoveTabToNewWindow: (String) -> Void
    public let onMoveTab: (String, Int) -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let barCoordSpace = "macSessionTabBar.space"

    @State private var hoveredTabID: String?
    @State private var draggingTabID: String?
    @State private var dragTranslationX: CGFloat = 0
    @State private var tabFrames: [String: MacTabFrameBounds] = [:]

    public init(
        appState: MacAppState,
        tabStore: MacSessionTabStore,
        homeStore: NativeHomeStore,
        noteEditorStore: NativeNoteEditorStore,
        onSelectTab: @escaping (String) -> Void,
        onPinPreviewTab: @escaping (String) -> Void,
        onRequestCloseTab: @escaping (String) -> Void,
        onRequestCloseOtherTabs: @escaping (String) -> Void,
        onRequestMoveTabToNewWindow: @escaping (String) -> Void,
        onMoveTab: @escaping (String, Int) -> Void
    ) {
        self.appState = appState
        self.tabStore = tabStore
        self.homeStore = homeStore
        self.noteEditorStore = noteEditorStore
        self.onSelectTab = onSelectTab
        self.onPinPreviewTab = onPinPreviewTab
        self.onRequestCloseTab = onRequestCloseTab
        self.onRequestCloseOtherTabs = onRequestCloseOtherTabs
        self.onRequestMoveTabToNewWindow = onRequestMoveTabToNewWindow
        self.onMoveTab = onMoveTab
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var unsavedNoteSnapshot: MacTabUnsavedNoteSnapshot? {
        guard !appState.isLocked,
              noteEditorStore.hasUnsavedChanges,
              let vaultID = noteEditorStore.vaultID else {
            return nil
        }
        return MacTabUnsavedNoteSnapshot(
            vaultID: vaultID,
            hostID: noteEditorStore.hostID,
            summary: noteEditorStore.unsavedDraftSummary ?? "unsaved note",
            canSave: noteEditorStore.canSave,
            hasConflict: noteEditorStore.parkedConflict != nil
        )
    }

    public var body: some View {
        let tabs = tabStore.state.tabs
        let activeID = tabStore.state.activeTabID
        let showHostLabels = tabStore.state.spansMultipleHosts
        let unsaved = unsavedNoteSnapshot

        VStack(spacing: 0) {
            HStack(spacing: 0) {
                allTabsOverflowMenu(
                    tabs: tabs,
                    activeID: activeID,
                    showHostLabels: showHostLabels,
                    unsaved: unsaved
                )

                Divider()
                    .frame(height: 16)
                    .padding(.vertical, 4)

                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                                tabPill(
                                    tab: tab,
                                    index: index,
                                    allTabs: tabs,
                                    isActive: tab.id == activeID,
                                    showHostLabel: showHostLabels,
                                    unsaved: unsaved
                                )
                                .id(tab.id)
                            }
                        }
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                    }
                    .coordinateSpace(name: Self.barCoordSpace)
                    .onPreferenceChange(MacTabFramePreferenceKey.self) { measured in
                        tabFrames = measured
                    }
                    // Resizing the window or opening the inspector narrows the strip without
                    // changing the active tab, which would otherwise leave it off-screen.
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _ in
                        guard let activeID = tabStore.state.activeTabID else { return }
                        proxy.scrollTo(activeID)
                    }
                    .onChange(of: activeID) { _, nextID in
                        guard let nextID else { return }
                        if reduceMotion {
                            proxy.scrollTo(nextID, anchor: .center)
                        } else {
                            withAnimation(.easeOut(duration: 0.14)) {
                                proxy.scrollTo(nextID, anchor: .center)
                            }
                        }
                    }
                }
            }
            .background(Color(nsColor: .windowBackgroundColor))

            Divider()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macSessionTabBar.strip")
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                draggingTabID = nil
                dragTranslationX = 0
                hoveredTabID = nil
            }
        }
    }

    // MARK: - Tab List Overflow Menu

    private func allTabsOverflowMenu(
        tabs: [MacSessionTab],
        activeID: String?,
        showHostLabels: Bool,
        unsaved: MacTabUnsavedNoteSnapshot?
    ) -> some View {
        Menu {
            ForEach(tabs) { tab in
                let title = resolvedTitle(for: tab)
                let dot = resolvedDot(for: tab)
                let hostLabel = showHostLabels ? resolvedHostLabel(for: tab.hostID) : nil
                let isDirty = MacSessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote: unsaved)
                let menuTitle: String = {
                    var label = hostLabel.map { "\($0) · \(title)" } ?? title
                    if isDirty { label += " •" }
                    if let dotLabel = dot.accessibilityLabel {
                        label += " (\(dotLabel))"
                    }
                    return label
                }()
                Button {
                    onSelectTab(tab.id)
                } label: {
                    if tab.id == activeID {
                        Label(menuTitle, systemImage: "checkmark")
                    } else {
                        Label(menuTitle, systemImage: tab.kind.systemImage)
                    }
                }
            }
        } label: {
            Image(systemName: "chevron.down")
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(width: 26, height: 26)
                .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .help("Show all \(tabs.count) open tabs")
        .accessibilityLabel("List all open tabs")
        .accessibilityIdentifier("macSessionTabBar.allTabsMenu")
    }

    // MARK: - Individual Tab Item

    private func tabPill(
        tab: MacSessionTab,
        index: Int,
        allTabs: [MacSessionTab],
        isActive: Bool,
        showHostLabel: Bool,
        unsaved: MacTabUnsavedNoteSnapshot?
    ) -> some View {
        let title = resolvedTitle(for: tab)
        let dot = resolvedDot(for: tab)
        let hostLabel = showHostLabel ? resolvedHostLabel(for: tab.hostID) : nil
        let isDirty = MacSessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote: unsaved)
        let isHovered = hoveredTabID == tab.id
        let isDragging = draggingTabID == tab.id
        let a11yLabel = MacSessionTabStatusResolver.accessibilityLabel(
            title: title,
            kind: tab.kind,
            dot: dot,
            isPreview: tab.isPreview,
            hasUnsavedNote: isDirty,
            hostLabel: hostLabel
        )

        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        let fillColor: Color = {
            if isActive {
                return Color(nsColor: .controlBackgroundColor)
            }
            if isHovered {
                return Color.primary.opacity(reduceTransparency ? 0.1 : 0.06)
            }
            return Color.clear
        }()
        let strokeColor: Color = {
            if isActive {
                return Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 1.0 : 0.7)
            }
            if isIncreaseContrast && isHovered {
                return Color(nsColor: .separatorColor).opacity(0.8)
            }
            return Color.clear
        }()

        return HStack(spacing: 5) {
            Button {
                let isDoubleClick: Bool = {
                    guard let event = NSApp.currentEvent else { return false }
                    switch event.type {
                    case .leftMouseUp, .leftMouseDown:
                        return event.clickCount >= 2
                    default:
                        return false
                    }
                }()
                if isDoubleClick {
                    onPinPreviewTab(tab.id)
                    onSelectTab(tab.id)
                } else {
                    onSelectTab(tab.id)
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: tab.kind.systemImage)
                        .font(.caption)
                        .foregroundStyle(isActive ? Color.accentColor : Color.secondary)

                    if let hostLabel, !hostLabel.isEmpty {
                        Text(hostLabel)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Text(title)
                        .font(tab.isPreview ? .callout.italic() : .callout)
                        .fontWeight(isActive ? .medium : .regular)
                        .foregroundStyle(isActive ? .primary : .secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    tabStatusDotView(dot)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(a11yLabel)
            .accessibilityAddTraits(isActive ? .isSelected : [])

            Button {
                onRequestCloseTab(tab.id)
            } label: {
                Group {
                    if isDirty && !isHovered {
                        Circle()
                            .fill(Color.secondary.opacity(0.75))
                            .frame(width: 6, height: 6)
                    } else {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(width: 16, height: 16)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(isActive || isHovered || isDirty ? 1 : 0)
            .help(isDirty ? "Close tab (unsaved note edits)" : "Close tab (⌘W)")
            .accessibilityLabel(isDirty ? "Close \(title), unsaved edits" : "Close \(title)")
            .accessibilityIdentifier("macSessionTabBar.close.\(tab.id)")
        }
        .padding(.leading, 8)
        .padding(.trailing, 5)
        .padding(.vertical, 4)
        .frame(minWidth: 104, maxWidth: 220, alignment: .leading)
        .background(fillColor, in: shape)
        .overlay(
            shape.strokeBorder(strokeColor, lineWidth: isIncreaseContrast ? 1.0 : 0.75)
        )
        .offset(x: isDragging ? dragTranslationX : 0)
        .zIndex(isDragging ? 2 : 0)
        .opacity(isDragging ? 0.92 : 1.0)
        .background {
            GeometryReader { geo in
                let frame = geo.frame(in: .named(Self.barCoordSpace))
                Color.clear.preference(
                    key: MacTabFramePreferenceKey.self,
                    value: [tab.id: MacTabFrameBounds(minX: Double(frame.minX), width: Double(frame.width))]
                )
            }
        }
        .onHover { hovering in
            if hovering {
                hoveredTabID = tab.id
            } else if hoveredTabID == tab.id {
                hoveredTabID = nil
            }
        }
        .gesture(
            DragGesture(minimumDistance: 6, coordinateSpace: .named(Self.barCoordSpace))
                .onChanged { value in
                    guard !appState.isLocked else { return }
                    draggingTabID = tab.id
                    if let currentFrame = tabFrames[tab.id] {
                        let rawOffset = value.location.x - CGFloat(currentFrame.midX)
                        dragTranslationX = max(-24, min(24, rawOffset))
                    } else {
                        dragTranslationX = 0
                    }
                    let frames = allTabs.compactMap { tabFrames[$0.id] }
                    guard frames.count == allTabs.count,
                          let currentIdx = allTabs.firstIndex(where: { $0.id == tab.id }) else {
                        return
                    }
                    let destination = MacSessionTabDragLayout.targetIndex(
                        pointerX: Double(value.location.x),
                        fromIndex: currentIdx,
                        tabFrames: frames
                    )
                    if destination != currentIdx {
                        if reduceMotion {
                            onMoveTab(tab.id, destination)
                        } else {
                            withAnimation(.easeInOut(duration: 0.14)) {
                                onMoveTab(tab.id, destination)
                            }
                        }
                    }
                }
                .onEnded { _ in
                    draggingTabID = nil
                    dragTranslationX = 0
                }
        )
        .contextMenu {
            if tab.isPreview {
                Button {
                    onPinPreviewTab(tab.id)
                } label: {
                    Label("Keep Tab Open", systemImage: "pin")
                }
                Divider()
            }

            Button {
                onRequestCloseTab(tab.id)
            } label: {
                Label("Close", systemImage: "xmark")
            }

            Button {
                onRequestCloseOtherTabs(tab.id)
            } label: {
                Label("Close Others", systemImage: "xmark.square")
            }
            .disabled(allTabs.count < 2)

            Divider()

            Button {
                onRequestMoveTabToNewWindow(tab.id)
            } label: {
                Label("Move to New Window", systemImage: "rectangle.badge.plus")
            }
        }
        .help(tooltipText(title: title, hostLabel: hostLabel, dot: dot, isPreview: tab.isPreview, isDirty: isDirty))
        .accessibilityIdentifier("macSessionTabBar.tab.\(tab.id)")
    }

    // MARK: - Status Dot & Metadata Helpers

    private func resolvedDot(for tab: MacSessionTab) -> MacSidebarTrailingDot {
        MacSessionTabStatusResolver.resolveDot(
            for: tab,
            sessions: homeStore.sessions,
            shells: homeStore.shells,
            plannerChats: homeStore.plannerChats,
            projects: homeStore.projects,
            pendingApprovals: homeStore.pendingApprovals,
            inboxApprovals: appState.attentionInboxStore.approvals,
            inboxBrowserHelps: appState.attentionInboxStore.browserHelps,
            connectedLiveStatus: tabStore.connectedLiveStatus(for: tab.id),
            isLocked: appState.isLocked
        )
    }

    private func resolvedTitle(for tab: MacSessionTab) -> String {
        MacSessionTabStatusResolver.resolveTitle(
            for: tab,
            sessions: homeStore.sessions,
            shells: homeStore.shells,
            plannerChats: homeStore.plannerChats,
            vaults: homeStore.vaults
        )
    }

    private func resolvedHostLabel(for hostID: String?) -> String? {
        guard let hostID, !hostID.isEmpty else { return nil }
        return homeStore.hosts.first(where: { $0.id == hostID })?.label
            ?? appState.hubHosts.first(where: { $0.id == hostID })?.label
            ?? hostID
    }

    private func tooltipText(
        title: String,
        hostLabel: String?,
        dot: MacSidebarTrailingDot,
        isPreview: Bool,
        isDirty: Bool
    ) -> String {
        var parts: [String] = []
        if let hostLabel, !hostLabel.isEmpty {
            parts.append("\(hostLabel) · \(title)")
        } else {
            parts.append(title)
        }
        if let dotLabel = dot.accessibilityLabel {
            parts.append(dotLabel)
        }
        if isDirty {
            parts.append("Unsaved note edits")
        }
        if isPreview {
            parts.append("Preview — double-click to keep open")
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func tabStatusDotView(_ dot: MacSidebarTrailingDot) -> some View {
        if let tone = dot.tone, let label = dot.accessibilityLabel {
            let fillColor: Color = {
                switch tone {
                case .orange:
                    return Color(nsColor: .systemOrange)
                case .blue:
                    return Color.accentColor
                }
            }()
            Circle()
                .fill(fillColor)
                .frame(width: 7, height: 7)
                .overlay {
                    if isIncreaseContrast {
                        Circle()
                            .strokeBorder(Color.primary.opacity(0.35), lineWidth: 0.75)
                    }
                }
                .accessibilityLabel(label)
        }
    }
}
#endif
