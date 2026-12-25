#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Focused-scene actions exposed by each `RootShellView` window so SwiftUI
/// menu bar / iPad hold-Cmd commands route strictly to the active scene and
/// become unavailable while App Lock is active.
public struct PocketAgentSceneActions: Sendable {
    public let canOpenNewWindow: Bool
    public let performAction: @MainActor @Sendable (HardwareKeyAction) -> Void

    public init(
        canOpenNewWindow: Bool,
        performAction: @escaping @MainActor @Sendable (HardwareKeyAction) -> Void
    ) {
        self.canOpenNewWindow = canOpenNewWindow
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

        // Suppress default empty File -> New Item so Window holds New Window (⌘N).
        CommandGroup(replacing: .newItem) {}

        // Navigation menu group (⌘K, ⌘R, ⌘⇧S, ⌘[)
        CommandMenu(HardwareKeyMenuGroup.navigation.title) {
            ForEach(HardwareKeyCatalog.specs(in: .navigation, isPad: isPad, isLocked: false)) { spec in
                menuButton(for: spec)
                    .disabled(commandsBlocked)
            }
        }

        // Session / Terminal menu group (Esc, Ctrl+C, Ctrl+D, Ctrl+Z, Ctrl+L, Ctrl+R)
        CommandMenu(HardwareKeyMenuGroup.session.title) {
            ForEach(HardwareKeyCatalog.specs(in: .session, isPad: isPad, isLocked: false)) { spec in
                menuButton(for: spec)
                    .disabled(commandsBlocked)
            }
        }

        // Window menu group (iPad multi-window New Window ⌘N)
        if isPad {
            CommandMenu(HardwareKeyMenuGroup.window.title) {
                ForEach(HardwareKeyCatalog.specs(in: .window, isPad: true, isLocked: false)) { spec in
                    menuButton(for: spec)
                        .disabled(commandsBlocked || sceneActions?.canOpenNewWindow != true)
                }
            }
        }
    }

    @ViewBuilder
    private func menuButton(for spec: HardwareKeyCommandSpec) -> some View {
        Button(spec.discoverabilityTitle) {
            guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked),
                  let sceneActions else { return }
            sceneActions.performAction(spec.action)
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
