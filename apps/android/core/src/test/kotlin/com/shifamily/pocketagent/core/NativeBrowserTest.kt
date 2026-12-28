package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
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

@OptIn(ExperimentalCoroutinesApi::class)
class NativeBrowserTest {

    private val profile = ServerProfile(
        id = "srv-browser-1",
        name = "Dev Server",
        urlString = "https://pa.example.com:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val validBrowserId = "project-0123456789abcdef"
    private val pocketBrowserId = "pocket-default_ws-1"

    private fun parseJson(raw: String): JsonObject =
        Json.parseToJsonElement(raw) as JsonObject

    private fun sampleBrowserInfo(
        id: String = validBrowserId,
        state: NativeBrowserState = NativeBrowserState.RUNNING,
        pendingHelp: Int = 0,
    ) = NativeBrowserInfo(
        id = id,
        kind = if (id.startsWith("pocket-")) NativeBrowserScopeKind.POCKET else NativeBrowserScopeKind.PROJECT,
        label = "My Project",
        state = state,
        cdpUrl = "ws://127.0.0.1:9222/devtools/browser/abc",
        tabs = listOf(NativeBrowserTab("t1", "https://example.com", "Example", selected = true)),
        viewers = 1,
        pendingHelp = pendingHelp,
        hasProfile = true,
    )

    private class FakeBrowserSocket(
        private val firstSendGate: CompletableDeferred<Unit>? = null,
    ) : NativeBrowserSocket {
        val sentFrames = mutableListOf<String>()
        var closed: Boolean = false
        private var sendCount = 0

        override suspend fun sendFrame(jsonString: String) {
            val idx = sendCount++
            if (idx == 0 && firstSendGate != null) {
                firstSendGate.await()
            }
            sentFrames.add(jsonString)
        }

        override fun close() {
            closed = true
        }
    }

    private class FakeBrowserService(
        var listResult: () -> NativeBrowserListResponse = {
            NativeBrowserListResponse(available = true, sandbox = true, browsers = emptyList())
        },
        var startResult: (String) -> NativeBrowserInfo = { id ->
            NativeBrowserInfo(id, NativeBrowserScopeKind.PROJECT, "Proj", NativeBrowserState.RUNNING)
        },
        var stopResult: (String) -> NativeBrowserInfo? = { null },
        var resolveHelpResult: (String, NativeBrowserHelpOutcome) -> String? = { _, _ -> "chat-1" },
        var connectHandler: (
            attempt: Int,
            onMessage: (NativeBrowserServerMessage) -> Unit,
            onClosed: (NativeBrowserError?) -> Unit,
        ) -> NativeBrowserSocket = { _, _, _ -> FakeBrowserSocket() },
    ) : NativeBrowserService {
        var connectAttempts = 0
        val resolvedCalls = mutableListOf<Triple<String, String, NativeBrowserHelpOutcome>>()
        val stoppedIds = mutableListOf<String>()

        override suspend fun listBrowsers(profile: ServerProfile, hostId: String?) = listResult()
        override suspend fun startBrowser(profile: ServerProfile, hostId: String?, browserId: String) =
            startResult(browserId)

        override suspend fun stopBrowser(profile: ServerProfile, hostId: String?, browserId: String): NativeBrowserInfo? {
            stoppedIds.add(browserId)
            return stopResult(browserId)
        }

        override suspend fun resolveHelp(
            profile: ServerProfile,
            hostId: String?,
            browserId: String,
            helpId: String,
            outcome: NativeBrowserHelpOutcome,
        ): String? {
            resolvedCalls.add(Triple(browserId, helpId, outcome))
            return resolveHelpResult(helpId, outcome)
        }

        override suspend fun connectViewer(
            profile: ServerProfile,
            hostId: String?,
            browserId: String,
            onMessage: (NativeBrowserServerMessage) -> Unit,
            onClosed: (NativeBrowserError?) -> Unit,
        ): NativeBrowserSocket {
            connectAttempts += 1
            return connectHandler(connectAttempts, onMessage, onClosed)
        }
    }

    // ---- 1. ID Validation & Status Decoding ----

    @Test
    fun browserIdValidatorMatchesProtocolPattern() {
        assertTrue(NativeBrowserIdValidator.isValid("project-0123456789abcdef"))
        assertTrue(NativeBrowserIdValidator.isValid("pocket-abc_DEF-012"))
        assertFalse(NativeBrowserIdValidator.isValid("project-0123456789ABCDE")) // uppercase & short
        assertFalse(NativeBrowserIdValidator.isValid("project-0123456789abcdef0")) // 17 chars
        assertFalse(NativeBrowserIdValidator.isValid("pocket-"))
        assertFalse(NativeBrowserIdValidator.isValid("pocket-" + "a".repeat(65)))
        assertFalse(NativeBrowserIdValidator.isValid("../etc/passwd"))
        assertFalse(NativeBrowserIdValidator.isValid("project-0123456789abcdeg"))
    }

    @Test
    fun decodesBrowserListAndServerMessagesAndRejectsMalformedFrames() {
        val listJson = """
            {
              "available": true,
              "unavailableReason": null,
              "sandbox": false,
              "browsers": [
                {
                  "id": "$validBrowserId",
                  "kind": "project",
                  "label": "Agent Repo",
                  "state": "running",
                  "cdpUrl": "ws://127.0.0.1:9222/devtools/browser/1",
                  "tabs": [{"id": "t1", "url": "https://github.com/login", "title": "Sign in", "selected": true}],
                  "viewers": 2,
                  "pendingHelp": 1,
                  "hasProfile": true
                },
                {
                  "id": "invalid-id",
                  "kind": "project",
                  "label": "Ignored",
                  "state": "stopped"
                }
              ]
            }
        """.trimIndent()
        val parsed = NativeBrowserJsonDecoder.parseListResponse(listJson)
        assertNotNull(parsed)
        assertTrue(parsed!!.available)
        assertEquals(false, parsed.sandbox)
        assertEquals(1, parsed.browsers.size)
        assertEquals(validBrowserId, parsed.browsers[0].id)
        assertEquals(NativeBrowserState.RUNNING, parsed.browsers[0].state)
        assertEquals(1, parsed.browsers[0].safePendingHelp)
        assertEquals("Sign in", parsed.browsers[0].tabs[0].title)

        // Frame message
        val rawBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0x03)
        val b64 = Base64.getEncoder().encodeToString(rawBytes)
        val frameMsg = NativeBrowserServerMessage.parse(
            """{"type":"frame","data":"$b64","metadata":{"offsetTop":0,"pageScaleFactor":0.5,"deviceWidth":1280,"deviceHeight":720,"scrollOffsetX":10,"scrollOffsetY":20}}""",
        ) as NativeBrowserServerMessage.Frame
        assertTrue(rawBytes.contentEquals(frameMsg.jpegData))
        assertEquals(0.5, frameMsg.metadata.pageScaleFactor, 0.0001)
        assertFalse(frameMsg.toString().contains(b64))

        // Unknown future frame is gracefully preserved
        val unknown = NativeBrowserServerMessage.parse("""{"type":"future-v2","foo":1}""")
        assertEquals(NativeBrowserServerMessage.Unknown("future-v2"), unknown)

        // Empty / invalid base64 frame rejected
        assertNull(
            NativeBrowserServerMessage.parse(
                """{"type":"frame","data":"","metadata":{"deviceWidth":100,"deviceHeight":100}}""",
            ),
        )
        assertNull(
            NativeBrowserServerMessage.parse(
                """{"type":"frame","data":"not-base64!!!","metadata":{"deviceWidth":100,"deviceHeight":100}}""",
            ),
        )
    }

