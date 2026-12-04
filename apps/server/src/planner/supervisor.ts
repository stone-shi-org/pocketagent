import crypto from 'node:crypto';
import type { AgentEvent } from '@pocketagent/protocol';
import { isTerminalStatus } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import {
  deleteSubagentWatch,
  deliverSubagentWatchToMailbox,
  insertPlannerMailboxMessage,
  readAllSubagentWatches,
  upsertSubagentWatch,
} from '../db/index.js';
import type { SessionManager } from '../sessions/manager.js';
import { readSessionHistory, type SessionHistoryDeps } from '../sessions/history.js';
import { lastMessageFullText, lastMessageSummary, truncateTail, type SubagentChatStatus } from './tools.js';
import { stripAnsi } from '../terminal/classifier.js';

export interface MailboxMessage {
  subagentId: string;
  kind: 'coding_agent' | 'pocket_agent' | 'timer' | 'jira_event';
  status: string;
  summary: string;
}

export interface SubagentSupervisorDeps {
  /** PA-199: optional so unit tests constructing the supervisor directly without a DB keep working. */
  db?: Db;
  sessions: SessionManager;
  historyDeps: SessionHistoryDeps;
  getPlannerChatHistory: (chatId: string) => Promise<AgentEvent[]>;
  observePlannerChat: (chatId: string, listener: (event: AgentEvent) => void) => () => void;
  enqueueMailbox: (chatId: string, message: MailboxMessage) => void;
  /** PA-199: called after `deliverSubagentWatchToMailbox` persists a mailbox row atomically. */
  onMailboxPersisted?: (chatId: string) => void;
  /** PA-199: check whether a planner chat still exists before delivering/rebuilding. */
  hasPlannerChat?: (chatId: string) => boolean;
  /**
   * PA-198 / PA-200: optional pre-delivery hook for coding subagent completions
   * (used by `ReviewLoopService` and `EpicOrchestrationService` to verify the
   * worktree stayed read-only after a reviewer finishes, detect `isError` turns,
   * and ensure same-model-family warnings are present).
   */
  onBeforeDeliverCodingSubagent?: (
    parentChatId: string,
    sessionId: string,
    outcome: {
      status: string;
      summary: string;
      isError?: boolean;
      /**
       * The subagent's whole last answer, `## RESULT` included (see
       * `lastMessageFullText`). A reviewer's verdicts live above that
       * section, so a hook judging a reviewer must read this, not `summary`.
       */
      fullText?: string | null;
    },
  ) => Promise<{ allowDelivery: boolean; summary?: string }>;
  /**
   * PA-200: optional callback notified when a coding subagent enters or clears
   * a pending human approval state so epic orchestration can surface it in the
   * ledger and send a push notification without cancelling or timing out the
   * approval.
   */
  onCodingSubagentPermissionChange?: (
    parentChatId: string,
    sessionId: string,
    pendingCount: number,
  ) => void;
  logger?: { warn: (o: unknown, m?: string) => void; info?: (o: unknown, m?: string) => void };
}

export interface SubagentOutcome {
  status: 'running' | 'paused_for_approval' | 'done' | 'error' | 'exited' | 'idle' | 'gone';
  summary: string;
  pendingApproval?: boolean;
  busyForMs?: number | null;
  lastOutputAgoMs?: number | null;
  pendingApprovals?: number;
}

/**
 * PA-76: Coordinates subagent completion and approval notifications.
 *
 * One component with two adapters (coding agent and pocket agent) producing
 * a uniform SubagentOutcome { status, summary, pendingApproval }.
 * Results are cached so get_subagent_status does not re-read transcripts on every poll,
 * and completion events are routed to the parent chat's turn mailbox.
 */
