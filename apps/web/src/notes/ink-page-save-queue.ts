import {
  mergeInkNotebookPages,
  serializeInkNotebookPage,
  type InkNotebookPageData,
  type InkNotebookPageReadResponse,
  type SaveInkNotebookPageRequest,
  type SaveInkNotebookPageResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { enforceNotebookPageLimits } from './ink-notebook-engine.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Per-page serialized & debounced save
 * queue for `<notebook>.ink/page-NNNN.json`.
 *
 * Guarantees:
 * - At most one `PUT /api/notes/vaults/:id/notebooks/page` in flight per page.
 * - Tracks `baseVersion` (`string | null`) and suppresses self-echo SSE events.
 * - On `409 version_conflict`, fetches the latest page from the server, merges
 *   local and remote strokes deterministically via `mergeInkNotebookPages`, and
 *   retries once cleanly — or surfaces an explicit error if the remote file is
 *   corrupt/invalid (never silently overwriting).
 * - Flushes dirty pages on unmount or `pagehide` (`keepalive: true` when <= 60 KiB).
 */

export const NOTEBOOK_PAGE_SAVE_DEBOUNCE_MS = 450;
export const NOTEBOOK_KEEPALIVE_MAX_BYTES = 60 * 1024;
const MAX_RECENT_LOCAL_VERSIONS = 24;

export interface InkPageSaveQueueApi {
  readInkNotebookPage: (
    vaultId: string,
    notebookPath: string,
    page: number,
    opts?: { pageKey?: string },
  ) => Promise<InkNotebookPageReadResponse>;
  saveInkNotebookPage: (
    vaultId: string,
    body: SaveInkNotebookPageRequest,
    opts?: { keepalive?: boolean },
  ) => Promise<SaveInkNotebookPageResponse>;
}

export interface InkPageSaveQueueCallbacks {
  onSaveStart?: (page: number, pageKey?: string) => void;
  onSaveSuccess?: (page: number, result: SaveInkNotebookPageResponse, mergedOnConflict: boolean) => void;
  onSaveError?: (page: number, err: unknown, pageKey?: string) => void;
}

interface PageQueueEntry {
  key: string;
  page: number;
  pageKey?: string;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  queuedData: InkNotebookPageData | null;
  flushRequested: boolean;
  settleWaiters: Array<() => void>;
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
    return new TextEncoder().encode(JSON.stringify(body)).byteLength <= NOTEBOOK_KEEPALIVE_MAX_BYTES;
  } catch {
    return false;
  }
}

export class InkPageSaveQueue {
  private readonly api: InkPageSaveQueueApi;
  private readonly vaultId: string;
  private readonly notebookPath: string;
  private readonly callbacks: InkPageSaveQueueCallbacks;
  private readonly debounceMs: number;
  private readonly entries = new Map<string, PageQueueEntry>();
  private readonly versionByPage = new Map<string, string | null>();
  private readonly recentLocalVersionsByPage = new Map<string, string[]>();
  private disposed = false;

  constructor(opts: {
    api: InkPageSaveQueueApi;
    vaultId: string;
    notebookPath: string;
    callbacks?: InkPageSaveQueueCallbacks;
    debounceMs?: number;
  }) {
    this.api = opts.api;
    this.vaultId = opts.vaultId;
    this.notebookPath = opts.notebookPath;
    this.callbacks = opts.callbacks ?? {};
    this.debounceMs = opts.debounceMs ?? NOTEBOOK_PAGE_SAVE_DEBOUNCE_MS;
  }

  private normalizeKey(pageOrKey: number | string): string {
    return typeof pageOrKey === 'string' ? pageOrKey : String(pageOrKey);
  }

  setKnownVersion(
    pageOrKey: number | string,
    version: string | null,
    opts?: { localWrite?: boolean },
  ): void {
    const key = this.normalizeKey(pageOrKey);
    this.versionByPage.set(key, version);
    if (opts?.localWrite && version) {
      const list = this.recentLocalVersionsByPage.get(key) ?? [];
      if (!list.includes(version)) {
        list.push(version);
        if (list.length > MAX_RECENT_LOCAL_VERSIONS) {
          list.splice(0, list.length - MAX_RECENT_LOCAL_VERSIONS);
        }
        this.recentLocalVersionsByPage.set(key, list);
      }
    }
  }

  getKnownVersion(pageOrKey: number | string): string | null {
    return this.versionByPage.get(this.normalizeKey(pageOrKey)) ?? null;
  }

  shouldSkipSseRefresh(pageOrKey: number | string, eventVersion: string | null | undefined): boolean {
    if (!eventVersion) return false;
    const key = this.normalizeKey(pageOrKey);
    if (this.versionByPage.get(key) === eventVersion) return true;
    const recent = this.recentLocalVersionsByPage.get(key);
    return Boolean(recent && recent.includes(eventVersion));
  }

  hasPendingWork(pageOrKey?: number | string): boolean {
    if (pageOrKey !== undefined) {
      const e = this.entries.get(this.normalizeKey(pageOrKey));
      return Boolean(e && (e.inFlight || e.timer !== null || e.queuedData !== null));
    }
    for (const e of this.entries.values()) {
      if (e.inFlight || e.timer !== null || e.queuedData !== null) return true;
    }
    return false;
  }

