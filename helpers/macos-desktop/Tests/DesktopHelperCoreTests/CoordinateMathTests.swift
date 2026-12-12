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

    func testScrollWheelDeltasInvertForQuartzLineScroll() {
        // Contract: deltaY > 0 means scroll down -> Quartz wheel1 < 0.
        let down = CoordinateMath.scrollWheelDeltas(deltaX: 0, deltaY: 5)
        XCTAssertEqual(down.wheel1, -5)
        XCTAssertEqual(down.wheel2, 0)

        let right = CoordinateMath.scrollWheelDeltas(deltaX: 3, deltaY: -2)
        XCTAssertEqual(right.wheel1, 2)
        XCTAssertEqual(right.wheel2, -3)
    }
}
