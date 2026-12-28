package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativePromptQueueStoreTest {

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Dev Box",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val keyA = NativePromptSessionKey(profileId = "srv-1", targetId = "planner:local:chat-a")
    private val keyB = NativePromptSessionKey(profileId = "srv-1", targetId = "session:local:sess-b")

    @Test
    fun perSessionDraftRecoveryAndBoundedEvictionAndAppLockWipe() {
        var now = 1_000L
        val store = NativePromptQueueStore(clockMs = { now })

        // Save, recover, update, and clear drafts independently per session
        store.saveDraft("Draft for chat A", keyA)
        now += 10
        store.saveDraft("Draft for session B", keyB)
        assertTrue(store.hasDraft(keyA))
        assertEquals("Draft for chat A", store.draft(keyA))
        assertEquals("Draft for session B", store.draft(keyB))
        assertEquals(2, store.draftCount)

        // Whitespace-only clears draft
        store.saveDraft("   \n  ", keyA)
        assertFalse(store.hasDraft(keyA))
        assertEquals("", store.draft(keyA))

        // Bounded at MAX_STORED_DRAFT_SESSIONS (32), evicting oldest LRU
        for (i in 1..40) {
            now += 10
            store.saveDraft(
                "Draft $i",
                NativePromptSessionKey("srv-1", "chat-$i"),
                nowEpochMs = now,
            )
        }
        assertEquals(NativePromptQueueStore.MAX_STORED_DRAFT_SESSIONS, store.draftCount)
        assertFalse(store.hasDraft(NativePromptSessionKey("srv-1", "chat-1")))
        assertTrue(store.hasDraft(NativePromptSessionKey("srv-1", "chat-40")))

        // App Lock wipes immediately and rejects new writes while locked
        store.setLocked(true)
        assertEquals(0, store.draftCount)
        assertEquals("", store.draft(NativePromptSessionKey("srv-1", "chat-40")))
        store.saveDraft("Should not save while locked", keyA)
        assertEquals(0, store.draftCount)

        // Unlocking does NOT resurrect wiped drafts
        store.setLocked(false)
        assertEquals(0, store.draftCount)
        assertEquals("", store.draft(keyA))
    }

    @Test
    fun logoutServerSwitchAndDeleteWipeDraftsAndQueuesImmediately() {
        val store = NativePromptQueueStore()
        store.saveDraft("unsent draft", keyA)
        store.enqueueSessionLocalFollowUp("queued prompt", keyB)
        assertEquals(1, store.draftCount)
        assertEquals(1, store.queuedCount(keyB))

        store.setAuthenticated(false)
        assertEquals(0, store.draftCount)
        assertEquals(0, store.queuedCount(keyB))

        store.saveDraft("unsent draft 2", keyA)
        store.enqueueSessionLocalFollowUp("queued prompt 2", keyB)
        store.handleServerSwitched()
        assertEquals(0, store.draftCount)
        assertEquals(0, store.queuedCount(keyB))

        store.saveDraft("unsent draft 3", keyA)
        store.enqueueSessionLocalFollowUp("queued prompt 3", keyB)
        store.handleServerDeleted()
        assertEquals(0, store.draftCount)
        assertEquals(0, store.queuedCount(keyB))
    }

    @Test
    fun localFollowUpQueueSupportsEditReorderCancelCapAndIndexRestore() = runTest {
        val store = NativePromptQueueStore()
        val first = store.enqueueSessionLocalFollowUp("First follow-up", keyB, id = "f1")
        val second = store.enqueueSessionLocalFollowUp("Second follow-up", keyB, id = "f2")
        val third = store.enqueueSessionLocalFollowUp("Third follow-up", keyB, id = "f3")
        assertEquals(listOf("f1", "f2", "f3"), store.queuedPrompts(keyB).map { it.id })
        assertEquals(listOf(1, 2, 3), store.queuedPrompts(keyB).map { it.position })

        // Edit in place
        store.editQueuedPrompt(second.id, "Second edited", keyB)
        assertEquals("Second edited", store.queuedPrompts(keyB)[1].text)

        // Reorder UP & DOWN
        assertFalse(store.canMove(first.id, NativePromptQueueMoveDirection.UP, keyB))
        assertTrue(store.canMove(second.id, NativePromptQueueMoveDirection.UP, keyB))
        store.moveQueuedPrompt(second.id, NativePromptQueueMoveDirection.UP, keyB)
        assertEquals(listOf("f2", "f1", "f3"), store.queuedPrompts(keyB).map { it.id })
        assertEquals(listOf(1, 2, 3), store.queuedPrompts(keyB).map { it.position })

        // Cancel middle
        store.cancelQueuedPrompt(first.id, keyB)
        assertEquals(listOf("f2", "f3"), store.queuedPrompts(keyB).map { it.id })

        // Pop earliest with index, then restore on send failure preserving original head slot
        val popped = store.takeNextLocalFollowUpWithIndex(keyB)!!
        assertEquals("f2", popped.first.id)
        assertEquals(0, popped.second)
        assertEquals(listOf("f3"), store.queuedPrompts(keyB).map { it.id })

        store.restoreLocalFollowUp(popped.first, popped.second, keyB)
        assertEquals(listOf("f2", "f3"), store.queuedPrompts(keyB).map { it.id })

        // Cap enforcement at MAX_LOCAL_FOLLOW_UPS_PER_SESSION (10)
        for (i in 3..NativePromptQueueStore.MAX_LOCAL_FOLLOW_UPS_PER_SESSION) {
            store.enqueueSessionLocalFollowUp("Item $i", keyB, id = "extra-$i")
        }
        try {
            store.enqueueSessionLocalFollowUp("Overflow", keyB)
            fail("Expected MutationUnsupported cap error")
        } catch (_: NativePromptQueueError.MutationUnsupported) {
            // expected
        }
    }

    @Test
    fun plannerServerRewriteRollsBackTailToHeadOnCancelAndEnqueueFailure() = runTest {
        val store = NativePromptQueueStore()
        val serverQueue = mutableListOf(
            NativeQueuedPromptSummary(id = "q1", text = "Step 1"),
            NativeQueuedPromptSummary(id = "q2", text = "Step 2"),
            NativeQueuedPromptSummary(id = "q3", text = "Step 3"),
        )
        store.applyPlannerQueueSnapshot(serverQueue, keyA)

        // 1. Cancel failure midway (after cancelling q3, cancelling q2 throws) -> rolls back q3 in order!
        var seq = 10
        val cancelCalls = mutableListOf<String>()
        try {
            store.editQueuedPrompt(
                itemId = "q1",
                newText = "Step 1 edited",
                key = keyA,
                cancelServerPrompt = { id ->
                    cancelCalls.add(id)
                    if (id == "q2") throw IllegalStateException("network blip")
                    serverQueue.removeAll { it.id == id }
                },
                enqueueServerPrompt = { text ->
                    seq += 1
                    serverQueue.add(NativeQueuedPromptSummary(id = "q$seq", text = text))
                    serverQueue.toList()
                },
            )
            fail("Expected failure")
        } catch (_: IllegalStateException) {
            // expected
        }
        // Tail-to-head cancel order: q3 first, then q2 failed
        assertEquals(listOf("q3", "q2"), cancelCalls)
        // Rollback restored q3 so server queue stays [Step 1, Step 2, Step 3]
        assertEquals(listOf("Step 1", "Step 2", "Step 3"), serverQueue.map { it.text })
        assertEquals(listOf("Step 1", "Step 2", "Step 3"), store.queuedPrompts(keyA).map { it.text })

        // 2. Re-enqueue failure when even rollback fails -> preserves unrestored prompt text as in-memory draft!
        store.applyPlannerQueueSnapshot(
            listOf(
                NativeQueuedPromptSummary(id = "p1", text = "Alpha"),
                NativeQueuedPromptSummary(id = "p2", text = "Beta"),
            ),
            keyA,
        )
        try {
            store.moveQueuedPrompt(
                itemId = "p2",
                direction = NativePromptQueueMoveDirection.UP,
                key = keyA,
                cancelServerPrompt = { /* succeeds */ },
                enqueueServerPrompt = { throw IllegalStateException("server 503") },
            )
            fail("Expected failure")
        } catch (_: IllegalStateException) {
            // expected
        }
        val rescuedDraft = store.draft(keyA)
        assertTrue("Expected unrestored prompts rescued to draft, got '$rescuedDraft'", rescuedDraft.contains("Beta"))
        assertTrue(rescuedDraft.contains("Alpha"))
    }

    @Test
    fun appLockWipeReasonPreservedAcrossClearAllRestoresServerWithoutRetainingLocalState() = runTest {
        val store = NativePromptQueueStore()
        store.applyPlannerQueueSnapshot(
            listOf(
                NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
                NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
            ),
            keyA,
        )

        val cancelGate = CompletableDeferred<Unit>()
        val cancelStarted = CompletableDeferred<Unit>()
        val restoredTexts = mutableListOf<String>()

        val editJob = launch {
            store.editQueuedPrompt(
                itemId = "p1",
                newText = "Prompt One Edited",
                key = keyA,
                cancelServerPrompt = { id ->
                    if (id == "p1") {
                        cancelStarted.complete(Unit)
                        cancelGate.await()
                    }
                },
                enqueueServerPrompt = { text ->
                    restoredTexts.add(text)
                    listOf(NativeQueuedPromptSummary(id = "restored-${restoredTexts.size}", text = text))
                },
            )
        }

        // Wait until tail (p2) was cancelled and p1 cancel is in-flight
        cancelStarted.await()
        // Engage App Lock AND trigger follow-on clearAll() while locked -> APP_LOCK reason MUST be preserved!
        store.setLocked(true)
        store.clearAll()
        cancelGate.complete(Unit)
        editJob.join()

        // Best-effort server restore ran for cancelled p2 & p1, while local RAM stays 100% wiped!
        assertEquals(listOf("Prompt One", "Prompt Two"), restoredTexts)
        assertEquals(0, store.draftCount)
        assertTrue(store.queuedPrompts(keyA).isEmpty())
    }

    @Test
    fun logoutDuringInFlightRewriteNeverRestoresOntoLoggedOutServer() = runTest {
        val store = NativePromptQueueStore()
        store.applyPlannerQueueSnapshot(
            listOf(
                NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
                NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
            ),
            keyA,
        )

        val cancelGate = CompletableDeferred<Unit>()
        val cancelStarted = CompletableDeferred<Unit>()
        val restoredTexts = mutableListOf<String>()

        val editJob = launch {
            store.editQueuedPrompt(
                itemId = "p1",
                newText = "Prompt One Edited",
                key = keyA,
                cancelServerPrompt = { id ->
                    if (id == "p1") {
                        cancelStarted.complete(Unit)
                        cancelGate.await()
                    }
                },
                enqueueServerPrompt = { text ->
                    restoredTexts.add(text)
                    emptyList()
                },
            )
        }

        cancelStarted.await()
        // Logout / server switch uses WipeReason.OTHER -> MUST NOT enqueue onto server!
        store.handleServerSwitched()
        cancelGate.complete(Unit)
        editJob.join()

        assertTrue("Logout/server-switch must never re-enqueue cancelled prompts", restoredTexts.isEmpty())
        assertEquals(0, store.draftCount)
        assertTrue(store.queuedPrompts(keyA).isEmpty())
    }

    @Test
    fun nativeChatStorePerConnectionReplayFlushGuardNeverFlushesBeforeAttachedOrOnReplay() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-1",
            hostId = null,
            title = "Code Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        var onFrameCallback: ((NativeStructuredWSFrame) -> Unit)? = null
        var onClosedCallback: ((NativeChatError?) -> Unit)? = null
        val sentPrompts = mutableListOf<String>()
        var failNextSend = false

        val fakeService = object : StubChatService() {
            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                onFrameCallback = onFrame
                onClosedCallback = onClosed
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        if (failNextSend) {
                            failNextSend = false
                            throw IllegalStateException("ws closed")
                        }
                        sentPrompts.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() = Unit
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()

        // 1. Mark session running and enqueue a mid-turn local follow-up
        onFrameCallback!!.invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = true,
                epoch = "ep-1",
                replayEvents = emptyList(),
                pendingPermissions = emptyList(),
            ),
        )
        advanceUntilIdle()
        assertTrue(chatStore.currentState.isStreaming)

        chatStore.updateDraftText("Follow-up after turn")
        chatStore.sendDraft(profile)
        advanceUntilIdle()
        assertTrue("Mid-turn draft must queue locally instead of sending immediately", sentPrompts.isEmpty())
        assertEquals(1, chatStore.currentState.queuedPrompts.size)

        // 2. Replayed TurnComplete inside Attached.replayEvents MUST NOT flush the queued follow-up!
        onFrameCallback.invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = true,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(
                        seq = 2,
                        event = NativeChatEvent.TurnComplete(),
                    ),
                ),
                pendingPermissions = emptyList(),
            ),
        )
        advanceUntilIdle()
        assertTrue("Replayed TurnComplete must NOT flush follow-up", sentPrompts.isEmpty())
        assertEquals(1, chatStore.currentState.queuedPrompts.size)

        // 3. Simulate send failure on live idle TurnComplete -> follow-up restored back to slot 0!
        failNextSend = true
        onFrameCallback.invoke(
            NativeStructuredWSFrame.AgentEvent(
                seq = 3,
                event = NativeChatEvent.TurnComplete(),
            ),
        )
        advanceUntilIdle()
        assertTrue(sentPrompts.isEmpty())
        assertEquals(
            listOf("Follow-up after turn"),
            chatStore.currentState.queuedPrompts.map { it.text },
        )

        // 4. Subsequent live idle TurnComplete flushes the restored follow-up once!
        onFrameCallback.invoke(
            NativeStructuredWSFrame.AgentEvent(
                seq = 4,
                event = NativeChatEvent.TurnComplete(),
            ),
        )
        advanceUntilIdle()
        assertEquals(listOf("Follow-up after turn"), sentPrompts)
        assertTrue(chatStore.currentState.queuedPrompts.isEmpty())

        // 5. Draft recovery across accidental navigation & immediate wipe on App Lock
        chatStore.updateDraftText("Unsent work in progress")
        chatStore.disconnectStreamsForDisappear(target.id)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()
        assertEquals("Unsent work in progress", chatStore.currentState.draftText)
        assertTrue(chatStore.currentState.draftRecoveredBanner)

        chatStore.setLocked(true)
        assertEquals("", chatStore.currentState.draftText)
        assertFalse(chatStore.currentState.draftRecoveredBanner)
        chatStore.setLocked(false)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()
        assertEquals("", chatStore.currentState.draftText)
        assertFalse(chatStore.currentState.draftRecoveredBanner)
    }

    @Test
    fun nativeChatStoreDefersSocketCloseDuringSessionServerEditOnAppLockRestore() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-2",
            hostId = null,
            title = "Code Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        var onFrameCallback: ((NativeStructuredWSFrame) -> Unit)? = null
        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()
        var socketClosedCount = 0
        var restoreSawClosedSocket = false
        val restoredPrompts = mutableListOf<String>()

        val fakeService = object : StubChatService() {
            override suspend fun cancelSessionQueuedPrompt(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                promptId: String,
            ) {
                cancelStarted.complete(Unit)
                cancelGate.await()
            }

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                onFrameCallback = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        if (socketClosedCount > 0) {
                            restoreSawClosedSocket = true
                        }
                        restoredPrompts.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() {
                        socketClosedCount += 1
                    }
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()

        onFrameCallback!!.invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = true,
                epoch = "ep-1",
                replayEvents = emptyList(),
                pendingPermissions = emptyList(),
            ),
        )
        onFrameCallback.invoke(
            NativeStructuredWSFrame.PromptQueued(
                promptId = "srv-p1",
                position = 1,
                treeRoot = "/repo",
                text = "Original server prompt",
            ),
        )
        advanceUntilIdle()
        assertEquals(1, chatStore.currentState.queuedPrompts.size)

        val editTask = async {
            chatStore.editQueuedPrompt("srv-p1", "Edited server prompt", profile)
        }
        cancelStarted.await()
        // App Lock engages mid-cancel: socket MUST stay open for server restore, then close in finally!
        chatStore.setLocked(true)
        assertEquals("Socket close must be deferred while SessionServer edit restores", 0, socketClosedCount)
        cancelGate.complete(Unit)
        editTask.await()

        assertFalse("Server restore must execute before socket closes", restoreSawClosedSocket)
        assertEquals(listOf("Original server prompt"), restoredPrompts)
        assertEquals("Deferred socket must close immediately after restore finishes", 1, socketClosedCount)
        assertTrue(chatStore.currentState.queuedPrompts.isEmpty())
        assertEquals("", chatStore.currentState.draftText)
    }

    @Test
    fun plannerServerEditSurvivesCallerCancellationWithoutAppLockAndCompletes() = runTest {
        val store = NativePromptQueueStore()
        val serverQueue = mutableListOf(
            NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
            NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
        )
        store.applyPlannerQueueSnapshot(serverQueue, keyA)

        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()
        var seq = 10

        val editJob = launch {
            store.editQueuedPrompt(
                itemId = "p1",
                newText = "Prompt One Edited",
                key = keyA,
                cancelServerPrompt = { id ->
                    if (id == "p1") {
                        cancelStarted.complete(Unit)
                        cancelGate.await()
                    }
                    serverQueue.removeAll { it.id == id }
                },
                enqueueServerPrompt = { text ->
                    seq += 1
                    serverQueue.add(NativeQueuedPromptSummary(id = "p$seq", text = text))
                    serverQueue.toList()
                },
            )
        }

        cancelStarted.await()
        // Simulate navigating away from NativeChatScreen (caller scope cancelled, NO App Lock).
        editJob.cancel()
        cancelGate.complete(Unit)
        editJob.join()

        assertEquals(listOf("Prompt One Edited", "Prompt Two"), serverQueue.map { it.text })
        assertEquals(listOf("Prompt One Edited", "Prompt Two"), store.queuedPrompts(keyA).map { it.text })
        assertFalse(store.isMutatingQueue)
    }

    @Test
    fun plannerServerEditCallerCancellationWithAppLockRestoresAllIncludingInFlightAndWipesLocal() = runTest {
        val store = NativePromptQueueStore()
        val serverQueue = mutableListOf(
            NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
            NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
        )
        store.applyPlannerQueueSnapshot(serverQueue, keyA)

        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()
        var seq = 10

        val editJob = launch {
            store.editQueuedPrompt(
                itemId = "p1",
                newText = "Prompt One Edited",
                key = keyA,
                cancelServerPrompt = { id ->
                    if (id == "p1") {
                        cancelStarted.complete(Unit)
                        cancelGate.await()
                    }
                    serverQueue.removeAll { it.id == id }
                },
                enqueueServerPrompt = { text ->
                    // Real cancellation-checking suspension point (must NOT throw CancellationException on restore!)
                    yield()
                    seq += 1
                    serverQueue.add(NativeQueuedPromptSummary(id = "r$seq", text = text))
                    serverQueue.toList()
                },
            )
        }

        cancelStarted.await()
        // Both App Lock wipe AND caller coroutine cancellation happen while p1 cancel is in flight.
        store.setLocked(true)
        editJob.cancel()
        cancelGate.complete(Unit)
        editJob.join()

        // Both p1 (in-flight when cancelled) and p2 (already cancelled) are restored in FIFO order.
        assertEquals(listOf("Prompt One", "Prompt Two"), serverQueue.map { it.text })
        assertEquals(0, store.draftCount)
        assertTrue(store.queuedPrompts(keyA).isEmpty())
        assertFalse(store.isMutatingQueue)
    }

    @Test
    fun plannerServerEditCallerCancellationWithAppLockDuringEnqueueRestoresAllWithoutLosingPrompts() = runTest {
        // Case A: first re-enqueue fails after App Lock + cancel -> restores original [p1, p2].
        run {
            val store = NativePromptQueueStore()
            val serverQueue = mutableListOf(
                NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
                NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
            )
            store.applyPlannerQueueSnapshot(serverQueue, keyA)

            val firstEnqueueStarted = CompletableDeferred<Unit>()
            val firstEnqueueGate = CompletableDeferred<Unit>()
            var attempt = 0

            val editJob = launch {
                runCatching {
                    store.editQueuedPrompt(
                        itemId = "p1",
                        newText = "Prompt One Edited",
                        key = keyA,
                        cancelServerPrompt = { id -> serverQueue.removeAll { it.id == id } },
                        enqueueServerPrompt = { text ->
                            attempt += 1
                            if (attempt == 1) {
                                firstEnqueueStarted.complete(Unit)
                                firstEnqueueGate.await()
                                throw IllegalStateException("transient 502")
                            }
                            serverQueue.add(NativeQueuedPromptSummary(id = "r$attempt", text = text))
                            serverQueue.toList()
                        },
                    )
                }
            }

            firstEnqueueStarted.await()
            store.setLocked(true)
            editJob.cancel()
            firstEnqueueGate.complete(Unit)
            editJob.join()

            assertEquals(listOf("Prompt One", "Prompt Two"), serverQueue.map { it.text })
            assertEquals(0, store.draftCount)
            assertTrue(store.queuedPrompts(keyA).isEmpty())
        }

        // Case B: first re-enqueue succeeds after App Lock + cancel -> restores remaining [p2].
        run {
            val store = NativePromptQueueStore()
            val serverQueue = mutableListOf(
                NativeQueuedPromptSummary(id = "p1", text = "Prompt One"),
                NativeQueuedPromptSummary(id = "p2", text = "Prompt Two"),
            )
            store.applyPlannerQueueSnapshot(serverQueue, keyA)

            val firstEnqueueStarted = CompletableDeferred<Unit>()
            val firstEnqueueGate = CompletableDeferred<Unit>()
            var attempt = 0

            val editJob = launch {
                store.editQueuedPrompt(
                    itemId = "p1",
                    newText = "Prompt One Edited",
                    key = keyA,
                    cancelServerPrompt = { id -> serverQueue.removeAll { it.id == id } },
                    enqueueServerPrompt = { text ->
                        attempt += 1
                        if (attempt == 1) {
                            firstEnqueueStarted.complete(Unit)
                            firstEnqueueGate.await()
                        }
                        serverQueue.add(NativeQueuedPromptSummary(id = "r$attempt", text = text))
                        serverQueue.toList()
                    },
                )
            }

            firstEnqueueStarted.await()
            store.setLocked(true)
            editJob.cancel()
            firstEnqueueGate.complete(Unit)
            editJob.join()

            assertEquals(listOf("Prompt One Edited", "Prompt Two"), serverQueue.map { it.text })
            assertEquals(0, store.draftCount)
            assertTrue(store.queuedPrompts(keyA).isEmpty())
        }
    }

    @Test
    fun plannerServerReorderSurvivesCallerCancellationWithAndWithoutAppLock() = runTest {
        // Without App Lock -> completes reorder.
        run {
            val store = NativePromptQueueStore()
            val serverQueue = mutableListOf(
                NativeQueuedPromptSummary(id = "p1", text = "First"),
                NativeQueuedPromptSummary(id = "p2", text = "Second"),
            )
            store.applyPlannerQueueSnapshot(serverQueue, keyA)
            val started = CompletableDeferred<Unit>()
            val gate = CompletableDeferred<Unit>()
            var seq = 0

            val moveJob = launch {
                store.moveQueuedPrompt(
                    itemId = "p2",
                    direction = NativePromptQueueMoveDirection.UP,
                    key = keyA,
                    cancelServerPrompt = { id ->
                        if (id == "p1") {
                            started.complete(Unit)
                            gate.await()
                        }
                        serverQueue.removeAll { it.id == id }
                    },
                    enqueueServerPrompt = { text ->
                        seq += 1
                        serverQueue.add(NativeQueuedPromptSummary(id = "m$seq", text = text))
                        serverQueue.toList()
                    },
                )
            }

            started.await()
            moveJob.cancel()
            gate.complete(Unit)
            moveJob.join()

            assertEquals(listOf("Second", "First"), serverQueue.map { it.text })
            assertFalse(store.isMutatingQueue)
        }

        // With App Lock -> restores original order and wipes local RAM.
        run {
            val store = NativePromptQueueStore()
            val serverQueue = mutableListOf(
                NativeQueuedPromptSummary(id = "p1", text = "First"),
                NativeQueuedPromptSummary(id = "p2", text = "Second"),
            )
            store.applyPlannerQueueSnapshot(serverQueue, keyA)
            val started = CompletableDeferred<Unit>()
            val gate = CompletableDeferred<Unit>()
            var seq = 0

            val moveJob = launch {
                store.moveQueuedPrompt(
                    itemId = "p2",
                    direction = NativePromptQueueMoveDirection.UP,
                    key = keyA,
                    cancelServerPrompt = { id ->
                        if (id == "p1") {
                            started.complete(Unit)
                            gate.await()
                        }
                        serverQueue.removeAll { it.id == id }
                    },
                    enqueueServerPrompt = { text ->
                        seq += 1
                        serverQueue.add(NativeQueuedPromptSummary(id = "r$seq", text = text))
                        serverQueue.toList()
                    },
                )
            }

            started.await()
            store.setLocked(true)
            moveJob.cancel()
            gate.complete(Unit)
            moveJob.join()

            assertEquals(listOf("First", "Second"), serverQueue.map { it.text })
            assertTrue(store.queuedPrompts(keyA).isEmpty())
            assertFalse(store.isMutatingQueue)
        }
    }

    @Test
    fun sessionServerEditSurvivesCancellationAndSwitchingToAnotherSessionOnSameProfile() = runTest {
        val targetA = FastPathTargetSelection.CodingSession(
            sessionId = "sess-a",
            hostId = null,
            title = "Session A",
            agentDisplayName = "Claude Code",
            cwd = "/repo-a",
            isLive = true,
        )
        val targetB = FastPathTargetSelection.CodingSession(
            sessionId = "sess-b",
            hostId = null,
            title = "Session B",
            agentDisplayName = "Claude Code",
            cwd = "/repo-b",
            isLive = true,
        )
        val frameCallbacks = mutableMapOf<String, (NativeStructuredWSFrame) -> Unit>()
        val sentBySession = mutableMapOf<String, MutableList<String>>()
        val closedBySession = mutableMapOf<String, Int>()
        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()

        val fakeService = object : StubChatService() {
            override suspend fun cancelSessionQueuedPrompt(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                promptId: String,
            ) {
                cancelStarted.complete(Unit)
                cancelGate.await()
            }

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                frameCallbacks[sessionId] = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        assertEquals("Socket for $sessionId must stay open during deferred edit", 0, closedBySession[sessionId] ?: 0)
                        sentBySession.getOrPut(sessionId) { mutableListOf() }.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() {
                        closedBySession[sessionId] = (closedBySession[sessionId] ?: 0) + 1
                    }
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = targetA, profile = profile)
        advanceUntilIdle()
        frameCallbacks["sess-a"]!!.invoke(
            NativeStructuredWSFrame.Attached("running", true, "ep-1", emptyList(), emptyList()),
        )
        frameCallbacks["sess-a"]!!.invoke(
            NativeStructuredWSFrame.PromptQueued("srv-a1", 1, "/repo-a", text = "Original A"),
        )
        advanceUntilIdle()

        // Launch via a disposable child scope simulating NativeChatScreen's rememberCoroutineScope.
        val screenScope = CoroutineScope(coroutineContext + SupervisorJob())
        val editJob = screenScope.launch {
            chatStore.editQueuedPrompt("srv-a1", "Edited A", profile)
        }
        cancelStarted.await()

        // Navigate away from Session A, dispose screen scope, AND open Session B on same profile.
        screenScope.cancel()
        chatStore.disconnectStreamsForDisappear(targetA.id)
        chatStore.open(target = targetB, profile = profile)
        advanceUntilIdle()

        assertEquals("Session A socket must remain open until edit completes", 0, closedBySession["sess-a"] ?: 0)
        cancelGate.complete(Unit)
        editJob.join()
        advanceUntilIdle()

        assertEquals(listOf("Edited A"), sentBySession["sess-a"])
        assertTrue("Edited A must never be sent to Session B's socket", sentBySession["sess-b"].isNullOrEmpty())
        assertEquals("Session A deferred socket must close once after edit completes", 1, closedBySession["sess-a"])
        assertEquals("Session B socket must remain open", 0, closedBySession["sess-b"] ?: 0)
    }

    @Test
    fun sessionServerEditSurvivesCallerCancellationWithDuplicateAppLockAndRestoresBeforeClose() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-lock",
            hostId = null,
            title = "Code Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        var capturedFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()
        var closedCount = 0
        val restored = mutableListOf<String>()

        val fakeService = object : StubChatService() {
            override suspend fun cancelSessionQueuedPrompt(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                promptId: String,
            ) {
                cancelStarted.complete(Unit)
                cancelGate.await()
            }

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                capturedFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        assertEquals("Socket must still be open during restore", 0, closedCount)
                        restored.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() {
                        closedCount += 1
                    }
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()
        capturedFrame!!.invoke(NativeStructuredWSFrame.Attached("running", true, "ep-1", emptyList(), emptyList()))
        capturedFrame.invoke(NativeStructuredWSFrame.PromptQueued("srv-1", 1, "/repo", text = "Keep me"))
        advanceUntilIdle()

        val editJob = launch {
            chatStore.editQueuedPrompt("srv-1", "New text", profile)
        }
        cancelStarted.await()

        // Duplicate setLocked(true) (Collector A + Collector B) AND caller cancellation.
        chatStore.setLocked(true)
        chatStore.setLocked(true)
        editJob.cancel()
        assertEquals("Duplicate setLocked(true) must not close deferred edit socket prematurely", 0, closedCount)

        cancelGate.complete(Unit)
        editJob.join()

        assertEquals(listOf("Keep me"), restored)
        assertEquals(1, closedCount)
        assertTrue(chatStore.currentState.queuedPrompts.isEmpty())
    }

    @Test
    fun sessionServerEditLogoutAfterNavigationAwayClosesDeferredSocketAndNeverRestores() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-logout",
            hostId = null,
            title = "Code Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        var capturedFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val cancelStarted = CompletableDeferred<Unit>()
        val cancelGate = CompletableDeferred<Unit>()
        var closedCount = 0
        val sent = mutableListOf<String>()

        val fakeService = object : StubChatService() {
            override suspend fun cancelSessionQueuedPrompt(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                promptId: String,
            ) {
                cancelStarted.complete(Unit)
                cancelGate.await()
            }

            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                capturedFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        sent.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() {
                        closedCount += 1
                    }
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()
        capturedFrame!!.invoke(NativeStructuredWSFrame.Attached("running", true, "ep-1", emptyList(), emptyList()))
        capturedFrame.invoke(NativeStructuredWSFrame.PromptQueued("srv-1", 1, "/repo", text = "Secret prompt"))
        advanceUntilIdle()

        val job = chatStore.launchEditQueuedPrompt("srv-1", "Edited secret", profile)
        cancelStarted.await()

        chatStore.disconnectStreamsForDisappear(target.id)
        assertEquals(0, closedCount)

        // Logout must immediately close deferred socket and suppress any re-enqueue.
        chatStore.setAuthenticated(false)
        assertEquals(1, closedCount)

        cancelGate.complete(Unit)
        job.join()

        assertTrue("Must never re-enqueue onto logged-out server", sent.isEmpty())
        assertEquals(1, closedCount)
    }

    @Test
    fun promptQueuedWithoutTextNeverMisattributesPriorSubmissionAndPreservesKnownText() = runTest {
        val target = FastPathTargetSelection.CodingSession(
            sessionId = "sess-text",
            hostId = null,
            title = "Code Session",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        var capturedFrame: ((NativeStructuredWSFrame) -> Unit)? = null
        val sent = mutableListOf<String>()

        val fakeService = object : StubChatService() {
            override suspend fun connectStructuredSession(
                profile: ServerProfile,
                sessionId: String,
                hostId: String?,
                afterSeq: Int?,
                epoch: String?,
                onFrame: (NativeStructuredWSFrame) -> Unit,
                onClosed: (NativeChatError?) -> Unit,
            ): NativeStructuredSessionSocket {
                capturedFrame = onFrame
                return object : NativeStructuredSessionSocket {
                    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                        sent.add(text)
                    }

                    override suspend fun sendInterrupt() = Unit
                    override fun close() = Unit
                }
            }
        }

        val chatStore = NativeChatStore(service = fakeService, scope = this)
        chatStore.open(target = target, profile = profile)
        advanceUntilIdle()
        capturedFrame!!.invoke(NativeStructuredWSFrame.Attached("running", false, "ep-1", emptyList(), emptyList()))
        advanceUntilIdle()

        // 1. Submit "Prompt A" while idle -> starts running immediately (no prompt_queued).
        chatStore.updateDraftText("Prompt A")
        chatStore.sendDraft(profile)
        advanceUntilIdle()
        assertEquals(listOf("Prompt A"), sent)

        // 2. An unrelated prompt_queued frame arrives without text (e.g. another tab or replay).
        //    It must NOT inherit "Prompt A" and must NOT be editable.
        capturedFrame.invoke(
            NativeStructuredWSFrame.PromptQueued("srv-other", position = 1, treeRoot = "/repo", text = null),
        )
        advanceUntilIdle()
        val other = chatStore.currentState.queuedPrompts.single { it.id == "srv-other" }
        assertEquals("", other.text)
        assertFalse("Unknown-text queued prompt must disable in-place edit", other.canEdit)

        // 3. A prompt_queued frame with explicit text is stored and editable; a subsequent
        //    text-less position update preserves that known text even after another submission.
        capturedFrame.invoke(
            NativeStructuredWSFrame.PromptQueued("srv-known", position = 2, treeRoot = "/repo", text = "Real prompt"),
        )
        capturedFrame.invoke(NativeStructuredWSFrame.AgentEvent(seq = 1, event = NativeChatEvent.TurnComplete()))
        advanceUntilIdle()
        chatStore.updateDraftText("Prompt B")
        chatStore.sendDraft(profile)
        advanceUntilIdle()
        capturedFrame.invoke(
            NativeStructuredWSFrame.PromptQueued("srv-known", position = 1, treeRoot = "/repo", text = null),
        )
        advanceUntilIdle()
        val known = chatStore.currentState.queuedPrompts.single { it.id == "srv-known" }
        assertEquals("Real prompt", known.text)
        assertTrue(known.canEdit)
    }

    private open class StubChatService : NativeChatService {
        private val hold = CompletableDeferred<Unit>()
        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection): List<NativeChatEvent> =
            emptyList()

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {
            hold.await()
        }

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) = Unit

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ): Int = 0

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) = Unit

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) = Unit
        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) = Unit

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket = object : NativeStructuredSessionSocket {
            override suspend fun sendPrompt(text: String, attachmentIds: List<String>) = Unit
            override suspend fun sendInterrupt() = Unit
            override fun close() = Unit
        }

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ): String = "att-1"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) = Unit
    }
}
