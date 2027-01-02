package com.shifamily.pocketagent.ui.terminal

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StrikethroughSpan
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import android.util.TypedValue
import android.view.GestureDetector
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AcUnit
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Tag
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeTerminalSelectionSnapshot
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.TerminalArrowDirection
import com.shifamily.pocketagent.core.TerminalCellAttributes
import com.shifamily.pocketagent.core.TerminalGridCalculator
import com.shifamily.pocketagent.core.TerminalGridSize
import com.shifamily.pocketagent.core.TerminalImeComposer
import com.shifamily.pocketagent.core.TerminalKeyEncoder
import com.shifamily.pocketagent.core.TerminalKeyModifiers
import com.shifamily.pocketagent.core.TerminalLine
import com.shifamily.pocketagent.core.TerminalPinchQuantizer
import com.shifamily.pocketagent.core.TerminalSelectableTokenKind
import com.shifamily.pocketagent.core.TerminalSpecialKey
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

// ---- Native Terminal Dark Chrome Theme (`#0b0e13`, matches iOS PA-394 & web xterm.js) ----

object NativeTerminalTheme {
    const val BACKGROUND_ARGB: Int = 0xFF0B0E13.toInt()
    const val FOREGROUND_ARGB: Int = 0xFFE6EDF3.toInt()
    const val CURSOR_ARGB: Int = 0xFF58A6FF.toInt()

    val Background = Color(0xFF0B0E13)
    val SurfaceElevated = Color(0xFF141922)
    val Foreground = Color(0xFFE6EDF3)
    val Border = Color.White.copy(alpha = 0.12f)
    val TextDim = Color.White.copy(alpha = 0.64f)
    val AccentBlue = Color(0xFF79C0FF)
    val CursorBlue = Color(0xFF58A6FF)
    val StatusGreen = Color(0xFF3FB950)
    val StatusBrightGreen = Color(0xFF56D364)
    val StatusAmber = Color(0xFFD29922)
    val StatusBrightAmber = Color(0xFFE3B341)
    val StatusAmberBannerBg = Color(0xFF261E0C)
    val StatusRed = Color(0xFFFF7B72)
}

/**
 * 120 Hz hardware-accelerated Android `View` rendering a [NativeTerminalStore]'s
 * VT100 / xterm-256 / truecolor screen buffer directly onto a [Canvas] (PA-407).
 *
 * - Draws strictly the visible row slice (O(visibleRows) per frame even at 5,000 scrollback lines).
 * - Coalesces contiguous background rects and styled width-1 text runs to minimize draw calls.
 * - Handles smooth `OverScroller` inertial scrollback, two-finger pinch-to-zoom (`9..28 pt`),
 *   single-tap IME focus, long-press Native Touch Selection Mode, software keyboard
 *   `InputConnection`, and full hardware keyboard pass-through (Esc, Ctrl+C/D/Z/L/R, Tab,
 *   Alt+arrows, Ctrl+K mode-preserving clear, DECCKM arrows).
 * - Strictly renders blank `#0b0e13` and ignores input/gestures while App Lock is active.
 */
internal class NativeTerminalCanvasView(context: Context) : View(context) {

    var terminalStore: NativeTerminalStore? = null
        set(value) {
            if (field !== value) {
                field = value
                lastObservedRevision = -1L
                lastObservedTotalLines = 0
                scrollFromBottomPx = 0f
                imeComposer.cancel()
                notifyScrolledUpIfChanged(false)
                postInvalidateOnAnimation()
            }
        }

    var isLocked: Boolean = false
        set(value) {
            if (field != value) {
                field = value
                if (value) {
                    scroller.forceFinished(true)
                    scrollFromBottomPx = 0f
                    imeComposer.cancel()
                    hideSoftKeyboard()
                    clearFocus()
                    onFocusStateChanged?.invoke(false)
                }
                invalidate()
            }
        }

    var isCtrlLatched: Boolean = false
    var isAltLatched: Boolean = false

    var onSendText: ((String) -> Unit)? = null
    var onClearModifiers: (() -> Unit)? = null
    var onClearScrollbackAndScreen: (() -> Unit)? = null
    var onPasteRequested: (() -> Unit)? = null
    var onEnterSelectionMode: (() -> Unit)? = null
    var onFontSizeChanged: ((Int) -> Unit)? = null
    var onViewportGridSizeChanged: ((TerminalGridSize) -> Unit)? = null
    var onScrolledUpChanged: ((Boolean) -> Unit)? = null
    var onFocusStateChanged: ((Boolean) -> Unit)? = null
    var onHaptic: ((NativeHapticStyle) -> Unit)? = null

    private var fontSizePt: Int = 13
    private var lastReportedGridSize: TerminalGridSize? = null
    private var lastObservedRevision: Long = -1L
    private var lastObservedTotalLines: Int = 0
    private var lastObservedAlternate: Boolean = false

