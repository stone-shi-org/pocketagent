/**
 * PA-248: Per-vault desktop note tab strip state & pure reducer.
 *
 * Delegates every strip-level invariant (pin partitioning, VS Code-style
 * single-slot preview replacement, permanent promotion, close, reorder,
 * Close All / Close Others / Close to Right, and neighbor fallback) directly
 * to `genericTabListReducer` and the shared helpers in `agent/tab-list.ts`
 * so the outer workspace strip and inner note strip share one implementation.
 */

import {
  fallbackAfterClose,
  genericTabListReducer,
  partitionPinned,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  tabsToCloseOnCloseToRight,
  type BaseTabItem,
} from '../agent/tab-list.js';
import {
  jumpNoteHistory,
  pushNoteHistory,
  removeHistoryPaths,
  rewriteHistoryPaths,
  singleEntryNoteHistory,
  stepNoteHistory,
  type NoteNavHistory,
} from './note-nav-history.js';

export const MAX_NOTE_TABS = 20;

export interface NoteTab extends BaseTabItem {
  /** Vault-relative path (or virtual view path such as `calendar`). */
  path: string;
  /** Per-tab link-following trail (Back/Forward + status bar breadcrumbs). */
  history: NoteNavHistory;
  /** Monotonic timestamp used to evict the least-recently-used clean unpinned tab at cap. */
  lastUsedAt: number;
}

export interface NoteTabsState {
  tabs: NoteTab[];
  activeTabId: string | null;
}

export type NoteTabsAction =
  | {
      type: 'openPreview';
      path: string;
      /** Only applies when focusing an already-open tab; defaults to `false` so
          focusing preserves its Back/Forward trail. New/replaced tabs always
          start with a fresh single-entry trail `[path]`. */
      resetTrail?: boolean;
      dirtyTabId?: string | null;
      now?: number;
      maxTabs?: number;
      newTabId?: string;
    }
  | {
      type: 'openPermanent';
      path: string;
      /** Only applies when focusing an already-open tab; defaults to `false` so
          focusing preserves its Back/Forward trail. New tabs always start with
          a fresh single-entry trail `[path]`. */
      resetTrail?: boolean;
      /** Open a fresh tab even if `path` is already open elsewhere (e.g. explicit new-tab request). */
      forceNew?: boolean;
      dirtyTabId?: string | null;
      now?: number;
      maxTabs?: number;
      newTabId?: string;
    }
  | { type: 'promotePreview'; id: string }
  | {
      type: 'navigateLink';
      path: string;
      dirtyTabId?: string | null;
      now?: number;
      maxTabs?: number;
      newTabId?: string;
    }
  | { type: 'stepHistory'; delta: -1 | 1; now?: number }
  | { type: 'jumpHistory'; targetIndex: number; now?: number }
  | { type: 'select'; id: string; now?: number }
  | { type: 'setPinned'; id: string; pinned: boolean }
  /** Pin/unpin every tab showing `path` (a note's own pin). Pinning a note
      with no open tab adds a pinned tab without moving focus. */
  | { type: 'pinPath'; path: string; pinned: boolean; now?: number; newTabId?: string }
  /** Reconcile tab pins with the notes' own pins (path → pinned). Paths not
      in the map (virtual views, notes past the tree cap) are left alone. */
  | { type: 'syncNotePins'; pins: ReadonlyMap<string, boolean> }
  | { type: 'reorder'; orderedIds: string[] }
  | { type: 'close'; id: string; now?: number }
  | { type: 'closeMany'; ids: readonly string[]; preferredActiveId?: string | null; now?: number }
  | {
      type: 'renamePath';
      fromPath: string;
      toPath: string;
      isDir: boolean;
      skipTabId?: string | null;
    }
  | {
      type: 'deletePath';
      path: string;
      isDir: boolean;
      keepTabId?: string | null;
      now?: number;
    }
  | {
      type: 'syncUrl';
      path: string | null;
      dirtyTabId?: string | null;
      now?: number;
      maxTabs?: number;
      newTabId?: string;
    }
  | { type: 'replaceState'; state: NoteTabsState };

let tabIdSeq = 0;

