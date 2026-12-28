import Foundation

// MARK: - Limits, Privacy Bounds & Protocol Constants

/// Hard wire limits and privacy caps shared between iPhone (`PocketAgentCore`)
/// and Apple Watch (`PocketAgentWatchCore`).
///
/// Privacy invariant: ONLY counts, reachability, opaque IDs, closed enums, and
/// short sanitized labels ever cross `WatchConnectivity` — NEVER terminal logs,
/// chat transcripts, raw shell commands, file bodies, session cookies, tokens,
/// or Keychain secrets.
public enum WatchCompanionLimits {
    public static let protocolVersion = 1
    public static let maxEnvelopeBytes = 16 * 1024
    public static let maxPendingApprovalCards = 12
    public static let maxOpaqueIDLength = 128
    public static let maxServerLabelLength = 48
    public static let maxHostLabelLength = 48
    public static let maxCount = 999
    public static let maxVoiceNoteCodePoints = 2_000
    public static let minNonceLength = 8
    public static let maxNonceLength = 64
    public static let maxMessageLength = 120

    /// Maximum age for a wrist Approve/Deny request before the iPhone rejects it as expired.
    public static let approvalActionTTLSeconds: TimeInterval = 120
    /// Maximum age for a wrist voice capture request before the iPhone rejects it as expired.
    public static let voiceCaptureTTLSeconds: TimeInterval = 300
    /// Forward clock-skew tolerance between Watch and iPhone.
    public static let maxClockSkewForwardSeconds: TimeInterval = 30

    public static let maxReplayCacheEntries = 256
    public static let replayRetentionSeconds: TimeInterval = 600

    public static let watchComplicationKind = "com.shifamily.pocketagent.watch.complication"
    public static let watchAppGroupSuiteName = "group.com.shifamily.pocketagent"
    public static let complicationSnapshotFileName = "watch-complication-snapshot.json"
    public static let fallbackDirectoryName = "PocketAgentWatchShared"

    public static let envelopeKeys: Set<String> = ["v", "type", "payload"]

    public static let summaryPayloadKeys: Set<String> = [
        "reachability",
        "serverLabel",
        "pendingApprovalsCount",
        "runningAgentsCount",
        "codingAgentsCount",
        "pocketAgentsCount",
        "onlineHosts",
        "totalHosts",
        "pendingApprovals",
        "updatedAtEpochSec",
    ]

    public static let pendingApprovalCardKeys: Set<String> = [
        "approvalId",
        "agentKind",
        "hostLabel",
        "createdAtEpochSec",
    ]

    public static let requestSyncPayloadKeys: Set<String> = [
        "requestedAtEpochSec",
    ]

    public static let approvalDecisionRequestKeys: Set<String> = [
        "approvalId",
        "decision",
        "nonce",
        "sentAtEpochSec",
    ]

    public static let approvalDecisionResponseKeys: Set<String> = [
        "approvalId",
        "nonce",
        "status",
        "message",
    ]

    public static let voiceCaptureRequestKeys: Set<String> = [
        "nonce",
        "destination",
        "text",
        "sentAtEpochSec",
    ]

    public static let voiceCaptureResponseKeys: Set<String> = [
        "nonce",
        "status",
        "destination",
        "message",
    ]
}

// MARK: - Closed Enums

/// Reachability & security posture mirrored from iPhone to Apple Watch.
/// Mirrors `WidgetReachability` counts-only privacy rules.
public enum WatchReachability: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case online
    case degraded
    case offline
    case unauthenticated
    case unconfigured
    case locked

    public var shortLabel: String {
        switch self {
        case .online: return "Online"
        case .degraded: return "Partial"
        case .offline: return "Offline"
        case .unauthenticated: return "Sign in"
        case .unconfigured: return "Set up"
        case .locked: return "Locked"
        }
    }

    /// Restricted states MUST hide counts and clear all pending approval cards.
    public var isRestricted: Bool {
        switch self {
        case .locked, .unauthenticated, .unconfigured:
            return true
        case .online, .degraded, .offline:
            return false
        }
    }
}

/// Closed generic agent category shown on wrist approval cards.
/// Never carries dynamic command text, tool names, or prompts.
public enum WatchAgentKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case coding
    case pocket

    public var displayLabel: String {
        switch self {
        case .coding: return "Coding Agent"
        case .pocket: return "Pocket Agent"
        }
    }

    public var systemImage: String {
        switch self {
        case .coding: return "terminal"
        case .pocket: return "sparkles"
        }
    }
}

/// Explicit wrist decision chosen on the approval detail confirmation screen.
public enum WatchApprovalDecision: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case allow
    case deny

    public var actionLabel: String {
        switch self {
        case .allow: return "Allow"
        case .deny: return "Deny"
        }
    }
}

/// Outcome returned by the iPhone after processing a wrist Approve/Deny request.
public enum WatchApprovalResultStatus: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case resolved
    case alreadyResolved = "already_resolved"
    case expired
    case duplicate
    case refusedLocked = "refused_locked"
    case refusedSignedOut = "refused_signed_out"
    case refusedRequiresInApp = "refused_requires_in_app"
    case error

    /// Whether the watch may remove the card from its local pending list.
    public var clearsPendingCardLocally: Bool {
        switch self {
        case .resolved, .alreadyResolved, .expired:
            return true
        case .duplicate, .refusedLocked, .refusedSignedOut, .refusedRequiresInApp, .error:
            return false
        }
    }

    public var isSuccess: Bool {
        self == .resolved || self == .alreadyResolved
    }
}

/// Closed allowlist of Notes destinations supported by wrist voice dictation.
public enum WatchCaptureDestination: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case dailyNote = "daily_note"
    case inboxNote = "inbox_note"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .dailyNote: return "Daily Note"
        case .inboxNote: return "Inbox"
        }
    }

    public var systemImage: String {
        switch self {
        case .dailyNote: return "calendar"
        case .inboxNote: return "tray.and.arrow.down"
        }
    }
}

/// Outcome returned by the iPhone after processing a wrist voice dictation note.
public enum WatchVoiceCaptureResultStatus: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case queued
    case deduplicated
    case refusedLocked = "refused_locked"
    case refusedSignedOut = "refused_signed_out"
    case invalid
    case error

    public var isSuccess: Bool {
        self == .queued || self == .deduplicated
    }
}

/// Closed message-type enum for versioned `WatchConnectivity` envelopes.
public enum WatchMessageType: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case summarySync = "summary_sync"
    case requestSync = "request_sync"
    case approvalDecisionRequest = "approval_decision_request"
    case approvalDecisionResponse = "approval_decision_response"
    case voiceCaptureRequest = "voice_capture_request"
    case voiceCaptureResponse = "voice_capture_response"
}

// MARK: - Privacy Sanitizer & Surrogate-Safe Truncation

