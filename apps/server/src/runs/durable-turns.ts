import type { AgentRegistry } from '../agents/registry.js';
import type { Config } from '../config/index.js';
import type { CronService } from '../cron/index.js';
import {
  deleteActiveTurn,
  deleteActiveTurnIfStartedAt,
  incrementActiveTurnAttempts,
  isHumanTurnOrigin,
  readAllActiveTurns,
  readSessionRow,
  readSetting,
  readUnclaimedPlannerMailbox,
  rollbackActiveTurnAttempt,
  unclaimAllPlannerMailbox,
  type ActiveTurnOrigin,
  type ActiveTurnRow,
  type Db,
} from '../db/index.js';
import { treeRootOf } from '../git/worktree-paths.js';
import type { McpWorkService } from '../mcp-server/work.js';
import { buildWakePrompt, type PlannerChatService } from '../planner/chats.js';
import {
  PLANNER_LAST_MODEL_ID_KEY,
  readPlannerChat,
  unattendedPlannerModelProblem,
} from '../planner/store.js';
import type { PushService } from '../push/index.js';
import { structuredAgentProblem } from '../routes/shared.js';
import { SessionError, type SessionManager } from '../sessions/manager.js';
import type { PromptQueueService } from '../sessions/prompt-queue.js';
import type { TelegramBridge } from '../telegram/bridge.js';
import type { WebhookService } from '../webhooks/index.js';
import type { ReviewLoopService } from '../webhooks/review-loop.js';
import type { EpicOrchestrationService } from '../webhooks/epic-orchestration.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';

/** Maximum automatic re-activations per logical turn before crash-loop protection stops resuming. */
export const MAX_DURABLE_TURN_ATTEMPTS = 2;

/** Default spacing between boot re-activation launches so restarts do not thundering-herd. */
export const DEFAULT_DURABLE_TURN_SPACING_MS = 2_500;

/** Fallback retry interval when admission caps (e.g. `maxSessions`, webhook caps) temporarily block a queued turn. */
const RETRY_POLL_MS = 1_500;

/** Notice written as the failure reason when a turn trips the crash-loop cap. */
export const REPEATED_INTERRUPT_REASON = 'interrupted repeatedly; not resumed';

/** Prompt delivered directly into a re-activated structured coding session. */
export const CODING_SESSION_RESUME_PROMPT =
  'The PocketAgent server restarted while you were working, and your last turn was cut off. ' +
  'Before continuing, check the actual state: `git status`, the last commit, whether builds, tests or pushes you started finished. ' +
  'Do not assume a command you started completed. ' +
  'Background commands you started (dev servers, watchers, background tasks) are no longer running; restart any you still need. ' +
  'Then continue the task you were given.';

/** Appended to the coding-session resume prompt when a permission request or question was lost in the restart. */
export const CODING_SESSION_LOST_APPROVAL_NOTICE =
  'Your previous turn was waiting for a human approval or answer when the server restarted. ' +
  'That request was lost and was NOT answered or approved. Never assume it was granted; ask again if you still need it.';

/** Prompt delivered into a re-activated Pocket Agent chat turn. */
export const PLANNER_CHAT_RESUME_PROMPT =
  'The PocketAgent server restarted while you were working, and your last turn was cut off. ' +
  'Before continuing, check the actual state of any tools, files, subagents, builds, tests, or external actions you started — ' +
  'do not assume an in-flight call or approval completed. Then continue the task you were given.';

const RESUMING_DEFAULT_REASON = 'Resuming after a server restart…';
const RESUMING_WAITING_SLOT_REASON = 'Resuming — waiting for a free session slot';

/**
 * Origins subject to the `allow_unattended` provider policy — identical to live
 * execution (`webhook`, `cron`, `mcp`). `human`, `telegram`, and `subagent`
 * are not gated by `allow_unattended`.
 */
function unattendedGatedNounForOrigin(
  origin: ActiveTurnOrigin,
): 'triggered by a webhook' | 'scheduled' | 'started over MCP' | null {
  switch (origin) {
    case 'webhook':
      return 'triggered by a webhook';
    case 'cron':
      return 'scheduled';
    case 'mcp':
      return 'started over MCP';
    default:
      return null;
  }
}

function parseBackgroundCommands(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  } catch {
    return [];
  }
}

export interface DurableTurnsOptions {
  db: Db;
  config: Config;
  agents: AgentRegistry;
  workspaces: WorkspaceRegistry;
  sessions: SessionManager;
  promptQueue: PromptQueueService;
  plannerChats: PlannerChatService;
  webhooks: WebhookService;
  reviewLoops?: ReviewLoopService;
  epicOrchestrations?: EpicOrchestrationService;
  cron: CronService;
  mcpWork: McpWorkService;
  telegramBridge: TelegramBridge;
  push: PushService;
  spacingMs?: number;
  now?: () => number;
  logger?: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
}

interface QueuedReactivation {
  row: ActiveTurnRow;
  /** Descending spawn depth (workers before parents). */
  depth: number;
  /** Resolved tree root (for `kind === 'session'`). */
  treeRoot?: string;
  /**
   * For gated unattended Pocket Agent origins (`webhook`, `cron`, `mcp`), the
   * exact model id validated by `unattendedPlannerModelProblem` (matching
   * `PlannerChatService.resolveModelId`). Left unset for non-gated origins so
   * model changes made during boot spacing take effect.
   */
  modelId?: string | null;
}

/**
 * PA-199 (Round 4): boot-time coordinator for durable turns and persistent
 * subagent state.
 *
 * Key design invariants:
 * - **In-place session reuse:** interrupted coding sessions re-activate under
 *   their existing `sessions.id` via `SessionManager.reactivate(row)` with a
 *   fresh `epoch` and cleared per-process caches — no `continued_as` indirection.
 * - **Boot gate:** every resumable session or Pocket Agent chat enters a
 *   `resuming` state at `prepareBoot()` that ends ONLY when its resume turn is
 *   actually under way (resume prompt delivered directly -> session busy, or
 *   `sendMessage` past `beginTurn` -> chat busy), or through `failReactivation`.
 * - **Boot-reservation invariant:** a coding session's tree gets a boot
 *   reservation from boot start until its resume prompt is delivered directly
 *   (never as a `session_prompt_queue` row). *A boot reservation only ever
 *   restores pre-restart occupancy; it is not a second override of tree
 *   occupancy.*
 * - **Attach at start, not before:** trigger watchers, subagent trackers, and
 *   the Telegram relay attach only in the same synchronous step that starts
 *   the resume turn — never while a subject is still waiting in the boot gate.
 * - **One failure path:** every refusal and every throw routes through
 *   `failReactivation(row, reason)`, ending the gate, releasing the reservation,
 *   detaching watchers/trackers/relay, settling triggers once, and notifying
 *   the parent.
 */
