import Foundation

/// Native menu bar / iPadOS hold-Cmd shortcut HUD menu groups.
public enum HardwareKeyMenuGroup: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case pocketAgent
    case navigation
    case session
    case window

    public var title: String {
        switch self {
        case .pocketAgent:
            return "PocketAgent"
        case .navigation:
            return "Navigation"
        case .session:
            return "Session"
        case .window:
            return "Window"
        }
    }

    public var menuIdentifier: String {
        "com.shifamily.pocketagent.menu.\(rawValue)"
    }
}

/// Platform-neutral modifier flags mapped to `UIKeyModifierFlags` and SwiftUI `EventModifiers`.
public enum HardwareKeyModifier: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case command
    case shift
    case control
    case alternate
}

/// Platform-neutral key input mapped to `UIKeyCommand.input` and SwiftUI `KeyEquivalent`.
public enum HardwareKeyInput: Equatable, Hashable, Sendable {
    case escape
    case character(String)
}

/// Semantic actions triggered by hardware keyboard shortcuts and native menu bar items.
public enum HardwareKeyAction: Equatable, Hashable, Sendable {
    case forwardToWeb(NativeKeyEventPayload)
    case openCommandPalette
    case openGlobalSearch
    case reload
    case navigateBack
    case newWindow
    case toggleWorkspaceInspector
    case toggleSidebar
    case newTab
    case closeTab
    case previousTab
    case nextTab
    case pinActivePreviewTab
    case closeOtherTabs
    case newCodingSession
    case newPocketAgentChat
    case openQuickCapture
    case openVoiceMode
    case openMeetingRecorder
    case openDiff
    case openFiles
    case openAttentionInbox
    case openActivity
    case openOpsConsole
    case openWorktreeManager
    case toggleFullWeb
    case stopActiveSession
    case openServerSwitcher
    case lockApp
}

/// Single shortcut specification shared by `HardwareKeyRouter` (`UIKeyCommand` / `UIMenuBuilder`)
/// and `PocketAgentApp` (SwiftUI `Commands` / `CommandGroup`).
public struct HardwareKeyCommandSpec: Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let input: HardwareKeyInput
    public let modifiers: Set<HardwareKeyModifier>
    public let discoverabilityTitle: String
    public let menuGroup: HardwareKeyMenuGroup
    public let action: HardwareKeyAction
    public let iPadOnly: Bool
    public let wantsPriorityOverSystemBehavior: Bool

    public init(
        id: String,
        input: HardwareKeyInput,
        modifiers: Set<HardwareKeyModifier>,
        discoverabilityTitle: String,
        menuGroup: HardwareKeyMenuGroup,
        action: HardwareKeyAction,
        iPadOnly: Bool = false,
        wantsPriorityOverSystemBehavior: Bool = true
    ) {
        self.id = id
        self.input = input
        self.modifiers = modifiers
        self.discoverabilityTitle = discoverabilityTitle
        self.menuGroup = menuGroup
        self.action = action
        self.iPadOnly = iPadOnly
        self.wantsPriorityOverSystemBehavior = wantsPriorityOverSystemBehavior
    }
}

/// Foundation-only source of truth for PocketAgent's hardware keyboard shortcuts
/// and native iPadOS hold-Cmd Shortcut HUD / Menu Bar groupings.
public enum HardwareKeyCatalog {
    /// Fallback web key event forwarded when `⌘K` is invoked in an embedded sheet
    /// or context where the native Command Palette overlay is unavailable.
    public static let cmdKFallbackWebPayload = NativeKeyEventPayload(
        key: "k",
        code: "KeyK",
        metaKey: true
    )

