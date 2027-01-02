#if os(macOS)
import AppKit
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ companion app (`com.shifamily.pocketagent.macos`) sharing
/// Foundation-only `PocketAgentCore` with the iOS/iPadOS shell.
///
/// Zero paid Apple Developer entitlements required (builds locally on `mbp` with
/// ad-hoc or free Personal Team signing via `apps/ios/scripts/build-macos.sh`).
@main
struct PocketAgentMacApp: App {
    @NSApplicationDelegateAdaptor(PocketAgentMacAppDelegate.self) private var appDelegate
    @StateObject private var appState: MacAppState
    @ObservedObject private var pendingIntentRouter = MacPendingIntentRouter.shared
    private let quickCaptureController: MacQuickCapturePanelController
    private let commandPaletteController: MacCommandPalettePanelController

    init() {
        let state = MacAppState()
        let qc = MacQuickCapturePanelController(appState: state)
        let cp = MacCommandPalettePanelController(appState: state)
        MacAppDelegateCoordinator.shared.appState = state
        MacAppDelegateCoordinator.shared.onOpenQuickCaptureWithSelection = { [weak state] payload in
            guard state?.isLocked != true else { return }
            qc.show(
                prefillDestination: payload.suggestedDestination,
                prefillText: payload.text,
                prefillURL: payload.urlString
            )
        }
        state.openQuickCaptureAction = { [weak state] in
            guard state?.isLocked != true else { return }
            qc.toggle()
        }
        state.openQuickCaptureForVaultAction = { [weak state] hostID, vaultID, destination in
            guard state?.isLocked != true else { return }
            qc.show(prefillHostID: hostID, prefillVaultID: vaultID, prefillDestination: destination)
        }
        state.openQuickCaptureWithSelectionAction = { [weak state] payload in
            guard state?.isLocked != true else { return }
            qc.show(
                prefillDestination: payload.suggestedDestination,
                prefillText: payload.text,
                prefillURL: payload.urlString
            )
        }
        state.openCommandPaletteAction = { [weak state] in
            guard state?.isLocked != true else { return }
            cp.toggle()
        }
        state.onDidLockDismissPanels = {
            qc.dismiss()
            cp.dismiss()
        }
        state.onReplayDeferredUnlock = { [weak state] event in
            guard let state, !state.isLocked else { return }
            switch event {
            case .deepLink(let link):
                PocketAgentMacApp.dispatchDeepLink(link, appState: state, quickCaptureController: qc)
            case .userActivity(let req):
                state.openMainWindow(request: req)
            case .spotlightActivity(let target):
                state.applySpotlightTarget(target)
            case .handoffActivity(let target):
                state.applyHandoffTarget(target)
            }
        }
        state.onConsumePendingLaunch = { [weak state] url in
            guard let state, let parsed = PocketAgentDeepLink.parse(url) else { return }
            let action = state.deferredUnlockBuffer.enqueue(.deepLink(parsed), isLocked: state.isLocked)
            switch action {
            case .allow:
                PocketAgentMacApp.dispatchDeepLink(parsed, appState: state, quickCaptureController: qc)
            case .deferUntilUnlocked:
                state.openMainWindow()
            case .deny:
                break
            }
        }
        _appState = StateObject(wrappedValue: state)
        self.quickCaptureController = qc
        self.commandPaletteController = cp
    }

    var body: some Scene {
        WindowGroup(id: WindowLaunchRequest.sceneID, for: WindowLaunchRequest.self) { $request in
            MacShellWindowView(appState: appState, launchRequest: request)
                .onOpenURL { url in
                    handleIncomingURL(url)
                }
                .onContinueUserActivity(SpotlightConstants.searchableItemActionType) { activity in
                    _ = appState.handleContinueUserActivity(activity)
                }
                .onContinueUserActivity(HandoffConstants.activityType) { activity in
                    _ = appState.handleContinueUserActivity(activity)
                }
                .onReceive(pendingIntentRouter.$pending) { incoming in
                    guard let link = incoming else { return }
                    _ = pendingIntentRouter.consume()
                    handleParsedDeepLink(link)
                }
        }
        .windowToolbarStyle(.unified(showsTitle: true))
        .defaultSize(width: 1180, height: 780)
        .commands {
            MacMenuCommands(appState: appState)
        }

        MenuBarExtra {
            MacMenuBarView(appState: appState)
        } label: {
            MacMenuBarLabelView(appState: appState)
        }
        .menuBarExtraStyle(.window)

        Settings {
            MacPreferencesView(appState: appState)
        }
    }

