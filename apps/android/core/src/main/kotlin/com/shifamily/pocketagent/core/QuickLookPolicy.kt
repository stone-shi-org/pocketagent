package com.shifamily.pocketagent.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import kotlin.math.max

/** Hard safety caps for PA-378 native Artifact Viewer download and Jetpack Ink Markup return. */
object QuickLookLimits {
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MAX_URL_LENGTH: Int = 4096
    const val MAX_FILENAME_LENGTH: Int = 200

    /** Matches server `MAX_ATTACHMENT_BYTES` (20 MiB) for authenticated preview download. */
    const val MAX_DOWNLOAD_BYTES: Int = 20 * 1024 * 1024

    /** Matches `DocumentScanLimits.MAX_TOTAL_BYTES` (12 MiB raw bytes) for in-memory base64 return. */
    const val MAX_ANNOTATED_RETURN_BYTES: Int = 12 * 1024 * 1024

    const val TEMP_DIRECTORY_NAME: String = "PocketAgentQuickLook"
    const val ORPHAN_AGE_MS: Long = 3_600_000L
}

/** Closed allowlist of MIME types permitted for native artifact previews and Jetpack Ink markup. */
object QuickLookMimeAllowlist {
    val MARKUP_SUPPORTED_MIME_TYPES: Set<String> = setOf(
        "application/pdf",
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/heic",
        "image/heif",
    )

    val IMAGE_MIME_TYPES: Set<String> = setOf(
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/tiff",
        "image/bmp",
    )

    val TEXT_MIME_TYPES: Set<String> = setOf(
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
    )

    val OFFICE_MIME_TYPES: Set<String> = setOf(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )

    val ALLOWED_MIME_TYPES: Set<String> = MARKUP_SUPPORTED_MIME_TYPES +
        IMAGE_MIME_TYPES +
        TEXT_MIME_TYPES +
        OFFICE_MIME_TYPES

    fun normalize(raw: String?): String? {
        if (raw == null) return null
        val base = raw.substringBefore(';').trim().lowercase(Locale.US)
        return if (base.isNotEmpty() && base in ALLOWED_MIME_TYPES) base else null
    }

    fun supportsMarkup(mimeType: String?): Boolean {
        val normalized = normalize(mimeType) ?: return false
        return normalized in MARKUP_SUPPORTED_MIME_TYPES
    }

    fun isPdf(mimeType: String?): Boolean = normalize(mimeType) == "application/pdf"

    fun isImage(mimeType: String?): Boolean {
        val normalized = normalize(mimeType) ?: return false
        return normalized in IMAGE_MIME_TYPES
    }

    fun isText(mimeType: String?): Boolean {
        val normalized = normalize(mimeType) ?: return false
        return normalized in TEXT_MIME_TYPES
    }

    fun preferredExtension(mimeType: String): String = when (mimeType.lowercase(Locale.US)) {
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
        "text/markdown" -> "md"
        "text/csv" -> "csv"
        "application/json" -> "json"
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" -> "docx"
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" -> "xlsx"
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> "pptx"
        else -> "bin"
    }

    /**
     * Output MIME type produced by Jetpack Ink markup export, guaranteed compatible with
     * `apps/web/src/agent/quick-look.ts` (`quickLookResultToFile` magic-byte verification).
     */
    fun annotatedOutputMimeType(originalMimeType: String): String = when (normalize(originalMimeType)) {
        "application/pdf" -> "application/pdf"
        "image/jpeg" -> "image/jpeg"
        else -> "image/png"
    }
}

/** Validated `openQuickLook` bridge request payload. */
data class QuickLookRequest(
    val requestId: String,
    val url: String,
    val filename: String,
    val mimeType: String,
    val allowMarkup: Boolean = false,
) {
    /** Markup is enabled strictly when both requested and supported by the validated MIME type. */
    val effectiveAllowMarkup: Boolean
        get() = allowMarkup && QuickLookMimeAllowlist.supportsMarkup(mimeType)
}

/** Reason a native artifact preview ended without returning annotated markup bytes. */
enum class QuickLookCancelReason(val wireValue: String) {
    USER("user"),
    UNMODIFIED("unmodified"),
    UNAVAILABLE("unavailable"),
    BUSY("busy"),
    DISMISSED("dismissed"),
    LOCKED("locked"),
    TOO_LARGE("too_large"),
    FETCH_FAILED("fetch_failed"),
    UNAUTHORIZED_ORIGIN("unauthorized_origin"),
    FAILED("failed");

