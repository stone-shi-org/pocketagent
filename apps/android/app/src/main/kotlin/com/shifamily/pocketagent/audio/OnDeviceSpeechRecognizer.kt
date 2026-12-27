package com.shifamily.pocketagent.audio

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.shifamily.pocketagent.core.AudioMicLeaseAcquireResult
import com.shifamily.pocketagent.core.AudioMicOwnerKind
import com.shifamily.pocketagent.core.OnDeviceSpeechAvailability
import com.shifamily.pocketagent.core.OnDeviceSpeechBlockReason
import com.shifamily.pocketagent.core.OnDeviceSpeechPolicy
import com.shifamily.pocketagent.core.OnDeviceSpeechSessionState
import com.shifamily.pocketagent.core.OnDeviceSpeechStartDecision
import java.util.Locale

/**
 * On-device offline speech-to-text controller powering instant offline dictation in
 * `NativeQuickCaptureSheet` and voice search in `CommandPaletteDialog` (PA-383, mirrors
 * iOS PA-356 `OnDeviceSpeechRecognizer`).
 *
 * Privacy & audio-hygiene invariants:
 * - Always prefers [SpeechRecognizer.createOnDeviceSpeechRecognizer] (Android 13+ / API 33+)
 *   when [SpeechRecognizer.isOnDeviceRecognitionAvailable] is true.
 * - Explicitly discloses via [cloudDisclosureMessage] whenever on-device recognition is
 *   unavailable rather than silently uploading audio to cloud speech recognition.
 * - Arbitrates single-mic ownership through [AudioFocusManager]
 *   ([AudioMicOwnerKind.ON_DEVICE_DICTATION]).
 * - Stops immediately and releases the mic lease on cancel, stop, backgrounding
 *   ([ProcessLifecycleOwner] `ON_STOP`), disposal, or App Lock.
 * - Never logs transcripts or audio.
 */
