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
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.FoldingFeatureOrientation
import com.shifamily.pocketagent.core.FoldingFeatureSnapshot
import com.shifamily.pocketagent.core.FoldingFeatureState

/**
 * Process-scoped memory of whether this device has ever emitted a Jetpack `FoldingFeature`
 * so closing a foldable (when `displayFeatures` becomes empty) is classified as `FOLD_CLOSED`
 * rather than losing foldable awareness.
 */
object FoldableDeviceTracker {
    @Volatile
    var hasObservedFoldingFeature: Boolean = false
}

/**
 * Observes Jetpack WindowManager `WindowInfoTracker` (`FoldingFeature`) and
 * `WindowMetricsCalculator` (current & maximum display metrics) to classify
 * `pixel` / `fold` (`closed`, `open`, `half`-opened tabletop/book) / `tablet` layouts
 * and expose `supportsMultiWindow` (`capabilities.multiWindow`) live without WebView reload.
 */
@Composable
fun rememberDeviceLayoutProfile(): DeviceLayoutProfile {
    val context = LocalContext.current
    val activity = context as? Activity
    val configuration = LocalConfiguration.current
    val density = LocalDensity.current

    var foldingFeature by remember { mutableStateOf<FoldingFeatureSnapshot?>(null) }

    LaunchedEffect(activity) {
        if (activity == null) return@LaunchedEffect
        WindowInfoTracker.getOrCreate(activity)
            .windowLayoutInfo(activity)
            .collect { layoutInfo ->
                val fold = layoutInfo.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
                if (fold != null) {
                    FoldableDeviceTracker.hasObservedFoldingFeature = true
                    val state = when (fold.state) {
                        FoldingFeature.State.HALF_OPENED -> FoldingFeatureState.HALF_OPENED
                        else -> FoldingFeatureState.FLAT
                    }
                    val orientation = when (fold.orientation) {
                        FoldingFeature.Orientation.HORIZONTAL -> FoldingFeatureOrientation.HORIZONTAL
                        else -> FoldingFeatureOrientation.VERTICAL
                    }
                    val hingeTopDp = (fold.bounds.top / density.density).toInt().coerceAtLeast(0)
                    val hingeBottomDp = (fold.bounds.bottom / density.density).toInt().coerceAtLeast(hingeTopDp)
                    val hingeLeftDp = (fold.bounds.left / density.density).toInt().coerceAtLeast(0)
                    val hingeRightDp = (fold.bounds.right / density.density).toInt().coerceAtLeast(hingeLeftDp)
                    foldingFeature = FoldingFeatureSnapshot(
                        state = state,
                        orientation = orientation,
                        isSeparating = fold.isSeparating,
                        hingeTopDp = hingeTopDp,
                        hingeBottomDp = hingeBottomDp,
                        hingeLeftDp = hingeLeftDp,
                        hingeRightDp = hingeRightDp,
                    )
                } else {
                    foldingFeature = null
                }
            }
    }

    val metrics = remember(
        activity,
        configuration.screenWidthDp,
        configuration.screenHeightDp,
        configuration.orientation,
        density.density,
    ) {
        if (activity != null) {
            val calc = WindowMetricsCalculator.getOrCreate()
            val currentBounds = calc.computeCurrentWindowMetrics(activity).bounds
            val maxBounds = calc.computeMaximumWindowMetrics(activity).bounds
            val curW = (currentBounds.width() / density.density).toInt()
            val curH = (currentBounds.height() / density.density).toInt()
            val maxW = (maxBounds.width() / density.density).toInt()
            val maxH = (maxBounds.height() / density.density).toInt()
            intArrayOf(curW, curH, maxW, maxH)
        } else {
            intArrayOf(
                configuration.screenWidthDp,
                configuration.screenHeightDp,
                configuration.screenWidthDp,
                configuration.screenHeightDp,
            )
        }
    }

    return DeviceLayoutClassifier.classify(
        windowWidthDp = metrics[0],
        windowHeightDp = metrics[1],
        maxDisplayWidthDp = metrics[2],
        maxDisplayHeightDp = metrics[3],
        foldingFeature = foldingFeature,
        isInMultiWindowMode = activity?.isInMultiWindowMode == true,
        hasObservedFoldingFeature = FoldableDeviceTracker.hasObservedFoldingFeature,
    )
}