    // ---- 2. Request Builders, OriginGuard & Omnibox ----

    @Test
    fun requestBuilderConstructsStandaloneAndHubUrlsWithOriginHeader() {
        val listStandalone = NativeBrowserRequestBuilder.listBrowsersRequest(
            baseUrlString = profile.urlString,
            hostId = null,
            cookieHeader = "pa_session=tok",
        )!!
        assertEquals("https://pa.example.com:8443/api/browsers", listStandalone.url)
        assertEquals("GET", listStandalone.method)
        assertEquals("pa_session=tok", listStandalone.headers["Cookie"])

        val resolveHub = NativeBrowserRequestBuilder.resolveHelpRequest(
            baseUrlString = profile.urlString,
            hostId = "dev-01",
            browserId = validBrowserId,
            helpId = "help_42",
            outcome = NativeBrowserHelpOutcome.DONE,
            cookieHeader = "pa_session=tok",
        )!!
        assertEquals(
            "https://pa.example.com:8443/h/dev-01/api/browsers/$validBrowserId/help/help_42",
            resolveHub.url,
        )
        assertEquals("POST", resolveHub.method)
        assertEquals("https://pa.example.com:8443", resolveHub.headers["Origin"])
        assertEquals("done", parseJson(resolveHub.body!!.toString(Charsets.UTF_8))["outcome"]?.jsonPrimitive?.contentOrNull)

        val wsUrl = NativeBrowserRequestBuilder.webSocketUrl(
            baseUrlString = profile.urlString,
            hostId = "dev-01",
            browserId = pocketBrowserId,
        )!!
        assertEquals("wss://pa.example.com:8443/h/dev-01/api/browser/$pocketBrowserId/ws?v=1", wsUrl)

        val guard = OriginGuard.fromUrlString(profile.urlString)!!
        assertTrue(NativeBrowserRequestBuilder.isWebSocketSameOrigin(wsUrl, guard))
        assertFalse(
            NativeBrowserRequestBuilder.isWebSocketSameOrigin(
                "wss://evil.example.com:8443/api/browser/$pocketBrowserId/ws?v=1",
                guard,
            ),
        )
    }

