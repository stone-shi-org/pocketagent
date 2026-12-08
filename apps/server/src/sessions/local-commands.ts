import crypto from 'node:crypto';
import {
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  canonicalSlashCommandAgent,
  localCommandAppliesToAgent,
  mergeSlashCommandsForAgent,
  parseSlashCommandInvocation,
  type AgentEvent,
  type LocalCommandAgentTarget,
  type LocalSlashCommandDescriptor,
  type SlashCommandInfo,
  type TerminalOnlySlashCommand,
} from '@pocketagent/protocol';
import type { EventBuffer } from '../terminal/event-buffer.js';
import type { SessionManager, StructuredLikeSession } from './manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import type { UsageService } from '../usage/index.js';
import { AGY_SERVER_LOCAL_COMMANDS } from './agy-local-commands.js';
import { CLAUDE_SERVER_LOCAL_COMMANDS } from './claude-local-commands.js';
import { CODEX_SERVER_LOCAL_COMMANDS } from './codex-local-commands.js';
import { OPENCODE_SERVER_LOCAL_COMMANDS } from './opencode-local-commands.js';
import { PI_SERVER_LOCAL_COMMANDS } from './pi-local-commands.js';

/**
 * Shared Markdown formatter for `/help [filter]` across structured agents
 * (Claude PA-233, OpenCode PA-235, etc.), grouping merged commands into
 * PocketAgent-handled, Agent commands & skills, and Terminal-only sections.
 */
export function formatSlashCommandHelp(
  commands: readonly SlashCommandInfo[],
  filterRaw: string,
): string {
  const filter = filterRaw.trim().toLowerCase();
  const matches = filter
    ? commands.filter((c) => {
        if (c.name.toLowerCase().includes(filter)) return true;
        if (c.description.toLowerCase().includes(filter)) return true;
        return c.aliases.some((a) => a.toLowerCase().includes(filter));
      })
    : [...commands];

  if (matches.length === 0) {
    return filter
      ? `No slash commands matching "${filterRaw.trim()}".`
      : 'No slash commands available for this session.';
  }

  const pocketagent = matches.filter(
    (c) => c.source === 'pocketagent' && c.availability !== 'terminal-only',
  );
  const agent = matches.filter(
    (c) => c.source !== 'pocketagent' && c.availability !== 'terminal-only',
  );
  const terminalOnly = matches.filter((c) => c.availability === 'terminal-only');

  const formatRow = (c: SlashCommandInfo): string => {
    const hint = c.argumentHint ? ` ${c.argumentHint}` : '';
    const aliases =
      c.aliases.length > 0 ? ` (aliases: ${c.aliases.map((a) => `/${a}`).join(', ')})` : '';
    const desc = c.description || '—';
    const reason =
      c.availability === 'terminal-only' && c.availabilityReason
        ? ` [${c.availabilityReason}]`
        : '';
    return `- \`/${c.name}${hint}\`${aliases} — ${desc}${reason}`;
  };

  const sections: string[] = [
    filter
      ? `### Slash Commands matching "${filterRaw.trim()}" (${matches.length})`
      : `### Slash Commands (${matches.length})`,
  ];

  if (pocketagent.length > 0) {
    sections.push('', '**PocketAgent-handled**', ...pocketagent.map(formatRow));
  }
  if (agent.length > 0) {
    sections.push('', '**Agent commands & skills**', ...agent.map(formatRow));
  }
  if (terminalOnly.length > 0) {
    sections.push(
      '',
      '**Terminal-only** (available in terminal transport only)',
      ...terminalOnly.map(formatRow),
    );
  }
  return sections.join('\n');
}

/**
 * Minimal structured-session surface needed to run a server-side local slash
 * command. Real `StructuredLikeSession` instances satisfy this directly, and
 * lightweight fakes in unit tests can implement just these fields.
 */
export interface LocalCommandSessionTarget {
  readonly id: string;
  readonly transport: 'structured';
  readonly spec: {
    readonly agent: string;
    readonly cwd: string;
  };
  readonly buffer: EventBuffer;
  emit(event: 'event', seq: number, payload: AgentEvent): boolean;
  emitLocalEvent?: (event: AgentEvent) => void;
  isAlive(): boolean;
}

