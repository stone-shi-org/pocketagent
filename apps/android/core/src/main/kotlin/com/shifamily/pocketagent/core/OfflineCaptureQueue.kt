package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URI
import java.net.URLEncoder
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.min
import kotlin.math.pow

/**
 * Staged file entry belonging to a queued offline capture inside `capture-queue/attachments/`.
 * Deleted immediately once the capture succeeds or is discarded.
 */
@Serializable
data class QueuedCaptureAttachment(
    val id: String = UUID.randomUUID().toString(),
    val originalFileName: String,
    val storedFileName: String,
    val mimeType: String,
    val byteCount: Int,
    /** Server-minted `att_...` ID once uploaded via `POST /api/attachments`, reused across retries. */
    val uploadedAttachmentId: String? = null,
)

/** Binary attachment payload supplied when enqueueing or sending a capture. */
data class CaptureAttachmentPayload(
    val fileName: String,
    val mimeType: String,
    val bytes: ByteArray,
    val uploadedAttachmentId: String? = null,
) {
    val sanitizedFileName: String = FilenameSanitizer.sanitize(fileName, fallback = "attachment")
    val normalizedMimeType: String = FilenameSanitizer.normalizeMimeType(mimeType)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is CaptureAttachmentPayload) return false
        return fileName == other.fileName &&
            mimeType == other.mimeType &&
            bytes.contentEquals(other.bytes) &&
            uploadedAttachmentId == other.uploadedAttachmentId
    }

    override fun hashCode(): Int {
        var result = fileName.hashCode()
        result = 31 * result + mimeType.hashCode()
        result = 31 * result + bytes.contentHashCode()
        result = 31 * result + (uploadedAttachmentId?.hashCode() ?: 0)
        return result
    }
}

@Serializable
enum class QueuedCaptureStatus {
    @SerialName("pending")
    PENDING,

    @SerialName("uploading")
    UPLOADING,

    @SerialName("failed_retryable")
    FAILED_RETRYABLE,

    @SerialName("failed_permanent")
    FAILED_PERMANENT,
}

/**
 * Partial delivery progress recorded during a send attempt so retries stay idempotent
 * (reusing already-uploaded `uploadedAttachmentId`s and already-created Pocket Agent chat IDs).
 */
data class CaptureDeliveryProgress(
    val uploadedAttachmentIds: Map<Int, String> = emptyMap(),
    val resolvedPlannerChatId: String? = null,
    val clearStagedAttachmentIds: Boolean = false,
) {
    val isEmpty: Boolean
        get() = uploadedAttachmentIds.isEmpty() && resolvedPlannerChatId == null && !clearStagedAttachmentIds
}

/** Input draft used to create a [QueuedCaptureItem]. */
data class CaptureDraft(
    val id: String = UUID.randomUUID().toString(),
    val captureId: String = "android-${id.lowercase()}",
    val profileId: String,
    val hostId: String? = null,
    val vaultId: String? = null,
    val plannerChatId: String? = null,
    val destination: CaptureDestination,
    val urlString: String? = null,
    val text: String = "",
    val title: String? = null,
    val attachments: List<CaptureAttachmentPayload> = emptyList(),
    val originSerialized: String? = null,
    val serverLabel: String? = null,
) {
    val normalizedCaptureId: String = captureId.trim().ifEmpty { "android-${id.lowercase()}" }
    val normalizedHostId: String? = hostId?.trim()?.ifEmpty { null }
    val normalizedVaultId: String? = vaultId?.trim()?.ifEmpty { null }
    val normalizedPlannerChatId: String? = plannerChatId?.trim()?.ifEmpty { null }
    val normalizedUrlString: String? = SharePayloadExtractor.sanitizeHttpUrl(urlString)
    val normalizedText: String = text.trim()
    val normalizedTitle: String? = SharePayloadExtractor.normalizeTitle(title)
    val normalizedOrigin: String? = originSerialized?.trim()?.lowercase()?.ifEmpty { null }
    val normalizedServerLabel: String? = serverLabel?.trim()?.ifEmpty { null }
}

/** Persistent offline capture entry stored atomically in `capture-queue/queue.json`. */
@Serializable
data class QueuedCaptureItem(
    val id: String,
    /** Stable client idempotency key forwarded to `POST /api/notes/vaults/:id/capture`. */
    val captureId: String,
    val dedupKey: String,
    val profileId: String,
    val hostId: String? = null,
    val vaultId: String? = null,
    val plannerChatId: String? = null,
    val destination: CaptureDestination,
    val urlString: String? = null,
    val text: String = "",
    val title: String? = null,
    val attachments: List<QueuedCaptureAttachment> = emptyList(),
    val createdAtEpochMs: Long,
    val updatedAtEpochMs: Long = createdAtEpochMs,
    /** Server-side / transient failure count (counts toward [maxAttempts]). */
    val attemptCount: Int = 0,
    /** Consecutive connectivity-failure count used purely for exponential backoff while offline. */
    val connectivityFailureCount: Int = 0,
    val maxAttempts: Int = CaptureRetryPolicy.DEFAULT.maxAttempts,
    val nextRetryAtEpochMs: Long? = null,
    val lastError: String? = null,
    val status: QueuedCaptureStatus = QueuedCaptureStatus.PENDING,
    /** Serialized origin (`scheme://host[:port]`) the capture was authored for. */
    val originSerialized: String? = null,
    val serverLabel: String? = null,
    /** Non-null when the originating server was removed or changed to a different origin. */
    val detachedFromServerReason: String? = null,
) {
    val isDetachedFromServer: Boolean
        get() = detachedFromServerReason != null

    val totalAttachmentBytes: Long
        get() = attachments.sumOf { it.byteCount.toLong() }

    fun isDue(nowEpochMs: Long): Boolean {
        if (isDetachedFromServer) return false
        return when (status) {
            QueuedCaptureStatus.PENDING,
            QueuedCaptureStatus.FAILED_RETRYABLE,
            -> nextRetryAtEpochMs == null || nextRetryAtEpochMs <= nowEpochMs

            QueuedCaptureStatus.UPLOADING,
            QueuedCaptureStatus.FAILED_PERMANENT,
            -> false
        }
    }
}

/** Deterministic exponential backoff and retry cap for offline captures. */
data class CaptureRetryPolicy(
    val maxAttempts: Int = 5,
    val baseDelayMs: Long = 15_000L,
    val maxDelayMs: Long = 3_600_000L,
    val dedupWindowMs: Long = 600_000L,
    val orphanGracePeriodMs: Long = 300_000L,
) {
    /** Delay in ms before the next retry after `attemptCount` failures (1-based). */
    fun delayMs(afterAttempt: Int): Long {
        val exponent = (afterAttempt - 1).coerceIn(0, 20)
        val raw = baseDelayMs.toDouble() * 2.0.pow(exponent.toDouble())
        return min(maxDelayMs.toDouble(), raw).toLong()
    }

    companion object {
        val DEFAULT = CaptureRetryPolicy()
    }
}

/** Error surfaced when `queue.json` cannot be read or decoded (never silently treated as empty). */
sealed class CaptureQueueIndexError(message: String) : IOException(message) {
    data class CorruptIndex(val quarantinedFileName: String?) : CaptureQueueIndexError(
        if (quarantinedFileName != null) {
            "Offline capture queue was corrupted and moved to $quarantinedFileName."
        } else {
            "Offline capture queue could not be decoded."
        },
    )

    data class Unreadable(val detail: String) : CaptureQueueIndexError(
        "Could not read offline capture queue: $detail",
    )
}

/** Queue capacity and per-item rejection reasons. */
sealed class CaptureQueueRejectionReason(val userMessage: String) {
    data object EmptyContent : CaptureQueueRejectionReason("Nothing to save.")
    data object MissingUrlForClip :
        CaptureQueueRejectionReason("Notes Clip requires a valid http:// or https:// URL.")

