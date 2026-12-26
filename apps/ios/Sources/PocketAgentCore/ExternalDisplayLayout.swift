import Foundation

/// Adaptive layout metrics for `CommandPaletteView` across iPhone, iPad Split View,
/// Stage Manager windows, and wide external monitors (`PA-358`).
public struct CommandPaletteLayoutMetrics: Equatable, Sendable {
    public let maxWidth: Double
    public let maxListHeight: Double
    public let topPadding: Double
    public let horizontalPadding: Double

    public init(
        maxWidth: Double,
        maxListHeight: Double,
        topPadding: Double,
        horizontalPadding: Double
    ) {
        self.maxWidth = maxWidth
        self.maxListHeight = maxListHeight
        self.topPadding = topPadding
        self.horizontalPadding = horizontalPadding
    }
}

/// Safe popover anchor rectangle inside a scene's visible safe area.
public struct SafePopoverAnchorRect: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double = 1, height: Double = 1) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

/// Pure Foundation-only layout calculations preventing cramped fixed-width overlays
/// or clipped popovers/sheets on iPad Stage Manager and wide external displays (`PA-358`).
public enum ExternalDisplayLayout {
    public static func commandPaletteMetrics(
        sceneWidth: Double,
        sceneHeight: Double,
        isCompactWidth: Bool
    ) -> CommandPaletteLayoutMetrics {
        let w = max(320, sceneWidth.isFinite ? sceneWidth : 390)
        let h = max(360, sceneHeight.isFinite ? sceneHeight : 700)

        if isCompactWidth || w < 600 {
            let maxList = min(340, max(160, h * 0.44))
            return CommandPaletteLayoutMetrics(
                maxWidth: max(280, w - 28),
                maxListHeight: maxList,
                topPadding: min(28, max(12, h * 0.03)),
                horizontalPadding: 14
            )
        }

        if w >= 1200 {
            // Wide external monitor / full-screen Stage Manager canvas.
            let targetWidth = min(760, max(620, w * 0.46))
            let maxList = min(560, max(240, h * 0.54))
            let topPad = min(96, max(32, h * 0.09))
            return CommandPaletteLayoutMetrics(
                maxWidth: targetWidth,
                maxListHeight: maxList,
                topPadding: topPad,
                horizontalPadding: 40
            )
        }

        // Standard iPad / Split View / medium Stage Manager window.
        let targetWidth = min(660, max(440, w - 64))
        let maxList = min(440, max(190, h * 0.48))
        let topPad = min(72, max(24, h * 0.08))
        return CommandPaletteLayoutMetrics(
            maxWidth: targetWidth,
            maxListHeight: maxList,
            topPadding: topPad,
            horizontalPadding: 32
        )
    }

    /// Adaptive max width for `ApprovalBannerView` so it never looks cramped on wide
    /// external displays nor overflows narrow Slide Over scenes.
    public static func approvalBannerMaxWidth(sceneWidth: Double) -> Double {
        let w = max(320, sceneWidth.isFinite ? sceneWidth : 390)
        if w >= 1200 {
            return min(560, w * 0.42)
        }
        if w >= 700 {
            return 500
        }
        return 460
    }

    /// Adaptive caption-feed max width for full-screen `VoiceModeView`.
    public static func voiceModeCaptionMaxWidth(sceneWidth: Double) -> Double {
        let w = max(320, sceneWidth.isFinite ? sceneWidth : 390)
        if w >= 1200 {
            return 680
        }
        return 560
    }

    /// Preferred modal sheet dimensions for in-app breakout/editor sheets on iPad /
    /// external displays so they scale proportionally instead of clipping or cramping.
    public static func inAppSheetPreferredSize(
        sceneWidth: Double,
        sceneHeight: Double
    ) -> (width: Double, height: Double) {
        let w = max(320, sceneWidth.isFinite ? sceneWidth : 768)
        let h = max(400, sceneHeight.isFinite ? sceneHeight : 900)
        let preferredW = min(max(640, w * 0.68), 1080, w - 48)
        let preferredH = min(max(560, h * 0.82), 940, h - 48)
        return (max(320, preferredW), max(360, preferredH))
    }

    /// Computes a centered anchor point strictly inside the safe area so
    /// `UIActivityViewController` and UIKit popovers never anchor off-center
    /// near the top edge on large external displays or clip in short windows.
    public static func centeredPopoverAnchor(
        boundsWidth: Double,
        boundsHeight: Double,
        safeTop: Double,
        safeBottom: Double,
        safeLeading: Double,
        safeTrailing: Double
    ) -> SafePopoverAnchorRect {
        let w = max(1, boundsWidth.isFinite ? boundsWidth : 1)
        let h = max(1, boundsHeight.isFinite ? boundsHeight : 1)
        let left = max(0, min(w - 1, safeLeading.isFinite ? safeLeading : 0))
        let right = max(0, min(w - left - 1, safeTrailing.isFinite ? safeTrailing : 0))
        let top = max(0, min(h - 1, safeTop.isFinite ? safeTop : 0))
        let bottom = max(0, min(h - top - 1, safeBottom.isFinite ? safeBottom : 0))

        let safeWidth = max(1, w - left - right)
        let safeHeight = max(1, h - top - bottom)
        return SafePopoverAnchorRect(
            x: left + safeWidth / 2.0,
            y: top + safeHeight / 2.0,
            width: 1,
            height: 1
        )
    }
}
