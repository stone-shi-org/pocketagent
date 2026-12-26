import XCTest
@testable import PocketAgentCore

final class SpokenCuePolicyTests: XCTestCase {
    func testDefaultOptInIsStrictlyOff() {
        let defaults = SpokenCueSettings.default
        XCTAssertFalse(defaults.isEnabled)
        XCTAssertFalse(defaults.allowWhileLocked)

        let decision = SpokenCuePolicy.evaluate(
            request: SpokenCueRequest(kind: .agentFinished, hostLabel: "homesrv"),
            settings: defaults,
            outputRoutes: [.bluetoothA2DP],
            hasActiveVoiceLease: false,
            isLocked: false
        )
        XCTAssertEqual(decision, .suppressed(.disabledByOptIn))
        XCTAssertNil(decision.spokenText)
    }

    func testHeadphoneAndBluetoothOnlyRouteGating() {
        let enabled = SpokenCueSettings(isEnabled: true, allowWhileLocked: false)
        let req = SpokenCueRequest(kind: .agentFinished, hostLabel: "homesrv")

        // Allowed headphone / Bluetooth output routes.
        let allowedRoutes: [SpokenCueAudioRouteKind] = [
            .headphones,
            .bluetoothA2DP,
            .bluetoothHFP,
            .bluetoothLE,
        ]
        for route in allowedRoutes {
            XCTAssertTrue(route.isHeadphoneOrBluetooth, "Expected \(route) to be allowed")
            let decision = SpokenCuePolicy.evaluate(
                request: req,
                settings: enabled,
                outputRoutes: [route],
                hasActiveVoiceLease: false,
                isLocked: false
            )
            XCTAssertEqual(decision, .speak(text: "Agent finished on homesrv"), "Failed for \(route)")
        }

        // Disallowed speaker / receiver / car / line-out / empty routes stay strictly silent.
        let blockedRoutes: [[SpokenCueAudioRouteKind]] = [
            [],
            [.builtInSpeaker],
            [.builtInReceiver],
            [.carAudio],
            [.lineOut],
            [.airPlay],
            [.other],
            [.builtInSpeaker, .builtInReceiver],
        ]
        for routes in blockedRoutes {
            let decision = SpokenCuePolicy.evaluate(
                request: req,
                settings: enabled,
                outputRoutes: routes,
                hasActiveVoiceLease: false,
                isLocked: false
            )
            XCTAssertEqual(decision, .suppressed(.noHeadphoneRoute), "Expected silence for \(routes)")
        }
    }

