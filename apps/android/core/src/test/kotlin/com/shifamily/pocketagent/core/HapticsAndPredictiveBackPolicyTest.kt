package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HapticsAndPredictiveBackPolicyTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/settings",
    )

    @Test
    fun validatesClosedSevenStyleHapticEnumAndRejectsUnknownOrExtraFields() {
        val expectedStyles = listOf(
            "light" to NativeHapticStyle.LIGHT,
            "medium" to NativeHapticStyle.MEDIUM,
            "heavy" to NativeHapticStyle.HEAVY,
            "selection" to NativeHapticStyle.SELECTION,
            "success" to NativeHapticStyle.SUCCESS,
            "warning" to NativeHapticStyle.WARNING,
            "error" to NativeHapticStyle.ERROR,
        )
        assertEquals(7, NativeHapticStyle.entries.size)
        assertEquals(7, expectedStyles.size)

        for ((wire, expected) in expectedStyles) {
            assertEquals(expected, NativeHapticStyle.fromWire(wire))
            val decoded = BridgeMessageDecoder.decode(
                """{"type":"haptic","style":"$wire"}""",
                allowedFrame,
                guard,
            )
            assertEquals(BridgeDecodeResult.Success(BridgeMessage.Haptic(expected)), decoded)
        }

        // Case-sensitive and closed enum: reject unknown/uppercase/empty styles and extra keys
        for (invalid in listOf("LIGHT", "soft", "rigid", "vibrate", "", "impact")) {
            assertNull(NativeHapticStyle.fromWire(invalid))
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("style")),
                BridgeMessageDecoder.decode(
                    """{"type":"haptic","style":"$invalid"}""",
                    allowedFrame,
                    guard,
                ),
            )
        }
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("durationMs")),
            BridgeMessageDecoder.decode(
                """{"type":"haptic","style":"light","durationMs":500}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("style")),
            BridgeMessageDecoder.decode("""{"type":"haptic","style":1}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.SubframeRejected),
            BridgeMessageDecoder.decode(
                """{"type":"haptic","style":"light"}""",
                allowedFrame.copy(isMainFrame = false),
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin),
            BridgeMessageDecoder.decode(
                """{"type":"haptic","style":"light"}""",
                BridgeFrameContext("https://evil.example.com", isMainFrame = true),
                guard,
            ),
        )
    }

    @Test
    fun mapsAllSevenHapticStylesToAndroidFeedbackAndDeniesWhileAppLockIsActive() {
        for (style in HapticsPolicy.ALL_STYLES) {
            // Denied while App Lock is active
            assertNull(HapticsPolicy.resolve(style, isLocked = true))
            assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.Haptic(style), isLocked = true))

            // Allowed while unlocked
            val spec = HapticsPolicy.resolve(style, isLocked = false)
            assertNotNull(spec)
            assertEquals(style, spec!!.style)
        }

        // Verify idiomatic Android HapticFeedbackConstants & VibrationEffect mappings
        assertEquals(AndroidHapticViewConstant.CONTEXT_CLICK, HapticsPolicy.specFor(NativeHapticStyle.LIGHT).viewConstant)
        assertEquals(AndroidVibrationPattern.PREDEFINED_CLICK, HapticsPolicy.specFor(NativeHapticStyle.MEDIUM).vibrationPattern)
        assertEquals(AndroidVibrationPattern.PREDEFINED_HEAVY_CLICK, HapticsPolicy.specFor(NativeHapticStyle.HEAVY).vibrationPattern)
        assertEquals(AndroidHapticViewConstant.CLOCK_TICK, HapticsPolicy.specFor(NativeHapticStyle.SELECTION).viewConstant)
        assertEquals(AndroidHapticViewConstant.CONFIRM, HapticsPolicy.specFor(NativeHapticStyle.SUCCESS).viewConstant)
        assertEquals(AndroidVibrationPattern.WARNING_WAVEFORM, HapticsPolicy.specFor(NativeHapticStyle.WARNING).vibrationPattern)
        assertEquals(AndroidHapticViewConstant.REJECT, HapticsPolicy.specFor(NativeHapticStyle.ERROR).viewConstant)
    }

    @Test
    fun advertisesHapticsInPhase3BCapabilitiesAndValidatesSwipeBackBridgeMessages() {
        val caps = BridgeCapabilities.forAndroidPhase3B(
            supportsMultiWindow = true,
            supportsNativeInk = true,
        )
        assertTrue(caps.haptics)
        assertTrue(caps.localNotify)
        assertTrue(caps.audioSession)
        assertTrue(caps.multiWindow)
        assertTrue(caps.pencilKit)
        assertTrue(caps.liveActivities)
        assertFalse(caps.nativeChrome)

        val json = BridgeBootstrapConfig(
            platform = BridgePlatform.ANDROID,
            appVersion = "0.1.0",
            allowedOrigin = "https://hub.example.com",
            capabilities = caps,
        ).toJson()
        assertTrue(json.contains("\"haptics\":true"))

        // setSwipeBackEnabled strict validation & App Lock gating
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetSwipeBackEnabled(true)),
            BridgeMessageDecoder.decode("""{"type":"setSwipeBackEnabled","enabled":true}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetSwipeBackEnabled(false)),
            BridgeMessageDecoder.decode("""{"type":"setSwipeBackEnabled","enabled":false}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("enabled")),
            BridgeMessageDecoder.decode("""{"type":"setSwipeBackEnabled","enabled":"true"}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("force")),
            BridgeMessageDecoder.decode("""{"type":"setSwipeBackEnabled","enabled":true,"force":true}""", allowedFrame, guard),
        )
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(BridgeMessage.SetSwipeBackEnabled(true), isLocked = true),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(BridgeMessage.SetSwipeBackEnabled(false), isLocked = true),
        )
    }

    @Test
    fun predictiveBackDispatchesOnSafeDetailRoutesAndAllowsSystemBackOnHome() {
        val safeDetailUrls = listOf(
            "https://hub.example.com/#/c/conv-1",
            "https://hub.example.com/#/chat/conv-1",
            "https://hub.example.com/#/h/dev01/c/conv-1",
            "https://hub.example.com/#/planner/chat-1",
            "https://hub.example.com/#/settings",
            "https://hub.example.com/#/providers",
            "https://hub.example.com/#/agents",
            "https://hub.example.com/#/hub/agents",
            "https://hub.example.com/#/hub/notes",
            "https://hub.example.com/#/hub/notes/search%20term",
            "https://hub.example.com/#/cron/job-1",
            "https://hub.example.com/#/hooks/hook-1",
            "https://hub.example.com/#/s/sess-structured",
            "https://hub.example.com/#/h/dev01/s/sess-structured",
        )
        for (url in safeDetailUrls) {
            assertEquals(
                url,
                PredictiveBackDecision.DISPATCH_WEB_BACK,
                PredictiveBackPolicy.evaluate(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = true,
                    currentUrl = url,
                    originGuard = guard,
                ),
            )
            assertTrue(url, PredictiveBackPolicy.canArmSwipeBack(false, url, guard))
            assertFalse(
                url,
                PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = true,
                    currentUrl = url,
                    originGuard = guard,
                ),
            )
        }

        // Top-level home routes (swipeBackEnabledFromWeb = false) allow native Predictive Back-to-Home
        val homeUrls = listOf(
            "https://hub.example.com/",
            "https://hub.example.com/#/",
            "https://hub.example.com/#/hub",
            "https://hub.example.com/#/h/dev01",
            "https://hub.example.com/#/h/dev01/",
        )
        for (url in homeUrls) {
            assertTrue(url, PredictiveBackPolicy.isTopLevelHomeUrl(url))
            assertEquals(
                url,
                PredictiveBackDecision.ALLOW_SYSTEM_BACK,
                PredictiveBackPolicy.evaluate(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = false,
                    currentUrl = url,
                    originGuard = guard,
                ),
            )
        }
    }

    @Test
    fun predictiveBackStrictlyProtectsNotesInkTerminalsCodeAndAppLock() {
        val alwaysProtectedUrls = listOf(
            "https://hub.example.com/#/notes/v1",
            "https://hub.example.com/#/notes/v1/Daily.md",
            "https://hub.example.com/#/notes/v1/Sketch.ink.md?page=2",
            "https://hub.example.com/#/h/dev01/notes/v1/Note.md",
            "https://hub.example.com/#/breakout/notes/v1/Daily.md",
            "https://hub.example.com/#/h/dev01/breakout/notes/v1/Daily.md",
            "https://hub.example.com/#/breakout/ink/v1/Sketch.ink.md",
            "https://hub.example.com/#/h/dev01/breakout/ink/v1/Sketch.ink.md",
            "https://hub.example.com/#/notes-breakout/v1",
            "https://hub.example.com/#/ink-breakout/v1",
            "https://hub.example.com/code",
            "https://hub.example.com/code/?folder=/work",
        )

        for (url in alwaysProtectedUrls) {
            // Even if a stale `swipeBackEnabledFromWeb = true` arrived mid-transition,
            // Notes, Ink, and `/code/` are NEVER allowed to dispatch back navigation.
            assertFalse(url, PredictiveBackPolicy.canArmSwipeBack(false, url, guard))
            for (staleWebFlag in listOf(false, true)) {
                assertEquals(
                    "$url (stale=$staleWebFlag)",
                    PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
                    PredictiveBackPolicy.evaluate(
                        isLocked = false,
                        hasActiveServer = true,
                        hasLoadError = false,
                        hasNativeModal = false,
                        swipeBackEnabledFromWeb = staleWebFlag,
                        currentUrl = url,
                        originGuard = guard,
                    ),
                )
            }
            assertTrue(
                url,
                PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = false,
                    currentUrl = url,
                    originGuard = guard,
                ),
            )
        }

        // xterm.js PTY terminal (`#/s/<id>` with `swipeBackEnabledFromWeb = false`) is protected
        for (ptyUrl in listOf("https://hub.example.com/#/s/pty-1", "https://hub.example.com/#/h/dev01/s/pty-1")) {
            assertEquals(
                ptyUrl,
                PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
                PredictiveBackPolicy.evaluate(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = false,
                    currentUrl = ptyUrl,
                    originGuard = guard,
                ),
            )
            assertTrue(
                ptyUrl,
                PredictiveBackPolicy.shouldExcludeEdgeSystemGestures(
                    isLocked = false,
                    hasActiveServer = true,
                    hasLoadError = false,
                    hasNativeModal = false,
                    swipeBackEnabledFromWeb = false,
                    currentUrl = ptyUrl,
                    originGuard = guard,
                ),
            )
        }

        // App Lock always absorbs Back and refuses arming swipe-back
        assertFalse(PredictiveBackPolicy.canArmSwipeBack(isLocked = true, "https://hub.example.com/#/settings", guard))
        assertEquals(
            PredictiveBackDecision.ABSORB_LOCKED,
            PredictiveBackPolicy.evaluate(
                isLocked = true,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                swipeBackEnabledFromWeb = true,
                currentUrl = "https://hub.example.com/#/settings",
                originGuard = guard,
            ),
        )

        // Off-origin URLs, native modals, load errors, or no active server never dispatch web back
        assertFalse(PredictiveBackPolicy.canArmSwipeBack(false, "https://evil.example.com/#/settings", guard))
        assertEquals(
            PredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluate(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                swipeBackEnabledFromWeb = true,
                currentUrl = "https://evil.example.com/#/settings",
                originGuard = guard,
            ),
        )
        assertEquals(
            PredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluate(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = true,
                swipeBackEnabledFromWeb = true,
                currentUrl = "https://hub.example.com/#/settings",
                originGuard = guard,
            ),
        )
        assertEquals(
            PredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluate(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = true,
                hasNativeModal = false,
                swipeBackEnabledFromWeb = true,
                currentUrl = "https://hub.example.com/#/settings",
                originGuard = guard,
            ),
        )

        // Threshold haptic edge cases
        assertFalse(PredictiveBackPolicy.shouldTriggerThresholdHaptic(0.20f, alreadyTriggered = false, isLocked = false))
        assertTrue(PredictiveBackPolicy.shouldTriggerThresholdHaptic(0.35f, alreadyTriggered = false, isLocked = false))
        assertFalse(PredictiveBackPolicy.shouldTriggerThresholdHaptic(0.50f, alreadyTriggered = true, isLocked = false))
        assertFalse(PredictiveBackPolicy.shouldTriggerThresholdHaptic(0.80f, alreadyTriggered = false, isLocked = true))
    }
}
