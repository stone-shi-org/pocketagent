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
}
