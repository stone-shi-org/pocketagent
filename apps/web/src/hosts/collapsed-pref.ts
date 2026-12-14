import { readWindowPref, writeWindowPref } from '../agent/window-storage.js';

/**
 * Which host groups the user has collapsed on the home screen (PA-67).
 *
 * Stored per browser window in `sessionStorage` with `localStorage` as the
 * initial seed for new windows so multiple Chrome windows keep independent
 * sidebar host-collapse state while still remembering the choice across reloads.
 *
 * It is also load-bearing for cost, not just tidiness: a collapsed group is not
 * polled at all (`poll-policy.ts`), so this is what a user reaches for when a
 * host they keep registered is one they do not want fetched every 15 seconds.
 *
 * Reads are validated and every access is wrapped — storage may be unavailable
 * (private browsing) or absent entirely (a unit test with no DOM), and the
 * worst outcome of a corrupt value must be "nothing collapsed".
 */
const KEY = 'pocketagent:collapsed-hosts';

export function loadCollapsedHosts(): string[] {
  try {
    const raw = readWindowPref(KEY, '[]');
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string');
  } catch {
    return [];
  }
}

export function saveCollapsedHosts(hostIds: readonly string[]): void {
  writeWindowPref(KEY, JSON.stringify(hostIds));
}

/** Collapsed-set toggle that also persists, returning the new set. */
export function toggleCollapsedHost(hostIds: readonly string[], hostId: string): string[] {
  const next = hostIds.includes(hostId)
    ? hostIds.filter((id) => id !== hostId)
    : [...hostIds, hostId];
  saveCollapsedHosts(next);
  return next;
}
