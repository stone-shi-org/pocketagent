package com.shifamily.pocketagent.audio

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.core.AudioFocusLeaseTracker
import com.shifamily.pocketagent.core.AudioFocusTransition
import com.shifamily.pocketagent.core.AudioMicLeaseAcquireResult
import com.shifamily.pocketagent.core.AudioMicOwnerKind
import com.shifamily.pocketagent.core.AudioMicOwnershipState
import com.shifamily.pocketagent.core.AudioSessionLeasePolicy
import com.shifamily.pocketagent.core.AudioSessionLeaseSnapshot
import com.shifamily.pocketagent.core.NativeRemoteMediaCommand
import com.shifamily.pocketagent.core.SpokenCueAudioRouteKind
import com.shifamily.pocketagent.core.VoiceNowPlayingSnapshot
import java.util.UUID

/**
 * Process-scoped Android `AudioFocusRequest`, single-mic arbitration, communication-device
 * routing, and `MediaSession` Bluetooth earbud controls coordinator (PA-369 / PA-375 / PA-383).
 *
 * - Ref-counts active `audioSession` leases across `MainActivity`, `BreakoutActivity`, and
 *   native capture subsystems (`VoiceMemoRecorder`, `OnDeviceSpeechRecognizer`) via
 *   [AudioFocusLeaseTracker] and [AudioMicOwnershipState].
 * - Requests transient voice-communication focus (`USAGE_VOICE_COMMUNICATION` /
 *   `CONTENT_TYPE_SPEECH`) and routes communication audio to Bluetooth LE Audio, Bluetooth SCO,
 *   USB/wired headset, or built-in speaker strictly for web voice leases
 *   ([AudioSessionLeasePolicy.shouldManageCommunicationRouting]).
 * - Creates and activates a platform [MediaSession] exposing `COMMAND_PLAY_PAUSE`
 *   (`ACTION_PLAY_PAUSE | ACTION_PLAY | ACTION_PAUSE`) and `COMMAND_STOP` (`ACTION_STOP`)
 *   strictly while a web voice lease is held, publishing only fixed generic metadata
 *   (never transcripts, prompts, or secrets) and clearing/releasing the [MediaSession]
 *   immediately on lease release, window teardown, or App Lock activation.
 * - Notifies registered observers (`SpokenCueService`) whenever any voice/mic lease starts
 *   so headphone spoken cues stop immediately without talking over active voice or dictation.
 */
class AudioFocusManager(context: Context) {
    private val appContext = context.applicationContext
    private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val tracker = AudioFocusLeaseTracker()
    private val sessionLock = Any()

    private var activeFocusRequest: AudioFocusRequest? = null
    private var commDeviceListener: AudioManager.OnCommunicationDeviceChangedListener? = null
    private var isWebHardwareSessionActive: Boolean = false

    private val leaseOrder = mutableListOf<String>()
    private val remoteCommandHandlers = LinkedHashMap<String, (NativeRemoteMediaCommand) -> Unit>()
    private val nowPlayingByInstance = LinkedHashMap<String, VoiceNowPlayingSnapshot>()
    private val voiceLeaseStartedObservers = LinkedHashMap<String, () -> Unit>()
    private var mediaSession: MediaSession? = null

    val isAudioActive: Boolean
        get() = tracker.isActive

    val hasWebVoiceLease: Boolean
        get() = tracker.hasWebVoiceLease

    val activeLeaseCount: Int
        get() = tracker.activeLeaseCount

    val isMicBusy: Boolean
        get() = tracker.isMicBusy

    val activeMicOwner: AudioMicOwnerKind?
        get() = tracker.activeMicOwner

    val currentMicOwnershipState: AudioMicOwnershipState
        get() = tracker.currentMicOwnershipState

    val leaseSnapshot: AudioSessionLeaseSnapshot
        get() = tracker.leaseSnapshot

    val isMediaSessionActive: Boolean
        get() = synchronized(sessionLock) { mediaSession?.isActive == true }

    /** Generic audio route label for expanded VoiceHUD (never exposes device names or MACs). */
    val currentOutputRouteLabel: String
        get() {
            val am = audioManager ?: return "Speaker"
            return try {
                when (am.communicationDevice?.type) {
                    AudioDeviceInfo.TYPE_BLE_HEADSET -> "Bluetooth LE"
                    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
                    -> "Bluetooth"

                    AudioDeviceInfo.TYPE_USB_HEADSET,
                    AudioDeviceInfo.TYPE_WIRED_HEADSET,
                    AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                    -> "Headset"

                    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Earpiece"
                    else -> "Speaker"
                }
            } catch (_: Exception) {
                "Speaker"
            }
        }

