package com.shifamily.pocketagent.core

import java.util.UUID

/** Identifies which subsystem owns the device microphone inside `AudioFocusManager`. */
enum class AudioMicOwnerKind(
    val wireValue: String,
    val displayName: String,
) {
    WEB_VOICE("web-voice", "active voice session"),
    VOICE_MEMO("voice-memo", "voice memo recording"),
    ON_DEVICE_DICTATION("on-device-dictation", "offline dictation"),
    MEETING_RECORDER("meeting-recorder", "meeting recording");

    companion object {
        fun fromWire(value: String?): AudioMicOwnerKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Single-mic lease entry tracked by [AudioMicOwnershipState]. */
data class AudioMicLease(
    val ownerId: String,
    val kind: AudioMicOwnerKind,
)

/** Result of attempting to acquire exclusive single-mic ownership. */
sealed class AudioMicLeaseAcquireResult {
    data object Acquired : AudioMicLeaseAcquireResult()
    data object AlreadyOwned : AudioMicLeaseAcquireResult()
    data class Busy(val currentOwner: AudioMicOwnerKind) : AudioMicLeaseAcquireResult()

    val isAcquired: Boolean
        get() = this is Acquired || this is AlreadyOwned
}

/**
 * Pure-JVM single-mic ownership coordinator shared between WebView voice sessions
 * (`AudioFocusManager`), M4A voice memos (`VoiceMemoRecorder`), and on-device offline
 * dictation (`OnDeviceSpeechRecognizer`) (PA-383, mirrors iOS PA-356 `AudioMicOwnershipState`).
 *
 * Prevents concurrent microphone capture conflicts across Chromium WebView,
 * Android `MediaRecorder`, and `SpeechRecognizer`.
 */
data class AudioMicOwnershipState(
    val activeLease: AudioMicLease? = null,
) {
    val isMicBusy: Boolean
        get() = activeLease != null

    fun isOwnedBy(ownerId: String): Boolean = activeLease?.ownerId == ownerId

    fun acquire(
        ownerId: String,
        kind: AudioMicOwnerKind,
    ): Pair<AudioMicOwnershipState, AudioMicLeaseAcquireResult> {
        val current = activeLease
        if (current != null) {
            return if (current.ownerId == ownerId) {
                copy(activeLease = AudioMicLease(ownerId = ownerId, kind = kind)) to
                    AudioMicLeaseAcquireResult.AlreadyOwned
            } else {
                this to AudioMicLeaseAcquireResult.Busy(currentOwner = current.kind)
            }
        }
        return copy(activeLease = AudioMicLease(ownerId = ownerId, kind = kind)) to
            AudioMicLeaseAcquireResult.Acquired
    }

    /** Releases the microphone lease ONLY if [ownerId] currently owns it. */
    fun release(ownerId: String): Pair<AudioMicOwnershipState, Boolean> {
        if (activeLease?.ownerId != ownerId) return this to false
        return copy(activeLease = null) to true
    }

    /** Forces release of any active lease (e.g. App Lock or teardown). */
    fun releaseAll(): AudioMicOwnershipState = copy(activeLease = null)
}

/** Pure-JVM snapshot of active leases inside `AudioFocusManager`. */
data class AudioSessionLeaseSnapshot(
    val webVoiceInstanceCount: Int = 0,
    val activeMicOwner: AudioMicOwnerKind? = null,
) {
    /** True when at least one WebView voice session holds an active lease. */
    val hasWebVoiceLease: Boolean
        get() = webVoiceInstanceCount > 0

    /** True when a native capture subsystem (offline dictation or voice memo) owns the mic. */
    val hasNativeMicLease: Boolean
        get() = activeMicOwner != null && activeMicOwner != AudioMicOwnerKind.WEB_VOICE

    /**
     * True when any microphone/voice capture lease (web voice or native dictation/memo)
     * is active. Spoken status cues must stay silent while this is true.
     */
    val isAnyVoiceOrMicActive: Boolean
        get() = hasWebVoiceLease || activeMicOwner != null
}

/**
 * Pure-JVM policy deciding when `AudioFocusManager` manages communication-device routing,
 * `MediaSession`, and spoken-cue suppression.
 *
 * Invariant: `MediaSession` and `MODE_IN_COMMUNICATION` routing apply strictly to web voice
 * leases (`hasWebVoiceLease`), never to native `.onDeviceDictation` or `.voiceMemo` leases so
 * `SpeechRecognizer` and `MediaRecorder` never fight over `AudioManager` communication mode.
 */
object AudioSessionLeasePolicy {
    fun shouldManageMediaSession(snapshot: AudioSessionLeaseSnapshot): Boolean =
        snapshot.hasWebVoiceLease

    fun shouldManageCommunicationRouting(snapshot: AudioSessionLeaseSnapshot): Boolean =
        snapshot.hasWebVoiceLease

    fun shouldSuppressSpokenCues(snapshot: AudioSessionLeaseSnapshot): Boolean =
        snapshot.isAnyVoiceOrMicActive
}

/** Capabilities reported by Android's `SpeechRecognizer` on the current device. */
data class OnDeviceSpeechAvailability(
    /** True on Android 13+ (API 33+) where `SpeechRecognizer.createOnDeviceSpeechRecognizer` exists. */
    val isOnDeviceApiSupported: Boolean,
    /** True when `SpeechRecognizer.isOnDeviceRecognitionAvailable(context)` returns true. */
    val isOnDeviceRecognitionAvailable: Boolean,
    /** True when standard `SpeechRecognizer.isRecognitionAvailable(context)` returns true. */
    val isCloudRecognitionAvailable: Boolean,
    val localeTag: String = "",
) {
    val supportsOnDeviceRecognition: Boolean
        get() = isOnDeviceApiSupported && isOnDeviceRecognitionAvailable

    val isAnyRecognizerAvailable: Boolean
        get() = supportsOnDeviceRecognition || isCloudRecognitionAvailable
}

/** Explicit reason why on-device speech recognition cannot start. */
sealed class OnDeviceSpeechBlockReason {
    data object Locked : OnDeviceSpeechBlockReason()
    data object Backgrounded : OnDeviceSpeechBlockReason()
    data object RecognizerUnavailable : OnDeviceSpeechBlockReason()
    data object PermissionDenied : OnDeviceSpeechBlockReason()
    data class MicBusy(val currentOwner: AudioMicOwnerKind) : OnDeviceSpeechBlockReason()

    val userMessage: String
        get() = when (this) {
            Locked -> "Unlock PocketAgent to use offline dictation."
            Backgrounded -> "Return to PocketAgent to use offline dictation."
            RecognizerUnavailable -> "Speech recognition is not available on this device."
            PermissionDenied -> "Microphone permission is required for dictation. Enable it in Android Settings."
            is MicBusy -> "Microphone is busy with ${currentOwner.displayName}. Stop it before starting dictation."
        }
}

/** Policy decision returned by [OnDeviceSpeechPolicy.evaluateStart]. */
sealed class OnDeviceSpeechStartDecision {
    /** Proceed using either `createOnDeviceSpeechRecognizer` (`true`) or disclosed cloud fallback (`false`). */
    data class Start(
        val useOnDeviceRecognizer: Boolean,
        val disclosureMessage: String?,
    ) : OnDeviceSpeechStartDecision()

    /**
     * On-device speech model is unavailable; MUST explicitly disclose and obtain user
     * confirmation before sending any audio to Android's cloud speech recognition service.
     */
    data class RequiresCloudDisclosure(val message: String) : OnDeviceSpeechStartDecision()

    /** Cannot start recognition due to App Lock, backgrounding, permission, or mic contention. */
    data class Blocked(val reason: OnDeviceSpeechBlockReason) : OnDeviceSpeechStartDecision()
}

/** Hard text bounds and disclosure copy for on-device dictation (PA-383). */
object OnDeviceSpeechLimits {
    const val MAX_TRANSCRIPT_CODE_POINTS: Int = 4_000
    const val CLOUD_DISCLOSURE_MESSAGE: String =
        "On-device offline speech recognition is unavailable on this device. Continuing uses your device's cloud speech recognition service, which sends audio off-device."
    const val ACTIVE_CLOUD_FALLBACK_DISCLOSURE: String =
        "Using cloud speech recognition (on-device model unavailable)."
}

/**
 * Pure-JVM policy governing PA-383 on-device offline speech-to-text across
 * `NativeQuickCaptureSheet` and `CommandPaletteDialog`.
 *
 * Invariants:
 * - Always prefers `SpeechRecognizer.createOnDeviceSpeechRecognizer` (Android 13+) when available.
 * - Never silently falls back to cloud recognition when the on-device model is unavailable;
 *   requires explicit user disclosure/confirmation first.
 * - Coordinates single-mic ownership via [AudioMicOwnershipState].
 * - Strictly refuses and stops immediately when App Lock is active or the app is backgrounded.
 */
object OnDeviceSpeechPolicy {
    fun evaluateStart(
        availability: OnDeviceSpeechAvailability,
        hasRecordAudioPermission: Boolean,
        allowCloudFallback: Boolean,
        isLocked: Boolean,
        isBackgrounded: Boolean,
        micOwnership: AudioMicOwnershipState,
        requesterId: String,
    ): OnDeviceSpeechStartDecision {
        if (isLocked) {
            return OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.Locked)
        }
        if (isBackgrounded) {
            return OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.Backgrounded)
        }
        if (!hasRecordAudioPermission) {
            return OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.PermissionDenied)
        }
        if (!availability.isAnyRecognizerAvailable) {
            return OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.RecognizerUnavailable)
        }
        val activeLease = micOwnership.activeLease
        if (activeLease != null && activeLease.ownerId != requesterId) {
            return OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.MicBusy(activeLease.kind))
        }

        if (availability.supportsOnDeviceRecognition) {
            return OnDeviceSpeechStartDecision.Start(
                useOnDeviceRecognizer = true,
                disclosureMessage = null,
            )
        }

        if (allowCloudFallback) {
            return OnDeviceSpeechStartDecision.Start(
                useOnDeviceRecognizer = false,
                disclosureMessage = OnDeviceSpeechLimits.ACTIVE_CLOUD_FALLBACK_DISCLOSURE,
            )
        }

        return OnDeviceSpeechStartDecision.RequiresCloudDisclosure(
            message = OnDeviceSpeechLimits.CLOUD_DISCLOSURE_MESSAGE,
        )
    }

    /** Normalizes and caps recognized dictation text safely at Unicode code-point boundaries. */
    fun sanitizeTranscript(raw: String): String {
        val cleaned = raw.replace("\u0000", "").trim()
        if (cleaned.isEmpty()) return ""
        return AppSearchRequestValidator.truncateSafeUnicode(
            cleaned,
            OnDeviceSpeechLimits.MAX_TRANSCRIPT_CODE_POINTS,
        ).trim()
    }

    /** Appends dictated text cleanly onto an existing composer draft with spacing. */
    fun mergeDictatedText(base: String, dictated: String): String {
        val cleanDictated = sanitizeTranscript(dictated)
        if (cleanDictated.isEmpty()) return base
        if (base.trim().isEmpty()) return cleanDictated
        return if (base.endsWith(" ") || base.endsWith("\n")) {
            base + cleanDictated
        } else {
            "$base $cleanDictated"
        }
    }

    /** Normalizes Android `RecognitionListener.onRmsChanged(rmsdB)` into `0.0..1.0`. */
    fun normalizeRmsDb(rmsDb: Float): Double {
        if (!rmsDb.isFinite()) return 0.0
        return ((rmsDb + 2.0) / 12.0).coerceIn(0.0, 1.0)
    }
}

