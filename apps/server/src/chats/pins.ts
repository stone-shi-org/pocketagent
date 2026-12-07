import type { PinnedItemKind, ProjectInfo, SessionInfo } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';

export const PINNED_ITEMS_DDL = `
CREATE TABLE IF NOT EXISTS pinned_items (
  kind       TEXT NOT NULL,
  id         TEXT NOT NULL,
  pinned_at  INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
`;

export function setPinnedItem(
  db: Db,
  kind: PinnedItemKind,
  id: string,
  pinned: boolean,
  at = Date.now(),
): void {
  if (pinned) {
    db.prepare(
      `INSERT INTO pinned_items (kind, id, pinned_at) VALUES (?, ?, ?)
         ON CONFLICT(kind, id) DO UPDATE SET pinned_at = excluded.pinned_at`,
    ).run(kind, id, at);
  } else {
    db.prepare('DELETE FROM pinned_items WHERE kind = ? AND id = ?').run(kind, id);
  }
}

export function deletePinnedItem(db: Db, kind: PinnedItemKind, id: string): void {
  db.prepare('DELETE FROM pinned_items WHERE kind = ? AND id = ?').run(kind, id);
}

export function isItemPinned(db: Db, kind: PinnedItemKind, id: string): boolean {
  const row = db
    .prepare('SELECT 1 AS found FROM pinned_items WHERE kind = ? AND id = ?')
    .get(kind, id) as { found: number } | undefined;
  return row !== undefined;
}

export function readPinnedItems(db: Db, kind: PinnedItemKind): Set<string> {
  const rows = db.prepare('SELECT id FROM pinned_items WHERE kind = ?').all(kind) as {
    id: string;
  }[];
  return new Set(rows.map((r) => r.id));
}

export interface AllPinnedItems {
  session: Set<string>;
  conversation: Set<string>;
  planner: Set<string>;
  vault: Set<string>;
}

export function readAllPinnedItems(db: Db): AllPinnedItems {
  const rows = db.prepare('SELECT kind, id FROM pinned_items').all() as {
    kind: string;
    id: string;
  }[];
  const out: AllPinnedItems = {
    session: new Set(),
    conversation: new Set(),
    planner: new Set(),
    vault: new Set(),
  };
  for (const row of rows) {
    if (row.kind === 'session') out.session.add(row.id);
    else if (row.kind === 'conversation') out.conversation.add(row.id);
    else if (row.kind === 'planner') out.planner.add(row.id);
    else if (row.kind === 'vault') out.vault.add(row.id);
  }
  return out;
}

export interface EffectiveSessionPins {
  sessions: Set<string>;
  conversations: Set<string>;
  adoptTargets: Set<string>;
}

/**
 * Expands raw `pinned_items` rows across session groups that collapse to one
 * sidebar row (`agentSessionId` for resumed coding chats, `adoptTargetId` for
 * re-attached tmux panes) so pinning survives resume/re-attach transitions.
 */
export function buildEffectiveSessionPins(
  pinned: Pick<AllPinnedItems, 'session' | 'conversation'>,
  sessions: readonly Pick<SessionInfo, 'id' | 'agentSessionId' | 'adoptTargetId'>[],
): EffectiveSessionPins {
  const effectiveSessions = new Set(pinned.session);
  const effectiveConversations = new Set(pinned.conversation);
  const effectiveAdoptTargets = new Set<string>();

  for (const s of sessions) {
    if (effectiveSessions.has(s.id) || (s.agentSessionId && effectiveConversations.has(s.agentSessionId))) {
      effectiveSessions.add(s.id);
      if (s.agentSessionId) effectiveConversations.add(s.agentSessionId);
      if (s.adoptTargetId) effectiveAdoptTargets.add(s.adoptTargetId);
    }
  }
  // Second pass: propagate group pins back to every sibling session sharing the
  // same `agentSessionId` or `adoptTargetId` regardless of iteration order.
  if (effectiveConversations.size > 0 || effectiveAdoptTargets.size > 0) {
    for (const s of sessions) {
      if (
        (s.agentSessionId && effectiveConversations.has(s.agentSessionId)) ||
        (s.adoptTargetId && effectiveAdoptTargets.has(s.adoptTargetId))
      ) {
        effectiveSessions.add(s.id);
      }
    }
  }

  return {
    sessions: effectiveSessions,
    conversations: effectiveConversations,
    adoptTargets: effectiveAdoptTargets,
  };
}

export function isSessionPinned(
  pins: EffectiveSessionPins,
  session: Pick<SessionInfo, 'id' | 'agentSessionId' | 'adoptTargetId'>,
): boolean {
  if (pins.sessions.has(session.id)) return true;
  if (session.agentSessionId && pins.conversations.has(session.agentSessionId)) return true;
  if (session.adoptTargetId && pins.adoptTargets.has(session.adoptTargetId)) return true;
  return false;
}

/**
 * Removes every pin row referring to a coding chat or shell — both its session
 * id, its conversation id, and any sibling sessions collapsed under the same
 * `agentSessionId` or `adoptTargetId`.
 */
export function clearChatPin(
  db: Db,
  opts: {
    sessionId?: string | null;
    conversationId?: string | null;
    allSessions?: readonly Pick<SessionInfo, 'id' | 'agentSessionId' | 'adoptTargetId'>[];
  },
): void {
  const sessionIds = new Set<string>();
  const convIds = new Set<string>();
  const adoptTargets = new Set<string>();

  if (opts.sessionId) sessionIds.add(opts.sessionId);
  if (opts.conversationId) convIds.add(opts.conversationId);

  const all = opts.allSessions ?? [];
  for (const s of all) {
    if (
      (opts.sessionId && s.id === opts.sessionId) ||
      (opts.conversationId && s.agentSessionId === opts.conversationId)
    ) {
      sessionIds.add(s.id);
      if (s.agentSessionId) convIds.add(s.agentSessionId);
      if (s.adoptTargetId) adoptTargets.add(s.adoptTargetId);
    }
  }
  if (convIds.size > 0 || adoptTargets.size > 0) {
    for (const s of all) {
      if (
        (s.agentSessionId && convIds.has(s.agentSessionId)) ||
        (s.adoptTargetId && adoptTargets.has(s.adoptTargetId))
      ) {
        sessionIds.add(s.id);
      }
    }
  }

  for (const sid of sessionIds) deletePinnedItem(db, 'session', sid);
  for (const cid of convIds) deletePinnedItem(db, 'conversation', cid);
}

export function projectHasPinnedItems(project: ProjectInfo): boolean {
  if (project.chats.some((c) => Boolean(c.pinned))) return true;
  if ((project.subagents ?? []).some((c) => Boolean(c.pinned))) return true;
  return project.worktrees.some((wt) => projectHasPinnedItems(wt));
}
