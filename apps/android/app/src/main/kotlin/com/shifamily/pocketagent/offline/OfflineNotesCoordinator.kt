package com.shifamily.pocketagent.offline

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.shifamily.pocketagent.core.HttpStudyMasteryTransport
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.OfflineNoteSyncRequest
import com.shifamily.pocketagent.core.OfflineNotesCache
import com.shifamily.pocketagent.core.OfflineNotesCacheStats
import com.shifamily.pocketagent.core.OfflineNotesCipher
import com.shifamily.pocketagent.core.OfflineNotesLimits
import com.shifamily.pocketagent.core.OfflineNotesResyncReason
import com.shifamily.pocketagent.core.OfflineNotesToggleStore
import com.shifamily.pocketagent.core.OfflineStudySyncQueue
import com.shifamily.pocketagent.core.OfflineStudySyncStatus
import com.shifamily.pocketagent.core.QueuedMasteryUpdate
import com.shifamily.pocketagent.core.ServerLifecycleCleanupPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerProfileMutationKind
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.StudyMasteryTransport
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

data class OfflineNotesUiState(
    val isEnabled: Boolean = false,
    val cachedNotes: List<OfflineCachedNote> = emptyList(),
    val stats: OfflineNotesCacheStats = OfflineNotesCacheStats(),
    val pendingStudyUpdates: List<QueuedMasteryUpdate> = emptyList(),
    val detachedStudyUpdates: List<QueuedMasteryUpdate> = emptyList(),
    val isFlushingStudySync: Boolean = false,
    val lastStudySyncMessage: String? = null,
) {
    val pendingMasteryCount: Int
        get() = pendingStudyUpdates.count {
            it.status == OfflineStudySyncStatus.PENDING || it.status == OfflineStudySyncStatus.FAILED_RETRYABLE
        }

    val conflictMasteryCount: Int
        get() = pendingStudyUpdates.count { it.status == OfflineStudySyncStatus.CONFLICT }
}

data class StudyBatchFlushOutcome(
    val totalSucceeded: Int,
    val totalConflicts: Int,
    val totalRemainingPending: Int,
    val pausedForAuth: Boolean,
    val shouldRetryLater: Boolean,
)

private class SharedPrefsOfflineNotesToggleStore(context: Context) : OfflineNotesToggleStore {
    private val prefs = context.applicationContext.getSharedPreferences(
        OfflineNotesLimits.PREFS_NAME,
        Context.MODE_PRIVATE,
    )

    override var isEnabled: Boolean
        // Strictly OFF by default until the user explicitly enables it in ServerSwitcherSheet.
        get() = prefs.getBoolean(OfflineNotesLimits.ENABLED_PREF_KEY, false)
        set(value) {
            prefs.edit().putBoolean(OfflineNotesLimits.ENABLED_PREF_KEY, value).apply()
        }
}

/**
 * Process-scoped coordinator managing the opt-in encrypted Offline Notes & Knowledge Studio
 * cache, mastery sync queue (`OfflineStudySyncQueue` + WorkManager), App Lock gating, and
 * immediate wipe on logout, server deletion, origin edit, or toggle-off (`PA-379`).
 *
 * All encrypted files live under `context.noBackupFilesDir/offline-notes/` and are excluded
 * from Android Auto Backup and device transfer.
 */
class OfflineNotesCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val cookieMirror: EncryptedSessionCookieMirror = EncryptedSessionCookieMirror(context),
    cipher: OfflineNotesCipher = TinkOfflineNotesCipher(context),
    rootDirectory: File = File(context.applicationContext.noBackupFilesDir, OfflineNotesLimits.CACHE_DIRECTORY_NAME),
    toggleStore: OfflineNotesToggleStore = SharedPrefsOfflineNotesToggleStore(context),
    private val transportOverride: StudyMasteryTransport? = null,
    private val scheduleWork: Boolean = true,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()

    val cache = OfflineNotesCache(
        rootDirectory = rootDirectory,
        cipher = cipher,
        toggleStore = toggleStore,
    )
    val studyQueue = OfflineStudySyncQueue(
        rootDirectory = rootDirectory,
        cipher = cipher,
    )

    private val defaultTransport: StudyMasteryTransport = HttpStudyMasteryTransport(
        transport = OkHttpSameOriginTransport(),
        cookieHeaderProvider = { origin ->
            cookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
    )

    private var activeServerId: String? = serverStore.activeProfileId?.lowercase()
    @Volatile
    private var isLockedFlag: Boolean = false
    private val loggedOutServerIds = LinkedHashSet<String>()

    private val _uiState = MutableStateFlow(
        OfflineNotesUiState(
            isEnabled = cache.isEnabled,
            detachedStudyUpdates = studyQueue.detachedItems(),
        ),
    )
    val uiState: StateFlow<OfflineNotesUiState> = _uiState.asStateFlow()

    private val _resyncEvents = MutableSharedFlow<OfflineNotesResyncReason>(extraBufferCapacity = 8)
    val resyncEvents: SharedFlow<OfflineNotesResyncReason> = _resyncEvents.asSharedFlow()

    val isEnabled: Boolean
        get() = cache.isEnabled

    init {
        refreshForProfile(serverStore.activeProfile, isLocked = false)
    }

    fun hasCachedNotes(profile: ServerProfile?, isLocked: Boolean): Boolean {
        if (isLocked || isLockedFlag || !cache.isEnabled || profile == null) return false
        val key = profile.id.lowercase()
        val isLoggedOut = synchronized(stateLock) { key in loggedOutServerIds }
        if (isLoggedOut) return false
        return cache.stats(key).noteCount > 0
    }

    /**
     * Refreshes UI state for [profile]. Whenever [isLocked] is true, exposes empty notes,
     * stats, and updates so nothing cached is ever readable while App Lock is active.
     */
    fun refreshForProfile(profile: ServerProfile?, isLocked: Boolean = isLockedFlag) {
        val serverId = profile?.id?.lowercase()
        val enabled = cache.isEnabled
        val isLoggedOut = synchronized(stateLock) {
            activeServerId = serverId
            isLockedFlag = isLocked
            serverId != null && serverId in loggedOutServerIds
        }

        if (isLocked) {
            _uiState.value = _uiState.value.copy(
                isEnabled = enabled,
                cachedNotes = emptyList(),
                stats = OfflineNotesCacheStats(),
                pendingStudyUpdates = emptyList(),
                detachedStudyUpdates = emptyList(),
            )
            return
        }

        val detached = studyQueue.detachedItems()
        if (!enabled || serverId == null || isLoggedOut) {
            _uiState.value = _uiState.value.copy(
                isEnabled = enabled,
                cachedNotes = emptyList(),
                stats = OfflineNotesCacheStats(),
                pendingStudyUpdates = emptyList(),
                detachedStudyUpdates = detached,
            )
            return
        }

        _uiState.value = _uiState.value.copy(
            isEnabled = true,
            cachedNotes = cache.notes(serverId),
            stats = cache.stats(serverId),
            pendingStudyUpdates = studyQueue.allItems(serverId),
            detachedStudyUpdates = detached,
        )
    }

    /**
     * Toggles the opt-in "Cache Recent Notes Offline" setting.
     *
     * - Turning OFF immediately wipes all cached notes and active-server queued study updates
     *   from disk while preserving any detached study updates belonging to removed/URL-changed
     *   servers until explicit user discard.
     * - Turning ON while unlocked triggers `pocketagent:native-offline-notes-resync`.
     */
    fun setEnabled(
        enabled: Boolean,
        activeProfile: ServerProfile?,
        isLocked: Boolean,
    ) {
        if (isLocked) return
        cache.setEnabled(enabled)
        if (!enabled) {
            studyQueue.wipeAll(includeDetached = false)
            _uiState.value = OfflineNotesUiState(
                isEnabled = false,
                detachedStudyUpdates = studyQueue.detachedItems(),
            )
            return
        }
        refreshForProfile(activeProfile, isLocked = false)
        _resyncEvents.tryEmit(OfflineNotesResyncReason.ENABLED)
    }

    fun setLocked(locked: Boolean, activeProfile: ServerProfile?) {
        val wasLocked = synchronized(stateLock) {
            val prev = isLockedFlag
            isLockedFlag = locked
            prev
        }
        refreshForProfile(activeProfile, isLocked = locked)
        if (!locked && wasLocked && cache.isEnabled) {
            _resyncEvents.tryEmit(OfflineNotesResyncReason.UNLOCKED)
            if (activeProfile != null && studyQueue.pendingCount(activeProfile.id) > 0) {
                scope.launch { flushActiveProfileNow(activeProfile, isLocked = false) }
            }
        }
    }

    /**
     * Handles an incoming validated `syncOfflineNote` bridge message.
     * Strictly ignored when the opt-in toggle is OFF, App Lock is active, or signed out.
     */
    fun receiveOfflineNote(
        request: OfflineNoteSyncRequest,
        profile: ServerProfile?,
        isLocked: Boolean,
    ) {
        if (!cache.isEnabled || isLocked || isLockedFlag || profile == null) return
        val serverId = profile.id.lowercase()
        val isLoggedOut = synchronized(stateLock) { serverId in loggedOutServerIds }
        if (isLoggedOut) return
        cache.upsert(request, serverId = serverId)
        val shouldRefresh = synchronized(stateLock) { activeServerId == null || activeServerId == serverId }
        if (shouldRefresh) {
            refreshForProfile(profile, isLocked = false)
        }
    }

    fun markNoteRead(note: OfflineCachedNote, profile: ServerProfile?, isLocked: Boolean) {
        if (!cache.isEnabled || isLocked || profile == null) return
        cache.touch(noteId = note.id, serverId = profile.id.lowercase())
        refreshForProfile(profile, isLocked = false)
    }

    fun handleLogin(profile: ServerProfile?, isLocked: Boolean) {
        if (profile == null) return
        synchronized(stateLock) {
            loggedOutServerIds.remove(profile.id.lowercase())
        }
        refreshForProfile(profile, isLocked = isLocked)
        if (!isLocked && cache.isEnabled && studyQueue.pendingCount(profile.id) > 0) {
            scheduleBackgroundStudySync(replaceExisting = true)
            scope.launch { flushActiveProfileNow(profile, isLocked = false) }
        }
    }

    /** Immediately wipes cached notes and active-session study updates for a logged-out server. */
    fun handleLogout(profile: ServerProfile?) {
        if (profile == null) return
        val serverId = profile.id.lowercase()
        synchronized(stateLock) {
            loggedOutServerIds.add(serverId)
        }
        cache.wipeServer(serverId)
        studyQueue.wipeServer(serverId, includeDetached = false)
        val isActive = synchronized(stateLock) { activeServerId == serverId }
        if (isActive) {
            _uiState.value = _uiState.value.copy(
                cachedNotes = emptyList(),
                stats = OfflineNotesCacheStats(),
                pendingStudyUpdates = emptyList(),
                detachedStudyUpdates = if (isLockedFlag) emptyList() else studyQueue.detachedItems(),
                lastStudySyncMessage = null,
            )
        }
    }

    /**
     * Immediately wipes encrypted cached notes when a server is deleted, while detaching
     * unsent study updates so they never flush to another server and require explicit discard.
     */
    fun handleServerDeleted(profile: ServerProfile) {
        val serverId = profile.id.lowercase()
        synchronized(stateLock) {
            loggedOutServerIds.remove(serverId)
        }
        cache.wipeServer(serverId)
        val reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile = profile,
            mutation = ServerProfileMutationKind.DELETED,
        )
        studyQueue.detachItemsFromServer(
            serverId = serverId,
            previousProfileName = profile.name,
            previousOrigin = profile.origin,
            reason = reason,
        )
        refreshForProfile(serverStore.activeProfile, isLocked = isLockedFlag)
    }

    /** Immediately wipes cached notes and detaches unsent study updates when a server's origin changes. */
    fun handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        if (ServerLifecycleCleanupPolicy.classifyEdit(previous, updated) != ServerProfileMutationKind.ORIGIN_CHANGED) {
            return
        }
        val serverId = previous.id.lowercase()
        synchronized(stateLock) {
            loggedOutServerIds.remove(serverId)
        }
        cache.wipeServer(serverId)
        val reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile = previous,
            mutation = ServerProfileMutationKind.ORIGIN_CHANGED,
        )
        studyQueue.detachItemsFromServer(
            serverId = serverId,
            previousProfileName = previous.name,
            previousOrigin = previous.origin,
            reason = reason,
        )
        refreshForProfile(serverStore.activeProfile, isLocked = isLockedFlag)
    }

    fun discardDetachedStudyUpdates() {
        studyQueue.discardDetachedItems()
        refreshForProfile(serverStore.activeProfile, isLocked = isLockedFlag)
    }

    fun clearCachedNotes(profile: ServerProfile?) {
        if (profile == null) return
        cache.wipeServer(profile.id.lowercase())
        refreshForProfile(profile, isLocked = isLockedFlag)
    }

    /**
     * Enqueues a Knowledge Studio mastery/review update into [OfflineStudySyncQueue],
     * optimistically updates cached metadata for instant offline UI feedback, and schedules
     * WorkManager (`NetworkType.CONNECTED`) so updates flush automatically upon reconnect.
     */
    fun queueMasteryUpdate(
        note: OfflineCachedNote,
        profile: ServerProfile,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        isLocked: Boolean,
    ): QueuedMasteryUpdate? {
        if (!cache.isEnabled || isLocked) return null
        val serverId = profile.id.lowercase()
        val freshestBaseVersion = cache.cachedVersion(
            serverId = serverId,
            hostId = note.hostId,
            vaultId = note.vaultId,
            path = note.path,
        ) ?: note.version
        val queued = studyQueue.enqueue(
            serverId = serverId,
            hostId = note.hostId,
            vaultId = note.vaultId,
            path = note.path,
            noteTitle = note.title,
            mastery = mastery,
            lastReviewed = lastReviewed,
            nextReview = nextReview,
            baseVersion = freshestBaseVersion,
            originSerialized = profile.origin?.serialized,
            serverLabel = profile.name,
        ) ?: return null

        cache.updateLessonMetadata(
            serverId = serverId,
            hostId = note.hostId,
            vaultId = note.vaultId,
            path = note.path,
            mastery = mastery,
            lastReviewed = lastReviewed,
            nextReview = nextReview,
        )
        refreshForProfile(profile, isLocked = false)
        scheduleBackgroundStudySync(replaceExisting = true)
        return queued
    }

    fun resolveConflictApplyMine(id: String, profile: ServerProfile, isLocked: Boolean) {
        if (isLocked) return
        studyQueue.resolveConflictApplyMine(id)
        refreshForProfile(profile, isLocked = false)
        scheduleBackgroundStudySync(replaceExisting = true)
        scope.launch {
            flushActiveProfileNow(profile, isLocked = false)
        }
    }

    fun discardStudyUpdate(id: String, profile: ServerProfile) {
        studyQueue.remove(id)
        refreshForProfile(profile, isLocked = isLockedFlag)
    }

    suspend fun flushActiveProfileNow(
        profile: ServerProfile?,
        isLocked: Boolean,
    ) = withContext(Dispatchers.IO) {
        if (!cache.isEnabled || isLocked || isLockedFlag || profile == null) {
            refreshForProfile(profile, isLocked = isLocked || isLockedFlag)
            return@withContext
        }
        val serverId = profile.id.lowercase()
        val isLoggedOut = synchronized(stateLock) { serverId in loggedOutServerIds }
        if (isLoggedOut) return@withContext
        if (studyQueue.pendingCount(serverId) == 0) {
            refreshForProfile(profile, isLocked = false)
            return@withContext
        }

        _uiState.value = _uiState.value.copy(isFlushingStudySync = true)
        try {
            val report = studyQueue.flush(
                profile = profile,
                transport = transportOverride ?: defaultTransport,
                cache = cache,
            )
            val message = when {
                report.pausedForAuth ->
                    "Sign in to sync ${report.remainingPending} study update(s)."

                report.conflicts > 0 ->
                    "${report.conflicts} mastery update${if (report.conflicts == 1) "" else "s"} conflicted with a newer note version."

                report.succeeded > 0 && report.remainingPending == 0 ->
                    "Synced ${report.succeeded} study update${if (report.succeeded == 1) "" else "s"}."

                report.succeeded > 0 && report.remainingPending > 0 ->
                    "Synced ${report.succeeded} study update${if (report.succeeded == 1) "" else "s"}; ${report.remainingPending} newer edit${if (report.remainingPending == 1) "" else "s"} pending."

                report.pausedForOffline ->
                    "Offline — ${report.remainingPending} study update(s) queued."

                report.permanentFailures > 0 ->
                    "${report.permanentFailures} study update(s) could not be synced."

                else -> _uiState.value.lastStudySyncMessage
            }
            _uiState.value = _uiState.value.copy(lastStudySyncMessage = message)
            if (report.remainingPending > 0 && !report.pausedForAuth) {
                scheduleBackgroundStudySync(initialDelayMs = 15_000L, replaceExisting = true)
            }
        } finally {
            _uiState.value = _uiState.value.copy(isFlushingStudySync = false)
            refreshForProfile(profile, isLocked = isLockedFlag)
        }
    }

    suspend fun flushAllConfiguredProfiles(isLocked: Boolean): StudyBatchFlushOutcome = withContext(Dispatchers.IO) {
        if (!cache.isEnabled || isLocked || isLockedFlag) {
            return@withContext StudyBatchFlushOutcome(0, 0, studyQueue.pendingCount(), false, false)
        }
        val profiles = serverStore.profiles
        var succeeded = 0
        var conflicts = 0
        var pausedForAuth = false
        var pausedForOffline = false

        for (profile in profiles) {
            val key = profile.id.lowercase()
            val isLoggedOut = synchronized(stateLock) { key in loggedOutServerIds }
            if (isLoggedOut || studyQueue.pendingCount(key) == 0) continue
            val report = studyQueue.flush(
                profile = profile,
                transport = transportOverride ?: defaultTransport,
                cache = cache,
            )
            succeeded += report.succeeded
            conflicts += report.conflicts
            if (report.pausedForAuth) pausedForAuth = true
            if (report.pausedForOffline) pausedForOffline = true
        }

        refreshForProfile(serverStore.activeProfile, isLocked = isLockedFlag)
        val remaining = studyQueue.pendingCount()
        val shouldRetry = remaining > 0 && !pausedForAuth && pausedForOffline
        StudyBatchFlushOutcome(
            totalSucceeded = succeeded,
            totalConflicts = conflicts,
            totalRemainingPending = remaining,
            pausedForAuth = pausedForAuth,
            shouldRetryLater = shouldRetry,
        )
    }

    fun onAppForeground(isLocked: Boolean) {
        val active = serverStore.activeProfile
        refreshForProfile(active, isLocked = isLocked)
        if (!isLocked && cache.isEnabled && active != null && studyQueue.pendingCount(active.id) > 0) {
            scheduleBackgroundStudySync(replaceExisting = false)
            scope.launch { flushActiveProfileNow(active, isLocked = false) }
        }
    }

    fun scheduleBackgroundStudySync(initialDelayMs: Long = 0L, replaceExisting: Boolean = false) {
        if (!scheduleWork) return
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val builder = OneTimeWorkRequestBuilder<OfflineStudySyncWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
        if (initialDelayMs > 0L) {
            builder.setInitialDelay(initialDelayMs, TimeUnit.MILLISECONDS)
        }
        val policy = if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP
        try {
            WorkManager.getInstance(appContext).enqueueUniqueWork(
                UNIQUE_STUDY_SYNC_WORK_NAME,
                policy,
                builder.build(),
            )
        } catch (_: Exception) {
        }
    }

    companion object {
        const val UNIQUE_STUDY_SYNC_WORK_NAME = "pocketagent_offline_study_mastery_sync"
    }
}