    companion object {
        fun fromWire(value: String?): QuickLookCancelReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-quicklook-result')`. */
data class QuickLookResultPayload(
    val requestId: String,
    val status: String,
    val annotated: Boolean,
    val reason: QuickLookCancelReason? = null,
    val filename: String? = null,
    val mimeType: String? = null,
    val dataBase64: String? = null,
    val byteLength: Int? = null,
    val createdAt: String? = null,
) {
    fun toSafeJavaScriptJson(): String {
        val raw = Json.encodeToString(
            buildJsonObject {
                put("requestId", requestId)
                put("status", status)
                put("annotated", annotated)
                if (reason != null) put("reason", reason.wireValue)
                if (filename != null) put("filename", filename)
                if (mimeType != null) put("mimeType", mimeType)
                if (dataBase64 != null) put("dataBase64", dataBase64)
                if (byteLength != null) put("byteLength", byteLength)
                if (createdAt != null) put("createdAt", createdAt)
            },
        )
        return raw
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }

    companion object {
        fun cancelled(requestId: String, reason: QuickLookCancelReason): QuickLookResultPayload =
            QuickLookResultPayload(
                requestId = requestId,
                status = "cancelled",
                annotated = false,
                reason = reason,
            )

        fun doneAnnotated(
            requestId: String,
            filename: String,
            mimeType: String,
            dataBase64: String,
            byteLength: Int,
            createdAt: String,
        ): QuickLookResultPayload = QuickLookResultPayload(
            requestId = requestId,
            status = "done",
            annotated = true,
            reason = null,
            filename = filename,
            mimeType = mimeType,
            dataBase64 = dataBase64,
            byteLength = byteLength,
            createdAt = createdAt,
        )
    }
}

/** Strict allowlist validator, URL origin guard, filename sanitizer, and cap checker for `openQuickLook`. */
object QuickLookRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "requestId",
        "url",
        "filename",
        "mimeType",
        "allowMarkup",
    )

    private val requestIdRegex = Regex("^[A-Za-z0-9_.:-]{1,${QuickLookLimits.MAX_REQUEST_ID_LENGTH}}$")
    private val validExtRegex = Regex("^[a-z0-9]{1,16}$")

