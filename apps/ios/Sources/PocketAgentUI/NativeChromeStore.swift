#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import UIKit

/// Scene-scoped observable state driving PA-348's native SwiftUI glass chrome:
/// `NativeBottomDockView`, `ApprovalBannerView`, `VoiceHUDView`, and
/// `LiveStatusPillView`.
///
/// All visibility and queue invariants delegate directly to the Foundation-only
/// state machines in `PocketAgentCore/NativeChrome.swift`, keeping every rule
/// unit-testable without UIKit.
@MainActor
public final class NativeChromeStore: ObservableObject {
    @Published public private(set) var dock: NativeDockStateMachine
    @Published public private(set) var approvals = NativeApprovalBannerQueue()
    @Published public private(set) var voice = NativeVoiceHUDStateMachine()
    @Published public private(set) var voiceMode = VoiceModeState()
    @Published public private(set) var livePill: NativeLiveStatusPillStateMachine
    @Published public private(set) var isLocked: Bool
    @Published public private(set) var isDockSuppressedForWideLayout = false
    @Published public private(set) var terminalTrackpadEnabled = false
    @Published public private(set) var terminalTrackpadMode: TerminalTrackpadScrollMode = .arrows

    public var onDockVisibilityChanged: ((Bool) -> Void)?
    public var onTerminalMacroBarVisibilityChanged: ((Bool) -> Void)?
    public var onVoiceNowPlayingChanged: ((VoiceNowPlayingSnapshot?) -> Void)?

    private let voiceModeKeepAwakeID = UUID()
    nonisolated(unsafe) private var keyboardObservers: [NSObjectProtocol] = []

    public init(
        isIPad: Bool = UIDevice.current.userInterfaceIdiom == .pad,
        isPresentedAsSheet: Bool = false,
        isLocked: Bool = false
    ) {
        self.isLocked = isLocked
        self.dock = NativeDockStateMachine(
            isLocked: isLocked,
            isPresentedAsSheet: isPresentedAsSheet
        )
        self.livePill = NativeLiveStatusPillStateMachine(
            isIPad: isIPad,
            isLocked: isLocked
        )
        installKeyboardObservers()
    }

