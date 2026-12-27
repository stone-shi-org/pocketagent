package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.net.URI
import java.util.Base64

/** Hard safety caps for native Android split-screen drag-and-drop (`PA-379`). */
object DropPayloadLimits {
    const val MAX_ITEMS: Int = 5
    /** Matches server `MAX_ATTACHMENT_BYTES` (20 MiB per dropped file). */
    const val MAX_FILE_BYTES: Int = 20 * 1024 * 1024
    /**
     * Total raw byte ceiling across a single drop handoff into `WebView`
     * so in-memory base64 transfer stays bounded and never blows IPC / RAM.
     */
    const val MAX_TOTAL_BYTES: Int = 20 * 1024 * 1024
    const val MAX_TEXT_CODE_POINTS: Int = 64 * 1024
    const val MAX_URL_LENGTH: Int = 2048
    const val MAX_FILENAME_CODE_POINTS: Int = 200
}

/** Closed set of item kinds accepted by split-screen drag-and-drop and `pocketagent:native-drop`. */
@Serializable
enum class DropPayloadItemKind(val wireValue: String) {
    @SerialName("image")
    IMAGE("image"),

    @SerialName("pdf")
    PDF("pdf"),

    @SerialName("text")
    TEXT("text"),

    @SerialName("url")
    URL("url");
}

/** Raw unvalidated candidate extracted from an Android `DragEvent` / `ClipData`. */
data class RawDropCandidate(
    val kind: DropPayloadItemKind,
    val filename: String? = null,
    val mimeType: String? = null,
    /**
     * Concrete MIME types reported by `ClipDescription` / `ContentResolver` for the dragged item.
     * When present for [DropPayloadItemKind.IMAGE], requires an allowlisted raster MIME
     * (explicitly rejecting `image/svg+xml`, HTML, XML, and generic unverified formats).
     */
    val reportedMimeTypes: List<String>? = null,
    /** Explicit file extension (if known from URI/display name), validated against resolved MIME. */
    val fileExtension: String? = null,
    val data: ByteArray? = null,
    /**
     * Optional pre-checked byte count for oversized files whose full payload was not loaded
     * into RAM (only header bytes were sampled for magic-byte validation).
     */
    val reportedByteCount: Long? = null,
    val text: String? = null,
    val urlString: String? = null,
    val textWasTruncated: Boolean = false,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RawDropCandidate) return false
        return kind == other.kind &&
            filename == other.filename &&
            mimeType == other.mimeType &&
            reportedMimeTypes == other.reportedMimeTypes &&
            fileExtension == other.fileExtension &&
            data.contentEquals(other.data) &&
            reportedByteCount == other.reportedByteCount &&
            text == other.text &&
            urlString == other.urlString &&
            textWasTruncated == other.textWasTruncated
    }

    override fun hashCode(): Int {
        var result = kind.hashCode()
        result = 31 * result + (filename?.hashCode() ?: 0)
        result = 31 * result + (mimeType?.hashCode() ?: 0)
        result = 31 * result + (reportedMimeTypes?.hashCode() ?: 0)
        result = 31 * result + (fileExtension?.hashCode() ?: 0)
        result = 31 * result + (data?.contentHashCode() ?: 0)
        result = 31 * result + (reportedByteCount?.hashCode() ?: 0)
        result = 31 * result + (text?.hashCode() ?: 0)
        result = 31 * result + (urlString?.hashCode() ?: 0)
        result = 31 * result + textWasTruncated.hashCode()
        return result
    }
}

/** Single validated, sanitized item inside `pocketagent:native-drop`. */
@Serializable
data class DropPayloadItem(
    val kind: DropPayloadItemKind,
    val filename: String? = null,
    val mimeType: String,
    val byteLength: Int,
    val dataBase64: String? = null,
    val text: String? = null,
    val url: String? = null,
)

/** Rejection detail for an individual dropped item that failed validation. */
sealed class DropPayloadRejection {
    data class ItemLimitExceeded(val maxItems: Int) : DropPayloadRejection()
    data class DisallowedMimeType(val mimeOrType: String) : DropPayloadRejection()
    data object EmptyPayload : DropPayloadRejection()
    data class FileTooLarge(val filename: String, val byteCount: Long, val maxBytes: Int) : DropPayloadRejection()
    data class TotalBudgetExceeded(val filename: String, val maxTotalBytes: Int) : DropPayloadRejection()
    data object UnsafeUrl : DropPayloadRejection()
}

