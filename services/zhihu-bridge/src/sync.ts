import crypto from 'node:crypto';
import type { Page, Response as PlaywrightResponse } from 'playwright-core';
import type { BridgeBrowserManager } from './browser.js';
import type { BridgeLogger } from './config.js';
import type { BridgeDatabase, CollectionInput, MediaRef, NormalizedItemRecord } from './db.js';
import {
  normalizeZhihuItem,
  type RawZhihuCollectionEntry,
} from './normalizer.js';

export type AuthRequiredReason =
  | 'login_redirect'
  | 'http_401'
  | 'http_403'
  | 'verification_challenge';

export class AuthRequiredError extends Error {
  override readonly name = 'AuthRequiredError';

  constructor(
    readonly reason: AuthRequiredReason,
    message?: string,
  ) {
    super(message ?? `Zhihu authentication required (${reason})`);
  }
}

export class SyncFetchError extends Error {
  override readonly name = 'SyncFetchError';
}

export interface CollectionPageResult {
  items: RawZhihuCollectionEntry[];
  isEnd: boolean;
  nextOffset: number;
  totalCount?: number;
}

export interface ZhihuDataSource {
  fetchCollections(): Promise<CollectionInput[]>;
  fetchCollectionPage(
    collectionId: string,
    offset: number,
    limit: number,
  ): Promise<CollectionPageResult>;
}

const AUTH_REDIRECT_PATTERNS = [
  /\/signin\b/i,
  /\/signup\b/i,
  /\/login\b/i,
  /\/account\/unhuman\b/i,
  /\/challenge\b/i,
];

const VERIFICATION_MARKERS = [
  'unhuman',
  'zhihu-captcha',
  'zse-ck',
  '安全验证',
  '人机验证',
  '请完成验证',
  '验证码',
  '系统监测到您的网络环境存在异常',
];

const LOGIN_PROMPT_MARKERS = ['扫码登录', '登录知乎', 'SignFlow-tabs'];

/**
 * Pure detector for Zhihu login redirects, HTTP 401/403, or verification/CAPTCHA
 * screens. Strict no-bypass invariant: never retries or attempts to solve gates;
 * callers pause immediately and wait for human sign-in via `/auth`.
 *
 * Text-marker heuristics (`验证码`, `安全验证`, etc.) are applied ONLY when
 * `hasData` is false/unset so favorite titles discussing CAPTCHAs or auth
 * never trigger a false `auth_required` pause on a valid page.
 */
export function detectAuthGate(input: {
  url: string;
  status?: number;
  title?: string;
  bodySnippet?: string;
  hasData?: boolean;
}): AuthRequiredReason | null {
  if (input.status === 401) return 'http_401';
  if (input.status === 403) return 'http_403';

  const url = input.url || '';
  if (/\/account\/unhuman\b|\/challenge\b/i.test(url)) {
    return 'verification_challenge';
  }
  if (AUTH_REDIRECT_PATTERNS.some((re) => re.test(url))) {
    return 'login_redirect';
  }

  if (input.hasData) {
    return null;
  }

  const combined = `${input.title ?? ''}\n${input.bodySnippet ?? ''}`;
  if (VERIFICATION_MARKERS.some((marker) => combined.includes(marker))) {
    return 'verification_challenge';
  }
  if (LOGIN_PROMPT_MARKERS.some((marker) => combined.includes(marker))) {
    return 'login_redirect';
  }
  return null;
}

/**
 * Extracts `<script id="js-initialData" type="text/json">` JSON from Zhihu SSR
 * HTML when present (read passively from the real browser's rendered page).
 */
export function parseZhihuInitialData(rawJson: string | null): Record<string, unknown> | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export const DEFAULT_PAGE_SIZE = 20;
const MAX_COLLECTION_DISCOVERY_PAGES = 10;
const DEFAULT_DATA_WAIT_MS = 5000;

/**
 * Maps a 0-based collection item offset to Zhihu's 1-based `?page=` parameter
 * and intra-page slice offset using a FIXED page size (independent of any
 * remaining backfill budget).
 */
export function computeZhihuPageRequest(
  offset: number,
  fixedPageSize = DEFAULT_PAGE_SIZE,
): { pageNum: number; inPageOffset: number; pageStartOffset: number } {
  const safePageSize = Math.max(1, fixedPageSize);
  const safeOffset = Math.max(0, Math.floor(offset));
  const pageNum = Math.floor(safeOffset / safePageSize) + 1;
  const pageStartOffset = (pageNum - 1) * safePageSize;
  const inPageOffset = safeOffset - pageStartOffset;
  return { pageNum, inPageOffset, pageStartOffset };
}

