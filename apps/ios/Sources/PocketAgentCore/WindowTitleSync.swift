import Foundation

/// Constants for iPad Stage Manager / App Switcher `UIWindowScene` title sync (PA-350).
public enum WindowTitleConstants {
    public static let defaultTitle = "PocketAgent"
    public static let maxTitleScalars = 80
    public static let maxSubtitleScalars = 80
    public static let allowedTopLevelKeys: Set<String> = ["type", "title", "subtitle"]
}

/// Validated scene title & optional subtitle for `setWindowTitle({ title, subtitle? })`.
public struct WindowTitlePayload: Codable, Equatable, Hashable, Sendable {
    public let title: String
    public let subtitle: String?

    public static let defaultTitle = WindowTitlePayload(
        title: WindowTitleConstants.defaultTitle,
        subtitle: nil
    )

    public init(title: String, subtitle: String? = nil) {
        self.title = title
        self.subtitle = subtitle
    }
}

/// Strictly validates and sanitizes `setWindowTitle` payloads:
/// rejects unexpected keys and non-string fields, strips control characters,
/// collapses whitespace, and caps lengths by Unicode scalar count.
public enum WindowTitleValidator {
    public static func decode(from rawDict: [String: Any]) throws -> WindowTitlePayload {
        for key in rawDict.keys.sorted() where !WindowTitleConstants.allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawTitle = rawDict["title"] as? String else {
            throw BridgeMessageError.invalidField("title")
        }
        guard let title = sanitize(rawTitle, maxScalars: WindowTitleConstants.maxTitleScalars) else {
            throw BridgeMessageError.invalidField("title")
        }

        let subtitle: String?
        if let rawSub = rawDict["subtitle"], !(rawSub is NSNull) {
            guard let subString = rawSub as? String else {
                throw BridgeMessageError.invalidField("subtitle")
            }
            subtitle = sanitize(subString, maxScalars: WindowTitleConstants.maxSubtitleScalars)
        } else {
            subtitle = nil
        }

        return WindowTitlePayload(title: title, subtitle: subtitle)
    }

    /// Strips control characters and newlines, collapses runs of whitespace,
    /// trims ends, and caps at `maxScalars` Unicode scalar values.
    public static func sanitize(_ raw: String, maxScalars: Int) -> String? {
        guard maxScalars > 0 else { return nil }
        var out = String()
        out.reserveCapacity(min(raw.count, maxScalars))
        var scalarCount = 0
        var lastWasSpace = false

        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar)
                || CharacterSet.newlines.contains(scalar)
                || CharacterSet.whitespaces.contains(scalar) {
                if !out.isEmpty && !lastWasSpace && scalarCount < maxScalars {
                    out.append(" ")
                    scalarCount += 1
                    lastWasSpace = true
                }
            } else {
                guard scalarCount < maxScalars else { break }
                out.unicodeScalars.append(scalar)
                scalarCount += 1
                lastWasSpace = false
            }
        }

        let trimmed = out.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? nil : trimmed
    }
}

/// Foundation-only state machine managing a scene's `UIWindowScene.title` and
/// `subtitle` across App Lock and authentication transitions (PA-350).
///
/// Guarantees that locked App Switcher previews and logged-out scenes ALWAYS
/// display `"PocketAgent"` with an empty subtitle — never leaking session,
/// host, or note titles.
public struct WindowTitleStateMachine: Equatable, Sendable {
    private var unlockedMetadata: WindowTitlePayload = .defaultTitle
    public private(set) var isLocked: Bool
    public private(set) var isLoggedOut: Bool

    public init(isLocked: Bool = false, isLoggedOut: Bool = false) {
        self.isLocked = isLocked
        self.isLoggedOut = isLoggedOut
    }

    public var effective: WindowTitlePayload {
        if isLocked || isLoggedOut {
            return .defaultTitle
        }
        return unlockedMetadata
    }

    @discardableResult
    public mutating func apply(_ payload: WindowTitlePayload) -> WindowTitlePayload {
        guard !isLoggedOut else {
            return .defaultTitle
        }
        unlockedMetadata = payload
        return effective
    }

    @discardableResult
    public mutating func setLocked(_ locked: Bool) -> WindowTitlePayload {
        isLocked = locked
        return effective
    }

    @discardableResult
    public mutating func setAuthenticated(_ authenticated: Bool) -> WindowTitlePayload {
        if authenticated {
            isLoggedOut = false
        } else {
            isLoggedOut = true
            unlockedMetadata = .defaultTitle
        }
        return effective
    }

    @discardableResult
    public mutating func resetForServerSwitch() -> WindowTitlePayload {
        isLoggedOut = false
        unlockedMetadata = .defaultTitle
        return effective
    }
}
