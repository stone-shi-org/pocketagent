package com.shifamily.pocketagent.capture

import android.content.Context
import android.media.MediaRecorder
import android.os.SystemClock
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.core.AudioMicLeaseAcquireResult
import com.shifamily.pocketagent.core.AudioMicOwnerKind
import com.shifamily.pocketagent.core.CaptureAttachmentPayload
import com.shifamily.pocketagent.core.PreparedVoiceMemoTarget
import com.shifamily.pocketagent.core.StagedVoiceMemo
import com.shifamily.pocketagent.core.VoiceMemoLevelNormalizer
import com.shifamily.pocketagent.core.VoiceMemoLimits
import com.shifamily.pocketagent.core.VoiceMemoStagingError
import com.shifamily.pocketagent.core.VoiceMemoStagingStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.util.UUID
import kotlin.math.max

/**
 * Native Android `MediaRecorder` voice memo recorder (M4A/AAC, 44.1 kHz mono 64 kbps)
 * with live elapsed timer, 24-bar normalized amplitude meter, and process-scoped
 * [AudioFocusManager] lease coordination for `NativeQuickCaptureSheet` (PA-378).
 *
 * Security & cleanup invariants:
 * - Writes strictly into [VoiceMemoStagingStore] under `noBackupFilesDir/capture-queue/voice-memo-staging/`.
 * - Never logs audio contents or file data.
 * - Immediately releases `MediaRecorder`, abandons `AudioFocus`, and deletes transient `.m4a`
 *   staging files on confirmed upload, offline queue handoff, discard, sheet dismiss, or App Lock.
 */
