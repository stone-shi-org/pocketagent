package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

// ---- Knowledge Studio Import Triage Queue Models (PA-341 / PA-342 / PA-414, mirrors iOS PA-402) ----

enum class NativeVaultImportItemStatus(val wireValue: String, val displayName: String) {
    PENDING("pending", "Pending"),
    APPROVED("approved", "Approved"),
    IMPORTED("imported", "Imported"),
    SKIPPED("skipped", "Skipped"),
    DELETED_UPSTREAM("deleted_upstream", "Removed Upstream");

    companion object {
        fun fromWire(value: String?): NativeVaultImportItemStatus? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeVaultImportStatusFilter(val wireValue: String, val displayName: String) {
    PENDING("pending", "Pending"),
    APPROVED("approved", "Approved"),
    SKIPPED("skipped", "Skipped"),
    IMPORTED("imported", "Imported"),
    ALL("all", "All");
}

enum class NativeVaultImportBatchStatus(val wireValue: String) {
    PENDING("pending"),
    APPROVED("approved"),
    SKIPPED("skipped");
}

enum class NativeVaultImportSyncMode(val wireValue: String, val displayName: String) {
    INCREMENTAL("incremental", "Incremental"),
    BACKFILL("backfill", "Backfill");

    companion object {
        fun fromWire(value: String?): NativeVaultImportSyncMode? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeVaultImportRefusalReason(val wireValue: String) {
    NOT_FOUND("not_found"),
    ALREADY_IMPORTED("already_imported"),
    DELETED_UPSTREAM("deleted_upstream"),
    CONTENT_PURGED("content_purged"),
    INVALID_TRANSITION("invalid_transition");

    companion object {
        fun fromWire(value: String?): NativeVaultImportRefusalReason =
            entries.firstOrNull { it.wireValue == value } ?: INVALID_TRANSITION
    }
}

data class NativeVaultImportItem(
    val id: String,
    val vaultId: String,
    val sourceId: String,
    val externalId: String = "",
    val canonicalUrl: String = "",
    val collectionName: String = "",
    val itemType: String = "article",
    val title: String,
    val author: String = "",
    val voteupCount: Int? = null,
    val publishedAt: String? = null,
    val excerpt: String = "",
    val outboundUrls: List<String> = emptyList(),
    val outboundHosts: List<String> = emptyList(),
    val status: NativeVaultImportItemStatus = NativeVaultImportItemStatus.PENDING,
    val proposedCategory: String? = null,
    val chosenCategory: String? = null,
    val confidence: Double? = null,
    val reason: String? = null,
    val landedPath: String? = null,
    val hasRawHtml: Boolean = true,
    val needsRefetch: Boolean = false,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
) {
    val effectiveCategory: String?
        get() = chosenCategory?.trim()?.takeIf { it.isNotEmpty() }
            ?: proposedCategory?.trim()?.takeIf { it.isNotEmpty() }

    val isMutable: Boolean
        get() = status != NativeVaultImportItemStatus.IMPORTED &&
            status != NativeVaultImportItemStatus.DELETED_UPSTREAM

    val canRestorePurged: Boolean
        get() = status == NativeVaultImportItemStatus.SKIPPED && !hasRawHtml
}

data class NativeVaultImportCursor(
    val vaultId: String,
    val sourceId: String,
    val backfillCompleted: Boolean = false,
    val incrementalPending: Boolean = false,
    val lastSyncAt: Long? = null,
    val lastSyncMode: NativeVaultImportSyncMode? = null,
    val authRequired: Boolean = false,
    val lastError: String? = null,
) {
    val id: String get() = "$vaultId:$sourceId"
}

@Serializable
data class NativeVaultImportStatusCounts(
    val pending: Int = 0,
    val approved: Int = 0,
    val imported: Int = 0,
    val skipped: Int = 0,
    @SerialName("deleted_upstream") val deletedUpstream: Int = 0,
) {
    fun countFor(filter: NativeVaultImportStatusFilter): Int = when (filter) {
        NativeVaultImportStatusFilter.PENDING -> pending
        NativeVaultImportStatusFilter.APPROVED -> approved
        NativeVaultImportStatusFilter.SKIPPED -> skipped
        NativeVaultImportStatusFilter.IMPORTED -> imported
        NativeVaultImportStatusFilter.ALL -> pending + approved + skipped + imported + deletedUpstream
    }
}

data class NativeVaultImportsList(
    val vaultId: String,
    val total: Int,
    val limit: Int,
    val offset: Int,
    val hasMore: Boolean,
    val items: List<NativeVaultImportItem>,
    val byStatus: NativeVaultImportStatusCounts = NativeVaultImportStatusCounts(),
    val byCollection: Map<String, Int> = emptyMap(),
    val byCategory: Map<String, Int> = emptyMap(),
    val cursors: List<NativeVaultImportCursor> = emptyList(),
)

data class NativeVaultImportRefusal(
    val id: String,
    val reason: NativeVaultImportRefusalReason,
    val message: String,
)

data class NativeVaultImportBatchResult(
    val vaultId: String,
    val updatedCount: Int,
    val updated: List<String> = emptyList(),
    val refused: List<NativeVaultImportRefusal> = emptyList(),
)

data class NativeVaultImportSyncResult(
    val ok: Boolean,
    val sourceId: String,
    val insertedCount: Int,
    val refilledCount: Int = 0,
    val dedupedCount: Int = 0,
    val authRequired: Boolean = false,
    val error: String? = null,
)

data class NativeVaultImportClassifyResult(
    val model: String?,
    val attemptedCount: Int,
    val classifiedCount: Int,
    val fallbackCount: Int = 0,
    val skippedCount: Int = 0,
    val errors: List<String> = emptyList(),
)

enum class NativeVaultImportJobStatus(val wireValue: String) {
    RUNNING("running"),
    COMPLETED("completed"),
    FAILED("failed");

    companion object {
        fun fromWire(value: String?): NativeVaultImportJobStatus =
            entries.firstOrNull { it.wireValue == value } ?: RUNNING
    }
}

data class NativeVaultImportJobError(
    val itemId: String,
    val message: String,
)

data class NativeVaultImportJobProgress(
    val jobId: String,
    val vaultId: String,
    val status: NativeVaultImportJobStatus,
    val total: Int,
    val processed: Int = 0,
    val succeeded: Int = 0,
    val failed: Int = 0,
    val skipped: Int = 0,
    val downloadedImages: Int = 0,
    val reusedImages: Int = 0,
    val missingImages: Int = 0,
    val landedPaths: List<String> = emptyList(),
    val errors: List<NativeVaultImportJobError> = emptyList(),
    val commitShas: List<String> = emptyList(),
) {
    val fractionComplete: Float
        get() = if (total <= 0) {
            if (status == NativeVaultImportJobStatus.COMPLETED) 1f else 0f
        } else {
            (processed.toFloat() / total.toFloat()).coerceIn(0f, 1f)
        }
}

/** Modal launch request opening `NativeImportTriageScreen` (`PA-414`). */
data class ImportTriageOpenRequest(
    val vaultId: String,
    val vaultName: String,
    val hostId: String? = null,
)

// ---- Batch State Transition Validator (Matches packages/protocol/src/notes.ts) ----

data class NativeImportBatchPatch(
    val ids: List<String>,
    val status: NativeVaultImportBatchStatus? = null,
    val chosenCategory: String? = null,
    val clearChosenCategory: Boolean = false,
    val restore: Boolean = false,
)

object NativeImportTriageTransitionValidator {
    const val MAX_BATCH_IDS: Int = 500
    const val MAX_CATEGORY_LENGTH: Int = 80

    fun validateBatchPatch(patch: NativeImportBatchPatch): String? {
        if (patch.ids.isEmpty()) return "Select at least one import item."
        if (patch.ids.size > MAX_BATCH_IDS) return "Batch update exceeds $MAX_BATCH_IDS items."
        if (patch.status == null && patch.chosenCategory == null && !patch.clearChosenCategory && !patch.restore) {
            return "Specify a status, category, or restore action."
        }
        if (patch.restore && patch.status != null && patch.status != NativeVaultImportBatchStatus.PENDING) {
            return "Restoring a purged item can only transition it back to pending."
        }
        if (patch.chosenCategory?.trim()?.equals("skip", ignoreCase = true) == true &&
            patch.status == NativeVaultImportBatchStatus.APPROVED
        ) {
            return "Cannot approve an item whose chosen category is \"skip\"."
        }
        val cat = patch.chosenCategory?.trim()
        if (cat != null && cat.length > MAX_CATEGORY_LENGTH) {
            return "Category name must be $MAX_CATEGORY_LENGTH characters or fewer."
        }
        return null
    }

    fun evaluateTransition(
        item: NativeVaultImportItem,
        patch: NativeImportBatchPatch,
    ): NativeVaultImportRefusal? = when (item.status) {
        NativeVaultImportItemStatus.IMPORTED -> NativeVaultImportRefusal(
            id = item.id,
            reason = NativeVaultImportRefusalReason.ALREADY_IMPORTED,
            message = "Item has already been materialized into the vault.",
        )

        NativeVaultImportItemStatus.DELETED_UPSTREAM -> NativeVaultImportRefusal(
            id = item.id,
            reason = NativeVaultImportRefusalReason.DELETED_UPSTREAM,
            message = "Item was deleted upstream and cannot be approved.",
        )

        NativeVaultImportItemStatus.SKIPPED -> {
            if (!item.hasRawHtml && !patch.restore &&
                (patch.status == NativeVaultImportBatchStatus.APPROVED ||
                    patch.status == NativeVaultImportBatchStatus.PENDING)
            ) {
                NativeVaultImportRefusal(
                    id = item.id,
                    reason = NativeVaultImportRefusalReason.CONTENT_PURGED,
                    message = "Skipped item content was purged; restore it to pending for re-sync first.",
                )
            } else {
                null
            }
        }

        NativeVaultImportItemStatus.PENDING,
        NativeVaultImportItemStatus.APPROVED,
        -> {
            if (patch.status == NativeVaultImportBatchStatus.APPROVED &&
                item.chosenCategory?.equals("skip", ignoreCase = true) == true &&
                patch.chosenCategory == null &&
                !patch.clearChosenCategory
            ) {
                NativeVaultImportRefusal(
                    id = item.id,
                    reason = NativeVaultImportRefusalReason.INVALID_TRANSITION,
                    message = "Re-target away from \"skip\" before approving.",
                )
            } else {
                null
            }
        }
    }
}

// ---- Request Builder (Existing /api/notes/vaults/:id/imports* Endpoints) ----

object NativeImportTriageRequestBuilder {
    fun listImportsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        status: NativeVaultImportStatusFilter = NativeVaultImportStatusFilter.PENDING,
        category: String? = null,
        searchQuery: String? = null,
        limit: Int = 100,
        offset: Int = 0,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val queryItems = ArrayList<String>().apply {
            add("status=${AttentionInboxRequestBuilder.encodeQueryValue(status.wireValue)}")
            add("limit=${limit.coerceIn(1, 200)}")
            add("offset=${offset.coerceAtLeast(0)}")
        }
        category?.trim()?.takeIf { it.isNotEmpty() }?.let {
            queryItems.add("category=${AttentionInboxRequestBuilder.encodeQueryValue(it)}")
        }
        searchQuery?.trim()?.takeIf { it.isNotEmpty() }?.let {
            queryItems.add("q=${AttentionInboxRequestBuilder.encodeQueryValue(it.take(200))}")
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports?${queryItems.joinToString("&")}",
            cookieHeader = cookieHeader,
        )
    }

    fun syncRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        sourceId: String,
        mode: NativeVaultImportSyncMode = NativeVaultImportSyncMode.INCREMENTAL,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedSource = sourceId.trim()
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId) ||
            trimmedSource.isEmpty() ||
            trimmedSource.length > 120
        ) {
            return null
        }
        val body = buildJsonObject {
            put("sourceId", trimmedSource)
            put("mode", mode.wireValue)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeMutation(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports/sync",
            method = "POST",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun batchUpdateRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        patch: NativeImportBatchPatch,
        cookieHeader: String,
    ): HttpRequest? {
        if (NativeImportTriageTransitionValidator.validateBatchPatch(patch) != null) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val trimmedCat = patch.chosenCategory?.trim()?.takeIf { it.isNotEmpty() }
        val body = buildJsonObject {
            put("ids", JsonArray(patch.ids.map(::JsonPrimitive)))
            patch.status?.let { put("status", it.wireValue) }
            if (patch.clearChosenCategory) {
                put("chosenCategory", JsonNull)
            } else if (trimmedCat != null) {
                put("chosenCategory", trimmedCat)
            }
            if (patch.restore) put("restore", true)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeMutation(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports/batch",
            method = "PATCH",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun classifyRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        ids: List<String>? = null,
        onlyUnclassified: Boolean = true,
        maxItems: Int = 50,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val boundedIds = ids?.takeIf { it.isNotEmpty() }?.take(250)
        val body = buildJsonObject {
            if (boundedIds != null) {
                put("ids", JsonArray(boundedIds.map(::JsonPrimitive)))
            }
            put("onlyUnclassified", onlyUnclassified)
            put("maxItems", maxItems.coerceIn(1, 250))
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeMutation(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports/classify",
            method = "POST",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun materializeRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        itemIds: List<String>? = null,
        batchSize: Int = 50,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val boundedIds = itemIds?.takeIf { it.isNotEmpty() }?.take(500)
        val body = buildJsonObject {
            if (boundedIds != null) {
                put("itemIds", JsonArray(boundedIds.map(::JsonPrimitive)))
            }
            put("batchSize", batchSize.coerceIn(1, 200))
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeMutation(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports/materialize",
            method = "POST",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun jobProgressRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        jobId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId) ||
            !OfflineNoteRequestValidator.isValidOpaqueId(jobId)
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encJob = AttentionInboxRequestBuilder.encodeSegment(jobId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/imports/jobs/$encJob",
            cookieHeader = cookieHeader,
        )
    }

    private fun makeMutation(
        baseUrlString: String,
        path: String,
        method: String,
        bodyJson: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = method,
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Interface & Concrete Client ----

interface NativeImportTriageService {
    suspend fun listImports(
        profile: ServerProfile,
        vaultId: String,
        status: NativeVaultImportStatusFilter,
        category: String?,
        searchQuery: String?,
        hostId: String?,
    ): NativeVaultImportsList

    suspend fun syncSource(
        profile: ServerProfile,
        vaultId: String,
        sourceId: String,
        mode: NativeVaultImportSyncMode,
        hostId: String?,
    ): NativeVaultImportSyncResult

    suspend fun batchUpdate(
        profile: ServerProfile,
        vaultId: String,
        patch: NativeImportBatchPatch,
        hostId: String?,
    ): NativeVaultImportBatchResult

    suspend fun classifyPending(
        profile: ServerProfile,
        vaultId: String,
        ids: List<String>?,
        hostId: String?,
    ): NativeVaultImportClassifyResult

    suspend fun startMaterialize(
        profile: ServerProfile,
        vaultId: String,
        itemIds: List<String>?,
        hostId: String?,
    ): NativeVaultImportJobProgress

    suspend fun getJobProgress(
        profile: ServerProfile,
        vaultId: String,
        jobId: String,
        hostId: String?,
    ): NativeVaultImportJobProgress
}

@Serializable
private data class ImportItemDto(
    val id: String,
    val vaultId: String,
    val sourceId: String,
    val externalId: String? = null,
    val canonicalUrl: String? = null,
    val collectionName: String? = null,
    val itemType: String? = null,
    val title: String? = null,
    val author: String? = null,
    val voteupCount: Int? = null,
    val publishedAt: String? = null,
    val excerpt: String? = null,
    val outboundUrls: List<String>? = null,
    val outboundHosts: List<String>? = null,
    val status: String,
    val proposedCategory: String? = null,
    val chosenCategory: String? = null,
    val confidence: Double? = null,
    val reason: String? = null,
    val landedPath: String? = null,
    val hasRawHtml: Boolean? = null,
    val needsRefetch: Boolean? = null,
    val createdAt: Long? = null,
    val updatedAt: Long? = null,
)

@Serializable
private data class ImportCursorDto(
    val vaultId: String,
    val sourceId: String,
    val backfillCompleted: Boolean? = null,
    val incrementalPending: Boolean? = null,
    val lastSyncAt: Long? = null,
    val lastSyncMode: String? = null,
    val authRequired: Boolean? = null,
    val lastError: String? = null,
)

@Serializable
private data class ListImportsResponseDto(
    val vaultId: String,
    val total: Int = 0,
    val limit: Int = 100,
    val offset: Int = 0,
    val hasMore: Boolean = false,
    val items: List<ImportItemDto> = emptyList(),
    val byStatus: NativeVaultImportStatusCounts? = null,
    val byCollection: Map<String, Int>? = null,
    val byCategory: Map<String, Int>? = null,
    val cursors: List<ImportCursorDto>? = null,
)

@Serializable
private data class SyncImportsResponseDto(
    val ok: Boolean = false,
    val sourceId: String = "",
    val insertedCount: Int? = null,
    val refilledCount: Int? = null,
    val dedupedCount: Int? = null,
    val authRequired: Boolean? = null,
    val error: String? = null,
)

@Serializable
private data class BatchRefusalDto(
    val id: String,
    val reason: String,
    val message: String,
)

@Serializable
private data class BatchImportsResponseDto(
    val ok: Boolean = false,
    val vaultId: String = "",
    val updatedCount: Int = 0,
    val updated: List<String>? = null,
    val refused: List<BatchRefusalDto>? = null,
)

@Serializable
private data class ClassifyImportsResponseDto(
    val ok: Boolean = false,
    val model: String? = null,
    val attemptedCount: Int? = null,
    val classifiedCount: Int? = null,
    val fallbackCount: Int? = null,
    val skippedCount: Int? = null,
    val errors: List<String>? = null,
)

@Serializable
private data class MaterializeStartResponseDto(
    val ok: Boolean = false,
    val vaultId: String = "",
    val jobId: String = "",
    val total: Int = 0,
    val status: String = "running",
)

@Serializable
private data class JobErrorDto(
    val itemId: String,
    val message: String,
)

@Serializable
private data class JobProgressResponseDto(
    val jobId: String,
    val vaultId: String,
    val status: String,
    val total: Int = 0,
    val processed: Int = 0,
    val succeeded: Int = 0,
    val failed: Int = 0,
    val skipped: Int? = null,
    val downloadedImages: Int? = null,
    val reusedImages: Int? = null,
    val missingImages: Int? = null,
    val landedPaths: List<String>? = null,
    val errors: List<JobErrorDto>? = null,
    val commitShas: List<String>? = null,
)

@Serializable
private data class ImportErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
    )
}

class NativeImportTriageClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeImportTriageService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun listImports(
        profile: ServerProfile,
        vaultId: String,
        status: NativeVaultImportStatusFilter,
        category: String?,
        searchQuery: String?,
        hostId: String?,
    ): NativeVaultImportsList {
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.listImportsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            status = status,
            category = category,
            searchQuery = searchQuery,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<ListImportsResponseDto>(resp.body)
        val items = dto.items.mapNotNull { row ->
            val st = NativeVaultImportItemStatus.fromWire(row.status) ?: return@mapNotNull null
            NativeVaultImportItem(
                id = row.id,
                vaultId = row.vaultId,
                sourceId = row.sourceId,
                externalId = row.externalId.orEmpty(),
                canonicalUrl = row.canonicalUrl.orEmpty(),
                collectionName = row.collectionName.orEmpty(),
                itemType = row.itemType ?: "article",
                title = row.title?.takeIf { it.isNotBlank() } ?: "Untitled import",
                author = row.author.orEmpty(),
                voteupCount = row.voteupCount,
                publishedAt = row.publishedAt,
                excerpt = row.excerpt.orEmpty(),
                outboundUrls = row.outboundUrls.orEmpty(),
                outboundHosts = row.outboundHosts.orEmpty(),
                status = st,
                proposedCategory = row.proposedCategory,
                chosenCategory = row.chosenCategory,
                confidence = row.confidence,
                reason = row.reason,
                landedPath = row.landedPath,
                hasRawHtml = row.hasRawHtml ?: true,
                needsRefetch = row.needsRefetch ?: false,
                createdAt = row.createdAt ?: 0L,
                updatedAt = row.updatedAt ?: 0L,
            )
        }
        val cursors = dto.cursors.orEmpty().map { c ->
            NativeVaultImportCursor(
                vaultId = c.vaultId,
                sourceId = c.sourceId,
                backfillCompleted = c.backfillCompleted ?: false,
                incrementalPending = c.incrementalPending ?: false,
                lastSyncAt = c.lastSyncAt,
                lastSyncMode = NativeVaultImportSyncMode.fromWire(c.lastSyncMode),
                authRequired = c.authRequired ?: false,
                lastError = c.lastError,
            )
        }
        return NativeVaultImportsList(
            vaultId = dto.vaultId,
            total = dto.total,
            limit = dto.limit,
            offset = dto.offset,
            hasMore = dto.hasMore,
            items = items,
            byStatus = dto.byStatus ?: NativeVaultImportStatusCounts(),
            byCollection = dto.byCollection.orEmpty(),
            byCategory = dto.byCategory.orEmpty(),
            cursors = cursors,
        )
    }

    override suspend fun syncSource(
        profile: ServerProfile,
        vaultId: String,
        sourceId: String,
        mode: NativeVaultImportSyncMode,
        hostId: String?,
    ): NativeVaultImportSyncResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.syncRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            sourceId = sourceId,
            mode = mode,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ServerError(400, "Invalid sync source.")
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<SyncImportsResponseDto>(resp.body)
        return NativeVaultImportSyncResult(
            ok = dto.ok,
            sourceId = dto.sourceId.ifBlank { sourceId },
            insertedCount = dto.insertedCount ?: 0,
            refilledCount = dto.refilledCount ?: 0,
            dedupedCount = dto.dedupedCount ?: 0,
            authRequired = dto.authRequired ?: false,
            error = dto.error,
        )
    }

    override suspend fun batchUpdate(
        profile: ServerProfile,
        vaultId: String,
        patch: NativeImportBatchPatch,
        hostId: String?,
    ): NativeVaultImportBatchResult {
        NativeImportTriageTransitionValidator.validateBatchPatch(patch)?.let {
            throw NativeNotesError.ServerError(400, it)
        }
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.batchUpdateRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            patch = patch,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ServerError(400, "Invalid batch triage payload.")
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<BatchImportsResponseDto>(resp.body)
        return NativeVaultImportBatchResult(
            vaultId = dto.vaultId.ifBlank { vaultId },
            updatedCount = dto.updatedCount,
            updated = dto.updated.orEmpty(),
            refused = dto.refused.orEmpty().map { r ->
                NativeVaultImportRefusal(
                    id = r.id,
                    reason = NativeVaultImportRefusalReason.fromWire(r.reason),
                    message = r.message,
                )
            },
        )
    }

    override suspend fun classifyPending(
        profile: ServerProfile,
        vaultId: String,
        ids: List<String>?,
        hostId: String?,
    ): NativeVaultImportClassifyResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.classifyRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            ids = ids,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<ClassifyImportsResponseDto>(resp.body)
        return NativeVaultImportClassifyResult(
            model = dto.model,
            attemptedCount = dto.attemptedCount ?: 0,
            classifiedCount = dto.classifiedCount ?: 0,
            fallbackCount = dto.fallbackCount ?: 0,
            skippedCount = dto.skippedCount ?: 0,
            errors = dto.errors.orEmpty(),
        )
    }

    override suspend fun startMaterialize(
        profile: ServerProfile,
        vaultId: String,
        itemIds: List<String>?,
        hostId: String?,
    ): NativeVaultImportJobProgress {
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.materializeRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            itemIds = itemIds,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<MaterializeStartResponseDto>(resp.body)
        return NativeVaultImportJobProgress(
            jobId = dto.jobId,
            vaultId = dto.vaultId.ifBlank { vaultId },
            status = NativeVaultImportJobStatus.fromWire(dto.status),
            total = dto.total.coerceAtLeast(0),
        )
    }

    override suspend fun getJobProgress(
        profile: ServerProfile,
        vaultId: String,
        jobId: String,
        hostId: String?,
    ): NativeVaultImportJobProgress {
        val (guard, cookie) = authContext(profile)
        val req = NativeImportTriageRequestBuilder.jobProgressRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            jobId = jobId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<JobProgressResponseDto>(resp.body)
        return NativeVaultImportJobProgress(
            jobId = dto.jobId,
            vaultId = dto.vaultId,
            status = NativeVaultImportJobStatus.fromWire(dto.status),
            total = dto.total.coerceAtLeast(0),
            processed = dto.processed.coerceAtLeast(0),
            succeeded = dto.succeeded.coerceAtLeast(0),
            failed = dto.failed.coerceAtLeast(0),
            skipped = (dto.skipped ?: 0).coerceAtLeast(0),
            downloadedImages = (dto.downloadedImages ?: 0).coerceAtLeast(0),
            reusedImages = (dto.reusedImages ?: 0).coerceAtLeast(0),
            missingImages = (dto.missingImages ?: 0).coerceAtLeast(0),
            landedPaths = dto.landedPaths.orEmpty(),
            errors = dto.errors.orEmpty().map { NativeVaultImportJobError(it.itemId, it.message) },
            commitShas = dto.commitShas.orEmpty(),
        )
    }

    private fun authContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val origin = profile.origin ?: throw NativeNotesError.NotConfigured
        val guard = OriginGuard.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val cookie = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: throw NativeNotesError.Unauthorized
        return guard to cookie
    }

    private suspend fun perform(request: HttpRequest, guard: OriginGuard): HttpResponse {
        if (!guard.isSameOriginNavigation(request.url)) {
            throw NativeNotesError.CrossOriginRedirectRefused
        }
        return try {
            transport.execute(request)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (e: SocketTimeoutException) {
            throw NativeNotesError.Offline(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            throw NativeNotesError.Offline(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            throw NativeNotesError.Offline(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            throw NativeNotesError.Offline(e.message ?: "Network error.")
        }
    }

    private fun checkStatus(resp: HttpResponse) {
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw NativeNotesError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val env = try {
                json.decodeFromString<ImportErrorEnvelopeDto>(resp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
            throw NativeNotesError.ServerError(
                resp.statusCode,
                env?.error?.message ?: "Import triage request failed (HTTP ${resp.statusCode}).",
            )
        }
    }

    private inline fun <reified T> decodeOrThrow(body: ByteArray): T = try {
        json.decodeFromString<T>(body.toString(Charsets.UTF_8))
    } catch (_: Exception) {
        throw NativeNotesError.DecodingError("Unexpected import triage response format.")
    }
}

// ---- Strictly Memory-Only Knowledge Studio Import Triage Store ----

enum class NativeImportSwipeDirection {
    APPROVE,
    SKIP,
}

enum class NativeImportSwipeOutcome {
    /** Mutation succeeded and the card left the active deck. */
    DISMISSED_FROM_DECK,
    /** Mutation failed, was refused, or the item stays in the active filter; card must reset to Settled. */
    REVERT_TO_SETTLED,
}

data class NativeImportTriageUiState(
    val vaultId: String? = null,
    val vaultName: String? = null,
    val hostId: String? = null,
    val items: List<NativeVaultImportItem> = emptyList(),
    val totalCount: Int = 0,
    val statusCounts: NativeVaultImportStatusCounts = NativeVaultImportStatusCounts(),
    val byCategory: Map<String, Int> = emptyMap(),
    val cursors: List<NativeVaultImportCursor> = emptyList(),
    val statusFilter: NativeVaultImportStatusFilter = NativeVaultImportStatusFilter.PENDING,
    val categoryFilter: String? = null,
    val searchQuery: String = "",
    val isLoading: Boolean = false,
    val isSyncing: Boolean = false,
    val isClassifying: Boolean = false,
    val isMutating: Boolean = false,
    val activeJob: NativeVaultImportJobProgress? = null,
    val isPollingJob: Boolean = false,
    val lastRefusals: List<NativeVaultImportRefusal> = emptyList(),
    val statusMessage: String? = null,
    val errorMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
) {
    val knownCategories: List<String>
        get() {
            val set = LinkedHashSet<String>()
            byCategory.keys.forEach { if (it.isNotBlank()) set.add(it) }
            items.forEach { item -> item.effectiveCategory?.let { set.add(it) } }
            return set.sorted()
        }

    val deckItems: List<NativeVaultImportItem>
        get() = if (isLocked) emptyList() else items.filter { it.isMutable }

    val canStartMaterialize: Boolean
        get() = !isLocked &&
            isAuthenticated &&
            statusCounts.approved > 0 &&
            !(activeJob?.status == NativeVaultImportJobStatus.RUNNING && isPollingJob)
}

class NativeImportTriageStore(
    private val service: NativeImportTriageService,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope? = null,
    private val pollIntervalMs: Long = 1_000L,
    private val maxPollAttempts: Int = 180,
    private val maxConsecutivePollFailures: Int = 5,
    private val maxPollBackoffMs: Long = (pollIntervalMs * 16L).coerceAtMost(15_000L),
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeImportTriageUiState(isLocked = initialLocked))
    val state: StateFlow<NativeImportTriageUiState> = _state.asStateFlow()
    val currentState: NativeImportTriageUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var listRequestGeneration: Long = 0L
    private var jobPollJob: Job? = null
    private var searchJob: Job? = null

    fun clearAll() = synchronized(lock) { clearLocked() }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stateGeneration += 1L
            listRequestGeneration += 1L
            jobPollJob?.cancel()
            jobPollJob = null
            searchJob?.cancel()
            searchJob = null
            _state.value = NativeImportTriageUiState(
                isLocked = true,
                isAuthenticated = _state.value.isAuthenticated,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            stateGeneration += 1L
            listRequestGeneration += 1L
            jobPollJob?.cancel()
            jobPollJob = null
            searchJob?.cancel()
            searchJob = null
            _state.value = NativeImportTriageUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    fun dismissMessages() = synchronized(lock) {
        _state.value = _state.value.copy(statusMessage = null, errorMessage = null, lastRefusals = emptyList())
    }

    fun clearActiveJob() = synchronized(lock) {
        jobPollJob?.cancel()
        jobPollJob = null
        _state.value = _state.value.copy(activeJob = null, isPollingJob = false)
    }

    fun setStatusFilter(filter: NativeVaultImportStatusFilter) = synchronized(lock) {
        if (!_state.value.isLocked) {
            listRequestGeneration += 1L
            searchJob?.cancel()
            searchJob = null
            _state.value = _state.value.copy(statusFilter = filter)
        }
    }

    fun setCategoryFilter(category: String?) = synchronized(lock) {
        if (!_state.value.isLocked) {
            listRequestGeneration += 1L
            searchJob?.cancel()
            searchJob = null
            _state.value = _state.value.copy(categoryFilter = category?.trim()?.takeIf { it.isNotEmpty() })
        }
    }

    fun setSearchQuery(query: String) = synchronized(lock) {
        if (!_state.value.isLocked) {
            listRequestGeneration += 1L
            _state.value = _state.value.copy(searchQuery = query)
        }
    }

    /**
     * Debounced, cancellable search refresh guarded by [listRequestGeneration] so slow earlier
     * search responses can never overwrite newer query results.
     */
    fun scheduleSearch(
        profile: ServerProfile?,
        coroutineScope: CoroutineScope? = null,
        debounceMs: Long = 200L,
    ) {
        val targetScope = scope ?: coroutineScope
        val (startGen, expectedListGen) = synchronized(lock) {
            searchJob?.cancel()
            searchJob = null
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriagePresentation(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.vaultId == null ||
                targetScope == null
            ) {
                return
            }
            stateGeneration to listRequestGeneration
        }
        val launched = targetScope?.launch {
            if (debounceMs > 0L) delay(debounceMs)
            val stillCurrent = synchronized(lock) {
                !_state.value.isLocked &&
                    stateGeneration == startGen &&
                    listRequestGeneration == expectedListGen
            }
            if (stillCurrent) {
                refresh(profile)
            }
        }
        synchronized(lock) {
            if (stateGeneration == startGen && listRequestGeneration == expectedListGen && !_state.value.isLocked) {
                searchJob = launched
            } else {
                launched?.cancel()
            }
        }
    }

    /**
     * Resumes polling for an active `RUNNING` materialization job if no poller is currently live.
     */
    fun resumeJobPolling(
        profile: ServerProfile?,
        pollScope: CoroutineScope? = null,
    ): Boolean {
        val resolvedProfile = profile ?: return false
        val targetScope = scope ?: pollScope ?: return false
        val resumeCtx = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriagePresentation(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                cur.vaultId == null
            ) {
                return false
            }
            val job = cur.activeJob ?: return false
            if (job.status != NativeVaultImportJobStatus.RUNNING) return false
            if (jobPollJob?.isActive == true) return true
            _state.value = cur.copy(isPollingJob = true, errorMessage = null)
            PollResumeCtx(job.jobId, cur.vaultId, cur.hostId, stateGeneration)
        }
        startPollingJob(
            jobId = resumeCtx.jobId,
            vaultId = resumeCtx.vaultId,
            hostId = resumeCtx.hostId,
            profile = resolvedProfile,
            startGen = resumeCtx.startGen,
            pollScope = targetScope,
            immediateFirstPoll = true,
        )
        return true
    }

    suspend fun load(
        profile: ServerProfile?,
        vaultId: String,
        vaultName: String,
        hostId: String?,
        preserveErrorMessage: Boolean = false,
        pollScope: CoroutineScope? = null,
        resumeActiveJobPolling: Boolean = true,
    ) {
        val resolvedProfile = profile ?: run {
            clearAll()
            return
        }
        val params = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriagePresentation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return
            }
            val sameVault = cur.vaultId == vaultId && cur.hostId == hostId
            if (!sameVault) {
                stateGeneration += 1L
                jobPollJob?.cancel()
                jobPollJob = null
                searchJob?.cancel()
                searchJob = null
            }
            listRequestGeneration += 1L
            val resumeJob = if (resumeActiveJobPolling &&
                sameVault &&
                cur.activeJob?.status == NativeVaultImportJobStatus.RUNNING &&
                jobPollJob?.isActive != true
            ) {
                cur.activeJob
            } else {
                null
            }
            val pollTarget = scope ?: pollScope
            val willResumePoll = resumeJob != null && pollTarget != null
            _state.value = cur.copy(
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                items = if (sameVault) cur.items else emptyList(),
                activeJob = if (sameVault) cur.activeJob else null,
                isPollingJob = when {
                    !sameVault -> false
                    willResumePoll -> true
                    else -> jobPollJob?.isActive == true
                },
                isLoading = true,
                isSyncing = if (sameVault) cur.isSyncing else false,
                isClassifying = if (sameVault) cur.isClassifying else false,
                isMutating = if (sameVault) cur.isMutating else false,
                errorMessage = if (preserveErrorMessage) cur.errorMessage else null,
            )
            LoadParams(
                startGen = stateGeneration,
                listGen = listRequestGeneration,
                filter = cur.statusFilter,
                category = cur.categoryFilter,
                query = cur.searchQuery,
                resumeJobId = if (willResumePoll) resumeJob.jobId else null,
                resumePollScope = if (willResumePoll) pollTarget else null,
            )
        }

        if (params.resumeJobId != null && params.resumePollScope != null) {
            startPollingJob(
                jobId = params.resumeJobId,
                vaultId = vaultId,
                hostId = hostId,
                profile = resolvedProfile,
                startGen = params.startGen,
                pollScope = params.resumePollScope,
                immediateFirstPoll = true,
            )
        }

        var loadFinished = false
        try {
            val list = service.listImports(
                profile = resolvedProfile,
                vaultId = vaultId,
                status = params.filter,
                category = params.category,
                searchQuery = params.query.takeIf { it.isNotBlank() },
                hostId = hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != params.startGen ||
                    listRequestGeneration != params.listGen
                ) {
                    loadFinished = true
                    return
                }
                _state.value = cur.copy(
                    items = list.items,
                    totalCount = list.total,
                    statusCounts = list.byStatus,
                    byCategory = list.byCategory,
                    cursors = list.cursors,
                    isLoading = false,
                )
                loadFinished = true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            loadFinished = true
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked ||
                        stateGeneration != params.startGen ||
                        listRequestGeneration != params.listGen
                    ) {
                        return
                    }
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == params.startGen &&
                        listRequestGeneration == params.listGen
                    ) {
                        _state.value = cur.copy(isLoading = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            loadFinished = true
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked &&
                    stateGeneration == params.startGen &&
                    listRequestGeneration == params.listGen
                ) {
                    _state.value = cur.copy(
                        isLoading = false,
                        errorMessage = err.message ?: "Could not load import queue.",
                    )
                }
            }
        } finally {
            if (!loadFinished) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == params.startGen &&
                        listRequestGeneration == params.listGen &&
                        cur.isLoading
                    ) {
                        _state.value = cur.copy(isLoading = false)
                    }
                }
            }
        }
    }