    data object MissingVaultForNotes :
        CaptureQueueRejectionReason("Select a Notes vault before saving.")

    data class AttachmentsUnsupportedByDestination(val destination: CaptureDestination) :
        CaptureQueueRejectionReason(
            "${destination.displayName} can't include attachments — remove them or pick Daily Note, Inbox, or Pocket Agent.",
        )

    data class QueueFull(val maxItems: Int) : CaptureQueueRejectionReason(
        "Offline capture queue is full ($maxItems items). Open PocketAgent to sync.",
    )

    data class StorageQuotaExceeded(val maxBytes: Long) : CaptureQueueRejectionReason(
        "Offline capture storage limit reached. Open PocketAgent to sync pending items.",
    )

    data class AttachmentTooLarge(val fileName: String, val maxBytes: Int) : CaptureQueueRejectionReason(
        "\"$fileName\" exceeds the ${maxOf(1, maxBytes / (1024 * 1024))} MB limit.",
    )

    data class TooManyAttachments(val maxCount: Int) : CaptureQueueRejectionReason(
        "At most $maxCount attachments can be queued per capture.",
    )

    data class CorruptIndex(val quarantinedFileName: String?) : CaptureQueueRejectionReason(
        "The offline queue index was corrupted and quarantined. Please try saving again.",
    )

    data class PersistenceFailed(val detail: String) : CaptureQueueRejectionReason(
        "Could not save offline capture: $detail",
    )
}

sealed class EnqueueCaptureResult {
    data class Enqueued(val item: QueuedCaptureItem) : EnqueueCaptureResult()
    data class Deduplicated(val item: QueuedCaptureItem) : EnqueueCaptureResult()
    data class Rejected(val reason: CaptureQueueRejectionReason) : EnqueueCaptureResult()
}

/** Outcome of attempting to deliver one capture item to the server/Hub. */
sealed class CaptureDeliveryResult {
    data object Succeeded : CaptureDeliveryResult()
    data object Deduplicated : CaptureDeliveryResult()
    data class ConnectivityFailure(
        val message: String,
        val progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
    ) : CaptureDeliveryResult()

    data class Retryable(
        val message: String,
        val progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
    ) : CaptureDeliveryResult()

    data class NeedsAuth(
        val progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
    ) : CaptureDeliveryResult()

    data class PermanentFailure(val message: String) : CaptureDeliveryResult()
}

data class CaptureFlushReport(
    val attempted: Int = 0,
    val succeeded: Int = 0,
    val deduplicated: Int = 0,
    val retryScheduled: Int = 0,
    val permanentFailed: Int = 0,
    val pausedForAuth: Boolean = false,
    val pausedForOffline: Boolean = false,
    val remainingPending: Int = 0,
)

/**
 * Computes deterministic, compact deduplication keys without storing raw text
 * (dual 64-bit FNV-1a across canonical fields + attachment fingerprints).
 */
object CaptureQueueDedup {
    fun key(draft: CaptureDraft): String {
        val components = ArrayList<String>().apply {
            add("v1")
            add(draft.profileId.lowercase())
            add(draft.normalizedHostId.orEmpty())
            add(draft.normalizedVaultId.orEmpty())
            add(draft.normalizedPlannerChatId.orEmpty())
            add(draft.destination.wireValue)
            if (draft.destination == CaptureDestination.NOTES_CLIP) {
                add(canonicalClipUrl(draft.normalizedUrlString.orEmpty()))
                add(draft.normalizedText)
            } else {
                add(draft.normalizedUrlString.orEmpty())
                add(draft.normalizedTitle.orEmpty())
                add(draft.normalizedText)
            }
            for (att in draft.attachments) {
                val hash = fnv1a128Hex(att.bytes)
                add("${att.sanitizedFileName}|${att.normalizedMimeType}|${att.bytes.size}|$hash")
            }
        }
        return fnv1a128Hex(components.joinToString("\u001f").toByteArray(Charsets.UTF_8))
    }

    internal fun canonicalClipUrl(raw: String): String {
        if (raw.isEmpty()) return ""
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return raw
        }
        val scheme = uri.scheme?.lowercase() ?: return raw
        val host = uri.host?.lowercase() ?: return raw
        val port = uri.port
        val normalizedPort = if (port == -1 || port == ServerURLNormalizer.defaultPort(scheme)) null else port
        var path = uri.rawPath.orEmpty()
        while (path.length > 1 && path.endsWith("/")) {
            path = path.dropLast(1)
        }
        if (path == "/") path = ""
        val query = uri.rawQuery?.let { "?$it" }.orEmpty()
        val hostPart = if (host.contains(':')) "[$host]" else host
        val portPart = normalizedPort?.let { ":$it" }.orEmpty()
        return "$scheme://$hostPart$portPart$path$query"
    }

    internal fun fnv1a128Hex(data: ByteArray): String {
        val primeA = 1099511628211L
        val primeB = (0x100000001b3L xor -0x61c8864680b583ebL) or 1L
        var hashA = -3750763034362895579L // 14695981039346656037UL
        var hashB = -3750763034362895579L xor 0x517cc1b727220a95L
        for (idx in data.indices) {
            val b = (data[idx].toInt() and 0xff).toLong()
            hashA = (hashA xor b) * primeA
            hashB = (hashB xor b xor (idx and 0xff).toLong()) * primeB
        }
        return "%016x%016x".format(hashA, hashB)
    }
}

/** Scoped counts of queued offline captures split between active server, other servers, and detached items. */
data class ScopedCaptureQueueCounts(
    val activePending: Int = 0,
    val activeFailed: Int = 0,
    val otherServersTotal: Int = 0,
    val detachedCount: Int = 0,
) {
    val activeTotal: Int
        get() = activePending + activeFailed

    val allServersTotal: Int
        get() = activeTotal + otherServersTotal + detachedCount

    companion object {
        val ZERO = ScopedCaptureQueueCounts()

        fun compute(items: List<QueuedCaptureItem>, activeProfileId: String?): ScopedCaptureQueueCounts {
            var activePending = 0
            var activeFailed = 0
            var otherServersTotal = 0
            var detachedCount = 0
            for (item in items) {
                if (item.isDetachedFromServer) {
                    detachedCount += 1
                    continue
                }
                if (activeProfileId == null) {
                    otherServersTotal += 1
                    continue
                }
                if (item.profileId == activeProfileId) {
                    if (item.status == QueuedCaptureStatus.FAILED_PERMANENT) {
                        activeFailed += 1
                    } else {
                        activePending += 1
                    }
                } else {
                    otherServersTotal += 1
                }
            }
            return ScopedCaptureQueueCounts(
                activePending = activePending,
                activeFailed = activeFailed,
                otherServersTotal = otherServersTotal,
                detachedCount = detachedCount,
            )
        }
    }
}

@Serializable
private data class QueuedCaptureIndex(
    val version: Int = 1,
    val items: List<QueuedCaptureItem> = emptyList(),
)

/**
 * Atomic, file-locked persistent offline capture queue backed by `queue.json` and
 * isolated staged attachment files inside `queueDir/attachments/`.
 *
 * Concurrency & safety invariants (mirroring iOS `OfflineCaptureQueueStore`):
 * - Serializes both intra-process threads ([ReentrantLock]) and cross-process access
 *   (`FileChannel.lock()` on `queue.lock`).
 * - Re-reads `queue.json` under the lock on every mutation and writes atomically (`tmp` + `fsync` + `ATOMIC_MOVE`).
 * - Treats a corrupt or unreadable `queue.json` as an explicit [CaptureQueueIndexError],
 *   quarantining corrupt files to `queue.corrupt-<epochMs>-<id>.json` instead of silently
 *   discarding data or pruning attachments.
 * - Preserves `captureId`, `uploadedAttachmentId`, and `plannerChatId` across retries for
 *   strict idempotency.
 */
