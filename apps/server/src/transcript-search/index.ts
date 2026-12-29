import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  clampTitle,
  usesClaudeTranscripts,
  type AgentEvent,
  type TranscriptSearchExecutionMode,
  type TranscriptSearchHit,
  type TranscriptSearchIndexMode,
  type TranscriptSearchMatchType,
  type TranscriptSearchReindexMode,
  type TranscriptSearchRequest,
  type TranscriptSearchResponse,
  type TranscriptSearchStatus,
  type TranscriptSourceKind,
} from '@pocketagent/protocol';
import {
  type Db,
  type SessionRow,
  type TranscriptBackfillStatus,
  type TranscriptSourceRow,
} from '../db/index.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { ConversationStore } from '../conversations/index.js';
import type { AgyTranscriptStore } from '../conversations/agy.js';
import type { CodexTranscriptStore } from '../conversations/codex.js';
import type { PiTranscriptStore } from '../conversations/pi.js';
import { escapeSqlLikePrefix } from '../doc-workspaces/index.js';
import { canonicalPathKey } from '../path-identity.js';
import type { PlannerChatService } from '../planner/chats.js';
import {
  createEmbeddingClient,
  resolveEmbeddingTarget,
  type EmbeddingClient,
} from '../planner/embeddings.js';
import { cosineSimilarity, normalizeBm25 } from '../planner/memory.js';
import {
  encodeEmbedding,
  readPlannerChat,
  readPlannerChats,
  readTranscriptSearchEmbeddingMaxAgeDays,
  readTranscriptSearchIndexMode,
} from '../planner/store.js';
export {
  readTranscriptSearchEmbeddingMaxAgeDays,
  readTranscriptSearchIndexMode,
  writeTranscriptSearchEmbeddingMaxAgeDays,
  writeTranscriptSearchIndexMode,
} from '../planner/store.js';
import { readTranscriptEvents } from '../planner/transcript.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import type { SessionManager, StructuredLikeSession } from '../sessions/manager.js';
import { isContained, WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import {
  buildHighlightedSnippet,
  buildTranscriptFtsQuery,
  chunkTranscriptEvents,
  type TranscriptChunkDraft,
} from './chunker.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BOOT_SWEEP_DELAY_MS = 1_500;
const DEFAULT_PERIODIC_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_BACKFILL_THROTTLE_MS = 250;
const DEFAULT_BACKFILL_BATCH_LIMIT = 25;
const DEFAULT_BACKFILL_CONTINUATION_DELAY_MS = 2_000;
const MAX_BACKFILL_ERROR_CHARS = 240;
const DEFAULT_EMBEDDING_BATCH_SIZE = 8;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 45_000;
const DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS = 5_000;
const DEFAULT_EMBEDDING_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_500];
const DEFAULT_REINDEX_EMBEDDING_WAIT_MS = 2_000;
const MIN_SEMANTIC_COSINE = 0.15;

