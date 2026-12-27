package com.shifamily.pocketagent.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** Recognition mode requested by the web app when opening ML Kit Live Text camera OCR (`PA-385`). */
enum class LiveTextScanMode(val wireValue: String) {
    TEXT("text"),
    BARCODE("barcode"),
    ALL("all");

    val includesText: Boolean
        get() = this == TEXT || this == ALL

    val includesBarcode: Boolean
        get() = this == BARCODE || this == ALL

    val headerTitle: String
        get() = when (this) {
            TEXT -> "Live Text Scanner"
            BARCODE -> "Barcode & QR Scanner"
            ALL -> "Live Text & QR Scanner"
        }

    companion object {
        fun fromWire(value: String?): LiveTextScanMode? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Kind of content recognized and returned by ML Kit Live Text camera OCR. */
enum class LiveTextRecognizedKind(val wireValue: String) {
    TEXT("text"),
    BARCODE("barcode");

    companion object {
        fun fromWire(value: String?): LiveTextRecognizedKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Reason a native ML Kit Live Text scan finished without returning extracted text. */
enum class LiveTextScanCancelReason(val wireValue: String) {
    USER("user"),
    EMPTY("empty"),
    DENIED("denied"),
    UNAVAILABLE("unavailable"),
    BUSY("busy"),
    DISMISSED("dismissed"),
    LOCKED("locked"),
    FAILED("failed");

    companion object {
        fun fromWire(value: String?): LiveTextScanCancelReason? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Pure-JVM projection of camera permission state for capability advertisement and launch checks. */
enum class LiveTextCameraAuthStatus {
    NOT_DETERMINED,
    GRANTED,
    DENIED,
    RESTRICTED,
}

/** Outcome of re-checking launch eligibility right before presenting or activating camera scanning. */
sealed class LiveTextPostAuthDecision {
    data object Present : LiveTextPostAuthDecision()
    data class Cancel(val reason: LiveTextScanCancelReason) : LiveTextPostAuthDecision()
    data object DropStale : LiveTextPostAuthDecision()
}

/** Hard in-memory limits for ML Kit Live Text OCR requests and results (`PA-385`). */
object LiveTextScanLimits {
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MAX_TEXT_CODE_POINTS: Int = 16_384
    const val MAX_ITEMS: Int = 64
    const val DEFAULT_LINE_TOLERANCE_PX: Float = 16f

    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "requestId",
        "mode",
    )
}

/** Validated `openLiveTextScanner` request sent from JS to Kotlin over `WebMessageListener`. */
data class LiveTextScanRequest(
    val requestId: String,
    val mode: LiveTextScanMode = LiveTextScanMode.ALL,
)

/** In-memory detected text block or barcode entry positioned in viewfinder coordinates. */
data class LiveTextDetectedBlock(
    val id: String,
    val kind: LiveTextRecognizedKind,
    val text: String,
    val sortY: Float,
    val sortX: Float,
)

/** Bounded, sanitized in-memory OCR extraction result. */
data class LiveTextCleanedText(
    val text: String,
    val itemCount: Int,
    val truncated: Boolean,
)

/**
 * Payload dispatched on `window` as `CustomEvent('pocketagent:native-live-text-result')`.
 * Kept strictly in memory — never written to disk, SharedPreferences, backups, or logs.
 */
data class LiveTextScanResultPayload(
    val requestId: String,
    val status: String,
    val reason: LiveTextScanCancelReason? = null,
    val mode: LiveTextScanMode? = null,
    val kind: LiveTextRecognizedKind? = null,
    val text: String? = null,
    val itemCount: Int? = null,
    val truncated: Boolean? = null,
    val createdAt: String? = null,
) {
    /**
     * Serializes the payload into a JS-safe JSON literal suitable for `evaluateJavascript`
     * (escaping HTML/script delimiters and Unicode line separators `\u2028`/`\u2029`).
     */
    fun toSafeJavaScriptJson(): String {
        val raw = Json.encodeToString(
            buildJsonObject {
                put("requestId", requestId)
                put("status", status)
                reason?.let { put("reason", it.wireValue) }
                mode?.let { put("mode", it.wireValue) }
                kind?.let { put("kind", it.wireValue) }
                text?.let { put("text", it) }
                itemCount?.let { put("itemCount", it) }
                truncated?.let { put("truncated", it) }
                createdAt?.let { put("createdAt", it) }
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
        fun cancelled(
            requestId: String,
            reason: LiveTextScanCancelReason,
        ): LiveTextScanResultPayload = LiveTextScanResultPayload(
            requestId = requestId,
            status = "cancelled",
            reason = reason,
        )

        fun done(
            requestId: String,
            mode: LiveTextScanMode,
            kind: LiveTextRecognizedKind,
            text: String,
            itemCount: Int,
            truncated: Boolean,
            createdAt: String,
        ): LiveTextScanResultPayload = LiveTextScanResultPayload(
            requestId = requestId,
            status = "done",
            mode = mode,
            kind = kind,
            text = text,
            itemCount = itemCount.coerceAtLeast(1),
            truncated = truncated,
            createdAt = createdAt,
        )
    }
}

/**
 * Pure-JVM capability gating, request decoding, reading-order sorting, and strict in-memory
 * text sanitization/capping for ML Kit Live Text camera OCR (`PA-385`, mirrors iOS `PA-358`).
 */
object LiveTextScannerPolicy {
    private val REQUEST_ID_RE = Regex("^[A-Za-z0-9_.:-]{1,${LiveTextScanLimits.MAX_REQUEST_ID_LENGTH}}$")

    /**
     * Advertises `capabilities.liveTextScanner` whenever camera hardware is present and
     * camera authorization is either undetermined (fresh install) or granted.
     */
    fun shouldAdvertiseCapability(
        hasCameraHardware: Boolean,
        authorizationStatus: LiveTextCameraAuthStatus = LiveTextCameraAuthStatus.NOT_DETERMINED,
    ): Boolean {
        if (!hasCameraHardware) return false
        return when (authorizationStatus) {
            LiveTextCameraAuthStatus.NOT_DETERMINED,
            LiveTextCameraAuthStatus.GRANTED,
            -> true

            LiveTextCameraAuthStatus.DENIED,
            LiveTextCameraAuthStatus.RESTRICTED,
            -> false
        }
    }

    /** Evaluates initial bridge launch before presenting the scanner UI. */
    fun evaluateLaunch(
        isLocked: Boolean,
        isBusyWithOtherModal: Boolean,
        hasCameraHardware: Boolean,
    ): LiveTextPostAuthDecision {
        if (!AppLockPolicy.allowsLiveTextScanner(isLocked = isLocked)) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.LOCKED)
        }
        if (isBusyWithOtherModal) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.BUSY)
        }
        if (!hasCameraHardware) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.UNAVAILABLE)
        }
        return LiveTextPostAuthDecision.Present
    }

    /**
     * Re-validates teardown state, active request ownership, App Lock, concurrent modal state,
     * camera grant, and ML Kit / camera availability after an async permission prompt.
     */
    fun evaluatePostAuthorization(
        isTornDown: Boolean,
        activeRequestId: String?,
        expectedRequestId: String,
        isLocked: Boolean,
        isBusyWithOtherModal: Boolean,
        cameraAccessGranted: Boolean,
        isScannerAvailable: Boolean,
    ): LiveTextPostAuthDecision {
        if (isTornDown || activeRequestId != expectedRequestId) {
            return LiveTextPostAuthDecision.DropStale
        }
        if (!AppLockPolicy.allowsLiveTextScanner(isLocked = isLocked)) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.LOCKED)
        }
        if (isBusyWithOtherModal) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.BUSY)
        }
        if (!cameraAccessGranted) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.DENIED)
        }
        if (!isScannerAvailable) {
            return LiveTextPostAuthDecision.Cancel(LiveTextScanCancelReason.UNAVAILABLE)
        }
        return LiveTextPostAuthDecision.Present
    }

    fun isValidRequestId(value: String): Boolean {
        if (value.isEmpty()) return false
        if (value.toByteArray(Charsets.UTF_8).size > LiveTextScanLimits.MAX_REQUEST_ID_LENGTH) return false
        return REQUEST_ID_RE.matches(value)
    }

    /** Strict allowlist decoder for incoming `openLiveTextScanner` bridge payloads. */
    fun decodeRequest(obj: JsonObject): LiveTextScanRequest {
        for (key in obj.keys) {
            if (key !in LiveTextScanLimits.ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val requestIdPrimitive = obj["requestId"] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField("requestId")
        if (!requestIdPrimitive.isString) {
            throw BridgeMessageError.InvalidField("requestId")
        }
        val requestId = requestIdPrimitive.contentOrNull
            ?.takeIf { isValidRequestId(it) }
            ?: throw BridgeMessageError.InvalidField("requestId")

        val mode = when (val rawMode = obj["mode"]) {
            null, is JsonNull -> LiveTextScanMode.ALL
            is JsonPrimitive -> {
                if (!rawMode.isString) throw BridgeMessageError.InvalidField("mode")
                LiveTextScanMode.fromWire(rawMode.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("mode")
            }

            else -> throw BridgeMessageError.InvalidField("mode")
        }

        return LiveTextScanRequest(requestId = requestId, mode = mode)
    }

    /**
     * Sorts detected viewfinder blocks into natural top-to-bottom, left-to-right reading order
     * using a vertical line tolerance so slightly skewed printed lines stay grouped cleanly.
     */
    fun sortBlocksInReadingOrder(
        blocks: List<LiveTextDetectedBlock>,
        lineTolerancePx: Float = LiveTextScanLimits.DEFAULT_LINE_TOLERANCE_PX,
    ): List<LiveTextDetectedBlock> {
        val tol = if (lineTolerancePx.isFinite() && lineTolerancePx >= 0f) {
            lineTolerancePx
        } else {
            LiveTextScanLimits.DEFAULT_LINE_TOLERANCE_PX
        }
        return blocks.sortedWith { a, b ->
            val ay = if (a.sortY.isFinite()) a.sortY else Float.MAX_VALUE
            val by = if (b.sortY.isFinite()) b.sortY else Float.MAX_VALUE
            val dy = ay - by
            if (kotlin.math.abs(dy) > tol) {
                ay.compareTo(by)
            } else {
                val ax = if (a.sortX.isFinite()) a.sortX else Float.MAX_VALUE
                val bx = if (b.sortX.isFinite()) b.sortX else Float.MAX_VALUE
                ax.compareTo(bx)
            }
        }
    }

    /**
     * Resolves the aggregate [LiveTextRecognizedKind] for a captured set of blocks:
     * returns [LiveTextRecognizedKind.BARCODE] only if every block is a barcode.
     */
    fun aggregateKind(blocks: List<LiveTextDetectedBlock>): LiveTextRecognizedKind =
        if (blocks.isNotEmpty() && blocks.all { it.kind == LiveTextRecognizedKind.BARCODE }) {
            LiveTextRecognizedKind.BARCODE
        } else {
            LiveTextRecognizedKind.TEXT
        }

    /**
     * Cleans, deduplicates, and bounds recognized OCR/barcode text blocks strictly in memory,
     * preserving newlines and tabs for stack traces and code snippets while stripping null,
     * C0/C1 control, bidirectional override, and unpaired UTF-16 surrogate code points.
     */
    fun cleanExtractedText(
        rawBlocks: List<String>,
        maxItems: Int = LiveTextScanLimits.MAX_ITEMS,
        maxCodePoints: Int = LiveTextScanLimits.MAX_TEXT_CODE_POINTS,
    ): LiveTextCleanedText? {
        if (maxItems <= 0 || maxCodePoints <= 0) return null

        val cleanedBlocks = mutableListOf<String>()
        var truncated = false

        for (raw in rawBlocks) {
            val normalized = raw
                .replace("\r\n", "\n")
                .replace('\r', '\n')
            val filtered = stripUnsafeControlAndSurrogateChars(normalized).trim()
            if (filtered.isEmpty()) continue
            if (cleanedBlocks.lastOrNull() == filtered) continue
            if (cleanedBlocks.size >= maxItems) {
                truncated = true
                break
            }
            cleanedBlocks.add(filtered)
        }

        if (cleanedBlocks.isEmpty()) return null

        val joined = cleanedBlocks.joinToString(separator = "\n")
        val totalCodePoints = joined.codePointCount(0, joined.length)
        if (totalCodePoints <= maxCodePoints) {
            return LiveTextCleanedText(
                text = joined,
                itemCount = cleanedBlocks.size,
                truncated = truncated,
            )
        }

        val capped = takeFirstCodePoints(joined, maxCodePoints).trim()
        if (capped.isEmpty()) return null
        return LiveTextCleanedText(
            text = capped,
            itemCount = cleanedBlocks.size,
            truncated = true,
        )
    }

    private fun stripUnsafeControlAndSurrogateChars(input: String): String {
        val sb = StringBuilder(input.length)
        var i = 0
        while (i < input.length) {
            val ch = input[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < input.length && Character.isLowSurrogate(input[i + 1])) {
                    val cp = Character.toCodePoint(ch, input[i + 1])
                    if (!isDisallowedCodePoint(cp)) {
                        sb.append(ch).append(input[i + 1])
                    }
                    i += 2
                    continue
                }
                // Drop unpaired high surrogate.
                i += 1
                continue
            }
            if (Character.isLowSurrogate(ch)) {
                // Drop unpaired low surrogate.
                i += 1
                continue
            }
            val cp = ch.code
            if (!isDisallowedCodePoint(cp)) {
                sb.append(ch)
            }
            i += 1
        }
        return sb.toString()
    }

    private fun isDisallowedCodePoint(cp: Int): Boolean {
        if (cp == '\n'.code || cp == '\t'.code) return false
        // NUL, C0 controls, DEL, C1 controls
        if (cp <= 0x1F || cp in 0x7F..0x9F) return true
        // Bidirectional override / isolate controls that could spoof pasted commands or code
        if (cp in 0x202A..0x202E || cp in 0x2066..0x2069) return true
        // Unicode line/paragraph separators and BOM
        if (cp == 0x2028 || cp == 0x2029 || cp == 0xFEFF) return true
        return false
    }

    private fun takeFirstCodePoints(input: String, maxCodePoints: Int): String {
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < input.length && count < maxCodePoints) {
            val cp = input.codePointAt(i)
            val charCount = Character.charCount(cp)
            sb.appendCodePoint(cp)
            count += 1
            i += charCount
        }
        return sb.toString()
    }
}