export interface ChromiumZhihuSourceOptions {
  /** Fixed Zhihu web page size used to compute `?page=N` (default 20). */
  webPageSize?: number;
  /** Max time to wait for intercepted XHR or SSR initialData after navigation (default 5000 ms). */
  dataWaitMs?: number;
  /** Injectable clock for deterministic SSR fallback saved_at timestamps. */
  now?: () => number;
}

/**
 * Real Chromium-backed Zhihu data source.
 *
 * Uses an isolated auxiliary Chromium tab (`openSyncPage()`) serialized via a
 * per-source mutex so opening `/auth` never navigates an active sync tab away
 * while still sharing the persistent `0700` BrowserContext cookies. Never
 * computes or reverse-engineers `x-zse-96` signatures and never attempts to
 * bypass CAPTCHAs.
 */
export class ChromiumZhihuSource implements ZhihuDataSource {
  private readonly webPageSize: number;
  private readonly dataWaitMs: number;
  private readonly now: () => number;
  private syncLock: Promise<void> = Promise.resolve();

  constructor(
    private readonly browserManager: BridgeBrowserManager,
    opts: ChromiumZhihuSourceOptions = {},
  ) {
    this.webPageSize = Math.max(1, opts.webPageSize ?? DEFAULT_PAGE_SIZE);
    this.dataWaitMs = Math.max(50, opts.dataWaitMs ?? DEFAULT_DATA_WAIT_MS);
    this.now = opts.now ?? Date.now;
  }