export class DurableTurnsService {
  private readonly spacingMs: number;
  private readonly now: () => number;
  /**
   * Resumable coding sessions currently inside the boot gate
   * (`sessionId -> { treeRoot, reason, agentSessionId, cwd }`).
   */
  private readonly resumingSessions = new Map<
    string,
    { treeRoot: string; reason: string; agentSessionId: string; cwd: string }
  >();
  /**
   * Reverse index from underlying `agent_session_id` to the resuming
   * `sessions.id`, kept strictly in lockstep with `resumingSessions` so every
   * entry point (including sibling session rows or `resumeAgentSessionId`)
   * consults the same boot gate (Round 5 Rule A).
   */
  private readonly resumingByAgentSessionId = new Map<string, string>();
  /** Resumable Pocket Agent chats currently inside the boot gate (`isBusy(chatId) === true`). */
  private readonly resumingChats = new Set<string>();
  /** Active-turn rows currently inside the boot gate (`${kind}:${targetId} -> row`), for A6 cancel. */
  private readonly resumingRows = new Map<string, ActiveTurnRow>();
  /** Gate keys explicitly cancelled (A6) so an in-flight async launch aborts cleanly on wake. */
  private readonly cancelledGateKeys = new Set<string>();
  /** Listeners notified when a session leaves the boot gate without going live (Round 5 B2). */
  private readonly sessionGateEndedListeners = new Set<(sessionId: string, reason: string) => void>();
  /** Open webhook deliveries / cron runs whose turns are queued for boot re-activation. */
  private readonly pendingDeliveryIds = new Set<string>();
  private readonly pendingCronRunIds = new Set<string>();
  /** Ordered work queue waiting for spacing or admission caps. */
  private pendingQueue: QueuedReactivation[] = [];
  /** PA-290: active_turns rows belonging to held sessions already reattached live at boot. */
  private reattachedHeldRows: ActiveTurnRow[] = [];
  /** Refusals collected during `prepareBoot()` (before `webhooks.init`/`cron.init`), flushed in `startBootRecovery()`. */
  private deferredFailures: Array<{ row: ActiveTurnRow; reason: string }> = [];
  /** Idempotency guard so `failReactivation` settles triggers and notifies parents at most once per turn. */
  private readonly failedTurnKeys = new Set<string>();

  private queueStarted = false;
  private pumping = false;
  private lastLaunchAt = 0;
  private spacingTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private unsubSessionExit: (() => void) | null = null;
  private unsubTreeIdle: (() => void) | null = null;
  private unsubLiveEnded: (() => void) | null = null;
  private stopped = false;
  private bootPassPromise: Promise<void> | null = null;

