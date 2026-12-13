import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  AgentModeInfo,
  EffortLevel,
  PermissionDecision,
  PermissionRequestEvent,
  SessionStatus,
  SlashCommandInfo,
} from '@pocketagent/protocol';
import { execSafeGit } from '../git/safe-git.js';
import { EventBuffer } from '../terminal/event-buffer.js';
import { codexHistoryEvents, normalizeCodexEvent, normalizeCodexModels, type CodexIncoming } from './normalize.js';
import type { CodexRecoveredOutboundReply, CodexServerManager } from './codex-server.js';
import {
  expandCodexCustomPrompt,
  loadCodexCustomPrompts,
  type CodexCustomPrompt,
} from './codex-prompts.js';
import type { StructuredSessionEvents } from './structured-session.js';

export interface CodexSessionSpec {
  id: string;
  title: string;
  agent: string;
  agentDisplayName: string;
  cwd: string;
  workspaceLabel: string;
  eventBufferBytes: number;
  createdAt: number;
  /** codex's own thread id, to resume via `thread/resume` (or fork via `thread/fork` when `forkSession` is true). */
  resumeAgentSessionId?: string;
  /**
   * PA-234: when true alongside `resumeAgentSessionId`, calls `thread/fork`
   * instead of `thread/resume` so the new session branches onto a fresh
   * codex thread id while preserving the prior conversation history.
   */
  forkSession?: boolean;
  /**
   * Model to switch to right after `thread/start`/`thread/resume`, before any
   * prompt is queued — either an explicit per-session choice or the per-agent
   * cached default (see `SessionManager.create`'s shared `cachedDefaults`
   * resolution). Undefined means "whatever the thread starts with", same as
   * before this field existed. Applied via `setModel` in `start()`, the same
   * "next turn" RPC a live switch uses — see that method's doc comment for
   * why "next turn" means "immediately" for a session with no prompt queued
   * yet.
   */
  model?: string;
  /** Same idea as `model`, for effort. `null` explicitly resets to the model's own default. */
  effort?: EffortLevel | null;
  /**
   * PA-234: initial collaboration mode (`'default'` or `'plan'`), applied via
   * `setMode` once `collaborationMode/list` confirms the app-server exposes it.
   */
  mode?: string;
  /**
   * PA-234: override for `<codexHome>/prompts` (used in tests so unit tests
   * never touch the operator's real `~/.codex/prompts`).
   */
  promptsDir?: string;
  /**
   * Explicit, off-by-default opt-in to auto-approving every command/file
   * change. Real per-session choice, same reasoning as `OpencodeSessionSpec`:
   * `codex app-server` has a genuine synchronous approval gate, so this is
   * PocketAgent choosing not to use it — not a limit of the CLI.
   */
  skipPermissions?: boolean;
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human/trigger sessions.
   */
  plannerChatId?: string | null;
  /**
   * PA-291: Optional `pa-holder` lifecycle options for sessions attached to a
   * held `CodexServerManager`.
   */
  holder?: {
    mode: 'spawn' | 'reattach';
    initialStartedAt?: number | null;
    initialBusySince?: number | null;
    initialBusy?: boolean;
    initialTurnId?: string | null;
    onTurnIdChanged?: (turnId: string | null) => void;
  };
}

interface PendingApproval {
  event: PermissionRequestEvent;
  requestId: number;
}

/**
 * An agent driven through `codex app-server`'s JSON-RPC protocol.
 *
 * One `thread` (codex's term) per `CodexSession`, all sharing one
 * `codex app-server` process via `CodexServerManager` — see that class for
 * why. Approval requests (`item/commandExecution/requestApproval`,
 * `item/fileChange/requestApproval`) are genuine server->client JSON-RPC
 * requests that block the tool call until replied to; this is the one of the
 * three structured engines in this codebase where that is actually true
 * (`AgySession`'s headless mode has no such gate; `StructuredSession` and
 * `OpencodeSession` do).
 *
 * Slash commands: unlike `StructuredSession`/`AgySession`/`PiSession`, there
 * is no `supportedCommands()`-style call to ask the app-server for a live
 * list — re-confirmed via `codex app-server generate-json-schema --out <dir>
 * --experimental` (real, installed codex-cli v0.174.0; originally checked on
 * v0.147.0) that the protocol still has no command-list method and no
 * text-based `/name` convention on `turn/start`'s input; every equivalent
 * feature (`thread/compact/start`, `model/list`, `skills/list`,
 * `collaborationMode/list`, `experimentalFeature/list`, ...) is its own
 * distinct JSON-RPC method. That parsing normally lives in the TUI, which
 * this class bypasses entirely, so `CODEX_SLASH_COMMANDS` below is a
 * hand-authored table (read off the live `codex` TUI's own `/` picker, not
 * guessed) supplemented dynamically with discovered skills (`skills/list`,
 * each expanding to a `$skill` mention) and custom prompts
 * (`<codexHome>/prompts/*.md`, expanded server-side). PocketAgent session
 * actions (`/new`, `/resume`, `/fork`, `/mention`, `/export`) and interactive
 * TUI-only commands (`/vim`, `/theme`, ...) are merged via the shared
 * local-command registry (`packages/protocol/src/local-commands.ts`), not
 * owned by `CodexSession`. `prompt()` intercepts a match before it ever
 * reaches `turn/start`; see `dispatchSlashCommand` for the v0.174.0 mapping.
 */
export class CodexSession extends EventEmitter<StructuredSessionEvents> {
  readonly transport = 'structured' as const;
  readonly id: string;
  readonly spec: CodexSessionSpec;
  readonly plannerChatId: string | null;
  readonly buffer: EventBuffer;
  readonly epoch: string;

  private readonly pending = new Map<string, PendingApproval>();

  private _status: SessionStatus = 'starting';
  private _threadId: string | null = null;
  /**
   * The id of the turn currently in flight, from `turn/start`'s response
   * (`{ turn: { id } }`). `turn/interrupt` requires it — sending only
   * `{ threadId }` is rejected with "missing field `turnId`" (PA-32) — so an
   * interrupt can only target the most recently started turn. Cleared on
   * `terminate()`; a session whose turn already completed has no live turn to
   * interrupt, which is exactly what a null here expresses.
   */
  private _currentTurnId: string | null = null;
  private _startedAt: number | null = null;
  private _endedAt: number | null = null;
  private _lastActivityAt: number | null = null;
  private _busy = false;
  /** See `busySince` getter. */
  private _busySince: number | null = null;
  private _globalBypass = false;
  private _startError: string | null = null;
  /** Cached from the latest `thread/tokenUsage/updated` — `turn/completed` carries none of its own. */
  private _lastUsage: { input: number | null; output: number | null } | null = null;
  /** Active model/effort tracked for `collaborationMode.settings` (which requires `model`). */
  private _currentModel: string | null = null;
  private _currentEffort: string | null = null;
  /** Active collaboration mode (`'default'` or `'plan'`), null until known. */
  private _currentMode: string | null = null;
  /**
   * Whether the connected `codex app-server` advertised a `plan` preset from
   * `collaborationMode/list` (v0.174.0). `null` = probe not completed yet;
   * `false` = degrade `/plan` to `'terminal-only'`.
   */
  private _supportsPlanMode: boolean | null = null;
  private readonly _collaborationModes = new Map<string, CodexCollaborationModePreset>();
  /** Enabled skills discovered via `skills/list`, keyed by lowercased name. */
  private _skills: CodexSkillEntry[] = [];
  private readonly _skillsByName = new Map<string, CodexSkillEntry>();
  /** Custom prompts discovered under `<codexHome>/prompts/*.md`. */
  private _customPrompts: CodexCustomPrompt[] = [];
  private readonly _customPromptsByToken = new Map<string, CodexCustomPrompt>();
  /** Turn id awaiting a `thread/prediction/updated` notification, cleared when a new turn begins. */
  private _pendingPredictionTurnId: string | null = null;

  constructor(
    spec: CodexSessionSpec,
    private readonly server: CodexServerManager,
    epoch?: string,
  ) {
    super();
    this.id = spec.id;
    this.spec = spec;
    this.plannerChatId = spec.plannerChatId ?? null;
    this.buffer = new EventBuffer(spec.eventBufferBytes);
    this.epoch = epoch ?? crypto.randomBytes(8).toString('base64url');
    this._threadId = spec.resumeAgentSessionId ?? null;
  }

  // ---- Shared session surface ---------------------------------------------

