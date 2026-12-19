/**
 * PA-310: Persisted per-browser on/off preference for inline ghost-text
 * autocomplete in the Markdown note editor (`CodeMirrorNoteEditor`).
 *
 * Defaults to `true` because Phase 1 runs strictly locally in the browser with
 * zero network traffic while typing (aside from the existing lazy-loaded
 * bundled English word list). Kept free of CodeMirror imports so Settings and
 * phone bundles never pull in CodeMirror.
 */

export const NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY = 'pocketagent:note-inline-completion:v1';
export const DEFAULT_NOTE_INLINE_COMPLETION_PREF = true;

export function parseNoteInlineCompletionPref(raw: string | null | undefined): boolean {
  if (!raw) return DEFAULT_NOTE_INLINE_COMPLETION_PREF;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true' || trimmed === '1' || trimmed === 'on') return true;
  if (trimmed === 'false' || trimmed === '0' || trimmed === 'off') return false;
  return DEFAULT_NOTE_INLINE_COMPLETION_PREF;
}

export function loadNoteInlineCompletionPref(): boolean {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_NOTE_INLINE_COMPLETION_PREF;
    return parseNoteInlineCompletionPref(
      localStorage.getItem(NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY),
    );
  } catch {
    return DEFAULT_NOTE_INLINE_COMPLETION_PREF;
  }
}

type NoteInlineCompletionListener = (enabled: boolean) => void;
const listeners = new Set<NoteInlineCompletionListener>();

function notifyListeners(enabled: boolean): void {
  for (const listener of listeners) {
    listener(enabled);
  }
}

export function saveNoteInlineCompletionPref(enabled: boolean): boolean {
  const normalized = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY, normalized ? 'true' : 'false');
    }
  } catch {
    // Ignore quota / private-mode storage errors.
  }
  notifyListeners(normalized);
  return normalized;
}

export function toggleNoteInlineCompletionPref(current?: boolean): boolean {
  const base = current === undefined ? loadNoteInlineCompletionPref() : Boolean(current);
  return saveNoteInlineCompletionPref(!base);
}

export function subscribeNoteInlineCompletionPref(
  listener: NoteInlineCompletionListener,
): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent): void => {
    if (e.key === NOTE_INLINE_COMPLETION_PREF_STORAGE_KEY) {
      listener(parseNoteInlineCompletionPref(e.newValue));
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
