/**
 * The desktop tab strip's open tabs, remembered across a reload.
 *
 * `DesktopShell` keeps every open session/chat mounted at once so switching
 * tabs doesn't drop a WebSocket — see its own doc comment for why. Losing that
 * whole layout on every refresh (back to the one tab the URL hash encodes)
 * would make the strip feel like it was never really there, so the ordered
 * list is persisted per browser window in `sessionStorage` (so multiple Chrome
 * windows open to the same PocketAgent keep independent tab strips and orders)
 * and mirrored to `localStorage` as an initial seed for brand-new windows.
 *
 * Deliberately protocol-agnostic (no `Route` import here): this only ever
 * stores the fields each tabbable route kind needs, and every read is
 * validated rather than trusted, so a future shape change or a
 * hand-edited/corrupted value degrades to "no tabs restored" instead of
 * crashing the shell on boot.
 *
 * `localStorage` can be unavailable (private browsing, disabled storage) or,
 * outside a real browser, simply not exist as a global at all — every call is
 * wrapped so that degrades to "nothing remembered" rather than throwing.
 */
const KEY = 'pocketagent:open-tabs';

/** A stored tab's route, without the host — see `StoredTabRoute`. */
export type StoredRouteShape =
  | { name: 'terminal'; sessionId: string }
  | { name: 'chat'; conversationId: string }
  | { name: 'planner-chat'; chatId: string }
  | { name: 'agents' }
  | { name: 'search-chats'; query?: string }
  | { name: 'trash' }
  | { name: 'settings' }
  | { name: 'providers' }
  | { name: 'cron' }
  | { name: 'cron-job'; jobId: string }
  | { name: 'webhooks' }
  | { name: 'webhook'; webhookId: string }
  | { name: 'planner' }
  | { name: 'planner-agent'; agentId: string }
  | { name: 'browser'; browserId: string }
  | { name: 'browsers' }
  | { name: 'notes-vault'; vaultId: string; notePath?: string };

/**
 * A stored tab: its route, plus which host it was open on (PA-67).
 *
 * `hostId` is required here and *optional on disk*, which is the whole
 * migration. Tabs written before PA-67 carry no host, and dropping them would
 * mean every existing user losing their tab strip on upgrade for no reason a
 * user could see — so a missing one is read as the default host, which is the
 * only host those tabs could possibly have been open on. This validator is
 * already the designated place where a shape change degrades gracefully rather
 * than crashing the shell on boot, so the migration lives here rather than in
 * `DesktopShell`.
 */
export type StoredTabRoute = StoredRouteShape & { hostId: string; pinned?: true };

function isStoredRouteShape(value: unknown): value is StoredRouteShape {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  if (entry.name === 'terminal') return typeof entry.sessionId === 'string' && entry.sessionId.length > 0;
  if (entry.name === 'chat') return typeof entry.conversationId === 'string' && entry.conversationId.length > 0;
  if (entry.name === 'planner-chat') return typeof entry.chatId === 'string' && entry.chatId.length > 0;
  if (entry.name === 'agents') return true;
  if (entry.name === 'search-chats') {
    return entry.query === undefined || typeof entry.query === 'string';
  }
  if (entry.name === 'trash') return true;
  if (entry.name === 'settings') return true;
  if (entry.name === 'providers') return true;
  if (entry.name === 'cron') return true;
  if (entry.name === 'cron-job') return typeof entry.jobId === 'string' && entry.jobId.length > 0;
  if (entry.name === 'webhooks') return true;
  if (entry.name === 'webhook') return typeof entry.webhookId === 'string' && entry.webhookId.length > 0;
  if (entry.name === 'planner') return true;
  if (entry.name === 'planner-agent') return typeof entry.agentId === 'string' && entry.agentId.length > 0;
  if (entry.name === 'browser') return typeof entry.browserId === 'string' && entry.browserId.length > 0;
  if (entry.name === 'browsers') return true;
  if (entry.name === 'notes-vault') {
    return (
      typeof entry.vaultId === 'string' &&
      entry.vaultId.length > 0 &&
      (entry.notePath === undefined || typeof entry.notePath === 'string')
    );
  }
  return false;
}

function getSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readPersistedOpenTabsRaw(): string | null {
  const ss = getSessionStorage();
  if (ss) {
    try {
      const windowRaw = ss.getItem(KEY);
      if (windowRaw !== null) return windowRaw;
    } catch {
      /* ignore sessionStorage read errors */
    }
  }
  const ls = getLocalStorage();
  if (ls) {
    try {
      const seedRaw = ls.getItem(KEY);
      if (seedRaw !== null) {
        // Seed this window's isolated sessionStorage copy so subsequent writes in
        // another Chrome window never clobber this window's tab strip.
        try {
          ss?.setItem(KEY, seedRaw);
        } catch {
          /* best effort */
        }
        return seedRaw;
      }
    } catch {
      /* ignore localStorage read errors */
    }
  }
  return null;
}

export function loadOpenTabRoutes(defaultHostId: string): StoredTabRoute[] {
  try {
    const raw = readPersistedOpenTabsRaw();
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isStoredRouteShape).map((route) => {
      const entry = route as { hostId?: unknown; pinned?: unknown };
      const hostId = entry.hostId;
      return {
        ...route,
        hostId: typeof hostId === 'string' && hostId.length > 0 ? hostId : defaultHostId,
        ...(entry.pinned === true ? { pinned: true as const } : {}),
      };
    });
  } catch {
    return [];
  }
}

export function saveOpenTabRoutes(routes: StoredTabRoute[]): void {
  const serialized = JSON.stringify(routes);
  try {
    getSessionStorage()?.setItem(KEY, serialized);
  } catch {
    /* private browsing, or no sessionStorage — best effort only */
  }
  try {
    getLocalStorage()?.setItem(KEY, serialized);
  } catch {
    /* private browsing, or no localStorage — best effort only */
  }
}