/** Result of validating a batch of dropped candidates. */
data class ValidatedDropBatch(
    val items: List<DropPayloadItem>,
    val rejections: List<DropPayloadRejection>,
    val totalRawBytes: Int,
    val hasTruncatedText: Boolean = false,
) {
    val isEmpty: Boolean
        get() = items.isEmpty()

    val eventPayload: NativeDropEventPayload
        get() = NativeDropEventPayload(
            items = items,
            skippedCount = rejections.size,
        )

    /** Short user-facing warning when one or more items were skipped or truncated (never logs raw contents). */
    val warningMessage: String?
        get() {
            val limitMb = maxOf(1, DropPayloadLimits.MAX_FILE_BYTES / (1024 * 1024))
            for (rejection in rejections) {
                when (rejection) {
                    is DropPayloadRejection.ItemLimitExceeded ->
                        return "Only the first ${rejection.maxItems} dropped items were attached."

                    is DropPayloadRejection.FileTooLarge ->
                        return "Skipped a dropped file larger than $limitMb MB."

                    is DropPayloadRejection.TotalBudgetExceeded ->
                        return "Skipped extra files to stay within the $limitMb MB drop limit."

                    DropPayloadRejection.UnsafeUrl ->
                        return "Ignored unsupported link (only http:// and https:// URLs are allowed)."

                    is DropPayloadRejection.DisallowedMimeType ->
                        return "Skipped an unsupported dropped file type."

                    DropPayloadRejection.EmptyPayload -> continue
                }
            }
            if (hasTruncatedText) {
                return "Long dropped text was truncated to fit the attachment limit."
            }
            return null
        }
}

/** Result of safely decoding and code-point-truncating dropped UTF-8 plain text. */
data class DecodedDropText(
    val text: String,
    val wasTruncated: Boolean,
)

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-drop')`. */
@Serializable
data class NativeDropEventPayload(
    val items: List<DropPayloadItem>,
    val skippedCount: Int = 0,
) {
    fun toSafeJavaScriptJson(): String {
        val raw = dropJson.encodeToString(this)
        return raw
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }

    companion object {
        private val dropJson = Json {
            encodeDefaults = true
            explicitNulls = false
        }
    }
}

/**
 * Pure-JVM eligibility policy controlling when the translucent native drop overlay and
 * `Modifier.dragAndDropTarget` accept drops.
 *
 * Strictly denied while App Lock is active, without an active server, on load error,
 * while another native modal is visible, off-origin, or on `/code/`.
 */
object DropEligibilityPolicy {
    fun canAcceptDrop(
        isLocked: Boolean,
        hasActiveServer: Boolean,
        hasLoadError: Boolean,
        hasNativeModal: Boolean,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): Boolean {
        if (isLocked || !hasActiveServer || hasLoadError || hasNativeModal) return false
        if (originGuard == null || currentUrl.isNullOrBlank()) return false
        if (!originGuard.isAllowed(currentUrl, isMainFrame = true)) return false
        if (isCodePath(currentUrl)) return false
        return true
    }

    fun isCodePath(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val path = try {
            URI(url).rawPath.orEmpty()
        } catch (_: Exception) {
            ""
        }
        return path == "/code" || path.startsWith("/code/")
    }
}

/**
 * Pure-JVM validator enforcing raster image MIME allowlist (excluding SVG), magic-byte
 * verification, PDF header verification, 5-item / 20 MiB caps, HTTP(S) URL safety, and
 * strict filename sanitization for Android split-screen drag-and-drop.
 */
object DropPayloadValidator {
    /** Strict raster image MIME allowlist (deliberately excludes `image/svg+xml`). */
    val ALLOWED_IMAGE_MIME_TYPES: Set<String> = setOf(
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/tiff",
        "image/bmp",
    )

    const val ALLOWED_PDF_MIME_TYPE: String = "application/pdf"
    const val ALLOWED_TEXT_MIME_TYPE: String = "text/plain"
    const val ALLOWED_URL_MIME_TYPE: String = "text/uri-list"

