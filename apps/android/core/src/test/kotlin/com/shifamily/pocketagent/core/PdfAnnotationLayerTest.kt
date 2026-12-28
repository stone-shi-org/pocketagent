package com.shifamily.pocketagent.core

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

            override suspend fun loadNotebookManifest(profile: ServerProfile, vaultId: String, notebookPath: String, hostId: String?) = null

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
