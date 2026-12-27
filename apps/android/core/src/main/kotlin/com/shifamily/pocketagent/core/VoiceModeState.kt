package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.UUID
import kotlin.math.max

/** Single rendered line in the strictly in-memory active-turn caption feed for `VoiceModeScreen`. */
data class VoiceCaptionLine(
    val id: String = UUID.randomUUID().toString(),
    val role: NativeVoiceCaptionRole,
    val text: String,
    val isFinal: Boolean = false,
    val turnId: String? = null,
)

/** Validated `openVoiceMode` bridge payload. */
data class VoiceModeOpenRequest(
    val mode: NativeVoiceMode? = null,
    val hostLabel: String? = null,
)

/** Tactile pulse emitted on Voice Mode turn boundaries (PA-383). */
enum class VoiceModeHapticEvent(val hapticStyle: NativeHapticStyle) {
    SPEECH_START(NativeHapticStyle.LIGHT),
    TURN_COMPLETE(NativeHapticStyle.SUCCESS),
    PENDING_APPROVAL(NativeHapticStyle.WARNING),
}

/** Hard memory and privacy bounds for PA-383 full-screen native Voice Mode. */
object VoiceModeLimits {
    const val MAX_CAPTION_LINES: Int = 6
    const val MAX_CAPTION_TEXT_LENGTH: Int = 280
    const val MAX_TOTAL_CAPTION_CODE_POINTS: Int = 1_200
    const val MAX_TURN_ID_LENGTH: Int = 64
    const val MAX_HOST_LABEL_LENGTH: Int = 40

    val OPEN_VOICE_MODE_KEYS: Set<String> = setOf(
        "type",
        "mode",
        "hostLabel",
    )

    val CAPTION_KEYS: Set<String> = setOf(
        "role",
        "text",
        "isFinal",
        "turnId",
    )
}

/** Adaptive caption container width across phones, unfolded foldables, and tablets. */
object VoiceModeCaptionLayout {
    fun maxCaptionWidthDp(windowWidthDp: Int): Int = when {
        windowWidthDp >= 960 -> 640
        windowWidthDp >= 600 -> 540
        else -> 440
    }
}