@Stable
class VoiceMemoRecorder(
    context: Context,
    private val audioFocusManager: AudioFocusManager,
    private val scope: CoroutineScope,
    val stagingStore: VoiceMemoStagingStore = VoiceMemoStagingStore(
        stagingDirectory = File(
            context.applicationContext.noBackupFilesDir,
            "capture-queue/${VoiceMemoLimits.STAGING_SUBDIRECTORY_NAME}",
        ),
    ),
) {
    private val appContext = context.applicationContext
    private val leaseId = "voice-memo-${UUID.randomUUID()}"

    var isRecording: Boolean by mutableStateOf(false)
        private set
    var elapsedSeconds: Double by mutableDoubleStateOf(0.0)
        private set
    var normalizedLevel: Double by mutableDoubleStateOf(0.0)
        private set
    var meterSamples: List<Double> by mutableStateOf(List(METER_BAR_COUNT) { MIN_BAR_LEVEL })
        private set
    var recordedMemo: StagedVoiceMemo? by mutableStateOf(null)
        private set
    var errorMessage: String? by mutableStateOf(null)
        private set

    private var mediaRecorder: MediaRecorder? = null
    private var activeTarget: PreparedVoiceMemoTarget? = null
    private var startedElapsedRealtimeMs: Long = 0L
    private var meteringJob: Job? = null
    private var hasAudioLease: Boolean = false

    init {
        stagingStore.pruneStaleFiles()
    }

    val formattedElapsed: String
        get() = VoiceMemoLevelNormalizer.formatDuration(elapsedSeconds)

    fun startRecording(isLocked: Boolean) {
        if (isLocked) {
            errorMessage = "Unlock PocketAgent to record a voice memo."
            return
        }
        if (isRecording) return

        // Discard any previous unsent recording so only one transient file exists at a time.
        recordedMemo?.let { existing ->
            stagingStore.cleanup(existing)
            recordedMemo = null
        }
        errorMessage = null

        val target = try {
            stagingStore.prepareRecordingTarget()
        } catch (err: VoiceMemoStagingError) {
            errorMessage = err.message ?: "Could not prepare voice memo recording."
            return
        }

        val leaseResult = acquireAudioLease()
        if (!leaseResult.isAcquired) {
            stagingStore.cleanup(target.file)
            val ownerName = (leaseResult as? AudioMicLeaseAcquireResult.Busy)?.currentOwner?.displayName
                ?: "another audio session"
            errorMessage = "Microphone is busy with $ownerName. Stop it before recording a voice memo."
            return
        }
        var recorder: MediaRecorder? = null
        try {
            recorder = MediaRecorder(appContext).apply {
                setAudioSource(MediaRecorder.AudioSource.MIC)
                setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioSamplingRate(VoiceMemoLimits.SAMPLE_RATE)
                setAudioChannels(VoiceMemoLimits.CHANNEL_COUNT)
                setAudioEncodingBitRate(VoiceMemoLimits.BIT_RATE)
                setMaxDuration((VoiceMemoLimits.MAX_DURATION_SECONDS * 1000.0).toInt())
                setMaxFileSize(VoiceMemoLimits.MAX_BYTES.toLong())
                setOutputFile(target.file.absolutePath)
                setOnInfoListener { _, what, _ ->
                    if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED ||
                        what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED
                    ) {
                        scope.launch { stopRecording() }
                    }
                }
                setOnErrorListener { _, _, _ ->
                    scope.launch {
                        discardRecording()
                        errorMessage = "Voice memo recording was interrupted."
                    }
                }
                prepare()
                start()
            }

            mediaRecorder = recorder
            activeTarget = target
            startedElapsedRealtimeMs = SystemClock.elapsedRealtime()
            elapsedSeconds = 0.0
            normalizedLevel = 0.0
            meterSamples = List(METER_BAR_COUNT) { MIN_BAR_LEVEL }
            isRecording = true
            startMeteringLoop()
        } catch (_: SecurityException) {
            releaseRecorderQuietly(recorder)
            stagingStore.cleanup(target.file)
            releaseAudioLease()
            errorMessage = "Microphone permission is required to record voice memos."
        } catch (_: Exception) {
            releaseRecorderQuietly(recorder)
            stagingStore.cleanup(target.file)
            releaseAudioLease()
            errorMessage = "Could not start voice memo recording on this device."
        }
    }

    fun stopRecording() {
        val recorder = mediaRecorder
        val target = activeTarget
        if (!isRecording || recorder == null || target == null) return

        meteringJob?.cancel()
        meteringJob = null

        val durationSec = max(
            0.0,
            (SystemClock.elapsedRealtime() - startedElapsedRealtimeMs) / 1000.0,
        )
        mediaRecorder = null
        activeTarget = null
        isRecording = false
        normalizedLevel = 0.0

        var stopSucceeded = true
        try {
            recorder.stop()
        } catch (_: Exception) {
            // Short (<1s) or interrupted recordings can throw RuntimeException on stop().
            stopSucceeded = false
        } finally {
            releaseRecorderQuietly(recorder)
            releaseAudioLease()
        }

        if (!stopSucceeded) {
            stagingStore.cleanup(target.file)
            recordedMemo = null
            elapsedSeconds = 0.0
            errorMessage = "Voice memo was too short or interrupted and was discarded."
            return
        }

        try {
            val finalized = stagingStore.finalizeRecording(
                id = target.id,
                file = target.file,
                fileName = target.fileName,
                durationSeconds = durationSec,
            )
            elapsedSeconds = finalized.safeDurationSeconds
            recordedMemo = finalized
            errorMessage = null
        } catch (err: VoiceMemoStagingError) {
            stagingStore.cleanup(target.file)
            recordedMemo = null
            elapsedSeconds = 0.0
            errorMessage = err.message ?: "Voice memo could not be saved."
        }
    }

    /** Stops any active recording, releases AudioFocus, and wipes all staged files immediately. */
    fun discardRecording() {
        meteringJob?.cancel()
        meteringJob = null

        val recorder = mediaRecorder
        mediaRecorder = null
        if (recorder != null) {
            try {
                recorder.setOnErrorListener(null)
                recorder.setOnInfoListener(null)
                recorder.stop()
            } catch (_: Exception) {
            }
            releaseRecorderQuietly(recorder)
        }
        activeTarget?.let { stagingStore.cleanup(it.file) }
        activeTarget = null
        recordedMemo?.let { stagingStore.cleanup(it) }
        recordedMemo = null
        stagingStore.discardAllActive()

        isRecording = false
        elapsedSeconds = 0.0
        normalizedLevel = 0.0
        meterSamples = List(METER_BAR_COUNT) { MIN_BAR_LEVEL }
        errorMessage = null
        releaseAudioLease()
    }

    @Throws(VoiceMemoStagingError::class)
    fun loadAttachmentPayload(): CaptureAttachmentPayload? {
        val memo = recordedMemo ?: return null
        return stagingStore.readAttachmentPayload(memo)
    }

    /**
     * Deletes ONLY the specific staged `.m4a` file whose ID was confirmed uploaded or
     * durably handed off to [OfflineCaptureQueueStore]. Never deletes an unsubmitted memo.
     */
    fun cleanupCommittedMemo(id: String) {
        val current = recordedMemo ?: return
        if (current.id != id) return
        stagingStore.cleanup(current)
        recordedMemo = null
        elapsedSeconds = 0.0
        normalizedLevel = 0.0
        meterSamples = List(METER_BAR_COUNT) { MIN_BAR_LEVEL }
    }

    fun setPermissionDeniedError() {
        errorMessage = "Microphone access is required to record voice memos. Enable it in Android Settings."
    }

    private fun startMeteringLoop() {
        meteringJob?.cancel()
        meteringJob = scope.launch {
            while (isActive && isRecording) {
                delay(METERING_INTERVAL_MS)
                val recorder = mediaRecorder ?: break
                if (!isRecording) break
                val rawAmp = try {
                    recorder.maxAmplitude
                } catch (_: Exception) {
                    0
                }
                val level = VoiceMemoLevelNormalizer.normalizeAmplitude(rawAmp)
                val elapsed = max(
                    0.0,
                    (SystemClock.elapsedRealtime() - startedElapsedRealtimeMs) / 1000.0,
                )
                elapsedSeconds = elapsed
                normalizedLevel = level
                val next = meterSamples.drop(1) + max(MIN_BAR_LEVEL, level)
                meterSamples = next

                if (elapsed >= VoiceMemoLimits.MAX_DURATION_SECONDS) {
                    stopRecording()
                    break
                }
            }
        }
    }

    private fun acquireAudioLease(): AudioMicLeaseAcquireResult {
        if (hasAudioLease) return AudioMicLeaseAcquireResult.AlreadyOwned
        val result = audioFocusManager.acquireMicLease(leaseId, AudioMicOwnerKind.VOICE_MEMO)
        if (result.isAcquired) {
            hasAudioLease = true
        }
        return result
    }

    private fun releaseAudioLease() {
        if (hasAudioLease) {
            hasAudioLease = false
            audioFocusManager.releaseMicLease(leaseId)
        }
    }

    private fun releaseRecorderQuietly(recorder: MediaRecorder?) {
        if (recorder == null) return
        try {
            recorder.reset()
        } catch (_: Exception) {
        }
        try {
            recorder.release()
        } catch (_: Exception) {
        }
    }

    companion object {
        const val METER_BAR_COUNT: Int = 24
        private const val MIN_BAR_LEVEL: Double = 0.08
        private const val METERING_INTERVAL_MS: Long = 65L
    }
}
