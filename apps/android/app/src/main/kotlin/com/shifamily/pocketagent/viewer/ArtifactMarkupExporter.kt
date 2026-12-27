package com.shifamily.pocketagent.viewer

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorSpace
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.pdf.PdfDocument
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.Base64
import androidx.ink.rendering.android.canvas.CanvasStrokeRenderer
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookLimits
import com.shifamily.pocketagent.core.QuickLookMimeAllowlist
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookRequestValidator
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.ink.CapturedInkStroke
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.max
import kotlin.math.roundToInt

/** Canvas size (in px) captured while authoring Jetpack Ink strokes on a preview surface. */
data class MarkupCanvasSizePx(
    val widthPx: Int,
    val heightPx: Int,
) {
    val isValid: Boolean
        get() = widthPx > 0 && heightPx > 0
}

/**
 * Purely in-memory Jetpack Ink markup compositor for `NativeArtifactViewerScreen` (PA-378).
 *
 * Composites authored Jetpack Ink strokes onto images (PNG / JPEG) or multi-page PDFs
 * strictly in RAM, enforcing [QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES] (12 MiB) and
 * magic-byte signatures compatible with `apps/web/src/agent/quick-look.ts`.
 * Never writes annotated output to disk.
 */
object ArtifactMarkupExporter {

    private const val MAX_IMAGE_EDGE_PX = 3072
    private val IMAGE_SCALE_FALLBACKS = doubleArrayOf(1.0, 0.75, 0.55, 0.4)
    private val JPEG_QUALITY_FALLBACKS = intArrayOf(90, 78, 65, 52)
    private val PDF_RENDER_SCALES = floatArrayOf(1.75f, 1.35f, 1.0f, 0.75f)
    private const val PDF_MAX_RENDER_EDGE_PX = 2048

