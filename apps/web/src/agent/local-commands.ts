import {
  AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  ARTIFACT_LOCAL_COMMAND_DESCRIPTOR,
  CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  PI_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  canonicalSlashCommandAgent,
  localCommandAppliesToAgent,
  mergeSlashCommandsForAgent,
  parseSlashCommandInvocation,
  type LocalCommandAgentTarget,
  type LocalCommandExecution,
  type LocalSlashCommandDescriptor,
  type SessionArtifact,
  type SlashCommandInfo,
  type TerminalOnlySlashCommand,
} from '@pocketagent/protocol';

/**
 * Runtime context supplied by `AgentPane` (or tests) when evaluating which
 * browser-side local slash commands are enabled and when intercepting a send.
 *
 * Designed to grow cleanly for per-agent children (PA-233..PA-237): add new
 * optional UI callbacks (e.g. `openModelPicker`, `openModePicker`,
 * `openResumePicker`, `copyLastReply`) here and register the commands below.
 */
export interface AgentLocalCommandContext {
  /** Target agent id (e.g. `'claude'`, `'custom-claude:...'`, `'agy'`, `'codex'`, `'opencode'`, `'pi'`). */
  readonly agentId: string | null | undefined;
  /** True when the session is live (running/starting) and ready for live WS commands. */
  readonly sessionAlive: boolean;
  /** True while the session is still boot-resuming after a server restart. */
  readonly bootResuming?: boolean;
  /** True when the outgoing send carries an inline image or uploaded file attachments. */
  readonly hasAttachments?: boolean;
  /**
   * Currently merged/advertised slash commands for this pane. Used so any
   * server-advertised command labelled `source: 'pocketagent'` (not claimed by
   * a browser-only handler) is automatically routed over WS `local_command`
   * without duplicating server command definitions in `apps/web`.
   */
  readonly effectiveCommands?: readonly SlashCommandInfo[];
  /** Artifacts panel state & opener for `/artifact`. */
  readonly artifactsSupported: boolean;
  readonly artifacts: readonly SessionArtifact[];
  readonly openArtifacts: (query: string) => void;
  /** PA-233/PA-237: open PocketAgent's mode picker (or switch directly on exact match) for `/permissions` / `/mode`. */
  readonly openModePicker?: (query?: string) => boolean;
  /** PA-235/PA-236/PA-237: open PocketAgent's model picker (or switch directly on exact match) for `/models` / `/model`. */
  readonly openModelPicker?: (query: string) => boolean | void;
  /** PA-233/PA-234/PA-235/PA-237: open PocketAgent's conversation/session resume picker for `/resume` / `/sessions`. */
  readonly openResumePicker?: (query: string) => boolean | void | Promise<boolean | void>;
  /** PA-235: open publication-disclosure confirmation dialog before dispatching `/share`. */
  readonly requestShareSession?: () => boolean | void;
  /** PA-234: start a brand-new session in the current workspace for `/new`. */
  readonly startNewSession?: (titleArg: string) => boolean | void | Promise<boolean | void>;
  /** PA-234: fork the current session/thread into a new session for `/fork`. */
  readonly forkCurrentSession?: (titleArg: string) => boolean | void | Promise<boolean | void>;
  /** PA-234: switch composer into PocketAgent's `@` file mention picker for `/mention`. */
  readonly openMentionPicker?: (query: string) => boolean | void;
  /** PA-233/PA-234: download the current conversation transcript as Markdown for `/export`. */
  readonly exportTranscript?: (filenameArg: string) => boolean;
  /** PA-236: export a live pi session via `export_html` into `.pocketagent/attachments/` and download it. */
  readonly exportPiHtml?: (filenameArg: string) => boolean | Promise<boolean>;
  /** PA-236: copy the last assistant reply to the clipboard for `/copy`. */
  readonly copyLastReply?: () => boolean | Promise<boolean>;
  /** PA-233: validate a directory and offer "restart with this directory" for `/add-dir`. */
  readonly requestAddDir?: (dirArg: string) => boolean | Promise<boolean>;
  /** Dispatch a server-side local command over WS (`type: 'local_command'`). */
  readonly sendLocalCommand: (name: string, args: string) => boolean;
  /** Surface a transient pane notice (e.g. when a live-only local command is run on a stopped session). */
  readonly notify?: (message: string) => void;
}

