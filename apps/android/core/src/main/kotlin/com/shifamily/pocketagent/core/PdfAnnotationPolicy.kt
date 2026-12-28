package com.shifamily.pocketagent.core

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- PDF Page Metrics & Coordinate Normalization (PA-382, mirrors iOS PA-355) ----

/**
 * Intrinsic dimensions and orientation of a single PDF page in PDF points (1/72 inch,
 * top-left origin matching `PdfRenderer` and PocketAgent `InkNotebookPageData`).
 */
@Serializable
data class PdfPageMetrics(
    val pageNumber: Int,
    val widthPt: Double,
    val heightPt: Double,
    val rotationDegrees: Int = 0,
) {
    val normalizedRotationDegrees: Int
        get() = normalizeRotationDegrees(rotationDegrees)

    val isValid: Boolean
        get() = pageNumber >= 1 &&
            widthPt.isFinite() && widthPt > 0.0 && widthPt <= PdfAnnotationLimits.MAX_PAGE_DIM_PT &&
            heightPt.isFinite() && heightPt > 0.0 && heightPt <= PdfAnnotationLimits.MAX_PAGE_DIM_PT

    companion object {
        fun normalizeRotationDegrees(raw: Int): Int {
            val snapped = ((raw % 360) + 360) % 360
            return when {
                snapped in 45..134 -> 90
                snapped in 135..224 -> 180
                snapped in 225..314 -> 270
                else -> 0
            }
        }
    }
}

/** Normalized `[0, 1]` PDF page coordinates (top-left origin in upright page space). */
@Serializable
data class PdfPointNormalized(
    val x: Double,
    val y: Double,
)

/** Absolute PDF page coordinates in points (`[0, widthPt] x [0, heightPt]`, top-left origin). */
@Serializable
data class PdfPointPt(
    val xPt: Double,
    val yPt: Double,
)

/** Rendered Android view pixel coordinates on a page overlay surface. */
data class PdfViewPointPx(
    val xPx: Float,
    val yPx: Float,
)

/** Rendered viewport dimensions and optional zoom/pan transform for a single PDF page overlay. */
data class PdfViewportGeometry(
    val viewportWidthPx: Float,
    val viewportHeightPx: Float,
    val zoomScale: Float = 1f,
    val panXPx: Float = 0f,
    val panYPx: Float = 0f,
) {
    val isValid: Boolean
        get() = viewportWidthPx.isFinite() && viewportWidthPx > 0f &&
            viewportHeightPx.isFinite() && viewportHeightPx > 0f &&
            zoomScale.isFinite() && zoomScale > 0f &&
            panXPx.isFinite() && panYPx.isFinite()
}

/**
 * Pure-JVM bidirectional coordinate transforms between Android overlay view pixels,
 * normalized `[0, 1]` PDF page space, and absolute PDF page points (`pt`), supporting
 * arbitrary zoom scales, pan offsets, and 0°/90°/180°/270° page rotations.
 */
object PdfPageCoordinateTransform {

    /**
     * Converts a view pixel point `(xPx, yPx)` into normalized upright PDF page coordinates.
     * When [clampToUnit] is `true`, clamps to `[0.0, 1.0]` (matching `.annotations/` v1 ink).
     */
    fun viewPxToNormalized(
        xPx: Float,
        yPx: Float,
        viewport: PdfViewportGeometry,
        rotationDegrees: Int = 0,
        clampToUnit: Boolean = true,
    ): PdfPointNormalized? {
        if (!viewport.isValid || !xPx.isFinite() || !yPx.isFinite()) return null
        val scaledW = viewport.viewportWidthPx.toDouble() * viewport.zoomScale.toDouble()
        val scaledH = viewport.viewportHeightPx.toDouble() * viewport.zoomScale.toDouble()
        if (scaledW <= 0.0 || scaledH <= 0.0) return null

        val rawU = (xPx.toDouble() - viewport.panXPx.toDouble()) / scaledW
        val rawV = (yPx.toDouble() - viewport.panYPx.toDouble()) / scaledH
        val (uprightX, uprightY) = unrotateNormalized(rawU, rawV, rotationDegrees)

        val finalX = if (clampToUnit) uprightX.coerceIn(0.0, 1.0) else uprightX.coerceIn(-1.0, 2.0)
        val finalY = if (clampToUnit) uprightY.coerceIn(0.0, 1.0) else uprightY.coerceIn(-1.0, 2.0)
        return PdfPointNormalized(
            x = NativeInkNormalizer.round(finalX, 5),
            y = NativeInkNormalizer.round(finalY, 5),
        )
    }

    /** Converts normalized upright PDF page coordinates back into view pixel coordinates. */
    fun normalizedToViewPx(
        normX: Double,
        normY: Double,
        viewport: PdfViewportGeometry,
        rotationDegrees: Int = 0,
    ): PdfViewPointPx? {
        if (!viewport.isValid || !normX.isFinite() || !normY.isFinite()) return null
        val (rotU, rotV) = rotateNormalized(normX, normY, rotationDegrees)
        val scaledW = viewport.viewportWidthPx.toDouble() * viewport.zoomScale.toDouble()
        val scaledH = viewport.viewportHeightPx.toDouble() * viewport.zoomScale.toDouble()
        val xPx = (rotU * scaledW + viewport.panXPx.toDouble()).toFloat()
        val yPx = (rotV * scaledH + viewport.panYPx.toDouble()).toFloat()
        if (!xPx.isFinite() || !yPx.isFinite()) return null
        return PdfViewPointPx(xPx = xPx, yPx = yPx)
    }

    /** Converts normalized `[0, 1]` page coordinates to absolute PDF points `(xPt, yPt)`. */
    fun normalizedToPdfPt(
        normX: Double,
        normY: Double,
        page: PdfPageMetrics,
    ): PdfPointPt? {
        if (!page.isValid || !normX.isFinite() || !normY.isFinite()) return null
        val xPt = (normX * page.widthPt).coerceIn(
            PdfAnnotationLimits.COORD_MIN_PT,
            PdfAnnotationLimits.COORD_MAX_PT,
        )
        val yPt = (normY * page.heightPt).coerceIn(
            PdfAnnotationLimits.COORD_MIN_PT,
            PdfAnnotationLimits.COORD_MAX_PT,
        )
        return PdfPointPt(
            xPt = NativeInkNormalizer.round(xPt, 2),
            yPt = NativeInkNormalizer.round(yPt, 2),
        )
    }

