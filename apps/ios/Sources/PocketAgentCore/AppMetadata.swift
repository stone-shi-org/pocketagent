import Foundation

/// Shared build version, git commit SHA, and build timestamp metadata read from
/// the app bundle's `Info.plist` (PA-464).
///
/// `CFBundleShortVersionString` and `CFBundleVersion` remain strictly
/// Apple-compliant for SideStore, Xcode, and TestFlight validation, while
/// `PocketAgentGitSha` (7-char short SHA, fallback `"dev"`) and
/// `PocketAgentBuildTime` (canonical UTC `YYYY-MM-DD HH:mm UTC` or ISO-8601
/// `YYYY-MM-DDTHH:mm:ssZ`) are injected via Xcode build settings / scripts and
/// formatted in the device's local timezone at runtime.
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

    /// Build timestamp formatted in the device's current local timezone
    /// (e.g. `"2027-01-01 07:44 PST"`), or `nil` when absent/unexpanded.
    public static var buildTime: String? {
        buildTime(from: Bundle.main.infoDictionary, timeZone: .autoupdatingCurrent)
    }

    /// Formatted version string shown in Server Switcher, Diagnostics, and About:
    /// e.g. `"0.1.0 (c658852 · 2027-01-01 07:44 PST)"` or `"0.1.0 (dev)"`.
    public static var displayVersion: String {
        displayVersion(from: Bundle.main.infoDictionary, timeZone: .autoupdatingCurrent)
    }

    /// Parenthesized detail portion for macOS's standard About panel `.version` field:
    /// e.g. `"c658852 · 2027-01-01 07:44 PST"` or `"dev"`.
    public static var aboutVersionDetail: String {
        aboutVersionDetail(from: Bundle.main.infoDictionary, timeZone: .autoupdatingCurrent)
    }

    public static func shortVersion(from info: [String: Any]?) -> String {
        normalizeShortVersion(info?["CFBundleShortVersionString"] as? String)
    }

    public static func gitSha(from info: [String: Any]?) -> String {
        normalizeGitSha(info?[gitShaInfoKey] as? String)
    }

    public static func buildTime(
        from info: [String: Any]?,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> String? {
        formatBuildTime(info?[buildTimeInfoKey] as? String, in: timeZone)
    }

    public static func displayVersion(
        from info: [String: Any]?,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> String {
        formatDisplayVersion(
            shortVersion: shortVersion(from: info),
            gitSha: gitSha(from: info),
            buildTime: info?[buildTimeInfoKey] as? String,
            timeZone: timeZone
        )
    }

    public static func aboutVersionDetail(
        from info: [String: Any]?,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> String {
        formatAboutVersionDetail(
            gitSha: gitSha(from: info),
            buildTime: info?[buildTimeInfoKey] as? String,
            timeZone: timeZone
        )
    }

    public static func formatDisplayVersion(
        shortVersion: String?,
        gitSha: String?,
        buildTime: String?,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> String {
        let ver = normalizeShortVersion(shortVersion)
        let detail = formatAboutVersionDetail(gitSha: gitSha, buildTime: buildTime, timeZone: timeZone)
        return "\(ver) (\(detail))"
    }

    public static func formatAboutVersionDetail(
        gitSha: String?,
        buildTime: String?,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> String {
        let sha = normalizeGitSha(gitSha)
        if let time = formatBuildTime(buildTime, in: timeZone) {
            return "\(sha) · \(time)"
        }
        return sha
    }

    /// Parses a build-time UTC timestamp (`YYYY-MM-DD HH:mm UTC` or ISO-8601) and
    /// converts it into `timeZone` as `YYYY-MM-DD HH:mm <TZ>`. If the input is a
    /// safe non-UTC custom string that cannot be parsed as a UTC instant, returns
    /// the normalized string as-is.
    public static func formatBuildTime(
        _ raw: String?,
        in timeZone: TimeZone = .autoupdatingCurrent
    ) -> String? {
        guard let normalized = normalizeBuildTime(raw) else { return nil }
        guard let parsedDate = parseUtcBuildTimestamp(normalized) else {
            return normalized
        }

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd HH:mm"

        let datePart = formatter.string(from: parsedDate)
        let tzPart = formatTimeZoneSuffix(timeZone, at: parsedDate)
        return "\(datePart) \(tzPart)"
    }

    public static func parseUtcBuildTimestamp(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.hasSuffix(" UTC") {
            let parser = DateFormatter()
            parser.locale = Locale(identifier: "en_US_POSIX")
            parser.calendar = Calendar(identifier: .gregorian)
            parser.timeZone = TimeZone(secondsFromGMT: 0)
            parser.dateFormat = "yyyy-MM-dd HH:mm 'UTC'"
            if let date = parser.date(from: trimmed) {
                return date
            }
        }

        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        if let date = iso.date(from: trimmed) {
            return date
        }
        return nil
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

    private static func formatTimeZoneSuffix(_ timeZone: TimeZone, at date: Date) -> String {
        let id = timeZone.identifier
        if id == "UTC" || id == "Etc/UTC" || id == "GMT" || id == "Etc/GMT" {
            return "UTC"
        }
        if let abbrev = timeZone.abbreviation(for: date),
           DiagnosticsSanitizer.isValidTimeZoneSuffix(abbrev) {
            return abbrev
        }
        let totalSeconds = timeZone.secondsFromGMT(for: date)
        if totalSeconds == 0 {
            return "UTC"
        }
        let sign = totalSeconds >= 0 ? "+" : "-"
        let absMinutes = abs(totalSeconds) / 60
        let hours = absMinutes / 60
        let minutes = absMinutes % 60
        if minutes == 0 {
            return "GMT\(sign)\(hours)"
        }
        return String(format: "GMT%@%d:%02d", locale: Locale(identifier: "en_US_POSIX"), sign, hours, minutes)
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
            || s == "-" || s == "+" || s == ":" || s == " "
    }
}
