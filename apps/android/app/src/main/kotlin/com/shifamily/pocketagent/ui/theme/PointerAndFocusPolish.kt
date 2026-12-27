package com.shifamily.pocketagent.ui.theme

import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Unified mouse, trackpad, stylus hover & hardware keyboard focus traversal ring modifier (`PA-385`).
 *
 * - Uses Compose `Modifier.hoverable` + `collectIsHoveredAsState()` to render a subtle pointer
 *   hover highlight and optional `PointerIcon.Hand` cursor across tablets, foldables, Samsung DeX,
 *   and external monitors.
 * - Uses `Modifier.onFocusChanged` to render a crisp, high-contrast keyboard focus traversal ring
 *   whenever navigated with `Tab` / arrow keys on an external keyboard.
 *
 * Place this modifier **before** `.clickable(...)` (or directly on Material 3 `Button` /
 * `IconButton` / `NavigationRailItem`) so `onFocusChanged` observes the focusable target cleanly.
 */
fun Modifier.pocketHoverAndFocusRing(
    shape: Shape = RoundedCornerShape(12.dp),
    isDarkSurface: Boolean = false,
    enabled: Boolean = true,
    showHandCursor: Boolean = true,
    hoverTintColor: Color? = null,
    focusRingColor: Color? = null,
    focusRingWidth: Dp = 2.dp,
): Modifier = composed {
    val hoverSource = remember { MutableInteractionSource() }
    val isHovered by hoverSource.collectIsHoveredAsState()
    var isFocused by remember { mutableStateOf(false) }

    val resolvedHoverTint = hoverTintColor ?: if (isDarkSurface) {
        Color.White.copy(alpha = 0.11f)
    } else {
        PocketColors.Accent.copy(alpha = 0.08f)
    }
    val resolvedHoverBorder = if (isDarkSurface) {
        Color.White.copy(alpha = 0.24f)
    } else {
        PocketColors.Accent.copy(alpha = 0.26f)
    }
    val resolvedFocusRing = focusRingColor ?: if (isDarkSurface) {
        Color(0xFF6BA6FF)
    } else {
        PocketColors.Accent
    }

    var result = this
        .onFocusChanged { state ->
            isFocused = state.isFocused || state.hasFocus
        }
        .hoverable(interactionSource = hoverSource, enabled = enabled)

    if (enabled && showHandCursor) {
        result = result.pointerHoverIcon(PointerIcon.Hand)
    }

    result.drawWithContent {
        drawContent()
        if (!enabled) return@drawWithContent
        if (isHovered || isFocused) {
            val outline = shape.createOutline(size, layoutDirection, this)
            if (isHovered) {
                drawOutline(outline = outline, color = resolvedHoverTint)
                drawOutline(
                    outline = outline,
                    color = resolvedHoverBorder,
                    style = Stroke(width = 1.dp.toPx()),
                )
            }
            if (isFocused) {
                drawOutline(
                    outline = outline,
                    color = resolvedFocusRing,
                    style = Stroke(width = focusRingWidth.toPx()),
                )
            }
        }
    }
}
