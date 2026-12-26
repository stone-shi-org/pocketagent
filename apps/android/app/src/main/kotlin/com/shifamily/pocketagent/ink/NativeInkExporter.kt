package com.shifamily.pocketagent.ink

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorSpace
import android.graphics.Matrix
import android.os.SystemClock
import android.util.Base64
import androidx.ink.rendering.android.canvas.CanvasStrokeRenderer
import androidx.ink.strokes.Stroke
import androidx.ink.strokes.StrokeInput
import com.shifamily.pocketagent.core.NativeInkBackground
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkExportGeometry
import com.shifamily.pocketagent.core.NativeInkLimits
import com.shifamily.pocketagent.core.NativeInkNormalizer
import com.shifamily.pocketagent.core.NativeInkRawPoint
import com.shifamily.pocketagent.core.NativeInkRawStroke
import com.shifamily.pocketagent.core.NativeInkRect
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.NativeInkSize
import com.shifamily.pocketagent.core.NativeInkVectorPayload
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Immutable in-memory record pairing a Jetpack Ink [Stroke] with its tool metadata. */
data class CapturedInkStroke(
    val stroke: Stroke,
    val inkType: String,
    val createdAtEpochMs: Long,
)

/**
 * Purely in-memory exporter turning finalized Jetpack Ink [Stroke]s into a high-DPI 8-bit sRGB PNG
 * (raw base64 payload) plus optional normalized vector stroke JSON.
 *
 * Raw drawings and rendered bitmaps live strictly in RAM and are NEVER written to disk.
 */
object NativeInkExporter {

