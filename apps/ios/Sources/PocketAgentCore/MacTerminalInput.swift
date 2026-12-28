import Foundation

// MARK: - macOS Terminal Preferences (Non-Secret Booleans Only, PA-420)

/// Persists strictly non-secret macOS native terminal UI preferences in `UserDefaults`.
/// Never stores terminal output, scrollback, commands, or clipboard contents.
public final class MacTerminalPreferencesStore: @unchecked Sendable {
    public static let optionAsMetaKey = "com.shifamily.pocketagent.macos.terminalOptionAsMeta.v1"
    public static let defaultOptionAsMeta = false

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func loadOptionAsMeta() -> Bool {
        guard defaults.object(forKey: Self.optionAsMetaKey) != nil else {
            return Self.defaultOptionAsMeta
        }
        return defaults.bool(forKey: Self.optionAsMetaKey)
    }

    public func saveOptionAsMeta(_ enabled: Bool) {
        defaults.set(enabled, forKey: Self.optionAsMetaKey)
    }
}

// MARK: - macOS Terminal Font Zoom (9–28 pt)

/// Pure helper for `⌘+` / `⌘-` / `⌘0` macOS terminal font zooming reusing
/// `TerminalFontZoomConstants` (`9...28 pt`).
public enum MacTerminalFontZoom {
    public static let defaultFontSizePt = 13
    public static let minFontSizePt = TerminalFontZoomConstants.minFontSizePt
    public static let maxFontSizePt = TerminalFontZoomConstants.maxFontSizePt

    public static func clamp(_ pt: Int) -> Int {
        TerminalPinchQuantizer.clampFontSize(pt, min: minFontSizePt, max: maxFontSizePt)
    }

    public static func zoomIn(from current: Int) -> Int {
        clamp(current + 1)
    }

    public static func zoomOut(from current: Int) -> Int {
        clamp(current - 1)
    }

    public static func reset() -> Int {
        defaultFontSizePt
    }
}

// MARK: - Safe Bracketed Paste Sanitizer (Strips ESC & Control Chars)

/// Sanitizes pasted clipboard text before dispatching it to a remote PTY on macOS.
///
/// Security invariants:
/// - Strips embedded bracketed-paste start/end markers (`\x1b[200~`, `\x1b[201~`) first
///   so breakout sequences cannot escape bracketed paste mode.
/// - Normalizes `\r\n` and `\n` to `\r`.
/// - Strips all remaining `ESC` (`0x1B`), `C0` control characters (`0x00...0x1F`) except
///   horizontal tab (`\t`, `0x09`) and carriage return (`\r`, `0x0D`), `DEL` (`0x7F`),
///   and `C1` control characters (`0x80...0x9F`, including 8-bit `CSI` `0x9B` and `OSC` `0x9D`).
/// - Preserves printable ASCII and full UTF-8 (including CJK, combining marks, and emoji).
/// - Never logs clipboard contents.
public enum MacTerminalPasteSanitizer {
    public static func sanitize(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        let withoutMarkers = raw
            .replacingOccurrences(of: TerminalKeyEncoder.bracketedPasteStart, with: "")
            .replacingOccurrences(of: TerminalKeyEncoder.bracketedPasteEnd, with: "")
        let normalized = withoutMarkers
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")

        var out = String.UnicodeScalarView()
        out.reserveCapacity(normalized.unicodeScalars.count)
        for scalar in normalized.unicodeScalars {
            let v = scalar.value
            if v == 0x09 || v == 0x0D {
                out.append(scalar)
            } else if v <= 0x1F || v == 0x7F || (v >= 0x80 && v <= 0x9F) {
                continue
            } else {
                out.append(scalar)
            }
        }
        return String(out)
    }

    /// Returns the sanitized wire payload ready for `NativeTerminalStore.sendInput(_:)`,
    /// or `nil` when nothing printable remains after sanitization.
    public static func formatForPaste(_ raw: String, bracketedPasteEnabled: Bool) -> String? {
        let safe = sanitize(raw)
        guard !safe.isEmpty else { return nil }
        if bracketedPasteEnabled {
            return "\(TerminalKeyEncoder.bracketedPasteStart)\(safe)\(TerminalKeyEncoder.bracketedPasteEnd)"
        }
        return safe
    }
}