function isRetryableEmbeddingError(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  if (typeof status === 'number') {
    return status === 408 || status === 429 || status >= 500;
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function embeddingCutoffMs(maxAgeDays: number | null, nowMs: number): number | null {
  if (maxAgeDays === null || !Number.isInteger(maxAgeDays) || maxAgeDays < 1) return null;
  return Math.max(0, nowMs - maxAgeDays * DAY_MS);
}

function formatChunkEmbeddingInput(content: string, toolSummary: string): string {
  if (!toolSummary || content.startsWith('Tools: ')) return content;
  return `${content}\nTools: ${toolSummary}`;
}

/**
 * Deterministic primary key for `transcript_sources`: `<kind>:<agent>:<stableId>`.
 *
 * Custom Claude providers share Claude Code's on-disk transcript files and can
 * resume across providers, so all Claude-family agents canonicalize to
 * `coding:claude:<conversationId>` to guarantee multi-resume deduplication.
 */
export function transcriptSourceKey(
  kind: TranscriptSourceKind,
  agent: string,
  stableId: string,
): string {
  if (kind === 'planner') {
    return `planner:planner:${stableId}`;
  }
  const canonicalAgent = usesClaudeTranscripts(agent) ? 'claude' : agent;
  return `coding:${canonicalAgent}:${stableId}`;
}

export interface TranscriptSearchLogger {
  info?: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error?: (obj: object, msg?: string) => void;
}

export interface TranscriptSearchServiceOptions {
  db: Db;
  workspaces: WorkspaceRegistry;
  agents: AgentRegistry;
  sessions: SessionManager;
  conversations: ConversationStore;
  agyTranscripts: AgyTranscriptStore;
  codexTranscripts: CodexTranscriptStore;
  piTranscripts: PiTranscriptStore;
  plannerWorkspaces: PlannerWorkspaceRegistry;
  plannerChats: PlannerChatService;
  settingsEncKey?: Buffer;
  logger?: TranscriptSearchLogger;
  /** Enable boot sweep + periodic backstop sweep + background backfill timers (default true). */
  enableBackgroundWorkers?: boolean;
  /** Delay before initial boot sweep so startup is never blocked (default 1500 ms). */
  bootSweepDelayMs?: number;
  /** Periodic backstop sweep interval (default 60 s). */
  periodicSweepIntervalMs?: number;
  /** Throttle pause between consecutive Codex/Opencode backfill RPCs (default 250 ms). */
  backfillThrottleMs?: number;
  /** Maximum Codex/Opencode backfill items processed per bounded pass (default 25). */
  maxBackfillPerPass?: number;
  /** Injectable test seam for checking whether `codex` / `opencode` binary resolves on host. */
  isAgentBinaryAvailable?: (agent: 'codex' | 'opencode') => boolean;
  /** Injectable test seam overriding `sessions.codexHistory`. */
  codexHistory?: (threadId: string) => Promise<AgentEvent[]>;
  /** Injectable test seam overriding `sessions.opencodeHistory`. */
  opencodeHistory?: (sessionId: string) => Promise<AgentEvent[]>;
  /** Injectable custom fetch implementation for embedding requests (used in tests). */
  llmFetch?: typeof fetch;
  /** Number of unembedded chunks sent per batch request (default 8). */
  embeddingBatchSize?: number;
  /** Per-batch embedding timeout in milliseconds (default 45_000). */
  embeddingTimeoutMs?: number;
  /** Query-time embedding timeout in milliseconds before degrading to keyword-only (default 5_000). */
  queryEmbeddingTimeoutMs?: number;
  /** Retry backoff delays (ms) for transient batch embedding failures. */
  embeddingRetryDelaysMs?: readonly number[];
  /** Max bounded wait (ms) for background embeddings to settle inside `reindex()` (default 2_000). */
  reindexEmbeddingWaitMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

interface UpsertSourceInput {
  sourceKey: string;
  kind: TranscriptSourceKind;
  agent: string;
  stableId: string;
  sessionId: string | null;
  conversationId: string | null;
  plannerChatId: string | null;
  plannerWorkspaceId: string | null;
  cwd: string | null;
  title: string;
  gitBranch: string | null;
  sourcePath: string | null;
  sourceMtimeMs: number | null;
  sourceSize: number | null;
  turnCount: number;
  lastTurnAt: number | null;
  updatedAt: number;
  backfillStatus: TranscriptBackfillStatus;
  backfillError: string | null;
  chunks: readonly TranscriptChunkDraft[];
  forceRewriteChunks?: boolean;
}

interface SearchMetadataRow {
  chunk_id: number;
  source_key: string;
  ordinal: number;
  turn_index: number;
  event_id: string | null;
  title_snapshot: string;
  tool_summary: string;
  turn_at: number | null;
  kind: TranscriptSourceKind;
  agent: string;
  session_id: string | null;
  conversation_id: string | null;
  planner_chat_id: string | null;
  planner_workspace_id: string | null;
  cwd: string | null;
  title: string;
  git_branch: string | null;
  last_turn_at: number | null;
  source_updated_at: number;
}

interface RawSearchRow extends SearchMetadataRow {
  content: string;
  rank: number;
}

interface RawVectorRow extends SearchMetadataRow {
  embedding: Buffer;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Unknown error';
  return cleaned.length > MAX_BACKFILL_ERROR_CHARS
    ? `${cleaned.slice(0, MAX_BACKFILL_ERROR_CHARS - 1).trimEnd()}…`
    : cleaned;
}

function firstPromptTitle(events: readonly AgentEvent[]): string | null {
  for (const ev of events) {
    if (ev.kind === 'user_prompt') {
      const firstLine = ev.text
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith('<<<') && !l.startsWith('Text inside <<<'));
      if (firstLine) return clampTitle(firstLine);
    }
  }
  return null;
}

function computeSourceContentSha256(title: string, chunks: readonly TranscriptChunkDraft[]): string {
  const hash = crypto.createHash('sha256');
  hash.update('v1\0').update(title).update('\0');
  for (const chunk of chunks) {
    hash
      .update(String(chunk.ordinal))
      .update(':')
      .update(String(chunk.turnIndex))
      .update(':')
      .update(chunk.eventId ?? '')
      .update(':')
      .update(chunk.chunkSha256)
      .update('\n');
  }
  return hash.digest('hex');
}

function defaultAgentDisplayName(agent: string): string {
  switch (agent) {
    case 'planner':
      return 'Pocket Agent';
    case 'claude':
      return 'Claude Code';
    case 'agy':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'pi':
      return 'Pi';
    default:
      return agent.charAt(0).toUpperCase() + agent.slice(1);
  }
}

/**
 * PA-321 (Epic PA-320): Derived SQLite FTS5 indexing & search service across
 * all 6 structured transcript sources (`claude`, `agy`, `pi`, `codex`,
 * `opencode`, and Pocket Agents `planner`).
 *
 * Core invariants enforced:
 * - PTY and shell sessions (`transport !== 'structured'`, `agent === 'shell'`,
 *   or adopted tmux panes) are strictly never indexed.
 * - Workspace containment (`WorkspaceRegistry.resolveWorkspacePath`) is checked
 *   on every coding transcript at index time AND re-checked at query time.
 * - `hidden_chats` are excluded by default unless `includeHidden: true`.
 * - Raw query text, snippets, and transcript content are never written to logs.
 */
export class TranscriptSearchService {
  private readonly db: Db;
  private readonly workspaces: WorkspaceRegistry;
  private readonly agents: AgentRegistry;
  private readonly sessions: SessionManager;
  private readonly conversations: ConversationStore;
  private readonly agyTranscripts: AgyTranscriptStore;
  private readonly codexTranscripts: CodexTranscriptStore;
  private readonly piTranscripts: PiTranscriptStore;
  private readonly plannerWorkspaces: PlannerWorkspaceRegistry;
  private readonly plannerChats: PlannerChatService;
  private readonly settingsEncKey: Buffer | undefined;
  private readonly logger: TranscriptSearchLogger | undefined;
  private readonly enableBackgroundWorkers: boolean;
  private readonly bootSweepDelayMs: number;
  private readonly periodicSweepIntervalMs: number;
  private readonly backfillThrottleMs: number;
  private readonly maxBackfillPerPass: number;
  private readonly isAgentBinaryAvailableFn: (agent: 'codex' | 'opencode') => boolean;
  private readonly codexHistoryFn: (threadId: string) => Promise<AgentEvent[]>;
  private readonly opencodeHistoryFn: (sessionId: string) => Promise<AgentEvent[]>;
  private readonly llmFetch: typeof fetch | undefined;
  private readonly embeddingBatchSize: number;
  private readonly embeddingTimeoutMs: number;
  private readonly queryEmbeddingTimeoutMs: number;
  private readonly embeddingRetryDelaysMs: readonly number[];
  private readonly reindexEmbeddingWaitMs: number;
  private readonly nowFn: () => number;

  private readonly unsubscribers: Array<() => void> = [];
  private readonly pendingLiveTasks = new Map<string, Promise<void>>();
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private backfillTimer: ReturnType<typeof setTimeout> | null = null;
  private syncPromise: Promise<void> | null = null;
  private backfillPromise: Promise<void> | null = null;
  private embeddingPromise: Promise<void> | null = null;
  private embeddingPromiseGen = 0;
  private embeddingGeneration = 0;
  private embeddingAbortController: AbortController | null = null;
  private scanning = false;
  private backfillRunning = false;
  private embeddingRunning = false;
  private lastScanError: string | null = null;
  private lastBackfillError: string | null = null;
  private lastEmbeddingError: string | null = null;
  private stopped = false;

  constructor(opts: TranscriptSearchServiceOptions) {
    this.db = opts.db;
    this.workspaces = opts.workspaces;
    this.agents = opts.agents;
    this.sessions = opts.sessions;
    this.conversations = opts.conversations;
    this.agyTranscripts = opts.agyTranscripts;
    this.codexTranscripts = opts.codexTranscripts;
    this.piTranscripts = opts.piTranscripts;
    this.plannerWorkspaces = opts.plannerWorkspaces;
    this.plannerChats = opts.plannerChats;
    this.settingsEncKey = opts.settingsEncKey;
    this.logger = opts.logger;
    this.enableBackgroundWorkers = opts.enableBackgroundWorkers ?? true;
    this.bootSweepDelayMs = opts.bootSweepDelayMs ?? DEFAULT_BOOT_SWEEP_DELAY_MS;
    this.periodicSweepIntervalMs =
      opts.periodicSweepIntervalMs ?? DEFAULT_PERIODIC_SWEEP_INTERVAL_MS;
    this.backfillThrottleMs = opts.backfillThrottleMs ?? DEFAULT_BACKFILL_THROTTLE_MS;
    this.maxBackfillPerPass = Math.max(1, opts.maxBackfillPerPass ?? DEFAULT_BACKFILL_BATCH_LIMIT);
    this.isAgentBinaryAvailableFn =
      opts.isAgentBinaryAvailable ??
      ((agent) => Boolean(this.agents.get(agent)?.isAvailable?.()));
    this.codexHistoryFn =
      opts.codexHistory ?? ((threadId) => this.sessions.codexHistory(threadId, { throwOnError: true }));
    this.opencodeHistoryFn =
      opts.opencodeHistory ??
      ((sessionId) => this.sessions.opencodeHistory(sessionId, { throwOnError: true }));
    this.llmFetch = opts.llmFetch;
    this.embeddingBatchSize = Math.max(1, opts.embeddingBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE);
    this.embeddingTimeoutMs = Math.max(1, opts.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS);
    this.queryEmbeddingTimeoutMs = Math.max(
      1,
      opts.queryEmbeddingTimeoutMs ??
        Math.min(this.embeddingTimeoutMs, DEFAULT_QUERY_EMBEDDING_TIMEOUT_MS),
    );
    this.embeddingRetryDelaysMs =
      opts.embeddingRetryDelaysMs ?? (opts.llmFetch ? [] : DEFAULT_EMBEDDING_RETRY_DELAYS_MS);
    this.reindexEmbeddingWaitMs = Math.max(
      0,
      opts.reindexEmbeddingWaitMs ??
        Math.min(this.embeddingTimeoutMs, DEFAULT_REINDEX_EMBEDDING_WAIT_MS),
    );
    this.nowFn = opts.now ?? (() => Date.now());

    this.attachHooks();
  }

  private attachHooks(): void {
    // Coding agents: live turn-end / idle / exit hooks (strictly skipping PTY/shell).
    this.unsubscribers.push(
      this.sessions.onSessionTurnComplete((sessionId) => {
        this.enqueueLiveTask(`session:${sessionId}`, () => this.indexLiveSession(sessionId));
      }),
      this.sessions.onSessionIdle((sessionId) => {
        this.enqueueLiveTask(`session:${sessionId}`, () => this.indexLiveSession(sessionId));
      }),
      this.sessions.onSessionExit((sessionId) => {
        this.enqueueLiveTask(`session:${sessionId}`, () => this.indexLiveSession(sessionId));
      }),
    );

    // Pocket Agents: turn completion, clear, deletion, and rename hooks.
    this.unsubscribers.push(
      this.plannerChats.onChatTurnComplete((chatId) => {
        this.enqueueLiveTask(`planner:${chatId}`, () => this.indexPlannerChat(chatId));
      }),
      this.plannerChats.onChatTitleChanged((chatId) => {
        this.enqueueLiveTask(`planner:${chatId}`, () => this.indexPlannerChat(chatId));
      }),
      this.plannerChats.onChatCleared((chatId) => {
        this.enqueueLiveTask(`planner:${chatId}`, async () => {
          this.deleteSource(transcriptSourceKey('planner', 'planner', chatId));
        });
      }),
      this.plannerChats.onChatDeleted((chatId) => {
        this.enqueueLiveTask(`planner:${chatId}`, async () => {
          this.deleteSource(transcriptSourceKey('planner', 'planner', chatId));
        });
      }),
      this.plannerChats.onChatRestored((chatId) => {
        this.enqueueLiveTask(`planner:${chatId}`, () => this.indexPlannerChat(chatId));
      }),
    );
  }

  private enqueueLiveTask(key: string, fn: () => Promise<void>): void {
    if (this.stopped) return;
    if (this.getIndexMode() === 'off') return;
    const prev = this.pendingLiveTasks.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.stopped || this.getIndexMode() === 'off') return;
        try {
          await fn();
          if (this.enableBackgroundWorkers && !this.stopped && this.getIndexMode() === 'embeddings') {
            void this.scheduleEmbeddingPass();
          }
        } catch (err) {
          this.logger?.warn(
            { taskKey: key, err: sanitizeErrorMessage(err) },
            'transcript search incremental update failed',
          );
        }
      });
    this.pendingLiveTasks.set(key, next);
    void next.finally(() => {
      if (this.pendingLiveTasks.get(key) === next) {
        this.pendingLiveTasks.delete(key);
      }
    });
  }

  /** Waits for all queued live turn-end / clear / delete updates to settle (useful in tests). */
  async flushPendingLiveUpdates(): Promise<void> {
    while (this.pendingLiveTasks.size > 0) {
      await Promise.allSettled([...this.pendingLiveTasks.values()]);
    }
  }

  /**
   * Starts deferred background sweep & Codex/Opencode backfill workers without
   * ever blocking server boot.
   */
  start(): void {
    if (this.stopped || !this.enableBackgroundWorkers) return;
    if (this.bootTimer || this.periodicTimer) return;

    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      if (this.stopped || this.getIndexMode() === 'off') return;
      void this.syncAll()
        .then(() => this.runBackfillPass())
        .then(() => {
          if (!this.stopped && this.getIndexMode() === 'embeddings') {
            return this.scheduleEmbeddingPass();
          }
          return undefined;
        })
        .catch((err) => {
          this.lastScanError = sanitizeErrorMessage(err);
          this.logger?.warn({ err: this.lastScanError }, 'transcript search boot sweep failed');
        });
    }, this.bootSweepDelayMs);
    this.bootTimer.unref?.();

    this.periodicTimer = setInterval(() => {
      if (this.stopped || this.getIndexMode() === 'off') return;
      void this.syncAll()
        .then(() => this.runBackfillPass())
        .then(() => {
          if (!this.stopped && this.getIndexMode() === 'embeddings') {
            return this.scheduleEmbeddingPass();
          }
          return undefined;
        })
        .catch((err) => {
          this.lastScanError = sanitizeErrorMessage(err);
          this.logger?.warn({ err: this.lastScanError }, 'transcript search periodic sweep failed');
        });
    }, this.periodicSweepIntervalMs);
    this.periodicTimer.unref?.();
  }

  /** Stops all background timers, aborts any in-flight embedding pass, and detaches listeners. */
  stop(): void {
    this.stopped = true;
    this.cancelInFlightEmbeddingPass();
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    for (const unsub of this.unsubscribers.splice(0)) {
      unsub();
    }
  }

  getIndexMode(): TranscriptSearchIndexMode {
    return readTranscriptSearchIndexMode(this.db);
  }

  getEmbeddingMaxAgeDays(): number | null {
    return readTranscriptSearchEmbeddingMaxAgeDays(this.db);
  }

  private cancelInFlightEmbeddingPass(): void {
    this.embeddingGeneration++;
    if (this.embeddingAbortController) {
      this.embeddingAbortController.abort();
      this.embeddingAbortController = null;
    }
  }

  /**
   * PA-322: Called when the global `embeddingModelRowId` or embedding provider
   * settings change in Settings (mirroring `DocWorkspaceService.onEmbeddingSettingsChanged()`).
   * Cancels any in-flight pass for the previous model/endpoint and starts a fresh
   * background embedding pass when `transcriptSearchIndexMode === 'embeddings'`.
   */
  onEmbeddingSettingsChanged(): void {
    this.cancelInFlightEmbeddingPass();
    this.lastEmbeddingError = null;
    if (!this.stopped && this.db.open && this.getIndexMode() === 'embeddings') {
      void this.scheduleEmbeddingPass();
    }
  }

  /**
   * PA-322: Called when `transcriptSearchIndexMode` or
   * `transcriptSearchEmbeddingMaxAgeDays` is updated in Settings.
   * - Switching to `'off'` or `'keyword'` immediately cancels any in-flight
   *   embedding pass so zero further requests hit external endpoints.
   * - Switching to `'embeddings'` (or changing the age cap / provider while in
   *   `'embeddings'`) clears degraded errors and schedules background embedding.
   */
  onSearchSettingsChanged(change: {
    prevMode: TranscriptSearchIndexMode;
    nextMode: TranscriptSearchIndexMode;
    maxAgeChanged?: boolean;
    embeddingSettingsChanged?: boolean;
  }): void {
    if (change.nextMode === 'off') {
      this.cancelInFlightEmbeddingPass();
      this.lastEmbeddingError = null;
      return;
    }
    if (change.nextMode === 'keyword') {
      this.cancelInFlightEmbeddingPass();
      this.lastEmbeddingError = null;
      if (change.prevMode === 'off' && this.enableBackgroundWorkers && !this.stopped) {
        void this.syncAll()
          .then(() => this.runBackfillPass())
          .catch(() => undefined);
      }
      return;
    }

    // nextMode === 'embeddings'
    const shouldRestartEmbedding =
      change.prevMode !== 'embeddings' ||
      change.maxAgeChanged === true ||
      change.embeddingSettingsChanged === true;
    if (shouldRestartEmbedding) {
      this.cancelInFlightEmbeddingPass();
      this.lastEmbeddingError = null;
    }
    if (this.stopped || !this.db.open) return;

    if (change.prevMode === 'off' && this.enableBackgroundWorkers) {
      void this.syncAll()
        .then(() => this.runBackfillPass())
        .then(() => this.scheduleEmbeddingPass())
        .catch(() => undefined);
    } else if (shouldRestartEmbedding) {
      void this.scheduleEmbeddingPass();
    }
  }

  /** Called when workspace roots are added or removed so containment stays current immediately. */
  async onWorkspacesChanged(): Promise<void> {
    if (this.stopped) return;
    await this.pruneOutOfWorkspaceSources();
    if (this.getIndexMode() !== 'off') {
      await this.syncAll();
    }
  }

  /**
   * Indexes one live (or recently exited) structured coding session.
   * Strictly ignores PTY / shell / adopted tmux sessions.
   */
  async indexLiveSession(sessionId: string): Promise<void> {
    if (this.stopped || this.getIndexMode() === 'off') return;
    if (!this.db.open) return;

    const live = this.sessions.get(sessionId);
    if (live) {
      // Strictly exclude PTY / shell / adopted sessions (No Persistent Terminal Logs invariant).
      if (live.transport !== 'structured') return;
      if (live.spec.agent === 'shell') return;
      await this.indexStructuredLiveSession(live);
      return;
    }

    // Fallback: session already evicted from `this.live`, inspect DB row if structured.
    const row = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE id = ?
           AND transport = 'structured'
           AND agent != 'shell'
           AND adopt_target_id IS NULL`,
      )
      .get(sessionId) as SessionRow | undefined;
    if (!row || !row.agent_session_id) return;

    if (usesClaudeTranscripts(row.agent)) {
      const file = await this.conversations.transcriptPathFor(row.cwd, row.agent_session_id);
      if (file) await this.indexClaudeFile(file, row);
    } else if (row.agent === 'agy') {
      await this.indexAgyConversation({
        conversationId: row.agent_session_id,
        cwd: row.cwd,
        sessionId: row.id,
        fallbackTitle: row.title,
        updatedAt: row.last_activity_at ?? row.ended_at ?? row.created_at,
      });
    } else if (row.agent === 'pi') {
      const file = await this.piTranscripts.transcriptPathFor(row.agent_session_id, row.cwd);
      if (file) await this.indexPiFile(file, row);
    }
  }

  private async indexStructuredLiveSession(session: StructuredLikeSession): Promise<void> {
    const agent = session.spec.agent;
    const conversationId = session.agentSessionId ?? session.spec.resumeAgentSessionId ?? null;
    if (!conversationId) return;

    let resolvedCwd: string;
    try {
      resolvedCwd = await this.workspaces.resolveWorkspacePath(session.spec.cwd);
    } catch {
      this.deleteSource(transcriptSourceKey('coding', agent, conversationId));
      return;
    }

    const now = this.nowFn();
    const sessionRow = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(session.id) as SessionRow | undefined;

    if (usesClaudeTranscripts(agent)) {
      const file = await this.conversations.transcriptPathFor(resolvedCwd, conversationId);
      if (file) {
        const indexed = await this.indexClaudeFile(file, sessionRow, true);
        if (indexed) return;
      }
    } else if (agent === 'agy') {
      const indexed = await this.indexAgyConversation({
        conversationId,
        cwd: resolvedCwd,
        sessionId: session.id,
        fallbackTitle: session.spec.title,
        updatedAt: now,
        force: true,
      });
      if (indexed) return;
    } else if (agent === 'pi') {
      const file = await this.piTranscripts.transcriptPathFor(conversationId, resolvedCwd);
      if (file) {
        const indexed = await this.indexPiFile(file, sessionRow, true);
        if (indexed) return;
      }
    }

    // Codex, Opencode, or disk-mirror not written yet: index normalized events
    // directly from the live `EventBuffer` with ZERO extra RPC calls.
    const replay = session.buffer.replayAfter(0);
    const events = replay.events.map((e) => e.event);
    const { turns, chunks } = chunkTranscriptEvents(events, { defaultTurnAt: now });
    if (chunks.length === 0) return;

    let title = session.spec.title?.trim() || '';
    if (agent === 'codex') {
      const codexTitle = await this.codexTranscripts.titleFor(conversationId).catch(() => null);
      if (codexTitle) title = codexTitle;
    }
    if (!title) {
      title = firstPromptTitle(events) ?? 'Untitled conversation';
    }

    const lastTurnAt = turns.at(-1)?.turnAt ?? now;
    this.upsertSource({
      sourceKey: transcriptSourceKey('coding', agent, conversationId),
      kind: 'coding',
      agent,
      stableId: conversationId,
      sessionId: session.id,
      conversationId,
      plannerChatId: null,
      plannerWorkspaceId: null,
      cwd: resolvedCwd,
      title: clampTitle(title),
      gitBranch: null,
      sourcePath: null,
      sourceMtimeMs: null,
      sourceSize: null,
      turnCount: turns.length,
      lastTurnAt,
      updatedAt: now,
      backfillStatus: 'ok',
      backfillError: null,
      chunks,
    });
  }

  /** Indexes (or deletes if empty/missing) one Pocket Agent chat transcript. */
  async indexPlannerChat(chatId: string, opts: { force?: boolean } = {}): Promise<void> {
    if (this.stopped || this.getIndexMode() === 'off') return;
    if (!this.db.open) return;

    const sourceKey = transcriptSourceKey('planner', 'planner', chatId);
    const chat = readPlannerChat(this.db, chatId);
    if (!chat || !chat.workspaceId) {
      this.deleteSource(sourceKey);
      return;
    }
    const workspace = this.plannerWorkspaces.get(chat.workspaceId);
    if (!workspace) {
      this.deleteSource(sourceKey);
      return;
    }

    const file = path.join(workspace.path, '.transcripts', `${chat.id}.jsonl`);
    let stat: { mtimeMs: number; size: number };
    try {
      const st = await fs.stat(file);
      if (!st.isFile() || st.size === 0) {
        this.deleteSource(sourceKey);
        return;
      }
      stat = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      this.deleteSource(sourceKey);
      return;
    }

    const existing = this.readSourceRow(sourceKey);
    const currentChatTitle = chat.title?.trim() || null;
    if (
      !opts.force &&
      existing &&
      existing.source_path === file &&
      existing.source_mtime_ms === stat.mtimeMs &&
      existing.source_size === stat.size &&
      existing.planner_workspace_id === chat.workspaceId &&
      (currentChatTitle === null || existing.title === clampTitle(currentChatTitle))
    ) {
      return;
    }

    const events = await readTranscriptEvents(workspace.path, chat.id);
    const fallbackTs = Math.round(stat.mtimeMs);
    const { turns, chunks } = chunkTranscriptEvents(events, { defaultTurnAt: fallbackTs });
    if (chunks.length === 0) {
      this.deleteSource(sourceKey);
      return;
    }

    const title = clampTitle(currentChatTitle ?? firstPromptTitle(events) ?? 'Untitled chat');
    const lastTurnAt = turns.at(-1)?.turnAt ?? chat.lastActivityAt ?? fallbackTs;

    this.upsertSource({
      sourceKey,
      kind: 'planner',
      agent: 'planner',
      stableId: chat.id,
      sessionId: null,
      conversationId: null,
      plannerChatId: chat.id,
      plannerWorkspaceId: chat.workspaceId,
      cwd: null,
      title,
      gitBranch: null,
      sourcePath: file,
      sourceMtimeMs: stat.mtimeMs,
      sourceSize: stat.size,
      turnCount: turns.length,
      lastTurnAt,
      updatedAt: Math.max(chat.lastActivityAt, fallbackTs),
      backfillStatus: 'ok',
      backfillError: null,
      chunks,
      forceRewriteChunks: opts.force,
    });
  }

  /**
   * Runs a full or incremental sweep across all 6 transcript sources:
   * Pocket Agents, Claude Code, Agy, Pi, plus Codex/Opencode backfill discovery.
   */
  async syncAll(opts: { force?: boolean; retryFailedBackfill?: boolean } = {}): Promise<void> {
    if (this.stopped || this.getIndexMode() === 'off') return;
    if (!this.db.open) return;
    if (this.syncPromise) {
      await this.syncPromise;
      if (!opts.force && !opts.retryFailedBackfill) return;
    }

    const run = (async () => {
      this.scanning = true;
      try {
        await this.pruneOutOfWorkspaceSources();
        await this.sweepPlannerChats({ force: opts.force });
        await this.sweepClaudeTranscripts({ force: opts.force });
        await this.sweepAgyTranscripts({ force: opts.force });
        await this.sweepPiTranscripts({ force: opts.force });
        await this.discoverCodexOpencodeBackfill({
          retryFailed: opts.retryFailedBackfill ?? false,
          forceAll: opts.force ?? false,
        });
        this.lastScanError = null;
      } catch (err) {
        this.lastScanError = sanitizeErrorMessage(err);
        this.logger?.warn({ err: this.lastScanError }, 'transcript search sweep failed');
      } finally {
        this.scanning = false;
      }
    })();

    this.syncPromise = run;
    try {
      await run;
    } finally {
      if (this.syncPromise === run) this.syncPromise = null;
    }
  }

  /**
   * Explicit reindex entry point for `POST /api/transcripts/search/reindex`.
   * - `'incremental'`: incremental file sweep + retry failed/pending Codex/Opencode backfill + retry/run embeddings if enabled.
   * - `'full'`: force re-chunk all file sources + re-queue Codex/Opencode backfill + retry/run embeddings if enabled.
   * - `'backfill'`: discover unindexed Codex/Opencode sessions + retry failed/pending backfill + run embeddings if enabled.
   * - `'embeddings'`: clear degraded embedding state and retry/run the background embedding pass.
   */
  async reindex(mode: TranscriptSearchReindexMode = 'incremental'): Promise<TranscriptSearchStatus> {
    if (this.getIndexMode() === 'off') {
      return this.getStatus();
    }
    if (mode === 'embeddings') {
      this.lastEmbeddingError = null;
      if (this.getIndexMode() === 'embeddings') {
        await this.awaitBoundedEmbeddingPass();
      }
      return this.getStatus();
    }

    this.lastEmbeddingError = null;
    if (mode === 'backfill') {
      await this.pruneOutOfWorkspaceSources();
      await this.discoverCodexOpencodeBackfill({ retryFailed: true, forceAll: false });
      await this.runBackfillPass();
    } else if (mode === 'full') {
      await this.syncAll({ force: true, retryFailedBackfill: true });
      await this.runBackfillPass();
    } else {
      await this.syncAll({ force: false, retryFailedBackfill: true });
      await this.runBackfillPass();
    }
    if (this.getIndexMode() === 'embeddings') {
      await this.awaitBoundedEmbeddingPass();
    }
    return this.getStatus();
  }

  private async awaitBoundedEmbeddingPass(): Promise<void> {
    const pass = this.scheduleEmbeddingPass();
    const waitMs = this.reindexEmbeddingWaitMs;
    if (waitMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        pass,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async sweepPlannerChats(opts: { force?: boolean } = {}): Promise<void> {
    const chats = readPlannerChats(this.db);
    const liveChatIds = new Set<string>();
    for (const chat of chats) {
      if (this.stopped) return;
      liveChatIds.add(chat.id);
      await this.indexPlannerChat(chat.id, opts);
    }

    // Prune any indexed planner chats whose `planner_chats` row was deleted.
    const existing = this.db
      .prepare("SELECT source_key, planner_chat_id FROM transcript_sources WHERE kind = 'planner'")
      .all() as Array<{ source_key: string; planner_chat_id: string | null }>;
    for (const row of existing) {
      if (!row.planner_chat_id || !liveChatIds.has(row.planner_chat_id)) {
        this.deleteSource(row.source_key);
      }
    }
  }

  private latestSessionsByConversation(
    agentPredicate: (agent: string) => boolean,
  ): Map<string, SessionRow> {
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE transport = 'structured'
           AND agent != 'shell'
           AND adopt_target_id IS NULL
           AND agent_session_id IS NOT NULL
           AND agent_session_id != ''
         ORDER BY COALESCE(last_activity_at, ended_at, created_at) DESC`,
      )
      .all() as SessionRow[];
    const map = new Map<string, SessionRow>();
    for (const row of rows) {
      if (!row.agent_session_id || !agentPredicate(row.agent)) continue;
      if (!map.has(row.agent_session_id)) {
        map.set(row.agent_session_id, row);
      }
    }
    return map;
  }

  private async sweepClaudeTranscripts(opts: { force?: boolean } = {}): Promise<void> {
    const files = await this.conversations.listAllTranscriptFiles();
    const sessionByConvId = this.latestSessionsByConversation((agent) =>
      usesClaudeTranscripts(agent),
    );
    const existingByPath = new Map<string, TranscriptSourceRow>();
    const existingClaudeRows = this.db
      .prepare("SELECT * FROM transcript_sources WHERE kind = 'coding'")
      .all() as TranscriptSourceRow[];
    for (const row of existingClaudeRows) {
      if (usesClaudeTranscripts(row.agent) && row.source_path) {
        existingByPath.set(row.source_path, row);
      }
    }

    const seenSourceKeys = new Set<string>();
    for (const entry of files) {
      if (this.stopped) return;
      const existing = existingByPath.get(entry.file);
      if (
        !opts.force &&
        existing &&
        existing.source_mtime_ms === entry.mtimeMs &&
        existing.source_size === entry.size &&
        existing.cwd
      ) {
        // Re-verify containment even on fast-path stat match.
        try {
          await this.workspaces.resolveWorkspacePath(existing.cwd);
          seenSourceKeys.add(existing.source_key);
          const sessionRow = existing.conversation_id
            ? sessionByConvId.get(existing.conversation_id)
            : undefined;
          if (sessionRow && (existing.session_id !== sessionRow.id || existing.agent !== sessionRow.agent)) {
            this.db
              .prepare(
                'UPDATE transcript_sources SET session_id = ?, agent = ? WHERE source_key = ?',
              )
              .run(sessionRow.id, sessionRow.agent, existing.source_key);
          }
          continue;
        } catch {
          this.deleteSource(existing.source_key);
          continue;
        }
      }

      const sourceKey = await this.indexClaudeFile(
        entry.file,
        undefined,
        opts.force,
        sessionByConvId,
      );
      if (sourceKey) seenSourceKeys.add(sourceKey);
    }

    // Prune Claude sources whose files vanished or moved outside workspace roots.
    for (const row of existingClaudeRows) {
      if (!usesClaudeTranscripts(row.agent)) continue;
      if (row.source_path && !seenSourceKeys.has(row.source_key)) {
        this.deleteSource(row.source_key);
      }
    }
  }

  private async indexClaudeFile(
    file: string,
    knownSession?: SessionRow,
    force = false,
    sessionByConvId?: Map<string, SessionRow>,
  ): Promise<string | null> {
    const parsed = await this.conversations.readTranscriptForIndex(file);
    if (!parsed) return null;

    const sourceKey = transcriptSourceKey('coding', 'claude', parsed.id);
    const matchedSession = knownSession ?? sessionByConvId?.get(parsed.id) ?? null;
    const agent = matchedSession?.agent ?? 'claude';
    const existing = this.readSourceRow(sourceKey);

    const fallbackTs = Math.round(parsed.mtimeMs);
    const { turns, chunks } = chunkTranscriptEvents(parsed.events, {
      eventTimestampsByIndex: parsed.eventTimestampsByIndex,
      defaultTurnAt: fallbackTs,
    });
    if (chunks.length === 0) {
      if (existing) this.deleteSource(sourceKey);
      return null;
    }

    const lastTurnAt = turns.at(-1)?.turnAt ?? fallbackTs;
    this.upsertSource({
      sourceKey,
      kind: 'coding',
      agent,
      stableId: parsed.id,
      sessionId: matchedSession?.id ?? existing?.session_id ?? null,
      conversationId: parsed.id,
      plannerChatId: null,
      plannerWorkspaceId: null,
      cwd: parsed.cwd,
      title: parsed.title,
      gitBranch: parsed.gitBranch,
      sourcePath: parsed.file,
      sourceMtimeMs: parsed.mtimeMs,
      sourceSize: parsed.size,
      turnCount: turns.length,
      lastTurnAt,
      updatedAt: Math.max(lastTurnAt, fallbackTs),
      backfillStatus: 'ok',
      backfillError: null,
      chunks,
      forceRewriteChunks: force,
    });
    return sourceKey;
  }

  private async sweepAgyTranscripts(opts: { force?: boolean } = {}): Promise<void> {
    const sessionByConvId = this.latestSessionsByConversation((agent) => agent === 'agy');
    const existingRows = this.db
      .prepare("SELECT * FROM transcript_sources WHERE kind = 'coding' AND agent = 'agy'")
      .all() as TranscriptSourceRow[];

    const candidates = new Map<
      string,
      {
        conversationId: string;
        cwd: string;
        sessionId: string | null;
        fallbackTitle: string;
        updatedAt: number;
      }
    >();

    for (const [convId, row] of sessionByConvId.entries()) {
      candidates.set(convId, {
        conversationId: convId,
        cwd: row.cwd,
        sessionId: row.id,
        fallbackTitle: row.title,
        updatedAt: row.last_activity_at ?? row.ended_at ?? row.created_at,
      });
    }

    // Preserve already-indexed Agy conversations even after `pruneOldSessions` removes their session row.
    for (const row of existingRows) {
      if (!row.conversation_id || !row.cwd) continue;
      if (!candidates.has(row.conversation_id)) {
        candidates.set(row.conversation_id, {
          conversationId: row.conversation_id,
          cwd: row.cwd,
          sessionId: row.session_id,
          fallbackTitle: row.title,
          updatedAt: row.updated_at,
        });
      }
    }

    for (const cand of candidates.values()) {
      if (this.stopped) return;
      await this.indexAgyConversation({ ...cand, force: opts.force });
    }
  }

  private async indexAgyConversation(args: {
    conversationId: string;
    cwd: string;
    sessionId: string | null;
    fallbackTitle: string;
    updatedAt: number;
    force?: boolean;
  }): Promise<boolean> {
    const sourceKey = transcriptSourceKey('coding', 'agy', args.conversationId);
    let resolvedCwd: string;
    try {
      resolvedCwd = await this.workspaces.resolveWorkspacePath(args.cwd);
    } catch {
      this.deleteSource(sourceKey);
      return false;
    }

    const file = this.agyTranscripts.transcriptPathFor(args.conversationId);
    if (!file) return false;

    let stat: { mtimeMs: number; size: number };
    try {
      const st = await fs.stat(file);
      if (!st.isFile() || st.size === 0) return false;
      stat = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return false;
    }

    const existing = this.readSourceRow(sourceKey);
    const agyTitle = await this.agyTranscripts.titleFor(args.conversationId).catch(() => null);
    if (
      !args.force &&
      existing &&
      existing.source_path === file &&
      existing.source_mtime_ms === stat.mtimeMs &&
      existing.source_size === stat.size &&
      existing.cwd === resolvedCwd &&
      (!agyTitle || existing.title === clampTitle(agyTitle))
    ) {
      if (args.sessionId && existing.session_id !== args.sessionId) {
        this.db
          .prepare('UPDATE transcript_sources SET session_id = ? WHERE source_key = ?')
          .run(args.sessionId, sourceKey);
      }
      return true;
    }

    const parsed = await this.agyTranscripts.readTranscriptForIndex(args.conversationId);
    if (!parsed) return false;

    const fallbackTs = Math.round(parsed.mtimeMs);
    const { turns, chunks } = chunkTranscriptEvents(parsed.events, {
      eventTimestampsByIndex: parsed.eventTimestampsByIndex,
      defaultTurnAt: fallbackTs,
    });
    if (chunks.length === 0) return false;

    const title = clampTitle(
      agyTitle ??
        (args.fallbackTitle?.trim() || null) ??
        firstPromptTitle(parsed.events) ??
        'Untitled conversation',
    );
    const lastTurnAt = turns.at(-1)?.turnAt ?? fallbackTs;

    this.upsertSource({
      sourceKey,
      kind: 'coding',
      agent: 'agy',
      stableId: args.conversationId,
      sessionId: args.sessionId ?? existing?.session_id ?? null,
      conversationId: args.conversationId,
      plannerChatId: null,
      plannerWorkspaceId: null,
      cwd: resolvedCwd,
      title,
      gitBranch: null,
      sourcePath: parsed.file,
      sourceMtimeMs: parsed.mtimeMs,
      sourceSize: parsed.size,
      turnCount: turns.length,
      lastTurnAt,
      updatedAt: Math.max(args.updatedAt, fallbackTs),
      backfillStatus: 'ok',
      backfillError: null,
      chunks,
      forceRewriteChunks: args.force,
    });
    return true;
  }

  private async sweepPiTranscripts(opts: { force?: boolean } = {}): Promise<void> {
    const files = await this.piTranscripts.listAllSessionFiles();
    const sessionByConvId = this.latestSessionsByConversation((agent) => agent === 'pi');
    const existingRows = this.db
      .prepare("SELECT * FROM transcript_sources WHERE kind = 'coding' AND agent = 'pi'")
      .all() as TranscriptSourceRow[];
    const existingByPath = new Map<string, TranscriptSourceRow>();
    for (const row of existingRows) {
      if (row.source_path) existingByPath.set(row.source_path, row);
    }

    const seenSourceKeys = new Set<string>();
    for (const entry of files) {
      if (this.stopped) return;
      const existing = existingByPath.get(entry.file);
      if (
        !opts.force &&
        existing &&
        existing.source_mtime_ms === entry.mtimeMs &&
        existing.source_size === entry.size &&
        existing.cwd
      ) {
        try {
          await this.workspaces.resolveWorkspacePath(existing.cwd);
          seenSourceKeys.add(existing.source_key);
          const sessionRow = existing.conversation_id
            ? sessionByConvId.get(existing.conversation_id)
            : undefined;
          if (sessionRow && existing.session_id !== sessionRow.id) {
            this.db
              .prepare('UPDATE transcript_sources SET session_id = ? WHERE source_key = ?')
              .run(sessionRow.id, existing.source_key);
          }
          continue;
        } catch {
          this.deleteSource(existing.source_key);
          continue;
        }
      }

      const sourceKey = await this.indexPiFile(entry.file, undefined, opts.force, sessionByConvId);
      if (sourceKey) seenSourceKeys.add(sourceKey);
    }

    for (const row of existingRows) {
      if (row.source_path && !seenSourceKeys.has(row.source_key)) {
        this.deleteSource(row.source_key);
      }
    }
  }

  private async indexPiFile(
    file: string,
    knownSession?: SessionRow,
    force = false,
    sessionByConvId?: Map<string, SessionRow>,
  ): Promise<string | null> {
    const parsed = await this.piTranscripts.readTranscriptForIndex(file);
    if (!parsed) return null;

    let resolvedCwd: string;
    try {
      resolvedCwd = await this.workspaces.resolveWorkspacePath(parsed.cwd);
    } catch {
      return null;
    }

    const sourceKey = transcriptSourceKey('coding', 'pi', parsed.id);
    const matchedSession = knownSession ?? sessionByConvId?.get(parsed.id) ?? null;
    const existing = this.readSourceRow(sourceKey);

    const fallbackTs = Math.round(parsed.mtimeMs);
    const { turns, chunks } = chunkTranscriptEvents(parsed.events, {
      eventTimestampsByIndex: parsed.eventTimestampsByIndex,
      defaultTurnAt: fallbackTs,
    });
    if (chunks.length === 0) {
      if (existing) this.deleteSource(sourceKey);
      return null;
    }

    const title = clampTitle(
      matchedSession?.title?.trim() ||
        firstPromptTitle(parsed.events) ||
        existing?.title ||
        'Untitled conversation',
    );
    const lastTurnAt = turns.at(-1)?.turnAt ?? fallbackTs;

    this.upsertSource({
      sourceKey,
      kind: 'coding',
      agent: 'pi',
      stableId: parsed.id,
      sessionId: matchedSession?.id ?? existing?.session_id ?? null,
      conversationId: parsed.id,
      plannerChatId: null,
      plannerWorkspaceId: null,
      cwd: resolvedCwd,
      title,
      gitBranch: null,
      sourcePath: parsed.file,
      sourceMtimeMs: parsed.mtimeMs,
      sourceSize: parsed.size,
      turnCount: turns.length,
      lastTurnAt,
      updatedAt: Math.max(lastTurnAt, fallbackTs),
      backfillStatus: 'ok',
      backfillError: null,
      chunks,
      forceRewriteChunks: force,
    });
    return sourceKey;
  }

  /**
   * Discovers pre-existing Codex and Opencode sessions in the `sessions` table
   * not yet present in `transcript_sources` (respecting `WorkspaceRegistry`
   * containment and deduplicating multi-resume rows per `agent_session_id`).
   */
  async discoverCodexOpencodeBackfill(
    opts: { retryFailed?: boolean; forceAll?: boolean } = {},
  ): Promise<number> {
    if (this.stopped || !this.db.open) return 0;

    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE agent IN ('codex', 'opencode')
           AND transport = 'structured'
           AND adopt_target_id IS NULL
           AND agent_session_id IS NOT NULL
           AND agent_session_id != ''
         ORDER BY COALESCE(last_activity_at, ended_at, created_at) DESC`,
      )
      .all() as SessionRow[];

    const deduped = new Map<string, SessionRow>();
    for (const row of rows) {
      if (!row.agent_session_id) continue;
      const key = transcriptSourceKey('coding', row.agent, row.agent_session_id);
      if (!deduped.has(key)) deduped.set(key, row);
    }

    let queued = 0;
    for (const [sourceKey, row] of deduped.entries()) {
      const conversationId = row.agent_session_id!;
      let resolvedCwd: string;
      try {
        resolvedCwd = await this.workspaces.resolveWorkspacePath(row.cwd);
      } catch {
        this.deleteSource(sourceKey);
        continue;
      }

      const existing = this.readSourceRow(sourceKey);
      const updatedAt = row.last_activity_at ?? row.ended_at ?? row.created_at;
      const title = clampTitle(row.title?.trim() || 'Untitled conversation');

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO transcript_sources (
               source_key, kind, agent, stable_id, session_id, conversation_id,
               planner_chat_id, planner_workspace_id, cwd, title, git_branch,
               source_path, source_mtime_ms, source_size, content_sha256,
               turn_count, last_turn_at, updated_at, backfill_status, backfill_error
             ) VALUES (
               ?, 'coding', ?, ?, ?, ?,
               NULL, NULL, ?, ?, NULL,
               NULL, NULL, NULL, NULL,
               0, NULL, ?, 'pending', NULL
             )`,
          )
          .run(sourceKey, row.agent, conversationId, row.id, conversationId, resolvedCwd, title, updatedAt);
        queued++;
      } else if (opts.forceAll) {
        this.db
          .prepare(
            `UPDATE transcript_sources
             SET session_id = ?, cwd = ?, title = ?, updated_at = ?,
                 backfill_status = 'pending', backfill_error = NULL
             WHERE source_key = ?`,
          )
          .run(row.id, resolvedCwd, title, Math.max(existing.updated_at, updatedAt), sourceKey);
        queued++;
      } else if (opts.retryFailed && existing.backfill_status === 'failed') {
        this.db
          .prepare(
            `UPDATE transcript_sources
             SET session_id = ?, cwd = ?, backfill_status = 'pending', backfill_error = NULL
             WHERE source_key = ?`,
          )
          .run(row.id, resolvedCwd, sourceKey);
        queued++;
      } else {
        // Keep `session_id` / `cwd` fresh on already-indexed or already-pending rows.
        if (existing.session_id !== row.id || existing.cwd !== resolvedCwd) {
          this.db
            .prepare('UPDATE transcript_sources SET session_id = ?, cwd = ? WHERE source_key = ?')
            .run(row.id, resolvedCwd, sourceKey);
        }
        if (existing.backfill_status === 'pending') queued++;
      }
    }

    // Also re-queue any failed Codex/Opencode rows that survived session pruning when retrying.
    if (opts.retryFailed) {
      const changed = this.db
        .prepare(
          `UPDATE transcript_sources
           SET backfill_status = 'pending', backfill_error = NULL
           WHERE kind = 'coding'
             AND agent IN ('codex', 'opencode')
             AND backfill_status = 'failed'`,
        )
        .run().changes;
      queued += changed;
    }

    return queued;
  }

  /**
   * Bounded, throttled, resumable historical backfill worker for Codex and
   * Opencode sessions. Only invokes `codexHistory` / `opencodeHistory` when
   * the corresponding CLI binary resolves on host, yields if a live turn is
   * active on that engine, and records `backfill_status` / `backfill_error`.
   */
  async runBackfillPass(opts: { maxItems?: number } = {}): Promise<void> {
    if (this.stopped || this.getIndexMode() === 'off' || !this.db.open) return;
    if (this.backfillPromise) return this.backfillPromise;

    const batchLimit = Math.max(1, opts.maxItems ?? this.maxBackfillPerPass);
    const run = (async () => {
      this.backfillRunning = true;
      let processedAny = false;
      let deferredDueToBusy = false;

      try {
        const pending = this.db
          .prepare(
            `SELECT * FROM transcript_sources
             WHERE kind = 'coding'
               AND agent IN ('codex', 'opencode')
               AND backfill_status = 'pending'
             ORDER BY updated_at DESC
             LIMIT ?`,
          )
          .all(batchLimit) as TranscriptSourceRow[];

        for (let i = 0; i < pending.length; i++) {
          if (this.stopped || this.getIndexMode() === 'off' || !this.db.open) break;
          const row = pending[i]!;
          const agent = row.agent as 'codex' | 'opencode';
          const conversationId = row.conversation_id ?? row.stable_id;

          if (!row.cwd) {
            this.deleteSource(row.source_key);
            continue;
          }
          let resolvedCwd: string;
          try {
            resolvedCwd = await this.workspaces.resolveWorkspacePath(row.cwd);
          } catch {
            this.deleteSource(row.source_key);
            continue;
          }

          if (!this.isAgentBinaryAvailableFn(agent)) {
            this.db
              .prepare('UPDATE transcript_sources SET backfill_error = ? WHERE source_key = ?')
              .run(`${agent} CLI binary is not available on this host.`, row.source_key);
            continue;
          }

          // Never starve an active live turn sharing the same engine daemon.
          const liveBusyOnEngine = this.sessions
            .list()
            .some((s) => s.busy && s.agent === agent);
          if (liveBusyOnEngine) {
            deferredDueToBusy = true;
            continue;
          }

          processedAny = true;
          try {
            const events =
              agent === 'codex'
                ? await this.codexHistoryFn(conversationId)
                : await this.opencodeHistoryFn(conversationId);
            const now = this.nowFn();
            const fallbackTs = row.updated_at || now;
            const { turns, chunks } = chunkTranscriptEvents(events, { defaultTurnAt: fallbackTs });

            let title = row.title?.trim() || '';
            if (agent === 'codex') {
              const codexTitle = await this.codexTranscripts
                .titleFor(conversationId)
                .catch(() => null);
              if (codexTitle) title = codexTitle;
            }
            if (!title || title === 'Untitled conversation') {
              title = firstPromptTitle(events) ?? (title || 'Untitled conversation');
            }

            const lastTurnAt = turns.at(-1)?.turnAt ?? fallbackTs;
            this.upsertSource({
              sourceKey: row.source_key,
              kind: 'coding',
              agent,
              stableId: conversationId,
              sessionId: row.session_id,
              conversationId,
              plannerChatId: null,
              plannerWorkspaceId: null,
              cwd: resolvedCwd,
              title: clampTitle(title),
              gitBranch: row.git_branch,
              sourcePath: null,
              sourceMtimeMs: null,
              sourceSize: null,
              turnCount: turns.length,
              lastTurnAt,
              updatedAt: Math.max(row.updated_at, lastTurnAt),
              backfillStatus: 'ok',
              backfillError: null,
              chunks,
            });
          } catch (err) {
            const errMsg = sanitizeErrorMessage(err);
            this.lastBackfillError = errMsg;
            this.db
              .prepare(
                `UPDATE transcript_sources
                 SET backfill_status = 'failed', backfill_error = ?, updated_at = ?
                 WHERE source_key = ?`,
              )
              .run(errMsg, this.nowFn(), row.source_key);
            this.logger?.warn(
              { sourceKey: row.source_key, agent, err: errMsg },
              'transcript search historical backfill failed for source',
            );
          }

          if (i + 1 < pending.length && this.backfillThrottleMs > 0 && !this.stopped) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, this.backfillThrottleMs);
              t.unref?.();
            });
          }
        }
      } finally {
        this.backfillRunning = false;
      }

      // If more pending items remain and background workers are active, schedule a continuation pass.
      if (
        !this.stopped &&
        this.enableBackgroundWorkers &&
        (processedAny || deferredDueToBusy) &&
        this.db.open
      ) {
        const remaining = (
          this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM transcript_sources
               WHERE kind = 'coding'
                 AND agent IN ('codex', 'opencode')
                 AND backfill_status = 'pending'`,
            )
            .get() as { cnt: number }
        ).cnt;
        if (remaining > 0 && !this.backfillTimer) {
          this.backfillTimer = setTimeout(() => {
            this.backfillTimer = null;
            void this.runBackfillPass();
          }, DEFAULT_BACKFILL_CONTINUATION_DELAY_MS);
          this.backfillTimer.unref?.();
        }
        if (processedAny && this.getIndexMode() === 'embeddings') {
          void this.scheduleEmbeddingPass();
        }
      }
    })();

    this.backfillPromise = run;
    try {
      await run;
    } finally {
      if (this.backfillPromise === run) this.backfillPromise = null;
    }
  }

  /** Prunes any coding sources whose `cwd` is no longer inside configured workspace roots. */
  async pruneOutOfWorkspaceSources(): Promise<number> {
    if (!this.db.open) return 0;
    const rows = this.db
      .prepare("SELECT source_key, cwd FROM transcript_sources WHERE kind = 'coding'")
      .all() as Array<{ source_key: string; cwd: string | null }>;

    let removed = 0;
    for (const row of rows) {
      if (!row.cwd) {
        this.deleteSource(row.source_key);
        removed++;
        continue;
      }
      try {
        await this.workspaces.resolveWorkspacePath(row.cwd);
      } catch {
        this.deleteSource(row.source_key);
        removed++;
      }
    }
    return removed;
  }

  private readSourceRow(sourceKey: string): TranscriptSourceRow | null {
    const row = this.db
      .prepare('SELECT * FROM transcript_sources WHERE source_key = ?')
      .get(sourceKey) as TranscriptSourceRow | undefined;
    return row ?? null;
  }

  private deleteSource(sourceKey: string): void {
    if (!this.db.open) return;
    this.db.prepare('DELETE FROM transcript_sources WHERE source_key = ?').run(sourceKey);
  }

  private upsertSource(input: UpsertSourceInput): void {
    if (!this.db.open) return;
    const contentSha256 = computeSourceContentSha256(input.title, input.chunks);
    const existing = this.readSourceRow(input.sourceKey);
    const needsChunkRewrite =
      input.forceRewriteChunks === true ||
      !existing ||
      existing.content_sha256 !== contentSha256 ||
      existing.backfill_status !== 'ok';

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO transcript_sources (
             source_key, kind, agent, stable_id, session_id, conversation_id,
             planner_chat_id, planner_workspace_id, cwd, title, git_branch,
             source_path, source_mtime_ms, source_size, content_sha256,
             turn_count, last_turn_at, updated_at, backfill_status, backfill_error
           ) VALUES (
             @sourceKey, @kind, @agent, @stableId, @sessionId, @conversationId,
             @plannerChatId, @plannerWorkspaceId, @cwd, @title, @gitBranch,
             @sourcePath, @sourceMtimeMs, @sourceSize, @contentSha256,
             @turnCount, @lastTurnAt, @updatedAt, @backfillStatus, @backfillError
           )
           ON CONFLICT (source_key) DO UPDATE SET
             agent                = excluded.agent,
             session_id           = COALESCE(excluded.session_id, transcript_sources.session_id),
             conversation_id      = excluded.conversation_id,
             planner_chat_id      = excluded.planner_chat_id,
             planner_workspace_id = excluded.planner_workspace_id,
             cwd                  = excluded.cwd,
             title                = excluded.title,
             git_branch           = COALESCE(excluded.git_branch, transcript_sources.git_branch),
             source_path          = COALESCE(excluded.source_path, transcript_sources.source_path),
             source_mtime_ms      = COALESCE(excluded.source_mtime_ms, transcript_sources.source_mtime_ms),
             source_size          = COALESCE(excluded.source_size, transcript_sources.source_size),
             content_sha256       = excluded.content_sha256,
             turn_count           = excluded.turn_count,
             last_turn_at         = excluded.last_turn_at,
             updated_at           = excluded.updated_at,
             backfill_status      = excluded.backfill_status,
             backfill_error       = excluded.backfill_error`,
        )
        .run({
          sourceKey: input.sourceKey,
          kind: input.kind,
          agent: input.agent,
          stableId: input.stableId,
          sessionId: input.sessionId,
          conversationId: input.conversationId,
          plannerChatId: input.plannerChatId,
          plannerWorkspaceId: input.plannerWorkspaceId,
          cwd: input.cwd,
          title: input.title,
          gitBranch: input.gitBranch,
          sourcePath: input.sourcePath,
          sourceMtimeMs: input.sourceMtimeMs,
          sourceSize: input.sourceSize,
          contentSha256,
          turnCount: input.turnCount,
          lastTurnAt: input.lastTurnAt,
          updatedAt: input.updatedAt,
          backfillStatus: input.backfillStatus,
          backfillError: input.backfillError,
        });

      if (needsChunkRewrite) {
        this.db.prepare('DELETE FROM transcript_chunks WHERE source_key = ?').run(input.sourceKey);
        const insertChunk = this.db.prepare(
          `INSERT INTO transcript_chunks (
             source_key, ordinal, turn_index, event_id, title_snapshot,
             tool_summary, content, chunk_sha256, turn_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const chunk of input.chunks) {
          insertChunk.run(
            input.sourceKey,
            chunk.ordinal,
            chunk.turnIndex,
            chunk.eventId,
            input.title,
            chunk.toolSummary,
            chunk.content,
            chunk.chunkSha256,
            chunk.turnAt,
            input.updatedAt,
          );
        }
      }
    });
    tx();
  }

  // ---- PA-322: Background Batched Embedder & Hybrid Search -------------------

  private resolveEmbeddingClient(opts?: {
    timeoutMs?: number;
    cancelSignal?: AbortSignal;
  }): {
    client: EmbeddingClient;
    baseUrl: string;
    modelId: string;
    providerLabel: string | null;
  } | null {
    const target = resolveEmbeddingTarget(this.db, this.settingsEncKey);
    if (!target || target.keyError) {
      return null;
    }

    const baseFetch = this.llmFetch ?? fetch;
    const timeoutMs = opts?.timeoutMs ?? this.embeddingTimeoutMs;
    const cancelSignal = opts?.cancelSignal;

    // Wrap fetch whenever a custom llmFetch or cancellation signal is present so
    // hung mock fetches deterministically time out and mode switches ('embeddings' -> 'off')
    // abort immediately without leaking timers or unhandled rejections.
    const wrappedFetch: typeof fetch | undefined =
      this.llmFetch || cancelSignal
        ? async (input, init) => {
            if (cancelSignal?.aborted) {
              throw new Error('Embedding request cancelled');
            }
            const signals: AbortSignal[] = [];
            if (init?.signal) signals.push(init.signal);
            if (cancelSignal) signals.push(cancelSignal);
            const combinedSignal =
              signals.length === 2
                ? AbortSignal.any(signals)
                : signals.length === 1
                  ? signals[0]
                  : undefined;

            let timer: ReturnType<typeof setTimeout> | null = null;
            let onAbort: (() => void) | null = null;
            try {
              const fetchPromise = baseFetch(input, {
                ...init,
                ...(combinedSignal ? { signal: combinedSignal } : {}),
              });
              const racers: Promise<Response>[] = [fetchPromise];
              if (this.llmFetch && Number.isFinite(timeoutMs) && timeoutMs > 0) {
                racers.push(
                  new Promise<Response>((_, reject) => {
                    timer = setTimeout(
                      () => reject(new Error(`Embedding request timed out after ${timeoutMs}ms`)),
                      timeoutMs,
                    );
                    timer.unref?.();
                  }),
                );
              }
              if (cancelSignal) {
                racers.push(
                  new Promise<Response>((_, reject) => {
                    onAbort = () => reject(new Error('Embedding request cancelled'));
                    cancelSignal.addEventListener('abort', onAbort, { once: true });
                  }),
                );
              }
              if (racers.length > 1) {
                void fetchPromise.catch(() => undefined);
              }
              return await Promise.race(racers);
            } finally {
              if (timer) clearTimeout(timer);
              if (cancelSignal && onAbort) {
                cancelSignal.removeEventListener('abort', onAbort);
              }
            }
          }
        : undefined;

    return {
      client: createEmbeddingClient(target, {
        ...(wrappedFetch ? { fetchImpl: wrappedFetch } : {}),
      }),
      baseUrl: target.baseUrl,
      modelId: target.modelId,
      providerLabel: target.providerLabel,
    };
  }

  /**
   * Schedules a bounded, batched background pass to embed any eligible unembedded
   * chunks (newest conversations first) under the configured embedding model.
   *
   * Strict privacy guard: returns immediately with zero HTTP calls when
   * `transcriptSearchIndexMode` is `'off'` or `'keyword'`.
   */
  scheduleEmbeddingPass(): Promise<void> {
    if (this.stopped || !this.db.open || this.getIndexMode() !== 'embeddings') {
      return Promise.resolve();
    }
    const activeGen = this.embeddingGeneration;
    if (this.embeddingPromise && this.embeddingPromiseGen === activeGen) {
      return this.embeddingPromise;
    }

    const prev = this.embeddingPromise;
    const controller = new AbortController();
    this.embeddingAbortController = controller;
    this.embeddingPromiseGen = activeGen;

    const run = (async () => {
      if (prev) {
        await prev.catch(() => undefined);
      }
      if (
        this.stopped ||
        controller.signal.aborted ||
        activeGen !== this.embeddingGeneration ||
        !this.db.open ||
        this.getIndexMode() !== 'embeddings'
      ) {
        return;
      }
      await this.runEmbeddingLoop(activeGen, controller.signal);
    })().finally(() => {
      if (this.embeddingPromise === run) {
        this.embeddingPromise = null;
      }
      if (this.embeddingAbortController === controller) {
        this.embeddingAbortController = null;
      }
    });

    this.embeddingPromise = run;
    return run;
  }

  /** Runs (or joins) the active embedding pass until all eligible chunks are embedded or an error degrades it. */
  async runEmbeddingPass(): Promise<void> {
    await this.scheduleEmbeddingPass();
  }

  private async runEmbeddingLoop(gen: number, signal: AbortSignal): Promise<void> {
    this.embeddingRunning = true;
    try {
      while (
        !this.stopped &&
        !signal.aborted &&
        gen === this.embeddingGeneration &&
        this.db.open
      ) {
        // Strict privacy guard: never contact any embedding endpoint in 'off' or 'keyword' mode.
        if (this.getIndexMode() !== 'embeddings') {
          break;
        }

        const embedCfg = this.resolveEmbeddingClient({
          timeoutMs: this.embeddingTimeoutMs,
          cancelSignal: signal,
        });
        if (!embedCfg) {
          break;
        }

        const maxAgeDays = this.getEmbeddingMaxAgeDays();
        const cutoffMs = embeddingCutoffMs(maxAgeDays, this.nowFn());
        const queryParams: Array<string | number> = [embedCfg.modelId];
        const ageSql =
          cutoffMs !== null
            ? 'AND COALESCE(c.turn_at, s.last_turn_at, s.updated_at) >= ?'
            : '';
        if (cutoffMs !== null) {
          queryParams.push(cutoffMs);
        }
        queryParams.push(this.embeddingBatchSize);

        // Prioritize newest conversations first so recent chats become semantically searchable right away.
        const pending = this.db
          .prepare(
            `SELECT
               c.chunk_sha256,
               c.content,
               c.tool_summary,
               MAX(COALESCE(s.last_turn_at, s.updated_at)) AS conv_recency,
               MAX(COALESCE(c.turn_at, s.last_turn_at, s.updated_at)) AS chunk_recency
             FROM transcript_chunks c
             JOIN transcript_sources s ON s.source_key = c.source_key
             LEFT JOIN transcript_chunk_embeddings e
               ON e.chunk_sha256 = c.chunk_sha256 AND e.embedding_model = ?
             WHERE e.chunk_sha256 IS NULL
               AND s.agent != 'shell'
               ${ageSql}
             GROUP BY c.chunk_sha256
             ORDER BY conv_recency DESC, chunk_recency DESC, MIN(c.ordinal) ASC
             LIMIT ?`,
          )
          .all(...queryParams) as Array<{
          chunk_sha256: string;
          content: string;
          tool_summary: string;
        }>;

        if (pending.length === 0) {
          this.lastEmbeddingError = null;
          break;
        }

        const inputs = pending.map((p) => formatChunkEmbeddingInput(p.content, p.tool_summary));
        let vectors: number[][] | null = null;
        let lastErrMsg = '';
        let cancelled = false;

        for (let attempt = 0; attempt <= this.embeddingRetryDelaysMs.length; attempt++) {
          if (
            this.stopped ||
            signal.aborted ||
            gen !== this.embeddingGeneration ||
            !this.db.open ||
            this.getIndexMode() !== 'embeddings'
          ) {
            cancelled = true;
            break;
          }

          try {
            const res = await embedCfg.client.embed(embedCfg.modelId, inputs, {
              timeoutMs: this.embeddingTimeoutMs,
            });
            vectors = res.embeddings;
            break;
          } catch (err) {
            if (
              this.stopped ||
              signal.aborted ||
              gen !== this.embeddingGeneration ||
              !this.db.open ||
              this.getIndexMode() !== 'embeddings'
            ) {
              cancelled = true;
              break;
            }
            lastErrMsg = sanitizeErrorMessage(err);
            const delayMs = this.embeddingRetryDelaysMs[attempt];
            if (delayMs === undefined || !isRetryableEmbeddingError(err)) {
              break;
            }
            this.logger?.warn(
              { attempt: attempt + 1, delayMs, batchSize: pending.length, err: lastErrMsg },
              'transcript search embedding batch failed transiently; retrying',
            );
            const slept = await sleepAbortable(delayMs, signal);
            if (
              !slept ||
              this.stopped ||
              gen !== this.embeddingGeneration ||
              !this.db.open ||
              this.getIndexMode() !== 'embeddings'
            ) {
              cancelled = true;
              break;
            }
          }
        }

        if (cancelled) {
          break;
        }

        if (!vectors) {
          this.lastEmbeddingError = lastErrMsg || 'Embedding batch failed';
          this.logger?.warn(
            { batchSize: pending.length, err: this.lastEmbeddingError },
            'transcript search embedding batch failed; degrading to keyword search',
          );
          break;
        }

        if (
          this.stopped ||
          signal.aborted ||
          gen !== this.embeddingGeneration ||
          !this.db.open ||
          this.getIndexMode() !== 'embeddings'
        ) {
          break;
        }

        const now = this.nowFn();
        const saveTx = this.db.transaction(() => {
          const stmt = this.db.prepare(
            `INSERT INTO transcript_chunk_embeddings (
               chunk_sha256, embedding_model, embedding, updated_at
             ) VALUES (?, ?, ?, ?)
             ON CONFLICT (chunk_sha256, embedding_model) DO UPDATE SET
               embedding = excluded.embedding,
               updated_at = excluded.updated_at`,
          );
          let saved = 0;
          for (let i = 0; i < pending.length; i++) {
            const item = pending[i]!;
            const vec = vectors[i];
            if (!vec || vec.length === 0) continue;
            stmt.run(item.chunk_sha256, embedCfg.modelId, encodeEmbedding(vec), now);
            saved++;
          }
          return saved;
        });
        const savedCount = saveTx();
        if (savedCount === 0) {
          this.lastEmbeddingError = 'Embedding endpoint returned empty vectors.';
          break;
        }
        this.lastEmbeddingError = null;
      }
    } finally {
      this.embeddingRunning = false;
    }
  }

  /** Returns live index health, counts, backfill progress, and embedding readiness. */
  getStatus(): TranscriptSearchStatus {
    const mode = this.getIndexMode();
    const maxAgeDays = this.getEmbeddingMaxAgeDays();
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM transcript_sources WHERE backfill_status = 'ok') AS source_count,
           (SELECT COUNT(*) FROM transcript_chunks) AS chunk_count,
           (SELECT COUNT(*) FROM transcript_sources WHERE backfill_status = 'pending') AS bf_pending,
           (SELECT COUNT(*) FROM transcript_sources WHERE kind = 'coding' AND agent IN ('codex', 'opencode') AND backfill_status = 'ok') AS bf_completed,
           (SELECT COUNT(*) FROM transcript_sources WHERE backfill_status = 'failed') AS bf_failed`,
      )
      .get() as {
      source_count: number;
      chunk_count: number;
      bf_pending: number;
      bf_completed: number;
      bf_failed: number;
    };

    const latestFailed = this.db
      .prepare(
        `SELECT backfill_error FROM transcript_sources
         WHERE backfill_status = 'failed' AND backfill_error IS NOT NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as { backfill_error: string } | undefined;

    const target = resolveEmbeddingTarget(this.db, this.settingsEncKey);
    const embeddingConfigured = target !== null && target.keyError === null;
    const embeddingProviderLabel = target?.providerLabel ?? null;
    const embeddingBaseUrl = target?.baseUrl ?? null;
    const embeddingModelId = target?.modelId ?? null;

    // Strict privacy guard: never join `transcript_chunk_embeddings` when mode is 'off' or 'keyword'.
    let embeddedCount = 0;
    let pendingEmbeddings = 0;
    if (mode === 'embeddings' && embeddingConfigured && embeddingModelId && counts.chunk_count > 0) {
      const embRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM transcript_chunks c
           INNER JOIN transcript_chunk_embeddings e
             ON e.chunk_sha256 = c.chunk_sha256 AND e.embedding_model = ?`,
        )
        .get(embeddingModelId) as { cnt: number };
      embeddedCount = embRow.cnt;

      const cutoffMs = embeddingCutoffMs(maxAgeDays, this.nowFn());
      if (cutoffMs !== null) {
        const pendingRow = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM transcript_chunks c
             JOIN transcript_sources s ON s.source_key = c.source_key
             LEFT JOIN transcript_chunk_embeddings e
               ON e.chunk_sha256 = c.chunk_sha256 AND e.embedding_model = ?
             WHERE e.chunk_sha256 IS NULL
               AND s.agent != 'shell'
               AND COALESCE(c.turn_at, s.last_turn_at, s.updated_at) >= ?`,
          )
          .get(embeddingModelId, cutoffMs) as { cnt: number };
        pendingEmbeddings = pendingRow.cnt;
      } else {
        pendingEmbeddings = Math.max(0, counts.chunk_count - embeddedCount);
      }
    }

    let degradedError: string | null = mode === 'off' ? null : this.lastScanError;
    if (mode === 'embeddings') {
      if (!embeddingConfigured) {
        degradedError = target?.keyError
          ? `${target.keyError} Using keyword search only.`
          : 'No embedding provider is configured in Settings → Providers and Models. Using keyword search only.';
      } else if (this.lastEmbeddingError) {
        degradedError = `Embedding endpoint unavailable (${this.lastEmbeddingError}). Using keyword search only.`;
      }
    }

    let state: TranscriptSearchStatus['state'];
    if (mode === 'off') {
      state = 'disabled';
    } else if (this.scanning) {
      state = 'indexing';
    } else if (this.backfillRunning) {
      state = 'backfilling';
    } else if (degradedError !== null) {
      state = 'degraded';
    } else if (mode === 'embeddings' && (this.embeddingRunning || pendingEmbeddings > 0)) {
      state = 'indexing';
    } else {
      state = 'idle';
    }

    return {
      mode,
      state,
      sourceCount: counts.source_count,
      chunkCount: counts.chunk_count,
      embeddedCount,
      pendingEmbeddings,
      backfill: {
        pending: counts.bf_pending,
        completed: counts.bf_completed,
        failed: counts.bf_failed,
        running: this.backfillRunning,
        lastError: latestFailed?.backfill_error ?? this.lastBackfillError,
      },
      embeddingConfigured,
      embeddingProviderLabel,
      embeddingBaseUrl,
      embeddingModelId,
      embeddingMaxAgeDays: maxAgeDays,
      degradedError,
    };
  }

  /**
   * Executes a full-text FTS5 (or opt-in hybrid BM25 + cosine) search over
   * indexed coding-agent and Pocket Agent transcripts.
   *
   * Privacy & performance invariants:
   * - Never logs raw query text or snippets.
   * - In `'off'` or `'keyword'` mode, never contacts any embedding endpoint and
   *   never joins `transcript_chunk_embeddings`.
   * - In `'embeddings'` mode, embeds `[query]` once with a short query timeout
   *   and degrades cleanly to keyword-only on timeout/error/unconfigured model.
   * - Vector scan pre-filters in SQL and omits `c.content`, fetching content
   *   lazily only for winning semantic-only hits.
   */
  async search(req: TranscriptSearchRequest): Promise<TranscriptSearchResponse> {
    const query = req.query.trim();
    const indexMode = this.getIndexMode();

    if (indexMode === 'off') {
      const status = this.getStatus();
      return {
        query,
        mode: 'disabled',
        degradedReason: 'Transcript search indexing is turned off.',
        status,
        hits: [],
      };
    }

    let resolvedCwdFilter: string | null = null;
    let resolvedCwdFilterKey: string | null = null;
    if (req.cwd) {
      try {
        resolvedCwdFilter = await this.workspaces.resolveWorkspacePath(req.cwd);
        resolvedCwdFilterKey = canonicalPathKey(resolvedCwdFilter);
      } catch (err) {
        if (err instanceof WorkspaceError && err.code === 'not_found') {
          const status = this.getStatus();
          return {
            query,
            mode:
              indexMode === 'embeddings'
                ? status.degradedError
                  ? 'degraded'
                  : 'hybrid'
                : 'keyword',
            degradedReason: indexMode === 'embeddings' ? status.degradedError : null,
            status,
            hits: [],
          };
        }
        throw err;
      }
    }

    const limit = Math.max(1, Math.min(50, Math.floor(req.limit ?? 20)));
    const fetchLimit = Math.max(limit * 15, 250);

    const filterClauses: string[] = ["s.agent != 'shell'"];
    const filterParams: Array<string | number> = [];

    if (req.kind && req.kind !== 'all') {
      filterClauses.push('s.kind = ?');
      filterParams.push(req.kind);
    }
    if (req.agents && req.agents.length > 0) {
      filterClauses.push(`s.agent IN (${req.agents.map(() => '?').join(', ')})`);
      filterParams.push(...req.agents);
    }
    if (req.plannerWorkspaceId) {
      filterClauses.push('s.planner_workspace_id = ?');
      filterParams.push(req.plannerWorkspaceId);
    }
    if (resolvedCwdFilter !== null) {
      // Pre-filter coding paths in SQL (case-insensitive superset) before the
      // vector scan; exact `isContained` containment is still enforced in JS below.
      const cwdWithSep = resolvedCwdFilter.endsWith(path.sep)
        ? resolvedCwdFilter
        : `${resolvedCwdFilter}${path.sep}`;
      filterClauses.push(
        "s.kind = 'coding' AND s.cwd IS NOT NULL AND (LOWER(s.cwd) = LOWER(?) OR LOWER(s.cwd) LIKE LOWER(?) ESCAPE '\\')",
      );
      filterParams.push(resolvedCwdFilter, `${escapeSqlLikePrefix(cwdWithSep)}%`);
    }
    if (req.dateFrom !== undefined) {
      filterClauses.push('COALESCE(c.turn_at, s.last_turn_at, s.updated_at) >= ?');
      filterParams.push(req.dateFrom);
    }
    if (req.dateTo !== undefined) {
      filterClauses.push('COALESCE(c.turn_at, s.last_turn_at, s.updated_at) <= ?');
      filterParams.push(req.dateTo);
    }
    if (!req.includeHidden) {
      filterClauses.push(
        "(s.kind != 'coding' OR s.conversation_id IS NULL OR NOT EXISTS (SELECT 1 FROM hidden_chats h WHERE h.conversation_id = s.conversation_id))",
      );
    }

    // 1. FTS5 keyword search (+ CJK fallback).
    const ftsQuery = buildTranscriptFtsQuery(query);
    let rawRows: RawSearchRow[] = [];

    if (ftsQuery) {
      const whereSql = ['transcript_chunks_fts MATCH ?', ...filterClauses].join(' AND ');
      try {
        rawRows = this.db
          .prepare(
            `SELECT
               c.id AS chunk_id,
               c.source_key,
               c.ordinal,
               c.turn_index,
               c.event_id,
               c.title_snapshot,
               c.tool_summary,
               c.content,
               c.turn_at,
               s.kind,
               s.agent,
               s.session_id,
               s.conversation_id,
               s.planner_chat_id,
               s.planner_workspace_id,
               s.cwd,
               s.title,
               s.git_branch,
               s.last_turn_at,
               s.updated_at AS source_updated_at,
               bm25(transcript_chunks_fts) AS rank
             FROM transcript_chunks_fts
             JOIN transcript_chunks c ON c.id = transcript_chunks_fts.rowid
             JOIN transcript_sources s ON s.source_key = c.source_key
             WHERE ${whereSql}
             ORDER BY rank ASC
             LIMIT ?`,
          )
          .all(ftsQuery, ...filterParams, fetchLimit) as RawSearchRow[];
      } catch {
        // Ignore FTS5 syntax edge cases without logging raw query text.
        rawRows = [];
      }
    }

    // CJK fallback (matches Notes search PA-298 behavior): FTS5 unicode61 indexes
    // contiguous Han runs as single tokens, so fall back to bounded escaped LIKE.
    if (rawRows.length === 0 && /\p{Script=Han}/u.test(query)) {
      const cjkTerms = query
        .split(/\s+/)
        .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ''))
        .filter((t) => /\p{Script=Han}/u.test(t))
        .slice(0, 6);
      if (cjkTerms.length > 0) {
        const termClauses: string[] = [];
        const termParams: string[] = [];
        for (const term of cjkTerms) {
          const pat = `%${escapeSqlLikePrefix(term)}%`;
          termClauses.push(
            "(c.content LIKE ? ESCAPE '\\' OR c.title_snapshot LIKE ? ESCAPE '\\' OR c.tool_summary LIKE ? ESCAPE '\\')",
          );
          termParams.push(pat, pat, pat);
        }
        const whereSql = [`(${termClauses.join(' OR ')})`, ...filterClauses].join(' AND ');
        rawRows = this.db
          .prepare(
            `SELECT
               c.id AS chunk_id,
               c.source_key,
               c.ordinal,
               c.turn_index,
               c.event_id,
               c.title_snapshot,
               c.tool_summary,
               c.content,
               c.turn_at,
               s.kind,
               s.agent,
               s.session_id,
               s.conversation_id,
               s.planner_chat_id,
               s.planner_workspace_id,
               s.cwd,
               s.title,
               s.git_branch,
               s.last_turn_at,
               s.updated_at AS source_updated_at,
               -1.0 AS rank
             FROM transcript_chunks c
             JOIN transcript_sources s ON s.source_key = c.source_key
             WHERE ${whereSql}
             ORDER BY COALESCE(c.turn_at, s.last_turn_at, s.updated_at) DESC
             LIMIT ?`,
          )
          .all(...termParams, ...filterParams, fetchLimit) as RawSearchRow[];
      }
    }

    const roots = this.workspaces.getRoots();
    const isRowAllowed = (row: Pick<SearchMetadataRow, 'kind' | 'cwd'>): boolean => {
      if (row.kind !== 'coding') return true;
      if (!row.cwd) return false;
      // Defense in depth: verify coding transcript cwd is still inside a configured root.
      if (!roots.some((root) => isContained(root, row.cwd!))) return false;
      if (resolvedCwdFilter !== null && resolvedCwdFilterKey !== null) {
        const matchesTarget =
          canonicalPathKey(row.cwd) === resolvedCwdFilterKey ||
          isContained(resolvedCwdFilter, row.cwd);
        if (!matchesTarget) return false;
      }
      return true;
    };

    const ftsById = new Map<
      number,
      { row: RawSearchRow; bm25Score: number; effectiveTime: number }
    >();
    for (const row of rawRows) {
      if (!isRowAllowed(row)) continue;
      const bm25Score = clampScore(normalizeBm25(row.rank));
      const effectiveTime = row.turn_at ?? row.last_turn_at ?? row.source_updated_at;
      ftsById.set(row.chunk_id, { row, bm25Score, effectiveTime });
    }

    // 2. Semantic query embedding + pre-filtered cosine scan (strictly opt-in: 'embeddings' only).
    let responseMode: TranscriptSearchExecutionMode = 'keyword';
    let degradedReason: string | null = null;
    let queryVector: number[] | null = null;
    let activeEmbeddingModelId: string | null = null;

    if (indexMode === 'embeddings') {
      const target = resolveEmbeddingTarget(this.db, this.settingsEncKey);
      if (!target || target.keyError) {
        responseMode = 'degraded';
        degradedReason = target?.keyError
          ? `${target.keyError} Using keyword search only.`
          : 'No embedding provider is configured in Settings → Providers and Models. Using keyword search only.';
      } else {
        const embedCfg = this.resolveEmbeddingClient({
          timeoutMs: this.queryEmbeddingTimeoutMs,
        });
        if (!embedCfg) {
          responseMode = 'degraded';
          degradedReason =
            'No embedding provider is configured in Settings → Providers and Models. Using keyword search only.';
        } else {
          try {
            const embRes = await embedCfg.client.embed(embedCfg.modelId, [query], {
              timeoutMs: this.queryEmbeddingTimeoutMs,
            });
            const vec = embRes.embeddings[0] ?? null;
            if (vec && vec.length > 0) {
              queryVector = vec;
              activeEmbeddingModelId = embedCfg.modelId;
              responseMode = 'hybrid';
              this.lastEmbeddingError = null;
            } else {
              responseMode = 'degraded';
              this.lastEmbeddingError = 'Embedding endpoint returned an empty vector.';
              degradedReason = `Embedding endpoint unavailable (${this.lastEmbeddingError}). Using keyword search only.`;
            }
          } catch (err) {
            const errMsg = sanitizeErrorMessage(err);
            this.lastEmbeddingError = errMsg;
            this.logger?.warn(
              { err: errMsg },
              'transcript search query embedding failed; degrading to keyword search',
            );
            responseMode = 'degraded';
            degradedReason = `Embedding endpoint unavailable (${errMsg}). Using keyword search only.`;
          }
        }
      }
    }

    interface ScoredCandidate {
      row: SearchMetadataRow;
      content?: string;
      rawScore: number;
      matchType: TranscriptSearchMatchType;
      effectiveTime: number;
    }

    const candidates = new Map<number, ScoredCandidate>();
    for (const [chunkId, { row, bm25Score, effectiveTime }] of ftsById.entries()) {
      candidates.set(chunkId, {
        row,
        content: row.content,
        rawScore: clampScore(queryVector ? 0.5 * bm25Score : bm25Score),
        matchType: 'keyword',
        effectiveTime,
      });
    }

    if (queryVector && activeEmbeddingModelId) {
      const vecWhereSql = filterClauses.join(' AND ');
      // Select metadata + embedding BLOB only (omitting `c.content`) so large vector scans stay fast.
      const vecRows = this.db
        .prepare(
          `SELECT
             c.id AS chunk_id,
             c.source_key,
             c.ordinal,
             c.turn_index,
             c.event_id,
             c.title_snapshot,
             c.tool_summary,
             c.turn_at,
             s.kind,
             s.agent,
             s.session_id,
             s.conversation_id,
             s.planner_chat_id,
             s.planner_workspace_id,
             s.cwd,
             s.title,
             s.git_branch,
             s.last_turn_at,
             s.updated_at AS source_updated_at,
             e.embedding
           FROM transcript_chunks c
           JOIN transcript_sources s ON s.source_key = c.source_key
           INNER JOIN transcript_chunk_embeddings e
             ON e.chunk_sha256 = c.chunk_sha256 AND e.embedding_model = ?
           WHERE ${vecWhereSql}`,
        )
        .all(activeEmbeddingModelId, ...filterParams) as RawVectorRow[];

      for (const vr of vecRows) {
        if (!isRowAllowed(vr)) continue;
        const buf = vr.embedding;
        if (!buf || buf.byteLength < 4) continue;
        const floatLen = Math.floor(buf.byteLength / 4);
        // Ensure 4-byte alignment for Float32Array view; copy only when misaligned.
        const floatView =
          buf.byteOffset % 4 === 0
            ? new Float32Array(buf.buffer, buf.byteOffset, floatLen)
            : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + floatLen * 4));
        const cosine = cosineSimilarity(queryVector, floatView);

        const existingFts = ftsById.get(vr.chunk_id);
        if (existingFts) {
          if (cosine > 0) {
            const blended = clampScore(0.5 * existingFts.bm25Score + 0.5 * Math.max(0, cosine));
            candidates.set(vr.chunk_id, {
              row: existingFts.row,
              content: existingFts.row.content,
              rawScore: blended,
              matchType: 'hybrid',
              effectiveTime: existingFts.effectiveTime,
            });
          }
        } else if (cosine > MIN_SEMANTIC_COSINE) {
          const effectiveTime = vr.turn_at ?? vr.last_turn_at ?? vr.source_updated_at;
          candidates.set(vr.chunk_id, {
            row: vr,
            rawScore: clampScore(0.5 * cosine),
            matchType: 'semantic',
            effectiveTime,
          });
        }
      }
    }

    const sortedCandidates = [...candidates.values()];
    if (req.sort === 'recent') {
      sortedCandidates.sort(
        (a, b) =>
          b.effectiveTime - a.effectiveTime ||
          b.rawScore - a.rawScore ||
          a.row.source_key.localeCompare(b.row.source_key) ||
          a.row.ordinal - b.row.ordinal,
      );
    } else {
      sortedCandidates.sort(
        (a, b) =>
          b.rawScore - a.rawScore ||
          b.effectiveTime - a.effectiveTime ||
          a.row.source_key.localeCompare(b.row.source_key) ||
          a.row.ordinal - b.row.ordinal,
      );
    }

    interface SelectedHit {
      row: SearchMetadataRow;
      content?: string;
      score: number;
      matchType: TranscriptSearchMatchType;
      additionalMatches: number;
    }

    const selected: SelectedHit[] = [];
    if (req.groupByChat) {
      const byChat = new Map<string, SelectedHit>();
      for (const item of sortedCandidates) {
        const existing = byChat.get(item.row.source_key);
        if (!existing) {
          const score =
            item.rawScore > 0 ? Math.max(0.0001, Number(item.rawScore.toFixed(4))) : 0;
          const entry: SelectedHit = {
            row: item.row,
            ...(item.content !== undefined ? { content: item.content } : {}),
            score,
            matchType: item.matchType,
            additionalMatches: 0,
          };
          byChat.set(item.row.source_key, entry);
          selected.push(entry);
        } else {
          existing.additionalMatches++;
        }
      }
    } else {
      for (const item of sortedCandidates) {
        const score = item.rawScore > 0 ? Math.max(0.0001, Number(item.rawScore.toFixed(4))) : 0;
        selected.push({
          row: item.row,
          ...(item.content !== undefined ? { content: item.content } : {}),
          score,
          matchType: item.matchType,
          additionalMatches: 0,
        });
      }
    }

    const top = selected.slice(0, limit);

    // Fetch `content` lazily only for winning semantic-only hits not already returned by FTS5.
    const missingContentIds = top
      .filter((item) => item.content === undefined)
      .map((item) => item.row.chunk_id);
    if (missingContentIds.length > 0) {
      const placeholders = missingContentIds.map(() => '?').join(',');
      const contentRows = this.db
        .prepare(`SELECT id, content FROM transcript_chunks WHERE id IN (${placeholders})`)
        .all(...missingContentIds) as Array<{ id: number; content: string }>;
      const contentById = new Map(contentRows.map((r) => [r.id, r.content]));
      for (const item of top) {
        if (item.content === undefined) {
          item.content = contentById.get(item.row.chunk_id) ?? '';
        }
      }
    }

    // Build live-session lookup maps once per request.
    const liveSessions = this.sessions
      .list()
      .filter((s) => s.status === 'starting' || s.status === 'running');
    const liveSessionById = new Map(liveSessions.map((s) => [s.id, s]));
    const liveSessionByConvId = new Map<string, (typeof liveSessions)[number]>();
    for (const s of liveSessions) {
      if (s.agentSessionId) liveSessionByConvId.set(s.agentSessionId, s);
    }

    const hits: TranscriptSearchHit[] = top.map(
      ({ row, content, score, matchType, additionalMatches }) => {
        const isPlanner = row.kind === 'planner';
        const liveCodingSession = !isPlanner
          ? (row.conversation_id ? liveSessionByConvId.get(row.conversation_id) : undefined) ??
            (row.session_id ? liveSessionById.get(row.session_id) : undefined)
          : undefined;
        const live = isPlanner
          ? Boolean(row.planner_chat_id && this.plannerChats.isBusy(row.planner_chat_id))
          : Boolean(liveCodingSession);

        const agentDisplayName = isPlanner
          ? 'Pocket Agent'
          : (this.agents.get(row.agent)?.displayName ?? defaultAgentDisplayName(row.agent));

        const plannerWorkspaceName =
          isPlanner && row.planner_workspace_id
            ? (this.plannerWorkspaces.get(row.planner_workspace_id)?.name ?? null)
            : null;

        const workspaceLabel = !isPlanner && row.cwd ? this.workspaces.labelFor(row.cwd) : null;
        const snippet = buildHighlightedSnippet(content ?? '', row.tool_summary, query);

        return {
          sourceKey: row.source_key,
          kind: row.kind,
          agent: row.agent,
          agentDisplayName,
          title:
            row.title ||
            row.title_snapshot ||
            (isPlanner ? 'Untitled chat' : 'Untitled conversation'),
          sessionId: isPlanner ? null : (liveCodingSession?.id ?? row.session_id),
          conversationId: isPlanner ? null : row.conversation_id,
          plannerChatId: isPlanner ? row.planner_chat_id : null,
          plannerWorkspaceId: isPlanner ? row.planner_workspace_id : null,
          plannerWorkspaceName,
          cwd: isPlanner ? null : row.cwd,
          workspaceLabel,
          gitBranch: isPlanner ? null : row.git_branch,
          live,
          turnIndex: row.turn_index,
          eventId: row.event_id,
          turnAt: row.turn_at,
          updatedAt: row.source_updated_at,
          snippet,
          toolSummary: row.tool_summary ? row.tool_summary : null,
          score,
          matchType,
          additionalMatches,
        };
      },
    );

    const status = this.getStatus();
    return {
      query,
      mode: responseMode,
      degradedReason,
      status,
      hits,
    };
  }
}
