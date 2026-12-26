package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI

class NativeInkPolicyTest {

    @Test
    fun requestValidatorAcceptsValidAndRejectsInvalidInputs() {
        assertTrue(NativeInkRequestValidator.isValidRequestId("ink_abc123_1-xyz.:9"))
        assertFalse(NativeInkRequestValidator.isValidRequestId(""))
        assertFalse(NativeInkRequestValidator.isValidRequestId("has space"))
        assertFalse(NativeInkRequestValidator.isValidRequestId("bad/slash"))
        assertFalse(NativeInkRequestValidator.isValidRequestId("a".repeat(129)))

        assertNull(NativeInkRequestValidator.normalizeTitle(null))
        assertNull(NativeInkRequestValidator.normalizeTitle("   "))
        assertEquals("Daily Notes", NativeInkRequestValidator.normalizeTitle("  Daily Notes  "))
        val titleNewline = assertThrows(BridgeMessageError.InvalidField::class.java) {
            NativeInkRequestValidator.normalizeTitle("Line1\nLine2")
        }
        assertEquals("title", titleNewline.field)
        val titleTooLong = assertThrows(BridgeMessageError.InvalidField::class.java) {
            NativeInkRequestValidator.normalizeTitle("x".repeat(161))
        }
        assertEquals("title", titleTooLong.field)

        assertNull(NativeInkRequestValidator.normalizeScale(null))
        assertEquals(1.0, NativeInkRequestValidator.normalizeScale(0.25)!!, 1e-6)
        assertEquals(2.0, NativeInkRequestValidator.normalizeScale(2.0)!!, 1e-6)
        assertEquals(3.0, NativeInkRequestValidator.normalizeScale(8.0)!!, 1e-6)
        assertEquals(
            "scale",
            assertThrows(BridgeMessageError.InvalidField::class.java) {
                NativeInkRequestValidator.normalizeScale(0.0)
            }.field,
        )
        assertEquals(
            "scale",
            assertThrows(BridgeMessageError.InvalidField::class.java) {
                NativeInkRequestValidator.normalizeScale(-1.0)
            }.field,
        )
        assertEquals(
            "scale",
            assertThrows(BridgeMessageError.InvalidField::class.java) {
                NativeInkRequestValidator.normalizeScale(Double.NaN)
            }.field,
        )

        assertEquals(612.0, NativeInkRequestValidator.normalizeDimension(612.0, "canvasWidthPt")!!, 1e-6)
        assertEquals(
            "canvasWidthPt",
            assertThrows(BridgeMessageError.InvalidField::class.java) {
                NativeInkRequestValidator.normalizeDimension(0.5, "canvasWidthPt")
            }.field,
        )
        assertEquals(
            "canvasHeightPt",
            assertThrows(BridgeMessageError.InvalidField::class.java) {
                NativeInkRequestValidator.normalizeDimension(25_000.0, "canvasHeightPt")
            }.field,
        )
    }

