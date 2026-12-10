import { z } from 'zod';
import type { SessionTransport } from './agent-events.js';
import { chatDotState, plannerChatDotState, type ChatDotState } from './chat-status.js';
import { HubHostId } from './hub-registry.js';
import { isTerminalStatus, type SessionStatus } from './session.js';

/**
 * PA-250 (Epic PA-249): per-backend agent status counts (`GET /api/agents/summary`)
 * and Hub fleet aggregation (`GET /api/hub/agents/summary`).
 *
 * Counts only — never carries session/chat ids, titles, prompts, or paths so
 * the dashboard, floating mini panel, and LIVE dock tile can poll every ~5 s
 * without leaking transcript metadata.
 */

const NonNegInt = z.number().int().nonnegative();

export const CodingAgentStatusCounts = z.object({
  needYou: NonNegInt,
  running: NonNegInt,
  unread: NonNegInt,
  idle: NonNegInt,
});
export type CodingAgentStatusCounts = z.infer<typeof CodingAgentStatusCounts>;

export const PocketAgentStatusCounts = z.object({
  needYou: NonNegInt,
  running: NonNegInt,
  unread: NonNegInt,
});
export type PocketAgentStatusCounts = z.infer<typeof PocketAgentStatusCounts>;

export const AgentStatusByKind = z.object({
  coding: CodingAgentStatusCounts,
  pocket: PocketAgentStatusCounts,
});
export type AgentStatusByKind = z.infer<typeof AgentStatusByKind>;

export const AgentStatusCounts = z.object({
  needYou: NonNegInt,
  running: NonNegInt,
  unread: NonNegInt,
  idle: NonNegInt,
  queued: NonNegInt,
});
export type AgentStatusCounts = z.infer<typeof AgentStatusCounts>;

/**
 * Per-backend counts returned by `GET /api/agents/summary`.
 *
 * Buckets agree with the PA-165 status dots and PA-182 Agents view Kanban:
 * - `needYou`: `approval` dot state (coding + Pocket Agent). Never includes `queued`.
 * - `running`: `running` dot state (coding + Pocket Agent, including PA-199 resuming).
 * - `unread`: `unread` dot state (coding + non-scheduled Pocket Agent).
 * - `idle`: `idle` dot state (live read coding sessions only; Pocket Agent chats have no idle process).
 * - `queued`: queued webhook deliveries + queued session prompts (`session_prompt_queue`).
 */
export const AgentStatusSummary = AgentStatusCounts.extend({
  byKind: AgentStatusByKind,
  computedAt: NonNegInt,
});
export type AgentStatusSummary = z.infer<typeof AgentStatusSummary>;

/**
 * What the Hub's health poller caches per bound host for `/api/agents/summary`.
 *
 * Probe-not-version, like PA-133's `HubHostCapabilities`:
 * - `ok`: backend answered 200 with a valid `AgentStatusSummary`.
 * - `unavailable`: backend answered 404 (older build — UI shows "upgrade host", never 0).
 * - `unreachable`: host is offline or the probe failed/timed out (UI shows "unreachable", never 0).
 */
export const HubHostAgentSummary = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    summary: AgentStatusSummary,
    fetchedAt: NonNegInt,
  }),
  z.object({
    status: z.literal('unavailable'),
    fetchedAt: NonNegInt,
  }),
  z.object({
    status: z.literal('unreachable'),
    fetchedAt: NonNegInt,
  }),
]);
export type HubHostAgentSummary = z.infer<typeof HubHostAgentSummary>;

export const HubAgentSummaryTotals = AgentStatusCounts.extend({
  byKind: AgentStatusByKind,
});
export type HubAgentSummaryTotals = z.infer<typeof HubAgentSummaryTotals>;

const HubAgentSummaryHostBase = {
  hostId: HubHostId,
  label: z.string(),
  online: z.boolean(),
  /** Platform from the cached PA-133 capability card (e.g. `linux`, `darwin`), or null if unknown. */
  platform: z.string().nullable(),
};

