import Foundation

// MARK: - macOS Shared Browser Input Mapping & Policy (PA-424, Foundation-Only)

/// Platform-neutral mirror of AppKit `NSEvent.ModifierFlags` for pure macOS browser
/// keyboard/pointer mapping and unit testing without importing AppKit.
public struct MacBrowserKeyModifiers: OptionSet, Equatable, Hashable, Sendable {
    public let rawValue: UInt

    public init(rawValue: UInt) {
        self.rawValue = rawValue
    }

    public static let shift = MacBrowserKeyModifiers(rawValue: 1 << 0)
    public static let control = MacBrowserKeyModifiers(rawValue: 1 << 1)
    public static let option = MacBrowserKeyModifiers(rawValue: 1 << 2)
    public static let command = MacBrowserKeyModifiers(rawValue: 1 << 3)
    public static let numericPad = MacBrowserKeyModifiers(rawValue: 1 << 4)
    public static let function = MacBrowserKeyModifiers(rawValue: 1 << 5)

    /// Primary non-keypad/non-function modifiers used for shortcut matching.
    public var primary: MacBrowserKeyModifiers {
        intersection([.shift, .control, .option, .command])
    }

    /// Chrome DevTools Protocol modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
    /// Matches `modifiersOf` in `apps/web/src/agent/browser-input.ts`.
    public var cdpMask: Int {
        var mask = 0
        if contains(.option) { mask |= 1 }
        if contains(.control) { mask |= 2 }
        if contains(.command) { mask |= 4 }
        if contains(.shift) { mask |= 8 }
        return mask
    }
}

/// Platform-neutral snapshot of a macOS `NSEvent` `keyDown` for pure mapping & tests.
public struct MacBrowserKeyEvent: Equatable, Hashable, Sendable {
    public let keyCode: UInt16
    public let characters: String
    public let charactersIgnoringModifiers: String
    public let modifiers: MacBrowserKeyModifiers
    public let isRepeat: Bool

    public init(
        keyCode: UInt16,
        characters: String = "",
        charactersIgnoringModifiers: String = "",
        modifiers: MacBrowserKeyModifiers = [],
        isRepeat: Bool = false
    ) {
        self.keyCode = keyCode
        self.characters = characters
        self.charactersIgnoringModifiers = charactersIgnoringModifiers
        self.modifiers = modifiers
        self.isRepeat = isRepeat
    }
}

/// Local macOS browser viewer commands triggered by familiar macOS shortcuts
/// while the shared browser canvas has focus.
public enum MacBrowserLocalCommand: Equatable, Hashable, Sendable {
    case focusURLBar
    case reload
    case goBack
    case goForward
    case newTab
    case zoomIn
    case zoomOut
    case zoomReset
}

/// Resolved action for one macOS `keyDown` event inside `MacBrowserSurfaceView`.
public enum MacBrowserKeyAction: Equatable, Hashable, Sendable {
    case keyPair(key: String, code: String, keyCode: Int?, text: String?, modifiers: Int)
    /// `⌘C` — sends `{ type: "copy" }` followed serially by Meta+C key frames.
    case clipboardCopy(key: String, code: String, keyCode: Int, modifiers: Int)
    /// `⌘X` — sends `{ type: "copy" }` BEFORE Meta+X cut key frames so selection is captured.
    case clipboardCut(key: String, code: String, keyCode: Int, modifiers: Int)
    /// `⌘V` — reads local clipboard and sends bounded `insertText` (never logged).
    case clipboardPaste
    case localCommand(MacBrowserLocalCommand)
    case interpretTextInput
    case passthrough
}

