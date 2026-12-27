package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Closed set of opt-in Bluetooth / wired headphone spoken status cues (PA-383,
 * mirrors iOS PA-356 `SpokenCueKind`).
 *
 * Privacy invariant: announcements use strictly fixed generic templates plus
 * an optional validated short host display label — never reading out prompts,
 * file paths, shell commands, diffs, transcripts, secrets, or note text.
 */
enum class SpokenCueKind(val wireValue: String) {
    AGENT_FINISHED("agent-finished"),
    APPROVAL_NEEDED("approval-needed"),
    BUILD_FAILED("build-failed"),
    BUILD_PASSED("build-passed");

    companion object {
        fun fromWire(value: String?): SpokenCueKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/**
 * Pure-JVM classification of Android `AudioDeviceInfo.getType()` output routes so
 * [SpokenCuePolicy] is 100% unit-testable in `:core:test`.
 *
 * Strictly true ONLY for connected wired or Bluetooth headphone/headset outputs:
 * - `AudioDeviceInfo.TYPE_WIRED_HEADSET` -> [WIRED_HEADSET]
 * - `AudioDeviceInfo.TYPE_WIRED_HEADPHONES` -> [WIRED_HEADPHONES]
 * - `AudioDeviceInfo.TYPE_BLUETOOTH_A2DP` -> [BLUETOOTH_A2DP]
 * - `AudioDeviceInfo.TYPE_BLUETOOTH_SCO` -> [BLUETOOTH_SCO]
 * - `AudioDeviceInfo.TYPE_BLE_HEADSET` -> [BLE_HEADSET]
 *
 * Never speaks over the phone's built-in speaker, earpiece, line-out, or HDMI.
 */
enum class SpokenCueAudioRouteKind(val isHeadphoneOrBluetooth: Boolean) {
    WIRED_HEADSET(true),
    WIRED_HEADPHONES(true),
    BLUETOOTH_A2DP(true),
    BLUETOOTH_SCO(true),
    BLE_HEADSET(true),
    BUILTIN_SPEAKER(false),
    BUILTIN_EARPIECE(false),
    USB_DEVICE(false),
    LINE_OUT(false),
    HDMI(false),
    OTHER(false),
}

/**
 * User preferences for Bluetooth / wired headphone spoken status announcements.
 *
 * Both opt-in flags strictly default to `false` (OFF).
 */
data class SpokenCueSettings(
    val isEnabled: Boolean = false,
    val allowWhileLocked: Boolean = false,
) {
    companion object {
        val DEFAULT = SpokenCueSettings(isEnabled = false, allowWhileLocked = false)
    }
}

/** Validated `announceStatusCue` bridge or internal native status cue request. */
data class SpokenCueRequest(
    val kind: SpokenCueKind,
    val hostLabel: String? = null,
)

/** Explicit reason why a spoken status announcement was suppressed. */
enum class SpokenCueSuppressionReason(val wireValue: String) {
    DISABLED_BY_OPT_IN("disabledByOptIn"),
    UNAUTHENTICATED("unauthenticated"),
    APP_LOCKED("appLocked"),
    NO_HEADPHONE_ROUTE("noHeadphoneRoute"),
    ACTIVE_VOICE_LEASE("activeVoiceLease"),
    COOLDOWN_ACTIVE("cooldownActive"),
}

/** Pure policy decision returned by [SpokenCuePolicy.evaluate]. */
sealed class SpokenCueDecision {
    data class Speak(val text: String) : SpokenCueDecision()
    data class Suppressed(val reason: SpokenCueSuppressionReason) : SpokenCueDecision()

    val spokenText: String?
        get() = (this as? Speak)?.text
}

/** Hard caps, prefs identifiers, and strict key allowlist for `announceStatusCue`. */
object SpokenCueLimits {
    const val MAX_HOST_LABEL_CODE_POINTS: Int = 40
    const val MAX_HOST_LABEL_WORDS: Int = 3
    const val DEFAULT_COOLDOWN_MS: Long = 4_000L

    const val PREFS_NAME: String = "pocketagent_spoken_cues_prefs"
    const val ENABLED_PREF_KEY: String = "com.shifamily.pocketagent.spokenCues.enabled.v1"
    const val ALLOW_LOCKED_PREF_KEY: String = "com.shifamily.pocketagent.spokenCues.allowWhileLocked.v1"

    val ALLOWED_BRIDGE_KEYS: Set<String> = setOf(
        "type",
        "kind",
        "hostLabel",
    )
}

/**
 * Strict validator for incoming `announceStatusCue` JS -> Kotlin bridge messages.
 *
 * Rejects any extra fields (`command`, `prompt`, `body`, `text`, `message`, `diff`,
 * `path`, `transcript`, `note`, `secret`, etc.) with [BridgeMessageError.DisallowedField]
 * so raw user/agent text can never cross into Android `TextToSpeech`.
 */
object SpokenCueRequestValidator {
    fun decode(obj: JsonObject): SpokenCueRequest {
        for (key in obj.keys.sorted()) {
            if (key !in SpokenCueLimits.ALLOWED_BRIDGE_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val kindPrim = obj["kind"] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField("kind")
        if (!kindPrim.isString) {
            throw BridgeMessageError.InvalidField("kind")
        }
        val kind = SpokenCueKind.fromWire(kindPrim.contentOrNull)
            ?: throw BridgeMessageError.InvalidField("kind")

        val hostLabel: String? = when (val rawHost = obj["hostLabel"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawHost as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("hostLabel")
                }
                val trimmed = prim.contentOrNull.orEmpty().trim()
                if (trimmed.isEmpty()) {
                    null
                } else {
                    SpokenCuePolicy.validateHostLabel(trimmed)
                        ?: throw BridgeMessageError.InvalidField("hostLabel")
                }
            }
        }

        return SpokenCueRequest(kind = kind, hostLabel = hostLabel)
    }
}

/**
 * Pure-JVM policy governing opt-in Bluetooth / wired headphone spoken cues (PA-383).
 *
 * Enforces:
 * 1. Default-OFF opt-in ([SpokenCueSettings.DEFAULT.isEnabled] == `false`).
 * 2. Strict wired/Bluetooth headphone output route gating only (never built-in speaker).
 * 3. Immediate suppression whenever any voice/dictation/memo audio lease is active.
 * 4. App Lock suppression unless the user explicitly opts into locked cues (also default OFF).
 * 5. Strictly fixed generic templates + validated short host display label — rejecting
 *    shell commands, file paths, diffs, prompts, and secrets.
 */
object SpokenCuePolicy {
    private val forbiddenCommandPrefixes = listOf(
        "rm ",
        "sudo ",
        "git ",
        "curl ",
        "wget ",
        "bash ",
        "sh ",
        "zsh ",
        "python ",
        "python3 ",
        "node ",
        "npm ",
        "pnpm ",
        "yarn ",
        "docker ",
        "kubectl ",
        "ssh ",
        "scp ",
        "chmod ",
        "chown ",
        "cat ",
        "grep ",
        "sed ",
        "awk ",
        "export ",
        "approve ",
        "run ",
        "delete ",
        "select ",
    )

    private val forbiddenSubstrings = listOf(
        "/",
        "\\",
        "..",
        "+++",
        "---",
        "@@",
        "://",
        "$(",
        "`",
        ";",
        "|",
        "&",
        ">",
        "<",
        "=",
        "\"",
        "'",
        "{",
        "}",
        "[",
        "]",
        "(",
        ")",
        "-----begin",
        "bearer ",
    )

    /**
     * Validates and normalizes an optional host display label.
     *
     * Returns `null` for anything resembling a shell command, file path, diff,
     * multi-sentence prompt, secret/token, control character, unpaired surrogate,
     * or disallowed punctuation so untrusted strings can NEVER be spoken aloud.
     */
    fun validateHostLabel(raw: String?): String? {
        if (raw == null) return null
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        if (raw.any { it == '\n' || it == '\r' || Character.isISOControl(it) }) return null

        val collapsed = raw
            .trim()
            .split(Regex("\\s+"))
            .filter { it.isNotEmpty() }
            .joinToString(" ")
        if (collapsed.isEmpty()) return null

        val codePointCount = collapsed.codePointCount(0, collapsed.length)
        if (codePointCount > SpokenCueLimits.MAX_HOST_LABEL_CODE_POINTS) return null

        val words = collapsed.split(' ')
        if (words.size > SpokenCueLimits.MAX_HOST_LABEL_WORDS) return null

        val lower = collapsed.lowercase()
        if (forbiddenSubstrings.any { lower.contains(it) }) return null
        if (forbiddenCommandPrefixes.any { lower.startsWith(it) }) return null
        if (AppSearchRequestValidator.looksLikeSecret(collapsed)) return null

        var hasLetterOrDigit = false
        var i = 0
        while (i < collapsed.length) {
            val cp = collapsed.codePointAt(i)
            val isAllowedPunctuation = cp == ' '.code || cp == '-'.code || cp == '_'.code || cp == '.'.code
            val isAlnum = Character.isLetterOrDigit(cp)
            if (!isAlnum && !isAllowedPunctuation) return null
            if (isAlnum) hasLetterOrDigit = true
            i += Character.charCount(cp)
        }
        if (!hasLetterOrDigit) return null

        return collapsed
    }

    /**
     * Formats a strictly generic spoken announcement from the closed [SpokenCueKind]
     * enum and optional validated host display label.
     *
     * Unsafe [hostLabel] values (commands, paths, prompts, secrets, diffs) are silently
     * discarded so only the fixed generic template is ever spoken.
     */
    fun formatAnnouncement(
        kind: SpokenCueKind,
        hostLabel: String? = null,
    ): String {
        val safeHost = validateHostLabel(hostLabel)
        return when (kind) {
            SpokenCueKind.AGENT_FINISHED ->
                if (safeHost != null) "Agent finished on $safeHost" else "Agent finished"

            SpokenCueKind.APPROVAL_NEEDED ->
                if (safeHost != null) "Approval needed on $safeHost" else "Approval needed"

            SpokenCueKind.BUILD_FAILED -> "Build failed"
            SpokenCueKind.BUILD_PASSED -> "Build passed"
        }
    }

    /** True when at least one active audio output device is a wired or Bluetooth headphone/headset. */
    fun hasHeadphoneOrBluetoothRoute(outputRoutes: List<SpokenCueAudioRouteKind>): Boolean =
        outputRoutes.any { it.isHeadphoneOrBluetooth }

    /** Evaluates every opt-in, privacy, route, lease, lock, and cooldown gate. */
    fun evaluate(
        request: SpokenCueRequest,
        settings: SpokenCueSettings,
        outputRoutes: List<SpokenCueAudioRouteKind>,
        hasActiveVoiceLease: Boolean,
        isLocked: Boolean,
        isAuthenticated: Boolean = true,
        nowEpochMs: Long = System.currentTimeMillis(),
        lastSpokenAtByKind: Map<SpokenCueKind, Long> = emptyMap(),
        cooldownMs: Long = SpokenCueLimits.DEFAULT_COOLDOWN_MS,
    ): SpokenCueDecision {
        if (!settings.isEnabled) {
            return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.DISABLED_BY_OPT_IN)
        }
        if (!isAuthenticated) {
            return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.UNAUTHENTICATED)
        }
        if (!AppLockPolicy.allowsSpokenCue(isLocked = isLocked, allowWhileLocked = settings.allowWhileLocked)) {
            return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.APP_LOCKED)
        }
        if (hasActiveVoiceLease) {
            return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.ACTIVE_VOICE_LEASE)
        }
        if (!hasHeadphoneOrBluetoothRoute(outputRoutes)) {
            return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.NO_HEADPHONE_ROUTE)
        }
        if (cooldownMs > 0L) {
            val lastSpoken = lastSpokenAtByKind[request.kind]
            if (lastSpoken != null) {
                val elapsed = nowEpochMs - lastSpoken
                if (elapsed in 0L until cooldownMs) {
                    return SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.COOLDOWN_ACTIVE)
                }
            }
        }
        val text = formatAnnouncement(kind = request.kind, hostLabel = request.hostLabel)
        return SpokenCueDecision.Speak(text = text)
    }

    /** Maps a background SSE push alert kind onto a generic spoken cue (never reading raw bodies). */
    fun cueRequestForPushAlert(
        kind: NativePushKind,
        hostLabel: String? = null,
    ): SpokenCueRequest? = when (kind) {
        NativePushKind.APPROVAL -> SpokenCueRequest(
            kind = SpokenCueKind.APPROVAL_NEEDED,
            hostLabel = validateHostLabel(hostLabel),
        )

        NativePushKind.TURN_COMPLETE -> SpokenCueRequest(
            kind = SpokenCueKind.AGENT_FINISHED,
            hostLabel = validateHostLabel(hostLabel),
        )

        NativePushKind.BUILD_FAILED -> SpokenCueRequest(kind = SpokenCueKind.BUILD_FAILED)

        NativePushKind.BUILD_PASSED -> SpokenCueRequest(kind = SpokenCueKind.BUILD_PASSED)

        NativePushKind.IDLE,
        NativePushKind.INFO,
        NativePushKind.BROWSER_HELP,
        -> null
    }

    /** Maps a terminal CI LiveActivity SSE transition onto a fixed generic build status cue. */
    fun cueRequestForLiveActivity(event: LiveActivityStreamEvent): SpokenCueRequest? {
        if (event.activityKind != LiveActivityKind.CI) return null
        return when (event.phase) {
            LiveActivityPhase.PASSED -> SpokenCueRequest(kind = SpokenCueKind.BUILD_PASSED)
            LiveActivityPhase.FAILED -> SpokenCueRequest(kind = SpokenCueKind.BUILD_FAILED)
            else -> null
        }
    }
}