/// Enforces strict opaque-ID, code-point truncation, and secret/command rejection
/// rules for all data crossing the iPhone <-> Watch link.
public enum WatchPrivacySanitizer {
    private static let secretSubstrings: [String] = [
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
        "bearer ",
        "cookie:",
        "authorization:",
        "-----begin ",
        "sk-",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "akia",
        "token=",
        "password=",
        "passwd=",
        "secret=",
        "apikey=",
        "api_key=",
    ]

    private static let commandOrPathSubstrings: [String] = [
        "sudo ",
        "rm -rf",
        "rm -f",
        "chmod ",
        "chown ",
        "curl ",
        "wget ",
        "bash -c",
        "sh -c",
        "zsh -c",
        "python -c",
        "node -e",
        "&&",
        "||",
        "| ",
        "$(",
        "`",
        "; ",
        ">/",
        ">>",
        "/etc/",
        "/var/",
        "/usr/",
        "/bin/",
        "/sbin/",
        "/home/",
        "/users/",
        "/root/",
        "/tmp/",
        "~/",
        "c:\\",
    ]

    /// Truncates strictly by Unicode scalar (code point), guaranteeing that
    /// multi-scalar / supplementary-plane characters (such as emoji) NEVER
    /// split into lone UTF-16 surrogates.
    public static func truncateByCodePoints(_ input: String, maxCodePoints: Int) -> String {
        guard maxCodePoints > 0 else { return "" }
        var scalars = String.UnicodeScalarView()
        var count = 0
        for scalar in input.unicodeScalars {
            if count >= maxCodePoints { break }
            scalars.append(scalar)
            count += 1
        }
        return String(scalars)
    }

    public static func codePointCount(_ input: String) -> Int {
        input.unicodeScalars.count
    }

    public static func isValidOpaqueID(_ raw: String, maxLength: Int = WatchCompanionLimits.maxOpaqueIDLength) -> Bool {
        let count = raw.unicodeScalars.count
        guard count > 0, count <= maxLength, raw != ".", raw != ".." else {
            return false
        }
        return raw.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 0x30 && v <= 0x39) // 0-9
                || (v >= 0x41 && v <= 0x5A) // A-Z
                || (v >= 0x61 && v <= 0x7A) // a-z
                || v == 0x2D // -
                || v == 0x2E // .
                || v == 0x3A // :
                || v == 0x5F // _
        }
    }

    public static func isValidNonce(_ raw: String) -> Bool {
        let count = raw.unicodeScalars.count
        guard count >= WatchCompanionLimits.minNonceLength,
              count <= WatchCompanionLimits.maxNonceLength else {
            return false
        }
        return isValidOpaqueID(raw, maxLength: WatchCompanionLimits.maxNonceLength)
    }

    /// Detects strings resembling PocketAgent credentials, JWTs, API keys, HTTP
    /// auth headers, shell commands, or raw filesystem paths.
    public static func looksLikeSecretOrCommand(_ raw: String) -> Bool {
        let lower = raw.lowercased()
        for needle in secretSubstrings where lower.contains(needle) {
            return true
        }
        for needle in commandOrPathSubstrings where lower.contains(needle) {
            return true
        }
        // Reject JWT-shaped tokens (`eyJ<base64>.<base64>.<base64>`).
        if lower.contains("eyj") {
            let parts = raw.split(separator: ".")
            if parts.count == 3, parts.allSatisfy({ $0.count >= 8 }) {
                return true
            }
        }
        // Reject raw URLs with embedded credentials (`://user:pass@`).
        if lower.contains("://") && lower.contains("@") {
            return true
        }
        // Reject raw newlines/control characters inside short labels.
        if raw.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) }) {
            return true
        }
        return false
    }

    /// Sanitizes an outbound server or host display label for Watch display.
    /// Falls back to `fallback` if empty or secret/command-like.
    public static func sanitizeLabel(
        _ raw: String?,
        fallback: String,
        maxCodePoints: Int
    ) -> String {
        guard let raw else { return fallback }
        let cleanedScalars = raw.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
        }
        let trimmed = String(String.UnicodeScalarView(cleanedScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !looksLikeSecretOrCommand(trimmed) else {
            return fallback
        }
        let truncated = truncateByCodePoints(trimmed, maxCodePoints: maxCodePoints)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return truncated.isEmpty ? fallback : truncated
    }

    /// Sanitizes a short status/error message for Watch UI feedback.
    public static func sanitizeMessage(_ raw: String, fallback: String = "Done") -> String {
        let cleanedScalars = raw.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
        }
        let trimmed = String(String.UnicodeScalarView(cleanedScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !looksLikeSecretOrCommand(trimmed) else {
            return fallback
        }
        let truncated = truncateByCodePoints(trimmed, maxCodePoints: WatchCompanionLimits.maxMessageLength)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return truncated.isEmpty ? fallback : truncated
    }

    /// Sanitizes dictated text for wrist voice capture: removes disallowed control
    /// characters (keeping `\n` and `\t`), normalizes CRLF, trims surrounding
    /// whitespace, and truncates safely by Unicode code point.
    public static func sanitizeVoiceNoteText(
        _ raw: String,
        maxCodePoints: Int = WatchCompanionLimits.maxVoiceNoteCodePoints
    ) -> String? {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let filtered = normalized.unicodeScalars.filter { scalar in
            if scalar == "\n" || scalar == "\t" { return true }
            return !CharacterSet.controlCharacters.contains(scalar)
        }
        let trimmed = String(String.UnicodeScalarView(filtered))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let truncated = truncateByCodePoints(trimmed, maxCodePoints: maxCodePoints)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return truncated.isEmpty ? nil : truncated
    }

    /// Generates an opaque random nonce for Watch -> iPhone replay protection.
    public static func makeNonce() -> String {
        "w-\(UUID().uuidString.lowercased())"
    }
}

// MARK: - Wire Payloads

/// Minimal pending-approval card sent to Apple Watch.
///
/// Privacy invariant: carries ONLY opaque `approvalId`, closed `agentKind`,
/// sanitized `hostLabel`, and `createdAtEpochSec`. Never includes `sessionId`,
/// `serverId`, URLs, tool names, shell commands, diffs, prompts, or file bodies.
public struct WatchPendingApprovalCard: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String { approvalId }

    public let approvalId: String
    public let agentKind: WatchAgentKind
    public let hostLabel: String
    public let createdAtEpochSec: Int64

    public init(
        approvalId: String,
        agentKind: WatchAgentKind,
        hostLabel: String,
        createdAtEpochSec: Int64
    ) {
        self.approvalId = approvalId
        self.agentKind = agentKind
        self.hostLabel = WatchPrivacySanitizer.sanitizeLabel(
            hostLabel,
            fallback: "Server",
            maxCodePoints: WatchCompanionLimits.maxHostLabelLength
        )
        self.createdAtEpochSec = max(0, createdAtEpochSec)
    }

    public var createdAt: Date {
        Date(timeIntervalSince1970: TimeInterval(createdAtEpochSec))
    }

    /// Short non-sensitive identifier suffix shown on the detail confirmation screen.
    public var shortOpaqueTag: String {
        let suffix = approvalId.suffix(6)
        return "#\(suffix)"
    }
}