/// Pure Foundation-only keyboard, pointer, scroll-wheel, hover-coalescing, and clipboard
/// mapper for `MacBrowserSurfaceView` (`PA-424`).
///
/// Security & privacy invariants:
/// - Fail-closed while App Lock is active (`isLocked == true` always refuses input).
/// - Never logs keystrokes, pasted text, or pointer coordinates.
/// - Preserves `⌃C` as a normal CDP key pair (`modifiers == 2`) so web terminals inside
///   shared Chromium still receive SIGINT, matching `clipboardShortcutFor` in web.
public enum MacBrowserInputMapper {
    // Standard ANSI macOS virtual key codes (`<HIToolbox/Events.h>`).
    public static let keyCodeX: UInt16 = 0x07
    public static let keyCodeC: UInt16 = 0x08
    public static let keyCodeV: UInt16 = 0x09
    public static let keyCodeReturn: UInt16 = 0x24
    public static let keyCodeTab: UInt16 = 0x30
    public static let keyCodeSpace: UInt16 = 0x31
    public static let keyCodeBackspace: UInt16 = 0x33
    public static let keyCodeEscape: UInt16 = 0x35
    public static let keyCodeKeypadEnter: UInt16 = 0x4C
    public static let keyCodeForwardDelete: UInt16 = 0x75
    public static let keyCodeHome: UInt16 = 0x73
    public static let keyCodeEnd: UInt16 = 0x77
    public static let keyCodePageUp: UInt16 = 0x74
    public static let keyCodePageDown: UInt16 = 0x79
    public static let keyCodeLeftArrow: UInt16 = 0x7B
    public static let keyCodeRightArrow: UInt16 = 0x7C
    public static let keyCodeDownArrow: UInt16 = 0x7D
    public static let keyCodeUpArrow: UInt16 = 0x7E

    public static let defaultDiscreteWheelLinePx: Double = 40.0
    public static let maxWheelDeltaMagnitude: Double = 100_000.0
    public static let defaultHoverMinIntervalSeconds: TimeInterval = 1.0 / 60.0

    private static let functionKeysByKeyCode: [UInt16: (name: String, keyCode: Int)] = [
        0x7A: ("F1", 112),
        0x78: ("F2", 113),
        0x63: ("F3", 114),
        0x76: ("F4", 115),
        0x60: ("F5", 116),
        0x61: ("F6", 117),
        0x62: ("F7", 118),
        0x64: ("F8", 119),
        0x65: ("F9", 120),
        0x6D: ("F10", 121),
        0x67: ("F11", 122),
        0x6F: ("F12", 123),
    ]

    public static func mapKeyDown(
        _ event: MacBrowserKeyEvent,
        hasMarkedText: Bool,
        isLocked: Bool
    ) -> MacBrowserKeyAction {
        guard AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked) else {
            return .passthrough
        }

        let primary = event.modifiers.primary

        // Handle `⌘` shortcuts first (including while IME is open for app/system commands).
        if primary.contains(.command) {
            return mapCommandShortcut(event, primary: primary)
        }

        // While CJK / dead-key IME is actively composing, route everything non-Command
        // to `interpretKeyEvents` so Return, Space, Arrows, Backspace, and Esc drive
        // the candidate window without leaking into Chromium.
        if hasMarkedText {
            return .interpretTextInput
        }

        let cdpMods = primary.cdpMask

        if let nav = resolveNavigationKey(event) {
            let isShortcut = (cdpMods & 6) != 0
            return .keyPair(
                key: nav.rawValue,
                code: nav.rawValue,
                keyCode: nav.keyCode,
                text: isShortcut ? nil : nav.textOnKeyDown,
                modifiers: cdpMods
            )
        }

        if let fn = resolveFunctionKey(event) {
            return .keyPair(
                key: fn.name,
                code: fn.name,
                keyCode: fn.keyCode,
                text: nil,
                modifiers: cdpMods
            )
        }

        // Control shortcuts (e.g. `⌃C`, `⌃A`, `⌃Z`, `⌃L`) go as CDP key frames.
        // Note: `⌃C` is intentionally NOT intercepted as clipboard copy so web
        // terminals inside shared Chromium still receive SIGINT.
        if primary.contains(.control) {
            let raw = event.charactersIgnoringModifiers.isEmpty
                ? event.characters
                : event.charactersIgnoringModifiers
            if let keySpec = resolveSingleCharKeySpec(raw, modifiers: cdpMods) {
                return keySpec
            }
            return .passthrough
        }