  get status(): SessionStatus {
    return this._status;
  }
  get pid(): number | null {
    return this.server.pid;
  }
  get cols(): number {
    return 0;
  }
  get rows(): number {
    return 0;
  }
  get exitCode(): number | null {
    return null;
  }
  get exitSignal(): number | null {
    return null;
  }
  get startedAt(): number | null {
    return this._startedAt;
  }
  get endedAt(): number | null {
    return this._endedAt;
  }
  get lastActivityAt(): number | null {
    return this._lastActivityAt;
  }
  get startError(): string | null {
    return this._startError;
  }
  get externalId(): string | null {
    return null;
  }
  get backendId(): string {
    return 'codex-app-server';
  }
  get survivesServerRestart(): boolean {
    return this.server.isHeld;
  }
  get agentSessionId(): string | null {
    return this._threadId;
  }
  get busy(): boolean {
    return this._busy;
  }
  /** PA-199 (Round 9 R9-3): codex starts a new turn on `prompt()` iff idle. */
  startsNewTurnOnPrompt(): boolean {
    return !this._busy;
  }
  /** See `StructuredSession.busySince`'s doc comment. */
  get busySince(): number | null {
    return this._busySince;
  }
  get globalBypassActive(): boolean {
    return this._globalBypass;
  }
  get currentMode(): string | null {
    return this._currentMode;
  }
  get supportsPlanMode(): boolean {
    return this._supportsPlanMode === true;
  }
  private _derivedTitle: string | null = null;
  /**
   * The conversation's own title from codex's on-disk `session_index.jsonl` or
   * `state_5.sqlite`, once `SessionManager` has read it. Supersedes `spec.title`
   * for display without mutating `spec` itself.
   */
  get derivedTitle(): string | null {
    return this._derivedTitle;
  }
  setDerivedTitle(title: string): void {
    this._derivedTitle = title;
  }

  isAlive(): boolean {
    return this._status === 'starting' || this._status === 'running';
  }

  // ---- Lifecycle -------------------------------------------------------------

  async start(): Promise<void> {
    if (this.spec.holder?.mode === 'reattach') {
      await this.startReattached();
      return;
    }

    // `thread/start`'s response carries the real starting `model` directly on
    // its result (confirmed live, v0.147.0) — not nested under `thread`, and
    // never inspected before now, which is why `session_started.model` used
    // to be hardcoded null. Read defensively rather than widening the request
    // type: `thread/resume`'s response was not separately confirmed to carry
    // the same field, so a resume that omits it still starts up fine with
    // `startModel` staying null, exactly like before this change.
    let startModel: string | null = null;
    let startMode: 'plan' | 'default' | null = null;
    // Populated by `thread/resume` and `thread/fork` (see `historyTurnsRaw`'s
    // use below) — `Thread.turns`'s own doc string says it is "Only populated on
    // `thread/resume`, `thread/rollback`, `thread/fork`, and `thread/read`
    // (when `includeTurns` is true) responses", so a genuine resume or fork
    // already carries this thread's full history in the very call that attaches
    // to it — no second `thread/read` round trip needed.
    let historyTurnsRaw: unknown = null;
    try {
      if (this._threadId && this.spec.forkSession) {
        const result = await this.server.sendRequest<{
          thread: { id: string; turns?: unknown };
          model?: unknown;
          collaborationMode?: unknown;
        }>('thread/fork', {
          threadId: this._threadId,
          cwd: this.spec.cwd,
        });
        this._threadId = result.thread.id;
        startModel = typeof result.model === 'string' ? result.model : null;
        startMode = extractCollaborationModeKind(result.collaborationMode);
        historyTurnsRaw = result.thread?.turns ?? null;
      } else if (this._threadId) {
        const result = await this.server.sendRequest<{
          model?: unknown;
          collaborationMode?: unknown;
          thread?: { turns?: unknown };
        }>('thread/resume', { threadId: this._threadId });
        startModel = typeof result.model === 'string' ? result.model : null;
        startMode = extractCollaborationModeKind(result.collaborationMode);
        historyTurnsRaw = result.thread?.turns ?? null;
      } else {
        const result = await this.server.sendRequest<{ thread: { id: string }; model?: unknown }>('thread/start', {
          cwd: this.spec.cwd,
        });
        this._threadId = result.thread.id;
        startModel = typeof result.model === 'string' ? result.model : null;
      }
    } catch (err) {
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    this._currentModel = startModel ?? this.spec.model ?? null;
    this._currentEffort = this.spec.effort ?? null;
    this._currentMode = startMode ?? 'default';

    this.server.register(
      this._threadId,
      (message) => this.handleMessage(message),
      (reply) => this.handleRecoveredOutboundReply(reply),
    );

    this._startedAt = Date.now();
    this._lastActivityAt = this._startedAt;
    this.setStatus('running');

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._threadId,
      model: startModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions ? 'bypassPermissions' : 'default',
    });

    // Load custom prompts from `<codexHome>/prompts/*.md` (purely local disk
    // scan) before the first `commands_available` so custom prompts are ready
    // immediately without waiting on extra RPC round-trips.
    await this.loadCustomPromptsSafe();
    this.emitCommandsAvailable();

    // Backfill this resumed/forked thread's prior conversation into its own
    // buffer — see normalize.ts's `codexHistoryEvents` doc comment. Emitted
    // directly (not via a fire-and-forget fetch, unlike `fetchInitialModels`
    // below) since `historyTurnsRaw` already came back with `thread/resume` or
    // `thread/fork` above; this only converts and appends it, in order, before
    // the session is usable — the WebSocket layer replays the buffer in append
    // order, and a live turn's own events must never interleave with
    // backfilled ones.
    if (historyTurnsRaw) {
      try {
        for (const event of codexHistoryEvents(historyTurnsRaw)) this.emitEvent(event);
      } catch {
        // A resumed session without its backstory still works.
      }
    }

    // Applied after `session_started` (which already carries whatever the
    // thread actually started with) rather than folded into `thread/start`'s
    // request — fire-and-forget, same as `fetchInitialModels` below and the
    // same pattern `StructuredSession.start` uses for its own
    // `spec.model`/`spec.effort` — the RPCs touch independent fields on
    // `thread/settings/update`, so there is no ordering hazard running them
    // concurrently.
    if (this.spec.model) void this.setModel(this.spec.model);
    if (this.spec.effort !== undefined) void this.setEffort(this.spec.effort);