    @Test
    fun exportGeometryComputesPaddedCropRespectsPixelCapAndScaleFallbacks() {
        // Empty or non-finite bounds return null
        assertNull(
            NativeInkExportGeometry.computeExportPlan(
                drawingBounds = NativeInkRect(0.0, 0.0, 0.0, 10.0),
                canvasSize = NativeInkSize(820.0, 1000.0),
            ),
        )
        assertNull(
            NativeInkExportGeometry.computeExportPlan(
                drawingBounds = NativeInkRect(Double.NaN, 0.0, 10.0, 10.0),
                canvasSize = NativeInkSize(820.0, 1000.0),
            ),
        )

        // Tiny dot expands to minimum 64x64 pt edge centered on the stroke
        val dotPlan = NativeInkExportGeometry.computeExportPlan(
            drawingBounds = NativeInkRect(200.0, 300.0, 4.0, 4.0),
            canvasSize = NativeInkSize(820.0, 1000.0),
            requestedScale = null,
            displayScale = 1.0,
        )
        assertNotNull(dotPlan)
        assertEquals(NativeInkRect(170.0, 270.0, 64.0, 64.0), dotPlan!!.cropRect)
        assertEquals(2.0, dotPlan.scale, 1e-6)
        assertEquals(128, dotPlan.widthPx)
        assertEquals(128, dotPlan.heightPx)

        // Stroke near origin clamps padding to 0 without clipping the stroke
        val edgePlan = NativeInkExportGeometry.computeExportPlan(
            drawingBounds = NativeInkRect(2.0, 4.0, 100.0, 80.0),
            canvasSize = NativeInkSize(820.0, 1000.0),
            requestedScale = 2.0,
            displayScale = 2.0,
        )!!
        assertEquals(0.0, edgePlan.cropRect.x, 1e-6)
        assertEquals(0.0, edgePlan.cropRect.y, 1e-6)
        assertTrue(edgePlan.cropRect.maxX >= 102.0)
        assertTrue(edgePlan.cropRect.maxY >= 84.0)

        // Oversized drawing is scaled down to stay within maxPixelDimension (4096)
        val hugePlan = NativeInkExportGeometry.computeExportPlan(
            drawingBounds = NativeInkRect(0.0, 0.0, 4000.0, 2000.0),
            canvasSize = NativeInkSize(4000.0, 2000.0),
            paddingPt = 0.0,
            maxPixelDimension = 4096,
            requestedScale = 3.0,
            displayScale = 3.0,
        )!!
        assertTrue(hugePlan.widthPx <= 4096)
        assertTrue(hugePlan.heightPx <= 4096)
        assertEquals(4096, hugePlan.widthPx)

        // Scale fallback ladder steps down gracefully under PNG byte cap
        assertEquals(listOf(3.0, 1.5, 1.0), NativeInkExportGeometry.buildScaleFallbacks(3.0))
        assertEquals(listOf(1.5, 1.0), NativeInkExportGeometry.buildScaleFallbacks(1.5))
        assertEquals(listOf(1.0), NativeInkExportGeometry.buildScaleFallbacks(1.0))
    }

