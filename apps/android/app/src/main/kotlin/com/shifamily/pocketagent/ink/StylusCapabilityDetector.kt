package com.shifamily.pocketagent.ink

import android.content.Context
import android.hardware.input.InputManager
import android.view.InputDevice
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext

/**
 * Detects active or paired Android stylus hardware (S Pen, Pixel Tablet USI stylus,
 * OnePlus Stylo, or Bluetooth stylus) via [InputManager].
 */
object StylusCapabilityDetector {
    fun hasStylusHardware(context: Context): Boolean {
        val inputManager = context.getSystemService(Context.INPUT_SERVICE) as? InputManager ?: return false
        return try {
            inputManager.inputDeviceIds.any { id ->
                val device = inputManager.getInputDevice(id) ?: return@any false
                device.supportsSource(InputDevice.SOURCE_STYLUS) ||
                    device.supportsSource(InputDevice.SOURCE_BLUETOOTH_STYLUS)
            }
        } catch (_: Exception) {
            false
        }
    }
}

/**
 * Reactively observes [InputManager] device additions/removals so pairing or attaching a
 * stylus updates `capabilities.pencilKit` live without reloading the WebView.
 */
@Composable
fun rememberHasStylusHardware(): Boolean {
    val context = LocalContext.current
    var hasStylus by remember(context) {
        mutableStateOf(StylusCapabilityDetector.hasStylusHardware(context))
    }

    DisposableEffect(context) {
        val inputManager = context.getSystemService(Context.INPUT_SERVICE) as? InputManager
        if (inputManager == null) {
            onDispose { }
        } else {
            val listener = object : InputManager.InputDeviceListener {
                override fun onInputDeviceAdded(deviceId: Int) {
                    hasStylus = StylusCapabilityDetector.hasStylusHardware(context)
                }

                override fun onInputDeviceRemoved(deviceId: Int) {
                    hasStylus = StylusCapabilityDetector.hasStylusHardware(context)
                }

                override fun onInputDeviceChanged(deviceId: Int) {
                    hasStylus = StylusCapabilityDetector.hasStylusHardware(context)
                }
            }
            inputManager.registerInputDeviceListener(listener, null)
            onDispose {
                inputManager.unregisterInputDeviceListener(listener)
            }
        }
    }

    return hasStylus
}
