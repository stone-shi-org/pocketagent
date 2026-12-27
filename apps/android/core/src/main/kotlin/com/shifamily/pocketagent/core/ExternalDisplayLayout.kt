package com.shifamily.pocketagent.core

/** High-level display environment classification for responsive scaling & pointer ergonomics (`PA-385`). */
enum class DisplayEnvironmentKind(val wireValue: String) {
    COMPACT_PHONE("phone"),
    FOLD_CLOSED("fold-closed"),
    EXPANDED_TABLET_OR_FOLD("tablet-or-fold"),
    EXTERNAL_OR_DESKTOP_DISPLAY("external-desktop"),
}

/** Pure-JVM display/window input snapshot used to compute bounded scaling across monitors, DeX, and Desktop Mode. */
data class ExternalDisplayBoundsInput(
    val windowWidthDp: Int,
    val windowHeightDp: Int,
    val maxDisplayWidthDp: Int = windowWidthDp,
    val maxDisplayHeightDp: Int = windowHeightDp,
    val densityDpi: Int = ExternalDisplayLayout.BASELINE_DENSITY_DPI,
    val fontScale: Float = 1.0f,
    val layoutKind: DeviceLayoutKind = DeviceLayoutKind.PHONE,
    val isExternalDisplay: Boolean = false,
    val isDesktopOrFreeformMode: Boolean = false,
    val isDeXMode: Boolean = false,
    val hasPointerHardware: Boolean = false,
)

/** Bounded window, font, and pointer metrics computed for the current display environment. */
data class ExternalDisplayScalingMetrics(
    val environment: DisplayEnvironmentKind,
    val effectiveFontScale: Float,
    val effectiveDensityScale: Float,
    val contentMaxWidthDp: Int,
    val dialogMaxWidthDp: Int,
    val isPointerOptimized: Boolean,
    val preferExpandedTwoColumn: Boolean,
)

/**
 * Adaptive layout metrics for `CommandPaletteDialog` across Phone, Foldable, Tablet,
 * Android Desktop Mode, Samsung DeX, and wide external monitors (`PA-385`, mirrors iOS `PA-358`).
 */
data class CommandPaletteLayoutMetrics(
    val maxWidthDp: Int,
    val maxListHeightDp: Int,
    val topPaddingDp: Int,
    val horizontalPaddingDp: Int,
)

/** Preferred modal sheet dimensions for in-app breakout/editor sheets on tablets & external displays. */
data class PreferredSheetSizeDp(
    val widthDp: Int,
    val heightDp: Int,
)

/** Safe popover anchor rectangle inside a window's visible safe area. */
data class SafePopoverAnchorDp(
    val xDp: Double,
    val yDp: Double,
    val widthDp: Double = 1.0,
    val heightDp: Double = 1.0,
)

/**
 * Pure-JVM layout & scaling bounds preventing cramped fixed-width overlays, broken font
 * inflation, or clipped dialogs across tablets, foldables, Samsung DeX, Android Desktop Mode,
 * and external HDMI/USB-C monitors (`PA-385`, mirrors iOS `PA-358`).
 */
object ExternalDisplayLayout {
    const val BASELINE_DENSITY_DPI: Int = 160
    const val COMPACT_WIDTH_DP: Int = 600
    const val WIDE_EXTERNAL_WIDTH_DP: Int = 1200

    const val MIN_FONT_SCALE: Float = 0.85f
    const val MAX_EXTERNAL_FONT_SCALE: Float = 1.50f
    const val MAX_HANDHELD_FONT_SCALE: Float = 2.00f

    const val MIN_DENSITY_SCALE: Float = 0.75f
    const val MAX_DENSITY_SCALE: Float = 1.50f

    const val MIN_CONTENT_WIDTH_DP: Int = 320
    const val MAX_CONTENT_WIDTH_DP: Int = 920
    const val MAX_DIALOG_WIDTH_DP: Int = 860

    /**
     * Clamps raw system `Configuration.fontScale` to readable, overflow-safe bounds.
     *
     * External monitors, Samsung DeX, and Android Desktop Mode often inherit aggressive
     * handheld font scales or extreme DPI ratios that break floating chrome; clamping to
     * `0.85..1.50` on desktop/external displays preserves legibility while preventing clipping,
     * while handhelds keep full accessibility scaling up to `2.00`.
     */
    fun clampFontScale(rawFontScale: Float, isExternalOrDesktop: Boolean): Float {
        if (!rawFontScale.isFinite() || rawFontScale <= 0f) return 1.0f
        val upper = if (isExternalOrDesktop) MAX_EXTERNAL_FONT_SCALE else MAX_HANDHELD_FONT_SCALE
        return rawFontScale.coerceIn(MIN_FONT_SCALE, upper)
    }

    /**
     * Computes a bounded density normalization multiplier from `densityDpi` (`0.75..1.50`),
     * guarding against non-finite or bogus `0` DPI reports from virtual/external displays.
     */
    fun computeDensityScale(densityDpi: Int, isExternalOrDesktop: Boolean): Float {
        if (densityDpi <= 0) return 1.0f
        val referenceDpi = if (isExternalOrDesktop) 213f else 420f
        val normalized = (densityDpi.toFloat() / referenceDpi)
        return normalized.coerceIn(MIN_DENSITY_SCALE, MAX_DENSITY_SCALE)
    }