/// Counts-only summary + sanitized pending approval cards relayed from iPhone to Watch.
public struct WatchSummaryPayload: Codable, Equatable, Hashable, Sendable {
    public let reachability: WatchReachability
    public let serverLabel: String
    public let pendingApprovalsCount: Int
    public let runningAgentsCount: Int
    public let codingAgentsCount: Int
    public let pocketAgentsCount: Int
    public let onlineHosts: Int
    public let totalHosts: Int
    public let pendingApprovals: [WatchPendingApprovalCard]
    public let updatedAtEpochSec: Int64

    public init(
        reachability: WatchReachability,
        serverLabel: String,
        pendingApprovalsCount: Int = 0,
        runningAgentsCount: Int = 0,
        codingAgentsCount: Int = 0,
        pocketAgentsCount: Int = 0,
        onlineHosts: Int = 0,
        totalHosts: Int = 0,
        pendingApprovals: [WatchPendingApprovalCard] = [],
        updatedAtEpochSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) {
        self.reachability = reachability
        if reachability == .locked || reachability == .unconfigured {
            self.serverLabel = "PocketAgent"
        } else {
            self.serverLabel = WatchPrivacySanitizer.sanitizeLabel(
                serverLabel,
                fallback: "PocketAgent",
                maxCodePoints: WatchCompanionLimits.maxServerLabelLength
            )
        }
        if reachability.isRestricted {
            self.pendingApprovalsCount = 0
            self.runningAgentsCount = 0
            self.codingAgentsCount = 0
            self.pocketAgentsCount = 0
            self.onlineHosts = 0
            self.totalHosts = 0
            self.pendingApprovals = []
        } else {
            self.pendingApprovalsCount = min(WatchCompanionLimits.maxCount, max(0, pendingApprovalsCount))
            self.runningAgentsCount = min(WatchCompanionLimits.maxCount, max(0, runningAgentsCount))
            self.codingAgentsCount = min(WatchCompanionLimits.maxCount, max(0, codingAgentsCount))
            self.pocketAgentsCount = min(WatchCompanionLimits.maxCount, max(0, pocketAgentsCount))
            self.onlineHosts = min(WatchCompanionLimits.maxCount, max(0, onlineHosts))
            self.totalHosts = min(WatchCompanionLimits.maxCount, max(0, totalHosts))
            var deduped: [WatchPendingApprovalCard] = []
            var seen: Set<String> = []
            for card in pendingApprovals {
                guard seen.insert(card.approvalId).inserted else { continue }
                deduped.append(card)
                if deduped.count >= WatchCompanionLimits.maxPendingApprovalCards {
                    break
                }
            }
            self.pendingApprovals = deduped
        }
        self.updatedAtEpochSec = max(0, updatedAtEpochSec)
    }

    public var updatedAt: Date {
        Date(timeIntervalSince1970: TimeInterval(updatedAtEpochSec))
    }

