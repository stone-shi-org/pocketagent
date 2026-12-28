import XCTest
@testable import PocketAgentCore

final class NativePdfInkTests: XCTestCase {
    // MARK: - Coordinate Transforms (Page Rotations 0/90/180/270 & Zoom Scales)

    func testPdfPointAndNormalizedRoundTripAcrossAllRotationsAndNonZeroCropOrigin() {
        let cropBox = NativeInkRect(x: 36, y: 54, width: 612, height: 792)
        let testPoints = [
            PdfNormalizedPoint(x: 0.0, y: 0.0),
            PdfNormalizedPoint(x: 1.0, y: 0.0),
            PdfNormalizedPoint(x: 0.0, y: 1.0),
            PdfNormalizedPoint(x: 1.0, y: 1.0),
            PdfNormalizedPoint(x: 0.25, y: 0.75),
            PdfNormalizedPoint(x: 0.63, y: 0.18),
        ]

        for rotation in [0, 90, 180, 270, 360, -90] {
            let geom = PdfPageGeometry(cropBox: cropBox, rotationDegrees: rotation, zoomScale: 1.0)
            for norm in testPoints {
                let pdfPt = PdfInkCoordinateTransform.normalizedToPdfPoint(norm, geometry: geom)
                let back = PdfInkCoordinateTransform.pdfPointToNormalized(pdfPt, geometry: geom)
                XCTAssertEqual(back.x, norm.x, accuracy: 1e-6, "X mismatch at rotation \(rotation)")
                XCTAssertEqual(back.y, norm.y, accuracy: 1e-6, "Y mismatch at rotation \(rotation)")
            }
        }
    }

    func testExactCornerMappingForEachRotation() {
        let cropBox = NativeInkRect(x: 0, y: 0, width: 600, height: 800)

        // 0°: top-left displayed (0, 0) == raw top-left (0, 800) in PDF bottom-left space.
        let g0 = PdfPageGeometry(cropBox: cropBox, rotationDegrees: 0)
        XCTAssertEqual(g0.displayedSizePt, NativeInkSize(width: 600, height: 800))
        let tl0 = PdfInkCoordinateTransform.normalizedToPdfPoint(PdfNormalizedPoint(x: 0, y: 0), geometry: g0)
        XCTAssertEqual(tl0.x, 0, accuracy: 1e-6)
        XCTAssertEqual(tl0.y, 800, accuracy: 1e-6)

        // 90° CW: displayed size swaps to 800x600; displayed top-left (0,0) came from raw bottom-left (0,0);
        // displayed top-right (1,0) came from raw top-left (0,800).
        let g90 = PdfPageGeometry(cropBox: cropBox, rotationDegrees: 90)
        XCTAssertEqual(g90.displayedSizePt, NativeInkSize(width: 800, height: 600))
        let tl90 = PdfInkCoordinateTransform.normalizedToPdfPoint(PdfNormalizedPoint(x: 0, y: 0), geometry: g90)
        XCTAssertEqual(tl90.x, 0, accuracy: 1e-6)
        XCTAssertEqual(tl90.y, 0, accuracy: 1e-6)
        let tr90 = PdfInkCoordinateTransform.normalizedToPdfPoint(PdfNormalizedPoint(x: 1, y: 0), geometry: g90)
        XCTAssertEqual(tr90.x, 0, accuracy: 1e-6)
        XCTAssertEqual(tr90.y, 800, accuracy: 1e-6)

        // 180°: displayed top-left (0,0) came from raw bottom-right (600, 0).
        let g180 = PdfPageGeometry(cropBox: cropBox, rotationDegrees: 180)
        XCTAssertEqual(g180.displayedSizePt, NativeInkSize(width: 600, height: 800))
        let tl180 = PdfInkCoordinateTransform.normalizedToPdfPoint(PdfNormalizedPoint(x: 0, y: 0), geometry: g180)
        XCTAssertEqual(tl180.x, 600, accuracy: 1e-6)
        XCTAssertEqual(tl180.y, 0, accuracy: 1e-6)

        // 270° CW (90° CCW): displayed size swaps to 800x600; displayed top-left (0,0) came from raw top-right (600, 800).
        let g270 = PdfPageGeometry(cropBox: cropBox, rotationDegrees: 270)
        XCTAssertEqual(g270.displayedSizePt, NativeInkSize(width: 800, height: 600))
        let tl270 = PdfInkCoordinateTransform.normalizedToPdfPoint(PdfNormalizedPoint(x: 0, y: 0), geometry: g270)
        XCTAssertEqual(tl270.x, 600, accuracy: 1e-6)
        XCTAssertEqual(tl270.y, 800, accuracy: 1e-6)
    }

