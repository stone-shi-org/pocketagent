import Foundation

// MARK: - Terminal Color & Palette (Matches `apps/web/src/terminal/create-terminal.ts`)

/// RGB triple for CoreText/CoreGraphics terminal rendering without UIKit/AppKit dependency.
public struct TerminalRGB: Equatable, Hashable, Sendable {
    public let r: UInt8
    public let g: UInt8
    public let b: UInt8

    public init(r: UInt8, g: UInt8, b: UInt8) {
        self.r = r
        self.g = g
        self.b = b
    }

    public init(hex: UInt32) {
        self.r = UInt8((hex >> 16) & 0xFF)
        self.g = UInt8((hex >> 8) & 0xFF)
        self.b = UInt8(hex & 0xFF)
    }

    public var redUnit: Double { Double(r) / 255.0 }
    public var greenUnit: Double { Double(g) / 255.0 }
    public var blueUnit: Double { Double(b) / 255.0 }
}

/// Terminal foreground/background color supporting default, ANSI-16, xterm-256, and 24-bit truecolor.
public enum TerminalColor: Equatable, Hashable, Sendable {
    case defaultForeground
    case defaultBackground
    case ansi16(UInt8)
    case palette256(UInt8)
    case trueColor(r: UInt8, g: UInt8, b: UInt8)
}

/// Exact `#0b0e13` GitHub-Dark terminal palette shared with `apps/web/src/terminal/create-terminal.ts`.
public enum TerminalPalette {
    public static let defaultBackground = TerminalRGB(hex: 0x0B0E13)
    public static let defaultForeground = TerminalRGB(hex: 0xE6EDF3)
    public static let cursor = TerminalRGB(hex: 0x58A6FF)
    public static let selectionBackground = TerminalRGB(hex: 0x264F78)

    public static let ansi16Colors: [TerminalRGB] = [
        TerminalRGB(hex: 0x484F58), // 0 black
        TerminalRGB(hex: 0xFF7B72), // 1 red
        TerminalRGB(hex: 0x3FB950), // 2 green
        TerminalRGB(hex: 0xD29922), // 3 yellow
        TerminalRGB(hex: 0x58A6FF), // 4 blue
        TerminalRGB(hex: 0xBC8CFF), // 5 magenta
        TerminalRGB(hex: 0x39C5CF), // 6 cyan
        TerminalRGB(hex: 0xB1BAC4), // 7 white
        TerminalRGB(hex: 0x6E7681), // 8 brightBlack
        TerminalRGB(hex: 0xFFA198), // 9 brightRed
        TerminalRGB(hex: 0x56D364), // 10 brightGreen
        TerminalRGB(hex: 0xE3B341), // 11 brightYellow
        TerminalRGB(hex: 0x79C0FF), // 12 brightBlue
        TerminalRGB(hex: 0xD2A8FF), // 13 brightMagenta
        TerminalRGB(hex: 0x56D4DD), // 14 brightCyan
        TerminalRGB(hex: 0xF0F6FC), // 15 brightWhite
    ]

    private static let cubeLevels: [UInt8] = [0, 95, 135, 175, 215, 255]

    public static func resolve(_ color: TerminalColor, isBoldForeground: Bool = false) -> TerminalRGB {
        switch color {
        case .defaultForeground:
            return defaultForeground
        case .defaultBackground:
            return defaultBackground
        case .ansi16(let rawIndex):
            var index = Int(rawIndex & 0x0F)
            if isBoldForeground && index < 8 {
                index += 8
            }
            return ansi16Colors[index]
        case .palette256(let index):
            let idx = Int(index)
            if idx < 16 {
                var effective = idx
                if isBoldForeground && effective < 8 {
                    effective += 8
                }
                return ansi16Colors[effective]
            } else if idx < 232 {
                let offset = idx - 16
                let rIdx = offset / 36
                let gIdx = (offset % 36) / 6
                let bIdx = offset % 6
                return TerminalRGB(
                    r: cubeLevels[rIdx],
                    g: cubeLevels[gIdx],
                    b: cubeLevels[bIdx]
                )
            } else {
                let gray = UInt8(min(255, 8 + (idx - 232) * 10))
                return TerminalRGB(r: gray, g: gray, b: gray)
            }
        case .trueColor(let r, let g, let b):
            return TerminalRGB(r: r, g: g, b: b)
        }
    }
}

// MARK: - Terminal Cell & Line Models

public struct TerminalStyleFlags: OptionSet, Equatable, Hashable, Sendable {
    public let rawValue: UInt8

    public init(rawValue: UInt8) {
        self.rawValue = rawValue
    }

    public static let bold = TerminalStyleFlags(rawValue: 1 << 0)
    public static let dim = TerminalStyleFlags(rawValue: 1 << 1)
    public static let italic = TerminalStyleFlags(rawValue: 1 << 2)
    public static let underline = TerminalStyleFlags(rawValue: 1 << 3)
    public static let inverse = TerminalStyleFlags(rawValue: 1 << 4)
    public static let hidden = TerminalStyleFlags(rawValue: 1 << 5)
    public static let strikethrough = TerminalStyleFlags(rawValue: 1 << 6)
}

public struct TerminalCellAttributes: Equatable, Hashable, Sendable {
    public var foreground: TerminalColor
    public var background: TerminalColor
    public var flags: TerminalStyleFlags

    public static let `default` = TerminalCellAttributes(
        foreground: .defaultForeground,
        background: .defaultBackground,
        flags: []
    )

    public init(
        foreground: TerminalColor = .defaultForeground,
        background: TerminalColor = .defaultBackground,
        flags: TerminalStyleFlags = []
    ) {
        self.foreground = foreground
        self.background = background
        self.flags = flags
    }

    public var isBold: Bool { flags.contains(.bold) }
    public var isDim: Bool { flags.contains(.dim) }
    public var isItalic: Bool { flags.contains(.italic) }
    public var isUnderline: Bool { flags.contains(.underline) }
    public var isInverse: Bool { flags.contains(.inverse) }
    public var isHidden: Bool { flags.contains(.hidden) }
    public var isStrikethrough: Bool { flags.contains(.strikethrough) }

    /// Resolves effective foreground and background RGB values honoring SGR `inverse`.
    public func resolvedColors() -> (foreground: TerminalRGB, background: TerminalRGB, hasNonDefaultBackground: Bool) {
        let rawFg = TerminalPalette.resolve(foreground, isBoldForeground: isBold)
        let rawBg = TerminalPalette.resolve(background, isBoldForeground: false)
        if isInverse {
            return (foreground: rawBg, background: rawFg, hasNonDefaultBackground: true)
        }
        return (
            foreground: rawFg,
            background: rawBg,
            hasNonDefaultBackground: background != .defaultBackground
        )
    }
}

/// One cell in the terminal grid. Uses an unboxed `UInt32` Unicode scalar for 99.9% of
/// characters (zero heap allocation per cell) with an optional `extended` grapheme tail
/// for combining sequences and multi-scalar emoji.
public struct TerminalCell: Equatable, Sendable {
    public var scalar: UInt32
    public var extended: String?
    /// `1` = normal cell, `2` = wide leading cell (CJK/emoji), `0` = wide trailing continuation cell.
    public var width: UInt8
    public var attributes: TerminalCellAttributes

    public static let blank = TerminalCell(
        scalar: 0x20,
        extended: nil,
        width: 1,
        attributes: .default
    )

    public static func blank(attributes: TerminalCellAttributes) -> TerminalCell {
        TerminalCell(scalar: 0x20, extended: nil, width: 1, attributes: attributes)
    }

    public static func wideSpacer(attributes: TerminalCellAttributes) -> TerminalCell {
        TerminalCell(scalar: 0x20, extended: nil, width: 0, attributes: attributes)
    }

    public init(
        scalar: UInt32 = 0x20,
        extended: String? = nil,
        width: UInt8 = 1,
        attributes: TerminalCellAttributes = .default
    ) {
        self.scalar = scalar
        self.extended = extended
        self.width = width
        self.attributes = attributes
    }

    public var isBlankSpace: Bool {
        width == 1 && scalar == 0x20 && extended == nil
    }

    public var displayString: String {
        if width == 0 { return "" }
        if let extended { return extended }
        if let uni = Unicode.Scalar(scalar) {
            return String(uni)
        }
        return " "
    }
}

/// One logical row of terminal cells (either inside the active grid or evicted to scrollback).
public struct TerminalLine: Equatable, Sendable {
    public var cells: [TerminalCell]
    /// True when this row soft-wrapped from the preceding row (so selection copy joins without `\n`).
    public var isWrapped: Bool

    public init(cols: Int, fill: TerminalCell = .blank, isWrapped: Bool = false) {
        self.cells = Array(repeating: fill, count: max(1, cols))
        self.isWrapped = isWrapped
    }

    public init(cells: [TerminalCell], isWrapped: Bool = false) {
        self.cells = cells
        self.isWrapped = isWrapped
    }

    /// Plain text with trailing default spaces trimmed.
    public var plainText: String {
        var lastNonBlank = cells.count - 1
        while lastNonBlank >= 0 {
            let cell = cells[lastNonBlank]
            if cell.width == 0 || !cell.isBlankSpace {
                break
            }
            lastNonBlank -= 1
        }
        guard lastNonBlank >= 0 else { return "" }
        var out = ""
        out.reserveCapacity(lastNonBlank + 1)
        for col in 0...lastNonBlank {
            let cell = cells[col]
            if cell.width == 0 { continue }
            out.append(cell.displayString)
        }
        return out
    }
}

// MARK: - O(1) Bounded Ring-Buffer Scrollback (Strictly Memory-Only)

/// Bounded circular buffer of scrollback lines (default 5,000 lines).
/// Strictly memory-only — never written to disk, `UserDefaults`, App Group, or logs.
/// Eviction is strictly O(1) so fast streaming terminals maintain 120 Hz frame times.
public struct TerminalScrollbackBuffer: Equatable, Sendable {
    public static let defaultMaxLines = 5_000

