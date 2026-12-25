#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Compact, draggable, collapsible native glass status pill (PA-348) shown on
/// iPad Notes and Ink Breakout windows whenever background agents are running
/// or waiting on an approval.
///
/// Snaps cleanly to any of the four screen corners so it never blocks Apple Pencil
/// strokes, and tapping jumps to Agents/Approvals (opening a second iPad Split
/// View window when multi-window is supported).
public struct LiveStatusPillView: View {
    public enum Corner: Equatable, Hashable, Sendable {
        case topLeading
        case topTrailing
        case bottomLeading
        case bottomTrailing
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let state: NativeLiveStatusPillStateMachine
    public let containerSize: CGSize
    public let isDarkSurface: Bool
    public let onOpenAgents: () -> Void
    public let onToggleCollapsed: () -> Void

    @State private var corner: Corner = .bottomTrailing
    @GestureState private var dragTranslation: CGSize = .zero

    private let horizontalInset: CGFloat = 14
    private let topInset: CGFloat = 62
    private let bottomInset: CGFloat = 24

    public init(
        state: NativeLiveStatusPillStateMachine,
        containerSize: CGSize,
        isDarkSurface: Bool = false,
        onOpenAgents: @escaping () -> Void,
        onToggleCollapsed: @escaping () -> Void
    ) {
        self.state = state
        self.containerSize = containerSize
        self.isDarkSurface = isDarkSurface
        self.onOpenAgents = onOpenAgents
        self.onToggleCollapsed = onToggleCollapsed
    }

    private var alignmentForCorner: Alignment {
        switch corner {
        case .topLeading: return .topLeading
        case .topTrailing: return .topTrailing
        case .bottomLeading: return .bottomLeading
        case .bottomTrailing: return .bottomTrailing
        }
    }

    public var body: some View {
        let dotColor = state.hasPendingApprovals ? PocketTheme.danger : PocketTheme.ok
        let primaryText = isDarkSurface ? Color.white : PocketTheme.text
        let secondaryText = isDarkSurface ? Color.white.opacity(0.72) : PocketTheme.textDim

        Group {
            if state.isCollapsed {
                Button {
                    guard !state.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: state.isLocked)
                    onToggleCollapsed()
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 8, height: 8)
                        Text("\(state.collapsedBadgeCount)")
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(primaryText)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDarkSurface)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(state.statusLabel ?? "Background agent activity")
                .accessibilityHint("Expands live status pill.")
                .accessibilityIdentifier("liveStatusPill.collapseToggleButton")
            } else {
                HStack(spacing: 6) {
                    Button {
                        guard !state.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                        onOpenAgents()
                    } label: {
                        HStack(spacing: 7) {
                            Circle()
                                .fill(dotColor)
                                .frame(width: 8, height: 8)

                            Text(state.statusLabel ?? "Agents active")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(primaryText)
                                .lineLimit(1)

                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(PocketTheme.accent)
                        }
                        .padding(.leading, 12)
                        .padding(.trailing, 4)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(state.statusLabel ?? "Open Agents and Approvals")
                    .accessibilityHint("Opens Agents and Approvals.")
                    .accessibilityIdentifier("liveStatusPill.openAgentsButton")

                    Button {
                        guard !state.isLocked else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: state.isLocked)
                        onToggleCollapsed()
                    } label: {
                        Image(systemName: "chevron.right.2")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(secondaryText)
                            .frame(width: 26, height: 26)
                            .background(
                                (isDarkSurface ? Color.white : Color.black).opacity(0.06),
                                in: Circle()
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Collapse status pill")
                    .accessibilityIdentifier("liveStatusPill.collapseToggleButton")
                    .padding(.trailing, 6)
                }
                .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDarkSurface)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("liveStatusPill.container")
        .offset(dragTranslation)
        .simultaneousGesture(
            DragGesture(minimumDistance: 10)
                .updating($dragTranslation) { value, translation, _ in
                    translation = value.translation
                }
                .onEnded { value in
                    guard containerSize.width > 0, containerSize.height > 0 else { return }
                    let anchorX: CGFloat = (corner == .topLeading || corner == .bottomLeading)
                        ? containerSize.width * 0.2
                        : containerSize.width * 0.8
                    let anchorY: CGFloat = (corner == .topLeading || corner == .topTrailing)
                        ? containerSize.height * 0.2
                        : containerSize.height * 0.8
                    let endX = anchorX + value.translation.width
                    let endY = anchorY + value.translation.height
                    let isLeading = endX < containerSize.width / 2
                    let isTop = endY < containerSize.height / 2
                    let target: Corner
                    switch (isTop, isLeading) {
                    case (true, true): target = .topLeading
                    case (true, false): target = .topTrailing
                    case (false, true): target = .bottomLeading
                    case (false, false): target = .bottomTrailing
                    }
                    withAnimation(reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.82)) {
                        corner = target
                    }
                }
        )
        .padding(.horizontal, horizontalInset)
        .padding(.top, topInset)
        .padding(.bottom, bottomInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignmentForCorner)
        .opacity(containerSize.width > 0 && containerSize.height > 0 ? 1 : 0)
    }
}
#endif