        // Reject stray AppKit private-use function scalars (0xF700...0xF8FF).
        if containsPrivateUseFunctionScalar(event.charactersIgnoringModifiers)
            || containsPrivateUseFunctionScalar(event.characters) {
            return .passthrough
        }

        return .interpretTextInput
    }

    private static func mapCommandShortcut(
        _ event: MacBrowserKeyEvent,
        primary: MacBrowserKeyModifiers
    ) -> MacBrowserKeyAction {
        let lower = event.charactersIgnoringModifiers.lowercased()
        let lowerChars = event.characters.lowercased()

        // Pure `⌘<key>` shortcuts.
        if primary == [.command] {
            // Clipboard shortcuts: match ASCII letters first, falling back to physical
            // ANSI keyCode only for non-Latin keyboard layouts so Dvorak/Colemak stay accurate.
            if lower == "c" || (!isSingleASCIILetter(lower) && event.keyCode == keyCodeC) {
                return .clipboardCopy(key: "c", code: "KeyC", keyCode: 67, modifiers: 4)
            }
            if lower == "x" || (!isSingleASCIILetter(lower) && event.keyCode == keyCodeX) {
                return .clipboardCut(key: "x", code: "KeyX", keyCode: 88, modifiers: 4)
            }
            if lower == "v" || (!isSingleASCIILetter(lower) && event.keyCode == keyCodeV) {
                return .clipboardPaste
            }

            // Local browser viewer chrome commands.
            switch lower {
            case "l": return .localCommand(.focusURLBar)
            case "r": return .localCommand(.reload)
            case "[": return .localCommand(.goBack)
            case "]": return .localCommand(.goForward)
            case "t": return .localCommand(.newTab)
            case "=", "+": return .localCommand(.zoomIn)
            case "-": return .localCommand(.zoomOut)
            case "0": return .localCommand(.zoomReset)
            default:
                break
            }
            if lowerChars == "+" || lowerChars == "=" { return .localCommand(.zoomIn) }
            if lowerChars == "-" { return .localCommand(.zoomOut) }

            // Preserve standard macOS app/system shortcuts.
            switch lower {
            case "q", "h", "m", ",", "n", "w", "k":
                return .passthrough
            default:
                break
            }

            // Common in-page editing shortcuts (`⌘A` select all, `⌘Z` undo, `⌘Y` redo, etc.).
            if let keySpec = resolveSingleCharKeySpec(lower, modifiers: primary.cdpMask) {
                return keySpec
            }
            return .passthrough
        }

        // `⌘⇧<key>` zoom & in-page redo shortcuts; leave app-level `⌘⇧*` menu commands untouched.
        if primary == [.command, .shift] {
            if lower == "=" || lower == "+" || lowerChars == "+" {
                return .localCommand(.zoomIn)
            }
            if lower == "-" || lower == "_" || lowerChars == "_" {
                return .localCommand(.zoomOut)
            }
            if lower == "z" {
                return .keyPair(key: "z", code: "KeyZ", keyCode: 90, text: nil, modifiers: primary.cdpMask)
            }
            return .passthrough
        }

        // `⌘` combined with arrows (e.g. `⌘←`/`⌘→` line start/end in remote text inputs).
        if !primary.contains(.control), let nav = resolveNavigationKey(event) {
            return .keyPair(
                key: nav.rawValue,
                code: nav.rawValue,
                keyCode: nav.keyCode,
                text: nil,
                modifiers: primary.cdpMask
            )
        }

        return .passthrough
    }

    /// Converts AppKit `NSEvent` scroll deltas into Chromium CDP `mouseWheel` deltas.
    ///
    /// In AppKit, positive `scrollingDeltaY` scrolls content upward (toward page top),
    /// whereas Chromium/DOM `mouseWheel` uses positive `deltaY` to scroll downward
    /// (toward page bottom). Discrete mouse wheels (`hasPreciseScrollingDeltas == false`)
    /// report line counts and are scaled by `lineStepPx`.
    public static func wheelDeltas(
        scrollingDeltaX: Double,
        scrollingDeltaY: Double,
        hasPreciseScrollingDeltas: Bool,
        lineStepPx: Double = defaultDiscreteWheelLinePx
    ) -> NativeBrowserPoint {
        let sx = scrollingDeltaX.isFinite ? scrollingDeltaX : 0
        let sy = scrollingDeltaY.isFinite ? scrollingDeltaY : 0
        let scale = hasPreciseScrollingDeltas ? 1.0 : max(1.0, lineStepPx)
        let dx = clampWheelDelta((-sx * scale).rounded())
        let dy = clampWheelDelta((-sy * scale).rounded())
        return NativeBrowserPoint(x: dx, y: dy)
    }

    public static func mouseButton(forAppKitButtonNumber buttonNumber: Int) -> NativeBrowserMouseButton {
        switch buttonNumber {
        case 0: return .left
        case 1: return .right
        case 2: return .middle
        default: return .none
        }
    }

    public static func clampClickCount(_ raw: Int) -> Int {
        max(1, min(3, raw))
    }

    public static func shouldSendHoverMove(
        lastSentAt: TimeInterval,
        now: TimeInterval,
        minInterval: TimeInterval = defaultHoverMinIntervalSeconds
    ) -> Bool {
        guard now.isFinite else { return false }
        if !lastSentAt.isFinite || lastSentAt <= 0 { return true }
        return (now - lastSentAt) >= max(0, minInterval)
    }

    /// Caps clipboard paste text to `NativeBrowserProtocolConstants.maxInsertTextChars`
    /// without logging or mutating valid text content. Returns `nil` when empty or locked.
    public static func sanitizePasteText(_ raw: String?, isLocked: Bool) -> String? {
        guard AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let raw,
              !raw.isEmpty else {
            return nil
        }
        if raw.count > NativeBrowserProtocolConstants.maxInsertTextChars {
            return String(raw.prefix(NativeBrowserProtocolConstants.maxInsertTextChars))
        }
        return raw
    }

    // MARK: - Internal Key Helpers

    private static func resolveNavigationKey(_ event: MacBrowserKeyEvent) -> NativeBrowserNavigationKey? {
        switch event.keyCode {
        case keyCodeReturn, keyCodeKeypadEnter: return .enter
        case keyCodeBackspace: return .backspace
        case keyCodeTab: return .tab
        case keyCodeEscape: return .escape
        case keyCodeForwardDelete: return .delete
        case keyCodeLeftArrow: return .arrowLeft
        case keyCodeUpArrow: return .arrowUp
        case keyCodeRightArrow: return .arrowRight
        case keyCodeDownArrow: return .arrowDown
        case keyCodeHome: return .home
        case keyCodeEnd: return .end
        case keyCodePageUp: return .pageUp
        case keyCodePageDown: return .pageDown
        default: break
        }
        if let scalar = event.charactersIgnoringModifiers.unicodeScalars.first {
            switch scalar.value {
            case 0xF700: return .arrowUp
            case 0xF701: return .arrowDown
            case 0xF702: return .arrowLeft
            case 0xF703: return .arrowRight
            case 0xF728: return .delete
            case 0xF729: return .home
            case 0xF72B: return .end
            case 0xF72C: return .pageUp
            case 0xF72D: return .pageDown
            default: break
            }
        }
        return nil
    }

    private static func resolveFunctionKey(_ event: MacBrowserKeyEvent) -> (name: String, keyCode: Int)? {
        if let mapped = functionKeysByKeyCode[event.keyCode] {
            return mapped
        }
        if let scalar = event.charactersIgnoringModifiers.unicodeScalars.first,
           scalar.value >= 0xF704 && scalar.value <= 0xF70F {
            let num = Int(scalar.value - 0xF704) + 1
            return ("F\(num)", 111 + num)
        }
        return nil
    }

    private static func resolveSingleCharKeySpec(_ raw: String, modifiers: Int) -> MacBrowserKeyAction? {
        guard raw.count == 1,
              !containsPrivateUseFunctionScalar(raw),
              let scalar = raw.unicodeScalars.first else {
            return nil
        }
        let upper = raw.uppercased()
        let code: String
        let keyCode: Int?
        if let ascii = upper.unicodeScalars.first, ascii.isASCII {
            let val = Int(ascii.value)
            if val >= 65 && val <= 90 {
                code = "Key\(upper)"
                keyCode = val
            } else if val >= 48 && val <= 57 {
                code = "Digit\(upper)"
                keyCode = val
            } else {
                code = raw
                keyCode = val
            }
        } else {
            code = raw
            keyCode = nil
        }
        _ = scalar
        return .keyPair(key: raw, code: code, keyCode: keyCode, text: nil, modifiers: modifiers)
    }

    private static func isSingleASCIILetter(_ s: String) -> Bool {
        guard s.count == 1, let scalar = s.unicodeScalars.first else { return false }
        return (scalar.value >= 65 && scalar.value <= 90) || (scalar.value >= 97 && scalar.value <= 122)
    }

    private static func containsPrivateUseFunctionScalar(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0xF700 && $0.value <= 0xF8FF }
    }

    private static func clampWheelDelta(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        let clamped = max(-maxWheelDeltaMagnitude, min(maxWheelDeltaMagnitude, value))
        return clamped == 0 ? 0 : clamped // normalize -0.0 -> 0.0
    }
}