class OfflineCaptureQueueStore(
    val queueDir: File,
    val policy: CaptureRetryPolicy = CaptureRetryPolicy.DEFAULT,
    val maxQueuedItems: Int = 100,
    val maxTotalAttachmentBytes: Long = 100L * 1024L * 1024L,
) {
    val indexFile: File = File(queueDir, "queue.json")
    val lockFile: File = File(queueDir, "queue.lock")
    val attachmentsDir: File = File(queueDir, "attachments")

    private val processLock: ReentrantLock = processLockFor(queueDir)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        prettyPrint = false
    }

    @Volatile
    private var lastErrorMessage: String? = null

    val lastIndexError: String?
        get() = lastErrorMessage

    @Throws(CaptureQueueIndexError::class)
    fun loadAllItems(): List<QueuedCaptureItem> = withLockedQueue {
        loadIndexLocked().items.sortedBy { it.createdAtEpochMs }
    }

    fun allItems(): List<QueuedCaptureItem> = try {
        loadAllItems()
    } catch (_: Exception) {
        emptyList()
    }

    fun items(profileId: String): List<QueuedCaptureItem> =
        allItems().filter { it.profileId == profileId && !it.isDetachedFromServer }

    fun detachedItems(): List<QueuedCaptureItem> =
        allItems().filter { it.isDetachedFromServer }

    fun pendingCount(profileId: String? = null): Int =
        allItems().count { item ->
            !item.isDetachedFromServer &&
                (profileId == null || item.profileId == profileId) &&
                item.status != QueuedCaptureStatus.FAILED_PERMANENT
        }

    fun scopedCounts(activeProfileId: String?): ScopedCaptureQueueCounts =
        ScopedCaptureQueueCounts.compute(allItems(), activeProfileId)

    fun dueItems(profileId: String? = null, nowEpochMs: Long = System.currentTimeMillis()): List<QueuedCaptureItem> =
        allItems().filter { item ->
            (profileId == null || item.profileId == profileId) && item.isDue(nowEpochMs)
        }

    fun nextRetryAtEpochMs(profileId: String? = null): Long? =
        allItems()
            .asSequence()
            .filter { !it.isDetachedFromServer && (profileId == null || it.profileId == profileId) }
            .filter { it.status == QueuedCaptureStatus.PENDING || it.status == QueuedCaptureStatus.FAILED_RETRYABLE }
            .mapNotNull { it.nextRetryAtEpochMs }
            .minOrNull()

    fun attachmentFile(attachment: QueuedCaptureAttachment): File =
        File(attachmentsDir, attachment.storedFileName)

    fun quarantinedIndexFiles(): List<File> = try {
        withLockedQueue {
            queueDir.listFiles()
                ?.filter { it.name.startsWith("queue.corrupt-") && it.name.endsWith(".json") }
                ?.sortedBy { it.name }
                ?: emptyList()
        }
    } catch (_: Exception) {
        emptyList()
    }

    fun enqueue(draft: CaptureDraft, nowEpochMs: Long = System.currentTimeMillis()): EnqueueCaptureResult {
        validate(draft)?.let { return EnqueueCaptureResult.Rejected(it) }

        return try {
            withLockedQueue {
                val index = try {
                    loadIndexLocked()
                } catch (err: CaptureQueueIndexError.CorruptIndex) {
                    return@withLockedQueue EnqueueCaptureResult.Rejected(
                        CaptureQueueRejectionReason.CorruptIndex(err.quarantinedFileName),
                    )
                } catch (err: Exception) {
                    return@withLockedQueue EnqueueCaptureResult.Rejected(
                        CaptureQueueRejectionReason.PersistenceFailed(err.message ?: "unreadable queue"),
                    )
                }

                val dedupKey = CaptureQueueDedup.key(draft)
                val existing = index.items.firstOrNull { item ->
                    if (item.isDetachedFromServer) return@firstOrNull false
                    if (item.dedupKey != dedupKey && item.captureId != draft.normalizedCaptureId) {
                        return@firstOrNull false
                    }
                    if (item.status == QueuedCaptureStatus.PENDING ||
                        item.status == QueuedCaptureStatus.UPLOADING ||
                        item.status == QueuedCaptureStatus.FAILED_RETRYABLE
                    ) {
                        true
                    } else {
                        (nowEpochMs - item.updatedAtEpochMs) <= policy.dedupWindowMs
                    }
                }
                if (existing != null) {
                    return@withLockedQueue EnqueueCaptureResult.Deduplicated(existing)
                }

                if (index.items.size >= maxQueuedItems) {
                    return@withLockedQueue EnqueueCaptureResult.Rejected(
                        CaptureQueueRejectionReason.QueueFull(maxQueuedItems),
                    )
                }

                val incomingBytes = draft.attachments.sumOf { it.bytes.size.toLong() }
                val existingBytes = index.items.sumOf { it.totalAttachmentBytes }
                if (existingBytes + incomingBytes > maxTotalAttachmentBytes) {
                    return@withLockedQueue EnqueueCaptureResult.Rejected(
                        CaptureQueueRejectionReason.StorageQuotaExceeded(maxTotalAttachmentBytes),
                    )
                }

                ensureDirectoriesLocked()
                val storedAttachments = ArrayList<QueuedCaptureAttachment>()
                val writtenFiles = ArrayList<File>()
                try {
                    for (att in draft.attachments) {
                        val attId = UUID.randomUUID().toString().lowercase()
                        val safeName = att.sanitizedFileName
                        val storedName = "$attId-$safeName"
                        val destFile = File(attachmentsDir, storedName)
                        writeAtomically(destFile, att.bytes)
                        writtenFiles.add(destFile)
                        storedAttachments.add(
                            QueuedCaptureAttachment(
                                id = attId,
                                originalFileName = safeName,
                                storedFileName = storedName,
                                mimeType = att.normalizedMimeType,
                                byteCount = att.bytes.size,
                                uploadedAttachmentId = att.uploadedAttachmentId,
                            ),
                        )
                    }

                    val item = QueuedCaptureItem(
                        id = draft.id,
                        captureId = draft.normalizedCaptureId,
                        dedupKey = dedupKey,
                        profileId = draft.profileId,
                        hostId = draft.normalizedHostId,
                        vaultId = draft.normalizedVaultId,
                        plannerChatId = draft.normalizedPlannerChatId,
                        destination = draft.destination,
                        urlString = draft.normalizedUrlString,
                        text = draft.normalizedText,
                        title = draft.normalizedTitle,
                        attachments = storedAttachments,
                        createdAtEpochMs = nowEpochMs,
                        updatedAtEpochMs = nowEpochMs,
                        attemptCount = 0,
                        connectivityFailureCount = 0,
                        maxAttempts = policy.maxAttempts,
                        nextRetryAtEpochMs = null,
                        lastError = null,
                        status = QueuedCaptureStatus.PENDING,
                        originSerialized = draft.normalizedOrigin,
                        serverLabel = draft.normalizedServerLabel,
                        detachedFromServerReason = null,
                    )
                    saveIndexLocked(index.copy(items = index.items + item))
                    EnqueueCaptureResult.Enqueued(item)
                } catch (err: Exception) {
                    for (f in writtenFiles) {
                        f.delete()
                    }
                    EnqueueCaptureResult.Rejected(
                        CaptureQueueRejectionReason.PersistenceFailed(err.message ?: "write failed"),
                    )
                }
            }
        } catch (err: Exception) {
            EnqueueCaptureResult.Rejected(
                CaptureQueueRejectionReason.PersistenceFailed(err.message ?: "lock failed"),
            )
        }
    }

    /** Atomically claims `id` as [QueuedCaptureStatus.UPLOADING] only if still due. */
    fun markUploading(id: String, nowEpochMs: Long = System.currentTimeMillis()): QueuedCaptureItem? = try {
        withLockedQueue {
            val index = loadIndexLocked()
            val pos = index.items.indexOfFirst { it.id == id }
            if (pos < 0 || !index.items[pos].isDue(nowEpochMs)) return@withLockedQueue null
            val updated = index.items[pos].copy(
                status = QueuedCaptureStatus.UPLOADING,
                updatedAtEpochMs = nowEpochMs,
            )
            val nextItems = index.items.toMutableList().apply { set(pos, updated) }
            saveIndexLocked(index.copy(items = nextItems))
            updated
        }
    } catch (_: Exception) {
        null
    }

    /** Removes the item and deletes all staged attachment files from disk immediately. */
    fun markSucceeded(id: String) {
        remove(id)
    }

    /**
     * Records a connectivity/offline failure with exponential backoff WITHOUT incrementing
     * `attemptCount` or ever marking the item permanently failed.
     */
    fun markConnectivityFailure(
        id: String,
        error: String,
        progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
        nowEpochMs: Long = System.currentTimeMillis(),
    ): QueuedCaptureItem? = updateItem(id) { item ->
        val withProgress = applyProgress(progress, item)
        val nextConnectivityCount = withProgress.connectivityFailureCount + 1
        withProgress.copy(
            connectivityFailureCount = nextConnectivityCount,
            updatedAtEpochMs = nowEpochMs,
            lastError = error.take(300),
            status = QueuedCaptureStatus.FAILED_RETRYABLE,
            nextRetryAtEpochMs = nowEpochMs + policy.delayMs(afterAttempt = nextConnectivityCount),
        )
    }

    fun markFailed(
        id: String,
        error: String,
        retryable: Boolean,
        countsTowardRetryCap: Boolean = true,
        progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
        nowEpochMs: Long = System.currentTimeMillis(),
    ): QueuedCaptureItem? {
        if (retryable && !countsTowardRetryCap) {
            return markConnectivityFailure(id, error, progress, nowEpochMs)
        }
        return updateItem(id) { item ->
            val withProgress = applyProgress(progress, item)
            val nextAttempt = withProgress.attemptCount + 1
            if (retryable && nextAttempt < withProgress.maxAttempts) {
                withProgress.copy(
                    attemptCount = nextAttempt,
                    connectivityFailureCount = 0,
                    updatedAtEpochMs = nowEpochMs,
                    lastError = error.take(300),
                    status = QueuedCaptureStatus.FAILED_RETRYABLE,
                    nextRetryAtEpochMs = nowEpochMs + policy.delayMs(afterAttempt = nextAttempt),
                )
            } else {
                withProgress.copy(
                    attemptCount = nextAttempt,
                    connectivityFailureCount = 0,
                    updatedAtEpochMs = nowEpochMs,
                    lastError = error.take(300),
                    status = QueuedCaptureStatus.FAILED_PERMANENT,
                    nextRetryAtEpochMs = null,
                )
            }
        }
    }

    /** Keeps the item pending without burning an attempt when the server asks for sign-in (401/403). */
    fun markNeedsAuth(
        id: String,
        progress: CaptureDeliveryProgress = CaptureDeliveryProgress(),
        nowEpochMs: Long = System.currentTimeMillis(),
    ): QueuedCaptureItem? = updateItem(id) { item ->
        applyProgress(progress, item).copy(
            status = QueuedCaptureStatus.PENDING,
            updatedAtEpochMs = nowEpochMs,
            nextRetryAtEpochMs = null,
            lastError = "Sign in to PocketAgent to sync queued captures.",
        )
    }

    fun resetForImmediateRetry(id: String, nowEpochMs: Long = System.currentTimeMillis()): QueuedCaptureItem? =
        updateItem(id) { item ->
            if (item.isDetachedFromServer) return@updateItem item
            item.copy(
                status = QueuedCaptureStatus.PENDING,
                attemptCount = 0,
                connectivityFailureCount = 0,
                nextRetryAtEpochMs = null,
                lastError = null,
                updatedAtEpochMs = nowEpochMs,
            )
        }

    fun resetAllForImmediateRetry(profileId: String, nowEpochMs: Long = System.currentTimeMillis()): Int = try {
        withLockedQueue {
            val index = loadIndexLocked()
            var count = 0
            val next = index.items.map { item ->
                if (item.profileId == profileId && !item.isDetachedFromServer) {
                    count += 1
                    item.copy(
                        status = QueuedCaptureStatus.PENDING,
                        attemptCount = 0,
                        connectivityFailureCount = 0,
                        nextRetryAtEpochMs = null,
                        lastError = null,
                        updatedAtEpochMs = nowEpochMs,
                    )
                } else {
                    item
                }
            }
            if (count > 0) saveIndexLocked(index.copy(items = next))
            count
        }
    } catch (_: Exception) {
        0
    }

    /**
     * Detaches queued captures bound to `profileId` when that server's origin changes or
     * the server is deleted, preserving unsent data while guaranteeing it never flushes
     * to a different origin.
     */
    fun detachItemsFromServer(
        profileId: String,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Int = try {
        withLockedQueue {
            val index = loadIndexLocked()
            var detached = 0
            val next = index.items.map { item ->
                if (item.profileId == profileId && !item.isDetachedFromServer) {
                    detached += 1
                    item.copy(
                        originSerialized = item.originSerialized ?: previousOrigin?.serialized?.lowercase(),
                        serverLabel = item.serverLabel ?: previousProfileName,
                        detachedFromServerReason = reason,
                        lastError = reason,
                        nextRetryAtEpochMs = null,
                        status = QueuedCaptureStatus.PENDING,
                        updatedAtEpochMs = nowEpochMs,
                    )
                } else {
                    item
                }
            }
            if (detached > 0) saveIndexLocked(index.copy(items = next))
            detached
        }
    } catch (_: Exception) {
        0
    }

    fun discardDetachedItems(): Int = try {
        withLockedQueue {
            val index = loadIndexLocked()
            val kept = ArrayList<QueuedCaptureItem>()
            var removed = 0
            for (item in index.items) {
                if (item.isDetachedFromServer) {
                    deleteAttachmentFilesLocked(item)
                    removed += 1
                } else {
                    kept.add(item)
                }
            }
            if (removed > 0) saveIndexLocked(index.copy(items = kept))
            removed
        }
    } catch (_: Exception) {
        0
    }

    /** Moves items left in [QueuedCaptureStatus.UPLOADING] after a crash/kill back to [QueuedCaptureStatus.PENDING]. */
    fun recoverInterruptedUploads(
        nowEpochMs: Long = System.currentTimeMillis(),
        staleAfterMs: Long = 0L,
    ): Int = try {
        withLockedQueue {
            val index = loadIndexLocked()
            var recovered = 0
            val next = index.items.map { item ->
                if (item.status == QueuedCaptureStatus.UPLOADING &&
                    (staleAfterMs <= 0L || nowEpochMs - item.updatedAtEpochMs >= staleAfterMs)
                ) {
                    recovered += 1
                    item.copy(
                        status = QueuedCaptureStatus.PENDING,
                        updatedAtEpochMs = nowEpochMs,
                    )
                } else {
                    item
                }
            }
            if (recovered > 0) saveIndexLocked(index.copy(items = next))
            recovered
        }
    } catch (_: Exception) {
        0
    }

    fun remove(id: String) {
        try {
            withLockedQueue {
                val index = loadIndexLocked()
                val pos = index.items.indexOfFirst { it.id == id }
                if (pos < 0) return@withLockedQueue
                val removed = index.items[pos]
                deleteAttachmentFilesLocked(removed)
                val next = index.items.toMutableList().apply { removeAt(pos) }
                saveIndexLocked(index.copy(items = next))
            }
        } catch (_: Exception) {
        }
    }

    fun removeAll(profileId: String, includeDetached: Boolean = false) {
        try {
            withLockedQueue {
                val index = loadIndexLocked()
                val kept = ArrayList<QueuedCaptureItem>()
                var changed = false
                for (item in index.items) {
                    if (item.profileId == profileId && (includeDetached || !item.isDetachedFromServer)) {
                        deleteAttachmentFilesLocked(item)
                        changed = true
                    } else {
                        kept.add(item)
                    }
                }
                if (changed) saveIndexLocked(index.copy(items = kept))
            }
        } catch (_: Exception) {
        }
    }

    /**
     * Deletes unreferenced attachment files strictly under the file lock after the grace period,
     * aborting without deleting anything if `queue.json` is corrupt.
     */
    fun pruneOrphanedAttachmentFiles(
        nowEpochMs: Long = System.currentTimeMillis(),
        gracePeriodMs: Long = policy.orphanGracePeriodMs,
    ): Int = try {
        withLockedQueue {
            val index = loadIndexLocked()
            val referenced = index.items.flatMapTo(HashSet()) { item ->
                item.attachments.map { it.storedFileName }
            }
            val files = attachmentsDir.listFiles() ?: return@withLockedQueue 0
            var removed = 0
            val effectiveGrace = maxOf(0L, gracePeriodMs)
            for (file in files) {
                if (!file.isFile || file.name in referenced) continue
                if (effectiveGrace > 0L && nowEpochMs - file.lastModified() < effectiveGrace) {
                    continue
                }
                if (file.delete()) {
                    removed += 1
                }
            }
            removed
        }
    } catch (_: Exception) {
        0
    }

    private fun applyProgress(progress: CaptureDeliveryProgress, item: QueuedCaptureItem): QueuedCaptureItem {
        val nextChatId = progress.resolvedPlannerChatId?.takeIf { it.isNotEmpty() } ?: item.plannerChatId
        val nextAttachments = if (progress.clearStagedAttachmentIds) {
            item.attachments.map { it.copy(uploadedAttachmentId = null) }
        } else if (progress.uploadedAttachmentIds.isNotEmpty()) {
            item.attachments.mapIndexed { idx, att ->
                val uploadedId = progress.uploadedAttachmentIds[idx]
                if (uploadedId != null) att.copy(uploadedAttachmentId = uploadedId) else att
            }
        } else {
            item.attachments
        }
        return item.copy(
            plannerChatId = nextChatId,
            attachments = nextAttachments,
        )
    }

    private fun validate(draft: CaptureDraft): CaptureQueueRejectionReason? {
        if (!CaptureDestinationPolicy.supportsAttachments(draft.destination) && draft.attachments.isNotEmpty()) {
            return CaptureQueueRejectionReason.AttachmentsUnsupportedByDestination(draft.destination)
        }
        if (draft.attachments.size > SharePayloadExtractor.MAX_ATTACHMENTS) {
            return CaptureQueueRejectionReason.TooManyAttachments(SharePayloadExtractor.MAX_ATTACHMENTS)
        }
        for (att in draft.attachments) {
            if (att.bytes.size > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                return CaptureQueueRejectionReason.AttachmentTooLarge(
                    att.sanitizedFileName,
                    SharePayloadExtractor.MAX_ATTACHMENT_BYTES,
                )
            }
        }
        if (draft.destination == CaptureDestination.NOTES_CLIP && draft.normalizedUrlString == null) {
            return CaptureQueueRejectionReason.MissingUrlForClip
        }
        if (draft.destination.requiresVault && draft.normalizedVaultId == null) {
            return CaptureQueueRejectionReason.MissingVaultForNotes
        }
        val hasAny = draft.normalizedUrlString != null ||
            draft.normalizedText.isNotEmpty() ||
            draft.attachments.isNotEmpty()
        if (!hasAny) {
            return CaptureQueueRejectionReason.EmptyContent
        }
        return null
    }

    private fun updateItem(id: String, mutate: (QueuedCaptureItem) -> QueuedCaptureItem): QueuedCaptureItem? = try {
        withLockedQueue {
            val index = loadIndexLocked()
            val pos = index.items.indexOfFirst { it.id == id }
            if (pos < 0) return@withLockedQueue null
            val updated = mutate(index.items[pos])
            val next = index.items.toMutableList().apply { set(pos, updated) }
            saveIndexLocked(index.copy(items = next))
            updated
        }
    } catch (_: Exception) {
        null
    }

    private fun deleteAttachmentFilesLocked(item: QueuedCaptureItem) {
        for (att in item.attachments) {
            File(attachmentsDir, att.storedFileName).delete()
        }
    }

    private fun ensureDirectoriesLocked() {
        if (!queueDir.exists()) queueDir.mkdirs()
        if (!attachmentsDir.exists()) attachmentsDir.mkdirs()
    }

    private fun loadIndexLocked(): QueuedCaptureIndex {
        if (!indexFile.exists()) {
            lastErrorMessage = null
            return QueuedCaptureIndex()
        }
        val raw = try {
            indexFile.readText(Charsets.UTF_8)
        } catch (err: Exception) {
            val error = CaptureQueueIndexError.Unreadable(err.message ?: "I/O failure")
            lastErrorMessage = error.message
            throw error
        }

        return try {
            val decoded = json.decodeFromString<QueuedCaptureIndex>(raw)
            lastErrorMessage = null
            decoded
        } catch (_: Exception) {
            val quarantinedName = quarantineCorruptIndexLocked()
            val error = CaptureQueueIndexError.CorruptIndex(quarantinedName)
            lastErrorMessage = error.message
            throw error
        }
    }

    private fun quarantineCorruptIndexLocked(): String? {
        val stamp = System.currentTimeMillis()
        val suffix = UUID.randomUUID().toString().lowercase().take(8)
        val name = "queue.corrupt-$stamp-$suffix.json"
        val dest = File(queueDir, name)
        return try {
            Files.move(
                indexFile.toPath(),
                dest.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            name
        } catch (_: Exception) {
            if (indexFile.renameTo(dest)) name else null
        }
    }

    private fun saveIndexLocked(index: QueuedCaptureIndex) {
        ensureDirectoriesLocked()
        val bytes = json.encodeToString(index).toByteArray(Charsets.UTF_8)
        writeAtomically(indexFile, bytes)
        lastErrorMessage = null
    }

    private fun writeAtomically(destFile: File, bytes: ByteArray) {
        val parent = destFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmpFile = File(parent, ".${destFile.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmpFile.toPath(),
                    destFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(
                    tmpFile.toPath(),
                    destFile.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                )
            }
        } catch (err: Exception) {
            tmpFile.delete()
            throw err
        }
    }

    private fun <T> withLockedQueue(block: () -> T): T = processLock.withLock {
        if (!queueDir.exists()) queueDir.mkdirs()
        FileChannel.open(
            lockFile.toPath(),
            StandardOpenOption.CREATE,
            StandardOpenOption.WRITE,
            StandardOpenOption.READ,
        ).use { channel ->
            channel.lock().use {
                block()
            }
        }
    }

    companion object {
        private val processLocksByPath = ConcurrentHashMap<String, ReentrantLock>()

        private fun processLockFor(dir: File): ReentrantLock {
            val key = try {
                dir.canonicalPath
            } catch (_: Exception) {
                dir.absolutePath
            }
            return processLocksByPath.computeIfAbsent(key) { ReentrantLock() }
        }
    }
}

