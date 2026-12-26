package com.shifamily.pocketagent.core

/** Transition returned by [AudioFocusLeaseTracker] when lease count crosses zero. */
enum class AudioFocusTransition {
    ACTIVATE,
    DEACTIVATE,
    NO_CHANGE,
}

/**
 * Pure JVM ref-counted audio-focus lease tracker shared across windows and voice subsystems.
 *
 * - Each WebView window (`MainActivity` or `BreakoutActivity`) owns an independent `instanceId`
 *   so closing one Split-Screen window never wedges audio focus open or drops another window's
 *   active voice session.
 * - Explicit `acquireLease` / `releaseLease` ref-counting supports concurrent callers.
 * - `releaseAll()` cleanly resets all leases on App Lock or process teardown.
 */
class AudioFocusLeaseTracker {
    private val lock = Any()
    private val webVoiceInstances = LinkedHashSet<String>()
    private val refCountedLeases = LinkedHashMap<String, Int>()

    val isActive: Boolean
        get() = synchronized(lock) { totalActiveLeasesLocked() > 0 }

    val activeLeaseCount: Int
        get() = synchronized(lock) { totalActiveLeasesLocked() }

    val activeWebVoiceInstances: Set<String>
        get() = synchronized(lock) { webVoiceInstances.toSet() }

    /** Idempotently activates or deactivates a WebView window's voice lease. */
    fun setWebVoiceActive(instanceId: String, active: Boolean): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        if (active) {
            webVoiceInstances.add(instanceId)
        } else {
            webVoiceInstances.remove(instanceId)
        }
        transition(wasActive, totalActiveLeasesLocked() > 0)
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
        transition(wasActive, totalActiveLeasesLocked() > 0)
    }

    /** Releases every active lease immediately (called on App Lock or global teardown). */
    fun releaseAll(): AudioFocusTransition = synchronized(lock) {
        val wasActive = totalActiveLeasesLocked() > 0
        webVoiceInstances.clear()
        refCountedLeases.clear()
        transition(wasActive, false)
    }

    private fun totalActiveLeasesLocked(): Int =
        webVoiceInstances.size + refCountedLeases.values.sum()

    private fun transition(wasActive: Boolean, nowActive: Boolean): AudioFocusTransition = when {
        !wasActive && nowActive -> AudioFocusTransition.ACTIVATE
        wasActive && !nowActive -> AudioFocusTransition.DEACTIVATE
        else -> AudioFocusTransition.NO_CHANGE
    }
}
