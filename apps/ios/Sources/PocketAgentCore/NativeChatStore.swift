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

    public init(
        id: String,
        name: String,
        summary: String,
        filePath: String? = nil,
        status: NativeChatToolStatus = .running,
        inputPreview: String? = nil,
        outputPreview: String? = nil,
        truncated: Bool = false
    ) {
        self.id = id
        self.name = name
        self.summary = summary
        self.filePath = filePath
        self.status = status
        self.inputPreview = inputPreview
        self.outputPreview = outputPreview
        self.truncated = truncated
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
    case notice(id: String, level: String, text: String)
    case turnFooter(id: String, stats: NativeChatTurnStats)

    public var id: String {
        switch self {
        case .message(let id, _, _, _, _, _): return "msg:\(id)"
        case .thinking(let id, _, _): return "think:\(id)"
        case .toolCall(let tool): return "tool:\(tool.id)"
        case .notice(let id, _, _): return "notice:\(id)"
        case .turnFooter(let id, _): return "footer:\(id)"
        }
    }
}

public enum NativeChatStreamSource: Equatable, Sendable {
    case history
    case activeTurn
    case observer
    case structuredWS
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
    @Published public private(set) var isLoadingHistory: Bool = false
    @Published public private(set) var isStreaming: Bool = false
    @Published public private(set) var isSending: Bool = false
    @Published public private(set) var isConnectedStream: Bool = false
    @Published public private(set) var sessionIsLive: Bool = true
    @Published public private(set) var queuedPromptCount: Int = 0
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var inFlightApprovalIDs: Set<String> = []
    @Published public var draftText: String = ""
    @Published public private(set) var stagedAttachments: [NativeChatComposerAttachment] = []

    /// Monotonic revision counter bumped whenever tokens stream so scroll-to-bottom stays silky at 120 Hz.
    @Published public private(set) var streamTick: UInt64 = 0

    public var onUnauthorized: (@MainActor () -> Void)?
    public var onRequiresFullView: (@MainActor (String) -> Void)?
    public var onApprovalHaptic: (@MainActor (NativeHapticStyle) -> Void)?

    private let service: NativeChatService
    private var stateGeneration: UInt64 = 0
    private var seenEventKeys: Set<String> = []
    private var activePlannerPostStreams: Int = 0
    private var observerTask: Task<Void, Never>?
    private var activeTurnTask: Task<Void, Never>?
    private var structuredSocket: NativeStructuredSessionSocket?
    private var lastStructuredSeq: Int = 0
    private var lastStructuredEpoch: String?

    public init(service: NativeChatService) {
        self.service = service
    }

    deinit {
        observerTask?.cancel()
        activeTurnTask?.cancel()
        structuredSocket?.close()
    }

