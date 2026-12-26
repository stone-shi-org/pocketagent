import XCTest
@testable import PocketAgentCore

final class OnDeviceSpeechPolicyTests: XCTestCase {
    func testPrefersOnDeviceRecognitionWhenSupportedAndDisclosesCloudWhenUnavailable() {
        let requester = UUID()
        let freeMic = AudioMicOwnershipState()

        // 1) Device supports on-device recognition -> requiresOnDeviceRecognition == true, zero cloud disclosure.
        let onDeviceAvail = OnDeviceSpeechAvailability(
            isFrameworkAvailable: true,
            isRecognizerAvailable: true,
            supportsOnDeviceRecognition: true,
            localeIdentifier: "en_US"
        )
        XCTAssertEqual(
            OnDeviceSpeechPolicy.evaluateStart(
                availability: onDeviceAvail,
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: false,
                micOwnership: freeMic,
                requesterID: requester
            ),
            .start(requiresOnDeviceRecognition: true, disclosureMessage: nil)
        )

        // 2) On-device model unavailable + allowCloudFallback == false -> explicitly discloses rather than silently shipping audio.
        let cloudOnlyAvail = OnDeviceSpeechAvailability(
            isFrameworkAvailable: true,
            isRecognizerAvailable: true,
            supportsOnDeviceRecognition: false,
            localeIdentifier: "en_US"
        )
        let disclosureDecision = OnDeviceSpeechPolicy.evaluateStart(
            availability: cloudOnlyAvail,
            hasPermissions: true,
            allowCloudFallback: false,
            isLocked: false,
            isBackgrounded: false,
            micOwnership: freeMic,
            requesterID: requester
        )
        XCTAssertEqual(
            disclosureDecision,
            .requiresCloudDisclosure(message: OnDeviceSpeechLimits.cloudDisclosureMessage)
        )

        // 3) Only after explicit user confirmation (`allowCloudFallback == true`) does cloud fallback start, with standing disclosure.
        let confirmedCloud = OnDeviceSpeechPolicy.evaluateStart(
            availability: cloudOnlyAvail,
            hasPermissions: true,
            allowCloudFallback: true,
            isLocked: false,
            isBackgrounded: false,
            micOwnership: freeMic,
            requesterID: requester
        )
        XCTAssertEqual(
            confirmedCloud,
            .start(
                requiresOnDeviceRecognition: false,
                disclosureMessage: OnDeviceSpeechLimits.activeCloudFallbackDisclosure
            )
        )

        // 4) Blocks cleanly on lock, background, missing framework, missing permission, or unavailable recognizer.
        XCTAssertEqual(
            OnDeviceSpeechPolicy.evaluateStart(
                availability: onDeviceAvail,
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: true,
                isBackgrounded: false,
                micOwnership: freeMic,
                requesterID: requester
            ),
            .blocked(.locked)
        )
        XCTAssertEqual(
            OnDeviceSpeechPolicy.evaluateStart(
                availability: onDeviceAvail,
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: true,
                micOwnership: freeMic,
                requesterID: requester
            ),
            .blocked(.backgrounded)
        )
        XCTAssertEqual(
            OnDeviceSpeechPolicy.evaluateStart(
                availability: onDeviceAvail,
                hasPermissions: false,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: false,
                micOwnership: freeMic,
                requesterID: requester
            ),
            .blocked(.permissionDenied)
        )
        XCTAssertEqual(
            OnDeviceSpeechPolicy.evaluateStart(
                availability: OnDeviceSpeechAvailability(
                    isFrameworkAvailable: false,
                    isRecognizerAvailable: false,
                    supportsOnDeviceRecognition: false
                ),
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: false,
                micOwnership: freeMic,
                requesterID: requester
            ),
            .blocked(.frameworkUnavailable)
        )
    }

