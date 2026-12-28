package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.net.URLEncoder
import java.util.UUID

@Serializable
enum class OfflineStudySyncStatus {
    @SerialName("pending")
    PENDING,

    @SerialName("conflict")
    CONFLICT,

    @SerialName("failed_retryable")
    FAILED_RETRYABLE,

    @SerialName("failed_permanent")
    FAILED_PERMANENT,
}

/**
 * Queued offline Knowledge Studio mastery / review-date update waiting to flush to
 * `PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery` with `baseVersion` conflict awareness.
 */
@Serializable
data class QueuedMasteryUpdate(
    val id: String = UUID.randomUUID().toString(),
    val serverId: String,
    val hostId: String? = null,
    val vaultId: String,
    val path: String,
    val noteTitle: String,
    val mastery: Int,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    /**
     * SHA-256 note version captured when the note was cached; updated to the server's
     * `conflictServerVersion` (or cleared) ONLY after explicit user conflict confirmation.
     */
    val baseVersion: String? = null,
    /**
     * Monotonically increasing local edit revision bumped on every merge/update so an
     * in-flight flush completion never deletes or clobbers a newer local mastery tap.
     */
    val revision: Int = 1,
    val status: OfflineStudySyncStatus = OfflineStudySyncStatus.PENDING,
    val attemptCount: Int = 0,
    val lastError: String? = null,
    val conflictServerVersion: String? = null,
    val conflictActorLabel: String? = null,
    val createdAtEpochMs: Long,
    val updatedAtEpochMs: Long = createdAtEpochMs,
    /** Serialized origin (`scheme://host[:port]`) where this offline study edit was made. */
    val originSerialized: String? = null,
    /** Non-secret display label of the originating server. */
    val serverLabel: String? = null,
    /**
     * Non-null when the originating server was removed or changed to a different origin.
     * Detached updates are NEVER silently deleted and NEVER flushed to a different origin.
     */
    val detachedFromServerReason: String? = null,
) {
    val isDetachedFromServer: Boolean
        get() = detachedFromServerReason != null

    val noteKey: String
        get() = "${serverId.lowercase()}|${hostId.orEmpty()}|$vaultId|$path"
}

/** Outcome of attempting to sync one [QueuedMasteryUpdate] to the server. */
sealed class StudyMasterySyncOutcome {
    data class Succeeded(
        val newVersion: String,
        val mastery: Int,
        val lastReviewed: String?,
        val nextReview: String?,
    ) : StudyMasterySyncOutcome()

    data class VersionConflict(
        val serverVersion: String?,
        val actorLabel: String?,
        val message: String,
    ) : StudyMasterySyncOutcome()

    data object NeedsAuth : StudyMasterySyncOutcome()
    data class ConnectivityFailure(val message: String) : StudyMasterySyncOutcome()
    data class RetryableFailure(val message: String) : StudyMasterySyncOutcome()
    data class PermanentFailure(val message: String) : StudyMasterySyncOutcome()
}

/** Summary report returned after flushing [OfflineStudySyncQueue]. */
data class StudySyncFlushReport(
    val attempted: Int = 0,
    val succeeded: Int = 0,
    val conflicts: Int = 0,
    val retryableFailures: Int = 0,
    val permanentFailures: Int = 0,
    val pausedForAuth: Boolean = false,
    val pausedForOffline: Boolean = false,
    val remainingPending: Int = 0,
)

/**
 * Pure-JVM request builder & response parser matching
 * `PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery`
 * (`UpdateNoteMasteryRequest` / `UpdateNoteMasteryResponse` in `packages/protocol/src/notes.ts`).
 */
object StudyMasteryRequestBuilder {
    private val json = Json { ignoreUnknownKeys = true }

