#if os(macOS)
import AppKit
import Combine
import Foundation
import PocketAgentCore
import SwiftUI

/// Compact always-on-top borderless translucent `NSPanel` floating above full-screen apps
/// without stealing keyboard or window focus (PA-426).
@MainActor
private final class FloatingMiniMonitorPanel: NSPanel {
    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// Opt-in macOS floating mini-monitor / PiP status pill backed by a compact always-on-top
/// `NSPanel` and `MacFloatingMiniMonitorStateMachine` / `PiPStatusStateMachine` (PA-426).
///
/// Privacy & lifecycle invariants:
/// - **Default OFF**: strictly opt-in via `MacPreferencesView` (persists only the boolean toggle).
/// - **Generic counts only**: renders strictly `PiPStatusDisplaySnapshot` fixed templates
///   (`"Approval Needed"`, `"Coding Agent · Running 1m 10s"`, `"CI Build · Failed"`) — never
///   prompts, commands, session titles, repo/branch names, diffs, or terminal output.
/// - **Immediate teardown**: hides and clears snapshot immediately whenever idle, App Lock
///   engages, logged out, server switches/deletes, feature is disabled, or app terminates.
@MainActor
public final class MacFloatingMiniMonitorController: ObservableObject {
    public static let shared = MacFloatingMiniMonitorController()

    @Published public private(set) var isFeatureEnabled: Bool
    @Published public private(set) var isPanelVisible: Bool = false
    @Published public private(set) var canShowPanel: Bool = false
    @Published public private(set) var currentSnapshot: PiPStatusDisplaySnapshot?

    public var onActivateTone: ((PiPStatusTone) -> Void)?

    private let preferences: MacFloatingMiniMonitorPreferenceStore
    private var stateMachine: MacFloatingMiniMonitorStateMachine
    private var panel: FloatingMiniMonitorPanel?
    private var tickerTask: Task<Void, Never>?
    private var hasPositionedPanel = false

    public init(preferences: MacFloatingMiniMonitorPreferenceStore = MacFloatingMiniMonitorPreferenceStore()) {
        self.preferences = preferences
        let enabled = preferences.isEnabled
        self.isFeatureEnabled = enabled
        self.stateMachine = MacFloatingMiniMonitorStateMachine(
            isFeatureEnabled: enabled,
            isAuthenticated: false,
            isLocked: false
        )
        syncPublishedFlags()
    }

    /// Toggles the opt-in Settings preference (default OFF).
    /// Disabling immediately tears down the floating panel.
    public func setFeatureEnabled(_ enabled: Bool, isLocked: Bool) {
        guard !isLocked || !enabled else { return }
        preferences.setEnabled(enabled)
        isFeatureEnabled = enabled
        _ = stateMachine.setFeatureEnabled(enabled, activateIfPossible: true)
        reconcilePanel()
    }

    /// Explicit user toggle from Menu Bar or Navigation menu.
    @discardableResult
    public func setPanelPinned(_ active: Bool) -> Bool {
        let running = stateMachine.setPanelPinned(active)
        reconcilePanel(bringToFront: active && running)
        return running
    }

    /// Explicit user toggle from the WebView "PiP Monitor" button (`setPiPMonitor`).
    /// Persists the opt-in preference only when the pill is actually eligible to show.
    @discardableResult
    public func handleExplicitWebRequest(_ active: Bool) -> MacFloatingMiniMonitorRequestResult {
        let outcome = stateMachine.handleExplicitWebRequest(active)
        if outcome.didEnableFeature {
            preferences.setEnabled(true)
            isFeatureEnabled = true
        }
        reconcilePanel(bringToFront: active && outcome.result == .shown)
        if outcome.result == .shown && !isPanelVisible {
            return .deniedIdle
        }
        return outcome.result
    }

    public func togglePanel() {
        _ = setPanelPinned(!stateMachine.shouldShowPanel)
    }

    public func setLocked(_ locked: Bool) {
        stateMachine.setLocked(locked)
        reconcilePanel()
    }

    public func setAuthenticated(_ authenticated: Bool) {
        stateMachine.setAuthenticated(authenticated)
        reconcilePanel()
    }

    public func applyStatus(_ payload: PiPStatusSyncPayload, now: Date = Date()) {
        stateMachine.applyStatus(payload, nowEpochSec: Int(now.timeIntervalSince1970))
        reconcilePanel()
    }

    public func applyNavCounts(runningAgents: Int, pendingApprovals: Int, now: Date = Date()) {
        stateMachine.applyNavCounts(
            runningAgents: runningAgents,
            pendingApprovals: pendingApprovals,
            nowEpochSec: Int(now.timeIntervalSince1970)
        )
        reconcilePanel()
    }

    public func applySummary(
        snapshot: WidgetSummarySnapshot?,
        livePendingApprovals: Int? = nil,
        liveFailedCI: Int? = nil,
        now: Date = Date()
    ) {
        stateMachine.applySummary(
            snapshot: snapshot,
            livePendingApprovals: livePendingApprovals,
            liveFailedCI: liveFailedCI,
            nowEpochSec: Int(now.timeIntervalSince1970)
        )
        reconcilePanel()
    }

