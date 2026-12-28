import XCTest
@testable import PocketAgentCore

final class MacCompanionTests: XCTestCase {
    // MARK: - Menu-Bar Status Badge Formatting

    func testMenuBarStatusBadgePrioritizesApprovalsOverCIAndRunningAgents() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)

        let approvalsSnapshot = WidgetSummarySnapshot(
            serverName: "Home Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 3,
            activeAgents: 5,
            onlineHosts: 2,
            totalHosts: 2,
            ciRunningCount: 1,
            ciPassedCount: 4,
            ciFailedCount: 2,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
        let approvalModel = MacMenuBarStatusFormatter.format(snapshot: approvalsSnapshot)
        XCTAssertEqual(approvalModel.tone, .approvalNeeded)
        XCTAssertEqual(approvalModel.symbolName, "exclamationmark.shield.fill")
        XCTAssertEqual(approvalModel.badgeText, "3")
        XCTAssertEqual(approvalModel.statusHeadline, "3 approvals waiting")
        XCTAssertEqual(approvalModel.ciSummaryText, "2 CI failed")
        XCTAssertEqual(approvalModel.hostsSummaryText, "2/2 hosts online")
        XCTAssertTrue(approvalModel.accessibilityLabel.contains("3 approvals waiting"))

        // Capping at 99+ keeps the macOS menu bar compact.
        let overflowApprovals = WidgetSummarySnapshot(
            serverName: "Home Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 142,
            activeAgents: 120,
            fetchedAt: now
        )
        let overflowModel = MacMenuBarStatusFormatter.format(snapshot: overflowApprovals)
        XCTAssertEqual(overflowModel.tone, .approvalNeeded)
        XCTAssertEqual(overflowModel.badgeText, "99+")
    }

    func testMenuBarStatusBadgeFormatsCIFailuresAndNeverFabricatesCIOKWhenUnknown() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)

        let ciFailed = WidgetSummarySnapshot(
            serverName: "mbp",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 2,
            ciRunningCount: 0,
            ciPassedCount: 1,
            ciFailedCount: 2,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
        let ciModel = MacMenuBarStatusFormatter.format(snapshot: ciFailed)
        XCTAssertEqual(ciModel.tone, .ciFailed)
        XCTAssertEqual(ciModel.symbolName, "xmark.octagon.fill")
        XCTAssertEqual(ciModel.badgeText, "CI 2")
        XCTAssertEqual(ciModel.statusHeadline, "2 CI builds failed")
        XCTAssertEqual(ciModel.ciSummaryText, "2 CI failed")

        // CI failure badge caps at "CI 99+".
        let ciOverflow = WidgetSummarySnapshot(
            serverName: "mbp",
            serverKind: .standalone,
            reachability: .online,
            ciFailedCount: 150,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
        XCTAssertEqual(MacMenuBarStatusFormatter.format(snapshot: ciOverflow).badgeText, "CI 99+")

        // Unknown CI status must never show "CI OK" or trigger a CI failure badge.
        let unknownCI = WidgetSummarySnapshot(
            serverName: "mbp",
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 0,
            ciRunningCount: 0,
            ciPassedCount: 0,
            ciFailedCount: 0,
            ciStatusKnown: false,
            fetchedAt: now
        )
        let unknownModel = MacMenuBarStatusFormatter.format(snapshot: unknownCI)
        XCTAssertEqual(unknownModel.tone, .idle)
        XCTAssertEqual(unknownModel.badgeText, "")
        XCTAssertNil(unknownModel.ciSummaryText)
        XCTAssertEqual(unknownModel.statusDetail, "No agents running")
    }

    func testMenuBarStatusFormatsRunningDegradedOfflineUnauthLockedAndLiveOverrides() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)

        // Running agents without approvals/CI failures
        let running = WidgetSummarySnapshot(
            serverName: "Home Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 0,
            activeAgents: 4,
            onlineHosts: 3,
            totalHosts: 3,
            ciPassedCount: 5,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
        let runningModel = MacMenuBarStatusFormatter.format(snapshot: running)
        XCTAssertEqual(runningModel.tone, .running)
        XCTAssertEqual(runningModel.badgeText, "4")
        XCTAssertEqual(runningModel.ciSummaryText, "CI OK (5)")

        // Live AttentionInboxStore count overrides stale snapshot counts immediately
        let liveCleared = MacMenuBarStatusFormatter.format(
            snapshot: WidgetSummarySnapshot(
                serverName: "Home Hub",
                serverKind: .hub,
                reachability: .online,
                pendingApprovals: 2,
                activeAgents: 1,
                fetchedAt: now
            ),
            livePendingApprovals: 0,
            liveFailedCICount: 0
        )
        XCTAssertEqual(liveCleared.tone, .running)
        XCTAssertEqual(liveCleared.pendingApprovals, 0)
        XCTAssertEqual(liveCleared.badgeText, "1")

        // Degraded idle Hub
        let degraded = WidgetSummarySnapshot(
            serverName: "Home Hub",
            serverKind: .hub,
            reachability: .degraded,
            onlineHosts: 1,
            totalHosts: 2,
            fetchedAt: now
        )
        let degradedModel = MacMenuBarStatusFormatter.format(snapshot: degraded)
        XCTAssertEqual(degradedModel.tone, .degraded)
        XCTAssertEqual(degradedModel.badgeText, "")
        XCTAssertEqual(degradedModel.hostsSummaryText, "1/2 hosts online")

        // Restricted states must hide all counts
        for reachability in [WidgetReachability.locked, .unauthenticated, .unconfigured] {
            let restricted = WidgetSummarySnapshot(
                serverName: "Home Hub",
                serverKind: .hub,
                reachability: reachability,
                pendingApprovals: 5,
                activeAgents: 3,
                ciFailedCount: 2,
                ciStatusKnown: true,
                fetchedAt: now
            )
            let formatted = MacMenuBarStatusFormatter.format(
                snapshot: restricted,
                livePendingApprovals: 5,
                liveFailedCICount: 2
            )
            XCTAssertEqual(formatted.badgeText, "")
            XCTAssertEqual(formatted.pendingApprovals, 0)
            XCTAssertEqual(formatted.runningAgents, 0)
            XCTAssertEqual(formatted.ciFailedCount, 0)
            XCTAssertNil(formatted.ciSummaryText)
        }

        // Nil snapshot -> unconfigured
        let nilModel = MacMenuBarStatusFormatter.format(snapshot: nil)
        XCTAssertEqual(nilModel.tone, .unconfigured)
        XCTAssertEqual(nilModel.badgeText, "")
    }

    func testDecodesHubHostRowsFromExistingHubSummaryEndpoint() throws {
        let json = """
        {
          "totals": {
            "needYou": 1, "running": 3, "unread": 2, "idle": 1, "queued": 0,
            "byKind": {
              "coding": { "needYou": 1, "running": 2, "unread": 1, "idle": 1 },
              "pocket": { "needYou": 0, "running": 1, "unread": 1 }
            }
          },
          "hosts": [
            {
              "hostId": "homesrv",
              "label": "Home Server",
              "online": true,
              "status": "ok",
              "summary": {
                "needYou": 1, "running": 2, "unread": 1, "idle": 0, "queued": 0,
                "byKind": {
                  "coding": { "needYou": 1, "running": 2, "unread": 1, "idle": 0 },
                  "pocket": { "needYou": 0, "running": 0, "unread": 0 }
                },
                "computedAt": 1750000000000
              }
            },
            {
              "hostId": "mbp",
              "label": "MacBook Pro",
              "online": false,
              "status": "unreachable"
            }
          ],
          "computedAt": 1750000000000
        }
        """
        let rows = MacHubHostSummaryDecoder.decodeHosts(from: Data(json.utf8))
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0].id, "homesrv")
        XCTAssertEqual(rows[0].label, "Home Server")
        XCTAssertTrue(rows[0].isHealthy)
        XCTAssertEqual(rows[0].runningAgents, 2)
        XCTAssertEqual(rows[0].pendingApprovals, 1)
        XCTAssertEqual(rows[0].route, "#/h/homesrv/agents")

        XCTAssertEqual(rows[1].id, "mbp")
        XCTAssertFalse(rows[1].isHealthy)
        XCTAssertEqual(rows[1].runningAgents, 0)
    }

    // MARK: - Global Hotkey Parsing, Formatting & Conflict Validation

    func testDefaultHotkeyConfigurationIsOptInWithValidCarbonKeyCodes() {
        let defaults = MacHotkeyConfiguration.default
        XCTAssertFalse(defaults.isEnabled)
        XCTAssertEqual(defaults.quickCapture, MacHotkeyShortcut(key: .space, modifiers: [.option]))
        XCTAssertEqual(defaults.quickCapture.displayString, "⌥Space")
        XCTAssertEqual(defaults.quickCapture.storageString, "option+space")
        XCTAssertEqual(defaults.quickCapture.key.carbonKeyCode, 0x31)
        XCTAssertEqual(defaults.quickCapture.modifiers.carbonMask, 0x0800)

        XCTAssertEqual(defaults.commandPalette, MacHotkeyShortcut(key: .k, modifiers: [.option, .command]))
        XCTAssertEqual(defaults.commandPalette.displayString, "⌥⌘K")
        XCTAssertEqual(defaults.commandPalette.storageString, "option+command+k")
        XCTAssertEqual(defaults.commandPalette.key.carbonKeyCode, 0x28)
        XCTAssertEqual(defaults.commandPalette.modifiers.carbonMask, 0x0900)

        XCTAssertNil(MacHotkeyValidator.validateAssignments(defaults.assignments))
    }

    func testHotkeyParsingSupportsGlyphAndWordNotationRoundTrip() throws {
        let cases: [(String, MacHotkeyShortcut, String)] = [
            ("⌥Space", MacHotkeyShortcut(key: .space, modifiers: [.option]), "⌥Space"),
            ("Option+Space", MacHotkeyShortcut(key: .space, modifiers: [.option]), "⌥Space"),
            ("alt+spacebar", MacHotkeyShortcut(key: .space, modifiers: [.option]), "⌥Space"),
            ("⌥⌘K", MacHotkeyShortcut(key: .k, modifiers: [.option, .command]), "⌥⌘K"),
            ("Cmd+Option+k", MacHotkeyShortcut(key: .k, modifiers: [.option, .command]), "⌥⌘K"),
            ("Ctrl+Shift+P", MacHotkeyShortcut(key: .p, modifiers: [.control, .shift]), "⌃⇧P"),
            ("⌃⌥⇧⌘F8", MacHotkeyShortcut(key: .f8, modifiers: [.control, .option, .shift, .command]), "⌃⌥⇧⌘F8"),
        ]

        for (raw, expected, display) in cases {
            let parsed = try MacHotkeyShortcut.parse(raw).get()
            XCTAssertEqual(parsed, expected, "Failed parsing \(raw)")
            XCTAssertEqual(parsed.displayString, display)
            // Storage round-trip must parse back identically.
            let roundTripped = try MacHotkeyShortcut.parse(parsed.storageString).get()
            XCTAssertEqual(roundTripped, expected)
        }
    }

    func testHotkeyValidatorRejectsInvalidUnsafeAndReservedMacOSShortcuts() {
        XCTAssertEqual(MacHotkeyShortcut.parse(""), .failure(.emptyInput))
        XCTAssertEqual(MacHotkeyShortcut.parse("   "), .failure(.emptyInput))
        XCTAssertEqual(MacHotkeyShortcut.parse("⌥⌘"), .failure(.missingKey))
        XCTAssertEqual(MacHotkeyShortcut.parse("Space"), .failure(.missingModifier))
        XCTAssertEqual(MacHotkeyShortcut.parse("K"), .failure(.missingModifier))
        XCTAssertEqual(MacHotkeyShortcut.parse("⇧Space"), .failure(.shiftOnlyNotAllowed))
        XCTAssertEqual(MacHotkeyShortcut.parse("Shift+K"), .failure(.shiftOnlyNotAllowed))
        XCTAssertEqual(MacHotkeyShortcut.parse("⌥BogusKey"), .failure(.unknownToken("BogusKey")))

        // Reserved macOS system shortcuts must be rejected.
        let reservedInputs = [
            "⌘Space",
            "⌃Space",
            "⌃⌥Space",
            "⌘Tab",
            "⌘⇧Tab",
            "⌘Q",
            "⌘W",
            "⌘H",
            "⌥⌘H",
            "⌘M",
            "⌘C",
            "⌘V",
            "⌘⇧4",
            "⌃⌘Q",
            "⌥⌘Esc",
        ]
        for reserved in reservedInputs {
            switch MacHotkeyShortcut.parse(reserved) {
            case .failure(.reservedSystemShortcut):
                break
            case let other:
                XCTFail("Expected reservedSystemShortcut for \(reserved), got \(other)")
            }
        }
    }

    func testHotkeyConfigurationDetectsInterActionConflictsAndPersistsSafely() {
        var config = MacHotkeyConfiguration.default
        let conflict = config.setShortcut(.defaultQuickCapture, for: .commandPalette)
        XCTAssertEqual(
            conflict,
            .duplicateAssignment(existing: .quickCapture, incoming: .commandPalette)
        )
        // Configuration must remain unchanged after a rejected conflicting edit.
        XCTAssertEqual(config.commandPalette, .defaultCommandPalette)

        // Valid non-conflicting change succeeds.
        let custom = MacHotkeyShortcut(key: .p, modifiers: [.option, .command])
        XCTAssertNil(config.setShortcut(custom, for: .commandPalette))
        config.isEnabled = true

        let suiteName = "com.shifamily.pocketagent.tests.machotkey.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = MacHotkeyConfigurationStore(defaults: defaults)
        store.save(config)
        XCTAssertEqual(store.load(), config)

        // Corrupt persisted data falls back cleanly to safe defaults.
        defaults.set(Data("not-json".utf8), forKey: MacHotkeyConfigurationStore.defaultKey)
        XCTAssertEqual(store.load(), .default)

        // Persisted conflicting pair also falls back safely to defaults.
        let badConfig = MacHotkeyConfiguration(
            isEnabled: true,
            quickCapture: .defaultQuickCapture,
            commandPalette: .defaultQuickCapture
        )
        if let encodedBad = try? JSONEncoder().encode(badConfig) {
            defaults.set(encodedBad, forKey: MacHotkeyConfigurationStore.defaultKey)
        }
        XCTAssertEqual(store.load(), .default)
    }

    // MARK: - OriginGuard & BridgeMessage 'macos' Platform Tests

    func testMacOSBridgePlatformBootstrapConfigAndScriptSerialization() throws {
        XCTAssertEqual(BridgePlatform.macos.rawValue, "macos")
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let config = BridgeBootstrapConfig.makeMacOS(
            appVersion: "1.2.3</script>\u{2028}",
            allowedOrigin: origin,
            serverId: "srv-mac-1"
        )

        XCTAssertEqual(config.platform, .macos)
        XCTAssertEqual(config.allowedOrigin, "https://hub.example.com")
        XCTAssertEqual(config.serverId, "srv-mac-1")
        XCTAssertTrue(config.capabilities.localNotify)
        XCTAssertTrue(config.capabilities.multiWindow)
        XCTAssertTrue(config.capabilities.commandPalette)
        XCTAssertFalse(config.capabilities.apns)
        XCTAssertFalse(config.capabilities.haptics)
        XCTAssertTrue(config.capabilities.nativeChrome)
        XCTAssertTrue(config.capabilities.audioSession)
        XCTAssertTrue(config.capabilities.voiceMode)
        XCTAssertTrue(config.capabilities.spokenCues)
        XCTAssertTrue(config.capabilities.spotlight)
        XCTAssertTrue(config.capabilities.pipStatusMonitor)

        // Codable round-trip preserves `macos`.
        let encoded = try JSONEncoder().encode(config)
        let decoded = try JSONDecoder().decode(BridgeBootstrapConfig.self, from: encoded)
        XCTAssertEqual(decoded, config)

        let wrapped = try XCTUnwrap(BridgeJSON.wrapBridgeScript(source: "/* mac */", config: config))
        XCTAssertTrue(wrapped.contains(#""platform":"macos""#))
        XCTAssertFalse(wrapped.contains("</script>"))
        XCTAssertTrue(wrapped.contains("\\u003c"))
        XCTAssertTrue(wrapped.contains("\\u2028"))
    }

    func testOriginGuardAndBridgeMessageAuthorizeMacOSMessagesAndRejectHostileFrames() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com:8443"))
        let validMainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 8443,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com:8443/#/hub/agents")
        )

        // Allowed main-frame messages used by MacShellWindowView
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"openWindow","hashOrUrl":"#/breakout/notes/vault-1"}"##,
                frame: validMainFrame,
                originGuard: originGuard
            ),
            .openWindow(hashOrUrl: "#/breakout/notes/vault-1")
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openWindow","hashOrUrl":"https://hub.example.com:8443/code/"}"#,
                frame: validMainFrame,
                originGuard: originGuard
            ),
            .openWindow(hashOrUrl: "https://hub.example.com:8443/code/")
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setWindowTitle","title":"mbp · Claude","subtitle":"PocketAgent"}"#,
                frame: validMainFrame,
                originGuard: originGuard
            ),
            .setWindowTitle(WindowTitlePayload(title: "mbp · Claude", subtitle: "PocketAgent"))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"syncCommandPaletteIndex","serverId":"srv-mac-1","items":[{"id":"note:1","kind":"note","title":"Daily Note","route":"#/notes/v1/Daily.md"}]}"##,
                frame: validMainFrame,
                originGuard: originGuard
            ),
            .syncCommandPaletteIndex(CommandPaletteSyncRequest(
                serverId: "srv-mac-1",
                items: [CommandPaletteItem(id: "note:1", kind: .note, title: "Daily Note", route: "#/notes/v1/Daily.md")]
            ))
        )

        // Subframe, wrong port, wrong scheme, and subdomain spoofs must all be rejected.
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 8443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com:8443/api/preview")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openServerSwitcher"}"#,
                frame: subframe,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }

        let spoofedOrigin = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "evil.hub.example.com",
            securityOriginPort: 8443,
            isMainFrame: true,
            frameURL: URL(string: "https://evil.hub.example.com:8443/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openServerSwitcher"}"#,
                frame: spoofedOrigin,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
        }

        // Cross-origin openWindow URL rejected even from authorized main frame.
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openWindow","hashOrUrl":"https://evil.example.com/code/"}"#,
                frame: validMainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
        }
    }

    func testMacWindowRoutingPolicyClassifiesBreakoutsExternalAndUnsafeURLs() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))

        let notesBreakout = try XCTUnwrap(URL(string: "https://hub.example.com/#/breakout/notes/v1"))
        let inkBreakout = try XCTUnwrap(URL(string: "https://hub.example.com/#/breakout/ink/v1/Sketch.ink.md"))
        let codeServer = try XCTUnwrap(URL(string: "https://hub.example.com/code/?folder=/src"))
        let externalHTTPS = try XCTUnwrap(URL(string: "https://developer.apple.com/documentation"))
        let mailto = try XCTUnwrap(URL(string: "mailto:ops@example.com"))
        let javascriptURL = try XCTUnwrap(URL(string: "javascript:alert(1)"))
        let fileURL = try XCTUnwrap(URL(string: "file:///etc/passwd"))

        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: notesBreakout, originGuard: originGuard),
            .openNewWindow(notesBreakout)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: inkBreakout, originGuard: originGuard),
            .openNewWindow(inkBreakout)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: codeServer, originGuard: originGuard),
            .openNewWindow(codeServer)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: externalHTTPS, originGuard: originGuard),
            .openInDefaultBrowser(externalHTTPS)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: mailto, originGuard: originGuard),
            .openSystemURL(mailto)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: javascriptURL, originGuard: originGuard),
            .ignore
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.classifyNewWindow(url: fileURL, originGuard: originGuard),
            .ignore
        )
    }

    func testWindowSelectionExcludesMenuBarStatusPanelsSettingsHiddenAndNonMainWindows() {
        let serverB = UUID()

        let menuBarWindow = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isVisible: true,
            canBecomeMain: false,
            isPanel: false,
            isSystemOrMenuBarWindow: true,
            isKeyOrMain: true,
            focusSequence: 100
        )
        let statusItemWindowOnlyFlag = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isVisible: true,
            canBecomeMain: true,
            isPanel: false,
            isSystemOrMenuBarWindow: true,
            isKeyOrMain: true,
            focusSequence: 99
        )
        let floatingPanel = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isVisible: true,
            canBecomeMain: false,
            isPanel: true,
            isSystemOrMenuBarWindow: false,
            isKeyOrMain: true,
            focusSequence: 98
        )
        let miniaturizedWindow = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isVisible: false,
            canBecomeMain: true,
            isPanel: false,
            isSystemOrMenuBarWindow: false,
            isKeyOrMain: false,
            focusSequence: 97
        )
        let nonMainWindow = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isVisible: true,
            canBecomeMain: false,
            isPanel: false,
            isSystemOrMenuBarWindow: false,
            isKeyOrMain: false,
            focusSequence: 96
        )

        let ineligible = [
            menuBarWindow,
            statusItemWindowOnlyFlag,
            floatingPanel,
            miniaturizedWindow,
            nonMainWindow,
        ]
        for candidate in ineligible {
            XCTAssertFalse(candidate.isEligibleShellWindow)
        }

        // Neither route navigation nor "Open Main Window" may ever focus MenuBarExtra / panels / Settings.
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: ineligible,
                targetProfileID: serverB,
                preferNewWindow: false
            ),
            .openNewWindow
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForMainFocus(
                candidates: ineligible,
                activeProfileID: serverB
            ),
            .openNewWindow
        )

        // Adding a real registered shell window for serverB selects it over the MenuBarExtra window.
        let realShell = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isBreakout: false,
            isVisible: true,
            canBecomeMain: true,
            isPanel: false,
            isSystemOrMenuBarWindow: false,
            isKeyOrMain: false,
            focusSequence: 1
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: ineligible + [realShell],
                targetProfileID: serverB,
                preferNewWindow: false
            ),
            .reuseWindow(realShell.windowID)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForMainFocus(
                candidates: ineligible + [realShell],
                activeProfileID: serverB
            ),
            .reuseWindow(realShell.windowID)
        )
    }

    func testWindowSelectionIsolatesServerProfilesAndSkipsBreakouts() {
        let serverA = UUID()
        let serverB = UUID()

        let serverAMain = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverA,
            isBreakout: false,
            isKeyOrMain: true,
            focusSequence: 50
        )
        let serverBBreakout = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isBreakout: true,
            isKeyOrMain: false,
            focusSequence: 40
        )
        let onboardingWindow = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: nil,
            isBreakout: false,
            isKeyOrMain: false,
            focusSequence: 10
        )

        // After switching from server A to B, opening B's approval MUST NOT navigate A's window
        // or hijack B's breakout window or an unconfigured onboarding window.
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: [serverAMain, serverBBreakout, onboardingWindow],
                targetProfileID: serverB,
                preferNewWindow: false
            ),
            .openNewWindow
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForMainFocus(
                candidates: [serverAMain, serverBBreakout, onboardingWindow],
                activeProfileID: serverB
            ),
            .openNewWindow
        )

        // When no server is configured yet, "Open Main Window" reuses the onboarding shell window.
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForMainFocus(
                candidates: [serverAMain, onboardingWindow],
                activeProfileID: nil
            ),
            .reuseWindow(onboardingWindow.windowID)
        )

        // With multiple server B main windows, prefers key/main first, then most recently focused.
        let serverBOlder = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isBreakout: false,
            isKeyOrMain: false,
            focusSequence: 20
        )
        let serverBRecent = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isBreakout: false,
            isKeyOrMain: false,
            focusSequence: 60
        )
        let serverBKey = MacShellWindowCandidate(
            windowID: UUID(),
            profileID: serverB,
            isBreakout: false,
            isKeyOrMain: true,
            focusSequence: 30
        )

        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: [serverAMain, serverBOlder, serverBRecent],
                targetProfileID: serverB,
                preferNewWindow: false
            ),
            .reuseWindow(serverBRecent.windowID)
        )
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: [serverAMain, serverBOlder, serverBRecent, serverBKey],
                targetProfileID: serverB,
                preferNewWindow: false
            ),
            .reuseWindow(serverBKey.windowID)
        )

        // preferNewWindow always opens a fresh window even when a matching window exists.
        XCTAssertEqual(
            MacWindowRoutingPolicy.selectWindowForRoute(
                candidates: [serverBKey],
                targetProfileID: serverB,
                preferNewWindow: true
            ),
            .openNewWindow
        )
    }

    @MainActor
    func testApprovalResolutionNeverAutoApprovesWithoutExplicitHumanClick() async throws {
        struct StubService: AttentionInboxService {
            func fetchSnapshot(profile: ServerProfile, activeHostID: String?, asOfDate: String) async throws -> AttentionInboxSnapshot {
                AttentionInboxSnapshot(approvals: [
                    AttentionApprovalItem(
                        approvalID: "apr-1",
                        sessionID: "sess-1",
                        agentKind: .coding,
                        title: "Claude",
                        route: "#/s/sess-1"
                    ),
                ])
            }
            func submitApprovalDecision(profile: ServerProfile, item: AttentionApprovalItem, decision: AttentionApprovalDecision) async -> AttentionApprovalActionOutcome {
                .resolved(approvalID: item.approvalID ?? "", decision: decision)
            }
            func sendCIFailureToAgent(profile: ServerProfile, item: AttentionCIFailureItem) async -> AttentionCISendOutcome {
                .notFound
            }
            func toggleDigestCheckbox(profile: ServerProfile, digest: AttentionDigestDocument, line: Int) async -> AttentionDigestToggleOutcome {
                .noActiveDigest
            }
        }

        let profile = try ServerProfile(name: "mbp", urlString: "https://hub.example.com", kind: .standalone)
        let store = AttentionInboxStore(service: StubService())
        await store.refresh(for: profile)
        let item = try XCTUnwrap(store.approvals.first)

        // Non-explicit calls MUST be refused and leave the approval pending.
        let refused = await store.resolveApproval(
            itemID: item.id,
            decision: .allow,
            explicitUserAction: false,
            profile: profile
        )
        XCTAssertEqual(refused, .requiresExplicitUserAction)
        XCTAssertEqual(store.approvals.count, 1)

        // Explicit click resolves cleanly.
        let allowed = await store.resolveApproval(
            itemID: item.id,
            decision: .allow,
            explicitUserAction: true,
            profile: profile
        )
        XCTAssertEqual(allowed, .resolved(approvalID: "apr-1", decision: .allow))
        XCTAssertTrue(store.approvals.isEmpty)
    }
}
