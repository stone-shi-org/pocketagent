import Foundation

/// Pure coordinate, Retina scaling, and scroll-sign math matching the shared
/// desktop helper contract (`docs/desktop-helper-contract.md`).
///
/// On macOS, Quartz global display coordinates (`CGDisplayBounds`, `CGEvent`,
/// `CGWindowListCopyWindowInfo`, and `AXUIElement`) all share a top-left origin
/// at the primary display in display points (`+X` right, `+Y` down).
/// ScreenCaptureKit renders in backing pixels (`points * backingScaleFactor`).
/// Reporting `monitorBounds` in Quartz display points and
/// `scale = Double(imageWidth) / Double(monitorBounds.width)` ensures the
/// contract's formula:
///   `screenX = monitorBounds.x + px / scale`
///   `screenY = monitorBounds.y + py / scale`
/// maps screenshot pixels directly to exact `CGEvent` / `AXUIElement` coords on
/// 1x, 2x Retina, scaled HiDPI, and multi-monitor displays.
public enum CoordinateMath {
    public struct CapturePlan: Equatable, Sendable {
        public let outputWidth: Int
        public let outputHeight: Int
        public let scale: Double

        public init(outputWidth: Int, outputHeight: Int, scale: Double) {
            self.outputWidth = outputWidth
            self.outputHeight = outputHeight
            self.scale = scale
        }
    }

    /// Computes capped Retina-aware capture dimensions and the screenshot-to-point
    /// `scale` ratio (`outputWidth / monitorBounds.width`).
    public static func planScreenshotCapture(
        monitorBounds: DesktopBounds,
        backingScaleFactor: Double,
        requestedMaxWidth: Int?,
        requestedMaxHeight: Int?
    ) -> CapturePlan {
        let pointW = max(1, monitorBounds.width)
        let pointH = max(1, monitorBounds.height)
        let safeBacking = backingScaleFactor.isFinite && backingScaleFactor > 0 ? backingScaleFactor : 1.0

        let nativePixelW = max(1, Int((Double(pointW) * safeBacking).rounded()))
        let nativePixelH = max(1, Int((Double(pointH) * safeBacking).rounded()))

        let maxW = clampInt(requestedMaxWidth ?? DesktopContract.maxScreenshotWidth, min: 160, max: DesktopContract.maxScreenshotWidth)
        let maxH = clampInt(requestedMaxHeight ?? DesktopContract.maxScreenshotHeight, min: 160, max: DesktopContract.maxScreenshotHeight)

        let ratioW = Double(maxW) / Double(nativePixelW)
        let ratioH = Double(maxH) / Double(nativePixelH)
        let downscale = min(1.0, min(ratioW, ratioH))

        let outW = max(1, Int((Double(nativePixelW) * downscale).rounded()))
        let outH = max(1, Int((Double(nativePixelH) * downscale).rounded()))
        let scale = Double(outW) / Double(pointW)

        return CapturePlan(outputWidth: outW, outputHeight: outH, scale: scale)
    }

    /// Inverse mapping from screenshot pixel `(px, py)` to Quartz display points.
    public static func screenshotPixelToScreenPoint(
        px: Double,
        py: Double,
        monitorBounds: DesktopBounds,
        scale: Double
    ) -> (x: Double, y: Double) {
        let safeScale = scale.isFinite && scale > 0 ? scale : 1.0
        return (
            x: Double(monitorBounds.x) + px / safeScale,
            y: Double(monitorBounds.y) + py / safeScale
        )
    }

    /// Converts contract scroll deltas (`deltaY > 0` = scroll down,
    /// `deltaX > 0` = scroll right) into Quartz `.line` scroll wheel values
    /// (`wheel1 < 0` = scroll down, `wheel2 < 0` = scroll right).
    public static func scrollWheelDeltas(deltaX: Double, deltaY: Double) -> (wheel1: Int32, wheel2: Int32) {
        let clampedY = max(-5000.0, min(5000.0, deltaY.isFinite ? deltaY : 0.0))
        let clampedX = max(-5000.0, min(5000.0, deltaX.isFinite ? deltaX : 0.0))
        return (
            wheel1: Int32((-clampedY).rounded()),
            wheel2: Int32((-clampedX).rounded())
        )
    }

    public static func clampInt(_ value: Int, min lower: Int, max upper: Int) -> Int {
        if value < lower { return lower }
        if value > upper { return upper }
        return value
    }
}
