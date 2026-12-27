package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepAwakePolicyTest {

    @Test
    fun closingOneWindowDoesNotDisableKeepAwakeInOtherVisibleWindows() {
        var state = KeepAwakeState()
        assertFalse(state.userToggleEnabled)
        assertFalse(state.shouldKeepScreenOn)

        state = state.withUserToggle(true)
            .withWebLease(active = true, ownerId = "main-1", profileId = "srv-1")
            .withWebLease(active = true, ownerId = "breakout-1", profileId = "srv-1")
        assertEquals(3, state.activeLeaseCount)
        assertTrue(state.shouldKeepScreenOn)

        // Closing or hitting a load error on main-1 only releases main-1's lease.
        state = state.withoutWebOwner("main-1")
        assertFalse(state.isBackgrounded)
        assertTrue(state.userToggleEnabled)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(2, state.activeLeaseCount)

        // Turning off the manual toggle still keeps breakout-1's web lease active.
        state = state.withUserToggle(false)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(1, state.activeLeaseCount)

        // Whole-app backgrounding releases FLAG_KEEP_SCREEN_ON immediately and foregrounding restores breakout-1.
        state = state.withBackgrounded(true)
        assertFalse(state.shouldKeepScreenOn)
        assertEquals(0, state.activeLeaseCount)
        state = state.withBackgrounded(false)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(1, state.activeLeaseCount)
    }

    @Test
    fun leaseRequestedThenLockedReleasesImmediatelyAndRestoresOnUnlock() {
        var state = KeepAwakeState()
            .withUserToggle(true)
            .withWebLease(active = true, ownerId = "main-1", profileId = "srv-1")
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(2, state.activeLeaseCount)

        // Locking clears manual toggle & disables screen-on immediately while retaining web lease in RAM.
        state = state.withLocked(true)
        assertFalse(state.shouldKeepScreenOn)
        assertFalse(state.userToggleEnabled)
        assertEquals(0, state.activeLeaseCount)
        assertEquals(1, state.requestedWebLeaseCount)

        // Unlocking restores the web lease automatically (manual toggle stays OFF).
        state = state.withLocked(false)
        assertFalse(state.userToggleEnabled)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(1, state.activeLeaseCount)
    }

    @Test
    fun leaseDeferredWhileLockedNeverKeepsScreenOnUntilUnlockAndHonorsCancellation() {
        var state = KeepAwakeState(isLocked = true)

        // Manual toggle refused while locked
        state = state.withUserToggle(true)
        assertFalse(state.userToggleEnabled)

        // Deferred web leases recorded in memory without enabling FLAG_KEEP_SCREEN_ON
        state = state.withWebLease(active = true, ownerId = "main-1", profileId = "srv-1")
            .withWebLease(active = true, ownerId = "breakout-1", profileId = "srv-1")
        assertFalse(state.shouldKeepScreenOn)
        assertEquals(2, state.requestedWebLeaseCount)

        // Cancelling breakout-1 while locked removes it before unlock
        state = state.withWebLease(active = false, ownerId = "breakout-1")
        assertEquals(1, state.requestedWebLeaseCount)

        state = state.withLocked(false)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(1, state.activeLeaseCount)
        assertEquals(setOf("main-1"), state.webLeaseOwners)
    }

    @Test
    fun offlineAndCompoundInterruptionsRestoreOnlyOnceUnlockedForegroundedAndOnline() {
        var state = KeepAwakeState()
            .withWebLease(active = true, ownerId = "main-1", profileId = "srv-1")
        assertTrue(state.shouldKeepScreenOn)

        state = state.withNetworkConnected(false)
        assertFalse(state.shouldKeepScreenOn)
        assertEquals(1, state.requestedWebLeaseCount)

        state = state.withBackgrounded(true).withLocked(true)
        assertFalse(state.shouldKeepScreenOn)

        // Foregrounding while locked + offline -> still OFF
        state = state.withBackgrounded(false)
        assertFalse(state.shouldKeepScreenOn)

        // Unlocking while offline -> still OFF
        state = state.withLocked(false)
        assertFalse(state.shouldKeepScreenOn)

        // Back online once foregrounded + unlocked -> restores cleanly
        state = state.withNetworkConnected(true)
        assertTrue(state.shouldKeepScreenOn)
        assertEquals(1, state.activeLeaseCount)
    }

    @Test
    fun logoutServerSwitchAndServerDeletionPermanentlyClearAffectedLeases() {
        var state = KeepAwakeState()
            .withUserToggle(true)
            .withWebLease(active = true, ownerId = "win-a", profileId = "srv-a")
            .withWebLease(active = true, ownerId = "win-b", profileId = "srv-b")
            .withLocked(true)

        // Logout clears srv-a leases even while locked; unlocking keeps only srv-b.
        state = state.onLogout(ownerId = "win-a", profileId = "srv-a").withLocked(false)
        assertFalse(state.userToggleEnabled)
        assertEquals(setOf("win-b"), state.webLeaseOwners)
        assertTrue(state.shouldKeepScreenOn)

        // Switching away from srv-b permanently clears srv-b's lease.
        state = state.onServerSwitched(previousProfileId = "srv-b")
        assertEquals(0, state.requestedWebLeaseCount)
        assertFalse(state.shouldKeepScreenOn)

        // Deleting an inactive server keeps active server lease and manual toggle intact.
        state = state.withUserToggle(true)
            .withWebLease(active = true, ownerId = "win-a", profileId = "srv-a")
            .withWebLease(active = true, ownerId = "win-b", profileId = "srv-b")
            .onServerDeleted(profileId = "srv-b", wasActiveProfile = false, remainingProfilesEmpty = false)
        assertTrue(state.userToggleEnabled)
        assertEquals(setOf("win-a"), state.webLeaseOwners)

        // Deleting the active server clears both its leases and the manual toggle.
        state = state.onServerDeleted(profileId = "srv-a", wasActiveProfile = true, remainingProfilesEmpty = true)
        assertFalse(state.userToggleEnabled)
        assertEquals(0, state.requestedWebLeaseCount)
        assertFalse(state.shouldKeepScreenOn)
    }
}