    public var canSendCurrentDraft: Bool {
        guard !isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked),
              let target else {
            return false
        }
        let hasContent = !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !stagedAttachments.isEmpty
        guard hasContent, !isSending else { return false }
        switch target {
        case .plannerChat:
            return true
        case .codingSession:
            return sessionIsLive && structuredSocket != nil
        case .conversation:
            return false
        }
    }

    // MARK: - Lifecycle & Memory-Only Wipes

    public func clearAll() {
        stateGeneration &+= 1
        teardownActiveStreams()
        target = nil
        timeline = []
        pendingApprovals = []
        seenEventKeys = []
        activePlannerPostStreams = 0
        isLoadingHistory = false
        isStreaming = false
        isSending = false
        isConnectedStream = false
        sessionIsLive = true
        queuedPromptCount = 0
        errorMessage = nil
        requiresWebLogin = false
        inFlightApprovalIDs = []
        draftText = ""
        stagedAttachments = []
        lastStructuredSeq = 0
        lastStructuredEpoch = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Open & Stream

    public func open(
        target newTarget: FastPathTargetSelection,
        profile: ServerProfile?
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

        teardownActiveStreams()
        stateGeneration &+= 1
        let capturedGen = stateGeneration

        target = newTarget
        timeline = []
        pendingApprovals = []
        seenEventKeys = []
        activePlannerPostStreams = 0
        isLoadingHistory = true
        isStreaming = false
        isSending = false
        isConnectedStream = false
        queuedPromptCount = 0
        errorMessage = nil
        requiresWebLogin = false
        inFlightApprovalIDs = []
        lastStructuredSeq = 0
        lastStructuredEpoch = nil
        switch newTarget {
        case .plannerChat:
            sessionIsLive = true
        case .codingSession(_, _, _, _, _, let isLive, _):
            sessionIsLive = isLive
        case .conversation:
            sessionIsLive = false
        }

        do {
            let history = try await service.fetchHistory(profile: profile, target: newTarget)
            guard !isLocked, stateGeneration == capturedGen else { return }
            for event in history {
                applyEvent(event, source: .history)
            }
            isLoadingHistory = false
            Task { [service] in
                await service.markRead(profile: profile, target: newTarget)
            }
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return }
            clearAll()
            requiresWebLogin = true
            errorMessage = err.errorDescription
            onUnauthorized?()
            return
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return }
            isLoadingHistory = false
            errorMessage = error.localizedDescription
        }

        // Start live stream subscription for Pocket Agent chats or live structured sessions.
        switch newTarget {
        case .plannerChat(let chatID, let hostID, _, _, _):
            startPlannerObserver(profile: profile, chatID: chatID, hostID: hostID, generation: capturedGen)
        case .codingSession(let sessionID, let hostID, _, _, _, let isLive, _) where isLive:
            await startStructuredSessionStream(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                generation: capturedGen
            )
        default:
            break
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
    }

    public func removeAttachment(id: UUID) {
        stagedAttachments.removeAll { $0.id == id }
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

    // MARK: - Send Message / Prompt

    public func sendDraft(profile: ServerProfile?) async {
        guard !isLocked,
              AppLockPolicy.allowsFastPathNetworkActivity(isLocked: isLocked),
              let profile,
              let target else {
            return
        }
        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentsToSend = stagedAttachments
        guard !text.isEmpty || !attachmentsToSend.isEmpty else { return }

        let capturedGen = stateGeneration
        isSending = true
        errorMessage = nil

        // Upload staged attachments first via `POST [/h/<hostId>]/api/attachments`.
        var uploadedIDs: [String] = []
        for attachment in attachmentsToSend {
            do {
                let attID = try await service.uploadAttachment(
                    profile: profile,
                    hostID: target.hostID,
                    fileName: attachment.fileName,
                    mimeType: attachment.mimeType,
                    data: attachment.data
                )
                guard !isLocked, stateGeneration == capturedGen else { return }
                uploadedIDs.append(attID)
            } catch let err as NativeChatError where err == .unauthorized {
                guard !isLocked, stateGeneration == capturedGen else { return }
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
                return
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                isSending = false
                errorMessage = "Attachment upload failed: \(error.localizedDescription)"
                return
            }
        }

        // Clear composer immediately once attachments are ready to send.
        draftText = ""
        stagedAttachments = []

        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            if isStreaming || !pendingApprovals.isEmpty {
                // Steering / queueing on a busy or approval-parked Pocket Agent chat (PA-122).
                do {
                    let count = try await service.queuePlannerMessage(
                        profile: profile,
                        chatID: chatID,
                        hostID: hostID,
                        content: text,
                        attachmentIDs: uploadedIDs
                    )
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    queuedPromptCount = count
                    isSending = false
                } catch let err as NativeChatError where err == .unauthorized {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    clearAll()
                    requiresWebLogin = true
                    onUnauthorized?()
                } catch {
                    guard !isLocked, stateGeneration == capturedGen else { return }
                    isSending = false
                    errorMessage = error.localizedDescription
                }
                return
            }

            isStreaming = true
            activePlannerPostStreams += 1
            activeTurnTask?.cancel()
            activeTurnTask = Task { @MainActor [weak self] in
                guard let self else { return }
                defer {
                    if self.stateGeneration == capturedGen {
                        self.activePlannerPostStreams = max(0, self.activePlannerPostStreams - 1)
                        self.isSending = false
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
                        await consumer.value
                    } catch {
                        continuation.finish()
                        await consumer.value
                        throw error
                    }
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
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
                    if let count = try? await self.service.queuePlannerMessage(
                        profile: profile,
                        chatID: chatID,
                        hostID: hostID,
                        content: text,
                        attachmentIDs: uploadedIDs
                    ) {
                        self.queuedPromptCount = count
                    } else {
                        self.errorMessage = err.errorDescription
                    }
                } catch {
                    guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                    self.finishAnyOpenStreamingMessage()
                    self.isStreaming = false
                    self.errorMessage = error.localizedDescription
                }
            }

        case .codingSession:
            guard let socket = structuredSocket else {
                isSending = false
                errorMessage = "Session stream is not connected. Open Full View to continue."
                return
            }
            do {
                try await socket.sendPrompt(text: text, attachmentIDs: uploadedIDs)
                guard !isLocked, stateGeneration == capturedGen else { return }
                isStreaming = true
                isSending = false
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return }
                isSending = false
                errorMessage = error.localizedDescription
            }

        case .conversation:
            isSending = false
            errorMessage = "Finished transcript — tap Full View to resume."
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
        case .conversation:
            break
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
            } catch let err as NativeChatError where Self.isRequiresInApp(err) {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                onRequiresFullView?(target.fullWebHashRoute)
                return false
            } catch {
                guard !isLocked, stateGeneration == capturedGen else { return false }
                errorMessage = error.localizedDescription
                return false
            }

        case .conversation:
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

        switch event {
        case .userPrompt(let id, let text, let attachmentNames):
            finishAnyOpenStreamingMessage()
            timeline.append(.message(
                id: id,
                role: .user,
                text: text,
                attachmentNames: attachmentNames,
                isStreaming: false,
                isInterim: false
            ))
            if source != .history {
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

        case .toolUse(let id, let name, let summary, let filePath, let inputPreview):
            finishAnyOpenStreamingMessage()
            timeline.append(.toolCall(NativeChatToolCallItem(
                id: id,
                name: name,
                summary: summary,
                filePath: filePath,
                status: source == .history ? .ok : .running,
                inputPreview: inputPreview
            )))
            streamTick &+= 1

        case .toolResult(_, let toolUseID, let content, let truncated, let isError):
            if let idx = timeline.lastIndex(where: {
                if case .toolCall(let tool) = $0 { return tool.id == toolUseID }
                return false
            }), case .toolCall(var tool) = timeline[idx] {
                tool.status = isError ? .error : .ok
                tool.outputPreview = content
                tool.truncated = truncated
                timeline[idx] = .toolCall(tool)
            }
            streamTick &+= 1

        case .permissionRequest(let req):
            finishAnyOpenStreamingMessage()
            if !pendingApprovals.contains(where: { $0.id == req.id }) {
                pendingApprovals.append(req)
                if source != .history {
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

        case .turnComplete(let isError, let durationMs, let inputTokens, let outputTokens, let costUsd, _):
            finishAnyOpenStreamingMessage()
            isStreaming = false
            let stats = NativeChatTurnStats(
                durationMs: durationMs,
                inputTokens: inputTokens,
                outputTokens: outputTokens,
                costUsd: costUsd,
                isError: isError
            )
            if stats.compactLabel != nil || isError {
                timeline.append(.turnFooter(id: UUID().uuidString, stats: stats))
            }
            if source != .history {
                onApprovalHaptic?(isError ? .error : .success)
            }
            streamTick &+= 1

        case .notice(let level, let text):
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            timeline.append(.notice(id: UUID().uuidString, level: level, text: text))
            streamTick &+= 1

        case .commandOutput(let id, let text):
            timeline.append(.notice(id: id, level: "info", text: text))
            streamTick &+= 1

        case .contextCompaction(let id, _, let before, let after):
            timeline.append(.notice(
                id: id,
                level: "info",
                text: "Context compacted (\(before) → \(after) tokens)."
            ))
            streamTick &+= 1

        case .browserHelpRequest(let id, _, let reason):
            timeline.append(.notice(
                id: id,
                level: "warn",
                text: "Browser input needed: \(reason) (Open Full View)"
            ))
            streamTick &+= 1

        case .browserHelpResolved:
            break

        case .promptQueue(let count):
            queuedPromptCount = max(0, count)

        case .unknown:
            break
        }
    }

    // MARK: - Structured WS Frame Handling

    public func applyStructuredWSFrame(_ frame: NativeStructuredWSFrame) {
        guard !isLocked else { return }
        switch frame {
        case .attached(let status, let busy, let epoch, let replayEvents, let pending):
            isConnectedStream = true
            sessionIsLive = (status == "running" || status == "starting")
            isStreaming = busy
            if let epoch { lastStructuredEpoch = epoch }
            for entry in replayEvents {
                lastStructuredSeq = max(lastStructuredSeq, entry.seq)
                applyEvent(entry.event, source: .structuredWS)
            }
            for req in pending where !pendingApprovals.contains(where: { $0.id == req.id }) {
                pendingApprovals.append(req)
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
            finishAnyOpenStreamingMessage()

        case .error(let code, let message):
            if code == "unauthorized" {
                clearAll()
                requiresWebLogin = true
                onUnauthorized?()
            } else if code == "session_ended" || code == "terminated" {
                sessionIsLive = false
                isStreaming = false
            } else {
                errorMessage = message
            }

        case .promptQueued(_, let position):
            queuedPromptCount = max(queuedPromptCount, position)

        case .promptReleased:
            queuedPromptCount = max(0, queuedPromptCount - 1)

        case .pong, .unknown:
            break
        }
    }

    // MARK: - Private Stream Management

    private func startPlannerObserver(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        generation: UInt64
    ) {
        observerTask?.cancel()
        observerTask = Task { @MainActor [weak self] in
            guard let self else { return }
            self.isConnectedStream = true
            do {
                try await self.service.subscribePlannerEvents(
                    profile: profile,
                    chatID: chatID,
                    hostID: hostID,
                    onEvent: { [weak self] event in
                        Task { @MainActor [weak self] in
                            guard let self, !self.isLocked, self.stateGeneration == generation else { return }
                            self.applyEvent(event, source: .observer)
                        }
                    }
                )
            } catch let err as NativeChatError where err == .unauthorized {
                guard !self.isLocked, self.stateGeneration == generation else { return }
                self.clearAll()
                self.requiresWebLogin = true
                self.onUnauthorized?()
            } catch {
                guard !self.isLocked, self.stateGeneration == generation else { return }
                self.isConnectedStream = false
            }
        }
    }

    private func startStructuredSessionStream(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        generation: UInt64
    ) async {
        do {
            let socket = try await service.connectStructuredSession(
                profile: profile,
                sessionID: sessionID,
                hostID: hostID,
                afterSeq: lastStructuredSeq > 0 ? lastStructuredSeq : nil,
                epoch: lastStructuredEpoch,
                onFrame: { [weak self] frame in
                    Task { @MainActor [weak self] in
                        guard let self, !self.isLocked, self.stateGeneration == generation else { return }
                        self.applyStructuredWSFrame(frame)
                    }
                },
                onClosed: { [weak self] err in
                    Task { @MainActor [weak self] in
                        guard let self, !self.isLocked, self.stateGeneration == generation else { return }
                        self.isConnectedStream = false
                        self.structuredSocket = nil
                        if let err {
                            if err == .unauthorized {
                                self.clearAll()
                                self.requiresWebLogin = true
                                self.onUnauthorized?()
                            } else {
                                self.errorMessage = err.errorDescription
                            }
                        }
                    }
                }
            )
            guard !isLocked, stateGeneration == generation else {
                socket.close()
                return
            }
            structuredSocket = socket
        } catch let err as NativeChatError where err == .unauthorized {
            guard !isLocked, stateGeneration == generation else { return }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == generation else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func teardownActiveStreams() {
        observerTask?.cancel()
        observerTask = nil
        activeTurnTask?.cancel()
        activeTurnTask = nil
        structuredSocket?.close()
        structuredSocket = nil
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
}
