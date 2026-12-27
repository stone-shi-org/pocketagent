import Foundation

/// Optional per-server and per-Hub-host safety color badge (PA-397).
///
/// Purely non-secret visual metadata stored in `ServerProfile` and eligible for
/// opt-in `PaidRelease` iCloud KVS sync so operators can visually distinguish
/// production, staging, and development hosts at a glance across navigation
/// headers, approval cards, and terminals.
public enum HostColorTag: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case blue
    case green
    case amber
    case red
    case purple
    case slate

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .blue: return "Blue"
        case .green: return "Green"
        case .amber: return "Amber"
        case .red: return "Red"
        case .purple: return "Purple"
        case .slate: return "Slate"
        }
    }

    public var accessibilityLabel: String {
        "\(displayName) host badge"
    }

    public var hexRGB: String {
        switch self {
        case .blue: return "#0A66FF"
        case .green: return "#1FA855"
        case .amber: return "#D97706"
        case .red: return "#E02D23"
        case .purple: return "#7C3AED"
        case .slate: return "#64748B"
        }
    }

    /// sRGB unit components (`0...1`) suitable for light-surface badges and dots.
    public var rgbUnit: (red: Double, green: Double, blue: Double) {
        switch self {
        case .blue: return (0x0A / 255.0, 0x66 / 255.0, 0xFF / 255.0)
        case .green: return (0x1F / 255.0, 0xA8 / 255.0, 0x55 / 255.0)
        case .amber: return (0xD9 / 255.0, 0x77 / 255.0, 0x06 / 255.0)
        case .red: return (0xE0 / 255.0, 0x2D / 255.0, 0x23 / 255.0)
        case .purple: return (0x7C / 255.0, 0x3A / 255.0, 0xED / 255.0)
        case .slate: return (0x64 / 255.0, 0x74 / 255.0, 0x8B / 255.0)
        }
    }

    /// Brighter sRGB unit components (`0...1`) with legible contrast over `#0b0e13`
    /// dark terminal chrome.
    public var darkSurfaceRGBUnit: (red: Double, green: Double, blue: Double) {
        switch self {
        case .blue: return (0x60 / 255.0, 0xA5 / 255.0, 0xFA / 255.0)
        case .green: return (0x4A / 255.0, 0xDE / 255.0, 0x80 / 255.0)
        case .amber: return (0xFB / 255.0, 0xBF / 255.0, 0x24 / 255.0)
        case .red: return (0xF8 / 255.0, 0x71 / 255.0, 0x71 / 255.0)
        case .purple: return (0xC0 / 255.0, 0x84 / 255.0, 0xFC / 255.0)
        case .slate: return (0xCB / 255.0, 0xD5 / 255.0, 0xE1 / 255.0)
        }
    }
}

/// Validation helpers ensuring per-Hub-host color tag dictionaries carry strictly
/// opaque host IDs and closed-enum `HostColorTag` values (zero secrets).
public enum HostColorTagValidator {
    public static let maxHostTagsPerProfile = 64

    public static func parse(_ raw: String) -> HostColorTag? {
        HostColorTag(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    public static func isValidHostID(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed == raw,
              NativeChromeValidator.isValidOpaqueID(trimmed),
              !ICloudSyncSchemaGuard.containsSecretPattern(trimmed) else {
            return false
        }
        return true
    }

    /// Validates and normalizes a `[hostID: HostColorTag]` map, dropping invalid keys
    /// and enforcing `maxHostTagsPerProfile` deterministically sorted by host ID.
    public static func sanitizeHostColorTags(_ raw: [String: HostColorTag]) -> [String: HostColorTag] {
        var result: [String: HostColorTag] = [:]
        for key in raw.keys.sorted() {
            guard result.count < maxHostTagsPerProfile else { break }
            guard isValidHostID(key), let tag = raw[key] else { continue }
            result[key] = tag
        }
        return result
    }

    /// Strict validator used by iCloud KVS schema checks: rejects any invalid host ID,
    /// secret-like key, oversized map, or unknown color raw string.
    public static func validateStrictRawMap(_ raw: [String: Any]) throws -> [String: HostColorTag] {
        guard raw.count <= maxHostTagsPerProfile else {
            throw ICloudSyncError.payloadTooLarge(bytes: ICloudSyncConfig.maxPayloadBytes + 1)
        }
        var out: [String: HostColorTag] = [:]
        for (key, value) in raw {
            let lowerKey = key.lowercased()
            if ICloudSyncSchemaGuard.forbiddenSecretKeys.contains(lowerKey)
                || ICloudSyncSchemaGuard.containsSecretPattern(key) {
                throw ICloudSyncError.forbiddenSecretDetected("hostColorTags.\(key)")
            }
            guard isValidHostID(key) else {
                throw ICloudSyncError.malformedPayload
            }
            guard let rawColor = value as? String,
                  let tag = HostColorTag(rawValue: rawColor) else {
                if let rawStr = value as? String, ICloudSyncSchemaGuard.containsSecretPattern(rawStr) {
                    throw ICloudSyncError.forbiddenSecretDetected("hostColorTags.\(key)")
                }
                throw ICloudSyncError.malformedPayload
            }
            out[key] = tag
        }
        return out
    }
}

/// Resolved color badge ready to render on navigation headers, approval cards, and terminals.
public struct HostColorBadgeInfo: Equatable, Hashable, Sendable {
    public let tag: HostColorTag
    public let label: String

    public init(tag: HostColorTag, label: String) {
        self.tag = tag
        self.label = label
    }
}

/// Resolves the effective safety color badge for a server profile + optional Hub host ID.
///
/// Precedence:
/// 1. Explicit per-Hub-host color tag (`profile.hostColorTags[hostID]`) when `hostID` is non-empty.
/// 2. Server-level color tag (`profile.colorTag`).
/// 3. `nil` when neither is set (no clutter when operator hasn't tagged the host).
public enum HostColorTagResolver {
    public static func resolveTag(
        for profile: ServerProfile?,
        hostID: String? = nil
    ) -> HostColorTag? {
        guard let profile else { return nil }
        if let rawHostID = hostID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawHostID.isEmpty,
           let hostTag = profile.hostColorTags[rawHostID] {
            return hostTag
        }
        return profile.colorTag
    }

    public static func resolveBadge(
        for profile: ServerProfile?,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) -> HostColorBadgeInfo? {
        guard let profile,
              let tag = resolveTag(for: profile, hostID: hostID) else {
            return nil
        }
        let cleanedHostLabel = hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanedHostID = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fallbackServerName = profile.name.trimmingCharacters(in: .whitespacesAndNewlines)

        let label: String
        if !cleanedHostLabel.isEmpty {
            label = cleanedHostLabel
        } else if !cleanedHostID.isEmpty && profile.hostColorTags[cleanedHostID] != nil {
            label = cleanedHostID
        } else if !fallbackServerName.isEmpty {
            label = fallbackServerName
        } else {
            label = tag.displayName
        }
        return HostColorBadgeInfo(tag: tag, label: label)
    }
}
