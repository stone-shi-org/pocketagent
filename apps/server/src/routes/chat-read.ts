import fs from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import { MarkChatReadRequest, SetChatPinRequest, type SetChatPinResponse } from '@pocketagent/protocol';
import { clearChatPin, parseNotePinId, setNotePinned, setPinnedItem } from '../chats/pins.js';
import { markChatRead } from '../chats/read-marks.js';

/**
 * PA-165: `POST /api/chats/read` — "someone is looking at this chat now",
 * which clears its status dot's unread state on every device.
 *
 * Sent by a chat page while it is visible: on open, when the tab or window
 * comes back into view, and when a turn finishes while it is on screen. The
 * mark is stamped with the server's clock (see `read-marks.ts`). The target
 * must exist, so the table cannot be filled with ids nothing will ever sweep;
 * an unknown id is a 404 the page ignores.
 */
export const chatReadRoutes: FastifyPluginAsync = async (app) => {
  app.post('/api/chats/read', async (request, reply) => {
    const parsed = MarkChatReadRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' } });
    }
    const { kind, id } = parsed.data;
    const exists =
      kind === 'session' ? app.pocket.sessions.find(id) !== null : app.pocket.plannerChats.get(id) !== null;
    if (!exists) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such chat.' } });
    }
    markChatRead(app.pocket.db, kind, id);
    return reply.code(204).send();
  });

  /**
   * Pin or unpin a left-tree item (coding session/conversation, shell session,
   * Pocket Agent chat, or Notes vault). Persisted server-side so bulk
   * clear-finished, worktree/project delete guards, desktop tabs, and phone
   * layouts stay in sync.
   */
  app.post('/api/chats/pin', async (request, reply) => {
    const parsed = SetChatPinRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' } });
    }
    const { kind, id, pinned, sessionId, conversationId } = parsed.data;
    const { db, sessions, plannerChats, docWorkspaces } = app.pocket;

    if (kind === 'session') {
      const session = sessions.find(id);
      if (pinned && !session) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
      }
      if (pinned) {
        setPinnedItem(db, 'session', id, true);
        const convId = conversationId ?? session?.agentSessionId ?? null;
        if (convId) setPinnedItem(db, 'conversation', convId, true);
      } else {
        clearChatPin(db, {
          sessionId: id,
          conversationId: conversationId ?? session?.agentSessionId ?? null,
          allSessions: sessions.list(),
        });
      }
    } else if (kind === 'conversation') {
      if (pinned) {
        setPinnedItem(db, 'conversation', id, true);
        if (sessionId) setPinnedItem(db, 'session', sessionId, true);
      } else {
        clearChatPin(db, {
          sessionId: sessionId ?? null,
          conversationId: id,
          allSessions: sessions.list(),
        });
      }
    } else if (kind === 'planner') {
      if (pinned && !plannerChats.get(id)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such chat.' } });
      }
      setPinnedItem(db, 'planner', id, pinned);
    } else if (kind === 'vault') {
      const ws = docWorkspaces.get(id);
      if (pinned && (!ws || ws.kind !== 'notes')) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such vault.' } });
      }
      setPinnedItem(db, 'vault', id, pinned);
    } else if (kind === 'note') {
      const parsedId = parseNotePinId(id);
      if (!parsedId) {
        return reply.code(400).send({ error: { code: 'bad_request', message: 'Invalid note pin id.' } });
      }
      const ws = docWorkspaces.get(parsedId.vaultId);
      if (pinned) {
        if (!ws || ws.kind !== 'notes') {
          return reply.code(404).send({ error: { code: 'not_found', message: 'No such vault.' } });
        }
        try {
          const resolved = docWorkspaces.resolveExistingPath(parsedId.vaultId, parsedId.relPath);
          if (!resolved.relPath || fs.lstatSync(resolved.absPath).isDirectory()) {
            return reply.code(400).send({
              error: { code: 'bad_request', message: 'Only notes/files can be pinned, not folders.' },
            });
          }
          setNotePinned(db, parsedId.vaultId, resolved.relPath, true);
        } catch {
          return reply.code(404).send({ error: { code: 'not_found', message: 'No such note.' } });
        }
      } else {
        setNotePinned(db, parsedId.vaultId, parsedId.relPath, false);
      }
      if (ws?.kind === 'notes') {
        docWorkspaces.publishWorkspaceEvent(parsedId.vaultId, {
          type: 'tree_changed',
          vaultId: parsedId.vaultId,
          changedAt: Date.now(),
        });
      }
    }

    const response: SetChatPinResponse = { ok: true, pinned };
    return reply.send(response);
  });
};