/**
 * Optional server services handed to local command handlers so per-agent
 * commands (PA-233..PA-236) can inspect sessions, validate workspace roots, or
 * read usage without reaching into Fastify internals.
 */
export interface ServerLocalCommandServices {
  sessions?: SessionManager;
  workspaces?: WorkspaceRegistry;
  usage?: UsageService;
}

export interface ServerLocalCommandContext {
  readonly session: StructuredLikeSession | LocalCommandSessionTarget;
  /** Canonical command name (without leading `/`). */
  readonly command: string;
  /** Lowercased token the user invoked (name or alias, without leading `/`). */
  readonly invokedAs: string;
  /** Trimmed argument string after the command token. */
  readonly args: string;
  /** Optional shared server services attached at boot. */
  readonly services: ServerLocalCommandServices;
  /** Emit a `command_output` event into the session stream and replay buffer. */
  readonly emitCommandOutput: (text: string, id?: string) => void;
  /** Emit a `notice` event into the session stream and replay buffer. */
  readonly emitNotice: (level: 'info' | 'warn' | 'error', text: string) => void;
  /** Emit any normalized `AgentEvent` into the session stream and replay buffer. */
  readonly emitEvent: (event: AgentEvent) => void;
  /** Latest merged slash-command list for this session (for `/help`). */
  readonly listCommands: () => SlashCommandInfo[];
}

/**
 * Convenience return value for a server-side local command handler.
 * Handlers may return a `command_output` or `notice` object, or emit events
 * directly through `ctx.emitEvent` / `ctx.emitCommandOutput` and return `void`.
 */
export type ServerLocalCommandResult =
  | void
  | { readonly kind: 'command_output'; readonly text: string }
  | { readonly kind: 'notice'; readonly level?: 'info' | 'warn' | 'error'; readonly text: string };

export interface ServerLocalCommandDefinition
  extends Omit<LocalSlashCommandDescriptor, 'execution' | 'allowWhenStopped'> {
  readonly execution?: 'server';
  /** Optional runtime gate evaluated against a live session when available. */
  readonly isEnabled?: (session: StructuredLikeSession | LocalCommandSessionTarget) => boolean;
  readonly handler: (
    ctx: ServerLocalCommandContext,
  ) => Promise<ServerLocalCommandResult> | ServerLocalCommandResult;
}

export interface MatchedServerLocalCommand {
  readonly command: ServerLocalCommandDefinition;
  readonly invokedAs: string;
  readonly args: string;
}

export interface LocalCommandExecuteResult {
  readonly handled: boolean;
  readonly command?: string;
  readonly error?: string;
}

function emitOnSession(session: LocalCommandSessionTarget, event: AgentEvent): void {
  if (typeof session.emitLocalEvent === 'function') {
    session.emitLocalEvent(event);
    return;
  }
  const entry = session.buffer.append(event);
  session.emit('event', entry.seq, entry.event);
}

function matchesCommandToken(cmd: ServerLocalCommandDefinition, tokenLower: string): boolean {
  if (cmd.name.toLowerCase() === tokenLower) return true;
  return (cmd.aliases ?? []).some((a) => a.toLowerCase() === tokenLower);
}

export interface ServerLocalCommandRegistryOptions {
  /** Initial server-side local commands to register. */
  commands?: readonly ServerLocalCommandDefinition[];
  /**
   * Whether to seed built-in per-agent server local commands (e.g. Claude's
   * PA-233 SDK-backed commands). Defaults to `true`.
   */
  includeDefaults?: boolean;
  /**
   * Initial per-agent terminal-only table. Defaults to
   * `TERMINAL_ONLY_COMMANDS_BY_AGENT` from `@pocketagent/protocol`.
   */
  terminalOnlyByAgent?: Readonly<Record<string, readonly TerminalOnlySlashCommand[]>>;
  services?: ServerLocalCommandServices;
}

