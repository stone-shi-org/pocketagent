package com.shifamily.pocketagent.ui.notes

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.NativeNoteFindEngine
import com.shifamily.pocketagent.core.NativeNoteFindMatch
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Compact in-note Find bar shared by Read mode and Quick Editor (Edit mode) (`PA-457`).
 * Supports match counter (`3 / 12`), case-insensitive Prev/Next navigation, `Enter` /
 * `Shift+Enter`, `Esc` dismissal, and >= 48dp touch targets.
 */
@Composable
fun NotesFindBar(
    query: String,
    activeMatchIndex: Int,
    matchCount: Int,
    focusToken: Int,
    onQueryChange: (String) -> Unit,
    onPrevious: () -> Unit,
    onNext: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val focusRequester = remember { FocusRequester() }
    val counterLabel = remember(activeMatchIndex, matchCount, query) {
        NativeNoteFindEngine.formatCounter(
            activeIndex = activeMatchIndex,
            totalCount = matchCount,
            query = query,
        )
    }

    LaunchedEffect(focusToken) {
        runCatching { focusRequester.requestFocus() }
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.Elevated)
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                if (native.action != AndroidKeyEvent.ACTION_DOWN) return@onPreviewKeyEvent false
                when (native.keyCode) {
                    AndroidKeyEvent.KEYCODE_ESCAPE -> {
                        onClose()
                        true
                    }
                    AndroidKeyEvent.KEYCODE_ENTER,
                    AndroidKeyEvent.KEYCODE_NUMPAD_ENTER,
                    -> {
                        if (matchCount > 0) {
                            if (native.isShiftPressed) onPrevious() else onNext()
                            true
                        } else {
                            false
                        }
                    }
                    else -> false
                }
            }
            .testTag("notesFind.bar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = colors.Background,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 44.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Search,
                    contentDescription = null,
                    tint = colors.TextDim,
                    modifier = Modifier.size(16.dp),
                )
                Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    BasicTextField(
                        value = query,
                        onValueChange = onQueryChange,
                        singleLine = true,
                        textStyle = TextStyle(
                            color = colors.Text,
                            fontSize = 14.sp,
                        ),
                        cursorBrush = SolidColor(colors.Accent),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(
                            onSearch = { if (matchCount > 0) onNext() },
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .focusRequester(focusRequester)
                            .testTag("notesFind.input"),
                    )
                    if (query.isEmpty()) {
                        Text(
                            text = "Find in note…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.TextDim,
                        )
                    }
                }
                if (counterLabel.isNotEmpty()) {
                    Text(
                        text = counterLabel,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Medium,
                        color = if (matchCount == 0 && query.trim().isNotEmpty()) {
                            colors.Warn
                        } else {
                            colors.TextDim
                        },
                        modifier = Modifier.testTag("notesFind.counter"),
                    )
                }
            }
        }

        IconButton(
            onClick = onPrevious,
            enabled = matchCount > 0,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesFind.prevButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.KeyboardArrowUp,
                contentDescription = "Previous match",
                tint = if (matchCount > 0) colors.Text else colors.TextDim.copy(alpha = 0.35f),
            )
        }

        IconButton(
            onClick = onNext,
            enabled = matchCount > 0,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesFind.nextButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.KeyboardArrowDown,
                contentDescription = "Next match",
                tint = if (matchCount > 0) colors.Text else colors.TextDim.copy(alpha = 0.35f),
            )
        }

        IconButton(
            onClick = onClose,
            modifier = Modifier
                .size(48.dp)
                .testTag("notesFind.closeButton"),
        ) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = "Close find bar",
                tint = colors.TextDim,
            )
        }
    }
}

/**
 * CJK/IME-safe [VisualTransformation] that highlights all case-insensitive Find matches
 * in Quick Edit mode without ever mutating `TextFieldValue.composition`.
 */
internal class NotesFindHighlightVisualTransformation(
    private val matches: List<NativeNoteFindMatch>,
    private val activeMatchIndex: Int,
    private val isDark: Boolean,
) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        if (matches.isEmpty()) {
            return TransformedText(text, OffsetMapping.Identity)
        }
        val inactiveBg = if (isDark) Color(0x66F59E0B) else Color(0x66FACC15)
        val activeBg = if (isDark) Color(0xBBF97316) else Color(0xCCF97316)
        val activeFg = if (isDark) Color.White else Color.Black

        val highlighted = buildAnnotatedString {
            append(text)
            for (match in matches) {
                val start = match.start.coerceIn(0, text.length)
                val end = match.end.coerceIn(start, text.length)
                if (end <= start) continue
                val isActive = match.index == activeMatchIndex
                addStyle(
                    style = if (isActive) {
                        SpanStyle(background = activeBg, color = activeFg, fontWeight = FontWeight.SemiBold)
                    } else {
                        SpanStyle(background = inactiveBg)
                    },
                    start = start,
                    end = end,
                )
            }
        }
        return TransformedText(highlighted, OffsetMapping.Identity)
    }
}

/**
 * Applies case-insensitive Find highlight spans onto an already-built [AnnotatedString]
 * for Read mode rendering, highlighting [activeMatchStartInBlock] distinctly when active.
 */
internal fun AnnotatedString.withFindHighlights(
    query: String,
    activeMatchStartInBlock: Int?,
    isDark: Boolean,
): AnnotatedString {
    val trimmed = query.trim()
    if (trimmed.isEmpty() || text.isEmpty()) return this
    val needle = query.lowercase()
    val hay = text.lowercase()
    val inactiveBg = if (isDark) Color(0x66F59E0B) else Color(0x66FACC15)
    val activeBg = if (isDark) Color(0xBBF97316) else Color(0xCCF97316)
    val activeFg = if (isDark) Color.White else Color.Black

    var firstIdx = hay.indexOf(needle)
    if (firstIdx < 0) return this

    return buildAnnotatedString {
        append(this@withFindHighlights)
        var searchFrom = firstIdx
        while (searchFrom < hay.length) {
            val idx = hay.indexOf(needle, startIndex = searchFrom)
            if (idx < 0) break
            val end = (idx + needle.length).coerceAtMost(text.length)
            val isActive = activeMatchStartInBlock != null &&
                kotlin.math.abs(idx - activeMatchStartInBlock) <= 2
            addStyle(
                style = if (isActive) {
                    SpanStyle(background = activeBg, color = activeFg, fontWeight = FontWeight.SemiBold)
                } else {
                    SpanStyle(background = inactiveBg)
                },
                start = idx,
                end = end,
            )
            searchFrom = end
        }
    }
}
