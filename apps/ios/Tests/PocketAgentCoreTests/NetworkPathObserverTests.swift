import XCTest
@testable import PocketAgentCore

final class NetworkPathObserverTests: XCTestCase {
    func testClassifierDistinguishesWiFiCellularWiredVPNAndOffline() {
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: false, usesWiFi: true)),
            .none
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, interfaceNames: ["en0"])),
            .wifi
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesCellular: true, interfaceNames: ["pdp_ip0"])),
            .cellular
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesWiredEthernet: true, interfaceNames: ["en5"])),
            .wired
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, usesOther: true, interfaceNames: ["utun4", "en0"])),
            .vpn
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesOther: true, interfaceNames: ["wg0"])),
            .vpn
        )
        XCTAssertEqual(
            NetworkPathClassifier.classify(RawNetworkPathSnapshot(isSatisfied: true, usesOther: true)),
            .other
        )
    }

    func testWiFiToCellularTriggersInterfaceSwitchAndGenerationBumpAfterDebounce() {
        var tracker = NetworkPathTransitionTracker(debounceMs: 250)
        let wifi = RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, interfaceNames: ["en0"])
        let cellular = RawNetworkPathSnapshot(isSatisfied: true, usesCellular: true, interfaceNames: ["pdp_ip0"])

        // Baseline seed does NOT bump generation or trigger a reconnect event.
        let initial = tracker.recordRawUpdate(wifi, atMs: 1_000)
        XCTAssertEqual(
            initial,
            .initial(NetworkChangeEventPayload(online: true, interfaceType: .wifi, generation: 0))
        )
        XCTAssertEqual(initial?.shouldDispatchWebEvent, false)
        XCTAssertEqual(tracker.generation, 0)

        // Switching Wi-Fi -> cellular is debounced for 250 ms.
        XCTAssertNil(tracker.recordRawUpdate(cellular, atMs: 1_100))
        XCTAssertNil(tracker.flushIfDue(atMs: 1_349))

        let switched = tracker.flushIfDue(atMs: 1_350)
        XCTAssertEqual(
            switched,
            .interfaceSwitched(NetworkChangeEventPayload(online: true, interfaceType: .cellular, generation: 1))
        )
        XCTAssertEqual(switched?.shouldDispatchWebEvent, true)
        XCTAssertEqual(tracker.generation, 1)
        XCTAssertTrue(tracker.isOnline)
        XCTAssertEqual(tracker.currentInterfaceType, .cellular)
    }

    func testRapidFlappingCoalescesWithinDebounceWindow() {
        var tracker = NetworkPathTransitionTracker(debounceMs: 250)
        let wifi = RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, interfaceNames: ["en0"])
        let offline = RawNetworkPathSnapshot(isSatisfied: false)
        let cellular = RawNetworkPathSnapshot(isSatisfied: true, usesCellular: true, interfaceNames: ["pdp_ip0"])

        _ = tracker.recordRawUpdate(wifi, atMs: 0)
        XCTAssertNil(tracker.recordRawUpdate(offline, atMs: 100))
        XCTAssertNil(tracker.recordRawUpdate(cellular, atMs: 220))
        // Still within 250 ms of the latest update (220 + 250 = 470).
        XCTAssertNil(tracker.flushIfDue(atMs: 469))

        let settled = tracker.flushIfDue(atMs: 470)
        XCTAssertEqual(
            settled,
            .interfaceSwitched(NetworkChangeEventPayload(online: true, interfaceType: .cellular, generation: 1))
        )
        XCTAssertEqual(tracker.generation, 1)
    }

    func testOfflineThenRecoveryBumpsGenerationAndSuppressesOfflineDispatch() {
        var tracker = NetworkPathTransitionTracker(debounceMs: 250)
        let wifi = RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, interfaceNames: ["en0"])
        let offline = RawNetworkPathSnapshot(isSatisfied: false)

        _ = tracker.recordRawUpdate(wifi, atMs: 0)

        _ = tracker.recordRawUpdate(offline, atMs: 1_000)
        let wentOffline = tracker.flushIfDue(atMs: 1_250)
        XCTAssertEqual(
            wentOffline,
            .wentOffline(NetworkChangeEventPayload(online: false, interfaceType: .none, generation: 0))
        )
        XCTAssertEqual(wentOffline?.shouldDispatchWebEvent, false)
        XCTAssertFalse(tracker.isOnline)
        XCTAssertEqual(tracker.generation, 0)

        // Duplicate offline update stays `.unchanged`.
        _ = tracker.recordRawUpdate(offline, atMs: 2_000)
        XCTAssertEqual(tracker.flushIfDue(atMs: 2_250), .unchanged)

        // Recovery back to Wi-Fi bumps generation and dispatches web event.
        _ = tracker.recordRawUpdate(wifi, atMs: 3_000)
        let recovered = tracker.flushIfDue(atMs: 3_250)
        XCTAssertEqual(
            recovered,
            .recovered(NetworkChangeEventPayload(online: true, interfaceType: .wifi, generation: 1))
        )
        XCTAssertEqual(recovered?.shouldDispatchWebEvent, true)
        XCTAssertTrue(tracker.isOnline)
        XCTAssertEqual(tracker.generation, 1)
    }

    func testUnderlyingWiFiToCellularUnderActiveVPNStillBumpsGeneration() {
        var tracker = NetworkPathTransitionTracker(debounceMs: 250)
        let vpnOnWiFi = RawNetworkPathSnapshot(
            isSatisfied: true,
            usesWiFi: true,
            usesOther: true,
            interfaceNames: ["utun4", "en0"]
        )
        let vpnOnCellular = RawNetworkPathSnapshot(
            isSatisfied: true,
            usesCellular: true,
            usesOther: true,
            interfaceNames: ["utun4", "pdp_ip0"]
        )

        _ = tracker.recordRawUpdate(vpnOnWiFi, atMs: 0)
        _ = tracker.recordRawUpdate(vpnOnCellular, atMs: 500)
        let transition = tracker.flushIfDue(atMs: 750)

        XCTAssertEqual(
            transition,
            .interfaceSwitched(NetworkChangeEventPayload(online: true, interfaceType: .vpn, generation: 1))
        )
        XCTAssertEqual(transition?.shouldDispatchWebEvent, true)
    }

    func testBriefUnsatisfiedBounceBackToSameInterfaceTriggersRecovery() {
        var tracker = NetworkPathTransitionTracker(debounceMs: 250)
        let wifi = RawNetworkPathSnapshot(isSatisfied: true, usesWiFi: true, interfaceNames: ["en0"])
        let offline = RawNetworkPathSnapshot(isSatisfied: false)

        _ = tracker.recordRawUpdate(wifi, atMs: 0)
        // Identical satisfied snapshot with no drop emits `.unchanged`.
        _ = tracker.recordRawUpdate(wifi, atMs: 100)
        XCTAssertEqual(tracker.flushIfDue(atMs: 350), .unchanged)
        XCTAssertEqual(tracker.generation, 0)

        // Brief drop + return within the debounce window still bumps generation to probe stale sockets.
        _ = tracker.recordRawUpdate(offline, atMs: 1_000)
        _ = tracker.recordRawUpdate(wifi, atMs: 1_080)
        let recovered = tracker.flushIfDue(atMs: 1_330)
        XCTAssertEqual(
            recovered,
            .recovered(NetworkChangeEventPayload(online: true, interfaceType: .wifi, generation: 1))
        )
        XCTAssertEqual(tracker.generation, 1)
    }
}
