package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeMessageDecoderTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/home",
    )

    @Test
    fun rejectsMissingGuardSubframeAndUnauthorizedOrigin() {
        val msg = """{"type":"openServerSwitcher"}"""

        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.MissingOriginGuard),
            BridgeMessageDecoder.decode(msg, allowedFrame, null),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.SubframeRejected),
            BridgeMessageDecoder.decode(msg, allowedFrame.copy(isMainFrame = false), guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin),
            BridgeMessageDecoder.decode(
                msg,
                BridgeFrameContext("https://evil.example.com", isMainFrame = true),
                guard,
            ),
        )
    }

    @Test
    fun decodesValidMessagesAndRejectsExtraOrInvalidFields() {
        val switcher = BridgeMessageDecoder.decode("""{"type":"openServerSwitcher"}""", allowedFrame, guard)
        assertEquals(BridgeDecodeResult.Success(BridgeMessage.OpenServerSwitcher), switcher)

        val auth = BridgeMessageDecoder.decode("""{"type":"setAuthenticated","authenticated":true}""", allowedFrame, guard)
        assertEquals(BridgeDecodeResult.Success(BridgeMessage.SetAuthenticated(true)), auth)

        val surface = BridgeMessageDecoder.decode(
            """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0B0E13"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.SetThemeSurface(
                    ThemeSurfacePayload(NativeThemeSurfaceKind.TERMINAL, "#0b0e13"),
                ),
            ),
            surface,
        )

        // Invalid hex rejected
        val badHex = BridgeMessageDecoder.decode(
            """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#fff"}""",
            allowedFrame,
            guard,
        )
        assertEquals(BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("backgroundHex")), badHex)

        // Extra disallowed field rejected
        val extra = BridgeMessageDecoder.decode(
            """{"type":"openServerSwitcher","secret":"leaked"}""",
            allowedFrame,
            guard,
        )
        assertEquals(BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("secret")), extra)

        // Cross-origin openWindow rejected
        val crossOriginWindow = BridgeMessageDecoder.decode(
            """{"type":"openWindow","hashOrUrl":"https://evil.example.com/phish"}""",
            allowedFrame,
            guard,
        )
        assertTrue(crossOriginWindow is BridgeDecodeResult.Failure)
        assertTrue((crossOriginWindow as BridgeDecodeResult.Failure).error is BridgeMessageError.UnsafeUrl)

        // Oversized payload rejected
        val huge = """{"type":"showToast","kind":"info","message":"${"a".repeat(70_000)}"}"""
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.PayloadTooLarge),
            BridgeMessageDecoder.decode(huge, allowedFrame, guard),
        )
    }

    @Test
    fun serializesBootstrapConfigWithAndroidPlatformAndDefaultCapabilities() {
        val config = BridgeBootstrapConfig(
            platform = BridgePlatform.ANDROID_TABLET,
            appVersion = "0.1.0",
            allowedOrigin = "https://hub.example.com",
            serverId = "srv-1",
        )
        val json = config.toJson()
        assertTrue(json.contains("\"platform\":\"android-tablet\""))
        assertTrue(json.contains("\"allowedOrigin\":\"https://hub.example.com\""))
        assertTrue(json.contains("\"nativeChrome\":false"))
    }
}