    /** Converts absolute PDF points `(xPt, yPt)` into normalized `[0, 1]` page coordinates. */
    fun pdfPtToNormalized(
        xPt: Double,
        yPt: Double,
        page: PdfPageMetrics,
        clampToUnit: Boolean = true,
    ): PdfPointNormalized? {
        if (!page.isValid || !xPt.isFinite() || !yPt.isFinite()) return null
        val rawX = xPt / page.widthPt
        val rawY = yPt / page.heightPt
        val normX = if (clampToUnit) rawX.coerceIn(0.0, 1.0) else rawX.coerceIn(-1.0, 2.0)
        val normY = if (clampToUnit) rawY.coerceIn(0.0, 1.0) else rawY.coerceIn(-1.0, 2.0)
        return PdfPointNormalized(
            x = NativeInkNormalizer.round(normX, 5),
            y = NativeInkNormalizer.round(normY, 5),
        )
    }

    /** Direct view-pixel to PDF-point conversion through rotation-aware normalized space. */
    fun viewPxToPdfPt(
        xPx: Float,
        yPx: Float,
        viewport: PdfViewportGeometry,
        page: PdfPageMetrics,
        clampToPage: Boolean = true,
    ): PdfPointPt? {
        val norm = viewPxToNormalized(
            xPx = xPx,
            yPx = yPx,
            viewport = viewport,
            rotationDegrees = page.rotationDegrees,
            clampToUnit = clampToPage,
        ) ?: return null
        return normalizedToPdfPt(norm.x, norm.y, page)
    }

    /** Direct PDF-point to view-pixel conversion through rotation-aware normalized space. */
    fun pdfPtToViewPx(
        xPt: Double,
        yPt: Double,
        viewport: PdfViewportGeometry,
        page: PdfPageMetrics,
    ): PdfViewPointPx? {
        val norm = pdfPtToNormalized(xPt, yPt, page, clampToUnit = false) ?: return null
        return normalizedToViewPx(norm.x, norm.y, viewport, page.rotationDegrees)
    }

    /** Converts a stroke width in view pixels into PDF page points (`pt`). */
    fun widthPxToPdfPt(
        widthPx: Float,
        viewport: PdfViewportGeometry,
        page: PdfPageMetrics,
        maxWidthPt: Double = PdfAnnotationLimits.MAX_NOTEBOOK_STROKE_WIDTH_PT,
    ): Double {
        if (!widthPx.isFinite() || widthPx <= 0f || !viewport.isValid || !page.isValid) {
            return 2.0
        }
        val effectiveViewportWidth = viewport.viewportWidthPx.toDouble() * viewport.zoomScale.toDouble()
        val effectivePageWidth = if (page.normalizedRotationDegrees == 90 || page.normalizedRotationDegrees == 270) {
            page.heightPt
        } else {
            page.widthPt
        }
        val pt = widthPx.toDouble() * (effectivePageWidth / effectiveViewportWidth)
        return NativeInkNormalizer.round(pt.coerceIn(0.5, maxWidthPt), 2)
    }

    /** Converts a stroke width in PDF page points (`pt`) into view pixels. */
    fun widthPdfPtToPx(
        widthPt: Double,
        viewport: PdfViewportGeometry,
        page: PdfPageMetrics,
    ): Float {
        if (!widthPt.isFinite() || widthPt <= 0.0 || !viewport.isValid || !page.isValid) {
            return 4f
        }
        val effectiveViewportWidth = viewport.viewportWidthPx.toDouble() * viewport.zoomScale.toDouble()
        val effectivePageWidth = if (page.normalizedRotationDegrees == 90 || page.normalizedRotationDegrees == 270) {
            page.heightPt
        } else {
            page.widthPt
        }
        val px = widthPt * (effectiveViewportWidth / effectivePageWidth)
        return px.coerceIn(1.0, 512.0).toFloat()
    }

    /** Applies clockwise page rotation in normalized `[0, 1]` space (upright -> rotated view). */
    internal fun rotateNormalized(x: Double, y: Double, rotationDegrees: Int): Pair<Double, Double> =
        when (PdfPageMetrics.normalizeRotationDegrees(rotationDegrees)) {
            90 -> (1.0 - y) to x
            180 -> (1.0 - x) to (1.0 - y)
            270 -> y to (1.0 - x)
            else -> x to y
        }

    /** Inverts clockwise page rotation in normalized `[0, 1]` space (rotated view -> upright). */
    internal fun unrotateNormalized(u: Double, v: Double, rotationDegrees: Int): Pair<Double, Double> =
        when (PdfPageMetrics.normalizeRotationDegrees(rotationDegrees)) {
            90 -> v to (1.0 - u)
            180 -> (1.0 - u) to (1.0 - v)
            270 -> (1.0 - v) to u
            else -> u to v
        }
}

// ---- Stylus Hover Preview, Barrel-Button Gestures & Palm Rejection Policy ----

/** Tool modes available in the native PDF + Jetpack Ink annotator. */
enum class PdfAnnotationTool(val label: String) {
    PEN("Pen"),
    HIGHLIGHTER("Highlighter"),
    ERASER("Eraser"),
    SCROLL("Scroll"),
}

/** Hover cursor visual shape displayed beneath a hovering S Pen / USI stylus tip. */
enum class StylusHoverPreviewMode {
    NONE,
    PEN,
    HIGHLIGHTER,
    ERASER,
}

/** Configurable action for stylus barrel button (`MotionEvent.BUTTON_STYLUS_PRIMARY`). */
enum class StylusBarrelButtonMode(val label: String, val summary: String) {
    HOLD_ERASER_TAP_PALETTE(
        label = "Hold = Erase · Tap = Palette",
        summary = "Hold barrel button while touching to erase; quick-click while hovering to toggle quick palette.",
    ),
    TOGGLE_ERASER(
        label = "Tap = Toggle Eraser",
        summary = "Click barrel button to switch between active pen/highlighter and eraser.",
    ),
    TOGGLE_PALETTE(
        label = "Tap = Quick Palette",
        summary = "Click barrel button to open or close the floating stylus palette near the tip.",
    );

    fun next(): StylusBarrelButtonMode = when (this) {
        HOLD_ERASER_TAP_PALETTE -> TOGGLE_ERASER
        TOGGLE_ERASER -> TOGGLE_PALETTE
        TOGGLE_PALETTE -> HOLD_ERASER_TAP_PALETTE
    }
}

/** Hover event action mirrored from `MotionEvent.ACTION_HOVER_*` for pure-JVM testing. */
enum class StylusHoverAction {
    ENTER,
    MOVE,
    EXIT,
}

/** Bitmask constants matching `MotionEvent.BUTTON_STYLUS_PRIMARY` / `SECONDARY`. */
object StylusButtonBits {
    const val BUTTON_STYLUS_PRIMARY: Int = 1 shl 5   // 32 (MotionEvent.BUTTON_STYLUS_PRIMARY)
    const val BUTTON_STYLUS_SECONDARY: Int = 1 shl 6 // 64 (MotionEvent.BUTTON_STYLUS_SECONDARY)

    fun isPrimaryPressed(buttonState: Int): Boolean = (buttonState and BUTTON_STYLUS_PRIMARY) != 0
    fun isSecondaryPressed(buttonState: Int): Boolean = (buttonState and BUTTON_STYLUS_SECONDARY) != 0
}

