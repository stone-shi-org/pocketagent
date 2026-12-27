package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveTextScannerPolicyTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/home",
    )

    @Test
    fun advertisesCapabilityOnlyWithCameraHardwareAndPermittedOrUndeterminedAuth() {
        assertTrue(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                hasCameraHardware = true,
                authorizationStatus = LiveTextCameraAuthStatus.NOT_DETERMINED,
            ),
        )
        assertTrue(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                hasCameraHardware = true,
                authorizationStatus = LiveTextCameraAuthStatus.GRANTED,
            ),
        )
        assertFalse(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                hasCameraHardware = true,
                authorizationStatus = LiveTextCameraAuthStatus.DENIED,
            ),
        )
        assertFalse(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                hasCameraHardware = true,
                authorizationStatus = LiveTextCameraAuthStatus.RESTRICTED,
            ),
        )
        assertFalse(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                hasCameraHardware = false,
                authorizationStatus = LiveTextCameraAuthStatus.GRANTED,
            ),
        )
    }

    @Test
    fun evaluatesLaunchAndPostAuthorizationGatesStrictly() {
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.LOCKED),
            LiveTextScannerPolicy.evaluateLaunch(
                isLocked = true,
                isBusyWithOtherModal = false,
                hasCameraHardware = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.BUSY),
            LiveTextScannerPolicy.evaluateLaunch(
                isLocked = false,
                isBusyWithOtherModal = true,
                hasCameraHardware = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.UNAVAILABLE),
            LiveTextScannerPolicy.evaluateLaunch(
                isLocked = false,
                isBusyWithOtherModal = false,
                hasCameraHardware = false,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Present,
            LiveTextScannerPolicy.evaluateLaunch(
                isLocked = false,
                isBusyWithOtherModal = false,
                hasCameraHardware = true,
            ),
        )

        // Post-authorization re-checks
        assertEquals(
            LiveTextPostAuthDecision.DropStale,
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = true,
                activeRequestId = "lt_1",
                expectedRequestId = "lt_1",
                isLocked = false,
                isBusyWithOtherModal = false,
                cameraAccessGranted = true,
                isScannerAvailable = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.DropStale,
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = false,
                activeRequestId = "lt_2",
                expectedRequestId = "lt_1",
                isLocked = false,
                isBusyWithOtherModal = false,
                cameraAccessGranted = true,
                isScannerAvailable = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.LOCKED),
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = false,
                activeRequestId = "lt_1",
                expectedRequestId = "lt_1",
                isLocked = true,
                isBusyWithOtherModal = false,
                cameraAccessGranted = true,
                isScannerAvailable = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.DENIED),
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = false,
                activeRequestId = "lt_1",
                expectedRequestId = "lt_1",
                isLocked = false,
                isBusyWithOtherModal = false,
                cameraAccessGranted = false,
                isScannerAvailable = true,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.UNAVAILABLE),
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = false,
                activeRequestId = "lt_1",
                expectedRequestId = "lt_1",
                isLocked = false,
                isBusyWithOtherModal = false,
                cameraAccessGranted = true,
                isScannerAvailable = false,
            ),
        )
        assertEquals(
            LiveTextPostAuthDecision.Present,
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = false,
                activeRequestId = "lt_1",
                expectedRequestId = "lt_1",
                isLocked = false,
                isBusyWithOtherModal = false,
                cameraAccessGranted = true,
                isScannerAvailable = true,
            ),
        )
    }

    @Test
    fun decodesOpenLiveTextScannerAndRejectsDisallowedOrInvalidFields() {
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.OpenLiveTextScanner(
                    LiveTextScanRequest(requestId = "lt_req_1", mode = LiveTextScanMode.TEXT),
                ),
            ),
            BridgeMessageDecoder.decode(
                """{"type":"openLiveTextScanner","requestId":"lt_req_1","mode":"text"}""",
                allowedFrame,
                guard,
            ),
        )
        // Default mode when omitted or null is ALL
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.OpenLiveTextScanner(
                    LiveTextScanRequest(requestId = "lt_req_2", mode = LiveTextScanMode.ALL),
                ),
            ),
            BridgeMessageDecoder.decode(
                """{"type":"openLiveTextScanner","requestId":"lt_req_2"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("saveToDisk")),
            BridgeMessageDecoder.decode(
                """{"type":"openLiveTextScanner","requestId":"lt_req_3","saveToDisk":true}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("requestId")),
            BridgeMessageDecoder.decode(
                """{"type":"openLiveTextScanner","requestId":"../bad"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("mode")),
            BridgeMessageDecoder.decode(
                """{"type":"openLiveTextScanner","requestId":"lt_req_4","mode":"shell"}""",
                allowedFrame,
                guard,
            ),
        )
    }

    @Test
    fun sanitizesControlBytesBidiOverridesDeduplicatesAndPreservesNewlinesAndTabs() {
        val raw = listOf(
            "   ",
            "Error:\u0000\u0007 at main.kt:42\r\n\tval x = 1\u202E",
            "Error: at main.kt:42\n\tval x = 1", // consecutive duplicate after sanitization
            "Line\rTwo\u009B\uFEFF",
            "Unpaired\uD83Dsurrogate\uDE00end",
        )
        val cleaned = LiveTextScannerPolicy.cleanExtractedText(raw)
        assertNotNull(cleaned)
        assertEquals(
            "Error: at main.kt:42\n\tval x = 1\nLine\nTwo\nUnpairedsurrogateend",
            cleaned!!.text,
        )
        assertEquals(3, cleaned.itemCount)
        assertFalse(cleaned.truncated)
    }

    @Test
    fun enforcesMaxItemsAndSurrogateSafeMaxCodePointsCaps() {
        // Max items cap (64)
        val manyBlocks = (1..80).map { "block-$it" }
        val cappedItems = LiveTextScannerPolicy.cleanExtractedText(manyBlocks)
        assertNotNull(cappedItems)
        assertEquals(LiveTextScanLimits.MAX_ITEMS, cappedItems!!.itemCount)
        assertTrue(cappedItems.truncated)
        assertFalse(cappedItems.text.contains("block-65"))

        // Surrogate-safe max code point cap (never splits emoji surrogate pairs)
        val emoji = "\uD83D\uDE80" // rocket emoji = 2 UTF-16 chars, 1 Unicode code point
        val longEmojiBlock = emoji.repeat(LiveTextScanLimits.MAX_TEXT_CODE_POINTS + 50)
        val cappedText = LiveTextScannerPolicy.cleanExtractedText(listOf(longEmojiBlock))
        assertNotNull(cappedText)
        assertTrue(cappedText!!.truncated)
        assertEquals(
            LiveTextScanLimits.MAX_TEXT_CODE_POINTS,
            cappedText.text.codePointCount(0, cappedText.text.length),
        )
        // Verify zero unpaired surrogates remain
        var i = 0
        while (i < cappedText.text.length) {
            val ch = cappedText.text[i]
            assertTrue("Expected paired high surrogate at $i", Character.isHighSurrogate(ch))
            assertTrue("Expected paired low surrogate at ${i + 1}", Character.isLowSurrogate(cappedText.text[i + 1]))
            i += 2
        }

        // Empty / control-only input returns null
        assertNull(LiveTextScannerPolicy.cleanExtractedText(listOf("", "   ", "\u0000\u0007\u202E")))
    }

    @Test
    fun sortsBlocksInReadingOrderAndEscapesJsSafeResultJson() {
        val blocks = listOf(
            LiveTextDetectedBlock("b3", LiveTextRecognizedKind.TEXT, "Second line", sortY = 120f, sortX = 10f),
            LiveTextDetectedBlock("b2", LiveTextRecognizedKind.TEXT, "Top right", sortY = 25f, sortX = 200f),
            LiveTextDetectedBlock("b1", LiveTextRecognizedKind.TEXT, "Top left", sortY = 20f, sortX = 15f),
        )
        val sorted = LiveTextScannerPolicy.sortBlocksInReadingOrder(blocks, lineTolerancePx = 16f)
        assertEquals(listOf("b1", "b2", "b3"), sorted.map { it.id })
        assertEquals(LiveTextRecognizedKind.TEXT, LiveTextScannerPolicy.aggregateKind(sorted))
        assertEquals(
            LiveTextRecognizedKind.BARCODE,
            LiveTextScannerPolicy.aggregateKind(
                listOf(LiveTextDetectedBlock("qr", LiveTextRecognizedKind.BARCODE, "https://example.com", 0f, 0f)),
            ),
        )

        val payload = LiveTextScanResultPayload.done(
            requestId = "lt_js_1",
            mode = LiveTextScanMode.ALL,
            kind = LiveTextRecognizedKind.TEXT,
            text = "</script>&<b>\u2028ok",
            itemCount = 1,
            truncated = false,
            createdAt = "2026-12-26T20:00:00Z",
        )
        val jsJson = payload.toSafeJavaScriptJson()
        assertFalse(jsJson.contains("</script>"))
        assertTrue(jsJson.contains("\\u003c/script\\u003e"))
        assertTrue(jsJson.contains("\\u0026"))
        assertTrue(jsJson.contains("\\u2028"))
    }
}