    private val EXPLICITLY_DISALLOWED_MIMES: Set<String> = setOf(
        "image/svg+xml",
        "image/svg",
        "image/x-icon",
        "image/vnd.microsoft.icon",
        "image/avif",
        "image/vnd.adobe.photoshop",
        "text/html",
        "text/xml",
        "application/xml",
        "application/xhtml+xml",
        "application/javascript",
        "text/javascript",
    )

    private val HEIC_BRANDS = setOf("heic", "heix", "hevc", "hevx")
    private val HEIF_BRANDS = setOf("mif1", "msf1", "heif")

    /**
     * Checks whether an Android `ClipDescription`'s advertised MIME types contain at least one
     * potentially supported drop type (raster image, PDF, plain text, or URI list), while
     * immediately rejecting clips that solely advertise SVG/HTML/XML/disallowed types.
     */
    fun supportsAnyClipMimeType(mimeTypes: List<String>): Boolean {
        if (mimeTypes.isEmpty()) return false
        val normalized = mimeTypes.map { normalizeBaseMime(it) }.filter { it.isNotEmpty() }
        if (normalized.isEmpty()) return false
        // If any advertised MIME is explicitly SVG, reject an image-only drag immediately.
        val hasDisallowedSvg = normalized.any { it == "image/svg+xml" || it == "image/svg" }
        var hasAllowed = false
        for (mime in normalized) {
            when {
                mime in ALLOWED_IMAGE_MIME_TYPES -> hasAllowed = true
                mime == "image/*" && !hasDisallowedSvg -> hasAllowed = true
                mime == ALLOWED_PDF_MIME_TYPE -> hasAllowed = true
                mime == ALLOWED_TEXT_MIME_TYPE -> hasAllowed = true
                mime == ALLOWED_URL_MIME_TYPE -> hasAllowed = true
                mime == "text/x-moz-url" -> hasAllowed = true
            }
        }
        return hasAllowed
    }

    fun normalizeBaseMime(raw: String?): String {
        if (raw == null) return ""
        val base = raw.substringBefore(';').trim().lowercase()
        return if (base == "image/jpg") "image/jpeg" else base
    }

    fun normalizeImageMimeType(raw: String?): String? {
        val base = normalizeBaseMime(raw)
        return if (base in ALLOWED_IMAGE_MIME_TYPES) base else null
    }