    func testOverlayTransformIsInvariantAcrossZoomScalesAndRotations() {
        let cropBox = NativeInkRect(x: 18, y: 24, width: 595.28, height: 841.89)
        let normTarget = PdfNormalizedPoint(x: 0.35, y: 0.62)

        for rotation in [0, 90, 180, 270] {
            let expectedPdf = PdfInkCoordinateTransform.normalizedToPdfPoint(
                normTarget,
                geometry: PdfPageGeometry(cropBox: cropBox, rotationDegrees: rotation, zoomScale: 1.0)
            )
            for zoom in [0.5, 1.0, 1.75, 3.0] {
                let geom = PdfPageGeometry(cropBox: cropBox, rotationDegrees: rotation, zoomScale: zoom)
                let overlayPt = PdfInkCoordinateTransform.normalizedToOverlayPoint(normTarget, geometry: geom)
                let backNorm = PdfInkCoordinateTransform.overlayPointToNormalized(overlayPt, geometry: geom)
                let backPdf = PdfInkCoordinateTransform.overlayPointToPdfPoint(overlayPt, geometry: geom)

                XCTAssertEqual(backNorm.x, normTarget.x, accuracy: 1e-6)
                XCTAssertEqual(backNorm.y, normTarget.y, accuracy: 1e-6)
                XCTAssertEqual(backPdf.x, expectedPdf.x, accuracy: 1e-5)
                XCTAssertEqual(backPdf.y, expectedPdf.y, accuracy: 1e-5)

                // Stroke width round-trips cleanly across zoom scales.
                let overlayWidth = PdfInkCoordinateTransform.pageStrokeWidthToOverlayPt(3.5, zoomScale: zoom)
                let backWidth = PdfInkCoordinateTransform.overlayStrokeWidthToPagePt(overlayWidth, zoomScale: zoom)
                XCTAssertEqual(backWidth, 3.5, accuracy: 0.02)
            }
        }
    }

    func testNormalizedRectAndPdfRectRoundTripAcrossRotations() {
        let cropBox = NativeInkRect(x: 10, y: 20, width: 612, height: 792)
        let region = NativeInkRect(x: 0.15, y: 0.25, width: 0.4, height: 0.2)

        for rotation in [0, 90, 180, 270] {
            let geom = PdfPageGeometry(cropBox: cropBox, rotationDegrees: rotation, zoomScale: 1.5)
            let pdfRect = PdfInkCoordinateTransform.normalizedRectToPdfRect(region, geometry: geom)
            XCTAssertGreaterThan(pdfRect.width, 0)
            XCTAssertGreaterThan(pdfRect.height, 0)
            let back = PdfInkCoordinateTransform.pdfRectToNormalizedRect(pdfRect, geometry: geom)
            XCTAssertEqual(back.x, region.x, accuracy: 1e-3, "rect.x at \(rotation)°")
            XCTAssertEqual(back.y, region.y, accuracy: 1e-3, "rect.y at \(rotation)°")
            XCTAssertEqual(back.width, region.width, accuracy: 1e-3, "rect.width at \(rotation)°")
            XCTAssertEqual(back.height, region.height, accuracy: 1e-3, "rect.height at \(rotation)°")
        }

        // Expanded region stays strictly clamped inside [0, 1] x [0, 1].
        let cornerExpanded = PdfInkCoordinateTransform.expandNormalizedRegion(
            NativeInkRect(x: 0.96, y: 0.97, width: 0.03, height: 0.02),
            paddingNormalized: 0.05,
            minEdgeNormalized: 0.12
        )
        XCTAssertGreaterThanOrEqual(cornerExpanded.x, 0)
        XCTAssertGreaterThanOrEqual(cornerExpanded.y, 0)
        XCTAssertLessThanOrEqual(cornerExpanded.maxX, 1.0 + 1e-5)
        XCTAssertLessThanOrEqual(cornerExpanded.maxY, 1.0 + 1e-5)
    }

