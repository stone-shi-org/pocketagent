import Foundation

// MARK: - Native Prompt Box Inline Autocomplete Engine (PA-460, Web PA-241..PA-247 & PA-254 Parity)
//
// Foundation-only (`PocketAgentCore`, shared across macOS, iPadOS, and iOS,
// extension-safe, zero network or synchronous disk I/O on the UI thread).
//
// Priority & matching rules (exact parity with `apps/web/src/agent/inline-completion.ts`):
// 1. Empty-box / prefix follow-up suggestion (`promptSuggestion`, idle & not dismissed).
// 2. Whole prompt-history entry ranked by frecency (`useCount` + 7-day half-life decay),
//    case-insensitive prefix once >= 3 non-blank chars are typed.
// 3. Model-free local prediction when no whole history entry matches:
//    - Mid-word: project/session vocabulary (session files, Jira keys, branches, slash commands,
//      code symbols, project files — frozen while streaming) -> n-gram mid-word / next-word ->
//      optional bundled English word dictionary (compiled once globally & lazy-loaded).
//    - Trailing horizontal space: 1-3 word next-word prediction from scope history n-gram table.
// 4. Async model continuation (`POST /api/complete`), strictly filling an empty ghost only
//    when local layers return nil and `autocompleteModelId` is configured.

// MARK: - Core Autocomplete Wire & Engine Models

public enum NativeAutocompleteSource: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case suggestion
    case history
    case ngram
    case vocabulary
    case dictionary
    case model
}

public enum NativeAutocompleteDevice: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case desktop
    case tablet
    case phone
}

public enum NativeAutocompleteContextLevel: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case basic
    case rich

    public static func parse(_ raw: String?) -> NativeAutocompleteContextLevel {
        raw == "rich" ? .rich : .basic
    }
}

public enum NativePromptCompletionWireMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case completions
    case chatCompletions = "chat-completions"
    case gemini

    public static func parse(_ raw: String?) -> NativePromptCompletionWireMode? {
        guard let raw else { return nil }
        return NativePromptCompletionWireMode(rawValue: raw)
    }
}

public struct NativePromptHistoryEntry: Identifiable, Equatable, Hashable, Sendable {
    /// Server row id, or `nil` for optimistic/offline entries not yet confirmed by the server.
    public let serverID: Int64?
    public let text: String
    public let createdAtMs: Int64
    public let lastUsedAtMs: Int64
    public let useCount: Int

    public var id: String {
        if let serverID {
            return "srv:\(serverID)"
        }
        return "local:\(text)"
    }

    public init(
        serverID: Int64? = nil,
        text: String,
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        lastUsedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        useCount: Int = 1
    ) {
        self.serverID = serverID
        self.text = text
        self.createdAtMs = createdAtMs
        self.lastUsedAtMs = lastUsedAtMs
        self.useCount = max(1, useCount)
    }

    public static func parse(dictionary raw: [String: Any]) -> NativePromptHistoryEntry? {
        guard let text = raw["text"] as? String, !text.isEmpty else { return nil }
        let id = (raw["id"] as? Int64) ?? (raw["id"] as? NSNumber)?.int64Value
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let createdAt = (raw["createdAt"] as? Int64) ?? (raw["createdAt"] as? NSNumber)?.int64Value ?? nowMs
        let lastUsedAt = (raw["lastUsedAt"] as? Int64) ?? (raw["lastUsedAt"] as? NSNumber)?.int64Value ?? createdAt
        let useCount = (raw["useCount"] as? Int) ?? (raw["useCount"] as? NSNumber)?.intValue ?? 1
        return NativePromptHistoryEntry(
            serverID: id,
            text: text,
            createdAtMs: createdAt,
            lastUsedAtMs: lastUsedAt,
            useCount: max(1, useCount)
        )
    }
}

public struct NativePromptHistoryScopeTarget: Equatable, Hashable, Sendable {
    public let scope: String?
    public let sessionID: String?
    public let chatID: String?
    public let projectPath: String?

    public init(
        scope: String? = nil,
        sessionID: String? = nil,
        chatID: String? = nil,
        projectPath: String? = nil
    ) {
        self.scope = scope
        self.sessionID = sessionID
        self.chatID = chatID
        self.projectPath = projectPath
    }

    /// Stable local cache key for this scope within a `(profileID, hostID)`.
    public var cacheKey: String {
        if let scope, !scope.isEmpty { return scope }
        if let projectPath, !projectPath.isEmpty {
            return "code:\(NativePromptHistoryScope.normalizeWorkspacePath(projectPath))"
        }
        if let sessionID, !sessionID.isEmpty { return "session:\(sessionID)" }
        if let chatID, !chatID.isEmpty { return "planner:\(chatID)" }
        return "default"
    }

    public var isEmpty: Bool {
        scope == nil && sessionID == nil && chatID == nil && projectPath == nil
    }
}

/// Workspace path canonicalization & server scope resolution matching
/// `apps/web/src/agent/prompt-history.ts`.
public enum NativePromptHistoryScope {
    public static let maxEntries = 500
    public static let plannerScope = "planner"
    public static let codeScopePrefix = "code:"

    /// Strips trailing slashes and rolls linked worktrees (`/.worktrees/<name>` or
    /// `\.worktrees\<name>`) up to the main checkout directory so all worktrees share history.
    public static func normalizeWorkspacePath(_ dir: String) -> String {
        var trimmed = dir.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") || trimmed.hasSuffix("\\") {
            trimmed.removeLast()
        }
        if let range = trimmed.range(of: "/.worktrees/") {
            return String(trimmed[..<range.lowerBound])
        }
        if let range = trimmed.range(of: "\\.worktrees\\") {
            return String(trimmed[..<range.lowerBound])
        }
        return trimmed
    }

    public static func isAbsoluteProjectPath(_ path: String) -> Bool {
        if path.hasPrefix("/") { return true }
        let chars = Array(path)
        if chars.count >= 3,
           chars[0].isASCII && chars[0].isLetter,
           chars[1] == ":",
           chars[2] == "/" || chars[2] == "\\" {
            return true
        }
        return false
    }

    public static func codeScope(for cwd: String?) -> String? {
        guard let cwd else { return nil }
        let normalized = normalizeWorkspacePath(cwd)
        guard !normalized.isEmpty, isAbsoluteProjectPath(normalized) else { return nil }
        return "\(codeScopePrefix)\(normalized)"
    }

    public static func resolveTarget(
        for target: FastPathTargetSelection,
        resolvedCwd: String?
    ) -> NativePromptHistoryScopeTarget? {
        switch target {
        case .plannerChat(let chatID, _, _, _, _):
            return NativePromptHistoryScopeTarget(
                scope: plannerScope,
                chatID: chatID
            )
        case .codingSession(let sessionID, _, _, _, let targetCwd, _, _):
            let effectiveCwd = [resolvedCwd, targetCwd]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty }
            let normalized = effectiveCwd.map(normalizeWorkspacePath)
            let scope = normalized.flatMap { isAbsoluteProjectPath($0) ? "\(codeScopePrefix)\($0)" : nil }
            return NativePromptHistoryScopeTarget(
                scope: scope,
                sessionID: sessionID,
                projectPath: normalized
            )
        case .conversation(_, _, _, _, let targetCwd):
            let effectiveCwd = [resolvedCwd, targetCwd]
                .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .first { !$0.isEmpty }
            let normalized = effectiveCwd.map(normalizeWorkspacePath)
            guard let normalized, !normalized.isEmpty else { return nil }
            let scope = isAbsoluteProjectPath(normalized) ? "\(codeScopePrefix)\(normalized)" : nil
            return NativePromptHistoryScopeTarget(
                scope: scope,
                projectPath: normalized
            )
        case .terminalSession, .notesVault, .docWorkspace:
            return nil
        }
    }
}

public struct NativePromptVocabularyResponse: Equatable, Hashable, Sendable {
    public let files: [String]
    public let branches: [String]

    public static let empty = NativePromptVocabularyResponse(files: [], branches: [])

    public init(files: [String], branches: [String]) {
        self.files = files
        self.branches = branches
    }

    public static func parse(data: Data) -> NativePromptVocabularyResponse {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return .empty
        }
        let files = (raw["files"] as? [String]) ?? []
        let branches = (raw["branches"] as? [String]) ?? []
        return NativePromptVocabularyResponse(files: files, branches: branches)
    }
}

public struct NativePlannerAutocompleteSettings: Equatable, Hashable, Sendable {
    public let autocompleteModelID: String?
    public let autocompleteContextLevel: NativeAutocompleteContextLevel
    public let autocompleteLogText: Bool

    public static let disabled = NativePlannerAutocompleteSettings(
        autocompleteModelID: nil,
        autocompleteContextLevel: .basic,
        autocompleteLogText: false
    )