// MARK: - CJK / Dead-Key IME Composition Buffer (`NSTextInputClient`)

/// Foundation-only state machine backing `NSTextInputClient` marked (composing) text.
///
/// Guarantees:
/// - Composing text (e.g. Pinyin, Japanese Romaji, Korean Hangul, dead-key accents) is
///   buffered strictly in memory and never transmitted to the PTY until explicitly committed.
/// - Tracks `didHandleTextInputInCurrentKeyDown` so committed text is emitted exactly once
///   and never duplicated by `keyDown` fallbacks.
/// - `reset()` immediately wipes any buffered composing text on App Lock, logout,
///   server switch, deletion, or view dismissal.
public struct MacTerminalIMEBuffer: Equatable, Sendable {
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

    /// Commits text delivered by `NSTextInputClient.insertText(_:replacementRange:)`,
    /// clears any active marked text, marks the current keyDown handled, and normalizes
    /// newlines to `\r`. Returns `nil` when empty.
    @discardableResult
    public mutating func commitText(_ text: String) -> String? {
        didHandleTextInputInCurrentKeyDown = true
        markedText = ""
        selectedRangeUTF16 = NSRange(location: 0, length: 0)
        guard !text.isEmpty else { return nil }
        return text
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
    }

    /// Cancels an active composition if present and returns `true` when it was active.
    @discardableResult
    public mutating func cancelCompositionIfActive() -> Bool {
        guard hasMarkedText else { return false }
        didHandleTextInputInCurrentKeyDown = true
        unmarkText()
        return true
    }

    /// Safely slices `markedText` for `attributedSubstring(forProposedRange:actualRange:)`.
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

// MARK: - macOS Keyboard Event Mapping (Option-as-Meta, Ctrl/Cmd, Function Keys)

public struct MacTerminalKeyModifiers: OptionSet, Equatable, Hashable, Sendable {
    public let rawValue: UInt

    public init(rawValue: UInt) {
        self.rawValue = rawValue
    }

    public static let shift = MacTerminalKeyModifiers(rawValue: 1 << 0)
    public static let control = MacTerminalKeyModifiers(rawValue: 1 << 1)
    public static let option = MacTerminalKeyModifiers(rawValue: 1 << 2)
    public static let command = MacTerminalKeyModifiers(rawValue: 1 << 3)
    public static let numericPad = MacTerminalKeyModifiers(rawValue: 1 << 4)
    public static let function = MacTerminalKeyModifiers(rawValue: 1 << 5)

    /// Primary non-keypad/non-function modifiers used for shortcut matching.
    public var primary: MacTerminalKeyModifiers {
        intersection([.shift, .control, .option, .command])
    }
}

/// Platform-neutral snapshot of an AppKit `NSEvent` `keyDown` for pure mapping & tests.
public struct MacTerminalKeyEvent: Equatable, Hashable, Sendable {
    public let keyCode: UInt16
    public let characters: String
    public let charactersIgnoringModifiers: String
    public let modifiers: MacTerminalKeyModifiers

    public init(
        keyCode: UInt16,
        characters: String = "",
        charactersIgnoringModifiers: String = "",
        modifiers: MacTerminalKeyModifiers = []
    ) {
        self.keyCode = keyCode
        self.characters = characters
        self.charactersIgnoringModifiers = charactersIgnoringModifiers
        self.modifiers = modifiers
    }
}

public enum MacTerminalKeyAction: Equatable, Sendable {
    case send(String)
    case copy
    case paste
    case selectAll
    case clearScrollback
    case zoomIn
    case zoomOut
    case zoomReset
    case interpretTextInput
    case passthrough
}

/// Pure mapper converting macOS keyboard events into terminal byte sequences or
/// UI actions while honoring App Lock, active IME composition, and Option-as-Meta.
public enum MacTerminalKeyMapper {
    // Standard ANSI macOS virtual key codes (`<HIToolbox/Events.h>`).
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

