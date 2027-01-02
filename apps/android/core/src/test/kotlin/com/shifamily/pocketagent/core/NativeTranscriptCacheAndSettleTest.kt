package com.shifamily.pocketagent.core

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeTranscriptCacheAndSettleTest {

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Test",
        urlString = "https://pocket.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1L,
    )

    private class DummySocket : NativeStructuredSessionSocket {
        override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {}
        override suspend fun sendInterrupt() {}
        override suspend fun sendPermission(
            requestId: String,
            choice: NativeChatApprovalChoice,
            message: String?,
            answer: NativeChatQuestionAnswer?,
        ) {}
        override fun close() {}
    }

    private class CachingFakeChatService : NativeChatService {
        var historyCalls = 0
        var historyEvents: List<NativeChatEvent> = emptyList()
        var historyError: NativeChatError? = null
        var lastAfterSeq: Int? = null
        var lastEpoch: String? = null
        var onFrame: ((NativeStructuredWSFrame) -> Unit)? = null

        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection): List<NativeChatEvent> {
            historyCalls += 1
            historyError?.let { throw it }
            return historyEvents
        }

        override suspend fun fetchHistoryWithMetadata(
            profile: ServerProfile,
            target: FastPathTargetSelection,
            historyWindow: NativeChatHistoryWindow?,
        ): ParsedHistoryResponse {
            historyCalls += 1
            historyError?.let { throw it }
            return ParsedHistoryResponse(events = historyEvents)
        }

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ) = 0

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}

        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) {}

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket {
            lastAfterSeq = afterSeq
            lastEpoch = epoch
            this.onFrame = onFrame
            return DummySocket()
        }

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ) = "att-1"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}
    }

    private fun makeSnapshot(
        profileId: String = profile.id,
        targetId: String,
        originUrlString: String = profile.urlString,
        eventCount: Int = 2,
        textPadding: String = "hello",
    ): NativeTranscriptSnapshot {
        val items = (0 until eventCount).map { idx ->
            NativeChatTimelineItem.Message(
                id = "$targetId-m$idx",
                role = if (idx % 2 == 0) NativeChatEntryRole.USER else NativeChatEntryRole.ASSISTANT,
                text = "$textPadding-$idx",
                isStreaming = idx == eventCount - 1,
            )
        }
        return NativeTranscriptSnapshot(
            key = NativeTranscriptCacheKey(profileId = profileId, targetId = targetId),
            originUrlString = originUrlString,
            timeline = items,
            seenEventKeys = items.map { it.rawEventId }.toSet(),
            lastStructuredSeq = 10,
            lastStructuredEpoch = "ep-1",
            hasAttachedStructuredOnce = true,
            sessionIsLive = true,
        )
    }

    @Test
    fun bottomSettleReappliesOnGrowthCancelsOnDragAndExpires() {
        val state = NativeChatBottomSettleState(
            windowMs = 750L,
            initialAnimationGuardMs = 350L,
            maxReapplyCount = 10,
        )
        state.begin(nowMs = 1_000L, contentHeight = 2000.0, reason = NativeChatBottomSettleReason.USER_JUMP_TO_BOTTOM, animateInitialJump = true)
        assertTrue(state.isActive(1_100L))
        assertTrue(state.shouldSuppressUnpin(1_100L, isUserInteracting = false))

        assertTrue(
            state.evaluateTimerCheck(1_100L, contentHeight = 2000.0, distanceFromBottom = 150.0, isUserInteracting = false)
                is NativeChatBottomSettleTimerDecision.Wait,
        )

        assertTrue(
            state.shouldReapplyOnContentResize(1_200L, newContentHeight = 2500.0, distanceFromBottom = 500.0, isUserInteracting = false),
        )
        assertEquals(1, state.reapplyCount)

        // Already converged within 2 dp tolerance.
        assertFalse(
            state.shouldReapplyOnContentResize(1_220L, newContentHeight = 2700.0, distanceFromBottom = 2.0, isUserInteracting = false),
        )

        // Past animation guard with remaining distance > 2 dp -> reapply.
        assertTrue(
            state.evaluateTimerCheck(1_400L, contentHeight = 2700.0, distanceFromBottom = 24.0, isUserInteracting = false)
                is NativeChatBottomSettleTimerDecision.Reapply,
        )

        // Expire at deadline.
        assertEquals(
            NativeChatBottomSettleTimerDecision.Expired,
            state.evaluateTimerCheck(1_750L, contentHeight = 2700.0, distanceFromBottom = 40.0, isUserInteracting = false),
        )
        assertFalse(state.isActive(1_760L))

        // Immediate user drag cancellation.
        state.begin(nowMs = 2_000L, contentHeight = 3000.0, reason = NativeChatBottomSettleReason.INITIAL_OPEN, animateInitialJump = false)
        assertFalse(state.shouldSuppressUnpin(2_050L, isUserInteracting = true))
        assertTrue(state.wasCancelledByUser)
        assertFalse(state.isActive(2_060L))
    }

    @Test
    fun lruCacheEvictsOldestHonorsBudgetsAndSanitizesOriginAndStreaming() {
        val cache = NativeTranscriptMemoryCache(maxEntries = 8, maxTotalEvents = 4_000, maxTotalEstimatedBytes = 16 * 1024 * 1024)
        for (i in 0 until 8) {
            cache.store(makeSnapshot(targetId = "chat-$i"))
        }
        assertEquals(8, cache.count)

        val hit0 = cache.snapshot(NativeTranscriptCacheKey(profile.id, "chat-0"), profile.urlString)
        assertNotNull(hit0)
        val tail = hit0!!.sanitizedTimeline.last() as NativeChatTimelineItem.Message
        assertFalse(tail.isStreaming)

        cache.store(makeSnapshot(targetId = "chat-8"))
        assertEquals(8, cache.count)
        assertNotNull(cache.snapshot(NativeTranscriptCacheKey(profile.id, "chat-0"), profile.urlString))
        assertNull(cache.snapshot(NativeTranscriptCacheKey(profile.id, "chat-1"), profile.urlString))

        // Origin mismatch purges entry.
        assertNull(cache.snapshot(NativeTranscriptCacheKey(profile.id, "chat-0"), "https://other.example.com"))
        assertEquals(7, cache.count)

        // Event budget & oversized skip.
        val eventBounded = NativeTranscriptMemoryCache(maxEntries = 8, maxTotalEvents = 5, maxTotalEstimatedBytes = 1024 * 1024)
        eventBounded.store(makeSnapshot(targetId = "a", eventCount = 3))
        eventBounded.store(makeSnapshot(targetId = "b", eventCount = 3))
        assertEquals(1, eventBounded.count)
        assertNull(eventBounded.snapshot(NativeTranscriptCacheKey(profile.id, "a"), profile.urlString))
        eventBounded.store(makeSnapshot(targetId = "huge", eventCount = 6))
        assertEquals(1, eventBounded.count)
        assertNotNull(eventBounded.snapshot(NativeTranscriptCacheKey(profile.id, "b"), profile.urlString))

        // Byte budget.
        val sample = makeSnapshot(targetId = "s1", eventCount = 1, textPadding = "x".repeat(400))
        val byteBounded = NativeTranscriptMemoryCache(
            maxEntries = 8,
            maxTotalEvents = 100,
            maxTotalEstimatedBytes = sample.estimatedBytes() + 100,
        )
        byteBounded.store(sample)
        byteBounded.store(makeSnapshot(targetId = "s2", eventCount = 1, textPadding = "y".repeat(400)))
        assertEquals(1, byteBounded.count)
        assertNull(byteBounded.snapshot(NativeTranscriptCacheKey(profile.id, "s1"), profile.urlString))
        assertNotNull(byteBounded.snapshot(NativeTranscriptCacheKey(profile.id, "s2"), profile.urlString))

        cache.removeAll()
        assertEquals(0, cache.count)
        assertEquals(0, cache.totalEventCount)
        assertEquals(0, cache.totalEstimatedBytes)
    }

    @Test
    fun nativeChatStoreReopensFromCacheReconcilesDeltasAndWipesOnBoundaries() = runBlocking {
        val service = CachingFakeChatService()
        service.historyEvents = listOf(
            NativeChatEvent.UserPrompt("u1", "First prompt"),
            NativeChatEvent.Text("a1", "First reply", interim = false),
        )
        val cache = NativeTranscriptMemoryCache()
        val store = NativeChatStore(service = service, transcriptCache = cache)
        val session = FastPathTargetSelection.CodingSession(
            sessionId = "sess-1",
            hostId = null,
            title = "Session 1",
            agentDisplayName = "Claude",
            cwd = "/repo",
            isLive = true,
        )

        store.open(session, profile)
        assertEquals(1, service.historyCalls)
        assertEquals(2, store.currentState.timeline.size)

        service.onFrame?.invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(
                        seq = 5,
                        event = NativeChatEvent.Text("a2", "Seq 5 reply", interim = false),
                    ),
                ),
                pendingPermissions = emptyList(),
                replayTruncated = false,
            ),
        )
        assertEquals(3, store.currentState.timeline.size)

        store.disconnectStreamsForDisappear(session.id)
        assertEquals(1, cache.count)
        service.historyCalls = 0

        store.open(session, profile)
        assertFalse(store.currentState.isLoadingHistory)
        assertEquals(0, service.historyCalls)
        assertEquals(5, service.lastAfterSeq)
        assertEquals("ep-1", service.lastEpoch)
        assertEquals(3, store.currentState.timeline.size)

        service.onFrame?.invoke(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(
                        seq = 5,
                        event = NativeChatEvent.Text("a2", "Seq 5 reply", interim = false),
                    ),
                    SequencedNativeChatEvent(
                        seq = 6,
                        event = NativeChatEvent.Text("a3", "Seq 6 delta", interim = false),
                    ),
                ),
                pendingPermissions = emptyList(),
                replayTruncated = false,
            ),
        )
        assertEquals(4, store.currentState.timeline.size)

        // Verify planner chat silent refresh preserves cache on transient error and merges new turn.
        val chat = FastPathTargetSelection.PlannerChat(
            chatId = "chat-1",
            hostId = null,
            title = "Planner",
            workspaceName = "Docs",
        )
        service.historyEvents = listOf(
            NativeChatEvent.UserPrompt("pu1", "Hi"),
            NativeChatEvent.Text("pa1", "Hello", interim = false),
        )
        store.open(chat, profile)
        store.disconnectStreamsForDisappear(chat.id)

        service.historyError = NativeChatError.NetworkError("offline")
        store.open(chat, profile)
        assertFalse(store.currentState.isLoadingHistory)
        assertEquals(2, store.currentState.timeline.size)
        assertNotNull(store.currentState.errorMessage)

        service.historyError = null
        service.historyEvents = service.historyEvents + NativeChatEvent.Text("pa2", "New", interim = false)
        store.open(chat, profile)
        assertEquals(3, store.currentState.timeline.size)

        // Security & memory wipes.
        suspend fun seed() {
            store.open(chat, profile)
            store.disconnectStreamsForDisappear(chat.id)
            assertTrue(cache.count > 0)
        }

        seed(); store.setLocked(true); assertEquals(0, cache.count); store.setLocked(false)
        seed(); store.setAuthenticated(false); assertEquals(0, cache.count); store.setAuthenticated(true)
        seed(); store.handleServerSwitched(); assertEquals(0, cache.count)
        seed(); store.handleServerDeleted(); assertEquals(0, cache.count)
        seed(); store.handleMemoryWarning(); assertEquals(0, cache.count)

        // URL edit for same profile ID purges previous origin entry.
        store.open(chat, profile)
        val edited = profile.copy(urlString = "https://edited.example.com")
        store.open(chat, edited)
        assertNull(cache.snapshot(NativeTranscriptCacheKey(profile.id, chat.id), profile.urlString))
        delay(10)
    }
}
