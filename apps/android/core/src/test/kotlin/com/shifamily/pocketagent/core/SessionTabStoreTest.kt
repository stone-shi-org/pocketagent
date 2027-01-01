package com.shifamily.pocketagent.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM unit tests for [SessionTabStore], chrome signature filtering, and [SessionTabStoreRegistry] (`PA-453`). */
class SessionTabStoreTest {

    private val profile = ServerProfile(
        id = "srv-a",
        name = "Server A",
        urlString = "https://pa-a.local",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val noopHeadless = object : HeadlessHttpTransport {
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
            error("Unexpected headless HTTP")

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = error("Unexpected SSE")
    }

    private val noopHttp = object : HttpTransport {
        override suspend fun execute(request: HttpRequest): HttpResponse = error("Unexpected HTTP")
    }

    private val noopChatService = object : NativeChatService {
        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) = emptyList<NativeChatEvent>()
        override suspend fun subscribePlannerEvents(profile: ServerProfile, chatId: String, hostId: String?, onEvent: (NativeChatEvent) -> Unit) {}
        override suspend fun sendPlannerMessage(profile: ServerProfile, chatId: String, hostId: String?, content: String, attachmentIds: List<String>, onEvent: (NativeChatEvent) -> Unit) {}
        override suspend fun queuePlannerMessage(profile: ServerProfile, chatId: String, hostId: String?, content: String, attachmentIds: List<String>) = 0
        override suspend fun resolvePlannerApproval(profile: ServerProfile, chatId: String, hostId: String?, approvalId: String, choice: NativeChatApprovalChoice, onEvent: (NativeChatEvent) -> Unit) {}
        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}
        override suspend fun resolveSessionPermission(profile: ServerProfile, sessionId: String, hostId: String?, requestId: String, choice: NativeChatApprovalChoice) {}
        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket = error("Unexpected WS")