    private val terminalTypefaces: TerminalTypefaces = loadTerminalTypefaces(context)
    private val regularTypeface: Typeface = terminalTypefaces.regular
    private val boldTypeface: Typeface = terminalTypefaces.bold
    private val italicTypeface: Typeface = terminalTypefaces.italic
    private val boldItalicTypeface: Typeface = terminalTypefaces.boldItalic

    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
        typeface = regularTypeface
        color = NativeTerminalTheme.FOREGROUND_ARGB
    }
    private val bgPaint = Paint().apply {
        style = Paint.Style.FILL
    }
    private val cursorPaint = Paint().apply {
        color = NativeTerminalTheme.CURSOR_ARGB
        style = Paint.Style.FILL
    }
    private val cursorOutlinePaint = Paint().apply {
        color = NativeTerminalTheme.CURSOR_ARGB
        style = Paint.Style.STROKE
        strokeWidth = dpToPx(1.5f)
    }
    private val composingBgPaint = Paint().apply {
        color = 0xE621262D.toInt()
        style = Paint.Style.FILL
    }
    private val composingTextPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
        typeface = regularTypeface
        color = NativeTerminalTheme.FOREGROUND_ARGB
        isUnderlineText = true
    }

    private val horizontalInsetPx: Float = dpToPx(8f)
    private val verticalInsetPx: Float = dpToPx(6f)
    private var cellWidthPx: Float = 16f
    private var lineHeightPx: Float = 32f
    private var baselineOffsetPx: Float = 24f

    /** Distance in pixels scrolled UP above the bottom (0f = pinned to latest output). */
    private var scrollFromBottomPx: Float = 0f
    private var cachedMaxScrollPx: Float = 0f
    private var lastReportedScrolledUp: Boolean = false

    private val scroller = OverScroller(context)
    private val pinchQuantizer = TerminalPinchQuantizer()
    private val imeComposer = TerminalImeComposer()
    private val runBuilder = StringBuilder(256)

    private var cursorBlinkOn: Boolean = true
    private val cursorBlinkRunnable = object : Runnable {
        override fun run() {
            if (!isAttachedToWindow || isLocked || !hasFocus()) {
                cursorBlinkOn = true
                return
            }
            cursorBlinkOn = !cursorBlinkOn
            postInvalidateOnAnimation()
            postDelayed(this, CURSOR_BLINK_MS)
        }
    }

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
                if (isLocked) return false
                parent?.requestDisallowInterceptTouchEvent(true)
                pinchQuantizer.begin(initialFontSizePt = fontSizePt)
                return true
            }

            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (isLocked) return false
                val steps = pinchQuantizer.updateIncrementalFactor(detector.scaleFactor.toDouble())
                if (steps.isNotEmpty()) {
                    var next = fontSizePt
                    for (delta in steps) {
                        next = pinchQuantizer.stepFontSize(next, delta)
                    }
                    if (next != fontSizePt) {
                        applyFontSize(next, notify = true)
                        onHaptic?.invoke(NativeHapticStyle.SELECTION)
                    }
                }
                return true
            }

            override fun onScaleEnd(detector: ScaleGestureDetector) {
                pinchQuantizer.end()
            }
        },
    ).apply {
        isQuickScaleEnabled = false
    }

    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean {
                if (!scroller.isFinished) {
                    scroller.abortAnimation()
                }
                return true
            }

            override fun onSingleTapUp(e: MotionEvent): Boolean {
                if (isLocked) return false
                requestFocus()
                showSoftKeyboard()
                performClick()
                return true
            }

            override fun onLongPress(e: MotionEvent) {
                if (isLocked) return
                onEnterSelectionMode?.invoke()
            }

            override fun onScroll(
                e1: MotionEvent?,
                e2: MotionEvent,
                distanceX: Float,
                distanceY: Float,
            ): Boolean {
                if (isLocked || scaleDetector.isInProgress) return false
                val maxScroll = cachedMaxScrollPx
                if (maxScroll <= 0f) return false
                parent?.requestDisallowInterceptTouchEvent(true)
                // Dragging finger DOWN (distanceY < 0) moves up into older scrollback (increases scrollFromBottomPx).
                scrollFromBottomPx = (scrollFromBottomPx - distanceY).coerceIn(0f, maxScroll)
                notifyScrolledUpIfChanged(scrollFromBottomPx > lineHeightPx * 0.5f)
                postInvalidateOnAnimation()
                return true
            }

            override fun onFling(
                e1: MotionEvent?,
                e2: MotionEvent,
                velocityX: Float,
                velocityY: Float,
            ): Boolean {
                if (isLocked || scaleDetector.isInProgress) return false
                val maxScroll = cachedMaxScrollPx
                if (maxScroll <= 0f) return false
                scroller.forceFinished(true)
                scroller.fling(
                    0,
                    scrollFromBottomPx.roundToInt(),
                    0,
                    velocityY.roundToInt(),
                    0,
                    0,
                    0,
                    ceil(maxScroll).toInt(),
                )
                postInvalidateOnAnimation()
                return true
            }
        },
    )

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        isClickable = true
        setBackgroundColor(NativeTerminalTheme.BACKGROUND_ARGB)
        contentDescription = "Terminal output"
        recomputeFontMetrics()
    }

    fun setFontSizePt(pt: Int) {
        val clamped = TerminalPinchQuantizer.clampFontSize(pt)
        if (clamped != fontSizePt) {
            applyFontSize(clamped, notify = false)
        }
    }

    fun notifyBufferUpdated(revision: Long, totalLineCount: Int, isAlternate: Boolean) {
        if (revision == lastObservedRevision &&
            totalLineCount == lastObservedTotalLines &&
            isAlternate == lastObservedAlternate
        ) {
            return
        }
        val prevTotal = lastObservedTotalLines
        val prevAlt = lastObservedAlternate
        lastObservedRevision = revision
        lastObservedTotalLines = totalLineCount
        lastObservedAlternate = isAlternate

        if (isAlternate) {
            scroller.forceFinished(true)
            scrollFromBottomPx = 0f
            notifyScrolledUpIfChanged(false)
        } else if (prevAlt) {
            scrollFromBottomPx = 0f
            notifyScrolledUpIfChanged(false)
        } else if (scrollFromBottomPx > 0.5f && totalLineCount > prevTotal) {
            // Keep the viewport anchored on the same scrollback line while reading history.
            val added = totalLineCount - prevTotal
            scrollFromBottomPx += added * lineHeightPx
        }
        cursorBlinkOn = true
        postInvalidateOnAnimation()
    }

    fun scrollToBottom() {
        scroller.forceFinished(true)
        scrollFromBottomPx = 0f
        notifyScrolledUpIfChanged(false)
        postInvalidateOnAnimation()
    }

    fun showSoftKeyboard() {
        if (isLocked) return
        post {
            if (!isAttachedToWindow || isLocked) return@post
            requestFocus()
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.showSoftInput(this, 0)
        }
    }

    fun hideSoftKeyboard() {
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(windowToken, 0)
    }

    private fun applyFontSize(pt: Int, notify: Boolean) {
        fontSizePt = pt
        recomputeFontMetrics()
        reportViewportGridSize()
        postInvalidateOnAnimation()
        if (notify) {
            onFontSizeChanged?.invoke(pt)
        }
    }

    private fun recomputeFontMetrics() {
        val textSizePx = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP,
            fontSizePt.toFloat(),
            resources.displayMetrics,
        )
        textPaint.textSize = textSizePx
        textPaint.typeface = regularTypeface
        cellWidthPx = textPaint.measureText("M").coerceAtLeast(1f)
        val fm = textPaint.fontMetrics
        val glyphHeight = (fm.descent - fm.ascent + fm.leading).coerceAtLeast(1f)
        val lineScale = if (terminalTypefaces.usesBundledFont) 1.06f else 1.15f
        lineHeightPx = ceil(glyphHeight * lineScale).coerceAtLeast(1f)
        baselineOffsetPx = -fm.ascent + (lineHeightPx - (fm.descent - fm.ascent)) * 0.5f
    }

    private fun reportViewportGridSize() {
        if (width <= 0 || height <= 0) return
        val size = TerminalGridCalculator.calculate(
            viewportWidth = width.toDouble(),
            viewportHeight = height.toDouble(),
            cellWidth = cellWidthPx.toDouble(),
            cellHeight = lineHeightPx.toDouble(),
            horizontalInset = horizontalInsetPx.toDouble(),
            verticalInset = verticalInsetPx.toDouble(),
        ) ?: return
        if (size != lastReportedGridSize) {
            lastReportedGridSize = size
            onViewportGridSizeChanged?.invoke(size)
        }
    }

    private fun notifyScrolledUpIfChanged(scrolledUp: Boolean) {
        if (scrolledUp != lastReportedScrolledUp) {
            lastReportedScrolledUp = scrolledUp
            onScrolledUpChanged?.invoke(scrolledUp)
        }
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        reportViewportGridSize()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        reportViewportGridSize()
        val focusedNow = hasFocus() && !isLocked
        if (focusedNow) {
            restartCursorBlink()
        }
        onFocusStateChanged?.invoke(focusedNow)
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(cursorBlinkRunnable)
        scroller.forceFinished(true)
        imeComposer.cancel()
        onFocusStateChanged?.invoke(false)
        super.onDetachedFromWindow()
    }

    override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
        removeCallbacks(cursorBlinkRunnable)
        cursorBlinkOn = true
        val effectiveFocus = gainFocus && !isLocked
        if (effectiveFocus) {
            restartCursorBlink()
        } else {
            imeComposer.cancel()
        }
        onFocusStateChanged?.invoke(effectiveFocus)
        postInvalidateOnAnimation()
    }

    private fun restartCursorBlink() {
        removeCallbacks(cursorBlinkRunnable)
        cursorBlinkOn = true
        postDelayed(cursorBlinkRunnable, CURSOR_BLINK_MS)
    }

    override fun performClick(): Boolean = super.performClick()

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (isLocked) return false
        if (event.actionMasked == MotionEvent.ACTION_DOWN && !hasFocus()) {
            requestFocus()
        }
        val scaleHandled = scaleDetector.onTouchEvent(event)
        val gestureHandled = if (!scaleDetector.isInProgress) {
            gestureDetector.onTouchEvent(event)
        } else {
            true
        }
        return scaleHandled || gestureHandled || super.onTouchEvent(event)
    }

    override fun onCheckIsTextEditor(): Boolean = !isLocked

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_ACTION_NONE
        cancelComposingIfNeeded()
        return object : BaseInputConnection(this, false) {
            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                if (isLocked) {
                    cancelComposingIfNeeded()
                    return false
                }
                val wasComposing = imeComposer.isComposing
                val committed = imeComposer.commitText(text)
                if (wasComposing) {
                    postInvalidateOnAnimation()
                }
                if (committed != null) {
                    dispatchCommittedText(committed)
                }
                return committed != null || wasComposing
            }

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                if (isLocked) {
                    cancelComposingIfNeeded()
                    return false
                }
                val previous = imeComposer.composingText
                imeComposer.setComposingText(text)
                if (imeComposer.composingText != previous) {
                    postInvalidateOnAnimation()
                }
                return true
            }

            override fun finishComposingText(): Boolean {
                if (isLocked) {
                    cancelComposingIfNeeded()
                    return false
                }
                val pending = imeComposer.finishComposingText()
                if (pending != null) {
                    postInvalidateOnAnimation()
                    dispatchCommittedText(pending)
                }
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                if (isLocked) return false
                val previous = imeComposer.composingText
                val ptyDeletes = imeComposer.deleteSurroundingText(beforeLength, afterLength)
                if (imeComposer.composingText != previous) {
                    postInvalidateOnAnimation()
                }
                if (ptyDeletes > 0) {
                    emitInput("\u007F".repeat(ptyDeletes))
                }
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
                if (isLocked) return false
                val previous = imeComposer.composingText
                val ptyDeletes = imeComposer.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
                if (imeComposer.composingText != previous) {
                    postInvalidateOnAnimation()
                }
                if (ptyDeletes > 0) {
                    emitInput("\u007F".repeat(ptyDeletes))
                }
                return true
            }

            override fun closeConnection() {
                cancelComposingIfNeeded()
                super.closeConnection()
            }

            override fun sendKeyEvent(event: KeyEvent): Boolean {
                if (event.action == KeyEvent.ACTION_DOWN) {
                    return onKeyDown(event.keyCode, event)
                }
                return true
            }
        }
    }

    private fun cancelComposingIfNeeded() {
        if (imeComposer.isComposing) {
            imeComposer.cancel()
            postInvalidateOnAnimation()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (isLocked || !AppLockPolicy.allowsNativeTerminalInput(isLocked = false)) return false
        if (isModifierOnlyKey(keyCode)) return false

        // Mode-preserving clear scrollback & visible screen (`Ctrl+K` / `Meta+K`).
        if (keyCode == KeyEvent.KEYCODE_K && (event.isCtrlPressed || event.isMetaPressed || isCtrlLatched)) {
            cancelComposingIfNeeded()
            clearLatchedModifiersIfNeeded()
            onClearScrollbackAndScreen?.invoke()
            return true
        }

        // Clipboard paste (`Meta+V` or `Ctrl+Shift+V`; plain `Ctrl+V` sends 0x16 to PTY).
        if (keyCode == KeyEvent.KEYCODE_V &&
            (event.isMetaPressed || (event.isCtrlPressed && event.isShiftPressed))
        ) {
            cancelComposingIfNeeded()
            clearLatchedModifiersIfNeeded()
            onPasteRequested?.invoke()
            return true
        }

        // While an IME composing span is active, consume plain backspace locally, flush on Enter,
        // and cancel on Escape/control shortcuts before forwarding the key to the PTY.
        if (imeComposer.isComposing) {
            when (keyCode) {
                KeyEvent.KEYCODE_DEL -> {
                    val ptyDeletes = imeComposer.deleteSurroundingTextInCodePoints(1)
                    postInvalidateOnAnimation()
                    if (ptyDeletes == 0) return true
                }

                KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    val pending = imeComposer.finishComposingText()
                    postInvalidateOnAnimation()
                    if (pending != null) dispatchCommittedText(pending)
                }

                else -> cancelComposingIfNeeded()
            }
        }

        val ctrl = event.isCtrlPressed || isCtrlLatched
        val alt = event.isAltPressed || isAltLatched
        val shift = event.isShiftPressed
        val isAltRight = (event.metaState and KeyEvent.META_ALT_RIGHT_ON) != 0
        val isAltLeft = (event.metaState and KeyEvent.META_ALT_LEFT_ON) != 0
        val modifiers = TerminalKeyModifiers(shift = shift, alt = alt, ctrl = ctrl)
        val appCursor = terminalStore?.currentState?.applicationCursorMode == true

        val special = mapSpecialKey(keyCode)
        if (special != null) {
            val seq = TerminalKeyEncoder.specialKeySequence(
                key = special,
                modifiers = modifiers,
                applicationCursorMode = appCursor,
            )
            clearLatchedModifiersIfNeeded()
            emitInput(seq)
            return true
        }

        if (ctrl || alt) {
            val composedUnicode = event.unicodeChar
            val baseUnicode = event.getUnicodeChar(if (shift && !ctrl) KeyEvent.META_SHIFT_ON else 0)
            // Respect AltGr-composed characters (e.g. `@`, `€`, `{`, `}` on international keyboards)
            // instead of hijacking them as Meta (`ESC`) sequences.
            if (composedUnicode != 0 &&
                (composedUnicode and KeyCharacterMap.COMBINING_ACCENT) == 0 &&
                TerminalKeyEncoder.isAltGrComposedCharacter(
                    isAltRightPressed = isAltRight,
                    isAltLeftPressed = isAltLeft,
                    isAltLatched = isAltLatched,
                    isCtrlLatched = isCtrlLatched,
                    composedUnicode = composedUnicode,
                    baseUnicode = baseUnicode,
                )
            ) {
                emitInput(String(Character.toChars(composedUnicode)))
                return true
            }
            if (baseUnicode != 0 && (baseUnicode and KeyCharacterMap.COMBINING_ACCENT) == 0) {
                val charStr = String(Character.toChars(baseUnicode))
                val encoded = TerminalKeyEncoder.hardwareCharacterSequence(charStr, modifiers)
                if (encoded != null) {
                    clearLatchedModifiersIfNeeded()
                    emitInput(encoded)
                    return true
                }
            }
            return false
        }

        val unicode = event.unicodeChar
        if (unicode != 0 && (unicode and KeyCharacterMap.COMBINING_ACCENT) == 0) {
            val text = String(Character.toChars(unicode))
            emitInput(text)
            return true
        }

        return super.onKeyDown(keyCode, event)
    }

    private fun dispatchCommittedText(raw: String) {
        if (raw.isEmpty()) return
        val normalized = raw.replace("\r\n", "\r").replace('\n', '\r')
        if (isCtrlLatched || isAltLatched) {
            val ctrl = isCtrlLatched
            val alt = isAltLatched
            clearLatchedModifiersIfNeeded()
            val firstCp = normalized.codePointAt(0)
            val firstLen = Character.charCount(firstCp)
            val firstStr = normalized.substring(0, firstLen)
            val rest = normalized.substring(firstLen)
            val prefix = when {
                ctrl -> {
                    val c = TerminalKeyEncoder.ctrlSequence(firstStr) ?: firstStr
                    if (alt) TerminalKeyEncoder.metaSequence(c) else c
                }

                alt -> TerminalKeyEncoder.metaSequence(firstStr)
                else -> firstStr
            }
            emitInput(prefix + rest)
        } else {
            emitInput(normalized)
        }
    }

    private fun clearLatchedModifiersIfNeeded() {
        if (isCtrlLatched || isAltLatched) {
            isCtrlLatched = false
            isAltLatched = false
            onClearModifiers?.invoke()
        }
    }

    private fun emitInput(text: String) {
        if (text.isEmpty() || isLocked) return
        if (scrollFromBottomPx > 0f) {
            scrollToBottom()
        }
        onSendText?.invoke(text)
    }

    override fun onDraw(canvas: Canvas) {
        // Use drawRect (never drawColor) so hardware-accelerated Compose AndroidView never
        // fills outside this view's local bounds over sibling sidebar/toolbar composables.
        bgPaint.color = NativeTerminalTheme.BACKGROUND_ARGB
        canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), bgPaint)
        if (isLocked) return
        val store = terminalStore ?: return

        val usableHeight = max(0f, height - verticalInsetPx * 2f)
        if (usableHeight <= 0f || lineHeightPx <= 0f) return

        val rowsFit = max(1, floor(usableHeight / lineHeightPx).toInt())
        val totalHint = max(1, store.currentState.totalLineCount)
        // Anchor the bottom rest position on an exact row boundary so leftover fractional
        // vertical pixels stay below the last row instead of peeking a sliver at the top.
        val tentativeMaxScroll = max(0f, (totalHint - rowsFit) * lineHeightPx)
        if (scroller.computeScrollOffset()) {
            scrollFromBottomPx = scroller.currY.toFloat().coerceIn(0f, tentativeMaxScroll)
            notifyScrolledUpIfChanged(scrollFromBottomPx > lineHeightPx * 0.5f)
            postInvalidateOnAnimation()
        }
        val clampedScrollHint = scrollFromBottomPx.coerceIn(0f, tentativeMaxScroll)
        val topVisibleOffsetPx = max(0f, tentativeMaxScroll - clampedScrollHint)
        val firstRow = max(0, floor(topVisibleOffsetPx / lineHeightPx).toInt())
        val visibleRows = ceil(usableHeight / lineHeightPx).toInt() + 2

        val frame = store.captureRenderFrame(firstAbsoluteRow = firstRow, maxRows = visibleRows) ?: return
        val maxScroll = if (frame.isAlternateScreenActive) {
            0f
        } else {
            val topRowsAboveBottom = max(frame.activeScrollbackCount, frame.totalLineCount - rowsFit)
            max(0f, topRowsAboveBottom * lineHeightPx)
        }
        cachedMaxScrollPx = maxScroll
        scrollFromBottomPx = if (frame.isAlternateScreenActive) 0f else scrollFromBottomPx.coerceIn(0f, maxScroll)
        if (frame.isAlternateScreenActive && lastReportedScrolledUp) {
            notifyScrolledUpIfChanged(false)
        }

        val topContentY = verticalInsetPx - (maxScroll - scrollFromBottomPx)
        val clipSave = canvas.save()
        canvas.clipRect(
            horizontalInsetPx,
            verticalInsetPx,
            (width - horizontalInsetPx).coerceAtLeast(horizontalInsetPx),
            (height - verticalInsetPx).coerceAtLeast(verticalInsetPx),
        )

        for (i in frame.lines.indices) {
            val absRow = frame.firstAbsoluteRow + i
            val y = topContentY + absRow * lineHeightPx
            if (y + lineHeightPx < 0f || y > height) continue
            drawTerminalLine(canvas, frame.lines[i], y)
        }

        if (frame.cursorVisible) {
            val cursorAbsRow = frame.activeScrollbackCount + frame.cursorRow
            val cy = topContentY + cursorAbsRow * lineHeightPx
            if (cy + lineHeightPx >= 0f && cy <= height) {
                val cx = horizontalInsetPx + frame.cursorCol * cellWidthPx
                if (hasFocus()) {
                    if (cursorBlinkOn) {
                        cursorPaint.alpha = 0xB8
                        canvas.drawRect(cx, cy + 1f, cx + cellWidthPx, cy + lineHeightPx - 1f, cursorPaint)
                    } else {
                        cursorOutlinePaint.alpha = 0x80
                        canvas.drawRect(cx + 1f, cy + 2f, cx + cellWidthPx - 1f, cy + lineHeightPx - 2f, cursorOutlinePaint)
                    }
                } else {
                    cursorOutlinePaint.alpha = 0x66
                    canvas.drawRect(cx + 1f, cy + 2f, cx + cellWidthPx - 1f, cy + lineHeightPx - 2f, cursorOutlinePaint)
                }
            }
        }

        val preview = imeComposer.composingText
        if (preview.isNotEmpty() && scrollFromBottomPx <= 0.5f) {
            val cursorAbsRow = frame.activeScrollbackCount + frame.cursorRow
            val cy = topContentY + cursorAbsRow * lineHeightPx
            if (cy + lineHeightPx >= 0f && cy <= height) {
                composingTextPaint.textSize = textPaint.textSize
                val clippedPreview = if (preview.length <= 120) preview else preview.takeLast(120)
                val padX = dpToPx(2f)
                val textWidth = composingTextPaint.measureText(clippedPreview)
                val maxRight = (width - horizontalInsetPx).coerceAtLeast(horizontalInsetPx)
                val rawLeft = horizontalInsetPx + frame.cursorCol * cellWidthPx
                val drawLeft = rawLeft.coerceAtMost((maxRight - textWidth - padX * 2f).coerceAtLeast(horizontalInsetPx))
                val drawRight = (drawLeft + textWidth + padX * 2f).coerceAtMost(maxRight)
                canvas.drawRect(drawLeft, cy, drawRight, cy + lineHeightPx, composingBgPaint)
                canvas.drawText(clippedPreview, drawLeft + padX, cy + baselineOffsetPx, composingTextPaint)
            }
        }

        canvas.restoreToCount(clipSave)
    }

    private fun drawTerminalLine(canvas: Canvas, line: TerminalLine, y: Float) {
        val cells = line.cells
        val count = cells.size
        if (count == 0) return

        // Pass 1: coalesce contiguous non-default background spans.
        var col = 0
        while (col < count) {
            val resolved = cells[col].attributes.resolvedColors()
            if (!resolved.hasNonDefaultBackground) {
                col += 1
                continue
            }
            val bgArgb = resolved.background.argbInt
            val startCol = col
            col += 1
            while (col < count) {
                val next = cells[col].attributes.resolvedColors()
                if (!next.hasNonDefaultBackground || next.background.argbInt != bgArgb) break
                col += 1
            }
            bgPaint.color = bgArgb
            canvas.drawRect(
                horizontalInsetPx + startCol * cellWidthPx,
                y,
                horizontalInsetPx + col * cellWidthPx,
                y + lineHeightPx,
                bgPaint,
            )
        }

        // Pass 2: coalesce contiguous width-1 styled text runs.
        val baseline = y + baselineOffsetPx
        col = 0
        while (col < count) {
            val cell = cells[col]
            if (cell.width == 0.toByte() || cell.attributes.isHidden || cell.isBlankSpace) {
                if (cell.isBlankSpace && (cell.attributes.isUnderline || cell.attributes.isStrikethrough) && !cell.attributes.isHidden) {
                    applyTextPaintAttributes(cell.attributes)
                    canvas.drawText(" ", horizontalInsetPx + col * cellWidthPx, baseline, textPaint)
                }
                col += 1
                continue
            }

            val attrs = cell.attributes
            applyTextPaintAttributes(attrs)

            if (cell.width == 2.toByte() || cell.extended != null || cell.codePoint > 0x7E) {
                canvas.drawText(cell.displayString, horizontalInsetPx + col * cellWidthPx, baseline, textPaint)
                col += if (cell.width == 2.toByte()) 2 else 1
                continue
            }

            val startCol = col
            runBuilder.setLength(0)
            while (col < count) {
                val c = cells[col]
                if (c.width != 1.toByte() || c.extended != null || c.codePoint > 0x7E) break
                if (c.attributes != attrs) break
                if (c.attributes.isHidden) break
                runBuilder.append(c.codePoint.toChar())
                col += 1
            }
            if (runBuilder.isNotEmpty()) {
                canvas.drawText(runBuilder, 0, runBuilder.length, horizontalInsetPx + startCol * cellWidthPx, baseline, textPaint)
            }
        }
    }

    private fun applyTextPaintAttributes(attrs: TerminalCellAttributes) {
        val resolved = attrs.resolvedColors()
        val fgArgb = resolved.foreground.argbInt
        textPaint.color = if (attrs.isDim) {
            (0x99 shl 24) or (fgArgb and 0x00FFFFFF)
        } else {
            fgArgb
        }
        textPaint.typeface = when {
            attrs.isBold && attrs.isItalic -> boldItalicTypeface
            attrs.isBold -> boldTypeface
            attrs.isItalic -> italicTypeface
            else -> regularTypeface
        }
        textPaint.isUnderlineText = attrs.isUnderline
        textPaint.isStrikeThruText = attrs.isStrikethrough
    }

    private fun dpToPx(dp: Float): Float = dp * resources.displayMetrics.density

    companion object {
        private const val CURSOR_BLINK_MS: Long = 530L

        private fun isModifierOnlyKey(keyCode: Int): Boolean = when (keyCode) {
            KeyEvent.KEYCODE_SHIFT_LEFT,
            KeyEvent.KEYCODE_SHIFT_RIGHT,
            KeyEvent.KEYCODE_CTRL_LEFT,
            KeyEvent.KEYCODE_CTRL_RIGHT,
            KeyEvent.KEYCODE_ALT_LEFT,
            KeyEvent.KEYCODE_ALT_RIGHT,
            KeyEvent.KEYCODE_META_LEFT,
            KeyEvent.KEYCODE_META_RIGHT,
            KeyEvent.KEYCODE_CAPS_LOCK,
            KeyEvent.KEYCODE_NUM_LOCK,
            KeyEvent.KEYCODE_SCROLL_LOCK,
            KeyEvent.KEYCODE_FUNCTION,
            -> true

            else -> false
        }

        private fun mapSpecialKey(keyCode: Int): TerminalSpecialKey? = when (keyCode) {
            KeyEvent.KEYCODE_ESCAPE -> TerminalSpecialKey.Escape
            KeyEvent.KEYCODE_TAB -> TerminalSpecialKey.Tab
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> TerminalSpecialKey.Enter
            KeyEvent.KEYCODE_DEL -> TerminalSpecialKey.Backspace
            KeyEvent.KEYCODE_FORWARD_DEL -> TerminalSpecialKey.Delete
            KeyEvent.KEYCODE_MOVE_HOME -> TerminalSpecialKey.Home
            KeyEvent.KEYCODE_MOVE_END -> TerminalSpecialKey.End
            KeyEvent.KEYCODE_PAGE_UP -> TerminalSpecialKey.PageUp
            KeyEvent.KEYCODE_PAGE_DOWN -> TerminalSpecialKey.PageDown
            KeyEvent.KEYCODE_DPAD_UP -> TerminalSpecialKey.Arrow(TerminalArrowDirection.UP)
            KeyEvent.KEYCODE_DPAD_DOWN -> TerminalSpecialKey.Arrow(TerminalArrowDirection.DOWN)
            KeyEvent.KEYCODE_DPAD_LEFT -> TerminalSpecialKey.Arrow(TerminalArrowDirection.LEFT)
            KeyEvent.KEYCODE_DPAD_RIGHT -> TerminalSpecialKey.Arrow(TerminalArrowDirection.RIGHT)
            else -> null
        }
    }
}

