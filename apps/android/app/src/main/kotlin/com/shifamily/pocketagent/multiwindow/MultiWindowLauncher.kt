package com.shifamily.pocketagent.multiwindow

import android.app.Activity
import android.content.Intent
import com.shifamily.pocketagent.BreakoutActivity
import com.shifamily.pocketagent.core.AppLockGatedEvent
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.WindowLaunchRequest

/**
 * Launches Notes/Ink Breakouts and Agent sessions in adjacent Android Split-Screen windows
 * (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`)
 * on tablets and unfolded foldables.
 */
object MultiWindowLauncher {
    const val EXTRA_PROFILE_ID = "com.shifamily.pocketagent.extra.PROFILE_ID"
    const val EXTRA_TARGET_URL = "com.shifamily.pocketagent.extra.TARGET_URL"
    const val EXTRA_IS_BREAKOUT = "com.shifamily.pocketagent.extra.IS_BREAKOUT"

    fun launchAdjacentWindow(
        activity: Activity,
        request: WindowLaunchRequest,
        originGuard: OriginGuard?,
        isLocked: Boolean,
    ): Boolean {
        if (!AppLockPolicy.allows(AppLockGatedEvent.WINDOW_CREATION, isLocked = isLocked)) {
            return false
        }
        if (originGuard == null || !originGuard.isSameOriginNavigation(request.urlString)) {
            return false
        }
        val intent = Intent(activity, BreakoutActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT or
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_MULTIPLE_TASK,
            )
            putExtra(EXTRA_PROFILE_ID, request.profileId)
            putExtra(EXTRA_TARGET_URL, request.urlString)
            putExtra(EXTRA_IS_BREAKOUT, request.isBreakout)
        }
        return try {
            (activity.applicationContext as? com.shifamily.pocketagent.PocketAgentApplication)
                ?.appLockManager
                ?.markOneShotExternalActivityLaunched()
            activity.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }
}