    func testTiltDegreesRoundTripsThroughAltitudeAndAzimuth() {
        let samples: [(Double, Double)] = [
            (0, 0),
            (30, 0),
            (-45, 25),
            (15, -60),
            (-20, -35),
        ]
        for (tx, ty) in samples {
            let (alt, az) = PdfInkCoordinateTransform.tiltDegreesToAltitudeAzimuth(tiltX: tx, tiltY: ty)
            let back = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(altitudeRad: alt, azimuthRad: az)
            XCTAssertEqual(back.tiltX, tx, accuracy: 0.15)
            XCTAssertEqual(back.tiltY, ty, accuracy: 0.15)
        }
    }

    // MARK: - Round-Trip Vector Serialization & Reconciliation

    func testVectorCodecRoundTripsAcrossRotationZoomAndTombstonesErasedSeeds() throws {
        let geom = PdfPageGeometry(
            cropBox: NativeInkRect(x: 0, y: 0, width: 612, height: 792),
            rotationDegrees: 90,
            zoomScale: 2.0
        )
        let seedKept = NativePdfInkStroke(
            id: "01JEXISTING000000000000001",
            inkType: "pen",
            mappedTool: "pen",
            color: "#0a66ff",
            opacity: 1.0,
            widthPt: 3.0,
            createdAt: "2026-12-27T10:00:00.000Z",
            updatedAt: "2026-12-27T10:00:00.000Z",
            points: [
                NativePdfInkPoint(x: 0.1, y: 0.2, xPt: 79.2, yPt: 122.4, pressure: 0.65, tiltX: 12, tiltY: -18, tOffsetMs: 0),
                NativePdfInkPoint(x: 0.5, y: 0.5, xPt: 396.0, yPt: 306.0, pressure: 0.85, tiltX: 14, tiltY: -16, tOffsetMs: 25),
                NativePdfInkPoint(x: 0.8, y: 0.7, xPt: 633.6, yPt: 428.4, pressure: 0.7, tiltX: 10, tiltY: -20, tOffsetMs: 50),
            ]
        )
        let seedErased = NativePdfInkStroke(
            id: "01JERASED00000000000000002",
            inkType: "marker",
            mappedTool: "highlighter",
            color: "#fde047",
            opacity: 0.45,
            widthPt: 18.0,
            createdAt: "2026-12-27T09:00:00.000Z",
            updatedAt: "2026-12-27T09:00:00.000Z",
            points: [
                NativePdfInkPoint(x: 0.2, y: 0.8, xPt: 158.4, yPt: 489.6, pressure: 0.5, tiltX: 0, tiltY: 0, tOffsetMs: 0),
            ]
        )

        // Decode only the kept seed into overlay raw strokes (simulating user erasing `seedErased`)
        // and append one newly drawn Apple Pencil stroke.
        var rawStrokes = PdfInkVectorCodec.decodeToOverlayRawStrokes([seedKept], geometry: geom)
        let newStroke = NativeInkRawStroke(
            inkType: "marker",
            red: 1.0,
            green: 224.0 / 255.0,
            blue: 71.0 / 255.0,
            alpha: 0.4,
            creationDate: Date(timeIntervalSince1970: 1_766_900_000),
            points: [
                NativeInkRawPoint(
                    xPt: geom.overlayCanvasSizePt.width * 0.25,
                    yPt: geom.overlayCanvasSizePt.height * 0.25,
                    force: 0.9,
                    altitudeRad: .pi / 4,
                    azimuthRad: 0,
                    widthPt: 24.0, // overlay width at 2.0x zoom -> 12.0 page pt
                    opacity: 0.4,
                    timeOffsetSec: 0
                ),
                NativeInkRawPoint(
                    xPt: geom.overlayCanvasSizePt.width * 0.75,
                    yPt: geom.overlayCanvasSizePt.height * 0.25,
                    force: 1.0,
                    altitudeRad: .pi / 4,
                    azimuthRad: 0,
                    widthPt: 24.0,
                    opacity: 0.4,
                    timeOffsetSec: 0.1
                ),
            ]
        )
        rawStrokes.append(newStroke)

        let encoded = PdfInkVectorCodec.encodePage(
            page: 3,
            rawStrokes: rawStrokes,
            geometry: geom,
            initialSeeds: [seedKept, seedErased],
            idFactory: { "pk_newstroke1" },
            nowIso: "2026-12-28T11:30:00.000Z"
        )

        XCTAssertEqual(encoded.page, 3)
        XCTAssertEqual(encoded.rotationDegrees, 90)
        XCTAssertEqual(encoded.widthPt, 792, accuracy: 0.01)
        XCTAssertEqual(encoded.heightPt, 612, accuracy: 0.01)
        XCTAssertEqual(encoded.strokes.count, 2)
        XCTAssertEqual(encoded.deletedStrokeIds, [seedErased.id])

        // Kept seed retains original ID, creation timestamp, color, width, normalized coords, and tilt.
        let keptOut = encoded.strokes[0]
        XCTAssertEqual(keptOut.id, seedKept.id)
        XCTAssertEqual(keptOut.createdAt, seedKept.createdAt)
        XCTAssertEqual(keptOut.color, "#0a66ff")
        XCTAssertEqual(keptOut.widthPt, 3.0, accuracy: 0.05)
        XCTAssertEqual(keptOut.points.count, 3)
        XCTAssertEqual(keptOut.points[0].x, 0.1, accuracy: 1e-4)
        XCTAssertEqual(keptOut.points[0].y, 0.2, accuracy: 1e-4)
        XCTAssertEqual(keptOut.points[0].xPt, 79.2, accuracy: 0.05)
        XCTAssertEqual(keptOut.points[0].yPt, 122.4, accuracy: 0.05)
        XCTAssertEqual(keptOut.points[0].tiltX, 12, accuracy: 0.2)
        XCTAssertEqual(keptOut.points[0].tiltY, -18, accuracy: 0.2)

        // New stroke converts zoom-scaled overlay width (24pt @ 2x) back to 12pt page width.
        let newOut = encoded.strokes[1]
        XCTAssertEqual(newOut.id, "pk_newstroke1")
        XCTAssertEqual(newOut.mappedTool, "highlighter")
        XCTAssertEqual(newOut.widthPt, 12.0, accuracy: 0.05)
        XCTAssertEqual(newOut.points[0].x, 0.25, accuracy: 1e-4)
        XCTAssertEqual(newOut.points[1].x, 0.75, accuracy: 1e-4)
        XCTAssertEqual(newOut.points[1].tOffsetMs, 100, accuracy: 0.5)

        // Round-trip through `.annotations/` Schema v1 format (`NoteAnnotationInkV1Data`).
        let v1 = PdfInkVectorCodec.toAnnotationInkV1(pageResult: encoded, updatedAt: "2026-12-28T11:30:00.000Z")
        XCTAssertEqual(v1.version, 1)
        XCTAssertEqual(v1.mode, "prose_overlay")
        XCTAssertEqual(v1.refWidth, 792, accuracy: 0.01)
        XCTAssertEqual(v1.refHeight, 612, accuracy: 0.01)
        XCTAssertEqual(v1.strokes.count, 2)

        let backSeed = PdfInkVectorCodec.fromAnnotationInkV1(page: 3, inkData: v1)
        XCTAssertEqual(backSeed.page, 3)
        XCTAssertEqual(backSeed.strokes.count, 2)
        XCTAssertEqual(backSeed.strokes[0].id, seedKept.id)
        XCTAssertEqual(backSeed.strokes[0].points[0].x, 0.1, accuracy: 1e-4)
        XCTAssertEqual(backSeed.strokes[0].points[0].y, 0.2, accuracy: 1e-4)
        XCTAssertEqual(backSeed.strokes[1].mappedTool, "highlighter")
    }

