/**
 * Prompt history storage and server sync for chat inputs (PA-119 -> PA-242).
 *
 * Scopes:
 * - Planner agent: `'planner'` (shared across all Pocket Agent chats).
 * - Code agent: `'code:<projectRoot>'` (worktrees rolled up to the main checkout,
 *   validated server-side against `WorkspaceRegistry`).
 *
 * PA-242 moves storage to SQLite on the server (`GET/POST/DELETE /api/prompt-history`)
 * so history syncs across devices and feeds zero-latency local ghost-text completion.
 * On first load per (host, scope), any pre-existing PA-119 localStorage history is
 * uploaded once (oldest first, preserving order), the scope is marked migrated, and
 * localStorage is no longer read or written for that scope. An in-memory cache serves
 * as fallback when the server is unreachable.
 *
 * Only human-entered prompts submitted through `PromptBox` are recorded here;
 * automated triggers, cron jobs, webhooks, MCP, Telegram, and Page Watch never write here.
 */

import { PROMPT_HISTORY_MAX_ENTRIES, type PromptHistoryEntry } from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { DEFAULT_HOST_ID } from '../api/host.js';

const PLANNER_HISTORY_KEY = 'pocketagent:prompt-history:planner';
const CODE_HISTORY_KEY_PREFIX = 'pocketagent:prompt-history:code:';
const MIGRATED_KEY_PREFIX = 'pocketagent:prompt-history:migrated:';

export const MAX_PROMPT_HISTORY_ENTRIES = PROMPT_HISTORY_MAX_ENTRIES;

export interface PromptHistoryItem {
  /** Server row id, or `null` for optimistic/offline-only entries not yet confirmed. */
  id: number | null;
  text: string;
  createdAt?: number;
  lastUsedAt?: number;
  useCount?: number;
}

export interface ServerPromptHistoryTarget {
  scope?: string;
  sessionId?: string;
  chatId?: string;
  projectPath?: string;
}

// In-memory cache keyed by `${hostId}::${historyKey}`, stored **newest-first**
// (matching `GET /api/prompt-history`).
const cacheByScope = new Map<string, PromptHistoryItem[]>();
const inFlightLoads = new Map<string, Promise<PromptHistoryItem[]>>();

type ClearListener = (hostId: string, scope: string) => void;
const clearListeners = new Set<ClearListener>();

/**
 * Normalizes a workspace or session directory to its base project workspace directory.
 * If the directory is inside `.worktrees/` (e.g. `/path/to/repo/.worktrees/feature-x`),
 * it rolls up to the main repo checkout `/path/to/repo` so all worktrees of a project
 * share the same command history.
 */
export function normalizeWorkspacePath(dir: string): string {
  const trimmed = dir.trim().replace(/[/\\]+$/, '');
  const marker = '/.worktrees/';
  const idx = trimmed.indexOf(marker);
  if (idx !== -1) {
    return trimmed.slice(0, idx);
  }
  const winMarker = '\\.worktrees\\';
  const winIdx = trimmed.indexOf(winMarker);
  if (winIdx !== -1) {
    return trimmed.slice(0, winIdx);
  }
  return trimmed;
}

/** Global history key for the planner agent. */
export function plannerPromptHistoryKey(): string {
  return PLANNER_HISTORY_KEY;
}

/** Workspace-scoped history key for code agents. */
export function codePromptHistoryKey(workspaceOrCwd?: string | null): string {
  if (!workspaceOrCwd || !workspaceOrCwd.trim()) {
    return `${CODE_HISTORY_KEY_PREFIX}default`;
  }
  return `${CODE_HISTORY_KEY_PREFIX}${normalizeWorkspacePath(workspaceOrCwd)}`;
}

/**
 * Converts a legacy `historyKey` into the server scope string (`'planner'` or
 * `'code:<projectRoot>'`), or `null` when the key has no server-side scope
 * (e.g. `code:default` or synthetic unit-test keys).
 */
