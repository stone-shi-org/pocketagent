import Foundation

// MARK: - Native Streaming Chat Models & Protocol Parsing (PA-361)

/// Current PocketAgent WebSocket wire protocol version (`packages/protocol/src/ws.ts`).
public enum NativeChatProtocolConstants {
    public static let wsProtocolVersion = 21
    public static let wsCloseProtocolMismatch = 4001
    public static let wsCloseUnauthorized = 4003
    /// Maximum incoming WebSocket message size for structured coding sessions.
    /// The server replays history in a single `attached` frame whose `EventBuffer`
    /// defaults to 16 MiB and is configurable up to 64 MiB (`OUTPUT_BUFFER_BYTES`
    /// in `apps/server/src/config/index.ts`). Add 8 MiB headroom for the outer JSON
    /// envelope, `SessionInfo`, and `pendingPermissions` so large sessions never
    /// fail with `URLSessionWebSocketTask`'s 1 MiB default limit.
    public static let wsMaxMessageBytes = 72 * 1024 * 1024
    public static let maxInputPreviewChars = 480
    /// Maximum command/tool-input characters rendered inline inside an Approval Card
    /// (16 KiB). Inputs longer than this are flagged `isInputTruncated = true`, which
    /// strictly disables inline Allow / Allow Globally and offers only Deny + Full View.
    public static let maxApprovalInputChars = 16_384
    public static let maxToolOutputPreviewChars = 4_000
}

public enum NativeChatError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case notFound(String)
    case busy(String)
    case requiresInApp(String)
    case protocolMismatch(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to open chat."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to continue."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .notFound(let msg):
            return msg.isEmpty ? "This chat or session no longer exists." : msg
        case .busy(let msg):
            return msg.isEmpty ? "A turn is already in flight." : msg
        case .requiresInApp(let msg):
            return msg.isEmpty ? "Open Full View to answer this interactive prompt." : msg
        case .protocolMismatch(let msg):
            return msg.isEmpty ? "Server protocol version mismatch — open Full View to continue." : msg
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Connection interrupted." : msg
        }
    }
}

/// Pending tool approval surfaced inline inside `NativeChatView`.
/// Never auto-approves; carries no expiration timer.
public struct NativeChatApprovalRequest: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let toolName: String
    public let title: String
    public let displayName: String?
    public let filePath: String?
    public let reason: String?
    public let inputSummary: String?
    /// True when the command/tool input was truncated beyond `maxApprovalInputChars`
    /// (or flagged truncated by the server). When true, inline Allow / Allow for Session /
    /// Allow for Agent / Allow Globally MUST be disabled so a hidden tail is never
    /// approved unseen; only Deny and Open Full View remain available.
    public let isInputTruncated: Bool
    /// Total character length of the formatted input before truncation (if known).
    public let inputTotalChars: Int?
    public let canAllowForSession: Bool
    public let hasQuestions: Bool
    /// Parsed multiple-choice questions for `AskUserQuestion` permission prompts (PA-439).
    public let questions: [NativeChatQuestionItem]
    /// Pocket Agent remember scopes (`["workspace", "global"]`, `["workspace"]`, or `[]`).
    public let rememberScopes: [String]
    /// False when the approval payload omitted or failed to load its command/tool input.
    /// Fail-closed: inline Allow stays disabled whenever `isInputLoaded == false`.
    public let isInputLoaded: Bool

    public init(
        id: String,
        toolName: String,
        title: String,
        displayName: String? = nil,
        filePath: String? = nil,
        reason: String? = nil,
        inputSummary: String? = nil,
        isInputTruncated: Bool = false,
        inputTotalChars: Int? = nil,
        canAllowForSession: Bool = false,
        hasQuestions: Bool = false,
        questions: [NativeChatQuestionItem] = [],
        rememberScopes: [String] = [],
        isInputLoaded: Bool = true
    ) {
        self.id = id
        self.toolName = toolName
        self.title = title
        self.displayName = displayName
        self.filePath = filePath
        self.reason = reason
        self.inputSummary = inputSummary
        self.isInputTruncated = isInputTruncated
        self.inputTotalChars = inputTotalChars
        self.canAllowForSession = canAllowForSession
        self.questions = questions
        self.hasQuestions = hasQuestions || !questions.isEmpty
        self.rememberScopes = rememberScopes
        self.isInputLoaded = isInputLoaded
    }

    /// True only when the complete tool input was loaded and is inspectable inline
    /// (not unloaded, not truncated, and not an interactive multi-question prompt).
    /// Never auto-approves.
    public var allowsInlineApproval: Bool {
        isInputLoaded && !hasQuestions && !isInputTruncated
    }
}

/// Explicit human approval choice for an inline Approval Card.
public enum NativeChatApprovalChoice: String, Equatable, Hashable, Sendable {
    case allowOnce
    case allowSession
    case allowWorkspace
    case allowGlobal
    case deny

    public func plannerWireValue() -> String {
        switch self {
        case .allowOnce, .allowSession:
            return "allow_once"
        case .allowWorkspace:
            return "allow_workspace"
        case .allowGlobal:
            return "allow_global"
        case .deny:
            return "deny"
        }
    }

    public func sessionWireValue() -> String {
        switch self {
        case .allowOnce, .allowWorkspace, .allowGlobal:
            return "allow"
        case .allowSession:
            return "allow_session"
        case .deny:
            return "deny"
        }
    }
}

/// Normalized PocketAgent `AgentEvent` (`packages/protocol/src/agent-events.ts`).
/// Unknown future event kinds decode cleanly as `.unknown` rather than throwing.
public enum NativeChatEvent: Equatable, Sendable {
    case sessionStarted(agentSessionID: String?, model: String?, cwd: String?, permissionMode: String?)
    case userPrompt(
        id: String,
        text: String,
        attachmentNames: [String],
        hasImage: Bool = false,
        image: NativeInlineImageData? = nil
    )
    case text(id: String, text: String, interim: Bool)
    case textDelta(id: String, text: String)
    case thinking(id: String, text: String)
    case thinkingDelta(id: String, text: String)
    case toolUse(
        id: String,
        name: String,
        summary: String,
        filePath: String?,
        inputPreview: String?,
        fileMutations: [NativeToolFileMutation] = []
    )
    case toolResult(
        id: String,
        toolUseID: String,
        content: String,
        truncated: Bool,
        isError: Bool,
        image: NativeInlineImageData? = nil
    )
    case permissionRequest(NativeChatApprovalRequest)
    case permissionResolved(id: String, decision: String, message: String?)
    case turnComplete(
        isError: Bool,
        durationMs: Int?,
        inputTokens: Int?,
        outputTokens: Int?,
        costUsd: Double?,
        completedAtMs: Int64?,
        turnID: String? = nil,
        suggestions: [String] = [],
        changedFiles: [NativeDocTurnChangedFile] = [],
        undone: Bool = false
    )
    case turnSuggestions(turnID: String, suggestions: [String])
    case promptSuggestion(suggestion: String)
    case notice(level: String, text: String)
    case commandOutput(id: String, text: String)
    case contextCompaction(
        id: String,
        summary: String,
        tokensBefore: Int,
        tokensAfter: Int,
        reason: String = "threshold"
    )
    case browserHelpRequest(id: String, browserID: String, reason: String)
    case browserHelpResolved(id: String, outcome: String)
    case promptQueue(prompts: [NativeQueuedPromptSummary])
    case commandsAvailable(commands: [NativeSlashCommandInfo])
    case modelsAvailable(models: [NativeChatModelInfo])
    case modelChanged(model: String)
    case effortChanged(effort: String?)
    case modesAvailable(modes: [NativeAgentModeInfo])
    case modeChanged(mode: String)
    case contextUsage(usedTokens: Int, contextWindow: Int)
    case rateLimit(NativeRateLimitInfo)
    case conversationReset(newConversationID: String)
    case pageDelta(NativeChatPageDeltaItem)
    case unknown(kind: String)

    /// Deduplication key shared across `GET /events` observer stream and `POST /messages`
    /// active turn stream (mirrors `eventKey()` in `PlannerChatPane.tsx`).
    public var deduplicationKey: String? {
        switch self {
        case .userPrompt(let id, _, _, _, _): return "user_prompt:\(id)"
        case .text(let id, _, _): return "text:\(id)"
        case .thinking(let id, _): return "thinking:\(id)"
        case .toolUse(let id, _, _, _, _, _): return "tool_use:\(id)"
        case .toolResult(let id, _, _, _, _, _): return "tool_result:\(id)"
        case .permissionRequest(let req): return "permission_request:\(req.id)"
        case .permissionResolved(let id, _, _): return "permission_resolved:\(id)"
        case .commandOutput(let id, _): return "command_output:\(id)"
        case .contextCompaction(let id, _, _, _, _): return "context_compaction:\(id)"
        case .browserHelpRequest(let id, _, _): return "browser_help_request:\(id)"
        case .browserHelpResolved(let id, _): return "browser_help_resolved:\(id)"
        case .pageDelta(let item): return "page_delta:\(item.id)"
        case .sessionStarted, .textDelta, .thinkingDelta, .turnComplete, .turnSuggestions,
             .promptSuggestion, .notice, .promptQueue, .commandsAvailable,
             .modelsAvailable, .modelChanged, .effortChanged, .modesAvailable, .modeChanged,
             .contextUsage, .rateLimit, .conversationReset, .unknown:
            return nil
        }
    }

    public var isStreamingDelta: Bool {
        switch self {
        case .textDelta, .thinkingDelta:
            return true
        default:
            return false
        }
    }
}

/// Decodes raw JSON objects into `NativeChatEvent` without crashing on unknown fields or kinds.
public enum NativeChatEventParser {
    public static func parse(data: Data) -> NativeChatEvent? {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        return parse(dictionary: raw)
    }