    public let maxLines: Int
    private var ring: [TerminalLine?]
    private var head: Int = 0
    public private(set) var count: Int = 0
    public private(set) var totalEvictedLines: Int = 0

    public init(maxLines: Int = TerminalScrollbackBuffer.defaultMaxLines) {
        let clamped = max(0, maxLines)
        self.maxLines = clamped
        self.ring = []
    }

    public var isEmpty: Bool { count == 0 }

    public mutating func append(_ line: TerminalLine) {
        guard maxLines > 0 else {
            totalEvictedLines += 1
            return
        }
        if ring.count < maxLines {
            ring.append(line)
            count = ring.count
        } else {
            ring[head] = line
            head = (head + 1) % maxLines
            totalEvictedLines += 1
        }
    }

    public func line(at index: Int) -> TerminalLine? {
        guard index >= 0, index < count, !ring.isEmpty else { return nil }
        let slot = (head + index) % ring.count
        return ring[slot]
    }

    public mutating func popLast() -> TerminalLine? {
        guard count > 0, !ring.isEmpty else { return nil }
        let tailIndex = (head + count - 1) % ring.count
        let item = ring[tailIndex]
        ring[tailIndex] = nil
        count -= 1
        if count == 0 {
            head = 0
            ring.removeAll(keepingCapacity: true)
        }
        return item
    }

    /// Immediately frees all scrollback storage in memory (called on App Lock, logout,
    /// server switch, dismiss, and `CSI 3 J`).
    public mutating func wipe() {
        ring.removeAll(keepingCapacity: false)
        head = 0
        count = 0
        totalEvictedLines = 0
    }
}

// MARK: - Grid Metrics & Resize Calculation

public struct TerminalGridSize: Equatable, Hashable, Sendable {
    public let cols: Int
    public let rows: Int

    public init(cols: Int, rows: Int) {
        self.cols = max(TerminalGridCalculator.minCols, min(TerminalGridCalculator.maxCols, cols))
        self.rows = max(TerminalGridCalculator.minRows, min(TerminalGridCalculator.maxRows, rows))
    }
}

/// Pure `cols x rows` resize calculation matching `packages/protocol/src/limits.ts`.
public enum TerminalGridCalculator {
    public static let minCols = 2
    public static let maxCols = 1_000
    public static let minRows = 2
    public static let maxRows = 500

    public static func calculate(
        viewportWidth: Double,
        viewportHeight: Double,
        cellWidth: Double,
        cellHeight: Double,
        horizontalInset: Double = 8.0,
        verticalInset: Double = 6.0
    ) -> TerminalGridSize? {
        guard viewportWidth.isFinite, viewportHeight.isFinite,
              cellWidth.isFinite, cellHeight.isFinite,
              cellWidth > 0.5, cellHeight > 0.5 else {
            return nil
        }
        let usableWidth = viewportWidth - horizontalInset * 2.0
        let usableHeight = viewportHeight - verticalInset * 2.0
        guard usableWidth > 0, usableHeight > 0 else {
            return nil
        }
        let rawCols = Int(floor(usableWidth / cellWidth))
        let rawRows = Int(floor(usableHeight / cellHeight))
        return TerminalGridSize(cols: rawCols, rows: rawRows)
    }
}

// MARK: - OSC 52 Clipboard Parser (Zero Logging, Refuses Read Queries)

/// Pure OSC 52 decoder mirroring `apps/web/src/terminal/osc52.ts`.
///
/// Security invariants:
/// - Refuses clipboard read requests (`?`), returning `nil` so remote shells can
///   never exfiltrate local clipboard contents.
/// - Bounds decoded size to prevent unbounded memory pressure.
/// - Never logs, prints, or persists clipboard contents.
public enum TerminalOSC52Parser {
    public static let maxBase64PayloadBytes = 192 * 1024
    public static let maxDecodedUTF8Bytes = 128 * 1024

    public static func decodePayload(_ payloadAfter52Semicolon: String) -> String? {
        guard let separator = payloadAfter52Semicolon.firstIndex(of: ";") else {
            return nil
        }
        let rawData = String(payloadAfter52Semicolon[payloadAfter52Semicolon.index(after: separator)...])
        let trimmed = rawData.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != "?" else {
            return nil
        }
        guard trimmed.utf8.count <= maxBase64PayloadBytes else {
            return nil
        }
        guard let decoded = Data(base64Encoded: trimmed, options: [.ignoreUnknownCharacters]),
              !decoded.isEmpty,
              decoded.count <= maxDecodedUTF8Bytes else {
            return nil
        }
        guard let text = String(data: decoded, encoding: .utf8), !text.isEmpty else {
            return nil
        }
        return text
    }
}

// MARK: - Terminal Key & Paste Encoders

public enum TerminalArrowDirection: Equatable, Hashable, Sendable {
    case up
    case down
    case right
    case left
}

public enum TerminalSpecialKey: Equatable, Hashable, Sendable {
    case escape
    case tab
    case shiftTab
    case enter
    case backspace
    case delete
    case home
    case end
    case pageUp
    case pageDown
    case arrow(TerminalArrowDirection)
}

public struct TerminalKeyModifiers: OptionSet, Equatable, Hashable, Sendable {
    public let rawValue: Int

    public init(rawValue: Int) {
        self.rawValue = rawValue
    }

    public static let shift = TerminalKeyModifiers(rawValue: 1 << 0)
    public static let alternate = TerminalKeyModifiers(rawValue: 1 << 1)
    public static let control = TerminalKeyModifiers(rawValue: 1 << 2)

    /// Standard xterm CSI modifier parameter (`1 + shift(1) + alt(2) + ctrl(4)`),
    /// or `nil` when no modifiers are active.
    public var xtermModifierParam: Int? {
        let bits = (contains(.shift) ? 1 : 0)
            + (contains(.alternate) ? 2 : 0)
            + (contains(.control) ? 4 : 0)
        return bits > 0 ? (1 + bits) : nil
    }
}

/// Encodes hardware/soft keyboard presses and clipboard pastes into exact VT100/xterm bytes.
public enum TerminalKeyEncoder {
    public static let bracketedPasteStart = "\u{1B}[200~"
    public static let bracketedPasteEnd = "\u{1B}[201~"

    /// Matches `ctrlSequence()` in `apps/web/src/components/MobileKeyBar.tsx`.
    public static func ctrlSequence(for key: String) -> String? {
        guard key.unicodeScalars.count == 1,
              let scalar = key.unicodeScalars.first else {
            return nil
        }
        let lowerVal: UInt32
        if scalar.value >= 0x41 && scalar.value <= 0x5A {
            lowerVal = scalar.value + 32
        } else {
            lowerVal = scalar.value
        }
        if lowerVal >= 0x61 && lowerVal <= 0x7A {
            // a..z -> 0x01..0x1A
            return String(Unicode.Scalar(lowerVal - 96)!)
        }
        switch scalar.value {
        case 0x5B: return "\u{1B}" // Ctrl+[
        case 0x5C: return "\u{1C}" // Ctrl+\
        case 0x5D: return "\u{1D}" // Ctrl+]
        case 0x5E: return "\u{1E}" // Ctrl+^
        case 0x5F: return "\u{1F}" // Ctrl+_
        case 0x20, 0x40: return "\u{00}" // Ctrl+Space / Ctrl+@
        default: return nil
        }
    }

    public static func metaSequence(for key: String) -> String {
        "\u{1B}" + key
    }

    public static func arrowSequence(
        _ direction: TerminalArrowDirection,
        applicationCursorMode: Bool
    ) -> String {
        let prefix = applicationCursorMode ? "\u{1B}O" : "\u{1B}["
        switch direction {
        case .up: return "\(prefix)A"
        case .down: return "\(prefix)B"
        case .right: return "\(prefix)C"
        case .left: return "\(prefix)D"
        }
    }

    public static func specialKeySequence(
        _ key: TerminalSpecialKey,
        modifiers: TerminalKeyModifiers = [],
        applicationCursorMode: Bool = false
    ) -> String {
        let xtermMod = modifiers.xtermModifierParam
        switch key {
        case .escape:
            return modifiers.contains(.alternate) ? "\u{1B}\u{1B}" : "\u{1B}"
        case .tab:
            if modifiers.contains(.shift) {
                return modifiers.contains(.alternate) ? "\u{1B}\u{1B}[Z" : "\u{1B}[Z"
            }
            return modifiers.contains(.alternate) ? "\u{1B}\t" : "\t"
        case .shiftTab:
            return modifiers.contains(.alternate) ? "\u{1B}\u{1B}[Z" : "\u{1B}[Z"
        case .enter:
            return modifiers.contains(.alternate) ? "\u{1B}\r" : "\r"
        case .backspace:
            if modifiers.contains(.alternate) {
                return "\u{1B}\u{7F}"
            }
            if modifiers.contains(.control) {
                return "\u{08}"
            }
            return "\u{7F}"
        case .delete:
            if let xtermMod { return "\u{1B}[3;\(xtermMod)~" }
            return "\u{1B}[3~"
        case .home:
            if let xtermMod { return "\u{1B}[1;\(xtermMod)H" }
            return applicationCursorMode ? "\u{1B}OH" : "\u{1B}[H"
        case .end:
            if let xtermMod { return "\u{1B}[1;\(xtermMod)F" }
            return applicationCursorMode ? "\u{1B}OF" : "\u{1B}[F"
        case .pageUp:
            if let xtermMod { return "\u{1B}[5;\(xtermMod)~" }
            return "\u{1B}[5~"
        case .pageDown:
            if let xtermMod { return "\u{1B}[6;\(xtermMod)~" }
            return "\u{1B}[6~"
        case .arrow(let dir):
            if let xtermMod {
                let finalChar: String
                switch dir {
                case .up: finalChar = "A"
                case .down: finalChar = "B"
                case .right: finalChar = "C"
                case .left: finalChar = "D"
                }
                return "\u{1B}[1;\(xtermMod)\(finalChar)"
            }
            return arrowSequence(dir, applicationCursorMode: applicationCursorMode)
        }
    }

