import XCTest
@testable import PocketAgentCore

final class NativeInkTests: XCTestCase {
    func testRequestValidatorAcceptsValidAndRejectsInvalidInputs() throws {
        XCTAssertTrue(NativeInkRequestValidator.isValidRequestID("ink_abc123_1-xyz.:9"))
        XCTAssertFalse(NativeInkRequestValidator.isValidRequestID(""))
        XCTAssertFalse(NativeInkRequestValidator.isValidRequestID("has space"))
        XCTAssertFalse(NativeInkRequestValidator.isValidRequestID("bad/slash"))
        XCTAssertFalse(NativeInkRequestValidator.isValidRequestID(String(repeating: "a", count: 129)))

        XCTAssertNil(try NativeInkRequestValidator.normalizeTitle(nil))
        XCTAssertNil(try NativeInkRequestValidator.normalizeTitle("   "))
        XCTAssertEqual(try NativeInkRequestValidator.normalizeTitle("  Daily Notes  "), "Daily Notes")
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeTitle("Line1\nLine2")) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("title"))
        }
        XCTAssertThrowsError(
            try NativeInkRequestValidator.normalizeTitle(String(repeating: "x", count: 161))
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("title"))
        }

        XCTAssertNil(try NativeInkRequestValidator.normalizeScale(nil))
        XCTAssertEqual(try NativeInkRequestValidator.normalizeScale(0.25), 1.0)
        XCTAssertEqual(try NativeInkRequestValidator.normalizeScale(2.0), 2.0)
        XCTAssertEqual(try NativeInkRequestValidator.normalizeScale(8.0), 3.0)
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeScale(0)) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("scale"))
        }
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeScale(-1)) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("scale"))
        }
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeScale(Double.nan)) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("scale"))
        }

        XCTAssertEqual(try NativeInkRequestValidator.normalizeDimension(612, field: "canvasWidthPt"), 612)
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeDimension(0.5, field: "canvasWidthPt")) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("canvasWidthPt"))
        }
        XCTAssertThrowsError(try NativeInkRequestValidator.normalizeDimension(25_000, field: "canvasHeightPt")) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("canvasHeightPt"))
        }
    }

    func testExportGeometryComputesPaddedCropAndRespectsPixelCap() throws {
        // Empty bounds return nil.
        XCTAssertNil(NativeInkExportGeometry.computeExportPlan(
            drawingBounds: NativeInkRect(x: 0, y: 0, width: 0, height: 10),
            canvasSize: NativeInkSize(width: 820, height: 1000)
        ))
        XCTAssertNil(NativeInkExportGeometry.computeExportPlan(
            drawingBounds: NativeInkRect(x: .nan, y: 0, width: 10, height: 10),
            canvasSize: NativeInkSize(width: 820, height: 1000)
        ))

        // Tiny dot expands to minimum 64x64 pt edge centered on the stroke.
        let dotPlan = try XCTUnwrap(NativeInkExportGeometry.computeExportPlan(
            drawingBounds: NativeInkRect(x: 200, y: 300, width: 4, height: 4),
            canvasSize: NativeInkSize(width: 820, height: 1000),
            requestedScale: nil,
            displayScale: 1.0
        ))
        XCTAssertEqual(dotPlan.cropRect, NativeInkRect(x: 170, y: 270, width: 64, height: 64))
        XCTAssertEqual(dotPlan.scale, 2.0)
        XCTAssertEqual(dotPlan.widthPx, 128)
        XCTAssertEqual(dotPlan.heightPx, 128)

        // Stroke near origin clamps padding to 0 without clipping the stroke.
        let edgePlan = try XCTUnwrap(NativeInkExportGeometry.computeExportPlan(
            drawingBounds: NativeInkRect(x: 2, y: 4, width: 100, height: 80),
            canvasSize: NativeInkSize(width: 820, height: 1000),
            requestedScale: 2.0,
            displayScale: 2.0
        ))
        XCTAssertEqual(edgePlan.cropRect.x, 0)
        XCTAssertEqual(edgePlan.cropRect.y, 0)
        XCTAssertGreaterThanOrEqual(edgePlan.cropRect.maxX, 102)
        XCTAssertGreaterThanOrEqual(edgePlan.cropRect.maxY, 84)

        // Oversized drawing is scaled down to stay within maxPixelDimension.
        let hugePlan = try XCTUnwrap(NativeInkExportGeometry.computeExportPlan(
            drawingBounds: NativeInkRect(x: 0, y: 0, width: 4000, height: 2000),
            canvasSize: NativeInkSize(width: 4000, height: 2000),
            paddingPt: 0,
            maxPixelDimension: 4096,
            requestedScale: 3.0,
            displayScale: 3.0
        ))
        XCTAssertLessThanOrEqual(hugePlan.widthPx, 4096)
        XCTAssertLessThanOrEqual(hugePlan.heightPx, 4096)
        XCTAssertEqual(hugePlan.widthPx, 4096)
    }

    func testAltitudeAzimuthToTiltDegreesMatchesPointerEventsSpec() {
        let vertical = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(
            altitudeRad: .pi / 2,
            azimuthRad: 1.2
        )
        XCTAssertEqual(vertical.tiltX, 0)
        XCTAssertEqual(vertical.tiltY, 0)

        let plusX = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(
            altitudeRad: .pi / 4,
            azimuthRad: 0
        )
        XCTAssertEqual(plusX.tiltX, 45, accuracy: 0.05)
        XCTAssertEqual(plusX.tiltY, 0, accuracy: 0.05)

        let plusY = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(
            altitudeRad: .pi / 4,
            azimuthRad: .pi / 2
        )
        XCTAssertEqual(plusY.tiltX, 0, accuracy: 0.05)
        XCTAssertEqual(plusY.tiltY, 45, accuracy: 0.05)

        let minusX = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(
            altitudeRad: .pi / 4,
            azimuthRad: .pi
        )
        XCTAssertEqual(minusX.tiltX, -45, accuracy: 0.05)
        XCTAssertEqual(minusX.tiltY, 0, accuracy: 0.05)

        let flat = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(altitudeRad: 0, azimuthRad: 0)
        XCTAssertEqual(flat.tiltX, 90)
        XCTAssertEqual(flat.tiltY, 0)

        let nan = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(altitudeRad: .nan, azimuthRad: 0)
        XCTAssertEqual(nan.tiltX, 0)
        XCTAssertEqual(nan.tiltY, 0)
    }

    func testNormalizeHexColorAndInkTypeMapping() {
        let accent = NativeInkNormalizer.normalizeHexColor(
            red: 10.0 / 255.0,
            green: 102.0 / 255.0,
            blue: 255.0 / 255.0,
            alpha: 0.75
        )
        XCTAssertEqual(accent.hex, "#0a66ff")
        XCTAssertEqual(accent.opacity, 0.75)

        let clamped = NativeInkNormalizer.normalizeHexColor(red: -0.5, green: 2.0, blue: .nan, alpha: 4.0)
        XCTAssertEqual(clamped.hex, "#00ff00")
        XCTAssertEqual(clamped.opacity, 1.0)

        XCTAssertEqual(NativeInkNormalizer.mapInkType("marker").mappedTool, "highlighter")
        XCTAssertEqual(NativeInkNormalizer.mapInkType("pen").mappedTool, "pen")
        XCTAssertEqual(NativeInkNormalizer.mapInkType("fountainPen").mappedTool, "pen")
        XCTAssertEqual(NativeInkNormalizer.mapInkType("").inkType, "pen")
    }

    func testNormalizeStrokesMapsCoordinatesClampsFieldsAndTruncates() {
        let date = Date(timeIntervalSince1970: 1_766_563_200.125)
        let raw = [
            NativeInkRawStroke(
                inkType: "pen",
                red: 0,
                green: 0,
                blue: 0,
                alpha: 1,
                creationDate: date,
                points: [
                    NativeInkRawPoint(xPt: 100, yPt: 200, force: 0.5, altitudeRad: .pi / 2, azimuthRad: 0, widthPt: 4, opacity: 1, timeOffsetSec: 0.5),
                    NativeInkRawPoint(xPt: 300, yPt: 400, force: 3.5, altitudeRad: .pi / 4, azimuthRad: 0, widthPt: 6, opacity: 0.8, timeOffsetSec: 0.55),
                    NativeInkRawPoint(xPt: .nan, yPt: 10, force: 1, altitudeRad: 1, azimuthRad: 0, widthPt: 4, opacity: 1, timeOffsetSec: 0.6),
                ]
            ),
            NativeInkRawStroke(
                inkType: "marker",
                red: 1,
                green: 1,
                blue: 0,
                alpha: 0.4,
                creationDate: date,
                points: [
                    NativeInkRawPoint(xPt: 200, yPt: 200, force: -1, altitudeRad: 1, azimuthRad: 0, widthPt: 18, opacity: 0.4, timeOffsetSec: 0),
                ]
            ),
        ]

        let (vector, totalPoints) = NativeInkNormalizer.normalize(
            strokes: raw,
            canvasSize: NativeInkSize(width: 400, height: 800),
            boundsPt: NativeInkRect(x: 100, y: 200, width: 200, height: 200)
        )
        XCTAssertFalse(vector.truncated)
        XCTAssertEqual(totalPoints, 3)
        XCTAssertEqual(vector.strokes.count, 2)

        let first = vector.strokes[0]
        XCTAssertEqual(first.mappedTool, "pen")
        XCTAssertEqual(first.color, "#000000")
        XCTAssertEqual(first.baseWidthPt, 5.0)
        XCTAssertTrue(first.createdAt.hasSuffix("Z"))
        XCTAssertTrue(first.createdAt.contains("T"))
        XCTAssertEqual(first.points.count, 2)
        XCTAssertEqual(first.points[0].x, 0.25)
        XCTAssertEqual(first.points[0].y, 0.25)
        XCTAssertEqual(first.points[0].tOffsetMs, 0)
        XCTAssertEqual(first.points[1].pressure, 2.0)
        XCTAssertEqual(first.points[1].tiltX, 45, accuracy: 0.05)
        XCTAssertEqual(first.points[1].tOffsetMs, 50)

        let second = vector.strokes[1]
        XCTAssertEqual(second.mappedTool, "highlighter")
        XCTAssertEqual(second.color, "#ffff00")
        XCTAssertEqual(second.opacity, 0.4)
        XCTAssertEqual(second.points[0].pressure, 0)

        // Caps trigger `truncated = true`.
        let (capped, cappedCount) = NativeInkNormalizer.normalize(
            strokes: raw,
            canvasSize: NativeInkSize(width: 400, height: 800),
            boundsPt: NativeInkRect(x: 100, y: 200, width: 200, height: 200),
            maxStrokes: 1,
            maxPointsPerStroke: 1
        )
        XCTAssertTrue(capped.truncated)
        XCTAssertEqual(capped.strokes.count, 1)
        XCTAssertEqual(cappedCount, 1)
    }

    func testResultPayloadRoundTripsThroughBridgeJSON() throws {
        let done = NativeInkResultPayload.done(
            requestId: "ink_1",
            pngBase64: "iVBORw0KGgo=",
            widthPx: 128,
            heightPx: 64,
            scale: 2.0,
            canvasWidthPt: 820,
            canvasHeightPt: 1080,
            boundsPt: NativeInkRect(x: 10, y: 20, width: 64, height: 32),
            strokeCount: 1,
            pointCount: 4,
            exportDurationMs: 6.5,
            background: .white,
            createdAt: "2026-12-24T08:00:00.000Z",
            vector: nil
        )
        let encoded = try XCTUnwrap(BridgeJSON.encodeForJavaScript(done))
        XCTAssertFalse(encoded.contains("</script>"))
        let decoded = try JSONDecoder().decode(NativeInkResultPayload.self, from: Data(encoded.utf8))
        XCTAssertEqual(decoded, done)

        let cancelled = NativeInkResultPayload.cancelled(requestId: "ink_2", reason: .user)
        let cancelJSON = try XCTUnwrap(BridgeJSON.encodeForJavaScript(cancelled))
        let decodedCancel = try JSONDecoder().decode(NativeInkResultPayload.self, from: Data(cancelJSON.utf8))
        XCTAssertEqual(decodedCancel, cancelled)
    }
}
