package com.shifamily.pocketagent.pdf

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.os.Build
import android.os.Looper
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import androidx.ink.authoring.InProgressStrokeId
import androidx.ink.authoring.InProgressStrokesFinishedListener
import androidx.ink.authoring.InProgressStrokesView
import androidx.ink.brush.Brush
import androidx.ink.brush.InputToolType
import androidx.ink.brush.StockBrushes
import androidx.ink.geometry.AffineTransform
import androidx.ink.geometry.ImmutableParallelogram
import androidx.ink.geometry.ImmutableVec
import androidx.ink.geometry.Intersection.intersects
import androidx.ink.rendering.android.canvas.CanvasStrokeRenderer
import androidx.ink.strokes.MutableStrokeInputBatch
import androidx.ink.strokes.Stroke
import androidx.ink.strokes.StrokeInput
import androidx.input.motionprediction.MotionEventPredictor
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.NativeInkNormalizer
import com.shifamily.pocketagent.core.NativeInkPointerToolType
import com.shifamily.pocketagent.core.PdfAnnotationSidecarCodec
import com.shifamily.pocketagent.core.PdfAnnotationTool
import com.shifamily.pocketagent.core.PdfInkStrokeTool
import com.shifamily.pocketagent.core.PdfPageCoordinateTransform
import com.shifamily.pocketagent.core.PdfPageMetrics
import com.shifamily.pocketagent.core.PdfVectorPoint
import com.shifamily.pocketagent.core.PdfVectorStroke
import com.shifamily.pocketagent.core.PdfViewportGeometry
import com.shifamily.pocketagent.core.StylusBarrelAction
import com.shifamily.pocketagent.core.StylusBarrelButtonMode
import com.shifamily.pocketagent.core.StylusGestureController
import com.shifamily.pocketagent.core.StylusHoverAction
import com.shifamily.pocketagent.core.StylusHoverPreviewMode
import com.shifamily.pocketagent.core.StylusHoverState
import com.shifamily.pocketagent.core.StylusQuickPaletteState
import com.shifamily.pocketagent.core.StylusTouchDecision
import com.shifamily.pocketagent.ink.NativeInkSizePreset
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * Callback bridge delivering finalized front-buffered strokes, erased stroke IDs, and
 * stylus hover / barrel-button gesture actions from [PdfInkPageOverlayView] to Compose state.
 */
interface PdfInkPageOverlayCallbacks {
    fun onStrokeAdded(pageNumber: Int, stroke: PdfVectorStroke)
    fun onStrokesErased(pageNumber: Int, erasedIds: Set<String>)
    fun onBarrelAction(action: StylusBarrelAction, paletteState: StylusQuickPaletteState, effectiveTool: PdfAnnotationTool)
    fun onHoverStateChanged(hoverState: StylusHoverState)
}

/**
 * Low-latency front-buffered Jetpack Ink (`androidx.ink`) per-page PDF annotation overlay (PA-382).
 *
 * Combines three transparent layers aligned 1:1 over a PDF page:
 * 1. [DryInkLayerView]: renders persisted & finalized [PdfVectorStroke]s via `CanvasStrokeRenderer`
 *    (with crisp path fallback for single-point dots).
 * 2. [InProgressStrokesView]: front-buffered wet ink surface fed through [MotionEventPredictor]
 *    and `requestUnbufferedDispatch` for minimal ink-to-tip lag.
 * 3. [HoverCursorOverlayView]: live S Pen / USI hover cursor preview (`ACTION_HOVER_MOVE`),
 *    barrel-button quick-eraser ring (`BUTTON_STYLUS_PRIMARY`), and active erase cursor.
 *
 * Finger scroll passthrough: when [StylusGestureController] decides `SCROLL_PASSTHROUGH`
 * (e.g. finger drag in `PENCIL_ONLY` or `SCROLL` mode), touch events return `false` without
 * calling `requestDisallowInterceptTouchEvent`, letting `LazyColumn` scroll smoothly at 120 Hz.
 */