    public init(
        autocompleteModelID: String?,
        autocompleteContextLevel: NativeAutocompleteContextLevel = .basic,
        autocompleteLogText: Bool = false
    ) {
        let trimmed = autocompleteModelID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.autocompleteModelID = (trimmed?.isEmpty == false) ? trimmed : nil
        self.autocompleteContextLevel = autocompleteContextLevel
        self.autocompleteLogText = autocompleteLogText
    }

    public var isModelAutocompleteEnabled: Bool {
        autocompleteModelID != nil
    }

    public static func parse(data: Data) -> NativePlannerAutocompleteSettings {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return .disabled
        }
        let modelID = raw["autocompleteModelId"] as? String
        let contextLevel = NativeAutocompleteContextLevel.parse(raw["autocompleteContextLevel"] as? String)
        let logText = (raw["autocompleteLogText"] as? Bool) ?? false
        return NativePlannerAutocompleteSettings(
            autocompleteModelID: modelID,
            autocompleteContextLevel: contextLevel,
            autocompleteLogText: logText
        )
    }
}

public struct NativePromptCompletionRequest: Encodable, Equatable, Sendable {
    public let text: String
    public let scope: String?
    public let sessionId: String?
    public let chatId: String?
    public let projectPath: String?
    public let lastAssistantReply: String?
    public let recentPrompts: [String]?
    public let recentUserPrompts: [String]?
    public let touchedFiles: [String]?
    public let warmup: Bool?
    public let device: NativeAutocompleteDevice?

    public init(
        text: String,
        scope: String? = nil,
        sessionId: String? = nil,
        chatId: String? = nil,
        projectPath: String? = nil,
        lastAssistantReply: String? = nil,
        recentPrompts: [String]? = nil,
        recentUserPrompts: [String]? = nil,
        touchedFiles: [String]? = nil,
        warmup: Bool? = nil,
        device: NativeAutocompleteDevice? = nil
    ) {
        self.text = text
        self.scope = scope
        self.sessionId = sessionId
        self.chatId = chatId
        self.projectPath = projectPath
        self.lastAssistantReply = lastAssistantReply
        self.recentPrompts = recentPrompts
        self.recentUserPrompts = recentUserPrompts
        self.touchedFiles = touchedFiles
        self.warmup = warmup
        self.device = device
    }
}

public struct NativePromptCompletionResponse: Equatable, Sendable {
    public let completion: String
    public let latencyMs: Int?
    public let wireMode: NativePromptCompletionWireMode?
    public let requestID: String?
    public let modelID: String?
    public let contextLevel: NativeAutocompleteContextLevel?

    public static let empty = NativePromptCompletionResponse(
        completion: "",
        latencyMs: nil,
        wireMode: nil,
        requestID: nil,
        modelID: nil,
        contextLevel: nil
    )

    public init(
        completion: String,
        latencyMs: Int? = nil,
        wireMode: NativePromptCompletionWireMode? = nil,
        requestID: String? = nil,
        modelID: String? = nil,
        contextLevel: NativeAutocompleteContextLevel? = nil
    ) {
        self.completion = completion
        self.latencyMs = latencyMs
        self.wireMode = wireMode
        self.requestID = requestID
        self.modelID = modelID
        self.contextLevel = contextLevel
    }

    public static func parse(data: Data) -> NativePromptCompletionResponse {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return .empty
        }
        let completion = (raw["completion"] as? String) ?? ""
        let latencyMs = (raw["latencyMs"] as? Int) ?? (raw["latencyMs"] as? NSNumber)?.intValue
        let wireMode = NativePromptCompletionWireMode.parse(raw["wireMode"] as? String)
        let requestID = raw["requestId"] as? String
        let modelID = raw["modelId"] as? String
        let contextLevel = (raw["contextLevel"] as? String).map(NativeAutocompleteContextLevel.parse)
        return NativePromptCompletionResponse(
            completion: completion,
            latencyMs: latencyMs,
            wireMode: wireMode,
            requestID: requestID,
            modelID: modelID,
            contextLevel: contextLevel
        )
    }
}

public struct NativePendingModelCompletion: Equatable, Sendable {
    public let baseText: String
    public let remainder: String
    public let requestID: String?
    public let modelID: String?
    public let wireMode: NativePromptCompletionWireMode?
    public let latencyMs: Int?
    public let contextLevel: NativeAutocompleteContextLevel?

    public init(
        baseText: String,
        remainder: String,
        requestID: String? = nil,
        modelID: String? = nil,
        wireMode: NativePromptCompletionWireMode? = nil,
        latencyMs: Int? = nil,
        contextLevel: NativeAutocompleteContextLevel? = nil
    ) {
        self.baseText = baseText
        self.remainder = remainder
        self.requestID = requestID
        self.modelID = modelID
        self.wireMode = wireMode
        self.latencyMs = latencyMs
        self.contextLevel = contextLevel
    }
}

public struct NativeInlineCompletion: Equatable, Sendable {
    public let fullText: String
    public let remainder: String
    public let displayRemainder: String
    public let source: NativeAutocompleteSource
    public let multiline: Bool
    public let requestID: String?
    public let modelID: String?
    public let wireMode: NativePromptCompletionWireMode?
    public let latencyMs: Int?
    public let contextLevel: NativeAutocompleteContextLevel?

    public init(
        fullText: String,
        remainder: String,
        displayRemainder: String,
        source: NativeAutocompleteSource,
        multiline: Bool,
        requestID: String? = nil,
        modelID: String? = nil,
        wireMode: NativePromptCompletionWireMode? = nil,
        latencyMs: Int? = nil,
        contextLevel: NativeAutocompleteContextLevel? = nil
    ) {
        self.fullText = fullText
        self.remainder = remainder
        self.displayRemainder = displayRemainder
        self.source = source
        self.multiline = multiline
        self.requestID = requestID
        self.modelID = modelID
        self.wireMode = wireMode
        self.latencyMs = latencyMs
        self.contextLevel = contextLevel
    }
}

public struct NativeInlineCompletionCaret: Equatable, Sendable {
    /// UTF-16 offset (matching `NSRange` / `UITextView.selectedRange` / `NSTextView.selectedRange`).
    public let selectionStart: Int
    public let selectionEnd: Int

    public init(selectionStart: Int, selectionEnd: Int) {
        self.selectionStart = selectionStart
        self.selectionEnd = selectionEnd
    }

    public static func collapsedAtEnd(of text: String) -> NativeInlineCompletionCaret {
        let len = text.utf16.count
        return NativeInlineCompletionCaret(selectionStart: len, selectionEnd: len)
    }

    public func isCollapsedAtEnd(of text: String) -> Bool {
        let len = text.utf16.count
        return selectionStart == len && selectionEnd == len
    }
}

public struct NativeInlineCompletionOptions: Sendable {
    public var busy: Bool
    public var disabled: Bool
    public var isLocked: Bool
    public var isComposing: Bool
    public var pickerOpen: Bool
    public var mentionOpen: Bool
    public var historyPickerOpen: Bool
    public var isVoiceRecording: Bool
    public var isTranscribing: Bool
    public var dismissed: Bool
    public var suggestionDismissed: Bool
    public var ngramTable: NativeNgramTable?
    public var vocabulary: NativeCompletionVocabulary?
    public var wordDictionary: NativeWordDictionary?
    public var modelCompletion: NativePendingModelCompletion?
    public var nowMs: Int64?

    public init(
        busy: Bool = false,
        disabled: Bool = false,
        isLocked: Bool = false,
        isComposing: Bool = false,
        pickerOpen: Bool = false,
        mentionOpen: Bool = false,
        historyPickerOpen: Bool = false,
        isVoiceRecording: Bool = false,
        isTranscribing: Bool = false,
        dismissed: Bool = false,
        suggestionDismissed: Bool = false,
        ngramTable: NativeNgramTable? = nil,
        vocabulary: NativeCompletionVocabulary? = nil,
        wordDictionary: NativeWordDictionary? = nil,
        modelCompletion: NativePendingModelCompletion? = nil,
        nowMs: Int64? = nil
    ) {
        self.busy = busy
        self.disabled = disabled
        self.isLocked = isLocked
        self.isComposing = isComposing
        self.pickerOpen = pickerOpen
        self.mentionOpen = mentionOpen
        self.historyPickerOpen = historyPickerOpen
        self.isVoiceRecording = isVoiceRecording
        self.isTranscribing = isTranscribing
        self.dismissed = dismissed
        self.suggestionDismissed = suggestionDismissed
        self.ngramTable = ngramTable
        self.vocabulary = vocabulary
        self.wordDictionary = wordDictionary
        self.modelCompletion = modelCompletion
        self.nowMs = nowMs
    }
}