export class SubagentSupervisor {
  private readonly outcomes = new Map<string, SubagentOutcome>();
  private readonly codingParents = new Map<string, string>();
  private readonly pocketParents = new Map<string, string>();
  private readonly disposers = new Map<string, () => void>();
  /**
   * PA-199 (Round 6 R6-1): monotonic watch generation per `kind:subagentId` so
   * an async turn-completion handler finishing Turn N after Turn N+1 has
   * already called `trackCodingSubagent` / `trackPocketSubagent` (e.g. from a
   * queued `send_instruction` delivered via `RunQueue.pump()`) never deletes
   * Turn N+1's watch row or poisons `deliveredToParentKeys`.
   */
  private readonly watchGeneration = new Map<string, number>();
  /**
   * PA-199 (Round 5 B3): subagent keys (`kind:subagentId`) whose current turn
   * outcome has already been delivered to their parent mailbox, so a duplicate
   * failure/terminate path can never re-create a watch and report twice.
   * Cleared only when `trackCodingSubagent` / `trackPocketSubagent` starts a
   * fresh turn.
   */
  private readonly deliveredToParentKeys = new Set<string>();
  private beforeDeliverCodingSubagent: SubagentSupervisorDeps['onBeforeDeliverCodingSubagent'] | undefined;
  private codingSubagentPermissionChange:
    | SubagentSupervisorDeps['onCodingSubagentPermissionChange']
    | undefined;
  private readonly unsubTurnComplete: () => void;
  private readonly unsubPermissionChange: () => void;
  private readonly unsubTerminated: () => void;
  private readonly unsubForgotten: () => void;

  constructor(private readonly deps: SubagentSupervisorDeps) {
    this.beforeDeliverCodingSubagent = deps.onBeforeDeliverCodingSubagent;
    this.codingSubagentPermissionChange = deps.onCodingSubagentPermissionChange;
    this.unsubTurnComplete = deps.sessions.onSessionTurnComplete((sessionId) => {
      void this.onCodingSessionTurnComplete(sessionId);
    });
    this.unsubPermissionChange = deps.sessions.onSessionPermissionChange((sessionId, pendingCount) => {
      this.onCodingSessionPermissionChange(sessionId, pendingCount);
    });
    this.unsubTerminated = deps.sessions.onTerminated((sessionId) => {
      this.onCodingSessionTerminated(sessionId);
    });
    this.unsubForgotten = deps.sessions.onForgotten((sessionId) => {
      this.onCodingSessionForgotten(sessionId);
    });
  }

  dispose(): void {
    this.unsubTurnComplete();
    this.unsubPermissionChange();
    this.unsubTerminated();
    this.unsubForgotten();
    for (const dispose of this.disposers.values()) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    this.disposers.clear();
    this.outcomes.clear();
    this.codingParents.clear();
    this.pocketParents.clear();
    this.deliveredToParentKeys.clear();
  }

  private outcomeKey(kind: 'coding_agent' | 'pocket_agent', id: string): string {
    return `${kind}:${id}`;
  }

  getOutcome(kind: 'coding_agent' | 'pocket_agent', id: string): SubagentChatStatus | null {
    const outcome = this.outcomes.get(this.outcomeKey(kind, id));
    if (!outcome) return null;
    return {
      status: outcome.status,
      summary: outcome.summary,
      ...(outcome.busyForMs !== undefined ? { busyForMs: outcome.busyForMs } : {}),
      ...(outcome.lastOutputAgoMs !== undefined ? { lastOutputAgoMs: outcome.lastOutputAgoMs } : {}),
      ...(outcome.pendingApprovals !== undefined ? { pendingApprovals: outcome.pendingApprovals } : {}),
    };
  }

  invalidate(kind: 'coding_agent' | 'pocket_agent', id: string): void {
    this.outcomes.set(this.outcomeKey(kind, id), {
      status: 'running',
      summary: kind === 'coding_agent' ? 'Still working on its assigned task.' : '(still working on its assigned task)',
      pendingApproval: false,
    });
  }

  /** PA-198: wire pre-delivery review-loop verification after construction. */
  setBeforeDeliverCodingSubagent(
    hook: SubagentSupervisorDeps['onBeforeDeliverCodingSubagent'],
  ): void {
    this.beforeDeliverCodingSubagent = hook;
  }

  /** PA-200: wire coding-subagent pending-approval listener after construction. */
  setOnCodingSubagentPermissionChange(
    hook: SubagentSupervisorDeps['onCodingSubagentPermissionChange'],
  ): void {
    this.codingSubagentPermissionChange = hook;
  }

