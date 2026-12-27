package com.shifamily.pocketagent.core

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/** Wire & storage constants for opt-in external Android automation (Tasker / App Actions). */
object HeadlessAutomationConstants {
    /** Explicit intent extra carrying the per-install automation secret for verified callers. */
    const val EXTRA_AUTOMATION_KEY = "automation_key"

    /** Recognizable non-server-token prefix so users never confuse this key with a PocketAgent auth token. */
    const val SECRET_PREFIX = "pa_auto_"

    /** 256-bit cryptographically random entropy (32 bytes -> 43 base64url chars + 8-char prefix = 51 chars). */
    const val SECRET_RANDOM_BYTES = 32
    const val MIN_SECRET_LENGTH = 32
    const val MAX_SECRET_LENGTH = 128

    const val ERROR_CODE_DISABLED = "automation_disabled"
    const val ERROR_CODE_UNAUTHORIZED = "unauthorized_caller"
    const val ERROR_CODE_LOCKED = "app_locked"
    const val ERROR_CODE_CONFIRMATION_REQUIRED = "confirmation_required"
}

/**
 * Persisted opt-in configuration for external Android automation (default strictly OFF).
 *
 * Security invariants:
 * - Default state is disabled (`isEnabled = false`, `secretToken = null`).
 * - Secret is only generated when the user explicitly opts in, stored encrypted with
 *   Android Keystore + Tink AEAD in backup-excluded storage, and wiped on disable,
 *   logout, or deletion of all servers.
 * - Never logged; [toString] redacts [secretToken].
 */
data class HeadlessAutomationConfig(
    val isEnabled: Boolean = false,
    val secretToken: String? = null,
) {
    val hasValidSecret: Boolean
        get() = isEnabled && HeadlessAutomationPolicy.isWellFormedSecret(secretToken)

    /** Masked preview for settings UI (never exposes the full secret in logs or overview text). */
    val maskedSecretPreview: String?
        get() {
            val token = secretToken?.takeIf { isEnabled && HeadlessAutomationPolicy.isWellFormedSecret(it) }
                ?: return null
            val tail = token.takeLast(4)
            return "${HeadlessAutomationConstants.SECRET_PREFIX}••••••••$tail"
        }

    override fun toString(): String =
        "HeadlessAutomationConfig(isEnabled=$isEnabled, hasSecret=${secretToken != null})"
}

/** Entry surface through which an external automation / App Action intent arrived. */
enum class HeadlessInvocationSurface {
    /** Exported `PocketAgentAppActionsReceiver` (disabled at PackageManager level while opt-in is OFF). */
    BROADCAST_RECEIVER,

    /** Exported `PocketAgentAppActionsActivity` (App Actions BII `CREATE_NOTE` / `startActivityForResult`). */
    ACTIVITY,
}

/** Authorization decision produced by [HeadlessAutomationPolicy.evaluate]. */
sealed class HeadlessCallerDecision {
    /** Caller presented the valid per-install secret while opt-in is ON and App Lock is unlocked. */
    data object AllowHeadless : HeadlessCallerDecision()

    /**
     * Unverified interactive Activity capture (e.g. Google Assistant `actions.intent.CREATE_NOTE`).
     * Must display an explicit user confirmation UI before any network call or queue write, and
     * must NEVER return result data to the unverified caller.
     */
    data object RequireUserConfirmation : HeadlessCallerDecision()

    /** Refused because External Automation opt-in is OFF (default). Zero network/queue/result side effects. */
    data class DenyDisabled(
        val message: String = "External automation is disabled. Enable it in PocketAgent → Servers & Security.",
        val errorCode: String = HeadlessAutomationConstants.ERROR_CODE_DISABLED,
    ) : HeadlessCallerDecision()

    /** Refused because caller lacked a valid per-install automation key. Zero network/queue/result side effects. */
    data class DenyUnauthorized(
        val message: String = "Valid PocketAgent automation key required.",
        val errorCode: String = HeadlessAutomationConstants.ERROR_CODE_UNAUTHORIZED,
    ) : HeadlessCallerDecision()

    /** Refused fail-closed because App Lock is engaged. Zero network/queue/result side effects. */
    data class DenyLocked(
        val message: String = "PocketAgent is locked. Unlock the app to run this action.",
        val errorCode: String = HeadlessAutomationConstants.ERROR_CODE_LOCKED,
    ) : HeadlessCallerDecision()
}

/**
 * Pure-JVM security policy governing external headless Android automation & App Actions (PA-378).
 *
 * Security invariants:
 * - External headless automation is **disabled by default** (`isEnabled = false`).
 * - App Lock is always evaluated fail-closed first (`AppLockPolicy.allowsHeadlessExecution`).
 * - Headless execution requires BOTH explicit user opt-in AND a constant-time match against
 *   the per-install 256-bit secret key.
 * - `ASK_POCKET_AGENT` and `CHECK_STATUS` are NEVER permitted or returned to an unverified caller.
 * - `CAPTURE` over a `BroadcastReceiver` is NEVER permitted to an unverified caller.
 * - `CAPTURE` over the `Activity` surface (`actions.intent.CREATE_NOTE`) for an unverified caller
 *   requires explicit interactive user confirmation and NEVER returns data to the caller.
 */
