package com.shifamily.pocketagent.security

import android.content.Context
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
import java.util.concurrent.atomic.AtomicLong

data class AppLockUiState(
    val isEnabled: Boolean = false,
    val isLocked: Boolean = false,
    val isAuthenticating: Boolean = false,
    val canAuthenticate: Boolean = false,
    val authDisplayName: String = "Biometrics or Device Lock",
    val lastErrorMessage: String? = null,
) {
    val shouldSetFlagSecure: Boolean
        get() = AppLockPolicy.shouldSetFlagSecure(isLocked)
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
 *   [AppLockPolicy], never weakening App Lock for external triggers or expired returns.
 */
class AppLockManager(
    context: Context,
    private val elapsedRealtimeClockMs: () -> Long = { SystemClock.elapsedRealtime() },
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val promptGeneration = AtomicLong(0L)
    private val leaseLock = Any()
    private var expectedExternalActivity: ExpectedExternalActivityState = ExpectedExternalActivityState.NONE

    private val _uiState: MutableStateFlow<AppLockUiState>
    val uiState: StateFlow<AppLockUiState>

    init {
        val enabled = prefs.getBoolean(KEY_ENABLED, false)
        _uiState = MutableStateFlow(
            AppLockUiState(
                isEnabled = enabled,
                isLocked = enabled,
            ),
        )
        uiState = _uiState.asStateFlow()
        refreshAvailability()
    }

    val isLocked: Boolean
        get() = _uiState.value.isLocked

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

    /**
     * Begins a single-use, time-limited expected-external-activity lease strictly for an
     * app-initiated `startActivityForResult` flow while unlocked. Returns the single-use
     * token (or `null` if locked or App Lock is disabled).
     */
    fun beginExpectedExternalActivity(
        kind: ExpectedExternalActivityKind,
        ttlMs: Long = AppLockPolicy.DEFAULT_EXPECTED_ACTIVITY_TTL_MS,
    ): String? = synchronized(leaseLock) {
        val current = _uiState.value
        val token = UUID.randomUUID().toString()
        val next = AppLockPolicy.beginExpectedExternalActivity(
            isEnabled = current.isEnabled,
            isLocked = current.isLocked,
            kind = kind,
            token = token,
            nowMs = elapsedRealtimeClockMs(),
            ttlMs = ttlMs,
        )
        expectedExternalActivity = next
        next.activeLease?.token
    }

    /**
     * Consumes the single-use lease once the matching `ActivityResultCallback` fires (or
     * if launching the external activity throws).
     */
    fun consumeExpectedExternalActivity(token: String?) = synchronized(leaseLock) {
        expectedExternalActivity = AppLockPolicy.consumeExpectedExternalActivity(
            expectedActivity = expectedExternalActivity,
            token = token,
        )
    }

    /**
     * Called from `ProcessLifecycleOwner.ON_STOP`. Locks unless a valid, unexpired,
     * unconsumed app-initiated external-activity lease exists (in which case that lease
     * is marked consumed on background so it can never be reused).
     */
    fun onAppBackgrounded() {
        val shouldLock = synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateBackgroundLock(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = elapsedRealtimeClockMs(),
            )
            expectedExternalActivity = decision.nextState
            decision.shouldLock
        }
        if (shouldLock) {
            engageLockInternal()
        }
    }

    /**
     * Called from `ProcessLifecycleOwner.ON_START` before `ActivityResultCallback`s run.
     * If a background-consumed lease expired while away, locks immediately before any
     * returned scan/file/camera result can be processed.
     */
    fun onAppForegrounded() {
        val shouldLock = synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateForegroundReturn(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = elapsedRealtimeClockMs(),
            )
            expectedExternalActivity = decision.nextState
            decision.shouldLock
        }
        if (shouldLock) {
            engageLockInternal()
        }
        refreshAvailability()
    }

    /**
     * Called from `Activity.onResume()` (strictly AFTER Android delivers pending
     * `ActivityResult`s). If a background-consumed lease was NOT consumed by an expected
     * `ActivityResultCallback`, locks immediately.
     */
    fun onActivityResumed() {
        val shouldLock = synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateResumeWithoutExpectedResult(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
                nowMs = elapsedRealtimeClockMs(),
            )
            expectedExternalActivity = decision.nextState
            decision.shouldLock
        }
        if (shouldLock) {
            engageLockInternal()
        }
        refreshAvailability()
    }

    /**
     * Called when an external intent arrives (`onNewIntent`: launcher, deep link, shortcut,
     * notification tap). Never allows an external trigger to bypass App Lock via an in-flight
     * expected-activity lease.
     */
    fun onUnexpectedExternalIntent() {
        val shouldLock = synchronized(leaseLock) {
            val current = _uiState.value
            val decision = AppLockPolicy.evaluateUnexpectedExternalIntent(
                isEnabled = current.isEnabled,
                isLocked = current.isLocked,
                expectedActivity = expectedExternalActivity,
            )
            expectedExternalActivity = decision.nextState
            decision.shouldLock
        }
        if (shouldLock) {
            engageLockInternal()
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
        synchronized(leaseLock) {
            expectedExternalActivity = ExpectedExternalActivityState.NONE
        }
        engageLockInternal()
    }

    private fun engageLockInternal() {
        val current = _uiState.value
        if (!AppLockPolicy.shouldLockOnBackground(current.isEnabled)) return
        promptGeneration.incrementAndGet()
        _uiState.update {
            it.copy(
                isLocked = true,
                isAuthenticating = false,
                lastErrorMessage = null,
            )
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
                    synchronized(leaseLock) {
                        expectedExternalActivity = ExpectedExternalActivityState.NONE
                    }
                    _uiState.update {
                        it.copy(
                            isLocked = false,
                            isAuthenticating = false,
                            lastErrorMessage = null,
                        )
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
                    synchronized(leaseLock) {
                        expectedExternalActivity = ExpectedExternalActivityState.NONE
                    }
                    _uiState.update {
                        it.copy(
                            isEnabled = next.isEnabled,
                            isLocked = next.isLocked,
                            isAuthenticating = false,
                            lastErrorMessage = null,
                        )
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
    }
}
