package com.shifamily.pocketagent.multiwindow

import android.app.Activity
import android.content.Intent
import com.shifamily.pocketagent.BreakoutActivity
import com.shifamily.pocketagent.core.AppLockGatedEvent
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DesktopWindowLaunchTarget
import com.shifamily.pocketagent.core.DesktopWindowRole
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WindowLaunchRequest

/**
 * Launches Notes/Ink Breakouts, Agent sessions, and independent Desktop Mode / Samsung DeX /
 * ChromeOS windows (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`)
 * on tablets, unfolded foldables, and external/freeform displays (`PA-369`, `PA-390`).
 */
object MultiWindowLauncher {
    const val EXTRA_PROFILE_ID = "com.shifamily.pocketagent.extra.PROFILE_ID"
    const val EXTRA_TARGET_URL = "com.shifamily.pocketagent.extra.TARGET_URL"
    const val EXTRA_IS_BREAKOUT = "com.shifamily.pocketagent.extra.IS_BREAKOUT"
    const val EXTRA_WINDOW_ROLE = "com.shifamily.pocketagent.extra.WINDOW_ROLE"

    fun launchAdjacentWindow(
        activity: Activity,
        request: WindowLaunchRequest,
        originGuard: OriginGuard?,
        isLocked: Boolean,
        role: DesktopWindowRole = DesktopWindowRole.CUSTOM,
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
            putExtra(EXTRA_WINDOW_ROLE, role.wireValue)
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

    /**
     * Opens a new independent resizable PocketAgent window (`Notes`, `Terminal`, `Agents`,
     * `Hub`, or `Current Page`) for side-by-side multitasking on tablets, DeX, and ChromeOS (`PA-390`).
     */
    fun launchIndependentWindow(
        activity: Activity,
        target: DesktopWindowLaunchTarget,
        profile: ServerProfile,
        currentUrl: String?,
        originGuard: OriginGuard?,
        isLocked: Boolean,
    ): Boolean {
        val request = DesktopChromePolicy.resolveLaunchRequest(
            target = target,
            profile = profile,
            currentUrl = currentUrl,
            originGuard = originGuard,
            isLocked = isLocked,
        ) ?: return false
        val effectiveGuard = originGuard ?: OriginGuard.fromUrlString(profile.urlString)
        return launchAdjacentWindow(
            activity = activity,
            request = request,
            originGuard = effectiveGuard,
            isLocked = isLocked,
            role = target.role,
        )
    }
}
