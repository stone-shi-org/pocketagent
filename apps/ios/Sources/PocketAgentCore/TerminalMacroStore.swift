import Combine
import Foundation

// MARK: - Terminal Macro Models (Sync-Friendly, Versioned, Deterministic IDs)

/// Limits and constants for custom terminal command macros (PA-362).
/// PA-365 may later sync this non-secret catalog over iCloud in PaidRelease,
/// so records use deterministic IDs, explicit schema versioning, and strict
/// non-secret validation.
public enum TerminalMacroLimits {
    public static let schemaVersion = 1
    public static let maxMacros = 32
    public static let maxLabelLength = 40
    public static let maxSequenceBytes = 512
    public static let maxIDLength = 128
}

public enum TerminalMacroValidationError: Error, Equatable, LocalizedError, Sendable {
    case emptyLabel
    case labelTooLong
    case emptySequence
    case sequenceTooLong
    case maxMacrosReached
    case secretLikeContent
    case invalidID
    case notFound
    case unsupportedSchemaVersion(Int)

    public var errorDescription: String? {
        switch self {
        case .emptyLabel:
            return "Macro label cannot be empty."
        case .labelTooLong:
            return "Macro label must be at most \(TerminalMacroLimits.maxLabelLength) characters."
        case .emptySequence:
            return "Command or escape sequence cannot be empty."
        case .sequenceTooLong:
            return "Command sequence exceeds \(TerminalMacroLimits.maxSequenceBytes) bytes."
        case .maxMacrosReached:
            return "Maximum of \(TerminalMacroLimits.maxMacros) macros reached."
        case .secretLikeContent:
            return "Macros must contain non-secret commands only (no tokens, cookies, authorization headers, keys, or passwords)."
        case .invalidID:
            return "Macro identifier is invalid."
        case .notFound:
            return "Macro could not be found."
        case .unsupportedSchemaVersion(let version):
            return "Unsupported macro catalog schema version \(version)."
        }
    }
}

/// One user-configurable or built-in terminal command macro.
public struct TerminalMacro: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public var label: String
    /// Raw UTF-8 terminal bytes (e.g. `"git status"`, `"\u{02}["`, `"\u{03}"`).
    public var sequence: String
    /// When true, appends `\r` on dispatch unless `sequence` already ends with `\r` or `\n`.
    public var sendEnter: Bool
    /// Epoch milliseconds for content LWW merge/sync readiness (PA-365).
    public var updatedAtEpochMs: Int64
    /// Explicit zero-based display order preserved across drag reorder and iCloud sync.
    public var sortOrder: Int
    /// Independent LWW timestamp for `sortOrder` so reordering never clobbers content
    /// edits or resurrects deleted macros during iCloud merge.
    public var orderUpdatedAtEpochMs: Int64

    private enum CodingKeys: String, CodingKey {
        case id
        case label
        case sequence
        case sendEnter
        case updatedAtEpochMs
        case sortOrder
        case orderUpdatedAtEpochMs
    }

    public init(
        id: String,
        label: String,
        sequence: String,
        sendEnter: Bool = false,
        updatedAtEpochMs: Int64 = 0,
        sortOrder: Int = 0,
        orderUpdatedAtEpochMs: Int64 = 0
    ) {
        self.id = id
        self.label = label
        self.sequence = sequence
        self.sendEnter = sendEnter
        self.updatedAtEpochMs = updatedAtEpochMs
        self.sortOrder = max(0, sortOrder)
        self.orderUpdatedAtEpochMs = max(0, orderUpdatedAtEpochMs)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.label = try container.decode(String.self, forKey: .label)
        self.sequence = try container.decode(String.self, forKey: .sequence)
        self.sendEnter = try container.decodeIfPresent(Bool.self, forKey: .sendEnter) ?? false
        self.updatedAtEpochMs = try container.decodeIfPresent(Int64.self, forKey: .updatedAtEpochMs) ?? 0
        self.sortOrder = max(0, try container.decodeIfPresent(Int.self, forKey: .sortOrder) ?? 0)
        self.orderUpdatedAtEpochMs = max(0, try container.decodeIfPresent(Int64.self, forKey: .orderUpdatedAtEpochMs) ?? 0)
    }

    /// Raw byte sequence sent to xterm.js via `pocketagent:native-key`.
    public var effectiveSequence: String {
        guard sendEnter else { return sequence }
        if sequence.hasSuffix("\r") || sequence.hasSuffix("\n") {
            return sequence
        }
        return sequence + "\r"
    }

    /// Builds the `pocketagent:native-key` payload for dispatching this macro.
    public var nativeKeyPayload: NativeKeyEventPayload {
        NativeKeyEventPayload(
            key: "Macro",
            code: "Macro",
            sequence: effectiveSequence,
            source: "macro"
        )
    }
}

