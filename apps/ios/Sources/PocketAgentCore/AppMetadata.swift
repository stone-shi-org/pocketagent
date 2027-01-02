import Foundation

/// Shared build version, git commit SHA, and build timestamp metadata read from
/// the app bundle's `Info.plist` (PA-464).
///
/// `CFBundleShortVersionString` and `CFBundleVersion` remain strictly
/// Apple-compliant for SideStore, Xcode, and TestFlight validation, while
/// `PocketAgentGitSha` (7-char short SHA, fallback `"dev"`) and
/// `PocketAgentBuildTime` (UTC `YYYY-MM-DD HH:mm UTC`) are injected via Xcode
/// build settings / build scripts.
public enum AppMetadata {
    public static let defaultShortVersion = "0.1.0"
    public static let fallbackGitSha = "dev"
    public static let gitShaInfoKey = "PocketAgentGitSha"
    public static let buildTimeInfoKey = "PocketAgentBuildTime"

    public static var shortVersion: String {
        shortVersion(from: Bundle.main.infoDictionary)
    }

    public static var gitSha: String {
        gitSha(from: Bundle.main.infoDictionary)
    }

    public static var buildTime: String? {
        buildTime(from: Bundle.main.infoDictionary)
    }

    /// Formatted version string shown in Server Switcher, Diagnostics, and About:
    /// e.g. `"0.1.0 (c658852 · 2027-01-01 15:44 UTC)"` or `"0.1.0 (dev)"`.
    public static var displayVersion: String {
        displayVersion(from: Bundle.main.infoDictionary)
    }

    /// Parenthesized detail portion for macOS's standard About panel `.version` field:
    /// e.g. `"c658852 · 2027-01-01 15:44 UTC"` or `"dev"`.
    public static var aboutVersionDetail: String {
        aboutVersionDetail(from: Bundle.main.infoDictionary)
    }

    public static func shortVersion(from info: [String: Any]?) -> String {
        normalizeShortVersion(info?["CFBundleShortVersionString"] as? String)
    }

    public static func gitSha(from info: [String: Any]?) -> String {
        normalizeGitSha(info?[gitShaInfoKey] as? String)
    }

    public static func buildTime(from info: [String: Any]?) -> String? {
        normalizeBuildTime(info?[buildTimeInfoKey] as? String)
    }

    public static func displayVersion(from info: [String: Any]?) -> String {
        formatDisplayVersion(
            shortVersion: shortVersion(from: info),
            gitSha: gitSha(from: info),
            buildTime: buildTime(from: info)
        )
    }

    public static func aboutVersionDetail(from info: [String: Any]?) -> String {
        formatAboutVersionDetail(
            gitSha: gitSha(from: info),
            buildTime: buildTime(from: info)
        )
    }

    public static func formatDisplayVersion(
        shortVersion: String?,
        gitSha: String?,
        buildTime: String?
    ) -> String {
        let ver = normalizeShortVersion(shortVersion)
        let detail = formatAboutVersionDetail(gitSha: gitSha, buildTime: buildTime)
        return "\(ver) (\(detail))"
    }

    public static func formatAboutVersionDetail(
        gitSha: String?,
        buildTime: String?
    ) -> String {
        let sha = normalizeGitSha(gitSha)
        if let time = normalizeBuildTime(buildTime) {
            return "\(sha) · \(time)"
        }
        return sha
    }

    public static func normalizeShortVersion(_ raw: String?) -> String {
        guard let raw else { return defaultShortVersion }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !containsUnexpandedPlaceholder(trimmed),
              trimmed.count <= 32,
              trimmed.unicodeScalars.allSatisfy(isVersionScalar) else {
            return defaultShortVersion
        }
        return trimmed
    }

    public static func normalizeGitSha(_ raw: String?) -> String {
        guard let raw else { return fallbackGitSha }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !containsUnexpandedPlaceholder(trimmed) else {
            return fallbackGitSha
        }
        // Normalize any 7..40-char hex git revision down to its canonical 7-char lowercase form.
        if (7...40).contains(trimmed.count),
           trimmed.unicodeScalars.allSatisfy(isHexScalar) {
            return String(trimmed.lowercased().prefix(7))
        }
        guard trimmed.count <= 16,
              trimmed.unicodeScalars.allSatisfy(isSafeShaScalar) else {
            return fallbackGitSha
        }
        return trimmed
    }

    public static func normalizeBuildTime(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !containsUnexpandedPlaceholder(trimmed),
              trimmed.count <= 32,
              !DiagnosticsSanitizer.containsSensitivePattern(trimmed),
              trimmed.unicodeScalars.allSatisfy(isBuildTimeScalar) else {
            return nil
        }
        return trimmed
    }

    private static func containsUnexpandedPlaceholder(_ value: String) -> Bool {
        value.contains("$(") || value.contains("${")
    }

    private static func isHexScalar(_ s: Unicode.Scalar) -> Bool {
        (s.value >= 0x30 && s.value <= 0x39)
            || (s.value >= 0x41 && s.value <= 0x46)
            || (s.value >= 0x61 && s.value <= 0x66)
    }

    private static func isVersionScalar(_ s: Unicode.Scalar) -> Bool {
        (s.value >= 0x30 && s.value <= 0x39)
            || (s.value >= 0x41 && s.value <= 0x5a)
            || (s.value >= 0x61 && s.value <= 0x7a)
            || s == "." || s == "-" || s == "_" || s == "+"
    }

    private static func isSafeShaScalar(_ s: Unicode.Scalar) -> Bool {
        (s.value >= 0x30 && s.value <= 0x39)
            || (s.value >= 0x41 && s.value <= 0x5a)
            || (s.value >= 0x61 && s.value <= 0x7a)
            || s == "-" || s == "_" || s == "."
    }

    private static func isBuildTimeScalar(_ s: Unicode.Scalar) -> Bool {
        (s.value >= 0x30 && s.value <= 0x39)
            || (s.value >= 0x41 && s.value <= 0x5a)
            || (s.value >= 0x61 && s.value <= 0x7a)
            || s == "-" || s == ":" || s == " "
    }
}