    public static func locked(at now: Date = Date()) -> WatchSummaryPayload {
        WatchSummaryPayload(
            reachability: .locked,
            serverLabel: "PocketAgent",
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
    }

    public static func unconfigured(at now: Date = Date()) -> WatchSummaryPayload {
        WatchSummaryPayload(
            reachability: .unconfigured,
            serverLabel: "PocketAgent",
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
    }

    public static func unauthenticated(serverLabel: String = "PocketAgent", at now: Date = Date()) -> WatchSummaryPayload {
        WatchSummaryPayload(
            reachability: .unauthenticated,
            serverLabel: serverLabel,
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
    }

    public static func offline(serverLabel: String = "PocketAgent", at now: Date = Date()) -> WatchSummaryPayload {
        WatchSummaryPayload(
            reachability: .offline,
            serverLabel: serverLabel,
            updatedAtEpochSec: Int64(now.timeIntervalSince1970)
        )
    }
}

/// Watch -> iPhone request asking for a fresh summary sync.
public struct WatchSyncRequestPayload: Codable, Equatable, Hashable, Sendable {
    public let requestedAtEpochSec: Int64

    public init(requestedAtEpochSec: Int64 = Int64(Date().timeIntervalSince1970)) {
        self.requestedAtEpochSec = max(0, requestedAtEpochSec)
    }
}

/// Watch -> iPhone explicit Allow/Deny request from the confirmation screen.
public struct WatchApprovalDecisionRequest: Codable, Equatable, Hashable, Sendable {
    public let approvalId: String
    public let decision: WatchApprovalDecision
    public let nonce: String
    public let sentAtEpochSec: Int64

    public init(
        approvalId: String,
        decision: WatchApprovalDecision,
        nonce: String = WatchPrivacySanitizer.makeNonce(),
        sentAtEpochSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) {
        self.approvalId = approvalId
        self.decision = decision
        self.nonce = nonce
        self.sentAtEpochSec = max(0, sentAtEpochSec)
    }

    public var sentAt: Date {
        Date(timeIntervalSince1970: TimeInterval(sentAtEpochSec))
    }
}

/// iPhone -> Watch resolution response for a wrist Allow/Deny request.
public struct WatchApprovalDecisionResponse: Codable, Equatable, Hashable, Sendable {
    public let approvalId: String
    public let nonce: String
    public let status: WatchApprovalResultStatus
    public let message: String

    public init(
        approvalId: String,
        nonce: String,
        status: WatchApprovalResultStatus,
        message: String
    ) {
        self.approvalId = approvalId
        self.nonce = nonce
        self.status = status
        self.message = WatchPrivacySanitizer.sanitizeMessage(message, fallback: status.rawValue)
    }
}

/// Watch -> iPhone dictated voice note request destined for Daily Note or Inbox.
public struct WatchVoiceCaptureRequest: Codable, Equatable, Hashable, Sendable {
    public let nonce: String
    public let destination: WatchCaptureDestination
    public let text: String
    public let sentAtEpochSec: Int64

    public init(
        nonce: String = WatchPrivacySanitizer.makeNonce(),
        destination: WatchCaptureDestination = .dailyNote,
        text: String,
        sentAtEpochSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) {
        self.nonce = nonce
        self.destination = destination
        self.text = text
        self.sentAtEpochSec = max(0, sentAtEpochSec)
    }

    /// Creates a surrogate-safe, code-point-bounded request from raw dictated text.
    /// Returns `nil` when `rawText` has no non-whitespace characters.
    public static func sanitized(
        rawText: String,
        destination: WatchCaptureDestination = .dailyNote,
        nonce: String = WatchPrivacySanitizer.makeNonce(),
        sentAt: Date = Date()
    ) -> WatchVoiceCaptureRequest? {
        guard let clean = WatchPrivacySanitizer.sanitizeVoiceNoteText(rawText) else {
            return nil
        }
        return WatchVoiceCaptureRequest(
            nonce: nonce,
            destination: destination,
            text: clean,
            sentAtEpochSec: Int64(sentAt.timeIntervalSince1970)
        )
    }

    public var sentAt: Date {
        Date(timeIntervalSince1970: TimeInterval(sentAtEpochSec))
    }
}

/// iPhone -> Watch response confirming enqueue/refusal/error for a wrist voice note.
public struct WatchVoiceCaptureResponse: Codable, Equatable, Hashable, Sendable {
    public let nonce: String
    public let status: WatchVoiceCaptureResultStatus
    public let destination: WatchCaptureDestination
    public let message: String

    public init(
        nonce: String,
        status: WatchVoiceCaptureResultStatus,
        destination: WatchCaptureDestination,
        message: String
    ) {
        self.nonce = nonce
        self.status = status
        self.destination = destination
        self.message = WatchPrivacySanitizer.sanitizeMessage(message, fallback: status.rawValue)
    }
}

/// Closed union of validated versioned WatchConnectivity messages.
public enum WatchWireMessage: Equatable, Hashable, Sendable {
    case summarySync(WatchSummaryPayload)
    case requestSync(WatchSyncRequestPayload)
    case approvalDecisionRequest(WatchApprovalDecisionRequest)
    case approvalDecisionResponse(WatchApprovalDecisionResponse)
    case voiceCaptureRequest(WatchVoiceCaptureRequest)
    case voiceCaptureResponse(WatchVoiceCaptureResponse)

    public var messageType: WatchMessageType {
        switch self {
        case .summarySync: return .summarySync
        case .requestSync: return .requestSync
        case .approvalDecisionRequest: return .approvalDecisionRequest
        case .approvalDecisionResponse: return .approvalDecisionResponse
        case .voiceCaptureRequest: return .voiceCaptureRequest
        case .voiceCaptureResponse: return .voiceCaptureResponse
        }
    }
}

/// Errors thrown by `WatchMessageCodec` on malformed, oversized, or disallowed wire payloads.
public enum WatchMessageCodecError: Error, Equatable, LocalizedError, Sendable {
    case envelopeTooLarge(byteCount: Int, maxBytes: Int)
    case invalidJSON
    case unsupportedVersion(Int?)
    case unknownMessageType(String?)
    case disallowedField(String)
    case invalidField(String)
    case oversizedField(String)
    case unsafeContent(String)

    public var errorDescription: String? {
        switch self {
        case .envelopeTooLarge(let bytes, let maxBytes):
            return "Watch payload exceeds \(maxBytes) bytes (\(bytes))."
        case .invalidJSON:
            return "Invalid WatchConnectivity JSON envelope."
        case .unsupportedVersion(let version):
            return "Unsupported Watch protocol version: \(version.map(String.init) ?? "missing")."
        case .unknownMessageType(let raw):
            return "Unknown Watch message type: \(raw ?? "missing")."
        case .disallowedField(let key):
            return "Disallowed field in Watch message: \(key)."
        case .invalidField(let key):
            return "Invalid field in Watch message: \(key)."
        case .oversizedField(let key):
            return "Oversized field in Watch message: \(key)."
        case .unsafeContent(let key):
            return "Rejected unsafe/secret-like content in Watch field: \(key)."
        }
    }
}

/// Result of decoding a Watch wire message, including how many invalid per-item
/// pending-approval entries were skipped without failing the whole summary payload.
public struct WatchDecodedEnvelope: Equatable, Sendable {
    public let version: Int
    public let message: WatchWireMessage
    public let skippedApprovalCards: Int

    public init(version: Int, message: WatchWireMessage, skippedApprovalCards: Int = 0) {
        self.version = version
        self.message = message
        self.skippedApprovalCards = max(0, skippedApprovalCards)
    }
}

// MARK: - Strict Versioned Codec

/// Encodes and decodes versioned WatchConnectivity messages with:
/// - strict top-level key allowlist (`v`, `type`, `payload`)
/// - exact protocol version check (`v == 1`)
/// - closed `WatchMessageType` enum
/// - per-type closed payload key allowlist
/// - strict size/count/length bounds
/// - rejection of secrets/commands in labels and unexpected fields
/// - per-item validation for `pendingApprovals` (skipping malformed/unsafe entries
///   so one bad entry never drops valid siblings or summary counts)
public enum WatchMessageCodec {
    public static func encodeToData(_ message: WatchWireMessage) throws -> Data {
        let dict = try buildWireDictionary(for: message)
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]) else {
            throw WatchMessageCodecError.invalidJSON
        }
        guard data.count <= WatchCompanionLimits.maxEnvelopeBytes else {
            throw WatchMessageCodecError.envelopeTooLarge(
                byteCount: data.count,
                maxBytes: WatchCompanionLimits.maxEnvelopeBytes
            )
        }
        return data
    }

    public static func encodeToDictionary(_ message: WatchWireMessage) throws -> [String: Any] {
        let data = try encodeToData(message)
        guard let object = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = object as? [String: Any] else {
            throw WatchMessageCodecError.invalidJSON
        }
        return dict
    }

    public static func decode(from data: Data) throws -> WatchWireMessage {
        try decodeEnvelope(from: data).message
    }

    public static func decode(from dictionary: [String: Any]) throws -> WatchWireMessage {
        try decodeEnvelope(from: dictionary).message
    }

    public static func decodeEnvelope(from dictionary: [String: Any]) throws -> WatchDecodedEnvelope {
        guard JSONSerialization.isValidJSONObject(dictionary),
              let data = try? JSONSerialization.data(withJSONObject: dictionary, options: []) else {
            throw WatchMessageCodecError.invalidJSON
        }
        return try decodeEnvelope(from: data)
    }

    public static func decodeEnvelope(from data: Data) throws -> WatchDecodedEnvelope {
        guard data.count <= WatchCompanionLimits.maxEnvelopeBytes else {
            throw WatchMessageCodecError.envelopeTooLarge(
                byteCount: data.count,
                maxBytes: WatchCompanionLimits.maxEnvelopeBytes
            )
        }
        guard let rawObject = try? JSONSerialization.jsonObject(with: data, options: []),
              let envelope = rawObject as? [String: Any] else {
            throw WatchMessageCodecError.invalidJSON
        }

        try validateAllowedKeys(envelope, allowed: WatchCompanionLimits.envelopeKeys)

        guard let version = extractExactInt(envelope["v"]),
              version == WatchCompanionLimits.protocolVersion else {
            throw WatchMessageCodecError.unsupportedVersion(extractExactInt(envelope["v"]))
        }

        guard let rawType = envelope["type"] as? String,
              let messageType = WatchMessageType(rawValue: rawType) else {
            throw WatchMessageCodecError.unknownMessageType(envelope["type"] as? String)
        }

        guard let payload = envelope["payload"] as? [String: Any] else {
            throw WatchMessageCodecError.invalidField("payload")
        }

        switch messageType {
        case .summarySync:
            let (summary, skipped) = try decodeSummarySync(payload)
            return WatchDecodedEnvelope(
                version: version,
                message: .summarySync(summary),
                skippedApprovalCards: skipped
            )

        case .requestSync:
            let req = try decodeRequestSync(payload)
            return WatchDecodedEnvelope(version: version, message: .requestSync(req))

        case .approvalDecisionRequest:
            let req = try decodeApprovalDecisionRequest(payload)
            return WatchDecodedEnvelope(version: version, message: .approvalDecisionRequest(req))

        case .approvalDecisionResponse:
            let resp = try decodeApprovalDecisionResponse(payload)
            return WatchDecodedEnvelope(version: version, message: .approvalDecisionResponse(resp))

        case .voiceCaptureRequest:
            let req = try decodeVoiceCaptureRequest(payload)
            return WatchDecodedEnvelope(version: version, message: .voiceCaptureRequest(req))

        case .voiceCaptureResponse:
            let resp = try decodeVoiceCaptureResponse(payload)
            return WatchDecodedEnvelope(version: version, message: .voiceCaptureResponse(resp))
        }
    }

    // MARK: - Outbound serialization

    private static func buildWireDictionary(for message: WatchWireMessage) throws -> [String: Any] {
        let payloadDict: [String: Any]
        switch message {
        case .summarySync(let summary):
            let cards: [[String: Any]] = summary.pendingApprovals.prefix(WatchCompanionLimits.maxPendingApprovalCards).map { card in
                [
                    "approvalId": card.approvalId,
                    "agentKind": card.agentKind.rawValue,
                    "hostLabel": card.hostLabel,
                    "createdAtEpochSec": card.createdAtEpochSec,
                ]
            }
            payloadDict = [
                "reachability": summary.reachability.rawValue,
                "serverLabel": summary.serverLabel,
                "pendingApprovalsCount": summary.pendingApprovalsCount,
                "runningAgentsCount": summary.runningAgentsCount,
                "codingAgentsCount": summary.codingAgentsCount,
                "pocketAgentsCount": summary.pocketAgentsCount,
                "onlineHosts": summary.onlineHosts,
                "totalHosts": summary.totalHosts,
                "pendingApprovals": cards,
                "updatedAtEpochSec": summary.updatedAtEpochSec,
            ]

        case .requestSync(let req):
            payloadDict = [
                "requestedAtEpochSec": req.requestedAtEpochSec,
            ]

        case .approvalDecisionRequest(let req):
            guard WatchPrivacySanitizer.isValidOpaqueID(req.approvalId) else {
                throw WatchMessageCodecError.invalidField("approvalId")
            }
            guard WatchPrivacySanitizer.isValidNonce(req.nonce) else {
                throw WatchMessageCodecError.invalidField("nonce")
            }
            payloadDict = [
                "approvalId": req.approvalId,
                "decision": req.decision.rawValue,
                "nonce": req.nonce,
                "sentAtEpochSec": req.sentAtEpochSec,
            ]

        case .approvalDecisionResponse(let resp):
            guard WatchPrivacySanitizer.isValidOpaqueID(resp.approvalId) else {
                throw WatchMessageCodecError.invalidField("approvalId")
            }
            guard WatchPrivacySanitizer.isValidNonce(resp.nonce) else {
                throw WatchMessageCodecError.invalidField("nonce")
            }
            payloadDict = [
                "approvalId": resp.approvalId,
                "nonce": resp.nonce,
                "status": resp.status.rawValue,
                "message": resp.message,
            ]

        case .voiceCaptureRequest(let req):
            guard WatchPrivacySanitizer.isValidNonce(req.nonce) else {
                throw WatchMessageCodecError.invalidField("nonce")
            }
            guard WatchPrivacySanitizer.codePointCount(req.text) <= WatchCompanionLimits.maxVoiceNoteCodePoints else {
                throw WatchMessageCodecError.oversizedField("text")
            }
            let trimmed = req.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                throw WatchMessageCodecError.invalidField("text")
            }
            payloadDict = [
                "nonce": req.nonce,
                "destination": req.destination.rawValue,
                "text": req.text,
                "sentAtEpochSec": req.sentAtEpochSec,
            ]

        case .voiceCaptureResponse(let resp):
            guard WatchPrivacySanitizer.isValidNonce(resp.nonce) else {
                throw WatchMessageCodecError.invalidField("nonce")
            }
            payloadDict = [
                "nonce": resp.nonce,
                "status": resp.status.rawValue,
                "destination": resp.destination.rawValue,
                "message": resp.message,
            ]
        }

        return [
            "v": WatchCompanionLimits.protocolVersion,
            "type": message.messageType.rawValue,
            "payload": payloadDict,
        ]
    }

