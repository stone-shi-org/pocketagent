import crypto from 'node:crypto';
import type { PromptImage, QueuedRunSummary } from '@pocketagent/protocol';
import type { Db, SessionPromptQueueRow } from '../db/index.js';
import {
  deleteQueuedPrompt,
  insertQueuedPrompt,
  markQueuedPromptsFailed,
  readQueuedPrompt,
  readQueuedPrompts,
  rekeyQueuedPrompt,
  updateQueuedPromptTreeRoot,
} from '../db/index.js';
import { treeRootOf } from '../git/worktree-paths.js';
import type { QueueStore, QueuedItem, RunQueue } from '../runs/queue.js';
import type { SessionManager, StructuredLikeSession } from './manager.js';
import { StructuredSession } from './structured-session.js';

/**
 * The third paragraph of PA-11 + PA-199 Round 7 revised C1 / Round 8 S1: the
 * chokepoint for **human/interactive** prompts into structured sessions (WS
 * `prompt`, web UI, MCP `send_prompt`).
 *
 * Machine prompts (`send_instruction` and webhook per-issue `followUp`) NEVER
 * enter `session_prompt_queue`: when a session is not resuming they go direct
 * (preserving `directoryPolicy: 'allow'`, `skip-queue`, and live steering), and
 * when a session is resuming they refuse (`send_instruction`) or stay a durable
 * queued webhook delivery (`webhook_deliveries`).
 *
 * Standing rules:
 * - **Never silent.** The client is told immediately (`prompt_queued`), and
 *   again when the prompt is finally sent or cancelled.
 * - **Never lost.** Queued rows outlive the process, and a failed automatic
 *   boot re-activation persists `failed_reason` on the row rather than
 *   deleting it silently.
 * - **Always escapable.** `force` sends it anyway once the session is live;
 *   rows parked with `failed_reason` are never re-activated in place — the UI
 *   offers **Continue in chat** (handing off into the existing finished-chat
 *   `POST /api/sessions` resume flow and deleting the kept row) or **Cancel**.
 */

export type HumanQueueOrigin = 'human' | 'mcp';

const HUMAN_QUEUE_ORIGINS = new Set<string>(['human', 'mcp']);

function assertHumanQueueOrigin(origin: string | undefined): HumanQueueOrigin {
  if (origin === undefined) return 'human';
  if (!HUMAN_QUEUE_ORIGINS.has(origin)) {
    throw new Error(
      `PromptQueueService accepts only human/mcp origins (got "${origin}"); machine prompts must never enter session_prompt_queue.`,
    );
  }
  return origin as HumanQueueOrigin;
}

export interface PromptQueueOptions {
  db: Db;
  sessions: SessionManager;
  queue: RunQueue;
  logger?: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  now?: () => number;
}

/** How a queued prompt reports back to whoever is attached. */
export interface PromptQueueListener {
  onQueued(
    sessionId: string,
    promptId: string,
    position: number,
    treeRoot: string,
    waitingForResume?: boolean,
    failedReason?: string | null,
    text?: string,
  ): void;
  onReleased(sessionId: string, promptId: string, reason: 'sent' | 'cancelled'): void;
}

export interface SubmitPromptOptions {
  /** Optional inline image for immediate `StructuredSession.prompt(text, image)` delivery. */
  image?: PromptImage;
  /** Explicit human/MCP origin stamped right before `session.prompt(...)` (only when idle / no SDK turn active). Defaults to `{ origin: 'human' }`. */
  turnContext?: { origin: HumanQueueOrigin };
}

export type SubmitOutcome =
  | { queued: false; sent: boolean; full?: true }
  | { queued: true; promptId: string; position: number; treeRoot: string };

export class PromptQueueService {
  private readonly db: Db;
  private readonly listeners = new Set<PromptQueueListener>();
  /** PA-199 (Round 4 §2 / Round 8 S1): boot-gate predicates. */
  private isSessionResumingFn: (sessionId: string) => boolean = () => false;
  private reservedTreeRootsProvider: () => string[] = () => [];
  private resumingTreeRootForFn: (sessionId: string) => string | null = () => null;
  /**
   * In-memory origin tag (`'human' | 'mcp'`) for queued prompts submitted during
   * this server lifetime. Machine origins are rejected at enqueue time and
   * asserted absent in `markSessionReactivationFailed` (R7-3).
   */
  private readonly originByPromptId = new Map<string, HumanQueueOrigin>();