    private func handleIncomingURL(_ url: URL) {
        guard let parsed = PocketAgentDeepLink.parse(url) else { return }
        handleParsedDeepLink(parsed)
    }

    private func handleParsedDeepLink(_ parsed: PocketAgentDeepLink) {
        let action = appState.deferredUnlockBuffer.enqueue(.deepLink(parsed), isLocked: appState.isLocked)
        switch action {
        case .allow:
            Self.dispatchDeepLink(parsed, appState: appState, quickCaptureController: quickCaptureController)
        case .deferUntilUnlocked:
            appState.openMainWindow()
        case .deny:
            break
        }
    }

    @MainActor
    private static func dispatchDeepLink(
        _ parsed: PocketAgentDeepLink,
        appState: MacAppState,
        quickCaptureController: MacQuickCapturePanelController
    ) {
        guard !appState.isLocked else { return }
        switch parsed {
        case .quickAction(let action, let hostID):
            switch action {
            case .nativeCapture, .quickCapture:
                quickCaptureController.show()
            case .openInbox:
                appState.openAttentionInboxInWindow()
            case .voiceMode, .voiceAssist:
                let profile = appState.serverStore.activeProfile
                let hostLabel = hostID.flatMap { hid in
                    appState.hubHosts.first(where: { $0.id == hid })?.label
                } ?? profile?.name
                appState.openVoiceModeInWindow(MacVoiceModeOpenPayload(
                    mode: nil,
                    hostLabel: hostLabel,
                    triggerWebStart: true
                ))
            case .meetingRecorder:
                appState.openMeetingRecorderInWindow(MacMeetingRecorderOpenRequest(hostID: hostID))
            case .openDailyNote:
                let profile = appState.serverStore.activeProfile
                let hints = profile.flatMap { appState.hintsStore.load(forProfileID: $0.id) }
                let resolvedHost = hostID ?? hints?.lastHostID
                let hostKey = (profile?.kind == .hub ? resolvedHost : nil) ?? SharedCaptureHints.defaultHostKey
                let hostVaults = hints?.vaultsByHost[hostKey] ?? []
                let defaultVaultID = hints?.lastVaultID.flatMap { last in
                    hostVaults.contains(where: { $0.id == last }) ? last : nil
                } ?? hostVaults.first?.id
                if appState.fastPathRouter.isFastPathEnabled,
                   AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) {
                    appState.openNotesInWindow(MacNotesOpenRequest(
                        vaultID: defaultVaultID,
                        hostID: profile?.kind == .hub ? resolvedHost : nil,
                        openTodayDailyNote: true
                    ))
                    return
                }
                let ctx = DeepLinkContext(
                    serverKind: profile?.kind ?? .unknown,
                    defaultHostID: resolvedHost,
                    defaultVaultID: defaultVaultID
                )
                let resolved = DeepLinkRouter.resolve(action: .openDailyNote, context: ctx, hostID: hostID)
                if !resolved.hashRoute.isEmpty {
                    appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: false)
                }
            case .openInkNotebook:
                let profile = appState.serverStore.activeProfile
                let ctx = DeepLinkContext(
                    serverKind: profile?.kind ?? .unknown,
                    lastInkBreakoutHash: profile.flatMap { appState.lastRouteStore.lastInkBreakoutHash(for: $0.id) }
                )
                let resolved = DeepLinkRouter.resolve(action: .openInkNotebook, context: ctx, hostID: hostID)
                if !resolved.hashRoute.isEmpty {
                    appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: resolved.prefersNewWindowOnIPad)
                }
            case .openAgents:
                if appState.fastPathRouter.isFastPathEnabled && hostID == nil {
                    appState.openMissionControlInWindow()
                } else {
                    let ctx = DeepLinkContext(serverKind: appState.serverStore.activeProfile?.kind ?? .unknown)
                    let resolved = DeepLinkRouter.resolve(action: action, context: ctx, hostID: hostID)
                    if !resolved.hashRoute.isEmpty {
                        appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: resolved.prefersNewWindowOnIPad)
                    }
                }
            default:
                let ctx = DeepLinkContext(serverKind: appState.serverStore.activeProfile?.kind ?? .unknown)
                let resolved = DeepLinkRouter.resolve(action: action, context: ctx, hostID: hostID)
                if !resolved.hashRoute.isEmpty {
                    appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: resolved.prefersNewWindowOnIPad)
                }
            }
        case .openRoute(let rawRoute, let hostID):
            let ctx = DeepLinkContext(serverKind: appState.serverStore.activeProfile?.kind ?? .unknown)
            if let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: ctx, hostID: hostID),
               !resolved.hashRoute.isEmpty {
                if appState.fastPathRouter.isFastPathEnabled,
                   let parsedNote = MacNotesPolicy.parseNotesHashRoute(resolved.hashRoute),
                   parsedNote.canOpenNatively {
                    appState.openNotesInWindow(MacNotesOpenRequest(
                        vaultID: parsedNote.vaultID,
                        hostID: parsedNote.hostID,
                        notePath: parsedNote.notePath,
                        openTodayDailyNote: parsedNote.isDailyNoteQuery
                    ))
                } else if appState.fastPathRouter.isFastPathEnabled,
                          let parsedBrowser = MacBrowserPolicy.parseBrowserHashRoute(resolved.hashRoute) {
                    appState.openSharedBrowserInWindow(
                        parsedBrowser.openRequest,
                        hostID: parsedBrowser.hostID
                    )
                } else {
                    appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: resolved.prefersNewWindowOnIPad)
                }
            }
        case .openSwitcher:
            appState.openServerSwitcherInWindow()
        case .prefillServer, .pairServer:
            appState.openMainWindow()
        case .handoffRoute(let payload):
            if let existing = appState.serverStore.profiles.first(where: { $0.origin == payload.origin }) {
                if existing.id != appState.serverStore.activeProfileID {
                    appState.serverStore.select(id: existing.id)
                }
                let ctx = DeepLinkContext(serverKind: existing.kind)
                if let resolved = DeepLinkRouter.resolve(rawRoute: payload.hashRoute, context: ctx),
                   !resolved.hashRoute.isEmpty {
                    if appState.fastPathRouter.isFastPathEnabled,
                       let parsedBrowser = MacBrowserPolicy.parseBrowserHashRoute(resolved.hashRoute) {
                        appState.openSharedBrowserInWindow(
                            parsedBrowser.openRequest,
                            hostID: parsedBrowser.hostID
                        )
                    } else {
                        appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: false)
                    }
                } else {
                    appState.openMainWindow()
                }
            } else {
                appState.openMainWindow()
            }
        case .openDiffViewer(let req):
            appState.openDiffViewerInWindow(req)
        }
    }
}

