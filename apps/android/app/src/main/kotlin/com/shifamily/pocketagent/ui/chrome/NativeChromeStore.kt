package com.shifamily.pocketagent.ui.chrome

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.shifamily.pocketagent.core.ApprovalBannerEnqueueResult
import com.shifamily.pocketagent.core.ApprovalBannerPayload
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DismissApprovalBannerPayload
import com.shifamily.pocketagent.core.NavStateSyncPayload
import com.shifamily.pocketagent.core.NativeApprovalBannerDecision
import com.shifamily.pocketagent.core.NativeApprovalBannerQueue
import com.shifamily.pocketagent.core.NativeChromeActionPayload
import com.shifamily.pocketagent.core.NativeDockLayoutMode
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeLiveStatusPillStateMachine
import com.shifamily.pocketagent.core.NativeNavRouteKind
import com.shifamily.pocketagent.core.NativeVoiceHUDStateMachine
import com.shifamily.pocketagent.core.VoiceNowPlayingSnapshot
import com.shifamily.pocketagent.core.VoiceStateSyncPayload

/**
 * Window-scoped observable state driving PA-375's native Material 3 adaptive chrome:
 * [NativeBottomDock] / [NativeNavigationRail], [ApprovalBanner], [VoiceHUD], and
 * [LiveStatusPill].
 *
 * Delegates every visibility, queue, IME/lock collapse, and MediaSession rule directly to
 * the pure Kotlin state machines in `:core/NativeChrome.kt`.
 */
