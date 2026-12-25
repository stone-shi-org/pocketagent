import XCTest
@testable import PocketAgentCore

final class KeepAwakePolicyTests: XCTestCase {
    func testClosingOrHidingOneIPadSceneDoesNotDisableKeepAwakeInOtherVisibleWindows() {
        var state = KeepAwakeState()
        let windowA = UUID()
        let windowB = UUID()
        let serverID = UUID()

        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertTrue(state.setWebLease(true, for: windowA, profileID: serverID))
        XCTAssertTrue(state.setWebLease(true, for: windowB, profileID: serverID))
        XCTAssertEqual(state.activeLeaseCount, 3)

        // Minimizing or hitting a load error on windowA only releases windowA's own lease;
        // windowB and the user toggle remain active without app-level backgrounding.
        XCTAssertTrue(state.releaseWebOwner(windowA))
        XCTAssertFalse(state.isBackgrounded)
        XCTAssertTrue(state.userToggleEnabled)
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 2)

        // Even with user toggle off, windowB alone still keeps the screen awake.
        XCTAssertTrue(state.setUserToggle(false))
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 1)

        // Whole-app backgrounding disables the idle timer immediately, and app-level
        // foregrounding restores windowB's active lease.
        XCTAssertFalse(state.setBackgrounded(true))
        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertTrue(state.setBackgrounded(false))
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 1)
    }

    func testLeaseRequestedThenLockedNeverKeepsScreenAwakeWhileLockedAndReappliesOnUnlock() {
        var state = KeepAwakeState()
        let scene = UUID()
        let serverID = UUID()

        XCTAssertTrue(state.setWebLease(true, for: scene, profileID: serverID))
        XCTAssertTrue(state.shouldDisableIdleTimer)

        // Locking MUST re-enable the idle timer immediately while remembering the lease.
        XCTAssertFalse(state.setLocked(true))
        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 0)
        XCTAssertEqual(state.requestedWebLeaseCount, 1)

        // Unlocking automatically re-applies the retained web lease.
        XCTAssertTrue(state.setLocked(false))
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 1)
    }

    func testLeaseDeferredWhileLockedNeverDisablesIdleTimerUntilUnlockAndHonorsCancellation() {
        var state = KeepAwakeState(isLocked: true)
        let sceneA = UUID()
        let sceneB = UUID()

        // Deferred setKeepAwake(true) while locked records the request without disabling idle timer.
        XCTAssertFalse(state.setWebLease(true, for: sceneA))
        XCTAssertFalse(state.setWebLease(true, for: sceneB))
        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.requestedWebLeaseCount, 2)

        // Cancelling sceneB while still locked ensures it is not re-applied on unlock.
        XCTAssertFalse(state.setWebLease(false, for: sceneB))
        XCTAssertEqual(state.requestedWebLeaseCount, 1)

        XCTAssertTrue(state.setLocked(false))
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 1)
        XCTAssertEqual(state.webLeaseOwners, [sceneA])
    }

    func testLeaseSuspendedAcrossOfflineBlipReappliesAutomaticallyWhenBackOnline() {
        var state = KeepAwakeState()
        let scene = UUID()

        XCTAssertTrue(state.setWebLease(true, for: scene))
        XCTAssertTrue(state.shouldDisableIdleTimer)

        XCTAssertFalse(state.setNetworkConnected(false))
        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.requestedWebLeaseCount, 1)

        XCTAssertTrue(state.setNetworkConnected(true))
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 1)
    }

    func testCompoundInterruptionOnlyReappliesOnceUnlockedForegroundedAndOnline() {
        var state = KeepAwakeState()
        let scene = UUID()

        XCTAssertTrue(state.setWebLease(true, for: scene))
        XCTAssertFalse(state.setBackgrounded(true))
        XCTAssertFalse(state.setLocked(true))
        XCTAssertFalse(state.setNetworkConnected(false))

        // Foregrounding while still locked + offline keeps idle timer enabled.
        XCTAssertFalse(state.setBackgrounded(false))
        // Unlocking while still offline keeps idle timer enabled.
        XCTAssertFalse(state.setLocked(false))
        // Coming back online once foregrounded + unlocked restores keep-awake.
        XCTAssertTrue(state.setNetworkConnected(true))
        XCTAssertTrue(state.shouldDisableIdleTimer)
    }

    func testLogoutServerSwitchAndServerDeletionPermanentlyClearAffectedLeases() {
        var state = KeepAwakeState()
        let serverA = UUID()
        let serverB = UUID()
        let sceneA = UUID()
        let sceneB = UUID()

        // Logout clears affected profile/owner leases and user toggle even if locked.
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertTrue(state.setWebLease(true, for: sceneA, profileID: serverA))
        XCTAssertTrue(state.setWebLease(true, for: sceneB, profileID: serverB))
        XCTAssertFalse(state.setLocked(true))
        XCTAssertFalse(state.handleLogout(ownerID: sceneA, profileID: serverA))
        XCTAssertTrue(state.setLocked(false))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.webLeaseOwners, [sceneB])

        // Switching away from serverB clears serverB's lease.
        XCTAssertFalse(state.handleServerSwitched(from: serverB))
        XCTAssertEqual(state.requestedWebLeaseCount, 0)
        XCTAssertFalse(state.shouldDisableIdleTimer)

        // Deleting an inactive server removes only its leases while keeping active server & user toggle intact.
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertTrue(state.setWebLease(true, for: sceneA, profileID: serverA))
        XCTAssertTrue(state.setWebLease(true, for: sceneB, profileID: serverB))
        XCTAssertTrue(state.handleServerDeleted(profileID: serverB, wasActiveProfile: false, remainingProfilesEmpty: false))
        XCTAssertTrue(state.userToggleEnabled)
        XCTAssertEqual(state.webLeaseOwners, [sceneA])

        // Deleting the active server clears both its leases and the user toggle.
        XCTAssertFalse(state.handleServerDeleted(profileID: serverA, wasActiveProfile: true, remainingProfilesEmpty: true))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.requestedWebLeaseCount, 0)
        XCTAssertFalse(state.shouldDisableIdleTimer)
    }
}
