package com.shifamily.pocketagent.ui.theme

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Light-only visual tokens mirroring `apps/web/src/styles.css` and `apps/ios` `PocketTheme`. */
object PocketColors {
    val Background = Color(0xFFFFFFFF)
    val Elevated = Color(0xFFF4F4F6)
    val Border = Color(0xFFE6E6EB)
    val BorderStrong = Color(0xFFD3D3D9)
    val Text = Color(0xFF0B0B0D)
    val TextDim = Color(0xFF86868B)
    val Accent = Color(0xFF0A66FF)
    val OnAccent = Color(0xFFFFFFFF)
    val Ok = Color(0xFF1FA855)
    val Warn = Color(0xFFB26A00)
    val Danger = Color(0xFFE02D23)
    val Ink = Color(0xFF0B0E13)
    val Console = Color(0xFF0B0E13)
    val ConsoleText = Color(0xFFE6EDF3)
}

private val PocketLightColorScheme = lightColorScheme(
    primary = PocketColors.Accent,
    onPrimary = PocketColors.OnAccent,
    secondary = PocketColors.Ink,
    onSecondary = Color.White,
    background = PocketColors.Background,
    onBackground = PocketColors.Text,
    surface = PocketColors.Background,
    onSurface = PocketColors.Text,
    surfaceVariant = PocketColors.Elevated,
    onSurfaceVariant = PocketColors.TextDim,
    outline = PocketColors.BorderStrong,
    outlineVariant = PocketColors.Border,
    error = PocketColors.Danger,
    onError = Color.White,
)

@Composable
fun PocketAgentTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = PocketLightColorScheme,
        typography = Typography(),
        content = content,
    )
}

/** Shell prompt (`>_`) icon matching `apps/web/public/favicon.svg` and iOS `PocketAgentBrandMark`. */
@Composable
fun PocketAgentBrandMark(
    size: Dp = 56.dp,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(size * (7f / 32f)))
            .background(PocketColors.Ink)
            .clearAndSetSemantics { },
    ) {
        Canvas(modifier = Modifier.size(size)) {
            val scale = this.size.width / 32f
            val stroke = Stroke(
                width = 2.6f * scale,
                cap = StrokeCap.Round,
                join = StrokeJoin.Round,
            )
            val chevron = Path().apply {
                moveTo(9f * scale, 12f * scale)
                lineTo(13f * scale, 16f * scale)
                lineTo(9f * scale, 20f * scale)
            }
            drawPath(path = chevron, color = Color.White, style = stroke)
            drawLine(
                color = Color.White,
                start = Offset(17.5f * scale, 20.5f * scale),
                end = Offset(23f * scale, 20.5f * scale),
                strokeWidth = 2.6f * scale,
                cap = StrokeCap.Round,
            )
        }
    }
}