    // MARK: - Per-type strict decoders

    private static func decodeSummarySync(_ payload: [String: Any]) throws -> (WatchSummaryPayload, Int) {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.summaryPayloadKeys)

        guard let rawReach = payload["reachability"] as? String,
              let reachability = WatchReachability(rawValue: rawReach) else {
            throw WatchMessageCodecError.invalidField("reachability")
        }

        let serverLabel = try requireSafeLabel(
            payload["serverLabel"],
            field: "serverLabel",
            maxCodePoints: WatchCompanionLimits.maxServerLabelLength
        )

        let pendingCount = try requireBoundedInt(
            payload["pendingApprovalsCount"],
            field: "pendingApprovalsCount",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let runningCount = try requireBoundedInt(
            payload["runningAgentsCount"],
            field: "runningAgentsCount",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let codingCount = try requireBoundedInt(
            payload["codingAgentsCount"],
            field: "codingAgentsCount",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let pocketCount = try requireBoundedInt(
            payload["pocketAgentsCount"],
            field: "pocketAgentsCount",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let onlineHosts = try requireBoundedInt(
            payload["onlineHosts"],
            field: "onlineHosts",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let totalHosts = try requireBoundedInt(
            payload["totalHosts"],
            field: "totalHosts",
            min: 0,
            max: WatchCompanionLimits.maxCount
        )
        let updatedAt = try requireEpochSec(payload["updatedAtEpochSec"], field: "updatedAtEpochSec")

        guard let rawCards = payload["pendingApprovals"] as? [Any] else {
            throw WatchMessageCodecError.invalidField("pendingApprovals")
        }

        // Per-item validation: skip malformed, disallowed-key, oversized, or secret/command-like
        // cards rather than discarding the entire summary or valid sibling cards.
        var validCards: [WatchPendingApprovalCard] = []
        var seenIDs: Set<String> = []
        var skipped = 0
        for rawItem in rawCards {
            guard validCards.count < WatchCompanionLimits.maxPendingApprovalCards else {
                skipped += 1
                continue
            }
            if let card = decodePendingApprovalCard(rawItem),
               seenIDs.insert(card.approvalId).inserted {
                validCards.append(card)
            } else {
                skipped += 1
            }
        }

        let summary = WatchSummaryPayload(
            reachability: reachability,
            serverLabel: serverLabel,
            pendingApprovalsCount: pendingCount,
            runningAgentsCount: runningCount,
            codingAgentsCount: codingCount,
            pocketAgentsCount: pocketCount,
            onlineHosts: onlineHosts,
            totalHosts: totalHosts,
            pendingApprovals: validCards,
            updatedAtEpochSec: updatedAt
        )
        return (summary, skipped)
    }

    private static func decodePendingApprovalCard(_ raw: Any) -> WatchPendingApprovalCard? {
        guard let dict = raw as? [String: Any] else { return nil }
        for key in dict.keys where !WatchCompanionLimits.pendingApprovalCardKeys.contains(key) {
            return nil
        }
        guard let rawID = dict["approvalId"] as? String else { return nil }
        let approvalID = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard WatchPrivacySanitizer.isValidOpaqueID(approvalID) else { return nil }

        guard let rawKind = dict["agentKind"] as? String,
              let agentKind = WatchAgentKind(rawValue: rawKind) else {
            return nil
        }

        guard let hostLabel = try? requireSafeLabel(
            dict["hostLabel"],
            field: "hostLabel",
            maxCodePoints: WatchCompanionLimits.maxHostLabelLength
        ) else {
            return nil
        }

        guard let createdAt = try? requireEpochSec(
            dict["createdAtEpochSec"],
            field: "createdAtEpochSec"
        ) else {
            return nil
        }

        return WatchPendingApprovalCard(
            approvalId: approvalID,
            agentKind: agentKind,
            hostLabel: hostLabel,
            createdAtEpochSec: createdAt
        )
    }

    private static func decodeRequestSync(_ payload: [String: Any]) throws -> WatchSyncRequestPayload {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.requestSyncPayloadKeys)
        let requestedAt = try requireEpochSec(payload["requestedAtEpochSec"], field: "requestedAtEpochSec")
        return WatchSyncRequestPayload(requestedAtEpochSec: requestedAt)
    }

    private static func decodeApprovalDecisionRequest(
        _ payload: [String: Any]
    ) throws -> WatchApprovalDecisionRequest {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.approvalDecisionRequestKeys)

        guard let rawID = payload["approvalId"] as? String else {
            throw WatchMessageCodecError.invalidField("approvalId")
        }
        let approvalID = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard WatchPrivacySanitizer.isValidOpaqueID(approvalID) else {
            throw WatchMessageCodecError.invalidField("approvalId")
        }

        guard let rawDecision = payload["decision"] as? String,
              let decision = WatchApprovalDecision(rawValue: rawDecision) else {
            throw WatchMessageCodecError.invalidField("decision")
        }

        guard let rawNonce = payload["nonce"] as? String,
              WatchPrivacySanitizer.isValidNonce(rawNonce) else {
            throw WatchMessageCodecError.invalidField("nonce")
        }

        let sentAt = try requireEpochSec(payload["sentAtEpochSec"], field: "sentAtEpochSec")
        return WatchApprovalDecisionRequest(
            approvalId: approvalID,
            decision: decision,
            nonce: rawNonce,
            sentAtEpochSec: sentAt
        )
    }

    private static func decodeApprovalDecisionResponse(
        _ payload: [String: Any]
    ) throws -> WatchApprovalDecisionResponse {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.approvalDecisionResponseKeys)

        guard let rawID = payload["approvalId"] as? String,
              WatchPrivacySanitizer.isValidOpaqueID(rawID) else {
            throw WatchMessageCodecError.invalidField("approvalId")
        }

        guard let rawNonce = payload["nonce"] as? String,
              WatchPrivacySanitizer.isValidNonce(rawNonce) else {
            throw WatchMessageCodecError.invalidField("nonce")
        }

        guard let rawStatus = payload["status"] as? String,
              let status = WatchApprovalResultStatus(rawValue: rawStatus) else {
            throw WatchMessageCodecError.invalidField("status")
        }

        let message = try requireSafeLabel(
            payload["message"],
            field: "message",
            maxCodePoints: WatchCompanionLimits.maxMessageLength
        )

        return WatchApprovalDecisionResponse(
            approvalId: rawID,
            nonce: rawNonce,
            status: status,
            message: message
        )
    }

    private static func decodeVoiceCaptureRequest(
        _ payload: [String: Any]
    ) throws -> WatchVoiceCaptureRequest {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.voiceCaptureRequestKeys)

        guard let rawNonce = payload["nonce"] as? String,
              WatchPrivacySanitizer.isValidNonce(rawNonce) else {
            throw WatchMessageCodecError.invalidField("nonce")
        }

        guard let rawDest = payload["destination"] as? String,
              let destination = WatchCaptureDestination(rawValue: rawDest) else {
            throw WatchMessageCodecError.invalidField("destination")
        }

        guard let rawText = payload["text"] as? String else {
            throw WatchMessageCodecError.invalidField("text")
        }
        guard WatchPrivacySanitizer.codePointCount(rawText) <= WatchCompanionLimits.maxVoiceNoteCodePoints else {
            throw WatchMessageCodecError.oversizedField("text")
        }
        guard let cleanText = WatchPrivacySanitizer.sanitizeVoiceNoteText(
            rawText,
            maxCodePoints: WatchCompanionLimits.maxVoiceNoteCodePoints
        ) else {
            throw WatchMessageCodecError.invalidField("text")
        }

        let sentAt = try requireEpochSec(payload["sentAtEpochSec"], field: "sentAtEpochSec")
        return WatchVoiceCaptureRequest(
            nonce: rawNonce,
            destination: destination,
            text: cleanText,
            sentAtEpochSec: sentAt
        )
    }

