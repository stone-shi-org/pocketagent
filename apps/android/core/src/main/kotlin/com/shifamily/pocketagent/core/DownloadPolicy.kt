package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.URLDecoder
import java.util.Base64

/**
 * Sanitizes HTTP download filenames (`Content-Disposition` or URL path) so they stay strictly
 * single-segment, printable, bounded, and safe for Android SAF `CreateDocument` and
 * `MediaStore.Downloads`.
 */
object FilenameSanitizer {
    const val MAX_FILENAME_LENGTH: Int = 200

    private val unsafeCharsRegex = Regex("""[\u0000-\u001f\u007f-\u009f\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069<>:"|?*]""")
    private val validExtensionRegex = Regex("^[A-Za-z0-9]{1,16}$")
    private val rfc5987FilenameRegex = Regex("""(?i)filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;\r\n]+)""")
    private val quotedFilenameRegex = Regex("""(?i)(?:^|;)\s*filename\s*=\s*"([^"\r\n]+)"""")
    private val unquotedFilenameRegex = Regex("""(?i)(?:^|;)\s*filename\s*=\s*([^;\r\n"']+)""")

    fun sanitize(suggested: String?, fallback: String = "download"): String {
        if (suggested.isNullOrBlank()) return fallback
        val normalizedSlashes = suggested.replace('\\', '/')
        val lastSegment = normalizedSlashes.substringAfterLast('/')
        val stripped = unsafeCharsRegex.replace(lastSegment, "")
            .trim()
            .trimStart('.')
            .trimEnd('.')
            .trim()
        if (stripped.isEmpty() || stripped == "." || stripped == "..") {
            return fallback
        }
        val dotIdx = stripped.lastIndexOf('.')
        val bounded = if (dotIdx > 0 && dotIdx < stripped.length - 1) {
            val ext = stripped.substring(dotIdx)
            val extBody = ext.drop(1)
            if (validExtensionRegex.matches(extBody)) {
                val maxStem = maxOf(1, MAX_FILENAME_LENGTH - ext.length)
                val stem = truncateSafeCodePoints(stripped.substring(0, dotIdx), maxStem).trim().ifEmpty { fallback }
                "$stem$ext"
            } else {
                truncateSafeCodePoints(stripped, MAX_FILENAME_LENGTH).trim()
            }
        } else {
            truncateSafeCodePoints(stripped, MAX_FILENAME_LENGTH).trim()
        }
        return if (bounded.isEmpty() || bounded == "." || bounded == "..") fallback else bounded
    }

    /** Parses RFC 5987 `filename*=` or standard `filename=` from a `Content-Disposition` header. */
    fun extractFromContentDisposition(contentDisposition: String?): String? {
        if (contentDisposition.isNullOrBlank()) return null

        val rfc5987 = rfc5987FilenameRegex.find(contentDisposition)?.groupValues?.getOrNull(1)?.trim()
        if (!rfc5987.isNullOrEmpty()) {
            val decoded = decodePercentEncoded(rfc5987)
            val clean = sanitize(decoded, fallback = "")
            if (clean.isNotEmpty()) return clean
        }

        val quoted = quotedFilenameRegex.find(contentDisposition)?.groupValues?.getOrNull(1)
        if (!quoted.isNullOrBlank()) {
            val clean = sanitize(quoted, fallback = "")
            if (clean.isNotEmpty()) return clean
        }

        val unquoted = unquotedFilenameRegex.find(contentDisposition)?.groupValues?.getOrNull(1)
        if (!unquoted.isNullOrBlank()) {
            val clean = sanitize(unquoted, fallback = "")
            if (clean.isNotEmpty()) return clean
        }

        return null
    }

    /** Determines a safe filename from `Content-Disposition`, URL path, and optional MIME type. */
    fun inferFilename(
        urlString: String,
        contentDisposition: String? = null,
        mimeType: String? = null,
    ): String {
        extractFromContentDisposition(contentDisposition)?.let { return it }

        val pathSegment = try {
            val rawPath = URI(urlString).rawPath.orEmpty()
            val last = rawPath.substringAfterLast('/')
            if (last.isNotEmpty()) decodePercentEncoded(last) else null
        } catch (_: Exception) {
            null
        }
        val fromPath = pathSegment?.let { sanitize(it, fallback = "") }.orEmpty()
        if (fromPath.isNotEmpty()) return fromPath

        val ext = extensionForMimeType(mimeType)
        return if (ext != null) "download.$ext" else "download"
    }

    /**
     * Determines a safe filename for in-page `blob:` or `data:` exports where the URL path is
     * opaque (a UUID or inline payload). Prefers an explicit `<a download="...">` filename, then
     * `Content-Disposition`, then a MIME-derived fallback.
     */
    fun inferFilenameForInPageDownload(
        suggestedFilename: String? = null,
        contentDisposition: String? = null,
        mimeType: String? = null,
    ): String {
        val fromSuggested = suggestedFilename?.let { sanitize(it, fallback = "") }.orEmpty()
        if (fromSuggested.isNotEmpty()) return fromSuggested

        extractFromContentDisposition(contentDisposition)?.let { return it }

        val ext = extensionForMimeType(mimeType)
        return if (ext != null) "download.$ext" else "download"
    }

    fun normalizeMimeType(raw: String?): String {
        val base = raw?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        return if (base.matches(Regex("^[a-z0-9.+-]+/[a-z0-9.+-]+$"))) {
            base
        } else {
            "application/octet-stream"
        }
    }

    private fun extensionForMimeType(mimeType: String?): String? = when (normalizeMimeType(mimeType)) {
        "application/pdf" -> "pdf"
        "application/json", "application/x-ndjson" -> "json"
        "text/markdown" -> "md"
        "text/plain" -> "txt"
        "text/csv" -> "csv"
        "text/html" -> "html"
        "image/png" -> "png"
        "image/jpeg" -> "jpg"
        "image/webp" -> "webp"
        "image/svg+xml" -> "svg"
        "application/zip" -> "zip"
        else -> null
    }

    private fun decodePercentEncoded(raw: String): String = try {
        URLDecoder.decode(raw.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        raw
    }

    private fun truncateSafeCodePoints(value: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0) return ""
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < value.length && count < maxCodePoints) {
            val cp = value.codePointAt(i)
            val step = Character.charCount(cp)
            if (Character.isValidCodePoint(cp) && cp !in 0xD800..0xDFFF) {
                sb.appendCodePoint(cp)
                count += 1
            }
            i += step
        }
        return sb.toString()
    }
}