/**
 * PA-232: Server-side registry of PocketAgent-handled ("local") slash commands
 * and per-agent terminal-only entries.
 *
 * Responsibilities:
 * - Augment each session's `commands_available` snapshot (and cached reads)
 *   with server-side local commands (`source: 'pocketagent'`, agent entry wins
 *   its slot) and per-agent `'terminal-only'` entries.
 * - Match and execute server-side local commands from either the dedicated
 *   `local_command` WebSocket frame or a fallback `prompt` frame intercepted
 *   BEFORE `PromptQueueService.submit`, so local commands never queue, never
 *   reach the model, and never produce a `user_prompt` event.
 */
export class ServerLocalCommandRegistry {
  private readonly commands: ServerLocalCommandDefinition[] = [];
  private readonly terminalOnlyByAgent = new Map<string, TerminalOnlySlashCommand[]>();
  private services: ServerLocalCommandServices;

  constructor(opts: ServerLocalCommandRegistryOptions = {}) {
    this.services = { ...(opts.services ?? {}) };
    const table = opts.terminalOnlyByAgent ?? TERMINAL_ONLY_COMMANDS_BY_AGENT;
    for (const [agent, entries] of Object.entries(table)) {
      if (entries.length > 0) {
        this.terminalOnlyByAgent.set(canonicalSlashCommandAgent(agent), [...entries]);
      }
    }
    if (opts.includeDefaults !== false) {
      for (const cmd of CLAUDE_SERVER_LOCAL_COMMANDS) {
        this.register(cmd);
      }
      for (const cmd of CODEX_SERVER_LOCAL_COMMANDS) {
        this.register(cmd);
      }
      for (const cmd of OPENCODE_SERVER_LOCAL_COMMANDS) {
        this.register(cmd);
      }
      for (const cmd of PI_SERVER_LOCAL_COMMANDS) {
        this.register(cmd);
      }
      for (const cmd of AGY_SERVER_LOCAL_COMMANDS) {
        this.register(cmd);
      }
    }
    for (const cmd of opts.commands ?? []) {
      this.register(cmd);
    }
  }

  /** Attach late-constructed server services (called once during app boot). */
  attachServices(services: ServerLocalCommandServices): void {
    this.services = { ...this.services, ...services };
  }

  /**
   * Register a server-side local command. Replaces an existing registration
   * with the same canonical name and overlapping agent targets if re-registered.
   */
  register(command: ServerLocalCommandDefinition): void {
    const normalizedName = command.name.trim().toLowerCase();
    const existingIdx = this.commands.findIndex(
      (c) =>
        c.name.toLowerCase() === normalizedName &&
        c.agents.length === command.agents.length &&
        c.agents.every((a, idx) => a.toLowerCase() === command.agents[idx]?.toLowerCase()),
    );
    if (existingIdx !== -1) {
      this.commands[existingIdx] = command;
    } else {
      this.commands.push(command);
    }
  }

  /**
   * Append per-agent `'terminal-only'` commands for `agent` (deduped by
   * canonical name, case-insensitive).
   */
  registerTerminalOnly(
    agent: LocalCommandAgentTarget,
    entries: readonly TerminalOnlySlashCommand[],
  ): void {
    const family = canonicalSlashCommandAgent(agent);
    if (!family || entries.length === 0) return;
    const list = this.terminalOnlyByAgent.get(family) ?? [];
    for (const entry of entries) {
      const idx = list.findIndex((c) => c.name.toLowerCase() === entry.name.toLowerCase());
      if (idx !== -1) list[idx] = entry;
      else list.push(entry);
    }
    this.terminalOnlyByAgent.set(family, list);
  }

  /** Terminal-only table entries applicable to `agentId`. */
  getTerminalOnly(agentId: string | null | undefined): readonly TerminalOnlySlashCommand[] {
    const family = canonicalSlashCommandAgent(agentId);
    if (!family) return [];
    return this.terminalOnlyByAgent.get(family) ?? [];
  }

  /** Enabled server-side local commands applicable to `agentId` (and optional live `session`). */
  listForAgent(
    agentId: string | null | undefined,
    session?: StructuredLikeSession | LocalCommandSessionTarget,
  ): ServerLocalCommandDefinition[] {
    return this.commands.filter((cmd) => {
      if (!localCommandAppliesToAgent(cmd.agents, agentId)) return false;
      if (session && cmd.isEnabled && !cmd.isEnabled(session)) return false;
      return true;
    });
  }