public enum NativeInlineCompletionKey: Equatable, Sendable {
    case tab
    case arrowRight
    case escape
    case other
}

public struct NativeInlineCompletionKeyEvent: Equatable, Sendable {
    public let key: NativeInlineCompletionKey
    public let shift: Bool
    public let control: Bool
    public let option: Bool
    public let command: Bool

    public init(
        key: NativeInlineCompletionKey,
        shift: Bool = false,
        control: Bool = false,
        option: Bool = false,
        command: Bool = false
    ) {
        self.key = key
        self.shift = shift
        self.control = control
        self.option = option
        self.command = command
    }
}

public enum NativeInlineCompletionKeyAction: Equatable, Sendable {
    case acceptAll
    case acceptWord
    case dismiss
}

// MARK: - Layer 2: Frecency Scorer (`apps/web/src/agent/frecency.ts`)

public enum NativeFrecencyScorer {
    /// Recency half-life: 7 days in milliseconds.
    public static let halfLifeMs: Double = 7 * 24 * 60 * 60 * 1000
    public static let scoreTieEpsilon: Double = 1e-12

    public static func score(
        useCount: Int,
        lastUsedAtMs: Int64,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        halfLifeMs: Double = NativeFrecencyScorer.halfLifeMs
    ) -> Double {
        let count = Double(max(1, useCount))
        let ageMs = Double(max(0, nowMs - lastUsedAtMs))
        let decay = halfLifeMs > 0 ? pow(0.5, ageMs / halfLifeMs) : 1.0
        return log2(count + 1.0) * decay
    }

    public static func rankByFrecency(
        _ entries: [NativePromptHistoryEntry],
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        halfLifeMs: Double = NativeFrecencyScorer.halfLifeMs
    ) -> [NativePromptHistoryEntry] {
        let decorated = entries.enumerated().map { idx, entry in
            (
                entry: entry,
                index: idx,
                score: score(
                    useCount: entry.useCount,
                    lastUsedAtMs: entry.lastUsedAtMs,
                    nowMs: nowMs,
                    halfLifeMs: halfLifeMs
                )
            )
        }
        let sorted = decorated.sorted { a, b in
            let diff = b.score - a.score
            if abs(diff) > scoreTieEpsilon {
                return diff < 0 // b.score < a.score -> a comes first
            }
            if a.entry.lastUsedAtMs != b.entry.lastUsedAtMs {
                return a.entry.lastUsedAtMs > b.entry.lastUsedAtMs
            }
            return a.index < b.index
        }
        return sorted.map(\.entry)
    }

    /// Finds the highest-frecency history entry that starts with `typedText`
    /// (case-insensitive) and is strictly longer than `typedText`.
    public static func findBestMatch(
        history: [NativePromptHistoryEntry],
        typedText: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        halfLifeMs: Double = NativeFrecencyScorer.halfLifeMs
    ) -> String? {
        let lowerTyped = typedText.lowercased()
        let typedCount = typedText.count

        var bestText: String?
        var bestScore: Double = -1
        var bestLastUsed: Int64 = Int64.min
        var bestIndex: Int = Int.max

        for (idx, entry) in history.enumerated() {
            let candidate = entry.text
            guard candidate.count > typedCount,
                  candidate.lowercased().hasPrefix(lowerTyped) else {
                continue
            }
            let s = score(
                useCount: entry.useCount,
                lastUsedAtMs: entry.lastUsedAtMs,
                nowMs: nowMs,
                halfLifeMs: halfLifeMs
            )
            let betterScore = (s - bestScore) > scoreTieEpsilon
            let tiedScore = abs(s - bestScore) <= scoreTieEpsilon
            let betterRecency = tiedScore && (
                entry.lastUsedAtMs > bestLastUsed
                || (entry.lastUsedAtMs == bestLastUsed && idx < bestIndex)
            )
            if bestText == nil || betterScore || betterRecency {
                bestText = candidate
                bestScore = s
                bestLastUsed = entry.lastUsedAtMs
                bestIndex = idx
            }
        }
        return bestText
    }

    /// Filters newest-first history entries by case-insensitive substring query for the recent-prompts picker.
    public static func filterRecentPrompts(
        _ entries: [NativePromptHistoryEntry],
        query: String
    ) -> [NativePromptHistoryEntry] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return entries }
        return entries.filter { $0.text.lowercased().contains(needle) }
    }
}

// MARK: - Layer 3a: N-gram Next-Word Predictor (`apps/web/src/agent/ngram.ts`)

public struct NativeNgramBestContinuation: Equatable, Sendable {
    public let word: String
    public let lower: String
    public let count: Int
    public let total: Int
    public let share: Double

    public init(word: String, lower: String, count: Int, total: Int, share: Double) {
        self.word = word
        self.lower = lower
        self.count = count
        self.total = total
        self.share = share
    }
}

public struct NativeNgramTable: Equatable, Sendable {
    public static let defaultMinCount = 2
    public static let defaultMinShare = 0.6
    public static let defaultMaxPredictWords = 3
    public static let defaultMaxTokensPerEntry = 200

    public let bigrams: [String: NativeNgramBestContinuation]
    public let trigrams: [String: NativeNgramBestContinuation]
    public let entryCount: Int
    public let tokenCount: Int
    public let minCount: Int
    public let minShare: Double

    public static let empty = NativeNgramTable(
        bigrams: [:],
        trigrams: [:],
        entryCount: 0,
        tokenCount: 0,
        minCount: defaultMinCount,
        minShare: defaultMinShare
    )

    public init(
        bigrams: [String: NativeNgramBestContinuation],
        trigrams: [String: NativeNgramBestContinuation],
        entryCount: Int,
        tokenCount: Int,
        minCount: Int,
        minShare: Double
    ) {
        self.bigrams = bigrams
        self.trigrams = trigrams
        self.entryCount = entryCount
        self.tokenCount = tokenCount
        self.minCount = minCount
        self.minShare = minShare
    }
}

public enum NativeNgramPredictor {
    private struct WordCountBucket {
        var count: Int
        var word: String
        var wordWeight: Int
    }

    /// Splits a prompt into per-line word arrays so n-gram context never bridges lines.
    public static func tokenizePromptLines(
        _ text: String,
        maxTokens: Int = NativeNgramTable.defaultMaxTokensPerEntry
    ) -> [[String]] {
        guard !text.isEmpty, maxTokens > 0 else { return [] }
        var lines: [[String]] = []
        var remaining = maxTokens

        let rawLines = text.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r" })
        for rawLine in rawLines {
            guard remaining > 0 else { break }
            if rawLine.isEmpty { continue }
            var tokens: [String] = []
            var current = ""
            for scalar in rawLine.unicodeScalars {
                let v = scalar.value
                let isSpace = v == 32 || v == 9 || v == 160 || v == 12 || v == 11
                if isSpace {
                    if !current.isEmpty {
                        tokens.append(current)
                        current.removeAll(keepingCapacity: true)
                        remaining -= 1
                        if remaining == 0 { break }
                    }
                } else {
                    current.unicodeScalars.append(scalar)
                }
            }
            if !current.isEmpty && remaining > 0 {
                tokens.append(current)
                remaining -= 1
            }
            if !tokens.isEmpty {
                lines.append(tokens)
            }
        }
        return lines
    }

