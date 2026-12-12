import type {
  CreateNoteAnnotationRequest,
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationMutationResponse,
  NoteAnnotationsListResponse,
  UpdateNoteAnnotationRequest,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { enforceInkLimitsWithReport, type EnforceInkLimitsResult } from './ink-engine.js';

/**
 * PA-285 (Round 1/10 review fixes):
 * Per-note / per-annotation serialized ink save queue with:
 * 1. Strict per-annotation serialization (at most one POST or PATCH in flight
 *    per annotation — and serialized per note sidecar so concurrent ink cards
 *    never clash on `baseVersion` or allow a stale 409 retry to overwrite newer
 *    strokes).
 * 2. Local version tracking + SSE self-echo suppression (`shouldSkipSseRefresh`)
 *    and server-list merging (`mergeServerAnnotations`) so refetches never
 *    clobber unsaved or in-flight strokes.
 * 3. Immediate flush on note change, unmount, and `pagehide` (`keepalive` when
 *    within Chromium's 64 KiB cap) using each entry's captured `vaultId`,
 *    `notePath`, `serverId`, and per-note `baseVersion` — including draining
 *    strokes queued while an initial `POST` is still in flight.
 */

export const INK_SAVE_DEBOUNCE_MS = 420;
/** Keep headroom below Chromium's 64 KiB `fetch(..., { keepalive: true })` body cap. */
export const INK_KEEPALIVE_MAX_BYTES = 60 * 1024;
const MAX_RECENT_LOCAL_VERSIONS = 32;

export interface InkPatchPayload {
  inkData?: NoteAnnotationInkData;
  title?: string | null;
}

export interface InkSaveQueueApi {
  listNoteAnnotations: (vaultId: string, notePath: string) => Promise<NoteAnnotationsListResponse>;
  createNoteAnnotation: (
    vaultId: string,
    body: CreateNoteAnnotationRequest,
    opts?: { keepalive?: boolean },
  ) => Promise<NoteAnnotationMutationResponse>;
  updateNoteAnnotation: (
    vaultId: string,
    annId: string,
    body: UpdateNoteAnnotationRequest,
    opts?: { keepalive?: boolean },
  ) => Promise<NoteAnnotationMutationResponse>;
  deleteNoteAnnotation: (
    vaultId: string,
    annId: string,
    notePath: string,
    baseVersion: string,
  ) => Promise<unknown>;
}

export interface InkSaveQueueCallbacks {
  onCreateSuccess?: (
    vaultId: string,
    notePath: string,
    tempId: string,
    result: NoteAnnotationMutationResponse,
    opts: {
      retried: boolean;
      freshList?: NoteAnnotationsListResponse;
      queuedPatch: InkPatchPayload | null;
      focusOnCreate: boolean;
    },
  ) => void;
  onCreateError?: (vaultId: string, notePath: string, tempId: string, err: unknown) => void;
  onPatchSuccess?: (
    vaultId: string,
    notePath: string,
    result: NoteAnnotationMutationResponse,
    opts: {
      retried: boolean;
      freshList?: NoteAnnotationsListResponse;
      queuedPatch: InkPatchPayload | null;
    },
  ) => void;
  onPatchError?: (vaultId: string, notePath: string, serverId: string, err: unknown) => void;
  onRefetchList?: (vaultId: string, notePath: string, fresh: NoteAnnotationsListResponse) => void;
  onDeferredExternalRefresh?: (vaultId: string, notePath: string) => void;
  onInkLimitsTrimmed?: (report: EnforceInkLimitsResult) => void;
}

export interface EnqueueInkCreateInput {
  vaultId: string;
  notePath: string;
  createKey: string;
  tempId: string;
  optimisticAnnotation: NoteAnnotation;
  requestBody: Omit<CreateNoteAnnotationRequest, 'baseVersion'>;
  focusOnCreate?: boolean;
}

interface InkSaveEntry {
  vaultId: string;
  notePath: string;
  createKey: string;
  serverId: string | null;
  tempId: string | null;
  optimisticAnnotation: NoteAnnotation | null;
  createBody: Omit<CreateNoteAnnotationRequest, 'baseVersion'> | null;
  focusOnCreate: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  inFlightKind: 'create' | 'patch' | null;
  inFlightPatch: InkPatchPayload | null;
  queuedPatch: InkPatchPayload | null;
  flushRequested: boolean;
  cancelled: boolean;
  settleWaiters: Array<() => void>;
}

function makeScopeKey(vaultId: string, notePath: string): string {
  return `${vaultId}\u0000${notePath}`;
}

function mergeInkPatch(
  base: InkPatchPayload | null,
  next: InkPatchPayload | null,
): InkPatchPayload | null {
  if (!base) return next ? { ...next } : null;
  if (!next) return { ...base };
  return {
    ...base,
    ...next,
  };
}

function isVersionConflictError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 409 && (err.code === 'version_conflict' || err.code === '');
  }
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown };
    return rec.status === 409 && rec.code === 'version_conflict';
  }
  return false;
}