    /**
     * Classifies connected Android audio output devices (`AudioManager.GET_DEVICES_OUTPUTS`)
     * into pure-JVM [SpokenCueAudioRouteKind] entries for strict headphone-only spoken cue gating.
     */
    fun currentOutputRouteKinds(): List<SpokenCueAudioRouteKind> {
        val am = audioManager ?: return emptyList()
        return try {
            am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { device ->
                classifyOutputDeviceType(device.type)
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Registers a callback invoked whenever any voice, voice-memo, or on-device dictation
     * lease starts so `SpokenCueService` silences in-flight announcements immediately.
     */
    fun registerVoiceLeaseStartedObserver(callback: () -> Unit): String {
        val token = UUID.randomUUID().toString()
        synchronized(sessionLock) {
            voiceLeaseStartedObservers[token] = callback
        }
        return token
    }

    fun unregisterVoiceLeaseStartedObserver(token: String) {
        synchronized(sessionLock) {
            voiceLeaseStartedObservers.remove(token)
        }
    }

    private fun notifyVoiceLeaseStarted() {
        val callbacks = synchronized(sessionLock) {
            voiceLeaseStartedObservers.values.toList()
        }
        for (cb in callbacks) {
            try {
                cb()
            } catch (_: Exception) {
            }
        }
    }

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                // Permanent focus loss (e.g., incoming call or another voice app): restore mode cleanly.
                deactivateHardwareSession()
            }

            AudioManager.AUDIOFOCUS_GAIN -> {
                if (AudioSessionLeasePolicy.shouldManageCommunicationRouting(tracker.leaseSnapshot)) {
                    selectPreferredCommunicationDevice()
                }
            }
        }
    }

    /** Registers a window-scoped handler for Bluetooth / Lock Screen `MediaSession` commands. */
    fun registerRemoteCommandHandler(
        instanceId: String,
        handler: (NativeRemoteMediaCommand) -> Unit,
    ) {
        synchronized(sessionLock) {
            remoteCommandHandlers[instanceId] = handler
        }
    }

    /** Unregisters a torn-down window's remote command handler and cached Now Playing snapshot. */
    fun unregisterRemoteCommandHandler(instanceId: String) {
        synchronized(sessionLock) {
            remoteCommandHandlers.remove(instanceId)
            nowPlayingByInstance.remove(instanceId)
        }
    }

    /**
     * Acquires exclusive single-mic ownership for a native capture subsystem
     * ([AudioMicOwnerKind.VOICE_MEMO] or [AudioMicOwnerKind.ON_DEVICE_DICTATION]).
     *
     * Does NOT switch `AudioManager.mode` to `MODE_IN_COMMUNICATION` or activate `MediaSession`,
     * preventing conflicts with `SpeechRecognizer` and `MediaRecorder`.
     */
    fun acquireMicLease(
        ownerId: String,
        kind: AudioMicOwnerKind,
    ): AudioMicLeaseAcquireResult {
        val wasAnyActive = tracker.isActive
        val (result, _) = tracker.acquireMicLease(ownerId = ownerId, kind = kind)
        if (result.isAcquired && !wasAnyActive) {
            notifyVoiceLeaseStarted()
        }
        return result
    }

    /** Releases exclusive single-mic ownership held by [ownerId]. */
    fun releaseMicLease(ownerId: String): Boolean {
        val (released, _) = tracker.releaseMicLease(ownerId)
        return released
    }

    /** Idempotently activates or releases a WebView window's voice audio lease and MediaSession. */
    fun setWebVoiceActive(instanceId: String, active: Boolean) {
        val wasAnyActive = tracker.isActive
        val hadWebLease = tracker.hasWebVoiceLease
        synchronized(sessionLock) {
            leaseOrder.remove(instanceId)
            if (active) {
                leaseOrder.add(instanceId)
            } else {
                nowPlayingByInstance.remove(instanceId)
            }
        }
        tracker.setWebVoiceActive(instanceId = instanceId, active = active)
        val nowAnyActive = tracker.isActive
        val hasWebLeaseNow = tracker.hasWebVoiceLease

        if (!wasAnyActive && nowAnyActive) {
            notifyVoiceLeaseStarted()
        }
        if (!hadWebLease && hasWebLeaseNow) {
            activateHardwareSession()
            activateMediaSessionIfNeeded()
        } else if (hadWebLease && !hasWebLeaseNow) {
            deactivateMediaSession()
            deactivateHardwareSession()
        } else if (hasWebLeaseNow) {
            refreshMediaSessionMetadata()
        }
    }