    public static func buildTable(
        from entries: [NativePromptHistoryEntry],
        minCount: Int = NativeNgramTable.defaultMinCount,
        minShare: Double = NativeNgramTable.defaultMinShare,
        maxTokensPerEntry: Int = NativeNgramTable.defaultMaxTokensPerEntry
    ) -> NativeNgramTable {
        var rawBigrams: [String: [String: WordCountBucket]] = [:]
        var rawTrigrams: [String: [String: WordCountBucket]] = [:]
        var tokenCount = 0

        func record(
            _ map: inout [String: [String: WordCountBucket]],
            key: String,
            nextRaw: String,
            nextLower: String,
            weight: Int
        ) {
            if var inner = map[key] {
                if var existing = inner[nextLower] {
                    existing.count += weight
                    if weight > existing.wordWeight {
                        existing.word = nextRaw
                        existing.wordWeight = weight
                    }
                    inner[nextLower] = existing
                } else {
                    inner[nextLower] = WordCountBucket(count: weight, word: nextRaw, wordWeight: weight)
                }
                map[key] = inner
            } else {
                map[key] = [nextLower: WordCountBucket(count: weight, word: nextRaw, wordWeight: weight)]
            }
        }

        func finalize(_ raw: [String: [String: WordCountBucket]]) -> [String: NativeNgramBestContinuation] {
            var result: [String: NativeNgramBestContinuation] = [:]
            result.reserveCapacity(raw.count)
            for (key, inner) in raw {
                var total = 0
                var bestLower = ""
                var bestBucket: WordCountBucket?
                for (lower, bucket) in inner {
                    total += bucket.count
                    if let currentBest = bestBucket {
                        if bucket.count > currentBest.count {
                            bestBucket = bucket
                            bestLower = lower
                        }
                    } else {
                        bestBucket = bucket
                        bestLower = lower
                    }
                }
                guard let winner = bestBucket, total > 0, winner.count >= minCount else { continue }
                let share = Double(winner.count) / Double(total)
                guard share >= minShare else { continue }
                result[key] = NativeNgramBestContinuation(
                    word: winner.word,
                    lower: bestLower,
                    count: winner.count,
                    total: total,
                    share: share
                )
            }
            return result
        }

        for entry in entries {
            let weight = max(1, entry.useCount)
            let lines = tokenizePromptLines(entry.text, maxTokens: maxTokensPerEntry)
            for tokens in lines {
                let len = tokens.count
                tokenCount += len
                guard len >= 3 else { continue }
                let lowers = tokens.map { $0.lowercased() }
                for i in 2..<len {
                    let nextRaw = tokens[i]
                    let nextLower = lowers[i]
                    let biKey = "\(lowers[i - 2])\u{0}\(lowers[i - 1])"
                    record(&rawBigrams, key: biKey, nextRaw: nextRaw, nextLower: nextLower, weight: weight)
                    if i >= 3 {
                        let triKey = "\(lowers[i - 3])\u{0}\(lowers[i - 2])\u{0}\(lowers[i - 1])"
                        record(&rawTrigrams, key: triKey, nextRaw: nextRaw, nextLower: nextLower, weight: weight)
                    }
                }
            }
        }

        return NativeNgramTable(
            bigrams: finalize(rawBigrams),
            trigrams: finalize(rawTrigrams),
            entryCount: entries.count,
            tokenCount: tokenCount,
            minCount: minCount,
            minShare: minShare
        )
    }

    public static func predictNextWords(
        table: NativeNgramTable,
        contextWords: [String],
        maxWords: Int = NativeNgramTable.defaultMaxPredictWords,
        prefixFilter: String? = nil
    ) -> [String]? {
        guard contextWords.count >= 2 else { return nil }
        guard !table.bigrams.isEmpty || !table.trigrams.isEmpty else { return nil }

        let boundedMax = max(1, min(maxWords, 3))
        let prefixLower = prefixFilter.flatMap { $0.isEmpty ? nil : $0.lowercased() }

        let start = max(0, contextWords.count - 3)
        var ctx = contextWords[start...].map { $0.lowercased() }
        var predicted: [String] = []

        for step in 0..<boundedMax {
            let hit = lookupBestContinuation(table: table, contextLowers: ctx)
            guard let hit else { break }

            if step == 0, let prefixLower {
                guard hit.lower.hasPrefix(prefixLower), hit.word.count > prefixLower.count else {
                    return nil
                }
            }

            if step > 0, let last = ctx.last, hit.lower == last {
                break
            }

            predicted.append(hit.word)
            ctx.append(hit.lower)
        }

        return predicted.isEmpty ? nil : predicted
    }

    public static func trailingLineWords(_ text: String) -> [String] {
        let lastLine: Substring
        if let idx = text.lastIndex(where: { $0 == "\n" || $0 == "\r" }) {
            lastLine = text[text.index(after: idx)...]
        } else {
            lastLine = text[...]
        }
        let trimmed = lastLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        return trimmed.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    }

    private static func lookupBestContinuation(
        table: NativeNgramTable,
        contextLowers: [String]
    ) -> NativeNgramBestContinuation? {
        let len = contextLowers.count
        if len >= 3 {
            let triKey = "\(contextLowers[len - 3])\u{0}\(contextLowers[len - 2])\u{0}\(contextLowers[len - 1])"
            if let hit = table.trigrams[triKey] { return hit }
        }
        if len >= 2 {
            let biKey = "\(contextLowers[len - 2])\u{0}\(contextLowers[len - 1])"
            if let hit = table.bigrams[biKey] { return hit }
        }
        return nil
    }
}

// MARK: - Layer 3b: Project & Session Vocabulary (`apps/web/src/agent/vocabulary.ts`)

public enum NativeVocabularyKind: String, Equatable, Hashable, Sendable {
    case sessionFile = "session_file"
    case projectFile = "project_file"
    case symbol
    case jiraKey = "jira_key"
    case branch
    case command
}

public struct NativeVocabularyEntry: Equatable, Hashable, Sendable {
    public let value: String
    public let lower: String
    public let kind: NativeVocabularyKind
    public let priority: Int

    public init(value: String, lower: String, kind: NativeVocabularyKind, priority: Int) {
        self.value = value
        self.lower = lower
        self.kind = kind
        self.priority = priority
    }
}

public struct NativeCompletionVocabulary: Equatable, Sendable {
    public let entries: [NativeVocabularyEntry]
    public let byPrefix2: [String: [NativeVocabularyEntry]]

    public static let empty = NativeCompletionVocabulary(entries: [], byPrefix2: [:])

    public init(entries: [NativeVocabularyEntry], byPrefix2: [String: [NativeVocabularyEntry]]) {
        self.entries = entries
        self.byPrefix2 = byPrefix2
    }
}

public struct NativeVocabularySources: Sendable {
    public var projectFiles: [String]
    public var sessionFiles: [String]
    public var symbols: [String]
    public var branches: [String]
    public var jiraKeys: [String]
    public var commands: [NativeSlashCommandInfo]

    public init(
        projectFiles: [String] = [],
        sessionFiles: [String] = [],
        symbols: [String] = [],
        branches: [String] = [],
        jiraKeys: [String] = [],
        commands: [NativeSlashCommandInfo] = []
    ) {
        self.projectFiles = projectFiles
        self.sessionFiles = sessionFiles
        self.symbols = symbols
        self.branches = branches
        self.jiraKeys = jiraKeys
        self.commands = commands
    }
}

public struct NativeExtractedTranscriptVocabulary: Equatable, Sendable {
    public let files: [String]
    public let symbols: [String]
    public let jiraKeys: [String]
    public let branches: [String]

    public static let empty = NativeExtractedTranscriptVocabulary(
        files: [],
        symbols: [],
        jiraKeys: [],
        branches: []
    )
}

public enum NativeVocabularyBuilder {
    public static let minPrefixChars = 3

    private static let prioritySessionBasename = 60
    private static let priorityJiraKey = 55
    private static let priorityBranch = 52
    private static let priorityCommand = 50
    private static let prioritySymbol = 45
    private static let priorityProjectBasename = 40
    private static let prioritySessionPath = 35
    private static let priorityCommandTerminalOnly = 30
    private static let priorityProjectPath = 25

    private static let maxToolItemsScanned = 60
    private static let maxTextItemsScanned = 40
    private static let maxCharsPerToolField = 4_000
    private static let maxExtractedSymbols = 400

    private static let commonEnglishStopwords: Set<String> = [
        "the", "and", "for", "are", "but", "not", "you", "all", "can", "had",
        "her", "was", "one", "our", "out", "has", "his", "how", "its", "may",
        "new", "now", "old", "see", "two", "way", "who", "did", "get", "let",
        "put", "say", "she", "too", "use", "with", "this", "that", "from", "have",
        "they", "will", "what", "when", "make", "like", "just", "into", "over", "such",
        "only", "come", "than", "then", "them", "some", "also", "more", "very", "your",
        "been", "were", "does", "done", "here", "there", "where", "which", "about", "after",
        "before", "could", "would", "should", "please",
    ]