// MARK: - Memory-Only IME Composition Buffer for macOS Shared Browser

/// Foundation-only IME composition buffer backing `MacBrowserSurfaceNSView`'s
/// `@preconcurrency NSTextInputClient` conformance. Holds marked text strictly in RAM
/// and wipes immediately on commit, cancel, App Lock, dismiss, logout, or server switch.
public struct MacBrowserIMEBuffer: Equatable, Sendable {
    public private(set) var markedText: String = ""
    public private(set) var selectedRangeUTF16: NSRange = NSRange(location: 0, length: 0)
    public private(set) var didHandleTextInputInCurrentKeyDown: Bool = false

    public init() {}

    public var hasMarkedText: Bool {
        !markedText.isEmpty
    }

    public var utf16Length: Int {
        (markedText as NSString).length
    }

    public var markedRangeUTF16: NSRange {
        guard hasMarkedText else {
            return NSRange(location: NSNotFound, length: 0)
        }
        return NSRange(location: 0, length: utf16Length)
    }

    public mutating func beginKeyDown() {
        didHandleTextInputInCurrentKeyDown = false
    }

    public mutating func markCommandHandled() {
        didHandleTextInputInCurrentKeyDown = true
    }

    public mutating func setMarkedText(_ text: String, selectedRange: NSRange) {
        didHandleTextInputInCurrentKeyDown = true
        markedText = text
        let length = (text as NSString).length
        let loc = max(0, min(selectedRange.location, length))
        let maxLen = max(0, length - loc)
        let len = max(0, min(selectedRange.length, maxLen))
        selectedRangeUTF16 = NSRange(location: loc, length: len)
    }

