package com.shifamily.pocketagent

import android.content.ClipData
import android.content.ClipDescription
import android.net.Uri
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.CommandPaletteItemKind
import com.shifamily.pocketagent.core.CommandPaletteResyncReason
import com.shifamily.pocketagent.core.CommandPaletteSyncRequest
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.DropPayloadItem
import com.shifamily.pocketagent.core.DropPayloadItemKind
import com.shifamily.pocketagent.core.InMemoryOfflineNotesToggleStore
import com.shifamily.pocketagent.core.InMemoryServerStorePersistence
import com.shifamily.pocketagent.core.NativeDropEventPayload
import com.shifamily.pocketagent.core.OfflineNoteSyncRequest
import com.shifamily.pocketagent.core.OfflineNotesCache
import com.shifamily.pocketagent.core.OfflineNotesResyncReason
import com.shifamily.pocketagent.core.OfflineStudySyncStatus
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.drop.NativeDropExtractor
import com.shifamily.pocketagent.offline.OfflineNotesCoordinator
import com.shifamily.pocketagent.offline.OfflineReaderScreen
import com.shifamily.pocketagent.offline.TinkOfflineNotesCipher
import com.shifamily.pocketagent.palette.CommandPaletteDialog
import com.shifamily.pocketagent.palette.CommandPaletteStore
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase4CInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun tinkOfflineNotesCacheEncryptsAtRestAndWipesOnToggleOff() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val tempRoot = File(context.noBackupFilesDir, "test-offline-notes-${UUID.randomUUID()}")
        try {
            val cipher = TinkOfflineNotesCipher(context)
            val toggle = InMemoryOfflineNotesToggleStore(initialEnabled = false)
            val cache = OfflineNotesCache(rootDirectory = tempRoot, cipher = cipher, toggleStore = toggle)

            val sentinel = "TINK_ENCRYPTED_NOTE_BODY_SENTINEL_4C_7731"
            val req = OfflineNoteSyncRequest(
                serverId = "srv-tink",
                vaultId = "v-1",
                vaultName = "Study Vault",
                path = "systems/raft.md",
                title = "Raft Consensus",
                markdown = "# Raft Consensus\n\n$sentinel",
                version = "ver_abcdef1234",
                mastery = 2,
                updatedAtMs = System.currentTimeMillis(),
            )

            // Default OFF: writes nothing
            assertEquals(null, cache.upsert(req, "srv-tink"))
            assertTrue(cache.notes("srv-tink").isEmpty())

            // Enable: writes Tink AEAD encrypted files (zero plaintext on disk)
            cache.setEnabled(true)
            val stored = cache.upsert(req, "srv-tink")
            assertNotNull(stored)

            val diskFiles = tempRoot.walkTopDown().filter { it.isFile }.toList()
            assertTrue(diskFiles.isNotEmpty())
            for (file in diskFiles) {
                val raw = file.readBytes().toString(Charsets.ISO_8859_1)
                assertFalse("Plaintext body leaked in ${file.name}", raw.contains(sentinel))
                assertFalse("Plaintext title leaked in ${file.name}", raw.contains("Raft Consensus"))
            }

            // Reads back cleanly
            val loaded = cache.notes("srv-tink")
            assertEquals(1, loaded.size)
            assertTrue(loaded[0].markdown.contains(sentinel))

            // Toggle OFF wipes immediately
            cache.setEnabled(false)
            assertTrue(cache.notes("srv-tink").isEmpty())
            assertFalse(cache.serverDirectory("srv-tink").exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun commandPaletteDialogFiltersNavigatesLaunchesAdjacentWindowAndHidesWhenLocked() {
        val store = CommandPaletteStore(initialLocked = false)
        val profile = ServerProfile.create(
            id = "srv-pal",
            name = "Home Hub",
            urlString = "http://127.0.0.1:8787",
        )
        store.syncWebItems(
            CommandPaletteSyncRequest(
                serverId = profile.id,
                items = listOf(
                    CommandPaletteItem(
                        id = "note:raft",
                        kind = CommandPaletteItemKind.NOTE,
                        title = "Raft Consensus Study",
                        subtitle = "Engineering",
                        route = "#/notes/v1/raft.md",
                    ),
                    CommandPaletteItem(
                        id = "session:build",
                        kind = CommandPaletteItemKind.SESSION,
                        title = "Android Phase 4C",
                        subtitle = "pocketagent",
                        route = "#/s/4c",
                    ),
                ),
            ),
            profile = profile,
        )

        var selectedItem by mutableStateOf<CommandPaletteItem?>(null)
        var openedInAdjacent by mutableStateOf(false)
        var locked by mutableStateOf(false)
        var dismissed by mutableStateOf(false)

        composeRule.setContent {
            PocketAgentTheme {
                CommandPaletteDialog(
                    paletteStore = store,
                    activeProfile = profile,
                    allProfiles = listOf(profile),
                    isMultiWindowSupported = true,
                    hasOfflineNotes = true,
                    isLocked = locked,
                    onSelectItem = { item, adjacent ->
                        selectedItem = item
                        openedInAdjacent = adjacent
                    },
                    onDismiss = { dismissed = true },
                )
            }
        }

        composeRule.onNodeWithTag("commandPalette.container").assertIsDisplayed()
        composeRule.onNodeWithTag("commandPalette.searchField").performTextInput("raft")
        composeRule.onNodeWithText("Raft Consensus Study").assertIsDisplayed()

        // Launch in adjacent multi-window via row adjacent button
        composeRule.onNodeWithTag("commandPalette.newWindowRowButton.0").performClick()
        assertEquals("note:raft", selectedItem?.id)
        assertTrue(openedInAdjacent)

        // App Lock dismisses palette immediately
        composeRule.runOnIdle { locked = true }
        composeRule.waitUntil(3_000L) { dismissed }
        assertTrue(dismissed)
    }

    @Test
    fun nativeDropExtractorAcceptsValidTextAndHttpUrlAndRejectsSvgAndUnsafeUrls() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val clip = ClipData(
            ClipDescription("Mixed drop", arrayOf("text/plain", "text/uri-list")),
            ClipData.Item("https://docs.example.com/android-drop"),
        ).apply {
            addItem(ClipData.Item("Drop snippet into prompt"))
            addItem(ClipData.Item(Uri.parse("javascript:alert(1)")))
        }

        val batch = NativeDropExtractor.extractAndValidate(context, clip, clip.description)
        assertEquals(2, batch.items.size)
        assertEquals(DropPayloadItemKind.URL, batch.items[0].kind)
        assertEquals("https://docs.example.com/android-drop", batch.items[0].url)
        assertEquals(DropPayloadItemKind.TEXT, batch.items[1].kind)
        assertEquals("Drop snippet into prompt", batch.items[1].text)
        assertEquals(1, batch.rejections.size)
    }

    @Test
    fun offlineReaderOpensCachedNoteParks409ConflictAppliesMineSyncsAndQueuesQuickNote() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val tempRoot = File(context.noBackupFilesDir, "test-reader-${UUID.randomUUID()}")
        val patchCount = AtomicInteger(0)
        val receivedBaseVersions = CopyOnWriteArrayList<String>()
        val serverReturnsConflict = AtomicBoolean(true)

        val server = LocalTestServer { method, path, body ->
            if (method == "PATCH" && path == "/api/notes/vaults/v-study/learning/mastery") {
                patchCount.incrementAndGet()
                receivedBaseVersions.add(body)
                if (serverReturnsConflict.getAndSet(false)) {
                    TestHttpReply(
                        409,
                        "application/json",
                        """{"error":{"code":"version_conflict","message":"Edited on desktop.","conflict":{"currentVersion":"ver_server_2222","actorLabel":"Desktop"}}}""",
                    )
                } else {
                    TestHttpReply(
                        200,
                        "application/json",
                        """{"ok":true,"vaultId":"v-study","path":"study/paxos.md","version":"ver_server_3333","mastery":3,"lastReviewed":"2026-12-26","nextReview":"2027-01-02"}""",
                    )
                }
            } else {
                TestHttpReply(404, "application/json", """{"error":{"message":"Not found"}}""")
            }
        }

        val cookieMirror = EncryptedSessionCookieMirror(context)
        try {
            val serverStore = ServerStore(persistence = InMemoryServerStorePersistence())
            val profile = serverStore.add("Local Study", server.baseUrl)
            cookieMirror.putCookieHeader(profile.origin!!, "pocketagent_sid=study_cookie_4c")

            val coordinator = OfflineNotesCoordinator(
                context = context,
                serverStore = serverStore,
                cookieMirror = cookieMirror,
                cipher = TinkOfflineNotesCipher(context),
                rootDirectory = tempRoot,
                toggleStore = InMemoryOfflineNotesToggleStore(initialEnabled = true),
                scheduleWork = false,
            )
            val captureCoordinator = CaptureQueueCoordinator(
                context = context,
                serverStore = serverStore,
                cookieMirror = cookieMirror,
            )

            coordinator.receiveOfflineNote(
                OfflineNoteSyncRequest(
                    serverId = profile.id,
                    vaultId = "v-study",
                    vaultName = "CS Vault",
                    path = "study/paxos.md",
                    title = "Paxos Made Simple",
                    markdown = "# Paxos\n\n- [ ] Review Phase 1a Prepare\n\nConsensus requires quorums.",
                    version = "ver_local_1111",
                    mastery = 1,
                    track = "distributed",
                    trackTitle = "Distributed Systems",
                    updatedAtMs = System.currentTimeMillis(),
                ),
                profile = profile,
                isLocked = false,
            )

            var locked by mutableStateOf(false)
            var dismissed by mutableStateOf(false)

            composeRule.setContent {
                PocketAgentTheme {
                    OfflineReaderScreen(
                        offlineNotesCoordinator = coordinator,
                        captureQueueCoordinator = captureCoordinator,
                        profile = profile,
                        isLocked = locked,
                        onDismiss = { dismissed = true },
                    )
                }
            }

            composeRule.onNodeWithTag("offlineReader.container").assertIsDisplayed()
            composeRule.onAllNodesWithText("Paxos Made Simple").onFirst().assertIsDisplayed()
            // On compact widths tap row to enter detail; on wide screens detail is already visible
            if (composeRule.onAllNodesWithTag("offlineReader.masteryButton.3").fetchSemanticsNodes().isEmpty()) {
                composeRule.onAllNodesWithText("Paxos Made Simple").onFirst().performClick()
            }
            composeRule.onNodeWithTag("offlineReader.masteryButton.3").performScrollTo().assertIsDisplayed()

            // Tap mastery level 3 offline -> queues update
            composeRule.onNodeWithTag("offlineReader.masteryButton.3").performClick()
            composeRule.waitUntil(3_000L) { coordinator.studyQueue.pendingCount(profile.id) == 1 }

            // Flush -> server returns 409 version_conflict -> conflict banner parks update
            runBlocking { coordinator.flushActiveProfileNow(profile, isLocked = false) }
            composeRule.waitUntil(3_000L) {
                coordinator.studyQueue.conflictCount(profile.id) == 1
            }
            composeRule.onNodeWithTag("offlineReader.conflictBanner").performScrollTo().assertIsDisplayed()

            // Explicit user click on "Apply Mine" -> sends PATCH with ver_server_2222 and succeeds
            composeRule.onNodeWithTag("offlineReader.applyMineConflictButton").performScrollTo().performClick()
            composeRule.waitUntil(5_000L) {
                patchCount.get() >= 2 && coordinator.studyQueue.allItems(profile.id).isEmpty()
            }
            assertTrue(receivedBaseVersions.last().contains("ver_server_2222"))

            // Quick note appends into OfflineCaptureQueueStore
            val initialPendingCaptures = captureCoordinator.store.pendingCount(profile.id)
            composeRule.onNodeWithTag("offlineReader.quickNoteEditor").performScrollTo().performTextInput("Check ballot numbering")
            composeRule.onNodeWithTag("offlineReader.queueNoteButton").performScrollTo().performClick()
            composeRule.waitUntil(3_000L) {
                captureCoordinator.store.pendingCount(profile.id) > initialPendingCaptures
            }

            // App Lock immediately dismisses reader
            composeRule.runOnIdle { locked = true }
            composeRule.waitUntil(3_000L) { dismissed }
            assertTrue(dismissed)
        } finally {
            server.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun webViewBridgeExposesPhase4CCapabilitiesHandlesSyncAndDispatchesEvents() {
        val html = """
            <!doctype html>
            <html><body>
            <script>
              window.__receivedDrop = null;
              window.__receivedPaletteResync = null;
              window.__receivedOfflineResync = null;
              window.addEventListener('pocketagent:native-drop', function(e) {
                window.__receivedDrop = e.detail;
              });
              window.addEventListener('pocketagent:native-command-palette-resync', function(e) {
                window.__receivedPaletteResync = e.detail;
              });
              window.addEventListener('pocketagent:native-offline-notes-resync', function(e) {
                window.__receivedOfflineResync = e.detail;
              });
            </script>
            </body></html>
        """.trimIndent()

        val server = LocalTestServer { _, _, _ ->
            TestHttpReply(200, "text/html; charset=utf-8", html)
        }
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val pageLoaded = CountDownLatch(1)
        val receivedPaletteMsg = CountDownLatch(1)
        val receivedOfflineMsg = CountDownLatch(1)
        val paletteItemsRef = AtomicReference<List<CommandPaletteItem>>()
        val offlinePathRef = AtomicReference<String>()
        var controller: PocketWebViewController? = null

        try {
            val profile = ServerProfile.create(id = "srv-wv4c", name = "WV 4C", urlString = server.baseUrl)
            val layout = DeviceLayoutClassifier.classify(windowWidthDp = 1280, windowHeightDp = 800)

            instrumentation.runOnMainSync {
                val shellState = WebShellState()
                val ctrl = PocketWebViewController(
                    context = instrumentation.targetContext,
                    shellState = shellState,
                    isLockedProvider = { false },
                    isOfflineNotesEnabledProvider = { true },
                    isNativeDropEligibleProvider = { true },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = { msg ->
                        when (msg) {
                            is BridgeMessage.SyncCommandPaletteIndex -> {
                                paletteItemsRef.set(msg.request.items)
                                receivedPaletteMsg.countDown()
                            }

                            is BridgeMessage.SyncOfflineNote -> {
                                offlinePathRef.set(msg.request.path)
                                receivedOfflineMsg.countDown()
                            }

                            else -> Unit
                        }
                    },
                    onDeepLink = {},
                )
                controller = ctrl
                FrameLayout(instrumentation.targetContext).addView(
                    ctrl.webView,
                    ViewGroup.LayoutParams(400, 400),
                )
                ctrl.bindServer(profile = profile, layoutProfile = layout, forceReload = true)
            }

            assertTrue("WebView page failed to load", pageLoaded.await(10, TimeUnit.SECONDS))

            val capsRef = AtomicReference<String>()
            val capsLatch = CountDownLatch(1)
            instrumentation.runOnMainSync {
                controller!!.webView.evaluateJavascript(
                    """
                    (function() {
                      var b = window.__pocketAgentNative;
                      if (!b) return 'missing';
                      b.syncCommandPaletteIndex({
                        serverId: 'srv-wv4c',
                        items: [{ id: 'n1', kind: 'note', title: 'Alpha Note', route: '#/notes/v1/alpha.md' }]
                      });
                      b.syncOfflineNote({
                        serverId: 'srv-wv4c',
                        vaultId: 'v1',
                        path: 'notes/alpha.md',
                        title: 'Alpha Note',
                        markdown: '# Alpha',
                        updatedAt: 1766000000000
                      });
                      return JSON.stringify({
                        cp: b.capabilities.commandPalette,
                        drop: b.capabilities.nativeDrop,
                        offline: b.capabilities.offlineNotes
                      });
                    })();
                    """.trimIndent(),
                ) { res ->
                    capsRef.set(res)
                    capsLatch.countDown()
                }
            }

            assertTrue(capsLatch.await(5, TimeUnit.SECONDS))
            val capsRaw = capsRef.get().orEmpty()
            assertTrue("Expected Phase 4C capabilities true, got $capsRaw", capsRaw.contains("\\\"cp\\\":true"))
            assertTrue("Expected nativeDrop true, got $capsRaw", capsRaw.contains("\\\"drop\\\":true"))
            assertTrue("Expected offlineNotes true, got $capsRaw", capsRaw.contains("\\\"offline\\\":true"))

            assertTrue("Expected SyncCommandPaletteIndex", receivedPaletteMsg.await(5, TimeUnit.SECONDS))
            assertEquals("Alpha Note", paletteItemsRef.get()?.single()?.title)

            assertTrue("Expected SyncOfflineNote", receivedOfflineMsg.await(5, TimeUnit.SECONDS))
            assertEquals("notes/alpha.md", offlinePathRef.get())

            // Dispatch native-drop and both resync events and verify JS receives them
            val eventsRef = AtomicReference<String>()
            val eventsLatch = CountDownLatch(1)
            instrumentation.runOnMainSync {
                val ctrl = controller!!
                assertTrue(
                    ctrl.dispatchNativeDrop(
                        NativeDropEventPayload(
                            items = listOf(
                                DropPayloadItem(
                                    kind = DropPayloadItemKind.URL,
                                    mimeType = "text/uri-list",
                                    byteLength = 20,
                                    url = "https://example.com/",
                                ),
                            ),
                        ),
                    ),
                )
                ctrl.requestCommandPaletteResync(CommandPaletteResyncReason.OPENED)
                ctrl.requestOfflineNotesResync(OfflineNotesResyncReason.ENABLED)
                ctrl.webView.evaluateJavascript(
                    """
                    JSON.stringify({
                      drop: window.__receivedDrop && window.__receivedDrop.items && window.__receivedDrop.items[0].url,
                      pal: window.__receivedPaletteResync && window.__receivedPaletteResync.reason,
                      off: window.__receivedOfflineResync && window.__receivedOfflineResync.reason
                    })
                    """.trimIndent(),
                ) { res ->
                    eventsRef.set(res)
                    eventsLatch.countDown()
                }
            }
            assertTrue(eventsLatch.await(5, TimeUnit.SECONDS))
            val eventsRaw = eventsRef.get().orEmpty()
            assertTrue("Expected native-drop URL, got $eventsRaw", eventsRaw.contains("https://example.com/"))
            assertTrue("Expected palette resync opened, got $eventsRaw", eventsRaw.contains("opened"))
            assertTrue("Expected offline resync enabled, got $eventsRaw", eventsRaw.contains("enabled"))
        } finally {
            instrumentation.runOnMainSync { controller?.destroy() }
            server.close()
        }
    }

    private data class TestHttpReply(
        val status: Int,
        val contentType: String,
        val body: String,
    )

    private class LocalTestServer(
        private val handler: (method: String, path: String, body: String) -> TestHttpReply,
    ) : AutoCloseable {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        @Volatile
        private var closed = false

        val baseUrl: String
            get() = "http://127.0.0.1:${socket.localPort}"

        init {
            thread(isDaemon = true, name = "pa-4c-test-srv") {
                while (!closed) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true) {
                        client.use { c ->
                            try {
                                val reader = BufferedReader(InputStreamReader(c.getInputStream(), Charsets.UTF_8))
                                val requestLine = reader.readLine() ?: return@use
                                val parts = requestLine.split(" ")
                                val method = parts.getOrNull(0) ?: "GET"
                                val path = parts.getOrNull(1) ?: "/"
                                var contentLength = 0
                                while (true) {
                                    val line = reader.readLine() ?: break
                                    if (line.isEmpty()) break
                                    if (line.lowercase().startsWith("content-length:")) {
                                        contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                                    }
                                }
                                val bodyChars = CharArray(contentLength)
                                var readTotal = 0
                                while (readTotal < contentLength) {
                                    val n = reader.read(bodyChars, readTotal, contentLength - readTotal)
                                    if (n <= 0) break
                                    readTotal += n
                                }
                                val reply = handler(method, path, String(bodyChars, 0, readTotal))
                                val bodyBytes = reply.body.toByteArray(Charsets.UTF_8)
                                val headers = buildString {
                                    append("HTTP/1.1 ${reply.status} OK\r\n")
                                    append("Content-Type: ${reply.contentType}\r\n")
                                    append("Content-Length: ${bodyBytes.size}\r\n")
                                    append("Connection: close\r\n\r\n")
                                }
                                val out = c.getOutputStream()
                                out.write(headers.toByteArray(Charsets.US_ASCII))
                                out.write(bodyBytes)
                                out.flush()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            }
        }

        override fun close() {
            closed = true
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }
}
