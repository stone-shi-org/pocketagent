package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * Shared terminal pinch-to-zoom bounds mirroring `apps/web/src/agent/terminal-font-pref.ts`
 * and iOS `TerminalPinchZoom.swift` (PA-377).
 */
object TerminalFontZoomConstants {
    const val MIN_FONT_SIZE_PT: Int = 9
    const val MAX_FONT_SIZE_PT: Int = 28

    /** Multiplicative scale factor per discrete 1 pt step (~8% pinch change per step). */
    const val SCALE_STEP_RATIO: Double = 1.08

    const val MAX_STEPS_PER_GESTURE: Int = MAX_FONT_SIZE_PT - MIN_FONT_SIZE_PT
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:terminal-zoom')`. */
@Serializable
data class TerminalZoomEventPayload(
    val delta: Int,
) {
    fun toSafeJavaScriptJson(): String = payloadJson.encodeToString(this)

    companion object {
        private val payloadJson = Json { encodeDefaults = true }
    }
}

/**
 * Pure-JVM eligibility policy ensuring `ScaleGestureDetector` terminal pinch-to-zoom
 * attaches strictly while a PTY terminal is active, and NEVER interferes with Notes,
 * Ink, structured/Pocket Agent Chat, `/code/`, modals, off-origin pages, or App Lock.
 */
object TerminalPinchEligibilityPolicy {
    fun shouldEnablePinch(
        isLocked: Boolean,
        hasActiveServer: Boolean,
        hasLoadError: Boolean,
        hasNativeModal: Boolean,
        isTerminalFocused: Boolean,
        navRouteKind: NativeNavRouteKind,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): Boolean {
        if (isLocked || !hasActiveServer || hasLoadError || hasNativeModal) return false
        if (!AppLockPolicy.allows(AppLockGatedEvent.BRIDGE_ACTION, isLocked = false)) return false
        if (originGuard == null || currentUrl.isNullOrBlank()) return false
        if (!originGuard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (PredictiveBackPolicy.isCodePath(currentUrl)) return false
        if (PredictiveBackPolicy.isProtectedNotesOrInkUrl(currentUrl)) return false

        return when (navRouteKind) {
            NativeNavRouteKind.TERMINAL -> true
            NativeNavRouteKind.NOTES,
            NativeNavRouteKind.NOTES_BREAKOUT,
            NativeNavRouteKind.INK_BREAKOUT,
            NativeNavRouteKind.CHAT,
            -> false

            NativeNavRouteKind.HOME,
            NativeNavRouteKind.AGENTS,
            NativeNavRouteKind.HUB,
            NativeNavRouteKind.OTHER,
            -> isTerminalFocused
        }
    }
}

/**
 * Quantizes continuous pinch scale readings into discrete `+/- 1 pt` increments with
 * symmetric zoom-in/out hysteresis and clamping to `[minFontSizePt, maxFontSizePt]`.
 *
 * Supports both cumulative scale ratios ([update]) and Android `ScaleGestureDetector`
 * per-callback incremental `scaleFactor` values ([updateIncrementalFactor]).
 */
class TerminalPinchQuantizer(
    minFontSizePt: Int = TerminalFontZoomConstants.MIN_FONT_SIZE_PT,
    maxFontSizePt: Int = TerminalFontZoomConstants.MAX_FONT_SIZE_PT,
    scaleStepRatio: Double = TerminalFontZoomConstants.SCALE_STEP_RATIO,
) {
    val minFontSizePt: Int = minOf(minFontSizePt, maxFontSizePt)
    val maxFontSizePt: Int = maxOf(minFontSizePt, maxFontSizePt)
    val scaleStepRatio: Double = maxOf(1.01, scaleStepRatio)

    private var anchorScale: Double = 1.0
    private var cumulativeScale: Double = 1.0
    private var trackedFontSizePt: Int? = null
    private var stepsEmittedInGesture: Int = 0
    private var isActive: Boolean = false

    val currentTrackedFontSizePt: Int?
        get() = trackedFontSizePt

    val isGestureActive: Boolean
        get() = isActive

    fun clamp(size: Int): Int = clampFontSize(size, minSize = minFontSizePt, maxSize = maxFontSizePt)

    fun stepFontSize(current: Int, delta: Int): Int = clamp(current + delta)

    fun begin(initialFontSizePt: Int? = null) {
        anchorScale = 1.0
        cumulativeScale = 1.0
        stepsEmittedInGesture = 0
        isActive = true
        trackedFontSizePt = initialFontSizePt?.let { clamp(it) }
    }

    /**
     * Processes an incremental Android `ScaleGestureDetector.scaleFactor` (`currentSpan / previousSpan`)
     * by accumulating into the gesture's cumulative scale and delegating to [update].
     */
    fun updateIncrementalFactor(scaleFactor: Double): List<Int> {
        if (!isActive || !scaleFactor.isFinite() || scaleFactor <= 0.0) return emptyList()
        val nextScale = cumulativeScale * scaleFactor
        if (!nextScale.isFinite() || nextScale <= 0.0) return emptyList()
        cumulativeScale = nextScale
        return update(cumulativeScale)
    }

    /**
     * Processes a cumulative pinch [scale] value (relative to `1.0` at gesture begin)
     * and returns discrete `+1` or `-1` pt steps crossed since the last anchor.
     *
     * - Rejects non-finite or `<= 0` scale inputs safely.
     * - Caps emitted steps per gesture at `maxFontSizePt - minFontSizePt`.
     * - When `initialFontSizePt` was supplied to [begin], clamps steps at
     *   `[minFontSizePt, maxFontSizePt]` so pinching past the bounds emits no
     *   redundant events or haptics.
     */
    fun update(scale: Double): List<Int> {
        if (!isActive || !scale.isFinite() || scale <= 0.0) return emptyList()
        val maxSteps = maxOf(1, maxFontSizePt - minFontSizePt)
        val emitted = ArrayList<Int>()

        while (stepsEmittedInGesture < maxSteps) {
            val ratio = scale / anchorScale
            if (ratio >= scaleStepRatio) {
                anchorScale *= scaleStepRatio
                val current = trackedFontSizePt
                if (current != null) {
                    if (current >= maxFontSizePt) {
                        anchorScale = scale
                        break
                    }
                    trackedFontSizePt = current + 1
                }
                emitted.add(1)
                stepsEmittedInGesture += 1
            } else if (ratio <= (1.0 / scaleStepRatio)) {
                anchorScale /= scaleStepRatio
                val current = trackedFontSizePt
                if (current != null) {
                    if (current <= minFontSizePt) {
                        anchorScale = scale
                        break
                    }
                    trackedFontSizePt = current - 1
                }
                emitted.add(-1)
                stepsEmittedInGesture += 1
            } else {
                break
            }
        }
        return emitted
    }

    fun end() {
        isActive = false
        anchorScale = 1.0
        cumulativeScale = 1.0
        stepsEmittedInGesture = 0
    }

    companion object {
        fun clampFontSize(
            size: Int,
            minSize: Int = TerminalFontZoomConstants.MIN_FONT_SIZE_PT,
            maxSize: Int = TerminalFontZoomConstants.MAX_FONT_SIZE_PT,
        ): Int = size.coerceIn(minSize, maxSize)
    }
}