    public static func parseHistoryResponse(data: Data) throws -> [NativeChatEvent] {
        guard let raw = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid history JSON payload.")
        }
        guard let eventsArray = raw["events"] as? [[String: Any]] else {
            return []
        }
        return eventsArray.compactMap { parse(dictionary: $0) }
    }

    /// Parses `GET [/h/<hostId>]/api/conversations/:id/history`, preserving both the
    /// `conversation` metadata (cwd/title for native resume) and the transcript `events`.
    public static func parseConversationHistoryResponse(
        data: Data
    ) throws -> (conversation: NativeChatConversationMetadata?, events: [NativeChatEvent]) {
        guard let raw = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid conversation history JSON payload.")
        }
        let conv = (raw["conversation"] as? [String: Any]).flatMap(NativeChatConversationMetadata.parse(dictionary:))
        let eventsArray = raw["events"] as? [[String: Any]] ?? []
        return (conv, eventsArray.compactMap { parse(dictionary: $0) })
    }

    /// Parses `GET [/h/<hostId>]/api/sessions/:id/permissions` (`SessionPendingPermissionsResponse`).
    public static func parsePendingPermissionsResponse(data: Data) throws -> [NativeChatApprovalRequest] {
        guard let raw = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let permsArray = raw["permissions"] as? [[String: Any]] else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid pending permissions JSON payload.")
        }
        return permsArray.compactMap { entry in
            if case .permissionRequest(let req) = parse(dictionary: entry) {
                return req
            }
            return nil
        }
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatEvent? {
        guard let kind = raw["kind"] as? String else { return nil }
        switch kind {
        case "session_started":
            let agentSessionID = raw["agentSessionId"] as? String
            let model = raw["model"] as? String
            let cwd = raw["cwd"] as? String
            let permissionMode = raw["permissionMode"] as? String
            return .sessionStarted(
                agentSessionID: agentSessionID,
                model: model,
                cwd: cwd,
                permissionMode: permissionMode
            )

        case "user_prompt":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let text = (raw["text"] as? String) ?? ""
            let attachmentDicts = raw["attachments"] as? [[String: Any]] ?? []
            let names = attachmentDicts.compactMap { $0["name"] as? String }
            let imageDict = raw["image"] as? [String: Any]
            let parsedImage = NativeInlineImageData.parse(dictionary: imageDict)
            let hasImage = parsedImage != nil
                || ((imageDict?["data"] as? String).map { !$0.isEmpty } ?? false)
            return .userPrompt(
                id: id,
                text: text,
                attachmentNames: names,
                hasImage: hasImage,
                image: parsedImage
            )

        case "text":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let text = (raw["text"] as? String) ?? ""
            let interim = (raw["interim"] as? Bool) ?? false
            return .text(id: id, text: text, interim: interim)

        case "text_delta":
            let id = (raw["id"] as? String) ?? "stream"
            let text = (raw["text"] as? String) ?? ""
            return .textDelta(id: id, text: text)

        case "thinking":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let text = (raw["text"] as? String) ?? ""
            return .thinking(id: id, text: text)

        case "thinking_delta":
            let id = (raw["id"] as? String) ?? "thinking"
            let text = (raw["text"] as? String) ?? ""
            return .thinkingDelta(id: id, text: text)

        case "tool_use":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let name = (raw["name"] as? String) ?? "tool"
            let summary = (raw["summary"] as? String) ?? name
            let filePath = raw["filePath"] as? String
            let rawInputDict = raw["input"] as? [String: Any]
            let inputPreview = formatCompactJSON(raw["input"], maxChars: NativeChatProtocolConstants.maxInputPreviewChars)
            let fileMutations = NativeTurnChangedFilesExtractor.extractToolMutations(
                toolName: name,
                filePath: filePath,
                rawInput: rawInputDict
            )
            return .toolUse(
                id: id,
                name: name,
                summary: summary,
                filePath: filePath,
                inputPreview: inputPreview,
                fileMutations: fileMutations
            )

        case "tool_result":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let toolUseID = (raw["toolUseId"] as? String) ?? ""
            let content = truncateText(
                (raw["content"] as? String) ?? "",
                maxChars: NativeChatProtocolConstants.maxToolOutputPreviewChars
            )
            let truncated = (raw["truncated"] as? Bool) ?? false
            let isError = (raw["isError"] as? Bool) ?? false
            let image = NativeInlineImageData.parse(dictionary: raw["image"] as? [String: Any])
            return .toolResult(
                id: id,
                toolUseID: toolUseID,
                content: content,
                truncated: truncated,
                isError: isError,
                image: image
            )

        case "permission_request":
            guard let id = raw["id"] as? String else { return nil }
            let toolName = (raw["toolName"] as? String) ?? "tool"
            let title = (raw["title"] as? String) ?? "Approval needed for \(toolName)"
            let displayName = raw["displayName"] as? String
            let filePath = raw["filePath"] as? String
            let reason = raw["reason"] as? String
            let canAllowForSession = (raw["canAllowForSession"] as? Bool) ?? false
            let questionsArray = raw["questions"] as? [[String: Any]]
            let parsedQuestions = NativeChatQuestionItem.parseList(from: questionsArray)
            let hasQuestions = (questionsArray?.isEmpty == false) || !parsedQuestions.isEmpty
            let rememberScopes: [String]
            if let scopes = raw["rememberScopes"] as? [String] {
                rememberScopes = scopes
            } else {
                rememberScopes = ["workspace", "global"]
            }
            let rawInput = raw["input"]
            let formattedInput = Self.formatApprovalInput(
                rawInput,
                maxChars: NativeChatProtocolConstants.maxApprovalInputChars
            )
            let serverMarkedUnloaded = (raw["inputLoaded"] as? Bool == false)
            let inputLoaded: Bool = {
                if serverMarkedUnloaded { return false }
                guard let rawInput, !(rawInput is NSNull) else { return false }
                if let dict = rawInput as? [String: Any], dict.isEmpty {
                    // Explicitly empty `{}` object for zero-argument tools is loaded.
                    return true
                }
                return formattedInput.text != nil
            }()
            let serverMarkedTruncated = (raw["inputTruncated"] as? Bool == true)
                || (raw["truncated"] as? Bool == true)
            return .permissionRequest(NativeChatApprovalRequest(
                id: id,
                toolName: toolName,
                title: title,
                displayName: displayName,
                filePath: filePath,
                reason: reason,
                inputSummary: formattedInput.text,
                isInputTruncated: formattedInput.isTruncated || serverMarkedTruncated,
                inputTotalChars: formattedInput.totalChars,
                canAllowForSession: canAllowForSession,
                hasQuestions: hasQuestions,
                questions: parsedQuestions,
                rememberScopes: rememberScopes,
                isInputLoaded: inputLoaded
            ))

        case "permission_resolved":
            guard let id = raw["id"] as? String else { return nil }
            let decision = (raw["decision"] as? String) ?? "deny"
            let message = raw["message"] as? String
            return .permissionResolved(id: id, decision: decision, message: message)

        case "turn_complete":
            let isError = (raw["isError"] as? Bool) ?? false
            let durationMs = intValue(raw["durationMs"])
            let inputTokens = intValue(raw["inputTokens"])
            let outputTokens = intValue(raw["outputTokens"])
            let costUsd = doubleValue(raw["costUsd"])
            let completedAtMs = int64Value(raw["completedAt"])
            let turnID = (raw["turnId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let suggestions = (raw["suggestions"] as? [Any] ?? []).compactMap { entry -> String? in
                guard let s = entry as? String else { return nil }
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
            let rawChangedFiles = raw["changedFiles"] as? [[String: Any]] ?? []
            let changedFiles = rawChangedFiles.compactMap(NativeDocTurnChangedFile.parse(dictionary:))
            let undone = (raw["undone"] as? Bool) ?? false
            return .turnComplete(
                isError: isError,
                durationMs: durationMs,
                inputTokens: inputTokens,
                outputTokens: outputTokens,
                costUsd: costUsd,
                completedAtMs: completedAtMs,
                turnID: turnID,
                suggestions: suggestions,
                changedFiles: changedFiles,
                undone: undone
            )

        case "turn_suggestions":
            let turnID = (raw["turnId"] as? String) ?? ""
            let suggestions = (raw["suggestions"] as? [Any] ?? []).compactMap { entry -> String? in
                guard let s = entry as? String else { return nil }
                let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : trimmed
            }
            return .turnSuggestions(turnID: turnID, suggestions: suggestions)

        case "prompt_suggestion":
            let suggestion = ((raw["suggestion"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !suggestion.isEmpty else { return nil }
            return .promptSuggestion(suggestion: suggestion)

        case "notice":
            let level = (raw["level"] as? String) ?? "info"
            let text = (raw["text"] as? String) ?? ""
            return .notice(level: level, text: text)

        case "command_output":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let text = (raw["text"] as? String) ?? ""
            return .commandOutput(id: id, text: text)

        case "context_compaction":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let summary = (raw["summary"] as? String) ?? ""
            let tokensBefore = intValue(raw["tokensBefore"]) ?? 0
            let tokensAfter = intValue(raw["tokensAfter"]) ?? 0
            let reason = (raw["reason"] as? String) ?? "threshold"
            return .contextCompaction(
                id: id,
                summary: summary,
                tokensBefore: tokensBefore,
                tokensAfter: tokensAfter,
                reason: reason
            )

        case "browser_help_request":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let browserID = (raw["browserId"] as? String) ?? ""
            let reason = (raw["reason"] as? String) ?? "Browser input requested."
            return .browserHelpRequest(id: id, browserID: browserID, reason: reason)

        case "browser_help_resolved":
            let id = (raw["id"] as? String) ?? UUID().uuidString
            let outcome = (raw["outcome"] as? String) ?? "done"
            return .browserHelpResolved(id: id, outcome: outcome)

        case "prompt_queue":
            let rawPrompts = raw["prompts"] as? [[String: Any]] ?? []
            let parsed = rawPrompts.compactMap { NativeQueuedPromptSummary.parse(dictionary: $0) }
            return .promptQueue(prompts: parsed)

        case "commands_available":
            let rawCommands = raw["commands"] as? [[String: Any]] ?? []
            let commands = rawCommands.compactMap(NativeSlashCommandInfo.parse(dictionary:))
            return .commandsAvailable(commands: commands)

        case "models_available":
            let rawModels = raw["models"] as? [[String: Any]] ?? []
            let models = rawModels.compactMap(NativeChatModelInfo.parse(dictionary:))
            return .modelsAvailable(models: models)

        case "model_changed":
            guard let model = raw["model"] as? String, !model.isEmpty else { return nil }
            return .modelChanged(model: model)

        case "effort_changed":
            if let rawEffort = raw["effort"] as? String {
                let trimmed = rawEffort.trimmingCharacters(in: .whitespacesAndNewlines)
                return .effortChanged(effort: trimmed.isEmpty ? nil : trimmed)
            }
            return .effortChanged(effort: nil)

        case "modes_available":
            let rawModes = raw["modes"] as? [[String: Any]] ?? []
            let modes = rawModes.compactMap { entry -> NativeAgentModeInfo? in
                guard let id = entry["id"] as? String, !id.isEmpty else { return nil }
                let name = (entry["name"] as? String) ?? id
                let description = (entry["description"] as? String) ?? ""
                return NativeAgentModeInfo(id: id, name: name, description: description)
            }
            return .modesAvailable(modes: modes)

        case "mode_changed":
            guard let mode = raw["mode"] as? String, !mode.isEmpty else { return nil }
            return .modeChanged(mode: mode)

        case "context_usage":
            guard let usedTokens = intValue(raw["usedTokens"]),
                  let contextWindow = intValue(raw["contextWindow"]),
                  contextWindow > 0 else {
                return nil
            }
            return .contextUsage(usedTokens: max(0, usedTokens), contextWindow: contextWindow)

        case "rate_limit":
            guard let limit = NativeRateLimitInfo.parse(dictionary: raw) else { return nil }
            return .rateLimit(limit)

        case "conversation_reset":
            let newConversationID = (raw["newConversationId"] as? String) ?? ""
            return .conversationReset(newConversationID: newConversationID)

        case "page_delta":
            guard let parsed = NativeChatPageDeltaItem.parse(dictionary: raw) else { return nil }
            return .pageDelta(parsed)

        default:
            return .unknown(kind: kind)
        }
    }

    /// Formats an approval tool input up to `maxChars` (default 16 KiB) without
    /// dropping any keys, returning an explicit `isTruncated` flag whenever the
    /// rendered input exceeds `maxChars` so callers disable inline Allow actions.
    public static func formatApprovalInput(
        _ value: Any?,
        maxChars: Int = NativeChatProtocolConstants.maxApprovalInputChars
    ) -> (text: String?, isTruncated: Bool, totalChars: Int?) {
        guard let value, !(value is NSNull) else {
            return (nil, false, nil)
        }
        let fullText: String
        if let rawString = value as? String {
            fullText = rawString
        } else if let dict = value as? [String: Any] {
            guard !dict.isEmpty else { return (nil, false, nil) }
            if dict.count == 1,
               let singleCommand = (dict["command"] as? String) ?? (dict["cmd"] as? String) {
                fullText = singleCommand
            } else if JSONSerialization.isValidJSONObject(dict),
                      let data = try? JSONSerialization.data(
                          withJSONObject: dict,
                          options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
                      ),
                      let str = String(data: data, encoding: .utf8) {
                fullText = str
            } else {
                return (nil, false, nil)
            }
        } else if JSONSerialization.isValidJSONObject(value),
                  let data = try? JSONSerialization.data(
                      withJSONObject: value,
                      options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
                  ),
                  let str = String(data: data, encoding: .utf8) {
            fullText = str
        } else {
            return (nil, false, nil)
        }

        guard !fullText.isEmpty else { return (nil, false, nil) }
        let total = fullText.count
        let clampedLimit = max(1, maxChars)
        if total > clampedLimit {
            return (String(fullText.prefix(clampedLimit)) + "…", true, total)
        }
        return (fullText, false, total)
    }

    private static func formatCompactJSON(_ value: Any?, maxChars: Int) -> String? {
        guard let value, !(value is NSNull) else { return nil }
        if let dict = value as? [String: Any], dict.isEmpty { return nil }
        guard JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return truncateText(str, maxChars: maxChars)
    }

    private static func truncateText(_ raw: String, maxChars: Int) -> String {
        guard raw.count > maxChars else { return raw }
        return String(raw.prefix(maxChars)) + "…"
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let n = value as? Int { return n }
        if let n = value as? NSNumber { return n.intValue }
        return nil
    }

    private static func int64Value(_ value: Any?) -> Int64? {
        if let n = value as? Int64 { return n }
        if let n = value as? Int { return Int64(n) }
        if let n = value as? NSNumber { return n.int64Value }
        return nil
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        return nil
    }
}

// MARK: - SSE Frame Parser (Resilient Line-Based & Multi-Line `data:` Decoder)

/// Pure Foundation SSE frame accumulator matching `apps/server/src/routes/sse.ts`
/// (`data: <json>\n\n`, `: ping\n\n` heartbeats, and multi-line `data:` continuation).
public struct NativeChatSSEParser: Sendable {
    private var dataLines: [String] = []

    public init() {}

    /// Feeds one line (without trailing newline). Returns a decoded `NativeChatEvent`
    /// when a complete frame terminates on a blank line (or single-line JSON `data:` frame).
    public mutating func feedLine(_ rawLine: String) -> NativeChatEvent? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            // SSE heartbeat / comment frame (`: ping`).
            return nil
        }
        if line.hasPrefix("data:") {
            var value = String(line.dropFirst(5))
            if value.hasPrefix(" ") {
                value.removeFirst()
            }
            dataLines.append(value)
            // Fast-path: PocketAgent emits single-line `data: {...}` JSON frames.
            // If `URLSession.AsyncBytes.lines` elides empty separator lines, flush
            // complete JSON frames immediately so streaming stays 120 Hz responsive.
            if dataLines.count == 1,
               let data = value.data(using: .utf8),
               let parsed = NativeChatEventParser.parse(data: data) {
                dataLines.removeAll(keepingCapacity: true)
                return parsed
            }
        }
        return nil
    }

    /// Flushes any accumulated multi-line `data:` payload.
    public mutating func flush() -> NativeChatEvent? {
        guard !dataLines.isEmpty else { return nil }
        let joined = dataLines.joined(separator: "\n")
        dataLines.removeAll(keepingCapacity: true)
        guard let data = joined.data(using: .utf8) else { return nil }
        return NativeChatEventParser.parse(data: data)
    }
}

// MARK: - Structured Coding Session WebSocket Frame Parser

public struct SequencedNativeChatEvent: Equatable, Sendable {
    public let seq: Int
    public let event: NativeChatEvent

    public init(seq: Int, event: NativeChatEvent) {
        self.seq = seq
        self.event = event
    }
}

/// Decoded `ServerMessage` frames from `GET [/h/<hostId>]/api/ws?v=21`
/// (`packages/protocol/src/ws.ts`).
public enum NativeStructuredWSFrame: Equatable, Sendable {
    case attached(
        status: String,
        busy: Bool,
        epoch: String?,
        replayEvents: [SequencedNativeChatEvent],
        pendingPermissions: [NativeChatApprovalRequest],
        replayTruncated: Bool = false
    )
    case agentEvent(seq: Int, event: NativeChatEvent)
    case status(status: String, busy: Bool?)
    case exit(exitCode: Int?)
    case error(code: String, message: String)
    case promptQueued(
        promptID: String,
        position: Int,
        treeRoot: String = "",
        waitingForResume: Bool = false,
        failedReason: String? = nil,
        text: String? = nil
    )
    case promptReleased(promptID: String, reason: String)
    case sessionMetadata(NativeChatSessionMetadata)
    case pong
    case unknown(type: String)

    /// Extracts optional `SessionInfo` metadata from `"attached"` and `"status"` WS frames
    /// without changing the existing `.attached` / `.status` enum signatures.
    public static func parseSessionMetadata(text: String) -> NativeChatSessionMetadata? {
        guard let data = text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let type = raw["type"] as? String,
              type == "attached" || type == "status",
              let sessionDict = raw["session"] as? [String: Any] else {
            return nil
        }
        return NativeChatSessionMetadata.parse(dictionary: sessionDict)
    }

    public static func parse(text: String) -> NativeStructuredWSFrame? {
        guard let data = text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let type = raw["type"] as? String else {
            return nil
        }

        switch type {
        case "attached":
            let session = raw["session"] as? [String: Any] ?? [:]
            let status = (session["status"] as? String) ?? "running"
            let busy = (session["busy"] as? Bool) ?? false
            let epoch = session["epoch"] as? String

            var replayEvents: [SequencedNativeChatEvent] = []
            var replayTruncated = false
            if let agentReplay = raw["agentReplay"] as? [String: Any] {
                replayTruncated = (agentReplay["truncated"] as? Bool) ?? false
                if let rawEvents = agentReplay["events"] as? [[String: Any]] {
                    for entry in rawEvents {
                        let seq = (entry["seq"] as? Int) ?? 0
                        if let eventDict = entry["event"] as? [String: Any],
                           let parsed = NativeChatEventParser.parse(dictionary: eventDict) {
                            replayEvents.append(SequencedNativeChatEvent(seq: seq, event: parsed))
                        }
                    }
                }
            }

            var pending: [NativeChatApprovalRequest] = []
            if let rawPending = raw["pendingPermissions"] as? [[String: Any]] {
                for p in rawPending {
                    if case .permissionRequest(let req) = NativeChatEventParser.parse(dictionary: p) {
                        pending.append(req)
                    }
                }
            }
            return .attached(
                status: status,
                busy: busy,
                epoch: epoch,
                replayEvents: replayEvents,
                pendingPermissions: pending,
                replayTruncated: replayTruncated
            )

        case "agent_event":
            let seq = (raw["seq"] as? Int) ?? 0
            guard let eventDict = raw["event"] as? [String: Any],
                  let event = NativeChatEventParser.parse(dictionary: eventDict) else {
                return nil
            }
            return .agentEvent(seq: seq, event: event)

        case "status":
            let status = (raw["status"] as? String) ?? "running"
            let session = raw["session"] as? [String: Any]
            let busy = session?["busy"] as? Bool
            return .status(status: status, busy: busy)

        case "exit":
            let code = raw["exitCode"] as? Int
            return .exit(exitCode: code)

        case "error":
            let code = (raw["code"] as? String) ?? "internal"
            let message = (raw["message"] as? String) ?? "Session error."
            return .error(code: code, message: message)

        case "prompt_queued":
            let promptID = (raw["promptId"] as? String) ?? ""
            let position = (raw["position"] as? Int) ?? 1
            let treeRoot = (raw["treeRoot"] as? String) ?? ""
            let waitingForResume = (raw["waitingForResume"] as? Bool) ?? false
            let failedReason = raw["failedReason"] as? String
            let text = raw["text"] as? String
            return .promptQueued(
                promptID: promptID,
                position: position,
                treeRoot: treeRoot,
                waitingForResume: waitingForResume,
                failedReason: failedReason,
                text: text
            )

        case "prompt_released":
            let promptID = (raw["promptId"] as? String) ?? ""
            let reason = (raw["reason"] as? String) ?? "sent"
            return .promptReleased(promptID: promptID, reason: reason)

        case "pong":
            return .pong

        default:
            return .unknown(type: type)
        }
    }
}

// MARK: - Pure Request & WebSocket Frame Builders

public enum NativeChatRequestBuilder {
    public static func plannerHistoryRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/history",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerEventsRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/events",
            accept: "text/event-stream",
            cookieHeader: cookieHeader,
            timeout: 300
        )
    }

    public static func plannerSendMessageRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        content: String,
        attachmentIDs: [String] = [],
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        struct Body: Encodable {
            let content: String
            let attachments: [String]?
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/messages",
            body: Body(content: content, attachments: attachmentIDs.isEmpty ? nil : attachmentIDs),
            accept: "text/event-stream, application/json",
            cookieHeader: cookieHeader,
            timeout: 300
        )
    }

    public static func plannerChatDetailRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerCancelQueuedPromptRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        promptID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID),
              NativeChromeValidator.isValidOpaqueID(promptID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encChat = AttentionInboxRequestBuilder.encodeSegment(chatID)
        let encPrompt = AttentionInboxRequestBuilder.encodeSegment(promptID)
        return makeDelete(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(encChat)/queue/\(encPrompt)",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func sessionCancelQueuedPromptRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        promptID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              NativeChromeValidator.isValidOpaqueID(promptID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encSess = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        let encPrompt = AttentionInboxRequestBuilder.encodeSegment(promptID)
        return makeDelete(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(encSess)/queued-prompts/\(encPrompt)",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerQueuePromptRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        content: String,
        attachmentIDs: [String] = [],
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        struct Body: Encodable {
            let content: String
            let attachments: [String]?
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/queue",
            body: Body(content: content, attachments: attachmentIDs.isEmpty ? nil : attachmentIDs),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerResolveApprovalRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID),
              NativeChromeValidator.isValidOpaqueID(approvalID) else { return nil }
        struct Body: Encodable {
            let decision: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encChat = AttentionInboxRequestBuilder.encodeSegment(chatID)
        let encApproval = AttentionInboxRequestBuilder.encodeSegment(approvalID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(encChat)/approvals/\(encApproval)",
            body: Body(decision: choice.plannerWireValue()),
            accept: "text/event-stream, application/json",
            cookieHeader: cookieHeader,
            timeout: 300
        )
    }

    public static func sessionHistoryRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(enc)/history",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func sessionPermissionsRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(enc)/permissions",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func conversationHistoryRequest(
        baseURLString: String,
        hostID: String?,
        conversationID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard !conversationID.isEmpty,
              !conversationID.contains("/"),
              !conversationID.contains("..") else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(conversationID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/conversations/\(enc)/history",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func sessionPermissionRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        requestID: String,
        choice: NativeChatApprovalChoice,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              NativeChromeValidator.isValidOpaqueID(requestID) else { return nil }
        struct Body: Encodable {
            let decision: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encSess = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        let encReq = AttentionInboxRequestBuilder.encodeSegment(requestID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(encSess)/permissions/\(encReq)",
            body: Body(decision: choice.sessionWireValue()),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func sessionWebSocketRequest(
        baseURLString: String,
        hostID: String?,
        protocolVersion: Int = NativeChatProtocolConstants.wsProtocolVersion,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              var components = URLComponents(string: normalized) else {
            return nil
        }
        if components.scheme?.lowercased() == "https" {
            components.scheme = "wss"
        } else if components.scheme?.lowercased() == "http" {
            components.scheme = "ws"
        } else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        components.percentEncodedPath = "\(components.percentEncodedPath)\(prefix)/api/ws"
        components.queryItems = [URLQueryItem(name: "v", value: String(protocolVersion))]
        guard let url = components.url else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpShouldHandleCookies = false
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func encodeWSAttachFrame(
        sessionID: String,
        afterSeq: Int? = nil,
        epoch: String? = nil
    ) -> String? {
        var dict: [String: Any] = [
            "type": "attach",
            "sessionId": sessionID,
        ]
        if let afterSeq, afterSeq > 0 {
            dict["afterSeq"] = afterSeq
        }
        if let epoch, !epoch.isEmpty {
            dict["epoch"] = epoch
        }
        return encodeJSON(dict)
    }

    public static func encodeWSPromptFrame(
        sessionID: String,
        text: String,
        attachmentIDs: [String] = []
    ) -> String? {
        var dict: [String: Any] = [
            "type": "prompt",
            "sessionId": sessionID,
            "text": text,
        ]
        if !attachmentIDs.isEmpty {
            dict["attachments"] = attachmentIDs
        }
        return encodeJSON(dict)
    }

    public static func encodeWSPermissionFrame(
        sessionID: String,
        requestID: String,
        choice: NativeChatApprovalChoice,
        message: String? = nil,
        answer: NativeChatQuestionAnswer? = nil
    ) -> String? {
        var dict: [String: Any] = [
            "type": "permission",
            "sessionId": sessionID,
            "requestId": requestID,
            "decision": choice.sessionWireValue(),
        ]
        if let message {
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                dict["message"] = String(trimmed.prefix(2000))
            }
        }
        if let answer {
            dict["answer"] = answer.wireDictionary()
        }
        return encodeJSON(dict)
    }

    public static func encodeWSInterruptFrame(sessionID: String) -> String? {
        encodeJSON([
            "type": "interrupt",
            "sessionId": sessionID,
        ])
    }

    public static func encodeWSSetModelFrame(sessionID: String, model: String) -> String? {
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 200 else { return nil }
        return encodeJSON([
            "type": "model",
            "sessionId": sessionID,
            "model": trimmed,
        ])
    }

    public static func encodeWSSetEffortFrame(sessionID: String, effort: String?) -> String? {
        let wireEffort: Any
        if let effort {
            let trimmed = effort.trimmingCharacters(in: .whitespacesAndNewlines)
            wireEffort = trimmed.isEmpty ? NSNull() : trimmed
        } else {
            wireEffort = NSNull()
        }
        return encodeJSON([
            "type": "effort",
            "sessionId": sessionID,
            "effort": wireEffort,
        ])
    }

    public static func encodeWSLocalCommandFrame(
        sessionID: String,
        name: String,
        args: String
    ) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }
        return encodeJSON([
            "type": "local_command",
            "sessionId": sessionID,
            "name": trimmed,
            "args": args,
        ])
    }

    public static func encodeWSSetModeFrame(sessionID: String, mode: String) -> String? {
        let trimmed = mode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 64 else { return nil }
        return encodeJSON([
            "type": "mode",
            "sessionId": sessionID,
            "mode": trimmed,
        ])
    }

    public static func sessionDetailRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(enc)",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func sessionArtifactsRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(enc)/artifacts",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func sessionContinueAfterLimitRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        struct EmptyBody: Encodable {}
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions/\(enc)/continue-after-limit",
            body: EmptyBody(),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func browserScopeRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String? = nil,
        plannerChatID: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        let query: String
        if let sessionID, NativeChromeValidator.isValidOpaqueID(sessionID) {
            query = "sessionId=\(AttentionInboxRequestBuilder.encodeQueryValue(sessionID))"
        } else if let plannerChatID, NativeChromeValidator.isValidOpaqueID(plannerChatID) {
            query = "plannerChatId=\(AttentionInboxRequestBuilder.encodeQueryValue(plannerChatID))"
        } else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers/scope?\(query)",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerArtifactsRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/artifacts",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerSubagentsRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/subagents",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerUpdateDocWorkspaceRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        docWorkspaceID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        if let docWorkspaceID, !OfflineNoteRequestValidator.isValidOpaqueID(docWorkspaceID) {
            return nil
        }
        struct PatchBody: Encodable {
            let docWorkspaceId: String?
            enum CodingKeys: String, CodingKey { case docWorkspaceId }
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let docWorkspaceId {
                    try container.encode(docWorkspaceId, forKey: .docWorkspaceId)
                } else {
                    try container.encodeNil(forKey: .docWorkspaceId)
                }
            }
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeJSONPatch(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)",
            body: PatchBody(docWorkspaceId: docWorkspaceID),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func createDocWorkspaceRequest(
        baseURLString: String,
        hostID: String?,
        path: String,
        createPath: Bool = false,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= 4096 else { return nil }
        struct Body: Encodable {
            let path: String
            let createPath: Bool?
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces",
            body: Body(path: trimmed, createPath: createPath ? true : nil),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func browseDirectoryRequest(
        baseURLString: String,
        hostID: String?,
        path: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let query: String
        if let path, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query = "?path=\(AttentionInboxRequestBuilder.encodeQueryValue(path))"
        } else {
            query = ""
        }
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browse\(query)",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerWorkspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/workspaces",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func geminiLiveSettingsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/gemini-live",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func docWorkspacesListRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func docWorkspaceFilesRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(workspaceID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(workspaceID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(enc)/files",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func agentCommandsRequest(
        baseURLString: String,
        hostID: String?,
        agentID: String,
        cwd: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedAgent = agentID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedAgent.isEmpty,
              !trimmedAgent.contains("/"),
              !trimmedAgent.contains("..") else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encAgent = AttentionInboxRequestBuilder.encodeSegment(trimmedAgent)
        let query: String
        if let cwd, !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query = "?cwd=\(AttentionInboxRequestBuilder.encodeQueryValue(cwd))"
        } else {
            query = ""
        }
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/agents/\(encAgent)/commands\(query)",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func agentsListRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/agents",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerModelsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/models",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerProvidersRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/providers",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func plannerUpdateSettingsRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        patch: NativePlannerChatSettingsPatch,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeJSONPatch(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)",
            body: patch,
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerClearHistoryRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeDelete(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/history",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func plannerCompactRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        focus: String?,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        struct CompactBody: Encodable {
            let focus: String?
            enum CodingKeys: String, CodingKey { case focus }
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let focus, !focus.isEmpty {
                    try container.encode(focus, forKey: .focus)
                } else {
                    try container.encodeNil(forKey: .focus)
                }
            }
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(chatID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(enc)/compact",
            body: CompactBody(focus: focus),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 120
        )
    }

    public static func mcpRegistriesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/mcp-registries",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    public static func resumeSessionRequest(
        baseURLString: String,
        hostID: String?,
        payload: NativeResumeSessionRequestPayload,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions",
            body: payload,
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    public static func encodeWSQueuedPromptActionFrame(
        sessionID: String,
        promptID: String,
        action: String
    ) -> String? {
        guard action == "cancel" || action == "force",
              NativeChromeValidator.isValidOpaqueID(promptID) else { return nil }
        return encodeJSON([
            "type": "queued_prompt",
            "sessionId": sessionID,
            "promptId": promptID,
            "action": action,
        ])
    }

    /// `POST [/h/<hostId>]/api/planner/chats/:id/turns/:turnId/undo` (PA-441 Part 1).
    public static func plannerUndoTurnRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        turnID: String,
        confirm: Bool = false,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedTurn = turnID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NativeChromeValidator.isValidOpaqueID(chatID),
              !trimmedTurn.isEmpty,
              !trimmedTurn.contains("/"),
              !trimmedTurn.contains("..") else {
            return nil
        }
        struct Body: Encodable {
            let confirm: Bool?
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encChat = AttentionInboxRequestBuilder.encodeSegment(chatID)
        let encTurn = AttentionInboxRequestBuilder.encodeSegment(trimmedTurn)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(encChat)/turns/\(encTurn)/undo",
            body: Body(confirm: confirm ? true : nil),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    // MARK: - Prompt History & Inline Autocomplete Requests (PA-460)

    private static func appendQueryParam(_ name: String, value: String?, to items: inout [String]) {
        guard let value, !value.isEmpty,
              let encoded = value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)?
                .replacingOccurrences(of: "&", with: "%26")
                .replacingOccurrences(of: "+", with: "%2B")
                .replacingOccurrences(of: "=", with: "%3D") else {
            return
        }
        items.append("\(name)=\(encoded)")
    }

    /// `GET [/h/<hostId>]/api/prompt-history?...` (PA-242 / PA-460).
    public static func promptHistoryListRequest(
        baseURLString: String,
        hostID: String?,
        target: NativePromptHistoryScopeTarget,
        cookieHeader: String
    ) -> URLRequest? {
        guard !target.isEmpty else { return nil }
        var queryItems: [String] = []
        if let scope = target.scope, !scope.isEmpty {
            appendQueryParam("scope", value: scope, to: &queryItems)
        } else {
            appendQueryParam("sessionId", value: target.sessionID, to: &queryItems)
            appendQueryParam("chatId", value: target.chatID, to: &queryItems)
            appendQueryParam("projectPath", value: target.projectPath, to: &queryItems)
        }
        guard !queryItems.isEmpty else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/prompt-history?\(queryItems.joined(separator: "&"))",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `POST [/h/<hostId>]/api/prompt-history` (PA-242 / PA-460).
    public static func recordPromptHistoryRequest(
        baseURLString: String,
        hostID: String?,
        target: NativePromptHistoryScopeTarget,
        text: String,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !target.isEmpty else { return nil }
        struct Body: Encodable {
            let scope: String?
            let sessionId: String?
            let chatId: String?
            let projectPath: String?
            let text: String
        }
        let body = Body(
            scope: target.scope,
            sessionId: target.scope == nil ? target.sessionID : nil,
            chatId: target.scope == nil ? target.chatID : nil,
            projectPath: target.scope == nil ? target.projectPath : nil,
            text: trimmed
        )
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/prompt-history",
            body: body,
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `DELETE [/h/<hostId>]/api/prompt-history/:id` (PA-242 / PA-460).
    public static func deletePromptHistoryRequest(
        baseURLString: String,
        hostID: String?,
        entryID: Int64,
        cookieHeader: String
    ) -> URLRequest? {
        guard entryID > 0 else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeDelete(
            baseURLString: baseURLString,
            path: "\(prefix)/api/prompt-history/\(entryID)",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `GET [/h/<hostId>]/api/prompt-history/vocabulary?...` (PA-243 / PA-460).
    public static func promptVocabularyRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String?,
        projectPath: String?,
        cookieHeader: String
    ) -> URLRequest? {
        var queryItems: [String] = []
        if let sessionID, !sessionID.isEmpty {
            appendQueryParam("sessionId", value: sessionID, to: &queryItems)
        } else if let projectPath, !projectPath.isEmpty {
            appendQueryParam("projectPath", value: projectPath, to: &queryItems)
        } else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/prompt-history/vocabulary?\(queryItems.joined(separator: "&"))",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `GET [/h/<hostId>]/api/planner/settings` (PA-244 / PA-247 / PA-460).
    public static func plannerSettingsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/settings",
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `POST [/h/<hostId>]/api/complete` (PA-244 / PA-247 / PA-460).
    public static func completePromptRequest(
        baseURLString: String,
        hostID: String?,
        payload: NativePromptCompletionRequest,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/complete",
            body: payload,
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    /// `POST [/h/<hostId>]/api/autocomplete/metrics` (PA-246 / PA-460).
    public static func autocompleteMetricsRequest(
        baseURLString: String,
        hostID: String?,
        events: [NativeAutocompleteMetricEventInput],
        cookieHeader: String
    ) -> URLRequest? {
        guard !events.isEmpty else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/autocomplete/metrics",
            body: NativeAutocompleteMetricsBatchPayload(events: events),
            accept: "application/json",
            cookieHeader: cookieHeader,
            timeout: 15
        )
    }

    private static func makeDelete(
        baseURLString: String,
        path: String,
        cookieHeader: String,
        timeout: TimeInterval
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "DELETE"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func encodeJSON(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return str
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        accept: String,
        cookieHeader: String,
        timeout: TimeInterval
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue(accept, forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        accept: String,
        cookieHeader: String,
        timeout: TimeInterval
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(accept, forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    private static func makeJSONPatch<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        accept: String,
        cookieHeader: String,
        timeout: TimeInterval
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "PATCH"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(accept, forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }
}

// MARK: - Live Structured Session Connection Handle

public protocol NativeStructuredSessionSocket: AnyObject, Sendable {
    func sendPrompt(text: String, attachmentIDs: [String]) async throws
    func sendInterrupt() async throws
    func sendMode(_ modeID: String) async throws
    func sendModel(_ model: String) async throws
    func sendEffort(_ effort: String?) async throws
    func sendLocalCommand(name: String, args: String) async throws
    func sendPermission(
        requestID: String,
        choice: NativeChatApprovalChoice,
        message: String?,
        answer: NativeChatQuestionAnswer?
    ) async throws
    func sendQueuedPromptAction(promptID: String, action: String) async throws
    func close()
}

public extension NativeStructuredSessionSocket {
    func sendMode(_ modeID: String) async throws {}
    func sendModel(_ model: String) async throws {}
    func sendEffort(_ effort: String?) async throws {}
    func sendLocalCommand(name: String, args: String) async throws {}
    func sendPermission(
        requestID: String,
        choice: NativeChatApprovalChoice,
        message: String?,
        answer: NativeChatQuestionAnswer?
    ) async throws {}
    func sendQueuedPromptAction(promptID: String, action: String) async throws {}
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeChatService: Sendable {
    func fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async throws -> [NativeChatEvent]

    func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws

    func sendPlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String],
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws

    func queuePlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> Int

    func fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeQueuedPromptSummary]

    func queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> [NativeQueuedPromptSummary]

    func cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        promptID: String
    ) async throws

    func cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        promptID: String
    ) async throws

    func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws

    func interruptPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws

    func resolveSessionPermission(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        requestID: String,
        choice: NativeChatApprovalChoice
    ) async throws

    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket

    func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String

    func markRead(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async

    func fetchSessionDetail(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionMetadata?

    func stopSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws

    func scheduleContinueAfterLimit(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws

    func fetchSharedBrowserScope(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        plannerChatID: String?
    ) async throws -> NativeChatSharedBrowserScope?

    func fetchSessionArtifactsSummary(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionArtifactsSummary

    func fetchPlannerChatDetail(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> NativeChatPlannerMetadata?

    func fetchPlannerArtifactsCount(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> Int

    func fetchPlannerSubagents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeChatBackgroundTaskItem]

    func fetchDocWorkspaces(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatAttachedDocWorkspace]

    func fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?
    ) async throws -> (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int)

    func updatePlannerChatDocWorkspace(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        docWorkspaceID: String?
    ) async throws -> NativeChatPlannerMetadata?

    func createDocWorkspace(
        profile: ServerProfile,
        hostID: String?,
        path: String,
        createPath: Bool
    ) async throws -> NativeChatAttachedDocWorkspace

    func browseHostDirectory(
        profile: ServerProfile,
        hostID: String?,
        path: String?
    ) async throws -> NativeBrowseDirectoryResponse

    func fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostID: String?,
        workspaceID: String?
    ) async throws -> NativeChatGeminiLiveStatus

    func fetchConversationHistoryWithMetadata(
        profile: ServerProfile,
        conversationID: String,
        hostID: String?
    ) async throws -> (conversation: NativeChatConversationMetadata?, events: [NativeChatEvent])

    func fetchAgentCommands(
        profile: ServerProfile,
        agentID: String,
        cwd: String?,
        hostID: String?
    ) async throws -> NativeCachedAgentCommands

    func fetchAgentsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeResumeAgentInfo]

    func fetchPlannerModelsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatModelInfo]

    func updatePlannerChatSettings(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        patch: NativePlannerChatSettingsPatch
    ) async throws -> NativeChatPlannerMetadata?

    func resumeSession(
        profile: ServerProfile,
        hostID: String?,
        payload: NativeResumeSessionRequestPayload
    ) async throws -> NativeChatSessionMetadata

    func clearPlannerChatHistory(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws

    func compactPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        focus: String?
    ) async throws -> (compacted: Bool, message: String)

    func fetchMcpRegistriesSummary(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> String

    func undoPlannerTurn(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        turnID: String,
        confirm: Bool
    ) async throws -> NativeTurnUndoResponse

    func fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceID: String?
    ) async throws -> [String]

    func fetchPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget
    ) async throws -> [NativePromptHistoryEntry]

    func recordPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget,
        text: String
    ) async throws -> NativePromptHistoryEntry?

    func deletePromptHistoryEntry(
        profile: ServerProfile,
        hostID: String?,
        entryID: Int64
    ) async throws

    func fetchPromptVocabulary(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        projectPath: String?
    ) async throws -> NativePromptVocabularyResponse

    func fetchAutocompleteSettings(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativePlannerAutocompleteSettings

    func completePrompt(
        profile: ServerProfile,
        hostID: String?,
        request: NativePromptCompletionRequest
    ) async throws -> NativePromptCompletionResponse

    func postAutocompleteMetrics(
        profile: ServerProfile,
        hostID: String?,
        events: [NativeAutocompleteMetricEventInput]
    ) async throws
}

public extension NativeChatService {
    func fetchSessionDetail(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionMetadata? {
        nil
    }

    func stopSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws {}

    func scheduleContinueAfterLimit(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws {}

    func fetchSharedBrowserScope(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        plannerChatID: String?
    ) async throws -> NativeChatSharedBrowserScope? {
        nil
    }

    func fetchSessionArtifactsSummary(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionArtifactsSummary {
        .empty
    }

    func fetchPlannerChatDetail(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> NativeChatPlannerMetadata? {
        nil
    }

    func fetchPlannerArtifactsCount(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> Int {
        0
    }

    func fetchPlannerSubagents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeChatBackgroundTaskItem] {
        []
    }

    func fetchDocWorkspaces(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatAttachedDocWorkspace] {
        []
    }

    func fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?
    ) async throws -> (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int) {
        (nil, 0)
    }

    func updatePlannerChatDocWorkspace(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        docWorkspaceID: String?
    ) async throws -> NativeChatPlannerMetadata? {
        nil
    }

    func createDocWorkspace(
        profile: ServerProfile,
        hostID: String?,
        path: String,
        createPath: Bool
    ) async throws -> NativeChatAttachedDocWorkspace {
        throw NativeChatError.notConfigured
    }

    func browseHostDirectory(
        profile: ServerProfile,
        hostID: String?,
        path: String?
    ) async throws -> NativeBrowseDirectoryResponse {
        throw NativeChatError.notConfigured
    }

    func fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostID: String?,
        workspaceID: String?
    ) async throws -> NativeChatGeminiLiveStatus {
        .default
    }

    func fetchConversationHistoryWithMetadata(
        profile: ServerProfile,
        conversationID: String,
        hostID: String?
    ) async throws -> (conversation: NativeChatConversationMetadata?, events: [NativeChatEvent]) {
        let events = try await fetchHistory(
            profile: profile,
            target: .conversation(
                conversationID: conversationID,
                hostID: hostID,
                title: "",
                agentDisplayName: "Claude Code",
                cwd: nil
            )
        )
        return (nil, events)
    }

    func fetchAgentCommands(
        profile: ServerProfile,
        agentID: String,
        cwd: String?,
        hostID: String?
    ) async throws -> NativeCachedAgentCommands {
        .empty
    }

    func fetchAgentsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeResumeAgentInfo] {
        []
    }

    func fetchPlannerModelsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatModelInfo] {
        []
    }

    func updatePlannerChatSettings(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        patch: NativePlannerChatSettingsPatch
    ) async throws -> NativeChatPlannerMetadata? {
        nil
    }

    func resumeSession(
        profile: ServerProfile,
        hostID: String?,
        payload: NativeResumeSessionRequestPayload
    ) async throws -> NativeChatSessionMetadata {
        throw NativeChatError.notConfigured
    }

    func clearPlannerChatHistory(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws {}

    func compactPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        focus: String?
    ) async throws -> (compacted: Bool, message: String) {
        (false, "Compaction is unavailable.")
    }

    func fetchMcpRegistriesSummary(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> String {
        "No MCP registries are currently configured."
    }

    func undoPlannerTurn(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        turnID: String,
        confirm: Bool
    ) async throws -> NativeTurnUndoResponse {
        throw NativeChatError.notConfigured
    }

    func fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceID: String?
    ) async throws -> [String] {
        []
    }

    func fetchPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget
    ) async throws -> [NativePromptHistoryEntry] {
        []
    }

    func recordPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget,
        text: String
    ) async throws -> NativePromptHistoryEntry? {
        nil
    }

    func deletePromptHistoryEntry(
        profile: ServerProfile,
        hostID: String?,
        entryID: Int64
    ) async throws {}

    func fetchPromptVocabulary(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        projectPath: String?
    ) async throws -> NativePromptVocabularyResponse {
        .empty
    }

    func fetchAutocompleteSettings(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativePlannerAutocompleteSettings {
        .disabled
    }

    func completePrompt(
        profile: ServerProfile,
        hostID: String?,
        request: NativePromptCompletionRequest
    ) async throws -> NativePromptCompletionResponse {
        .empty
    }

    func postAutocompleteMetrics(
        profile: ServerProfile,
        hostID: String?,
        events: [NativeAutocompleteMetricEventInput]
    ) async throws {}
    func fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeQueuedPromptSummary] {
        []
    }

    func queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String]
    ) async throws -> [NativeQueuedPromptSummary] {
        let count = try await queuePlannerMessage(
            profile: profile,
            chatID: chatID,
            hostID: hostID,
            content: content,
            attachmentIDs: attachmentIDs
        )
        return (0..<max(0, count)).map { idx in
            NativeQueuedPromptSummary(
                id: "queued-\(idx + 1)",
                text: idx == count - 1 ? content : ""
            )
        }
    }

    func cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        promptID: String
    ) async throws {}

    func cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        promptID: String
    ) async throws {}
}

/// Origin-scoped, cookie-authenticated streaming chat client for both Pocket Agent
/// chats (HTTP + SSE) and structured coding-agent sessions (HTTP history + WS `/api/ws?v=21`).
public final class NativeChatClient: NativeChatService, @unchecked Sendable {
    public typealias StructuredWebSocketTaskFactory = @Sendable (URLSession, URLRequest) -> URLSessionWebSocketTask

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    public let webSocketMaxMessageBytes: Int
    private let webSocketTaskFactory: StructuredWebSocketTaskFactory?
    private let onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)?

    public static func defaultStreamingTransport() -> URLSessionHeadlessTransport {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = 90
        cfg.timeoutIntervalForResource = 3600
        return URLSessionHeadlessTransport(configuration: cfg)
    }

    /// Creates a `URLSessionWebSocketTask` configured with `maximumMessageSize`
    /// large enough to accept the server's largest single `attached` replay frame
    /// (up to 64 MiB `OUTPUT_BUFFER_BYTES` + 8 MiB JSON/envelope headroom).
    public static func makeConfiguredWebSocketTask(
        session: URLSession,
        request: URLRequest,
        maximumMessageSize: Int = NativeChatProtocolConstants.wsMaxMessageBytes
    ) -> URLSessionWebSocketTask {
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = max(maximumMessageSize, NativeChatProtocolConstants.wsMaxMessageBytes)
        return task
    }

    public init(
        transport: HeadlessHTTPTransport = NativeChatClient.defaultStreamingTransport(),
        cookieProvider: SessionCookieProvider,
        webSocketMaxMessageBytes: Int = NativeChatProtocolConstants.wsMaxMessageBytes,
        webSocketTaskFactory: StructuredWebSocketTaskFactory? = nil,
        onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)? = nil
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.webSocketMaxMessageBytes = max(webSocketMaxMessageBytes, NativeChatProtocolConstants.wsMaxMessageBytes)
        self.webSocketTaskFactory = webSocketTaskFactory
        self.onWebSocketTaskCreated = onWebSocketTaskCreated
    }

    public func fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async throws -> [NativeChatEvent] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let request: URLRequest?
        switch target {
        case .plannerChat(let chatID, let hostID, _, _, _):
            request = NativeChatRequestBuilder.plannerHistoryRequest(
                baseURLString: normalized,
                hostID: hostID,
                chatID: chatID,
                cookieHeader: cookieHeader
            )
        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            request = NativeChatRequestBuilder.sessionHistoryRequest(
                baseURLString: normalized,
                hostID: hostID,
                sessionID: sessionID,
                cookieHeader: cookieHeader
            )
        case .conversation(let conversationID, let hostID, _, _, _):
            request = NativeChatRequestBuilder.conversationHistoryRequest(
                baseURLString: normalized,
                hostID: hostID,
                conversationID: conversationID,
                cookieHeader: cookieHeader
            )
        case .notesVault, .docWorkspace, .terminalSession:
            throw NativeChatError.notConfigured
        }
        guard let request else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(request, originGuard: originGuard)
        return try NativeChatEventParser.parseHistoryResponse(data: data)
    }

    public func subscribePlannerEvents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerEventsRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        try await streamSSE(request: request, originGuard: originGuard, maxBytes: 16 * 1024 * 1024, onEvent: onEvent)
    }

    public func sendPlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String] = [],
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerSendMessageRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            content: content,
            attachmentIDs: attachmentIDs,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        try await streamSSE(request: request, originGuard: originGuard, maxBytes: 8 * 1024 * 1024, onEvent: onEvent)
    }

    public func queuePlannerMessage(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String] = []
    ) async throws -> Int {
        let snapshot = try await queuePlannerMessageWithSnapshot(
            profile: profile,
            chatID: chatID,
            hostID: hostID,
            content: content,
            attachmentIDs: attachmentIDs
        )
        return max(1, snapshot.count)
    }

    public func fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeQueuedPromptSummary] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerChatDetailRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(request, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let queued = raw["queuedPrompts"] as? [[String: Any]] else {
            return []
        }
        return queued.compactMap { NativeQueuedPromptSummary.parse(dictionary: $0) }
    }

    public func queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        content: String,
        attachmentIDs: [String] = []
    ) async throws -> [NativeQueuedPromptSummary] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerQueuePromptRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            content: content,
            attachmentIDs: attachmentIDs,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(request, originGuard: originGuard)
        if let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
           let queued = raw["queuedPrompts"] as? [[String: Any]] {
            return queued.compactMap { NativeQueuedPromptSummary.parse(dictionary: $0) }
        }
        return []
    }

    public func cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        promptID: String
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerCancelQueuedPromptRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            promptID: promptID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(request, originGuard: originGuard)
    }

    public func cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        promptID: String
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.sessionCancelQueuedPromptRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            promptID: promptID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(request, originGuard: originGuard)
    }

    public func resolvePlannerApproval(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        approvalID: String,
        choice: NativeChatApprovalChoice,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.plannerResolveApprovalRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            approvalID: approvalID,
            choice: choice,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        try await streamSSE(request: request, originGuard: originGuard, maxBytes: 8 * 1024 * 1024, onEvent: onEvent)
    }

    public func interruptPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeFleetRequestBuilder.interruptPlannerChatRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(request, originGuard: originGuard)
    }

    public func resolveSessionPermission(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        requestID: String,
        choice: NativeChatApprovalChoice
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let request = NativeChatRequestBuilder.sessionPermissionRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            requestID: requestID,
            choice: choice,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(request, originGuard: originGuard)
    }

    public func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let wsReq = NativeChatRequestBuilder.sessionWebSocketRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
              let wsURL = wsReq.url else {
            throw NativeChatError.notConfigured
        }
        // Validate WebSocket origin against `OriginGuard` (mapping ws/wss -> http/https).
        var checkComps = URLComponents(url: wsURL, resolvingAgainstBaseURL: false)
        if checkComps?.scheme?.lowercased() == "wss" {
            checkComps?.scheme = "https"
        } else if checkComps?.scheme?.lowercased() == "ws" {
            checkComps?.scheme = "http"
        }
        guard let httpEquivalent = checkComps?.url,
              originGuard.isSameOriginNavigation(url: httpEquivalent) else {
            throw NativeChatError.crossOriginRedirectRefused
        }

        let socket = URLSessionStructuredSocket(
            request: wsReq,
            sessionID: sessionID,
            originGuard: originGuard,
            afterSeq: afterSeq,
            epoch: epoch,
            maxMessageBytes: webSocketMaxMessageBytes,
            taskFactory: webSocketTaskFactory,
            onTaskCreated: onWebSocketTaskCreated,
            onFrame: onFrame,
            onClosed: onClosed
        )
        socket.start()
        return socket
    }

    public func uploadAttachment(
        profile: ServerProfile,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data
    ) async throws -> String {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = CaptureRequestBuilder.attachmentUploadRequest(
            baseURLString: normalized,
            hostID: hostID,
            fileName: fileName,
            mimeType: mimeType,
            data: data,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (respData, _) = try await performData(req, originGuard: originGuard)
        struct UploadDTO: Decodable {
            let attachmentId: String
        }
        guard let decoded = try? JSONDecoder().decode(UploadDTO.self, from: respData),
              !decoded.attachmentId.isEmpty else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid attachment upload response.")
        }
        return decoded.attachmentId
    }

    public func markRead(
        profile: ServerProfile,
        target: FastPathTargetSelection
    ) async {
        guard let (normalized, originGuard, cookieHeader) = try? await authenticatedContext(for: profile) else {
            return
        }
        let kind: String
        let id: String
        switch target {
        case .plannerChat(let chatID, _, _, _, _):
            kind = "planner"
            id = chatID
        case .codingSession(let sessionID, _, _, _, _, _, _):
            kind = "session"
            id = sessionID
        case .conversation, .notesVault, .docWorkspace, .terminalSession:
            return
        }
        guard let req = NativeFleetRequestBuilder.markChatReadRequest(
            baseURLString: normalized,
            hostID: target.hostID,
            kind: kind,
            id: id,
            cookieHeader: cookieHeader
        ) else { return }
        _ = try? await performData(req, originGuard: originGuard)
    }

    public func fetchSessionDetail(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionMetadata? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.sessionDetailRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            return nil
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        if let sessionDict = raw["session"] as? [String: Any] {
            return NativeChatSessionMetadata.parse(dictionary: sessionDict)
        }
        return NativeChatSessionMetadata.parse(dictionary: raw)
    }

    public func stopSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeFleetRequestBuilder.stopSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(req, originGuard: originGuard)
    }

    public func scheduleContinueAfterLimit(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.sessionContinueAfterLimitRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(req, originGuard: originGuard)
    }

    public func fetchSharedBrowserScope(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        plannerChatID: String?
    ) async throws -> NativeChatSharedBrowserScope? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.browserScopeRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            plannerChatID: plannerChatID,
            cookieHeader: cookieHeader
        ) else {
            return nil
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
                return nil
            }
            return NativeChatSharedBrowserScope.parse(dictionary: raw)
        } catch NativeChatError.notFound {
            return nil
        }
    }

    public func fetchSessionArtifactsSummary(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?
    ) async throws -> NativeChatSessionArtifactsSummary {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.sessionArtifactsRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            return .empty
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
                return .empty
            }
            let supported = (raw["supported"] as? Bool) ?? false
            let artifacts = raw["artifacts"] as? [[String: Any]] ?? []
            let primaryCount = artifacts.filter { ($0["scratch"] as? Bool) != true }.count
            return NativeChatSessionArtifactsSummary(
                supported: supported,
                totalCount: artifacts.count,
                primaryCount: primaryCount
            )
        } catch NativeChatError.notFound {
            return .empty
        }
    }

    public func fetchPlannerChatDetail(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> NativeChatPlannerMetadata? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerChatDetailRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            return nil
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        return NativeChatPlannerMetadata.parse(dictionary: raw)
    }

    public func fetchPlannerArtifactsCount(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> Int {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerArtifactsRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            return 0
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
                  let artifacts = raw["artifacts"] as? [[String: Any]] else {
                return 0
            }
            return artifacts.count
        } catch NativeChatError.notFound {
            return 0
        }
    }

    public func fetchPlannerSubagents(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws -> [NativeChatBackgroundTaskItem] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerSubagentsRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            return []
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
                return []
            }
            var items: [NativeChatBackgroundTaskItem] = []

            let rawSessions = raw["subagents"] as? [[String: Any]] ?? []
            let parsedSessions = rawSessions.compactMap(NativeChatSessionMetadata.parse(dictionary:))
                .sorted { ($0.isLive ? 0 : 1) < ($1.isLive ? 0 : 1) }
            for sub in parsedSessions {
                items.append(.subagentSession(
                    id: "sub-session-\(sub.id)",
                    sessionID: sub.id,
                    title: sub.title.isEmpty ? sub.agentDisplayName : sub.title,
                    subtitle: sub.workspaceLabel.isEmpty ? sub.cwd : sub.workspaceLabel,
                    running: sub.isLive,
                    hostID: hostID,
                    cwd: sub.cwd.isEmpty ? nil : sub.cwd,
                    agentDisplayName: sub.agentDisplayName,
                    skipPermissionsEnabled: sub.skipPermissionsEnabled
                ))
            }

            let rawPlanner = raw["plannerChats"] as? [[String: Any]] ?? []
            let parsedPlanner = rawPlanner.compactMap(NativeChatPlannerMetadata.parse(dictionary:))
                .sorted { lhs, rhs in
                    let lActive = lhs.busy || lhs.pendingWakeTimer != nil || lhs.pendingSubagentsCount > 0
                    let rActive = rhs.busy || rhs.pendingWakeTimer != nil || rhs.pendingSubagentsCount > 0
                    return (lActive ? 0 : 1) < (rActive ? 0 : 1)
                }
            for sub in parsedPlanner {
                let isActive = sub.busy || sub.pendingWakeTimer != nil || sub.pendingSubagentsCount > 0
                items.append(.subagentChat(
                    id: "sub-chat-\(sub.id)",
                    chatID: sub.id,
                    title: (sub.title?.isEmpty == false ? sub.title! : "Untitled chat"),
                    subtitle: "Pocket Agent · \(sub.workspaceName)",
                    running: isActive,
                    hostID: hostID,
                    workspaceName: sub.workspaceName,
                    skipToolApprovalsEnabled: sub.skipToolApprovalsEnabled
                ))
            }
            return items
        } catch NativeChatError.notFound {
            return []
        }
    }

    public func fetchDocWorkspaces(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatAttachedDocWorkspace] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.docWorkspacesListRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return []
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
                  let list = raw["workspaces"] as? [[String: Any]] else {
                return []
            }
            return list.compactMap(NativeChatAttachedDocWorkspace.parse(dictionary:))
        } catch NativeChatError.notFound {
            return []
        }
    }

    public func fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?
    ) async throws -> (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int) {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.docWorkspaceFilesRequest(
            baseURLString: normalized,
            hostID: hostID,
            workspaceID: workspaceID,
            cookieHeader: cookieHeader
        ) else {
            return (nil, 0)
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
                return (nil, 0)
            }
            let ws = (raw["workspace"] as? [String: Any]).flatMap(NativeChatAttachedDocWorkspace.parse(dictionary:))
            let entries = raw["entries"] as? [[String: Any]] ?? []
            let count = entries.filter { ($0["isDir"] as? Bool) != true }.count
            return (ws, count)
        } catch NativeChatError.notFound {
            return (nil, 0)
        }
    }

    public func updatePlannerChatDocWorkspace(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        docWorkspaceID: String?
    ) async throws -> NativeChatPlannerMetadata? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerUpdateDocWorkspaceRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            docWorkspaceID: docWorkspaceID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        return NativeChatPlannerMetadata.parse(dictionary: raw)
    }

    public func createDocWorkspace(
        profile: ServerProfile,
        hostID: String?,
        path: String,
        createPath: Bool
    ) async throws -> NativeChatAttachedDocWorkspace {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.createDocWorkspaceRequest(
            baseURLString: normalized,
            hostID: hostID,
            path: path,
            createPath: createPath,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let parsed = NativeChatAttachedDocWorkspace.parse(dictionary: raw) else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid document workspace response.")
        }
        return parsed
    }

    public func browseHostDirectory(
        profile: ServerProfile,
        hostID: String?,
        path: String?
    ) async throws -> NativeBrowseDirectoryResponse {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.browseDirectoryRequest(
            baseURLString: normalized,
            hostID: hostID,
            path: path,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let parsed = NativeBrowseDirectoryResponse.parse(data: data) else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid directory browse response.")
        }
        return parsed
    }

    public func fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostID: String?,
        workspaceID: String?
    ) async throws -> NativeChatGeminiLiveStatus {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        var selectedForAgent = false
        if let workspaceID, !workspaceID.isEmpty,
           let wsReq = NativeChatRequestBuilder.plannerWorkspacesRequest(
               baseURLString: normalized,
               hostID: hostID,
               cookieHeader: cookieHeader
           ),
           let (wsData, _) = try? await performData(wsReq, originGuard: originGuard),
           let raw = try? JSONSerialization.jsonObject(with: wsData, options: []) as? [String: Any],
           let workspaces = raw["workspaces"] as? [[String: Any]] {
            if let match = workspaces.first(where: { ($0["id"] as? String) == workspaceID }) {
                selectedForAgent = (match["liveProvider"] as? String) == "gemini-live"
            }
        }
        var serverAvailable = false
        if let geminiReq = NativeChatRequestBuilder.geminiLiveSettingsRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
           let (gData, _) = try? await performData(geminiReq, originGuard: originGuard),
           let raw = try? JSONSerialization.jsonObject(with: gData, options: []) as? [String: Any] {
            serverAvailable = (raw["available"] as? Bool) ?? false
        }
        return NativeChatGeminiLiveStatus(
            selectedForAgent: selectedForAgent,
            serverAvailable: serverAvailable
        )
    }

    public func fetchConversationHistoryWithMetadata(
        profile: ServerProfile,
        conversationID: String,
        hostID: String?
    ) async throws -> (conversation: NativeChatConversationMetadata?, events: [NativeChatEvent]) {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.conversationHistoryRequest(
            baseURLString: normalized,
            hostID: hostID,
            conversationID: conversationID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return try NativeChatEventParser.parseConversationHistoryResponse(data: data)
    }

    public func fetchAgentCommands(
        profile: ServerProfile,
        agentID: String,
        cwd: String?,
        hostID: String?
    ) async throws -> NativeCachedAgentCommands {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.agentCommandsRequest(
            baseURLString: normalized,
            hostID: hostID,
            agentID: agentID,
            cwd: cwd,
            cookieHeader: cookieHeader
        ) else {
            return .empty
        }
        do {
            let (data, _) = try await performData(req, originGuard: originGuard)
            return NativeCachedAgentCommands.parse(data: data)
        } catch NativeChatError.notFound {
            return .empty
        }
    }

    public func fetchAgentsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeResumeAgentInfo] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.agentsListRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return []
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return NativeResumeAgentInfo.parseList(data: data)
    }

    public func fetchPlannerModelsCatalog(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [NativeChatModelInfo] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let modelsReq = NativeChatRequestBuilder.plannerModelsRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return []
        }
        let providersReq = NativeChatRequestBuilder.plannerProvidersRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        )

        let (modelsData, _) = try await performData(modelsReq, originGuard: originGuard)
        var providerItems: [NativePlannerProviderCatalogItem] = []
        if let providersReq,
           let (provData, _) = try? await performData(providersReq, originGuard: originGuard),
           let provRaw = try? JSONSerialization.jsonObject(with: provData, options: []) as? [String: Any],
           let provArr = provRaw["providers"] as? [[String: Any]] {
            providerItems = provArr.compactMap(NativePlannerProviderCatalogItem.parse(dictionary:))
        }
        guard let raw = try? JSONSerialization.jsonObject(with: modelsData, options: []) as? [String: Any],
              let modelsArr = raw["models"] as? [[String: Any]] else {
            return []
        }
        let catalog = modelsArr.compactMap(NativePlannerModelCatalogItem.parse(dictionary:))
        return NativePlannerModelMapper.toModelInfos(
            models: catalog,
            providers: providerItems,
            includeImageModels: true
        )
    }

    public func updatePlannerChatSettings(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        patch: NativePlannerChatSettingsPatch
    ) async throws -> NativeChatPlannerMetadata? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerUpdateSettingsRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            patch: patch,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        return NativeChatPlannerMetadata.parse(dictionary: raw)
    }

    public func resumeSession(
        profile: ServerProfile,
        hostID: String?,
        payload: NativeResumeSessionRequestPayload
    ) async throws -> NativeChatSessionMetadata {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.resumeSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: payload,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid session creation response.")
        }
        let sessionDict = (raw["session"] as? [String: Any]) ?? raw
        guard let parsed = NativeChatSessionMetadata.parse(dictionary: sessionDict) else {
            throw NativeChatError.serverError(statusCode: 200, message: "Could not read resumed session metadata.")
        }
        return parsed
    }

    public func clearPlannerChatHistory(
        profile: ServerProfile,
        chatID: String,
        hostID: String?
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerClearHistoryRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        _ = try await performData(req, originGuard: originGuard)
    }

    public func compactPlannerChat(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        focus: String?
    ) async throws -> (compacted: Bool, message: String) {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerCompactRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            focus: focus,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return (true, "Compaction completed.")
        }
        let compacted = (raw["compacted"] as? Bool) ?? true
        let message = (raw["message"] as? String) ?? (compacted ? "Conversation summarized." : "Nothing to compact yet.")
        return (compacted, message)
    }

    public func fetchMcpRegistriesSummary(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> String {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.mcpRegistriesRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let registries = raw["registries"] as? [[String: Any]],
              !registries.isEmpty else {
            return "No MCP registries are currently configured. Add one in Settings → MCP Registries."
        }
        let lines: [String] = registries.compactMap { reg in
            guard let name = reg["name"] as? String, !name.isEmpty else { return nil }
            let url = (reg["url"] as? String) ?? ""
            let enabled = (reg["enabled"] as? Bool) ?? true
            let lastError = (reg["lastError"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let toolCount = (reg["toolCount"] as? Int) ?? (reg["toolCount"] as? NSNumber)?.intValue ?? 0
            let status: String
            if let lastError, !lastError.isEmpty {
                status = "[Error: \(lastError)]"
            } else {
                status = enabled ? "[Enabled]" : "[Disabled]"
            }
            let plural = toolCount == 1 ? "" : "s"
            return "• \(name) (\(url)) \(status) — \(toolCount) tool\(plural)"
        }
        if lines.isEmpty {
            return "No MCP registries are currently configured. Add one in Settings → MCP Registries."
        }
        return "Available MCP Registries:\n\n" + lines.joined(separator: "\n")
    }

    public func undoPlannerTurn(
        profile: ServerProfile,
        chatID: String,
        hostID: String?,
        turnID: String,
        confirm: Bool
    ) async throws -> NativeTurnUndoResponse {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerUndoTurnRequest(
            baseURLString: normalized,
            hostID: hostID,
            chatID: chatID,
            turnID: turnID,
            confirm: confirm,
            cookieHeader: cookieHeader
        ) else {
            throw NativeChatError.notConfigured
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return try NativeTurnUndoResponse.parse(data: data)
    }

    public func fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceID: String?
    ) async throws -> [String] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let limit = NativeFileMentionLimits.maxWorkspaceFilesFetched

        switch target {
        case .codingSession(let sessionID, let hostID, _, _, let targetCwd, _, _):
            let resolvedCwd = nonEmptyTrimmed(cwd) ?? nonEmptyTrimmed(targetCwd)
            if let req = NativeFileBrowserRequestBuilder.listFilesRequest(
                baseURLString: normalized,
                source: .session(
                    sessionID: sessionID,
                    hostID: hostID,
                    title: "",
                    cwd: resolvedCwd,
                    transport: .structured
                ),
                dirPath: "",
                recursive: true,
                limit: limit,
                cookieHeader: cookieHeader
            ) {
                do {
                    let (data, _) = try await performData(req, originGuard: originGuard)
                    let dto = try JSONDecoder().decode(WorkspaceFileListResponseDTO.self, from: data)
                    return NativeFileMentionEngine.sanitizeWorkspaceFileList(dto.entries, limit: limit)
                } catch NativeChatError.notFound {
                    // Ended sessions removed from live session map fall through to `/api/workspaces/files`.
                } catch let err as NativeChatError {
                    if err == .unauthorized || err == .crossOriginRedirectRefused {
                        throw err
                    }
                } catch {
                    // Fall through to `/api/workspaces/files` when cwd is available.
                }
            }
            guard let resolvedCwd,
                  let wsReq = NativeFileBrowserRequestBuilder.listFilesRequest(
                      baseURLString: normalized,
                      source: .workspace(
                          cwd: resolvedCwd,
                          hostID: hostID,
                          name: "",
                          askAgentSessionID: nil,
                          askAgentTransport: nil
                      ),
                      dirPath: "",
                      recursive: true,
                      limit: limit,
                      cookieHeader: cookieHeader
                  ) else {
                return []
            }
            let (data, _) = try await performData(wsReq, originGuard: originGuard)
            let dto = try JSONDecoder().decode(WorkspaceFileListResponseDTO.self, from: data)
            return NativeFileMentionEngine.sanitizeWorkspaceFileList(dto.entries, limit: limit)

        case .conversation(_, let hostID, _, _, let targetCwd):
            guard let resolvedCwd = nonEmptyTrimmed(cwd) ?? nonEmptyTrimmed(targetCwd),
                  let wsReq = NativeFileBrowserRequestBuilder.listFilesRequest(
                      baseURLString: normalized,
                      source: .workspace(
                          cwd: resolvedCwd,
                          hostID: hostID,
                          name: "",
                          askAgentSessionID: nil,
                          askAgentTransport: nil
                      ),
                      dirPath: "",
                      recursive: true,
                      limit: limit,
                      cookieHeader: cookieHeader
                  ) else {
                return []
            }
            let (data, _) = try await performData(wsReq, originGuard: originGuard)
            let dto = try JSONDecoder().decode(WorkspaceFileListResponseDTO.self, from: data)
            return NativeFileMentionEngine.sanitizeWorkspaceFileList(dto.entries, limit: limit)

        case .plannerChat(_, let hostID, _, _, _):
            guard let wsID = nonEmptyTrimmed(docWorkspaceID),
                  let req = NativeDocWorkspacesRequestBuilder.listFilesRequest(
                      baseURLString: normalized,
                      hostID: hostID,
                      workspaceID: wsID,
                      cookieHeader: cookieHeader
                  ) else {
                return []
            }
            let (data, _) = try await performData(req, originGuard: originGuard)
            guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
                  let entries = raw["entries"] as? [[String: Any]] else {
                return []
            }
            return NativeFileMentionEngine.sanitizeDocWorkspaceFilePaths(entries, limit: limit)

        case .terminalSession, .notesVault, .docWorkspace:
            return []
        }
    }

    // MARK: - Prompt History & Inline Autocomplete Client Methods (PA-460)

    public func fetchPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget
    ) async throws -> [NativePromptHistoryEntry] {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.promptHistoryListRequest(
            baseURLString: normalized,
            hostID: hostID,
            target: target,
            cookieHeader: cookieHeader
        ) else {
            return []
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let entries = raw["entries"] as? [[String: Any]] else {
            return []
        }
        return entries.compactMap(NativePromptHistoryEntry.parse(dictionary:))
    }

    public func recordPromptHistory(
        profile: ServerProfile,
        hostID: String?,
        target: NativePromptHistoryScopeTarget,
        text: String
    ) async throws -> NativePromptHistoryEntry? {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.recordPromptHistoryRequest(
            baseURLString: normalized,
            hostID: hostID,
            target: target,
            text: text,
            cookieHeader: cookieHeader
        ) else {
            return nil
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let entryDict = raw["entry"] as? [String: Any] else {
            return nil
        }
        return NativePromptHistoryEntry.parse(dictionary: entryDict)
    }

    public func deletePromptHistoryEntry(
        profile: ServerProfile,
        hostID: String?,
        entryID: Int64
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.deletePromptHistoryRequest(
            baseURLString: normalized,
            hostID: hostID,
            entryID: entryID,
            cookieHeader: cookieHeader
        ) else {
            return
        }
        _ = try await performData(req, originGuard: originGuard)
    }

    public func fetchPromptVocabulary(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String?,
        projectPath: String?
    ) async throws -> NativePromptVocabularyResponse {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.promptVocabularyRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            projectPath: projectPath,
            cookieHeader: cookieHeader
        ) else {
            return .empty
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return NativePromptVocabularyResponse.parse(data: data)
    }

    public func fetchAutocompleteSettings(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativePlannerAutocompleteSettings {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.plannerSettingsRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return .disabled
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return NativePlannerAutocompleteSettings.parse(data: data)
    }

    public func completePrompt(
        profile: ServerProfile,
        hostID: String?,
        request: NativePromptCompletionRequest
    ) async throws -> NativePromptCompletionResponse {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.completePromptRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: request,
            cookieHeader: cookieHeader
        ) else {
            return .empty
        }
        let (data, _) = try await performData(req, originGuard: originGuard)
        return NativePromptCompletionResponse.parse(data: data)
    }

    public func postAutocompleteMetrics(
        profile: ServerProfile,
        hostID: String?,
        events: [NativeAutocompleteMetricEventInput]
    ) async throws {
        guard !events.isEmpty else { return }
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeChatRequestBuilder.autocompleteMetricsRequest(
            baseURLString: normalized,
            hostID: hostID,
            events: events,
            cookieHeader: cookieHeader
        ) else {
            return
        }
        _ = try await performData(req, originGuard: originGuard)
    }

    private func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    // MARK: - Internal Networking

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeChatError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeChatError.unauthorized
        }
        return (normalized, originGuard, cookieHeader)
    }

    private func performData(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            throw mapHeadlessError(err)
        } catch {
            throw NativeChatError.networkError(error.localizedDescription)
        }
        try throwIfBadStatus(http.statusCode, data: data)
        return (data, http)
    }

    private func streamSSE(
        request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onEvent: @escaping @Sendable (NativeChatEvent) -> Void
    ) async throws {
        let parserBox = LockedSSEParserBox()
        let http: HTTPURLResponse
        do {
            http = try await transport.streamSSE(
                for: request,
                originGuard: originGuard,
                maxBytes: maxBytes,
                onLine: { line in
                    if Task.isCancelled { return false }
                    if let event = parserBox.feedLine(line) {
                        onEvent(event)
                    }
                    return !Task.isCancelled
                }
            )
        } catch let err as HeadlessClientError {
            throw mapHeadlessError(err)
        } catch is CancellationError {
            return
        } catch {
            throw NativeChatError.networkError(error.localizedDescription)
        }
        if let trailing = parserBox.flush() {
            onEvent(trailing)
        }
        try throwIfBadStatus(http.statusCode, data: Data())
    }

    private func throwIfBadStatus(_ statusCode: Int, data: Data) throws {
        guard !(200...299).contains(statusCode) else { return }
        struct ErrorEnv: Decodable {
            struct Body: Decodable {
                let code: String?
                let message: String?
            }
            let error: Body?
        }
        let env = try? JSONDecoder().decode(ErrorEnv.self, from: data)
        let code = env?.error?.code ?? ""
        let message = env?.error?.message ?? ""
        switch statusCode {
        case 401:
            throw NativeChatError.unauthorized
        case 404:
            throw NativeChatError.notFound(message)
        case 409:
            if code == "question_requires_in_app_answer" {
                throw NativeChatError.requiresInApp(message)
            }
            throw NativeChatError.busy(message)
        default:
            throw NativeChatError.serverError(statusCode: statusCode, message: message)
        }
    }

    private func mapHeadlessError(_ err: HeadlessClientError) -> NativeChatError {
        switch err {
        case .appLocked: return .appLocked
        case .signedOut: return .unauthorized
        case .crossOriginRedirectRefused: return .crossOriginRedirectRefused
        case .notConfigured, .invalidServerURL: return .notConfigured
        case .serverError(let code, let msg): return .serverError(statusCode: code, message: msg)
        default: return .networkError(err.localizedDescription)
        }
    }
}