    deinit {
        for observer in keyboardObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    public func teardown() {
        for observer in keyboardObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        keyboardObservers.removeAll()
        KeepAwakeManager.shared.setNativeLease(false, for: voiceModeKeepAwakeID)
        resetStateOnLogoutOrServerSwitch()
    }

    public var currentApprovalBanner: ApprovalBannerPayload? {
        approvals.currentBanner(isLocked: isLocked)
    }

    public var additionalApprovalCount: Int {
        approvals.additionalQueuedCount(isLocked: isLocked)
    }

    public var isVoiceHUDVisible: Bool {
        voice.isHUDVisible(isLocked: isLocked) && !voiceMode.isPresented
    }

    public var isVoiceModePresented: Bool {
        voiceMode.isPresented && !isLocked
    }

    /// True only when the floating bottom dock is active in `NativeDockStateMachine`
    /// AND not suppressed by the wide iPad shell (where the sidebar and toolbar replace it).
    public var isEffectiveDockVisible: Bool {
        !isDockSuppressedForWideLayout && dock.isVisible
    }

    /// Mirrors `isEffectiveDockVisible` so the web page clears `data-native-dock`
    /// whenever the wide iPad layout hides the bottom dock.
    public var shouldReserveDockBottomInset: Bool {
        !isDockSuppressedForWideLayout && dock.shouldReserveBottomInset
    }

    public func setDockSuppressedForWideLayout(_ suppressed: Bool) {
        guard isDockSuppressedForWideLayout != suppressed else { return }
        let oldDockVisible = shouldReserveDockBottomInset
        isDockSuppressedForWideLayout = suppressed
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
    }

    /// True strictly on PTY terminal routes while authenticated, loaded, and unlocked (PA-362).
    public var isTerminalMacroBarVisible: Bool {
        dock.nav.routeKind == .terminal
            && dock.isAuthenticated
            && !isLocked
            && !dock.hasLoadError
            && !dock.isPresentedAsSheet
    }

    public func setTerminalTrackpad(enabled: Bool, mode: TerminalTrackpadScrollMode? = nil) {
        if let mode {
            terminalTrackpadMode = mode
        }
        if enabled && isTerminalMacroBarVisible && AppLockPolicy.allowsTerminalTrackpad(isLocked: isLocked) {
            terminalTrackpadEnabled = true
        } else {
            terminalTrackpadEnabled = false
        }
    }

    @discardableResult
    public func openVoiceMode(
        mode: NativeVoiceMode? = nil,
        hostLabel: String? = nil
    ) -> Bool {
        let opened = voiceMode.open(mode: mode ?? voice.voice.mode, hostLabel: hostLabel, isLocked: isLocked)
        syncVoiceModeKeepAwakeLease()
        return opened
    }

    public func dismissVoiceMode() {
        voiceMode.dismiss()
        syncVoiceModeKeepAwakeLease()
    }

    public func endVoiceModeSession() -> NativeChromeActionPayload? {
        let action = voiceMode.actionForEndSession(isLocked: isLocked)
        syncVoiceModeKeepAwakeLease()
        return action
    }

    private func syncVoiceModeKeepAwakeLease() {
        KeepAwakeManager.shared.setNativeLease(
            voiceMode.shouldHoldKeepAwakeLease,
            for: voiceModeKeepAwakeID
        )
    }

    public func setLocked(_ locked: Bool) {
        let wasLocked = isLocked
        guard wasLocked != locked else { return }
        let oldDockVisible = shouldReserveDockBottomInset
        let oldMacroVisible = isTerminalMacroBarVisible

        isLocked = locked
        dock.isLocked = locked
        livePill.isLocked = locked
        voiceMode.setLocked(locked)
        if locked {
            terminalTrackpadEnabled = false
        }
        syncVoiceModeKeepAwakeLease()

        if wasLocked && !locked {
            if approvals.promoteDeferredOnUnlock(isLocked: false) {
                HapticsManager.shared.trigger(.warning, isLocked: false)
            }
        }

        notifyDockVisibilityIfChanged(previous: oldDockVisible)
        notifyMacroBarVisibilityIfChanged(previous: oldMacroVisible)
    }

    public func setHasLoadError(_ hasError: Bool) {
        let oldDockVisible = shouldReserveDockBottomInset
        let oldMacroVisible = isTerminalMacroBarVisible
        dock.hasLoadError = hasError
        livePill.hasLoadError = hasError
        if hasError {
            terminalTrackpadEnabled = false
        }
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
        notifyMacroBarVisibilityIfChanged(previous: oldMacroVisible)
    }

    public func setAuthenticated(_ authenticated: Bool) {
        let oldDockVisible = shouldReserveDockBottomInset
        let oldMacroVisible = isTerminalMacroBarVisible
        if authenticated {
            dock.isAuthenticated = true
            livePill.isAuthenticated = true
        } else {
            resetStateOnLogoutOrServerSwitch()
        }
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
        notifyMacroBarVisibilityIfChanged(previous: oldMacroVisible)
    }

    public func applyNavState(_ payload: NavStateSyncPayload) {
        let oldDockVisible = shouldReserveDockBottomInset
        let oldMacroVisible = isTerminalMacroBarVisible
        if payload.showDock || payload.routeKind != .other || payload.pendingApprovals > 0 || payload.runningAgents > 0 {
            dock.isAuthenticated = true
            livePill.isAuthenticated = true
        }
        dock.nav = payload
        livePill.nav = payload
        if payload.routeKind != .terminal {
            terminalTrackpadEnabled = false
        }
        voiceMode.syncPendingApprovalsCount(payload.pendingApprovals, isLocked: isLocked)
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
        notifyMacroBarVisibilityIfChanged(previous: oldMacroVisible)
    }

    public func applyShowApprovalBanner(_ payload: ApprovalBannerPayload) {
        let result = approvals.enqueue(payload, isLocked: isLocked)
        let voiceHaptic = voiceMode.notePendingApprovalArrived(isLocked: isLocked)
        if result == .presented && !isLocked {
            HapticsManager.shared.trigger(.warning, isLocked: false)
        } else if let voiceHaptic, !isLocked {
            HapticsManager.shared.trigger(voiceHaptic.hapticStyle, isLocked: false)
        }
    }

    public func applyDismissApprovalBanner(_ payload: DismissApprovalBannerPayload) {
        approvals.dismiss(approvalID: payload.approvalId)
    }

    public func applyVoiceState(_ payload: VoiceStateSyncPayload) {
        voice.applyVoiceSync(payload)
        if let haptic = voiceMode.applyVoiceState(payload, isLocked: isLocked) {
            HapticsManager.shared.trigger(haptic.hapticStyle, isLocked: isLocked)
        }
        syncVoiceModeKeepAwakeLease()
        onVoiceNowPlayingChanged?(voice.nowPlayingSnapshot)
    }

    public func applyAudioLease(_ active: Bool) {
        voice.setAudioLease(active)
        if !active {
            _ = voiceMode.applyVoiceState(.inactive, isLocked: isLocked)
            syncVoiceModeKeepAwakeLease()
        }
        onVoiceNowPlayingChanged?(voice.nowPlayingSnapshot)
    }

    public func setLivePillCollapsed(_ collapsed: Bool) {
        livePill.isCollapsed = collapsed
    }

    public func dismissCurrentApprovalLocally() {
        _ = approvals.dismissCurrentLocallyWithoutDecision(isLocked: isLocked)
    }

    public func triggerApprovalDecision(_ decision: NativeApprovalBannerDecision) -> NativeChromeActionPayload? {
        approvals.triggerDecision(decision, isLocked: isLocked)
    }

    public func resetStateOnLogoutOrServerSwitch() {
        let oldDockVisible = shouldReserveDockBottomInset
        let oldMacroVisible = isTerminalMacroBarVisible
        dock.clearOnLogoutOrServerSwitch()
        approvals.clearAll()
        voice.clearAll()
        voiceMode.handleServerSwitched()
        terminalTrackpadEnabled = false
        syncVoiceModeKeepAwakeLease()
        livePill.clearOnLogoutOrServerSwitch()
        onVoiceNowPlayingChanged?(nil)
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
        notifyMacroBarVisibilityIfChanged(previous: oldMacroVisible)
    }

    private func notifyDockVisibilityIfChanged(previous: Bool) {
        let current = shouldReserveDockBottomInset
        if current != previous {
            onDockVisibilityChanged?(current)
        }
    }

    private func notifyMacroBarVisibilityIfChanged(previous: Bool) {
        let current = isTerminalMacroBarVisible
        if current != previous {
            onTerminalMacroBarVisibilityChanged?(current)
        }
    }

    private func setKeyboardVisible(_ visible: Bool) {
        guard dock.isKeyboardVisible != visible else { return }
        let oldDockVisible = shouldReserveDockBottomInset
        dock.isKeyboardVisible = visible
        notifyDockVisibilityIfChanged(previous: oldDockVisible)
    }

    private func installKeyboardObservers() {
        let center = NotificationCenter.default
        let willShow = center.addObserver(
            forName: UIResponder.keyboardWillShowNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let height = (notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue.height ?? 0
            // Ignore tiny hardware-keyboard shortcut-bar-only heights (< 80 pt) on iPad
            // so the floating glass dock only collapses when a real soft keyboard opens.
            let isSoftKeyboard = height >= 80
            Task { @MainActor [weak self] in
                guard let self, isSoftKeyboard else { return }
                self.setKeyboardVisible(true)
            }
        }
        let willHide = center.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.setKeyboardVisible(false)
            }
        }
        keyboardObservers = [willShow, willHide]
    }
}
#endif
