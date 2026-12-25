import Foundation

/// Visual surface kind signaled from the web app via `setThemeSurface` so the
/// native shell matches `WKWebView.underPageBackgroundColor`, scroll/container
/// backgrounds, and `preferredStatusBarStyle` (PA-346).
public enum ThemeSurfaceKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case light
    case dark
    case terminal
}

/// Exact 8-bit RGB channels parsed from a validated `#RRGGBB` color literal.
public struct ThemeSurfaceRGB: Codable, Equatable, Hashable, Sendable {
    public let red: UInt8
    public let green: UInt8
    public let blue: UInt8

    public init(red: UInt8, green: UInt8, blue: UInt8) {
        self.red = red
        self.green = green
        self.blue = blue
    }

    public var redUnit: Double { Double(red) / 255.0 }
    public var greenUnit: Double { Double(green) / 255.0 }
    public var blueUnit: Double { Double(blue) / 255.0 }
}

/// Validated `setThemeSurface` bridge payload.
public struct ThemeSurfacePayload: Codable, Equatable, Hashable, Sendable {
    public let surface: ThemeSurfaceKind
    /// Canonical lowercase `#rrggbb`.
    public let backgroundHex: String
    public let rgb: ThemeSurfaceRGB

    public static let defaultLight = ThemeSurfacePayload(
        surface: .light,
        backgroundHex: "#ffffff",
        rgb: ThemeSurfaceRGB(red: 0xFF, green: 0xFF, blue: 0xFF)
    )

    public static let defaultTerminal = ThemeSurfacePayload(
        surface: .terminal,
        backgroundHex: "#0b0e13",
        rgb: ThemeSurfaceRGB(red: 0x0B, green: 0x0E, blue: 0x13)
    )

    public init(surface: ThemeSurfaceKind, backgroundHex: String, rgb: ThemeSurfaceRGB) {
        self.surface = surface
        self.backgroundHex = backgroundHex
        self.rgb = rgb
    }

    /// Dark and terminal surfaces need light (white) status bar content.
    public var prefersLightStatusBarContent: Bool {
        surface == .dark || surface == .terminal
    }
}

/// Strict allowlist and `#RRGGBB` validator for `setThemeSurface` bridge messages.
public enum ThemeSurfaceValidator {
    public static let allowedTopLevelKeys: Set<String> = ["type", "surface", "backgroundHex"]

    /// Parses a strict 7-character ASCII `#RRGGBB` hex string (no shorthand,
    /// no alpha channel, no surrounding whitespace).
    public static func parseHex(_ raw: String) -> (canonicalHex: String, rgb: ThemeSurfaceRGB)? {
        let bytes = Array(raw.utf8)
        guard bytes.count == 7, bytes[0] == UInt8(ascii: "#") else {
            return nil
        }
        guard let rHi = hexNibble(bytes[1]),
              let rLo = hexNibble(bytes[2]),
              let gHi = hexNibble(bytes[3]),
              let gLo = hexNibble(bytes[4]),
              let bHi = hexNibble(bytes[5]),
              let bLo = hexNibble(bytes[6]) else {
            return nil
        }
        let rgb = ThemeSurfaceRGB(
            red: (rHi << 4) | rLo,
            green: (gHi << 4) | gLo,
            blue: (bHi << 4) | bLo
        )
        return (raw.lowercased(), rgb)
    }

    public static func validate(
        surfaceRaw: String,
        backgroundHexRaw: String
    ) throws -> ThemeSurfacePayload {
        guard let surface = ThemeSurfaceKind(rawValue: surfaceRaw) else {
            throw BridgeMessageError.invalidField("surface")
        }
        guard let parsed = parseHex(backgroundHexRaw) else {
            throw BridgeMessageError.invalidField("backgroundHex")
        }
        return ThemeSurfacePayload(
            surface: surface,
            backgroundHex: parsed.canonicalHex,
            rgb: parsed.rgb
        )
    }

    private static func hexNibble(_ byte: UInt8) -> UInt8? {
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"):
            return byte - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"):
            return byte - UInt8(ascii: "a") + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"):
            return byte - UInt8(ascii: "A") + 10
        default:
            return nil
        }
    }
}