    // MARK: - Apple Pencil Pro Gestures & App Lock Refusal

    func testPencilProGesturesHandleSqueezeDoubleTapHoverAndStrictAppLockRefusal() {
        var machine = PencilProGestureStateMachine(activeTool: .pen, isToolPickerVisible: true)
        XCTAssertFalse(machine.isPaletteVisible)

        // Hover updates tracked without triggering palette.
        machine.updateHover(PencilProHoverPose(location: PdfPoint(x: 420, y: 310), zOffset: 0.2))
        XCTAssertEqual(machine.hoverPose?.location, PdfPoint(x: 420, y: 310))

        // Squeeze began/changed do not open prematurely; ended opens at hover anchor.
        XCTAssertEqual(machine.handleSqueeze(phase: .began, isLocked: false), .ignored)
        XCTAssertEqual(
            machine.handleSqueeze(phase: .ended, hoverLocation: PdfPoint(x: 500, y: 360), isLocked: false),
            .showPalette(anchor: PdfPoint(x: 500, y: 360))
        )
        XCTAssertTrue(machine.isPaletteVisible)

        // Second squeeze toggles palette closed.
        XCTAssertEqual(machine.handleSqueeze(phase: .ended, isLocked: false), .hidePalette)
        XCTAssertFalse(machine.isPaletteVisible)

        // Double-tap switches to eraser and back to previous inking tool, deduplicating within 120ms.
        XCTAssertEqual(
            machine.handleDoubleTap(preferredAction: .switchEraser, nowEpochMs: 1_000, isLocked: false),
            .switchTool(.eraser)
        )
        XCTAssertEqual(machine.activeTool, .eraser)
        // Duplicate callback 20ms later is ignored.
        XCTAssertEqual(
            machine.handleDoubleTap(preferredAction: .switchEraser, nowEpochMs: 1_020, isLocked: false),
            .ignored
        )
        // Next real tap restores pen.
        XCTAssertEqual(
            machine.handleDoubleTap(preferredAction: .switchEraser, nowEpochMs: 1_500, isLocked: false),
            .switchTool(.pen)
        )

        // Open palette, then verify App Lock strictly denies squeeze & double-tap and clears state.
        _ = machine.handleSqueeze(phase: .ended, hoverLocation: PdfPoint(x: 300, y: 200), isLocked: false)
        XCTAssertTrue(machine.isPaletteVisible)

        XCTAssertEqual(
            machine.handleSqueeze(phase: .ended, hoverLocation: PdfPoint(x: 300, y: 200), isLocked: true),
            .deniedWhileLocked
        )
        XCTAssertFalse(machine.isPaletteVisible)
        XCTAssertNil(machine.paletteAnchor)
        XCTAssertNil(machine.hoverPose)

        XCTAssertEqual(
            machine.handleDoubleTap(preferredAction: .switchEraser, nowEpochMs: 2_000, isLocked: true),
            .deniedWhileLocked
        )
        XCTAssertEqual(machine.activeTool, .pen)
    }

