/**
 * PA-201 / PA-248: Lightweight in-tab pub/sub bridging `NotesVaultPage`
 * (workspace tab) and `VaultSidebarExplorer` / `NotesSection` (main left
 * sidebar on desktop).
 *
 * Keeps tag-click filtering from a rendered note, tree refreshes after in-note
 * creates/renames/deletes, note-tab open intents (preview vs permanent),
 * rename/delete tab updates, and "Reveal in file tree" in sync without
 * duplicating SSE plumbing or coupling `DesktopShell` directly to
 * `NotesVaultPage` internals.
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

export type NoteOpenMode = 'preview' | 'permanent';

export interface VaultNoteOpenIntent {
  hostId: string;
  vaultId: string;
  path: string;
  mode: NoteOpenMode;
  heading?: string | null;
  /** PA-298: Optional ink notebook target page, date, and highlighted stroke group id. */
  page?: number;
  date?: string;
  highlightGroupId?: string;
}

export type VaultPathMutationNotice =
  | {
      kind: 'renamed';
      hostId: string;
      vaultId: string;
      fromPath: string;
      toPath: string;
      isDir: boolean;
    }
  | {
      kind: 'deleted';
      hostId: string;
      vaultId: string;
      path: string;
      isDir: boolean;
    };

export interface VaultRevealFileRequest {
  hostId: string;
  vaultId: string;
  path: string;
}

export interface VaultConfigChangedNotice {
  hostId: string;
  vaultId: string;
}

type TagListener = (req: VaultTagFilterRequest) => void;
type TreeListener = (notice: VaultTreeChangedNotice) => void;
type OpenIntentListener = (intent: VaultNoteOpenIntent) => void;
/** Returns `true` when the active mounted vault page owns the update. */
type PathMutationListener = (notice: VaultPathMutationNotice) => boolean;
type RevealFileListener = (req: VaultRevealFileRequest) => void;
type ConfigChangedListener = (notice: VaultConfigChangedNotice) => void;

const tagListeners = new Set<TagListener>();
const treeListeners = new Set<TreeListener>();
const openIntentListeners = new Set<OpenIntentListener>();
const pathMutationListeners = new Set<PathMutationListener>();
const revealFileListeners = new Set<RevealFileListener>();
const configChangedListeners = new Set<ConfigChangedListener>();

const PENDING_INTENT_TTL_MS = 5_000;
const pendingOpenIntents = new Map<string, { intent: VaultNoteOpenIntent; recordedAt: number }>();

function intentKey(hostId: string, vaultId: string): string {
  return `${hostId}\0${vaultId}`;
}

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

/**
 * Records a pending open intent for `(hostId, vaultId)` (consumed when
 * `NotesVaultPage` loads `path`, even if the vault tab is mounting right now)
 * and notifies any already-mounted subscriber (so e.g. double-clicking the
 * already-active preview note promotes it even though the URL did not change).
 */
export function emitVaultNoteOpenIntent(intent: VaultNoteOpenIntent): void {
  pendingOpenIntents.set(intentKey(intent.hostId, intent.vaultId), {
    intent,
    recordedAt: Date.now(),
  });
  for (const fn of openIntentListeners) fn(intent);
}

export function consumePendingVaultNoteOpenIntent(
  hostId: string,
  vaultId: string,
  path: string,
): VaultNoteOpenIntent | null {
  const key = intentKey(hostId, vaultId);
  const entry = pendingOpenIntents.get(key);
  if (!entry) return null;
  if (Date.now() - entry.recordedAt > PENDING_INTENT_TTL_MS) {
    pendingOpenIntents.delete(key);
    return null;
  }
  if (entry.intent.path !== path) return null;
  pendingOpenIntents.delete(key);
  return entry.intent;
}

export function subscribeVaultNoteOpenIntent(fn: OpenIntentListener): () => void {
  openIntentListeners.add(fn);
  return () => {
    openIntentListeners.delete(fn);
  };
}

/**
 * Broadcasts a rename or delete performed outside `NotesVaultPage` (e.g. from
 * `VaultSidebarExplorer`). Returns `true` if a mounted `NotesVaultPage` for
 * that vault handled updating tabs and active route.
 */
export function emitVaultPathMutation(notice: VaultPathMutationNotice): boolean {
  let handled = false;
  for (const fn of pathMutationListeners) {
    if (fn(notice)) handled = true;
  }
  return handled;
}

export function subscribeVaultPathMutation(fn: PathMutationListener): () => void {
  pathMutationListeners.add(fn);
  return () => {
    pathMutationListeners.delete(fn);
  };
}

export function emitVaultRevealFile(req: VaultRevealFileRequest): void {
  for (const fn of revealFileListeners) fn(req);
}

export function subscribeVaultRevealFile(fn: RevealFileListener): () => void {
  revealFileListeners.add(fn);
  return () => {
    revealFileListeners.delete(fn);
  };
}

export function emitVaultConfigChanged(notice: VaultConfigChangedNotice): void {
  for (const fn of configChangedListeners) fn(notice);
}

export function subscribeVaultConfigChanged(fn: ConfigChangedListener): () => void {
  configChangedListeners.add(fn);
  return () => {
    configChangedListeners.delete(fn);
  };
}