function fitsKeepaliveCap(body: unknown): boolean {
  try {
    return new TextEncoder().encode(JSON.stringify(body)).byteLength <= INK_KEEPALIVE_MAX_BYTES;
  } catch {
    return false;
  }
}

export class InkSaveQueue {
  private readonly api: InkSaveQueueApi;
  private readonly callbacks: InkSaveQueueCallbacks;
  private readonly debounceMs: number;
  private readonly entries: InkSaveEntry[] = [];
  private readonly versionByScope = new Map<string, string | null>();
  private readonly recentLocalVersionsByScope = new Map<string, string[]>();
  private readonly scopeInFlightCount = new Map<string, number>();
  private readonly deferredExternalRefreshByScope = new Map<
    string,
    { vaultId: string; notePath: string; eventVersion: string | null | undefined }
  >();

  constructor(
    api: InkSaveQueueApi,
    callbacks: InkSaveQueueCallbacks = {},
    opts?: { debounceMs?: number },
  ) {
    this.api = api;
    this.callbacks = callbacks;
    this.debounceMs = opts?.debounceMs ?? INK_SAVE_DEBOUNCE_MS;
  }

  /** Records the latest known sidecar version for `(vaultId, notePath)`. */
  setKnownVersion(
    vaultId: string,
    notePath: string,
    version: string | null,
    opts?: { localWrite?: boolean },
  ): void {
    const scope = makeScopeKey(vaultId, notePath);
    this.versionByScope.set(scope, version);
    if (opts?.localWrite && version) {
      this.recordLocalVersion(scope, version);
    }
  }

  getKnownVersion(vaultId: string, notePath: string): string | null {
    return this.versionByScope.get(makeScopeKey(vaultId, notePath)) ?? null;
  }

  private recordLocalVersion(scope: string, version: string): void {
    const list = this.recentLocalVersionsByScope.get(scope) ?? [];
    if (!list.includes(version)) {
      list.push(version);
      if (list.length > MAX_RECENT_LOCAL_VERSIONS) {
        list.splice(0, list.length - MAX_RECENT_LOCAL_VERSIONS);
      }
      this.recentLocalVersionsByScope.set(scope, list);
    }
  }

  /**
   * Returns true if an `annotations_changed` SSE event carries a version that
   * matches our current sidecar version or one of our recent local writes.
   */
  shouldSkipSseRefresh(
    vaultId: string,
    notePath: string,
    eventVersion: string | null | undefined,
  ): boolean {
    if (eventVersion === undefined || eventVersion === null) return false;
    const scope = makeScopeKey(vaultId, notePath);
    if (this.versionByScope.get(scope) === eventVersion) return true;
    const recent = this.recentLocalVersionsByScope.get(scope);
    return Boolean(recent && recent.includes(eventVersion));
  }