    private static func decodeVoiceCaptureResponse(
        _ payload: [String: Any]
    ) throws -> WatchVoiceCaptureResponse {
        try validateAllowedKeys(payload, allowed: WatchCompanionLimits.voiceCaptureResponseKeys)

        guard let rawNonce = payload["nonce"] as? String,
              WatchPrivacySanitizer.isValidNonce(rawNonce) else {
            throw WatchMessageCodecError.invalidField("nonce")
        }

        guard let rawStatus = payload["status"] as? String,
              let status = WatchVoiceCaptureResultStatus(rawValue: rawStatus) else {
            throw WatchMessageCodecError.invalidField("status")
        }

        guard let rawDest = payload["destination"] as? String,
              let destination = WatchCaptureDestination(rawValue: rawDest) else {
            throw WatchMessageCodecError.invalidField("destination")
        }

        let message = try requireSafeLabel(
            payload["message"],
            field: "message",
            maxCodePoints: WatchCompanionLimits.maxMessageLength
        )

        return WatchVoiceCaptureResponse(
            nonce: rawNonce,
            status: status,
            destination: destination,
            message: message
        )
    }

    // MARK: - Primitive field validators

    private static func validateAllowedKeys(_ dict: [String: Any], allowed: Set<String>) throws {
        for key in dict.keys.sorted() where !allowed.contains(key) {
            throw WatchMessageCodecError.disallowedField(key)
        }
    }

