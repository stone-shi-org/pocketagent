import crypto from 'node:crypto';
import type { Response as PlaywrightResponse } from 'playwright-core';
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
 */
export function detectAuthGate(input: {
  url: string;
  status?: number;
  title?: string;
  bodySnippet?: string;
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

const DEFAULT_PAGE_SIZE = 20;

/**
 * Real Chromium-backed Zhihu data source.
 *
 * Navigates the user's authenticated Chromium session to standard Zhihu web
 * pages (`www.zhihu.com/collections/mine` and `www.zhihu.com/collection/:id?page=N`)
 * and observes Zhihu's own rendered SSR data / XHR responses. Never computes or
 * reverse-engineers `x-zse-96` signatures and never attempts to bypass CAPTCHAs.
 */
export class ChromiumZhihuSource implements ZhihuDataSource {
  constructor(private readonly browserManager: BridgeBrowserManager) {}

  async fetchCollections(): Promise<CollectionInput[]> {
    const lease = await this.browserManager.acquireLease();
    try {
      const page = lease.browser.getPage();
      const interceptedCollections: CollectionInput[] = [];
      let authError: AuthRequiredError | null = null;

      const onResponse = async (res: PlaywrightResponse): Promise<void> => {
        const resUrl = res.url();
        if (!resUrl.includes('zhihu.com')) return;
        const status = res.status();
        if (
          (status === 401 || status === 403) &&
          (resUrl.includes('/api/v4/me') || resUrl.includes('/collections'))
        ) {
          authError ??= new AuthRequiredError(status === 401 ? 'http_401' : 'http_403');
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
            };
            for (const row of payload.data ?? []) {
              if (row?.id === undefined) continue;
              interceptedCollections.push({
                id: String(row.id),
                title: row.title?.trim() || `Collection ${row.id}`,
                description: row.description ?? '',
                isPublic: Boolean(row.is_public),
                itemCount: Number(row.item_count ?? 0) || 0,
              });
            }
          } catch {
            // non-JSON response
          }
        }
      };

      page.on('response', onResponse);
      try {
        const navRes = await page.goto('https://www.zhihu.com/collections/mine', {
          waitUntil: 'domcontentloaded',
          timeout: 30_000,
        });
        await page.waitForTimeout(1200);

        const navStatus = navRes?.status();
        const finalUrl = page.url();
        const title = await page.title().catch(() => '');
        const bodySnippet = await page
          .evaluate(() => (document.body?.innerText ?? '').slice(0, 2000))
          .catch(() => '');

        const gate = detectAuthGate({ url: finalUrl, status: navStatus, title, bodySnippet });
        if (gate) throw new AuthRequiredError(gate);
        if (authError) throw authError;

        // Also parse SSR initialData / DOM collection links as fallback if XHR didn't fire.
        const ssrRaw = await page
          .evaluate(() => document.getElementById('js-initialData')?.textContent ?? null)
          .catch(() => null);
        const initial = parseZhihuInitialData(ssrRaw);
        const byId = new Map<string, CollectionInput>();
        for (const item of interceptedCollections) {
          byId.set(item.id, item);
        }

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

        if (favlists && typeof favlists === 'object') {
          for (const [key, row] of Object.entries(favlists)) {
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

        if (byId.size === 0) {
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

        return Array.from(byId.values());
      } finally {
        page.off('response', onResponse);
      }
    } finally {
      lease.release();
    }
  }

  async fetchCollectionPage(
    collectionId: string,
    offset: number,
    limit: number,
  ): Promise<CollectionPageResult> {
    const pageSize = Math.max(1, limit || DEFAULT_PAGE_SIZE);
    const pageNum = Math.floor(offset / pageSize) + 1;
    const targetUrl = `https://www.zhihu.com/collection/${encodeURIComponent(collectionId)}?page=${pageNum}`;

    const lease = await this.browserManager.acquireLease();
    try {
      const page = lease.browser.getPage();
      let apiPayload: {
        data?: RawZhihuCollectionEntry[];
        paging?: { is_end?: boolean; totals?: number };
      } | null = null;
      let authError: AuthRequiredError | null = null;

      const onResponse = async (res: PlaywrightResponse): Promise<void> => {
        const resUrl = res.url();
        if (!resUrl.includes('zhihu.com')) return;
        const status = res.status();
        if (
          (status === 401 || status === 403) &&
          resUrl.includes(`/collections/${collectionId}`)
        ) {
          authError ??= new AuthRequiredError(status === 401 ? 'http_401' : 'http_403');
          return;
        }
        if (
          resUrl.includes(`/api/v4/collections/${collectionId}/items`) &&
          status === 200
        ) {
          try {
            apiPayload = (await res.json()) as {
              data?: RawZhihuCollectionEntry[];
              paging?: { is_end?: boolean; totals?: number };
            };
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
        await page.waitForTimeout(1200);

        const navStatus = navRes?.status();
        const finalUrl = page.url();
        const title = await page.title().catch(() => '');
        const bodySnippet = await page
          .evaluate(() => (document.body?.innerText ?? '').slice(0, 2000))
          .catch(() => '');

        const gate = detectAuthGate({ url: finalUrl, status: navStatus, title, bodySnippet });
        if (gate) throw new AuthRequiredError(gate);
        if (authError) throw authError;

        if (apiPayload) {
          const payload = apiPayload as {
            data?: RawZhihuCollectionEntry[];
            paging?: { is_end?: boolean; totals?: number };
          };
          const items = Array.isArray(payload.data) ? payload.data : [];
          const totals = typeof payload.paging?.totals === 'number' ? payload.paging.totals : undefined;
          const isEnd =
            Boolean(payload.paging?.is_end) ||
            items.length === 0 ||
            (totals !== undefined && offset + items.length >= totals);
          return {
            items,
            isEnd,
            nextOffset: offset + items.length,
            ...(totals !== undefined ? { totalCount: totals } : {}),
          };
        }

        // Fallback: read SSR js-initialData embedded by Zhihu on /collection/:id?page=N.
        const ssrRaw = await page
          .evaluate(() => document.getElementById('js-initialData')?.textContent ?? null)
          .catch(() => null);
        const initial = parseZhihuInitialData(ssrRaw);
        const extracted = extractItemsFromInitialData(initial, collectionId);
        const isEnd =
          extracted.items.length === 0 ||
          extracted.items.length < pageSize ||
          (extracted.totalCount !== undefined && offset + extracted.items.length >= extracted.totalCount);
        return {
          items: extracted.items,
          isEnd,
          nextOffset: offset + extracted.items.length,
          ...(extracted.totalCount !== undefined ? { totalCount: extracted.totalCount } : {}),
        };
      } finally {
        page.off('response', onResponse);
      }
    } finally {
      lease.release();
    }
  }
}

export function extractItemsFromInitialData(
  initial: Record<string, unknown> | null,
  collectionId: string,
): { items: RawZhihuCollectionEntry[]; totalCount?: number } {
  if (!initial) return { items: [] };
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
    | { items?: Record<string, { ids?: Array<{ contentId?: string; contentType?: string }> }> }
    | undefined;
  const idsList = collectionsState?.items?.[collectionId]?.ids;

  const out: RawZhihuCollectionEntry[] = [];
  if (Array.isArray(idsList) && entities) {
    for (const ref of idsList) {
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
      const rawContent = bucketName ? (entities[bucketName]?.[cId] as Record<string, unknown> | undefined) : undefined;
      if (rawContent) {
        out.push({
          type: 'collection_item',
          content: { ...rawContent, type: cType } as unknown as RawZhihuCollectionEntry['content'],
        });
      }
    }
  }

  return totalCount !== undefined ? { items: out, totalCount } : { items: out };
}

export interface SyncRunSummary {
  mode: 'backfill' | 'incremental';
  status: 'completed' | 'auth_required' | 'busy' | 'error';
  authReason?: AuthRequiredReason;
  collectionsProcessed: number;
  pagesFetched: number;
  itemsSaved: number;
  stoppedAtSeenCount: number;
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
    this.opts.db.setSyncState('syncing', { mode: 'backfill', authReason: null });

    let collectionsProcessed = 0;
    let pagesFetched = 0;
    let itemsSaved = 0;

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

        while (remainingBudget > 0) {
          const limit = Math.min(this.pageSize, remainingBudget);
          const page = await this.opts.source.fetchCollectionPage(collection.id, offset, limit);
          pagesFetched += 1;

          const nowIso = this.now().toISOString();
          const normalizedItems: NormalizedItemRecord[] = [];
          const mediaRefs: MediaRef[] = [];

          for (const raw of page.items) {
            const norm = normalizeZhihuItem(
              raw,
              { id: collection.id, title: collection.title },
              nowIso,
            );
            normalizedItems.push(norm.item);
            mediaRefs.push(...norm.mediaRefs);
          }

          const nextOffset =
            page.nextOffset > offset ? page.nextOffset : offset + page.items.length;
          const reachedEnd = page.isEnd || page.items.length === 0;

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
      }

      const doneAt = this.now().toISOString();
      this.opts.db.setSyncState('idle', {
        mode: 'backfill',
        authReason: null,
        lastSyncAt: doneAt,
      });
      return {
        mode: 'backfill',
        status: 'completed',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount: 0,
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
        });
        return {
          mode: 'backfill',
          status: 'auth_required',
          authReason: err.reason,
          collectionsProcessed,
          pagesFetched,
          itemsSaved,
          stoppedAtSeenCount: 0,
        };
      }
      this.opts.logger?.error('Zhihu backfill failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
      this.opts.db.setSyncState('idle', { mode: 'backfill' });
      return {
        mode: 'backfill',
        status: 'error',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount: 0,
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
    this.opts.db.setSyncState('syncing', { mode: 'incremental', authReason: null });

    let collectionsProcessed = 0;
    let pagesFetched = 0;
    let itemsSaved = 0;
    let stoppedAtSeenCount = 0;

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
        let offset = 0;
        let hitSeen = false;

        while (offset < this.opts.backfillMaxItems) {
          const page = await this.opts.source.fetchCollectionPage(
            collection.id,
            offset,
            this.pageSize,
          );
          pagesFetched += 1;

          const nowIso = this.now().toISOString();
          const newItems: NormalizedItemRecord[] = [];
          const mediaRefs: MediaRef[] = [];

          for (const raw of page.items) {
            const norm = normalizeZhihuItem(
              raw,
              { id: collection.id, title: collection.title },
              nowIso,
            );
            // Stop immediately on the first already-cached item ID for this collection.
            if (this.opts.db.hasCollectionItem(collection.id, norm.item.externalId)) {
              hitSeen = true;
              stoppedAtSeenCount += 1;
              break;
            }
            newItems.push(norm.item);
            mediaRefs.push(...norm.mediaRefs);
          }

          this.opts.db.checkpointIncrementalItems({
            collectionId: collection.id,
            items: newItems,
            mediaRefs,
            syncedAt: nowIso,
            ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {}),
          });
          itemsSaved += newItems.length;

          if (hitSeen || page.isEnd || page.items.length === 0) {
            break;
          }

          offset = page.nextOffset > offset ? page.nextOffset : offset + page.items.length;
          const delay = this.nextJitterDelayMs();
          if (delay > 0) {
            await this.sleepFn(delay);
          }
        }
      }

      const doneAt = this.now().toISOString();
      this.opts.db.setSyncState('idle', {
        mode: 'incremental',
        authReason: null,
        lastSyncAt: doneAt,
      });
      return {
        mode: 'incremental',
        status: 'completed',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount,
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
        });
        return {
          mode: 'incremental',
          status: 'auth_required',
          authReason: err.reason,
          collectionsProcessed,
          pagesFetched,
          itemsSaved,
          stoppedAtSeenCount,
        };
      }
      this.opts.logger?.error('Zhihu incremental sync failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
      this.opts.db.setSyncState('idle', { mode: 'incremental' });
      return {
        mode: 'incremental',
        status: 'error',
        collectionsProcessed,
        pagesFetched,
        itemsSaved,
        stoppedAtSeenCount,
      };
    } finally {
      this.running = false;
    }
  }

  async resume(): Promise<SyncRunSummary> {
    const syncState = this.opts.db.getSyncState();
    const collections = this.opts.db.listCollections();
    const hasPendingBackfill = collections.some((c) => c.selected && !c.backfillCompleted);
    if (syncState.mode === 'backfill' || (syncState.mode === null && hasPendingBackfill)) {
      return this.runBackfill({ reset: false });
    }
    return this.runIncremental();
  }
}