  private suppressDelivery(kind: 'coding_agent' | 'pocket_agent', subagentId: string): void {
    const key = this.outcomeKey(kind, subagentId);
    this.deliveredToParentKeys.add(key);
    if (this.deps.db) {
      deleteSubagentWatch(this.deps.db, kind, subagentId);
    }
  }

  private deliverToParent(
    kind: 'coding_agent' | 'pocket_agent',
    subagentId: string,
    parentChatId: string,
    status: string,
    summary: string,
  ): void {
    const key = this.outcomeKey(kind, subagentId);
    if (this.deliveredToParentKeys.has(key)) return;
    if (this.deps.db) {
      const delivered = deliverSubagentWatchToMailbox(this.deps.db, {
        kind,
        subagentId,
        parentChatId,
        status,
        summary,
        messageId: crypto.randomUUID(),
      });
      if (delivered) {
        this.deliveredToParentKeys.add(key);
        this.deps.onMailboxPersisted?.(parentChatId);
      }
      return;
    }
    this.deliveredToParentKeys.add(key);
    this.deps.enqueueMailbox(parentChatId, { subagentId, kind, status, summary });
  }

  forget(kind: 'coding_agent' | 'pocket_agent', id: string): void {
    const disposerKey = `${kind === 'coding_agent' ? 'coding' : 'pocket'}:${id}`;
    this.disposers.get(disposerKey)?.();
    this.disposers.delete(disposerKey);
    this.outcomes.delete(this.outcomeKey(kind, id));

    if (kind === 'coding_agent') {
      const parentChatId = this.codingParents.get(id);
      this.codingParents.delete(id);
      if (parentChatId) {
        this.deliverToParent('coding_agent', id, parentChatId, 'gone', 'Subagent session was deleted.');
      } else if (this.deps.db) {
        deleteSubagentWatch(this.deps.db, 'coding_agent', id);
      }
    } else {
      const parentChatId = this.pocketParents.get(id);
      this.pocketParents.delete(id);
      if (parentChatId) {
        this.deliverToParent('pocket_agent', id, parentChatId, 'gone', 'Subagent chat was deleted.');
      } else if (this.deps.db) {
        deleteSubagentWatch(this.deps.db, 'pocket_agent', id);
      }
    }
  }

  trackCodingSubagent(sessionId: string, parentChatId: string): void {
    // PA-76: Clean up any existing disposer before attaching to avoid listener leak on session reuse
    this.disposers.get(`coding:${sessionId}`)?.();
    this.disposers.delete(`coding:${sessionId}`);
    const key = this.outcomeKey('coding_agent', sessionId);
    this.watchGeneration.set(key, (this.watchGeneration.get(key) ?? 0) + 1);
    this.deliveredToParentKeys.delete(key);

    this.codingParents.set(sessionId, parentChatId);
    if (this.deps.db) {
      upsertSubagentWatch(this.deps.db, {
        kind: 'coding_agent',
        subagent_id: sessionId,
        parent_chat_id: parentChatId,
      });
    }
    this.outcomes.set(this.outcomeKey('coding_agent', sessionId), {
      status: 'running',
      summary: 'Still working on its assigned task.',
      pendingApproval: false,
    });

    const session = this.deps.sessions.get(sessionId);
    if (session && session.transport === 'structured') {
      const onEvent = (_seq: number, event: AgentEvent) => {
        if (event.kind === 'permission_request') {
          this.onCodingSessionPermissionChange(sessionId, 1);
        }
      };
      session.on('event', onEvent);
      this.disposers.set(`coding:${sessionId}`, () => {
        session.off('event', onEvent);
      });
    }
  }

  /**
   * PA-199 (Round 4 §4): detach any live observer / parent tracking for a
   * subagent without delivering a mailbox outcome (used when tearing down a
   * failed re-activation).
   */
  untrackSubagent(kind: 'coding_agent' | 'pocket_agent', subagentId: string): void {
    const disposerKey = `${kind === 'coding_agent' ? 'coding' : 'pocket'}:${subagentId}`;
    this.disposers.get(disposerKey)?.();
    this.disposers.delete(disposerKey);
    if (kind === 'coding_agent') this.codingParents.delete(subagentId);
    else this.pocketParents.delete(subagentId);
  }

