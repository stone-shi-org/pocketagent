package com.shifamily.pocketagent.core

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.tan

/** Background mode used when rasterizing a Jetpack Ink drawing to PNG. */
@Serializable
enum class NativeInkBackground(val wireValue: String) {
    @SerialName("white")
    WHITE("white"),

    @SerialName("transparent")
    TRANSPARENT("transparent");

    companion object {
        fun fromWire(value: String): NativeInkBackground? = entries.firstOrNull { it.wireValue == value }
    }
}

/** Input policy for the native Jetpack Ink sheet (`anyInput` vs `pencilOnly` / stylus-only). */
@Serializable
enum class NativeInkDrawingPolicy(val wireValue: String) {
    @SerialName("anyInput")
    ANY_INPUT("anyInput"),

    @SerialName("pencilOnly")
    PENCIL_ONLY("pencilOnly");

    companion object {
        fun fromWire(value: String): NativeInkDrawingPolicy? = entries.firstOrNull { it.wireValue == value }
    }
}

/** Validated request payload sent from JS (`openNativeInkSheet`) to Kotlin. */
@Serializable
data class NativeInkRequest(
    val requestId: String,
    val title: String? = null,
    val includeVectorStrokes: Boolean = true,
    val scale: Double? = null,
    val background: NativeInkBackground = NativeInkBackground.WHITE,
    val canvasWidthPt: Double? = null,
    val canvasHeightPt: Double? = null,
    val drawingPolicy: NativeInkDrawingPolicy = NativeInkDrawingPolicy.ANY_INPUT,
)

/** Pure-JVM rectangle in logical dp/pt coordinates (top-left origin). */
@Serializable
data class NativeInkRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
) {
    val isEmpty: Boolean
        get() = !x.isFinite() || !y.isFinite() || !width.isFinite() || !height.isFinite() ||
            width <= 0.0 || height <= 0.0

    val maxX: Double
        get() = x + width

    val maxY: Double
        get() = y + height
}

/** Pure-JVM canvas dimensions in logical dp/pt coordinates. */
@Serializable
data class NativeInkSize(
    val width: Double,
    val height: Double,
) {
    val isValid: Boolean
        get() = width.isFinite() && height.isFinite() && width > 0.0 && height > 0.0
}

/** Computed crop rectangle, export scale, and capped pixel dimensions for PNG rasterization. */
data class NativeInkExportPlan(
    val cropRect: NativeInkRect,
    val scale: Double,
    val widthPx: Int,
    val heightPx: Int,
)

/** Single exported vector sample in both normalized `[0, 1]` and raw canvas point spaces. */
@Serializable
data class NativeInkPoint(
    val x: Double,
    val y: Double,
    val xPt: Double,
    val yPt: Double,
    val pressure: Double,
    val tiltX: Double,
    val tiltY: Double,
    val altitudeRad: Double,
    val azimuthRad: Double,
    val widthPt: Double,
    val opacity: Double,
    val tOffsetMs: Double,
)

/** Exported vector stroke metadata compatible with PocketAgent's ink-notebook format. */
@Serializable
data class NativeInkStroke(
    val index: Int,
    val inkType: String,
    val mappedTool: String,
    val color: String,
    val opacity: Double,
    val baseWidthPt: Double,
    val createdAt: String,
    val points: List<NativeInkPoint>,
)

/** Optional normalized vector stroke payload returned alongside the PNG. */
@Serializable
data class NativeInkVectorPayload(
    val version: Int = 1,
    val coordinateSpace: String = "normalized-0-1",
    val canvasWidthPt: Double,
    val canvasHeightPt: Double,
    val boundsPt: NativeInkRect,
    val truncated: Boolean,
    val strokes: List<NativeInkStroke>,
)

/** Reason a native Jetpack Ink sheet request completed without returning a PNG. */
@Serializable
enum class NativeInkCancelReason(val wireValue: String) {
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

    @SerialName("failed")
    FAILED("failed"),
}

