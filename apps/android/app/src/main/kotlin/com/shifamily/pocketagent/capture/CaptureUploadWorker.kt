package com.shifamily.pocketagent.capture

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.shifamily.pocketagent.PocketAgentApplication

/**
 * WorkManager [CoroutineWorker] draining [OfflineCaptureQueueStore] whenever network
 * connectivity (`NetworkType.CONNECTED`) is available — guaranteed to survive app kill
 * and device reboot.
 */
class CaptureUploadWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? PocketAgentApplication ?: return Result.success()
        val outcome = app.captureQueueCoordinator.flushAllConfiguredProfiles()
        return when {
            outcome.shouldRetryLater -> Result.retry()
            else -> Result.success()
        }
    }
}