    private static let jiraKeyRegex = try! NSRegularExpression(pattern: #"\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b"#)
    private static let branchJiraRegex = try! NSRegularExpression(
        pattern: #"(?:^|[/\-_])([a-z]{2,10}-\d{1,6})(?:$|[/\-_])"#,
        options: [.caseInsensitive]
    )
    private static let prefixedBranchRegex = try! NSRegularExpression(
        pattern: #"\b((?:epic|feat|feature|fix|bugfix|hotfix|chore|docs|refactor|release|ci|test)\/[A-Za-z0-9._/-]{2,60})\b"#
    )
    private static let gitBranchCmdRegex = try! NSRegularExpression(
        pattern: #"\bgit\s+(?:checkout(?:\s+-b)?|switch(?:\s+-c)?|merge|rebase|branch\s+-[dDmM])\s+([A-Za-z0-9._/-]{2,80})"#
    )
    private static let declarationSymbolRegex = try! NSRegularExpression(
        pattern: #"\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum|def|fn|struct|trait|impl|func|protocol|actor)\s+([A-Za-z_$][A-Za-z0-9_$]{3,64})\b"#
    )
    private static let identifierSymbolRegex = try! NSRegularExpression(
        pattern: #"\b([A-Za-z_$][A-Za-z0-9_$]{3,64})\b"#
    )
    private static let trailingTokenRegex = try! NSRegularExpression(pattern: #"([^\s()\[\]{}'"`,;<>]+)$"#)

    private static func basenameOf(_ filePath: String) -> String {
        var normalized = filePath.replacingOccurrences(of: "\\", with: "/")
        while normalized.hasSuffix("/") { normalized.removeLast() }
        if let idx = normalized.lastIndex(of: "/") {
            return String(normalized[normalized.index(after: idx)...])
        }
        return normalized
    }

    private static func normalizeRelativeFilePath(_ filePath: String, cwd: String?) -> String {
        var clean = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        if clean.hasPrefix("./") {
            clean.removeFirst(2)
        }
        guard !clean.isEmpty else { return "" }
        if var cleanCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/") {
            while cleanCwd.hasSuffix("/") { cleanCwd.removeLast() }
            if !cleanCwd.isEmpty, clean.hasPrefix("\(cleanCwd)/") {
                return String(clean.dropFirst(cleanCwd.count + 1))
            }
        }
        return clean
    }

    private static func isInterestingSymbol(_ token: String) -> Bool {
        let len = token.count
        guard len >= 4, len <= 64 else { return false }
        var hasLower = false
        var hasUpper = false
        var hasUnderscore = false
        var hasLowerToUpper = false
        var upperRun = 0
        var hasMultiUpperToLower = false
        var prevWasLower = false

        for ch in token.unicodeScalars {
            let v = ch.value
            let isLower = v >= 97 && v <= 122
            let isUpper = v >= 65 && v <= 90
            if isLower {
                hasLower = true
                if upperRun >= 2 { hasMultiUpperToLower = true }
                upperRun = 0
                prevWasLower = true
            } else if isUpper {
                hasUpper = true
                if prevWasLower { hasLowerToUpper = true }
                upperRun += 1
                prevWasLower = false
            } else {
                if v == 95 { hasUnderscore = true }
                upperRun = 0
                prevWasLower = false
            }
        }

        if hasUnderscore && (hasLower || hasUpper) { return true }
        if hasLower && hasUpper {
            return hasLowerToUpper || hasMultiUpperToLower
        }
        return false
    }

    private static func captureGroup1(_ regex: NSRegularExpression, in text: String) -> [String] {
        guard !text.isEmpty else { return [] }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var out: [String] = []
        out.reserveCapacity(matches.count)
        for m in matches {
            let r = m.range(at: 1)
            if r.location != NSNotFound {
                out.append(ns.substring(with: r))
            }
        }
        return out
    }

    public static func extractJiraKeys(from text: String) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for key in captureGroup1(jiraKeyRegex, in: text) {
            if seen.insert(key).inserted { out.append(key) }
        }
        return out
    }

    public static func extractJiraKeysFromBranch(_ branch: String) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for raw in captureGroup1(branchJiraRegex, in: branch) {
            let key = raw.uppercased()
            if seen.insert(key).inserted { out.append(key) }
        }
        return out
    }

    public static func extractBranchNames(from text: String) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for branch in captureGroup1(gitBranchCmdRegex, in: text) {
            if !branch.hasPrefix("-"), seen.insert(branch).inserted {
                out.append(branch)
            }
        }
        for branch in captureGroup1(prefixedBranchRegex, in: text) {
            if seen.insert(branch).inserted {
                out.append(branch)
            }
        }
        return out
    }

    public static func extractSymbols(from text: String, limit: Int = 120) -> [String] {
        guard !text.isEmpty, limit > 0 else { return [] }
        let slice = text.count > maxCharsPerToolField ? String(text.prefix(maxCharsPerToolField)) : text
        var seen: Set<String> = []
        var out: [String] = []

        for sym in captureGroup1(declarationSymbolRegex, in: slice) {
            if seen.insert(sym).inserted {
                out.append(sym)
                if out.count >= limit { return out }
            }
        }
        for sym in captureGroup1(identifierSymbolRegex, in: slice) {
            if isInterestingSymbol(sym), seen.insert(sym).inserted {
                out.append(sym)
                if out.count >= limit { return out }
            }
        }
        return out
    }

    /// Extracts file paths, code symbols, Jira issue keys, and branch names from the
    /// current session's timeline. Bounded and called only when not streaming so
    /// per-token streaming updates never stall typing.
    public static func extractTranscriptVocabulary(
        timeline: [NativeChatTimelineItem],
        touchedFiles: [String] = [],
        cwd: String? = nil
    ) -> NativeExtractedTranscriptVocabulary {
        var fileSet: Set<String> = []
        var files: [String] = []
        var symbolSet: Set<String> = []
        var symbols: [String] = []
        var jiraSet: Set<String> = []
        var jiraKeys: [String] = []
        var branchSet: Set<String> = []
        var branches: [String] = []

        func addFile(_ raw: String) {
            let rel = normalizeRelativeFilePath(raw, cwd: cwd)
            if !rel.isEmpty, fileSet.insert(rel).inserted {
                files.append(rel)
            }
        }

        func addJira(_ text: String) {
            for k in extractJiraKeys(from: text) where jiraSet.insert(k).inserted {
                jiraKeys.append(k)
            }
        }

        func addBranches(_ text: String) {
            for b in extractBranchNames(from: text) {
                if branchSet.insert(b).inserted { branches.append(b) }
                for k in extractJiraKeysFromBranch(b) where jiraSet.insert(k).inserted {
                    jiraKeys.append(k)
                }
            }
        }

        func addSymbols(_ text: String, maxAdd: Int) {
            guard symbolSet.count < maxExtractedSymbols else { return }
            let remaining = min(maxAdd, maxExtractedSymbols - symbolSet.count)
            for sym in extractSymbols(from: text, limit: remaining) where symbolSet.insert(sym).inserted {
                symbols.append(sym)
            }
        }

        for f in touchedFiles {
            addFile(f)
        }

        var toolCount = 0
        var textCount = 0
        for item in timeline.reversed() {
            switch item {
            case .toolCall(let tool):
                guard toolCount < maxToolItemsScanned else { continue }
                toolCount += 1
                if let fp = tool.filePath, !fp.isEmpty { addFile(fp) }
                if !tool.summary.isEmpty {
                    addJira(tool.summary)
                    addBranches(tool.summary)
                }
                if let preview = tool.inputPreview, !preview.isEmpty {
                    addJira(preview)
                    addBranches(preview)
                    addSymbols(preview, maxAdd: maxExtractedSymbols)
                }
                if let output = tool.outputPreview, !output.isEmpty {
                    let sample = output.count > maxCharsPerToolField ? String(output.prefix(maxCharsPerToolField)) : output
                    addJira(sample)
                    addBranches(sample)
                    addSymbols(sample, maxAdd: 80)
                }

            case .message(_, _, let text, _, _, _):
                guard textCount < maxTextItemsScanned else { continue }
                textCount += 1
                let sample = text.count > maxCharsPerToolField ? String(text.prefix(maxCharsPerToolField)) : text
                addJira(sample)
                addBranches(sample)

            case .thinking, .browserHelp, .notice, .turnFooter:
                continue
            }
        }

        return NativeExtractedTranscriptVocabulary(
            files: files,
            symbols: symbols,
            jiraKeys: jiraKeys,
            branches: branches
        )
    }

    public static func build(_ sources: NativeVocabularySources) -> NativeCompletionVocabulary {
        var bestByValue: [String: NativeVocabularyEntry] = [:]

        func add(_ rawValue: String, kind: NativeVocabularyKind, priority: Int) {
            let value = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard value.count >= minPrefixChars + 1 else { return }
            if let existing = bestByValue[value], existing.priority >= priority {
                return
            }
            bestByValue[value] = NativeVocabularyEntry(
                value: value,
                lower: value.lowercased(),
                kind: kind,
                priority: priority
            )
        }

        for raw in sources.sessionFiles {
            var normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "\\", with: "/")
            if normalized.hasPrefix("./") { normalized.removeFirst(2) }
            guard !normalized.isEmpty else { continue }
            let base = basenameOf(normalized)
            if !base.isEmpty { add(base, kind: .sessionFile, priority: prioritySessionBasename) }
            if normalized.contains("/") {
                add(normalized, kind: .sessionFile, priority: prioritySessionPath)
            }
        }

        for raw in sources.projectFiles {
            var normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "\\", with: "/")
            if normalized.hasPrefix("./") { normalized.removeFirst(2) }
            guard !normalized.isEmpty else { continue }
            let base = basenameOf(normalized)
            if !base.isEmpty { add(base, kind: .projectFile, priority: priorityProjectBasename) }
            if normalized.contains("/") {
                add(normalized, kind: .projectFile, priority: priorityProjectPath)
            }
        }

        for sym in sources.symbols {
            add(sym, kind: .symbol, priority: prioritySymbol)
        }

        for key in sources.jiraKeys {
            add(key, kind: .jiraKey, priority: priorityJiraKey)
        }

        for branch in sources.branches {
            add(branch, kind: .branch, priority: priorityBranch)
            for key in extractJiraKeysFromBranch(branch) {
                add(key, kind: .jiraKey, priority: priorityJiraKey - 1)
            }
        }

        for cmd in sources.commands {
            let prio = cmd.isTerminalOnly ? priorityCommandTerminalOnly : priorityCommand
            add("/\(cmd.name)", kind: .command, priority: prio)
            for alias in cmd.aliases {
                add("/\(alias)", kind: .command, priority: prio - 1)
            }
        }

        let entries = Array(bestByValue.values)
        var byPrefix2: [String: [NativeVocabularyEntry]] = [:]
        for entry in entries {
            let key = String(entry.lower.prefix(2))
            byPrefix2[key, default: []].append(entry)
        }

        return NativeCompletionVocabulary(entries: entries, byPrefix2: byPrefix2)
    }

    public static func extractTrailingToken(_ text: String) -> String {
        guard let last = text.unicodeScalars.last else { return "" }
        let v = last.value
        if v == 32 || v == 9 || v == 10 || v == 13 { return "" }
        let ns = text as NSString
        guard let match = trailingTokenRegex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)),
              match.range(at: 1).location != NSNotFound else {
            return ""
        }
        return ns.substring(with: match.range(at: 1))
    }

    public static func matchToken(
        _ token: String,
        in vocabulary: NativeCompletionVocabulary?
    ) -> NativeVocabularyEntry? {
        guard let vocabulary, !token.isEmpty, token.count >= minPrefixChars else { return nil }
        guard !token.hasPrefix("@") else { return nil }

        let lower = token.lowercased()
        if token == lower && commonEnglishStopwords.contains(lower) {
            return nil
        }

        let key = String(lower.prefix(2))
        guard let bucket = vocabulary.byPrefix2[key], !bucket.isEmpty else { return nil }

        let tokenLen = token.count
        var best: NativeVocabularyEntry?
        var bestExactCase = false

        for entry in bucket {
            guard entry.value.count > tokenLen, entry.lower.hasPrefix(lower) else { continue }
            let exactCase = entry.value.hasPrefix(token)
            guard let current = best else {
                best = entry
                bestExactCase = exactCase
                continue
            }
            if exactCase != bestExactCase {
                if exactCase {
                    best = entry
                    bestExactCase = true
                }
                continue
            }
            if entry.priority != current.priority {
                if entry.priority > current.priority {
                    best = entry
                    bestExactCase = exactCase
                }
                continue
            }
            if entry.value.count != current.value.count {
                if entry.value.count < current.value.count {
                    best = entry
                    bestExactCase = exactCase
                }
                continue
            }
            if entry.value < current.value {
                best = entry
                bestExactCase = exactCase
            }
        }
        return best
    }
}

