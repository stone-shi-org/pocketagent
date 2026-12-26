import XCTest
@testable import PocketAgentCore

final class VoiceModeTests: XCTestCase {
    private var originGuard: OriginGuard!
    private var mainFrame: BridgeFrameContext!

    override func setUpWithError() throws {
        originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        mainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 0,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/planner/chat-1")
        )
    }

    func testVoiceModeStateLifecycleAndCaptionClearingOnDismissLockLogoutAndServerSwitch() {
        var state = VoiceModeState()
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertTrue(state.captions.isEmpty)

        // Captions arriving while closed are never retained in memory.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.4,
                playbackLevel: 0.0,
                phase: .listening,
                caption: VoiceCaptionUpdate(role: .user, text: "Should not linger", isFinal: false, turnId: "t-0")
            ),
            isLocked: false
        )
        XCTAssertTrue(state.captions.isEmpty)

        // Opening unlocked presents overlay and acquires KeepAwake lease.
        XCTAssertTrue(state.open(mode: .geminiLive, hostLabel: "homesrv", isLocked: false))
        XCTAssertTrue(state.isPresented)
        XCTAssertTrue(state.shouldHoldKeepAwakeLease)
        XCTAssertEqual(state.hostLabel, "homesrv")

        // Streaming partial user & assistant captions update active turn strictly in memory.
        let speechHaptic = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.55,
                playbackLevel: 0.0,
                phase: .listening,
                caption: VoiceCaptionUpdate(role: .user, text: "Check the", isFinal: false, turnId: "t-1"),
                turnEvent: .speechStart
            ),
            isLocked: false
        )
        XCTAssertEqual(speechHaptic, .speechStart)
        XCTAssertEqual(speechHaptic?.hapticStyle, .light)
        XCTAssertEqual(state.captions.count, 1)
        XCTAssertEqual(state.captions[0].text, "Check the")

        // Progressive partial for same role + turn replaces in place rather than duplicating.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.45,
                phase: .listening,
                caption: VoiceCaptionUpdate(role: .user, text: "Check the build status", isFinal: true, turnId: "t-1")
            ),
            isLocked: false
        )
        XCTAssertEqual(state.captions.count, 1)
        XCTAssertEqual(state.captions[0].text, "Check the build status")
        XCTAssertTrue(state.captions[0].isFinal)

        // Assistant caption appends for the same turn; playbackLevel drives speaking phase.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.0,
                playbackLevel: 0.72,
                phase: .speaking,
                caption: VoiceCaptionUpdate(role: .assistant, text: "All tests are green.", isFinal: false, turnId: "t-1")
            ),
            isLocked: false
        )
        XCTAssertEqual(state.captions.count, 2)
        XCTAssertEqual(state.effectivePhase, .speaking)
        XCTAssertTrue(state.isInterruptActionPrimary)
        XCTAssertEqual(state.visualEnergy, 0.72, accuracy: 0.001)

        // New turnId replaces previous turn's captions so only active turn stays in memory.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.3,
                phase: .listening,
                caption: VoiceCaptionUpdate(role: .user, text: "Next question", isFinal: false, turnId: "t-2")
            ),
            isLocked: false
        )
        XCTAssertEqual(state.captions.count, 1)
        XCTAssertEqual(state.captions[0].text, "Next question")
        XCTAssertEqual(state.activeTurnID, "t-2")

        // 1) Dismiss clears captions and releases KeepAwake lease immediately.
        state.dismiss()
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertTrue(state.captions.isEmpty)
        XCTAssertNil(state.activeTurnID)

        // 2) App Lock dismisses immediately, wipes captions, releases KeepAwake lease, and denies re-opening.
        XCTAssertTrue(state.open(mode: .geminiLive, isLocked: false))
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.4,
                caption: VoiceCaptionUpdate(role: .assistant, text: "Active answer", isFinal: false, turnId: "t-3")
            ),
            isLocked: false
        )
        XCTAssertEqual(state.captions.count, 1)
        state.setLocked(true)
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertTrue(state.captions.isEmpty)
        XCTAssertNil(state.activeTurnID)
        XCTAssertFalse(state.open(mode: .geminiLive, isLocked: true))
        XCTAssertFalse(state.isPresented)
        // Incoming captions while locked are never stored.
        XCTAssertNil(state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.5,
                caption: VoiceCaptionUpdate(role: .user, text: "Locked speech", isFinal: false, turnId: "t-4"),
                turnEvent: .turnComplete
            ),
            isLocked: true
        ))
        XCTAssertTrue(state.captions.isEmpty)

        // 3) Logout clears everything immediately.
        state.setLocked(false)
        XCTAssertTrue(state.open(mode: .liveListen, hostLabel: "dev01", isLocked: false))
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .liveListen,
                muted: false,
                level: 0.4,
                caption: VoiceCaptionUpdate(role: .user, text: "Hello", isFinal: true, turnId: "t-5")
            ),
            isLocked: false
        )
        state.handleLogout()
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertTrue(state.captions.isEmpty)
        XCTAssertNil(state.hostLabel)
        XCTAssertEqual(state.voice, .inactive)

        // 4) Server switch clears everything immediately.
        XCTAssertTrue(state.open(mode: .geminiLive, hostLabel: "prod", isLocked: false))
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.3,
                caption: VoiceCaptionUpdate(role: .assistant, text: "Working on it", isFinal: false, turnId: "t-6")
            ),
            isLocked: false
        )
        state.handleServerSwitched()
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
        XCTAssertTrue(state.captions.isEmpty)
        XCTAssertNil(state.hostLabel)
    }

    func testBoundedCaptionBufferCapsLinesAndTotalScalars() {
        var state = VoiceModeState()
        XCTAssertTrue(state.open(mode: .geminiLive, isLocked: false))

        // Push more lines than `VoiceModeLimits.maxCaptionLines`, alternating roles.
        for idx in 0..<(VoiceModeLimits.maxCaptionLines + 8) {
            let role: VoiceCaptionRole = idx.isMultiple(of: 2) ? .user : .assistant
            let text = "Line \(idx) " + String(repeating: "x", count: VoiceModeLimits.maxCaptionTextLength + 50)
            _ = state.applyVoiceState(
                VoiceStateSyncPayload(
                    active: true,
                    mode: .geminiLive,
                    muted: false,
                    level: 0.2,
                    caption: VoiceCaptionUpdate(role: role, text: text, isFinal: true, turnId: "same-turn")
                ),
                isLocked: false
            )
            XCTAssertLessThanOrEqual(state.captions.count, VoiceModeLimits.maxCaptionLines)
            let totalScalars = state.captions.reduce(0) { $0 + $1.text.unicodeScalars.count }
            XCTAssertLessThanOrEqual(totalScalars, VoiceModeLimits.maxTotalCaptionScalars)
            for line in state.captions {
                XCTAssertLessThanOrEqual(line.text.unicodeScalars.count, VoiceModeLimits.maxCaptionTextLength)
            }
        }

        // clearCaptions turnEvent empties buffer immediately.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.1,
                turnEvent: .clearCaptions
            ),
            isLocked: false
        )
        XCTAssertTrue(state.captions.isEmpty)
    }

    func testTurnBoundaryHapticsAndEyesFreePrimaryActions() {
        var state = VoiceModeState()
        XCTAssertTrue(state.open(mode: .geminiLive, isLocked: false))

        // Inactive voice -> primary tap starts voice.
        XCTAssertEqual(
            state.actionForPrimaryTap(isLocked: false),
            NativeChromeActionPayload(action: .voiceStart, source: .voiceMode)
        )
        // Denied while locked.
        XCTAssertNil(state.actionForPrimaryTap(isLocked: true))
        XCTAssertNil(state.actionForToggleMute(isLocked: true))

        // Active listening -> primary tap toggles PTT/listening.
        let h1 = state.applyVoiceState(
            VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: false, level: 0.4, phase: .listening, turnEvent: .speechStart),
            isLocked: false
        )
        XCTAssertEqual(h1?.hapticStyle, .light)
        XCTAssertEqual(
            state.actionForPrimaryTap(isLocked: false),
            NativeChromeActionPayload(action: .voicePttToggle, source: .voiceMode)
        )

        // Assistant speaking -> primary tap interrupts.
        _ = state.applyVoiceState(
            VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: false, level: 0.0, playbackLevel: 0.65, phase: .speaking),
            isLocked: false
        )
        XCTAssertEqual(
            state.actionForPrimaryTap(isLocked: false),
            NativeChromeActionPayload(action: .voiceInterrupt, source: .voiceMode)
        )

        // Turn complete pulses `.success`; pending approval pulses `.warning`.
        let h2 = state.applyVoiceState(
            VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: false, level: 0.0, phase: .listening, turnEvent: .turnComplete),
            isLocked: false
        )
        XCTAssertEqual(h2?.hapticStyle, .success)

        let h3 = state.notePendingApprovalArrived(isLocked: false)
        XCTAssertEqual(h3?.hapticStyle, .warning)
        XCTAssertEqual(state.pendingApprovalsCount, 1)

        // End dismisses Voice Mode, clears captions, and emits `.voiceStop`.
        let endAction = state.actionForEndSession(isLocked: false)
        XCTAssertEqual(endAction, NativeChromeActionPayload(action: .voiceStop, source: .voiceMode))
        XCTAssertFalse(state.isPresented)
        XCTAssertFalse(state.shouldHoldKeepAwakeLease)
    }

    func testBridgeDecodesOpenVoiceModeAndExtendedSyncVoiceState() throws {
        // Valid openVoiceMode with optional mode and safe hostLabel.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openVoiceMode","mode":"gemini-live","hostLabel":"homesrv"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openVoiceMode(VoiceModeOpenRequest(mode: .geminiLive, hostLabel: "homesrv"))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openVoiceMode"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openVoiceMode(VoiceModeOpenRequest(mode: nil, hostLabel: nil))
        )

        // Rejects extra fields and unsafe hostLabel on openVoiceMode.
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openVoiceMode","prompt":"rm -rf /"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("prompt"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openVoiceMode","hostLabel":"sudo rm -rf /tmp"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("hostLabel"))
        }

        // Valid extended syncVoiceState with playbackLevel, phase, caption, and turnEvent.
        let decoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.3,"playbackLevel":0.8,"phase":"speaking","turnEvent":"speech-start","caption":{"role":"assistant","text":"Hello there","isFinal":false,"turnId":"turn_1"}}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decoded,
            .syncVoiceState(VoiceStateSyncPayload(
                active: true,
                mode: .geminiLive,
                muted: false,
                level: 0.3,
                playbackLevel: 0.8,
                phase: .speaking,
                caption: VoiceCaptionUpdate(role: .assistant, text: "Hello there", isFinal: false, turnId: "turn_1"),
                turnEvent: .speechStart
            ))
        )

        // Rejects disallowed caption keys and out-of-range playbackLevel.
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.2,"playbackLevel":1.5}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("playbackLevel"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.2,"caption":{"role":"user","text":"hi","secret":"no"}}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("secret"))
        }
    }
}
