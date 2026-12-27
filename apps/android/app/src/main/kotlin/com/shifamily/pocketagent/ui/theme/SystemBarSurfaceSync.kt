package com.shifamily.pocketagent.ui.theme

import android.app.Activity
import android.os.Build
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowInsetsControllerCompat
import com.shifamily.pocketagent.core.ThemeSurfacePayload

/**
 * Synchronizes Android edge-to-edge system status bar & navigation bar icon polarity
 * (`WindowInsetsControllerCompat`) and window decor background with the active
 * [ThemeSurfacePayload] (`#ffffff` light Chat/Notes vs `#0b0e13` dark PTY terminal).
 */
@Composable
fun SystemBarSurfaceSyncEffect(
    activity: Activity,
    effectiveSurface: ThemeSurfacePayload,
) {
    val view = LocalView.current
    val useDarkIcons = effectiveSurface.prefersDarkSystemBarIcons
    val bgArgb = effectiveSurface.rgb.argbInt

    SideEffect {
        val window = activity.window ?: return@SideEffect
        val insetsController = WindowInsetsControllerCompat(window, view)
        insetsController.isAppearanceLightStatusBars = useDarkIcons
        insetsController.isAppearanceLightNavigationBars = useDarkIcons
        window.decorView.setBackgroundColor(bgArgb)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
    }
}