// MARK: - Layer 4: Bundled English Word Dictionary (`apps/web/src/agent/dictionary.ts`)

public struct NativeDictionaryEntry: Equatable, Hashable, Sendable {
    public let word: String
    /// Lower is better. Generic dictionary entries use 1-based rank; personal words use `100.0 / count`.
    public let score: Double
    public let personal: Bool

    public init(word: String, score: Double, personal: Bool) {
        self.word = word
        self.score = score
        self.personal = personal
    }
}

public final class NativeBaseWordDictionary: @unchecked Sendable {
    public let size: Int
    public let byPrefix2: [String: [NativeDictionaryEntry]]
    public let scoreByWord: [String: Double]

    public init(words: [String]) {
        var buckets: [String: [NativeDictionaryEntry]] = [:]
        var scores: [String: Double] = [:]
        scores.reserveCapacity(words.count)

        for (idx, rawWord) in words.enumerated() {
            let word = rawWord.trimmingCharacters(in: .whitespacesAndNewlines)
            guard word.count >= NativeWordDictionaryEngine.minWordChars, scores[word] == nil else {
                continue
            }
            let entry = NativeDictionaryEntry(word: word, score: Double(idx + 1), personal: false)
            scores[word] = entry.score
            let key = String(word.prefix(2))
            buckets[key, default: []].append(entry)
        }

        for (key, list) in buckets {
            buckets[key] = list.sorted { a, b in
                if a.score != b.score { return a.score < b.score }
                return a.word < b.word
            }
        }

        self.size = scores.count
        self.byPrefix2 = buckets
        self.scoreByWord = scores
    }
}

public struct NativeWordDictionary: Sendable {
    public let size: Int
    public let base: NativeBaseWordDictionary
    /// Overridden prefix buckets containing merged personal words (only touched 2-char prefixes).
    public let personalBuckets: [String: [NativeDictionaryEntry]]
    public let personalScores: [String: Double]

    public init(
        base: NativeBaseWordDictionary,
        personalBuckets: [String: [NativeDictionaryEntry]] = [:],
        personalScores: [String: Double] = [:],
        addedWords: Int = 0
    ) {
        self.size = base.size + addedWords
        self.base = base
        self.personalBuckets = personalBuckets
        self.personalScores = personalScores
    }

    public func bucket(forPrefix2 key: String) -> [NativeDictionaryEntry]? {
        personalBuckets[key] ?? base.byPrefix2[key]
    }

    public func score(forWord lower: String) -> Double? {
        personalScores[lower] ?? base.scoreByWord[lower]
    }
}

public enum NativeWordDictionaryEngine {
    public static let minPrefixChars = 3
    public static let minWordChars = 4
    public static let completeWordRank: Double = 2_500
    public static let minScoreRatio: Double = 1.5
    public static let minScoreRatioLong: Double = 1.2
    public static let longPrefixChars = 5
    public static let minPersonalWordCount = 2
    public static let personalScoreBase: Double = 100.0

    private static let personalWordRegex = try! NSRegularExpression(
        pattern: #"(?<![A-Za-z0-9_./@#-])([A-Za-z]{4,24})(?![A-Za-z0-9_/@-])"#
    )
    private static let extractTokenRegex = try! NSRegularExpression(
        pattern: #"(?:^|[\s("'``])([A-Za-z]{3,})$"#.replacingOccurrences(of: "``", with: "`")
    )

    public static func countPersonalWords(in texts: [String]) -> [String: Int] {
        var counts: [String: Int] = [:]
        for text in texts {
            let ns = text as NSString
            let matches = personalWordRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
            for m in matches {
                let r = m.range(at: 1)
                guard r.location != NSNotFound else { continue }
                let raw = ns.substring(with: r)
                // Skip camelCase / ALLCAPS identifiers.
                let tail = raw.dropFirst()
                if tail.contains(where: { $0.isUppercase }) { continue }
                counts[raw.lowercased(), default: 0] += 1
            }
        }
        return counts
    }

    public static func buildDictionary(
        base: NativeBaseWordDictionary,
        personalCounts: [String: Int]? = nil
    ) -> NativeWordDictionary {
        guard let personalCounts, !personalCounts.isEmpty else {
            return NativeWordDictionary(base: base)
        }

        var overridesByPrefix: [String: [String: NativeDictionaryEntry]] = [:]
        var personalScores: [String: Double] = [:]
        var addedWords = 0

        for (word, count) in personalCounts {
            guard count >= minPersonalWordCount, word.count >= minWordChars else { continue }
            let score = personalScoreBase / Double(count)
            let baseScore = base.scoreByWord[word]
            if let baseScore, baseScore <= score { continue }
            if baseScore == nil { addedWords += 1 }
            personalScores[word] = score
            let key = String(word.prefix(2))
            overridesByPrefix[key, default: [:]][word] = NativeDictionaryEntry(
                word: word,
                score: score,
                personal: true
            )
        }

        guard !personalScores.isEmpty else {
            return NativeWordDictionary(base: base)
        }

        var personalBuckets: [String: [NativeDictionaryEntry]] = [:]
        personalBuckets.reserveCapacity(overridesByPrefix.count)
        for (key, overrides) in overridesByPrefix {
            var merged: [NativeDictionaryEntry] = []
            if let baseBucket = base.byPrefix2[key] {
                merged.reserveCapacity(baseBucket.count + overrides.count)
                for entry in baseBucket where overrides[entry.word] == nil {
                    merged.append(entry)
                }
            }
            merged.append(contentsOf: overrides.values)
            merged.sort { a, b in
                if a.score != b.score { return a.score < b.score }
                return a.word < b.word
            }
            personalBuckets[key] = merged
        }

        return NativeWordDictionary(
            base: base,
            personalBuckets: personalBuckets,
            personalScores: personalScores,
            addedWords: addedWords
        )
    }