  constructor(private readonly opts: PromptQueueOptions) {
    this.db = opts.db;
    opts.queue.register(this.store);
  }

  /** PA-199 (Round 4 §2): wire boot-gate predicates so resuming sessions hold their trees cleanly. */
  setBootGateGuards(guards: {
    isSessionResuming: (sessionId: string) => boolean;
    reservedTreeRoots: () => string[];
    resumingTreeRootFor: (sessionId: string) => string | null;
  }): void {
    this.isSessionResumingFn = guards.isSessionResuming;
    this.reservedTreeRootsProvider = guards.reservedTreeRoots;
    this.resumingTreeRootForFn = guards.resumingTreeRootFor;
  }

  /** PA-199: true when `promptId` targets a session currently in the boot gate (excluding failed-reactivation rows). */
  isPromptWaitingForResume(promptId: string): boolean {
    const row = readQueuedPrompt(this.db, promptId);
    if (row === null) return false;
    if (row.failed_reason !== null && row.failed_reason !== undefined) return false;
    return this.isSessionResumingFn(row.session_id);
  }

  /** PA-199 (Round 5 B1 / Round 6 Nit 2): persisted failure reason on the queue row, if any. */
  failedReasonForPrompt(promptId: string): string | null {
    const row = readQueuedPrompt(this.db, promptId);
    return row?.failed_reason ?? null;
  }

