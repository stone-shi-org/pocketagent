package com.shifamily.pocketagent.ui.layout

import android.app.Activity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowMetricsCalculator
import com.shifamily.pocketagent.core.BridgePlatform

enum class FoldingPosture {
    NONE,
    HALF_OPENED,
    FLAT_OPEN,
}

/**
 * Live responsive form-factor metadata computed from Jetpack WindowManager metrics
 * across phones, closed/half-opened/unfolded foldables, and tablets.
 */
data class DeviceFormFactor(
    val windowWidthDp: Int,
    val windowHeightDp: Int,
    val foldingPosture: FoldingPosture,
) {
    /** Matches Material 3 Medium/Expanded width breakpoint (`>= 600dp`). */
    val isTabletOrExpanded: Boolean
        get() = windowWidthDp >= 600

    /** Platform advertised to `window.__pocketAgentNative.platform` and root CSS classes. */
    val bridgePlatform: BridgePlatform
        get() = if (isTabletOrExpanded) BridgePlatform.ANDROID_TABLET else BridgePlatform.ANDROID
}

@Composable
fun rememberDeviceFormFactor(): DeviceFormFactor {
    val context = LocalContext.current
    val activity = context as? Activity
    val configuration = LocalConfiguration.current
    val density = LocalDensity.current

    var foldingPosture by remember { mutableStateOf(FoldingPosture.NONE) }

    LaunchedEffect(activity) {
        if (activity == null) return@LaunchedEffect
        WindowInfoTracker.getOrCreate(activity)
            .windowLayoutInfo(activity)
            .collect { layoutInfo ->
                val fold = layoutInfo.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
                foldingPosture = when (fold?.state) {
                    FoldingFeature.State.HALF_OPENED -> FoldingPosture.HALF_OPENED
                    FoldingFeature.State.FLAT -> FoldingPosture.FLAT_OPEN
                    else -> FoldingPosture.NONE
                }
            }
    }

    val (widthDp, heightDp) = remember(activity, configuration.screenWidthDp, configuration.screenHeightDp, density.density) {
        if (activity != null) {
            val bounds = WindowMetricsCalculator.getOrCreate().computeCurrentWindowMetrics(activity).bounds
            val wDp = (bounds.width() / density.density).toInt()
            val hDp = (bounds.height() / density.density).toInt()
            wDp to hDp
        } else {
            configuration.screenWidthDp to configuration.screenHeightDp
        }
    }

    return DeviceFormFactor(
        windowWidthDp = widthDp,
        windowHeightDp = heightDp,
        foldingPosture = foldingPosture,
    )
}