    fun export(
        strokes: List<CapturedInkStroke>,
        canvasWidthPx: Int,
        canvasHeightPx: Int,
        viewDensity: Float,
        request: NativeInkRequest,
        renderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create(),
    ): NativeInkResultPayload {
        val startNanos = SystemClock.elapsedRealtimeNanos()
        if (strokes.isEmpty()) {
            return NativeInkResultPayload.cancelled(request.requestId, NativeInkCancelReason.EMPTY)
        }

        val safeDensity = if (viewDensity.isFinite() && viewDensity > 0f) viewDensity.toDouble() else 2.0
        val drawingBoundsPt = computeDrawingBoundsPt(strokes, safeDensity)
            ?: return NativeInkResultPayload.cancelled(request.requestId, NativeInkCancelReason.EMPTY)

        val effectiveCanvasWidthPt = if (canvasWidthPx > 0) {
            canvasWidthPx.toDouble() / safeDensity
        } else {
            request.canvasWidthPt ?: max(drawingBoundsPt.maxX, 1.0)
        }
        val effectiveCanvasHeightPt = if (canvasHeightPx > 0) {
            canvasHeightPx.toDouble() / safeDensity
        } else {
            request.canvasHeightPt ?: max(drawingBoundsPt.maxY, 1.0)
        }
        val inkCanvasSize = NativeInkSize(effectiveCanvasWidthPt, effectiveCanvasHeightPt)

        val initialPlan = NativeInkExportGeometry.computeExportPlan(
            drawingBounds = drawingBoundsPt,
            canvasSize = inkCanvasSize,
            requestedScale = request.scale,
            displayScale = safeDensity,
        ) ?: return NativeInkResultPayload.cancelled(request.requestId, NativeInkCancelReason.EMPTY)

        var chosenScale = initialPlan.scale
        var pngBytes: ByteArray? = null
        val candidateScales = NativeInkExportGeometry.buildScaleFallbacks(initialPlan.scale)

        for (scale in candidateScales) {
            val widthPx = min(
                NativeInkLimits.MAX_PIXEL_DIMENSION,
                max(1, (initialPlan.cropRect.width * scale).roundToInt()),
            )
            val heightPx = min(
                NativeInkLimits.MAX_PIXEL_DIMENSION,
                max(1, (initialPlan.cropRect.height * scale).roundToInt()),
            )
            val rendered = renderSrgbPng(
                strokes = strokes,
                cropRectPt = initialPlan.cropRect,
                widthPx = widthPx,
                heightPx = heightPx,
                exportScale = scale,
                viewDensity = safeDensity,
                background = request.background,
                renderer = renderer,
            )
            if (rendered != null) {
                pngBytes = rendered
                chosenScale = scale
                if (rendered.size <= NativeInkLimits.MAX_PNG_BYTES) {
                    break
                }
            }
        }

        val finalPng = pngBytes
        if (finalPng == null || finalPng.isEmpty() || finalPng.size > NativeInkLimits.MAX_PNG_BYTES) {
            return NativeInkResultPayload.cancelled(request.requestId, NativeInkCancelReason.FAILED)
        }

        val finalWidthPx = min(
            NativeInkLimits.MAX_PIXEL_DIMENSION,
            max(1, (initialPlan.cropRect.width * chosenScale).roundToInt()),
        )
        val finalHeightPx = min(
            NativeInkLimits.MAX_PIXEL_DIMENSION,
            max(1, (initialPlan.cropRect.height * chosenScale).roundToInt()),
        )

        var totalPoints = 0
        var vectorPayload: NativeInkVectorPayload? = null
        if (request.includeVectorStrokes) {
            val rawStrokes = extractRawStrokes(strokes, safeDensity)
            val normalized = NativeInkNormalizer.normalize(
                strokes = rawStrokes,
                canvasSize = inkCanvasSize,
                boundsPt = initialPlan.cropRect,
            )
            vectorPayload = normalized.vector
            totalPoints = normalized.totalPoints
        } else {
            for (item in strokes) {
                totalPoints += item.stroke.inputs.size
            }
        }

        val elapsedMs = NativeInkNormalizer.round(
            max(0.0, (SystemClock.elapsedRealtimeNanos() - startNanos) / 1_000_000.0),
            places = 2,
        )

        return NativeInkResultPayload.done(
            requestId = request.requestId,
            pngBase64 = Base64.encodeToString(finalPng, Base64.NO_WRAP),
            widthPx = finalWidthPx,
            heightPx = finalHeightPx,
            scale = NativeInkNormalizer.round(chosenScale, 3),
            canvasWidthPt = NativeInkNormalizer.round(effectiveCanvasWidthPt, 2),
            canvasHeightPt = NativeInkNormalizer.round(effectiveCanvasHeightPt, 2),
            boundsPt = initialPlan.cropRect,
            strokeCount = strokes.size,
            pointCount = totalPoints,
            exportDurationMs = elapsedMs,
            background = request.background,
            createdAt = NativeInkNormalizer.formatIso8601(System.currentTimeMillis()),
            vector = vectorPayload,
        )
    }

    private fun computeDrawingBoundsPt(
        strokes: List<CapturedInkStroke>,
        density: Double,
    ): NativeInkRect? {
        var minX = Double.POSITIVE_INFINITY
        var minY = Double.POSITIVE_INFINITY
        var maxX = Double.NEGATIVE_INFINITY
        var maxY = Double.NEGATIVE_INFINITY

        val scratch = StrokeInput()
        for (item in strokes) {
            val box = item.stroke.shape.computeBoundingBox()
            if (box != null) {
                minX = min(minX, box.xMin.toDouble() / density)
                minY = min(minY, box.yMin.toDouble() / density)
                maxX = max(maxX, box.xMax.toDouble() / density)
                maxY = max(maxY, box.yMax.toDouble() / density)
            } else {
                val halfSize = (item.stroke.brush.size.toDouble() / density) / 2.0
                val inputs = item.stroke.inputs
                for (i in 0 until inputs.size) {
                    inputs.populate(i, scratch)
                    val x = scratch.x.toDouble() / density
                    val y = scratch.y.toDouble() / density
                    minX = min(minX, x - halfSize)
                    minY = min(minY, y - halfSize)
                    maxX = max(maxX, x + halfSize)
                    maxY = max(maxY, y + halfSize)
                }
            }
        }

        if (!minX.isFinite() || !minY.isFinite() || !maxX.isFinite() || !maxY.isFinite()) {
            return null
        }
        val width = maxX - minX
        val height = maxY - minY
        return NativeInkRect(
            x = minX,
            y = minY,
            width = if (width > 0.0) width else 1.0,
            height = if (height > 0.0) height else 1.0,
        )
    }

