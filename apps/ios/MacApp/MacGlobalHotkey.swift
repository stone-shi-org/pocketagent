#if os(macOS)
import Carbon.HIToolbox
import Foundation
import PocketAgentCore

/// Top-level C callback for Carbon `InstallEventHandler` (zero Swift captures,
/// zero `Unmanaged` pointers, 100% Swift 6 strict-concurrency safe).
private let pocketAgentCarbonHotKeyCallback: EventHandlerUPP = { _, eventRef, _ in
    guard let eventRef else { return OSStatus(eventNotHandledErr) }
    var hotKeyID = EventHotKeyID()
    let status = GetEventParameter(
        eventRef,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
    )
    guard status == noErr,
          hotKeyID.signature == MacGlobalHotkeyManager.carbonSignature else {
        return OSStatus(eventNotHandledErr)
    }
    let triggeredID = hotKeyID.id
    Task { @MainActor in
        MacGlobalHotkeyManager.shared.handleCarbonHotKey(id: triggeredID)
    }
    return noErr
}

/// Registers opt-in configurable macOS global keyboard shortcuts (default `⌥Space`
/// Quick Capture, `⌥⌘K` Command Palette) via Carbon `RegisterEventHotKey`.
///
/// Requires **zero Accessibility permissions** and never registers bare keys,
/// Shift-only shortcuts, reserved macOS system shortcuts, or conflicting pairs.
@MainActor
public final class MacGlobalHotkeyManager {
    public static let shared = MacGlobalHotkeyManager()

    /// Four-char Carbon signature `'PAHK'` (`0x5041484B`).
    public nonisolated static let carbonSignature: OSType = 0x5041_484B

    public var onAction: ((MacHotkeyAction) -> Void)?

    private var eventHandlerRef: EventHandlerRef?
    private var registeredRefs: [MacHotkeyAction: EventHotKeyRef] = [:]
    private var idToAction: [UInt32: MacHotkeyAction] = [:]

    private init() {}

    /// Applies `configuration`, unregistering any previous hotkeys first.
    /// Returns a user-facing error message if registration fails, or `nil` on success.
    @discardableResult
    public func apply(configuration: MacHotkeyConfiguration) -> String? {
        unregisterAll()

        guard configuration.isEnabled else {
            removeEventHandlerIfNeeded()
            return nil
        }

        if let validationError = MacHotkeyValidator.validateAssignments(configuration.assignments) {
            return validationError.localizedDescription
        }

        guard installEventHandlerIfNeeded() else {
            return "Could not install macOS global shortcut event handler."
        }

        var errors: [String] = []
        for action in MacHotkeyAction.allCases {
            let shortcut = configuration.shortcut(for: action)
            let hotKeyID = EventHotKeyID(
                signature: Self.carbonSignature,
                id: action.carbonHotKeyID
            )
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(
                shortcut.key.carbonKeyCode,
                shortcut.modifiers.carbonMask,
                hotKeyID,
                GetApplicationEventTarget(),
                0,
                &ref
            )
            if status == noErr, let ref {
                registeredRefs[action] = ref
                idToAction[action.carbonHotKeyID] = action
            } else {
                errors.append("\(action.displayName) (\(shortcut.displayString)) could not be registered (OSStatus \(status)).")
            }
        }

        return errors.isEmpty ? nil : errors.joined(separator: " ")
    }

    public func unregisterAll() {
        for ref in registeredRefs.values {
            UnregisterEventHotKey(ref)
        }
        registeredRefs.removeAll()
        idToAction.removeAll()
    }

    public var registeredActions: Set<MacHotkeyAction> {
        Set(registeredRefs.keys)
    }

    fileprivate func handleCarbonHotKey(id: UInt32) {
        guard let action = idToAction[id] else { return }
        onAction?(action)
    }

    private func installEventHandlerIfNeeded() -> Bool {
        if eventHandlerRef != nil {
            return true
        }
        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        var handler: EventHandlerRef?
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            pocketAgentCarbonHotKeyCallback,
            1,
            &eventSpec,
            nil,
            &handler
        )
        guard status == noErr, let handler else {
            return false
        }
        eventHandlerRef = handler
        return true
    }

    private func removeEventHandlerIfNeeded() {
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
            eventHandlerRef = nil
        }
    }
}
#endif