  enqueueSave(page: number, data: InkNotebookPageData, pageKey?: string): void {
    if (this.disposed) return;
    const key = pageKey ?? data.pageKey ?? String(page);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        key,
        page,
        ...(pageKey ?? data.pageKey ? { pageKey: pageKey ?? data.pageKey } : {}),
        timer: null,
        inFlight: false,
        queuedData: null,
        flushRequested: false,
        settleWaiters: [],
      };
      this.entries.set(key, entry);
    }
    entry.queuedData = data;
    if (entry.inFlight) return;
    if (entry.flushRequested) {
      this.clearTimer(entry);
      void this.runSave(entry, false);
      return;
    }
    this.clearTimer(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.inFlight && entry.queuedData) {
        void this.runSave(entry, false);
      }
    }, this.debounceMs);
  }

  flushAll(opts?: { keepalive?: boolean }): void {
    for (const entry of this.entries.values()) {
      if (entry.timer !== null || entry.queuedData !== null || entry.inFlight) {
        entry.flushRequested = true;
        this.clearTimer(entry);
        if (!entry.inFlight && entry.queuedData) {
          void this.runSave(entry, Boolean(opts?.keepalive));
        }
      }
    }
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      const active = [...this.entries.values()].find(
        (e) => e.inFlight || e.queuedData !== null || e.timer !== null,
      );
      if (!active) return;
      if (!active.inFlight && active.queuedData && active.timer === null) {
        void this.runSave(active, false);
      }
      await new Promise<void>((resolve) => {
        active.settleWaiters.push(resolve);
      });
    }
  }

  dispose(opts?: { flushKeepalive?: boolean }): void {
    if (opts?.flushKeepalive) {
      this.flushAll({ keepalive: true });
    }
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
    }
  }

  private clearTimer(entry: PageQueueEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private notifyWaiters(entry: PageQueueEntry): void {
    const waiters = entry.settleWaiters.splice(0);
    for (const w of waiters) w();
  }

  private async runSave(entry: PageQueueEntry, preferKeepalive: boolean): Promise<void> {
    const rawData = entry.queuedData;
    if (!rawData) {
      entry.flushRequested = false;
      this.notifyWaiters(entry);
      return;
    }
    entry.queuedData = null;
    entry.inFlight = true;
    this.callbacks.onSaveStart?.(entry.page, entry.pageKey);

    const limited = enforceNotebookPageLimits(rawData).page;

    try {
      const sendOnce = (
        baseVersion: string | null,
        payloadData: InkNotebookPageData,
      ): Promise<SaveInkNotebookPageResponse> => {
        const body: SaveInkNotebookPageRequest = {
          path: this.notebookPath,
          page: entry.page,
          ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
          baseVersion,
          data: payloadData,
        };
        const useKeepalive = preferKeepalive && fitsKeepaliveCap(body);
        return this.api.saveInkNotebookPage(
          this.vaultId,
          body,
          useKeepalive ? { keepalive: true } : undefined,
        );
      };

      let mergedOnConflict = false;
      let result: SaveInkNotebookPageResponse;
      try {
        result = await sendOnce(this.versionByPage.get(entry.key) ?? null, limited);
      } catch (err) {
        if (!isVersionConflictError(err) || preferKeepalive) {
          throw err;
        }
        // Re-fetch latest disk version and merge strokes by ID cleanly.
        const fresh = await this.api.readInkNotebookPage(
          this.vaultId,
          this.notebookPath,
          entry.page,
          entry.pageKey ? { pageKey: entry.pageKey } : undefined,
        );
        if (fresh.state === 'invalid') {
          throw new Error(fresh.error || 'Page file on disk is invalid; local edits were not saved.');
        }
        this.setKnownVersion(entry.key, fresh.version);

        const latestLocal = entry.queuedData ? enforceNotebookPageLimits(entry.queuedData).page : limited;
        entry.queuedData = null;

        let nextData = latestLocal;
        if (fresh.exists && fresh.data) {
          const merged = mergeInkNotebookPages({
            oursRaw: serializeInkNotebookPage(latestLocal),
            theirsRaw: serializeInkNotebookPage(fresh.data),
            baseRaw: null,
            nowMs: Date.now(),
          });
          if (!merged.ok) {
            throw new Error(`Could not merge concurrent edits on page ${entry.key}: ${merged.reason}`);
          }
          nextData = merged.page;
          mergedOnConflict = true;
        }
        result = await sendOnce(fresh.version, nextData);
      }

      this.setKnownVersion(entry.key, result.version, { localWrite: true });
      entry.inFlight = false;
      this.callbacks.onSaveSuccess?.(entry.page, result, mergedOnConflict);
    } catch (err) {
      entry.inFlight = false;
      this.callbacks.onSaveError?.(entry.page, err, entry.pageKey);
    } finally {
      entry.inFlight = false;
      if (entry.queuedData && !this.disposed) {
        if (entry.flushRequested) {
          void this.runSave(entry, preferKeepalive);
        } else {
          this.clearTimer(entry);
          entry.timer = setTimeout(() => {
            entry.timer = null;
            if (!entry.inFlight && entry.queuedData) {
              void this.runSave(entry, false);
            }
          }, this.debounceMs);
        }
      } else {
        entry.flushRequested = false;
        this.notifyWaiters(entry);
      }
    }
  }
}