/// Native macOS menu bar commands (`⌘N`, `⌘T`, `⌘W`, `⌘⇧W`, `⌘⇧[`, `⌘⇧]`, `⌘K`, `⌘R`, `⌘⇧S`, `⌘[`, Quick Capture).
struct MacMenuCommands: Commands {
    @ObservedObject var appState: MacAppState
    @Environment(\.openWindow) private var openWindow

    @MainActor
    private var toolbarCaps: MacWindowToolbarMenuCapabilities {
        appState.keyWindowToolbarMenuCapabilities
    }

    var body: some Commands {
        CommandGroup(replacing: .appInfo) {
            Button("About PocketAgent") {
                var options: [NSApplication.AboutPanelOptionKey: Any] = [
                    .applicationVersion: AppMetadata.shortVersion,
                    .version: AppMetadata.aboutVersionDetail,
                ]
                if let bundleID = Bundle.main.bundleIdentifier, !bundleID.isEmpty {
                    options[.credits] = NSAttributedString(
                        string: "Bundle \(bundleID)",
                        attributes: [
                            .font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize),
                            .foregroundColor: NSColor.secondaryLabelColor,
                        ]
                    )
                }
                NSApp.orderFrontStandardAboutPanel(options: options)
            }
        }

        CommandGroup(replacing: .newItem) {
            Button("New Window") {
                guard !appState.isLocked else { return }
                if let active = appState.serverStore.activeProfile {
                    openWindow(
                        id: WindowLaunchRequest.sceneID,
                        value: WindowLaunchRequest(
                            profileID: active.id,
                            urlString: active.urlString,
                            isBreakout: false
                        )
                    )
                } else {
                    openWindow(id: WindowLaunchRequest.sceneID)
                }
            }
            .keyboardShortcut("n", modifiers: [.command])
            .disabled(appState.isLocked)

            Button("New Tab") {
                guard !appState.isLocked else { return }
                wireWindowOpenerIfNeeded()
                if NSApp.keyWindow != nil {
                    NotificationCenter.default.post(name: .pocketAgentMacNewTabActiveWindow, object: nil)
                } else {
                    appState.openNewSessionInWindow(kind: .codingSession)
                }
            }
            .keyboardShortcut("t", modifiers: [.command])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Divider()

            Button("New Session…") {
                wireWindowOpenerIfNeeded()
                appState.openNewSessionInWindow(kind: .codingSession)
            }
            .keyboardShortcut("n", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("New Pocket Agent Chat…") {
                wireWindowOpenerIfNeeded()
                appState.openNewSessionInWindow(kind: .pocketAgent)
            }
            .keyboardShortcut("n", modifiers: [.command, .option])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Divider()

            Button("Close Tab") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacCloseTabActiveWindow, object: nil)
            }
            .keyboardShortcut("w", modifiers: [.command])
            .disabled(!appState.keyWindowTabCapabilities.canCloseTab)