    func testSingleMicOwnershipCoordinationAcrossSubsystems() {
        var mic = AudioMicOwnershipState()
        let webID = UUID()
        let dictationID = UUID()
        let memoID = UUID()

        XCTAssertFalse(mic.isMicBusy)
        XCTAssertEqual(mic.acquire(ownerID: webID, kind: .webVoice), .acquired)
        XCTAssertTrue(mic.isMicBusy)
        XCTAssertTrue(mic.isOwned(by: webID))

        // Re-acquiring by same owner is idempotent.
        XCTAssertEqual(mic.acquire(ownerID: webID, kind: .webVoice), .alreadyOwned)

        // Competing dictation or voice memo cannot steal an active webVoice mic lease.
        XCTAssertEqual(mic.acquire(ownerID: dictationID, kind: .onDeviceDictation), .busy(currentOwner: .webVoice))
        XCTAssertEqual(mic.acquire(ownerID: memoID, kind: .voiceMemo), .busy(currentOwner: .webVoice))

        // Non-owner cannot release another owner's lease.
        XCTAssertFalse(mic.release(ownerID: dictationID))
        XCTAssertTrue(mic.isOwned(by: webID))

        // Releasing web voice frees the mic for on-device dictation.
        XCTAssertTrue(mic.release(ownerID: webID))
        XCTAssertFalse(mic.isMicBusy)
        XCTAssertEqual(mic.acquire(ownerID: dictationID, kind: .onDeviceDictation), .acquired)
        XCTAssertEqual(mic.acquire(ownerID: memoID, kind: .voiceMemo), .busy(currentOwner: .onDeviceDictation))
        XCTAssertTrue(mic.release(ownerID: dictationID))
        XCTAssertFalse(mic.isMicBusy)
    }

    func testSessionLifecycleCleanupOnCancelLockAndBackground() {
        var mic = AudioMicOwnershipState()
        let webID = UUID()
        let avail = OnDeviceSpeechAvailability(
            isFrameworkAvailable: true,
            isRecognizerAvailable: true,
            supportsOnDeviceRecognition: true
        )

        var session = OnDeviceSpeechSessionState()

        // Blocked while web voice holds the mic.
        XCTAssertEqual(mic.acquire(ownerID: webID, kind: .webVoice), .acquired)
        XCTAssertEqual(
            session.begin(
                availability: avail,
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: false,
                micOwnership: &mic
            ),
            .blocked(.micBusy(.webVoice))
        )
        XCTAssertFalse(session.isListening)
        XCTAssertTrue(mic.isOwned(by: webID))

        // Release web voice -> dictation begins cleanly and owns the mic.
        XCTAssertTrue(mic.release(ownerID: webID))
        XCTAssertEqual(
            session.begin(
                availability: avail,
                hasPermissions: true,
                allowCloudFallback: false,
                isLocked: false,
                isBackgrounded: false,
                micOwnership: &mic
            ),
            .start(requiresOnDeviceRecognition: true, disclosureMessage: nil)
        )
        XCTAssertTrue(session.isListening)
        XCTAssertTrue(session.requiresOnDeviceRecognition)
        XCTAssertTrue(mic.isOwned(by: session.ownerID))

        // Transcript updates while listening & unlocked; ignored if locked.
        session.updateTranscript("Deploy release checklist", isLocked: false)
        XCTAssertEqual(session.transcript, "Deploy release checklist")
        session.updateTranscript("Should not apply while locked", isLocked: true)
        XCTAssertEqual(session.transcript, "Deploy release checklist")

        // Cancel stops listening, wipes transcript, and releases mic lease.
        session.cancel(micOwnership: &mic)
        XCTAssertFalse(session.isListening)
        XCTAssertEqual(session.transcript, "")
        XCTAssertFalse(mic.isMicBusy)

        // App Lock immediately cancels, wipes transcript, and releases mic lease.
        _ = session.begin(
            availability: avail,
            hasPermissions: true,
            allowCloudFallback: false,
            isLocked: false,
            isBackgrounded: false,
            micOwnership: &mic
        )
        session.updateTranscript("Private thought", isLocked: false)
        session.handleAppLock(micOwnership: &mic)
        XCTAssertFalse(session.isListening)
        XCTAssertEqual(session.transcript, "")
        XCTAssertFalse(mic.isMicBusy)

        // Backgrounding immediately stops listening and releases mic lease.
        _ = session.begin(
            availability: avail,
            hasPermissions: true,
            allowCloudFallback: false,
            isLocked: false,
            isBackgrounded: false,
            micOwnership: &mic
        )
        session.updateTranscript("Draft note", isLocked: false)
        session.handleBackground(micOwnership: &mic)
        XCTAssertFalse(session.isListening)
        XCTAssertFalse(mic.isMicBusy)

        // Merge helper formats dictated text cleanly onto an existing draft.
        XCTAssertEqual(OnDeviceSpeechPolicy.mergeDictatedText(base: "", dictated: "  hello world "), "hello world")
        XCTAssertEqual(OnDeviceSpeechPolicy.mergeDictatedText(base: "First line", dictated: "second part"), "First line second part")
        XCTAssertEqual(OnDeviceSpeechPolicy.mergeDictatedText(base: "First line\n", dictated: "second line"), "First line\nsecond line")
    }

