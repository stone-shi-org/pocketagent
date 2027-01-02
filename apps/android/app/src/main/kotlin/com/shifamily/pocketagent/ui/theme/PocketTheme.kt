package com.shifamily.pocketagent.ui.theme

import android.app.UiModeManager
import android.content.Context
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Static light-mode baseline visual tokens mirroring `apps/web/src/styles.css` and `apps/ios` `PocketTheme`. */
object PocketColors {
    val Background = Color(0xFFFFFFFF)
    val Elevated = Color(0xFFF4F4F6)
    val SidebarSurface = Color(0xFFF6F6F8)
    val SelectedRow = Color(0xFFE5E5EA)
    val Border = Color(0xFFE6E6EB)
    val BorderStrong = Color(0xFFD3D3D9)
    val Text = Color(0xFF0B0B0D)
    val TextDim = Color(0xFF86868B)
    val Accent = Color(0xFF0A66FF)
    val OnAccent = Color(0xFFFFFFFF)
    val Ok = Color(0xFF1FA855)
    val Warn = Color(0xFFB26A00)
    val Idle = Color(0xFFD9A300)
    val Danger = Color(0xFFE02D23)
    val Ink = Color(0xFF0B0E13)
    val Console = Color(0xFF0B0E13)
    val ConsoleText = Color(0xFFE6EDF3)
}

/**
 * Adaptive Material 3 token palette provided via [LocalPocketColors] (`PA-452`).
 * Allows wide tablet / unfolded foldable / DeX surfaces to adapt cleanly to light & dark
 * themes while keeping compact phones consistent on [PocketLightColorPalette].
 */
@Immutable
data class PocketColorPalette(
    val isDark: Boolean,
    val Background: Color,
    val Elevated: Color,
    val SidebarSurface: Color,
    val SelectedRow: Color,
    val Border: Color,
    val BorderStrong: Color,
    val Text: Color,
    val TextDim: Color,
    val Accent: Color,
    val OnAccent: Color,
    val Ok: Color,
    val Warn: Color,
    val Idle: Color,
    val Danger: Color,
    val Ink: Color,
    val Console: Color,
    val ConsoleText: Color,
    val CodeKeyword: Color,
    val CodeString: Color,
    val CodeComment: Color,
    val CodeNumber: Color,
    val CodeType: Color,
    val HighlightBackground: Color,
)

val PocketLightColorPalette = PocketColorPalette(
    isDark = false,
    Background = PocketColors.Background,
    Elevated = PocketColors.Elevated,
    SidebarSurface = PocketColors.SidebarSurface,
    SelectedRow = PocketColors.SelectedRow,
    Border = PocketColors.Border,
    BorderStrong = PocketColors.BorderStrong,
    Text = PocketColors.Text,
    TextDim = PocketColors.TextDim,
    Accent = PocketColors.Accent,
    OnAccent = PocketColors.OnAccent,
    Ok = PocketColors.Ok,
    Warn = PocketColors.Warn,
    Idle = PocketColors.Idle,
    Danger = PocketColors.Danger,
    Ink = PocketColors.Ink,
    Console = PocketColors.Console,
    ConsoleText = PocketColors.ConsoleText,
    CodeKeyword = Color(0xFFB42318),
    CodeString = Color(0xFF0A66C2),
    CodeComment = Color(0xFF6E7781),
    CodeNumber = Color(0xFF0550AE),
    CodeType = Color(0xFF6F42C1),
    HighlightBackground = Color(0xFFFFF3B0),
)

val PocketDarkColorPalette = PocketColorPalette(
    isDark = true,
    Background = Color(0xFF111318),
    Elevated = Color(0xFF1A1D24),
    SidebarSurface = Color(0xFF161920),
    SelectedRow = Color(0xFF282D38),
    Border = Color(0xFF2A2F3A),
    BorderStrong = Color(0xFF3A4150),
    Text = Color(0xFFF2F4F8),
    TextDim = Color(0xFF9BA3B0),
    Accent = Color(0xFF4D94FF),
    OnAccent = Color(0xFFFFFFFF),
    Ok = Color(0xFF34C76A),
    Warn = Color(0xFFFF9F0A),
    Idle = Color(0xFFF5D033),
    Danger = Color(0xFFFF453A),
    Ink = Color(0xFF1C212B),
    Console = Color(0xFF0B0E13),
    ConsoleText = Color(0xFFE6EDF3),
    CodeKeyword = Color(0xFFFF7B72),
    CodeString = Color(0xFFA5D6FF),
    CodeComment = Color(0xFF8B949E),
    CodeNumber = Color(0xFF79C0FF),
    CodeType = Color(0xFFD2A8FF),
    HighlightBackground = Color(0xFF5C4B16),
)

/** High-contrast light palette honoring Android High Contrast Text & API 34+ Display Contrast (`PA-454`). */
val PocketLightHighContrastPalette = PocketLightColorPalette.copy(
    Elevated = Color(0xFFEEEEF2),
    SidebarSurface = Color(0xFFF2F2F6),
    SelectedRow = Color(0xFFD7D7E0),
    Border = Color(0xFF9A9AA6),
    BorderStrong = Color(0xFF595966),
    Text = Color(0xFF000000),
    TextDim = Color(0xFF4A4A52),
    Accent = Color(0xFF0047CC),
    Ok = Color(0xFF127A3B),
    Warn = Color(0xFF8C5100),
    Idle = Color(0xFFA67C00),
    Danger = Color(0xFFB71C1C),
)