    suspend fun refresh(
        profile: ServerProfile?,
        preserveErrorMessage: Boolean = false,
        pollScope: CoroutineScope? = null,
        resumeActiveJobPolling: Boolean = true,
    ) {
        val (vId, vName, hId) = synchronized(lock) {
            val cur = _state.value
            Triple(cur.vaultId, cur.vaultName, cur.hostId)
        }
        if (vId == null || vName == null) return
        load(profile, vId, vName, hId, preserveErrorMessage, pollScope, resumeActiveJobPolling)
    }

    /**
     * Executes a deck swipe gesture in the store's long-lived [scope] (when configured) so card
     * gesture state changes or screen navigation cannot cancel the in-flight PATCH request.
     *
     * Reports whether the card actually left the active deck
     * ([NativeImportSwipeOutcome.DISMISSED_FROM_DECK]) or must snap back to settled
     * ([NativeImportSwipeOutcome.REVERT_TO_SETTLED] on failure, refusal, or when the item remains
     * visible under the active filter such as `ALL`).
     */
    suspend fun handleDeckSwipe(
        item: NativeVaultImportItem,
        direction: NativeImportSwipeDirection,
        profile: ServerProfile?,
    ): NativeImportSwipeOutcome {
        val longLivedScope = scope
        return if (longLivedScope != null) {
            longLivedScope.async {
                performDeckSwipe(item, direction, profile)
            }.await()
        } else {
            performDeckSwipe(item, direction, profile)
        }
    }

