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

        // Traversal in openWindow and notify rejected
        val traversalWindow = BridgeMessageDecoder.decode(
            """{"type":"openWindow","hashOrUrl":"#/notes/../../etc/passwd"}""",
            allowedFrame,
            guard,
        )
        assertTrue(traversalWindow is BridgeDecodeResult.Failure)
        assertTrue((traversalWindow as BridgeDecodeResult.Failure).error is BridgeMessageError.UnsafeUrl)

        // Valid Phase 1 messages: setAudioActive, setTerminalFocused, openWindow, notify
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetAudioActive(true)),
            BridgeMessageDecoder.decode("""{"type":"setAudioActive","active":true}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetTerminalFocused(true)),
            BridgeMessageDecoder.decode("""{"type":"setTerminalFocused","focused":true}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.OpenWindow("#/breakout/ink/v1")),
            BridgeMessageDecoder.decode("""{"type":"openWindow","hashOrUrl":"/#/ink-breakout/v1"}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.Notify(
                    NativeNotificationPayload(
                        title = "PocketAgent",
                        body = "Approval needed",
                        url = "#/s/sess-1",
                        tag = "approval-sess-1",
                        kind = NativeNotificationKind.APPROVAL,
                    ),
                ),
            ),
            BridgeMessageDecoder.decode(
                """{"type":"notify","title":"PocketAgent","body":"Approval needed","url":"/#/s/sess-1","tag":"approval-sess-1","kind":"approval"}""",
                allowedFrame,
                guard,
            ),
        )
        // Extra field on notify rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("autoApprove")),
            BridgeMessageDecoder.decode(
                """{"type":"notify","title":"T","body":"B","url":"#/s/1","autoApprove":true}""",
                allowedFrame,
                guard,
            ),
        )
        // Invalid kind on notify rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("kind")),
            BridgeMessageDecoder.decode(
                """{"type":"notify","title":"T","body":"B","url":"#/s/1","kind":"force-allow"}""",
                allowedFrame,
                guard,
            ),
        )

        // Valid Phase 1.5 openNativeInkSheet message & strict validation
        val validInk = BridgeMessageDecoder.decode(
            """{"type":"openNativeInkSheet","requestId":"ink_req_1","title":"  Sketch Pad  ","includeVectorStrokes":true,"scale":2.5,"background":"transparent","canvasWidthPt":820,"canvasHeightPt":1080,"drawingPolicy":"pencilOnly"}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.OpenNativeInkSheet(
                    NativeInkRequest(
                        requestId = "ink_req_1",
                        title = "Sketch Pad",
                        includeVectorStrokes = true,
                        scale = 2.5,
                        background = NativeInkBackground.TRANSPARENT,
                        canvasWidthPt = 820.0,
                        canvasHeightPt = 1080.0,
                        drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                    ),
                ),
            ),
            validInk,
        )
        // Reject invalid requestId, unknown background, disallowed field, and out-of-range canvas dimension
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("requestId")),
            BridgeMessageDecoder.decode("""{"type":"openNativeInkSheet","requestId":"bad/id"}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("background")),
            BridgeMessageDecoder.decode("""{"type":"openNativeInkSheet","requestId":"ink_1","background":"neon"}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("canvasWidthPt")),
            BridgeMessageDecoder.decode("""{"type":"openNativeInkSheet","requestId":"ink_1","canvasWidthPt":99999}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("diskPath")),
            BridgeMessageDecoder.decode("""{"type":"openNativeInkSheet","requestId":"ink_1","diskPath":"/tmp/a.png"}""", allowedFrame, guard),
        )

        // Oversized payload rejected
        val huge = """{"type":"showToast","kind":"info","message":"${"a".repeat(70_000)}"}"""
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.PayloadTooLarge),
            BridgeMessageDecoder.decode(huge, allowedFrame, guard),
        )

        // Valid Phase 4B openQuickLook message & strict validation
        val validQl = BridgeMessageDecoder.decode(
            """{"type":"openQuickLook","requestId":"ql_1","url":"/api/attachments/att_1","filename":"slides.pdf","mimeType":"application/pdf","allowMarkup":true}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.OpenQuickLook(
                    QuickLookRequest(
                        requestId = "ql_1",
                        url = "https://hub.example.com/api/attachments/att_1",
                        filename = "slides.pdf",
                        mimeType = "application/pdf",
                        allowMarkup = true,
                    ),
                ),
            ),
            validQl,
        )
        // Cross-origin openQuickLook rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin),
            BridgeMessageDecoder.decode(
                """{"type":"openQuickLook","requestId":"ql_2","url":"https://evil.example.com/x.pdf","filename":"x.pdf","mimeType":"application/pdf"}""",
                allowedFrame,
                guard,
            ),
        )
        // Disallowed MIME openQuickLook rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("mimeType")),
            BridgeMessageDecoder.decode(
                """{"type":"openQuickLook","requestId":"ql_3","url":"/api/x.html","filename":"x.html","mimeType":"text/html"}""",
                allowedFrame,
                guard,
            ),
        )
    }

    @Test
    fun serializesBootstrapConfigWithAndroidPlatformAndDefaultCapabilities() {
        val config = BridgeBootstrapConfig(
            platform = BridgePlatform.ANDROID_TABLET,
            appVersion = "0.1.0",
            allowedOrigin = "https://hub.example.com",
            serverId = "srv-1",
            capabilities = BridgeCapabilities.forAndroidPhase1(
                supportsMultiWindow = true,
                supportsNativeInk = true,
            ),
        )
        val json = config.toJson()
        assertTrue(json.contains("\"platform\":\"android-tablet\""))
        assertTrue(json.contains("\"allowedOrigin\":\"https://hub.example.com\""))
        assertTrue(json.contains("\"localNotify\":true"))
        assertTrue(json.contains("\"multiWindow\":true"))
        assertTrue(json.contains("\"audioSession\":true"))
        assertTrue(json.contains("\"pencilKit\":true"))
        assertTrue(json.contains("\"nativeChrome\":false"))

        val phase5CConfig = BridgeBootstrapConfig(
            platform = BridgePlatform.ANDROID_TABLET,
            appVersion = "0.1.0",
            allowedOrigin = "https://hub.example.com",
            serverId = "srv-1",
            capabilities = BridgeCapabilities.forAndroidPhase5C(
                supportsMultiWindow = true,
                supportsNativeInk = true,
                supportsLiveTextScanner = true,
                supportsPiPStatusMonitor = true,
            ),
        )
        val phase5CJson = phase5CConfig.toJson()
        assertTrue(phase5CJson.contains("\"liveTextScanner\":true"))
        assertTrue(phase5CJson.contains("\"pipStatusMonitor\":true"))
    }
}
