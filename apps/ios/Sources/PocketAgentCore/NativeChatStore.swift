import Combine
import Foundation

// MARK: - Native Chat Timeline Models (Strictly In-Memory)

public enum NativeChatEntryRole: Equatable, Hashable, Sendable {
    case user
    case assistant
    case system
}

public enum NativeChatToolStatus: String, Equatable, Hashable, Sendable {
    case running
    case ok
    case error
    case denied
}

public struct NativeChatToolCallItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let summary: String
    public let filePath: String?
    public var status: NativeChatToolStatus
    public let inputPreview: String?
    public var outputPreview: String?
    public var truncated: Bool
    /// Inline image returned by `tool_result.image` (strictly memory-only, PA-439).
    public var resultImage: NativeInlineImageData?

    public init(
        id: String,
        name: String,
        summary: String,
        filePath: String? = nil,
        status: NativeChatToolStatus = .running,
        inputPreview: String? = nil,
        outputPreview: String? = nil,
        truncated: Bool = false,
        resultImage: NativeInlineImageData? = nil
    ) {
        self.id = id
        self.name = name
        self.summary = summary
        self.filePath = filePath
        self.status = status
        self.inputPreview = inputPreview
        self.outputPreview = outputPreview
        self.truncated = truncated
        self.resultImage = resultImage
    }
}

public struct NativeChatTurnStats: Equatable, Hashable, Sendable {
    public let durationMs: Int?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let costUsd: Double?
    public let isError: Bool

    public init(
        durationMs: Int? = nil,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        costUsd: Double? = nil,
        isError: Bool = false
    ) {
        self.durationMs = durationMs
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.costUsd = costUsd
        self.isError = isError
    }

    public var compactLabel: String? {
        var parts: [String] = []
        if let durationMs, durationMs > 0 {
            let secs = Double(durationMs) / 1000.0
            parts.append(String(format: "%.1fs", secs))
        }
        if let out = outputTokens, out > 0 {
            parts.append("\(out) tok")
        }
        if let cost = costUsd, cost > 0 {
            parts.append(String(format: "$%.4f", cost))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// An inline `browser_help_request` card surfaced inside `NativeChatView` when a
/// Pocket Agent pauses on a login wall, 2FA prompt, or CAPTCHA (PA-400).
public struct NativeChatBrowserHelpRequest: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let browserID: String
    public let reason: String
    public var resolvedOutcome: String?

    public init(
        id: String,
        browserID: String,
        reason: String,
        resolvedOutcome: String? = nil
    ) {
        self.id = id
        self.browserID = browserID
        self.reason = reason
        self.resolvedOutcome = resolvedOutcome
    }

    public var isResolved: Bool {
        resolvedOutcome != nil
    }
}

/// One visual item rendered inside `NativeChatView`'s 120 Hz scrolling transcript.
public enum NativeChatTimelineItem: Identifiable, Equatable, Sendable {
    case message(
        id: String,
        role: NativeChatEntryRole,
        text: String,
        attachmentNames: [String],
        isStreaming: Bool,
        isInterim: Bool
    )
    case thinking(id: String, text: String, isStreaming: Bool)
    case toolCall(NativeChatToolCallItem)
    case browserHelp(NativeChatBrowserHelpRequest)
    case notice(id: String, level: String, text: String)
    case turnFooter(id: String, stats: NativeChatTurnStats)

    public var id: String {
        switch self {
        case .message(let id, _, _, _, _, _): return "msg:\(id)"
        case .thinking(let id, _, _): return "think:\(id)"
        case .toolCall(let tool): return "tool:\(tool.id)"
        case .browserHelp(let help): return "browserHelp:\(help.id)"
        case .notice(let id, _, _): return "notice:\(id)"
        case .turnFooter(let id, _): return "footer:\(id)"
        }
    }

    /// Raw underlying event/tool ID without the visual row prefix (used by jump-to-turn matching).
    public var rawEventID: String {
        switch self {
        case .message(let id, _, _, _, _, _): return id
        case .thinking(let id, _, _): return id
        case .toolCall(let tool): return tool.id
        case .browserHelp(let help): return help.id
        case .notice(let id, _, _): return id
        case .turnFooter(let id, _): return id
        }
    }
}

/// Strictly in-memory jump target passed from Global Search (`PA-399`) so
/// `NativeChatView` scrolls to and highlights the matched session/chat turn.
public struct NativeChatJumpTarget: Equatable, Hashable, Sendable {
    public let profileID: UUID
    public let targetID: String
    public let turnIndex: Int?
    public let eventID: String?
    public let nonce: UInt64

    public init(
        profileID: UUID,
        targetID: String,
        turnIndex: Int? = nil,
        eventID: String? = nil,
        nonce: UInt64 = 0
    ) {
        self.profileID = profileID
        self.targetID = targetID
        self.turnIndex = turnIndex
        self.eventID = eventID
        self.nonce = nonce
    }
}

public enum NativeChatStreamSource: Equatable, Sendable {
    case history
    case activeTurn
    case observer
    case structuredWS
    /// Historical replay events delivered inside a `.attached` WS frame.
    /// Never triggers live haptics or local follow-up queue flushes.
    case structuredReplay
}

/// Attachment staged in RAM inside the native chat composer before send.
public struct NativeChatComposerAttachment: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let fileName: String
    public let mimeType: String
    public let data: Data
    public let systemImage: String

    public init(
        id: UUID = UUID(),
        fileName: String,
        mimeType: String,
        data: Data,
        systemImage: String = "paperclip"
    ) {
        self.id = id
        self.fileName = fileName
        self.mimeType = mimeType
        self.data = data
        self.systemImage = systemImage
    }
}

// MARK: - Markdown Block & Code Token Parser (Foundation-Only)

/// Splits Markdown text into alternating prose and fenced code blocks so
/// `NativeChatView` can render selectable Markdown prose alongside syntax-tinted
/// code cards with 1-tap Copy (+haptic).
public enum NativeMarkdownSegment: Identifiable, Equatable, Sendable {
    case prose(id: String, text: String)
    case codeBlock(id: String, language: String?, code: String)

    public var id: String {
        switch self {
        case .prose(let id, _), .codeBlock(let id, _, _):
            return id
        }
    }
}

/// One conversational turn slice for sticky pinned user-prompt headers in native
/// chat transcripts (`promptItem == nil` holds any items preceding the first user prompt).
public struct NativeChatTurnGroup: Identifiable, Equatable, Sendable {
    public let id: String
    public let promptItem: NativeChatTimelineItem?
    public let bodyItems: [NativeChatTimelineItem]

    public init(
        id: String,
        promptItem: NativeChatTimelineItem?,
        bodyItems: [NativeChatTimelineItem]
    ) {
        self.id = id
        self.promptItem = promptItem
        self.bodyItems = bodyItems
    }
}

public enum NativeChatTurnGrouper {
    public static func group(_ timeline: [NativeChatTimelineItem]) -> [NativeChatTurnGroup] {
        var groups: [NativeChatTurnGroup] = []
        var currentPrompt: NativeChatTimelineItem?
        var currentBody: [NativeChatTimelineItem] = []

        func flush() {
            guard currentPrompt != nil || !currentBody.isEmpty else { return }
            let groupID = currentPrompt?.id ?? "turn:preamble"
            groups.append(NativeChatTurnGroup(id: groupID, promptItem: currentPrompt, bodyItems: currentBody))
            currentPrompt = nil
            currentBody.removeAll(keepingCapacity: true)
        }

        for item in timeline {
            if case .message(_, .user, _, _, _, _) = item {
                flush()
                currentPrompt = item
            } else {
                currentBody.append(item)
            }
        }
        flush()
        return groups
    }
}

public enum NativeMarkdownBlockParser {
    public static func parse(_ markdown: String) -> [NativeMarkdownSegment] {
        guard !markdown.isEmpty else { return [] }
        let normalized = markdown.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.components(separatedBy: "\n")

        var segments: [NativeMarkdownSegment] = []
        var proseLines: [String] = []
        var codeLines: [String] = []
        var inFence = false
        var fenceChar: Character = "`"
        var fenceLength = 3
        var currentLanguage: String?
        var indexCounter = 0

        func flushProse() {
            let joined = proseLines.joined(separator: "\n").trimmingCharacters(in: .newlines)
            proseLines.removeAll(keepingCapacity: true)
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                segments.append(.prose(id: "p-\(indexCounter)", text: joined))
                indexCounter += 1
            }
        }

        func flushCode() {
            let joined = codeLines.joined(separator: "\n")
            codeLines.removeAll(keepingCapacity: true)
            segments.append(.codeBlock(id: "c-\(indexCounter)", language: currentLanguage, code: joined))
            indexCounter += 1
            currentLanguage = nil
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if !inFence {
                if let open = parseFenceOpen(trimmed) {
                    flushProse()
                    inFence = true
                    fenceChar = open.char
                    fenceLength = open.count
                    currentLanguage = open.language
                } else {
                    proseLines.append(line)
                }
            } else {
                if isFenceClose(trimmed, char: fenceChar, minCount: fenceLength) {
                    flushCode()
                    inFence = false
                } else {
                    codeLines.append(line)
                }
            }
        }

        if inFence {
            // Unclosed fence while still streaming tokens — render as live code block.
            flushCode()
        } else {
            flushProse()
        }
        return segments
    }

    private static func parseFenceOpen(_ trimmed: String) -> (char: Character, count: Int, language: String?)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return nil }
        let rest = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
        if first == "`" && rest.contains("`") {
            return nil
        }
        let lang = rest.split(separator: " ").first.map(String.init)
        return (first, count, (lang?.isEmpty == false) ? lang : nil)
    }

    private static func isFenceClose(_ trimmed: String, char: Character, minCount: Int) -> Bool {
        var count = 0
        for ch in trimmed {
            if ch == char { count += 1 } else { return false }
        }
        return count >= minCount
    }
}

public enum NativeCodeTokenKind: Equatable, Sendable {
    case plain
    case keyword
    case string
    case comment
    case number
    case typeName
}

public struct NativeCodeToken: Equatable, Sendable {
    public let kind: NativeCodeTokenKind
    public let text: String

    public init(kind: NativeCodeTokenKind, text: String) {
        self.kind = kind
        self.text = text
    }
}

/// Lightweight, O(n) syntax-tinting tokenizer for Swift, TypeScript/JS, Python,
/// Rust, Go, Bash, JSON, and SQL code blocks (Foundation-only, safe at 120 Hz).
public enum NativeCodeHighlighter {
    private static let keywords: Set<String> = [
        "func", "let", "var", "struct", "class", "enum", "protocol", "extension",
        "import", "return", "if", "else", "switch", "case", "default", "for", "while",
        "guard", "try", "catch", "throw", "throws", "async", "await", "public", "private",
        "internal", "static", "final", "true", "false", "nil", "null", "undefined",
        "const", "function", "export", "from", "interface", "type", "def",
        "fn", "pub", "mut", "impl", "match", "select", "where",
    ]

    public static func tokenizeLine(_ line: String) -> [NativeCodeToken] {
        guard !line.isEmpty else { return [] }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") || trimmed.hasPrefix("#") || trimmed.hasPrefix("--") {
            return [NativeCodeToken(kind: .comment, text: line)]
        }

        var tokens: [NativeCodeToken] = []
        var idx = line.startIndex
        var plainBuffer = ""

        func flushPlain() {
            if !plainBuffer.isEmpty {
                tokens.append(NativeCodeToken(kind: .plain, text: plainBuffer))
                plainBuffer.removeAll(keepingCapacity: true)
            }
        }

        while idx < line.endIndex {
            let ch = line[idx]

            // Inline `//` comment.
            if ch == "/",
               let next = line.index(idx, offsetBy: 1, limitedBy: line.endIndex),
               next < line.endIndex,
               line[next] == "/" {
                flushPlain()
                tokens.append(NativeCodeToken(kind: .comment, text: String(line[idx...])))
                return tokens
            }

            // Quoted string literal.
            if ch == "\"" || ch == "'" {
                flushPlain()
                let quote = ch
                var end = line.index(after: idx)
                var escaped = false
                while end < line.endIndex {
                    let c = line[end]
                    end = line.index(after: end)
                    if escaped {
                        escaped = false
                    } else if c == "\\" {
                        escaped = true
                    } else if c == quote {
                        break
                    }
                }
                tokens.append(NativeCodeToken(kind: .string, text: String(line[idx..<end])))
                idx = end
                continue
            }

            // Identifier / keyword / capitalized type name.
            if ch.isLetter || ch == "_" {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                let word = String(line[idx..<end])
                if keywords.contains(word) {
                    flushPlain()
                    tokens.append(NativeCodeToken(kind: .keyword, text: word))
                } else if let first = word.first, first.isUppercase, word.count > 1 {
                    flushPlain()
                    tokens.append(NativeCodeToken(kind: .typeName, text: word))
                } else {
                    plainBuffer.append(word)
                }
                idx = end
                continue
            }

            // Number literal.
            if ch.isNumber {
                flushPlain()
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isNumber || line[end] == "." || line[end] == "_") {
                    end = line.index(after: end)
                }
                tokens.append(NativeCodeToken(kind: .number, text: String(line[idx..<end])))
                idx = end
                continue
            }

            plainBuffer.append(ch)
            idx = line.index(after: idx)
        }

        flushPlain()
        return tokens
    }
}

/// Capped exponential backoff schedule for reconnecting dropped streaming chat
/// connections (structured coding-session WebSockets and Pocket Agent SSE observers).
public struct NativeChatReconnectBackoffPolicy: Equatable, Sendable {
    public static let `default` = NativeChatReconnectBackoffPolicy(
        baseDelayNs: 1_000_000_000,   // 1 second
        maxDelayNs: 30_000_000_000    // 30 seconds cap
    )

    public let baseDelayNs: UInt64
    public let maxDelayNs: UInt64

    public init(
        baseDelayNs: UInt64 = 1_000_000_000,
        maxDelayNs: UInt64 = 30_000_000_000
    ) {
        self.baseDelayNs = max(1, baseDelayNs)
        self.maxDelayNs = max(self.baseDelayNs, maxDelayNs)
    }

    /// Returns the delay for 1-indexed `attempt` (`base * 2^(attempt-1)` capped at `maxDelayNs`).
    public func delayNanoseconds(forAttempt attempt: Int) -> UInt64 {
        guard attempt > 1 else { return min(baseDelayNs, maxDelayNs) }
        let shift = min(attempt - 1, 30)
        let factor = UInt64(1) << shift
        let (product, overflow) = baseDelayNs.multipliedReportingOverflow(by: factor)
        if overflow { return maxDelayNs }
        return min(product, maxDelayNs)
    }
}

// MARK: - Strictly Memory-Only Streaming Chat Store

/// Observable store driving `NativeChatView` for both Pocket Agent chats and
/// structured coding-agent sessions (PA-361).
///
/// Security & privacy invariants:
/// - **Memory-only**: never writes messages, tool outputs, drafts, approvals,
///   or staged attachments to disk, `UserDefaults`, App Group, Spotlight, or logs.
/// - **Immediate wipe**: cleared on App Lock, logout, server switch, or server
///   delete with a monotonic `stateGeneration` guard cancelling active SSE/WS streams.
/// - **Never auto-approve**: `resolveApproval(...)` strictly requires
///   `explicitUserAction == true` and unlocked state; zero timers or decay into Allow.
@MainActor
public final class NativeChatStore: ObservableObject {
    @Published public private(set) var target: FastPathTargetSelection?
    @Published public private(set) var timeline: [NativeChatTimelineItem] = []
    @Published public private(set) var pendingApprovals: [NativeChatApprovalRequest] = []
    @Published public private(set) var pendingBrowserHelps: [NativeChatBrowserHelpRequest] = []
    @Published public private(set) var isLoadingHistory: Bool = false
    @Published public private(set) var isStreaming: Bool = false
    @Published public private(set) var isSending: Bool = false
    @Published public private(set) var isConnectedStream: Bool = false
    @Published public private(set) var isReconnecting: Bool = false
    @Published public private(set) var reconnectAttempt: Int = 0
    @Published public private(set) var sessionIsLive: Bool = true
    @Published public private(set) var queuedPromptCount: Int = 0
    @Published public private(set) var queuedPrompts: [NativeQueuedPromptItem] = []
    @Published public private(set) var isMutatingQueue: Bool = false
    @Published public private(set) var draftRecoveredBanner: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var inFlightApprovalIDs: Set<String> = []
    @Published public var draftText: String = "" {
        didSet {
            guard !suppressDraftPersistence else { return }
            persistActiveDraftInMemory()
            handleDraftTextDidChangeForAutocomplete(previousText: oldValue)
        }
    }
    @Published public private(set) var stagedAttachments: [NativeChatComposerAttachment] = []

    /// Strictly memory-only header & status strip metadata (PA-431).
    /// Wiped immediately on App Lock, logout, server switch, server deletion, or target change.
    @Published public private(set) var sessionMetadata: NativeChatSessionMetadata?
    @Published public private(set) var plannerMetadata: NativeChatPlannerMetadata?
    @Published public private(set) var sharedBrowser: NativeChatSharedBrowserScope?
    @Published public private(set) var availableModes: [NativeAgentModeInfo] = []
    @Published public private(set) var activeModeID: String?
    @Published public private(set) var availableModels: [NativeChatModelInfo] = []
    @Published public private(set) var activeModelID: String?
    @Published public private(set) var activeEffort: String?
    @Published public private(set) var thinkingEnabled: Bool = true
    @Published public private(set) var resumeModelOverride: String?
    @Published public private(set) var resumeEffortOverride: NativeNullablePatchValue<String> = .unchanged
    @Published public private(set) var agentsCatalog: [NativeResumeAgentInfo] = []
    @Published public private(set) var conversationMetadata: NativeChatConversationMetadata?
    @Published public private(set) var hasLoadedSessionOrConvMetadata: Bool = false
    @Published public private(set) var isResumingSession: Bool = false
    /// True while a launch or post-resume initial prompt is staged or in flight on this
    /// store (PA-440). Observed by macOS tab pooling so the tab stays protected from LRU
    /// eviction until delivery succeeds or fails.
    @Published public private(set) var hasPendingInitialPrompt: Bool = false
    @Published public private(set) var liveSlashCommands: [NativeSlashCommandInfo] = []
    @Published public private(set) var commandsLive: Bool = false
    @Published public private(set) var cachedAgentCommands: NativeCachedAgentCommands = .empty
    @Published public private(set) var latestTurnSuggestions: [String] = []
    @Published public private(set) var promptSuggestion: String?
    @Published public private(set) var sentPromptHistory: [String] = []
    /// Cross-device synced prompt history entries (newest-first, PA-460).
    @Published public private(set) var promptHistoryEntries: [NativePromptHistoryEntry] = []
    /// Active inline ghost-text completion resolved across all 5 layers (PA-460).
    @Published public private(set) var inlineCompletion: NativeInlineCompletion?
    /// Host autocomplete settings (`autocompleteModelId`, `autocompleteContextLevel`, `autocompleteLogText`).
    @Published public private(set) var autocompleteSettings: NativePlannerAutocompleteSettings = .disabled
    /// Already-uploaded attachment IDs retained strictly in memory when the first prompt
    /// after resuming a finished chat fails, so retrying does not lose them (PA-439).
    @Published public private(set) var pendingUploadedAttachmentIDs: [String] = []
    /// Opt-in flag enabling in-place resume of ended coding sessions and `.conversation`
    /// targets directly from the composer (PA-439). Defaults to `false` so iPhone/iPad
    /// (`PocketAgentUI`) preserve their exact read-only ended-session behavior.
    public var supportsInPlaceResume: Bool = false
    /// Opt-in flag enabling strictly in-memory persistence and restoration of staged
    /// composer attachments and retained post-resume uploaded attachment IDs via
    /// `promptQueueStore` across macOS tab LRU eviction/reconnect and Move to New Window
    /// (PA-437 / PA-439). Defaults to `false` so iPhone/iPad (`PocketAgentUI`) preserve
    /// their exact single-store behavior and clear attachment state on chat switch.
    public var preservesStagedAttachmentsInMemory: Bool = false
    /// Opt-in flag enabling slash-command interception on queued-prompt edits so
    /// Full-Web-only, terminal-only, and local commands are never queued as plain text
    /// (PA-440). Defaults to `false` so iPhone/iPad (`PocketAgentUI`) behave as before.
    public var validatesSlashCommandsOnQueuedEdit: Bool = false
    /// Opt-in flag enabling per-turn changed files tracking and Pocket Agent turn undo
    /// (PA-441 Part 1). Defaults to `false` so iPhone/iPad (`PocketAgentUI`) stay unchanged.
    public var tracksTurnChangedFiles: Bool = false
    /// Opt-in flag enabling lazy `@` workspace file-mention autocomplete in the composer
    /// (PA-441 Part 2). Defaults to `false` so iPhone/iPad (`PocketAgentUI`) stay unchanged.
    public var supportsFileMentions: Bool = false
    /// Opt-in flag enabling Page Watch `page_delta` notes in the transcript
    /// (PA-441 Part 4). Defaults to `false` so iPhone/iPad (`PocketAgentUI`) stay unchanged.
    public var capturesPageDeltaEvents: Bool = false

    /// Configures the shared native chat opt-in capabilities on this store.
    /// - `enabled`: toggles in-place resume, queued slash-command validation, per-turn
    ///   changed files, `@` file mentions, and Page Watch `page_delta` events.
    /// - `preservesStagedAttachmentsInMemory`: when `nil`, defaults to `enabled`. Pass
    ///   `false` on single-store surfaces (iPhone / Global Search sheet where
    ///   `usesSessionTabPool == false`) so normal chat switching never leaks staged
    ///   attachments across chats via `promptQueueStore`, while pooled iPad and macOS
    ///   tabs keep `true`.
    public func setMacNativeChatOptIns(
        _ enabled: Bool,
        preservesStagedAttachmentsInMemory preserveAttachments: Bool? = nil
    ) {
        let resolvedPreserveAttachments = preserveAttachments ?? enabled
        let changed = supportsInPlaceResume != enabled
            || preservesStagedAttachmentsInMemory != resolvedPreserveAttachments
            || validatesSlashCommandsOnQueuedEdit != enabled
            || tracksTurnChangedFiles != enabled
            || supportsFileMentions != enabled
            || capturesPageDeltaEvents != enabled
        guard changed else { return }
        objectWillChange.send()
        supportsInPlaceResume = enabled
        preservesStagedAttachmentsInMemory = resolvedPreserveAttachments
        validatesSlashCommandsOnQueuedEdit = enabled
        tracksTurnChangedFiles = enabled
        supportsFileMentions = enabled
        capturesPageDeltaEvents = enabled
    }
    /// Strictly memory-only Page Watch `page_delta` payloads keyed by notice ID (PA-441 Part 4).
    public private(set) var pageDeltasByID: [String: NativeChatPageDeltaItem] = [:]
    /// Strictly memory-only workspace file paths loaded lazily when the user types `@` (PA-441 Part 2).
    @Published public private(set) var mentionableWorkspaceFiles: [String] = []
    @Published public private(set) var isLoadingMentionFiles: Bool = false
    /// Strictly memory-only per-turn changed-file records from `turn_complete.changedFiles`,
    /// keyed by `turnFooter` raw ID (PA-441 Part 1).
    @Published public private(set) var turnChangedFilesByFooterID: [String: NativeTurnChangedFileRecord] = [:]
    /// Strictly memory-only per-tool file mutation summaries keyed by `tool_use.id` (PA-441 Part 1).
    public private(set) var toolMutationsByToolID: [String: [NativeToolFileMutation]] = [:]
    /// Non-nil while a Pocket Agent turn undo request is in flight (single-flight guard).
    @Published public private(set) var undoingTurnID: String?
    /// Pending conflict confirmation when server reports post-turn modifications during undo.
    @Published public private(set) var pendingUndoConflict: NativePendingTurnUndoConflict?
    /// Last server error message per `turnID` if undo failed (memory-only).
    @Published public private(set) var undoErrorByTurnID: [String: String] = [:]
    @Published public private(set) var contextUsage: NativeContextUsage?
    @Published public private(set) var rateLimit: NativeRateLimitInfo?
    @Published public private(set) var touchedFiles: [String] = []
    @Published public private(set) var artifactsSupported: Bool = false
    @Published public private(set) var artifactsTotalCount: Int = 0
    @Published public private(set) var primaryArtifactCount: Int = 0
    @Published public private(set) var plannerSubagentTasks: [NativeChatBackgroundTaskItem] = []
    @Published public private(set) var docWorkspaces: [NativeChatAttachedDocWorkspace] = []
    @Published public private(set) var attachedDocWorkspaceFileCount: Int = 0
    @Published public private(set) var geminiLiveStatus: NativeChatGeminiLiveStatus = .default
    @Published public private(set) var isStoppingSession: Bool = false
    @Published public private(set) var isSchedulingRateLimitContinue: Bool = false
    @Published public private(set) var isUpdatingDocWorkspace: Bool = false
    @Published public private(set) var isCancellingWakeTimer: Bool = false

    /// Monotonic revision counter bumped whenever tokens stream so scroll-to-bottom stays silky at 120 Hz.
    @Published public private(set) var streamTick: UInt64 = 0
    /// Currently highlighted timeline item ID when jumping from Global Search (`PA-399`).
    /// Strictly memory-only; cleared on dismiss, App Lock, logout, server switch, or deletion.
    /// Timeline item IDs (`"msg:<id>"`) whose `user_prompt` event carried an inline image payload (memory-only).
    public private(set) var promptHasImageIDs: Set<String> = []
    /// Inline base64 images attached to `user_prompt` events, keyed by `"msg:<id>"` (strictly memory-only, PA-439).
    public private(set) var promptImagesByTimelineID: [String: NativeInlineImageData] = [:]
    /// Full compaction summaries keyed by `context_compaction` notice ID (strictly memory-only, PA-439).
    public private(set) var compactionDetailsByID: [String: NativeChatCompactionDetail] = [:]
    /// Notice IDs representing `command_output` blocks rather than generic info notices (strictly memory-only, PA-439).
    public private(set) var commandOutputIDs: Set<String> = []
    @Published public private(set) var highlightedTimelineItemID: String?
    /// Monotonic tick bumped whenever `highlightedTimelineItemID` should scroll into view.
    @Published public private(set) var jumpScrollTick: UInt64 = 0

    /// Strictly memory-only per-session draft & prompt queue store (PA-397).
    public let promptQueueStore: NativePromptQueueStore
    /// Strictly RAM-only LRU cache of recently opened transcripts (PA-466).
    public let transcriptCache: NativeTranscriptMemoryCache

