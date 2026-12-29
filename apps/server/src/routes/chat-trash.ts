import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  RestoreTrashedChatRequest,
  type ConversationInfo,
  type RestoreTrashedChatResponse,
  type TrashedChatItem,
  type TrashedChatListResponse,
} from '@pocketagent/protocol';
import {
  hasHiddenChat,
  readHiddenChatEntries,
  readTrashedSession,
  readTrashedSessions,
} from '../db/index.js';
import { canonicalizePath } from '../path-identity.js';
import { isContained, WorkspaceError } from '../workspaces/index.js';
import { refuseDisallowedPrincipal } from './shared.js';

const MAX_TRASH_ITEMS = 200;
/** Caps direct disk probes for older hidden Claude conversations not in the recent 200 scan or `transcript_sources`. */
const MAX_DIRECT_CONVERSATION_PROBES = 25;

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

interface IndexedConversationMeta {
  conversation_id: string;
  agent: string;
  cwd: string | null;
  title: string;
  last_turn_at: number | null;
  updated_at: number;
}

/**
 * Per-host chat recycle bin routes (`GET /api/chats/trash` and
 * `POST /api/chats/trash/restore`).
 *
 * Surfaces:
 * - Soft-deleted Pocket Agent chats (`planner_chats.deleted_at IS NOT NULL`).
 * - Removed coding-agent sessions with a resumable `agent_session_id`
 *   (`trashed_sessions`), covering Claude Code, Codex, agy, Pi, and OpenCode.
 * - Hidden disk-only Claude Code conversations (`hidden_chats`) without an
 *   accompanying session snapshot (including chats removed before this feature).
 *
 * Restricted to human browser cookie sessions and bound Hub `pah_` credentials.
 * Never logs titles, prompts, or paths, and strictly enforces workspace
 * containment for every coding-agent entry.
 */