    fun makePatchRequest(
        baseUrlString: String,
        update: QueuedMasteryUpdate,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(update.path) ?: return null
        val encodedVault = URLEncoder.encode(update.vaultId, Charsets.UTF_8.name()).replace("+", "%20")
        val prefix = CaptureRequestBuilder.hostPrefix(update.hostId)
        val url = "$normalized$prefix/api/notes/vaults/$encodedVault/learning/mastery"

        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("mastery", update.mastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL))
            if (update.lastReviewed != null) put("lastReviewed", update.lastReviewed)
            if (update.nextReview != null) put("nextReview", update.nextReview)
            if (update.baseVersion != null) put("baseVersion", update.baseVersion)
        }.toString()

        val origin = Origin.fromUrlString(normalized)
        val headers = buildMap {
            put("Content-Type", "application/json; charset=utf-8")
            put("Accept", "application/json")
            if (origin != null) {
                put("Origin", origin.serialized)
            }
            put("Cookie", cookieHeader)
        }
        return HttpRequest(
            url = url,
            method = "PATCH",
            headers = headers,
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }

    fun parseResponse(statusCode: Int, data: ByteArray): StudyMasterySyncOutcome {
        val text = data.toString(Charsets.UTF_8)
        if (statusCode in 200..299) {
            return try {
                val obj = json.parseToJsonElement(text) as? JsonObject
                    ?: return StudyMasterySyncOutcome.PermanentFailure("Unexpected server response for mastery update.")
                val version = (obj["version"] as? JsonPrimitive)?.contentOrNull
                    ?: return StudyMasterySyncOutcome.PermanentFailure("Unexpected server response for mastery update.")
                val mastery = (obj["mastery"] as? JsonPrimitive)?.intOrNull
                    ?: return StudyMasterySyncOutcome.PermanentFailure("Unexpected server response for mastery update.")
                val lastReviewed = (obj["lastReviewed"] as? JsonPrimitive)?.contentOrNull
                val nextReview = (obj["nextReview"] as? JsonPrimitive)?.contentOrNull
                StudyMasterySyncOutcome.Succeeded(
                    newVersion = version,
                    mastery = mastery,
                    lastReviewed = lastReviewed,
                    nextReview = nextReview,
                )
            } catch (_: Exception) {
                StudyMasterySyncOutcome.PermanentFailure("Unexpected server response for mastery update.")
            }
        }

        if (statusCode == 401 || statusCode == 403) {
            return StudyMasterySyncOutcome.NeedsAuth
        }

        val errObj = try {
            (json.parseToJsonElement(text) as? JsonObject)?.get("error") as? JsonObject
        } catch (_: Exception) {
            null
        }
        val errCode = (errObj?.get("code") as? JsonPrimitive)?.contentOrNull
        val errMessage = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull ?: "HTTP $statusCode"
        val conflictObj = errObj?.get("conflict") as? JsonObject
        val conflictVersion = (conflictObj?.get("currentVersion") as? JsonPrimitive)?.contentOrNull
        val conflictActor = (conflictObj?.get("actorLabel") as? JsonPrimitive)?.contentOrNull

        if (statusCode == 409 && (errCode == "version_conflict" || errCode == null)) {
            return StudyMasterySyncOutcome.VersionConflict(
                serverVersion = conflictVersion,
                actorLabel = conflictActor,
                message = errMessage,
            )
        }

        if (statusCode == 408 || statusCode == 429 || statusCode in 500..599) {
            return StudyMasterySyncOutcome.RetryableFailure(errMessage)
        }

        return StudyMasterySyncOutcome.PermanentFailure(errMessage)
    }
}

/** Transport seam for flushing [OfflineStudySyncQueue]. */
interface StudyMasteryTransport {
    suspend fun sync(update: QueuedMasteryUpdate, profile: ServerProfile): StudyMasterySyncOutcome
}

/**
 * [HttpTransport]-backed [StudyMasteryTransport] reusing `OkHttpSameOriginTransport` +
 * `EncryptedSessionCookieMirror` in `:app` so session cookies are strictly sent only to
 * the configured server's exact origin (refusing cross-origin redirects).
 */