/** Classification of a WebView-initiated download request before attaching session cookies or fetching in-page. */
sealed class DownloadValidationResult {
    data class AllowedSameOrigin(val urlString: String, val origin: Origin) : DownloadValidationResult()
    data class AllowedSameOriginBlob(val blobUrl: String, val origin: Origin) : DownloadValidationResult()
    data class AllowedDataUrl(val dataUrl: String) : DownloadValidationResult()
    data class CrossOriginBlocked(val urlString: String) : DownloadValidationResult()
    data object OffOriginPageDenied : DownloadValidationResult()
    data object LockedDenied : DownloadValidationResult()
    data object InvalidUrl : DownloadValidationResult()
}

/**
 * Pure JVM validator ensuring:
 * - Authenticated `http(s)` downloads ONLY attach session cookies to requests matching the
 *   active server's exact [OriginGuard].
 * - In-page `blob:` downloads require BOTH the blob's embedded origin AND the active main-frame
 *   [pageUrl] to satisfy [OriginGuard] (rejecting opaque `blob:null/...` and cross-origin blobs).
 * - In-page `data:` downloads require a valid comma-delimited payload AND the active main-frame
 *   [pageUrl] to satisfy [OriginGuard].
 * - Every download is strictly denied while App Lock is active.
 */
object DownloadRequestValidator {
    const val MAX_REDIRECTS: Int = 5
    const val MAX_DOWNLOAD_BYTES: Long = 256L * 1024L * 1024L
    const val MAX_IN_PAGE_DOWNLOAD_BYTES: Long = 25L * 1024L * 1024L