  /**
   * PA-199 (Round 5 B1 / Round 6 Nit 2 / Round 7 R7-3 / Round 8 S1): persist
   * `failed_reason` directly onto every queued prompt row for `sessionId` when
   * automatic boot re-activation fails. Rows remain persisted in SQLite (NEVER
   * silently deleted), are removed from active `RunQueue` delivery so the tree
   * is freed immediately, and notify attached tabs with `failedReason` + `text`
   * for explicit "Continue in chat" or cancel.
   *
   * Guard (R7-3): asserts that only human/MCP-origin rows exist in this queue —
   * machine prompts must never enter `session_prompt_queue`.
   */
  markSessionReactivationFailed(sessionId: string, reason: string): void {
    const existingRows = readQueuedPrompts(this.db).filter((r) => r.session_id === sessionId);
    for (const row of existingRows) {
      const origin = this.originByPromptId.get(row.id);
      if (origin !== undefined && !HUMAN_QUEUE_ORIGINS.has(origin)) {
        throw new Error(
          `Invariant violation: non-human prompt ${row.id} (origin=${origin}) found in session_prompt_queue during markSessionReactivationFailed.`,
        );
      }
    }
    markQueuedPromptsFailed(this.db, sessionId, reason);
    const rows = readQueuedPrompts(this.db).filter((r) => r.session_id === sessionId);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      this.opts.queue.forget(row.id);
      for (const l of this.listeners) {
        l.onQueued(row.session_id, row.id, i + 1, row.tree_root, false, reason, row.text);
      }
    }
  }

  /**
   * PA-199 (Round 5 A3): highest `created_at` among active persisted queued
   * prompts for `sessionId` (excluding `failed_reason` rows kept for "Continue
   * in chat" / cancel).
   */
  private latestQueuedTimestampForSession(sessionId: string): number | null {
    let latest: number | null = null;
    for (const row of readQueuedPrompts(this.db)) {
      if (row.session_id !== sessionId) continue;
      if (row.failed_reason !== null && row.failed_reason !== undefined) continue;
      if (latest === null || row.created_at > latest) latest = row.created_at;
    }
    return latest;
  }

  private sendNow(
    session: StructuredLikeSession,
    text: string,
    opts?: SubmitPromptOptions,
  ): boolean {
    const origin = assertHumanQueueOrigin(opts?.turnContext?.origin);
    // PA-199 (Round 7 R7-4 / Round 8 R8-N2 / Round 9 R9-3): only stamp
    // `pendingTurnContext` when `startsNewTurnOnPrompt()` is true (no active
    // prompt turn or parked `ask_question`). A prompt into an already-active
    // turn joins it without starting a new turn, whereas a Claude
    // `StructuredSession` or `AgySession` kept busy only by background work /
    // wake-grace starts a brand-new turn and needs its new turn context.
    if (session.startsNewTurnOnPrompt()) {
      this.opts.sessions.setPendingTurnContext(session.id, { origin });
    }
    const sent =
      opts?.image && session instanceof StructuredSession
        ? session.prompt(text, opts.image)
        : session.prompt(text);
    if (sent) {
      this.opts.sessions.recordHumanPromptAt?.(session.id, this.now());
    }
    return sent;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  subscribe(listener: PromptQueueListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private readonly store: QueueStore = {
    pending: (): QueuedItem[] => {
      const items: QueuedItem[] = [];
      for (const row of readQueuedPrompts(this.db)) {
        // PA-199 (Round 5 B1 / Round 6 Nit 2 / Round 8 S1): ONLY rows explicitly
        // stamped with `failed_reason` by `markSessionReactivationFailed` stay
        // parked outside `RunQueue` for "Continue in chat" / cancel. Rows whose
        // session merely ended with status `'error'` without a failed boot
        // re-activation are NOT mislabelled here.
        if (row.failed_reason !== null && row.failed_reason !== undefined) continue;
        // Normalize against the resuming session's current resolved tree root
        // (e.g. if a symlink changed between queue time and boot) so the boot
        // reservation always covers this item without spinning `RunQueue.pump()`.
        const key = this.resumingTreeRootForFn(row.session_id) ?? row.tree_root;
        items.push({
          id: row.id,
          key,
          enqueuedAt: row.created_at,
          run: () => this.deliver(row.id, key),
        });
      }
      return items;
    },
    onQueued: (item, position): void => {
      const row = readQueuedPrompt(this.db, item.id);
      if (row === null) return;
      const waitingForResume = this.isSessionResumingFn(row.session_id);
      const failedReason = row.failed_reason ?? null;
      for (const l of this.listeners) {
        l.onQueued(
          row.session_id,
          row.id,
          position,
          item.key,
          waitingForResume,
          failedReason,
          failedReason !== null ? row.text : undefined,
        );
      }
    },
    onDequeued: (item, reason): void => {
      if (reason !== 'cancelled') return;
      const row = readQueuedPrompt(this.db, item.id);
      deleteQueuedPrompt(this.db, item.id);
      this.originByPromptId.delete(item.id);
      if (row === null) return;
      for (const l of this.listeners) l.onReleased(row.session_id, row.id, 'cancelled');
    },
  };

  /**
   * Deliver a human/MCP prompt into `session` now, or park it until earlier
   * queued prompts and any other occupant of the working tree conclude
   * (PA-199 Round 7 revised C1 / C2 / Round 8 R8-N1).
   *
   * Checks the boot gate FIRST so a prompt arriving during `reactivate()`'s
   * spawn window queues behind the resume prompt rather than cutting ahead of
   * it.
   */
  submit(
    session: StructuredLikeSession,
    text: string,
    opts?: SubmitPromptOptions,
  ): SubmitOutcome {
    const origin = assertHumanQueueOrigin(opts?.turnContext?.origin);
    // Round 6 C2: check the boot gate FIRST even when a live session object
    // already exists during `reactivate()`'s spawn window.
    if (this.isSessionResumingFn(session.id)) {
      const parked = this.submitForResumingSession(session.id, session.spec.cwd, text, {
        turnContext: { origin },
      });
      if (parked.queued) return parked;
      // Round 8 R8-N1: report queue-full distinctly so WS and MCP never
      // misreport it as "session not running" / `session_ended`.
      return { queued: false, sent: false, full: true };
    }

    const key = treeRootOf(session.spec.cwd);
    // Round 5 A3: if this session STILL has earlier queued prompts waiting in
    // `session_prompt_queue` (e.g. P1 queued during the boot gate while the
    // resume turn is now running), queue strictly behind them.
    const latestOwnQueuedAt = this.latestQueuedTimestampForSession(session.id);
    // Otherwise, whoever holds the tree might be this very session — a second
    // prompt into a session already mid-turn with no queued backlog goes
    // straight in.
    if (latestOwnQueuedAt === null && !this.isBlockedByOther(key, session.id)) {
      return { queued: false, sent: this.sendNow(session, text, { ...opts, turnContext: { origin } }) };
    }

    const id = crypto.randomUUID();
    const createdAt =
      latestOwnQueuedAt !== null ? Math.max(this.now(), latestOwnQueuedAt + 1) : this.now();
    const row: SessionPromptQueueRow = {
      id,
      session_id: session.id,
      tree_root: key,
      text,
      created_at: createdAt,
      failed_reason: null,
    };
    // Persisted before the enqueue, so a row is never queued with nothing to
    // send — the same ordering `parkDelivery` uses.
    insertQueuedPrompt(this.db, row);
    this.originByPromptId.set(id, origin);
    const ok = this.opts.queue.enqueue(
      { id, key, enqueuedAt: createdAt, run: () => this.deliver(id, key) },
      this.store,
    );
    if (!ok) {
      // A full queue must not swallow a human's message. Send it rather than
      // drop it: the depth cap exists to bound a machine-generated burst, and a
      // person pressing send is not that.
      deleteQueuedPrompt(this.db, id);
      this.originByPromptId.delete(id);
      this.opts.logger?.warn(
        { sessionId: session.id, treeRoot: key },
        'prompt queue is full; sending the prompt immediately rather than dropping it',
      );
      return { queued: false, sent: this.sendNow(session, text, { ...opts, turnContext: { origin } }) };
    }
    return {
      queued: true,
      promptId: id,
      position: this.opts.queue.positionOf(id) ?? 1,
      treeRoot: key,
    };
  }

  /**
   * PA-199 (Round 4 §2 / Round 7 revised C1): queue a human/MCP prompt for a
   * session currently inside the boot gate.
   */
  submitForResumingSession(
    sessionId: string,
    cwd: string,
    text: string,
    opts?: Pick<SubmitPromptOptions, 'turnContext'>,
  ):
    | { queued: true; promptId: string; position: number; treeRoot: string }
    | { queued: false; full: true } {
    const origin = assertHumanQueueOrigin(opts?.turnContext?.origin);
    const key = this.resumingTreeRootForFn(sessionId) ?? treeRootOf(cwd);
    const latestOwnQueuedAt = this.latestQueuedTimestampForSession(sessionId);
    const id = crypto.randomUUID();
    const createdAt =
      latestOwnQueuedAt !== null ? Math.max(this.now(), latestOwnQueuedAt + 1) : this.now();
    const row: SessionPromptQueueRow = {
      id,
      session_id: sessionId,
      tree_root: key,
      text,
      created_at: createdAt,
      failed_reason: null,
    };
    insertQueuedPrompt(this.db, row);
    this.originByPromptId.set(id, origin);
    const ok = this.opts.queue.enqueue(
      { id, key, enqueuedAt: createdAt, run: () => this.deliver(id, key) },
      this.store,
    );
    if (!ok) {
      deleteQueuedPrompt(this.db, id);
      this.originByPromptId.delete(id);
      return { queued: false, full: true };
    }
    return {
      queued: true,
      promptId: id,
      position: this.opts.queue.positionOf(id) ?? 1,
      treeRoot: key,
    };
  }

  /**
   * Is some *other* session mid-turn in this tree (or is a boot reservation
   * holding it while an interrupted session resumes)?
   */
  private isBlockedByOther(key: string, sessionId: string): boolean {
    for (const busy of this.opts.sessions.busyTreeRoots(sessionId)) {
      if (busy === key) return true;
    }
    for (const reserved of this.reservedTreeRootsProvider()) {
      if (reserved === key) return true;
    }
    const granted = this.opts.queue.grantedTo(key);
    if (granted === null) return false;
    if (granted === sessionId) return false;
    return true;
  }

  /** Hand a queued prompt to its session. Never throws. */
  private async deliver(promptId: string, key: string): Promise<void> {
    const release = (): void => this.opts.queue.release(key, promptId);
    const row = readQueuedPrompt(this.db, promptId);
    if (row === null) {
      this.originByPromptId.delete(promptId);
      release();
      return;
    }
    // PA-199 (Round 5 B1 / Round 6 Nit 2): if automatic boot re-activation
    // explicitly marked this row failed, keep it persisted outside `RunQueue`.
    if (row.failed_reason !== null && row.failed_reason !== undefined) {
      release();
      return;
    }
    // PA-199 (Round 5 A5): if this item was popped under a stale key while its
    // target session is still inside the boot gate, re-key it to the
    // reservation tree root and re-enqueue so it runs strictly after the
    // resuming prompt finishes.
    if (this.isSessionResumingFn(row.session_id)) {
      const reservedKey = this.resumingTreeRootForFn(row.session_id) ?? key;
      if (reservedKey !== row.tree_root) {
        updateQueuedPromptTreeRoot(this.db, row.id, reservedKey);
      }
      release();
      this.opts.queue.requeue(
        {
          id: row.id,
          key: reservedKey,
          enqueuedAt: row.created_at,
          run: () => this.deliver(row.id, reservedKey),
        },
        this.store,
      );
      return;
    }

    const session = this.opts.sessions.get(row.session_id);
    if (session === undefined || session.transport === 'terminal' || !session.isAlive()) {
      deleteQueuedPrompt(this.db, promptId);
      this.originByPromptId.delete(promptId);
      this.opts.logger?.warn(
        { sessionId: row.session_id, promptId },
        'a queued prompt outlived its session',
      );
      for (const l of this.listeners) l.onReleased(row.session_id, promptId, 'cancelled');
      release();
      return;
    }

    const origin = this.originByPromptId.get(promptId) ?? 'human';
    const ok = this.sendNow(session as StructuredLikeSession, row.text, {
      turnContext: { origin },
    });
    if (ok) {
      deleteQueuedPrompt(this.db, promptId);
      this.originByPromptId.delete(promptId);
      for (const l of this.listeners) {
        l.onReleased(row.session_id, promptId, 'sent');
      }
    } else {
      // PA-199 (Round 9 R9-2): never delete a prompt row if delivery was not
      // accepted (e.g. a continuation session died right at start). Keep it
      // persisted with `failed_reason` so the message is never lost.
      const reason = 'Session ended before prompt could be sent.';
      markQueuedPromptsFailed(this.db, row.session_id, reason);
      for (const l of this.listeners) {
        l.onQueued(row.session_id, promptId, 1, row.tree_root, false, reason, row.text);
      }
    }
    // On success the session is now mid-turn, so `busyTreeRoots` holds the tree
    // from here and the grant is redundant; releasing it is what lets the *next*
    // waiter be considered as soon as this turn ends rather than never.
    release();
    return Promise.resolve();
  }

  /**
   * PA-199 (Round 9 R9-1 / R9-2): server-side "Continue in chat" handoff for a
   * kept prompt row (`failed_reason !== null`). Atomically re-keys the row onto
   * `targetSession` (either an existing live conversation holder or a newly
   * created continuation session), clears `failed_reason`, enqueues it in
   * `RunQueue`, and pumps immediately. The row stays persisted in SQLite until
   * delivery is confirmed (`sendNow` returns `true`), so a reload, closed tab,
   * or unmounted client never loses the message.
   */
  handoffKeptPrompt(
    promptId: string,
    targetSession: StructuredLikeSession,
  ):
    | { delivered: 'sent' }
    | { delivered: 'queued'; position: number }
    | { delivered: 'failed'; reason: string }
    | null {
    const row = readQueuedPrompt(this.db, promptId);
    if (row === null) return null;
    const oldSessionId = row.session_id;
    const origin = this.originByPromptId.get(promptId) ?? 'human';
    const key = treeRootOf(targetSession.spec.cwd);
    const latestOwnQueuedAt = this.latestQueuedTimestampForSession(targetSession.id);
    const createdAt =
      latestOwnQueuedAt !== null ? Math.max(this.now(), latestOwnQueuedAt + 1) : this.now();

    this.opts.queue.forget(promptId);
    const updated = rekeyQueuedPrompt(this.db, promptId, {
      sessionId: targetSession.id,
      treeRoot: key,
      createdAt,
    });
    if (updated === 0) return null;
    this.originByPromptId.set(promptId, origin);

    if (oldSessionId !== targetSession.id) {
      for (const l of this.listeners) l.onReleased(oldSessionId, promptId, 'cancelled');
    }

    if (!targetSession.isAlive()) {
      const reason = 'Session ended before prompt could be sent.';
      markQueuedPromptsFailed(this.db, targetSession.id, reason);
      for (const l of this.listeners) {
        l.onQueued(targetSession.id, promptId, 1, key, false, reason, row.text);
      }
      return { delivered: 'failed', reason };
    }

    // Use `requeue` so an already-persisted kept prompt is never dropped by
    // depth caps, then pump immediately: if the tree is free and the target is
    // idle, `deliver()` runs synchronously and confirms delivery before deleting
    // the row; otherwise the row remains durably queued under `targetSession.id`.
    this.opts.queue.requeue(
      {
        id: promptId,
        key,
        enqueuedAt: createdAt,
        run: () => this.deliver(promptId, key),
      },
      this.store,
    );
    this.opts.queue.pump();

    const remaining = readQueuedPrompt(this.db, promptId);
    if (remaining === null) {
      return { delivered: 'sent' };
    }
    if (remaining.failed_reason !== null && remaining.failed_reason !== undefined) {
      return { delivered: 'failed', reason: remaining.failed_reason };
    }
    return { delivered: 'queued', position: this.opts.queue.positionOf(promptId) ?? 1 };
  }

  /**
   * PA-199 (Round 8 S1): cancel a queued or failed-reactivation prompt scoped
   * to `sessionId` (used by `DELETE /api/sessions/:id/queued-prompts/:promptId`
   * when "Continue in chat" hands off a kept prompt into a new continuation
   * session).
   */
  cancelForSession(sessionId: string, promptId: string): boolean {
    const row = readQueuedPrompt(this.db, promptId);
    if (row === null || row.session_id !== sessionId) return false;
    return this.resolve(promptId, 'cancel');
  }

  /**
   * A human's decision about their own waiting prompt.
   *
   * `force` is the only thing anywhere that bypasses tree occupancy, and it is
   * deliberately only available here — where a person is present to own the
   * consequence. A webhook's "run next" merely reorders waiters.
   */
  resolve(promptId: string, action: 'cancel' | 'force'): boolean {
    const row = readQueuedPrompt(this.db, promptId);
    if (row === null) return false;
    if (action === 'cancel') {
      if (this.opts.queue.cancel(promptId)) return true;
      if (
        this.isSessionResumingFn(row.session_id) ||
        (row.failed_reason !== null && row.failed_reason !== undefined)
      ) {
        deleteQueuedPrompt(this.db, promptId);
        this.originByPromptId.delete(promptId);
        for (const l of this.listeners) l.onReleased(row.session_id, promptId, 'cancelled');
        return true;
      }
      return false;
    }

    // Refuse to force-send while the target session is in the boot gate; the
    // row stays persisted and visible.
    if (this.isSessionResumingFn(row.session_id)) {
      return false;
    }

    // Prompts kept after a failed boot re-activation are never re-activated in
    // place (Round 8 S1); the UI hands them off via "Continue in chat" or
    // cancels them explicitly.
    if (row.failed_reason !== null && row.failed_reason !== undefined) {
      return false;
    }

    // Take it out of the queue first so the pump cannot also grant it, then
    // send it regardless of who holds the tree.
    this.opts.queue.forget(promptId);
    deleteQueuedPrompt(this.db, promptId);
    const origin = this.originByPromptId.get(promptId) ?? 'human';
    this.originByPromptId.delete(promptId);
    const session = this.opts.sessions.get(row.session_id);
    if (session === undefined || session.transport === 'terminal' || !session.isAlive()) {
      for (const l of this.listeners) l.onReleased(row.session_id, promptId, 'cancelled');
      return false;
    }
    const ok = this.sendNow(session as StructuredLikeSession, row.text, {
      turnContext: { origin },
    });
    this.opts.logger?.info(
      { sessionId: row.session_id, promptId, treeRoot: row.tree_root },
      'a queued prompt was sent by explicit request while another agent held the working tree',
    );
    for (const l of this.listeners) {
      l.onReleased(row.session_id, promptId, ok ? 'sent' : 'cancelled');
    }
    return ok;
  }

  /** Everything waiting, keyed by working tree, for the project tree's "Queued" group. */
  queuedByTree(): Map<string, QueuedRunSummary[]> {
    const byTree = new Map<string, QueuedRunSummary[]>();
    const preInitRankByTree = new Map<string, number>();
    for (const row of readQueuedPrompts(this.db)) {
      const treeRoot = this.resumingTreeRootForFn(row.session_id) ?? row.tree_root;
      const queuePosition = this.opts.queue.positionOf(row.id);
      const waitingForResume = this.isSessionResumingFn(row.session_id);
      const failedReason = row.failed_reason ?? null;
      if (queuePosition === null && !waitingForResume && failedReason === null) continue;
      let position: number;
      if (queuePosition !== null) {
        position = queuePosition;
      } else {
        const nextRank = (preInitRankByTree.get(treeRoot) ?? 0) + 1;
        preInitRankByTree.set(treeRoot, nextRank);
        position = this.opts.queue.depth(treeRoot) + nextRank;
      }
      const info = this.opts.sessions.find(row.session_id);
      const list = byTree.get(treeRoot) ?? [];
      list.push({
        id: row.id,
        kind: 'prompt',
        title: info?.title ?? 'Your message',
        webhookId: null,
        webhookName: null,
        sessionId: row.session_id,
        agent: info?.agent ?? null,
        agentDisplayName: info?.agentDisplayName ?? 'Agent',
        position,
        queuedAt: row.created_at,
        skipPermissionsEnabled: info?.skipPermissionsEnabled ?? false,
        resumesConversationId: null,
        ...(waitingForResume ? { waitingForResume: true } : {}),
        ...(failedReason !== null ? { failedReason } : {}),
      });
      byTree.set(treeRoot, list);
    }
    for (const [, list] of byTree) list.sort((a, b) => a.position - b.position);
    return byTree;
  }

  /** Queued prompts for one session, so a reattaching client (and MCP wait_for_turn) can show them. */
  forSession(
    sessionId: string,
  ): {
    promptId: string;
    position: number;
    treeRoot: string;
    waitingForResume: boolean;
    failedReason?: string | null;
    text?: string;
  }[] {
    const out: {
      promptId: string;
      position: number;
      treeRoot: string;
      waitingForResume: boolean;
      failedReason?: string | null;
      text?: string;
    }[] = [];
    const preInitRankByTree = new Map<string, number>();
    for (const row of readQueuedPrompts(this.db)) {
      if (row.session_id !== sessionId) continue;
      const treeRoot = this.resumingTreeRootForFn(row.session_id) ?? row.tree_root;
      const queuePosition = this.opts.queue.positionOf(row.id);
      const waitingForResume = this.isSessionResumingFn(row.session_id);
      const failedReason = row.failed_reason ?? null;
      if (queuePosition === null && !waitingForResume && failedReason === null) continue;
      let position: number;
      if (queuePosition !== null) {
        position = queuePosition;
      } else {
        const nextRank = (preInitRankByTree.get(treeRoot) ?? 0) + 1;
        preInitRankByTree.set(treeRoot, nextRank);
        position = this.opts.queue.depth(treeRoot) + nextRank;
      }
      out.push({
        promptId: row.id,
        position,
        treeRoot,
        waitingForResume,
        ...(failedReason !== null ? { failedReason, text: row.text } : {}),
      });
    }
    return out;
  }
}
