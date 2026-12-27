package com.shifamily.pocketagent.display

import com.shifamily.pocketagent.core.KeepAwakeState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

data class KeepAwakeUiState(
    val isUserToggleEnabled: Boolean = false,
    val shouldKeepScreenOn: Boolean = false,
    val canEnable: Boolean = true,
    val activeLeaseCount: Int = 0,
    val requestedWebLeaseCount: Int = 0,
) {
    companion object {
        fun from(state: KeepAwakeState): KeepAwakeUiState = KeepAwakeUiState(
            isUserToggleEnabled = state.userToggleEnabled,
            shouldKeepScreenOn = state.shouldKeepScreenOn,
            canEnable = state.canEnable,
            activeLeaseCount = state.activeLeaseCount,
            requestedWebLeaseCount = state.requestedWebLeaseCount,
        )
    }
}

/**
 * Process-scoped reference-counted Keep Awake coordinator managing
 * `WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON` across `MainActivity`, `BreakoutActivity`,
 * `ServerSwitcherSheet`'s manual **Keep Screen Awake** toggle (default OFF), and per-window
 * `setKeepAwake(active)` web leases (PA-377, mirrors iOS `KeepAwakeManager.swift`).
 *
 * Driven by app-level `ProcessLifecycleOwner` backgrounding (so multi-window Split-Screen
 * windows remain independent), `AppLockManager`, and `ConnectivityObserver`. Always releases
 * `FLAG_KEEP_SCREEN_ON` while locked, backgrounded, or offline while preserving deferred web
 * leases in memory for automatic restoration on unlock/foreground/reconnect.
 */
class KeepAwakeManager(
    initialState: KeepAwakeState = KeepAwakeState(),
) {
    private val lock = Any()
    private var state: KeepAwakeState = initialState

    private val _uiState = MutableStateFlow(KeepAwakeUiState.from(initialState))
    val uiState: StateFlow<KeepAwakeUiState> = _uiState.asStateFlow()

    val shouldKeepScreenOn: Boolean
        get() = _uiState.value.shouldKeepScreenOn

    fun setUserToggle(enabled: Boolean) = mutate { it.withUserToggle(enabled) }

    fun setWebLease(active: Boolean, ownerId: String, profileId: String? = null) =
        mutate { it.withWebLease(active = active, ownerId = ownerId, profileId = profileId) }

    fun releaseWebOwner(ownerId: String) = mutate { it.withoutWebOwner(ownerId) }

    fun setNativeLease(active: Boolean, ownerId: String) =
        mutate { it.withNativeLease(active = active, ownerId = ownerId) }

    fun setLocked(locked: Boolean) = mutate { it.withLocked(locked) }

    fun setBackgrounded(backgrounded: Boolean) = mutate { it.withBackgrounded(backgrounded) }

    fun setNetworkConnected(connected: Boolean) = mutate { it.withNetworkConnected(connected) }

    fun handleLogout(ownerId: String? = null, profileId: String? = null) =
        mutate { it.onLogout(ownerId = ownerId, profileId = profileId) }

    fun handleServerSwitched(previousProfileId: String? = null) =
        mutate { it.onServerSwitched(previousProfileId = previousProfileId) }

    fun handleServerDeleted(
        profileId: String,
        wasActiveProfile: Boolean = false,
        remainingProfilesEmpty: Boolean = false,
    ) = mutate {
        it.onServerDeleted(
            profileId = profileId,
            wasActiveProfile = wasActiveProfile,
            remainingProfilesEmpty = remainingProfilesEmpty,
        )
    }

    private fun mutate(transform: (KeepAwakeState) -> KeepAwakeState) {
        val next = synchronized(lock) {
            state = transform(state)
            KeepAwakeUiState.from(state)
        }
        _uiState.value = next
    }
}
