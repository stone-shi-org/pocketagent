package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DropPayloadValidatorTest {

    private val pngHeader = byteArrayOf(
        0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D,
    )
    private val jpegHeader = byteArrayOf(
        0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00, 0x10,
    )
    private val pdfHeader = "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n".toByteArray(Charsets.US_ASCII)
    private val svgBytes = "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>".toByteArray(Charsets.UTF_8)

    @Test
    fun acceptsValidRasterImagesPdfUrlsAndPlainText() {
        val batch = DropPayloadValidator.validate(
            candidates = listOf(
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "diagram.png",
                    mimeType = "image/png",
                    reportedMimeTypes = listOf("image/png"),
                    data = pngHeader,
                ),
                RawDropCandidate(
                    kind = DropPayloadItemKind.PDF,
                    filename = "spec.pdf",
                    mimeType = "application/pdf",
                    data = pdfHeader,
                ),
                RawDropCandidate(
                    kind = DropPayloadItemKind.URL,
                    urlString = "https://example.com/docs/intro",
                ),
                RawDropCandidate(
                    kind = DropPayloadItemKind.TEXT,
                    text = "Important meeting notes",
                ),
            ),
        )

        assertEquals(4, batch.items.size)
        assertTrue(batch.rejections.isEmpty())
        assertNull(batch.warningMessage)
        assertEquals(DropPayloadItemKind.IMAGE, batch.items[0].kind)
        assertEquals("diagram.png", batch.items[0].filename)
        assertEquals("image/png", batch.items[0].mimeType)
        assertNotNull(batch.items[0].dataBase64)
        assertEquals(DropPayloadItemKind.PDF, batch.items[1].kind)
        assertEquals(DropPayloadItemKind.URL, batch.items[2].kind)
        assertEquals("https://example.com/docs/intro", batch.items[2].url)
        assertEquals(DropPayloadItemKind.TEXT, batch.items[3].kind)
        assertEquals("Important meeting notes", batch.items[3].text)
    }

    @Test
    fun rejectsSvgMismatchedExtensionsSpoofedMagicBytesAndUnsafeUrls() {
        val batch = DropPayloadValidator.validate(
            candidates = listOf(
                // Explicit SVG MIME rejected
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "vector.svg",
                    mimeType = "image/svg+xml",
                    reportedMimeTypes = listOf("image/svg+xml"),
                    data = svgBytes,
                ),
                // SVG payload claiming image/png rejected
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "fake.png",
                    mimeType = "image/png",
                    reportedMimeTypes = listOf("image/png"),
                    data = svgBytes,
                ),
                // Extension mismatch (JPEG bytes claiming .png) rejected
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "mismatch.png",
                    mimeType = "image/png",
                    reportedMimeTypes = listOf("image/png"),
                    fileExtension = "png",
                    data = jpegHeader,
                ),
                // Non-PDF bytes claiming application/pdf rejected
                RawDropCandidate(
                    kind = DropPayloadItemKind.PDF,
                    filename = "fake.pdf",
                    mimeType = "application/pdf",
                    data = "<html>not a pdf</html>".toByteArray(Charsets.UTF_8),
                ),
                // Unsafe URLs rejected
                RawDropCandidate(kind = DropPayloadItemKind.URL, urlString = "javascript:alert(1)"),
                RawDropCandidate(kind = DropPayloadItemKind.URL, urlString = "file:///etc/passwd"),
                RawDropCandidate(kind = DropPayloadItemKind.URL, urlString = "https://user:pass@example.com/"),
                // Valid JPEG passes alongside rejections
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "../../evil/photo.jpg",
                    mimeType = "image/jpeg",
                    reportedMimeTypes = listOf("image/jpeg"),
                    data = jpegHeader,
                ),
            ),
        )

        assertEquals(1, batch.items.size)
        assertEquals("photo.jpg", batch.items[0].filename)
        assertEquals(7, batch.rejections.size)
        assertNotNull(batch.warningMessage)
        assertFalse(DropPayloadValidator.supportsAnyClipMimeType(listOf("image/svg+xml")))
        assertFalse(DropPayloadValidator.supportsAnyClipMimeType(listOf("image/*", "image/svg+xml")))
        assertTrue(DropPayloadValidator.supportsAnyClipMimeType(listOf("image/png")))
        assertTrue(DropPayloadValidator.supportsAnyClipMimeType(listOf("application/pdf")))
    }

    @Test
    fun enforcesMax5ItemsAnd20MiBFileAndTotalByteCaps() {
        val sixCandidates = (1..7).map { idx ->
            RawDropCandidate(
                kind = DropPayloadItemKind.TEXT,
                text = "Dropped note #$idx",
            )
        }
        val capped = DropPayloadValidator.validate(sixCandidates)
        assertEquals(DropPayloadLimits.MAX_ITEMS, capped.items.size)
        assertTrue(capped.rejections.any { it is DropPayloadRejection.ItemLimitExceeded })
        assertTrue(capped.warningMessage!!.contains("first 5"))

        // Single file exceeding maxFileBytes via reportedByteCount (without allocating 20 MiB)
        val oversized = DropPayloadValidator.validate(
            candidates = listOf(
                RawDropCandidate(
                    kind = DropPayloadItemKind.IMAGE,
                    filename = "huge.png",
                    mimeType = "image/png",
                    reportedMimeTypes = listOf("image/png"),
                    data = pngHeader,
                    reportedByteCount = (DropPayloadLimits.MAX_FILE_BYTES + 1).toLong(),
                ),
            ),
        )
        assertTrue(oversized.isEmpty)
        assertTrue(oversized.rejections.single() is DropPayloadRejection.FileTooLarge)

        // Cumulative total byte budget cap
        val smallChunk = pngHeader + ByteArray(600)
        val totalCapped = DropPayloadValidator.validate(
            candidates = listOf(
                RawDropCandidate(kind = DropPayloadItemKind.IMAGE, filename = "a.png", mimeType = "image/png", data = smallChunk),
                RawDropCandidate(kind = DropPayloadItemKind.IMAGE, filename = "b.png", mimeType = "image/png", data = smallChunk),
            ),
            maxFileBytes = 1000,
            maxTotalBytes = 1000,
        )
        assertEquals(1, totalCapped.items.size)
        assertTrue(totalCapped.rejections.single() is DropPayloadRejection.TotalBudgetExceeded)
    }

    @Test
    fun sanitizesHostileFilenamesPromotesStandaloneUrlAndTruncatesUtf8Safely() {
        assertEquals(
            "photo.png",
            DropPayloadValidator.sanitizeFilename("..\\..\\evil/photo\u202E\u0000.png", "image/png"),
        )
        assertEquals(
            "malware.exe.jpg",
            DropPayloadValidator.sanitizeFilename("malware.exe", "image/jpeg"),
        )
        val longEmojiName = "📷".repeat(250) + ".png"
        val cleanEmoji = DropPayloadValidator.sanitizeFilename(longEmojiName, "image/png")
        assertTrue(cleanEmoji.endsWith(".png"))
        assertTrue(cleanEmoji.codePointCount(0, cleanEmoji.length) <= DropPayloadLimits.MAX_FILENAME_CODE_POINTS)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(cleanEmoji))
        val longName = "a".repeat(250) + ".pdf"
        val cleanLong = DropPayloadValidator.sanitizeFilename(longName, "application/pdf")
        assertTrue(cleanLong.endsWith(".pdf"))
        assertTrue(cleanLong.length <= DropPayloadLimits.MAX_FILENAME_CODE_POINTS)

        // Plain-text standalone HTTP(S) URL promotes to URL item so Notes clips it
        val promoted = DropPayloadValidator.validate(
            listOf(RawDropCandidate(kind = DropPayloadItemKind.TEXT, text = "  https://docs.example.com/guide  ")),
        )
        assertEquals(1, promoted.items.size)
        assertEquals(DropPayloadItemKind.URL, promoted.items[0].kind)
        assertEquals("https://docs.example.com/guide", promoted.items[0].url)

        // UTF-8 multi-byte cut cleanly without corrupting trailing emoji
        val emojiBytes = "A🚀B🚀C".toByteArray(Charsets.UTF_8) // 1 + 4 + 1 + 4 + 1 = 11 bytes
        val cutMidEmoji = DropPayloadValidator.decodeAndTruncateUtf8Text(emojiBytes, maxBytes = 3, maxCodePoints = 10)
        assertNotNull(cutMidEmoji)
        assertEquals("A", cutMidEmoji!!.text)
        assertTrue(cutMidEmoji.wasTruncated)
    }

    @Test
    fun eligibilityPolicyBlocksLockedOffOriginAndCodePaths() {
        val guard = OriginGuard.fromUrlString("https://pa.local:8443")!!
        assertTrue(
            DropEligibilityPolicy.canAcceptDrop(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                currentUrl = "https://pa.local:8443/#/notes/v1",
                originGuard = guard,
            ),
        )
        assertFalse(
            DropEligibilityPolicy.canAcceptDrop(
                isLocked = true,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                currentUrl = "https://pa.local:8443/#/notes/v1",
                originGuard = guard,
            ),
        )
        assertFalse(
            DropEligibilityPolicy.canAcceptDrop(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                currentUrl = "https://pa.local:8443/code/?folder=/work",
                originGuard = guard,
            ),
        )
        assertFalse(
            DropEligibilityPolicy.canAcceptDrop(
                isLocked = false,
                hasActiveServer = true,
                hasLoadError = false,
                hasNativeModal = false,
                currentUrl = "https://evil.example.com/#/notes/v1",
                originGuard = guard,
            ),
        )
    }
}