    public static func buildDictionary(
        words: [String],
        personalCounts: [String: Int]? = nil
    ) -> NativeWordDictionary {
        buildDictionary(base: NativeBaseWordDictionary(words: words), personalCounts: personalCounts)
    }

    public static func extractToken(from text: String) -> String {
        guard !text.isEmpty else { return "" }
        let ns = text as NSString
        guard let match = extractTokenRegex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)),
              match.range(at: 1).location != NSNotFound else {
            return ""
        }
        let token = ns.substring(with: match.range(at: 1))
        if token.dropFirst().contains(where: { $0.isUppercase }) {
            return ""
        }
        return token
    }

    public static func matchWord(
        _ token: String,
        in dictionary: NativeWordDictionary?
    ) -> String? {
        guard let dictionary, token.count >= minPrefixChars else { return nil }
        let lower = token.lowercased()

        if let ownScore = dictionary.score(forWord: lower), ownScore < completeWordRank {
            return nil
        }

        let key = String(lower.prefix(2))
        guard let bucket = dictionary.bucket(forPrefix2: key), !bucket.isEmpty else { return nil }

        var best: NativeDictionaryEntry?
        var runnerUp: NativeDictionaryEntry?

        for entry in bucket {
            guard entry.word.count > lower.count, entry.word.hasPrefix(lower) else { continue }
            guard let winner = best else {
                best = entry
                continue
            }
            // Longer forms of the winner (`refactor` / `refactoring`) never compete with it.
            if entry.word.hasPrefix(winner.word) { continue }
            runnerUp = entry
            break
        }

        guard let best else { return nil }
        guard let runnerUp else { return best.word }

        let ratio = lower.count >= longPrefixChars ? minScoreRatioLong : minScoreRatio
        return runnerUp.score >= best.score * ratio ? best.word : nil
    }
}

private final class NativeDictionaryBundleAnchor {}

/// Globally shared, compiled-once lazy loader for the bundled static English dictionary
/// (`english-words.txt`). Safe across windows/tabs and non-sensitive static app data.
public final class NativeWordDictionaryCache: @unchecked Sendable {
    public static let shared = NativeWordDictionaryCache()

    private let lock = NSLock()
    private var cachedBase: NativeBaseWordDictionary?
    private var loadTask: Task<NativeBaseWordDictionary?, Never>?

    public init() {}

    public func cachedBaseDictionary() -> NativeBaseWordDictionary? {
        lock.lock()
        defer { lock.unlock() }
        return cachedBase
    }

    /// Loads and compiles the bundled `english-words.txt` asynchronously off the UI thread,
    /// deduplicating concurrent requests across windows and tabs.
    public func loadBundledBaseDictionary() async -> NativeBaseWordDictionary? {
        let task: Task<NativeBaseWordDictionary?, Never> = {
            lock.lock()
            defer { lock.unlock() }
            if let cachedBase {
                return Task { cachedBase }
            }
            if let existing = loadTask {
                return existing
            }
            let created = Task.detached(priority: .utility) { () -> NativeBaseWordDictionary? in
                guard let url = Self.locateBundledDictionaryURL(),
                      let raw = try? String(contentsOf: url, encoding: .utf8) else {
                    return nil
                }
                let words = raw
                    .split(whereSeparator: { $0 == "\n" || $0 == "\r" })
                    .map(String.init)
                guard !words.isEmpty else { return nil }
                return NativeBaseWordDictionary(words: words)
            }
            loadTask = created
            return created
        }()

        let built = await task.value
        lock.withLock {
            if let built {
                cachedBase = built
            }
            loadTask = nil
        }
        return built
    }

    public static func locateBundledDictionaryURL() -> URL? {
        #if SWIFT_PACKAGE
        if let url = Bundle.module.url(forResource: "english-words", withExtension: "txt") {
            return url
        }
        if let url = Bundle.module.url(forResource: "english-words", withExtension: "txt", subdirectory: "Resources") {
            return url
        }
        #endif
        if let url = Bundle.main.url(forResource: "english-words", withExtension: "txt") {
            return url
        }
        let anchorBundle = Bundle(for: NativeDictionaryBundleAnchor.self)
        if let url = anchorBundle.url(forResource: "english-words", withExtension: "txt") {
            return url
        }
        return nil
    }
}

/// Non-secret device preference controlling optional English dictionary word completion
/// (PA-254 / PA-460, default ON). Stored in `UserDefaults` strictly as a single boolean.
public enum NativeWordCompletionPreference {
    public static let defaultsKey = "pocketagent.promptAutocomplete.wordCompletionEnabled.v1"
    public static let didChangeNotification = Notification.Name("PocketAgentWordCompletionPreferenceDidChange")

    public static func isEnabled(defaults: UserDefaults = .standard) -> Bool {
        if defaults.object(forKey: defaultsKey) == nil {
            return true
        }
        return defaults.bool(forKey: defaultsKey)
    }

    public static func setEnabled(_ enabled: Bool, defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: defaultsKey)
        NotificationCenter.default.post(name: didChangeNotification, object: nil)
    }
}

// MARK: - 5-Layer Priority Inline Completion Resolver (`apps/web/src/agent/inline-completion.ts`)

public enum NativeInlineCompletionResolver {
    public static let minHistoryCompletionChars = 3

    private static let nextWordRegex = try! NSRegularExpression(
        pattern: #"^[^\p{L}\p{N}]*[\p{L}\p{N}]+"#
    )

    public static func resolve(
        text: String,
        caret: NativeInlineCompletionCaret?,
        history: [NativePromptHistoryEntry],
        agentSuggestion: String?,
        options: NativeInlineCompletionOptions = NativeInlineCompletionOptions()
    ) -> NativeInlineCompletion? {
        if options.disabled
            || options.isLocked
            || options.isComposing
            || options.pickerOpen
            || options.mentionOpen
            || options.historyPickerOpen
            || options.isVoiceRecording
            || options.isTranscribing
            || options.dismissed {
            return nil
        }

        if let caret, !caret.isCollapsedAtEnd(of: text) {
            return nil
        }

        let lowerTyped = text.lowercased()

        // Priority 1: PA-239 empty-box / prefix follow-up suggestion (idle & not dismissed).
        let trimmedSuggestion = agentSuggestion?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !options.busy, !options.suggestionDismissed, !trimmedSuggestion.isEmpty {
            if text.isEmpty {
                return buildCompletion(text: text, candidate: trimmedSuggestion, source: .suggestion)
            }
            if trimmedSuggestion.count > text.count,
               trimmedSuggestion.lowercased().hasPrefix(lowerTyped) {
                return buildCompletion(text: text, candidate: trimmedSuggestion, source: .suggestion)
            }
        }

        // Priority 2: Whole prompt-history entry ranked by frecency (min 3 non-blank chars).
        if text.count >= minHistoryCompletionChars,
           !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let nowMs = options.nowMs ?? Int64(Date().timeIntervalSince1970 * 1000)
            if let bestHistory = NativeFrecencyScorer.findBestMatch(
                history: history,
                typedText: text,
                nowMs: nowMs
            ) {
                return buildCompletion(text: text, candidate: bestHistory, source: .history)
            }
        }