/**
 * Payload dispatched on `window` as `CustomEvent('pocketagent:native-ink-result')`.
 *
 * Matches `NativeInkSheetResult` in `apps/web/src/native-bridge.ts` (`pngBase64` is raw base64
 * without a `data:` prefix so `apps/web/src/notes/native-ink.ts` decodes it directly and builds
 * `data:image/png;base64,...` compatible with `APP_CSP`).
 */
@Serializable
data class NativeInkResultPayload(
    val requestId: String,
    val status: String,
    val reason: NativeInkCancelReason? = null,
    val pngBase64: String? = null,
    val mimeType: String? = null,
    val widthPx: Int? = null,
    val heightPx: Int? = null,
    val scale: Double? = null,
    val canvasWidthPt: Double? = null,
    val canvasHeightPt: Double? = null,
    val boundsPt: NativeInkRect? = null,
    val strokeCount: Int? = null,
    val pointCount: Int? = null,
    val exportDurationMs: Double? = null,
    val background: NativeInkBackground? = null,
    val createdAt: String? = null,
    val vector: NativeInkVectorPayload? = null,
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
            reason: NativeInkCancelReason,
        ): NativeInkResultPayload = NativeInkResultPayload(
            requestId = requestId,
            status = "cancelled",
            reason = reason,
        )

        fun done(
            requestId: String,
            pngBase64: String,
            widthPx: Int,
            heightPx: Int,
            scale: Double,
            canvasWidthPt: Double,
            canvasHeightPt: Double,
            boundsPt: NativeInkRect,
            strokeCount: Int,
            pointCount: Int,
            exportDurationMs: Double,
            background: NativeInkBackground,
            createdAt: String,
            vector: NativeInkVectorPayload?,
        ): NativeInkResultPayload = NativeInkResultPayload(
            requestId = requestId,
            status = "done",
            reason = null,
            pngBase64 = pngBase64,
            mimeType = "image/png",
            widthPx = widthPx,
            heightPx = heightPx,
            scale = scale,
            canvasWidthPt = canvasWidthPt,
            canvasHeightPt = canvasHeightPt,
            boundsPt = boundsPt,
            strokeCount = strokeCount,
            pointCount = pointCount,
            exportDurationMs = exportDurationMs,
            background = background,
            createdAt = createdAt,
            vector = vector,
        )
    }
}

/** Raw, toolkit-agnostic point sample fed into [NativeInkNormalizer]. */
data class NativeInkRawPoint(
    val xPt: Double,
    val yPt: Double,
    val pressure: Double,
    val altitudeRad: Double,
    val azimuthRad: Double,
    val widthPt: Double,
    val opacity: Double,
    val timeOffsetSec: Double,
)

/** Raw, toolkit-agnostic stroke fed into [NativeInkNormalizer]. */
data class NativeInkRawStroke(
    val inkType: String,
    val red: Double,
    val green: Double,
    val blue: Double,
    val alpha: Double,
    val createdAtEpochMs: Long,
    val points: List<NativeInkRawPoint>,
)

data class NativeInkTiltDegrees(
    val tiltX: Double,
    val tiltY: Double,
)

data class NativeInkSphericalAngles(
    val altitudeRad: Double,
    val azimuthRad: Double,
)

data class NativeInkRgbaColor(
    val hex: String,
    val opacity: Double,
)

data class NativeInkMappedTool(
    val inkType: String,
    val mappedTool: String,
)

data class NativeInkNormalizationResult(
    val vector: NativeInkVectorPayload,
    val totalPoints: Int,
)

/** Validation & export limits mirroring `packages/protocol/src/ink-notebook.ts` and iOS `NativeInk.swift`. */
object NativeInkLimits {
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MAX_TITLE_LENGTH: Int = 160
    const val MIN_SCALE: Double = 1.0
    const val MAX_SCALE: Double = 3.0
    const val MIN_CANVAS_DIMENSION_PT: Double = 1.0
    const val MAX_CANVAS_DIMENSION_PT: Double = 20_000.0
    const val MAX_PIXEL_DIMENSION: Int = 4_096
    const val DEFAULT_PADDING_PT: Double = 16.0
    const val DEFAULT_MIN_EDGE_PT: Double = 64.0
    const val MAX_PNG_BYTES: Int = 12 * 1024 * 1024
    const val MAX_STROKES: Int = 5_000
    const val MAX_POINTS_PER_STROKE: Int = 20_000
    const val MAX_PRESSURE: Double = 2.0
    const val MAX_OFFSET_MS: Double = 86_400_000.0
    const val MAX_UNDO_HISTORY: Int = 100
}