  private async withIsolatedSyncPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    const previous = this.syncLock;
    let releaseLock!: () => void;
    this.syncLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await previous;
    try {
      const lease = await this.browserManager.acquireLease();
      try {
        const page = await lease.browser.openSyncPage();
        try {
          return await fn(page);
        } finally {
          await page.close().catch(() => undefined);
        }
      } finally {
        lease.release();
      }
    } finally {
      releaseLock();
    }
  }

  async fetchCollections(): Promise<CollectionInput[]> {
    return this.withIsolatedSyncPage(async (page) => {
      const byId = new Map<string, CollectionInput>();

      for (let pageNum = 1; pageNum <= MAX_COLLECTION_DISCOVERY_PAGES; pageNum += 1) {
        const beforeCount = byId.size;
        let sawApiPayload = false;
        let apiIsEnd = false;
        let apiTotals: number | undefined;
        let authError: AuthRequiredError | null = null;
        let resolveSignal: (() => void) | null = null;
        const signalPromise = new Promise<void>((resolve) => {
          resolveSignal = resolve;
        });

        const onResponse = async (res: PlaywrightResponse): Promise<void> => {
          const resUrl = res.url();
          if (!resUrl.includes('zhihu.com')) return;
          const status = res.status();
          if (
            (status === 401 || status === 403) &&
            (resUrl.includes('/api/v4/me') || resUrl.includes('/collections'))
          ) {
            authError ??= new AuthRequiredError(status === 401 ? 'http_401' : 'http_403');
            resolveSignal?.();
            return;
          }
          if (resUrl.includes('/api/v4/') && resUrl.includes('/collections') && status === 200) {
            try {
              const payload = (await res.json()) as {
                data?: Array<{
                  id?: string | number;
                  title?: string;
                  description?: string;
                  is_public?: boolean;
                  item_count?: number;
                }>;
                paging?: { is_end?: boolean; totals?: number };
              };
              if (Array.isArray(payload.data)) {
                sawApiPayload = true;
                if (payload.paging?.is_end === true) {
                  apiIsEnd = true;
                }
                if (typeof payload.paging?.totals === 'number') {
                  apiTotals = payload.paging.totals;
                }
                for (const row of payload.data) {
                  if (row?.id === undefined) continue;
                  const id = String(row.id);
                  byId.set(id, {
                    id,
                    title: row.title?.trim() || `Collection ${id}`,
                    description: row.description ?? '',
                    isPublic: Boolean(row.is_public),
                    itemCount: Number(row.item_count ?? 0) || 0,
                  });
                }
                resolveSignal?.();
              }
            } catch {
              // non-JSON response
            }
          }
        };

        page.on('response', onResponse);
        try {
          const url =
            pageNum === 1
              ? 'https://www.zhihu.com/collections/mine'
              : `https://www.zhihu.com/collections/mine?page=${pageNum}`;
          const navRes = await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: 30_000,
          });
          const navStatus = navRes?.status();
          const immediateGate = detectAuthGate({
            url: page.url(),
            status: navStatus,
            hasData: true,
          });
          if (immediateGate) throw new AuthRequiredError(immediateGate);
          if (authError) throw authError;

          // Wait for intercepted XHR / auth error or bounded settle timeout.
          await Promise.race([
            signalPromise,
            new Promise<void>((resolve) => setTimeout(resolve, this.dataWaitMs)),
          ]);

          const finalUrl = page.url();

          // Re-check authoritative status/URL gate after client-side redirects.
          const hardGate = detectAuthGate({ url: finalUrl, status: navStatus, hasData: true });
          if (hardGate) throw new AuthRequiredError(hardGate);
          if (authError) throw authError;

          // Also inspect SSR initialData / DOM collection links as fallback.
          const ssrRaw = await page
            .evaluate(() => document.getElementById('js-initialData')?.textContent ?? null)
            .catch(() => null);
          const initial = parseZhihuInitialData(ssrRaw);

          const favlists = (
            initial?.initialState as {
              entities?: {
                favlists?: Record<
                  string,
                  {
                    id?: string | number;
                    title?: string;
                    description?: string;
                    isPublic?: boolean;
                    is_public?: boolean;
                    itemCount?: number;
                    item_count?: number;
                  }
                >;
              };
            }
          )?.entities?.favlists;

          let sawSsrFavlists = false;
          if (favlists && typeof favlists === 'object') {
            const entries = Object.entries(favlists);
            if (entries.length > 0) {
              sawSsrFavlists = true;
            }
            for (const [key, row] of entries) {
              const id = row?.id !== undefined ? String(row.id) : key;
              if (!id || byId.has(id)) continue;
              byId.set(id, {
                id,
                title: row?.title?.trim() || `Collection ${id}`,
                description: row?.description ?? '',
                isPublic: Boolean(row?.isPublic ?? row?.is_public),
                itemCount: Number(row?.itemCount ?? row?.item_count ?? 0) || 0,
              });
            }
          }

          if (!sawApiPayload && !sawSsrFavlists) {
            const domCollections = await page
              .evaluate(() => {
                const found: Array<{ id: string; title: string }> = [];
                const anchors = Array.from(document.querySelectorAll('a[href*="/collection/"]'));
                for (const a of anchors) {
                  const href = a.getAttribute('href') ?? '';
                  const m = href.match(/\/collection\/(\d+)/);
                  if (!m) continue;
                  const text = (a.textContent ?? '').trim();
                  if (!text) continue;
                  found.push({ id: m[1]!, title: text });
                }
                return found;
              })
              .catch(() => []);
            for (const row of domCollections) {
              if (!byId.has(row.id)) {
                byId.set(row.id, { id: row.id, title: row.title });
              }
            }
          }

          const hasDataThisPage = sawApiPayload || sawSsrFavlists || byId.size > beforeCount;
          if (!hasDataThisPage && pageNum === 1) {
            const title = await page.title().catch(() => '');
            const bodySnippet = await page
              .evaluate(() => (document.body?.innerText ?? '').slice(0, 2000))
              .catch(() => '');
            const softGate = detectAuthGate({
              url: finalUrl,
              status: navStatus,
              title,
              bodySnippet,
              hasData: false,
            });
            if (softGate) throw new AuthRequiredError(softGate);
          }

          if (apiIsEnd) break;
          if (apiTotals !== undefined && byId.size >= apiTotals) break;
          // Stop paginating once a subsequent page yields no new collections.
          if (pageNum > 1 && byId.size === beforeCount) break;
          // If no API pagination metadata indicated more pages and we didn't hit a full page, stop.
          if (!sawApiPayload && byId.size - beforeCount < this.webPageSize) break;
        } finally {
          page.off('response', onResponse);
        }
      }

      return Array.from(byId.values());
    });
  }

  async fetchCollectionPage(
    collectionId: string,
    offset: number,
    _limit: number,
  ): Promise<CollectionPageResult> {
    // Always compute `?page=` from Zhihu's fixed web page size (never from a
    // shrinking backfill budget `limit`), preserving sub-page slice alignment.
    const { pageNum, inPageOffset, pageStartOffset } = computeZhihuPageRequest(
      offset,
      this.webPageSize,
    );
    const targetUrl = `https://www.zhihu.com/collection/${encodeURIComponent(collectionId)}?page=${pageNum}`;

    return this.withIsolatedSyncPage(async (page) => {
      let apiPayload: {
        data?: RawZhihuCollectionEntry[];
        paging?: { is_end?: boolean; totals?: number };
      } | null = null;
      let authError: AuthRequiredError | null = null;
      let resolveSignal: (() => void) | null = null;
      const signalPromise = new Promise<void>((resolve) => {
        resolveSignal = resolve;
      });

      const onResponse = async (res: PlaywrightResponse): Promise<void> => {
        const resUrl = res.url();
        if (!resUrl.includes('zhihu.com')) return;
        const status = res.status();
        if (
          (status === 401 || status === 403) &&
          resUrl.includes(`/collections/${collectionId}`)
        ) {
          authError ??= new AuthRequiredError(status === 401 ? 'http_401' : 'http_403');
          resolveSignal?.();
          return;
        }
        if (
          resUrl.includes(`/api/v4/collections/${collectionId}/items`) &&
          status === 200
        ) {
          try {
            const parsed = (await res.json()) as {
              data?: RawZhihuCollectionEntry[];
              paging?: { is_end?: boolean; totals?: number };
            };
            if (Array.isArray(parsed.data)) {
              apiPayload = parsed;
              resolveSignal?.();
            }
          } catch {
            // ignore non-JSON
          }
        }
      };

      page.on('response', onResponse);
      try {
        const navRes = await page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 30_000,
        });
        const navStatus = navRes?.status();
        const immediateGate = detectAuthGate({
          url: page.url(),
          status: navStatus,
          hasData: true,
        });
        if (immediateGate) throw new AuthRequiredError(immediateGate);
        if (authError) throw authError;

        await Promise.race([
          signalPromise,
          new Promise<void>((resolve) => setTimeout(resolve, this.dataWaitMs)),
        ]);

        const finalUrl = page.url();

        // Re-check authoritative HTTP status / redirect URL gates after settle.
        const hardGate = detectAuthGate({ url: finalUrl, status: navStatus, hasData: true });
        if (hardGate) throw new AuthRequiredError(hardGate);
        if (authError) throw authError;

        if (apiPayload) {
          const payload = apiPayload as {
            data: RawZhihuCollectionEntry[];
            paging?: { is_end?: boolean; totals?: number };
          };
          const rawItems = payload.data;
          const totals = typeof payload.paging?.totals === 'number' ? payload.paging.totals : undefined;
          const isEnd =
            payload.paging?.is_end === true ||
            (totals !== undefined && pageStartOffset + rawItems.length >= totals);
          if (rawItems.length === 0 && !isEnd) {
            throw new SyncFetchError(
              `Empty unconfirmed API page for collection ${collectionId} at offset ${offset}`,
            );
          }
          // Slice from `inPageOffset` when resuming mid-page; if a legacy cursor was
          // saved mid-page at/past a short non-final page (`inPageOffset >= rawItems.length`),
          // advance cleanly to the next page boundary (`pageStartOffset + webPageSize`)
          // instead of stalling or throwing.
          const sliced = inPageOffset > 0 ? rawItems.slice(inPageOffset) : rawItems;
          const nextPageBoundary = pageStartOffset + this.webPageSize;
          const nextOffset = isEnd
            ? Math.max(offset + sliced.length, pageStartOffset + rawItems.length)
            : nextPageBoundary;
          return {
            items: sliced,
            isEnd,
            nextOffset,
            ...(totals !== undefined ? { totalCount: totals } : {}),
          };
        }

        // Fallback: read SSR js-initialData embedded by Zhihu on /collection/:id?page=N.
        const ssrRaw = await page
          .evaluate(() => document.getElementById('js-initialData')?.textContent ?? null)
          .catch(() => null);
        const initial = parseZhihuInitialData(ssrRaw);
        const extracted = extractItemsFromInitialData(
          initial,
          collectionId,
          this.now() - pageStartOffset * 1000,
        );

        const confirmedEmpty =
          extracted.rawIdCount === 0 &&
          extracted.hasCollectionState &&
          extracted.totalCount !== undefined &&
          offset >= extracted.totalCount;

        // Require at least one resolved item (or an explicitly confirmed empty page).
        // If `ids` is populated but zero entities resolved (e.g. unhydrated SSR
        // payload or changed entity bucket names), fall through to fail retryably
        // instead of advancing the cursor or marking the collection complete.
        if (extracted.items.length > 0 || confirmedEmpty) {
          const sliced = inPageOffset > 0 ? extracted.items.slice(inPageOffset) : extracted.items;
          // Count the raw `ids` list (not filtered/dropped references) for page
          // position and `isEnd` so partly dropped pages do not end a collection
          // prematurely when `totalCount` is absent.
          const isEnd =
            confirmedEmpty ||
            (extracted.totalCount !== undefined
              ? pageStartOffset + extracted.rawIdCount >= extracted.totalCount
              : extracted.rawIdCount < this.webPageSize);
          const nextPageBoundary = pageStartOffset + this.webPageSize;
          const nextOffset = isEnd
            ? Math.max(offset + sliced.length, pageStartOffset + extracted.rawIdCount)
            : nextPageBoundary;
          return {
            items: sliced,
            isEnd,
            nextOffset,
            ...(extracted.totalCount !== undefined ? { totalCount: extracted.totalCount } : {}),
          };
        }

        // No API payload and no confirmed SSR data arrived: ONLY NOW inspect text
        // markers for soft login/verification walls, otherwise fail retryably without
        // advancing or completing the backfill cursor.
        const title = await page.title().catch(() => '');
        const bodySnippet = await page
          .evaluate(() => (document.body?.innerText ?? '').slice(0, 2000))
          .catch(() => '');
        const softGate = detectAuthGate({
          url: finalUrl,
          status: navStatus,
          title,
          bodySnippet,
          hasData: false,
        });
        if (softGate) throw new AuthRequiredError(softGate);

        throw new SyncFetchError(
          `No collection data arrived for collection ${collectionId} (page ${pageNum})`,
        );
      } finally {
        page.off('response', onResponse);
      }
    });
  }
}