    /**
     * Updates `MediaSession` Now Playing metadata & playback state strictly while `instanceId`
     * holds an active voice lease. Carries fixed generic labels only.
     */
    fun updateNowPlaying(instanceId: String, snapshot: VoiceNowPlayingSnapshot?) {
        val ownsLease = instanceId in tracker.activeWebVoiceInstances
        synchronized(sessionLock) {
            if (!ownsLease || snapshot == null) {
                nowPlayingByInstance.remove(instanceId)
            } else {
                nowPlayingByInstance[instanceId] = snapshot
            }
        }
        if (!AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot)) {
            deactivateMediaSession()
        } else {
            refreshMediaSessionMetadata()
        }
    }

    /** Acquires a ref-counted lease for `leaseId`. */
    fun acquire(leaseId: String) {
        val wasAnyActive = tracker.isActive
        val transition = tracker.acquireLease(leaseId)
        if (!wasAnyActive && tracker.isActive) {
            notifyVoiceLeaseStarted()
        }
        applyLegacyTransition(transition)
    }

    /** Releases a ref-counted lease for `leaseId`. */
    fun release(leaseId: String) {
        applyLegacyTransition(tracker.releaseLease(leaseId))
    }

    /** Releases all audio leases owned by a torn-down Activity / WebView window. */
    fun releaseInstance(instanceId: String) {
        val hadWebLease = tracker.hasWebVoiceLease
        synchronized(sessionLock) {
            leaseOrder.remove(instanceId)
            remoteCommandHandlers.remove(instanceId)
            nowPlayingByInstance.remove(instanceId)
        }
        val transition = tracker.releaseInstance(instanceId)
        if (hadWebLease && !tracker.hasWebVoiceLease) {
            deactivateMediaSession()
            deactivateHardwareSession()
        } else if (tracker.hasWebVoiceLease) {
            refreshMediaSessionMetadata()
        } else if (transition == AudioFocusTransition.DEACTIVATE) {
            deactivateHardwareSession()
        }
    }

    /**
     * Immediately releases every active audio & mic lease, abandons AudioFocus, and tears down
     * `MediaSession` (called on App Lock or process teardown).
     *
     * When [preserveMeetingRecorder] is `true`, an already-running `MEETING_RECORDER` foreground
     * recording keeps its mic lease safely while App Lock is active (`PA-389`).
     */
    fun releaseAll(preserveMeetingRecorder: Boolean = false) {
        synchronized(sessionLock) {
            leaseOrder.clear()
            nowPlayingByInstance.clear()
        }
        deactivateMediaSession()
        tracker.releaseAll(preserveMeetingRecorder = preserveMeetingRecorder)
        deactivateHardwareSession()
    }

    private fun activeOwnerInstanceId(): String? {
        val activeWeb = tracker.activeWebVoiceInstances
        if (activeWeb.isEmpty()) return null
        return synchronized(sessionLock) {
            leaseOrder.lastOrNull { it in activeWeb } ?: activeWeb.firstOrNull()
        }
    }

    private fun activateMediaSessionIfNeeded() {
        if (!AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot)) return
        mainHandler.post {
            if (!AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot)) return@post
            synchronized(sessionLock) {
                if (mediaSession == null) {
                    try {
                        val session = MediaSession(appContext, MEDIA_SESSION_TAG)
                        session.setCallback(buildMediaSessionCallback(), mainHandler)
                        session.isActive = true
                        mediaSession = session
                    } catch (_: Exception) {
                        mediaSession = null
                    }
                }
            }
            refreshMediaSessionMetadata()
        }
    }

    private fun refreshMediaSessionMetadata() {
        mainHandler.post {
            if (!AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot)) {
                deactivateMediaSessionNow()
                return@post
            }
            val ownerId = activeOwnerInstanceId()
            val snapshot = synchronized(sessionLock) {
                ownerId?.let { nowPlayingByInstance[it] }
            } ?: VoiceNowPlayingSnapshot(
                title = "PocketAgent Voice",
                subtitle = "PocketAgent · Live",
                playbackRate = 1.0,
                isLiveStream = true,
            )

            synchronized(sessionLock) {
                val session = mediaSession ?: return@synchronized
                try {
                    val metadata = MediaMetadata.Builder()
                        .putString(MediaMetadata.METADATA_KEY_TITLE, snapshot.title)
                        .putString(MediaMetadata.METADATA_KEY_ARTIST, snapshot.subtitle)
                        .putLong(MediaMetadata.METADATA_KEY_DURATION, -1L)
                        .build()
                    session.setMetadata(metadata)

                    val playbackState = PlaybackState.Builder()
                        .setActions(VOICE_MEDIA_ACTIONS)
                        .setState(
                            if (snapshot.isPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                            PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                            snapshot.playbackRate.toFloat(),
                        )
                        .build()
                    session.setPlaybackState(playbackState)
                    if (!session.isActive) {
                        session.isActive = true
                    }
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun deactivateMediaSession() {
        mainHandler.post {
            deactivateMediaSessionNow()
        }
    }

    private fun deactivateMediaSessionNow() {
        synchronized(sessionLock) {
            val session = mediaSession ?: return@synchronized
            mediaSession = null
            try {
                session.setPlaybackState(
                    PlaybackState.Builder()
                        .setActions(0L)
                        .setState(PlaybackState.STATE_STOPPED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 0f)
                        .build(),
                )
                session.setMetadata(null)
                session.setCallback(null)
                session.isActive = false
                session.release()
            } catch (_: Exception) {
            }
        }
    }

    private fun buildMediaSessionCallback(): MediaSession.Callback = object : MediaSession.Callback() {
        override fun onPlay() {
            dispatchRemoteCommand(NativeRemoteMediaCommand.PLAY)
        }

        override fun onPause() {
            dispatchRemoteCommand(NativeRemoteMediaCommand.PAUSE)
        }

        override fun onStop() {
            dispatchRemoteCommand(NativeRemoteMediaCommand.STOP)
        }

        override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
            val event: KeyEvent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
            } else {
                @Suppress("DEPRECATION")
                mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
            }
            if (event == null || event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) {
                return super.onMediaButtonEvent(mediaButtonIntent)
            }
            val mapped = when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                KeyEvent.KEYCODE_HEADSETHOOK,
                -> NativeRemoteMediaCommand.TOGGLE_PLAY_PAUSE

                KeyEvent.KEYCODE_MEDIA_STOP -> NativeRemoteMediaCommand.STOP
                KeyEvent.KEYCODE_MEDIA_PAUSE -> NativeRemoteMediaCommand.PAUSE
                KeyEvent.KEYCODE_MEDIA_PLAY -> NativeRemoteMediaCommand.PLAY
                else -> null
            } ?: return super.onMediaButtonEvent(mediaButtonIntent)

            dispatchRemoteCommand(mapped)
            return true
        }
    }

    private fun dispatchRemoteCommand(command: NativeRemoteMediaCommand) {
        if (!AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot)) return
        val ownerId = activeOwnerInstanceId() ?: return
        val handler = synchronized(sessionLock) { remoteCommandHandlers[ownerId] } ?: return
        handler(command)
    }

    private fun applyLegacyTransition(transition: AudioFocusTransition) {
        when (transition) {
            AudioFocusTransition.ACTIVATE -> activateHardwareSession()
            AudioFocusTransition.DEACTIVATE -> deactivateHardwareSession()
            AudioFocusTransition.NO_CHANGE -> Unit
        }
    }

    private fun activateHardwareSession() {
        val am = audioManager ?: return
        if (isWebHardwareSessionActive) return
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
            isWebHardwareSessionActive = true
            registerCommunicationDeviceListener(am)
            selectPreferredCommunicationDevice()
        } catch (_: Exception) {
            // Audio hardware or routing APIs may be unavailable on minimal/headless emulators.
        }
    }

    private fun deactivateHardwareSession() {
        val am = audioManager ?: return
        isWebHardwareSessionActive = false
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
            if (AudioSessionLeasePolicy.shouldManageCommunicationRouting(tracker.leaseSnapshot) && device == null) {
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

    companion object {
        private const val MEDIA_SESSION_TAG = "PocketAgentVoiceSession"
        private const val VOICE_MEDIA_ACTIONS: Long =
            PlaybackState.ACTION_PLAY_PAUSE or
                PlaybackState.ACTION_PLAY or
                PlaybackState.ACTION_PAUSE or
                PlaybackState.ACTION_STOP

        fun classifyOutputDeviceType(deviceType: Int): SpokenCueAudioRouteKind = when (deviceType) {
            AudioDeviceInfo.TYPE_WIRED_HEADSET -> SpokenCueAudioRouteKind.WIRED_HEADSET
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> SpokenCueAudioRouteKind.WIRED_HEADPHONES
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> SpokenCueAudioRouteKind.BLUETOOTH_A2DP
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> SpokenCueAudioRouteKind.BLUETOOTH_SCO
            AudioDeviceInfo.TYPE_BLE_HEADSET -> SpokenCueAudioRouteKind.BLE_HEADSET
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE,
            -> SpokenCueAudioRouteKind.BUILTIN_SPEAKER

            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> SpokenCueAudioRouteKind.BUILTIN_EARPIECE
            AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_ACCESSORY,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            -> SpokenCueAudioRouteKind.USB_DEVICE

            AudioDeviceInfo.TYPE_LINE_ANALOG,
            AudioDeviceInfo.TYPE_LINE_DIGITAL,
            -> SpokenCueAudioRouteKind.LINE_OUT

            AudioDeviceInfo.TYPE_HDMI,
            AudioDeviceInfo.TYPE_HDMI_ARC,
            AudioDeviceInfo.TYPE_HDMI_EARC,
            -> SpokenCueAudioRouteKind.HDMI

            else -> SpokenCueAudioRouteKind.OTHER
        }
    }
}
