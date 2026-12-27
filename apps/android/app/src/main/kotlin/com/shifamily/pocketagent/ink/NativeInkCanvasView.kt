package com.shifamily.pocketagent.ink

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.ink.authoring.InProgressStrokeId
import androidx.ink.authoring.InProgressStrokesFinishedListener
import androidx.ink.authoring.InProgressStrokesView
import androidx.ink.brush.Brush
import androidx.ink.brush.StockBrushes
import androidx.ink.geometry.AffineTransform
import androidx.ink.geometry.ImmutableParallelogram
import androidx.ink.geometry.ImmutableVec
import androidx.ink.geometry.Intersection.intersects
import androidx.ink.rendering.android.canvas.CanvasStrokeRenderer
import androidx.ink.strokes.Stroke
import androidx.input.motionprediction.MotionEventPredictor
import com.shifamily.pocketagent.core.NativeInkDrawingPolicy
import com.shifamily.pocketagent.core.NativeInkHistoryStack
import com.shifamily.pocketagent.core.NativeInkPalmRejectionPolicy
import com.shifamily.pocketagent.core.NativeInkPointerDecision
import com.shifamily.pocketagent.core.NativeInkPointerToolType
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.max

/** Active drawing tool inside [NativeInkSheet]. */
enum class NativeInkTool(
    val label: String,
    val wireInkType: String,
) {
    PEN("Pen", "pressurePen"),
    HIGHLIGHTER("Highlighter", "highlighter"),
    ERASER("Eraser", "eraser"),
}

/** Visual-only background paper guide (never rendered into exported PNGs). */
enum class NativeInkGuideStyle(val label: String) {
    BLANK("Blank canvas"),
    RULED("Ruled guide"),
    GRID("Grid guide");

    fun next(): NativeInkGuideStyle = when (this) {
        BLANK -> RULED
        RULED -> GRID
        GRID -> BLANK
    }
}

/** Stroke thickness presets in logical dp/pt. */
enum class NativeInkSizePreset(
    val label: String,
    val penSizeDp: Float,
    val highlighterSizeDp: Float,
) {
    FINE("Fine", penSizeDp = 2.5f, highlighterSizeDp = 12f),
    MEDIUM("Medium", penSizeDp = 4.5f, highlighterSizeDp = 18f),
    BROAD("Broad", penSizeDp = 8.0f, highlighterSizeDp = 26f),
}

/**
 * Reactive controller coordinating [NativeInkCanvasView], strictly in-memory undo/redo history,
 * active Jetpack Ink [Brush] parameters, palm rejection policy, and in-memory PNG/vector export.
 */
