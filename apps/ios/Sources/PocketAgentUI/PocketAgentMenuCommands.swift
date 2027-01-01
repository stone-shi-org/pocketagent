#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Focused-scene actions exposed by each `RootShellView` window so SwiftUI
/// menu bar / iPad hold-Cmd commands route strictly to the active scene and
/// become unavailable while App Lock is active.
public struct PocketAgentSceneActions: Sendable {
    public let canOpenNewWindow: Bool
    public let isWideIPadActive: Bool
    public let canToggleInspector: Bool
    public let canOpenDiff: Bool
    public let canOpenFiles: Bool
    public let canCloseTab: Bool
    public let canCycleTabs: Bool
    public let canPinActivePreviewTab: Bool
    public let canCloseOtherTabs: Bool
    public let canToggleFullWeb: Bool
    public let isShowingFullWeb: Bool
    public let canStopSession: Bool
    public let stopSessionLabel: String
    public let performAction: @MainActor @Sendable (HardwareKeyAction) -> Void

    public init(
        canOpenNewWindow: Bool,
        isWideIPadActive: Bool = false,
        canToggleInspector: Bool = false,
        canOpenDiff: Bool = false,
        canOpenFiles: Bool = false,
        canCloseTab: Bool = false,
        canCycleTabs: Bool = false,
        canPinActivePreviewTab: Bool = false,
        canCloseOtherTabs: Bool = false,
        canToggleFullWeb: Bool = false,
        isShowingFullWeb: Bool = false,
        canStopSession: Bool = false,
        stopSessionLabel: String = "Stop Session…",
        performAction: @escaping @MainActor @Sendable (HardwareKeyAction) -> Void
    ) {
        self.canOpenNewWindow = canOpenNewWindow
        self.isWideIPadActive = isWideIPadActive
        self.canToggleInspector = canToggleInspector
        self.canOpenDiff = canOpenDiff
        self.canOpenFiles = canOpenFiles
        self.canCloseTab = canCloseTab
        self.canCycleTabs = canCycleTabs
        self.canPinActivePreviewTab = canPinActivePreviewTab
        self.canCloseOtherTabs = canCloseOtherTabs
        self.canToggleFullWeb = canToggleFullWeb
        self.isShowingFullWeb = isShowingFullWeb
        self.canStopSession = canStopSession
        self.stopSessionLabel = stopSessionLabel
        self.performAction = performAction
    }
}

private struct PocketAgentSceneActionsKey: FocusedValueKey {
    typealias Value = PocketAgentSceneActions
}

public extension FocusedValues {
    var pocketAgentSceneActions: PocketAgentSceneActions? {
        get { self[PocketAgentSceneActionsKey.self] }
        set { self[PocketAgentSceneActionsKey.self] = newValue }
    }
}

/// Native iPadOS menu bar and hold-Cmd keyboard shortcut HUD commands grouped into
/// *PocketAgent*, *Navigation*, *Session*, and *Window*.
///
/// Driven by `HardwareKeyCatalog` (shared with `HardwareKeyRouter`) and gated by
/// `AppLockPolicy` so every menu command is blocked while locked.
public struct PocketAgentMenuCommands: Commands {
    @ObservedObject private var appLock: AppLockManager
    @FocusedValue(\.pocketAgentSceneActions) private var sceneActions

    public init(appLock: AppLockManager) {
        self.appLock = appLock
    }