    /// Encodes a hardware keyboard character chord (`Ctrl` and/or `Alt/Option`) while
    /// strictly rejecting UIKit symbolic key names (e.g. `"UIKeyInputLeftArrow"`) so
    /// special keys are never emitted as literal text.
    public static func hardwareCharacterSequence(
        charactersIgnoringModifiers: String,
        modifiers: TerminalKeyModifiers
    ) -> String? {
        guard !charactersIgnoringModifiers.isEmpty,
              !charactersIgnoringModifiers.hasPrefix("UIKeyInput") else {
            return nil
        }
        if modifiers.contains(.control) {
            guard let ctrl = ctrlSequence(for: charactersIgnoringModifiers) else {
                return nil
            }
            return modifiers.contains(.alternate) ? metaSequence(for: ctrl) : ctrl
        }
        if modifiers.contains(.alternate) {
            // Require a single visible character so non-character key names never leak.
            guard charactersIgnoringModifiers.count == 1 else {
                return nil
            }
            return metaSequence(for: charactersIgnoringModifiers)
        }
        return nil
    }

    /// Formats pasted text for a PTY, normalizing newlines to `\r` and applying
    /// bracketed paste (`\x1b[200~ ... \x1b[201~`) with embedded end-marker stripping
    /// whenever `?2004h` is active.
    public static func formatPasteText(_ raw: String, bracketedPasteEnabled: Bool) -> String {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
        guard bracketedPasteEnabled else {
            return normalized
        }
        // Strip any embedded bracketed-paste end sequence to prevent breakout injection.
        let safeBody = normalized.replacingOccurrences(of: bracketedPasteEnd, with: "")
        return "\(bracketedPasteStart)\(safeBody)\(bracketedPasteEnd)"
    }

    /// Formats a diff/code-reader "Ask Agent" prompt reference for safe non-executing
    /// insertion into a PTY terminal (strips CR/LF and control sequences so it NEVER
    /// auto-submits or executes a shell command).
    public static func formatNonExecutingPromptReference(
        _ raw: String,
        bracketedPasteEnabled: Bool
    ) -> String? {
        var scalars = String.UnicodeScalarView()
        var lastWasSpace = false
        for scalar in raw.unicodeScalars {
            if scalar == "\r" || scalar == "\n" || scalar == "\t" {
                if !lastWasSpace {
                    scalars.append(" ")
                    lastWasSpace = true
                }
                continue
            }
            if scalar.value < 0x20 || scalar.value == 0x7F {
                continue
            }
            scalars.append(scalar)
            lastWasSpace = (scalar == " ")
        }
        let cleaned = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        if bracketedPasteEnabled {
            let safe = cleaned.replacingOccurrences(of: bracketedPasteEnd, with: "")
            return "\(bracketedPasteStart)\(safe)\(bracketedPasteEnd)"
        }
        return cleaned
    }
}

// MARK: - Selectable URL & Commit Hash Detector (Touch Selection Mode)

public enum TerminalSelectableTokenKind: String, Equatable, Hashable, Sendable {
    case url
    case commitHash
}

public struct TerminalSelectableToken: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(kind.rawValue):\(value)" }
    public let kind: TerminalSelectableTokenKind
    public let value: String

    public init(kind: TerminalSelectableTokenKind, value: String) {
        self.kind = kind
        self.value = value
    }
}

public enum TerminalSelectableTokenDetector {
    private static let urlRegex = try? NSRegularExpression(
        pattern: #"https?://[^\s<>\"'`\)\]\}]+"#,
        options: []
    )
    private static let hashRegex = try? NSRegularExpression(
        pattern: #"(?<![A-Za-z0-9_/-])[0-9a-f]{7,40}(?![A-Za-z0-9_/-])"#,
        options: []
    )

    public static func detect(in text: String, maxTokens: Int = 16) -> [TerminalSelectableToken] {
        guard !text.isEmpty, maxTokens > 0 else { return [] }
        let nsText = text as NSString
        let fullRange = NSRange(location: 0, length: nsText.length)
        var results: [TerminalSelectableToken] = []
        var seen: Set<String> = []

        if let urlRegex {
            for match in urlRegex.matches(in: text, options: [], range: fullRange) {
                if results.count >= maxTokens { break }
                var candidate = nsText.substring(with: match.range)
                while let last = candidate.last, ".,;:!?".contains(last) {
                    candidate.removeLast()
                }
                guard let parsed = URL(string: candidate),
                      let scheme = parsed.scheme?.lowercased(),
                      (scheme == "http" || scheme == "https"),
                      parsed.host != nil else {
                    continue
                }
                let token = TerminalSelectableToken(kind: .url, value: candidate)
                if seen.insert(token.id).inserted {
                    results.append(token)
                }
            }
        }

        if let hashRegex {
            for match in hashRegex.matches(in: text, options: [], range: fullRange) {
                if results.count >= maxTokens { break }
                let candidate = nsText.substring(with: match.range)
                // Require at least one hex letter a-f OR full 40-char SHA so plain decimal numbers
                // (ports, timestamps, line counts) are not misclassified as Git commits.
                let hasHexLetter = candidate.unicodeScalars.contains { $0.value >= 0x61 && $0.value <= 0x66 }
                guard hasHexLetter || candidate.count == 40 else { continue }
                let token = TerminalSelectableToken(kind: .commitHash, value: candidate)
                if seen.insert(token.id).inserted {
                    results.append(token)
                }
            }
        }

        return results
    }
}

// MARK: - ANSI / VT100 / xterm-256 / Truecolor Screen Buffer Engine

public struct TerminalSavedCursor: Equatable, Sendable {
    public var row: Int = 0
    public var col: Int = 0
    public var attributes: TerminalCellAttributes = .default
    public var originMode: Bool = false
    public var autoWrap: Bool = true
    public var useDECSpecialG0: Bool = false
    public var useDECSpecialG1: Bool = false
    public var activeCharsetG1: Bool = false
}

/// Output side-effects emitted by `TerminalBufferEngine.feed(...)`.
public struct TerminalFeedEvents: Equatable, Sendable {
    /// Decoded OSC 52 clipboard writes (never logged; caller writes to pasteboard only if unlocked).
    public var osc52ClipboardWrites: [String] = []
    /// Updated OSC 0/2 window title if changed during this feed.
    public var windowTitle: String?
    /// Terminal bell count observed (`BEL` 0x07).
    public var bellCount: Int = 0
    /// Optional live DSR cursor position reply (`CSI row ; col R`) — strictly empty during replay.
    public var replies: [String] = []

    public init() {}
}

/// Pure-Swift, Foundation-only VT100 / xterm-256color / 24-bit truecolor terminal emulator
/// with alternate screen buffer (`vim`/`tmux`/`htop`), DEC scroll regions, bracketed paste,
/// OSC 52 clipboard notifications, and bounded O(1) strictly memory-only scrollback (PA-394).
public final class TerminalBufferEngine {
    public static let defaultCols = 80
    public static let defaultRows = 24
    public static let maxOSCBufferScalars = 256 * 1024
    public static let maxCSIParamScalars = 512
    public static let maxCSIParamValue = 65_535

    public private(set) var cols: Int
    public private(set) var rows: Int
    public private(set) var primaryGrid: [TerminalLine]
    public private(set) var alternateGrid: [TerminalLine]
    public private(set) var scrollback: TerminalScrollbackBuffer
    public private(set) var isAlternateScreenActive: Bool = false

    public private(set) var cursorRow: Int = 0
    public private(set) var cursorCol: Int = 0
    public private(set) var pendingWrap: Bool = false
    public private(set) var cursorVisible: Bool = true
    public private(set) var currentAttributes: TerminalCellAttributes = .default

    public private(set) var scrollTop: Int = 0
    public private(set) var scrollBottom: Int

    public private(set) var originMode: Bool = false
    public private(set) var autoWrap: Bool = true
    public private(set) var insertMode: Bool = false
    public private(set) var applicationCursorMode: Bool = false
    public private(set) var applicationKeypadMode: Bool = false
    public private(set) var bracketedPasteMode: Bool = false
    public private(set) var windowTitle: String = ""

    /// Monotonic revision incremented on any visual mutation for 120 Hz dirty-flag rendering.
    public private(set) var revision: UInt64 = 0

    private var primarySavedCursor = TerminalSavedCursor()
    private var alternateSavedCursor = TerminalSavedCursor()
    private var primaryReturnCursor = TerminalSavedCursor()

    private var tabStops: Set<Int> = []
    private var useDECSpecialG0: Bool = false
    private var useDECSpecialG1: Bool = false
    private var activeCharsetG1: Bool = false

    private enum ParserState: Equatable {
        case ground
        case escape
        case escapeCharset(g1: Bool)
        case csi
        case osc
        case oscEscape
        case stringSkip // DCS / APC / PM until ST
        case stringSkipEscape
    }

    private var parserState: ParserState = .ground
    private var csiBuffer: String = ""
    private var csiScalarCount: Int = 0
    private var oscBuffer: String = ""
    private var oscScalarCount: Int = 0

    public init(
        cols: Int = TerminalBufferEngine.defaultCols,
        rows: Int = TerminalBufferEngine.defaultRows,
        maxScrollbackLines: Int = TerminalScrollbackBuffer.defaultMaxLines
    ) {
        let clampedCols = max(TerminalGridCalculator.minCols, min(TerminalGridCalculator.maxCols, cols))
        let clampedRows = max(TerminalGridCalculator.minRows, min(TerminalGridCalculator.maxRows, rows))
        self.cols = clampedCols
        self.rows = clampedRows
        self.scrollBottom = clampedRows - 1
        self.primaryGrid = (0..<clampedRows).map { _ in TerminalLine(cols: clampedCols) }
        self.alternateGrid = (0..<clampedRows).map { _ in TerminalLine(cols: clampedCols) }
        self.scrollback = TerminalScrollbackBuffer(maxLines: maxScrollbackLines)
        resetTabStops()
    }