    /// Complete ordered list of hardware keyboard commands.
    ///
    /// Every command carries a non-empty `discoverabilityTitle` and maps to one
    /// of the native menu groups (`Navigation`, `Window`, `Session`, `PocketAgent`).
    public static let allSpecs: [HardwareKeyCommandSpec] = [
        // MARK: Navigation
        HardwareKeyCommandSpec(
            id: "cmd-k",
            input: .character("k"),
            modifiers: [.command],
            discoverabilityTitle: "Quick Search / Command",
            menuGroup: .navigation,
            action: .openCommandPalette
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-f",
            input: .character("f"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Global Search",
            menuGroup: .navigation,
            action: .openGlobalSearch
        ),
        HardwareKeyCommandSpec(
            id: "cmd-r",
            input: .character("r"),
            modifiers: [.command],
            discoverabilityTitle: "Reload",
            menuGroup: .navigation,
            action: .reload
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-s",
            input: .character("s"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Server Switcher",
            menuGroup: .navigation,
            action: .openServerSwitcher
        ),
        HardwareKeyCommandSpec(
            id: "cmd-left-bracket",
            input: .character("["),
            modifiers: [.command],
            discoverabilityTitle: "Back",
            menuGroup: .navigation,
            action: .navigateBack
        ),
        HardwareKeyCommandSpec(
            id: "cmd-ctrl-s",
            input: .character("s"),
            modifiers: [.command, .control],
            discoverabilityTitle: "Toggle Sidebar",
            menuGroup: .navigation,
            action: .toggleSidebar,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-d",
            input: .character("d"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "View Git Diff",
            menuGroup: .navigation,
            action: .openDiff,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-o",
            input: .character("o"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Browse Workspace Files",
            menuGroup: .navigation,
            action: .openFiles,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-i",
            input: .character("i"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Attention Inbox",
            menuGroup: .navigation,
            action: .openAttentionInbox,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-m",
            input: .character("m"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Activity",
            menuGroup: .navigation,
            action: .openActivity,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-o",
            input: .character("o"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Ops Console",
            menuGroup: .navigation,
            action: .openOpsConsole,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-w",
            input: .character("w"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Toggle Full Web View",
            menuGroup: .navigation,
            action: .toggleFullWeb,
            iPadOnly: true
        ),

        // MARK: Window & Tabs (iPad)
        HardwareKeyCommandSpec(
            id: "cmd-n",
            input: .character("n"),
            modifiers: [.command],
            discoverabilityTitle: "New Window",
            menuGroup: .window,
            action: .newWindow,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-t",
            input: .character("t"),
            modifiers: [.command],
            discoverabilityTitle: "New Tab",
            menuGroup: .window,
            action: .newTab,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-w",
            input: .character("w"),
            modifiers: [.command],
            discoverabilityTitle: "Close Tab",
            menuGroup: .window,
            action: .closeTab,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-left-bracket",
            input: .character("["),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Show Previous Tab",
            menuGroup: .window,
            action: .previousTab,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-right-bracket",
            input: .character("]"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "Show Next Tab",
            menuGroup: .window,
            action: .nextTab,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-i",
            input: .character("i"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Toggle Inspector",
            menuGroup: .window,
            action: .toggleWorkspaceInspector,
            iPadOnly: true
        ),

        // MARK: Session / Terminal
        HardwareKeyCommandSpec(
            id: "esc",
            input: .escape,
            modifiers: [],
            discoverabilityTitle: "Escape",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "Escape",
                code: "Escape",
                sequence: "\u{1b}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "ctrl-c",
            input: .character("c"),
            modifiers: [.control],
            discoverabilityTitle: "Interrupt",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "c",
                code: "KeyC",
                ctrlKey: true,
                sequence: "\u{03}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "ctrl-d",
            input: .character("d"),
            modifiers: [.control],
            discoverabilityTitle: "EOF",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "d",
                code: "KeyD",
                ctrlKey: true,
                sequence: "\u{04}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "ctrl-z",
            input: .character("z"),
            modifiers: [.control],
            discoverabilityTitle: "Suspend",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "z",
                code: "KeyZ",
                ctrlKey: true,
                sequence: "\u{1a}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "ctrl-l",
            input: .character("l"),
            modifiers: [.control],
            discoverabilityTitle: "Clear",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "l",
                code: "KeyL",
                ctrlKey: true,
                sequence: "\u{0c}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "ctrl-r",
            input: .character("r"),
            modifiers: [.control],
            discoverabilityTitle: "History Search",
            menuGroup: .session,
            action: .forwardToWeb(NativeKeyEventPayload(
                key: "r",
                code: "KeyR",
                ctrlKey: true,
                sequence: "\u{12}"
            ))
        ),
        HardwareKeyCommandSpec(
            id: "cmd-shift-n",
            input: .character("n"),
            modifiers: [.command, .shift],
            discoverabilityTitle: "New Coding Session",
            menuGroup: .session,
            action: .newCodingSession,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-n",
            input: .character("n"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "New Pocket Agent Chat",
            menuGroup: .session,
            action: .newPocketAgentChat,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-k",
            input: .character("k"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Quick Capture",
            menuGroup: .session,
            action: .openQuickCapture,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-v",
            input: .character("v"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Voice Mode",
            menuGroup: .session,
            action: .openVoiceMode,
            iPadOnly: true
        ),
        HardwareKeyCommandSpec(
            id: "cmd-opt-r",
            input: .character("r"),
            modifiers: [.command, .alternate],
            discoverabilityTitle: "Meeting Recorder",
            menuGroup: .session,
            action: .openMeetingRecorder,
            iPadOnly: true
        ),
    ]

    public static func specs(isPad: Bool, isLocked: Bool = false) -> [HardwareKeyCommandSpec] {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return []
        }
        return allSpecs.filter { !$0.iPadOnly || isPad }
    }

    public static func specs(
        in group: HardwareKeyMenuGroup,
        isPad: Bool,
        isLocked: Bool = false
    ) -> [HardwareKeyCommandSpec] {
        specs(isPad: isPad, isLocked: isLocked).filter { $0.menuGroup == group }
    }

    public static func spec(id: String, isLocked: Bool = false) -> HardwareKeyCommandSpec? {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isLocked) else {
            return nil
        }
        return allSpecs.first { $0.id == id }
    }
}
