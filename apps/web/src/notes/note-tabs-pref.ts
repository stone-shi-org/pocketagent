/**
 * PA-248: Per-(hostId, vaultId) persistence of desktop note tabs in `localStorage`.
 *
 * Stores open tabs, pinned set, preview flag, active tab id, and each tab's
 * capped link-following trail so reloading the page restores the vault's tab
 * layout without sharing layout state across devices or vaults.
 */

import { partitionPinned } from '../agent/tab-list.js';
import {
  singleEntryNoteHistory,
  trimHistoryForPersistence,
  type NoteNavHistory,
} from './note-nav-history.js';
import {
  emptyNoteTabsState,
  evictOverflowNoteTabs,
  MAX_NOTE_TABS,
  type NoteTab,
  type NoteTabsState,
} from './note-tabs.js';
import type { StorageLike } from './unsaved-guard.js';

const KEY_PREFIX = 'pocketagent:note-tabs:v1:';

/** Maximum per-tab trail entries persisted to localStorage so storage stays bounded. */
export const MAX_PERSISTED_NOTE_TRAIL = 30;

export type NoteTabsStorageScope = 'main' | 'breakout';

export function noteTabsStorageKey(
  hostId: string,
  vaultId: string,
  scope: NoteTabsStorageScope = 'main',
): string {
  const scopePart = scope === 'breakout' ? 'breakout:' : '';
  return `${KEY_PREFIX}${scopePart}${encodeURIComponent(hostId)}:${encodeURIComponent(vaultId)}`;
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

interface StoredNoteTab {
  id: string;
  path: string;
  pinned?: true;
  preview?: true;
  history: {
    entries: string[];
    index: number;
  };
  lastUsedAt: number;
}

interface StoredNoteTabsPayload {
  tabs: StoredNoteTab[];
  activeTabId: string | null;
}

function parseStoredHistory(raw: unknown, fallbackPath: string): NoteNavHistory {
  if (!raw || typeof raw !== 'object') {
    return singleEntryNoteHistory(fallbackPath);
  }
  const obj = raw as { entries?: unknown; index?: unknown };
  if (!Array.isArray(obj.entries)) {
    return singleEntryNoteHistory(fallbackPath);
  }
  const entries = obj.entries.filter((e): e is string => typeof e === 'string' && e.length > 0);
  if (entries.length === 0) {
    return singleEntryNoteHistory(fallbackPath);
  }
  const rawIdx = typeof obj.index === 'number' && Number.isInteger(obj.index) ? obj.index : entries.length - 1;
  const clampedIdx = Math.max(0, Math.min(rawIdx, entries.length - 1));
  const trimmed = trimHistoryForPersistence({ entries, index: clampedIdx }, MAX_PERSISTED_NOTE_TRAIL);
  // Ensure the active entry matches the tab's path; if corrupted, fall back cleanly.
  if (trimmed.entries[trimmed.index] !== fallbackPath) {
    return singleEntryNoteHistory(fallbackPath);
  }
  return trimmed;
}

export function loadNoteTabsState(
  hostId: string,
  vaultId: string,
  storage: StorageLike | null = defaultLocalStorage(),
  scope: NoteTabsStorageScope = 'main',
): NoteTabsState {
  if (!storage || !hostId || !vaultId) return emptyNoteTabsState();
  try {
    const raw = storage.getItem(noteTabsStorageKey(hostId, vaultId, scope));
    if (!raw) return emptyNoteTabsState();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyNoteTabsState();
    const payload = parsed as { tabs?: unknown; activeTabId?: unknown };
    if (!Array.isArray(payload.tabs)) return emptyNoteTabsState();

    const seenIds = new Set<string>();
    let seenPreview = false;
    const valid: NoteTab[] = [];

    for (let i = 0; i < payload.tabs.length; i++) {
      const item = payload.tabs[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== 'string' || rec.id.length === 0 || seenIds.has(rec.id)) continue;
      if (typeof rec.path !== 'string' || rec.path.length === 0) continue;
      seenIds.add(rec.id);

      const pinned = rec.pinned === true;
      // Enforce invariant: pinned tabs are never preview, and at most one unpinned tab is preview.
      const preview = !pinned && rec.preview === true && !seenPreview;
      if (preview) seenPreview = true;

      const lastUsedAt =
        typeof rec.lastUsedAt === 'number' && Number.isFinite(rec.lastUsedAt) ? rec.lastUsedAt : i + 1;
      const history = parseStoredHistory(rec.history, rec.path);

      valid.push({
        id: rec.id,
        path: rec.path,
        history,
        lastUsedAt,
        ...(pinned ? { pinned: true as const } : {}),
        ...(preview ? { preview: true as const } : {}),
      });
    }

    const activeRaw = typeof payload.activeTabId === 'string' ? payload.activeTabId : null;
    const protectedIds = activeRaw ? new Set([activeRaw]) : new Set<string>();
    const partitioned = evictOverflowNoteTabs(partitionPinned(valid), {
      maxTabs: MAX_NOTE_TABS,
      protectedIds,
    });

    const activeTabId =
      activeRaw && partitioned.some((t) => t.id === activeRaw)
        ? activeRaw
        : (partitioned[0]?.id ?? null);

    return { tabs: partitioned, activeTabId };
  } catch {
    return emptyNoteTabsState();
  }
}

export function saveNoteTabsState(
  hostId: string,
  vaultId: string,
  state: NoteTabsState,
  storage: StorageLike | null = defaultLocalStorage(),
  scope: NoteTabsStorageScope = 'main',
): void {
  if (!storage || !hostId || !vaultId) return;
  try {
    const payload: StoredNoteTabsPayload = {
      tabs: state.tabs.map((tab) => {
        const trimmed = trimHistoryForPersistence(tab.history, MAX_PERSISTED_NOTE_TRAIL);
        return {
          id: tab.id,
          path: tab.path,
          ...(tab.pinned ? { pinned: true as const } : {}),
          ...(tab.preview && !tab.pinned ? { preview: true as const } : {}),
          history: {
            entries: [...trimmed.entries],
            index: trimmed.index,
          },
          lastUsedAt: tab.lastUsedAt,
        };
      }),
      activeTabId: state.activeTabId,
    };
    storage.setItem(noteTabsStorageKey(hostId, vaultId, scope), JSON.stringify(payload));
  } catch {
    /* private browsing or quota full — best effort only */
  }
}