    // MARK: - Grid Accessors

    /// Currently active visible rows (`primaryGrid` or `alternateGrid`).
    public var activeGrid: [TerminalLine] {
        isAlternateScreenActive ? alternateGrid : primaryGrid
    }

    /// Total scrollable line count (scrollback + visible rows on primary; visible rows only on alt).
    public var totalLineCount: Int {
        isAlternateScreenActive ? rows : (scrollback.count + rows)
    }

    /// Number of scrollback lines currently accessible above row 0 of the active screen.
    public var activeScrollbackCount: Int {
        isAlternateScreenActive ? 0 : scrollback.count
    }

    /// Returns the line at `absoluteRow` in `0..<totalLineCount`.
    public func line(atAbsoluteRow absoluteRow: Int) -> TerminalLine? {
        if isAlternateScreenActive {
            guard absoluteRow >= 0, absoluteRow < alternateGrid.count else { return nil }
            return alternateGrid[absoluteRow]
        }
        let sbCount = scrollback.count
        if absoluteRow < sbCount {
            return scrollback.line(at: absoluteRow)
        }
        let screenRow = absoluteRow - sbCount
        guard screenRow >= 0, screenRow < primaryGrid.count else { return nil }
        return primaryGrid[screenRow]
    }

    /// Visible screen plain text (joined with `\n`).
    public var visiblePlainText: String {
        activeGrid.map(\.plainText).joined(separator: "\n")
    }

    /// Extracts plain text across an inclusive range of absolute rows, honoring soft-wrapped lines.
    public func extractPlainText(
        fromAbsoluteRow startRow: Int = 0,
        toAbsoluteRow endRow: Int? = nil,
        maxChars: Int = 256 * 1024
    ) -> String {
        let total = totalLineCount
        guard total > 0 else { return "" }
        let clampedStart = max(0, min(startRow, total - 1))
        let clampedEnd = max(clampedStart, min(endRow ?? (total - 1), total - 1))

        var out = ""
        for idx in clampedStart...clampedEnd {
            guard let line = line(atAbsoluteRow: idx) else { continue }
            if idx > clampedStart && !line.isWrapped {
                out.append("\n")
            }
            out.append(line.plainText)
            if out.count >= maxChars {
                return String(out.suffix(maxChars))
            }
        }
        return out
    }

    /// Exports the recent tail of scrollback + visible screen for On-Device Summary or selection.
    public func exportRecentPlainText(maxLines: Int = 500, maxChars: Int = 128 * 1024) -> String {
        let total = totalLineCount
        guard total > 0 else { return "" }
        let start = Self.clampedSub(total, max(1, maxLines), lowerBound: 0)
        return extractPlainText(fromAbsoluteRow: start, toAbsoluteRow: total - 1, maxChars: maxChars)
    }

    // MARK: - Feed Stream

    /// Feeds raw UTF-8 terminal output into the state machine incrementally.
    /// Set `isReplay = true` while applying `attached` replay chunks so stale DSR queries
    /// in historical scrollback never emit synthetic replies into the live PTY.
    @discardableResult
    public func feed(_ text: String, isReplay: Bool = false) -> TerminalFeedEvents {
        var events = TerminalFeedEvents()
        guard !text.isEmpty else { return events }

        for scalar in text.unicodeScalars {
            processScalar(scalar, isReplay: isReplay, events: &events)
        }
        revision &+= 1
        return events
    }

    // MARK: - Resize, Reset & Wipe

    /// Resizes both primary and alternate grids to `newCols x newRows`, clamping cursor
    /// and scroll regions cleanly while preserving visible lines around the cursor.
    public func resize(cols newCols: Int, rows newRows: Int) {
        let clampedCols = max(TerminalGridCalculator.minCols, min(TerminalGridCalculator.maxCols, newCols))
        let clampedRows = max(TerminalGridCalculator.minRows, min(TerminalGridCalculator.maxRows, newRows))
        guard clampedCols != cols || clampedRows != rows else { return }

        let oldRows = rows
        let oldCursorRow = cursorRow

        // Resize primary grid.
        var resizedPrimary = primaryGrid.map { resizeLine($0, toCols: clampedCols) }
        if clampedRows < oldRows {
            // Preserve the active cursor row on screen by pushing excess top rows to scrollback.
            let linesToTrim = oldRows - clampedRows
            let pushFromTop = min(linesToTrim, max(0, oldCursorRow - clampedRows + 1))
            if pushFromTop > 0 {
                for i in 0..<pushFromTop {
                    scrollback.append(resizedPrimary[i])
                }
                resizedPrimary.removeFirst(pushFromTop)
                if !isAlternateScreenActive {
                    cursorRow = max(0, cursorRow - pushFromTop)
                }
            }
            if resizedPrimary.count > clampedRows {
                resizedPrimary.removeLast(resizedPrimary.count - clampedRows)
            }
        } else if clampedRows > oldRows {
            let needed = clampedRows - oldRows
            // Pull back recent scrollback lines only when shrinking/growing would otherwise leave blank bottom space?
            // Keeping scrollback intact and appending blank bottom rows matches xterm/VT100 standard behavior cleanly.
            for _ in 0..<needed {
                resizedPrimary.append(TerminalLine(cols: clampedCols))
            }
        }
        primaryGrid = resizedPrimary

        // Resize alternate grid without touching scrollback.
        var resizedAlt = alternateGrid.map { resizeLine($0, toCols: clampedCols) }
        if resizedAlt.count > clampedRows {
            resizedAlt.removeLast(resizedAlt.count - clampedRows)
        } else if resizedAlt.count < clampedRows {
            for _ in 0..<(clampedRows - resizedAlt.count) {
                resizedAlt.append(TerminalLine(cols: clampedCols))
            }
        }
        alternateGrid = resizedAlt

        cols = clampedCols
        rows = clampedRows
        scrollTop = 0
        scrollBottom = clampedRows - 1
        cursorRow = max(0, min(clampedRows - 1, cursorRow))
        cursorCol = max(0, min(clampedCols - 1, cursorCol))
        pendingWrap = false
        resetTabStops()
        revision &+= 1
    }

    /// Clears scrollback and the currently visible rows (e.g. `Cmd+K`) while preserving all
    /// active terminal modes (alternate screen, bracketed paste, application cursor/keypad,
    /// origin/wrap/insert modes, scroll regions, attributes, charsets, and window title).
    public func clearScrollbackAndVisibleScreen() {
        scrollback.wipe()
        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        if isAlternateScreenActive {
            alternateGrid = (0..<rows).map { _ in TerminalLine(cols: cols, fill: blankCell) }
        } else {
            primaryGrid = (0..<rows).map { _ in TerminalLine(cols: cols, fill: blankCell) }
        }
        cursorRow = originMode ? scrollTop : 0
        cursorCol = 0
        pendingWrap = false
        revision &+= 1
    }

    /// Resets terminal emulator state (e.g. on truncated replay or `ESC c` RIS).
    public func reset(clearScrollback: Bool = true) {
        if clearScrollback {
            scrollback.wipe()
        }
        primaryGrid = (0..<rows).map { _ in TerminalLine(cols: cols) }
        alternateGrid = (0..<rows).map { _ in TerminalLine(cols: cols) }
        isAlternateScreenActive = false
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        cursorVisible = true
        currentAttributes = .default
        scrollTop = 0
        scrollBottom = rows - 1
        originMode = false
        autoWrap = true
        insertMode = false
        applicationCursorMode = false
        applicationKeypadMode = false
        bracketedPasteMode = false
        useDECSpecialG0 = false
        useDECSpecialG1 = false
        activeCharsetG1 = false
        primarySavedCursor = TerminalSavedCursor()
        alternateSavedCursor = TerminalSavedCursor()
        primaryReturnCursor = TerminalSavedCursor()
        parserState = .ground
        clearCSIBuffer(keepingCapacity: false)
        clearOSCBuffer(keepingCapacity: false)
        windowTitle = ""
        resetTabStops()
        revision &+= 1
    }

    /// Immediately wipes every terminal cell, alternate grid, scrollback line, parser buffer,
    /// and window title from memory (called on dismiss, App Lock, logout, or server switch).
    public func wipe() {
        scrollback.wipe()
        primaryGrid = (0..<rows).map { _ in TerminalLine(cols: cols) }
        alternateGrid = (0..<rows).map { _ in TerminalLine(cols: cols) }
        isAlternateScreenActive = false
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        cursorVisible = true
        currentAttributes = .default
        scrollTop = 0
        scrollBottom = rows - 1
        originMode = false
        autoWrap = true
        insertMode = false
        applicationCursorMode = false
        applicationKeypadMode = false
        bracketedPasteMode = false
        useDECSpecialG0 = false
        useDECSpecialG1 = false
        activeCharsetG1 = false
        primarySavedCursor = TerminalSavedCursor()
        alternateSavedCursor = TerminalSavedCursor()
        primaryReturnCursor = TerminalSavedCursor()
        parserState = .ground
        clearCSIBuffer(keepingCapacity: false)
        clearOSCBuffer(keepingCapacity: false)
        windowTitle = ""
        resetTabStops()
        revision &+= 1
    }

    private func clearCSIBuffer(keepingCapacity: Bool) {
        csiBuffer.removeAll(keepingCapacity: keepingCapacity)
        csiScalarCount = 0
    }

    private func clearOSCBuffer(keepingCapacity: Bool) {
        oscBuffer.removeAll(keepingCapacity: keepingCapacity)
        oscScalarCount = 0
    }

    // MARK: - Parser State Machine

