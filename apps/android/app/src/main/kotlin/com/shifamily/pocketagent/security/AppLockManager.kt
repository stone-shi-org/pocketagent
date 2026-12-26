package com.shifamily.pocketagent.security

import android.content.Context
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.core.AppLockAuthRequirement
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AppLockState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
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
 */
class AppLockManager(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val promptGeneration = AtomicLong(0L)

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
     * Locks immediately when App Lock is enabled and invalidates any in-flight prompt.
     * Called when the application moves to the background or when the user taps "Lock Now".
     */
    fun lockIfEnabled() {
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