@Stable
class OnDeviceSpeechRecognizer(
    context: Context,
    private val audioFocusManager: AudioFocusManager,
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())

    var isListening: Boolean by mutableStateOf(false)
        private set
    var isOnDeviceActive: Boolean by mutableStateOf(true)
        private set
    var transcript: String by mutableStateOf("")
        private set
    var normalizedLevel: Double by mutableDoubleStateOf(0.0)
        private set
    var cloudDisclosureMessage: String? by mutableStateOf(null)
        private set
    var activeDisclosureBanner: String? by mutableStateOf(null)
        private set
    var errorMessage: String? by mutableStateOf(null)
        private set

    var onTranscriptChanged: ((transcript: String, isFinal: Boolean) -> Unit)? = null

    private var sessionState = OnDeviceSpeechSessionState()
    private var recognizer: SpeechRecognizer? = null
    private var generation: Long = 0L
    private var isDisposed: Boolean = false

    private val processLifecycleObserver = object : DefaultLifecycleObserver {
        override fun onStop(owner: LifecycleOwner) {
            handleBackground()
        }
    }

    init {
        mainHandler.post {
            if (!isDisposed) {
                try {
                    ProcessLifecycleOwner.get().lifecycle.addObserver(processLifecycleObserver)
                } catch (_: Exception) {
                }
            }
        }
    }

    /** Queries current device support for Android 13+ on-device vs standard recognition. */
    fun currentAvailability(): OnDeviceSpeechAvailability {
        val isApi33Plus = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        val onDeviceAvailable = if (isApi33Plus) {
            try {
                SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext)
            } catch (_: Exception) {
                false
            }
        } else {
            false
        }
        val cloudAvailable = try {
            SpeechRecognizer.isRecognitionAvailable(appContext)
        } catch (_: Exception) {
            false
        }
        return OnDeviceSpeechAvailability(
            isOnDeviceApiSupported = isApi33Plus,
            isOnDeviceRecognitionAvailable = onDeviceAvailable,
            isCloudRecognitionAvailable = cloudAvailable,
            localeTag = Locale.getDefault().toLanguageTag(),
        )
    }

    fun hasRecordAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED

    /**
     * Starts offline dictation, preferring `SpeechRecognizer.createOnDeviceSpeechRecognizer`.
     *
     * When the on-device model is unavailable and [allowCloudFallback] is `false`, this does
     * NOT create a cloud recognizer or capture audio; it sets [cloudDisclosureMessage] so the
     * UI explicitly asks the user first.
     */
    fun start(
        isLocked: Boolean,
        allowCloudFallback: Boolean = false,
    ) {
        if (isDisposed || isListening) return

        errorMessage = null
        cloudDisclosureMessage = null
        activeDisclosureBanner = null

        val isBackgrounded = !isAppInForeground()
        val availability = currentAvailability()
        val micSnapshot = audioFocusManager.currentMicOwnershipState

        val decision = OnDeviceSpeechPolicy.evaluateStart(
            availability = availability,
            hasRecordAudioPermission = hasRecordAudioPermission(),
            allowCloudFallback = allowCloudFallback,
            isLocked = isLocked,
            isBackgrounded = isBackgrounded,
            micOwnership = micSnapshot,
            requesterId = sessionState.ownerId,
        )

        when (decision) {
            is OnDeviceSpeechStartDecision.RequiresCloudDisclosure -> {
                cloudDisclosureMessage = decision.message
                return
            }

            is OnDeviceSpeechStartDecision.Blocked -> {
                errorMessage = decision.reason.userMessage
                return
            }

            is OnDeviceSpeechStartDecision.Start -> {
                val leaseResult = audioFocusManager.acquireMicLease(
                    ownerId = sessionState.ownerId,
                    kind = AudioMicOwnerKind.ON_DEVICE_DICTATION,
                )
                if (!leaseResult.isAcquired) {
                    val owner = (leaseResult as? AudioMicLeaseAcquireResult.Busy)?.currentOwner
                        ?: AudioMicOwnerKind.WEB_VOICE
                    errorMessage = OnDeviceSpeechBlockReason.MicBusy(owner).userMessage
                    return
                }

                val beginResult = sessionState.begin(
                    availability = availability,
                    hasRecordAudioPermission = true,
                    allowCloudFallback = allowCloudFallback,
                    isLocked = isLocked,
                    isBackgrounded = isBackgrounded,
                    micOwnership = micSnapshot,
                )
                sessionState = beginResult.state

                startRecognizerOnMainThread(
                    useOnDevice = decision.useOnDeviceRecognizer,
                    disclosureBanner = decision.disclosureMessage,
                )
            }
        }
    }

    fun dismissCloudDisclosure() {
        cloudDisclosureMessage = null
    }

    fun setPermissionDeniedError() {
        errorMessage = OnDeviceSpeechBlockReason.PermissionDenied.userMessage
    }

    /** Stops listening cleanly while retaining the finalized [transcript] for the caller. */
    fun stop() {
        generation += 1L
        val currentMic = audioFocusManager.currentMicOwnershipState
        sessionState = sessionState.stop(currentMic).first
        teardownRecognizerOnMainThread(cancelFirst = false)
        audioFocusManager.releaseMicLease(sessionState.ownerId)
        isListening = false
        normalizedLevel = 0.0
        activeDisclosureBanner = null
    }

    /** Cancels recognition immediately, clears transient text/errors, and releases mic lease. */
    fun cancel() {
        generation += 1L
        val currentMic = audioFocusManager.currentMicOwnershipState
        sessionState = sessionState.cancel(currentMic).first
        teardownRecognizerOnMainThread(cancelFirst = true)
        audioFocusManager.releaseMicLease(sessionState.ownerId)
        isListening = false
        transcript = ""
        normalizedLevel = 0.0
        cloudDisclosureMessage = null
        activeDisclosureBanner = null
        errorMessage = null
    }

    /** Immediately stops, wipes transient state, and releases mic ownership on App Lock. */
    fun handleAppLock() {
        cancel()
    }

    /** Immediately stops and releases mic ownership when app moves to background. */
    fun handleBackground() {
        if (!isListening && cloudDisclosureMessage == null) return
        generation += 1L
        val currentMic = audioFocusManager.currentMicOwnershipState
        sessionState = sessionState.onBackground(currentMic).first
        teardownRecognizerOnMainThread(cancelFirst = true)
        audioFocusManager.releaseMicLease(sessionState.ownerId)
        isListening = false
        normalizedLevel = 0.0
        cloudDisclosureMessage = null
        activeDisclosureBanner = null
    }

    fun dispose() {
        if (isDisposed) return
        isDisposed = true
        onTranscriptChanged = null
        cancel()
        mainHandler.post {
            try {
                ProcessLifecycleOwner.get().lifecycle.removeObserver(processLifecycleObserver)
            } catch (_: Exception) {
            }
        }
    }

    private fun startRecognizerOnMainThread(
        useOnDevice: Boolean,
        disclosureBanner: String?,
    ) {
        val runStart = Runnable {
            if (isDisposed) {
                audioFocusManager.releaseMicLease(sessionState.ownerId)
                return@Runnable
            }
            teardownRecognizerNow(cancelFirst = true)
            val activeGeneration = ++generation

            val instance = try {
                if (useOnDevice && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext)
                } else {
                    SpeechRecognizer.createSpeechRecognizer(appContext)
                }
            } catch (_: Exception) {
                null
            }

            if (instance == null) {
                failStart(OnDeviceSpeechBlockReason.RecognizerUnavailable.userMessage)
                return@Runnable
            }

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
                if (useOnDevice) {
                    putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
                }
            }

            instance.setRecognitionListener(
                object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) = Unit
                    override fun onBeginningOfSpeech() = Unit

                    override fun onRmsChanged(rmsdB: Float) {
                        if (generation != activeGeneration || !isListening) return
                        normalizedLevel = OnDeviceSpeechPolicy.normalizeRmsDb(rmsdB)
                    }

                    override fun onBufferReceived(buffer: ByteArray?) = Unit
                    override fun onEndOfSpeech() = Unit

                    override fun onError(error: Int) {
                        if (generation != activeGeneration) return
                        val hadTranscript = transcript.isNotEmpty()
                        val wasListening = isListening
                        stop()
                        if (wasListening && !hadTranscript &&
                            error != SpeechRecognizer.ERROR_CLIENT &&
                            error != SpeechRecognizer.ERROR_NO_MATCH
                        ) {
                            errorMessage = mapRecognizerErrorMessage(error, useOnDevice)
                        } else if (wasListening && !hadTranscript && error == SpeechRecognizer.ERROR_NO_MATCH) {
                            errorMessage = "No speech detected. Try again."
                        }
                    }

                    override fun onResults(results: Bundle?) {
                        if (generation != activeGeneration) return
                        handleRecognitionBundle(results, isFinal = true)
                        stop()
                    }

                    override fun onPartialResults(partialResults: Bundle?) {
                        if (generation != activeGeneration || !isListening) return
                        handleRecognitionBundle(partialResults, isFinal = false)
                    }

                    override fun onEvent(eventType: Int, params: Bundle?) = Unit
                },
            )

            try {
                recognizer = instance
                isOnDeviceActive = useOnDevice
                activeDisclosureBanner = disclosureBanner
                transcript = ""
                normalizedLevel = 0.0
                isListening = true
                instance.startListening(intent)
            } catch (_: Exception) {
                failStart("Could not start speech recognition on this device.")
            }
        }

        if (Looper.myLooper() == Looper.getMainLooper()) {
            runStart.run()
        } else {
            mainHandler.post(runStart)
        }
    }

    private fun handleRecognitionBundle(bundle: Bundle?, isFinal: Boolean) {
        val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
        val best = matches?.firstOrNull() ?: return
        val clean = OnDeviceSpeechPolicy.sanitizeTranscript(best)
        if (clean.isEmpty()) return
        sessionState = sessionState.updateTranscript(clean, isLocked = false)
        transcript = clean
        onTranscriptChanged?.invoke(clean, isFinal)
    }

    private fun failStart(message: String) {
        teardownRecognizerNow(cancelFirst = true)
        audioFocusManager.releaseMicLease(sessionState.ownerId)
        sessionState = sessionState.cancel(audioFocusManager.currentMicOwnershipState).first
        isListening = false
        normalizedLevel = 0.0
        activeDisclosureBanner = null
        errorMessage = message
    }

    private fun teardownRecognizerOnMainThread(cancelFirst: Boolean) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            teardownRecognizerNow(cancelFirst)
        } else {
            mainHandler.post { teardownRecognizerNow(cancelFirst) }
        }
    }

    private fun teardownRecognizerNow(cancelFirst: Boolean) {
        val instance = recognizer ?: return
        recognizer = null
        try {
            if (cancelFirst) {
                instance.cancel()
            } else {
                instance.stopListening()
            }
        } catch (_: Exception) {
        }
        try {
            instance.destroy()
        } catch (_: Exception) {
        }
    }

    private fun isAppInForeground(): Boolean = try {
        ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
    } catch (_: Exception) {
        true
    }

    companion object {
        private fun mapRecognizerErrorMessage(error: Int, wasOnDevice: Boolean): String = when (error) {
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
                OnDeviceSpeechBlockReason.PermissionDenied.userMessage

            SpeechRecognizer.ERROR_AUDIO ->
                "Microphone audio capture failed."

            SpeechRecognizer.ERROR_RECOGNIZER_BUSY ->
                "Speech recognizer is busy. Try again in a moment."

            SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
                "No speech heard. Tap Dictate to try again."

            SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
            SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
            -> if (wasOnDevice) {
                "On-device speech model is not downloaded for this language."
            } else {
                "Speech recognition is unavailable for this language."
            }

            SpeechRecognizer.ERROR_NETWORK,
            SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
            -> "Network unavailable for cloud speech recognition."

            else -> "Speech recognition could not complete."
        }
    }
}
