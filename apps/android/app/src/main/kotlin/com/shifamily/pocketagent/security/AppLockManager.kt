package com.shifamily.pocketagent.security

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.core.AppLockAuthRequirement
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AppLockState
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.ExpectedExternalActivityState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/** Cancellable handle for a scheduled expected-external-activity lease deadline timer. */
fun interface LeaseTimerHandle {
    fun cancel()
}

/** Schedules a one-shot callback after [delayMs] to enforce App Lock lease expiry while backgrounded. */
fun interface LeaseDeadlineScheduler {
    fun schedule(delayMs: Long, onTimeout: () -> Unit): LeaseTimerHandle
}

private object DefaultLeaseDeadlineScheduler : LeaseDeadlineScheduler {
    private val executor = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "pocketagent-applock-lease-timer").apply {
            isDaemon = true
        }
    }

    override fun schedule(delayMs: Long, onTimeout: () -> Unit): LeaseTimerHandle {
        val safeDelay = delayMs.coerceAtLeast(0L)
        val future = executor.schedule(
            {
                try {
                    onTimeout()
                } catch (_: Throwable) {
                }
            },
            safeDelay,
            TimeUnit.MILLISECONDS,
        )
        return LeaseTimerHandle { future.cancel(false) }
    }
}

data class AppLockUiState(
    val isEnabled: Boolean = false,
    val isLocked: Boolean = false,
    val isBackgroundSurfaceLocked: Boolean = isLocked,
    val isAuthenticating: Boolean = false,
    val canAuthenticate: Boolean = false,
    val authDisplayName: String = "Biometrics or Device Lock",
    val lastErrorMessage: String? = null,
) {
    val shouldSetFlagSecure: Boolean
        get() = AppLockPolicy.shouldSetFlagSecure(isLocked || isBackgroundSurfaceLocked)
}

/**
 * Opt-in `BiometricPrompt` (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`) App Lock coordinator.
 *
 * - Persists only the opt-in boolean flag in backup-excluded SharedPreferences.
 * - Both enabling and disabling require fresh device-owner authentication.
 * - Locks automatically when the app moves to background while enabled, invalidating any
 *   in-flight prompt via a monotonic generation counter so a backgrounded disable prompt
 *   can never complete on return.
 * - Tracks a narrow, single-use, time-limited [ExpectedExternalActivityState] lease for
 *   app-initiated `startActivityForResult` system flows (file chooser, ML Kit scanner,
 *   SAF Save As, Quick Capture camera/photo picker, runtime permission dialogs) via
 *   [AppLockPolicy]:
 *   - While a lease is background-consumed (`ON_STOP`), [isLocked] and [AppLockUiState.isBackgroundSurfaceLocked]
 *     immediately return `true` via [AppLockPolicy.isEffectivelyLocked] so every background/headless
 *     surface (notification Allow/Deny, Watch decisions, headless automation, widgets, SSE,
 *     Live Updates, Quick Settings tiles, Desk Monitor, offline sync) fails closed.
 *   - A deadline timer is armed on `ON_STOP` AND every [isLocked] read enforces the elapsed-realtime
 *     deadline via [AppLockPolicy.evaluateLeaseDeadline], permanently engaging full App Lock
 *     (`uiState.isLocked = true`) at lease expiry even if the app stays backgrounded indefinitely.
 *   - Only the foreground `ActivityResultCallback` consuming the matching, unexpired single-use
 *     token clears the lease and restores unlocked access.
 *   - Cleared on lock, unlock, logout, server switch/edit/delete, and unexpected external intents,
 *     and can never be re-armed once background-consumed.
 */
