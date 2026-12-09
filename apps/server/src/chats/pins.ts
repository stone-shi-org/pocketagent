import fs from 'node:fs';
import path from 'node:path';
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

export const STARRED_NOTES_DDL = `
CREATE TABLE IF NOT EXISTS starred_notes (
  vault_id   TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  starred_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, rel_path)
);
`;

export function normalizeNoteMarkPath(relPath: string): string {
  return relPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** Composite `pinned_items.id` for `kind = 'note'`: `<vaultId>:<relPath>`. */
export function makeNotePinId(vaultId: string, relPath: string): string {
  return `${vaultId}:${normalizeNoteMarkPath(relPath)}`;
}

export function parseNotePinId(id: string): { vaultId: string; relPath: string } | null {
  const sep = id.indexOf(':');
  if (sep <= 0 || sep === id.length - 1) return null;
  const vaultId = id.slice(0, sep);
  const relPath = normalizeNoteMarkPath(id.slice(sep + 1));
  if (!vaultId || !relPath) return null;
  return { vaultId, relPath };
}

export function setNotePinned(
  db: Db,
  vaultId: string,
  relPath: string,
  pinned: boolean,
  at = Date.now(),
): void {
  const norm = normalizeNoteMarkPath(relPath);
  if (!vaultId || !norm) return;
  setPinnedItem(db, 'note', makeNotePinId(vaultId, norm), pinned, at);
}

export function readPinnedNotesInVault(db: Db, vaultId: string): Set<string> {
  const prefix = `${vaultId}:`;
  const rows = db
    .prepare("SELECT id FROM pinned_items WHERE kind = 'note' AND substr(id, 1, ?) = ?")
    .all(prefix.length, prefix) as { id: string }[];
  const out = new Set<string>();
  for (const row of rows) {
    const relPath = row.id.slice(prefix.length);
    if (relPath) out.add(relPath);
  }
  return out;
}

export function hasPinnedNotesInVault(db: Db, vaultId: string, vaultRoot?: string): boolean {
  if (!vaultRoot) {
    const prefix = `${vaultId}:`;
    const row = db
      .prepare("SELECT 1 AS found FROM pinned_items WHERE kind = 'note' AND substr(id, 1, ?) = ? LIMIT 1")
      .get(prefix.length, prefix) as { found: number } | undefined;
    return row !== undefined;
  }
  const pinned = readPinnedNotesInVault(db, vaultId);
  for (const rel of pinned) {
    if (fs.existsSync(path.join(vaultRoot, rel))) return true;
  }
  return false;
}

export function hasPinnedNoteUnderPath(
  db: Db,
  vaultId: string,
  relPath: string,
  vaultRoot?: string,
): boolean {
  const norm = normalizeNoteMarkPath(relPath);
  if (!norm) return hasPinnedNotesInVault(db, vaultId, vaultRoot);
  if (!vaultRoot) {
    const exactId = makeNotePinId(vaultId, norm);
    const childPrefix = `${exactId}/`;
    const row = db
      .prepare(
        "SELECT 1 AS found FROM pinned_items WHERE kind = 'note' AND (id = ? OR substr(id, 1, ?) = ?) LIMIT 1",
      )
      .get(exactId, childPrefix.length, childPrefix) as { found: number } | undefined;
    return row !== undefined;
  }
  const childPrefix = `${norm}/`;
  const pinned = readPinnedNotesInVault(db, vaultId);
  for (const rel of pinned) {
    if ((rel === norm || rel.startsWith(childPrefix)) && fs.existsSync(path.join(vaultRoot, rel))) {
      return true;
    }
  }
  return false;
}

export function renamePinnedNotes(db: Db, vaultId: string, fromPath: string, toPath: string): void {
  const normFrom = normalizeNoteMarkPath(fromPath);
  const normTo = normalizeNoteMarkPath(toPath);
  if (!vaultId || !normFrom || !normTo || normFrom === normTo) return;
  const oldPrefix = makeNotePinId(vaultId, normFrom);
  const oldChildPrefix = `${oldPrefix}/`;
  const rows = db
    .prepare(
      "SELECT id, pinned_at FROM pinned_items WHERE kind = 'note' AND (id = ? OR substr(id, 1, ?) = ?)",
    )
    .all(oldPrefix, oldChildPrefix.length, oldChildPrefix) as Array<{ id: string; pinned_at: number }>;
  if (rows.length === 0) return;

  const del = db.prepare("DELETE FROM pinned_items WHERE kind = 'note' AND id = ?");
  const upsert = db.prepare(
    `INSERT INTO pinned_items (kind, id, pinned_at) VALUES ('note', ?, ?)
       ON CONFLICT(kind, id) DO UPDATE SET pinned_at = excluded.pinned_at`,
  );
  const tx = db.transaction(() => {
    for (const row of rows) {
      const nextRel =
        row.id === oldPrefix ? normTo : `${normTo}/${row.id.slice(oldChildPrefix.length)}`;
      del.run(row.id);
      upsert.run(makeNotePinId(vaultId, nextRel), row.pinned_at);
    }
  });
  tx();
}

export function deletePinnedNotesUnderPath(db: Db, vaultId: string, relPath: string): void {
  const norm = normalizeNoteMarkPath(relPath);
  if (!vaultId || !norm) return;
  const exactId = makeNotePinId(vaultId, norm);
  const childPrefix = `${exactId}/`;
  db.prepare(
    "DELETE FROM pinned_items WHERE kind = 'note' AND (id = ? OR substr(id, 1, ?) = ?)",
  ).run(exactId, childPrefix.length, childPrefix);
}

export function deleteAllPinnedNotesInVault(db: Db, vaultId: string): void {
  if (!vaultId) return;
  const prefix = `${vaultId}:`;
  db.prepare("DELETE FROM pinned_items WHERE kind = 'note' AND substr(id, 1, ?) = ?").run(
    prefix.length,
    prefix,
  );
}

export function setNoteStarred(
  db: Db,
  vaultId: string,
  relPath: string,
  starred: boolean,
  at = Date.now(),
): void {
  const norm = normalizeNoteMarkPath(relPath);
  if (!vaultId || !norm) return;
  if (starred) {
    db.prepare(
      `INSERT INTO starred_notes (vault_id, rel_path, starred_at) VALUES (?, ?, ?)
         ON CONFLICT(vault_id, rel_path) DO UPDATE SET starred_at = excluded.starred_at`,
    ).run(vaultId, norm, at);
  } else {
    db.prepare('DELETE FROM starred_notes WHERE vault_id = ? AND rel_path = ?').run(vaultId, norm);
  }
}

export function readStarredNotesInVault(db: Db, vaultId: string): Set<string> {
  const rows = db
    .prepare('SELECT rel_path FROM starred_notes WHERE vault_id = ?')
    .all(vaultId) as { rel_path: string }[];
  return new Set(rows.map((r) => r.rel_path));
}

export function renameStarredNotes(db: Db, vaultId: string, fromPath: string, toPath: string): void {
  const normFrom = normalizeNoteMarkPath(fromPath);
  const normTo = normalizeNoteMarkPath(toPath);
  if (!vaultId || !normFrom || !normTo || normFrom === normTo) return;
  const childPrefix = `${normFrom}/`;
  const rows = db
    .prepare(
      'SELECT rel_path, starred_at FROM starred_notes WHERE vault_id = ? AND (rel_path = ? OR substr(rel_path, 1, ?) = ?)',
    )
    .all(vaultId, normFrom, childPrefix.length, childPrefix) as Array<{
    rel_path: string;
    starred_at: number;
  }>;
  if (rows.length === 0) return;

  const del = db.prepare('DELETE FROM starred_notes WHERE vault_id = ? AND rel_path = ?');
  const upsert = db.prepare(
    `INSERT INTO starred_notes (vault_id, rel_path, starred_at) VALUES (?, ?, ?)
       ON CONFLICT(vault_id, rel_path) DO UPDATE SET starred_at = excluded.starred_at`,
  );
  const tx = db.transaction(() => {
    for (const row of rows) {
      const nextRel =
        row.rel_path === normFrom ? normTo : `${normTo}/${row.rel_path.slice(childPrefix.length)}`;
      del.run(vaultId, row.rel_path);
      upsert.run(vaultId, nextRel, row.starred_at);
    }
  });
  tx();
}

export function deleteStarredNotesUnderPath(db: Db, vaultId: string, relPath: string): void {
  const norm = normalizeNoteMarkPath(relPath);
  if (!vaultId || !norm) return;
  const childPrefix = `${norm}/`;
  db.prepare(
    'DELETE FROM starred_notes WHERE vault_id = ? AND (rel_path = ? OR substr(rel_path, 1, ?) = ?)',
  ).run(vaultId, norm, childPrefix.length, childPrefix);
}

export function deleteAllStarredNotesInVault(db: Db, vaultId: string): void {
  if (!vaultId) return;
  db.prepare('DELETE FROM starred_notes WHERE vault_id = ?').run(vaultId);
}