@Stable
class NativeInkCanvasController(
    initialDrawingPolicy: NativeInkDrawingPolicy,
) {
    private val history = NativeInkHistoryStack<CapturedInkStroke>()
    private val strokeRenderer: CanvasStrokeRenderer = CanvasStrokeRenderer.create()

    var activeTool: NativeInkTool by mutableStateOf(NativeInkTool.PEN)
    var penColorArgb: Int by mutableIntStateOf(0xFF0B0B0D.toInt())
    var highlighterColorArgb: Int by mutableIntStateOf(0x66FACC15)
    var sizePreset: NativeInkSizePreset by mutableStateOf(NativeInkSizePreset.MEDIUM)
    var drawingPolicy: NativeInkDrawingPolicy by mutableStateOf(initialDrawingPolicy)
    var guideStyle: NativeInkGuideStyle by mutableStateOf(NativeInkGuideStyle.BLANK)

    var strokeCount: Int by mutableIntStateOf(0)
        private set
    var pointCount: Int by mutableIntStateOf(0)
        private set
    var canUndo: Boolean by mutableStateOf(false)
        private set
    var canRedo: Boolean by mutableStateOf(false)
        private set

    val isEmpty: Boolean
        get() = strokeCount == 0

    internal var hostView: NativeInkCanvasView? = null

    val currentColorArgb: Int
        get() = if (activeTool == NativeInkTool.HIGHLIGHTER) highlighterColorArgb else penColorArgb

    fun selectColor(opaqueArgb: Int) {
        if (activeTool == NativeInkTool.HIGHLIGHTER) {
            // Keep highlighter semi-transparent (40% alpha) over ink.
            highlighterColorArgb = (opaqueArgb and 0x00FFFFFF) or 0x66000000
        } else {
            penColorArgb = (opaqueArgb and 0x00FFFFFF) or 0xFF000000.toInt()
        }
    }

    fun buildCurrentBrush(viewDensity: Float): Brush {
        val safeDensity = if (viewDensity.isFinite() && viewDensity > 0f) viewDensity else 2f
        val sizePx = when (activeTool) {
            NativeInkTool.HIGHLIGHTER -> sizePreset.highlighterSizeDp * safeDensity
            else -> sizePreset.penSizeDp * safeDensity
        }
        val family = when (activeTool) {
            NativeInkTool.HIGHLIGHTER -> StockBrushes.highlighter()
            else -> StockBrushes.pressurePen()
        }
        val color = when (activeTool) {
            NativeInkTool.HIGHLIGHTER -> highlighterColorArgb
            else -> penColorArgb
        }
        return Brush.createWithColorIntArgb(
            family = family,
            colorIntArgb = color,
            size = sizePx,
            epsilon = 0.1f,
        )
    }

    internal fun currentStrokes(): List<CapturedInkStroke> = history.currentItems

    /** Returns an immutable snapshot of all finalized strokes currently on this canvas. */
    fun snapshotStrokes(): List<CapturedInkStroke> = history.currentItems.toList()

    /** Replaces the canvas strokes & resets history (used when paging multi-page PDF markup). */
    fun replaceStrokes(strokes: List<CapturedInkStroke>) {
        history.clearAll()
        if (strokes.isNotEmpty()) {
            history.commit(strokes)
        }
        syncMetrics()
        hostView?.cancelActiveInputAndRefresh()
    }

    internal fun commitStrokes(next: List<CapturedInkStroke>) {
        history.commit(next)
        syncMetrics()
        hostView?.invalidateDryLayer()
    }

    internal fun appendFinishedStrokes(finished: List<CapturedInkStroke>) {
        if (finished.isEmpty()) return
        history.commit(history.currentItems + finished)
        syncMetrics()
        hostView?.invalidateDryLayer()
    }

    fun undo() {
        if (history.undo() != null) {
            syncMetrics()
            hostView?.invalidateDryLayer()
        }
    }

    fun redo() {
        if (history.redo() != null) {
            syncMetrics()
            hostView?.invalidateDryLayer()
        }
    }

    fun clearCanvas() {
        if (history.currentItems.isEmpty()) return
        history.commit(emptyList())
        syncMetrics()
        hostView?.cancelActiveInputAndRefresh()
    }

    /** Immediately discards all strokes and undo/redo history from RAM (Cancel / Done / App Lock). */
    fun discardDrawing() {
        history.clearAll()
        syncMetrics()
        hostView?.cancelActiveInputAndRefresh()
    }

    fun export(request: NativeInkRequest): NativeInkResultPayload {
        val view = hostView
        val widthPx = view?.width ?: 0
        val heightPx = view?.height ?: 0
        val density = view?.resources?.displayMetrics?.density ?: 2f
        return NativeInkExporter.export(
            strokes = history.currentItems,
            canvasWidthPx = widthPx,
            canvasHeightPx = heightPx,
            viewDensity = density,
            request = request,
            renderer = strokeRenderer,
        )
    }

    internal fun renderer(): CanvasStrokeRenderer = strokeRenderer

    private fun syncMetrics() {
        val items = history.currentItems
        strokeCount = items.size
        pointCount = items.sumOf { it.stroke.inputs.size }
        canUndo = history.canUndo
        canRedo = history.canRedo
    }
}

/**
 * Low-latency Jetpack Ink drawing surface combining:
 * 1. A visual-only guide layer (blank / ruled / grid),
 * 2. A dry-ink [View] rendered via [CanvasStrokeRenderer], and
 * 3. A front-buffered [InProgressStrokesView] fed through [MotionEventPredictor] and
 *    [NativeInkPalmRejectionPolicy] with unbuffered dispatch (`requestUnbufferedDispatch`).
 */