    private suspend fun performDeckSwipe(
        item: NativeVaultImportItem,
        direction: NativeImportSwipeDirection,
        profile: ServerProfile?,
    ): NativeImportSwipeOutcome {
        val result = when (direction) {
            NativeImportSwipeDirection.APPROVE -> acceptItem(item, profile = profile)
            NativeImportSwipeDirection.SKIP -> skipItem(item, profile = profile)
        }
        val succeeded = result != null &&
            result.updatedCount > 0 &&
            result.refused.none { it.id == item.id }
        val stillInDeck = synchronized(lock) {
            _state.value.deckItems.any { it.id == item.id }
        }
        return if (succeeded && !stillInDeck) {
            NativeImportSwipeOutcome.DISMISSED_FROM_DECK
        } else {
            NativeImportSwipeOutcome.REVERT_TO_SETTLED
        }
    }

    suspend fun acceptItem(
        item: NativeVaultImportItem,
        categoryOverride: String? = null,
        profile: ServerProfile?,
    ): NativeVaultImportBatchResult? = applyBatch(
        patch = NativeImportBatchPatch(
            ids = listOf(item.id),
            status = NativeVaultImportBatchStatus.APPROVED,
            chosenCategory = categoryOverride,
        ),
        profile = profile,
        successLabel = "Approved \"${item.title}\".",
    )