/** Strict validators for incoming `openNativeInkSheet` bridge requests. */
object NativeInkRequestValidator {
    fun isValidRequestId(value: String): Boolean {
        if (value.isEmpty() || value.toByteArray(Charsets.UTF_8).size > NativeInkLimits.MAX_REQUEST_ID_LENGTH) {
            return false
        }
        return value.all { ch ->
            (ch in 'A'..'Z') ||
                (ch in 'a'..'z') ||
                (ch in '0'..'9') ||
                ch == '_' || ch == '.' || ch == ':' || ch == '-'
        }
    }

    fun normalizeTitle(raw: String?): String? {
        if (raw == null) return null
        if (raw.any { it == '\n' || it == '\r' || Character.isISOControl(it) }) {
            throw BridgeMessageError.InvalidField("title")
        }
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.codePointCount(0, trimmed.length) > NativeInkLimits.MAX_TITLE_LENGTH) {
            throw BridgeMessageError.InvalidField("title")
        }
        return trimmed
    }

    fun normalizeScale(raw: Double?): Double? {
        if (raw == null) return null
        if (!raw.isFinite() || raw <= 0.0) {
            throw BridgeMessageError.InvalidField("scale")
        }
        return raw.coerceIn(NativeInkLimits.MIN_SCALE, NativeInkLimits.MAX_SCALE)
    }

    fun normalizeDimension(raw: Double?, field: String): Double? {
        if (raw == null) return null
        if (!raw.isFinite() ||
            raw < NativeInkLimits.MIN_CANVAS_DIMENSION_PT ||
            raw > NativeInkLimits.MAX_CANVAS_DIMENSION_PT
        ) {
            throw BridgeMessageError.InvalidField(field)
        }
        return raw
    }
}

/** Computes padded, pixel-capped export crop boxes and scale fallback ladders. */
object NativeInkExportGeometry {
    fun computeExportPlan(
        drawingBounds: NativeInkRect,
        canvasSize: NativeInkSize,
        paddingPt: Double = NativeInkLimits.DEFAULT_PADDING_PT,
        minEdgePt: Double = NativeInkLimits.DEFAULT_MIN_EDGE_PT,
        maxPixelDimension: Int = NativeInkLimits.MAX_PIXEL_DIMENSION,
        requestedScale: Double? = null,
        displayScale: Double = 2.0,
    ): NativeInkExportPlan? {
        if (drawingBounds.isEmpty || maxPixelDimension <= 0) return null

        val safePadding = if (paddingPt.isFinite() && paddingPt >= 0.0) paddingPt else 0.0
        val safeMinEdge = if (minEdgePt.isFinite() && minEdgePt > 0.0) minEdgePt else 1.0
        val safeDisplay = if (displayScale.isFinite() && displayScale > 0.0) displayScale else 2.0

        var x = drawingBounds.x - safePadding
        var y = drawingBounds.y - safePadding
        var width = drawingBounds.width + safePadding * 2.0
        var height = drawingBounds.height + safePadding * 2.0

        if (width < safeMinEdge) {
            val delta = (safeMinEdge - width) / 2.0
            x -= delta
            width = safeMinEdge
        }
        if (height < safeMinEdge) {
            val delta = (safeMinEdge - height) / 2.0
            y -= delta
            height = safeMinEdge
        }

        if (canvasSize.isValid) {
            // Keep export inside [0, canvasSize] unless a stroke itself spilled beyond the edge.
            val limitMinX = min(0.0, drawingBounds.x)
            val limitMinY = min(0.0, drawingBounds.y)
            val limitMaxX = max(canvasSize.width, drawingBounds.maxX)
            val limitMaxY = max(canvasSize.height, drawingBounds.maxY)

            val clampedX = max(limitMinX, x)
            val clampedY = max(limitMinY, y)
            val clampedMaxX = min(limitMaxX, x + width)
            val clampedMaxY = min(limitMaxY, y + height)

            x = clampedX
            y = clampedY
            width = max(1.0, clampedMaxX - clampedX)
            height = max(1.0, clampedMaxY - clampedY)
        }

        val cropRect = NativeInkRect(
            x = NativeInkNormalizer.round(x, 2),
            y = NativeInkNormalizer.round(y, 2),
            width = NativeInkNormalizer.round(width, 2),
            height = NativeInkNormalizer.round(height, 2),
        )
        if (cropRect.isEmpty) return null

        val desiredScale = requestedScale ?: max(safeDisplay, 2.0)
        val clampedScale = desiredScale.coerceIn(NativeInkLimits.MIN_SCALE, NativeInkLimits.MAX_SCALE)
        val longestPt = max(cropRect.width, cropRect.height)
        val effectiveScale = min(clampedScale, maxPixelDimension.toDouble() / longestPt)
        val widthPx = min(maxPixelDimension, max(1, (cropRect.width * effectiveScale).roundToInt()))
        val heightPx = min(maxPixelDimension, max(1, (cropRect.height * effectiveScale).roundToInt()))

        return NativeInkExportPlan(
            cropRect = cropRect,
            scale = NativeInkNormalizer.round(effectiveScale, 3),
            widthPx = widthPx,
            heightPx = heightPx,
        )
    }