export function serverScopeFromHistoryKey(historyKey: string): string | null {
  if (historyKey === PLANNER_HISTORY_KEY) return 'planner';
  if (historyKey.startsWith(CODE_HISTORY_KEY_PREFIX)) {
    const projectPath = historyKey.slice(CODE_HISTORY_KEY_PREFIX.length);
    if (!projectPath || projectPath === 'default') return null;
    // Only real absolute paths (POSIX or Windows drive) map to a server workspace scope.
    if (!projectPath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(projectPath)) {
      return null;
    }
    return `code:${projectPath}`;
  }
  return null;
}

function migrationFlagKey(hostId: string, historyKey: string): string {
  return `${MIGRATED_KEY_PREFIX}${hostId || DEFAULT_HOST_ID}:${historyKey}`;
}

function cacheKeyFor(hostId: string, historyKey: string): string {
  return `${hostId || DEFAULT_HOST_ID}::${historyKey}`;
}

export function isHistoryScopeMigrated(hostId: string, historyKey: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(migrationFlagKey(hostId, historyKey)) === '1';
  } catch {
    return false;
  }
}

function markHistoryScopeMigrated(hostId: string, historyKey: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(migrationFlagKey(hostId, historyKey), '1');
    }
  } catch {
    /* private browsing / quota exceeded */
  }
}

/** Reads pre-PA-242 localStorage history (oldest first), if present. */
function readLegacyLocalStorage(historyKey: string): string[] {
  if (!historyKey) return [];
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(historyKey) : null;
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        );
      }
    }
  } catch {
    /* localStorage disabled or invalid JSON */
  }
  return [];
}

function entryToItem(entry: PromptHistoryEntry): PromptHistoryItem {
  return {
    id: entry.id,
    text: entry.text,
    createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt,
    useCount: entry.useCount,
  };
}

/**
 * Returns cached newest-first items for `(hostId, historyKey)`.
 * Before the server has responded (or when unmigrated), falls back to the
 * in-memory cache (or legacy localStorage if not yet migrated).
 */
export function getCachedPromptHistoryItems(
  hostId: string,
  historyKey: string,
): PromptHistoryItem[] {
  if (!historyKey) return [];
  const cKey = cacheKeyFor(hostId, historyKey);
  const cached = cacheByScope.get(cKey);
  if (cached !== undefined) return cached.slice();
  if (!isHistoryScopeMigrated(hostId, historyKey)) {
    const legacyOldestFirst = readLegacyLocalStorage(historyKey);
    if (legacyOldestFirst.length > 0) {
      const newestFirst = [...legacyOldestFirst].reverse().map((text) => ({ id: null, text }));
      return newestFirst;
    }
  }
  return [];
}

/**
 * Loads prompt history from the server (newest first). On first load for a
 * `(hostId, historyKey)`, uploads any pre-existing localStorage history once
 * (oldest first, preserving order), marks the scope migrated, and stops
 * reading/writing localStorage for that scope thereafter.
 *
 * Falls back to the in-memory cache if the server is unreachable.
 */