export const chatTrashRoutes: FastifyPluginAsync = async (app) => {
  async function isCwdContained(cwd: string): Promise<boolean> {
    const { workspaces } = app.pocket;
    try {
      await workspaces.resolveWorkspacePath(cwd);
      return true;
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === 'not_found') {
        const canonical = canonicalizePath(cwd);
        return workspaces.getRoots().some((root) => isContained(root, canonical));
      }
      return false;
    }
  }

  function readIndexedClaudeMeta(ids: readonly string[]): Map<string, IndexedConversationMeta> {
    const out = new Map<string, IndexedConversationMeta>();
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = app.pocket.db
      .prepare(
        `SELECT conversation_id, agent, cwd, title, last_turn_at, updated_at
           FROM transcript_sources
          WHERE kind = 'coding'
            AND agent = 'claude'
            AND conversation_id IN (${placeholders})`,
      )
      .all(...ids) as IndexedConversationMeta[];
    for (const row of rows) {
      if (!row.conversation_id) continue;
      if (!out.has(row.conversation_id)) out.set(row.conversation_id, row);
    }
    return out;
  }

  app.get('/api/chats/trash', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Chat recycle bin')) return reply;
    const { db, sessions, plannerChats, plannerWorkspaces, conversations, workspaces, agents } =
      app.pocket;

    const items: TrashedChatItem[] = [];

    // 1. Soft-deleted Pocket Agent chats.
    for (const chat of plannerChats.listDeleted(MAX_TRASH_ITEMS)) {
      const workspaceMissing =
        chat.workspaceId === null || !plannerWorkspaces.get(chat.workspaceId);
      const locationLabel = chat.docWorkspaceName
        ? `${chat.workspaceName} · ${chat.docWorkspaceName}`
        : chat.workspaceName;
      items.push({
        key: `planner:${chat.id}`,
        kind: 'planner',
        id: chat.id,
        title: chat.title?.trim() || 'Untitled chat',
        deletedAt: chat.deletedAt,
        createdAt: chat.createdAt,
        updatedAt: chat.lastActivityAt,
        agent: null,
        agentDisplayName: 'Pocket Agent',
        locationLabel,
        cwd: null,
        workspaceId: chat.workspaceId,
        messageCount: null,
        cronJobId: chat.cronJobId ?? null,
        conversationId: null,
        ...(workspaceMissing ? { workspaceMissing: true } : {}),
      });
    }

    // 2. Archived coding-agent session snapshots (`trashed_sessions`).
    const allSessions = sessions.list(MAX_TRASH_ITEMS);
    const activeSessionIds = new Set(allSessions.map((s) => s.id));
    const liveConversationIds = new Set(
      sessions
        .listLive()
        .map((s) => s.agentSessionId)
        .filter((id): id is string => Boolean(id)),
    );
    const coveredConversationIds = new Set<string>();

    for (const row of readTrashedSessions(db, MAX_TRASH_ITEMS)) {
      if (activeSessionIds.has(row.id)) continue;
      if (row.conversation_id) {
        if (liveConversationIds.has(row.conversation_id)) continue;
        if (coveredConversationIds.has(row.conversation_id)) continue;
      }
      if (!(await isCwdContained(row.cwd))) continue;
      if (row.conversation_id) coveredConversationIds.add(row.conversation_id);
      items.push({
        key: `session:${row.id}`,
        kind: 'session',
        id: row.id,
        title: row.title.trim() || 'Untitled chat',
        deletedAt: row.deleted_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        agent: row.agent,
        agentDisplayName: agents.get(row.agent)?.displayName ?? row.agent,
        locationLabel: workspaces.labelFor(row.cwd),
        cwd: row.cwd,
        workspaceId: null,
        messageCount: null,
        cronJobId: null,
        conversationId: row.conversation_id,
      });
    }

    // 3. Disk-only hidden Claude Code conversations (`hidden_chats`) not
    // already represented by a `trashed_sessions` snapshot. Non-Claude agents
    // without a session snapshot cannot be restored into `ProjectService.list`
    // because only Claude transcripts are scanned directly from disk.
    const remainingHidden = readHiddenChatEntries(db, MAX_TRASH_ITEMS).filter(
      (entry) =>
        !coveredConversationIds.has(entry.conversationId) &&
        !liveConversationIds.has(entry.conversationId),
    );
    if (remainingHidden.length > 0) {
      const recent = await conversations.list(MAX_TRASH_ITEMS);
      const recentById = new Map<string, ConversationInfo>(recent.map((c) => [c.id, c]));
      const missingIds = remainingHidden
        .filter((e) => !recentById.has(e.conversationId))
        .map((e) => e.conversationId);
      const indexedById = readIndexedClaudeMeta(missingIds);
      const toProbe = remainingHidden
        .filter((e) => !recentById.has(e.conversationId) && !indexedById.has(e.conversationId))
        .slice(0, MAX_DIRECT_CONVERSATION_PROBES);
      const probedList = await Promise.all(
        toProbe.map(async (entry) => ({
          id: entry.conversationId,
          info: await conversations.find(entry.conversationId),
        })),
      );
      const probedById = new Map<string, ConversationInfo>();
      for (const entry of probedList) {
        if (entry.info) probedById.set(entry.id, entry.info);
      }

      const claudeDisplayName = agents.get('claude')?.displayName ?? 'Claude Code';
      for (const entry of remainingHidden) {
        const info = recentById.get(entry.conversationId) ?? probedById.get(entry.conversationId);
        if (info) {
          items.push({
            key: `conversation:${entry.conversationId}`,
            kind: 'conversation',
            id: entry.conversationId,
            title: info.title.trim() || 'Untitled chat',
            deletedAt: entry.createdAt,
            createdAt: null,
            updatedAt: info.updatedAt,
            agent: 'claude',
            agentDisplayName: claudeDisplayName,
            locationLabel: workspaces.labelFor(info.cwd),
            cwd: info.cwd,
            workspaceId: null,
            messageCount: info.messageCount,
            cronJobId: null,
            conversationId: entry.conversationId,
          });
          continue;
        }
        const indexed = indexedById.get(entry.conversationId);
        if (indexed?.cwd && (await isCwdContained(indexed.cwd))) {
          items.push({
            key: `conversation:${entry.conversationId}`,
            kind: 'conversation',
            id: entry.conversationId,
            title: indexed.title.trim() || 'Untitled chat',
            deletedAt: entry.createdAt,
            createdAt: null,
            updatedAt: indexed.last_turn_at ?? indexed.updated_at,
            agent: 'claude',
            agentDisplayName: claudeDisplayName,
            locationLabel: workspaces.labelFor(indexed.cwd),
            cwd: indexed.cwd,
            workspaceId: null,
            messageCount: null,
            cronJobId: null,
            conversationId: entry.conversationId,
          });
        }
      }
    }

    items.sort((a, b) => b.deletedAt - a.deletedAt || b.updatedAt - a.updatedAt);
    const response: TrashedChatListResponse = { items };
    return noStore(reply).send(response);
  });

  app.post('/api/chats/trash/restore', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Chat recycle bin')) return reply;
    const parsed = RestoreTrashedChatRequest.safeParse(request.body);
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    const { db, sessions, plannerChats, conversations } = app.pocket;
    const { kind, id } = parsed.data;

    if (kind === 'planner') {
      const restored = plannerChats.restore(id);
      if (!restored) {
        return noStore(reply)
          .code(404)
          .send({ error: { code: 'not_found', message: 'Deleted chat not found.' } });
      }
      const response: RestoreTrashedChatResponse = { ok: true, kind: 'planner', id: restored.id };
      return noStore(reply).send(response);
    }

    if (kind === 'session') {
      const trashed = readTrashedSession(db, id);
      if (!trashed) {
        return noStore(reply)
          .code(404)
          .send({ error: { code: 'not_found', message: 'Deleted chat not found.' } });
      }
      if (!(await isCwdContained(trashed.cwd))) {
        return noStore(reply).code(403).send({
          error: {
            code: 'forbidden',
            message: 'This chat belongs to a directory outside configured workspaces.',
          },
        });
      }
      const restored = sessions.restoreTrashedSession(id);
      if (!restored) {
        return noStore(reply)
          .code(404)
          .send({ error: { code: 'not_found', message: 'Deleted chat not found.' } });
      }
      const response: RestoreTrashedChatResponse = {
        ok: true,
        kind: 'session',
        id: restored.id,
        conversationId: restored.conversationId,
      };
      return noStore(reply).send(response);
    }

    // `conversation`: disk-only hidden Claude Code transcript.
    if (!hasHiddenChat(db, id)) {
      return noStore(reply)
        .code(404)
        .send({ error: { code: 'not_found', message: 'Deleted chat not found.' } });
    }
    const info = await conversations.find(id);
    if (!info) {
      const indexed = readIndexedClaudeMeta([id]).get(id);
      if (!indexed?.cwd || !(await isCwdContained(indexed.cwd))) {
        return noStore(reply)
          .code(404)
          .send({ error: { code: 'not_found', message: 'Deleted chat transcript not found.' } });
      }
    }
    sessions.unhideChat(id);
    const response: RestoreTrashedChatResponse = {
      ok: true,
      kind: 'conversation',
      id,
      conversationId: id,
    };
    return noStore(reply).send(response);
  });
};