@Stable
class NativeChromeStore(
    initialLayoutMode: NativeDockLayoutMode = NativeDockLayoutMode.BOTTOM_DOCK,
    initialLargeScreen: Boolean = false,
    isPresentedAsSheet: Boolean = false,
    initialLocked: Boolean = false,
    private val onDockInsetVisibilityChanged: (Boolean) -> Unit = {},
    private val onVoiceNowPlayingChanged: (VoiceNowPlayingSnapshot?) -> Unit = {},
    private val onWarningHaptic: () -> Unit = {},
) {
    var dock: NativeDockStateMachine by mutableStateOf(
        NativeDockStateMachine(
            isLocked = initialLocked,
            isPresentedAsSheet = isPresentedAsSheet,
            layoutMode = initialLayoutMode,
        ),
    )
        private set

    var approvals: NativeApprovalBannerQueue by mutableStateOf(NativeApprovalBannerQueue())
        private set

    var voice: NativeVoiceHUDStateMachine by mutableStateOf(NativeVoiceHUDStateMachine())
        private set

    var livePill: NativeLiveStatusPillStateMachine by mutableStateOf(
        NativeLiveStatusPillStateMachine(
            isLargeScreen = initialLargeScreen,
            isLocked = initialLocked,
        ),
    )
        private set

    private val lockedState = mutableStateOf(initialLocked)
    val isLocked: Boolean
        get() = lockedState.value

    private val voiceExpandedState = mutableStateOf(false)
    val isVoiceExpanded: Boolean
        get() = voiceExpandedState.value

    val currentApprovalBanner: ApprovalBannerPayload?
        get() = approvals.currentBanner(isLocked = isLocked)

    val additionalApprovalCount: Int
        get() = approvals.additionalQueuedCount(isLocked = isLocked)

    val isVoiceHudVisible: Boolean
        get() = voice.isHudVisible(isLocked = isLocked)

    fun setLocked(locked: Boolean) {
        if (isLocked == locked) return
        val wasLocked = isLocked
        val prevInset = dock.shouldReserveBottomInset

        lockedState.value = locked
        dock = dock.copy(isLocked = locked)
        livePill = livePill.copy(isLocked = locked)
        if (locked) {
            voiceExpandedState.value = false
        }

        if (wasLocked && !locked) {
            val (promotedQueue, shouldAlert) = approvals.promoteDeferredOnUnlock(isLocked = false)
            approvals = promotedQueue
            if (shouldAlert) {
                onWarningHaptic()
            }
        }

        notifyDockInsetIfChanged(previous = prevInset)
    }

    fun setLayoutProfile(layoutProfile: DeviceLayoutProfile) {
        val prevInset = dock.shouldReserveBottomInset
        val nextMode = NativeDockStateMachine.resolveLayoutMode(layoutProfile)
        val nextLargeScreen = layoutProfile.supportsMultiWindow
        if (dock.layoutMode != nextMode) {
            dock = dock.copy(layoutMode = nextMode)
        }
        if (livePill.isLargeScreen != nextLargeScreen) {
            livePill = livePill.copy(isLargeScreen = nextLargeScreen)
        }
        notifyDockInsetIfChanged(previous = prevInset)
    }

    fun setKeyboardVisible(visible: Boolean) {
        if (dock.isKeyboardVisible == visible) return
        val prevInset = dock.shouldReserveBottomInset
        dock = dock.copy(isKeyboardVisible = visible)
        notifyDockInsetIfChanged(previous = prevInset)
    }

    fun setHasLoadError(hasError: Boolean) {
        if (dock.hasLoadError == hasError && livePill.hasLoadError == hasError) return
        val prevInset = dock.shouldReserveBottomInset
        dock = dock.copy(hasLoadError = hasError)
        livePill = livePill.copy(hasLoadError = hasError)
        notifyDockInsetIfChanged(previous = prevInset)
    }

    fun setAuthenticated(authenticated: Boolean) {
        val prevInset = dock.shouldReserveBottomInset
        if (authenticated) {
            dock = dock.copy(isAuthenticated = true)
            livePill = livePill.copy(isAuthenticated = true)
            notifyDockInsetIfChanged(previous = prevInset)
        } else {
            resetStateOnLogoutOrServerSwitch()
        }
    }

    fun applyNavState(payload: NavStateSyncPayload) {
        val prevInset = dock.shouldReserveBottomInset
        val inferredAuth = dock.isAuthenticated ||
            payload.showDock ||
            payload.routeKind != NativeNavRouteKind.OTHER ||
            payload.pendingApprovals > 0 ||
            payload.runningAgents > 0
        dock = dock.copy(nav = payload, isAuthenticated = inferredAuth)
        livePill = livePill.copy(nav = payload, isAuthenticated = inferredAuth)
        notifyDockInsetIfChanged(previous = prevInset)
    }

    fun applyShowApprovalBanner(payload: ApprovalBannerPayload) {
        val (nextQueue, result) = approvals.enqueue(payload, isLocked = isLocked)
        approvals = nextQueue
        if (result == ApprovalBannerEnqueueResult.PRESENTED && !isLocked) {
            onWarningHaptic()
        }
    }

    fun applyDismissApprovalBanner(payload: DismissApprovalBannerPayload) {
        dismissApprovalById(payload.approvalId)
    }

    fun dismissApprovalById(approvalId: String) {
        val (nextQueue, _) = approvals.dismiss(approvalId)
        approvals = nextQueue
    }

    fun applyVoiceState(payload: VoiceStateSyncPayload) {
        voice = voice.withVoiceSync(payload)
        if (!payload.active) {
            voiceExpandedState.value = false
        }
        onVoiceNowPlayingChanged(voice.nowPlayingSnapshot)
    }

    fun applyAudioLease(active: Boolean) {
        voice = voice.withAudioLease(active)
        if (!active) {
            voiceExpandedState.value = false
        }
        onVoiceNowPlayingChanged(voice.nowPlayingSnapshot)
    }

    fun setVoiceExpanded(expanded: Boolean) {
        voiceExpandedState.value = expanded && !isLocked && voice.isHudVisible(isLocked = false)
    }

    fun setLivePillCollapsed(collapsed: Boolean) {
        livePill = livePill.copy(isCollapsed = collapsed)
    }

    fun dismissCurrentApprovalLocally() {
        val (nextQueue, _) = approvals.dismissCurrentLocallyWithoutDecision(isLocked = isLocked)
        approvals = nextQueue
    }

    fun triggerApprovalDecision(decision: NativeApprovalBannerDecision): NativeChromeActionPayload? {
        val (nextQueue, action) = approvals.triggerDecision(decision, isLocked = isLocked)
        approvals = nextQueue
        return action
    }

    fun resetStateOnLogoutOrServerSwitch() {
        val prevInset = dock.shouldReserveBottomInset
        dock = dock.clearedOnLogoutOrServerSwitch()
        approvals = approvals.cleared()
        voice = voice.cleared()
        voiceExpandedState.value = false
        livePill = livePill.clearedOnLogoutOrServerSwitch()
        onVoiceNowPlayingChanged(null)
        notifyDockInsetIfChanged(previous = prevInset)
    }

    private fun notifyDockInsetIfChanged(previous: Boolean) {
        val current = dock.shouldReserveBottomInset
        if (current != previous) {
            onDockInsetVisibilityChanged(current)
        }
    }
}