    private val pdfSignature = byteArrayOf(0x25, 0x50, 0x44, 0x46, 0x2D) // %PDF-
    private val pngSignature = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47) // \x89PNG
    private val jpegSignature = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte())

    fun isValidRequestId(value: String): Boolean = requestIdRegex.matches(value)

    @Throws(BridgeMessageError::class)
    fun decode(obj: JsonObject, originGuard: OriginGuard?): QuickLookRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val rawRequestId = obj.stringField("requestId")?.trim()
            ?: throw BridgeMessageError.InvalidField("requestId")
        if (!isValidRequestId(rawRequestId)) {
            throw BridgeMessageError.InvalidField("requestId")
        }

        val rawMime = obj.stringField("mimeType")
            ?: throw BridgeMessageError.InvalidField("mimeType")
        val mimeType = QuickLookMimeAllowlist.normalize(rawMime)
            ?: throw BridgeMessageError.InvalidField("mimeType")

        val rawUrl = obj.stringField("url")
            ?: throw BridgeMessageError.InvalidField("url")
        val validatedUrl = validateSameOriginUrl(rawUrl, originGuard)

        val rawFilename = obj.stringField("filename")
            ?: throw BridgeMessageError.InvalidField("filename")
        val safeFilename = sanitizeFilename(rawFilename, mimeType)

        val allowMarkup = when (val rawMarkup = obj["allowMarkup"]) {
            null, is JsonNull -> false
            else -> {
                val prim = rawMarkup as? JsonPrimitive
                if (prim == null || prim.isString) {
                    throw BridgeMessageError.InvalidField("allowMarkup")
                }
                prim.booleanOrNull ?: throw BridgeMessageError.InvalidField("allowMarkup")
            }
        }

        return QuickLookRequest(
            requestId = rawRequestId,
            url = validatedUrl,
            filename = safeFilename,
            mimeType = mimeType,
            allowMarkup = allowMarkup,
        )
    }

    /**
     * Validates that [raw] is strictly a same-origin `http(s)` artifact URL or a safe relative
     * `/...` path on [originGuard]. Rejects cross-origin hosts, scheme downgrades, port mismatches,
     * embedded credentials, path traversal (raw or percent-encoded), protocol-relative URLs,
     * hash-only URLs, backslashes, control characters, and unsafe schemes.
     */
    @Throws(BridgeMessageError::class)
    fun validateSameOriginUrl(raw: String, originGuard: OriginGuard?): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > QuickLookLimits.MAX_URL_LENGTH) {
            throw BridgeMessageError.InvalidField("url")
        }
        if (trimmed.any { it.code < 0x20 || it.code == 0x7F || it == '\\' } ||
            trimmed.startsWith("//") ||
            trimmed.startsWith("#")
        ) {
            throw BridgeMessageError.UnsafeUrl(trimmed)
        }

        if (trimmed.startsWith("/")) {
            if (containsPathTraversalSegment(trimmed)) {
                throw BridgeMessageError.UnsafeUrl(trimmed)
            }
            if (originGuard != null) {
                val candidate = "${originGuard.allowedOrigin.serialized}$trimmed"
                val uri = try {
                    URI(candidate)
                } catch (_: Exception) {
                    throw BridgeMessageError.UnsafeUrl(trimmed)
                }
                if (uri.rawUserInfo != null) {
                    throw BridgeMessageError.UnsafeUrl(trimmed)
                }
                if (!originGuard.isSameOriginNavigation(candidate)) {
                    throw BridgeMessageError.UnauthorizedOrigin
                }
                return candidate
            }
            return trimmed
        }

        val lower = trimmed.lowercase(Locale.US)
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            throw BridgeMessageError.UnsafeUrl(trimmed)
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw BridgeMessageError.UnsafeUrl(trimmed)
        }
        if (uri.rawUserInfo != null || Origin.fromUri(uri) == null) {
            throw BridgeMessageError.UnsafeUrl(trimmed)
        }
        if (containsPathTraversalSegment(uri.rawPath.orEmpty())) {
            throw BridgeMessageError.UnsafeUrl(trimmed)
        }
        if (originGuard == null) {
            throw BridgeMessageError.MissingOriginGuard
        }
        if (!originGuard.isSameOriginNavigation(trimmed)) {
            throw BridgeMessageError.UnauthorizedOrigin
        }
        return trimmed
    }

    /**
     * Produces a strictly bounded single-segment filename using [FilenameSanitizer] with
     * zero path separators, zero control/bidi characters, and an extension matching [mimeType].
     */
    @Throws(BridgeMessageError::class)
    fun sanitizeFilename(raw: String, mimeType: String): String {
        val sanitized = FilenameSanitizer.sanitize(raw, fallback = "")
        if (sanitized.isEmpty() || sanitized == "." || sanitized == "..") {
            throw BridgeMessageError.InvalidField("filename")
        }
        val preferredExt = QuickLookMimeAllowlist.preferredExtension(mimeType)
        val dotIdx = sanitized.lastIndexOf('.')
        val currentExt = if (dotIdx > 0 && dotIdx < sanitized.length - 1) {
            sanitized.substring(dotIdx + 1).lowercase(Locale.US)
        } else {
            ""
        }
        val finalName = if (currentExt.isEmpty() || !validExtRegex.matches(currentExt)) {
            val maxStem = max(1, QuickLookLimits.MAX_FILENAME_LENGTH - preferredExt.length - 1)
            val stem = truncateSafeCodePoints(sanitized, maxStem).trim().ifEmpty { "preview" }
            "$stem.$preferredExt"
        } else {
            val dotExt = ".$currentExt"
            val rawStem = sanitized.substring(0, dotIdx)
            val maxStem = max(1, QuickLookLimits.MAX_FILENAME_LENGTH - dotExt.length)
            val safeStem = truncateSafeCodePoints(rawStem.ifEmpty { "preview" }, maxStem).trim().ifEmpty { "preview" }
            "$safeStem$dotExt"
        }

        if (finalName.isEmpty() || finalName.contains('/') || finalName.contains('\\') || finalName == "." || finalName == "..") {
            throw BridgeMessageError.InvalidField("filename")
        }
        return finalName
    }

    fun annotatedFilename(original: String, mimeType: String): String {
        val outputMime = QuickLookMimeAllowlist.annotatedOutputMimeType(mimeType)
        val preferredExt = QuickLookMimeAllowlist.preferredExtension(outputMime)
        val base = try {
            sanitizeFilename(original, outputMime)
        } catch (_: BridgeMessageError) {
            "preview.$preferredExt"
        }

        val dotIdx = base.lastIndexOf('.')
        val rawStem = if (dotIdx > 0) base.substring(0, dotIdx) else base
        val currentExt = if (dotIdx > 0 && dotIdx < base.length - 1) {
            base.substring(dotIdx + 1).lowercase(Locale.US)
        } else {
            ""
        }
        val effectiveExt = when (outputMime) {
            "application/pdf" -> "pdf"
            "image/jpeg" -> if (currentExt == "jpg" || currentExt == "jpeg") currentExt else "jpg"
            else -> "png"
        }
        val suffix = ".$effectiveExt"
        val stemWithPrefix = if (rawStem.lowercase(Locale.US).startsWith("annotated-")) {
            rawStem
        } else {
            "annotated-${rawStem.ifEmpty { "preview" }}"
        }
        val maxStem = max(1, QuickLookLimits.MAX_FILENAME_LENGTH - suffix.length)
        val boundedStem = truncateSafeCodePoints(stemWithPrefix, maxStem).trim().ifEmpty { "annotated-preview" }
        return "$boundedStem$suffix"
    }

    fun isWithinDownloadCap(byteCount: Long): Boolean =
        byteCount in 0L..QuickLookLimits.MAX_DOWNLOAD_BYTES.toLong()

    fun isWithinDownloadCap(byteCount: Int): Boolean =
        isWithinDownloadCap(byteCount.toLong())

    fun isWithinAnnotatedReturnCap(byteCount: Long): Boolean =
        byteCount in 1L..QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES.toLong()

    fun isWithinAnnotatedReturnCap(byteCount: Int): Boolean =
        isWithinAnnotatedReturnCap(byteCount.toLong())

    fun hasValidAnnotatedSignature(bytes: ByteArray, mimeType: String): Boolean {
        if (!isWithinAnnotatedReturnCap(bytes.size)) return false
        return when (QuickLookMimeAllowlist.normalize(mimeType)) {
            "application/pdf" -> startsWith(bytes, pdfSignature)
            "image/png" -> startsWith(bytes, pngSignature)
            "image/jpeg" -> startsWith(bytes, jpegSignature)
            else -> false
        }
    }

    fun formatIso8601(epochMs: Long = System.currentTimeMillis()): String {
        val formatter = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return formatter.format(Date(epochMs))
    }

    private fun startsWith(bytes: ByteArray, prefix: ByteArray): Boolean {
        if (bytes.size < prefix.size) return false
        for (i in prefix.indices) {
            if (bytes[i] != prefix[i]) return false
        }
        return true
    }

    private fun containsPathTraversalSegment(pathAndQuery: String): Boolean {
        val pathOnly = pathAndQuery.substringBefore('?').substringBefore('#')
        for (seg in pathOnly.split('/')) {
            if (seg.isEmpty()) continue
            if (seg == "..") return true
            val decoded = try {
                URLDecoder.decode(seg.replace("+", "%2B"), Charsets.UTF_8.name())
            } catch (_: Exception) {
                seg
            }
            if (decoded == ".." || decoded.contains('/') || decoded.contains('\\')) {
                return true
            }
        }
        return false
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

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }
}

