package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class DocumentScannerPolicyTest {

    private val originGuard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val mainFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/notes/v1",
    )

    @Test
    fun decodesValidOpenDocumentScannerRequestsAndRejectsInvalidOrDisallowedFields() {
        val defaultPdf = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openDocumentScanner","requestId":"scan_1"}""",
            frameContext = mainFrame,
            originGuard = originGuard,
        )
        assertTrue(defaultPdf is BridgeDecodeResult.Success)
        val req = ((defaultPdf as BridgeDecodeResult.Success).message as BridgeMessage.OpenDocumentScanner).request
        assertEquals("scan_1", req.requestId)
        assertEquals(DocumentScanOutputFormat.PDF, req.outputFormat)
        assertEquals(DocumentScanLimits.DEFAULT_MAX_PAGES, req.maxPages)

        val jpegBounded = BridgeMessageDecoder.decode(
            rawMessage = """{"type":"openDocumentScanner","requestId":"scan-2:ok","outputFormat":"jpeg","maxPages":20}""",
            frameContext = mainFrame,
            originGuard = originGuard,
        )
        val jpegReq = ((jpegBounded as BridgeDecodeResult.Success).message as BridgeMessage.OpenDocumentScanner).request
        assertEquals(DocumentScanOutputFormat.JPEG, jpegReq.outputFormat)
        assertEquals(20, jpegReq.maxPages)

        // Boundary violations: maxPages < 1, > 20, non-integer, or string
        for (badPages in listOf("0", "-1", "21", "1.5", "\"5\"")) {
            val res = BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openDocumentScanner","requestId":"scan_bad","maxPages":$badPages}""",
                frameContext = mainFrame,
                originGuard = originGuard,
            )
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("maxPages")),
                res,
            )
        }

        // Disallowed output format (only pdf | jpeg)
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("outputFormat")),
            BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openDocumentScanner","requestId":"scan_bad","outputFormat":"png"}""",
                frameContext = mainFrame,
                originGuard = originGuard,
            ),
        )

        // Disallowed extra fields
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("savePath")),
            BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openDocumentScanner","requestId":"scan_1","savePath":"/tmp/a.pdf"}""",
                frameContext = mainFrame,
                originGuard = originGuard,
            ),
        )

        // Bad requestId (spaces, slashes, empty, > 128 chars)
        for (badId in listOf("", "bad id", "../escape", "a".repeat(129))) {
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("requestId")),
                BridgeMessageDecoder.decode(
                    rawMessage = """{"type":"openDocumentScanner","requestId":"$badId"}""",
                    frameContext = mainFrame,
                    originGuard = originGuard,
                ),
            )
        }

        // Subframe & off-origin rejected
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.SubframeRejected),
            BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openDocumentScanner","requestId":"scan_1"}""",
                frameContext = mainFrame.copy(isMainFrame = false),
                originGuard = originGuard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin),
            BridgeMessageDecoder.decode(
                rawMessage = """{"type":"openDocumentScanner","requestId":"scan_1"}""",
                frameContext = mainFrame.copy(sourceOrigin = "https://evil.example"),
                originGuard = originGuard,
            ),
        )
    }

    @Test
    fun enforcesMimeTypeMagicBytesAndTwelveMiBRawByteCap() {
        assertTrue(DocumentScannerPolicy.isAllowedMimeType("application/pdf", DocumentScanOutputFormat.PDF))
        assertTrue(DocumentScannerPolicy.isAllowedMimeType("application/pdf; charset=binary", DocumentScanOutputFormat.PDF))
        assertFalse(DocumentScannerPolicy.isAllowedMimeType("image/jpeg", DocumentScanOutputFormat.PDF))
        assertFalse(DocumentScannerPolicy.isAllowedMimeType("text/html", DocumentScanOutputFormat.PDF))
        assertFalse(DocumentScannerPolicy.isAllowedMimeType(null, DocumentScanOutputFormat.PDF))

        assertTrue(DocumentScannerPolicy.isAllowedMimeType("image/jpeg", DocumentScanOutputFormat.JPEG))
        assertFalse(DocumentScannerPolicy.isAllowedMimeType("image/png", DocumentScanOutputFormat.JPEG))
        assertFalse(DocumentScannerPolicy.isAllowedMimeType("application/pdf", DocumentScanOutputFormat.JPEG))

        val validPdf = "%PDF-1.7\n1 0 obj".toByteArray(Charsets.US_ASCII)
        val fakePdf = "<html>not a pdf</html>".toByteArray(Charsets.US_ASCII)
        assertTrue(DocumentScannerPolicy.hasPdfMagicBytes(validPdf))
        assertTrue(DocumentScannerPolicy.isValidPdfPayload(validPdf))
        assertFalse(DocumentScannerPolicy.isValidPdfPayload(fakePdf))
        assertFalse(DocumentScannerPolicy.isValidPdfPayload(ByteArray(0)))

        val validJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00)
        val fakePng = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)
        assertTrue(DocumentScannerPolicy.hasJpegMagicBytes(validJpeg))
        assertTrue(DocumentScannerPolicy.isValidJpegPayload(validJpeg))
        assertFalse(DocumentScannerPolicy.isValidJpegPayload(fakePng))
        assertFalse(DocumentScannerPolicy.isValidJpegPayload(ByteArray(0)))

        // 12 MiB cap boundaries
        assertFalse(DocumentScannerPolicy.isWithinRawByteCap(0L))
        assertTrue(DocumentScannerPolicy.isWithinRawByteCap(1L))
        assertTrue(DocumentScannerPolicy.isWithinRawByteCap(DocumentScanLimits.MAX_TOTAL_BYTES.toLong()))
        assertFalse(DocumentScannerPolicy.isWithinRawByteCap(DocumentScanLimits.MAX_TOTAL_BYTES.toLong() + 1L))
        assertFalse(DocumentScannerPolicy.isValidPdfPayload(validPdf, maxTotalBytes = 4))
    }

    @Test
    fun boundsPixelSizesAndComputesPageBudgetTruncation() {
        assertEquals(
            DocumentScanPixelSize(2048, 1536),
            DocumentScannerPolicy.boundedPixelSize(4032.0, 3024.0),
        )
        assertEquals(
            DocumentScanPixelSize(1024, 2048),
            DocumentScannerPolicy.boundedPixelSize(3000.0, 6000.0),
        )
        assertEquals(
            DocumentScanPixelSize(800, 600),
            DocumentScannerPolicy.boundedPixelSize(800.0, 600.0),
        )
        assertNull(DocumentScannerPolicy.boundedPixelSize(0.0, 100.0))
        assertNull(DocumentScannerPolicy.boundedPixelSize(Double.NaN, 100.0))
        assertNull(DocumentScannerPolicy.boundedPixelSize(100.0, Double.POSITIVE_INFINITY))

        assertEquals(
            DocumentScanPageBudget(exportedPages = 5, truncated = false),
            DocumentScannerPolicy.computePageBudget(scannedPageCount = 5, requestedMaxPages = 12),
        )
        assertEquals(
            DocumentScanPageBudget(exportedPages = 12, truncated = true),
            DocumentScannerPolicy.computePageBudget(scannedPageCount = 15, requestedMaxPages = 12),
        )
        // Hard 20-page ceiling even if caller passes a larger number
        assertEquals(
            DocumentScanPageBudget(exportedPages = 20, truncated = true),
            DocumentScannerPolicy.computePageBudget(scannedPageCount = 25, requestedMaxPages = 99),
        )
    }

    @Test
    fun enforcesAppLockBusyAndPlayServicesLaunchGate() {
        assertEquals(
            DocumentScanCancelReason.LOCKED,
            DocumentScannerPolicy.evaluateLaunchGate(
                isLocked = true,
                isBusy = false,
                isPlayServicesAvailable = true,
            ),
        )
        // Lock takes priority over busy / unavailable
        assertEquals(
            DocumentScanCancelReason.LOCKED,
            DocumentScannerPolicy.evaluateLaunchGate(
                isLocked = true,
                isBusy = true,
                isPlayServicesAvailable = false,
            ),
        )
        assertEquals(
            DocumentScanCancelReason.BUSY,
            DocumentScannerPolicy.evaluateLaunchGate(
                isLocked = false,
                isBusy = true,
                isPlayServicesAvailable = true,
            ),
        )
        assertEquals(
            DocumentScanCancelReason.UNAVAILABLE,
            DocumentScannerPolicy.evaluateLaunchGate(
                isLocked = false,
                isBusy = false,
                isPlayServicesAvailable = false,
            ),
        )
        assertNull(
            DocumentScannerPolicy.evaluateLaunchGate(
                isLocked = false,
                isBusy = false,
                isPlayServicesAvailable = true,
            ),
        )

        val scanMsg = BridgeMessage.OpenDocumentScanner(DocumentScanRequest(requestId = "scan_lock_1"))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(scanMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(scanMsg, isLocked = false))
    }

    @Test
    fun checksCacheContainmentWithoutPrefixCollisionAndEscapesJsPayload() {
        val tempRoot = Files.createTempDirectory("pa-scan-policy-test").toFile()
        try {
            val cacheDir = File(tempRoot, "cache").apply { mkdirs() }
            val siblingEvil = File(tempRoot, "cache-evil").apply { mkdirs() }
            val child = File(cacheDir, "mlkit_docscan_ui_client/page1.jpg")
            val evilFile = File(siblingEvil, "victim.jpg")
            val traversal = File(cacheDir, "../cache-evil/victim.jpg")

            assertTrue(DocumentScannerPolicy.isContainedInCacheDir(child, cacheDir))
            assertFalse(DocumentScannerPolicy.isContainedInCacheDir(cacheDir, cacheDir))
            assertFalse(DocumentScannerPolicy.isContainedInCacheDir(evilFile, cacheDir))
            assertFalse(DocumentScannerPolicy.isContainedInCacheDir(traversal, cacheDir))
        } finally {
            tempRoot.deleteRecursively()
        }

        val payload = DocumentScanResultPayload.donePdf(
            requestId = "scan_1",
            pdfBase64 = "JVBERi0xLjQK",
            byteLength = 9,
            pageCount = 1,
            scannedPageCount = 1,
            truncated = false,
            createdAt = "2026-12-26T15:00:00.000Z",
        )
        val encoded = payload.toSafeJavaScriptJson()
        val parsed = Json.parseToJsonElement(encoded).jsonObject
        assertEquals("\"done\"", parsed["status"].toString())
        assertEquals("\"pdf\"", parsed["outputFormat"].toString())
        assertEquals("\"application/pdf\"", parsed["mimeType"].toString())
        assertNotNull(parsed["pdfBase64"])
        assertNull(parsed["pages"])

        val cancelled = DocumentScanResultPayload.cancelled("scan_2", DocumentScanCancelReason.TOO_LARGE)
        assertTrue(cancelled.toSafeJavaScriptJson().contains("\"too_large\""))
    }
}