export async function syncPromptHistoryScope(
  api: Pick<ApiClient, 'getPromptHistory' | 'recordPromptHistory'>,
  hostId: string,
  historyKey: string,
  targetOverride?: ServerPromptHistoryTarget,
): Promise<PromptHistoryItem[]> {
  if (!historyKey) return [];
  const serverScope = targetOverride ? undefined : serverScopeFromHistoryKey(historyKey);
  const target: ServerPromptHistoryTarget | null = targetOverride
    ? targetOverride
    : serverScope
      ? { scope: serverScope }
      : null;

  const cKey = cacheKeyFor(hostId, historyKey);
  if (!target) {
    return getCachedPromptHistoryItems(hostId, historyKey);
  }

  const existingLoad = inFlightLoads.get(cKey);
  if (existingLoad) return existingLoad;

  const promise = (async (): Promise<PromptHistoryItem[]> => {
    try {
      const migrated = isHistoryScopeMigrated(hostId, historyKey);
      if (!migrated) {
        const legacyOldestFirst = readLegacyLocalStorage(historyKey);
        if (legacyOldestFirst.length > 0) {
          await api.recordPromptHistory({
            ...target,
            entries: legacyOldestFirst,
            migrate: true,
          });
        }
        const res = await api.getPromptHistory(target);
        markHistoryScopeMigrated(hostId, historyKey);
        const items = res.entries.map(entryToItem);
        cacheByScope.set(cKey, items);
        return items.slice();
      }

      const res = await api.getPromptHistory(target);
      const items = res.entries.map(entryToItem);
      cacheByScope.set(cKey, items);
      return items.slice();
    } catch {
      // Server unreachable: keep operating from in-memory fallback (seeded once
      // from unmigrated legacy localStorage if memory is empty), and do NOT mark
      // migrated so upload retries when connectivity returns.
      const fallback = getCachedPromptHistoryItems(hostId, historyKey);
      if (!cacheByScope.has(cKey)) {
        cacheByScope.set(cKey, fallback);
      }
      return fallback;
    } finally {
      inFlightLoads.delete(cKey);
    }
  })();

  inFlightLoads.set(cKey, promise);
  return promise;
}

/**
 * Optimistically inserts/bumps a human-submitted prompt in the local newest-first
 * cache (so typing and Up recall see it immediately with zero network wait) and
 * fires a best-effort `POST /api/prompt-history` to persist it on the server.
 * Never writes to localStorage.
 */
export function recordPromptHistoryEntry(
  api: Pick<ApiClient, 'recordPromptHistory'>,
  hostId: string,
  historyKey: string,
  prompt: string,
  options: {
    targetOverride?: ServerPromptHistoryTarget;
    onSynced?: (items: PromptHistoryItem[]) => void;
  } = {},
): PromptHistoryItem[] {
  const trimmed = prompt.trim();
  if (!historyKey || !trimmed) {
    return getCachedPromptHistoryItems(hostId, historyKey);
  }

  const cKey = cacheKeyFor(hostId, historyKey);
  const current = cacheByScope.get(cKey) ?? getCachedPromptHistoryItems(hostId, historyKey);
  const existing = current.find((item) => item.text === trimmed);
  const optimistic: PromptHistoryItem = existing
    ? {
        ...existing,
        lastUsedAt: Date.now(),
        useCount: (existing.useCount ?? 1) + 1,
      }
    : {
        id: null,
        text: trimmed,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        useCount: 1,
      };
  const next = [optimistic, ...current.filter((item) => item.text !== trimmed)].slice(
    0,
    MAX_PROMPT_HISTORY_ENTRIES,
  );
  cacheByScope.set(cKey, next);

  const serverScope = options.targetOverride ? undefined : serverScopeFromHistoryKey(historyKey);
  const target: ServerPromptHistoryTarget | null = options.targetOverride
    ? options.targetOverride
    : serverScope
      ? { scope: serverScope }
      : null;

  if (target) {
    // Fire-and-forget: a failure never blocks sending or throws to callers.
    void api
      .recordPromptHistory({ ...target, text: trimmed })
      .then((res) => {
        if (!res.entry) return;
        const confirmed = entryToItem(res.entry);
        const latest = cacheByScope.get(cKey) ?? [];
        const updated = latest.map((item) =>
          item.text === confirmed.text ? confirmed : item,
        );
        cacheByScope.set(cKey, updated);
        options.onSynced?.(updated.slice());
      })
      .catch(() => {
        /* best effort — in-memory entry stays available */
      });
  }

  return next.slice();
}

/**
 * Removes a single prompt history entry from the local cache and, when it has
 * a server id, calls `DELETE /api/prompt-history/:id` (best-effort).
 */