sealed class QuickLookStagingError(message: String) : IOException(message) {
    data object TooLarge : QuickLookStagingError("Artifact exceeds 20 MiB preview limit.")
    data object UnsafePath : QuickLookStagingError("Refused unsafe preview temp path.")
    data class IoFailure(val detail: String) : QuickLookStagingError("Could not stage preview file: $detail")
}

data class StagedQuickLookFile(
    val previewDir: File,
    val file: File,
)

/**
 * Manages isolated per-preview temporary directories under `<cacheDir>/PocketAgentQuickLook/<uuid>/`
 * so downloaded artifacts are strictly sandboxed, size-capped (20 MiB), and wiped immediately
 * on dismiss, App Lock, or teardown.
 */
class QuickLookTempStaging(
    val baseDirectory: File,
    val maxDownloadBytes: Int = QuickLookLimits.MAX_DOWNLOAD_BYTES,
) {
    private val effectiveMaxBytes: Int = max(1, maxDownloadBytes)

    @Throws(QuickLookStagingError::class)
    fun stage(bytes: ByteArray, filename: String, mimeType: String): StagedQuickLookFile {
        if (bytes.isEmpty() || bytes.size > effectiveMaxBytes) {
            throw QuickLookStagingError.TooLarge
        }
        val safeName = try {
            QuickLookRequestValidator.sanitizeFilename(filename, mimeType)
        } catch (_: BridgeMessageError) {
            throw QuickLookStagingError.UnsafePath
        }

        if (!baseDirectory.exists() && !baseDirectory.mkdirs() && !baseDirectory.isDirectory) {
            throw QuickLookStagingError.IoFailure("unable to create base preview directory")
        }

        val baseCanonical = try {
            baseDirectory.canonicalFile
        } catch (err: Exception) {
            throw QuickLookStagingError.IoFailure(err.message ?: "canonical error")
        }

        val previewDir = File(baseDirectory, UUID.randomUUID().toString().lowercase(Locale.US))
        if (!previewDir.mkdirs() && !previewDir.isDirectory) {
            throw QuickLookStagingError.IoFailure("unable to create preview directory")
        }

        val dirCanonical = try {
            previewDir.canonicalFile
        } catch (err: Exception) {
            previewDir.deleteRecursively()
            throw QuickLookStagingError.IoFailure(err.message ?: "canonical error")
        }
        if (dirCanonical.parentFile != baseCanonical) {
            previewDir.deleteRecursively()
            throw QuickLookStagingError.UnsafePath
        }

        val destFile = File(previewDir, safeName)
        val destCanonical = try {
            destFile.canonicalFile
        } catch (_: Exception) {
            previewDir.deleteRecursively()
            throw QuickLookStagingError.UnsafePath
        }
        if (destCanonical.parentFile != dirCanonical) {
            previewDir.deleteRecursively()
            throw QuickLookStagingError.UnsafePath
        }

        val tmpFile = File(previewDir, ".$safeName.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmpFile.toPath(),
                    destFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(
                    tmpFile.toPath(),
                    destFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        } catch (err: Exception) {
            tmpFile.delete()
            previewDir.deleteRecursively()
            throw QuickLookStagingError.IoFailure(err.message ?: "write failed")
        }

        return StagedQuickLookFile(previewDir = previewDir, file = destFile)
    }

    /** Deletes a single isolated per-preview directory immediately after verifying canonical containment. */
    fun cleanup(previewDir: File) {
        try {
            if (!baseDirectory.exists()) return
            val baseCanonical = baseDirectory.canonicalFile
            val dirCanonical = previewDir.canonicalFile
            if (dirCanonical == baseCanonical || dirCanonical.parentFile != baseCanonical) {
                return
            }
            if (Files.isSymbolicLink(previewDir.toPath())) {
                Files.deleteIfExists(previewDir.toPath())
                return
            }
            previewDir.deleteRecursively()
        } catch (_: Exception) {
        }
    }

    /** Wipes every preview directory under [baseDirectory] (called on App Lock or logout). */
    fun cleanupAll() {
        try {
            val entries = baseDirectory.listFiles() ?: return
            for (entry in entries) {
                cleanup(entry)
            }
        } catch (_: Exception) {
        }
    }

    /** Sweeps stale preview directories left behind if the app was killed while viewing an artifact. */
    fun pruneStaleDirectories(
        nowEpochMs: Long = System.currentTimeMillis(),
        maxAgeMs: Long = QuickLookLimits.ORPHAN_AGE_MS,
    ): Int {
        if (!baseDirectory.exists() || !baseDirectory.isDirectory) return 0
        val entries = baseDirectory.listFiles() ?: return 0
        val grace = max(0L, maxAgeMs)
        var removed = 0
        for (entry in entries) {
            if (grace > 0L && (nowEpochMs - entry.lastModified()) < grace) {
                continue
            }
            val existed = entry.exists()
            cleanup(entry)
            if (existed && !entry.exists()) {
                removed += 1
            }
        }
        return removed
    }
}