    fun validate(
        urlString: String?,
        originGuard: OriginGuard?,
        isLocked: Boolean,
        pageUrl: String? = null,
    ): DownloadValidationResult {
        if (!AppLockPolicy.allows(AppLockGatedEvent.DOWNLOAD, isLocked = isLocked)) {
            return DownloadValidationResult.LockedDenied
        }
        val trimmed = urlString?.trim() ?: return DownloadValidationResult.InvalidUrl
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
            return DownloadValidationResult.InvalidUrl
        }

        if (trimmed.startsWith("blob:", ignoreCase = true)) {
            if (originGuard == null || pageUrl == null || !originGuard.isAllowed(pageUrl, isMainFrame = true)) {
                return DownloadValidationResult.OffOriginPageDenied
            }
            val innerUrl = trimmed.substring(5)
            val blobOrigin = Origin.fromUrlString(innerUrl) ?: return DownloadValidationResult.InvalidUrl
            return if (originGuard.isAllowed(blobOrigin, isMainFrame = true)) {
                DownloadValidationResult.AllowedSameOriginBlob(blobUrl = trimmed, origin = blobOrigin)
            } else {
                DownloadValidationResult.OffOriginPageDenied
            }
        }

        if (trimmed.startsWith("data:", ignoreCase = true)) {
            if (originGuard == null || pageUrl == null || !originGuard.isAllowed(pageUrl, isMainFrame = true)) {
                return DownloadValidationResult.OffOriginPageDenied
            }
            if (trimmed.indexOf(',') < 5) {
                return DownloadValidationResult.InvalidUrl
            }
            return DownloadValidationResult.AllowedDataUrl(dataUrl = trimmed)
        }

        val origin = Origin.fromUrlString(trimmed) ?: return DownloadValidationResult.InvalidUrl
        if (originGuard == null) {
            return DownloadValidationResult.CrossOriginBlocked(trimmed)
        }
        return if (originGuard.isAllowed(origin, isMainFrame = true)) {
            DownloadValidationResult.AllowedSameOrigin(urlString = trimmed, origin = origin)
        } else {
            DownloadValidationResult.CrossOriginBlocked(trimmed)
        }
    }
}

/** Result of decoding a bounded RFC 2397 `data:` URL in pure JVM code. */
sealed class DataUrlDecodeResult {
    data class Success(val bytes: ByteArray, val mimeType: String) : DataUrlDecodeResult()
    data class TooLarge(val maxBytes: Long) : DataUrlDecodeResult()
    data object Malformed : DataUrlDecodeResult()
}

/**
 * Pure JVM bounded decoder for RFC 2397 `data:[<mediatype>][;base64],<data>` download URLs.
 *
 * Enforces [maxBytes] BEFORE allocating huge buffers for base64 inputs and incrementally while
 * decoding percent-encoded inputs. Preserves literal `+` (RFC 2397 is not form-urlencoded).
 */
