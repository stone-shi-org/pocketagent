package com.shifamily.pocketagent.ui.layout

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.hardware.input.InputManager
import android.view.Display
import android.view.InputDevice
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.ExternalDisplayBoundsInput
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.ExternalDisplayScalingMetrics
import kotlin.math.abs

/**
 * Observes external monitor attachment (`displayId != DEFAULT_DISPLAY`), Samsung DeX /
 * Android Desktop Mode configuration, and connected mouse/trackpad/stylus hardware to compute
 * bounded window & font scaling metrics via `:core`'s [ExternalDisplayLayout] (`PA-385`).
 */
@Composable
fun rememberExternalDisplayMetrics(
    layoutProfile: DeviceLayoutProfile,
): ExternalDisplayScalingMetrics {
    val context = LocalContext.current
    val activity = context as? Activity
    val configuration = LocalConfiguration.current
    val density = LocalDensity.current

    var hasPointerHardware by remember(context) {
        mutableStateOf(hasAttachedPointerDevice(context))
    }

    DisposableEffect(context) {
        val inputManager = context.getSystemService(Context.INPUT_SERVICE) as? InputManager
        val listener = object : InputManager.InputDeviceListener {
            override fun onInputDeviceAdded(deviceId: Int) {
                hasPointerHardware = hasAttachedPointerDevice(context)
            }

            override fun onInputDeviceRemoved(deviceId: Int) {
                hasPointerHardware = hasAttachedPointerDevice(context)
            }

            override fun onInputDeviceChanged(deviceId: Int) {
                hasPointerHardware = hasAttachedPointerDevice(context)
            }
        }
        try {
            inputManager?.registerInputDeviceListener(listener, null)
        } catch (_: Exception) {
        }
        onDispose {
            try {
                inputManager?.unregisterInputDeviceListener(listener)
            } catch (_: Exception) {
            }
        }
    }

    val isExternalDisplay = remember(activity, configuration.screenWidthDp, configuration.screenHeightDp) {
        val displayId = try {
            activity?.display?.displayId
        } catch (_: Exception) {
            null
        }
        displayId != null && displayId != Display.DEFAULT_DISPLAY
    }

    val isDeXMode = remember(configuration.uiMode, configuration) {
        detectSamsungDeXOrDeskMode(configuration)
    }

    val isDesktopOrFreeform = remember(
        activity,
        isDeXMode,
        isExternalDisplay,
        layoutProfile.isInMultiWindowMode,
        layoutProfile.maxDisplayWidthDp,
    ) {
        isDeXMode ||
            isExternalDisplay ||
            (layoutProfile.isInMultiWindowMode &&
                layoutProfile.maxDisplayWidthDp >= ExternalDisplayLayout.WIDE_EXTERNAL_WIDTH_DP)
    }

    return remember(
        layoutProfile,
        configuration.densityDpi,
        density.fontScale,
        isExternalDisplay,
        isDeXMode,
        isDesktopOrFreeform,
        hasPointerHardware,
    ) {
        ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = layoutProfile.windowWidthDp,
                windowHeightDp = layoutProfile.windowHeightDp,
                maxDisplayWidthDp = layoutProfile.maxDisplayWidthDp,
                maxDisplayHeightDp = layoutProfile.maxDisplayHeightDp,
                densityDpi = configuration.densityDpi,
                fontScale = density.fontScale,
                layoutKind = layoutProfile.layoutKind,
                isExternalDisplay = isExternalDisplay,
                isDesktopOrFreeformMode = isDesktopOrFreeform,
                isDeXMode = isDeXMode,
                hasPointerHardware = hasPointerHardware,
            ),
        )
    }
}

/**
 * Applies bounded [ExternalDisplayScalingMetrics.effectiveFontScale] via `LocalDensity` so
 * Samsung DeX, Android Desktop Mode, and external HDMI/USB-C monitors never suffer from
 * runaway font inflation or microscopic unreadable chrome.
 */
@Composable
fun ExternalDisplayScaleWrapper(
    metrics: ExternalDisplayScalingMetrics,
    content: @Composable () -> Unit,
) {
    val currentDensity = LocalDensity.current
    val clampedFontScale = metrics.effectiveFontScale
    if (abs(currentDensity.fontScale - clampedFontScale) > 0.005f) {
        val adjusted = remember(currentDensity.density, clampedFontScale) {
            Density(density = currentDensity.density, fontScale = clampedFontScale)
        }
        CompositionLocalProvider(LocalDensity provides adjusted) {
            content()
        }
    } else {
        content()
    }
}

private fun detectSamsungDeXOrDeskMode(configuration: Configuration): Boolean {
    val uiModeType = configuration.uiMode and Configuration.UI_MODE_TYPE_MASK
    if (uiModeType == Configuration.UI_MODE_TYPE_DESK) {
        return true
    }
    // Samsung DeX exposes `semDesktopModeEnabled == 1` on Configuration on Galaxy devices.
    return try {
        val field = configuration.javaClass.getField("semDesktopModeEnabled")
        val enabledFlag = try {
            configuration.javaClass.getField("SEM_DESKTOP_MODE_ENABLED").getInt(null)
        } catch (_: Exception) {
            1
        }
        field.getInt(configuration) == enabledFlag
    } catch (_: Exception) {
        false
    }
}

private fun hasAttachedPointerDevice(context: Context): Boolean {
    val inputManager = context.getSystemService(Context.INPUT_SERVICE) as? InputManager ?: return false
    return try {
        inputManager.inputDeviceIds.any { id ->
            val device = inputManager.getInputDevice(id) ?: return@any false
            if (device.isVirtual) return@any false
            val sources = device.sources
            (sources and InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE ||
                (sources and InputDevice.SOURCE_TOUCHPAD) == InputDevice.SOURCE_TOUCHPAD ||
                (sources and InputDevice.SOURCE_STYLUS) == InputDevice.SOURCE_STYLUS ||
                (sources and InputDevice.SOURCE_BLUETOOTH_STYLUS) == InputDevice.SOURCE_BLUETOOTH_STYLUS
        }
    } catch (_: Exception) {
        false
    }
}