    suspend fun skipItem(
        item: NativeVaultImportItem,
        profile: ServerProfile?,
    ): NativeVaultImportBatchResult? = applyBatch(
        patch = NativeImportBatchPatch(
            ids = listOf(item.id),
            status = NativeVaultImportBatchStatus.SKIPPED,
        ),
        profile = profile,
        successLabel = "Skipped \"${item.title}\".",
    )

    suspend fun retargetItem(
        item: NativeVaultImportItem,
        chosenCategory: String?,
        profile: ServerProfile?,
    ): NativeVaultImportBatchResult? {
        val trimmed = chosenCategory?.trim()?.takeIf { it.isNotEmpty() }
        val patch = NativeImportBatchPatch(
            ids = listOf(item.id),
            chosenCategory = trimmed,
            clearChosenCategory = trimmed == null,
        )
        val label = if (trimmed != null) "Retargeted to $trimmed." else "Cleared category override."
        return applyBatch(patch = patch, profile = profile, successLabel = label)
    }

    suspend fun restoreItem(
        item: NativeVaultImportItem,
        profile: ServerProfile?,
    ): NativeVaultImportBatchResult? = applyBatch(
        patch = NativeImportBatchPatch(
            ids = listOf(item.id),
            status = NativeVaultImportBatchStatus.PENDING,
            restore = true,
        ),
        profile = profile,
        successLabel = "Restored \"${item.title}\" to pending.",
    )