    func testSuppressesDuringActiveVoiceLeaseAndAppLockUnlessOptedIn() {
        let enabled = SpokenCueSettings(isEnabled: true, allowWhileLocked: false)
        let req = SpokenCueRequest(kind: .approvalNeeded, hostLabel: "dev01")

        // Active Gemini Live / dictation / live-listen audio lease suppresses cues.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: req,
                settings: enabled,
                outputRoutes: [.bluetoothA2DP],
                hasActiveVoiceLease: true,
                isLocked: false
            ),
            .suppressed(.activeVoiceLease)
        )

        // Signed-out state suppresses cues.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: req,
                settings: enabled,
                outputRoutes: [.bluetoothA2DP],
                hasActiveVoiceLease: false,
                isLocked: false,
                isAuthenticated: false
            ),
            .suppressed(.unauthenticated)
        )

        // App Lock suppresses cues by default.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: req,
                settings: enabled,
                outputRoutes: [.bluetoothA2DP],
                hasActiveVoiceLease: false,
                isLocked: true
            ),
            .suppressed(.appLocked)
        )

        // Explicit locked-cue opt-in permits fixed-template cue while locked on headphones.
        let allowLocked = SpokenCueSettings(isEnabled: true, allowWhileLocked: true)
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: req,
                settings: allowLocked,
                outputRoutes: [.bluetoothHFP],
                hasActiveVoiceLease: false,
                isLocked: true
            ),
            .speak(text: "Approval needed on dev01")
        )
    }

    func testCooldownDeduplicatesRepeatedCuesOfSameKindOnly() {
        let enabled = SpokenCueSettings(isEnabled: true, allowWhileLocked: false)
        let t0 = Date(timeIntervalSince1970: 1_735_150_000)
        let t1 = t0.addingTimeInterval(2.0)
        let t2 = t0.addingTimeInterval(5.0)
        let lastSpoken: [SpokenCueKind: Date] = [.agentFinished: t0]

        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: SpokenCueRequest(kind: .agentFinished),
                settings: enabled,
                outputRoutes: [.headphones],
                hasActiveVoiceLease: false,
                isLocked: false,
                now: t1,
                lastSpokenAtByKind: lastSpoken,
                cooldownSeconds: 4.0
            ),
            .suppressed(.cooldownActive)
        )

        // A different cue kind still speaks immediately.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: SpokenCueRequest(kind: .approvalNeeded),
                settings: enabled,
                outputRoutes: [.headphones],
                hasActiveVoiceLease: false,
                isLocked: false,
                now: t1,
                lastSpokenAtByKind: lastSpoken,
                cooldownSeconds: 4.0
            ),
            .speak(text: "Approval needed")
        )

        // Same cue speaks again after cooldown expires.
        XCTAssertEqual(
            SpokenCuePolicy.evaluate(
                request: SpokenCueRequest(kind: .agentFinished),
                settings: enabled,
                outputRoutes: [.headphones],
                hasActiveVoiceLease: false,
                isLocked: false,
                now: t2,
                lastSpokenAtByKind: lastSpoken,
                cooldownSeconds: 4.0
            ),
            .speak(text: "Agent finished")
        )
    }

    func testStrictFixedTemplatePrivacyRejectsRawCommandsPromptsPathsDiffsAndSecrets() throws {
        // All 6 exact fixed templates.
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .agentFinished), "Agent finished")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .agentFinished, hostLabel: "homesrv"), "Agent finished on homesrv")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .approvalNeeded), "Approval needed")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .approvalNeeded, hostLabel: "Mac Studio"), "Approval needed on Mac Studio")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .buildFailed), "Build failed")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .buildPassed), "Build passed")
        // Build cues stay strictly fixed templates regardless of hostLabel.
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .buildFailed, hostLabel: "homesrv"), "Build failed")
        XCTAssertEqual(SpokenCuePolicy.formatAnnouncement(kind: .buildPassed, hostLabel: "homesrv"), "Build passed")

        // Unsafe hostLabel values (commands, file paths, prompts, diffs, secrets) are rejected
        // and NEVER spoken aloud.
        let unsafeInputs = [
            "rm -rf /tmp/workspace",
            "sudo apt upgrade -y",
            "git push --force origin main",
            "/etc/passwd",
            "apps/server/src/auth.ts",
            "C:\\Users\\admin\\secrets.txt",
            "+++ b/src/secret.ts",
            "@@ -1,4 +1,4 @@",
            "Please deploy the production database migration right now",
            "sk-1234567890abcdefghijklmno",
            "pah_0123456789abcdef",
            "Bearer eyJhbGciOiJIUzI1NiJ9",
            "host; curl evil.com",
            "host$(whoami)",
            "line1\nline2",
            String(repeating: "a", count: SpokenCueLimits.maxHostLabelScalars + 1),
        ]

        for unsafe in unsafeInputs {
            XCTAssertNil(
                SpokenCuePolicy.validateHostLabel(unsafe),
                "Expected validateHostLabel to reject unsafe input: \(unsafe)"
            )
            // Formatting falls back strictly to the bare fixed template.
            XCTAssertEqual(
                SpokenCuePolicy.formatAnnouncement(kind: .approvalNeeded, hostLabel: unsafe),
                "Approval needed"
            )
        }

        // Bridge validator rejects raw command/prompt/body/diff/text fields outright.
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let mainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 0,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/")
        )

        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"announceStatusCue","kind":"agent-finished","hostLabel":"homesrv"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .announceStatusCue(SpokenCueRequest(kind: .agentFinished, hostLabel: "homesrv"))
        )

        let disallowedPayloads: [(String, BridgeMessageError)] = [
            (#"{"type":"announceStatusCue","kind":"approval-needed","command":"rm -rf /"}"#, .disallowedField("command")),
            (#"{"type":"announceStatusCue","kind":"agent-finished","prompt":"secret prompt"}"#, .disallowedField("prompt")),
            (#"{"type":"announceStatusCue","kind":"build-failed","diff":"+++ a/b"}"#, .disallowedField("diff")),
            (#"{"type":"announceStatusCue","kind":"build-passed","text":"Read this aloud"}"#, .disallowedField("text")),
            (#"{"type":"announceStatusCue","kind":"approval-needed","hostLabel":"rm -rf /"}"#, .invalidField("hostLabel")),
            (#"{"type":"announceStatusCue","kind":"custom-text"}"#, .invalidField("kind")),
        ]
        for (raw, expected) in disallowedPayloads {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected)
            }
        }
    }
}