/// Versioned, Codable snapshot for local persistence and future PA-365 iCloud sync.
public struct TerminalMacroCatalogSnapshot: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let updatedAtEpochMs: Int64
    public let macros: [TerminalMacro]

    public init(
        schemaVersion: Int = TerminalMacroLimits.schemaVersion,
        updatedAtEpochMs: Int64 = 0,
        macros: [TerminalMacro]
    ) {
        self.schemaVersion = schemaVersion
        self.updatedAtEpochMs = updatedAtEpochMs
        self.macros = macros
    }
}

// MARK: - Validation & Escape-Notation Codec

public enum TerminalMacroValidator {
    private static let idPattern = #"^[A-Za-z0-9._-]{1,128}$"#
    private static let secretPrefixes = [
        "pah_", "pam_", "pan_", "phm_", "pax_", "pab_", "pad_",
        "sk-", "ghp_", "gho_", "ghu_", "ghs_", "xoxb-", "xoxp-", "akia",
    ]
    private static let secretAssignments = [
        "pocketagent_auth_token",
        "anthropic_api_key",
        "openai_api_key",
        "gemini_api_key",
        "password=",
        "passwd=",
        "api_key=",
        "apikey=",
        "secret=",
        "access_token=",
    ]

    private static let secretSubstrings = [
        "-----begin ",
        "bearer ",
        "pocketagent_sid=",
        "pocketagent_hub_sid=",
        "set-cookie:",
        "cookie:",
        "authorization:",
    ]

    public static func isValidID(_ id: String) -> Bool {
        guard !id.isEmpty,
              id.count <= TerminalMacroLimits.maxIDLength,
              !id.contains("..") else {
            return false
        }
        return id.range(of: idPattern, options: .regularExpression) != nil
    }

    /// Rejects obvious credential literals, cookies, and authorization headers so
    /// local macro validation and iCloud KVS sync share the exact same secret rules.
    public static func looksLikeSecret(_ text: String) -> Bool {
        let lower = text.lowercased()
        for needle in secretSubstrings {
            if lower.contains(needle) {
                return true
            }
        }
        for key in secretAssignments {
            if lower.contains(key) {
                return true
            }
        }
        let separators = CharacterSet.whitespacesAndNewlines
            .union(CharacterSet(charactersIn: "=:\"'(),;"))
        for token in text.components(separatedBy: separators) where !token.isEmpty {
            let tLower = token.lowercased()
            for prefix in secretPrefixes {
                let minLen = prefix.hasPrefix("pa") ? 12 : 16
                if tLower.hasPrefix(prefix) && token.count >= minLen {
                    return true
                }
            }
        }
        return false
    }