  /**
   * PA-199: report a permanently failed/unresumable subagent (crash-loop cap,
   * deleted cwd, missing agent_session_id) into its parent's mailbox so the
   * parent does not wait forever for a dead worker.
   */
  reportSubagentFailure(
    kind: 'coding_agent' | 'pocket_agent',
    subagentId: string,
    parentChatId: string,
    reason: string,
  ): void {
    const key = this.outcomeKey(kind, subagentId);
    const disposerKey = `${kind === 'coding_agent' ? 'coding' : 'pocket'}:${subagentId}`;
    this.disposers.get(disposerKey)?.();
    this.disposers.delete(disposerKey);
    if (kind === 'coding_agent') this.codingParents.delete(subagentId);
    else this.pocketParents.delete(subagentId);
    // PA-199 (Round 5 B3): never re-create a watch and report a second time
    // when this subagent's outcome was already delivered to its parent.
    if (this.deliveredToParentKeys.has(key)) return;
    this.outcomes.set(key, {
      status: 'error',
      summary: reason,
      pendingApproval: false,
    });
    if (this.deps.db) {
      // Ensure watch exists so the atomic watch->mailbox delivery succeeds even
      // when `active_turns.parent_chat_id` predates `planner_subagent_watches`.
      upsertSubagentWatch(this.deps.db, {
        kind,
        subagent_id: subagentId,
        parent_chat_id: parentChatId,
      });
    }
    this.deliverToParent(kind, subagentId, parentChatId, 'error', reason);
  }

  /**
   * PA-199: rebuild parent->worker maps at boot from `planner_subagent_watches`
   * (and any interrupted subagent `active_turns`). Resumable workers and
   * subjects queued for `deferredFailures` (`failReactivation`) are skipped
   * here so boot neither attaches early nor flushes a stale "exited/done"
   * message ahead of `failReactivation`'s single error report (Round 5 B3).
   */
  async restoreWatchesAtBoot(args: {
    resumableSessionIds: ReadonlySet<string>;
    resumableChatIds: ReadonlySet<string>;
    deferredFailureSessionIds?: ReadonlySet<string>;
    deferredFailureChatIds?: ReadonlySet<string>;
    activeSubagentParents: ReadonlyArray<{
      kind: 'coding_agent' | 'pocket_agent';
      subagentId: string;
      parentChatId: string;
    }>;
  }): Promise<void> {
    const db = this.deps.db;
    if (!db) return;

    // Cross-check active subagent turns against `planner_subagent_watches` so
    // an upgrade or partial write never loses an active worker's parent link.
    for (const entry of args.activeSubagentParents) {
      upsertSubagentWatch(db, {
        kind: entry.kind,
        subagent_id: entry.subagentId,
        parent_chat_id: entry.parentChatId,
      });
    }

    const watches = readAllSubagentWatches(db);
    for (const watch of watches) {
      if (this.deps.hasPlannerChat && !this.deps.hasPlannerChat(watch.parent_chat_id)) {
        deleteSubagentWatch(db, watch.kind, watch.subagent_id);
        continue;
      }

      if (watch.kind === 'coding_agent') {
        // PA-199 (Round 4 §2 & Round 5 B3): leave resumable workers untracked
        // until start, and leave deferred-failure workers for `failReactivation`.
        if (
          args.resumableSessionIds.has(watch.subagent_id) ||
          args.deferredFailureSessionIds?.has(watch.subagent_id)
        ) {
          continue;
        }
        const info = this.deps.sessions.find(watch.subagent_id);
        if (!info) {
          this.deliverToParent(
            'coding_agent',
            watch.subagent_id,
            watch.parent_chat_id,
            'gone',
            'Subagent session was deleted.',
          );
          continue;
        }
        const turnOutcome = await this.readCodingSubagentTurnOutcome(watch.subagent_id);
        let summary = turnOutcome.summary;
        const status: SubagentChatStatus['status'] = isTerminalStatus(info.status) ? 'exited' : 'idle';
        if (this.beforeDeliverCodingSubagent) {
          const check = await this.beforeDeliverCodingSubagent(
            watch.parent_chat_id,
            watch.subagent_id,
            { status, summary, isError: turnOutcome.isError, fullText: turnOutcome.fullText },
          );
          if (!check.allowDelivery) {
            this.suppressDelivery('coding_agent', watch.subagent_id);
            continue;
          }
          if (check.summary !== undefined) summary = check.summary;
        }
        this.outcomes.set(this.outcomeKey('coding_agent', watch.subagent_id), {
          status,
          summary,
          pendingApproval: false,
        });
        this.deliverToParent('coding_agent', watch.subagent_id, watch.parent_chat_id, status, summary);
      } else {
        // PA-199 (Round 4 §2 & Round 5 B3): leave resumable chats untracked
        // until start, and leave deferred-failure chats for `failReactivation`.
        if (
          args.resumableChatIds.has(watch.subagent_id) ||
          args.deferredFailureChatIds?.has(watch.subagent_id)
        ) {
          continue;
        }
        if (this.deps.hasPlannerChat && !this.deps.hasPlannerChat(watch.subagent_id)) {
          this.deliverToParent(
            'pocket_agent',
            watch.subagent_id,
            watch.parent_chat_id,
            'gone',
            'Subagent chat was deleted.',
          );
          continue;
        }
        let summary = '(subagent output unavailable)';
        let status: SubagentChatStatus['status'] = 'done';
        try {
          const events = await this.deps.getPlannerChatHistory(watch.subagent_id);
          summary = lastMessageSummary(events);
          const last = [...events].reverse().find((e) => e.kind === 'turn_complete');
          if (last && last.kind === 'turn_complete' && last.isError) status = 'error';
        } catch {
          // fallback to default summary
        }
        this.outcomes.set(this.outcomeKey('pocket_agent', watch.subagent_id), {
          status,
          summary,
          pendingApproval: false,
        });
        this.deliverToParent('pocket_agent', watch.subagent_id, watch.parent_chat_id, status, summary);
      }
    }
  }

