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

    /// Converts contract scroll deltas into Quartz `.line` scroll wheel values.
    ///
    /// Matches the cross-platform scroll contract (and Windows `CoordinateMath.cs`):
    /// - Small magnitudes (`|delta| <= 20`) are treated as scroll notches/lines.
    /// - Larger magnitudes (`|delta| > 20`) are treated as pixel deltas (~40 px per notch).
    /// - Clamped to `[-50, 50]` notches.
    /// - Positive `deltaY` scrolls DOWN (Quartz `wheel1 < 0`);
    ///   positive `deltaX` scrolls RIGHT (Quartz `wheel2 < 0`).
    public static func scrollWheelDeltas(deltaX: Double, deltaY: Double) -> (wheel1: Int32, wheel2: Int32) {
        (
            wheel1: axisDeltaToQuartzLines(deltaY),
            wheel2: axisDeltaToQuartzLines(deltaX)
        )
    }

    private static func axisDeltaToQuartzLines(_ delta: Double) -> Int32 {
        guard delta.isFinite, abs(delta) >= 1e-9 else { return 0 }
        let clamped = max(-5000.0, min(5000.0, delta))
        let notches = abs(clamped) <= 20.0 ? clamped : (clamped / 40.0)
        let bounded = max(-50.0, min(50.0, notches))
        let rounded = Int32((-bounded).rounded())
        if rounded == 0 {
            return clamped > 0 ? -1 : 1
        }
        return rounded
    }

    /// Splits a String into chunks of at most `maxCodeUnits` UTF-16 code units
    /// (`CGEventKeyboardSetUnicodeString` truncates past 20 UniChars) without
    /// ever splitting a UTF-16 surrogate pair or breaking a grapheme cluster
    /// unless a single grapheme cluster itself exceeds `maxCodeUnits`.
    public static func chunkUtf16Safely(_ text: String, maxCodeUnits: Int = 16) -> [[UInt16]] {
        let limit = max(2, maxCodeUnits)
        var chunks: [[UInt16]] = []
        var current: [UInt16] = []

        func appendScalarUnits(_ scalar: Unicode.Scalar) {
            let units = Array(scalar.utf16) // 1 or 2 code units; never split
            if !current.isEmpty && current.count + units.count > limit {
                chunks.append(current)
                current = []
            }
            current.append(contentsOf: units)
        }

        for char in text {
            let charUnits = Array(char.utf16)
            if charUnits.count <= limit {
                if !current.isEmpty && current.count + charUnits.count > limit {
                    chunks.append(current)
                    current = []
                }
                current.append(contentsOf: charUnits)
            } else {
                // Single grapheme cluster exceeds chunk limit: fall back to scalar boundaries
                // so surrogate pairs are still never split.
                for scalar in char.unicodeScalars {
                    appendScalarUnits(scalar)
                }
            }
        }

        if !current.isEmpty {
            chunks.append(current)
        }
        return chunks
    }

    public static func clampInt(_ value: Int, min lower: Int, max upper: Int) -> Int {
        if value < lower { return lower }
        if value > upper { return upper }
        return value
    }
}
