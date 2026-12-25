#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit

/// Builds hardware keyboard `UIKeyCommand`s (all with non-empty `discoverabilityTitle`
/// and `wantsPriorityOverSystemBehavior = true`) and grouped `UIMenu`s for iPadOS
/// `UIMenuBuilder` / hold-Cmd Keyboard Shortcut HUD, backed by `HardwareKeyCatalog`.
@MainActor
public final class HardwareKeyRouter {
    public init() {}

    public func keyCommands(action: Selector, isPad: Bool, isLocked: Bool = false) -> [UIKeyCommand] {
        let specs = HardwareKeyCatalog.specs(isPad: isPad, isLocked: isLocked)
        return specs.map { makeUIKeyCommand(for: $0, action: action) }
    }

    /// Returns grouped `UIMenu`s for *PocketAgent*, *Navigation*, *Session*, and *Window*
    /// (empty while locked per `AppLockPolicy`).
    public func menus(
        action: Selector,
        isPad: Bool,
        isLocked: Bool = false,
        lockAppAction: Selector? = nil,
        isAppLockEnabled: Bool = false
    ) -> [UIMenu] {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return []
        }

        var result: [UIMenu] = []

        if let lockAppAction, isAppLockEnabled {
            let lockCommand = UICommand(
                title: "Lock PocketAgent",
                action: lockAppAction,
                propertyList: "lock-app"
            )
            result.append(UIMenu(
                title: HardwareKeyMenuGroup.pocketAgent.title,
                identifier: UIMenu.Identifier(rawValue: HardwareKeyMenuGroup.pocketAgent.menuIdentifier),
                options: [],
                children: [lockCommand]
            ))
        }

        for group in [HardwareKeyMenuGroup.navigation, .session, .window] {
            let groupSpecs = HardwareKeyCatalog.specs(in: group, isPad: isPad, isLocked: isLocked)
            guard !groupSpecs.isEmpty else { continue }
            let children = groupSpecs.map { makeUIKeyCommand(for: $0, action: action) }
            result.append(UIMenu(
                title: group.title,
                identifier: UIMenu.Identifier(rawValue: group.menuIdentifier),
                options: [],
                children: children
            ))
        }

        return result
    }

    /// Populates or strips PocketAgent's native menu groups on a UIKit `UIMenuBuilder`.
    public func buildMenu(
        with builder: UIMenuBuilder,
        action: Selector,
        isPad: Bool,
        isLocked: Bool = false,
        lockAppAction: Selector? = nil,
        isAppLockEnabled: Bool = false
    ) {
        guard builder.system == .main else { return }
        for group in HardwareKeyMenuGroup.allCases {
            builder.remove(menu: UIMenu.Identifier(rawValue: group.menuIdentifier))
        }
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return
        }

        let built = menus(
            action: action,
            isPad: isPad,
            isLocked: isLocked,
            lockAppAction: lockAppAction,
            isAppLockEnabled: isAppLockEnabled
        )
        for menu in built {
            if menu.identifier.rawValue == HardwareKeyMenuGroup.pocketAgent.menuIdentifier {
                builder.insertChild(menu, atEndOfMenu: .application)
            } else if menu.identifier.rawValue == HardwareKeyMenuGroup.window.menuIdentifier {
                builder.insertChild(menu, atStartOfMenu: .window)
            } else {
                builder.insertSibling(menu, beforeMenu: .window)
            }
        }
    }

    public func menuGroup(for command: UIKeyCommand, isLocked: Bool = false) -> HardwareKeyMenuGroup? {
        guard let id = command.propertyList as? String else { return nil }
        return HardwareKeyCatalog.spec(id: id, isLocked: isLocked)?.menuGroup
    }

    public func resolve(_ command: UIKeyCommand, isLocked: Bool = false) -> HardwareKeyAction? {
        guard let id = command.propertyList as? String else { return nil }
        return HardwareKeyCatalog.spec(id: id, isLocked: isLocked)?.action
    }

    private func makeUIKeyCommand(for spec: HardwareKeyCommandSpec, action: Selector) -> UIKeyCommand {
        let command = UIKeyCommand(
            title: spec.discoverabilityTitle,
            image: nil,
            action: action,
            input: uiInput(spec.input),
            modifierFlags: uiModifiers(spec.modifiers),
            propertyList: spec.id
        )
        command.discoverabilityTitle = spec.discoverabilityTitle
        command.wantsPriorityOverSystemBehavior = spec.wantsPriorityOverSystemBehavior
        return command
    }

    private func uiInput(_ input: HardwareKeyInput) -> String {
        switch input {
        case .escape:
            return UIKeyCommand.inputEscape
        case .character(let value):
            return value
        }
    }

    private func uiModifiers(_ modifiers: Set<HardwareKeyModifier>) -> UIKeyModifierFlags {
        var flags: UIKeyModifierFlags = []
        if modifiers.contains(.command) { flags.insert(.command) }
        if modifiers.contains(.shift) { flags.insert(.shift) }
        if modifiers.contains(.control) { flags.insert(.control) }
        if modifiers.contains(.alternate) { flags.insert(.alternate) }
        return flags
    }
}
#endif
