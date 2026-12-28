package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import java.io.IOException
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

    @Test
    fun ratingIsRefusedWithoutBaseVersionUntilHydratedOrRetried() = runBlocking {
        val root = tempFolder.newFolder("study-require-version")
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
        )
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(card))
        }

        val fetchStarted = CompletableDeferred<Unit>()
        var fetchGate: CompletableDeferred<Unit>? = CompletableDeferred()
        var shouldFail = true
        service.noteHandler = { path ->
            fetchStarted.complete(Unit)
            fetchGate?.await()
            if (shouldFail) throw IOException("timeout")
            NativeNoteDocument.fromRaw(
                vaultId = "v1",
                vaultName = "Learn",
                path = path,
                content = "---\ntitle: Attention\n---\n## Idea\nScaled dot-product.",
                version = "sha_ok_12345678",
            )
        }

        val store = NativeStudyDeckStore(service, cache, queue)
        val loadJob = async {
            store.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        }
        fetchStarted.await()

        // While note fetch is in flight, card cannot be rated online or offline.
        assertTrue(store.currentState.currentCard!!.isLoadingContent)
        assertFalse(store.currentState.currentCard!!.canRate)
        assertTrue(store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true) is StudyCardRateOutcome.Failed)
        assertTrue(store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = false) is StudyCardRateOutcome.Failed)
        assertTrue(service.sentUpdates.isEmpty())
        assertTrue(queue.allItems(profile.id).isEmpty())
        assertFalse(queue.queueFile.exists())
        assertEquals(0, store.currentState.unsyncedMemoryCount)
        assertEquals(0, store.currentState.currentIndex)

        // After note fetch fails, error is surfaced and rating stays refused.
        fetchGate!!.complete(Unit)
        loadJob.await()
        val failedCard = store.currentState.currentCard!!
        assertFalse(failedCard.isLoadingContent)
        assertFalse(failedCard.canRate)
        assertTrue(failedCard.contentLoadError.orEmpty().contains("timeout"))
        assertTrue(store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true) is StudyCardRateOutcome.Failed)
        assertTrue(store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = false) is StudyCardRateOutcome.Failed)
        assertTrue(service.sentUpdates.isEmpty())
        assertTrue(queue.allItems(profile.id).isEmpty())
        assertEquals(0, store.currentState.currentIndex)

        // Retrying succeeds and populates baseVersion, enabling rating.
        shouldFail = false
        fetchGate = null
        store.retryCurrentCardLoad(profile)
        val readyCard = store.currentState.currentCard!!
        assertTrue(readyCard.canRate)
        assertEquals("sha_ok_12345678", readyCard.version)
        assertNull(readyCard.contentLoadError)
        val ok = store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true)
        assertTrue(ok is StudyCardRateOutcome.SyncedOnline)
        assertEquals("sha_ok_12345678", service.sentUpdates.single().baseVersion)

        // Conflict apply-mine must also refuse when server omitted a current version.
        val conflictStore = NativeStudyDeckStore(service, cache, queue)
        service.syncHandler = { StudyMasterySyncOutcome.VersionConflict(null, "Web", "No version returned") }
        conflictStore.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        val conflictOutcome = conflictStore.rateCurrentCard(StudyCardRating.HARD, profile, "2026-12-27", isOnline = true)
        assertTrue(conflictOutcome is StudyCardRateOutcome.Conflict)
        val sentBeforeApply = service.sentUpdates.size
        val applyOutcome = conflictStore.resolveConflictApplyMine(profile)
        assertTrue(applyOutcome is StudyCardRateOutcome.Failed)
        assertEquals(sentBeforeApply, service.sentUpdates.size)
        assertTrue(queue.allItems(profile.id).none { it.status == OfflineStudySyncStatus.PENDING })

        // Pre-existing legacy disk-queued item missing baseVersion must never be sent during flush.
        queue.enqueue(
            serverId = profile.id,
            hostId = null,
            vaultId = "v1",
            path = "ml/legacy.md",
            noteTitle = "Legacy",
            mastery = 2,
            lastReviewed = "2026-12-27",
            nextReview = "2027-01-03",
            baseVersion = null,
        )
        val flushReport = store.flushPendingUpdates(profile)
        assertEquals(1, flushReport.permanentFailures)
        assertTrue(service.sentUpdates.none { it.path == "ml/legacy.md" })
        assertEquals(
            OfflineStudySyncStatus.FAILED_PERMANENT,
            queue.allItems(profile.id).single { it.path == "ml/legacy.md" }.status,
        )
    }

    @Test
    fun successfulOnlineRatingPrunesStaleDiskQueuedAndConflictedUpdatesBeforeFlush() = runBlocking {
        val root = tempFolder.newFolder("study-prune-disk")
        val cipher = XorTestCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(true))
        val queue = OfflineStudySyncQueue(root, cipher)
        assertEquals(0, queue.removeForNote(profile.id, null, "v1", "a.md"))
        assertFalse(queue.queueFile.exists())

        val service = FakeStudyService()
        val cardA = StudyFlashcard("v1", "Learn", path = "a.md", title = "A", mastery = 2, due = true)
        val cardB = StudyFlashcard("v1", "Learn", path = "b.md", title = "B", mastery = 1, due = true)
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(cardA, cardB))
        }
        service.noteHandler = { path ->
            val ver = when (path) {
                "a.md" -> "sha_a1_00000001"
                "b.md" -> "sha_b1_00000001"
                else -> "sha_c1_00000001"
            }
            NativeNoteDocument.fromRaw("v1", "Learn", null, path, content = "# $path\nBody", version = ver)
        }

        val store = NativeStudyDeckStore(service, cache, queue)
        store.loadDeck(profile, "v1", "Learn", focusPath = "a.md", isOnline = true, asOfDate = "2026-12-27")
        assertEquals("a.md", store.currentState.currentCard!!.path)

        // 1. AGAIN on a.md fails with 503 -> queued on disk (mastery 1) and re-queued in session.
        service.syncHandler = { StudyMasterySyncOutcome.RetryableFailure("HTTP 503") }
        val rA1 = store.rateCurrentCard(StudyCardRating.AGAIN, profile, "2026-12-27", isOnline = true)
        assertTrue(rA1 is StudyCardRateOutcome.QueuedOffline)
        assertEquals(1, queue.allItems(profile.id).size)
        assertEquals(1, queue.allItems(profile.id).single().mastery)

        // 2. GOOD on b.md while offline -> also queued on disk (must still flush later).
        val rB = store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = false)
        assertTrue(rB is StudyCardRateOutcome.QueuedOffline)
        assertEquals(2, queue.pendingCount(profile.id))

        // 3. Re-queued a.md is now active and keeps its validated baseVersion.
        assertEquals("a.md", store.currentState.currentCard!!.path)
        assertEquals("sha_a1_00000001", store.currentState.currentCard!!.version)
        assertTrue(store.currentState.currentCard!!.canRate)

        service.sentUpdates.clear()
        service.syncHandler = { u ->
            val nextVer = if (u.path == "a.md") "sha_a2_00000002" else "sha_b2_00000002"
            StudyMasterySyncOutcome.Succeeded(nextVer, u.mastery, u.lastReviewed, u.nextReview)
        }

        // 4. GOOD on a.md succeeds online -> stale AGAIN on disk is pruned BEFORE b.md flushes.
        val rA2 = store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true)
        assertTrue(rA2 is StudyCardRateOutcome.SyncedOnline)
        assertTrue(queue.allItems(profile.id).isEmpty())
        assertFalse(queue.queueFile.exists())
        assertNull(store.currentState.pendingConflict)
        assertEquals(0, store.currentState.queuedOfflineCount)
        assertEquals(listOf(2), service.sentUpdates.filter { it.path == "a.md" }.map { it.mastery })
        assertEquals(1, service.sentUpdates.count { it.path == "b.md" })

        // 5. A parked CONFLICT for c.md is also removed when a newer online rating succeeds.
        val staleC = queue.enqueue(
            serverId = profile.id,
            hostId = null,
            vaultId = "v1",
            path = "c.md",
            noteTitle = "C",
            mastery = 1,
            lastReviewed = "2026-12-26",
            nextReview = "2026-12-27",
            baseVersion = "sha_c0_00000000",
        )!!
        queue.parkConflict(staleC.id, "sha_c1_00000001", "Web", "Stale")
        assertEquals(OfflineStudySyncStatus.CONFLICT, queue.allItems(profile.id).single().status)

        val cardC = StudyFlashcard("v1", "Learn", path = "c.md", title = "C", mastery = 2, due = true)
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(cardC))
        }
        store.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        val rC = store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true)
        assertTrue(rC is StudyCardRateOutcome.SyncedOnline)
        assertTrue(queue.allItems(profile.id).isEmpty())
    }

    @Test
    fun logoutSetAuthenticatedFalseWipesStudyDeckPendingStateAndDiscardsInFlightLoad() = runBlocking {
        val root = tempFolder.newFolder("study-logout")
        val cipher = XorTestCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(false))
        val queue = OfflineStudySyncQueue(root, cipher)
        val service = FakeStudyService()

        val cardA = StudyFlashcard("v1", "Learn", path = "a.md", title = "A", mastery = 1, due = true)
        val cardB = StudyFlashcard("v1", "Learn", path = "b.md", title = "B", mastery = 1, due = true)
        service.statusHandler = {
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(cardA, cardB))
        }
        service.syncHandler = {
            StudyMasterySyncOutcome.VersionConflict("sha_srv_22222222", "Web", "Conflict")
        }

        val store = NativeStudyDeckStore(service, cache, queue)
        store.loadDeck(profile, "v1", "Learn", isOnline = true, asOfDate = "2026-12-27")
        store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = false)
        store.rateCurrentCard(StudyCardRating.GOOD, profile, "2026-12-27", isOnline = true)
        assertEquals(1, store.currentState.unsyncedMemoryCount)
        assertNotNull(store.currentState.pendingConflict)

        val statusStarted = CompletableDeferred<Unit>()
        val statusGate = CompletableDeferred<Unit>()
        service.statusHandler = {
            statusStarted.complete(Unit)
            statusGate.await()
            StudyLearningStatusSnapshot("v1", "2026-12-27", dueForReview = listOf(cardA))
        }
        val inflight = async { store.loadDeck(profile, "v1", "Learn", isOnline = true) }
        statusStarted.await()

        store.setAuthenticated(false)
        assertFalse(store.currentState.isAuthenticated)
        assertTrue(store.currentState.cards.isEmpty())
        assertEquals(0, store.currentState.unsyncedMemoryCount)
        assertNull(store.currentState.pendingConflict)
        assertEquals(0, store.currentState.unsyncedMemoryDiscardCountOnLastLock)

        statusGate.complete(Unit)
        inflight.await()
        assertFalse(store.currentState.isAuthenticated)
        assertTrue(store.currentState.cards.isEmpty())
    }
}
