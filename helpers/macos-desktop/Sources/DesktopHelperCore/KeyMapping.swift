import Foundation

/// Pure macOS ANSI virtual keycode + modifier-flag parser for `desktop_key`
/// chords (e.g. `"Return"`, `"Cmd+S"`, `"Cmd+Shift+P"`, `"Ctrl+C"`, `"Option+Tab"`).
///
/// Keycode values match `<Carbon/HIToolbox/Events.h>` (`kVK_*`).
public enum KeyMapping {
    public struct ModifierFlags: OptionSet, Equatable, Sendable {
        public let rawValue: UInt64

        public init(rawValue: UInt64) {
            self.rawValue = rawValue
        }

        // Exact raw bits of CGEventFlags (.maskShift, .maskControl, .maskAlternate, .maskCommand).
        public static let shift     = ModifierFlags(rawValue: 0x0002_0000)
        public static let control   = ModifierFlags(rawValue: 0x0004_0000)
        public static let alternate = ModifierFlags(rawValue: 0x0008_0000)
        public static let command   = ModifierFlags(rawValue: 0x0010_0000)
    }

    public struct KeyChord: Equatable, Sendable {
        public let keyCode: UInt16
        public let modifiers: ModifierFlags

        public init(keyCode: UInt16, modifiers: ModifierFlags = []) {
            self.keyCode = keyCode
            self.modifiers = modifiers
        }
    }

    public static let returnKeyCode: UInt16 = 0x24

    private static let namedKeyCodes: [String: UInt16] = [
        // Letters (ANSI US layout)
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05,
        "z": 0x06, "x": 0x07, "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C,
        "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11, "o": 0x1F,
        "u": 0x20, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "k": 0x28,
        "n": 0x2D, "m": 0x2E,

        // Digits
        "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17,
        "9": 0x19, "7": 0x1A, "8": 0x1C, "0": 0x1D,

        // Punctuation
        "=": 0x18, "equal": 0x18, "plus": 0x18,
        "-": 0x1B, "minus": 0x1B,
        "]": 0x1E, "rightbracket": 0x1E,
        "[": 0x21, "leftbracket": 0x21,
        "'": 0x27, "quote": 0x27,
        ";": 0x29, "semicolon": 0x29,
        "\\": 0x2A, "backslash": 0x2A,
        ",": 0x2B, "comma": 0x2B,
        "/": 0x2C, "slash": 0x2C,
        ".": 0x2F, "period": 0x2F,
        "`": 0x32, "grave": 0x32, "backquote": 0x32,

        // Control & navigation
        "return": 0x24, "enter": 0x24,
        "tab": 0x30,
        "space": 0x31, "spacebar": 0x31, " ": 0x31,
        "backspace": 0x33, "back": 0x33,
        "escape": 0x35, "esc": 0x35,
        "delete": 0x75, "del": 0x75, "forwarddelete": 0x75,
        "home": 0x73,
        "pageup": 0x74, "pgup": 0x74,
        "end": 0x77,
        "pagedown": 0x79, "pgdn": 0x79,
        "left": 0x7B, "arrowleft": 0x7B,
        "right": 0x7C, "arrowright": 0x7C,
        "down": 0x7D, "arrowdown": 0x7D,
        "up": 0x7E, "arrowup": 0x7E,

        // Function keys
        "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61,
        "f7": 0x62, "f8": 0x64, "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
        "f13": 0x69, "f14": 0x6B, "f15": 0x71, "f16": 0x6A, "f17": 0x40, "f18": 0x4F,
        "f19": 0x50, "f20": 0x5A,
    ]

    /// Parses a key name or `+`-delimited modifier chord (e.g. `"Cmd+Shift+S"`).
    /// Returns `nil` when empty, modifier-only, or containing an unknown key.
    public static func parseChord(_ raw: String) -> KeyChord? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64 else { return nil }

        // Allow literal "+" as the key itself when alone or trailing (e.g. "Cmd++").
        let tokens: [String]
        if trimmed == "+" {
            tokens = ["plus"]
        } else if trimmed.hasSuffix("++") {
            let prefix = String(trimmed.dropLast(2))
            tokens = prefix.split(separator: "+", omittingEmptySubsequences: false).map(String.init) + ["plus"]
        } else {
            tokens = trimmed.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        }

        var modifiers: ModifierFlags = []
        var keyCode: UInt16?

        for rawToken in tokens {
            let token = rawToken.trimmingCharacters(in: .whitespaces).lowercased()
            if token.isEmpty { return nil }

            switch token {
            case "cmd", "command", "meta", "super", "win", "windows":
                modifiers.insert(.command)
            case "ctrl", "control":
                modifiers.insert(.control)
            case "alt", "opt", "option":
                modifiers.insert(.alternate)
            case "shift":
                modifiers.insert(.shift)
            default:
                if keyCode != nil {
                    // Multiple non-modifier keys in one chord are invalid.
                    return nil
                }
                guard let code = namedKeyCodes[token] else {
                    return nil
                }
                keyCode = code
            }
        }

        guard let resolved = keyCode else { return nil }
        return KeyChord(keyCode: resolved, modifiers: modifiers)
    }
}
