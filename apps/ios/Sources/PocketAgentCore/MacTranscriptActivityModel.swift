import Foundation

// MARK: - Calmer Transcript Activity Grouping & VoiceOver Formatting (PA-436)

/// High-level semantic category for grouping consecutive completed tool calls
/// into one calm summary line (e.g. `"Read 4 files, ran 2 searches"`).
public enum MacTranscriptActivityKind: String, Equatable, Hashable, Sendable, CaseIterable {
    case read
    case search
    case edit
    case command
    case web
    case desktop
    case subagent
    case task
    case other

    private static let exactReadTools: Set<String> = [
        "read",
        "read_file",
        "doc_read",
        "sheet_read",
        "sheet_info",
        "read_session_output",
        "read_open_tab",
        "read_settings",
        "list_dir",
        "list_files",
        "list_sessions",
        "list_workspaces",
        "list_open_tabs",
        "list_subagents",
        "list_note_annotations",
        "list_holidays",
        "list_telegram_links",
        "get_backlinks",
        "get_vault_health",
        "get_learning_progress",
        "get_planner_layout",
        "get_coderpad_snapshot",
        "get_live_audio_transcript",
        "get_current_time",
        "render_ink_page",
        "view_file",
        "view_file_outline",
        "view_code_item",
    ]

    private static let exactSearchTools: Set<String> = [
        "grep",
        "glob",
        "websearch",
        "web_search",
        "grep_files",
        "find_files",
        "find_by_name",
        "grep_search",
        "search_documents",
        "search_transcripts",
        "search_stickers",
        "memory_search",
        "sheet_find",
        "search_web",
    ]

    private static let exactEditTools: Set<String> = [
        "edit",
        "write",
        "notebookedit",
        "edit_file",
        "write_file",
        "write_to_file",
        "replace_file_content",
        "multi_replace_file_content",
        "doc_edit",
        "sheet_edit",
        "sheet_check",
        "create_doc",
        "create_sheet",
        "delete_file",
        "rename_file",
        "mkdir",
        "rmdir",
        "memory_save",
        "create_note_annotation",
        "add_notebook_text_box",
        "place_stickers",
        "edit_image",
        "generate_image",
        "generate_sticker",
        "export_pdf",
    ]

    private static let exactCommandTools: Set<String> = [
        "bash",
        "exec_command",
        "run_command",
        "shell",
        "terminal",
    ]

    private static let exactWebTools: Set<String> = [
        "webfetch",
        "web_fetch",
        "fetch_url",
        "fetch_vault_feeds",
    ]

    private static let exactSubagentTools: Set<String> = [
        "agent",
        "task",
        "start_subagent_session",
        "stop_subagent",
        "send_instruction",
        "get_subagent_status",
        "invoke_subagent",
    ]

    private static let exactTaskTools: Set<String> = [
        "todowrite",
        "todo_write",
        "exitplanmode",
        "askuserquestion",
        "check_back_in",
        "query_tasks",
    ]

    /// Classifies a coding-agent or Pocket Agent tool name into a calm activity category.
    public static func classify(toolName: String) -> MacTranscriptActivityKind {
        let normalized = toolName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !normalized.isEmpty else { return .other }

        if exactReadTools.contains(normalized) { return .read }
        if exactSearchTools.contains(normalized) { return .search }
        if exactEditTools.contains(normalized) { return .edit }
        if exactCommandTools.contains(normalized) { return .command }
        if exactWebTools.contains(normalized) { return .web }
        if exactSubagentTools.contains(normalized) { return .subagent }
        if exactTaskTools.contains(normalized) { return .task }

        if normalized.hasPrefix("desktop_") { return .desktop }
        if normalized.hasPrefix("browser_") { return .web }

        if normalized.contains("search")
            || normalized.contains("grep")
            || normalized.contains("glob")
            || normalized.contains("find") {
            return .search
        }
        if normalized.hasPrefix("read_")
            || normalized.hasPrefix("get_")
            || normalized.hasPrefix("list_")
            || normalized.hasPrefix("view_") {
            return .read
        }
        if normalized.hasPrefix("edit_")
            || normalized.hasPrefix("write_")
            || normalized.hasPrefix("create_")
            || normalized.hasPrefix("update_")
            || normalized.hasPrefix("delete_")
            || normalized.hasPrefix("rename_") {
            return .edit
        }
        if normalized.hasPrefix("run_") || normalized.hasPrefix("exec_") {
            return .command
        }
        if normalized.hasPrefix("fetch_") || normalized.hasPrefix("web_") {
            return .web
        }

        return .other
    }

