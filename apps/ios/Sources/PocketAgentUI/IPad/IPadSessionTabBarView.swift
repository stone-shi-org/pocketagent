#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

private struct IPadTabFramePreferenceKey: PreferenceKey {
    static let defaultValue: [String: MacTabFrameBounds] = [:]

    static func reduce(
        value: inout [String: MacTabFrameBounds],
        nextValue: () -> [String: MacTabFrameBounds]
    ) {
        value.merge(nextValue(), uniquingKeysWith: { _, rhs in rhs })
    }
}

/// Quiet, touch-sized session tab strip for the redesigned wide iPad layout (PA-445).
///
/// Matches `landscape_inspector.png` / `landscape.png` / `portrait.png` in light and dark:
/// - Hidden completely when fewer than two tabs are open or while App Lock is active.
/// - Reuses `MacSessionTabModel` (`MacSessionTabStatusResolver`, `MacSessionTabDragLayout`,
///   `MacSessionTabClosePlanner`) and the shared `MacSessionTabStore`.
/// - Displays the exact same orange (needs you) and accent-blue (running/unread) status dots
///   as the sidebar — including for LRU-evicted background tabs.
/// - Close button has a >= 44x44 pt touch target; every tab provides a long-press menu
///   (`Close`, `Close Others`, `Open in New Window`, plus `Keep Tab Open` for preview tabs)
///   and drag-to-reorder with midpoint crossing.
/// - System text styles (Dynamic Type), zero glass, adapts to light, dark, Increase Contrast,
///   Reduce Transparency, and Reduce Motion.
public struct IPadSessionTabBarView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @ObservedObject public var tabStore: MacSessionTabStore
    @ObservedObject public var homeStore: NativeHomeStore
    @ObservedObject public var noteEditorStore: NativeNoteEditorStore
    @ObservedObject public var attentionInboxStore: AttentionInboxStore

    public let isLocked: Bool
    public let isMultiWindowSupported: Bool
    public let onSelectTab: (String) -> Void
    public let onPinPreviewTab: (String) -> Void
    public let onRequestCloseTab: (String) -> Void
    public let onRequestCloseOtherTabs: (String) -> Void
    public let onRequestOpenTabInNewWindow: (String) -> Void
    public let onMoveTab: (String, Int) -> Void

    private static let barCoordSpace = "ipadSessionTabBar.space"

    @State private var hoveredTabID: String?
    @State private var draggingTabID: String?
    @State private var dragTranslationX: CGFloat = 0
    @State private var tabFrames: [String: MacTabFrameBounds] = [:]

    public init(
        tabStore: MacSessionTabStore,
        homeStore: NativeHomeStore,
        noteEditorStore: NativeNoteEditorStore,
        attentionInboxStore: AttentionInboxStore,
        isLocked: Bool,
        isMultiWindowSupported: Bool,
        onSelectTab: @escaping (String) -> Void,
        onPinPreviewTab: @escaping (String) -> Void,
        onRequestCloseTab: @escaping (String) -> Void,
        onRequestCloseOtherTabs: @escaping (String) -> Void,
        onRequestOpenTabInNewWindow: @escaping (String) -> Void,
        onMoveTab: @escaping (String, Int) -> Void
    ) {
        self.tabStore = tabStore
        self.homeStore = homeStore
        self.noteEditorStore = noteEditorStore
        self.attentionInboxStore = attentionInboxStore
        self.isLocked = isLocked
        self.isMultiWindowSupported = isMultiWindowSupported
        self.onSelectTab = onSelectTab
        self.onPinPreviewTab = onPinPreviewTab
        self.onRequestCloseTab = onRequestCloseTab
        self.onRequestCloseOtherTabs = onRequestCloseOtherTabs
        self.onRequestOpenTabInNewWindow = onRequestOpenTabInNewWindow
        self.onMoveTab = onMoveTab
    }

    private var isDark: Bool {
        colorScheme == .dark
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var unsavedNoteSnapshot: MacTabUnsavedNoteSnapshot? {
        guard !isLocked,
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

    private var trackFillColor: Color {
        if isIncreaseContrast {
            return isDark ? Color(.tertiarySystemBackground) : Color(.secondarySystemBackground)
        }
        return isDark
            ? Color(.secondarySystemFill).opacity(reduceTransparency ? 0.9 : 0.72)
            : Color(.secondarySystemFill).opacity(reduceTransparency ? 0.85 : 0.65)
    }

    private var trackBorderColor: Color {
        if isIncreaseContrast {
            return Color(.separator).opacity(0.9)
        }
        return isDark ? Color.white.opacity(0.08) : Color.black.opacity(0.05)
    }

    public var body: some View {
        let tabs = tabStore.state.tabs
        let activeID = tabStore.state.activeTabID
        let showHostLabels = tabStore.state.spansMultipleHosts
        let unsaved = unsavedNoteSnapshot

        let tabTrackHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 54 : 44
        let barTotalHeight: CGFloat = dynamicTypeSize.isAccessibilitySize ? 62 : IPadWideLayoutPolicy.tabBarHeight

        VStack(spacing: 0) {
            GeometryReader { geo in
                let useEqualDistribution = tabs.count <= 3 && geo.size.width >= 360 && !dynamicTypeSize.isAccessibilitySize

                Group {
                    if useEqualDistribution {
                        HStack(spacing: 2) {
                            ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                                tabPill(
                                    tab: tab,
                                    index: index,
                                    allTabs: tabs,
                                    isActive: tab.id == activeID,
                                    showHostLabel: showHostLabels,
                                    unsaved: unsaved,
                                    fillsEqualWidth: true
                                )
                                .id(tab.id)
                            }
                        }
                        .padding(3)
                        .coordinateSpace(name: Self.barCoordSpace)
                        .onPreferenceChange(IPadTabFramePreferenceKey.self) { measured in
                            tabFrames = measured
                        }
                    } else {
                        ScrollViewReader { proxy in
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 2) {
                                    ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                                        tabPill(
                                            tab: tab,
                                            index: index,
                                            allTabs: tabs,
                                            isActive: tab.id == activeID,
                                            showHostLabel: showHostLabels,
                                            unsaved: unsaved,
                                            fillsEqualWidth: false
                                        )
                                        .id(tab.id)
                                    }
                                }
                                .padding(3)
                            }
                            .coordinateSpace(name: Self.barCoordSpace)
                            .onPreferenceChange(IPadTabFramePreferenceKey.self) { measured in
                                tabFrames = measured
                            }
                            .onChange(of: activeID) { _, nextID in
                                guard let nextID else { return }
                                if reduceMotion {
                                    proxy.scrollTo(nextID, anchor: .center)
                                } else {
                                    withAnimation(.easeOut(duration: 0.16)) {
                                        proxy.scrollTo(nextID, anchor: .center)
                                    }
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(trackFillColor, in: Capsule(style: .continuous))
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(trackBorderColor, lineWidth: isIncreaseContrast ? 1.0 : 0.5)
                )
            }
            .frame(height: tabTrackHeight)
            .padding(.horizontal, 14)
            .padding(.top, 2)
            .padding(.bottom, 5)
            .background(Color(.systemBackground))

            Divider()
                .opacity(isIncreaseContrast ? 0.9 : 0.45)
        }
        .frame(height: barTotalHeight)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Open tabs")
        .accessibilityIdentifier("ipadWide.sessionTabBar")
        .onChange(of: isLocked) { _, locked in
            if locked {
                draggingTabID = nil
                dragTranslationX = 0
                hoveredTabID = nil
            }
        }
    }

    // MARK: - Individual Tab Pill

    private func tabPill(
        tab: MacSessionTab,
        index: Int,
        allTabs: [MacSessionTab],
        isActive: Bool,
        showHostLabel: Bool,
        unsaved: MacTabUnsavedNoteSnapshot?,
        fillsEqualWidth: Bool
    ) -> some View {
        let title = resolvedTitle(for: tab)
        let dot = resolvedDot(for: tab)
        let hostLabel = showHostLabel ? resolvedHostLabel(for: tab.hostID) : nil
        let isDirty = MacSessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote: unsaved)
        let isHovered = hoveredTabID == tab.id
        let isDragging = draggingTabID == tab.id
        let showCloseButton = isActive || isHovered || isDirty
        let a11yLabel = MacSessionTabStatusResolver.accessibilityLabel(
            title: title,
            kind: tab.kind,
            dot: dot,
            isPreview: tab.isPreview,
            hasUnsavedNote: isDirty,
            hostLabel: hostLabel
        )

        let shape = Capsule(style: .continuous)
        let pillFill: Color = {
            if isActive {
                return isDark
                    ? Color(.tertiarySystemBackground)
                    : Color(.systemBackground)
            }
            if isHovered {
                return Color.primary.opacity(reduceTransparency ? 0.10 : 0.06)
            }
            return Color.clear
        }()
        let pillBorder: Color = {
            if isActive {
                if isIncreaseContrast {
                    return Color(.separator).opacity(0.95)
                }
                return isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.08)
            }
            if isIncreaseContrast && isHovered {
                return Color(.separator).opacity(0.75)
            }
            return Color.clear
        }()

        return HStack(spacing: 0) {
            // Main selection label (tap selects; double-tap pins preview tab)
            HStack(spacing: 6) {
                tabStatusDotView(dot)

                if let hostLabel, !hostLabel.isEmpty {
                    Text(hostLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Text(title)
                    .font(tab.isPreview ? .subheadline.italic() : .subheadline)
                    .fontWeight(isActive ? .medium : .regular)
                    .foregroundStyle(isActive ? .primary : .secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.leading, 12)
            .padding(.trailing, showCloseButton ? 0 : 12)
            .frame(maxWidth: fillsEqualWidth ? .infinity : nil, minHeight: 38, alignment: .center)
            .contentShape(Rectangle())
            .onTapGesture(count: 2) {
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                onPinPreviewTab(tab.id)
                onSelectTab(tab.id)
            }
            .onTapGesture(count: 1) {
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                onSelectTab(tab.id)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(a11yLabel)
            .accessibilityValue("Tab \(index + 1) of \(allTabs.count)")
            .accessibilityAddTraits(isActive ? [.isButton, .isSelected] : .isButton)
            .accessibilityHint(tab.isPreview ? "Double-tap to keep tab open" : "Switch to tab")

            // Touch-sized close button (>= 44x44 pt hit target)
            if showCloseButton {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onRequestCloseTab(tab.id)
                } label: {
                    Group {
                        if isDirty && !isHovered && !isActive {
                            Circle()
                                .fill(Color.secondary.opacity(0.8))
                                .frame(width: 7, height: 7)
                        } else {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(
                        width: IPadWideLayoutPolicy.minTapTargetSize,
                        height: IPadWideLayoutPolicy.minTapTargetSize
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .frame(
                    width: IPadWideLayoutPolicy.minTapTargetSize,
                    height: IPadWideLayoutPolicy.minTapTargetSize
                )
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel(isDirty ? "Close \(title), unsaved edits" : "Close \(title)")
                .accessibilityIdentifier("ipadWide.sessionTabBar.close.\(tab.id)")
            }
        }
        .frame(
            minWidth: fillsEqualWidth ? 0 : 136,
            maxWidth: fillsEqualWidth ? .infinity : 248,
            minHeight: 38
        )
        .background {
            shape
                .fill(pillFill)
                .shadow(
                    color: (isActive && !isDark) ? Color.black.opacity(0.06) : .clear,
                    radius: 2,
                    x: 0,
                    y: 1
                )
        }
        .overlay(
            shape.strokeBorder(pillBorder, lineWidth: isIncreaseContrast ? 1.0 : 0.5)
        )
        .pocketPointerEffect(.highlight, in: shape)
        .offset(x: isDragging ? dragTranslationX : 0)
        .zIndex(isDragging ? 2 : 0)
        .opacity(isDragging ? 0.92 : 1.0)
        .background {
            GeometryReader { geo in
                let frame = geo.frame(in: .named(Self.barCoordSpace))
                Color.clear.preference(
                    key: IPadTabFramePreferenceKey.self,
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
            DragGesture(minimumDistance: 12, coordinateSpace: .named(Self.barCoordSpace))
                .onChanged { value in
                    guard !isLocked else { return }
                    guard isDragging || abs(value.translation.width) > abs(value.translation.height) else {
                        return
                    }
                    draggingTabID = tab.id
                    if let currentFrame = tabFrames[tab.id] {
                        let rawOffset = value.location.x - CGFloat(currentFrame.midX)
                        dragTranslationX = max(-28, min(28, rawOffset))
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
                        HapticsManager.shared.trigger(.selection, isLocked: isLocked)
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
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onPinPreviewTab(tab.id)
                } label: {
                    Label("Keep Tab Open", systemImage: "pin")
                }
                Divider()
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onRequestCloseTab(tab.id)
            } label: {
                Label("Close", systemImage: "xmark")
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onRequestCloseOtherTabs(tab.id)
            } label: {
                Label("Close Others", systemImage: "xmark.square")
            }
            .disabled(allTabs.count < 2)

            if isMultiWindowSupported {
                Divider()

                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onRequestOpenTabInNewWindow(tab.id)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
            }
        }
        .accessibilityIdentifier("ipadWide.sessionTabBar.tab.\(tab.id)")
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
            inboxApprovals: attentionInboxStore.approvals,
            inboxBrowserHelps: attentionInboxStore.browserHelps,
            connectedLiveStatus: tabStore.connectedLiveStatus(for: tab.id),
            isLocked: isLocked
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
        return homeStore.hosts.first(where: { $0.id == hostID })?.label ?? hostID
    }

    @ViewBuilder
    private func tabStatusDotView(_ dot: MacSidebarTrailingDot) -> some View {
        if let tone = dot.tone, let label = dot.accessibilityLabel {
            let fillColor: Color = {
                switch tone {
                case .orange:
                    return Color(.systemOrange)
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
