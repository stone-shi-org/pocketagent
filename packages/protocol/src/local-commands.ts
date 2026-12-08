import type {
  SlashCommandAvailability,
  SlashCommandInfo,
  SlashCommandSource,
} from './agent-events.js';
import { usesClaudeTranscripts } from './session.js';

/**
 * PA-232: Shared metadata, merge/dedupe rules, and per-agent terminal-only
 * table for PocketAgent-handled ("local") slash commands across coding agents.
 *
 * Lives in `@pocketagent/protocol` so the server (`ServerLocalCommandRegistry`),
 * the browser (`LocalCommandRegistry`), and `isNoContextSlashCommand` share one
 * parser, one canonical agent-family rule (`custom-claude:*` -> `'claude'`),
 * and one precedence hierarchy:
 *
 *   1. PocketAgent-handled local command (`source: 'pocketagent'`, available)
 *   2. Agent-advertised command (keeps its original slot and metadata)
 *   3. Per-agent terminal-only entry (`availability: 'terminal-only'`)
 *
 * Per-agent child tickets (PA-233..PA-237) extend the per-agent tables and
 * register browser/server handlers without duplicating merge or intercept logic.
 */

export type LocalCommandAgentFamily = 'claude' | 'agy' | 'codex' | 'opencode' | 'pi';

/**
 * Target agent selector on a local command definition.
 * - `'*'` matches every coding agent.
 * - `'claude'` matches both stock `'claude'` and `'custom-claude:*'` providers.
 * - Any other string matches its lowercased agent id.
 */
export type LocalCommandAgentTarget = LocalCommandAgentFamily | '*' | (string & {});

/** Where a PocketAgent-handled local command executes. */
export type LocalCommandExecution = 'browser' | 'server';

/**
 * Pure metadata describing one PocketAgent-handled slash command.
 * Concrete handlers live in `apps/web` (browser actions) and `apps/server`
 * (server-side WS actions returning `command_output`).
 */
export interface LocalSlashCommandDescriptor {
  /** Canonical command name without a leading `/`. */
  readonly name: string;
  /** Alternate command names without a leading `/`. */
  readonly aliases?: readonly string[];
  /** Human-readable description shown in the `/` picker. */
  readonly description: string;
  /** Optional argument hint (e.g. `'[name]'`). Defaults to `''`. */
  readonly argumentHint?: string;
  /** Agents this local command applies to. */
  readonly agents: readonly LocalCommandAgentTarget[];
  /** Browser-only UI action or server-side WS action. */
  readonly execution: LocalCommandExecution;
  /**
   * True when the command can run on a stopped/exited session without waking
   * the agent process (e.g. `/artifact`). Defaults to `false`.
   */
  readonly allowWhenStopped?: boolean;
}

/**
 * One command that a CLI only supports in its interactive terminal TUI and
 * cannot run in structured/headless mode (PA-230, PA-232).
 */
export interface TerminalOnlySlashCommand {
  /** Canonical command name without a leading `/`. */
  readonly name: string;
  /** Short description shown in the `/` picker row. */
  readonly description: string;
  /** Optional argument hint (defaults to `''`). */
  readonly argumentHint?: string;
  /** Optional aliases without a leading `/`. */
  readonly aliases?: readonly string[];
  /** Source badge shown on the greyed-out row (defaults to `'builtin'`). */
  readonly source?: SlashCommandSource;
  /** Optional explanation shown beside the greyed-out entry. */
  readonly reason?: string;
}

/** Parsed leading `/command [args]` invocation. */
export interface ParsedSlashCommand {
  /** Lowercased command token as typed (name or alias), without leading `/`. */
  readonly name: string;
  /** Trimmed argument text after the command token, or `''`. */
  readonly args: string;
  /** Original trimmed invocation string. */
  readonly raw: string;
}

const SLASH_COMMAND_INVOCATION_RE = /^\/([A-Za-z0-9_:-]+)(?:$|\s+([\s\S]*))$/;

/**
 * Parse a leading `/command [args]` prompt. Returns `null` for non-commands,
 * mid-sentence slashes, or malformed tokens (e.g. a bare `/`).
 */
export function parseSlashCommandInvocation(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = SLASH_COMMAND_INVOCATION_RE.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1]!.toLowerCase(),
    args: (match[2] ?? '').trim(),
    raw: trimmed,
  };
}