    @Test
    fun omniboxAllowsHttpHttpsAndRejectsForbiddenSchemes() {
        assertEquals("https://example.com/login", NativeBrowserOmnibox.resolve("https://example.com/login"))
        assertEquals("https://github.com", NativeBrowserOmnibox.resolve("github.com"))
        assertEquals("http://localhost:3000/app", NativeBrowserOmnibox.resolve("localhost:3000/app"))
        assertEquals("http://192.168.1.50", NativeBrowserOmnibox.resolve("192.168.1.50"))
        assertEquals("http://homesrv.local:8787", NativeBrowserOmnibox.resolve("homesrv.local:8787"))
        assertEquals(
            "https://www.google.com/search?q=two%20factor%20auth",
            NativeBrowserOmnibox.resolve("two factor auth"),
        )
        assertNull(NativeBrowserOmnibox.resolve("file:///etc/passwd"))
        assertNull(NativeBrowserOmnibox.resolve("javascript:alert(1)"))
        assertNull(NativeBrowserOmnibox.resolve("data:text/html,<h1>hi</h1>"))
        assertNull(NativeBrowserOmnibox.resolve("chrome://settings"))
        assertNull(NativeBrowserOmnibox.resolve("   "))
    }

    // ---- 3. Zoom/Pan Coordinate Mapping & Wheel Delta ----

    @Test
    fun coordinateMappingHandlesLetterboxZoomPanAndPageScaleFactor() {
        val metadata = NativeBrowserScreencastMetadata(
            deviceWidth = 400.0,
            deviceHeight = 800.0,
            pageScaleFactor = 0.4,
        )
        // Exact aspect match at 1x zoom: center (200, 400) -> (200/0.4, 400/0.4) = (500, 1000)
        val center = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint = NativeBrowserPoint(200.0, 400.0),
            viewportSize = NativeBrowserSize(400.0, 800.0),
            metadata = metadata,
            zoomScale = 1.0,
            panOffset = NativeBrowserPoint.ZERO,
        )!!
        assertEquals(500.0, center.x, 0.01)
        assertEquals(1000.0, center.y, 0.01)

