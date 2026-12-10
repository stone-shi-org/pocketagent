import { DEFAULT_HOST_ID } from '../api/host.js';

/**
 * Remembers which folders in a Notes vault's file tree are collapsed, scoped
 * per `(hostId, vaultId)` in `localStorage`.
 *
 * Without persistence, `VaultFileTree` resets to all folders expanded on page
 * reload, switching hosts, switching Files/Tags tabs, collapsing/re-expanding
 * the vault in the sidebar, or navigating into a note and back on mobile.
 *
 * Every access is defensive — `localStorage` may be unavailable (private
 * browsing, iframe restrictions) or absent (SSR/test environments without DOM),
 * and corrupted values safely fall back to the default (all expanded).
 */

export type VaultTreeStorageScope = 'main' | 'breakout';

const KEY_PREFIX = 'pocketagent:vault-tree-collapsed:';

function storageKey(
  hostId: string,
  vaultId: string,
  scope: VaultTreeStorageScope = 'main',
): string {
  const scopePart = scope === 'breakout' ? 'breakout:' : '';
  return `${KEY_PREFIX}${scopePart}${hostId || DEFAULT_HOST_ID}:${vaultId}`;
}

export function loadVaultCollapsedDirs(
  hostId: string,
  vaultId: string,
  scope: VaultTreeStorageScope = 'main',
): Set<string> {
  if (!vaultId) return new Set();
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(storageKey(hostId, vaultId, scope));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const dirs = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    return new Set(dirs);
  } catch {
    return new Set();
  }
}

export function saveVaultCollapsedDirs(
  hostId: string,
  vaultId: string,
  dirs: Iterable<string>,
  scope: VaultTreeStorageScope = 'main',
): void {
  if (!vaultId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const key = storageKey(hostId, vaultId, scope);
    const cleaned = Array.from(new Set(dirs)).filter(
      (item) => typeof item === 'string' && item.length > 0,
    );
    if (cleaned.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(cleaned));
    }
  } catch {
    /* private browsing, quota exceeded, or DOM-less test environment */
  }
}

/**
 * Remaps collapsed folder paths when a folder (or ancestor folder) is renamed
 * or moved from `fromPath` to `toPath`, preserving the collapsed state of both
 * the moved folder itself and any collapsed descendants inside it.
 */
export function remapCollapsedDirsOnRename(
  prev: ReadonlySet<string>,
  fromPath: string,
  toPath: string,
): Set<string> {
  if (!fromPath || !toPath || fromPath === toPath || prev.size === 0) {
    return new Set(prev);
  }
  const prefix = `${fromPath}/`;
  const next = new Set<string>();
  for (const dir of prev) {
    if (dir === fromPath) {
      next.add(toPath);
    } else if (dir.startsWith(prefix)) {
      next.add(`${toPath}/${dir.slice(prefix.length)}`);
    } else {
      next.add(dir);
    }
  }
  return next;
}

/**
 * Removes collapsed folder paths for a deleted folder and any descendants so
 * re-creating a folder with the same path later starts clean.
 */
export function removeCollapsedDirsUnder(
  prev: ReadonlySet<string>,
  deletedPath: string,
): Set<string> {
  if (!deletedPath || prev.size === 0) return new Set(prev);
  const prefix = `${deletedPath}/`;
  const next = new Set<string>();
  for (const dir of prev) {
    if (dir === deletedPath || dir.startsWith(prefix)) continue;
    next.add(dir);
  }
  return next;
}