    private func processScalar(
        _ scalar: Unicode.Scalar,
        isReplay: Bool,
        events: inout TerminalFeedEvents
    ) {
        let val = scalar.value

        switch parserState {
        case .ground:
            switch val {
            case 0x1B: // ESC
                parserState = .escape
            case 0x07: // BEL
                events.bellCount += 1
            case 0x08: // BS
                pendingWrap = false
                if cursorCol > 0 {
                    cursorCol -= 1
                }
            case 0x09: // HT
                advanceTab()
            case 0x0A, 0x0B, 0x0C: // LF / VT / FF
                lineFeed()
            case 0x0D: // CR
                pendingWrap = false
                cursorCol = 0
            case 0x0E: // SO (Shift Out -> G1)
                activeCharsetG1 = true
            case 0x0F: // SI (Shift In -> G0)
                activeCharsetG1 = false
            case 0x00...0x06, 0x10...0x1A, 0x1C...0x1F, 0x7F:
                // Ignore other C0 controls & DEL.
                break
            case 0x9B: // 8-bit CSI
                clearCSIBuffer(keepingCapacity: true)
                parserState = .csi
            case 0x9D: // 8-bit OSC
                clearOSCBuffer(keepingCapacity: true)
                parserState = .osc
            default:
                writePrintableScalar(scalar)
            }

        case .escape:
            switch val {
            case 0x5B: // '[' -> CSI
                clearCSIBuffer(keepingCapacity: true)
                parserState = .csi
            case 0x5D: // ']' -> OSC
                clearOSCBuffer(keepingCapacity: true)
                parserState = .osc
            case 0x50, 0x5E, 0x5F: // 'P' DCS, '^' PM, '_' APC
                parserState = .stringSkip
            case 0x28: // '(' -> Designate G0
                parserState = .escapeCharset(g1: false)
            case 0x29: // ')' -> Designate G1
                parserState = .escapeCharset(g1: true)
            case 0x37: // '7' -> DECSC
                saveCursor()
                parserState = .ground
            case 0x38: // '8' -> DECRC
                restoreCursor()
                parserState = .ground
            case 0x44: // 'D' -> IND
                lineFeed()
                parserState = .ground
            case 0x45: // 'E' -> NEL
                pendingWrap = false
                cursorCol = 0
                lineFeed()
                parserState = .ground
            case 0x48: // 'H' -> HTS
                tabStops.insert(cursorCol)
                parserState = .ground
            case 0x4D: // 'M' -> RI (Reverse Index)
                reverseIndex()
                parserState = .ground
            case 0x63: // 'c' -> RIS (Full Reset)
                reset(clearScrollback: true)
                parserState = .ground
            case 0x3D: // '=' -> Application Keypad
                applicationKeypadMode = true
                parserState = .ground
            case 0x3E: // '>' -> Normal Keypad
                applicationKeypadMode = false
                parserState = .ground
            case 0x5C: // '\' -> ST
                parserState = .ground
            case 0x1B:
                parserState = .escape
            default:
                parserState = .ground
            }

        case .escapeCharset(let g1):
            let isSpecial = (val == 0x30) // '0' DEC Special Graphics
            if g1 {
                useDECSpecialG1 = isSpecial
            } else {
                useDECSpecialG0 = isSpecial
            }
            parserState = .ground

        case .csi:
            if val == 0x1B {
                parserState = .escape
                return
            }
            if val == 0x18 || val == 0x1A { // CAN / SUB cancels CSI
                parserState = .ground
                return
            }
            // C0 controls embedded inside CSI (e.g. BEL/BS/CR/LF) execute immediately per VT100.
            if val < 0x20 {
                switch val {
                case 0x07: events.bellCount += 1
                case 0x08: pendingWrap = false; if cursorCol > 0 { cursorCol -= 1 }
                case 0x09: advanceTab()
                case 0x0A, 0x0B, 0x0C: lineFeed()
                case 0x0D: pendingWrap = false; cursorCol = 0
                default: break
                }
                return
            }
            if val >= 0x40 && val <= 0x7E {
                executeCSI(finalScalar: scalar, paramsRaw: csiBuffer, isReplay: isReplay, events: &events)
                clearCSIBuffer(keepingCapacity: true)
                parserState = .ground
            } else if csiScalarCount < Self.maxCSIParamScalars {
                csiBuffer.unicodeScalars.append(scalar)
                csiScalarCount += 1
            }

        case .osc:
            if val == 0x07 { // BEL terminates OSC
                executeOSC(oscBuffer, events: &events)
                clearOSCBuffer(keepingCapacity: true)
                parserState = .ground
            } else if val == 0x1B {
                parserState = .oscEscape
            } else if val == 0x9C { // 8-bit ST
                executeOSC(oscBuffer, events: &events)
                clearOSCBuffer(keepingCapacity: true)
                parserState = .ground
            } else if oscScalarCount < Self.maxOSCBufferScalars {
                oscBuffer.unicodeScalars.append(scalar)
                oscScalarCount += 1
            }

        case .oscEscape:
            if val == 0x5C { // ESC \ (ST)
                executeOSC(oscBuffer, events: &events)
                clearOSCBuffer(keepingCapacity: true)
                parserState = .ground
            } else {
                // Unexpected byte after ESC inside OSC; abort OSC and handle as new ESC.
                clearOSCBuffer(keepingCapacity: true)
                parserState = .escape
                processScalar(scalar, isReplay: isReplay, events: &events)
            }

        case .stringSkip:
            if val == 0x07 || val == 0x9C {
                parserState = .ground
            } else if val == 0x1B {
                parserState = .stringSkipEscape
            }

        case .stringSkipEscape:
            if val == 0x5C {
                parserState = .ground
            } else if val != 0x1B {
                parserState = .stringSkip
            }
        }
    }

    // MARK: - Character Writing & Grid Mutations

    private func mapDECCharset(_ scalar: Unicode.Scalar) -> Unicode.Scalar {
        let activeSpecial = activeCharsetG1 ? useDECSpecialG1 : useDECSpecialG0
        guard activeSpecial else { return scalar }
        switch scalar.value {
        case 0x60: return Unicode.Scalar(0x25C6)! // ◆
        case 0x61: return Unicode.Scalar(0x2592)! // ▒
        case 0x66: return Unicode.Scalar(0x00B0)! // °
        case 0x67: return Unicode.Scalar(0x00B1)! // ±
        case 0x6A: return Unicode.Scalar(0x2518)! // ┘
        case 0x6B: return Unicode.Scalar(0x2510)! // ┐
        case 0x6C: return Unicode.Scalar(0x250C)! // ┌
        case 0x6D: return Unicode.Scalar(0x2514)! // └
        case 0x6E: return Unicode.Scalar(0x253C)! // ┼
        case 0x71: return Unicode.Scalar(0x2500)! // ─
        case 0x74: return Unicode.Scalar(0x251C)! // ├
        case 0x75: return Unicode.Scalar(0x2524)! // ┤
        case 0x76: return Unicode.Scalar(0x2534)! // ┴
        case 0x77: return Unicode.Scalar(0x252C)! // ┬
        case 0x78: return Unicode.Scalar(0x2502)! // │
        case 0x79: return Unicode.Scalar(0x2264)! // ≤
        case 0x7A: return Unicode.Scalar(0x2265)! // ≥
        case 0x7B: return Unicode.Scalar(0x03C0)! // π
        case 0x7C: return Unicode.Scalar(0x2260)! // ≠
        case 0x7D: return Unicode.Scalar(0x00A3)! // £
        case 0x7E: return Unicode.Scalar(0x00B7)! // ·
        default: return scalar
        }
    }

    private func writePrintableScalar(_ rawScalar: Unicode.Scalar) {
        let scalar = mapDECCharset(rawScalar)
        let charWidth = Self.displayWidth(of: scalar)

        // Combining mark / variation selector attaches to the previous cell without advancing.
        if charWidth == 0 {
            attachCombiningScalar(scalar)
            return
        }

        if pendingWrap {
            if autoWrap {
                pendingWrap = false
                cursorCol = 0
                lineFeed(markWrapped: true)
            } else {
                pendingWrap = false
            }
        }

        // If a wide (2-cell) char doesn't fit in the last column, wrap to the next line.
        if charWidth == 2 && cursorCol >= cols - 1 && cols >= 2 {
            if autoWrap {
                setCell(row: cursorRow, col: cursorCol, cell: .blank(attributes: currentAttributes))
                cursorCol = 0
                lineFeed(markWrapped: true)
            } else {
                cursorCol = max(0, cols - 2)
            }
        }

        if insertMode {
            insertBlanks(count: Int(charWidth))
        }

        // Clear any split wide character overwritten at cursorCol.
        clearWideOverlap(row: cursorRow, col: cursorCol)
        if charWidth == 2 && cursorCol + 1 < cols {
            clearWideOverlap(row: cursorRow, col: cursorCol + 1)
        }

        let cell = TerminalCell(
            scalar: scalar.value,
            extended: nil,
            width: charWidth,
            attributes: currentAttributes
        )
        setCell(row: cursorRow, col: cursorCol, cell: cell)
        if charWidth == 2 && cursorCol + 1 < cols {
            setCell(row: cursorRow, col: cursorCol + 1, cell: .wideSpacer(attributes: currentAttributes))
        }

        let advance = Int(charWidth)
        if cursorCol + advance >= cols {
            if autoWrap {
                cursorCol = cols - 1
                pendingWrap = true
            } else {
                cursorCol = cols - 1
            }
        } else {
            cursorCol += advance
        }
    }

    private func attachCombiningScalar(_ scalar: Unicode.Scalar) {
        let targetCol: Int
        if pendingWrap {
            targetCol = cursorCol
        } else if cursorCol > 0 {
            targetCol = cursorCol - 1
        } else {
            return
        }
        guard cursorRow >= 0, cursorRow < rows, targetCol >= 0, targetCol < cols else { return }
        var effectiveCol = targetCol
        var cell = getCell(row: cursorRow, col: effectiveCol)
        if cell.width == 0 && effectiveCol > 0 {
            effectiveCol -= 1
            cell = getCell(row: cursorRow, col: effectiveCol)
        }
        var base = cell.extended ?? cell.displayString
        if base.unicodeScalars.count < 16 {
            base.unicodeScalars.append(scalar)
            cell.extended = base
            setCell(row: cursorRow, col: effectiveCol, cell: cell)
        }
    }

