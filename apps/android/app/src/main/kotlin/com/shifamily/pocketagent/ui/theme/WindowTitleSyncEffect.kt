package com.shifamily.pocketagent.ui.theme

import android.app.Activity
import android.app.ActivityManager
import android.os.Build
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import com.shifamily.pocketagent.core.WindowTitlePayload

/**
 * Applies [WindowTitlePayload] to Android's Recents / multi-window `ActivityManager.TaskDescription`
 * and `Activity.title` (PA-377).
 *
 * Callers must pass the already-redacted effective payload from `WindowTitleStateMachine` so
 * locked and logged-out Recents entries ALWAYS display `"PocketAgent"`.
 */
fun applyWindowTaskTitle(activity: Activity, effectiveTitle: WindowTitlePayload) {
    val label = effectiveTitle.formatTaskLabel()
    if (activity.title?.toString() != label) {
        activity.title = label
    }
    try {
        val description = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ActivityManager.TaskDescription.Builder()
                .setLabel(label)
                .build()
        } else {
            @Suppress("DEPRECATION")
            ActivityManager.TaskDescription(label)
        }
        activity.setTaskDescription(description)
    } catch (_: Exception) {
        // Best-effort OS metadata sync.
    }
}

@Composable
fun WindowTitleSyncEffect(
    activity: Activity,
    effectiveTitle: WindowTitlePayload,
) {
    SideEffect {
        applyWindowTaskTitle(activity, effectiveTitle)
    }
}