    /** Returns descending export scales to stay below [NativeInkLimits.MAX_PNG_BYTES]. */
    fun buildScaleFallbacks(initialScale: Double): List<Double> {
        val safeInitial = if (initialScale.isFinite() && initialScale > 0.0) initialScale else 1.0
        val out = mutableListOf(safeInitial)
        for (fallback in listOf(1.5, 1.0)) {
            if (fallback < safeInitial - 0.05) {
                out.add(fallback)
            }
        }
        return out
    }
}

/**
 * Normalizes raw stylus/touch stroke samples into W3C Pointer Events `tiltX`/`tiltY`,
 * spherical `altitudeRad`/`azimuthRad`, bounded pressure, sRGB `#rrggbb` colors, and
 * `[0, 1]` + logical-pt coordinates compatible with PocketAgent's Ink Notebook.
 */
object NativeInkNormalizer {
    private const val HALF_PI: Double = PI / 2.0
    private const val TWO_PI: Double = PI * 2.0
    private const val RAD_TO_DEG: Double = 180.0 / PI
    private const val EPSILON: Double = 1e-6

    private val isoUtcMillisFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    /**
     * Converts W3C spherical angles (`altitudeRad` in `[0, pi/2]` from the screen plane,
     * `azimuthRad` measured from `+x` toward `+y`) into W3C Pointer Events `tiltX`/`tiltY`
     * degrees in `[-90, 90]`.
     */
    fun altitudeAzimuthToTiltDegrees(
        altitudeRad: Double,
        azimuthRad: Double,
    ): NativeInkTiltDegrees {
        if (!altitudeRad.isFinite() || !azimuthRad.isFinite()) {
            return NativeInkTiltDegrees(0.0, 0.0)
        }
        val altitude = altitudeRad.coerceIn(0.0, HALF_PI)
        if (altitude >= HALF_PI - EPSILON) {
            return NativeInkTiltDegrees(0.0, 0.0)
        }
        val cosA = cos(azimuthRad)
        val sinA = sin(azimuthRad)
        if (altitude <= EPSILON) {
            val tx = if (abs(cosA) <= EPSILON) 0.0 else if (cosA > 0.0) 90.0 else -90.0
            val ty = if (abs(sinA) <= EPSILON) 0.0 else if (sinA > 0.0) 90.0 else -90.0
            return NativeInkTiltDegrees(tx, ty)
        }
        val tanAlt = tan(altitude)
        val tiltX = (atan(cosA / tanAlt) * RAD_TO_DEG).coerceIn(-90.0, 90.0)
        val tiltY = (atan(sinA / tanAlt) * RAD_TO_DEG).coerceIn(-90.0, 90.0)
        return NativeInkTiltDegrees(round(tiltX, 2), round(tiltY, 2))
    }

