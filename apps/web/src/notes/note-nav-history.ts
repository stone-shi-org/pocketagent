/**
 * Browser-style per-vault navigation history stack and breadcrumb builder for
 * `NotesVaultPage`.
 *
 * Kept pure (no DOM or React dependencies) so every navigation edge case —
 * link jumps, back/forward stepping, branch truncation, breadcrumb jumping,
 * duplicate-name disambiguation, and rename/delete reconciliation — is directly
 * unit-tested under Node.
 */

export const MAX_NOTE_NAV_HISTORY = 100;

export interface NoteNavHistory {
  readonly entries: readonly string[];
  /** Index of the currently active entry, or `-1` when `entries` is empty. */
  readonly index: number;
}

export type NoteBreadcrumbItem =
  | {
      readonly kind: 'entry';
      /** Index inside `history.entries` so clicking jumps directly to that visit. */
      readonly index: number;
      readonly path: string;
      readonly label: string;
      readonly current: boolean;
    }
  | {
      readonly kind: 'ellipsis';
      readonly hiddenCount: number;
      readonly hiddenPaths: readonly string[];
    };

export interface BuildBreadcrumbsOptions {
  /**
   * Maximum number of visible breadcrumb slots (including any collapsed `…`
   * indicator). Trails longer than this keep the first visit, an ellipsis, and
   * the most recent visits so the navigation bar stays on a single row.
   */
  maxVisible?: number;
  /** Optional resolver returning a display label for virtual vault paths (e.g. Calendar). */
  resolveVirtualLabel?: (path: string) => string | null;
}

export function emptyNoteNavHistory(): NoteNavHistory {
  return { entries: [], index: -1 };
}

/** Creates a fresh single-entry trail (used when opening a note directly rather than following a link). */
export function singleEntryNoteHistory(path: string): NoteNavHistory {
  if (!path) return emptyNoteNavHistory();
  return { entries: [path], index: 0 };
}

/**
 * Caps a history stack for storage while keeping `index` within bounds and
 * preserving the active trail leading up to `index` (plus any forward entries
 * that fit within `maxEntries`).
 */
export function trimHistoryForPersistence(
  history: NoteNavHistory,
  maxEntries: number,
): NoteNavHistory {
  const limit = Math.max(1, maxEntries);
  if (history.entries.length === 0) return emptyNoteNavHistory();
  const clampedIndex = Math.max(0, Math.min(history.index, history.entries.length - 1));
  if (history.entries.length <= limit) {
    return clampedIndex === history.index ? history : { entries: history.entries, index: clampedIndex };
  }
  // Prefer keeping entries up to `clampedIndex` (the active trail), then as many
  // forward entries as fit within `limit`.
  const start = Math.max(0, clampedIndex - limit + 1);
  const end = Math.min(history.entries.length, start + limit);
  return {
    entries: history.entries.slice(start, end),
    index: clampedIndex - start,
  };
}

export function canGoBack(history: NoteNavHistory): boolean {
  return history.index > 0;
}

export function canGoForward(history: NoteNavHistory): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1;
}

export function peekBackPath(history: NoteNavHistory): string | null {
  return canGoBack(history) ? (history.entries[history.index - 1] ?? null) : null;
}

export function peekForwardPath(history: NoteNavHistory): string | null {
  return canGoForward(history) ? (history.entries[history.index + 1] ?? null) : null;
}

/**
 * Records visiting `targetPath`.
 *
 * - Visiting the already-current path is a no-op (prevents duplicate adjacent entries).
 * - Visiting a new path while stepped back truncates the forward stack, matching
 *   standard browser history semantics.
 * - Caps stack length at `maxEntries` by dropping the oldest visits.
 */
export function pushNoteHistory(
  history: NoteNavHistory,
  targetPath: string,
  maxEntries = MAX_NOTE_NAV_HISTORY,
): NoteNavHistory {
  if (!targetPath) return history;
  if (history.index >= 0 && history.entries[history.index] === targetPath) {
    return history;
  }
  const limit = Math.max(1, maxEntries);
  const base = history.index >= 0 ? history.entries.slice(0, history.index + 1) : [];
  const appended = [...base, targetPath];
  const entries = appended.length > limit ? appended.slice(appended.length - limit) : appended;
  return { entries, index: entries.length - 1 };
}

