#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit

/// Actions triggered by `UIKeyCommand` overrides on `PocketWebViewController`.
public enum HardwareKeyAction: Equatable, Sendable {
    case forwardToWeb(NativeKeyEventPayload)
    case reload
    case newWindow
    case openServerSwitcher
}

/// Builds hardware keyboard `UIKeyCommand`s with `wantsPriorityOverSystemBehavior = true`
/// so shortcuts Safari/iPadOS otherwise hijack reach `xterm.js`, CodeMirror 6, or the shell.
@MainActor
public final class HardwareKeyRouter {
    private struct Binding {
        let id: String
        let input: String
        let modifiers: UIKeyModifierFlags
        let title: String?
        let action: HardwareKeyAction
        let iPadOnly: Bool
    }

    private let bindings: [Binding]

    public init() {
        self.bindings = [
            Binding(
                id: "esc",
                input: UIKeyCommand.inputEscape,
                modifiers: [],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "Escape",
                    code: "Escape",
                    sequence: "\u{1b}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "ctrl-c",
                input: "c",
                modifiers: [.control],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "c",
                    code: "KeyC",
                    ctrlKey: true,
                    sequence: "\u{03}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "ctrl-d",
                input: "d",
                modifiers: [.control],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "d",
                    code: "KeyD",
                    ctrlKey: true,
                    sequence: "\u{04}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "ctrl-z",
                input: "z",
                modifiers: [.control],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "z",
                    code: "KeyZ",
                    ctrlKey: true,
                    sequence: "\u{1a}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "ctrl-l",
                input: "l",
                modifiers: [.control],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "l",
                    code: "KeyL",
                    ctrlKey: true,
                    sequence: "\u{0c}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "ctrl-r",
                input: "r",
                modifiers: [.control],
                title: nil,
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "r",
                    code: "KeyR",
                    ctrlKey: true,
                    sequence: "\u{12}"
                )),
                iPadOnly: false
            ),
            Binding(
                id: "cmd-k",
                input: "k",
                modifiers: [.command],
                title: "Clear Terminal",
                action: .forwardToWeb(NativeKeyEventPayload(
                    key: "k",
                    code: "KeyK",
                    metaKey: true
                )),
                iPadOnly: false
            ),
            Binding(
                id: "cmd-r",
                input: "r",
                modifiers: [.command],
                title: "Reload",
                action: .reload,
                iPadOnly: false
            ),
            Binding(
                id: "cmd-n",
                input: "n",
                modifiers: [.command],
                title: "New Window",
                action: .newWindow,
                iPadOnly: true
            ),
            Binding(
                id: "cmd-shift-s",
                input: "s",
                modifiers: [.command, .shift],
                title: "Switch Server",
                action: .openServerSwitcher,
                iPadOnly: false
            ),
        ]
    }

    public func keyCommands(action: Selector, isPad: Bool, isLocked: Bool = false) -> [UIKeyCommand] {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return []
        }
        return bindings.compactMap { binding in
            if binding.iPadOnly && !isPad {
                return nil
            }
            let command = UIKeyCommand(
                title: binding.title ?? "",
                image: nil,
                action: action,
                input: binding.input,
                modifierFlags: binding.modifiers,
                propertyList: binding.id
            )
            command.wantsPriorityOverSystemBehavior = true
            if binding.title == nil {
                command.discoverabilityTitle = nil
            }
            return command
        }
    }

    public func resolve(_ command: UIKeyCommand, isLocked: Bool = false) -> HardwareKeyAction? {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return nil
        }
        if let id = command.propertyList as? String,
           let match = bindings.first(where: { $0.id == id }) {
            return match.action
        }
        return nil
    }
}
#endif
