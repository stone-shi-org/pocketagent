import Foundation
import XCTest
@testable import PocketAgentCore

final class MacVoiceTests: XCTestCase {
    // MARK: - CoreAudio Route Classification (Headphones Only)

    func testCoreAudioRouteClassifierGatesBuiltInSpeakersAndHeadphones() {
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: MacCoreAudioConstants.dataSourceHeadphones,
                deviceName: "External Headphones"
            ),
            .headphones
        )
        XCTAssertTrue(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: MacCoreAudioConstants.dataSourceHeadphones
            ).isHeadphoneOrBluetooth
        )

        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: MacCoreAudioConstants.dataSourceInternalSpeaker,
                deviceName: "MacBook Pro Speakers"
            ),
            .builtInSpeaker
        )
        XCTAssertFalse(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: MacCoreAudioConstants.dataSourceInternalSpeaker
            ).isHeadphoneOrBluetooth
        )

        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: MacCoreAudioConstants.dataSourceLineOut
            ),
            .lineOut
        )
        XCTAssertFalse(SpokenCueAudioRouteKind.lineOut.isHeadphoneOrBluetooth)

        // Ambiguous built-in without dataSource fails closed to built-in speaker.
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBuiltIn,
                dataSource: nil,
                deviceName: "Built-in Output"
            ),
            .builtInSpeaker
        )
    }

    func testCoreAudioRouteClassifierHandlesBluetoothHeadphonesVsRoomSpeakersAndMonitors() {
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBluetooth,
                deviceName: "Stone's AirPods Pro"
            ),
            .bluetoothA2DP
        )
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportBluetoothLE,
                deviceName: "AirPods Max"
            ),
            .bluetoothLE
        )

        // Bluetooth room speakers / soundbars must NOT classify as headphones.
        let btSpeaker = MacAudioRouteClassifier.classifyOutputRoute(
            transportType: MacCoreAudioConstants.transportBluetooth,
            deviceName: "Living Room Bluetooth Speaker"
        )
        XCTAssertEqual(btSpeaker, .other)
        XCTAssertFalse(btSpeaker.isHeadphoneOrBluetooth)

        let soundbar = MacAudioRouteClassifier.classifyOutputRoute(
            transportType: MacCoreAudioConstants.transportBluetooth,
            deviceName: "Office Soundbar"
        )
        XCTAssertFalse(soundbar.isHeadphoneOrBluetooth)

        // HDMI, DisplayPort, Thunderbolt, and AirPlay are never headphones.
        XCTAssertFalse(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportHDMI,
                deviceName: "Dell U2723QE"
            ).isHeadphoneOrBluetooth
        )
        XCTAssertFalse(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportDisplayPort,
                deviceName: "Studio Display"
            ).isHeadphoneOrBluetooth
        )
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportAirPlay,
                deviceName: "HomePod"
            ),
            .airPlay
        )

        // USB headset vs generic USB speaker.
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportUSB,
                deviceName: "Jabra Evolve2 USB Headset"
            ),
            .headphones
        )
        XCTAssertEqual(
            MacAudioRouteClassifier.classifyOutputRoute(
                transportType: MacCoreAudioConstants.transportUSB,
                deviceName: "Studio Display Speakers"
            ),
            .other
        )

        XCTAssertTrue(
            MacAudioRouteClassifier.routeSummaryLabel(routes: [.bluetoothA2DP], deviceName: "AirPods Pro")
                .contains("Headphones connected (AirPods Pro)")
        )
        XCTAssertTrue(
            MacAudioRouteClassifier.routeSummaryLabel(routes: [.builtInSpeaker], deviceName: "MacBook Pro Speakers")
                .contains("cues muted")
        )
    }

    // MARK: - Single-Mic Lease Coordination & Remote Media Keys

    func testSingleMicLeasesCoordinateCleanlyAcrossAllFourVoiceSubsystems() {
        var ownership = AudioMicOwnershipState()
        let meetingID = UUID()
        let dictationID = UUID()
        let memoID = UUID()
        let webVoiceID = UUID()

        // Meeting recorder acquires mic; dictation, voice memo, and web voice are cleanly blocked.
        XCTAssertEqual(ownership.acquire(ownerID: meetingID, kind: .meetingRecorder), .acquired)
        XCTAssertEqual(
            ownership.acquire(ownerID: dictationID, kind: .onDeviceDictation),
            .busy(currentOwner: .meetingRecorder)
        )
        XCTAssertEqual(
            ownership.acquire(ownerID: memoID, kind: .voiceMemo),
            .busy(currentOwner: .meetingRecorder)
        )
        XCTAssertEqual(
            ownership.acquire(ownerID: webVoiceID, kind: .webVoice),
            .busy(currentOwner: .meetingRecorder)
        )

        // Non-owner cannot steal or release the lease.
        XCTAssertFalse(ownership.release(ownerID: webVoiceID))
        XCTAssertTrue(ownership.isOwned(by: meetingID))

        // While meeting recorder holds mic, spoken cues are suppressed AND media keys stay off.
        let meetingSnap = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 0,
            activeMicOwner: ownership.activeLease?.kind
        )
        XCTAssertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: meetingSnap))
        XCTAssertFalse(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: meetingSnap))

        // Releasing meeting lease allows web voice to acquire mic and claim media keys.
        XCTAssertTrue(ownership.release(ownerID: meetingID))
        XCTAssertEqual(ownership.acquire(ownerID: webVoiceID, kind: .webVoice), .acquired)

        let webSnap = AudioSessionLeaseSnapshot(
            webVoiceInstanceCount: 1,
            activeMicOwner: ownership.activeLease?.kind
        )
        XCTAssertTrue(AudioSessionLeasePolicy.shouldManageNowPlayingAndRemoteCommands(for: webSnap))
        XCTAssertTrue(AudioSessionLeasePolicy.shouldSuppressSpokenCues(for: webSnap))

        // Remote media commands work when unlocked; when locked only mute/stop allowed (never unmute).
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: false, isMuted: true, hasActiveAudioLease: true),
            .voiceToggleMute
        )
        XCTAssertNil(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: true, isMuted: true, hasActiveAudioLease: true)
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: true, isMuted: false, hasActiveAudioLease: true),
            .voiceMute
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.stop, isLocked: true, isMuted: true, hasActiveAudioLease: true),
            .voiceStop
        )
        XCTAssertNil(
            AppLockPolicy.resolveRemoteVoiceCommand(.stop, isLocked: false, isMuted: false, hasActiveAudioLease: false)
        )
    }

    // MARK: - Background Spoken Cue Transition Detector & Privacy Gates

    func testSpokenCueEventDetectorEstablishesBaselineAndAnnouncesOnlyNewTransitions() {
        var detector = MacSpokenCueEventDetector()

        // First poll sets baseline — never spams cues for pre-existing approvals/failures.
        let baseline = detector.ingest(
            approvals: [(id: "appr-1", hostLabel: "mbp")],
            failedCIWatchIDs: ["ci-1"],
            isAuthenticated: true
        )
        XCTAssertTrue(baseline.isEmpty)
        XCTAssertTrue(detector.hasBaseline)

        // Repeating same IDs emits nothing.
        let unchanged = detector.ingest(
            approvals: [(id: "appr-1", hostLabel: "mbp")],
            failedCIWatchIDs: ["ci-1"],
            isAuthenticated: true
        )
        XCTAssertTrue(unchanged.isEmpty)

        // Newly arrived approval + newly failed CI emit one cue each, sanitizing unsafe host labels.
        let transitions = detector.ingest(
            approvals: [
                (id: "appr-1", hostLabel: "mbp"),
                (id: "appr-2", hostLabel: "rm -rf /etc/passwd"),
            ],
            failedCIWatchIDs: ["ci-1", "ci-2"],
            isAuthenticated: true
        )
        XCTAssertEqual(transitions, [
            SpokenCueRequest(kind: .approvalNeeded, hostLabel: nil),
            SpokenCueRequest(kind: .buildFailed, hostLabel: nil),
        ])

        // Valid short host label is preserved and formatted cleanly through SpokenCuePolicy.
        let validHostCue = detector.ingest(
            approvals: [(id: "appr-3", hostLabel: "dev-mac")],
            failedCIWatchIDs: ["ci-2"],
            isAuthenticated: true
        )
        XCTAssertEqual(validHostCue, [
            SpokenCueRequest(kind: .approvalNeeded, hostLabel: "dev-mac"),
        ])

        let decision = SpokenCuePolicy.evaluate(
            request: validHostCue[0],
            settings: SpokenCueSettings(isEnabled: true, allowWhileLocked: false),
            outputRoutes: [.bluetoothA2DP],
            hasActiveVoiceLease: false,
            isLocked: false,
            isAuthenticated: true
        )
        XCTAssertEqual(decision, .speak(text: "Approval needed on dev-mac"))

        // Built-in speakers and active voice leases suppress cues.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: validHostCue[0],
                settings: SpokenCueSettings(isEnabled: true, allowWhileLocked: false),
                outputRoutes: [.builtInSpeaker],
                hasActiveVoiceLease: false,
                isLocked: false
            ),
            .suppressed(.noHeadphoneRoute)
        )
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: validHostCue[0],
                settings: SpokenCueSettings(isEnabled: true, allowWhileLocked: false),
                outputRoutes: [.headphones],
                hasActiveVoiceLease: true,
                isLocked: false
            ),
            .suppressed(.activeVoiceLease)
        )

        // Default OFF suppresses everything.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: validHostCue[0],
                settings: .default,
                outputRoutes: [.headphones],
                hasActiveVoiceLease: false,
                isLocked: false
            ),
            .suppressed(.disabledByOptIn)
        )

        // Unauthenticated resets detector baseline cleanly.
        let loggedOut = detector.ingest(
            approvals: [(id: "appr-4", hostLabel: "mbp")],
            failedCIWatchIDs: ["ci-9"],
            isAuthenticated: false
        )
        XCTAssertTrue(loggedOut.isEmpty)
        XCTAssertFalse(detector.hasBaseline)
    }

    // MARK: - macOS Voice Mode Keyboard Router & Lifecycle Wipes

    func testVoiceModeKeyboardRouterAndMemoryOnlyCaptionWipes() {
        var state = VoiceModeState()
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertNil(MacVoiceModeKeyboardRouter.resolve(key: " ", state: state))

        // Locked refuses open and shortcuts.
        XCTAssertFalse(state.open(mode: .geminiLive, hostLabel: "mbp", isLocked: true))
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)

        // Open unlocked activates Keep-Awake and keyboard controls.
        XCTAssertTrue(state.open(mode: .geminiLive, hostLabel: "mbp", isLocked: false))
        XCTAssertTrue(state.shouldHoldKeepAwakeLease)
        XCTAssertEqual(MacVoiceModeKeyboardRouter.resolve(key: " ", state: state), .primaryTap)
        XCTAssertEqual(MacVoiceModeKeyboardRouter.resolve(key: "\u{1B}", state: state), .minimize)
        XCTAssertEqual(MacVoiceModeKeyboardRouter.resolve(key: ".", hasCommandModifier: true, state: state), .endSession)
        // Mute shortcut ignored while voice session is not yet active.
        XCTAssertNil(MacVoiceModeKeyboardRouter.resolve(key: "m", state: state))
        // Control/Option modifiers rejected.
        XCTAssertNil(MacVoiceModeKeyboardRouter.resolve(key: " ", hasControlOrOptionModifier: true, state: state))

        // Apply active voice state + live caption.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.4,
                playbackLevel: 0.1,
                phase: .listening,
                caption: VoiceCaptionUpdate(role: .user, text: "Check the build status", isFinal: false, turnId: "t1")
            ),
            isLocked: false
        )
        XCTAssertEqual(state.captions.count, 1)
        XCTAssertEqual(MacVoiceModeKeyboardRouter.resolve(key: "m", state: state), .toggleMute)

        // App Lock immediately dismisses Voice Mode, clears captions, and drops Keep-Awake.
        state.setLocked(true)
        XCTAssertFalse(state.isPresented)
        XCTAssertTrue(state.captions.isEmpty)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertNil(MacVoiceModeKeyboardRouter.resolve(key: " ", state: state))
    }

    // MARK: - macOS Meeting Recorder Sleep/Lock Policy, Crash Recovery & POSIX 0600/0700

    func testMacMeetingSleepPolicyAndAutoUploadGating() throws {
        XCTAssertTrue(MacMeetingSleepPolicy.shouldContinueRecordingOnAppLock(isActivelyRecording: true))
        XCTAssertFalse(MacMeetingSleepPolicy.shouldContinueRecordingOnAppLock(isActivelyRecording: false))
        XCTAssertTrue(MacMeetingSleepPolicy.shouldContinueRecordingOnDisplaySleep(isActivelyRecording: true))
        XCTAssertTrue(MacMeetingSleepPolicy.shouldPauseOnSystemSleep(isActivelyRecording: true))
        // Never silently auto-resume microphone capture after full system sleep wake.
        XCTAssertFalse(
            MacMeetingSleepPolicy.shouldAutoResumeOnSystemWake(
                wasPausedBySystemSleep: true,
                isLocked: false,
                hasAudioInputDevice: true
            )
        )
        XCTAssertTrue(
            MacMeetingSleepPolicy.shouldRolloverOnInputDeviceChange(
                isActivelyRecording: true,
                previousDeviceID: 42,
                newDeviceID: 99
            )
        )
        XCTAssertFalse(
            MacMeetingSleepPolicy.shouldRolloverOnInputDeviceChange(
                isActivelyRecording: true,
                previousDeviceID: 42,
                newDeviceID: 42
            )
        )

        let profileA = try ServerProfile(name: "Mac Studio", urlString: "https://studio.example.com", kind: .standalone)
        let profileB = try ServerProfile(name: "Other", urlString: "https://other.example.com", kind: .standalone)
        let session = MeetingRecordingSession(
            profileID: profileA.id,
            title: "Design Review",
            state: .pendingUpload,
            originSerialized: profileA.origin?.serialized
        )

        XCTAssertTrue(
            MacMeetingSleepPolicy.shouldAutoUploadOnStop(
                session: session,
                activeProfile: profileA,
                isLocked: false
            )
        )
        XCTAssertFalse(
            MacMeetingSleepPolicy.shouldAutoUploadOnStop(
                session: session,
                activeProfile: profileA,
                isLocked: true
            )
        )
        XCTAssertFalse(
            MacMeetingSleepPolicy.shouldAutoUploadOnStop(
                session: session,
                activeProfile: profileB,
                isLocked: false
            )
        )

        var detached = session
        detached.detachedFromServerReason = "Server removed"
        XCTAssertFalse(
            MacMeetingSleepPolicy.shouldAutoUploadOnStop(
                session: detached,
                activeProfile: profileA,
                isLocked: false
            )
        )
    }

    func testMeetingRecorderCrashRecoveryPOSIXPermissionsAndImmediateCleanupOnDiscard() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("MacVoiceMeetingTests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let profileID = UUID()
        let store = MeetingRecorderStore(
            stagingDirectoryURL: tempDir,
            chunkDurationSeconds: 60,
            maxTotalDurationSeconds: 7200,
            maxTotalDiskBytes: 128 * 1024 * 1024
        )

        // Starting while locked is strictly denied.
        XCTAssertThrowsError(
            try store.beginSession(profileID: profileID, title: "Locked Attempt", isLocked: true)
        ) { error in
            XCTAssertEqual(error as? MeetingRecorderError, .appLocked)
        }

        // Start session unlocked, write chunk 0, roll over to chunk 1, write chunk 1, simulate OS crash.
        let begun = try store.beginSession(
            profileID: profileID,
            vaultID: "vault-1",
            title: "Architecture Sync",
            originSerialized: "https://studio.example.com",
            serverLabel: "Mac Studio",
            isLocked: false
        )
        try Data(repeating: 0xAA, count: 4096).write(to: begun.fileURL)

        let rollover = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(let chunk1, let chunk1URL) = rollover else {
            return XCTFail("Expected .continued rollover")
        }
        try Data(repeating: 0xBB, count: 2048).write(to: chunk1URL)

        // Verify backup exclusion and macOS POSIX 0700 / 0600 permissions.
        let dirBackupExcluded = (try? tempDir.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) ?? false
        XCTAssertTrue(dirBackupExcluded)
        #if os(macOS)
        let dirAttrs = try FileManager.default.attributesOfItem(atPath: tempDir.path)
        let dirPerm = (dirAttrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(dirPerm, 0o700)
        let manifestAttrs = try FileManager.default.attributesOfItem(atPath: store.manifestFileURL.path)
        let manifestPerm = (manifestAttrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(manifestPerm, 0o600)
        let chunk0Attrs = try FileManager.default.attributesOfItem(atPath: begun.fileURL.path)
        let chunk0Perm = (chunk0Attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(chunk0Perm, 0o600)
        #endif

        // Re-instantiate store from disk to simulate relaunch after crash while chunk 1 was recording.
        let recoveredStore = MeetingRecorderStore(
            stagingDirectoryURL: tempDir,
            chunkDurationSeconds: 60,
            maxTotalDurationSeconds: 7200,
            maxTotalDiskBytes: 128 * 1024 * 1024
        )
        let recovered = try XCTUnwrap(recoveredStore.session(id: begun.session.id))
        XCTAssertEqual(recovered.state, .pendingUpload)
        XCTAssertEqual(recovered.chunks.count, 2)
        XCTAssertFalse(recovered.chunks[0].recoveredFromCrash)
        XCTAssertEqual(recovered.chunks[0].status, .staged)
        XCTAssertTrue(recovered.chunks[1].recoveredFromCrash)
        XCTAssertEqual(recovered.chunks[1].status, .staged)
        XCTAssertEqual(recovered.chunks[1].id, chunk1.id)

        // Export refused while locked, allowed when unlocked.
        XCTAssertThrowsError(try recoveredStore.exportableChunkURLs(forSessionID: begun.session.id, isLocked: true))
        XCTAssertEqual(try recoveredStore.exportableChunkURLs(forSessionID: begun.session.id, isLocked: false).count, 2)

        // Immediate local audio deletion on confirmed Notes save.
        let deletedCount = recoveredStore.recordNotesSavedAndDeleteLocalAudio(
            sessionID: begun.session.id,
            savedNotePath: "inbox/architecture-sync.md"
        )
        XCTAssertEqual(deletedCount, 2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))

        recoveredStore.completeAndCleanupSession(sessionID: begun.session.id)
        XCTAssertNil(recoveredStore.session(id: begun.session.id))
    }

    // MARK: - macOS Capabilities & Deep Links

    func testMacOSDefaultCapabilitiesAdvertiseVoiceAndSpokenCuesWithoutPaidFeatures() {
        let caps = BridgeCapabilities.macOSDefault()
        XCTAssertTrue(caps.audioSession)
        XCTAssertTrue(caps.nativeChrome)
        XCTAssertTrue(caps.voiceMode)
        XCTAssertTrue(caps.spokenCues)
        XCTAssertTrue(caps.offlineNotes)
        XCTAssertTrue(caps.diffViewer)
        XCTAssertTrue(caps.quickLook)

        // Paid / iOS-only features remain strictly disabled on macOS.
        XCTAssertFalse(caps.apns)
        XCTAssertFalse(caps.liveActivities)
        XCTAssertFalse(caps.pencilKit)
        XCTAssertFalse(caps.documentScanner)
        XCTAssertFalse(caps.liveTextScanner)
        XCTAssertFalse(caps.haptics)
        XCTAssertFalse(caps.spotlight)
        XCTAssertFalse(caps.pipStatusMonitor)
        XCTAssertFalse(caps.terminalControls)
    }

    func testVoiceModeAndMeetingRecorderDeepLinksParseAndDeferWhileLocked() throws {
        let voiceURL = try XCTUnwrap(URL(string: "pocketagent://voice-mode?host=mbp"))
        XCTAssertEqual(PocketAgentDeepLink.parse(voiceURL), .quickAction(.voiceMode, hostID: "mbp"))
        XCTAssertEqual(
            AppLockPolicy.evaluate(deepLink: .quickAction(.voiceMode, hostID: "mbp"), isLocked: true),
            .deferUntilUnlocked
        )

        let meetingURL = try XCTUnwrap(URL(string: "pocketagent://meeting-recorder?host=mbp"))
        XCTAssertEqual(PocketAgentDeepLink.parse(meetingURL), .quickAction(.meetingRecorder, hostID: "mbp"))
        XCTAssertEqual(
            AppLockPolicy.evaluate(deepLink: .quickAction(.meetingRecorder, hostID: "mbp"), isLocked: true),
            .deferUntilUnlocked
        )
    }
}