    public func resetOnServerSwitchOrDelete() {
        stateMachine.resetOnServerSwitchOrDelete()
        reconcilePanel()
    }

    /// Immediately tears down the panel and stops all timers (used on lock, logout, termination).
    public func teardown() {
        _ = stateMachine.setPanelPinned(false)
        teardownPanelRuntime()
        syncPublishedFlags()
    }

    // MARK: - Panel Lifecycle

    private func reconcilePanel(bringToFront: Bool = false) {
        syncPublishedFlags()
        guard stateMachine.shouldShowPanel else {
            teardownPanelRuntime()
            return
        }
        refreshSnapshot()
        guard currentSnapshot != nil else {
            teardownPanelRuntime()
            return
        }
        let panel = ensurePanel()
        if !hasPositionedPanel {
            positionPanelDefaultCorner(panel)
            hasPositionedPanel = true
        }
        if !panel.isVisible || bringToFront {
            panel.orderFrontRegardless()
        }
        startTickerIfNeeded()
        isPanelVisible = true
    }

    private func teardownPanelRuntime() {
        tickerTask?.cancel()
        tickerTask = nil
        currentSnapshot = nil
        if let panel, panel.isVisible {
            panel.orderOut(nil)
        }
        isPanelVisible = false
    }

    private func startTickerIfNeeded() {
        guard tickerTask == nil else { return }
        tickerTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self else { break }
                guard self.stateMachine.shouldShowPanel else {
                    self.teardownPanelRuntime()
                    self.syncPublishedFlags()
                    break
                }
                self.refreshSnapshot()
            }
        }
    }

    private func refreshSnapshot() {
        let nowSec = Int(Date().timeIntervalSince1970)
        guard let snap = stateMachine.displaySnapshot(nowEpochSec: nowSec) else {
            teardownPanelRuntime()
            syncPublishedFlags()
            return
        }
        currentSnapshot = snap
    }

    private func syncPublishedFlags() {
        canShowPanel = stateMachine.canShowPanel
        if !stateMachine.shouldShowPanel {
            currentSnapshot = nil
            isPanelVisible = false
        }
    }

    private func ensurePanel() -> FloatingMiniMonitorPanel {
        if let panel {
            return panel
        }
        let size = NSSize(width: 284, height: 64)
        let newPanel = FloatingMiniMonitorPanel(contentRect: NSRect(origin: .zero, size: size))
        let effectView = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.wantsLayer = true
        effectView.layer?.cornerRadius = 16
        effectView.layer?.masksToBounds = true
        effectView.autoresizingMask = [.width, .height]

        let rootView = MacFloatingMiniMonitorPillView(
            controller: self,
            onActivate: { [weak self] tone in
                self?.onActivateTone?(tone)
            },
            onClose: { [weak self] in
                self?.teardown()
            }
        )
        let hosting = NSHostingView(rootView: rootView)
        hosting.frame = effectView.bounds
        hosting.autoresizingMask = [.width, .height]
        effectView.addSubview(hosting)

        newPanel.contentView = effectView
        self.panel = newPanel
        return newPanel
    }

    private func positionPanelDefaultCorner(_ panel: NSPanel) {
        let screen = NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else {
            panel.center()
            return
        }
        let size = panel.frame.size
        let x = visible.maxX - size.width - 20
        let y = visible.maxY - size.height - 20
        panel.setFrameOrigin(NSPoint(x: round(x), y: round(y)))
    }
}

private struct MacFloatingMiniMonitorPillView: View {
    @ObservedObject var controller: MacFloatingMiniMonitorController
    let onActivate: (PiPStatusTone) -> Void
    let onClose: () -> Void

    var body: some View {
        Group {
            if let snapshot = controller.currentSnapshot {
                HStack(spacing: 10) {
                    RoundedRectangle(cornerRadius: 2)
                        .fill(toneColor(snapshot.tone))
                        .frame(width: 4, height: 34)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(toneColor(snapshot.tone))
                                .frame(width: 7, height: 7)
                            Text(snapshot.headline)
                                .font(.system(size: 12.5, weight: .semibold))
                                .monospacedDigit()
                                .lineLimit(1)
                        }
                        Text(snapshot.subtitle)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        onActivate(snapshot.tone)
                    }

                    Spacer(minLength: 4)

                    if snapshot.badgeCount > 0 {
                        Text(snapshot.badgeCount > 99 ? "99+" : "\(snapshot.badgeCount)")
                            .font(.system(size: 11, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(toneColor(snapshot.tone), in: Capsule())
                            .onTapGesture {
                                onActivate(snapshot.tone)
                            }
                    }

                    Button(action: onClose) {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Hide Floating Mini-Monitor")
                    .accessibilityLabel("Hide Floating Mini-Monitor")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(toneColor(snapshot.tone).opacity(0.35), lineWidth: 1)
                )
                .accessibilityElement(children: .combine)
                .accessibilityLabel("PocketAgent status: \(snapshot.headline), \(snapshot.subtitle)")
            } else {
                Color.clear
            }
        }
    }

    private func toneColor(_ tone: PiPStatusTone) -> Color {
        switch tone {
        case .approval, .failed: return .red
        case .running: return .blue
        case .passed: return .green
        }
    }
}
#endif
