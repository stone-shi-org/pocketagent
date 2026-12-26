import Foundation

/// Closed set of opt-in AirPods/headphone spoken status cues (PA-356).
///
/// Privacy invariant: announcements use strictly fixed generic templates plus
/// an optional sanitized host display label — never reading out prompts, file
/// paths, shell commands, diffs, transcripts, or note text.
public enum SpokenCueKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case agentFinished = "agent-finished"
    case approvalNeeded = "approval-needed"
    case buildFailed = "build-failed"
    case buildPassed = "build-passed"
}

/// Platform-agnostic classification of `AVAudioSessionPortDescription.portType`
/// outputs so `SpokenCuePolicy` is 100% unit-testable in `PocketAgentCoreTests`.
public enum SpokenCueAudioRouteKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case headphones
    case bluetoothA2DP
    case bluetoothHFP
    case bluetoothLE
    case builtInSpeaker
    case builtInReceiver
    case carAudio
    case lineOut
    case airPlay
    case other

    /// Strictly true ONLY for connected wired headphones or Bluetooth headphone/earbud
    /// audio routes (`.headphones`, `.bluetoothA2DP`, `.bluetoothHFP`, `.bluetoothLE`).
    /// Never speaks over the phone's built-in speaker or receiver.
    public var isHeadphoneOrBluetooth: Bool {
        switch self {
        case .headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE:
            return true
        case .builtInSpeaker, .builtInReceiver, .carAudio, .lineOut, .airPlay, .other:
            return false
        }
    }
}

/// User preferences for AirPods / headphone spoken status announcements.
///
/// Both opt-in flags strictly default to `false` (OFF).
public struct SpokenCueSettings: Codable, Equatable, Hashable, Sendable {
    public var isEnabled: Bool
    public var allowWhileLocked: Bool

    public static let `default` = SpokenCueSettings(isEnabled: false, allowWhileLocked: false)

    public init(isEnabled: Bool = false, allowWhileLocked: Bool = false) {
        self.isEnabled = isEnabled
        self.allowWhileLocked = allowWhileLocked
    }
}

/// Validated `announceStatusCue` bridge or internal native status cue request.
public struct SpokenCueRequest: Codable, Equatable, Hashable, Sendable {
    public let kind: SpokenCueKind
    public let hostLabel: String?

    public init(kind: SpokenCueKind, hostLabel: String? = nil) {
        self.kind = kind
        self.hostLabel = hostLabel
    }
}

/// Explicit reason why a spoken status announcement was suppressed.
public enum SpokenCueSuppressionReason: String, Equatable, Hashable, Sendable {
    case disabledByOptIn
    case unauthenticated
    case appLocked
    case noHeadphoneRoute
    case activeVoiceLease
    case cooldownActive
}

/// Pure policy decision returned by `SpokenCuePolicy.evaluate(...)`.
public enum SpokenCueDecision: Equatable, Hashable, Sendable {
    case speak(text: String)
    case suppressed(SpokenCueSuppressionReason)

    public var spokenText: String? {
        if case .speak(let text) = self { return text }
        return nil
    }
}

/// Hard caps and strict key allowlist for `announceStatusCue` bridge messages.
public enum SpokenCueLimits {
    public static let maxHostLabelScalars = 40
    public static let maxHostLabelWords = 3
    public static let defaultCooldownSeconds: TimeInterval = 4.0

    public static let allowedBridgeKeys: Set<String> = [
        "type",
        "kind",
        "hostLabel",
    ]
}

/// Strict validator for incoming `announceStatusCue` JS->Swift bridge messages.
///
/// Rejects any extra fields (`command`, `prompt`, `body`, `text`, `message`,
/// `diff`, `path`, `transcript`, `note`, etc.) with `.disallowedField` so raw
/// user/agent text can never cross into the speech synthesizer.
public enum SpokenCueRequestValidator {
    public static func decode(from rawDict: [String: Any]) throws -> SpokenCueRequest {
        for key in rawDict.keys.sorted() where !SpokenCueLimits.allowedBridgeKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawKind = rawDict["kind"] as? String,
              let kind = SpokenCueKind(rawValue: rawKind) else {
            throw BridgeMessageError.invalidField("kind")
        }

        let hostLabel: String?
        if let rawHost = rawDict["hostLabel"], !(rawHost is NSNull) {
            guard let hostString = rawHost as? String else {
                throw BridgeMessageError.invalidField("hostLabel")
            }
            let trimmed = hostString.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                hostLabel = nil
            } else if let validated = SpokenCuePolicy.validateHostLabel(trimmed) {
                hostLabel = validated
            } else {
                throw BridgeMessageError.invalidField("hostLabel")
            }
        } else {
            hostLabel = nil
        }

        return SpokenCueRequest(kind: kind, hostLabel: hostLabel)
    }
}

/// Pure, Foundation-only policy governing opt-in AirPods / headphone spoken cues (PA-356).
///
/// Enforces:
/// 1. Default-OFF opt-in (`SpokenCueSettings.default.isEnabled == false`).
/// 2. Headphone / Bluetooth output route gating only (never built-in speaker).
/// 3. Immediate suppression whenever any voice/dictation audio lease is active.
/// 4. App Lock suppression unless the user explicitly opts into locked cues.
/// 5. Strictly fixed generic templates + validated short host display label —
///    rejecting shell commands, file paths, diffs, prompts, and secrets.
public enum SpokenCuePolicy {
    private static let forbiddenCommandPrefixes: [String] = [
        "rm ",
        "sudo ",
        "git ",
        "curl ",
        "wget ",
        "bash ",
        "sh ",
        "zsh ",
        "python ",
        "python3 ",
        "node ",
        "npm ",
        "pnpm ",
        "yarn ",
        "docker ",
        "kubectl ",
        "ssh ",
        "scp ",
        "chmod ",
        "chown ",
        "cat ",
        "grep ",
        "sed ",
        "awk ",
        "export ",
        "approve ",
        "run ",
        "delete ",
        "select ",
    ]