@SuppressLint("ViewConstructor")
class NativeInkCanvasView(
    context: Context,
    private val controller: NativeInkCanvasController,
    private val transparentBackground: Boolean = false,
) : FrameLayout(context) {

    private val density: Float = resources.displayMetrics.density.coerceAtLeast(1f)
    var inputEnabled: Boolean = true
    private val guideView = GuideOverlayView(context)
    private val dryInkView = DryInkLayerView(context)
    private val inProgressStrokesView = InProgressStrokesView(context)
    private val motionEventPredictor: MotionEventPredictor =
        MotionEventPredictor.newInstance(inProgressStrokesView)

    private var activePointerId: Int = MotionEvent.INVALID_POINTER_ID
    private var activePointerToolType: NativeInkPointerToolType = NativeInkPointerToolType.UNKNOWN
    private var activeStrokeId: InProgressStrokeId? = null
    private var activeStrokeInkType: String = NativeInkTool.PEN.wireInkType
    private var isErasing: Boolean = false
    private var lastEraseX: Float = 0f
    private var lastEraseY: Float = 0f
    private var eraseWorkingStrokes: MutableList<CapturedInkStroke>? = null
    private var eraseDidModify: Boolean = false
    private var eraserCursorX: Float? = null
    private var eraserCursorY: Float? = null
    private var lastStylusEventUptimeMs: Long? = null

    private val strokeInkTypeById = HashMap<InProgressStrokeId, String>()

    private val finishedStrokesListener = object : InProgressStrokesFinishedListener {
        override fun onStrokesFinished(strokes: Map<InProgressStrokeId, Stroke>) {
            if (strokes.isEmpty()) return
            val nowMs = System.currentTimeMillis()
            val captured = ArrayList<CapturedInkStroke>(strokes.size)
            for ((id, stroke) in strokes) {
                val inkType = strokeInkTypeById.remove(id) ?: activeStrokeInkType
                captured.add(
                    CapturedInkStroke(
                        stroke = stroke,
                        inkType = inkType,
                        createdAtEpochMs = nowMs,
                    ),
                )
            }
            controller.appendFinishedStrokes(captured)
            val finishedIds = strokes.keys.toSet()
            // Wait until the dry-ink layer invalidation frame is queued before clearing wet ink.
            dryInkView.invalidate()
            post {
                if (isAttachedToWindow) {
                    inProgressStrokesView.removeFinishedStrokes(finishedIds)
                }
            }
        }
    }

    init {
        setBackgroundColor(if (transparentBackground) Color.TRANSPARENT else Color.WHITE)
        val matchParent = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        if (!transparentBackground) {
            addView(guideView, matchParent)
        }
        addView(dryInkView, matchParent)
        addView(inProgressStrokesView, matchParent)

        inProgressStrokesView.addFinishedStrokesListener(finishedStrokesListener)
        @SuppressLint("ClickableViewAccessibility")
        inProgressStrokesView.setOnTouchListener { view, event ->
            handleInkTouchEvent(view, event)
        }
        controller.hostView = this
    }

    fun updateGuideStyle(style: NativeInkGuideStyle) {
        if (guideView.style != style) {
            guideView.style = style
            guideView.invalidate()
        }
    }

    fun invalidateDryLayer() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            dryInkView.invalidate()
        } else {
            dryInkView.postInvalidate()
        }
    }

    fun cancelActiveInputAndRefresh() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            inProgressStrokesView.cancelUnfinishedStrokes()
            strokeInkTypeById.clear()
            resetActiveGesture()
            dryInkView.invalidate()
        } else {
            post {
                inProgressStrokesView.cancelUnfinishedStrokes()
                strokeInkTypeById.clear()
                resetActiveGesture()
                dryInkView.invalidate()
            }
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        // Pre-warm InProgressStrokesView's front-buffered SurfaceView & renderer synchronously
        // during attach (and trigger a root traversal) so ViewRootImpl creates the BLAST surface
        // immediately on sheet open — before the user's very first pen-down event — eliminating
        // cold-start surface latency and Compose AndroidViewHolder layout deferral.
        inProgressStrokesView.eagerInit()
        rootView?.requestLayout()
        post {
            if (isAttachedToWindow) {
                inProgressStrokesView.eagerInit()
                inProgressStrokesView.requestLayout()
                requestLayout()
                rootView?.requestLayout()
                invalidate()
            }
        }
    }

    override fun onDetachedFromWindow() {
        inProgressStrokesView.removeFinishedStrokesListener(finishedStrokesListener)
        inProgressStrokesView.cancelUnfinishedStrokes()
        strokeInkTypeById.clear()
        resetActiveGesture()
        if (controller.hostView === this) {
            controller.hostView = null
        }
        super.onDetachedFromWindow()
    }

    private fun handleInkTouchEvent(view: View, event: MotionEvent): Boolean {
        if (!inputEnabled) return false
        motionEventPredictor.record(event)
        val action = event.actionMasked
        val actionIndex = event.actionIndex
        val pointerId = event.getPointerId(actionIndex)
        val toolType = mapToolType(event.getToolType(actionIndex))
        val isStylusEvent = toolType == NativeInkPointerToolType.STYLUS || toolType == NativeInkPointerToolType.ERASER
        if (isStylusEvent) {
            lastStylusEventUptimeMs = event.eventTime
        }

        val isPalmFlagged = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            (event.flags and MotionEvent.FLAG_CANCELED) != 0
        } else {
            false
        }

        when (action) {
            MotionEvent.ACTION_DOWN,
            MotionEvent.ACTION_POINTER_DOWN,
            -> {
                val recentStylusAgeMs = lastStylusEventUptimeMs?.let {
                    max(0L, SystemClock.uptimeMillis() - it)
                }
                val decision = NativeInkPalmRejectionPolicy.evaluate(
                    drawingPolicy = controller.drawingPolicy,
                    toolType = toolType,
                    isPalmFlagged = isPalmFlagged,
                    hasActiveStylusStroke = activePointerId != MotionEvent.INVALID_POINTER_ID &&
                        (activePointerToolType == NativeInkPointerToolType.STYLUS ||
                            activePointerToolType == NativeInkPointerToolType.ERASER),
                    recentStylusEventAgeMs = recentStylusAgeMs,
                    touchMajorDp = event.getTouchMajor(actionIndex) / density,
                )

                if (decision == NativeInkPointerDecision.REJECT_PALM ||
                    decision == NativeInkPointerDecision.REJECT_POLICY
                ) {
                    return true
                }

                // Stylus landing while a finger stroke is active cancels the accidental finger stroke.
                if (activePointerId != MotionEvent.INVALID_POINTER_ID) {
                    if (isStylusEvent && activePointerToolType == NativeInkPointerToolType.FINGER) {
                        cancelCurrentStroke(event)
                    } else {
                        return true
                    }
                }

                view.requestUnbufferedDispatch(event)
                activePointerId = pointerId
                activePointerToolType = toolType

                val shouldErase = decision == NativeInkPointerDecision.ACCEPT_ERASER ||
                    controller.activeTool == NativeInkTool.ERASER
                if (shouldErase) {
                    beginErasing(event.getX(actionIndex), event.getY(actionIndex))
                } else {
                    val brush = controller.buildCurrentBrush(density)
                    val inkType = controller.activeTool.wireInkType
                    activeStrokeInkType = inkType
                    val strokeId = inProgressStrokesView.startStroke(
                        event = event,
                        pointerId = pointerId,
                        brush = brush,
                    )
                    activeStrokeId = strokeId
                    strokeInkTypeById[strokeId] = inkType
                }
                return true
            }

            MotionEvent.ACTION_MOVE -> {
                if (activePointerId == MotionEvent.INVALID_POINTER_ID) return true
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
                if (pointerId != activePointerId) return true
                if (isErasing) {
                    continueErasing(event.getX(actionIndex), event.getY(actionIndex))
                    finishErasing()
                } else {
                    val strokeId = activeStrokeId
                    if (strokeId != null) {
                        if (isPalmFlagged && activePointerToolType == NativeInkPointerToolType.FINGER) {
                            inProgressStrokesView.cancelStroke(strokeId, event)
                            strokeInkTypeById.remove(strokeId)
                        } else {
                            inProgressStrokesView.finishStroke(
                                event = event,
                                pointerId = pointerId,
                                strokeId = strokeId,
                            )
                        }
                    }
                    resetActiveGesture()
                }
                return true
            }

            MotionEvent.ACTION_CANCEL -> {
                cancelCurrentStroke(event)
                return true
            }
        }
        return false
    }

    private fun cancelCurrentStroke(event: MotionEvent) {
        val strokeId = activeStrokeId
        if (strokeId != null) {
            inProgressStrokesView.cancelStroke(strokeId, event)
            strokeInkTypeById.remove(strokeId)
        }
        if (isErasing) {
            eraseWorkingStrokes = null
            eraseDidModify = false
            eraserCursorX = null
            eraserCursorY = null
            dryInkView.invalidate()
        }
        resetActiveGesture()
    }

    private fun beginErasing(x: Float, y: Float) {
        isErasing = true
        lastEraseX = x
        lastEraseY = y
        eraserCursorX = x
        eraserCursorY = y
        eraseWorkingStrokes = controller.currentStrokes().toMutableList()
        eraseDidModify = false
        eraseAlongSegment(x, y, x, y)
        dryInkView.invalidate()
    }

    private fun continueErasing(x: Float, y: Float) {
        eraseAlongSegment(lastEraseX, lastEraseY, x, y)
        lastEraseX = x
        lastEraseY = y
        eraserCursorX = x
        eraserCursorY = y
        dryInkView.invalidate()
    }

    private fun finishErasing() {
        val updated = eraseWorkingStrokes
        val modified = eraseDidModify
        resetActiveGesture()
        if (modified && updated != null) {
            controller.commitStrokes(updated)
        } else {
            dryInkView.invalidate()
        }
    }

    private fun eraseAlongSegment(x0: Float, y0: Float, x1: Float, y1: Float) {
        val working = eraseWorkingStrokes ?: return
        if (working.isEmpty()) return

        val eraserDiameterPx = ERASER_RADIUS_DP * 2f * density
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

        val iterator = working.iterator()
        while (iterator.hasNext()) {
            val item = iterator.next()
            if (eraserBox.intersects(item.stroke.shape, AffineTransform.IDENTITY)) {
                iterator.remove()
                eraseDidModify = true
            }
        }
    }

    private fun resetActiveGesture() {
        activePointerId = MotionEvent.INVALID_POINTER_ID
        activePointerToolType = NativeInkPointerToolType.UNKNOWN
        activeStrokeId = null
        isErasing = false
        eraseWorkingStrokes = null
        eraseDidModify = false
        eraserCursorX = null
        eraserCursorY = null
    }

    private fun mapToolType(toolType: Int): NativeInkPointerToolType = when (toolType) {
        MotionEvent.TOOL_TYPE_STYLUS -> NativeInkPointerToolType.STYLUS
        MotionEvent.TOOL_TYPE_ERASER -> NativeInkPointerToolType.ERASER
        MotionEvent.TOOL_TYPE_FINGER -> NativeInkPointerToolType.FINGER
        MotionEvent.TOOL_TYPE_MOUSE -> NativeInkPointerToolType.MOUSE
        else -> NativeInkPointerToolType.UNKNOWN
    }

    private inner class GuideOverlayView(context: Context) : View(context) {
        var style: NativeInkGuideStyle = NativeInkGuideStyle.BLANK
        private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0xFFE6E6EB.toInt()
            strokeWidth = 0.75f * density
            style = Paint.Style.STROKE
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            if (style == NativeInkGuideStyle.BLANK) return
            val spacing = 28f * density
            var y = spacing
            while (y < height) {
                canvas.drawLine(0f, y, width.toFloat(), y, linePaint)
                y += spacing
            }
            if (style == NativeInkGuideStyle.GRID) {
                var x = spacing
                while (x < width) {
                    canvas.drawLine(x, 0f, x, height.toFloat(), linePaint)
                    x += spacing
                }
            }
        }
    }

    private inner class DryInkLayerView(context: Context) : View(context) {
        private val identityMatrix = Matrix()
        private val eraserPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0x800A66FF.toInt()
            strokeWidth = 1.5f * density
            style = Paint.Style.STROKE
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val renderer = controller.renderer()
            val toDraw = eraseWorkingStrokes ?: controller.currentStrokes()
            for (item in toDraw) {
                renderer.draw(
                    canvas = canvas,
                    stroke = item.stroke,
                    strokeToScreenTransform = identityMatrix,
                )
            }
            val ex = eraserCursorX
            val ey = eraserCursorY
            if (isErasing && ex != null && ey != null) {
                canvas.drawCircle(ex, ey, ERASER_RADIUS_DP * density, eraserPaint)
            }
        }
    }

    companion object {
        private const val ERASER_RADIUS_DP: Float = 14f
    }
}