    private static let functionKeyNumbersByKeyCode: [UInt16: Int] = [
        0x7A: 1, // F1
        0x78: 2, // F2
        0x63: 3, // F3
        0x76: 4, // F4
        0x60: 5, // F5
        0x61: 6, // F6
        0x62: 7, // F7
        0x64: 8, // F8
        0x65: 9, // F9
        0x6D: 10, // F10
        0x67: 11, // F11
        0x6F: 12, // F12
    ]

    /// Maps `⌘` key equivalents when the terminal view is focused.
    /// Returns `nil` when the shortcut should pass through to AppKit / menu commands.
    public static func mapCommandShortcut(
        _ event: MacTerminalKeyEvent,
        hasSelection: Bool,
        isLocked: Bool
    ) -> MacTerminalKeyAction? {
        guard !isLocked else { return nil }
        let primary = event.modifiers.primary
        guard primary.contains(.command), !primary.contains(.control), !primary.contains(.option) else {
            return nil
        }
        let lower = event.charactersIgnoringModifiers.lowercased()
        let lowerChars = event.characters.lowercased()

        if primary == [.command] {
            switch lower {
            case "c":
                return hasSelection ? .copy : nil
            case "v":
                return .paste
            case "a":
                return .selectAll
            case "k":
                return .clearScrollback
            case "=", "+":
                return .zoomIn
            case "-":
                return .zoomOut
            case "0":
                return .zoomReset
            default:
                break
            }
            if lowerChars == "+" || lowerChars == "=" { return .zoomIn }
            if lowerChars == "-" { return .zoomOut }
        } else if primary == [.command, .shift] {
            if lower == "=" || lower == "+" || lowerChars == "+" {
                return .zoomIn
            }
            if lower == "-" || lower == "_" || lowerChars == "_" {
                return .zoomOut
            }
            if lower == "k" {
                return .clearScrollback
            }
        }
        return nil
    }

    public static func mapKeyDown(
        _ event: MacTerminalKeyEvent,
        hasMarkedText: Bool,
        hasSelection: Bool,
        optionAsMeta: Bool,
        applicationCursorMode: Bool,
        isLocked: Bool
    ) -> MacTerminalKeyAction {
        guard !isLocked else { return .passthrough }

        let primary = event.modifiers.primary

        // Handle `⌘` shortcuts first so `⌘C`/`⌘V`/`⌘+`/`⌘-`/`⌘0` work even if a menu did not claim them.
        if primary.contains(.command) {
            return mapCommandShortcut(event, hasSelection: hasSelection, isLocked: isLocked) ?? .passthrough
        }

        // While CJK / dead-key IME is actively composing, always route through `interpretKeyEvents`
        // so Return, arrows, Space, Tab, Backspace, and Esc drive the candidate window without leaking.
        if hasMarkedText {
            return .interpretTextInput
        }

        // Build xterm modifiers. Navigation keys retain `.alternate` for word jumps (`⌥←`/`⌥→`)
        // regardless of `optionAsMeta`, while character/text keys honor `optionAsMeta` strictly.
        var navMods: TerminalKeyModifiers = []
        if primary.contains(.shift) { navMods.insert(.shift) }
        if primary.contains(.control) { navMods.insert(.control) }
        if primary.contains(.option) { navMods.insert(.alternate) }

        var textSpecialMods = navMods
        if !optionAsMeta {
            textSpecialMods.remove(.alternate)
        }

        if let special = resolveSpecialKey(event) {
            let effectiveMods: TerminalKeyModifiers
            switch special {
            case .arrow, .home, .end, .pageUp, .pageDown, .delete:
                effectiveMods = navMods
            case .escape, .tab, .shiftTab, .enter, .backspace:
                effectiveMods = textSpecialMods
            }
            let seq = TerminalKeyEncoder.specialKeySequence(
                special,
                modifiers: effectiveMods,
                applicationCursorMode: applicationCursorMode
            )
            return .send(seq)
        }

        if let fnNumber = resolveFunctionKeyNumber(event),
           let seq = encodeFunctionKey(fnNumber, modifiers: navMods) {
            return .send(seq)
        }

        // Ctrl chords (`⌃A`..`⌃Z`, `⌃[`, `⌃\`, `⌃]`, `⌃^`, `⌃_`, `⌃Space`, `⌃@`, plus `⌃-`).
        if primary.contains(.control) {
            let base = event.charactersIgnoringModifiers.isEmpty
                ? event.characters
                : event.charactersIgnoringModifiers
            let ctrlSeq: String?
            if event.keyCode == keyCodeSpace || base == " " {
                ctrlSeq = "\u{00}"
            } else if base == "-" {
                ctrlSeq = "\u{1F}"
            } else if containsPrivateUseFunctionScalar(base) {
                ctrlSeq = nil
            } else {
                ctrlSeq = TerminalKeyEncoder.ctrlSequence(for: base)
            }
            if let ctrlSeq {
                let finalSeq = (optionAsMeta && primary.contains(.option))
                    ? TerminalKeyEncoder.metaSequence(for: ctrlSeq)
                    : ctrlSeq
                return .send(finalSeq)
            }
            return .passthrough
        }

        // Option-as-Meta character chords (`⌥f` -> `\x1bf`, `⌥b` -> `\x1bb`, `⌥d` -> `\x1bd`, etc.).
        // When `optionAsMeta == false`, delegate to `.interpretTextInput` so native macOS accents
        // (`⌥e` -> `é`) and international layouts (e.g. UK `⌥3` -> `#`) work normally.
        if primary.contains(.option) {
            if optionAsMeta {
                let base = event.charactersIgnoringModifiers
                guard !base.isEmpty,
                      !containsPrivateUseFunctionScalar(base),
                      let seq = TerminalKeyEncoder.hardwareCharacterSequence(
                          charactersIgnoringModifiers: base,
                          modifiers: .alternate
                      ) else {
                    return .passthrough
                }
                return .send(seq)
            }
            return .interpretTextInput
        }

        // Reject any remaining AppKit private-use function key scalar (0xF700...0xF8FF)
        // so it can never be emitted as a literal glyph.
        if containsPrivateUseFunctionScalar(event.charactersIgnoringModifiers)
            || containsPrivateUseFunctionScalar(event.characters) {
            return .passthrough
        }

        return .interpretTextInput
    }