  constructor(private readonly opts: DurableTurnsOptions) {
    this.spacingMs = opts.spacingMs ?? DEFAULT_DURABLE_TURN_SPACING_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private addResumingSession(
    row: ActiveTurnRow,
    info: { treeRoot: string; reason: string; agentSessionId: string; cwd: string },
  ): void {
    this.resumingSessions.set(row.target_id, info);
    this.resumingByAgentSessionId.set(info.agentSessionId, row.target_id);
    this.resumingRows.set(`session:${row.target_id}`, row);
  }

  private removeResumingSession(sessionId: string): boolean {
    const entry = this.resumingSessions.get(sessionId);
    if (!entry) return false;
    this.resumingSessions.delete(sessionId);
    if (this.resumingByAgentSessionId.get(entry.agentSessionId) === sessionId) {
      this.resumingByAgentSessionId.delete(entry.agentSessionId);
    }
    this.resumingRows.delete(`session:${sessionId}`);
    return true;
  }

  private addResumingChat(row: ActiveTurnRow): void {
    this.resumingChats.add(row.target_id);
    this.resumingRows.set(`planner_chat:${row.target_id}`, row);
  }

  private removeResumingChat(chatId: string): boolean {
    const removed = this.resumingChats.delete(chatId);
    this.resumingRows.delete(`planner_chat:${chatId}`);
    return removed;
  }

  /**
   * Round 5 Rule A: single predicate every entry point consults before
   * touching a session or Pocket Agent chat. For `'session'`, matches the
   * resuming `sessions.id`, its `agent_session_id`, AND any sibling session
   * row sharing that `agent_session_id`.
   */
  isResuming(kind: 'session' | 'planner_chat', id: string): boolean {
    if (kind === 'planner_chat') return this.resumingChats.has(id);
    return this.resumingSessionFor(id) !== null;
  }

  /**
   * Resolve a session id, conversation id (`agent_session_id`), or sibling
   * session id to the session currently inside the boot gate, if any.
   */
  resumingSessionFor(
    idOrConversationId: string,
  ): { sessionId: string; treeRoot: string; reason: string; agentSessionId: string; cwd: string } | null {
    const direct = this.resumingSessions.get(idOrConversationId);
    if (direct) return { sessionId: idOrConversationId, ...direct };

    const byConv = this.resumingByAgentSessionId.get(idOrConversationId);
    if (byConv) {
      const entry = this.resumingSessions.get(byConv);
      if (entry) return { sessionId: byConv, ...entry };
    }

    if (this.resumingByAgentSessionId.size > 0) {
      const row = readSessionRow(this.opts.db, idOrConversationId);
      if (row?.agent_session_id) {
        const matchId = this.resumingByAgentSessionId.get(row.agent_session_id);
        if (matchId) {
          const entry = this.resumingSessions.get(matchId);
          if (entry) return { sessionId: matchId, ...entry };
        }
      }
    }
    return null;
  }

  /** Exact lookup by `agent_session_id` (used by `SessionManager.create` / `/api/chats/remove`). */
  resumingSessionForConversation(agentSessionId: string): { sessionId: string; reason: string } | null {
    const sessionId = this.resumingByAgentSessionId.get(agentSessionId);
    if (sessionId) {
      const entry = this.resumingSessions.get(sessionId);
      if (entry) return { sessionId, reason: entry.reason };
    }
    return null;
  }

  /** True if any session currently resuming in the boot gate owns `cwd`. */
  hasResumingSessionIn(cwd: string): boolean {
    for (const entry of this.resumingSessions.values()) {
      if (entry.cwd === cwd) return true;
    }
    return false;
  }

  isSessionResuming(sessionId: string): boolean {
    return this.resumingSessions.has(sessionId);
  }

  /** PA-250: session ids currently parked in the PA-199 boot re-activation gate. */
  resumingSessionIds(): string[] {
    return [...this.resumingSessions.keys()];
  }

  sessionResumingInfo(sessionId: string): { reason: string } | null {
    const entry = this.resumingSessions.get(sessionId);
    return entry ? { reason: entry.reason } : null;
  }

  resumingTreeRootFor(sessionId: string): string | null {
    return this.resumingSessions.get(sessionId)?.treeRoot ?? null;
  }

  /**
   * Round 5 A6: escape hatch allowing a human (or MCP owner) to stop or
   * interrupt a session or Pocket Agent chat while it is still inside the boot
   * gate. Routes through the single `failReactivation(row, reason)` path so
   * nothing leaks and every waiter/parent/tab is told once.
   */
  cancelResuming(
    kind: 'session' | 'planner_chat',
    id: string,
    reason = 'stopped by user while resuming',
    opts?: { drain?: boolean },
  ): boolean {
    const row = this.resumingRows.get(`${kind}:${id}`);
    if (!row) return false;
    this.cancelledGateKeys.add(`${row.kind}:${row.target_id}:${row.started_at}`);
    this.pendingQueue = this.pendingQueue.filter(
      (item) => !(item.row.kind === kind && item.row.target_id === id),
    );
    this.failReactivation(row, reason, opts);
    return true;
  }

  /**
   * Round 5 B2: notified when a session leaves the boot gate via
   * `failReactivation` so attached WebSocket tabs leave `"Resuming…"` and drop
   * their reactivation listener.
   */
  onSessionGateEnded(listener: (sessionId: string, reason: string) => void): () => void {
    this.sessionGateEndedListeners.add(listener);
    return () => this.sessionGateEndedListeners.delete(listener);
  }

  private notifySessionGateEnded(sessionId: string, reason: string): void {
    for (const listener of [...this.sessionGateEndedListeners]) {
      try {
        listener(sessionId, reason);
      } catch {
        // listener failure must never abort failReactivation cleanup
      }
    }
  }

  /**
   * Working-tree boot reservations for every coding session still in the boot
   * gate. Held from `prepareBoot()` until the session's direct resume prompt
   * is delivered (handing occupancy straight over to `busyTreeRoots`) or
   * `failReactivation` ends the gate.
   *
   * Invariant: a boot reservation only ever restores pre-restart occupancy;
   * it is not a second override of tree occupancy.
   */
  reservedTreeRoots(): string[] {
    if (this.resumingSessions.size === 0) return [];
    const roots = new Set<string>();
    for (const entry of this.resumingSessions.values()) {
      roots.add(entry.treeRoot);
    }
    return [...roots];
  }

  isChatResuming(chatId: string): boolean {
    return this.resumingChats.has(chatId);
  }

  isDeliveryPendingReactivation(deliveryId: string): boolean {
    return this.pendingDeliveryIds.has(deliveryId);
  }

  isCronRunPendingReactivation(runId: string): boolean {
    return this.pendingCronRunIds.has(runId);
  }

  pendingCount(): number {
    return this.resumingSessions.size + this.resumingChats.size;
  }

  isOriginEnabled(origin: ActiveTurnOrigin): boolean {
    return isHumanTurnOrigin(origin)
      ? this.opts.config.durableTurnsHumanEnabled
      : this.opts.config.durableTurnsUnattendedEnabled;
  }

  /** Wait for the current boot recovery pass to finish (used in tests). */
  async waitForBootPass(): Promise<void> {
    if (this.bootPassPromise) await this.bootPassPromise;
  }

  /**
   * Phase 1 (runs BEFORE `webhooks.init()` and `cron.init()`):
   * Inspects `active_turns`, enforces the two switches, crash-loop cap,
   * workspace containment, and `allow_unattended` policy, places every
   * resumable subject into the **resuming** boot gate (with tree boot
   * reservations), restores finished subagent watches, and re-arms persisted
   * `check_back_in` timers.
   */
  async prepareBoot(): Promise<{
    keepDeliveryIds: string[];
    keepRunIds: string[];
  }> {
    const db = this.opts.db;

    // Persistent subagent mailboxes, check-back timers, and watches ALWAYS
    // survive restarts (Design Review #3); the two switches govern re-activation
    // of interrupted turns only. Unclaim any mailbox rows held by a cut-off
    // wake turn so they are delivered cleanly.
    unclaimAllPlannerMailbox(db);

    const activeRows = readAllActiveTurns(db);
    this.pendingQueue = [];
    this.reattachedHeldRows = [];
    this.resumingSessions.clear();
    this.resumingByAgentSessionId.clear();
    this.resumingChats.clear();
    this.resumingRows.clear();
    this.cancelledGateKeys.clear();
    this.pendingDeliveryIds.clear();
    this.pendingCronRunIds.clear();
    this.deferredFailures = [];
    this.failedTurnKeys.clear();

    const keepDeliveryIds = new Set<string>();
    const keepRunIds = new Set<string>();
    const resumableSessionIds = new Set<string>();
    const resumableChatIds = new Set<string>();
    const deferredFailureSessionIds = new Set<string>();
    const deferredFailureChatIds = new Set<string>();
    const activeSubagentParents: Array<{
      kind: 'coding_agent' | 'pocket_agent';
      subagentId: string;
      parentChatId: string;
    }> = [];

    for (const row of activeRows) {
      // PA-290: a held session that reattached live to its existing `pa-holder`
      // process during `sessions.init()` was NOT interrupted — never increment
      // attempts, never send a resume prompt or lost-approval warning, and keep
      // its open webhook/cron/subagent watches alive across boot.
      if (row.kind === 'session' && this.opts.sessions.isReattachedHeldSession(row.target_id)) {
        resumableSessionIds.add(row.target_id);
        if (row.webhook_delivery_id) keepDeliveryIds.add(row.webhook_delivery_id);
        if (row.cron_run_id) keepRunIds.add(row.cron_run_id);
        const sessionRow = readSessionRow(db, row.target_id);
        const parentChatId = row.parent_chat_id ?? sessionRow?.planner_chat_id ?? null;
        if (parentChatId) {
          activeSubagentParents.push({
            kind: 'coding_agent',
            subagentId: row.target_id,
            parentChatId,
          });
        }
        this.reattachedHeldRows.push(row);
        continue;
      }

      if (!this.isOriginEnabled(row.origin)) {
        deleteActiveTurn(db, row.kind, row.target_id);
        continue;
      }

      if (row.attempts >= MAX_DURABLE_TURN_ATTEMPTS) {
        await this.recordCrashLoopCap(row);
        if (row.kind === 'session') deferredFailureSessionIds.add(row.target_id);
        else deferredFailureChatIds.add(row.target_id);
        if (row.webhook_delivery_id) keepDeliveryIds.add(row.webhook_delivery_id);
        if (row.cron_run_id) keepRunIds.add(row.cron_run_id);
        continue;
      }

      if (row.kind === 'session') {
        const validated = await this.validateSessionTurn(row);
        if (!validated.ok) {
          this.recordUnresumableTurn(row, validated.reason);
          deferredFailureSessionIds.add(row.target_id);
          if (row.webhook_delivery_id) keepDeliveryIds.add(row.webhook_delivery_id);
          if (row.cron_run_id) keepRunIds.add(row.cron_run_id);
          continue;
        }
        const treeRoot = treeRootOf(validated.resolvedCwd);
        resumableSessionIds.add(row.target_id);
        this.addResumingSession(row, {
          treeRoot,
          reason: RESUMING_DEFAULT_REASON,
          agentSessionId: validated.agentSessionId,
          cwd: validated.resolvedCwd,
        });
        if (row.webhook_delivery_id) {
          this.pendingDeliveryIds.add(row.webhook_delivery_id);
          keepDeliveryIds.add(row.webhook_delivery_id);
        }
        if (row.cron_run_id) {
          this.pendingCronRunIds.add(row.cron_run_id);
          keepRunIds.add(row.cron_run_id);
        }

        const parentChatId = row.parent_chat_id ?? validated.plannerChatId;
        if (parentChatId) {
          activeSubagentParents.push({
            kind: 'coding_agent',
            subagentId: row.target_id,
            parentChatId,
          });
        }
        const depth = parentChatId ? this.chatSpawnDepth(parentChatId) + 1 : 0;
        this.pendingQueue.push({ row, depth, treeRoot });
      } else {
        const chat = readPlannerChat(db, row.target_id);
        if (!chat) {
          this.recordUnresumableTurn(row, 'The Pocket Agent chat no longer exists.');
          deferredFailureChatIds.add(row.target_id);
          if (row.webhook_delivery_id) keepDeliveryIds.add(row.webhook_delivery_id);
          if (row.cron_run_id) keepRunIds.add(row.cron_run_id);
          continue;
        }
        const unattendedNoun = unattendedGatedNounForOrigin(row.origin);
        let pinnedModelId: string | null | undefined;
        if (unattendedNoun !== null) {
          const candidateModelId =
            chat.lastModelId ?? (readSetting(db, PLANNER_LAST_MODEL_ID_KEY) || null);
          const modelProblem = unattendedPlannerModelProblem(db, {
            modelId: candidateModelId,
            workspaceDefaultModelId: null,
            noun: unattendedNoun,
          });
          if (modelProblem !== null) {
            this.recordUnresumableTurn(row, modelProblem);
            deferredFailureChatIds.add(row.target_id);
            if (row.webhook_delivery_id) keepDeliveryIds.add(row.webhook_delivery_id);
            if (row.cron_run_id) keepRunIds.add(row.cron_run_id);
            continue;
          }
          pinnedModelId = candidateModelId;
        }
        resumableChatIds.add(row.target_id);
        this.addResumingChat(row);
        if (row.webhook_delivery_id) {
          this.pendingDeliveryIds.add(row.webhook_delivery_id);
          keepDeliveryIds.add(row.webhook_delivery_id);
        }
        if (row.cron_run_id) {
          this.pendingCronRunIds.add(row.cron_run_id);
          keepRunIds.add(row.cron_run_id);
        }

        const parentChatId = row.parent_chat_id ?? chat.parentChatId;
        if (parentChatId) {
          activeSubagentParents.push({
            kind: 'pocket_agent',
            subagentId: row.target_id,
            parentChatId,
          });
        }
        const depth = this.chatSpawnDepth(row.target_id);
        this.pendingQueue.push({
          row,
          depth,
          ...(pinnedModelId !== undefined ? { modelId: pinnedModelId } : {}),
        });
      }
    }

    // Order: workers before parents (descending spawn depth, coding subagents
    // before Pocket Agent subagents at the same depth, oldest `started_at` first).
    this.pendingQueue.sort((a, b) => {
      if (a.depth !== b.depth) return b.depth - a.depth;
      if (a.row.kind !== b.row.kind) return a.row.kind === 'session' ? -1 : 1;
      return a.row.started_at - b.row.started_at;
    });

    // Persistent subagent watches & timers ALWAYS restore regardless of the two
    // re-activation switches. Resumable workers attach in the same step that
    // starts their resume (§2); deferred boot failures are skipped here so
    // `failReactivation` reports them to the parent once (Round 5 B3).
    await this.opts.plannerChats.getSupervisor().restoreWatchesAtBoot({
      resumableSessionIds,
      resumableChatIds,
      deferredFailureSessionIds,
      deferredFailureChatIds,
      activeSubagentParents,
    });
    this.opts.plannerChats.rearmTimersAtBoot(this.now());

    // PA-198 / PA-200: keep deliveries belonging to live review loops or epic
    // orchestrations alive across boot so `markStaleWebhookDeliveriesFailed`
    // never kills an orchestration whose worker or reviewer was active at shutdown.
    for (const id of this.opts.reviewLoops?.liveDeliveryIdsForBoot() ?? []) {
      keepDeliveryIds.add(id);
    }
    for (const id of this.opts.epicOrchestrations?.liveDeliveryIdsForBoot() ?? []) {
      keepDeliveryIds.add(id);
    }

    return {
      keepDeliveryIds: [...keepDeliveryIds],
      keepRunIds: [...keepRunIds],
    };
  }

  /**
   * Phase 2 (runs AFTER `webhooks.init({ deferQueueInit: true })` and `cron.init()`):
   * Flushes deferred boot failures through `failReactivation`, starts the
   * shared `RunQueue` (with all boot reservations already active), and begins
   * spaced, admission-checked re-activation.
   */
  async startBootRecovery(): Promise<void> {
    this.stopped = false;

    for (const failure of this.deferredFailures.splice(0)) {
      this.failReactivation(failure.row, failure.reason);
    }

    // PA-290: re-attach live subagent / webhook / cron watchers to held
    // sessions that reattached on their existing process during `sessions.init()`.
    for (const row of this.reattachedHeldRows.splice(0)) {
      const live = this.opts.sessions.get(row.target_id);
      if (!live || live.transport !== 'structured') continue;
      const sessionRow = readSessionRow(this.opts.db, row.target_id);
      const parentChatId = row.parent_chat_id ?? sessionRow?.planner_chat_id ?? null;
      if (parentChatId) {
        this.opts.plannerChats.trackResumedCodingSubagent(row.target_id, parentChatId);
      }
      if (row.webhook_delivery_id) {
        this.opts.webhooks.reattachResumedSession(row.webhook_delivery_id, live);
      }
      if (row.cron_run_id) {
        this.opts.cron.reattachResumedSession(row.cron_run_id, live);
      }
    }

    // Every resuming coding session's tree is already protected by
    // `reservedTreeRoots()` and keeps its existing `sessions.id`, so
    // `RunQueue.init()` can start immediately: unrelated trees drain at once
    // while prompts/webhooks for reserved trees stay queued and visible.
    this.startWebhookQueueOnce();

    this.unsubSessionExit?.();
    this.unsubSessionExit = this.opts.sessions.onSessionExit(() => {
      this.schedulePump();
    });
    this.unsubTreeIdle?.();
    this.unsubTreeIdle = this.opts.sessions.onTreeIdle(() => {
      this.schedulePump();
    });
    this.unsubLiveEnded?.();
    this.unsubLiveEnded = this.opts.plannerChats.onLiveEnded(() => {
      this.schedulePump();
    });
    if (this.retryTimer !== null) clearInterval(this.retryTimer);
    this.retryTimer = setInterval(() => {
      if (this.pendingQueue.length > 0) this.schedulePump();
    }, RETRY_POLL_MS);
    this.retryTimer.unref?.();

    this.bootPassPromise = this.runInitialPass();
    if (this.spacingMs === 0) {
      await this.bootPassPromise;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.spacingTimer !== null) {
      clearTimeout(this.spacingTimer);
      this.spacingTimer = null;
    }
    if (this.retryTimer !== null) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    this.unsubSessionExit?.();
    this.unsubSessionExit = null;
    this.unsubTreeIdle?.();
    this.unsubTreeIdle = null;
    this.unsubLiveEnded?.();
    this.unsubLiveEnded = null;
  }

  private startWebhookQueueOnce(): void {
    if (this.queueStarted) return;
    this.queueStarted = true;
    this.opts.webhooks.startQueue();
  }

  private async runInitialPass(): Promise<void> {
    await this.pump();
    // Kick any idle chats with persisted mailbox messages or queued prompts
    // (resuming chats are busy via `isChatResuming` so they wait until their
    // resume turn finishes).
    this.opts.plannerChats.drainAllUnclaimedMailboxes();
    this.opts.plannerChats.resumeQueuedPrompts();
    this.opts.reviewLoops?.reconcileOrphanedLoopsAfterBoot();
    this.opts.epicOrchestrations?.reconcileOrphanedOrchestrationsAfterBoot();
  }

  private schedulePump(): void {
    if (this.stopped || this.pendingQueue.length === 0) return;
    if (this.pumping || this.spacingTimer !== null) return;
    const elapsed = this.now() - this.lastLaunchAt;
    const waitMs =
      this.lastLaunchAt > 0 && this.spacingMs > 0 ? Math.max(0, this.spacingMs - elapsed) : 0;
    if (waitMs > 0) {
      this.spacingTimer = setTimeout(() => {
        this.spacingTimer = null;
        void this.pump();
      }, waitMs);
      this.spacingTimer.unref?.();
    } else {
      void this.pump();
    }
  }

  private async pump(): Promise<void> {
    if (this.stopped || this.pumping) return;
    this.pumping = true;
    try {
      while (!this.stopped && this.pendingQueue.length > 0) {
        const idx = this.findNextAdmissibleIndex();
        if (idx === -1) {
          return;
        }

        if (this.lastLaunchAt > 0 && this.spacingMs > 0) {
          const remaining = this.spacingMs - (this.now() - this.lastLaunchAt);
          if (remaining > 0) {
            if (this.spacingTimer === null) {
              this.spacingTimer = setTimeout(() => {
                this.spacingTimer = null;
                void this.pump();
              }, remaining);
              this.spacingTimer.unref?.();
            }
            return;
          }
        }

        const item = this.pendingQueue.splice(idx, 1)[0]!;
        // `lastLaunchAt` is stamped inside `reactivateSession` / `reactivatePlannerChat`
        // right when the turn actually launches (after slow process spawn / pre-launch
        // awaits, and never for deferred/cancelled items) so spawn time does not eat
        // into the spacing window before the next launch.
        try {
          if (item.row.kind === 'session') {
            await this.reactivateSession(item);
          } else {
            await this.reactivatePlannerChat(item);
          }
        } catch (err) {
          // Round 4 §4: one failure path — an exception can never strand a
          // subject in the boot gate or escape as an unhandled rejection.
          const msg = err instanceof Error ? err.message : String(err);
          this.opts.logger?.warn(
            { err: msg, kind: item.row.kind, targetId: item.row.target_id, origin: item.row.origin },
            'unexpected error while re-activating durable turn',
          );
          this.failReactivation(item.row, `Failed to resume after server restart: ${msg}`);
        }
      }

      if (this.pendingQueue.length === 0 && this.retryTimer !== null) {
        clearInterval(this.retryTimer);
        this.retryTimer = null;
      }
    } finally {
      this.pumping = false;
    }
  }

  private findNextAdmissibleIndex(): number {
    for (let i = 0; i < this.pendingQueue.length; i++) {
      const item = this.pendingQueue[i]!;
      if (item.row.kind === 'session') {
        if (!this.canAdmitSession(item.row)) {
          const gate = this.resumingSessions.get(item.row.target_id);
          if (gate) gate.reason = RESUMING_WAITING_SLOT_REASON;
          continue;
        }
        return i;
      }
      // Pocket Agent chat: wait while any descendant worker is still unlaunched
      // so workers are always re-activated before their parents, and defer
      // while Gemini Live owns the chat (Round 5 A2).
      if (this.hasQueuedDescendant(item.row.target_id)) continue;
      if (this.opts.plannerChats.isLiveActive(item.row.target_id)) continue;
      return i;
    }
    return -1;
  }

  private canAdmitSession(row: ActiveTurnRow): boolean {
    if (this.opts.sessions.runningCount() >= this.opts.config.maxSessions) {
      return false;
    }
    if (row.origin === 'webhook' && row.webhook_delivery_id) {
      if (!this.opts.webhooks.canAdmitResumedSession(row.webhook_delivery_id)) {
        return false;
      }
    }
    if (row.origin === 'mcp') {
      if (!this.opts.mcpWork.canAdmitResumedSession(row.target_id)) {
        return false;
      }
    }
    return true;
  }

  private hasQueuedDescendant(chatId: string): boolean {
    for (const item of this.pendingQueue) {
      if (item.row.kind === 'planner_chat' && item.row.target_id === chatId) continue;
      const parentId = this.parentChatIdForItem(item);
      if (parentId && this.isDescendantOf(parentId, chatId)) return true;
    }
    return false;
  }

  private parentChatIdForItem(item: QueuedReactivation): string | null {
    if (item.row.parent_chat_id) return item.row.parent_chat_id;
    if (item.row.kind === 'session') {
      return readSessionRow(this.opts.db, item.row.target_id)?.planner_chat_id ?? null;
    }
    return readPlannerChat(this.opts.db, item.row.target_id)?.parentChatId ?? null;
  }

  private isDescendantOf(startChatId: string, ancestorChatId: string): boolean {
    let cur: string | null = startChatId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      if (cur === ancestorChatId) return true;
      seen.add(cur);
      cur = readPlannerChat(this.opts.db, cur)?.parentChatId ?? null;
    }
    return false;
  }

