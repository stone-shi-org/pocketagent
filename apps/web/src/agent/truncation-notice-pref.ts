/**
 * Remembers dismissed buffer-truncation notices per session and eviction watermark.
 *
 * Once a session's in-memory replay buffer evicts even one old event, every
 * fresh attach (`afterSeq: 0`) receives `truncated: true` for the rest of that
 * session's life. Recording the dismissed `fromSeq` watermark in `localStorage`
 * stops the banner from reappearing on every revisit/reload while still
 * surfacing it again if *more* history is evicted later (`fromSeq` advances).
 */

const KEY = 'pocketagent:dismissed-truncation-notices';
const MAX_ENTRIES = 100;

interface Entry {
  fromSeq: number;
  at: number;
}

type StoredMap = Record<string, Entry>;

function readMap(): StoredMap {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: StoredMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as Entry).fromSeq === 'number' &&
        Number.isFinite((v as Entry).fromSeq) &&
        (v as Entry).fromSeq >= 0
      ) {
        const at = typeof (v as Entry).at === 'number' && Number.isFinite((v as Entry).at) ? (v as Entry).at : 0;
        out[k] = { fromSeq: Math.floor((v as Entry).fromSeq), at };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: StoredMap): void {
  try {
    const entries = Object.entries(map);
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => b[1].at - a[1].at);
      entries.length = MAX_ENTRIES;
    }
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* private browsing or full storage — best effort only */
  }
}

export function truncationNoticeKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

export function wasTruncationNoticeDismissed(scopeKey: string, fromSeq: number): boolean {
  const normalized = Number.isFinite(fromSeq) && fromSeq >= 0 ? Math.floor(fromSeq) : 0;
  const entry = readMap()[scopeKey];
  return entry !== undefined && entry.fromSeq >= normalized;
}

export function dismissTruncationNotice(scopeKey: string, fromSeq: number, now = Date.now()): void {
  const normalized = Number.isFinite(fromSeq) && fromSeq >= 0 ? Math.floor(fromSeq) : 0;
  const map = readMap();
  const prev = map[scopeKey];
  map[scopeKey] = {
    fromSeq: prev ? Math.max(prev.fromSeq, normalized) : normalized,
    at: now,
  };
  writeMap(map);
}
