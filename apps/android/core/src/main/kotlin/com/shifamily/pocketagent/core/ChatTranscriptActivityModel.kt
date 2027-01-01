package com.shifamily.pocketagent.core

import java.util.Locale
import kotlin.math.max

// ---- Calmer Transcript Activity Grouping & Accessibility Formatting (PA-450, mirroring MacTranscriptActivityModel) ----

enum class ChatTranscriptActivityKind {
    READ,
    SEARCH,
    EDIT,
    COMMAND,
    WEB,
    DESKTOP,
    SUBAGENT,
    TASK,
    OTHER;

    fun summaryClause(count: Int, capitalized: Boolean): String {
        val n = max(1, count)
        val singular = n == 1
        val raw = when (this) {
            READ -> if (singular) "read 1 file" else "read $n files"
            SEARCH -> if (singular) "ran 1 search" else "ran $n searches"
            EDIT -> if (singular) "edited 1 file" else "edited $n files"
            COMMAND -> if (singular) "ran 1 command" else "ran $n commands"
            WEB -> if (singular) "fetched 1 page" else "fetched $n pages"
            DESKTOP -> if (singular) "ran 1 desktop action" else "ran $n desktop actions"
            SUBAGENT -> if (singular) "ran 1 subagent" else "ran $n subagents"
            TASK -> if (singular) "updated 1 task" else "updated $n tasks"
            OTHER -> if (singular) "ran 1 tool" else "ran $n tools"
        }
        return if (capitalized) raw.replaceFirstChar { it.uppercaseChar() } else raw
    }

    companion object {
        private val EXACT_READ_TOOLS: Set<String> = setOf(
            "read", "read_file", "doc_read", "sheet_read", "sheet_info",
            "read_session_output", "read_open_tab", "read_settings",
            "list_dir", "list_files", "list_sessions", "list_workspaces",
            "list_open_tabs", "list_subagents", "list_note_annotations",
            "list_holidays", "list_telegram_links", "get_backlinks",
            "get_vault_health", "get_learning_progress", "get_planner_layout",
            "get_coderpad_snapshot", "get_live_audio_transcript", "get_current_time",
            "render_ink_page", "view_file", "view_file_outline", "view_code_item",
        )

        private val EXACT_SEARCH_TOOLS: Set<String> = setOf(
            "grep", "glob", "websearch", "web_search", "grep_files",
            "find_files", "find_by_name", "grep_search", "search_documents",
            "search_transcripts", "search_stickers", "memory_search",
            "sheet_find", "search_web",
        )

        private val EXACT_EDIT_TOOLS: Set<String> = setOf(
            "edit", "write", "notebookedit", "edit_file", "write_file",
            "write_to_file", "replace_file_content", "multi_replace_file_content",
            "doc_edit", "sheet_edit", "sheet_check", "create_doc", "create_sheet",
            "delete_file", "rename_file", "mkdir", "rmdir", "memory_save",
            "create_note_annotation", "add_notebook_text_box", "place_stickers",
            "edit_image", "generate_image", "generate_sticker", "export_pdf",
        )

        private val EXACT_COMMAND_TOOLS: Set<String> = setOf(
            "bash", "exec_command", "run_command", "shell", "terminal",
        )

        private val EXACT_WEB_TOOLS: Set<String> = setOf(
            "webfetch", "web_fetch", "fetch_url", "fetch_vault_feeds",
        )

        private val EXACT_SUBAGENT_TOOLS: Set<String> = setOf(
            "agent", "task", "start_subagent_session", "stop_subagent",
            "send_instruction", "get_subagent_status", "invoke_subagent",
        )

        private val EXACT_TASK_TOOLS: Set<String> = setOf(
            "todowrite", "todo_write", "exitplanmode", "askuserquestion",
            "check_back_in", "query_tasks",
        )

        fun classify(toolName: String): ChatTranscriptActivityKind {
            val normalized = toolName.trim().lowercase(Locale.US)
            if (normalized.isEmpty()) return OTHER

            if (normalized in EXACT_READ_TOOLS) return READ
            if (normalized in EXACT_SEARCH_TOOLS) return SEARCH
            if (normalized in EXACT_EDIT_TOOLS) return EDIT
            if (normalized in EXACT_COMMAND_TOOLS) return COMMAND
            if (normalized in EXACT_WEB_TOOLS) return WEB
            if (normalized in EXACT_SUBAGENT_TOOLS) return SUBAGENT
            if (normalized in EXACT_TASK_TOOLS) return TASK

            if (normalized.startsWith("desktop_")) return DESKTOP
            if (normalized.startsWith("browser_")) return WEB

            if (normalized.contains("search") ||
                normalized.contains("grep") ||
                normalized.contains("glob") ||
                normalized.contains("find")
            ) {
                return SEARCH
            }
            if (normalized.startsWith("read_") ||
                normalized.startsWith("get_") ||
                normalized.startsWith("list_") ||
                normalized.startsWith("view_")
            ) {
                return READ
            }
            if (normalized.startsWith("edit_") ||
                normalized.startsWith("write_") ||
                normalized.startsWith("create_") ||
                normalized.startsWith("update_") ||
                normalized.startsWith("delete_") ||
                normalized.startsWith("rename_")
            ) {
                return EDIT
            }
            if (normalized.startsWith("run_") || normalized.startsWith("exec_")) return COMMAND
            if (normalized.startsWith("fetch_") || normalized.startsWith("web_")) return WEB

            return OTHER
        }
    }
}

