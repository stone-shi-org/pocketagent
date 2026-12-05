/**
 * PA-219: Remembers the last opened note path per `(hostId, vaultId)` so
 * clicking a vault title without an active note or pinned dashboard can reopen
 * the user's last viewed note.
 */

const STORAGE_KEY = 'pocketagent:vault-last-note.v1';
const MAX_ENTRIES = 64;

function entryKey(hostId: string, vaultId: string): string {
  return `${hostId}\0${vaultId}`;
}

function readMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function getLastOpenedNotePath(hostId: string, vaultId: string): string | null {
  const map = readMap();
  return map[entryKey(hostId, vaultId)] ?? null;
}

export function setLastOpenedNotePath(hostId: string, vaultId: string, notePath: string): void {
  const trimmed = notePath.trim();
  if (!trimmed) return;
  try {
    const map = readMap();
    const key = entryKey(hostId, vaultId);
    delete map[key];
    // Re-insert so most-recently-updated stays last when trimming oldest entries.
    const entries = [...Object.entries(map), [key, trimmed]].slice(-MAX_ENTRIES);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* private browsing or storage disabled */
  }
}
