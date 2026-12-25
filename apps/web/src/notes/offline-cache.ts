import type { LearningNoteContext, NoteDocumentResponse } from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';
import {
  MAX_OFFLINE_NOTE_PAYLOAD_BYTES,
  isValidSpotlightServerId,
  nativeBridge,
  normalizeSafeOfflineNotePath,
  sanitizeOfflineNotePayload,
  type NativeOfflineNoteSyncPayload,
} from '../native-bridge.js';

/**
 * PA-352: Pushes recently opened Markdown notes and Knowledge Studio lesson
 * metadata to the native iOS/iPadOS opt-in `OfflineNotesCache` via
 * `syncOfflineNote`.
 *
 * Invariants:
 * - Strict zero-overhead no-op in regular browsers when
 *   `nativeBridge.capabilities.offlineNotes` is `false`.
 * - Strictly Markdown notes & Knowledge Studio lesson metadata only — NEVER
 *   terminal logs, chat transcripts, or secrets.
 * - Native side ignores all calls while the opt-in toggle is OFF or App Lock
 *   is active; listens to `pocketagent:native-offline-notes-resync` (ref-counted,
 *   StrictMode-safe) so toggling caching ON or unlocking App Lock immediately
 *   pushes the currently open note.
 */

let lastSyncedSignature: string | null = null;
const resyncCallbacks = new Set<() => void>();
let activeResyncUnsub: (() => void) | null = null;
let resyncRefCount = 0;

function handleOfflineNotesResyncEvent(): void {
  resetOfflineNotesSyncState();
  for (const cb of [...resyncCallbacks]) {
    cb();
  }
}

function retainOfflineNotesResyncListener(): () => void {
  if (!nativeBridge.capabilities.offlineNotes) return () => {};
  if (resyncRefCount === 0) {
    activeResyncUnsub = nativeBridge.onOfflineNotesResync(handleOfflineNotesResyncEvent);
  }
  resyncRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    resyncRefCount = Math.max(0, resyncRefCount - 1);
    if (resyncRefCount === 0 && activeResyncUnsub) {
      activeResyncUnsub();
      activeResyncUnsub = null;
    }
  };
}

function deriveNoteTitle(
  path: string,
  learningContext?: LearningNoteContext | null,
  explicitTitle?: string | null,
): string {
  const fromExplicit = explicitTitle?.trim();
  if (fromExplicit) return fromExplicit;
  const fromLearning = learningContext?.title?.trim();
  if (fromLearning) return fromLearning;
  const clean = path.replace(/\\/g, '/').trim();
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  return base.replace(/\.markdown$/i, '').replace(/\.md$/i, '').trim() || base;
}

export interface BuildOfflineNoteSyncInput {
  readonly serverId?: string | null;
  readonly hostId?: string | null;
  readonly vaultId: string;
  readonly vaultName?: string | null;
  readonly doc: Pick<
    NoteDocumentResponse,
    'path' | 'content' | 'version' | 'mtimeMs' | 'lastUpdatedAt'
  >;
  readonly learningContext?: LearningNoteContext | null;
  readonly explicitTitle?: string | null;
  readonly maxPayloadBytes?: number;
}

export function buildOfflineNoteSyncPayload(
  input: BuildOfflineNoteSyncInput,
): NativeOfflineNoteSyncPayload | null {
  const safePath = normalizeSafeOfflineNotePath(input.doc.path);
  if (!safePath) return null;

  const resolvedServerId = (input.serverId ?? nativeBridge.serverId ?? DEFAULT_HOST_ID).trim();
  if (!resolvedServerId || !isValidSpotlightServerId(resolvedServerId)) return null;

  const lc =
    input.learningContext && input.learningContext.path === input.doc.path
      ? input.learningContext
      : null;

  const normalizedHostId =
    input.hostId && input.hostId !== DEFAULT_HOST_ID ? input.hostId.trim() : undefined;

  const title = deriveNoteTitle(safePath, lc, input.explicitTitle);

  return sanitizeOfflineNotePayload(
    {
      serverId: resolvedServerId,
      ...(normalizedHostId ? { hostId: normalizedHostId } : {}),
      vaultId: input.vaultId,
      ...(input.vaultName ? { vaultName: input.vaultName } : {}),
      path: safePath,
      title,
      markdown: input.doc.content,
      ...(input.doc.version ? { version: input.doc.version } : {}),
      ...(lc && typeof lc.mastery === 'number' ? { mastery: lc.mastery } : {}),
      ...(lc?.lastReviewed ? { lastReviewed: lc.lastReviewed } : {}),
      ...(lc?.nextReview ? { nextReview: lc.nextReview } : {}),
      ...(lc?.track ? { track: lc.track } : {}),
      ...(lc?.trackTitle ? { trackTitle: lc.trackTitle } : {}),
      updatedAt: input.doc.lastUpdatedAt ?? input.doc.mtimeMs ?? Date.now(),
    },
    input.maxPayloadBytes ?? MAX_OFFLINE_NOTE_PAYLOAD_BYTES,
  );
}

export function syncNativeOfflineNote(input: BuildOfflineNoteSyncInput): boolean {
  if (!nativeBridge.capabilities.offlineNotes) return false;
  const payload = buildOfflineNoteSyncPayload(input);
  if (!payload) return false;
  const signature = JSON.stringify(payload);
  if (signature === lastSyncedSignature) return false;
  lastSyncedSignature = signature;
  nativeBridge.syncOfflineNote(payload);
  return true;
}

export function installOfflineNotesResyncReset(): () => void {
  return retainOfflineNotesResyncListener();
}

export function subscribeOfflineNotesResync(onResync: () => void): () => void {
  if (!nativeBridge.capabilities.offlineNotes) return () => {};
  resyncCallbacks.add(onResync);
  const release = retainOfflineNotesResyncListener();
  return () => {
    resyncCallbacks.delete(onResync);
    release();
  };
}

export function resetOfflineNotesSyncState(): void {
  lastSyncedSignature = null;
}
