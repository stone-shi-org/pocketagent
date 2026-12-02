import { deriveVaultFolderName, inferVaultFolderNameFromRemote } from '@pocketagent/protocol';

export function trimTrailingSlashes(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed || trimmed === '/') return trimmed;
  return trimmed.replace(/\/+$/, '') || '/';
}

export function joinVaultPath(parentDir: string, folderName: string): string {
  const base = trimTrailingSlashes(parentDir);
  const seg = folderName.trim();
  if (!base) return seg;
  if (!seg) return base;
  return base === '/' ? `/${seg}` : `${base}/${seg}`;
}

/**
 * Splits a full vault folder path (e.g. `/home/me/Notes/work` or `~/Notes/work`)
 * into `{ parentDir, folderName }` for the vault creation API. Returns `null`
 * when the path does not name a folder inside a parent directory.
 */
export function splitVaultPath(rawPath: string): { parentDir: string; folderName: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/\/+$/, '');
  if (!normalized || normalized === '/' || normalized === '~') return null;
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx < 0) return null;
  const parentDir = slashIdx === 0 ? '/' : normalized.slice(0, slashIdx);
  const folderName = normalized.slice(slashIdx + 1).trim();
  if (!folderName || folderName === '.' || folderName === '..') return null;
  return { parentDir, folderName };
}

export function computeDerivedVaultFolder(
  mode: 'new' | 'clone',
  name: string,
  remoteUrl: string,
): string {
  if (mode === 'new') {
    return name.trim() ? deriveVaultFolderName(name) : '';
  }
  return remoteUrl.trim() ? inferVaultFolderNameFromRemote(remoteUrl) : '';
}