    private fun renderSrgbPng(
        strokes: List<CapturedInkStroke>,
        cropRectPt: NativeInkRect,
        widthPx: Int,
        heightPx: Int,
        exportScale: Double,
        viewDensity: Double,
        background: NativeInkBackground,
        renderer: CanvasStrokeRenderer,
    ): ByteArray? {
        val srgb = ColorSpace.get(ColorSpace.Named.SRGB)
        val bitmap = try {
            Bitmap.createBitmap(
                widthPx,
                heightPx,
                Bitmap.Config.ARGB_8888,
                background == NativeInkBackground.TRANSPARENT,
                srgb,
            )
        } catch (_: OutOfMemoryError) {
            return null
        }

        return try {
            val canvas = Canvas(bitmap)
            if (background == NativeInkBackground.WHITE) {
                canvas.drawColor(Color.WHITE)
            }

            val scaleFactor = (exportScale / viewDensity).toFloat()
            val tx = (-cropRectPt.x * exportScale).toFloat()
            val ty = (-cropRectPt.y * exportScale).toFloat()
            val strokeToExport = Matrix().apply {
                postScale(scaleFactor, scaleFactor)
                postTranslate(tx, ty)
            }

            for (item in strokes) {
                renderer.draw(
                    canvas = canvas,
                    stroke = item.stroke,
                    strokeToScreenTransform = strokeToExport,
                )
            }

            val out = ByteArrayOutputStream(32 * 1024)
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) {
                null
            } else {
                out.toByteArray()
            }
        } finally {
            bitmap.recycle()
        }
    }

    private fun extractRawStrokes(
        strokes: List<CapturedInkStroke>,
        density: Double,
    ): List<NativeInkRawStroke> {
        val result = ArrayList<NativeInkRawStroke>(strokes.size)
        val scratch = StrokeInput()

        for (item in strokes) {
            val brush = item.stroke.brush
            val argb = brush.colorIntArgb
            val alpha = ((argb ushr 24) and 0xFF) / 255.0
            val red = ((argb ushr 16) and 0xFF) / 255.0
            val green = ((argb ushr 8) and 0xFF) / 255.0
            val blue = (argb and 0xFF) / 255.0
            val brushWidthPt = (brush.size.toDouble() / density).coerceIn(0.5, 256.0)

            val inputs = item.stroke.inputs
            val points = ArrayList<NativeInkRawPoint>(inputs.size)
            for (i in 0 until inputs.size) {
                inputs.populate(i, scratch)
                val pressure = NativeInkNormalizer.normalizeJetpackInkPressure(
                    rawPressure = scratch.pressure.toDouble(),
                    hasPressure = scratch.hasPressure,
                )
                val spherical = NativeInkNormalizer.jetpackInkTiltOrientationToSpherical(
                    tiltRadians = if (scratch.hasTilt) scratch.tiltRadians.toDouble() else -1.0,
                    orientationRadians = if (scratch.hasOrientation) scratch.orientationRadians.toDouble() else -1.0,
                )
                points.add(
                    NativeInkRawPoint(
                        xPt = scratch.x.toDouble() / density,
                        yPt = scratch.y.toDouble() / density,
                        pressure = pressure,
                        altitudeRad = spherical.altitudeRad,
                        azimuthRad = spherical.azimuthRad,
                        widthPt = brushWidthPt,
                        opacity = alpha,
                        timeOffsetSec = scratch.elapsedTimeMillis.toDouble() / 1000.0,
                    ),
                )
            }

            result.add(
                NativeInkRawStroke(
                    inkType = item.inkType,
                    red = red,
                    green = green,
                    blue = blue,
                    alpha = alpha,
                    createdAtEpochMs = item.createdAtEpochMs,
                    points = points,
                ),
            )
        }
        return result
    }
}