  trackPocketSubagent(childChatId: string, parentChatId: string): void {
    this.disposers.get(`pocket:${childChatId}`)?.();
    this.disposers.delete(`pocket:${childChatId}`);
    const key = this.outcomeKey('pocket_agent', childChatId);
    this.watchGeneration.set(key, (this.watchGeneration.get(key) ?? 0) + 1);
    this.deliveredToParentKeys.delete(key);

    this.pocketParents.set(childChatId, parentChatId);
    if (this.deps.db) {
      upsertSubagentWatch(this.deps.db, {
        kind: 'pocket_agent',
        subagent_id: childChatId,
        parent_chat_id: parentChatId,
      });
    }
    this.outcomes.set(this.outcomeKey('pocket_agent', childChatId), {
      status: 'running',
      summary: '(still working on its assigned task)',
      pendingApproval: false,
    });

    const unsubscribe = this.deps.observePlannerChat(childChatId, (event) => {
      if (event.kind === 'permission_request') {
        this.outcomes.set(this.outcomeKey('pocket_agent', childChatId), {
          status: 'paused_for_approval',
          summary: `Waiting on a human to approve tool "${event.toolName}" — open this chat in the Pocket Agent UI to answer.`,
          pendingApproval: true,
        });
      } else if (event.kind === 'permission_resolved') {
        const existing = this.outcomes.get(this.outcomeKey('pocket_agent', childChatId));
        if (existing?.status === 'paused_for_approval') {
          this.outcomes.set(this.outcomeKey('pocket_agent', childChatId), {
            status: 'running',
            summary: '(still working on its assigned task)',
            pendingApproval: false,
          });
        }
      } else if (event.kind === 'turn_complete') {
        void this.handlePocketTurnComplete(childChatId, parentChatId, event.isError);
      }
    });

    this.disposers.set(`pocket:${childChatId}`, unsubscribe);
  }