data class ChatTranscriptActivityKindCount(
    val kind: ChatTranscriptActivityKind,
    val count: Int,
) {
    val safeCount: Int = max(1, count)
}

/**
 * Collapsed summary row representing two or more consecutive completed (`OK`) tool calls
 * within one turn body. Failures (`ERROR`), denied calls (`DENIED`), and active calls
 * (`RUNNING`) are never hidden inside a collapsed group.
 */
data class ChatTranscriptToolGroup(
    val id: String,
    val tools: List<NativeChatToolCallItem>,
    val kindCounts: List<ChatTranscriptActivityKindCount>,
    val summaryText: String,
) {
    fun containsTimelineId(timelineId: String): Boolean =
        tools.any { "tool:${it.id}" == timelineId }
}

sealed class ChatTranscriptBodyRow {
    abstract val stableId: String

    data class TimelineItem(val item: NativeChatTimelineItem) : ChatTranscriptBodyRow() {
        override val stableId: String get() = item.stableId
    }

    data class ToolGroup(val group: ChatTranscriptToolGroup) : ChatTranscriptBodyRow() {
        override val stableId: String get() = group.id
    }

    fun containsHighlightedTimelineId(highlightedId: String?): Boolean {
        if (highlightedId.isNullOrEmpty()) return false
        return when (this) {
            is TimelineItem -> item.stableId == highlightedId
            is ToolGroup -> group.containsTimelineId(highlightedId)
        }
    }
}

/** Pure O(n) grouper collapsing consecutive `.OK` tool calls into calm summary rows. */
object ChatTranscriptActivityGrouper {
    fun groupBodyItems(items: List<NativeChatTimelineItem>): List<ChatTranscriptBodyRow> {
        if (items.isEmpty()) return emptyList()
        val rows = ArrayList<ChatTranscriptBodyRow>(items.size)
        val pendingOkTools = mutableListOf<NativeChatToolCallItem>()

        fun flushPending() {
            if (pendingOkTools.isEmpty()) return
            if (pendingOkTools.size == 1) {
                rows.add(ChatTranscriptBodyRow.TimelineItem(NativeChatTimelineItem.ToolCall(pendingOkTools[0])))
            } else {
                rows.add(ChatTranscriptBodyRow.ToolGroup(makeToolGroup(pendingOkTools.toList())))
            }
            pendingOkTools.clear()
        }

        for (item in items) {
            if (item is NativeChatTimelineItem.ToolCall && item.tool.status == NativeChatToolStatus.OK) {
                pendingOkTools.add(item.tool)
            } else {
                flushPending()
                rows.add(ChatTranscriptBodyRow.TimelineItem(item))
            }
        }
        flushPending()
        return rows
    }