/**
 * One PocketAgent-handled local slash command registered in the browser.
 * - `execution: 'browser'` runs `run(args, ctx)` directly in the browser (e.g.
 *   opening a drawer, picker, or modal).
 * - `execution: 'server'` dispatches over WS `local_command` via
 *   `ctx.sendLocalCommand(name, args)` without sending a `prompt` or queueing.
 */
export interface BrowserLocalCommandDefinition<TContext = AgentLocalCommandContext>
  extends LocalSlashCommandDescriptor {
  readonly execution: LocalCommandExecution;
  /** Optional runtime predicate gating picker visibility and intercept. */
  readonly isEnabled?: (ctx: TContext) => boolean;
  /** Required for `execution: 'browser'`. Return `false` to keep the draft in the composer. */
  readonly run?: (args: string, ctx: TContext) => boolean | void | Promise<boolean | void>;
}

export type LocalCommandInterceptResult =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly accepted: boolean | Promise<boolean>;
      readonly command: string;
      readonly execution: LocalCommandExecution;
    };

export interface MatchedBrowserLocalCommand<TContext = AgentLocalCommandContext> {
  readonly kind: 'registered';
  readonly command: BrowserLocalCommandDefinition<TContext>;
  readonly invokedAs: string;
  readonly args: string;
}

export interface MatchedServerAdvertisedLocalCommand {
  readonly kind: 'server_advertised';
  readonly command: SlashCommandInfo;
  readonly invokedAs: string;
  readonly args: string;
}

export type MatchedLocalCommand<TContext = AgentLocalCommandContext> =
  | MatchedBrowserLocalCommand<TContext>
  | MatchedServerAdvertisedLocalCommand;

function matchesNameOrAlias(
  cmd: { readonly name: string; readonly aliases?: readonly string[] },
  tokenLower: string,
): boolean {
  if (cmd.name.toLowerCase() === tokenLower) return true;
  return (cmd.aliases ?? []).some((a) => a.toLowerCase() === tokenLower);
}

export interface LocalCommandRegistryOptions<TContext> {
  commands?: readonly BrowserLocalCommandDefinition<TContext>[];
  terminalOnlyByAgent?: Readonly<Record<string, readonly TerminalOnlySlashCommand[]>>;
}

/**
 * PA-232: Browser-side registry of PocketAgent-handled ("local") slash commands
 * and per-agent `'terminal-only'` table.
 *
 * Responsibilities:
 * - Merge enabled local commands into an agent's command list with dedupe
 *   (agent entry wins its slot) and `source: 'pocketagent'`, plus apply
 *   per-agent `'terminal-only'` entries (`availability: 'terminal-only'`).
 * - Intercept local commands in `AgentPane.handleSend` BEFORE `sendPrompt` /
 *   `resumeAndSend`, so they never queue, never reach the model, and never
 *   produce a `user_prompt`.
 */
export class LocalCommandRegistry<TContext extends AgentLocalCommandContext = AgentLocalCommandContext> {
  private readonly commands: BrowserLocalCommandDefinition<TContext>[] = [];
  private readonly terminalOnlyByAgent = new Map<string, TerminalOnlySlashCommand[]>();

  constructor(opts: LocalCommandRegistryOptions<TContext> = {}) {
    const table = opts.terminalOnlyByAgent ?? TERMINAL_ONLY_COMMANDS_BY_AGENT;
    for (const [agent, entries] of Object.entries(table)) {
      if (entries.length > 0) {
        this.terminalOnlyByAgent.set(canonicalSlashCommandAgent(agent), [...entries]);
      }
    }
    for (const cmd of opts.commands ?? []) {
      this.register(cmd);
    }
  }

