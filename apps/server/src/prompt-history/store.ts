import path from 'node:path';
import {
  PROMPT_HISTORY_MAX_ENTRIES,
  type PromptHistoryEntry,
  type PromptHistoryScopeSummary,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import { findWorktreeRoot, treeRootOf } from '../git/worktree-paths.js';
import { findMainRepoCwd } from '../projects/index.js';
import { WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';

export const PLANNER_HISTORY_SCOPE = 'planner';
export const CODE_HISTORY_SCOPE_PREFIX = 'code:';

export interface PromptHistoryRow {
  id: number;
  scope: string;
  text: string;
  created_at: number;
  last_used_at: number;
  use_count: number;
}

function rowToEntry(row: PromptHistoryRow): PromptHistoryEntry {
  return {
    id: row.id,
    text: row.text,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
  };
}

export class PromptHistoryScopeError extends Error {
  override readonly name = 'PromptHistoryScopeError';
  constructor(
    message: string,
    readonly status: 400 | 403 | 404,
    readonly code: 'bad_request' | 'forbidden' | 'not_found',
  ) {
    super(message);
  }
}

export interface PromptHistoryScopeTarget {
  scope?: string | undefined;
  sessionId?: string | undefined;
  chatId?: string | undefined;
  projectPath?: string | undefined;
}

export interface PromptHistoryScopeDeps {
  workspaces: WorkspaceRegistry;
  sessions: { find(id: string): { cwd: string } | null };
  plannerChats: { get(id: string): unknown | null };
}

/**
 * Resolves a coding project path against `WorkspaceRegistry`, rolls worktrees
 * up to the main checkout (preserving `normalizeWorkspacePath`'s rule via
 * server-side `treeRootOf` + `findWorktreeRoot` + `findMainRepoCwd`), and
 * returns the canonical `code:<projectRoot>` scope.
 */
export async function resolveCodeProjectScope(
  workspaces: WorkspaceRegistry,
  requestedPath: string,
): Promise<string> {
  let real: string;
  try {
    real = await workspaces.resolveWorkspacePath(requestedPath);
  } catch (err) {
    if (err instanceof WorkspaceError) {
      const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
      const code = err.code === 'forbidden' ? 'forbidden' : err.code === 'not_found' ? 'not_found' : 'bad_request';
      throw new PromptHistoryScopeError(err.message, status, code);
    }
    throw err;
  }

  // Normalize to working tree root first (rolls subdirectories of a worktree up
  // to the worktree root), then roll linked worktrees up to the main checkout so
  // all worktrees of a project share one history scope.
  const treeRoot = treeRootOf(real);
  const wtRoot = findWorktreeRoot(treeRoot);
  const candidateMain =
    wtRoot !== null ? path.dirname(path.dirname(wtRoot)) : await findMainRepoCwd(treeRoot);

  let projectRoot = treeRoot;
  if (candidateMain !== null) {
    try {
      // Only roll up when the main checkout itself is inside a configured
      // workspace root — never allow a linked worktree to escape containment.
      projectRoot = await workspaces.resolveWorkspacePath(candidateMain);
    } catch {
      projectRoot = treeRoot;
    }
  }

  return `${CODE_HISTORY_SCOPE_PREFIX}${projectRoot}`;
}

/**
 * Derives and validates a prompt history scope server-side from a session id,
 * planner chat id, project path, or typed scope string (`planner` or
 * `code:<projectPath>`). Never accepts an unvalidated free-form key.
 */
export async function resolvePromptHistoryScope(
  deps: PromptHistoryScopeDeps,
  target: PromptHistoryScopeTarget,
): Promise<string> {
  if (target.chatId !== undefined) {
    const chat = deps.plannerChats.get(target.chatId);
    if (!chat) {
      throw new PromptHistoryScopeError('No such Pocket Agent chat.', 404, 'not_found');
    }
    return PLANNER_HISTORY_SCOPE;
  }

  if (target.sessionId !== undefined) {
    const session = deps.sessions.find(target.sessionId);
    if (!session) {
      throw new PromptHistoryScopeError('No such session.', 404, 'not_found');
    }
    return resolveCodeProjectScope(deps.workspaces, session.cwd);
  }

  if (target.projectPath !== undefined) {
    return resolveCodeProjectScope(deps.workspaces, target.projectPath);
  }

  if (target.scope !== undefined) {
    const trimmed = target.scope.trim();
    if (trimmed === PLANNER_HISTORY_SCOPE) {
      return PLANNER_HISTORY_SCOPE;
    }
    if (trimmed.startsWith(CODE_HISTORY_SCOPE_PREFIX)) {
      const rawPath = trimmed.slice(CODE_HISTORY_SCOPE_PREFIX.length);
      if (!rawPath.trim()) {
        throw new PromptHistoryScopeError('Project path is required for code scope.', 400, 'bad_request');
      }
      return resolveCodeProjectScope(deps.workspaces, rawPath);
    }
    throw new PromptHistoryScopeError(
      'Invalid prompt history scope. Expected "planner" or "code:<projectPath>".',
      400,
      'bad_request',
    );
  }

  throw new PromptHistoryScopeError(
    'One of scope, sessionId, chatId, or projectPath is required.',
    400,
    'bad_request',
  );
}

/**
 * SQLite-backed store for PA-242 server-side human prompt history.
 *
 * Prompt text is stored in SQLite for cross-device recall and local browser
 * ghost-text completion, and is never written to server logs.
 */
export class PromptHistoryStore {
  constructor(
    private readonly db: Db,
    private readonly maxEntries = PROMPT_HISTORY_MAX_ENTRIES,
  ) {}

  /** Entries for `scope`, newest first (`last_used_at DESC, id DESC`). */
  list(scope: string): PromptHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, scope, text, created_at, last_used_at, use_count
           FROM prompt_history
          WHERE scope = ?
          ORDER BY last_used_at DESC, id DESC`,
      )
      .all(scope) as PromptHistoryRow[];
    return rows.map(rowToEntry);
  }

  /** Summary counts per scope (never exposes prompt text). */
  listScopes(): { totalCount: number; scopes: PromptHistoryScopeSummary[] } {
    const rows = this.db
      .prepare(
        `SELECT scope, COUNT(*) AS count, MAX(last_used_at) AS last_used_at
           FROM prompt_history
          GROUP BY scope
          ORDER BY last_used_at DESC, scope ASC`,
      )
      .all() as { scope: string; count: number; last_used_at: number }[];
    let totalCount = 0;
    const scopes: PromptHistoryScopeSummary[] = rows.map((row) => {
      totalCount += row.count;
      return {
        scope: row.scope,
        count: row.count,
        lastUsedAt: row.last_used_at,
      };
    });
    return { totalCount, scopes };
  }

  /**
   * Record one human-submitted prompt. Re-sending an existing prompt bumps
   * `last_used_at` and increments `use_count` rather than adding a duplicate.
   * Evicts lowest-recency entries when the scope exceeds `maxEntries`.
   */
  record(scope: string, rawText: string, now = Date.now()): PromptHistoryEntry | null {
    const text = rawText.trim();
    if (!text) return null;

    const tx = this.db.transaction((): PromptHistoryEntry => {
      const maxRow = this.db
        .prepare('SELECT MAX(last_used_at) AS max_ts FROM prompt_history WHERE scope = ?')
        .get(scope) as { max_ts: number | null } | undefined;
      // Ensure strictly monotonic recency per scope even when two sends arrive
      // within the same millisecond (e.g. burst sends or deterministic tests).
      const ts = Math.max(now, (maxRow?.max_ts ?? 0) + 1);

      this.db
        .prepare(
          `INSERT INTO prompt_history (scope, text, created_at, last_used_at, use_count)
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(scope, text) DO UPDATE SET
             last_used_at = excluded.last_used_at,
             use_count = prompt_history.use_count + 1`,
        )
        .run(scope, text, ts, ts);

      this.evictOverflow(scope);

      const row = this.db
        .prepare(
          `SELECT id, scope, text, created_at, last_used_at, use_count
             FROM prompt_history
            WHERE scope = ? AND text = ?`,
        )
        .get(scope, text) as PromptHistoryRow;
      return rowToEntry(row);
    });

    return tx();
  }

  /**
   * One-time localStorage migration: imports entries in oldest-first order
   * without duplicating or overwriting recency of prompts already recorded on
   * the server from another device.
   */
  migrateEntries(scope: string, rawEntries: readonly string[], now = Date.now()): number {
    // Deduplicate incoming list keeping the last (newest) occurrence of each prompt.
    const seen = new Set<string>();
    const dedupedReversed: string[] = [];
    for (let i = rawEntries.length - 1; i >= 0; i -= 1) {
      const trimmed = rawEntries[i]?.trim() ?? '';
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      dedupedReversed.push(trimmed);
    }
    const ordered = dedupedReversed.reverse();
    if (ordered.length === 0) return 0;

    const tx = this.db.transaction((): number => {
      const existingMin = this.db
        .prepare('SELECT MIN(last_used_at) AS min_ts FROM prompt_history WHERE scope = ?')
        .get(scope) as { min_ts: number | null } | undefined;

      // Place migrated legacy entries before any already-synced server rows
      // (while preserving their relative oldest-first ordering) so a second
      // device's legacy migration never pushes fresher cross-device prompts down.
      const baseTs =
        existingMin?.min_ts !== null && existingMin?.min_ts !== undefined
          ? existingMin.min_ts - ordered.length
          : now - ordered.length + 1;

      const insert = this.db.prepare(
        `INSERT INTO prompt_history (scope, text, created_at, last_used_at, use_count)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT(scope, text) DO NOTHING`,
      );

      let inserted = 0;
      for (let i = 0; i < ordered.length; i += 1) {
        const ts = baseTs + i;
        const result = insert.run(scope, ordered[i], ts, ts);
        inserted += result.changes;
      }

      this.evictOverflow(scope);
      return inserted;
    });

    return tx();
  }

  deleteById(id: number): boolean {
    const result = this.db.prepare('DELETE FROM prompt_history WHERE id = ?').run(id);
    return result.changes > 0;
  }

  clearScope(scope: string): number {
    const result = this.db.prepare('DELETE FROM prompt_history WHERE scope = ?').run(scope);
    return result.changes;
  }

  clearAll(): number {
    const result = this.db.prepare('DELETE FROM prompt_history').run();
    return result.changes;
  }

  private evictOverflow(scope: string): void {
    this.db
      .prepare(
        `DELETE FROM prompt_history
          WHERE scope = ?
            AND id NOT IN (
              SELECT id FROM prompt_history
               WHERE scope = ?
               ORDER BY last_used_at DESC, id DESC
               LIMIT ?
            )`,
      )
      .run(scope, scope, this.maxEntries);
  }
}
