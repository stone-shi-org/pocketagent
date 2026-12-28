#if os(macOS)
import Combine
import Foundation
import PocketAgentCore

/// Manages macOS idle-display-sleep prevention via `ProcessInfo.beginActivity`
/// backed by Foundation-only reference-counted `KeepAwakeState` (PA-417).
///
/// Always releases the assertion when locked, offline, logged out, or when no
/// active leases remain. Requested web leases remain tracked across temporary
/// lock/offline interruptions and automatically resume once conditions recover.
@MainActor
public final class MacKeepAwakeManager: ObservableObject {
    public static let shared = MacKeepAwakeManager()

    @Published public private(set) var isUserToggleEnabled: Bool = false
    @Published public private(set) var isAssertionActive: Bool = false
    @Published public private(set) var canEnable: Bool = true
    @Published public private(set) var activeLeaseCount: Int = 0

    private var state: KeepAwakeState
    nonisolated(unsafe) private var activityToken: NSObjectProtocol?

    public init(isLocked: Bool = false, isNetworkConnected: Bool = true) {
        self.state = KeepAwakeState(
            isLocked: isLocked,
            isBackgrounded: false,
            isNetworkConnected: isNetworkConnected
        )
        applyState()
    }

    deinit {
        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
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
        let shouldHold = state.shouldDisableIdleTimer
        isUserToggleEnabled = state.userToggleEnabled
        canEnable = state.canEnable
        activeLeaseCount = state.activeLeaseCount
        isAssertionActive = shouldHold

        if shouldHold && activityToken == nil {
            activityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleDisplaySleepDisabled, .idleSystemSleepDisabled, .userInitiated],
                reason: "PocketAgent active session keep-awake lease"
            )
        } else if !shouldHold, let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }
    }
}
#endif
