/**
 * Persisted line-wrap preference for code blocks in Notes (Read/View mode and
 * Live Preview mode). Stored in `localStorage` with live in-window and
 * cross-tab/breakout sync so toggling wrap on one code block immediately keeps
 * all code blocks and split panes in sync.
 */

export const CODE_WRAP_PREF_STORAGE_KEY = 'pocketagent:note-code-wrap:v1';
export const DEFAULT_CODE_WRAP_PREF = false;

export function parseCodeWrapPref(raw: string | null | undefined): boolean {
  if (!raw) return DEFAULT_CODE_WRAP_PREF;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1') return true;
  if (trimmed === 'false' || trimmed === '0') return false;
  return DEFAULT_CODE_WRAP_PREF;
}

export function loadCodeWrapPref(): boolean {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_CODE_WRAP_PREF;
    return parseCodeWrapPref(localStorage.getItem(CODE_WRAP_PREF_STORAGE_KEY));
  } catch {
    return DEFAULT_CODE_WRAP_PREF;
  }
}

type CodeWrapListener = (wrapped: boolean) => void;
const listeners = new Set<CodeWrapListener>();

function notifyListeners(wrapped: boolean): void {
  for (const listener of listeners) {
    listener(wrapped);
  }
}

export function saveCodeWrapPref(wrapped: boolean): boolean {
  const normalized = Boolean(wrapped);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CODE_WRAP_PREF_STORAGE_KEY, normalized ? 'true' : 'false');
    }
  } catch {
    // Ignore quota / private-mode storage errors.
  }
  notifyListeners(normalized);
  return normalized;
}

export function toggleCodeWrapPref(current?: boolean): boolean {
  const base = current === undefined ? loadCodeWrapPref() : Boolean(current);
  return saveCodeWrapPref(!base);
}

export function subscribeCodeWrapPref(listener: CodeWrapListener): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent): void => {
    if (e.key === CODE_WRAP_PREF_STORAGE_KEY) {
      listener(parseCodeWrapPref(e.newValue));
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', onStorage);
    }
  };
}