    private static func extractExactInt(_ raw: Any?) -> Int? {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            return nil
        }
        let d = number.doubleValue
        guard d.isFinite, d.rounded(.towardZero) == d,
              d >= Double(Int.min), d <= Double(Int.max) else {
            return nil
        }
        return Int(d)
    }

    private static func requireBoundedInt(
        _ raw: Any?,
        field: String,
        min minVal: Int,
        max maxVal: Int
    ) throws -> Int {
        guard let value = extractExactInt(raw) else {
            throw WatchMessageCodecError.invalidField(field)
        }
        guard value >= minVal, value <= maxVal else {
            throw WatchMessageCodecError.oversizedField(field)
        }
        return value
    }

    private static func requireEpochSec(_ raw: Any?, field: String) throws -> Int64 {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw WatchMessageCodecError.invalidField(field)
        }
        let d = number.doubleValue
        guard d.isFinite, d.rounded(.towardZero) == d, d >= 0, d <= 4_102_444_800 else {
            throw WatchMessageCodecError.invalidField(field)
        }
        return Int64(d)
    }

    private static func requireSafeLabel(
        _ raw: Any?,
        field: String,
        maxCodePoints: Int
    ) throws -> String {
        guard let text = raw as? String else {
            throw WatchMessageCodecError.invalidField(field)
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw WatchMessageCodecError.invalidField(field)
        }
        guard WatchPrivacySanitizer.codePointCount(trimmed) <= maxCodePoints else {
            throw WatchMessageCodecError.oversizedField(field)
        }
        guard !WatchPrivacySanitizer.looksLikeSecretOrCommand(trimmed) else {
            throw WatchMessageCodecError.unsafeContent(field)
        }
        return trimmed
    }
}

// MARK: - Counts-Only Watch Complication Snapshot & Store

/// Counts-only snapshot rendered by `PocketAgentWatchWidgets` complications
/// (`accessoryCircular`, `accessoryRectangular`, `accessoryInline`).
///
/// Mirrors `WidgetSummarySnapshot` privacy rules: NEVER carries approval IDs,
/// commands, prompts, titles, transcripts, or secrets.
public struct WatchComplicationSnapshot: Codable, Equatable, Hashable, Sendable {
    public let reachability: WatchReachability
    public let serverLabel: String
    public let pendingApprovals: Int
    public let runningAgents: Int
    public let codingAgents: Int
    public let pocketAgents: Int
    public let updatedAt: Date

    public init(
        reachability: WatchReachability,
        serverLabel: String = "PocketAgent",
        pendingApprovals: Int = 0,
        runningAgents: Int = 0,
        codingAgents: Int = 0,
        pocketAgents: Int = 0,
        updatedAt: Date = Date()
    ) {
        self.reachability = reachability
        if reachability == .locked || reachability == .unconfigured {
            self.serverLabel = "PocketAgent"
        } else {
            self.serverLabel = WatchPrivacySanitizer.sanitizeLabel(
                serverLabel,
                fallback: "PocketAgent",
                maxCodePoints: WatchCompanionLimits.maxServerLabelLength
            )
        }
        if reachability.isRestricted {
            self.pendingApprovals = 0
            self.runningAgents = 0
            self.codingAgents = 0
            self.pocketAgents = 0
        } else {
            self.pendingApprovals = min(WatchCompanionLimits.maxCount, max(0, pendingApprovals))
            self.runningAgents = min(WatchCompanionLimits.maxCount, max(0, runningAgents))
            self.codingAgents = min(WatchCompanionLimits.maxCount, max(0, codingAgents))
            self.pocketAgents = min(WatchCompanionLimits.maxCount, max(0, pocketAgents))
        }
        self.updatedAt = updatedAt
    }

    public var isLockedOrRestricted: Bool {
        reachability.isRestricted
    }

    public var hasAttention: Bool {
        !isLockedOrRestricted && pendingApprovals > 0
    }

    public var circularCountText: String {
        guard !isLockedOrRestricted, reachability != .offline else { return "" }
        if pendingApprovals > 0 {
            return pendingApprovals > 99 ? "99+" : "\(pendingApprovals)"
        }
        return runningAgents > 99 ? "99+" : "\(runningAgents)"
    }

    public var circularSublabel: String {
        switch reachability {
        case .locked: return "LOCK"
        case .unauthenticated, .unconfigured: return "SYNC"
        case .offline: return "OFF"
        case .online, .degraded:
            if pendingApprovals > 0 { return "WAIT" }
            if runningAgents > 0 { return "RUN" }
            return "OK"
        }
    }

    public var inlineText: String {
        switch reachability {
        case .locked:
            return "PocketAgent Locked"
        case .unconfigured:
            return "Open PocketAgent"
        case .unauthenticated:
            return "Sign in on iPhone"
        case .offline:
            return "PocketAgent Offline"
        case .online, .degraded:
            if pendingApprovals > 0 && runningAgents > 0 {
                let apWord = pendingApprovals == 1 ? "approval" : "approvals"
                return "\(pendingApprovals) \(apWord) · \(runningAgents) running"
            }
            if pendingApprovals > 0 {
                return pendingApprovals == 1 ? "1 approval waiting" : "\(pendingApprovals) approvals waiting"
            }
            if runningAgents > 0 {
                return runningAgents == 1 ? "1 agent running" : "\(runningAgents) agents running"
            }
            return "PocketAgent All clear"
        }
    }

    public var rectangularHeadline: String {
        switch reachability {
        case .locked:
            return "Locked"
        case .unconfigured:
            return "No iPhone data"
        case .unauthenticated:
            return "Sign in required"
        case .offline:
            return "Offline"
        case .online, .degraded:
            return "\(pendingApprovals) waiting · \(runningAgents) running"
        }
    }

    public var rectangularDetail: String {
        switch reachability {
        case .locked:
            return "Unlock iPhone to view"
        case .unconfigured:
            return "Open PocketAgent on iPhone"
        case .unauthenticated:
            return "Sign in on iPhone"
        case .offline:
            return serverLabel
        case .online, .degraded:
            if pendingApprovals > 0 {
                return "Tap to review approvals"
            }
            return serverLabel
        }
    }
}

/// Maps `WatchSummaryPayload` into counts-only `WatchComplicationSnapshot` values.
public enum WatchComplicationMapper {
    public static func fromSummary(_ summary: WatchSummaryPayload) -> WatchComplicationSnapshot {
        WatchComplicationSnapshot(
            reachability: summary.reachability,
            serverLabel: summary.serverLabel,
            pendingApprovals: summary.pendingApprovalsCount,
            runningAgents: summary.runningAgentsCount,
            codingAgents: summary.codingAgentsCount,
            pocketAgents: summary.pocketAgentsCount,
            updatedAt: summary.updatedAt
        )
    }

    public static func locked(at now: Date = Date()) -> WatchComplicationSnapshot {
        WatchComplicationSnapshot(
            reachability: .locked,
            serverLabel: "PocketAgent",
            updatedAt: now
        )
    }

    public static func neutralNoData(at now: Date = Date()) -> WatchComplicationSnapshot {
        WatchComplicationSnapshot(
            reachability: .unconfigured,
            serverLabel: "PocketAgent",
            updatedAt: now
        )
    }