/**
 * Map a runtime agent id to its canonical slash-command family.
 * Custom Claude provider variants (`custom-claude:*`) run the same `claude`
 * binary and SDK, so they inherit `'claude'`'s local and terminal-only tables.
 */
export function canonicalSlashCommandAgent(agentId: string | null | undefined): string {
  if (!agentId) return '';
  if (usesClaudeTranscripts(agentId)) return 'claude';
  return agentId.trim().toLowerCase();
}

/**
 * True when a local command targeting `agents` applies to `agentId`.
 */
export function localCommandAppliesToAgent(
  agents: readonly LocalCommandAgentTarget[],
  agentId: string | null | undefined,
): boolean {
  if (agents.includes('*')) return true;
  if (!agentId) return false;
  const canonical = canonicalSlashCommandAgent(agentId);
  const exact = agentId.trim().toLowerCase();
  for (const target of agents) {
    const normalized = target.trim().toLowerCase();
    if (normalized === '*' || normalized === canonical || normalized === exact) {
      return true;
    }
  }
  return false;
}

/**
 * Built-in `/artifact` descriptor (migrated from `session-artifacts-command.ts`).
 */
export const ARTIFACT_LOCAL_COMMAND_DESCRIPTOR: LocalSlashCommandDescriptor = {
  name: 'artifact',
  aliases: ['artifacts'],
  description: 'Open session artifacts (plans, rendered images, files)',
  argumentHint: '[name]',
  agents: ['*'],
  execution: 'browser',
  allowWhenStopped: true,
};

/**
 * PA-233: PocketAgent-handled local slash commands for Claude Code and
 * `custom-claude:*` provider variants (`agents: ['claude']` maps both via
 * `canonicalSlashCommandAgent`).
 *
 * Shared here so `isNoContextSlashCommand`, `apps/server`, and `apps/web`
 * stay in lockstep on canonical names, aliases, descriptions, and argument
 * hints without duplicating metadata.
 */
