import DesktopHelperCore
import XCTest

final class StateClassifierTests: XCTestCase {
    func testReadySnapshotProducesReadyHealth() {
        let snap = MacSessionSnapshot()
        XCTAssertNil(StateClassifier.classify(snapshot: snap, for: .health))
        let health = StateClassifier.buildHealth(snapshot: snap)
        XCTAssertTrue(health.ok)
        XCTAssertEqual(health.state, "ready")
        XCTAssertNil(health.code)
        XCTAssertNil(health.missingPermissions)
        XCTAssertTrue(health.screenRecordingGranted)
        XCTAssertTrue(health.accessibilityGranted)
        XCTAssertFalse(health.secureInputEnabled)
    }

    func testMissingBothTccPermissionsReportsPermissionMissingWithSystemSettingsPaths() {
        let snap = MacSessionSnapshot(
            screenRecordingGranted: false,
            accessibilityGranted: false
        )
        let health = StateClassifier.buildHealth(snapshot: snap)
        XCTAssertFalse(health.ok)
        XCTAssertEqual(health.state, "permission_missing")
        XCTAssertEqual(health.code, DesktopErrorCodes.permissionDenied)
        XCTAssertEqual(health.missingPermissions?.map(\.id), [.screenRecording, .accessibility])
        XCTAssertEqual(
            health.missingPermissions?.first?.settingsPath,
            "System Settings > Privacy & Security > Screen Recording"
        )
        XCTAssertEqual(
            health.missingPermissions?.last?.settingsPath,
            "System Settings > Privacy & Security > Accessibility"
        )
        XCTAssertTrue(health.hint?.contains("System Settings > Privacy & Security > Screen Recording") == true)
        XCTAssertTrue(health.hint?.contains("System Settings > Privacy & Security > Accessibility") == true)
    }

    func testMissingAccessibilityOnlyAllowsScreenCaptureButBlocksAccessibilityAndHealth() {
        let snap = MacSessionSnapshot(
            screenRecordingGranted: true,
            accessibilityGranted: false
        )
        XCTAssertNil(StateClassifier.classify(snapshot: snap, for: .screenCapture))

        let axErr = StateClassifier.classify(snapshot: snap, for: .accessibility)
        XCTAssertEqual(axErr?.code, DesktopErrorCodes.permissionDenied)
        XCTAssertEqual(axErr?.missingPermissions, [.accessibility])

        let health = StateClassifier.buildHealth(snapshot: snap)
        XCTAssertFalse(health.ok)
        XCTAssertEqual(health.state, "permission_missing")
        XCTAssertEqual(health.missingPermissions, [.accessibility])
    }

    func testNotOnConsoleAndLoginWindowAndScreenLockedPriority() {
        let noSession = MacSessionSnapshot(hasSessionDictionary: false, onConsole: false)
        XCTAssertEqual(StateClassifier.classify(snapshot: noSession, for: .health)?.code, DesktopErrorCodes.notOnConsole)

        let loginWin = MacSessionSnapshot(loginDone: false)
        XCTAssertEqual(StateClassifier.classify(snapshot: loginWin, for: .health)?.code, DesktopErrorCodes.loginWindow)
        XCTAssertEqual(StateClassifier.buildHealth(snapshot: loginWin).state, "secure-desktop")

        let locked = MacSessionSnapshot(screenIsLocked: true)
        XCTAssertEqual(StateClassifier.classify(snapshot: locked, for: .health)?.code, DesktopErrorCodes.screenLocked)
        XCTAssertEqual(StateClassifier.buildHealth(snapshot: locked).state, "secure-desktop")
    }

    func testDisplayAsleepAndSecureInputEnabled() {
        let asleep = MacSessionSnapshot(displayAsleep: true)
        XCTAssertEqual(StateClassifier.classify(snapshot: asleep, for: .screenCapture)?.code, DesktopErrorCodes.displayAsleep)
        XCTAssertNil(StateClassifier.classify(snapshot: asleep, for: .accessibility))

        let secureInput = MacSessionSnapshot(secureInputEnabled: true)
        XCTAssertEqual(StateClassifier.classify(snapshot: secureInput, for: .keyboardInput)?.code, DesktopErrorCodes.secureInputEnabled)
        XCTAssertNil(StateClassifier.classify(snapshot: secureInput, for: .screenCapture))
        XCTAssertNil(StateClassifier.classify(snapshot: secureInput, for: .pointerInput))
    }

    func testParseSessionDictionary() {
        let empty = StateClassifier.parseSessionDictionary(nil)
        XCTAssertFalse(empty.hasSessionDictionary)
        XCTAssertFalse(empty.onConsole)

        let active = StateClassifier.parseSessionDictionary([
            "kCGSSessionOnConsoleKey": true,
            "kCGSessionLoginDoneKey": true,
            "CGSSessionScreenIsLocked": false,
        ])
        XCTAssertTrue(active.hasSessionDictionary)
        XCTAssertTrue(active.onConsole)
        XCTAssertTrue(active.loginDone)
        XCTAssertFalse(active.screenIsLocked)

        let locked = StateClassifier.parseSessionDictionary([
            "kCGSSessionOnConsoleKey": 1,
            "kCGSessionLoginDoneKey": 1,
            "CGSSessionScreenIsLocked": 1,
        ])
        XCTAssertTrue(locked.screenIsLocked)
    }
}