        // At 2x zoom, fitted size 400x800 becomes 800x1600, max pan is (200, 400).
        // Pan (+200, +400) shifts frame so top-left of frame sits at viewport (0, 0).
        // Tapping (200, 400) hits fx = 200/800 = 0.25, fy = 400/1600 = 0.25 -> (100/0.4, 200/0.4) = (250, 500).
        val zoomed = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint = NativeBrowserPoint(200.0, 400.0),
            viewportSize = NativeBrowserSize(400.0, 800.0),
            metadata = metadata,
            zoomScale = 2.0,
            panOffset = NativeBrowserPoint(999.0, 999.0), // clamped to (200, 400)
        )!!
        assertEquals(250.0, zoomed.x, 0.01)
        assertEquals(500.0, zoomed.y, 0.01)

        // Letterboxing: 400x800 content inside 800x800 viewport -> fitted 400x800 at left=200.
        // Tapping (200, 0) maps to (0, 0); tapping (600, 800) maps to (1000, 2000).
        val lbTopLeft = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint = NativeBrowserPoint(200.0, 0.0),
            viewportSize = NativeBrowserSize(800.0, 800.0),
            metadata = metadata,
        )!!
        assertEquals(0.0, lbTopLeft.x, 0.01)
        assertEquals(0.0, lbTopLeft.y, 0.01)

        // Wheel delta is in screen px (NOT divided by pageScaleFactor).
        val wheel = NativeBrowserCoordinateTransform.wheelDeltaForDrag(
            deltaX = 0.0,
            deltaY = -100.0,
            metadata = metadata,
            renderedFrameWidth = 400.0,
            renderedFrameHeight = 800.0,
        )
        assertEquals(0.0, wheel.x, 0.01)
        assertEquals(100.0, wheel.y, 0.01)
    }

    // ---- 4. Serial FIFO Outbound Input Ordering ----

    @Test
    fun outboundInputQueuePreservesStrictFifoOrderEvenWhenFirstSendSuspends() = runTest {
        val gate = CompletableDeferred<Unit>()
        val socket = FakeBrowserSocket(firstSendGate = gate)
        var deliverMessage: ((NativeBrowserServerMessage) -> Unit)? = null
        val service = FakeBrowserService(
            connectHandler = { _, onMsg, _ ->
                deliverMessage = onMsg
                socket
            },
        )
        val store = NativeBrowserStore(
            service = service,
            scope = TestScope(StandardTestDispatcher(testScheduler)),
        )
        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        advanceUntilIdle()
        // Initial resize is blocked on `gate`; send hello + frame then queue multiple inputs.
        deliverMessage?.invoke(NativeBrowserServerMessage.Hello(1, sampleBrowserInfo(), true))
        deliverMessage?.invoke(
            NativeBrowserServerMessage.Frame(
                byteArrayOf(1, 2, 3),
                NativeBrowserScreencastMetadata(deviceWidth = 400.0, deviceHeight = 800.0),
            ),
        )
        store.sendTap(NativeBrowserPoint(100.0, 200.0), NativeBrowserSize(400.0, 800.0))
        store.sendInsertText("abc")
        store.sendNavigationKey(NativeBrowserNavigationKey.ENTER)
        store.sendInsertText("def")
        advanceUntilIdle()

        // Release the blocked first frame; everything must arrive in exact FIFO order.
        assertEquals(0, socket.sentFrames.size)
        gate.complete(Unit)
        advanceUntilIdle()

        val typesAndEvents = socket.sentFrames.map { raw ->
            val obj = parseJson(raw)
            val type = obj["type"]!!.jsonPrimitive.content
            when (type) {
                "mouse" -> "mouse:${obj["event"]!!.jsonPrimitive.content}"
                "key" -> "key:${obj["event"]!!.jsonPrimitive.content}:${obj["key"]!!.jsonPrimitive.content}"
                "insertText" -> "insertText:${obj["text"]!!.jsonPrimitive.content}"
                else -> type
            }
        }
        assertEquals(
            listOf(
                "resize",
                "visible",
                "mouse:mouseMoved",
                "mouse:mousePressed",
                "mouse:mouseReleased",
                "insertText:abc",
                "key:keyDown:Enter",
                "key:keyUp:Enter",
                "insertText:def",
            ),
            typesAndEvents,
        )
    }

    // ---- 5. Reconnect Backoff & 401 Handling ----

    @Test
    fun reconnectBackoffGrowsAcrossConsecutiveFailuresAndResetsAfterHello() = runTest {
        val observedDelays = mutableListOf<Long>()
        val closedCallbacks = mutableListOf<(NativeBrowserError?) -> Unit>()
        val messageCallbacks = mutableListOf<(NativeBrowserServerMessage) -> Unit>()

        val service = FakeBrowserService(
            connectHandler = { _, onMsg, onClosed ->
                messageCallbacks.add(onMsg)
                closedCallbacks.add(onClosed)
                FakeBrowserSocket()
            },
        )
        val storeScope = TestScope(StandardTestDispatcher(testScheduler))
        val store = NativeBrowserStore(
            service = service,
            scope = storeScope,
            reconnectDelayMsProvider = { attempt ->
                val d = NativeBrowserStore.defaultReconnectDelayMs(attempt)
                observedDelays.add(d)
                d
            },
        )

        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()
        assertEquals(1, service.connectAttempts)
        // Before `hello`, state must remain CONNECTING (not CONNECTED).
        assertEquals(NativeBrowserConnectionState.CONNECTING, store.currentState.connectionState)

        // Failure 1 -> attempt 1 -> 500ms
        closedCallbacks[0].invoke(NativeBrowserError.NetworkError("drop 1"))
        storeScope.advanceTimeBy(499L)
        assertEquals(1, service.connectAttempts)
        storeScope.advanceTimeBy(2L)
        assertEquals(2, service.connectAttempts)

        // Failure 2 without hello -> attempt 2 -> 1000ms (must NOT reset to 500ms)
        closedCallbacks[1].invoke(NativeBrowserError.NetworkError("drop 2"))
        storeScope.advanceTimeBy(999L)
        assertEquals(2, service.connectAttempts)
        storeScope.advanceTimeBy(2L)
        assertEquals(3, service.connectAttempts)

        // Failure 3 -> attempt 3 -> 2000ms
        closedCallbacks[2].invoke(NativeBrowserError.NetworkError("drop 3"))
        storeScope.advanceTimeBy(2001L)
        assertEquals(4, service.connectAttempts)
        assertEquals(listOf(500L, 1_000L, 2_000L), observedDelays)

        // Handshake succeeds -> resets reconnectAttempt to 0 and transitions to CONNECTED
        messageCallbacks[3].invoke(NativeBrowserServerMessage.Hello(1, sampleBrowserInfo(), true))
        assertEquals(NativeBrowserConnectionState.CONNECTED, store.currentState.connectionState)
        assertEquals(0, store.currentState.reconnectAttempt)

        // Next failure restarts at attempt 1 (500ms)
        closedCallbacks[3].invoke(NativeBrowserError.NetworkError("drop after ok"))
        assertEquals(listOf(500L, 1_000L, 2_000L, 500L), observedDelays)
        store.disconnectAndWipe()
    }

    @Test
    fun unauthorized401WipesBufferNotifiesAndStopsReconnecting() = runTest {
        var deliverMessage: ((NativeBrowserServerMessage) -> Unit)? = null
        var deliverClosed: ((NativeBrowserError?) -> Unit)? = null
        val service = FakeBrowserService(
            connectHandler = { _, onMsg, onClosed ->
                deliverMessage = onMsg
                deliverClosed = onClosed
                FakeBrowserSocket()
            },
        )
        val storeScope = TestScope(StandardTestDispatcher(testScheduler))
        var unauthorizedCount = 0
        val store = NativeBrowserStore(service = service, scope = storeScope).also {
            it.onUnauthorized = { unauthorizedCount += 1 }
        }
        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()

        val secretFrame = byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte())
        deliverMessage?.invoke(
            NativeBrowserServerMessage.Frame(secretFrame, NativeBrowserScreencastMetadata(deviceWidth = 300.0, deviceHeight = 300.0)),
        )
        assertTrue(store.hasActiveFrameBuffer)

        val mapped401 = NativeBrowserClient.mapWebSocketCloseError(closeCode = null, httpStatusCode = 401)
        assertEquals(NativeBrowserError.Unauthorized, mapped401)
        deliverClosed?.invoke(mapped401)
        storeScope.advanceTimeBy(60_000L)

        assertEquals(1, service.connectAttempts) // no reconnect
        assertEquals(1, unauthorizedCount)
        assertTrue(store.currentState.requiresWebLogin)
        assertEquals(NativeBrowserConnectionState.CLOSED, store.currentState.connectionState)
        assertFalse(store.currentState.hasFrame)
        assertFalse(store.hasActiveFrameBuffer)
        assertTrue(secretFrame.all { it == 0.toByte() })
    }

    @Test
    fun fatalCloseCodesStopReconnecting() = runTest {
        for (code in listOf(4403, 4404, 4001)) {
            var onClosed: ((NativeBrowserError?) -> Unit)? = null
            val service = FakeBrowserService(
                connectHandler = { _, _, cb ->
                    onClosed = cb
                    FakeBrowserSocket()
                },
            )
            val storeScope = TestScope(StandardTestDispatcher(testScheduler))
            val store = NativeBrowserStore(service = service, scope = storeScope)
            store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
            storeScope.advanceUntilIdle()
            onClosed?.invoke(NativeBrowserClient.mapWebSocketCloseError(closeCode = code, reason = "fatal"))
            storeScope.advanceTimeBy(60_000L)
            assertEquals("Expected no retry for close code $code", 1, service.connectAttempts)
            assertEquals(NativeBrowserConnectionState.CLOSED, store.currentState.connectionState)
            assertTrue(store.currentState.fatalError?.isFatalClose == true)
        }
    }

    // ---- 6. Single-Frame Replacement & App Lock / Logout / Switch Zeroing Wipe ----

    @Test
    fun singleFrameBufferZeroesReplacedAndLockedFramesAndBlocksInput() = runTest {
        val socket = FakeBrowserSocket()
        var deliverMessage: ((NativeBrowserServerMessage) -> Unit)? = null
        val service = FakeBrowserService(
            connectHandler = { _, onMsg, _ ->
                deliverMessage = onMsg
                socket
            },
        )
        val storeScope = TestScope(StandardTestDispatcher(testScheduler))
        val store = NativeBrowserStore(service = service, scope = storeScope)
        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()

        val frame1 = byteArrayOf(11, 22, 33, 44)
        val frame2 = byteArrayOf(55, 66, 77, 88)
        val meta = NativeBrowserScreencastMetadata(deviceWidth = 400.0, deviceHeight = 800.0)
        deliverMessage?.invoke(NativeBrowserServerMessage.Frame(frame1, meta))
        assertTrue(store.hasActiveFrameBuffer)

        // Frame 2 replaces frame 1 -> frame 1 bytes zeroed in place
        deliverMessage?.invoke(NativeBrowserServerMessage.Frame(frame2, meta))
        assertTrue("Replaced frame must be zeroed in place", frame1.all { it == 0.toByte() })
        assertEquals(2L, store.currentState.frameSequence)

        // Non-explicit input is refused even while unlocked
        val sentBefore = socket.sentFrames.size
        store.sendTap(NativeBrowserPoint(10.0, 10.0), NativeBrowserSize(400.0, 800.0), explicitUserAction = false)
        store.sendInsertText("auto", explicitUserAction = false)
        assertEquals(
            NativeBrowserHelpResolutionOutcome.RequiresExplicitUserAction,
            store.resolveHelp("h1", NativeBrowserHelpOutcome.DONE, explicitUserAction = false),
        )
        storeScope.advanceUntilIdle()
        assertEquals(sentBefore, socket.sentFrames.size)

        // App Lock immediately zeroes frame 2, closes socket, clears state
        deliverMessage?.invoke(NativeBrowserServerMessage.Clipboard("secret-clipboard", false))
        store.setLocked(true)
        assertTrue(socket.closed)
        assertTrue("Active frame must be zeroed on App Lock", frame2.all { it == 0.toByte() })
        assertFalse(store.hasActiveFrameBuffer)
        assertFalse(store.currentState.hasFrame)
        assertNull(store.currentState.currentFrameMetadata)
        assertNull(store.currentState.lastClipboardText)
        assertNull(store.withCurrentFrame { _, bytes, _ -> bytes.size })
        assertTrue(store.currentState.isLocked)

        // Connect and resolveHelp refused while locked
        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()
        assertEquals(1, service.connectAttempts)
        assertEquals(
            NativeBrowserHelpResolutionOutcome.DeniedWhileLocked,
            store.resolveHelp("h1", NativeBrowserHelpOutcome.DONE, explicitUserAction = true),
        )

        // Server switch also zeroes active frame
        store.setLocked(false)
        store.connect(profile, NativeBrowserOpenRequest(validBrowserId), NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()
        val frame3 = byteArrayOf(9, 8, 7)
        deliverMessage?.invoke(NativeBrowserServerMessage.Frame(frame3, meta))
        store.handleServerSwitched()
        assertTrue(frame3.all { it == 0.toByte() })
        assertFalse(store.hasActiveFrameBuffer)
    }

    // ---- 7. Dialog Accept/Dismiss & Human-Help Resolution ----

    @Test
    fun dialogAcceptIncludesPromptTextOnlyForPromptAndHelpResolvesExplicitly() = runTest {
        val socket = FakeBrowserSocket()
        var deliverMessage: ((NativeBrowserServerMessage) -> Unit)? = null
        val service = FakeBrowserService(
            connectHandler = { _, onMsg, _ ->
                deliverMessage = onMsg
                socket
            },
        )
        val storeScope = TestScope(StandardTestDispatcher(testScheduler))
        var resolvedCallback: Pair<String, NativeBrowserHelpOutcome>? = null
        val store = NativeBrowserStore(service = service, scope = storeScope).also {
            it.onHelpResolved = { id, out -> resolvedCallback = id to out }
        }
        val req = NativeBrowserOpenRequest(
            browserId = validBrowserId,
            initialHelpId = "help-99",
            initialHelpReason = "Complete 2FA",
            initialChatId = "chat-9",
            initialChatTitle = "Planner",
        )
        store.connect(profile, req, NativeBrowserSize(400.0, 800.0))
        storeScope.advanceUntilIdle()
        assertEquals("help-99", store.currentState.primaryHelpRequest?.helpId)

        // Confirm dialog accept omits promptText
        deliverMessage?.invoke(
            NativeBrowserServerMessage.Dialog(NativeBrowserDialogState(NativeBrowserDialogType.CONFIRM, "Sure?")),
        )
        store.answerDialog(accept = true, promptText = "ignored", explicitUserAction = true)
        // Prompt dialog accept includes promptText
        deliverMessage?.invoke(
            NativeBrowserServerMessage.Dialog(NativeBrowserDialogState(NativeBrowserDialogType.PROMPT, "Code?", "000")),
        )
        store.answerDialog(accept = true, promptText = "123456", explicitUserAction = true)
        storeScope.advanceUntilIdle()

        val confirmJson = parseJson(socket.sentFrames[socket.sentFrames.size - 2])
        assertEquals("dialog-accept", confirmJson["type"]?.jsonPrimitive?.contentOrNull)
        assertNull(confirmJson["promptText"])
        val promptJson = parseJson(socket.sentFrames.last())
        assertEquals("dialog-accept", promptJson["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals("123456", promptJson["promptText"]?.jsonPrimitive?.contentOrNull)

        // Stop browser is blocked while help is pending
        assertFalse(store.stopActiveBrowser(explicitUserAction = true))
        assertTrue(service.stoppedIds.isEmpty())

        // Resolve help explicitly
        val outcome = store.resolveHelp("help-99", NativeBrowserHelpOutcome.DONE, explicitUserAction = true)
        assertEquals(NativeBrowserHelpResolutionOutcome.Resolved("chat-1"), outcome)
        assertEquals("help-99" to NativeBrowserHelpOutcome.DONE, resolvedCallback)
        assertTrue(store.currentState.pendingHelp.isEmpty())

        // Now stop succeeds and wipes
        assertTrue(store.stopActiveBrowser(explicitUserAction = true))
        assertEquals(listOf(validBrowserId), service.stoppedIds)
        assertNull(store.currentState.activeRequest)
    }

    @Test
    fun clientRefusesCrossOriginRedirectAndMaps404ResolveAsNull() = runTest {
        var nextStatus = 200
        var throwRedirect = false
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                if (throwRedirect) throw SameOriginRedirectException("https://evil.example/")
                return HttpResponse(nextStatus, "{}".toByteArray())
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 0
        }
        val client = NativeBrowserClient(
            transport = transport,
            webSocketFactory = NativeBrowserWebSocketFactory { _, _, _, _, _ -> FakeBrowserSocket() },
            cookieHeaderProvider = { "pa_session=ok" },
        )

        nextStatus = 404
        assertNull(client.resolveHelp(profile, null, validBrowserId, "help-1", NativeBrowserHelpOutcome.DONE))

        throwRedirect = true
        try {
            client.listBrowsers(profile, null)
            fail("Expected CrossOriginRedirectRefused")
        } catch (_: NativeBrowserError.CrossOriginRedirectRefused) {
            // expected
        }
    }

    @Test
    fun findPendingBrowserHelpEventReturnsLatestUnresolved() {
        val events = listOf(
            NativeChatEvent.BrowserHelpRequest("h1", validBrowserId, "Login"),
            NativeChatEvent.BrowserHelpResolved("h1", "done"),
            NativeChatEvent.BrowserHelpRequest("h2", pocketBrowserId, "2FA"),
        )
        val pending = findPendingBrowserHelpEvent(events)
        assertNotNull(pending)
        assertEquals("h2", pending!!.id)
        assertEquals(pocketBrowserId, pending.browserId)
    }

    @Test
    fun appLockPolicyDeniesAllNativeBrowserPredicatesWhenLocked() {
        assertTrue(AppLockPolicy.allowsNativeBrowserPresentation(false))
        assertTrue(AppLockPolicy.allowsNativeBrowserNetworkActivity(false))
        assertTrue(AppLockPolicy.allowsNativeBrowserInput(false))
        assertTrue(AppLockPolicy.allowsNativeBrowserHelpResolution(false))

        assertFalse(AppLockPolicy.allowsNativeBrowserPresentation(true))
        assertFalse(AppLockPolicy.allowsNativeBrowserNetworkActivity(true))
        assertFalse(AppLockPolicy.allowsNativeBrowserInput(true))
        assertFalse(AppLockPolicy.allowsNativeBrowserHelpResolution(true))
    }

    @Test
    fun fastPathRouteBuilderFormatsBrowserHashAndClassifiesAsFullWebView() {
        assertEquals("#/browser/$validBrowserId", FastPathRouteBuilder.browserHash(validBrowserId))
        assertEquals("#/h/dev-1/browser/$validBrowserId", FastPathRouteBuilder.browserHash(validBrowserId, "dev-1"))
        assertEquals(
            WebViewHandoffReason.FULL_WEB_VIEW,
            FastPathRouteBuilder.classifyWebHandoffReason("#/h/dev-1/browser/$validBrowserId"),
        )
    }
}