/** Transport seam for delivering queued captures (implemented by [HttpCaptureTransport] and fakes in tests). */
interface CaptureTransport {
    suspend fun deliver(
        item: QueuedCaptureItem,
        profile: ServerProfile,
        store: OfflineCaptureQueueStore,
    ): CaptureDeliveryResult
}

/** Coordinates FIFO flushing of due queued captures for a server profile. */
class CaptureQueueFlusher(
    private val store: OfflineCaptureQueueStore,
    private val transport: CaptureTransport,
) {
    suspend fun flush(
        profile: ServerProfile,
        nowEpochMs: Long = System.currentTimeMillis(),
        staleUploadMs: Long = 180_000L,
    ): CaptureFlushReport {
        store.recoverInterruptedUploads(nowEpochMs = nowEpochMs, staleAfterMs = staleUploadMs)
        val due = store.dueItems(profileId = profile.id, nowEpochMs = nowEpochMs)
        if (due.isEmpty()) {
            return CaptureFlushReport(remainingPending = store.pendingCount(profileId = profile.id))
        }

        var attempted = 0
        var succeeded = 0
        var deduplicated = 0
        var retryScheduled = 0
        var permanentFailed = 0
        var pausedForAuth = false
        var pausedForOffline = false

        val profileOrigin = profile.origin?.serialized?.lowercase()
        for (candidate in due) {
            if (candidate.isDetachedFromServer) continue
            val boundOrigin = candidate.originSerialized
            if (boundOrigin != null && profileOrigin != null && boundOrigin != profileOrigin) {
                store.detachItemsFromServer(
                    profileId = candidate.profileId,
                    previousProfileName = candidate.serverLabel ?: boundOrigin,
                    previousOrigin = Origin.fromUrlString(boundOrigin),
                    reason = "Belongs to ${candidate.serverLabel ?: boundOrigin} ($boundOrigin) — server URL changed. Discard explicitly when no longer needed.",
                    nowEpochMs = nowEpochMs,
                )
                continue
            }

            val claimed = store.markUploading(candidate.id, nowEpochMs = nowEpochMs) ?: continue
            attempted += 1
            when (val outcome = transport.deliver(claimed, profile, store)) {
                CaptureDeliveryResult.Succeeded -> {
                    store.markSucceeded(claimed.id)
                    succeeded += 1
                }

                CaptureDeliveryResult.Deduplicated -> {
                    store.markSucceeded(claimed.id)
                    deduplicated += 1
                }

                is CaptureDeliveryResult.ConnectivityFailure -> {
                    store.markConnectivityFailure(
                        id = claimed.id,
                        error = outcome.message,
                        progress = outcome.progress,
                        nowEpochMs = nowEpochMs,
                    )
                    retryScheduled += 1
                    pausedForOffline = true
                }

                is CaptureDeliveryResult.Retryable -> {
                    val updated = store.markFailed(
                        id = claimed.id,
                        error = outcome.message,
                        retryable = true,
                        countsTowardRetryCap = true,
                        progress = outcome.progress,
                        nowEpochMs = nowEpochMs,
                    )
                    if (updated?.status == QueuedCaptureStatus.FAILED_PERMANENT) {
                        permanentFailed += 1
                    } else {
                        retryScheduled += 1
                    }
                }

                is CaptureDeliveryResult.PermanentFailure -> {
                    store.markFailed(
                        id = claimed.id,
                        error = outcome.message,
                        retryable = false,
                        nowEpochMs = nowEpochMs,
                    )
                    permanentFailed += 1
                }

                is CaptureDeliveryResult.NeedsAuth -> {
                    store.markNeedsAuth(
                        id = claimed.id,
                        progress = outcome.progress,
                        nowEpochMs = nowEpochMs,
                    )
                    pausedForAuth = true
                }
            }

            if (pausedForAuth || pausedForOffline) break
        }

        return CaptureFlushReport(
            attempted = attempted,
            succeeded = succeeded,
            deduplicated = deduplicated,
            retryScheduled = retryScheduled,
            permanentFailed = permanentFailed,
            pausedForAuth = pausedForAuth,
            pausedForOffline = pausedForOffline,
            remainingPending = store.pendingCount(profileId = profile.id),
        )
    }
}