  private async handlePocketTurnComplete(childChatId: string, parentChatId: string, isError: boolean): Promise<void> {
    if (this.deps.sessions.isShuttingDown?.()) return;
    const key = this.outcomeKey('pocket_agent', childChatId);
    const gen = this.watchGeneration.get(key) ?? 0;
    this.pocketParents.delete(childChatId);
    this.disposers.get(`pocket:${childChatId}`)?.();
    this.disposers.delete(`pocket:${childChatId}`);

    try {
      let summary = '(subagent output unavailable)';
      try {
        const events = await this.deps.getPlannerChatHistory(childChatId);
        summary = lastMessageSummary(events);
      } catch {
        // fallback to default summary
      }
      const status: SubagentChatStatus['status'] = isError ? 'error' : 'done';
      if ((this.watchGeneration.get(key) ?? 0) !== gen) {
        if (this.deps.db) {
          insertPlannerMailboxMessage(this.deps.db, {
            id: crypto.randomUUID(),
            chat_id: parentChatId,
            subagent_id: childChatId,
            kind: 'pocket_agent',
            status,
            summary,
            created_at: Date.now(),
          });
          this.deps.onMailboxPersisted?.(parentChatId);
        } else {
          this.deps.enqueueMailbox(parentChatId, {
            subagentId: childChatId,
            kind: 'pocket_agent',
            status,
            summary,
          });
        }
        return;
      }
      this.outcomes.set(key, { status, summary, pendingApproval: false });
      this.deliverToParent('pocket_agent', childChatId, parentChatId, status, summary);
    } catch (err) {
      this.deps.logger?.warn({ err, childChatId, parentChatId }, 'failed to handle pocket subagent turn complete');
    }
  }

  private async onCodingSessionTurnComplete(sessionId: string): Promise<void> {
    if (this.deps.sessions.isShuttingDown?.()) return;
    const parentChatId = this.codingParents.get(sessionId);
    if (!parentChatId) return;

    const key = this.outcomeKey('coding_agent', sessionId);
    const gen = this.watchGeneration.get(key) ?? 0;
    this.codingParents.delete(sessionId);
    this.disposers.get(`coding:${sessionId}`)?.();
    this.disposers.delete(`coding:${sessionId}`);

    try {
      const turnOutcome = await this.readCodingSubagentTurnOutcome(sessionId);
      let summary = turnOutcome.summary;
      const info = this.deps.sessions.find(sessionId);
      const status: SubagentChatStatus['status'] = info && isTerminalStatus(info.status) ? 'exited' : 'idle';
      if (this.beforeDeliverCodingSubagent) {
        const check = await this.beforeDeliverCodingSubagent(parentChatId, sessionId, {
          status,
          summary,
          isError: turnOutcome.isError,
          fullText: turnOutcome.fullText,
        });
        if (!check.allowDelivery) {
          if ((this.watchGeneration.get(key) ?? 0) === gen) {
            this.suppressDelivery('coding_agent', sessionId);
          }
          return;
        }
        if (check.summary !== undefined) summary = check.summary;
      }
      if ((this.watchGeneration.get(key) ?? 0) !== gen) {
        // PA-199 (Round 6 R6-1): a newer watch (e.g. a queued `send_instruction`
        // delivered immediately via `RunQueue.pump()`) is already active on this
        // session. Deliver THIS turn's summary directly to the parent mailbox
        // without touching the newer watch's `outcomes`, `deliveredToParentKeys`,
        // or `planner_subagent_watches` row.
        if (this.deps.db) {
          insertPlannerMailboxMessage(this.deps.db, {
            id: crypto.randomUUID(),
            chat_id: parentChatId,
            subagent_id: sessionId,
            kind: 'coding_agent',
            status,
            summary,
            created_at: Date.now(),
          });
          this.deps.onMailboxPersisted?.(parentChatId);
        } else {
          this.deps.enqueueMailbox(parentChatId, {
            subagentId: sessionId,
            kind: 'coding_agent',
            status,
            summary,
          });
        }
        return;
      }
      this.outcomes.set(key, { status, summary, pendingApproval: false });
      this.deliverToParent('coding_agent', sessionId, parentChatId, status, summary);
    } catch (err) {
      this.deps.logger?.warn({ err, sessionId, parentChatId }, 'failed to handle coding subagent turn complete');
    }
  }