    private func clearWideOverlap(row: Int, col: Int) {
        guard row >= 0, row < rows, col >= 0, col < cols else { return }
        let existing = getCell(row: row, col: col)
        if existing.width == 0 && col > 0 {
            // Overwriting the trailing half of a wide char blanks its lead half.
            setCell(row: row, col: col - 1, cell: .blank(attributes: existing.attributes))
        } else if existing.width == 2 && col + 1 < cols {
            // Overwriting the lead half blanks its trailing spacer.
            setCell(row: row, col: col + 1, cell: .blank(attributes: existing.attributes))
        }
    }

    private func getCell(row: Int, col: Int) -> TerminalCell {
        if isAlternateScreenActive {
            return alternateGrid[row].cells[col]
        }
        return primaryGrid[row].cells[col]
    }

    private func setCell(row: Int, col: Int, cell: TerminalCell) {
        if isAlternateScreenActive {
            alternateGrid[row].cells[col] = cell
        } else {
            primaryGrid[row].cells[col] = cell
        }
    }

    private func lineFeed(markWrapped: Bool = false) {
        pendingWrap = false
        if cursorRow == scrollBottom {
            scrollUp(lines: 1)
            if markWrapped {
                setRowWrapped(scrollBottom, wrapped: true)
            }
        } else if cursorRow < rows - 1 {
            cursorRow += 1
            if markWrapped {
                setRowWrapped(cursorRow, wrapped: true)
            }
        }
    }

    private func setRowWrapped(_ row: Int, wrapped: Bool) {
        guard row >= 0, row < rows else { return }
        if isAlternateScreenActive {
            alternateGrid[row].isWrapped = wrapped
        } else {
            primaryGrid[row].isWrapped = wrapped
        }
    }

    private func reverseIndex() {
        pendingWrap = false
        if cursorRow == scrollTop {
            scrollDown(lines: 1)
        } else if cursorRow > 0 {
            cursorRow -= 1
        }
    }

    private func scrollUp(lines count: Int, inTop topOverride: Int? = nil, inBottom bottomOverride: Int? = nil) {
        let top = max(0, min(rows - 1, topOverride ?? scrollTop))
        let bottom = max(top, min(rows - 1, bottomOverride ?? scrollBottom))
        let regionHeight = bottom - top + 1
        let n = max(0, min(count, regionHeight))
        guard n > 0 else { return }

        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        let shouldPushScrollback = !isAlternateScreenActive && top == 0 && bottom == rows - 1

        if isAlternateScreenActive {
            if n < regionHeight {
                for r in top...(bottom - n) {
                    alternateGrid[r] = alternateGrid[r + n]
                }
            }
            for r in (bottom - n + 1)...bottom {
                alternateGrid[r] = TerminalLine(cols: cols, fill: blankCell)
            }
        } else {
            if shouldPushScrollback {
                for i in 0..<n {
                    scrollback.append(primaryGrid[top + i])
                }
            }
            if n < regionHeight {
                for r in top...(bottom - n) {
                    primaryGrid[r] = primaryGrid[r + n]
                }
            }
            for r in (bottom - n + 1)...bottom {
                primaryGrid[r] = TerminalLine(cols: cols, fill: blankCell)
            }
        }
    }

    private func scrollDown(lines count: Int, inTop topOverride: Int? = nil, inBottom bottomOverride: Int? = nil) {
        let top = max(0, min(rows - 1, topOverride ?? scrollTop))
        let bottom = max(top, min(rows - 1, bottomOverride ?? scrollBottom))
        let regionHeight = bottom - top + 1
        let n = max(0, min(count, regionHeight))
        guard n > 0 else { return }

        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        if isAlternateScreenActive {
            if n < regionHeight {
                for r in stride(from: bottom, through: top + n, by: -1) {
                    alternateGrid[r] = alternateGrid[r - n]
                }
            }
            for r in top..<(top + n) {
                alternateGrid[r] = TerminalLine(cols: cols, fill: blankCell)
            }
        } else {
            if n < regionHeight {
                for r in stride(from: bottom, through: top + n, by: -1) {
                    primaryGrid[r] = primaryGrid[r - n]
                }
            }
            for r in top..<(top + n) {
                primaryGrid[r] = TerminalLine(cols: cols, fill: blankCell)
            }
        }
    }

    private func insertBlanks(count: Int) {
        let n = max(0, min(count, cols - cursorCol))
        guard n > 0 else { return }
        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        if isAlternateScreenActive {
            for c in stride(from: cols - 1, through: cursorCol + n, by: -1) {
                alternateGrid[cursorRow].cells[c] = alternateGrid[cursorRow].cells[c - n]
            }
            for c in cursorCol..<(cursorCol + n) {
                alternateGrid[cursorRow].cells[c] = blankCell
            }
        } else {
            for c in stride(from: cols - 1, through: cursorCol + n, by: -1) {
                primaryGrid[cursorRow].cells[c] = primaryGrid[cursorRow].cells[c - n]
            }
            for c in cursorCol..<(cursorCol + n) {
                primaryGrid[cursorRow].cells[c] = blankCell
            }
        }
    }

    private func deleteChars(count: Int) {
        let n = max(0, min(count, cols - cursorCol))
        guard n > 0 else { return }
        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        if isAlternateScreenActive {
            for c in cursorCol..<(cols - n) {
                alternateGrid[cursorRow].cells[c] = alternateGrid[cursorRow].cells[c + n]
            }
            for c in (cols - n)..<cols {
                alternateGrid[cursorRow].cells[c] = blankCell
            }
        } else {
            for c in cursorCol..<(cols - n) {
                primaryGrid[cursorRow].cells[c] = primaryGrid[cursorRow].cells[c + n]
            }
            for c in (cols - n)..<cols {
                primaryGrid[cursorRow].cells[c] = blankCell
            }
        }
    }

    private func eraseDisplay(mode: Int) {
        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        switch mode {
        case 0: // Cursor to end of screen
            eraseLine(mode: 0)
            if cursorRow + 1 < rows {
                for r in (cursorRow + 1)..<rows {
                    setBlankRow(r, fill: blankCell)
                }
            }
        case 1: // Start of screen to cursor
            if cursorRow > 0 {
                for r in 0..<cursorRow {
                    setBlankRow(r, fill: blankCell)
                }
            }
            eraseLine(mode: 1)
        case 2: // Entire screen
            for r in 0..<rows {
                setBlankRow(r, fill: blankCell)
            }
        case 3: // Clear scrollback buffer (xterm extension)
            if !isAlternateScreenActive {
                scrollback.wipe()
            }
        default:
            break
        }
    }

    private func eraseLine(mode: Int) {
        let blankCell = TerminalCell.blank(attributes: currentAttributes)
        switch mode {
        case 0: // Cursor to end of line
            for c in cursorCol..<cols {
                setCell(row: cursorRow, col: c, cell: blankCell)
            }
        case 1: // Start of line to cursor (inclusive)
            for c in 0...min(cursorCol, cols - 1) {
                setCell(row: cursorRow, col: c, cell: blankCell)
            }
        case 2: // Entire line
            setBlankRow(cursorRow, fill: blankCell)
        default:
            break
        }
    }

    private func setBlankRow(_ row: Int, fill: TerminalCell) {
        guard row >= 0, row < rows else { return }
        if isAlternateScreenActive {
            alternateGrid[row] = TerminalLine(cols: cols, fill: fill, isWrapped: false)
        } else {
            primaryGrid[row] = TerminalLine(cols: cols, fill: fill, isWrapped: false)
        }
    }

    private func advanceTab() {
        pendingWrap = false
        for col in (cursorCol + 1)..<cols {
            if tabStops.contains(col) {
                cursorCol = col
                return
            }
        }
        cursorCol = cols - 1
    }

    private func resetTabStops() {
        tabStops.removeAll(keepingCapacity: true)
        var col = 8
        while col < cols {
            tabStops.insert(col)
            col += 8
        }
    }

    private func currentCursorSnapshot() -> TerminalSavedCursor {
        TerminalSavedCursor(
            row: cursorRow,
            col: cursorCol,
            attributes: currentAttributes,
            originMode: originMode,
            autoWrap: autoWrap,
            useDECSpecialG0: useDECSpecialG0,
            useDECSpecialG1: useDECSpecialG1,
            activeCharsetG1: activeCharsetG1
        )
    }

    private func applyCursorSnapshot(_ saved: TerminalSavedCursor) {
        cursorRow = max(0, min(rows - 1, saved.row))
        cursorCol = max(0, min(cols - 1, saved.col))
        pendingWrap = false
        currentAttributes = saved.attributes
        originMode = saved.originMode
        autoWrap = saved.autoWrap
        useDECSpecialG0 = saved.useDECSpecialG0
        useDECSpecialG1 = saved.useDECSpecialG1
        activeCharsetG1 = saved.activeCharsetG1
    }

    private func saveCursor() {
        let snap = currentCursorSnapshot()
        if isAlternateScreenActive {
            alternateSavedCursor = snap
        } else {
            primarySavedCursor = snap
        }
    }

    private func restoreCursor() {
        let snap = isAlternateScreenActive ? alternateSavedCursor : primarySavedCursor
        applyCursorSnapshot(snap)
    }

    private func enterAlternateScreen(saveCursorFirst: Bool, clearAlternate: Bool) {
        if saveCursorFirst {
            primaryReturnCursor = currentCursorSnapshot()
        }
        if !isAlternateScreenActive {
            isAlternateScreenActive = true
        }
        if clearAlternate {
            alternateGrid = (0..<rows).map { _ in TerminalLine(cols: cols) }
            cursorRow = 0
            cursorCol = 0
            pendingWrap = false
        }
        scrollTop = 0
        scrollBottom = rows - 1
    }

