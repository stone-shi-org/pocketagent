import Foundation

/// Foundation-only reference-counted lease state machine governing
/// `UIApplication.shared.isIdleTimerDisabled` (PA-350).
///
/// Leases come from two sources:
/// 1. The user's explicit **Keep Screen Awake** toggle in `ServerSwitcherView`
///    (default off; resets cleanly on App Lock, background, logout, or disconnect).
/// 2. Optional per-scene web leases via `setKeepAwake(active)` (used strictly
///    while a voice session is live or when the user enables Keep Awake on a
///    live terminal or build watch).
///
/// Invariant: `shouldDisableIdleTimer` is ALWAYS `false` while locked,
/// backgrounded, or disconnected, and locking/backgrounding/disconnecting
/// immediately clears active leases so no stale lease can drain the battery.
public struct KeepAwakeState: Equatable, Sendable {
    public private(set) var userToggleEnabled: Bool = false
    public private(set) var webLeaseOwners: Set<UUID> = []
    public private(set) var isLocked: Bool = false
    public private(set) var isBackgrounded: Bool = false
    public private(set) var isNetworkConnected: Bool = true

    public init(
        isLocked: Bool = false,
        isBackgrounded: Bool = false,
        isNetworkConnected: Bool = true
    ) {
        self.isLocked = isLocked
        self.isBackgrounded = isBackgrounded
        self.isNetworkConnected = isNetworkConnected
    }

    public var canEnable: Bool {
        !isLocked && !isBackgrounded && isNetworkConnected
    }

    public var activeLeaseCount: Int {
        guard canEnable else { return 0 }
        return (userToggleEnabled ? 1 : 0) + webLeaseOwners.count
    }

    public var shouldDisableIdleTimer: Bool {
        activeLeaseCount > 0
    }

    @discardableResult
    public mutating func setUserToggle(_ enabled: Bool) -> Bool {
        if enabled {
            guard canEnable else {
                userToggleEnabled = false
                return shouldDisableIdleTimer
            }
            userToggleEnabled = true
        } else {
            userToggleEnabled = false
        }
        return shouldDisableIdleTimer
    }

    @discardableResult
    public mutating func setWebLease(_ active: Bool, for ownerID: UUID) -> Bool {
        if active {
            guard canEnable else {
                webLeaseOwners.remove(ownerID)
                return shouldDisableIdleTimer
            }
            webLeaseOwners.insert(ownerID)
        } else {
            webLeaseOwners.remove(ownerID)
        }
        return shouldDisableIdleTimer
    }

    @discardableResult
    public mutating func releaseWebOwner(_ ownerID: UUID) -> Bool {
        webLeaseOwners.remove(ownerID)
        return shouldDisableIdleTimer
    }

    @discardableResult
    public mutating func setLocked(_ locked: Bool) -> Bool {
        isLocked = locked
        if locked {
            clearAllLeases()
        }
        return shouldDisableIdleTimer
    }

    @discardableResult
    public mutating func setBackgrounded(_ backgrounded: Bool) -> Bool {
        isBackgrounded = backgrounded
        if backgrounded {
            clearAllLeases()
        }
        return shouldDisableIdleTimer
    }

    @discardableResult
    public mutating func setNetworkConnected(_ connected: Bool) -> Bool {
        isNetworkConnected = connected
        if !connected {
            clearAllLeases()
        }
        return shouldDisableIdleTimer
    }

    /// Releases a scene's web lease and clears the user toggle when a session
    /// logs out, hits a load error, or disconnects from its server.
    @discardableResult
    public mutating func handleDisconnectedOrLoggedOut(ownerID: UUID? = nil) -> Bool {
        userToggleEnabled = false
        if let ownerID {
            webLeaseOwners.remove(ownerID)
        } else {
            webLeaseOwners.removeAll()
        }
        return shouldDisableIdleTimer
    }

    private mutating func clearAllLeases() {
        userToggleEnabled = false
        webLeaseOwners.removeAll()
    }
}