/** Result of advancing [OnDeviceSpeechSessionState.begin]. */
data class OnDeviceSpeechBeginResult(
    val state: OnDeviceSpeechSessionState,
    val micOwnership: AudioMicOwnershipState,
    val decision: OnDeviceSpeechStartDecision,
)

/**
 * Pure-JVM lifecycle state machine for an on-device dictation session, guaranteeing
 * single-mic lease coordination and immediate cleanup on cancel, App Lock, or background.
 */
data class OnDeviceSpeechSessionState(
    val ownerId: String = "dictation-${UUID.randomUUID()}",
    val isListening: Boolean = false,
    val usesOnDeviceRecognizer: Boolean = true,
    val transcript: String = "",
    val pendingCloudDisclosure: String? = null,
    val activeDisclosure: String? = null,
    val lastError: String? = null,
) {
    fun begin(
        availability: OnDeviceSpeechAvailability,
        hasRecordAudioPermission: Boolean,
        allowCloudFallback: Boolean,
        isLocked: Boolean,
        isBackgrounded: Boolean,
        micOwnership: AudioMicOwnershipState,
    ): OnDeviceSpeechBeginResult {
        val decision = OnDeviceSpeechPolicy.evaluateStart(
            availability = availability,
            hasRecordAudioPermission = hasRecordAudioPermission,
            allowCloudFallback = allowCloudFallback,
            isLocked = isLocked,
            isBackgrounded = isBackgrounded,
            micOwnership = micOwnership,
            requesterId = ownerId,
        )

        return when (decision) {
            is OnDeviceSpeechStartDecision.Start -> {
                val (nextMic, acquireResult) = micOwnership.acquire(
                    ownerId = ownerId,
                    kind = AudioMicOwnerKind.ON_DEVICE_DICTATION,
                )
                if (!acquireResult.isAcquired) {
                    val owner = (acquireResult as? AudioMicLeaseAcquireResult.Busy)?.currentOwner
                        ?: AudioMicOwnerKind.WEB_VOICE
                    val reason = OnDeviceSpeechBlockReason.MicBusy(owner)
                    OnDeviceSpeechBeginResult(
                        state = copy(
                            isListening = false,
                            pendingCloudDisclosure = null,
                            activeDisclosure = null,
                            lastError = reason.userMessage,
                        ),
                        micOwnership = nextMic,
                        decision = OnDeviceSpeechStartDecision.Blocked(reason),
                    )
                } else {
                    OnDeviceSpeechBeginResult(
                        state = copy(
                            isListening = true,
                            usesOnDeviceRecognizer = decision.useOnDeviceRecognizer,
                            transcript = "",
                            pendingCloudDisclosure = null,
                            activeDisclosure = decision.disclosureMessage,
                            lastError = null,
                        ),
                        micOwnership = nextMic,
                        decision = decision,
                    )
                }
            }

            is OnDeviceSpeechStartDecision.RequiresCloudDisclosure -> OnDeviceSpeechBeginResult(
                state = copy(
                    isListening = false,
                    pendingCloudDisclosure = decision.message,
                    activeDisclosure = null,
                    lastError = null,
                ),
                micOwnership = micOwnership,
                decision = decision,
            )

            is OnDeviceSpeechStartDecision.Blocked -> OnDeviceSpeechBeginResult(
                state = copy(
                    isListening = false,
                    pendingCloudDisclosure = null,
                    activeDisclosure = null,
                    lastError = decision.reason.userMessage,
                ),
                micOwnership = micOwnership,
                decision = decision,
            )
        }
    }

    fun updateTranscript(raw: String, isLocked: Boolean): OnDeviceSpeechSessionState {
        if (!isListening || isLocked) return this
        return copy(transcript = OnDeviceSpeechPolicy.sanitizeTranscript(raw))
    }

    /** Stops listening cleanly while retaining the finalized transcript for the caller. */
    fun stop(micOwnership: AudioMicOwnershipState): Pair<OnDeviceSpeechSessionState, AudioMicOwnershipState> {
        val (nextMic, _) = micOwnership.release(ownerId)
        return copy(
            isListening = false,
            activeDisclosure = null,
        ) to nextMic
    }

    /** Cancels and clears all transient transcript/disclosure state and releases the mic lease. */
    fun cancel(micOwnership: AudioMicOwnershipState): Pair<OnDeviceSpeechSessionState, AudioMicOwnershipState> {
        val (nextMic, _) = micOwnership.release(ownerId)
        return copy(
            isListening = false,
            transcript = "",
            pendingCloudDisclosure = null,
            activeDisclosure = null,
            lastError = null,
        ) to nextMic
    }

    /** Immediately stops, clears transient speech state, and releases mic ownership on App Lock. */
    fun onAppLock(micOwnership: AudioMicOwnershipState): Pair<OnDeviceSpeechSessionState, AudioMicOwnershipState> =
        cancel(micOwnership)

    /** Immediately stops and releases mic ownership when app moves to background. */
    fun onBackground(micOwnership: AudioMicOwnershipState): Pair<OnDeviceSpeechSessionState, AudioMicOwnershipState> {
        val (nextMic, _) = micOwnership.release(ownerId)
        return copy(
            isListening = false,
            pendingCloudDisclosure = null,
            activeDisclosure = null,
        ) to nextMic
    }
}