object HeadlessAutomationPolicy {
    private val secretCharsRegex = Regex("^${HeadlessAutomationConstants.SECRET_PREFIX}[A-Za-z0-9_-]{24,120}$")

    fun defaultConfig(): HeadlessAutomationConfig = HeadlessAutomationConfig(
        isEnabled = false,
        secretToken = null,
    )

    fun generateSecret(random: SecureRandom = SecureRandom()): String {
        val bytes = ByteArray(HeadlessAutomationConstants.SECRET_RANDOM_BYTES)
        random.nextBytes(bytes)
        val encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        return "${HeadlessAutomationConstants.SECRET_PREFIX}$encoded"
    }

    fun isWellFormedSecret(candidate: String?): Boolean {
        if (candidate == null) return false
        if (candidate.length < HeadlessAutomationConstants.MIN_SECRET_LENGTH ||
            candidate.length > HeadlessAutomationConstants.MAX_SECRET_LENGTH
        ) {
            return false
        }
        return secretCharsRegex.matches(candidate)
    }

    /** Constant-time verification of a caller-supplied automation key against the stored per-install secret. */
    fun constantTimeMatches(expectedSecret: String?, providedSecret: String?): Boolean {
        if (!isWellFormedSecret(expectedSecret) || providedSecret.isNullOrEmpty()) {
            return false
        }
        val expectedBytes = expectedSecret!!.toByteArray(Charsets.UTF_8)
        val providedBytes = providedSecret.toByteArray(Charsets.UTF_8)
        return MessageDigest.isEqual(expectedBytes, providedBytes)
    }

    fun enable(
        current: HeadlessAutomationConfig,
        random: SecureRandom = SecureRandom(),
    ): HeadlessAutomationConfig {
        val secret = current.secretToken?.takeIf { isWellFormedSecret(it) } ?: generateSecret(random)
        return HeadlessAutomationConfig(isEnabled = true, secretToken = secret)
    }

    fun disable(): HeadlessAutomationConfig = defaultConfig()

    fun rotateSecret(
        current: HeadlessAutomationConfig,
        random: SecureRandom = SecureRandom(),
    ): HeadlessAutomationConfig {
        if (!current.isEnabled) return defaultConfig()
        return HeadlessAutomationConfig(
            isEnabled = true,
            secretToken = generateSecret(random),
        )
    }

    /** Disables automation and wipes the per-install secret on logout or removal of all servers. */
    fun resetForLogout(): HeadlessAutomationConfig = defaultConfig()

    /** Disables automation and wipes the per-install secret when no configured servers remain. */
    fun resetForNoServers(): HeadlessAutomationConfig = defaultConfig()

    /**
     * Evaluates whether an incoming external intent may run headlessly, must prompt for explicit
     * user confirmation, or must be denied fail-closed with zero network/queue/result side effects.
     */
    fun evaluate(
        surface: HeadlessInvocationSurface,
        kind: HeadlessActionKind,
        config: HeadlessAutomationConfig,
        providedSecret: String?,
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
    ): HeadlessCallerDecision {
        // 1. App Lock always wins fail-closed before any caller check or UI prompt.
        if (!AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled, isAppLocked)) {
            return HeadlessCallerDecision.DenyLocked()
        }

        // 2. Verified automation caller: explicit opt-in ON + constant-time per-install secret match.
        val isVerifiedCaller = config.isEnabled && constantTimeMatches(config.secretToken, providedSecret)
        if (isVerifiedCaller) {
            return HeadlessCallerDecision.AllowHeadless
        }

        // 3. Unverified caller handling (either opt-in OFF or missing/wrong automation key):
        //    - BroadcastReceiver: NEVER allow any unverified execution or queue write.
        //    - ASK_POCKET_AGENT & CHECK_STATUS: NEVER allow or return results to an unverified caller.
        //    - Activity CAPTURE (Google App Actions BII CREATE_NOTE): require explicit user confirmation
        //      UI with zero pre-confirmation network/queue side effects and zero result data returned.
        if (surface == HeadlessInvocationSurface.ACTIVITY && kind == HeadlessActionKind.CAPTURE) {
            return HeadlessCallerDecision.RequireUserConfirmation
        }

        return if (!config.isEnabled) {
            HeadlessCallerDecision.DenyDisabled()
        } else {
            HeadlessCallerDecision.DenyUnauthorized()
        }
    }

    /**
     * Returns true ONLY when the caller is cryptographically verified and allowed to receive
     * structured result extras / dialog text (e.g. `ASK_POCKET_AGENT` answer or `CHECK_STATUS` counts).
     */
    fun mayReturnResultToCaller(
        decision: HeadlessCallerDecision,
        kind: HeadlessActionKind,
    ): Boolean = when (decision) {
        HeadlessCallerDecision.AllowHeadless -> when (kind) {
            HeadlessActionKind.CAPTURE,
            HeadlessActionKind.CHECK_STATUS,
            HeadlessActionKind.ASK_POCKET_AGENT,
            HeadlessActionKind.OPEN_QUICK_CAPTURE,
            -> true
        }

        HeadlessCallerDecision.RequireUserConfirmation,
        is HeadlessCallerDecision.DenyDisabled,
        is HeadlessCallerDecision.DenyUnauthorized,
        is HeadlessCallerDecision.DenyLocked,
        -> false
    }
}