    func testSqueezePaletteLayoutClampsInsideViewport() {
        let palette = NativeInkSize(width: 268, height: 224)
        let viewport = NativeInkSize(width: 1024, height: 768)

        let topCorner = PdfSqueezePaletteLayout.anchorCenter(
            preferredPoint: PdfPoint(x: 10, y: 10),
            paletteSize: palette,
            viewportSize: viewport
        )
        XCTAssertGreaterThanOrEqual(topCorner.x - palette.width / 2, 16)
        XCTAssertGreaterThanOrEqual(topCorner.y - palette.height / 2, 72)

        let bottomCorner = PdfSqueezePaletteLayout.anchorCenter(
            preferredPoint: PdfPoint(x: 1020, y: 760),
            paletteSize: palette,
            viewportSize: viewport
        )
        XCTAssertLessThanOrEqual(bottomCorner.x + palette.width / 2, viewport.width - 16)
        XCTAssertLessThanOrEqual(bottomCorner.y + palette.height / 2, viewport.height - 16)
    }

    // MARK: - Request Validator, OriginGuard & Transient PDF Staging

    func testRequestValidatorEnforcesSameOriginAndAllowlist() throws {
        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com:8443"))

        let valid = try NativePdfInkRequestValidator.decode(
            from: [
                "type": "openNativePdfInk",
                "requestId": "pdfink_1",
                "pdfUrl": "/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1",
                "title": "  Attention Is All You Need  ",
                "initialPage": 4,
                "drawingPolicy": "pencilOnly",
                "allowAnnotations": true,
                "vaultId": "v1",
                "notebookPath": "Papers/Attention.ink.md",
            ],
            originGuard: guardObj
        )
        XCTAssertEqual(valid.requestId, "pdfink_1")
        XCTAssertEqual(
            valid.pdfUrl,
            "https://hub.example.com:8443/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1"
        )
        XCTAssertEqual(valid.title, "Attention Is All You Need")
        XCTAssertEqual(valid.initialPage, 4)
        XCTAssertEqual(valid.drawingPolicy, .pencilOnly)
        XCTAssertEqual(valid.notebookPath, "Papers/Attention.ink.md")

        // Rejects cross-origin PDF URL.
        XCTAssertThrowsError(
            try NativePdfInkRequestValidator.decode(
                from: [
                    "type": "openNativePdfInk",
                    "requestId": "pdfink_2",
                    "pdfUrl": "https://evil.example.net/paper.pdf",
                ],
                originGuard: guardObj
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .unauthorizedOrigin)
        }

        // Rejects disallowed keys.
        XCTAssertThrowsError(
            try NativePdfInkRequestValidator.decode(
                from: [
                    "type": "openNativePdfInk",
                    "requestId": "pdfink_3",
                    "pdfUrl": "/paper.pdf",
                    "cookie": "secret",
                ],
                originGuard: guardObj
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .disallowedField("cookie"))
        }

        // Rejects protected vault paths (.obsidian / .annotations / traversal).
        for badPath in [".obsidian/config.md", ".annotations/paper.json", "../escape.ink.md"] {
            XCTAssertThrowsError(
                try NativePdfInkRequestValidator.decode(
                    from: [
                        "type": "openNativePdfInk",
                        "requestId": "pdfink_4",
                        "pdfUrl": "/paper.pdf",
                        "notebookPath": badPath,
                    ],
                    originGuard: guardObj
                )
            ) { err in
                XCTAssertEqual(err as? BridgeMessageError, .invalidField("notebookPath"))
            }
        }
    }

