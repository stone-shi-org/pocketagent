package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import java.util.Locale

// ---- Slash Commands Catalog, Filtering, Merging & Local Intercept (PA-450) ----

enum class NativeSlashCommandSource(
    val wireValue: String,
    val displayLabel: String,
    val sortOrder: Int,
) {
    BUILTIN("builtin", "built-in", 0),
    POCKETAGENT("pocketagent", "PocketAgent", 1),
    CUSTOM("custom", "custom", 2),
    SKILL("skill", "skill", 3),
    PLUGIN("plugin", "plugin", 4),
    MCP("mcp", "MCP", 5);

    companion object {
        fun fromWire(raw: String?): NativeSlashCommandSource? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

enum class NativeSlashCommandAvailability(val wireValue: String) {
    AVAILABLE("available"),
    TERMINAL_ONLY("terminal-only");

    companion object {
        fun fromWire(raw: String?): NativeSlashCommandAvailability? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

data class NativeSlashCommandInfo(
    val name: String,
    val description: String,
    val argumentHint: String = "",
    val aliases: List<String> = emptyList(),
    val source: NativeSlashCommandSource? = null,
    val availability: NativeSlashCommandAvailability? = null,
    val availabilityReason: String? = null,
) {
    val id: String get() = "${name.lowercase(Locale.US)}:${source?.wireValue.orEmpty()}"

    val isTerminalOnly: Boolean
        get() = availability == NativeSlashCommandAvailability.TERMINAL_ONLY

    val unavailableReasonText: String
        get() {
            val trimmed = availabilityReason?.trim().orEmpty()
            if (trimmed.isEmpty()) return NativeSlashCommandEngine.DEFAULT_TERMINAL_ONLY_REASON
            if (trimmed.contains("terminal transport", ignoreCase = true)) return trimmed
            return "${NativeSlashCommandEngine.DEFAULT_TERMINAL_ONLY_REASON} — $trimmed"
        }

    companion object {
        fun parse(obj: JsonObject): NativeSlashCommandInfo? {
            val name = obj.slashStr("name")?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val description = obj.slashStr("description").orEmpty()
            val argumentHint = obj.slashStr("argumentHint").orEmpty()
            val aliases = (obj["aliases"] as? JsonArray)
                ?.mapNotNull { entry ->
                    (entry as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                }
                .orEmpty()
            val source = NativeSlashCommandSource.fromWire(obj.slashStr("source"))
            val availability = NativeSlashCommandAvailability.fromWire(obj.slashStr("availability"))
            val reason = obj.slashStr("availabilityReason")?.trim()?.takeIf { it.isNotEmpty() }
            return NativeSlashCommandInfo(
                name = name,
                description = description,
                argumentHint = argumentHint,
                aliases = aliases,
                source = source,
                availability = availability,
                availabilityReason = reason,
            )
        }
    }
}

data class NativeCachedAgentCommands(
    val commands: List<NativeSlashCommandInfo>,
    val exactCwd: Boolean,
    val updatedAt: Long?,
) {
    companion object {
        val EMPTY = NativeCachedAgentCommands(commands = emptyList(), exactCwd = false, updatedAt = null)
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(rawJson: String): NativeCachedAgentCommands {
            val root = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return EMPTY
            val commands = (root["commands"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { cmdObj -> NativeSlashCommandInfo.parse(cmdObj) } }
                .orEmpty()
            val exactCwd = (root["exactCwd"] as? JsonPrimitive)?.booleanOrNull ?: false
            val updatedAt = (root["updatedAt"] as? JsonPrimitive)?.longOrNull
            return NativeCachedAgentCommands(commands = commands, exactCwd = exactCwd, updatedAt = updatedAt)
        }
    }
}

data class NativeSlashCommandParsedInvocation(
    val name: String,
    val args: String,
    val raw: String,
)

data class NativeSlashCommandResolution(
    val commands: List<NativeSlashCommandInfo>,
    val isStale: Boolean,
    val staleNotice: String?,
)

enum class NativeLocalCommandExecutionKind {
    NATIVE,
    SERVER,
    FULL_WEB_ONLY,
}

data class NativeLocalCommandDescriptor(
    val name: String,
    val aliases: List<String> = emptyList(),
    val description: String,
    val argumentHint: String = "",
    val agents: List<String>,
    val execution: NativeLocalCommandExecutionKind,
    val allowWhenStopped: Boolean = false,
    val fullWebReason: String? = null,
)

data class NativeTerminalOnlySlashCommand(
    val name: String,
    val aliases: List<String> = emptyList(),
    val description: String,
    val argumentHint: String = "",
    val source: NativeSlashCommandSource = NativeSlashCommandSource.BUILTIN,
    val reason: String? = null,
)

sealed class NativeSlashCommandInterceptResult {
    data object PassThrough : NativeSlashCommandInterceptResult()
    data class NativeArtifact(val query: String) : NativeSlashCommandInterceptResult()
    data class NativeModelPicker(val query: String) : NativeSlashCommandInterceptResult()
    data class NativeModePicker(val query: String) : NativeSlashCommandInterceptResult()
    data object NativeCopyLastReply : NativeSlashCommandInterceptResult()
    data class NativeExportMarkdown(val filenameArg: String) : NativeSlashCommandInterceptResult()
    data class NativeNewSession(val titleArg: String) : NativeSlashCommandInterceptResult()
    data object NativePlannerClear : NativeSlashCommandInterceptResult()
    data class NativePlannerCompact(val focus: String?) : NativeSlashCommandInterceptResult()
    data object NativePlannerMcp : NativeSlashCommandInterceptResult()
    data object NativePlannerAttach : NativeSlashCommandInterceptResult()
    data class ServerLocalCommand(val name: String, val args: String) : NativeSlashCommandInterceptResult()
    data class FullWebOnly(val command: String, val reason: String) : NativeSlashCommandInterceptResult()
    data class TerminalOnly(val command: String, val reason: String) : NativeSlashCommandInterceptResult()
    data class Blocked(val command: String, val reason: String) : NativeSlashCommandInterceptResult()
}

object NativeSlashCommandCatalog {
    val plannerSlashCommands: List<NativeSlashCommandInfo> = listOf(
        NativeSlashCommandInfo(
            name = "clear",
            description = "Clear the conversation history",
            aliases = listOf("reset"),
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
        NativeSlashCommandInfo(
            name = "context",
            description = "Preview context window and memory candidates (Full Web)",
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
        NativeSlashCommandInfo(
            name = "compact",
            description = "Summarize the conversation so far to free up context",
            argumentHint = "[what to focus on]",
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
        NativeSlashCommandInfo(
            name = "mcp",
            description = "List available MCP servers and tools",
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
        NativeSlashCommandInfo(
            name = "add",
            description = "Add photo or file from this device",
            argumentHint = "<file/photo>",
            aliases = listOf("attach", "photo", "file"),
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
        NativeSlashCommandInfo(
            name = "export",
            description = "Export conversation transcript as Markdown",
            argumentHint = "[filename]",
            source = NativeSlashCommandSource.POCKETAGENT,
        ),
    )

    val artifactDescriptor = NativeLocalCommandDescriptor(
        name = "artifact",
        aliases = listOf("artifacts"),
        description = "Open session artifacts (plans, rendered images, files)",
        argumentHint = "[name]",
        agents = listOf("*"),
        execution = NativeLocalCommandExecutionKind.NATIVE,
        allowWhenStopped = true,
    )

    val claudeLocalDescriptors: List<NativeLocalCommandDescriptor> = listOf(
        NativeLocalCommandDescriptor("model", listOf("models"), "Open the model picker or switch models", "[model]", listOf("claude"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("mode", emptyList(), "Open the agent mode picker or switch operating mode", "[default|plan|acceptEdits|auto|dontAsk]", listOf("claude"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = false),
        NativeLocalCommandDescriptor("copy", emptyList(), "Copy the last assistant reply to the clipboard", "", listOf("claude"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("permissions", emptyList(), "View or switch tool permission mode", "[default|plan|acceptEdits|auto|dontAsk]", listOf("claude"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = false),
        NativeLocalCommandDescriptor("status", emptyList(), "Show session info, account details, and context usage", "", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("agents", emptyList(), "List available subagents", "[filter]", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("mcp", emptyList(), "Inspect, reconnect, or toggle MCP servers", "[status|info|reconnect|enable|disable <name>]", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("tasks", listOf("bashes"), "List or stop running background tasks", "[stop <id|all>]", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("resume", emptyList(), "Open conversation picker to resume a saved chat", "[filter]", listOf("claude"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/resume conversation picker is Full Web only. (Continue this chat directly by typing a message below.)"),
        NativeLocalCommandDescriptor("export", emptyList(), "Export conversation transcript as Markdown", "[filename]", listOf("claude"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("cost", emptyList(), "Show session token/cost usage and rate limits", "", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("help", emptyList(), "List available slash commands for this session", "[filter]", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("add-dir", emptyList(), "Restart session with an additional working directory", "<directory>", listOf("claude"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/add-dir restart with an additional directory is Full Web only."),
        NativeLocalCommandDescriptor("reload-skills", emptyList(), "Reload skills from disk", "", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("reload-plugins", emptyList(), "Reload plugins, commands, agents, and MCP servers", "", listOf("claude"), NativeLocalCommandExecutionKind.SERVER),
    )

    val codexLocalDescriptors: List<NativeLocalCommandDescriptor> = listOf(
        NativeLocalCommandDescriptor("model", listOf("models"), "Open the model picker or switch models", "[model]", listOf("codex"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("new", emptyList(), "Start a new Codex session in this workspace", "[title]", listOf("codex"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("resume", emptyList(), "Open session picker to resume a saved Codex chat", "[filter]", listOf("codex"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/resume session picker is Full Web only. (Continue this chat directly by typing a message below.)"),
        NativeLocalCommandDescriptor("fork", emptyList(), "Fork the current Codex thread into a new session", "[title]", listOf("codex"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/fork is Full Web only."),
        NativeLocalCommandDescriptor("mention", emptyList(), "Mention a file using the @ file picker", "[query]", listOf("codex"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/mention (@ file picker) is Full Web only. Type @ directly in the composer."),
        NativeLocalCommandDescriptor("export", emptyList(), "Export conversation transcript as Markdown", "[filename]", listOf("codex"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
    )

    val opencodeLocalDescriptors: List<NativeLocalCommandDescriptor> = listOf(
        NativeLocalCommandDescriptor("init", emptyList(), "Create or update AGENTS.md for this repository", "[instructions]", listOf("opencode"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("compact", listOf("summarize"), "Compact and summarize the current session history", "", listOf("opencode"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("undo", emptyList(), "Revert the last message and its file changes", "", listOf("opencode"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("redo", emptyList(), "Restore the last undone message and its file changes", "", listOf("opencode"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("share", emptyList(), "Publish this session and create a public share link", "", listOf("opencode"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = false, fullWebReason = "/share requires the public-sharing confirmation dialog in Full Web."),
        NativeLocalCommandDescriptor("models", listOf("model"), "Open the model picker or switch models", "[model]", listOf("opencode"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("sessions", listOf("resume", "continue"), "Open session picker to resume a saved opencode chat", "[filter]", listOf("opencode"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/sessions resume picker is Full Web only."),
        NativeLocalCommandDescriptor("help", emptyList(), "List available slash commands for this session", "[filter]", listOf("opencode"), NativeLocalCommandExecutionKind.SERVER),
    )

    val piLocalDescriptors: List<NativeLocalCommandDescriptor> = listOf(
        NativeLocalCommandDescriptor("model", listOf("models"), "Open the model picker or switch models (set_model)", "[provider/model]", listOf("pi"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("thinking", emptyList(), "View or set the model thinking level (set_thinking_level)", "[off|minimal|low|medium|high|xhigh|max]", listOf("pi"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("compact", emptyList(), "Compact conversation context to reduce token usage", "[instructions]", listOf("pi"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("new", emptyList(), "Start a new pi session in this workspace", "[title]", listOf("pi"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("session", emptyList(), "Show current pi session state and statistics", "", listOf("pi"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("stats", emptyList(), "Show pi session token usage, cost, and context stats", "", listOf("pi"), NativeLocalCommandExecutionKind.SERVER),
        NativeLocalCommandDescriptor("export", emptyList(), "Export session transcript as HTML and download it", "[filename]", listOf("pi"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = false, fullWebReason = "pi /export (HTML export) is Full Web only."),
        NativeLocalCommandDescriptor("copy", emptyList(), "Copy the last assistant reply to the clipboard", "", listOf("pi"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
    )

    val agyLocalDescriptors: List<NativeLocalCommandDescriptor> = listOf(
        NativeLocalCommandDescriptor("model", emptyList(), "Open the model picker or switch models", "[model]", listOf("agy"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
        NativeLocalCommandDescriptor("mode", emptyList(), "Open the agent mode picker or switch operating mode", "[default|plan|accept-edits|auto]", listOf("agy"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = false),
        NativeLocalCommandDescriptor("resume", emptyList(), "Open session picker to resume a saved agy conversation", "[filter]", listOf("agy"), NativeLocalCommandExecutionKind.FULL_WEB_ONLY, allowWhenStopped = true, fullWebReason = "/resume conversation picker is Full Web only. (Continue this chat directly by typing a message below.)"),
        NativeLocalCommandDescriptor("export", emptyList(), "Export conversation transcript as Markdown", "[filename]", listOf("agy"), NativeLocalCommandExecutionKind.NATIVE, allowWhenStopped = true),
    )

    val allCodingLocalDescriptors: List<NativeLocalCommandDescriptor> =
        listOf(artifactDescriptor) +
            claudeLocalDescriptors +
            codexLocalDescriptors +
            opencodeLocalDescriptors +
            piLocalDescriptors +
            agyLocalDescriptors

    val claudeTerminalOnlyCommands: List<NativeTerminalOnlySlashCommand> = listOf(
        NativeTerminalOnlySlashCommand("theme", emptyList(), "Change Claude Code color theme", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("vim", emptyList(), "Toggle Vim editor keybindings", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("ide", emptyList(), "Manage IDE integrations and connections", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("terminal-setup", emptyList(), "Install terminal keybinding integration", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("keybindings", emptyList(), "Customize interactive CLI keybindings", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("statusline", emptyList(), "Configure the terminal status line", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("color", emptyList(), "Set terminal prompt bar color", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("login", emptyList(), "Sign in to your Anthropic account", reason = "Requires interactive terminal login"),
        NativeTerminalOnlySlashCommand("logout", emptyList(), "Sign out of your Anthropic account", reason = "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand("upgrade", emptyList(), "Upgrade Claude subscription plan", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("privacy-settings", emptyList(), "View and update privacy settings", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("install-github-app", emptyList(), "Set up the Claude GitHub App", reason = "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand("install-slack-app", emptyList(), "Set up the Claude Slack App", reason = "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand("chrome", emptyList(), "Connect Claude in Chrome browser extension", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("desktop", emptyList(), "Continue session in Claude Desktop", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("mobile", emptyList(), "Show QR code for the Claude mobile app", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("remote-control", emptyList(), "Start interactive terminal remote-control bridge", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("stickers", emptyList(), "Order Claude Code stickers", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("exit", listOf("quit"), "Exit the interactive CLI process", reason = "Use PocketAgent Stop to end a structured session"),
    )

    val codexTerminalOnlyCommands: List<NativeTerminalOnlySlashCommand> = listOf(
        NativeTerminalOnlySlashCommand("vim", emptyList(), "Toggle Vim editor keybindings", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("keymap", emptyList(), "Remap interactive TUI keyboard shortcuts", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("theme", emptyList(), "Choose a syntax highlighting theme", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("pets", emptyList(), "Choose or hide the terminal pet", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("raw", emptyList(), "Toggle raw scrollback mode for terminal selection", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("statusline", emptyList(), "Configure items shown in the terminal status line", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("title", emptyList(), "Configure items shown in the terminal title", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("ide", emptyList(), "Include selection and open files from your IDE", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("fast", emptyList(), "Toggle fast speed mode", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("copy", emptyList(), "Copy the last response to clipboard", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("clear", emptyList(), "Clear the terminal and start a new chat", reason = "Use /new in structured sessions"),
        NativeTerminalOnlySlashCommand("exit", listOf("quit"), "Exit Codex", reason = "Use PocketAgent Stop to end a structured session"),
        NativeTerminalOnlySlashCommand("side", emptyList(), "Start a side conversation", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("agent", emptyList(), "Switch between subagents or open the agent command center", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("approve", emptyList(), "Approve a retry of a recent auto-review denial", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("import", emptyList(), "Import setup, project, and recent chats from Claude Code", reason = "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand("feedback", emptyList(), "Send logs to maintainers or save a diagnostic ZIP", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("voice", emptyList(), "Start or stop Codex CLI voice mode", reason = "Use PocketAgent's mic button for voice input"),
        NativeTerminalOnlySlashCommand("rc", emptyList(), "Manage remote control for the local Codex background server", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("app", emptyList(), "Continue this session in the Codex Desktop app", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("recap", emptyList(), "Summarize the current conversation in the TUI", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("debug-config", emptyList(), "Show config layers and requirement sources", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("rollout", emptyList(), "Print the rollout file path", reason = "Interactive terminal UI only"),
    )

    val opencodeTerminalOnlyCommands: List<NativeTerminalOnlySlashCommand> = listOf(
        NativeTerminalOnlySlashCommand("themes", listOf("theme"), "Change OpenCode color theme", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("editor", emptyList(), "Open external \$EDITOR to compose a message", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("connect", emptyList(), "Connect a provider via interactive auth flow", reason = "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand("details", emptyList(), "Toggle tool execution details in the TUI", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("exit", listOf("quit", "q"), "Exit OpenCode", reason = "Use PocketAgent Stop to end a structured session"),
    )

    val piTerminalOnlyCommands: List<NativeTerminalOnlySlashCommand> = listOf(
        NativeTerminalOnlySlashCommand("settings", emptyList(), "Open pi interactive settings menu", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("hotkeys", emptyList(), "Show active pi keyboard shortcuts", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("theme", listOf("themes"), "Change pi color theme", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("login", emptyList(), "Add provider authentication", reason = "Requires interactive terminal login"),
        NativeTerminalOnlySlashCommand("logout", emptyList(), "Remove provider authentication", reason = "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand("scoped-models", emptyList(), "Configure models used by interactive cycling", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("tree", emptyList(), "Navigate the interactive session tree", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("reload", emptyList(), "Reload keybindings, extensions, skills, templates, and themes", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("changelog", emptyList(), "Show pi changelog entries", reason = "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand("quit", listOf("exit"), "Quit pi", reason = "Use PocketAgent Stop to end a structured session"),
    )

    fun terminalOnlyCommands(agentId: String?): List<NativeTerminalOnlySlashCommand> =
        when (NativeSlashCommandEngine.canonicalAgentFamily(agentId)) {
            "claude" -> claudeTerminalOnlyCommands
            "codex" -> codexTerminalOnlyCommands
            "opencode" -> opencodeTerminalOnlyCommands
            "pi" -> piTerminalOnlyCommands
            else -> emptyList()
        }
}

object NativeSlashCommandEngine {
    const val DEFAULT_TERMINAL_ONLY_REASON = "Only in the terminal transport"
    const val STALE_CACHED_NOTICE = "Cached from last session — may change once live"
    const val STALE_OTHER_WORKSPACE_NOTICE = "Cached from another workspace — may change once live"
    private const val UNKNOWN_SOURCE_ORDER = 6

    fun usesClaudeTranscripts(agentId: String?): Boolean {
        val lower = agentId?.trim()?.lowercase(Locale.US) ?: return false
        if (lower.isEmpty()) return false
        return lower == "claude" || lower.startsWith("custom-claude:")
    }

    fun canonicalAgentFamily(agentId: String?): String {
        val raw = agentId?.trim().orEmpty()
        if (raw.isEmpty()) return ""
        if (usesClaudeTranscripts(raw)) return "claude"
        return raw.lowercase(Locale.US)
    }

    fun localCommandAppliesToAgent(agents: List<String>, agentId: String?): Boolean {
        if ("*" in agents) return true
        val raw = agentId?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val canonical = canonicalAgentFamily(raw)
        val exact = raw.lowercase(Locale.US)
        return agents.any { target ->
            val norm = target.trim().lowercase(Locale.US)
            norm == "*" || norm == canonical || norm == exact
        }
    }

    /** Returns the fragment after a leading `/` when composer text triggers the `/` picker (`^\/(\S*)$`). */
    fun slashFragment(text: String): String? {
        if (!text.startsWith("/")) return null
        val rest = text.substring(1)
        if (rest.any { it.isWhitespace() }) return null
        return rest
    }

    /** Parses a leading `/command [args]` invocation. */
    fun parseInvocation(text: String): NativeSlashCommandParsedInvocation? {
        val trimmed = text.trim()
        if (!trimmed.startsWith("/") || trimmed.length < 2) return null
        var idx = 1
        while (idx < trimmed.length) {
            val c = trimmed[idx]
            val ok = (c in 'A'..'Z') || (c in 'a'..'z') || (c in '0'..'9') || c == '_' || c == ':' || c == '-'
            if (!ok) break
            idx += 1
        }
        val namePart = trimmed.substring(1, idx)
        if (namePart.isEmpty()) return null

        return if (idx < trimmed.length) {
            if (!trimmed[idx].isWhitespace()) return null
            val args = trimmed.substring(idx).trim()
            NativeSlashCommandParsedInvocation(
                name = namePart.lowercase(Locale.US),
                args = args,
                raw = trimmed,
            )
        } else {
            NativeSlashCommandParsedInvocation(
                name = namePart.lowercase(Locale.US),
                args = "",
                raw = trimmed,
            )
        }
    }

    fun filterCommands(
        commands: List<NativeSlashCommandInfo>,
        fragment: String,
        max: Int? = null,
    ): List<NativeSlashCommandInfo> {
        val needle = fragment.lowercase(Locale.US)
        val matched = commands.mapNotNull { cmd ->
            val rank = matchRank(cmd, needle) ?: return@mapNotNull null
            cmd to rank
        }.sortedWith(
            compareBy<Pair<NativeSlashCommandInfo, Int>> { it.second }
                .thenBy { if (it.first.isTerminalOnly) 1 else 0 }
                .thenBy { it.first.source?.sortOrder ?: UNKNOWN_SOURCE_ORDER }
                .thenBy { it.first.name.lowercase(Locale.US) }
                .thenBy { it.first.name },
        ).map { it.first }

        return if (max != null && max >= 0 && matched.size > max) matched.take(max) else matched
    }

    fun pickText(command: NativeSlashCommandInfo, skillPrefix: String = "/"): String? {
        if (command.isTerminalOnly) return null
        if (command.name.equals("mention", ignoreCase = true)) return "/mention "
        if (command.source == NativeSlashCommandSource.SKILL && skillPrefix == "$") {
            return "\$${command.name} "
        }
        return "/${command.name} "
    }

    fun resolveEffectiveCommands(
        liveCommands: List<NativeSlashCommandInfo>,
        commandsLive: Boolean,
        sessionAlive: Boolean,
        switchingResumeAgent: Boolean = false,
        cached: NativeCachedAgentCommands,
    ): NativeSlashCommandResolution {
        if (sessionAlive && commandsLive) {
            return NativeSlashCommandResolution(commands = liveCommands, isStale = false, staleNotice = null)
        }
        if (!sessionAlive && commandsLive && !switchingResumeAgent && liveCommands.isNotEmpty()) {
            return NativeSlashCommandResolution(commands = liveCommands, isStale = true, staleNotice = STALE_CACHED_NOTICE)
        }
        if (cached.commands.isNotEmpty()) {
            return NativeSlashCommandResolution(
                commands = cached.commands,
                isStale = true,
                staleNotice = if (cached.exactCwd) STALE_CACHED_NOTICE else STALE_OTHER_WORKSPACE_NOTICE,
            )
        }
        return NativeSlashCommandResolution(commands = emptyList(), isStale = false, staleNotice = null)
    }

    fun enabledLocalDescriptors(
        agentId: String?,
        artifactsSupported: Boolean,
        hasArtifacts: Boolean,
    ): List<NativeLocalCommandDescriptor> {
        val family = canonicalAgentFamily(agentId)
        return NativeSlashCommandCatalog.allCodingLocalDescriptors.filter { desc ->
            if (!localCommandAppliesToAgent(desc.agents, agentId)) return@filter false
            if (desc.name == "artifact") {
                artifactsSupported || hasArtifacts || family == "agy"
            } else {
                true
            }
        }
    }

    fun isFullWebOnlyCommand(
        command: NativeSlashCommandInfo,
        agentId: String?,
        isPlannerChat: Boolean,
    ): Boolean {
        val lower = command.name.lowercase(Locale.US)
        if (isPlannerChat) return lower == "context"
        return NativeSlashCommandCatalog.allCodingLocalDescriptors.any { desc ->
            localCommandAppliesToAgent(desc.agents, agentId) &&
                desc.execution == NativeLocalCommandExecutionKind.FULL_WEB_ONLY &&
                matchesDescriptor(desc, lower)
        }
    }

    fun mergeCommandsForAgent(
        agentCommands: List<NativeSlashCommandInfo>,
        agentId: String?,
        artifactsSupported: Boolean = false,
        hasArtifacts: Boolean = false,
    ): List<NativeSlashCommandInfo> {
        val locals = enabledLocalDescriptors(agentId, artifactsSupported, hasArtifacts)
        val withLocals = mergeLocalCommands(agentCommands, locals)
        val terminalOnly = NativeSlashCommandCatalog.terminalOnlyCommands(agentId)
        return applyTerminalOnly(withLocals, terminalOnly)
    }

    fun interceptCodingSessionSend(
        text: String,
        hasAttachments: Boolean,
        agentId: String?,
        sessionAlive: Boolean,
        bootResuming: Boolean,
        artifactsSupported: Boolean,
        hasArtifacts: Boolean,
        effectiveCommands: List<NativeSlashCommandInfo>,
    ): NativeSlashCommandInterceptResult {
        if (hasAttachments) return NativeSlashCommandInterceptResult.PassThrough
        val parsed = parseInvocation(text) ?: return NativeSlashCommandInterceptResult.PassThrough

        val locals = enabledLocalDescriptors(agentId, artifactsSupported, hasArtifacts)
        val matched = locals.firstOrNull { matchesDescriptor(it, parsed.name) }
        if (matched != null) {
            return when (matched.execution) {
                NativeLocalCommandExecutionKind.FULL_WEB_ONLY -> {
                    if (matched.name == "add-dir" && parsed.args.isEmpty()) {
                        if (sessionAlive && !bootResuming) {
                            NativeSlashCommandInterceptResult.ServerLocalCommand("add-dir", "")
                        } else {
                            NativeSlashCommandInterceptResult.Blocked(
                                command = matched.name,
                                reason = if (bootResuming) {
                                    "Session is still resuming — run /add-dir once it is live."
                                } else {
                                    "Start or resume the session before running /add-dir."
                                },
                            )
                        }
                    } else {
                        NativeSlashCommandInterceptResult.FullWebOnly(
                            command = matched.name,
                            reason = matched.fullWebReason ?: "/${matched.name} is Full Web only.",
                        )
                    }
                }

                NativeLocalCommandExecutionKind.SERVER -> when {
                    bootResuming -> NativeSlashCommandInterceptResult.Blocked(
                        matched.name,
                        "Session is still resuming — run /${matched.name} once it is live.",
                    )
                    !sessionAlive -> NativeSlashCommandInterceptResult.Blocked(
                        matched.name,
                        "Start or resume the session before running /${matched.name}.",
                    )
                    else -> NativeSlashCommandInterceptResult.ServerLocalCommand(matched.name, parsed.args)
                }

                NativeLocalCommandExecutionKind.NATIVE -> {
                    if (!sessionAlive && !matched.allowWhenStopped) {
                        val msg = if (bootResuming) {
                            "Session is still resuming — run /${matched.name} once it is live."
                        } else {
                            "Start or resume the session before running /${matched.name}."
                        }
                        return NativeSlashCommandInterceptResult.Blocked(matched.name, msg)
                    }
                    when (matched.name) {
                        "artifact" -> NativeSlashCommandInterceptResult.NativeArtifact(parsed.args)
                        "model", "models" -> NativeSlashCommandInterceptResult.NativeModelPicker(parsed.args)
                        "mode" -> NativeSlashCommandInterceptResult.NativeModePicker(parsed.args)
                        "permissions" -> when {
                            parsed.args.isEmpty() -> NativeSlashCommandInterceptResult.NativeModePicker("")
                            bootResuming -> NativeSlashCommandInterceptResult.Blocked(
                                "permissions",
                                "Session is still resuming — run /permissions once it is live.",
                            )
                            !sessionAlive -> NativeSlashCommandInterceptResult.Blocked(
                                "permissions",
                                "Start or resume the session before running /permissions.",
                            )
                            else -> NativeSlashCommandInterceptResult.ServerLocalCommand("permissions", parsed.args)
                        }
                        "copy" -> NativeSlashCommandInterceptResult.NativeCopyLastReply
                        "export" -> NativeSlashCommandInterceptResult.NativeExportMarkdown(parsed.args)
                        "new" -> NativeSlashCommandInterceptResult.NativeNewSession(parsed.args)
                        else -> NativeSlashCommandInterceptResult.FullWebOnly(matched.name, "/${matched.name} is Full Web only.")
                    }
                }
            }
        }

        // Hold back known local commands while session agent metadata is still loading.
        if (canonicalAgentFamily(agentId).isEmpty() &&
            NativeSlashCommandCatalog.allCodingLocalDescriptors.any { matchesDescriptor(it, parsed.name) }
        ) {
            return NativeSlashCommandInterceptResult.Blocked(
                command = parsed.name,
                reason = "Session details are still loading — try /${parsed.name} again in a moment.",
            )
        }

        val serverCmd = effectiveCommands.firstOrNull {
            it.source == NativeSlashCommandSource.POCKETAGENT && !it.isTerminalOnly && matchesInfo(it, parsed.name)
        }
        if (serverCmd != null) {
            return when {
                bootResuming -> NativeSlashCommandInterceptResult.Blocked(
                    serverCmd.name,
                    "Session is still resuming — run /${serverCmd.name} once it is live.",
                )
                !sessionAlive -> NativeSlashCommandInterceptResult.Blocked(
                    serverCmd.name,
                    "Start or resume the session before running /${serverCmd.name}.",
                )
                else -> NativeSlashCommandInterceptResult.ServerLocalCommand(serverCmd.name, parsed.args)
            }
        }

        val advertised = effectiveCommands.firstOrNull { matchesInfo(it, parsed.name) }
        if (advertised != null) {
            if (advertised.isTerminalOnly) {
                val suffix = advertised.availabilityReason?.trim()?.takeIf { it.isNotEmpty() }?.let { " ($it)" }.orEmpty()
                return NativeSlashCommandInterceptResult.TerminalOnly(
                    command = advertised.name,
                    reason = "/${advertised.name} is only available in interactive terminal mode$suffix.",
                )
            }
            return NativeSlashCommandInterceptResult.PassThrough
        }

        val staticTerm = NativeSlashCommandCatalog.terminalOnlyCommands(agentId).firstOrNull { entry ->
            entry.name.lowercase(Locale.US) == parsed.name ||
                entry.aliases.any { it.lowercase(Locale.US) == parsed.name }
        }
        if (staticTerm != null) {
            val suffix = staticTerm.reason?.trim()?.takeIf { it.isNotEmpty() }?.let { " ($it)" }.orEmpty()
            return NativeSlashCommandInterceptResult.TerminalOnly(
                command = staticTerm.name,
                reason = "/${staticTerm.name} is only available in interactive terminal mode$suffix.",
            )
        }

        return NativeSlashCommandInterceptResult.PassThrough
    }

    fun interceptPlannerChatSend(
        text: String,
        hasAttachments: Boolean,
        isBusy: Boolean,
    ): NativeSlashCommandInterceptResult {
        if (hasAttachments) return NativeSlashCommandInterceptResult.PassThrough
        val parsed = parseInvocation(text.trim()) ?: return NativeSlashCommandInterceptResult.PassThrough

        // `/export` and `/context` always give clear behavior even if busy.
        if (parsed.name == "export") {
            return NativeSlashCommandInterceptResult.NativeExportMarkdown(parsed.args)
        }
        if (parsed.name == "context") {
            return NativeSlashCommandInterceptResult.FullWebOnly(
                command = "context",
                reason = "/context preview drawer is Full Web only.",
            )
        }

        if (isBusy) {
            return NativeSlashCommandInterceptResult.Blocked(
                command = parsed.name,
                reason = "Wait for the current turn to finish before running /${parsed.name}.",
            )
        }

        return when (parsed.name) {
            "clear", "reset" -> NativeSlashCommandInterceptResult.NativePlannerClear
            "compact" -> NativeSlashCommandInterceptResult.NativePlannerCompact(parsed.args.ifEmpty { null })
            "mcp" -> NativeSlashCommandInterceptResult.NativePlannerMcp
            "add", "attach", "photo", "file" -> NativeSlashCommandInterceptResult.NativePlannerAttach
            else -> NativeSlashCommandInterceptResult.PassThrough
        }
    }

    fun validateQueuedCodingPromptEdit(
        text: String,
        agentId: String?,
        sessionAlive: Boolean,
        bootResuming: Boolean,
        artifactsSupported: Boolean,
        hasArtifacts: Boolean,
        effectiveCommands: List<NativeSlashCommandInfo>,
    ): String? {
        val result = interceptCodingSessionSend(
            text = text,
            hasAttachments = false,
            agentId = agentId,
            sessionAlive = sessionAlive,
            bootResuming = bootResuming,
            artifactsSupported = artifactsSupported,
            hasArtifacts = hasArtifacts,
            effectiveCommands = effectiveCommands,
        )
        return queuedEditRejectionReason(result, text)
    }

    fun validateQueuedPlannerPromptEdit(
        text: String,
        isBusy: Boolean,
    ): String? {
        val unbusy = interceptPlannerChatSend(text = text, hasAttachments = false, isBusy = false)
        queuedEditRejectionReason(unbusy, text)?.let { return it }
        if (isBusy) {
            val busy = interceptPlannerChatSend(text = text, hasAttachments = false, isBusy = true)
            return queuedEditRejectionReason(busy, text)
        }
        return null
    }

    private fun queuedEditRejectionReason(
        result: NativeSlashCommandInterceptResult,
        rawText: String,
    ): String? = when (result) {
        NativeSlashCommandInterceptResult.PassThrough -> null
        is NativeSlashCommandInterceptResult.FullWebOnly -> result.reason
        is NativeSlashCommandInterceptResult.TerminalOnly -> result.reason
        is NativeSlashCommandInterceptResult.Blocked -> result.reason
        is NativeSlashCommandInterceptResult.ServerLocalCommand ->
            "/${result.name} cannot be queued — run it directly from the composer."
        is NativeSlashCommandInterceptResult.NativeArtifact,
        is NativeSlashCommandInterceptResult.NativeModelPicker,
        is NativeSlashCommandInterceptResult.NativeModePicker,
        NativeSlashCommandInterceptResult.NativeCopyLastReply,
        is NativeSlashCommandInterceptResult.NativeExportMarkdown,
        is NativeSlashCommandInterceptResult.NativeNewSession,
        NativeSlashCommandInterceptResult.NativePlannerClear,
        is NativeSlashCommandInterceptResult.NativePlannerCompact,
        NativeSlashCommandInterceptResult.NativePlannerMcp,
        NativeSlashCommandInterceptResult.NativePlannerAttach,
        -> {
            val cmdName = parseInvocation(rawText)?.name ?: "command"
            "/$cmdName cannot be queued — run it directly from the composer."
        }
    }

    private fun matchRank(command: NativeSlashCommandInfo, needle: String): Int? {
        if (needle.isEmpty()) return 0
        val nameLower = command.name.lowercase(Locale.US)
        if (nameLower.startsWith(needle) || command.aliases.any { it.lowercase(Locale.US).startsWith(needle) }) {
            return 0
        }
        if (nameLower.contains(needle) || command.aliases.any { it.lowercase(Locale.US).contains(needle) }) {
            return 1
        }
        return null
    }

    private fun matchesDescriptor(desc: NativeLocalCommandDescriptor, tokenLower: String): Boolean =
        desc.name.lowercase(Locale.US) == tokenLower || desc.aliases.any { it.lowercase(Locale.US) == tokenLower }

    private fun matchesInfo(info: NativeSlashCommandInfo, tokenLower: String): Boolean =
        info.name.lowercase(Locale.US) == tokenLower || info.aliases.any { it.lowercase(Locale.US) == tokenLower }

    private fun nameSet(name: String, aliases: List<String>): MutableSet<String> {
        val set = mutableSetOf(name.lowercase(Locale.US))
        for (a in aliases) set.add(a.lowercase(Locale.US))
        return set
    }

    private fun collides(nameA: String, aliasesA: List<String>, nameB: String, aliasesB: List<String>): Boolean {
        val setA = nameSet(nameA, aliasesA)
        if (nameB.lowercase(Locale.US) in setA) return true
        return aliasesB.any { it.lowercase(Locale.US) in setA }
    }

    private fun mergeAliases(
        existingName: String,
        existingAliases: List<String>,
        incomingName: String,
        incomingAliases: List<String>,
    ): List<String> {
        val seen = nameSet(existingName, existingAliases)
        val merged = existingAliases.toMutableList()
        for (candidate in listOf(incomingName) + incomingAliases) {
            if (seen.add(candidate.lowercase(Locale.US))) {
                merged.add(candidate)
            }
        }
        return merged
    }

    private fun mergeLocalCommands(
        agentCommands: List<NativeSlashCommandInfo>,
        localDescriptors: List<NativeLocalCommandDescriptor>,
    ): List<NativeSlashCommandInfo> {
        if (localDescriptors.isEmpty()) return agentCommands
        val updated = agentCommands.toMutableList()
        val added = mutableListOf<NativeSlashCommandInfo>()

        for (local in localDescriptors) {
            val existingIdx = updated.indexOfFirst { collides(it.name, it.aliases, local.name, local.aliases) }
            if (existingIdx >= 0) {
                val existing = updated[existingIdx]
                updated[existingIdx] = NativeSlashCommandInfo(
                    name = existing.name,
                    description = existing.description.ifEmpty { local.description },
                    argumentHint = existing.argumentHint.ifEmpty { local.argumentHint },
                    aliases = mergeAliases(existing.name, existing.aliases, local.name, local.aliases),
                    source = NativeSlashCommandSource.POCKETAGENT,
                    availability = null,
                    availabilityReason = null,
                )
                continue
            }
            val addedIdx = added.indexOfFirst { collides(it.name, it.aliases, local.name, local.aliases) }
            if (addedIdx >= 0) {
                val existing = added[addedIdx]
                added[addedIdx] = NativeSlashCommandInfo(
                    name = existing.name,
                    description = existing.description.ifEmpty { local.description },
                    argumentHint = existing.argumentHint.ifEmpty { local.argumentHint },
                    aliases = mergeAliases(existing.name, existing.aliases, local.name, local.aliases),
                    source = NativeSlashCommandSource.POCKETAGENT,
                    availability = null,
                    availabilityReason = null,
                )
                continue
            }
            added.add(
                NativeSlashCommandInfo(
                    name = local.name,
                    description = local.description,
                    argumentHint = local.argumentHint,
                    aliases = local.aliases,
                    source = NativeSlashCommandSource.POCKETAGENT,
                ),
            )
        }
        return added + updated
    }

    private fun applyTerminalOnly(
        commands: List<NativeSlashCommandInfo>,
        terminalOnly: List<NativeTerminalOnlySlashCommand>,
    ): List<NativeSlashCommandInfo> {
        if (terminalOnly.isEmpty()) return commands
        val result = commands.toMutableList()
        for (entry in terminalOnly) {
            val existingIdx = result.indexOfFirst { collides(it.name, it.aliases, entry.name, entry.aliases) }
            if (existingIdx >= 0) {
                val existing = result[existingIdx]
                if (existing.source == NativeSlashCommandSource.POCKETAGENT) continue
                val reason = entry.reason?.trim()?.takeIf { it.isNotEmpty() }
                    ?: existing.availabilityReason?.trim()?.takeIf { it.isNotEmpty() }
                result[existingIdx] = NativeSlashCommandInfo(
                    name = existing.name,
                    description = existing.description.ifEmpty { entry.description },
                    argumentHint = existing.argumentHint.ifEmpty { entry.argumentHint },
                    aliases = mergeAliases(existing.name, existing.aliases, entry.name, entry.aliases),
                    source = existing.source,
                    availability = NativeSlashCommandAvailability.TERMINAL_ONLY,
                    availabilityReason = reason,
                )
                continue
            }
            result.add(
                NativeSlashCommandInfo(
                    name = entry.name,
                    description = entry.description,
                    argumentHint = entry.argumentHint,
                    aliases = entry.aliases,
                    source = entry.source,
                    availability = NativeSlashCommandAvailability.TERMINAL_ONLY,
                    availabilityReason = entry.reason?.trim()?.takeIf { it.isNotEmpty() },
                ),
            )
        }
        return result
    }
}

private fun JsonObject.slashStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