    public static func validateLabel(_ raw: String) throws -> String {
        var scalars = String.UnicodeScalarView()
        var lastWasSpace = true
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" {
                continue
            }
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastWasSpace {
                    scalars.append(" ")
                    lastWasSpace = true
                }
                continue
            }
            scalars.append(scalar)
            lastWasSpace = false
        }
        let cleaned = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else {
            throw TerminalMacroValidationError.emptyLabel
        }
        guard cleaned.unicodeScalars.count <= TerminalMacroLimits.maxLabelLength else {
            throw TerminalMacroValidationError.labelTooLong
        }
        if looksLikeSecret(cleaned) {
            throw TerminalMacroValidationError.secretLikeContent
        }
        return cleaned
    }

    public static func validateSequence(_ raw: String) throws -> String {
        guard !raw.isEmpty else {
            throw TerminalMacroValidationError.emptySequence
        }
        guard raw.utf8.count <= TerminalMacroLimits.maxSequenceBytes else {
            throw TerminalMacroValidationError.sequenceTooLong
        }
        if raw.unicodeScalars.contains("\0") {
            throw TerminalMacroValidationError.emptySequence
        }
        if looksLikeSecret(raw) {
            throw TerminalMacroValidationError.secretLikeContent
        }
        return raw
    }

    /// Decodes user-friendly escape notation entered in the Edit Macros sheet
    /// (`\x02`, `\x03`, `\x1b`, `\e`, `\r`, `\n`, `\t`, `\\`, `^C`, `^B`) into raw bytes.
    public static func decodeEscapeNotation(_ input: String) -> String {
        var out = ""
        var idx = input.startIndex
        while idx < input.endIndex {
            let ch = input[idx]
            if ch == "\\" {
                let nextIdx = input.index(after: idx)
                if nextIdx < input.endIndex {
                    let next = input[nextIdx]
                    switch next {
                    case "r":
                        out.append("\r")
                        idx = input.index(after: nextIdx)
                        continue
                    case "n":
                        out.append("\n")
                        idx = input.index(after: nextIdx)
                        continue
                    case "t":
                        out.append("\t")
                        idx = input.index(after: nextIdx)
                        continue
                    case "e":
                        out.append("\u{1B}")
                        idx = input.index(after: nextIdx)
                        continue
                    case "\\":
                        out.append("\\")
                        idx = input.index(after: nextIdx)
                        continue
                    case "x":
                        let h1 = input.index(after: nextIdx)
                        if h1 < input.endIndex {
                            let h2 = input.index(after: h1)
                            if h2 < input.endIndex {
                                let hex = String(input[h1...h2])
                                if let byte = UInt8(hex, radix: 16), byte > 0 {
                                    out.append(Character(UnicodeScalar(byte)))
                                    idx = input.index(after: h2)
                                    continue
                                }
                            }
                        }
                    default:
                        break
                    }
                }
            }
            out.append(ch)
            idx = input.index(after: idx)
        }
        return out
    }

    /// Formats raw bytes back into editable escape notation for the Edit Macros sheet.
    public static func formatEscapeNotation(_ raw: String) -> String {
        var out = ""
        for scalar in raw.unicodeScalars {
            switch scalar.value {
            case 0x09: out.append("\\t")
            case 0x0A: out.append("\\n")
            case 0x0D: out.append("\\r")
            case 0x1B: out.append("\\x1b")
            case 0x5C: out.append("\\\\")
            case 0x01...0x1F, 0x7F:
                out.append(String(format: "\\x%02x", scalar.value))
            default:
                out.append(Character(scalar))
            }
        }
        return out
    }
}

// MARK: - Persistence & Store

public protocol TerminalMacroPersistence: Sendable {
    func load() -> Data?
    func save(_ data: Data)
}

public final class UserDefaultsTerminalMacroPersistence: TerminalMacroPersistence, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(
        defaults: UserDefaults = .standard,
        key: String = "com.shifamily.pocketagent.terminalMacros.v1"
    ) {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> Data? {
        defaults.data(forKey: key)
    }

    public func save(_ data: Data) {
        defaults.set(data, forKey: key)
    }
}

public final class InMemoryTerminalMacroPersistence: TerminalMacroPersistence, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Data?

    public init(initialData: Data? = nil) {
        self.storage = initialData
    }

    public func load() -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    public func save(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        storage = data
    }
}

/// Manages locally stored, non-secret terminal command macros with deterministic IDs
/// and versioned snapshots ready for future iCloud sync (PA-365).
@MainActor
public final class TerminalMacroStore: ObservableObject {
    public static let defaultMacros: [TerminalMacro] = [
        TerminalMacro(
            id: "default.git-status",
            label: "git status",
            sequence: "git status",
            sendEnter: true,
            updatedAtEpochMs: 1,
            sortOrder: 0,
            orderUpdatedAtEpochMs: 1
        ),
        TerminalMacro(
            id: "default.git-diff",
            label: "git diff",
            sequence: "git diff",
            sendEnter: true,
            updatedAtEpochMs: 1,
            sortOrder: 1,
            orderUpdatedAtEpochMs: 1
        ),
        TerminalMacro(
            id: "default.tmux-ls",
            label: "tmux ls",
            sequence: "tmux ls",
            sendEnter: true,
            updatedAtEpochMs: 1,
            sortOrder: 2,
            orderUpdatedAtEpochMs: 1
        ),
        TerminalMacro(
            id: "default.tmux-copy-mode",
            label: "Ctrl+B [",
            sequence: "\u{02}[",
            sendEnter: false,
            updatedAtEpochMs: 1,
            sortOrder: 3,
            orderUpdatedAtEpochMs: 1
        ),
        TerminalMacro(
            id: "default.ctrl-c",
            label: "Ctrl+C",
            sequence: "\u{03}",
            sendEnter: false,
            updatedAtEpochMs: 1,
            sortOrder: 4,
            orderUpdatedAtEpochMs: 1
        ),
    ]