  /** Register a local command (replaces an identical name+agents entry if re-registered). */
  register(command: BrowserLocalCommandDefinition<TContext>): void {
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

  /** Register per-agent `'terminal-only'` entries (deduped by name, case-insensitive). */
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

  getTerminalOnly(agentId: string | null | undefined): readonly TerminalOnlySlashCommand[] {
    const family = canonicalSlashCommandAgent(agentId);
    if (!family) return [];
    return this.terminalOnlyByAgent.get(family) ?? [];
  }

  /** Enabled local commands applicable to `agentId` under `ctx`. */
  listForContext(
    agentId: string | null | undefined,
    ctx: TContext,
  ): BrowserLocalCommandDefinition<TContext>[] {
    return this.commands.filter((cmd) => {
      if (!localCommandAppliesToAgent(cmd.agents, agentId)) return false;
      if (cmd.isEnabled && !cmd.isEnabled(ctx)) return false;
      return true;
    });
  }

  /**
   * Merge enabled local commands (`source: 'pocketagent'`) and per-agent
   * `'terminal-only'` entries into `agentCommands`.
   */
  mergeCommands(
    agentCommands: readonly SlashCommandInfo[],
    agentId: string | null | undefined,
    ctx: TContext,
  ): SlashCommandInfo[] {
    const locals = this.listForContext(agentId, ctx);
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

  /**
   * Match raw composer text against enabled registered local commands first,
   * then against any server-advertised `source === 'pocketagent'` command in
   * `ctx.effectiveCommands`.
   */
  match(
    text: string,
    agentId: string | null | undefined,
    ctx: TContext,
  ): MatchedLocalCommand<TContext> | null {
    if (ctx.hasAttachments) return null;
    const parsed = parseSlashCommandInvocation(text);
    if (!parsed) return null;

    for (const cmd of this.listForContext(agentId, ctx)) {
      if (matchesNameOrAlias(cmd, parsed.name)) {
        return {
          kind: 'registered',
          command: cmd,
          invokedAs: parsed.name,
          args: parsed.args,
        };
      }
    }

    const advertised = ctx.effectiveCommands;
    if (advertised && advertised.length > 0) {
      const serverCmd = advertised.find(
        (cmd) =>
          cmd.source === 'pocketagent' &&
          cmd.availability !== 'terminal-only' &&
          matchesNameOrAlias(cmd, parsed.name),
      );
      if (serverCmd) {
        return {
          kind: 'server_advertised',
          command: serverCmd,
          invokedAs: parsed.name,
          args: parsed.args,
        };
      }
    }

    return null;
  }

  /**
   * Intercept a composer submission BEFORE sending or queueing a prompt.
   * Returns `{ handled: false }` for ordinary prompts and non-local commands.
   */
  tryIntercept(
    text: string,
    agentId: string | null | undefined,
    ctx: TContext,
  ): LocalCommandInterceptResult {
    const matched = this.match(text, agentId, ctx);
    if (!matched) {
      if (!ctx.hasAttachments) {
        const parsed = parseSlashCommandInvocation(text);
        if (parsed) {
          const termOnly = this.matchTerminalOnly(parsed.name, agentId, ctx);
          if (termOnly) {
            const reason = termOnly.reason ? ` (${termOnly.reason})` : '';
            ctx.notify?.(`/${termOnly.name} is only available in interactive terminal mode${reason}.`);
            return {
              handled: true,
              accepted: false,
              command: termOnly.name,
              execution: 'browser',
            };
          }
        }
      }
      return { handled: false };
    }

    if (matched.kind === 'registered' && matched.command.execution === 'browser') {
      const cmd = matched.command;
      if (!ctx.sessionAlive && !cmd.allowWhenStopped) {
        ctx.notify?.(
          ctx.bootResuming
            ? `Session is still resuming — run /${cmd.name} once it is live.`
            : `Start or resume the session before running /${cmd.name}.`,
        );
        return { handled: true, accepted: false, command: cmd.name, execution: 'browser' };
      }
      if (!cmd.run) {
        return { handled: true, accepted: false, command: cmd.name, execution: 'browser' };
      }
      const outcome = cmd.run(matched.args, ctx);
      if (outcome && typeof (outcome as Promise<unknown>).then === 'function') {
        return {
          handled: true,
          accepted: (outcome as Promise<boolean | void>).then((res) => res !== false),
          command: cmd.name,
          execution: 'browser',
        };
      }
      return {
        handled: true,
        accepted: outcome !== false,
        command: cmd.name,
        execution: 'browser',
      };
    }

    // Server-side local command (either explicitly registered with
    // `execution: 'server'` or advertised by the server with
    // `source: 'pocketagent'`). Always dispatch over WS `local_command` —
    // never fall through to `sendPrompt` / `resumeAndSend`.
    const canonicalName = matched.command.name;
    if (ctx.bootResuming) {
      ctx.notify?.(`Session is still resuming — run /${canonicalName} once it is live.`);
      return { handled: true, accepted: false, command: canonicalName, execution: 'server' };
    }
    if (!ctx.sessionAlive) {
      ctx.notify?.(`Start or resume the session before running /${canonicalName}.`);
      return { handled: true, accepted: false, command: canonicalName, execution: 'server' };
    }
    const sent = ctx.sendLocalCommand(canonicalName, matched.args);
    return { handled: true, accepted: sent, command: canonicalName, execution: 'server' };
  }

  private matchTerminalOnly(
    tokenLower: string,
    agentId: string | null | undefined,
    ctx: TContext,
  ): { readonly name: string; readonly reason?: string } | null {
    const advertised = ctx.effectiveCommands;
    if (advertised && advertised.length > 0) {
      const found = advertised.find((cmd) => matchesNameOrAlias(cmd, tokenLower));
      if (found) {
        if (found.availability === 'terminal-only') {
          return { name: found.name, reason: found.availabilityReason };
        }
        return null;
      }
    }
    const tableEntry = this.getTerminalOnly(agentId).find((cmd) =>
      matchesNameOrAlias(cmd, tokenLower),
    );
    if (!tableEntry) return null;
    return { name: tableEntry.name, reason: tableEntry.reason };
  }
}

/**
 * `/artifact` (and alias `/artifacts`) migrated onto the shared local command
 * registry (PA-232) with identical behaviour to the original one-off intercept:
 * enabled when the session supports artifacts, already has artifacts, or is an
 * `agy` session; works even on stopped/finished sessions without waking the
 * agent process.
 */
export const ARTIFACT_BROWSER_LOCAL_COMMAND: BrowserLocalCommandDefinition<AgentLocalCommandContext> = {
  ...ARTIFACT_LOCAL_COMMAND_DESCRIPTOR,
  isEnabled: (ctx) =>
    ctx.artifactsSupported ||
    ctx.artifacts.length > 0 ||
    canonicalSlashCommandAgent(ctx.agentId) === 'agy',
  run: (args, ctx) => {
    ctx.openArtifacts(args);
    return true;
  },
};

function claudeDescriptorFor(name: string): LocalSlashCommandDescriptor {
  const found = CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

/**
 * PA-233: Claude Code local slash commands registered in the browser (shared
 * across stock `claude` and all `custom-claude:*` providers).
 *
 * - `/resume`, `/export`, `/add-dir` run PocketAgent browser UI flows directly
 *   (conversation picker, Markdown transcript download, workspace-validated
 *   restart confirmation).
 * - `/permissions` opens PocketAgent's mode picker when invoked bare, and
 *   dispatches `local_command` (`setPermissionMode`) when given an explicit mode.
 * - Server-backed commands (`/status`, `/agents`, `/mcp`, `/tasks`/`/bashes`,
 *   `/cost`, `/help`, `/reload-skills`, `/reload-plugins`) route directly over
 *   WS `local_command` without ever touching `sendPrompt` or `resumeAndSend`.
 */
export const CLAUDE_BROWSER_LOCAL_COMMANDS: readonly BrowserLocalCommandDefinition<AgentLocalCommandContext>[] = [
  {
    ...claudeDescriptorFor('permissions'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (!args.trim() && ctx.openModePicker?.()) {
        return true;
      }
      return ctx.sendLocalCommand('permissions', args);
    },
  },
  {
    ...claudeDescriptorFor('resume'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.openResumePicker) {
        ctx.notify?.('Conversation picker is not available in this view.');
        return false;
      }
      return ctx.openResumePicker(args);
    },
  },
  {
    ...claudeDescriptorFor('export'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.exportTranscript) {
        ctx.notify?.('Transcript export is not available in this view.');
        return false;
      }
      return ctx.exportTranscript(args);
    },
  },
  {
    ...claudeDescriptorFor('add-dir'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        if (ctx.sessionAlive && !ctx.bootResuming) {
          return ctx.sendLocalCommand('add-dir', '');
        }
        ctx.notify?.('Usage: /add-dir <directory> (within configured workspace roots).');
        return false;
      }
      if (!ctx.requestAddDir) {
        if (ctx.sessionAlive && !ctx.bootResuming) {
          return ctx.sendLocalCommand('add-dir', trimmed);
        }
        ctx.notify?.('Restarting with an additional directory is not available in this view.');
        return false;
      }
      return ctx.requestAddDir(trimmed);
    },
  },
  ...CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS.filter(
    (d) => d.execution === 'server' && d.name !== 'permissions',
  ).map<BrowserLocalCommandDefinition<AgentLocalCommandContext>>((descriptor) => ({
    ...descriptor,
    execution: 'server',
  })),
];

