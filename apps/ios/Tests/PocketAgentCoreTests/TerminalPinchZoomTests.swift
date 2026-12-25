import XCTest
@testable import PocketAgentCore

final class TerminalPinchZoomTests: XCTestCase {
    func testQuantizesContinuousPinchScaleIntoDiscreteOnePointSteps() {
        var quantizer = TerminalPinchQuantizer(minFontSizePt: 9, maxFontSizePt: 28, scaleStepRatio: 1.08)
        quantizer.begin(initialFontSizePt: 13)

        // Sub-threshold jitter produces no steps.
        XCTAssertEqual(quantizer.update(scale: 1.04), [])
        XCTAssertEqual(quantizer.update(scale: 0.96), [])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 13)

        // Crossing +1 threshold emits exactly one +1 step.
        XCTAssertEqual(quantizer.update(scale: 1.09), [1])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 14)

        // Crossing two additional thresholds in one large jump emits two discrete +1 steps.
        XCTAssertEqual(quantizer.update(scale: 1.28), [1, 1])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 16)

        // Pinching back down emits symmetric -1 steps.
        XCTAssertEqual(quantizer.update(scale: 1.0), [-1, -1, -1])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 13)

        quantizer.end()
        // Updates after end() are ignored.
        XCTAssertEqual(quantizer.update(scale: 2.0), [])
    }

    func testClampsToMinAndMaxFontSizeBoundsAndSuppressesExcessSteps() {
        XCTAssertEqual(TerminalPinchQuantizer.clampFontSize(4), TerminalFontZoomConstants.minFontSizePt)
        XCTAssertEqual(TerminalPinchQuantizer.clampFontSize(9), 9)
        XCTAssertEqual(TerminalPinchQuantizer.clampFontSize(16), 16)
        XCTAssertEqual(TerminalPinchQuantizer.clampFontSize(40), TerminalFontZoomConstants.maxFontSizePt)

        var quantizer = TerminalPinchQuantizer(minFontSizePt: 9, maxFontSizePt: 28, scaleStepRatio: 1.08)
        quantizer.begin(initialFontSizePt: 27)
        // Only 1 pt remains before hitting max (28); excess scale produces no extra steps.
        XCTAssertEqual(quantizer.update(scale: 3.0), [1])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 28)
        XCTAssertEqual(quantizer.update(scale: 4.0), [])
        quantizer.end()

        quantizer.begin(initialFontSizePt: 10)
        // Only 1 pt remains before hitting min (9).
        XCTAssertEqual(quantizer.update(scale: 0.2), [-1])
        XCTAssertEqual(quantizer.currentTrackedFontSizePt, 9)
        XCTAssertEqual(quantizer.update(scale: 0.1), [])
        quantizer.end()
    }

    func testRejectsNonFiniteOrZeroScaleAndCapsUntrackedGestureSteps() {
        var quantizer = TerminalPinchQuantizer(minFontSizePt: 9, maxFontSizePt: 28, scaleStepRatio: 1.08)
        quantizer.begin(initialFontSizePt: nil)

        XCTAssertEqual(quantizer.update(scale: 0), [])
        XCTAssertEqual(quantizer.update(scale: -1.5), [])
        XCTAssertEqual(quantizer.update(scale: .nan), [])
        XCTAssertEqual(quantizer.update(scale: .infinity), [])

        // Even an extreme scale without tracked size is bounded to (max - min) steps.
        let extreme = quantizer.update(scale: 1000.0)
        XCTAssertEqual(extreme.count, TerminalFontZoomConstants.maxStepsPerGesture)
        XCTAssertTrue(extreme.allSatisfy { $0 == 1 })
        XCTAssertEqual(quantizer.update(scale: 2000.0), [])
    }
}
