/**
 * PA-201: Lightweight in-tab pub/sub bridging `NotesVaultPage` (workspace tab)
 * and `VaultSidebarExplorer` (main left sidebar on desktop).
 *
 * Keeps tag-click filtering from a rendered note, tree refreshes after in-note
 * creates/renames/deletes, and vault expansion in sync without duplicating SSE
 * plumbing or coupling `DesktopShell` directly to `NotesVaultPage` internals.
 */

export interface VaultTagFilterRequest {
  hostId: string;
  vaultId: string;
  tag: string | null;
}

export interface VaultTreeChangedNotice {
  hostId: string;
  vaultId: string;
  pinChanged?: boolean;
}

type TagListener = (req: VaultTagFilterRequest) => void;
type TreeListener = (notice: VaultTreeChangedNotice) => void;

const tagListeners = new Set<TagListener>();
const treeListeners = new Set<TreeListener>();

export function emitVaultTagFilter(req: VaultTagFilterRequest): void {
  for (const fn of tagListeners) fn(req);
}

export function subscribeVaultTagFilter(fn: TagListener): () => void {
  tagListeners.add(fn);
  return () => {
    tagListeners.delete(fn);
  };
}

export function emitVaultTreeChanged(notice: VaultTreeChangedNotice): void {
  for (const fn of treeListeners) fn(notice);
}

export function subscribeVaultTreeChanged(fn: TreeListener): () => void {
  treeListeners.add(fn);
  return () => {
    treeListeners.delete(fn);
  };
}
