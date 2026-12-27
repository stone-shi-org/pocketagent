package com.shifamily.pocketagent.pip

import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.util.Rational
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.PiPRemoteActionEffect
import com.shifamily.pocketagent.core.PiPRemoteActionKind
import com.shifamily.pocketagent.core.PiPStatusLimits
import com.shifamily.pocketagent.core.PiPStatusStateMachine
import com.shifamily.pocketagent.core.PiPStatusSyncPayload
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet

/**
 * Process-scoped coordinator managing first-class Android `PictureInPictureParams` state,
 * `RemoteAction` construction, and strict App Lock / idle / logout redaction (`PA-385`).
 *
 * Security & privacy invariants:
 * - Zero prompts, commands, transcripts, diffs, or session titles ever cross into PiP.
 * - PiP `RemoteAction`s expose ONLY **Open Agents** and **Toggle Voice** (never Allow/Deny).
 * - Auto-enter PiP is disabled whenever App Lock is enabled so `FLAG_SECURE` and Recents
 *   redaction on user leave are never bypassed.
 * - Engaging App Lock, logging out, switching/deleting servers, or returning to idle
 *   immediately redacts to a neutral placeholder, clears `RemoteAction`s, and signals exit.
 */
class PiPStatusCoordinator(
    context: Context,
    initialLocked: Boolean = false,
    initialAppLockEnabled: Boolean = false,
) {
    private val appContext = context.applicationContext
    val isPiPSupportedOnDevice: Boolean = try {
        appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
    } catch (_: Exception) {
        false
    }

    @Volatile
    private var hasAuthoritativeWebStatus: Boolean = false

    @Volatile
    private var paramsSyncHost: ((PiPStatusStateMachine) -> Unit)? = null

    private val _state = MutableStateFlow(
        PiPStatusStateMachine(
            isSupported = isPiPSupportedOnDevice,
            isLocked = initialLocked,
            isAppLockEnabled = initialAppLockEnabled,
        ),
    )
    val state: StateFlow<PiPStatusStateMachine> = _state.asStateFlow()

    private val _remoteActionEffects = MutableSharedFlow<PiPRemoteActionEffect>(extraBufferCapacity = 8)
    val remoteActionEffects: SharedFlow<PiPRemoteActionEffect> = _remoteActionEffects.asSharedFlow()

    private val _enterPiPRequests = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val enterPiPRequests: SharedFlow<Unit> = _enterPiPRequests.asSharedFlow()

    /**
     * Registers a synchronous callback from the active `MainActivity` so
     * `setPictureInPictureParams(setAutoEnterEnabled(false))` is applied immediately BEFORE
     * an app-initiated `startActivity` / `startActivityForResult` dispatches.
     */
    fun setParamsSyncHost(host: ((PiPStatusStateMachine) -> Unit)?) {
        paramsSyncHost = host
    }

    fun clearParamsSyncHost(host: ((PiPStatusStateMachine) -> Unit)) {
        if (paramsSyncHost === host) {
            paramsSyncHost = null
        }
    }

    fun setAppLockState(isEnabled: Boolean, isLocked: Boolean) {
        val updated = _state.updateAndGet { current ->
            current
                .withAppLockEnabled(isEnabled)
                .withLocked(isLocked)
        }
        paramsSyncHost?.invoke(updated)
    }

    fun setExternalActivityLeaseActive(active: Boolean) {
        val updated = _state.updateAndGet { current ->
            current.withExternalActivityLease(active)
        }
        paramsSyncHost?.invoke(updated)
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            hasAuthoritativeWebStatus = false
        }
        _state.update { it.withAuthenticated(authenticated) }
    }

    fun setInPictureInPictureMode(inPiP: Boolean) {
        _state.update { it.withInPictureInPictureMode(inPiP) }
    }

    fun applyStatus(payload: PiPStatusSyncPayload) {
        hasAuthoritativeWebStatus = true
        _state.update { current ->
            current
                .withAuthenticated(true)
                .applyStatus(payload)
        }
    }

    fun applyNavCounts(
        runningAgents: Int,
        pendingApprovals: Int,
        isHub: Boolean,
        nowEpochSec: Long = System.currentTimeMillis() / 1_000L,
    ) {
        hasAuthoritativeWebStatus = true
        _state.update { current ->
            current
                .withAuthenticated(true)
                .applyNavCounts(
                    runningAgents = runningAgents,
                    pendingApprovals = pendingApprovals,
                    isHub = isHub,
                    nowEpochSec = nowEpochSec,
                )
        }
    }

    fun applyWidgetSummarySnapshot(
        snapshot: WidgetSummarySnapshot,
        nowEpochSec: Long = System.currentTimeMillis() / 1_000L,
    ) {
        // App Lock is always fail-closed. Otherwise, once the live WebView bridge has reported
        // authenticated status, do not let a stale/unauthenticated background widget poll clobber
        // live WebView status (logout/server-switch clear `hasAuthoritativeWebStatus` directly).
        val isLockedSignal = snapshot.reachability == WidgetReachability.LOCKED
        if (!isLockedSignal && hasAuthoritativeWebStatus) return

        _state.update { current ->
            current.applyWidgetSummarySnapshot(snapshot, nowEpochSec)
        }
    }

    fun applyVoiceState(
        active: Boolean,
        muted: Boolean,
        supportsMute: Boolean,
    ) {
        _state.update { it.applyVoiceState(active = active, muted = muted, supportsMute = supportsMute) }
    }

    /** Explicit opt-in / opt-out from `setPiPMonitor(active)` or `LiveStatusPill`. */
    fun requestExplicitPiP(active: Boolean): Boolean {
        var shouldEnterNow = false
        _state.update { current ->
            val (next, enter) = current.withExplicitOptIn(active)
            shouldEnterNow = enter
            next
        }
        if (shouldEnterNow) {
            _enterPiPRequests.tryEmit(Unit)
        }
        return shouldEnterNow
    }

    fun resetOnServerSwitchOrDelete() {
        hasAuthoritativeWebStatus = false
        _state.update { it.resetOnServerSwitchOrDelete() }
    }

    fun onToggleVoiceRemoteAction() {
        val effect = _state.value.resolveRemoteAction(PiPRemoteActionKind.TOGGLE_VOICE)
        if (effect !is PiPRemoteActionEffect.Deny) {
            _remoteActionEffects.tryEmit(effect)
        }
    }

    /**
     * Builds first-class Android `PictureInPictureParams` reflecting the latest redacted/live
     * state, safe 16:9 aspect ratio, API 31+ `autoEnterEnabled`, and strictly non-approving
     * `RemoteAction`s (`Open Agents`, `Toggle Voice`, or empty when locked/idle).
     */
    fun buildPictureInPictureParams(
        context: Context,
        snapshotState: PiPStatusStateMachine = _state.value,
        nowEpochSec: Long = System.currentTimeMillis() / 1_000L,
    ): PictureInPictureParams {
        val builder = PictureInPictureParams.Builder()
            .setAspectRatio(
                Rational(
                    PiPStatusLimits.ASPECT_RATIO_NUMERATOR,
                    PiPStatusLimits.ASPECT_RATIO_DENOMINATOR,
                ),
            )
            .setAutoEnterEnabled(snapshotState.canAutoEnterOnUserLeave)
            .setSeamlessResizeEnabled(true)
            .setActions(buildRemoteActions(context, snapshotState))

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            builder
                .setTitle(snapshotState.systemPiPTitle)
                .setSubtitle(snapshotState.systemPiPSubtitle(nowEpochSec))
        }

        return builder.build()
    }

    private fun buildRemoteActions(
        context: Context,
        snapshotState: PiPStatusStateMachine,
    ): List<RemoteAction> {
        val specs = snapshotState.remoteActions()
        if (specs.isEmpty()) return emptyList()

        return specs.map { spec ->
            when (spec.kind) {
                PiPRemoteActionKind.OPEN_AGENTS -> {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("pocketagent://agents"), context, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    val pendingIntent = PendingIntent.getActivity(
                        context,
                        REQ_OPEN_AGENTS,
                        intent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    RemoteAction(
                        Icon.createWithResource(context, R.drawable.ic_pip_open_agents),
                        spec.label,
                        spec.contentDescription,
                        pendingIntent,
                    )
                }

                PiPRemoteActionKind.TOGGLE_VOICE -> {
                    val intent = Intent(context, PiPActionReceiver::class.java).apply {
                        action = PiPActionReceiver.ACTION_PIP_TOGGLE_VOICE
                    }
                    val pendingIntent = PendingIntent.getBroadcast(
                        context,
                        REQ_TOGGLE_VOICE,
                        intent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    val iconRes = if (spec.isVoiceActive && spec.isVoiceMuted) {
                        R.drawable.ic_pip_voice_off
                    } else {
                        R.drawable.ic_pip_voice_on
                    }
                    RemoteAction(
                        Icon.createWithResource(context, iconRes),
                        spec.label,
                        spec.contentDescription,
                        pendingIntent,
                    )
                }
            }
        }
    }

    companion object {
        private const val REQ_OPEN_AGENTS: Int = 38501
        private const val REQ_TOGGLE_VOICE: Int = 38502
    }
}