export const CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  {
    name: 'permissions',
    description: 'View or switch tool permission mode',
    argumentHint: '[default|plan|acceptEdits|auto|dontAsk]',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'status',
    description: 'Show session info, account details, and context usage',
    argumentHint: '',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'agents',
    description: 'List available subagents',
    argumentHint: '[filter]',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'mcp',
    description: 'Inspect, reconnect, or toggle MCP servers',
    argumentHint: '[status|info|reconnect|enable|disable <name>]',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'tasks',
    aliases: ['bashes'],
    description: 'List or stop running background tasks',
    argumentHint: '[stop <id|all>]',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'resume',
    description: 'Open conversation picker to resume a saved chat',
    argumentHint: '[filter]',
    agents: ['claude'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'export',
    description: 'Download conversation transcript as Markdown',
    argumentHint: '[filename]',
    agents: ['claude'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'cost',
    description: 'Show session token/cost usage and rate limits',
    argumentHint: '',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'help',
    description: 'List available slash commands for this session',
    argumentHint: '[filter]',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'add-dir',
    description: 'Restart session with an additional working directory',
    argumentHint: '<directory>',
    agents: ['claude'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'reload-skills',
    description: 'Reload skills from disk',
    argumentHint: '',
    agents: ['claude'],
    execution: 'server',
  },
  {
    name: 'reload-plugins',
    description: 'Reload plugins, commands, agents, and MCP servers',
    argumentHint: '',
    agents: ['claude'],
    execution: 'server',
  },
];

/**
 * PA-234: PocketAgent-handled local slash commands for OpenAI Codex (`codex`).
 *
 * Session-level actions (`/new`, `/resume`, `/fork`), `@` file mention
 * insertion (`/mention`), and transcript export (`/export`) belong to
 * PocketAgent's browser UI rather than a single `CodexSession` thread.
 */
export const CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  {
    name: 'new',
    description: 'Start a new Codex session in this workspace',
    argumentHint: '[title]',
    agents: ['codex'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'resume',
    description: 'Open session picker to resume a saved Codex chat',
    argumentHint: '[filter]',
    agents: ['codex'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'fork',
    description: 'Fork the current Codex thread into a new session',
    argumentHint: '[title]',
    agents: ['codex'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'mention',
    description: 'Mention a file using the @ file picker',
    argumentHint: '[query]',
    agents: ['codex'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'export',
    description: 'Download conversation transcript as Markdown',
    argumentHint: '[filename]',
    agents: ['codex'],
    execution: 'browser',
    allowWhenStopped: true,
  },
];

/**
 * PA-235: PocketAgent-handled built-in slash commands for OpenCode (`opencode`).
 *
 * `GET /command` (v1) returns custom commands only, and `GET /api/command`
 * (v2, verified live on v2.4.4) returns prompt commands (`init`, `review`,
 * `goal`, plus custom commands) but omits session-control built-ins. Backing
 * them through OpenCode's server routes (`/init`, `/compact`, `/undo`, `/redo`,
 * `/share`), PocketAgent's UI pickers (`/models`, `/sessions`), and the merged
 * `/help` list keeps built-ins discoverable and prevents them from ever
 * reaching the model as plain chat text.
 */
export const OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  {
    name: 'init',
    description: 'Create or update AGENTS.md for this repository',
    argumentHint: '[instructions]',
    agents: ['opencode'],
    execution: 'server',
  },
  {
    name: 'compact',
    aliases: ['summarize'],
    description: 'Compact and summarize the current session history',
    argumentHint: '',
    agents: ['opencode'],
    execution: 'server',
  },
  {
    name: 'undo',
    description: 'Revert the last message and its file changes',
    argumentHint: '',
    agents: ['opencode'],
    execution: 'server',
  },
  {
    name: 'redo',
    description: 'Restore the last undone message and its file changes',
    argumentHint: '',
    agents: ['opencode'],
    execution: 'server',
  },
  {
    name: 'share',
    description: 'Publish this session and create a public share link',
    argumentHint: '',
    agents: ['opencode'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'models',
    aliases: ['model'],
    description: 'Open the model picker or switch models',
    argumentHint: '[model]',
    agents: ['opencode'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'sessions',
    aliases: ['resume', 'continue'],
    description: 'Open session picker to resume a saved opencode chat',
    argumentHint: '[filter]',
    agents: ['opencode'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'help',
    description: 'List available slash commands for this session',
    argumentHint: '[filter]',
    agents: ['opencode'],
    execution: 'server',
  },
];

/**
 * PA-236: PocketAgent-handled RPC-backed built-in slash commands for pi (`pi`).
 *
 * `pi --mode rpc`'s `get_commands` RPC returns extension commands, prompt
 * templates, and skills only (omitting built-in TUI commands, which pi's docs
 * explicitly state do not execute when sent via `prompt`). Backing these
 * through pi's own RPC methods (`set_model`, `set_thinking_level`, `compact`,
 * `new_session`, `get_state`, `get_session_stats`, `export_html`,
 * `get_last_assistant_text`) and PocketAgent's UI pickers/clipboard/session
 * actions exposes them in the `/` picker and ensures they never reach the
 * model as plain text.
 */
export const PI_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  {
    name: 'model',
    aliases: ['models'],
    description: 'Open the model picker or switch models (set_model)',
    argumentHint: '[provider/model]',
    agents: ['pi'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'thinking',
    description: 'View or set the model thinking level (set_thinking_level)',
    argumentHint: '[off|minimal|low|medium|high|xhigh|max]',
    agents: ['pi'],
    execution: 'server',
  },
  {
    name: 'compact',
    description: 'Compact conversation context to reduce token usage',
    argumentHint: '[instructions]',
    agents: ['pi'],
    execution: 'server',
  },
  {
    name: 'new',
    description: 'Start a new pi session in this workspace',
    argumentHint: '[title]',
    agents: ['pi'],
    execution: 'browser',
    allowWhenStopped: true,
  },
  {
    name: 'session',
    description: 'Show current pi session state and statistics',
    argumentHint: '',
    agents: ['pi'],
    execution: 'server',
  },
  {
    name: 'stats',
    description: 'Show pi session token usage, cost, and context stats',
    argumentHint: '',
    agents: ['pi'],
    execution: 'server',
  },
  {
    name: 'export',
    description: 'Export session transcript as HTML and download it',
    argumentHint: '[filename]',
    agents: ['pi'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'copy',
    description: 'Copy the last assistant reply to the clipboard',
    argumentHint: '',
    agents: ['pi'],
    execution: 'browser',
    allowWhenStopped: true,
  },
];

/**
 * PA-237: PocketAgent-handled local slash commands for Google Antigravity
 * (`agy`).
 *
 * `agy acp` pushes its prompt-level commands and skills via
 * `available_commands_update`, while PocketAgent already handles model
 * switching (`/model`), operating mode switching (`/mode`, respecting PA-184
 * auto-approval disclosure), conversation resume (`/resume`), and the artifact
 * viewer (`/artifact`, registered cross-agent via
 * `ARTIFACT_LOCAL_COMMAND_DESCRIPTOR`) outside that list.
 */
export const AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  {
    name: 'model',
    description: 'Open the model picker or switch models',
    argumentHint: '[model]',
    agents: ['agy'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'mode',
    description: 'Open the agent mode picker or switch operating mode',
    argumentHint: '[default|plan|accept-edits|auto]',
    agents: ['agy'],
    execution: 'browser',
    allowWhenStopped: false,
  },
  {
    name: 'resume',
    description: 'Open session picker to resume a saved agy conversation',
    argumentHint: '[filter]',
    agents: ['agy'],
    execution: 'browser',
    allowWhenStopped: true,
  },
];

/**
 * Cross-agent catalog of PocketAgent-handled local command descriptors known
 * to `@pocketagent/protocol`. Used by `isNoContextSlashCommand` so passive
 * note context is never appended to local commands even when `advertisedCommands`
 * is omitted or arguments are supplied (e.g. `/artifact plan.md`).
 *
 * Per-agent tickets (PA-233..PA-237) can append their shared descriptors here
 * as well as registering handlers in `apps/web` / `apps/server`.
 */
export const KNOWN_LOCAL_SLASH_COMMAND_DESCRIPTORS: readonly LocalSlashCommandDescriptor[] = [
  ARTIFACT_LOCAL_COMMAND_DESCRIPTOR,
  ...CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  ...CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  ...OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  ...PI_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  ...AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS,
];

const KNOWN_LOCAL_SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set(
  KNOWN_LOCAL_SLASH_COMMAND_DESCRIPTORS.flatMap((cmd) => [
    cmd.name.toLowerCase(),
    ...(cmd.aliases ?? []).map((a) => a.toLowerCase()),
  ]),
);

/**
 * True when `name` (case-insensitive, without leading `/`) is a known
 * PocketAgent-handled local slash command or one of its aliases.
 */
export function isKnownLocalSlashCommandName(name: string): boolean {
  return KNOWN_LOCAL_SLASH_COMMAND_NAMES.has(name.trim().toLowerCase());
}

/**
 * PA-233: Claude Code interactive TUI slash commands that cannot run in
 * structured/headless SDK mode (shared by `claude` and `custom-claude:*`).
 */
export const CLAUDE_TERMINAL_ONLY_COMMANDS: readonly TerminalOnlySlashCommand[] = [
  {
    name: 'theme',
    description: 'Change Claude Code color theme',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'vim',
    description: 'Toggle Vim editor keybindings',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'ide',
    description: 'Manage IDE integrations and connections',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'terminal-setup',
    description: 'Install terminal keybinding integration',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'keybindings',
    description: 'Customize interactive CLI keybindings',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'statusline',
    description: 'Configure the terminal status line',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'color',
    description: 'Set terminal prompt bar color',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'login',
    description: 'Sign in to your Anthropic account',
    reason: 'Requires interactive terminal login',
  },
  {
    name: 'logout',
    description: 'Sign out of your Anthropic account',
    reason: 'Requires interactive terminal',
  },
  {
    name: 'upgrade',
    description: 'Upgrade Claude subscription plan',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'privacy-settings',
    description: 'View and update privacy settings',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'install-github-app',
    description: 'Set up the Claude GitHub App',
    reason: 'Interactive terminal wizard only',
  },
  {
    name: 'install-slack-app',
    description: 'Set up the Claude Slack App',
    reason: 'Interactive terminal wizard only',
  },
  {
    name: 'chrome',
    description: 'Connect Claude in Chrome browser extension',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'desktop',
    description: 'Continue session in Claude Desktop',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'mobile',
    description: 'Show QR code for the Claude mobile app',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'remote-control',
    description: 'Start interactive terminal remote-control bridge',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'stickers',
    description: 'Order Claude Code stickers',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'exit',
    aliases: ['quit'],
    description: 'Exit the interactive CLI process',
    reason: 'Use PocketAgent Stop to end a structured session',
  },
];

/**
 * PA-234: Codex CLI interactive TUI slash commands (verified against codex-cli
 * v0.174.0) that configure the ink TUI or require interactive terminal flows
 * and therefore cannot run in structured `codex app-server` sessions.
 */
export const CODEX_TERMINAL_ONLY_COMMANDS: readonly TerminalOnlySlashCommand[] = [
  {
    name: 'vim',
    description: 'Toggle Vim editor keybindings',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'keymap',
    description: 'Remap interactive TUI keyboard shortcuts',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'theme',
    description: 'Choose a syntax highlighting theme',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'pets',
    description: 'Choose or hide the terminal pet',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'raw',
    description: 'Toggle raw scrollback mode for terminal selection',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'statusline',
    description: 'Configure items shown in the terminal status line',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'title',
    description: 'Configure items shown in the terminal title',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'ide',
    description: 'Include selection and open files from your IDE',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'fast',
    description: 'Toggle fast speed mode',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'copy',
    description: 'Copy the last response to clipboard',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'clear',
    description: 'Clear the terminal and start a new chat',
    reason: 'Use /new in structured sessions',
  },
  {
    name: 'exit',
    aliases: ['quit'],
    description: 'Exit Codex',
    reason: 'Use PocketAgent Stop to end a structured session',
  },
  {
    name: 'side',
    description: 'Start a side conversation',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'agent',
    description: 'Switch between subagents or open the agent command center',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'approve',
    description: 'Approve a retry of a recent auto-review denial',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'import',
    description: 'Import setup, project, and recent chats from Claude Code',
    reason: 'Interactive terminal wizard only',
  },
  {
    name: 'feedback',
    description: 'Send logs to maintainers or save a diagnostic ZIP',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'voice',
    description: 'Start or stop Codex CLI voice mode',
    reason: "Use PocketAgent's mic button for voice input",
  },
  {
    name: 'rc',
    description: 'Manage remote control for the local Codex background server',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'app',
    description: 'Continue this session in the Codex Desktop app',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'recap',
    description: 'Summarize the current conversation in the TUI',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'debug-config',
    description: 'Show config layers and requirement sources',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'rollout',
    description: 'Print the rollout file path',
    reason: 'Interactive terminal UI only',
  },
];

/**
 * PA-235: OpenCode interactive TUI slash commands that only work in the
 * terminal UI and cannot run over `opencode serve`'s headless HTTP API.
 */
export const OPENCODE_TERMINAL_ONLY_COMMANDS: readonly TerminalOnlySlashCommand[] = [
  {
    name: 'themes',
    aliases: ['theme'],
    description: 'Change OpenCode color theme',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'editor',
    description: 'Open external $EDITOR to compose a message',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'connect',
    description: 'Connect a provider via interactive auth flow',
    reason: 'Requires interactive terminal',
  },
  {
    name: 'details',
    description: 'Toggle tool execution details in the TUI',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'exit',
    aliases: ['quit', 'q'],
    description: 'Exit OpenCode',
    reason: 'Use PocketAgent Stop to end a structured session',
  },
];

/**
 * PA-236: pi interactive TUI slash commands (verified against pi v1.8.0
 * `docs/slash-commands.md` and `docs/rpc-commands.md`) that only exist in
 * interactive terminal mode and cannot run over `pi --mode rpc`.
 */
export const PI_TERMINAL_ONLY_COMMANDS: readonly TerminalOnlySlashCommand[] = [
  {
    name: 'settings',
    description: 'Open pi interactive settings menu',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'hotkeys',
    description: 'Show active pi keyboard shortcuts',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'theme',
    aliases: ['themes'],
    description: 'Change pi color theme',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'login',
    description: 'Add provider authentication',
    reason: 'Requires interactive terminal login',
  },
  {
    name: 'logout',
    description: 'Remove provider authentication',
    reason: 'Requires interactive terminal',
  },
  {
    name: 'scoped-models',
    description: 'Configure models used by interactive cycling',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'tree',
    description: 'Navigate the interactive session tree',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'reload',
    description: 'Reload keybindings, extensions, skills, templates, and themes',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'changelog',
    description: 'Show pi changelog entries',
    reason: 'Interactive terminal UI only',
  },
  {
    name: 'quit',
    aliases: ['exit'],
    description: 'Quit pi',
    reason: 'Use PocketAgent Stop to end a structured session',
  },
];

/**
 * Per-agent table of CLI slash commands that only work in the interactive
 * terminal transport, feeding `SlashCommandInfo.availability = 'terminal-only'`
 * (PA-230, PA-232).
 *
 * Populated per agent by PA-233 (Claude), PA-234 (Codex), PA-235 (opencode),
 * PA-236 (pi), and PA-237 (agy).
 */
export const TERMINAL_ONLY_COMMANDS_BY_AGENT: Readonly<
  Record<LocalCommandAgentFamily, readonly TerminalOnlySlashCommand[]>
> = {
  claude: CLAUDE_TERMINAL_ONLY_COMMANDS,
  // PA-237: intentionally empty — no agy TUI commands are verified unreachable
  // over ACP without an authenticated session.
  agy: [],
  codex: CODEX_TERMINAL_ONLY_COMMANDS,
  opencode: OPENCODE_TERMINAL_ONLY_COMMANDS,
  pi: PI_TERMINAL_ONLY_COMMANDS,
};

/**
 * Look up the per-agent terminal-only entries for `agentId` (mapping
 * `custom-claude:*` variants onto `'claude'`).
 */
export function getTerminalOnlyCommandsForAgent(
  agentId: string | null | undefined,
  table: Readonly<Record<string, readonly TerminalOnlySlashCommand[]>> = TERMINAL_ONLY_COMMANDS_BY_AGENT,
): readonly TerminalOnlySlashCommand[] {
  const family = canonicalSlashCommandAgent(agentId);
  if (!family) return [];
  return table[family] ?? [];
}

/** Minimal descriptor shape accepted by `mergeLocalSlashCommands`. */
export interface LocalSlashCommandMergeInput {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly argumentHint?: string;
}

function commandNameSet(cmd: { readonly name: string; readonly aliases?: readonly string[] }): Set<string> {
  const set = new Set<string>();
  set.add(cmd.name.toLowerCase());
  for (const alias of cmd.aliases ?? []) {
    set.add(alias.toLowerCase());
  }
  return set;
}

function commandsCollide(
  a: { readonly name: string; readonly aliases?: readonly string[] },
  b: { readonly name: string; readonly aliases?: readonly string[] },
): boolean {
  const namesA = commandNameSet(a);
  if (namesA.has(b.name.toLowerCase())) return true;
  for (const alias of b.aliases ?? []) {
    if (namesA.has(alias.toLowerCase())) return true;
  }
  return false;
}

function mergeAliases(
  existingName: string,
  existingAliases: readonly string[],
  incoming: { readonly name: string; readonly aliases?: readonly string[] },
): string[] {
  const seen = new Set<string>([
    existingName.toLowerCase(),
    ...existingAliases.map((a) => a.toLowerCase()),
  ]);
  const merged = [...existingAliases];
  for (const candidate of [incoming.name, ...(incoming.aliases ?? [])]) {
    const lower = candidate.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      merged.push(candidate);
    }
  }
  return merged;
}

function stripTerminalOnlyFields(cmd: SlashCommandInfo): SlashCommandInfo {
  if (cmd.availability !== 'terminal-only' && cmd.availabilityReason === undefined) {
    return cmd;
  }
  const rest: SlashCommandInfo = {
    name: cmd.name,
    description: cmd.description,
    argumentHint: cmd.argumentHint,
    aliases: cmd.aliases,
    ...(cmd.source ? { source: cmd.source } : {}),
  };
  return rest;
}

/**
 * Merge PocketAgent-handled local commands into an agent's slash-command list.
 *
 * Rules (generalized from `mergeSessionArtifactCommand`):
 * - Deduplicates on canonical name and aliases (case-insensitive).
 * - When the agent already advertises the command, **the agent's own entry
 *   wins its slot** (index and `name` are preserved), missing description/hint/
 *   aliases are filled in from the local definition, `source` is labelled
 *   `'pocketagent'`, and any `'terminal-only'` marker is cleared because
 *   PocketAgent handles it locally.
 * - Local commands absent from the agent's list are prepended in registration
 *   order with `source: 'pocketagent'`.
 */
export function mergeLocalSlashCommands(
  agentCommands: readonly SlashCommandInfo[],
  localCommands: readonly LocalSlashCommandMergeInput[],
): SlashCommandInfo[] {
  if (localCommands.length === 0) return [...agentCommands];

  const updated = agentCommands.map((c) => ({ ...c, aliases: [...c.aliases] }));
  const added: SlashCommandInfo[] = [];

  for (const local of localCommands) {
    const existingIdx = updated.findIndex((c) => commandsCollide(c, local));
    if (existingIdx !== -1) {
      const existing = stripTerminalOnlyFields(updated[existingIdx]!);
      updated[existingIdx] = {
        ...existing,
        description: existing.description || local.description,
        argumentHint: existing.argumentHint || local.argumentHint || '',
        aliases: mergeAliases(existing.name, existing.aliases, local),
        source: 'pocketagent',
      };
      continue;
    }

    const addedIdx = added.findIndex((c) => commandsCollide(c, local));
    if (addedIdx !== -1) {
      const existing = added[addedIdx]!;
      added[addedIdx] = {
        ...existing,
        description: existing.description || local.description,
        argumentHint: existing.argumentHint || local.argumentHint || '',
        aliases: mergeAliases(existing.name, existing.aliases, local),
        source: 'pocketagent',
      };
      continue;
    }

    added.push({
      name: local.name,
      description: local.description,
      argumentHint: local.argumentHint ?? '',
      aliases: [...(local.aliases ?? [])],
      source: 'pocketagent',
    });
  }

  return [...added, ...updated];
}

/**
 * Apply a per-agent terminal-only table to a slash-command list, feeding
 * `SlashCommandInfo.availability = 'terminal-only'` and optional
 * `availabilityReason`.
 *
 * - Never downgrades a command already handled by PocketAgent
 *   (`source === 'pocketagent'`): local handlers always win.
 * - Marks matching non-local agent commands in place (preserving their slot).
 * - Appends terminal-only commands not advertised by the agent.
 */
export function applyTerminalOnlyCommands(
  commands: readonly SlashCommandInfo[],
  terminalOnly: readonly TerminalOnlySlashCommand[],
): SlashCommandInfo[] {
  if (terminalOnly.length === 0) return [...commands];

  const result = commands.map((c) => ({ ...c, aliases: [...c.aliases] }));

  for (const entry of terminalOnly) {
    const existingIdx = result.findIndex((c) => commandsCollide(c, entry));
    if (existingIdx !== -1) {
      const existing = result[existingIdx]!;
      if (existing.source === 'pocketagent') {
        continue;
      }
      const availability: SlashCommandAvailability = 'terminal-only';
      const reason = entry.reason?.trim() || existing.availabilityReason?.trim();
      result[existingIdx] = {
        ...existing,
        description: existing.description || entry.description,
        argumentHint: existing.argumentHint || entry.argumentHint || '',
        aliases: mergeAliases(existing.name, existing.aliases, entry),
        availability,
        ...(reason ? { availabilityReason: reason } : {}),
      };
      continue;
    }

    const reason = entry.reason?.trim();
    result.push({
      name: entry.name,
      description: entry.description,
      argumentHint: entry.argumentHint ?? '',
      aliases: [...(entry.aliases ?? [])],
      source: entry.source ?? 'builtin',
      availability: 'terminal-only',
      ...(reason ? { availabilityReason: reason } : {}),
    });
  }

  return result;
}

export interface MergeSlashCommandsForAgentOptions {
  readonly agentId: string | null | undefined;
  readonly localCommands?: readonly LocalSlashCommandMergeInput[];
  readonly terminalOnly?: readonly TerminalOnlySlashCommand[];
  readonly terminalOnlyByAgent?: Readonly<Record<string, readonly TerminalOnlySlashCommand[]>>;
}

/**
 * Compose local-command merge + per-agent terminal-only table in one
 * idempotent pass: local commands merge first (clearing `'terminal-only'` and
 * setting `source: 'pocketagent'`), then terminal-only entries annotate any
 * remaining non-local commands.
 */
export function mergeSlashCommandsForAgent(
  agentCommands: readonly SlashCommandInfo[],
  opts: MergeSlashCommandsForAgentOptions,
): SlashCommandInfo[] {
  const withLocals = mergeLocalSlashCommands(agentCommands, opts.localCommands ?? []);
  const terminalOnly =
    opts.terminalOnly ??
    getTerminalOnlyCommandsForAgent(
      opts.agentId,
      opts.terminalOnlyByAgent ?? TERMINAL_ONLY_COMMANDS_BY_AGENT,
    );
  return applyTerminalOnlyCommands(withLocals, terminalOnly);
}