/**
 * Native Touch Selection Mode overlay displaying the frozen scrollback snapshot inside
 * a real Android `TextView` (`setTextIsSelectable(true)`) for native drag selection handles,
 * magnifier loupe, and copy action mode, plus 1-tap URL and commit-hash copy chips (PA-407).
 */
@Composable
internal fun NativeTerminalSelectionOverlay(
    snapshot: NativeTerminalSelectionSnapshot,
    fontSizePt: Int,
    isLocked: Boolean,
    onCopyText: (copied: String, toastMessage: String) -> Unit,
    onDone: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val terminalTypefaces = remember(context) { loadTerminalTypefaces(context) }
    val spannedText = remember(snapshot, terminalTypefaces) {
        buildColoredTerminalSpannable(snapshot.lines, terminalTypefaces)
    }
    BackHandler(enabled = !isLocked) {
        onDone()
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(NativeTerminalTheme.Background)
            .testTag("nativeTerminal.selectionOverlay"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(NativeTerminalTheme.SurfaceElevated)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.AcUnit,
                contentDescription = null,
                tint = NativeTerminalTheme.AccentBlue,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = "Selection Mode · Frozen",
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = NativeTerminalTheme.Foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )

            Surface(
                shape = CircleShape,
                color = Color.White.copy(alpha = 0.12f),
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(enabled = snapshot.plainText.isNotEmpty() && !isLocked) {
                        onCopyText(snapshot.plainText, "Copied terminal buffer")
                    }
                    .testTag("nativeTerminal.selection.copyAllButton")
                    .semantics { contentDescription = "Copy all visible terminal text" },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.ContentCopy,
                        contentDescription = null,
                        tint = NativeTerminalTheme.Foreground,
                        modifier = Modifier.size(12.dp),
                    )
                    Text(
                        text = "Copy All",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = NativeTerminalTheme.Foreground,
                        maxLines = 1,
                    )
                }
            }

            Surface(
                shape = CircleShape,
                color = PocketColors.Accent,
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(onClick = onDone)
                    .testTag("nativeTerminal.selection.doneButton")
                    .semantics { contentDescription = "Exit selection mode" },
            ) {
                Text(
                    text = "Done",
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    color = Color.White,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    maxLines = 1,
                )
            }
        }
        HorizontalDivider(color = NativeTerminalTheme.Border)

        if (snapshot.detectedTokens.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(NativeTerminalTheme.Background)
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (token in snapshot.detectedTokens) {
                    val isUrl = token.kind == TerminalSelectableTokenKind.URL
                    val tint = if (isUrl) NativeTerminalTheme.AccentBlue else NativeTerminalTheme.StatusBrightGreen
                    val display = if (isUrl) compactUrl(token.value) else token.value.take(12)
                    Surface(
                        shape = CircleShape,
                        color = Color.White.copy(alpha = 0.08f),
                        border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.14f)),
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(enabled = !isLocked) {
                                val msg = if (isUrl) "Copied URL" else "Copied commit ${token.value.take(8)}"
                                onCopyText(token.value, msg)
                            }
                            .testTag("nativeTerminal.selection.token.${token.kind.wireValue}")
                            .semantics {
                                contentDescription = if (isUrl) "Copy URL $display" else "Copy commit $display"
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = if (isUrl) Icons.Rounded.Link else Icons.Rounded.Tag,
                                contentDescription = null,
                                tint = tint,
                                modifier = Modifier.size(11.dp),
                            )
                            Text(
                                text = display,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Medium,
                                color = tint,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
            HorizontalDivider(color = NativeTerminalTheme.Border)
        }

        AndroidView(
            factory = { ctx ->
                val padH = (8 * ctx.resources.displayMetrics.density).roundToInt()
                val padV = (10 * ctx.resources.displayMetrics.density).roundToInt()
                val tv = TextView(ctx).apply {
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                    )
                    setBackgroundColor(NativeTerminalTheme.BACKGROUND_ARGB)
                    setTextColor(NativeTerminalTheme.FOREGROUND_ARGB)
                    highlightColor = 0xFF264F78.toInt()
                    typeface = terminalTypefaces.regular
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizePt.toFloat())
                    setLineSpacing(0f, if (terminalTypefaces.usesBundledFont) 1.06f else 1.15f)
                    setPadding(padH, padV, padH, padV * 2)
                    setTextIsSelectable(true)
                    text = spannedText
                }
                ScrollView(ctx).apply {
                    setBackgroundColor(NativeTerminalTheme.BACKGROUND_ARGB)
                    isFillViewport = true
                    clipChildren = true
                    clipToPadding = true
                    outlineProvider = ViewOutlineProvider.BOUNDS
                    clipToOutline = true
                    addView(tv)
                    post { fullScroll(View.FOCUS_DOWN) }
                }
            },
            update = { _ ->
                // Keep the frozen snapshot & selection handles untouched while selecting.
            },
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .clipToBounds()
                .testTag("nativeTerminal.selection.textView"),
        )
        Spacer(modifier = Modifier.size(0.dp))
    }
}