function codexDescriptorFor(name: string): LocalSlashCommandDescriptor {
  const found = CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

/**
 * PA-234: Codex CLI browser-backed local slash commands.
 *
 * - `/new`, `/resume`, `/fork` invoke PocketAgent's session-lifecycle actions
 *   (new session in cwd, Codex session picker, `thread/fork` session branch).
 * - `/mention` hands off to the composer's existing `@` file mention picker
 *   (returning `false` so `PromptBox` keeps the inserted `@<query>` draft).
 * - `/export` downloads the current conversation transcript as Markdown.
 */
export const CODEX_BROWSER_LOCAL_COMMANDS: readonly BrowserLocalCommandDefinition<AgentLocalCommandContext>[] = [
  {
    ...codexDescriptorFor('new'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.startNewSession) {
        ctx.notify?.('Starting a new session is not available in this view.');
        return false;
      }
      return ctx.startNewSession(args);
    },
  },
  {
    ...codexDescriptorFor('resume'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.openResumePicker) {
        ctx.notify?.('Session resume picker is not available in this view.');
        return false;
      }
      return ctx.openResumePicker(args);
    },
  },
  {
    ...codexDescriptorFor('fork'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.forkCurrentSession) {
        ctx.notify?.('Forking a session is not available in this view.');
        return false;
      }
      return ctx.forkCurrentSession(args);
    },
  },
  {
    ...codexDescriptorFor('mention'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.openMentionPicker) {
        ctx.notify?.('Type @ in the composer to mention a file.');
        return false;
      }
      ctx.openMentionPicker(args);
      // Keep the newly inserted `@<query>` draft instead of clearing the composer.
      return false;
    },
  },
  {
    ...codexDescriptorFor('export'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.exportTranscript) {
        ctx.notify?.('Transcript export is not available in this view.');
        return false;
      }
      return ctx.exportTranscript(args);
    },
  },
];