    public static func placeholder(at now: Date = Date()) -> WatchComplicationSnapshot {
        WatchComplicationSnapshot(
            reachability: .online,
            serverLabel: "PocketAgent",
            pendingApprovals: 1,
            runningAgents: 2,
            codingAgents: 1,
            pocketAgents: 1,
            updatedAt: now
        )
    }

    public static func nextRefreshDate(for snapshot: WatchComplicationSnapshot, now: Date = Date()) -> Date {
        let interval: TimeInterval
        switch snapshot.reachability {
        case .online, .degraded:
            interval = (snapshot.pendingApprovals > 0 || snapshot.runningAgents > 0) ? 300 : 900
        case .offline:
            interval = 600
        case .locked, .unauthenticated, .unconfigured:
            interval = 1800
        }
        return now.addingTimeInterval(interval)
    }
}

/// Persists ONLY the counts-only `WatchComplicationSnapshot` in the watch-local
/// App Group container shared between `PocketAgentWatchApp` and `PocketAgentWatchWidgets`.
public struct WatchComplicationSnapshotStore: Sendable {
    public let fileURL: URL

    public init(directoryURL: URL) {
        self.fileURL = directoryURL.standardizedFileURL
            .appendingPathComponent(WatchCompanionLimits.complicationSnapshotFileName, isDirectory: false)
    }

    public static func resolvedDefault(
        suiteName: String = WatchCompanionLimits.watchAppGroupSuiteName,
        containerURLProvider: (String) -> URL? = {
            FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0)
        },
        fallbackRootURL: URL? = nil
    ) -> WatchComplicationSnapshotStore {
        if let groupURL = containerURLProvider(suiteName) {
            return WatchComplicationSnapshotStore(directoryURL: groupURL)
        }
        let fallback: URL
        if let fallbackRootURL {
            fallback = fallbackRootURL
        } else if let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            fallback = appSupport.appendingPathComponent(WatchCompanionLimits.fallbackDirectoryName, isDirectory: true)
        } else {
            fallback = FileManager.default.temporaryDirectory
                .appendingPathComponent(WatchCompanionLimits.fallbackDirectoryName, isDirectory: true)
        }
        return WatchComplicationSnapshotStore(directoryURL: fallback)
    }

    public func load(now: Date = Date()) -> WatchComplicationSnapshot {
        guard let data = try? Data(contentsOf: fileURL) else {
            return WatchComplicationMapper.neutralNoData(at: now)
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        guard let decoded = try? decoder.decode(WatchComplicationSnapshot.self, from: data) else {
            // Fail neutral/closed if corrupt.
            return WatchComplicationMapper.neutralNoData(at: now)
        }
        return decoded
    }

    public func save(_ snapshot: WatchComplicationSnapshot) throws {
        #if os(macOS)
        var dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(
            at: dir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: NSNumber(value: 0o700)]
        )
        try? FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: 0o700)],
            ofItemAtPath: dir.path
        )
        var dirValues = URLResourceValues()
        dirValues.isExcludedFromBackup = true
        try? dir.setResourceValues(dirValues)
        #else
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        #endif
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        encoder.dateEncodingStrategy = .secondsSince1970
        let data = try encoder.encode(snapshot)
        #if os(watchOS) || os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        try data.write(to: fileURL, options: options)
        #if os(macOS)
        try? FileManager.default.setAttributes(
            [.posixPermissions: NSNumber(value: 0o600)],
            ofItemAtPath: fileURL.path
        )
        var mutableFileURL = fileURL
        var fileValues = URLResourceValues()
        fileValues.isExcludedFromBackup = true
        try? mutableFileURL.setResourceValues(fileValues)
        #endif
    }

    public func clear() {
        try? FileManager.default.removeItem(at: fileURL)
    }
}

// MARK: - Watch-Side Pure State Machine

/// Pure watch-side state model updated from incoming `WatchWireMessage`s.
/// Keeps UI logic thin and makes all Watch state transitions unit-testable.
public struct WatchCompanionState: Equatable, Sendable {
    public var summary: WatchSummaryPayload
    public var isPhoneReachable: Bool
    public var inFlightApprovalIDs: Set<String>
    public var approvalResponsesByID: [String: WatchApprovalDecisionResponse]
    public var lastVoiceCaptureResponse: WatchVoiceCaptureResponse?

    public init(
        summary: WatchSummaryPayload = .unconfigured(),
        isPhoneReachable: Bool = false,
        inFlightApprovalIDs: Set<String> = [],
        approvalResponsesByID: [String: WatchApprovalDecisionResponse] = [:],
        lastVoiceCaptureResponse: WatchVoiceCaptureResponse? = nil
    ) {
        self.summary = summary
        self.isPhoneReachable = isPhoneReachable
        self.inFlightApprovalIDs = inFlightApprovalIDs
        self.approvalResponsesByID = approvalResponsesByID
        self.lastVoiceCaptureResponse = lastVoiceCaptureResponse
    }

    public mutating func applySummary(_ incoming: WatchSummaryPayload) {
        summary = incoming
        if incoming.reachability.isRestricted {
            inFlightApprovalIDs.removeAll()
            approvalResponsesByID.removeAll()
            lastVoiceCaptureResponse = nil
        } else {
            let validIDs = Set(incoming.pendingApprovals.map(\.approvalId))
            inFlightApprovalIDs = inFlightApprovalIDs.intersection(validIDs)
        }
    }

    public mutating func markApprovalInFlight(_ approvalID: String) {
        inFlightApprovalIDs.insert(approvalID)
    }

    public mutating func applyApprovalResponse(_ response: WatchApprovalDecisionResponse) {
        inFlightApprovalIDs.remove(response.approvalId)
        approvalResponsesByID[response.approvalId] = response

        if response.status == .refusedLocked {
            applySummary(.locked())
            return
        }
        if response.status == .refusedSignedOut {
            applySummary(.unauthenticated(serverLabel: summary.serverLabel))
            return
        }
        if response.status.clearsPendingCardLocally {
            let remaining = summary.pendingApprovals.filter { $0.approvalId != response.approvalId }
            let nextCount = max(remaining.count, max(0, summary.pendingApprovalsCount - 1))
            summary = WatchSummaryPayload(
                reachability: summary.reachability,
                serverLabel: summary.serverLabel,
                pendingApprovalsCount: remaining.count == summary.pendingApprovals.count
                    ? summary.pendingApprovalsCount
                    : nextCount,
                runningAgentsCount: summary.runningAgentsCount,
                codingAgentsCount: summary.codingAgentsCount,
                pocketAgentsCount: summary.pocketAgentsCount,
                onlineHosts: summary.onlineHosts,
                totalHosts: summary.totalHosts,
                pendingApprovals: remaining,
                updatedAtEpochSec: summary.updatedAtEpochSec
            )
        }
    }

    public mutating func applyVoiceCaptureResponse(_ response: WatchVoiceCaptureResponse) {
        lastVoiceCaptureResponse = response
        if response.status == .refusedLocked {
            applySummary(.locked())
        } else if response.status == .refusedSignedOut {
            applySummary(.unauthenticated(serverLabel: summary.serverLabel))
        }
    }
}