    suspend fun applyBatch(
        patch: NativeImportBatchPatch,
        profile: ServerProfile?,
        successLabel: String? = null,
    ): NativeVaultImportBatchResult? {
        val ctx = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriageMutation(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                cur.isMutating
            ) {
                return null
            }
            val resolvedProfile = profile ?: return null
            val vId = cur.vaultId ?: return null
            val validationError = NativeImportTriageTransitionValidator.validateBatchPatch(patch)
            if (validationError != null) {
                _state.value = cur.copy(errorMessage = validationError)
                return null
            }
            val localRefusals = ArrayList<NativeVaultImportRefusal>()
            val validIds = ArrayList<String>()
            val byId = cur.items.associateBy { it.id }
            for (id in patch.ids) {
                val existing = byId[id]
                val refusal = existing?.let {
                    NativeImportTriageTransitionValidator.evaluateTransition(it, patch)
                }
                if (refusal != null) localRefusals.add(refusal) else validIds.add(id)
            }
            if (validIds.isEmpty()) {
                _state.value = cur.copy(
                    lastRefusals = localRefusals,
                    errorMessage = localRefusals.firstOrNull()?.message ?: "No items could be updated.",
                )
                return NativeVaultImportBatchResult(
                    vaultId = vId,
                    updatedCount = 0,
                    updated = emptyList(),
                    refused = localRefusals,
                )
            }
            _state.value = cur.copy(isMutating = true, errorMessage = null, statusMessage = null)
            BatchCtx(
                profile = resolvedProfile,
                vaultId = vId,
                hostId = cur.hostId,
                patch = patch.copy(ids = validIds),
                localRefusals = localRefusals,
                startGen = stateGeneration,
            )
        }

