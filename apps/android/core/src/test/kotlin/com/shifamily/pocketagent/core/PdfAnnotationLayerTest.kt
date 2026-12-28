package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure-JVM `:core` unit tests for PA-382 (Android Phase 4F: native PDF + Jetpack Ink
 * annotation layer and stylus button/hover gestures):
 * - PDF page-coordinate normalization across rotations, zoom scales, and pan offsets
 * - Stylus hover preview, barrel-button gestures (`BUTTON_STYLUS_PRIMARY`), and palm rejection
 * - Sidecar serialization/deserialization (`.annotations/` v1 & `.ink.md` v2, preserving extras)
 * - Bridge & deep-link validation plus fail-closed App Lock refusal
 * - End-to-end `baseVersion` `409 version_conflict` handling (merge, reload, confirmed overwrite)
 */
class PdfAnnotationLayerTest {

    // ---- 1. PDF Page Coordinate Normalization & Transforms ----

    @Test
    fun coordinateTransformRoundTripsAcrossRotationsZoomAndPan() {
        val rotations = listOf(0, 90, 180, 270)
        val viewport = PdfViewportGeometry(
            viewportWidthPx = 800f,
            viewportHeightPx = 1040f,
            zoomScale = 1.5f,
            panXPx = -120f,
            panYPx = 45f,
        )
        val page = PdfPageMetrics(pageNumber = 1, widthPt = 612.0, heightPt = 792.0)

        for (rot in rotations) {
            val rotatedPage = page.copy(rotationDegrees = rot)
            val normSample = PdfPointNormalized(x = 0.25, y = 0.7)

            val viewPx = PdfPageCoordinateTransform.normalizedToViewPx(
                normX = normSample.x,
                normY = normSample.y,
                viewport = viewport,
                rotationDegrees = rot,
            )
            assertNotNull("Expected viewPx for rotation $rot", viewPx)

            val roundTrippedNorm = PdfPageCoordinateTransform.viewPxToNormalized(
                xPx = viewPx!!.xPx,
                yPx = viewPx.yPx,
                viewport = viewport,
                rotationDegrees = rot,
                clampToUnit = true,
            )
            assertNotNull(roundTrippedNorm)
            assertEquals("X roundtrip at rot=$rot", normSample.x, roundTrippedNorm!!.x, 1e-4)
            assertEquals("Y roundtrip at rot=$rot", normSample.y, roundTrippedNorm.y, 1e-4)

            val pdfPt = PdfPageCoordinateTransform.viewPxToPdfPt(
                xPx = viewPx.xPx,
                yPx = viewPx.yPx,
                viewport = viewport,
                page = rotatedPage,
            )
            assertNotNull(pdfPt)
            assertEquals(normSample.x * 612.0, pdfPt!!.xPt, 0.1)
            assertEquals(normSample.y * 792.0, pdfPt.yPt, 0.1)

            val backToView = PdfPageCoordinateTransform.pdfPtToViewPx(
                xPt = pdfPt.xPt,
                yPt = pdfPt.yPt,
                viewport = viewport,
                page = rotatedPage,
            )
            assertNotNull(backToView)
            assertEquals(viewPx.xPx, backToView!!.xPx, 0.5f)
            assertEquals(viewPx.yPx, backToView.yPx, 0.5f)
        }
    }

    @Test
    fun coordinateTransformClampsBoundsAndHandlesInvalidInputs() {
        val viewport = PdfViewportGeometry(viewportWidthPx = 600f, viewportHeightPx = 800f)
        val clamped = PdfPageCoordinateTransform.viewPxToNormalized(-50f, 1200f, viewport, clampToUnit = true)
        assertEquals(PdfPointNormalized(0.0, 1.0), clamped)

        assertNull(PdfPageCoordinateTransform.viewPxToNormalized(Float.NaN, 10f, viewport))
        assertNull(
            PdfPageCoordinateTransform.viewPxToNormalized(
                10f,
                10f,
                PdfViewportGeometry(0f, 800f),
            ),
        )

        val page = PdfPageMetrics(pageNumber = 1, widthPt = 612.0, heightPt = 792.0)
        val ptWidth = PdfPageCoordinateTransform.widthPxToPdfPt(12f, viewport, page)
        assertTrue(ptWidth > 10.0)
        val pxBack = PdfPageCoordinateTransform.widthPdfPtToPx(ptWidth, viewport, page)
        assertEquals(12f, pxBack, 0.25f)
    }

    // ---- 2. Stylus Hover Preview, Barrel-Button Gestures & Palm Rejection ----

    @Test
    fun stylusHoverPreviewAndBarrelButtonHoldToEraseAndQuickPaletteWork() {
        val ctrl = StylusGestureController(
            initialTool = PdfAnnotationTool.PEN,
            initialDrawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
            initialBarrelMode = StylusBarrelButtonMode.HOLD_ERASER_TAP_PALETTE,
        )

        // Hover enter shows PEN cursor preview
        val enter = ctrl.onHoverEvent(
            action = StylusHoverAction.ENTER,
            pageIndex = 0,
            xPx = 240f,
            yPx = 320f,
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = 0,
            tiltRadians = 0.4f,
            eventTimeMs = 1000L,
            viewportWidthPx = 800f,
            viewportHeightPx = 1000f,
        )
        assertTrue(enter.hoverState.isHovering)
        assertEquals(StylusHoverPreviewMode.PEN, enter.hoverState.previewMode)
        assertEquals(StylusBarrelAction.NONE, enter.barrelAction)
        assertFalse(enter.paletteState.isOpen)

        // Quick barrel-button press + release while hovering opens floating Quick Palette
        val btnDown = ctrl.onHoverEvent(
            action = StylusHoverAction.MOVE,
            pageIndex = 0,
            xPx = 245f,
            yPx = 325f,
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = StylusButtonBits.BUTTON_STYLUS_PRIMARY,
            eventTimeMs = 1100L,
            viewportWidthPx = 800f,
            viewportHeightPx = 1000f,
        )
        assertTrue(btnDown.hoverState.isBarrelButtonPressed)
        assertEquals(StylusHoverPreviewMode.ERASER, btnDown.hoverState.previewMode)

        val btnUp = ctrl.onHoverEvent(
            action = StylusHoverAction.MOVE,
            pageIndex = 0,
            xPx = 246f,
            yPx = 326f,
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = 0,
            eventTimeMs = 1280L,
            viewportWidthPx = 800f,
            viewportHeightPx = 1000f,
        )
        assertEquals(StylusBarrelAction.TOGGLE_QUICK_PALETTE, btnUp.barrelAction)
        assertTrue(btnUp.paletteState.isOpen)
        assertEquals(246f, btnUp.paletteState.anchorXPx, 0.1f)
        assertEquals(326f, btnUp.paletteState.anchorYPx, 0.1f)

        // Second quick tap closes Quick Palette
        ctrl.onHoverEvent(
            action = StylusHoverAction.MOVE,
            pageIndex = 0,
            xPx = 246f,
            yPx = 326f,
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = StylusButtonBits.BUTTON_STYLUS_PRIMARY,
            eventTimeMs = 1400L,
        )
        val closeTap = ctrl.onHoverEvent(
            action = StylusHoverAction.MOVE,
            pageIndex = 0,
            xPx = 246f,
            yPx = 326f,
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = 0,
            eventTimeMs = 1520L,
        )
        assertEquals(StylusBarrelAction.TOGGLE_QUICK_PALETTE, closeTap.barrelAction)
        assertFalse(closeTap.paletteState.isOpen)

        // Hold barrel button while touching -> temporary quick eraser, restored on pen-up!
        val holdDecision = ctrl.onTouchDown(
            toolType = NativeInkPointerToolType.STYLUS,
            buttonState = StylusButtonBits.BUTTON_STYLUS_PRIMARY,
            eventTimeMs = 2000L,
        )
        assertEquals(StylusTouchDecision.ERASE_HELD_BARREL, holdDecision)
        assertTrue(ctrl.isTemporaryBarrelEraserActive)
        assertEquals(PdfAnnotationTool.ERASER, ctrl.effectiveTool)

        val release = ctrl.onTouchUp()
        assertEquals(StylusBarrelAction.END_HOLD_ERASER, release)
        assertFalse(ctrl.isTemporaryBarrelEraserActive)
        assertEquals(PdfAnnotationTool.PEN, ctrl.effectiveTool)

        // Secondary stylus button triggers UNDO_STROKE
        assertEquals(StylusBarrelAction.NONE, ctrl.onStylusKeyEvent(isPrimaryButton = false, isDown = true, eventTimeMs = 2500L))
        assertEquals(StylusBarrelAction.UNDO_STROKE, ctrl.onStylusKeyEvent(isPrimaryButton = false, isDown = false, eventTimeMs = 2550L))

        // TOGGLE_ERASER barrel mode switches cleanly between Highlighter and Eraser
        ctrl.selectTool(PdfAnnotationTool.HIGHLIGHTER)
        ctrl.barrelButtonMode = StylusBarrelButtonMode.TOGGLE_ERASER
        ctrl.onStylusKeyEvent(isPrimaryButton = true, isDown = true, eventTimeMs = 3000L)
        assertEquals(
            StylusBarrelAction.TOGGLE_ERASER_TOOL,
            ctrl.onStylusKeyEvent(isPrimaryButton = true, isDown = false, eventTimeMs = 3150L),
        )
        assertEquals(PdfAnnotationTool.ERASER, ctrl.effectiveTool)
        ctrl.onStylusKeyEvent(isPrimaryButton = true, isDown = true, eventTimeMs = 3300L)
        ctrl.onStylusKeyEvent(isPrimaryButton = true, isDown = false, eventTimeMs = 3400L)
        assertEquals(PdfAnnotationTool.HIGHLIGHTER, ctrl.effectiveTool)
    }

    @Test
    fun stylusControllerEnforcesPalmRejectionFingerScrollAndAppLockRefusal() {
        val ctrl = StylusGestureController(
            initialTool = PdfAnnotationTool.PEN,
            initialDrawingPolicy = NativeInkDrawingPolicy.PENCIL_ONLY,
        )
        // Finger passes through for smooth LazyColumn PDF scrolling when PENCIL_ONLY
        assertEquals(
            StylusTouchDecision.SCROLL_PASSTHROUGH,
            ctrl.onTouchDown(NativeInkPointerToolType.FINGER, buttonState = 0, eventTimeMs = 100L),
        )
        // Stylus draws normally
        assertEquals(
            StylusTouchDecision.DRAW,
            ctrl.onTouchDown(NativeInkPointerToolType.STYLUS, buttonState = 0, eventTimeMs = 200L),
        )
        // Finger landing during active stylus stroke or palm-flagged is rejected as palm
        assertEquals(
            StylusTouchDecision.REJECT_PALM,
            ctrl.onTouchDown(NativeInkPointerToolType.FINGER, buttonState = 0, isPalmFlagged = true, eventTimeMs = 250L),
        )
        ctrl.onTouchUp()

        // In ANY_INPUT mode, finger within 500ms stylus cooldown or with large touchMajorDp is rejected as palm
        ctrl.drawingPolicy = NativeInkDrawingPolicy.ANY_INPUT
        assertEquals(
            StylusTouchDecision.REJECT_PALM,
            ctrl.onTouchDown(NativeInkPointerToolType.FINGER, buttonState = 0, eventTimeMs = 400L),
        )
        assertEquals(
            StylusTouchDecision.REJECT_PALM,
            ctrl.onTouchDown(NativeInkPointerToolType.FINGER, buttonState = 0, touchMajorDp = 50f, eventTimeMs = 1200L),
        )
        assertEquals(
            StylusTouchDecision.DRAW,
            ctrl.onTouchDown(NativeInkPointerToolType.FINGER, buttonState = 0, touchMajorDp = 12f, eventTimeMs = 1250L),
        )
        ctrl.onTouchUp()

        // App Lock immediately clears hover/palette and refuses all touches
        ctrl.openPaletteAt(pageIndex = 0, xPx = 100f, yPx = 100f)
        assertTrue(ctrl.paletteState.isOpen)
        ctrl.setLocked(true)
        assertFalse(ctrl.paletteState.isOpen)
        assertFalse(ctrl.hoverState.isHovering)
        assertEquals(
            StylusTouchDecision.REJECT_LOCKED,
            ctrl.onTouchDown(NativeInkPointerToolType.STYLUS, buttonState = 0, eventTimeMs = 2000L),
        )
    }