            Button("Close Window") {
                NSApp.keyWindow?.performClose(nil)
            }
            .keyboardShortcut("w", modifiers: [.command, .shift])

            Divider()

            Button("Quick Capture") {
                appState.openQuickCaptureAction?()
            }
            .keyboardShortcut(.space, modifiers: [.option])
            .disabled(appState.isLocked)

            Divider()

            Button("Lock PocketAgent") {
                appState.appLock.lockIfEnabled()
            }
            .keyboardShortcut("l", modifiers: [.command, .control])
            .disabled(!appState.appLock.isEnabled || appState.isLocked)
        }

        CommandGroup(before: .windowList) {
            Button("Show Previous Tab") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacPreviousTabActiveWindow, object: nil)
            }
            .keyboardShortcut("[", modifiers: [.command, .shift])
            .disabled(!appState.keyWindowTabCapabilities.canCycleTabs)

            Button("Show Next Tab") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacNextTabActiveWindow, object: nil)
            }
            .keyboardShortcut("]", modifiers: [.command, .shift])
            .disabled(!appState.keyWindowTabCapabilities.canCycleTabs)

            Button("Keep Tab Open") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacPinActivePreviewTabActiveWindow, object: nil)
            }
            .disabled(!appState.keyWindowTabCapabilities.canPinActivePreviewTab)

            Button("Close Other Tabs") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacCloseOtherTabsActiveWindow, object: nil)
            }
            .disabled(!appState.keyWindowTabCapabilities.canCloseOtherTabs)

            Button("Move Tab to New Window") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacMoveTabToNewWindowActiveWindow, object: nil)
            }
            .disabled(!appState.keyWindowTabCapabilities.canMoveTabToNewWindow)

            Button("Open in New Window") {
                postToolbarMenuAction(.openCurrentInNewWindow)
            }
            .disabled(!toolbarCaps.canOpenCurrentInNewWindow)

            Divider()
        }

        CommandMenu("Navigation") {
            Button("Command Palette") {
                appState.openCommandPaletteAction?()
            }
            .keyboardShortcut("k", modifiers: [.command])
            .disabled(appState.isLocked)

            Button("Global Search") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenGlobalSearchActiveWindow, object: nil)
            }
            .keyboardShortcut("f", modifiers: [.command, .shift])
            .disabled(appState.isLocked)

            Button("Reload") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacReloadActiveWindow, object: nil)
            }
            .keyboardShortcut("r", modifiers: [.command])
            .disabled(appState.isLocked)

            Button("Switch Server…") {
                appState.openServerSwitcherInWindow()
            }
            .keyboardShortcut("s", modifiers: [.command, .shift])
            .disabled(appState.isLocked)

            Divider()

            Button("Back") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacGoBackActiveWindow, object: nil)
            }
            .keyboardShortcut("[", modifiers: [.command])
            .disabled(appState.isLocked)

            Button("Forward") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacGoForwardActiveWindow, object: nil)
            }
            .keyboardShortcut("]", modifiers: [.command])
            .disabled(appState.isLocked)

            Button("Open Parent Chat") {
                postToolbarMenuAction(.openParentChat)
            }
            .disabled(!toolbarCaps.canOpenParentChat)

            if appState.fastPathRouter.isFastPathEnabled {
                Button("Return to Native Home") {
                    guard !appState.isLocked else { return }
                    NotificationCenter.default.post(name: .pocketAgentMacReturnToNativeHomeActiveWindow, object: nil)
                }
                .disabled(appState.isLocked)

                Button("Open Full Web View") {
                    guard !appState.isLocked else { return }
                    NotificationCenter.default.post(name: .pocketAgentMacOpenFullWebActiveWindow, object: nil)
                }
                .disabled(appState.isLocked)
            }

            Button("Attention Inbox…") {
                wireWindowOpenerIfNeeded()
                appState.openAttentionInboxInWindow()
            }
            .keyboardShortcut("i", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Mission Control") {
                wireWindowOpenerIfNeeded()
                appState.openMissionControlInWindow()
            }
            .keyboardShortcut("m", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Notes") {
                wireWindowOpenerIfNeeded()
                appState.openNotesInWindow()
            }
            .keyboardShortcut("b", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Flashcard Study…") {
                wireWindowOpenerIfNeeded()
                appState.openFlashcardStudyInWindow()
            }
            .keyboardShortcut("l", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Offline Reader…") {
                wireWindowOpenerIfNeeded()
                appState.openOfflineReaderInWindow()
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Import Triage…") {
                guard AppLockPolicy.allowsImportTriagePresentation(isLocked: appState.isLocked) else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenImportTriageActiveWindow, object: nil)
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Document Workspaces…") {
                wireWindowOpenerIfNeeded()
                appState.openDocWorkspacesInWindow()
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Shared Browser…") {
                wireWindowOpenerIfNeeded()
                appState.openSharedBrowserInWindow()
            }
            .keyboardShortcut("b", modifiers: [.command, .option])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Voice Mode…") {
                wireWindowOpenerIfNeeded()
                appState.openVoiceModeInWindow()
            }
            .keyboardShortcut("v", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Meeting Recorder…") {
                wireWindowOpenerIfNeeded()
                appState.openMeetingRecorderInWindow()
            }
            .keyboardShortcut("r", modifiers: [.command, .option])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Agents & Approvals") {
                let route = appState.serverStore.activeProfile?.kind == .hub ? "#/hub/agents" : "#/agents"
                appState.openRouteInWindow(route, preferNewWindow: false)
            }
            .disabled(appState.isLocked)

            Divider()

            Button("Toggle Inspector") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacToggleInspectorActiveWindow, object: nil)
            }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .disabled(appState.isLocked)

            Button("View Git Diff…") {
                guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenDiffActiveWindow, object: nil)
            }
            .keyboardShortcut("d", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Browse Workspace Files…") {
                guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenFilesActiveWindow, object: nil)
            }
            .keyboardShortcut("o", modifiers: [.command, .shift])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("View Artifacts…") {
                guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenArtifactsActiveWindow, object: nil)
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Ops Console (Cron / Webhooks / CI)…") {
                wireWindowOpenerIfNeeded()
                appState.openOpsConsoleInWindow()
            }
            .keyboardShortcut("o", modifiers: [.command, .option])
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Git Worktrees…") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacOpenWorktreesActiveWindow, object: nil)
            }
            .disabled(appState.isLocked)

            Button("Stop Session…") {
                guard !appState.isLocked else { return }
                NotificationCenter.default.post(name: .pocketAgentMacStopSessionActiveWindow, object: nil)
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Divider()

            Button("Share View as QR…") {
                guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                NotificationCenter.default.post(name: .pocketAgentMacShareRouteQRActiveWindow, object: nil)
            }
            .disabled(appState.isLocked || appState.serverStore.activeProfile == nil)

            Button("Diagnostics…") {
                appState.openDiagnosticsInWindow()
            }
            .disabled(appState.isLocked)

            Toggle(
                "Keep Display Awake",
                isOn: Binding(
                    get: { appState.keepAwakeManager.isUserToggleEnabled },
                    set: { appState.keepAwakeManager.setUserToggle($0) }
                )
            )
            .disabled(appState.isLocked || !appState.keepAwakeManager.canEnable)

            if appState.floatingMonitor.isFeatureEnabled {
                Toggle(
                    "Floating Mini-Monitor",
                    isOn: Binding(
                        get: { appState.floatingMonitor.isPanelVisible },
                        set: { _ = appState.floatingMonitor.setPanelPinned($0) }
                    )
                )
                .disabled(appState.isLocked || (!appState.floatingMonitor.canShowPanel && !appState.floatingMonitor.isPanelVisible))
            }
        }

        CommandMenu("Tools") {
            Menu("Agent Mode") {
                if toolbarCaps.availableAgentModes.isEmpty {
                    Button("Unavailable for This View") {}
                        .disabled(true)
                } else {
                    ForEach(toolbarCaps.availableAgentModes) { mode in
                        Toggle(
                            mode.name,
                            isOn: Binding(
                                get: { mode.id == toolbarCaps.currentAgentModeID },
                                set: { isOn in
                                    guard isOn else { return }
                                    postToolbarMenuAction(.selectAgentMode(mode.id))
                                }
                            )
                        )
                        .disabled(!toolbarCaps.canSelectAgentMode)
                    }
                }
            }
            .disabled(!toolbarCaps.hasAgentModes)

            Button("Copy Conversation as Markdown") {
                postToolbarMenuAction(.copyConversationAsMarkdown)
            }
            .disabled(!toolbarCaps.canExportConversation)

            Button("Export Conversation as Markdown…") {
                postToolbarMenuAction(.exportConversationAsMarkdown)
            }
            .disabled(!toolbarCaps.canExportConversation)

            Divider()

            Menu("Terminal") {
                Toggle(
                    "Option (⌥) as Meta",
                    isOn: Binding(
                        get: { appState.terminalOptionAsMeta },
                        set: { appState.setTerminalOptionAsMeta($0) }
                    )
                )
                .disabled(!toolbarCaps.isTerminalSurface)

                Divider()

                Button("Zoom In") {
                    postToolbarMenuAction(.terminalZoomIn)
                }
                .disabled(!toolbarCaps.canTerminalZoomIn)

                Button("Zoom Out") {
                    postToolbarMenuAction(.terminalZoomOut)
                }
                .disabled(!toolbarCaps.canTerminalZoomOut)

                Button("Reset Zoom") {
                    postToolbarMenuAction(.terminalZoomReset)
                }
                .disabled(!toolbarCaps.canTerminalZoomReset)

                Divider()

                Button("Detected Links & Commits…") {
                    postToolbarMenuAction(.terminalShowLinks)
                }
                .disabled(!toolbarCaps.canTerminalShowLinks)

                Button("Summarize Terminal Log…") {
                    postToolbarMenuAction(.terminalSummarize)
                }
                .disabled(!toolbarCaps.canTerminalSummarize)
            }

            Menu("Notes") {
                Button(toolbarCaps.notesToggleSidebarLabel) {
                    postToolbarMenuAction(.notesToggleSidebar)
                }
                .disabled(!toolbarCaps.canNotesToggleSidebar)

                Button("Back to Previous Note") {
                    postToolbarMenuAction(.notesNavigateBack)
                }
                .disabled(!toolbarCaps.canNotesNavigateBack)

                Button("Quick Edit") {
                    postToolbarMenuAction(.notesQuickEdit)
                }
                .disabled(!toolbarCaps.canNotesQuickEdit)

                Toggle(
                    toolbarCaps.notesAnnotationsLabel,
                    isOn: Binding(
                        get: { toolbarCaps.notesShowsAnnotations },
                        set: { _ in
                            postToolbarMenuAction(.notesToggleAnnotations)
                        }
                    )
                )
                .disabled(!toolbarCaps.canNotesToggleAnnotations)

                Button("Refresh Vault") {
                    postToolbarMenuAction(.notesRefreshVault)
                }
                .disabled(!toolbarCaps.canNotesRefreshVault)

                Divider()

                Button("Open Ink Breakout") {
                    postToolbarMenuAction(.notesOpenInkBreakout)
                }
                .disabled(!toolbarCaps.canNotesOpenInkBreakout)

                Button("Summarize Note…") {
                    postToolbarMenuAction(.notesSummarizeNote)
                }
                .disabled(!toolbarCaps.canNotesSummarize)
            }

            Divider()

            Button("Refresh Documents") {
                postToolbarMenuAction(.refreshDocuments)
            }
            .disabled(!toolbarCaps.canRefreshDocuments)
        }
    }

    @MainActor
    private func postToolbarMenuAction(_ action: MacToolbarMenuAction) {
        guard !appState.isLocked else { return }
        NotificationCenter.default.post(
            name: .pocketAgentMacToolbarMenuActionActiveWindow,
            object: action
        )
    }

    @MainActor
    private func wireWindowOpenerIfNeeded() {
        if appState.openWindowAction == nil {
            let opener = openWindow
            appState.openWindowAction = { request in
                if let request {
                    opener(id: WindowLaunchRequest.sceneID, value: request)
                } else {
                    opener(id: WindowLaunchRequest.sceneID)
                }
            }
        }
    }
}
#endif