export function createNoteTabId(existingIds?: ReadonlySet<string>): string {
  for (;;) {
    tabIdSeq += 1;
    const candidate = `nt:${Date.now().toString(36)}:${tabIdSeq.toString(36)}`;
    if (!existingIds || !existingIds.has(candidate)) return candidate;
  }
}

export function emptyNoteTabsState(): NoteTabsState {
  return { tabs: [], activeTabId: null };
}

export function getActiveNoteTab(state: NoteTabsState): NoteTab | null {
  if (!state.activeTabId) return null;
  return state.tabs.find((t) => t.id === state.activeTabId) ?? null;
}

function nextUsedTimestamp(tabs: readonly NoteTab[], now = Date.now()): number {
  let max = now;
  for (const tab of tabs) {
    if (tab.lastUsedAt >= max) max = tab.lastUsedAt + 1;
  }
  return max;
}

function findTabByPath(state: NoteTabsState, path: string): NoteTab | null {
  const active = getActiveNoteTab(state);
  if (active && active.path === path) return active;
  return state.tabs.find((t) => t.path === path) ?? null;
}

function matchesPath(candidate: string, target: string, isDir: boolean): boolean {
  if (candidate === target) return true;
  if (isDir && candidate.startsWith(`${target}/`)) return true;
  return false;
}

function rewriteSinglePath(candidate: string, fromPath: string, toPath: string, isDir: boolean): string {
  if (candidate === fromPath) return toPath;
  if (isDir && candidate.startsWith(`${fromPath}/`)) {
    return `${toPath}/${candidate.slice(fromPath.length + 1)}`;
  }
  return candidate;
}

/**
 * Enforces `maxTabs` by evicting the least-recently-used unpinned tab not in
 * `protectedIds` (typically the active/newly-opened tab and any dirty tab).
 * Never evicts pinned or protected tabs.
 */
export function evictOverflowNoteTabs(
  tabs: NoteTab[],
  opts?: { maxTabs?: number; protectedIds?: ReadonlySet<string> },
): NoteTab[] {
  const maxTabs = Math.max(1, opts?.maxTabs ?? MAX_NOTE_TABS);
  const protectedIds = opts?.protectedIds ?? new Set<string>();
  if (tabs.length <= maxTabs) return tabs;

  let next = tabs;
  while (next.length > maxTabs) {
    let victim: NoteTab | null = null;
    for (const tab of next) {
      if (tab.pinned || protectedIds.has(tab.id)) continue;
      if (!victim || tab.lastUsedAt < victim.lastUsedAt) {
        victim = tab;
      }
    }
    if (!victim) break;
    next = genericTabListReducer(next, { type: 'close', id: victim.id });
  }
  return next;
}

function bumpAndOptionallyReset(
  tabs: NoteTab[],
  id: string,
  lastUsedAt: number,
  resetPath?: string,
): NoteTab[] {
  return tabs.map((tab) => {
    if (tab.id !== id) return tab;
    const history = resetPath ? singleEntryNoteHistory(resetPath) : tab.history;
    return {
      ...tab,
      ...(resetPath ? { path: resetPath } : {}),
      history,
      lastUsedAt,
    };
  });
}

function protectedSetFor(ids: readonly (string | null | undefined)[]): Set<string> {
  const set = new Set<string>();
  for (const id of ids) {
    if (id) set.add(id);
  }
  return set;
}