    /**
     * Converts Jetpack Ink `StrokeInput` angles (`tiltRadians` in `[0, pi/2]` from the surface
     * normal, `-1` when unreported; `orientationRadians` in `[0, 2*pi)` from `+x` toward `+y`,
     * `-1` when unreported) into W3C spherical `(altitudeRad, azimuthRad)`.
     */
    fun jetpackInkTiltOrientationToSpherical(
        tiltRadians: Double,
        orientationRadians: Double,
    ): NativeInkSphericalAngles {
        if (!tiltRadians.isFinite() || tiltRadians < 0.0) {
            return NativeInkSphericalAngles(altitudeRad = HALF_PI, azimuthRad = 0.0)
        }
        val clampedTilt = tiltRadians.coerceIn(0.0, HALF_PI)
        val altitude = (HALF_PI - clampedTilt).coerceIn(0.0, HALF_PI)
        if (altitude >= HALF_PI - EPSILON || !orientationRadians.isFinite() || orientationRadians < 0.0) {
            return NativeInkSphericalAngles(altitudeRad = altitude, azimuthRad = 0.0)
        }
        return NativeInkSphericalAngles(
            altitudeRad = altitude,
            azimuthRad = normalizeAngle0To2Pi(orientationRadians),
        )
    }

    /**
     * Converts Android `MotionEvent` stylus axes (`AXIS_TILT` in `[0, pi/2]` from the surface
     * normal; `AXIS_ORIENTATION` in `[-pi, pi]` where `0` points toward `-y` / top of screen and
     * positive rotates clockwise toward `+x` / right) into W3C spherical `(altitudeRad, azimuthRad)`.
     */
    fun androidMotionEventTiltOrientationToSpherical(
        tiltRadians: Double,
        orientationRadians: Double,
    ): NativeInkSphericalAngles {
        if (!tiltRadians.isFinite() || tiltRadians <= 0.0) {
            return NativeInkSphericalAngles(altitudeRad = HALF_PI, azimuthRad = 0.0)
        }
        val clampedTilt = tiltRadians.coerceIn(0.0, HALF_PI)
        val altitude = (HALF_PI - clampedTilt).coerceIn(0.0, HALF_PI)
        if (altitude >= HALF_PI - EPSILON || !orientationRadians.isFinite()) {
            return NativeInkSphericalAngles(altitudeRad = altitude, azimuthRad = 0.0)
        }
        // MotionEvent orientation = 0 points along -y (W3C azimuth 3*pi/2), +pi/2 along +x (azimuth 0).
        val azimuth = normalizeAngle0To2Pi(orientationRadians - HALF_PI)
        return NativeInkSphericalAngles(altitudeRad = altitude, azimuthRad = azimuth)
    }

    /**
     * Normalizes a Jetpack Ink `StrokeInput` pressure sample (`-1` sentinel when unreported).
     * Unreported pressure maps to W3C neutral `0.5`; reported values clamp to `[0, MAX_PRESSURE]`.
     */
    fun normalizeJetpackInkPressure(rawPressure: Double, hasPressure: Boolean): Double {
        if (!hasPressure || !rawPressure.isFinite() || rawPressure < 0.0) {
            return 0.5
        }
        return rawPressure.coerceIn(0.0, NativeInkLimits.MAX_PRESSURE)
    }

    fun normalizeHexColor(
        red: Double,
        green: Double,
        blue: Double,
        alpha: Double,
    ): NativeInkRgbaColor {
        fun channel(v: Double): Int {
            if (!v.isFinite()) return 0
            return (v.coerceIn(0.0, 1.0) * 255.0).roundToInt()
        }
        val hex = String.format("#%02x%02x%02x", channel(red), channel(green), channel(blue))
        val safeAlpha = if (alpha.isFinite()) alpha.coerceIn(0.0, 1.0) else 1.0
        return NativeInkRgbaColor(hex = hex, opacity = round(safeAlpha, 3))
    }

