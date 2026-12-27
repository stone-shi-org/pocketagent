package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnDeviceSpeechPolicyTest {

    private val onDeviceReady = OnDeviceSpeechAvailability(
        isOnDeviceApiSupported = true,
        isOnDeviceRecognitionAvailable = true,
        isCloudRecognitionAvailable = true,
        localeTag = "en-US",
    )

    private val cloudOnly = OnDeviceSpeechAvailability(
        isOnDeviceApiSupported = true,
        isOnDeviceRecognitionAvailable = false,
        isCloudRecognitionAvailable = true,
        localeTag = "en-US",
    )

    private val api31CloudOnly = OnDeviceSpeechAvailability(
        isOnDeviceApiSupported = false,
        isOnDeviceRecognitionAvailable = true,
        isCloudRecognitionAvailable = true,
        localeTag = "en-US",
    )

    private val nothingAvailable = OnDeviceSpeechAvailability(
        isOnDeviceApiSupported = false,
        isOnDeviceRecognitionAvailable = false,
        isCloudRecognitionAvailable = false,
        localeTag = "en-US",
    )

    @Test
    fun prefersOnDeviceRecognitionAndDisclosesBeforeCloudFallback() {
        val mic = AudioMicOwnershipState()

        // Android 13+ on-device available -> starts on-device with zero disclosure banner
        val onDeviceDecision = OnDeviceSpeechPolicy.evaluateStart(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic,
            requesterId = "dict-1",
        )
        assertEquals(
            OnDeviceSpeechStartDecision.Start(useOnDeviceRecognizer = true, disclosureMessage = null),
            onDeviceDecision,
        )

        // On-device unavailable + allowCloudFallback == false -> MUST disclose, NEVER silently upload
        val disclosure = OnDeviceSpeechPolicy.evaluateStart(
            availability = cloudOnly,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic,
            requesterId = "dict-1",
        )
        assertEquals(
            OnDeviceSpeechStartDecision.RequiresCloudDisclosure(OnDeviceSpeechLimits.CLOUD_DISCLOSURE_MESSAGE),
            disclosure,
        )

        // API 31/32 (no on-device API) also requires explicit cloud disclosure
        val api31Disclosure = OnDeviceSpeechPolicy.evaluateStart(
            availability = api31CloudOnly,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic,
            requesterId = "dict-1",
        )
        assertTrue(api31Disclosure is OnDeviceSpeechStartDecision.RequiresCloudDisclosure)

        // Explicit opt-in to cloud fallback starts with visible active disclosure banner
        val cloudOptIn = OnDeviceSpeechPolicy.evaluateStart(
            availability = cloudOnly,
            hasRecordAudioPermission = true,
            allowCloudFallback = true,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic,
            requesterId = "dict-1",
        )
        assertEquals(
            OnDeviceSpeechStartDecision.Start(
                useOnDeviceRecognizer = false,
                disclosureMessage = OnDeviceSpeechLimits.ACTIVE_CLOUD_FALLBACK_DISCLOSURE,
            ),
            cloudOptIn,
        )

        // Neither on-device nor cloud available -> blocked cleanly
        assertEquals(
            OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.RecognizerUnavailable),
            OnDeviceSpeechPolicy.evaluateStart(
                availability = nothingAvailable,
                hasRecordAudioPermission = true,
                allowCloudFallback = true,
                isLocked = false,
                isBackgrounded = false,
                micOwnership = mic,
                requesterId = "dict-1",
            ),
        )
    }

    @Test
    fun enforcesSingleMicOwnershipArbitrationAndAudioSessionLeasePolicy() {
        var mic = AudioMicOwnershipState()
        assertFalse(mic.isMicBusy)

        val (mic1, res1) = mic.acquire("voice-memo-1", AudioMicOwnerKind.VOICE_MEMO)
        assertEquals(AudioMicLeaseAcquireResult.Acquired, res1)
        assertTrue(mic1.isMicBusy)
        assertTrue(mic1.isOwnedBy("voice-memo-1"))

        // Re-acquiring by same owner is idempotent
        val (micSame, resSame) = mic1.acquire("voice-memo-1", AudioMicOwnerKind.VOICE_MEMO)
        assertEquals(AudioMicLeaseAcquireResult.AlreadyOwned, resSame)
        assertEquals(mic1, micSame)

        // Different owner (dictation) is blocked while voice memo holds the mic
        val (micBusy, resBusy) = mic1.acquire("dictation-1", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertEquals(AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.VOICE_MEMO), resBusy)
        assertEquals(mic1, micBusy)

        // Non-owner cannot release another owner's lease
        val (stillBusy, releasedByOther) = mic1.release("dictation-1")
        assertFalse(releasedByOther)
        assertTrue(stillBusy.isMicBusy)

        // Policy evaluation blocks dictation with MicBusy(VOICE_MEMO)
        val blocked = OnDeviceSpeechPolicy.evaluateStart(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic1,
            requesterId = "dictation-1",
        )
        assertEquals(
            OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.MicBusy(AudioMicOwnerKind.VOICE_MEMO)),
            blocked,
        )

        // Owner release frees mic for dictation
        val (freed, releasedByOwner) = mic1.release("voice-memo-1")
        assertTrue(releasedByOwner)
        assertFalse(freed.isMicBusy)

        val (micDict, resDict) = freed.acquire("dictation-1", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertEquals(AudioMicLeaseAcquireResult.Acquired, resDict)
        assertTrue(micDict.isOwnedBy("dictation-1"))

        // AudioFocusLeaseTracker coordinates web voice + native dictation/memo + lease policy
        val tracker = AudioFocusLeaseTracker()
        val (dRes, dTrans) = tracker.acquireMicLease("dict-1", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertTrue(dRes.isAcquired)
        assertEquals(AudioFocusTransition.ACTIVATE, dTrans)
        assertTrue(tracker.isActive)
        assertFalse(tracker.hasWebVoiceLease)
        assertFalse(AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot))
        assertFalse(AudioSessionLeasePolicy.shouldManageCommunicationRouting(tracker.leaseSnapshot))
        assertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(tracker.leaseSnapshot))

        // Voice memo blocked while dictation owns the mic
        val (memoBlocked, _) = tracker.acquireMicLease("memo-1", AudioMicOwnerKind.VOICE_MEMO)
        assertEquals(AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.ON_DEVICE_DICTATION), memoBlocked)

        // Releasing dictation deactivates cleanly
        val (releasedDict, relTrans) = tracker.releaseMicLease("dict-1")
        assertTrue(releasedDict)
        assertEquals(AudioFocusTransition.DEACTIVATE, relTrans)
        assertFalse(tracker.isActive)
        assertFalse(AudioSessionLeasePolicy.shouldSuppressSpokenCues(tracker.leaseSnapshot))

        // Web voice blocks native dictation and enables MediaSession + communication routing
        tracker.setWebVoiceActive("main-window", true)
        assertTrue(AudioSessionLeasePolicy.shouldManageMediaSession(tracker.leaseSnapshot))
        assertTrue(AudioSessionLeasePolicy.shouldManageCommunicationRouting(tracker.leaseSnapshot))
        assertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(tracker.leaseSnapshot))
        val (dictBlockedByWeb, _) = tracker.acquireMicLease("dict-1", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertEquals(AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.WEB_VOICE), dictBlockedByWeb)

        // releaseAll (App Lock) clears everything immediately
        assertEquals(AudioFocusTransition.DEACTIVATE, tracker.releaseAll())
        assertFalse(tracker.isActive)
        assertFalse(tracker.isMicBusy)
    }

    @Test
    fun sessionLifecycleStopsAndClearsOnCancelBackgroundAndAppLock() {
        var mic = AudioMicOwnershipState()
        var session = OnDeviceSpeechSessionState(ownerId = "dict-session-1")

        // Locked refuses start
        val lockedRes = session.begin(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = true,
            isBackgrounded = false,
            micOwnership = mic,
        )
        assertEquals(
            OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.Locked),
            lockedRes.decision,
        )
        assertFalse(lockedRes.state.isListening)
        assertFalse(lockedRes.micOwnership.isMicBusy)

        // Backgrounded refuses start
        val bgRes = session.begin(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = true,
            micOwnership = mic,
        )
        assertEquals(
            OnDeviceSpeechStartDecision.Blocked(OnDeviceSpeechBlockReason.Backgrounded),
            bgRes.decision,
        )

        // Successful start acquires mic lease and updates transcript
        val started = session.begin(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = mic,
        )
        session = started.state
        mic = started.micOwnership
        assertTrue(session.isListening)
        assertTrue(session.usesOnDeviceRecognizer)
        assertTrue(mic.isOwnedBy("dict-session-1"))

        session = session.updateTranscript("Deploy release candidate", isLocked = false)
        assertEquals("Deploy release candidate", session.transcript)
        // Ignored when locked
        assertEquals(
            "Deploy release candidate",
            session.updateTranscript("Secret text while locked", isLocked = true).transcript,
        )

        // Stop keeps finalized transcript and releases mic
        val (stopped, micAfterStop) = session.stop(mic)
        assertFalse(stopped.isListening)
        assertEquals("Deploy release candidate", stopped.transcript)
        assertFalse(micAfterStop.isMicBusy)

        // Restart & App Lock clears transcript and releases mic immediately
        val restarted = stopped.begin(
            availability = onDeviceReady,
            hasRecordAudioPermission = true,
            allowCloudFallback = false,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = micAfterStop,
        )
        val withText = restarted.state.updateTranscript("Sensitive note", isLocked = false)
        val (lockedOut, micAfterLock) = withText.onAppLock(restarted.micOwnership)
        assertFalse(lockedOut.isListening)
        assertEquals("", lockedOut.transcript)
        assertNull(lockedOut.pendingCloudDisclosure)
        assertNull(lockedOut.activeDisclosure)
        assertFalse(micAfterLock.isMicBusy)

        // Background stops immediately & releases mic
        val bgStart = lockedOut.begin(
            availability = cloudOnly,
            hasRecordAudioPermission = true,
            allowCloudFallback = true,
            isLocked = false,
            isBackgrounded = false,
            micOwnership = micAfterLock,
        )
        assertNotNull(bgStart.state.activeDisclosure)
        val (afterBg, micAfterBg) = bgStart.state.onBackground(bgStart.micOwnership)
        assertFalse(afterBg.isListening)
        assertNull(afterBg.activeDisclosure)
        assertFalse(micAfterBg.isMicBusy)
    }

    @Test
    fun sanitizesTranscriptSurrogateSafelyAndMergesDictatedText() {
        val huge = "😀".repeat(OnDeviceSpeechLimits.MAX_TRANSCRIPT_CODE_POINTS + 50)
        val sanitized = OnDeviceSpeechPolicy.sanitizeTranscript("  $huge\u0000 ")
        assertEquals(
            OnDeviceSpeechLimits.MAX_TRANSCRIPT_CODE_POINTS,
            sanitized.codePointCount(0, sanitized.length),
        )
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(sanitized))

        assertEquals("hello world", OnDeviceSpeechPolicy.mergeDictatedText("", "hello world"))
        assertEquals("base hello", OnDeviceSpeechPolicy.mergeDictatedText("base", "hello"))
        assertEquals("base hello", OnDeviceSpeechPolicy.mergeDictatedText("base ", "hello"))
        assertEquals("base\nhello", OnDeviceSpeechPolicy.mergeDictatedText("base\n", "hello"))
        assertEquals("base", OnDeviceSpeechPolicy.mergeDictatedText("base", "   "))

        assertEquals(0.0, OnDeviceSpeechPolicy.normalizeRmsDb(-5f), 1e-6)
        assertEquals(1.0, OnDeviceSpeechPolicy.normalizeRmsDb(15f), 1e-6)
        assertEquals(0.0, OnDeviceSpeechPolicy.normalizeRmsDb(Float.NaN), 1e-6)
    }
}