/** Live hover state rendered as a translucent tip preview on the active PDF page. */
data class StylusHoverState(
    val isHovering: Boolean = false,
    val pageIndex: Int = -1,
    val xPx: Float = 0f,
    val yPx: Float = 0f,
    val distance: Float = 0f,
    val tiltRadians: Float = 0f,
    val orientationRadians: Float = 0f,
    val isBarrelButtonPressed: Boolean = false,
    val isSecondaryButtonPressed: Boolean = false,
    val previewMode: StylusHoverPreviewMode = StylusHoverPreviewMode.NONE,
) {
    companion object {
        val HIDDEN = StylusHoverState()
    }
}

/** Floating stylus quick-palette visibility and clamped anchor coordinates. */
data class StylusQuickPaletteState(
    val isOpen: Boolean = false,
    val pageIndex: Int = 0,
    val anchorXPx: Float = 0f,
    val anchorYPx: Float = 0f,
) {
    companion object {
        val CLOSED = StylusQuickPaletteState()
    }
}

/** Side-effect emitted by [StylusGestureController] when a barrel button gesture fires. */
enum class StylusBarrelAction {
    NONE,
    BEGIN_HOLD_ERASER,
    END_HOLD_ERASER,
    TOGGLE_QUICK_PALETTE,
    TOGGLE_ERASER_TOOL,
    UNDO_STROKE,
}

/** Routing decision for a touch-down event on a PDF page overlay. */
enum class StylusTouchDecision {
    DRAW,
    ERASE_HELD_BARREL,
    ERASE_TAIL,
    ERASE_TOOL,
    SCROLL_PASSTHROUGH,
    REJECT_PALM,
    REJECT_LOCKED,
}

/** Result returned by [StylusGestureController.onHoverEvent]. */
data class StylusHoverOutcome(
    val hoverState: StylusHoverState,
    val paletteState: StylusQuickPaletteState,
    val barrelAction: StylusBarrelAction,
    val effectiveTool: PdfAnnotationTool,
)

/**
 * Pure-JVM state machine coordinating S Pen / USI hover cursor preview, barrel-button
 * gestures (`BUTTON_STYLUS_PRIMARY` & `BUTTON_STYLUS_SECONDARY`), palm rejection,
 * stylus-only finger scroll passthrough, and fail-closed App Lock denial.
 */