    // ---- 3. Sidecar Serialization & Manifest Parsing ----

    @Test
    fun noteSidecarCodecSerializesNullBaseVersionRoundTripsAndEnforcesCaps() {
        val page = PdfPageMetrics(pageNumber = 2, widthPt = 612.0, heightPt = 792.0)
        val stroke = sampleStroke(id = "ji_abc123", normX = 0.25, normY = 0.5, color = "#0A66FF")

        val encoded = PdfAnnotationSidecarCodec.encodeNoteSidecarCreateBody(
            notePath = "papers/attention.md",
            pdfPath = "papers/attention.pdf",
            page = page,
            baseVersion = null,
            strokes = listOf(stroke),
            nowIso = "2026-12-28T19:30:00.000Z",
        )
        assertTrue(encoded is PdfSidecarEncodeResult.Ok)
        val jsonObj = Json.parseToJsonElement((encoded as PdfSidecarEncodeResult.Ok).jsonBody).jsonObject
        assertEquals("papers/attention.md", jsonObj["path"]?.jsonPrimitive?.content)
        assertEquals(JsonNull, jsonObj["baseVersion"])
        assertEquals("ink", jsonObj["kind"]?.jsonPrimitive?.content)
        assertEquals("block", jsonObj["anchorType"]?.jsonPrimitive?.content)
        assertEquals("pdf:papers/attention.pdf#page=2", jsonObj["targetRef"]?.jsonPrimitive?.content)
        val inkData = jsonObj["inkData"]!!.jsonObject
        assertEquals("1", inkData["version"]?.jsonPrimitive?.content)
        assertEquals("prose_overlay", inkData["mode"]?.jsonPrimitive?.content)
        val s0 = inkData["strokes"]!!.jsonArray[0].jsonObject
        assertEquals("ji_abc123", s0["id"]?.jsonPrimitive?.content)
        assertEquals("#0a66ff", s0["color"]?.jsonPrimitive?.content)

        // Decode list response back into per-page PdfPageAnnotationData
        val listJson = """
            {
              "path": "papers/attention.md",
              "version": "abcdef1234567890",
              "state": "ok",
              "annotations": [
                {
                  "id": "01JABCDEF12345678901234567",
                  "kind": "ink",
                  "anchorType": "block",
                  "targetRef": "pdf:papers/attention.pdf#page=2",
                  "createdAt": "2026-12-28T19:30:00.000Z",
                  "updatedAt": "2026-12-28T19:30:00.000Z",
                  "inkData": ${inkData}
                },
                {
                  "id": "01JABCDEF12345678901234568",
                  "kind": "ink",
                  "anchorType": "block",
                  "targetRef": "pdf:papers/attention.pdf#page=3",
                  "deleted": true,
                  "inkData": ${inkData}
                }
              ]
            }
        """.trimIndent()
        val decoded = PdfAnnotationSidecarCodec.decodeNoteSidecarList(listJson, "papers/attention.pdf")
        assertEquals(PdfSidecarState.OK, decoded.state)
        assertEquals("abcdef1234567890", decoded.version)
        assertEquals(1, decoded.pagesByNumber.size)
        val page2 = decoded.pagesByNumber[2]!!
        assertEquals("01JABCDEF12345678901234567", page2.sidecarAnnotationId)
        assertEquals(1, page2.strokes.size)
        assertEquals(0.25, page2.strokes[0].points[0].normX, 1e-5)

        // Missing/unknown state fails closed to INVALID
        val invalid = PdfAnnotationSidecarCodec.decodeNoteSidecarList(
            """{"path":"papers/attention.md","version":"v1","state":"future_v9","annotations":[]}""",
            "papers/attention.pdf",
        )
        assertEquals(PdfSidecarState.INVALID, invalid.state)

        // Exceeding 500-stroke cap returns TooLarge
        val tooMany = List(PdfAnnotationLimits.MAX_SIDECAR_STROKES + 1) { idx ->
            sampleStroke(id = "s_$idx", normX = 0.1, normY = 0.1)
        }
        val capResult = PdfAnnotationSidecarCodec.encodeNoteSidecarCreateBody(
            notePath = "papers/attention.md",
            pdfPath = "papers/attention.pdf",
            page = page,
            baseVersion = null,
            strokes = tooMany,
        )
        assertTrue(capResult is PdfSidecarEncodeResult.TooLarge)
    }

    @Test
    fun inkNotebookPageCodecPreservesStickersAndTextBoxesAcrossRoundTrip() {
        val serverReadJson = """
            {
              "exists": true,
              "path": "papers/paper.ink/page-0001.json",
              "page": 1,
              "version": "1111222233334444",
              "state": "ok",
              "data": {
                "version": 2,
                "page": 1,
                "widthPt": 612,
                "heightPt": 792,
                "strokes": [
                  {
                    "id": "web_stroke_1",
                    "tool": "highlighter",
                    "color": "#facc15",
                    "widthPt": 18,
                    "opacity": 0.4,
                    "createdAt": "2026-12-28T18:00:00.000Z",
                    "updatedAt": "2026-12-28T18:00:00.000Z",
                    "points": [[306, 396, 0.8, 15, -10, 0], [459, 396, 0.85, 14, -9, 16]]
                  }
                ],
                "stickers": [
                  {"id":"stk_1","stickerId":"star","assetPath":"Assets/clipart/star.png","sha256":"${"a".repeat(64)}","xPt":50,"yPt":50,"widthPt":32,"heightPt":32,"rotationDeg":0,"opacity":1,"createdAt":"2026-12-28T18:00:00.000Z","updatedAt":"2026-12-28T18:00:00.000Z"}
                ],
                "textBoxes": [
                  {"id":"tb_1","text":"Key theorem","xPt":100,"yPt":100,"widthPt":160,"heightPt":40,"fontSizePt":14,"color":"#1f2937","createdAt":"2026-12-28T18:00:00.000Z","updatedAt":"2026-12-28T18:00:00.000Z"}
                ],
                "updatedAt": "2026-12-28T18:00:00.000Z"
              }
            }
        """.trimIndent()

        val decoded = PdfAnnotationSidecarCodec.decodeNotebookPageReadResponse(serverReadJson)
        assertEquals(PdfSidecarState.OK, decoded.state)
        assertEquals("1111222233334444", decoded.baseVersion)
        assertEquals(1, decoded.strokes.size)
        assertEquals(PdfInkStrokeTool.HIGHLIGHTER, decoded.strokes[0].tool)
        assertEquals(0.5, decoded.strokes[0].points[0].normX, 1e-4)
        assertEquals(0.5, decoded.strokes[0].points[0].normY, 1e-4)
        assertEquals(15.0, decoded.strokes[0].points[0].tiltX, 0.1)
        assertEquals(-10.0, decoded.strokes[0].points[0].tiltY, 0.1)

        val encoded = PdfAnnotationSidecarCodec.encodeNotebookPageSaveBody(
            notebookPath = "papers/paper.ink.md",
            pageData = decoded,
            baseVersion = decoded.baseVersion,
            nowIso = "2026-12-28T19:00:00.000Z",
        )
        assertTrue(encoded is PdfSidecarEncodeResult.Ok)
        val bodyObj = Json.parseToJsonElement((encoded as PdfSidecarEncodeResult.Ok).jsonBody).jsonObject
        val dataObj = bodyObj["data"]!!.jsonObject
        assertEquals("2", dataObj["version"]?.jsonPrimitive?.content)
        assertEquals(1, dataObj["stickers"]!!.jsonArray.size)
        assertEquals(1, dataObj["textBoxes"]!!.jsonArray.size)
        val pt0 = dataObj["strokes"]!!.jsonArray[0].jsonObject["points"]!!.jsonArray[0].jsonArray
        assertEquals(306.0, pt0[0].jsonPrimitive.content.toDouble(), 0.1)
        assertEquals(396.0, pt0[1].jsonPrimitive.content.toDouble(), 0.1)
    }

    @Test
    fun inkNotebookManifestParserParsesPdfBackgroundAndRejectsTraversal() {
        val md = """
            ---
            pa-ink-notebook: "1.0"
            pa-ink-notebook-min: "1.0"
            background:
              kind: pdf
              file: "attention.pdf"
              pageCount: 15
              defaultSize: [612, 792]
              pageSizes:
                "3": [792, 612]
              hiddenPages: [14, 15]
            ---
            # Attention Is All You Need
        """.trimIndent()
        val parsed = InkNotebookManifestParser.parsePdfManifest(md, "papers/attention.ink.md")
        assertNotNull(parsed)
        assertEquals("papers/attention.pdf", parsed!!.pdfRelPath)
        assertEquals(15, parsed.pageCount)
        assertEquals(612.0 to 792.0, parsed.pageSizePt(1))
        assertEquals(792.0 to 612.0, parsed.pageSizePt(3))
        assertEquals(setOf(14, 15), parsed.hiddenPages)

        val traversalMd = """
            ---
            pa-ink-notebook: "1.0"
            background:
              kind: pdf
              file: "../../.obsidian/secret.pdf"
              pageCount: 1
              defaultSize: [612, 792]
            ---
        """.trimIndent()
        assertNull(InkNotebookManifestParser.parsePdfManifest(traversalMd, "papers/a.ink.md"))
    }

    // ---- 4. Bridge Validation, Deep Link Parsing & App Lock Refusal ----

    @Test
    fun bridgeDecoderAndDeepLinkValidateOpenPdfAnnotatorAndObeyAppLock() {
        val guard = OriginGuard.fromUrlString("https://pa.example.com")!!
        val mainFrame = BridgeFrameContext(sourceOrigin = "https://pa.example.com", isMainFrame = true)
        val subFrame = BridgeFrameContext(sourceOrigin = "https://pa.example.com", isMainFrame = false)

        val validMsg = """{"type":"openPdfAnnotator","requestId":"pdf_1","vaultId":"v1","pdfPath":"papers/a.pdf","notebookPath":"papers/a.ink.md","initialPage":3,"title":"Paper A","drawingPolicy":"pencilOnly"}"""
        val decoded = BridgeMessageDecoder.decode(validMsg, mainFrame, guard)
        assertTrue(decoded is BridgeDecodeResult.Success)
        val msg = (decoded as BridgeDecodeResult.Success).message as BridgeMessage.OpenPdfAnnotator
        assertEquals("pdf_1", msg.request.requestId)
        assertEquals("papers/a.pdf", msg.request.pdfPath)
        assertEquals("papers/a.ink.md", msg.request.notebookPath)
        assertEquals(3, msg.request.initialPage)

        // App Lock strictly denies bridge openPdfAnnotator, defers deep link, and disables all predicates
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(msg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(msg, isLocked = false))
        assertFalse(AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsPdfAnnotatorNetworkActivity(isLocked = true))
        assertFalse(AppLockPolicy.allowsPdfAnnotatorMutation(isLocked = true))
        assertTrue(AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked = false))