    fun normalizeArgbColor(argb: Int): NativeInkRgbaColor {
        val a = ((argb ushr 24) and 0xFF) / 255.0
        val r = ((argb ushr 16) and 0xFF) / 255.0
        val g = ((argb ushr 8) and 0xFF) / 255.0
        val b = (argb and 0xFF) / 255.0
        return normalizeHexColor(r, g, b, a)
    }

    fun mapInkType(raw: String): NativeInkMappedTool {
        val lower = raw.trim().lowercase()
        val normalized = lower.ifEmpty { "pen" }
        val mappedTool = if (normalized == "marker" || normalized == "highlighter") {
            "highlighter"
        } else {
            "pen"
        }
        return NativeInkMappedTool(inkType = normalized, mappedTool = mappedTool)
    }

    fun formatIso8601(epochMs: Long): String =
        isoUtcMillisFormatter.format(Instant.ofEpochMilli(epochMs))

    fun normalize(
        strokes: List<NativeInkRawStroke>,
        canvasSize: NativeInkSize,
        boundsPt: NativeInkRect,
        maxStrokes: Int = NativeInkLimits.MAX_STROKES,
        maxPointsPerStroke: Int = NativeInkLimits.MAX_POINTS_PER_STROKE,
    ): NativeInkNormalizationResult {
        val refWidth = if (canvasSize.isValid) canvasSize.width else max(boundsPt.width, 1.0)
        val refHeight = if (canvasSize.isValid) canvasSize.height else max(boundsPt.height, 1.0)
        val refOriginX = if (canvasSize.isValid) 0.0 else boundsPt.x
        val refOriginY = if (canvasSize.isValid) 0.0 else boundsPt.y

        val strokeCap = max(0, maxStrokes)
        val pointCap = max(0, maxPointsPerStroke)
        var truncated = strokes.size > strokeCap
        val exportedStrokes = ArrayList<NativeInkStroke>(min(strokes.size, strokeCap))
        var totalPoints = 0

        for (rawStroke in strokes.take(strokeCap)) {
            if (rawStroke.points.isEmpty()) continue
            if (rawStroke.points.size > pointCap) {
                truncated = true
            }
            val slicedPoints = rawStroke.points.take(pointCap)
            val mapped = mapInkType(rawStroke.inkType)
            val rgba = normalizeHexColor(
                red = rawStroke.red,
                green = rawStroke.green,
                blue = rawStroke.blue,
                alpha = rawStroke.alpha,
            )

            val points = ArrayList<NativeInkPoint>(slicedPoints.size)
            var widthSum = 0.0
            var firstOffsetSec: Double? = null

            for (pt in slicedPoints) {
                if (!pt.xPt.isFinite() || !pt.yPt.isFinite()) continue
                val safeTime = if (pt.timeOffsetSec.isFinite()) pt.timeOffsetSec else (firstOffsetSec ?: 0.0)
                if (firstOffsetSec == null) {
                    firstOffsetSec = safeTime
                }
                val offsetMs = ((safeTime - firstOffsetSec) * 1000.0)
                    .coerceIn(0.0, NativeInkLimits.MAX_OFFSET_MS)
                val normX = ((pt.xPt - refOriginX) / refWidth).coerceIn(0.0, 1.0)
                val normY = ((pt.yPt - refOriginY) / refHeight).coerceIn(0.0, 1.0)
                val pressure = if (pt.pressure.isFinite()) {
                    pt.pressure.coerceIn(0.0, NativeInkLimits.MAX_PRESSURE)
                } else {
                    0.5
                }
                val tilt = altitudeAzimuthToTiltDegrees(
                    altitudeRad = pt.altitudeRad,
                    azimuthRad = pt.azimuthRad,
                )
                val safeAlt = if (pt.altitudeRad.isFinite()) pt.altitudeRad.coerceIn(0.0, HALF_PI) else 0.0
                val safeAz = if (pt.azimuthRad.isFinite()) pt.azimuthRad else 0.0
                val safeWidth = if (pt.widthPt.isFinite() && pt.widthPt > 0.0) min(pt.widthPt, 256.0) else 2.0
                val safeOpacity = if (pt.opacity.isFinite()) pt.opacity.coerceIn(0.0, 1.0) else 1.0
                widthSum += safeWidth

                points.add(
                    NativeInkPoint(
                        x = round(normX, 5),
                        y = round(normY, 5),
                        xPt = round(pt.xPt, 2),
                        yPt = round(pt.yPt, 2),
                        pressure = round(pressure, 3),
                        tiltX = tilt.tiltX,
                        tiltY = tilt.tiltY,
                        altitudeRad = round(safeAlt, 4),
                        azimuthRad = round(safeAz, 4),
                        widthPt = round(safeWidth, 2),
                        opacity = round(safeOpacity, 3),
                        tOffsetMs = round(offsetMs, 1),
                    ),
                )
            }

            if (points.isEmpty()) continue
            totalPoints += points.size
            val avgWidth = round((widthSum / points.size).coerceIn(0.5, 256.0), 2)
            val effectiveOpacity = if (rgba.opacity > 0.0) rgba.opacity else 1.0

            exportedStrokes.add(
                NativeInkStroke(
                    index = exportedStrokes.size,
                    inkType = mapped.inkType,
                    mappedTool = mapped.mappedTool,
                    color = rgba.hex,
                    opacity = effectiveOpacity,
                    baseWidthPt = avgWidth,
                    createdAt = formatIso8601(rawStroke.createdAtEpochMs),
                    points = points,
                ),
            )
        }

        val normalizedBounds = NativeInkRect(
            x = round(boundsPt.x, 2),
            y = round(boundsPt.y, 2),
            width = round(boundsPt.width, 2),
            height = round(boundsPt.height, 2),
        )
        val payload = NativeInkVectorPayload(
            version = 1,
            coordinateSpace = "normalized-0-1",
            canvasWidthPt = round(refWidth, 2),
            canvasHeightPt = round(refHeight, 2),
            boundsPt = normalizedBounds,
            truncated = truncated,
            strokes = exportedStrokes,
        )
        return NativeInkNormalizationResult(vector = payload, totalPoints = totalPoints)
    }

