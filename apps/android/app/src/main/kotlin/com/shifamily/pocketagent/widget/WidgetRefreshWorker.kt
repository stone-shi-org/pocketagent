package com.shifamily.pocketagent.widget

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.shifamily.pocketagent.PocketAgentApplication

/** Background WorkManager worker refreshing counts-only Jetpack Glance widgets. */
class WidgetRefreshWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? PocketAgentApplication ?: return Result.success()
        app.widgetCoordinator.refreshNow(force = true)
        return Result.success()
    }
}
