package com.shifamily.pocketagent.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.shifamily.pocketagent.core.AudioSessionLeasePolicy
import com.shifamily.pocketagent.core.SpokenCueDecision
import com.shifamily.pocketagent.core.SpokenCueKind
import com.shifamily.pocketagent.core.SpokenCueLimits
import com.shifamily.pocketagent.core.SpokenCuePolicy
import com.shifamily.pocketagent.core.SpokenCueRequest
import com.shifamily.pocketagent.core.SpokenCueSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.Locale
import java.util.UUID

data class SpokenCueUiState(
    val isEnabled: Boolean = false,
    val allowWhileLocked: Boolean = false,
    val isSpeaking: Boolean = false,
    val hasHeadphoneRoute: Boolean = false,
)

/**
 * Opt-in wired / Bluetooth headphone spoken status announcements powered by Android
 * [TextToSpeech] with [AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK] (PA-383, mirrors
 * iOS PA-356 `SpokenCueService`).
 *
 * Privacy & audio-hygiene invariants:
 * - Strictly OFF by default (`SpokenCueSettings.DEFAULT.isEnabled == false`,
 *   `allowWhileLocked == false`). Preferences live in backup-excluded
 *   `pocketagent_spoken_cues_prefs.xml` (only two boolean flags).
 * - Never initializes [TextToSpeech] while disabled so idle devices incur zero overhead.
 * - Speaks ONLY when connected wired or Bluetooth headphones (`TYPE_WIRED_HEADSET`,
 *   `TYPE_WIRED_HEADPHONES`, `TYPE_BLUETOOTH_A2DP`, `TYPE_BLUETOOTH_SCO`, `TYPE_BLE_HEADSET`)
 *   are detected — never over the built-in speaker or receiver, and immediately aborts
 *   mid-utterance if headphones disconnect (`AudioDeviceCallback`).
 * - Suppressed whenever any voice, voice-memo, or on-device dictation lease is held in
 *   [AudioFocusManager] and stops immediately when a lease begins.
 * - Speaks strictly fixed generic templates + optional validated short host display label via
 *   [SpokenCuePolicy] — never commands, prompts, file paths, diffs, transcripts, or secrets.
 */