        // Priority 3: Local model-free prediction (vocabulary / n-gram / optional dictionary).
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return nil
        }

        guard let lastScalar = text.unicodeScalars.last else { return nil }
        let lastCode = lastScalar.value
        let endsWithHorizontalSpace = lastCode == 32 || lastCode == 9
        let endsWithNewline = lastCode == 10 || lastCode == 13
        if endsWithNewline {
            return nil
        }

        if endsWithHorizontalSpace {
            if let ngramTable = options.ngramTable {
                let words = NativeNgramPredictor.trailingLineWords(text)
                if let predicted = NativeNgramPredictor.predictNextWords(table: ngramTable, contextWords: words) {
                    return buildFromRemainder(text: text, remainder: predicted.joined(separator: " "), source: .ngram)
                }
            }
        } else {
            // Mid-word: vocabulary -> n-gram mid-word / next-word -> English dictionary.
            let currentToken = NativeVocabularyBuilder.extractTrailingToken(text)
            if !currentToken.isEmpty,
               let vocab = options.vocabulary,
               let hit = NativeVocabularyBuilder.matchToken(currentToken, in: vocab) {
                let suffix = String(hit.value.dropFirst(currentToken.count))
                return buildFromRemainder(text: text, remainder: suffix, source: .vocabulary)
            }

            if let ngramTable = options.ngramTable {
                let words = NativeNgramPredictor.trailingLineWords(text)
                if words.count >= 3, let partial = words.last {
                    let preceding = Array(words.dropLast())
                    if let midWord = NativeNgramPredictor.predictNextWords(
                        table: ngramTable,
                        contextWords: preceding,
                        prefixFilter: partial
                    ) {
                        let phrase = midWord.joined(separator: " ")
                        if phrase.count > partial.count {
                            let suffix = String(phrase.dropFirst(partial.count))
                            return buildFromRemainder(text: text, remainder: suffix, source: .ngram)
                        }
                    }
                }
                if words.count >= 2,
                   let nextWords = NativeNgramPredictor.predictNextWords(table: ngramTable, contextWords: words) {
                    return buildFromRemainder(text: text, remainder: " \(nextWords.joined(separator: " "))", source: .ngram)
                }
            }

            if let wordDictionary = options.wordDictionary {
                let wordToken = NativeWordDictionaryEngine.extractToken(from: text)
                if !wordToken.isEmpty,
                   let word = NativeWordDictionaryEngine.matchWord(wordToken, in: wordDictionary) {
                    let suffix = String(word.dropFirst(wordToken.count))
                    return buildFromRemainder(text: text, remainder: suffix, source: .dictionary)
                }
            }
        }

        // Priority 4: Async model continuation — strictly fills an empty ghost only.
        if let candidate = options.modelCompletion,
           let suffix = resolveStillContinuingModelSuffix(currentText: text, candidate: candidate) {
            return buildFromRemainder(
                text: text,
                remainder: suffix,
                source: .model,
                requestID: candidate.requestID,
                modelID: candidate.modelID,
                wireMode: candidate.wireMode,
                latencyMs: candidate.latencyMs,
                contextLevel: candidate.contextLevel
            )
        }

        return nil
    }

    public static func resolveStillContinuingModelSuffix(
        currentText: String,
        candidate: NativePendingModelCompletion?
    ) -> String? {
        guard let candidate, !candidate.remainder.isEmpty, !currentText.isEmpty else {
            return nil
        }
        guard currentText.count >= candidate.baseText.count else { return nil }
        let fullText = candidate.baseText + candidate.remainder
        guard fullText.count > currentText.count else { return nil }
        guard fullText.lowercased().hasPrefix(currentText.lowercased()) else { return nil }
        return String(fullText.dropFirst(currentText.count))
    }

    /// Consumes leading whitespace/punctuation plus the following alphanumeric word
    /// (fish-shell Ctrl+→ / Option+→ style). Falls back to the full remainder when
    /// only punctuation/whitespace remains so repeated presses always finish.
    public static func extractNextWord(from remainder: String) -> String {
        guard !remainder.isEmpty else { return "" }
        let ns = remainder as NSString
        if let match = nextWordRegex.firstMatch(in: remainder, range: NSRange(location: 0, length: ns.length)),
           match.range.location != NSNotFound {
            return ns.substring(with: match.range)
        }
        return remainder
    }

    public static func resolveKeyAction(
        event: NativeInlineCompletionKeyEvent,
        text: String,
        completion: NativeInlineCompletion?,
        pickerOpen: Bool,
        mentionOpen: Bool,
        historyPickerOpen: Bool = false,
        inHistoryRecall: Bool = false
    ) -> NativeInlineCompletionKeyAction? {
        guard let completion, !pickerOpen, !mentionOpen, !historyPickerOpen else {
            return nil
        }

        switch event.key {
        case .tab:
            guard !event.shift, !event.control, !event.option, !event.command else { return nil }
            return .acceptAll

        case .arrowRight:
            guard !event.shift, !event.command else { return nil }
            if event.control || event.option {
                return .acceptWord
            }
            if text.isEmpty && completion.source == .suggestion {
                return .acceptAll
            }
            return nil

        case .escape:
            return inHistoryRecall ? nil : .dismiss

        case .other:
            return nil
        }
    }

    private static func buildCompletion(
        text: String,
        candidate: String,
        source: NativeAutocompleteSource
    ) -> NativeInlineCompletion {
        let remainder = String(candidate.dropFirst(text.count))
        return buildFromRemainder(text: text, remainder: remainder, source: source)
    }

    private static func buildFromRemainder(
        text: String,
        remainder: String,
        source: NativeAutocompleteSource,
        requestID: String? = nil,
        modelID: String? = nil,
        wireMode: NativePromptCompletionWireMode? = nil,
        latencyMs: Int? = nil,
        contextLevel: NativeAutocompleteContextLevel? = nil
    ) -> NativeInlineCompletion {
        let newlineIdx = remainder.firstIndex(where: { $0 == "\n" || $0 == "\r" })
        let multiline = newlineIdx != nil
        let displayRemainder: String
        if let newlineIdx {
            displayRemainder = "\(remainder[..<newlineIdx])…"
        } else {
            displayRemainder = remainder
        }
        return NativeInlineCompletion(
            fullText: text + remainder,
            remainder: remainder,
            displayRemainder: displayRemainder,
            source: source,
            multiline: multiline,
            requestID: requestID,
            modelID: modelID,
            wireMode: wireMode,
            latencyMs: latencyMs,
            contextLevel: contextLevel
        )
    }
}

// MARK: - Conversation Tail Extraction (`apps/web/src/agent/prompt-autocomplete.ts`, PA-247)

public struct NativeAutocompleteConversationTail: Equatable, Sendable {
    public let recentUserPrompts: [String]
    public let touchedFiles: [String]
    public let lastAssistantReply: String?

    public static let empty = NativeAutocompleteConversationTail(
        recentUserPrompts: [],
        touchedFiles: [],
        lastAssistantReply: nil
    )
}

public enum NativeConversationTailExtractor {
    public static let maxLastAssistantReplyChars = 600
    private static let maxUserPromptChars = 1_000
    private static let maxTouchedFiles = 20

    public static func extract(
        timeline: [NativeChatTimelineItem],
        cwd: String? = nil,
        maxLastAssistantReplyChars: Int = NativeConversationTailExtractor.maxLastAssistantReplyChars
    ) -> NativeAutocompleteConversationTail {
        var userPrompts: [String] = []
        var lastUserIdx = -1
        var lastAssistantReply: String?

        for (idx, item) in timeline.enumerated() {
            if case .message(_, let role, let text, _, _, _) = item {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if role == .user {
                    lastUserIdx = idx
                    if !trimmed.isEmpty {
                        let clipped = trimmed.count > maxUserPromptChars
                            ? String(trimmed.prefix(maxUserPromptChars))
                            : trimmed
                        userPrompts.append(clipped)
                    }
                } else if role == .assistant && !trimmed.isEmpty {
                    if trimmed.count <= maxLastAssistantReplyChars {
                        lastAssistantReply = trimmed
                    } else {
                        let tail = String(trimmed.suffix(maxLastAssistantReplyChars))
                        lastAssistantReply = tail.trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
            }
        }

        var turnStartIdx = lastUserIdx
        if turnStartIdx == -1 {
            var seenTurn = false
            turnStartIdx = 0
            for idx in stride(from: timeline.count - 1, through: 0, by: -1) {
                if case .turnFooter = timeline[idx] {
                    if !seenTurn {
                        seenTurn = true
                    } else {
                        turnStartIdx = idx + 1
                        break
                    }
                }
            }
        }

        var seenPaths: Set<String> = []
        var touchedFiles: [String] = []
        if turnStartIdx < timeline.count {
            for idx in turnStartIdx..<timeline.count {
                guard case .toolCall(let tool) = timeline[idx] else { continue }
                if let fp = tool.filePath,
                   let norm = normalizeClientToolPath(fp, cwd: cwd),
                   seenPaths.insert(norm).inserted {
                    touchedFiles.append(norm)
                    if touchedFiles.count >= maxTouchedFiles { break }
                }
            }
        }

        return NativeAutocompleteConversationTail(
            recentUserPrompts: Array(userPrompts.suffix(2)),
            touchedFiles: touchedFiles,
            lastAssistantReply: lastAssistantReply
        )
    }

    private static func normalizeClientToolPath(_ raw: String, cwd: String?) -> String? {
        let collapsed = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty, collapsed.count <= 260 else { return nil }
        let lower = collapsed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return nil }

        var rel = collapsed.replacingOccurrences(of: "\\", with: "/")
        if rel.hasPrefix("./") { rel.removeFirst(2) }
        if var cleanCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/") {
            while cleanCwd.hasSuffix("/") { cleanCwd.removeLast() }
            if !cleanCwd.isEmpty, rel.hasPrefix("\(cleanCwd)/") {
                rel = String(rel.dropFirst(cleanCwd.count + 1))
            }
        }
        while rel.hasSuffix("/") { rel.removeLast() }
        guard !rel.isEmpty, rel != ".", rel != "..", rel != "/" else { return nil }
        return rel
    }
}
