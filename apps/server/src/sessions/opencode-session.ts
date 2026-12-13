import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  parseSlashCommandInvocation,
  type AgentEvent,
  type ModelInfo,
  type PermissionDecision,
  type PermissionRequestEvent,
  type SessionStatus,
} from '@pocketagent/protocol';
import { EventBuffer } from '../terminal/event-buffer.js';
import {
  normalizeOpencodeCommands,
  normalizeOpencodeEvent,
  normalizeOpencodeModels,
  opencodeHistoryEvents,
} from './normalize.js';
import type { OpencodeServerManager } from './opencode-server.js';
import type { StructuredSessionEvents } from './structured-session.js';

export interface OpencodeSessionSpec {
  id: string;
  title: string;
  agent: string;
  agentDisplayName: string;
  cwd: string;
  workspaceLabel: string;
  eventBufferBytes: number;
  createdAt: number;
  /** opencode's own session id, to attach to an existing conversation instead of creating one. */
  resumeAgentSessionId?: string;
  /**
   * Model to switch to right after the session is created, before any prompt
   * is queued — either an explicit per-session choice or the per-agent
   * cached default (see `SessionManager.create`'s shared `cachedDefaults`
   * resolution). Undefined means "whatever opencode's own default is", same
   * as before this field existed. Applied via `setModel` in `start()`. No
   * effort counterpart: opencode has no per-model effort axis to switch (see
   * `normalizeOpencodeModels`'s doc comment).
   */
  model?: string;
  /**
   * Explicit, off-by-default opt-in to auto-approving every tool call.
   *
   * Unlike agy, opencode has a genuine synchronous permission gate
   * (`permission.updated` over SSE, replied to with `POST
   * /permission/{id}/reply`) — so unlike `AgySession`, this is a real choice,
   * not a fixed fact about the CLI. When true, `OpencodeSession` auto-replies
   * "always" to every permission itself instead of forwarding it to the
   * browser, the same shape as `StructuredSession`'s `bypassPermissions`.
   */
  skipPermissions?: boolean;
  /**
   * PA-75: the Pocket Agent chat that created this session via
   * `start_subagent_session`, or null for human/trigger sessions.
   */
  plannerChatId?: string | null;
  /**
   * PA-291: Optional `pa-holder` lifecycle options for sessions attached to a
   * held `OpencodeServerManager`.
   */
  holder?: {
    mode: 'spawn' | 'reattach';
    initialStartedAt?: number | null;
    initialBusySince?: number | null;
    initialBusy?: boolean;
    persistedPermissions?: PermissionRequestEvent[];
    onPendingPermissionsChanged?: (pending: PermissionRequestEvent[]) => void;
  };
}

interface CreatedSession {
  id: string;
}

export type OpencodeInitResult =
  | { readonly ok: true; readonly route: string }
  | { readonly ok: false; readonly error: string };

export type OpencodeCompactResult =
  | { readonly ok: true; readonly route: string; readonly compactionId?: string }
  | { readonly ok: false; readonly error: string };

export type OpencodeUndoResult =
  | { readonly ok: true; readonly messageID: string; readonly revertedFiles: number; readonly route: string }
  | { readonly ok: false; readonly error: string };

export type OpencodeRedoResult =
  | { readonly ok: true; readonly clearedAll: boolean; readonly messageID?: string; readonly route: string }
  | { readonly ok: false; readonly error: string };

export type OpencodeShareResult =
  | { readonly ok: true; readonly url: string | null; readonly route: string }
  | { readonly ok: false; readonly unsupported?: boolean; readonly error: string };

interface OpencodeMessageSummary {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'other';
}

/**
 * An agent driven through `opencode serve`'s HTTP + SSE API.
 *
 * Third shape of "structured" in this codebase, alongside `StructuredSession`
 * (one long-lived SDK query) and `AgySession` (one long-lived subprocess):
 * opencode's server is a genuine multi-session daemon, shared across every
 * `OpencodeSession` via one `OpencodeServerManager` (see that class). This
 * object owns exactly one opencode-side session id and the PocketAgent-facing
 * event surface for it; it does not own the process.
 */
export class OpencodeSession extends EventEmitter<StructuredSessionEvents> {
  readonly transport = 'structured' as const;
  readonly id: string;
  readonly spec: OpencodeSessionSpec;
  readonly plannerChatId: string | null;
  readonly buffer: EventBuffer;
  readonly epoch: string;

  private readonly pending = new Map<string, PermissionRequestEvent>();
  /** Names from the last `commands_available` fetch, so `prompt()` knows which leading `/name` to route to the command endpoint instead of sending as chat text. */
  private readonly knownCommands = new Set<string>();

  private _status: SessionStatus = 'starting';
  private _opencodeSessionId: string | null = null;
  private _startedAt: number | null = null;
  private _endedAt: number | null = null;
  private _lastActivityAt: number | null = null;
  private _busy = false;
  /** See `busySince` getter. */
  private _busySince: number | null = null;
  private _globalBypass = false;
  private _startError: string | null = null;
  /** Cached from the latest `message.updated` for the assistant, since `session.idle` carries no usage of its own. */
  private _lastUsage: { cost: number | null; input: number | null; output: number | null } | null = null;
  /** Active `providerID/modelID` model, tracked for v1 `/init` and `/summarize` payloads and `/models` output. */
  private _currentModel: string | null = null;
  /** Latest model catalog from `fetchInitialModels()`, used by `/models` fallback and v1 route fallbacks. */
  private _availableModels: ModelInfo[] = [];