    fun export(
        request: QuickLookRequest,
        stagedFile: File,
        strokesByPage: Map<Int, List<CapturedInkStroke>>,
        canvasSizeByPage: Map<Int, MarkupCanvasSizePx>,
        renderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create(),
    ): QuickLookResultPayload {
        val nonEmptyPages = strokesByPage.filterValues { it.isNotEmpty() }
        if (nonEmptyPages.isEmpty()) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.UNMODIFIED)
        }
        return when {
            QuickLookMimeAllowlist.isPdf(request.mimeType) -> exportAnnotatedPdf(
                request = request,
                stagedFile = stagedFile,
                strokesByPage = nonEmptyPages,
                canvasSizeByPage = canvasSizeByPage,
                renderer = renderer,
            )

            QuickLookMimeAllowlist.isImage(request.mimeType) -> exportAnnotatedImage(
                request = request,
                stagedFile = stagedFile,
                strokes = nonEmptyPages[0].orEmpty(),
                canvasSize = canvasSizeByPage[0],
                renderer = renderer,
            )

            else -> QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.UNAVAILABLE)
        }
    }

    internal fun exportAnnotatedImage(
        request: QuickLookRequest,
        stagedFile: File,
        strokes: List<CapturedInkStroke>,
        canvasSize: MarkupCanvasSizePx?,
        renderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create(),
    ): QuickLookResultPayload {
        if (strokes.isEmpty()) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.UNMODIFIED)
        }
        val baseBitmap = decodeBoundedImageFile(stagedFile, MAX_IMAGE_EDGE_PX)
            ?: return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)

        val outputMime = QuickLookMimeAllowlist.annotatedOutputMimeType(request.mimeType)
        val outputFilename = QuickLookRequestValidator.annotatedFilename(request.filename, outputMime)
        val srgb = ColorSpace.get(ColorSpace.Named.SRGB)

        try {
            for (scale in IMAGE_SCALE_FALLBACKS) {
                val targetW = max(1, (baseBitmap.width * scale).roundToInt())
                val targetH = max(1, (baseBitmap.height * scale).roundToInt())
                val composited = try {
                    Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888, false, srgb)
                } catch (_: OutOfMemoryError) {
                    continue
                }
                try {
                    val canvas = Canvas(composited)
                    canvas.drawColor(Color.WHITE)
                    canvas.drawBitmap(baseBitmap, null, Rect(0, 0, targetW, targetH), null)
                    drawMappedStrokes(
                        canvas = canvas,
                        strokes = strokes,
                        canvasSize = canvasSize,
                        targetWidthPx = targetW.toFloat(),
                        targetHeightPx = targetH.toFloat(),
                        renderer = renderer,
                    )

                    val encoded = if (outputMime == "image/jpeg") {
                        compressJpegUnderCap(composited)
                    } else {
                        compressPngUnderCap(composited)
                    }
                    if (encoded != null &&
                        QuickLookRequestValidator.hasValidAnnotatedSignature(encoded, outputMime)
                    ) {
                        return QuickLookResultPayload.doneAnnotated(
                            requestId = request.requestId,
                            filename = outputFilename,
                            mimeType = outputMime,
                            dataBase64 = Base64.encodeToString(encoded, Base64.NO_WRAP),
                            byteLength = encoded.size,
                            createdAt = QuickLookRequestValidator.formatIso8601(),
                        )
                    }
                } finally {
                    if (!composited.isRecycled) composited.recycle()
                }
            }
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.TOO_LARGE)
        } catch (_: Throwable) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)
        } finally {
            if (!baseBitmap.isRecycled) baseBitmap.recycle()
        }
    }

    internal fun exportAnnotatedPdf(
        request: QuickLookRequest,
        stagedFile: File,
        strokesByPage: Map<Int, List<CapturedInkStroke>>,
        canvasSizeByPage: Map<Int, MarkupCanvasSizePx>,
        renderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create(),
    ): QuickLookResultPayload {
        if (strokesByPage.values.all { it.isEmpty() }) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.UNMODIFIED)
        }
        val pfd = try {
            ParcelFileDescriptor.open(stagedFile, ParcelFileDescriptor.MODE_READ_ONLY)
        } catch (_: Exception) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)
        }

        val pdfRenderer = try {
            PdfRenderer(pfd)
        } catch (_: Exception) {
            try {
                pfd.close()
            } catch (_: Exception) {
            }
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)
        }

        val outputFilename = QuickLookRequestValidator.annotatedFilename(request.filename, "application/pdf")
        try {
            val pageCount = pdfRenderer.pageCount
            if (pageCount <= 0) {
                return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)
            }

            for (renderScale in PDF_RENDER_SCALES) {
                val outDoc = PdfDocument()
                try {
                    for (pageIdx in 0 until pageCount) {
                        pdfRenderer.openPage(pageIdx).use { srcPage ->
                            val ptW = max(1, srcPage.width)
                            val ptH = max(1, srcPage.height)
                            val longestPt = max(ptW, ptH).toFloat()
                            val cappedScale = minOf(renderScale, PDF_MAX_RENDER_EDGE_PX / longestPt)
                            val bmpW = max(1, (ptW * cappedScale).roundToInt())
                            val bmpH = max(1, (ptH * cappedScale).roundToInt())

                            val pageBmp = Bitmap.createBitmap(bmpW, bmpH, Bitmap.Config.ARGB_8888)
                            try {
                                val bmpCanvas = Canvas(pageBmp)
                                bmpCanvas.drawColor(Color.WHITE)
                                srcPage.render(pageBmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_PRINT)

                                val pageStrokes = strokesByPage[pageIdx].orEmpty()
                                if (pageStrokes.isNotEmpty()) {
                                    drawMappedStrokes(
                                        canvas = bmpCanvas,
                                        strokes = pageStrokes,
                                        canvasSize = canvasSizeByPage[pageIdx],
                                        targetWidthPx = bmpW.toFloat(),
                                        targetHeightPx = bmpH.toFloat(),
                                        renderer = renderer,
                                    )
                                }

                                val pageInfo = PdfDocument.PageInfo.Builder(ptW, ptH, pageIdx + 1).create()
                                val destPage = outDoc.startPage(pageInfo)
                                destPage.canvas.drawColor(Color.WHITE)
                                destPage.canvas.drawBitmap(pageBmp, null, Rect(0, 0, ptW, ptH), null)
                                outDoc.finishPage(destPage)
                            } finally {
                                if (!pageBmp.isRecycled) pageBmp.recycle()
                            }
                        }
                    }

                    val baos = ByteArrayOutputStream()
                    outDoc.writeTo(baos)
                    val pdfBytes = baos.toByteArray()
                    if (QuickLookRequestValidator.hasValidAnnotatedSignature(pdfBytes, "application/pdf")) {
                        return QuickLookResultPayload.doneAnnotated(
                            requestId = request.requestId,
                            filename = outputFilename,
                            mimeType = "application/pdf",
                            dataBase64 = Base64.encodeToString(pdfBytes, Base64.NO_WRAP),
                            byteLength = pdfBytes.size,
                            createdAt = QuickLookRequestValidator.formatIso8601(),
                        )
                    }
                } finally {
                    outDoc.close()
                }
            }
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.TOO_LARGE)
        } catch (_: Throwable) {
            return QuickLookResultPayload.cancelled(request.requestId, QuickLookCancelReason.FAILED)
        } finally {
            try {
                pdfRenderer.close()
            } catch (_: Exception) {
            }
            try {
                pfd.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun drawMappedStrokes(
        canvas: Canvas,
        strokes: List<CapturedInkStroke>,
        canvasSize: MarkupCanvasSizePx?,
        targetWidthPx: Float,
        targetHeightPx: Float,
        renderer: CanvasStrokeRenderer,
    ) {
        val sx = if (canvasSize != null && canvasSize.isValid) {
            targetWidthPx / canvasSize.widthPx.toFloat()
        } else {
            1f
        }
        val sy = if (canvasSize != null && canvasSize.isValid) {
            targetHeightPx / canvasSize.heightPx.toFloat()
        } else {
            1f
        }
        val transform = Matrix().apply { postScale(sx, sy) }
        for (item in strokes) {
            renderer.draw(
                canvas = canvas,
                stroke = item.stroke,
                strokeToScreenTransform = transform,
            )
        }
    }

    private fun compressPngUnderCap(bitmap: Bitmap): ByteArray? {
        val out = ByteArrayOutputStream()
        if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) return null
        val bytes = out.toByteArray()
        return if (QuickLookRequestValidator.isWithinAnnotatedReturnCap(bytes.size)) bytes else null
    }

    private fun compressJpegUnderCap(bitmap: Bitmap): ByteArray? {
        for (q in JPEG_QUALITY_FALLBACKS) {
            val out = ByteArrayOutputStream()
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, q, out)) return null
            val bytes = out.toByteArray()
            if (QuickLookRequestValidator.isWithinAnnotatedReturnCap(bytes.size)) {
                return bytes
            }
        }
        return null
    }

    internal fun decodeBoundedImageFile(file: File, maxEdgePx: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        val rawW = bounds.outWidth
        val rawH = bounds.outHeight
        if (rawW <= 0 || rawH <= 0) return null

        var sample = 1
        while ((rawW / (sample * 2)) >= maxEdgePx || (rawH / (sample * 2)) >= maxEdgePx) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = BitmapFactory.decodeFile(file.absolutePath, opts) ?: return null
        val longest = max(decoded.width, decoded.height)
        if (longest <= maxEdgePx) return decoded

        val ratio = maxEdgePx.toFloat() / longest.toFloat()
        val dstW = max(1, (decoded.width * ratio).roundToInt())
        val dstH = max(1, (decoded.height * ratio).roundToInt())
        val scaled = Bitmap.createScaledBitmap(decoded, dstW, dstH, true)
        if (scaled !== decoded && !decoded.isRecycled) {
            decoded.recycle()
        }
        return scaled
    }
}