    void this.fetchInitialModels();
    void this.fetchInitialCapabilities();
  }

  /**
   * PA-291: Reattach to an already-live thread on a held `codex app-server`.
   * Restores `threadId`, `model`, `effort`, `mode`, and `currentTurnId` from
   * SQLite and registers the thread handler BEFORE `CodexServerManager` drains
   * buffered stdout replay — never sending a new `thread/start`, `thread/resume`,
   * or mutating `thread/settings/update`.
   */
  private async startReattached(): Promise<void> {
    if (!this._threadId) {
      throw new Error('Cannot reattach Codex session without threadId.');
    }
    const holderOpts = this.spec.holder!;

    this._currentModel = this.spec.model ?? null;
    this._currentEffort = this.spec.effort ?? null;
    this._currentMode = this.spec.mode ?? 'default';
    this._currentTurnId = holderOpts.initialTurnId ?? null;

    this._startedAt = holderOpts.initialStartedAt ?? Date.now();
    this._lastActivityAt = Date.now();
    this.setStatus('running');

    if (holderOpts.initialBusy) {
      this._busy = true;
      this._busySince = holderOpts.initialBusySince ?? Date.now();
      this.emit('busy', true);
    }

    this.server.register(
      this._threadId,
      (message) => this.handleMessage(message),
      (reply) => this.handleRecoveredOutboundReply(reply),
    );

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._threadId,
      model: this._currentModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions ? 'bypassPermissions' : 'default',
    });
    if (this._currentModel) {
      this.emitEvent({ kind: 'model_changed', model: this._currentModel });
    }
    if (this._currentEffort !== null) {
      this.emitEvent({ kind: 'effort_changed', effort: this._currentEffort });
    }

    await this.loadCustomPromptsSafe();
    this.emitCommandsAvailable();
  }

  /**
   * PA-291: Called by `SessionManager` after reattach replay has finished to
   * refresh read-only model/skills/mode catalogs without sending mutating RPCs.
   */
  refreshReadOnlyCapabilitiesAfterReattach(): void {
    if (!this.isAlive()) return;
    void this.fetchInitialModels();
    void this.fetchInitialCapabilities(true);
  }

  private handleRecoveredOutboundReply(reply: CodexRecoveredOutboundReply): void {
    if (!this.isAlive()) return;
    if (reply.method === 'turn/start' || reply.method === 'review/start') {
      if (reply.error) {
        this.setCurrentTurnId(null);
        this.setBusy(false);
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: `Failed to send the prompt: ${reply.error}`,
        });
      } else {
        const turnId = turnIdFromStartResponse(reply.result);
        if (turnId) this.setCurrentTurnId(turnId);
      }
      return;
    }
    if (reply.method === 'thread/settings/update' && reply.error) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Previous settings update failed: ${reply.error}`,
      });
    }
    // All other in-flight requests from before restart are deliberately ignored; never re-sent.
  }

  private setCurrentTurnId(turnId: string | null): void {
    if (this._currentTurnId === turnId) return;
    this._currentTurnId = turnId;
    this.spec.holder?.onTurnIdChanged?.(turnId);
  }

  private resolvePromptsDir(): string {
    if (this.spec.promptsDir) return this.spec.promptsDir;
    const codexHome =
      this.server.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
    return path.join(codexHome, 'prompts');
  }

  private async loadCustomPromptsSafe(): Promise<void> {
    try {
      const prompts = await loadCodexCustomPrompts(this.resolvePromptsDir());
      this.setCustomPrompts(prompts);
    } catch {
      this.setCustomPrompts([]);
    }
  }

  private setCustomPrompts(prompts: CodexCustomPrompt[]): void {
    this._customPrompts = prompts;
    this._customPromptsByToken.clear();
    for (const prompt of prompts) {
      this._customPromptsByToken.set(prompt.commandName.toLowerCase(), prompt);
      const stemLower = prompt.stem.toLowerCase();
      if (!CODEX_SLASH_COMMAND_NAMES.has(stemLower) && !this._skillsByName.has(stemLower)) {
        this._customPromptsByToken.set(stemLower, prompt);
      }
    }
  }

  private setSkills(skills: CodexSkillEntry[]): void {
    this._skills = skills;
    this._skillsByName.clear();
    for (const skill of skills) {
      const lower = skill.name.toLowerCase();
      if (CODEX_SLASH_COMMAND_NAMES.has(lower)) continue;
      if (!this._skillsByName.has(lower)) {
        this._skillsByName.set(lower, skill);
      }
    }
    // Re-index custom prompt bare aliases so a newly discovered skill wins over a bare prompt alias
    // while `/prompts:<stem>` always remains unambiguously bound to the custom prompt.
    this.setCustomPrompts(this._customPrompts);
  }

  private buildCommandsList(): SlashCommandInfo[] {
    const commands: SlashCommandInfo[] = CODEX_SLASH_COMMANDS.map((c) => {
      if (c.name === 'plan' && this._supportsPlanMode === false) {
        return {
          ...c,
          aliases: [],
          source: 'builtin' as const,
          availability: 'terminal-only' as const,
          availabilityReason: 'Requires Codex app-server collaborationMode support',
        };
      }
      return { ...c, aliases: [], source: 'builtin' as const };
    });

    for (const skill of this._skills) {
      const lower = skill.name.toLowerCase();
      if (CODEX_SLASH_COMMAND_NAMES.has(lower)) continue;
      commands.push({
        name: skill.name,
        description: skill.description || `Use the $${skill.name} skill`,
        argumentHint: '[instructions]',
        aliases: [],
        source: 'skill',
      });
    }

    for (const prompt of this._customPrompts) {
      const stemLower = prompt.stem.toLowerCase();
      const canUseBareAlias =
        !CODEX_SLASH_COMMAND_NAMES.has(stemLower) && !this._skillsByName.has(stemLower);
      commands.push({
        name: prompt.commandName,
        description: prompt.description,
        argumentHint: prompt.argumentHint,
        aliases: canUseBareAlias ? [prompt.stem] : [],
        source: 'custom',
      });
    }

    return commands;
  }

  private emitCommandsAvailable(): void {
    this.emitEvent({
      kind: 'commands_available',
      commands: this.buildCommandsList(),
    });
  }

  /**
   * Best-effort startup discovery of skills (`skills/list`) and collaboration
   * modes (`collaborationMode/list`, confirmed live on codex-cli v0.174.0).
   * Re-emits `commands_available` (REPLACE semantics) and, when `plan`
   * collaboration mode is exposed, emits `modes_available` + `mode_changed`.
   */
  private async fetchInitialCapabilities(readOnly = false): Promise<void> {
    const [skillsResult, modesResult] = await Promise.allSettled([
      this.server.sendRequest<{ data?: unknown[] }>('skills/list', { cwds: [this.spec.cwd] }),
      this.server.sendRequest<{ data?: unknown[] }>('collaborationMode/list', {}),
    ]);
    if (!this.isAlive()) return;

    let commandsChanged = false;

    if (skillsResult.status === 'fulfilled') {
      const discovered = extractEnabledCodexSkills(skillsResult.value?.data);
      if (discovered.length > 0 || this._skills.length > 0) {
        this.setSkills(discovered);
        commandsChanged = true;
      }
    }

    if (modesResult.status === 'fulfilled') {
      const presets = extractCollaborationModePresets(modesResult.value?.data);
      this._collaborationModes.clear();
      for (const preset of presets) {
        this._collaborationModes.set(preset.mode, preset);
      }
      const hasPlan = this._collaborationModes.has('plan');
      this._supportsPlanMode = hasPlan;
      if (hasPlan) {
        const modes = buildCodexAgentModes(presets);
        this.emitEvent({ kind: 'modes_available', modes });
        this.emitEvent({ kind: 'mode_changed', mode: this._currentMode ?? 'default' });
        if (!readOnly && this.spec.mode && this.spec.mode.toLowerCase() !== (this._currentMode ?? 'default')) {
          void this.setMode(this.spec.mode);
        }
      } else {
        commandsChanged = true;
      }
    } else {
      // App-server did not expose `collaborationMode/list` -> mark `/plan` terminal-only.
      this._supportsPlanMode = false;
      commandsChanged = true;
    }

    if (commandsChanged) {
      this.emitCommandsAvailable();
    }
  }

  /**
   * Fetch the model catalog for the picker, mirroring `StructuredSession.
   * fetchInitialModels` — `model/list` is a genuine, always-available RPC
   * (confirmed live, v0.147.0); unlike `thread/settings/update` below it
   * needs no `experimentalApi` capability. Best-effort, same discipline as
   * every other structured session's initial fetch: a failure here costs the
   * picker, never the session.
   */
  private async fetchInitialModels(): Promise<void> {
    try {
      const res = await this.server.sendRequest<{ data?: unknown[] }>('model/list', {});
      if (!this.isAlive()) return;
      this.emitEvent({ kind: 'models_available', models: normalizeCodexModels(res.data) });
    } catch {
      // See doc comment above.
    }
  }

  private handleMessage(message: CodexIncoming): void {
    this._lastActivityAt = Date.now();

    // `thread/tokenUsage/updated` carries no renderable event of its own —
    // it exists purely to enrich the `turn_complete` that `turn/completed`
    // produces, the same two-step pattern `OpencodeSession` uses for cost.
    if (message.method === 'thread/tokenUsage/updated') {
      const usage = isRecord(message.params.tokenUsage) ? message.params.tokenUsage : {};
      const last = isRecord(usage.last) ? usage.last : {};
      this._lastUsage = {
        input: typeof last.inputTokens === 'number' ? last.inputTokens : null,
        output: typeof last.outputTokens === 'number' ? last.outputTokens : null,
      };
      return;
    }

    if (message.method === 'thread/prediction/updated') {
      if (this._busy) return;
      const sourceTurnId = str(message.params.sourceTurnId);
      if (
        this._pendingPredictionTurnId !== null &&
        sourceTurnId &&
        sourceTurnId !== this._pendingPredictionTurnId
      ) {
        return;
      }
      this._pendingPredictionTurnId = null;
      for (const event of normalizeCodexEventSafe(message)) {
        this.emitEvent(event);
      }
      return;
    }

    for (const event of normalizeCodexEventSafe(message)) {
      if (event.kind === 'permission_request') {
        if (message.id === undefined) continue; // Cannot happen in practice; normalizeCodexEvent already checks this.
        this.handlePermissionRequest(event, message.id);
        continue;
      }
      if (event.kind === 'turn_complete') {
        const completedTurn = isRecord(message.params.turn) ? message.params.turn : null;
        const sourceTurnId = (completedTurn && str(completedTurn.id)) ?? this._currentTurnId;
        const turnStatus = completedTurn ? str(completedTurn.status) : undefined;
        this.setBusy(false);
        // The turn is over, so there is no live turn left for `interrupt()` to
        // target — drop the id we captured at start. A turn parked on an
        // approval has not emitted `turn_complete`, so its id survives until a
        // human answers (or interrupts) it.
        this.setCurrentTurnId(null);
        this.emitEvent(this._lastUsage ? { ...event, ...usageFields(this._lastUsage) } : event);
        this._lastUsage = null;
        if (
          !event.isError &&
          turnStatus !== 'failed' &&
          turnStatus !== 'interrupted' &&
          this._threadId &&
          sourceTurnId &&
          this.isAlive()
        ) {
          this._pendingPredictionTurnId = sourceTurnId;
          void this.requestPrediction(this._threadId, sourceTurnId);
        } else {
          this._pendingPredictionTurnId = null;
        }
        continue;
      }
      if (event.kind === 'rate_limit') {
        this.emitEvent(event);
        void this.enrichRateLimit();
        continue;
      }
      this.emitEvent(event);
    }
  }

  /**
   * Best-effort follow-up prompt prediction after a completed Codex turn.
   * Unsupported RPC errors (older `codex app-server` builds) or disabled
   * configs must degrade silently without surfacing a turn error or notice.
   */
  private async requestPrediction(threadId: string, sourceTurnId: string): Promise<void> {
    try {
      await this.server.sendRequest('thread/prediction/request', { threadId, sourceTurnId });
    } catch {
      if (this._pendingPredictionTurnId === sourceTurnId) {
        this._pendingPredictionTurnId = null;
      }
    }
  }

  /** Codex's error notification has no reset timestamp; its account RPC does. */
  private async enrichRateLimit(): Promise<void> {
    try {
      const result = await this.server.sendRequest<{
        rateLimits?: {
          primary?: { usedPercent?: number; resetsAt?: number; windowDurationMins?: number } | null;
          secondary?: { usedPercent?: number; resetsAt?: number; windowDurationMins?: number } | null;
        };
      }>('account/rateLimits/read', {});
      const windows = [result.rateLimits?.primary, result.rateLimits?.secondary].filter(
        (window): window is { usedPercent?: number; resetsAt?: number; windowDurationMins?: number } => window != null,
      );
      const window = windows.find((candidate) => candidate.usedPercent !== undefined && candidate.usedPercent >= 100) ?? windows[0];
      if (!window || typeof window.resetsAt !== 'number') return;
      this.emitEvent({
        kind: 'rate_limit',
        provider: 'codex',
        resetsAt: Math.round(window.resetsAt * 1000),
        limitType: typeof window.windowDurationMins === 'number' ? `${window.windowDurationMins}_minute` : null,
        resetsAtLabel: null,
      });
    } catch {
      // The initial limit event remains useful even if the account usage RPC
      // is unavailable or changes shape.
    }
  }

  private handlePermissionRequest(event: PermissionRequestEvent, requestId: number): void {
    if (this.spec.skipPermissions || this._globalBypass) {
      // Realized here, the same way as `OpencodeSession`: there is no
      // spawn-time bypass flag for `app-server` mode, so PocketAgent replies
      // for the user instead of ever surfacing the request. `acceptForSession`
      // (not a bare `accept`) so it actually stops asking for the rest of
      // this thread, matching "skip approvals for this session".
      this.server.replyToServerRequest(requestId, { decision: 'acceptForSession' });
      return;
    }
    this.pending.set(event.id, { event, requestId });
    this.emitEvent(event);
    this.emit('permission', this.pendingPermissions());
  }

  /** PA-199: append a visible notice into this live session's transcript stream. */
  emitNotice(level: 'info' | 'warn' | 'error', text: string): void {
    this.emitEvent({ kind: 'notice', level, text });
  }

  /** PA-232: emit a server-side local slash command event into the live stream and replay buffer. */
  emitLocalEvent(event: AgentEvent): void {
    this.emitEvent(event);
  }

  private emitEvent(event: AgentEvent): void {
    const entry = this.buffer.append(event);
    this.emit('event', entry.seq, entry.event);
  }

  private setStatus(status: SessionStatus): void {
    if (this._status === status) return;
    this._status = status;
    this.emit('status', status);
  }

  /** Stamps `busySince` only on an actual false->true transition. */
  private setBusy(busy: boolean): void {
    if (this._busy === busy) return;
    this._busy = busy;
    this._busySince = busy ? Date.now() : null;
    this.emit('busy', busy);
    if (!busy) this.emit('idle');
  }

  // ---- Conversation ------------------------------------------------------------

  prompt(text: string): boolean {
    if (!this.isAlive() || !this._threadId) return false;
    this._lastActivityAt = Date.now();
    this._pendingPredictionTurnId = null;
    this.emitEvent({ kind: 'user_prompt', id: crypto.randomBytes(6).toString('hex'), text });

    // Slash commands never reach `turn/start` as raw `/name` text — see the
    // class doc comment. Check built-in Codex commands first, then discovered
    // skills (`/<skill>` -> `$<skill>` mention), then `<codexHome>/prompts/*.md`
    // custom prompts (expanded server-side with Codex argument substitution).
    // Unrecognized `/...` tokens still fall through to `turn/start`.
    const invocation = parseCodexSlashInvocation(text);
    if (invocation) {
      if (CODEX_SLASH_COMMAND_NAMES.has(invocation.name)) {
        if (invocation.name === 'review') {
          this.startReview(invocation.args);
        } else if (invocation.name === 'init') {
          this.startTextTurn(buildCodexInitPrompt(invocation.args));
        } else if (invocation.name === 'plan') {
          const argLower = invocation.args.trim().toLowerCase();
          if (
            this._supportsPlanMode !== false &&
            invocation.args.trim().length > 0 &&
            argLower !== 'off' &&
            argLower !== 'default' &&
            argLower !== 'exit' &&
            argLower !== 'status'
          ) {
            this.startPlanTurn(invocation.args.trim());
          } else {
            void this.runSlashCommand(invocation.name, invocation.args);
          }
        } else {
          void this.runSlashCommand(invocation.name, invocation.args);
        }
        return true;
      }

      const skill = this._skillsByName.get(invocation.name);
      if (skill) {
        const mentionText = invocation.args ? `$${skill.name} ${invocation.args}` : `$${skill.name}`;
        this.startTextTurn(mentionText, [skill]);
        return true;
      }

      const customPrompt = this._customPromptsByToken.get(invocation.name);
      if (customPrompt) {
        const expanded = expandCodexCustomPrompt(customPrompt, invocation.args);
        if (!expanded.ok) {
          this.emitEvent({ kind: 'notice', level: 'error', text: expanded.error });
          this.emitSyntheticTurnComplete(true);
          return true;
        }
        this.startTextTurn(expanded.text);
        return true;
      }
    }

    this.startTextTurn(text);
    return true;
  }

  private startTextTurn(
    text: string,
    explicitSkills: readonly CodexSkillEntry[] = [],
    collaborationMode?: CodexCollaborationModePayload,
  ): void {
    if (!this._threadId) return;
    this.setBusy(true);
    const input = buildTurnInputItems(text, this._skillsByName, explicitSkills);
    const params: Record<string, unknown> = {
      threadId: this._threadId,
      input,
      ...(collaborationMode ? { collaborationMode } : {}),
    };
    void this.server
      .sendRequest('turn/start', params)
      .then((res) => {
        this.setCurrentTurnId(turnIdFromStartResponse(res));
      })
      .catch((err: unknown) => {
        this.setBusy(false);
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: `Failed to send the prompt: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
  }

  private startPlanTurn(promptText: string): void {
    const payload = this.buildCollaborationModePayload('plan');
    if (this._currentMode !== 'plan') {
      this._currentMode = 'plan';
      this.emitEvent({ kind: 'mode_changed', mode: 'plan' });
    }
    this.startTextTurn(promptText, [], payload);
  }

  private buildCollaborationModePayload(mode: 'plan' | 'default'): CodexCollaborationModePayload {
    const preset = this._collaborationModes.get(mode);
    const model = preset?.model ?? this._currentModel ?? this.spec.model ?? 'default';
    const reasoningEffort = this._currentEffort ?? preset?.reasoningEffort ?? null;
    return {
      mode,
      settings: {
        model,
        reasoning_effort: reasoningEffort,
        developer_instructions: null,
      },
    };
  }

  private emitSyntheticTurnComplete(isError: boolean): void {
    this.emitEvent({
      kind: 'turn_complete',
      stopReason: null,
      isError,
      numTurns: null,
      durationMs: null,
      costUsd: null,
      inputTokens: null,
      outputTokens: null,
    });
  }

  /**
   * `review/start` runs the review as a real turn on this same thread
   * (`delivery` defaults to inline) — its own response is just an ack, the
   * actual findings arrive the same way any other turn's output does, via
   * `handleMessage`/`turn/completed`. So this mirrors `prompt()`'s own
   * fire-and-forget shape exactly, `_busy` included, rather than going
   * through `runSlashCommand`'s "one RPC call, then done" wrapper.
   */
  private startReview(args: string): void {
    if (!this._threadId) return;
    this.setBusy(true);
    const target = args.trim() ? { type: 'baseBranch' as const, branch: args.trim() } : { type: 'uncommittedChanges' as const };
    void this.server
      .sendRequest('review/start', { threadId: this._threadId, target })
      .then((res) => {
        // A review runs as a real turn on this thread and is interruptible the
        // same way — `review/start`'s response carries `{ turn: { id } }`, so
        // capture it for `interrupt()` exactly like `prompt()` does.
        this.setCurrentTurnId(turnIdFromStartResponse(res));
      })
      .catch((err: unknown) => {
        this.setBusy(false);
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: `Failed to start the review: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
  }

  /**
   * Every slash command *except* `/review` resolves with a single RPC
   * round-trip (list/read/set), so `_busy` brackets exactly that call —
   * unlike a real turn, nothing async follows it.
   */
  private async runSlashCommand(name: string, args: string): Promise<void> {
    this.setBusy(true);
    let isError = false;
    let endsSession = false;
    try {
      const outcome = await this.dispatchSlashCommand(name, args);
      this.emitEvent(
        outcome.display === 'output'
          ? { kind: 'command_output', id: crypto.randomBytes(6).toString('hex'), text: outcome.text }
          : { kind: 'notice', level: 'info', text: outcome.text },
      );
      endsSession = outcome.display === 'notice' && Boolean(outcome.endsSession);
    } catch (err) {
      isError = true;
      this.emitEvent({
        kind: 'notice',
        level: 'error',
        text: `/${name} failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      this.setBusy(false);
    }

    // No real turn ran, but the browser's "three dots" busy indicator is
    // armed by `user_prompt` and disarmed only by `turn_complete` (see
    // `apps/web/src/agent/transcript.ts`) — exactly the contract every other
    // agent's *local* commands already honor (Claude's `/usage`, agy's own
    // `/help`, ...: their query/turn lifecycle still ends in a real
    // completion signal even though no model turn happened). Without this,
    // a live `/status` left the indicator spinning forever, since nothing
    // else here ever completes a "turn". All-null fields render as an
    // invisible 12px spacer (`.turn-sep`), not a visible footer — see
    // `TurnFooter` in `Transcript.tsx`.
    this.emitSyntheticTurnComplete(isError);
    if (endsSession) this.terminate();
  }

  /**
   * The actual command table, hand-mapped from the real codex TUI's `/`
   * picker onto the app-server JSON-RPC methods re-verified via
   * `codex app-server generate-json-schema --experimental` against installed
   * codex-cli v0.174.0 (originally mapped on v0.147.0; widened in PA-234):
   *
   *  - New / widened in v0.174.0:
   *    - `/plan` -> `collaborationMode/list` + `thread/settings/update`
   *      (`collaborationMode`) and `turn/start` (`collaborationMode`); degrades
   *      to `'terminal-only'` if an older app-server omits `plan`.
   *    - `/init` -> sends Codex v0.174.0's built-in `AGENTS.md` prompt as an
   *      ordinary turn.
   *    - `/experimental` -> `experimentalFeature/list` and
   *      `experimentalFeature/enablement/set`.
   *    - `/clean` -> `thread/backgroundTerminals/clean` (also `/ps clean` and
   *      `/ps terminate <processId>` via `thread/backgroundTerminals/terminate`).
   *    - `/mcp reload` -> `config/mcpServer/reload`.
   *    - `/permissions <profile>` -> `thread/settings/update` (`permissions`).
   *    - `/memories [status]` -> `memory/status` + `thread/memory/read`.
   *    - Per-skill entries from `skills/list` (expand to `$skill` mention +
   *      `UserInput::Skill`) and per-file custom prompts from
   *      `<codexHome>/prompts/*.md` (expanded server-side).
   *  - Multi-session / browser actions (`/new`, `/resume`, `/fork`, `/mention`,
   *    `/export`) live in `CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS` and are
   *    handled by PocketAgent's browser UI (with `thread/fork` backing `/fork`).
   *  - Interactive TUI-only commands (`/vim`, `/keymap`, `/theme`, `/pets`,
   *    `/raw`, `/statusline`, `/title`, `/ide`, `/fast`, `/copy`, `/clear`,
   *    `/exit`, `/side`, `/agent`, `/approve`, `/import`, `/feedback`,
   *    `/voice`, `/rc`, `/app`, `/recap`, `/debug-config`, `/rollout`) are
   *    listed as `'terminal-only'` in `TERMINAL_ONLY_COMMANDS_BY_AGENT.codex`
   *    rather than hidden.
   *
   * `/diff` is the one exception that is not an RPC at all: there is no
   * `git/*` method in the schema, so the real TUI must be shelling out to
   * `git` itself. This server already runs on the same machine as the
   * working tree, so `dispatchSlashCommand` does the same thing directly.
   */
  private async dispatchSlashCommand(name: string, args: string): Promise<SlashCommandOutcome> {
    const threadId = this._threadId;
    if (!threadId) throw new Error('No active thread.');

    switch (name) {
      case 'status': {
        const { thread } = await this.server.sendRequest<{ thread: Record<string, unknown> }>('thread/read', {
          threadId,
          includeTurns: false,
        });
        // `status` is a tagged object (`{ type: 'idle' | 'active' | ... }`),
        // not a plain string — confirmed against the real schema after a
        // live `/status` came back "unknown" from `str()` silently failing
        // to match the wrong shape.
        const statusType = isRecord(thread.status) ? str(thread.status.type) : undefined;
        const lines = [
          `thread:     ${str(thread.name) ?? '(unnamed)'} (${threadId})`,
          `cwd:        ${str(thread.cwd) ?? this.spec.cwd}`,
          `status:     ${statusType ?? 'unknown'}`,
          `cliVersion: ${str(thread.cliVersion) ?? 'unknown'}`,
        ];
        if (this._currentMode) lines.push(`mode:       ${this._currentMode}`);
        const git = isRecord(thread.gitInfo) ? thread.gitInfo : null;
        if (git && str(git.branch)) lines.push(`git branch: ${str(git.branch)}`);
        if (this._lastUsage) {
          lines.push(`last turn:  ${this._lastUsage.input ?? '?'} in / ${this._lastUsage.output ?? '?'} out tokens`);
        }
        return { display: 'output', text: lines.join('\n') };
      }
      case 'model': {
        const res = await this.server.sendRequest<{ data?: unknown[] }>('model/list', {});
        const models = Array.isArray(res.data) ? res.data.filter(isRecord) : [];
        if (models.length === 0) return { display: 'output', text: 'No models reported.' };
        const lines = models.map((m) => {
          const id = str(m.id) ?? '?';
          const label = str(m.displayName) ?? id;
          const desc = str(m.description);
          return `${id}${m.isDefault ? ' (default)' : ''} — ${label}${desc ? `: ${desc}` : ''}`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'skills': {
        const forceReload = args.trim().toLowerCase() === 'reload';
        const res = await this.server.sendRequest<{ data?: unknown[] }>('skills/list', {
          cwds: [this.spec.cwd],
          ...(forceReload ? { forceReload: true } : {}),
        });
        const discovered = extractEnabledCodexSkills(res.data);
        this.setSkills(discovered);
        this.emitCommandsAvailable();
        const lines = flattenListedEntries(res.data, 'skills', (s) => {
          const label = str(s.name) ?? '?';
          const state = s.enabled === false ? 'disabled' : 'enabled';
          const desc = str(s.description) ?? str(s.shortDescription) ?? '';
          return `${label} [${state}]${desc ? ` — ${desc}` : ''}`;
        });
        return { display: 'output', text: lines.length ? lines.join('\n') : 'No skills found for this project.' };
      }
      case 'hooks': {
        const res = await this.server.sendRequest<{ data?: unknown[] }>('hooks/list', { cwds: [this.spec.cwd] });
        const lines = flattenListedEntries(res.data, 'hooks', (h) => {
          const key = str(h.key) ?? '?';
          const event = str(h.eventName) ?? '?';
          const state = h.enabled === false ? 'disabled' : 'enabled';
          return `${key} on ${event} [${state}]`;
        });
        return { display: 'output', text: lines.length ? lines.join('\n') : 'No hooks configured for this project.' };
      }
      case 'mcp': {
        if (args.trim().toLowerCase() === 'reload') {
          await this.server.sendRequest('config/mcpServer/reload', undefined);
          return { display: 'notice', text: 'Reloaded MCP server configuration.' };
        }
        const res = await this.server.sendRequest<{ data?: unknown[] }>('mcpServerStatus/list', { threadId });
        const servers = Array.isArray(res.data) ? res.data.filter(isRecord) : [];
        if (servers.length === 0) return { display: 'output', text: 'No MCP servers configured.' };
        const lines = servers.map((s) => {
          const toolCount = isRecord(s.tools) ? Object.keys(s.tools).length : 0;
          return `${str(s.name) ?? '?'} [${str(s.authStatus) ?? 'unknown'}] — ${toolCount} tool(s)`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'permissions': {
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (trimmed && lower !== 'list' && lower !== 'status') {
          await this.server.sendRequest('thread/settings/update', { threadId, permissions: trimmed });
          return { display: 'notice', text: `Switched permission profile to "${trimmed}".` };
        }
        const res = await this.server.sendRequest<{ data?: unknown[] }>('permissionProfile/list', {});
        const profiles = Array.isArray(res.data) ? res.data.filter(isRecord) : [];
        if (profiles.length === 0) return { display: 'output', text: 'No permission profiles reported.' };
        const lines = profiles.map((p) => {
          const desc = str(p.description);
          return `${str(p.id) ?? '?'}${p.allowed === false ? ' (not selectable)' : ''}${desc ? ` — ${desc}` : ''}`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'ps': {
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (lower === 'clean') {
          await this.server.sendRequest('thread/backgroundTerminals/clean', { threadId });
          return { display: 'notice', text: 'Stopped all background terminals.' };
        }
        if (lower.startsWith('terminate ') || lower.startsWith('kill ')) {
          const processId = trimmed.slice(trimmed.indexOf(' ') + 1).trim();
          if (!processId) return { display: 'notice', text: 'Usage: /ps terminate <processId>' };
          await this.server.sendRequest('thread/backgroundTerminals/terminate', { threadId, processId });
          return { display: 'notice', text: `Terminated background terminal "${processId}".` };
        }
        const res = await this.server.sendRequest<{ data?: unknown[] }>('thread/backgroundTerminals/list', { threadId });
        const terms = Array.isArray(res.data) ? res.data.filter(isRecord) : [];
        if (terms.length === 0) return { display: 'output', text: 'No background terminals.' };
        const lines = terms.map((t) => {
          const pid = num(t.osPid);
          const procId = str(t.processId);
          return `${procId ? `[${procId}] ` : ''}${str(t.command) ?? '?'}${pid !== null ? ` (pid ${pid})` : ''} in ${str(t.cwd) ?? '?'}`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'clean': {
        await this.server.sendRequest('thread/backgroundTerminals/clean', { threadId });
        return { display: 'notice', text: 'Stopped all background terminals.' };
      }
      case 'plan': {
        if (this._supportsPlanMode === false) {
          return {
            display: 'notice',
            text: 'Plan collaboration mode is not exposed by this Codex app-server build; use the terminal transport for /plan.',
          };
        }
        const trimmed = args.trim().toLowerCase();
        if (trimmed === 'status') {
          return {
            display: 'output',
            text: `Current collaboration mode: ${this._currentMode ?? 'default'}`,
          };
        }
        if (trimmed === 'off' || trimmed === 'default' || trimmed === 'exit') {
          const res = await this.setMode('default');
          if (!res.ok) throw new Error(res.error ?? 'Could not switch to default mode.');
          return { display: 'notice', text: 'Switched back to Default collaboration mode.' };
        }
        const res = await this.setMode('plan');
        if (!res.ok) throw new Error(res.error ?? 'Could not switch to plan mode.');
        return {
          display: 'notice',
          text: 'Switched to Plan mode. Use /plan off (or the Mode picker) to return to Default mode.',
        };
      }
      case 'experimental': {
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (lower.startsWith('enable ') || lower.startsWith('disable ')) {
          const enabled = lower.startsWith('enable ');
          const featureName = trimmed.slice(trimmed.indexOf(' ') + 1).trim();
          if (!featureName) return { display: 'notice', text: 'Usage: /experimental [list | enable <name> | disable <name>]' };
          await this.server.sendRequest('experimentalFeature/enablement/set', {
            enablement: { [featureName]: enabled },
          });
          return {
            display: 'notice',
            text: `${enabled ? 'Enabled' : 'Disabled'} experimental feature "${featureName}".`,
          };
        }
        const res = await this.server.sendRequest<{ data?: unknown[] }>('experimentalFeature/list', {});
        const features = Array.isArray(res.data) ? res.data.filter(isRecord) : [];
        if (features.length === 0) return { display: 'output', text: 'No experimental features reported.' };
        const lines = features.map((f) => {
          const fname = str(f.name) ?? '?';
          const stage = str(f.stage);
          const state = f.enabled === true ? 'enabled' : 'disabled';
          const desc = str(f.description) ?? str(f.displayName);
          return `${fname} [${state}${stage ? `, ${stage}` : ''}]${desc ? ` — ${desc}` : ''}`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'usage': {
        const res = await this.server.sendRequest<{ summary?: unknown }>('account/usage/read', {});
        const summary = isRecord(res.summary) ? res.summary : {};
        const lines = [
          `lifetime tokens:   ${num(summary.lifetimeTokens) ?? 'unknown'}`,
          `current streak:    ${num(summary.currentStreakDays) ?? 0} day(s)`,
          `longest streak:    ${num(summary.longestStreakDays) ?? 0} day(s)`,
          `peak daily tokens: ${num(summary.peakDailyTokens) ?? 'unknown'}`,
        ];
        return { display: 'output', text: lines.join('\n') };
      }
      case 'plugins': {
        const res = await this.server.sendRequest<{ marketplaces?: unknown[] }>('plugin/list', {});
        const marketplaces = Array.isArray(res.marketplaces) ? res.marketplaces.filter(isRecord) : [];
        if (marketplaces.length === 0) return { display: 'output', text: 'No plugin marketplaces configured.' };
        const lines = marketplaces.map((m) => {
          const count = Array.isArray(m.plugins) ? m.plugins.length : 0;
          return `${str(m.name) ?? '?'}: ${count} plugin(s)`;
        });
        return { display: 'output', text: lines.join('\n') };
      }
      case 'diff': {
        const text = await gitDiffIncludingUntracked(this.spec.cwd);
        return { display: 'output', text: text || 'No changes.' };
      }
      case 'compact': {
        await this.server.sendRequest('thread/compact/start', { threadId });
        return { display: 'notice', text: 'Compacting the conversation to free up context…' };
      }
      case 'rename': {
        const newName = args.trim();
        if (!newName) return { display: 'notice', text: 'Usage: /rename <name>' };
        await this.server.sendRequest('thread/name/set', { threadId, name: newName });
        return { display: 'notice', text: `Renamed thread to "${newName}".` };
      }
      case 'goal': {
        const trimmed = args.trim();
        if (trimmed.toLowerCase() === 'clear') {
          await this.server.sendRequest('thread/goal/clear', { threadId });
          return { display: 'notice', text: 'Cleared the goal for this thread.' };
        }
        if (trimmed.toLowerCase().startsWith('set ')) {
          const objective = trimmed.slice(4).trim();
          if (!objective) return { display: 'notice', text: 'Usage: /goal set <text>' };
          await this.server.sendRequest('thread/goal/set', { threadId, objective, status: null, tokenBudget: null });
          return { display: 'notice', text: `Goal set: ${objective}` };
        }
        const res = await this.server.sendRequest<Record<string, unknown>>('thread/goal/get', { threadId });
        const objective = str(res.objective);
        if (!objective) return { display: 'output', text: 'No goal set for this thread. Use "/goal set <text>".' };
        const budget = num(res.tokenBudget);
        const lines = [
          `objective:   ${objective}`,
          `status:      ${str(res.status) ?? 'unknown'}`,
          `tokens used: ${num(res.tokensUsed) ?? 0}${budget !== null ? ` / ${budget}` : ''}`,
        ];
        return { display: 'output', text: lines.join('\n') };
      }
      case 'memories': {
        const mode = args.trim().toLowerCase();
        if (mode === 'reset') {
          await this.server.sendRequest('memory/reset', null);
          return { display: 'notice', text: 'Memory reset.' };
        }
        if (mode === 'enabled' || mode === 'disabled') {
          await this.server.sendRequest('thread/memoryMode/set', { threadId, mode });
          return { display: 'notice', text: `Memory ${mode} for this thread.` };
        }
        if (mode === '' || mode === 'status') {
          const [statusRes, summaryRes] = await Promise.allSettled([
            this.server.sendRequest<Record<string, unknown>>('memory/status', {}),
            this.server.sendRequest<Record<string, unknown>>('thread/memory/read', { threadId }),
          ]);
          const lines: string[] = [];
          if (statusRes.status === 'fulfilled' && isRecord(statusRes.value)) {
            const ready = statusRes.value.v2Ready === true ? 'ready' : 'not ready';
            const consolidated = num(statusRes.value.v2ConsolidatedThreads);
            lines.push(`memory store: ${ready}${consolidated !== null ? ` (${consolidated} consolidated threads)` : ''}`);
          }
          if (summaryRes.status === 'fulfilled' && isRecord(summaryRes.value)) {
            const summary = str(summaryRes.value.summary);
            lines.push(summary ? `thread summary:\n${summary}` : 'thread summary: (none)');
          }
          if (lines.length > 0) {
            lines.push('', 'Usage: /memories [status | enabled | disabled | reset]');
            return { display: 'output', text: lines.join('\n') };
          }
        }
        return { display: 'notice', text: 'Usage: /memories enabled|disabled|reset' };
      }
      case 'archive': {
        await this.server.sendRequest('thread/archive', { threadId });
        return { display: 'notice', text: 'Thread archived. Ending this session.', endsSession: true };
      }
      case 'delete': {
        await this.server.sendRequest('thread/delete', { threadId });
        return { display: 'notice', text: 'Thread deleted. Ending this session.', endsSession: true };
      }
      case 'logout': {
        await this.server.sendRequest('account/logout', null);
        return { display: 'notice', text: 'Logged out of Codex. This affects every session sharing this server process.' };
      }
      default:
        // Unreachable: `CODEX_SLASH_COMMAND_NAMES` only contains commands handled above.
        throw new Error(`Unhandled slash command: /${name}`);
    }
  }

  async interrupt(): Promise<void> {
    if (!this._threadId) return;
    // `turn/interrupt` requires the turn's own id, not just the thread's — a
    // request with only `{ threadId }` is rejected with "missing field
    // `turnId`" (PA-32). We learn that id from the `turn/start`/`review/start`
    // response; if none is in flight there is nothing to interrupt, so say so
    // rather than send a request codex would reject anyway.
    if (!this._currentTurnId) {
      this.emitEvent({ kind: 'notice', level: 'info', text: 'Nothing to interrupt.' });
      return;
    }
    try {
      await this.server.sendRequest('turn/interrupt', { threadId: this._threadId, turnId: this._currentTurnId });
      this.emitEvent({ kind: 'notice', level: 'info', text: 'Interrupted.' });
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Interrupt failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /**
   * Switch this thread's model, effective on the next turn —
   * `thread/settings/update`'s own doc string: "Override the model for
   * subsequent turns." Requires the `experimentalApi` capability declared at
   * `initialize` (see `codex-server.ts`); confirmed live (v0.147.0) that
   * without it the app-server rejects the call outright ("requires
   * experimentalApi capability") rather than silently ignoring it. Same
   * failure handling as every other structured session's live switch: a
   * notice, not a thrown error.
   */
  async setModel(model: string): Promise<void> {
    if (!this.isAlive() || !this._threadId) return;
    try {
      await this.server.sendRequest('thread/settings/update', { threadId: this._threadId, model });
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    this._currentModel = model;
    this.emitEvent({ kind: 'model_changed', model });
  }

  /** Same RPC and caveats as `setModel`, for reasoning effort instead of model. */
  async setEffort(effort: string | null): Promise<void> {
    if (!this.isAlive() || !this._threadId) return;
    try {
      await this.server.sendRequest('thread/settings/update', { threadId: this._threadId, effort });
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch effort: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    this._currentEffort = effort;
    this.emitEvent({ kind: 'effort_changed', effort });
  }

  /**
   * PA-234: Switch this thread's collaboration mode (`'default'` or `'plan'`)
   * via `thread/settings/update` (`collaborationMode`, verified on codex-cli
   * v0.174.0). Mirrors `StructuredSession.setMode` so the shared WebSocket
   * `mode` control and `/plan` slash command use one path.
   */
  async setMode(mode: string): Promise<{ ok: boolean; mode?: 'plan' | 'default'; error?: string }> {
    if (!this.isAlive() || !this._threadId) {
      return { ok: false, error: 'Session is not running.' };
    }
    const normalized = mode.trim().toLowerCase();
    if (normalized !== 'plan' && normalized !== 'default') {
      const error = `Unknown Codex collaboration mode "${mode}". Supported modes: default, plan.`;
      this.emitEvent({ kind: 'notice', level: 'warn', text: error });
      return { ok: false, error };
    }
    if (this._supportsPlanMode === false) {
      const error = 'Plan collaboration mode is not exposed by this Codex app-server build.';
      this.emitEvent({ kind: 'notice', level: 'warn', text: error });
      return { ok: false, error };
    }
    try {
      await this.server.sendRequest('thread/settings/update', {
        threadId: this._threadId,
        collaborationMode: this.buildCollaborationModePayload(normalized),
      });
    } catch (err) {
      const error = `Failed to switch mode: ${err instanceof Error ? err.message : String(err)}`;
      this.emitEvent({ kind: 'notice', level: 'warn', text: error });
      return { ok: false, error };
    }
    this._currentMode = normalized;
    this.emitEvent({ kind: 'mode_changed', mode: normalized });
    return { ok: true, mode: normalized };
  }

  /** See `StructuredSession.applyGlobalSkipPermissions` — same override, same reasoning. */
  async applyGlobalSkipPermissions(enabled: boolean): Promise<void> {
    this._globalBypass = enabled;
    if (!enabled) return;
    for (const id of [...this.pending.keys()]) this.resolvePermission(id, 'allow_session');
  }

  // ---- Approvals -----------------------------------------------------------------

  pendingPermissions(): PermissionRequestEvent[] {
    return [...this.pending.values()].map((p) => p.event);
  }

  resolvePermission(id: string, decision: PermissionDecision, message?: string): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    this._lastActivityAt = Date.now();

    // "decline" (not "cancel"): the turn continues, the same way denying one
    // tool call in Claude's flow does not end the conversation.
    const jsonDecision = decision === 'deny' ? 'decline' : decision === 'allow_session' ? 'acceptForSession' : 'accept';
    this.server.replyToServerRequest(entry.requestId, { decision: jsonDecision });

    this.emitEvent({
      kind: 'permission_resolved',
      id,
      decision,
      message: message?.trim() || null,
    });
    this.emit('permission', this.pendingPermissions());
    return true;
  }

  // ---- Teardown --------------------------------------------------------------------

  /**
   * Stops this chat's own view of things and interrupts any in-flight turn.
   * Deliberately does not archive/delete the codex-side thread — same
   * reasoning as `StructuredSession`/`OpencodeSession`: the wrapper ends, the
   * conversation is codex's to keep, resumable later via `agentSessionId`.
   */
  terminate(_graceMs?: number): void {
    if (!this.isAlive()) return;
    this.pending.clear();
    this._pendingPredictionTurnId = null;
    this.emit('permission', []);
    this._endedAt = Date.now();
    this.setStatus('killed');

    // Read the in-flight turn id before clearing it, so teardown can still
    // interrupt a live turn. `turn/interrupt` needs that id (see `interrupt()`),
    // and the error is swallowed either way — teardown must not fail on an
    // interrupt that races the thread going away.
    const inFlightTurnId = this._currentTurnId;
    this._currentTurnId = null;
    this._pendingPredictionTurnId = null;

    if (this._threadId) {
      this.server.unregister(this._threadId);
      if (inFlightTurnId) {
        this.server.sendRequest('turn/interrupt', { threadId: this._threadId, turnId: inFlightTurnId }).catch(() => undefined);
      }
    }
  }

  detachProcess(): void {
    if (this.server.isHeld) {
      if (this._threadId) this.server.unregister(this._threadId);
      return;
    }
    this.terminate();
  }

  dispose(): void {
    if (this._threadId) this.server.unregister(this._threadId);
    this.pending.clear();
    this.removeAllListeners();
  }

  /** No-op: idle hints are a terminal-only heuristic. */
  pollIdleHint(): void {}

  /** Called by `SessionManager` when the shared `codex app-server` process dies mid-session. */
  markServerCrashed(): void {
    if (!this.isAlive()) return;
    this.pending.clear();
    this._pendingPredictionTurnId = null;
    this.emit('permission', []);
    this.setBusy(false);
    this._startError = 'The codex app-server process exited unexpectedly.';
    this._endedAt = Date.now();
    this.setStatus('error');
    this.emitEvent({ kind: 'notice', level: 'error', text: this._startError });
    this.emit('exit', null, null);
  }
}

function usageFields(usage: { input: number | null; output: number | null }): {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
} {
  return { costUsd: null, inputTokens: usage.input, outputTokens: usage.output };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Pulls the turn id out of a `turn/start` or `review/start` response — both
 * carry `{ turn: { id } }`, and that id is what `turn/interrupt` requires (see
 * `_currentTurnId`). Read defensively rather than widening the request type,
 * since neither response's exact shape was separately confirmed to be stable;
 * a missing or non-string id yields null, which makes an interrupt a no-op
 * notice instead of a protocol error.
 */
function turnIdFromStartResponse(res: unknown): string | null {
  const turn = isRecord(res) && isRecord(res.turn) ? res.turn : {};
  return typeof turn.id === 'string' ? turn.id : null;
}

interface CodexSkillEntry {
  readonly name: string;
  readonly description: string;
  readonly path: string | null;
}

interface CodexCollaborationModePreset {
  readonly name: string;
  readonly mode: 'plan' | 'default';
  readonly model: string | null;
  readonly reasoningEffort: string | null;
}

interface CodexCollaborationModePayload {
  readonly mode: 'plan' | 'default';
  readonly settings: {
    readonly model: string;
    readonly reasoning_effort: string | null;
    readonly developer_instructions: string | null;
  };
}

/**
 * Standard `/init` prompt shipped in Codex CLI v0.174.0. Sent as an ordinary
 * user turn when the user invokes `/init` in a structured Codex session.
 */
export const CODEX_INIT_PROMPT = [
  'Generate a file named AGENTS.md that serves as a contributor guide for this repository.',
  'Before writing, check whether AGENTS.md already exists in the current working directory. If it does, do not overwrite or modify it.',
  'Your goal is to produce a clear, concise, and well-structured document with descriptive headings and actionable explanations for each section.',
  'Follow the outline below, but adapt as needed — add sections if relevant, and omit those that do not apply to this project.',
  '',
  'Document Requirements',
  '- Title the document "Repository Guidelines".',
  '- Use Markdown headings (#, ##, etc.) for structure.',
  '- Keep the document concise. 200-400 words is optimal.',
  '- Keep explanations short, direct, and specific to this repository.',
  '- Provide examples where helpful (commands, directory paths, naming patterns).',
  '- Maintain a professional, instructional tone.',
  '',
  'Recommended Sections',
  'Project Structure & Module Organization',
  '- Outline the project structure, including where the source code, tests, and assets are located.',
  'Build, Test, and Development Commands',
  '- List key commands for building, testing, and running locally (e.g., npm test, make build).',
  '- Briefly explain what each command does.',
  'Coding Style & Naming Conventions',
  '- Specify indentation rules, language-specific style preferences, and naming patterns.',
  '- Include any formatting or linting tools used.',
  'Testing Guidelines',
  '- Identify testing frameworks and coverage requirements.',
  '- State test naming conventions and how to run tests.',
  'Commit & Pull Request Guidelines',
  "- Summarize commit message conventions found in the project's Git history.",
  '- Outline pull request requirements (descriptions, linked issues, screenshots, etc.).',
  '',
  '(Optional) Add other sections if relevant, such as Security & Configuration Tips, Architecture Overview, or Agent-Specific Instructions.',
].join('\n');

function buildCodexInitPrompt(extraArgs: string): string {
  const trimmed = extraArgs.trim();
  return trimmed ? `${CODEX_INIT_PROMPT}\n\nAdditional instructions: ${trimmed}` : CODEX_INIT_PROMPT;
}

/** See `dispatchSlashCommand`'s doc comment for what is and is not in this table, and why. */
const CODEX_SLASH_COMMANDS: ReadonlyArray<{ name: string; description: string; argumentHint: string }> = [
  { name: 'status', description: 'Show current session configuration and token usage', argumentHint: '' },
  { name: 'model', description: 'List available models and reasoning efforts', argumentHint: '' },
  { name: 'plan', description: 'Switch to Plan mode or run a prompt in Plan collaboration mode', argumentHint: '[off | default | <prompt>]' },
  { name: 'init', description: 'Create an AGENTS.md file with instructions for Codex', argumentHint: '' },
  { name: 'skills', description: 'Use skills to improve how Codex performs specific tasks', argumentHint: '[reload]' },
  { name: 'hooks', description: 'View configured lifecycle hooks', argumentHint: '' },
  { name: 'mcp', description: 'List configured MCP servers and their tools, or reload config', argumentHint: '[reload]' },
  { name: 'permissions', description: 'List or select available permission profiles', argumentHint: '[profile-id]' },
  { name: 'ps', description: 'List, clean, or terminate background terminals for this thread', argumentHint: '[clean | terminate <id>]' },
  { name: 'clean', description: 'Stop all background terminals for this thread', argumentHint: '' },
  { name: 'usage', description: 'View account token usage', argumentHint: '' },
  { name: 'plugins', description: 'Browse plugins', argumentHint: '' },
  { name: 'experimental', description: 'List or toggle experimental Codex features', argumentHint: '[enable <name> | disable <name>]' },
  { name: 'diff', description: 'Show git diff (including untracked files)', argumentHint: '' },
  { name: 'compact', description: 'Summarize conversation to prevent hitting the context limit', argumentHint: '' },
  { name: 'rename', description: 'Rename the current thread', argumentHint: '<name>' },
  { name: 'review', description: 'Review my current changes and find issues', argumentHint: '[base-branch]' },
  { name: 'goal', description: 'Set, clear, or view the goal for a long-running task', argumentHint: '[set <text> | clear]' },
  { name: 'memories', description: 'Inspect or configure memory use and generation', argumentHint: '[status | enabled | disabled | reset]' },
  { name: 'archive', description: 'Archive this thread and end this session', argumentHint: '' },
  { name: 'delete', description: 'Permanently delete this thread and end this session', argumentHint: '' },
  { name: 'logout', description: 'Log out of Codex (ends every session on this server)', argumentHint: '' },
];

const CODEX_SLASH_COMMAND_NAMES = new Set(CODEX_SLASH_COMMANDS.map((c) => c.name));

const CODEX_SLASH_INVOCATION_RE = /^\/([A-Za-z0-9_.:-]+)(?:$|\s+([\s\S]*))$/;

function parseCodexSlashInvocation(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = CODEX_SLASH_INVOCATION_RE.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1]!.toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

function extractEnabledCodexSkills(data: unknown): CodexSkillEntry[] {
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const skills: CodexSkillEntry[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || !Array.isArray(entry.skills)) continue;
    for (const raw of entry.skills) {
      if (!isRecord(raw) || raw.enabled === false) continue;
      const name = str(raw.name);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const iface = isRecord(raw.interface) ? raw.interface : null;
      const description =
        (iface && (str(iface.shortDescription) ?? str(iface.short_description))) ??
        str(raw.shortDescription) ??
        str(raw.description) ??
        '';
      skills.push({
        name,
        description,
        path: str(raw.path) ?? null,
      });
    }
  }
  skills.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return skills;
}

function extractCollaborationModeKind(raw: unknown): 'plan' | 'default' | null {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    return lower === 'plan' || lower === 'default' ? lower : null;
  }
  if (isRecord(raw) && typeof raw.mode === 'string') {
    const lower = raw.mode.toLowerCase();
    return lower === 'plan' || lower === 'default' ? lower : null;
  }
  return null;
}

function extractCollaborationModePresets(data: unknown): CodexCollaborationModePreset[] {
  if (!Array.isArray(data)) return [];
  const presets: CodexCollaborationModePreset[] = [];
  for (const item of data) {
    if (!isRecord(item)) continue;
    const mode = extractCollaborationModeKind(item.mode);
    if (!mode) continue;
    presets.push({
      name: str(item.name) ?? (mode === 'plan' ? 'Plan' : 'Default'),
      mode,
      model: str(item.model) ?? null,
      reasoningEffort: str(item.reasoning_effort) ?? str(item.reasoningEffort) ?? null,
    });
  }
  return presets;
}

function buildCodexAgentModes(presets: readonly CodexCollaborationModePreset[]): AgentModeInfo[] {
  const byMode = new Map<string, CodexCollaborationModePreset>();
  for (const preset of presets) {
    byMode.set(preset.mode, preset);
  }
  const modes: AgentModeInfo[] = [
    {
      id: 'default',
      name: byMode.get('default')?.name ?? 'Default',
      description: 'Standard Codex coding collaboration mode',
    },
  ];
  if (byMode.has('plan')) {
    modes.push({
      id: 'plan',
      name: byMode.get('plan')?.name ?? 'Plan',
      description: 'Plan-only collaboration mode (read-only planning)',
    });
  }
  return modes;
}

const SKILL_MENTION_RE = /(?:^|[\s(])\$([A-Za-z0-9_.:-]+)/g;

function buildTurnInputItems(
  text: string,
  skillsByName: ReadonlyMap<string, CodexSkillEntry>,
  explicitSkills: readonly CodexSkillEntry[] = [],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [{ type: 'text', text }];
  const attached = new Set<string>();

  const attach = (skill: CodexSkillEntry): void => {
    if (!skill.path) return;
    const key = skill.name.toLowerCase();
    if (attached.has(key)) return;
    attached.add(key);
    input.push({ type: 'skill', name: skill.name, path: skill.path });
  };

  for (const skill of explicitSkills) {
    attach(skill);
  }
  for (const match of text.matchAll(SKILL_MENTION_RE)) {
    const token = match[1]?.toLowerCase();
    if (!token) continue;
    const skill = skillsByName.get(token);
    if (skill) attach(skill);
  }

  return input;
}

type SlashCommandOutcome =
  | { display: 'output'; text: string }
  | { display: 'notice'; text: string; endsSession?: boolean };

/**
 * `data` is always an array of per-cwd entries (`skills/list`, `hooks/list`
 * both shape their response this way: `{ cwd, errors, <itemsKey>: [...] }`),
 * since a project can have skills/hooks defined at more than one root.
 */
function flattenListedEntries(
  data: unknown,
  itemsKey: 'skills' | 'hooks',
  format: (item: Record<string, unknown>) => string,
): string[] {
  if (!Array.isArray(data)) return [];
  const lines: string[] = [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    const items = entry[itemsKey];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (isRecord(item)) lines.push(format(item));
    }
  }
  return lines;
}

const MAX_DIFF_CHARS = 8000;

/**
 * `/diff` in the real TUI runs `git` locally and renders the result itself —
 * confirmed there is no `git/*` app-server RPC in the generated schema, so
 * this server (which already runs on the same machine as the working tree)
 * does the same thing directly rather than inventing a round-trip through
 * codex for something codex's own TUI does not use one for either.
 *
 * Untracked files are diffed one at a time against `/dev/null` instead of
 * running `git add -N` first, so this never touches the user's index.
 */
async function gitDiffIncludingUntracked(cwd: string): Promise<string> {
  const tracked = await runGit(cwd, ['diff', '--no-color', 'HEAD']);
  const untrackedList = await runGit(cwd, ['ls-files', '--others', '--exclude-standard']);
  const untrackedFiles = untrackedList
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const untrackedDiffs = await Promise.all(
    untrackedFiles.map((file) =>
      runGit(cwd, ['diff', '--no-color', '--no-index', '/dev/null', file]).catch((err: unknown) => {
        // `--no-index` exits 1 when the two sides differ — the expected case
        // for a brand-new file — which `execFile` treats as a rejection even
        // though stdout already has the diff. Recover it here instead of
        // dropping the file; anything else (no stdout at all) really is a
        // failure and should still propagate.
        if (isRecord(err) && typeof err.stdout === 'string') return err.stdout;
        throw err;
      }),
    ),
  );

  const combined = [tracked, ...untrackedDiffs].filter((s) => s.trim().length > 0).join('\n');
  return combined.length > MAX_DIFF_CHARS ? `${combined.slice(0, MAX_DIFF_CHARS)}\n… (truncated)` : combined;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execSafeGit(args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

/** Never let one malformed codex payload kill this session's event handling. */
function normalizeCodexEventSafe(message: CodexIncoming): AgentEvent[] {
  try {
    return normalizeCodexEvent(message);
  } catch {
    return [];
  }
}
