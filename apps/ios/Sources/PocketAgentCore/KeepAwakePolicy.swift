import Foundation

/// Foundation-only reference-counted lease state machine governing
/// `UIApplication.shared.isIdleTimerDisabled` (PA-350).
///
/// Leases come from two sources:
/// 1. The user's explicit **Keep Screen Awake** toggle in `ServerSwitcherView`
///    (default off; resets cleanly on App Lock, whole-app background, logout,
///    or active server switch/deletion).
/// 2. Optional per-scene web leases via `setKeepAwake(active)` (used strictly
///    while a voice session is live or when the user enables Keep Awake on a
///    live terminal or build watch).
///
/// Invariants:
/// - `shouldDisableIdleTimer` is ALWAYS `false` while locked, whole-app
///   backgrounded, or offline (`!isNetworkConnected`).
/// - Web leases requested by open scenes are retained strictly in memory across
///   temporary interruptions (App Lock, whole-app background, offline blips) so
///   the idle timer automatically re-applies once unlocked, foregrounded, and
///   back online (defer, don't drop).
/// - Closing/backgrounding one iPad scene releases only that scene's own lease
///   and never disturbs other visible windows or the user toggle.
/// - Logout, server switch, server deletion, and scene teardown permanently
///   delete affected leases so stale leases can never resurrect.
public struct KeepAwakeState: Equatable, Sendable {
    public private(set) var userToggleEnabled: Bool = false
    public private(set) var webLeaseOwners: Set<UUID> = []
    public private(set) var webLeaseProfiles: [UUID: UUID] = [:]
    public private(set) var nativeLeaseOwners: Set<UUID> = []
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

    /// Number of currently requested in-memory web leases across open scenes
    /// (including leases temporarily suspended while locked, backgrounded, or offline).
    public var requestedWebLeaseCount: Int {
        webLeaseOwners.count
    }

    /// Number of effective active leases currently holding the idle timer disabled.
    public var activeLeaseCount: Int {
        guard canEnable else { return 0 }
        return (userToggleEnabled ? 1 : 0) + webLeaseOwners.count + nativeLeaseOwners.count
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

    /// Records or releases a per-scene web keep-awake lease.
    ///
    /// Recording `active == true` while locked, backgrounded, or offline retains
    /// the requested lease strictly in memory without disabling the idle timer
    /// until conditions recover (unlock + foreground + online). Calling
    /// `active == false` always removes the lease immediately even while locked.
    @discardableResult
    public mutating func setWebLease(
        _ active: Bool,
        for ownerID: UUID,
        profileID: UUID? = nil
    ) -> Bool {
        if active {
            webLeaseOwners.insert(ownerID)
            if let profileID {
                webLeaseProfiles[ownerID] = profileID
            } else {
                webLeaseProfiles.removeValue(forKey: ownerID)
            }
        } else {
            webLeaseOwners.remove(ownerID)
            webLeaseProfiles.removeValue(forKey: ownerID)
        }
        return shouldDisableIdleTimer
    }

    /// Releases only a single scene's web lease (e.g. scene teardown, process
    /// crash, per-scene load error, or minimizing one iPad window) without
    /// affecting other windows or the user toggle.
    @discardableResult
    public mutating func releaseWebOwner(_ ownerID: UUID) -> Bool {
        webLeaseOwners.remove(ownerID)
        webLeaseProfiles.removeValue(forKey: ownerID)
        return shouldDisableIdleTimer
    }

    /// Acquires or releases a native overlay keep-awake lease (e.g. full-screen Voice Mode).
    @discardableResult
    public mutating func setNativeLease(_ active: Bool, for ownerID: UUID) -> Bool {
        if active {
            nativeLeaseOwners.insert(ownerID)
        } else {
            nativeLeaseOwners.remove(ownerID)
        }
        return shouldDisableIdleTimer
    }

    /// Updates App Lock state. Locking immediately re-enables the idle timer and
    /// resets the manual user toggle, while retaining requested web leases in
    /// memory so unlocking restores them automatically.
    @discardableResult
    public mutating func setLocked(_ locked: Bool) -> Bool {
        isLocked = locked
        if locked {
            userToggleEnabled = false
            nativeLeaseOwners.removeAll()
        }
        return shouldDisableIdleTimer
    }

    /// Updates app-level background state (`UIApplication.didEnterBackground` /
    /// `willEnterForeground` / `didBecomeActive`). Whole-app backgrounding
    /// immediately re-enables the idle timer and resets the manual user toggle,
    /// while retaining requested web leases in memory for foreground recovery.
    @discardableResult
    public mutating func setBackgrounded(_ backgrounded: Bool) -> Bool {
        isBackgrounded = backgrounded
        if backgrounded {
            userToggleEnabled = false
        }
        return shouldDisableIdleTimer
    }

    /// Updates network connectivity state. Going offline immediately re-enables
    /// the idle timer while retaining requested leases in memory so brief
    /// network blips recover cleanly once back online.
    @discardableResult
    public mutating func setNetworkConnected(_ connected: Bool) -> Bool {
        isNetworkConnected = connected
        return shouldDisableIdleTimer
    }

    /// Permanently clears leases on logout for the affected scene/profile.
    @discardableResult
    public mutating func handleLogout(
        ownerID: UUID? = nil,
        profileID: UUID? = nil
    ) -> Bool {
        userToggleEnabled = false
        nativeLeaseOwners.removeAll()
        if let ownerID {
            webLeaseOwners.remove(ownerID)
            webLeaseProfiles.removeValue(forKey: ownerID)
        }
        if let profileID {
            removeOwners(forProfileID: profileID)
        } else if ownerID == nil {
            webLeaseOwners.removeAll()
            webLeaseProfiles.removeAll()
        }
        return shouldDisableIdleTimer
    }

    /// Permanently clears leases belonging to the switched-away server profile
    /// and resets the manual user toggle.
    @discardableResult
    public mutating func handleServerSwitched(from previousProfileID: UUID? = nil) -> Bool {
        userToggleEnabled = false
        nativeLeaseOwners.removeAll()
        if let previousProfileID {
            removeOwners(forProfileID: previousProfileID)
        } else {
            webLeaseOwners.removeAll()
            webLeaseProfiles.removeAll()
        }
        return shouldDisableIdleTimer
    }

    /// Permanently clears leases belonging to a deleted server profile.
    @discardableResult
    public mutating func handleServerDeleted(
        profileID: UUID,
        wasActiveProfile: Bool = false,
        remainingProfilesEmpty: Bool = false
    ) -> Bool {
        removeOwners(forProfileID: profileID)
        if wasActiveProfile || remainingProfilesEmpty {
            userToggleEnabled = false
            nativeLeaseOwners.removeAll()
        }
        return shouldDisableIdleTimer
    }

    private mutating func removeOwners(forProfileID profileID: UUID) {
        let matchingOwners = webLeaseProfiles.compactMap { owner, storedProfile in
            storedProfile == profileID ? owner : nil
        }
        for owner in matchingOwners {
            webLeaseOwners.remove(owner)
            webLeaseProfiles.removeValue(forKey: owner)
        }
    }
}