    /** Classifies the active window & display into a coarse scaling/ergonomics bucket. */
    fun classifyEnvironment(input: ExternalDisplayBoundsInput): DisplayEnvironmentKind {
        val safeWindowW = sanitizeDimension(input.windowWidthDp, fallback = 412)
        val safeMaxW = maxOf(safeWindowW, sanitizeDimension(input.maxDisplayWidthDp, fallback = safeWindowW))

        if (input.isExternalDisplay || input.isDeXMode || input.isDesktopOrFreeformMode || safeMaxW >= WIDE_EXTERNAL_WIDTH_DP) {
            return DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY
        }
        return when (input.layoutKind) {
            DeviceLayoutKind.TABLET,
            DeviceLayoutKind.FOLD_OPEN,
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
            -> DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD

            DeviceLayoutKind.FOLD_CLOSED -> {
                if (safeWindowW >= COMPACT_WIDTH_DP) {
                    DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD
                } else {
                    DisplayEnvironmentKind.FOLD_CLOSED
                }
            }

            DeviceLayoutKind.PHONE -> {
                if (safeWindowW >= COMPACT_WIDTH_DP) {
                    DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD
                } else {
                    DisplayEnvironmentKind.COMPACT_PHONE
                }
            }
        }
    }

    /** Computes full bounded scaling & pointer-ergonomics metrics for the current window. */
    fun computeScalingMetrics(input: ExternalDisplayBoundsInput): ExternalDisplayScalingMetrics {
        val env = classifyEnvironment(input)
        val isExternalOrDesktop = env == DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY
        val safeW = sanitizeDimension(input.windowWidthDp, fallback = 412)

        val effectiveFontScale = clampFontScale(input.fontScale, isExternalOrDesktop = isExternalOrDesktop)
        val effectiveDensityScale = computeDensityScale(input.densityDpi, isExternalOrDesktop = isExternalOrDesktop)

        val contentMaxWidthDp = when (env) {
            DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY ->
                minOf(MAX_CONTENT_WIDTH_DP, maxOf(680, (safeW * 0.72).toInt()))

            DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD ->
                minOf(820, maxOf(560, safeW - 48))

            DisplayEnvironmentKind.COMPACT_PHONE,
            DisplayEnvironmentKind.FOLD_CLOSED,
            -> maxOf(MIN_CONTENT_WIDTH_DP, safeW)
        }.coerceIn(MIN_CONTENT_WIDTH_DP, MAX_CONTENT_WIDTH_DP)

        val dialogMaxWidthDp = when (env) {
            DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY ->
                minOf(MAX_DIALOG_WIDTH_DP, maxOf(640, (safeW * 0.58).toInt()))

            DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD ->
                minOf(760, maxOf(480, safeW - 64))

            DisplayEnvironmentKind.COMPACT_PHONE,
            DisplayEnvironmentKind.FOLD_CLOSED,
            -> maxOf(MIN_CONTENT_WIDTH_DP, safeW - 24).coerceAtMost(560)
        }.coerceIn(MIN_CONTENT_WIDTH_DP, MAX_DIALOG_WIDTH_DP)

        val isPointerOptimized = input.hasPointerHardware ||
            isExternalOrDesktop ||
            env == DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD

        val preferExpandedTwoColumn = safeW >= 560 &&
            (isExternalOrDesktop || env == DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD)

        return ExternalDisplayScalingMetrics(
            environment = env,
            effectiveFontScale = effectiveFontScale,
            effectiveDensityScale = effectiveDensityScale,
            contentMaxWidthDp = contentMaxWidthDp,
            dialogMaxWidthDp = dialogMaxWidthDp,
            isPointerOptimized = isPointerOptimized,
            preferExpandedTwoColumn = preferExpandedTwoColumn,
        )
    }

    /**
     * Adaptive width/height/padding bounds for `CommandPaletteDialog` so it stays centered
     * and scannable on phones, tablets, DeX, and wide external monitors.
     */
    fun commandPaletteMetrics(
        windowWidthDp: Int,
        windowHeightDp: Int,
        isCompactWidth: Boolean = windowWidthDp < COMPACT_WIDTH_DP,
    ): CommandPaletteLayoutMetrics {
        val w = sanitizeDimension(windowWidthDp, fallback = 390).coerceAtLeast(320)
        val h = sanitizeDimension(windowHeightDp, fallback = 700).coerceAtLeast(360)

        if (isCompactWidth || w < COMPACT_WIDTH_DP) {
            val maxList = (h * 0.44).toInt().coerceIn(160, 340)
            return CommandPaletteLayoutMetrics(
                maxWidthDp = (w - 28).coerceAtLeast(280),
                maxListHeightDp = maxList,
                topPaddingDp = (h * 0.03).toInt().coerceIn(12, 28),
                horizontalPaddingDp = 14,
            )
        }

        if (w >= WIDE_EXTERNAL_WIDTH_DP) {
            val targetWidth = (w * 0.46).toInt().coerceIn(620, 760)
            val maxList = (h * 0.54).toInt().coerceIn(240, 560)
            val topPad = (h * 0.09).toInt().coerceIn(32, 96)
            return CommandPaletteLayoutMetrics(
                maxWidthDp = targetWidth,
                maxListHeightDp = maxList,
                topPaddingDp = topPad,
                horizontalPaddingDp = 40,
            )
        }

        val targetWidth = (w - 64).coerceIn(440, 660)
        val maxList = (h * 0.48).toInt().coerceIn(190, 440)
        val topPad = (h * 0.08).toInt().coerceIn(24, 72)
        return CommandPaletteLayoutMetrics(
            maxWidthDp = targetWidth,
            maxListHeightDp = maxList,
            topPaddingDp = topPad,
            horizontalPaddingDp = 32,
        )
    }