object DataUrlDecoder {
    fun decode(
        dataUrl: String,
        maxBytes: Long = DownloadRequestValidator.MAX_IN_PAGE_DOWNLOAD_BYTES,
    ): DataUrlDecodeResult {
        if (maxBytes < 0L) return DataUrlDecodeResult.Malformed
        val trimmed = dataUrl.trim()
        if (!trimmed.startsWith("data:", ignoreCase = true)) {
            return DataUrlDecodeResult.Malformed
        }
        val commaIndex = trimmed.indexOf(',')
        if (commaIndex < 5) {
            return DataUrlDecodeResult.Malformed
        }
        val meta = trimmed.substring(5, commaIndex)
        val payload = trimmed.substring(commaIndex + 1)

        val parts = if (meta.isEmpty()) emptyList() else meta.split(';')
        val isBase64 = parts.isNotEmpty() && parts.last().trim().equals("base64", ignoreCase = true)
        val mediaTypeParts = if (isBase64) parts.dropLast(1) else parts
        val rawMime = mediaTypeParts.firstOrNull()?.trim().orEmpty()
        val mimeType = when {
            rawMime.isEmpty() -> "text/plain"
            rawMime.contains('=') -> "text/plain"
            else -> FilenameSanitizer.normalizeMimeType(rawMime)
        }

        if (isBase64) {
            val cleaned = StringBuilder(payload.length)
            for (ch in payload) {
                when (ch) {
                    ' ', '\t', '\r', '\n' -> Unit
                    else -> cleaned.append(ch)
                }
            }
            val b64 = cleaned.toString()
            if (b64.isEmpty()) {
                return DataUrlDecodeResult.Success(ByteArray(0), mimeType)
            }
            val padding = when {
                b64.endsWith("==") -> 2
                b64.endsWith("=") -> 1
                else -> 0
            }
            val estimatedBytes = ((b64.length.toLong() + 3L) / 4L) * 3L - padding
            if (estimatedBytes > maxBytes) {
                return DataUrlDecodeResult.TooLarge(maxBytes)
            }
            val decoded = try {
                Base64.getDecoder().decode(b64)
            } catch (_: IllegalArgumentException) {
                return DataUrlDecodeResult.Malformed
            }
            if (decoded.size.toLong() > maxBytes) {
                return DataUrlDecodeResult.TooLarge(maxBytes)
            }
            return DataUrlDecodeResult.Success(decoded, mimeType)
        }

        val out = ByteArrayOutputStream(minOf(payload.length, 4096))
        var i = 0
        while (i < payload.length) {
            val ch = payload[i]
            if (ch == '%') {
                if (i + 2 >= payload.length) return DataUrlDecodeResult.Malformed
                val hi = Character.digit(payload[i + 1], 16)
                val lo = Character.digit(payload[i + 2], 16)
                if (hi < 0 || lo < 0) return DataUrlDecodeResult.Malformed
                if (out.size().toLong() + 1L > maxBytes) {
                    return DataUrlDecodeResult.TooLarge(maxBytes)
                }
                out.write((hi shl 4) or lo)
                i += 3
            } else {
                val cp = payload.codePointAt(i)
                val charCount = Character.charCount(cp)
                val utf8 = String(Character.toChars(cp)).toByteArray(Charsets.UTF_8)
                if (out.size().toLong() + utf8.size.toLong() > maxBytes) {
                    return DataUrlDecodeResult.TooLarge(maxBytes)
                }
                out.write(utf8)
                i += charCount
            }
        }
        return DataUrlDecodeResult.Success(out.toByteArray(), mimeType)
    }
}

/** Failure classifications for in-page `blob:` / `data:` downloads. */
enum class InPageDownloadFailureReason {
    OFF_ORIGIN,
    INVALID_URL,
    TOO_LARGE,
    FETCH_FAILED,
    MALFORMED,
    TIMEOUT,
}

/**
 * Secret-free, user-visible error messages for download validation and in-page export failures.
 * Never echoes raw URLs, query parameters, cookies, or file contents.
 */
object DownloadFailureMessages {
    fun messageFor(reason: InPageDownloadFailureReason, maxBytes: Long = DownloadRequestValidator.MAX_IN_PAGE_DOWNLOAD_BYTES): String {
        val maxMb = maxOf(1L, maxBytes / (1024L * 1024L))
        return when (reason) {
            InPageDownloadFailureReason.OFF_ORIGIN -> "Blocked download from an untrusted origin."
            InPageDownloadFailureReason.INVALID_URL -> "Unable to download this link."
            InPageDownloadFailureReason.TOO_LARGE -> "Export exceeds the $maxMb MB download limit."
            InPageDownloadFailureReason.FETCH_FAILED -> "Could not read exported file from page."
            InPageDownloadFailureReason.MALFORMED -> "Could not decode exported file."
            InPageDownloadFailureReason.TIMEOUT -> "Timed out preparing exported file."
        }
    }
}

/** Step output from [BlobTransferAssembler.acceptMessage]. */
sealed class BlobTransferStep {
    data object Ignored : BlobTransferStep()
    data class Started(val filename: String, val mimeType: String, val totalBytes: Long) : BlobTransferStep()
    data object Continue : BlobTransferStep()
    data class Completed(val bytes: ByteArray, val filename: String, val mimeType: String) : BlobTransferStep()
    data class Failed(val reason: InPageDownloadFailureReason) : BlobTransferStep()
}

/**
 * Pure JVM stateful assembler for chunked in-page `blob:` export messages received over
 * the origin-scoped Android WebMessage channel.
 *
 * Security invariants:
 * - Ignores any message whose `requestId` does not match [expectedRequestId].
 * - Requires strict `start` -> sequential `chunk(0..n-1)` -> `end` framing.
 * - Enforces [maxBytes] on BOTH declared `totalBytes` and cumulative decoded bytes.
 * - Verifies exact byte length on `end` so truncated payloads never save silently.
 */
