package com.shifamily.pocketagent.meeting

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.shifamily.pocketagent.PocketAgentApplication

/**
 * WorkManager [CoroutineWorker] sequentially transcoding staged meeting audio chunks to
 * 16 kHz mono PCM16, uploading to `POST /api/voice/transcribe`, stitching timestamped
 * Markdown into Notes, and deleting local audio immediately upon confirmed save (`PA-389`).
 *
 * Respects `AppLockPolicy` and `UserManager.isUserUnlocked`; returns `Result.retry()` when
 * temporarily blocked by lock or transient connectivity errors without deleting local audio.
 */
class MeetingUploadWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? PocketAgentApplication ?: return Result.success()
        val outcome = app.meetingRecorderCoordinator.runWorkManagerUploadPass()
        return if (outcome.shouldRetryLater) Result.retry() else Result.success()
    }
}