  constructor(
    spec: OpencodeSessionSpec,
    private readonly server: OpencodeServerManager,
    epoch?: string,
  ) {
    super();
    this.id = spec.id;
    this.spec = spec;
    this.plannerChatId = spec.plannerChatId ?? null;
    this.buffer = new EventBuffer(spec.eventBufferBytes);
    this.epoch = epoch ?? crypto.randomBytes(8).toString('base64url');
    this._opencodeSessionId = spec.resumeAgentSessionId ?? null;
    this._currentModel = spec.model ?? null;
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
    return 'opencode-server';
  }
  get survivesServerRestart(): boolean {
    return this.server.isHeld;
  }
  get agentSessionId(): string | null {
    return this._opencodeSessionId;
  }
  get busy(): boolean {
    return this._busy;
  }
  /** PA-199 (Round 9 R9-3): opencode starts a new turn on `prompt()` iff idle. */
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
  /** True when talking to an OpenCode v2 server (`/api/*` routes). */
  get isV2(): boolean {
    return this.server.isV2;
  }
  /** Last known composite `providerID/modelID` for this session, if any. */
  get currentModel(): string | null {
    return this._currentModel;
  }
  /** Models learned from `GET /api/model` at session start. */
  get availableModels(): readonly ModelInfo[] {
    return this._availableModels;
  }
  /** No transcript store this server knows how to read; the fixed creation-time title stands. */
  get derivedTitle(): string | null {
    return null;
  }
  setDerivedTitle(_title: string): void {
    // No-op: see `derivedTitle`.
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

    try {
      await this.server.ensureStarted();
      if (!this._opencodeSessionId) {
        if (this.server.isV2) {
          let modelRef: { providerID: string; id: string } | undefined;
          if (this.spec.model) {
            const slash = this.spec.model.indexOf('/');
            if (slash >= 0) {
              modelRef = {
                providerID: this.spec.model.slice(0, slash),
                id: this.spec.model.slice(slash + 1),
              };
            }
          }
          const created = await this.server.request<{ data?: { id?: string }; id?: string }>('/api/session', {
            method: 'POST',
            body: {
              title: this.spec.title,
              location: { directory: this.spec.cwd },
              ...(modelRef ? { model: modelRef } : {}),
            },
          });
          this._opencodeSessionId = created.data?.id ?? created.id ?? null;
          if (!this._opencodeSessionId) throw new Error('OpenCode v2 did not return a session id');
        } else {
          const created = await this.server.request<CreatedSession>('/session', {
            method: 'POST',
            query: { directory: this.spec.cwd },
            body: { title: this.spec.title },
          });
          this._opencodeSessionId = created.id;
        }
      }
    } catch (err) {
      this._startError = err instanceof Error ? err.message : String(err);
      this._endedAt = Date.now();
      this.setStatus('error');
      throw err;
    }

    this.server.register(this._opencodeSessionId, this.spec.cwd, (raw) => this.handleRaw(raw));

    this._startedAt = Date.now();
    this._lastActivityAt = this._startedAt;
    this.setStatus('running');

    // Unlike the Agent SDK's own "system init" message or agy's `init` line,
    // opencode's session-created confirmation is the synchronous HTTP
    // response above, not something that arrives over the event stream — so
    // this is emitted directly rather than waited for.
    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._opencodeSessionId,
      model: null,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions ? 'bypassPermissions' : 'default',
    });

    if (this.spec.resumeAgentSessionId) {
      await this.fetchHistory();
    }

    void this.fetchInitialCommands();
    void this.fetchInitialModels();

    // Applied after `session_started` (which reports `model: null` — see
    // that event above; opencode's session-create response carries no
    // model of its own) rather than at creation: `POST /session` has no
    // model field, only `setModel`'s own switch endpoint does. Fire-and-
    // forget, same as `fetchInitialModels`.
    if (this.spec.model) void this.setModel(this.spec.model);
  }

  /**
   * PA-291: Reattach to an existing session on a live held `opencode serve`.
   * Reconnects the SSE stream first (so live events cannot be missed while
   * backfilling), then fetches messages, live active state, and pending
   * permissions over HTTP (v1 and v2) instead of relying on stdout replay.
   */
  private async startReattached(): Promise<void> {
    if (!this._opencodeSessionId) {
      throw new Error('Cannot reattach opencode session without agentSessionId.');
    }
    const holderOpts = this.spec.holder!;

    this.server.register(this._opencodeSessionId, this.spec.cwd, (raw) => this.handleRaw(raw));
    await this.server.waitForEventStreamConnected(this.spec.cwd, 2_000);

    this._startedAt = holderOpts.initialStartedAt ?? Date.now();
    this._lastActivityAt = Date.now();
    this.setStatus('running');

    this.emitEvent({
      kind: 'session_started',
      agentSessionId: this._opencodeSessionId,
      model: this._currentModel,
      cwd: this.spec.cwd,
      tools: [],
      permissionMode: this.spec.skipPermissions ? 'bypassPermissions' : 'default',
    });
    if (this._currentModel) {
      this.emitEvent({ kind: 'model_changed', model: this._currentModel });
    }

    // Backfill messages/state missed while PocketAgent was disconnected.
    await this.fetchHistory();
    await this.reconcileLiveStateAfterReattach(holderOpts);

    void this.fetchInitialCommands();
    void this.fetchInitialModels();
  }

  private async reconcileLiveStateAfterReattach(
    holderOpts: NonNullable<OpencodeSessionSpec['holder']>,
  ): Promise<void> {
    if (!this._opencodeSessionId) return;

    const [activeResult, livePermsResult] = await Promise.all([
      this.fetchServerBusyState(),
      this.fetchServerPendingPermissions(),
    ]);

    // Merge live HTTP pending permissions with persisted unanswered ones so
    // parked approvals re-raise cleanly for both v1 and v2 (including approvals
    // that arrived either before or during PocketAgent downtime).
    const toRaise = new Map<string, PermissionRequestEvent>();
    if (livePermsResult.known) {
      for (const perm of livePermsResult.permissions) {
        toRaise.set(perm.id, perm);
      }
      // If the server confirms zero live pending permissions and the session is
      // no longer active, clear any stale persisted permissions.
      if (livePermsResult.permissions.length === 0 && activeResult === false) {
        holderOpts.onPendingPermissionsChanged?.([]);
      } else if (livePermsResult.permissions.length === 0 && activeResult !== false) {
        for (const perm of holderOpts.persistedPermissions ?? []) {
          if (!toRaise.has(perm.id)) toRaise.set(perm.id, perm);
        }
      }
    } else {
      // Server did not expose a live pending-permissions route; fall back to
      // persisted unanswered permissions unless the server explicitly reported idle.
      if (activeResult === false) {
        holderOpts.onPendingPermissionsChanged?.([]);
      } else {
        for (const perm of holderOpts.persistedPermissions ?? []) {
          toRaise.set(perm.id, perm);
        }
      }
    }

    for (const perm of toRaise.values()) {
      if (!this.pending.has(perm.id)) {
        this.handlePermissionRequest(perm);
      }
    }

    const shouldBeBusy =
      this.pending.size > 0 ||
      activeResult === true ||
      (activeResult === null && holderOpts.initialBusy === true);
    if (shouldBeBusy) {
      if (!this._busy) {
        this._busy = true;
        this._busySince = holderOpts.initialBusySince ?? Date.now();
        this.emit('busy', true);
      }
    } else if (this._busy) {
      this.setBusy(false);
    }
  }

  /**
   * Probes whether opencode currently considers this session active/busy.
   * Returns `true`, `false`, or `null` if the route is unavailable on this server build.
   */
  private async fetchServerBusyState(): Promise<boolean | null> {
    if (!this._opencodeSessionId) return null;
    try {
      if (this.server.isV2) {
        const res = await this.server.request<unknown>('/api/session/active', { method: 'GET' });
        if (isRecord(res) && isRecord(res.data)) {
          return Object.prototype.hasOwnProperty.call(res.data, this._opencodeSessionId);
        }
        return null;
      }
      const res = await this.server.request<unknown>('/session/status', {
        method: 'GET',
        query: { directory: this.spec.cwd },
      });
      if (!isRecord(res)) return null;
      const entry = res[this._opencodeSessionId];
      if (!entry) return false;
      if (isRecord(entry) && typeof entry.type === 'string') {
        return entry.type === 'busy' || entry.type === 'running' || entry.type === 'retry';
      }
      return true;
    } catch {
      return null;
    }
  }

  /**
   * Probes live pending permission requests for this session over HTTP (v1 and v2).
   * Returns `{ known: true, permissions }` when the server answers, or `{ known: false }`
   * when the endpoint is absent on older builds.
   */
  private async fetchServerPendingPermissions(): Promise<{
    known: boolean;
    permissions: PermissionRequestEvent[];
  }> {
    if (!this._opencodeSessionId) return { known: false, permissions: [] };
    try {
      if (this.server.isV2) {
        const res = await this.server.request<unknown>(
          `/api/session/${this._opencodeSessionId}/permission`,
          { method: 'GET' },
        );
        const rawList =
          isRecord(res) && Array.isArray(res.data)
            ? res.data
            : Array.isArray(res)
              ? res
              : [];
        const permissions: PermissionRequestEvent[] = [];
        for (const item of rawList) {
          if (!isRecord(item)) continue;
          const events = normalizeOpencodeEventSafe({
            type: 'permission.asked',
            data: { sessionID: this._opencodeSessionId, ...item },
          });
          for (const ev of events) {
            if (ev.kind === 'permission_request') permissions.push(ev);
          }
        }
        return { known: true, permissions };
      }
      const res = await this.server.request<unknown>('/permission', {
        method: 'GET',
        query: { directory: this.spec.cwd },
      });
      const rawList = Array.isArray(res)
        ? res
        : isRecord(res) && Array.isArray(res.data)
          ? res.data
          : [];
      const permissions: PermissionRequestEvent[] = [];
      for (const item of rawList) {
        if (!isRecord(item)) continue;
        if (typeof item.sessionID === 'string' && item.sessionID !== this._opencodeSessionId) {
          continue;
        }
        const events = normalizeOpencodeEventSafe({
          type: 'permission.updated',
          properties: { sessionID: this._opencodeSessionId, ...item },
        });
        for (const ev of events) {
          if (ev.kind === 'permission_request') permissions.push(ev);
        }
      }
      return { known: true, permissions };
    } catch {
      return { known: false, permissions: [] };
    }
  }

  /**
   * Backfill this resumed session's own prior conversation into its buffer,
   * via opencode's own `GET /session/{id}/message` or v2's `GET /api/session/{id}/message`
   * (see normalize.ts's `opencodeHistoryEvents` doc comment for the shape and what it does and
   * does not reconstruct). Awaited — unlike `fetchInitialCommands`/
   * `fetchInitialModels` below — so every history event lands in the buffer,
   * in order, before this session is usable: the WebSocket layer replays the
   * buffer in append order, and a live turn's own events must never
   * interleave with backfilled ones.
   */
  private async fetchHistory(): Promise<void> {
    if (!this._opencodeSessionId) return;
    try {
      const endpoint = this.server.isV2
        ? `/api/session/${this._opencodeSessionId}/message`
        : `/session/${this._opencodeSessionId}/message`;
      const query = this.server.isV2
        ? { order: 'asc' }
        : { directory: this.spec.cwd };
      const raw = await this.server.request<unknown>(endpoint, {
        method: 'GET',
        query,
      });
      for (const event of opencodeHistoryEvents(raw)) this.emitEvent(event);
    } catch {
      // A resumed session without its backstory still works — same
      // best-effort discipline as fetchInitialCommands/fetchInitialModels.
    }
  }

  /**
   * Learn opencode's model catalog for the picker, via its newer `/api/model`
   * endpoint (`v2.model.list`, confirmed live against a real, running
   * `opencode serve` instance — v1.18.18). Every other call in this class
   * uses the legacy, unprefixed endpoints (`/session`, `/command`,
   * `/session/{id}/prompt_async`, ...) since those are the ones this class
   * was originally built against; `/api/model` and `setModel`'s `/api/session/
   * {id}/model` are the one exception, reached only because there is no
   * model-catalog/switch endpoint on the legacy surface at all — confirmed by
   * enumerating the real server's own OpenAPI document, not assumed. The two
   * surfaces share the same underlying session store (also confirmed live: a
   * session created via legacy `POST /session` switches model successfully
   * through the `/api/*` endpoint), so mixing them for just this one feature
   * is safe rather than a half-migration.
   *
   * `location[directory]` uses PHP/OpenAPI "deepObject" query style — a
   * literal `[directory]` in the key, not a nested object `URLSearchParams`
   * could express any other way; `OpencodeServerManager.request`'s query
   * type is a plain string map, so this passes the bracketed key through
   * as-is rather than needing new plumbing.
   */
  private async fetchInitialModels(): Promise<void> {
    try {
      // `requestModelCatalog`, not a raw `request('/api/model', ...)`: the
      // very first call against a server nobody has used yet races
      // opencode's own provider-catalog warm-up and comes back empty — see
      // that method's doc comment. Without the retry it does, the *first*
      // opencode session started after this process boots would show an
      // empty model picker forever, since this call is fire-and-forget and
      // never repeated.
      const data = await this.server.requestModelCatalog(this.spec.cwd);
      if (!this.isAlive()) return;
      const models = normalizeOpencodeModels(data);
      this._availableModels = models;
      this.emitEvent({ kind: 'models_available', models });
    } catch {
      // Best-effort, same discipline as `fetchInitialCommands` above.
    }
  }

  /**
   * Learn opencode's registered command list for the picker via `GET /command`
   * (v1) or `GET /api/command` (v2, confirmed live on v2.4.4 to return built-in
   * prompt commands such as `init`/`review`/`goal` plus custom commands once
   * the session's location is initialized, while omitting session-control
   * built-ins like `/undo`, `/redo`, `/compact`, `/models`, `/sessions`,
   * `/help`).
   *
   * Also records fetched names in `knownCommands` so `prompt()` routes custom
   * commands to `POST /session/{id}/command` (v1) / `POST /api/session/{id}/command`
   * (v2). Session-control built-ins are merged onto `commands_available` by
   * `ServerLocalCommandRegistry` (`opencode-local-commands.ts`, PA-235) and
   * backed by dedicated server routes / PocketAgent UI pickers so they are
   * always listed and never reach the model as plain text.
   */
  private async fetchInitialCommands(): Promise<void> {
    if (!this._opencodeSessionId) return;
    try {
      const endpoint = this.server.isV2 ? '/api/command' : '/command';
      const query = this.server.isV2
        ? { 'location[directory]': this.spec.cwd }
        : { directory: this.spec.cwd };
      const raw = await this.server.request<unknown>(endpoint, {
        method: 'GET',
        query,
      });
      if (!this.isAlive()) return;
      const commands = normalizeOpencodeCommands(raw);
      this.knownCommands.clear();
      for (const c of commands) this.knownCommands.add(c.name);
      this.emitEvent({ kind: 'commands_available', commands });
    } catch {
      // Still emit an empty snapshot so SessionManager's local-command
      // transform advertises the PocketAgent-handled built-in commands even if
      // `GET /command` fails transiently.
      if (this.isAlive()) {
        this.emitEvent({ kind: 'commands_available', commands: [] });
      }
    }
  }

  private handleRaw(raw: unknown): void {
    this._lastActivityAt = Date.now();

    // Cache the assistant's running cost/tokens:
    // - v1: message.updated for assistant
    // - v2: session.usage.updated or session.step.ended
    if (isRecord(raw)) {
      if (raw.type === 'message.updated') {
        const properties = isRecord(raw.properties) ? raw.properties : {};
        const info = isRecord(properties.info) ? properties.info : null;
        if (info && info.role === 'assistant') {
          if (typeof info.providerID === 'string' && typeof info.modelID === 'string') {
            this._currentModel = `${info.providerID}/${info.modelID}`;
          }
          const tokens = isRecord(info.tokens) ? info.tokens : {};
          this._lastUsage = {
            cost: typeof info.cost === 'number' ? info.cost : null,
            input: typeof tokens.input === 'number' ? tokens.input : null,
            output: typeof tokens.output === 'number' ? tokens.output : null,
          };
        }
      } else if (raw.type === 'session.model.selected') {
        const data = isRecord(raw.data) ? raw.data : {};
        const model = isRecord(data.model) ? data.model : null;
        if (model && typeof model.providerID === 'string' && typeof model.id === 'string') {
          this._currentModel = `${model.providerID}/${model.id}`;
        }
      } else if (raw.type === 'session.usage.updated' || raw.type === 'session.step.ended') {
        const data = isRecord(raw.data) ? raw.data : {};
        const tokens = isRecord(data.tokens) ? data.tokens : {};
        this._lastUsage = {
          cost: typeof data.cost === 'number' ? data.cost : null,
          input: typeof tokens.input === 'number' ? tokens.input : null,
          output: typeof tokens.output === 'number' ? tokens.output : null,
        };
      }
    }

    for (const event of normalizeOpencodeEventSafe(raw)) {
      if (event.kind === 'permission_request') {
        this.handlePermissionRequest(event);
        continue;
      }
      if (event.kind === 'turn_complete') {
        if (this.pending.size > 0) {
          this.pending.clear();
          this.spec.holder?.onPendingPermissionsChanged?.([]);
          this.emit('permission', []);
        }
        this.setBusy(false);
        this.emitEvent(this._lastUsage ? { ...event, ...usageFields(this._lastUsage) } : event);
        this._lastUsage = null;
        continue;
      }
      if (isRecord(raw) && (raw.type === 'session.error' || raw.type === 'session.execution.failed')) {
        if (this.pending.size > 0) {
          this.pending.clear();
          this.spec.holder?.onPendingPermissionsChanged?.([]);
          this.emit('permission', []);
        }
        this.setBusy(false);
      }
      this.emitEvent(event);
    }
  }

  private handlePermissionRequest(event: PermissionRequestEvent): void {
    if (this.spec.skipPermissions || this._globalBypass) {
      // The bypass is realized here, not by any opencode-side flag: there is
      // no spawn-time "skip permissions" switch for `serve` mode (that only
      // exists on `opencode run`'s `--auto`), so PocketAgent auto-replies
      // itself instead of ever surfacing the request.
      void this.replyPermissionHttp(event.id, 'always');
      return;
    }
    this.pending.set(event.id, event);
    this.spec.holder?.onPendingPermissionsChanged?.(this.pendingPermissions());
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
    if (!this.isAlive() || !this._opencodeSessionId) return false;
    this._lastActivityAt = Date.now();

    // PA-235: Defense-in-depth guard so built-in opencode commands like `/undo`
    // NEVER reach the model as chat text even when `OpencodeSession.prompt()`
    // is called directly (outside `ws/index.ts`'s `ServerLocalCommandRegistry`
    // intercept). Custom commands advertised by `GET /command` (including
    // `/review`, or `/init` when registered by the server) still route through
    // `POST /session/:id/command` below.
    const parsed = parseSlashCommandInvocation(text);
    if (parsed && !this.knownCommands.has(parsed.name)) {
      const guarded = this.dispatchDirectBuiltinCommand(parsed.name, parsed.args);
      if (guarded) return true;
    }

    this.setBusy(true);
    this.emitEvent({ kind: 'user_prompt', id: crypto.randomBytes(6).toString('hex'), text });

    // A leading `/name` routes to the dedicated command endpoint when `name` is
    // one this session fetched from `GET /command` (`/api/command` on v2) —
    // anything else is sent as chat text.
    const command = matchKnownCommand(text, this.knownCommands);
    let endpoint: string;
    let body: unknown;
    let query: Record<string, string> | undefined;

    if (this.server.isV2) {
      endpoint = command
        ? `/api/session/${this._opencodeSessionId}/command`
        : `/api/session/${this._opencodeSessionId}/prompt`;
      body = command
        ? { name: command.name, text: command.args }
        : { text };
    } else {
      endpoint = command
        ? `/session/${this._opencodeSessionId}/command`
        : `/session/${this._opencodeSessionId}/prompt_async`;
      body = command
        ? { command: command.name, arguments: command.args }
        : { parts: [{ type: 'text', text }] };
      query = { directory: this.spec.cwd };
    }

    void this.server
      .request(endpoint, {
        method: 'POST',
        query,
        body,
      })
      .catch((err) => {
        this.setBusy(false);
        this.emitEvent({
          kind: 'notice',
          level: 'error',
          text: `Failed to send the prompt: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this._opencodeSessionId) return;
    try {
      if (this.server.isV2) {
        await this.server.request(`/api/session/${this._opencodeSessionId}/interrupt`, {
          method: 'POST',
        });
      } else {
        await this.server.request(`/session/${this._opencodeSessionId}/abort`, {
          method: 'POST',
          query: { directory: this.spec.cwd },
        });
      }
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
   * Switch this session's model, effective on the next prompt — opencode's
   * own `v2.session.switchModel` doc string: "Switch the model used by
   * subsequent provider turns." Confirmed live (v1.18.18) that this
   * `/api/*`-surface call succeeds against a session id minted by the legacy
   * `POST /session` this class actually creates sessions through — see
   * `fetchInitialModels`'s doc comment for why the two surfaces are mixed
   * just for this feature. `model` is the composite `providerID/id` value
   * `normalizeOpencodeModels` produces; split back apart here since
   * `ModelRef` (the request body's shape) wants them separate.
   */
  async setModel(model: string): Promise<void> {
    if (!this.isAlive() || !this._opencodeSessionId) return;
    const slash = model.indexOf('/');
    if (slash < 0) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to switch model: expected "providerID/id", got "${model}".`,
      });
      return;
    }
    try {
      await this.server.request(`/api/session/${this._opencodeSessionId}/model`, {
        method: 'POST',
        body: { model: { providerID: model.slice(0, slash), id: model.slice(slash + 1) } },
      });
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

  // ---- PA-235 Built-in OpenCode server routes ----------------------------------

  private resolveModelRef(): { providerID: string; modelID: string } | null {
    const candidate = this._currentModel ?? this._availableModels[0]?.value ?? null;
    if (!candidate) return null;
    const slash = candidate.indexOf('/');
    if (slash <= 0 || slash >= candidate.length - 1) return null;
    return {
      providerID: candidate.slice(0, slash),
      modelID: candidate.slice(slash + 1),
    };
  }

  private async fetchMessageSummaries(): Promise<OpencodeMessageSummary[]> {
    if (!this._opencodeSessionId) return [];
    const endpoint = this.server.isV2
      ? `/api/session/${this._opencodeSessionId}/message`
      : `/session/${this._opencodeSessionId}/message`;
    const query = this.server.isV2 ? { order: 'asc' } : { directory: this.spec.cwd };
    const raw = await this.server.request<unknown>(endpoint, { method: 'GET', query });
    const list = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.data)
        ? raw.data
        : [];
    const summaries: OpencodeMessageSummary[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      // v1: `{ info: { id, role }, parts }`
      if (isRecord(item.info) && typeof item.info.id === 'string') {
        const role =
          item.info.role === 'user'
            ? 'user'
            : item.info.role === 'assistant'
              ? 'assistant'
              : 'other';
        summaries.push({ id: item.info.id, role });
        continue;
      }
      // v2: `{ id, type: 'user' | 'assistant' | 'idle' | ... }`
      if (typeof item.id === 'string') {
        const role =
          item.type === 'user' ? 'user' : item.type === 'assistant' ? 'assistant' : 'other';
        summaries.push({ id: item.id, role });
      }
    }
    return summaries;
  }

  private async fetchCurrentRevertMessageId(): Promise<{ known: boolean; messageID: string | null }> {
    if (!this._opencodeSessionId) return { known: false, messageID: null };
    try {
      const endpoint = this.server.isV2
        ? `/api/session/${this._opencodeSessionId}`
        : `/session/${this._opencodeSessionId}`;
      const query = this.server.isV2 ? undefined : { directory: this.spec.cwd };
      const raw = await this.server.request<unknown>(endpoint, { method: 'GET', query });
      if (!isRecord(raw)) return { known: false, messageID: null };
      const data = isRecord(raw.data) ? raw.data : raw;
      const revert = isRecord(data.revert) ? data.revert : null;
      const messageID = revert && typeof revert.messageID === 'string' ? revert.messageID : null;
      return { known: true, messageID };
    } catch {
      return { known: false, messageID: null };
    }
  }

  /**
   * `/init` — analyze the repository and create/update `AGENTS.md`.
   * - v1: `POST /session/:id/init?directory=<cwd>`
   * - v2: `POST /api/session/:id/command` with `{ name: 'init', text }`
   *   (verified live on opencode v2.4.4; v2 has no `/api/session/:id/init`).
   */
  async initProject(args = ''): Promise<OpencodeInitResult> {
    if (!this.isAlive() || !this._opencodeSessionId) {
      return { ok: false, error: 'Session is not running.' };
    }
    this._lastActivityAt = Date.now();
    this.setBusy(true);
    try {
      if (this.server.isV2) {
        await this.server.request(`/api/session/${this._opencodeSessionId}/command`, {
          method: 'POST',
          body: { name: 'init', text: args.trim() },
        });
        return { ok: true, route: 'POST /api/session/:id/command' };
      }
      const modelRef = this.resolveModelRef();
      await this.server.request(`/session/${this._opencodeSessionId}/init`, {
        method: 'POST',
        query: { directory: this.spec.cwd },
        body: modelRef ? { providerID: modelRef.providerID, modelID: modelRef.modelID } : {},
      });
      return { ok: true, route: 'POST /session/:id/init' };
    } catch (err) {
      this.setBusy(false);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `/compact` — summarize/compact the current session history.
   * - v1: `POST /session/:id/summarize?directory=<cwd>`
   * - v2: `POST /api/session/:id/compact` (verified live on opencode v2.4.4).
   */
  async compactSession(): Promise<OpencodeCompactResult> {
    if (!this.isAlive() || !this._opencodeSessionId) {
      return { ok: false, error: 'Session is not running.' };
    }
    this._lastActivityAt = Date.now();
    try {
      if (this.server.isV2) {
        const res = await this.server.request<unknown>(
          `/api/session/${this._opencodeSessionId}/compact`,
          { method: 'POST', body: {} },
        );
        const data = isRecord(res) && isRecord(res.data) ? res.data : null;
        const compactionId = data && typeof data.id === 'string' ? data.id : undefined;
        return {
          ok: true,
          route: 'POST /api/session/:id/compact',
          ...(compactionId ? { compactionId } : {}),
        };
      }
      const modelRef = this.resolveModelRef();
      await this.server.request(`/session/${this._opencodeSessionId}/summarize`, {
        method: 'POST',
        query: { directory: this.spec.cwd },
        body: modelRef ? { providerID: modelRef.providerID, modelID: modelRef.modelID } : {},
      });
      return { ok: true, route: 'POST /session/:id/summarize' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `/undo` — revert the last user message (or step back one earlier if a
   * revert is already staged) and roll back its file changes.
   * - v1: `POST /session/:id/revert?directory=<cwd>` with `{ messageID }`
   * - v2: `POST /api/session/:id/revert/stage` with `{ messageID }`
   *   (verified live on opencode v2.4.4).
   */
  async undoLastMessage(): Promise<OpencodeUndoResult> {
    if (!this.isAlive() || !this._opencodeSessionId) {
      return { ok: false, error: 'Session is not running.' };
    }
    this._lastActivityAt = Date.now();
    try {
      const [revertState, messages] = await Promise.all([
        this.fetchCurrentRevertMessageId(),
        this.fetchMessageSummaries(),
      ]);
      const userMessages = messages.filter((m) => m.role === 'user');
      const candidates =
        userMessages.length > 0 ? userMessages : messages.filter((m) => m.role !== 'other');
      if (candidates.length === 0) {
        return { ok: false, error: 'Nothing to undo in this session yet.' };
      }

      let target: OpencodeMessageSummary | undefined;
      if (revertState.messageID) {
        const currentIdx = candidates.findIndex((m) => m.id === revertState.messageID);
        if (currentIdx === 0) {
          return { ok: false, error: 'Already reverted to the earliest message in this session.' };
        }
        target = currentIdx > 0 ? candidates[currentIdx - 1] : candidates[candidates.length - 1];
      } else {
        target = candidates[candidates.length - 1];
      }
      if (!target) {
        return { ok: false, error: 'Nothing to undo in this session yet.' };
      }

      if (this.server.isV2) {
        const res = await this.server.request<unknown>(
          `/api/session/${this._opencodeSessionId}/revert/stage`,
          { method: 'POST', body: { messageID: target.id } },
        );
        const data = isRecord(res) && isRecord(res.data) ? res.data : null;
        const revertedFiles = data && Array.isArray(data.files) ? data.files.length : 0;
        return {
          ok: true,
          messageID: target.id,
          revertedFiles,
          route: 'POST /api/session/:id/revert/stage',
        };
      }

      await this.server.request(`/session/${this._opencodeSessionId}/revert`, {
        method: 'POST',
        query: { directory: this.spec.cwd },
        body: { messageID: target.id },
      });
      return {
        ok: true,
        messageID: target.id,
        revertedFiles: 0,
        route: 'POST /session/:id/revert',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `/redo` — restore reverted messages and file changes.
   * - v1: `POST /session/:id/unrevert?directory=<cwd>`
   * - v2: steps forward one user message via `POST /api/session/:id/revert/stage`
   *   when multiple turns were undone, or clears the staged revert via
   *   `DELETE /api/session/:id/revert` (verified live on opencode v2.4.4).
   */
  async redoLastMessage(): Promise<OpencodeRedoResult> {
    if (!this.isAlive() || !this._opencodeSessionId) {
      return { ok: false, error: 'Session is not running.' };
    }
    this._lastActivityAt = Date.now();
    try {
      if (this.server.isV2) {
        const revertState = await this.fetchCurrentRevertMessageId();
        if (revertState.known && !revertState.messageID) {
          return { ok: false, error: 'Nothing to redo — no revert is currently staged.' };
        }
        if (revertState.messageID) {
          const messages = await this.fetchMessageSummaries().catch(() => []);
          const userMessages = messages.filter((m) => m.role === 'user');
          const idx = userMessages.findIndex((m) => m.id === revertState.messageID);
          if (idx >= 0 && idx + 1 < userMessages.length) {
            const nextMsg = userMessages[idx + 1]!;
            await this.server.request(`/api/session/${this._opencodeSessionId}/revert/stage`, {
              method: 'POST',
              body: { messageID: nextMsg.id },
            });
            return {
              ok: true,
              clearedAll: false,
              messageID: nextMsg.id,
              route: 'POST /api/session/:id/revert/stage',
            };
          }
        }
        await this.server.request(`/api/session/${this._opencodeSessionId}/revert`, {
          method: 'DELETE',
        });
        return { ok: true, clearedAll: true, route: 'DELETE /api/session/:id/revert' };
      }

      await this.server.request(`/session/${this._opencodeSessionId}/unrevert`, {
        method: 'POST',
        query: { directory: this.spec.cwd },
      });
      return { ok: true, clearedAll: true, route: 'POST /session/:id/unrevert' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `/share` — publish this session and return its public share URL.
   * - v1: `POST /session/:id/share?directory=<cwd>`
   * - v2: no share route exists in v2's OpenAPI spec (verified on v2.0.29 and
   *   v2.4.4); returns `unsupported: true` instead of hitting a 404.
   */
  async shareSession(): Promise<OpencodeShareResult> {
    if (!this.isAlive() || !this._opencodeSessionId) {
      return { ok: false, error: 'Session is not running.' };
    }
    if (this.server.isV2) {
      return {
        ok: false,
        unsupported: true,
        error:
          'OpenCode v2 does not expose a session-sharing HTTP route (`/session/:id/share` is v1-only).',
      };
    }
    this._lastActivityAt = Date.now();
    try {
      const res = await this.server.request<unknown>(
        `/session/${this._opencodeSessionId}/share`,
        { method: 'POST', query: { directory: this.spec.cwd } },
      );
      const data = isRecord(res) && isRecord(res.data) ? res.data : isRecord(res) ? res : null;
      const shareObj = data && isRecord(data.share) ? data.share : null;
      const url =
        (shareObj && typeof shareObj.url === 'string' ? shareObj.url : null) ??
        (data && typeof data.url === 'string' ? data.url : null);
      return { ok: true, url, route: 'POST /session/:id/share' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Defense-in-depth fallback for direct `OpencodeSession.prompt()` callers
   * (bypassing `ws/index.ts`'s `ServerLocalCommandRegistry` intercept).
   * Ensures built-in commands like `/undo` never reach the model as chat text.
   */
  private dispatchDirectBuiltinCommand(name: string, args: string): boolean {
    const emitOutput = (text: string): void => {
      this.emitEvent({
        kind: 'command_output',
        id: `oc_cmd_${crypto.randomBytes(6).toString('hex')}`,
        text,
      });
    };
    switch (name) {
      case 'init':
        void this.initProject(args).then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/init failed: ${res.error}` });
          } else {
            emitOutput('Started repository initialization (`AGENTS.md`).');
          }
        });
        return true;
      case 'compact':
      case 'summarize':
        void this.compactSession().then((res) => {
          if (!res.ok) {
            this.emitEvent({ kind: 'notice', level: 'error', text: `/compact failed: ${res.error}` });
          } else {
            emitOutput('Requested session history compaction.');
          }
        });
        return true;
      case 'undo':
        void this.undoLastMessage().then((res) => {
          if (!res.ok) {
            emitOutput(res.error);
          } else {
            const fileNote =
              res.revertedFiles > 0
                ? ` (${res.revertedFiles} file${res.revertedFiles === 1 ? '' : 's'} reverted)`
                : '';
            emitOutput(`Reverted session to message \`${res.messageID}\`${fileNote}. Run \`/redo\` to restore.`);
          }
        });
        return true;
      case 'redo':
        void this.redoLastMessage().then((res) => {
          if (!res.ok) {
            emitOutput(res.error);
          } else if (res.clearedAll) {
            emitOutput('Restored reverted messages and file changes.');
          } else {
            emitOutput(`Moved revert boundary forward to message \`${res.messageID}\`.`);
          }
        });
        return true;
      case 'share':
        void this.shareSession().then((res) => {
          if (!res.ok) {
            emitOutput(res.error);
          } else {
            emitOutput(
              res.url
                ? `Published session to ${res.url}\nNote: anyone with this link can view the shared transcript.`
                : 'Published session via OpenCode share.\nNote: anyone with the share link can view the shared transcript.',
            );
          }
        });
        return true;
      case 'models':
      case 'model':
        emitOutput('Use PocketAgent’s model picker in the composer (or WS `set_model`) to switch models.');
        return true;
      case 'sessions':
      case 'resume':
      case 'continue':
        emitOutput('Use PocketAgent’s session picker in the web UI to resume a saved opencode session.');
        return true;
      case 'help':
        emitOutput('Run `/help` via PocketAgent’s local command channel to view the merged slash-command list.');
        return true;
      default:
        return false;
    }
  }

  /** See `StructuredSession.applyGlobalSkipPermissions` — same override, same reasoning. */
  async applyGlobalSkipPermissions(enabled: boolean): Promise<void> {
    this._globalBypass = enabled;
    if (!enabled) return;
    for (const id of [...this.pending.keys()]) this.resolvePermission(id, 'allow_session');
  }

  // ---- Approvals -----------------------------------------------------------------

  pendingPermissions(): PermissionRequestEvent[] {
    return [...this.pending.values()];
  }

  /**
   * Answer a pending approval.
   *
   * Stays synchronous, like every other `resolvePermission` in this codebase
   * (the WebSocket layer calls it without awaiting) even though replying
   * actually means an HTTP round trip: the pending-map check that decides
   * "found vs already resolved" is synchronous and in-memory, and the reply
   * itself fires as a tracked side effect — a failure there surfaces as a
   * notice rather than an exception nobody is awaiting for.
   */
  resolvePermission(id: string, decision: PermissionDecision, message?: string): boolean {
    const event = this.pending.get(id);
    if (!event) return false;
    this.pending.delete(id);
    this.spec.holder?.onPendingPermissionsChanged?.(this.pendingPermissions());
    this._lastActivityAt = Date.now();

    const reply = decision === 'deny' ? 'reject' : decision === 'allow_session' ? 'always' : 'once';
    void this.replyPermissionHttp(id, reply, message);

    this.emitEvent({
      kind: 'permission_resolved',
      id,
      decision,
      message: message?.trim() || null,
    });
    this.emit('permission', this.pendingPermissions());
    return true;
  }

  private async replyPermissionHttp(
    id: string,
    reply: 'once' | 'always' | 'reject',
    message?: string,
  ): Promise<void> {
    try {
      if (this.server.isV2) {
        await this.server.request(`/api/session/${this._opencodeSessionId}/permission/${id}/reply`, {
          method: 'POST',
          body: { decision: reply, ...(message?.trim() ? { message: message.trim() } : {}) },
        });
      } else {
        await this.server.request(`/permission/${id}/reply`, {
          method: 'POST',
          query: { directory: this.spec.cwd },
          body: { reply, ...(message?.trim() ? { message: message.trim() } : {}) },
        });
      }
    } catch (err) {
      this.emitEvent({
        kind: 'notice',
        level: 'warn',
        text: `Failed to reply to a permission request: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // ---- Teardown --------------------------------------------------------------------

  /**
   * Stops this chat's own view of things and asks opencode to abort any
   * in-flight turn. Deliberately does not delete the opencode-side session —
   * same reasoning as `StructuredSession`: the process/wrapper ends, but the
   * conversation is opencode's to keep, resumable later via `agentSessionId`.
   */
  terminate(_graceMs?: number): void {
    if (!this.isAlive()) return;
    this.pending.clear();
    this.emit('permission', []);
    this._endedAt = Date.now();
    this.setStatus('killed');

    if (this._opencodeSessionId) {
      this.server.unregister(this._opencodeSessionId);
      const abortPath = this.server.isV2
        ? `/api/session/${this._opencodeSessionId}/interrupt`
        : `/session/${this._opencodeSessionId}/abort`;
      const query = this.server.isV2 ? undefined : { directory: this.spec.cwd };
      void this.server
        .request(abortPath, {
          method: 'POST',
          query,
        })
        .catch(() => undefined);
    }
  }

  detachProcess(): void {
    if (this.server.isHeld) {
      if (this._opencodeSessionId) this.server.unregister(this._opencodeSessionId);
      return;
    }
    this.terminate();
  }

  dispose(): void {
    if (this._opencodeSessionId) this.server.unregister(this._opencodeSessionId);
    this.pending.clear();
    this.removeAllListeners();
  }

  /** No-op: idle hints are a terminal-only heuristic. */
  pollIdleHint(): void {}

  /** Called by `SessionManager` when the shared `opencode serve` process dies mid-session. */
  markServerCrashed(): void {
    if (!this.isAlive()) return;
    this.pending.clear();
    this.emit('permission', []);
    this.setBusy(false);
    this._startError = 'The opencode server process exited unexpectedly.';
    this._endedAt = Date.now();
    this.setStatus('error');
    this.emitEvent({ kind: 'notice', level: 'error', text: this._startError });
    this.emit('exit', null, null);
  }
}

function usageFields(usage: { cost: number | null; input: number | null; output: number | null }): {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
} {
  return { costUsd: usage.cost, inputTokens: usage.input, outputTokens: usage.output };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses a leading `/name [args]` and checks `name` against the session's own
 * fetched command list. Returns null for anything else, including a `/name`
 * that *looks* like a command but was never actually reported by `GET
 * /command` — better to send it as plain chat text (which is exactly what
 * happens today, with no picker at all) than guess at a command that does
 * not exist and get a 404 back.
 *
 * Unverified against a live turn: this environment could not reach a working
 * model provider (see `summarizeOpencodeTool`'s doc comment for the same
 * caveat), so `POST /session/{id}/command` is confirmed correct against the
 * real, installed server's own OpenAPI schema, but not against an actual
 * assistant response.
 */
export function matchKnownCommand(
  text: string,
  known: ReadonlySet<string>,
): { name: string; args: string } | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const name = match[1];
  if (!name || !known.has(name)) return null;
  return { name, args: match[2] ?? '' };
}

/** Never let one malformed opencode payload kill this session's event handling. */
function normalizeOpencodeEventSafe(message: unknown): AgentEvent[] {
  try {
    return normalizeOpencodeEvent(message);
  } catch {
    return [];
  }
}