    public static let shared = TerminalMacroStore()

    @Published public private(set) var macros: [TerminalMacro]
    @Published public private(set) var lastUpdatedAtEpochMs: Int64
    /// Optional hook invoked per deleted macro ID (used by tests or single-item observers).
    public var onMacroDeleted: ((String, Int64) -> Void)?
    /// Optional batched hook invoked when one or more macros are deleted (including
    /// custom macros cleared by `resetToDefaults()`) so `PaidRelease` iCloud KVS sync
    /// records all deletion tombstones before pushing once.
    public var onMacrosDeleted: (([String], Int64) -> Void)?

    private let persistence: TerminalMacroPersistence
    private let nowProvider: () -> Int64

    public init(
        persistence: TerminalMacroPersistence = UserDefaultsTerminalMacroPersistence(),
        nowProvider: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.persistence = persistence
        self.nowProvider = nowProvider
        if let data = persistence.load(),
           let snapshot = try? JSONDecoder().decode(TerminalMacroCatalogSnapshot.self, from: data),
           snapshot.schemaVersion == TerminalMacroLimits.schemaVersion {
            let valid = Self.sanitizeLoadedMacros(snapshot.macros)
            self.macros = valid
            self.lastUpdatedAtEpochMs = snapshot.updatedAtEpochMs
        } else {
            self.macros = Self.defaultMacros
            self.lastUpdatedAtEpochMs = 1
        }
    }

    @discardableResult
    public func add(
        label: String,
        sequence: String,
        sendEnter: Bool = true,
        id: String? = nil
    ) throws -> TerminalMacro {
        guard macros.count < TerminalMacroLimits.maxMacros else {
            throw TerminalMacroValidationError.maxMacrosReached
        }
        let cleanLabel = try TerminalMacroValidator.validateLabel(label)
        let cleanSequence = try TerminalMacroValidator.validateSequence(sequence)
        let resolvedID = id ?? "custom.\(UUID().uuidString.lowercased())"
        guard TerminalMacroValidator.isValidID(resolvedID) else {
            throw TerminalMacroValidationError.invalidID
        }
        let now = nowProvider()
        let nextOrder = (macros.map(\.sortOrder).max() ?? -1) + 1
        let macro = TerminalMacro(
            id: resolvedID,
            label: cleanLabel,
            sequence: cleanSequence,
            sendEnter: sendEnter,
            updatedAtEpochMs: now,
            sortOrder: nextOrder,
            orderUpdatedAtEpochMs: now
        )
        macros.append(macro)
        lastUpdatedAtEpochMs = now
        persist()
        return macro
    }

    @discardableResult
    public func update(
        id: String,
        label: String,
        sequence: String,
        sendEnter: Bool
    ) throws -> TerminalMacro {
        guard let index = macros.firstIndex(where: { $0.id == id }) else {
            throw TerminalMacroValidationError.notFound
        }
        let cleanLabel = try TerminalMacroValidator.validateLabel(label)
        let cleanSequence = try TerminalMacroValidator.validateSequence(sequence)
        let existing = macros[index]
        let now = nowProvider()
        let updated = TerminalMacro(
            id: id,
            label: cleanLabel,
            sequence: cleanSequence,
            sendEnter: sendEnter,
            updatedAtEpochMs: now,
            sortOrder: existing.sortOrder,
            orderUpdatedAtEpochMs: existing.orderUpdatedAtEpochMs
        )
        macros[index] = updated
        lastUpdatedAtEpochMs = now
        persist()
        return updated
    }

    public func delete(id: String) {
        guard let index = macros.firstIndex(where: { $0.id == id }) else { return }
        delete(atOffsets: IndexSet(integer: index))
    }

