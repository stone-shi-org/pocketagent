package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class OfflineCaptureQueueStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun makeStore(
        policy: CaptureRetryPolicy = CaptureRetryPolicy.DEFAULT,
        maxItems: Int = 100,
        maxBytes: Long = 100L * 1024L * 1024L,
    ): OfflineCaptureQueueStore = OfflineCaptureQueueStore(
        queueDir = tempFolder.newFolder("capture-queue-${System.nanoTime()}"),
        policy = policy,
        maxQueuedItems = maxItems,
        maxTotalAttachmentBytes = maxBytes,
    )

    private val profileA = ServerProfile.create(
        id = "srv-a",
        name = "Home Server",
        urlString = "https://home.example.com",
        kind = ServerKind.STANDALONE,
    )

    @Test
    fun extractsSharePayloadsAndEnforcesDestinationPolicy() {
        // Standalone URL shared via Android plain text -> suggested Notes Clip
        val urlPayload = SharePayloadExtractor.extract(
            texts = listOf("https://example.com/article?id=42"),
            suggestedTitle = "Great Article\nSubtitle",
        )
        assertEquals(ShareContentKind.URL, urlPayload.kind)
        assertEquals("https://example.com/article?id=42", urlPayload.urlString)
        assertEquals("", urlPayload.text)
        assertEquals("Great Article Subtitle", urlPayload.title)
        assertEquals(CaptureDestination.NOTES_CLIP, urlPayload.suggestedDestination)

        // Unsafe URL rejected with warning
        val unsafePayload = SharePayloadExtractor.extract(
            urls = listOf("javascript:alert(1)", "file:///etc/passwd"),
        )
        assertEquals(ShareContentKind.EMPTY, unsafePayload.kind)
        assertNull(unsafePayload.urlString)
        assertTrue(unsafePayload.warnings.isNotEmpty())

        // Image + URL cannot be submitted to Notes Clip (never silently drops attachment)
        val img = ShareAttachmentInput("photo.png", "image/png", 1024)
        val blocked = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = CaptureDestination.NOTES_CLIP,
                urlText = "https://example.com/a",
                attachments = listOf(img),
            ),
        )
        assertTrue(blocked is CaptureSubmissionValidation.Blocked)
        assertTrue((blocked as CaptureSubmissionValidation.Blocked).blocker is CaptureSubmissionBlocker.AttachmentsUnsupportedByDestination)

        // Same payload succeeds for Daily Note and Pocket Agent
        val ready = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = CaptureDestination.DAILY_NOTE,
                urlText = "https://example.com/a",
                noteText = "Check this out",
                titleText = "Design Ref",
                attachments = listOf(img),
            ),
        )
        assertTrue(ready is CaptureSubmissionValidation.Ready)
        assertEquals(1, (ready as CaptureSubmissionValidation.Ready).plan.attachmentCount)

        // App Lock blocks capture submission
        val locked = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = CaptureDestination.POCKET_AGENT,
                isLocked = true,
                noteText = "Hello",
            ),
        )
        assertEquals(CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.Locked), locked)
    }

    @Test
    fun shareUriPolicyRejectsOwnFileProviderAndNonContentUris() {
        val ownPkg = "com.shifamily.pocketagent"

        // External content providers are allowed
        assertEquals(
            ShareUriValidation.Allowed,
            ShareUriPolicy.validateShareContentUri("content", "media", ownPkg),
        )
        assertEquals(
            ShareUriValidation.Allowed,
            ShareUriPolicy.validateShareContentUri("content", "com.android.providers.downloads.documents", ownPkg),
        )
        // Sibling package sharing a string prefix without a dot separator is not falsely rejected
        assertEquals(
            ShareUriValidation.Allowed,
            ShareUriPolicy.validateShareContentUri("content", "com.shifamily.pocketagent2.fileprovider", ownPkg),
        )

        // Non-content schemes rejected
        assertTrue(
            ShareUriPolicy.validateShareContentUri("file", "", ownPkg) is ShareUriValidation.Rejected,
        )
        assertTrue(
            ShareUriPolicy.validateShareContentUri("https", "example.com", ownPkg) is ShareUriValidation.Rejected,
        )

        // Missing authority rejected
        assertTrue(
            ShareUriPolicy.validateShareContentUri("content", null, ownPkg) is ShareUriValidation.Rejected,
        )
        assertTrue(
            ShareUriPolicy.validateShareContentUri("content", "   ", ownPkg) is ShareUriValidation.Rejected,
        )

        // Own FileProvider and own package-owned authorities rejected (including case, userId@, and :port variants)
        val rejectedAuthorities = listOf(
            "$ownPkg.fileprovider",
            "${ownPkg.uppercase()}.FILEPROVIDER",
            "0@$ownPkg.fileprovider",
            "10@$ownPkg.fileprovider",
            "$ownPkg.fileprovider:80",
            ownPkg,
            "$ownPkg.customprovider",
        )
        for (authority in rejectedAuthorities) {
            val result = ShareUriPolicy.validateShareContentUri("content", authority, ownPkg)
            assertTrue("Expected authority '$authority' to be rejected", result is ShareUriValidation.Rejected)
        }
    }

    @Test
    fun concurrentMultiThreadEnqueueAndClaimAreFileLockedWithoutLoss() {
        val store = makeStore()
        val threads = 8
        val perThread = 6
        val pool = Executors.newFixedThreadPool(threads)
        val startGate = CountDownLatch(1)

        val tasks = (0 until threads).map { t ->
            Callable {
                startGate.await(5, TimeUnit.SECONDS)
                var enqueued = 0
                for (i in 0 until perThread) {
                    val result = store.enqueue(
                        CaptureDraft(
                            profileId = profileA.id,
                            vaultId = "vault-1",
                            destination = CaptureDestination.DAILY_NOTE,
                            text = "Thread $t item $i",
                            attachments = listOf(
                                CaptureAttachmentPayload(
                                    fileName = "img-$t-$i.png",
                                    mimeType = "image/png",
                                    bytes = "png-$t-$i".toByteArray(),
                                ),
                            ),
                            originSerialized = profileA.origin?.serialized,
                        ),
                        nowEpochMs = 1_000L + (t * 100L) + i,
                    )
                    if (result is EnqueueCaptureResult.Enqueued) enqueued += 1
                }
                enqueued
            }
        }

        val futures = tasks.map { pool.submit(it) }
        startGate.countDown()
        val totalEnqueued = futures.sumOf { it.get(15, TimeUnit.SECONDS) }
        pool.shutdown()

        assertEquals(threads * perThread, totalEnqueued)
        assertEquals(threads * perThread, store.loadAllItems().size)
        assertTrue(store.lockFile.exists())

        // Concurrent markUploading on the same item must allow exactly ONE winner
        val targetId = store.loadAllItems().first().id
        val claimPool = Executors.newFixedThreadPool(4)
        val claimGate = CountDownLatch(1)
        val claimFutures = (0 until 4).map {
            claimPool.submit(Callable {
                claimGate.await(5, TimeUnit.SECONDS)
                store.markUploading(targetId, nowEpochMs = 5_000L) != null
            })
        }
        claimGate.countDown()
        val winners = claimFutures.count { it.get(10, TimeUnit.SECONDS) }
        claimPool.shutdown()
        assertEquals(1, winners)
    }

    @Test
    fun quarantinesCorruptQueueIndexWithoutWipingStagedAttachments() {
        val store = makeStore()
        val enqueued = store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-1",
                destination = CaptureDestination.INBOX_NOTE,
                text = "Important note",
                attachments = listOf(
                    CaptureAttachmentPayload("doc.pdf", "application/pdf", "pdf-bytes".toByteArray()),
                ),
            ),
            nowEpochMs = 10_000L,
        ) as EnqueueCaptureResult.Enqueued

        val attFile = store.attachmentFile(enqueued.item.attachments.single())
        assertTrue(attFile.exists())

        // Corrupt queue.json on disk
        store.indexFile.writeText("{not valid json!!!", Charsets.UTF_8)

        // loadAllItems must throw CorruptIndex and quarantine the file
        var caught: CaptureQueueIndexError.CorruptIndex? = null
        try {
            store.loadAllItems()
        } catch (err: CaptureQueueIndexError.CorruptIndex) {
            caught = err
        }
        assertNotNull(caught)
        assertNotNull(caught!!.quarantinedFileName)
        assertFalse(store.indexFile.exists())
        assertEquals(1, store.quarantinedIndexFiles().size)

        // Staged attachment file must NOT be silently deleted on corruption
        assertTrue(attFile.exists())

        // Subsequent enqueue after quarantine succeeds cleanly
        val afterRecovery = store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-1",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Fresh capture after quarantine",
            ),
            nowEpochMs = 20_000L,
        )
        assertTrue(afterRecovery is EnqueueCaptureResult.Enqueued)
        assertEquals(1, store.loadAllItems().size)

        // Corrupting again during enqueue returns Rejected(CorruptIndex) rather than silent overwrite
        store.indexFile.writeText("corrupted-again", Charsets.UTF_8)
        val rejected = store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-1",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Should fail with quarantine warning",
            ),
            nowEpochMs = 30_000L,
        )
        assertTrue(rejected is EnqueueCaptureResult.Rejected)
        assertTrue((rejected as EnqueueCaptureResult.Rejected).reason is CaptureQueueRejectionReason.CorruptIndex)
        assertEquals(2, store.quarantinedIndexFiles().size)
    }

    @Test
    fun enforcesExponentialRetryBackoffAndConnectivityVsServerCaps() {
        val policy = CaptureRetryPolicy(
            maxAttempts = 3,
            baseDelayMs = 15_000L,
            maxDelayMs = 60_000L,
        )
        assertEquals(15_000L, policy.delayMs(afterAttempt = 1))
        assertEquals(30_000L, policy.delayMs(afterAttempt = 2))
        assertEquals(60_000L, policy.delayMs(afterAttempt = 3))
        assertEquals(60_000L, policy.delayMs(afterAttempt = 10))

        val store = makeStore(policy = policy)
        val item = (store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-1",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Backoff test",
            ),
            nowEpochMs = 1_000L,
        ) as EnqueueCaptureResult.Enqueued).item

        // 5 connectivity failures must NEVER mark FAILED_PERMANENT or increment attemptCount
        var now = 2_000L
        for (i in 1..5) {
            val updated = store.markConnectivityFailure(item.id, "Offline", nowEpochMs = now)!!
            assertEquals(0, updated.attemptCount)
            assertEquals(i, updated.connectivityFailureCount)
            assertEquals(QueuedCaptureStatus.FAILED_RETRYABLE, updated.status)
            assertEquals(now + policy.delayMs(i), updated.nextRetryAtEpochMs)
            assertFalse(updated.isDue(now + 1_000L))
            assertTrue(updated.isDue(updated.nextRetryAtEpochMs!!))
            now = updated.nextRetryAtEpochMs + 1_000L
        }

        // Server-side 5xx retryable failures count toward maxAttempts = 3
        val fail1 = store.markFailed(item.id, "HTTP 503", retryable = true, nowEpochMs = 100_000L)!!
        assertEquals(1, fail1.attemptCount)
        assertEquals(QueuedCaptureStatus.FAILED_RETRYABLE, fail1.status)
        assertEquals(115_000L, fail1.nextRetryAtEpochMs)

        val fail2 = store.markFailed(item.id, "HTTP 503", retryable = true, nowEpochMs = 120_000L)!!
        assertEquals(2, fail2.attemptCount)
        assertEquals(QueuedCaptureStatus.FAILED_RETRYABLE, fail2.status)
        assertEquals(150_000L, fail2.nextRetryAtEpochMs)

        val fail3 = store.markFailed(item.id, "HTTP 503", retryable = true, nowEpochMs = 200_000L)!!
        assertEquals(3, fail3.attemptCount)
        assertEquals(QueuedCaptureStatus.FAILED_PERMANENT, fail3.status)
        assertNull(fail3.nextRetryAtEpochMs)
        assertFalse(fail3.isDue(999_999L))
    }

    @Test
    fun idempotentRetryPreservesCaptureIdAndUploadedAttachmentId() = runTest {
        val store = makeStore(policy = CaptureRetryPolicy(maxAttempts = 5, baseDelayMs = 10_000L))
        val item = (store.enqueue(
            CaptureDraft(
                id = "cap-item-1",
                captureId = "android-fixed-capture-key",
                profileId = profileA.id,
                vaultId = "vault-main",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Photo note",
                attachments = listOf(
                    CaptureAttachmentPayload("pic.jpg", "image/jpeg", byteArrayOf(1, 2, 3, 4)),
                ),
                originSerialized = profileA.origin?.serialized,
            ),
            nowEpochMs = 1_000L,
        ) as EnqueueCaptureResult.Enqueued).item

        var attachmentUploads = 0
        val capturedRequestBodies = ArrayList<String>()
        var failCaptureOnce = true

        val fakeTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.url.contains("/api/attachments")) {
                    attachmentUploads += 1
                    return HttpResponse(200, """{"attachmentId":"att_12345"}""".toByteArray())
                }
                if (request.url.contains("/capture")) {
                    capturedRequestBodies.add(request.body?.toString(Charsets.UTF_8).orEmpty())
                    return if (failCaptureOnce) {
                        failCaptureOnce = false
                        HttpResponse(503, """{"error":{"code":"busy","message":"Try again"}}""".toByteArray())
                    } else {
                        HttpResponse(200, """{"ok":true}""".toByteArray())
                    }
                }
                return HttpResponse(404, ByteArray(0))
            }
        }

        val captureTransport = HttpCaptureTransport(
            transport = fakeTransport,
            cookieHeaderProvider = { "pocketagent_sid=test-session" },
        )
        val flusher = CaptureQueueFlusher(store, captureTransport)

        // Attempt 1: attachment uploads once, then /capture returns 503
        val report1 = flusher.flush(profileA, nowEpochMs = 2_000L)
        assertEquals(1, report1.attempted)
        assertEquals(1, report1.retryScheduled)
        assertEquals(1, attachmentUploads)

        // Stored item MUST preserve both captureId and uploadedAttachmentId
        val afterFail = store.loadAllItems().single()
        assertEquals("android-fixed-capture-key", afterFail.captureId)
        assertEquals("att_12345", afterFail.attachments.single().uploadedAttachmentId)

        // Attempt 2 after backoff: reuses att_12345 without re-uploading attachment, sends exact same captureId
        val report2 = flusher.flush(profileA, nowEpochMs = 20_000L)
        assertEquals(1, report2.succeeded)
        assertEquals(0, report2.remainingPending)
        assertEquals(1, attachmentUploads) // NOT 2!
        assertEquals(2, capturedRequestBodies.size)
        assertTrue(capturedRequestBodies[0].contains("\"captureId\":\"android-fixed-capture-key\""))
        assertTrue(capturedRequestBodies[1].contains("\"captureId\":\"android-fixed-capture-key\""))
        assertTrue(capturedRequestBodies[1].contains("\"att_12345\""))
        assertFalse(store.attachmentFile(item.attachments.single()).exists())
    }

    @Test
    fun reuploadsAttachmentWhenServerReportsStagedAttachmentExpired() = runTest {
        val store = makeStore(policy = CaptureRetryPolicy(maxAttempts = 5, baseDelayMs = 1_000L))
        store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-main",
                destination = CaptureDestination.INBOX_NOTE,
                text = "Expired staged attachment test",
                attachments = listOf(
                    CaptureAttachmentPayload("doc.pdf", "application/pdf", byteArrayOf(9, 8, 7), uploadedAttachmentId = "att_expired"),
                ),
                originSerialized = profileA.origin?.serialized,
            ),
            nowEpochMs = 1_000L,
        )

        var uploadCount = 0
        val fakeTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.url.contains("/api/attachments")) {
                    uploadCount += 1
                    return HttpResponse(200, """{"attachmentId":"att_fresh"}""".toByteArray())
                }
                val body = request.body?.toString(Charsets.UTF_8).orEmpty()
                return if (body.contains("att_expired")) {
                    HttpResponse(404, """{"error":{"code":"attachment_not_found","message":"Expired"}}""".toByteArray())
                } else {
                    HttpResponse(200, """{"ok":true}""".toByteArray())
                }
            }
        }

        val flusher = CaptureQueueFlusher(
            store,
            HttpCaptureTransport(fakeTransport, cookieHeaderProvider = { "pocketagent_sid=ok" }),
        )

        val r1 = flusher.flush(profileA, nowEpochMs = 2_000L)
        assertEquals(1, r1.retryScheduled)
        assertEquals(0, uploadCount)
        assertNull(store.loadAllItems().single().attachments.single().uploadedAttachmentId)

        val r2 = flusher.flush(profileA, nowEpochMs = 10_000L)
        assertEquals(1, r2.succeeded)
        assertEquals(1, uploadCount)
    }

    @Test
    fun detachesOnOriginMismatchAndNeverFlushesToDifferentServerOrigin() = runTest {
        val store = makeStore()
        store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "vault-1",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Bound to home.example.com",
                originSerialized = "https://home.example.com",
                serverLabel = "Home Server",
            ),
            nowEpochMs = 1_000L,
        )

        var networkCalled = false
        val flusher = CaptureQueueFlusher(
            store,
            object : CaptureTransport {
                override suspend fun deliver(item: QueuedCaptureItem, profile: ServerProfile, store: OfflineCaptureQueueStore): CaptureDeliveryResult {
                    networkCalled = true
                    return CaptureDeliveryResult.Succeeded
                }
            },
        )

        val editedProfile = profileA.copy(urlString = "https://different-origin.example.com")
        val report = flusher.flush(editedProfile, nowEpochMs = 2_000L)
        assertFalse(networkCalled)
        assertEquals(0, report.attempted)
        assertEquals(1, store.detachedItems().size)
        assertEquals(1, store.scopedCounts(editedProfile.id).detachedCount)

        // Explicit discard removes detached items
        assertEquals(1, store.discardDetachedItems())
        assertEquals(0, store.loadAllItems().size)
    }

    @Test
    fun connectivityErrorPausesFlushAndNeedsAuthPreservesAttempts() = runTest {
        val store = makeStore()
        store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                destination = CaptureDestination.POCKET_AGENT,
                text = "First prompt",
                originSerialized = profileA.origin?.serialized,
            ),
            nowEpochMs = 1_000L,
        )
        store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                destination = CaptureDestination.POCKET_AGENT,
                text = "Second prompt",
                originSerialized = profileA.origin?.serialized,
            ),
            nowEpochMs = 2_000L,
        )

        val offlineTransport = HttpCaptureTransport(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse {
                    throw IOException("Network unreachable")
                }
            },
            cookieHeaderProvider = { "pocketagent_sid=abc" },
        )
        val offlineReport = CaptureQueueFlusher(store, offlineTransport).flush(profileA, nowEpochMs = 5_000L)
        assertTrue(offlineReport.pausedForOffline)
        assertEquals(1, offlineReport.attempted) // Stopped after first connectivity error
        assertEquals(0, store.loadAllItems().first().attemptCount)

        // Missing cookies -> NeedsAuth, zero attempts burned
        store.resetAllForImmediateRetry(profileA.id, nowEpochMs = 6_000L)
        val unauthTransport = HttpCaptureTransport(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse =
                    HttpResponse(200, ByteArray(0))
            },
            cookieHeaderProvider = { null },
        )
        val authReport = CaptureQueueFlusher(store, unauthTransport).flush(profileA, nowEpochMs = 7_000L)
        assertTrue(authReport.pausedForAuth)
        assertEquals(0, store.loadAllItems().first().attemptCount)
    }

    @Test
    fun prunesOnlyOldOrphanedAttachmentsAndRespectsGracePeriod() {
        val store = makeStore(policy = CaptureRetryPolicy(orphanGracePeriodMs = 60_000L))
        val item = (store.enqueue(
            CaptureDraft(
                profileId = profileA.id,
                vaultId = "v1",
                destination = CaptureDestination.DAILY_NOTE,
                text = "Keep attached",
                attachments = listOf(CaptureAttachmentPayload("keep.png", "image/png", byteArrayOf(1, 2))),
            ),
            nowEpochMs = 1_000L,
        ) as EnqueueCaptureResult.Enqueued).item

        val recentOrphan = File(store.attachmentsDir, "recent-orphan.png").apply {
            writeBytes(byteArrayOf(3))
            setLastModified(90_000L)
        }
        val oldOrphan = File(store.attachmentsDir, "old-orphan.png").apply {
            writeBytes(byteArrayOf(4))
            setLastModified(10_000L)
        }

        val pruned = store.pruneOrphanedAttachmentFiles(nowEpochMs = 100_000L)
        assertEquals(1, pruned)
        assertFalse(oldOrphan.exists())
        assertTrue(recentOrphan.exists())
        assertTrue(store.attachmentFile(item.attachments.single()).exists())
    }
}
