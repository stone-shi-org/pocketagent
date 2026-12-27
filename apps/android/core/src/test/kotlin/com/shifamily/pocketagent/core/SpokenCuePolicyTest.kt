package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpokenCuePolicyTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val mainFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/",
    )

    @Test
    fun defaultsAreStrictlyOffForBothToggles() {
        assertFalse(SpokenCueSettings.DEFAULT.isEnabled)
        assertFalse(SpokenCueSettings.DEFAULT.allowWhileLocked)

        val decision = SpokenCuePolicy.evaluate(
            request = SpokenCueRequest(SpokenCueKind.APPROVAL_NEEDED, hostLabel = "homesrv"),
            settings = SpokenCueSettings.DEFAULT,
            outputRoutes = listOf(SpokenCueAudioRouteKind.BLUETOOTH_A2DP),
            hasActiveVoiceLease = false,
            isLocked = false,
            isAuthenticated = true,
        )
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.DISABLED_BY_OPT_IN),
            decision,
        )
        assertNull(decision.spokenText)
    }

    @Test
    fun formatsFixedGenericTemplatesAndRejectsCommandsPathsDiffsPromptsAndSecrets() {
        assertEquals("Agent finished", SpokenCuePolicy.formatAnnouncement(SpokenCueKind.AGENT_FINISHED))
        assertEquals(
            "Agent finished on homesrv",
            SpokenCuePolicy.formatAnnouncement(SpokenCueKind.AGENT_FINISHED, hostLabel = "homesrv"),
        )
        assertEquals("Approval needed", SpokenCuePolicy.formatAnnouncement(SpokenCueKind.APPROVAL_NEEDED))
        assertEquals(
            "Approval needed on Build Box 01",
            SpokenCuePolicy.formatAnnouncement(SpokenCueKind.APPROVAL_NEEDED, hostLabel = "  Build   Box 01 "),
        )
        // Build cues never append hostLabel
        assertEquals(
            "Build failed",
            SpokenCuePolicy.formatAnnouncement(SpokenCueKind.BUILD_FAILED, hostLabel = "homesrv"),
        )
        assertEquals(
            "Build passed",
            SpokenCuePolicy.formatAnnouncement(SpokenCueKind.BUILD_PASSED, hostLabel = "homesrv"),
        )

        val unsafeInputs = listOf(
            "rm -rf /tmp/foo",
            "sudo apt install curl",
            "git push --force",
            "/etc/passwd",
            "src/main/Secret.kt",
            "C:\\Windows\\System32",
            "+++ b/app.kt",
            "--- a/app.kt",
            "@@ -1,3 +1,4 @@",
            "https://evil.example/a",
            "$(whoami)",
            "`id`",
            "foo; bar",
            "foo | bar",
            "Bearer sk-123456789012345678901234",
            "pah_abcdefghijklm123456",
            "ghp_abcdefghijklmnopqrstuvwxyz123456",
            "-----BEGIN PRIVATE KEY-----",
            "Please approve this long multi word prompt",
            "line1\nline2",
            "---",
            "...",
            "a".repeat(41),
            "bad\uD800surrogate",
        )
        for (unsafe in unsafeInputs) {
            assertNull("Expected hostLabel rejection for: $unsafe", SpokenCuePolicy.validateHostLabel(unsafe))
            // Even if passed directly to formatAnnouncement, unsafe label is dropped cleanly.
            assertEquals(
                "Approval needed",
                SpokenCuePolicy.formatAnnouncement(SpokenCueKind.APPROVAL_NEEDED, hostLabel = unsafe),
            )
        }
    }

    @Test
    fun bridgeDecoderRejectsExtraFieldsAndSecretsOnAnnounceStatusCue() {
        val ok = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"announceStatusCue","kind":"approval-needed","hostLabel":"dev-box.1"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(ok is BridgeDecodeResult.Success)
        val msg = (ok as BridgeDecodeResult.Success).message as BridgeMessage.AnnounceStatusCue
        assertEquals(SpokenCueKind.APPROVAL_NEEDED, msg.request.kind)
        assertEquals("dev-box.1", msg.request.hostLabel)

        for (forbiddenField in listOf("command", "prompt", "body", "text", "message", "diff", "path", "transcript", "note", "secret")) {
            val res = BridgeMessageDecoder.decode(
                rawMessage = """{"type":"announceStatusCue","kind":"approval-needed","$forbiddenField":"rm -rf /"}""",
                frameContext = mainFrame,
                originGuard = guard,
            )
            assertTrue("Expected failure for $forbiddenField", res is BridgeDecodeResult.Failure)
            assertEquals(
                BridgeMessageError.DisallowedField(forbiddenField),
                (res as BridgeDecodeResult.Failure).error,
            )
        }

        val badKind = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"announceStatusCue","kind":"raw-speech"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(badKind is BridgeDecodeResult.Failure)
        assertEquals(BridgeMessageError.InvalidField("kind"), (badKind as BridgeDecodeResult.Failure).error)

        val secretHost = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"announceStatusCue","kind":"agent-finished","hostLabel":"pah_secret_token_value"}""",
            frameContext = mainFrame,
            originGuard = guard,
        )
        assertTrue(secretHost is BridgeDecodeResult.Failure)
        assertEquals(BridgeMessageError.InvalidField("hostLabel"), (secretHost as BridgeDecodeResult.Failure).error)
    }

    @Test
    fun gatesStrictlyOnWiredAndBluetoothHeadphoneRoutesOnly() {
        val enabled = SpokenCueSettings(isEnabled = true, allowWhileLocked = false)
        val request = SpokenCueRequest(SpokenCueKind.AGENT_FINISHED, hostLabel = "dev01")

        val allowedRoutes = listOf(
            SpokenCueAudioRouteKind.WIRED_HEADSET,
            SpokenCueAudioRouteKind.WIRED_HEADPHONES,
            SpokenCueAudioRouteKind.BLUETOOTH_A2DP,
            SpokenCueAudioRouteKind.BLUETOOTH_SCO,
            SpokenCueAudioRouteKind.BLE_HEADSET,
        )
        for (route in allowedRoutes) {
            assertTrue(route.isHeadphoneOrBluetooth)
            val decision = SpokenCuePolicy.evaluate(
                request = request,
                settings = enabled,
                outputRoutes = listOf(SpokenCueAudioRouteKind.BUILTIN_SPEAKER, route),
                hasActiveVoiceLease = false,
                isLocked = false,
            )
            assertEquals(SpokenCueDecision.Speak("Agent finished on dev01"), decision)
        }

        val disallowedRoutes = listOf(
            SpokenCueAudioRouteKind.BUILTIN_SPEAKER,
            SpokenCueAudioRouteKind.BUILTIN_EARPIECE,
            SpokenCueAudioRouteKind.USB_DEVICE,
            SpokenCueAudioRouteKind.LINE_OUT,
            SpokenCueAudioRouteKind.HDMI,
            SpokenCueAudioRouteKind.OTHER,
        )
        for (route in disallowedRoutes) {
            assertFalse(route.isHeadphoneOrBluetooth)
            val decision = SpokenCuePolicy.evaluate(
                request = request,
                settings = enabled,
                outputRoutes = listOf(route),
                hasActiveVoiceLease = false,
                isLocked = false,
            )
            assertEquals(
                SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.NO_HEADPHONE_ROUTE),
                decision,
            )
        }

        // Empty route list must never speak
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.NO_HEADPHONE_ROUTE),
            SpokenCuePolicy.evaluate(
                request = request,
                settings = enabled,
                outputRoutes = emptyList(),
                hasActiveVoiceLease = false,
                isLocked = false,
            ),
        )
    }

    @Test
    fun enforcesAuthAppLockVoiceLeaseAndPerKindCooldown() {
        val enabled = SpokenCueSettings(isEnabled = true, allowWhileLocked = false)
        val enabledLockedOptIn = SpokenCueSettings(isEnabled = true, allowWhileLocked = true)
        val routes = listOf(SpokenCueAudioRouteKind.BLE_HEADSET)
        val req = SpokenCueRequest(SpokenCueKind.BUILD_FAILED)

        // Unauthenticated
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.UNAUTHENTICATED),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = false, isLocked = false, isAuthenticated = false),
        )

        // Locked without explicit allowWhileLocked opt-in
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.APP_LOCKED),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = false, isLocked = true),
        )
        // Locked WITH explicit allowWhileLocked opt-in
        assertEquals(
            SpokenCueDecision.Speak("Build failed"),
            SpokenCuePolicy.evaluate(req, enabledLockedOptIn, routes, hasActiveVoiceLease = false, isLocked = true),
        )

        // Active voice/dictation lease suppresses spoken cue
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.ACTIVE_VOICE_LEASE),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = true, isLocked = false),
        )

        // Per-kind 4 s cooldown suppresses duplicate kind, allows distinct kind, recovers after cooldown & on clock skew
        val t0 = 1_750_000_000_000L
        val last = mapOf(SpokenCueKind.BUILD_FAILED to t0)
        assertEquals(
            SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.COOLDOWN_ACTIVE),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = false, isLocked = false, nowEpochMs = t0 + 2_000L, lastSpokenAtByKind = last),
        )
        assertEquals(
            SpokenCueDecision.Speak("Approval needed"),
            SpokenCuePolicy.evaluate(SpokenCueRequest(SpokenCueKind.APPROVAL_NEEDED), enabled, routes, hasActiveVoiceLease = false, isLocked = false, nowEpochMs = t0 + 2_000L, lastSpokenAtByKind = last),
        )
        assertEquals(
            SpokenCueDecision.Speak("Build failed"),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = false, isLocked = false, nowEpochMs = t0 + 4_000L, lastSpokenAtByKind = last),
        )
        // Clock moved backwards does not jam cooldown
        assertEquals(
            SpokenCueDecision.Speak("Build failed"),
            SpokenCuePolicy.evaluate(req, enabled, routes, hasActiveVoiceLease = false, isLocked = false, nowEpochMs = t0 - 1_000L, lastSpokenAtByKind = last),
        )
    }

    @Test
    fun mapsSsePushAndCiLiveActivityToStrictGenericCues() {
        assertEquals(
            SpokenCueRequest(SpokenCueKind.APPROVAL_NEEDED, hostLabel = "dev01"),
            SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.APPROVAL, hostLabel = "dev01"),
        )
        assertEquals(
            SpokenCueRequest(SpokenCueKind.AGENT_FINISHED, hostLabel = null),
            SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.TURN_COMPLETE, hostLabel = "rm -rf /"),
        )
        assertEquals(
            SpokenCueRequest(SpokenCueKind.BUILD_FAILED),
            SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.BUILD_FAILED, hostLabel = "dev01"),
        )
        assertEquals(
            SpokenCueRequest(SpokenCueKind.BUILD_PASSED),
            SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.BUILD_PASSED, hostLabel = "dev01"),
        )
        assertNull(SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.BROWSER_HELP, hostLabel = "dev01"))
        assertNull(SpokenCuePolicy.cueRequestForPushAlert(NativePushKind.INFO, hostLabel = "dev01"))

        assertEquals(
            SpokenCueRequest(SpokenCueKind.BUILD_FAILED),
            SpokenCuePolicy.cueRequestForLiveActivity(
                LiveActivityStreamEvent(LiveActivityKind.CI, "watch-1", phase = LiveActivityPhase.FAILED),
            ),
        )
        assertEquals(
            SpokenCueRequest(SpokenCueKind.BUILD_PASSED),
            SpokenCuePolicy.cueRequestForLiveActivity(
                LiveActivityStreamEvent(LiveActivityKind.CI, "watch-1", phase = LiveActivityPhase.PASSED),
            ),
        )
        assertNull(
            SpokenCuePolicy.cueRequestForLiveActivity(
                LiveActivityStreamEvent(LiveActivityKind.CI, "watch-1", phase = LiveActivityPhase.RUNNING),
            ),
        )
    }
}
