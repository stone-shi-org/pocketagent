package com.shifamily.pocketagent.capture

import android.content.Context
import android.webkit.CookieManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.shifamily.pocketagent.core.CaptureAttachmentPayload
import com.shifamily.pocketagent.core.CaptureDeliveryResult
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.CaptureDraft
import com.shifamily.pocketagent.core.CaptureFlushReport
import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureQueueFlusher
import com.shifamily.pocketagent.core.CaptureRequestBuilder
import com.shifamily.pocketagent.core.CaptureTargetMetadataParser
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.EnqueueCaptureResult
import com.shifamily.pocketagent.core.HeadlessTargetHints
import com.shifamily.pocketagent.core.HeadlessTargetHintsProvider
import com.shifamily.pocketagent.core.HttpCaptureTransport
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.OfflineCaptureQueueStore
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.ScopedCaptureQueueCounts
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerURLNormalizer
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

data class CaptureBatchFlushOutcome(
    val totalSucceeded: Int,
    val totalDeduplicated: Int,
    val totalRemainingPending: Int,
    val pausedForAuth: Boolean,
    val shouldRetryLater: Boolean,
)

/**
 * Process-scoped coordinator owning [OfflineCaptureQueueStore], [CaptureTargetMetadataCache],
 * [CaptureQueueFlusher], and WorkManager background upload scheduling (`NetworkType.CONNECTED`).
 *
 * All files live under `context.noBackupFilesDir` (excluded from Android Auto Backup and
 * device transfer). Never logs note text, URLs, prompts, or session cookies.
 */
/** Live, memory-only Pocket Agent chat option shown in NativeQuickCaptureSheet (never persisted). */
data class NativeCaptureChatOption(
    val id: String,
    val label: String,
)

/** Outcome of zero-load NativeQuickCaptureSheet direct-upload-or-offline-queue submission. */
sealed class DirectCaptureSubmitOutcome {
    data class Sent(val toastMessage: String, val deduplicated: Boolean) : DirectCaptureSubmitOutcome()
    data class QueuedOffline(val toastMessage: String, val needsAuth: Boolean) : DirectCaptureSubmitOutcome()
    data class Failed(val errorMessage: String) : DirectCaptureSubmitOutcome()
}

class CaptureQueueCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val cookieMirror: EncryptedSessionCookieMirror = EncryptedSessionCookieMirror(context),
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true }

    val store = OfflineCaptureQueueStore(
        queueDir = File(appContext.noBackupFilesDir, "capture-queue"),
    )
    val metadataCache = CaptureTargetMetadataCache(
        cacheFile = File(appContext.noBackupFilesDir, "capture-targets.json"),
    )

    val headlessTargetHintsProvider: HeadlessTargetHintsProvider = HeadlessTargetHintsProvider { profileId ->
        val cached = metadataCache.get(profileId)
        HeadlessTargetHints(
            hosts = cached.hosts,
            vaultsByHostKey = cached.vaultsByHostKey,
            lastHostId = cached.lastHostId,
            lastVaultIdByHostKey = cached.lastVaultIdByHostKey,
        )
    }

    private val httpTransport = OkHttpSameOriginTransport()
    private val captureTransport = HttpCaptureTransport(
        transport = httpTransport,
        cookieHeaderProvider = { origin -> sessionCookieHeaderFor(origin) },
    )
    private val flusher = CaptureQueueFlusher(store = store, transport = captureTransport)

    private val _queueCounts = MutableStateFlow(
        store.scopedCounts(serverStore.activeProfileId),
    )
    val queueCounts: StateFlow<ScopedCaptureQueueCounts> = _queueCounts.asStateFlow()

    private val _isFlushing = MutableStateFlow(false)
    val isFlushing: StateFlow<Boolean> = _isFlushing.asStateFlow()

    fun refreshCounts() {
        _queueCounts.value = store.scopedCounts(serverStore.activeProfileId)
    }

    fun scopedCountsFor(profileId: String?): ScopedCaptureQueueCounts =
        store.scopedCounts(profileId)

    fun sessionCookieHeaderFor(origin: Origin): String? =
        cookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)

    /**
     * Zero-load direct upload via OkHttp (`SameOriginRedirect`, Keystore-mirrored cookies)
     * when online, falling back seamlessly to atomic [OfflineCaptureQueueStore] + WorkManager
     * when offline, unreachable, transiently failing, or awaiting sign-in.
     *
     * Preserves any partial upload progress (`uploadedAttachmentIds`, `resolvedPlannerChatId`)
     * into the queued item so retries remain strictly idempotent.
     */
    suspend fun submitDirectlyOrQueue(
        profile: ServerProfile,
        hostId: String?,
        vaultId: String?,
        plannerChatId: String?,
        destination: CaptureDestination,
        urlString: String?,
        text: String,
        title: String?,
        attachments: List<CaptureAttachmentPayload>,
    ): DirectCaptureSubmitOutcome = withContext(Dispatchers.IO) {
        val captureUuid = java.util.UUID.randomUUID().toString()
        val captureId = "android-${captureUuid.lowercase()}"
        metadataCache.rememberSelection(profile.id, hostId, vaultId)

        val delivery = captureTransport.send(
            profile = profile,
            hostId = hostId,
            vaultId = vaultId,
            plannerChatId = plannerChatId,
            destination = destination,
            captureId = captureId,
            urlString = urlString,
            text = text,
            title = title,
            attachments = attachments,
        )

        when (delivery) {
            CaptureDeliveryResult.Succeeded -> {
                DirectCaptureSubmitOutcome.Sent(
                    toastMessage = destination.shortSuccessToast,
                    deduplicated = false,
                )
            }

            CaptureDeliveryResult.Deduplicated -> {
                val toast = if (destination == CaptureDestination.NOTES_CLIP) {
                    "Already clipped in Notes"
                } else {
                    "Already saved"
                }
                DirectCaptureSubmitOutcome.Sent(
                    toastMessage = toast,
                    deduplicated = true,
                )
            }

            is CaptureDeliveryResult.ConnectivityFailure,
            is CaptureDeliveryResult.Retryable,
            is CaptureDeliveryResult.NeedsAuth,
            -> {
                val isNeedsAuth = delivery is CaptureDeliveryResult.NeedsAuth
                val progress = when (delivery) {
                    is CaptureDeliveryResult.ConnectivityFailure -> delivery.progress
                    is CaptureDeliveryResult.Retryable -> delivery.progress
                    is CaptureDeliveryResult.NeedsAuth -> delivery.progress
                }
                val queuedAttachments = attachments.mapIndexed { idx, att ->
                    val uploadedId = if (progress.clearStagedAttachmentIds) {
                        null
                    } else {
                        progress.uploadedAttachmentIds[idx] ?: att.uploadedAttachmentId
                    }
                    att.copy(uploadedAttachmentId = uploadedId)
                }
                val draft = CaptureDraft(
                    id = captureUuid,
                    captureId = captureId,
                    profileId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    plannerChatId = progress.resolvedPlannerChatId ?: plannerChatId,
                    destination = destination,
                    urlString = urlString,
                    text = text,
                    title = title,
                    attachments = queuedAttachments,
                    originSerialized = profile.origin?.serialized,
                    serverLabel = profile.name,
                )
                when (val enq = enqueueAndSchedule(draft)) {
                    is EnqueueCaptureResult.Enqueued -> DirectCaptureSubmitOutcome.QueuedOffline(
                        toastMessage = if (isNeedsAuth) {
                            "Saved offline — sign in to sync"
                        } else {
                            "Saved offline — will send when online"
                        },
                        needsAuth = isNeedsAuth,
                    )

                    is EnqueueCaptureResult.Deduplicated -> DirectCaptureSubmitOutcome.QueuedOffline(
                        toastMessage = "Already queued offline",
                        needsAuth = isNeedsAuth,
                    )

                    is EnqueueCaptureResult.Rejected -> DirectCaptureSubmitOutcome.Failed(
                        errorMessage = enq.reason.userMessage,
                    )
                }
            }

            is CaptureDeliveryResult.PermanentFailure -> {
                DirectCaptureSubmitOutcome.Failed(errorMessage = delivery.message)
            }
        }
    }

    /**
     * Loads live Pocket Agent chats strictly in memory for optional existing-chat targeting
     * in `NativeQuickCaptureSheet`. Never persisted to disk.
     */
    suspend fun loadLivePlannerChats(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeCaptureChatOption> = withContext(Dispatchers.IO) {
        val origin = profile.origin ?: return@withContext emptyList()
        val cookie = sessionCookieHeaderFor(origin) ?: return@withContext emptyList()
        val base = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            return@withContext emptyList()
        }
        val req = HttpRequest(
            url = "$base${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/chats",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookie,
            ),
        )
        try {
            val resp = httpTransport.execute(req)
            if (resp.statusCode !in 200..299) return@withContext emptyList()
            val root = json.parseToJsonElement(resp.body.toString(Charsets.UTF_8))
            val arr = when (root) {
                is JsonArray -> root
                is JsonObject -> (root["chats"] as? JsonArray) ?: return@withContext emptyList()
                else -> return@withContext emptyList()
            }
            arr.take(15).mapNotNull { el ->
                val obj = el as? JsonObject ?: return@mapNotNull null
                val id = (obj["id"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                    ?: return@mapNotNull null
                val title = (obj["title"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                val wsName = (obj["workspaceName"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
                NativeCaptureChatOption(
                    id = id,
                    label = (title ?: wsName ?: "Pocket Agent Chat").take(80),
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Atomically enqueues [draft] into [OfflineCaptureQueueStore] and schedules WorkManager
     * with `NetworkType.CONNECTED` so background delivery succeeds even after app kill/reboot.
     */
    suspend fun enqueueAndSchedule(draft: CaptureDraft): EnqueueCaptureResult = withContext(Dispatchers.IO) {
        val result = store.enqueue(draft)
        if (result is EnqueueCaptureResult.Enqueued || result is EnqueueCaptureResult.Deduplicated) {
            metadataCache.rememberSelection(draft.profileId, draft.normalizedHostId, draft.normalizedVaultId)
            scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = true)
        }
        refreshCounts()
        result
    }

    /** Immediately flushes due captures for [profile] (safe alongside WorkManager via file lock). */
    suspend fun flushProfileNow(profile: ServerProfile): CaptureFlushReport = withContext(Dispatchers.IO) {
        _isFlushing.value = true
        try {
            val report = flusher.flush(profile)
            refreshCounts()
            if (report.remainingPending > 0 && !report.pausedForAuth) {
                val nextAt = store.nextRetryAtEpochMs(profile.id)
                val delayMs = if (nextAt != null) maxOf(15_000L, nextAt - System.currentTimeMillis()) else 15_000L
                scheduleBackgroundUpload(initialDelayMs = delayMs, replaceExisting = true)
            }
            report
        } finally {
            _isFlushing.value = false
        }
    }

    /** Flushes due captures across all configured servers (called by [CaptureUploadWorker]). */
    suspend fun flushAllConfiguredProfiles(): CaptureBatchFlushOutcome = withContext(Dispatchers.IO) {
        val profiles = serverStore.profiles
        var succeeded = 0
        var deduplicated = 0
        var pausedForAuth = false
        var pausedForOffline = false

        for (profile in profiles) {
            if (store.pendingCount(profile.id) == 0) continue
            val report = flusher.flush(profile)
            succeeded += report.succeeded
            deduplicated += report.deduplicated
            if (report.pausedForAuth) pausedForAuth = true
            if (report.pausedForOffline) pausedForOffline = true
        }

        store.pruneOrphanedAttachmentFiles()
        refreshCounts()

        val totalRemaining = store.pendingCount(profileId = null)
        val shouldRetry = totalRemaining > 0 && !pausedForAuth && (pausedForOffline || store.nextRetryAtEpochMs() != null)
        CaptureBatchFlushOutcome(
            totalSucceeded = succeeded,
            totalDeduplicated = deduplicated,
            totalRemainingPending = totalRemaining,
            pausedForAuth = pausedForAuth,
            shouldRetryLater = shouldRetry,
        )
    }

    /** Resets retryable/failed items for the active profile and flushes immediately. */
    fun retryActiveServerNow() {
        val profile = serverStore.activeProfile ?: return
        scope.launch {
            store.resetAllForImmediateRetry(profile.id)
            refreshCounts()
            scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = true)
            flushProfileNow(profile)
        }
    }

    /** Explicitly discards queued/failed captures scoped strictly to [profileId] (never other servers). */
    fun discardActiveServerCaptures(profileId: String) {
        scope.launch {
            store.removeAll(profileId = profileId, includeDetached = false)
            refreshCounts()
        }
    }

    /** Explicitly discards captures detached from deleted or URL-changed servers. */
    fun discardDetachedItems() {
        scope.launch {
            store.discardDetachedItems()
            refreshCounts()
        }
    }

    /** Loads Hub hosts live (updating backup-excluded cache) or falls back to cached labels when offline. */
    suspend fun loadHubHosts(profile: ServerProfile): List<CaptureHostOption> =
        loadHubHostsWithStatus(profile).first

    /** Loads Hub hosts returning `(hosts, fetchedLive)` so callers know whether the server responded live. */
    suspend fun loadHubHostsWithStatus(profile: ServerProfile): Pair<List<CaptureHostOption>, Boolean> =
        withContext(Dispatchers.IO) {
            if (profile.kind != ServerKind.HUB) return@withContext emptyList<CaptureHostOption>() to true
            val cached = metadataCache.get(profile.id).hosts
            val origin = profile.origin ?: return@withContext cached to false
            val cookie = sessionCookieHeaderFor(origin) ?: return@withContext cached to false
            val req = CaptureRequestBuilder.listHubHostsRequest(profile.urlString, cookie)
                ?: return@withContext cached to false
            try {
                val resp = httpTransport.execute(req)
                if (resp.statusCode in 200..299) {
                    val parsed = CaptureTargetMetadataParser.parseHubHosts(resp.body.toString(Charsets.UTF_8))
                    metadataCache.updateHosts(profile.id, parsed)
                    parsed to true
                } else {
                    cached to false
                }
            } catch (_: Exception) {
                cached to false
            }
        }

    /** Loads Notes vaults live (updating backup-excluded cache) or falls back to cached vaults when offline. */
    suspend fun loadVaults(profile: ServerProfile, hostId: String?): List<CaptureVaultOption> =
        loadVaultsWithStatus(profile, hostId).first

    /** Loads Notes vaults returning `(vaults, fetchedLive)` so callers know whether the server responded live. */
    suspend fun loadVaultsWithStatus(
        profile: ServerProfile,
        hostId: String?,
    ): Pair<List<CaptureVaultOption>, Boolean> = withContext(Dispatchers.IO) {
        val cached = metadataCache.get(profile.id).vaultsByHostKey[hostId.orEmpty()].orEmpty()
        val origin = profile.origin ?: return@withContext cached to false
        val cookie = sessionCookieHeaderFor(origin) ?: return@withContext cached to false
        val req = CaptureRequestBuilder.listVaultsRequest(profile.urlString, hostId, cookie)
            ?: return@withContext cached to false
        try {
            val resp = httpTransport.execute(req)
            if (resp.statusCode in 200..299) {
                val parsed = CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8))
                metadataCache.updateVaults(profile.id, hostId, parsed)
                parsed to true
            } else {
                cached to false
            }
        } catch (_: Exception) {
            cached to false
        }
    }

    fun onAuthenticated(authenticated: Boolean, profile: ServerProfile?) {
        val target = profile ?: serverStore.activeProfile
        if (authenticated && target != null) {
            target.origin?.let { cookieMirror.syncFromCookieManager(it) }
            scope.launch {
                // Warm non-secret vault/host targets for instant offline Share Sheet & Quick Capture.
                if (target.kind == ServerKind.HUB) {
                    val hosts = loadHubHosts(target)
                    val preferredHost = hosts.firstOrNull { it.online }?.hostId ?: hosts.firstOrNull()?.hostId
                    if (preferredHost != null) {
                        loadVaults(target, preferredHost)
                    }
                } else {
                    loadVaults(target, hostId = null)
                }
                if (store.pendingCount(target.id) > 0) {
                    scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = true)
                    flushProfileNow(target)
                }
            }
        } else if (!authenticated && target != null) {
            target.origin?.let { cookieMirror.clearOrigin(it) }
            scope.launch {
                metadataCache.clearProfile(target.id)
                refreshCounts()
            }
        }
    }

    fun onActiveProfileChanged(profile: ServerProfile?) {
        refreshCounts()
        if (profile != null) {
            scope.launch {
                if (store.pendingCount(profile.id) > 0) {
                    scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = false)
                }
            }
        }
    }

    fun onServerOriginChanged(previousProfile: ServerProfile) {
        previousProfile.origin?.let { prevOrigin ->
            val stillReferenced = serverStore.profiles.any {
                it.id != previousProfile.id && it.origin == prevOrigin
            }
            if (!stillReferenced) {
                cookieMirror.clearOrigin(prevOrigin)
            }
        }
        scope.launch {
            store.detachItemsFromServer(
                profileId = previousProfile.id,
                previousProfileName = previousProfile.name,
                previousOrigin = previousProfile.origin,
                reason = "Server URL changed from ${previousProfile.urlString}. Discard explicitly when no longer needed.",
            )
            metadataCache.clearProfile(previousProfile.id)
            refreshCounts()
        }
    }

    fun onServerDeleted(profile: ServerProfile) {
        profile.origin?.let { deletedOrigin ->
            val stillReferenced = serverStore.profiles.any {
                it.id != profile.id && it.origin == deletedOrigin
            }
            if (!stillReferenced) {
                cookieMirror.clearOrigin(deletedOrigin)
            }
        }
        scope.launch {
            store.detachItemsFromServer(
                profileId = profile.id,
                previousProfileName = profile.name,
                previousOrigin = profile.origin,
                reason = "Server \"${profile.name}\" was removed. Discard explicitly when no longer needed.",
            )
            metadataCache.clearProfile(profile.id)
            refreshCounts()
        }
    }

    fun onAppForeground() {
        scope.launch {
            store.pruneOrphanedAttachmentFiles()
            refreshCounts()
            val active = serverStore.activeProfile
            if (active != null && store.pendingCount(active.id) > 0) {
                scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = false)
            }
        }
    }

    fun scheduleBackgroundUpload(initialDelayMs: Long = 0L, replaceExisting: Boolean = false) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val builder = OneTimeWorkRequestBuilder<CaptureUploadWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
        if (initialDelayMs > 0L) {
            builder.setInitialDelay(initialDelayMs, TimeUnit.MILLISECONDS)
        }
        val policy = if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP
        try {
            WorkManager.getInstance(appContext).enqueueUniqueWork(
                UNIQUE_UPLOAD_WORK_NAME,
                policy,
                builder.build(),
            )
        } catch (_: Exception) {
        }
    }

    companion object {
        const val UNIQUE_UPLOAD_WORK_NAME = "pocketagent_offline_capture_upload"
    }
}