/** Non-secret cached Notes vault option for Share Sheet target selection. */
@Serializable
data class CaptureVaultOption(
    val id: String,
    val name: String,
)

/** Non-secret cached Hub host option for Share Sheet target selection. */
@Serializable
data class CaptureHostOption(
    val hostId: String,
    val label: String,
    val online: Boolean = true,
)

object CaptureTargetMetadataParser {
    private val json = Json { ignoreUnknownKeys = true }

    fun parseVaults(rawJson: String): List<CaptureVaultOption> = try {
        val root = json.parseToJsonElement(rawJson)
        val arr: JsonArray = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["vaults"] as? JsonArray) ?: (root["items"] as? JsonArray) ?: return emptyList()
            else -> return emptyList()
        }
        arr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                ?: return@mapNotNull null
            val name = (obj["name"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                ?: id
            CaptureVaultOption(id = id, name = name.take(80))
        }
    } catch (_: Exception) {
        emptyList()
    }

    fun parseHubHosts(rawJson: String): List<CaptureHostOption> = try {
        val root = json.parseToJsonElement(rawJson)
        val arr: JsonArray = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["hosts"] as? JsonArray) ?: return emptyList()
            else -> return emptyList()
        }
        arr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                ?: (obj["hostId"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                ?: return@mapNotNull null
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                ?: id
            val online = (obj["online"] as? JsonPrimitive)?.booleanOrNull ?: true
            val enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true
            if (!enabled) return@mapNotNull null
            CaptureHostOption(hostId = id, label = label.take(80), online = online)
        }
    } catch (_: Exception) {
        emptyList()
    }
}