    public mutating func unmarkText() {
        markedText = ""
        selectedRangeUTF16 = NSRange(location: 0, length: 0)
    }

    @discardableResult
    public mutating func commitText(_ text: String) -> String? {
        didHandleTextInputInCurrentKeyDown = true
        markedText = ""
        selectedRangeUTF16 = NSRange(location: 0, length: 0)
        guard !text.isEmpty else { return nil }
        return text
    }

    @discardableResult
    public mutating func cancelCompositionIfActive() -> Bool {
        guard hasMarkedText else { return false }
        didHandleTextInputInCurrentKeyDown = true
        unmarkText()
        return true
    }

    public func substring(forProposedUTF16Range range: NSRange) -> (text: String, actualRange: NSRange)? {
        guard hasMarkedText, range.location != NSNotFound else { return nil }
        let full = NSRange(location: 0, length: utf16Length)
        let intersection = NSIntersectionRange(range, full)
        guard intersection.length > 0 else { return nil }
        let text = (markedText as NSString).substring(with: intersection)
        return (text, intersection)
    }

    public mutating func reset() {
        markedText = ""
        selectedRangeUTF16 = NSRange(location: 0, length: 0)
        didHandleTextInputInCurrentKeyDown = false
    }
}

// MARK: - macOS Shared Browser Routing, Fast-Path Gating & Handoff Confirmation Policy

