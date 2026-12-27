package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalPinchQuantizerTest {

    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!

    @Test
    fun quantizesContinuousAndIncrementalPinchScaleIntoDiscreteOnePointSteps() {
        val quantizer = TerminalPinchQuantizer(minFontSizePt = 9, maxFontSizePt = 28, scaleStepRatio = 1.08)
        quantizer.begin(initialFontSizePt = 13)

        // Sub-threshold jitter produces no steps.
        assertEquals(emptyList<Int>(), quantizer.update(1.04))
        assertEquals(emptyList<Int>(), quantizer.update(0.96))
        assertEquals(13, quantizer.currentTrackedFontSizePt)

        // Crossing +1 threshold emits exactly one +1 step.
        assertEquals(listOf(1), quantizer.update(1.09))
        assertEquals(14, quantizer.currentTrackedFontSizePt)

        // Crossing two additional thresholds in one jump emits two discrete +1 steps.
        assertEquals(listOf(1, 1), quantizer.update(1.28))
        assertEquals(16, quantizer.currentTrackedFontSizePt)

        // Pinching back down emits symmetric -1 steps.
        assertEquals(listOf(-1, -1, -1), quantizer.update(1.0))
        assertEquals(13, quantizer.currentTrackedFontSizePt)

        quantizer.end()
        assertEquals(emptyList<Int>(), quantizer.update(2.0))

        // Incremental Android ScaleGestureDetector factors accumulate cleanly.
        quantizer.begin(initialFontSizePt = 13)
        assertEquals(emptyList<Int>(), quantizer.updateIncrementalFactor(1.04))
        assertEquals(listOf(1), quantizer.updateIncrementalFactor(1.05)) // 1.04 * 1.05 = 1.092 >= 1.08
        assertEquals(14, quantizer.currentTrackedFontSizePt)
        assertEquals(listOf(-1), quantizer.updateIncrementalFactor(0.90)) // ~0.9828 <= 1.08 / 1.08
        assertEquals(13, quantizer.currentTrackedFontSizePt)
        quantizer.end()
    }

    @Test
    fun clampsTo9To28BoundsAndSuppressesExcessSteps() {
        assertEquals(9, TerminalPinchQuantizer.clampFontSize(4))
        assertEquals(9, TerminalPinchQuantizer.clampFontSize(9))
        assertEquals(16, TerminalPinchQuantizer.clampFontSize(16))
        assertEquals(28, TerminalPinchQuantizer.clampFontSize(40))

        val quantizer = TerminalPinchQuantizer(minFontSizePt = 9, maxFontSizePt = 28, scaleStepRatio = 1.08)
        quantizer.begin(initialFontSizePt = 27)
        assertEquals(listOf(1), quantizer.update(3.0))
        assertEquals(28, quantizer.currentTrackedFontSizePt)
        assertEquals(emptyList<Int>(), quantizer.update(4.0))
        quantizer.end()

        quantizer.begin(initialFontSizePt = 10)
        assertEquals(listOf(-1), quantizer.update(0.2))
        assertEquals(9, quantizer.currentTrackedFontSizePt)
        assertEquals(emptyList<Int>(), quantizer.update(0.1))
        quantizer.end()
    }

    @Test
    fun rejectsNonFiniteOrZeroScaleAndCapsUntrackedGestureSteps() {
        val quantizer = TerminalPinchQuantizer(minFontSizePt = 9, maxFontSizePt = 28, scaleStepRatio = 1.08)
        quantizer.begin(initialFontSizePt = null)

        assertEquals(emptyList<Int>(), quantizer.update(0.0))
        assertEquals(emptyList<Int>(), quantizer.update(-1.5))
        assertEquals(emptyList<Int>(), quantizer.update(Double.NaN))
        assertEquals(emptyList<Int>(), quantizer.update(Double.POSITIVE_INFINITY))
        assertEquals(emptyList<Int>(), quantizer.updateIncrementalFactor(0.0))
        assertEquals(emptyList<Int>(), quantizer.updateIncrementalFactor(Double.NaN))

        val extreme = quantizer.update(1000.0)
        assertEquals(TerminalFontZoomConstants.MAX_STEPS_PER_GESTURE, extreme.size)
        assertTrue(extreme.all { it == 1 })
        assertEquals(emptyList<Int>(), quantizer.update(2000.0))
        assertEquals("""{"delta":1}""", TerminalZoomEventPayload(1).toSafeJavaScriptJson())
    }

    @Test
    fun eligibilityPolicyAttachesStrictlyToPtyTerminalsAndDisablesNotesInkChatCodeAndLocked() {
        val sessionUrl = "https://hub.example.com/#/s/sess-1"

        // Active PTY terminal route (even before soft keyboard focus) -> enabled
        assertTrue(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = false,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = sessionUrl,
                originGuard = guard,
            ),
        )

        // Focused terminal in DesktopShell/other route -> enabled
        assertTrue(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.HOME,
                currentUrl = "https://hub.example.com/#/",
                originGuard = guard,
            ),
        )

        // Disabled on Notes, Ink, Chat, /code/, locked, modal, or off-origin
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true, // even stale focus cannot override Notes URL
                navRouteKind = NativeNavRouteKind.NOTES,
                currentUrl = "https://hub.example.com/#/notes/v1/doc.md",
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.INK_BREAKOUT,
                currentUrl = "https://hub.example.com/#/breakout/ink/v1",
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = false,
                navRouteKind = NativeNavRouteKind.CHAT,
                currentUrl = sessionUrl,
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.OTHER,
                currentUrl = "https://hub.example.com/code/?folder=/ws",
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = true,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = sessionUrl,
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = true,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = sessionUrl,
                originGuard = guard,
            ),
        )
        assertFalse(
            TerminalPinchEligibilityPolicy.shouldEnablePinch(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                isTerminalFocused = true,
                navRouteKind = NativeNavRouteKind.TERMINAL,
                currentUrl = "https://evil.example.com/#/s/sess-1",
                originGuard = guard,
            ),
        )
    }
}
