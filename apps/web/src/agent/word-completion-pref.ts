/**
 * PA-254: per-browser on/off switch for dictionary word completion.
 * Default on; stored locally because it is a typing preference of the
 * device (a phone may want it off while a desktop keeps it on).
 */

const KEY = 'pocketagent:word-completion';
const EVENT = 'pocketagent:word-completion-changed';

export function readWordCompletionEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

export function writeWordCompletionEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
  } catch {
    /* storage unavailable: the switch just does not persist */
  }
  window.dispatchEvent(new Event(EVENT));
}

export function subscribeWordCompletionEnabled(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener('storage', listener);
  };
}
