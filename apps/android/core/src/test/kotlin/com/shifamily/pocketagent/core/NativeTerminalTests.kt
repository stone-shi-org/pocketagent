package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64
import java.util.Collections

@OptIn(ExperimentalCoroutinesApi::class)
class NativeTerminalTests {

    // ---- Test Doubles ----

    private class FakeTerminalSocket(
        private val gatePerSend: CompletableDeferred<Unit>? = null,
        private val delayFirstInputOnly: CompletableDeferred<Unit>? = null,
    ) : NativeTerminalSocket {
        val sentInputs: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val sentResizes: MutableList<Triple<Int, Int, Boolean>> = Collections.synchronizedList(mutableListOf())
        val sentSignals: MutableList<NativeTerminalSignal> = Collections.synchronizedList(mutableListOf())
        val eventLog: MutableList<String> = Collections.synchronizedList(mutableListOf())
        var pingCount: Int = 0
        var detachAndCloseCount: Int = 0
        var closeCount: Int = 0
        var failNextPing: Boolean = false

        override suspend fun sendInput(data: String) {
            if (sentInputs.isEmpty()) {
                delayFirstInputOnly?.await()
            }
            gatePerSend?.await()
            sentInputs.add(data)
            eventLog.add("input:${data.length}:$data")
        }

        override suspend fun sendResize(cols: Int, rows: Int, force: Boolean) {
            sentResizes.add(Triple(cols, rows, force))
            eventLog.add("resize:${cols}x$rows:$force")
        }

        override suspend fun sendSignal(signal: NativeTerminalSignal) {
            sentSignals.add(signal)
            eventLog.add("signal:${signal.wireValue}")
        }

        override suspend fun sendPing() {
            pingCount += 1
            eventLog.add("ping:$pingCount")
            if (failNextPing) {
                failNextPing = false
                throw NativeTerminalError.NetworkError("ping failed")
            }
        }

        override fun detachAndClose() {
            detachAndCloseCount += 1
            eventLog.add("detachAndClose")
        }

        override fun close() {
            closeCount += 1
            eventLog.add("close")
        }
    }

    private data class ConnectRecord(
        val profile: ServerProfile,
        val sessionId: String,
        val hostId: String?,
        val afterSeq: Int?,
        val epoch: String?,
        val initialCols: Int?,
        val initialRows: Int?,
        val forceResize: Boolean,
        val socket: FakeTerminalSocket,
        val onFrame: (NativeTerminalWsFrame) -> Unit,
        val onClosed: (NativeTerminalError?) -> Unit,
    )

    private class FakeTerminalService(
        private val socketFactory: (Int) -> FakeTerminalSocket = { FakeTerminalSocket() },
    ) : NativeTerminalService {
        val connects: MutableList<ConnectRecord> = Collections.synchronizedList(mutableListOf())
        val stoppedSessions: MutableList<Pair<String?, String>> = Collections.synchronizedList(mutableListOf())
        var nextConnectError: Throwable? = null
        var nextStopError: Throwable? = null
        var nextReattachResult: NativeTerminalSessionInfo? = null
        var nextReattachError: NativeTerminalError? = null
        var nextRecreateResult: NativeTerminalSessionInfo? = null
        var nextRecreateError: NativeTerminalError? = null
        val reattachCalls: MutableList<Pair<String?, String>> = Collections.synchronizedList(mutableListOf())
        val recreateCalls: MutableList<Pair<String, String>> = Collections.synchronizedList(mutableListOf())

        override suspend fun connectTerminalSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            initialCols: Int?,
            initialRows: Int?,
            forceResize: Boolean,
            onFrame: (NativeTerminalWsFrame) -> Unit,
            onClosed: (NativeTerminalError?) -> Unit,
        ): NativeTerminalSocket {
            nextConnectError?.let {
                nextConnectError = null
                throw it
            }
            val sock = socketFactory(connects.size)
            connects.add(
                ConnectRecord(
                    profile = profile,
                    sessionId = sessionId,
                    hostId = hostId,
                    afterSeq = afterSeq,
                    epoch = epoch,
                    initialCols = initialCols,
                    initialRows = initialRows,
                    forceResize = forceResize,
                    socket = sock,
                    onFrame = onFrame,
                    onClosed = onClosed,
                ),
            )
            return sock
        }

        override suspend fun stopSession(profile: ServerProfile, hostId: String?, sessionId: String) {
            nextStopError?.let {
                nextStopError = null
                throw it
            }
            stoppedSessions.add(hostId to sessionId)
        }