class BlobTransferAssembler(
    val expectedRequestId: String,
    val maxBytes: Long = DownloadRequestValidator.MAX_IN_PAGE_DOWNLOAD_BYTES,
    private val fallbackContentDisposition: String? = null,
    private val fallbackMimeType: String? = null,
) {
    private var started: Boolean = false
    private var finished: Boolean = false
    private var declaredTotalBytes: Long = -1L
    private var expectedChunkIndex: Int = 0
    private var resolvedFilename: String = "download"
    private var resolvedMimeType: String = "application/octet-stream"
    private var writtenBytes: Long = 0L
    private val buffer = ByteArrayOutputStream()

    fun acceptMessage(rawJson: String?): BlobTransferStep {
        if (finished || rawJson.isNullOrBlank()) return BlobTransferStep.Ignored
        val obj = try {
            Json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return BlobTransferStep.Ignored

        val requestId = obj.stringField("requestId")
        if (requestId != expectedRequestId) {
            return BlobTransferStep.Ignored
        }

        return when (obj.stringField("type")) {
            "error" -> {
                finished = true
                val reason = when (obj.stringField("reason")) {
                    "too_large" -> InPageDownloadFailureReason.TOO_LARGE
                    "malformed" -> InPageDownloadFailureReason.MALFORMED
                    else -> InPageDownloadFailureReason.FETCH_FAILED
                }
                BlobTransferStep.Failed(reason)
            }

            "start" -> {
                if (started) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                val totalBytes = obj.longField("totalBytes")
                if (totalBytes == null || totalBytes < 0L) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                if (totalBytes > maxBytes) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE)
                }
                val rawMime = obj.stringField("mimeType")?.takeIf { it.isNotBlank() } ?: fallbackMimeType
                resolvedMimeType = FilenameSanitizer.normalizeMimeType(rawMime)
                resolvedFilename = FilenameSanitizer.inferFilenameForInPageDownload(
                    suggestedFilename = obj.stringField("filename"),
                    contentDisposition = fallbackContentDisposition,
                    mimeType = resolvedMimeType,
                )
                declaredTotalBytes = totalBytes
                started = true
                BlobTransferStep.Started(
                    filename = resolvedFilename,
                    mimeType = resolvedMimeType,
                    totalBytes = totalBytes,
                )
            }

            "chunk" -> {
                if (!started) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                val index = obj.intField("index")
                val dataBase64 = obj.stringField("dataBase64")
                if (index == null || index != expectedChunkIndex || dataBase64 == null) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                val estimatedChunkBytes = ((dataBase64.length.toLong() + 3L) / 4L) * 3L
                if (writtenBytes + estimatedChunkBytes > maxBytes + 3L) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE)
                }
                val chunkBytes = try {
                    Base64.getDecoder().decode(dataBase64)
                } catch (_: IllegalArgumentException) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                if (writtenBytes + chunkBytes.size.toLong() > maxBytes) {
                    finished = true
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.TOO_LARGE)
                }
                buffer.write(chunkBytes)
                writtenBytes += chunkBytes.size.toLong()
                expectedChunkIndex += 1
                BlobTransferStep.Continue
            }

            "end" -> {
                finished = true
                if (!started || writtenBytes != declaredTotalBytes) {
                    return BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
                }
                BlobTransferStep.Completed(
                    bytes = buffer.toByteArray(),
                    filename = resolvedFilename,
                    mimeType = resolvedMimeType,
                )
            }

            else -> {
                finished = true
                BlobTransferStep.Failed(InPageDownloadFailureReason.MALFORMED)
            }
        }
    }

    private fun JsonObject.stringField(key: String): String? {
        val prim = this[key] as? JsonPrimitive ?: return null
        return if (prim.isString) prim.content else null
    }

    private fun JsonObject.longField(key: String): Long? =
        (this[key] as? JsonPrimitive)?.longOrNull

    private fun JsonObject.intField(key: String): Int? =
        (this[key] as? JsonPrimitive)?.intOrNull
}