    /// Formats one clause of a collapsed activity summary.
    /// The first clause is capitalized (`"Read 4 files"`); subsequent clauses are
    /// lowercased (`"ran 2 searches"`).
    public func summaryClause(count: Int, capitalized: Bool) -> String {
        let n = max(1, count)
        let singular = n == 1
        let raw: String
        switch self {
        case .read:
            raw = singular ? "read 1 file" : "read \(n) files"
        case .search:
            raw = singular ? "ran 1 search" : "ran \(n) searches"
        case .edit:
            raw = singular ? "edited 1 file" : "edited \(n) files"
        case .command:
            raw = singular ? "ran 1 command" : "ran \(n) commands"
        case .web:
            raw = singular ? "fetched 1 page" : "fetched \(n) pages"
        case .desktop:
            raw = singular ? "ran 1 desktop action" : "ran \(n) desktop actions"
        case .subagent:
            raw = singular ? "ran 1 subagent" : "ran \(n) subagents"
        case .task:
            raw = singular ? "updated 1 task" : "updated \(n) tasks"
        case .other:
            raw = singular ? "ran 1 tool" : "ran \(n) tools"
        }
        guard capitalized, let first = raw.first else { return raw }
        return first.uppercased() + raw.dropFirst()
    }
}

/// Ordered count pair inside a collapsed `MacTranscriptToolGroup`.
public struct MacTranscriptActivityKindCount: Equatable, Hashable, Sendable {
    public let kind: MacTranscriptActivityKind
    public let count: Int

    public init(kind: MacTranscriptActivityKind, count: Int) {
        self.kind = kind
        self.count = max(1, count)
    }
}

/// A collapsed summary row representing two or more consecutive completed (`.ok`)
/// tool calls within one turn body (PA-436).
///
/// Failures (`.error`), denied calls (`.denied`), and in-flight calls (`.running`)
/// are never hidden inside a collapsed gray group so errors stay visibly red with a
/// text label and active calls remain live during streaming.
public struct MacTranscriptToolGroup: Identifiable, Equatable, Sendable {
    /// Stable ID anchored to the first tool call in the run so streaming appends
    /// preserve expand/collapse state without layout jumps.
    public let id: String
    public let tools: [NativeChatToolCallItem]
    public let kindCounts: [MacTranscriptActivityKindCount]
    public let summaryText: String

    public init(
        id: String,
        tools: [NativeChatToolCallItem],
        kindCounts: [MacTranscriptActivityKindCount],
        summaryText: String
    ) {
        self.id = id
        self.tools = tools
        self.kindCounts = kindCounts
        self.summaryText = summaryText
    }

    public func containsTimelineID(_ timelineID: String) -> Bool {
        tools.contains { "tool:\($0.id)" == timelineID }
    }
}

/// One rendered body row inside a macOS chat turn after collapsing consecutive
/// completed tool calls into summary groups.
public enum MacTranscriptBodyRow: Identifiable, Equatable, Sendable {
    case timelineItem(NativeChatTimelineItem)
    case toolGroup(MacTranscriptToolGroup)

    public var id: String {
        switch self {
        case .timelineItem(let item):
            return item.id
        case .toolGroup(let group):
            return group.id
        }
    }

    public func containsHighlightedTimelineID(_ highlightedID: String?) -> Bool {
        guard let highlightedID, !highlightedID.isEmpty else { return false }
        switch self {
        case .timelineItem(let item):
            return item.id == highlightedID
        case .toolGroup(let group):
            return group.containsTimelineID(highlightedID)
        }
    }
}

/// Pure O(n) grouper that turns a turn's `bodyItems` into calm single-line rows
/// with consecutive completed tool calls summarized (PA-436).
public enum MacTranscriptActivityGrouper {
    public static func groupBodyItems(_ items: [NativeChatTimelineItem]) -> [MacTranscriptBodyRow] {
        guard !items.isEmpty else { return [] }

        var rows: [MacTranscriptBodyRow] = []
        rows.reserveCapacity(items.count)
        var pendingOKTools: [NativeChatToolCallItem] = []

        func flushPendingTools() {
            guard !pendingOKTools.isEmpty else { return }
            if pendingOKTools.count == 1 {
                rows.append(.timelineItem(.toolCall(pendingOKTools[0])))
            } else {
                rows.append(.toolGroup(makeToolGroup(pendingOKTools)))
            }
            pendingOKTools.removeAll(keepingCapacity: true)
        }

        for item in items {
            if case .toolCall(let tool) = item, tool.status == .ok {
                pendingOKTools.append(tool)
            } else {
                flushPendingTools()
                rows.append(.timelineItem(item))
            }
        }
        flushPendingTools()

        return rows
    }