    private static func resolveSpecialKey(_ event: MacTerminalKeyEvent) -> TerminalSpecialKey? {
        switch event.keyCode {
        case keyCodeEscape: return .escape
        case keyCodeTab: return event.modifiers.contains(.shift) ? .shiftTab : .tab
        case keyCodeReturn, keyCodeKeypadEnter: return .enter
        case keyCodeBackspace: return .backspace
        case keyCodeForwardDelete: return .delete
        case keyCodeHome: return .home
        case keyCodeEnd: return .end
        case keyCodePageUp: return .pageUp
        case keyCodePageDown: return .pageDown
        case keyCodeUpArrow: return .arrow(.up)
        case keyCodeDownArrow: return .arrow(.down)
        case keyCodeLeftArrow: return .arrow(.left)
        case keyCodeRightArrow: return .arrow(.right)
        default: break
        }
        if let scalar = event.charactersIgnoringModifiers.unicodeScalars.first {
            switch scalar.value {
            case 0xF700: return .arrow(.up)
            case 0xF701: return .arrow(.down)
            case 0xF702: return .arrow(.left)
            case 0xF703: return .arrow(.right)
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

    private static func resolveFunctionKeyNumber(_ event: MacTerminalKeyEvent) -> Int? {
        if let num = functionKeyNumbersByKeyCode[event.keyCode] {
            return num
        }
        if let scalar = event.charactersIgnoringModifiers.unicodeScalars.first,
           scalar.value >= 0xF704 && scalar.value <= 0xF70F {
            return Int(scalar.value - 0xF704) + 1
        }
        return nil
    }

    private static func encodeFunctionKey(_ number: Int, modifiers: TerminalKeyModifiers) -> String? {
        let mod = modifiers.xtermModifierParam
        switch number {
        case 1: return mod.map { "\u{1B}[1;\($0)P" } ?? "\u{1B}OP"
        case 2: return mod.map { "\u{1B}[1;\($0)Q" } ?? "\u{1B}OQ"
        case 3: return mod.map { "\u{1B}[1;\($0)R" } ?? "\u{1B}OR"
        case 4: return mod.map { "\u{1B}[1;\($0)S" } ?? "\u{1B}OS"
        case 5: return mod.map { "\u{1B}[15;\($0)~" } ?? "\u{1B}[15~"
        case 6: return mod.map { "\u{1B}[17;\($0)~" } ?? "\u{1B}[17~"
        case 7: return mod.map { "\u{1B}[18;\($0)~" } ?? "\u{1B}[18~"
        case 8: return mod.map { "\u{1B}[19;\($0)~" } ?? "\u{1B}[19~"
        case 9: return mod.map { "\u{1B}[20;\($0)~" } ?? "\u{1B}[20~"
        case 10: return mod.map { "\u{1B}[21;\($0)~" } ?? "\u{1B}[21~"
        case 11: return mod.map { "\u{1B}[23;\($0)~" } ?? "\u{1B}[23~"
        case 12: return mod.map { "\u{1B}[24;\($0)~" } ?? "\u{1B}[24~"
        default: return nil
        }
    }

    private static func containsPrivateUseFunctionScalar(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0xF700 && $0.value <= 0xF8FF }
    }
}

// MARK: - Grid Selection & Plain-Text Extraction

public struct MacTerminalGridPoint: Equatable, Hashable, Comparable, Sendable {
    public let absoluteRow: Int
    public let col: Int

    public init(absoluteRow: Int, col: Int) {
        self.absoluteRow = max(0, absoluteRow)
        self.col = max(0, col)
    }

    public static func < (lhs: MacTerminalGridPoint, rhs: MacTerminalGridPoint) -> Bool {
        if lhs.absoluteRow != rhs.absoluteRow {
            return lhs.absoluteRow < rhs.absoluteRow
        }
        return lhs.col < rhs.col
    }
}

/// Inclusive cell-range selection across `TerminalBufferEngine` absolute rows.
public struct MacTerminalSelection: Equatable, Hashable, Sendable {
    public var anchor: MacTerminalGridPoint
    public var head: MacTerminalGridPoint

    public init(anchor: MacTerminalGridPoint, head: MacTerminalGridPoint) {
        self.anchor = anchor
        self.head = head
    }

    public var normalized: (start: MacTerminalGridPoint, end: MacTerminalGridPoint) {
        anchor <= head ? (anchor, head) : (head, anchor)
    }

    public func contains(absoluteRow: Int, col: Int) -> Bool {
        let range = normalized
        if absoluteRow < range.start.absoluteRow || absoluteRow > range.end.absoluteRow {
            return false
        }
        if absoluteRow == range.start.absoluteRow && col < range.start.col {
            return false
        }
        if absoluteRow == range.end.absoluteRow && col > range.end.col {
            return false
        }
        return true
    }

    /// Shifts selection upward when `evictedDelta` scrollback lines are dropped at the 5,000-line cap.
    /// Returns `nil` when the entire selection has scrolled out of memory.
    public func adjustedForEvictedLines(_ evictedDelta: Int) -> MacTerminalSelection? {
        guard evictedDelta > 0 else { return self }
        let newAnchorRow = anchor.absoluteRow - evictedDelta
        let newHeadRow = head.absoluteRow - evictedDelta
        if newAnchorRow < 0 && newHeadRow < 0 {
            return nil
        }
        return MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: max(0, newAnchorRow), col: newAnchorRow < 0 ? 0 : anchor.col),
            head: MacTerminalGridPoint(absoluteRow: max(0, newHeadRow), col: newHeadRow < 0 ? 0 : head.col)
        )
    }