class StylusGestureController(
    initialTool: PdfAnnotationTool = PdfAnnotationTool.PEN,
    initialDrawingPolicy: NativeInkDrawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
    initialBarrelMode: StylusBarrelButtonMode = StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE,
    private val tapMaxDurationMs: Long = DEFAULT_BARREL_TAP_MAX_MS,
) {
    var activeTool: PdfAnnotationTool = initialTool
        private set
    var lastInkTool: PdfAnnotationTool =
        if (initialTool == PdfAnnotationTool.HIGHLIGHTER) PdfAnnotationTool.HIGHLIGHTER else PdfAnnotationTool.PEN
        private set
    var drawingPolicy: NativeInkDrawingPolicy = initialDrawingPolicy
    var barrelButtonMode: StylusBarrelButtonMode = initialBarrelMode
    var isLocked: Boolean = false
        private set

    var hoverState: StylusHoverState = StylusHoverState.HIDDEN
        private set
    var paletteState: StylusQuickPaletteState = StylusQuickPaletteState.CLOSED
        private set
    var isTemporaryBarrelEraserActive: Boolean = false
        private set

    private var primaryButtonDown: Boolean = false
    private var primaryButtonDownAtMs: Long = 0L
    private var primaryButtonUsedForTouch: Boolean = false
    private var secondaryButtonDown: Boolean = false
    private var hasActiveStylusStroke: Boolean = false
    private var lastStylusEventTimeMs: Long? = null

    val effectiveTool: PdfAnnotationTool
        get() = if (isTemporaryBarrelEraserActive) PdfAnnotationTool.ERASER else activeTool

    fun setLocked(locked: Boolean) {
        isLocked = locked
        if (locked) {
            reset()
        }
    }

    fun selectTool(tool: PdfAnnotationTool) {
        if (isLocked) return
        activeTool = tool
        if (tool == PdfAnnotationTool.PEN || tool == PdfAnnotationTool.HIGHLIGHTER) {
            lastInkTool = tool
        }
        isTemporaryBarrelEraserActive = false
        refreshHoverPreviewMode()
    }

    fun dismissPalette() {
        paletteState = StylusQuickPaletteState.CLOSED
    }

    fun openPaletteAt(
        pageIndex: Int,
        xPx: Float,
        yPx: Float,
        viewportWidthPx: Float = 0f,
        viewportHeightPx: Float = 0f,
    ) {
        if (isLocked) return
        val clamped = clampPaletteAnchor(xPx, yPx, viewportWidthPx, viewportHeightPx)
        paletteState = StylusQuickPaletteState(
            isOpen = true,
            pageIndex = pageIndex,
            anchorXPx = clamped.xPx,
            anchorYPx = clamped.yPx,
        )
    }

    /** Processes `MotionEvent.ACTION_HOVER_ENTER/MOVE/EXIT` for stylus preview & barrel-button clicks. */
    fun onHoverEvent(
        action: StylusHoverAction,
        pageIndex: Int,
        xPx: Float,
        yPx: Float,
        toolType: NativeInkPointerToolType,
        buttonState: Int,
        distance: Float = 0f,
        tiltRadians: Float = 0f,
        orientationRadians: Float = 0f,
        eventTimeMs: Long = 0L,
        viewportWidthPx: Float = 0f,
        viewportHeightPx: Float = 0f,
    ): StylusHoverOutcome {
        if (isLocked) {
            reset()
            return StylusHoverOutcome(hoverState, paletteState, StylusBarrelAction.NONE, activeTool)
        }
        val isStylus = toolType == NativeInkPointerToolType.STYLUS || toolType == NativeInkPointerToolType.ERASER
        if (!isStylus) {
            return StylusHoverOutcome(hoverState, paletteState, StylusBarrelAction.NONE, effectiveTool)
        }
        lastStylusEventTimeMs = eventTimeMs

        if (action == StylusHoverAction.EXIT) {
            hoverState = StylusHoverState.HIDDEN
            primaryButtonDown = false
            secondaryButtonDown = false
            primaryButtonUsedForTouch = false
            isTemporaryBarrelEraserActive = false
            return StylusHoverOutcome(hoverState, paletteState, StylusBarrelAction.NONE, effectiveTool)
        }

        val primaryNow = StylusButtonBits.isPrimaryPressed(buttonState)
        val secondaryNow = StylusButtonBits.isSecondaryPressed(buttonState)
        var barrelAction = StylusBarrelAction.NONE

        if (primaryNow && !primaryButtonDown) {
            primaryButtonDown = true
            primaryButtonDownAtMs = eventTimeMs
            primaryButtonUsedForTouch = false
        } else if (!primaryNow && primaryButtonDown) {
            primaryButtonDown = false
            val durationMs = max(0L, eventTimeMs - primaryButtonDownAtMs)
            val wasQuickHoverTap = !primaryButtonUsedForTouch && durationMs <= tapMaxDurationMs
            primaryButtonUsedForTouch = false
            if (isTemporaryBarrelEraserActive) {
                isTemporaryBarrelEraserActive = false
                barrelAction = StylusBarrelAction.END_HOLD_ERASER
            } else if (wasQuickHoverTap) {
                barrelAction = handleQuickBarrelTap(
                    pageIndex = pageIndex,
                    xPx = xPx,
                    yPx = yPx,
                    viewportWidthPx = viewportWidthPx,
                    viewportHeightPx = viewportHeightPx,
                )
            }
        }

        if (secondaryNow && !secondaryButtonDown) {
            secondaryButtonDown = true
        } else if (!secondaryNow && secondaryButtonDown) {
            secondaryButtonDown = false
            if (barrelAction == StylusBarrelAction.NONE) {
                barrelAction = StylusBarrelAction.UNDO_STROKE
            }
        }

        val previewMode = resolveHoverPreviewMode(
            toolType = toolType,
            primaryButtonPressed = primaryNow,
        )
        hoverState = StylusHoverState(
            isHovering = true,
            pageIndex = pageIndex,
            xPx = if (xPx.isFinite()) xPx else 0f,
            yPx = if (yPx.isFinite()) yPx else 0f,
            distance = if (distance.isFinite()) distance.coerceIn(0f, 1f) else 0f,
            tiltRadians = if (tiltRadians.isFinite()) tiltRadians.coerceIn(0f, (PI / 2.0).toFloat()) else 0f,
            orientationRadians = if (orientationRadians.isFinite()) orientationRadians else 0f,
            isBarrelButtonPressed = primaryNow,
            isSecondaryButtonPressed = secondaryNow,
            previewMode = previewMode,
        )
        return StylusHoverOutcome(hoverState, paletteState, barrelAction, effectiveTool)
    }

    /** Handles hardware `KeyEvent.KEYCODE_STYLUS_BUTTON_PRIMARY` / `SECONDARY` presses. */
    fun onStylusKeyEvent(
        isPrimaryButton: Boolean,
        isDown: Boolean,
        eventTimeMs: Long,
        viewportWidthPx: Float = 0f,
        viewportHeightPx: Float = 0f,
    ): StylusBarrelAction {
        if (isLocked) {
            reset()
            return StylusBarrelAction.NONE
        }
        if (!isPrimaryButton) {
            return if (!isDown) StylusBarrelAction.UNDO_STROKE else StylusBarrelAction.NONE
        }
        if (isDown) {
            if (!primaryButtonDown) {
                primaryButtonDown = true
                primaryButtonDownAtMs = eventTimeMs
                primaryButtonUsedForTouch = false
                refreshHoverPreviewMode()
            }
            return StylusBarrelAction.NONE
        }
        val wasDown = primaryButtonDown
        primaryButtonDown = false
        val durationMs = max(0L, eventTimeMs - primaryButtonDownAtMs)
        val usedForTouch = primaryButtonUsedForTouch
        primaryButtonUsedForTouch = false
        if (isTemporaryBarrelEraserActive) {
            isTemporaryBarrelEraserActive = false
            refreshHoverPreviewMode()
            return StylusBarrelAction.END_HOLD_ERASER
        }
        if (!wasDown || usedForTouch || durationMs > tapMaxDurationMs) {
            refreshHoverPreviewMode()
            return StylusBarrelAction.NONE
        }
        val action = handleQuickBarrelTap(
            pageIndex = if (hoverState.pageIndex >= 0) hoverState.pageIndex else 0,
            xPx = hoverState.xPx,
            yPx = hoverState.yPx,
            viewportWidthPx = viewportWidthPx,
            viewportHeightPx = viewportHeightPx,
        )
        refreshHoverPreviewMode()
        return action
    }

    /** Evaluates `MotionEvent.ACTION_DOWN` against App Lock, palm rejection, barrel button, and scroll policy. */
    fun onTouchDown(
        toolType: NativeInkPointerToolType,
        buttonState: Int,
        isPalmFlagged: Boolean = false,
        touchMajorDp: Float = 0f,
        eventTimeMs: Long = 0L,
    ): StylusTouchDecision {
        if (isLocked) {
            reset()
            return StylusTouchDecision.REJECT_LOCKED
        }
        val isStylus = toolType == NativeInkPointerToolType.STYLUS || toolType == NativeInkPointerToolType.ERASER
        if (isStylus) {
            lastStylusEventTimeMs = eventTimeMs
            hoverState = StylusHoverState.HIDDEN
        }

        // Scroll mode lets finger drags scroll naturally while stylus still draws immediately!
        if (!isStylus && activeTool == PdfAnnotationTool.SCROLL) {
            return StylusTouchDecision.SCROLL_PASSTHROUGH
        }

        val recentAgeMs = lastStylusEventTimeMs?.let { max(0L, eventTimeMs - it) }
        val baseDecision = NativeInkPalmRejectionPolicy.evaluate(
            drawingPolicy = drawingPolicy,
            toolType = toolType,
            isPalmFlagged = isPalmFlagged,
            hasActiveStylusStroke = hasActiveStylusStroke,
            recentStylusEventAgeMs = if (isStylus) null else recentAgeMs,
            touchMajorDp = touchMajorDp,
        )

        return when (baseDecision) {
            NativeInkPointerDecision.REJECT_PALM -> StylusTouchDecision.REJECT_PALM

            NativeInkPointerDecision.REJECT_POLICY -> {
                // In PENCIL_ONLY mode, fingers pass straight through to LazyColumn for smooth PDF scrolling!
                if (toolType == NativeInkPointerToolType.FINGER || toolType == NativeInkPointerToolType.UNKNOWN) {
                    StylusTouchDecision.SCROLL_PASSTHROUGH
                } else {
                    StylusTouchDecision.SCROLL_PASSTHROUGH
                }
            }

            NativeInkPointerDecision.ACCEPT_ERASER -> {
                hasActiveStylusStroke = true
                StylusTouchDecision.ERASE_TAIL
            }

            NativeInkPointerDecision.ACCEPT_DRAW -> {
                if (isStylus) {
                    hasActiveStylusStroke = true
                }
                val primaryPressed = StylusButtonBits.isPrimaryPressed(buttonState) || primaryButtonDown
                if (isStylus && primaryPressed && barrelButtonMode == StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE) {
                    primaryButtonUsedForTouch = true
                    isTemporaryBarrelEraserActive = true
                    StylusTouchDecision.ERASE_HELD_BARREL
                } else if (activeTool == PdfAnnotationTool.ERASER) {
                    StylusTouchDecision.ERASE_TOOL
                } else {
                    StylusTouchDecision.DRAW
                }
            }
        }
    }

    /** Releases active stroke / temporary hold-to-erase state on `ACTION_UP` / `ACTION_CANCEL`. */
    fun onTouchUp(): StylusBarrelAction {
        hasActiveStylusStroke = false
        if (isTemporaryBarrelEraserActive) {
            isTemporaryBarrelEraserActive = false
            return StylusBarrelAction.END_HOLD_ERASER
        }
        return StylusBarrelAction.NONE
    }

    fun reset() {
        hoverState = StylusHoverState.HIDDEN
        paletteState = StylusQuickPaletteState.CLOSED
        primaryButtonDown = false
        secondaryButtonDown = false
        primaryButtonUsedForTouch = false
        isTemporaryBarrelEraserActive = false
        hasActiveStylusStroke = false
    }

    private fun handleQuickBarrelTap(
        pageIndex: Int,
        xPx: Float,
        yPx: Float,
        viewportWidthPx: Float,
        viewportHeightPx: Float,
    ): StylusBarrelAction = when (barrelButtonMode) {
        StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE,
        StylusBarrelButtonMode.TOGGLE_PALETTE,
        -> {
            if (paletteState.isOpen) {
                paletteState = StylusQuickPaletteState.CLOSED
            } else {
                val clamped = clampPaletteAnchor(xPx, yPx, viewportWidthPx, viewportHeightPx)
                paletteState = StylusQuickPaletteState(
                    isOpen = true,
                    pageIndex = pageIndex,
                    anchorXPx = clamped.xPx,
                    anchorYPx = clamped.yPx,
                )
            }
            StylusBarrelAction.TOGGLE_QUICK_PALETTE
        }

        StylusBarrelButtonMode.TOGGLE_ERASER -> {
            activeTool = if (activeTool == PdfAnnotationTool.ERASER) {
                lastInkTool
            } else {
                PdfAnnotationTool.ERASER
            }
            StylusBarrelAction.TOGGLE_ERASER_TOOL
        }
    }

    private fun resolveHoverPreviewMode(
        toolType: NativeInkPointerToolType,
        primaryButtonPressed: Boolean,
    ): StylusHoverPreviewMode {
        if (toolType == NativeInkPointerToolType.ERASER) return StylusHoverPreviewMode.ERASER
        if (primaryButtonPressed && barrelButtonMode == StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE) {
            return StylusHoverPreviewMode.ERASER
        }
        return when (activeTool) {
            PdfAnnotationTool.PEN -> StylusHoverPreviewMode.PEN
            PdfAnnotationTool.HIGHLIGHTER -> StylusHoverPreviewMode.HIGHLIGHTER
            PdfAnnotationTool.ERASER -> StylusHoverPreviewMode.ERASER
            PdfAnnotationTool.SCROLL -> StylusHoverPreviewMode.PEN
        }
    }

    private fun refreshHoverPreviewMode() {
        if (!hoverState.isHovering) return
        val nextMode = resolveHoverPreviewMode(
            toolType = NativeInkPointerToolType.STYLUS,
            primaryButtonPressed = primaryButtonDown,
        )
        hoverState = hoverState.copy(
            isBarrelButtonPressed = primaryButtonDown,
            previewMode = nextMode,
        )
    }

    companion object {
        const val DEFAULT_BARREL_TAP_MAX_MS: Long = 600L

        fun clampPaletteAnchor(
            xPx: Float,
            yPx: Float,
            viewportWidthPx: Float,
            viewportHeightPx: Float,
            marginPx: Float = 24f,
        ): PdfViewPointPx {
            val safeX = if (xPx.isFinite()) xPx else marginPx
            val safeY = if (yPx.isFinite()) yPx else marginPx
            val clampedX = if (viewportWidthPx.isFinite() && viewportWidthPx > marginPx * 2f) {
                safeX.coerceIn(marginPx, viewportWidthPx - marginPx)
            } else {
                max(0f, safeX)
            }
            val clampedY = if (viewportHeightPx.isFinite() && viewportHeightPx > marginPx * 2f) {
                safeY.coerceIn(marginPx, viewportHeightPx - marginPx)
            } else {
                max(0f, safeY)
            }
            return PdfViewPointPx(clampedX, clampedY)
        }
    }
}

