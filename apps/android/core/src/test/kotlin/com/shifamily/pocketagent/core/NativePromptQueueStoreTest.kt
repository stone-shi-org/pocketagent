package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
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
