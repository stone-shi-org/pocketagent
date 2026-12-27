package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkPathStateTest {

    @Test
    fun classifierDistinguishesWifiCellularWiredVpnAndOffline() {
        assertEquals(
            NetworkInterfaceType.NONE,
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied = false, usesWiFi = true)),
        )
        assertEquals(
            NetworkInterfaceType.WIFI,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, interfaceNames = listOf("wlan0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.CELLULAR,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesCellular = true, interfaceNames = listOf("rmnet0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.WIRED,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesWiredEthernet = true, interfaceNames = listOf("eth0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.VPN,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, usesVpn = true, interfaceNames = listOf("wlan0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.VPN,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, interfaceNames = listOf("tun0", "wlan0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.VPN,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesOther = true, interfaceNames = listOf("tailscale0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.VPN,
            NetworkPathClassifier.classify(
                RawNetworkPathSnapshot(isSatisfied = true, usesOther = true, interfaceNames = listOf("wg0")),
            ),
        )
        assertEquals(
            NetworkInterfaceType.OTHER,
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied = true, usesOther = true)),
        )
    }

    @Test
    fun wifiToCellularTriggersInterfaceSwitchAndGenerationBumpAfterDebounce() {
        val tracker = NetworkPathTransitionTracker(debounceMs = 250L)
        val wifi = RawNetworkPathSnapshot(
            isSatisfied = true,
            usesWiFi = true,
            interfaceNames = listOf("wlan0"),
            networkHandle = 100L,
        )
        val cellular = RawNetworkPathSnapshot(
            isSatisfied = true,
            usesCellular = true,
            interfaceNames = listOf("rmnet0"),
            networkHandle = 200L,
        )

        // Baseline seed does NOT bump generation or dispatch reconnect event.
        val initial = tracker.recordRawUpdate(wifi, atMs = 1_000L)
        assertEquals(
            NetworkPathTransition.Initial(
                NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.WIFI, generation = 0),
            ),
            initial,
        )
        assertEquals(false, initial?.shouldDispatchWebEvent)
        assertEquals(0, tracker.generation)

        // Switching Wi-Fi -> Cellular is debounced for 250 ms.
        assertNull(tracker.recordRawUpdate(cellular, atMs = 1_100L))
        assertEquals(1_350L, tracker.nextFlushDeadlineMs)
        assertNull(tracker.flushIfDue(atMs = 1_349L))

        val switched = tracker.flushIfDue(atMs = 1_350L)
        assertEquals(
            NetworkPathTransition.InterfaceSwitched(
                NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.CELLULAR, generation = 1),
            ),
            switched,
        )
        assertEquals(true, switched?.shouldDispatchWebEvent)
        assertEquals(1, tracker.generation)
        assertTrue(tracker.isOnline)
        assertEquals(NetworkInterfaceType.CELLULAR, tracker.currentInterfaceType)
    }

    @Test
    fun rapidFlappingCoalescesWithinDebounceWindow() {
        val tracker = NetworkPathTransitionTracker(debounceMs = 250L)
        val wifi = RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, interfaceNames = listOf("wlan0"))
        val offline = RawNetworkPathSnapshot(isSatisfied = false)
        val cellular = RawNetworkPathSnapshot(isSatisfied = true, usesCellular = true, interfaceNames = listOf("rmnet0"))

        tracker.recordRawUpdate(wifi, atMs = 0L)
        assertNull(tracker.recordRawUpdate(offline, atMs = 100L))
        assertNull(tracker.recordRawUpdate(cellular, atMs = 220L))
        assertNull(tracker.flushIfDue(atMs = 469L))

        val settled = tracker.flushIfDue(atMs = 470L)
        assertEquals(
            NetworkPathTransition.InterfaceSwitched(
                NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.CELLULAR, generation = 1),
            ),
            settled,
        )
        assertEquals(1, tracker.generation)
    }

    @Test
    fun offlineThenRecoveryBumpsGenerationAndSuppressesOfflineDispatch() {
        val tracker = NetworkPathTransitionTracker(debounceMs = 250L)
        val wifi = RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, interfaceNames = listOf("wlan0"))
        val offline = RawNetworkPathSnapshot(isSatisfied = false)

        tracker.recordRawUpdate(wifi, atMs = 0L)

        tracker.recordRawUpdate(offline, atMs = 1_000L)
        val wentOffline = tracker.flushIfDue(atMs = 1_250L)
        assertEquals(
            NetworkPathTransition.WentOffline(
                NetworkChangeEventPayload(online = false, interfaceType = NetworkInterfaceType.NONE, generation = 0),
            ),
            wentOffline,
        )
        assertEquals(false, wentOffline?.shouldDispatchWebEvent)
        assertFalse(tracker.isOnline)
        assertEquals(0, tracker.generation)

        // Duplicate offline update remains Unchanged.
        tracker.recordRawUpdate(offline, atMs = 2_000L)
        assertEquals(NetworkPathTransition.Unchanged, tracker.flushIfDue(atMs = 2_250L))

        // Recovery back to Wi-Fi bumps generation and dispatches web event.
        tracker.recordRawUpdate(wifi, atMs = 3_000L)
        val recovered = tracker.flushIfDue(atMs = 3_250L)
        assertEquals(
            NetworkPathTransition.Recovered(
                NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.WIFI, generation = 1),
            ),
            recovered,
        )
        assertEquals(true, recovered?.shouldDispatchWebEvent)
        assertTrue(tracker.isOnline)
        assertEquals(1, tracker.generation)
    }

    @Test
    fun underlyingWifiToCellularUnderActiveVpnStillBumpsGeneration() {
        val tracker = NetworkPathTransitionTracker(debounceMs = 250L)
        val vpnOnWifi = RawNetworkPathSnapshot(
            isSatisfied = true,
            usesWiFi = true,
            usesVpn = true,
            interfaceNames = listOf("tun0", "wlan0"),
        )
        val vpnOnCellular = RawNetworkPathSnapshot(
            isSatisfied = true,
            usesCellular = true,
            usesVpn = true,
            interfaceNames = listOf("tun0", "rmnet0"),
        )

        tracker.recordRawUpdate(vpnOnWifi, atMs = 0L)
        tracker.recordRawUpdate(vpnOnCellular, atMs = 500L)
        val transition = tracker.flushIfDue(atMs = 750L)

        assertEquals(
            NetworkPathTransition.InterfaceSwitched(
                NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.VPN, generation = 1),
            ),
            transition,
        )
        assertEquals(true, transition?.shouldDispatchWebEvent)
    }

    @Test
    fun briefUnsatisfiedBounceBackToSameInterfaceTriggersRecoveryAndJsonMatchesContract() {
        val tracker = NetworkPathTransitionTracker(debounceMs = 250L)
        val wifi = RawNetworkPathSnapshot(isSatisfied = true, usesWiFi = true, interfaceNames = listOf("wlan0"))
        val offline = RawNetworkPathSnapshot(isSatisfied = false)

        tracker.recordRawUpdate(wifi, atMs = 0L)
        // Identical satisfied snapshot with no drop emits Unchanged.
        tracker.recordRawUpdate(wifi, atMs = 100L)
        assertEquals(NetworkPathTransition.Unchanged, tracker.flushIfDue(atMs = 350L))
        assertEquals(0, tracker.generation)

        // Brief drop + return within the debounce window still bumps generation to probe stale sockets.
        tracker.recordRawUpdate(offline, atMs = 1_000L)
        tracker.recordRawUpdate(wifi, atMs = 1_080L)
        val recovered = tracker.flushIfDue(atMs = 1_330L)
        val expectedPayload = NetworkChangeEventPayload(
            online = true,
            interfaceType = NetworkInterfaceType.WIFI,
            generation = 1,
        )
        assertEquals(NetworkPathTransition.Recovered(expectedPayload), recovered)
        assertEquals("""{"online":true,"interfaceType":"wifi","generation":1}""", expectedPayload.toSafeJavaScriptJson())
    }
}