export function noteTabsReducer(state: NoteTabsState, action: NoteTabsAction): NoteTabsState {
  switch (action.type) {
    case 'replaceState':
      return {
        tabs: partitionPinned(action.state.tabs),
        activeTabId:
          action.state.activeTabId && action.state.tabs.some((t) => t.id === action.state.activeTabId)
            ? action.state.activeTabId
            : (action.state.tabs[0]?.id ?? null),
      };

    case 'openPreview': {
      if (!action.path) return state;
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const resetTrail = action.resetTrail === true;
      const existing = findTabByPath(state, action.path);
      if (existing) {
        const nextTabs = bumpAndOptionallyReset(
          state.tabs,
          existing.id,
          usedAt,
          resetTrail ? action.path : undefined,
        );
        return { tabs: nextTabs, activeTabId: existing.id };
      }

      const existingIds = new Set(state.tabs.map((t) => t.id));
      const newId = action.newTabId && !existingIds.has(action.newTabId)
        ? action.newTabId
        : createNoteTabId(existingIds);
      const added = genericTabListReducer(state.tabs, {
        type: 'openPreview',
        item: {
          id: newId,
          path: action.path,
          history: singleEntryNoteHistory(action.path),
          lastUsedAt: usedAt,
        },
      });
      const capped = evictOverflowNoteTabs(added, {
        ...(action.maxTabs !== undefined ? { maxTabs: action.maxTabs } : {}),
        protectedIds: protectedSetFor([newId, action.dirtyTabId]),
      });
      return { tabs: capped, activeTabId: newId };
    }

    case 'openPermanent': {
      if (!action.path) return state;
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const resetTrail = action.resetTrail === true;
      const existing = action.forceNew ? null : findTabByPath(state, action.path);
      if (existing) {
        const promoted = genericTabListReducer(state.tabs, {
          type: 'openPermanent',
          item: {
            id: existing.id,
            path: existing.path,
            history: existing.history,
            lastUsedAt: existing.lastUsedAt,
          },
        });
        const nextTabs = bumpAndOptionallyReset(
          promoted,
          existing.id,
          usedAt,
          resetTrail ? action.path : undefined,
        );
        return { tabs: nextTabs, activeTabId: existing.id };
      }

      const existingIds = new Set(state.tabs.map((t) => t.id));
      const newId = action.newTabId && !existingIds.has(action.newTabId)
        ? action.newTabId
        : createNoteTabId(existingIds);
      const added = genericTabListReducer(state.tabs, {
        type: 'openPermanent',
        item: {
          id: newId,
          path: action.path,
          history: singleEntryNoteHistory(action.path),
          lastUsedAt: usedAt,
        },
      });
      const capped = evictOverflowNoteTabs(added, {
        ...(action.maxTabs !== undefined ? { maxTabs: action.maxTabs } : {}),
        protectedIds: protectedSetFor([newId, action.dirtyTabId]),
      });
      return { tabs: capped, activeTabId: newId };
    }

    case 'promotePreview': {
      const target = state.tabs.find((t) => t.id === action.id);
      if (!target || !target.preview) return state;
      const nextTabs = genericTabListReducer(state.tabs, {
        type: 'openPermanent',
        item: {
          id: target.id,
          path: target.path,
          history: target.history,
          lastUsedAt: target.lastUsedAt,
        },
      });
      return nextTabs === state.tabs ? state : { tabs: nextTabs, activeTabId: state.activeTabId };
    }

    case 'navigateLink': {
      if (!action.path) return state;
      const active = getActiveNoteTab(state);
      if (!active) {
        return noteTabsReducer(state, {
          type: 'openPreview',
          path: action.path,
          ...(action.dirtyTabId !== undefined ? { dirtyTabId: action.dirtyTabId } : {}),
          ...(action.now !== undefined ? { now: action.now } : {}),
          ...(action.maxTabs !== undefined ? { maxTabs: action.maxTabs } : {}),
          ...(action.newTabId !== undefined ? { newTabId: action.newTabId } : {}),
        });
      }
      // A pinned tab stays anchored to its pinned note; following a link from it
      // opens the destination in a separate permanent tab with a fresh trail
      // (no breadcrumb back to the pinned note).
      if (active.pinned) {
        if (active.path === action.path) return state;
        return noteTabsReducer(state, {
          type: 'openPermanent',
          path: action.path,
          ...(action.dirtyTabId !== undefined ? { dirtyTabId: action.dirtyTabId } : {}),
          ...(action.now !== undefined ? { now: action.now } : {}),
          ...(action.maxTabs !== undefined ? { maxTabs: action.maxTabs } : {}),
          ...(action.newTabId !== undefined ? { newTabId: action.newTabId } : {}),
        });
      }
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const nextHistory = pushNoteHistory(active.history, action.path);
      const nextTabs = state.tabs.map((tab) =>
        tab.id === active.id
          ? { ...tab, path: action.path, history: nextHistory, lastUsedAt: usedAt }
          : tab,
      );
      return { tabs: nextTabs, activeTabId: active.id };
    }

    case 'stepHistory': {
      const active = getActiveNoteTab(state);
      if (!active) return state;
      const stepped = stepNoteHistory(active.history, action.delta);
      if (!stepped) return state;
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const nextTabs = state.tabs.map((tab) =>
        tab.id === active.id
          ? { ...tab, path: stepped.path, history: stepped.history, lastUsedAt: usedAt }
          : tab,
      );
      return { tabs: nextTabs, activeTabId: active.id };
    }

    case 'jumpHistory': {
      const active = getActiveNoteTab(state);
      if (!active) return state;
      const jumped = jumpNoteHistory(active.history, action.targetIndex);
      if (!jumped) return state;
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const nextTabs = state.tabs.map((tab) =>
        tab.id === active.id
          ? { ...tab, path: jumped.path, history: jumped.history, lastUsedAt: usedAt }
          : tab,
      );
      return { tabs: nextTabs, activeTabId: active.id };
    }

    case 'select': {
      const target = state.tabs.find((t) => t.id === action.id);
      if (!target) return state;
      const usedAt = nextUsedTimestamp(state.tabs, action.now);
      const nextTabs = bumpAndOptionallyReset(state.tabs, target.id, usedAt);
      return { tabs: nextTabs, activeTabId: target.id };
    }

    case 'setPinned': {
      const nextTabs = genericTabListReducer(state.tabs, {
        type: 'setPinned',
        id: action.id,
        pinned: action.pinned,
      });
      return nextTabs === state.tabs ? state : { tabs: nextTabs, activeTabId: state.activeTabId };
    }

    case 'pinPath': {
      const matching = state.tabs.filter((t) => t.path === action.path);
      if (matching.length > 0) {
        const updates = new Map(matching.map((t) => [t.id, action.pinned] as const));
        const nextTabs = genericTabListReducer(state.tabs, { type: 'syncPinned', updates });
        return nextTabs === state.tabs ? state : { tabs: nextTabs, activeTabId: state.activeTabId };
      }
      if (!action.pinned || !action.path) return state;
      const existingIds = new Set(state.tabs.map((t) => t.id));
      const newId = action.newTabId && !existingIds.has(action.newTabId)
        ? action.newTabId
        : createNoteTabId(existingIds);
      const added = genericTabListReducer(state.tabs, {
        type: 'openPermanent',
        item: {
          id: newId,
          path: action.path,
          history: singleEntryNoteHistory(action.path),
          lastUsedAt: nextUsedTimestamp(state.tabs, action.now),
        },
      });
      const pinned = genericTabListReducer(added, { type: 'setPinned', id: newId, pinned: true });
      return { tabs: pinned, activeTabId: state.activeTabId ?? newId };
    }

    case 'syncNotePins': {
      const updates = new Map<string, boolean>();
      for (const tab of state.tabs) {
        const desired = action.pins.get(tab.path);
        if (desired !== undefined && desired !== Boolean(tab.pinned)) updates.set(tab.id, desired);
      }
      if (updates.size === 0) return state;
      const nextTabs = genericTabListReducer(state.tabs, { type: 'syncPinned', updates });
      return nextTabs === state.tabs ? state : { tabs: nextTabs, activeTabId: state.activeTabId };
    }

    case 'reorder': {
      const nextTabs = genericTabListReducer(state.tabs, {
        type: 'reorder',
        orderedIds: action.orderedIds,
      });
      return { tabs: nextTabs, activeTabId: state.activeTabId };
    }

    case 'close': {
      if (!state.tabs.some((t) => t.id === action.id)) return state;
      const closingActive = state.activeTabId === action.id;
      const fallback = closingActive ? fallbackAfterClose(state.tabs, action.id) : null;
      let nextTabs = genericTabListReducer(state.tabs, { type: 'close', id: action.id });
      const nextActiveId = closingActive ? (fallback?.id ?? null) : state.activeTabId;
      if (closingActive && fallback) {
        const usedAt = nextUsedTimestamp(nextTabs, action.now);
        nextTabs = bumpAndOptionallyReset(nextTabs, fallback.id, usedAt);
      }
      return { tabs: nextTabs, activeTabId: nextActiveId };
    }

    case 'closeMany': {
      if (action.ids.length === 0) return state;
      const removeSet = new Set(action.ids);
      const activeIdx = state.activeTabId
        ? state.tabs.findIndex((t) => t.id === state.activeTabId)
        : -1;
      let nextTabs = state.tabs;
      for (const id of removeSet) {
        nextTabs = genericTabListReducer(nextTabs, { type: 'close', id });
      }
      if (nextTabs.length === state.tabs.length) return state;

      let nextActiveId: string | null = null;
      if (action.preferredActiveId && nextTabs.some((t) => t.id === action.preferredActiveId)) {
        nextActiveId = action.preferredActiveId;
      } else if (state.activeTabId && nextTabs.some((t) => t.id === state.activeTabId)) {
        nextActiveId = state.activeTabId;
      } else if (nextTabs.length > 0) {
        // Pick the nearest surviving tab to the previous active slot.
        const fallbackIdx = activeIdx >= 0 ? Math.min(activeIdx, nextTabs.length - 1) : 0;
        nextActiveId = nextTabs[fallbackIdx]?.id ?? null;
      }

      if (nextActiveId && nextActiveId !== state.activeTabId) {
        const usedAt = nextUsedTimestamp(nextTabs, action.now);
        nextTabs = bumpAndOptionallyReset(nextTabs, nextActiveId, usedAt);
      }
      return { tabs: nextTabs, activeTabId: nextActiveId };
    }

    case 'renamePath': {
      if (!action.fromPath || !action.toPath || action.fromPath === action.toPath) return state;
      let changed = false;
      const nextTabs = state.tabs.map((tab) => {
        if (action.skipTabId && tab.id === action.skipTabId) return tab;
        const nextPath = rewriteSinglePath(tab.path, action.fromPath, action.toPath, action.isDir);
        const nextHistory = rewriteHistoryPaths(
          tab.history,
          action.fromPath,
          action.toPath,
          action.isDir,
        );
        if (nextPath === tab.path && nextHistory === tab.history) return tab;
        changed = true;
        return { ...tab, path: nextPath, history: nextHistory };
      });
      return changed ? { tabs: nextTabs, activeTabId: state.activeTabId } : state;
    }

    case 'deletePath': {
      if (!action.path) return state;
      const idsToClose: string[] = [];
      let historyChanged = false;

      const updated = state.tabs.map((tab) => {
        if (action.keepTabId && tab.id === action.keepTabId) return tab;
        if (matchesPath(tab.path, action.path, action.isDir)) {
          idsToClose.push(tab.id);
          return tab;
        }
        const nextHistory = removeHistoryPaths(tab.history, action.path, action.isDir);
        if (nextHistory === tab.history) return tab;
        historyChanged = true;
        return {
          ...tab,
          history: nextHistory.entries.length > 0 ? nextHistory : singleEntryNoteHistory(tab.path),
        };
      });

      if (idsToClose.length === 0) {
        return historyChanged ? { tabs: updated, activeTabId: state.activeTabId } : state;
      }

      return noteTabsReducer(
        { tabs: updated, activeTabId: state.activeTabId },
        {
          type: 'closeMany',
          ids: idsToClose,
          ...(action.now !== undefined ? { now: action.now } : {}),
        },
      );
    }

    case 'syncUrl': {
      if (!action.path) {
        if (state.activeTabId === null) return state;
        return { tabs: state.tabs, activeTabId: null };
      }
      const active = getActiveNoteTab(state);
      if (active && active.path === action.path) return state;
      const existing = findTabByPath(state, action.path);
      if (existing) {
        // Focusing an already-open tab via URL / browser Back-Forward preserves its trail.
        const usedAt = nextUsedTimestamp(state.tabs, action.now);
        const nextTabs = bumpAndOptionallyReset(state.tabs, existing.id, usedAt);
        return { tabs: nextTabs, activeTabId: existing.id };
      }
      return noteTabsReducer(state, {
        type: 'openPreview',
        path: action.path,
        resetTrail: true,
        ...(action.dirtyTabId !== undefined ? { dirtyTabId: action.dirtyTabId } : {}),
        ...(action.now !== undefined ? { now: action.now } : {}),
        ...(action.maxTabs !== undefined ? { maxTabs: action.maxTabs } : {}),
        ...(action.newTabId !== undefined ? { newTabId: action.newTabId } : {}),
      });
    }

    default:
      return state;
  }
}

export {
  fallbackAfterClose,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  tabsToCloseOnCloseToRight,
};
