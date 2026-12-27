package com.shifamily.pocketagent.core

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import java.io.File
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Output format requested by the web app when launching ML Kit's document scanner. */
@Serializable
enum class DocumentScanOutputFormat(val wireValue: String) {
    @SerialName("pdf")
    PDF("pdf"),

    @SerialName("jpeg")
    JPEG("jpeg");

    companion object {
        fun fromWire(value: String): DocumentScanOutputFormat? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/**
 * Hard safety limits for in-memory ML Kit Document Scanner conversion and bridge delivery.
 *
 * Kept strictly below PocketAgent's 20 MiB attachment upload limit so scans convert
 * cleanly in RAM without exhausting memory or hitting upload rejections.
 */
object DocumentScanLimits {
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MIN_PAGES: Int = 1
    const val DEFAULT_MAX_PAGES: Int = 12
    const val MAX_PAGES: Int = 20
    const val MAX_PAGE_PIXEL_DIMENSION: Int = 2_048
    const val MAX_TOTAL_BYTES: Int = 12 * 1024 * 1024
    const val DEFAULT_JPEG_QUALITY: Int = 82
    const val MIN_JPEG_QUALITY: Int = 45
    const val PDF_MIME_TYPE: String = "application/pdf"
    const val JPEG_MIME_TYPE: String = "image/jpeg"

    val QUALITY_LADDER: List<Int> = listOf(DEFAULT_JPEG_QUALITY, 68, 56, MIN_JPEG_QUALITY)
}

/** Validated request payload sent from JS (`openDocumentScanner`) to Kotlin. */
@Serializable
data class DocumentScanRequest(
    val requestId: String,
    val outputFormat: DocumentScanOutputFormat = DocumentScanOutputFormat.PDF,
    val maxPages: Int = DocumentScanLimits.DEFAULT_MAX_PAGES,
)

/** Reason a native ML Kit document scan request completed without returning scanned output. */
@Serializable
enum class DocumentScanCancelReason(val wireValue: String) {
    @SerialName("user")
    USER("user"),

    @SerialName("empty")
    EMPTY("empty"),

    @SerialName("unavailable")
    UNAVAILABLE("unavailable"),

    @SerialName("busy")
    BUSY("busy"),

    @SerialName("dismissed")
    DISMISSED("dismissed"),

    @SerialName("locked")
    LOCKED("locked"),

    @SerialName("too_large")
    TOO_LARGE("too_large"),

    @SerialName("failed")
    FAILED("failed");

    companion object {
        fun fromWire(value: String): DocumentScanCancelReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Single scanned page exported in JPEG mode. */
@Serializable
data class DocumentScanJPEGPage(
    val index: Int,
    val mimeType: String = DocumentScanLimits.JPEG_MIME_TYPE,
    val jpegBase64: String,
    val widthPx: Int,
    val heightPx: Int,
    val byteLength: Int,
)

/**
 * Payload dispatched on `window` as `CustomEvent('pocketagent:native-scan-result')`.
 *
 * Mirrors `NativeDocumentScanResult` in `apps/web/src/native-bridge.ts` and iOS
 * `DocumentScanResultPayload` (PA-349). Base64 payloads are raw (no `data:` prefix)
 * so `apps/web/src/agent/document-scanner.ts` decodes via `atob` under `APP_CSP`.
 */
@Serializable
data class DocumentScanResultPayload(
    val requestId: String,
    val status: String,
    val reason: DocumentScanCancelReason? = null,
    val outputFormat: DocumentScanOutputFormat? = null,
    val mimeType: String? = null,
    val pdfBase64: String? = null,
    val pages: List<DocumentScanJPEGPage>? = null,
    val pageCount: Int? = null,
    val scannedPageCount: Int? = null,
    val truncated: Boolean? = null,
    val byteLength: Int? = null,
    val createdAt: String? = null,
) {
    /** Encodes JSON safely for inline JS evaluation (escapes `<`, `>`, `&`, U+2028, U+2029). */
    fun toSafeJavaScriptJson(): String {
        val raw = wireJson.encodeToString(this)
        return raw
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }

    companion object {
        @OptIn(ExperimentalSerializationApi::class)
        private val wireJson = Json {
            encodeDefaults = true
            explicitNulls = false
        }

        fun cancelled(
            requestId: String,
            reason: DocumentScanCancelReason,
        ): DocumentScanResultPayload = DocumentScanResultPayload(
            requestId = requestId,
            status = "cancelled",
            reason = reason,
        )

        fun donePdf(
            requestId: String,
            pdfBase64: String,
            byteLength: Int,
            pageCount: Int,
            scannedPageCount: Int,
            truncated: Boolean,
            createdAt: String,
        ): DocumentScanResultPayload = DocumentScanResultPayload(
            requestId = requestId,
            status = "done",
            reason = null,
            outputFormat = DocumentScanOutputFormat.PDF,
            mimeType = DocumentScanLimits.PDF_MIME_TYPE,
            pdfBase64 = pdfBase64,
            pages = null,
            pageCount = pageCount,
            scannedPageCount = scannedPageCount,
            truncated = truncated,
            byteLength = byteLength,
            createdAt = createdAt,
        )

        fun doneJpeg(
            requestId: String,
            pages: List<DocumentScanJPEGPage>,
            byteLength: Int,
            scannedPageCount: Int,
            truncated: Boolean,
            createdAt: String,
        ): DocumentScanResultPayload = DocumentScanResultPayload(
            requestId = requestId,
            status = "done",
            reason = null,
            outputFormat = DocumentScanOutputFormat.JPEG,
            mimeType = DocumentScanLimits.JPEG_MIME_TYPE,
            pdfBase64 = null,
            pages = pages,
            pageCount = pages.size,
            scannedPageCount = scannedPageCount,
            truncated = truncated,
            byteLength = byteLength,
            createdAt = createdAt,
        )
    }
}

/** Aspect-ratio-preserving bounded pixel dimensions for a scanned page. */
data class DocumentScanPixelSize(
    val widthPx: Int,
    val heightPx: Int,
)

/** Page truncation calculation when scanned page count exceeds `maxPages`. */
data class DocumentScanPageBudget(
    val exportedPages: Int,
    val truncated: Boolean,
)

/**
 * Pure JVM policy & validation helpers for ML Kit Document Scanner requests, MIME/magic-byte
 * checks, bounding calculations, launch gating, and safe temporary cache path containment.
 */
object DocumentScannerPolicy {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "requestId",
        "outputFormat",
        "maxPages",
    )

    private val PDF_MAGIC = byteArrayOf(0x25, 0x50, 0x44, 0x46, 0x2D) // %PDF-
    private val JPEG_MAGIC = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte())

    fun isValidRequestId(value: String): Boolean {
        if (value.isEmpty() || value.toByteArray(Charsets.UTF_8).size > DocumentScanLimits.MAX_REQUEST_ID_LENGTH) {
            return false
        }
        return value.all { ch ->
            (ch in 'A'..'Z') ||
                (ch in 'a'..'z') ||
                (ch in '0'..'9') ||
                ch == '_' || ch == '.' || ch == ':' || ch == '-'
        }
    }

    fun normalizeMaxPages(raw: Int?): Int {
        if (raw == null) return DocumentScanLimits.DEFAULT_MAX_PAGES
        if (raw !in DocumentScanLimits.MIN_PAGES..DocumentScanLimits.MAX_PAGES) {
            throw BridgeMessageError.InvalidField("maxPages")
        }
        return raw
    }

    fun decodeRequest(obj: JsonObject): DocumentScanRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val requestId = obj.stringField("requestId")
            ?.takeIf { isValidRequestId(it) }
            ?: throw BridgeMessageError.InvalidField("requestId")

        val outputFormat = if ("outputFormat" in obj) {
            val rawFormat = obj.stringField("outputFormat")
                ?: throw BridgeMessageError.InvalidField("outputFormat")
            DocumentScanOutputFormat.fromWire(rawFormat)
                ?: throw BridgeMessageError.InvalidField("outputFormat")
        } else {
            DocumentScanOutputFormat.PDF
        }

        val maxPages = if ("maxPages" in obj) {
            val rawMaxPages = obj.strictIntField("maxPages")
                ?: throw BridgeMessageError.InvalidField("maxPages")
            normalizeMaxPages(rawMaxPages)
        } else {
            DocumentScanLimits.DEFAULT_MAX_PAGES
        }

        return DocumentScanRequest(
            requestId = requestId,
            outputFormat = outputFormat,
            maxPages = maxPages,
        )
    }

    /**
     * Computes bounded pixel dimensions preserving aspect ratio so high-resolution camera
     * captures stay within [maxDimension] on their longest edge.
     */
    fun boundedPixelSize(
        widthPx: Double,
        heightPx: Double,
        maxDimension: Int = DocumentScanLimits.MAX_PAGE_PIXEL_DIMENSION,
    ): DocumentScanPixelSize? {
        if (!widthPx.isFinite() || !heightPx.isFinite() || widthPx <= 0.0 || heightPx <= 0.0 || maxDimension <= 0) {
            return null
        }
        val longest = max(widthPx, heightPx)
        val scale = if (longest > maxDimension.toDouble()) maxDimension.toDouble() / longest else 1.0
        val targetW = max(1, min(maxDimension, (widthPx * scale).roundToInt()))
        val targetH = max(1, min(maxDimension, (heightPx * scale).roundToInt()))
        return DocumentScanPixelSize(widthPx = targetW, heightPx = targetH)
    }

    fun computePageBudget(scannedPageCount: Int, requestedMaxPages: Int): DocumentScanPageBudget {
        val safeScanned = max(0, scannedPageCount)
        val safeCap = requestedMaxPages.coerceIn(DocumentScanLimits.MIN_PAGES, DocumentScanLimits.MAX_PAGES)
        val exported = min(safeScanned, safeCap)
        return DocumentScanPageBudget(
            exportedPages = exported,
            truncated = safeScanned > exported,
        )
    }

    fun hasPdfMagicBytes(bytes: ByteArray): Boolean {
        if (bytes.size < PDF_MAGIC.size) return false
        for (i in PDF_MAGIC.indices) {
            if (bytes[i] != PDF_MAGIC[i]) return false
        }
        return true
    }

    fun hasJpegMagicBytes(bytes: ByteArray): Boolean {
        if (bytes.size < JPEG_MAGIC.size) return false
        for (i in JPEG_MAGIC.indices) {
            if (bytes[i] != JPEG_MAGIC[i]) return false
        }
        return true
    }

    fun isWithinRawByteCap(
        byteLength: Long,
        maxTotalBytes: Int = DocumentScanLimits.MAX_TOTAL_BYTES,
    ): Boolean = byteLength in 1L..maxTotalBytes.toLong()

    fun isValidPdfPayload(
        bytes: ByteArray,
        maxTotalBytes: Int = DocumentScanLimits.MAX_TOTAL_BYTES,
    ): Boolean = isWithinRawByteCap(bytes.size.toLong(), maxTotalBytes) && hasPdfMagicBytes(bytes)

    fun isValidJpegPayload(
        bytes: ByteArray,
        maxTotalBytes: Int = DocumentScanLimits.MAX_TOTAL_BYTES,
    ): Boolean = isWithinRawByteCap(bytes.size.toLong(), maxTotalBytes) && hasJpegMagicBytes(bytes)

    fun isAllowedMimeType(
        mimeType: String?,
        expectedFormat: DocumentScanOutputFormat,
    ): Boolean {
        val normalized = mimeType?.substringBefore(';')?.trim()?.lowercase() ?: return false
        return when (expectedFormat) {
            DocumentScanOutputFormat.PDF -> normalized == DocumentScanLimits.PDF_MIME_TYPE
            DocumentScanOutputFormat.JPEG -> normalized == DocumentScanLimits.JPEG_MIME_TYPE
        }
    }

    /**
     * Evaluates whether a scan request may launch right now.
     * Returns `null` when allowed, or the exact cancellation reason when refused.
     */
    fun evaluateLaunchGate(
        isLocked: Boolean,
        isBusy: Boolean,
        isPlayServicesAvailable: Boolean,
    ): DocumentScanCancelReason? = when {
        !AppLockPolicy.allows(AppLockGatedEvent.MEDIA_CAPTURE, isLocked = isLocked) ->
            DocumentScanCancelReason.LOCKED
        isBusy -> DocumentScanCancelReason.BUSY
        !isPlayServicesAvailable -> DocumentScanCancelReason.UNAVAILABLE
        else -> null
    }

    /**
     * Verifies that a temporary scanner cache file lies strictly inside the app's cache
     * directory before deleting it (containment via canonical path + path separator,
     * never a bare string prefix).
     */
    fun isContainedInCacheDir(candidateFile: File, appCacheDir: File): Boolean {
        val cachePath = try {
            appCacheDir.canonicalFile.toPath()
        } catch (_: Exception) {
            return false
        }
        val candidatePath = try {
            candidateFile.canonicalFile.toPath()
        } catch (_: Exception) {
            return false
        }
        return candidatePath != cachePath && candidatePath.startsWith(cachePath)
    }

    fun formatIso8601(epochMs: Long): String = NativeInkNormalizer.formatIso8601(epochMs)

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }

    private fun JsonObject.strictIntField(key: String): Int? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (el.isString) return null
        val d = el.doubleOrNull ?: return null
        if (!d.isFinite() || d != d.toInt().toDouble()) return null
        return d.toInt()
    }
}