  /**
   * Merge applicable server-side local commands (`source: 'pocketagent'`) and
   * per-agent `'terminal-only'` entries into an agent's command list.
   */
  augmentCommands(
    agentCommands: readonly SlashCommandInfo[],
    agentId: string | null | undefined,
    session?: StructuredLikeSession | LocalCommandSessionTarget,
  ): SlashCommandInfo[] {
    const locals = this.listForAgent(agentId, session);
    const terminalOnly = this.getTerminalOnly(agentId);
    if (locals.length === 0 && terminalOnly.length === 0) {
      return [...agentCommands];
    }
    return mergeSlashCommandsForAgent(agentCommands, {
      agentId,
      localCommands: locals,
      terminalOnly,
    });
  }

  /** Look up an enabled server-side local command by canonical name or alias. */
  find(
    nameOrAlias: string,
    agentId: string | null | undefined,
    session?: StructuredLikeSession | LocalCommandSessionTarget,
  ): ServerLocalCommandDefinition | null {
    const token = nameOrAlias.trim().replace(/^\/+/, '').toLowerCase();
    if (!token) return null;
    for (const cmd of this.listForAgent(agentId, session)) {
      if (matchesCommandToken(cmd, token)) return cmd;
    }
    return null;
  }

  /**
   * Parse raw prompt text and return a matching server-side local command if
   * it should be intercepted before `PromptQueueService.submit`.
   */
  matchPromptText(
    text: string,
    agentId: string | null | undefined,
    session?: StructuredLikeSession | LocalCommandSessionTarget,
  ): MatchedServerLocalCommand | null {
    const parsed = parseSlashCommandInvocation(text);
    if (!parsed) return null;
    const command = this.find(parsed.name, agentId, session);
    if (!command) return null;
    return {
      command,
      invokedAs: parsed.name,
      args: parsed.args,
    };
  }

  /**
   * Execute a registered server-side local command against a live structured
   * session, emitting `command_output` (or `notice`) directly onto the session
   * stream without ever queueing a prompt or producing a `user_prompt`.
   */
  async execute(
    session: StructuredLikeSession | LocalCommandSessionTarget,
    nameOrAlias: string,
    args = '',
  ): Promise<LocalCommandExecuteResult> {
    const token = nameOrAlias.trim().replace(/^\/+/, '').toLowerCase();
    const command = this.find(token, session.spec.agent, session);
    if (!command) {
      return { handled: false };
    }

    const emitEvent = (event: AgentEvent): void => emitOnSession(session, event);
    const emitCommandOutput = (text: string, id?: string): void => {
      if (text.length === 0) return;
      emitEvent({
        kind: 'command_output',
        id: id ?? `lcmd_${crypto.randomBytes(6).toString('hex')}`,
        text,
      });
    };
    const emitNotice = (level: 'info' | 'warn' | 'error', text: string): void => {
      emitEvent({ kind: 'notice', level, text });
    };

    const listCommands = (): SlashCommandInfo[] => {
      const latest = session.buffer.findByKind('commands_available').at(-1);
      if (latest) {
        return this.augmentCommands(latest.commands, session.spec.agent, session);
      }
      return this.augmentCommands([], session.spec.agent, session);
    };

    const ctx: ServerLocalCommandContext = {
      session,
      command: command.name,
      invokedAs: token,
      args: args.trim(),
      services: this.services,
      emitCommandOutput,
      emitNotice,
      emitEvent,
      listCommands,
    };

    try {
      const outcome = await command.handler(ctx);
      if (outcome) {
        if (outcome.kind === 'command_output') {
          emitCommandOutput(outcome.text);
        } else if (outcome.kind === 'notice') {
          emitNotice(outcome.level ?? 'info', outcome.text);
        }
      }
      return { handled: true, command: command.name };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emitNotice('error', `/${command.name} failed: ${message}`);
      return { handled: true, command: command.name, error: message };
    }
  }
}

export function createServerLocalCommandRegistry(
  opts?: ServerLocalCommandRegistryOptions,
): ServerLocalCommandRegistry {
  return new ServerLocalCommandRegistry(opts);
}