export function extractItemsFromInitialData(
  initial: Record<string, unknown> | null,
  collectionId: string,
  fetchNowMs = Date.now(),
): {
  items: RawZhihuCollectionEntry[];
  rawIdCount: number;
  totalCount?: number;
  hasCollectionState: boolean;
} {
  if (!initial) return { items: [], rawIdCount: 0, hasCollectionState: false };
  const initialState = initial.initialState as Record<string, unknown> | undefined;
  const entities = initialState?.entities as Record<string, Record<string, unknown>> | undefined;
  const favlists = entities?.favlists as
    | Record<string, { itemCount?: number; item_count?: number }>
    | undefined;
  const fav = favlists?.[collectionId];
  const totalCount =
    typeof fav?.itemCount === 'number'
      ? fav.itemCount
      : typeof fav?.item_count === 'number'
        ? fav.item_count
        : undefined;

  const collectionsState = initialState?.collections as
    | {
        items?: Record<
          string,
          {
            ids?: Array<{
              contentId?: string;
              contentType?: string;
              created?: number | string;
              createdTime?: number | string;
              savedAt?: number | string;
            }>;
          }
        >;
      }
    | undefined;
  const collectionEntry = collectionsState?.items?.[collectionId];
  const idsList = collectionEntry?.ids;
  const hasCollectionState = fav !== undefined || collectionEntry !== undefined;
  const rawIdCount = Array.isArray(idsList) ? idsList.length : 0;

  const out: RawZhihuCollectionEntry[] = [];
  if (Array.isArray(idsList) && entities) {
    for (let idx = 0; idx < idsList.length; idx += 1) {
      const ref = idsList[idx];
      const cId = ref?.contentId;
      const cType = (ref?.contentType ?? '').toLowerCase();
      if (!cId) continue;
      const bucketName =
        cType === 'answer'
          ? 'answers'
          : cType === 'article'
            ? 'articles'
            : cType === 'pin'
              ? 'pins'
              : cType === 'zvideo'
                ? 'zvideos'
                : '';
      const rawContent = bucketName
        ? (entities[bucketName]?.[cId] as Record<string, unknown> | undefined)
        : undefined;
      if (rawContent) {
        // SSR initialData normally lacks collection save timestamps; synthesize
        // monotonically decreasing fetch-anchored saved_at timestamps so newly
        // saved older answers stay at the top of the feed (newest-saved-first).
        const explicitSaved = ref?.savedAt ?? ref?.created ?? ref?.createdTime;
        const savedAt =
          explicitSaved !== undefined && explicitSaved !== ''
            ? explicitSaved
            : new Date(fetchNowMs - idx * 1000).toISOString();
        out.push({
          type: 'collection_item',
          saved_at: savedAt,
          content: { ...rawContent, type: cType } as unknown as RawZhihuCollectionEntry['content'],
        });
      }
    }
  }

  return totalCount !== undefined
    ? { items: out, rawIdCount, totalCount, hasCollectionState }
    : { items: out, rawIdCount, hasCollectionState };
}

