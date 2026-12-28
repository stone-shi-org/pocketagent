import XCTest
@testable import PocketAgentCore

final class AppLockPolicyTests: XCTestCase {
    func testAllowsAllEventsWhenUnlocked() {
        for event in AppLockGatedEvent.allCases {
            XCTAssertTrue(AppLockPolicy.allows(event, isLocked: false), "Expected \(event) allowed when unlocked")
            XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: false), .allow)
        }
    }

    func testDefersLaunchLinksAndDeniesImmediateInteractiveEventsWhenLocked() {
        let deferred: Set<AppLockGatedEvent> = [.deepLink, .userActivity, .pendingIntent]
        for event in AppLockGatedEvent.allCases {
            XCTAssertFalse(AppLockPolicy.allows(event, isLocked: true), "Expected \(event) not immediately allowed when locked")
            if deferred.contains(event) {
                XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: true), .deferUntilUnlocked, "Expected \(event) deferred when locked")
            } else {
                XCTAssertEqual(AppLockPolicy.evaluate(event, isLocked: true), .deny, "Expected \(event) denied when locked")
            }
        }
    }

    func testPerDeepLinkEvaluationWhileLockedAndUnlocked() {
        let route = PocketAgentDeepLink.openRoute(rawRoute: "#/s/abc", hostID: "dev01")
        let quick = PocketAgentDeepLink.quickAction(.openAgents, hostID: nil)
        let prefill = PocketAgentDeepLink.prefillServer(urlString: "https://hub.example.com", name: "Hub")
        let switcher = PocketAgentDeepLink.openSwitcher

        for link in [route, quick, prefill, switcher] {
            XCTAssertEqual(AppLockPolicy.evaluate(deepLink: link, isLocked: false), .allow)
            XCTAssertTrue(AppLockPolicy.allows(deepLink: link, isLocked: false))
        }

        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: route, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: quick, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: prefill, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: switcher, isLocked: true), .deny)
    }

    func testDeferredUnlockBufferDefersAndDrainsOnUnlock() {
        var buffer = DeferredUnlockBuffer()
        XCTAssertEqual(DeferredUnlockBuffer.capacity, 1)
        XCTAssertNil(buffer.pending)

        let widgetLink = PocketAgentDeepLink.quickAction(.quickCapture, hostID: nil)
        // Unlocked events return `.allow` without buffering.
        XCTAssertEqual(buffer.enqueue(.deepLink(widgetLink), isLocked: false), .allow)
        XCTAssertNil(buffer.pending)

        // Locked events are stored and stay unavailable until unlocked.
        XCTAssertEqual(buffer.enqueue(.deepLink(widgetLink), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.pending, .deepLink(widgetLink))
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))
        XCTAssertEqual(buffer.pending, .deepLink(widgetLink))

        // Unlock pops the deferred event once and clears the slot.
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(widgetLink))
        XCTAssertNil(buffer.pending)
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: false))
    }

    func testDeferredUnlockBufferLatestWinsAndIgnoresDeniedLinks() {
        var buffer = DeferredUnlockBuffer()
        let first = PocketAgentDeepLink.quickAction(.openAgents, hostID: nil)
        let second = PocketAgentDeepLink.openRoute(rawRoute: "#/s/live-1", hostID: "h1")
        let activity = WindowLaunchRequest(urlString: "https://hub.example.com/#/breakout/ink/nb1", isBreakout: true)

        XCTAssertEqual(buffer.enqueue(.deepLink(first), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.enqueue(.deepLink(second), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.pending, .deepLink(second))

        // Denied `.openSwitcher` must not overwrite a valid deferred event.
        XCTAssertEqual(buffer.enqueue(.deepLink(.openSwitcher), isLocked: true), .deny)
        XCTAssertEqual(buffer.pending, .deepLink(second))

        // Later window user activity supersedes earlier deep link (latest wins).
        XCTAssertEqual(buffer.enqueue(.userActivity(activity), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.pending, .userActivity(activity))
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .userActivity(activity))
    }

    func testDeferredUnlockBufferPreservesPrefillWithoutAutoConnectAndClearsOnRelockOrDisable() {
        var buffer = DeferredUnlockBuffer()
        let unsaved = PocketAgentDeepLink.prefillServer(urlString: "https://new-hub.example.com", name: "New")

        XCTAssertEqual(buffer.enqueue(.deepLink(unsaved), isLocked: true), .deferUntilUnlocked)
        // Re-locking, backgrounding, or disabling App Lock clears pending stale events.
        buffer.clear()
        XCTAssertNil(buffer.pending)
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: false))

        // When unlocked in the same session, `.prefillServer` is returned intact so
        // RootShellView opens the Add Server confirmation sheet rather than auto-connecting.
        XCTAssertEqual(buffer.enqueue(.deepLink(unsaved), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(unsaved))
    }

    func testPerBridgeMessageGatingCoversEveryBridgeMessageKind() {
        let syncReq = LiveActivitySyncRequest(
            activityKind: .agent,
            targetID: "sess-1",
            displayTitle: "Agent",
            deepLinkHash: "#/s/sess-1",
            phase: .running
        )
        let endReq = LiveActivityEndRequest(
            activityKind: .agent,
            targetID: "sess-1",
            phase: .completed,
            immediate: true
        )
        let notifyPayload = NativeNotificationPayload(
            title: "Approval needed",
            body: "Review pending action",
            url: "#/s/sess-1",
            tag: "ap-1",
            kind: .approval
        )
        let inkReq = NativeInkRequest(requestId: "req-1")
        let pdfInkReq = NativePdfInkRequest(
            requestId: "pdfink-1",
            pdfUrl: "https://hub.example.com/api/doc-workspaces/v1/files/download?path=paper.pdf&inline=1"
        )
        let scanReq = DocumentScanRequest(requestId: "scan-1", outputFormat: .pdf, maxPages: 6)
        let spotlightReq = SpotlightSyncRequest(
            serverId: "srv-1",
            items: [SpotlightItem(id: "n1", kind: .note, title: "Daily", route: "#/notes/v1/Daily.md")]
        )
        let quickLookReq = QuickLookRequest(
            requestId: "ql-1",
            url: "https://hub.example.com/api/notes/v1/file.pdf",
            filename: "file.pdf",
            mimeType: "application/pdf",
            allowMarkup: true
        )
        let paletteReq = CommandPaletteSyncRequest(
            serverId: "srv-1",
            items: [CommandPaletteItem(id: "h1", kind: .host, title: "homesrv", route: "#/h/homesrv")]
        )
        let offlineNoteReq = OfflineNoteSyncRequest(
            serverId: "srv-1",
            vaultId: "v1",
            path: "notes/intro.md",
            title: "Intro",
            markdown: "# Intro",
            updatedAtMs: 1_735_150_000_000
        )
        let liveTextReq = LiveTextScanRequest(requestId: "lt-1", mode: .all)
        let pipSyncPayload = PiPStatusSyncPayload(
            activeKind: .agent,
            agentKind: .coding,
            phase: .running,
            pendingApprovals: 0,
            runningAgents: 1,
            startedAtEpochSec: 1_735_150_000
        )
        let diffReq = DiffViewerOpenRequest(sessionId: "sess-1", hostId: "dev01", initialPath: "src/app.ts")
        let trackpadOn = TerminalTrackpadModeRequest(enabled: true, mode: .arrows)
        let trackpadOff = TerminalTrackpadModeRequest(enabled: false, mode: .arrows)

        // Explicit locked-state expectations for every BridgeMessageKind (including
        // both boolean directions for state-toggle messages).
        let cases: [(kind: BridgeMessageKind, message: BridgeMessage, expectedWhenLocked: AppLockAction)] = [
            (.setAudioActive, .setAudioActive(true), .deny),
            (.setAudioActive, .setAudioActive(false), .allow),
            (.setTerminalFocused, .setTerminalFocused(true), .deny),
            (.setTerminalFocused, .setTerminalFocused(false), .allow),
            (.notify, .notify(notifyPayload), .allow),
            (.setAuthenticated, .setAuthenticated(true), .allow),
            (.setAuthenticated, .setAuthenticated(false), .allow),
            (.syncLiveActivity, .syncLiveActivity(syncReq), .allow),
            (.endLiveActivity, .endLiveActivity(endReq), .allow),
            (.openWindow, .openWindow(hashOrUrl: "#/breakout/notes/n1"), .deny),
            (.openServerSwitcher, .openServerSwitcher, .deny),
            (.openNativeInkSheet, .openNativeInkSheet(inkReq), .deny),
            (.openNativePdfInk, .openNativePdfInk(pdfInkReq), .deny),
            (.openDocumentScanner, .openDocumentScanner(scanReq), .deny),
            (.syncSpotlightItems, .syncSpotlightItems(spotlightReq), .deferUntilUnlocked),
            (.haptic, .haptic(.medium), .deny),
            (.setSwipeBackEnabled, .setSwipeBackEnabled(true), .deny),
            (.setSwipeBackEnabled, .setSwipeBackEnabled(false), .allow),
            (.setThemeSurface, .setThemeSurface(.defaultTerminal), .allow),
            (.setThemeSurface, .setThemeSurface(.defaultLight), .allow),
            (.syncNavState, .syncNavState(.empty), .allow),
            (.showApprovalBanner, .showApprovalBanner(ApprovalBannerPayload(approvalId: "ap-1", sessionId: "s-1", agentKind: .coding, url: "#/s/s-1")), .deferUntilUnlocked),
            (.dismissApprovalBanner, .dismissApprovalBanner(DismissApprovalBannerPayload(approvalId: "ap-1")), .allow),
            (.syncVoiceState, .syncVoiceState(VoiceStateSyncPayload(active: true, mode: .geminiLive, muted: false, level: 0.4)), .allow),
            (.syncVoiceState, .syncVoiceState(.inactive), .allow),
            (.showToast, .showToast(NativeToastPayload(kind: .clipboard, message: "Copied from terminal")), .deny),
            (.setWindowTitle, .setWindowTitle(WindowTitlePayload(title: "Notes · ML Wiki", subtitle: "homesrv")), .allow),
            (.setKeepAwake, .setKeepAwake(true), .deferUntilUnlocked),
            (.setKeepAwake, .setKeepAwake(false), .allow),
            (.openQuickLook, .openQuickLook(quickLookReq), .deny),
            (.syncCommandPaletteIndex, .syncCommandPaletteIndex(paletteReq), .deferUntilUnlocked),
            (.syncOfflineNote, .syncOfflineNote(offlineNoteReq), .deny),
            (.openVoiceMode, .openVoiceMode(VoiceModeOpenRequest(mode: .geminiLive, hostLabel: "homesrv")), .deny),
            (.announceStatusCue, .announceStatusCue(SpokenCueRequest(kind: .agentFinished, hostLabel: "homesrv")), .allow),
            (.openAttentionInbox, .openAttentionInbox(AttentionInboxOpenRequest(section: .approvals)), .deny),
            (.openLiveTextScanner, .openLiveTextScanner(liveTextReq), .deny),
            (.setPiPMonitor, .setPiPMonitor(true), .deny),
            (.setPiPMonitor, .setPiPMonitor(false), .allow),
            (.syncPiPStatus, .syncPiPStatus(pipSyncPayload), .allow),
            (.openDiffViewer, .openDiffViewer(diffReq), .deny),
            (.setTerminalTrackpadMode, .setTerminalTrackpadMode(trackpadOn), .deny),
            (.setTerminalTrackpadMode, .setTerminalTrackpadMode(trackpadOff), .allow),
        ]

        // Fails if a new BridgeMessageKind is added to BridgeMessage.swift without
        // classifying it in this test.
        XCTAssertEqual(
            Set(cases.map(\.kind)),
            Set(BridgeMessageKind.allCases),
            "Every BridgeMessageKind must be classified in AppLockPolicyTests"
        )

        for entry in cases {
            XCTAssertEqual(entry.message.kind, entry.kind)
            XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: entry.message, isLocked: false), .allow)
            XCTAssertTrue(AppLockPolicy.allows(bridgeMessage: entry.message, isLocked: false))

            XCTAssertEqual(
                AppLockPolicy.evaluate(bridgeMessage: entry.message, isLocked: true),
                entry.expectedWhenLocked,
                "Unexpected locked disposition for \(entry.message)"
            )
            XCTAssertEqual(
                AppLockPolicy.allows(bridgeMessage: entry.message, isLocked: true),
                entry.expectedWhenLocked == .allow
            )

            // Compile-time exhaustiveness guard over BridgeMessage (no `default:`).
            switch entry.message {
            case .setAudioActive(let active):
                XCTAssertEqual(entry.expectedWhenLocked, active ? .deny : .allow)
            case .setTerminalFocused(let focused):
                XCTAssertEqual(entry.expectedWhenLocked, focused ? .deny : .allow)
            case .setSwipeBackEnabled(let enabled):
                XCTAssertEqual(entry.expectedWhenLocked, enabled ? .deny : .allow)
            case .setKeepAwake(let active):
                XCTAssertEqual(entry.expectedWhenLocked, active ? .deferUntilUnlocked : .allow)
            case .setPiPMonitor(let active):
                XCTAssertEqual(entry.expectedWhenLocked, active ? .deny : .allow)
            case .setTerminalTrackpadMode(let req):
                XCTAssertEqual(entry.expectedWhenLocked, req.enabled ? .deny : .allow)
            case .notify, .setAuthenticated, .syncLiveActivity, .endLiveActivity, .setThemeSurface, .setWindowTitle, .syncNavState, .dismissApprovalBanner, .syncVoiceState, .announceStatusCue, .syncPiPStatus:
                XCTAssertEqual(entry.expectedWhenLocked, .allow)
            case .showApprovalBanner, .syncSpotlightItems, .syncCommandPaletteIndex:
                XCTAssertEqual(entry.expectedWhenLocked, .deferUntilUnlocked)
            case .openWindow, .openServerSwitcher, .openNativeInkSheet, .openNativePdfInk, .openDocumentScanner, .openLiveTextScanner, .openQuickLook, .syncOfflineNote, .openVoiceMode, .openAttentionInbox, .openDiffViewer, .haptic, .showToast:
                XCTAssertEqual(entry.expectedWhenLocked, .deny)
            }
        }
    }

    func testNativePdfInkAndPencilProGesturesStrictlyRefusedWhileLockedPA355() {
        XCTAssertTrue(AppLockPolicy.allowsNativePdfInkPresentation(isLocked: false))
        XCTAssertTrue(AppLockPolicy.allowsNativePdfInkDownload(isLocked: false))
        XCTAssertTrue(AppLockPolicy.allowsPencilProSqueezeAction(isLocked: false))

        XCTAssertFalse(AppLockPolicy.allowsNativePdfInkPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativePdfInkDownload(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsPencilProSqueezeAction(isLocked: true))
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

    func testDeferredUnlockBufferDefersSpotlightActivityUntilUnlock() {
        var buffer = DeferredUnlockBuffer()
        let spotlightTarget = SpotlightActivityTarget(
            serverID: "srv-1",
            route: "#/notes/v1/Architecture.md",
            kind: .note,
            itemID: "note-1"
        )

        // Unlocked: allowed immediately without buffering.
        XCTAssertEqual(buffer.enqueue(.spotlightActivity(spotlightTarget), isLocked: false), .allow)
        XCTAssertNil(buffer.pending)

        // Locked: deferred until unlock, never returned while locked.
        XCTAssertEqual(buffer.enqueue(.spotlightActivity(spotlightTarget), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.pending, .spotlightActivity(spotlightTarget))
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))

        // Denied switcher link does not overwrite the deferred Spotlight activity.
        XCTAssertEqual(buffer.enqueue(.deepLink(.openSwitcher), isLocked: true), .deny)
        XCTAssertEqual(buffer.pending, .spotlightActivity(spotlightTarget))

        // Unlocking drains the Spotlight activity once.
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .spotlightActivity(spotlightTarget))
        XCTAssertNil(buffer.pending)
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: false))
    }

    func testSpotlightSyncStateBuffersWhenDisabledOrLockedAndFlushesWhenReady() {
        let req1 = SpotlightSyncRequest(
            serverId: "srv-a",
            items: [SpotlightItem(id: "note:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", kind: .note, title: "First", route: "#/notes/v1/First.md")]
        )
        let req2 = SpotlightSyncRequest(
            serverId: "srv-a",
            items: [SpotlightItem(id: "note:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", kind: .note, title: "Second", route: "#/notes/v1/Second.md")]
        )

        // Sequence 1: Toggle OFF -> web sends syncSpotlightItems -> toggle enabled -> pending batch applied immediately.
        var state = SpotlightSyncState(isEnabled: false, isLocked: false)
        XCTAssertFalse(state.canIndexServerProfile(serverID: "srv-a"))
        XCTAssertNil(state.receiveWebSync(req1, forServerID: "srv-a"))
        XCTAssertNil(state.receiveWebSync(req2, forServerID: "srv-a")) // latest wins per server
        XCTAssertEqual(state.pendingRequest(forServerID: "srv-a"), req2)

        let enabledTransition = state.setEnabled(true)
        XCTAssertFalse(enabledTransition.shouldWipeAll)
        XCTAssertTrue(enabledTransition.shouldRequestWebResync)
        XCTAssertEqual(enabledTransition.flushed, [SpotlightPendingFlush(serverID: "srv-a", request: req2)])
        XCTAssertNil(state.pendingRequest(forServerID: "srv-a"))
        XCTAssertTrue(state.canIndexServerProfile(serverID: "srv-a"))

        // Sequence 2: Toggle ON + App Lock active -> sync deferred -> nothing indexed while locked -> unlock flushes.
        let lockTransition = state.setLocked(true)
        XCTAssertFalse(lockTransition.shouldSyncServerProfiles)
        XCTAssertFalse(lockTransition.shouldRequestWebResync)
        XCTAssertTrue(lockTransition.flushed.isEmpty)
        XCTAssertFalse(state.canIndexServerProfile(serverID: "srv-a"))

        // Both receiveWebSync and deferWebSync hold the payload without indexing while locked.
        XCTAssertNil(state.receiveWebSync(req1, forServerID: "srv-a"))
        state.deferWebSync(req2, forServerID: "srv-a")
        XCTAssertEqual(state.pendingRequest(forServerID: "srv-a"), req2)

        let unlockTransition = state.setLocked(false)
        XCTAssertTrue(unlockTransition.shouldSyncServerProfiles)
        XCTAssertTrue(unlockTransition.shouldRequestWebResync)
        XCTAssertEqual(unlockTransition.flushed, [SpotlightPendingFlush(serverID: "srv-a", request: req2)])
        XCTAssertNil(state.pendingRequest(forServerID: "srv-a"))

        // Sequence 3: Toggle OFF + App Lock active -> unlock stays idle, then enabling toggle flushes.
        var lockedDisabled = SpotlightSyncState(isEnabled: false, isLocked: true)
        lockedDisabled.deferWebSync(req1, forServerID: "srv-a")
        let unlockWhileDisabled = lockedDisabled.setLocked(false)
        XCTAssertFalse(unlockWhileDisabled.shouldSyncServerProfiles)
        XCTAssertFalse(unlockWhileDisabled.shouldRequestWebResync)
        XCTAssertTrue(unlockWhileDisabled.flushed.isEmpty)
        XCTAssertEqual(lockedDisabled.pendingRequest(forServerID: "srv-a"), req1)

        let enableAfterUnlock = lockedDisabled.setEnabled(true)
        XCTAssertTrue(enableAfterUnlock.shouldRequestWebResync)
        XCTAssertEqual(enableAfterUnlock.flushed, [SpotlightPendingFlush(serverID: "srv-a", request: req1)])
    }

    func testSpotlightSyncStateClearsPendingOnDisableLogoutServerSwitchDeleteAndRespectsLoggedOutProfiles() {
        let reqA = SpotlightSyncRequest(
            serverId: "srv-a",
            items: [SpotlightItem(id: "note:11111111111111111111111111111111", kind: .note, title: "Alpha", route: "#/notes/v1/Alpha.md")]
        )
        let reqB = SpotlightSyncRequest(
            serverId: "srv-b",
            items: [SpotlightItem(id: "note:22222222222222222222222222222222", kind: .note, title: "Beta", route: "#/notes/v1/Beta.md")]
        )

        // Disabling toggle wipes all domains and clears every pending buffered request.
        var state = SpotlightSyncState(isEnabled: true, isLocked: true)
        state.deferWebSync(reqA, forServerID: "srv-a")
        state.deferWebSync(reqB, forServerID: "srv-b")
        XCTAssertEqual(state.pendingServerCount, 2)
        let disabled = state.setEnabled(false)
        XCTAssertTrue(disabled.shouldWipeAll)
        XCTAssertTrue(disabled.flushed.isEmpty)
        XCTAssertFalse(disabled.shouldRequestWebResync)
        XCTAssertEqual(state.pendingServerCount, 0)

        // Re-enabling while locked still indexes nothing until unlock.
        let enabledWhileLocked = state.setEnabled(true, isLocked: true)
        XCTAssertFalse(enabledWhileLocked.shouldRequestWebResync)
        XCTAssertTrue(enabledWhileLocked.flushed.isEmpty)

        // Logout clears pending request AND blocks server-name indexing until login again.
        state.deferWebSync(reqA, forServerID: "srv-a")
        state.deferWebSync(reqB, forServerID: "srv-b")
        state.handleLogout(serverID: "srv-a")
        XCTAssertNil(state.pendingRequest(forServerID: "srv-a"))
        XCTAssertNotNil(state.pendingRequest(forServerID: "srv-b"))

        let unlocked = state.setLocked(false)
        XCTAssertEqual(unlocked.flushed, [SpotlightPendingFlush(serverID: "srv-b", request: reqB)])
        XCTAssertFalse(state.canIndexServerProfile(serverID: "srv-a"), "Logged-out server must not be re-indexed on server-list edits")
        XCTAssertTrue(state.canIndexServerProfile(serverID: "srv-b"))
        XCTAssertNil(state.receiveWebSync(reqA, forServerID: "srv-a"))

        // Signing back in re-enables indexing for srv-a.
        XCTAssertTrue(state.handleLogin(serverID: "srv-a"))
        XCTAssertTrue(state.canIndexServerProfile(serverID: "srv-a"))

        // Server switch clears only the switched-away server's pending buffer; delete clears pending + logout flag.
        _ = state.setLocked(true)
        state.deferWebSync(reqA, forServerID: "srv-a")
        state.deferWebSync(reqB, forServerID: "srv-b")
        state.handleServerSwitched(fromServerID: "srv-a")
        XCTAssertNil(state.pendingRequest(forServerID: "srv-a"))
        XCTAssertNotNil(state.pendingRequest(forServerID: "srv-b"))
        state.handleServerDeleted(serverID: "srv-b")
        XCTAssertNil(state.pendingRequest(forServerID: "srv-b"))

        // Bounded capacity: evicts oldest buffered server beyond maxBufferedServers.
        for idx in 0..<(SpotlightSyncState.maxBufferedServers + 3) {
            let sid = "srv-\(idx)"
            state.deferWebSync(SpotlightSyncRequest(serverId: sid, items: []), forServerID: sid)
        }
        XCTAssertEqual(state.pendingServerCount, SpotlightSyncState.maxBufferedServers)
        XCTAssertNil(state.pendingRequest(forServerID: "srv-0"))
        XCTAssertNotNil(state.pendingRequest(forServerID: "srv-\(SpotlightSyncState.maxBufferedServers + 2)"))
    }

    func testDeniesAllInteractiveNativeChromeActionsWhileLocked() {
        for action in NativeChromeActionKind.allCases {
            XCTAssertEqual(AppLockPolicy.evaluate(chromeAction: action, isLocked: false), .allow)
            XCTAssertTrue(AppLockPolicy.allows(chromeAction: action, isLocked: false))

            XCTAssertEqual(AppLockPolicy.evaluate(chromeAction: action, isLocked: true), .deny)
            XCTAssertFalse(AppLockPolicy.allows(chromeAction: action, isLocked: true))
        }
    }

    func testRemoteVoiceCommandGatingRespectsLeaseAndAppLock() {
        // Without an active audio lease, every remote command is refused.
        for cmd in NativeRemoteMediaCommand.allCases {
            XCTAssertNil(
                AppLockPolicy.resolveRemoteVoiceCommand(cmd, isLocked: false, isMuted: false, hasActiveAudioLease: false)
            )
            XCTAssertNil(
                AppLockPolicy.resolveRemoteVoiceCommand(cmd, isLocked: true, isMuted: false, hasActiveAudioLease: false)
            )
        }

        // Unlocked (including standard iOS screen lock when App Lock is off): all 4 work with a lease.
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: false, isMuted: false, hasActiveAudioLease: true),
            .voiceToggleMute
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.pause, isLocked: false, isMuted: false, hasActiveAudioLease: true),
            .voiceMute
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.play, isLocked: false, isMuted: true, hasActiveAudioLease: true),
            .voiceUnmute
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.stop, isLocked: false, isMuted: false, hasActiveAudioLease: true),
            .voiceStop
        )

        // While App Lock is active: stop/pause/mute-only toggle are allowed on an active lease;
        // unmuting (`play` or `togglePlayPause` while already muted) is strictly denied.
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.stop, isLocked: true, isMuted: false, hasActiveAudioLease: true),
            .voiceStop
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.pause, isLocked: true, isMuted: false, hasActiveAudioLease: true),
            .voiceMute
        )
        XCTAssertEqual(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: true, isMuted: false, hasActiveAudioLease: true),
            .voiceMute
        )
        XCTAssertNil(
            AppLockPolicy.resolveRemoteVoiceCommand(.togglePlayPause, isLocked: true, isMuted: true, hasActiveAudioLease: true)
        )
        XCTAssertNil(
            AppLockPolicy.resolveRemoteVoiceCommand(.play, isLocked: true, isMuted: true, hasActiveAudioLease: true)
        )
    }

    func testWindowTitleRedactsToPocketAgentWhenLockedAndOnLogout() {
        let sensitive = WindowTitlePayload(title: "Notes · Secret Spec", subtitle: "homesrv")
        XCTAssertEqual(
            AppLockPolicy.effectiveWindowTitle(sensitive, isLocked: false),
            sensitive
        )
        XCTAssertEqual(
            AppLockPolicy.effectiveWindowTitle(sensitive, isLocked: true),
            WindowTitlePayload(title: "PocketAgent", subtitle: nil)
        )

        var state = WindowTitleStateMachine(isLocked: false, isLoggedOut: false)
        XCTAssertEqual(state.apply(sensitive), sensitive)

        // Locking immediately resets scene metadata to "PocketAgent" (empty subtitle).
        XCTAssertEqual(state.setLocked(true), .defaultTitle)
        // Updating while locked never exposes the title while still locked.
        let updated = WindowTitlePayload(title: "homesrv · Claude", subtitle: "api")
        XCTAssertEqual(state.apply(updated), .defaultTitle)
        // Unlocking restores the latest title when still signed in.
        XCTAssertEqual(state.setLocked(false), updated)

        // Logout clears stored title permanently (even across lock/unlock cycles).
        XCTAssertEqual(state.setAuthenticated(false), .defaultTitle)
        XCTAssertEqual(state.apply(sensitive), .defaultTitle)
        XCTAssertEqual(state.setLocked(true), .defaultTitle)
        XCTAssertEqual(state.setLocked(false), .defaultTitle)

        // Fresh sign-in allows titles again.
        XCTAssertEqual(state.setAuthenticated(true), .defaultTitle)
        XCTAssertEqual(state.apply(sensitive), sensitive)
    }

    func testKeepAwakeRefCountsLeasesAndReleasesOnLockBackgroundAndDisconnect() {
        var state = KeepAwakeState()
        let sceneA = UUID()
        let sceneB = UUID()

        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 0)

        // Ref-counted user toggle + two scene web leases.
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertEqual(state.activeLeaseCount, 1)
        XCTAssertTrue(state.setWebLease(true, for: sceneA))
        XCTAssertTrue(state.setWebLease(true, for: sceneB))
        XCTAssertEqual(state.activeLeaseCount, 3)

        // Releasing one web lease keeps idle timer disabled while others remain.
        XCTAssertTrue(state.setWebLease(false, for: sceneA))
        XCTAssertEqual(state.activeLeaseCount, 2)
        XCTAssertTrue(state.setUserToggle(false))
        XCTAssertEqual(state.activeLeaseCount, 1)
        XCTAssertFalse(state.setWebLease(false, for: sceneB))
        XCTAssertEqual(state.activeLeaseCount, 0)

        // Locking immediately re-enables idle timer and resets user toggle, while retaining
        // requested web leases in memory so unlocking re-applies them automatically.
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertTrue(state.setWebLease(true, for: sceneA))
        XCTAssertFalse(state.setLocked(true))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.activeLeaseCount, 0)
        XCTAssertEqual(state.requestedWebLeaseCount, 1)
        XCTAssertFalse(state.setUserToggle(true))
        // Requesting a web lease while locked is deferred (idle timer stays enabled).
        XCTAssertFalse(state.setWebLease(true, for: sceneB))
        XCTAssertEqual(state.activeLeaseCount, 0)
        XCTAssertEqual(state.requestedWebLeaseCount, 2)
        // Unlocking re-applies retained web leases while manual user toggle stays reset.
        XCTAssertTrue(state.setLocked(false))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertTrue(state.shouldDisableIdleTimer)
        XCTAssertEqual(state.activeLeaseCount, 2)

        // Whole-app backgrounding re-enables idle timer and resets user toggle, while retaining
        // web leases for app-level foreground restoration.
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertFalse(state.setBackgrounded(true))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.activeLeaseCount, 0)
        XCTAssertTrue(state.setBackgrounded(false))
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.activeLeaseCount, 2)

        // Offline blip re-enables idle timer immediately and restores automatically when online.
        XCTAssertFalse(state.setNetworkConnected(false))
        XCTAssertFalse(state.shouldDisableIdleTimer)
        XCTAssertFalse(state.setUserToggle(true))
        XCTAssertTrue(state.setNetworkConnected(true))
        XCTAssertTrue(state.shouldDisableIdleTimer)

        // Logout clears leases permanently so unlocking or reconnecting does not re-apply them.
        XCTAssertFalse(state.handleLogout())
        XCTAssertEqual(state.requestedWebLeaseCount, 0)
        XCTAssertFalse(state.shouldDisableIdleTimer)
    }

    func testHeadlessExecutionAndNativeCaptureDeferralUnderAppLock() {
        XCTAssertTrue(AppLockPolicy.allowsHeadlessExecution(state: AppLockState(isEnabled: false, isLocked: false)))
        XCTAssertTrue(AppLockPolicy.allowsHeadlessExecution(state: AppLockState(isEnabled: true, isLocked: false)))
        XCTAssertFalse(AppLockPolicy.allowsHeadlessExecution(state: AppLockState(isEnabled: true, isLocked: true)))
        XCTAssertFalse(AppLockPolicy.allowsHeadlessExecution(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsHeadlessExecution(isLocked: false))

        let nativeCaptureLink = PocketAgentDeepLink.quickAction(.nativeCapture, hostID: "dev01")
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: nativeCaptureLink, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: nativeCaptureLink, isLocked: false), .allow)

        var buffer = DeferredUnlockBuffer()
        XCTAssertEqual(buffer.enqueue(.deepLink(nativeCaptureLink), isLocked: true), .deferUntilUnlocked)
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(nativeCaptureLink))
    }

    func testHomeQuickActionsAllFourShortcutTypesDeferWhileLocked() throws {
        // Verify all 4 UIApplicationShortcutItem types exist and map to the exact PA-357 actions.
        let expected: [(HomeQuickAction, QuickAction, String)] = [
            (.quickCapture, .nativeCapture, "pocketagent://native-capture"),
            (.voiceMode, .voiceMode, "pocketagent://voice-mode"),
            (.attentionInbox, .openInbox, "pocketagent://inbox"),
            (.scanDocument, .scanDocument, "pocketagent://scan-document"),
        ]
        XCTAssertEqual(HomeQuickAction.allCases.count, 4)

        for (shortcut, expectedQuickAction, expectedURL) in expected {
            XCTAssertEqual(shortcut.quickAction, expectedQuickAction)
            XCTAssertEqual(shortcut.deepLinkURLString, expectedURL)
            XCTAssertEqual(AppLockPolicy.evaluate(homeQuickAction: shortcut, isLocked: false), .allow)
            XCTAssertEqual(AppLockPolicy.evaluate(homeQuickAction: shortcut, isLocked: true), .deferUntilUnlocked)
            XCTAssertEqual(HomeQuickAction.appLockDisposition(for: shortcut, isLocked: true), .deferUntilUnlocked)

            // Confirm deferred unlock buffering holds each shortcut while locked and drains on unlock.
            var buffer = DeferredUnlockBuffer()
            XCTAssertEqual(buffer.enqueue(.deepLink(shortcut.deepLink), isLocked: true), .deferUntilUnlocked)
            XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))
            XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(shortcut.deepLink))

            // PendingIntentRouter consumption is refused while locked and allowed once unlocked.
            XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: shortcut.deepLink, isLocked: true))
            XCTAssertTrue(AppLockPolicy.shouldConsumePendingIntent(deepLink: shortcut.deepLink, isLocked: false))
        }

        // Attention Inbox presentation is strictly denied while locked.
        XCTAssertFalse(AppLockPolicy.allowsAttentionInboxPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsAttentionInboxPresentation(isLocked: false))

        // QR pairing deep links defer until unlock and never execute via PendingIntentRouter.
        let pairPayload = try QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home"
        ).get()
        let pairLink = PocketAgentDeepLink.pairServer(pairPayload)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: pairLink, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: pairLink, isLocked: false), .allow)
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: pairLink, isLocked: false))
    }

    func testPhase5CHandoffLiveTextAndPiPAppLockPolicies() throws {
        // Live Text OCR, PiP monitor, and Handoff publication are strictly denied while locked.
        XCTAssertTrue(AppLockPolicy.allowsLiveTextScanner(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsLiveTextScanner(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsPiPMonitor(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsPiPMonitor(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsHandoffPublish(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsHandoffPublish(isLocked: true))

        // Incoming Handoff activity defers in DeferredUnlockBuffer while locked and drains on unlock.
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let target = HandoffActivityTarget(
            serverProfileID: UUID(),
            origin: origin,
            hashRoute: "#/h/homesrv/s/abc",
            webpageURL: try XCTUnwrap(URL(string: "https://hub.example.com/#/h/homesrv/s/abc"))
        )
        var buffer = DeferredUnlockBuffer()
        XCTAssertEqual(buffer.enqueue(.handoffActivity(target), isLocked: false), .allow)
        XCTAssertNil(buffer.pending)

        XCTAssertEqual(buffer.enqueue(.handoffActivity(target), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(buffer.pending, .handoffActivity(target))
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .handoffActivity(target))
        XCTAssertNil(buffer.pending)

        // PiP state machine denies opt-in while locked and tears down immediately on lock/logout/idle.
        var pip = PiPStatusStateMachine(
            status: PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .running,
                pendingApprovals: 0,
                runningAgents: 1,
                startedAtEpochSec: 1_000
            ),
            isSupported: true,
            isAuthenticated: true,
            isLocked: true
        )
        XCTAssertFalse(pip.canStartPiP)
        XCTAssertFalse(pip.setOptedIn(true))
        XCTAssertFalse(pip.shouldRunPiP)
        XCTAssertNil(pip.displaySnapshot(nowEpochSec: 1_080))

        // Unlocking allows explicit opt-in and renders strictly fixed generic label.
        pip.setLocked(false)
        XCTAssertTrue(pip.setOptedIn(true))
        XCTAssertTrue(pip.shouldRunPiP)
        XCTAssertEqual(pip.displaySnapshot(nowEpochSec: 1_080)?.headline, "Coding Agent · Running 1m 20s")

        // Engaging App Lock immediately stops PiP and clears opt-in (unlock does not auto-resume).
        pip.setLocked(true)
        XCTAssertFalse(pip.shouldRunPiP)
        XCTAssertFalse(pip.isOptedIn)
        XCTAssertNil(pip.displaySnapshot(nowEpochSec: 1_090))

        pip.setLocked(false)
        XCTAssertFalse(pip.shouldRunPiP)
    }

    func testDiagnosticsSheetPresentationStrictlyDeniedWhileLocked() {
        XCTAssertTrue(AppLockPolicy.allowsDiagnosticsPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsDiagnosticsPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.shouldPromotePendingSheet(isLocked: false, hasPendingSheet: true))
        XCTAssertFalse(AppLockPolicy.shouldPromotePendingSheet(isLocked: true, hasPendingSheet: true))
    }

    func testPA362DiffViewerAndTerminalMacroTrackpadDeniedWhileLocked() {
        XCTAssertTrue(AppLockPolicy.allowsDiffViewerPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsDiffViewerPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsTerminalMacroDispatch(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsTerminalMacroDispatch(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsTerminalTrackpad(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsTerminalTrackpad(isLocked: true))

        // `openDiffViewer` deep link defers while locked and executes only once unlocked.
        let diffLink = PocketAgentDeepLink.openDiffViewer(
            DiffViewerOpenRequest(sessionId: "sess-1", hostId: "dev01")
        )
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: diffLink, isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(deepLink: diffLink, isLocked: false), .allow)
        XCTAssertFalse(AppLockPolicy.shouldConsumePendingIntent(deepLink: diffLink, isLocked: true))
        XCTAssertTrue(AppLockPolicy.shouldConsumePendingIntent(deepLink: diffLink, isLocked: false))

        var buffer = DeferredUnlockBuffer()
        XCTAssertEqual(buffer.enqueue(.deepLink(diffLink), isLocked: true), .deferUntilUnlocked)
        XCTAssertNil(buffer.takeIfUnlocked(isLocked: true))
        XCTAssertEqual(buffer.takeIfUnlocked(isLocked: false), .deepLink(diffLink))
    }
}
