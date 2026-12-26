package com.shifamily.pocketagent.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.core.AudioFocusLeaseTracker
import com.shifamily.pocketagent.core.AudioFocusTransition

/**
 * Process-scoped Android `AudioFocusRequest` and voice-communication routing coordinator.
 *
 * - Ref-counts active `audioSession` leases across `MainActivity`, `BreakoutActivity`, and
 *   future native voice subsystems via [AudioFocusLeaseTracker].
 * - Requests transient voice-communication focus (`USAGE_VOICE_COMMUNICATION` /
 *   `CONTENT_TYPE_SPEECH`) and routes communication audio to Bluetooth LE Audio, Bluetooth SCO,
 *   USB/wired headset, or built-in speaker via API 31+ `setCommunicationDevice`.
 * - Remains completely inactive while idle and cleanly abandons focus + clears communication
 *   device on last release, window teardown, or App Lock activation.
 */
class AudioFocusManager(context: Context) {
    private val appContext = context.applicationContext
    private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val tracker = AudioFocusLeaseTracker()

    private var activeFocusRequest: AudioFocusRequest? = null
    private var commDeviceListener: AudioManager.OnCommunicationDeviceChangedListener? = null

    val isAudioActive: Boolean
        get() = tracker.isActive

    val activeLeaseCount: Int
        get() = tracker.activeLeaseCount

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                // Permanent focus loss (e.g., incoming call or another voice app): restore mode cleanly.
                deactivateHardwareSession()
            }

            AudioManager.AUDIOFOCUS_GAIN -> {
                if (tracker.isActive) {
                    selectPreferredCommunicationDevice()
                }
            }
        }
    }

    /** Idempotently activates or releases a WebView window's voice audio lease. */
    fun setWebVoiceActive(instanceId: String, active: Boolean) {
        applyTransition(tracker.setWebVoiceActive(instanceId = instanceId, active = active))
    }

    /** Acquires a ref-counted lease for `leaseId`. */
    fun acquire(leaseId: String) {
        applyTransition(tracker.acquireLease(leaseId))
    }

    /** Releases a ref-counted lease for `leaseId`. */
    fun release(leaseId: String) {
        applyTransition(tracker.releaseLease(leaseId))
    }

    /** Releases all audio leases owned by a torn-down Activity / WebView window. */
    fun releaseInstance(instanceId: String) {
        applyTransition(tracker.releaseInstance(instanceId))
    }

    /** Immediately releases every active audio lease and abandons AudioFocus (called on App Lock). */
    fun releaseAll() {
        applyTransition(tracker.releaseAll())
    }

    private fun applyTransition(transition: AudioFocusTransition) {
        when (transition) {
            AudioFocusTransition.ACTIVATE -> activateHardwareSession()
            AudioFocusTransition.DEACTIVATE -> deactivateHardwareSession()
            AudioFocusTransition.NO_CHANGE -> Unit
        }
    }

    private fun activateHardwareSession() {
        val am = audioManager ?: return
        try {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(false)
                .setWillPauseWhenDucked(false)
                .setOnAudioFocusChangeListener(focusChangeListener, mainHandler)
                .build()
            activeFocusRequest = request
            am.requestAudioFocus(request)
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            registerCommunicationDeviceListener(am)
            selectPreferredCommunicationDevice()
        } catch (_: Exception) {
            // Audio hardware or routing APIs may be unavailable on minimal/headless emulators.
        }
    }

    private fun deactivateHardwareSession() {
        val am = audioManager ?: return
        try {
            unregisterCommunicationDeviceListener(am)
            am.clearCommunicationDevice()
            am.mode = AudioManager.MODE_NORMAL
            activeFocusRequest?.let { req ->
                am.abandonAudioFocusRequest(req)
            }
            activeFocusRequest = null
        } catch (_: Exception) {
            activeFocusRequest = null
        }
    }

    private fun registerCommunicationDeviceListener(am: AudioManager) {
        if (commDeviceListener != null) return
        val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
            if (tracker.isActive && device == null) {
                selectPreferredCommunicationDevice()
            }
        }
        try {
            am.addOnCommunicationDeviceChangedListener(
                ContextCompat.getMainExecutor(appContext),
                listener,
            )
            commDeviceListener = listener
        } catch (_: Exception) {
        }
    }

    private fun unregisterCommunicationDeviceListener(am: AudioManager) {
        val listener = commDeviceListener ?: return
        commDeviceListener = null
        try {
            am.removeOnCommunicationDeviceChangedListener(listener)
        } catch (_: Exception) {
        }
    }

    private fun selectPreferredCommunicationDevice() {
        val am = audioManager ?: return
        try {
            val devices = am.availableCommunicationDevices
            if (devices.isEmpty()) return
            val preferred = pickPreferredDevice(devices) ?: return
            am.setCommunicationDevice(preferred)
        } catch (_: Exception) {
            // Ignore routing failures when no matching communication endpoint exists.
        }
    }

    private fun pickPreferredDevice(devices: List<AudioDeviceInfo>): AudioDeviceInfo? {
        val priorityOrder = intArrayOf(
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )
        for (type in priorityOrder) {
            devices.firstOrNull { it.type == type }?.let { return it }
        }
        return devices.firstOrNull()
    }
}