/// Parsed shared-browser hash route (`#/browser/<id>[?help=<helpId>]`,
/// `#/h/<hostId>/browser/<id>[?help=<helpId>]`, `#/browsers`, or `#/h/<hostId>/browsers`).
public struct MacBrowserParsedRoute: Equatable, Hashable, Sendable {
    public let browserID: String?
    public let hostID: String?
    public let helpID: String?

    public init(browserID: String?, hostID: String? = nil, helpID: String? = nil) {
        self.browserID = browserID
        self.hostID = hostID
        self.helpID = helpID
    }

    public var isListRoute: Bool {
        browserID == nil
    }

    public var openRequest: NativeBrowserOpenRequest? {
        guard let browserID, NativeBrowserIDValidator.isValid(browserID) else { return nil }
        return NativeBrowserOpenRequest(
            browserID: browserID,
            hostID: hostID,
            initialHelpID: helpID
        )
    }
}

/// Resolution produced by `MacBrowserPolicy.resolvePresentation(...)` enforcing
/// App Lock and `FastPathRouter` gating (Full Web fallback when Fast-Path is off).
public enum MacBrowserPresentationDecision: Equatable, Sendable {
    case nativeViewer(NativeBrowserOpenRequest)
    case nativePicker(hostID: String?)
    case fullWeb(hashRoute: String)
    case deniedWhileLocked
}

/// Explicit confirmation payload required before releasing or cancelling a
/// `browser_help_request` handoff back to an agent (zero auto-confirm, zero timers).
public struct MacBrowserHandoffConfirmation: Identifiable, Equatable, Hashable, Sendable {
    public let help: NativeBrowserHelpPending
    public let outcome: NativeBrowserHelpOutcome

    public var id: String {
        "\(help.helpId):\(outcome.rawValue)"
    }

    public init(help: NativeBrowserHelpPending, outcome: NativeBrowserHelpOutcome) {
        self.help = help
        self.outcome = outcome
    }

    public var alertTitle: String {
        switch outcome {
        case .done:
            return "Hand Control Back to \(help.chatTitle)?"
        case .cancel:
            return "Cancel Browser Help Request?"
        }
    }

    public var alertMessage: String {
        switch outcome {
        case .done:
            return "\(help.chatTitle) will resume its turn on the current page. Confirm only after finishing the requested sign-in, 2FA, or challenge."
        case .cancel:
            return "\(help.chatTitle) will be told that browser help was cancelled without completing the requested step."
        }
    }

    public var confirmButtonTitle: String {
        switch outcome {
        case .done: return "Hand Back to Agent"
        case .cancel: return "Cancel Handoff"
        }
    }
}

/// Pure Foundation-only routing, Fast-Path gating, and browser-selection helpers (`PA-424`).
public enum MacBrowserPolicy {
    public static func browsersListHash(hostID: String? = nil) -> String {
        if let raw = hostID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty,
           NativeChromeValidator.isValidOpaqueID(raw) {
            let encoded = AttentionInboxRequestBuilder.encodeSegment(raw)
            return "#/h/\(encoded)/browsers"
        }
        return "#/browsers"
    }

