import Foundation

// MARK: - Slash Commands Catalog, Filtering, Merging & Local Intercept (PA-439)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Mirrors `packages/protocol/src/local-commands.ts`, `apps/web/src/agent/local-commands.ts`,
// `apps/web/src/agent/cached-commands.ts`, `apps/web/src/components/PromptBox.tsx`, and
// `PLANNER_SLASH_COMMANDS` in `apps/web/src/components/PlannerChatPane.tsx`.

/// Origin of a slash command, used by the `/` picker to group built-ins first
/// and show a source label per row (`packages/protocol/src/agent-events.ts`).
public enum NativeSlashCommandSource: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case builtin
    case pocketagent
    case custom
    case skill
    case plugin
    case mcp

    public var displayLabel: String {
        switch self {
        case .builtin: return "built-in"
        case .pocketagent: return "PocketAgent"
        case .custom: return "custom"
        case .skill: return "skill"
        case .plugin: return "plugin"
        case .mcp: return "MCP"
        }
    }

    public var sortOrder: Int {
        switch self {
        case .builtin: return 0
        case .pocketagent: return 1
        case .custom: return 2
        case .skill: return 3
        case .plugin: return 4
        case .mcp: return 5
        }
    }
}

/// Whether a slash command can run in the current structured session or only in
/// the interactive terminal transport.
public enum NativeSlashCommandAvailability: String, Codable, Equatable, Hashable, Sendable {
    case available
    case terminalOnly = "terminal-only"
}

/// One slash command advertised by `commands_available`, `GET /api/agents/:id/commands`,
/// local PocketAgent descriptors, or `PLANNER_SLASH_COMMANDS`.
public struct NativeSlashCommandInfo: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(name.lowercased()):\(source?.rawValue ?? "")" }
    public let name: String
    public let description: String
    public let argumentHint: String
    public let aliases: [String]
    public let source: NativeSlashCommandSource?
    public let availability: NativeSlashCommandAvailability?
    public let availabilityReason: String?

    public init(
        name: String,
        description: String,
        argumentHint: String = "",
        aliases: [String] = [],
        source: NativeSlashCommandSource? = nil,
        availability: NativeSlashCommandAvailability? = nil,
        availabilityReason: String? = nil
    ) {
        self.name = name
        self.description = description
        self.argumentHint = argumentHint
        self.aliases = aliases
        self.source = source
        self.availability = availability
        self.availabilityReason = availabilityReason
    }

    public var isTerminalOnly: Bool {
        availability == .terminalOnly
    }

    public var unavailableReasonText: String {
        let trimmed = availabilityReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            return NativeSlashCommandEngine.defaultTerminalOnlyReason
        }
        if trimmed.range(of: "terminal transport", options: .caseInsensitive) != nil {
            return trimmed
        }
        return "\(NativeSlashCommandEngine.defaultTerminalOnlyReason) — \(trimmed)"
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeSlashCommandInfo? {
        guard let name = raw["name"] as? String else { return nil }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return nil }
        let description = (raw["description"] as? String) ?? ""
        let argumentHint = (raw["argumentHint"] as? String) ?? ""
        let aliases = (raw["aliases"] as? [Any] ?? []).compactMap { entry -> String? in
            guard let s = entry as? String else { return nil }
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        let source = (raw["source"] as? String).flatMap(NativeSlashCommandSource.init(rawValue:))
        let availability = (raw["availability"] as? String).flatMap(NativeSlashCommandAvailability.init(rawValue:))
        let reason = (raw["availabilityReason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return NativeSlashCommandInfo(
            name: trimmedName,
            description: description,
            argumentHint: argumentHint,
            aliases: aliases,
            source: source,
            availability: availability,
            availabilityReason: (reason?.isEmpty == false) ? reason : nil
        )
    }
}

/// Cached slash command payload decoded from `GET [/h/<hostId>]/api/agents/:id/commands`.
public struct NativeCachedAgentCommands: Equatable, Sendable {
    public static let empty = NativeCachedAgentCommands(commands: [], exactCwd: false, updatedAt: nil)

    public let commands: [NativeSlashCommandInfo]
    public let exactCwd: Bool
    public let updatedAt: Int64?

    public init(commands: [NativeSlashCommandInfo], exactCwd: Bool, updatedAt: Int64?) {
        self.commands = commands
        self.exactCwd = exactCwd
        self.updatedAt = updatedAt
    }

    public static func parse(data: Data) -> NativeCachedAgentCommands {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return .empty
        }
        let rawCommands = raw["commands"] as? [[String: Any]] ?? []
        let commands = rawCommands.compactMap(NativeSlashCommandInfo.parse(dictionary:))
        let exactCwd = (raw["exactCwd"] as? Bool) ?? false
        let updatedAt: Int64?
        if let n = raw["updatedAt"] as? Int64 { updatedAt = n }
        else if let n = raw["updatedAt"] as? Int { updatedAt = Int64(n) }
        else if let n = raw["updatedAt"] as? NSNumber { updatedAt = n.int64Value }
        else { updatedAt = nil }
        return NativeCachedAgentCommands(commands: commands, exactCwd: exactCwd, updatedAt: updatedAt)
    }
}

/// Parsed leading `/command [args]` invocation.
public struct NativeSlashCommandParsedInvocation: Equatable, Hashable, Sendable {
    public let name: String
    public let args: String
    public let raw: String

    public init(name: String, args: String, raw: String) {
        self.name = name
        self.args = args
        self.raw = raw
    }
}

/// Effective slash command list and staleness state for a composer.
public struct NativeSlashCommandResolution: Equatable, Sendable {
    public let commands: [NativeSlashCommandInfo]
    public let isStale: Bool
    public let staleNotice: String?

    public init(commands: [NativeSlashCommandInfo], isStale: Bool, staleNotice: String?) {
        self.commands = commands
        self.isStale = isStale
        self.staleNotice = staleNotice
    }
}