    func testPdfTempStagingValidatesHeaderAndDeletesImmediatelyOnCleanup() throws {
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentPdfInkTest-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let staging = PdfInkTempStaging(baseDirectoryURL: base)

        // Rejects non-PDF bytes.
        XCTAssertThrowsError(try staging.stage(pdfData: Data("<html>not pdf</html>".utf8))) { err in
            XCTAssertEqual(err as? PdfInkStagingError, .invalidPdfHeader)
        }

        // Stages valid PDF header and removes immediately on cleanup.
        let fakePdf = Data("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n".utf8)
        let staged = try staging.stage(pdfData: fakePdf, filename: "../../arXiv-2601.00001.pdf")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged.fileURL.path))
        XCTAssertEqual(staged.fileURL.lastPathComponent, "arXiv-2601.00001.pdf")

        staging.cleanup(directoryURL: staged.directoryURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.directoryURL.path))

        // removeAll wipes remaining staged directories immediately.
        let staged2 = try staging.stage(pdfData: fakePdf, filename: "second.pdf")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged2.fileURL.path))
        let removed = staging.removeAll()
        XCTAssertEqual(removed, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged2.fileURL.path))
    }

    func testResultPayloadRoundTripsThroughBridgeJSON() throws {
        let action = NativePdfInkActionPayload(
            kind: .askAiRegion,
            page: 2,
            regionNorm: NativeInkRect(x: 0.1, y: 0.2, width: 0.4, height: 0.3),
            selectedText: "Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V",
            cropPngBase64: "iVBORw0KGgo=",
            cropWidthPx: 320,
            cropHeightPx: 180,
            createdAt: "2026-12-28T11:30:00.000Z"
        )
        let done = NativePdfInkResultPayload.done(
            requestId: "pdfink_9",
            currentPage: 2,
            pageCount: 15,
            pages: [],
            action: action,
            exportDurationMs: 4.8,
            createdAt: "2026-12-28T11:30:00.000Z"
        )
        let json = try XCTUnwrap(BridgeJSON.encodeForJavaScript(done))
        let decoded = try JSONDecoder().decode(NativePdfInkResultPayload.self, from: Data(json.utf8))
        XCTAssertEqual(decoded, done)
    }

    // MARK: - Single-Shot Dismissal Gate & Per-Page Seed Safety (Review Round 1 Fixes)

    func testCompletionGateBeginFinishPreventsUnexpectedDismissFromSwallowingSave() {
        // Normal Save / Highlight->Annotate: beginFinish() runs before UIKit dismissal.
        var gate = NativePdfInkCompletionGate()
        gate.beginFinish()
        XCTAssertTrue(gate.isFinishing)
        // viewDidDisappear fires during animated dismissal -> must be ignored.
        XCTAssertFalse(gate.claimUnexpectedDismiss())
        XCTAssertFalse(gate.hasDelivered)
        // Dismiss completion delivers the real result exactly once.
        XCTAssertTrue(gate.claimDelivery())
        XCTAssertTrue(gate.hasDelivered)
        XCTAssertFalse(gate.claimDelivery())

        // Unexpected system dismissal without beginFinish() fires once.
        var unexpectedGate = NativePdfInkCompletionGate()
        XCTAssertTrue(unexpectedGate.claimUnexpectedDismiss())
        XCTAssertFalse(unexpectedGate.claimUnexpectedDismiss())
        XCTAssertFalse(unexpectedGate.claimDelivery())
    }

    func testPageSeedTrackerBlocksLoadingAndInvalidAndNeverTreatsFailedFetchAsEmpty() throws {
        // Existing remote notebook with only page 1 inline-seeded.
        var tracker = PdfPageSeedTracker(hasRemoteNotebook: true, inlineSeededPages: [1])
        XCTAssertEqual(tracker.state(for: 1), .seeded)
        XCTAssertTrue(tracker.allowsDrawing(on: 1))
        XCTAssertTrue(tracker.isSeedComplete(for: 1))
        XCTAssertFalse(tracker.needsRemoteFetch(for: 1))

        // Page 2 is unseeded -> blocked until remote fetch settles.
        XCTAssertEqual(tracker.state(for: 2), .loading)
        XCTAssertFalse(tracker.allowsDrawing(on: 2))
        XCTAssertFalse(tracker.isSeedComplete(for: 2))
        XCTAssertTrue(tracker.needsRemoteFetch(for: 2))

        tracker.markLoading(2)
        XCTAssertFalse(tracker.needsRemoteFetch(for: 2))
        tracker.markSucceeded(2)
        XCTAssertEqual(tracker.state(for: 2), .seeded)
        XCTAssertTrue(tracker.allowsDrawing(on: 2))
        XCTAssertTrue(tracker.isSeedComplete(for: 2))

        // Page 3 fetch fails -> additive-only drawing allowed, seedComplete MUST be false.
        tracker.markLoading(3)
        tracker.markFailed(3)
        XCTAssertEqual(tracker.state(for: 3), .failed)
        XCTAssertTrue(tracker.allowsDrawing(on: 3))
        XCTAssertFalse(tracker.isSeedComplete(for: 3))

        // Page 4 is invalid on disk -> drawing remains blocked so corrupt JSON is never overwritten.
        tracker.markLoading(4)
        tracker.markInvalid(4)
        XCTAssertEqual(tracker.state(for: 4), .invalid)
        XCTAssertFalse(tracker.allowsDrawing(on: 4))
        XCTAssertFalse(tracker.isSeedComplete(for: 4))

        // Brand-new standalone PDF (no companion notebook yet) allows immediate drawing everywhere.
        let standalone = PdfPageSeedTracker(hasRemoteNotebook: false)
        XCTAssertEqual(standalone.state(for: 5), .seeded)
        XCTAssertTrue(standalone.allowsDrawing(on: 5))
        XCTAssertTrue(standalone.isSeedComplete(for: 5))
        XCTAssertFalse(standalone.needsRemoteFetch(for: 5))

        // Encoding with `seedComplete: false` suppresses `deletedStrokeIds` so unseen strokes survive.
        let geom = PdfPageGeometry(cropBox: NativeInkRect(x: 0, y: 0, width: 612, height: 792))
        let seed = NativePdfInkStroke(
            id: "01JEXISTING000000000000099",
            createdAt: "2026-12-27T10:00:00.000Z",
            updatedAt: "2026-12-27T10:00:00.000Z",
            points: [NativePdfInkPoint(x: 0.2, y: 0.2, xPt: 122.4, yPt: 158.4)]
        )
        let unseededResult = PdfInkVectorCodec.encodePage(
            page: 3,
            rawStrokes: [],
            geometry: geom,
            initialSeeds: [seed],
            seedComplete: false
        )
        XCTAssertFalse(unseededResult.seedComplete)
        XCTAssertEqual(unseededResult.deletedStrokeIds, [])

        // Backward-compatible decoding when `seedComplete` is omitted defaults to `true`.
        let legacyJSON = #"{"page":1,"widthPt":612,"heightPt":792,"rotationDegrees":0,"truncated":false,"strokes":[],"deletedStrokeIds":["s1"]}"#
        let decodedLegacy = try JSONDecoder().decode(NativePdfInkPageResult.self, from: Data(legacyJSON.utf8))
        XCTAssertTrue(decodedLegacy.seedComplete)
        XCTAssertEqual(decodedLegacy.deletedStrokeIds, ["s1"])
    }
}