    func testAudioSessionLeasePolicyScopesRouteChangeInterruptionResetAndNowPlayingToWebVoiceOnly() {
        // 1) Idle: no observers or Now Playing act; spoken cues and PiP are allowed.
        let idle = AudioSessionLeaseSnapshot()
        XCTAssertFalse(idle.hasWebVoiceLease)
        XCTAssertFalse(idle.hasNativeMicLease)
        XCTAssertFalse(idle.isAnyVoiceOrMicActive)
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleRouteChange(for: idle))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldTrackInterruptionBegan(for: idle))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldResumeAfterInterruption(
            for: idle,
            shouldResumeOption: true,
            wasWebVoiceActiveBeforeInterruption: false
        ))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: idle))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: idle))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: idle))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: idle))

        // 2) Active web voice session: AudioSessionManager owns .playAndRecord,
        //    route-change recovery, interruption recovery, reset recovery, and Now Playing.
        let webVoice = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 1,
            activeMicOwner: .webVoice,
            isPiPPlaybackLeaseActive: true
        )
        XCTAssertTrue(webVoice.hasWebVoiceLease)
        XCTAssertFalse(webVoice.hasNativeMicLease)
        XCTAssertTrue(webVoice.isAnyVoiceOrMicActive)
        XCTAssertTrue(AudioSessionLeasePolicy.shouldHandleRouteChange(for: webVoice))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldTrackInterruptionBegan(for: webVoice))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldResumeAfterInterruption(
            for: webVoice,
            shouldResumeOption: true,
            wasWebVoiceActiveBeforeInterruption: true
        ))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldResumeAfterInterruption(
            for: webVoice,
            shouldResumeOption: false,
            wasWebVoiceActiveBeforeInterruption: true
        ))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: webVoice))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: webVoice))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: webVoice))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: webVoice))

        // 3) Native on-device dictation (e.g. after an earlier web voice session in the same launch):
        //    route-change / interruption / reset / Now Playing MUST NOT run so .record is never flipped
        //    back to .playAndRecord, while spoken cues and PiP stay suppressed.
        let dictation = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 0,
            activeMicOwner: .onDeviceDictation,
            isPiPPlaybackLeaseActive: false
        )
        XCTAssertFalse(dictation.hasWebVoiceLease)
        XCTAssertTrue(dictation.hasNativeMicLease)
        XCTAssertTrue(dictation.isAnyVoiceOrMicActive)
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleRouteChange(for: dictation))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldTrackInterruptionBegan(for: dictation))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldResumeAfterInterruption(
            for: dictation,
            shouldResumeOption: true,
            wasWebVoiceActiveBeforeInterruption: true
        ))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: dictation))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: dictation))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: dictation))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: dictation))

        // 4) Native voice memo recording: same isolation from web voice handlers.
        let memo = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 0,
            activeMicOwner: .voiceMemo,
            isPiPPlaybackLeaseActive: false
        )
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleRouteChange(for: memo))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldTrackInterruptionBegan(for: memo))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: memo))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: memo))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: memo))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: memo))

        // 5) PiP playback lease alone: must NOT trigger web voice .playAndRecord recovery or Now Playing,
        //    and allows PiP category + spoken cues.
        let pipOnly = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 0,
            activeMicOwner: nil,
            isPiPPlaybackLeaseActive: true
        )
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleRouteChange(for: pipOnly))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldTrackInterruptionBegan(for: pipOnly))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldResumeAfterInterruption(
            for: pipOnly,
            shouldResumeOption: true,
            wasWebVoiceActiveBeforeInterruption: false
        ))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldHandleMediaServicesReset(for: pipOnly))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: pipOnly))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: pipOnly))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldAllowPiPPlaybackCategory(for: pipOnly))
    }
}