/// Where a PocketAgent local command executes in the native client.
public enum NativeLocalCommandExecutionKind: String, Equatable, Hashable, Sendable {
    case native
    case server
    case fullWebOnly
}

/// Static descriptor for a PocketAgent-handled local command.
public struct NativeLocalCommandDescriptor: Equatable, Hashable, Sendable {
    public let name: String
    public let aliases: [String]
    public let description: String
    public let argumentHint: String
    public let agents: [String]
    public let execution: NativeLocalCommandExecutionKind
    public let allowWhenStopped: Bool
    public let fullWebReason: String?

    public init(
        name: String,
        aliases: [String] = [],
        description: String,
        argumentHint: String = "",
        agents: [String],
        execution: NativeLocalCommandExecutionKind,
        allowWhenStopped: Bool = false,
        fullWebReason: String? = nil
    ) {
        self.name = name
        self.aliases = aliases
        self.description = description
        self.argumentHint = argumentHint
        self.agents = agents
        self.execution = execution
        self.allowWhenStopped = allowWhenStopped
        self.fullWebReason = fullWebReason
    }
}

/// Static descriptor for a CLI slash command only supported in terminal transport.
public struct NativeTerminalOnlySlashCommand: Equatable, Hashable, Sendable {
    public let name: String
    public let aliases: [String]
    public let description: String
    public let argumentHint: String
    public let source: NativeSlashCommandSource
    public let reason: String?

    public init(
        name: String,
        aliases: [String] = [],
        description: String,
        argumentHint: String = "",
        source: NativeSlashCommandSource = .builtin,
        reason: String? = nil
    ) {
        self.name = name
        self.aliases = aliases
        self.description = description
        self.argumentHint = argumentHint
        self.source = source
        self.reason = reason
    }
}

/// Outcome of intercepting a composer send before it can ever be sent as plain prompt text.
public enum NativeSlashCommandInterceptResult: Equatable, Sendable {
    case passThrough
    case nativeArtifact(query: String)
    case nativeModelPicker(query: String)
    case nativeModePicker(query: String)
    case nativeCopyLastReply
    case nativeExportMarkdown(filenameArg: String)
    case nativeNewSession(titleArg: String)
    case nativePlannerClear
    case nativePlannerCompact(focus: String?)
    case nativePlannerMcp
    case nativePlannerAttach
    case serverLocalCommand(name: String, args: String)
    case fullWebOnly(command: String, reason: String)
    case terminalOnly(command: String, reason: String)
    case blocked(command: String, reason: String)
}

// MARK: - Static Command Tables (Parity with `local-commands.ts` & `PlannerChatPane.tsx`)

public enum NativeSlashCommandCatalog {
    /// Pocket Agent slash commands (`PLANNER_SLASH_COMMANDS` in `PlannerChatPane.tsx`).
    public static let plannerSlashCommands: [NativeSlashCommandInfo] = [
        NativeSlashCommandInfo(
            name: "clear",
            description: "Clear the conversation history",
            argumentHint: "",
            aliases: ["reset"],
            source: .pocketagent
        ),
        NativeSlashCommandInfo(
            name: "context",
            description: "Preview context window and memory candidates (Full Web)",
            argumentHint: "",
            aliases: [],
            source: .pocketagent
        ),
        NativeSlashCommandInfo(
            name: "compact",
            description: "Summarize the conversation so far to free up context",
            argumentHint: "[what to focus on]",
            aliases: [],
            source: .pocketagent
        ),
        NativeSlashCommandInfo(
            name: "mcp",
            description: "List available MCP servers and tools",
            argumentHint: "",
            aliases: [],
            source: .pocketagent
        ),
        NativeSlashCommandInfo(
            name: "add",
            description: "Add photo or file from this device",
            argumentHint: "<file/photo>",
            aliases: ["attach", "photo", "file"],
            source: .pocketagent
        ),
    ]

    public static let artifactDescriptor = NativeLocalCommandDescriptor(
        name: "artifact",
        aliases: ["artifacts"],
        description: "Open session artifacts (plans, rendered images, files)",
        argumentHint: "[name]",
        agents: ["*"],
        execution: .native,
        allowWhenStopped: true
    )

