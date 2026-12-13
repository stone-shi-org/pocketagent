import type { NoteVaultEvent } from '@pocketagent/protocol';

/**
 * PA-296: Lightweight in-process event bus forwarding vault SSE file events
 * (from `NotesVaultPage`'s single SSE stream) to mounted `InkNotebookView`
 * instances so external edits, git sync auto-merges, and "Undo this turn" live
 * reload changed `page-NNNN.json` files without opening duplicate SSE streams.
 */

export type VaultInkEventListener = (event: NoteVaultEvent) => void;

const listenersByVault = new Map<string, Set<VaultInkEventListener>>();

export function emitVaultInkEvent(vaultId: string, event: NoteVaultEvent): void {
  const set = listenersByVault.get(vaultId);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try {
      fn(event);
    } catch {
      // Isolate listener errors.
    }
  }
}

export function subscribeVaultInkEvents(
  vaultId: string,
  listener: VaultInkEventListener,
): () => void {
  let set = listenersByVault.get(vaultId);
  if (!set) {
    set = new Set();
    listenersByVault.set(vaultId, set);
  }
  set.add(listener);
  return () => {
    const cur = listenersByVault.get(vaultId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) listenersByVault.delete(vaultId);
  };
}