    /// Parses `#/browser/<browserId>[?help=<helpId>]`, `#/h/<hostId>/browser/<browserId>`,
    /// `#/browsers`, and `#/h/<hostId>/browsers`, validating every ID strictly.
    public static func parseBrowserHashRoute(_ raw: String) -> MacBrowserParsedRoute? {
        guard let normalized = DeepLinkRouter.normalizeHashRoute(raw) else { return nil }
        let parts = normalized.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        var pathPart = String(parts[0])
        let queryPart = parts.count > 1 ? String(parts[1]) : ""

        var hostID: String?
        if pathPart.hasPrefix("#/h/") {
            let after = pathPart.dropFirst(4)
            guard let slash = after.firstIndex(of: "/") else { return nil }
            let rawHost = String(after[..<slash])
            let decodedHost = rawHost.removingPercentEncoding ?? rawHost
            guard NativeChromeValidator.isValidOpaqueID(decodedHost) else { return nil }
            hostID = decodedHost
            pathPart = "#\(after[slash...])"
        }

        if pathPart == "#/browsers" || pathPart == "#/browsers/" {
            return MacBrowserParsedRoute(browserID: nil, hostID: hostID, helpID: nil)
        }

        guard pathPart.hasPrefix("#/browser/") else { return nil }
        let remainder = String(pathPart.dropFirst("#/browser/".count))
        let segments = remainder.split(separator: "/", omittingEmptySubsequences: true)
        guard segments.count == 1 else { return nil }
        let rawID = String(segments[0])
        let decodedID = (rawID.removingPercentEncoding ?? rawID).trimmingCharacters(in: .whitespacesAndNewlines)
        guard NativeBrowserIDValidator.isValid(decodedID) else { return nil }

        var helpID: String?
        if !queryPart.isEmpty {
            for pair in queryPart.split(separator: "&") {
                let kv = pair.split(separator: "=", maxSplits: 1)
                if kv.count == 2 && (kv[0] == "help" || kv[0] == "helpId") {
                    let rawHelp = String(kv[1])
                    let decodedHelp = (rawHelp.removingPercentEncoding ?? rawHelp)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if NativeChromeValidator.isValidOpaqueID(decodedHelp) {
                        helpID = decodedHelp
                    }
                }
            }
        }

        return MacBrowserParsedRoute(browserID: decodedID, hostID: hostID, helpID: helpID)
    }

    /// Evaluates whether a shared browser request opens in native `MacNativeBrowserView`
    /// or falls back to Full Web (`WKWebView`), enforcing App Lock and `FastPathRouter` gating.
    public static func resolvePresentation(
        request: NativeBrowserOpenRequest?,
        fallbackHostID: String?,
        isFastPathEnabled: Bool,
        isLocked: Bool
    ) -> MacBrowserPresentationDecision {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        if let request, !NativeBrowserIDValidator.isValid(request.browserID) {
            return isFastPathEnabled
                ? .nativePicker(hostID: request.hostID ?? fallbackHostID)
                : .fullWeb(hashRoute: browsersListHash(hostID: request.hostID ?? fallbackHostID))
        }
        guard isFastPathEnabled else {
            let route = request?.fullWebHashRoute ?? browsersListHash(hostID: fallbackHostID)
            return .fullWeb(hashRoute: route)
        }
        if let request {
            return .nativeViewer(request)
        }
        return .nativePicker(hostID: fallbackHostID)
    }

    /// Picks the highest-priority shared browser when the user invokes Shared Browser
    /// without specifying a scope: active human-help requests first (preferring the
    /// active host), then running browsers on the active host.
    public static func preferredBrowserToOpen(
        browsers: [NativeBrowserTreeEntry],
        inboxHelps: [AttentionBrowserHelpItem],
        selectedHostID: String?,
        isLocked: Bool
    ) -> NativeBrowserOpenRequest? {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked) else {
            return nil
        }
        if let hostHelp = inboxHelps.first(where: { $0.hostID == selectedHostID }) {
            return hostHelp.openRequest
        }
        if let anyHelp = inboxHelps.first {
            return anyHelp.openRequest
        }
        if let hostPending = browsers.first(where: { $0.pendingHelp > 0 && $0.hostID == selectedHostID }) {
            return hostPending.openRequest
        }
        if let anyPending = browsers.first(where: { $0.pendingHelp > 0 }) {
            return anyPending.openRequest
        }
        if let hostRunning = browsers.first(where: { $0.state.isActive && $0.hostID == selectedHostID }) {
            return hostRunning.openRequest
        }
        if let anyRunning = browsers.first(where: { $0.state.isActive }) {
            return anyRunning.openRequest
        }
        return nil
    }
}