  private onCodingSessionPermissionChange(sessionId: string, pendingCount: number): void {
    const parentChatId = this.codingParents.get(sessionId);
    if (!parentChatId) return;

    if (pendingCount > 0) {
      this.outcomes.set(this.outcomeKey('coding_agent', sessionId), {
        status: 'paused_for_approval',
        summary: `Waiting on a human to approve ${pendingCount} tool call(s) — open this session in the Pocket Agent UI to answer.`,
        pendingApproval: true,
      });
    } else {
      const existing = this.outcomes.get(this.outcomeKey('coding_agent', sessionId));
      if (existing?.status === 'paused_for_approval') {
        this.outcomes.set(this.outcomeKey('coding_agent', sessionId), {
          status: 'running',
          summary: 'Still working on its assigned task.',
          pendingApproval: false,
        });
      }
    }
    this.codingSubagentPermissionChange?.(parentChatId, sessionId, pendingCount);
  }

  private onCodingSessionTerminated(sessionId: string): void {
    if (this.deps.sessions.isShuttingDown?.()) return;
    const parentChatId = this.codingParents.get(sessionId);
    this.codingParents.delete(sessionId);
    this.disposers.get(`coding:${sessionId}`)?.();
    this.disposers.delete(`coding:${sessionId}`);

    const status: SubagentChatStatus['status'] = 'exited';
    const summary = 'Subagent session was terminated.';
    this.outcomes.set(this.outcomeKey('coding_agent', sessionId), {
      status,
      summary,
      pendingApproval: false,
    });

    if (parentChatId) {
      if (this.beforeDeliverCodingSubagent) {
        const hook = this.beforeDeliverCodingSubagent;
        void hook(parentChatId, sessionId, { status, summary })
          .then((check) => {
            if (!check.allowDelivery) {
              this.suppressDelivery('coding_agent', sessionId);
              return;
            }
            this.deliverToParent(
              'coding_agent',
              sessionId,
              parentChatId,
              status,
              check.summary ?? summary,
            );
          })
          .catch((err) => {
            this.deps.logger?.warn({ err, sessionId, parentChatId }, 'pre-delivery review-loop check failed on terminate');
            this.deliverToParent('coding_agent', sessionId, parentChatId, status, summary);
          });
      } else {
        this.deliverToParent('coding_agent', sessionId, parentChatId, status, summary);
      }
    }
  }

  private onCodingSessionForgotten(sessionId: string): void {
    const parentChatId = this.codingParents.get(sessionId);
    this.codingParents.delete(sessionId);
    this.disposers.get(`coding:${sessionId}`)?.();
    this.disposers.delete(`coding:${sessionId}`);
    this.outcomes.delete(this.outcomeKey('coding_agent', sessionId));

    if (parentChatId) {
      this.deliverToParent('coding_agent', sessionId, parentChatId, 'gone', 'Subagent session was deleted.');
    }
  }

  private async readCodingSubagentTurnOutcome(
    sessionId: string,
  ): Promise<{ summary: string; isError: boolean; fullText: string | null }> {
    try {
      const live = this.deps.sessions.get(sessionId);
      if (live) {
        if (live.transport === 'terminal') {
          const raw = live.buffer.replayAfter(0).data;
          const text = stripAnsi(raw).trim();
          return {
            summary: text.length === 0 ? '(terminal output)' : truncateTail(text, 20_000),
            isError: false,
            fullText: null,
          };
        }
        const buffered = live.buffer.replayAfter(0).events.map((e) => e.event);
        const { events: priorEvents } = await readSessionHistory(this.deps.historyDeps, sessionId);
        const allEvents = [...priorEvents, ...buffered];
        return {
          summary: lastMessageSummary(allEvents),
          isError: lastTurnCompletedWithError(allEvents),
          fullText: lastMessageFullText(allEvents),
        };
      }
      const { events } = await readSessionHistory(this.deps.historyDeps, sessionId);
      return {
        summary: lastMessageSummary(events),
        isError: lastTurnCompletedWithError(events),
        fullText: lastMessageFullText(events),
      };
    } catch {
      return { summary: '(subagent output unavailable)', isError: false, fullText: null };
    }
  }
}

function lastTurnCompletedWithError(events: readonly AgentEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.kind === 'turn_complete') {
      return ev.isError === true;
    }
  }
  return false;
}