/** Strict allowlist validator for `openVoiceMode` and transient caption text sanitization. */
object VoiceModeValidator {
    fun decodeOpenVoiceMode(obj: JsonObject): VoiceModeOpenRequest {
        for (key in obj.keys.sorted()) {
            if (key !in VoiceModeLimits.OPEN_VOICE_MODE_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val mode: NativeVoiceMode? = when (val rawMode = obj["mode"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawMode as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("mode")
                }
                NativeVoiceMode.fromWire(prim.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("mode")
            }
        }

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

        return VoiceModeOpenRequest(mode = mode, hostLabel = hostLabel)
    }

    /**
     * Collapses control chars, newlines, and whitespace and caps caption text safely at
     * [VoiceModeLimits.MAX_CAPTION_TEXT_LENGTH] Unicode code points without splitting surrogate pairs.
     */
    fun sanitizeCaptionText(raw: String): String {
        val sb = StringBuilder(minOf(raw.length, VoiceModeLimits.MAX_CAPTION_TEXT_LENGTH))
        var previousWasSpace = true
        var codePointCount = 0
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (!Character.isValidCodePoint(cp) || cp in 0xD800..0xDFFF) {
                continue
            }
            val isControlOrNewline = Character.isISOControl(cp) || cp == '\n'.code || cp == '\r'.code
            val isSpace = cp == ' '.code || cp == '\t'.code || Character.isWhitespace(cp)
            if (isControlOrNewline || isSpace) {
                if (!previousWasSpace && codePointCount < VoiceModeLimits.MAX_CAPTION_TEXT_LENGTH) {
                    sb.append(' ')
                    codePointCount += 1
                    previousWasSpace = true
                }
                continue
            }
            if (codePointCount >= VoiceModeLimits.MAX_CAPTION_TEXT_LENGTH) break
            sb.appendCodePoint(cp)
            codePointCount += 1
            previousWasSpace = false
        }
        return sb.toString().trim()
    }
}

/**
 * Pure-JVM state machine governing PA-383 full-screen native Voice Mode (mirrors iOS PA-356
 * `VoiceMode.swift`).
 *
 * Invariants:
 * - Presentation is strictly gated by [AppLockPolicy.allowsVoiceModePresentation] (denied while
 *   locked, dismissed immediately on lock).
 * - Transient active-turn captions stay strictly in memory (bounded by
 *   [VoiceModeLimits.MAX_CAPTION_LINES] and [VoiceModeLimits.MAX_TOTAL_CAPTION_CODE_POINTS])
 *   and are cleared immediately on dismiss, App Lock, logout, server switch, server delete, or
 *   session end (`!voice.active`). Never persisted to disk, prefs, or logs.
 * - Holds an automatic `KeepAwakeManager` native lease strictly while presented and unlocked.
 * - Emits turn-boundary haptics (`light` on speech start, `success` on turn complete,
 *   `warning` on pending approval) strictly while presented and unlocked.
 */
data class VoiceModeState(
    val isPresented: Boolean = false,
    val isLocked: Boolean = false,
    val voice: VoiceStateSyncPayload = VoiceStateSyncPayload.INACTIVE,
    val preferredMode: NativeVoiceMode? = null,
    val hostLabel: String? = null,
    val captions: List<VoiceCaptionLine> = emptyList(),
    val activeTurnId: String? = null,
    val pendingApprovalsCount: Int = 0,
) {
    /** Normalized view guaranteeing captions can never exist while closed or locked. */
    val effectiveCaptions: List<VoiceCaptionLine>
        get() = if (isLocked || !isPresented) emptyList() else captions

    /** Automatic `KeepAwakeManager` native lease held strictly while open and unlocked. */
    val shouldHoldKeepAwakeLease: Boolean
        get() = isPresented && !isLocked

    /** Effective mode displayed in the Voice Mode header and controls. */
    val displayMode: NativeVoiceMode
        get() = voice.mode ?: preferredMode ?: NativeVoiceMode.GEMINI_LIVE

    /** Effective turn phase driving the 120 Hz Compose Canvas reactive orb and primary button. */
    val effectivePhase: NativeVoicePhase
        get() {
            voice.phase?.let { return it }
            if (!voice.active) return NativeVoicePhase.IDLE
            if (voice.playbackLevel > 0.02) return NativeVoicePhase.SPEAKING
            return if (voice.muted) NativeVoicePhase.IDLE else NativeVoicePhase.LISTENING
        }

    /** Combined reactive visual energy (`0.0..1.0`) driving the 120 Hz orb. */
    val visualEnergy: Double
        get() {
            if (isLocked) return 0.0
            val mic = if (voice.muted) 0.0 else voice.level.coerceIn(0.0, 1.0)
            val playback = voice.playbackLevel.coerceIn(0.0, 1.0)
            return max(mic, playback)
        }

    /** Whether tapping the giant center orb interrupts assistant speech rather than toggling PTT. */
    val isInterruptActionPrimary: Boolean
        get() = voice.active && effectivePhase == NativeVoicePhase.SPEAKING

    /** Opens full-screen Voice Mode if App Lock allows modal presentation & media capture. */
    fun open(
        mode: NativeVoiceMode? = null,
        hostLabel: String? = null,
        isLocked: Boolean,
    ): Pair<VoiceModeState, Boolean> {
        if (!AppLockPolicy.allowsVoiceModePresentation(isLocked = isLocked)) {
            return copy(
                isPresented = false,
                isLocked = isLocked,
                captions = emptyList(),
                activeTurnId = null,
            ) to false
        }
        val nextMode = mode ?: preferredMode
        val nextHost = if (hostLabel != null) SpokenCuePolicy.validateHostLabel(hostLabel) else this.hostLabel
        return copy(
            isPresented = true,
            isLocked = false,
            preferredMode = nextMode,
            hostLabel = nextHost,
        ) to true
    }

    /** Closes the full-screen overlay (returning to VoiceHUD if active) and wipes captions immediately. */
    fun dismiss(): VoiceModeState = copy(
        isPresented = false,
        captions = emptyList(),
        activeTurnId = null,
    )

    /** Updates App Lock state. Locking immediately dismisses Voice Mode and wipes captions. */
    fun withLocked(locked: Boolean): VoiceModeState = if (locked) {
        copy(
            isPresented = false,
            isLocked = true,
            captions = emptyList(),
            activeTurnId = null,
            pendingApprovalsCount = 0,
        )
    } else {
        copy(isLocked = false)
    }

    /** Immediately dismisses and wipes all transient voice & caption state on logout. */
    fun onLogout(): VoiceModeState = VoiceModeState(isLocked = isLocked)

    /** Immediately dismisses and wipes all transient voice & caption state on server switch. */
    fun onServerSwitched(): VoiceModeState = onLogout()

    /** Immediately dismisses and wipes all transient voice & caption state on server delete. */
    fun onServerDeleted(): VoiceModeState = onLogout()

    /** Clears active-turn captions from memory immediately. */
    fun clearTransientCaptions(): VoiceModeState = copy(
        captions = emptyList(),
        activeTurnId = null,
    )

    /**
     * Applies an incoming `syncVoiceState` update, maintaining the bounded active-turn caption
     * buffer strictly in memory while open & unlocked and returning any turn-boundary haptic pulse.
     */
    fun applyVoiceState(
        payload: VoiceStateSyncPayload,
        isLocked: Boolean,
    ): Pair<VoiceModeState, VoiceModeHapticEvent?> {
        val previousPhase = effectivePhase
        val nextMode = payload.mode ?: preferredMode

        if (isLocked) {
            return copy(
                isPresented = false,
                isLocked = true,
                voice = payload,
                preferredMode = nextMode,
                captions = emptyList(),
                activeTurnId = null,
                pendingApprovalsCount = 0,
            ) to null
        }

        if (!payload.active) {
            // Session end clears all transient active-turn captions immediately.
            return copy(
                isLocked = false,
                voice = payload,
                preferredMode = nextMode,
                captions = emptyList(),
                activeTurnId = null,
            ) to null
        }

        if (!isPresented) {
            // Never accumulate captions in memory while Voice Mode is closed.
            return copy(
                isLocked = false,
                voice = payload,
                preferredMode = nextMode,
                captions = emptyList(),
                activeTurnId = null,
            ) to null
        }

        var nextState = copy(
            isLocked = false,
            voice = payload,
            preferredMode = nextMode,
        )

        var haptic: VoiceModeHapticEvent? = null
        val turnEvent = payload.turnEvent
        if (turnEvent != null) {
            when (turnEvent) {
                NativeVoiceTurnEvent.SPEECH_START -> {
                    haptic = VoiceModeHapticEvent.SPEECH_START
                }

                NativeVoiceTurnEvent.TURN_COMPLETE -> {
                    haptic = VoiceModeHapticEvent.TURN_COMPLETE
                }

                NativeVoiceTurnEvent.PENDING_APPROVAL -> {
                    nextState = nextState.copy(
                        pendingApprovalsCount = (nextState.pendingApprovalsCount + 1)
                            .coerceAtMost(NativeChromeLimits.MAX_COUNT),
                    )
                    haptic = VoiceModeHapticEvent.PENDING_APPROVAL
                }

                NativeVoiceTurnEvent.CLEAR_CAPTIONS -> {
                    nextState = nextState.clearTransientCaptions()
                }
            }
        } else if (payload.phase == NativeVoicePhase.LISTENING &&
            previousPhase != NativeVoicePhase.LISTENING &&
            previousPhase != NativeVoicePhase.IDLE
        ) {
            // Subtle speech-start pulse when transitioning back to listening.
            haptic = VoiceModeHapticEvent.SPEECH_START
        }

        payload.caption?.let { caption ->
            nextState = nextState.applyCaptionUpdate(caption)
        }

        return nextState to haptic
    }

    /** Records a newly surfaced approval banner while Voice Mode is open (warning haptic). */
    fun notePendingApprovalArrived(isLocked: Boolean): Pair<VoiceModeState, VoiceModeHapticEvent?> {
        if (isLocked || !isPresented) {
            return copy(isLocked = isLocked) to null
        }
        val updated = copy(
            isLocked = false,
            pendingApprovalsCount = (pendingApprovalsCount + 1).coerceAtMost(NativeChromeLimits.MAX_COUNT),
        )
        return updated to VoiceModeHapticEvent.PENDING_APPROVAL
    }

    /** Syncs current aggregate pending approval count from `syncNavState`. */
    fun withPendingApprovalsCount(count: Int, isLocked: Boolean): VoiceModeState = if (isLocked) {
        copy(isLocked = true, pendingApprovalsCount = 0)
    } else {
        copy(
            isLocked = false,
            pendingApprovalsCount = count.coerceIn(0, NativeChromeLimits.MAX_COUNT),
        )
    }

    /**
     * Giant tap-anywhere center orb / primary button action:
     * - Interrupts when the assistant is currently speaking.
     * - Starts voice when no voice session is active yet.
     * - Toggles Push-to-Talk / listening otherwise.
     */
    fun actionForPrimaryTap(isLocked: Boolean): NativeChromeActionPayload? {
        if (isLocked || !isPresented) return null
        val kind = when {
            isInterruptActionPrimary -> NativeChromeActionKind.VOICE_INTERRUPT
            !voice.active -> NativeChromeActionKind.VOICE_START
            else -> NativeChromeActionKind.VOICE_PTT_TOGGLE
        }
        if (!AppLockPolicy.allows(chromeAction = kind, isLocked = isLocked)) return null
        return NativeChromeActionPayload(
            action = kind,
            source = NativeChromeActionSource.VOICE_MODE,
        )
    }

    fun actionForToggleMute(isLocked: Boolean): NativeChromeActionPayload? {
        if (isLocked ||
            !isPresented ||
            !voice.active ||
            !displayMode.supportsMute ||
            !AppLockPolicy.allows(NativeChromeActionKind.VOICE_TOGGLE_MUTE, isLocked = isLocked)
        ) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
            source = NativeChromeActionSource.VOICE_MODE,
        )
    }