        // Rejects subframe, traversal, .obsidian, mutually exclusive notebookPath+notePath, and extra keys
        assertTrue(BridgeMessageDecoder.decode(validMsg, subFrame, guard) is BridgeDecodeResult.Failure)
        assertTrue(
            BridgeMessageDecoder.decode(
                """{"type":"openPdfAnnotator","requestId":"pdf_2","vaultId":"v1","pdfPath":".obsidian/a.pdf"}""",
                mainFrame,
                guard,
            ) is BridgeDecodeResult.Failure,
        )
        assertTrue(
            BridgeMessageDecoder.decode(
                """{"type":"openPdfAnnotator","requestId":"pdf_3","vaultId":"v1","pdfPath":"papers/a.pdf","notebookPath":"papers/a.ink.md","notePath":"papers/a.md"}""",
                mainFrame,
                guard,
            ) is BridgeDecodeResult.Failure,
        )
        assertTrue(
            BridgeMessageDecoder.decode(
                """{"type":"openPdfAnnotator","requestId":"pdf_4","vaultId":"v1","pdfPath":"papers/a.pdf","cookie":"bad"}""",
                mainFrame,
                guard,
            ) is BridgeDecodeResult.Failure,
        )

        // Deep link parsing & App Lock deferral
        val link = PocketAgentDeepLink.parse(
            "pocketagent://pdf-annotate?vault=v1&pdf=papers/a.pdf&note=papers/a.md&page=2&host=h1",
        )
        assertTrue(link is PocketAgentDeepLink.OpenPdfAnnotator)
        val parsedReq = (link as PocketAgentDeepLink.OpenPdfAnnotator).request
        assertEquals("v1", parsedReq.vaultId)
        assertEquals("papers/a.pdf", parsedReq.pdfPath)
        assertEquals("papers/a.md", parsedReq.notePath)
        assertEquals("h1", parsedReq.hostId)
        assertEquals(2, parsedReq.initialPage)
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(link, isLocked = true))
    }

    // ---- 5. BaseVersion 409 Conflict Handling, Merge & App Lock Wipe ----

    @Test
    fun storeHandlesBaseVersion409ConflictMergeReloadAndKeepMineOnNotebookAndSidecar() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val remoteStroke = sampleStroke(id = "remote_s1", normX = 0.8, normY = 0.8, updatedAt = "2026-12-28T19:01:00.000Z")
        val localStroke = sampleStroke(id = "local_s2", normX = 0.2, normY = 0.2, updatedAt = "2026-12-28T19:02:00.000Z")

        var serverVersion = "ver_remote_002"
        var serverStrokes = listOf(remoteStroke)
        val savedRequests = mutableListOf<Pair<String?, List<String>>>()

        val fakeService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "%PDF-1.4\n".toByteArray()

            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "papers/doc.ink.md"

            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, "papers/doc.pdf", 1, 612.0, 792.0)

            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                setOf(1)

            override suspend fun readNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageNumber: Int,
                fallbackWidthPt: Double,
                fallbackHeightPt: Double,
                hostId: String?,
            ): PdfPageAnnotationData = PdfPageAnnotationData(
                pageNumber = pageNumber,
                widthPt = 612.0,
                heightPt = 792.0,
                strokes = serverStrokes,
                baseVersion = serverVersion,
            )

            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                savedRequests.add(baseVersion to pageData.strokes.map { it.id })
                if (baseVersion != serverVersion) {
                    return PdfAnnotationSaveOutcome.VersionConflict(
                        pageNumber = pageData.pageNumber,
                        currentServerVersion = serverVersion,
                        message = "Page 1 changed on another device.",
                    )
                }
                serverVersion = "ver_merged_003"
                serverStrokes = pageData.strokes
                return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, serverVersion)
            }

            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())

            override suspend fun saveNoteSidecarPage(
                profile: ServerProfile,
                vaultId: String,
                notePath: String,
                pdfPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome = PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v_sidecar_1", "01JANN")
        }

        val store = PdfAnnotationStore(service = fakeService, initialLocked = false)
        // Initial load sees version "ver_remote_001" before remote changes to "ver_remote_002"
        serverVersion = "ver_remote_001"
        serverStrokes = emptyList()
        val req = PdfAnnotatorOpenRequest(
            requestId = "req_1",
            vaultId = "v1",
            pdfPath = "papers/doc.pdf",
            notebookPath = "papers/doc.ink.md",
        )
        assertTrue(store.openSession(profile, req, listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(store.addStroke(1, localStroke))
        assertTrue(1 in store.currentState.dirtyPages)

        // Simulate concurrent edit on desktop Chrome advancing serverVersion to ver_remote_002
        serverVersion = "ver_remote_002"
        serverStrokes = listOf(remoteStroke)

        val firstAttempt = store.savePage(profile, 1)
        assertTrue(firstAttempt is PdfAnnotationSaveOutcome.VersionConflict)
        assertNotNull(store.currentState.conflict)
        assertEquals(1, store.currentState.conflict!!.pageNumber)
        assertEquals("ver_remote_002", store.currentState.conflict!!.serverVersion)

        // Merge & Save pulls remote_s1, keeps local_s2, and retries with fresh baseVersion!
        val mergedOutcome = store.resolveConflictMergeAndSave(profile, 1)
        assertTrue(mergedOutcome is PdfAnnotationSaveOutcome.Saved)
        assertNull(store.currentState.conflict)
        assertFalse(1 in store.currentState.dirtyPages)
        assertEquals(setOf("remote_s1", "local_s2"), store.currentState.pages[1]!!.strokes.map { it.id }.toSet())
        assertEquals("ver_merged_003", store.currentState.pages[1]!!.baseVersion)

        // Unconfirmed Keep Mine is refused
        val refusedOverwrite = store.resolveConflictKeepMine(profile, 1, explicitConfirmation = false)
        assertTrue(refusedOverwrite is PdfAnnotationSaveOutcome.Failed)

        // Undo / Redo works on active page
        assertTrue(store.addStroke(1, sampleStroke("s_undo", 0.3, 0.3)))
        assertTrue(store.currentState.canUndoActivePage)
        assertTrue(store.undo(1))
        assertFalse(store.currentState.pages[1]!!.strokes.any { it.id == "s_undo" })
        assertTrue(store.redo(1))
        assertTrue(store.currentState.pages[1]!!.strokes.any { it.id == "s_undo" })

        // App Lock wipes all strokes & refuses mutations and saves immediately
        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertTrue(store.currentState.pages.isEmpty())
        assertNull(store.currentState.target)
        assertFalse(store.addStroke(1, sampleStroke("blocked", 0.5, 0.5)))
        assertEquals(PdfAnnotationSaveOutcome.DeniedWhileLocked, store.savePage(profile, 1))
    }

    @Test
    fun noteSidecarEndToEndRoundTripAnd409ConflictWithHttpTransport() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val calls = mutableListOf<HttpRequest>()
        var sidecarVersion: String? = null
        var storedAnnId: String? = null
        var failNextWithConflict = false

        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                calls.add(request)
                return when {
                    request.method == "GET" && request.url.contains("/annotations?") -> {
                        val annList = if (storedAnnId != null) {
                            """[{"id":"$storedAnnId","kind":"ink","anchorType":"block","targetRef":"pdf:papers/a.pdf#page=1","inkData":{"version":1,"mode":"prose_overlay","refWidth":612,"refHeight":792,"strokes":[{"id":"s_srv","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.1,0.1,0.5]]}]}}]"""
                        } else {
                            "[]"
                        }
                        val verJson = sidecarVersion?.let { "\"$it\"" } ?: "null"
                        HttpResponse(
                            200,
                            """{"path":"papers/a.md","version":$verJson,"state":"ok","annotations":$annList}""".toByteArray(),
                        )
                    }

                    request.method == "POST" && request.url.endsWith("/annotations") -> {
                        val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                        assertEquals(JsonNull, bodyObj["baseVersion"])
                        storedAnnId = "01JNEWANNOTATION0000000001"
                        sidecarVersion = "sha256_sidecar_v1"
                        HttpResponse(
                            201,
                            """{"annotation":{"id":"$storedAnnId"},"version":"$sidecarVersion"}""".toByteArray(),
                        )
                    }

                    request.method == "PATCH" && request.url.contains("/annotations/") -> {
                        if (failNextWithConflict) {
                            failNextWithConflict = false
                            sidecarVersion = "sha256_sidecar_v2"
                            HttpResponse(
                                409,
                                """{"error":{"code":"version_conflict","message":"Sidecar changed.","details":{"currentVersion":"$sidecarVersion"}}}""".toByteArray(),
                            )
                        } else {
                            sidecarVersion = "sha256_sidecar_v3"
                            HttpResponse(
                                200,
                                """{"annotation":{"id":"$storedAnnId"},"version":"$sidecarVersion"}""".toByteArray(),
                            )
                        }
                    }

                    else -> HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                }
            }
        }

        val client = PdfAnnotationClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=testcookie" },
        )
        val store = PdfAnnotationStore(service = client, initialLocked = false)
        val req = PdfAnnotatorOpenRequest(
            requestId = "sidecar_req",
            vaultId = "vault_1",
            pdfPath = "papers/a.pdf",
            notePath = "papers/a.md",
        )
        assertTrue(store.openSession(profile, req, listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(store.addStroke(1, sampleStroke("s_local_1", 0.4, 0.4)))

        // 1st save -> POST with baseVersion = null
        val created = store.savePage(profile, 1)
        assertTrue(created is PdfAnnotationSaveOutcome.Saved)
        assertEquals("sha256_sidecar_v1", store.currentState.sidecarVersion)

        // 2nd save hits 409 version_conflict -> reload server recovers cleanly
        assertTrue(store.addStroke(1, sampleStroke("s_local_2", 0.6, 0.6)))
        failNextWithConflict = true
        val conflict = store.savePage(profile, 1)
        assertTrue(conflict is PdfAnnotationSaveOutcome.VersionConflict)
        assertEquals("sha256_sidecar_v2", store.currentState.conflict?.serverVersion)

        assertTrue(store.resolveConflictReloadServer(profile, 1))
        assertNull(store.currentState.conflict)
        assertEquals("sha256_sidecar_v2", store.currentState.sidecarVersion)
        assertEquals(listOf("s_srv"), store.currentState.pages[1]!!.strokes.map { it.id })
    }

    @Test
    fun clientRefusesCrossOriginRedirectsAndInvalidPdfMagicBytes() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val redirectTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse =
                HttpResponse(302, ByteArray(0), headers = mapOf("Location" to "https://evil.example.net/steal.pdf"))
        }
        val client = PdfAnnotationClient(redirectTransport) { "pocketagent_sid=ok" }
        var caughtRedirect = false
        try {
            client.downloadPdfBytes(profile, "v1", "papers/a.pdf", null)
        } catch (_: NativeNotesError.CrossOriginRedirectRefused) {
            caughtRedirect = true
        }
        assertTrue("Expected cross-origin redirect refusal", caughtRedirect)

        val badPdfTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse =
                HttpResponse(200, "<html>not a pdf</html>".toByteArray())
        }
        val badClient = PdfAnnotationClient(badPdfTransport) { "pocketagent_sid=ok" }
        var caughtBadMagic = false
        try {
            badClient.downloadPdfBytes(profile, "v1", "papers/a.pdf", null)
        } catch (_: NativeNotesError.DecodingError) {
            caughtBadMagic = true
        }
        assertTrue("Expected invalid PDF header rejection", caughtBadMagic)
    }

    // ---- 6. Review Round 1 Regression Tests (Findings 1, 2, 4, 5, 6 + non-blocking) ----

    @Test
    fun strokesDrawnDuringInFlightSaveRemainDirtyAndFlushSerialized() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val firstSaveEntered = CompletableDeferred<Unit>()
        val releaseFirstSave = CompletableDeferred<Unit>()
        val activeInFlight = AtomicInteger(0)
        val maxObservedConcurrency = AtomicInteger(0)
        val sentSnapshots = mutableListOf<Pair<String?, List<String>>>()
        var versionSeq = 0

        val fakeService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "%PDF-1.4\n".toByteArray()

            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "papers/doc.ink.md"

            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, "papers/doc.pdf", 2, 612.0, 792.0)

            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                emptySet<Int>()

            override suspend fun readNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageNumber: Int,
                fallbackWidthPt: Double,
                fallbackHeightPt: Double,
                hostId: String?,
            ) = PdfPageAnnotationData(pageNumber = pageNumber, widthPt = fallbackWidthPt, heightPt = fallbackHeightPt)

            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                val nowActive = activeInFlight.incrementAndGet()
                maxObservedConcurrency.updateAndGet { prev -> maxOf(prev, nowActive) }
                try {
                    sentSnapshots.add(baseVersion to pageData.strokes.map { it.id })
                    if (sentSnapshots.size == 1) {
                        firstSaveEntered.complete(Unit)
                        releaseFirstSave.await()
                    }
                    versionSeq += 1
                    return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v$versionSeq")
                } finally {
                    activeInFlight.decrementAndGet()
                }
            }

            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())

            override suspend fun saveNoteSidecarPage(
                profile: ServerProfile,
                vaultId: String,
                notePath: String,
                pdfPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ) = PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }

        val store = PdfAnnotationStore(service = fakeService, initialLocked = false)
        assertTrue(
            store.openSession(
                profile = profile,
                request = PdfAnnotatorOpenRequest("r1", "v1", "papers/doc.pdf"),
                pageMetrics = listOf(PdfPageMetrics(1, 612.0, 792.0), PdfPageMetrics(2, 612.0, 792.0)),
            ),
        )

        // Draw s1, start saving page 1; while in-flight draw s2 on page 1 AND launch a concurrent save.
        assertTrue(store.addStroke(1, sampleStroke("s1", 0.2, 0.2)))
        val save1 = launch(Dispatchers.Default) { store.savePage(profile, 1) }
        firstSaveEntered.await()

        assertTrue(store.addStroke(1, sampleStroke("s2", 0.6, 0.6)))
        val concurrentSave = launch(Dispatchers.Default) { store.savePage(profile, 1) }
        delay(25L)
        releaseFirstSave.complete(Unit)
        save1.join()

        // Wait for concurrentSave too, then assert both serialization AND that s2 was persisted!
        concurrentSave.join()
        assertEquals("Saves must serialize via mutex", 1, maxObservedConcurrency.get())
        assertEquals(2, sentSnapshots.size)
        assertEquals(null to listOf("s1"), sentSnapshots[0])
        assertEquals("v1" to listOf("s1", "s2"), sentSnapshots[1])
        assertTrue(store.currentState.dirtyPages.isEmpty())

        // Also test single savePage followed by saveAllDirtyPages: page stays dirty until follow-up flush.
        val secondGateEntered = CompletableDeferred<Unit>()
        val releaseSecondGate = CompletableDeferred<Unit>()
        val sent2 = mutableListOf<List<String>>()
        val fake2 = object : PdfAnnotationService by fakeService {
            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                sent2.add(pageData.strokes.map { it.id })
                if (sent2.size == 1) {
                    secondGateEntered.complete(Unit)
                    releaseSecondGate.await()
                }
                return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v_${sent2.size}")
            }
        }
        val store2 = PdfAnnotationStore(service = fake2, initialLocked = false)
        assertTrue(store2.openSession(profile, PdfAnnotatorOpenRequest("r2", "v1", "papers/doc.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(store2.addStroke(1, sampleStroke("a1", 0.1, 0.1)))
        val jobA = launch(Dispatchers.Default) { store2.savePage(profile, 1) }
        secondGateEntered.await()
        assertTrue(store2.addStroke(1, sampleStroke("a2", 0.5, 0.5)))
        releaseSecondGate.complete(Unit)
        jobA.join()
        // Page 1 MUST STILL be dirty because a2 arrived after a1 was sent!
        assertTrue("Page 1 must stay dirty after in-flight mutation", 1 in store2.currentState.dirtyPages)
        assertTrue(store2.saveAllDirtyPages(profile))
        assertTrue(store2.currentState.dirtyPages.isEmpty())
        assertEquals(listOf(listOf("a1"), listOf("a1", "a2")), sent2)
    }

    @Test
    fun autosaveDoesNotCancelInFlightSaveAndExternalCancellationResetsIsSaving() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val page1SaveStarted = CompletableDeferred<Unit>()
        val releasePage1Save = CompletableDeferred<Unit>()
        val page2SaveFinished = CompletableDeferred<Unit>()
        val cancelledCount = AtomicInteger(0)
        val savedPagesOrder = mutableListOf<Int>()

        val fakeService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "%PDF-1.4\n".toByteArray()

            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                "papers/doc.ink.md"

            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, "papers/doc.pdf", 2, 612.0, 792.0)

            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                emptySet<Int>()

            override suspend fun readNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageNumber: Int,
                fallbackWidthPt: Double,
                fallbackHeightPt: Double,
                hostId: String?,
            ) = PdfPageAnnotationData(pageNumber = pageNumber, widthPt = fallbackWidthPt, heightPt = fallbackHeightPt)

            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                try {
                    if (pageData.pageNumber == 1) {
                        page1SaveStarted.complete(Unit)
                        releasePage1Save.await()
                    }
                    savedPagesOrder.add(pageData.pageNumber)
                    if (pageData.pageNumber == 2) {
                        page2SaveFinished.complete(Unit)
                    }
                    return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v_${pageData.pageNumber}")
                } catch (err: kotlinx.coroutines.CancellationException) {
                    cancelledCount.incrementAndGet()
                    throw err
                }
            }

            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())

            override suspend fun saveNoteSidecarPage(
                profile: ServerProfile,
                vaultId: String,
                notePath: String,
                pdfPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ) = PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }

        val testScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = PdfAnnotationStore(service = fakeService, initialLocked = false, autosaveScope = testScope)
            assertTrue(
                store.openSession(
                    profile = profile,
                    request = PdfAnnotatorOpenRequest("r_auto", "v1", "papers/doc.pdf"),
                    pageMetrics = listOf(PdfPageMetrics(1, 612.0, 792.0), PdfPageMetrics(2, 612.0, 792.0)),
                ),
            )

            // Draw on page 1 -> trigger autosave -> wait until page 1 save is in flight
            assertTrue(store.addStroke(1, sampleStroke("p1_s1", 0.2, 0.2)))
            store.scheduleAutosave(profile, debounceMs = 15L)
            page1SaveStarted.await()

            // Draw on page 2 & reschedule autosave while page 1 is still saving
            assertTrue(store.addStroke(2, sampleStroke("p2_s1", 0.4, 0.4)))
            store.scheduleAutosave(profile, debounceMs = 15L)
            delay(40L)

            // Release page 1 -> neither save should have been cancelled and BOTH pages must persist!
            releasePage1Save.complete(Unit)
            page2SaveFinished.await()
            delay(40L)

            assertEquals("In-flight autosave must NOT be cancelled when page 2 changes", 0, cancelledCount.get())
            assertEquals(listOf(1, 2), savedPagesOrder)
            assertFalse("isSaving must be false after autosaves finish", store.currentState.isSaving)
            assertTrue("All dirty pages must be flushed", store.currentState.dirtyPages.isEmpty())

            // Part B: External coroutine cancellation mid-save MUST still reset isSaving in finally!
            val hangStarted = CompletableDeferred<Unit>()
            val hangNever = CompletableDeferred<Unit>()
            val hangingService = object : PdfAnnotationService by fakeService {
                override suspend fun saveNotebookPage(
                    profile: ServerProfile,
                    vaultId: String,
                    notebookPath: String,
                    pageData: PdfPageAnnotationData,
                    baseVersion: String?,
                    hostId: String?,
                ): PdfAnnotationSaveOutcome {
                    hangStarted.complete(Unit)
                    hangNever.await()
                    return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "never")
                }
            }
            val storeCancel = PdfAnnotationStore(service = hangingService, initialLocked = false, autosaveScope = testScope)
            assertTrue(storeCancel.openSession(profile, PdfAnnotatorOpenRequest("r_cancel", "v1", "papers/doc.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
            assertTrue(storeCancel.addStroke(1, sampleStroke("c1", 0.3, 0.3)))

            val extJob = launch(Dispatchers.Default) { storeCancel.savePage(profile, 1) }
            hangStarted.await()
            assertTrue(storeCancel.currentState.isSaving)
            extJob.cancel()
            extJob.join()
            assertFalse("isSaving must reset to false in finally on cancellation", storeCancel.currentState.isSaving)
        } finally {
            testScope.cancel()
        }
    }

    @Test
    fun companionNotebookRefusesUnrelated409DisambiguatesAndValidatesExplicitTargets() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)

        // 1. Server sanitization parity (reserved chars, repeated spaces, >120 chars, Windows reserved names)
        assertEquals("My Long Paper", PdfAnnotatorRequestValidator.sanitizeNotebookBaseName("My:  Long?   Paper*.pdf"))
        assertEquals("CON_", PdfAnnotatorRequestValidator.sanitizeNotebookBaseName("CON.pdf"))
        val longName = "a".repeat(150) + ".pdf"
        assertEquals(120, PdfAnnotatorRequestValidator.sanitizeNotebookBaseName(longName).length)

        // 2. Existing <stem>.ink.md is a PAPER notebook (409 on POST) -> MUST NOT overwrite it;
        //    must pick disambiguated "<stem> (PDF).ink.md" instead!
        val createdNames = mutableListOf<String>()
        val transportPaperCollision = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.method == "GET" && request.url.contains("/note?path=")) {
                    return when {
                        request.url.contains("papers%2Fnotes.ink.md") -> HttpResponse(
                            200,
                            """{"content":"---\nkind: ink-notebook\nbackground:\n  kind: paper\n  template: ruled\n---\n"}""".toByteArray(),
                        )

                        request.url.contains("papers%2Fnotes%20%28PDF%29.ink.md") ||
                            request.url.contains("papers%2Fnotes+%28PDF%29.ink.md") ->
                            HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())

                        else -> HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                    }
                }
                if (request.method == "POST" && request.url.endsWith("/notebooks")) {
                    val body = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                    val name = body["name"]!!.jsonPrimitive.content
                    createdNames.add(name)
                    if (name == "notes") {
                        return HttpResponse(409, """{"error":{"code":"already_exists","message":"Notebook already exists"}}""".toByteArray())
                    }
                    return HttpResponse(
                        201,
                        """{"notebook":{"path":"papers/$name.ink.md"}}""".toByteArray(),
                    )
                }
                return HttpResponse(404, ByteArray(0))
            }
        }
        val client = PdfAnnotationClient(transportPaperCollision) { "pocketagent_sid=ok" }
        val resolved = client.resolveOrCreateCompanionNotebook(profile, "v1", "papers/notes.pdf", null)
        assertEquals("papers/notes (PDF).ink.md", resolved)
        assertEquals(listOf("notes", "notes (PDF)"), createdNames)

        // 3. Existing <stem>.ink.md backed by a DIFFERENT PDF -> must also disambiguate, never clobber!
        val transportDiffPdf = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.method == "GET" && request.url.contains("papers%2Freport.ink.md")) {
                    return HttpResponse(
                        200,
                        """{"content":"---\nbackground:\n  kind: pdf\n  file: other-report.pdf\n  pageCount: 2\n---\n"}""".toByteArray(),
                    )
                }
                if (request.method == "GET") return HttpResponse(404, ByteArray(0))
                if (request.method == "POST" && request.url.endsWith("/notebooks")) {
                    val body = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                    val name = body["name"]!!.jsonPrimitive.content
                    if (name == "report") {
                        return HttpResponse(409, """{"error":{"code":"already_exists"}}""".toByteArray())
                    }
                    return HttpResponse(201, """{"notebook":{"path":"papers/$name.ink.md"}}""".toByteArray())
                }
                return HttpResponse(404, ByteArray(0))
            }
        }
        val clientDiff = PdfAnnotationClient(transportDiffPdf) { "pocketagent_sid=ok" }
        assertEquals(
            "papers/report (PDF).ink.md",
            clientDiff.resolveOrCreateCompanionNotebook(profile, "v1", "papers/report.pdf", null),
        )

        // 4. Explicit notebookPath pointing to an unrelated PDF or paper notebook MUST fail closed in openSession,
        //    while a valid matching manifest succeeds and populates hiddenPages!
        val fakeManifestService = object : PdfAnnotationService {
            var returnedManifest: InkNotebookPdfManifest? = null
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "%PDF-1.4\n".toByteArray()
            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "papers/a.ink.md"
            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = returnedManifest
            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = emptySet<Int>()
            override suspend fun readNotebookPage(profile: ServerProfile, vaultId: String, notebookPath: String, pageNumber: Int, fallbackWidthPt: Double, fallbackHeightPt: Double, hostId: String?) =
                PdfPageAnnotationData(pageNumber = pageNumber, widthPt = fallbackWidthPt, heightPt = fallbackHeightPt)
            override suspend fun saveNotebookPage(profile: ServerProfile, vaultId: String, notebookPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1")
            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())
            override suspend fun saveNoteSidecarPage(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }
        val store = PdfAnnotationStore(service = fakeManifestService, initialLocked = false)
        // Paper notebook (manifest == null)
        fakeManifestService.returnedManifest = null
        assertFalse(
            store.openSession(
                profile,
                PdfAnnotatorOpenRequest("e1", "v1", "papers/a.pdf", notebookPath = "papers/paper.ink.md"),
                listOf(PdfPageMetrics(1, 612.0, 792.0)),
            ),
        )
        assertNull(store.currentState.target)
        assertNotNull(store.currentState.errorMessage)

        // Different PDF in manifest
        fakeManifestService.returnedManifest = InkNotebookPdfManifest("papers/b.ink.md", "papers/other.pdf", 3, 612.0, 792.0)
        assertFalse(
            store.openSession(
                profile,
                PdfAnnotatorOpenRequest("e2", "v1", "papers/a.pdf", notebookPath = "papers/b.ink.md"),
                listOf(PdfPageMetrics(1, 612.0, 792.0)),
            ),
        )
        assertNull(store.currentState.target)

        // Matching PDF manifest with hiddenPages = {2}
        fakeManifestService.returnedManifest = InkNotebookPdfManifest(
            notebookPath = "papers/a.ink.md",
            pdfRelPath = "papers/a.pdf",
            pageCount = 3,
            defaultWidthPt = 612.0,
            defaultHeightPt = 792.0,
            hiddenPages = setOf(2),
        )
        assertTrue(
            store.openSession(
                profile,
                PdfAnnotatorOpenRequest("e3", "v1", "papers/a.pdf", notebookPath = "papers/a.ink.md", initialPage = 2),
                listOf(PdfPageMetrics(1, 612.0, 792.0), PdfPageMetrics(2, 612.0, 792.0), PdfPageMetrics(3, 612.0, 792.0)),
            ),
        )
        assertEquals(setOf(2), store.currentState.hiddenPages)
        assertEquals(1, store.currentState.activePageNumber) // skipped hidden initial page 2 -> page 1
    }

    @Test
    fun storeRegistryIsolatesMultiWindowSessionsAndFansOutSecurityWipes() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val fakeService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "%PDF-1.4\n".toByteArray()
            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) =
                pdfPath.dropLast(4) + ".ink.md"
            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, notebookPath.removeSuffix(".ink.md") + ".pdf", 1, 612.0, 792.0)
            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = emptySet<Int>()
            override suspend fun readNotebookPage(profile: ServerProfile, vaultId: String, notebookPath: String, pageNumber: Int, fallbackWidthPt: Double, fallbackHeightPt: Double, hostId: String?) =
                PdfPageAnnotationData(pageNumber = pageNumber, widthPt = fallbackWidthPt, heightPt = fallbackHeightPt)
            override suspend fun saveNotebookPage(profile: ServerProfile, vaultId: String, notebookPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1")
            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())
            override suspend fun saveNoteSidecarPage(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }

        val registry = PdfAnnotationStoreRegistry(service = fakeService, initialLocked = false)
        val mainStore = registry.acquireStore("main-window")
        val breakoutStore = registry.acquireStore("breakout-window")
        assertEquals(2, registry.activeStoreCount)

        assertTrue(mainStore.openSession(profile, PdfAnnotatorOpenRequest("m1", "v1", "papers/first.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(breakoutStore.openSession(profile, PdfAnnotatorOpenRequest("b1", "v1", "papers/second.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))

        assertTrue(mainStore.addStroke(1, sampleStroke("main_s1", 0.2, 0.2)))
        assertTrue(breakoutStore.addStroke(1, sampleStroke("break_s1", 0.8, 0.8)))

        // Each window preserves its own PDF target and strokes independently!
        assertEquals("papers/first.ink.md", (mainStore.currentState.target as PdfAnnotationPersistenceTarget.InkNotebook).notebookPath)
        assertEquals("papers/second.ink.md", (breakoutStore.currentState.target as PdfAnnotationPersistenceTarget.InkNotebook).notebookPath)
        assertEquals(listOf("main_s1"), mainStore.currentState.pages[1]!!.strokes.map { it.id })
        assertEquals(listOf("break_s1"), breakoutStore.currentState.pages[1]!!.strokes.map { it.id })

        // Releasing breakout window wipes ONLY breakoutStore, leaving mainStore untouched!
        assertTrue(registry.releaseStore("breakout-window"))
        assertEquals(1, registry.activeStoreCount)
        assertNull(breakoutStore.currentState.target)
        assertEquals("papers/first.ink.md", (mainStore.currentState.target as PdfAnnotationPersistenceTarget.InkNotebook).notebookPath)
        assertEquals(listOf("main_s1"), mainStore.currentState.pages[1]!!.strokes.map { it.id })

        // Re-acquire second store and verify App Lock / logout / server switch / delete wipe ALL live stores
        val second = registry.acquireStore("breakout-2")
        assertTrue(second.openSession(profile, PdfAnnotatorOpenRequest("b2", "v1", "papers/second.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        registry.setLocked(true)
        assertTrue(mainStore.currentState.isLocked && mainStore.currentState.pages.isEmpty())
        assertTrue(second.currentState.isLocked && second.currentState.pages.isEmpty())

        registry.setLocked(false)
        assertTrue(mainStore.openSession(profile, PdfAnnotatorOpenRequest("m2", "v1", "papers/first.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(second.openSession(profile, PdfAnnotatorOpenRequest("b3", "v1", "papers/second.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        registry.handleServerSwitched()
        assertNull(mainStore.currentState.target)
        assertNull(second.currentState.target)
    }

    @Test
    fun noteSidecarClearsIdAfterDeleteHandlesRemoteDeletionInMergeAndPreventsEraseResurrection() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val methodLog = mutableListOf<String>()
        var serverVersion: String? = null
        var serverAnnId: String? = null
        var serverStrokesJson = "[]"
        var serverUpdatedAt = "2026-12-28T19:00:00.000Z"
        var force409TopLevelCurrentVersion = false

        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                methodLog.add("${request.method} ${request.url.substringAfter("/api/notes")}")
                return when {
                    request.method == "GET" && request.url.contains("/annotations?") -> {
                        val annList = if (serverAnnId != null) {
                            """[{"id":"$serverAnnId","kind":"ink","anchorType":"block","targetRef":"pdf:papers/a.pdf#page=1","createdAt":"2026-12-28T19:00:00.000Z","updatedAt":"$serverUpdatedAt","inkData":{"version":1,"mode":"prose_overlay","refWidth":612,"refHeight":792,"updatedAt":"$serverUpdatedAt","strokes":$serverStrokesJson}}]"""
                        } else {
                            "[]"
                        }
                        val verJson = serverVersion?.let { "\"$it\"" } ?: "null"
                        HttpResponse(200, """{"path":"papers/a.md","version":$verJson,"state":"ok","annotations":$annList}""".toByteArray())
                    }

                    request.method == "POST" && request.url.endsWith("/annotations") -> {
                        val nextNum = methodLog.count { it.startsWith("POST ") }
                        serverAnnId = "01JANN0000000000000000000$nextNum"
                        serverVersion = "ver_post_$nextNum"
                        val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                        serverStrokesJson = bodyObj["inkData"]!!.jsonObject["strokes"]!!.toString()
                        HttpResponse(201, """{"annotation":{"id":"$serverAnnId"},"version":"$serverVersion"}""".toByteArray())
                    }

                    request.method == "PATCH" && request.url.contains("/annotations/") -> {
                        val targetId = request.url.substringAfter("/annotations/").substringBefore("?")
                        if (force409TopLevelCurrentVersion) {
                            force409TopLevelCurrentVersion = false
                            // Server returns error.currentVersion directly (top-level on error object)
                            return HttpResponse(
                                409,
                                """{"error":{"code":"version_conflict","message":"Changed remotely","currentVersion":"$serverVersion"}}""".toByteArray(),
                            )
                        }
                        if (targetId != serverAnnId) {
                            return HttpResponse(404, """{"error":{"code":"not_found","message":"Annotation was deleted"}}""".toByteArray())
                        }
                        serverVersion = "ver_patch_${methodLog.size}"
                        val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                        serverStrokesJson = bodyObj["inkData"]!!.jsonObject["strokes"]!!.toString()
                        HttpResponse(200, """{"annotation":{"id":"$serverAnnId"},"version":"$serverVersion"}""".toByteArray())
                    }

                    request.method == "DELETE" && request.url.contains("/annotations/") -> {
                        val targetId = request.url.substringAfter("/annotations/").substringBefore("?")
                        if (targetId != serverAnnId) {
                            return HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                        }
                        serverAnnId = null
                        serverStrokesJson = "[]"
                        serverVersion = "ver_del_${methodLog.size}"
                        HttpResponse(200, """{"ok":true,"id":"$targetId","version":"$serverVersion"}""".toByteArray())
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }

        val client = PdfAnnotationClient(transport) { "pocketagent_sid=ok" }
        var clockMs = 1_766_948_400_000L // 2025-12-28T19:00:00Z
        val store = PdfAnnotationStore(service = client, initialLocked = false, nowProvider = { clockMs })
        val req = PdfAnnotatorOpenRequest("sc_del", "vault_1", "papers/a.pdf", notePath = "papers/a.md")

        assertTrue(store.openSession(profile, req, listOf(PdfPageMetrics(1, 612.0, 792.0))))

        // Part A: Create stroke -> POST, Erase all -> DELETE (clears sidecarAnnotationId!), Redraw -> POST (no 404 PATCH!)
        assertTrue(store.addStroke(1, sampleStroke("s1", 0.2, 0.2)))
        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals("01JANN00000000000000000001", store.currentState.pages[1]!!.sidecarAnnotationId)

        assertTrue(store.eraseStrokes(1, setOf("s1")))
        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertNull("sidecarAnnotationId MUST be cleared after DELETE", store.currentState.pages[1]!!.sidecarAnnotationId)

        // Next stroke (or undo!) must POST a brand-new annotation cleanly without hitting 404 on deleted ann_1!
        assertTrue(store.undo(1))
        val reCreated = store.savePage(profile, 1)
        assertTrue("Expected Saved via POST after delete+undo, got $reCreated", reCreated is PdfAnnotationSaveOutcome.Saved)
        assertEquals("01JANN00000000000000000002", store.currentState.pages[1]!!.sidecarAnnotationId)
        assertTrue(methodLog.last().startsWith("POST "))

        // Part B: Remote deletion during 409 Merge & Save AND Keep Mine must NOT PATCH the deleted local ID!
        // Simulate remote deleting ann_2 while local adds s2
        serverAnnId = null
        serverStrokesJson = "[]"
        serverVersion = "ver_remote_deleted"
        force409TopLevelCurrentVersion = true

        assertTrue(store.addStroke(1, sampleStroke("s2", 0.5, 0.5)))
        val conflict1 = store.savePage(profile, 1)
        assertTrue(conflict1 is PdfAnnotationSaveOutcome.VersionConflict)
        assertEquals("ver_remote_deleted", (conflict1 as PdfAnnotationSaveOutcome.VersionConflict).currentServerVersion)

        val mergedAfterRemoteDel = store.resolveConflictMergeAndSave(profile, 1)
        assertTrue("Merge & Save after remote delete must POST cleanly, got $mergedAfterRemoteDel", mergedAfterRemoteDel is PdfAnnotationSaveOutcome.Saved)
        assertEquals("01JANN00000000000000000003", store.currentState.pages[1]!!.sidecarAnnotationId)

        // Same for Keep Mine when remote deleted ann_3:
        serverAnnId = null
        serverStrokesJson = "[]"
        serverVersion = "ver_remote_deleted_2"
        force409TopLevelCurrentVersion = true
        assertTrue(store.addStroke(1, sampleStroke("s3", 0.7, 0.7)))
        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
        val keepMineAfterRemoteDel = store.resolveConflictKeepMine(profile, 1, explicitConfirmation = true)
        assertTrue("Keep Mine after remote delete must POST cleanly, got $keepMineAfterRemoteDel", keepMineAfterRemoteDel is PdfAnnotationSaveOutcome.Saved)
        assertEquals("01JANN00000000000000000004", store.currentState.pages[1]!!.sidecarAnnotationId)

        // Part C: Local erase tombstone wins over newer remote file-level updatedAt in Note Sidecar merge!
        // Currently both local and server have [s1, s2, s3].
        // T=20: Local erases s1
        clockMs = 1_766_948_420_000L
        assertTrue(store.eraseStrokes(1, setOf("s1")))
        // T=30 (NEWER than local erase!): Remote adds s_remote and updates file updatedAt -> all remote strokes stamped T=30!
        serverUpdatedAt = "2026-12-28T20:30:00.000Z"
        serverVersion = "ver_remote_newer_ts"
        serverStrokesJson = """[{"id":"s1","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.2,0.2,0.5]]},{"id":"s2","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.5,0.5,0.5]]},{"id":"s3","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.7,0.7,0.5]]},{"id":"s_remote","tool":"pen","color":"#e02d23","width":3,"opacity":1,"points":[[0.8,0.8,0.5]]}]"""
        force409TopLevelCurrentVersion = true

        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
        val mergeNoResurrect = store.resolveConflictMergeAndSave(profile, 1)
        assertTrue(mergeNoResurrect is PdfAnnotationSaveOutcome.Saved)
        val finalIds = store.currentState.pages[1]!!.strokes.map { it.id }.toSet()
        assertFalse("Locally erased stroke s1 must NOT be resurrected by remote file updatedAt!", "s1" in finalIds)
        assertTrue("Remote stroke s_remote must be preserved", "s_remote" in finalIds)
        assertTrue("Surviving strokes s2, s3 must remain", "s2" in finalIds && "s3" in finalIds)
    }

    // ---- 7. Review Round 2 Regression Tests (Two-page sidecar reconciliation, undo tombstones, 401 default) ----

    @Test
    fun noteSidecarTwoPageConflictReconcilesSiblingPageAcrossMergeReloadKeepMineAndPreventsDuplicatePost() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        val twoPages = listOf(PdfPageMetrics(1, 612.0, 792.0), PdfPageMetrics(2, 612.0, 792.0))

        data class MockSidecarAnn(
            val id: String,
            val targetRef: String,
            var strokeIds: List<String>,
            var updatedAt: String = "2026-12-28T19:00:00.000Z",
        )

        class StatefulTwoPageSidecarServer {
            val annotations = LinkedHashMap<String, MockSidecarAnn>()
            var version: String? = null
            var idSeq = 0
            var verSeq = 0
            val methods = mutableListOf<String>()

            fun seed(vararg items: MockSidecarAnn, ver: String = "sha256_ver_${++verSeq}") {
                annotations.clear()
                for (a in items) annotations[a.id] = a
                version = ver
            }

            fun liveAnnotationsForPage(page: Int): List<MockSidecarAnn> =
                annotations.values.filter { it.targetRef == "pdf:papers/a.pdf#page=$page" }

            fun strokeIdsForPage(page: Int): Set<String> =
                liveAnnotationsForPage(page).flatMap { it.strokeIds }.toSet()

            val transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse {
                    methods.add("${request.method} ${request.url.substringAfter("/api/notes")}")
                    return when {
                        request.method == "GET" && request.url.contains("/annotations?") -> {
                            val listJson = annotations.values.joinToString(",") { ann ->
                                val strokesJson = ann.strokeIds.joinToString(",") { sid ->
                                    """{"id":"$sid","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.3,0.3,0.5]]}"""
                                }
                                """{"id":"${ann.id}","kind":"ink","anchorType":"block","targetRef":"${ann.targetRef}","createdAt":"2026-12-28T19:00:00.000Z","updatedAt":"${ann.updatedAt}","inkData":{"version":1,"mode":"prose_overlay","refWidth":612,"refHeight":792,"updatedAt":"${ann.updatedAt}","strokes":[$strokesJson]}}"""
                            }
                            val verJson = version?.let { "\"$it\"" } ?: "null"
                            HttpResponse(200, """{"path":"papers/a.md","version":$verJson,"state":"ok","annotations":[$listJson]}""".toByteArray())
                        }

                        request.method == "POST" && request.url.endsWith("/annotations") -> {
                            val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                            val reqBase = bodyObj["baseVersion"]?.let { if (it is JsonNull) null else it.jsonPrimitive.content }
                            if (reqBase != version) {
                                return HttpResponse(409, """{"error":{"code":"version_conflict","message":"Stale baseVersion","currentVersion":"$version"}}""".toByteArray())
                            }
                            val targetRef = bodyObj["targetRef"]!!.jsonPrimitive.content
                            val ids = bodyObj["inkData"]!!.jsonObject["strokes"]!!.jsonArray.map {
                                it.jsonObject["id"]!!.jsonPrimitive.content
                            }
                            val newId = "01JPOST${++idSeq}"
                            val nextVer = "sha256_ver_${++verSeq}"
                            annotations[newId] = MockSidecarAnn(newId, targetRef, ids)
                            version = nextVer
                            HttpResponse(201, """{"annotation":{"id":"$newId"},"version":"$nextVer"}""".toByteArray())
                        }

                        request.method == "PATCH" && request.url.contains("/annotations/") -> {
                            val annId = request.url.substringAfter("/annotations/").substringBefore("?")
                            val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                            val reqBase = bodyObj["baseVersion"]?.let { if (it is JsonNull) null else it.jsonPrimitive.content }
                            if (reqBase != version) {
                                return HttpResponse(409, """{"error":{"code":"version_conflict","message":"Stale baseVersion","currentVersion":"$version"}}""".toByteArray())
                            }
                            val existing = annotations[annId]
                                ?: return HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                            existing.strokeIds = bodyObj["inkData"]!!.jsonObject["strokes"]!!.jsonArray.map {
                                it.jsonObject["id"]!!.jsonPrimitive.content
                            }
                            val nextVer = "sha256_ver_${++verSeq}"
                            version = nextVer
                            HttpResponse(200, """{"annotation":{"id":"$annId"},"version":"$nextVer"}""".toByteArray())
                        }

                        request.method == "DELETE" && request.url.contains("/annotations/") -> {
                            val annId = request.url.substringAfter("/annotations/").substringBefore("?")
                            val existing = annotations.remove(annId)
                                ?: return HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                            val nextVer = "sha256_ver_${++verSeq}"
                            version = nextVer
                            HttpResponse(200, """{"ok":true,"id":"${existing.id}","version":"$nextVer"}""".toByteArray())
                        }

                        else -> HttpResponse(404, ByteArray(0))
                    }
                }
            }
        }

        val strategies = listOf("MERGE", "RELOAD", "KEEP_MINE")

        for (strategy in strategies) {
            // --- Scenario A: Clean Page 2 modified remotely before Page 1 conflicts ---
            run {
                val srv = StatefulTwoPageSidecarServer()
                srv.seed(
                    MockSidecarAnn("ann_p1", "pdf:papers/a.pdf#page=1", listOf("orig_p1")),
                    MockSidecarAnn("ann_p2", "pdf:papers/a.pdf#page=2", listOf("orig_p2")),
                    ver = "ver_init",
                )
                val store = PdfAnnotationStore(
                    service = PdfAnnotationClient(srv.transport) { "pocketagent_sid=ok" },
                    initialLocked = false,
                )
                val req = PdfAnnotatorOpenRequest("rA_$strategy", "v1", "papers/a.pdf", notePath = "papers/a.md")
                assertTrue(store.openSession(profile, req, twoPages))

                // Remote device adds remote_p2 on Page 2, advancing shared sidecarVersion!
                srv.annotations["ann_p2"]!!.strokeIds = listOf("orig_p2", "remote_p2")
                srv.version = "ver_remote_p2"

                // Local edits Page 1 and hits 409
                assertTrue(store.addStroke(1, sampleStroke("local_p1", 0.2, 0.2)))
                assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)

                // Resolve Page 1 using the strategy under test
                when (strategy) {
                    "MERGE" -> assertTrue(store.resolveConflictMergeAndSave(profile, 1) is PdfAnnotationSaveOutcome.Saved)
                    "RELOAD" -> assertTrue(store.resolveConflictReloadServer(profile, 1))
                    "KEEP_MINE" -> assertTrue(store.resolveConflictKeepMine(profile, 1, explicitConfirmation = true) is PdfAnnotationSaveOutcome.Saved)
                }

                // Now user draws local_p2 on Page 2 and saves Page 2 -> remote_p2 MUST NOT be lost!
                assertTrue(store.addStroke(2, sampleStroke("local_p2", 0.6, 0.6)))
                val p2Save = store.savePage(profile, 2)
                assertTrue("$strategy Scenario A: page 2 save failed: $p2Save", p2Save is PdfAnnotationSaveOutcome.Saved)
                assertEquals(
                    "$strategy Scenario A: remote_p2 must be preserved on server Page 2",
                    setOf("orig_p2", "remote_p2", "local_p2"),
                    srv.strokeIdsForPage(2),
                )
                assertEquals("$strategy Scenario A: single annotation for page 2", 1, srv.liveAnnotationsForPage(2).size)
            }

            // --- Scenario B: Dirty Page 2 also modified locally before Page 1 conflicts ---
            run {
                val srv = StatefulTwoPageSidecarServer()
                srv.seed(
                    MockSidecarAnn("ann_p1", "pdf:papers/a.pdf#page=1", listOf("orig_p1")),
                    MockSidecarAnn("ann_p2", "pdf:papers/a.pdf#page=2", listOf("orig_p2")),
                    ver = "ver_init",
                )
                val store = PdfAnnotationStore(
                    service = PdfAnnotationClient(srv.transport) { "pocketagent_sid=ok" },
                    initialLocked = false,
                )
                val req = PdfAnnotatorOpenRequest("rB_$strategy", "v1", "papers/a.pdf", notePath = "papers/a.md")
                assertTrue(store.openSession(profile, req, twoPages))

                // Remote device adds remote_p2 to Page 2
                srv.annotations["ann_p2"]!!.strokeIds = listOf("orig_p2", "remote_p2")
                srv.version = "ver_remote_p2"

                // Local edits BOTH Page 1 AND Page 2 before saving Page 1
                assertTrue(store.addStroke(1, sampleStroke("local_p1", 0.2, 0.2)))
                assertTrue(store.addStroke(2, sampleStroke("local_p2_early", 0.7, 0.7)))
                assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)

                when (strategy) {
                    "MERGE" -> assertTrue(store.resolveConflictMergeAndSave(profile, 1) is PdfAnnotationSaveOutcome.Saved)
                    "RELOAD" -> assertTrue(store.resolveConflictReloadServer(profile, 1))
                    "KEEP_MINE" -> assertTrue(store.resolveConflictKeepMine(profile, 1, explicitConfirmation = true) is PdfAnnotationSaveOutcome.Saved)
                }

                // Page 2 must still be dirty and contain merged [orig_p2, remote_p2, local_p2_early]
                assertTrue("$strategy Scenario B: dirty page 2 must stay dirty", 2 in store.currentState.dirtyPages)
                assertTrue(store.savePage(profile, 2) is PdfAnnotationSaveOutcome.Saved)
                assertEquals(
                    "$strategy Scenario B: both remote_p2 and local_p2_early must persist",
                    setOf("orig_p2", "remote_p2", "local_p2_early"),
                    srv.strokeIdsForPage(2),
                )
                assertEquals(1, srv.liveAnnotationsForPage(2).size)
            }

            // --- Scenario C (Duplicate-POST bug): Page 2 starts empty (null ID), remote creates Page 2's first annotation ---
            run {
                val srv = StatefulTwoPageSidecarServer()
                srv.seed(
                    MockSidecarAnn("ann_p1", "pdf:papers/a.pdf#page=1", listOf("orig_p1")),
                    ver = "ver_init",
                )
                val store = PdfAnnotationStore(
                    service = PdfAnnotationClient(srv.transport) { "pocketagent_sid=ok" },
                    initialLocked = false,
                )
                val req = PdfAnnotatorOpenRequest("rC_$strategy", "v1", "papers/a.pdf", notePath = "papers/a.md")
                assertTrue(store.openSession(profile, req, twoPages))
                assertNull("Page 2 initially has no sidecar annotation", store.currentState.pages[2]!!.sidecarAnnotationId)

                // Another device creates Page 2's first annotation on the server
                srv.annotations["ann_p2_remote"] = MockSidecarAnn("ann_p2_remote", "pdf:papers/a.pdf#page=2", listOf("remote_p2"))
                srv.version = "ver_remote_created_p2"

                // Local edits Page 1 -> 409 -> resolve with strategy
                assertTrue(store.addStroke(1, sampleStroke("local_p1", 0.2, 0.2)))
                assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
                when (strategy) {
                    "MERGE" -> assertTrue(store.resolveConflictMergeAndSave(profile, 1) is PdfAnnotationSaveOutcome.Saved)
                    "RELOAD" -> assertTrue(store.resolveConflictReloadServer(profile, 1))
                    "KEEP_MINE" -> assertTrue(store.resolveConflictKeepMine(profile, 1, explicitConfirmation = true) is PdfAnnotationSaveOutcome.Saved)
                }

                // Client Page 2 MUST adopt ann_p2_remote so saving Page 2 PATCHes instead of duplicate-POSTing!
                assertEquals(
                    "$strategy Scenario C: Page 2 must adopt remote annotation ID",
                    "ann_p2_remote",
                    store.currentState.pages[2]!!.sidecarAnnotationId,
                )
                srv.methods.clear()
                assertTrue(store.addStroke(2, sampleStroke("local_p2", 0.5, 0.5)))
                assertTrue(store.savePage(profile, 2) is PdfAnnotationSaveOutcome.Saved)
                assertTrue(
                    "$strategy Scenario C: Page 2 save must PATCH ann_p2_remote, got ${srv.methods}",
                    srv.methods.single().startsWith("PATCH ") && srv.methods.single().contains("ann_p2_remote"),
                )
                assertEquals(
                    "$strategy Scenario C: exactly 1 annotation for Page 2 (zero duplicates)",
                    1,
                    srv.liveAnnotationsForPage(2).size,
                )
                assertEquals(setOf("remote_p2", "local_p2"), srv.strokeIdsForPage(2))
            }
        }
    }

    @Test
    fun undoOfAlreadySavedStrokeRecordsTombstoneAndRegistryWiresDefaultUnauthorized() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)
        var clockMs = 1_766_948_400_000L
        var serverVersion = "v0"
        var serverStrokes = emptyList<PdfVectorStroke>()

        val fakeNotebookService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "%PDF-1.4\n".toByteArray()
            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "papers/u.ink.md"
            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, "papers/u.pdf", 1, 612.0, 792.0)
            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = emptySet<Int>()
            override suspend fun readNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageNumber: Int,
                fallbackWidthPt: Double,
                fallbackHeightPt: Double,
                hostId: String?,
            ) = PdfPageAnnotationData(
                pageNumber = pageNumber,
                widthPt = fallbackWidthPt,
                heightPt = fallbackHeightPt,
                strokes = serverStrokes,
                baseVersion = serverVersion,
            )

            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                if (baseVersion != null && baseVersion != serverVersion) {
                    return PdfAnnotationSaveOutcome.VersionConflict(pageData.pageNumber, serverVersion, "Conflict")
                }
                serverStrokes = pageData.strokes
                serverVersion = "v_${clockMs}"
                return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, serverVersion)
            }

            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())

            override suspend fun saveNoteSidecarPage(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }

        val store = PdfAnnotationStore(service = fakeNotebookService, initialLocked = false, nowProvider = { clockMs })
        assertTrue(store.openSession(profile, PdfAnnotatorOpenRequest("u1", "v1", "papers/u.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))

        // Draw s1 at T=0 and save to server -> s1 is now a persisted stroke
        val s1 = sampleStroke("s1", 0.2, 0.2, updatedAt = "2025-12-28T19:00:00.000Z")
        assertTrue(store.addStroke(1, s1))
        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)

        // Advance clock to T=30s and Undo s1 -> MUST record tombstone for s1!
        clockMs += 30_000L
        assertTrue(store.undo(1))
        assertTrue(store.currentState.pages[1]!!.strokes.isEmpty())
        assertTrue("Undo of already-saved s1 must record tombstone", store.currentState.pages[1]!!.tombstones.any { it.id == "s1" })

        // Simulate remote adding s_remote alongside old s1 (triggering 409)
        val sRemote = sampleStroke("s_remote", 0.7, 0.7, updatedAt = "2025-12-28T19:00:15.000Z")
        serverStrokes = listOf(s1, sRemote)
        serverVersion = "v_remote_concurrent"

        assertTrue(store.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
        val merged = store.resolveConflictMergeAndSave(profile, 1)
        assertTrue(merged is PdfAnnotationSaveOutcome.Saved)
        assertEquals(
            "Undone saved stroke s1 must stay deleted after Merge & Save, preserving s_remote",
            listOf("s_remote"),
            store.currentState.pages[1]!!.strokes.map { it.id },
        )

        // Verify PdfAnnotationStoreRegistry wires defaultOnUnauthorized onto every acquired store!
        val unauthCalls = AtomicInteger(0)
        val unauthService = object : PdfAnnotationService by fakeNotebookService {
            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?): String {
                throw NativeNotesError.Unauthorized
            }
        }
        val registry = PdfAnnotationStoreRegistry(
            service = unauthService,
            initialLocked = false,
            defaultOnUnauthorized = { unauthCalls.incrementAndGet() },
        )
        val breakoutStore = registry.acquireStore("breakout-win")
        assertFalse(breakoutStore.openSession(profile, PdfAnnotatorOpenRequest("u401", "v1", "papers/u.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertEquals("Registry defaultOnUnauthorized must fire on 401 in secondary windows", 1, unauthCalls.get())
    }

    // ---- 8. Review Round 3 Regression Tests (Undo/Redo after Merge & Save rebase) ----

    @Test
    fun undoAndRedoAfterMergeAndSavePreserveRemoteStrokesAcrossConflictedPageDirtySiblingAndInkNotebook() = runBlocking {
        val profile = ServerProfile(id = "srv-1", name = "Lab", urlString = "https://pa.example.com", createdAtEpochMs = 1_700_000_000_000L)

        // ---- Part 1: Note Sidecar mode (conflicted page 1 + dirty sibling page 2) ----
        data class SidecarPageRec(val id: String, val targetRef: String, var strokeIds: List<String>)
        val sidecarAnns = linkedMapOf(
            "ann_1" to SidecarPageRec("ann_1", "pdf:papers/m.pdf#page=1", listOf("orig1")),
            "ann_2" to SidecarPageRec("ann_2", "pdf:papers/m.pdf#page=2", listOf("orig2")),
        )
        var sidecarVer = "sha256_init_0001"
        var verNum = 1

        val sidecarTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse = when {
                request.method == "GET" && request.url.contains("/annotations?") -> {
                    val listJson = sidecarAnns.values.joinToString(",") { ann ->
                        val strokesJson = ann.strokeIds.joinToString(",") { sid ->
                            """{"id":"$sid","tool":"pen","color":"#0b0b0d","width":3,"opacity":1,"points":[[0.3,0.3,0.5]]}"""
                        }
                        """{"id":"${ann.id}","kind":"ink","anchorType":"block","targetRef":"${ann.targetRef}","createdAt":"2026-12-28T19:00:00.000Z","updatedAt":"2026-12-28T19:01:00.000Z","inkData":{"version":1,"mode":"prose_overlay","refWidth":612,"refHeight":792,"updatedAt":"2026-12-28T19:01:00.000Z","strokes":[$strokesJson]}}"""
                    }
                    HttpResponse(200, """{"path":"papers/m.md","version":"$sidecarVer","state":"ok","annotations":[$listJson]}""".toByteArray())
                }

                request.method == "PATCH" && request.url.contains("/annotations/") -> {
                    val annId = request.url.substringAfter("/annotations/").substringBefore("?")
                    val bodyObj = Json.parseToJsonElement(request.body!!.toString(Charsets.UTF_8)).jsonObject
                    val reqBase = bodyObj["baseVersion"]!!.jsonPrimitive.content
                    if (reqBase != sidecarVer) {
                        HttpResponse(409, """{"error":{"code":"version_conflict","message":"Conflict","currentVersion":"$sidecarVer"}}""".toByteArray())
                    } else {
                        val rec = sidecarAnns[annId]!!
                        rec.strokeIds = bodyObj["inkData"]!!.jsonObject["strokes"]!!.jsonArray.map {
                            it.jsonObject["id"]!!.jsonPrimitive.content
                        }
                        sidecarVer = "sha256_ver_000${++verNum}"
                        HttpResponse(200, """{"annotation":{"id":"$annId"},"version":"$sidecarVer"}""".toByteArray())
                    }
                }

                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val scStore = PdfAnnotationStore(
            service = PdfAnnotationClient(sidecarTransport) { "pocketagent_sid=ok" },
            initialLocked = false,
        )
        assertTrue(
            scStore.openSession(
                profile,
                PdfAnnotatorOpenRequest("r3_sc", "v1", "papers/m.pdf", notePath = "papers/m.md"),
                listOf(PdfPageMetrics(1, 612.0, 792.0), PdfPageMetrics(2, 612.0, 792.0)),
            ),
        )

        // Draw locally on BOTH page 1 and page 2 before remote modifies BOTH pages!
        assertTrue(scStore.addStroke(1, sampleStroke("local1", 0.2, 0.2)))
        assertTrue(scStore.addStroke(2, sampleStroke("local2", 0.2, 0.2)))
        assertTrue(scStore.currentState.canUndoActivePage)

        // Remote device adds remote1 to page 1 and remote2 to page 2
        sidecarAnns["ann_1"]!!.strokeIds = listOf("orig1", "remote1")
        sidecarAnns["ann_2"]!!.strokeIds = listOf("orig2", "remote2")
        sidecarVer = "sha256_remote_0002"

        // Save page 1 -> 409 -> Merge & Save
        assertTrue(scStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
        assertTrue(scStore.resolveConflictMergeAndSave(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("orig1", "local1", "remote1"), sidecarAnns["ann_1"]!!.strokeIds.toSet())

        // Conflicted Page 1: history MUST be rebased onto merged state (immediate undo is no-op, remote1 survives!)
        assertFalse("canUndoActivePage must be false immediately after merge rebase", scStore.currentState.canUndoActivePage)
        assertFalse("undo(1) must not revert across merge boundary", scStore.undo(1))
        assertEquals(setOf("orig1", "local1", "remote1"), scStore.currentState.pages[1]!!.strokes.map { it.id }.toSet())

        // Post-merge draw -> Undo -> Save -> Redo -> Save on Page 1: remote1 MUST survive every step on server!
        assertTrue(scStore.addStroke(1, sampleStroke("after1", 0.8, 0.8)))
        assertTrue(scStore.currentState.canUndoActivePage)
        assertTrue(scStore.undo(1))
        assertFalse(scStore.undo(1))
        assertTrue(scStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("orig1", "local1", "remote1"), sidecarAnns["ann_1"]!!.strokeIds.toSet())
        assertTrue(scStore.redo(1))
        assertTrue(scStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("orig1", "local1", "remote1", "after1"), sidecarAnns["ann_1"]!!.strokeIds.toSet())

        // Dirty Sibling Page 2: history MUST ALSO be rebased onto merged [orig2, local2, remote2]!
        scStore.setActivePage(2)
        assertFalse("canUndoActivePage on dirty sibling page 2 must be false after merge rebase", scStore.currentState.canUndoActivePage)
        assertFalse("undo(2) must not revert across sibling merge boundary", scStore.undo(2))
        assertEquals(setOf("orig2", "local2", "remote2"), scStore.currentState.pages[2]!!.strokes.map { it.id }.toSet())

        // Post-merge draw -> Undo -> Save -> Redo -> Save on dirty sibling Page 2: remote2 MUST survive on server!
        assertTrue(scStore.addStroke(2, sampleStroke("after2", 0.7, 0.7)))
        assertTrue(scStore.undo(2))
        assertFalse(scStore.undo(2))
        assertTrue(scStore.savePage(profile, 2) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("orig2", "local2", "remote2"), sidecarAnns["ann_2"]!!.strokeIds.toSet())
        assertTrue(scStore.redo(2))
        assertTrue(scStore.savePage(profile, 2) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("orig2", "local2", "remote2", "after2"), sidecarAnns["ann_2"]!!.strokeIds.toSet())

        // ---- Part 2: Ink Notebook v2 mode ----
        var nbVer = "nb_ver_0001"
        var nbStrokes = listOf(sampleStroke("nb_orig", 0.1, 0.1, updatedAt = "2026-12-28T19:00:00.000Z"))
        var nbSeq = 1

        val nbService = object : PdfAnnotationService {
            override suspend fun downloadPdfBytes(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "%PDF-1.4\n".toByteArray()
            override suspend fun resolveOrCreateCompanionNotebook(profile: ServerProfile, vaultId: String, pdfPath: String, hostId: String?) = "papers/nb.ink.md"
            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) =
                InkNotebookPdfManifest(notebookPath, "papers/nb.pdf", 1, 612.0, 792.0)
            override suspend fun listNotebookWrittenPages(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = setOf(1)
            override suspend fun readNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageNumber: Int,
                fallbackWidthPt: Double,
                fallbackHeightPt: Double,
                hostId: String?,
            ) = PdfPageAnnotationData(
                pageNumber = pageNumber,
                widthPt = fallbackWidthPt,
                heightPt = fallbackHeightPt,
                strokes = nbStrokes,
                baseVersion = nbVer,
            )

            override suspend fun saveNotebookPage(
                profile: ServerProfile,
                vaultId: String,
                notebookPath: String,
                pageData: PdfPageAnnotationData,
                baseVersion: String?,
                hostId: String?,
            ): PdfAnnotationSaveOutcome {
                if (baseVersion != nbVer) {
                    return PdfAnnotationSaveOutcome.VersionConflict(pageData.pageNumber, nbVer, "Conflict")
                }
                nbStrokes = pageData.strokes
                nbVer = "nb_ver_000${++nbSeq}"
                return PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, nbVer)
            }

            override suspend fun listNoteSidecarAnnotations(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, hostId: String?) =
                PdfAnnotationSidecarCodec.DecodedNoteSidecar(notePath, null, PdfSidecarState.OK, null, emptyMap())

            override suspend fun saveNoteSidecarPage(profile: ServerProfile, vaultId: String, notePath: String, pdfPath: String, pageData: PdfPageAnnotationData, baseVersion: String?, hostId: String?) =
                PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, "v1", null)
        }

        val nbStore = PdfAnnotationStore(service = nbService, initialLocked = false)
        assertTrue(nbStore.openSession(profile, PdfAnnotatorOpenRequest("r3_nb", "v1", "papers/nb.pdf"), listOf(PdfPageMetrics(1, 612.0, 792.0))))
        assertTrue(nbStore.addStroke(1, sampleStroke("nb_local", 0.3, 0.3, updatedAt = "2026-12-28T19:01:00.000Z")))

        // Remote adds nb_remote concurrently
        nbStrokes = nbStrokes + sampleStroke("nb_remote", 0.6, 0.6, updatedAt = "2026-12-28T19:02:00.000Z")
        nbVer = "nb_ver_remote"

        assertTrue(nbStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.VersionConflict)
        assertTrue(nbStore.resolveConflictMergeAndSave(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("nb_orig", "nb_local", "nb_remote"), nbStrokes.map { it.id }.toSet())

        // Undo immediately after merge MUST be a no-op (canUndoActivePage == false)
        assertFalse("Ink Notebook canUndoActivePage must be false after merge rebase", nbStore.currentState.canUndoActivePage)
        assertFalse("Ink Notebook undo(1) must not delete nb_remote", nbStore.undo(1))

        // Post-merge draw -> Undo -> Save -> Redo -> Save: nb_remote survives on server!
        assertTrue(nbStore.addStroke(1, sampleStroke("nb_after", 0.85, 0.85, updatedAt = "2026-12-28T19:03:00.000Z")))
        assertTrue(nbStore.undo(1))
        assertFalse(nbStore.undo(1))
        assertTrue(nbStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("nb_orig", "nb_local", "nb_remote"), nbStrokes.map { it.id }.toSet())
        assertTrue(nbStore.redo(1))
        assertTrue(nbStore.savePage(profile, 1) is PdfAnnotationSaveOutcome.Saved)
        assertEquals(setOf("nb_orig", "nb_local", "nb_remote", "nb_after"), nbStrokes.map { it.id }.toSet())
    }

    private fun sampleStroke(
        id: String,
        normX: Double,
        normY: Double,
        color: String = "#0b0b0d",
        updatedAt: String = "2026-12-28T19:00:00.000Z",
    ): PdfVectorStroke = PdfVectorStroke(
        id = id,
        tool = PdfInkStrokeTool.PEN,
        colorHex = color,
        widthPt = 3.0,
        opacity = 1.0,
        createdAt = updatedAt,
        updatedAt = updatedAt,
        points = listOf(
            PdfVectorPoint(normX = normX, normY = normY, pressure = 0.65, tiltX = 12.0, tiltY = -6.0, tOffsetMs = 0.0),
            PdfVectorPoint(normX = (normX + 0.05).coerceAtMost(1.0), normY = normY, pressure = 0.7, tiltX = 12.0, tiltY = -6.0, tOffsetMs = 16.0),
        ),
    )
}