    private func exitAlternateScreen(restoreSavedCursor: Bool) {
        guard isAlternateScreenActive else { return }
        isAlternateScreenActive = false
        scrollTop = 0
        scrollBottom = rows - 1
        if restoreSavedCursor {
            applyCursorSnapshot(primaryReturnCursor)
        } else {
            cursorRow = max(0, min(rows - 1, cursorRow))
            cursorCol = max(0, min(cols - 1, cursorCol))
            pendingWrap = false
        }
    }

    // MARK: - CSI Execution

    private func executeCSI(
        finalScalar: Unicode.Scalar,
        paramsRaw: String,
        isReplay: Bool,
        events: inout TerminalFeedEvents
    ) {
        var working = paramsRaw
        var privatePrefix: Character?
        if let first = working.first, first == "?" || first == ">" || first == "<" || first == "=" {
            privatePrefix = first
            working.removeFirst()
        }
        // Strip trailing intermediate bytes (0x20...0x2F, e.g. ' ' in DECSCUSR `\x1b[2 q`).
        var hasIntermediate = false
        while let last = working.unicodeScalars.last, last.value >= 0x20 && last.value <= 0x2F {
            hasIntermediate = true
            working.unicodeScalars.removeLast()
        }

        // Handle SGR first so colon-separated subparams (`38:2::r:g:b`) stay intact.
        if finalScalar == "m" && privatePrefix == nil && !hasIntermediate {
            executeSGR(working)
            return
        }

        let params = parseCSIParams(working)
        func param(_ idx: Int, default def: Int) -> Int {
            guard idx < params.count, params[idx] > 0 else { return def }
            return params[idx]
        }
        func rawParam(_ idx: Int, default def: Int) -> Int {
            guard idx < params.count else { return def }
            return params[idx]
        }

        if privatePrefix == "?" {
            switch finalScalar {
            case "h":
                for p in params { applyDECPrivateMode(p, enabled: true) }
            case "l":
                for p in params { applyDECPrivateMode(p, enabled: false) }
            default:
                break
            }
            return
        }

        if privatePrefix != nil || hasIntermediate {
            // Ignore private/intermediate commands we don't mutate grid state for (e.g. DECSCUSR, DA2).
            return
        }

        switch finalScalar {
        case "A": // CUU - Cursor Up
            pendingWrap = false
            let topLimit = (cursorRow >= scrollTop) ? scrollTop : 0
            cursorRow = Self.clampedSub(cursorRow, param(0, default: 1), lowerBound: topLimit)

        case "B", "e": // CUD / VPR - Cursor Down
            pendingWrap = false
            let bottomLimit = (cursorRow <= scrollBottom) ? scrollBottom : (rows - 1)
            cursorRow = Self.clampedAdd(cursorRow, param(0, default: 1), upperBound: bottomLimit)

        case "C", "a": // CUF / HPR - Cursor Forward
            pendingWrap = false
            cursorCol = Self.clampedAdd(cursorCol, param(0, default: 1), upperBound: cols - 1)

        case "D": // CUB - Cursor Backward
            pendingWrap = false
            cursorCol = Self.clampedSub(cursorCol, param(0, default: 1), lowerBound: 0)

        case "E": // CNL - Cursor Next Line
            pendingWrap = false
            cursorRow = Self.clampedAdd(cursorRow, param(0, default: 1), upperBound: rows - 1)
            cursorCol = 0

        case "F": // CPL - Cursor Previous Line
            pendingWrap = false
            cursorRow = Self.clampedSub(cursorRow, param(0, default: 1), lowerBound: 0)
            cursorCol = 0

        case "G", "`": // CHA / HPA - Cursor Horizontal Absolute
            pendingWrap = false
            cursorCol = max(0, min(cols - 1, param(0, default: 1) - 1))

        case "H", "f": // CUP / HVP - Cursor Position
            pendingWrap = false
            let reqRow = param(0, default: 1) - 1
            let reqCol = param(1, default: 1) - 1
            if originMode {
                cursorRow = max(scrollTop, Self.clampedAdd(scrollTop, reqRow, upperBound: scrollBottom))
            } else {
                cursorRow = max(0, min(rows - 1, reqRow))
            }
            cursorCol = max(0, min(cols - 1, reqCol))

        case "d": // VPA - Line Position Absolute
            pendingWrap = false
            let reqRow = param(0, default: 1) - 1
            if originMode {
                cursorRow = max(scrollTop, Self.clampedAdd(scrollTop, reqRow, upperBound: scrollBottom))
            } else {
                cursorRow = max(0, min(rows - 1, reqRow))
            }

        case "J": // ED - Erase in Display
            eraseDisplay(mode: rawParam(0, default: 0))

        case "K": // EL - Erase in Line
            eraseLine(mode: rawParam(0, default: 0))

        case "X": // ECH - Erase Characters
            let count = param(0, default: 1)
            let endCol = Self.clampedAdd(cursorCol, count, upperBound: cols)
            let blankCell = TerminalCell.blank(attributes: currentAttributes)
            for c in cursorCol..<endCol {
                setCell(row: cursorRow, col: c, cell: blankCell)
            }

        case "@": // ICH - Insert Blank Characters
            insertBlanks(count: param(0, default: 1))

        case "P": // DCH - Delete Characters
            deleteChars(count: param(0, default: 1))

        case "L": // IL - Insert Lines
            if cursorRow >= scrollTop && cursorRow <= scrollBottom {
                pendingWrap = false
                scrollDown(lines: param(0, default: 1), inTop: cursorRow, inBottom: scrollBottom)
            }

        case "M": // DL - Delete Lines
            if cursorRow >= scrollTop && cursorRow <= scrollBottom {
                pendingWrap = false
                scrollUp(lines: param(0, default: 1), inTop: cursorRow, inBottom: scrollBottom)
            }

        case "S": // SU - Scroll Up
            scrollUp(lines: param(0, default: 1))

        case "T": // SD - Scroll Down
            scrollDown(lines: param(0, default: 1))

        case "r": // DECSTBM - Set Scrolling Region
            let top = max(1, param(0, default: 1)) - 1
            let bottom = min(rows, param(1, default: rows)) - 1
            if top < bottom {
                scrollTop = top
                scrollBottom = bottom
                pendingWrap = false
                cursorRow = originMode ? scrollTop : 0
                cursorCol = 0
            }

        case "s": // SCP - Save Cursor Position
            saveCursor()

        case "u": // RCP - Restore Cursor Position
            restoreCursor()

        case "g": // TBC - Tab Clear
            let mode = rawParam(0, default: 0)
            if mode == 0 {
                tabStops.remove(cursorCol)
            } else if mode == 3 {
                tabStops.removeAll(keepingCapacity: true)
            }

        case "h": // SM - Set Mode
            for p in params {
                if p == 4 { insertMode = true }
            }

        case "l": // RM - Reset Mode
            for p in params {
                if p == 4 { insertMode = false }
            }

        case "n": // DSR - Device Status Report (only reply on live frames, never replay!)
            if !isReplay && rawParam(0, default: 0) == 6 {
                let reportedRow = (originMode ? (cursorRow - scrollTop) : cursorRow) + 1
                let reportedCol = cursorCol + 1
                events.replies.append("\u{1B}[\(reportedRow);\(reportedCol)R")
            }

        default:
            break
        }
    }

    private func applyDECPrivateMode(_ mode: Int, enabled: Bool) {
        switch mode {
        case 1: // DECCKM - Application Cursor Keys
            applicationCursorMode = enabled
        case 6: // DECOM - Origin Mode
            originMode = enabled
            pendingWrap = false
            cursorRow = enabled ? scrollTop : 0
            cursorCol = 0
        case 7: // DECAWM - Auto Wrap
            autoWrap = enabled
        case 25: // DECTCEM - Cursor Visibility
            cursorVisible = enabled
        case 47:
            if enabled {
                enterAlternateScreen(saveCursorFirst: false, clearAlternate: false)
            } else {
                exitAlternateScreen(restoreSavedCursor: false)
            }
        case 1047:
            if enabled {
                enterAlternateScreen(saveCursorFirst: false, clearAlternate: true)
            } else {
                exitAlternateScreen(restoreSavedCursor: false)
            }
        case 1048:
            if enabled {
                saveCursor()
            } else {
                restoreCursor()
            }
        case 1049:
            if enabled {
                enterAlternateScreen(saveCursorFirst: true, clearAlternate: true)
            } else {
                exitAlternateScreen(restoreSavedCursor: true)
            }
        case 2004: // Bracketed Paste Mode
            bracketedPasteMode = enabled
        default:
            break
        }
    }

    // MARK: - SGR (ANSI-16, xterm-256color, 24-bit Truecolor)