// ---- Limits & Bridge Request / Result Models ----

object PdfAnnotationLimits {
    const val MAX_REQUEST_ID_LENGTH: Int = 128
    const val MAX_TITLE_LENGTH: Int = 160
    const val MAX_PDF_BYTES: Int = 50 * 1024 * 1024 // 50 MiB (matches server MAX_INK_NOTEBOOK_PDF_BYTES)
    const val MAX_PAGES: Int = 2_000
    const val MAX_PAGE_DIM_PT: Double = 20_000.0
    const val COORD_MIN_PT: Double = -1_000.0
    const val COORD_MAX_PT: Double = 21_000.0

    // Note annotations sidecar v1 limits (`packages/protocol/src/note-annotations.ts`)
    const val MAX_SIDECAR_INK_BYTES: Int = 100 * 1024
    const val MAX_SIDECAR_STROKES: Int = 500
    const val MAX_SIDECAR_POINTS_PER_STROKE: Int = 20_000
    const val MAX_SIDECAR_STROKE_WIDTH: Double = 128.0
    const val MAX_TARGET_REF_CHARS: Int = 500

    // Ink notebook page v2 limits (`packages/protocol/src/ink-notebook.ts`)
    const val MAX_NOTEBOOK_PAGE_BYTES: Int = 2 * 1024 * 1024
    const val MAX_NOTEBOOK_STROKES: Int = 5_000
    const val MAX_NOTEBOOK_TOMBSTONES: Int = 5_000
    const val MAX_NOTEBOOK_POINTS_PER_STROKE: Int = 20_000
    const val MAX_NOTEBOOK_STROKE_WIDTH_PT: Double = 256.0

    const val MAX_UNDO_STEPS: Int = 60
}

/** Persistence target for the native PDF + Jetpack Ink annotator. */
sealed class PdfAnnotationPersistenceTarget {
    abstract val vaultId: String
    abstract val pdfPath: String
    abstract val hostId: String?

    /**
     * PDF-backed Ink Notebook (`<name>.ink.md` + `<name>.ink/page-NNNN.json`) via
     * `GET/PUT [/h/<hostId>]/api/notes/vaults/:vaultId/notebooks/page`.
     */
    data class InkNotebook(
        override val vaultId: String,
        val notebookPath: String,
        override val pdfPath: String,
        override val hostId: String? = null,
    ) : PdfAnnotationPersistenceTarget()

