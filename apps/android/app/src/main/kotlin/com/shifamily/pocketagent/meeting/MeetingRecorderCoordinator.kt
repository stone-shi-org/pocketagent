package com.shifamily.pocketagent.meeting

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.UserManager
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.MeetingAudioTranscoder
import com.shifamily.pocketagent.core.MeetingNotesDestination
import com.shifamily.pocketagent.core.MeetingRecorderError
import com.shifamily.pocketagent.core.MeetingRecorderLimits
import com.shifamily.pocketagent.core.MeetingRecorderStore
import com.shifamily.pocketagent.core.MeetingRecorderUploader
import com.shifamily.pocketagent.core.MeetingRecordingSession
import com.shifamily.pocketagent.core.MeetingRecordingState
import com.shifamily.pocketagent.core.MeetingStagingCipher
import com.shifamily.pocketagent.core.MeetingTranscriptStitcher
import com.shifamily.pocketagent.core.ProtectedDataAvailabilityChecker
import com.shifamily.pocketagent.core.ServerLifecycleCleanupPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerProfileMutationKind
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.max

data class MeetingUploadProgress(
    val completed: Int,
    val total: Int,
)

data class MeetingRecorderUiState(
    val sessions: List<MeetingRecordingSession> = emptyList(),
    val isRecording: Boolean = false,
    val isPaused: Boolean = false,
    val isPausedByInterruption: Boolean = false,
    val isPausedByFocusLoss: Boolean = false,
    val elapsedTotalSeconds: Double = 0.0,
    val elapsedChunkSeconds: Double = 0.0,
    val activeChunkIndex: Int = 0,
    val normalizedLevel: Double = 0.0,
    val meterSamples: List<Double> = List(METER_BAR_COUNT) { MIN_BAR_LEVEL },
    val uploadingSessionIds: Set<String> = emptySet(),
    val uploadProgressBySession: Map<String, MeetingUploadProgress> = emptyMap(),
    val lastStatusMessage: String? = null,
    val lastErrorMessage: String? = null,
) {
    val activeSession: MeetingRecordingSession?
        get() = sessions.firstOrNull { it.state.isActiveSession }

    val activeRecordingState: MeetingRecordingState
        get() = when {
            isRecording -> MeetingRecordingState.RECORDING
            isPausedByFocusLoss -> MeetingRecordingState.PAUSED_FOCUS_LOSS
            isPausedByInterruption -> MeetingRecordingState.PAUSED_INTERRUPTION
            isPaused -> MeetingRecordingState.PAUSED_USER
            else -> MeetingRecordingState.PENDING_UPLOAD
        }

    val formattedElapsedTotal: String
        get() = MeetingTranscriptStitcher.formatTimestamp(elapsedTotalSeconds)

    fun pendingSessionsFor(profileId: String?): List<MeetingRecordingSession> {
        if (profileId == null) return emptyList()
        return sessions.filter {
            it.profileId == profileId && !it.isDetachedFromServer && !it.state.isActiveSession
        }
    }

    fun detachedSessions(): List<MeetingRecordingSession> =
        sessions.filter { it.isDetachedFromServer && !it.state.isActiveSession }

    fun pendingUploadCountFor(profileId: String?): Int {
        if (profileId == null) return 0
        return sessions.count {
            it.profileId == profileId &&
                !it.isDetachedFromServer &&
                (it.state == MeetingRecordingState.PENDING_UPLOAD || it.state == MeetingRecordingState.FAILED)
        }
    }

    companion object {
        const val METER_BAR_COUNT: Int = 28
        const val MIN_BAR_LEVEL: Double = 0.08
    }
}

data class MeetingWorkUploadOutcome(
    val uploadedCount: Int = 0,
    val shouldRetryLater: Boolean = false,
)

/**
 * Process-scoped coordinator owning crash-safe [MeetingRecorderStore], [MeetingRecorderService]
 * lifecycle commands, WorkManager sequential [MeetingUploadWorker] scheduling, audio export
 * temp staging, and server/App Lock lifecycle hooks (`PA-389`).
 */
class MeetingRecorderCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val cookieMirror: EncryptedSessionCookieMirror,
    private val captureQueueCoordinator: CaptureQueueCoordinator,
    cipher: MeetingStagingCipher = TinkMeetingStagingCipher(context),
    stagingDirectory: File = File(
        context.applicationContext.noBackupFilesDir,
        MeetingRecorderLimits.STAGING_DIRECTORY_NAME,
    ),
    transcoderOverride: MeetingAudioTranscoder? = null,
    private val scheduleWork: Boolean = true,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val uploadMutex = Mutex()
    private val exportTempDir = File(appContext.cacheDir, EXPORT_TMP_DIR)

    private val protectedDataChecker = ProtectedDataAvailabilityChecker {
        val um = appContext.getSystemService(Context.USER_SERVICE) as? UserManager
        um?.isUserUnlocked != false
    }

    val store: MeetingRecorderStore = MeetingRecorderStore(
        stagingDirectory = stagingDirectory,
        cipher = cipher,
        protectedDataChecker = protectedDataChecker,
    )

    private val defaultTranscoder = MediaCodecMeetingAudioTranscoder(
        context = appContext,
        storeProvider = { store },
    )

    private val transcoder: MeetingAudioTranscoder = transcoderOverride ?: defaultTranscoder

    private val _uiState = MutableStateFlow(MeetingRecorderUiState(sessions = store.allSessions()))
    val uiState: StateFlow<MeetingRecorderUiState> = _uiState.asStateFlow()

    val hasActiveRecording: Boolean
        get() = _uiState.value.isRecording || _uiState.value.isPaused

    init {
        cleanupTransientDirs()
        val active = store.activeSession()
        if (active == null && store.allSessions().any { it.canUpload }) {
            scheduleBackgroundUpload(initialDelayMs = 2_000L, replaceExisting = false)
        }
    }

    fun refreshFromStore() {
        if (protectedDataChecker.isProtectedDataAvailable()) {
            store.reloadIfManifestDeferred()
        }
        val latest = store.allSessions()
        _uiState.update { it.copy(sessions = latest) }
    }

    fun cleanupTransientDirs() {
        defaultTranscoder.cleanupStaleTempFiles()
        try {
            exportTempDir.deleteRecursively()
        } catch (_: Exception) {
        }
    }

    // ---- ForegroundService Commands ----

    fun startRecording(
        profile: ServerProfile?,
        hostId: String?,
        vaultId: String?,
        vaultName: String?,
        title: String,
        destination: MeetingNotesDestination,
        triggerFollowUpAgent: Boolean,
        followUpWorkspaceId: String?,
        followUpPrompt: String = MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT,
    ) {
        val isLocked = appLockManager.isLocked
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = isLocked)) {
            reportError(MeetingRecorderError.AppLocked.userMessage)
            return
        }
        if (profile == null) {
            reportError(MeetingRecorderError.NotConfigured.userMessage)
            return
        }
        if (_uiState.value.isRecording || _uiState.value.isPaused) return

        val intent = Intent(appContext, MeetingRecorderService::class.java).apply {
            action = MeetingRecorderService.ACTION_START
            putExtra(MeetingRecorderService.EXTRA_PROFILE_ID, profile.id)
            hostId?.let { putExtra(MeetingRecorderService.EXTRA_HOST_ID, it) }
            vaultId?.let { putExtra(MeetingRecorderService.EXTRA_VAULT_ID, it) }
            vaultName?.let { putExtra(MeetingRecorderService.EXTRA_VAULT_NAME, it) }
            putExtra(MeetingRecorderService.EXTRA_TITLE, title)
            putExtra(MeetingRecorderService.EXTRA_DESTINATION, destination.wireValue)
            putExtra(MeetingRecorderService.EXTRA_TRIGGER_FOLLOW_UP, triggerFollowUpAgent)
            followUpWorkspaceId?.let { putExtra(MeetingRecorderService.EXTRA_FOLLOW_UP_WORKSPACE_ID, it) }
            putExtra(MeetingRecorderService.EXTRA_FOLLOW_UP_PROMPT, followUpPrompt)
        }
        try {
            ContextCompat.startForegroundService(appContext, intent)
        } catch (err: Exception) {
            reportError(err.message ?: "Could not start meeting recording service.")
        }
    }

    fun pauseRecording() {
        if (!_uiState.value.isRecording) return
        sendServiceAction(MeetingRecorderService.ACTION_PAUSE)
    }

    fun resumeRecording() {
        if (!_uiState.value.isPaused) return
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = appLockManager.isLocked)) {
            reportError(MeetingRecorderError.AppLocked.userMessage)
            return
        }
        sendServiceAction(MeetingRecorderService.ACTION_RESUME)
    }

    fun stopRecording(autoUpload: Boolean = true) {
        if (!_uiState.value.isRecording && !_uiState.value.isPaused) return
        val intent = Intent(appContext, MeetingRecorderService::class.java).apply {
            action = MeetingRecorderService.ACTION_STOP
            putExtra(MeetingRecorderService.EXTRA_AUTO_UPLOAD, autoUpload)
        }
        try {
            appContext.startService(intent)
        } catch (_: Exception) {
        }
    }

    fun discardActiveRecording() {
        if (!_uiState.value.isRecording && !_uiState.value.isPaused) return
        sendServiceAction(MeetingRecorderService.ACTION_DISCARD)
    }

    private fun sendServiceAction(action: String) {
        try {
            appContext.startService(Intent(appContext, MeetingRecorderService::class.java).setAction(action))
        } catch (_: Exception) {
        }
    }

    // ---- Service Callbacks ----

    internal fun onRecordingStateUpdated(
        isRecording: Boolean,
        isPaused: Boolean,
        isPausedByInterruption: Boolean,
        isPausedByFocusLoss: Boolean = false,
        elapsedTotalSeconds: Double,
        elapsedChunkSeconds: Double,
        activeChunkIndex: Int,
        normalizedLevel: Double,
        statusMessage: String?,
        errorMessage: String?,
    ) {
        val latest = store.allSessions()
        _uiState.update { prev ->
            prev.copy(
                sessions = latest,
                isRecording = isRecording,
                isPaused = isPaused,
                isPausedByInterruption = isPausedByInterruption,
                isPausedByFocusLoss = isPausedByFocusLoss,
                elapsedTotalSeconds = elapsedTotalSeconds,
                elapsedChunkSeconds = elapsedChunkSeconds,
                activeChunkIndex = activeChunkIndex,
                normalizedLevel = normalizedLevel,
                meterSamples = if (isRecording) prev.meterSamples else List(MeetingRecorderUiState.METER_BAR_COUNT) {
                    MeetingRecorderUiState.MIN_BAR_LEVEL
                },
                lastStatusMessage = statusMessage ?: prev.lastStatusMessage,
                lastErrorMessage = errorMessage,
            )
        }
    }

    internal fun onMeterTick(
        elapsedTotalSeconds: Double,
        elapsedChunkSeconds: Double,
        activeChunkIndex: Int,
        normalizedLevel: Double,
    ) {
        _uiState.update { prev ->
            val nextSamples = prev.meterSamples.drop(1) + max(MeetingRecorderUiState.MIN_BAR_LEVEL, normalizedLevel)
            prev.copy(
                elapsedTotalSeconds = elapsedTotalSeconds,
                elapsedChunkSeconds = elapsedChunkSeconds,
                activeChunkIndex = activeChunkIndex,
                normalizedLevel = normalizedLevel,
                meterSamples = nextSamples,
            )
        }
    }

    internal fun onRecordingStopped(
        finalized: MeetingRecordingSession?,
        autoUpload: Boolean,
        capNotice: String? = null,
    ) {
        val latest = store.allSessions()
        val statusMsg = when {
            finalized == null -> "Recording was empty and was discarded."
            capNotice != null -> capNotice
            finalized.detachedFromServerReason != null -> finalized.detachedFromServerReason
            else -> "Saved ${finalized.chunks.size} segment${if (finalized.chunks.size == 1) "" else "s"} for transcription."
        }
        _uiState.update { prev ->
            prev.copy(
                sessions = latest,
                isRecording = false,
                isPaused = false,
                isPausedByInterruption = false,
                isPausedByFocusLoss = false,
                elapsedTotalSeconds = 0.0,
                elapsedChunkSeconds = 0.0,
                activeChunkIndex = 0,
                normalizedLevel = 0.0,
                meterSamples = List(MeetingRecorderUiState.METER_BAR_COUNT) { MeetingRecorderUiState.MIN_BAR_LEVEL },
                lastStatusMessage = statusMsg,
                lastErrorMessage = null,
            )
        }

        if (finalized != null && !finalized.isDetachedFromServer) {
            scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = true)
            if (autoUpload &&
                AppLockPolicy.allowsMeetingRecordingUpload(isLocked = appLockManager.isLocked) &&
                protectedDataChecker.isProtectedDataAvailable()
            ) {
                val activeProfile = serverStore.activeProfile
                if (activeProfile != null && activeProfile.id == finalized.profileId) {
                    scope.launch { uploadSessionNow(finalized.id, activeProfile) }
                }
            }
        }
    }

    internal fun onRecordingDiscarded() {
        val latest = store.allSessions()
        _uiState.update { prev ->
            prev.copy(
                sessions = latest,
                isRecording = false,
                isPaused = false,
                isPausedByInterruption = false,
                isPausedByFocusLoss = false,
                elapsedTotalSeconds = 0.0,
                elapsedChunkSeconds = 0.0,
                activeChunkIndex = 0,
                normalizedLevel = 0.0,
                meterSamples = List(MeetingRecorderUiState.METER_BAR_COUNT) { MeetingRecorderUiState.MIN_BAR_LEVEL },
                lastStatusMessage = "Recording discarded and local audio deleted.",
                lastErrorMessage = null,
            )
        }
    }

    internal fun onServiceDestroyed() {
        val latest = store.allSessions()
        _uiState.update { prev ->
            prev.copy(
                sessions = latest,
                isRecording = false,
                isPaused = false,
                isPausedByInterruption = false,
                isPausedByFocusLoss = false,
                normalizedLevel = 0.0,
            )
        }
    }

    internal fun reportError(message: String) {
        _uiState.update { it.copy(lastErrorMessage = message) }
    }

    // ---- Upload, Retry, Export & Discard ----

    fun scheduleBackgroundUpload(initialDelayMs: Long = 0L, replaceExisting: Boolean = false) {
        if (!scheduleWork) return
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<MeetingUploadWorker>()
                .setConstraints(constraints)
                .setInitialDelay(max(0L, initialDelayMs), TimeUnit.MILLISECONDS)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30L, TimeUnit.SECONDS)
                .addTag(WORK_TAG)
                .build()
            WorkManager.getInstance(appContext).enqueueUniqueWork(
                UNIQUE_WORK_NAME,
                if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
                req,
            )
        } catch (_: Exception) {
        }
    }

    suspend fun uploadSessionNow(
        sessionId: String,
        profile: ServerProfile? = serverStore.activeProfile,
        scheduleRetryOnFailure: Boolean = true,
    ) = withContext(Dispatchers.IO) {
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = appLockManager.isLocked)) {
            reportError(MeetingRecorderError.AppLocked.userMessage)
            return@withContext
        }
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            _uiState.update {
                it.copy(
                    lastStatusMessage = "Device is locked — pending recordings will upload automatically after unlock.",
                    lastErrorMessage = null,
                )
            }
            return@withContext
        }
        uploadMutex.withLock {
            _uiState.update {
                it.copy(
                    uploadingSessionIds = it.uploadingSessionIds + sessionId,
                    lastErrorMessage = null,
                )
            }
            try {
                val uploader = createUploader()
                val result = uploader.upload(
                    sessionId = sessionId,
                    profile = profile,
                    onProgress = { completed, total ->
                        _uiState.update { prev ->
                            prev.copy(
                                uploadProgressBySession = prev.uploadProgressBySession +
                                    (sessionId to MeetingUploadProgress(completed, total)),
                            )
                        }
                    },
                )
                val partNote = if (result.savedPartCount > 1) " (${result.savedPartCount} parts)" else ""
                val skippedNote = if (result.unrecoverableChunkCount > 0) {
                    " (${result.unrecoverableChunkCount} unrecoverable segment${if (result.unrecoverableChunkCount == 1) "" else "s"} skipped)"
                } else {
                    ""
                }
                val msg = if (result.followUpSent) {
                    "Saved transcript$partNote to ${result.savedNotePath}$skippedNote and prompted Pocket Agent."
                } else {
                    "Saved transcript$partNote to ${result.savedNotePath}$skippedNote and deleted local audio."
                }
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastStatusMessage = msg,
                        lastErrorMessage = null,
                    )
                }
            } catch (_: MeetingRecorderError.AppLocked) {
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastStatusMessage = "Upload paused while PocketAgent is locked — segments remain pending.",
                        lastErrorMessage = null,
                    )
                }
            } catch (_: MeetingRecorderError.ProtectedDataUnavailable) {
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastStatusMessage = "Device is locked — pending recordings will upload automatically after unlock.",
                        lastErrorMessage = null,
                    )
                }
            } catch (_: MeetingRecorderError.FileAccessUnavailable) {
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastStatusMessage = "Audio temporarily inaccessible — will retry automatically.",
                        lastErrorMessage = null,
                    )
                }
            } catch (err: MeetingRecorderError) {
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastErrorMessage = err.userMessage,
                    )
                }
            } catch (err: Exception) {
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        lastErrorMessage = err.message ?: "Meeting upload failed.",
                    )
                }
            } finally {
                val stillPendingRetry = scheduleRetryOnFailure && store.session(sessionId)?.canUpload == true
                if (stillPendingRetry) {
                    scheduleBackgroundUpload(initialDelayMs = DIRECT_FAILURE_RETRY_DELAY_MS, replaceExisting = false)
                }
                _uiState.update { prev ->
                    prev.copy(
                        sessions = store.allSessions(),
                        uploadingSessionIds = prev.uploadingSessionIds - sessionId,
                        uploadProgressBySession = prev.uploadProgressBySession - sessionId,
                    )
                }
            }
        }
    }

    suspend fun uploadAllPendingForActiveProfile() {
        if (protectedDataChecker.isProtectedDataAvailable()) {
            store.reloadIfManifestDeferred()
        }
        val active = serverStore.activeProfile ?: return
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = appLockManager.isLocked) ||
            !protectedDataChecker.isProtectedDataAvailable()
        ) {
            return
        }
        val pending = store.pendingUploadSessions(active.id, active.origin)
            .sortedBy { it.createdAtEpochMs }
        for (session in pending) {
            if (appLockManager.isLocked || !protectedDataChecker.isProtectedDataAvailable()) break
            uploadSessionNow(session.id, active)
        }
    }

    internal suspend fun runWorkManagerUploadPass(): MeetingWorkUploadOutcome = withContext(Dispatchers.IO) {
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            return@withContext MeetingWorkUploadOutcome(shouldRetryLater = true)
        }
        store.reloadIfManifestDeferred()
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = appLockManager.isLocked)) {
            return@withContext MeetingWorkUploadOutcome(
                shouldRetryLater = store.allSessions().any { it.canUpload },
            )
        }
        val active = serverStore.activeProfile
            ?: return@withContext MeetingWorkUploadOutcome(shouldRetryLater = false)
        val pending = store.pendingUploadSessions(active.id, active.origin)
            .sortedBy { it.createdAtEpochMs }
        if (pending.isEmpty()) {
            return@withContext MeetingWorkUploadOutcome(uploadedCount = 0, shouldRetryLater = false)
        }
        var uploaded = 0
        var shouldRetry = false
        for (session in pending) {
            uploadSessionNow(session.id, active, scheduleRetryOnFailure = false)
            if (store.session(session.id) == null) {
                uploaded += 1
            } else {
                shouldRetry = true
            }
        }
        MeetingWorkUploadOutcome(uploadedCount = uploaded, shouldRetryLater = shouldRetry)
    }

    fun discardPendingSession(sessionId: String) {
        if (!AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = appLockManager.isLocked)) {
            reportError(MeetingRecorderError.AppLocked.userMessage)
            return
        }
        if (sessionId in _uiState.value.uploadingSessionIds) return
        if (store.discardSession(sessionId)) {
            _uiState.update {
                it.copy(
                    sessions = store.allSessions(),
                    lastStatusMessage = "Deleted local audio segments.",
                    lastErrorMessage = null,
                )
            }
        }
    }

    /**
     * Prepares shareable `FileProvider` URIs for explicit user Export Audio (decrypting
     * AEAD-encrypted chunks into `cacheDir/meeting-export/`, wiped on lock/dismiss/startup).
     */
    fun prepareExportUris(sessionId: String): List<Uri> {
        val isLocked = appLockManager.isLocked
        if (!AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = isLocked)) {
            reportError(MeetingRecorderError.AppLocked.userMessage)
            return emptyList()
        }
        return try {
            val chunks = store.exportableChunks(sessionId = sessionId, isLocked = isLocked)
            if (chunks.isEmpty()) return emptyList()
            val runDir = File(exportTempDir, UUID.randomUUID().toString())
            runDir.mkdirs()
            val authority = "${appContext.packageName}.fileprovider"
            chunks.map { (chunk, _) ->
                val rawBytes = store.readDecryptedChunkBytes(sessionId, chunk)
                val outFile = File(runDir, chunk.fileName)
                FileOutputStream(outFile).use { it.write(rawBytes) }
                FileProvider.getUriForFile(appContext, authority, outFile)
            }
        } catch (err: MeetingRecorderError) {
            reportError(err.userMessage)
            emptyList()
        } catch (err: Exception) {
            reportError(err.message ?: "Could not prepare audio export.")
            emptyList()
        }
    }

    // ---- App Lock, Connectivity & Server Lifecycle Hooks ----

    fun onAppLockChanged(isLocked: Boolean) {
        if (isLocked) {
            // Wipe any decrypted temp export/transcode files immediately on lock while letting
            // an already-running ForegroundService recording continue safely in the background.
            cleanupTransientDirs()
        } else {
            refreshFromStore()
            val active = serverStore.activeProfile
            if (active != null && store.pendingUploadSessions(active.id, active.origin).isNotEmpty()) {
                scope.launch { uploadAllPendingForActiveProfile() }
            }
        }
    }

    fun onNetworkReconnected() {
        if (appLockManager.isLocked) return
        val active = serverStore.activeProfile ?: return
        if (store.pendingUploadSessions(active.id, active.origin).isNotEmpty()) {
            scheduleBackgroundUpload(initialDelayMs = 0L, replaceExisting = false)
            scope.launch { uploadAllPendingForActiveProfile() }
        }
    }

    fun handleServerDeleted(profile: ServerProfile) {
        val reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile = profile,
            mutation = ServerProfileMutationKind.DELETED,
        )
        store.detachSessionsFromServer(
            profileId = profile.id,
            previousProfileName = profile.name,
            previousOrigin = profile.origin,
            reason = reason,
        )
        refreshFromStore()
    }

    fun handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        if (ServerLifecycleCleanupPolicy.classifyEdit(previous, updated) != ServerProfileMutationKind.ORIGIN_CHANGED) {
            return
        }
        val reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile = previous,
            mutation = ServerProfileMutationKind.ORIGIN_CHANGED,
        )
        store.detachSessionsFromServer(
            profileId = previous.id,
            previousProfileName = previous.name,
            previousOrigin = previous.origin,
            reason = reason,
        )
        refreshFromStore()
    }

    private fun createUploader(): MeetingRecorderUploader = MeetingRecorderUploader(
        store = store,
        transport = OkHttpHeadlessTransport(
            client = OkHttpHeadlessTransport.defaultClient().newBuilder()
                .readTimeout(120, TimeUnit.SECONDS)
                .writeTimeout(120, TimeUnit.SECONDS)
                .build(),
        ),
        cookieHeaderProvider = { origin ->
            cookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
        lockChecker = HeadlessAppLockChecker { appLockManager.isLocked },
        transcoder = transcoder,
        hintsProvider = captureQueueCoordinator.headlessTargetHintsProvider,
        protectedDataChecker = protectedDataChecker,
    )

    companion object {
        private const val UNIQUE_WORK_NAME = "pocketagent_meeting_upload"
        private const val WORK_TAG = "meeting_upload"
        private const val EXPORT_TMP_DIR = "meeting-export"
        private const val DIRECT_FAILURE_RETRY_DELAY_MS = 30_000L
    }
}