/** Pure HTTP request builder for Share Sheet & offline capture endpoints. */
object CaptureRequestBuilder {
    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class ClipUrlBody(
        val url: String,
        val note: String? = null,
    )

    @Serializable
    private data class NoteCaptureBody(
        val target: String,
        val captureId: String,
        val text: String,
        val title: String? = null,
        val attachmentIds: List<String>? = null,
        val timeZone: String,
        val timezoneOffsetMinutes: Int,
    )

    @Serializable
    private data class CreatePlannerChatBody(
        val title: String? = null,
    )

    @Serializable
    private data class SendPlannerMessageBody(
        val content: String,
        val attachments: List<String>? = null,
    )

    fun hostPrefix(hostId: String?): String {
        val trimmed = hostId?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        return "/h/${encodeSegment(trimmed)}"
    }

    fun attachmentUploadRequest(
        baseUrlString: String,
        hostId: String?,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(base) ?: return null
        val safeName = FilenameSanitizer.sanitize(fileName, fallback = "attachment")
        val encodedName = URLEncoder.encode(safeName, Charsets.UTF_8.name()).replace("+", "%20")
        return HttpRequest(
            url = "$base${hostPrefix(hostId)}/api/attachments?name=$encodedName",
            method = "POST",
            headers = mapOf(
                "Content-Type" to FilenameSanitizer.normalizeMimeType(mimeType),
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bytes,
        )
    }

    fun clipUrlRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        urlString: String,
        note: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val cleanNote = note?.trim()?.ifEmpty { null }?.take(SharePayloadExtractor.MAX_CLIP_NOTE_LENGTH)
        val body = json.encodeToString(ClipUrlBody(url = urlString, note = cleanNote))
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${hostPrefix(hostId)}/api/notes/vaults/${encodeSegment(vaultId)}/clip",
            bodyJson = body,
            cookieHeader = cookieHeader,
            acceptSse = false,
        )
    }

    fun noteCaptureRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        target: String,
        captureId: String,
        text: String,
        title: String?,
        attachmentIds: List<String>,
        timeZoneId: String = TimeZone.getDefault().id,
        timezoneOffsetMinutes: Int = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000,
        cookieHeader: String,
    ): HttpRequest? {
        val body = json.encodeToString(
            NoteCaptureBody(
                target = target,
                captureId = captureId,
                text = text,
                title = title,
                attachmentIds = attachmentIds.ifEmpty { null },
                timeZone = timeZoneId,
                timezoneOffsetMinutes = timezoneOffsetMinutes.coerceIn(-840, 840),
            ),
        )
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${hostPrefix(hostId)}/api/notes/vaults/${encodeSegment(vaultId)}/capture",
            bodyJson = body,
            cookieHeader = cookieHeader,
            acceptSse = false,
        )
    }

    fun createPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        title: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val body = json.encodeToString(CreatePlannerChatBody(title = title))
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${hostPrefix(hostId)}/api/planner/chats",
            bodyJson = body,
            cookieHeader = cookieHeader,
            acceptSse = false,
        )
    }

    fun sendPlannerMessageRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        content: String,
        attachmentIds: List<String>,
        cookieHeader: String,
    ): HttpRequest? {
        val body = json.encodeToString(
            SendPlannerMessageBody(
                content = content,
                attachments = attachmentIds.ifEmpty { null },
            ),
        )
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${hostPrefix(hostId)}/api/planner/chats/${encodeSegment(chatId)}/messages",
            bodyJson = body,
            cookieHeader = cookieHeader,
            acceptSse = true,
        )
    }

    fun listVaultsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        return HttpRequest(
            url = "$base${hostPrefix(hostId)}/api/notes/vaults",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun listHubHostsRequest(baseUrlString: String, cookieHeader: String): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        return HttpRequest(
            url = "$base/api/hub/hosts",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeJsonPost(
        baseUrlString: String,
        path: String,
        bodyJson: String,
        cookieHeader: String,
        acceptSse: Boolean,
    ): HttpRequest? {
        val base = normalizedBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(base) ?: return null
        return HttpRequest(
            url = "$base$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to if (acceptSse) "text/event-stream, application/json" else "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }

    private fun normalizedBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }

    private fun encodeSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}

/**
 * Pure-JVM [CaptureTransport] backed by [HttpTransport] (same-origin redirect enforcing).
 *
 * Preserves idempotency across retries by reusing `uploadedAttachmentId`s, `captureId`,
 * and `resolvedPlannerChatId`. If the server reports an expired/missing staged attachment ID
 * (`404` or `attachment_not_found`) when reusing IDs, clears staged IDs so the next retry
 * re-uploads from the retained local attachment files.
 */
class HttpCaptureTransport(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val timeZoneIdProvider: () -> String = { TimeZone.getDefault().id },
    private val timezoneOffsetMinutesProvider: () -> Int = {
        TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
    },
) : CaptureTransport {

    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun deliver(
        item: QueuedCaptureItem,
        profile: ServerProfile,
        store: OfflineCaptureQueueStore,
    ): CaptureDeliveryResult {
        val payloads = ArrayList<CaptureAttachmentPayload>(item.attachments.size)
        for (att in item.attachments) {
            val file = store.attachmentFile(att)
            val bytes = try {
                if (!file.exists()) {
                    return CaptureDeliveryResult.PermanentFailure(
                        "Staged file \"${att.originalFileName}\" is no longer available.",
                    )
                }
                file.readBytes()
            } catch (_: Exception) {
                return CaptureDeliveryResult.PermanentFailure(
                    "Staged file \"${att.originalFileName}\" could not be read.",
                )
            }
            payloads.add(
                CaptureAttachmentPayload(
                    fileName = att.originalFileName,
                    mimeType = att.mimeType,
                    bytes = bytes,
                    uploadedAttachmentId = att.uploadedAttachmentId,
                ),
            )
        }
        return send(
            profile = profile,
            hostId = item.hostId,
            vaultId = item.vaultId,
            plannerChatId = item.plannerChatId,
            destination = item.destination,
            captureId = item.captureId,
            urlString = item.urlString,
            text = item.text,
            title = item.title,
            attachments = payloads,
        )
    }

    suspend fun send(
        profile: ServerProfile,
        hostId: String?,
        vaultId: String?,
        plannerChatId: String?,
        destination: CaptureDestination,
        captureId: String,
        urlString: String?,
        text: String,
        title: String?,
        attachments: List<CaptureAttachmentPayload>,
    ): CaptureDeliveryResult {
        if (!CaptureDestinationPolicy.supportsAttachments(destination) && attachments.isNotEmpty()) {
            return CaptureDeliveryResult.PermanentFailure(
                CaptureSubmissionBlocker.AttachmentsUnsupportedByDestination(destination, attachments.size).userMessage,
            )
        }
        val origin = profile.origin
            ?: return CaptureDeliveryResult.PermanentFailure("Invalid server URL.")

        val uploadedMap = LinkedHashMap<Int, String>()
        var resolvedChatId = plannerChatId
        var reusedAnyAttachment = false
        for (idx in attachments.indices) {
            val existing = attachments[idx].uploadedAttachmentId?.takeIf { it.isNotEmpty() }
            if (existing != null) {
                uploadedMap[idx] = existing
                reusedAnyAttachment = true
            }
        }
        fun currentProgress(clearStaged: Boolean = false) = CaptureDeliveryProgress(
            uploadedAttachmentIds = if (clearStaged) emptyMap() else uploadedMap.toMap(),
            resolvedPlannerChatId = resolvedChatId,
            clearStagedAttachmentIds = clearStaged,
        )

        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return CaptureDeliveryResult.NeedsAuth(progress = currentProgress())

        // 1. Upload any not-yet-staged attachments via POST [/h/<id>]/api/attachments?name=...
        val attachmentIds = ArrayList<String>(attachments.size)
        for (idx in attachments.indices) {
            val existingId = uploadedMap[idx]
            if (existingId != null) {
                attachmentIds.add(existingId)
                continue
            }
            val att = attachments[idx]
            val req = CaptureRequestBuilder.attachmentUploadRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                fileName = att.sanitizedFileName,
                mimeType = att.normalizedMimeType,
                bytes = att.bytes,
                cookieHeader = cookieHeader,
            ) ?: return CaptureDeliveryResult.PermanentFailure("Could not prepare attachment upload.")

            val resp = try {
                transport.execute(req)
            } catch (_: SameOriginRedirectException) {
                return CaptureDeliveryResult.PermanentFailure("Refused unexpected cross-origin redirect.")
            } catch (err: IOException) {
                return CaptureDeliveryResult.ConnectivityFailure(
                    err.message ?: "Network unreachable during attachment upload.",
                    progress = currentProgress(),
                )
            } catch (err: Exception) {
                return CaptureDeliveryResult.Retryable(
                    err.message ?: "Attachment upload error.",
                    progress = currentProgress(),
                )
            }

            if (resp.statusCode == 401 || resp.statusCode == 403) {
                return CaptureDeliveryResult.NeedsAuth(progress = currentProgress())
            }
            if (resp.statusCode !in 200..299) {
                return classifyHttpFailure(
                    statusCode = resp.statusCode,
                    bodyBytes = resp.body,
                    fallback = "Attachment upload failed (${resp.statusCode}).",
                    progress = currentProgress(),
                    reusedAttachments = reusedAnyAttachment,
                )
            }
            val parsedId = parseJsonStringField(resp.body, "attachmentId")
                ?: return CaptureDeliveryResult.Retryable(
                    "Unexpected attachment upload response.",
                    progress = currentProgress(),
                )
            uploadedMap[idx] = parsedId
            attachmentIds.add(parsedId)
        }

        // 2. Dispatch to destination endpoint
        return when (destination) {
            CaptureDestination.NOTES_CLIP -> {
                if (vaultId == null || urlString == null) {
                    return CaptureDeliveryResult.PermanentFailure("Notes Clip requires a vault and valid URL.")
                }
                val req = CaptureRequestBuilder.clipUrlRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    urlString = urlString,
                    note = text.ifEmpty { null },
                    cookieHeader = cookieHeader,
                ) ?: return CaptureDeliveryResult.PermanentFailure("Could not build clip request.")
                executeJsonRequest(req, currentProgress(), reusedAttachments = false)
            }

            CaptureDestination.DAILY_NOTE,
            CaptureDestination.INBOX_NOTE,
            -> {
                if (vaultId == null) {
                    return CaptureDeliveryResult.PermanentFailure("Select a Notes vault.")
                }
                val target = if (destination == CaptureDestination.DAILY_NOTE) "daily" else "inbox"
                val req = CaptureRequestBuilder.noteCaptureRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    target = target,
                    captureId = captureId,
                    text = text,
                    title = if (destination == CaptureDestination.INBOX_NOTE) title else null,
                    attachmentIds = attachmentIds,
                    timeZoneId = timeZoneIdProvider(),
                    timezoneOffsetMinutes = timezoneOffsetMinutesProvider(),
                    cookieHeader = cookieHeader,
                ) ?: return CaptureDeliveryResult.PermanentFailure("Could not build capture request.")
                executeJsonRequest(req, currentProgress(), reusedAttachments = reusedAnyAttachment)
            }

            CaptureDestination.POCKET_AGENT -> {
                val chatId = resolvedChatId ?: run {
                    val createReq = CaptureRequestBuilder.createPlannerChatRequest(
                        baseUrlString = profile.urlString,
                        hostId = hostId,
                        title = title,
                        cookieHeader = cookieHeader,
                    ) ?: return CaptureDeliveryResult.PermanentFailure("Could not build Pocket Agent chat request.")

                    val resp = try {
                        transport.execute(createReq)
                    } catch (_: SameOriginRedirectException) {
                        return CaptureDeliveryResult.PermanentFailure("Refused unexpected cross-origin redirect.")
                    } catch (err: IOException) {
                        return CaptureDeliveryResult.ConnectivityFailure(
                            err.message ?: "Network unreachable.",
                            progress = currentProgress(),
                        )
                    } catch (err: Exception) {
                        return CaptureDeliveryResult.Retryable(
                            err.message ?: "Failed to create Pocket Agent chat.",
                            progress = currentProgress(),
                        )
                    }

                    if (resp.statusCode == 401 || resp.statusCode == 403) {
                        return CaptureDeliveryResult.NeedsAuth(progress = currentProgress())
                    }
                    if (resp.statusCode !in 200..299) {
                        return classifyHttpFailure(
                            statusCode = resp.statusCode,
                            bodyBytes = resp.body,
                            fallback = "Could not create chat (${resp.statusCode}).",
                            progress = currentProgress(),
                            reusedAttachments = reusedAnyAttachment,
                        )
                    }
                    val createdId = parseJsonStringField(resp.body, "id")
                        ?: return CaptureDeliveryResult.Retryable(
                            "Unexpected chat creation response.",
                            progress = currentProgress(),
                        )
                    resolvedChatId = createdId
                    createdId
                }

                val msgReq = CaptureRequestBuilder.sendPlannerMessageRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    chatId = chatId,
                    content = text,
                    attachmentIds = attachmentIds,
                    cookieHeader = cookieHeader,
                ) ?: return CaptureDeliveryResult.PermanentFailure("Could not build Pocket Agent message request.")

                val resp = try {
                    transport.execute(msgReq)
                } catch (_: SameOriginRedirectException) {
                    return CaptureDeliveryResult.PermanentFailure("Refused unexpected cross-origin redirect.")
                } catch (err: IOException) {
                    return CaptureDeliveryResult.ConnectivityFailure(
                        err.message ?: "Network unreachable.",
                        progress = currentProgress(),
                    )
                } catch (err: Exception) {
                    return CaptureDeliveryResult.Retryable(
                        err.message ?: "Could not send Pocket Agent message.",
                        progress = currentProgress(),
                    )
                }

                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    return CaptureDeliveryResult.NeedsAuth(progress = currentProgress())
                }
                if (resp.statusCode in 200..299) {
                    CaptureDeliveryResult.Succeeded
                } else {
                    classifyHttpFailure(
                        statusCode = resp.statusCode,
                        bodyBytes = resp.body,
                        fallback = "Could not send message (${resp.statusCode}).",
                        progress = currentProgress(),
                        reusedAttachments = reusedAnyAttachment,
                    )
                }
            }
        }
    }

    private suspend fun executeJsonRequest(
        req: HttpRequest,
        progress: CaptureDeliveryProgress,
        reusedAttachments: Boolean,
    ): CaptureDeliveryResult {
        val resp = try {
            transport.execute(req)
        } catch (_: SameOriginRedirectException) {
            return CaptureDeliveryResult.PermanentFailure("Refused unexpected cross-origin redirect.")
        } catch (err: IOException) {
            return CaptureDeliveryResult.ConnectivityFailure(
                err.message ?: "Network unreachable.",
                progress = progress,
            )
        } catch (err: Exception) {
            return CaptureDeliveryResult.Retryable(
                err.message ?: "Request failed.",
                progress = progress,
            )
        }

        if (resp.statusCode == 401 || resp.statusCode == 403) {
            return CaptureDeliveryResult.NeedsAuth(progress = progress)
        }
        if (resp.statusCode in 200..299) {
            if (parseJsonBoolField(resp.body, "deduplicated") == true) {
                return CaptureDeliveryResult.Deduplicated
            }
            return CaptureDeliveryResult.Succeeded
        }
        return classifyHttpFailure(
            statusCode = resp.statusCode,
            bodyBytes = resp.body,
            fallback = "Server returned HTTP ${resp.statusCode}.",
            progress = progress,
            reusedAttachments = reusedAttachments,
        )
    }

    private fun classifyHttpFailure(
        statusCode: Int,
        bodyBytes: ByteArray,
        fallback: String,
        progress: CaptureDeliveryProgress,
        reusedAttachments: Boolean,
    ): CaptureDeliveryResult {
        val (code, message) = parseErrorEnvelope(bodyBytes)
        val effectiveMessage = message ?: fallback
        if (reusedAttachments && (code == "attachment_not_found" || statusCode == 404)) {
            return CaptureDeliveryResult.Retryable(
                message = effectiveMessage,
                progress = progress.copy(
                    uploadedAttachmentIds = emptyMap(),
                    clearStagedAttachmentIds = true,
                ),
            )
        }
        return if (statusCode == 408 || statusCode == 409 || statusCode == 429 || statusCode >= 500) {
            CaptureDeliveryResult.Retryable(effectiveMessage, progress = progress)
        } else {
            CaptureDeliveryResult.PermanentFailure(effectiveMessage)
        }
    }

    private fun parseJsonStringField(bytes: ByteArray, key: String): String? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
        null
    }

    private fun parseJsonBoolField(bytes: ByteArray, key: String): Boolean? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.booleanOrNull
    } catch (_: Exception) {
        null
    }

    private fun parseErrorEnvelope(bytes: ByteArray): Pair<String?, String?> = try {
        val root = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        val errObj = root["error"] as? JsonObject
        val code = (errObj?.get("code") as? JsonPrimitive)?.contentOrNull
        val msg = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull
        code to msg
    } catch (_: Exception) {
        null to null
    }
}