export function removePromptHistoryEntry(
  api: Pick<ApiClient, 'deletePromptHistoryEntry'>,
  hostId: string,
  historyKey: string,
  item: PromptHistoryItem,
): PromptHistoryItem[] {
  if (!historyKey) return [];
  const cKey = cacheKeyFor(hostId, historyKey);
  const current = cacheByScope.get(cKey) ?? getCachedPromptHistoryItems(hostId, historyKey);
  const next = current.filter((entry) =>
    item.id !== null && entry.id !== null ? entry.id !== item.id : entry.text !== item.text,
  );
  cacheByScope.set(cKey, next);

  if (item.id !== null) {
    void api.deletePromptHistoryEntry(item.id).catch(() => {
      /* best effort */
    });
  }
  return next.slice();
}

/** Subscribe to Settings-initiated history clears so mounted `PromptBox`es update immediately. */
export function subscribePromptHistoryCleared(listener: ClearListener): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

/** Clears cached entries for a host+scope (or `'all'`) and notifies mounted listeners. */
export function notifyPromptHistoryCleared(hostId: string, scope: string): void {
  const effectiveHostId = hostId || DEFAULT_HOST_ID;
  const hostPrefix = `${effectiveHostId}::`;
  for (const cKey of Array.from(cacheByScope.keys())) {
    if (!cKey.startsWith(hostPrefix)) continue;
    if (scope === 'all') {
      cacheByScope.set(cKey, []);
      continue;
    }
    const historyKey = cKey.slice(hostPrefix.length);
    if (serverScopeFromHistoryKey(historyKey) === scope) {
      cacheByScope.set(cKey, []);
    }
  }
  for (const listener of clearListeners) {
    listener(effectiveHostId, scope);
  }
}

/** Clears the in-memory cache (for unit tests). */
export function resetPromptHistoryCache(): void {
  cacheByScope.clear();
  inFlightLoads.clear();
}

// ---------------------------------------------------------------------------
// Legacy PA-119 helpers retained for compatibility with existing unit tests
// and offline/in-memory callers. `PromptBox` now uses the server-backed
// functions above and never writes to localStorage after migration.
// ---------------------------------------------------------------------------

/**
 * Retrieve saved prompt history for a given scope key, oldest first.
 */
export function getPromptHistory(key: string): string[] {
  if (!key) return [];
  const cached = cacheByScope.get(cacheKeyFor(DEFAULT_HOST_ID, key));
  if (cached !== undefined) {
    return [...cached].reverse().map((item) => item.text);
  }
  if (!isHistoryScopeMigrated(DEFAULT_HOST_ID, key)) {
    const legacy = readLegacyLocalStorage(key);
    if (legacy.length > 0) return legacy;
  }
  return [];
}

/**
 * Appends a human-entered prompt to the in-memory cache for a given scope key.
 * Returns the updated history array (oldest first).
 */
export function appendPromptHistory(key: string, prompt: string): string[] {
  if (!key) return [];
  const trimmed = prompt.trim();
  if (!trimmed) return getPromptHistory(key);

  const existing = getPromptHistory(key);
  const next = [...existing.filter((item) => item !== trimmed), trimmed];
  const clamped =
    next.length > MAX_PROMPT_HISTORY_ENTRIES ? next.slice(-MAX_PROMPT_HISTORY_ENTRIES) : next;

  cacheByScope.set(
    cacheKeyFor(DEFAULT_HOST_ID, key),
    [...clamped].reverse().map((text) => ({ id: null, text })),
  );
  return clamped;
}

/**
 * Clears prompt history for a given scope key in memory (and legacy localStorage for unit tests).
 */
export function clearPromptHistory(key: string): void {
  cacheByScope.delete(cacheKeyFor(DEFAULT_HOST_ID, key));
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
      localStorage.removeItem(migrationFlagKey(DEFAULT_HOST_ID, key));
    }
  } catch {
    /* best effort */
  }
}