    public func delete(atOffsets offsets: IndexSet) {
        let sorted = offsets.filter { macros.indices.contains($0) }.sorted()
        guard !sorted.isEmpty else { return }
        let removedIDs = sorted.map { macros[$0].id }
        for index in sorted.reversed() {
            macros.remove(at: index)
        }
        let deletedAt = nowProvider()
        lastUpdatedAtEpochMs = deletedAt
        persist()
        notifyMacrosDeleted(removedIDs, atEpochMs: deletedAt)
    }

    /// Reorders macros using SwiftUI `List.onMove` semantics and stamps explicit
    /// `sortOrder` + `orderUpdatedAtEpochMs` so drag reorder survives iCloud merge.
    public func move(fromOffsets source: IndexSet, toOffset destination: Int) {
        let validSource = source.filter { macros.indices.contains($0) }.sorted()
        guard !validSource.isEmpty else { return }

        let moving = validSource.map { macros[$0] }
        let clampedDestination = max(0, min(destination, macros.count))
        let removedBeforeDestination = validSource.filter { $0 < clampedDestination }.count
        let insertIndex = clampedDestination - removedBeforeDestination

        for index in validSource.reversed() {
            macros.remove(at: index)
        }
        macros.insert(contentsOf: moving, at: max(0, min(insertIndex, macros.count)))
        let now = nowProvider()
        for idx in macros.indices {
            macros[idx].sortOrder = idx
            macros[idx].orderUpdatedAtEpochMs = now
        }
        lastUpdatedAtEpochMs = now
        persist()
    }

    /// Resets the catalog to the 5 built-in default macros, stamps their timestamps
    /// to `now` (so restored defaults win over older remote tombstones/edits/orders),
    /// and records deletion tombstones for every removed non-default macro so custom
    /// macros do not resurrect from iCloud.
    public func resetToDefaults() {
        let now = nowProvider()
        let defaultIDs = Set(Self.defaultMacros.map(\.id))
        let removedIDs = macros.map(\.id).filter { !defaultIDs.contains($0) }

        macros = Self.defaultMacros.enumerated().map { idx, item in
            TerminalMacro(
                id: item.id,
                label: item.label,
                sequence: item.sequence,
                sendEnter: item.sendEnter,
                updatedAtEpochMs: now,
                sortOrder: idx,
                orderUpdatedAtEpochMs: now
            )
        }
        lastUpdatedAtEpochMs = now
        persist()
        if !removedIDs.isEmpty {
            notifyMacrosDeleted(removedIDs, atEpochMs: now)
        }
    }

    private func notifyMacrosDeleted(_ removedIDs: [String], atEpochMs deletedAt: Int64) {
        guard !removedIDs.isEmpty else { return }
        onMacrosDeleted?(removedIDs, deletedAt)
        for removedID in removedIDs {
            onMacroDeleted?(removedID, deletedAt)
        }
    }

    public func exportSnapshot() -> TerminalMacroCatalogSnapshot {
        TerminalMacroCatalogSnapshot(
            schemaVersion: TerminalMacroLimits.schemaVersion,
            updatedAtEpochMs: lastUpdatedAtEpochMs,
            macros: macros
        )
    }

    public func importSnapshot(_ snapshot: TerminalMacroCatalogSnapshot) throws {
        guard snapshot.schemaVersion == TerminalMacroLimits.schemaVersion else {
            throw TerminalMacroValidationError.unsupportedSchemaVersion(snapshot.schemaVersion)
        }
        var validated: [TerminalMacro] = []
        var seenIDs: Set<String> = []
        for entry in snapshot.macros {
            if validated.count >= TerminalMacroLimits.maxMacros {
                throw TerminalMacroValidationError.maxMacrosReached
            }
            guard TerminalMacroValidator.isValidID(entry.id) else {
                throw TerminalMacroValidationError.invalidID
            }
            guard !seenIDs.contains(entry.id) else { continue }
            let cleanLabel = try TerminalMacroValidator.validateLabel(entry.label)
            let cleanSequence = try TerminalMacroValidator.validateSequence(entry.sequence)
            seenIDs.insert(entry.id)
            validated.append(
                TerminalMacro(
                    id: entry.id,
                    label: cleanLabel,
                    sequence: cleanSequence,
                    sendEnter: entry.sendEnter,
                    updatedAtEpochMs: entry.updatedAtEpochMs,
                    sortOrder: entry.sortOrder,
                    orderUpdatedAtEpochMs: entry.orderUpdatedAtEpochMs
                )
            )
        }
        let needsLegacyOrder = validated.count > 1
            && validated.allSatisfy { $0.sortOrder == 0 && $0.orderUpdatedAtEpochMs == 0 }
        if needsLegacyOrder {
            for idx in validated.indices {
                validated[idx].sortOrder = idx
            }
        }
        macros = validated
        lastUpdatedAtEpochMs = max(snapshot.updatedAtEpochMs, nowProvider())
        persist()
    }

