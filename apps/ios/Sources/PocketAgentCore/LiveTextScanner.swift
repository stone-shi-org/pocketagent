import Foundation

/// Recognition mode requested by the web app when opening VisionKit Live Text camera OCR (`PA-358`).
public enum LiveTextScanMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case text
    case barcode
    case all
}

/// Kind of content recognized and returned by VisionKit Live Text camera OCR.
public enum LiveTextRecognizedKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case text
    case barcode
}

/// Hard in-memory limits for VisionKit Live Text OCR requests and results.
public enum LiveTextScanLimits {
    public static let maxRequestIDLength = 128
    public static let maxTextScalars = 16_384
    public static let maxItems = 64
}

/// Validated `openLiveTextScanner` request sent from JS to Swift.
public struct LiveTextScanRequest: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let mode: LiveTextScanMode

    public init(
        requestId: String,
        mode: LiveTextScanMode = .all
    ) {
        self.requestId = requestId
        self.mode = mode
    }
}

/// Reason a native VisionKit Live Text scan finished without returning extracted text.
public enum LiveTextScanCancelReason: String, Codable, Equatable, Hashable, Sendable {
    case user
    case empty
    case unavailable
    case busy
    case dismissed
    case locked
    case failed
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-live-text-result')`.
/// Kept strictly in memory (never written to disk, `UserDefaults`, or logs).
public struct LiveTextScanResultPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: String
    public let reason: LiveTextScanCancelReason?
    public let mode: LiveTextScanMode?
    public let kind: LiveTextRecognizedKind?
    public let text: String?
    public let itemCount: Int?
    public let truncated: Bool?
    public let createdAt: String?

    public static func cancelled(
        requestId: String,
        reason: LiveTextScanCancelReason
    ) -> LiveTextScanResultPayload {
        LiveTextScanResultPayload(
            requestId: requestId,
            status: "cancelled",
            reason: reason,
            mode: nil,
            kind: nil,
            text: nil,
            itemCount: nil,
            truncated: nil,
            createdAt: nil
        )
    }

    public static func done(
        requestId: String,
        mode: LiveTextScanMode,
        kind: LiveTextRecognizedKind,
        text: String,
        itemCount: Int,
        truncated: Bool,
        createdAt: String
    ) -> LiveTextScanResultPayload {
        LiveTextScanResultPayload(
            requestId: requestId,
            status: "done",
            reason: nil,
            mode: mode,
            kind: kind,
            text: text,
            itemCount: max(1, itemCount),
            truncated: truncated,
            createdAt: createdAt
        )
    }
}

/// Pure Foundation-only request validation and text sanitization for VisionKit Live Text OCR.
public enum LiveTextRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "requestId",
        "mode",
    ]

    public static func isValidRequestID(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= LiveTextScanLimits.maxRequestIDLength else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
    }

    public static func decode(from rawDict: [String: Any]) throws -> LiveTextScanRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let requestID = rawDict["requestId"] as? String,
              isValidRequestID(requestID) else {
            throw BridgeMessageError.invalidField("requestId")
        }

        let mode: LiveTextScanMode
        if let rawMode = rawDict["mode"], !(rawMode is NSNull) {
            guard let modeString = rawMode as? String,
                  let parsed = LiveTextScanMode(rawValue: modeString) else {
                throw BridgeMessageError.invalidField("mode")
            }
            mode = parsed
        } else {
            mode = .all
        }

        return LiveTextScanRequest(requestId: requestID, mode: mode)
    }

    /// Cleans, deduplicates, and bounds recognized OCR/barcode text blocks strictly in memory,
    /// preserving newlines and tabs for stack traces and code snippets while stripping null/control bytes.
    public static func cleanExtractedText(
        _ rawBlocks: [String],
        maxItems: Int = LiveTextScanLimits.maxItems,
        maxScalars: Int = LiveTextScanLimits.maxTextScalars
    ) -> (text: String, itemCount: Int, truncated: Bool)? {
        guard maxItems > 0, maxScalars > 0 else { return nil }

        var cleanedBlocks: [String] = []
        var truncated = false

        for raw in rawBlocks {
            let normalizedNewlines = raw
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            let filtered = String(normalizedNewlines.unicodeScalars.filter { scalar in
                if scalar == "\n" || scalar == "\t" { return true }
                return !CharacterSet.controlCharacters.contains(scalar) && scalar != "\0"
            })
            let trimmed = filtered.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if cleanedBlocks.last == trimmed { continue }
            if cleanedBlocks.count >= maxItems {
                truncated = true
                break
            }
            cleanedBlocks.append(trimmed)
        }

        guard !cleanedBlocks.isEmpty else { return nil }
        let joined = cleanedBlocks.joined(separator: "\n")
        if joined.unicodeScalars.count <= maxScalars {
            return (joined, cleanedBlocks.count, truncated)
        }
        let capped = String(joined.unicodeScalars.prefix(maxScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !capped.isEmpty else { return nil }
        return (capped, cleanedBlocks.count, true)
    }
}