    /// Double-click word selection on `line` at `col`.
    public static func wordSelection(in line: TerminalLine, absoluteRow: Int, col: Int) -> MacTerminalSelection? {
        let cells = line.cells
        guard !cells.isEmpty else { return nil }
        var idx = max(0, min(col, cells.count - 1))
        if cells[idx].width == 0 && idx > 0 {
            idx -= 1
        }
        let targetIsWord = isWordCell(cells[idx])
        var start = idx
        while start > 0 {
            let prev = cells[start - 1]
            if prev.width == 0 {
                if start - 2 >= 0 && isWordCell(cells[start - 2]) == targetIsWord {
                    start -= 2
                    continue
                }
                break
            }
            if isWordCell(prev) != targetIsWord { break }
            start -= 1
        }
        var end = idx
        if cells[end].width == 2 && end + 1 < cells.count {
            end += 1
        }
        while end + 1 < cells.count {
            let next = cells[end + 1]
            if next.width == 0 {
                end += 1
                continue
            }
            if isWordCell(next) != targetIsWord { break }
            end += 1
            if next.width == 2 && end + 1 < cells.count {
                end += 1
            }
        }
        return MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: absoluteRow, col: start),
            head: MacTerminalGridPoint(absoluteRow: absoluteRow, col: end)
        )
    }

    /// Triple-click full-row selection on `line`.
    public static func lineSelection(in line: TerminalLine, absoluteRow: Int) -> MacTerminalSelection {
        let maxCol = max(0, line.cells.count - 1)
        return MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: absoluteRow, col: 0),
            head: MacTerminalGridPoint(absoluteRow: absoluteRow, col: maxCol)
        )
    }

    /// Extracts plain text across the inclusive selection, honoring soft-wrapped lines,
    /// wide CJK cells, hidden cells, and trailing blank trimming.
    public func extractText(from engine: TerminalBufferEngine) -> String {
        let total = engine.totalLineCount
        guard total > 0 else { return "" }
        let range = normalized
        let startRow = max(0, min(range.start.absoluteRow, total - 1))
        let endRow = max(startRow, min(range.end.absoluteRow, total - 1))

        var out = ""
        for row in startRow...endRow {
            guard let line = engine.line(atAbsoluteRow: row) else { continue }
            if row > startRow && !line.isWrapped {
                out.append("\n")
            }
            let cells = line.cells
            guard !cells.isEmpty else { continue }
            var cStart = (row == startRow) ? max(0, min(range.start.col, cells.count - 1)) : 0
            let cEndRaw = (row == endRow) ? max(cStart, min(range.end.col, cells.count - 1)) : (cells.count - 1)
            // If selection begins on the trailing spacer of a wide glyph, include its leading cell.
            if cStart > 0 && cells[cStart].width == 0 {
                cStart -= 1
            }
            var cEnd = cEndRaw
            let touchesLineEnd = (row < endRow) || (cEndRaw == cells.count - 1)
            if touchesLineEnd {
                while cEnd >= cStart {
                    let c = cells[cEnd]
                    if c.width == 0 || !c.isBlankSpace {
                        break
                    }
                    cEnd -= 1
                }
            }
            guard cStart <= cEnd else { continue }
            for col in cStart...cEnd {
                let cell = cells[col]
                if cell.width == 0 { continue }
                out.append(cell.attributes.isHidden ? " " : cell.displayString)
            }
        }
        return out
    }

    private static func isWordCell(_ cell: TerminalCell) -> Bool {
        if cell.isBlankSpace { return false }
        let text = cell.displayString
        guard let first = text.unicodeScalars.first else { return false }
        if CharacterSet.whitespacesAndNewlines.contains(first) { return false }
        if CharacterSet.alphanumerics.contains(first) { return true }
        switch first {
        case "_", "-", ".", "/", ":", "~", "@", "#", "%", "&", "=", "?", "+":
            return true
        default:
            return first.value >= 0x80 && !CharacterSet.punctuationCharacters.contains(first)
        }
    }
}