    @Test
    fun sphericalAndAndroidTiltConversionsMatchW3CPointerEventsSpec() {
        val vertical = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(PI / 2.0, 1.2)
        assertEquals(0.0, vertical.tiltX, 1e-6)
        assertEquals(0.0, vertical.tiltY, 1e-6)

        val plusX = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(PI / 4.0, 0.0)
        assertEquals(45.0, plusX.tiltX, 0.05)
        assertEquals(0.0, plusX.tiltY, 0.05)

        val plusY = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(PI / 4.0, PI / 2.0)
        assertEquals(0.0, plusY.tiltX, 0.05)
        assertEquals(45.0, plusY.tiltY, 0.05)

        val minusX = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(PI / 4.0, PI)
        assertEquals(-45.0, minusX.tiltX, 0.05)
        assertEquals(0.0, minusX.tiltY, 0.05)

        val flat = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(0.0, 0.0)
        assertEquals(90.0, flat.tiltX, 1e-6)
        assertEquals(0.0, flat.tiltY, 1e-6)

        val nan = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(Double.NaN, 0.0)
        assertEquals(0.0, nan.tiltX, 1e-6)
        assertEquals(0.0, nan.tiltY, 1e-6)

        // Jetpack Ink StrokeInput tiltRadians / orientationRadians -> spherical -> W3C tilt
        val unreported = NativeInkNormalizer.jetpackInkTiltOrientationToSpherical(-1.0, -1.0)
        assertEquals(PI / 2.0, unreported.altitudeRad, 1e-6)
        assertEquals(0.0, NativeInkNormalizer.altitudeAzimuthToTiltDegrees(unreported.altitudeRad, unreported.azimuthRad).tiltX, 1e-6)

        val inkRight = NativeInkNormalizer.jetpackInkTiltOrientationToSpherical(PI / 4.0, 0.0)
        val inkRightTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(inkRight.altitudeRad, inkRight.azimuthRad)
        assertEquals(45.0, inkRightTilt.tiltX, 0.05)
        assertEquals(0.0, inkRightTilt.tiltY, 0.05)

        val inkDown = NativeInkNormalizer.jetpackInkTiltOrientationToSpherical(PI / 4.0, PI / 2.0)
        val inkDownTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(inkDown.altitudeRad, inkDown.azimuthRad)
        assertEquals(0.0, inkDownTilt.tiltX, 0.05)
        assertEquals(45.0, inkDownTilt.tiltY, 0.05)

        // Android MotionEvent AXIS_TILT / AXIS_ORIENTATION (0 = -y / top, +pi/2 = +x / right)
        val motionTop = NativeInkNormalizer.androidMotionEventTiltOrientationToSpherical(PI / 4.0, 0.0)
        val motionTopTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(motionTop.altitudeRad, motionTop.azimuthRad)
        assertEquals(0.0, motionTopTilt.tiltX, 0.05)
        assertEquals(-45.0, motionTopTilt.tiltY, 0.05)

        val motionRight = NativeInkNormalizer.androidMotionEventTiltOrientationToSpherical(PI / 4.0, PI / 2.0)
        val motionRightTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(motionRight.altitudeRad, motionRight.azimuthRad)
        assertEquals(45.0, motionRightTilt.tiltX, 0.05)
        assertEquals(0.0, motionRightTilt.tiltY, 0.05)

        val motionBottom = NativeInkNormalizer.androidMotionEventTiltOrientationToSpherical(PI / 4.0, PI)
        val motionBottomTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(motionBottom.altitudeRad, motionBottom.azimuthRad)
        assertEquals(0.0, motionBottomTilt.tiltX, 0.05)
        assertEquals(45.0, motionBottomTilt.tiltY, 0.05)

        val motionLeft = NativeInkNormalizer.androidMotionEventTiltOrientationToSpherical(PI / 4.0, -PI / 2.0)
        val motionLeftTilt = NativeInkNormalizer.altitudeAzimuthToTiltDegrees(motionLeft.altitudeRad, motionLeft.azimuthRad)
        assertEquals(-45.0, motionLeftTilt.tiltX, 0.05)
        assertEquals(0.0, motionLeftTilt.tiltY, 0.05)

        // Pressure helper maps unreported sentinel (-1) to neutral 0.5 and clamps reported values
        assertEquals(0.5, NativeInkNormalizer.normalizeJetpackInkPressure(-1.0, hasPressure = false), 1e-6)
        assertEquals(0.75, NativeInkNormalizer.normalizeJetpackInkPressure(0.75, hasPressure = true), 1e-6)
        assertEquals(2.0, NativeInkNormalizer.normalizeJetpackInkPressure(4.0, hasPressure = true), 1e-6)
    }

