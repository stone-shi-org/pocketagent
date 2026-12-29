import Foundation
import XCTest
@testable import PocketAgentCore

final class MacSystemIntegrationsTests: XCTestCase {

    // MARK: - 1. All Opt-In Integrations Default OFF

    func testAllOptInIntegrationsDefaultOffOnCleanInstall() {
        let suiteName = "MacSystemIntegrationsTests.defaults.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let snapshot = MacSystemIntegrationsDefaultsSnapshot(defaults: defaults)
        XCTAssertTrue(snapshot.allDisabled)
        XCTAssertFalse(snapshot.spotlightEnabled)
        XCTAssertFalse(snapshot.handoffEnabled)
        XCTAssertFalse(snapshot.floatingMonitorEnabled)
        XCTAssertFalse(snapshot.onDeviceSummaryEnabled)

        XCTAssertFalse(MacFloatingMiniMonitorPreferenceStore(defaults: defaults).isEnabled)
        XCTAssertFalse(OnDeviceSummaryPreferenceStore(defaults: defaults).isEnabled)
    }

    // MARK: - 2. Persisted ServerStore Reader for Headless In-App AppIntents

    @MainActor
    func testServerStoreLoadPersistedActiveProfileForHeadlessMacIntents() throws {
        let suiteName = "MacSystemIntegrationsTests.serverStore.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertNil(ServerStore.loadPersistedActiveProfile(defaults: defaults))

        let persistence = UserDefaultsServerStorePersistence(defaults: defaults)
        let store = ServerStore(persistence: persistence)
        let p1 = try store.add(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub, select: true)
        let p2 = try store.add(name: "Local Mac", urlString: "http://127.0.0.1:8787", kind: .standalone, select: false)

        let loaded1 = ServerStore.loadPersistedActiveProfile(defaults: defaults)
        XCTAssertEqual(loaded1?.id, p1.id)
        XCTAssertEqual(loaded1?.name, "Home Hub")

        XCTAssertTrue(store.select(id: p2.id))
        let loaded2 = ServerStore.loadPersistedActiveProfile(defaults: defaults)
        XCTAssertEqual(loaded2?.id, p2.id)
        XCTAssertEqual(ServerStore.loadPersistedState(defaults: defaults).profiles.count, 2)
    }

    // MARK: - 3. Dynamic AppEntity Cache & Headless App Lock Refusal

    func testEntityQueryEngineRefusesWhileLockedAndClearsOnLifecycleEvents() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa426-entity-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = PocketAgentEntityCacheStore(fileURL: dir.appendingPathComponent("entities.json"))
        let profileA = try ServerProfile(name: "Hub A", urlString: "https://hub-a.example.com", kind: .hub)
        let profileB = try ServerProfile(name: "Hub B", urlString: "https://hub-b.example.com", kind: .hub)

        let host = try XCTUnwrap(CachedHostEntityRecord(id: "mbp", displayName: "MBP", isDefault: true))
        let bot = try XCTUnwrap(CachedBotEntityRecord(
            workspaceID: "mentor",
            displayName: "Knowledge Mentor",
            hostID: "mbp",
            hostLabel: "MBP",
            isDefault: true
        ))
        let vault = try XCTUnwrap(CachedVaultEntityRecord(
            vaultID: "eng",
            displayName: "Engineering",
            hostID: "mbp",
            hostLabel: "MBP"
        ))
        try store.save(PocketAgentEntityCacheSnapshot(
            profileID: profileA.id,
            hosts: [host],
            bots: [bot],
            vaults: [vault]
        ))

