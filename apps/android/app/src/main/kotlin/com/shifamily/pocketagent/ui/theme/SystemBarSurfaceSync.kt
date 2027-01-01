package com.shifamily.pocketagent.ui.theme

import android.app.Activity
import android.os.Build
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowInsetsControllerCompat
import com.shifamily.pocketagent.core.ThemeSurfacePayload

/**
 * Synchronizes Android edge-to-edge system status bar & navigation bar icon polarity
 * (`WindowInsetsControllerCompat`) and window decor background with the active
 * [ThemeSurfacePayload] (`#ffffff` light Chat/Notes vs `#111318` dark wide shell vs
 * `#0b0e13` dark PTY terminal).
 *
 * Reads `LocalConfiguration.current.uiMode` so runtime system Dark/Light theme flips
 * immediately re-apply the intended icon polarity (including keeping dark icons on
 * light-only compact phones when system Dark Mode is toggled).
 */
@Composable
fun SystemBarSurfaceSyncEffect(
    activity: Activity,
    effectiveSurface: ThemeSurfacePayload,
) {
    val view = LocalView.current
    val uiMode = LocalConfiguration.current.uiMode
    val useDarkIcons = effectiveSurface.prefersDarkSystemBarIcons
    val bgArgb = effectiveSurface.rgb.argbInt

    fun applyBarAppearance() {
        val window = activity.window ?: return
        val insetsController = WindowInsetsControllerCompat(window, view)
        insetsController.isAppearanceLightStatusBars = useDarkIcons
        insetsController.isAppearanceLightNavigationBars = useDarkIcons
        window.decorView.setBackgroundColor(bgArgb)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
    }

    SideEffect { applyBarAppearance() }
    LaunchedEffect(view, useDarkIcons, bgArgb, uiMode) { applyBarAppearance() }
}
