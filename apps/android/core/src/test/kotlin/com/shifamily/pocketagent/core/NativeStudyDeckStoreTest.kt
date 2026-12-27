package com.shifamily.pocketagent.core

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NativeStudyDeckStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val profile = ServerProfile(
        id = "srv-study-1",
        name = "Study Server",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private class XorTestCipher : OfflineNotesCipher {
        override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
            ByteArray(plaintext.size) { i -> (plaintext[i].toInt() xor 0x3C).toByte() }

        override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
            ByteArray(ciphertext.size) { i -> (ciphertext[i].toInt() xor 0x3C).toByte() }
    }

    private class FakeStudyService : NativeStudyDeckService {
        var statusHandler: suspend () -> StudyLearningStatusSnapshot = {
            StudyLearningStatusSnapshot(vaultId = "v1", asOf = "2026-12-27")
        }
        var noteHandler: suspend (String) -> NativeNoteDocument = { path ->
            NativeNoteDocument.fromRaw(
                vaultId = "v1",
                vaultName = "Learn",
                path = path,
                content = "---\ntitle: Attention\n---\n## Key Idea\n- What is QK^T scaling?\nDivide by sqrt(d_k).",
                version = "sha_v1_00000001",
            )
        }
        var syncHandler: suspend (QueuedMasteryUpdate) -> StudyMasterySyncOutcome = { u ->
            StudyMasterySyncOutcome.Succeeded("sha_v2_00000002", u.mastery, u.lastReviewed, u.nextReview)
        }
        val sentUpdates = mutableListOf<QueuedMasteryUpdate>()

        override suspend fun fetchLearningStatus(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String,
            hostId: String?,
            asOfDate: String,
        ): StudyLearningStatusSnapshot = statusHandler()

        override suspend fun fetchLessonNote(
            profile: ServerProfile,
            vaultId: String,
            vaultName: String,
            path: String,
            hostId: String?,
        ): NativeNoteDocument = noteHandler(path)

        override suspend fun syncMastery(
            profile: ServerProfile,
            update: QueuedMasteryUpdate,
        ): StudyMasterySyncOutcome {
            sentUpdates.add(update)
            return syncHandler(update)
        }
    }

    @Test
    fun schedulerMatchesKnowledgeStudioIntervalsAndLeapYears() {
        val again = StudyCardScheduler.schedule(3, StudyCardRating.AGAIN, "2024-02-28")
        assertEquals(1, again.clampedMastery)
        assertEquals(1, again.safeIntervalDays)
        assertEquals("2024-02-29", again.nextReview)
        assertTrue(again.requeueInSession)

        val hard = StudyCardScheduler.schedule(2, StudyCardRating.HARD, "2026-01-01")
        assertEquals(2, hard.clampedMastery)
        assertEquals(2, hard.safeIntervalDays)
        assertEquals("2026-01-03", hard.nextReview)
        assertFalse(hard.requeueInSession)

        val good = StudyCardScheduler.schedule(2, StudyCardRating.GOOD, "2026-01-01")
        assertEquals(3, good.clampedMastery)
        assertEquals(7, good.safeIntervalDays)
        assertEquals("2026-01-08", good.nextReview)

        val easy = StudyCardScheduler.schedule(2, StudyCardRating.EASY, "2026-01-01")
        assertEquals(4, easy.clampedMastery)
        assertEquals(30, easy.safeIntervalDays)
        assertEquals("2026-01-31", easy.nextReview)
    }

    @Test
    fun extractorPrioritizesQuestionsThenHeadingsThenPrereqsAndStripsFrontmatter() {
        val mdWithQ = "---\ntitle: T\n---\n## Heading\n- Why use softmax?\nBecause it normalizes logits."
        val (cuesQ, answerQ) = StudyFlashcardExtractor.extract(mdWithQ)
        assertEquals(listOf("Why use softmax?"), cuesQ)
        assertFalse(answerQ.contains("title: T"))
        assertTrue(answerQ.contains("Because it normalizes logits."))

        val mdWithH = "# H1\n## Core Mechanics\n### Complexity\nO(n^2)"
        val (cuesH, _) = StudyFlashcardExtractor.extract(mdWithH)
        assertEquals(listOf("Core Mechanics", "Complexity"), cuesH)

        val (cuesP, _) = StudyFlashcardExtractor.extract(
            "Plain paragraph",
            fallbackPrereqs = listOf(StudyCardPrereq("lin-alg", title = "Linear Algebra")),
        )
        assertEquals(listOf("Builds on: Linear Algebra"), cuesP)
    }

    @Test
    fun conflictParksBaseVersionAndRequiresExplicitUserConfirmation() = runBlocking {
        val root = tempFolder.newFolder("study-conflict")
        val cipher = XorTestCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(true))
        val queue = OfflineStudySyncQueue(root, cipher)
        val service = FakeStudyService()

        val card = StudyFlashcard(
            vaultId = "v1",
            vaultName = "Learn",
            path = "ml/attention.md",
            title = "Attention",
            mastery = 1,
            due = true,
            overdueDays = 3,
        )
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(card))
        }
        service.syncHandler = {
            StudyMasterySyncOutcome.VersionConflict("sha_srv_22222222", "Web", "Modified on web")
        }

        val store = NativeStudyDeckStore(service, cache, queue)
        store.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        assertEquals("sha_v1_00000001", store.currentState.currentCard!!.version)

        val outcome = store.rateCurrentCard(StudyCardRating.GOOD, profile, asOfDate = "2026-12-27", isOnline = true)
        assertTrue(outcome is StudyCardRateOutcome.Conflict)
        val conflict = store.currentState.pendingConflict!!
        assertEquals("sha_srv_22222222", conflict.serverVersion)
        assertEquals(0, store.currentState.currentIndex) // did not advance until resolved

        // Parked in persistent queue with conflictServerVersion preserved
        val parked = queue.allItems(profile.id).single()
        assertEquals(OfflineStudySyncStatus.CONFLICT, parked.status)
        assertEquals("sha_srv_22222222", parked.conflictServerVersion)

        // If connection drops while applying confirmed rating, confirmedServerVersion is preserved as baseVersion!
        var scheduled = 0
        store.onScheduleDiskSync = { scheduled += 1 }
        service.syncHandler = { StudyMasterySyncOutcome.ConnectivityFailure("Offline") }
        val dropOutcome = store.resolveConflictApplyMine(profile)
        assertTrue(dropOutcome is StudyCardRateOutcome.QueuedOffline)
        assertTrue((dropOutcome as StudyCardRateOutcome.QueuedOffline).persistedToDisk)
        assertEquals(1, scheduled)
        val requeued = queue.allItems(profile.id).single()
        assertEquals(OfflineStudySyncStatus.PENDING, requeued.status)
        assertEquals("sha_srv_22222222", requeued.baseVersion)

        // Flush succeeds with confirmed baseVersion
        service.syncHandler = { u ->
            assertEquals("sha_srv_22222222", u.baseVersion)
            StudyMasterySyncOutcome.Succeeded("sha_srv_33333333", u.mastery, u.lastReviewed, u.nextReview)
        }
        val flushReport = store.flushPendingUpdates(profile)
        assertEquals(1, flushReport.succeeded)
        assertEquals(0, queue.pendingCount(profile.id))
        assertEquals(0, flushReport.remainingPersistedQueued)
    }

    @Test
    fun offlineCacheOffKeepsRatingsStrictlyInMemoryAndWipesOnAppLock() = runBlocking {
        val root = tempFolder.newFolder("study-mem-only")
        val cipher = XorTestCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(false))
        val queue = OfflineStudySyncQueue(root, cipher)
        val service = FakeStudyService()

        val card1 = StudyFlashcard("v1", "Learn", path = "a.md", title = "A", mastery = 0, due = true)
        val card2 = StudyFlashcard("v1", "Learn", path = "b.md", title = "B", mastery = 1, due = true)
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(card1, card2))
        }

        val store = NativeStudyDeckStore(service, cache, queue)
        store.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        assertFalse(cache.isEnabled)
        assertEquals(0, cache.notes(profile.id).size)

        // Rate while offline -> strictly memory-only, zero disk queue files
        val r1 = store.rateCurrentCard(StudyCardRating.GOOD, profile, asOfDate = "2026-12-27", isOnline = false)
        assertTrue(r1 is StudyCardRateOutcome.QueuedOffline)
        assertFalse((r1 as StudyCardRateOutcome.QueuedOffline).persistedToDisk)
        assertEquals(0, queue.allItems(profile.id).size)
        assertFalse(queue.queueFile.exists())
        assertEquals(1, store.currentState.unsyncedMemoryCount)

        // Network recovery flushes memory-only update automatically
        store.handleNetworkAvailabilityChanged(isOnline = true, profile = profile)
        assertEquals(0, store.currentState.unsyncedMemoryCount)
        assertEquals(1, store.currentState.syncedOnlineCount)

        // Rate second card offline, then engage App Lock -> wiped + discard count recorded
        store.rateCurrentCard(StudyCardRating.AGAIN, profile, asOfDate = "2026-12-27", isOnline = false)
        assertEquals(1, store.currentState.unsyncedMemoryCount)
        // Again also re-queued the card at the end of the session stack
        assertEquals(3, store.currentState.cards.size)

        store.setLocked(true)
        assertFalse(AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = true))
        assertTrue(store.currentState.cards.isEmpty())
        assertEquals(0, store.currentState.unsyncedMemoryCount)
        assertEquals(1, store.currentState.unsyncedMemoryDiscardCountOnLastLock)
        assertNull(store.currentState.currentCard)
        assertNotNull(store.currentState)
    }

    @Test
    fun offlineFallbackDeckLoadsFromOptInCacheAndPrioritizesFocusPath() = runBlocking {
        val root = tempFolder.newFolder("study-offline-fallback")
        val cipher = XorTestCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(true))
        val queue = OfflineStudySyncQueue(root, cipher)

        cache.upsert(
            OfflineNoteSyncRequest(
                serverId = profile.id,
                vaultId = "v1",
                vaultName = "Learn",
                path = "first.md",
                title = "First",
                markdown = "## One\nBody 1",
                version = "sha_11111111",
                mastery = 1,
                nextReview = "2026-12-20",
                updatedAtMs = 1_000L,
            ),
            serverId = profile.id,
        )
        cache.upsert(
            OfflineNoteSyncRequest(
                serverId = profile.id,
                vaultId = "v1",
                vaultName = "Learn",
                path = "focus.md",
                title = "Focus",
                markdown = "## Two\nBody 2",
                version = "sha_22222222",
                mastery = 2,
                nextReview = "2026-12-30",
                updatedAtMs = 2_000L,
            ),
            serverId = profile.id,
        )

        val store = NativeStudyDeckStore(FakeStudyService(), cache, queue)
        store.loadDeck(profile, "v1", "Learn", focusPath = "focus.md", isOnline = false, asOfDate = "2026-12-27")
        assertTrue(store.currentState.isOfflineMode)
        assertEquals(listOf("focus.md", "first.md"), store.currentState.cards.map { it.path })
    }
}