@SuppressLint("ViewConstructor")
class PdfInkPageOverlayView(
    context: Context,
    private val callbacks: PdfInkPageOverlayCallbacks,
) : FrameLayout(context) {

    private val density: Float = resources.displayMetrics.density.coerceAtLeast(1f)
    private val strokeRenderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create()
    private val gestureController = StylusGestureController()

    private val dryInkView = DryInkLayerView(context)
    private val inProgressStrokesView = InProgressStrokesView(context)
    private val hoverCursorView = HoverCursorOverlayView(context)
    private val motionEventPredictor: MotionEventPredictor =
        MotionEventPredictor.newInstance(inProgressStrokesView)

    var pageMetrics: PdfPageMetrics = PdfPageMetrics(pageNumber = 1, widthPt = 612.0, heightPt = 792.0)
        private set
    var isReadOnly: Boolean = false
        private set

    private var activePenColorArgb: Int = 0xFF0B0B0D.toInt()
    private var activeHighlighterColorArgb: Int = 0x66FACC15
    private var activeSizePreset: NativeInkSizePreset = NativeInkSizePreset.MEDIUM
    private var displayedStrokes: List<PdfVectorStroke> = emptyList()

    // Cached Jetpack Ink `Stroke` instances keyed by `(stroke.id, stroke.updatedAt, w, h)`
    private val builtStrokeCache = HashMap<String, CachedBuiltStroke>()

    // Active touch/erase gesture tracking
    private var activePointerId: Int = MotionEvent.INVALID_POINTER_ID
    private var activePointerToolType: NativeInkPointerToolType = NativeInkPointerToolType.UNKNOWN
    private var activeStrokeId: InProgressStrokeId? = null
    private var activeStrokeTool: PdfInkStrokeTool = PdfInkStrokeTool.PEN
    private var activeStrokeColorHex: String = "#0b0b0d"
    private var activeStrokeOpacity: Double = 1.0
    private var activeStrokeWidthPx: Float = 9f
    private val strokeMetaById = HashMap<InProgressStrokeId, PendingStrokeMeta>()

    private var isErasing: Boolean = false
    private var lastEraseX: Float = 0f
    private var lastEraseY: Float = 0f
    private var eraserCursorX: Float? = null
    private var eraserCursorY: Float? = null
    private val pendingErasedIds = LinkedHashSet<String>()

    private data class PendingStrokeMeta(
        val pageNumber: Int,
        val tool: PdfInkStrokeTool,
        val colorHex: String,
        val opacity: Double,
        val widthPx: Float,
        val createdAtEpochMs: Long,
    )

    private data class CachedBuiltStroke(
        val updatedAt: String,
        val widthPx: Int,
        val heightPx: Int,
        val stroke: Stroke?,
        val fallbackPath: Path,
        val colorArgb: Int,
        val strokeWidthPx: Float,
    )

    private val finishedStrokesListener = object : InProgressStrokesFinishedListener {
        override fun onStrokesFinished(strokes: Map<InProgressStrokeId, Stroke>) {
            if (strokes.isEmpty()) return
            val viewport = currentViewportGeometry()
            for ((id, inkStroke) in strokes) {
                val meta = strokeMetaById.remove(id)
                if (meta != null && viewport != null && !gestureController.isLocked && !isReadOnly) {
                    val vector = convertFinishedStrokeToVector(
                        inkStroke = inkStroke,
                        meta = meta,
                        viewport = viewport,
                        metrics = pageMetrics,
                    )
                    if (vector != null) {
                        callbacks.onStrokeAdded(meta.pageNumber, vector)
                    }
                }
            }
            val finishedIds = strokes.keys.toSet()
            dryInkView.invalidate()
            post {
                if (isAttachedToWindow) {
                    inProgressStrokesView.removeFinishedStrokes(finishedIds)
                }
            }
        }
    }

    init {
        setBackgroundColor(Color.TRANSPARENT)
        isFocusable = true
        isFocusableInTouchMode = false

        val matchParent = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        addView(dryInkView, matchParent)
        addView(inProgressStrokesView, matchParent)
        addView(hoverCursorView, matchParent)

        inProgressStrokesView.addFinishedStrokesListener(finishedStrokesListener)

        @SuppressLint("ClickableViewAccessibility")
        inProgressStrokesView.setOnTouchListener { view, event ->
            handleTouchEvent(view, event)
        }
        inProgressStrokesView.setOnHoverListener { _, event ->
            handleHoverEvent(event)
        }
    }

    /** Synchronizes Compose configuration & current page's vector strokes into this overlay view. */
    fun bindState(
        metrics: PdfPageMetrics,
        strokes: List<PdfVectorStroke>,
        activeTool: PdfAnnotationTool,
        penColorArgb: Int,
        highlighterColorArgb: Int,
        sizePreset: NativeInkSizePreset,
        drawingPolicy: NativeInkDrawingPolicy,
        barrelButtonMode: StylusBarrelButtonMode,
        isLocked: Boolean,
        readOnly: Boolean,
    ) {
        val pageChanged = pageMetrics.pageNumber != metrics.pageNumber
        pageMetrics = metrics
        isReadOnly = readOnly
        activePenColorArgb = penColorArgb
        activeHighlighterColorArgb = highlighterColorArgb
        activeSizePreset = sizePreset

        gestureController.setLocked(isLocked)
        gestureController.drawingPolicy = drawingPolicy
        gestureController.barrelButtonMode = barrelButtonMode
        if (gestureController.activeTool != activeTool) {
            gestureController.selectTool(activeTool)
        }

        if (pageChanged || isLocked) {
            cancelActiveInput()
            builtStrokeCache.clear()
        }

        if (displayedStrokes !== strokes) {
            displayedStrokes = strokes
            // Prune stale cache entries not in the new stroke list
            val liveIds = strokes.mapTo(HashSet(strokes.size)) { it.id }
            builtStrokeCache.keys.retainAll(liveIds)
            invalidateDryLayer()
        }
        hoverCursorView.invalidate()
    }

    fun cancelActiveInput() {
        val runCancel = {
            inProgressStrokesView.cancelUnfinishedStrokes()
            strokeMetaById.clear()
            resetActiveTouch()
            gestureController.reset()
            dryInkView.invalidate()
            hoverCursorView.invalidate()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runCancel()
        } else {
            post(runCancel)
        }
    }

    fun invalidateDryLayer() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            dryInkView.invalidate()
        } else {
            dryInkView.postInvalidate()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        inProgressStrokesView.eagerInit()
        post {
            if (isAttachedToWindow) {
                inProgressStrokesView.eagerInit()
                inProgressStrokesView.requestLayout()
                invalidate()
            }
        }
    }

    override fun onDetachedFromWindow() {
        inProgressStrokesView.removeFinishedStrokesListener(finishedStrokesListener)
        inProgressStrokesView.cancelUnfinishedStrokes()
        strokeMetaById.clear()
        builtStrokeCache.clear()
        resetActiveTouch()
        gestureController.reset()
        super.onDetachedFromWindow()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w != oldw || h != oldh) {
            builtStrokeCache.clear()
            dryInkView.invalidate()
        }
    }

    override fun onHoverEvent(event: MotionEvent): Boolean = handleHoverEvent(event)

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_PRIMARY ||
            keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_SECONDARY
        ) {
            val action = gestureController.onStylusKeyEvent(
                isPrimaryButton = keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_PRIMARY,
                isDown = true,
                eventTimeMs = event?.eventTime ?: System.currentTimeMillis(),
                viewportWidthPx = width.toFloat(),
                viewportHeightPx = height.toFloat(),
            )
            hoverCursorView.invalidate()
            if (action != StylusBarrelAction.NONE) {
                callbacks.onBarrelAction(action, gestureController.paletteState, gestureController.effectiveTool)
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_PRIMARY ||
            keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_SECONDARY
        ) {
            val action = gestureController.onStylusKeyEvent(
                isPrimaryButton = keyCode == KeyEvent.KEYCODE_STYLUS_BUTTON_PRIMARY,
                isDown = false,
                eventTimeMs = event?.eventTime ?: System.currentTimeMillis(),
                viewportWidthPx = width.toFloat(),
                viewportHeightPx = height.toFloat(),
            )
            hoverCursorView.invalidate()
            if (action != StylusBarrelAction.NONE) {
                callbacks.onBarrelAction(action, gestureController.paletteState, gestureController.effectiveTool)
            }
            return true
        }
        return super.onKeyUp(keyCode, event)
    }

    private fun handleHoverEvent(event: MotionEvent): Boolean {
        if (gestureController.isLocked) {
            hoverCursorView.invalidate()
            return false
        }
        val hoverAction = when (event.actionMasked) {
            MotionEvent.ACTION_HOVER_ENTER -> StylusHoverAction.ENTER
            MotionEvent.ACTION_HOVER_MOVE -> StylusHoverAction.MOVE
            MotionEvent.ACTION_HOVER_EXIT -> StylusHoverAction.EXIT
            else -> return false
        }
        val toolType = mapToolType(event.getToolType(0))
        if (toolType != NativeInkPointerToolType.STYLUS && toolType != NativeInkPointerToolType.ERASER) {
            return false
        }
        val outcome = gestureController.onHoverEvent(
            action = hoverAction,
            pageIndex = pageMetrics.pageNumber - 1,
            xPx = event.x,
            yPx = event.y,
            toolType = toolType,
            buttonState = event.buttonState,
            distance = event.getAxisValue(MotionEvent.AXIS_DISTANCE),
            tiltRadians = event.getAxisValue(MotionEvent.AXIS_TILT),
            orientationRadians = event.getAxisValue(MotionEvent.AXIS_ORIENTATION),
            eventTimeMs = event.eventTime,
            viewportWidthPx = width.toFloat(),
            viewportHeightPx = height.toFloat(),
        )
        hoverCursorView.invalidate()
        callbacks.onHoverStateChanged(outcome.hoverState)
        if (outcome.barrelAction != StylusBarrelAction.NONE) {
            callbacks.onBarrelAction(outcome.barrelAction, outcome.paletteState, outcome.effectiveTool)
        }
        return true
    }

    private fun handleTouchEvent(view: View, event: MotionEvent): Boolean {
        if (gestureController.isLocked || isReadOnly) {
            return false
        }
        motionEventPredictor.record(event)
        val action = event.actionMasked
        val actionIndex = event.actionIndex
        val pointerId = event.getPointerId(actionIndex)
        val toolType = mapToolType(event.getToolType(actionIndex))
        val isStylusEvent = toolType == NativeInkPointerToolType.STYLUS || toolType == NativeInkPointerToolType.ERASER

        val isPalmFlagged = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (event.flags and MotionEvent.FLAG_CANCELED) != 0
        } else {
            false
        }

        when (action) {
            MotionEvent.ACTION_DOWN,
            MotionEvent.ACTION_POINTER_DOWN,
            -> {
                val decision = gestureController.onTouchDown(
                    toolType = toolType,
                    buttonState = event.buttonState,
                    isPalmFlagged = isPalmFlagged,
                    touchMajorDp = event.getTouchMajor(actionIndex) / density,
                    eventTimeMs = event.eventTime,
                )
                hoverCursorView.invalidate()

                when (decision) {
                    StylusTouchDecision.REJECT_LOCKED,
                    StylusTouchDecision.SCROLL_PASSTHROUGH,
                    -> {
                        // Do NOT intercept: allow LazyColumn to scroll smoothly with fingers!
                        return false
                    }

                    StylusTouchDecision.REJECT_PALM -> {
                        return true
                    }

                    StylusTouchDecision.DRAW,
                    StylusTouchDecision.ERASE_HELD_BARREL,
                    StylusTouchDecision.ERASE_TAIL,
                    StylusTouchDecision.ERASE_TOOL,
                    -> {
                        // Stylus landing cancels any accidental active finger stroke.
                        if (activePointerId != MotionEvent.INVALID_POINTER_ID) {
                            if (isStylusEvent && activePointerToolType == NativeInkPointerToolType.FINGER) {
                                cancelCurrentStroke(event)
                            } else {
                                return true
                            }
                        }

                        parent?.requestDisallowInterceptTouchEvent(true)
                        view.requestUnbufferedDispatch(event)
                        activePointerId = pointerId
                        activePointerToolType = toolType

                        if (decision == StylusTouchDecision.ERASE_HELD_BARREL) {
                            callbacks.onBarrelAction(
                                StylusBarrelAction.BEGIN_HOLD_ERASER,
                                gestureController.paletteState,
                                gestureController.effectiveTool,
                            )
                        }

                        val shouldErase = decision == StylusTouchDecision.ERASE_HELD_BARREL ||
                            decision == StylusTouchDecision.ERASE_TAIL ||
                            decision == StylusTouchDecision.ERASE_TOOL
                        if (shouldErase) {
                            beginErasing(event.getX(actionIndex), event.getY(actionIndex))
                        } else {
                            startWetStroke(event, pointerId)
                        }
                        return true
                    }
                }
            }

            MotionEvent.ACTION_MOVE -> {
                if (activePointerId == MotionEvent.INVALID_POINTER_ID) return false
                val pointerIndex = event.findPointerIndex(activePointerId)
                if (pointerIndex < 0) return true

                if (isPalmFlagged && activePointerToolType == NativeInkPointerToolType.FINGER) {
                    cancelCurrentStroke(event)
                    return true
                }

                if (isErasing) {
                    for (h in 0 until event.historySize) {
                        continueErasing(
                            event.getHistoricalX(pointerIndex, h),
                            event.getHistoricalY(pointerIndex, h),
                        )
                    }
                    continueErasing(event.getX(pointerIndex), event.getY(pointerIndex))
                    return true
                }

                val strokeId = activeStrokeId ?: return true
                val predicted = motionEventPredictor.predict()
                try {
                    inProgressStrokesView.addToStroke(
                        event = event,
                        pointerId = activePointerId,
                        strokeId = strokeId,
                        prediction = predicted,
                    )
                } finally {
                    predicted?.recycle()
                }
                return true
            }

            MotionEvent.ACTION_UP,
            MotionEvent.ACTION_POINTER_UP,
            -> {
                if (pointerId != activePointerId) return false
                parent?.requestDisallowInterceptTouchEvent(false)
                if (isErasing) {
                    continueErasing(event.getX(actionIndex), event.getY(actionIndex))
                    finishErasing()
                } else {
                    val strokeId = activeStrokeId
                    if (strokeId != null) {
                        if (isPalmFlagged && activePointerToolType == NativeInkPointerToolType.FINGER) {
                            inProgressStrokesView.cancelStroke(strokeId, event)
                            strokeMetaById.remove(strokeId)
                        } else {
                            inProgressStrokesView.finishStroke(
                                event = event,
                                pointerId = pointerId,
                                strokeId = strokeId,
                            )
                        }
                    }
                    resetActiveTouch()
                }
                val releaseAction = gestureController.onTouchUp()
                hoverCursorView.invalidate()
                if (releaseAction != StylusBarrelAction.NONE) {
                    callbacks.onBarrelAction(
                        releaseAction,
                        gestureController.paletteState,
                        gestureController.effectiveTool,
                    )
                }
                return true
            }

            MotionEvent.ACTION_CANCEL -> {
                parent?.requestDisallowInterceptTouchEvent(false)
                cancelCurrentStroke(event)
                val releaseAction = gestureController.onTouchUp()
                hoverCursorView.invalidate()
                if (releaseAction != StylusBarrelAction.NONE) {
                    callbacks.onBarrelAction(
                        releaseAction,
                        gestureController.paletteState,
                        gestureController.effectiveTool,
                    )
                }
                return true
            }
        }
        return false
    }

    private fun startWetStroke(event: MotionEvent, pointerId: Int) {
        val isHighlighter = gestureController.effectiveTool == PdfAnnotationTool.HIGHLIGHTER
        val tool = if (isHighlighter) PdfInkStrokeTool.HIGHLIGHTER else PdfInkStrokeTool.PEN
        val colorArgb = if (isHighlighter) activeHighlighterColorArgb else activePenColorArgb
        val widthPx = if (isHighlighter) {
            activeSizePreset.highlighterSizeDp * density
        } else {
            activeSizePreset.penSizeDp * density
        }
        val family = if (isHighlighter) StockBrushes.highlighter() else StockBrushes.pressurePen()
        val brush = Brush.createWithColorIntArgb(
            family = family,
            colorIntArgb = colorArgb,
            size = widthPx,
            epsilon = 0.1f,
        )
        val rgba = NativeInkNormalizer.normalizeArgbColor(colorArgb)
        activeStrokeTool = tool
        activeStrokeColorHex = rgba.hex
        activeStrokeOpacity = if (isHighlighter) min(0.45, rgba.opacity.coerceAtLeast(0.25)) else rgba.opacity.coerceAtLeast(0.1)
        activeStrokeWidthPx = widthPx

        val strokeId = inProgressStrokesView.startStroke(
            event = event,
            pointerId = pointerId,
            brush = brush,
        )
        activeStrokeId = strokeId
        strokeMetaById[strokeId] = PendingStrokeMeta(
            pageNumber = pageMetrics.pageNumber,
            tool = activeStrokeTool,
            colorHex = activeStrokeColorHex,
            opacity = activeStrokeOpacity,
            widthPx = activeStrokeWidthPx,
            createdAtEpochMs = System.currentTimeMillis(),
        )
    }

    private fun cancelCurrentStroke(event: MotionEvent) {
        val strokeId = activeStrokeId
        if (strokeId != null) {
            inProgressStrokesView.cancelStroke(strokeId, event)
            strokeMetaById.remove(strokeId)
        }
        resetActiveTouch()
        dryInkView.invalidate()
        hoverCursorView.invalidate()
    }

    private fun beginErasing(x: Float, y: Float) {
        isErasing = true
        lastEraseX = x
        lastEraseY = y
        eraserCursorX = x
        eraserCursorY = y
        pendingErasedIds.clear()
        eraseAlongSegment(x, y, x, y)
        dryInkView.invalidate()
        hoverCursorView.invalidate()
    }

    private fun continueErasing(x: Float, y: Float) {
        eraseAlongSegment(lastEraseX, lastEraseY, x, y)
        lastEraseX = x
        lastEraseY = y
        eraserCursorX = x
        eraserCursorY = y
        dryInkView.invalidate()
        hoverCursorView.invalidate()
    }

    private fun finishErasing() {
        val erased = pendingErasedIds.toSet()
        resetActiveTouch()
        dryInkView.invalidate()
        hoverCursorView.invalidate()
        if (erased.isNotEmpty()) {
            callbacks.onStrokesErased(pageMetrics.pageNumber, erased)
        }
    }

    private fun eraseAlongSegment(x0: Float, y0: Float, x1: Float, y1: Float) {
        if (displayedStrokes.isEmpty()) return
        val viewport = currentViewportGeometry() ?: return
        val eraserRadiusPx = ERASER_RADIUS_DP * density
        val eraserDiameterPx = eraserRadiusPx * 2f

        val dx = x1 - x0
        val dy = y1 - y0
        val segLen = hypot(dx.toDouble(), dy.toDouble()).toFloat()
        val center = ImmutableVec((x0 + x1) / 2f, (y0 + y1) / 2f)
        val rotationDeg = if (segLen > 0.001f) {
            Math.toDegrees(atan2(dy.toDouble(), dx.toDouble())).toFloat()
        } else {
            0f
        }
        val eraserBox = ImmutableParallelogram.fromCenterDimensionsRotationInDegreesAndSkew(
            center = center,
            width = segLen + eraserDiameterPx,
            height = eraserDiameterPx,
            rotationDegrees = rotationDeg,
            skew = 0f,
        )

        for (stroke in displayedStrokes) {
            if (stroke.id in pendingErasedIds) continue
            val cached = getOrBuildStroke(stroke, viewport)
            val hit = if (cached.stroke != null) {
                eraserBox.intersects(cached.stroke.shape, AffineTransform.IDENTITY)
            } else {
                intersectsStrokePolyline(stroke, viewport, x0, y0, x1, y1, eraserRadiusPx)
            }
            if (hit) {
                pendingErasedIds.add(stroke.id)
            }
        }
    }

    private fun intersectsStrokePolyline(
        stroke: PdfVectorStroke,
        viewport: PdfViewportGeometry,
        x0: Float,
        y0: Float,
        x1: Float,
        y1: Float,
        radiusPx: Float,
    ): Boolean {
        val hitDist = radiusPx + PdfPageCoordinateTransform.widthPdfPtToPx(stroke.widthPt, viewport, pageMetrics) / 2f
        val hitDistSq = hitDist * hitDist
        for (pt in stroke.points) {
            val viewPt = PdfPageCoordinateTransform.normalizedToViewPx(
                pt.normX,
                pt.normY,
                viewport,
                pageMetrics.rotationDegrees,
            ) ?: continue
            if (pointToSegmentDistSq(viewPt.xPx, viewPt.yPx, x0, y0, x1, y1) <= hitDistSq) {
                return true
            }
        }
        return false
    }

    private fun pointToSegmentDistSq(
        px: Float,
        py: Float,
        x0: Float,
        y0: Float,
        x1: Float,
        y1: Float,
    ): Float {
        val vx = x1 - x0
        val vy = y1 - y0
        val wx = px - x0
        val wy = py - y0
        val lenSq = vx * vx + vy * vy
        val t = if (lenSq <= 1e-4f) 0f else ((wx * vx + wy * vy) / lenSq).coerceIn(0f, 1f)
        val cx = x0 + t * vx
        val cy = y0 + t * vy
        val dx = px - cx
        val dy = py - cy
        return dx * dx + dy * dy
    }

    private fun resetActiveTouch() {
        activePointerId = MotionEvent.INVALID_POINTER_ID
        activePointerToolType = NativeInkPointerToolType.UNKNOWN
        activeStrokeId = null
        isErasing = false
        eraserCursorX = null
        eraserCursorY = null
        pendingErasedIds.clear()
    }

    private fun currentViewportGeometry(): PdfViewportGeometry? {
        if (width <= 0 || height <= 0) return null
        return PdfViewportGeometry(
            viewportWidthPx = width.toFloat(),
            viewportHeightPx = height.toFloat(),
            zoomScale = 1f,
        )
    }

    private fun convertFinishedStrokeToVector(
        inkStroke: Stroke,
        meta: PendingStrokeMeta,
        viewport: PdfViewportGeometry,
        metrics: PdfPageMetrics,
    ): PdfVectorStroke? {
        val inputs = inkStroke.inputs
        if (inputs.size <= 0) return null
        val scratch = StrokeInput()
        val points = ArrayList<PdfVectorPoint>(inputs.size)
        var firstTimeMs: Long? = null

        for (i in 0 until inputs.size) {
            inputs.populate(i, scratch)
            val norm = PdfPageCoordinateTransform.viewPxToNormalized(
                xPx = scratch.x,
                yPx = scratch.y,
                viewport = viewport,
                rotationDegrees = metrics.rotationDegrees,
                clampToUnit = true,
            ) ?: continue
            val tMs = scratch.elapsedTimeMillis
            val baseTimeMs = firstTimeMs ?: tMs.also { firstTimeMs = it }
            val offsetMs = max(0L, tMs - baseTimeMs).toDouble()
            val pressure = NativeInkNormalizer.normalizeJetpackInkPressure(
                rawPressure = scratch.pressure.toDouble(),
                hasPressure = scratch.hasPressure,
            )
            val spherical = NativeInkNormalizer.jetpackInkTiltOrientationToSpherical(
                tiltRadians = if (scratch.hasTilt) scratch.tiltRadians.toDouble() else -1.0,
                orientationRadians = if (scratch.hasOrientation) scratch.orientationRadians.toDouble() else -1.0,
            )
            val tilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(
                altitudeRad = spherical.altitudeRad,
                azimuthRad = spherical.azimuthRad,
            )
            points.add(
                PdfVectorPoint(
                    normX = norm.x,
                    normY = norm.y,
                    pressure = NativeInkNormalizer.round(pressure, 3),
                    tiltX = tilt.tiltX,
                    tiltY = tilt.tiltY,
                    tOffsetMs = NativeInkNormalizer.round(offsetMs, 1),
                ),
            )
        }
        if (points.isEmpty()) return null

        val widthPt = PdfPageCoordinateTransform.widthPxToPdfPt(
            widthPx = meta.widthPx,
            viewport = viewport,
            page = metrics,
        )
        val iso = NativeInkNormalizer.formatIso8601(meta.createdAtEpochMs)
        return PdfVectorStroke(
            id = PdfAnnotationSidecarCodec.generateStrokeId("ji"),
            tool = meta.tool,
            colorHex = meta.colorHex,
            widthPt = widthPt,
            opacity = meta.opacity,
            createdAt = iso,
            updatedAt = iso,
            points = points,
        )
    }

    private fun getOrBuildStroke(
        stroke: PdfVectorStroke,
        viewport: PdfViewportGeometry,
    ): CachedBuiltStroke {
        val w = viewport.viewportWidthPx.toInt()
        val h = viewport.viewportHeightPx.toInt()
        val existing = builtStrokeCache[stroke.id]
        if (existing != null &&
            existing.updatedAt == stroke.updatedAt &&
            existing.widthPx == w &&
            existing.heightPx == h
        ) {
            return existing
        }

        val argb = parseStrokeArgb(stroke.colorHex, stroke.opacity)
        val widthPx = PdfPageCoordinateTransform.widthPdfPtToPx(stroke.widthPt, viewport, pageMetrics)

        val fallbackPath = Path()
        val batch = MutableStrokeInputBatch()
        var validCount = 0
        var lastElapsedMs = -1L

        for (pt in stroke.points) {
            val viewPt = PdfPageCoordinateTransform.normalizedToViewPx(
                pt.normX,
                pt.normY,
                viewport,
                pageMetrics.rotationDegrees,
            ) ?: continue
            if (validCount == 0) {
                fallbackPath.moveTo(viewPt.xPx, viewPt.yPx)
            } else {
                fallbackPath.lineTo(viewPt.xPx, viewPt.yPx)
            }
            val rawMs = pt.tOffsetMs.toLong().coerceAtLeast(0L)
            val monotonicMs = if (rawMs <= lastElapsedMs) lastElapsedMs + 4L else rawMs
            lastElapsedMs = monotonicMs
            try {
                batch.add(
                    type = InputToolType.STYLUS,
                    x = viewPt.xPx,
                    y = viewPt.yPx,
                    elapsedTimeMillis = monotonicMs,
                    pressure = pt.pressure.coerceIn(0.0, 1.0).toFloat(),
                )
            } catch (_: Exception) {
                // Skip non-monotonic or duplicate point samples safely.
            }
            validCount += 1
        }

        val builtInkStroke = if (batch.size >= 2) {
            try {
                val family = if (stroke.tool == PdfInkStrokeTool.HIGHLIGHTER) {
                    StockBrushes.highlighter()
                } else {
                    StockBrushes.pressurePen()
                }
                val brush = Brush.createWithColorIntArgb(
                    family = family,
                    colorIntArgb = argb,
                    size = widthPx,
                    epsilon = 0.1f,
                )
                Stroke(brush = brush, inputs = batch)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }

        val entry = CachedBuiltStroke(
            updatedAt = stroke.updatedAt,
            widthPx = w,
            heightPx = h,
            stroke = builtInkStroke,
            fallbackPath = fallbackPath,
            colorArgb = argb,
            strokeWidthPx = widthPx,
        )
        builtStrokeCache[stroke.id] = entry
        return entry
    }

    private fun parseStrokeArgb(hex: String, opacity: Double): Int {
        val parsed = try {
            Color.parseColor(hex)
        } catch (_: Exception) {
            Color.BLACK
        }
        val alpha = (opacity.coerceIn(0.05, 1.0) * 255.0).toInt().coerceIn(12, 255)
        return (alpha shl 24) or (parsed and 0x00FFFFFF)
    }

    private fun mapToolType(toolType: Int): NativeInkPointerToolType = when (toolType) {
        MotionEvent.TOOL_TYPE_STYLUS -> NativeInkPointerToolType.STYLUS
        MotionEvent.TOOL_TYPE_ERASER -> NativeInkPointerToolType.ERASER
        MotionEvent.TOOL_TYPE_FINGER -> NativeInkPointerToolType.FINGER
        MotionEvent.TOOL_TYPE_MOUSE -> NativeInkPointerToolType.MOUSE
        else -> NativeInkPointerToolType.UNKNOWN
    }

    private inner class DryInkLayerView(context: Context) : View(context) {
        private val identityMatrix = Matrix()
        private val fallbackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val viewport = currentViewportGeometry() ?: return
            for (stroke in displayedStrokes) {
                if (stroke.id in pendingErasedIds) continue
                val built = getOrBuildStroke(stroke, viewport)
                if (built.stroke != null) {
                    strokeRenderer.draw(
                        canvas = canvas,
                        stroke = built.stroke,
                        strokeToScreenTransform = identityMatrix,
                    )
                } else {
                    fallbackPaint.color = built.colorArgb
                    fallbackPaint.strokeWidth = built.strokeWidthPx
                    if (stroke.points.size == 1) {
                        val pt = PdfPageCoordinateTransform.normalizedToViewPx(
                            stroke.points[0].normX,
                            stroke.points[0].normY,
                            viewport,
                            pageMetrics.rotationDegrees,
                        )
                        if (pt != null) {
                            fallbackPaint.style = Paint.Style.FILL
                            canvas.drawCircle(pt.xPx, pt.yPx, max(1.5f, built.strokeWidthPx / 2f), fallbackPaint)
                            fallbackPaint.style = Paint.Style.STROKE
                        }
                    } else {
                        canvas.drawPath(built.fallbackPath, fallbackPaint)
                    }
                }
            }
        }
    }

    private inner class HoverCursorOverlayView(context: Context) : View(context) {
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
        }
        private val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 1.5f * density
        }
        private val eraserDashPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = 0xCC0A66FF.toInt()
            strokeWidth = 1.75f * density
            pathEffect = DashPathEffect(floatArrayOf(5f * density, 4f * density), 0f)
        }
        private val eraserFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = 0x1F0A66FF
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            if (gestureController.isLocked) return

            // Active erase cursor during touch
            val ex = eraserCursorX
            val ey = eraserCursorY
            if (isErasing && ex != null && ey != null) {
                val radius = ERASER_RADIUS_DP * density
                canvas.drawCircle(ex, ey, radius, eraserFillPaint)
                canvas.drawCircle(ex, ey, radius, eraserDashPaint)
                return
            }

            // S Pen / USI hover cursor preview
            val hover = gestureController.hoverState
            if (!hover.isHovering || hover.previewMode == StylusHoverPreviewMode.NONE) return

            when (hover.previewMode) {
                StylusHoverPreviewMode.ERASER -> {
                    val radius = ERASER_RADIUS_DP * density
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, eraserFillPaint)
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, eraserDashPaint)
                }

                StylusHoverPreviewMode.HIGHLIGHTER -> {
                    val radius = (activeSizePreset.highlighterSizeDp * density / 2f).coerceIn(6f * density, 22f * density)
                    fillPaint.color = (activeHighlighterColorArgb and 0x00FFFFFF) or 0x55000000
                    ringPaint.color = (activeHighlighterColorArgb and 0x00FFFFFF) or 0xCC000000.toInt()
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, fillPaint)
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, ringPaint)
                }

                StylusHoverPreviewMode.PEN -> {
                    val radius = (activeSizePreset.penSizeDp * density / 2f).coerceIn(3f * density, 14f * density)
                    fillPaint.color = (activePenColorArgb and 0x00FFFFFF) or 0x44000000
                    ringPaint.color = (activePenColorArgb and 0x00FFFFFF) or 0xDD000000.toInt()
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, fillPaint)
                    canvas.drawCircle(hover.xPx, hover.yPx, radius, ringPaint)
                    // Subtle tilt vector indicator when stylus tilt is reported
                    if (hover.tiltRadians > 0.15f) {
                        val indicatorLen = min(14f * density, radius + 8f * density)
                        val tx = hover.xPx + sin(hover.orientationRadians) * indicatorLen
                        val ty = hover.yPx - cos(hover.orientationRadians) * indicatorLen
                        canvas.drawLine(hover.xPx, hover.yPx, tx, ty, ringPaint)
                    }
                    fillPaint.color = activePenColorArgb
                    canvas.drawCircle(hover.xPx, hover.yPx, 1.5f * density, fillPaint)
                }

                StylusHoverPreviewMode.NONE -> Unit
            }
        }
    }

    companion object {
        private const val ERASER_RADIUS_DP: Float = 14f
    }
}
