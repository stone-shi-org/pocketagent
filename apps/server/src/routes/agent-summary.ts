import type { FastifyPluginAsync } from 'fastify';
import {
  summarizeAgentStatus,
  type AgentStatusSummary,
  type SummarizeCodingSessionInput,
} from '@pocketagent/protocol';
import { readChatReadMarks, sessionAttention } from '../chats/read-marks.js';
import type { PocketContext } from '../types.js';

/**
 * PA-250: computes this backend's `AgentStatusSummary` purely from in-memory
 * state + SQLite read marks / queues, with zero subprocesses.
 *
 * Uses the exact same classification helper (`summarizeAgentStatus`) that the
 * web Agents view Kanban uses so dashboard counts and Kanban column counts
 * cannot drift:
 * - Coding sessions: live structured sessions (plus any PA-199 boot-resuming
 *   sessions not yet back in `sessions.listLive()`); terminal and shell
 *   sessions are excluded.
 * - Pocket Agent chats: `plannerChats.list()` (already carries `busy`,
 *   `awaitingApproval`, `unread`, `pendingWakeTimer`, `pendingSubagentsCount`,
 *   `cronJobId`, `parentChatId`, and PA-199 boot-gate `busy` state).
 * - Queued runs: queued webhook deliveries + `session_prompt_queue` rows
 *   (`webhooks.queuedByTree()` + `promptQueue.queuedByTree()`), never folded
 *   into `needYou`.
 */
export function buildAgentStatusSummary(
  pocket: PocketContext,
  now = Date.now(),
): AgentStatusSummary {
  const { db, sessions, plannerChats, webhooks, promptQueue, durableTurns } = pocket;

  const sessionReadMarks = readChatReadMarks(db, 'session');
  const liveSessions = sessions.listLive();
  const seenSessionIds = new Set<string>();
  const codingSessions: SummarizeCodingSessionInput[] = [];

  for (const s of liveSessions) {
    seenSessionIds.add(s.id);
    const attn = sessionAttention(s, sessionReadMarks);
    codingSessions.push({
      transport: s.transport,
      agent: s.agent,
      status: s.status,
      busy: s.busy,
      busySince: s.busySince,
      startedAt: s.startedAt,
      createdAt: s.createdAt,
      pendingApprovalsCount: s.pendingApprovalsCount,
      awaitingApproval: attn.awaitingApproval,
      unread: attn.unread,
      resuming: s.resuming,
    });
  }

  for (const resumingId of durableTurns.resumingSessionIds()) {
    if (seenSessionIds.has(resumingId)) continue;
    const info = sessions.find(resumingId);
    if (info) {
      codingSessions.push({
        transport: info.transport,
        agent: info.agent,
        status: info.status,
        busy: info.busy,
        busySince: info.busySince,
        startedAt: info.startedAt,
        createdAt: info.createdAt,
        pendingApprovalsCount: info.pendingApprovalsCount,
        resuming: true,
      });
    } else {
      codingSessions.push({
        transport: 'structured',
        status: 'interrupted',
        resuming: true,
      });
    }
  }

  const chats = plannerChats.list();

  let queuedCount = 0;
  for (const items of webhooks.queuedByTree().values()) queuedCount += items.length;
  for (const items of promptQueue.queuedByTree().values()) queuedCount += items.length;

  return summarizeAgentStatus({
    sessions: codingSessions,
    plannerChats: chats,
    queuedCount,
    now,
  });
}

/**
 * PA-250: `GET /api/agents/summary` — counts-only agent status summary for
 * standalone dashboards and the Hub's 5 s fleet aggregator.
 *
 * Authentication: browser cookie session or bound Hub `pah_` credential ONLY.
 * External `pam_` / `pan_` / `pax_` tokens (and unauthenticated requests) are
 * rejected with 401 by `app.ts`'s `onRequest` hook; the in-handler guard also
 * refuses in-process MCP principals (`InternalApiClient`) with 403.
 */
export const agentSummaryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/agents/summary', async (request, reply) => {
    if (
      request.mcpPrincipal !== undefined ||
      request.pageWatchPrincipal !== undefined ||
      (!request.authSession && !request.hubPrincipal)
    ) {
      return reply.code(403).send({
        error: {
          code: 'forbidden',
          message: 'Agent status summary is only reachable with a browser session or bound Hub credential.',
        },
      });
    }
    return reply.header('cache-control', 'no-store').send(buildAgentStatusSummary(app.pocket));
  });
};