  /**
   * Returns true if any ink annotation for `(vaultId, notePath)` has a pending
   * debounce timer, queued strokes/title, pending create, or in-flight save.
   */
  hasActiveWorkForScope(vaultId: string, notePath: string): boolean {
    for (const entry of this.entries) {
      if (entry.cancelled) continue;
      if (entry.vaultId !== vaultId || entry.notePath !== notePath) continue;
      if (
        entry.inFlight ||
        entry.timer !== null ||
        entry.queuedPatch !== null ||
        entry.createBody !== null
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * When an SSE `annotations_changed` arrives while ink saves are pending or in
   * flight for `(vaultId, notePath)`, defers the refresh until the queue drains.
   * Returns true if deferred (caller should skip immediate refetch).
   */
  deferSseRefreshIfBusy(
    vaultId: string,
    notePath: string,
    eventVersion: string | null | undefined,
  ): boolean {
    if (!this.hasActiveWorkForScope(vaultId, notePath)) return false;
    const scope = makeScopeKey(vaultId, notePath);
    const existing = this.deferredExternalRefreshByScope.get(scope);
    // If any earlier deferred event had no version, keep null/undefined so we still refresh on drain.
    const nextVersion =
      existing && existing.eventVersion == null ? existing.eventVersion : eventVersion;
    this.deferredExternalRefreshByScope.set(scope, {
      vaultId,
      notePath,
      eventVersion: nextVersion,
    });
    return true;
  }

  isTempId(id: string): boolean {
    return this.entries.some((e) => !e.cancelled && e.tempId === id);
  }

  findEntryForScope(
    vaultId: string,
    notePath: string,
    opts: { serverId?: string | null; tempId?: string | null; createKey?: string | null },
  ): InkSaveEntry | null {
    for (const entry of this.entries) {
      if (entry.cancelled) continue;
      if (entry.vaultId !== vaultId || entry.notePath !== notePath) continue;
      if (opts.serverId && entry.serverId === opts.serverId) return entry;
      if (opts.tempId && entry.tempId === opts.tempId) return entry;
      if (opts.createKey && entry.createKey === opts.createKey) return entry;
    }
    return null;
  }

  /**
   * Merges a server-fetched annotations list with any unsaved / in-flight local
   * ink strokes, titles, or optimistic temp-id creations for `(vaultId, notePath)`
   * so refetches never wipe out local drawing progress.
   */
  mergeServerAnnotations(
    vaultId: string,
    notePath: string,
    serverAnnotations: readonly NoteAnnotation[],
  ): NoteAnnotation[] {
    const overridesById = new Map<string, InkPatchPayload>();
    const pendingTemps: NoteAnnotation[] = [];

    for (const entry of this.entries) {
      if (entry.cancelled) continue;
      if (entry.vaultId !== vaultId || entry.notePath !== notePath) continue;
      const effectivePatch = mergeInkPatch(entry.inFlightPatch, entry.queuedPatch);
      if (entry.serverId) {
        if (effectivePatch) {
          overridesById.set(entry.serverId, effectivePatch);
        }
      } else if (entry.tempId && entry.optimisticAnnotation) {
        const ann = effectivePatch
          ? {
              ...entry.optimisticAnnotation,
              ...(effectivePatch.inkData !== undefined ? { inkData: effectivePatch.inkData } : {}),
              ...(effectivePatch.title !== undefined ? { title: effectivePatch.title } : {}),
            }
          : entry.optimisticAnnotation;
        pendingTemps.push(ann);
      }
    }

    if (overridesById.size === 0 && pendingTemps.length === 0) {
      return [...serverAnnotations];
    }

    const merged = serverAnnotations.map((ann) => {
      const override = overridesById.get(ann.id);
      if (!override) return ann;
      return {
        ...ann,
        ...(override.inkData !== undefined ? { inkData: override.inkData } : {}),
        ...(override.title !== undefined ? { title: override.title } : {}),
      };
    });

    const existingIds = new Set(merged.map((a) => a.id));
    for (const tempAnn of pendingTemps) {
      if (!existingIds.has(tempAnn.id)) {
        merged.push(tempAnn);
      }
    }

    return merged;
  }

  /**
   * Enqueues a new ink annotation creation (or queues strokes onto an already
   * pending/in-flight creation with the same `createKey` or `tempId`).
   */
  enqueueCreate(input: EnqueueInkCreateInput): { tempId: string; reusedExisting: boolean } {
    const existing = this.findEntryForScope(input.vaultId, input.notePath, {
      createKey: input.createKey,
      tempId: input.tempId,
    });
    if (existing) {
      const patch: InkPatchPayload = {
        ...(input.requestBody.inkData ? { inkData: input.requestBody.inkData } : {}),
        ...(input.requestBody.title !== undefined ? { title: input.requestBody.title } : {}),
      };
      if (existing.serverId) {
        this.enqueuePatch(input.vaultId, input.notePath, existing.serverId, patch, input.createKey);
        return { tempId: existing.serverId, reusedExisting: true };
      }
      if (existing.createBody && !existing.inFlight) {
        // Initial POST has not left the wire yet — fold directly into createBody!
        existing.createBody = {
          ...existing.createBody,
          ...(patch.inkData ? { inkData: patch.inkData } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
        };
      } else {
        existing.queuedPatch = mergeInkPatch(existing.queuedPatch, patch);
      }
      if (existing.optimisticAnnotation) {
        existing.optimisticAnnotation = {
          ...existing.optimisticAnnotation,
          ...(patch.inkData ? { inkData: patch.inkData } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
        };
      }
      return { tempId: existing.tempId ?? input.tempId, reusedExisting: true };
    }

    const entry: InkSaveEntry = {
      vaultId: input.vaultId,
      notePath: input.notePath,
      createKey: input.createKey,
      serverId: null,
      tempId: input.tempId,
      optimisticAnnotation: input.optimisticAnnotation,
      createBody: input.requestBody,
      focusOnCreate: Boolean(input.focusOnCreate),
      timer: null,
      inFlight: false,
      inFlightKind: null,
      inFlightPatch: null,
      queuedPatch: null,
      flushRequested: false,
      cancelled: false,
      settleWaiters: [],
    };
    this.entries.push(entry);
    this.pumpScope(makeScopeKey(input.vaultId, input.notePath));
    return { tempId: input.tempId, reusedExisting: false };
  }

  /**
   * Enqueues a debounced ink PATCH for an existing annotation (by `serverId`,
   * `tempId`, or `createKeyAlias`). Never starts a second concurrent request
   * for the same annotation.
   */
  enqueuePatch(
    vaultId: string,
    notePath: string,
    targetId: string,
    patch: InkPatchPayload,
    createKeyAlias?: string,
  ): void {
    let entry = this.findEntryForScope(vaultId, notePath, {
      serverId: targetId,
      tempId: targetId,
      createKey: createKeyAlias ?? null,
    });

    if (entry && !entry.serverId) {
      // Initial POST is still pending or in flight for this temp annotation.
      if (entry.createBody && !entry.inFlight) {
        entry.createBody = {
          ...entry.createBody,
          ...(patch.inkData ? { inkData: patch.inkData } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
        };
      } else {
        entry.queuedPatch = mergeInkPatch(entry.queuedPatch, patch);
      }
      if (entry.optimisticAnnotation) {
        entry.optimisticAnnotation = {
          ...entry.optimisticAnnotation,
          ...(patch.inkData ? { inkData: patch.inkData } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
        };
      }
      return;
    }

    if (!entry) {
      entry = {
        vaultId,
        notePath,
        createKey: createKeyAlias ?? `id:${targetId}`,
        serverId: targetId,
        tempId: null,
        optimisticAnnotation: null,
        createBody: null,
        focusOnCreate: false,
        timer: null,
        inFlight: false,
        inFlightKind: null,
        inFlightPatch: null,
        queuedPatch: null,
        flushRequested: false,
        cancelled: false,
        settleWaiters: [],
      };
      this.entries.push(entry);
    }

    entry.queuedPatch = mergeInkPatch(entry.queuedPatch, patch);

    // Strictly at most one save in flight per annotation: if already in flight,
    // merely keep the latest merged `queuedPatch` to drain once it settles.
    if (entry.inFlight) {
      return;
    }

    if (entry.flushRequested) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      this.pumpScope(makeScopeKey(vaultId, notePath));
      return;
    }

    this.scheduleDebounceTimer(entry);
  }

  private scheduleDebounceTimer(entry: InkSaveEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    const scope = makeScopeKey(entry.vaultId, entry.notePath);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.cancelled || entry.inFlight) return;
      this.pumpScope(scope);
    }, this.debounceMs);
  }

  /**
   * Immediately flushes all pending/debounced ink saves for `(vaultId, notePath)`
   * without discarding queued strokes on in-flight creates or patches.
   */
  flushScope(vaultId: string, notePath: string, opts?: { keepalive?: boolean }): void {
    const scope = makeScopeKey(vaultId, notePath);
    let touched = false;
    for (const entry of this.entries) {
      if (entry.cancelled) continue;
      if (entry.vaultId !== vaultId || entry.notePath !== notePath) continue;
      if (
        entry.timer !== null ||
        entry.queuedPatch !== null ||
        entry.createBody !== null ||
        entry.inFlight
      ) {
        entry.flushRequested = true;
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        touched = true;
      }
    }
    if (!touched) return;

    if (opts?.keepalive) {
      this.dispatchKeepaliveForScope(vaultId, notePath);
      return;
    }

    this.pumpScope(scope);
  }

  /** Flushes all scopes (used on unmount and `pagehide`). */
  flushAll(opts?: { keepalive?: boolean }): void {
    const scopes = new Map<string, { vaultId: string; notePath: string }>();
    for (const entry of this.entries) {
      if (entry.cancelled) continue;
      const scope = makeScopeKey(entry.vaultId, entry.notePath);
      if (!scopes.has(scope)) {
        scopes.set(scope, { vaultId: entry.vaultId, notePath: entry.notePath });
      }
    }
    for (const { vaultId, notePath } of scopes.values()) {
      this.flushScope(vaultId, notePath, opts);
    }
  }

  /**
   * Best-effort `pagehide` flush: dispatches any ready pending saves right now
   * with `keepalive: true` (when the payload fits under 60 KiB) so strokes drawn
   * right before tab close or app backgrounding survive unload.
   */
  private dispatchKeepaliveForScope(vaultId: string, notePath: string): void {
    const scope = makeScopeKey(vaultId, notePath);
    for (const entry of this.entries) {
      if (entry.cancelled || entry.inFlight) continue;
      if (entry.vaultId !== vaultId || entry.notePath !== notePath) continue;
      if (entry.createBody) {
        void this.runEntryCreate(entry, scope, true);
      } else if (entry.serverId && entry.queuedPatch) {
        void this.runEntryPatch(entry, scope, true);
      }
    }
  }

  /**
   * Cancels pending ink saves for an annotation that is being explicitly deleted.
   * Returns `wasTemp` if the annotation had not yet received a server id, and a
   * `waitForInFlight` promise so callers can wait for any active PATCH to settle
   * before issuing DELETE.
   */
  cancelAnnotation(
    vaultId: string,
    notePath: string,
    annId: string,
  ): { wasTemp: boolean; waitForInFlight: Promise<void> } {
    const entry = this.findEntryForScope(vaultId, notePath, {
      serverId: annId,
      tempId: annId,
    });
    if (!entry) {
      return { wasTemp: false, waitForInFlight: Promise.resolve() };
    }

    const wasTemp = entry.tempId === annId && entry.serverId === null;
    entry.cancelled = true;
    entry.queuedPatch = null;
    entry.createBody = null;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (!entry.inFlight) {
      this.removeEntry(entry);
      return { wasTemp, waitForInFlight: Promise.resolve() };
    }

    const waitForInFlight = new Promise<void>((resolve) => {
      entry.settleWaiters.push(resolve);
    });
    return { wasTemp, waitForInFlight };
  }

  /** Waits until all currently queued and in-flight work for all scopes settles (useful in tests). */
  async waitForIdle(): Promise<void> {
    for (;;) {
      const active = this.entries.filter(
        (e) =>
          !e.cancelled &&
          (e.inFlight || e.createBody !== null || (e.queuedPatch !== null && e.timer === null)),
      );
      if (active.length === 0) return;
      const inFlightEntry = active.find((e) => e.inFlight);
      if (!inFlightEntry) {
        // Pump any unstarted ready scopes
        for (const e of active) {
          this.pumpScope(makeScopeKey(e.vaultId, e.notePath));
        }
        await Promise.resolve();
        continue;
      }
      await new Promise<void>((resolve) => {
        inFlightEntry.settleWaiters.push(resolve);
      });
    }
  }

  private removeEntry(entry: InkSaveEntry): void {
    const idx = this.entries.indexOf(entry);
    if (idx !== -1) {
      this.entries.splice(idx, 1);
    }
  }

  private resolveSettleWaiters(entry: InkSaveEntry): void {
    const waiters = entry.settleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private isEntryReadyToDispatch(entry: InkSaveEntry): boolean {
    if (entry.cancelled || entry.inFlight) return false;
    if (entry.createBody !== null) return true;
    if (entry.serverId !== null && entry.queuedPatch !== null) {
      return entry.timer === null || entry.flushRequested;
    }
    return false;
  }

  private pruneIdleEntriesAndCheckDeferredRefresh(scope: string): void {
    let vaultId: string | null = null;
    let notePath: string | null = null;

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (makeScopeKey(e.vaultId, e.notePath) !== scope) continue;
      vaultId = e.vaultId;
      notePath = e.notePath;
      if (
        e.cancelled ||
        (!e.inFlight && e.timer === null && e.queuedPatch === null && e.createBody === null)
      ) {
        this.entries.splice(i, 1);
      }
    }

    const deferred = this.deferredExternalRefreshByScope.get(scope);
    if (!deferred) return;

    const targetVault = vaultId ?? deferred.vaultId;
    const targetPath = notePath ?? deferred.notePath;
    if (this.hasActiveWorkForScope(targetVault, targetPath)) return;

    this.deferredExternalRefreshByScope.delete(scope);
    if (this.shouldSkipSseRefresh(targetVault, targetPath, deferred.eventVersion)) {
      return;
    }
    this.callbacks.onDeferredExternalRefresh?.(targetVault, targetPath);
  }

  private isScopeInFlight(scope: string): boolean {
    return (this.scopeInFlightCount.get(scope) ?? 0) > 0;
  }

  private enterScopeInFlight(scope: string): void {
    this.scopeInFlightCount.set(scope, (this.scopeInFlightCount.get(scope) ?? 0) + 1);
  }

  private leaveScopeInFlight(scope: string): void {
    const next = (this.scopeInFlightCount.get(scope) ?? 1) - 1;
    if (next <= 0) {
      this.scopeInFlightCount.delete(scope);
    } else {
      this.scopeInFlightCount.set(scope, next);
    }
  }

  private pumpScope(scope: string): void {
    if (this.isScopeInFlight(scope)) return;

    const nextEntry = this.entries.find(
      (e) => makeScopeKey(e.vaultId, e.notePath) === scope && this.isEntryReadyToDispatch(e),
    );
    if (!nextEntry) {
      this.pruneIdleEntriesAndCheckDeferredRefresh(scope);
      return;
    }

    if (nextEntry.timer !== null) {
      clearTimeout(nextEntry.timer);
      nextEntry.timer = null;
    }

    if (nextEntry.createBody !== null) {
      void this.runEntryCreate(nextEntry, scope, false);
    } else if (nextEntry.serverId !== null && nextEntry.queuedPatch !== null) {
      void this.runEntryPatch(nextEntry, scope, false);
    }
  }

  private sanitizePatch(patch: InkPatchPayload): InkPatchPayload {
    if (!patch.inkData) return patch;
    const report = enforceInkLimitsWithReport(patch.inkData);
    if (report.droppedStrokeCount > 0) {
      this.callbacks.onInkLimitsTrimmed?.(report);
    }
    return {
      ...patch,
      inkData: report.inkData,
    };
  }

  private async runEntryCreate(
    entry: InkSaveEntry,
    scope: string,
    preferKeepalive: boolean,
  ): Promise<void> {
    const createBody = entry.createBody;
    if (!createBody) return;
    entry.createBody = null;
    entry.inFlight = true;
    entry.inFlightKind = 'create';
    this.enterScopeInFlight(scope);

    const tempId = entry.tempId!;
    const { vaultId, notePath } = entry;
    let bodyToSend: Omit<CreateNoteAnnotationRequest, 'baseVersion'> = createBody;
    if (bodyToSend.inkData) {
      const report = enforceInkLimitsWithReport(bodyToSend.inkData);
      if (report.droppedStrokeCount > 0) {
        this.callbacks.onInkLimitsTrimmed?.(report);
      }
      bodyToSend = { ...bodyToSend, inkData: report.inkData };
    }

    try {
      let retried = false;
      let freshList: NoteAnnotationsListResponse | undefined;
      let result: NoteAnnotationMutationResponse;

      const sendOnce = (baseVersion: string | null): Promise<NoteAnnotationMutationResponse> => {
        const reqBody: CreateNoteAnnotationRequest = { ...bodyToSend, baseVersion };
        const useKeepalive = preferKeepalive && fitsKeepaliveCap(reqBody);
        return this.api.createNoteAnnotation(
          vaultId,
          reqBody,
          useKeepalive ? { keepalive: true } : undefined,
        );
      };

      try {
        result = await sendOnce(this.versionByScope.get(scope) ?? null);
      } catch (err) {
        if (!isVersionConflictError(err) || preferKeepalive) {
          throw err;
        }
        freshList = await this.api.listNoteAnnotations(vaultId, notePath);
        this.setKnownVersion(vaultId, notePath, freshList.version);
        this.callbacks.onRefetchList?.(vaultId, notePath, freshList);
        if (freshList.state === 'invalid') {
          throw new Error(freshList.error || "Annotations file can't be read; not modified.");
        }
        if (entry.cancelled) return;
        // Fold any strokes queued before retry directly into the POST body!
        if (entry.queuedPatch) {
          const folded = this.sanitizePatch(entry.queuedPatch);
          entry.queuedPatch = null;
          bodyToSend = {
            ...bodyToSend,
            ...(folded.inkData ? { inkData: folded.inkData } : {}),
            ...(folded.title !== undefined ? { title: folded.title } : {}),
          };
        }
        retried = true;
        result = await sendOnce(freshList.version);
      }

      this.setKnownVersion(vaultId, notePath, result.version, { localWrite: true });
      entry.serverId = result.annotation.id;
      entry.tempId = null;
      entry.optimisticAnnotation = null;

      if (entry.cancelled) {
        // User deleted the optimistic card while POST was in flight; clean up on server.
        try {
          const delRes = (await this.api.deleteNoteAnnotation(
            vaultId,
            result.annotation.id,
            notePath,
            result.version,
          )) as { version?: string | null } | undefined;
          if (delRes && typeof delRes.version === 'string') {
            this.setKnownVersion(vaultId, notePath, delRes.version, { localWrite: true });
          }
        } catch {
          // Best-effort cleanup of cancelled optimistic create.
        }
        return;
      }

      this.callbacks.onCreateSuccess?.(vaultId, notePath, tempId, result, {
        retried,
        freshList,
        queuedPatch: entry.queuedPatch,
        focusOnCreate: entry.focusOnCreate,
      });
    } catch (err) {
      entry.cancelled = true;
      entry.queuedPatch = null;
      this.callbacks.onCreateError?.(vaultId, notePath, tempId, err);
    } finally {
      entry.inFlight = false;
      entry.inFlightKind = null;
      entry.inFlightPatch = null;
      this.resolveSettleWaiters(entry);
      this.leaveScopeInFlight(scope);

      // If strokes/title were queued while POST was in flight, ensure they are sent!
      if (!entry.cancelled && entry.serverId && entry.queuedPatch) {
        if (!entry.flushRequested && entry.timer === null) {
          this.scheduleDebounceTimer(entry);
        }
      }
      this.pumpScope(scope);
    }
  }

  private async runEntryPatch(
    entry: InkSaveEntry,
    scope: string,
    preferKeepalive: boolean,
  ): Promise<void> {
    const serverId = entry.serverId;
    const rawPatch = entry.queuedPatch;
    if (!serverId || !rawPatch) return;

    let payload = this.sanitizePatch(rawPatch);
    entry.queuedPatch = null;
    entry.inFlight = true;
    entry.inFlightKind = 'patch';
    entry.inFlightPatch = payload;
    this.enterScopeInFlight(scope);

    const { vaultId, notePath } = entry;

    try {
      let retried = false;
      let freshList: NoteAnnotationsListResponse | undefined;
      let result: NoteAnnotationMutationResponse;

      const sendOnce = (
        baseVersion: string,
        patchToSend: InkPatchPayload,
      ): Promise<NoteAnnotationMutationResponse> => {
        const reqBody: UpdateNoteAnnotationRequest = {
          path: notePath,
          baseVersion,
          ...(patchToSend.inkData !== undefined ? { inkData: patchToSend.inkData } : {}),
          ...(patchToSend.title !== undefined ? { title: patchToSend.title } : {}),
        };
        const useKeepalive = preferKeepalive && fitsKeepaliveCap(reqBody);
        return this.api.updateNoteAnnotation(
          vaultId,
          serverId,
          reqBody,
          useKeepalive ? { keepalive: true } : undefined,
        );
      };

      let baseVersion = this.versionByScope.get(scope) ?? null;
      if (!baseVersion && !preferKeepalive) {
        freshList = await this.api.listNoteAnnotations(vaultId, notePath);
        this.setKnownVersion(vaultId, notePath, freshList.version);
        this.callbacks.onRefetchList?.(vaultId, notePath, freshList);
        baseVersion = freshList.version;
      }
      if (!baseVersion) {
        throw new Error('Missing sidecar version.');
      }

      try {
        result = await sendOnce(baseVersion, payload);
      } catch (err) {
        if (!isVersionConflictError(err) || preferKeepalive) {
          throw err;
        }
        freshList = await this.api.listNoteAnnotations(vaultId, notePath);
        this.setKnownVersion(vaultId, notePath, freshList.version);
        this.callbacks.onRefetchList?.(vaultId, notePath, freshList);
        if (freshList.state === 'invalid') {
          throw new Error(freshList.error || "Annotations file can't be read; not modified.");
        }
        if (entry.cancelled || !freshList.version) return;
        if (!freshList.annotations.some((a) => a.id === serverId)) {
          throw new Error('This annotation was removed or modified elsewhere.');
        }
        // Absorb any newer strokes/title queued while the conflicted attempt was in flight
        // so the retry ALWAYS writes the latest state, never a stale snapshot.
        if (entry.queuedPatch) {
          payload = this.sanitizePatch(mergeInkPatch(payload, entry.queuedPatch)!);
          entry.queuedPatch = null;
          entry.inFlightPatch = payload;
        }
        retried = true;
        result = await sendOnce(freshList.version, payload);
      }

      this.setKnownVersion(vaultId, notePath, result.version, { localWrite: true });
      this.callbacks.onPatchSuccess?.(vaultId, notePath, result, {
        retried,
        freshList,
        queuedPatch: entry.queuedPatch,
      });
    } catch (err) {
      if (!entry.cancelled) {
        this.callbacks.onPatchError?.(vaultId, notePath, serverId, err);
      }
    } finally {
      entry.inFlight = false;
      entry.inFlightKind = null;
      entry.inFlightPatch = null;
      this.resolveSettleWaiters(entry);
      this.leaveScopeInFlight(scope);

      // Drain any strokes/title queued while this PATCH was in flight.
      if (!entry.cancelled && entry.serverId && entry.queuedPatch) {
        if (!entry.flushRequested && entry.timer === null) {
          this.scheduleDebounceTimer(entry);
        }
      }
      this.pumpScope(scope);
    }
  }
}