function opencodeDescriptorFor(name: string): LocalSlashCommandDescriptor {
  const found = OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

/**
 * PA-235: OpenCode browser- and server-backed built-in slash commands.
 *
 * - `/models` (`/model`) opens PocketAgent's model picker (or switches directly
 *   when given an exact model id/name).
 * - `/sessions` (`/resume`, `/continue`) opens PocketAgent's session resume
 *   picker for saved/live opencode sessions.
 * - `/share` opens a confirmation dialog disclosing that sharing publishes the
 *   session transcript publicly before invoking the server route.
 * - `/init`, `/compact` (`/summarize`), `/undo`, `/redo`, and `/help` route
 *   directly over WS `local_command` so they never reach the model as chat text.
 */
export const OPENCODE_BROWSER_LOCAL_COMMANDS: readonly BrowserLocalCommandDefinition<AgentLocalCommandContext>[] = [
  {
    ...opencodeDescriptorFor('share'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.requestShareSession) {
        return ctx.requestShareSession();
      }
      return ctx.sendLocalCommand('share', args);
    },
  },
  {
    ...opencodeDescriptorFor('models'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.openModelPicker) {
        return ctx.openModelPicker(args);
      }
      return ctx.sendLocalCommand('models', args);
    },
  },
  {
    ...opencodeDescriptorFor('sessions'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.openResumePicker) {
        ctx.notify?.('Session resume picker is not available in this view.');
        return false;
      }
      return ctx.openResumePicker(args);
    },
  },
  ...OPENCODE_LOCAL_SLASH_COMMAND_DESCRIPTORS.filter((d) => d.execution === 'server').map<
    BrowserLocalCommandDefinition<AgentLocalCommandContext>
  >((descriptor) => ({
    ...descriptor,
    execution: 'server',
  })),
];