    /**
     * Markdown note `.annotations/` sidecar (`<vault>/.annotations/<notePath>.json` +
     * `.annotations/<notePath>.ink/<annId>.json`) via
     * `GET/POST/PATCH/DELETE [/h/<hostId>]/api/notes/vaults/:vaultId/annotations`.
     */
    data class NoteSidecar(
        override val vaultId: String,
        val notePath: String,
        override val pdfPath: String,
        override val hostId: String? = null,
    ) : PdfAnnotationPersistenceTarget()
}

/** Validated request opening the native multi-page PDF + Jetpack Ink annotator. */
@Serializable
data class PdfAnnotatorOpenRequest(
    val requestId: String,
    val vaultId: String,
    val pdfPath: String,
    val notebookPath: String? = null,
    val notePath: String? = null,
    val hostId: String? = null,
    val initialPage: Int = 1,
    val title: String? = null,
    val drawingPolicy: NativeInkDrawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
) {
    /**
     * Resolves the explicit persistence target when [notebookPath] or [notePath] is provided.
     * When neither is supplied (standalone vault `.pdf`), the screen resolves/creates a
     * companion `<stem>.ink.md` notebook non-destructively.
     */
    fun explicitTarget(): PdfAnnotationPersistenceTarget? = when {
        !notebookPath.isNullOrBlank() -> PdfAnnotationPersistenceTarget.InkNotebook(
            vaultId = vaultId,
            notebookPath = notebookPath,
            pdfPath = pdfPath,
            hostId = hostId,
        )

        !notePath.isNullOrBlank() -> PdfAnnotationPersistenceTarget.NoteSidecar(
            vaultId = vaultId,
            notePath = notePath,
            pdfPath = pdfPath,
            hostId = hostId,
        )

        else -> null
    }
}

enum class PdfAnnotatorCancelReason(val wireValue: String) {
    USER("user"),
    LOCKED("locked"),
    UNAVAILABLE("unavailable"),
    BUSY("busy"),
    DISMISSED("dismissed"),
    UNAUTHORIZED("unauthorized"),
    FETCH_FAILED("fetch_failed"),
    TOO_LARGE("too_large"),
    FAILED("failed");

    companion object {
        fun fromWire(raw: String?): PdfAnnotatorCancelReason? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Result dispatched on `window` as `CustomEvent('pocketagent:native-pdf-annotator-result')`. */
@Serializable
data class PdfAnnotatorResultPayload(
    val requestId: String,
    val status: String,
    val reason: String? = null,
    val savedPages: List<Int>? = null,
    val totalStrokes: Int? = null,
    val notebookPath: String? = null,
    val notePath: String? = null,
) {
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
            reason: PdfAnnotatorCancelReason,
        ): PdfAnnotatorResultPayload = PdfAnnotatorResultPayload(
            requestId = requestId,
            status = "cancelled",
            reason = reason.wireValue,
        )

        fun done(
            requestId: String,
            savedPages: List<Int>,
            totalStrokes: Int,
            notebookPath: String? = null,
            notePath: String? = null,
        ): PdfAnnotatorResultPayload = PdfAnnotatorResultPayload(
            requestId = requestId,
            status = "done",
            savedPages = savedPages.distinct().sorted(),
            totalStrokes = max(0, totalStrokes),
            notebookPath = notebookPath,
            notePath = notePath,
        )
    }
}

/** Strict allowlist validator for `openPdfAnnotator` bridge messages and `pocketagent://pdf-annotate` links. */
object PdfAnnotatorRequestValidator {
    val ALLOWED_KEYS: Set<String> = setOf(
        "type",
        "requestId",
        "vaultId",
        "pdfPath",
        "notebookPath",
        "notePath",
        "hostId",
        "initialPage",
        "title",
        "drawingPolicy",
    )

    private val opaqueIdRegex = Regex("^[A-Za-z0-9_.:-]{1,${PdfAnnotationLimits.MAX_REQUEST_ID_LENGTH}}$")

    fun isValidPdfPath(path: String): Boolean {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return false
        return clean.lowercase(Locale.US).endsWith(".pdf") && clean.length > 4
    }

    fun isValidInkNotebookPath(path: String): Boolean {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return false
        return clean.lowercase(Locale.US).endsWith(".ink.md") && clean.length > 7
    }

    fun isValidMarkdownNotePath(path: String): Boolean {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return false
        return NativeNotesPathPolicy.isMarkdownPath(clean)
    }

    private val windowsReservedNameRegex = Regex("""^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$""", RegexOption.IGNORE_CASE)

    /**
     * Mirrors `buildNewInkNotebookPaths` in `packages/protocol/src/ink-notebook.ts` so the client
     * predicts the exact `.ink.md` path the server creates for any raw PDF or notebook name.
     */
    fun sanitizeNotebookBaseName(rawName: String): String {
        var cleaned = rawName.trim()
            .replace(Regex("""\.pdf$""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""[/\\:\u0000*?<>|"]+"""), " ")
            .replace(Regex("""\s+"""), " ")
            .trim()
        // Strip trailing .ink.md or .ink extension matching stripInkNotebookExtension
        cleaned = cleaned
            .replace(Regex("""\.ink\.md$""", RegexOption.IGNORE_CASE), "")
            .replace(Regex("""\.ink$""", RegexOption.IGNORE_CASE), "")
            .trim()
        val bounded = (cleaned.ifBlank { "Untitled Notebook" }).take(120).trimEnd()
        val base = bounded.ifBlank { "Untitled Notebook" }
        return if (windowsReservedNameRegex.matches(base)) "${base}_" else base
    }