    @Test
    fun normalizesColorsInkTypesAndStrokesWithCaps() {
        val accent = NativeInkNormalizer.normalizeHexColor(
            red = 10.0 / 255.0,
            green = 102.0 / 255.0,
            blue = 255.0 / 255.0,
            alpha = 0.75,
        )
        assertEquals("#0a66ff", accent.hex)
        assertEquals(0.75, accent.opacity, 1e-6)

        val fromArgb = NativeInkNormalizer.normalizeArgbColor(0x66FFFF00)
        assertEquals("#ffff00", fromArgb.hex)
        assertEquals(0.4, fromArgb.opacity, 0.01)

        val clamped = NativeInkNormalizer.normalizeHexColor(-0.5, 2.0, Double.NaN, 4.0)
        assertEquals("#00ff00", clamped.hex)
        assertEquals(1.0, clamped.opacity, 1e-6)

        assertEquals("highlighter", NativeInkNormalizer.mapInkType("marker").mappedTool)
        assertEquals("highlighter", NativeInkNormalizer.mapInkType("highlighter").mappedTool)
        assertEquals("pen", NativeInkNormalizer.mapInkType("pressurePen").mappedTool)
        assertEquals("pen", NativeInkNormalizer.mapInkType("").inkType)

        val epochMs = 1_766_563_200_125L
        val raw = listOf(
            NativeInkRawStroke(
                inkType = "pressurePen",
                red = 0.0,
                green = 0.0,
                blue = 0.0,
                alpha = 1.0,
                createdAtEpochMs = epochMs,
                points = listOf(
                    NativeInkRawPoint(100.0, 200.0, 0.5, PI / 2.0, 0.0, 4.0, 1.0, 0.5),
                    NativeInkRawPoint(300.0, 400.0, 3.5, PI / 4.0, 0.0, 6.0, 0.8, 0.55),
                    NativeInkRawPoint(Double.NaN, 10.0, 1.0, 1.0, 0.0, 4.0, 1.0, 0.6),
                ),
            ),
            NativeInkRawStroke(
                inkType = "highlighter",
                red = 1.0,
                green = 1.0,
                blue = 0.0,
                alpha = 0.4,
                createdAtEpochMs = epochMs,
                points = listOf(
                    NativeInkRawPoint(200.0, 200.0, -1.0, 1.0, 0.0, 18.0, 0.4, 0.0),
                ),
            ),
        )

        val result = NativeInkNormalizer.normalize(
            strokes = raw,
            canvasSize = NativeInkSize(400.0, 800.0),
            boundsPt = NativeInkRect(100.0, 200.0, 200.0, 200.0),
        )
        assertFalse(result.vector.truncated)
        assertEquals(3, result.totalPoints)
        assertEquals(2, result.vector.strokes.size)

        val first = result.vector.strokes[0]
        assertEquals("pen", first.mappedTool)
        assertEquals("#000000", first.color)
        assertEquals(5.0, first.baseWidthPt, 1e-6)
        assertTrue(first.createdAt.endsWith("Z"))
        assertTrue(first.createdAt.contains("T"))
        assertEquals(2, first.points.size)
        assertEquals(0.25, first.points[0].x, 1e-6)
        assertEquals(0.25, first.points[0].y, 1e-6)
        assertEquals(0.0, first.points[0].tOffsetMs, 1e-6)
        assertEquals(2.0, first.points[1].pressure, 1e-6)
        assertEquals(45.0, first.points[1].tiltX, 0.05)
        assertEquals(50.0, first.points[1].tOffsetMs, 1e-6)

        val second = result.vector.strokes[1]
        assertEquals("highlighter", second.mappedTool)
        assertEquals("#ffff00", second.color)
        assertEquals(0.4, second.opacity, 1e-6)
        assertEquals(0.0, second.points[0].pressure, 1e-6)

        // Caps trigger truncated = true
        val capped = NativeInkNormalizer.normalize(
            strokes = raw,
            canvasSize = NativeInkSize(400.0, 800.0),
            boundsPt = NativeInkRect(100.0, 200.0, 200.0, 200.0),
            maxStrokes = 1,
            maxPointsPerStroke = 1,
        )
        assertTrue(capped.vector.truncated)
        assertEquals(1, capped.vector.strokes.size)
        assertEquals(1, capped.totalPoints)
    }

    @Test
    fun resultPayloadEncodesSafeJavaScriptJsonWithRequiredVectorMetadata() {
        val vector = NativeInkVectorPayload(
            canvasWidthPt = 820.0,
            canvasHeightPt = 1080.0,
            boundsPt = NativeInkRect(10.0, 20.0, 64.0, 32.0),
            truncated = false,
            strokes = emptyList(),
        )
        val done = NativeInkResultPayload.done(
            requestId = "ink_1",
            pngBase64 = "iVBORw0KGgo=",
            widthPx = 128,
            heightPx = 64,
            scale = 2.0,
            canvasWidthPt = 820.0,
            canvasHeightPt = 1080.0,
            boundsPt = NativeInkRect(10.0, 20.0, 64.0, 32.0),
            strokeCount = 1,
            pointCount = 4,
            exportDurationMs = 6.5,
            background = NativeInkBackground.WHITE,
            createdAt = "2026-12-26T20:00:00.000Z",
            vector = vector,
        )
        val doneJson = done.toSafeJavaScriptJson()
        assertFalse(doneJson.contains("</script>"))
        val parsed = Json.parseToJsonElement(doneJson).jsonObject
        assertEquals("done", parsed["status"]?.jsonPrimitive?.content)
        assertEquals("image/png", parsed["mimeType"]?.jsonPrimitive?.content)
        assertNull(parsed["reason"])
        val vecObj = parsed["vector"]!!.jsonObject
        assertEquals("1", vecObj["version"]?.jsonPrimitive?.content)
        assertEquals("normalized-0-1", vecObj["coordinateSpace"]?.jsonPrimitive?.content)

        val cancelled = NativeInkResultPayload.cancelled("ink_2", NativeInkCancelReason.USER)
        val cancelJson = cancelled.toSafeJavaScriptJson()
        val parsedCancel = Json.parseToJsonElement(cancelJson).jsonObject
        assertEquals("cancelled", parsedCancel["status"]?.jsonPrimitive?.content)
        assertEquals("user", parsedCancel["reason"]?.jsonPrimitive?.content)
        assertNull(parsedCancel["pngBase64"])
    }