/** Jumps directly to `targetIndex` in the history stack while preserving forward entries. */
export function jumpNoteHistory(
  history: NoteNavHistory,
  targetIndex: number,
): { history: NoteNavHistory; path: string } | null {
  if (
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex >= history.entries.length ||
    targetIndex === history.index
  ) {
    return null;
  }
  const path = history.entries[targetIndex];
  if (!path) return null;
  return {
    history: { entries: history.entries, index: targetIndex },
    path,
  };
}

/** Steps one position backward (`-1`) or forward (`1`) in the history stack. */
export function stepNoteHistory(
  history: NoteNavHistory,
  delta: -1 | 1,
): { history: NoteNavHistory; path: string } | null {
  return jumpNoteHistory(history, history.index + delta);
}

function dedupeAdjacentWithIndex(entries: readonly string[], index: number): NoteNavHistory {
  if (entries.length === 0) return emptyNoteNavHistory();
  const deduped: string[] = [];
  let nextIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (deduped.length === 0 || deduped[deduped.length - 1] !== entry) {
      deduped.push(entry);
    }
    if (i <= index) {
      nextIndex = deduped.length - 1;
    }
  }
  return {
    entries: deduped,
    index: nextIndex < 0 ? 0 : Math.min(nextIndex, deduped.length - 1),
  };
}

/**
 * Updates stored paths in-place after a file or folder rename so Back/Forward
 * and breadcrumbs keep resolving cleanly.
 */
export function rewriteHistoryPaths(
  history: NoteNavHistory,
  fromPath: string,
  toPath: string,
  isDir: boolean,
): NoteNavHistory {
  if (!fromPath || !toPath || fromPath === toPath || history.entries.length === 0) {
    return history;
  }
  const dirPrefix = `${fromPath}/`;
  let changed = false;
  const mapped = history.entries.map((entry) => {
    if (entry === fromPath) {
      changed = true;
      return toPath;
    }
    if (isDir && entry.startsWith(dirPrefix)) {
      changed = true;
      return `${toPath}/${entry.slice(dirPrefix.length)}`;
    }
    return entry;
  });
  if (!changed) return history;
  return dedupeAdjacentWithIndex(mapped, history.index);
}

/**
 * Removes deleted files (or everything under a deleted folder) from history,
 * collapsing any newly adjacent duplicate entries and clamping `index`.
 */
export function removeHistoryPaths(
  history: NoteNavHistory,
  removedPath: string,
  isDir: boolean,
): NoteNavHistory {
  if (!removedPath || history.entries.length === 0) {
    return history;
  }
  const dirPrefix = `${removedPath}/`;
  const kept: string[] = [];
  let nextIndex = -1;
  let removedAny = false;

  for (let i = 0; i < history.entries.length; i++) {
    const entry = history.entries[i]!;
    const matches = entry === removedPath || (isDir && entry.startsWith(dirPrefix));
    if (matches) {
      removedAny = true;
      continue;
    }
    if (kept.length === 0 || kept[kept.length - 1] !== entry) {
      kept.push(entry);
    }
    if (i <= history.index) {
      nextIndex = kept.length - 1;
    }
  }

  if (!removedAny) return history;
  if (kept.length === 0) return emptyNoteNavHistory();
  return {
    entries: kept,
    index: nextIndex < 0 ? 0 : nextIndex,
  };
}

function stripMarkdownSuffix(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.ink.md') && name.length > 7) {
    return name.slice(0, -7);
  }
  if (lower.endsWith('.markdown') && name.length > 9) {
    return name.slice(0, -9);
  }
  if (lower.endsWith('.md') && name.length > 3) {
    return name.slice(0, -3);
  }
  return name;
}

/** Formats a single vault-relative path as a concise, human-friendly nav label. */
export function formatNoteNavLabel(
  path: string,
  resolveVirtualLabel?: (path: string) => string | null,
): string {
  const virtualLabel = resolveVirtualLabel?.(path);
  if (virtualLabel) return virtualLabel;
  const base = path.split('/').pop() ?? path;
  return stripMarkdownSuffix(base);
}