    private var isPad: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
    }

    private var commandsBlocked: Bool {
        !AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked) || sceneActions == nil
    }

    public var body: some Commands {
        // PocketAgent application menu group
        CommandGroup(after: .appInfo) {
            if appLock.isEnabled {
                Button("Lock PocketAgent") {
                    guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked) else { return }
                    appLock.lockIfEnabled()
                }
                .disabled(appLock.isLocked)
            }
        }

        // Suppress default empty File -> New Item so Window/Session hold New actions cleanly.
        CommandGroup(replacing: .newItem) {}

        // Navigation menu group (⌘K, ⌘⇧F, ⌘R, ⌘⇧S, ⌘[, plus iPad Mac shortcuts)
        CommandMenu(HardwareKeyMenuGroup.navigation.title) {
            ForEach(HardwareKeyCatalog.specs(in: .navigation, isPad: isPad, isLocked: false)) { spec in
                menuButton(for: spec)
                    .disabled(isDisabled(for: spec.action))
            }

            if isPad {
                Divider()

                Button("Git Worktrees…") {
                    perform(.openWorktreeManager)
                }
                .disabled(commandsBlocked)
            }
        }

        // Session / Terminal menu group (Esc, Ctrl+C/D/Z/L/R, plus iPad New Session/Chat/Voice shortcuts)
        CommandMenu(HardwareKeyMenuGroup.session.title) {
            ForEach(HardwareKeyCatalog.specs(in: .session, isPad: isPad, isLocked: false)) { spec in
                menuButton(for: spec)
                    .disabled(isDisabled(for: spec.action))
            }

            if isPad {
                Divider()

                Button(sceneActions?.stopSessionLabel ?? "Stop Session…") {
                    perform(.stopActiveSession)
                }
                .disabled(commandsBlocked || sceneActions?.canStopSession != true)
            }
        }

        // Window menu group (iPad multi-window, tabs & inspector)
        if isPad {
            CommandMenu(HardwareKeyMenuGroup.window.title) {
                ForEach(HardwareKeyCatalog.specs(in: .window, isPad: true, isLocked: false)) { spec in
                    menuButton(for: spec)
                        .disabled(isDisabled(for: spec.action))
                }

                Divider()

                Button("Keep Tab Open") {
                    perform(.pinActivePreviewTab)
                }
                .disabled(commandsBlocked || sceneActions?.canPinActivePreviewTab != true)

                Button("Close Other Tabs") {
                    perform(.closeOtherTabs)
                }
                .disabled(commandsBlocked || sceneActions?.canCloseOtherTabs != true)
            }
        }
    }

    private func isDisabled(for action: HardwareKeyAction) -> Bool {
        guard !commandsBlocked, let sceneActions else { return true }
        switch action {
        case .newWindow:
            return !sceneActions.canOpenNewWindow
        case .toggleWorkspaceInspector:
            return !sceneActions.canToggleInspector
        case .toggleSidebar:
            return !sceneActions.isWideIPadActive
        case .openDiff:
            return !sceneActions.canOpenDiff
        case .openFiles:
            return !sceneActions.canOpenFiles
        case .closeTab:
            return !sceneActions.canCloseTab
        case .previousTab, .nextTab:
            return !sceneActions.canCycleTabs
        case .pinActivePreviewTab:
            return !sceneActions.canPinActivePreviewTab
        case .closeOtherTabs:
            return !sceneActions.canCloseOtherTabs
        case .toggleFullWeb:
            return !sceneActions.canToggleFullWeb
        case .stopActiveSession:
            return !sceneActions.canStopSession
        default:
            return false
        }
    }

    private func perform(_ action: HardwareKeyAction) {
        guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked),
              let sceneActions else { return }
        sceneActions.performAction(action)
    }

    @ViewBuilder
    private func menuButton(for spec: HardwareKeyCommandSpec) -> some View {
        let title: String = {
            if spec.action == .toggleFullWeb, let sceneActions {
                return sceneActions.isShowingFullWeb ? "Return to Native Home" : "Open Full Web View"
            }
            return spec.discoverabilityTitle
        }()
        Button(title) {
            perform(spec.action)
        }
        .keyboardShortcut(keyEquivalent(for: spec.input), modifiers: eventModifiers(for: spec.modifiers))
    }

    private func keyEquivalent(for input: HardwareKeyInput) -> KeyEquivalent {
        switch input {
        case .escape:
            return .escape
        case .character(let char):
            return KeyEquivalent(char.first ?? " ")
        }
    }

    private func eventModifiers(for modifiers: Set<HardwareKeyModifier>) -> EventModifiers {
        var result: EventModifiers = []
        if modifiers.contains(.command) { result.insert(.command) }
        if modifiers.contains(.shift) { result.insert(.shift) }
        if modifiers.contains(.control) { result.insert(.control) }
        if modifiers.contains(.alternate) { result.insert(.option) }
        return result
    }
}
#endif