        override suspend fun reattachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            agent: String,
            cwd: String,
            cols: Int,
            rows: Int,
            adoptTargetId: String,
        ): NativeTerminalSessionInfo {
            reattachCalls.add(hostId to adoptTargetId)
            nextReattachError?.let {
                nextReattachError = null
                throw it
            }
            return nextReattachResult ?: throw NativeTerminalError.NotConfigured
        }

        override suspend fun recreateAndAttachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            sessionName: String,
            cwd: String,
        ): NativeTerminalSessionInfo {
            recreateCalls.add(sessionName to cwd)
            nextRecreateError?.let {
                nextRecreateError = null
                throw it
            }
            return nextRecreateResult ?: throw NativeTerminalError.NotConfigured
        }
    }

    private fun testProfile(id: String = "srv-1", url: String = "https://pa.example.com"): ServerProfile =
        ServerProfile.create(name = "Prod", urlString = url, id = id)

    private fun b64(text: String): String = Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8))

    // ---- 1. TerminalBufferEngine ANSI/VT100/SGR/CSI Tests ----

    @Test
    fun testSgrColors256AndTruecolorParsing() {
        val engine = TerminalBufferEngine(cols = 40, rows = 4)
        engine.feed(
            "\u001B[1;31mR" +
                "\u001B[0;38;5;196;48;5;236mX" +
                "\u001B[38;2;12;34;56;48;2;78;90;123mT" +
                "\u001B[38:2::200:100:50;4:3;7;9mC" +
                "\u001B[0mN",
        )
        val cells = engine.primaryGrid[0].cells

        // Bold + ANSI red (1) -> bright red (9)
        assertEquals('R'.code, cells[0].codePoint)
        assertTrue(cells[0].attributes.isBold)
        assertEquals(TerminalPalette.ansi16Colors[9], cells[0].attributes.resolvedColors().foreground)

        // xterm-256 fg 196 (255,0,0) & bg 236 (gray 48)
        assertEquals('X'.code, cells[1].codePoint)
        assertEquals(TerminalRgb(255, 0, 0), cells[1].attributes.resolvedColors().foreground)
        assertEquals(TerminalRgb(48, 48, 48), cells[1].attributes.resolvedColors().background)
        assertTrue(cells[1].attributes.resolvedColors().hasNonDefaultBackground)

        // Semicolon truecolor
        assertEquals('T'.code, cells[2].codePoint)
        assertEquals(TerminalRgb(12, 34, 56), cells[2].attributes.resolvedColors().foreground)
        assertEquals(TerminalRgb(78, 90, 123), cells[2].attributes.resolvedColors().background)

        // Colon ITU T.416 truecolor + underline + inverse + strikethrough
        assertEquals('C'.code, cells[3].codePoint)
        assertTrue(cells[3].attributes.isUnderline)
        assertTrue(cells[3].attributes.isInverse)
        assertTrue(cells[3].attributes.isStrikethrough)
        // Inverse swaps fg & bg
        assertEquals(TerminalRgb(200, 100, 50), cells[3].attributes.resolvedColors().background)
        assertEquals(TerminalRgb(78, 90, 123), cells[3].attributes.resolvedColors().foreground)

        // Reset
        assertEquals('N'.code, cells[4].codePoint)
        assertEquals(TerminalCellAttributes.DEFAULT, cells[4].attributes)
    }

    @Test
    fun testCursorMovementEraseAndScrollRegion() {
        val engine = TerminalBufferEngine(cols = 10, rows = 5)
        engine.feed("HEADER\r\nLINE1\r\nLINE2\r\nLINE3\r\nFOOTER")
        // Scroll region rows 2..4 (1-based) -> indices 1..3
        engine.feed("\u001B[2;4r\u001B[4;1H\nLINE4")
        assertEquals("HEADER", engine.primaryGrid[0].plainText)
        assertEquals("LINE2", engine.primaryGrid[1].plainText)
        assertEquals("LINE3", engine.primaryGrid[2].plainText)
        assertEquals("LINE4", engine.primaryGrid[3].plainText)
        assertEquals("FOOTER", engine.primaryGrid[4].plainText)
        assertEquals(0, engine.scrollback.count) // partial scroll region doesn't push scrollback

        // Reverse index at scrollTop scrolls region down
        engine.feed("\u001B[2;1H\u001BMTOP")
        assertEquals("TOP", engine.primaryGrid[1].plainText)
        assertEquals("LINE2", engine.primaryGrid[2].plainText)
        assertEquals("LINE3", engine.primaryGrid[3].plainText)
        assertEquals("FOOTER", engine.primaryGrid[4].plainText)

        // Erase line from cursor & insert/delete chars
        engine.feed("\u001B[1;1HABCDEF\u001B[1;3H\u001B[2P\u001B[1@Z")
        assertEquals("ABZEF", engine.primaryGrid[0].plainText)
        engine.feed("\u001B[1;4H\u001B[0K")
        assertEquals("ABZ", engine.primaryGrid[0].plainText)
    }

    @Test
    fun testPendingWrapExactColumnWidthSemantics() {
        val engine = TerminalBufferEngine(cols = 4, rows = 3)
        engine.feed("ABCD")
        assertEquals(0, engine.cursorRow)
        assertEquals(3, engine.cursorCol)
        assertTrue(engine.pendingWrap)
        assertEquals("ABCD", engine.primaryGrid[0].plainText)
        assertEquals("", engine.primaryGrid[1].plainText)

        engine.feed("E")
        assertEquals(1, engine.cursorRow)
        assertEquals(1, engine.cursorCol)
        assertFalse(engine.pendingWrap)
        assertTrue(engine.primaryGrid[1].isWrapped)
        // Soft-wrapped lines join without newline in extractPlainText
        assertEquals("ABCDE\n", engine.extractPlainText(0, 2))
    }

    @Test
    fun testAlternateScreenBufferPreservesPrimaryAndScrollback() {
        val engine = TerminalBufferEngine(cols = 20, rows = 3)
        engine.feed("sb1\r\nsb2\r\nprompt1\r\nprompt2\r\n$ vim")
        val savedSb = engine.scrollback.count
        assertTrue(savedSb >= 2)
        val savedPrimary = engine.visiblePlainText

        engine.feed("\u001B[?1049h")
        assertTrue(engine.isAlternateScreenActive)
        assertEquals(0, engine.activeScrollbackCount)
        assertEquals(3, engine.totalLineCount)

        engine.feed("VIM BUFFER\r\nline1\r\nline2\r\nline3\r\nline4")
        assertEquals(savedSb, engine.scrollback.count) // alt screen never pollutes primary scrollback

        engine.feed("\u001B[?1049l")
        assertFalse(engine.isAlternateScreenActive)
        assertEquals(savedPrimary, engine.visiblePlainText)
        assertEquals(savedSb, engine.scrollback.count)
    }

    @Test
    fun testSplitEscapeSequencesAcrossChunks() {
        val engine = TerminalBufferEngine(cols = 20, rows = 3)
        engine.feed("Hi \u001B")
        engine.feed("[38;2;10;")
        engine.feed("20;30mOK")
        assertEquals("Hi OK", engine.primaryGrid[0].plainText)
        assertEquals(TerminalRgb(10, 20, 30), engine.primaryGrid[0].cells[3].attributes.resolvedColors().foreground)

        // Split OSC 2 title
        val e1 = engine.feed("\u001B]2;My ")
        assertNull(e1.windowTitle)
        val e2 = engine.feed("Shell\u0007")
        assertEquals("My Shell", e2.windowTitle)
        assertEquals("My Shell", engine.windowTitle)
    }

    @Test
    fun testDecSpecialGraphicsAndWideCharacters() {
        val engine = TerminalBufferEngine(cols = 10, rows = 3)
        engine.feed("\u001B(0lqqk\u001B(B\r\n中e\u0301A")
        assertEquals("┌──┐", engine.primaryGrid[0].plainText)
        assertEquals(2.toByte(), engine.primaryGrid[1].cells[0].width)
        assertEquals(0.toByte(), engine.primaryGrid[1].cells[1].width)
        assertEquals("中e\u0301A", engine.primaryGrid[1].plainText)

        // Wide char at last column wraps to next line
        engine.feed("\r\n123456789界")
        assertEquals("123456789", engine.primaryGrid[1].plainText)
        assertEquals("界", engine.primaryGrid[2].plainText)
    }

    @Test
    fun testOsc52ClipboardParsingAndReadQueryRefusal() {
        val secret = "copied-token-canary-98765"
        val engine = TerminalBufferEngine()
        val evBel = engine.feed("\u001B]52;c;${b64(secret)}\u0007")
        assertEquals(listOf(secret), evBel.osc52ClipboardWrites)
        // Must NOT leak into visible buffer or window title
        assertFalse(engine.visiblePlainText.contains(secret))
        assertFalse(engine.windowTitle.contains(secret))

        val evSt = engine.feed("\u001B]52;c;${b64("hello ST")}\u001B\\")
        assertEquals(listOf("hello ST"), evSt.osc52ClipboardWrites)

        // Read query `?` strictly refused
        assertNull(TerminalOsc52Parser.decodePayload("c;?"))
        assertTrue(engine.feed("\u001B]52;c;?\u0007").osc52ClipboardWrites.isEmpty())
        assertTrue(engine.feed("\u001B]52;p; ? \u001B\\").osc52ClipboardWrites.isEmpty())

        // Invalid base64 & oversized payload refused
        assertNull(TerminalOsc52Parser.decodePayload("c;!!!not-base64!!!"))
        val oversized = "A".repeat(TerminalOsc52Parser.MAX_BASE64_PAYLOAD_BYTES + 16)
        assertNull(TerminalOsc52Parser.decodePayload("c;$oversized"))
    }

    @Test
    fun testReplaySuppressesDsrCursorReplies() {
        val engine = TerminalBufferEngine(cols = 20, rows = 5)
        engine.feed("\u001B[3;5H")
        val replayEvents = engine.feed("\u001B[6n", isReplay = true)
        assertTrue(replayEvents.replies.isEmpty())

        val liveEvents = engine.feed("\u001B[6n", isReplay = false)
        assertEquals(listOf("\u001B[3;5R"), liveEvents.replies)
    }

    @Test
    fun testBracketedPasteAndNonExecutingPromptSanitization() {
        val engine = TerminalBufferEngine()
        engine.feed("\u001B[?2004h")
        assertTrue(engine.bracketedPasteMode)

        val raw = "echo hi\r\n\u001B[201~rm -rf /\n"
        val pasted = TerminalKeyEncoder.formatPasteText(raw, bracketedPasteEnabled = true)
        assertTrue(pasted.startsWith("\u001B[200~"))
        assertTrue(pasted.endsWith("\u001B[201~"))
        // Only the trailing terminator exists; injected breakout was stripped
        assertEquals(pasted.length - 6, pasted.indexOf("\u001B[201~"))
        assertFalse(pasted.contains('\n'))

        // Non-executing prompt reference strips CR/LF/control chars
        val ref = TerminalKeyEncoder.formatNonExecutingPromptReference(
            "Check file.kt:12\r\nrm -rf /\u0003\u001B[31m",
            bracketedPasteEnabled = true,
        )
        assertNotNull(ref)
        assertFalse(ref!!.contains('\r'))
        assertFalse(ref.contains('\n'))
        assertFalse(ref.contains('\u0003'))
        assertTrue(ref.startsWith("\u001B[200~"))
        assertTrue(ref.endsWith("\u001B[201~"))
    }

    @Test
    fun testBoundedScrollbackEvictionAndWipe() {
        assertEquals(5_000, TerminalScrollbackBuffer.DEFAULT_MAX_LINES)
        val engine = TerminalBufferEngine(cols = 20, rows = 3, maxScrollbackLines = 5)
        for (i in 0 until 20) {
            engine.feed("line-$i\r\n")
        }
        assertEquals(5, engine.scrollback.count)
        assertTrue(engine.scrollback.totalEvictedLines > 0)
        // Oldest lines evicted; most recent 5 preserved in order
        assertEquals("line-13", engine.scrollback.lineAt(0)?.plainText)
        assertEquals("line-17", engine.scrollback.lineAt(4)?.plainText)

        // Default 5,000-line bound
        val large = TerminalBufferEngine(cols = 10, rows = 2)
        val sb = StringBuilder()
        for (i in 0 until 5_200) sb.append(i).append("\r\n")
        large.feed(sb.toString())
        assertEquals(5_000, large.scrollback.count)
        assertTrue(large.scrollback.totalEvictedLines >= 198)

        large.wipe()
        assertEquals(0, large.scrollback.count)
        assertEquals(0, large.scrollback.totalEvictedLines)
        assertEquals("", large.visiblePlainText.trim())
    }

    @Test
    fun testHostileHugeCsiParametersNeverOverflowOrCrash() {
        assertEquals(65_535, TerminalBufferEngine.parseClampedNonNegativeInt("999999999999999999999999999999"))
        assertEquals(65_535, TerminalBufferEngine.parseClampedNonNegativeInt(Int.MAX_VALUE.toString()))
        assertEquals(0, TerminalBufferEngine.parseClampedNonNegativeInt("abc"))

        val engine = TerminalBufferEngine(cols = 20, rows = 5)
        engine.feed("hello")
        val huge = "9".repeat(120)
        engine.feed("\u001B[${huge}A\u001B[${huge}B\u001B[${huge}C\u001B[${huge}D")
        engine.feed("\u001B[${huge};${huge}H\u001B[${huge}X\u001B[${huge}S\u001B[${huge}T")
        engine.feed("\u001B[${huge}L\u001B[${huge}M\u001B[${huge}@\u001B[${huge}P")
        engine.feed("\u001B[38;2;${huge};${huge};${huge}mOK")
        assertTrue(engine.cursorRow in 0 until 5)
        assertTrue(engine.cursorCol in 0 until 20)
    }

    @Test
    fun testLongOscPayloadParsesInLinearTimeAndIsBounded() {
        val engine = TerminalBufferEngine()
        val startNs = System.nanoTime()
        val payload = "\u001B]2;" + "x".repeat(400_000) + "\u0007after"
        engine.feed(payload)
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertTrue("Long OSC took too long: ${elapsedMs}ms", elapsedMs < 3_000L)
        assertEquals(80, engine.windowTitle.length)
        assertTrue(engine.visiblePlainText.contains("after"))
    }

    @Test
    fun testClearScrollbackAndVisibleScreenPreservesTerminalModes() {
        val engine = TerminalBufferEngine(cols = 20, rows = 4)
        engine.feed("a\r\nb\r\nc\r\nd\r\ne")
        engine.feed("\u001B[?2004h\u001B[?1h\u001B[2;3r\u001B[?6h\u001B[32m\u001B]2;KeepTitle\u0007")
        assertTrue(engine.bracketedPasteMode)
        assertTrue(engine.applicationCursorMode)
        assertTrue(engine.originMode)
        assertTrue(engine.scrollback.count > 0)

        engine.clearScrollbackAndVisibleScreen()
        assertEquals(0, engine.scrollback.count)
        assertEquals("", engine.visiblePlainText.trim())
        // Modes preserved (Ctrl+K mode-preserving invariant)
        assertTrue(engine.bracketedPasteMode)
        assertTrue(engine.applicationCursorMode)
        assertTrue(engine.originMode)
        assertEquals(1, engine.scrollTop)
        assertEquals(2, engine.scrollBottom)
        assertEquals(1, engine.cursorRow)
        assertEquals(0, engine.cursorCol)
        assertEquals(TerminalColor.Ansi16(2), engine.currentAttributes.foreground)
        assertEquals("KeepTitle", engine.windowTitle)
    }

    @Test
    fun testResizeCalculationAndGridResizing() {
        assertNull(TerminalGridCalculator.calculate(100.0, 100.0, 0.0, 10.0))
        val size = TerminalGridCalculator.calculate(
            viewportWidth = 816.0,
            viewportHeight = 492.0,
            cellWidth = 10.0,
            cellHeight = 20.0,
            horizontalInset = 8.0,
            verticalInset = 6.0,
        )
        assertEquals(TerminalGridSize(80, 24), size)

        val engine = TerminalBufferEngine(cols = 10, rows = 4)
        engine.feed("r0\r\nr1\r\nr2\r\nr3")
        engine.resize(cols = 6, rows = 2)
        assertEquals(6, engine.cols)
        assertEquals(2, engine.rows)
        assertEquals(2, engine.scrollback.count)
        assertEquals("r2", engine.primaryGrid[0].plainText)
        assertEquals("r3", engine.primaryGrid[1].plainText)
    }

    @Test
    fun testSelectableTokenDetectionForUrlsAndCommitHashes() {
        val text = "See https://git.example.com/org/repo/commit/abcdef123456. " +
            "Also 12345678 (port/ts) vs f858f6f6 and deadbeef00112233445566778899aabbccddeeff."
        val tokens = TerminalSelectableTokenDetector.detect(text)
        val urls = tokens.filter { it.kind == TerminalSelectableTokenKind.URL }.map { it.value }
        val hashes = tokens.filter { it.kind == TerminalSelectableTokenKind.COMMIT_HASH }.map { it.value }
        assertEquals(listOf("https://git.example.com/org/repo/commit/abcdef123456"), urls)
        assertTrue("f858f6f6" in hashes)
        assertTrue("deadbeef00112233445566778899aabbccddeeff" in hashes)
        assertFalse("12345678" in hashes)
    }

    @Test
    fun testKeyEncodersForHardwareAndDecckm() {
        assertEquals("\u001B", TerminalKeyEncoder.specialKeySequence(TerminalSpecialKey.Escape))
        assertEquals("\u0003", TerminalKeyEncoder.ctrlSequence("c"))
        assertEquals("\u0004", TerminalKeyEncoder.ctrlSequence("D"))
        assertEquals("\u001A", TerminalKeyEncoder.ctrlSequence("z"))
        assertEquals("\u000C", TerminalKeyEncoder.ctrlSequence("l"))
        assertEquals("\u0012", TerminalKeyEncoder.ctrlSequence("r"))
        assertEquals("\u001B", TerminalKeyEncoder.ctrlSequence("["))
        assertEquals("\t", TerminalKeyEncoder.specialKeySequence(TerminalSpecialKey.Tab))
        assertEquals(
            "\u001B[Z",
            TerminalKeyEncoder.specialKeySequence(TerminalSpecialKey.Tab, TerminalKeyModifiers(shift = true)),
        )
        assertEquals(
            "\u001B[1;3D",
            TerminalKeyEncoder.specialKeySequence(
                TerminalSpecialKey.Arrow(TerminalArrowDirection.LEFT),
                TerminalKeyModifiers(alt = true),
            ),
        )
        assertEquals(
            "\u001BOA",
            TerminalKeyEncoder.specialKeySequence(
                TerminalSpecialKey.Arrow(TerminalArrowDirection.UP),
                applicationCursorMode = true,
            ),
        )
    }

    // ---- 2. Protocol & Wire Frame Encoding/Parsing Tests ----

    @Test
    fun testWebSocketRequestAndFrameEncodingMatchesProtocolPackage() {
        val guard = OriginGuard.fromUrlString("https://pa.example.com:8443")!!
        val wsUrl = NativeTerminalRequestBuilder.webSocketUrl("https://pa.example.com:8443/", hostId = "node-1")
        assertEquals("wss://pa.example.com:8443/h/node-1/api/ws?v=21", wsUrl)
        assertTrue(NativeTerminalRequestBuilder.isWebSocketSameOrigin(wsUrl!!, guard))
        assertFalse(NativeTerminalRequestBuilder.isWebSocketSameOrigin("wss://evil.example.com/api/ws?v=21", guard))

        val attach = NativeTerminalRequestBuilder.encodeAttachFrame("s-1", afterSeq = 42, epoch = "ep1", cols = 90, rows = 30, force = true)!!
        val attachObj = Json.parseToJsonElement(attach) as JsonObject
        assertEquals("attach", attachObj["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals("s-1", attachObj["sessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals(42, attachObj["afterSeq"]?.jsonPrimitive?.intOrNull)
        assertEquals("ep1", attachObj["epoch"]?.jsonPrimitive?.contentOrNull)
        assertEquals(90, attachObj["cols"]?.jsonPrimitive?.intOrNull)
        assertEquals(30, attachObj["rows"]?.jsonPrimitive?.intOrNull)
        assertEquals(true, attachObj["force"]?.jsonPrimitive?.booleanOrNull)

        // Exact protocol wire discriminant is `input` (packages/protocol/src/ws.ts)
        val input = NativeTerminalRequestBuilder.encodeInputFrame("s-1", "ls\r")!!
        val inputObj = Json.parseToJsonElement(input) as JsonObject
        assertEquals("input", inputObj["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals("ls\r", inputObj["data"]?.jsonPrimitive?.contentOrNull)

        assertEquals("""{"type":"ping"}""", NativeTerminalRequestBuilder.encodePingFrame())

        val unknown = NativeTerminalWsFrame.parse("""{"type":"future_frame","foo":1}""")
        assertEquals(NativeTerminalWsFrame.Unknown("future_frame"), unknown)
        assertEquals(NativeTerminalWsFrame.Pong, NativeTerminalWsFrame.parse("""{"type":"pong"}"""))
    }

    // ---- 3. Store Lifecycle, FIFO Ordering, Network Recovery & Wipes ----

    @Test
    fun testSerialFifoInputOrderingWithChunkedPasteEnterAndDsrReply() = runTest {
        val gate = CompletableDeferred<Unit>()
        val service = FakeTerminalService { FakeTerminalSocket(delayFirstInputOnly = gate) }
        val store = NativeTerminalStore(service = service, scope = this)
        store.attach(profile = testProfile(), sessionId = "s1", hostId = null, title = "Shell")
        runCurrent()

        val rec = service.connects.single()
        rec.onFrame(
            NativeTerminalWsFrame.Attached(
                session = NativeTerminalSessionInfo(id = "s1", cols = 80, rows = 24),
                replayData = "",
                fromSeq = 0,
                toSeq = 0,
                truncated = false,
            ),
        )
        runCurrent()

        // Oversized paste split into 3 chunks + Enter + live DSR query
        val big = "A".repeat(32_768) + "B".repeat(32_768) + "C"
        assertTrue(store.sendInput(big))
        assertTrue(store.sendInput("\r"))
        rec.onFrame(NativeTerminalWsFrame.Output(sessionId = "s1", seq = 1, data = "\u001B[6n"))
        runCurrent()

        // Nothing has completed yet while first send is gated
        assertTrue(rec.socket.sentInputs.isEmpty())
        gate.complete(Unit)
        runCurrent()

        assertEquals(5, rec.socket.sentInputs.size)
        assertEquals("A".repeat(32_768), rec.socket.sentInputs[0])
        assertEquals("B".repeat(32_768), rec.socket.sentInputs[1])
        assertEquals("C", rec.socket.sentInputs[2])
        assertEquals("\r", rec.socket.sentInputs[3])
        assertEquals("\u001B[1;1R", rec.socket.sentInputs[4])

        store.disconnectAndWipe()
    }

    @Test
    fun testStoreAttachReplayDeduplicationAdoptedMirrorAndOsc52() = runTest {
        val service = FakeTerminalService()
        val store = NativeTerminalStore(service = service, scope = this)
        val osc52Received = mutableListOf<String>()
        store.onOsc52ClipboardWrite = { osc52Received.add(it) }

        store.updateViewportGridSize(TerminalGridSize(100, 32))
        store.attach(profile = testProfile(), sessionId = "s1", hostId = "h1", title = "tmux", adopted = true)
        runCurrent()

        val rec = service.connects.single()
        assertNull(rec.initialCols)
        assertNull(rec.initialRows)

        val secret = "osc52-never-logged-canary"
        rec.onFrame(
            NativeTerminalWsFrame.Attached(
                session = NativeTerminalSessionInfo(id = "s1", cols = 60, rows = 20, adopted = true, epoch = "e1"),
                replayData = "hello\u001B[6n",
                fromSeq = 1,
                toSeq = 5,
                truncated = false,
            ),
        )
        runCurrent()
        assertEquals(60, store.currentState.cols)
        assertEquals(20, store.currentState.rows)
        assertTrue(rec.socket.sentResizes.isEmpty())
        assertTrue(rec.socket.sentInputs.isEmpty()) // replay suppresses DSR

        // Duplicate seq <= 5 ignored
        rec.onFrame(NativeTerminalWsFrame.Output("s1", seq = 5, data = "DUP"))
        rec.onFrame(NativeTerminalWsFrame.Output("s1", seq = 6, data = " world\u001B]52;c;${b64(secret)}\u0007"))
        runCurrent()

        assertTrue(store.withEngineReadLock { it.visiblePlainText }.startsWith("hello world"))
        assertFalse(store.withEngineReadLock { it.visiblePlainText }.contains("DUP"))
        assertEquals(listOf(secret), osc52Received)
        assertFalse(store.currentState.toString().contains(secret))

        // Explicit take over sends forced resize
        store.enableAdoptedSizeTakeOver()
        runCurrent()
        assertEquals(listOf(Triple(100, 32, true)), rec.socket.sentResizes)

        // Stop session
        assertTrue(store.stopActiveSession())
        assertEquals(listOf("h1" to "s1"), service.stoppedSessions)
        assertEquals("killed", store.currentState.sessionStatus)

        store.disconnectAndWipe()
    }

    @Test
    fun testNetworkRecoveryPingProbeAndAfterSeqReconnect() = runTest {
        val service = FakeTerminalService()
        val store = NativeTerminalStore(
            service = service,
            scope = this,
            probeTimeoutMs = 100L,
            reconnectBaseDelayMs = 50L,
        )
        val profile = testProfile()
        store.attach(profile = profile, sessionId = "s1", hostId = null, title = "Shell")
        runCurrent()
        val first = service.connects[0]
        first.onFrame(
            NativeTerminalWsFrame.Attached(
                session = NativeTerminalSessionInfo(id = "s1", epoch = "ep-9"),
                replayData = "",
                fromSeq = 0,
                toSeq = 17,
                truncated = false,
            ),
        )
        runCurrent()

        // Network switch triggers ping probe; no pong within 100ms -> reconnects with afterSeq=17, epoch=ep-9
        store.handleNetworkPathChanged(isOnline = true, profile = profile)
        runCurrent()
        assertEquals(1, first.socket.pingCount)
        advanceTimeBy(120L)
        runCurrent()

        assertEquals(2, service.connects.size)
        assertEquals(17, service.connects[1].afterSeq)
        assertEquals("ep-9", service.connects[1].epoch)

        // Pong cancels probe timeout
        val second = service.connects[1]
        second.onFrame(
            NativeTerminalWsFrame.Attached(
                session = NativeTerminalSessionInfo(id = "s1", epoch = "ep-9"),
                replayData = "",
                fromSeq = 17,
                toSeq = 20,
                truncated = false,
            ),
        )
        runCurrent()
        store.handleNetworkPathChanged(isOnline = true, profile = profile)
        runCurrent()
        second.onFrame(NativeTerminalWsFrame.Pong)
        advanceTimeBy(200L)
        runCurrent()
        assertEquals(2, service.connects.size)

        store.disconnectAndWipe()
    }

    @Test
    fun testAppLockLogoutSwitchDeleteAndDismissImmediatelyWipeBuffers() = runTest {
        val service = FakeTerminalService()
        val store = NativeTerminalStore(service = service, scope = this)
        val oscWrites = mutableListOf<String>()
        store.onOsc52ClipboardWrite = { oscWrites.add(it) }
        val profile = testProfile()
        val canary = "TOP-SECRET-TERMINAL-CANARY"

        suspend fun populate() {
            store.attach(profile = profile, sessionId = "s1", hostId = null, title = "Shell")
            runCurrent()
            val rec = service.connects.last()
            rec.onFrame(
                NativeTerminalWsFrame.Attached(
                    session = NativeTerminalSessionInfo(id = "s1"),
                    replayData = "$canary\r\n",
                    fromSeq = 0,
                    toSeq = 1,
                    truncated = false,
                ),
            )
            store.enterSelectionMode()
            runCurrent()
            assertTrue(store.currentState.frozenSelectionSnapshot!!.plainText.contains(canary))
        }

        fun assertWiped() {
            assertNull(store.currentState.activeSessionId)
            assertNull(store.currentState.frozenSelectionSnapshot)
            assertFalse(store.currentState.isSelectionModeActive)
            assertEquals(NativeTerminalConnectionState.DISCONNECTED, store.currentState.connectionState)
            assertFalse(store.withEngineReadLock { it.extractPlainText() }.contains(canary))
            assertEquals("", store.exportRecentPlainTextForSummary().trim())
        }

        populate()
        store.setLocked(true)
        assertWiped()
        // Stale frame & OSC 52 while locked ignored
        service.connects.last().onFrame(
            NativeTerminalWsFrame.Output("s1", 2, "LATE\u001B]52;c;${b64("nope")}\u0007"),
        )
        assertTrue(oscWrites.isEmpty())
        // Attach while locked refused
        val beforeCount = service.connects.size
        store.attach(profile = profile, sessionId = "s2", hostId = null, title = "Blocked")
        runCurrent()
        assertEquals(beforeCount, service.connects.size)

        store.setLocked(false)
        populate()
        store.setAuthenticated(false)
        assertWiped()

        populate()
        store.handleServerSwitched()
        assertWiped()

        populate()
        store.handleServerDeleted()
        assertWiped()

        populate()
        store.disconnectAndWipe()
        assertWiped()
    }

    @Test
    fun testDisconnectAndWipeIfMatchingPreservesNewSessionOnSwitch() = runTest {
        val service = FakeTerminalService()
        val store = NativeTerminalStore(service = service, scope = this)
        val profile = testProfile("srv-1")
        store.attach(profile = profile, sessionId = "term-a", hostId = null, title = "A")
        runCurrent()
        store.attach(profile = profile, sessionId = "term-b", hostId = null, title = "B")
        runCurrent()

        // Departing A must NOT wipe B
        store.disconnectAndWipeIfMatching(profileId = "srv-1", sessionId = "term-a", hostId = null)
        assertEquals("term-b", store.currentState.activeSessionId)

        // Departing B wipes B
        store.disconnectAndWipeIfMatching(profileId = "srv-1", sessionId = "term-b", hostId = null)
        assertNull(store.currentState.activeSessionId)
    }

    @Test
    fun testFastPathRouterNativeTerminalOptInDefaultsOnWhenFastPathEnabled() {
        val prefs = InMemoryFastPathPreferenceStore(initialEnabled = false)
        val router = FastPathRouter(preferenceStore = prefs)
        assertFalse(router.currentState.isFastPathEnabled)
        assertTrue(router.currentState.isNativeTerminalEnabled)
        assertFalse(router.currentState.shouldUseNativeTerminal)

        router.setFastPathEnabled(true)
        assertTrue(router.currentState.shouldUseNativeTerminal)

        val term = FastPathTargetSelection.TerminalSession(sessionId = "t1", hostId = null, title = "Shell")
        router.selectNativeTarget(term)
        assertEquals(term, router.currentState.selectedTarget)

        // Disabling native terminal clears active terminal selection and persists
        router.setNativeTerminalEnabled(false)
        assertFalse(router.currentState.shouldUseNativeTerminal)
        assertNull(router.currentState.selectedTarget)
        assertFalse(prefs.loadNativeTerminalEnabled())

        val reloaded = FastPathRouter(preferenceStore = prefs)
        assertFalse(reloaded.currentState.isNativeTerminalEnabled)
    }

    @Test
    fun testClientRefusesMissingCookieAndCrossOriginRedirect() = runTest {
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                throw SameOriginRedirectException("https://evil.example.com/pwn")
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 0
        }
        val wsFactory = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ -> FakeTerminalSocket() }
        val profile = testProfile()

        val noCookieClient = NativeTerminalClient(transport, wsFactory) { null }
        try {
            noCookieClient.connectTerminalSession(profile, "s1", null, null, null, 80, 24, false, {}, {})
            fail("Expected Unauthorized")
        } catch (err: NativeTerminalError) {
            assertEquals(NativeTerminalError.Unauthorized, err)
        }

        val client = NativeTerminalClient(transport, wsFactory) { "pa_session=abc" }
        try {
            client.stopSession(profile, null, "s1")
            fail("Expected CrossOriginRedirectRefused")
        } catch (err: NativeTerminalError) {
            assertEquals(NativeTerminalError.CrossOriginRedirectRefused, err)
        }
    }

    @Test
    fun testExtractPlainTextPreservesTrailingSpaceAcrossSoftWrap() {
        val engine = TerminalBufferEngine(cols = 5, rows = 4)
        // "echo " fills all 5 columns (space at col 4), then "PIXEL" soft-wraps onto row 1.
        engine.feed("echo PIXEL\r\nplain   ")
        assertTrue(engine.lineAtAbsoluteRow(1)?.isWrapped == true)
        assertFalse(engine.lineAtAbsoluteRow(2)?.isWrapped == true)
        assertEquals("echo PIXEL\nplain", engine.extractPlainText(fromAbsoluteRow = 0, toAbsoluteRow = 2))
    }

    @Test
    fun testImeComposerBuffersComposingTextUntilCommitOrFinish() {
        val composer = TerminalImeComposer()
        val sent = mutableListOf<String>()

        // Composing 'l' -> 'ls' -> commit 'ls' must send exactly 'ls' (never 'llsls').
        composer.setComposingText("l")
        assertTrue(composer.isComposing)
        assertEquals("l", composer.composingText)
        composer.setComposingText("ls")
        assertEquals("ls", composer.composingText)
        assertTrue(sent.isEmpty())

        composer.commitText("ls")?.let(sent::add)
        assertFalse(composer.isComposing)
        assertEquals("", composer.composingText)
        assertEquals(listOf("ls"), sent)

        // Subsequent finishComposingText after commit does not double-send.
        assertNull(composer.finishComposingText())
        assertEquals(listOf("ls"), sent)

        // Cancel via empty setComposingText / cancel() / empty commitText emits nothing.
        composer.setComposingText("你")
        composer.setComposingText("你好")
        composer.setComposingText("")
        assertFalse(composer.isComposing)
        assertNull(composer.finishComposingText())

        composer.setComposingText("hello")
        composer.cancel()
        assertFalse(composer.isComposing)
        assertNull(composer.finishComposingText())

        composer.setComposingText("swipe")
        assertNull(composer.commitText(""))
        assertFalse(composer.isComposing)
        assertEquals(listOf("ls"), sent)

        // finishComposingText emits the pending composing text exactly once.
        composer.setComposingText("g")
        composer.setComposingText("git")
        composer.finishComposingText()?.let(sent::add)
        assertFalse(composer.isComposing)
        assertNull(composer.finishComposingText())
        assertEquals(listOf("ls", "git"), sent)

        // deleteSurroundingText consumes local composing text before forwarding DEL to PTY,
        // without splitting surrogate pairs, and clamps forwarded DEL count.
        composer.setComposingText("ls")
        assertEquals(0, composer.deleteSurroundingText(beforeLength = 1))
        assertEquals("l", composer.composingText)
        assertEquals(2, composer.deleteSurroundingText(beforeLength = 3))
        assertFalse(composer.isComposing)
        assertEquals(64, composer.deleteSurroundingText(beforeLength = 200))
        assertEquals(0, composer.deleteSurroundingText(beforeLength = 0))

        // Surrogate pair U+20000 (CJK Extension B) is dropped whole rather than leaving a lone surrogate.
        composer.setComposingText("a\uD840\uDC00")
        assertEquals(0, composer.deleteSurroundingText(beforeLength = 1))
        assertEquals("a", composer.composingText)
        composer.setComposingText("a\uD840\uDC00")
        assertEquals(0, composer.deleteSurroundingTextInCodePoints(beforeLength = 1))
        assertEquals("a", composer.composingText)
        assertEquals(1, composer.deleteSurroundingTextInCodePoints(beforeLength = 2))
        assertFalse(composer.isComposing)
    }

    @Test
    fun testBracketedPasteStripsEscAndControlsAgainstNestedMarkerRebuild() {
        // Nested marker payload: single-pass removal of ESC[201~ would rebuild ESC[201~!
        val nested = "\u001B[20\u001B[201~1~rm -rf x\r"
        val pasted = TerminalKeyEncoder.formatPasteText(nested, bracketedPasteEnabled = true)
        assertTrue(pasted.startsWith("\u001B[200~"))
        assertTrue(pasted.endsWith("\u001B[201~"))
        val body = pasted.removePrefix("\u001B[200~").removeSuffix("\u001B[201~")
        assertFalse("ESC must never survive inside bracketed paste body", body.contains('\u001B'))
        assertFalse("Rebuilt end marker must never exist inside body", body.contains("\u001B[201~"))
        assertEquals(pasted.length - 6, pasted.indexOf("\u001B[201~"))
        assertTrue(body.contains("rm -rf x\r"))

        // 8-bit C1 CSI (0x9B), DEL (0x7F), and C0 controls (except \t, \r, \n->\r) are stripped; CRLF -> single CR.
        val hostile = "a\u0000b\u0003c\u0007d\t\r\ne\u001B[31mf\u007Fg\u009B201~h\ni"
        val cleaned = TerminalKeyEncoder.formatPasteText(hostile, bracketedPasteEnabled = true)
            .removePrefix("\u001B[200~")
            .removeSuffix("\u001B[201~")
        assertEquals("abcd\t\re[31mfg201~h\ri", cleaned)
        assertFalse(cleaned.contains('\u001B'))
        assertFalse(cleaned.contains('\u009B'))

        // Ask Agent prompt reference also strips C1 controls (0x9B).
        val ref = TerminalKeyEncoder.formatNonExecutingPromptReference("hi\u009B201~bye", bracketedPasteEnabled = true)
        assertEquals("\u001B[200~hi201~bye\u001B[201~", ref)
    }

    @Test
    fun testReplaySuppressesOsc52ClipboardWritesWhileKeepingWindowTitle() = runTest {
        val engine = TerminalBufferEngine()
        val replaySecret = "stale-replay-clipboard-value"
        val replayEvents = engine.feed(
            "\u001B]2;Restored Title\u0007\u001B]52;c;${b64(replaySecret)}\u0007",
            isReplay = true,
        )
        assertEquals("Restored Title", engine.windowTitle)
        assertTrue(replayEvents.osc52ClipboardWrites.isEmpty())

        // Also verified end-to-end through NativeTerminalStore Attached replay vs live Output.
        val service = FakeTerminalService()
        val store = NativeTerminalStore(service = service, scope = this)
        val osc52Received = mutableListOf<String>()
        store.onOsc52ClipboardWrite = { osc52Received.add(it) }
        store.attach(profile = testProfile(), sessionId = "s1", hostId = null, title = "shell")
        runCurrent()

        val rec = service.connects.single()
        rec.onFrame(
            NativeTerminalWsFrame.Attached(
                session = NativeTerminalSessionInfo(id = "s1", cols = 80, rows = 24, epoch = "e1"),
                replayData = "\u001B]52;c;${b64(replaySecret)}\u0007",
                fromSeq = 1,
                toSeq = 2,
                truncated = false,
            ),
        )
        runCurrent()
        assertTrue("Replay OSC 52 must not write clipboard", osc52Received.isEmpty())

        val liveSecret = "fresh-live-clipboard-value"
        rec.onFrame(NativeTerminalWsFrame.Output("s1", seq = 3, data = "\u001B]52;c;${b64(liveSecret)}\u0007"))
        runCurrent()
        assertEquals(listOf(liveSecret), osc52Received)

        store.disconnectAndWipe()
    }

    @Test
    fun testAltGrComposedCharacterDetection() {
        // German AltGr+Q -> '@' must be emitted verbatim, not as Meta+q.
        assertTrue(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = true,
                isAltLeftPressed = false,
                isAltLatched = false,
                isCtrlLatched = false,
                composedUnicode = '@'.code,
                baseUnicode = 'q'.code,
            ),
        )
        // Left Alt+Q -> always Meta.
        assertFalse(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = false,
                isAltLeftPressed = true,
                isAltLatched = false,
                isCtrlLatched = false,
                composedUnicode = '@'.code,
                baseUnicode = 'q'.code,
            ),
        )
        // US Right Alt+B yielding no distinct composed char -> still Meta.
        assertFalse(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = true,
                isAltLeftPressed = false,
                isAltLatched = false,
                isCtrlLatched = false,
                composedUnicode = 'b'.code,
                baseUnicode = 'b'.code,
            ),
        )
        assertFalse(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = true,
                isAltLeftPressed = false,
                isAltLatched = false,
                isCtrlLatched = false,
                composedUnicode = 0,
                baseUnicode = 'b'.code,
            ),
        )
        // Control characters / latched on-screen Alt or Ctrl never treated as AltGr.
        assertFalse(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = true,
                isAltLeftPressed = false,
                isAltLatched = true,
                isCtrlLatched = false,
                composedUnicode = '@'.code,
                baseUnicode = 'q'.code,
            ),
        )
        assertFalse(
            TerminalKeyEncoder.isAltGrComposedCharacter(
                isAltRightPressed = true,
                isAltLeftPressed = false,
                isAltLatched = false,
                isCtrlLatched = false,
                composedUnicode = 0x1B,
                baseUnicode = '['.code,
            ),
        )
    }

    @Test
    fun testShrinkingTerminalWhileInAlternateScreenPreservesRecentPrimaryLines() {
        val engine = TerminalBufferEngine(cols = 30, rows = 20, maxScrollbackLines = 100)
        for (i in 0..18) {
            if (i > 0) engine.feed("\r\n")
            engine.feed("line-$i")
        }
        assertEquals(18, engine.cursorRow)

        // Enter alternate screen (?1049h) which saves primary cursor (row 18) and moves alt cursor to (0, 0).
        engine.feed("\u001B[?1049hvim top")
        assertTrue(engine.isAlternateScreenActive)
        assertEquals(0, engine.cursorRow)

        // Shrink twice while still inside alternate screen (20 -> 10 -> 6).
        engine.resize(cols = 30, rows = 10)
        engine.resize(cols = 30, rows = 6)

        // Exit alternate screen (?1049l) and verify recent primary lines & cursor survived intact.
        engine.feed("\u001B[?1049l")
        assertFalse(engine.isAlternateScreenActive)
        assertEquals(5, engine.cursorRow)
        val visible = engine.visiblePlainText
        assertTrue("Expected most recent prompt line-18, got:\n$visible", visible.contains("line-18"))
        assertTrue(visible.contains("line-13"))
        assertEquals("line-18", engine.primaryGrid[engine.cursorRow].plainText)
        // Older top lines (line-0..line-12) were preserved in scrollback, not dropped.
        assertEquals(13, engine.scrollback.count)
        assertEquals("line-0", engine.scrollback.lineAt(0)?.plainText)
        assertEquals("line-12", engine.scrollback.lineAt(12)?.plainText)
    }

    // ---- PA-467 Adopted tmux Re-attach, Recreate & Detach Tests ----

    @Test
    fun testAdoptedTmuxRequestBuildersAndHelpers() {
        assertEquals(
            "feature-infra",
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName = "feature-infra", title = "zsh · other"),
        )
        assertEquals(
            "git-work",
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName = null, title = "zsh · git-work"),
        )
        assertEquals(
            "plain-name",
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName = "  ", title = "plain-name"),
        )
        assertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode = 404, code = null))
        assertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode = 400, code = "adoption_disabled"))
        assertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode = 500, code = "not_found"))
        assertFalse(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode = 500, code = "internal"))

        val req = NativeFleetRequestBuilder.reattachSessionRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "host-1",
            agent = "shell",
            cwd = "/srv/repo",
            cols = 90,
            rows = 30,
            adoptTargetId = "pane-42",
            cookieHeader = "pa_session=abc",
        )!!
        assertEquals("POST", req.method)
        assertEquals("https://hub.example.com/h/host-1/api/sessions", req.url)
        val bodyText = req.body?.toString(Charsets.UTF_8).orEmpty()
        assertTrue(bodyText.contains("\"adoptTargetId\":\"pane-42\""))
        assertTrue(bodyText.contains("\"transport\":\"terminal\""))

        val listReq = NativeFleetRequestBuilder.listAdoptableRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "host-1",
            all = true,
            cookieHeader = "pa_session=abc",
        )!!
        assertEquals("https://hub.example.com/h/host-1/api/adoptable?all=1", listReq.url)

        val createReq = NativeFleetRequestBuilder.createAdoptableSessionRequest(
            baseUrlString = "https://hub.example.com",
            hostId = null,
            name = "shell-dev",
            cwd = "/srv/repo",
            cookieHeader = "pa_session=abc",
        )!!
        assertEquals("https://hub.example.com/api/adoptable", createReq.url)
    }

    @Test
    fun testTerminalStoreReattachRecreateAndAppLockGating() = runTest {
        val service = FakeTerminalService()
        val store = NativeTerminalStore(service = service, scope = this)
        val profile = testProfile()

        store.attach(
            profile = profile,
            sessionId = "old-shell",
            hostId = "host-1",
            title = "zsh · git-work",
            cwd = "/srv/repo",
            isLive = false,
            adopted = true,
            adoptTargetId = "pane-7",
        )
        assertEquals("pane-7", store.currentState.adoptTargetId)
        assertFalse(store.currentState.isSessionAlive)

        // 1. Missing target populates recreatePrompt
        service.nextReattachError = NativeTerminalError.MissingAdoptTarget("gone")
        assertNull(store.reattachAdoptedSession())
        assertEquals("git-work", store.currentState.recreatePrompt?.sessionName)
        assertEquals("/srv/repo", store.currentState.recreatePrompt?.cwd)

        // 2. Recreate succeeds and switches store seamlessly to new session ID
        service.nextRecreateResult = NativeTerminalSessionInfo(
            id = "recreated-shell",
            title = "zsh · git-work",
            cwd = "/srv/repo",
            status = "running",
            cols = 80,
            rows = 24,
            adopted = true,
            adoptTargetId = "pane-8",
            adoptSessionName = "git-work",
        )
        val recreated = store.recreateAndAttachAdoptedSession()
        assertEquals("recreated-shell", recreated?.id)
        assertEquals("recreated-shell", store.currentState.activeSessionId)
        assertNull(store.currentState.recreatePrompt)
        assertEquals("pane-8", store.currentState.adoptTargetId)
        assertEquals("git-work", store.currentState.adoptSessionName)

        // 3. Direct re-attach succeeds
        service.nextReattachResult = NativeTerminalSessionInfo(
            id = "reattached-shell",
            title = "zsh · git-work",
            cwd = "/srv/repo",
            status = "running",
            cols = 80,
            rows = 24,
            adopted = true,
            adoptTargetId = "pane-8",
        )
        val reattached = store.reattachAdoptedSession()
        assertEquals("reattached-shell", reattached?.id)
        assertEquals("reattached-shell", store.currentState.activeSessionId)

        // 4. App Lock blocks re-attach and wipes adopted metadata
        store.setLocked(true)
        assertNull(store.currentState.adoptTargetId)
        assertNull(store.reattachAdoptedSession())
        assertEquals(2, service.reattachCalls.size)
        store.disconnectAndWipe()
    }

    @Test
    fun testTabletToolbarShowsDetachForAdoptedTerminal() {
        val adoptedTarget = FastPathTargetSelection.TerminalSession(
            sessionId = "s-adopted",
            hostId = null,
            title = "zsh · shell",
            agentDisplayName = "Shell",
            cwd = "/tmp",
            isLive = true,
            adopted = true,
            skipPermissionsEnabled = false,
        )
        val adoptedCaps = TabletToolbarModel.resolveCapabilities(
            isLocked = false,
            hasActiveProfile = true,
            isFastPathEnabled = true,
            isShowingNativeFastPath = true,
            canReturnToNativeHome = false,
            isShowingMissionControl = false,
            selectedTarget = adoptedTarget,
            terminalSessionId = "s-adopted",
            terminalIsAlive = true,
            terminalAdopted = true,
        )
        assertEquals("Detach…", adoptedCaps.stopSessionLabel)

        val plainTarget = FastPathTargetSelection.TerminalSession(
            sessionId = "s-plain",
            hostId = null,
            title = "zsh",
            agentDisplayName = "Shell",
            cwd = "/tmp",
            isLive = true,
            adopted = false,
            skipPermissionsEnabled = false,
        )
        val plainCaps = TabletToolbarModel.resolveCapabilities(
            isLocked = false,
            hasActiveProfile = true,
            isFastPathEnabled = true,
            isShowingNativeFastPath = true,
            canReturnToNativeHome = false,
            isShowingMissionControl = false,
            selectedTarget = plainTarget,
            terminalSessionId = "s-plain",
            terminalIsAlive = true,
            terminalAdopted = false,
        )
        assertEquals("Stop Terminal…", plainCaps.stopSessionLabel)
    }
}
