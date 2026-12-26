#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Floating translucent glass capsule bottom tab bar (PA-348) rendered over
/// authenticated top-level PocketAgent views on iPhone and iPad.
///
/// Tabs: **Home**, **Agents** (with live pending-approval red badge), **Notes**,
/// **Hub** (shown when connected to a Hub), **Quick `+`** (Notes Quick Capture),
/// plus an integrated compact **`...`** Server Switcher trigger so fewer
/// floating buttons clutter the screen.
///
/// Automatically collapses via spring physics when entering Chat, Terminal,
/// Notes/Ink Breakout, whenever the soft keyboard opens, or while App Lock is active.
public struct NativeBottomDockView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    public let state: NativeDockStateMachine
    public let isDarkSurface: Bool
    public let onSelectTab: (NativeDockTab) -> Void
    public let onQuickCapture: () -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onOpenCommandPalette: (() -> Void)?
    public let onOpenVoiceMode: (() -> Void)?
    public let onOpenAttentionInbox: (() -> Void)?

    public init(
        state: NativeDockStateMachine,
        isDarkSurface: Bool = false,
        onSelectTab: @escaping (NativeDockTab) -> Void,
        onQuickCapture: @escaping () -> Void,
        onOpenServerSwitcher: @escaping () -> Void,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenVoiceMode: (() -> Void)? = nil,
        onOpenAttentionInbox: (() -> Void)? = nil
    ) {
        self.state = state
        self.isDarkSurface = isDarkSurface
        self.onSelectTab = onSelectTab
        self.onQuickCapture = onQuickCapture
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenAttentionInbox = onOpenAttentionInbox
    }

    private var isCompactWidth: Bool {
        horizontalSizeClass == .compact
    }

    public var body: some View {
        HStack(spacing: isCompactWidth ? 6 : 10) {
            HStack(spacing: isCompactWidth ? 2 : 6) {
                ForEach(state.visibleTabs, id: \.self) { tab in
                    dockTabButton(tab)
                }

                Divider()
                    .frame(height: 22)
                    .padding(.horizontal, isCompactWidth ? 2 : 4)
                    .opacity(0.35)

                if !isCompactWidth, let onOpenCommandPalette {
                    Button {
                        guard !state.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                        onOpenCommandPalette()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "magnifyingglass")
                                .font(.system(size: 13, weight: .semibold))
                            Text("⌘K")
                                .font(.caption2.weight(.semibold).monospaced())
                        }
                        .foregroundStyle(isDarkSurface ? Color.white.opacity(0.86) : PocketTheme.text.opacity(0.76))
                        .padding(.horizontal, 8)
                        .frame(height: 40)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Command palette")
                    .accessibilityHint("Opens quick search and actions.")
                    .accessibilityIdentifier("dock.commandPaletteButton")
                }

                if let onOpenAttentionInbox {
                    Button {
                        guard !state.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                        onOpenAttentionInbox()
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: state.nav.pendingApprovals > 0 ? "tray.full.fill" : "tray.full")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(
                                    state.nav.pendingApprovals > 0
                                        ? PocketTheme.danger
                                        : (isDarkSurface ? Color.white.opacity(0.86) : PocketTheme.text.opacity(0.76))
                                )
                                .frame(width: isCompactWidth ? 28 : 34, height: 40)
                            if state.nav.pendingApprovals > 0 {
                                Circle()
                                    .fill(PocketTheme.danger)
                                    .frame(width: 7, height: 7)
                                    .offset(x: -3, y: 7)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Circle())
                    .accessibilityLabel(
                        state.nav.pendingApprovals > 0
                            ? "Attention Inbox, \(state.nav.pendingApprovals) pending approvals"
                            : "Attention Inbox"
                    )
                    .accessibilityHint("Opens native approvals, CI failures, and daily digest triage.")
                    .accessibilityIdentifier("dock.inboxButton")
                }

                if let onOpenVoiceMode {
                    Button {
                        guard !state.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                        onOpenVoiceMode()
                    } label: {
                        Image(systemName: "waveform")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .frame(width: isCompactWidth ? 30 : 34, height: 40)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Circle())
                    .accessibilityLabel("Voice Mode")
                    .accessibilityHint("Opens full-screen hands-free Voice Mode.")
                    .accessibilityIdentifier("dock.voiceModeButton")
                }

                Button {
                    guard !state.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                    onOpenServerSwitcher()
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(isDarkSurface ? Color.white.opacity(0.86) : PocketTheme.text.opacity(0.76))
                        .frame(width: isCompactWidth ? 30 : 34, height: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel("Server switcher")
                .accessibilityHint("Opens reload, copy URL, server switcher, and app lock.")
                .accessibilityIdentifier("dock.serverSwitcherButton")
            }
            .padding(.horizontal, isCompactWidth ? 10 : 14)
            .padding(.vertical, 6)
            .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDarkSurface)

            Button {
                guard !state.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: state.isLocked)
                onQuickCapture()
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 48, height: 48)
                    .background(PocketTheme.accent, in: Circle())
                    .overlay(
                        Circle()
                            .stroke(Color.white.opacity(0.35), lineWidth: 0.75)
                    )
                    .shadow(color: PocketTheme.accent.opacity(0.32), radius: 10, x: 0, y: 4)
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.lift, in: Circle())
            .accessibilityLabel("Quick capture to Notes")
            .accessibilityHint("Opens Notes Quick Capture.")
            .accessibilityIdentifier("dock.quickCaptureButton")
        }
        .padding(.horizontal, 14)
        .padding(.bottom, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dock.container")
        .animation(
            reduceMotion ? nil : .spring(response: 0.30, dampingFraction: 0.84),
            value: state.nav
        )
    }

    private func dockTabButton(_ tab: NativeDockTab) -> some View {
        let isActive = state.nav.activeTab == tab
        let badgeText = tab == .agents ? state.pendingApprovalsBadgeText : nil
        let showRunningDot = tab == .agents && badgeText == nil && state.nav.runningAgents > 0
        let activeColor = PocketTheme.accent
        let inactiveColor = isDarkSurface ? Color.white.opacity(0.74) : PocketTheme.text.opacity(0.70)

        return Button {
            guard !state.isLocked else { return }
            HapticsManager.shared.trigger(.selection, isLocked: state.isLocked)
            onSelectTab(tab)
        } label: {
            VStack(spacing: 2) {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: isActive ? tab.activeSystemImage : tab.systemImage)
                        .font(.system(size: 16, weight: isActive ? .semibold : .regular))
                        .frame(width: 24, height: 20)

                    if let badgeText {
                        Text(badgeText)
                            .font(.system(size: 10, weight: .bold, design: .rounded))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(PocketTheme.danger, in: Capsule())
                            .offset(x: 11, y: -5)
                            .accessibilityIdentifier("dock.agentsBadge")
                    } else if showRunningDot {
                        Circle()
                            .fill(PocketTheme.ok)
                            .frame(width: 7, height: 7)
                            .offset(x: 5, y: -2)
                    }
                }

                Text(tab.title)
                    .font(.system(size: 10, weight: isActive ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(isActive ? activeColor : inactiveColor)
            .frame(minWidth: isCompactWidth ? (state.nav.isHub ? 42 : 48) : 62, minHeight: 40)
            .padding(.horizontal, isCompactWidth ? 3 : 8)
            .padding(.vertical, 2)
            .background(
                isActive
                    ? activeColor.opacity(isDarkSurface ? 0.22 : 0.12)
                    : Color.clear,
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: Capsule())
        .accessibilityLabel(tabAccessibilityLabel(tab, badgeText: badgeText))
        .accessibilityAddTraits(isActive ? [.isSelected] : [])
        .accessibilityIdentifier("dock.tab.\(tab.rawValue)")
    }

    private func tabAccessibilityLabel(_ tab: NativeDockTab, badgeText: String?) -> String {
        if tab == .agents, let badgeText {
            return "\(tab.title), \(badgeText) pending approvals"
        }
        if tab == .agents, state.nav.runningAgents > 0 {
            let count = state.nav.runningAgents
            return "\(tab.title), \(count) \(count == 1 ? "agent" : "agents") running"
        }
        return tab.title
    }
}
#endif