// MARK: - Column-Aware Clickable URL & Commit-Hash Hit Tester

public struct MacTerminalTokenMatch: Equatable, Hashable, Sendable {
    public let token: TerminalSelectableToken
    public let absoluteRow: Int
    public let startCol: Int
    public let endCol: Int

    public init(token: TerminalSelectableToken, absoluteRow: Int, startCol: Int, endCol: Int) {
        self.token = token
        self.absoluteRow = absoluteRow
        self.startCol = startCol
        self.endCol = endCol
    }

    public func contains(col: Int) -> Bool {
        col >= startCol && col <= endCol
    }
}

/// Maps `TerminalSelectableTokenDetector` URL and Git commit-hash matches onto exact
/// terminal grid columns (correctly accounting for wide CJK/emoji cells and trailing spacers).
public enum MacTerminalTokenHitTester {
    public static func tokens(in line: TerminalLine, absoluteRow: Int) -> [MacTerminalTokenMatch] {
        let cells = line.cells
        guard !cells.isEmpty else { return [] }

        var plain = ""
        plain.reserveCapacity(cells.count)
        // Maps each UTF-16 code unit offset in `plain` to the originating `(startCol, endCol)` on `line`.
        var utf16StartCol: [Int] = []
        var utf16EndCol: [Int] = []
        utf16StartCol.reserveCapacity(cells.count)
        utf16EndCol.reserveCapacity(cells.count)

        var lastNonBlank = cells.count - 1
        while lastNonBlank >= 0 {
            let c = cells[lastNonBlank]
            if c.width == 0 || !c.isBlankSpace { break }
            lastNonBlank -= 1
        }
        guard lastNonBlank >= 0 else { return [] }

        for col in 0...lastNonBlank {
            let cell = cells[col]
            if cell.width == 0 { continue }
            let piece = cell.attributes.isHidden ? " " : cell.displayString
            let cellEnd = min(cells.count - 1, col + max(1, Int(cell.width)) - 1)
            let unitCount = piece.utf16.count
            plain.append(piece)
            for _ in 0..<unitCount {
                utf16StartCol.append(col)
                utf16EndCol.append(cellEnd)
            }
        }

        let detected = TerminalSelectableTokenDetector.detect(in: plain, maxTokens: 16)
        guard !detected.isEmpty else { return [] }

        let nsPlain = plain as NSString
        let totalUnits = nsPlain.length
        var matches: [MacTerminalTokenMatch] = []

        for token in detected {
            let needle = token.value
            let needleLen = (needle as NSString).length
            guard needleLen > 0 else { continue }
            var searchStart = 0
            while searchStart < totalUnits {
                let found = nsPlain.range(
                    of: needle,
                    options: [],
                    range: NSRange(location: searchStart, length: totalUnits - searchStart)
                )
                guard found.location != NSNotFound else { break }
                let firstIdx = found.location
                let lastIdx = found.location + found.length - 1
                if firstIdx < utf16StartCol.count && lastIdx < utf16EndCol.count {
                    // For commit hashes, confirm word boundaries in the full line so substrings don't match.
                    let validBoundary: Bool
                    if token.kind == .commitHash {
                        validBoundary = isCommitHashBoundary(in: nsPlain, range: found)
                    } else {
                        validBoundary = true
                    }
                    if validBoundary {
                        matches.append(MacTerminalTokenMatch(
                            token: token,
                            absoluteRow: absoluteRow,
                            startCol: utf16StartCol[firstIdx],
                            endCol: utf16EndCol[lastIdx]
                        ))
                    }
                }
                searchStart = found.location + found.length
            }
        }

        matches.sort { $0.startCol < $1.startCol }
        return matches
    }

    public static func token(at col: Int, in line: TerminalLine, absoluteRow: Int) -> MacTerminalTokenMatch? {
        tokens(in: line, absoluteRow: absoluteRow).first { $0.contains(col: col) }
    }

    private static func isCommitHashBoundary(in text: NSString, range: NSRange) -> Bool {
        if range.location > 0 {
            let prev = text.character(at: range.location - 1)
            if isHashWordUnit(prev) { return false }
        }
        let after = range.location + range.length
        if after < text.length {
            let next = text.character(at: after)
            if isHashWordUnit(next) { return false }
        }
        return true
    }

    private static func isHashWordUnit(_ unit: unichar) -> Bool {
        guard let scalar = Unicode.Scalar(unit) else { return false }
        if CharacterSet.alphanumerics.contains(scalar) { return true }
        return scalar == "_" || scalar == "/" || scalar == "-"
    }
}