/** One enabled host row in `GET /api/hub/agents/summary` (ids and labels only; never paths/titles). */
export const HubAgentSummaryHostEntry = z.discriminatedUnion('status', [
  z.object({
    ...HubAgentSummaryHostBase,
    status: z.literal('ok'),
    summary: AgentStatusSummary,
    fetchedAt: NonNegInt,
  }),
  z.object({
    ...HubAgentSummaryHostBase,
    status: z.literal('unavailable'),
    fetchedAt: NonNegInt.nullable(),
  }),
  z.object({
    ...HubAgentSummaryHostBase,
    status: z.literal('unreachable'),
    fetchedAt: NonNegInt.nullable(),
  }),
]);
export type HubAgentSummaryHostEntry = z.infer<typeof HubAgentSummaryHostEntry>;

/** Response of the Hub's `GET /api/hub/agents/summary` route. */
export const HubAgentSummaryResponse = z.object({
  totals: HubAgentSummaryTotals,
  hosts: z.array(HubAgentSummaryHostEntry),
  computedAt: NonNegInt,
});
export type HubAgentSummaryResponse = z.infer<typeof HubAgentSummaryResponse>;

// ---- Shared classification & summarization helpers ---------------------------

export interface SummarizeCodingSessionInput {
  transport: SessionTransport;
  agent?: string | undefined;
  status: SessionStatus;
  busy?: boolean | undefined;
  busySince?: number | null | undefined;
  startedAt?: number | null | undefined;
  createdAt?: number | undefined;
  pendingApprovalsCount?: number | undefined;
  awaitingApproval?: boolean | undefined;
  unread?: boolean | undefined;
  resuming?: boolean | undefined;
}

export interface SummarizePlannerChatInput {
  id?: string | undefined;
  parentChatId?: string | null | undefined;
  cronJobId?: string | null | undefined;
  busy?: boolean | undefined;
  awaitingApproval?: boolean | undefined;
  unread?: boolean | undefined;
  pendingWakeTimer?: unknown;
  pendingSubagentsCount?: number | undefined;
  resuming?: boolean | undefined;
}

export interface SummarizeAgentStatusInput {
  sessions: readonly SummarizeCodingSessionInput[];
  plannerChats: readonly SummarizePlannerChatInput[];
  /** Number of queued runs (queued webhook deliveries + `session_prompt_queue` rows). */
  queuedCount?: number | undefined;
  /** Epoch ms for `computedAt` (defaults to `Date.now()`). */
  now?: number | undefined;
}

/**
 * Classifies one coding session into its PA-165 dot state using the exact same
 * rules as the Agents view Kanban (`fleet-groups.ts`) and `GET /api/agents/summary`:
 *
 * - Raw `terminal` and `shell` sessions are excluded (`null`) because they have
 *   no turn lifecycle and live in the Agents view's separate Terminal section.
 * - PA-199 `resuming` sessions count as `'running'`, even while their SQLite
 *   status is still `'interrupted'` inside the boot re-activation gate.
 * - Non-resuming terminated sessions are excluded (`null`).
 */
export function codingSessionStatusDot(session: SummarizeCodingSessionInput): ChatDotState | null {
  if (session.transport !== 'structured' || session.agent === 'shell') return null;

  const live = !isTerminalStatus(session.status);
  if (!live) {
    return session.resuming === true ? 'running' : null;
  }

  const awaitingApproval =
    (session.pendingApprovalsCount ?? 0) > 0 || session.awaitingApproval === true;
  const busySince =
    session.busySince ??
    (session.busy || session.resuming === true
      ? (session.startedAt ?? session.createdAt ?? 0)
      : null);

  return chatDotState({
    live: true,
    busySince,
    awaitingApproval,
    unread: session.unread,
  });
}

/**
 * Whether a Pocket Agent chat originated from a scheduled cron job (either
 * directly via `cronJobId` or as a descendant subagent chat).
 */
export function isScheduledPlannerChat<
  T extends { id?: string | undefined; parentChatId?: string | null | undefined; cronJobId?: string | null | undefined },
>(chat: T, chatById: ReadonlyMap<string, T>): boolean {
  let cur: T | undefined = chat;
  const seen = new Set<string>();
  while (cur) {
    if (cur.cronJobId) return true;
    if (cur.id !== undefined) {
      if (seen.has(cur.id)) return false;
      seen.add(cur.id);
    }
    cur = cur.parentChatId ? chatById.get(cur.parentChatId) : undefined;
  }
  return false;
}