export interface SyncRunSummary {
  mode: 'backfill' | 'incremental';
  status: 'completed' | 'auth_required' | 'busy' | 'error';
  authReason?: AuthRequiredReason;
  collectionsProcessed: number;
  pagesFetched: number;
  itemsSaved: number;
  stoppedAtSeenCount: number;
  failedCollectionIds?: string[];
}

export interface SyncEngineOptions {
  db: BridgeDatabase;
  source: ZhihuDataSource;
  backfillMaxItems: number;
  pageDelayMinMs: number;
  pageDelayMaxMs: number;
  pageSize?: number;
  syncIntervalMinutes?: number;
  logger?: BridgeLogger;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export class SyncEngine {
  private running = false;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private readonly pageSize: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly now: () => Date;

  constructor(private readonly opts: SyncEngineOptions) {
    this.pageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE;
    this.sleepFn =
      opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.now = opts.now ?? (() => new Date());
  }

  isRunning(): boolean {
    return this.running;
  }

  private nextJitterDelayMs(): number {
    const min = this.opts.pageDelayMinMs;
    const max = Math.max(min, this.opts.pageDelayMaxMs);
    if (max <= 0) return 0;
    if (min === max) return min;
    return crypto.randomInt(min, max + 1);
  }

  startScheduler(): void {
    const minutes = this.opts.syncIntervalMinutes ?? 0;
    if (minutes <= 0 || this.schedulerTimer) return;
    const intervalMs = minutes * 60_000;
    this.schedulerTimer = setInterval(() => {
      const state = this.opts.db.getSyncState();
      if (this.running || state.state === 'auth_required') return;
      void this.runIncremental().catch(() => undefined);
    }, intervalMs);
    this.schedulerTimer.unref();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  async discoverCollections(): Promise<CollectionInput[]> {
    try {
      const found = await this.opts.source.fetchCollections();
      this.opts.db.upsertCollections(found, this.now().toISOString());
      return found;
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.opts.db.setSyncState('auth_required', { authReason: err.reason });
      }
      throw err;
    }
  }

  async runBackfill(options?: { reset?: boolean }): Promise<SyncRunSummary> {
    if (this.running) {
      return {
        mode: 'backfill',
        status: 'busy',
        collectionsProcessed: 0,
        pagesFetched: 0,
        itemsSaved: 0,
        stoppedAtSeenCount: 0,
      };
    }
    this.running = true;
    this.opts.db.setSyncState('syncing', {
      mode: 'backfill',
      authReason: null,
      failedCollectionIds: [],
    });

    let collectionsProcessed = 0;
    let pagesFetched = 0;
    let itemsSaved = 0;
    const failedCollectionIds: string[] = [];

    try {
      if (options?.reset) {
        this.opts.db.resetBackfillProgress();
      }
      let collections = this.opts.db.listCollections();
      if (collections.length === 0) {
        const discovered = await this.opts.source.fetchCollections();
        this.opts.db.upsertCollections(discovered, this.now().toISOString());
        collections = this.opts.db.listCollections();
      }

      const selected = collections.filter((c) => c.selected);
      let remainingBudget = this.opts.backfillMaxItems;

      for (const collection of selected) {
        if (remainingBudget <= 0) break;
        if (collection.backfillCompleted) continue;

        let offset = collection.backfillNextOffset;
        collectionsProcessed += 1;

        try {
          while (remainingBudget > 0) {
            // Always pass fixed pageSize so upstream `?page=` calculation is never
            // distorted by a shrinking remaining budget.
            const page = await this.opts.source.fetchCollectionPage(
              collection.id,
              offset,
              this.pageSize,
            );
            pagesFetched += 1;

            // Never mark backfill complete on an unconfirmed empty stalled response.
            // An empty slice with `page.nextOffset > offset` is only valid when healing
            // a legacy stuck mid-page cursor to the next page boundary.
            if (page.items.length === 0 && !page.isEnd && page.nextOffset <= offset) {
              throw new SyncFetchError(
                `Empty unconfirmed backfill page for collection ${collection.id} at offset ${offset}`,
              );
            }

            const truncatedByBudget = page.items.length > remainingBudget;
            const rawSlice = truncatedByBudget ? page.items.slice(0, remainingBudget) : page.items;

            const baseMs = this.now().getTime();
            const nowIso = new Date(baseMs).toISOString();
            const normalizedItems: NormalizedItemRecord[] = [];
            const mediaRefs: MediaRef[] = [];

            for (let idx = 0; idx < rawSlice.length; idx += 1) {
              const raw = rawSlice[idx]!;
              const norm = normalizeZhihuItem(
                raw,
                { id: collection.id, title: collection.title },
                new Date(baseMs - idx).toISOString(),
              );
              normalizedItems.push(norm.item);
              mediaRefs.push(...norm.mediaRefs);
            }

            // Keep a mid-page offset ONLY when truncated by item budget; otherwise
            // honor the source's next-page boundary (`page.nextOffset`).
            const nextOffset = truncatedByBudget
              ? offset + rawSlice.length
              : page.nextOffset > offset
                ? page.nextOffset
                : offset + rawSlice.length;
            const reachedEnd = !truncatedByBudget && page.isEnd;

            // Transactional page checkpoint so restarts or auth pauses never lose progress.
            this.opts.db.checkpointBackfillPage({
              collectionId: collection.id,
              items: normalizedItems,
              mediaRefs,
              nextOffset,
              isEnd: reachedEnd,
              fetchedInPage: normalizedItems.length,
              syncedAt: nowIso,
              ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {}),
            });

            itemsSaved += normalizedItems.length;
            remainingBudget -= normalizedItems.length;
            offset = nextOffset;

            if (reachedEnd || remainingBudget <= 0) {
              break;
            }

            const delay = this.nextJitterDelayMs();
            if (delay > 0) {
              await this.sleepFn(delay);
            }
          }
        } catch (err) {
          if (err instanceof AuthRequiredError) {
            throw err;
          }
          failedCollectionIds.push(collection.id);
          this.opts.logger?.error('Zhihu backfill failed for collection', {
            collectionId: collection.id,
            error: err instanceof Error ? err.name : 'unknown',
          });
        }
      }

      const doneAt = this.now().toISOString();
      const shouldUpdateLastSyncAt =
        failedCollectionIds.length === 0 || collectionsProcessed > failedCollectionIds.length;
      this.opts.db.setSyncState('idle', {
        mode: 'backfill',
        authReason: null,
        failedCollectionIds,
        ...(shouldUpdateLastSyncAt ? { lastSyncAt: doneAt } : {}),
      });
      return {
        mode: 'backfill',
        status: failedCollectionIds.length > 0 ? 'error' : 'completed',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount: 0,
        ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
      };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.opts.logger?.warn('Zhihu backfill paused for authentication', {
          reason: err.reason,
          pagesFetched,
          itemsSaved,
        });
        this.opts.db.setSyncState('auth_required', {
          mode: 'backfill',
          authReason: err.reason,
          failedCollectionIds,
        });
        return {
          mode: 'backfill',
          status: 'auth_required',
          authReason: err.reason,
          collectionsProcessed,
          pagesFetched,
          itemsSaved,
          stoppedAtSeenCount: 0,
          ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
        };
      }
      this.opts.logger?.error('Zhihu backfill failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
      this.opts.db.setSyncState('idle', { mode: 'backfill', failedCollectionIds });
      return {
        mode: 'backfill',
        status: 'error',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount: 0,
        ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
      };
    } finally {
      this.running = false;
    }
  }