    fun makeToolGroup(tools: List<NativeChatToolCallItem>): ChatTranscriptToolGroup {
        require(tools.isNotEmpty()) { "ChatTranscriptToolGroup requires at least one tool call" }
        val countsByKind = LinkedHashMap<ChatTranscriptActivityKind, Int>()
        for (tool in tools) {
            val kind = ChatTranscriptActivityKind.classify(tool.name)
            countsByKind[kind] = (countsByKind[kind] ?: 0) + 1
        }
        val kindCounts = countsByKind.entries.map { (kind, count) ->
            ChatTranscriptActivityKindCount(kind = kind, count = count)
        }
        val summaryText = kindCounts.mapIndexed { idx, entry ->
            entry.kind.summaryClause(count = entry.safeCount, capitalized = idx == 0)
        }.joinToString(", ")

        return ChatTranscriptToolGroup(
            id = "toolGroup:${tools[0].id}",
            tools = tools,
            kindCounts = kindCounts,
            summaryText = summaryText,
        )
    }
}

object ChatTranscriptActivityFormatter {
    private val LEADING_ACTION_VERBS: List<String> = listOf(
        "read ", "write ", "edit ", "run ", "search ", "find ",
        "fetch ", "subagent:", "update ", "review ", "asking ",
    )

    fun singleToolTitle(tool: NativeChatToolCallItem): String {
        val trimmedName = tool.name.trim()
        val trimmedSummary = tool.summary.trim()
        val fallbackName = trimmedName.ifEmpty { "Tool" }

        if (trimmedSummary.isEmpty() || trimmedSummary.equals(fallbackName, ignoreCase = true)) {
            val path = tool.filePath?.trim()?.takeIf { it.isNotEmpty() }
            if (path != null) {
                val base = path.replace('\\', '/').substringAfterLast('/').ifEmpty { path }
                return "$fallbackName $base"
            }
            return fallbackName
        }

        val lowerSummary = trimmedSummary.lowercase(Locale.US)
        val lowerName = fallbackName.lowercase(Locale.US)
        if (lowerSummary.startsWith(lowerName) || LEADING_ACTION_VERBS.any { lowerSummary.startsWith(it) }) {
            return trimmedSummary
        }
        return "$fallbackName: $trimmedSummary"
    }

    fun visibleStatusText(status: NativeChatToolStatus): String? = when (status) {
        NativeChatToolStatus.OK, NativeChatToolStatus.RUNNING -> null
        NativeChatToolStatus.ERROR -> "Failed"
        NativeChatToolStatus.DENIED -> "Denied"
    }

    fun spokenStatus(status: NativeChatToolStatus): String = when (status) {
        NativeChatToolStatus.RUNNING -> "running"
        NativeChatToolStatus.OK -> "completed"
        NativeChatToolStatus.ERROR -> "failed"
        NativeChatToolStatus.DENIED -> "denied"
    }

    fun toolAccessibilityLabel(tool: NativeChatToolCallItem, isExpanded: Boolean): String {
        val title = singleToolTitle(tool)
        val state = spokenStatus(tool.status)
        val disclosure = if (isExpanded) "expanded" else "collapsed"
        return "$title, $state, $disclosure"
    }

    fun toolGroupAccessibilityLabel(group: ChatTranscriptToolGroup, isExpanded: Boolean): String {
        val count = group.tools.size
        val noun = if (count == 1) "tool call" else "tool calls"
        val disclosure = if (isExpanded) "expanded" else "collapsed"
        return "${group.summaryText}, $count $noun completed, $disclosure"
    }

    fun thinkingAccessibilityLabel(isStreaming: Boolean, isExpanded: Boolean): String {
        val title = if (isStreaming) "Thinking" else "Thought process"
        val state = if (isStreaming) "in progress" else "completed"
        val disclosure = if (isExpanded) "expanded" else "collapsed"
        return "$title, $state, $disclosure"
    }
}