        // Locked -> fail closed across Host, Bot, and Vault queries.
        let lockedEngine = PocketAgentEntityQueryEngine(
            store: store,
            lockChecker: StaticHeadlessAppLockChecker(locked: true),
            activeProfileIDProvider: { profileA.id }
        )
        XCTAssertThrowsError(try lockedEngine.suggestedHosts()) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }
        XCTAssertThrowsError(try lockedEngine.suggestedBots()) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }
        XCTAssertThrowsError(try lockedEngine.suggestedVaults()) { err in
            XCTAssertEqual(err as? HeadlessClientError, .appLocked)
        }

        // Unlocked on profileA -> returns non-sensitive pickers.
        let unlockedEngine = PocketAgentEntityQueryEngine(
            store: store,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            activeProfileIDProvider: { profileA.id }
        )
        XCTAssertEqual(try unlockedEngine.suggestedHosts().map(\.id), ["mbp"])
        XCTAssertEqual(try unlockedEngine.matchingBots("mentor").map(\.workspaceID), ["mentor"])
        XCTAssertEqual(try unlockedEngine.matchingVaults("eng").map(\.vaultID), ["eng"])

        // Switched to profileB -> profileA entities never leak.
        let switchedEngine = PocketAgentEntityQueryEngine(
            store: store,
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            activeProfileIDProvider: { profileB.id }
        )
        XCTAssertTrue(try switchedEngine.suggestedHosts().isEmpty)
        XCTAssertTrue(try switchedEngine.suggestedBots().isEmpty)
        XCTAssertTrue(try switchedEngine.suggestedVaults().isEmpty)

        // Logout / delete clears cached file.
        store.clear(forProfileID: profileA.id)
        XCTAssertNil(store.load())
    }

    // MARK: - 4. CoreSpotlight Opaque SHA-256 IDs, Lock Deferral & Wipes

    func testSpotlightOpaqueSHA256VectorsAndNativeItemBuilder() throws {
        // Standard FIPS 180-4 SHA-256 test vectors.
        XCTAssertEqual(
            SpotlightOpaqueIDBuilder.sha256Hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        )
        XCTAssertEqual(
            SpotlightOpaqueIDBuilder.sha256Hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        )
        XCTAssertEqual(
            SpotlightOpaqueIDBuilder.sha256Hex128("abc"),
            "ba7816bf8f01cfea414140de5dae2223"
        )

        let profile = try ServerProfile(name: "Studio Hub", urlString: "https://hub.example.com", kind: .hub)
        let serverID = profile.id.uuidString.lowercased()

        // Already opaque IDs from web are preserved untouched.
        let alreadyOpaque = SpotlightItem(
            id: "note:ba7816bf8f01cfea414140de5dae2223",
            kind: .note,
            title: "Architecture",
            route: "#/notes/v1/Architecture.md"
        )
        XCTAssertEqual(
            SpotlightOpaqueIDBuilder.ensureOpaqueItem(alreadyOpaque, serverID: serverID),
            alreadyOpaque
        )

        // Non-opaque IDs (raw path/UUID) are deterministically hashed into opaque SHA-256 IDs.
        let rawItem = SpotlightItem(
            id: "raw/secret/folder/path",
            kind: .project,
            title: "PocketAgent",
            route: "#/h/mbp"
        )
        let hashed = SpotlightOpaqueIDBuilder.ensureOpaqueItem(rawItem, serverID: serverID)
        XCTAssertTrue(SpotlightOpaqueIDBuilder.isOpaqueHashedID(hashed.id, kind: .project))
        XCTAssertFalse(hashed.id.contains("secret"))
        XCTAssertFalse(hashed.id.contains("raw"))

        // Round-trips cleanly through SpotlightDomain activity identifier parsing.
        let uniqueID = SpotlightDomain.uniqueIdentifier(serverID: serverID, item: hashed)
        let parsed = SpotlightDomain.parseActivityIdentifier(uniqueID)
        XCTAssertEqual(parsed?.serverID, serverID)
        XCTAssertEqual(parsed?.itemID, hashed.id)
        XCTAssertEqual(parsed?.route, "#/h/mbp")
        XCTAssertEqual(parsed?.kind, .project)

        // Native Fast-Path builder skips secret-like titles and builds opaque IDs only.
        let projects = [
            FleetProjectItem(cwd: "/tmp/app", name: "PocketAgent", workspaceLabel: "app", hostID: "mbp", hostLabel: "MBP"),
            FleetProjectItem(cwd: "/tmp/bad", name: "Bearer pah_1234567890abcdef1234", workspaceLabel: "bad", hostID: "mbp", hostLabel: "MBP"),
        ]
        let vaults = [
            FleetVaultItem(vaultID: "v-1", name: "Engineering", hostID: "mbp", hostLabel: "MBP"),
        ]
        let built = SpotlightOpaqueIDBuilder.buildNativeItems(
            profile: profile,
            projects: projects,
            vaults: vaults
        )
        XCTAssertEqual(built.count, 3) // server + Engineering vault + PocketAgent project (secret skipped)
        for item in built {
            XCTAssertTrue(SpotlightOpaqueIDBuilder.isOpaqueHashedID(item.id, kind: item.kind))
            XCTAssertFalse(item.title.contains("pah_"))
        }

        // State machine defers while locked, wipes immediately on toggle-off/logout/delete.
        var syncState = SpotlightSyncState(isEnabled: true, isLocked: true)
        let req = SpotlightSyncRequest(serverId: serverID, items: built)
        XCTAssertNil(syncState.receiveWebSync(req, forServerID: serverID))
        XCTAssertEqual(syncState.pendingServerCount, 1)

        let unlockTransition = syncState.setLocked(false)
        XCTAssertTrue(unlockTransition.shouldSyncServerProfiles)
        XCTAssertEqual(unlockTransition.flushed.count, 1)

        let offTransition = syncState.setEnabled(false)
        XCTAssertTrue(offTransition.shouldWipeAll)
        XCTAssertEqual(syncState.pendingServerCount, 0)
    }

    // MARK: - 5. Handoff Cross-Device Validation & Invalidation

    @MainActor
    func testHandoffDefaultOffOriginGuardAndLifecycleInvalidation() throws {
        let suiteName = "MacSystemIntegrationsTests.handoff.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let profile = try ServerProfile(name: "Studio Hub", urlString: "https://hub.example.com", kind: .hub)
        let routeURL = try XCTUnwrap(URL(string: "https://hub.example.com/#/h/mbp/notes/v1/Private%20Plan.md"))

        let manager = HandoffManager(defaults: defaults)
        XCTAssertFalse(manager.isEnabled)

        manager.setAuthenticated(true)
        manager.setConnected(true)
        manager.updateRoute(profile: profile, currentURL: routeURL)
        XCTAssertNil(manager.publishedPayload)
        XCTAssertNil(manager.currentActivity)

        // Opt-in enabled -> publishes generic title only (never note filename).
        manager.setEnabled(true)
        let published = try XCTUnwrap(manager.publishedPayload)
        XCTAssertEqual(published.title, "PocketAgent · Note")
        XCTAssertFalse(published.title.contains("Private"))
        let activity = try XCTUnwrap(manager.currentActivity)
        XCTAssertTrue(activity.isEligibleForHandoff)
        XCTAssertFalse(activity.isEligibleForSearch)

        // Incoming Handoff from iPhone/iPad validates cleanly against saved ServerStore profiles.
        let validIncoming = DeepLinkRouter.parseHandoffActivity(activity, savedProfiles: [profile])
        if case .success(let target) = validIncoming {
            XCTAssertEqual(target.serverProfileID, profile.id)
            XCTAssertEqual(target.hashRoute, "#/h/mbp/notes/v1/Private%20Plan.md")
        } else {
            XCTFail("Expected valid Handoff incoming target, got \(validIncoming)")
        }

        // Untrusted origin is strictly refused by OriginGuard.
        let otherServer = try ServerProfile(name: "Other", urlString: "https://other.example.com", kind: .standalone)
        let untrusted = DeepLinkRouter.parseHandoffActivity(activity, savedProfiles: [otherServer])
        XCTAssertEqual(untrusted, .failure(.untrustedOrigin))

        // Invalidated immediately on App Lock, disconnect, logout, and toggle off.
        manager.setLocked(true)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)

        manager.setLocked(false)
        XCTAssertNotNil(manager.currentActivity)

        manager.setConnected(false)
        XCTAssertNil(manager.currentActivity)

        manager.setConnected(true)
        XCTAssertNotNil(manager.currentActivity)

        manager.setAuthenticated(false)
        XCTAssertNil(manager.currentActivity)
        XCTAssertNil(manager.publishedPayload)
    }

    // MARK: - 6. Floating Mini-Monitor / PiP State Machine & Generic Counts Only

    func testFloatingMiniMonitorDefaultOffGenericCountsAndTeardownOnIdleLockLogout() throws {
        var machine = MacFloatingMiniMonitorStateMachine(
            isFeatureEnabled: false,
            isAuthenticated: true,
            isLocked: false
        )
        let busySnapshot = WidgetSummarySnapshot(
            profileID: UUID(),
            serverName: "Secret Project Server",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 1,
            activeAgents: 2,
            unreadCount: 0,
            queuedCount: 0
        )
        machine.applySummary(snapshot: busySnapshot, nowEpochSec: 1_000)

        // Default OFF -> never shows even when active.
        XCTAssertFalse(machine.canShowPanel)
        XCTAssertFalse(machine.shouldShowPanel)
        XCTAssertFalse(machine.setPanelPinned(true))

        // Opt-in enabled -> renders generic counts only (never leaks serverName).
        XCTAssertTrue(machine.setFeatureEnabled(true, activateIfPossible: true))
        XCTAssertTrue(machine.shouldShowPanel)
        let display = try XCTUnwrap(machine.displaySnapshot(nowEpochSec: 1_030))
        XCTAssertEqual(display.headline, "Approval Needed")
        XCTAssertEqual(display.subtitle, "1 approval waiting")
        XCTAssertFalse(display.headline.contains("Secret"))
        XCTAssertFalse(display.subtitle.contains("Secret"))

        // Idle -> torn down immediately.
        let idleSnapshot = WidgetSummarySnapshot(
            profileID: UUID(),
            serverName: "Secret Project Server",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 0,
            unreadCount: 0,
            queuedCount: 0
        )
        machine.applySummary(snapshot: idleSnapshot, nowEpochSec: 1_040)
        XCTAssertFalse(machine.shouldShowPanel)
        XCTAssertNil(machine.displaySnapshot(nowEpochSec: 1_040))

        // Active again + pinned -> torn down immediately on App Lock.
        machine.applySummary(snapshot: busySnapshot, nowEpochSec: 1_050)
        XCTAssertTrue(machine.setPanelPinned(true))
        XCTAssertTrue(machine.shouldShowPanel)
        machine.setLocked(true)
        XCTAssertFalse(machine.shouldShowPanel)
        XCTAssertNil(machine.displaySnapshot(nowEpochSec: 1_051))

        // Unlock does not pop a surprise panel without re-opting in; logout tears down & clears status.
        machine.setLocked(false)
        XCTAssertFalse(machine.shouldShowPanel)
        XCTAssertTrue(machine.setPanelPinned(true))
        machine.setAuthenticated(false)
        XCTAssertFalse(machine.shouldShowPanel)
        XCTAssertEqual(machine.status, .idle)
    }

    func testFloatingMiniMonitorExplicitWebRequestEnablesOnlyWhenEligible() {
        let activePayload = PiPStatusSyncPayload(
            activeKind: .agent,
            agentKind: .coding,
            phase: .running,
            pendingApprovals: 0,
            runningAgents: 1,
            ciPhase: nil,
            startedAtEpochSec: 1_000
        )

        var machine = MacFloatingMiniMonitorStateMachine(
            isFeatureEnabled: false,
            isAuthenticated: false,
            isLocked: true
        )
        machine.applyStatus(activePayload, nowEpochSec: 1_010)

        // Locked -> denied without flipping opt-in flag.
        let locked = machine.handleExplicitWebRequest(true)
        XCTAssertEqual(locked.result, .deniedLocked)
        XCTAssertFalse(locked.didEnableFeature)
        XCTAssertFalse(machine.isFeatureEnabled)

        // Unlocked but signed out -> denied without flipping opt-in flag.
        machine.setLocked(false)
        let signedOut = machine.handleExplicitWebRequest(true)
        XCTAssertEqual(signedOut.result, .deniedUnauthenticated)
        XCTAssertFalse(signedOut.didEnableFeature)
        XCTAssertFalse(machine.isFeatureEnabled)

        // Signed in but idle -> denied without flipping opt-in flag.
        machine.setAuthenticated(true)
        machine.applyStatus(.idle, nowEpochSec: 1_020)
        let idle = machine.handleExplicitWebRequest(true)
        XCTAssertEqual(idle.result, .deniedIdle)
        XCTAssertFalse(idle.didEnableFeature)
        XCTAssertFalse(machine.isFeatureEnabled)

        // Signed in, unlocked, active -> explicit click enables and shows pill.
        machine.applyStatus(activePayload, nowEpochSec: 1_030)
        let shown = machine.handleExplicitWebRequest(true)
        XCTAssertEqual(shown.result, .shown)
        XCTAssertTrue(shown.didEnableFeature)
        XCTAssertTrue(machine.isFeatureEnabled)
        XCTAssertTrue(machine.shouldShowPanel)

        // Second click while already enabled does not report a new enable transition.
        let reshown = machine.handleExplicitWebRequest(true)
        XCTAssertEqual(reshown.result, .shown)
        XCTAssertFalse(reshown.didEnableFeature)
        XCTAssertTrue(machine.shouldShowPanel)

        // Explicit hide collapses the pill without erasing the enabled preference.
        let hidden = machine.handleExplicitWebRequest(false)
        XCTAssertEqual(hidden.result, .hidden)
        XCTAssertFalse(hidden.didEnableFeature)
        XCTAssertTrue(machine.isFeatureEnabled)
        XCTAssertFalse(machine.shouldShowPanel)
    }

    // MARK: - 7. On-Device Apple Intelligence Policy (macOS 26 Guarded, Default OFF, Lock-Gated)

    func testOnDeviceSummaryPolicyDefaultOffLockGatedAndAvailabilityGuarded() {
        XCTAssertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: .unsupportedOS))
        XCTAssertFalse(OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: .frameworkUnavailable))
        XCTAssertTrue(OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: .available))

        // Default OFF -> denied even when available & unlocked.
        XCTAssertEqual(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: false,
                isLocked: false,
                availability: .available,
                inputText: "Error: fatal compiler failure on line 42 in MacShellWindowView.swift"
            ),
            .deniedToggleOff
        )

        // App Lock always evaluated first (fail-closed).
        XCTAssertEqual(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: true,
                isLocked: true,
                availability: .available,
                inputText: "Error: fatal compiler failure on line 42 in MacShellWindowView.swift"
            ),
            .deniedAppLocked
        )
        XCTAssertFalse(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled: true,
                isLocked: true,
                availability: .available
            )
        )

        // Older macOS SDK / OS < 26 -> cleanly denied.
        XCTAssertEqual(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: true,
                isLocked: false,
                availability: .unsupportedOS,
                inputText: "Error: fatal compiler failure on line 42 in MacShellWindowView.swift"
            ),
            .deniedModelUnavailable
        )

        // ANSI escape stripping & bounded prompt formatting.
        let prepared = OnDeviceSummaryPolicy.prepareInput(
            "\u{1B}[31mFAIL\u{1B}[0m Tests/FooTests.swift:12 assertion failed",
            kind: .terminalErrorLog
        )
        XCTAssertEqual(prepared.sanitizedText, "FAIL Tests/FooTests.swift:12 assertion failed")
        XCTAssertFalse(prepared.wasTruncated)
    }

    // MARK: - 8. macOS Services Menu & Dock Icon Menu Fail-Closed Policies

    func testMacServicesCapturePolicyFailClosedWhileLockedAndSanitizesSelection() {
        // Locked -> fails closed immediately without returning selection text.
        let locked = MacServicesCapturePolicy.evaluate(
            isLocked: true,
            urls: ["https://example.com/secret"],
            texts: ["Confidential selected text"]
        )
        XCTAssertEqual(locked, .deniedLocked(message: MacServicesCapturePolicy.lockedErrorMessage))

        // Unlocked plain text -> dailyNote prefill.
        let plain = MacServicesCapturePolicy.evaluate(
            isLocked: false,
            urls: [],
            texts: ["  Follow up on PA-426 review\0  "]
        )
        XCTAssertEqual(
            plain,
            .ready(MacServicesCapturePayload(
                text: "Follow up on PA-426 review",
                urlString: nil,
                suggestedDestination: .dailyNote
            ))
        )

        // Unlocked URL-only -> notesClip prefill.
        let clip = MacServicesCapturePolicy.evaluate(
            isLocked: false,
            urls: ["https://docs.swift.org/swift-book/"],
            texts: []
        )
        XCTAssertEqual(
            clip,
            .ready(MacServicesCapturePayload(
                text: "",
                urlString: "https://docs.swift.org/swift-book/",
                suggestedDestination: .notesClip
            ))
        )

        // Unsafe URL scheme without text -> rejected as empty selection.
        let unsafe = MacServicesCapturePolicy.evaluate(
            isLocked: false,
            urls: ["javascript:alert(1)", "file:///etc/passwd"],
            texts: ["   "]
        )
        XCTAssertEqual(unsafe, .emptySelection(message: MacServicesCapturePolicy.emptySelectionErrorMessage))
    }

    func testMacDockMenuPolicyFailClosedWhileLockedAndServerGated() {
        // Locked -> exposes ONLY Unlock, refuses all 4 interactive actions.
        let lockedItems = MacDockMenuPolicy.items(isLocked: true, hasActiveServer: true)
        XCTAssertEqual(lockedItems.map(\.action), [.unlock])
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .quickCapture, isLocked: true, hasActiveServer: true))
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .attentionInbox, isLocked: true, hasActiveServer: true))
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .newWindow, isLocked: true, hasActiveServer: true))
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .voiceMode, isLocked: true, hasActiveServer: true))
        XCTAssertTrue(MacDockMenuPolicy.allowsExecution(action: .unlock, isLocked: true, hasActiveServer: true))

        // Unlocked without active server -> Quick Capture & New Window enabled; Inbox & Voice Mode disabled.
        let noServerItems = MacDockMenuPolicy.items(isLocked: false, hasActiveServer: false)
        XCTAssertEqual(noServerItems.map(\.action), [.quickCapture, .attentionInbox, .newWindow, .voiceMode])
        XCTAssertTrue(noServerItems[0].isEnabled)
        XCTAssertFalse(noServerItems[1].isEnabled)
        XCTAssertTrue(noServerItems[2].isEnabled)
        XCTAssertFalse(noServerItems[3].isEnabled)
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .attentionInbox, isLocked: false, hasActiveServer: false))
        XCTAssertFalse(MacDockMenuPolicy.allowsExecution(action: .voiceMode, isLocked: false, hasActiveServer: false))

        // Unlocked with active server -> all 4 enabled and executable.
        let readyItems = MacDockMenuPolicy.items(isLocked: false, hasActiveServer: true)
        XCTAssertEqual(readyItems.map(\.action), [.quickCapture, .attentionInbox, .newWindow, .voiceMode])
        XCTAssertTrue(readyItems.allSatisfy(\.isEnabled))
        XCTAssertTrue(MacDockMenuPolicy.allowsExecution(action: .quickCapture, isLocked: false, hasActiveServer: true))
        XCTAssertTrue(MacDockMenuPolicy.allowsExecution(action: .attentionInbox, isLocked: false, hasActiveServer: true))
        XCTAssertTrue(MacDockMenuPolicy.allowsExecution(action: .newWindow, isLocked: false, hasActiveServer: true))
        XCTAssertTrue(MacDockMenuPolicy.allowsExecution(action: .voiceMode, isLocked: false, hasActiveServer: true))
    }
}