    public static let claudeLocalDescriptors: [NativeLocalCommandDescriptor] = [
        NativeLocalCommandDescriptor(
            name: "model",
            aliases: ["models"],
            description: "Open the model picker or switch models",
            argumentHint: "[model]",
            agents: ["claude"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "mode",
            description: "Open the agent mode picker or switch operating mode",
            argumentHint: "[default|plan|acceptEdits|auto|dontAsk]",
            agents: ["claude"],
            execution: .native,
            allowWhenStopped: false
        ),
        NativeLocalCommandDescriptor(
            name: "copy",
            description: "Copy the last assistant reply to the clipboard",
            agents: ["claude"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "permissions",
            description: "View or switch tool permission mode",
            argumentHint: "[default|plan|acceptEdits|auto|dontAsk]",
            agents: ["claude"],
            execution: .native,
            allowWhenStopped: false
        ),
        NativeLocalCommandDescriptor(
            name: "status",
            description: "Show session info, account details, and context usage",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "agents",
            description: "List available subagents",
            argumentHint: "[filter]",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "mcp",
            description: "Inspect, reconnect, or toggle MCP servers",
            argumentHint: "[status|info|reconnect|enable|disable <name>]",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "tasks",
            aliases: ["bashes"],
            description: "List or stop running background tasks",
            argumentHint: "[stop <id|all>]",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "resume",
            description: "Open conversation picker to resume a saved chat",
            argumentHint: "[filter]",
            agents: ["claude"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/resume conversation picker is Full Web only. (Continue this chat directly by typing a message below.)"
        ),
        NativeLocalCommandDescriptor(
            name: "export",
            description: "Export conversation transcript as Markdown",
            argumentHint: "[filename]",
            agents: ["claude"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "cost",
            description: "Show session token/cost usage and rate limits",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "help",
            description: "List available slash commands for this session",
            argumentHint: "[filter]",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "add-dir",
            description: "Restart session with an additional working directory",
            argumentHint: "<directory>",
            agents: ["claude"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/add-dir restart with an additional directory is Full Web only."
        ),
        NativeLocalCommandDescriptor(
            name: "reload-skills",
            description: "Reload skills from disk",
            agents: ["claude"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "reload-plugins",
            description: "Reload plugins, commands, agents, and MCP servers",
            agents: ["claude"],
            execution: .server
        ),
    ]

    public static let codexLocalDescriptors: [NativeLocalCommandDescriptor] = [
        NativeLocalCommandDescriptor(
            name: "model",
            aliases: ["models"],
            description: "Open the model picker or switch models",
            argumentHint: "[model]",
            agents: ["codex"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "new",
            description: "Start a new Codex session in this workspace",
            argumentHint: "[title]",
            agents: ["codex"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "resume",
            description: "Open session picker to resume a saved Codex chat",
            argumentHint: "[filter]",
            agents: ["codex"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/resume session picker is Full Web only. (Continue this chat directly by typing a message below.)"
        ),
        NativeLocalCommandDescriptor(
            name: "fork",
            description: "Fork the current Codex thread into a new session",
            argumentHint: "[title]",
            agents: ["codex"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/fork is Full Web only."
        ),
        NativeLocalCommandDescriptor(
            name: "mention",
            description: "Mention a file using the @ file picker",
            argumentHint: "[query]",
            agents: ["codex"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/mention (@ file picker) is Full Web only."
        ),
        NativeLocalCommandDescriptor(
            name: "export",
            description: "Export conversation transcript as Markdown",
            argumentHint: "[filename]",
            agents: ["codex"],
            execution: .native,
            allowWhenStopped: true
        ),
    ]

    public static let opencodeLocalDescriptors: [NativeLocalCommandDescriptor] = [
        NativeLocalCommandDescriptor(
            name: "init",
            description: "Create or update AGENTS.md for this repository",
            argumentHint: "[instructions]",
            agents: ["opencode"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "compact",
            aliases: ["summarize"],
            description: "Compact and summarize the current session history",
            agents: ["opencode"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "undo",
            description: "Revert the last message and its file changes",
            agents: ["opencode"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "redo",
            description: "Restore the last undone message and its file changes",
            agents: ["opencode"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "share",
            description: "Publish this session and create a public share link",
            agents: ["opencode"],
            execution: .fullWebOnly,
            allowWhenStopped: false,
            fullWebReason: "/share requires the public-sharing confirmation dialog in Full Web."
        ),
        NativeLocalCommandDescriptor(
            name: "models",
            aliases: ["model"],
            description: "Open the model picker or switch models",
            argumentHint: "[model]",
            agents: ["opencode"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "sessions",
            aliases: ["resume", "continue"],
            description: "Open session picker to resume a saved opencode chat",
            argumentHint: "[filter]",
            agents: ["opencode"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/sessions resume picker is Full Web only."
        ),
        NativeLocalCommandDescriptor(
            name: "help",
            description: "List available slash commands for this session",
            argumentHint: "[filter]",
            agents: ["opencode"],
            execution: .server
        ),
    ]

    public static let piLocalDescriptors: [NativeLocalCommandDescriptor] = [
        NativeLocalCommandDescriptor(
            name: "model",
            aliases: ["models"],
            description: "Open the model picker or switch models (set_model)",
            argumentHint: "[provider/model]",
            agents: ["pi"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "thinking",
            description: "View or set the model thinking level (set_thinking_level)",
            argumentHint: "[off|minimal|low|medium|high|xhigh|max]",
            agents: ["pi"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "compact",
            description: "Compact conversation context to reduce token usage",
            argumentHint: "[instructions]",
            agents: ["pi"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "new",
            description: "Start a new pi session in this workspace",
            argumentHint: "[title]",
            agents: ["pi"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "session",
            description: "Show current pi session state and statistics",
            agents: ["pi"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "stats",
            description: "Show pi session token usage, cost, and context stats",
            agents: ["pi"],
            execution: .server
        ),
        NativeLocalCommandDescriptor(
            name: "export",
            description: "Export session transcript as HTML and download it",
            argumentHint: "[filename]",
            agents: ["pi"],
            execution: .fullWebOnly,
            allowWhenStopped: false,
            fullWebReason: "pi /export (HTML export) is Full Web only."
        ),
        NativeLocalCommandDescriptor(
            name: "copy",
            description: "Copy the last assistant reply to the clipboard",
            agents: ["pi"],
            execution: .native,
            allowWhenStopped: true
        ),
    ]

    public static let agyLocalDescriptors: [NativeLocalCommandDescriptor] = [
        NativeLocalCommandDescriptor(
            name: "model",
            description: "Open the model picker or switch models",
            argumentHint: "[model]",
            agents: ["agy"],
            execution: .native,
            allowWhenStopped: true
        ),
        NativeLocalCommandDescriptor(
            name: "mode",
            description: "Open the agent mode picker or switch operating mode",
            argumentHint: "[default|plan|accept-edits|auto]",
            agents: ["agy"],
            execution: .native,
            allowWhenStopped: false
        ),
        NativeLocalCommandDescriptor(
            name: "resume",
            description: "Open session picker to resume a saved agy conversation",
            argumentHint: "[filter]",
            agents: ["agy"],
            execution: .fullWebOnly,
            allowWhenStopped: true,
            fullWebReason: "/resume conversation picker is Full Web only. (Continue this chat directly by typing a message below.)"
        ),
    ]

    public static let allCodingLocalDescriptors: [NativeLocalCommandDescriptor] =
        [artifactDescriptor]
        + claudeLocalDescriptors
        + codexLocalDescriptors
        + opencodeLocalDescriptors
        + piLocalDescriptors
        + agyLocalDescriptors

    // Per-agent terminal-only tables matching `TERMINAL_ONLY_COMMANDS_BY_AGENT`.

    public static let claudeTerminalOnlyCommands: [NativeTerminalOnlySlashCommand] = [
        NativeTerminalOnlySlashCommand(name: "theme", description: "Change Claude Code color theme", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "vim", description: "Toggle Vim editor keybindings", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "ide", description: "Manage IDE integrations and connections", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "terminal-setup", description: "Install terminal keybinding integration", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "keybindings", description: "Customize interactive CLI keybindings", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "statusline", description: "Configure the terminal status line", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "color", description: "Set terminal prompt bar color", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "login", description: "Sign in to your Anthropic account", reason: "Requires interactive terminal login"),
        NativeTerminalOnlySlashCommand(name: "logout", description: "Sign out of your Anthropic account", reason: "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand(name: "upgrade", description: "Upgrade Claude subscription plan", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "privacy-settings", description: "View and update privacy settings", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "install-github-app", description: "Set up the Claude GitHub App", reason: "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand(name: "install-slack-app", description: "Set up the Claude Slack App", reason: "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand(name: "chrome", description: "Connect Claude in Chrome browser extension", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "desktop", description: "Continue session in Claude Desktop", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "mobile", description: "Show QR code for the Claude mobile app", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "remote-control", description: "Start interactive terminal remote-control bridge", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "stickers", description: "Order Claude Code stickers", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "exit", aliases: ["quit"], description: "Exit the interactive CLI process", reason: "Use PocketAgent Stop to end a structured session"),
    ]

    public static let codexTerminalOnlyCommands: [NativeTerminalOnlySlashCommand] = [
        NativeTerminalOnlySlashCommand(name: "vim", description: "Toggle Vim editor keybindings", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "keymap", description: "Remap interactive TUI keyboard shortcuts", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "theme", description: "Choose a syntax highlighting theme", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "pets", description: "Choose or hide the terminal pet", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "raw", description: "Toggle raw scrollback mode for terminal selection", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "statusline", description: "Configure items shown in the terminal status line", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "title", description: "Configure items shown in the terminal title", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "ide", description: "Include selection and open files from your IDE", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "fast", description: "Toggle fast speed mode", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "copy", description: "Copy the last response to clipboard", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "clear", description: "Clear the terminal and start a new chat", reason: "Use /new in structured sessions"),
        NativeTerminalOnlySlashCommand(name: "exit", aliases: ["quit"], description: "Exit Codex", reason: "Use PocketAgent Stop to end a structured session"),
        NativeTerminalOnlySlashCommand(name: "side", description: "Start a side conversation", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "agent", description: "Switch between subagents or open the agent command center", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "approve", description: "Approve a retry of a recent auto-review denial", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "import", description: "Import setup, project, and recent chats from Claude Code", reason: "Interactive terminal wizard only"),
        NativeTerminalOnlySlashCommand(name: "feedback", description: "Send logs to maintainers or save a diagnostic ZIP", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "voice", description: "Start or stop Codex CLI voice mode", reason: "Use PocketAgent's mic button for voice input"),
        NativeTerminalOnlySlashCommand(name: "rc", description: "Manage remote control for the local Codex background server", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "app", description: "Continue this session in the Codex Desktop app", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "recap", description: "Summarize the current conversation in the TUI", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "debug-config", description: "Show config layers and requirement sources", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "rollout", description: "Print the rollout file path", reason: "Interactive terminal UI only"),
    ]

    public static let opencodeTerminalOnlyCommands: [NativeTerminalOnlySlashCommand] = [
        NativeTerminalOnlySlashCommand(name: "themes", aliases: ["theme"], description: "Change OpenCode color theme", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "editor", description: "Open external $EDITOR to compose a message", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "connect", description: "Connect a provider via interactive auth flow", reason: "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand(name: "details", description: "Toggle tool execution details in the TUI", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "exit", aliases: ["quit", "q"], description: "Exit OpenCode", reason: "Use PocketAgent Stop to end a structured session"),
    ]

    public static let piTerminalOnlyCommands: [NativeTerminalOnlySlashCommand] = [
        NativeTerminalOnlySlashCommand(name: "settings", description: "Open pi interactive settings menu", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "hotkeys", description: "Show active pi keyboard shortcuts", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "theme", aliases: ["themes"], description: "Change pi color theme", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "login", description: "Add provider authentication", reason: "Requires interactive terminal login"),
        NativeTerminalOnlySlashCommand(name: "logout", description: "Remove provider authentication", reason: "Requires interactive terminal"),
        NativeTerminalOnlySlashCommand(name: "scoped-models", description: "Configure models used by interactive cycling", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "tree", description: "Navigate the interactive session tree", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "reload", description: "Reload keybindings, extensions, skills, templates, and themes", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "changelog", description: "Show pi changelog entries", reason: "Interactive terminal UI only"),
        NativeTerminalOnlySlashCommand(name: "quit", aliases: ["exit"], description: "Quit pi", reason: "Use PocketAgent Stop to end a structured session"),
    ]

    public static func terminalOnlyCommands(for agentID: String?) -> [NativeTerminalOnlySlashCommand] {
        switch NativeSlashCommandEngine.canonicalAgentFamily(agentID) {
        case "claude": return claudeTerminalOnlyCommands
        case "codex": return codexTerminalOnlyCommands
        case "opencode": return opencodeTerminalOnlyCommands
        case "pi": return piTerminalOnlyCommands
        default: return []
        }
    }
}

// MARK: - Pure Filtering, Merging & Interception Engine

public enum NativeSlashCommandEngine {
    public static let defaultTerminalOnlyReason = "Only in the terminal transport"
    public static let staleCachedNotice = "Cached from last session — may change once live"
    public static let staleOtherWorkspaceNotice = "Cached from another workspace — may change once live"

    private static let unknownSourceOrder = 6

    /// True when `agentID` uses Claude Code transcripts (`"claude"` or `"custom-claude:*"`).
    public static func usesClaudeTranscripts(_ agentID: String?) -> Bool {
        guard let raw = agentID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let lower = raw.lowercased()
        return lower == "claude" || lower.hasPrefix("custom-claude:")
    }

    /// Canonical slash-command family for an agent id (`custom-claude:*` -> `"claude"`).
    public static func canonicalAgentFamily(_ agentID: String?) -> String {
        guard let raw = agentID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return ""
        }
        if usesClaudeTranscripts(raw) { return "claude" }
        return raw.lowercased()
    }

    public static func localCommandAppliesToAgent(
        agents: [String],
        agentID: String?
    ) -> Bool {
        if agents.contains("*") { return true }
        guard let raw = agentID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let canonical = canonicalAgentFamily(raw)
        let exact = raw.lowercased()
        for target in agents {
            let norm = target.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if norm == "*" || norm == canonical || norm == exact {
                return true
            }
        }
        return false
    }

    /// Returns the fragment after a leading `/` when the composer text triggers the `/` picker
    /// (`^\/(\S*)$`), or `nil` when not a trigger (matches `slashFragment` in `PromptBox.tsx`).
    public static func slashFragment(in text: String) -> String? {
        guard text.hasPrefix("/") else { return nil }
        let rest = String(text.dropFirst())
        if rest.rangeOfCharacter(from: .whitespacesAndNewlines) != nil {
            return nil
        }
        return rest
    }

    /// Parses a leading `/command [args]` invocation (matches `parseSlashCommandInvocation`).
    public static func parseInvocation(_ text: String) -> NativeSlashCommandParsedInvocation? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        let afterSlash = trimmed.dropFirst()
        guard !afterSlash.isEmpty else { return nil }

        var idx = afterSlash.startIndex
        while idx < afterSlash.endIndex {
            let scalar = afterSlash[idx].unicodeScalars.first
            let ok = scalar.map { s in
                (s >= "A" && s <= "Z")
                    || (s >= "a" && s <= "z")
                    || (s >= "0" && s <= "9")
                    || s == "_" || s == ":" || s == "-"
            } ?? false
            if !ok { break }
            idx = afterSlash.index(after: idx)
        }

        let namePart = String(afterSlash[..<idx])
        guard !namePart.isEmpty else { return nil }

        if idx < afterSlash.endIndex {
            let remainder = afterSlash[idx...]
            guard let firstChar = remainder.first,
                  firstChar.unicodeScalars.allSatisfy({ CharacterSet.whitespacesAndNewlines.contains($0) }) else {
                return nil
            }
            let args = String(remainder).trimmingCharacters(in: .whitespacesAndNewlines)
            return NativeSlashCommandParsedInvocation(
                name: namePart.lowercased(),
                args: args,
                raw: trimmed
            )
        }
        return NativeSlashCommandParsedInvocation(
            name: namePart.lowercased(),
            args: "",
            raw: trimmed
        )
    }

    /// Filters and sorts slash commands matching `filterSlashCommands` in `PromptBox.tsx`:
    /// 1. Prefix match on name or alias ahead of substring match.
    /// 2. Runnable commands ahead of `terminal-only` entries.
    /// 3. Source order: `builtin -> pocketagent -> custom -> skill -> plugin -> mcp -> unknown`.
    /// 4. Alphabetical within each group.
    public static func filterCommands(
        _ commands: [NativeSlashCommandInfo],
        fragment: String,
        max: Int? = nil
    ) -> [NativeSlashCommandInfo] {
        let needle = fragment.lowercased()
        var matched: [(command: NativeSlashCommandInfo, rank: Int)] = []
        matched.reserveCapacity(commands.count)

        for cmd in commands {
            if let rank = matchRank(cmd, needle: needle) {
                matched.append((cmd, rank))
            }
        }

        matched.sort { a, b in
            if a.rank != b.rank { return a.rank < b.rank }
            let availA = a.command.isTerminalOnly ? 1 : 0
            let availB = b.command.isTerminalOnly ? 1 : 0
            if availA != availB { return availA < availB }
            let groupA = a.command.source?.sortOrder ?? unknownSourceOrder
            let groupB = b.command.source?.sortOrder ?? unknownSourceOrder
            if groupA != groupB { return groupA < groupB }
            let lowerCmp = a.command.name.lowercased().compare(b.command.name.lowercased())
            if lowerCmp != .orderedSame { return lowerCmp == .orderedAscending }
            return a.command.name < b.command.name
        }

        let sorted = matched.map(\.command)
        if let max, max >= 0, sorted.count > max {
            return Array(sorted.prefix(max))
        }
        return sorted
    }

    /// Text inserted when a slash picker row is chosen, or `nil` for terminal-only entries
    /// (mirrors `slashCommandPickText` in `PromptBox.tsx`).
    public static func pickText(
        for command: NativeSlashCommandInfo,
        skillPrefix: String = "/"
    ) -> String? {
        guard !command.isTerminalOnly else { return nil }
        if command.name.lowercased() == "mention" {
            return "/mention "
        }
        if command.source == .skill && skillPrefix == "$" {
            return "$\(command.name) "
        }
        return "/\(command.name) "
    }

    /// Resolves live vs cached slash commands (mirrors `resolveEffectiveSlashCommands` in `cached-commands.ts`).
    public static func resolveEffectiveCommands(
        liveCommands: [NativeSlashCommandInfo],
        commandsLive: Bool,
        sessionAlive: Bool,
        switchingResumeAgent: Bool = false,
        cached: NativeCachedAgentCommands
    ) -> NativeSlashCommandResolution {
        if sessionAlive && commandsLive {
            return NativeSlashCommandResolution(commands: liveCommands, isStale: false, staleNotice: nil)
        }
        if !sessionAlive && commandsLive && !switchingResumeAgent && !liveCommands.isEmpty {
            return NativeSlashCommandResolution(
                commands: liveCommands,
                isStale: true,
                staleNotice: staleCachedNotice
            )
        }
        if !cached.commands.isEmpty {
            return NativeSlashCommandResolution(
                commands: cached.commands,
                isStale: true,
                staleNotice: cached.exactCwd ? staleCachedNotice : staleOtherWorkspaceNotice
            )
        }
        return NativeSlashCommandResolution(commands: [], isStale: false, staleNotice: nil)
    }

    /// Returns enabled local command descriptors applicable to `agentID`.
    public static func enabledLocalDescriptors(
        for agentID: String?,
        artifactsSupported: Bool,
        hasArtifacts: Bool
    ) -> [NativeLocalCommandDescriptor] {
        let family = canonicalAgentFamily(agentID)
        return NativeSlashCommandCatalog.allCodingLocalDescriptors.filter { desc in
            guard localCommandAppliesToAgent(agents: desc.agents, agentID: agentID) else {
                return false
            }
            if desc.name == "artifact" {
                return artifactsSupported || hasArtifacts || family == "agy"
            }
            return true
        }
    }

    /// True when the command is a web-local command marked Full Web only in native chat.
    public static func isFullWebOnlyCommand(
        _ command: NativeSlashCommandInfo,
        agentID: String?,
        isPlannerChat: Bool
    ) -> Bool {
        if isPlannerChat {
            return command.name.lowercased() == "context"
        }
        let lower = command.name.lowercased()
        for desc in NativeSlashCommandCatalog.allCodingLocalDescriptors {
            guard localCommandAppliesToAgent(agents: desc.agents, agentID: agentID),
                  desc.execution == .fullWebOnly else {
                continue
            }
            if matchesDescriptor(desc, tokenLower: lower) {
                return true
            }
        }
        return false
    }

    /// Composes local commands (`source: .pocketagent`) and per-agent terminal-only
    /// annotations onto `agentCommands` (mirrors `mergeSlashCommandsForAgent`).
    public static func mergeCommandsForAgent(
        _ agentCommands: [NativeSlashCommandInfo],
        agentID: String?,
        artifactsSupported: Bool = false,
        hasArtifacts: Bool = false
    ) -> [NativeSlashCommandInfo] {
        let locals = enabledLocalDescriptors(
            for: agentID,
            artifactsSupported: artifactsSupported,
            hasArtifacts: hasArtifacts
        )
        let withLocals = mergeLocalCommands(agentCommands, localDescriptors: locals)
        let terminalOnly = NativeSlashCommandCatalog.terminalOnlyCommands(for: agentID)
        return applyTerminalOnly(withLocals, terminalOnly: terminalOnly)
    }

    /// Intercepts a coding-session send BEFORE sending/queueing a prompt or resuming,
    /// guaranteeing local commands, Full-Web-only commands, and terminal-only commands
    /// are NEVER sent to the agent as plain text.
    public static func interceptCodingSessionSend(
        text: String,
        hasAttachments: Bool,
        agentID: String?,
        sessionAlive: Bool,
        bootResuming: Bool,
        artifactsSupported: Bool,
        hasArtifacts: Bool,
        effectiveCommands: [NativeSlashCommandInfo]
    ) -> NativeSlashCommandInterceptResult {
        guard !hasAttachments, let parsed = parseInvocation(text) else {
            return .passThrough
        }

        let locals = enabledLocalDescriptors(
            for: agentID,
            artifactsSupported: artifactsSupported,
            hasArtifacts: hasArtifacts
        )
        if let matched = locals.first(where: { matchesDescriptor($0, tokenLower: parsed.name) }) {
            switch matched.execution {
            case .fullWebOnly:
                // Claude `/add-dir` with empty args shows current dirs via WS `local_command` when live.
                if matched.name == "add-dir" && parsed.args.isEmpty {
                    if sessionAlive && !bootResuming {
                        return .serverLocalCommand(name: "add-dir", args: "")
                    }
                    return .blocked(
                        command: matched.name,
                        reason: bootResuming
                            ? "Session is still resuming — run /add-dir once it is live."
                            : "Start or resume the session before running /add-dir."
                    )
                }
                let reason = matched.fullWebReason ?? "/\(matched.name) is Full Web only."
                return .fullWebOnly(command: matched.name, reason: reason)

            case .server:
                if bootResuming {
                    return .blocked(
                        command: matched.name,
                        reason: "Session is still resuming — run /\(matched.name) once it is live."
                    )
                }
                if !sessionAlive {
                    return .blocked(
                        command: matched.name,
                        reason: "Start or resume the session before running /\(matched.name)."
                    )
                }
                return .serverLocalCommand(name: matched.name, args: parsed.args)

            case .native:
                if !sessionAlive && !matched.allowWhenStopped {
                    let msg = bootResuming
                        ? "Session is still resuming — run /\(matched.name) once it is live."
                        : "Start or resume the session before running /\(matched.name)."
                    return .blocked(command: matched.name, reason: msg)
                }
                switch matched.name {
                case "artifact":
                    return .nativeArtifact(query: parsed.args)
                case "model", "models":
                    return .nativeModelPicker(query: parsed.args)
                case "mode":
                    return .nativeModePicker(query: parsed.args)
                case "permissions":
                    if parsed.args.isEmpty {
                        return .nativeModePicker(query: "")
                    }
                    if bootResuming {
                        return .blocked(
                            command: "permissions",
                            reason: "Session is still resuming — run /permissions once it is live."
                        )
                    }
                    if !sessionAlive {
                        return .blocked(
                            command: "permissions",
                            reason: "Start or resume the session before running /permissions."
                        )
                    }
                    return .serverLocalCommand(name: "permissions", args: parsed.args)
                case "copy":
                    return .nativeCopyLastReply
                case "export":
                    return .nativeExportMarkdown(filenameArg: parsed.args)
                case "new":
                    return .nativeNewSession(titleArg: parsed.args)
                default:
                    return .fullWebOnly(command: matched.name, reason: "/\(matched.name) is Full Web only.")
                }
            }
        }

        // Until session metadata loads (or if that fetch fails) the agent is unknown, so no
        // agent-specific descriptor matched above. Hold back anything that is a PocketAgent
        // local command for some agent: passing it through would send it to the agent as text.
        if canonicalAgentFamily(agentID).isEmpty,
           NativeSlashCommandCatalog.allCodingLocalDescriptors.contains(where: {
               matchesDescriptor($0, tokenLower: parsed.name)
           }) {
            return .blocked(
                command: parsed.name,
                reason: "Session details are still loading — try /\(parsed.name) again in a moment."
            )
        }

        // Any other server-advertised `source: .pocketagent` command routes via WS `local_command`.
        if let serverCmd = effectiveCommands.first(where: {
            $0.source == .pocketagent && !$0.isTerminalOnly && matchesInfo($0, tokenLower: parsed.name)
        }) {
            if bootResuming {
                return .blocked(
                    command: serverCmd.name,
                    reason: "Session is still resuming — run /\(serverCmd.name) once it is live."
                )
            }
            if !sessionAlive {
                return .blocked(
                    command: serverCmd.name,
                    reason: "Start or resume the session before running /\(serverCmd.name)."
                )
            }
            return .serverLocalCommand(name: serverCmd.name, args: parsed.args)
        }

        // Check terminal-only entries (advertised first, then static agent table).
        if let advertised = effectiveCommands.first(where: { matchesInfo($0, tokenLower: parsed.name) }) {
            if advertised.isTerminalOnly {
                let suffix = advertised.availabilityReason.flatMap { r in
                    let trimmed = r.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? nil : " (\(trimmed))"
                } ?? ""
                return .terminalOnly(
                    command: advertised.name,
                    reason: "/\(advertised.name) is only available in interactive terminal mode\(suffix)."
                )
            }
            return .passThrough
        }

        let staticTerminalOnly = NativeSlashCommandCatalog.terminalOnlyCommands(for: agentID)
        if let entry = staticTerminalOnly.first(where: {
            $0.name.lowercased() == parsed.name || $0.aliases.contains { $0.lowercased() == parsed.name }
        }) {
            let suffix = entry.reason.flatMap { r in
                let trimmed = r.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : " (\(trimmed))"
            } ?? ""
            return .terminalOnly(
                command: entry.name,
                reason: "/\(entry.name) is only available in interactive terminal mode\(suffix)."
            )
        }

        return .passThrough
    }

    /// Intercepts Pocket Agent slash commands (`PLANNER_SLASH_COMMANDS`), ensuring none
    /// are sent as plain text to the LLM or queued mid-turn.
    public static func interceptPlannerChatSend(
        text: String,
        hasAttachments: Bool,
        isBusy: Bool
    ) -> NativeSlashCommandInterceptResult {
        guard !hasAttachments else { return .passThrough }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = parseInvocation(trimmed) else { return .passThrough }

        if isBusy {
            return .blocked(
                command: parsed.name,
                reason: "Wait for the current turn to finish before running /\(parsed.name)."
            )
        }

        switch parsed.name {
        case "clear", "reset":
            return .nativePlannerClear
        case "compact":
            return .nativePlannerCompact(focus: parsed.args.isEmpty ? nil : parsed.args)
        case "mcp":
            return .nativePlannerMcp
        case "add", "attach", "photo", "file":
            return .nativePlannerAttach
        case "context":
            return .fullWebOnly(
                command: "context",
                reason: "/context preview drawer is Full Web only."
            )
        default:
            return .passThrough
        }
    }

    /// Validates whether `text` can be saved into a queued coding-session follow-up prompt
    /// without smuggling a Full-Web-only, terminal-only, or local slash command as plain text
    /// (PA-440). Returns `nil` when the prompt passes through to the agent, or a user-facing
    /// rejection reason when it cannot be queued.
    public static func validateQueuedCodingPromptEdit(
        text: String,
        agentID: String?,
        sessionAlive: Bool,
        bootResuming: Bool,
        artifactsSupported: Bool,
        hasArtifacts: Bool,
        effectiveCommands: [NativeSlashCommandInfo]
    ) -> String? {
        let result = interceptCodingSessionSend(
            text: text,
            hasAttachments: false,
            agentID: agentID,
            sessionAlive: sessionAlive,
            bootResuming: bootResuming,
            artifactsSupported: artifactsSupported,
            hasArtifacts: hasArtifacts,
            effectiveCommands: effectiveCommands
        )
        return queuedEditRejectionReason(for: result, rawText: text)
    }

    /// Validates whether `text` can be saved into a queued Pocket Agent follow-up prompt
    /// (PA-440). Returns `nil` when allowed, or a user-facing rejection reason for Full-Web-only
    /// and local slash commands that cannot be queued.
    public static func validateQueuedPlannerPromptEdit(
        text: String,
        isBusy: Bool
    ) -> String? {
        // Check known Pocket Agent commands first with `isBusy: false` so Full-Web-only
        // commands like `/context` report their specific reason even while a turn is busy.
        let unbusyResult = interceptPlannerChatSend(
            text: text,
            hasAttachments: false,
            isBusy: false
        )
        if let reason = queuedEditRejectionReason(for: unbusyResult, rawText: text) {
            return reason
        }
        if isBusy {
            let busyResult = interceptPlannerChatSend(
                text: text,
                hasAttachments: false,
                isBusy: true
            )
            return queuedEditRejectionReason(for: busyResult, rawText: text)
        }
        return nil
    }

    private static func queuedEditRejectionReason(
        for result: NativeSlashCommandInterceptResult,
        rawText: String
    ) -> String? {
        switch result {
        case .passThrough:
            return nil
        case .fullWebOnly(_, let reason),
             .terminalOnly(_, let reason),
             .blocked(_, let reason):
            return reason
        case .serverLocalCommand(let name, _):
            return "/\(name) cannot be queued — run it directly from the composer."
        case .nativeArtifact,
             .nativeModelPicker,
             .nativeModePicker,
             .nativeCopyLastReply,
             .nativeExportMarkdown,
             .nativeNewSession,
             .nativePlannerClear,
             .nativePlannerCompact,
             .nativePlannerMcp,
             .nativePlannerAttach:
            let cmdName = parseInvocation(rawText)?.name ?? "command"
            return "/\(cmdName) cannot be queued — run it directly from the composer."
        }
    }

    // MARK: - Private Helpers

    private static func matchRank(_ command: NativeSlashCommandInfo, needle: String) -> Int? {
        if needle.isEmpty { return 0 }
        let nameLower = command.name.lowercased()
        if nameLower.hasPrefix(needle) || command.aliases.contains(where: { $0.lowercased().hasPrefix(needle) }) {
            return 0
        }
        if nameLower.contains(needle) || command.aliases.contains(where: { $0.lowercased().contains(needle) }) {
            return 1
        }
        return nil
    }

    private static func matchesDescriptor(_ desc: NativeLocalCommandDescriptor, tokenLower: String) -> Bool {
        desc.name.lowercased() == tokenLower || desc.aliases.contains { $0.lowercased() == tokenLower }
    }

    private static func matchesInfo(_ info: NativeSlashCommandInfo, tokenLower: String) -> Bool {
        info.name.lowercased() == tokenLower || info.aliases.contains { $0.lowercased() == tokenLower }
    }

    private static func nameSet(name: String, aliases: [String]) -> Set<String> {
        var set: Set<String> = [name.lowercased()]
        for alias in aliases { set.insert(alias.lowercased()) }
        return set
    }

    private static func collides(
        nameA: String,
        aliasesA: [String],
        nameB: String,
        aliasesB: [String]
    ) -> Bool {
        let setA = nameSet(name: nameA, aliases: aliasesA)
        if setA.contains(nameB.lowercased()) { return true }
        return aliasesB.contains { setA.contains($0.lowercased()) }
    }

    private static func mergeAliases(
        existingName: String,
        existingAliases: [String],
        incomingName: String,
        incomingAliases: [String]
    ) -> [String] {
        var seen = nameSet(name: existingName, aliases: existingAliases)
        var merged = existingAliases
        for candidate in [incomingName] + incomingAliases {
            let lower = candidate.lowercased()
            if seen.insert(lower).inserted {
                merged.append(candidate)
            }
        }
        return merged
    }

    private static func mergeLocalCommands(
        _ agentCommands: [NativeSlashCommandInfo],
        localDescriptors: [NativeLocalCommandDescriptor]
    ) -> [NativeSlashCommandInfo] {
        guard !localDescriptors.isEmpty else { return agentCommands }
        var updated = agentCommands
        var added: [NativeSlashCommandInfo] = []

        for local in localDescriptors {
            if let existingIdx = updated.firstIndex(where: {
                collides(nameA: $0.name, aliasesA: $0.aliases, nameB: local.name, aliasesB: local.aliases)
            }) {
                let existing = updated[existingIdx]
                updated[existingIdx] = NativeSlashCommandInfo(
                    name: existing.name,
                    description: existing.description.isEmpty ? local.description : existing.description,
                    argumentHint: existing.argumentHint.isEmpty ? local.argumentHint : existing.argumentHint,
                    aliases: mergeAliases(
                        existingName: existing.name,
                        existingAliases: existing.aliases,
                        incomingName: local.name,
                        incomingAliases: local.aliases
                    ),
                    source: .pocketagent,
                    availability: nil,
                    availabilityReason: nil
                )
                continue
            }

            if let addedIdx = added.firstIndex(where: {
                collides(nameA: $0.name, aliasesA: $0.aliases, nameB: local.name, aliasesB: local.aliases)
            }) {
                let existing = added[addedIdx]
                added[addedIdx] = NativeSlashCommandInfo(
                    name: existing.name,
                    description: existing.description.isEmpty ? local.description : existing.description,
                    argumentHint: existing.argumentHint.isEmpty ? local.argumentHint : existing.argumentHint,
                    aliases: mergeAliases(
                        existingName: existing.name,
                        existingAliases: existing.aliases,
                        incomingName: local.name,
                        incomingAliases: local.aliases
                    ),
                    source: .pocketagent,
                    availability: nil,
                    availabilityReason: nil
                )
                continue
            }

            added.append(NativeSlashCommandInfo(
                name: local.name,
                description: local.description,
                argumentHint: local.argumentHint,
                aliases: local.aliases,
                source: .pocketagent
            ))
        }

        return added + updated
    }

    private static func applyTerminalOnly(
        _ commands: [NativeSlashCommandInfo],
        terminalOnly: [NativeTerminalOnlySlashCommand]
    ) -> [NativeSlashCommandInfo] {
        guard !terminalOnly.isEmpty else { return commands }
        var result = commands

        for entry in terminalOnly {
            if let existingIdx = result.firstIndex(where: {
                collides(nameA: $0.name, aliasesA: $0.aliases, nameB: entry.name, aliasesB: entry.aliases)
            }) {
                let existing = result[existingIdx]
                if existing.source == .pocketagent {
                    continue
                }
                let reason = entry.reason?.trimmingCharacters(in: .whitespacesAndNewlines)
                    ?? existing.availabilityReason?.trimmingCharacters(in: .whitespacesAndNewlines)
                result[existingIdx] = NativeSlashCommandInfo(
                    name: existing.name,
                    description: existing.description.isEmpty ? entry.description : existing.description,
                    argumentHint: existing.argumentHint.isEmpty ? entry.argumentHint : existing.argumentHint,
                    aliases: mergeAliases(
                        existingName: existing.name,
                        existingAliases: existing.aliases,
                        incomingName: entry.name,
                        incomingAliases: entry.aliases
                    ),
                    source: existing.source,
                    availability: .terminalOnly,
                    availabilityReason: (reason?.isEmpty == false) ? reason : nil
                )
                continue
            }

            let reason = entry.reason?.trimmingCharacters(in: .whitespacesAndNewlines)
            result.append(NativeSlashCommandInfo(
                name: entry.name,
                description: entry.description,
                argumentHint: entry.argumentHint,
                aliases: entry.aliases,
                source: entry.source,
                availability: .terminalOnly,
                availabilityReason: (reason?.isEmpty == false) ? reason : nil
            ))
        }

        return result
    }
}