function disambiguateTrailLabels(
  paths: readonly string[],
  resolveVirtualLabel?: (path: string) => string | null,
): Map<string, string> {
  const uniquePaths = [...new Set(paths)];
  const segmentsByPath = new Map<string, string[]>();
  const depthByPath = new Map<string, number>();
  const virtualByPath = new Map<string, string>();

  for (const path of uniquePaths) {
    const virtualLabel = resolveVirtualLabel?.(path);
    if (virtualLabel) {
      virtualByPath.set(path, virtualLabel);
      continue;
    }
    const parts = path.split('/').filter((seg) => seg.length > 0);
    if (parts.length > 0) {
      parts[parts.length - 1] = stripMarkdownSuffix(parts[parts.length - 1]!);
    }
    segmentsByPath.set(path, parts.length > 0 ? parts : [path]);
    depthByPath.set(path, 1);
  }

  const labelFor = (path: string): string => {
    const virtualLabel = virtualByPath.get(path);
    if (virtualLabel) return virtualLabel;
    const parts = segmentsByPath.get(path)!;
    const depth = depthByPath.get(path)!;
    return parts.slice(Math.max(0, parts.length - depth)).join('/');
  };

  // Expand colliding basenames with parent folder segments (e.g. `A/Index` vs `B/Index`)
  // until each distinct path in the trail has a distinct label or runs out of segments.
  for (;;) {
    const groups = new Map<string, string[]>();
    for (const path of uniquePaths) {
      const label = labelFor(path);
      const list = groups.get(label);
      if (list) list.push(path);
      else groups.set(label, [path]);
    }
    let expanded = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const path of group) {
        if (virtualByPath.has(path)) continue;
        const parts = segmentsByPath.get(path)!;
        const depth = depthByPath.get(path)!;
        if (depth < parts.length) {
          depthByPath.set(path, depth + 1);
          expanded = true;
        }
      }
    }
    if (!expanded) break;
  }

  const result = new Map<string, string>();
  for (const path of uniquePaths) {
    result.set(path, labelFor(path));
  }
  return result;
}

/**
 * Builds the breadcrumb trail from the start of the session's navigation path
 * up to the currently active note (`entries[0..index]`).
 *
 * Trails longer than `maxVisible` collapse the middle visits into a single
 * `ellipsis` item while always keeping the origin visit and the most recent
 * visits (including the active document) directly clickable.
 */
export function buildNoteBreadcrumbs(
  history: NoteNavHistory,
  options?: BuildBreadcrumbsOptions,
): NoteBreadcrumbItem[] {
  if (history.index < 0 || history.entries.length === 0) return [];
  const trail = history.entries.slice(0, history.index + 1);
  const maxVisible = Math.max(3, options?.maxVisible ?? 5);
  const labels = disambiguateTrailLabels(trail, options?.resolveVirtualLabel);

  const makeEntry = (idx: number): NoteBreadcrumbItem => {
    const path = trail[idx]!;
    return {
      kind: 'entry',
      index: idx,
      path,
      label: labels.get(path) ?? formatNoteNavLabel(path, options?.resolveVirtualLabel),
      current: idx === history.index,
    };
  };

  if (trail.length <= maxVisible) {
    return trail.map((_, idx) => makeEntry(idx));
  }

  // Always reserve 1 slot for index 0 and 1 slot for the ellipsis; fill the rest
  // with the most recent visits so ellipsis never hides fewer than 2 entries.
  const tailCount = maxVisible - 2;
  const tailStart = trail.length - tailCount;
  const hiddenPaths = trail.slice(1, tailStart);

  const items: NoteBreadcrumbItem[] = [
    makeEntry(0),
    {
      kind: 'ellipsis',
      hiddenCount: hiddenPaths.length,
      hiddenPaths,
    },
  ];
  for (let idx = tailStart; idx < trail.length; idx++) {
    items.push(makeEntry(idx));
  }
  return items;
}