    private func executeSGR(_ raw: String) {
        if raw.isEmpty {
            currentAttributes = .default
            return
        }

        let tokens = raw.split(separator: ";", omittingEmptySubsequences: false)
        var i = 0
        while i < tokens.count {
            let token = tokens[i]
            // Handle colon-separated extended color subparameters:
            // `38:5:n`, `48:5:n`, `38:2:cs:r:g:b`, `38:2:r:g:b`, `48:2:...`
            if token.contains(":") {
                applyColonSGRToken(token)
                i += 1
                continue
            }

            let code = Self.parseClampedNonNegativeInt(token)
            switch code {
            case 0:
                currentAttributes = .default
            case 1:
                currentAttributes.flags.insert(.bold)
            case 2:
                currentAttributes.flags.insert(.dim)
            case 3:
                currentAttributes.flags.insert(.italic)
            case 4:
                currentAttributes.flags.insert(.underline)
            case 7:
                currentAttributes.flags.insert(.inverse)
            case 8:
                currentAttributes.flags.insert(.hidden)
            case 9:
                currentAttributes.flags.insert(.strikethrough)
            case 21, 22:
                currentAttributes.flags.remove([.bold, .dim])
            case 23:
                currentAttributes.flags.remove(.italic)
            case 24:
                currentAttributes.flags.remove(.underline)
            case 27:
                currentAttributes.flags.remove(.inverse)
            case 28:
                currentAttributes.flags.remove(.hidden)
            case 29:
                currentAttributes.flags.remove(.strikethrough)
            case 30...37:
                currentAttributes.foreground = .ansi16(UInt8(code - 30))
            case 38:
                if i + 1 < tokens.count {
                    let mode = Self.parseClampedNonNegativeInt(tokens[i + 1])
                    if mode == 5, i + 2 < tokens.count {
                        let idx = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 2]))
                        currentAttributes.foreground = .palette256(idx)
                        i += 2
                    } else if mode == 2, i + 4 < tokens.count {
                        let r = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 2]))
                        let g = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 3]))
                        let b = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 4]))
                        currentAttributes.foreground = .trueColor(r: r, g: g, b: b)
                        i += 4
                    }
                }
            case 39:
                currentAttributes.foreground = .defaultForeground
            case 40...47:
                currentAttributes.background = .ansi16(UInt8(code - 40))
            case 48:
                if i + 1 < tokens.count {
                    let mode = Self.parseClampedNonNegativeInt(tokens[i + 1])
                    if mode == 5, i + 2 < tokens.count {
                        let idx = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 2]))
                        currentAttributes.background = .palette256(idx)
                        i += 2
                    } else if mode == 2, i + 4 < tokens.count {
                        let r = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 2]))
                        let g = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 3]))
                        let b = clampByte(Self.parseClampedNonNegativeInt(tokens[i + 4]))
                        currentAttributes.background = .trueColor(r: r, g: g, b: b)
                        i += 4
                    }
                }
            case 49:
                currentAttributes.background = .defaultBackground
            case 90...97:
                currentAttributes.foreground = .ansi16(UInt8(code - 90 + 8))
            case 100...107:
                currentAttributes.background = .ansi16(UInt8(code - 100 + 8))
            default:
                break
            }
            i += 1
        }
    }

    private func applyColonSGRToken(_ token: Substring) {
        let parts = token.split(separator: ":", omittingEmptySubsequences: false)
        guard let head = parts.first, !head.isEmpty else { return }
        let code = Self.parseClampedNonNegativeInt(head)
        if code == 4 {
            // Curly/double/dotted underline (`4:1`..`4:5`), `4:0` disables underline.
            let style = (parts.count > 1 && !parts[1].isEmpty) ? Self.parseClampedNonNegativeInt(parts[1]) : 1
            if style == 0 {
                currentAttributes.flags.remove(.underline)
            } else {
                currentAttributes.flags.insert(.underline)
            }
            return
        }
        guard code == 38 || code == 48, parts.count >= 3 else { return }
        let mode = Self.parseClampedNonNegativeInt(parts[1])
        let parsedColor: TerminalColor?
        if mode == 5 {
            parsedColor = .palette256(clampByte(Self.parseClampedNonNegativeInt(parts[2])))
        } else if mode == 2 {
            if parts.count >= 6 {
                // ITU T.416 form: `38:2:<colorspace>:r:g:b`
                let r = clampByte(Self.parseClampedNonNegativeInt(parts[3]))
                let g = clampByte(Self.parseClampedNonNegativeInt(parts[4]))
                let b = clampByte(Self.parseClampedNonNegativeInt(parts[5]))
                parsedColor = .trueColor(r: r, g: g, b: b)
            } else if parts.count >= 5 {
                // Short form: `38:2:r:g:b`
                let r = clampByte(Self.parseClampedNonNegativeInt(parts[2]))
                let g = clampByte(Self.parseClampedNonNegativeInt(parts[3]))
                let b = clampByte(Self.parseClampedNonNegativeInt(parts[4]))
                parsedColor = .trueColor(r: r, g: g, b: b)
            } else {
                parsedColor = nil
            }
        } else {
            parsedColor = nil
        }
        if let parsedColor {
            if code == 38 {
                currentAttributes.foreground = parsedColor
            } else {
                currentAttributes.background = parsedColor
            }
        }
    }

    // MARK: - OSC Execution (Window Title & OSC 52 Clipboard)

    private func executeOSC(_ raw: String, events: inout TerminalFeedEvents) {
        guard let semi = raw.firstIndex(of: ";") else { return }
        let codeStr = String(raw[..<semi])
        let payload = String(raw[raw.index(after: semi)...])

        switch codeStr {
        case "0", "2": // Set icon name & window title / window title
            let sanitized = Self.sanitizeWindowTitle(payload)
            if sanitized != windowTitle {
                windowTitle = sanitized
                events.windowTitle = sanitized
            }
        case "52": // OSC 52 clipboard write (strictly write-only; never logged)
            if let decoded = TerminalOSC52Parser.decodePayload(payload) {
                events.osc52ClipboardWrites.append(decoded)
            }
        default:
            // Ignore OSC 8 hyperlinks, OSC 7 cwd, OSC 10/11 color queries, etc.
            break
        }
    }

    private static func sanitizeWindowTitle(_ raw: String) -> String {
        var scalars = String.UnicodeScalarView()
        var scalarCount = 0
        for scalar in raw.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F { continue }
            scalars.append(scalar)
            scalarCount += 1
            if scalarCount >= 80 { break }
        }
        return String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Helpers

    private func parseCSIParams(_ raw: String) -> [Int] {
        guard !raw.isEmpty else { return [] }
        return raw.split(separator: ";", omittingEmptySubsequences: false).map { part in
            if let colon = part.firstIndex(of: ":") {
                return Self.parseClampedNonNegativeInt(part[..<colon])
            }
            return Self.parseClampedNonNegativeInt(part)
        }
    }

    /// Parses an unsigned ASCII decimal integer, saturating at `maxValue` (default 65,535)
    /// so arbitrarily large CSI parameters (including `Int.max` or >19-digit numbers) can
    /// never overflow or trap downstream arithmetic.
    private static func parseClampedNonNegativeInt(
        _ raw: Substring,
        max maxValue: Int = TerminalBufferEngine.maxCSIParamValue
    ) -> Int {
        guard !raw.isEmpty else { return 0 }
        var acc = 0
        for byte in raw.utf8 {
            guard byte >= 0x30 && byte <= 0x39 else {
                return 0
            }
            if acc >= maxValue {
                continue
            }
            let digit = Int(byte - 0x30)
            let (mul, mulOverflow) = acc.multipliedReportingOverflow(by: 10)
            if mulOverflow {
                acc = maxValue
                continue
            }
            let (sum, addOverflow) = mul.addingReportingOverflow(digit)
            if addOverflow || sum >= maxValue {
                acc = maxValue
            } else {
                acc = sum
            }
        }
        return acc
    }

    private static func clampedAdd(_ base: Int, _ delta: Int, upperBound: Int) -> Int {
        guard delta > 0 else { return min(base, upperBound) }
        let (sum, overflow) = base.addingReportingOverflow(delta)
        if overflow || sum > upperBound { return upperBound }
        return sum
    }

    private static func clampedSub(_ base: Int, _ delta: Int, lowerBound: Int) -> Int {
        guard delta > 0 else { return max(base, lowerBound) }
        let (diff, overflow) = base.subtractingReportingOverflow(delta)
        if overflow || diff < lowerBound { return lowerBound }
        return diff
    }

    private func clampByte(_ value: Int) -> UInt8 {
        UInt8(max(0, min(255, value)))
    }

    private func resizeLine(_ line: TerminalLine, toCols newCols: Int) -> TerminalLine {
        if line.cells.count == newCols {
            return line
        }
        var updated = line
        if updated.cells.count > newCols {
            updated.cells.removeLast(updated.cells.count - newCols)
            // Ensure a wide character isn't orphaned at the right edge.
            if let last = updated.cells.last, last.width == 2 {
                updated.cells[newCols - 1] = .blank(attributes: last.attributes)
            }
        } else {
            updated.cells.append(contentsOf: Array(repeating: .blank, count: newCols - updated.cells.count))
        }
        return updated
    }

    /// Fast East Asian Wide / combining character width classifier.
    public static func displayWidth(of scalar: Unicode.Scalar) -> UInt8 {
        let v = scalar.value
        if v >= 0x20 && v < 0x7F { return 1 }
        if v < 0x20 || (v >= 0x7F && v < 0xA0) { return 0 }

        // Zero-width combining marks, variation selectors, and joiners.
        if (v >= 0x0300 && v <= 0x036F)
            || (v >= 0x1AB0 && v <= 0x1AFF)
            || (v >= 0x1DC0 && v <= 0x1DFF)
            || (v >= 0x200B && v <= 0x200F)
            || (v >= 0x20D0 && v <= 0x20FF)
            || (v >= 0xFE00 && v <= 0xFE0F)
            || (v >= 0xFE20 && v <= 0xFE2F)
            || (v >= 0xE0100 && v <= 0xE01EF) {
            return 0
        }

        // East Asian Wide / Fullwidth / Emoji presentation blocks.
        if (v >= 0x1100 && v <= 0x115F)
            || (v >= 0x2329 && v <= 0x232A)
            || (v >= 0x2E80 && v <= 0x303E)
            || (v >= 0x3040 && v <= 0x33FF)
            || (v >= 0x3400 && v <= 0x4DBF)
            || (v >= 0x4E00 && v <= 0xA4CF)
            || (v >= 0xAC00 && v <= 0xD7A3)
            || (v >= 0xF900 && v <= 0xFAFF)
            || (v >= 0xFE10 && v <= 0xFE19)
            || (v >= 0xFE30 && v <= 0xFE6F)
            || (v >= 0xFF01 && v <= 0xFF60)
            || (v >= 0xFFE0 && v <= 0xFFE6)
            || (v >= 0x1F300 && v <= 0x1F64F)
            || (v >= 0x1F680 && v <= 0x1F6FF)
            || (v >= 0x1F900 && v <= 0x1FAFF)
            || (v >= 0x20000 && v <= 0x3FFFD) {
            return 2
        }

        return 1
    }
}
