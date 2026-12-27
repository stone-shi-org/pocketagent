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
    @StateObject private var appState: MacAppState
    private let quickCaptureController: MacQuickCapturePanelController
    private let commandPaletteController: MacCommandPalettePanelController

    init() {
        let state = MacAppState()
        let qc = MacQuickCapturePanelController(appState: state)
        let cp = MacCommandPalettePanelController(appState: state)
        state.openQuickCaptureAction = {
            qc.toggle()
        }
        state.openCommandPaletteAction = {
            cp.toggle()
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
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unifiedCompact(showsTitle: true))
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
        switch parsed {
        case .quickAction(let action, let hostID):
            switch action {
            case .nativeCapture, .quickCapture:
                quickCaptureController.show()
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
                appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: resolved.prefersNewWindowOnIPad)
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
                    appState.openRouteInWindow(resolved.hashRoute, preferNewWindow: false)
                } else {
                    appState.openMainWindow()
                }
            } else {
                appState.openMainWindow()
            }
        case .openDiffViewer(let req):
            let route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                agentKind: req.kind == .plannerChat ? .pocket : .coding,
                sessionID: req.sessionId,
                hostID: req.hostId
            )
            appState.openRouteInWindow(route, preferNewWindow: false)
        }
    }
}

/// Native macOS menu bar commands (`⌘N`, `⌘K`, `⌘R`, `⌘⇧S`, `⌘[`, Quick Capture).
struct MacMenuCommands: Commands {
    @ObservedObject var appState: MacAppState
    @Environment(\.openWindow) private var openWindow

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Window") {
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

            Button("Quick Capture") {
                appState.openQuickCaptureAction?()
            }
            .keyboardShortcut(.space, modifiers: [.option])
        }

        CommandMenu("Navigation") {
            Button("Command Palette") {
                appState.openCommandPaletteAction?()
            }
            .keyboardShortcut("k", modifiers: [.command])

            Button("Global Search") {
                NotificationCenter.default.post(name: .pocketAgentMacOpenGlobalSearchActiveWindow, object: nil)
            }
            .keyboardShortcut("f", modifiers: [.command, .shift])

            Button("Reload") {
                NotificationCenter.default.post(name: .pocketAgentMacReloadActiveWindow, object: nil)
            }
            .keyboardShortcut("r", modifiers: [.command])

            Button("Switch Server…") {
                appState.openServerSwitcherInWindow()
            }
            .keyboardShortcut("s", modifiers: [.command, .shift])

            Divider()

            Button("Back") {
                NotificationCenter.default.post(name: .pocketAgentMacGoBackActiveWindow, object: nil)
            }
            .keyboardShortcut("[", modifiers: [.command])

            Button("Agents & Approvals") {
                let route = appState.serverStore.activeProfile?.kind == .hub ? "#/hub/agents" : "#/agents"
                appState.openRouteInWindow(route, preferNewWindow: false)
            }

            Divider()

            Button("Toggle Inspector") {
                NotificationCenter.default.post(name: .pocketAgentMacToggleInspectorActiveWindow, object: nil)
            }
            .keyboardShortcut("i", modifiers: [.command, .option])

            Button("Git Worktrees…") {
                NotificationCenter.default.post(name: .pocketAgentMacOpenWorktreesActiveWindow, object: nil)
            }
        }
    }
}
#endif
