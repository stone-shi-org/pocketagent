package com.shifamily.pocketagent.capture

import android.content.Context
import android.webkit.CookieManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.shifamily.pocketagent.core.CaptureDraft
import com.shifamily.pocketagent.core.CaptureFlushReport
import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureQueueFlusher
import com.shifamily.pocketagent.core.CaptureRequestBuilder
import com.shifamily.pocketagent.core.CaptureTargetMetadataParser
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.EnqueueCaptureResult
import com.shifamily.pocketagent.core.HttpCaptureTransport
import com.shifamily.pocketagent.core.OfflineCaptureQueueStore
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.ScopedCaptureQueueCounts
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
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
class CaptureQueueCoordinator(
    context: Context,
    private val serverStore: ServerStore,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    val store = OfflineCaptureQueueStore(
        queueDir = File(appContext.noBackupFilesDir, "capture-queue"),
    )
    val metadataCache = CaptureTargetMetadataCache(
        cacheFile = File(appContext.noBackupFilesDir, "capture-targets.json"),
    )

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

    fun refreshCounts() {
        _queueCounts.value = store.scopedCounts(serverStore.activeProfileId)
    }

    fun sessionCookieHeaderFor(origin: Origin): String? {
        val raw = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        return PushCookieFilter.extractSessionCookieHeader(raw)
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
        val report = flusher.flush(profile)
        refreshCounts()
        if (report.remainingPending > 0 && !report.pausedForAuth) {
            val nextAt = store.nextRetryAtEpochMs(profile.id)
            val delayMs = if (nextAt != null) maxOf(15_000L, nextAt - System.currentTimeMillis()) else 15_000L
            scheduleBackgroundUpload(initialDelayMs = delayMs, replaceExisting = true)
        }
        report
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

    /** Explicitly discards captures detached from deleted or URL-changed servers. */
    fun discardDetachedItems() {
        scope.launch {
            store.discardDetachedItems()
            refreshCounts()
        }
    }

    /** Loads Hub hosts live (updating backup-excluded cache) or falls back to cached labels when offline. */
    suspend fun loadHubHosts(profile: ServerProfile): List<CaptureHostOption> = withContext(Dispatchers.IO) {
        if (profile.kind != ServerKind.HUB) return@withContext emptyList()
        val cached = metadataCache.get(profile.id).hosts
        val origin = profile.origin ?: return@withContext cached
        val cookie = sessionCookieHeaderFor(origin) ?: return@withContext cached
        val req = CaptureRequestBuilder.listHubHostsRequest(profile.urlString, cookie) ?: return@withContext cached
        try {
            val resp = httpTransport.execute(req)
            if (resp.statusCode in 200..299) {
                val parsed = CaptureTargetMetadataParser.parseHubHosts(resp.body.toString(Charsets.UTF_8))
                metadataCache.updateHosts(profile.id, parsed)
                parsed
            } else {
                cached
            }
        } catch (_: Exception) {
            cached
        }
    }

    /** Loads Notes vaults live (updating backup-excluded cache) or falls back to cached vaults when offline. */
    suspend fun loadVaults(profile: ServerProfile, hostId: String?): List<CaptureVaultOption> =
        withContext(Dispatchers.IO) {
            val cached = metadataCache.get(profile.id).vaultsByHostKey[hostId.orEmpty()].orEmpty()
            val origin = profile.origin ?: return@withContext cached
            val cookie = sessionCookieHeaderFor(origin) ?: return@withContext cached
            val req = CaptureRequestBuilder.listVaultsRequest(profile.urlString, hostId, cookie)
                ?: return@withContext cached
            try {
                val resp = httpTransport.execute(req)
                if (resp.statusCode in 200..299) {
                    val parsed = CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8))
                    metadataCache.updateVaults(profile.id, hostId, parsed)
                    parsed
                } else {
                    cached
                }
            } catch (_: Exception) {
                cached
            }
        }

    fun onAuthenticated(authenticated: Boolean, profile: ServerProfile?) {
        val target = profile ?: serverStore.activeProfile
        if (authenticated && target != null) {
            scope.launch {
                // Warm non-secret vault/host targets for instant offline Share Sheet capture.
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