    fun round(value: Double, places: Int): Double {
        if (!value.isFinite()) return 0.0
        val factor = 10.0.pow(places.toDouble())
        val rounded = (value * factor).roundToLong() / factor
        return if (rounded == 0.0) 0.0 else rounded
    }

    private fun normalizeAngle0To2Pi(angleRad: Double): Double {
        val mod = angleRad % TWO_PI
        val positive = if (mod < 0.0) mod + TWO_PI else mod
        return if (abs(positive - TWO_PI) <= EPSILON) 0.0 else positive
    }
}

/**
 * Pure JVM policy deciding when to advertise `capabilities.pencilKit` on Android:
 * enabled on tablets, unfolded/half-opened foldables (`>= 600dp`), or any Android device
 * with stylus hardware (S Pen, USI, Bluetooth stylus).
 */
object NativeInkDeviceSupportPolicy {
    fun supportsNativeInk(
        layoutProfile: DeviceLayoutProfile,
        hasStylusHardware: Boolean = false,
    ): Boolean = layoutProfile.isTabletOrExpanded || hasStylusHardware
}

/** Pointer tool classification mapped from `MotionEvent.getToolType(pointerIndex)`. */
enum class NativeInkPointerToolType {
    STYLUS,
    ERASER,
    FINGER,
    MOUSE,
    UNKNOWN,
}

/** Result of evaluating a touch/stylus event against palm rejection & drawing policy. */
enum class NativeInkPointerDecision {
    ACCEPT_DRAW,
    ACCEPT_ERASER,
    REJECT_PALM,
    REJECT_POLICY,
}

/**
 * Pure JVM palm rejection & stylus-priority policy shared between `:app` touch handling and `:core:test`.
 */