  async runIncremental(): Promise<SyncRunSummary> {
    if (this.running) {
      return {
        mode: 'incremental',
        status: 'busy',
        collectionsProcessed: 0,
        pagesFetched: 0,
        itemsSaved: 0,
        stoppedAtSeenCount: 0,
      };
    }
    this.running = true;
    this.opts.db.setSyncState('syncing', {
      mode: 'incremental',
      authReason: null,
      failedCollectionIds: [],
    });

    let collectionsProcessed = 0;
    let pagesFetched = 0;
    let itemsSaved = 0;
    let stoppedAtSeenCount = 0;
    const failedCollectionIds: string[] = [];

    try {
      let collections = this.opts.db.listCollections();
      if (collections.length === 0) {
        const discovered = await this.opts.source.fetchCollections();
        this.opts.db.upsertCollections(discovered, this.now().toISOString());
        collections = this.opts.db.listCollections();
      }

      const selected = collections.filter((c) => c.selected);

      for (const collection of selected) {
        collectionsProcessed += 1;

        try {
          // Resume any previously interrupted incremental sweep from its saved
          // offset & watermark epoch so committed page-1 items never cause a
          // subsequent run to stop early and drop page-2+ items in the gap.
          const resumingGap =
            collection.incrementalPending && collection.incrementalCutoffEpoch > 0;
          const cutoffEpoch = resumingGap
            ? collection.incrementalCutoffEpoch
            : this.opts.db.allocateSyncEpoch();
          let offset = resumingGap ? collection.incrementalNextOffset : 0;
          let hitSeen = false;

          while (offset < this.opts.backfillMaxItems) {
            const page = await this.opts.source.fetchCollectionPage(
              collection.id,
              offset,
              this.pageSize,
            );
            pagesFetched += 1;

            if (page.items.length === 0 && !page.isEnd && page.nextOffset <= offset) {
              throw new SyncFetchError(
                `Empty unconfirmed incremental page for collection ${collection.id} at offset ${offset}`,
              );
            }

            const baseMs = this.now().getTime();
            const nowIso = new Date(baseMs).toISOString();
            const newItems: NormalizedItemRecord[] = [];
            const mediaRefs: MediaRef[] = [];

            for (let idx = 0; idx < page.items.length; idx += 1) {
              const raw = page.items[idx]!;
              const norm = normalizeZhihuItem(
                raw,
                { id: collection.id, title: collection.title },
                new Date(baseMs - idx).toISOString(),
              );
              // Stop immediately upon hitting an item cached BEFORE this sweep's
              // watermark epoch (items from earlier pages of THIS interrupted
              // sweep carry `first_seen_epoch === cutoffEpoch`, so shifted items
              // do not falsely abort gap closure).
              if (
                this.opts.db.hasCollectionItemBeforeEpoch(
                  collection.id,
                  norm.item.externalId,
                  cutoffEpoch,
                )
              ) {
                hitSeen = true;
                stoppedAtSeenCount += 1;
                break;
              }
              newItems.push(norm.item);
              mediaRefs.push(...norm.mediaRefs);
            }

            const nextOffset =
              page.nextOffset > offset ? page.nextOffset : offset + page.items.length;
            const reachedCap = nextOffset >= this.opts.backfillMaxItems;
            const sweepDone = hitSeen || page.isEnd || reachedCap;

            this.opts.db.checkpointIncrementalPage({
              collectionId: collection.id,
              items: newItems,
              mediaRefs,
              syncedAt: nowIso,
              epoch: cutoffEpoch,
              pending: !sweepDone,
              nextOffset: sweepDone ? 0 : nextOffset,
              ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {}),
            });
            itemsSaved += newItems.length;

            if (sweepDone) {
              break;
            }

            offset = nextOffset;
            const delay = this.nextJitterDelayMs();
            if (delay > 0) {
              await this.sleepFn(delay);
            }
          }
        } catch (err) {
          if (err instanceof AuthRequiredError) {
            throw err;
          }
          failedCollectionIds.push(collection.id);
          this.opts.logger?.error('Zhihu incremental sync failed for collection', {
            collectionId: collection.id,
            error: err instanceof Error ? err.name : 'unknown',
          });
        }
      }

      const doneAt = this.now().toISOString();
      const shouldUpdateLastSyncAt =
        failedCollectionIds.length === 0 || collectionsProcessed > failedCollectionIds.length;
      this.opts.db.setSyncState('idle', {
        mode: 'incremental',
        authReason: null,
        failedCollectionIds,
        ...(shouldUpdateLastSyncAt ? { lastSyncAt: doneAt } : {}),
      });
      return {
        mode: 'incremental',
        status: failedCollectionIds.length > 0 ? 'error' : 'completed',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount,
        ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
      };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.opts.logger?.warn('Zhihu incremental sync paused for authentication', {
          reason: err.reason,
          pagesFetched,
          itemsSaved,
        });
        this.opts.db.setSyncState('auth_required', {
          mode: 'incremental',
          authReason: err.reason,
          failedCollectionIds,
        });
        return {
          mode: 'incremental',
          status: 'auth_required',
          authReason: err.reason,
          collectionsProcessed,
          pagesFetched,
          itemsSaved,
          stoppedAtSeenCount,
          ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
        };
      }
      this.opts.logger?.error('Zhihu incremental sync failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
      this.opts.db.setSyncState('idle', { mode: 'incremental', failedCollectionIds });
      return {
        mode: 'incremental',
        status: 'error',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount,
        ...(failedCollectionIds.length > 0 ? { failedCollectionIds } : {}),
      };
    } finally {
      this.running = false;
    }
  }

  async resume(): Promise<SyncRunSummary> {
    const syncState = this.opts.db.getSyncState();
    const collections = this.opts.db.listCollections();
    const hasPendingIncremental = collections.some((c) => c.selected && c.incrementalPending);
    if (syncState.mode === 'incremental' || hasPendingIncremental) {
      return this.runIncremental();
    }
    const hasPendingBackfill = collections.some((c) => c.selected && !c.backfillCompleted);
    if (syncState.mode === 'backfill' || (syncState.mode === null && hasPendingBackfill)) {
      return this.runBackfill({ reset: false });
    }
    return this.runIncremental();
  }
}