    private func persist() {
        let snapshot = exportSnapshot()
        if let encoded = try? JSONEncoder().encode(snapshot) {
            persistence.save(encoded)
        }
    }

    private static func sanitizeLoadedMacros(_ raw: [TerminalMacro]) -> [TerminalMacro] {
        var valid: [TerminalMacro] = []
        var seen: Set<String> = []
        for item in raw {
            guard valid.count < TerminalMacroLimits.maxMacros,
                  TerminalMacroValidator.isValidID(item.id),
                  !seen.contains(item.id),
                  let cleanLabel = try? TerminalMacroValidator.validateLabel(item.label),
                  let cleanSequence = try? TerminalMacroValidator.validateSequence(item.sequence) else {
                continue
            }
            seen.insert(item.id)
            valid.append(
                TerminalMacro(
                    id: item.id,
                    label: cleanLabel,
                    sequence: cleanSequence,
                    sendEnter: item.sendEnter,
                    updatedAtEpochMs: item.updatedAtEpochMs,
                    sortOrder: item.sortOrder,
                    orderUpdatedAtEpochMs: item.orderUpdatedAtEpochMs
                )
            )
        }
        let needsLegacyOrder = valid.count > 1
            && valid.allSatisfy { $0.sortOrder == 0 && $0.orderUpdatedAtEpochMs == 0 }
        if needsLegacyOrder {
            for idx in valid.indices {
                valid[idx].sortOrder = idx
            }
        }
        return valid
    }
}

// MARK: - Touch Trackpad Mode & Delta Quantizer (PA-362)

/// Operating mode for one-finger Touch Trackpad slides on PTY terminal routes.
public enum TerminalTrackpadScrollMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    /// One-finger slides send discrete VT100 arrow sequences (`\x1b[A/B/C/D`).
    case arrows = "arrows"
    /// One-finger vertical slides send discrete tmux/pager scroll steps (`\x1b[5~` / `\x1b[6~`).
    case tmuxScroll = "tmux-scroll"

    public var shortLabel: String {
        switch self {
        case .arrows: return "Arrows"
        case .tmuxScroll: return "Scroll"
        }
    }
}

/// Validated `setTerminalTrackpadMode` JS -> Swift bridge payload.
public struct TerminalTrackpadModeRequest: Codable, Equatable, Hashable, Sendable {
    public let enabled: Bool
    public let mode: TerminalTrackpadScrollMode

    public init(enabled: Bool, mode: TerminalTrackpadScrollMode = .arrows) {
        self.enabled = enabled
        self.mode = mode
    }
}

public enum TerminalTrackpadModeValidator {
    public static let allowedTopLevelKeys: Set<String> = ["type", "enabled", "mode"]

    public static func decode(from rawDict: [String: Any]) throws -> TerminalTrackpadModeRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
        guard let enabledNum = rawDict["enabled"] as? NSNumber,
              CFGetTypeID(enabledNum) == CFBooleanGetTypeID() else {
            throw BridgeMessageError.invalidField("enabled")
        }
        let enabled = enabledNum.boolValue

        let mode: TerminalTrackpadScrollMode
        if let rawMode = rawDict["mode"], !(rawMode is NSNull) {
            guard let modeString = rawMode as? String,
                  let parsed = TerminalTrackpadScrollMode(rawValue: modeString) else {
                throw BridgeMessageError.invalidField("mode")
            }
            mode = parsed
        } else {
            mode = .arrows
        }
        return TerminalTrackpadModeRequest(enabled: enabled, mode: mode)
    }
}

/// Discrete terminal key step produced by `TerminalTrackpadQuantizer`.
public enum TerminalTrackpadStep: Equatable, Hashable, Sendable {
    case up
    case down
    case left
    case right
    case scrollUp
    case scrollDown