  private chatSpawnDepth(chatId: string): number {
    let depth = 0;
    let cur: string | null = chatId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const chat = readPlannerChat(this.opts.db, cur);
      if (!chat?.parentChatId) break;
      depth++;
      cur = chat.parentChatId;
    }
    return depth;
  }

  private async validateSessionTurn(
    row: ActiveTurnRow,
  ): Promise<
    | { ok: true; resolvedCwd: string; plannerChatId: string | null; agentSessionId: string }
    | { ok: false; reason: string }
  > {
    const sessionRow = readSessionRow(this.opts.db, row.target_id);
    if (!sessionRow) {
      return { ok: false, reason: 'The session record no longer exists.' };
    }
    if (sessionRow.transport !== 'structured') {
      return { ok: false, reason: 'Only structured coding sessions can be resumed.' };
    }
    if (!sessionRow.agent_session_id) {
      return {
        ok: false,
        reason: 'The session was interrupted before its conversation id was recorded.',
      };
    }
    const unattendedNoun = unattendedGatedNounForOrigin(row.origin);
    if (unattendedNoun !== null) {
      const problem = structuredAgentProblem(
        this.opts.agents,
        sessionRow.agent,
        unattendedNoun,
      );
      if (problem !== null) {
        return { ok: false, reason: problem };
      }
    } else {
      const adapter = this.opts.agents.get(sessionRow.agent);
      if (!adapter) {
        return { ok: false, reason: `Agent "${sessionRow.agent}" is no longer registered.` };
      }
    }
    try {
      const resolvedCwd = await this.opts.workspaces.resolveWorkspacePath(sessionRow.cwd);
      return {
        ok: true,
        resolvedCwd,
        plannerChatId: sessionRow.planner_chat_id,
        agentSessionId: sessionRow.agent_session_id,
      };
    } catch {
      return {
        ok: false,
        reason: 'The session directory is no longer inside an allowed workspace.',
      };
    }
  }

  private async reactivateSession(item: QueuedReactivation): Promise<void> {
    const { row } = item;
    const sessionId = row.target_id;
    const gateKey = `session:${sessionId}:${row.started_at}`;
    if (this.cancelledGateKeys.has(gateKey) || !this.resumingSessions.has(sessionId)) {
      return;
    }

    const sessionRow = readSessionRow(this.opts.db, sessionId);
    if (!sessionRow || !sessionRow.agent_session_id) {
      this.failReactivation(row, 'The interrupted session could no longer be resumed.');
      return;
    }

    // Re-check unattended agent policy at launch time in case settings changed
    // while waiting on spacing or admission slots.
    const unattendedNoun = unattendedGatedNounForOrigin(row.origin);
    if (unattendedNoun !== null) {
      const problem = structuredAgentProblem(this.opts.agents, sessionRow.agent, unattendedNoun);
      if (problem !== null) {
        this.failReactivation(row, problem);
        return;
      }
    }

    // Round 5 B4: check admission before incrementing attempts so waiting for a
    // free session slot never counts against `MAX_DURABLE_TURN_ATTEMPTS`.
    if (!this.canAdmitSession(row)) {
      const gate = this.resumingSessions.get(sessionId);
      if (gate) gate.reason = RESUMING_WAITING_SLOT_REASON;
      this.pendingQueue.unshift(item);
      return;
    }

    // Round 5 B4: count the attempt BEFORE spawning the agent process (matching
    // the Pocket Agent path) so a crash during agent startup still trips the
    // crash-loop cap rather than looping forever.
    const attempt = incrementActiveTurnAttempts(
      this.opts.db,
      'session',
      sessionId,
      row.started_at,
    );
    if (attempt === null) {
      this.failReactivation(row, 'Active turn record disappeared before boot re-activation.');
      return;
    }

    let reactivated;
    try {
      reactivated = await this.opts.sessions.reactivate(sessionRow, {
        deferReactivatedNotification: true,
      });
    } catch (err) {
      if (err instanceof SessionError && err.code === 'too_many_sessions') {
        // Race with a concurrent session start: undo the attempt bump so
        // waiting for a free slot still never trips the crash-loop cap.
        rollbackActiveTurnAttempt(
          this.opts.db,
          'session',
          sessionId,
          row.started_at,
          row.parked_kind,
          row.background_commands_json,
        );
        if (!this.cancelledGateKeys.has(gateKey) && this.resumingSessions.has(sessionId)) {
          const gate = this.resumingSessions.get(sessionId);
          if (gate) gate.reason = RESUMING_WAITING_SLOT_REASON;
          this.pendingQueue.unshift(item);
        }
        return;
      }
      throw err;
    }

    // Round 5 A6: if the user cancelled/stopped this session while `reactivate`
    // was awaiting process spawn, tear down cleanly without starting the turn.
    if (this.cancelledGateKeys.has(gateKey) || !this.resumingSessions.has(sessionId)) {
      this.opts.plannerChats.getSupervisor().untrackSubagent('coding_agent', sessionId);
      try {
        this.opts.sessions.terminate(sessionId, { skipCancelResuming: true });
      } catch {
        // best-effort teardown
      }
      return;
    }

    const { session, fleetMcpMissing } = reactivated;
    const parentChatId = row.parent_chat_id ?? sessionRow.planner_chat_id;

    try {
      // Attach at start, not before (§2): watchers and subagent tracking attach
      // synchronously right before delivering the direct resume prompt.
      if (parentChatId) {
        this.opts.plannerChats.trackResumedCodingSubagent(sessionId, parentChatId);
      }
      if (row.webhook_delivery_id) {
        this.opts.webhooks.reattachResumedSession(row.webhook_delivery_id, session);
        this.pendingDeliveryIds.delete(row.webhook_delivery_id);
      }
      if (row.cron_run_id) {
        this.opts.cron.reattachResumedSession(row.cron_run_id, session);
        this.pendingCronRunIds.delete(row.cron_run_id);
      }

      const heldFallbackNotice = this.opts.sessions.takeHeldReattachFallbackNotice(sessionId);
      if (heldFallbackNotice) {
        session.emitNotice('warn', heldFallbackNotice);
      }
      if (fleetMcpMissing) {
        session.emitNotice(
          'warn',
          'Fleet MCP was attached before the restart, but is currently unavailable; resumed without Fleet MCP.',
        );
      }
      const bgCommands = parseBackgroundCommands(row.background_commands_json);
      const noticeText =
        bgCommands.length > 0
          ? `Server restarted, resumed (attempt ${attempt}). Previously held by background command(s): ${bgCommands.join(', ')} (stopped by restart).`
          : `Server restarted, resumed (attempt ${attempt}).`;
      session.emitNotice('info', noticeText);

      const resumePrompt =
        row.parked_kind === 'approval' || row.parked_kind === 'question'
          ? `${CODING_SESSION_RESUME_PROMPT}\n\n${CODING_SESSION_LOST_APPROVAL_NOTICE}`
          : CODING_SESSION_RESUME_PROMPT;

      // Deliver directly — NEVER as a `session_prompt_queue` row (§2).
      // The boot reservation stays active until `session.prompt(resumePrompt)`
      // succeeds and `session.busy === true` hands tree occupancy straight over
      // to `busyTreeRoots()`.
      this.opts.sessions.setPendingTurnContext(sessionId, {
        origin: row.origin,
        parentChatId,
        webhookDeliveryId: row.webhook_delivery_id,
        cronRunId: row.cron_run_id,
        attempts: attempt,
        preserveStartedAt: row.started_at,
      });
      const sent = session.prompt(resumePrompt);
      if (!sent) {
        throw new Error('Resumed session ended before its resume prompt could be delivered.');
      }
      this.lastLaunchAt = this.now();

      // Gate ends here: the session is now live and mid-turn. Clear the boot
      // gate BEFORE promoting attached WS tabs so replayed `prompt_queued`
      // frames never linger with `waitingForResume: true` (Round 5 A5).
      this.removeResumingSession(sessionId);
      this.opts.sessions.notifyReactivated(sessionId);

      this.opts.logger?.info(
        {
          kind: 'session',
          sessionId,
          origin: row.origin,
          attempt,
        },
        're-activated interrupted turn',
      );
    } catch (err) {
      // Round 5 B3: untrack BEFORE `terminate()` so `onCodingSessionTerminated`
      // does not deliver an extra mailbox message ahead of `failReactivation`.
      this.opts.plannerChats.getSupervisor().untrackSubagent('coding_agent', sessionId);
      // Tear down the half-initialized reactivated session and let `pump()`
      // route through the single `failReactivation(row, reason)` path.
      try {
        this.opts.sessions.terminate(sessionId, { skipCancelResuming: true });
      } catch {
        // best-effort teardown
      }
      throw err;
    }
  }

  private async reactivatePlannerChat(item: QueuedReactivation): Promise<void> {
    const { row } = item;
    const chatId = row.target_id;
    const gateKey = `planner_chat:${chatId}:${row.started_at}`;
    if (this.cancelledGateKeys.has(gateKey) || !this.resumingChats.has(chatId)) {
      return;
    }

    const chat = readPlannerChat(this.opts.db, chatId);
    if (!chat) {
      this.failReactivation(row, 'The Pocket Agent chat no longer exists.');
      return;
    }

    // Re-check unattended model policy at launch time for gated origins in case
    // `allow_unattended` was toggled off while this chat waited on spacing.
    const unattendedNoun = unattendedGatedNounForOrigin(row.origin);
    if (unattendedNoun !== null) {
      const modelProblem = unattendedPlannerModelProblem(this.opts.db, {
        modelId:
          item.modelId ??
          chat.lastModelId ??
          (readSetting(this.opts.db, PLANNER_LAST_MODEL_ID_KEY) || null),
        workspaceDefaultModelId: null,
        noun: unattendedNoun,
      });
      if (modelProblem !== null) {
        this.failReactivation(row, modelProblem);
        return;
      }
    }

    // Round 5 A2: defer while Gemini Live owns the chat (without bumping
    // attempts or mutating the transcript); `onLiveEnded` re-triggers `pump()`.
    if (this.opts.plannerChats.isLiveActive(chatId)) {
      this.pendingQueue.unshift(item);
      return;
    }

    // Defensive check before any transcript mutation or watcher attachment:
    // if a live turn is somehow already running, fail cleanly WITHOUT ever
    // attaching watchers, subagent tracking, or Telegram relay (§2 & issue 5).
    if (this.opts.plannerChats.hasLiveTurn(chatId)) {
      this.failReactivation(row, 'Superseded by a live turn before boot re-activation.');
      return;
    }

    const attempt = incrementActiveTurnAttempts(
      this.opts.db,
      'planner_chat',
      chatId,
      row.started_at,
    );
    if (attempt === null) {
      this.failReactivation(row, 'Active turn record disappeared before boot re-activation.');
      return;
    }

    const parked = await this.opts.plannerChats.resolveOrphanedParkedRequests(chatId);
    await this.opts.plannerChats.appendNotice(
      chatId,
      'info',
      `Server restarted, resumed (attempt ${attempt}).`,
    );

    // Re-check synchronously after awaits BEFORE attaching anything (§2, A2, A6).
    if (this.cancelledGateKeys.has(gateKey) || !this.resumingChats.has(chatId)) {
      return;
    }
    if (this.opts.plannerChats.hasLiveTurn(chatId) || this.opts.plannerChats.isLiveActive(chatId)) {
      this.failReactivation(
        row,
        'Superseded by a live turn or Gemini Live session before boot re-activation.',
      );
      return;
    }

    const parentChatId = row.parent_chat_id ?? chat.parentChatId;
    const mailboxRows = readUnclaimedPlannerMailbox(this.opts.db, chatId);
    const promptParts: string[] = [PLANNER_CHAT_RESUME_PROMPT];
    if (parked.hadApproval || row.parked_kind === 'approval') {
      promptParts.push(
        'Your previous turn was waiting for a human tool approval when the server restarted. ' +
          'That approval was lost and the tool did NOT run. Never assume it was granted; request approval again if you still need to perform that action.',
      );
    }
    if (parked.hadBrowserHelp || row.parked_kind === 'browser_help') {
      promptParts.push(
        'Your previous turn was waiting for a human browser handoff when the server restarted. ' +
          'Call `request_browser_help` again if you still need the user to act in the shared browser.',
      );
    }
    if (mailboxRows.length > 0) {
      promptParts.push(
        buildWakePrompt(
          mailboxRows.map((m) => ({
            subagentId: m.subagent_id,
            kind: m.kind,
            status: m.status,
            summary: m.summary,
          })),
        ),
      );
    }
    const resumePrompt = promptParts.join('\n\n');
    const claimMailboxIds = mailboxRows.map((m) => m.id);

    // Attach at start, not before (§2): zero awaits between attaching channels
    // and kicking `sendMessage` -> `turn.next()` (which enters `beginTurn` and
    // calls `onGateHandoff` synchronously).
    if (row.webhook_delivery_id) {
      this.opts.webhooks.reattachResumedPocketChat(row.webhook_delivery_id, chatId);
      this.pendingDeliveryIds.delete(row.webhook_delivery_id);
    }
    if (row.cron_run_id) {
      this.opts.cron.reattachResumedPocketChat(row.cron_run_id, chatId);
      this.pendingCronRunIds.delete(row.cron_run_id);
    }
    if (row.origin === 'telegram') {
      this.opts.telegramBridge.reattachRelayForChat(chatId);
    }
    if (parentChatId) {
      this.opts.plannerChats.getSupervisor().trackPocketSubagent(chatId, parentChatId);
    }

    this.opts.logger?.info(
      { kind: 'planner_chat', chatId, origin: row.origin, attempt },
      're-activated interrupted turn',
    );

    const turn = this.opts.plannerChats.sendMessage(chatId, resumePrompt, {
      fromBootResume: true,
      onGateHandoff: () => {
        this.removeResumingChat(chatId);
      },
      ...(item.modelId ? { modelId: item.modelId } : {}),
      isWake: row.is_wake === 1,
      origin: row.origin,
      parentChatId,
      webhookDeliveryId: row.webhook_delivery_id,
      cronRunId: row.cron_run_id,
      claimMailboxIds,
      preserveAttempts: attempt,
      preserveStartedAt: row.started_at,
    });

    this.lastLaunchAt = this.now();
    // Kick synchronously up to its first await (`requireChat`, `hasLiveTurn`,
    // `beginTurn`, and `onGateHandoff` run right here) without blocking `pump()`
    // on `vaultWriteLock` or LLM I/O.
    const firstStep = turn.next();
    void (async () => {
      try {
        let step: IteratorResult<unknown, unknown> = await firstStep;
        while (!step.done) {
          step = await turn.next();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.logger?.warn(
          { kind: 'planner_chat', chatId, origin: row.origin, attempt, err: msg },
          're-activated Pocket Agent turn failed',
        );
        this.failReactivation(row, msg);
        await this.opts.plannerChats
          .appendNotice(chatId, 'error', `Failed to resume after server restart: ${msg}`)
          .catch(() => undefined);
      }
    })();
  }

  /**
   * Round 4 §4 & Round 5 Rule B: the ONE failure path for both coding sessions
   * and Pocket Agent chats, used for every boot refusal, cancellation (A6),
   * and throw:
   * - ends the gate and releases any boot reservation;
   * - preserves queued human prompts with `failedReason` (NEVER deletes them — B1);
   * - pushes `{ type: 'status' }` to open WS tabs and removes their reactivation
   *   listeners (B2);
   * - detaches trigger watchers, subagent trackers, and Telegram relay;
   * - settles triggers once (status-guarded);
   * - notifies the parent at most once with the reason (B3).
   */
  failReactivation(row: ActiveTurnRow, reason: string, opts?: { drain?: boolean }): void {
    const key = `${row.kind}:${row.target_id}:${row.started_at}`;
    if (this.failedTurnKeys.has(key)) return;
    this.failedTurnKeys.add(key);

    this.pendingQueue = this.pendingQueue.filter(
      (item) => !(item.row.kind === row.kind && item.row.target_id === row.target_id),
    );

    let parentChatId = row.parent_chat_id;

    if (row.kind === 'session') {
      const hadReservation = this.removeResumingSession(row.target_id);
      deleteActiveTurn(this.opts.db, 'session', row.target_id);
      // Round 5 B3 & Round 6 R6-2: untrack BEFORE tearing down any live child
      // from `reactivate()`'s spawn window so `onCodingSessionTerminated` does
      // not emit a duplicate mailbox report ahead of `reportSubagentFailure`.
      this.opts.plannerChats.getSupervisor().untrackSubagent('coding_agent', row.target_id);
      if (this.opts.sessions.get(row.target_id)?.isAlive()) {
        try {
          this.opts.sessions.terminate(row.target_id, { skipCancelResuming: true });
        } catch {
          // best-effort teardown of spawning process
        }
      }
      const sessionRow = readSessionRow(this.opts.db, row.target_id);
      if (sessionRow) this.opts.sessions.markSessionError(row.target_id);
      parentChatId = parentChatId ?? sessionRow?.planner_chat_id ?? null;

      // Round 5 B1: keep any queued human prompts persisted & visible with
      // `failedReason` BEFORE pumping `RunQueue` so the tree is freed without
      // deleting the human's typed message.
      this.opts.promptQueue.markSessionReactivationFailed(row.target_id, reason);

      // Round 5 B2: tell any attached WS tabs the boot gate has ended so they
      // leave "Resuming…" and drop their reactivation listener.
      this.notifySessionGateEnded(row.target_id, reason);

      if (row.webhook_delivery_id) {
        this.pendingDeliveryIds.delete(row.webhook_delivery_id);
        this.opts.webhooks.detachResumedSession(row.webhook_delivery_id);
        this.opts.webhooks.failDeliveryAtBoot(row.webhook_delivery_id, reason);
      }
      if (row.cron_run_id) {
        this.pendingCronRunIds.delete(row.cron_run_id);
        this.opts.cron.detachResumedSession(row.cron_run_id);
        this.opts.cron.failRunAtBoot(row.cron_run_id, reason);
      }
      if (parentChatId) {
        this.opts.plannerChats
          .getSupervisor()
          .reportSubagentFailure('coding_agent', row.target_id, parentChatId, reason);
      }
      if (hadReservation && this.queueStarted) {
        this.opts.webhooks.pumpQueue();
      }
      return;
    }

    // `row.kind === 'planner_chat'`
    this.removeResumingChat(row.target_id);
    deleteActiveTurnIfStartedAt(this.opts.db, 'planner_chat', row.target_id, row.started_at);
    const chat = readPlannerChat(this.opts.db, row.target_id);
    parentChatId = parentChatId ?? chat?.parentChatId ?? null;

    if (row.webhook_delivery_id) {
      this.pendingDeliveryIds.delete(row.webhook_delivery_id);
      this.opts.webhooks.detachResumedPocketChat(row.webhook_delivery_id);
      this.opts.webhooks.failDeliveryAtBoot(row.webhook_delivery_id, reason);
    }
    this.opts.reviewLoops?.onOrchestratorChatFailed(row.target_id, reason);
    this.opts.epicOrchestrations?.onOrchestratorChatFailed(row.target_id, reason);
    if (row.cron_run_id) {
      this.pendingCronRunIds.delete(row.cron_run_id);
      this.opts.cron.detachResumedPocketChat(row.cron_run_id);
      this.opts.cron.failRunAtBoot(row.cron_run_id, reason);
    }
    if (row.origin === 'telegram') {
      this.opts.telegramBridge.detachRelayForChat(row.target_id);
    }
    this.opts.plannerChats.getSupervisor().untrackSubagent('pocket_agent', row.target_id);
    if (parentChatId) {
      this.opts.plannerChats
        .getSupervisor()
        .reportSubagentFailure('pocket_agent', row.target_id, parentChatId, reason);
    }
    // PA-199 (Round 6 R6-4): callers deleting or clearing the chat pass
    // `{ drain: false }` so cancelling boot re-activation never kicks off a
    // stray queued prompt or mailbox wake turn before the queue/mailbox/history
    // are deleted.
    if (opts?.drain !== false) {
      this.opts.plannerChats.kickDrain(row.target_id);
    }
  }

  private async recordCrashLoopCap(row: ActiveTurnRow): Promise<void> {
    deleteActiveTurn(this.opts.db, row.kind, row.target_id);
    this.opts.logger?.warn(
      {
        kind: row.kind,
        targetId: row.target_id,
        origin: row.origin,
        attempts: row.attempts,
      },
      'durable turn reached crash-loop cap; not resumed',
    );

    let title: string;
    let url: string;
    if (row.kind === 'session') {
      const sessionRow = readSessionRow(this.opts.db, row.target_id);
      this.opts.sessions.markSessionError(row.target_id);
      title = sessionRow?.title || 'Coding session';
      url = `/#/s/${encodeURIComponent(row.target_id)}`;
    } else {
      const chat = readPlannerChat(this.opts.db, row.target_id);
      title = chat?.title || 'Pocket Agent chat';
      url = `/#/planner/${encodeURIComponent(row.target_id)}`;
      if (chat) {
        await this.opts.plannerChats
          .appendNotice(
            row.target_id,
            'error',
            `Server restarted repeatedly (${REPEATED_INTERRUPT_REASON}).`,
          )
          .catch(() => undefined);
      }
    }

    this.deferredFailures.push({ row, reason: REPEATED_INTERRUPT_REASON });

    // Privacy-safe push: title + status + deep link only, never prompt text.
    void this.opts.push
      .send({
        title: 'PocketAgent — turn stopped',
        body: `${title} was interrupted repeatedly and was not resumed.`,
        url,
        tag: `durable-turn-cap-${row.kind}-${row.target_id}`,
      })
      .catch(() => undefined);
  }

  private recordUnresumableTurn(row: ActiveTurnRow, reason: string): void {
    deleteActiveTurn(this.opts.db, row.kind, row.target_id);
    this.opts.logger?.warn(
      { kind: row.kind, targetId: row.target_id, origin: row.origin, reason },
      'interrupted turn could not be resumed at boot',
    );
    if (row.kind === 'session') {
      const sessionRow = readSessionRow(this.opts.db, row.target_id);
      if (sessionRow) this.opts.sessions.markSessionError(row.target_id);
    }
    this.deferredFailures.push({ row, reason });
  }
}