function piDescriptorFor(name: string): LocalSlashCommandDescriptor {
  const found = PI_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing PI_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

/**
 * PA-236: pi RPC-backed local slash commands registered in the browser.
 *
 * - `/model` (`/models`) opens PocketAgent's model picker (or switches directly
 *   via `set_model` on an exact match).
 * - `/new` starts a brand-new PocketAgent pi session in the same workspace
 *   (`startNewSession`).
 * - `/export` triggers pi's `export_html` RPC via `POST /api/sessions/:id/export`
 *   (writing into `<cwd>/.pocketagent/attachments/`) and offers the HTML file
 *   for download.
 * - `/copy` copies the last assistant reply using PocketAgent's clipboard helper.
 * - `/thinking`, `/compact`, `/session`, and `/stats` route directly over WS
 *   `local_command` so they never reach the model as plain text.
 */
export const PI_BROWSER_LOCAL_COMMANDS: readonly BrowserLocalCommandDefinition<AgentLocalCommandContext>[] = [
  {
    ...piDescriptorFor('model'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.openModelPicker) {
        return ctx.openModelPicker(args);
      }
      return ctx.sendLocalCommand('model', args);
    },
  },
  {
    ...piDescriptorFor('new'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (ctx.startNewSession) {
        return ctx.startNewSession(args);
      }
      if (ctx.sessionAlive && !ctx.bootResuming) {
        return ctx.sendLocalCommand('new', args);
      }
      ctx.notify?.('Starting a new session is not available in this view.');
      return false;
    },
  },
  {
    ...piDescriptorFor('export'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.exportPiHtml) {
        return ctx.exportPiHtml(args);
      }
      return ctx.sendLocalCommand('export', args);
    },
  },
  {
    ...piDescriptorFor('copy'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (ctx.copyLastReply) {
        return ctx.copyLastReply();
      }
      if (ctx.sessionAlive && !ctx.bootResuming) {
        return ctx.sendLocalCommand('copy', args);
      }
      ctx.notify?.('Copy to clipboard is not available in this view.');
      return false;
    },
  },
  ...PI_LOCAL_SLASH_COMMAND_DESCRIPTORS.filter((d) => d.execution === 'server').map<
    BrowserLocalCommandDefinition<AgentLocalCommandContext>
  >((descriptor) => ({
    ...descriptor,
    execution: 'server',
  })),
];

function agyDescriptorFor(name: string): LocalSlashCommandDescriptor {
  const found = AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS.find((d) => d.name === name);
  if (!found) {
    throw new Error(`Missing AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS entry for "${name}"`);
  }
  return found;
}

/**
 * PA-237: Google Antigravity (`agy`) browser-backed local slash commands.
 *
 * `/artifact` is already registered cross-agent via `ARTIFACT_BROWSER_LOCAL_COMMAND`
 * and enabled for `agy`. These commands surface PocketAgent's existing UI
 * controls alongside `agy acp`'s `available_commands_update` entries:
 * - `/model` opens PocketAgent's model picker (or switches directly on exact match).
 * - `/mode` opens PocketAgent's mode picker with PA-184 auto-approval disclosure
 *   (or switches directly on exact match / falls back to server `/mode` output).
 * - `/resume` opens PocketAgent's agy conversation/session resume picker.
 */
export const AGY_BROWSER_LOCAL_COMMANDS: readonly BrowserLocalCommandDefinition<AgentLocalCommandContext>[] = [
  {
    ...agyDescriptorFor('model'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.openModelPicker) {
        return ctx.openModelPicker(args);
      }
      return ctx.sendLocalCommand('model', args);
    },
  },
  {
    ...agyDescriptorFor('mode'),
    execution: 'browser',
    allowWhenStopped: false,
    run: (args, ctx) => {
      if (ctx.openModePicker?.(args)) {
        return true;
      }
      return ctx.sendLocalCommand('mode', args);
    },
  },
  {
    ...agyDescriptorFor('resume'),
    execution: 'browser',
    allowWhenStopped: true,
    run: (args, ctx) => {
      if (!ctx.openResumePicker) {
        ctx.notify?.('Conversation picker is not available in this view.');
        return false;
      }
      return ctx.openResumePicker(args);
    },
  },
];

export function createDefaultLocalCommandRegistry(): LocalCommandRegistry<AgentLocalCommandContext> {
  return new LocalCommandRegistry<AgentLocalCommandContext>({
    commands: [
      ARTIFACT_BROWSER_LOCAL_COMMAND,
      ...CLAUDE_BROWSER_LOCAL_COMMANDS,
      ...CODEX_BROWSER_LOCAL_COMMANDS,
      ...OPENCODE_BROWSER_LOCAL_COMMANDS,
      ...PI_BROWSER_LOCAL_COMMANDS,
      ...AGY_BROWSER_LOCAL_COMMANDS,
    ],
  });
}

/** Shared default browser local-command registry used by `AgentPane`. */
export const defaultLocalCommandRegistry = createDefaultLocalCommandRegistry();