private fun compactUrl(raw: String): String =
    if (raw.length <= 34) raw else raw.take(33) + "…"

private fun buildColoredTerminalSpannable(
    lines: List<TerminalLine>,
    typefaces: TerminalTypefaces,
): SpannableStringBuilder {
    val result = SpannableStringBuilder()
    val spanBuf = StringBuilder()

    for (lineIdx in lines.indices) {
        val line = lines[lineIdx]
        if (lineIdx > 0 && !line.isWrapped) {
            result.append('\n')
        }
        val cells = line.cells
        val nextWrapped = lineIdx + 1 < lines.size && lines[lineIdx + 1].isWrapped
        var lastNonBlank = cells.size - 1
        if (!nextWrapped) {
            while (lastNonBlank >= 0) {
                val c = cells[lastNonBlank]
                val resolved = c.attributes.resolvedColors()
                if (c.width == 0.toByte() || !c.isBlankSpace || resolved.hasNonDefaultBackground) break
                lastNonBlank -= 1
            }
        }
        if (lastNonBlank < 0) continue

        var col = 0
        while (col <= lastNonBlank) {
            val first = cells[col]
            if (first.width == 0.toByte()) {
                col += 1
                continue
            }
            val attrs = first.attributes
            spanBuf.setLength(0)
            while (col <= lastNonBlank) {
                val c = cells[col]
                if (c.width == 0.toByte()) {
                    col += 1
                    continue
                }
                if (c.attributes != attrs) break
                spanBuf.append(if (attrs.isHidden) " " else c.displayString)
                col += 1
            }
            if (spanBuf.isEmpty()) continue
            val start = result.length
            result.append(spanBuf)
            val end = result.length

            val resolved = attrs.resolvedColors()
            val fgArgb = if (attrs.isDim) {
                (0x99 shl 24) or (resolved.foreground.argbInt and 0x00FFFFFF)
            } else {
                resolved.foreground.argbInt
            }
            if (fgArgb != NativeTerminalTheme.FOREGROUND_ARGB) {
                result.setSpan(ForegroundColorSpan(fgArgb), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            if (resolved.hasNonDefaultBackground) {
                result.setSpan(BackgroundColorSpan(resolved.background.argbInt), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            val spanTypeface = when {
                attrs.isBold && attrs.isItalic -> typefaces.boldItalic
                attrs.isBold -> typefaces.bold
                attrs.isItalic -> typefaces.italic
                else -> null
            }
            if (spanTypeface != null) {
                result.setSpan(TypefaceSpan(spanTypeface), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            if (attrs.isUnderline) {
                result.setSpan(UnderlineSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            if (attrs.isStrikethrough) {
                result.setSpan(StrikethroughSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
    }
    return result
}

private data class TerminalTypefaces(
    val regular: Typeface,
    val bold: Typeface,
    val italic: Typeface,
    val boldItalic: Typeface,
    val usesBundledFont: Boolean,
)

private fun loadTerminalTypefaces(context: Context): TerminalTypefaces {
    return try {
        val regular = context.resources.getFont(R.font.jetbrains_mono_nerd_font_mono_regular)
        val bold = context.resources.getFont(R.font.jetbrains_mono_nerd_font_mono_bold)
        val italic = context.resources.getFont(R.font.jetbrains_mono_nerd_font_mono_italic)
        val boldItalic = context.resources.getFont(R.font.jetbrains_mono_nerd_font_mono_bolditalic)
        TerminalTypefaces(
            regular = regular,
            bold = bold,
            italic = italic,
            boldItalic = boldItalic,
            usesBundledFont = true,
        )
    } catch (_: Exception) {
        TerminalTypefaces(
            regular = Typeface.MONOSPACE,
            bold = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD),
            italic = Typeface.create(Typeface.MONOSPACE, Typeface.ITALIC),
            boldItalic = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD_ITALIC),
            usesBundledFont = false,
        )
    }
}