class HttpStudyMasteryTransport(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : StudyMasteryTransport {
    override suspend fun sync(update: QueuedMasteryUpdate, profile: ServerProfile): StudyMasterySyncOutcome {
        val origin = profile.origin
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
        if (origin == null || originGuard == null) {
            return StudyMasterySyncOutcome.PermanentFailure("Invalid server URL.")
        }
        val cookieHeader = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: return StudyMasterySyncOutcome.NeedsAuth
        val request = StudyMasteryRequestBuilder.makePatchRequest(
            baseUrlString = profile.urlString,
            update = update,
            cookieHeader = cookieHeader,
        ) ?: return StudyMasterySyncOutcome.PermanentFailure("Could not construct safe mastery request.")
        if (!originGuard.isSameOriginNavigation(request.url)) {
            return StudyMasterySyncOutcome.PermanentFailure("Refused off-origin mastery request.")
        }

        return try {
            val response = transport.execute(request)
            StudyMasteryRequestBuilder.parseResponse(response.statusCode, response.body)
        } catch (e: CancellationException) {
            throw e
        } catch (_: SameOriginRedirectException) {
            StudyMasterySyncOutcome.PermanentFailure("Refused unexpected cross-origin redirect.")
        } catch (e: SocketTimeoutException) {
            StudyMasterySyncOutcome.ConnectivityFailure(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            StudyMasterySyncOutcome.ConnectivityFailure(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            StudyMasterySyncOutcome.ConnectivityFailure(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            StudyMasterySyncOutcome.RetryableFailure(e.message ?: "Unexpected mastery sync error.")
        }
    }
}

@Serializable
private data class StudySyncQueueEnvelope(
    val version: Int = 1,
    val items: MutableList<QueuedMasteryUpdate> = mutableListOf(),
)

/**
 * Encrypted, persistent queue for offline Knowledge Studio mastery and review-date updates
 * with `baseVersion` conflict parking, per-note coalescing, single-flight flushing, and
 * revision-checked completion so concurrent local taps are never clobbered (`PA-379`).
 */
class OfflineStudySyncQueue(
    rootDirectory: File,
    private val cipher: OfflineNotesCipher,
    val maxItems: Int = OfflineNotesLimits.MAX_STUDY_QUEUE_ITEMS,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    val queueFile: File = File(rootDirectory, QUEUE_FILE_NAME)
    private val effectiveMaxItems = maxOf(1, maxItems)
    private val lock = Any()
    private val inFlightServerIds = HashSet<String>()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun allItems(serverId: String? = null): List<QueuedMasteryUpdate> = synchronized(lock) {
        val items = loadEnvelopeLocked().items
        if (serverId == null) return@synchronized items.toList()
        val key = serverId.trim().lowercase()
        items.filter { it.serverId == key && !it.isDetachedFromServer }
    }

    fun detachedItems(): List<QueuedMasteryUpdate> = synchronized(lock) {
        loadEnvelopeLocked().items
            .filter { it.isDetachedFromServer }
            .sortedBy { it.createdAtEpochMs }
    }

    fun pendingCount(serverId: String? = null): Int = synchronized(lock) {
        val key = serverId?.trim()?.lowercase()
        loadEnvelopeLocked().items.count { item ->
            !item.isDetachedFromServer &&
                (key == null || item.serverId == key) &&
                (item.status == OfflineStudySyncStatus.PENDING || item.status == OfflineStudySyncStatus.FAILED_RETRYABLE)
        }
    }

    fun conflictCount(serverId: String? = null): Int = synchronized(lock) {
        val key = serverId?.trim()?.lowercase()
        loadEnvelopeLocked().items.count { item ->
            !item.isDetachedFromServer &&
                (key == null || item.serverId == key) &&
                item.status == OfflineStudySyncStatus.CONFLICT
        }
    }

    /**
     * Enqueues or coalesces a mastery/review update for `(serverId, hostId, vaultId, path)`.
     *
     * Coalescing preserves the original `baseVersion` so concurrent server edits since the
     * note was cached are never silently overwritten, and increments `revision`.
     */
    fun enqueue(
        serverId: String,
        hostId: String? = null,
        vaultId: String,
        path: String,
        noteTitle: String,
        mastery: Int,
        lastReviewed: String? = null,
        nextReview: String? = null,
        baseVersion: String? = null,
        originSerialized: String? = null,
        serverLabel: String? = null,
        nowEpochMs: Long = clockMs(),
    ): QueuedMasteryUpdate? {
        val cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(path) ?: return null
        val normalizedServerId = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(normalizedServerId) ||
            !OfflineNoteRequestValidator.isValidOpaqueId(vaultId)
        ) {
            return null
        }
        val clampedMastery = mastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL)
        val cleanOrigin = originSerialized?.trim()?.lowercase()?.ifEmpty { null }

        return synchronized(lock) {
            val envelope = loadEnvelopeLocked()
            val noteKey = "$normalizedServerId|${hostId.orEmpty()}|$vaultId|$cleanPath"
            val existingIdx = envelope.items.indexOfFirst { it.noteKey == noteKey && !it.isDetachedFromServer }
            if (existingIdx >= 0) {
                val existing = envelope.items[existingIdx]
                val updated = existing.copy(
                    noteTitle = noteTitle,
                    mastery = clampedMastery,
                    lastReviewed = lastReviewed ?: existing.lastReviewed,
                    nextReview = nextReview ?: existing.nextReview,
                    baseVersion = existing.baseVersion ?: baseVersion,
                    originSerialized = existing.originSerialized ?: cleanOrigin,
                    serverLabel = existing.serverLabel ?: serverLabel,
                    revision = existing.revision + 1,
                    status = OfflineStudySyncStatus.PENDING,
                    attemptCount = 0,
                    lastError = null,
                    conflictServerVersion = null,
                    conflictActorLabel = null,
                    updatedAtEpochMs = nowEpochMs,
                )
                envelope.items[existingIdx] = updated
                saveEnvelopeLocked(envelope)
                return@synchronized updated
            }

            if (envelope.items.size >= effectiveMaxItems) return@synchronized null

            val item = QueuedMasteryUpdate(
                serverId = normalizedServerId,
                hostId = hostId,
                vaultId = vaultId,
                path = cleanPath,
                noteTitle = noteTitle,
                mastery = clampedMastery,
                lastReviewed = lastReviewed,
                nextReview = nextReview,
                baseVersion = baseVersion,
                revision = 1,
                status = OfflineStudySyncStatus.PENDING,
                createdAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
                originSerialized = cleanOrigin,
                serverLabel = serverLabel,
            )
            envelope.items.add(item)
            saveEnvelopeLocked(envelope)
            item
        }
    }

    /**
     * Parks an existing queued mastery update into [OfflineStudySyncStatus.CONFLICT] with the
     * server's reported latest version so background flushes do not touch it until the user
     * explicitly confirms, and so [resolveConflictApplyMine] always has the exact confirmed
     * `conflictServerVersion` (`PA-409`, mirroring iOS PA-396).
     */
    fun parkConflict(
        id: String,
        serverVersion: String?,
        actorLabel: String?,
        message: String,
        nowEpochMs: Long = clockMs(),
    ): QueuedMasteryUpdate? = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val idx = envelope.items.indexOfFirst { it.id == id }
        if (idx < 0) return@synchronized null
        val existing = envelope.items[idx]
        val trimmedVersion = serverVersion?.trim()?.takeIf { it.isNotEmpty() }
        val updated = existing.copy(
            status = OfflineStudySyncStatus.CONFLICT,
            conflictServerVersion = trimmedVersion,
            conflictActorLabel = actorLabel,
            lastError = message.take(240),
            updatedAtEpochMs = nowEpochMs,
        )
        envelope.items[idx] = updated
        saveEnvelopeLocked(envelope)
        updated
    }

    /**
     * Explicitly resolves a parked `409 version_conflict` by adopting [confirmedServerVersion]
     * (or the persisted `conflictServerVersion`, or clearing `baseVersion` if none was provided)
     * so the user's chosen mastery applies on the next flush without silently overwriting a
     * newer server edit — strictly requires explicit user confirmation.
     */
    fun resolveConflictApplyMine(
        id: String,
        confirmedServerVersion: String? = null,
        nowEpochMs: Long = clockMs(),
    ): QueuedMasteryUpdate? = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val idx = envelope.items.indexOfFirst { it.id == id }
        if (idx < 0) return@synchronized null
        val existing = envelope.items[idx]
        val targetBaseVersion = confirmedServerVersion?.trim()?.takeIf { it.isNotEmpty() }
            ?: existing.conflictServerVersion
        val updated = existing.copy(
            baseVersion = targetBaseVersion,
            revision = existing.revision + 1,
            status = OfflineStudySyncStatus.PENDING,
            attemptCount = 0,
            lastError = null,
            conflictServerVersion = null,
            conflictActorLabel = null,
            updatedAtEpochMs = nowEpochMs,
        )
        envelope.items[idx] = updated
        saveEnvelopeLocked(envelope)
        updated
    }

    fun remove(id: String) = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val before = envelope.items.size
        envelope.items.removeAll { it.id == id }
        if (envelope.items.size != before) {
            if (envelope.items.isEmpty()) {
                queueFile.delete()
            } else {
                saveEnvelopeLocked(envelope)
            }
        }
    }

    /**
     * Removes all non-detached queued updates (including parked [OfflineStudySyncStatus.CONFLICT]
     * items) belonging to `(serverId, hostId, vaultId, path)`. Returns the number removed.
     * Writes nothing to disk when no matching entry exists.
     */
    fun removeForNote(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String,
    ): Int = synchronized(lock) {
        if (!queueFile.exists()) return@synchronized 0
        val cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(path) ?: path.trim()
        val targetKey = "${serverId.trim().lowercase()}|${hostId.orEmpty()}|$vaultId|$cleanPath"
        val envelope = loadEnvelopeLocked()
        val before = envelope.items.size
        envelope.items.removeAll { !it.isDetachedFromServer && it.noteKey == targetKey }
        val removed = before - envelope.items.size
        if (removed > 0) {
            if (envelope.items.isEmpty()) {
                queueFile.delete()
            } else {
                saveEnvelopeLocked(envelope)
            }
        }
        removed
    }

    /**
     * Detaches unsent study updates bound to [serverId] when the server is deleted or its
     * normalized origin changes, preserving unsent progress without ever flushing to a new origin.
     */
    fun detachItemsFromServer(
        serverId: String,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        nowEpochMs: Long = clockMs(),
    ): Int = synchronized(lock) {
        val key = serverId.trim().lowercase()
        val envelope = loadEnvelopeLocked()
        var count = 0
        for (i in envelope.items.indices) {
            val item = envelope.items[i]
            if (item.serverId == key && !item.isDetachedFromServer) {
                envelope.items[i] = item.copy(
                    originSerialized = item.originSerialized ?: previousOrigin?.serialized?.lowercase(),
                    serverLabel = item.serverLabel ?: previousProfileName,
                    detachedFromServerReason = reason,
                    lastError = reason,
                    updatedAtEpochMs = nowEpochMs,
                )
                count += 1
            }
        }
        if (count > 0) {
            saveEnvelopeLocked(envelope)
        }
        count
    }

    fun discardDetachedItems() = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val before = envelope.items.size
        envelope.items.removeAll { it.isDetachedFromServer }
        if (envelope.items.size != before) {
            if (envelope.items.isEmpty()) {
                queueFile.delete()
            } else {
                saveEnvelopeLocked(envelope)
            }
        }
    }

    /**
     * Wipes study updates for [serverId]. By default (`includeDetached == false`), preserves
     * items detached from a removed or URL-changed server until explicit user discard.
     */
    fun wipeServer(serverId: String, includeDetached: Boolean = false) = synchronized(lock) {
        val key = serverId.trim().lowercase()
        val envelope = loadEnvelopeLocked()
        val before = envelope.items.size
        envelope.items.removeAll { item ->
            item.serverId == key && (includeDetached || !item.isDetachedFromServer)
        }
        if (envelope.items.size != before) {
            if (envelope.items.isEmpty()) {
                queueFile.delete()
            } else {
                saveEnvelopeLocked(envelope)
            }
        }
    }

    /**
     * Wipes queued study updates across all servers. By default (`includeDetached == false`),
     * preserves detached items until explicit user discard.
     */
    fun wipeAll(includeDetached: Boolean = false) = synchronized(lock) {
        if (includeDetached) {
            queueFile.delete()
            return@synchronized
        }
        val envelope = loadEnvelopeLocked()
        val before = envelope.items.size
        envelope.items.removeAll { !it.isDetachedFromServer }
        if (envelope.items.isEmpty()) {
            queueFile.delete()
        } else if (envelope.items.size != before) {
            saveEnvelopeLocked(envelope)
        }
    }

    /**
     * Flushes due queued mastery updates for [profile] via [transport].
     *
     * Guarantees:
     * - Single-flight per `serverId`.
     * - Revision-checked completions on success, `409 version_conflict`, and all failures so
     *   newer local taps made while a PATCH is in flight are never deleted or overwritten.
     * - Never auto-overwrites `409 version_conflict` — parks it in [OfflineStudySyncStatus.CONFLICT].
     */
    suspend fun flush(
        profile: ServerProfile,
        transport: StudyMasteryTransport,
        cache: OfflineNotesCache? = null,
        nowEpochMs: Long = clockMs(),
    ): StudySyncFlushReport {
        val serverId = profile.id.trim().lowercase()
        if (!acquireFlushSlot(serverId)) {
            return StudySyncFlushReport(remainingPending = pendingCount(serverId))
        }
        try {
            val dueIds = allItems(serverId)
                .filter { it.status == OfflineStudySyncStatus.PENDING || it.status == OfflineStudySyncStatus.FAILED_RETRYABLE }
                .map { it.id }
            if (dueIds.isEmpty()) {
                return StudySyncFlushReport(remainingPending = pendingCount(serverId))
            }

            var attempted = 0
            var succeeded = 0
            var conflicts = 0
            var retryableFailures = 0
            var permanentFailures = 0
            var pausedForAuth = false
            var pausedForOffline = false

            val targetOrigin = profile.origin?.serialized?.lowercase()
            for (candidateId in dueIds) {
                val sentItem = currentDueItem(candidateId, serverId) ?: continue
                val boundOrigin = sentItem.originSerialized
                if (boundOrigin != null && targetOrigin != null && boundOrigin != targetOrigin) {
                    detachItemsFromServer(
                        serverId = serverId,
                        previousProfileName = sentItem.serverLabel ?: boundOrigin,
                        previousOrigin = Origin.fromUrlString(boundOrigin),
                        reason = "Belongs to ${sentItem.serverLabel ?: boundOrigin} ($boundOrigin) — server URL changed. Discard explicitly when no longer needed.",
                        nowEpochMs = nowEpochMs,
                    )
                    continue
                }

                val sentRevision = sentItem.revision
                attempted += 1
                when (val outcome = transport.sync(sentItem, profile)) {
                    is StudyMasterySyncOutcome.Succeeded -> {
                        if (applySuccess(
                                sentItem = sentItem,
                                sentRevision = sentRevision,
                                serverId = serverId,
                                newVersion = outcome.newVersion,
                                mastery = outcome.mastery,
                                lastReviewed = outcome.lastReviewed,
                                nextReview = outcome.nextReview,
                                cache = cache,
                            )
                        ) {
                            succeeded += 1
                        }
                    }

                    is StudyMasterySyncOutcome.VersionConflict -> {
                        if (updateItemIfRevisionMatches(sentItem.id, sentRevision) { item ->
                                item.copy(
                                    status = OfflineStudySyncStatus.CONFLICT,
                                    conflictServerVersion = outcome.serverVersion,
                                    conflictActorLabel = outcome.actorLabel,
                                    lastError = outcome.message.take(240),
                                    updatedAtEpochMs = nowEpochMs,
                                )
                            }
                        ) {
                            conflicts += 1
                        }
                    }

                    StudyMasterySyncOutcome.NeedsAuth -> {
                        updateItemIfRevisionMatches(sentItem.id, sentRevision) { item ->
                            item.copy(
                                status = OfflineStudySyncStatus.PENDING,
                                lastError = "Sign in to PocketAgent to sync study updates.",
                                updatedAtEpochMs = nowEpochMs,
                            )
                        }
                        pausedForAuth = true
                    }

                    is StudyMasterySyncOutcome.ConnectivityFailure -> {
                        if (updateItemIfRevisionMatches(sentItem.id, sentRevision) { item ->
                                item.copy(
                                    status = OfflineStudySyncStatus.FAILED_RETRYABLE,
                                    lastError = outcome.message.take(240),
                                    updatedAtEpochMs = nowEpochMs,
                                )
                            }
                        ) {
                            retryableFailures += 1
                        }
                        pausedForOffline = true
                    }

                    is StudyMasterySyncOutcome.RetryableFailure -> {
                        var resultingStatus: OfflineStudySyncStatus? = null
                        val matched = updateItemIfRevisionMatches(sentItem.id, sentRevision) { item ->
                            val nextAttempts = item.attemptCount + 1
                            val nextStatus = if (nextAttempts >= OfflineNotesLimits.MAX_STUDY_SYNC_ATTEMPTS) {
                                OfflineStudySyncStatus.FAILED_PERMANENT
                            } else {
                                OfflineStudySyncStatus.FAILED_RETRYABLE
                            }
                            resultingStatus = nextStatus
                            item.copy(
                                attemptCount = nextAttempts,
                                status = nextStatus,
                                lastError = outcome.message.take(240),
                                updatedAtEpochMs = nowEpochMs,
                            )
                        }
                        if (matched) {
                            if (resultingStatus == OfflineStudySyncStatus.FAILED_PERMANENT) {
                                permanentFailures += 1
                            } else {
                                retryableFailures += 1
                            }
                        }
                    }

                    is StudyMasterySyncOutcome.PermanentFailure -> {
                        if (updateItemIfRevisionMatches(sentItem.id, sentRevision) { item ->
                                item.copy(
                                    status = OfflineStudySyncStatus.FAILED_PERMANENT,
                                    lastError = outcome.message.take(240),
                                    updatedAtEpochMs = nowEpochMs,
                                )
                            }
                        ) {
                            permanentFailures += 1
                        }
                    }
                }

                if (pausedForAuth || pausedForOffline) break
            }

            return StudySyncFlushReport(
                attempted = attempted,
                succeeded = succeeded,
                conflicts = conflicts,
                retryableFailures = retryableFailures,
                permanentFailures = permanentFailures,
                pausedForAuth = pausedForAuth,
                pausedForOffline = pausedForOffline,
                remainingPending = pendingCount(serverId),
            )
        } finally {
            releaseFlushSlot(serverId)
        }
    }

    private fun acquireFlushSlot(serverId: String): Boolean = synchronized(lock) {
        if (serverId in inFlightServerIds) return@synchronized false
        inFlightServerIds.add(serverId)
        true
    }

    private fun releaseFlushSlot(serverId: String) = synchronized(lock) {
        inFlightServerIds.remove(serverId)
    }

    private fun currentDueItem(id: String, serverId: String): QueuedMasteryUpdate? = synchronized(lock) {
        loadEnvelopeLocked().items.firstOrNull {
            it.id == id &&
                it.serverId == serverId &&
                !it.isDetachedFromServer &&
                (it.status == OfflineStudySyncStatus.PENDING || it.status == OfflineStudySyncStatus.FAILED_RETRYABLE)
        }
    }

    private fun applySuccess(
        sentItem: QueuedMasteryUpdate,
        sentRevision: Int,
        serverId: String,
        newVersion: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        cache: OfflineNotesCache?,
    ): Boolean = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val idx = envelope.items.indexOfFirst { it.id == sentItem.id }
        if (idx < 0) {
            // Item was wiped/discarded while in flight; never revive or clobber cache.
            return@synchronized false
        }

        val current = envelope.items[idx]
        if (current.revision == sentRevision) {
            envelope.items.removeAt(idx)
            if (envelope.items.isEmpty()) {
                queueFile.delete()
            } else {
                saveEnvelopeLocked(envelope)
            }
            cache?.updateLessonMetadata(
                serverId = serverId,
                hostId = sentItem.hostId,
                vaultId = sentItem.vaultId,
                path = sentItem.path,
                mastery = mastery,
                lastReviewed = lastReviewed,
                nextReview = nextReview,
                version = newVersion,
            )
            return@synchronized true
        }

        // Newer local tap arrived while this PATCH was in flight: advance baseVersion to
        // server's newVersion and keep the newer local edit pending so it flushes cleanly.
        val advanced = current.copy(
            baseVersion = if (newVersion.isNotEmpty()) newVersion else current.baseVersion,
            status = OfflineStudySyncStatus.PENDING,
            attemptCount = 0,
            lastError = null,
            conflictServerVersion = null,
            conflictActorLabel = null,
        )
        envelope.items[idx] = advanced
        saveEnvelopeLocked(envelope)
        cache?.updateLessonMetadata(
            serverId = serverId,
            hostId = advanced.hostId,
            vaultId = advanced.vaultId,
            path = advanced.path,
            mastery = advanced.mastery,
            lastReviewed = advanced.lastReviewed,
            nextReview = advanced.nextReview,
            version = newVersion.ifEmpty { null },
        )
        true
    }

    private fun updateItemIfRevisionMatches(
        id: String,
        expectedRevision: Int,
        transform: (QueuedMasteryUpdate) -> QueuedMasteryUpdate,
    ): Boolean = synchronized(lock) {
        val envelope = loadEnvelopeLocked()
        val idx = envelope.items.indexOfFirst { it.id == id }
        if (idx < 0 || envelope.items[idx].revision != expectedRevision) return@synchronized false
        envelope.items[idx] = transform(envelope.items[idx])
        saveEnvelopeLocked(envelope)
        true
    }

    private fun loadEnvelopeLocked(): StudySyncQueueEnvelope {
        if (!queueFile.exists()) return StudySyncQueueEnvelope()
        return try {
            val ciphertext = queueFile.readBytes()
            if (ciphertext.isEmpty()) return StudySyncQueueEnvelope()
            val plaintext = cipher.decrypt(ciphertext, QUEUE_AAD).toString(Charsets.UTF_8)
            json.decodeFromString<StudySyncQueueEnvelope>(plaintext)
        } catch (_: Exception) {
            StudySyncQueueEnvelope()
        }
    }

    private fun saveEnvelopeLocked(envelope: StudySyncQueueEnvelope) {
        try {
            val parent = queueFile.parentFile
            if (parent != null && !parent.exists()) {
                parent.mkdirs()
            }
            val plaintext = json.encodeToString(envelope).toByteArray(Charsets.UTF_8)
            val ciphertext = cipher.encrypt(plaintext, QUEUE_AAD)
            val tmpFile = File(parent, "$QUEUE_FILE_NAME.tmp")
            FileOutputStream(tmpFile).use { fos ->
                fos.write(ciphertext)
                fos.fd.sync()
            }
            if (!tmpFile.renameTo(queueFile)) {
                queueFile.writeBytes(ciphertext)
                tmpFile.delete()
            }
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val QUEUE_FILE_NAME = "study_sync_queue.enc"
        private val QUEUE_AAD = "com.shifamily.pocketagent.offline_study_queue.v1".toByteArray(Charsets.UTF_8)
    }
}
