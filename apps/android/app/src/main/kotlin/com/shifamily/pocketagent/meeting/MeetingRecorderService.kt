package com.shifamily.pocketagent.meeting

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AudioMicOwnerKind
import com.shifamily.pocketagent.core.MeetingAudioFocusAction
import com.shifamily.pocketagent.core.MeetingAudioFocusEvent
import com.shifamily.pocketagent.core.MeetingAudioFocusPolicy
import com.shifamily.pocketagent.core.MeetingInterruptionEndOutcome
import com.shifamily.pocketagent.core.MeetingNotesDestination
import com.shifamily.pocketagent.core.MeetingRecorderError
import com.shifamily.pocketagent.core.MeetingRecorderLimits
import com.shifamily.pocketagent.core.MeetingRecordingState
import com.shifamily.pocketagent.core.MeetingRolloverOutcome
import com.shifamily.pocketagent.core.MeetingTranscriptStitcher
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.VoiceMemoLevelNormalizer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import kotlin.math.max

/**
 * Crash-safe `ForegroundService` (`foregroundServiceType="microphone"`) for multi-hour
 * Meeting & Lecture audio recording (`PA-389`).
 *
 * Invariants:
 * - Survives screen-off, app switching, and Doze reliably with a bounded `PARTIAL_WAKE_LOCK`
 *   released immediately on pause/stop/destroy.
 * - Writes truncation-tolerant 5-minute ADTS AAC chunks (`MediaRecorder.OutputFormat.AAC_ADTS`)
 *   into [MeetingRecorderStore] so OS kills or battery drops never lose completed segments.
 * - Handles incoming phone calls / AudioFocus interruptions cleanly (`AUDIOFOCUS_LOSS_TRANSIENT`
 *   pauses & saves the current chunk; `AUDIOFOCUS_GAIN` resumes with a new chunk).
 * - Respects [AppLockPolicy]: an already-running recording continues safely while locked without
 *   exposing UI or transcripts; Pause and Stop work from the ongoing notification while locked,
 *   whereas Start/Resume are strictly refused while App Lock is active.
 */
