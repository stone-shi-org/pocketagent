package com.shifamily.pocketagent.core

/**
 * Pure-JVM reference-counted lease state machine governing
 * `WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON` (PA-377, mirrors iOS `KeepAwakePolicy.swift`).
 *
 * Leases come from two primary sources (plus optional native overlay leases):
 * 1. The user's explicit **Keep Screen Awake** toggle in `ServerSwitcherSheet`
 *    (default OFF; resets cleanly on App Lock, whole-app background, logout, or
 *    active server switch/deletion).
 * 2. Optional per-window web leases via `setKeepAwake(active)` (used strictly while a
 *    voice session is live or when the user enables Keep Awake on a live terminal or CI watch).
 *
 * Invariants:
 * - [shouldKeepScreenOn] is ALWAYS `false` while locked, whole-app backgrounded, or offline.
 * - Web leases requested by open windows are retained strictly in memory across temporary
 *   interruptions (App Lock, whole-app background, offline blips) so `FLAG_KEEP_SCREEN_ON`
 *   automatically restores once unlocked, foregrounded, and back online (defer, don't drop).
 * - Closing/failing one multi-window Activity releases only that window's own lease and
 *   never disturbs other visible windows or the user toggle.
 * - Logout, server switch, server deletion, and window teardown permanently delete
 *   affected leases so stale leases can never resurrect.
 */