private final class LockedSSEParserBox: @unchecked Sendable {
    private let lock = NSLock()
    private var parser = NativeChatSSEParser()

    func feedLine(_ line: String) -> NativeChatEvent? {
        lock.lock()
        defer { lock.unlock() }
        return parser.feedLine(line)
    }

    func flush() -> NativeChatEvent? {
        lock.lock()
        defer { lock.unlock() }
        return parser.flush()
    }
}

/// Long-lived `URLSessionWebSocketTask` driving structured coding-agent live streams.
private final class URLSessionStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    private let lock = NSLock()
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let sessionID: String
    private let afterSeq: Int?
    private let epoch: String?
    private let onFrame: @Sendable (NativeStructuredWSFrame) -> Void
    private let onClosed: @Sendable (NativeChatError?) -> Void
    private var isClosed = false
    private var receiveTask: Task<Void, Never>?

    init(
        request: URLRequest,
        sessionID: String,
        originGuard: OriginGuard,
        afterSeq: Int?,
        epoch: String?,
        maxMessageBytes: Int = NativeChatProtocolConstants.wsMaxMessageBytes,
        taskFactory: NativeChatClient.StructuredWebSocketTaskFactory? = nil,
        onTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)? = nil,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        let resolvedMax = max(maxMessageBytes, NativeChatProtocolConstants.wsMaxMessageBytes)
        let wsTask = taskFactory?(self.session, request)
            ?? NativeChatClient.makeConfiguredWebSocketTask(
                session: self.session,
                request: request,
                maximumMessageSize: resolvedMax
            )
        if wsTask.maximumMessageSize < resolvedMax {
            wsTask.maximumMessageSize = resolvedMax
        }
        self.task = wsTask
        onTaskCreated?(wsTask)
        self.sessionID = sessionID
        self.afterSeq = afterSeq
        self.epoch = epoch
        self.onFrame = onFrame
        self.onClosed = onClosed
    }

    func start() {
        task.resume()
        receiveTask = Task { [weak self] in
            guard let self else { return }
            if let attachFrame = NativeChatRequestBuilder.encodeWSAttachFrame(
                sessionID: self.sessionID,
                afterSeq: self.afterSeq,
                epoch: self.epoch
            ) {
                try? await self.task.send(.string(attachFrame))
            }
            await self.receiveLoop()
        }
    }

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSPromptFrame(
            sessionID: sessionID,
            text: text,
            attachmentIDs: attachmentIDs
        ) else {
            throw NativeChatError.networkError("Could not encode prompt frame.")
        }
        try await task.send(.string(frame))
    }

    func sendInterrupt() async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSInterruptFrame(sessionID: sessionID) else {
            return
        }
        try await task.send(.string(frame))
    }

    func sendMode(_ modeID: String) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSSetModeFrame(
            sessionID: sessionID,
            mode: modeID
        ) else {
            return
        }
        try await task.send(.string(frame))
    }

    func sendModel(_ model: String) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSSetModelFrame(
            sessionID: sessionID,
            model: model
        ) else {
            return
        }
        try await task.send(.string(frame))
    }

    func sendEffort(_ effort: String?) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSSetEffortFrame(
            sessionID: sessionID,
            effort: effort
        ) else {
            return
        }
        try await task.send(.string(frame))
    }

    func sendLocalCommand(name: String, args: String) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSLocalCommandFrame(
            sessionID: sessionID,
            name: name,
            args: args
        ) else {
            return
        }
        try await task.send(.string(frame))
    }

    func sendPermission(
        requestID: String,
        choice: NativeChatApprovalChoice,
        message: String?,
        answer: NativeChatQuestionAnswer?
    ) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSPermissionFrame(
            sessionID: sessionID,
            requestID: requestID,
            choice: choice,
            message: message,
            answer: answer
        ) else {
            throw NativeChatError.networkError("Could not encode permission frame.")
        }
        try await task.send(.string(frame))
    }

    func sendQueuedPromptAction(promptID: String, action: String) async throws {
        guard let frame = NativeChatRequestBuilder.encodeWSQueuedPromptActionFrame(
            sessionID: sessionID,
            promptID: promptID,
            action: action
        ) else {
            return
        }
        try await task.send(.string(frame))
    }

    func close() {
        lock.lock()
        let alreadyClosed = isClosed
        isClosed = true
        lock.unlock()
        guard !alreadyClosed else { return }
        receiveTask?.cancel()
        receiveTask = nil
        task.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private func receiveLoop() async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                switch message {
                case .string(let text):
                    if let frame = NativeStructuredWSFrame.parse(text: text) {
                        onFrame(frame)
                    }
                    if let meta = NativeStructuredWSFrame.parseSessionMetadata(text: text) {
                        onFrame(.sessionMetadata(meta))
                    }
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8) {
                        if let frame = NativeStructuredWSFrame.parse(text: text) {
                            onFrame(frame)
                        }
                        if let meta = NativeStructuredWSFrame.parseSessionMetadata(text: text) {
                            onFrame(.sessionMetadata(meta))
                        }
                    }
                @unknown default:
                    break
                }
            } catch {
                let closedByClient: Bool = {
                    lock.lock()
                    defer { lock.unlock() }
                    return isClosed
                }()
                if closedByClient || Task.isCancelled {
                    return
                }
                let closeCode = task.closeCode.rawValue
                let mappedError: NativeChatError?
                if closeCode == NativeChatProtocolConstants.wsCloseUnauthorized {
                    mappedError = .unauthorized
                } else if closeCode == NativeChatProtocolConstants.wsCloseProtocolMismatch {
                    let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                    mappedError = .protocolMismatch(reason)
                } else {
                    mappedError = .networkError(error.localizedDescription)
                }
                close()
                onClosed(mappedError)
                return
            }
        }
    }
}