    /**
     * Computes `(notebookName, notebookRelPath)` matching `buildNewInkNotebookPaths` for [pdfPath]
     * and an optional disambiguation [suffixIndex] (`0` = default stem, `1` = `"(PDF)"`, `2+` = `"(PDF N)"`).
     */
    fun companionNotebookCandidate(pdfPath: String, suffixIndex: Int = 0): Pair<String, String>? {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath) ?: return null
        if (!clean.lowercase(Locale.US).endsWith(".pdf") || clean.length <= 4) return null
        val dir = NativeNotesPathPolicy.parentDir(clean)
        val rawStem = NativeNotesPathPolicy.baseName(clean).dropLast(4)
        val base = sanitizeNotebookBaseName(rawStem)
        val candidateName = when {
            suffixIndex <= 0 -> base
            suffixIndex == 1 -> {
                val suffix = " (PDF)"
                sanitizeNotebookBaseName("${base.take((120 - suffix.length).coerceAtLeast(1)).trimEnd()}$suffix")
            }

            else -> {
                val suffix = " (PDF $suffixIndex)"
                sanitizeNotebookBaseName("${base.take((120 - suffix.length).coerceAtLeast(1)).trimEnd()}$suffix")
            }
        }
        val relPath = if (dir.isEmpty()) "$candidateName.ink.md" else "$dir/$candidateName.ink.md"
        val normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(relPath) ?: return null
        return candidateName to normalized
    }

    /** Derives the default companion `<dir>/<sanitizedStem>.ink.md` path for a vault PDF path. */
    fun companionNotebookPathForPdf(pdfPath: String): String? =
        companionNotebookCandidate(pdfPath, 0)?.second

    @Throws(BridgeMessageError::class)
    fun decode(obj: JsonObject): PdfAnnotatorOpenRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
        val requestId = obj.stringField("requestId")?.trim()
            ?.takeIf { opaqueIdRegex.matches(it) }
            ?: throw BridgeMessageError.InvalidField("requestId")
        val vaultId = obj.stringField("vaultId")?.trim()
            ?.takeIf { OfflineNoteRequestValidator.isValidOpaqueId(it) }
            ?: throw BridgeMessageError.InvalidField("vaultId")

        val rawPdf = obj.stringField("pdfPath")
            ?: throw BridgeMessageError.InvalidField("pdfPath")
        val pdfPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPdf)
            ?.takeIf { isValidPdfPath(it) }
            ?: throw BridgeMessageError.InvalidField("pdfPath")

        val notebookPath = if ("notebookPath" in obj && obj["notebookPath"] !is JsonNull) {
            val rawNb = obj.stringField("notebookPath")
                ?: throw BridgeMessageError.InvalidField("notebookPath")
            NativeNotesPathPolicy.normalizeSafeVaultPath(rawNb)
                ?.takeIf { isValidInkNotebookPath(it) }
                ?: throw BridgeMessageError.InvalidField("notebookPath")
        } else {
            null
        }

        val notePath = if ("notePath" in obj && obj["notePath"] !is JsonNull) {
            val rawNote = obj.stringField("notePath")
                ?: throw BridgeMessageError.InvalidField("notePath")
            NativeNotesPathPolicy.normalizeSafeVaultPath(rawNote)
                ?.takeIf { isValidMarkdownNotePath(it) }
                ?: throw BridgeMessageError.InvalidField("notePath")
        } else {
            null
        }

        if (notebookPath != null && notePath != null) {
            throw BridgeMessageError.InvalidField("notePath")
        }

        val hostId = if ("hostId" in obj && obj["hostId"] !is JsonNull) {
            val rawHost = obj.stringField("hostId")?.trim()
                ?: throw BridgeMessageError.InvalidField("hostId")
            if (rawHost.isEmpty()) {
                null
            } else if (!OfflineNoteRequestValidator.isValidOpaqueId(rawHost)) {
                throw BridgeMessageError.InvalidField("hostId")
            } else {
                rawHost
            }
        } else {
            null
        }

        val initialPage = if ("initialPage" in obj && obj["initialPage"] !is JsonNull) {
            val prim = obj["initialPage"] as? JsonPrimitive
            val parsed = if (prim != null && !prim.isString) prim.intOrNull else null
            if (parsed == null || parsed !in 1..PdfAnnotationLimits.MAX_PAGES) {
                throw BridgeMessageError.InvalidField("initialPage")
            }
            parsed
        } else {
            1
        }

        val title = if ("title" in obj && obj["title"] !is JsonNull) {
            val rawTitle = obj.stringField("title")
                ?: throw BridgeMessageError.InvalidField("title")
            NativeInkRequestValidator.normalizeTitle(rawTitle)
        } else {
            null
        }

        val drawingPolicy = if ("drawingPolicy" in obj && obj["drawingPolicy"] !is JsonNull) {
            val rawPolicy = obj.stringField("drawingPolicy")
                ?: throw BridgeMessageError.InvalidField("drawingPolicy")
            NativeInkDrawingPolicy.fromWire(rawPolicy)
                ?: throw BridgeMessageError.InvalidField("drawingPolicy")
        } else {
            NativeInkDrawingPolicy.PENCIL_ONLY
        }

        return PdfAnnotatorOpenRequest(
            requestId = requestId,
            vaultId = vaultId,
            pdfPath = pdfPath,
            notebookPath = notebookPath,
            notePath = notePath,
            hostId = hostId,
            initialPage = initialPage,
            title = title,
            drawingPolicy = drawingPolicy,
        )
    }

    /** Parses `pocketagent://pdf-annotate?vault=...&pdf=...&notebook=...&note=...&page=...&host=...`. */
    fun fromDeepLinkParams(queryParams: Map<String, String>): PdfAnnotatorOpenRequest? {
        val vaultId = queryParams["vault"]?.trim()
            ?.takeIf { OfflineNoteRequestValidator.isValidOpaqueId(it) }
            ?: return null
        val rawPdf = queryParams["pdf"]?.trim() ?: return null
        val pdfPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPdf)
            ?.takeIf { isValidPdfPath(it) }
            ?: return null
        val notebookPath = queryParams["notebook"]?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            NativeNotesPathPolicy.normalizeSafeVaultPath(raw)?.takeIf { isValidInkNotebookPath(it) } ?: return null
        }
        val notePath = queryParams["note"]?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            NativeNotesPathPolicy.normalizeSafeVaultPath(raw)?.takeIf { isValidMarkdownNotePath(it) } ?: return null
        }
        if (notebookPath != null && notePath != null) return null
        val hostId = queryParams["host"]?.trim()?.takeIf { it.isNotEmpty() }?.let { h ->
            if (OfflineNoteRequestValidator.isValidOpaqueId(h)) h else return null
        }
        val page = queryParams["page"]?.trim()?.toIntOrNull()?.coerceIn(1, PdfAnnotationLimits.MAX_PAGES) ?: 1
        val policy = queryParams["policy"]?.trim()?.let { NativeInkDrawingPolicy.fromWire(it) }
            ?: NativeInkDrawingPolicy.PENCIL_ONLY
        val title = queryParams["title"]?.trim()?.takeIf { it.isNotEmpty() }?.let {
            NativeNotesTextUtils.sanitizeSingleLine(it, PdfAnnotationLimits.MAX_TITLE_LENGTH, fallback = "")
        }?.takeIf { it.isNotEmpty() }

        return PdfAnnotatorOpenRequest(
            requestId = "deeplink_pdf_${abs(pdfPath.hashCode())}",
            vaultId = vaultId,
            pdfPath = pdfPath,
            notebookPath = notebookPath,
            notePath = notePath,
            hostId = hostId,
            initialPage = page,
            title = title,
            drawingPolicy = policy,
        )
    }

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }
}

// ---- Ink Notebook (.ink.md) Frontmatter Parser (PDF Backgrounds) ----

data class InkNotebookPdfManifest(
    val notebookPath: String,
    val pdfRelPath: String,
    val pageCount: Int,
    val defaultWidthPt: Double,
    val defaultHeightPt: Double,
    val pageSizes: Map<Int, Pair<Double, Double>> = emptyMap(),
    val hiddenPages: Set<Int> = emptySet(),
) {
    fun pageSizePt(pageNumber: Int): Pair<Double, Double> =
        pageSizes[pageNumber] ?: (defaultWidthPt to defaultHeightPt)
}