    public var onUnauthorized: (@MainActor () -> Void)?
    /// Strictly memory-only visible note/selection context attached by Embedded Vault Chat (`PA-459`).
    /// Never hidden — only set while visible context chips are active above the composer, and wiped
    /// immediately on `clearAll()` / App Lock / logout / server switch.
    @Published public var activeNotePromptContext: NativeNotePromptContext?
    /// Optional hook invoked right after a prompt carrying `activeNotePromptContext` is sent so
    /// one-shot selection chips can clear while preserving the current-note chip.
    public var onDidSendWithNoteContext: (@MainActor () -> Void)?
    public var onRequiresFullView: (@MainActor (String) -> Void)?
    public var onApprovalHaptic: (@MainActor (NativeHapticStyle) -> Void)?
    /// Called when continuing a finished coding session or `.conversation` creates a fresh live session (PA-439).
    public var onSessionResumed: (@MainActor (
        _ oldTargetID: String,
        _ newTarget: FastPathTargetSelection,
        _ pendingPrompt: String,
        _ pendingAttachmentIDs: [String]
    ) -> Void)?

    private let service: NativeChatService
    private let reconnectBackoff: NativeChatReconnectBackoffPolicy
    private var activeProfile: ServerProfile?
    private var suppressDraftPersistence: Bool = false
    private var lastSubmittedCodingPromptText: String?
    private var stateGeneration: UInt64 = 0
    private var activeConnectionID: UInt64 = 0
    private var seenEventKeys: Set<String> = []
    private var activePlannerPostStreams: Int = 0
    private var observerTask: Task<Void, Never>?
    private var activeTurnTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var metadataRefreshTask: Task<Void, Never>?
    private var mentionFilesTask: Task<Void, Never>?
    private var mentionFilesRequestToken: UInt64 = 0
    private var hasLoadedMentionFiles: Bool = false
    private var inFlightLaunchOpenTask: Task<Void, Never>?
    private var inFlightLaunchOpenID: UInt64 = 0
    private var inFlightLaunchOpenTarget: (profileID: UUID, targetID: String)?
    private var structuredSocket: NativeStructuredSessionSocket?
    private var lastStructuredSeq: Int = 0
    private var lastStructuredEpoch: String?
    private var hasAttachedStructuredOnce: Bool = false
    /// Per-connection attach tracking so a reconnect NEVER flushes queued follow-ups
    /// using stale state before the server's `.attached` frame arrives for the current socket.
    private var attachedStructuredConnectionID: UInt64?
    private var pendingIdleFlushConnectionID: UInt64?
    /// Tracks an active `.sessionServer` edit socket so App Lock can detach the live
    /// stream immediately while allowing best-effort server-side prompt restore before closing.
    private var inFlightSessionServerEditSocket: NativeStructuredSessionSocket?
    private var deferredCloseAfterLockRestoreSocket: NativeStructuredSessionSocket?
    private var didEnterBackground: Bool = false
    private var isNetworkOnline: Bool = true
    private var networkOnlineProvider: (@MainActor () -> Bool)?
    private var isStreamClosedForSessionEnd: Bool = false
    /// Prevents concurrent local follow-up flushes while a WS `sendPrompt` is in flight.
    private var isFlushingLocalFollowUp: Bool = false
    /// Strictly memory-only, single-use initial prompt handed off from `NativeNewSessionSheet`
    /// (PA-393) or finished-session resume (PA-439). Wiped immediately on App Lock, logout,
    /// server switch, or deletion.
    private var pendingLaunchInitialPrompt: (profileID: UUID, targetID: String, text: String, attachmentIDs: [String])? {
        didSet {
            let next = (pendingLaunchInitialPrompt != nil)
            if hasPendingInitialPrompt != next {
                hasPendingInitialPrompt = next
            }
        }
    }
    private var transcriptAgentSessionID: String?
    private var transcriptCwd: String?
    private var latestTurnID: String?
    private var resumeFlightGuard = NativeResumeSingleFlightGuard()
    private var undoFlightGuard = NativeTurnUndoSingleFlightGuard()
    /// Strictly memory-only pending jump target from Global Search (`PA-399`).
    private var pendingJumpTarget: NativeChatJumpTarget?
    private var jumpNonceCounter: UInt64 = 0
    /// True strictly while a live `NativeChatView` is attached to this store (set in
    /// `open(target:profile:)` and cleared in `disconnectStreamsForDisappear` / `clearLocalState`).
    private var isViewAttached: Bool = false

    // MARK: - Autocomplete Engine State (PA-460, Strictly In-Memory)
    private let autocompleteCache: NativePromptAutocompleteSharedCache
    private let dictionaryCache: NativeWordDictionaryCache
    private let modelCompletionController = NativeModelCompletionController()
    private var autocompleteImpressionTracker: NativeAutocompleteImpressionTracker?
    private var autocompleteMetricsCollector: NativeAutocompleteMetricsCollector?
    private var autocompleteSyncTask: Task<Void, Never>?
    private var autocompleteDictionaryTask: Task<Void, Never>?
    private var autocompleteDevice: NativeAutocompleteDevice = .desktop
    private var autocompleteWordCompletionEnabled: Bool = NativeWordCompletionPreference.isEnabled()
    private var autocompleteModelDebounceMs: Int64 = NativeModelCompletionController.defaultDebounceMs
    private var autocompleteNgramTable: NativeNgramTable = .empty
    private var autocompleteProjectVocabulary: NativePromptVocabularyResponse = .empty
    private var autocompleteTranscriptVocabulary: NativeExtractedTranscriptVocabulary = .empty
    private var autocompleteCompletionVocabulary: NativeCompletionVocabulary = .empty
    private var autocompleteWordDictionary: NativeWordDictionary?
    private var autocompletePendingModelCompletion: NativePendingModelCompletion?
    private var autocompleteCaret: NativeInlineCompletionCaret?
    private var autocompleteIsComposing: Bool = false
    private var autocompleteComposerDisabled: Bool = false
    private var autocompleteSlashPickerOpen: Bool = false
    private var autocompleteMentionPickerOpen: Bool = false
    private var autocompleteHistoryPickerOpen: Bool = false
    private var autocompleteIsVoiceRecording: Bool = false
    private var autocompleteIsTranscribing: Bool = false
    private var autocompleteDismissedForText: String?
    private var autocompleteSuggestionDismissed: Bool = false
    private var autocompleteSuppressDismissResetOnce: Bool = false
    private var autocompleteVocabularyDirtyWhileStreaming: Bool = false

    private var effectiveNetworkOnline: Bool {
        networkOnlineProvider?() ?? isNetworkOnline
    }

    public init(
        service: NativeChatService,
        promptQueueStore: NativePromptQueueStore = NativePromptQueueStore(),
        reconnectBackoff: NativeChatReconnectBackoffPolicy = .default,
        networkOnlineProvider: (@MainActor () -> Bool)? = nil,
        autocompleteCache: NativePromptAutocompleteSharedCache = .shared,
        dictionaryCache: NativeWordDictionaryCache = .shared,
        transcriptCache: NativeTranscriptMemoryCache = NativeTranscriptMemoryCache()
    ) {
        self.service = service
        self.promptQueueStore = promptQueueStore
        self.reconnectBackoff = reconnectBackoff
        self.networkOnlineProvider = networkOnlineProvider
        self.autocompleteCache = autocompleteCache
        self.dictionaryCache = dictionaryCache
        self.transcriptCache = transcriptCache
        if let networkOnlineProvider {
            self.isNetworkOnline = networkOnlineProvider()
        }
    }

    public var activeSessionKey: NativePromptSessionKey? {
        guard let profile = activeProfile, let target else { return nil }
        return NativePromptSessionKey(profileID: profile.id, targetID: target.id)
    }

    private func setDraftTextWithoutPersisting(_ value: String) {
        suppressDraftPersistence = true
        draftText = value
        suppressDraftPersistence = false
    }

    private func persistActiveDraftInMemory() {
        guard !isLocked, let key = activeSessionKey else { return }
        promptQueueStore.saveDraft(draftText, for: key)
    }

    private func persistActiveStagedAttachmentsInMemory() {
        guard preservesStagedAttachmentsInMemory, !isLocked, let key = activeSessionKey else { return }
        promptQueueStore.saveStagedAttachments(stagedAttachments, for: key)
    }

    private func persistActiveUploadedAttachmentIDsInMemory() {
        guard preservesStagedAttachmentsInMemory, !isLocked, let key = activeSessionKey else { return }
        promptQueueStore.saveUploadedAttachmentIDs(pendingUploadedAttachmentIDs, for: key)
    }

    private func syncPublishedQueueFromStore() {
        guard !isLocked, let key = activeSessionKey else {
            queuedPrompts = []
            queuedPromptCount = 0
            isMutatingQueue = false
            return
        }
        let items = promptQueueStore.queuedPrompts(for: key)
        queuedPrompts = items
        queuedPromptCount = items.count
        isMutatingQueue = promptQueueStore.isMutatingQueue
    }

    /// Injects a live OS reachability closure (e.g., `{ NetworkPathObserver.shared.isOnline }`)
    /// so stream decisions always reflect real network reachability even after lock/unlock
    /// or surface switches.
    public func configureNetworkOnlineProvider(_ provider: @escaping @MainActor () -> Bool) {
        self.networkOnlineProvider = provider
        self.isNetworkOnline = provider()
    }

    deinit {
        reconnectTask?.cancel()
        observerTask?.cancel()
        activeTurnTask?.cancel()
        metadataRefreshTask?.cancel()
        mentionFilesTask?.cancel()
        inFlightLaunchOpenTask?.cancel()
        structuredSocket?.close()
        deferredCloseAfterLockRestoreSocket?.close()
    }

    // MARK: - Header & Status Strip Derived State (PA-431)

    public var connectionBadgeState: NativeChatConnectionBadgeState {
        if isConnectedStream { return .connected }
        if isReconnecting { return .reconnecting }
        if isLoadingHistory { return .connecting }
        guard let target else { return .disconnected }
        switch target {
        case .codingSession where sessionIsLive && !isStreamClosedForSessionEnd:
            return .connecting
        case .plannerChat where !isStreamClosedForSessionEnd && !requiresWebLogin:
            return .connecting
        default:
            return .disconnected
        }
    }

    public var sessionStatusBadge: NativeChatSessionStatusBadge {
        guard let target else { return .idle }
        switch target {
        case .codingSession(_, _, _, _, _, let initialLive, _):
            if sessionMetadata?.resuming == true {
                return .resuming
            }
            let rawStatus = sessionMetadata?.status ?? (sessionIsLive ? "running" : (initialLive ? "exited" : "exited"))
            switch rawStatus {
            case "starting":
                return .starting
            case "running":
                return (isStreaming || sessionMetadata?.busy == true) ? .running : .idle
            case "exited":
                return .exited
            case "killed":
                return .killed
            case "error":
                return .error
            case "interrupted":
                return .interrupted
            default:
                return sessionIsLive ? (isStreaming ? .running : .idle) : .exited
            }
        case .plannerChat:
            return (isStreaming || plannerMetadata?.busy == true) ? .running : .idle
        case .conversation:
            return .exited
        case .notesVault, .docWorkspace, .terminalSession:
            return .idle
        }
    }

    public var resolvedModelLabel: String? {
        let rawModelID = effectiveModelID
        return NativeChatHeaderFormatter.modelDisplayName(models: effectiveModels, modelID: rawModelID)
    }

    public var resumeState: NativeChatResumeState {
        NativeChatResumePolicy.resolveState(
            target: target,
            sessionIsLive: sessionIsLive,
            sessionMetadata: sessionMetadata,
            conversationMetadata: conversationMetadata,
            transcriptAgentSessionID: transcriptAgentSessionID,
            transcriptCwd: transcriptCwd,
            isLoadingHistory: isLoadingHistory,
            hasLoadedMetadata: hasLoadedSessionOrConvMetadata
        )
    }

    public var canResumeInComposer: Bool {
        supportsInPlaceResume && resumeState.isResumable
    }

    public var isBootResuming: Bool {
        if case .bootResuming = resumeState { return true }
        return false
    }

    /// True while an in-place resume (`POST /api/sessions` / pre-resume attachment upload)
    /// or a launch/post-resume initial prompt is still in flight (PA-440).
    /// Always `false` when locked.
    public var hasInFlightResumeOrInitialPrompt: Bool {
        guard !isLocked else { return false }
        return isResumingSession || resumeFlightGuard.isInFlight || hasPendingInitialPrompt
    }

