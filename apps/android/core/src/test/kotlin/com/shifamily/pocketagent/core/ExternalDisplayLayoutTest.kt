package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalDisplayLayoutTest {

    @Test
    fun clampsFontScaleAndDensityBoundsAcrossHandheldAndExternalDisplays() {
        // Handheld permits accessibility font scaling up to 2.0
        assertEquals(0.85f, ExternalDisplayLayout.clampFontScale(0.50f, isExternalOrDesktop = false), 0.0001f)
        assertEquals(1.75f, ExternalDisplayLayout.clampFontScale(1.75f, isExternalOrDesktop = false), 0.0001f)
        assertEquals(2.00f, ExternalDisplayLayout.clampFontScale(3.50f, isExternalOrDesktop = false), 0.0001f)

        // External monitors / DeX / Android Desktop clamp tighter to 0.85..1.50
        assertEquals(0.85f, ExternalDisplayLayout.clampFontScale(0.40f, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.25f, ExternalDisplayLayout.clampFontScale(1.25f, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.50f, ExternalDisplayLayout.clampFontScale(2.20f, isExternalOrDesktop = true), 0.0001f)

        // Hostile / non-finite values fall back cleanly to 1.0
        assertEquals(1.0f, ExternalDisplayLayout.clampFontScale(Float.NaN, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.0f, ExternalDisplayLayout.clampFontScale(Float.POSITIVE_INFINITY, isExternalOrDesktop = false), 0.0001f)
        assertEquals(1.0f, ExternalDisplayLayout.clampFontScale(-2.0f, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.0f, ExternalDisplayLayout.clampFontScale(0.0f, isExternalOrDesktop = false), 0.0001f)

        // Density scale stays cleanly within 0.75..1.50
        assertEquals(1.0f, ExternalDisplayLayout.computeDensityScale(0, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.0f, ExternalDisplayLayout.computeDensityScale(-160, isExternalOrDesktop = false), 0.0001f)
        assertEquals(0.75f, ExternalDisplayLayout.computeDensityScale(96, isExternalOrDesktop = true), 0.0001f)
        assertEquals(1.50f, ExternalDisplayLayout.computeDensityScale(640, isExternalOrDesktop = true), 0.0001f)
    }

    @Test
    fun classifiesPhoneFoldTabletAndExternalDeXEnvironmentsWithBoundedScaling() {
        val phone = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 412,
                windowHeightDp = 915,
                densityDpi = 420,
                fontScale = 1.0f,
                layoutKind = DeviceLayoutKind.PHONE,
            ),
        )
        assertEquals(DisplayEnvironmentKind.COMPACT_PHONE, phone.environment)
        assertFalse(phone.isPointerOptimized)
        assertFalse(phone.preferExpandedTwoColumn)
        assertEquals(412, phone.contentMaxWidthDp)

        val tablet = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 1024,
                windowHeightDp = 640,
                densityDpi = 320,
                fontScale = 1.15f,
                layoutKind = DeviceLayoutKind.TABLET,
            ),
        )
        assertEquals(DisplayEnvironmentKind.EXPANDED_TABLET_OR_FOLD, tablet.environment)
        assertTrue(tablet.isPointerOptimized)
        assertTrue(tablet.preferExpandedTwoColumn)
        assertEquals(820, tablet.contentMaxWidthDp)
        assertEquals(760, tablet.dialogMaxWidthDp)

        val dexMonitor = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 1920,
                windowHeightDp = 1080,
                densityDpi = 160,
                fontScale = 2.0f,
                layoutKind = DeviceLayoutKind.TABLET,
                isExternalDisplay = true,
                isDeXMode = true,
                hasPointerHardware = true,
            ),
        )
        assertEquals(DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY, dexMonitor.environment)
        assertEquals(1.50f, dexMonitor.effectiveFontScale, 0.0001f)
        assertEquals(ExternalDisplayLayout.MAX_CONTENT_WIDTH_DP, dexMonitor.contentMaxWidthDp)
        assertEquals(ExternalDisplayLayout.MAX_DIALOG_WIDTH_DP, dexMonitor.dialogMaxWidthDp)
        assertTrue(dexMonitor.isPointerOptimized)
        assertTrue(dexMonitor.preferExpandedTwoColumn)
    }

    @Test
    fun computesOverlayAndSheetMetricsAcrossNarrowTabletAndWideExternalDisplays() {
        // Compact phone
        val compactPalette = ExternalDisplayLayout.commandPaletteMetrics(390, 844, isCompactWidth = true)
        assertEquals(362, compactPalette.maxWidthDp)
        assertEquals(14, compactPalette.horizontalPaddingDp)
        assertTrue(compactPalette.maxListHeightDp in 160..340)

        // Medium tablet / unfolded fold
        val tabletPalette = ExternalDisplayLayout.commandPaletteMetrics(900, 800, isCompactWidth = false)
        assertEquals(660, tabletPalette.maxWidthDp)
        assertEquals(32, tabletPalette.horizontalPaddingDp)
        assertTrue(tabletPalette.maxListHeightDp in 190..440)

        // Wide 2560dp external monitor
        val widePalette = ExternalDisplayLayout.commandPaletteMetrics(2560, 1440, isCompactWidth = false)
        assertEquals(760, widePalette.maxWidthDp)
        assertEquals(40, widePalette.horizontalPaddingDp)
        assertEquals(560, widePalette.maxListHeightDp)
        assertEquals(96, widePalette.topPaddingDp)

        // Approval banner, voice captions, attention inbox, shortcut HUD
        assertEquals(460, ExternalDisplayLayout.approvalBannerMaxWidthDp(412))
        assertEquals(500, ExternalDisplayLayout.approvalBannerMaxWidthDp(840))
        assertEquals(560, ExternalDisplayLayout.approvalBannerMaxWidthDp(1920))
        assertEquals(560, ExternalDisplayLayout.voiceModeCaptionMaxWidthDp(840))
        assertEquals(680, ExternalDisplayLayout.voiceModeCaptionMaxWidthDp(1440))
        assertEquals(680, ExternalDisplayLayout.attentionInboxMaxWidthDp(900))
        assertEquals(780, ExternalDisplayLayout.attentionInboxMaxWidthDp(1440))
        assertEquals(760, ExternalDisplayLayout.shortcutHudMaxWidthDp(900))
        assertEquals(860, ExternalDisplayLayout.shortcutHudMaxWidthDp(1440))

        // In-app sheet size & hostile dimensions
        val wideSheet = ExternalDisplayLayout.inAppSheetPreferredSizeDp(1920, 1080)
        assertEquals(1080, wideSheet.widthDp)
        assertEquals(885, wideSheet.heightDp)

        val hostilePalette = ExternalDisplayLayout.commandPaletteMetrics(-500, 0)
        assertTrue(hostilePalette.maxWidthDp >= 280)
        assertTrue(hostilePalette.maxListHeightDp >= 160)

        // Safe popover anchor stays inside safe insets
        val anchor = ExternalDisplayLayout.centeredPopoverAnchor(
            boundsWidthDp = 1200.0,
            boundsHeightDp = 800.0,
            safeTopDp = 40.0,
            safeBottomDp = 20.0,
            safeStartDp = 100.0,
            safeEndDp = 20.0,
        )
        assertEquals(640.0, anchor.xDp, 0.001)
        assertEquals(410.0, anchor.yDp, 0.001)
    }
}
