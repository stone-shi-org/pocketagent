package com.shifamily.pocketagent.offline

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy

/**
 * WorkManager [CoroutineWorker] flushing queued Knowledge Studio mastery updates to
 * `PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery` when connectivity returns
 * (`NetworkType.CONNECTED`) and App Lock is unlocked (`PA-379`).
 *
 * Parked `409 version_conflict` updates are never auto-overwritten; they remain parked
 * until explicit user confirmation in `OfflineReaderScreen`.
 */
class OfflineStudySyncWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? PocketAgentApplication ?: return Result.success()
        val isAppLockEnabled = app.appLockManager.isEnabled
        val isAppLocked = app.appLockManager.isLocked
        if (!AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled, isAppLocked)) {
            return Result.success()
        }
        val outcome = app.offlineNotesCoordinator.flushAllConfiguredProfiles(isLocked = isAppLocked)
        return if (outcome.shouldRetryLater) Result.retry() else Result.success()
    }
}