data class KeepAwakeState(
    val userToggleEnabled: Boolean = false,
    val webLeaseOwners: Set<String> = emptySet(),
    val webLeaseProfiles: Map<String, String> = emptyMap(),
    val nativeLeaseOwners: Set<String> = emptySet(),
    val isLocked: Boolean = false,
    val isBackgrounded: Boolean = false,
    val isNetworkConnected: Boolean = true,
) {
    val canEnable: Boolean
        get() = !isLocked && !isBackgrounded && isNetworkConnected

    /** Number of currently requested in-memory web leases (including temporarily deferred ones). */
    val requestedWebLeaseCount: Int
        get() = webLeaseOwners.size

    /** Number of effective active leases currently holding `FLAG_KEEP_SCREEN_ON`. */
    val activeLeaseCount: Int
        get() {
            if (!canEnable) return 0
            return (if (userToggleEnabled) 1 else 0) + webLeaseOwners.size + nativeLeaseOwners.size
        }

    val shouldKeepScreenOn: Boolean
        get() = activeLeaseCount > 0

    fun withUserToggle(enabled: Boolean): KeepAwakeState =
        if (enabled && !canEnable) {
            copy(userToggleEnabled = false)
        } else {
            copy(userToggleEnabled = enabled)
        }

    /**
     * Records or releases a per-window web keep-awake lease.
     *
     * Recording `active == true` while locked, backgrounded, or offline retains the requested
     * lease strictly in memory without enabling `FLAG_KEEP_SCREEN_ON` until conditions recover
     * (unlock + foreground + online). Calling `active == false` always removes the lease
     * immediately even while locked.
     */
    fun withWebLease(
        active: Boolean,
        ownerId: String,
        profileId: String? = null,
    ): KeepAwakeState = if (active) {
        val nextOwners = webLeaseOwners + ownerId
        val nextProfiles = if (profileId != null) {
            webLeaseProfiles + (ownerId to profileId)
        } else {
            webLeaseProfiles - ownerId
        }
        copy(webLeaseOwners = nextOwners, webLeaseProfiles = nextProfiles)
    } else {
        copy(
            webLeaseOwners = webLeaseOwners - ownerId,
            webLeaseProfiles = webLeaseProfiles - ownerId,
        )
    }

    /**
     * Releases only a single window's web lease (e.g. window destroy or load error)
     * without affecting other windows or the manual user toggle.
     */
    fun withoutWebOwner(ownerId: String): KeepAwakeState = copy(
        webLeaseOwners = webLeaseOwners - ownerId,
        webLeaseProfiles = webLeaseProfiles - ownerId,
    )

    /** Acquires or releases a native overlay keep-awake lease (e.g. full-screen Voice Mode). */
    fun withNativeLease(active: Boolean, ownerId: String): KeepAwakeState =
        copy(
            nativeLeaseOwners = if (active) nativeLeaseOwners + ownerId else nativeLeaseOwners - ownerId,
        )

    /**
     * Updates App Lock state. Locking immediately releases `FLAG_KEEP_SCREEN_ON`, resets the
     * manual user toggle, and clears native overlay leases while retaining requested web leases
     * in memory so unlocking restores them automatically.
     */
    fun withLocked(locked: Boolean): KeepAwakeState = if (locked) {
        copy(
            isLocked = true,
            userToggleEnabled = false,
            nativeLeaseOwners = emptySet(),
        )
    } else {
        copy(isLocked = false)
    }

    /**
     * Updates whole-app background state (`ProcessLifecycleOwner` `ON_STOP` / `ON_START`).
     * Whole-app backgrounding immediately releases `FLAG_KEEP_SCREEN_ON` and resets the manual
     * user toggle while retaining requested web leases in memory for foreground recovery.
     */
    fun withBackgrounded(backgrounded: Boolean): KeepAwakeState = if (backgrounded) {
        copy(
            isBackgrounded = true,
            userToggleEnabled = false,
        )
    } else {
        copy(isBackgrounded = false)
    }

    /**
     * Updates network connectivity state. Going offline immediately releases
     * `FLAG_KEEP_SCREEN_ON` while retaining requested leases in memory so brief network blips
     * recover cleanly once back online.
     */
    fun withNetworkConnected(connected: Boolean): KeepAwakeState =
        copy(isNetworkConnected = connected)

    /** Permanently clears leases on logout for the affected window/profile. */
    fun onLogout(
        ownerId: String? = null,
        profileId: String? = null,
    ): KeepAwakeState {
        var nextOwners = webLeaseOwners
        var nextProfiles = webLeaseProfiles
        if (ownerId != null) {
            nextOwners = nextOwners - ownerId
            nextProfiles = nextProfiles - ownerId
        }
        if (profileId != null) {
            val matching = nextProfiles.filterValues { it == profileId }.keys
            nextOwners = nextOwners - matching
            nextProfiles = nextProfiles - matching
        } else if (ownerId == null) {
            nextOwners = emptySet()
            nextProfiles = emptyMap()
        }
        return copy(
            userToggleEnabled = false,
            nativeLeaseOwners = emptySet(),
            webLeaseOwners = nextOwners,
            webLeaseProfiles = nextProfiles,
        )
    }

    /** Permanently clears leases belonging to the switched-away server profile and resets the user toggle. */
    fun onServerSwitched(previousProfileId: String? = null): KeepAwakeState {
        val (nextOwners, nextProfiles) = if (previousProfileId != null) {
            val matching = webLeaseProfiles.filterValues { it == previousProfileId }.keys
            (webLeaseOwners - matching) to (webLeaseProfiles - matching)
        } else {
            emptySet<String>() to emptyMap<String, String>()
        }
        return copy(
            userToggleEnabled = false,
            nativeLeaseOwners = emptySet(),
            webLeaseOwners = nextOwners,
            webLeaseProfiles = nextProfiles,
        )
    }

    /** Permanently clears leases belonging to a deleted (or origin-edited) server profile. */
    fun onServerDeleted(
        profileId: String,
        wasActiveProfile: Boolean = false,
        remainingProfilesEmpty: Boolean = false,
    ): KeepAwakeState {
        val matching = webLeaseProfiles.filterValues { it == profileId }.keys
        val clearManualAndNative = wasActiveProfile || remainingProfilesEmpty
        return copy(
            userToggleEnabled = if (clearManualAndNative) false else userToggleEnabled,
            nativeLeaseOwners = if (clearManualAndNative) emptySet() else nativeLeaseOwners,
            webLeaseOwners = webLeaseOwners - matching,
            webLeaseProfiles = webLeaseProfiles - matching,
        )
    }
}