    private static let forbiddenSubstrings: [String] = [
        "/",
        "\\",
        "..",
        "+++",
        "---",
        "@@",
        "://",
        "$(",
        "`",
        ";",
        "|",
        "&",
        ">",
        "<",
        "=",
        "\"",
        "'",
        "{",
        "}",
        "[",
        "]",
        "(",
        ")",
        "-----begin",
        "bearer ",
    ]

    /// Validates and normalizes an optional host display label.
    ///
    /// Returns `nil` for anything resembling a shell command, file path, diff,
    /// multi-sentence prompt, secret/token, or disallowed punctuation so untrusted
    /// strings can NEVER be spoken aloud.
    public static func validateHostLabel(_ raw: String?) -> String? {
        guard let raw else { return nil }
        guard raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }

        let collapsed = raw
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .joined(separator: " ")
        guard !collapsed.isEmpty,
              collapsed.unicodeScalars.count <= SpokenCueLimits.maxHostLabelScalars else {
            return nil
        }

        let words = collapsed.split(separator: " ")
        guard words.count <= SpokenCueLimits.maxHostLabelWords else {
            return nil
        }

        // Reject shell metacharacters, paths, diffs, URLs, and secret markers.
        let lower = collapsed.lowercased()
        for forbidden in forbiddenSubstrings where lower.contains(forbidden) {
            return nil
        }
        for prefix in forbiddenCommandPrefixes where lower.hasPrefix(prefix) {
            return nil
        }
        if SpotlightRequestValidator.looksLikeSecret(collapsed) {
            return nil
        }

        // Allow only alphanumeric letters/digits, spaces, hyphens, underscores, and dots.
        let allowedPunctuation: Set<Unicode.Scalar> = [" ", "-", "_", "."]
        let isClean = collapsed.unicodeScalars.allSatisfy { scalar in
            CharacterSet.alphanumerics.contains(scalar) || allowedPunctuation.contains(scalar)
        }
        guard isClean else { return nil }

        // Require at least one letter or digit (reject pure punctuation like "---" or "...").
        guard collapsed.unicodeScalars.contains(where: { CharacterSet.alphanumerics.contains($0) }) else {
            return nil
        }

        return collapsed
    }

    /// Formats a strictly generic spoken announcement from the closed `SpokenCueKind`
    /// enum and optional validated host display label.
    ///
    /// Unsafe `hostLabel` values (commands, paths, prompts, secrets, diffs) are
    /// silently discarded so only the fixed generic template is ever spoken.
    public static func formatAnnouncement(
        kind: SpokenCueKind,
        hostLabel: String? = nil
    ) -> String {
        let safeHost = validateHostLabel(hostLabel)
        switch kind {
        case .agentFinished:
            if let safeHost {
                return "Agent finished on \(safeHost)"
            }
            return "Agent finished"
        case .approvalNeeded:
            if let safeHost {
                return "Approval needed on \(safeHost)"
            }
            return "Approval needed"
        case .buildFailed:
            return "Build failed"
        case .buildPassed:
            return "Build passed"
        }
    }

    /// True when at least one active audio output port is headphones or Bluetooth audio.
    public static func hasHeadphoneOrBluetoothRoute(_ outputRoutes: [SpokenCueAudioRouteKind]) -> Bool {
        outputRoutes.contains(where: \.isHeadphoneOrBluetooth)
    }

    /// Evaluates every opt-in, privacy, route, lease, lock, and cooldown gate.
    public static func evaluate(
        request: SpokenCueRequest,
        settings: SpokenCueSettings,
        outputRoutes: [SpokenCueAudioRouteKind],
        hasActiveVoiceLease: Bool,
        isLocked: Bool,
        isAuthenticated: Bool = true,
        now: Date = Date(),
        lastSpokenAtByKind: [SpokenCueKind: Date] = [:],
        cooldownSeconds: TimeInterval = SpokenCueLimits.defaultCooldownSeconds
    ) -> SpokenCueDecision {
        guard settings.isEnabled else {
            return .suppressed(.disabledByOptIn)
        }
        guard isAuthenticated else {
            return .suppressed(.unauthenticated)
        }
        guard AppLockPolicy.allowsSpokenCue(
            isLocked: isLocked,
            allowWhileLocked: settings.allowWhileLocked
        ) else {
            return .suppressed(.appLocked)
        }
        guard !hasActiveVoiceLease else {
            return .suppressed(.activeVoiceLease)
        }
        guard hasHeadphoneOrBluetoothRoute(outputRoutes) else {
            return .suppressed(.noHeadphoneRoute)
        }
        if cooldownSeconds > 0, let lastSpoken = lastSpokenAtByKind[request.kind] {
            let elapsed = now.timeIntervalSince(lastSpoken)
            if elapsed >= 0 && elapsed < cooldownSeconds {
                return .suppressed(.cooldownActive)
            }
        }
        let text = formatAnnouncement(kind: request.kind, hostLabel: request.hostLabel)
        return .speak(text: text)
    }
}
