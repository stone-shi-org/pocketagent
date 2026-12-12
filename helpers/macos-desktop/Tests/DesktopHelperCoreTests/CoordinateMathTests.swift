import DesktopHelperCore
import XCTest

final class CoordinateMathTests: XCTestCase {
    func testRetina2xDisplayCapsToMaxWidthAndPreservesInverseMapping() {
        // MacBook Pro 1440x900 @ 2x Retina -> 2880x1800 backing pixels.
        let bounds = DesktopBounds(x: 0, y: 0, width: 1440, height: 900)
        let plan = CoordinateMath.planScreenshotCapture(
            monitorBounds: bounds,
            backingScaleFactor: 2.0,
            requestedMaxWidth: 1280,
            requestedMaxHeight: 1280
        )

        XCTAssertEqual(plan.outputWidth, 1280)
        XCTAssertEqual(plan.outputHeight, 800)
        XCTAssertEqual(plan.scale, 1280.0 / 1440.0, accuracy: 0.0001)

        // Center pixel (640, 400) in screenshot maps to exact display point center (720, 450).
        let center = CoordinateMath.screenshotPixelToScreenPoint(
            px: 640,
            py: 400,
            monitorBounds: bounds,
            scale: plan.scale
        )
        XCTAssertEqual(center.x, 720.0, accuracy: 0.01)
        XCTAssertEqual(center.y, 450.0, accuracy: 0.01)
    }

    func testSecondaryMonitorNegativeOriginMapping() {
        let leftMonitor = DesktopBounds(x: -1440, y: 0, width: 1440, height: 900)
        let plan = CoordinateMath.planScreenshotCapture(
            monitorBounds: leftMonitor,
            backingScaleFactor: 2.0,
            requestedMaxWidth: nil,
            requestedMaxHeight: nil
        )
        let pt = CoordinateMath.screenshotPixelToScreenPoint(
            px: 640,
            py: 400,
            monitorBounds: leftMonitor,
            scale: plan.scale
        )
        XCTAssertEqual(pt.x, -720.0, accuracy: 0.01)
        XCTAssertEqual(pt.y, 450.0, accuracy: 0.01)
    }

    func testSmallNonRetinaDisplayDoesNotUpscale() {
        let bounds = DesktopBounds(x: 0, y: 0, width: 800, height: 600)
        let plan = CoordinateMath.planScreenshotCapture(
            monitorBounds: bounds,
            backingScaleFactor: 1.0,
            requestedMaxWidth: 1280,
            requestedMaxHeight: 1280
        )
        XCTAssertEqual(plan.outputWidth, 800)
        XCTAssertEqual(plan.outputHeight, 600)
        XCTAssertEqual(plan.scale, 1.0, accuracy: 0.0001)
    }

    func testScrollWheelDeltasAlignWithContractNotchesAndPixelDeltas() {
        // Small magnitudes (<= 20) are notches; positive deltaY scrolls down -> Quartz wheel1 < 0.
        let down = CoordinateMath.scrollWheelDeltas(deltaX: 0, deltaY: 5)
        XCTAssertEqual(down.wheel1, -5)
        XCTAssertEqual(down.wheel2, 0)

        let right = CoordinateMath.scrollWheelDeltas(deltaX: 3, deltaY: -2)
        XCTAssertEqual(right.wheel1, 2)
        XCTAssertEqual(right.wheel2, -3)

        // Larger magnitudes (> 20) are pixel deltas (~40 px/notch), matching Windows CoordinateMath.cs.
        let pixels = CoordinateMath.scrollWheelDeltas(deltaX: 120, deltaY: 400)
        XCTAssertEqual(pixels.wheel1, -10)
        XCTAssertEqual(pixels.wheel2, -3)

        // Extreme values clamp to [-50, 50] notches.
        let extreme = CoordinateMath.scrollWheelDeltas(deltaX: -5000, deltaY: 5000)
        XCTAssertEqual(extreme.wheel1, -50)
        XCTAssertEqual(extreme.wheel2, 50)
    }

    func testChunkUtf16SafelyNeverSplitsSurrogatePairs() {
        // 15 ASCII chars + 1 emoji (2 UTF-16 code units = surrogate pair) = 17 units total.
        // Naive 16-unit slicing would split the emoji's high/low surrogate pair across chunks.
        let text = "123456789012345🚀end"
        let chunks = CoordinateMath.chunkUtf16Safely(text, maxCodeUnits: 16)
        XCTAssertEqual(chunks.count, 2)
        XCTAssertEqual(chunks[0].count, 15)
        XCTAssertEqual(chunks[1].count, 5) // 2 units for 🚀 + 3 units for "end"

        // Reconstructing UTF-16 from every chunk must decode cleanly with zero unpaired surrogates.
        let decoded = chunks.map { String(decoding: $0, as: UTF16.self) }.joined()
        XCTAssertEqual(decoded, text)

        // Every chunk must be <= 16 UTF-16 code units and contain no lone surrogates.
        for chunk in chunks {
            XCTAssertLessThanOrEqual(chunk.count, 16)
            var idx = 0
            while idx < chunk.count {
                let u = chunk[idx]
                if (0xD800...0xDBFF).contains(u) {
                    XCTAssertTrue(idx + 1 < chunk.count, "High surrogate must not be trailing unit")
                    let low = chunk[idx + 1]
                    XCTAssertTrue((0xDC00...0xDFFF).contains(low), "High surrogate must be followed by low surrogate")
                    idx += 2
                } else {
                    XCTAssertFalse((0xDC00...0xDFFF).contains(u), "Unexpected lone low surrogate")
                    idx += 1
                }
            }
        }
    }
}
