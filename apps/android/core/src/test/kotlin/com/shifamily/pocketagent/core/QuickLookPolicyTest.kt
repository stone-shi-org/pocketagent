package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class QuickLookPolicyTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val originGuard = OriginGuard.fromUrlString("https://hub.example.com")!!

    @Test
    fun validatesStrictKeyMimeOriginAndFilenameAllowlists() {
        val validJson = Json.parseToJsonElement(
            """{"type":"openQuickLook","requestId":"ql_1","url":"/api/attachments/att_1","filename":"../../secret/report.pdf","mimeType":"application/pdf; charset=binary","allowMarkup":true}""",
        ).jsonObject
        val decoded = QuickLookRequestValidator.decode(validJson, originGuard)
        assertEquals("ql_1", decoded.requestId)
        assertEquals("https://hub.example.com/api/attachments/att_1", decoded.url)
        assertEquals("report.pdf", decoded.filename)
        assertEquals("application/pdf", decoded.mimeType)
        assertTrue(decoded.allowMarkup)
        assertTrue(decoded.effectiveAllowMarkup)

        // Disallowed MIME (text/html, application/javascript, executable) rejected
        assertNull(QuickLookMimeAllowlist.normalize("text/html"))
        assertNull(QuickLookMimeAllowlist.normalize("application/javascript"))
        assertNull(QuickLookMimeAllowlist.normalize("application/x-sh"))

        // Disallowed extra key rejected
        val extraKeyJson = Json.parseToJsonElement(
            """{"type":"openQuickLook","requestId":"ql_2","url":"/api/file","filename":"a.pdf","mimeType":"application/pdf","diskPath":"/etc/passwd"}""",
        ).jsonObject
        var caughtDisallowed: BridgeMessageError? = null
        try {
            QuickLookRequestValidator.decode(extraKeyJson, originGuard)
        } catch (err: BridgeMessageError) {
            caughtDisallowed = err
        }
        assertEquals(BridgeMessageError.DisallowedField("diskPath"), caughtDisallowed)

        // Cross-origin URL rejected
        val crossOriginJson = Json.parseToJsonElement(
            """{"type":"openQuickLook","requestId":"ql_3","url":"https://evil.example.com/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}""",
        ).jsonObject
        var caughtOrigin: BridgeMessageError? = null
        try {
            QuickLookRequestValidator.decode(crossOriginJson, originGuard)
        } catch (err: BridgeMessageError) {
            caughtOrigin = err
        }
        assertEquals(BridgeMessageError.UnauthorizedOrigin, caughtOrigin)

        // Percent-encoded path traversal rejected
        val encodedTraversalJson = Json.parseToJsonElement(
            """{"type":"openQuickLook","requestId":"ql_4","url":"/api/%2e%2e/secret","filename":"a.pdf","mimeType":"application/pdf"}""",
        ).jsonObject
        var caughtTraversal: BridgeMessageError? = null
        try {
            QuickLookRequestValidator.decode(encodedTraversalJson, originGuard)
        } catch (err: BridgeMessageError) {
            caughtTraversal = err
        }
        assertTrue(caughtTraversal is BridgeMessageError.UnsafeUrl)

        // Unsafe schemes & embedded credentials rejected
        for (badUrl in listOf("file:///etc/passwd", "javascript:alert(1)", "data:application/pdf,abc", "https://user:pass@hub.example.com/a.pdf", "//evil.example.com/a.pdf")) {
            var bad: BridgeMessageError? = null
            try {
                QuickLookRequestValidator.validateSameOriginUrl(badUrl, originGuard)
            } catch (err: BridgeMessageError) {
                bad = err
            }
            assertTrue("Expected UnsafeUrl for $badUrl, got $bad", bad is BridgeMessageError.UnsafeUrl)
        }
    }

    @Test
    fun enforcesSizeCapsMarkupSupportSignatureChecksAndAnnotatedFilenames() {
        assertTrue(QuickLookRequestValidator.isWithinDownloadCap(QuickLookLimits.MAX_DOWNLOAD_BYTES))
        assertFalse(QuickLookRequestValidator.isWithinDownloadCap(QuickLookLimits.MAX_DOWNLOAD_BYTES + 1))
        assertFalse(QuickLookRequestValidator.isWithinAnnotatedReturnCap(0))
        assertTrue(QuickLookRequestValidator.isWithinAnnotatedReturnCap(QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES))
        assertFalse(QuickLookRequestValidator.isWithinAnnotatedReturnCap(QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES + 1))

        assertTrue(QuickLookMimeAllowlist.supportsMarkup("application/pdf"))
        assertTrue(QuickLookMimeAllowlist.supportsMarkup("image/png"))
        assertTrue(QuickLookMimeAllowlist.supportsMarkup("image/jpeg"))
        assertFalse(QuickLookMimeAllowlist.supportsMarkup("text/plain"))
        assertFalse(QuickLookMimeAllowlist.supportsMarkup("text/html"))

        val textReq = QuickLookRequest("ql-t", "https://hub.example.com/f", "notes.txt", "text/plain", allowMarkup = true)
        assertFalse(textReq.effectiveAllowMarkup)

        // Annotated filenames preserve extensions and bound length
        assertEquals("annotated-diagram.png", QuickLookRequestValidator.annotatedFilename("diagram.png", "image/png"))
        assertEquals("annotated-diagram.png", QuickLookRequestValidator.annotatedFilename("annotated-diagram.png", "image/png"))
        assertEquals("annotated-photo.png", QuickLookRequestValidator.annotatedFilename("photo.webp", "image/webp"))
        assertEquals("annotated-photo.jpg", QuickLookRequestValidator.annotatedFilename("photo.jpg", "image/jpeg"))
        val veryLong = "a".repeat(250) + ".pdf"
        val annotatedLong = QuickLookRequestValidator.annotatedFilename(veryLong, "application/pdf")
        assertTrue(annotatedLong.length <= QuickLookLimits.MAX_FILENAME_LENGTH)
        assertTrue(annotatedLong.startsWith("annotated-"))
        assertTrue(annotatedLong.endsWith(".pdf"))

        // Magic-byte signatures for in-memory annotated return
        assertTrue(QuickLookRequestValidator.hasValidAnnotatedSignature("%PDF-1.4\nbody".toByteArray(), "application/pdf"))
        assertFalse(QuickLookRequestValidator.hasValidAnnotatedSignature("NOTPDF".toByteArray(), "application/pdf"))
        assertTrue(
            QuickLookRequestValidator.hasValidAnnotatedSignature(
                byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A),
                "image/png",
            ),
        )
        assertTrue(
            QuickLookRequestValidator.hasValidAnnotatedSignature(
                byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()),
                "image/jpeg",
            ),
        )
    }

    @Test
    fun tempStagingIsolatesPerPreviewDirectoryEnforces20MiBCapAndWipesCleanly() {
        val baseDir = tempFolder.newFolder("quicklook-temp")
        val staging = QuickLookTempStaging(baseDirectory = baseDir, maxDownloadBytes = 2048)

        val pdfBytes = "%PDF-1.4\nhello".toByteArray()
        val staged = staging.stage(pdfBytes, "../../escape/report.pdf", "application/pdf")
        assertEquals("report.pdf", staged.file.name)
        assertEquals(baseDir.canonicalFile, staged.previewDir.parentFile?.canonicalFile)
        assertTrue(staged.file.exists())
        assertTrue(pdfBytes.contentEquals(staged.file.readBytes()))

        // Immediate cleanup deletes the whole per-preview UUID directory
        staging.cleanup(staged.previewDir)
        assertFalse(staged.previewDir.exists())

        // Oversized download rejected without leaving temp dirs behind
        var caughtTooLarge = false
        try {
            staging.stage(ByteArray(4096) { 1 }, "huge.pdf", "application/pdf")
        } catch (_: QuickLookStagingError.TooLarge) {
            caughtTooLarge = true
        }
        assertTrue(caughtTooLarge)
        assertEquals(0, baseDir.listFiles()?.size ?: 0)

        // Outside directory is never deleted by cleanup
        val outsideDir = tempFolder.newFolder("keep-outside")
        val marker = File(outsideDir, "keep.txt").apply { writeText("safe") }
        staging.cleanup(outsideDir)
        assertTrue(marker.exists())

        // Stale preview sweep removes only expired directories
        val stale = staging.stage(pdfBytes, "old.pdf", "application/pdf")
        val fresh = staging.stage(pdfBytes, "new.pdf", "application/pdf")
        stale.previewDir.setLastModified(1_000_000L)
        fresh.previewDir.setLastModified(5_000_000L)
        val removed = staging.pruneStaleDirectories(nowEpochMs = 5_100_000L, maxAgeMs = 3_600_000L)
        assertEquals(1, removed)
        assertFalse(stale.previewDir.exists())
        assertTrue(fresh.previewDir.exists())

        staging.cleanupAll()
        assertFalse(fresh.previewDir.exists())
    }
}