    public static func makeToolGroup(_ tools: [NativeChatToolCallItem]) -> MacTranscriptToolGroup {
        precondition(!tools.isEmpty, "MacTranscriptToolGroup requires at least one tool call")

        var countsByKind: [MacTranscriptActivityKind: Int] = [:]
        var orderedKinds: [MacTranscriptActivityKind] = []

        for tool in tools {
            let kind = MacTranscriptActivityKind.classify(toolName: tool.name)
            if countsByKind[kind] == nil {
                orderedKinds.append(kind)
                countsByKind[kind] = 1
            } else {
                countsByKind[kind]! += 1
            }
        }

        let kindCounts = orderedKinds.map { kind in
            MacTranscriptActivityKindCount(kind: kind, count: countsByKind[kind] ?? 1)
        }
        let summaryText = kindCounts.enumerated().map { idx, entry in
            entry.kind.summaryClause(count: entry.count, capitalized: idx == 0)
        }.joined(separator: ", ")

        return MacTranscriptToolGroup(
            id: "toolGroup:\(tools[0].id)",
            tools: tools,
            kindCounts: kindCounts,
            summaryText: summaryText
        )
    }
}

/// Pure text and VoiceOver state formatters for macOS transcript activity lines (PA-436).
public enum MacTranscriptActivityFormatter {
    private static let leadingActionVerbs: [String] = [
        "read ",
        "write ",
        "edit ",
        "run ",
        "search ",
        "find ",
        "fetch ",
        "subagent:",
        "update ",
        "review ",
        "asking ",
    ]

    /// Produces one concise line title for a single tool call without duplicating
    /// the tool name when `summary` already starts with the name or action verb.
    public static func singleToolTitle(_ tool: NativeChatToolCallItem) -> String {
        let trimmedName = tool.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSummary = tool.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackName = trimmedName.isEmpty ? "Tool" : trimmedName

        if trimmedSummary.isEmpty || trimmedSummary.caseInsensitiveCompare(fallbackName) == .orderedSame {
            if let path = tool.filePath?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty {
                let normalized = path.replacingOccurrences(of: "\\", with: "/")
                let base = normalized.split(separator: "/").last.map(String.init) ?? path
                return "\(fallbackName) \(base)"
            }
            return fallbackName
        }

        let lowerSummary = trimmedSummary.lowercased()
        let lowerName = fallbackName.lowercased()
        if lowerSummary.hasPrefix(lowerName)
            || leadingActionVerbs.contains(where: { lowerSummary.hasPrefix($0) }) {
            return trimmedSummary
        }

        return "\(fallbackName): \(trimmedSummary)"
    }

    /// Explicit visible status text label for a tool call.
    /// Completed (`.ok`) calls return `nil` (no `"Done"` badge); failures stay red
    /// with an explicit text label.
    public static func visibleStatusText(for status: NativeChatToolStatus) -> String? {
        switch status {
        case .ok, .running:
            return nil
        case .error:
            return "Failed"
        case .denied:
            return "Denied"
        }
    }

    /// Spoken state description for VoiceOver on each individual tool call line.
    public static func spokenStatus(for status: NativeChatToolStatus) -> String {
        switch status {
        case .running:
            return "running"
        case .ok:
            return "completed"
        case .error:
            return "failed"
        case .denied:
            return "denied"
        }
    }

    /// Full VoiceOver label for one individual tool activity line.
    public static func toolAccessibilityLabel(
        _ tool: NativeChatToolCallItem,
        isExpanded: Bool
    ) -> String {
        let title = singleToolTitle(tool)
        let state = spokenStatus(for: tool.status)
        let disclosure = isExpanded ? "expanded" : "collapsed"
        return "\(title), \(state), \(disclosure)"
    }

    /// Full VoiceOver label for a grouped summary line of completed tool calls.
    public static func toolGroupAccessibilityLabel(
        _ group: MacTranscriptToolGroup,
        isExpanded: Bool
    ) -> String {
        let count = group.tools.count
        let noun = count == 1 ? "tool call" : "tool calls"
        let disclosure = isExpanded ? "expanded" : "collapsed"
        return "\(group.summaryText), \(count) \(noun) completed, \(disclosure)"
    }

    /// Full VoiceOver label for a thinking activity line.
    public static func thinkingAccessibilityLabel(
        isStreaming: Bool,
        isExpanded: Bool
    ) -> String {
        let title = isStreaming ? "Thinking" : "Thought process"
        let state = isStreaming ? "in progress" : "completed"
        let disclosure = isExpanded ? "expanded" : "collapsed"
        return "\(title), \(state), \(disclosure)"
    }
}