class MeetingRecorderService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val micLeaseId = "meeting-recorder-fg-service"

    private var mediaRecorder: MediaRecorder? = null
    private var activeSessionId: String? = null
    private var activeChunkId: String? = null
    private var activeChunkIndex: Int = 0
    private var activeChunkStartedAtMs: Long = 0L
    private var completedDurationBeforeChunk: Double = 0.0
    private var isPausedByUser: Boolean = false
    private var isPausedByInterruption: Boolean = false
    private var isPausedByFocusLoss: Boolean = false
    private var isRollingOver: Boolean = false
    private var meteringJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private var lastNotificationUpdateMs: Long = 0L

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    private val coordinator: MeetingRecorderCoordinator
        get() = app.meetingRecorderCoordinator

    private val audioManager: AudioManager?
        get() = getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        val event = when (change) {
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> MeetingAudioFocusEvent.LOSS_TRANSIENT
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> MeetingAudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK
            AudioManager.AUDIOFOCUS_LOSS -> MeetingAudioFocusEvent.LOSS_PERMANENT
            AudioManager.AUDIOFOCUS_GAIN -> MeetingAudioFocusEvent.GAIN
            else -> return@OnAudioFocusChangeListener
        }
        when (MeetingAudioFocusPolicy.evaluate(currentServiceRecordingState(), event)) {
            MeetingAudioFocusAction.PAUSE_FOR_TRANSIENT_INTERRUPTION -> handleAudioInterruptionBegan()
            MeetingAudioFocusAction.PAUSE_FOR_PERMANENT_FOCUS_LOSS -> handlePermanentFocusLoss()
            MeetingAudioFocusAction.AUTO_RESUME_FROM_TRANSIENT_INTERRUPTION -> handleAudioInterruptionEnded()
            MeetingAudioFocusAction.NO_OP -> Unit
        }
    }

    private fun currentServiceRecordingState(): MeetingRecordingState = when {
        activeSessionId == null -> MeetingRecordingState.PENDING_UPLOAD
        mediaRecorder != null -> MeetingRecordingState.RECORDING
        isPausedByFocusLoss -> MeetingRecordingState.PAUSED_FOCUS_LOSS
        isPausedByInterruption -> MeetingRecordingState.PAUSED_INTERRUPTION
        isPausedByUser -> MeetingRecordingState.PAUSED_USER
        else -> MeetingRecordingState.PENDING_UPLOAD
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        app.localNotificationManager.ensureChannels()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Always enter foreground promptly when invoked via startForegroundService.
        if (activeSessionId == null && mediaRecorder == null) {
            startForegroundNow(
                state = MeetingRecordingState.PENDING_UPLOAD,
                segmentNumber = 1,
                elapsedSeconds = 0.0,
            )
        }

        when (intent?.action) {
            ACTION_START -> handleStartAction(intent)
            ACTION_PAUSE -> handlePauseAction()
            ACTION_RESUME -> handleResumeAction()
            ACTION_STOP -> handleStopAction(autoUpload = intent.getBooleanExtra(EXTRA_AUTO_UPLOAD, true))
            ACTION_DISCARD -> handleDiscardAction()
            else -> {
                if (activeSessionId == null) {
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        meteringJob?.cancel()
        meteringJob = null
        cancelFocusLossAlertNotification()
        stopAndReleaseMediaRecorderQuietly()
        abandonAudioFocus()
        releaseWakeLock()
        app.audioFocusManager.releaseMicLease(micLeaseId)
        serviceScope.cancel()
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        coordinator.onServiceDestroyed()
        super.onDestroy()
    }

    private fun handleStartAction(intent: Intent) {
        if (activeSessionId != null) return
        val isLocked = app.appLockManager.isLocked
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = isLocked)) {
            coordinator.reportError(MeetingRecorderError.AppLocked.userMessage)
            stopSelf()
            return
        }

        val profileId = intent.getStringExtra(EXTRA_PROFILE_ID)
        val profile = profileId?.let { app.serverStore.profile(it) } ?: app.serverStore.activeProfile
        if (profile == null) {
            coordinator.reportError(MeetingRecorderError.NotConfigured.userMessage)
            stopSelf()
            return
        }

        val leaseResult = app.audioFocusManager.acquireMicLease(micLeaseId, AudioMicOwnerKind.MEETING_RECORDER)
        if (!leaseResult.isAcquired) {
            coordinator.reportError("Microphone is currently busy with another audio session.")
            stopSelf()
            return
        }

        val title = intent.getStringExtra(EXTRA_TITLE).orEmpty()
        val hostId = intent.getStringExtra(EXTRA_HOST_ID)
        val vaultId = intent.getStringExtra(EXTRA_VAULT_ID)
        val vaultName = intent.getStringExtra(EXTRA_VAULT_NAME)
        val destination = MeetingNotesDestination.fromWire(intent.getStringExtra(EXTRA_DESTINATION))
            ?: MeetingNotesDestination.INBOX_NOTE
        val triggerFollowUp = intent.getBooleanExtra(EXTRA_TRIGGER_FOLLOW_UP, false)
        val followUpWorkspaceId = intent.getStringExtra(EXTRA_FOLLOW_UP_WORKSPACE_ID)
        val followUpPrompt = intent.getStringExtra(EXTRA_FOLLOW_UP_PROMPT)
            ?: MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT

        val begun = try {
            coordinator.store.beginSession(
                profileId = profile.id,
                hostId = hostId,
                vaultId = vaultId,
                vaultName = vaultName,
                title = title,
                destination = destination,
                triggerFollowUpAgent = triggerFollowUp,
                followUpWorkspaceId = followUpWorkspaceId,
                followUpPrompt = followUpPrompt,
                originSerialized = profile.origin?.serialized,
                serverLabel = profile.name,
                isLocked = isLocked,
            )
        } catch (err: MeetingRecorderError) {
            app.audioFocusManager.releaseMicLease(micLeaseId)
            coordinator.reportError(err.userMessage)
            stopSelf()
            return
        }

        requestRecordingAudioFocus()
        if (!startMediaRecorderForChunk(begun.file)) {
            coordinator.store.discardSession(begun.session.id)
            abandonAudioFocus()
            app.audioFocusManager.releaseMicLease(micLeaseId)
            coordinator.refreshFromStore()
            stopSelf()
            return
        }

        acquireWakeLock()
        activeSessionId = begun.session.id
        activeChunkId = begun.chunk.id
        activeChunkIndex = begun.chunk.index
        completedDurationBeforeChunk = 0.0
        activeChunkStartedAtMs = SystemClock.elapsedRealtime()
        isPausedByUser = false
        isPausedByInterruption = false
        isPausedByFocusLoss = false
        cancelFocusLossAlertNotification()

        coordinator.onRecordingStateUpdated(
            isRecording = true,
            isPaused = false,
            isPausedByInterruption = false,
            isPausedByFocusLoss = false,
            elapsedTotalSeconds = 0.0,
            elapsedChunkSeconds = 0.0,
            activeChunkIndex = activeChunkIndex,
            normalizedLevel = 0.0,
            statusMessage = null,
            errorMessage = null,
        )
        startForegroundNow(
            state = MeetingRecordingState.RECORDING,
            segmentNumber = activeChunkIndex + 1,
            elapsedSeconds = 0.0,
        )
        startMeteringLoop()
    }

    private fun handlePauseAction() {
        val sessionId = activeSessionId ?: return
        if (mediaRecorder == null || isPausedByUser) return

        val chunkElapsed = stopCurrentRecorderAndMeasureDuration()
        val chunkId = activeChunkId
        activeChunkId = null
        meteringJob?.cancel()
        meteringJob = null
        releaseWakeLock()
        abandonAudioFocus()
        app.audioFocusManager.releaseMicLease(micLeaseId)

        try {
            val updated = coordinator.store.pauseByUser(
                sessionId = sessionId,
                activeChunkId = chunkId,
                elapsedChunkSeconds = chunkElapsed,
            )
            completedDurationBeforeChunk = updated.totalDurationSeconds
            isPausedByUser = true
            isPausedByInterruption = false
            isPausedByFocusLoss = false
            val segCount = updated.chunks.size
            coordinator.onRecordingStateUpdated(
                isRecording = false,
                isPaused = true,
                isPausedByInterruption = false,
                isPausedByFocusLoss = false,
                elapsedTotalSeconds = updated.totalDurationSeconds,
                elapsedChunkSeconds = 0.0,
                activeChunkIndex = activeChunkIndex,
                normalizedLevel = 0.0,
                statusMessage = "Recording paused ($segCount segment${if (segCount == 1) "" else "s"} saved).",
                errorMessage = null,
            )
            updateForegroundNotification(
                state = MeetingRecordingState.PAUSED_USER,
                segmentNumber = activeChunkIndex + 1,
                elapsedSeconds = updated.totalDurationSeconds,
            )
        } catch (err: MeetingRecorderError) {
            coordinator.reportError(err.userMessage)
        }
    }

    private fun handleResumeAction() {
        val sessionId = activeSessionId ?: return
        if (!isPausedByUser && !isPausedByInterruption && !isPausedByFocusLoss) return

        val isLocked = app.appLockManager.isLocked
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = isLocked)) {
            coordinator.reportError(MeetingRecorderError.AppLocked.userMessage)
            return
        }

        val leaseResult = app.audioFocusManager.acquireMicLease(micLeaseId, AudioMicOwnerKind.MEETING_RECORDER)
        if (!leaseResult.isAcquired) {
            coordinator.reportError("Microphone is currently busy with another audio session.")
            return
        }

        val resumed = try {
            coordinator.store.resumeByUser(sessionId = sessionId, isLocked = isLocked)
        } catch (err: MeetingRecorderError) {
            app.audioFocusManager.releaseMicLease(micLeaseId)
            coordinator.reportError(err.userMessage)
            return
        }

        requestRecordingAudioFocus()
        if (!startMediaRecorderForChunk(resumed.file)) {
            try {
                val fallback = when {
                    isPausedByFocusLoss -> MeetingRecordingState.PAUSED_FOCUS_LOSS
                    isPausedByInterruption -> MeetingRecordingState.PAUSED_INTERRUPTION
                    else -> MeetingRecordingState.PAUSED_USER
                }
                coordinator.store.discardFailedStartChunk(
                    sessionId = sessionId,
                    chunkId = resumed.chunk.id,
                    fallbackState = fallback,
                )
            } catch (_: Exception) {
            }
            abandonAudioFocus()
            app.audioFocusManager.releaseMicLease(micLeaseId)
            coordinator.refreshFromStore()
            return
        }

        acquireWakeLock()
        cancelFocusLossAlertNotification()
        activeChunkId = resumed.chunk.id
        activeChunkIndex = resumed.chunk.index
        completedDurationBeforeChunk = resumed.chunk.startOffsetSeconds
        activeChunkStartedAtMs = SystemClock.elapsedRealtime()
        isPausedByUser = false
        isPausedByInterruption = false
        isPausedByFocusLoss = false

        coordinator.onRecordingStateUpdated(
            isRecording = true,
            isPaused = false,
            isPausedByInterruption = false,
            isPausedByFocusLoss = false,
            elapsedTotalSeconds = completedDurationBeforeChunk,
            elapsedChunkSeconds = 0.0,
            activeChunkIndex = activeChunkIndex,
            normalizedLevel = 0.0,
            statusMessage = null,
            errorMessage = null,
        )
        updateForegroundNotification(
            state = MeetingRecordingState.RECORDING,
            segmentNumber = activeChunkIndex + 1,
            elapsedSeconds = completedDurationBeforeChunk,
        )
        startMeteringLoop()
    }

    private fun handleStopAction(autoUpload: Boolean) {
        val sessionId = activeSessionId
        if (sessionId == null) {
            stopSelf()
            return
        }
        val chunkElapsed = stopCurrentRecorderAndMeasureDuration()
        val chunkId = activeChunkId
        activeSessionId = null
        activeChunkId = null
        activeChunkIndex = 0
        completedDurationBeforeChunk = 0.0
        isPausedByUser = false
        isPausedByInterruption = false
        isPausedByFocusLoss = false
        cancelFocusLossAlertNotification()
        meteringJob?.cancel()
        meteringJob = null
        releaseWakeLock()
        abandonAudioFocus()
        app.audioFocusManager.releaseMicLease(micLeaseId)

        val finalized = try {
            coordinator.store.stopSession(
                sessionId = sessionId,
                activeChunkId = chunkId,
                elapsedChunkSeconds = chunkElapsed,
            )
        } catch (err: MeetingRecorderError) {
            coordinator.reportError(err.userMessage)
            stopSelf()
            return
        }

        coordinator.onRecordingStopped(finalized = finalized, autoUpload = autoUpload)
        stopSelf()
    }

    private fun handleDiscardAction() {
        val sessionId = activeSessionId
        stopAndReleaseMediaRecorderQuietly()
        activeSessionId = null
        activeChunkId = null
        activeChunkIndex = 0
        completedDurationBeforeChunk = 0.0
        isPausedByUser = false
        isPausedByInterruption = false
        isPausedByFocusLoss = false
        cancelFocusLossAlertNotification()
        meteringJob?.cancel()
        meteringJob = null
        releaseWakeLock()
        abandonAudioFocus()
        app.audioFocusManager.releaseMicLease(micLeaseId)

        if (sessionId != null) {
            coordinator.store.discardSession(sessionId)
        }
        coordinator.onRecordingDiscarded()
        stopSelf()
    }

    private fun handleAudioInterruptionBegan() {
        val sessionId = activeSessionId ?: return
        if (mediaRecorder == null || isPausedByInterruption || isPausedByUser || isPausedByFocusLoss) return

        val chunkElapsed = stopCurrentRecorderAndMeasureDuration()
        val chunkId = activeChunkId
        activeChunkId = null
        meteringJob?.cancel()
        meteringJob = null
        releaseWakeLock()

        try {
            val updated = coordinator.store.handleInterruptionBegan(
                sessionId = sessionId,
                activeChunkId = chunkId,
                elapsedChunkSeconds = chunkElapsed,
            )
            completedDurationBeforeChunk = updated.totalDurationSeconds
            isPausedByInterruption = true
            isPausedByUser = false
            isPausedByFocusLoss = false
            val copy = MeetingAudioFocusPolicy.statusCopyFor(
                state = MeetingRecordingState.PAUSED_INTERRUPTION,
                elapsedFormatted = MeetingTranscriptStitcher.formatTimestamp(updated.totalDurationSeconds),
                segmentNumber = activeChunkIndex + 1,
            )
            coordinator.onRecordingStateUpdated(
                isRecording = false,
                isPaused = true,
                isPausedByInterruption = true,
                isPausedByFocusLoss = false,
                elapsedTotalSeconds = updated.totalDurationSeconds,
                elapsedChunkSeconds = 0.0,
                activeChunkIndex = activeChunkIndex,
                normalizedLevel = 0.0,
                statusMessage = copy.statusMessage,
                errorMessage = null,
            )
            updateForegroundNotification(
                state = MeetingRecordingState.PAUSED_INTERRUPTION,
                segmentNumber = activeChunkIndex + 1,
                elapsedSeconds = updated.totalDurationSeconds,
            )
        } catch (err: MeetingRecorderError) {
            coordinator.reportError(err.userMessage)
        }
    }

    /**
     * Handles permanent `AUDIOFOCUS_LOSS`: Android will NOT send a follow-up `AUDIOFOCUS_GAIN`.
     * Pauses & saves the active segment, releases hardware focus/mic leases, updates the UI &
     * foreground notification to explicitly ask the user to tap Resume, and posts an alerting
     * high-importance notification so the user notices immediately.
     */
    private fun handlePermanentFocusLoss() {
        val sessionId = activeSessionId ?: return
        if (isPausedByFocusLoss || isPausedByUser) return
        val wasRecording = mediaRecorder != null
        val chunkElapsed = if (wasRecording) stopCurrentRecorderAndMeasureDuration() else 0.0
        val chunkId = if (wasRecording) activeChunkId else null
        activeChunkId = null
        meteringJob?.cancel()
        meteringJob = null
        releaseWakeLock()
        abandonAudioFocus()
        app.audioFocusManager.releaseMicLease(micLeaseId)

        try {
            val updated = coordinator.store.handlePermanentFocusLoss(
                sessionId = sessionId,
                activeChunkId = chunkId,
                elapsedChunkSeconds = chunkElapsed,
            )
            completedDurationBeforeChunk = updated.totalDurationSeconds
            isPausedByFocusLoss = true
            isPausedByInterruption = false
            isPausedByUser = false
            val copy = MeetingAudioFocusPolicy.statusCopyFor(
                state = MeetingRecordingState.PAUSED_FOCUS_LOSS,
                elapsedFormatted = MeetingTranscriptStitcher.formatTimestamp(updated.totalDurationSeconds),
                segmentNumber = activeChunkIndex + 1,
            )
            coordinator.onRecordingStateUpdated(
                isRecording = false,
                isPaused = true,
                isPausedByInterruption = false,
                isPausedByFocusLoss = true,
                elapsedTotalSeconds = updated.totalDurationSeconds,
                elapsedChunkSeconds = 0.0,
                activeChunkIndex = activeChunkIndex,
                normalizedLevel = 0.0,
                statusMessage = copy.statusMessage,
                errorMessage = null,
            )
            updateForegroundNotification(
                state = MeetingRecordingState.PAUSED_FOCUS_LOSS,
                segmentNumber = activeChunkIndex + 1,
                elapsedSeconds = updated.totalDurationSeconds,
            )
            if (copy.shouldPostAlertNotification) {
                postPermanentFocusLossAlertNotification()
            }
        } catch (err: MeetingRecorderError) {
            coordinator.reportError(err.userMessage)
        }
    }

    private fun handleAudioInterruptionEnded() {
        val sessionId = activeSessionId ?: return
        if (!isPausedByInterruption || isPausedByFocusLoss) return

        val outcome = try {
            coordinator.store.handleInterruptionEnded(sessionId = sessionId, shouldResume = true)
        } catch (err: MeetingRecorderError) {
            coordinator.reportError(err.userMessage)
            return
        }

        when (outcome) {
            is MeetingInterruptionEndOutcome.Resumed -> {
                if (!startMediaRecorderForChunk(outcome.nextFile)) {
                    try {
                        coordinator.store.discardFailedStartChunk(
                            sessionId = sessionId,
                            chunkId = outcome.nextChunk.id,
                            fallbackState = MeetingRecordingState.PAUSED_INTERRUPTION,
                        )
                    } catch (_: Exception) {
                    }
                    coordinator.refreshFromStore()
                    return
                }
                acquireWakeLock()
                activeChunkId = outcome.nextChunk.id
                activeChunkIndex = outcome.nextChunk.index
                completedDurationBeforeChunk = outcome.nextChunk.startOffsetSeconds
                activeChunkStartedAtMs = SystemClock.elapsedRealtime()
                isPausedByInterruption = false
                isPausedByUser = false
                isPausedByFocusLoss = false
                coordinator.onRecordingStateUpdated(
                    isRecording = true,
                    isPaused = false,
                    isPausedByInterruption = false,
                    isPausedByFocusLoss = false,
                    elapsedTotalSeconds = completedDurationBeforeChunk,
                    elapsedChunkSeconds = 0.0,
                    activeChunkIndex = activeChunkIndex,
                    normalizedLevel = 0.0,
                    statusMessage = "Resumed recording automatically after phone call.",
                    errorMessage = null,
                )
                updateForegroundNotification(
                    state = MeetingRecordingState.RECORDING,
                    segmentNumber = activeChunkIndex + 1,
                    elapsedSeconds = completedDurationBeforeChunk,
                )
                startMeteringLoop()
            }

            is MeetingInterruptionEndOutcome.StayedPaused -> Unit

            is MeetingInterruptionEndOutcome.StoppedAtCap -> {
                activeSessionId = null
                activeChunkId = null
                isPausedByInterruption = false
                isPausedByFocusLoss = false
                abandonAudioFocus()
                app.audioFocusManager.releaseMicLease(micLeaseId)
                coordinator.onRecordingStopped(finalized = outcome.session, autoUpload = true)
                stopSelf()
            }
        }
    }

    // ---- Metering & 5-Minute Chunk Rollover ----

    private fun startMeteringLoop() {
        meteringJob?.cancel()
        meteringJob = serviceScope.launch {
            while (isActive && mediaRecorder != null && activeSessionId != null) {
                delay(METERING_INTERVAL_MS)
                val rec = mediaRecorder ?: break
                val rawAmp = try {
                    rec.maxAmplitude
                } catch (_: Exception) {
                    0
                }
                val level = VoiceMemoLevelNormalizer.normalizeAmplitude(rawAmp)
                val chunkElapsed = max(0.0, (SystemClock.elapsedRealtime() - activeChunkStartedAtMs) / 1000.0)
                val totalElapsed = completedDurationBeforeChunk + chunkElapsed

                coordinator.onMeterTick(
                    elapsedTotalSeconds = totalElapsed,
                    elapsedChunkSeconds = chunkElapsed,
                    activeChunkIndex = activeChunkIndex,
                    normalizedLevel = level,
                )

                val nowMs = SystemClock.elapsedRealtime()
                if (nowMs - lastNotificationUpdateMs >= NOTIFICATION_UPDATE_INTERVAL_MS) {
                    lastNotificationUpdateMs = nowMs
                    updateForegroundNotification(
                        state = MeetingRecordingState.RECORDING,
                        segmentNumber = activeChunkIndex + 1,
                        elapsedSeconds = totalElapsed,
                    )
                }

                if (coordinator.store.shouldRolloverOrCapChunk(completedDurationBeforeChunk, chunkElapsed) &&
                    !isRollingOver
                ) {
                    performChunkRollover()
                }
            }
        }
    }

    private fun performChunkRollover() {
        val sessionId = activeSessionId ?: return
        val chunkId = activeChunkId ?: return
        if (isRollingOver) return
        isRollingOver = true
        try {
            val chunkElapsed = stopCurrentRecorderAndMeasureDuration()
            activeChunkId = null

            val outcome = coordinator.store.rolloverActiveChunk(
                sessionId = sessionId,
                chunkId = chunkId,
                durationSeconds = chunkElapsed,
            )
            when (outcome) {
                is MeetingRolloverOutcome.Continued -> {
                    completedDurationBeforeChunk = outcome.nextChunk.startOffsetSeconds
                    activeChunkIndex = outcome.nextChunk.index
                    if (!startMediaRecorderForChunk(outcome.nextFile)) {
                        try {
                            coordinator.store.discardFailedStartChunk(
                                sessionId = sessionId,
                                chunkId = outcome.nextChunk.id,
                                fallbackState = MeetingRecordingState.PAUSED_USER,
                            )
                        } catch (_: Exception) {
                        }
                        isPausedByUser = true
                        releaseWakeLock()
                        coordinator.onRecordingStateUpdated(
                            isRecording = false,
                            isPaused = true,
                            isPausedByInterruption = false,
                            elapsedTotalSeconds = completedDurationBeforeChunk,
                            elapsedChunkSeconds = 0.0,
                            activeChunkIndex = activeChunkIndex,
                            normalizedLevel = 0.0,
                            statusMessage = "Paused after saving completed segment.",
                            errorMessage = "Could not start next audio segment.",
                        )
                        return
                    }
                    activeChunkId = outcome.nextChunk.id
                    activeChunkStartedAtMs = SystemClock.elapsedRealtime()
                    updateForegroundNotification(
                        state = MeetingRecordingState.RECORDING,
                        segmentNumber = activeChunkIndex + 1,
                        elapsedSeconds = completedDurationBeforeChunk,
                    )
                }

                is MeetingRolloverOutcome.StoppedAtDurationCap -> {
                    activeSessionId = null
                    meteringJob?.cancel()
                    releaseWakeLock()
                    abandonAudioFocus()
                    app.audioFocusManager.releaseMicLease(micLeaseId)
                    coordinator.onRecordingStopped(
                        finalized = outcome.session,
                        autoUpload = true,
                        capNotice = MeetingRecorderError.DurationCapReached(
                            (coordinator.store.maxTotalDurationSeconds / 60.0).toInt(),
                        ).userMessage,
                    )
                    stopSelf()
                }

                is MeetingRolloverOutcome.StoppedAtDiskCap -> {
                    activeSessionId = null
                    meteringJob?.cancel()
                    releaseWakeLock()
                    abandonAudioFocus()
                    app.audioFocusManager.releaseMicLease(micLeaseId)
                    coordinator.onRecordingStopped(
                        finalized = outcome.session,
                        autoUpload = true,
                        capNotice = MeetingRecorderError.DiskBudgetExceeded(
                            max(1, (coordinator.store.maxTotalDiskBytes / (1024L * 1024L)).toInt()),
                        ).userMessage,
                    )
                    stopSelf()
                }
            }
        } catch (err: Exception) {
            coordinator.reportError(err.message ?: "Chunk rollover failed.")
        } finally {
            isRollingOver = false
        }
    }

    // ---- MediaRecorder, AudioFocus, WakeLock & Ongoing Notification ----

    private fun startMediaRecorderForChunk(outputFile: File): Boolean {
        stopAndReleaseMediaRecorderQuietly()
        outputFile.parentFile?.mkdirs()
        var rec: MediaRecorder? = null
        return try {
            rec = MediaRecorder(this).apply {
                setAudioSource(MediaRecorder.AudioSource.MIC)
                // Truncation-tolerant ADTS AAC writes 7-byte sync headers on every frame so
                // process kills / battery drops preserve flushed audio cleanly.
                setOutputFormat(MediaRecorder.OutputFormat.AAC_ADTS)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioSamplingRate(MeetingRecorderLimits.SAMPLE_RATE)
                setAudioChannels(MeetingRecorderLimits.CHANNEL_COUNT)
                setAudioEncodingBitRate(MeetingRecorderLimits.BIT_RATE)
                setMaxFileSize(MeetingRecorderLimits.MAX_SINGLE_CHUNK_BYTES)
                setOutputFile(outputFile.absolutePath)
                setOnInfoListener { _, what, _ ->
                    if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) {
                        serviceScope.launch { performChunkRollover() }
                    }
                }
                setOnErrorListener { _, _, _ ->
                    serviceScope.launch { handlePauseAction() }
                }
                prepare()
                start()
            }
            mediaRecorder = rec
            true
        } catch (_: SecurityException) {
            releaseRecorderQuietly(rec)
            coordinator.reportError("Microphone permission is required to record meetings.")
            false
        } catch (_: Exception) {
            releaseRecorderQuietly(rec)
            coordinator.reportError("Could not start audio recording on this device.")
            false
        }
    }

    private fun stopCurrentRecorderAndMeasureDuration(): Double {
        val elapsed = if (activeChunkStartedAtMs > 0L) {
            max(0.0, (SystemClock.elapsedRealtime() - activeChunkStartedAtMs) / 1000.0)
        } else {
            0.0
        }
        stopAndReleaseMediaRecorderQuietly()
        return elapsed
    }

    private fun stopAndReleaseMediaRecorderQuietly() {
        val rec = mediaRecorder ?: return
        mediaRecorder = null
        try {
            rec.setOnErrorListener(null)
            rec.setOnInfoListener(null)
            rec.stop()
        } catch (_: Exception) {
        }
        releaseRecorderQuietly(rec)
    }

    private fun releaseRecorderQuietly(rec: MediaRecorder?) {
        if (rec == null) return
        try {
            rec.reset()
        } catch (_: Exception) {
        }
        try {
            rec.release()
        } catch (_: Exception) {
        }
    }

    private fun requestRecordingAudioFocus() {
        val am = audioManager ?: return
        try {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(true)
                .setWillPauseWhenDucked(false)
                .setOnAudioFocusChangeListener(focusListener, mainHandler)
                .build()
            audioFocusRequest = req
            am.requestAudioFocus(req)
        } catch (_: Exception) {
        }
    }

    private fun abandonAudioFocus() {
        val am = audioManager ?: return
        val req = audioFocusRequest ?: return
        audioFocusRequest = null
        try {
            am.abandonAudioFocusRequest(req)
        } catch (_: Exception) {
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        try {
            val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PocketAgent:MeetingRecorder")
            wl.setReferenceCounted(false)
            // Bounded 125-minute safety timeout (5 min above the 120-min hard cap).
            wl.acquire(125L * 60L * 1000L)
            wakeLock = wl
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        val wl = wakeLock ?: return
        wakeLock = null
        try {
            if (wl.isHeld) wl.release()
        } catch (_: Exception) {
        }
    }

    private fun startForegroundNow(
        state: MeetingRecordingState,
        segmentNumber: Int,
        elapsedSeconds: Double,
    ) {
        val notification = buildNotification(
            state = state,
            segmentNumber = segmentNumber,
            elapsedSeconds = elapsedSeconds,
        )
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            0
        }
        try {
            ServiceCompat.startForeground(this, FOREGROUND_NOTIFICATION_ID, notification, type)
        } catch (_: Exception) {
            coordinator.reportError("Could not start background microphone service.")
            stopSelf()
        }
    }

    private fun updateForegroundNotification(
        state: MeetingRecordingState,
        segmentNumber: Int,
        elapsedSeconds: Double,
    ) {
        if (!app.localNotificationManager.hasNotificationPermission()) return
        try {
            NotificationManagerCompat.from(this).notify(
                FOREGROUND_NOTIFICATION_ID,
                buildNotification(state, segmentNumber, elapsedSeconds),
            )
        } catch (_: SecurityException) {
        }
    }

    private fun postPermanentFocusLossAlertNotification() {
        if (!app.localNotificationManager.hasNotificationPermission()) return
        app.localNotificationManager.ensureChannels()

        val openIntent = Intent(Intent.ACTION_VIEW, Uri.parse("pocketagent://meeting-recorder"), this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val openPending = PendingIntent.getActivity(
            this,
            FOCUS_LOSS_ALERT_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val resumePi = PendingIntent.getService(
            this,
            FOCUS_LOSS_ALERT_NOTIFICATION_ID + 1,
            Intent(this, MeetingRecorderService::class.java).setAction(ACTION_RESUME),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopPi = PendingIntent.getService(
            this,
            FOCUS_LOSS_ALERT_NOTIFICATION_ID + 2,
            Intent(this, MeetingRecorderService::class.java)
                .setAction(ACTION_STOP)
                .putExtra(EXTRA_AUTO_UPLOAD, true),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val publicPlaceholder = NotificationCompat.Builder(this, NotificationChannelSpec.MEETING_RECORDER_ALERTS.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText("Recording paused")
            .build()

        val alertNotification = NotificationCompat.Builder(this, NotificationChannelSpec.MEETING_RECORDER_ALERTS.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(MeetingAudioFocusPolicy.PERMANENT_FOCUS_LOSS_ALERT_TITLE)
            .setContentText(MeetingAudioFocusPolicy.PERMANENT_FOCUS_LOSS_ALERT_BODY)
            .setStyle(NotificationCompat.BigTextStyle().bigText(MeetingAudioFocusPolicy.PERMANENT_FOCUS_LOSS_ALERT_BODY))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setAutoCancel(true)
            .setContentIntent(openPending)
            .addAction(
                NotificationCompat.Action.Builder(0, "Resume", resumePi)
                    .setAuthenticationRequired(true)
                    .setShowsUserInterface(false)
                    .build(),
            )
            .addAction(
                NotificationCompat.Action.Builder(0, "Stop", stopPi)
                    .setShowsUserInterface(false)
                    .build(),
            )
            .build()

        try {
            NotificationManagerCompat.from(this).notify(FOCUS_LOSS_ALERT_NOTIFICATION_ID, alertNotification)
        } catch (_: SecurityException) {
        }
    }

    private fun cancelFocusLossAlertNotification() {
        try {
            NotificationManagerCompat.from(this).cancel(FOCUS_LOSS_ALERT_NOTIFICATION_ID)
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(
        state: MeetingRecordingState,
        segmentNumber: Int,
        elapsedSeconds: Double,
    ): Notification {
        val stamp = MeetingTranscriptStitcher.formatTimestamp(elapsedSeconds)
        val copy = MeetingAudioFocusPolicy.statusCopyFor(
            state = state,
            elapsedFormatted = stamp,
            segmentNumber = segmentNumber,
        )
        val isRecording = state == MeetingRecordingState.RECORDING
        val isPaused = state == MeetingRecordingState.PAUSED_USER ||
            state == MeetingRecordingState.PAUSED_INTERRUPTION ||
            state == MeetingRecordingState.PAUSED_FOCUS_LOSS

        val openIntent = Intent(Intent.ACTION_VIEW, Uri.parse("pocketagent://meeting-recorder"), this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val openPending = PendingIntent.getActivity(
            this,
            FOREGROUND_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val publicPlaceholder = NotificationCompat.Builder(this, NotificationChannelSpec.MEETING_RECORDER.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText(if (isPaused) "Recording paused" else "Recording in progress")
            .build()

        val builder = NotificationCompat.Builder(this, NotificationChannelSpec.MEETING_RECORDER.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(copy.notificationTitle)
            .setContentText(copy.notificationBody)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setContentIntent(openPending)

        if (isRecording) {
            val pausePi = PendingIntent.getService(
                this,
                FOREGROUND_NOTIFICATION_ID + 1,
                Intent(this, MeetingRecorderService::class.java).setAction(ACTION_PAUSE),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(
                NotificationCompat.Action.Builder(0, "Pause", pausePi)
                    .setShowsUserInterface(false)
                    .build(),
            )
        } else if (isPaused) {
            val resumePi = PendingIntent.getService(
                this,
                FOREGROUND_NOTIFICATION_ID + 2,
                Intent(this, MeetingRecorderService::class.java).setAction(ACTION_RESUME),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(
                NotificationCompat.Action.Builder(0, "Resume", resumePi)
                    .setAuthenticationRequired(true)
                    .setShowsUserInterface(false)
                    .build(),
            )
        }

        val stopPi = PendingIntent.getService(
            this,
            FOREGROUND_NOTIFICATION_ID + 3,
            Intent(this, MeetingRecorderService::class.java)
                .setAction(ACTION_STOP)
                .putExtra(EXTRA_AUTO_UPLOAD, true),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        builder.addAction(
            NotificationCompat.Action.Builder(0, "Stop", stopPi)
                .setShowsUserInterface(false)
                .build(),
        )

        return builder.build()
    }

    companion object {
        const val FOREGROUND_NOTIFICATION_ID: Int = 9_489
        const val FOCUS_LOSS_ALERT_NOTIFICATION_ID: Int = 9_490

        const val ACTION_START = "com.shifamily.pocketagent.meeting.ACTION_START"
        const val ACTION_PAUSE = "com.shifamily.pocketagent.meeting.ACTION_PAUSE"
        const val ACTION_RESUME = "com.shifamily.pocketagent.meeting.ACTION_RESUME"
        const val ACTION_STOP = "com.shifamily.pocketagent.meeting.ACTION_STOP"
        const val ACTION_DISCARD = "com.shifamily.pocketagent.meeting.ACTION_DISCARD"

        const val EXTRA_PROFILE_ID = "profile_id"
        const val EXTRA_HOST_ID = "host_id"
        const val EXTRA_VAULT_ID = "vault_id"
        const val EXTRA_VAULT_NAME = "vault_name"
        const val EXTRA_TITLE = "title"
        const val EXTRA_DESTINATION = "destination"
        const val EXTRA_TRIGGER_FOLLOW_UP = "trigger_follow_up"
        const val EXTRA_FOLLOW_UP_WORKSPACE_ID = "follow_up_workspace_id"
        const val EXTRA_FOLLOW_UP_PROMPT = "follow_up_prompt"
        const val EXTRA_AUTO_UPLOAD = "auto_upload"

        private const val METERING_INTERVAL_MS: Long = 100L
        private const val NOTIFICATION_UPDATE_INTERVAL_MS: Long = 1_000L
    }
}