object NativeInkPalmRejectionPolicy {
    const val DEFAULT_PALM_COOLDOWN_MS: Long = 500L
    const val DEFAULT_PALM_TOUCH_MAJOR_DP: Float = 44f

    fun evaluate(
        drawingPolicy: NativeInkDrawingPolicy,
        toolType: NativeInkPointerToolType,
        isPalmFlagged: Boolean = false,
        hasActiveStylusStroke: Boolean = false,
        recentStylusEventAgeMs: Long? = null,
        touchMajorDp: Float = 0f,
        palmTouchMajorThresholdDp: Float = DEFAULT_PALM_TOUCH_MAJOR_DP,
        palmCooldownMs: Long = DEFAULT_PALM_COOLDOWN_MS,
    ): NativeInkPointerDecision {
        if (isPalmFlagged) {
            return NativeInkPointerDecision.REJECT_PALM
        }
        return when (toolType) {
            NativeInkPointerToolType.ERASER -> NativeInkPointerDecision.ACCEPT_ERASER
            NativeInkPointerToolType.STYLUS -> NativeInkPointerDecision.ACCEPT_DRAW
            NativeInkPointerToolType.FINGER,
            NativeInkPointerToolType.UNKNOWN,
            -> {
                if (drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY) {
                    NativeInkPointerDecision.REJECT_POLICY
                } else if (hasActiveStylusStroke) {
                    NativeInkPointerDecision.REJECT_PALM
                } else if (recentStylusEventAgeMs != null &&
                    recentStylusEventAgeMs >= 0L &&
                    recentStylusEventAgeMs < palmCooldownMs
                ) {
                    NativeInkPointerDecision.REJECT_PALM
                } else if (touchMajorDp.isFinite() &&
                    palmTouchMajorThresholdDp > 0f &&
                    touchMajorDp >= palmTouchMajorThresholdDp
                ) {
                    NativeInkPointerDecision.REJECT_PALM
                } else {
                    NativeInkPointerDecision.ACCEPT_DRAW
                }
            }

            NativeInkPointerToolType.MOUSE -> {
                if (drawingPolicy == NativeInkDrawingPolicy.PENCIL_ONLY) {
                    NativeInkPointerDecision.REJECT_POLICY
                } else {
                    NativeInkPointerDecision.ACCEPT_DRAW
                }
            }
        }
    }
}

/**
 * Strictly in-memory, bounded undo/redo history for immutable stroke snapshots.
 * Never persisted to disk; call [clear] on Cancel, Done, or App Lock.
 */
class NativeInkHistoryStack<T>(
    private val maxSteps: Int = NativeInkLimits.MAX_UNDO_HISTORY,
) {
    private val undoStack = ArrayDeque<List<T>>()
    private val redoStack = ArrayDeque<List<T>>()
    private var current: List<T> = emptyList()

    val currentItems: List<T>
        get() = current

    val canUndo: Boolean
        get() = undoStack.isNotEmpty()

    val canRedo: Boolean
        get() = redoStack.isNotEmpty()

    val undoDepth: Int
        get() = undoStack.size

    /** Initializes [current] to [baseline] with empty undo/redo stacks (used when loading saved strokes). */
    fun resetBaseline(baseline: List<T>) {
        undoStack.clear()
        redoStack.clear()
        current = baseline.toList()
    }

    fun commit(nextItems: List<T>) {
        if (nextItems == current) return
        undoStack.addLast(current)
        while (undoStack.size > maxSteps.coerceAtLeast(1)) {
            undoStack.removeFirst()
        }
        redoStack.clear()
        current = nextItems.toList()
    }

    fun undo(): List<T>? {
        if (undoStack.isEmpty()) return null
        redoStack.addLast(current)
        current = undoStack.removeLast()
        return current
    }

    fun redo(): List<T>? {
        if (redoStack.isEmpty()) return null
        undoStack.addLast(current)
        current = redoStack.removeLast()
        return current
    }

    /** Wipes all current items and undo/redo history immediately from memory. */
    fun clearAll() {
        undoStack.clear()
        redoStack.clear()
        current = emptyList()
    }
}
