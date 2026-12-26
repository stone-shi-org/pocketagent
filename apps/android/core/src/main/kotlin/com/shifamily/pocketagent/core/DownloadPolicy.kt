package com.shifamily.pocketagent.core

import java.net.URI
import java.net.URLDecoder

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

/** Classification of a WebView-initiated download request before attaching session cookies. */
sealed class DownloadValidationResult {
    data class AllowedSameOrigin(val urlString: String, val origin: Origin) : DownloadValidationResult()
    data class CrossOriginBlocked(val urlString: String) : DownloadValidationResult()
    data object LockedDenied : DownloadValidationResult()
    data object InvalidUrl : DownloadValidationResult()
}

/**
 * Pure JVM validator ensuring authenticated downloads ONLY attach session cookies to
 * `http(s)` requests matching the active server's exact [OriginGuard], and never while
 * App Lock is active.
 */
object DownloadRequestValidator {
    const val MAX_REDIRECTS: Int = 5
    const val MAX_DOWNLOAD_BYTES: Long = 256L * 1024L * 1024L

    fun validate(
        urlString: String?,
        originGuard: OriginGuard?,
        isLocked: Boolean,
    ): DownloadValidationResult {
        if (!AppLockPolicy.allows(AppLockGatedEvent.DOWNLOAD, isLocked = isLocked)) {
            return DownloadValidationResult.LockedDenied
        }
        val trimmed = urlString?.trim() ?: return DownloadValidationResult.InvalidUrl
        if (trimmed.isEmpty() || trimmed.any { it.code < 0x20 || it.code == 0x7f }) {
            return DownloadValidationResult.InvalidUrl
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