    /** Adaptive max width for `ApprovalBanner` across narrow phones and wide external monitors. */
    fun approvalBannerMaxWidthDp(windowWidthDp: Int): Int {
        val w = sanitizeDimension(windowWidthDp, fallback = 390).coerceAtLeast(320)
        return when {
            w >= WIDE_EXTERNAL_WIDTH_DP -> minOf(560, (w * 0.42).toInt())
            w >= 700 -> 500
            else -> 460
        }
    }

    /** Adaptive caption-feed max width for full-screen `VoiceModeScreen`. */
    fun voiceModeCaptionMaxWidthDp(windowWidthDp: Int): Int {
        val w = sanitizeDimension(windowWidthDp, fallback = 390).coerceAtLeast(320)
        return if (w >= WIDE_EXTERNAL_WIDTH_DP) 680 else 560
    }

    /** Adaptive list max width for `AttentionInboxScreen` across tablets and external monitors. */
    fun attentionInboxMaxWidthDp(windowWidthDp: Int): Int {
        val w = sanitizeDimension(windowWidthDp, fallback = 390).coerceAtLeast(320)
        return when {
            w >= WIDE_EXTERNAL_WIDTH_DP -> 780
            w >= COMPACT_WIDTH_DP -> 680
            else -> w
        }
    }

    /** Adaptive dialog max width for `KeyboardShortcutHudOverlay`. */
    fun shortcutHudMaxWidthDp(windowWidthDp: Int): Int {
        val w = sanitizeDimension(windowWidthDp, fallback = 390).coerceAtLeast(320)
        return when {
            w >= WIDE_EXTERNAL_WIDTH_DP -> 860
            w >= COMPACT_WIDTH_DP -> 760
            else -> (w - 24).coerceAtLeast(296)
        }
    }

    /** Preferred modal sheet dimensions for in-app sheets on tablets & external monitors. */
    fun inAppSheetPreferredSizeDp(
        windowWidthDp: Int,
        windowHeightDp: Int,
    ): PreferredSheetSizeDp {
        val w = sanitizeDimension(windowWidthDp, fallback = 768).coerceAtLeast(320)
        val h = sanitizeDimension(windowHeightDp, fallback = 900).coerceAtLeast(400)
        val preferredW = minOf(maxOf(640, (w * 0.68).toInt()), 1080, w - 48).coerceAtLeast(320)
        val preferredH = minOf(maxOf(560, (h * 0.82).toInt()), 940, h - 48).coerceAtLeast(360)
        return PreferredSheetSizeDp(widthDp = preferredW, heightDp = preferredH)
    }

    /** Computes a centered anchor point strictly inside the window's visible safe area. */
    fun centeredPopoverAnchor(
        boundsWidthDp: Double,
        boundsHeightDp: Double,
        safeTopDp: Double,
        safeBottomDp: Double,
        safeStartDp: Double,
        safeEndDp: Double,
    ): SafePopoverAnchorDp {
        val w = if (boundsWidthDp.isFinite() && boundsWidthDp > 1.0) boundsWidthDp else 1.0
        val h = if (boundsHeightDp.isFinite() && boundsHeightDp > 1.0) boundsHeightDp else 1.0
        val left = (if (safeStartDp.isFinite()) safeStartDp else 0.0).coerceIn(0.0, w - 1.0)
        val right = (if (safeEndDp.isFinite()) safeEndDp else 0.0).coerceIn(0.0, w - left - 1.0)
        val top = (if (safeTopDp.isFinite()) safeTopDp else 0.0).coerceIn(0.0, h - 1.0)
        val bottom = (if (safeBottomDp.isFinite()) safeBottomDp else 0.0).coerceIn(0.0, h - top - 1.0)

        val safeWidth = maxOf(1.0, w - left - right)
        val safeHeight = maxOf(1.0, h - top - bottom)
        return SafePopoverAnchorDp(
            xDp = left + safeWidth / 2.0,
            yDp = top + safeHeight / 2.0,
            widthDp = 1.0,
            heightDp = 1.0,
        )
    }

    private fun sanitizeDimension(raw: Int, fallback: Int): Int =
        if (raw in 1..16_384) raw else fallback
}
