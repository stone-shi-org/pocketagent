import Foundation

/// Closed enum of native transient toast styles accepted by `showToast(...)` (PA-350).
public enum NativeToastKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case clipboard
    case info
    case success
}

/// Validated payload for `window.__pocketAgentNative.showToast({ kind, message })`.
///
/// Strictly bounded to short confirmation labels (e.g. `"Copied from terminal"`).
/// Clipboard contents are never carried, logged, or persisted.
public struct NativeToastPayload: Codable, Equatable, Hashable, Sendable {
    public let kind: NativeToastKind
    public let message: String

    public init(kind: NativeToastKind, message: String) {
        self.kind = kind
        self.message = message
    }
}

public enum NativeToastValidator {
    public static let allowedTopLevelKeys: Set<String> = ["type", "kind", "message"]
    public static let maxMessageScalars = 120
    public static let defaultDurationNanoseconds: UInt64 = 1_600_000_000

    public static func decode(from rawDict: [String: Any]) throws -> NativeToastPayload {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawKind = rawDict["kind"] as? String,
              let kind = NativeToastKind(rawValue: rawKind) else {
            throw BridgeMessageError.invalidField("kind")
        }

        guard let rawMessage = rawDict["message"] as? String else {
            throw BridgeMessageError.invalidField("message")
        }

        // Reject raw control characters/newlines rather than rendering multi-line or spoofed toasts.
        guard rawMessage.rangeOfCharacter(from: .controlCharacters) == nil,
              rawMessage.rangeOfCharacter(from: .newlines) == nil else {
            throw BridgeMessageError.invalidField("message")
        }

        let trimmed = rawMessage.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.unicodeScalars.count <= maxMessageScalars else {
            throw BridgeMessageError.invalidField("message")
        }

        return NativeToastPayload(kind: kind, message: trimmed)
    }
}