    fun actionForEndSession(isLocked: Boolean): Pair<VoiceModeState, NativeChromeActionPayload?> {
        if (isLocked ||
            !isPresented ||
            !AppLockPolicy.allows(NativeChromeActionKind.VOICE_STOP, isLocked = isLocked)
        ) {
            return this to null
        }
        val wasActive = voice.active
        val dismissed = dismiss()
        val payload = if (wasActive) {
            NativeChromeActionPayload(
                action = NativeChromeActionKind.VOICE_STOP,
                source = NativeChromeActionSource.VOICE_MODE,
            )
        } else {
            null
        }
        return dismissed to payload
    }

    private fun applyCaptionUpdate(update: VoiceCaptionUpdate): VoiceModeState {
        val cleanedText = VoiceModeValidator.sanitizeCaptionText(update.text)
        val incomingTurn = update.turnId?.takeIf { it.isNotEmpty() }
        val isFinal = update.isFinal == true

        var nextTurnId = activeTurnId
        val nextLines = captions.toMutableList()

        // Switching to a new turn ID resets prior turn captions so only the active turn lives in memory.
        if (incomingTurn != null) {
            if (nextTurnId != null && nextTurnId != incomingTurn) {
                nextLines.clear()
            }
            nextTurnId = incomingTurn
        }
        val effectiveTurnId = incomingTurn ?: nextTurnId

        // Empty text clears only the matching active in-flight role line.
        if (cleanedText.isEmpty()) {
            val lastIdx = nextLines.indexOfLast { it.role == update.role && !it.isFinal }
            if (lastIdx >= 0) {
                nextLines.removeAt(lastIdx)
            }
            return copy(captions = nextLines, activeTurnId = nextTurnId)
        }

        // Streaming partial for the same role + turn replaces the active in-flight line.
        val inFlightIdx = nextLines.indexOfLast {
            it.role == update.role && !it.isFinal && it.turnId == effectiveTurnId
        }
        if (inFlightIdx >= 0) {
            nextLines[inFlightIdx] = nextLines[inFlightIdx].copy(
                text = cleanedText,
                isFinal = isFinal,
            )
        } else {
            val last = nextLines.lastOrNull()
            if (last != null &&
                last.role == update.role &&
                last.turnId == effectiveTurnId &&
                (!last.isFinal || cleanedText.startsWith(last.text))
            ) {
                nextLines[nextLines.lastIndex] = last.copy(
                    text = cleanedText,
                    isFinal = isFinal,
                )
            } else {
                nextLines.add(
                    VoiceCaptionLine(
                        role = update.role,
                        text = cleanedText,
                        isFinal = isFinal,
                        turnId = effectiveTurnId,
                    ),
                )
            }
        }

        val bounded = enforceCaptionBounds(nextLines)
        return copy(captions = bounded, activeTurnId = nextTurnId)
    }

    private fun enforceCaptionBounds(lines: MutableList<VoiceCaptionLine>): List<VoiceCaptionLine> {
        while (lines.size > VoiceModeLimits.MAX_CAPTION_LINES) {
            lines.removeAt(0)
        }
        while (totalCodePoints(lines) > VoiceModeLimits.MAX_TOTAL_CAPTION_CODE_POINTS && lines.size > 1) {
            lines.removeAt(0)
        }
        if (totalCodePoints(lines) > VoiceModeLimits.MAX_TOTAL_CAPTION_CODE_POINTS && lines.isNotEmpty()) {
            val trimmed = AppSearchRequestValidator.truncateSafeUnicode(
                lines[0].text,
                VoiceModeLimits.MAX_CAPTION_TEXT_LENGTH,
            )
            lines[0] = lines[0].copy(text = trimmed)
        }
        return lines.toList()
    }

    private fun totalCodePoints(lines: List<VoiceCaptionLine>): Int =
        lines.sumOf { it.text.codePointCount(0, it.text.length) }
}