    public var sequence: String {
        switch self {
        case .up: return "\u{1B}[A"
        case .down: return "\u{1B}[B"
        case .right: return "\u{1B}[C"
        case .left: return "\u{1B}[D"
        case .scrollUp: return "\u{1B}[5~"
        case .scrollDown: return "\u{1B}[6~"
        }
    }

    public var keyName: String {
        switch self {
        case .up: return "ArrowUp"
        case .down: return "ArrowDown"
        case .left: return "ArrowLeft"
        case .right: return "ArrowRight"
        case .scrollUp: return "PageUp"
        case .scrollDown: return "PageDown"
        }
    }

    public var nativeKeyPayload: NativeKeyEventPayload {
        NativeKeyEventPayload(
            key: keyName,
            code: keyName,
            sequence: sequence,
            source: "trackpad"
        )
    }
}

/// Quantizes continuous touch-pan deltas (in points) into discrete arrow-key
/// or tmux scroll steps with bounded per-event emission and sub-step residual tracking.
public struct TerminalTrackpadQuantizer: Equatable, Sendable {
    public let arrowStepPt: Double
    public let scrollStepPt: Double
    public let maxStepsPerUpdate: Int

    public private(set) var mode: TerminalTrackpadScrollMode = .arrows
    public private(set) var isActive = false
    private var residualX: Double = 0
    private var residualY: Double = 0

    public init(
        arrowStepPt: Double = 18.0,
        scrollStepPt: Double = 30.0,
        maxStepsPerUpdate: Int = 8
    ) {
        self.arrowStepPt = max(4.0, arrowStepPt)
        self.scrollStepPt = max(6.0, scrollStepPt)
        self.maxStepsPerUpdate = max(1, maxStepsPerUpdate)
    }

    public mutating func begin(mode: TerminalTrackpadScrollMode = .arrows) {
        self.mode = mode
        self.isActive = true
        self.residualX = 0
        self.residualY = 0
    }

    public mutating func setMode(_ mode: TerminalTrackpadScrollMode) {
        guard self.mode != mode else { return }
        self.mode = mode
        self.residualX = 0
        self.residualY = 0
    }

    /// Consumes incremental pan translation (`deltaX`, `deltaY` in points) and
    /// emits discrete terminal steps. Rejects non-finite deltas safely.
    public mutating func update(deltaX: Double, deltaY: Double) -> [TerminalTrackpadStep] {
        guard isActive, deltaX.isFinite, deltaY.isFinite else { return [] }

        var steps: [TerminalTrackpadStep] = []
        switch mode {
        case .arrows:
            residualX += deltaX
            residualY += deltaY

            while steps.count < maxStepsPerUpdate {
                let absX = abs(residualX)
                let absY = abs(residualY)
                guard absX >= arrowStepPt || absY >= arrowStepPt else { break }

                if absX >= absY {
                    if residualX >= arrowStepPt {
                        residualX -= arrowStepPt
                        steps.append(.right)
                    } else if residualX <= -arrowStepPt {
                        residualX += arrowStepPt
                        steps.append(.left)
                    }
                } else {
                    if residualY >= arrowStepPt {
                        residualY -= arrowStepPt
                        steps.append(.down)
                    } else if residualY <= -arrowStepPt {
                        residualY += arrowStepPt
                        steps.append(.up)
                    }
                }
            }

            // Clamp runaway residuals after hitting per-update cap so fast flicks stay responsive.
            let maxResidual = arrowStepPt * Double(maxStepsPerUpdate)
            residualX = max(-maxResidual, min(maxResidual, residualX))
            residualY = max(-maxResidual, min(maxResidual, residualY))

        case .tmuxScroll:
            residualY += deltaY
            while steps.count < maxStepsPerUpdate {
                if residualY >= scrollStepPt {
                    // Dragging down reveals older scrollback (PageUp).
                    residualY -= scrollStepPt
                    steps.append(.scrollUp)
                } else if residualY <= -scrollStepPt {
                    // Dragging up advances toward newer output (PageDown).
                    residualY += scrollStepPt
                    steps.append(.scrollDown)
                } else {
                    break
                }
            }
            let maxResidual = scrollStepPt * Double(maxStepsPerUpdate)
            residualY = max(-maxResidual, min(maxResidual, residualY))
        }

        return steps
    }

    public mutating func end() {
        isActive = false
        residualX = 0
        residualY = 0
    }
}