        override suspend fun uploadAttachment(profile: ServerProfile, hostId: String?, fileName: String, mimeType: String, bytes: ByteArray) = "att-1"
        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}
    }

    private val noopTerminalWs = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ ->
        error("Unexpected terminal WS")
    }

    private fun makeRegistry(
        scope: CoroutineScope,
        maxConnectedTabs: Int = SessionTabLimits.DEFAULT_MAX_CONNECTED_TABS,
    ): SessionTabStoreRegistry = SessionTabStoreRegistry(
        chatStoreFactory = { locked, queueStore ->
            NativeChatStore(
                service = noopChatService,
                initialLocked = locked,
                promptQueueStore = queueStore,
                scope = scope,
            )
        },
        terminalStoreFactory = { locked ->
            NativeTerminalStore(
                service = NativeTerminalClient(
                    transport = noopHeadless,
                    webSocketFactory = noopTerminalWs,
                    cookieHeaderProvider = { null },
                ),
                initialLocked = locked,
                scope = scope,
            )
        },
        notesStoreFactory = { locked ->
            NativeNotesBrowserStore(
                service = NativeNotesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                offlineCache = null,
                initialLocked = locked,
                scope = scope,
            )
        },
        annotationsStoreFactory = { locked ->
            NativeAnnotationsStore(
                service = NativeAnnotationsClient(transport = noopHttp, cookieHeaderProvider = { null }),
                initialLocked = locked,
            )
        },
        docWorkspacesStoreFactory = { locked ->
            NativeDocWorkspacesStore(
                service = NativeDocWorkspacesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                initialLocked = locked,
                scope = scope,
            )
        },
        maxConnectedTabs = maxConnectedTabs,
        scope = scope,
    )

    private fun coding(id: String) = FastPathTargetSelection.CodingSession(
        sessionId = id,
        hostId = null,
        title = "Session $id",
        agentDisplayName = "Claude",
        cwd = "/repo",
        isLive = true,
    )

    @Test
    fun evictionNeverDropsTabWithDraftAttachmentQueueOrPendingLaunch() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val registry = makeRegistry(scope, maxConnectedTabs = 2)
            val store = registry.acquireStore("win-1")
            val t1 = coding("s1")
            val t2 = coding("s2")
            val t3 = coding("s3")
            val t4 = coding("s4")

            store.openPermanent(t1)
            // Stage a draft on t1 so t1 must be protected from silent eviction
            store.prefillDraftInMemory("unsent prompt", profile.id, t1.id)
            store.openPermanent(t2)
            // Stage an attachment on t2 so t2 is also protected
            store.prefillStagedAttachmentsInMemory(
                listOf(NativeChatComposerAttachment("a1", "notes.txt", "text/plain", "hi".toByteArray())),
                profile.id,
                t2.id,
            )
            // Opening t3 must NOT evict t1 or t2
            val mut3 = store.openPermanent(t3)
            assertTrue(mut3.evictedTabIds.isEmpty())
            assertTrue(store.currentState.isConnected(t1.id))
            assertTrue(store.currentState.isConnected(t2.id))
            assertTrue(store.currentState.isConnected(t3.id))

            // Opening t4 with t3 idle evicts t3, leaving protected t1 & t2 intact
            val mut4 = store.openPermanent(t4)
            assertEquals(listOf(t3.id), mut4.evictedTabIds)
            assertTrue(store.currentState.isConnected(t1.id))
            assertTrue(store.currentState.isConnected(t2.id))
            assertTrue(store.currentState.isConnected(t4.id))

            // Clearing t1's draft allows evictExcessConnectedTabsIfNeeded() to evict t1
            store.promptQueueStore.clearDraft(NativePromptSessionKey(profile.id, t1.id))
            val trim = store.evictExcessConnectedTabsIfNeeded()
            assertEquals(listOf(t1.id), trim.evictedTabIds)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun chromeSignaturesIgnoreStreamingTicksDraftKeystrokesAndPtyBufferRevision() {
        val baseChat = NativeChatUiState(
            target = coding("s1"),
            isStreaming = true,
            draftText = "hello",
            streamTick = 1L,
            timeline = listOf(NativeChatTimelineItem.Message("m1", NativeChatEntryRole.ASSISTANT, "chunk 1", isStreaming = true)),
        )
        val nextTickChat = baseChat.copy(
            draftText = "hello world",
            streamTick = 99L,
            timeline = listOf(NativeChatTimelineItem.Message("m1", NativeChatEntryRole.ASSISTANT, "chunk 1 chunk 2", isStreaming = true)),
        )
        assertEquals(
            TabChatChromeSignature.from(baseChat),
            TabChatChromeSignature.from(nextTickChat),
        )

        // Changing streaming status or pending approvals DOES change the chrome signature
        val finishedChat = nextTickChat.copy(isStreaming = false)
        assertNotEquals(
            TabChatChromeSignature.from(baseChat),
            TabChatChromeSignature.from(finishedChat),
        )

        val baseTerm = NativeTerminalUiState(
            activeSessionId = "sh1",
            title = "bash",
            cols = 100,
            rows = 30,
            bufferRevision = 1L,
            totalLineCount = 10,
        )
        val noisyTerm = baseTerm.copy(bufferRevision = 5000L, totalLineCount = 4200)
        assertEquals(
            TabTerminalChromeSignature.from(baseTerm),
            TabTerminalChromeSignature.from(noisyTerm),
        )
        val resizedTerm = noisyTerm.copy(cols = 120)
        assertNotEquals(
            TabTerminalChromeSignature.from(baseTerm),
            TabTerminalChromeSignature.from(resizedTerm),
        )
    }

    @Test
    fun registryIsolatesWindowsAndWipesAllOnEverySecurityBoundary() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val registry = makeRegistry(scope)
            val winA = registry.acquireStore("win-a")
            val winB = registry.acquireStore("win-b")
            assertEquals(2, registry.activeWindowCount)

            val t1 = coding("s1")
            val t2 = coding("s2")

            for (reason in SessionTabSecurityBoundaryReason.entries) {
                if (reason == SessionTabSecurityBoundaryReason.APP_LOCK) {
                    registry.setLocked(false)
                }
                if (reason == SessionTabSecurityBoundaryReason.LOGOUT) {
                    registry.setAuthenticated(true)
                }
                winA.openPermanent(t1)
                winA.prefillDraftInMemory("secret draft", profile.id, t1.id)
                winB.openPermanent(t2)
                assertEquals(1, winA.currentState.tabs.size)
                assertEquals(1, winB.currentState.tabs.size)

                registry.wipeAllForSecurityBoundary(reason)

                assertTrue("Window A tabs must wipe on $reason", winA.currentState.tabs.isEmpty())
                assertTrue("Window B tabs must wipe on $reason", winB.currentState.tabs.isEmpty())
                assertEquals(0, winA.pooledChatStoreCount)
                assertEquals(0, winB.pooledChatStoreCount)
                assertEquals("", winA.promptQueueStore.draft(NativePromptSessionKey(profile.id, t1.id)))
                // Restore auth/lock for next iteration
                if (reason == SessionTabSecurityBoundaryReason.APP_LOCK) registry.setLocked(false)
                if (reason == SessionTabSecurityBoundaryReason.LOGOUT) registry.setAuthenticated(true)
            }

            registry.releaseStore("win-a")
            assertEquals(1, registry.activeWindowCount)
            delay(10)
        } finally {
            scope.cancel()
        }
    }
}