/**
 * Pure-JVM parser for PocketAgent `.ink.md` YAML frontmatter (`background.kind: pdf`),
 * matching `parseInkNotebookFrontmatter` & `resolveInkNotebookBackgroundPath` in
 * `packages/protocol/src/ink-notebook.ts`.
 */
object InkNotebookManifestParser {
    private val sizeTupleRegex = Regex("""^\[\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*]$""")
    private val pageKeyRegex = Regex("""^[1-9]\d{0,5}$""")

    fun parsePdfManifest(markdown: String, notebookRelPath: String): InkNotebookPdfManifest? {
        val cleanNotebook = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookRelPath) ?: return null
        val normalized = markdown.removePrefix("\uFEFF")
        val fmMatch = Regex("""^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)""").find(normalized)
            ?: return null
        val yamlLines = fmMatch.groupValues[1].split(Regex("""\r?\n"""))

        var inBackground = false
        var inPageSizes = false
        var inHiddenPages = false
        var psIndent = 0
        var hpIndent = 0

        var bgKind: String? = null
        var bgFile: String? = null
        var bgPageCount: Int? = null
        var bgDefaultSize: Pair<Double, Double>? = null
        val pageSizes = LinkedHashMap<Int, Pair<Double, Double>>()
        val hiddenPages = LinkedHashSet<Int>()

        for (rawLine in yamlLines) {
            val trimmed = rawLine.trim()
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue
            val indent = rawLine.length - rawLine.trimStart().length

            if (indent == 0) {
                inBackground = false
                inPageSizes = false
                inHiddenPages = false
                val colon = trimmed.indexOf(':')
                if (colon > 0 && trimmed.substring(0, colon).trim() == "background") {
                    inBackground = true
                }
                continue
            }

            if (inPageSizes) {
                if (indent <= psIndent) {
                    inPageSizes = false
                } else {
                    val colon = trimmed.indexOf(':')
                    if (colon > 0) {
                        val k = unquoteYaml(trimmed.substring(0, colon))
                        val sz = parseSizeTuple(trimmed.substring(colon + 1))
                        if (pageKeyRegex.matches(k) && sz != null) {
                            k.toIntOrNull()?.let { pageSizes[it] = sz }
                        }
                    }
                    continue
                }
            }

            if (inHiddenPages) {
                if (indent <= hpIndent) {
                    inHiddenPages = false
                } else {
                    if (trimmed.startsWith("-")) {
                        trimmed.substring(1).trim().toIntOrNull()?.let {
                            if (it in 1..PdfAnnotationLimits.MAX_PAGES) hiddenPages.add(it)
                        }
                    }
                    continue
                }
            }

            if (inBackground) {
                val colon = trimmed.indexOf(':')
                if (colon <= 0) continue
                val key = trimmed.substring(0, colon).trim()
                val value = trimmed.substring(colon + 1).trim()
                when (key) {
                    "kind" -> bgKind = unquoteYaml(value)
                    "file" -> bgFile = unquoteYaml(value)
                    "pageCount" -> bgPageCount = value.toIntOrNull()
                    "defaultSize" -> bgDefaultSize = parseSizeTuple(value)
                    "pageSizes" -> {
                        inPageSizes = true
                        psIndent = indent
                    }

                    "hiddenPages" -> {
                        if (value.startsWith("[") && value.endsWith("]")) {
                            value.substring(1, value.length - 1).split(',').forEach { part ->
                                part.trim().toIntOrNull()?.let {
                                    if (it in 1..PdfAnnotationLimits.MAX_PAGES) hiddenPages.add(it)
                                }
                            }
                        } else {
                            inHiddenPages = true
                            hpIndent = indent
                        }
                    }
                }
            }
        }

        if (bgKind != "pdf") return null
        val rawFile = bgFile?.takeIf { it.isNotBlank() } ?: return null
        val pageCount = bgPageCount?.takeIf { it in 1..PdfAnnotationLimits.MAX_PAGES } ?: return null
        val defaultSize = bgDefaultSize ?: (612.0 to 792.0)
        val resolvedPdf = resolveBackgroundPath(cleanNotebook, rawFile) ?: return null
        if (!PdfAnnotatorRequestValidator.isValidPdfPath(resolvedPdf)) return null

        return InkNotebookPdfManifest(
            notebookPath = cleanNotebook,
            pdfRelPath = resolvedPdf,
            pageCount = pageCount,
            defaultWidthPt = defaultSize.first,
            defaultHeightPt = defaultSize.second,
            pageSizes = pageSizes,
            hiddenPages = hiddenPages.filter { it in 1..pageCount }.toSet(),
        )
    }

    fun resolveBackgroundPath(notebookRelPath: String, rawBackgroundFile: String): String? {
        val trimmed = rawBackgroundFile.trim().replace('\\', '/')
        if (trimmed.isEmpty() || trimmed.contains('\u0000')) return null
        val isVaultRooted = trimmed.startsWith("/")
        val cleanNb = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookRelPath) ?: return null
        val baseParts = if (!isVaultRooted) {
            val slash = cleanNb.lastIndexOf('/')
            if (slash >= 0) cleanNb.substring(0, slash).split('/').toMutableList() else mutableListOf()
        } else {
            mutableListOf()
        }
        for (seg in trimmed.split('/')) {
            when {
                seg.isEmpty() || seg == "." -> continue
                seg == ".." -> {
                    if (baseParts.isEmpty()) return null
                    baseParts.removeAt(baseParts.lastIndex)
                }

                seg.startsWith(".") -> return null
                else -> baseParts.add(seg)
            }
        }
        if (baseParts.isEmpty()) return null
        return NativeNotesPathPolicy.normalizeSafeVaultPath(baseParts.joinToString("/"))
    }

    private fun unquoteYaml(raw: String): String {
        val t = raw.trim()
        if (t.length >= 2 && t.startsWith("\"") && t.endsWith("\"")) {
            return try {
                Json.decodeFromString<String>(t)
            } catch (_: Exception) {
                t.substring(1, t.length - 1)
            }
        }
        if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
            return t.substring(1, t.length - 1).replace("''", "'")
        }
        return t
    }

    private fun parseSizeTuple(raw: String): Pair<Double, Double>? {
        val match = sizeTupleRegex.matchEntire(raw.trim()) ?: return null
        val w = match.groupValues[1].toDoubleOrNull() ?: return null
        val h = match.groupValues[2].toDoubleOrNull() ?: return null
        if (!w.isFinite() || !h.isFinite() || w <= 0.0 || h <= 0.0 ||
            w > PdfAnnotationLimits.MAX_PAGE_DIM_PT || h > PdfAnnotationLimits.MAX_PAGE_DIM_PT
        ) {
            return null
        }
        return w to h
    }
}
