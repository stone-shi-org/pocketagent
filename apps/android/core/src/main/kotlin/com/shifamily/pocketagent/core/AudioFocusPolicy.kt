package com.shifamily.pocketagent.core

/** Transition returned by [AudioFocusLeaseTracker] when lease count crosses zero. */
enum class AudioFocusTransition {
    ACTIVATE,
    DEACTIVATE,
    NO_CHANGE,
}

/**
 * Pure JVM ref-counted audio-focus and single-mic lease tracker shared across windows
 * and voice subsystems (PA-369 / PA-375 / PA-383).
 *
 * - Each WebView window (`MainActivity` or `BreakoutActivity`) owns an independent `instanceId`
 *   so closing one Split-Screen window never wedges audio focus open or drops another window's
 *   active voice session.
 * - Coordinates single-mic ownership via [AudioMicOwnershipState] across web voice sessions,
 *   M4A voice memos (`VoiceMemoRecorder`), and on-device offline dictation
 *   (`OnDeviceSpeechRecognizer`).
 * - Explicit `acquireLease` / `releaseLease` ref-counting supports legacy callers.
 * - `releaseAll()` cleanly resets all leases and mic ownership on App Lock or process teardown.
 */
class AudioFocusLeaseTracker {
    private val lock = Any()
    private val webVoiceInstances = LinkedHashSet<String>()
    private val refCountedLeases = LinkedHashMap<String, Int>()
    private var micOwnership = AudioMicOwnershipState()

    val isActive: Boolean
        get() = synchronized(lock) { totalActiveLeasesLocked() > 0 }

    val hasWebVoiceLease: Boolean
        get() = synchronized(lock) { webVoiceInstances.isNotEmpty() }

    val activeLeaseCount: Int
        get() = synchronized(lock) { totalActiveLeasesLocked() }

    val activeWebVoiceInstances: Set<String>
        get() = synchronized(lock) { webVoiceInstances.toSet() }

    val currentMicOwnershipState: AudioMicOwnershipState
        get() = synchronized(lock) { micOwnership }

    val isMicBusy: Boolean
        get() = synchronized(lock) { micOwnership.isMicBusy || webVoiceInstances.isNotEmpty() }

    val activeMicOwner: AudioMicOwnerKind?
        get() = synchronized(lock) {
            micOwnership.activeLease?.kind
                ?: if (webVoiceInstances.isNotEmpty()) AudioMicOwnerKind.WEB_VOICE else null
        }

    val leaseSnapshot: AudioSessionLeaseSnapshot
        get() = synchronized(lock) {
            AudioSessionLeaseSnapshot(
                webVoiceInstanceCount = webVoiceInstances.size,
                activeMicOwner = micOwnership.activeLease?.kind
                    ?: if (webVoiceInstances.isNotEmpty()) AudioMicOwnerKind.WEB_VOICE else null,
            )
        }

    /** Idempotently activates or deactivates a WebView window's voice lease. */
    fun setWebVoiceActive(instanceId: String, active: Boolean): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        if (active) {
            webVoiceInstances.add(instanceId)
            val (nextMic, _) = micOwnership.acquire(ownerId = instanceId, kind = AudioMicOwnerKind.WEB_VOICE)
            micOwnership = nextMic
        } else {
            webVoiceInstances.remove(instanceId)
            val (nextMic, _) = micOwnership.release(ownerId = instanceId)
            micOwnership = nextMic
            // If another web voice window is still active and mic ownership was cleared, transfer it.
            val remainingWeb = webVoiceInstances.firstOrNull()
            if (micOwnership.activeLease == null && remainingWeb != null) {
                micOwnership = micOwnership.acquire(remainingWeb, AudioMicOwnerKind.WEB_VOICE).first
            }
        }
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /**
     * Acquires exclusive single-mic ownership for a native capture subsystem
     * ([AudioMicOwnerKind.VOICE_MEMO] or [AudioMicOwnerKind.ON_DEVICE_DICTATION]) or web voice.
     *
     * Refuses with [AudioMicLeaseAcquireResult.Busy] whenever another owner already holds
     * the microphone (including an active web voice session).
     */
    fun acquireMicLease(
        ownerId: String,
        kind: AudioMicOwnerKind,
    ): Pair<AudioMicLeaseAcquireResult, AudioFocusTransition> = synchronized(lock) {
        if (kind != AudioMicOwnerKind.WEB_VOICE &&
            webVoiceInstances.isNotEmpty() &&
            ownerId !in webVoiceInstances
        ) {
            return@synchronized AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.WEB_VOICE) to
                AudioFocusTransition.NO_CHANGE
        }
        val wasActive = totalActiveLeasesLocked() > 0
        val (nextMic, result) = micOwnership.acquire(ownerId = ownerId, kind = kind)
        micOwnership = nextMic
        result to transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /** Releases exclusive single-mic ownership held by [ownerId]. */
    fun releaseMicLease(ownerId: String): Pair<Boolean, AudioFocusTransition> = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        val (nextMic, released) = micOwnership.release(ownerId = ownerId)
        micOwnership = nextMic
        released to transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /** Increments the ref-counted lease for `leaseId`. */
    fun acquireLease(leaseId: String): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        val prev = refCountedLeases[leaseId] ?: 0
        refCountedLeases[leaseId] = prev + 1
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /** Decrements the ref-counted lease for `leaseId` (never goes below zero). */
    fun releaseLease(leaseId: String): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        val prev = refCountedLeases[leaseId] ?: 0
        if (prev <= 1) {
            refCountedLeases.remove(leaseId)
        } else {
            refCountedLeases[leaseId] = prev - 1
        }
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /** Drops every lease held by `instanceId` (called when an Activity/WebView is destroyed). */
    fun releaseInstance(instanceId: String): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        webVoiceInstances.remove(instanceId)
        refCountedLeases.remove(instanceId)
        micOwnership = micOwnership.release(instanceId).first
        val remainingWeb = webVoiceInstances.firstOrNull()
        if (micOwnership.activeLease == null && remainingWeb != null) {
            micOwnership = micOwnership.acquire(remainingWeb, AudioMicOwnerKind.WEB_VOICE).first
        }
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /**
     * Releases every active lease immediately (called on App Lock or global teardown).
     *
     * When [preserveMeetingRecorder] is `true`, an already-running [AudioMicOwnerKind.MEETING_RECORDER]
     * foreground recording lease is preserved safely across App Lock while web voice, voice memo,
     * and on-device dictation leases are still cleared immediately (`PA-389`).
     */
    fun releaseAll(preserveMeetingRecorder: Boolean = false): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        webVoiceInstances.clear()
        refCountedLeases.clear()
        val keepMeetingLease = preserveMeetingRecorder &&
            micOwnership.activeLease?.kind == AudioMicOwnerKind.MEETING_RECORDER
        if (!keepMeetingLease) {
            micOwnership = micOwnership.releaseAll()
        }
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    private fun totalActiveLeasesLocked(): Int {
        val nativeMicCount = if (micOwnership.activeLease != null &&
            micOwnership.activeLease?.kind != AudioMicOwnerKind.WEB_VOICE
        ) {
            1
        } else {
            0
        }
        return webVoiceInstances.size + refCountedLeases.values.sum() + nativeMicCount
    }

    private fun transition(wasActive: Boolean, nowActive: Boolean): AudioFocusTransition = when {
        !wasActive && nowActive -> AudioFocusTransition.ACTIVATE
        wasActive && !nowActive -> AudioFocusTransition.DEACTIVATE
        else -> AudioFocusTransition.NO_CHANGE
    }
}