class SpokenCueService(
    context: Context,
    private val audioFocusManager: AudioFocusManager,
) {
    private val appContext = context.applicationContext
    private val audioManager = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val prefs = appContext.getSharedPreferences(SpokenCueLimits.PREFS_NAME, Context.MODE_PRIVATE)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()

    private var isEnabled: Boolean = prefs.getBoolean(SpokenCueLimits.ENABLED_PREF_KEY, false)
    private var allowWhileLocked: Boolean = prefs.getBoolean(SpokenCueLimits.ALLOW_LOCKED_PREF_KEY, false)
    private var isAuthenticated: Boolean = false
    private var isLocked: Boolean = false
    private var isSpeaking: Boolean = false
    private val lastSpokenAtByKind = LinkedHashMap<SpokenCueKind, Long>()

    private var tts: TextToSpeech? = null
    private var isTtsReady: Boolean = false
    private var isTtsInitializing: Boolean = false
    private var pendingUtteranceText: String? = null
    private var duckFocusRequest: AudioFocusRequest? = null
    private var audioDeviceCallbackRegistered: Boolean = false
    private var voiceLeaseObserverToken: String? = null

    private val _uiState = MutableStateFlow(snapshotUiStateLocked())
    val uiState: StateFlow<SpokenCueUiState> = _uiState.asStateFlow()

    val settings: SpokenCueSettings
        get() = synchronized(lock) {
            SpokenCueSettings(isEnabled = isEnabled, allowWhileLocked = allowWhileLocked)
        }

    private val audioDeviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            refreshRouteState()
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            val stillHasHeadphones = SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(
                audioFocusManager.currentOutputRouteKinds(),
            )
            if (!stillHasHeadphones) {
                // Headphones disconnected mid-cue: stop immediately so nothing plays on speaker.
                stopImmediately()
            }
            refreshRouteState()
        }
    }

    init {
        voiceLeaseObserverToken = audioFocusManager.registerVoiceLeaseStartedObserver {
            stopImmediately()
        }
        registerAudioDeviceCallbackIfSupported()
        refreshRouteState()
    }

    fun setEnabled(enabled: Boolean) {
        synchronized(lock) {
            if (isEnabled == enabled) return
            isEnabled = enabled
            prefs.edit().putBoolean(SpokenCueLimits.ENABLED_PREF_KEY, enabled).apply()
            _uiState.value = snapshotUiStateLocked()
        }
        if (!enabled) {
            stopImmediately()
            shutdownTts()
        }
    }

    fun setAllowWhileLocked(allow: Boolean) {
        val shouldStop: Boolean
        synchronized(lock) {
            if (allowWhileLocked == allow) return
            allowWhileLocked = allow
            prefs.edit().putBoolean(SpokenCueLimits.ALLOW_LOCKED_PREF_KEY, allow).apply()
            shouldStop = !allow && isLocked
            _uiState.value = snapshotUiStateLocked()
        }
        if (shouldStop) {
            stopImmediately()
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        synchronized(lock) {
            isAuthenticated = authenticated
            if (!authenticated) {
                lastSpokenAtByKind.clear()
            }
        }
        if (!authenticated) {
            stopImmediately()
        }
    }

    fun setLocked(locked: Boolean) {
        val shouldStop: Boolean
        synchronized(lock) {
            isLocked = locked
            shouldStop = locked && !allowWhileLocked
        }
        if (shouldStop) {
            stopImmediately()
        }
    }

    fun handleServerSwitched() {
        synchronized(lock) {
            lastSpokenAtByKind.clear()
        }
        stopImmediately()
    }

    /**
     * Evaluates every opt-in, auth, App Lock, active voice/mic lease, headphone-only route,
     * template validation, and cooldown gate before speaking over connected headphones.
     */
    fun announce(
        request: SpokenCueRequest,
        isLockedOverride: Boolean? = null,
        isAuthenticatedOverride: Boolean? = null,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): SpokenCueDecision {
        val snapshotSettings: SpokenCueSettings
        val effectiveLocked: Boolean
        val effectiveAuthenticated: Boolean
        val lastMap: Map<SpokenCueKind, Long>

        synchronized(lock) {
            snapshotSettings = SpokenCueSettings(isEnabled = isEnabled, allowWhileLocked = allowWhileLocked)
            effectiveLocked = isLockedOverride ?: isLocked
            effectiveAuthenticated = isAuthenticatedOverride ?: isAuthenticated
            lastMap = lastSpokenAtByKind.toMap()
        }

        val routes = audioFocusManager.currentOutputRouteKinds()
        val hasActiveVoiceLease = AudioSessionLeasePolicy.shouldSuppressSpokenCues(
            audioFocusManager.leaseSnapshot,
        )

        val decision = SpokenCuePolicy.evaluate(
            request = request,
            settings = snapshotSettings,
            outputRoutes = routes,
            hasActiveVoiceLease = hasActiveVoiceLease,
            isLocked = effectiveLocked,
            isAuthenticated = effectiveAuthenticated,
            nowEpochMs = nowEpochMs,
            lastSpokenAtByKind = lastMap,
        )

        if (decision !is SpokenCueDecision.Speak) {
            return decision
        }

        synchronized(lock) {
            lastSpokenAtByKind[request.kind] = nowEpochMs
        }
        speakOnHeadphones(decision.text)
        return decision
    }

    /** Immediately silences any in-flight utterance and abandons transient ducking AudioFocus. */
    fun stopImmediately() {
        mainHandler.post {
            synchronized(lock) {
                pendingUtteranceText = null
                isSpeaking = false
                _uiState.value = snapshotUiStateLocked()
            }
            try {
                tts?.stop()
            } catch (_: Exception) {
            }
            abandonDuckingAudioFocus()
        }
    }

    fun shutdown() {
        voiceLeaseObserverToken?.let { audioFocusManager.unregisterVoiceLeaseStartedObserver(it) }
        voiceLeaseObserverToken = null
        unregisterAudioDeviceCallback()
        stopImmediately()
        shutdownTts()
    }

    private fun speakOnHeadphones(text: String) {
        mainHandler.post {
            if (!canSpeakRightNow()) {
                return@post
            }

            val engine = tts
            if (engine != null && isTtsReady) {
                speakWithReadyEngine(engine, text)
                return@post
            }

            synchronized(lock) {
                pendingUtteranceText = text
            }
            if (!isTtsInitializing) {
                isTtsInitializing = true
                try {
                    tts = TextToSpeech(appContext) { status ->
                        mainHandler.post {
                            isTtsInitializing = false
                            val readyEngine = tts
                            if (status == TextToSpeech.SUCCESS && readyEngine != null) {
                                configureEngine(readyEngine)
                                isTtsReady = true
                                val queued = synchronized(lock) {
                                    val next = pendingUtteranceText
                                    pendingUtteranceText = null
                                    next
                                }
                                if (queued != null && canSpeakRightNow()) {
                                    speakWithReadyEngine(readyEngine, queued)
                                }
                            } else {
                                isTtsReady = false
                                synchronized(lock) { pendingUtteranceText = null }
                            }
                        }
                    }
                } catch (_: Exception) {
                    isTtsInitializing = false
                    isTtsReady = false
                    synchronized(lock) { pendingUtteranceText = null }
                }
            }
        }
    }

    private fun configureEngine(engine: TextToSpeech) {
        try {
            val locale = Locale.getDefault()
            val langResult = engine.setLanguage(locale)
            if (langResult == TextToSpeech.LANG_MISSING_DATA || langResult == TextToSpeech.LANG_NOT_SUPPORTED) {
                engine.setLanguage(Locale.US)
            }
            engine.setAudioAttributes(buildSpeechAudioAttributes())
            engine.setOnUtteranceProgressListener(
                object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        mainHandler.post {
                            if (!canSpeakRightNow()) {
                                stopImmediately()
                            } else {
                                synchronized(lock) {
                                    isSpeaking = true
                                    _uiState.value = snapshotUiStateLocked()
                                }
                            }
                        }
                    }

                    override fun onDone(utteranceId: String?) {
                        onUtteranceEnded()
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        onUtteranceEnded()
                    }

                    override fun onError(utteranceId: String?, errorCode: Int) {
                        onUtteranceEnded()
                    }

                    override fun onStop(utteranceId: String?, interrupted: Boolean) {
                        onUtteranceEnded()
                    }
                },
            )
        } catch (_: Exception) {
        }
    }

    private fun speakWithReadyEngine(engine: TextToSpeech, text: String) {
        if (!canSpeakRightNow()) return
        if (!requestDuckingAudioFocus()) return

        val utteranceId = "pa-cue-${UUID.randomUUID()}"
        val params = Bundle().apply {
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 0.92f)
        }
        try {
            synchronized(lock) {
                isSpeaking = true
                _uiState.value = snapshotUiStateLocked()
            }
            val result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, utteranceId)
            if (result != TextToSpeech.SUCCESS) {
                onUtteranceEnded()
            }
        } catch (_: Exception) {
            onUtteranceEnded()
        }
    }

    private fun onUtteranceEnded() {
        mainHandler.post {
            synchronized(lock) {
                isSpeaking = false
                _uiState.value = snapshotUiStateLocked()
            }
            abandonDuckingAudioFocus()
        }
    }

    private fun canSpeakRightNow(): Boolean {
        val enabledNow = synchronized(lock) {
            isEnabled && isAuthenticated && (!isLocked || allowWhileLocked)
        }
        if (!enabledNow) return false
        if (AudioSessionLeasePolicy.shouldSuppressSpokenCues(audioFocusManager.leaseSnapshot)) {
            return false
        }
        return SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(audioFocusManager.currentOutputRouteKinds())
    }

    private fun requestDuckingAudioFocus(): Boolean {
        val am = audioManager ?: return false
        abandonDuckingAudioFocus()
        return try {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(buildSpeechAudioAttributes())
                .setAcceptsDelayedFocusGain(false)
                .setWillPauseWhenDucked(false)
                .setOnAudioFocusChangeListener { change ->
                    if (change == AudioManager.AUDIOFOCUS_LOSS ||
                        change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
                    ) {
                        stopImmediately()
                    }
                }
                .build()
            val granted = am.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            if (granted) {
                duckFocusRequest = request
            }
            granted
        } catch (_: Exception) {
            false
        }
    }

    private fun abandonDuckingAudioFocus() {
        val am = audioManager ?: return
        val req = duckFocusRequest ?: return
        duckFocusRequest = null
        try {
            am.abandonAudioFocusRequest(req)
        } catch (_: Exception) {
        }
    }

    private fun shutdownTts() {
        mainHandler.post {
            val engine = tts
            tts = null
            isTtsReady = false
            isTtsInitializing = false
            try {
                engine?.stop()
                engine?.shutdown()
            } catch (_: Exception) {
            }
        }
    }

    private fun registerAudioDeviceCallbackIfSupported() {
        val am = audioManager ?: return
        if (audioDeviceCallbackRegistered) return
        try {
            am.registerAudioDeviceCallback(audioDeviceCallback, mainHandler)
            audioDeviceCallbackRegistered = true
        } catch (_: Exception) {
        }
    }

    private fun unregisterAudioDeviceCallback() {
        val am = audioManager ?: return
        if (!audioDeviceCallbackRegistered) return
        audioDeviceCallbackRegistered = false
        try {
            am.unregisterAudioDeviceCallback(audioDeviceCallback)
        } catch (_: Exception) {
        }
    }

    private fun refreshRouteState() {
        synchronized(lock) {
            _uiState.value = snapshotUiStateLocked()
        }
    }

    private fun snapshotUiStateLocked(): SpokenCueUiState = SpokenCueUiState(
        isEnabled = isEnabled,
        allowWhileLocked = allowWhileLocked,
        isSpeaking = isSpeaking,
        hasHeadphoneRoute = SpokenCuePolicy.hasHeadphoneOrBluetoothRoute(
            audioFocusManager.currentOutputRouteKinds(),
        ),
    )

    private fun buildSpeechAudioAttributes(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANT)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
}