    fun mimeTypeForImageExtension(rawExtension: String?): String? {
        if (rawExtension == null) return null
        val normalized = rawExtension.trim().trimStart('.').lowercase()
        return when (normalized) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "heic" -> "image/heic"
            "heif" -> "image/heif"
            "tif", "tiff" -> "image/tiff"
            "bmp" -> "image/bmp"
            else -> null
        }
    }

    /** True if two allowlisted raster image MIMEs are equal or the HEIC/HEIF ISO-BMFF pair. */
    fun areCompatibleImageMimes(lhs: String, rhs: String): Boolean {
        if (lhs == rhs) return true
        return (lhs == "image/heic" && rhs == "image/heif") ||
            (lhs == "image/heif" && rhs == "image/heic")
    }

    /**
     * Sniffs header magic bytes strictly for the allowlisted raster image formats.
     * Returns `null` for SVG, XML, HTML, ICO, AVIF, PDF, or arbitrary unknown bytes.
     */
    fun sniffImageMimeType(data: ByteArray): String? {
        if (data.size < 2) return null

        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if (data.size >= 8 &&
            data[0] == 0x89.toByte() && data[1] == 0x50.toByte() && data[2] == 0x4E.toByte() && data[3] == 0x47.toByte() &&
            data[4] == 0x0D.toByte() && data[5] == 0x0A.toByte() && data[6] == 0x1A.toByte() && data[7] == 0x0A.toByte()
        ) {
            return "image/png"
        }

        // JPEG: FF D8 FF
        if (data.size >= 3 &&
            data[0] == 0xFF.toByte() && data[1] == 0xD8.toByte() && data[2] == 0xFF.toByte()
        ) {
            return "image/jpeg"
        }

        // GIF: GIF87a / GIF89a
        if (data.size >= 6 &&
            data[0] == 0x47.toByte() && data[1] == 0x49.toByte() && data[2] == 0x46.toByte() && data[3] == 0x38.toByte() &&
            (data[4] == 0x37.toByte() || data[4] == 0x39.toByte()) && data[5] == 0x61.toByte()
        ) {
            return "image/gif"
        }

        // WebP: RIFF....WEBP
        if (data.size >= 12 &&
            data[0] == 0x52.toByte() && data[1] == 0x49.toByte() && data[2] == 0x46.toByte() && data[3] == 0x46.toByte() &&
            data[8] == 0x57.toByte() && data[9] == 0x45.toByte() && data[10] == 0x42.toByte() && data[11] == 0x50.toByte()
        ) {
            return "image/webp"
        }

        // TIFF: II*\0 or MM\0*
        if (data.size >= 4 &&
            ((data[0] == 0x49.toByte() && data[1] == 0x49.toByte() && data[2] == 0x2A.toByte() && data[3] == 0x00.toByte()) ||
                (data[0] == 0x4D.toByte() && data[1] == 0x4D.toByte() && data[2] == 0x00.toByte() && data[3] == 0x2A.toByte()))
        ) {
            return "image/tiff"
        }

        // HEIC / HEIF (ISO BMFF `ftyp` box)
        if (data.size >= 12 &&
            data[4] == 0x66.toByte() && data[5] == 0x74.toByte() && data[6] == 0x79.toByte() && data[7] == 0x70.toByte()
        ) {
            val boxSize = ((data[0].toInt() and 0xFF) shl 24) or
                ((data[1].toInt() and 0xFF) shl 16) or
                ((data[2].toInt() and 0xFF) shl 8) or
                (data[3].toInt() and 0xFF)
            val scanEnd = minOf(minOf(data.size, 64), if (boxSize >= 12) boxSize else data.size)
            val brands = ArrayList<String>()
            brands.add(String(data, 8, 4, Charsets.US_ASCII).lowercase())
            var offset = 16
            while (offset + 4 <= scanEnd) {
                brands.add(String(data, offset, 4, Charsets.US_ASCII).lowercase())
                offset += 4
            }
            if (brands.any { it in HEIC_BRANDS }) return "image/heic"
            if (brands.any { it in HEIF_BRANDS }) return "image/heif"
            return null
        }

        // BMP: BM
        if (data[0] == 0x42.toByte() && data[1] == 0x4D.toByte()) {
            return "image/bmp"
        }

        return null
    }

    /** True iff [data] begins with the `%PDF-` magic header. */
    fun looksLikePdf(data: ByteArray): Boolean =
        data.size >= 5 &&
            data[0] == 0x25.toByte() && // %
            data[1] == 0x50.toByte() && // P
            data[2] == 0x44.toByte() && // D
            data[3] == 0x46.toByte() && // F
            data[4] == 0x2D.toByte() // -

    /** Rejects obvious SVG / XML / HTML / script / PDF byte prefixes disguised as images. */
    fun looksLikeDisallowedImagePayload(data: ByteArray): Boolean {
        if (data.isEmpty()) return false
        val limit = minOf(data.size, 256)
        var start = 0
        // Strip UTF-8 BOM if present.
        if (limit >= 3 && data[0] == 0xEF.toByte() && data[1] == 0xBB.toByte() && data[2] == 0xBF.toByte()) {
            start = 3
        }
        while (start < limit && (data[start] == 0x20.toByte() || data[start] == 0x09.toByte() || data[start] == 0x0A.toByte() || data[start] == 0x0D.toByte())) {
            start += 1
        }
        val len = minOf(32, limit - start)
        if (len <= 0) return false
        val prefix = String(data, start, len, Charsets.US_ASCII).lowercase()
        return prefix.startsWith("<svg") ||
            prefix.startsWith("<?xml") ||
            prefix.startsWith("<!doctype") ||
            prefix.startsWith("<html") ||
            prefix.startsWith("<script") ||
            prefix.startsWith("%pdf-")
    }

    /**
     * Resolves a concrete allowlisted raster image MIME from advertised MIME types,
     * filename/extension, and optional header magic bytes.
     *
     * Rejects (`null`):
     * - any explicitly disallowed MIME (such as `image/svg+xml`, HTML, XML, AVIF, ICO),
     * - any non-allowlisted or mismatched extension (e.g. `.svg` claiming `image/png`),
     * - any mismatch between declared MIME and sniffed magic bytes.
     */
    fun resolveAllowedImageMime(
        reportedMimeTypes: List<String>,
        filename: String? = null,
        fileExtension: String? = null,
        headerBytes: ByteArray? = null,
    ): String? {
        val normalizedMimes = reportedMimeTypes.map { normalizeBaseMime(it) }.filter { it.isNotEmpty() }
        if (normalizedMimes.any { it in EXPLICITLY_DISALLOWED_MIMES }) return null

        val concreteMatches = normalizedMimes.filter { it in ALLOWED_IMAGE_MIME_TYPES }

        val explicitExtMime: String? = fileExtension?.trim()?.trimStart('.')?.lowercase()?.takeIf { it.isNotEmpty() }?.let { ext ->
            mimeTypeForImageExtension(ext) ?: return null
        }

        val nameExtMime: String? = filename?.let { rawName ->
            val lastSeg = rawName.replace('\\', '/').substringAfterLast('/')
            val dotIdx = lastSeg.lastIndexOf('.')
            if (dotIdx > 0 && dotIdx < lastSeg.length - 1) {
                val ext = lastSeg.substring(dotIdx + 1).trim().lowercase()
                // Ignore pure-digit trailing segments (e.g. "Screenshot 2026-12-26 at 12.30.45")
                // while strictly validating every alphabetic/alphanumeric extension (.svg, .jpg, .3gp).
                if (ext.isNotEmpty() && ext.any { !it.isDigit() }) {
                    mimeTypeForImageExtension(ext) ?: return null
                } else {
                    null
                }
            } else {
                null
            }
        }

        if (explicitExtMime != null && nameExtMime != null && !areCompatibleImageMimes(explicitExtMime, nameExtMime)) {
            return null
        }

        val sniffedMime = if (headerBytes != null && headerBytes.isNotEmpty()) {
            if (looksLikeDisallowedImagePayload(headerBytes)) return null
            sniffImageMimeType(headerBytes) ?: return null
        } else {
            null
        }

        val requiredExtMime = explicitExtMime ?: nameExtMime
        val chosen: String = when {
            concreteMatches.isNotEmpty() -> {
                if (requiredExtMime != null) {
                    concreteMatches.firstOrNull { areCompatibleImageMimes(it, requiredExtMime) } ?: return null
                } else {
                    concreteMatches.first()
                }
            }

            // Android providers sometimes advertise only generic `image/*`; allow ONLY when
            // sniffed magic bytes identify a concrete allowlisted raster format matching any extension.
            normalizedMimes.contains("image/*") && sniffedMime != null -> {
                if (requiredExtMime != null && !areCompatibleImageMimes(sniffedMime, requiredExtMime)) {
                    return null
                }
                sniffedMime
            }

            else -> return null
        }

        if (sniffedMime != null && !areCompatibleImageMimes(chosen, sniffedMime)) {
            return null
        }

        return chosen
    }

    /**
     * Safely decodes UTF-8 dropped text up to [maxBytes] and [maxCodePoints] without ever
     * splitting a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
     */
    fun decodeAndTruncateUtf8Text(
        data: ByteArray,
        maxBytes: Int = DropPayloadLimits.MAX_TEXT_CODE_POINTS * 4,
        maxCodePoints: Int = DropPayloadLimits.MAX_TEXT_CODE_POINTS,
    ): DecodedDropText? {
        if (data.isEmpty() || maxBytes <= 0 || maxCodePoints <= 0) return null

        var wasTruncated = false
        val slice = if (data.size > maxBytes) {
            wasTruncated = true
            trimIncompleteTrailingUtf8Sequence(data.copyOf(maxBytes))
        } else {
            data
        }
        if (slice.isEmpty()) return null

        val decoded = slice.toString(Charsets.UTF_8)
        val cpCount = decoded.codePointCount(0, decoded.length)
        val bounded = if (cpCount > maxCodePoints) {
            wasTruncated = true
            AppSearchRequestValidator.truncateSafeUnicode(decoded, maxCodePoints)
        } else {
            AppSearchRequestValidator.truncateSafeUnicode(decoded, cpCount)
        }
        return DecodedDropText(text = bounded, wasTruncated = wasTruncated)
    }

    private fun trimIncompleteTrailingUtf8Sequence(bytes: ByteArray): ByteArray {
        if (bytes.isEmpty()) return bytes
        var idx = bytes.size - 1
        var continuationCount = 0
        while (idx >= 0 && (bytes[idx].toInt() and 0xC0) == 0x80 && continuationCount < 3) {
            continuationCount += 1
            idx -= 1
        }
        if (idx < 0) return ByteArray(0)
        val lead = bytes[idx].toInt() and 0xFF
        val expectedLen = when {
            (lead and 0x80) == 0x00 -> 1
            (lead and 0xE0) == 0xC0 -> 2
            (lead and 0xF0) == 0xE0 -> 3
            (lead and 0xF8) == 0xF0 -> 4
            else -> return bytes.copyOf(idx)
        }
        val actualLen = bytes.size - idx
        return if (actualLen < expectedLen) bytes.copyOf(idx) else bytes
    }

    fun preferredExtension(mimeType: String): String = when (normalizeBaseMime(mimeType)) {
        "application/pdf" -> "pdf"
        "image/png" -> "png"
        "image/jpeg" -> "jpg"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        "image/heic" -> "heic"
        "image/heif" -> "heif"
        "image/tiff" -> "tiff"
        "image/bmp" -> "bmp"
        "text/plain" -> "txt"
        else -> "bin"
    }

    private fun allowedExtensionsForMime(mimeType: String): Set<String> = when (normalizeBaseMime(mimeType)) {
        "application/pdf" -> setOf("pdf")
        "image/png" -> setOf("png")
        "image/jpeg" -> setOf("jpg", "jpeg")
        "image/webp" -> setOf("webp")
        "image/gif" -> setOf("gif")
        "image/heic" -> setOf("heic")
        "image/heif" -> setOf("heif")
        "image/tiff" -> setOf("tif", "tiff")
        "image/bmp" -> setOf("bmp")
        "text/plain" -> setOf("txt")
        else -> emptySet()
    }

    /**
     * Reuses [FilenameSanitizer] to strip path traversal / control / bidi characters, then
     * enforces a MIME-consistent extension and the 200-code-point cap.
     */
    fun sanitizeFilename(
        raw: String?,
        mimeType: String,
        fallbackStem: String = "dropped-file",
    ): String {
        val preferredExt = preferredExtension(mimeType)
        val baseClean = FilenameSanitizer.sanitize(raw, fallback = "")
        if (baseClean.isEmpty() || baseClean == "." || baseClean == "..") {
            return "$fallbackStem.$preferredExt"
        }

        val dotIdx = baseClean.lastIndexOf('.')
        val currentExt = if (dotIdx > 0 && dotIdx < baseClean.length - 1) {
            baseClean.substring(dotIdx + 1).lowercase()
        } else {
            ""
        }
        val allowedExts = allowedExtensionsForMime(mimeType)
        val useExistingExt = currentExt.isNotEmpty() && currentExt in allowedExts
        val extWithDot = if (useExistingExt) ".$currentExt" else ".$preferredExt"
        val rawStem = if (useExistingExt) baseClean.substring(0, dotIdx) else baseClean
        val trimmedStem = rawStem.trim().trimStart('.').trimEnd('.').trim()
        val maxStem = maxOf(1, DropPayloadLimits.MAX_FILENAME_CODE_POINTS - extWithDot.length)
        val safeStem = AppSearchRequestValidator.truncateSafeUnicode(
            trimmedStem.ifEmpty { fallbackStem },
            maxStem,
        ).trim().ifEmpty { fallbackStem }
        return "$safeStem$extWithDot"
    }

    /**
     * Validates a batch of dropped candidates, skipping invalid or over-cap items per-entry
     * rather than failing the whole drop.
     */
    fun validate(
        candidates: List<RawDropCandidate>,
        maxItems: Int = DropPayloadLimits.MAX_ITEMS,
        maxFileBytes: Int = DropPayloadLimits.MAX_FILE_BYTES,
        maxTotalBytes: Int = DropPayloadLimits.MAX_TOTAL_BYTES,
    ): ValidatedDropBatch {
        val accepted = ArrayList<DropPayloadItem>(minOf(candidates.size, maxItems))
        val rejections = ArrayList<DropPayloadRejection>()
        var totalBytes = 0
        var recordedItemCapRejection = false
        var hasTruncatedText = false

        for (candidate in candidates) {
            if (accepted.size >= maxItems) {
                if (!recordedItemCapRejection) {
                    rejections.add(DropPayloadRejection.ItemLimitExceeded(maxItems))
                    recordedItemCapRejection = true
                }
                continue
            }

            when (candidate.kind) {
                DropPayloadItemKind.IMAGE -> {
                    val mimesToCheck = candidate.reportedMimeTypes
                        ?: listOfNotNull(candidate.mimeType)
                    val headerSample = candidate.data?.let {
                        if (it.size > 64) it.copyOf(64) else it
                    }
                    val resolvedMime = resolveAllowedImageMime(
                        reportedMimeTypes = mimesToCheck,
                        filename = candidate.filename,
                        fileExtension = candidate.fileExtension,
                        headerBytes = headerSample,
                    )
                    if (resolvedMime == null) {
                        rejections.add(
                            DropPayloadRejection.DisallowedMimeType(
                                candidate.mimeType ?: mimesToCheck.firstOrNull().orEmpty(),
                            ),
                        )
                        continue
                    }

                    val safeName = sanitizeFilename(candidate.filename, resolvedMime, fallbackStem = "image")
                    val effectiveBytes = candidate.reportedByteCount ?: candidate.data?.size?.toLong() ?: 0L
                    if (effectiveBytes <= 0L) {
                        rejections.add(DropPayloadRejection.EmptyPayload)
                        continue
                    }
                    if (effectiveBytes > maxFileBytes.toLong()) {
                        rejections.add(DropPayloadRejection.FileTooLarge(safeName, effectiveBytes, maxFileBytes))
                        continue
                    }
                    val data = candidate.data
                    if (data == null || data.isEmpty()) {
                        rejections.add(DropPayloadRejection.EmptyPayload)
                        continue
                    }
                    if (data.size > maxFileBytes) {
                        rejections.add(DropPayloadRejection.FileTooLarge(safeName, data.size.toLong(), maxFileBytes))
                        continue
                    }
                    if (totalBytes + data.size > maxTotalBytes) {
                        rejections.add(DropPayloadRejection.TotalBudgetExceeded(safeName, maxTotalBytes))
                        continue
                    }
                    totalBytes += data.size
                    accepted.add(
                        DropPayloadItem(
                            kind = DropPayloadItemKind.IMAGE,
                            filename = safeName,
                            mimeType = resolvedMime,
                            byteLength = data.size,
                            dataBase64 = Base64.getEncoder().encodeToString(data),
                        ),
                    )
                }

                DropPayloadItemKind.PDF -> {
                    val baseMime = normalizeBaseMime(candidate.mimeType ?: ALLOWED_PDF_MIME_TYPE)
                    if (baseMime != ALLOWED_PDF_MIME_TYPE) {
                        rejections.add(DropPayloadRejection.DisallowedMimeType(candidate.mimeType.orEmpty()))
                        continue
                    }
                    val safeName = sanitizeFilename(candidate.filename, ALLOWED_PDF_MIME_TYPE, fallbackStem = "document")
                    val effectiveBytes = candidate.reportedByteCount ?: candidate.data?.size?.toLong() ?: 0L
                    if (effectiveBytes <= 0L) {
                        rejections.add(DropPayloadRejection.EmptyPayload)
                        continue
                    }
                    if (candidate.data != null && candidate.data.isNotEmpty() && !looksLikePdf(candidate.data)) {
                        rejections.add(DropPayloadRejection.DisallowedMimeType(ALLOWED_PDF_MIME_TYPE))
                        continue
                    }
                    if (effectiveBytes > maxFileBytes.toLong()) {
                        rejections.add(DropPayloadRejection.FileTooLarge(safeName, effectiveBytes, maxFileBytes))
                        continue
                    }
                    val data = candidate.data
                    if (data == null || data.isEmpty()) {
                        rejections.add(DropPayloadRejection.EmptyPayload)
                        continue
                    }
                    if (data.size > maxFileBytes) {
                        rejections.add(DropPayloadRejection.FileTooLarge(safeName, data.size.toLong(), maxFileBytes))
                        continue
                    }
                    if (totalBytes + data.size > maxTotalBytes) {
                        rejections.add(DropPayloadRejection.TotalBudgetExceeded(safeName, maxTotalBytes))
                        continue
                    }
                    totalBytes += data.size
                    accepted.add(
                        DropPayloadItem(
                            kind = DropPayloadItemKind.PDF,
                            filename = safeName,
                            mimeType = ALLOWED_PDF_MIME_TYPE,
                            byteLength = data.size,
                            dataBase64 = Base64.getEncoder().encodeToString(data),
                        ),
                    )
                }

                DropPayloadItemKind.URL -> {
                    val rawUrl = candidate.urlString
                    val safeUrl = if (rawUrl != null && rawUrl.length <= DropPayloadLimits.MAX_URL_LENGTH) {
                        SharePayloadExtractor.sanitizeHttpUrl(rawUrl)
                    } else {
                        null
                    }
                    if (safeUrl == null) {
                        rejections.add(DropPayloadRejection.UnsafeUrl)
                        continue
                    }
                    val byteLen = AppSearchRequestValidator.utf8ByteLength(safeUrl)
                    if (totalBytes + byteLen > maxTotalBytes) {
                        rejections.add(DropPayloadRejection.TotalBudgetExceeded("link", maxTotalBytes))
                        continue
                    }
                    totalBytes += byteLen
                    accepted.add(
                        DropPayloadItem(
                            kind = DropPayloadItemKind.URL,
                            filename = null,
                            mimeType = ALLOWED_URL_MIME_TYPE,
                            byteLength = byteLen,
                            url = safeUrl,
                        ),
                    )
                }

                DropPayloadItemKind.TEXT -> {
                    val baseMime = normalizeBaseMime(candidate.mimeType ?: ALLOWED_TEXT_MIME_TYPE)
                    if (baseMime.isNotEmpty() && baseMime != ALLOWED_TEXT_MIME_TYPE) {
                        rejections.add(DropPayloadRejection.DisallowedMimeType(candidate.mimeType.orEmpty()))
                        continue
                    }
                    val rawText = candidate.text.orEmpty().replace("\u0000", "").trim()
                    if (rawText.isEmpty()) {
                        rejections.add(DropPayloadRejection.EmptyPayload)
                        continue
                    }

                    // If another app dropped a standalone HTTP(S) URL as plain text (e.g. Chrome
                    // address bar or Gmail link), promote it to `.url` so Notes clips it properly.
                    if (!candidate.textWasTruncated && rawText.length <= DropPayloadLimits.MAX_URL_LENGTH) {
                        val standaloneUrl = SharePayloadExtractor.sanitizeHttpUrl(rawText)
                        if (standaloneUrl != null) {
                            val byteLen = AppSearchRequestValidator.utf8ByteLength(standaloneUrl)
                            if (totalBytes + byteLen > maxTotalBytes) {
                                rejections.add(DropPayloadRejection.TotalBudgetExceeded("link", maxTotalBytes))
                                continue
                            }
                            totalBytes += byteLen
                            accepted.add(
                                DropPayloadItem(
                                    kind = DropPayloadItemKind.URL,
                                    filename = null,
                                    mimeType = ALLOWED_URL_MIME_TYPE,
                                    byteLength = byteLen,
                                    url = standaloneUrl,
                                ),
                            )
                            continue
                        }
                    }

                    val cpCount = rawText.codePointCount(0, rawText.length)
                    val wasTruncated = candidate.textWasTruncated || cpCount > DropPayloadLimits.MAX_TEXT_CODE_POINTS
                    val bounded = AppSearchRequestValidator.truncateSafeUnicode(
                        rawText,
                        minOf(cpCount, DropPayloadLimits.MAX_TEXT_CODE_POINTS),
                    )
                    val byteLen = AppSearchRequestValidator.utf8ByteLength(bounded)
                    if (totalBytes + byteLen > maxTotalBytes) {
                        rejections.add(DropPayloadRejection.TotalBudgetExceeded("text", maxTotalBytes))
                        continue
                    }
                    if (wasTruncated) hasTruncatedText = true
                    totalBytes += byteLen
                    accepted.add(
                        DropPayloadItem(
                            kind = DropPayloadItemKind.TEXT,
                            filename = null,
                            mimeType = ALLOWED_TEXT_MIME_TYPE,
                            byteLength = byteLen,
                            text = bounded,
                        ),
                    )
                }
            }
        }

        return ValidatedDropBatch(
            items = accepted,
            rejections = rejections,
            totalRawBytes = totalBytes,
            hasTruncatedText = hasTruncatedText,
        )
    }
}