/**
 * Classifies one Pocket Agent chat into its PA-165 dot state for the Agents
 * view Kanban and `GET /api/agents/summary`:
 *
 * - Uses `plannerChatDotState`, with PA-199 `resuming` counting as `'running'`.
 * - Excludes finished (`unread`) scheduled-job chats and their subagent chats
 *   so recurring unattended cron runs do not pile up in Unread / Idle; they
 *   still count while `running` or parked on `approval`.
 */
export function plannerChatSummaryDot<T extends SummarizePlannerChatInput>(
  chat: T,
  chatById: ReadonlyMap<string, T>,
): ChatDotState | null {
  const dot = plannerChatDotState({
    busy: chat.busy || chat.resuming === true,
    awaitingApproval: chat.awaitingApproval,
    unread: chat.unread,
    pendingWakeTimer: chat.pendingWakeTimer,
    pendingSubagentsCount: chat.pendingSubagentsCount,
  });
  if (dot === null) return null;
  if (dot === 'unread' && isScheduledPlannerChat(chat, chatById)) return null;
  return dot;
}

/**
 * Pure status counter shared by `GET /api/agents/summary` and the web Agents
 * view (`buildFleetKanban`) so the dashboard counts and the Kanban board
 * columns can never drift.
 */
export function summarizeAgentStatus(input: SummarizeAgentStatusInput): AgentStatusSummary {
  const coding: CodingAgentStatusCounts = {
    needYou: 0,
    running: 0,
    unread: 0,
    idle: 0,
  };
  const pocket: PocketAgentStatusCounts = {
    needYou: 0,
    running: 0,
    unread: 0,
  };

  for (const session of input.sessions) {
    const dot = codingSessionStatusDot(session);
    if (dot === 'approval') coding.needYou += 1;
    else if (dot === 'running') coding.running += 1;
    else if (dot === 'unread') coding.unread += 1;
    else if (dot === 'idle') coding.idle += 1;
  }

  const chatById = new Map<string, SummarizePlannerChatInput>();
  for (const chat of input.plannerChats) {
    if (chat.id !== undefined) chatById.set(chat.id, chat);
  }
  for (const chat of input.plannerChats) {
    const dot = plannerChatSummaryDot(chat, chatById);
    if (dot === 'approval') pocket.needYou += 1;
    else if (dot === 'running') pocket.running += 1;
    else if (dot === 'unread') pocket.unread += 1;
  }

  const queued = Math.max(0, Math.trunc(input.queuedCount ?? 0));

  return {
    needYou: coding.needYou + pocket.needYou,
    running: coding.running + pocket.running,
    unread: coding.unread + pocket.unread,
    idle: coding.idle,
    queued,
    byKind: { coding, pocket },
    computedAt: input.now ?? Date.now(),
  };
}

/**
 * Sums per-host `ok` summaries into fleet totals for `GET /api/hub/agents/summary`.
 * Unavailable and unreachable hosts stay listed in `hosts` without contributing
 * zero-filled summaries.
 */
export function aggregateHubAgentSummaries(
  hosts: readonly HubAgentSummaryHostEntry[],
  now = Date.now(),
): HubAgentSummaryResponse {
  const coding: CodingAgentStatusCounts = { needYou: 0, running: 0, unread: 0, idle: 0 };
  const pocket: PocketAgentStatusCounts = { needYou: 0, running: 0, unread: 0 };
  let needYou = 0;
  let running = 0;
  let unread = 0;
  let idle = 0;
  let queued = 0;

  for (const host of hosts) {
    if (host.status !== 'ok') continue;
    const s = host.summary;
    needYou += s.needYou;
    running += s.running;
    unread += s.unread;
    idle += s.idle;
    queued += s.queued;
    coding.needYou += s.byKind.coding.needYou;
    coding.running += s.byKind.coding.running;
    coding.unread += s.byKind.coding.unread;
    coding.idle += s.byKind.coding.idle;
    pocket.needYou += s.byKind.pocket.needYou;
    pocket.running += s.byKind.pocket.running;
    pocket.unread += s.byKind.pocket.unread;
  }

  return {
    totals: {
      needYou,
      running,
      unread,
      idle,
      queued,
      byKind: { coding, pocket },
    },
    hosts: [...hosts],
    computedAt: now,
  };
}