class AppLockManager private constructor(
    context: Context,
    prefsName: String,
    initialEnabledOverride: Boolean?,
    initialLockedOverride: Boolean?,
    private val elapsedRealtimeClockMs: () -> Long,
    private val leaseDeadlineScheduler: LeaseDeadlineScheduler,
) {
    constructor(
        context: Context,
        elapsedRealtimeClockMs: () -> Long = { SystemClock.elapsedRealtime() },
        leaseDeadlineScheduler: LeaseDeadlineScheduler = DefaultLeaseDeadlineScheduler,
    ) : this(
        context = context,
        prefsName = PREFS_NAME,
        initialEnabledOverride = null,
        initialLockedOverride = null,
        elapsedRealtimeClockMs = elapsedRealtimeClockMs,
        leaseDeadlineScheduler = leaseDeadlineScheduler,
    )

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
    private val promptGeneration = AtomicLong(0L)
    private val leaseLock = Any()
    private var expectedExternalActivity: ExpectedExternalActivityState = ExpectedExternalActivityState.NONE
    private val activeExternalActivityTokens = LinkedHashSet<String>()
    private var oneShotExternalActivityInFlight: Boolean = false
    private var externalActivityBackgrounded: Boolean = false
    private var leaseTimerHandle: LeaseTimerHandle? = null
    private var leaseTimerGeneration: Long = 0L

    private val _hasExternalActivityLease = MutableStateFlow(false)
    val hasExternalActivityLease: StateFlow<Boolean> = _hasExternalActivityLease.asStateFlow()

    /**
     * Optional synchronous hook invoked whenever [hasExternalActivityLease] changes so
     * `MainActivity` can update `PictureInPictureParams.setAutoEnterEnabled(false)` BEFORE
     * an app-initiated `startActivity` / `startActivityForResult` dispatches.
     */
    @Volatile
    var onExternalActivityLeaseChanged: ((Boolean) -> Unit)? = null

    private val _uiState: MutableStateFlow<AppLockUiState>
    val uiState: StateFlow<AppLockUiState>

    private val _effectiveLockState: MutableStateFlow<Boolean>

    /**
     * Single observable effective-lock signal (`true` whenever explicit App Lock is engaged OR
     * an expected-external-activity lease has been consumed on background).
     *
     * Emits on explicit lock/unlock/toggle AND on lease background-consume, in-app result
     * consumption, deadline expiry, boundary clear, and unexpected external intents so
     * application-scoped coordinators (`NativePushCoordinator`, `OfflineNotesCoordinator`,
     * `PocketAgentWidgetCoordinator`, `WatchDataLayerBridge`, `SpokenCueService`,
     * `PocketAgentDeskMonitorDreamService`, Quick Settings tiles) stay synchronized without
     * breaking in-app Round 1 return flows.
     */
    val effectiveLockState: StateFlow<Boolean>

    init {
        val enabled = initialEnabledOverride ?: prefs.getBoolean(KEY_ENABLED, false)
        val locked = initialLockedOverride ?: enabled
        _uiState = MutableStateFlow(
            AppLockUiState(
                isEnabled = enabled,
                isLocked = locked,
                isBackgroundSurfaceLocked = locked,
            ),
        )
        uiState = _uiState.asStateFlow()
        _effectiveLockState = MutableStateFlow(locked)
        effectiveLockState = _effectiveLockState.asStateFlow()
        refreshAvailability()
    }

    /**
     * Authoritative lock state for all callers (including every background/headless surface).
     *
     * Synchronously enforces [AppLockPolicy.evaluateLeaseDeadline] against monotonic elapsed
     * realtime (so an expired background-consumed lease permanently locks even after deep sleep)
     * and evaluates [AppLockPolicy.isEffectivelyLocked] (so an active background-consumed lease
     * immediately fails closed for every background/headless surface until the matching in-app
     * `ActivityResultCallback` consumes it).
     */
    val isLocked: Boolean
        get() {
            val nowMs = elapsedRealtimeClockMs()
            var shouldLockNow = false
            var effectivelyLocked = false
            var leaseActive = false
            synchronized(leaseLock) {
                val current = _uiState.value
                val deadlineDecision = AppLockPolicy.evaluateLeaseDeadline(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
                expectedExternalActivity = deadlineDecision.nextState
                if (deadlineDecision.shouldLock) {
                    clearLeaseTrackingLocked()
                    shouldLockNow = true
                } else if (expectedExternalActivity.activeLease == null) {
                    cancelLeaseTimerLocked()
                }
                effectivelyLocked = shouldLockNow || AppLockPolicy.isEffectivelyLocked(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
                leaseActive = computeExternalActivityLeaseActiveLocked()
            }
            if (shouldLockNow) {
                publishExternalActivityLease(leaseActive)
                engageLockInternal()
            } else {
                syncBackgroundSurfaceLocked(effectivelyLocked)
            }
            return effectivelyLocked
        }

    val isEnabled: Boolean
        get() = _uiState.value.isEnabled

    fun refreshAvailability() {
        val biometricManager = BiometricManager.from(appContext)
        val strongBiometric = biometricManager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        val combined = biometricManager.canAuthenticate(ALLOWED_AUTHENTICATORS)
        val available = combined == BiometricManager.BIOMETRIC_SUCCESS
        val label = when {
            strongBiometric == BiometricManager.BIOMETRIC_SUCCESS -> "Biometrics or Device PIN"
            available -> "Device PIN, Pattern, or Password"
            else -> "Biometrics or Device Lock"
        }
        _uiState.update {
            it.copy(
                canAuthenticate = available,
                authDisplayName = label,
            )
        }
    }

    private fun computeExternalActivityLeaseActiveLocked(): Boolean =
        expectedExternalActivity.activeLease != null ||
            activeExternalActivityTokens.isNotEmpty() ||
            oneShotExternalActivityInFlight

    private fun cancelLeaseTimerLocked() {
        leaseTimerGeneration += 1L
        val existing = leaseTimerHandle
        leaseTimerHandle = null
        existing?.cancel()
    }

    private fun clearLeaseTrackingLocked() {
        cancelLeaseTimerLocked()
        expectedExternalActivity = ExpectedExternalActivityState.NONE
        activeExternalActivityTokens.clear()
        oneShotExternalActivityInFlight = false
        externalActivityBackgrounded = false
    }

    private fun armLeaseDeadlineTimer(delayMs: Long) {
        val timerGen = synchronized(leaseLock) {
            cancelLeaseTimerLocked()
            leaseTimerGeneration
        }
        val handle = leaseDeadlineScheduler.schedule(delayMs) {
            onLeaseDeadlineTimerFired(timerGen)
        }
        val cancelImmediately = synchronized(leaseLock) {
            if (leaseTimerGeneration == timerGen) {
                leaseTimerHandle = handle
                false
            } else {
                true
            }
        }
        if (cancelImmediately) {
            handle.cancel()
        }
    }

    private fun onLeaseDeadlineTimerFired(timerGen: Long) {
        val nowMs = elapsedRealtimeClockMs()
        var shouldLock = false
        var leaseActive = false
        var rearmDelayMs: Long? = null
        synchronized(leaseLock) {
            if (leaseTimerGeneration != timerGen) return
            leaseTimerHandle = null
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateLeaseDeadline(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            expectedExternalActivity = decision.nextState
            if (decision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLock = true
            } else {
                val remaining = AppLockPolicy.remainingBackgroundLeaseMs(expectedExternalActivity, nowMs)
                if (remaining != null) {
                    rearmDelayMs = remaining.coerceAtLeast(1L)
                }
            }
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        if (shouldLock) {
            publishExternalActivityLease(leaseActive)
            engageLockInternal()
        } else {
            rearmDelayMs?.let { armLeaseDeadlineTimer(it) }
        }
    }

    private fun syncBackgroundSurfaceLocked(backgroundLocked: Boolean) {
        val effective = _uiState.value.isLocked || backgroundLocked
        if (_uiState.value.isBackgroundSurfaceLocked != effective) {
            _uiState.update { state ->
                state.copy(isBackgroundSurfaceLocked = state.isLocked || effective)
            }
        }
        if (_effectiveLockState.value != effective) {
            _effectiveLockState.value = effective
        }
    }

    private fun publishExternalActivityLease(active: Boolean) {
        val changed = _hasExternalActivityLease.value != active
        _hasExternalActivityLease.value = active
        if (changed) {
            val callback = onExternalActivityLeaseChanged ?: return
            val mainLooper = Looper.getMainLooper()
            if (mainLooper == null || Looper.myLooper() === mainLooper) {
                callback(active)
            } else {
                Handler(mainLooper).post { callback(_hasExternalActivityLease.value) }
            }
        }
    }

    /**
     * Begins a single-use, time-limited expected-external-activity lease strictly for an
     * app-initiated `startActivityForResult` flow while unlocked in the foreground.
     *
     * - Refuses (returns `null`) if App Lock is locked OR if a background-consumed lease is
     *   already pending so an external trigger can never re-arm or extend a backgrounded lease.
     * - Even when App Lock is disabled, tracks the in-flight external activity token so
     *   Picture-in-Picture `setAutoEnterEnabled` is suppressed synchronously before the
     *   external activity launches.
     */
    fun beginExpectedExternalActivity(
        kind: ExpectedExternalActivityKind,
        ttlMs: Long = AppLockPolicy.DEFAULT_EXPECTED_ACTIVITY_TTL_MS,
    ): String? {
        val nowMs = elapsedRealtimeClockMs()
        var leaseActive = false
        var shouldLockNow = false
        var backgroundLocked = false
        val token: String? = synchronized(leaseLock) {
            val current = _uiState.value
            val deadlineDecision = AppLockPolicy.evaluateLeaseDeadline(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            expectedExternalActivity = deadlineDecision.nextState
            if (deadlineDecision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLockNow = true
                backgroundLocked = true
                leaseActive = computeExternalActivityLeaseActiveLocked()
                return@synchronized null
            }
            if (AppLockPolicy.isEffectivelyLocked(current.isEnabled, current.isLocked, expectedExternalActivity, nowMs)) {
                backgroundLocked = true
                leaseActive = computeExternalActivityLeaseActiveLocked()
                return@synchronized null
            }
            val issuedToken = UUID.randomUUID().toString()
            cancelLeaseTimerLocked()
            val next = AppLockPolicy.beginExpectedExternalActivity(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                kind = kind,
                token = issuedToken,
                nowMs = nowMs,
                ttlMs = ttlMs,
                currentExpectedActivity = expectedExternalActivity,
            )
            expectedExternalActivity = next
            activeExternalActivityTokens.add(issuedToken)
            externalActivityBackgrounded = false
            backgroundLocked = AppLockPolicy.isEffectivelyLocked(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            leaseActive = computeExternalActivityLeaseActiveLocked()
            issuedToken
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLockNow) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(backgroundLocked)
        }
        return token
    }

    /**
     * Consumes the single-use lease once the matching `ActivityResultCallback` fires (or
     * if launching the external activity throws).
     *
     * If a background-consumed lease already expired before delivery, permanently engages
     * full App Lock so stale results are discarded under lock.
     */
    fun consumeExpectedExternalActivity(token: String?) {
        val nowMs = elapsedRealtimeClockMs()
        var shouldLock = false
        var leaseActive = false
        var backgroundLocked = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateConsumeExpectedExternalActivity(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                token = token,
                nowMs = nowMs,
            )
            expectedExternalActivity = decision.nextState
            if (decision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLock = true
                backgroundLocked = true
            } else {
                if (token != null) {
                    activeExternalActivityTokens.remove(token)
                }
                if (expectedExternalActivity.activeLease == null) {
                    cancelLeaseTimerLocked()
                }
                if (activeExternalActivityTokens.isEmpty() && !oneShotExternalActivityInFlight) {
                    externalActivityBackgrounded = false
                }
                backgroundLocked = AppLockPolicy.isEffectivelyLocked(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
            }
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(backgroundLocked)
        }
    }

    /**
     * Marks a one-shot app-initiated external `startActivity` launch (Custom Tabs, external
     * `mailto:`/`tel:`, Android Settings, Share/Open-With chooser, adjacent multi-window)
     * that does not return an `ActivityResultCallback`. Suppresses PiP auto-enter synchronously
     * until [onActivityResumed] runs on return, without weakening App Lock.
     */
    fun markOneShotExternalActivityLaunched(): Boolean {
        val nowMs = elapsedRealtimeClockMs()
        val (marked, leaseActive) = synchronized(leaseLock) {
            val current = _uiState.value
            if (AppLockPolicy.isEffectivelyLocked(current.isEnabled, current.isLocked, expectedExternalActivity, nowMs)) {
                false to computeExternalActivityLeaseActiveLocked()
            } else {
                oneShotExternalActivityInFlight = true
                externalActivityBackgrounded = false
                true to computeExternalActivityLeaseActiveLocked()
            }
        }
        publishExternalActivityLease(leaseActive)
        return marked
    }

    /**
     * Called from `ProcessLifecycleOwner.ON_STOP`.
     *
     * Locks immediately unless a valid, unexpired, unconsumed app-initiated external-activity
     * lease exists. When a valid lease is consumed on background:
     * - Background/headless surfaces immediately see `isLocked == true` (`isBackgroundSurfaceLocked = true`).
     * - A deadline timer is armed for the remaining TTL so full lock engages automatically at
     *   expiry even if the app never returns to the foreground.
     */
    fun onAppBackgrounded() {
        val nowMs = elapsedRealtimeClockMs()
        var shouldLock = false
        var leaseActive = false
        var timerDelayMs: Long? = null
        var backgroundLocked = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateBackgroundLock(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            expectedExternalActivity = decision.nextState
            if (decision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLock = true
                backgroundLocked = true
            } else {
                if (activeExternalActivityTokens.isNotEmpty() || oneShotExternalActivityInFlight) {
                    externalActivityBackgrounded = true
                }
                timerDelayMs = AppLockPolicy.remainingBackgroundLeaseMs(expectedExternalActivity, nowMs)
                backgroundLocked = AppLockPolicy.isEffectivelyLocked(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
            }
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(backgroundLocked)
            timerDelayMs?.let { armLeaseDeadlineTimer(it) }
        }
    }

    /**
     * Called from `ProcessLifecycleOwner.ON_START` before `ActivityResultCallback`s run.
     * If a background-consumed lease expired while away, locks permanently BEFORE any
     * returned scan/file/camera result can be processed.
     */
    fun onAppForegrounded() {
        val nowMs = elapsedRealtimeClockMs()
        var shouldLock = false
        var leaseActive = false
        var backgroundLocked = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateForegroundReturn(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            expectedExternalActivity = decision.nextState
            if (decision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLock = true
                backgroundLocked = true
            } else {
                if (expectedExternalActivity.activeLease == null) {
                    cancelLeaseTimerLocked()
                }
                backgroundLocked = AppLockPolicy.isEffectivelyLocked(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
            }
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(backgroundLocked)
        }
        refreshAvailability()
    }

    /**
     * Called from `Activity.onResume()` (strictly AFTER Android delivers pending
     * `ActivityResult`s). If a background-consumed lease was NOT consumed by an expected
     * `ActivityResultCallback`, locks immediately. Also clears one-shot and abandoned
     * external-activity PiP suppression leases on return.
     */
    fun onActivityResumed() {
        val nowMs = elapsedRealtimeClockMs()
        var shouldLock = false
        var leaseActive = false
        var backgroundLocked = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateResumeWithoutExpectedResult(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = nowMs,
            )
            expectedExternalActivity = decision.nextState
            oneShotExternalActivityInFlight = false
            if (decision.shouldLock) {
                clearLeaseTrackingLocked()
                shouldLock = true
                backgroundLocked = true
            } else {
                if (expectedExternalActivity.activeLease == null) {
                    cancelLeaseTimerLocked()
                }
                if (externalActivityBackgrounded) {
                    activeExternalActivityTokens.clear()
                    externalActivityBackgrounded = false
                }
                backgroundLocked = AppLockPolicy.isEffectivelyLocked(
                    isEnabled = current.isEnabled,
                    isLocked = current.isLocked,
                    expectedActivity = expectedExternalActivity,
                    nowMs = nowMs,
                )
            }
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(backgroundLocked)
        }
        refreshAvailability()
    }

    /**
     * Called when an external intent arrives (`onNewIntent` / `ShareCaptureActivity` /
     * `PocketAgentAppActionsActivity`: launcher, deep link, shortcut, notification tap).
     * Never allows an external trigger to bypass App Lock or ride on an in-flight lease.
     */
    fun onUnexpectedExternalIntent() {
        var shouldLock = false
        var leaseActive = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateUnexpectedExternalIntent(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
            )
            clearLeaseTrackingLocked()
            expectedExternalActivity = decision.nextState
            shouldLock = decision.shouldLock
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(_uiState.value.isLocked)
        }
    }

    /**
     * Clears any pending expected-external-activity grace lease on security-boundary transitions
     * (logout, server switch, server origin edit, or server deletion). If a background-consumed
     * lease was in flight while App Lock is enabled, fails closed and locks immediately.
     */
    fun clearExpectedExternalActivityLease() {
        var shouldLock = false
        var leaseActive = false
        synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.clearExpectedExternalActivityLease(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
            )
            clearLeaseTrackingLocked()
            expectedExternalActivity = decision.nextState
            shouldLock = decision.shouldLock
            leaseActive = computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        if (shouldLock) {
            engageLockInternal()
        } else {
            syncBackgroundSurfaceLocked(_uiState.value.isLocked)
        }
    }

    /**
     * Locks immediately whenever App Lock is enabled, clearing any expected-activity lease
     * and invalidating any in-flight BiometricPrompt. Used by explicit "Lock Now" actions,
     * keyboard shortcuts (`Ctrl+Shift+L`), and tests.
     */
    fun lockIfEnabled() {
        val current = _uiState.value
        if (!AppLockPolicy.shouldLockOnBackground(current.isEnabled)) return
        val leaseActive = synchronized(leaseLock) {
            clearLeaseTrackingLocked()
            computeExternalActivityLeaseActiveLocked()
        }
        publishExternalActivityLease(leaseActive)
        engageLockInternal()
    }

    private fun engageLockInternal() {
        val current = _uiState.value
        if (!AppLockPolicy.shouldLockOnBackground(current.isEnabled)) return
        promptGeneration.incrementAndGet()
        _uiState.update {
            it.copy(
                isLocked = true,
                isBackgroundSurfaceLocked = true,
                isAuthenticating = false,
                lastErrorMessage = null,
            )
        }
        if (!_effectiveLockState.value) {
            _effectiveLockState.value = true
        }
    }

    /** Prompts BiometricPrompt (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`) to unlock the app. */
    fun requestUnlock(activity: FragmentActivity) {
        val current = _uiState.value
        if (!current.isLocked || current.isAuthenticating) return
        refreshAvailability()
        if (!_uiState.value.canAuthenticate) {
            _uiState.update {
                it.copy(
                    lastErrorMessage = "Set up a screen lock PIN, pattern, password, or biometric in Android Settings to unlock.",
                )
            }
            return
        }

        val generation = promptGeneration.incrementAndGet()
        _uiState.update { it.copy(isAuthenticating = true, lastErrorMessage = null) }

        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(
            activity,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (promptGeneration.get() != generation) return
                    val leaseActive = synchronized(leaseLock) {
                        clearLeaseTrackingLocked()
                        computeExternalActivityLeaseActiveLocked()
                    }
                    publishExternalActivityLease(leaseActive)
                    _uiState.update {
                        it.copy(
                            isLocked = false,
                            isBackgroundSurfaceLocked = false,
                            isAuthenticating = false,
                            lastErrorMessage = null,
                        )
                    }
                    if (_effectiveLockState.value) {
                        _effectiveLockState.value = false
                    }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    if (promptGeneration.get() != generation) return
                    val userCancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                        errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                        errorCode == BiometricPrompt.ERROR_CANCELED
                    _uiState.update {
                        it.copy(
                            isAuthenticating = false,
                            lastErrorMessage = if (userCancelled) null else errString.toString(),
                        )
                    }
                }

                override fun onAuthenticationFailed() {
                    // System prompt stays open and allows retry; no state teardown needed.
                }
            },
        )

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
            .setTitle("Unlock PocketAgent")
            .setSubtitle("Authenticate to access your saved servers and sessions")
            .setAllowedAuthenticators(ALLOWED_AUTHENTICATORS)
            .build()

        try {
            prompt.authenticate(promptInfo)
        } catch (_: Exception) {
            if (promptGeneration.get() == generation) {
                _uiState.update {
                    it.copy(
                        isAuthenticating = false,
                        lastErrorMessage = "Unable to display biometric prompt.",
                    )
                }
            }
        }
    }

    /**
     * Toggles App Lock after fresh `BiometricPrompt` verification (both enabling and disabling).
     */
    fun requestToggle(activity: FragmentActivity, requestedEnabled: Boolean) {
        val current = _uiState.value
        val state = AppLockState(isEnabled = current.isEnabled, isLocked = current.isLocked)
        if (AppLockPolicy.authenticationRequirement(current.isEnabled, requestedEnabled) == AppLockAuthRequirement.NO_CHANGE) {
            return
        }
        if (!AppLockPolicy.shouldAllowToggleAttempt(state, requestedEnabled, current.isAuthenticating)) {
            return
        }

        refreshAvailability()
        if (!_uiState.value.canAuthenticate) {
            _uiState.update {
                it.copy(
                    lastErrorMessage = "Set up a screen lock PIN, pattern, password, or biometric in Android Settings to use App Lock.",
                )
            }
            return
        }

        val generation = promptGeneration.incrementAndGet()
        _uiState.update { it.copy(isAuthenticating = true, lastErrorMessage = null) }

        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(
            activity,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    val stillValid = promptGeneration.get() == generation
                    val after = _uiState.value
                    val next = AppLockPolicy.resolveToggle(
                        stateAfterAuth = AppLockState(after.isEnabled, after.isLocked),
                        requestedEnabled = requestedEnabled,
                        authenticationSucceeded = stillValid,
                    )
                    if (stillValid && next.isEnabled != after.isEnabled) {
                        prefs.edit().putBoolean(KEY_ENABLED, next.isEnabled).apply()
                    }
                    val leaseActive = synchronized(leaseLock) {
                        clearLeaseTrackingLocked()
                        computeExternalActivityLeaseActiveLocked()
                    }
                    publishExternalActivityLease(leaseActive)
                    _uiState.update {
                        it.copy(
                            isEnabled = next.isEnabled,
                            isLocked = next.isLocked,
                            isBackgroundSurfaceLocked = next.isLocked,
                            isAuthenticating = false,
                            lastErrorMessage = null,
                        )
                    }
                    if (_effectiveLockState.value != next.isLocked) {
                        _effectiveLockState.value = next.isLocked
                    }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    if (promptGeneration.get() != generation) return
                    val userCancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                        errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                        errorCode == BiometricPrompt.ERROR_CANCELED
                    _uiState.update {
                        it.copy(
                            isAuthenticating = false,
                            lastErrorMessage = if (userCancelled) null else errString.toString(),
                        )
                    }
                }
            },
        )

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
            .setTitle(if (requestedEnabled) "Enable App Lock" else "Disable App Lock")
            .setSubtitle(
                if (requestedEnabled) {
                    "Require authentication when returning to PocketAgent"
                } else {
                    "Confirm your identity to turn off App Lock"
                },
            )
            .setAllowedAuthenticators(ALLOWED_AUTHENTICATORS)
            .build()

        try {
            prompt.authenticate(promptInfo)
        } catch (_: Exception) {
            if (promptGeneration.get() == generation) {
                _uiState.update {
                    it.copy(
                        isAuthenticating = false,
                        lastErrorMessage = "Unable to display biometric prompt.",
                    )
                }
            }
        }
    }

    companion object {
        const val PREFS_NAME = "pocketagent_applock_prefs"
        private const val KEY_ENABLED = "app_lock_enabled"
        const val ALLOWED_AUTHENTICATORS: Int =
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL

        /**
         * Creates an isolated [AppLockManager] backed by test-only SharedPreferences so
         * instrumented tests can exercise unlocked App-Lock-enabled lease & deadline transitions
         * without touching production App Lock state.
         */
        internal fun createForTesting(
            context: Context,
            isEnabled: Boolean,
            isLocked: Boolean,
            elapsedRealtimeClockMs: () -> Long = { SystemClock.elapsedRealtime() },
            leaseDeadlineScheduler: LeaseDeadlineScheduler = DefaultLeaseDeadlineScheduler,
        ): AppLockManager = AppLockManager(
            context = context,
            prefsName = "${PREFS_NAME}_test",
            initialEnabledOverride = isEnabled,
            initialLockedOverride = isLocked,
            elapsedRealtimeClockMs = elapsedRealtimeClockMs,
            leaseDeadlineScheduler = leaseDeadlineScheduler,
        )
    }
}