    public var effectiveAgentID: String? {
        guard let target else { return nil }
        switch target {
        case .codingSession:
            if let agent = sessionMetadata?.agent, !agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return agent
            }
            return nil
        case .conversation:
            return "claude"
        case .plannerChat, .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    public var effectiveResumeModelState: NativeEffectiveResumeModelState {
        NativeResumeModelResolver.resolve(
            alive: sessionIsLive && target?.isCodingSession == true,
            canResume: canResumeInComposer,
            sessionAgent: effectiveAgentID,
            resumeModelOverride: resumeModelOverride,
            resumeEffortOverride: resumeEffortOverride,
            agents: agentsCatalog,
            transcriptModels: availableModels,
            transcriptModel: activeModelID ?? sessionMetadata?.model,
            transcriptEffort: activeEffort
        )
    }

    public var effectiveModels: [NativeChatModelInfo] {
        guard let target else { return availableModels }
        switch target {
        case .plannerChat:
            return availableModels
        case .codingSession, .conversation:
            return effectiveResumeModelState.models
        case .notesVault, .docWorkspace, .terminalSession:
            return []
        }
    }

    public var effectiveModelID: String? {
        guard let target else { return activeModelID }
        switch target {
        case .plannerChat:
            return activeModelID ?? plannerMetadata?.lastModelId
        case .codingSession, .conversation:
            return effectiveResumeModelState.model ?? activeModelID ?? sessionMetadata?.model
        case .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    public var currentModelInfo: NativeChatModelInfo? {
        NativeChatHeaderFormatter.resolveCurrentModel(models: effectiveModels, modelID: effectiveModelID)
    }

    public var effectiveEffort: String? {
        guard let target else { return activeEffort }
        switch target {
        case .plannerChat:
            return activeEffort ?? plannerMetadata?.lastEffort
        case .codingSession, .conversation:
            return effectiveResumeModelState.effort
        case .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    public var effectiveThinkingEnabled: Bool {
        guard let target else { return thinkingEnabled }
        switch target {
        case .plannerChat:
            return plannerMetadata?.thinkingEnabled ?? thinkingEnabled
        case .codingSession, .conversation:
            return effectiveEffort?.lowercased() != "off"
        case .notesVault, .docWorkspace, .terminalSession:
            return true
        }
    }

    public var supportsEffortControl: Bool {
        currentModelInfo?.supportsEffort == true
    }

    public var effectiveSlashCommandsResolution: NativeSlashCommandResolution {
        guard !isLocked, let target else {
            return NativeSlashCommandResolution(commands: [], isStale: false, staleNotice: nil)
        }
        switch target {
        case .plannerChat:
            return NativeSlashCommandResolution(
                commands: NativeSlashCommandCatalog.plannerSlashCommands,
                isStale: false,
                staleNotice: nil
            )
        case .codingSession:
            let base = NativeSlashCommandEngine.resolveEffectiveCommands(
                liveCommands: liveSlashCommands,
                commandsLive: commandsLive,
                sessionAlive: sessionIsLive || isBootResuming,
                switchingResumeAgent: false,
                cached: cachedAgentCommands
            )
            let merged = NativeSlashCommandEngine.mergeCommandsForAgent(
                base.commands,
                agentID: effectiveAgentID,
                artifactsSupported: artifactsSupported,
                hasArtifacts: artifactsTotalCount > 0
            )
            return NativeSlashCommandResolution(
                commands: merged,
                isStale: base.isStale,
                staleNotice: base.staleNotice
            )
        case .conversation:
            let base = NativeSlashCommandEngine.resolveEffectiveCommands(
                liveCommands: [],
                commandsLive: false,
                sessionAlive: false,
                switchingResumeAgent: false,
                cached: cachedAgentCommands
            )
            let merged = NativeSlashCommandEngine.mergeCommandsForAgent(
                base.commands,
                agentID: "claude",
                artifactsSupported: false,
                hasArtifacts: false
            )
            return NativeSlashCommandResolution(
                commands: merged,
                isStale: base.isStale,
                staleNotice: base.staleNotice
            )
        case .notesVault, .docWorkspace, .terminalSession:
            return NativeSlashCommandResolution(commands: [], isStale: false, staleNotice: nil)
        }
    }

    public var lastAssistantReplyText: String? {
        guard !isLocked else { return nil }
        for item in timeline.reversed() {
            if case .message(_, .assistant, let text, _, _, _) = item {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return text }
            }
        }
        return nil
    }

    public var effectiveModeID: String? {
        activeModeID ?? sessionMetadata?.agentMode
    }

    public var currentModeInfo: NativeAgentModeInfo? {
        NativeChatHeaderFormatter.resolveCurrentMode(modes: availableModes, modeID: effectiveModeID)
    }

    public var effectiveRateLimit: NativeRateLimitInfo? {
        rateLimit ?? sessionMetadata?.rateLimit
    }

    public var attachedDocWorkspace: NativeChatAttachedDocWorkspace? {
        guard let wsID = plannerMetadata?.docWorkspaceId, !wsID.isEmpty else { return nil }
        if let match = docWorkspaces.first(where: { $0.id == wsID }) {
            return match
        }
        if let name = plannerMetadata?.docWorkspaceName, !name.isEmpty {
            return NativeChatAttachedDocWorkspace(
                id: wsID,
                name: name,
                autoApproveEdits: plannerMetadata?.docWorkspaceAutoApproveEdits ?? false,
                versionStoreAvailable: true
            )
        }
        return nil
    }

    public var backgroundTasks: [NativeChatBackgroundTaskItem] {
        guard !isLocked, let target else { return [] }
        switch target {
        case .codingSession:
            guard sessionIsLive, let commands = sessionMetadata?.backgroundCommands, !commands.isEmpty else {
                return []
            }
            return commands.enumerated().map { idx, cmd in
                .command(id: "bg-cmd-\(idx)-\(String(cmd.prefix(24)))", command: cmd)
            }
        case .plannerChat:
            var items: [NativeChatBackgroundTaskItem] = []
            if let timer = plannerMetadata?.pendingWakeTimer {
                items.append(.wakeTimer(
                    id: "timer-\(timer.dueAtMs)",
                    dueAtMs: timer.dueAtMs,
                    delaySeconds: timer.delaySeconds
                ))
            }
            items.append(contentsOf: plannerSubagentTasks)
            return items
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return []
        }
    }

    public var canSendCurrentDraft: Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              let target else {
            return false
        }
        let hasContent = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stagedAttachments.isEmpty
            || !pendingUploadedAttachmentIDs.isEmpty
        guard hasContent, !isSending, !isResumingSession else { return false }
        switch target {
        case .plannerChat:
            return true
        case .codingSession:
            if sessionIsLive {
                return structuredSocket != nil
            }
            return canResumeInComposer
        case .conversation:
            return canResumeInComposer
        case .notesVault, .docWorkspace, .terminalSession:
            return false
        }
    }

    /// Strictly memory-only spend & token aggregate from completed turns in the active
    /// timeline (wiped immediately on `clearAll()`, never persisted).
    public var observedSpendSummary: NativeUsageSpendBreakdown? {
        guard !isLocked else { return nil }
        var totalCost = 0.0
        var hasCost = false
        var totalInput = 0
        var hasInput = false
        var totalOutput = 0
        var hasOutput = false
        for item in timeline {
            if case .turnFooter(_, let stats) = item {
                if let cost = stats.costUsd, cost >= 0 {
                    totalCost += cost
                    hasCost = true
                }
                if let inp = stats.inputTokens, inp >= 0 {
                    totalInput += inp
                    hasInput = true
                }
                if let out = stats.outputTokens, out >= 0 {
                    totalOutput += out
                    hasOutput = true
                }
            }
        }
        guard hasCost || hasInput || hasOutput else { return nil }
        return NativeUsageSpendBreakdown(
            spendUsd: hasCost ? totalCost : nil,
            totalTokens: (hasInput || hasOutput) ? (totalInput + totalOutput) : nil,
            inputTokens: hasInput ? totalInput : nil,
            outputTokens: hasOutput ? totalOutput : nil
        )
    }

    /// Queues a strictly in-memory, single-use initial prompt from `NativeNewSessionSheet`
    /// or finished-session resume that will be sent once `open(target:profile:)` attaches to `targetID`.
    public func queueInitialPromptForLaunch(
        _ text: String,
        profileID: UUID,
        targetID: String,
        attachmentIDs: [String] = []
    ) {
        guard !isLocked, AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked) else {
            pendingLaunchInitialPrompt = nil
            return
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachmentIDs.isEmpty else {
            pendingLaunchInitialPrompt = nil
            return
        }
        pendingLaunchInitialPrompt = (
            profileID: profileID,
            targetID: targetID,
            text: trimmed,
            attachmentIDs: attachmentIDs
        )
    }

    /// Requests scrolling to and highlighting a matched session/chat turn when jumping
    /// from Global Search (`PA-399`). Strictly memory-only; wiped on App Lock/logout/switch/delete.
    public func requestJumpToTurn(
        profileID: UUID,
        targetID: String,
        turnIndex: Int?,
        eventID: String?
    ) {
        guard !isLocked, AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            pendingJumpTarget = nil
            highlightedTimelineItemID = nil
            return
        }
        jumpNonceCounter &+= 1
        let jump = NativeChatJumpTarget(
            profileID: profileID,
            targetID: targetID,
            turnIndex: turnIndex,
            eventID: eventID?.trimmingCharacters(in: .whitespacesAndNewlines),
            nonce: jumpNonceCounter
        )
        pendingJumpTarget = jump
        // Only consume immediately when a live `NativeChatView` is currently attached
        // to this exact target and history has already loaded; otherwise retain
        // `pendingJumpTarget` so the upcoming `open(target:profile:)` resolves and
        // highlights it once the reopened view mounts.
        if isViewAttached,
           activeProfile?.id == profileID,
           target?.id == targetID,
           !isLoadingHistory,
           !timeline.isEmpty {
            applyPendingJumpTargetIfMatching(profileID: profileID, targetID: targetID)
        }
    }

    public func clearJumpHighlight() {
        highlightedTimelineItemID = nil
    }

    private func applyPendingJumpTargetIfMatching(profileID: UUID, targetID: String) {
        guard !isLocked,
              let pending = pendingJumpTarget,
              pending.profileID == profileID,
              pending.targetID == targetID else {
            return
        }
        pendingJumpTarget = nil
        if let matchedID = Self.resolveJumpTargetTimelineItemID(in: timeline, target: pending) {
            highlightedTimelineItemID = matchedID
            jumpScrollTick &+= 1
        }
    }

    /// Resolves a Global Search hit's `eventID` / `turnIndex` to a concrete
    /// `NativeChatTimelineItem.id` inside `timeline` (matching `eventID` first,
    /// mirroring `Transcript.tsx`'s `findJumpTargetTurnIndex`, then falling back to
    /// searchable turn index).
    public nonisolated static func resolveJumpTargetTimelineItemID(
        in timeline: [NativeChatTimelineItem],
        target: NativeChatJumpTarget
    ) -> String? {
        guard !timeline.isEmpty else { return nil }

        if let rawEvent = target.eventID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawEvent.isEmpty {
            let candidates: Set<String> = [
                rawEvent,
                "u_\(rawEvent)",
                "t_\(rawEvent)",
                "x_\(rawEvent)",
                "k_\(rawEvent)",
                "cc_\(rawEvent)",
                "co_\(rawEvent)",
            ]
            if let match = timeline.first(where: { item in
                let raw = item.rawEventID
                if candidates.contains(raw) || item.id == rawEvent {
                    return true
                }
                for prefix in ["u_", "t_", "x_", "k_", "cc_", "co_"] where raw.hasPrefix(prefix) {
                    if String(raw.dropFirst(prefix.count)) == rawEvent {
                        return true
                    }
                }
                return false
            }) {
                return match.id
            }
        }

        if let turnIndex = target.turnIndex, turnIndex >= 0 {
            // Partition timeline into searchable turns (each `.user` prompt starts a new turn;
            // leading assistant/tool items before the first user prompt also count as turn 0).
            var turnStartIDs: [String] = []
            var inTurn = false
            for item in timeline {
                switch item {
                case .message(_, .user, _, _, _, _):
                    turnStartIDs.append(item.id)
                    inTurn = true
                case .message(_, .assistant, let text, _, _, _):
                    if !inTurn && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        turnStartIDs.append(item.id)
                        inTurn = true
                    }
                case .toolCall:
                    if !inTurn {
                        turnStartIDs.append(item.id)
                        inTurn = true
                    }
                case .message(_, .system, _, _, _, _), .thinking, .browserHelp, .notice, .turnFooter:
                    break
                }
            }
            if turnIndex < turnStartIDs.count {
                return turnStartIDs[turnIndex]
            }
            if let lastTurn = turnStartIDs.last {
                return lastTurn
            }
            return timeline.first?.id
        }

        return nil
    }

    // MARK: - Lifecycle & Memory-Only Wipes

    public func clearAll() {
        clearLocalState(clearPromptQueueStore: true, deferSessionEditSocketClose: false)
    }

    /// Disconnects live streams and wipes this store's timeline/metadata from RAM
    /// without clearing `promptQueueStore` (used when evicting or closing a single
    /// macOS session tab in PA-437 while preserving sibling tabs' drafts/attachments or
    /// the evicted tab's own draft and staged attachments; App Lock, logout, and server
    /// switch still clear `promptQueueStore`).
    public func disconnectAndWipePreservingSharedDraftStore(
        saveActiveDraftFirst: Bool
    ) {
        if saveActiveDraftFirst && !isLocked {
            saveActiveTranscriptToCacheIfEligible()
            persistActiveDraftInMemory()
            persistActiveStagedAttachmentsInMemory()
            persistActiveUploadedAttachmentIDsInMemory()
        }
        clearLocalState(
            clearPromptQueueStore: false,
            clearTranscriptCache: false,
            deferSessionEditSocketClose: false
        )
    }

    /// Detaches the SwiftUI view when switching to another connected macOS session
    /// tab while keeping this tab's live SSE/WS stream, timeline, and staged
    /// attachments warm in RAM (PA-437).
    public func detachViewKeepingStreamWarm(targetID: String) {
        guard target?.id == targetID else { return }
        if !isLocked {
            persistActiveDraftInMemory()
            persistActiveStagedAttachmentsInMemory()
        }
        isViewAttached = false
        highlightedTimelineItemID = nil
    }

    /// Starts `open` in a store-owned task when a launch or post-resume initial prompt is
    /// staged for `(profile.id, newTarget.id)`, so switching macOS tabs (which cancels
    /// SwiftUI `.task`) or completing a resume while the tab is in the background never
    /// interrupts or duplicates first-prompt delivery (PA-440). Cancelled immediately on
    /// App Lock, logout, server switch, server delete, or tab close.
    @discardableResult
    public func ensureOpenForPendingInitialPrompt(
        target newTarget: FastPathTargetSelection,
        profile: ServerProfile,
        attachView: Bool = false
    ) -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let pending = pendingLaunchInitialPrompt,
              pending.profileID == profile.id,
              pending.targetID == newTarget.id else {
            return false
        }
        if let existing = inFlightLaunchOpenTarget,
           existing.profileID == profile.id,
           existing.targetID == newTarget.id,
           inFlightLaunchOpenTask != nil {
            if attachView {
                isViewAttached = true
            }
            return true
        }
        inFlightLaunchOpenTask?.cancel()
        inFlightLaunchOpenID &+= 1
        let myOpenID = inFlightLaunchOpenID
        inFlightLaunchOpenTarget = (profileID: profile.id, targetID: newTarget.id)
        inFlightLaunchOpenTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.inFlightLaunchOpenID == myOpenID {
                    self.inFlightLaunchOpenTask = nil
                    self.inFlightLaunchOpenTarget = nil
                }
            }
            await self.openInternal(target: newTarget, profile: profile, attachView: attachView)
        }
        return true
    }

    /// Re-attaches a SwiftUI view to an already-warm connected tab store without
    /// wiping `timeline` or restarting the stream, falling back to `open(target:profile:)`
    /// when the store is cold, on a different profile/target, or requires reload (PA-437).
    public func resumeOrOpen(
        target newTarget: FastPathTargetSelection,
        profile: ServerProfile?
    ) async {
        guard AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            await open(target: newTarget, profile: nil)
            return
        }
        // If an initial-prompt open is already in flight in a store-owned task for this
        // exact target, attach the view and await its completion without restarting `open`
        // or duplicating first-prompt delivery.
        if let existing = inFlightLaunchOpenTarget,
           existing.profileID == profile.id,
           existing.targetID == newTarget.id,
           let task = inFlightLaunchOpenTask {
            isViewAttached = true
            await task.value
            guard !Task.isCancelled, !isLocked, isViewAttached else { return }
            applyPendingJumpTargetIfMatching(profileID: profile.id, targetID: newTarget.id)
            Task { [service] in
                await service.markRead(profile: profile, target: newTarget)
            }
            return
        }

        let isSameTarget = activeProfile?.id == profile.id && target?.id == newTarget.id
        let hasMatchingPendingPrompt = pendingLaunchInitialPrompt?.profileID == profile.id
            && pendingLaunchInitialPrompt?.targetID == newTarget.id
        if hasMatchingPendingPrompt {
            if ensureOpenForPendingInitialPrompt(target: newTarget, profile: profile, attachView: true),
               let task = inFlightLaunchOpenTask {
                await task.value
            }
            return
        }

        // Returning to a tab whose Phase 1 resume (`POST /api/sessions`) is still in flight
        // must reuse the live store untouched rather than tearing down `resumeFlightGuard`.
        if isSameTarget && !requiresWebLogin && (isResumingSession || resumeFlightGuard.isInFlight) {
            target = newTarget
            isViewAttached = true
            return
        }

        let hasLoadedEndedState = !sessionIsLive && hasLoadedSessionOrConvMetadata
        let canReuseWarm = isSameTarget
            && !isLoadingHistory
            && !requiresWebLogin
            && (isConnectedStream || isReconnecting || isStreaming || !timeline.isEmpty || isStreamClosedForSessionEnd || hasLoadedEndedState)

        guard canReuseWarm else {
            await open(target: newTarget, profile: profile)
            return
        }

        target = newTarget
        isViewAttached = true
        applyPendingJumpTargetIfMatching(profileID: profile.id, targetID: newTarget.id)
        Task { [service] in
            await service.markRead(profile: profile, target: newTarget)
        }
        if !isConnectedStream && !isReconnecting && !isStreamClosedForSessionEnd && effectiveNetworkOnline {
            switch newTarget {
            case .plannerChat:
                triggerImmediateReconnect(profile: profile)
            case .codingSession where sessionIsLive:
                triggerImmediateReconnect(profile: profile)
            default:
                break
            }
        }
    }

    private func clearLocalState(
        clearPromptQueueStore: Bool,
        clearTranscriptCache: Bool? = nil,
        deferSessionEditSocketClose: Bool
    ) {
        stateGeneration &+= 1
        activeConnectionID &+= 1
        inFlightLaunchOpenID &+= 1
        inFlightLaunchOpenTask?.cancel()
        inFlightLaunchOpenTask = nil
        inFlightLaunchOpenTarget = nil
        teardownActiveStreams(deferSessionEditSocketClose: deferSessionEditSocketClose)
        resetAutocompleteLocalState(wipeSharedCache: clearPromptQueueStore)
        if clearPromptQueueStore {
            promptQueueStore.clearAll()
        }
        if clearTranscriptCache ?? clearPromptQueueStore {
            transcriptCache.removeAll()
        }
        pendingLaunchInitialPrompt = nil
        pendingJumpTarget = nil
        highlightedTimelineItemID = nil
        activeNotePromptContext = nil
        isViewAttached = false
        activeProfile = nil
        target = nil
        timeline = []
        promptHasImageIDs.removeAll()
        promptImagesByTimelineID.removeAll()
        compactionDetailsByID.removeAll()
        commandOutputIDs.removeAll()
        pageDeltasByID.removeAll()
        turnChangedFilesByFooterID.removeAll()
        toolMutationsByToolID.removeAll()
        undoingTurnID = nil
        pendingUndoConflict = nil
        undoErrorByTurnID.removeAll()
        undoFlightGuard.finish()
        pendingApprovals = []
        pendingBrowserHelps = []
        seenEventKeys = []
        activePlannerPostStreams = 0
        isLoadingHistory = false
        isStreaming = false
        isSending = false
        isResumingSession = false
        resumeFlightGuard.finish()
        isConnectedStream = false
        isReconnecting = false
        reconnectAttempt = 0
        sessionIsLive = true
        queuedPromptCount = 0
        queuedPrompts = []
        isMutatingQueue = false
        draftRecoveredBanner = false
        errorMessage = nil
        requiresWebLogin = false
        inFlightApprovalIDs = []
        setDraftTextWithoutPersisting("")
        stagedAttachments = []
        lastSubmittedCodingPromptText = nil
        lastStructuredSeq = 0
        lastStructuredEpoch = nil
        hasAttachedStructuredOnce = false
        attachedStructuredConnectionID = nil
        pendingIdleFlushConnectionID = nil
        didEnterBackground = false
        isNetworkOnline = networkOnlineProvider?() ?? true
        isStreamClosedForSessionEnd = false
        isFlushingLocalFollowUp = false
        sentPromptHistory = []
        pendingUploadedAttachmentIDs = []
        latestTurnSuggestions = []
        promptSuggestion = nil
        transcriptAgentSessionID = nil
        transcriptCwd = nil
        latestTurnID = nil
        clearHeaderMetadataState()
    }

    private func clearHeaderMetadataState() {
        metadataRefreshTask?.cancel()
        metadataRefreshTask = nil
        resetMentionFilesState(clearFiles: true)
        sessionMetadata = nil
        plannerMetadata = nil
        conversationMetadata = nil
        hasLoadedSessionOrConvMetadata = false
        sharedBrowser = nil
        availableModes = []
        activeModeID = nil
        availableModels = []
        activeModelID = nil
        activeEffort = nil
        thinkingEnabled = true
        resumeModelOverride = nil
        resumeEffortOverride = .unchanged
        agentsCatalog = []
        liveSlashCommands = []
        commandsLive = false
        cachedAgentCommands = .empty
        contextUsage = nil
        rateLimit = nil
        touchedFiles = []
        artifactsSupported = false
        artifactsTotalCount = 0
        primaryArtifactCount = 0
        plannerSubagentTasks = []
        docWorkspaces = []
        attachedDocWorkspaceFileCount = 0
        geminiLiveStatus = .default
        isStoppingSession = false
        isSchedulingRateLimitContinue = false
        isUpdatingDocWorkspace = false
        isCancellingWakeTimer = false
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        promptQueueStore.setLocked(locked)
        if locked {
            // Do not call `promptQueueStore.clearAll()` a second time here: `setLocked(true)`
            // already wiped the queue store with `.appLock` so any in-flight server rewrite
            // can finish best-effort server-side restore without retaining local state.
            autocompleteImpressionTracker?.clearWithoutReporting()
            autocompleteCache.clearAll()
            clearLocalState(
                clearPromptQueueStore: false,
                clearTranscriptCache: true,
                deferSessionEditSocketClose: true
            )
        }
    }

    /// Immediately purges all RAM-only cached transcripts in response to an OS memory warning (`PA-466`).
    public func handleMemoryWarning() {
        transcriptCache.removeAll()
    }

    /// Optimistically marks a `browser_help_request` resolved in this chat timeline
    /// right after the user taps "Done — Hand Back to Agent" (or Cancel) in `NativeBrowserView`.
    public func markBrowserHelpResolvedLocally(
        helpID: String,
        outcome: NativeBrowserHelpOutcome
    ) {
        guard !isLocked else { return }
        pendingBrowserHelps.removeAll { $0.id == helpID }
        for idx in timeline.indices {
            if case .browserHelp(var existing) = timeline[idx], existing.id == helpID {
                existing.resolvedOutcome = outcome.rawValue
                timeline[idx] = .browserHelp(existing)
            }
        }
        streamTick &+= 1
    }

    public func setAuthenticated(_ authenticated: Bool) {
        promptQueueStore.setAuthenticated(authenticated)
        if !authenticated {
            autocompleteImpressionTracker?.clearWithoutReporting()
            autocompleteCache.clearAll()
            clearLocalState(
                clearPromptQueueStore: false,
                clearTranscriptCache: true,
                deferSessionEditSocketClose: false
            )
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        promptQueueStore.handleServerSwitched()
        autocompleteImpressionTracker?.clearWithoutReporting()
        autocompleteCache.clearAll()
        clearLocalState(
            clearPromptQueueStore: false,
            clearTranscriptCache: true,
            deferSessionEditSocketClose: false
        )
    }

    public func handleServerDeleted() {
        promptQueueStore.handleServerDeleted()
        autocompleteImpressionTracker?.clearWithoutReporting()
        autocompleteCache.clearAll()
        clearLocalState(
            clearPromptQueueStore: false,
            clearTranscriptCache: true,
            deferSessionEditSocketClose: false
        )
    }

    /// Cancels live SSE/WS streams and any scheduled reconnect when `NativeChatView`
    /// disappears for `targetID` so dismissed chats never leak background tasks,
    /// while retaining any unsent draft and parsed transcript snapshot strictly in
    /// RAM if unlocked (`PA-397`, `PA-466`).
    public func disconnectStreamsForDisappear(targetID: String) {
        guard target?.id == targetID else { return }
        if !isLocked {
            saveActiveTranscriptToCacheIfEligible()
            persistActiveDraftInMemory()
            persistActiveStagedAttachmentsInMemory()
            autocompleteImpressionTracker?.reset()
            flushAutocompleteMetrics()
        } else {
            autocompleteImpressionTracker?.clearWithoutReporting()
        }
        modelCompletionController.cancel(includeWarmup: true)
        autocompleteSyncTask?.cancel()
        autocompleteSyncTask = nil
        isViewAttached = false
        highlightedTimelineItemID = nil
        activeConnectionID &+= 1
        attachedStructuredConnectionID = nil
        pendingIdleFlushConnectionID = nil
        metadataRefreshTask?.cancel()
        metadataRefreshTask = nil
        resetMentionFilesState(clearFiles: true)
        reconnectTask?.cancel()
        reconnectTask = nil
        observerTask?.cancel()
        observerTask = nil
        structuredSocket?.close()
        structuredSocket = nil
        isConnectedStream = false
        isReconnecting = false
        reconnectAttempt = 0
    }

    /// Notes that the hosting scene moved to the background so returning to the
    /// foreground re-establishes potentially OS-suspended half-open streams.
    public func handleSceneDidEnterBackground() {
        didEnterBackground = true
        modelCompletionController.cancel(includeWarmup: true)
        if !isLocked {
            autocompleteImpressionTracker?.snapshotIfShown()
            flushAutocompleteMetrics()
        }
    }

    /// Triggered when the hosting scene returns to `.active` (foreground).
    /// Strictly gated by `AppLockPolicy`: never reconnects while locked or wiped.
    public func handleSceneDidBecomeActive(profile: ServerProfile?) {
        let wasBackgrounded = didEnterBackground
        didEnterBackground = false

        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              !requiresWebLogin,
              !isStreamClosedForSessionEnd,
              let currentTarget = target,
              let effectiveProfile = profile ?? activeProfile else {
            cancelPendingReconnect()
            return
        }
        guard effectiveNetworkOnline else { return }

        let needsReconnect: Bool
        switch currentTarget {
        case .plannerChat:
            needsReconnect = wasBackgrounded || !isConnectedStream || isReconnecting || observerTask == nil
        case .codingSession:
            needsReconnect = sessionIsLive && (wasBackgrounded || !isConnectedStream || isReconnecting || structuredSocket == nil)
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            needsReconnect = false
        }
        if needsReconnect {
            triggerImmediateReconnect(profile: effectiveProfile)
        }
    }

    /// Records real OS network reachability without initiating any network call
    /// (used when App Lock is active or while the WebView surface is showing so
    /// lock transitions never poison reachability as offline).
    public func recordNetworkReachability(isOnline: Bool) {
        isNetworkOnline = isOnline
        if isLocked || !isOnline {
            cancelPendingReconnect()
            if !isOnline {
                isConnectedStream = false
            }
        }
    }

    /// Triggered by `NetworkPathObserver` when reachability or active interface
    /// changes (Wi-Fi <-> cellular <-> VPN/Tailscale).
    /// Strictly gated by `AppLockPolicy`: never reconnects while locked or wiped.
    public func handleNetworkPathChanged(isOnline: Bool, profile: ServerProfile?) {
        isNetworkOnline = isOnline
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked) else {
            cancelPendingReconnect()
            return
        }
        if !isOnline {
            cancelPendingReconnect()
            isConnectedStream = false
            return
        }
        guard !requiresWebLogin,
              !isStreamClosedForSessionEnd,
              let currentTarget = target,
              let effectiveProfile = profile ?? activeProfile else {
            return
        }
        switch currentTarget {
        case .plannerChat:
            triggerImmediateReconnect(profile: effectiveProfile)
        case .codingSession where sessionIsLive:
            triggerImmediateReconnect(profile: effectiveProfile)
        default:
            break
        }
    }

    // MARK: - Open & Stream

    public func open(
        target newTarget: FastPathTargetSelection,
        profile: ServerProfile?
    ) async {
        await openInternal(target: newTarget, profile: profile, attachView: true)
    }

    private func openInternal(
        target newTarget: FastPathTargetSelection,
        profile: ServerProfile?,
        attachView: Bool
    ) async {
        guard AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            errorMessage = NativeChatError.notConfigured.errorDescription
            return
        }

        // Retain the previous session's unsent draft, attachments, and parsed transcript
        // snapshot strictly in RAM before switching to `newTarget` (if unlocked and on the
        // same server profile and origin URL). Wipe the transcript cache on server/URL change.
        if !isLocked,
           let prevProfile = activeProfile,
           prevProfile.id == profile.id,
           prevProfile.urlString == profile.urlString {
            saveActiveTranscriptToCacheIfEligible()
            persistActiveDraftInMemory()
            persistActiveStagedAttachmentsInMemory()
            persistActiveUploadedAttachmentIDsInMemory()
        } else if let prevProfile = activeProfile,
                  prevProfile.id != profile.id || prevProfile.urlString != profile.urlString {
            transcriptCache.removeAll()
            if prevProfile.id != profile.id {
                promptQueueStore.handleServerSwitched()
            }
        }

        teardownActiveStreams()
        stateGeneration &+= 1
        activeConnectionID &+= 1
        let capturedGen = stateGeneration

        let switchingChat = activeProfile?.id != profile.id || target?.id != newTarget.id
        activeProfile = profile
        target = newTarget
        isViewAttached = attachView
        let sessionKey = NativePromptSessionKey(profileID: profile.id, targetID: newTarget.id)
        let restoredDraft = promptQueueStore.draft(for: sessionKey)
        setDraftTextWithoutPersisting(restoredDraft)
        draftRecoveredBanner = !restoredDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        stagedAttachments = preservesStagedAttachmentsInMemory
            ? promptQueueStore.stagedAttachments(for: sessionKey)
            : []
        pendingUploadedAttachmentIDs = preservesStagedAttachmentsInMemory
            ? promptQueueStore.uploadedAttachmentIDs(for: sessionKey)
            : []
        if switchingChat {
            sentPromptHistory = []
            promptHistoryEntries = []
        }
        resetAutocompleteForChatOpen(profile: profile, target: newTarget)
        lastSubmittedCodingPromptText = nil
        let cachedSnapshot = transcriptCache.snapshot(
            for: NativeTranscriptCacheKey(profileID: profile.id, targetID: newTarget.id),
            originURLString: profile.urlString
        )
        timeline = []
        promptHasImageIDs.removeAll()
        promptImagesByTimelineID.removeAll()
        compactionDetailsByID.removeAll()
        commandOutputIDs.removeAll()
        pageDeltasByID.removeAll()
        turnChangedFilesByFooterID.removeAll()
        toolMutationsByToolID.removeAll()
        undoingTurnID = nil
        pendingUndoConflict = nil
        undoErrorByTurnID.removeAll()
        undoFlightGuard.finish()
        pendingApprovals = []
        pendingBrowserHelps = []
        seenEventKeys = []
        activePlannerPostStreams = 0
        isLoadingHistory = cachedSnapshot == nil
        isStreaming = false
        isSending = false
        isResumingSession = false
        resumeFlightGuard.finish()
        isConnectedStream = false
        isReconnecting = false
        reconnectAttempt = 0
        errorMessage = nil
        requiresWebLogin = false
        inFlightApprovalIDs = []
        lastStructuredSeq = 0
        lastStructuredEpoch = nil
        hasAttachedStructuredOnce = false
        attachedStructuredConnectionID = nil
        pendingIdleFlushConnectionID = nil
        didEnterBackground = false
        isStreamClosedForSessionEnd = false
        isFlushingLocalFollowUp = false
        latestTurnSuggestions = []
        promptSuggestion = nil
        transcriptAgentSessionID = nil
        transcriptCwd = nil
        latestTurnID = nil
        clearHeaderMetadataState()
        syncPublishedQueueFromStore()
        switch newTarget {
        case .plannerChat:
            sessionIsLive = true
        case .codingSession(_, _, _, _, _, let isLive, _):
            sessionIsLive = isLive
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            sessionIsLive = false
        }

        let canSkipFullHistoryFetch: Bool
        if let cachedSnapshot {
            restoreTranscriptSnapshot(cachedSnapshot)
            if case .codingSession(_, _, _, _, _, let targetIsLive, _) = newTarget,
               targetIsLive,
               sessionIsLive,
               cachedSnapshot.hasStructuredCursor {
                canSkipFullHistoryFetch = true
            } else {
                canSkipFullHistoryFetch = false
            }
            if isViewAttached {
                applyPendingJumpTargetIfMatching(profileID: profile.id, targetID: newTarget.id)
                Task { [service] in
                    await service.markRead(profile: profile, target: newTarget)
                }
            }
            scheduleHeaderMetadataRefresh(profile: profile, target: newTarget, generation: capturedGen)
            refreshTranscriptVocabularyIfIdle()
            scheduleAutocompleteAttachSync(profile: profile, target: newTarget, generation: capturedGen)
            recomputeInlineCompletion(scheduleModel: false)
        } else {
            canSkipFullHistoryFetch = false
        }

        if !canSkipFullHistoryFetch {
            do {
                let history: [NativeChatEvent]
                if case .conversation(let convID, let hostID, _, _, _) = newTarget {
                    let fetched = try await service.fetchConversationHistoryWithMetadata(
                        profile: profile,
                        conversationID: convID,
                        hostID: hostID
                    )
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    conversationMetadata = fetched.conversation
                    hasLoadedSessionOrConvMetadata = true
                    history = fetched.events
                } else {
                    history = try await service.fetchHistory(profile: profile, target: newTarget)
                    guard !isLocked, stateGeneration == capturedGen else { return }
                }
                if cachedSnapshot != nil {
                    if case .plannerChat = newTarget {
                        applyRefetchedPlannerHistory(history)
                    } else {
                        applySilentRefetchedHistory(history)
                    }
                } else {
                    for event in history {
                        applyEvent(event, source: .history)
                    }
                }
                if case .plannerChat(let chatID, let hostID, _, _, _) = newTarget,
                   let initialQueued = try? await service.fetchPlannerQueuedPrompts(
                       profile: profile,
                       chatID: chatID,
                       hostID: hostID
                   ) {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    promptQueueStore.applyPlannerQueueSnapshot(initialQueued, for: sessionKey)
                    syncPublishedQueueFromStore()
                }
                isLoadingHistory = false
                if cachedSnapshot == nil {
                    highlightedTimelineItemID = nil
                }
                if isViewAttached {
                    applyPendingJumpTargetIfMatching(profileID: profile.id, targetID: newTarget.id)
                    Task { [service] in
                        await service.markRead(profile: profile, target: newTarget)
                    }
                }
                scheduleHeaderMetadataRefresh(profile: profile, target: newTarget, generation: capturedGen)
                refreshTranscriptVocabularyIfIdle()
                scheduleAutocompleteAttachSync(profile: profile, target: newTarget, generation: capturedGen)
                recomputeInlineCompletion(scheduleModel: false)
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                errorMessage = err.errorDescription
                onUnauthorized?()
                return
            } catch let err as NativeChatError where Self.isNotFoundError(err) {
                guard !isLocked, stateGeneration == capturedGen else { return }
                transcriptCache.remove(profileID: profile.id, targetID: newTarget.id)
                restoreUnconsumedLaunchPromptToDraftIfMatching(
                    profile: profile,
                    targetID: newTarget.id,
                    generation: capturedGen
                )
                isLoadingHistory = false
                isStreamClosedForSessionEnd = true
                errorMessage = err.errorDescription
                return
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                isLoadingHistory = false
                errorMessage = error.localizedDescription
            }
        }

        // Start live stream subscription for Pocket Agent chats or live structured sessions.
        switch newTarget {
        case .plannerChat(let chatID, let hostID, _, _, _):
            startPlannerObserver(
                profile: profile,
                chatID: chatID,
                hostID: hostID,
                generation: capturedGen,
                refetchHistoryFirst: false
            )
            await consumePendingLaunchInitialPromptIfMatching(
                profile: profile,
                targetID: newTarget.id,
                generation: capturedGen
            )
        case .codingSession(let sessionID, let hostID, _, _, _, let isLive, _) where isLive:
            await startStructuredSessionStream(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                generation: capturedGen
            )
            await consumePendingLaunchInitialPromptIfMatching(
                profile: profile,
                targetID: newTarget.id,
                generation: capturedGen
            )
        default:
            restoreUnconsumedLaunchPromptToDraftIfMatching(
                profile: profile,
                targetID: newTarget.id,
                generation: capturedGen
            )
        }
    }

    private func consumePendingLaunchInitialPromptIfMatching(
        profile: ServerProfile,
        targetID: String,
        generation: UInt64
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              stateGeneration == generation,
              let pending = pendingLaunchInitialPrompt,
              pending.profileID == profile.id,
              pending.targetID == targetID else {
            return
        }
        // Keep `pendingLaunchInitialPrompt` and in-memory draft intact until the
        // send/stream result is actually known; on failure restore into the draft
        // (memory-only) so the user can retry.
        await sendDraftInternal(profile: profile, launchPrompt: pending)
    }

    private func restoreUnconsumedLaunchPromptToDraftIfMatching(
        profile: ServerProfile,
        targetID: String,
        generation: UInt64
    ) {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              stateGeneration == generation,
              let pending = pendingLaunchInitialPrompt,
              pending.profileID == profile.id,
              pending.targetID == targetID else {
            return
        }
        let sessionKey = activeSessionKey ?? NativePromptSessionKey(profileID: profile.id, targetID: targetID)
        restoreFailedDraftInMemory(
            text: pending.text,
            uploadedAttachmentIDs: pending.attachmentIDs,
            sessionKey: sessionKey,
            generation: generation
        )
        pendingLaunchInitialPrompt = nil
    }

    private func clearPendingLaunchPromptIfMatching(
        _ launchPrompt: (profileID: UUID, targetID: String, text: String, attachmentIDs: [String])?
    ) {
        guard let launchPrompt,
              let current = pendingLaunchInitialPrompt,
              current.profileID == launchPrompt.profileID,
              current.targetID == launchPrompt.targetID,
              current.text == launchPrompt.text,
              current.attachmentIDs == launchPrompt.attachmentIDs else {
            return
        }
        pendingLaunchInitialPrompt = nil
    }

    private func clearComposerAfterSuccessfulSend(
        sessionKey: NativePromptSessionKey?,
        sentText: String,
        didApplyNoteContext: Bool = false
    ) {
        if let sessionKey {
            promptQueueStore.clearDraft(for: sessionKey)
            promptQueueStore.clearStagedAttachments(for: sessionKey)
            promptQueueStore.clearUploadedAttachmentIDs(for: sessionKey)
        }
        if draftText.trimmingCharacters(in: .whitespacesAndNewlines) == sentText {
            setDraftTextWithoutPersisting("")
        }
        draftRecoveredBanner = false
        stagedAttachments = []
        pendingUploadedAttachmentIDs = []
        if didApplyNoteContext {
            onDidSendWithNoteContext?()
        }
    }

    /// Clears retained pre-uploaded attachment IDs (strictly memory-only).
    public func clearPendingUploadedAttachments() {
        pendingUploadedAttachmentIDs = []
        if preservesStagedAttachmentsInMemory, let key = activeSessionKey {
            promptQueueStore.clearUploadedAttachmentIDs(for: key)
        }
    }

    /// Restores an unsent prompt strictly in memory when sending fails, unless
    /// App Lock engaged, the store was wiped/switched (`stateGeneration` changed),
    /// or the user has already entered a different draft.
    private func restoreFailedDraftInMemory(
        text: String,
        attachments: [NativeChatComposerAttachment] = [],
        uploadedAttachmentIDs: [String] = [],
        sessionKey: NativePromptSessionKey?,
        generation: UInt64
    ) {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              stateGeneration == generation else {
            return
        }
        if !text.isEmpty && draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            setDraftTextWithoutPersisting(text)
        }
        if let sessionKey, !text.isEmpty,
           draftText.trimmingCharacters(in: .whitespacesAndNewlines) == text {
            promptQueueStore.saveDraft(text, for: sessionKey)
        }
        if stagedAttachments.isEmpty && !attachments.isEmpty {
            stagedAttachments = attachments
        }
        if preservesStagedAttachmentsInMemory, let sessionKey, !stagedAttachments.isEmpty {
            promptQueueStore.saveStagedAttachments(stagedAttachments, for: sessionKey)
        }
        if !uploadedAttachmentIDs.isEmpty {
            var merged = pendingUploadedAttachmentIDs
            for id in uploadedAttachmentIDs where !merged.contains(id) {
                merged.append(id)
            }
            pendingUploadedAttachmentIDs = merged
            if preservesStagedAttachmentsInMemory, let sessionKey {
                promptQueueStore.saveUploadedAttachmentIDs(merged, for: sessionKey)
            }
        }
    }

    // MARK: - Composer Attachments

    public func addAttachment(_ attachment: NativeChatComposerAttachment) {
        guard !isLocked else { return }
        guard stagedAttachments.count < SharePayloadExtractor.maxAttachments else {
            errorMessage = "At most \(SharePayloadExtractor.maxAttachments) attachments per message."
            return
        }
        guard attachment.data.count <= SharePayloadExtractor.maxAttachmentBytes else {
            errorMessage = "\"\(attachment.fileName)\" exceeds the upload limit."
            return
        }
        stagedAttachments.append(attachment)
        persistActiveStagedAttachmentsInMemory()
    }

    public func removeAttachment(id: UUID) {
        stagedAttachments.removeAll { $0.id == id }
        persistActiveStagedAttachmentsInMemory()
    }

    public func appendCapturedText(_ text: String) {
        guard !isLocked else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            draftText = trimmed
        } else {
            draftText += "\n\(trimmed)"
        }
    }

    /// Pre-fills an unsent draft strictly in memory for a specific session target
    /// (PA-395 Ask Agent from Code Reader / File Browser). Never auto-sends and
    /// immediately wiped on App Lock, logout, server switch, or delete.
    public func prefillDraftInMemory(
        _ text: String,
        profileID: UUID,
        targetID: String
    ) {
        guard !isLocked, AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
        if activeSessionKey == key {
            appendCapturedText(trimmed)
            return
        }
        let existing = promptQueueStore.draft(for: key)
        let merged = existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? trimmed
            : "\(existing)\n\(trimmed)"
        promptQueueStore.saveDraft(merged, for: key)
    }

    /// Pre-fills unsent composer attachments strictly in memory for a specific session
    /// target (e.g., Move to New Window in PA-437). Never auto-sends, never touches
    /// disk, and is immediately wiped on App Lock, logout, server switch, or delete.
    public func prefillStagedAttachmentsInMemory(
        _ attachments: [NativeChatComposerAttachment],
        profileID: UUID,
        targetID: String
    ) {
        guard preservesStagedAttachmentsInMemory,
              !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else { return }
        guard !attachments.isEmpty else { return }
        let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
        if activeSessionKey == key {
            for attachment in attachments {
                guard !stagedAttachments.contains(where: { $0.id == attachment.id }) else { continue }
                addAttachment(attachment)
            }
            return
        }
        var merged = promptQueueStore.stagedAttachments(for: key)
        for attachment in attachments where !merged.contains(where: { $0.id == attachment.id }) {
            merged.append(attachment)
        }
        promptQueueStore.saveStagedAttachments(merged, for: key)
    }

    /// Pre-fills already-uploaded attachment IDs strictly in memory for a specific session
    /// target (e.g., Move to New Window in PA-437 / PA-439 after a failed post-resume send).
    /// Opt-in via `preservesStagedAttachmentsInMemory`; never auto-sends, never touches disk,
    /// and is immediately wiped on App Lock, logout, server switch, or delete.
    public func prefillUploadedAttachmentIDsInMemory(
        _ ids: [String],
        profileID: UUID,
        targetID: String
    ) {
        guard preservesStagedAttachmentsInMemory,
              !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else { return }
        let cleaned = ids
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        let key = NativePromptSessionKey(profileID: profileID, targetID: targetID)
        if activeSessionKey == key {
            var merged = pendingUploadedAttachmentIDs
            for id in cleaned where !merged.contains(id) {
                merged.append(id)
            }
            pendingUploadedAttachmentIDs = merged
            persistActiveUploadedAttachmentIDsInMemory()
            return
        }
        var merged = promptQueueStore.uploadedAttachmentIDs(for: key)
        for id in cleaned where !merged.contains(id) {
            merged.append(id)
        }
        promptQueueStore.saveUploadedAttachmentIDs(merged, for: key)
    }

    private func recordSentPromptHistory(_ text: String, isHumanSend: Bool = true) {
        guard !isLocked else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if isHumanSend {
            autocompleteImpressionTracker?.recordSend(sentText: trimmed)
        }
        sentPromptHistory.removeAll { $0 == trimmed }
        sentPromptHistory.insert(trimmed, at: 0)
        if sentPromptHistory.count > NativePromptHistoryScope.maxEntries {
            sentPromptHistory.removeLast(sentPromptHistory.count - NativePromptHistoryScope.maxEntries)
        }
        guard isHumanSend else { return }
        recordHumanPromptInAutocompleteHistory(trimmed)
    }

    public func setLocalCommandNotice(_ message: String) {
        guard !isLocked else { return }
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        errorMessage = trimmed
    }

    public func clearErrorMessage() {
        errorMessage = nil
    }

    // MARK: - Send Message / Prompt (Including Finished-Chat Resume & Double-Send Guard)

    public func sendDraft(profile: ServerProfile?) async {
        await sendDraftInternal(profile: profile, launchPrompt: nil)
    }

    private func sendDraftInternal(
        profile: ServerProfile?,
        launchPrompt: (profileID: UUID, targetID: String, text: String, attachmentIDs: [String])?
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile,
              let target else {
            return
        }
        // Double-send guard for resumed sessions or concurrent sends.
        if launchPrompt == nil && (isSending || isResumingSession) {
            return
        }
        let rawText = launchPrompt?.text ?? draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let appliedNoteContext: NativeNotePromptContext? = (launchPrompt == nil && activeNotePromptContext?.hasAnyActiveChip == true)
            ? activeNotePromptContext
            : nil
        let text = appliedNoteContext != nil
            ? NativeNotePromptContextFormatter.appendNoteContext(to: rawText, context: appliedNoteContext)
            : rawText
        let didApplyNoteContext = (appliedNoteContext != nil && text != rawText)
        let attachmentsToSend = launchPrompt == nil ? stagedAttachments : []
        let preUploadedIDs: [String] = {
            if let launch = launchPrompt {
                return launch.attachmentIDs
            }
            return pendingUploadedAttachmentIDs
        }()
        guard !rawText.isEmpty || !attachmentsToSend.isEmpty || !preUploadedIDs.isEmpty else { return }

        // If this is an ended coding session or saved conversation, verify resume eligibility
        // BEFORE uploading attachments so boot-resuming or unresumable chats fail fast cleanly.
        let needsResume: Bool
        switch target {
        case .codingSession where !sessionIsLive:
            needsResume = true
        case .conversation:
            needsResume = true
        default:
            needsResume = false
        }

        var resumeDescriptorToUse: NativeChatResumeDescriptor?
        if needsResume {
            guard supportsInPlaceResume else {
                return
            }
            switch resumeState {
            case .bootResuming(let reason):
                errorMessage = reason ?? "Session is resuming after a server restart — please wait."
                return
            case .loadingMetadata:
                errorMessage = "Loading session details — please wait a moment."
                return
            case .cannotResume(let reason):
                errorMessage = reason
                return
            case .canResume(let descriptor):
                guard resumeFlightGuard.tryBegin() else { return }
                resumeDescriptorToUse = descriptor
                isResumingSession = true
            case .live:
                break
            }
        }

        let capturedGen = stateGeneration
        let sessionKey = activeSessionKey
        isSending = true
        if launchPrompt == nil {
            errorMessage = nil
        }

        func finishResumeGuardOnFailure() {
            if resumeDescriptorToUse != nil {
                resumeFlightGuard.finish()
                if stateGeneration == capturedGen {
                    isResumingSession = false
                }
            }
        }

        // Upload staged attachments first via `POST [/h/<hostId>]/api/attachments`.
        var uploadedIDs: [String] = preUploadedIDs
        for attachment in attachmentsToSend {
            do {
                let attID = try await service.uploadAttachment(
                    profile: profile,
                    hostID: target.hostID,
                    fileName: attachment.fileName,
                    mimeType: attachment.mimeType,
                    data: attachment.data
                )
                guard !isLocked, stateGeneration == capturedGen else {
                    finishResumeGuardOnFailure()
                    return
                }
                uploadedIDs.append(attID)
            } catch let err as NativeChatError where err == .unauthorized {
                finishResumeGuardOnFailure()
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
                return
            } catch {
                finishResumeGuardOnFailure()
                guard !isLocked, stateGeneration == capturedGen else { return }
                isSending = false
                errorMessage = "Attachment upload failed: \(error.localizedDescription)"
                return
            }
        }

        // Continue finished coding session or past conversation via `POST [/h/<hostId>]/api/sessions`.
        if let descriptor = resumeDescriptorToUse {
            let oldTargetID = target.id
            let modelState = effectiveResumeModelState
            let payload = NativeChatResumePolicy.buildRequestPayload(
                descriptor: descriptor,
                model: modelState.resumeModelForRequest,
                effort: modelState.resumeEffortForRequest
            )
            do {
                let created = try await service.resumeSession(
                    profile: profile,
                    hostID: descriptor.hostID,
                    payload: payload
                )
                guard !isLocked, stateGeneration == capturedGen else {
                    resumeFlightGuard.finish()
                    return
                }
                recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                clearPendingLaunchPromptIfMatching(launchPrompt)
                clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)

                let resolvedTitle = created.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? (descriptor.title ?? descriptor.agentDisplayName)
                    : created.title
                let resolvedAgentName = created.agentDisplayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? descriptor.agentDisplayName
                    : created.agentDisplayName
                let resolvedCwd = created.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? descriptor.cwd
                    : created.cwd
                let newTarget = FastPathTargetSelection.codingSession(
                    sessionID: created.id,
                    hostID: descriptor.hostID,
                    title: resolvedTitle,
                    agentDisplayName: resolvedAgentName,
                    cwd: resolvedCwd,
                    isLive: true,
                    skipPermissionsEnabled: created.skipPermissionsEnabled
                )
                // Hand off to the new live tab BEFORE clearing `isResumingSession` so there
                // is zero eviction-protection gap between Phase 1 (resume) and Phase 2
                // (first-prompt delivery on the new live tab) (PA-440).
                if let onSessionResumed {
                    onSessionResumed(oldTargetID, newTarget, text, uploadedIDs)
                    resumeFlightGuard.finish()
                    if stateGeneration == capturedGen {
                        isResumingSession = false
                        isSending = false
                    }
                } else {
                    queueInitialPromptForLaunch(
                        text,
                        profileID: profile.id,
                        targetID: newTarget.id,
                        attachmentIDs: uploadedIDs
                    )
                    resumeFlightGuard.finish()
                    isResumingSession = false
                    isSending = false
                    await open(target: newTarget, profile: profile)
                }
            } catch let err as NativeChatError where err == .unauthorized {
                resumeFlightGuard.finish()
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } catch {
                resumeFlightGuard.finish()
                guard !isLocked, stateGeneration == capturedGen else { return }
                isResumingSession = false
                isSending = false
                restoreFailedDraftInMemory(
                    text: rawText,
                    attachments: attachmentsToSend,
                    uploadedAttachmentIDs: preUploadedIDs,
                    sessionKey: sessionKey,
                    generation: capturedGen
                )
                clearPendingLaunchPromptIfMatching(launchPrompt)
                errorMessage = error.localizedDescription
            }
            return
        }

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            if isStreaming || !pendingApprovals.isEmpty {
                // Steering / queueing on a busy or approval-parked Pocket Agent chat (PA-122).
                do {
                    let snapshot = try await service.queuePlannerMessageWithSnapshot(
                        profile: profile,
                        chatID: chatID,
                        hostID: hostID,
                        content: text,
                        attachmentIDs: uploadedIDs
                    )
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                    clearPendingLaunchPromptIfMatching(launchPrompt)
                    clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                    if let sessionKey {
                        promptQueueStore.applyPlannerQueueSnapshot(snapshot, for: sessionKey)
                        syncPublishedQueueFromStore()
                    } else {
                        queuedPromptCount = max(1, snapshot.count)
                    }
                    isSending = false
                } catch let err as NativeChatError where err == .unauthorized {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    clearAll()
                    requiresWebLogin = true
                    onUnauthorized?()
                } catch {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    isSending = false
                    restoreFailedDraftInMemory(
                        text: text,
                        attachments: attachmentsToSend,
                        uploadedAttachmentIDs: preUploadedIDs,
                        sessionKey: sessionKey,
                        generation: capturedGen
                    )
                    clearPendingLaunchPromptIfMatching(launchPrompt)
                    errorMessage = error.localizedDescription
                }
                return
            }

            isStreaming = true
            activePlannerPostStreams += 1
            activeTurnTask?.cancel()
            activeTurnTask = Task { @MainActor [weak self] in
                guard let self else { return }
                var didConfirmDelivery = false
                defer {
                    if self.stateGeneration == capturedGen {
                        self.activePlannerPostStreams = max(0, self.activePlannerPostStreams - 1)
                        self.isSending = false
                    }
                }
                do {
                    let (stream, continuation) = AsyncStream<NativeChatEvent>.makeStream()
                    let consumer = Task<Bool, Never> { @MainActor [weak self] in
                        var receivedAny = false
                        for await event in stream {
                            guard let self, !self.isLocked, self.stateGeneration == capturedGen else { break }
                            if !receivedAny {
                                receivedAny = true
                                self.recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                                self.clearPendingLaunchPromptIfMatching(launchPrompt)
                                self.clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                                self.isSending = false
                            }
                            self.applyEvent(event, source: .activeTurn)
                        }
                        return receivedAny
                    }
                    do {
                        try await self.service.sendPlannerMessage(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            content: text,
                            attachmentIDs: uploadedIDs,
                            onEvent: { event in
                                continuation.yield(event)
                            }
                        )
                        continuation.finish()
                        didConfirmDelivery = await consumer.value
                    } catch {
                        continuation.finish()
                        didConfirmDelivery = await consumer.value
                        throw error
                    }
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                    if !didConfirmDelivery {
                        didConfirmDelivery = true
                        self.recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                        self.clearPendingLaunchPromptIfMatching(launchPrompt)
                        self.clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                    }
                    self.finishAnyOpenStreamingMessage()
                    if self.pendingApprovals.isEmpty {
                        self.isStreaming = false
                    }
                } catch let err as NativeChatError where err == .unauthorized {
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                    self.clearAll()
                    self.requiresWebLogin = true
                    self.onUnauthorized?()
                } catch let err as NativeChatError where Self.isBusyError(err) {
                    // Race: another surface started a turn right before our POST. Fall back to `/queue`.
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                    if let snapshot = try? await self.service.queuePlannerMessageWithSnapshot(
                        profile: profile,
                        chatID: chatID,
                        hostID: hostID,
                        content: text,
                        attachmentIDs: uploadedIDs
                    ) {
                        guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                        self.recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                        self.clearPendingLaunchPromptIfMatching(launchPrompt)
                        self.clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                        if let sessionKey = self.activeSessionKey {
                            self.promptQueueStore.applyPlannerQueueSnapshot(snapshot, for: sessionKey)
                            self.syncPublishedQueueFromStore()
                        } else {
                            self.queuedPromptCount = max(1, snapshot.count)
                        }
                    } else {
                        guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                        self.restoreFailedDraftInMemory(
                            text: rawText,
                            attachments: attachmentsToSend,
                            uploadedAttachmentIDs: preUploadedIDs,
                            sessionKey: sessionKey,
                            generation: capturedGen
                        )
                        self.clearPendingLaunchPromptIfMatching(launchPrompt)
                        self.errorMessage = err.errorDescription
                    }
                } catch {
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                    if !didConfirmDelivery {
                        self.restoreFailedDraftInMemory(
                            text: rawText,
                            attachments: attachmentsToSend,
                            uploadedAttachmentIDs: preUploadedIDs,
                            sessionKey: sessionKey,
                            generation: capturedGen
                        )
                        self.clearPendingLaunchPromptIfMatching(launchPrompt)
                    }
                    self.finishAnyOpenStreamingMessage()
                    self.isStreaming = false
                    self.errorMessage = error.localizedDescription
                }
            }

        case .codingSession:
            guard let socket = structuredSocket else {
                isSending = false
                restoreFailedDraftInMemory(
                    text: rawText,
                    attachments: attachmentsToSend,
                    uploadedAttachmentIDs: preUploadedIDs,
                    sessionKey: sessionKey,
                    generation: capturedGen
                )
                clearPendingLaunchPromptIfMatching(launchPrompt)
                if errorMessage == nil {
                    errorMessage = "Session stream is not connected. Open Full View to continue."
                }
                return
            }
            // When the coding session is actively mid-turn and the draft is text-only,
            // queue it as an editable/reorderable follow-up that delivers via WS `prompt` ->
            // `PromptQueueService` when the current turn finishes.
            if isStreaming && uploadedIDs.isEmpty,
               let sessionKey {
                do {
                    _ = try promptQueueStore.enqueueSessionLocalFollowUp(text, for: sessionKey)
                    recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                    clearPendingLaunchPromptIfMatching(launchPrompt)
                    clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                    syncPublishedQueueFromStore()
                    isSending = false
                    return
                } catch {
                    // Fall through to direct WS submit if local follow-up cap reached.
                }
            }
            do {
                lastSubmittedCodingPromptText = text
                try await socket.sendPrompt(text: text, attachmentIDs: uploadedIDs)
                guard !isLocked, stateGeneration == capturedGen else { return }
                recordSentPromptHistory(rawText, isHumanSend: launchPrompt == nil)
                clearPendingLaunchPromptIfMatching(launchPrompt)
                clearComposerAfterSuccessfulSend(sessionKey: sessionKey, sentText: rawText, didApplyNoteContext: didApplyNoteContext)
                isStreaming = true
                isSending = false
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                lastSubmittedCodingPromptText = nil
                isSending = false
                restoreFailedDraftInMemory(
                    text: rawText,
                    attachments: attachmentsToSend,
                    uploadedAttachmentIDs: preUploadedIDs,
                    sessionKey: sessionKey,
                    generation: capturedGen
                )
                clearPendingLaunchPromptIfMatching(launchPrompt)
                errorMessage = error.localizedDescription
            }

        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            isSending = false
            restoreFailedDraftInMemory(
                text: text,
                attachments: attachmentsToSend,
                uploadedAttachmentIDs: preUploadedIDs,
                sessionKey: sessionKey,
                generation: capturedGen
            )
            clearPendingLaunchPromptIfMatching(launchPrompt)
            errorMessage = "Cannot send messages in this view."
        }
    }

    // MARK: - Prompt Queue Management Actions (PA-397)

    public func dismissRecoveredDraftBanner() {
        draftRecoveredBanner = false
    }

    public func discardCurrentDraft() {
        if let key = activeSessionKey {
            promptQueueStore.clearDraft(for: key)
            if preservesStagedAttachmentsInMemory {
                promptQueueStore.clearUploadedAttachmentIDs(for: key)
            }
        }
        setDraftTextWithoutPersisting("")
        draftRecoveredBanner = false
        pendingUploadedAttachmentIDs = []
    }

    public func canMoveQueuedPrompt(
        itemID: String,
        direction: NativePromptQueueMoveDirection
    ) -> Bool {
        guard !isLocked, let key = activeSessionKey else { return false }
        return promptQueueStore.canMove(itemID: itemID, direction: direction, for: key)
    }

    /// Returns a user-facing rejection reason if `newText` is a Full-Web-only, terminal-only,
    /// or local slash command that cannot be queued on the active chat target, or `nil` when
    /// it can be queued safely (PA-440).
    public func queuedPromptEditRejectionReason(for newText: String) -> String? {
        guard !isLocked, let target else { return nil }
        switch target {
        case .plannerChat:
            return NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(
                text: newText,
                isBusy: isStreaming
            )
        case .codingSession, .conversation:
            return NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text: newText,
                agentID: effectiveAgentID,
                sessionAlive: sessionIsLive,
                bootResuming: isBootResuming,
                artifactsSupported: artifactsSupported,
                hasArtifacts: artifactsTotalCount > 0,
                effectiveCommands: effectiveSlashCommandsResolution.commands
            )
        case .notesVault, .docWorkspace, .terminalSession:
            return nil
        }
    }

    @discardableResult
    public func editQueuedPrompt(
        itemID: String,
        newText: String,
        profile: ServerProfile?
    ) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked),
              let profile,
              let target,
              let key = activeSessionKey else {
            return false
        }
        if validatesSlashCommandsOnQueuedEdit,
           let rejectionReason = queuedPromptEditRejectionReason(for: newText) {
            errorMessage = rejectionReason
            return false
        }
        let capturedGen = stateGeneration
        errorMessage = nil
        isMutatingQueue = true
        defer { syncPublishedQueueFromStore() }

        do {
            switch target {
            case .plannerChat(let chatID, let hostID, _, _, _):
                try await promptQueueStore.editQueuedPrompt(
                    itemID: itemID,
                    newText: newText,
                    for: key,
                    cancelServerPrompt: { [service] promptID in
                        try await service.cancelPlannerQueuedPrompt(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            promptID: promptID
                        )
                    },
                    enqueueServerPrompt: { [service] text in
                        try await service.queuePlannerMessageWithSnapshot(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            content: text,
                            attachmentIDs: []
                        )
                    }
                )
            case .codingSession(let sessionID, let hostID, _, _, _, _, _):
                let editingSessionServerItem = promptQueueStore
                    .queuedPrompts(for: key)
                    .first(where: { $0.id == itemID })
                    .map {
                        if case .sessionServer = $0.origin { return true }
                        return false
                    } ?? false
                let capturedSocket = structuredSocket
                if editingSessionServerItem && capturedSocket == nil {
                    errorMessage = NativeChatError.networkError("Session stream is not connected.").errorDescription
                    return false
                }
                if editingSessionServerItem {
                    inFlightSessionServerEditSocket = capturedSocket
                }
                defer {
                    if editingSessionServerItem {
                        inFlightSessionServerEditSocket = nil
                        if let socketToClose = deferredCloseAfterLockRestoreSocket {
                            deferredCloseAfterLockRestoreSocket = nil
                            socketToClose.close()
                        }
                    }
                }
                try await promptQueueStore.editQueuedPrompt(
                    itemID: itemID,
                    newText: newText,
                    for: key,
                    cancelServerPrompt: { [service, weak self] promptID in
                        if let socket = self?.structuredSocket ?? capturedSocket {
                            try await socket.sendQueuedPromptAction(promptID: promptID, action: "cancel")
                        } else {
                            try await service.cancelSessionQueuedPrompt(
                                profile: profile,
                                sessionID: sessionID,
                                hostID: hostID,
                                promptID: promptID
                            )
                        }
                    },
                    enqueueServerPrompt: { [weak self] text in
                        if let self, !self.isLocked, self.stateGeneration == capturedGen {
                            guard let socket = self.structuredSocket else {
                                throw NativeChatError.networkError("Session stream is not connected.")
                            }
                            self.lastSubmittedCodingPromptText = text
                            try await socket.sendPrompt(text: text, attachmentIDs: [])
                            return []
                        }
                        // App-Lock best-effort server-side restore: send over the captured
                        // socket without writing any prompt text into local store properties;
                        // the `defer` above closes the socket immediately afterward.
                        guard let restoreSocket = capturedSocket else {
                            throw NativeChatError.networkError("Session stream is not connected.")
                        }
                        try await restoreSocket.sendPrompt(text: text, attachmentIDs: [])
                        return []
                    }
                )
            case .conversation, .notesVault, .docWorkspace, .terminalSession:
                return false
            }
            guard !isLocked, stateGeneration == capturedGen else { return false }
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            let recovered = promptQueueStore.draft(for: key)
            if !recovered.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, recovered != draftText {
                setDraftTextWithoutPersisting(recovered)
                draftRecoveredBanner = true
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func moveQueuedPrompt(
        itemID: String,
        direction: NativePromptQueueMoveDirection,
        profile: ServerProfile?
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked),
              let profile,
              let target,
              let key = activeSessionKey else {
            return
        }
        let capturedGen = stateGeneration
        errorMessage = nil
        isMutatingQueue = true
        defer { syncPublishedQueueFromStore() }

        do {
            switch target {
            case .plannerChat(let chatID, let hostID, _, _, _):
                try await promptQueueStore.moveQueuedPrompt(
                    itemID: itemID,
                    direction: direction,
                    for: key,
                    cancelServerPrompt: { [service] promptID in
                        try await service.cancelPlannerQueuedPrompt(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            promptID: promptID
                        )
                    },
                    enqueueServerPrompt: { [service] text in
                        try await service.queuePlannerMessageWithSnapshot(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            content: text,
                            attachmentIDs: []
                        )
                    }
                )
            case .codingSession:
                try await promptQueueStore.moveQueuedPrompt(
                    itemID: itemID,
                    direction: direction,
                    for: key
                )
            case .conversation, .notesVault, .docWorkspace, .terminalSession:
                break
            }
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return }
            let recovered = promptQueueStore.draft(for: key)
            if !recovered.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, recovered != draftText {
                setDraftTextWithoutPersisting(recovered)
                draftRecoveredBanner = true
            }
            errorMessage = error.localizedDescription
        }
    }

    public func cancelQueuedPrompt(
        itemID: String,
        profile: ServerProfile?
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked),
              let profile,
              let target,
              let key = activeSessionKey else {
            return
        }
        let capturedGen = stateGeneration
        errorMessage = nil
        isMutatingQueue = true
        defer { syncPublishedQueueFromStore() }

        do {
            switch target {
            case .plannerChat(let chatID, let hostID, _, _, _):
                try await promptQueueStore.cancelQueuedPrompt(
                    itemID: itemID,
                    for: key,
                    cancelServerPrompt: { [service] promptID in
                        try await service.cancelPlannerQueuedPrompt(
                            profile: profile,
                            chatID: chatID,
                            hostID: hostID,
                            promptID: promptID
                        )
                    }
                )
            case .codingSession(let sessionID, let hostID, _, _, _, _, _):
                try await promptQueueStore.cancelQueuedPrompt(
                    itemID: itemID,
                    for: key,
                    cancelServerPrompt: { [service, weak self] promptID in
                        if let socket = self?.structuredSocket {
                            try await socket.sendQueuedPromptAction(promptID: promptID, action: "cancel")
                        } else {
                            try await service.cancelSessionQueuedPrompt(
                                profile: profile,
                                sessionID: sessionID,
                                hostID: hostID,
                                promptID: promptID
                            )
                        }
                    }
                )
            case .conversation, .notesVault, .docWorkspace, .terminalSession:
                break
            }
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return }
            errorMessage = error.localizedDescription
        }
    }

    public func forceQueuedPrompt(itemID: String) async {
        guard !isLocked,
              AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked),
              let socket = structuredSocket,
              let key = activeSessionKey else {
            return
        }
        let items = promptQueueStore.queuedPrompts(for: key)
        guard let item = items.first(where: { $0.id == itemID }), item.canForceSend else { return }
        do {
            try await socket.sendQueuedPromptAction(promptID: itemID, action: "force")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func flushNextLocalFollowUpIfReady() {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              attachedStructuredConnectionID == activeConnectionID,
              !isStreaming,
              !isFlushingLocalFollowUp,
              pendingApprovals.isEmpty,
              sessionIsLive,
              let socket = structuredSocket,
              let key = activeSessionKey,
              case .codingSession = target else {
            return
        }
        guard let popped = promptQueueStore.takeNextLocalFollowUpWithIndex(for: key) else { return }
        let capturedStoreGen = stateGeneration
        let capturedQueueGen = promptQueueStore.stateGeneration
        isFlushingLocalFollowUp = true
        isStreaming = true
        lastSubmittedCodingPromptText = popped.item.text
        syncPublishedQueueFromStore()

        Task { @MainActor [weak self] in
            defer {
                if let self, self.stateGeneration == capturedStoreGen {
                    self.isFlushingLocalFollowUp = false
                }
            }
            do {
                try await socket.sendPrompt(text: popped.item.text, attachmentIDs: [])
            } catch {
                guard let self else { return }
                // Put the prompt back at its original position unless a security wipe
                // (App Lock, logout, server switch, or server delete) occurred.
                if !self.isLocked && self.promptQueueStore.stateGeneration == capturedQueueGen {
                    self.promptQueueStore.restoreLocalFollowUp(
                        popped.item,
                        at: popped.originalIndex,
                        for: key
                    )
                }
                guard !self.isLocked, self.stateGeneration == capturedStoreGen else { return }
                self.isStreaming = false
                if self.lastSubmittedCodingPromptText == popped.item.text {
                    self.lastSubmittedCodingPromptText = nil
                }
                self.errorMessage = error.localizedDescription
                self.syncPublishedQueueFromStore()
            }
        }
    }

    public func interrupt(profile: ServerProfile?) async {
        guard !isLocked, let profile, let target else { return }
        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            do {
                try await service.interruptPlannerChat(profile: profile, chatID: chatID, hostID: hostID)
                isStreaming = false
                finishAnyOpenStreamingMessage()
            } catch {
                errorMessage = error.localizedDescription
            }
        case .codingSession:
            try? await structuredSocket?.sendInterrupt()
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            break
        }
    }

    // MARK: - Header & Status Strip Actions (PA-431)

    /// Refreshes strictly memory-only session/chat metadata, shared browser scope,
    /// artifacts counts, subagents, doc workspaces, and Gemini Live status.
    public func refreshHeaderMetadata(profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              let currentTarget = target else {
            return
        }
        let capturedGen = stateGeneration
        await performHeaderMetadataRefresh(profile: profile, target: currentTarget, generation: capturedGen)
    }

    private func scheduleHeaderMetadataRefresh(
        profile: ServerProfile,
        target currentTarget: FastPathTargetSelection,
        generation: UInt64
    ) {
        metadataRefreshTask?.cancel()
        metadataRefreshTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performHeaderMetadataRefresh(
                profile: profile,
                target: currentTarget,
                generation: generation
            )
        }
    }

    private func performHeaderMetadataRefresh(
        profile: ServerProfile,
        target currentTarget: FastPathTargetSelection,
        generation: UInt64
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              stateGeneration == generation else {
            return
        }
        let svc = self.service
        switch currentTarget {
        case .codingSession(let sessionID, let hostID, _, _, let targetCwd, _, _):
            async let detailTask = try? svc.fetchSessionDetail(profile: profile, sessionID: sessionID, hostID: hostID)
            async let browserTask = try? svc.fetchSharedBrowserScope(profile: profile, hostID: hostID, sessionID: sessionID, plannerChatID: nil)
            async let artifactsTask = try? svc.fetchSessionArtifactsSummary(profile: profile, sessionID: sessionID, hostID: hostID)
            async let agentsTask = try? svc.fetchAgentsCatalog(profile: profile, hostID: hostID)

            let detail = (await detailTask) ?? nil
            let browser = (await browserTask) ?? nil
            let artifactsSummary = await artifactsTask
            let agents = await agentsTask
            guard !Task.isCancelled, !isLocked, stateGeneration == generation else { return }

            hasLoadedSessionOrConvMetadata = true
            if let detail {
                sessionMetadata = detail.mergingGitMetadata(from: sessionMetadata)
                if activeModeID == nil, let mode = detail.agentMode, !mode.isEmpty {
                    activeModeID = mode
                }
                if activeModelID == nil, let model = detail.model, !model.isEmpty {
                    activeModelID = model
                }
                if rateLimit == nil, let limit = detail.rateLimit {
                    rateLimit = limit
                }
                sessionIsLive = detail.isLive
            }
            if let agents, !agents.isEmpty {
                agentsCatalog = agents
            }
            sharedBrowser = browser
            if let artifactsSummary {
                artifactsSupported = artifactsSummary.supported
                artifactsTotalCount = artifactsSummary.totalCount
                primaryArtifactCount = artifactsSummary.primaryCount
            }

            // PA-439 / PA-231: fetch cached slash commands while live session has not yet
            // emitted `commands_available` or when viewing a finished session.
            if (!commandsLive || !sessionIsLive),
               let agentID = detail?.agent ?? sessionMetadata?.agent,
               !agentID.isEmpty {
                let cwd = (detail?.cwd.isEmpty == false ? detail?.cwd : nil)
                    ?? (transcriptCwd?.isEmpty == false ? transcriptCwd : nil)
                    ?? targetCwd
                if let cached = try? await svc.fetchAgentCommands(
                    profile: profile,
                    agentID: agentID,
                    cwd: cwd,
                    hostID: hostID
                ) {
                    guard !Task.isCancelled, !isLocked, stateGeneration == generation else { return }
                    cachedAgentCommands = cached
                }
            }

        case .plannerChat(let chatID, let hostID, _, _, _):
            async let detailTask = try? svc.fetchPlannerChatDetail(profile: profile, chatID: chatID, hostID: hostID)
            async let modelsTask = try? svc.fetchPlannerModelsCatalog(profile: profile, hostID: hostID)
            async let browserTask = try? svc.fetchSharedBrowserScope(profile: profile, hostID: hostID, sessionID: nil, plannerChatID: chatID)
            async let artifactsTask = try? svc.fetchPlannerArtifactsCount(profile: profile, chatID: chatID, hostID: hostID)
            async let subagentsTask = try? svc.fetchPlannerSubagents(profile: profile, chatID: chatID, hostID: hostID)
            async let docWorkspacesTask = try? svc.fetchDocWorkspaces(profile: profile, hostID: hostID)

            let detail = (await detailTask) ?? nil
            let plannerModels = await modelsTask
            let browser = (await browserTask) ?? nil
            let artifactsCount = await artifactsTask
            let subagents = await subagentsTask
            let workspaces = await docWorkspacesTask
            guard !Task.isCancelled, !isLocked, stateGeneration == generation else { return }

            hasLoadedSessionOrConvMetadata = true
            if let plannerModels, !plannerModels.isEmpty {
                availableModels = plannerModels
            }
            if let detail {
                plannerMetadata = detail
                if let model = detail.lastModelId, !model.isEmpty {
                    activeModelID = model
                }
                activeEffort = detail.lastEffort
                thinkingEnabled = detail.thinkingEnabled
            }
            sharedBrowser = browser
            if let artifactsCount {
                artifactsTotalCount = artifactsCount
                primaryArtifactCount = artifactsCount
            }
            if let subagents {
                plannerSubagentTasks = subagents
            }
            if let workspaces {
                docWorkspaces = workspaces
            }

            let workspaceID = detail?.workspaceId ?? plannerMetadata?.workspaceId
            let docWorkspaceID = detail?.docWorkspaceId ?? plannerMetadata?.docWorkspaceId
            async let geminiTask = try? svc.fetchGeminiLiveStatus(profile: profile, hostID: hostID, workspaceID: workspaceID)
            async let filesTask: (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int)? = {
                guard let docWorkspaceID, !docWorkspaceID.isEmpty else { return nil }
                return try? await svc.fetchDocWorkspaceFileCount(profile: profile, workspaceID: docWorkspaceID, hostID: hostID)
            }()

            let gemini = await geminiTask
            let filesInfo = await filesTask
            guard !Task.isCancelled, !isLocked, stateGeneration == generation else { return }

            if let gemini {
                geminiLiveStatus = gemini
            }
            if let filesInfo {
                attachedDocWorkspaceFileCount = filesInfo.fileCount
                if let updatedWs = filesInfo.workspace {
                    if let idx = docWorkspaces.firstIndex(where: { $0.id == updatedWs.id }) {
                        docWorkspaces[idx] = updatedWs
                    } else {
                        docWorkspaces.append(updatedWs)
                    }
                }
            } else if docWorkspaceID == nil {
                attachedDocWorkspaceFileCount = 0
            }

        case .conversation(_, let hostID, _, _, let targetCwd):
            let cwd = conversationMetadata?.cwd ?? transcriptCwd ?? targetCwd
            async let agentsTask = try? svc.fetchAgentsCatalog(profile: profile, hostID: hostID)
            async let commandsTask = try? svc.fetchAgentCommands(
                profile: profile,
                agentID: "claude",
                cwd: cwd,
                hostID: hostID
            )
            let agents = await agentsTask
            let cached = await commandsTask
            guard !Task.isCancelled, !isLocked, stateGeneration == generation else { return }
            hasLoadedSessionOrConvMetadata = true
            if let agents, !agents.isEmpty {
                agentsCatalog = agents
            }
            if let cached {
                cachedAgentCommands = cached
            }

        case .notesVault, .docWorkspace, .terminalSession:
            break
        }
    }

    // MARK: - Model, Effort, Thinking & Local Slash Command Actions (PA-439)

    /// Switches model on a live coding session (WS `model`), stopped resumable session/conversation
    /// (in-memory override applied on resume), or Pocket Agent chat (`PATCH /api/planner/chats/:id`).
    public func setModel(_ modelValue: String, profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let target else {
            return
        }
        let trimmed = modelValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let capturedGen = stateGeneration

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            guard let effectiveProfile = profile ?? activeProfile else { return }
            let previousModel = activeModelID
            activeModelID = trimmed
            do {
                let updated = try await service.updatePlannerChatSettings(
                    profile: effectiveProfile,
                    chatID: chatID,
                    hostID: hostID,
                    patch: NativePlannerChatSettingsPatch(modelID: trimmed)
                )
                guard !isLocked, stateGeneration == capturedGen else { return }
                if let updated {
                    plannerMetadata = updated
                    activeModelID = updated.lastModelId ?? trimmed
                    activeEffort = updated.lastEffort
                    thinkingEnabled = updated.thinkingEnabled
                }
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                activeModelID = previousModel
                errorMessage = error.localizedDescription
            }

        case .codingSession:
            if sessionIsLive, let socket = structuredSocket {
                let previousModel = activeModelID
                activeModelID = trimmed
                do {
                    try await socket.sendModel(trimmed)
                } catch {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    activeModelID = previousModel
                    errorMessage = error.localizedDescription
                }
            } else if canResumeInComposer {
                resumeModelOverride = trimmed
            }

        case .conversation:
            if canResumeInComposer {
                resumeModelOverride = trimmed
            }

        case .notesVault, .docWorkspace, .terminalSession:
            break
        }
    }

    /// Switches effort level (`nil` = Default) on a live coding session (WS `effort`),
    /// stopped resumable session/conversation (applied on resume), or Pocket Agent chat (`PATCH`).
    public func setEffort(_ effort: String?, profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let target else {
            return
        }
        let cleanEffort: String? = effort.flatMap { raw in
            let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }
        let capturedGen = stateGeneration

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            guard let effectiveProfile = profile ?? activeProfile else { return }
            let previousEffort = activeEffort
            let previousThinking = thinkingEnabled
            let enableThinking: Bool? = (cleanEffort != nil && cleanEffort?.lowercased() != "off") ? true : nil
            activeEffort = cleanEffort
            if let enableThinking { thinkingEnabled = enableThinking }
            let patch = NativePlannerChatSettingsPatch(
                effort: cleanEffort.map { .value($0) } ?? .null,
                thinking: enableThinking
            )
            do {
                let updated = try await service.updatePlannerChatSettings(
                    profile: effectiveProfile,
                    chatID: chatID,
                    hostID: hostID,
                    patch: patch
                )
                guard !isLocked, stateGeneration == capturedGen else { return }
                if let updated {
                    plannerMetadata = updated
                    activeEffort = updated.lastEffort
                    thinkingEnabled = updated.thinkingEnabled
                }
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                activeEffort = previousEffort
                thinkingEnabled = previousThinking
                errorMessage = error.localizedDescription
            }

        case .codingSession:
            if sessionIsLive, let socket = structuredSocket {
                let previousEffort = activeEffort
                activeEffort = cleanEffort
                do {
                    try await socket.sendEffort(cleanEffort)
                } catch {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    activeEffort = previousEffort
                    errorMessage = error.localizedDescription
                }
            } else if canResumeInComposer {
                resumeEffortOverride = cleanEffort.map { .value($0) } ?? .null
            }

        case .conversation:
            if canResumeInComposer {
                resumeEffortOverride = cleanEffort.map { .value($0) } ?? .null
            }

        case .notesVault, .docWorkspace, .terminalSession:
            break
        }
    }

    /// Toggles reasoning/thinking on or off where supported (matches `AgentPane.tsx` & `PlannerChatPane.tsx`).
    public func toggleThinking(profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let target else {
            return
        }
        let capturedGen = stateGeneration

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            guard let effectiveProfile = profile ?? activeProfile else { return }
            let nextThinking = !effectiveThinkingEnabled
            let previousThinking = thinkingEnabled
            thinkingEnabled = nextThinking
            do {
                let updated = try await service.updatePlannerChatSettings(
                    profile: effectiveProfile,
                    chatID: chatID,
                    hostID: hostID,
                    patch: NativePlannerChatSettingsPatch(thinking: nextThinking)
                )
                guard !isLocked, stateGeneration == capturedGen else { return }
                if let updated {
                    plannerMetadata = updated
                    thinkingEnabled = updated.thinkingEnabled
                    activeEffort = updated.lastEffort
                }
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                thinkingEnabled = previousThinking
                errorMessage = error.localizedDescription
            }

        case .codingSession, .conversation:
            guard supportsEffortControl else { return }
            let nextEffort: String? = (effectiveEffort?.lowercased() == "off") ? nil : "off"
            await setEffort(nextEffort, profile: profile)

        case .notesVault, .docWorkspace, .terminalSession:
            break
        }
    }

    /// Dispatches a server-side local slash command over WS `local_command` without
    /// queueing or sending a `user_prompt` to the model.
    @discardableResult
    public func sendLocalCommand(name: String, args: String) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              case .codingSession = target,
              sessionIsLive,
              let socket = structuredSocket else {
            return false
        }
        let capturedGen = stateGeneration
        do {
            try await socket.sendLocalCommand(name: name, args: args)
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if let key = activeSessionKey {
                promptQueueStore.clearDraft(for: key)
            }
            setDraftTextWithoutPersisting("")
            draftRecoveredBanner = false
            return true
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func executePlannerClear(profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let effectiveProfile = profile ?? activeProfile,
              case .plannerChat(let chatID, let hostID, _, _, _) = target else {
            return false
        }
        let capturedGen = stateGeneration
        do {
            try await service.clearPlannerChatHistory(
                profile: effectiveProfile,
                chatID: chatID,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if let key = activeSessionKey {
                promptQueueStore.clearDraft(for: key)
            }
            setDraftTextWithoutPersisting("")
            draftRecoveredBanner = false
            timeline = [.notice(id: "reset_\(UUID().uuidString)", level: "info", text: "Conversation cleared.")]
            promptHasImageIDs.removeAll()
            promptImagesByTimelineID.removeAll()
            compactionDetailsByID.removeAll()
            commandOutputIDs.removeAll()
            pageDeltasByID.removeAll()
            turnChangedFilesByFooterID.removeAll()
            toolMutationsByToolID.removeAll()
            undoingTurnID = nil
            pendingUndoConflict = nil
            undoErrorByTurnID.removeAll()
            undoFlightGuard.finish()
            resetMentionFilesState(clearFiles: true)
            seenEventKeys.removeAll()
            latestTurnSuggestions = []
            promptSuggestion = nil
            streamTick &+= 1
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func executePlannerCompact(focus: String?, profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let effectiveProfile = profile ?? activeProfile,
              case .plannerChat(let chatID, let hostID, _, _, _) = target else {
            return false
        }
        let capturedGen = stateGeneration
        if let key = activeSessionKey {
            promptQueueStore.clearDraft(for: key)
        }
        setDraftTextWithoutPersisting("")
        draftRecoveredBanner = false
        timeline.append(.notice(id: "compact_\(UUID().uuidString)", level: "info", text: "Summarizing the conversation…"))
        streamTick &+= 1

        do {
            let result = try await service.compactPlannerChat(
                profile: effectiveProfile,
                chatID: chatID,
                hostID: hostID,
                focus: focus
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if let currentTarget = target,
               let refreshed = try? await service.fetchHistory(profile: effectiveProfile, target: currentTarget) {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                applyRefetchedPlannerHistory(refreshed)
            }
            if !result.compacted {
                timeline.append(.notice(id: "compact_warn_\(UUID().uuidString)", level: "warn", text: result.message))
                streamTick &+= 1
            }
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func executePlannerMcp(profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let effectiveProfile = profile ?? activeProfile,
              case .plannerChat(_, let hostID, _, _, _) = target else {
            return false
        }
        let capturedGen = stateGeneration
        do {
            let summary = try await service.fetchMcpRegistriesSummary(
                profile: effectiveProfile,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if let key = activeSessionKey {
                promptQueueStore.clearDraft(for: key)
            }
            setDraftTextWithoutPersisting("")
            draftRecoveredBanner = false
            let outID = "mcp_\(UUID().uuidString)"
            commandOutputIDs.insert(outID)
            timeline.append(.notice(id: outID, level: "info", text: summary))
            streamTick &+= 1
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Submits an explicit human answer to a pending `AskUserQuestion` permission request
    /// over the live structured WebSocket (`type: "permission"` with `answer`).
    /// Never auto-answers and strictly requires `explicitUserAction == true` and unlocked state.
    @discardableResult
    public func submitQuestionAnswer(
        approvalID: String,
        answer: NativeChatQuestionAnswer,
        explicitUserAction: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard explicitUserAction else { return false }
        guard !isLocked, AppLockPolicy.allowsFastPathApprovalDecision(isLocked: isLocked) else {
            return false
        }
        guard case .codingSession = target,
              let socket = structuredSocket,
              pendingApprovals.contains(where: { $0.id == approvalID }),
              !inFlightApprovalIDs.contains(approvalID) else {
            return false
        }
        let capturedGen = stateGeneration
        inFlightApprovalIDs.insert(approvalID)
        defer { inFlightApprovalIDs.remove(approvalID) }

        do {
            try await socket.sendPermission(
                requestID: approvalID,
                choice: .allowOnce,
                message: nil,
                answer: answer
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            pendingApprovals.removeAll { $0.id == approvalID }
            onApprovalHaptic?(.success)
            return true
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Declines a pending `AskUserQuestion` prompt with an optional human-provided reason.
    @discardableResult
    public func declineQuestion(
        approvalID: String,
        reason: String?,
        explicitUserAction: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard explicitUserAction else { return false }
        guard !isLocked, AppLockPolicy.allowsFastPathApprovalDecision(isLocked: isLocked) else {
            return false
        }
        guard case .codingSession = target,
              let socket = structuredSocket,
              pendingApprovals.contains(where: { $0.id == approvalID }),
              !inFlightApprovalIDs.contains(approvalID) else {
            return false
        }
        let capturedGen = stateGeneration
        inFlightApprovalIDs.insert(approvalID)
        defer { inFlightApprovalIDs.remove(approvalID) }

        do {
            try await socket.sendPermission(
                requestID: approvalID,
                choice: .deny,
                message: reason,
                answer: nil
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            pendingApprovals.removeAll { $0.id == approvalID }
            onApprovalHaptic?(.warning)
            return true
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Explicit human-triggered operating mode switch over the live structured WS connection.
    public func setAgentMode(_ modeID: String, profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              connectionBadgeState == .connected,
              sessionIsLive,
              let socket = structuredSocket else {
            return
        }
        let trimmed = modeID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let previousMode = activeModeID
        activeModeID = trimmed
        do {
            try await socket.sendMode(trimmed)
        } catch {
            activeModeID = previousMode
            errorMessage = error.localizedDescription
        }
    }

    /// Builds the per-turn changed-files summary for one finished turn group (PA-441 Part 1).
    /// Returns `nil` when tracking is disabled, the turn is still streaming/unfinished, or
    /// the turn changed no files (so turns without changes render identically to before).
    public func changedFilesSummary(
        for group: NativeChatTurnGroup,
        isTurnFinished: Bool
    ) -> NativeTurnChangedFilesSummary? {
        guard tracksTurnChangedFiles, isTurnFinished, !isLocked else { return nil }

        var footerRecord: NativeTurnChangedFileRecord?
        var tools: [NativeChatToolCallItem] = []
        for item in group.bodyItems {
            switch item {
            case .toolCall(let tool):
                tools.append(tool)
            case .turnFooter(let footerID, _):
                if let rec = turnChangedFilesByFooterID[footerID] {
                    footerRecord = rec
                }
            default:
                break
            }
        }

        // Never surface a changed-files box while any tool call in the turn is still running.
        if tools.contains(where: { $0.status == .running }) {
            return nil
        }

        var roots: [String] = []
        if let metaCwd = sessionMetadata?.cwd, !metaCwd.isEmpty {
            roots.append(metaCwd)
        }
        if let convCwd = conversationMetadata?.cwd, !convCwd.isEmpty, !roots.contains(convCwd) {
            roots.append(convCwd)
        }
        if let tCwd = transcriptCwd, !tCwd.isEmpty, !roots.contains(tCwd) {
            roots.append(tCwd)
        }
        if let targetCwd = cwdFromTarget(target), !targetCwd.isEmpty, !roots.contains(targetCwd) {
            roots.append(targetCwd)
        }

        return NativeTurnChangedFilesExtractor.buildTurnSummary(
            docFiles: footerRecord?.docFiles ?? [],
            turnID: footerRecord?.turnID,
            undone: footerRecord?.undone ?? false,
            tools: tools,
            toolMutationsByToolID: toolMutationsByToolID,
            rootPaths: roots
        )
    }

    /// Flattened list of server-reported changed files across all finished turns in the
    /// active Pocket Agent chat (used by the Inspector Changes tab when inspecting a Pocket Agent chat).
    public var allPlannerChangedFiles: [NativeTurnChangedFileEntry] {
        guard tracksTurnChangedFiles, !isLocked, target?.isPlannerChat == true else { return [] }
        var seen: Set<String> = []
        var result: [NativeTurnChangedFileEntry] = []
        for item in timeline {
            guard case .turnFooter(let footerID, _) = item,
                  let record = turnChangedFilesByFooterID[footerID],
                  !record.undone else {
                continue
            }
            for f in record.docFiles where !seen.contains(f.id) {
                seen.insert(f.id)
                result.append(NativeTurnChangedFileEntry(
                    id: f.id,
                    relPath: f.relPath,
                    summary: f.summary.isEmpty ? nil : f.summary,
                    workspaceID: f.workspaceId,
                    versionID: f.versionId,
                    tombstone: f.tombstone,
                    action: f.action,
                    isFromDocWorkspace: true
                ))
            }
        }
        return result
    }

    /// Executes `POST [/h/<hostId>]/api/planner/chats/:id/turns/:turnId/undo` for a
    /// Pocket Agent turn after explicit human confirmation (PA-441 Part 1).
    ///
    /// Enforces a synchronous single-flight guard so rapid double-clicks can only ever
    /// dispatch one undo request. Surfaces server conflict dialogs (`skippedConflicts`)
    /// and exact server failure reasons without marking the turn undone on failure.
    @discardableResult
    public func undoPlannerTurn(
        turnID: String,
        confirm: Bool = false,
        profile: ServerProfile?
    ) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .plannerChat(let chatID, let hostID, _, _, _) = target,
              !isStreaming else {
            return false
        }

        let trimmedTurn = turnID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTurn.isEmpty else { return false }
        guard undoFlightGuard.tryBegin(turnID: trimmedTurn) else { return false }

        let capturedGen = stateGeneration
        undoingTurnID = trimmedTurn
        undoErrorByTurnID.removeValue(forKey: trimmedTurn)
        if confirm {
            pendingUndoConflict = nil
        }

        defer {
            if stateGeneration == capturedGen {
                undoFlightGuard.finish()
                undoingTurnID = nil
            }
        }

        do {
            let response = try await service.undoPlannerTurn(
                profile: profile,
                chatID: chatID,
                hostID: hostID,
                turnID: trimmedTurn,
                confirm: confirm
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }

            if !response.ok && !response.skippedConflicts.isEmpty && !confirm {
                pendingUndoConflict = NativePendingTurnUndoConflict(
                    turnID: trimmedTurn,
                    conflicts: response.skippedConflicts
                )
                return false
            }

            guard response.ok else {
                let reason = response.skippedConflicts.first?.reason
                    ?? "Server could not undo this turn."
                undoErrorByTurnID[trimmedTurn] = reason
                errorMessage = reason
                return false
            }

            pendingUndoConflict = nil
            undoErrorByTurnID.removeValue(forKey: trimmedTurn)
            markTurnUndone(turnID: trimmedTurn)
            if let currentTarget = target {
                scheduleHeaderMetadataRefresh(
                    profile: activeProfile ?? profile,
                    target: currentTarget,
                    generation: stateGeneration
                )
            }
            return true
        } catch let err as NativeChatError {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if err == .unauthorized {
                requiresWebLogin = true
                onUnauthorized?()
            }
            let message = err.errorDescription ?? "Could not undo turn."
            undoErrorByTurnID[trimmedTurn] = message
            errorMessage = message
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            let message = error.localizedDescription.isEmpty
                ? "Could not undo turn."
                : error.localizedDescription
            undoErrorByTurnID[trimmedTurn] = message
            errorMessage = message
            return false
        }
    }

    /// Lazily loads workspace files for `@` composer mentions using the existing
    /// session/workspace/doc-workspace file listing endpoint (PA-441 Part 2).
    /// Strictly memory-only; wiped on App Lock, logout, server switch, or target change.
    public func ensureMentionFilesLoaded(profile: ServerProfile?, forceRefresh: Bool = false) {
        guard supportsFileMentions,
              !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              let currentTarget = target else {
            return
        }
        if !forceRefresh && (hasLoadedMentionFiles || isLoadingMentionFiles) {
            return
        }
        mentionFilesRequestToken &+= 1
        let requestToken = mentionFilesRequestToken
        mentionFilesTask?.cancel()
        let capturedGen = stateGeneration
        let resolvedCwd = sessionMetadata?.cwd
            ?? conversationMetadata?.cwd
            ?? transcriptCwd
            ?? cwdFromTarget(currentTarget)
        let resolvedDocWSID = plannerMetadata?.docWorkspaceId
        isLoadingMentionFiles = true

        mentionFilesTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.stateGeneration == capturedGen && self.mentionFilesRequestToken == requestToken {
                    self.isLoadingMentionFiles = false
                    self.mentionFilesTask = nil
                }
            }
            do {
                let files = try await self.service.fetchMentionableWorkspaceFiles(
                    profile: profile,
                    target: currentTarget,
                    cwd: resolvedCwd,
                    docWorkspaceID: resolvedDocWSID
                )
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == capturedGen,
                      self.mentionFilesRequestToken == requestToken else {
                    return
                }
                self.mentionableWorkspaceFiles = files
                self.hasLoadedMentionFiles = true
            } catch let err as NativeChatError {
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == capturedGen,
                      self.mentionFilesRequestToken == requestToken else {
                    return
                }
                if err == .unauthorized {
                    self.requiresWebLogin = true
                    self.onUnauthorized?()
                }
                // Keep `hasLoadedMentionFiles == false` so subsequent `@` mention entry can retry.
            } catch {
                // Keep `hasLoadedMentionFiles == false` so subsequent `@` mention entry can retry.
            }
        }
    }

    public func invalidateMentionFilesCache() {
        resetMentionFilesState(clearFiles: false)
    }

    private func resetMentionFilesState(clearFiles: Bool) {
        mentionFilesRequestToken &+= 1
        mentionFilesTask?.cancel()
        mentionFilesTask = nil
        if clearFiles {
            mentionableWorkspaceFiles = []
        }
        isLoadingMentionFiles = false
        hasLoadedMentionFiles = false
    }

    public func dismissPendingUndoConflict() {
        pendingUndoConflict = nil
    }

    public func clearUndoError(for turnID: String) {
        undoErrorByTurnID.removeValue(forKey: turnID)
    }

    private func cwdFromTarget(_ selection: FastPathTargetSelection?) -> String? {
        guard let selection else { return nil }
        switch selection {
        case .codingSession(_, _, _, _, let cwd, _, _),
             .terminalSession(_, _, _, _, let cwd, _, _, _),
             .conversation(_, _, _, _, let cwd):
            return cwd
        case .plannerChat, .notesVault, .docWorkspace:
            return nil
        }
    }

    private func markTurnUndone(turnID: String) {
        var updated = turnChangedFilesByFooterID
        var changed = false
        for (footerID, var record) in updated where record.turnID == turnID {
            record.undone = true
            updated[footerID] = record
            changed = true
        }
        if changed {
            turnChangedFilesByFooterID = updated
            streamTick &+= 1
        }
    }

    /// Explicit human-confirmed stop of the active coding session (`DELETE /api/sessions/:id`).
    @discardableResult
    public func stopActiveCodingSession(profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .codingSession(let sessionID, let hostID, _, _, _, _, _) = target,
              !isStoppingSession else {
            return false
        }
        let capturedGen = stateGeneration
        isStoppingSession = true
        defer {
            if stateGeneration == capturedGen {
                isStoppingSession = false
            }
        }
        do {
            try await service.stopSession(profile: profile, sessionID: sessionID, hostID: hostID)
            guard !isLocked, stateGeneration == capturedGen else { return false }
            sessionIsLive = false
            isStreaming = false
            isStreamClosedForSessionEnd = true
            cancelPendingReconnect()
            finishAnyOpenStreamingMessage()
            if let existing = sessionMetadata {
                sessionMetadata = NativeChatSessionMetadata(
                    id: existing.id,
                    title: existing.title,
                    agent: existing.agent,
                    agentDisplayName: existing.agentDisplayName,
                    cwd: existing.cwd,
                    workspaceLabel: existing.workspaceLabel,
                    status: "killed",
                    backend: existing.backend,
                    transport: existing.transport,
                    agentSessionId: existing.agentSessionId,
                    durable: existing.durable,
                    skipPermissionsEnabled: existing.skipPermissionsEnabled,
                    providerDisclosure: existing.providerDisclosure,
                    approvalDisclosure: existing.approvalDisclosure,
                    backgroundCommands: [],
                    fleetMcpAttached: existing.fleetMcpAttached,
                    notesMcpAttached: existing.notesMcpAttached,
                    browserMcpAttached: existing.browserMcpAttached,
                    desktopMcpAttached: existing.desktopMcpAttached,
                    holderProcessId: existing.holderProcessId,
                    holderMode: existing.holderMode,
                    holderDirectReason: existing.holderDirectReason,
                    busy: false,
                    rateLimit: existing.rateLimit,
                    agentMode: existing.agentMode,
                    additionalDirectories: existing.additionalDirectories,
                    model: existing.model,
                    resuming: false,
                    resumingReason: nil,
                    gitBranch: existing.gitBranch,
                    gitStatus: existing.gitStatus,
                    gitCommit: existing.gitCommit,
                    worktreeName: existing.worktreeName
                )
            }
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Schedules automatic continuation after a provider rate limit resets.
    @discardableResult
    public func scheduleContinueAfterLimit(profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .codingSession(let sessionID, let hostID, _, _, _, _, _) = target,
              !isSchedulingRateLimitContinue else {
            return false
        }
        let capturedGen = stateGeneration
        isSchedulingRateLimitContinue = true
        defer {
            if stateGeneration == capturedGen {
                isSchedulingRateLimitContinue = false
            }
        }
        do {
            try await service.scheduleContinueAfterLimit(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Refreshes available document workspaces for the Pocket Agent header picker.
    public func refreshDocWorkspaces(profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .plannerChat(_, let hostID, _, _, _) = target else {
            return
        }
        let capturedGen = stateGeneration
        if let list = try? await service.fetchDocWorkspaces(profile: profile, hostID: hostID) {
            guard !isLocked, stateGeneration == capturedGen else { return }
            docWorkspaces = list
        }
    }

    /// Attaches, switches, or detaches (`docWorkspaceID == nil`) a document workspace on the active Pocket Agent chat.
    @discardableResult
    public func attachDocWorkspace(_ docWorkspaceID: String?, profile: ServerProfile?) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .plannerChat(let chatID, let hostID, _, _, _) = target,
              !isUpdatingDocWorkspace else {
            return false
        }
        let capturedGen = stateGeneration
        isUpdatingDocWorkspace = true
        defer {
            if stateGeneration == capturedGen {
                isUpdatingDocWorkspace = false
            }
        }
        do {
            let updated = try await service.updatePlannerChatDocWorkspace(
                profile: profile,
                chatID: chatID,
                hostID: hostID,
                docWorkspaceID: docWorkspaceID
            )
            guard !isLocked, stateGeneration == capturedGen else { return false }
            if let updated {
                plannerMetadata = updated
            }
            mentionableWorkspaceFiles = []
            invalidateMentionFilesCache()
            if let wsID = docWorkspaceID, !wsID.isEmpty {
                if let filesInfo = try? await service.fetchDocWorkspaceFileCount(
                    profile: profile,
                    workspaceID: wsID,
                    hostID: hostID
                ) {
                    guard !isLocked, stateGeneration == capturedGen else { return true }
                    attachedDocWorkspaceFileCount = filesInfo.fileCount
                    if let ws = filesInfo.workspace {
                        if let idx = docWorkspaces.firstIndex(where: { $0.id == ws.id }) {
                            docWorkspaces[idx] = ws
                        } else {
                            docWorkspaces.append(ws)
                        }
                    }
                }
            } else {
                attachedDocWorkspaceFileCount = 0
            }
            return true
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// Creates a new document workspace folder on the host and attaches it to the active Pocket Agent chat.
    @discardableResult
    public func createAndAttachDocWorkspace(
        path: String,
        createPath: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .plannerChat(_, let hostID, _, _, _) = target,
              !isUpdatingDocWorkspace else {
            return false
        }
        let capturedGen = stateGeneration
        isUpdatingDocWorkspace = true
        do {
            let created = try await service.createDocWorkspace(
                profile: profile,
                hostID: hostID,
                path: path,
                createPath: createPath
            )
            guard !isLocked, stateGeneration == capturedGen else {
                isUpdatingDocWorkspace = false
                return false
            }
            if !docWorkspaces.contains(where: { $0.id == created.id }) {
                docWorkspaces.append(created)
            }
            isUpdatingDocWorkspace = false
            return await attachDocWorkspace(created.id, profile: profile)
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            isUpdatingDocWorkspace = false
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func browseHostDirectory(
        path: String?,
        profile: ServerProfile?
    ) async throws -> NativeBrowseDirectoryResponse {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile else {
            throw NativeChatError.appLocked
        }
        return try await service.browseHostDirectory(
            profile: profile,
            hostID: target?.hostID,
            path: path
        )
    }

    /// Cancels a pending Pocket Agent `check_back_in` wake timer (mirrors `PlannerChatPane.tsx`).
    public func cancelPlannerWakeTimer(profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile = profile ?? activeProfile,
              case .plannerChat(let chatID, let hostID, _, _, _) = target,
              !isCancellingWakeTimer else {
            return
        }
        let capturedGen = stateGeneration
        isCancellingWakeTimer = true
        defer {
            if stateGeneration == capturedGen {
                isCancellingWakeTimer = false
            }
        }
        do {
            try await service.interruptPlannerChat(profile: profile, chatID: chatID, hostID: hostID)
            guard !isLocked, stateGeneration == capturedGen else { return }
            if let refreshed = (try? await service.fetchPlannerChatDetail(profile: profile, chatID: chatID, hostID: hostID)) ?? nil {
                guard !isLocked, stateGeneration == capturedGen else { return }
                plannerMetadata = refreshed
            } else if let existing = plannerMetadata {
                plannerMetadata = NativeChatPlannerMetadata(
                    id: existing.id,
                    workspaceId: existing.workspaceId,
                    workspaceName: existing.workspaceName,
                    title: existing.title,
                    lastModelId: existing.lastModelId,
                    skipToolApprovalsEnabled: existing.skipToolApprovalsEnabled,
                    parentChatId: existing.parentChatId,
                    docWorkspaceId: existing.docWorkspaceId,
                    docWorkspaceName: existing.docWorkspaceName,
                    docWorkspaceAutoApproveEdits: existing.docWorkspaceAutoApproveEdits,
                    pendingWakeTimer: nil,
                    pendingSubagentsCount: existing.pendingSubagentsCount,
                    busy: existing.busy
                )
            }
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return }
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Inline Approval Card Resolution (NEVER Auto-Approves)

    /// Resolves an inline pending approval strictly on explicit human button press.
    /// Never auto-approves, never uses timers, and strictly refuses while locked.
    @discardableResult
    public func resolveApproval(
        approvalID: String,
        choice: NativeChatApprovalChoice,
        explicitUserAction: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard explicitUserAction else { return false }
        guard !isLocked, AppLockPolicy.allowsFastPathApprovalDecision(isLocked: isLocked) else {
            return false
        }
        guard let profile, let target else { return false }
        guard let approval = pendingApprovals.first(where: { $0.id == approvalID }) else {
            return false
        }
        if approval.hasQuestions {
            onRequiresFullView?(target.fullWebHashRoute)
            return false
        }
        // If the command/tool input was truncated beyond what can be displayed inline,
        // strictly refuse Allow / Always / Allow for Agent / Allow Globally so a hidden
        // command tail can never be approved unseen. Deny remains allowed immediately.
        if choice != .deny && !approval.allowsInlineApproval {
            onRequiresFullView?(target.fullWebHashRoute)
            return false
        }
        guard !inFlightApprovalIDs.contains(approvalID) else { return false }

        let capturedGen = stateGeneration
        inFlightApprovalIDs.insert(approvalID)
        defer { inFlightApprovalIDs.remove(approvalID) }

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            isStreaming = true
            activePlannerPostStreams += 1
            defer {
                if stateGeneration == capturedGen {
                    activePlannerPostStreams = max(0, activePlannerPostStreams - 1)
                }
            }
            do {
                let (stream, continuation) = AsyncStream<NativeChatEvent>.makeStream()
                let consumer = Task { @MainActor [weak self] in
                    for await event in stream {
                        guard let self, !self.isLocked, self.stateGeneration == capturedGen else { break }
                        self.applyEvent(event, source: .activeTurn)
                    }
                }
                do {
                    try await service.resolvePlannerApproval(
                        profile: profile,
                        chatID: chatID,
                        hostID: hostID,
                        approvalID: approvalID,
                        choice: choice,
                        onEvent: { event in
                            continuation.yield(event)
                        }
                    )
                    continuation.finish()
                    await consumer.value
                } catch {
                    continuation.finish()
                    await consumer.value
                    throw error
                }
                guard !isLocked, stateGeneration == capturedGen else { return false }
                pendingApprovals.removeAll { $0.id == approvalID }
                finishAnyOpenStreamingMessage()
                if pendingApprovals.isEmpty {
                    isStreaming = false
                }
                onApprovalHaptic?(choice == .deny ? .warning : .success)
                return true
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
                return false
            } catch let err as NativeChatError where Self.isRequiresInApp(err) || Self.isBusyError(err) {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                isStreaming = false
                onRequiresFullView?(target.fullWebHashRoute)
                return false
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                isStreaming = false
                errorMessage = error.localizedDescription
                return false
            }

        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            do {
                try await service.resolveSessionPermission(
                    profile: profile,
                    sessionID: sessionID,
                    hostID: hostID,
                    requestID: approvalID,
                    choice: choice
                )
                guard !isLocked, stateGeneration == capturedGen else { return false }
                pendingApprovals.removeAll { $0.id == approvalID }
                onApprovalHaptic?(choice == .deny ? .warning : .success)
                return true
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
                return false
            } catch let err as NativeChatError where Self.isRequiresInApp(err) || Self.isBusyError(err) {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                onRequiresFullView?(target.fullWebHashRoute)
                return false
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                errorMessage = error.localizedDescription
                return false
            }

        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return false
        }
    }

    // MARK: - Event Folding & Streaming Delta Merging (Unit-Tested Directly)

    /// Folds one normalized `NativeChatEvent` into `timeline` and `pendingApprovals`,
    /// deduplicating observer vs active POST streams and merging `text_delta` / `thinking_delta`
    /// cleanly without token doubling.
    public func applyEvent(_ event: NativeChatEvent, source: NativeChatStreamSource) {
        guard !isLocked else { return }

        // Prevent duplicate streaming tokens when both `POST .../messages` (activeTurn)
        // and `GET .../events` (observer) are open simultaneously.
        if source == .observer && event.isStreamingDelta && activePlannerPostStreams > 0 {
            return
        }

        if let dedupeKey = event.deduplicationKey {
            if seenEventKeys.contains(dedupeKey) {
                return
            }
            seenEventKeys.insert(dedupeKey)
        }

        let isReplayOrHistory = (source == .history || source == .structuredReplay)

        switch event {
        case .sessionStarted(let agentSessionID, let model, let cwd, _):
            if let agentSessionID, !agentSessionID.isEmpty {
                transcriptAgentSessionID = agentSessionID
            }
            if let cwd, !cwd.isEmpty {
                transcriptCwd = cwd
            }
            if let model, !model.isEmpty {
                let currentMatchesWire = activeModelID != nil && (
                    activeModelID == model
                        || availableModels.contains(where: { $0.value == activeModelID && $0.resolvedModel == model })
                )
                if !currentMatchesWire {
                    activeModelID = model
                }
            }

        case .userPrompt(let id, let text, let attachmentNames, let hasImage, let image):
            finishAnyOpenStreamingMessage()
            rateLimit = nil
            latestTurnSuggestions = []
            promptSuggestion = nil
            if hasImage {
                promptHasImageIDs.insert("msg:\(id)")
            }
            if let image {
                promptImagesByTimelineID["msg:\(id)"] = image
            }
            timeline.append(.message(
                id: id,
                role: .user,
                text: text,
                attachmentNames: attachmentNames,
                isStreaming: false,
                isInterim: false
            ))
            if !isReplayOrHistory {
                isStreaming = true
            }
            streamTick &+= 1

        case .textDelta(let id, let delta):
            guard !delta.isEmpty else { return }
            isStreaming = true
            if let idx = timeline.lastIndex(where: {
                if case .message(let msgID, .assistant, _, _, let streaming, _) = $0 {
                    return msgID == id || (streaming && (id == "stream" || msgID == "stream"))
                }
                return false
            }), case .message(let existingID, .assistant, let existingText, let att, _, let interim) = timeline[idx] {
                let resolvedID = (existingID == "stream" && id != "stream") ? id : existingID
                timeline[idx] = .message(
                    id: resolvedID,
                    role: .assistant,
                    text: existingText + delta,
                    attachmentNames: att,
                    isStreaming: true,
                    isInterim: interim
                )
            } else {
                timeline.append(.message(
                    id: id,
                    role: .assistant,
                    text: delta,
                    attachmentNames: [],
                    isStreaming: true,
                    isInterim: false
                ))
            }
            streamTick &+= 1

        case .text(let id, let fullText, let interim):
            // Replace any in-progress streaming bubble matching this id (or trailing streaming bubble)
            // with the canonical finalized text block rather than duplicating it.
            if let idx = timeline.lastIndex(where: {
                if case .message(let msgID, .assistant, _, _, let streaming, _) = $0 {
                    return msgID == id || streaming
                }
                return false
            }) {
                timeline[idx] = .message(
                    id: id,
                    role: .assistant,
                    text: fullText,
                    attachmentNames: [],
                    isStreaming: false,
                    isInterim: interim
                )
            } else {
                timeline.append(.message(
                    id: id,
                    role: .assistant,
                    text: fullText,
                    attachmentNames: [],
                    isStreaming: false,
                    isInterim: interim
                ))
            }
            streamTick &+= 1

        case .thinkingDelta(let id, let delta):
            guard !delta.isEmpty else { return }
            isStreaming = true
            if let idx = timeline.lastIndex(where: {
                if case .thinking(let tID, _, let streaming) = $0 {
                    return tID == id || streaming
                }
                return false
            }), case .thinking(let existingID, let existingText, _) = timeline[idx] {
                timeline[idx] = .thinking(id: existingID, text: existingText + delta, isStreaming: true)
            } else {
                timeline.append(.thinking(id: id, text: delta, isStreaming: true))
            }
            streamTick &+= 1

        case .thinking(let id, let fullText):
            if let idx = timeline.lastIndex(where: {
                if case .thinking(let tID, _, let streaming) = $0 {
                    return tID == id || streaming
                }
                return false
            }) {
                timeline[idx] = .thinking(id: id, text: fullText, isStreaming: false)
            } else if !fullText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                timeline.append(.thinking(id: id, text: fullText, isStreaming: false))
            }
            streamTick &+= 1

        case .toolUse(let id, let name, let summary, let filePath, let inputPreview, let fileMutations):
            finishAnyOpenStreamingMessage()
            if let filePath, !filePath.isEmpty, !touchedFiles.contains(filePath) {
                touchedFiles.append(filePath)
            }
            if tracksTurnChangedFiles && !fileMutations.isEmpty {
                toolMutationsByToolID[id] = fileMutations
            }
            timeline.append(.toolCall(NativeChatToolCallItem(
                id: id,
                name: name,
                summary: summary,
                filePath: filePath,
                status: source == .history ? .ok : .running,
                inputPreview: inputPreview
            )))
            streamTick &+= 1

        case .toolResult(_, let toolUseID, let content, let truncated, let isError, let image):
            if let idx = timeline.lastIndex(where: {
                if case .toolCall(let tool) = $0 { return tool.id == toolUseID }
                return false
            }), case .toolCall(var tool) = timeline[idx] {
                tool.status = isError ? .error : .ok
                tool.outputPreview = content
                tool.truncated = truncated
                if let image {
                    tool.resultImage = image
                }
                timeline[idx] = .toolCall(tool)
            }
            streamTick &+= 1

        case .permissionRequest(let req):
            finishAnyOpenStreamingMessage()
            if !pendingApprovals.contains(where: { $0.id == req.id }) {
                pendingApprovals.append(req)
                if !isReplayOrHistory {
                    onApprovalHaptic?(.warning)
                }
            }
            streamTick &+= 1

        case .permissionResolved(let id, let decision, _):
            pendingApprovals.removeAll { $0.id == id }
            if decision == "deny" {
                // Mark the most recent running tool call as denied if applicable.
                if let idx = timeline.lastIndex(where: {
                    if case .toolCall(let tool) = $0 { return tool.status == .running }
                    return false
                }), case .toolCall(var tool) = timeline[idx] {
                    tool.status = .denied
                    timeline[idx] = .toolCall(tool)
                }
            }
            streamTick &+= 1

        case .turnComplete(let isError, let durationMs, let inputTokens, let outputTokens, let costUsd, _, let turnID, let suggestions, let changedFiles, let undone):
            finishAnyOpenStreamingMessage()
            if !isReplayOrHistory {
                isStreaming = false
            }
            if let turnID, !turnID.isEmpty {
                latestTurnID = turnID
            }
            if !suggestions.isEmpty {
                latestTurnSuggestions = suggestions
            }
            let stats = NativeChatTurnStats(
                durationMs: durationMs,
                inputTokens: inputTokens,
                outputTokens: outputTokens,
                costUsd: costUsd,
                isError: isError
            )
            let hasTrackedDocFiles = tracksTurnChangedFiles && !changedFiles.isEmpty
            if stats.compactLabel != nil || isError || hasTrackedDocFiles {
                let footerID = UUID().uuidString
                if hasTrackedDocFiles {
                    turnChangedFilesByFooterID[footerID] = NativeTurnChangedFileRecord(
                        turnID: turnID,
                        docFiles: changedFiles,
                        undone: undone
                    )
                }
                timeline.append(.turnFooter(id: footerID, stats: stats))
            }
            if !isReplayOrHistory {
                if hasTrackedDocFiles || !toolMutationsByToolID.isEmpty {
                    // Refresh workspace file list lazily on the next `@` after files change.
                    hasLoadedMentionFiles = false
                }
                onApprovalHaptic?(isError ? .error : .success)
                if !isError {
                    flushNextLocalFollowUpIfReady()
                }
                if let profile = activeProfile, let currentTarget = target {
                    scheduleHeaderMetadataRefresh(
                        profile: profile,
                        target: currentTarget,
                        generation: stateGeneration
                    )
                }
                refreshTranscriptVocabularyIfIdle()
                recomputeInlineCompletion(scheduleModel: false)
            }
            streamTick &+= 1

        case .turnSuggestions(let turnID, let suggestions):
            if latestTurnID == nil || turnID.isEmpty || latestTurnID == turnID {
                latestTurnSuggestions = suggestions
                streamTick &+= 1
            }

        case .promptSuggestion(let suggestion):
            let trimmed = suggestion.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                promptSuggestion = trimmed
                autocompleteSuggestionDismissed = false
                recomputeInlineCompletion(scheduleModel: false)
                streamTick &+= 1
            }

        case .notice(let level, let text):
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            timeline.append(.notice(id: UUID().uuidString, level: level, text: text))
            streamTick &+= 1

        case .commandOutput(let id, let text):
            commandOutputIDs.insert(id)
            timeline.append(.notice(id: id, level: "info", text: text))
            streamTick &+= 1

        case .contextCompaction(let id, let summary, let before, let after, let reason):
            let detail = NativeChatCompactionDetail(
                summary: summary,
                tokensBefore: before,
                tokensAfter: after,
                reason: reason
            )
            compactionDetailsByID[id] = detail
            timeline.append(.notice(
                id: id,
                level: "info",
                text: detail.headlineText
            ))
            streamTick &+= 1

        case .browserHelpRequest(let id, let browserID, let reason):
            let request = NativeChatBrowserHelpRequest(
                id: id,
                browserID: browserID,
                reason: reason,
                resolvedOutcome: nil
            )
            if !pendingBrowserHelps.contains(where: { $0.id == id }) {
                pendingBrowserHelps.append(request)
            }
            if let existingIdx = timeline.firstIndex(where: {
                if case .browserHelp(let existing) = $0 { return existing.id == id }
                return false
            }) {
                timeline[existingIdx] = .browserHelp(request)
            } else {
                timeline.append(.browserHelp(request))
            }
            if !isReplayOrHistory {
                onApprovalHaptic?(.warning)
            }
            streamTick &+= 1

        case .browserHelpResolved(let id, let outcome):
            pendingBrowserHelps.removeAll { $0.id == id }
            for idx in timeline.indices {
                if case .browserHelp(var existing) = timeline[idx], existing.id == id {
                    existing.resolvedOutcome = outcome
                    timeline[idx] = .browserHelp(existing)
                }
            }
            streamTick &+= 1

        case .promptQueue(let prompts):
            if let key = activeSessionKey {
                promptQueueStore.applyPlannerQueueSnapshot(prompts, for: key)
                syncPublishedQueueFromStore()
            } else {
                queuedPromptCount = prompts.count
            }

        case .commandsAvailable(let commands):
            // REPLACE semantics, not a merge (`packages/protocol/src/agent-events.ts`).
            liveSlashCommands = commands
            commandsLive = true
            if isStreaming {
                autocompleteVocabularyDirtyWhileStreaming = true
            } else {
                rebuildCompletionVocabulary()
                recomputeInlineCompletion(scheduleModel: false)
            }

        case .modelsAvailable(let models):
            availableModels = models

        case .modelChanged(let model):
            activeModelID = model

        case .effortChanged(let effort):
            activeEffort = effort

        case .modesAvailable(let modes):
            availableModes = modes

        case .modeChanged(let mode):
            activeModeID = mode

        case .contextUsage(let usedTokens, let contextWindow):
            contextUsage = NativeContextUsage(usedTokens: usedTokens, contextWindow: contextWindow)

        case .rateLimit(let limit):
            rateLimit = limit

        case .conversationReset(let newConversationID):
            if !newConversationID.isEmpty {
                transcriptAgentSessionID = newConversationID
            }
            timeline = [
                .notice(
                    id: "reset_\(newConversationID)",
                    level: "info",
                    text: "Conversation cleared."
                )
            ]
            promptHasImageIDs.removeAll()
            promptImagesByTimelineID.removeAll()
            compactionDetailsByID.removeAll()
            commandOutputIDs.removeAll()
            pageDeltasByID.removeAll()
            turnChangedFilesByFooterID.removeAll()
            toolMutationsByToolID.removeAll()
            undoingTurnID = nil
            pendingUndoConflict = nil
            undoErrorByTurnID.removeAll()
            undoFlightGuard.finish()
            resetMentionFilesState(clearFiles: true)
            pendingApprovals = []
            seenEventKeys = []
            touchedFiles = []
            latestTurnSuggestions = []
            promptSuggestion = nil
            contextUsage = nil
            streamTick &+= 1

        case .pageDelta(let item):
            guard capturesPageDeltaEvents else { return }
            pageDeltasByID[item.id] = item
            timeline.append(.notice(
                id: item.id,
                level: "info",
                text: item.collapsedSummaryLine
            ))
            streamTick &+= 1

        case .unknown:
            break
        }
    }

    // MARK: - Structured WS Frame Handling

    public func applyStructuredWSFrame(_ frame: NativeStructuredWSFrame) {
        applyStructuredWSFrame(frame, connectionID: activeConnectionID)
    }

    private func applyStructuredWSFrame(
        _ frame: NativeStructuredWSFrame,
        connectionID: UInt64
    ) {
        guard !isLocked else { return }
        switch frame {
        case .attached(let status, let busy, let epoch, let replayEvents, let pending, let replayTruncated):
            isConnectedStream = true
            isReconnecting = false
            reconnectAttempt = 0
            errorMessage = nil
            sessionIsLive = (status == "running" || status == "starting")
            if !sessionIsLive {
                isStreamClosedForSessionEnd = true
            }
            isStreaming = busy

            let epochChanged = (lastStructuredEpoch != nil && epoch != nil && lastStructuredEpoch != epoch)
            let needsReset = epochChanged || (replayTruncated && lastStructuredSeq > 0)
            if needsReset {
                lastStructuredSeq = 0
                timeline = []
                promptHasImageIDs.removeAll()
                promptImagesByTimelineID.removeAll()
                compactionDetailsByID.removeAll()
                commandOutputIDs.removeAll()
                pendingApprovals = []
                seenEventKeys = []
                touchedFiles = []
                latestTurnSuggestions = []
                promptSuggestion = nil
                contextUsage = nil
            }
            if let epoch {
                lastStructuredEpoch = epoch
            }

            for entry in replayEvents {
                if entry.seq > 0 && entry.seq <= lastStructuredSeq {
                    continue
                }
                if entry.seq > 0 {
                    lastStructuredSeq = entry.seq
                }
                applyEvent(entry.event, source: .structuredReplay)
            }

            // Restore the server's authoritative live busy state after replay finishes
            // so historical replay events never clobber `busy` or prematurely flush queues.
            isStreaming = busy
            if !busy {
                finishAnyOpenStreamingMessage()
            }

            if hasAttachedStructuredOnce || needsReset {
                // On reconnect or epoch reset, `attached.pendingPermissions` is the
                // server's authoritative live set (drops approvals resolved elsewhere).
                pendingApprovals = pending
            } else {
                for req in pending where !pendingApprovals.contains(where: { $0.id == req.id }) {
                    pendingApprovals.append(req)
                }
            }
            hasAttachedStructuredOnce = true
            attachedStructuredConnectionID = connectionID

            // After `.attached` completes for the CURRENT connection, flush at most ONE
            // local follow-up prompt only if the session is live, idle, and has zero pending
            // approvals. If `.attached` arrived before `structuredSocket` was assigned,
            // record per-connection readiness so `startStructuredSessionStream` flushes once
            // `structuredSocket` is set for this exact connection.
            if sessionIsLive && !busy && pendingApprovals.isEmpty {
                if structuredSocket != nil {
                    pendingIdleFlushConnectionID = nil
                    flushNextLocalFollowUpIfReady()
                } else {
                    pendingIdleFlushConnectionID = connectionID
                }
            } else {
                pendingIdleFlushConnectionID = nil
            }

        case .agentEvent(let seq, let event):
            if seq > 0 && seq <= lastStructuredSeq {
                return
            }
            if seq > 0 { lastStructuredSeq = seq }
            applyEvent(event, source: .structuredWS)

        case .status(let status, let busy):
            sessionIsLive = (status == "running" || status == "starting")
            if let busy { isStreaming = busy }

        case .exit:
            sessionIsLive = false
            isStreaming = false
            isStreamClosedForSessionEnd = true
            cancelPendingReconnect()
            finishAnyOpenStreamingMessage()

        case .error(let code, let message):
            if code == "unauthorized" {
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } else if code == "session_ended" || code == "terminated" || code == "not_found" {
                sessionIsLive = false
                isStreaming = false
                isStreamClosedForSessionEnd = true
                cancelPendingReconnect()
            } else {
                errorMessage = message
            }

        case .promptQueued(let promptID, let position, let treeRoot, let waitingForResume, let failedReason, let text):
            if let key = activeSessionKey {
                let resolvedText = text ?? lastSubmittedCodingPromptText
                lastSubmittedCodingPromptText = nil
                promptQueueStore.applySessionPromptQueued(
                    promptID: promptID,
                    position: position,
                    treeRoot: treeRoot,
                    text: resolvedText,
                    waitingForResume: waitingForResume,
                    failedReason: failedReason,
                    for: key
                )
                syncPublishedQueueFromStore()
            } else {
                queuedPromptCount = max(queuedPromptCount, position)
            }

        case .promptReleased(let promptID, _):
            if let key = activeSessionKey {
                promptQueueStore.applySessionPromptReleased(promptID: promptID, for: key)
                syncPublishedQueueFromStore()
            } else {
                queuedPromptCount = max(0, queuedPromptCount - 1)
            }

        case .sessionMetadata(let meta):
            sessionMetadata = meta.mergingGitMetadata(from: sessionMetadata)
            if activeModeID == nil, let mode = meta.agentMode, !mode.isEmpty {
                activeModeID = mode
            }
            if activeModelID == nil, let model = meta.model, !model.isEmpty {
                activeModelID = model
            }
            if let limit = meta.rateLimit {
                rateLimit = limit
            } else if !meta.busy && meta.rateLimit == nil {
                // Keep any client-observed rateLimit until a new prompt clears it.
            }

        case .pong, .unknown:
            break
        }
    }

    // MARK: - Private Stream Management & Reconnect

    private func startPlannerObserver(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        generation: UInt64,
        refetchHistoryFirst: Bool
    ) {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              stateGeneration == generation,
              !requiresWebLogin,
              !isStreamClosedForSessionEnd else {
            return
        }
        guard effectiveNetworkOnline else {
            isConnectedStream = false
            isReconnecting = false
            return
        }

        activeConnectionID &+= 1
        let myConnID = activeConnectionID
        observerTask?.cancel()
        observerTask = Task { @MainActor [weak self] in
            guard let self else { return }

            if refetchHistoryFirst {
                guard let currentTarget = self.target else { return }
                do {
                    let history = try await self.service.fetchHistory(profile: profile, target: currentTarget)
                    guard !Task.isCancelled,
                          !self.isLocked,
                          self.stateGeneration == generation,
                          self.activeConnectionID == myConnID else {
                        return
                    }
                    self.applyRefetchedPlannerHistory(history)
                } catch let err as NativeChatError where err == .unauthorized {
                    guard !self.isLocked, self.stateGeneration == generation, self.activeConnectionID == myConnID else { return }
                    self.clearAll()
                    self.requiresWebLogin = true
                    self.onUnauthorized?()
                    return
                } catch let err as NativeChatError where Self.isNotFoundError(err) {
                    guard !self.isLocked, self.stateGeneration == generation, self.activeConnectionID == myConnID else { return }
                    self.isConnectedStream = false
                    self.isReconnecting = false
                    self.isStreamClosedForSessionEnd = true
                    self.errorMessage = err.errorDescription
                    return
                } catch is CancellationError {
                    return
                } catch {
                    guard !Task.isCancelled,
                          !self.isLocked,
                          self.stateGeneration == generation,
                          self.activeConnectionID == myConnID else {
                        return
                    }
                    self.isConnectedStream = false
                    self.errorMessage = error.localizedDescription
                    self.scheduleReconnect(generation: generation)
                    return
                }
            }

            guard !Task.isCancelled,
                  !self.isLocked,
                  AppLockPolicy.allowsFastPathNetworkActivity(isLocked: self.isLocked),
                  self.stateGeneration == generation,
                  self.activeConnectionID == myConnID else {
                return
            }

            self.isConnectedStream = true
            self.isReconnecting = false
            self.reconnectAttempt = 0
            self.errorMessage = nil

            let (stream, continuation) = AsyncStream<NativeChatEvent>.makeStream()
            let consumer = Task { @MainActor [weak self] in
                for await event in stream {
                    guard let self,
                          !self.isLocked,
                          self.stateGeneration == generation,
                          self.activeConnectionID == myConnID else {
                        break
                    }
                    self.applyEvent(event, source: .observer)
                }
            }

            do {
                try await self.service.subscribePlannerEvents(
                    profile: profile,
                    chatID: chatID,
                    hostID: hostID,
                    onEvent: { event in
                        continuation.yield(event)
                    }
                )
                continuation.finish()
                await consumer.value

                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == generation,
                      self.activeConnectionID == myConnID else {
                    return
                }
                // Server or proxy closed the long-lived SSE observer; schedule reconnect.
                self.isConnectedStream = false
                self.scheduleReconnect(generation: generation)
            } catch let err as NativeChatError where err == .unauthorized {
                continuation.finish()
                await consumer.value
                guard !self.isLocked, self.stateGeneration == generation, self.activeConnectionID == myConnID else { return }
                self.clearAll()
                self.requiresWebLogin = true
                self.onUnauthorized?()
            } catch let err as NativeChatError where Self.isNotFoundError(err) {
                continuation.finish()
                await consumer.value
                guard !self.isLocked, self.stateGeneration == generation, self.activeConnectionID == myConnID else { return }
                self.isConnectedStream = false
                self.isReconnecting = false
                self.isStreamClosedForSessionEnd = true
                self.errorMessage = err.errorDescription
            } catch is CancellationError {
                continuation.finish()
                await consumer.value
            } catch {
                continuation.finish()
                await consumer.value
                guard !Task.isCancelled,
                      !self.isLocked,
                      self.stateGeneration == generation,
                      self.activeConnectionID == myConnID else {
                    return
                }
                self.isConnectedStream = false
                self.scheduleReconnect(generation: generation)
            }
        }
    }

    private func saveActiveTranscriptToCacheIfEligible() {
        guard !isLocked,
              let profile = activeProfile,
              let currentTarget = target,
              !timeline.isEmpty else {
            return
        }
        switch currentTarget {
        case .plannerChat, .codingSession, .conversation:
            break
        case .notesVault, .docWorkspace, .terminalSession:
            return
        }
        let snapshot = NativeTranscriptSnapshot(
            key: NativeTranscriptCacheKey(profileID: profile.id, targetID: currentTarget.id),
            originURLString: profile.urlString,
            timeline: timeline,
            seenEventKeys: seenEventKeys,
            promptHasImageIDs: promptHasImageIDs,
            promptImagesByTimelineID: promptImagesByTimelineID,
            compactionDetailsByID: compactionDetailsByID,
            commandOutputIDs: commandOutputIDs,
            pageDeltasByID: pageDeltasByID,
            turnChangedFilesByFooterID: turnChangedFilesByFooterID,
            toolMutationsByToolID: toolMutationsByToolID,
            lastStructuredSeq: lastStructuredSeq,
            lastStructuredEpoch: lastStructuredEpoch,
            hasAttachedStructuredOnce: hasAttachedStructuredOnce,
            sessionIsLive: sessionIsLive,
            isStreamClosedForSessionEnd: isStreamClosedForSessionEnd,
            latestTurnSuggestions: latestTurnSuggestions,
            promptSuggestion: promptSuggestion,
            touchedFiles: touchedFiles,
            transcriptAgentSessionID: transcriptAgentSessionID,
            transcriptCwd: transcriptCwd,
            latestTurnID: latestTurnID,
            sessionMetadata: sessionMetadata,
            plannerMetadata: plannerMetadata,
            conversationMetadata: conversationMetadata,
            hasLoadedSessionOrConvMetadata: hasLoadedSessionOrConvMetadata,
            availableModes: availableModes,
            activeModeID: activeModeID,
            availableModels: availableModels,
            activeModelID: activeModelID,
            activeEffort: activeEffort,
            thinkingEnabled: thinkingEnabled,
            contextUsage: contextUsage,
            rateLimit: rateLimit,
            artifactsSupported: artifactsSupported,
            artifactsTotalCount: artifactsTotalCount,
            primaryArtifactCount: primaryArtifactCount
        )
        transcriptCache.store(snapshot)
    }

    private func restoreTranscriptSnapshot(_ snapshot: NativeTranscriptSnapshot) {
        timeline = snapshot.timeline
        seenEventKeys = snapshot.seenEventKeys
        promptHasImageIDs = snapshot.promptHasImageIDs
        promptImagesByTimelineID = snapshot.promptImagesByTimelineID
        compactionDetailsByID = snapshot.compactionDetailsByID
        commandOutputIDs = snapshot.commandOutputIDs
        pageDeltasByID = snapshot.pageDeltasByID
        turnChangedFilesByFooterID = snapshot.turnChangedFilesByFooterID
        toolMutationsByToolID = snapshot.toolMutationsByToolID
        lastStructuredSeq = snapshot.lastStructuredSeq
        lastStructuredEpoch = snapshot.lastStructuredEpoch
        hasAttachedStructuredOnce = snapshot.hasAttachedStructuredOnce
        sessionIsLive = snapshot.sessionIsLive
        isStreamClosedForSessionEnd = snapshot.isStreamClosedForSessionEnd
        latestTurnSuggestions = snapshot.latestTurnSuggestions
        promptSuggestion = snapshot.promptSuggestion
        touchedFiles = snapshot.touchedFiles
        transcriptAgentSessionID = snapshot.transcriptAgentSessionID
        transcriptCwd = snapshot.transcriptCwd
        latestTurnID = snapshot.latestTurnID
        sessionMetadata = snapshot.sessionMetadata
        plannerMetadata = snapshot.plannerMetadata
        conversationMetadata = snapshot.conversationMetadata
        hasLoadedSessionOrConvMetadata = snapshot.hasLoadedSessionOrConvMetadata
        availableModes = snapshot.availableModes
        activeModeID = snapshot.activeModeID
        availableModels = snapshot.availableModels
        activeModelID = snapshot.activeModelID
        activeEffort = snapshot.activeEffort
        thinkingEnabled = snapshot.thinkingEnabled
        contextUsage = snapshot.contextUsage
        rateLimit = snapshot.rateLimit
        artifactsSupported = snapshot.artifactsSupported
        artifactsTotalCount = snapshot.artifactsTotalCount
        primaryArtifactCount = snapshot.primaryArtifactCount
        isLoadingHistory = false
        isStreaming = false
        streamTick &+= 1
    }

    private func applySilentRefetchedHistory(_ history: [NativeChatEvent]) {
        timeline = []
        promptHasImageIDs.removeAll()
        promptImagesByTimelineID.removeAll()
        compactionDetailsByID.removeAll()
        commandOutputIDs.removeAll()
        pageDeltasByID.removeAll()
        turnChangedFilesByFooterID.removeAll()
        toolMutationsByToolID.removeAll()
        pendingApprovals = []
        pendingBrowserHelps = []
        seenEventKeys = []
        touchedFiles = []
        latestTurnSuggestions = []
        promptSuggestion = nil
        isStreaming = false
        for event in history {
            applyEvent(event, source: .history)
        }
        streamTick &+= 1
    }

    private func applyRefetchedPlannerHistory(_ history: [NativeChatEvent]) {
        if activePlannerPostStreams == 0 {
            timeline = []
            promptHasImageIDs.removeAll()
            promptImagesByTimelineID.removeAll()
            compactionDetailsByID.removeAll()
            commandOutputIDs.removeAll()
            pageDeltasByID.removeAll()
            turnChangedFilesByFooterID.removeAll()
            toolMutationsByToolID.removeAll()
            undoingTurnID = nil
            pendingUndoConflict = nil
            undoErrorByTurnID.removeAll()
            undoFlightGuard.finish()
            resetMentionFilesState(clearFiles: true)
            pendingApprovals = []
            seenEventKeys = []
            touchedFiles = []
            latestTurnSuggestions = []
            promptSuggestion = nil
            isStreaming = false
            for event in history {
                applyEvent(event, source: .history)
            }
        } else {
            // Preserve the active POST streaming turn; only merge newly seen keyed events.
            for event in history where event.deduplicationKey != nil {
                applyEvent(event, source: .history)
            }
        }
    }

    private func startStructuredSessionStream(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        generation: UInt64
    ) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              stateGeneration == generation,
              !requiresWebLogin,
              sessionIsLive,
              !isStreamClosedForSessionEnd else {
            return
        }
        guard effectiveNetworkOnline else {
            isConnectedStream = false
            isReconnecting = false
            return
        }

        activeConnectionID &+= 1
        let myConnID = activeConnectionID
        attachedStructuredConnectionID = nil
        pendingIdleFlushConnectionID = nil
        structuredSocket?.close()
        structuredSocket = nil

        do {
            let socket = try await service.connectStructuredSession(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                afterSeq: lastStructuredSeq > 0 ? lastStructuredSeq : nil,
                epoch: lastStructuredEpoch,
                onFrame: { [weak self] frame in
                    Task { @MainActor [weak self] in
                        guard let self,
                              !self.isLocked,
                              self.stateGeneration == generation,
                              self.activeConnectionID == myConnID else {
                            return
                        }
                        self.applyStructuredWSFrame(frame, connectionID: myConnID)
                    }
                },
                onClosed: { [weak self] err in
                    Task { @MainActor [weak self] in
                        guard let self,
                              !self.isLocked,
                              self.stateGeneration == generation,
                              self.activeConnectionID == myConnID else {
                            return
                        }
                        self.isConnectedStream = false
                        self.attachedStructuredConnectionID = nil
                        self.pendingIdleFlushConnectionID = nil
                        self.structuredSocket = nil
                        if let err {
                            if err == .unauthorized {
                                self.clearAll()
                                self.requiresWebLogin = true
                                self.onUnauthorized?()
                                return
                            }
                            if Self.isNonRetryableStreamError(err) {
                                self.isStreamClosedForSessionEnd = true
                                self.isReconnecting = false
                                self.errorMessage = err.errorDescription
                                return
                            }
                            self.errorMessage = err.errorDescription
                        }
                        if self.sessionIsLive && !self.isStreamClosedForSessionEnd {
                            self.scheduleReconnect(generation: generation)
                        }
                    }
                }
            )
            guard !isLocked,
                  stateGeneration == generation,
                  activeConnectionID == myConnID else {
                socket.close()
                return
            }
            structuredSocket = socket
            if pendingIdleFlushConnectionID == myConnID,
               attachedStructuredConnectionID == myConnID {
                pendingIdleFlushConnectionID = nil
                if sessionIsLive && !isStreaming && pendingApprovals.isEmpty {
                    flushNextLocalFollowUpIfReady()
                }
            }
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == generation, activeConnectionID == myConnID else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch let err as NativeChatError where Self.isNonRetryableStreamError(err) {
            guard !isLocked, stateGeneration == generation, activeConnectionID == myConnID else { return }
            isConnectedStream = false
            isReconnecting = false
            isStreamClosedForSessionEnd = true
            errorMessage = err.errorDescription
        } catch is CancellationError {
            return
        } catch {
            guard !isLocked, stateGeneration == generation, activeConnectionID == myConnID else { return }
            isConnectedStream = false
            errorMessage = error.localizedDescription
            scheduleReconnect(generation: generation)
        }
    }

    private func scheduleReconnect(generation: UInt64) {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              stateGeneration == generation,
              !requiresWebLogin,
              !isStreamClosedForSessionEnd,
              effectiveNetworkOnline,
              let currentTarget = target,
              let profile = activeProfile else {
            cancelPendingReconnect()
            return
        }
        switch currentTarget {
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return
        case .codingSession where !sessionIsLive:
            return
        default:
            break
        }

        reconnectTask?.cancel()
        reconnectAttempt += 1
        let delayNs = reconnectBackoff.delayNanoseconds(forAttempt: reconnectAttempt)
        isReconnecting = true

        reconnectTask = Task { @MainActor [weak self] in
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard !Task.isCancelled,
                  let self,
                  !self.isLocked,
                  AppLockPolicy.allowsFastPathPresentation(isLocked: self.isLocked),
                  AppLockPolicy.allowsFastPathNetworkActivity(isLocked: self.isLocked),
                  self.stateGeneration == generation,
                  !self.requiresWebLogin,
                  !self.isStreamClosedForSessionEnd,
                  self.effectiveNetworkOnline,
                  let latestTarget = self.target,
                  let latestProfile = self.activeProfile else {
                return
            }
            await self.performStreamReconnect(
                target: latestTarget,
                profile: latestProfile,
                generation: generation
            )
        }
    }

    private func triggerImmediateReconnect(profile: ServerProfile) {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              !requiresWebLogin,
              !isStreamClosedForSessionEnd,
              effectiveNetworkOnline,
              target != nil else {
            return
        }
        activeProfile = profile
        let capturedGen = stateGeneration
        reconnectTask?.cancel()
        reconnectTask = nil
        reconnectAttempt = 0
        isReconnecting = true
        reconnectTask = Task { @MainActor [weak self] in
            guard !Task.isCancelled,
                  let self,
                  !self.isLocked,
                  self.stateGeneration == capturedGen,
                  let latestTarget = self.target,
                  let latestProfile = self.activeProfile else {
                return
            }
            await self.performStreamReconnect(
                target: latestTarget,
                profile: latestProfile,
                generation: capturedGen
            )
        }
    }

    private func performStreamReconnect(
        target currentTarget: FastPathTargetSelection,
        profile: ServerProfile,
        generation: UInt64
    ) async {
        switch currentTarget {
        case .plannerChat(let chatID, let hostID, _, _, _):
            startPlannerObserver(
                profile: profile,
                chatID: chatID,
                hostID: hostID,
                generation: generation,
                refetchHistoryFirst: true
            )
        case .codingSession(let sessionID, let hostID, _, _, _, _, _) where sessionIsLive:
            await startStructuredSessionStream(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                generation: generation
            )
        default:
            isReconnecting = false
        }
    }

    private func cancelPendingReconnect() {
        reconnectTask?.cancel()
        reconnectTask = nil
        isReconnecting = false
    }

    private func teardownActiveStreams(deferSessionEditSocketClose: Bool = false) {
        reconnectTask?.cancel()
        reconnectTask = nil
        observerTask?.cancel()
        observerTask = nil
        activeTurnTask?.cancel()
        activeTurnTask = nil
        metadataRefreshTask?.cancel()
        metadataRefreshTask = nil
        resetMentionFilesState(clearFiles: true)
        if deferSessionEditSocketClose,
           let currentSocket = structuredSocket,
           let editSocket = inFlightSessionServerEditSocket,
           currentSocket === editSocket {
            deferredCloseAfterLockRestoreSocket = currentSocket
            structuredSocket = nil
        } else {
            deferredCloseAfterLockRestoreSocket?.close()
            deferredCloseAfterLockRestoreSocket = nil
            structuredSocket?.close()
            structuredSocket = nil
        }
    }

    private func finishAnyOpenStreamingMessage() {
        for idx in timeline.indices {
            switch timeline[idx] {
            case .message(let id, let role, let text, let att, true, let interim):
                timeline[idx] = .message(
                    id: id,
                    role: role,
                    text: text,
                    attachmentNames: att,
                    isStreaming: false,
                    isInterim: interim
                )
            case .thinking(let id, let text, true):
                timeline[idx] = .thinking(id: id, text: text, isStreaming: false)
            default:
                break
            }
        }
    }

    private static func isBusyError(_ err: NativeChatError) -> Bool {
        if case .busy = err { return true }
        return false
    }

    private static func isRequiresInApp(_ err: NativeChatError) -> Bool {
        if case .requiresInApp = err { return true }
        return false
    }

    private static func isNotFoundError(_ err: NativeChatError) -> Bool {
        if case .notFound = err { return true }
        return false
    }

    private static func isNonRetryableStreamError(_ err: NativeChatError) -> Bool {
        switch err {
        case .protocolMismatch, .notFound, .crossOriginRedirectRefused, .notConfigured, .appLocked:
            return true
        default:
            return false
        }
    }

    // MARK: - Inline Autocomplete & Cross-Device Prompt History (PA-460)

    /// Configures device form factor (`desktop` / `tablet` / `phone`), English word-completion
    /// preference, and optional model debounce override (for deterministic tests).
    public func configureAutocomplete(
        device: NativeAutocompleteDevice,
        wordCompletionEnabled: Bool? = nil,
        modelDebounceMs: Int64? = nil
    ) {
        autocompleteDevice = device
        if let wordCompletionEnabled {
            autocompleteWordCompletionEnabled = wordCompletionEnabled
            if !wordCompletionEnabled {
                autocompleteWordDictionary = nil
            } else {
                rebuildWordDictionaryIfBaseLoaded()
            }
        }
        if let modelDebounceMs {
            autocompleteModelDebounceMs = max(0, modelDebounceMs)
        }
        recomputeInlineCompletion(scheduleModel: false)
    }

    public func setWordCompletionEnabled(_ enabled: Bool) {
        guard autocompleteWordCompletionEnabled != enabled else { return }
        autocompleteWordCompletionEnabled = enabled
        if enabled {
            rebuildWordDictionaryIfBaseLoaded()
            maybeTriggerLazyWordDictionaryLoad(for: draftText)
        } else {
            autocompleteWordDictionary = nil
        }
        recomputeInlineCompletion(scheduleModel: false)
    }

    /// Updates caret position, IME composition status, and picker/voice gates from the
    /// native composer input view. Purely synchronous and zero-network on local hits.
    public func updateAutocompleteComposerContext(
        caret: NativeInlineCompletionCaret? = nil,
        isComposing: Bool = false,
        disabled: Bool = false,
        slashPickerOpen: Bool = false,
        mentionPickerOpen: Bool = false,
        historyPickerOpen: Bool = false,
        isVoiceRecording: Bool = false,
        isTranscribing: Bool = false
    ) {
        let changed = autocompleteCaret != caret
            || autocompleteIsComposing != isComposing
            || autocompleteComposerDisabled != disabled
            || autocompleteSlashPickerOpen != slashPickerOpen
            || autocompleteMentionPickerOpen != mentionPickerOpen
            || autocompleteHistoryPickerOpen != historyPickerOpen
            || autocompleteIsVoiceRecording != isVoiceRecording
            || autocompleteIsTranscribing != isTranscribing
        guard changed else { return }

        autocompleteCaret = caret
        autocompleteIsComposing = isComposing
        autocompleteComposerDisabled = disabled
        autocompleteSlashPickerOpen = slashPickerOpen
        autocompleteMentionPickerOpen = mentionPickerOpen
        autocompleteHistoryPickerOpen = historyPickerOpen
        autocompleteIsVoiceRecording = isVoiceRecording
        autocompleteIsTranscribing = isTranscribing

        if isComposing || disabled || slashPickerOpen || mentionPickerOpen || historyPickerOpen || isVoiceRecording || isTranscribing {
            modelCompletionController.cancel()
        }
        recomputeInlineCompletion(scheduleModel: false)
    }

    /// Triggers a single-flight `warmup: true` call on composer focus when an autocomplete
    /// model is configured on this host (respecting 30s cooldown & App Lock).
    public func handleComposerFocusGained(profile: ServerProfile?) {
        let effectiveProfile = profile ?? activeProfile
        guard !isLocked,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked),
              autocompleteSettings.isModelAutocompleteEnabled,
              !autocompleteComposerDisabled,
              let effectiveProfile,
              let currentTarget = target else {
            return
        }
        let scopeTarget = resolvedAutocompleteScopeTarget(for: currentTarget)
        let tail = NativeConversationTailExtractor.extract(
            timeline: timeline,
            cwd: resolvedAutocompleteCwd(for: currentTarget)
        )
        let hostID = currentTarget.hostID
        let serviceRef = service
        let profileID = effectiveProfile.id
        let cacheRef = autocompleteCache
        modelCompletionController.triggerWarmup(
            enabled: autocompleteSettings.isModelAutocompleteEnabled,
            disabled: autocompleteComposerDisabled,
            isLocked: isLocked,
            target: scopeTarget,
            lastAssistantReply: tail.lastAssistantReply,
            recentUserPrompts: tail.recentUserPrompts,
            touchedFiles: tail.touchedFiles,
            contextLevel: autocompleteSettings.autocompleteContextLevel,
            onContextLevel: { [weak self] authoritative in
                cacheRef.updateContextLevel(authoritative, profileID: profileID, hostID: hostID)
                guard let self, !self.isLocked else { return }
                if self.autocompleteSettings.autocompleteContextLevel != authoritative {
                    self.autocompleteSettings = NativePlannerAutocompleteSettings(
                        autocompleteModelID: self.autocompleteSettings.autocompleteModelID,
                        autocompleteContextLevel: authoritative,
                        autocompleteLogText: self.autocompleteSettings.autocompleteLogText
                    )
                }
            },
            completePrompt: { req in
                try await serviceRef.completePrompt(profile: effectiveProfile, hostID: hostID, request: req)
            }
        )
    }

    /// Accepts the entire active inline completion (`Tab`, empty-box `→`, or touch accept pill).
    @discardableResult
    public func acceptInlineCompletionFull() -> Bool {
        guard !isLocked, let completion = inlineCompletion, !completion.remainder.isEmpty else {
            return false
        }
        return applyAcceptedCompletionChunk(completion.remainder, completion: completion, partial: false)
    }

    /// Accepts the next word chunk of the active inline completion (`Ctrl+→` / `Option+→`).
    @discardableResult
    public func acceptInlineCompletionNextWord() -> Bool {
        guard !isLocked, let completion = inlineCompletion, !completion.remainder.isEmpty else {
            return false
        }
        let chunk = NativeInlineCompletionResolver.extractNextWord(from: completion.remainder)
        guard !chunk.isEmpty else { return false }
        let isPartial = chunk != completion.remainder
        return applyAcceptedCompletionChunk(chunk, completion: completion, partial: isPartial)
    }

    /// Dismisses the active inline completion until the draft text changes (`Esc`).
    @discardableResult
    public func dismissInlineCompletion() -> Bool {
        guard !isLocked, let completion = inlineCompletion else { return false }
        autocompleteImpressionTracker?.recordDismiss(
            completion: completion,
            text: draftText,
            device: autocompleteDevice,
            contextLevel: completion.source == .model
                ? (completion.contextLevel ?? autocompleteSettings.autocompleteContextLevel)
                : .basic
        )
        modelCompletionController.cancel()
        autocompletePendingModelCompletion = nil
        autocompleteDismissedForText = draftText
        if completion.source == .suggestion {
            autocompleteSuggestionDismissed = true
        }
        inlineCompletion = nil
        return true
    }

    /// Deletes a single entry from synced prompt history (optimistic local removal + best-effort
    /// `DELETE [/h/<hostId>]/api/prompt-history/:id`).
    public func deletePromptHistoryEntry(
        _ entry: NativePromptHistoryEntry,
        profile: ServerProfile?
    ) {
        guard !isLocked,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked),
              let effectiveProfile = profile ?? activeProfile,
              let currentTarget = target else {
            return
        }
        let scopeTarget = resolvedAutocompleteScopeTarget(for: currentTarget)
        if let scopeTarget {
            let updated = autocompleteCache.removeEntry(
                entry,
                profileID: effectiveProfile.id,
                hostID: currentTarget.hostID,
                scopeCacheKey: scopeTarget.cacheKey
            )
            applyPromptHistoryEntries(updated)
        } else {
            let updated = promptHistoryEntries.filter { item in
                if let a = entry.serverID, let b = item.serverID { return a != b }
                return item.text != entry.text
            }
            applyPromptHistoryEntries(updated)
        }

        if let serverID = entry.serverID {
            let hostID = currentTarget.hostID
            let serviceRef = service
            Task {
                try? await serviceRef.deletePromptHistoryEntry(
                    profile: effectiveProfile,
                    hostID: hostID,
                    entryID: serverID
                )
            }
        }
    }

    /// Flushes any buffered autocomplete telemetry asynchronously. No-op when empty or locked.
    public func flushAutocompleteMetrics() {
        guard !isLocked,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked),
              let collector = autocompleteMetricsCollector else {
            return
        }
        autocompleteImpressionTracker?.snapshotIfShown()
        Task {
            _ = await collector.flush()
        }
    }

    // MARK: - Private Autocomplete Pipeline Helpers

    private func applyAcceptedCompletionChunk(
        _ chunk: String,
        completion: NativeInlineCompletion,
        partial: Bool
    ) -> Bool {
        let currentText = draftText
        autocompleteImpressionTracker?.recordAccept(
            completion: completion,
            text: currentText,
            acceptedChunk: chunk,
            partial: partial,
            device: autocompleteDevice,
            contextLevel: completion.source == .model
                ? (completion.contextLevel ?? autocompleteSettings.autocompleteContextLevel)
                : .basic
        )
        if completion.source == .suggestion && !partial {
            autocompleteSuggestionDismissed = true
            autocompleteSuppressDismissResetOnce = true
        }
        let nextText = currentText + chunk
        autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(of: nextText)
        if !partial {
            autocompletePendingModelCompletion = nil
        }
        autocompleteDismissedForText = nil
        draftText = nextText
        return true
    }

    private func resolvedAutocompleteCwd(for target: FastPathTargetSelection) -> String? {
        let candidates: [String?] = [
            transcriptCwd,
            sessionMetadata?.cwd,
            conversationMetadata?.cwd,
            {
                switch target {
                case .codingSession(_, _, _, _, let cwd, _, _),
                     .conversation(_, _, _, _, let cwd),
                     .terminalSession(_, _, _, _, let cwd, _, _, _):
                    return cwd
                default:
                    return nil
                }
            }(),
        ]
        return candidates
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
    }

    private func resolvedAutocompleteScopeTarget(
        for target: FastPathTargetSelection
    ) -> NativePromptHistoryScopeTarget? {
        NativePromptHistoryScope.resolveTarget(
            for: target,
            resolvedCwd: resolvedAutocompleteCwd(for: target)
        )
    }

    private func resetAutocompleteLocalState(wipeSharedCache: Bool) {
        autocompleteSyncTask?.cancel()
        autocompleteSyncTask = nil
        autocompleteDictionaryTask?.cancel()
        autocompleteDictionaryTask = nil
        modelCompletionController.resetSession()
        if wipeSharedCache {
            autocompleteImpressionTracker?.clearWithoutReporting()
            autocompleteCache.clearAll()
        } else {
            autocompleteImpressionTracker?.clearWithoutReporting()
        }
        autocompleteImpressionTracker = nil
        autocompleteMetricsCollector = nil
        promptHistoryEntries = []
        inlineCompletion = nil
        autocompleteSettings = .disabled
        autocompleteNgramTable = .empty
        autocompleteProjectVocabulary = .empty
        autocompleteTranscriptVocabulary = .empty
        autocompleteCompletionVocabulary = .empty
        autocompleteWordDictionary = nil
        autocompletePendingModelCompletion = nil
        autocompleteCaret = nil
        autocompleteIsComposing = false
        autocompleteComposerDisabled = false
        autocompleteSlashPickerOpen = false
        autocompleteMentionPickerOpen = false
        autocompleteHistoryPickerOpen = false
        autocompleteIsVoiceRecording = false
        autocompleteIsTranscribing = false
        autocompleteDismissedForText = nil
        autocompleteSuggestionDismissed = false
        autocompleteSuppressDismissResetOnce = false
        autocompleteVocabularyDirtyWhileStreaming = false
    }

    private func resetAutocompleteForChatOpen(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) {
        autocompleteSyncTask?.cancel()
        autocompleteSyncTask = nil
        modelCompletionController.resetSession()
        modelCompletionController.setLatestText(draftText)
        autocompletePendingModelCompletion = nil
        autocompleteDismissedForText = nil
        autocompleteSuggestionDismissed = false
        autocompleteSuppressDismissResetOnce = false
        autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(of: draftText)
        autocompleteTranscriptVocabulary = .empty
        autocompleteVocabularyDirtyWhileStreaming = false

        // Set up per-host metrics collector & per-composer impression tracker.
        let hostID = target.hostID
        let serviceRef = service
        let collector = autocompleteCache.metricsCollector(
            profileID: profile.id,
            hostID: hostID,
            isLockedProvider: { [weak self] in self?.isLocked ?? true },
            sender: { events in
                try await serviceRef.postAutocompleteMetrics(
                    profile: profile,
                    hostID: hostID,
                    events: events
                )
            }
        )
        autocompleteMetricsCollector = collector
        autocompleteImpressionTracker = NativeAutocompleteImpressionTracker(
            surface: "prompt",
            getIncludeText: { [weak self] in
                self?.autocompleteSettings.autocompleteLogText ?? false
            },
            enqueueEvent: { [weak collector] event in
                collector?.enqueue(event)
            }
        )

        // Seed immediately from RAM cache so typing works on frame 0 with zero wait.
        if let cachedSettings = autocompleteCache.settings(profileID: profile.id, hostID: hostID) {
            autocompleteSettings = cachedSettings
        } else {
            autocompleteSettings = .disabled
        }

        if let scopeTarget = resolvedAutocompleteScopeTarget(for: target) {
            if let cachedHistory = autocompleteCache.history(
                profileID: profile.id,
                hostID: hostID,
                scopeCacheKey: scopeTarget.cacheKey
            ) {
                applyPromptHistoryEntries(cachedHistory)
            } else {
                applyPromptHistoryEntries([])
            }
            autocompleteProjectVocabulary = autocompleteCache.vocabulary(
                profileID: profile.id,
                hostID: hostID,
                scopeCacheKey: scopeTarget.cacheKey
            ) ?? .empty
        } else {
            applyPromptHistoryEntries([])
            autocompleteProjectVocabulary = .empty
        }

        rebuildCompletionVocabulary()
    }

    private func scheduleAutocompleteAttachSync(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        generation: UInt64
    ) {
        guard !isLocked,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked) else {
            return
        }
        autocompleteSyncTask?.cancel()
        let scopeTarget = resolvedAutocompleteScopeTarget(for: target)
        let hostID = target.hostID
        let resolvedCwd = resolvedAutocompleteCwd(for: target)
        let needsProjectVocab: Bool = {
            switch target {
            case .codingSession, .conversation: return true
            default: return false
            }
        }()
        let vocabSessionID: String? = {
            if case .codingSession(let sid, _, _, _, _, let isLive, _) = target, isLive {
                return sid
            }
            return nil
        }()
        let serviceRef = service
        let profileID = profile.id

        autocompleteSyncTask = Task { @MainActor [weak self] in
            guard let self else { return }

            // 1. Fetch synced scope prompt history (`GET /api/prompt-history`).
            if let scopeTarget, !scopeTarget.isEmpty {
                if let entries = try? await serviceRef.fetchPromptHistory(
                    profile: profile,
                    hostID: hostID,
                    target: scopeTarget
                ) {
                    guard !Task.isCancelled, !self.isLocked, self.stateGeneration == generation else { return }
                    self.autocompleteCache.setHistory(
                        entries,
                        profileID: profileID,
                        hostID: hostID,
                        scopeCacheKey: scopeTarget.cacheKey
                    )
                    self.applyPromptHistoryEntries(entries)
                }
            }

            // 2. Fetch project vocabulary (`GET /api/prompt-history/vocabulary`) once per scope.
            if needsProjectVocab, let scopeTarget {
                if self.autocompleteCache.vocabulary(
                    profileID: profileID,
                    hostID: hostID,
                    scopeCacheKey: scopeTarget.cacheKey
                ) == nil {
                    if let vocab = try? await serviceRef.fetchPromptVocabulary(
                        profile: profile,
                        hostID: hostID,
                        sessionID: vocabSessionID,
                        projectPath: resolvedCwd
                    ) {
                        guard !Task.isCancelled, !self.isLocked, self.stateGeneration == generation else { return }
                        self.autocompleteCache.setVocabulary(
                            vocab,
                            profileID: profileID,
                            hostID: hostID,
                            scopeCacheKey: scopeTarget.cacheKey
                        )
                        self.autocompleteProjectVocabulary = vocab
                        if !self.isStreaming {
                            self.rebuildCompletionVocabulary()
                        } else {
                            self.autocompleteVocabularyDirtyWhileStreaming = true
                        }
                    }
                }
            }

            // 3. Fetch host autocomplete settings (`GET /api/planner/settings`) once per host.
            if self.autocompleteCache.settings(profileID: profileID, hostID: hostID) == nil {
                if let fetched = try? await serviceRef.fetchAutocompleteSettings(
                    profile: profile,
                    hostID: hostID
                ) {
                    guard !Task.isCancelled, !self.isLocked, self.stateGeneration == generation else { return }
                    self.autocompleteCache.setSettings(fetched, profileID: profileID, hostID: hostID)
                    self.autocompleteSettings = fetched
                }
            }

            guard !Task.isCancelled, !self.isLocked, self.stateGeneration == generation else { return }
            self.recomputeInlineCompletion(scheduleModel: false)
        }
    }

    private func recordHumanPromptInAutocompleteHistory(_ trimmed: String) {
        guard !isLocked,
              let profile = activeProfile,
              let currentTarget = target,
              let scopeTarget = resolvedAutocompleteScopeTarget(for: currentTarget) else {
            return
        }
        let hostID = currentTarget.hostID
        let updated = autocompleteCache.optimisticRecord(
            text: trimmed,
            profileID: profile.id,
            hostID: hostID,
            scopeCacheKey: scopeTarget.cacheKey
        )
        applyPromptHistoryEntries(updated)

        guard AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked) else {
            return
        }
        let serviceRef = service
        let profileID = profile.id
        let scopeCacheKey = scopeTarget.cacheKey
        let capturedGen = stateGeneration
        Task { @MainActor [weak self] in
            guard let confirmed = try? await serviceRef.recordPromptHistory(
                profile: profile,
                hostID: hostID,
                target: scopeTarget,
                text: trimmed
            ) else {
                return
            }
            guard let self, !self.isLocked else { return }
            let reconciled = self.autocompleteCache.reconcileConfirmedEntry(
                confirmed,
                profileID: profileID,
                hostID: hostID,
                scopeCacheKey: scopeCacheKey
            )
            if self.stateGeneration == capturedGen {
                self.applyPromptHistoryEntries(reconciled)
            }
        }
    }

    private func applyPromptHistoryEntries(_ entries: [NativePromptHistoryEntry]) {
        promptHistoryEntries = entries
        sentPromptHistory = entries.map(\.text)
        autocompleteNgramTable = NativeNgramPredictor.buildTable(from: entries)
        rebuildWordDictionaryIfBaseLoaded()
        if !isStreaming {
            rebuildCompletionVocabulary()
        } else {
            autocompleteVocabularyDirtyWhileStreaming = true
        }
    }

    private func refreshTranscriptVocabularyIfIdle() {
        // Performance invariant (PA-460): freeze transcript vocabulary while streaming
        // so per-token updates never stall typing.
        guard !isStreaming else {
            autocompleteVocabularyDirtyWhileStreaming = true
            return
        }
        autocompleteVocabularyDirtyWhileStreaming = false
        let cwd = target.flatMap { resolvedAutocompleteCwd(for: $0) }
        autocompleteTranscriptVocabulary = NativeVocabularyBuilder.extractTranscriptVocabulary(
            timeline: timeline,
            touchedFiles: touchedFiles,
            cwd: cwd
        )
        rebuildCompletionVocabulary()
    }

    private func rebuildCompletionVocabulary() {
        var jiraKeys = autocompleteTranscriptVocabulary.jiraKeys
        if let title = target?.displayTitle, !title.isEmpty {
            jiraKeys.append(contentsOf: NativeVocabularyBuilder.extractJiraKeys(from: title))
        }
        for entry in promptHistoryEntries.prefix(50) {
            jiraKeys.append(contentsOf: NativeVocabularyBuilder.extractJiraKeys(from: entry.text))
        }

        var branches = autocompleteProjectVocabulary.branches
        branches.append(contentsOf: autocompleteTranscriptVocabulary.branches)

        var projectFiles = autocompleteProjectVocabulary.files
        if !mentionableWorkspaceFiles.isEmpty {
            projectFiles.append(contentsOf: mentionableWorkspaceFiles)
        }

        let commands = effectiveSlashCommandsResolution.commands
        autocompleteCompletionVocabulary = NativeVocabularyBuilder.build(
            NativeVocabularySources(
                projectFiles: projectFiles,
                sessionFiles: autocompleteTranscriptVocabulary.files,
                symbols: autocompleteTranscriptVocabulary.symbols,
                branches: branches,
                jiraKeys: jiraKeys,
                commands: commands
            )
        )
    }

    private func rebuildWordDictionaryIfBaseLoaded() {
        guard autocompleteWordCompletionEnabled,
              let base = dictionaryCache.cachedBaseDictionary() else {
            return
        }
        let personalCounts = NativeWordDictionaryEngine.countPersonalWords(
            in: promptHistoryEntries.map(\.text)
        )
        autocompleteWordDictionary = NativeWordDictionaryEngine.buildDictionary(
            base: base,
            personalCounts: personalCounts
        )
    }

    private func maybeTriggerLazyWordDictionaryLoad(for text: String) {
        guard autocompleteWordCompletionEnabled,
              autocompleteWordDictionary == nil,
              autocompleteDictionaryTask == nil else {
            return
        }
        // Lazy-load on first 3+ letter plain English word so startup & non-English typing
        // pay zero dictionary compilation cost.
        let token = NativeWordDictionaryEngine.extractToken(from: text)
        guard !token.isEmpty else { return }

        if dictionaryCache.cachedBaseDictionary() != nil {
            rebuildWordDictionaryIfBaseLoaded()
            return
        }

        let capturedGen = stateGeneration
        let cacheRef = dictionaryCache
        autocompleteDictionaryTask = Task { @MainActor [weak self] in
            let loaded = await cacheRef.loadBundledBaseDictionary()
            guard let self else { return }
            self.autocompleteDictionaryTask = nil
            guard loaded != nil, !self.isLocked, self.stateGeneration == capturedGen else { return }
            self.rebuildWordDictionaryIfBaseLoaded()
            self.recomputeInlineCompletion(scheduleModel: false)
        }
    }

    private func handleDraftTextDidChangeForAutocomplete(previousText: String) {
        let newText = draftText
        guard newText != previousText else { return }

        // Immediately cancel any pending/in-flight model continuation on every keystroke.
        modelCompletionController.cancel()
        modelCompletionController.setLatestText(newText)

        if autocompleteSuppressDismissResetOnce {
            autocompleteSuppressDismissResetOnce = false
        } else {
            autocompleteSuggestionDismissed = false
        }
        autocompleteDismissedForText = nil

        // If caret was at end of previous text (or unset), advance it to end of newText.
        if autocompleteCaret == nil || autocompleteCaret?.isCollapsedAtEnd(of: previousText) == true {
            autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(of: newText)
        }

        // Discard pending model completion if it no longer continues `newText`.
        if let pending = autocompletePendingModelCompletion,
           NativeInlineCompletionResolver.resolveStillContinuingModelSuffix(
               currentText: newText,
               candidate: pending
           ) == nil {
            autocompletePendingModelCompletion = nil
        }

        maybeTriggerLazyWordDictionaryLoad(for: newText)
        recomputeInlineCompletion(scheduleModel: true)
    }

    private func recomputeInlineCompletion(scheduleModel: Bool) {
        guard !isLocked else {
            if inlineCompletion != nil { inlineCompletion = nil }
            return
        }

        let currentText = draftText
        let effectiveCaret = autocompleteCaret ?? NativeInlineCompletionCaret.collapsedAtEnd(of: currentText)
        let isDismissed = autocompleteDismissedForText == currentText

        let options = NativeInlineCompletionOptions(
            busy: isStreaming,
            disabled: autocompleteComposerDisabled || isResumingSession,
            isLocked: isLocked,
            isComposing: autocompleteIsComposing,
            pickerOpen: autocompleteSlashPickerOpen,
            mentionOpen: autocompleteMentionPickerOpen,
            historyPickerOpen: autocompleteHistoryPickerOpen,
            isVoiceRecording: autocompleteIsVoiceRecording,
            isTranscribing: autocompleteIsTranscribing,
            dismissed: isDismissed,
            suggestionDismissed: autocompleteSuggestionDismissed,
            ngramTable: autocompleteNgramTable,
            vocabulary: autocompleteCompletionVocabulary,
            wordDictionary: autocompleteWordCompletionEnabled ? autocompleteWordDictionary : nil,
            modelCompletion: autocompletePendingModelCompletion
        )

        let resolved = NativeInlineCompletionResolver.resolve(
            text: currentText,
            caret: effectiveCaret,
            history: promptHistoryEntries,
            agentSuggestion: promptSuggestion,
            options: options
        )

        if inlineCompletion != resolved {
            inlineCompletion = resolved
        }

        autocompleteImpressionTracker?.observe(
            text: currentText,
            completion: resolved,
            device: autocompleteDevice,
            contextLevel: resolved?.source == .model
                ? (resolved?.contextLevel ?? autocompleteSettings.autocompleteContextLevel)
                : .basic
        )

        guard scheduleModel else { return }

        // Priority 4 (PA-244): Only request model continuation when local layers returned nil,
        // `autocompleteModelId` is configured, caret is at end, and gates allow it.
        guard resolved == nil,
              autocompleteSettings.isModelAutocompleteEnabled,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked),
              !autocompleteComposerDisabled,
              !isResumingSession,
              !autocompleteIsComposing,
              !autocompleteSlashPickerOpen,
              !autocompleteMentionPickerOpen,
              !autocompleteHistoryPickerOpen,
              !autocompleteIsVoiceRecording,
              !autocompleteIsTranscribing,
              !isDismissed,
              effectiveCaret.isCollapsedAtEnd(of: currentText),
              !currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let lastScalar = currentText.unicodeScalars.last,
              lastScalar.value != 10 && lastScalar.value != 13,
              let profile = activeProfile,
              let currentTarget = target else {
            return
        }

        let scopeTarget = resolvedAutocompleteScopeTarget(for: currentTarget)
        let tail = NativeConversationTailExtractor.extract(
            timeline: timeline,
            cwd: resolvedAutocompleteCwd(for: currentTarget)
        )
        let recentPrompts = Array(promptHistoryEntries.prefix(5).reversed().map(\.text))
        let hostID = currentTarget.hostID
        let serviceRef = service
        let profileID = profile.id
        let cacheRef = autocompleteCache
        let capturedGen = stateGeneration

        modelCompletionController.scheduleCompletion(
            text: currentText,
            debounceMs: autocompleteModelDebounceMs,
            isLockedProvider: { [weak self] in self?.isLocked ?? true },
            target: scopeTarget,
            recentPrompts: recentPrompts,
            lastAssistantReply: tail.lastAssistantReply,
            recentUserPrompts: tail.recentUserPrompts,
            touchedFiles: tail.touchedFiles,
            device: autocompleteDevice,
            contextLevel: autocompleteSettings.autocompleteContextLevel,
            onContextLevel: { [weak self] authoritative in
                cacheRef.updateContextLevel(authoritative, profileID: profileID, hostID: hostID)
                guard let self, !self.isLocked, self.stateGeneration == capturedGen else { return }
                if self.autocompleteSettings.autocompleteContextLevel != authoritative {
                    self.autocompleteSettings = NativePlannerAutocompleteSettings(
                        autocompleteModelID: self.autocompleteSettings.autocompleteModelID,
                        autocompleteContextLevel: authoritative,
                        autocompleteLogText: self.autocompleteSettings.autocompleteLogText
                    )
                }
            },
            completePrompt: { req in
                try await serviceRef.completePrompt(profile: profile, hostID: hostID, request: req)
            },
            onResult: { [weak self] candidate in
                guard let self, !self.isLocked, self.stateGeneration == capturedGen else { return }
                self.autocompletePendingModelCompletion = candidate
                self.recomputeInlineCompletion(scheduleModel: false)
            }
        )
    }
}