/** High-contrast dark palette honoring Android High Contrast Text & API 34+ Display Contrast (`PA-454`). */
val PocketDarkHighContrastPalette = PocketDarkColorPalette.copy(
    Background = Color(0xFF08090C),
    Elevated = Color(0xFF14171F),
    SidebarSurface = Color(0xFF101319),
    SelectedRow = Color(0xFF2D3546),
    Border = Color(0xFF5A6376),
    BorderStrong = Color(0xFF8A95AC),
    Text = Color(0xFFFFFFFF),
    TextDim = Color(0xFFC5CCD8),
    Accent = Color(0xFF78B3FF),
    Ok = Color(0xFF52E085),
    Warn = Color(0xFFFFB840),
    Idle = Color(0xFFFFDE4D),
    Danger = Color(0xFFFF6961),
)

/**
 * Observes Android system high-contrast settings (`UiModeManager.contrast` on API 34+ and
 * `Settings.Secure` high-text-contrast) so wide tablet chrome sharpens borders and secondary text.
 */
@Composable
fun rememberHighContrastEnabled(): Boolean {
    val context = LocalContext.current
    val configuration = LocalConfiguration.current
    return remember(context, configuration.uiMode, configuration.fontWeightAdjustment) {
        val highTextContrast = try {
            Settings.Secure.getInt(context.contentResolver, "high_text_contrast_enabled", 0) == 1
        } catch (_: Exception) {
            false
        }
        val uiContrastHigh = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                val mgr = context.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
                (mgr?.contrast ?: 0f) >= 0.5f
            } catch (_: Exception) {
                false
            }
        } else {
            false
        }
        highTextContrast || uiContrastHigh
    }
}

val LocalPocketColors = staticCompositionLocalOf { PocketLightColorPalette }

val PocketLightColorScheme = lightColorScheme(
    primary = PocketLightColorPalette.Accent,
    onPrimary = PocketLightColorPalette.OnAccent,
    secondary = PocketLightColorPalette.Ink,
    onSecondary = Color.White,
    background = PocketLightColorPalette.Background,
    onBackground = PocketLightColorPalette.Text,
    surface = PocketLightColorPalette.Background,
    onSurface = PocketLightColorPalette.Text,
    surfaceVariant = PocketLightColorPalette.Elevated,
    onSurfaceVariant = PocketLightColorPalette.TextDim,
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = PocketLightColorPalette.SidebarSurface,
    surfaceContainer = PocketLightColorPalette.Elevated,
    surfaceContainerHigh = Color(0xFFECECF0),
    surfaceContainerHighest = PocketLightColorPalette.SelectedRow,
    outline = PocketLightColorPalette.BorderStrong,
    outlineVariant = PocketLightColorPalette.Border,
    error = PocketLightColorPalette.Danger,
    onError = Color.White,
)

val PocketDarkColorScheme = darkColorScheme(
    primary = PocketDarkColorPalette.Accent,
    onPrimary = PocketDarkColorPalette.OnAccent,
    secondary = Color(0xFFCBD5E1),
    onSecondary = Color(0xFF0B0E13),
    background = PocketDarkColorPalette.Background,
    onBackground = PocketDarkColorPalette.Text,
    surface = PocketDarkColorPalette.Background,
    onSurface = PocketDarkColorPalette.Text,
    surfaceVariant = PocketDarkColorPalette.Elevated,
    onSurfaceVariant = PocketDarkColorPalette.TextDim,
    surfaceContainerLowest = Color(0xFF0D0F14),
    surfaceContainerLow = PocketDarkColorPalette.SidebarSurface,
    surfaceContainer = PocketDarkColorPalette.Elevated,
    surfaceContainerHigh = Color(0xFF222630),
    surfaceContainerHighest = PocketDarkColorPalette.SelectedRow,
    outline = PocketDarkColorPalette.BorderStrong,
    outlineVariant = PocketDarkColorPalette.Border,
    error = PocketDarkColorPalette.Danger,
    onError = Color.White,
)

@Composable
fun PocketAgentTheme(
    darkTheme: Boolean = false,
    highContrast: Boolean = false,
    content: @Composable () -> Unit,
) {
    val palette = when {
        darkTheme && highContrast -> PocketDarkHighContrastPalette
        darkTheme -> PocketDarkColorPalette
        highContrast -> PocketLightHighContrastPalette
        else -> PocketLightColorPalette
    }
    val colorScheme = if (darkTheme) {
        if (highContrast) {
            PocketDarkColorScheme.copy(
                primary = palette.Accent,
                background = palette.Background,
                onBackground = palette.Text,
                surface = palette.Background,
                onSurface = palette.Text,
                surfaceVariant = palette.Elevated,
                onSurfaceVariant = palette.TextDim,
                outline = palette.BorderStrong,
                outlineVariant = palette.Border,
                error = palette.Danger,
            )
        } else {
            PocketDarkColorScheme
        }
    } else if (highContrast) {
        PocketLightColorScheme.copy(
            primary = palette.Accent,
            background = palette.Background,
            onBackground = palette.Text,
            surface = palette.Background,
            onSurface = palette.Text,
            surfaceVariant = palette.Elevated,
            onSurfaceVariant = palette.TextDim,
            outline = palette.BorderStrong,
            outlineVariant = palette.Border,
            error = palette.Danger,
        )
    } else {
        PocketLightColorScheme
    }
    CompositionLocalProvider(LocalPocketColors provides palette) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = Typography(),
            content = content,
        )
    }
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
            .background(PocketColors.Console)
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
