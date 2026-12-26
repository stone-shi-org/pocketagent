#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import UIKit

/// Manages `UIApplication.shared.isIdleTimerDisabled` using reference-counted
/// leases backed by `KeepAwakeState` (PA-350).
///
/// Observes app-level `UIApplication` background/foreground notifications (not
/// per-scene `scenePhase`) so minimizing or closing one iPad Stage Manager
/// window never disrupts Keep Awake in another visible window. Always
/// re-enables the idle timer while locked, whole-app backgrounded, or offline,
/// while retaining requested web leases in memory so unlock / foreground /
/// reconnect restores them automatically.
@MainActor
public final class KeepAwakeManager: ObservableObject {
    public static let shared = KeepAwakeManager()

    @Published public private(set) var isUserToggleEnabled: Bool = false
    @Published public private(set) var isIdleTimerDisabled: Bool = false
    @Published public private(set) var canEnable: Bool = true
    @Published public private(set) var activeLeaseCount: Int = 0

    private var state: KeepAwakeState
    nonisolated(unsafe) private var lifecycleObservers: [NSObjectProtocol] = []

    public init() {
        self.state = KeepAwakeState(
            isBackgrounded: UIApplication.shared.applicationState == .background
        )
        installLifecycleObservers()
        applyState()
    }

    deinit {
        for observer in lifecycleObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    public func setUserToggle(_ enabled: Bool) {
        state.setUserToggle(enabled)
        applyState()
    }

    public func setWebLease(_ active: Bool, for ownerID: UUID, profileID: UUID? = nil) {
        state.setWebLease(active, for: ownerID, profileID: profileID)
        applyState()
    }

    public func setNativeLease(_ active: Bool, for ownerID: UUID) {
        state.setNativeLease(active, for: ownerID)
        applyState()
    }

    public func releaseWebOwner(_ ownerID: UUID) {
        state.releaseWebOwner(ownerID)
        applyState()
    }

    public func setLocked(_ locked: Bool) {
        state.setLocked(locked)
        applyState()
    }

    public func setBackgrounded(_ backgrounded: Bool) {
        state.setBackgrounded(backgrounded)
        applyState()
    }

    public func setNetworkConnected(_ connected: Bool) {
        state.setNetworkConnected(connected)
        applyState()
    }

    public func handleLogout(ownerID: UUID? = nil, profileID: UUID? = nil) {
        state.handleLogout(ownerID: ownerID, profileID: profileID)
        applyState()
    }

    public func handleServerSwitched(from previousProfileID: UUID? = nil) {
        state.handleServerSwitched(from: previousProfileID)
        applyState()
    }

    public func handleServerDeleted(
        profileID: UUID,
        wasActiveProfile: Bool = false,
        remainingProfilesEmpty: Bool = false
    ) {
        state.handleServerDeleted(
            profileID: profileID,
            wasActiveProfile: wasActiveProfile,
            remainingProfilesEmpty: remainingProfilesEmpty
        )
        applyState()
    }

    private func applyState() {
        let shouldDisable = state.shouldDisableIdleTimer
        isUserToggleEnabled = state.userToggleEnabled
        canEnable = state.canEnable
        activeLeaseCount = state.activeLeaseCount
        isIdleTimerDisabled = shouldDisable
        if UIApplication.shared.isIdleTimerDisabled != shouldDisable {
            UIApplication.shared.isIdleTimerDisabled = shouldDisable
        }
    }

    private func installLifecycleObservers() {
        let center = NotificationCenter.default
        let didEnterBackground = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.setBackgrounded(true)
            }
        }
        let willEnterForeground = center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.setBackgrounded(false)
            }
        }
        let didBecomeActive = center.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.setBackgrounded(false)
            }
        }
        lifecycleObservers = [didEnterBackground, willEnterForeground, didBecomeActive]
    }
}
#endif
