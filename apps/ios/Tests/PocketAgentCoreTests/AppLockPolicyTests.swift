import XCTest
@testable import PocketAgentCore

final class AppLockPolicyTests: XCTestCase {
    func testAllowsAllEventsWhenUnlocked() {
        for event in AppLockGatedEvent.allCases {
            XCTAssertTrue(AppLockPolicy.allows(event, isLocked: false), "Expected \(event) allowed when unlocked")
            XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: false), .allow)
        }
    }

    func testBlocksInteractiveEventsAndDefersPendingIntentWhenLocked() {
        for event in AppLockGatedEvent.allCases {
            XCTAssertFalse(AppLockPolicy.allows(event, isLocked: true), "Expected \(event) blocked when locked")
            if event == .pendingIntent {
                XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: true), .deferUntilUnlocked)
            } else {
                XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: true), .deny)
            }
        }
    }

    func testRequiresAuthenticationForBothEnableAndDisable() {
        XCTAssertEqual(
            AppLockPolicy.authenticationRequirement(currentEnabled: false, requestedEnabled: true),
            .requireAuthentication
        )
        XCTAssertEqual(
            AppLockPolicy.authenticationRequirement(currentEnabled: true, requestedEnabled: false),
            .requireAuthentication
        )
        XCTAssertEqual(
            AppLockPolicy.authenticationRequirement(currentEnabled: false, requestedEnabled: false),
            .noChange
        )
        XCTAssertEqual(
            AppLockPolicy.authenticationRequirement(currentEnabled: true, requestedEnabled: true),
            .noChange
        )
    }

    func testRejectsToggleAttemptsWhileLockedOrAuthenticating() {
        let locked = AppLockState(isEnabled: true, isLocked: true)
        XCTAssertFalse(AppLockPolicy.shouldAllowToggleAttempt(state: locked, requestedEnabled: false, isAuthenticating: false))
        XCTAssertFalse(AppLockPolicy.shouldAllowToggleAttempt(state: locked, requestedEnabled: true, isAuthenticating: false))

        let unlockedEnabled = AppLockState(isEnabled: true, isLocked: false)
        XCTAssertTrue(AppLockPolicy.shouldAllowToggleAttempt(state: unlockedEnabled, requestedEnabled: false, isAuthenticating: false))
        XCTAssertFalse(AppLockPolicy.shouldAllowToggleAttempt(state: unlockedEnabled, requestedEnabled: false, isAuthenticating: true))
        XCTAssertFalse(AppLockPolicy.shouldAllowToggleAttempt(state: unlockedEnabled, requestedEnabled: true, isAuthenticating: false))

        let unlockedDisabled = AppLockState(isEnabled: false, isLocked: false)
        XCTAssertTrue(AppLockPolicy.shouldAllowToggleAttempt(state: unlockedDisabled, requestedEnabled: true, isAuthenticating: false))
        XCTAssertFalse(AppLockPolicy.shouldAllowToggleAttempt(state: unlockedDisabled, requestedEnabled: true, isAuthenticating: true))
    }

    func testResolveTogglePreservesStateOnFailureOrMidAuthLock() {
        let unlockedEnabled = AppLockState(isEnabled: true, isLocked: false)
        XCTAssertEqual(
            AppLockPolicy.resolveToggle(stateAfterAuth: unlockedEnabled, requestedEnabled: false, authenticationSucceeded: false),
            unlockedEnabled
        )
        XCTAssertEqual(
            AppLockPolicy.resolveToggle(stateAfterAuth: unlockedEnabled, requestedEnabled: false, authenticationSucceeded: true),
            AppLockState(isEnabled: false, isLocked: false)
        )

        // If the app backgrounded and locked while a disable prompt was awaiting
        // user input, even a stale `true` result must NOT disable or unlock App Lock.
        let lockedMidPrompt = AppLockState(isEnabled: true, isLocked: true)
        XCTAssertEqual(
            AppLockPolicy.resolveToggle(stateAfterAuth: lockedMidPrompt, requestedEnabled: false, authenticationSucceeded: true),
            lockedMidPrompt
        )

        let unlockedDisabled = AppLockState(isEnabled: false, isLocked: false)
        XCTAssertEqual(
            AppLockPolicy.resolveToggle(stateAfterAuth: unlockedDisabled, requestedEnabled: true, authenticationSucceeded: true),
            AppLockState(isEnabled: true, isLocked: false)
        )
        XCTAssertEqual(
            AppLockPolicy.resolveToggle(stateAfterAuth: unlockedDisabled, requestedEnabled: true, authenticationSucceeded: false),
            unlockedDisabled
        )
    }

    func testBackgroundLockAndPendingSheetPromotion() {
        XCTAssertTrue(AppLockPolicy.shouldLockOnBackground(isEnabled: true))
        XCTAssertFalse(AppLockPolicy.shouldLockOnBackground(isEnabled: false))

        XCTAssertFalse(AppLockPolicy.shouldPromotePendingSheet(isLocked: true, hasPendingSheet: true))
        XCTAssertFalse(AppLockPolicy.shouldPromotePendingSheet(isLocked: false, hasPendingSheet: false))
        XCTAssertTrue(AppLockPolicy.shouldPromotePendingSheet(isLocked: false, hasPendingSheet: true))
    }

    func testPendingIntentConsumptionRules() {
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .openRoute(rawRoute: "#/agents", hostID: nil), isLocked: true))
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .quickAction(.openAgents, hostID: nil), isLocked: true))
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .openSwitcher, isLocked: true))
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .prefillServer(urlString: "https://hub.example.com", name: nil), isLocked: true))

        XCTAssertTrue(AppLockPolicy.shouldConsumePendingIntent(deepLink: .openRoute(rawRoute: "#/agents", hostID: nil), isLocked: false))
        XCTAssertTrue(AppLockPolicy.shouldConsumePendingIntent(deepLink: .quickAction(.openAgents, hostID: nil), isLocked: false))
        // Switcher and prefill links are never executed from the deferred intent queue.
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .openSwitcher, isLocked: false))
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: .prefillServer(urlString: "https://hub.example.com", name: nil), isLocked: false))
    }
}