    @Test
    fun deviceSupportPalmRejectionAndHistoryPoliciesWorkAsExpected() {
        val phone = DeviceLayoutClassifier.classify(412, 915)
        val tablet = DeviceLayoutClassifier.classify(1280, 800)
        val foldOpen = DeviceLayoutClassifier.classify(
            790,
            820,
            foldingFeature = FoldingFeatureSnapshot(FoldingFeatureState.FLAT, FoldingFeatureOrientation.VERTICAL),
            hasObservedFoldingFeature = true,
        )
        val foldClosed = DeviceLayoutClassifier.classify(412, 900, hasObservedFoldingFeature = true)

        assertFalse(NativeInkDeviceSupportPolicy.supportsNativeInk(phone, hasStylusHardware = false))
        assertTrue(NativeInkDeviceSupportPolicy.supportsNativeInk(phone, hasStylusHardware = true))
        assertTrue(NativeInkDeviceSupportPolicy.supportsNativeInk(tablet, hasStylusHardware = false))
        assertTrue(NativeInkDeviceSupportPolicy.supportsNativeInk(foldOpen, hasStylusHardware = false))
        assertFalse(NativeInkDeviceSupportPolicy.supportsNativeInk(foldClosed, hasStylusHardware = false))
        assertTrue(NativeInkDeviceSupportPolicy.supportsNativeInk(foldClosed, hasStylusHardware = true))

        // Palm rejection & stylus-only enforcement
        assertEquals(
            NativeInkPointerDecision.REJECT_POLICY,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                toolType = NativeInkPointerToolType.FINGER,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.ACCEPT_DRAW,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                toolType = NativeInkPointerToolType.STYLUS,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.ACCEPT_ERASER,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
                toolType = NativeInkPointerToolType.ERASER,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.REJECT_PALM,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.ANY_INPUT,
                toolType = NativeInkPointerToolType.FINGER,
                hasActiveStylusStroke = true,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.REJECT_PALM,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.ANY_INPUT,
                toolType = NativeInkPointerToolType.FINGER,
                recentStylusEventAgeMs = 150L,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.REJECT_PALM,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.ANY_INPUT,
                toolType = NativeInkPointerToolType.FINGER,
                touchMajorDp = 52f,
            ),
        )
        assertEquals(
            NativeInkPointerDecision.ACCEPT_DRAW,
            NativeInkPalmRejectionPolicy.evaluate(
                drawingPolicy = NativeInkDrawingPolicy.ANY_INPUT,
                toolType = NativeInkPointerToolType.FINGER,
                recentStylusEventAgeMs = 900L,
                touchMajorDp = 12f,
            ),
        )

        // In-memory undo/redo stack
        val history = NativeInkHistoryStack<String>(maxSteps = 3)
        assertFalse(history.canUndo)
        assertFalse(history.canRedo)
        history.commit(listOf("s1"))
        history.commit(listOf("s1", "s2"))
        assertTrue(history.canUndo)
        assertEquals(listOf("s1"), history.undo())
        assertTrue(history.canRedo)
        assertEquals(listOf("s1", "s2"), history.redo())
        history.clearAll()
        assertTrue(history.currentItems.isEmpty())
        assertFalse(history.canUndo)
        assertFalse(history.canRedo)
    }
}