        var batchFinished = false
        return try {
            val result = service.batchUpdate(ctx.profile, ctx.vaultId, ctx.patch, ctx.hostId)
            val combinedRefusals = ctx.localRefusals + result.refused
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != ctx.startGen) {
                    batchFinished = true
                    return null
                }
                val (updatedItems, updatedCounts) = applyLocalBatchSuccess(cur, result, ctx.patch)
                val statusMsg = if (result.updatedCount > 0) {
                    successLabel ?: "Updated ${result.updatedCount} item(s)."
                } else {
                    null
                }
                val errMsg = if (result.updatedCount == 0) combinedRefusals.firstOrNull()?.message else null
                _state.value = cur.copy(
                    items = updatedItems,
                    statusCounts = updatedCounts,
                    isMutating = false,
                    lastRefusals = combinedRefusals,
                    statusMessage = statusMsg,
                    errorMessage = errMsg,
                )
                batchFinished = true
            }
            NativeVaultImportBatchResult(
                vaultId = result.vaultId,
                updatedCount = result.updatedCount,
                updated = result.updated,
                refused = combinedRefusals,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            batchFinished = true
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != ctx.startGen) return null
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == ctx.startGen) {
                        _state.value = cur.copy(isMutating = false, errorMessage = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            batchFinished = true
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == ctx.startGen) {
                    _state.value = cur.copy(
                        isMutating = false,
                        errorMessage = err.message ?: "Batch update failed.",
                    )
                }
            }
            null
        } finally {
            if (!batchFinished) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == ctx.startGen && cur.isMutating) {
                        _state.value = cur.copy(isMutating = false)
                    }
                }
            }
        }
    }

    suspend fun syncSource(
        sourceId: String,
        mode: NativeVaultImportSyncMode = NativeVaultImportSyncMode.INCREMENTAL,
        profile: ServerProfile?,
    ) {
        val (resolvedProfile, vId, hId, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriageMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) return
            val p = profile ?: return
            val v = cur.vaultId ?: return
            _state.value = cur.copy(isSyncing = true, errorMessage = null, statusMessage = null)
            ActionCtx(p, v, cur.hostId, stateGeneration)
        }

        var syncFinished = false
        try {
            val res = service.syncSource(resolvedProfile, vId, sourceId, mode, hId)
            val hadError = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) {
                    syncFinished = true
                    return
                }
                val err = when {
                    res.authRequired -> "Source \"$sourceId\" requires authentication in Full Web View."
                    !res.error.isNullOrBlank() -> res.error
                    else -> null
                }
                val msg = if (err == null) {
                    "Synced $sourceId: ${res.insertedCount} new, ${res.dedupedCount} existing."
                } else {
                    null
                }
                _state.value = cur.copy(isSyncing = false, errorMessage = err, statusMessage = msg)
                syncFinished = true
                err != null
            }
            refresh(resolvedProfile, preserveErrorMessage = hadError)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            syncFinished = true
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isSyncing = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            syncFinished = true
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSyncing = false, errorMessage = err.message ?: "Sync failed.")
                }
            }
        } finally {
            if (!syncFinished) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && cur.isSyncing) {
                        _state.value = cur.copy(isSyncing = false)
                    }
                }
            }
        }
    }

    suspend fun classifyPending(profile: ServerProfile?) {
        val (resolvedProfile, vId, hId, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriageMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) return
            val p = profile ?: return
            val v = cur.vaultId ?: return
            _state.value = cur.copy(isClassifying = true, errorMessage = null, statusMessage = null)
            ActionCtx(p, v, cur.hostId, stateGeneration)
        }

        var classifyFinished = false
        try {
            val res = service.classifyPending(resolvedProfile, vId, null, hId)
            val hadError = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) {
                    classifyFinished = true
                    return
                }
                val firstErr = res.errors.firstOrNull()
                _state.value = cur.copy(
                    isClassifying = false,
                    statusMessage = "Classified ${res.classifiedCount} of ${res.attemptedCount} pending item(s).",
                    errorMessage = firstErr,
                )
                classifyFinished = true
                firstErr != null
            }
            refresh(resolvedProfile, preserveErrorMessage = hadError)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            classifyFinished = true
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isClassifying = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            classifyFinished = true
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isClassifying = false, errorMessage = err.message ?: "Classification failed.")
                }
            }
        } finally {
            if (!classifyFinished) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && cur.isClassifying) {
                        _state.value = cur.copy(isClassifying = false)
                    }
                }
            }
        }
    }

    suspend fun startMaterialize(
        itemIds: List<String>? = null,
        profile: ServerProfile?,
        pollScope: CoroutineScope? = null,
    ) {
        val (resolvedProfile, vId, hId, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsImportTriageMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) return
            val p = profile ?: return
            val v = cur.vaultId ?: return
            _state.value = cur.copy(errorMessage = null, statusMessage = null)
            ActionCtx(p, v, cur.hostId, stateGeneration)
        }

        try {
            val job = service.startMaterialize(resolvedProfile, vId, itemIds, hId)
            val targetPollScope = scope ?: pollScope
            val shouldPoll = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                val running = job.status == NativeVaultImportJobStatus.RUNNING
                val msg = when {
                    running -> "Materializing ${job.total} approved item(s)…"
                    job.total == 0 -> "No approved items ready to materialize."
                    else -> "Materialized ${job.succeeded} item(s)."
                }
                _state.value = cur.copy(
                    activeJob = job,
                    isPollingJob = running && targetPollScope != null,
                    statusMessage = msg,
                )
                running
            }
            if (shouldPoll && targetPollScope != null) {
                startPollingJob(
                    jobId = job.jobId,
                    vaultId = vId,
                    hostId = hId,
                    profile = resolvedProfile,
                    startGen = startGen,
                    pollScope = targetPollScope,
                    immediateFirstPoll = false,
                )
            } else if (!shouldPoll) {
                refresh(resolvedProfile)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(errorMessage = err.message ?: "Materialization failed.")
                }
            }
        }
    }

    private fun isRetryablePollError(err: Exception): Boolean = when (err) {
        is NativeNotesError.Offline -> true
        is NativeNotesError.ServerError -> err.statusCode == 408 || err.statusCode == 429 || err.statusCode >= 500
        is NativeNotesError.Unauthorized -> false
        is NativeNotesError.ForbiddenPath -> false
        is NativeNotesError.CrossOriginRedirectRefused -> false
        is NativeNotesError.NotConfigured -> false
        is NativeNotesError.DecodingError -> false
        is IOException -> true
        else -> true
    }

    private fun startPollingJob(
        jobId: String,
        vaultId: String,
        hostId: String?,
        profile: ServerProfile,
        startGen: Long,
        pollScope: CoroutineScope,
        immediateFirstPoll: Boolean,
    ) {
        val attempts = maxPollAttempts.coerceAtLeast(1)
        val failureLimit = maxConsecutivePollFailures.coerceAtLeast(1)
        val backoffCeiling = maxPollBackoffMs.coerceAtLeast(pollIntervalMs)
        var launchedRef: Job? = null
        val launched = pollScope.launch(start = CoroutineStart.LAZY) {
            var consecutiveFailures = 0
            var nextDelayMs = if (immediateFirstPoll) 0L else pollIntervalMs
            var reachedTerminal = false
            for (attempt in 0 until attempts) {
                if (nextDelayMs > 0L) {
                    delay(nextDelayMs)
                }
                val active = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                if (!active) return@launch
                try {
                    val progress = service.getJobProgress(profile, vaultId, jobId, hostId)
                    consecutiveFailures = 0
                    nextDelayMs = pollIntervalMs
                    val doneAndError = synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != startGen) return@launch
                        if (progress.status != NativeVaultImportJobStatus.RUNNING) {
                            val err = if (progress.status == NativeVaultImportJobStatus.FAILED) {
                                progress.errors.firstOrNull()?.message ?: "Materialization job failed."
                            } else {
                                null
                            }
                            val msg = if (progress.status == NativeVaultImportJobStatus.COMPLETED) {
                                "Materialized ${progress.succeeded} note(s) into vault."
                            } else {
                                null
                            }
                            _state.value = cur.copy(
                                activeJob = progress,
                                isPollingJob = false,
                                statusMessage = msg,
                                errorMessage = err,
                            )
                            true to (err != null)
                        } else {
                            _state.value = cur.copy(
                                activeJob = progress,
                                isPollingJob = true,
                                errorMessage = null,
                            )
                            false to false
                        }
                    }
                    if (doneAndError.first) {
                        reachedTerminal = true
                        refresh(profile, preserveErrorMessage = doneAndError.second)
                        return@launch
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeNotesError) {
                    if (err == NativeNotesError.Unauthorized) {
                        val notify = synchronized(lock) {
                            if (_state.value.isLocked || stateGeneration != startGen) return@launch
                            clearLocked(authenticated = false)
                            true
                        }
                        if (notify) onUnauthorized?.invoke()
                        reachedTerminal = true
                        return@launch
                    }
                    if (err is NativeNotesError.ServerError && err.statusCode == 404) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == startGen) {
                                _state.value = cur.copy(
                                    activeJob = null,
                                    isPollingJob = false,
                                    errorMessage = "Materialization job is no longer available on the server.",
                                )
                            }
                        }
                        reachedTerminal = true
                        refresh(profile, preserveErrorMessage = true)
                        return@launch
                    }
                    if (!isRetryablePollError(err)) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == startGen) {
                                _state.value = cur.copy(
                                    activeJob = null,
                                    isPollingJob = false,
                                    errorMessage = err.userMessage,
                                )
                            }
                        }
                        reachedTerminal = true
                        return@launch
                    }
                    consecutiveFailures += 1
                    if (consecutiveFailures >= failureLimit) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == startGen) {
                                _state.value = cur.copy(
                                    isPollingJob = false,
                                    errorMessage = "${err.userMessage} Tap Refresh or Check Status to resume.",
                                )
                            }
                        }
                        reachedTerminal = true
                        return@launch
                    }
                    val shift = (consecutiveFailures - 1).coerceAtMost(4)
                    nextDelayMs = (pollIntervalMs * (1L shl shift)).coerceAtMost(backoffCeiling)
                } catch (err: Exception) {
                    consecutiveFailures += 1
                    if (consecutiveFailures >= failureLimit) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == startGen) {
                                _state.value = cur.copy(
                                    isPollingJob = false,
                                    errorMessage = "${err.message ?: "Could not poll materialization job."} Tap Refresh or Check Status to resume.",
                                )
                            }
                        }
                        reachedTerminal = true
                        return@launch
                    }
                    val shift = (consecutiveFailures - 1).coerceAtMost(4)
                    nextDelayMs = (pollIntervalMs * (1L shl shift)).coerceAtMost(backoffCeiling)
                }
            }
            if (!reachedTerminal) {
                val shouldRefresh = synchronized(lock) {
                    if (jobPollJob === launchedRef) {
                        jobPollJob = null
                    }
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(
                            isPollingJob = false,
                            errorMessage = "Materialization is still running on the server. Tap Check Status or Refresh to resume.",
                        )
                        true
                    } else {
                        false
                    }
                }
                if (shouldRefresh) {
                    refresh(profile, preserveErrorMessage = true, resumeActiveJobPolling = false)
                }
            }
        }
        launchedRef = launched
        val registered = synchronized(lock) {
            jobPollJob?.cancel()
            if (stateGeneration == startGen && !_state.value.isLocked) {
                jobPollJob = launched
                true
            } else {
                false
            }
        }
        if (!registered) {
            launched.cancel()
            return
        }
        launched.invokeOnCompletion {
            synchronized(lock) {
                if (jobPollJob === launched) {
                    jobPollJob = null
                    val cur = _state.value
                    if (cur.isPollingJob) {
                        _state.value = cur.copy(isPollingJob = false)
                    }
                }
            }
        }
        launched.start()
    }

    private fun applyLocalBatchSuccess(
        cur: NativeImportTriageUiState,
        result: NativeVaultImportBatchResult,
        patch: NativeImportBatchPatch,
    ): Pair<List<NativeVaultImportItem>, NativeVaultImportStatusCounts> {
        val refusedIds = result.refused.mapTo(HashSet()) { it.id }
        val updatedSet = when {
            result.updatedCount <= 0 -> emptySet()
            result.updated.isNotEmpty() -> result.updated.filterNot { it in refusedIds }.toSet()
            else -> patch.ids.filterNot { it in refusedIds }.toSet()
        }
        val newStatus = when (patch.status) {
            NativeVaultImportBatchStatus.PENDING -> NativeVaultImportItemStatus.PENDING
            NativeVaultImportBatchStatus.APPROVED -> NativeVaultImportItemStatus.APPROVED
            NativeVaultImportBatchStatus.SKIPPED -> NativeVaultImportItemStatus.SKIPPED
            null -> null
        }
        var pending = cur.statusCounts.pending
        var approved = cur.statusCounts.approved
        var imported = cur.statusCounts.imported
        var skipped = cur.statusCounts.skipped
        var deletedUpstream = cur.statusCounts.deletedUpstream

        fun adjust(st: NativeVaultImportItemStatus, delta: Int) {
            when (st) {
                NativeVaultImportItemStatus.PENDING -> pending = (pending + delta).coerceAtLeast(0)
                NativeVaultImportItemStatus.APPROVED -> approved = (approved + delta).coerceAtLeast(0)
                NativeVaultImportItemStatus.IMPORTED -> imported = (imported + delta).coerceAtLeast(0)
                NativeVaultImportItemStatus.SKIPPED -> skipped = (skipped + delta).coerceAtLeast(0)
                NativeVaultImportItemStatus.DELETED_UPSTREAM -> deletedUpstream = (deletedUpstream + delta).coerceAtLeast(0)
            }
        }

        val trimmedCat = patch.chosenCategory?.trim()?.takeIf { it.isNotEmpty() }
        val updatedItems = ArrayList<NativeVaultImportItem>(cur.items.size)
        for (item in cur.items) {
            if (item.id !in updatedSet) {
                updatedItems.add(item)
                continue
            }
            val nextStatus = newStatus ?: item.status
            if (nextStatus != item.status) {
                adjust(item.status, -1)
                adjust(nextStatus, 1)
            }
            val nextChosen = when {
                patch.clearChosenCategory -> null
                trimmedCat != null -> trimmedCat
                else -> item.chosenCategory
            }
            val nextItem = item.copy(
                status = nextStatus,
                chosenCategory = nextChosen,
                needsRefetch = if (patch.restore) true else item.needsRefetch,
            )
            if (cur.statusFilter == NativeVaultImportStatusFilter.ALL ||
                newStatus == null ||
                newStatus.wireValue == cur.statusFilter.wireValue
            ) {
                updatedItems.add(nextItem)
            }
        }
        return updatedItems to NativeVaultImportStatusCounts(pending, approved, imported, skipped, deletedUpstream)
    }

    private fun clearLocked(authenticated: Boolean = _state.value.isAuthenticated) {
        stateGeneration += 1L
        listRequestGeneration += 1L
        jobPollJob?.cancel()
        jobPollJob = null
        searchJob?.cancel()
        searchJob = null
        _state.value = NativeImportTriageUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
        )
    }

    private data class LoadParams(
        val startGen: Long,
        val listGen: Long,
        val filter: NativeVaultImportStatusFilter,
        val category: String?,
        val query: String,
        val resumeJobId: String?,
        val resumePollScope: CoroutineScope?,
    )

    private data class PollResumeCtx(
        val jobId: String,
        val vaultId: String,
        val hostId: String?,
        val startGen: Long,
    )

    private data class BatchCtx(
        val profile: ServerProfile,
        val vaultId: String,
        val hostId: String?,
        val patch: NativeImportBatchPatch,
        val localRefusals: List<NativeVaultImportRefusal>,
        val startGen: Long,
    )

    private data class ActionCtx(
        val profile: ServerProfile,
        val vaultId: String,
        val hostId: String?,
        val startGen: Long,
    )
}
