import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page, Response as PlaywrightResponse } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeBrowserManager, type ManagedBrowserInstance } from '../src/browser.js';
import { BridgeDatabase } from '../src/db.js';
import {
  AuthRequiredError,
  ChromiumZhihuSource,
  SyncEngine,
  SyncFetchError,
  computeZhihuPageRequest,
  detectAuthGate,
  extractItemsFromInitialData,
  type CollectionPageResult,
  type ZhihuDataSource,
} from '../src/sync.js';

function makeAnswerEntry(id: number, createdSec: number) {
  return {
    type: 'collection_item',
    created: createdSec,
    content: {
      type: 'answer',
      id,
      question: { id: 1000 + id, title: `Question ${id}` },
      author: { name: `Author ${id}`, url_token: `author-${id}` },
      voteup_count: id * 10,
      created_time: createdSec - 100,
      content: `<p>Body ${id} <img data-original="https://pic1.zhimg.com/v2-${id}.jpg" src="data:image/svg+xml," /></p>`,
    },
  };
}

interface FakePageScenario {
  url?: string;
  status?: number;
  title?: string;
  bodyText?: string;
  initialDataJson?: string | null;
  apiResponses?: Array<{ url: string; status: number; body: unknown }>;
}

function createFakePlaywrightPage(
  onGoto: (targetUrl: string) => FakePageScenario,
): { page: Page; visitedUrls: string[]; closedCount: () => number } {
  const visitedUrls: string[] = [];
  let currentScenario: FakePageScenario = {};
  let currentUrl = 'about:blank';
  let closed = 0;
  const responseListeners = new Set<(res: PlaywrightResponse) => void>();

  const page = {
    on(event: string, listener: (res: PlaywrightResponse) => void) {
      if (event === 'response') responseListeners.add(listener);
    },
    off(event: string, listener: (res: PlaywrightResponse) => void) {
      if (event === 'response') responseListeners.delete(listener);
    },
    async goto(targetUrl: string) {
      visitedUrls.push(targetUrl);
      currentScenario = onGoto(targetUrl);
      currentUrl = currentScenario.url ?? targetUrl;
      for (const apiRes of currentScenario.apiResponses ?? []) {
        const fakeRes = {
          url: () => apiRes.url,
          status: () => apiRes.status,
          json: async () => apiRes.body,
        } as unknown as PlaywrightResponse;
        for (const listener of responseListeners) {
          listener(fakeRes);
        }
      }
      return { status: () => currentScenario.status ?? 200 };
    },
    url() {
      return currentUrl;
    },
    async title() {
      return currentScenario.title ?? 'Zhihu';
    },
    async evaluate(fn: () => unknown) {
      const src = fn.toString();
      if (src.includes('js-initialData')) {
        return currentScenario.initialDataJson ?? null;
      }
      if (src.includes('innerText')) {
        return currentScenario.bodyText ?? '';
      }
      return [];
    },
    async close() {
      closed += 1;
    },
  } as unknown as Page;

  return { page, visitedUrls, closedCount: () => closed };
}

describe('SyncEngine SQLite checkpointing, incremental stop-at-seen, and auth gates', () => {
  let tmpDir: string;
  let db: BridgeDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-sync-'));
    db = BridgeDatabase.openInDataDir(tmpDir);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('checkpoints backfill cursor per page and resumes cleanly after auth_required pause', async () => {
    const offsetsRequested: number[] = [];
    const delays: number[] = [];
    let failOnOffset2 = true;

    const source: ZhihuDataSource = {
      async fetchCollections() {
        return [{ id: 'c1', title: 'Tech', isPublic: false, itemCount: 6 }];
      },
      async fetchCollectionPage(_collectionId, offset, _limit): Promise<CollectionPageResult> {
        offsetsRequested.push(offset);
        if (offset === 0) {
          return {
            items: [makeAnswerEntry(6, 1735000600), makeAnswerEntry(5, 1735000500)],
            isEnd: false,
            nextOffset: 2,
            totalCount: 6,
          };
        }
        if (offset === 2) {
          if (failOnOffset2) {
            throw new AuthRequiredError('http_403');
          }
          return {
            items: [makeAnswerEntry(4, 1735000400), makeAnswerEntry(3, 1735000300)],
            isEnd: false,
            nextOffset: 4,
            totalCount: 6,
          };
        }
        return {
          items: [makeAnswerEntry(2, 1735000200), makeAnswerEntry(1, 1735000100)],
          isEnd: true,
          nextOffset: 6,
          totalCount: 6,
        };
      },
    };

    const engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 2000,
      pageDelayMaxMs: 4000,
      pageSize: 2,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const first = await engine.runBackfill();
    expect(first.status).toBe('auth_required');
    expect(first.authReason).toBe('http_403');
    expect(first.itemsSaved).toBe(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]!).toBeGreaterThanOrEqual(2000);
    expect(delays[0]!).toBeLessThanOrEqual(4000);

    // State & cursor persisted in SQLite across restart.
    db.close();
    db = BridgeDatabase.openInDataDir(tmpDir);
    expect(db.getSyncState().state).toBe('auth_required');
    expect(db.getSyncState().authReason).toBe('http_403');
    const colAfterPause = db.getCollection('c1');
    expect(colAfterPause?.backfillNextOffset).toBe(2);
    expect(colAfterPause?.backfillCompleted).toBe(false);
    expect(db.getTotalItemCount()).toBe(2);

    // Human signs in on /auth -> now offset 2 succeeds -> resume continues from saved cursor 2.
    failOnOffset2 = false;
    const resumedEngine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 2,
      sleep: async () => undefined,
    });

    const resumed = await resumedEngine.resume();
    expect(resumed.status).toBe('completed');
    expect(resumed.itemsSaved).toBe(4);
    expect(offsetsRequested).toEqual([0, 2, 2, 4]);
    expect(db.getSyncState().state).toBe('idle');
    expect(db.getTotalItemCount()).toBe(6);
    expect(db.getCollection('c1')?.backfillCompleted).toBe(true);
    expect(db.getCollection('c1')?.backfillNextOffset).toBe(6);
  });

  it('never marks backfill complete on slow/empty unconfirmed fetch and keeps cursor intact', async () => {
    db.upsertCollections([{ id: 'c1', title: 'Tech', isPublic: false, itemCount: 10 }]);

    let call = 0;
    const source: ZhihuDataSource = {
      async fetchCollections() {
        return [{ id: 'c1', title: 'Tech' }];
      },
      async fetchCollectionPage(_cid, offset): Promise<CollectionPageResult> {
        call += 1;
        if (offset === 0) {
          return {
            items: [makeAnswerEntry(10, 1735001000), makeAnswerEntry(9, 1735000900)],
            isEnd: false,
            nextOffset: 2,
            totalCount: 10,
          };
        }
        // Simulate empty unconfirmed fetch (e.g. slow XHR / missing SSR data).
        if (call === 2) {
          return { items: [], isEnd: false, nextOffset: offset };
        }
        return {
          items: [makeAnswerEntry(8, 1735000800)],
          isEnd: true,
          nextOffset: 3,
          totalCount: 3,
        };
      },
    };

    const engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 2,
    });

    const first = await engine.runBackfill();
    expect(first.status).toBe('error');
    expect(db.getCollection('c1')?.backfillCompleted).toBe(false);
    expect(db.getCollection('c1')?.backfillNextOffset).toBe(2);

    const retry = await engine.runBackfill();
    expect(retry.status).toBe('completed');
    expect(db.getCollection('c1')?.backfillCompleted).toBe(true);
    expect(db.getCollection('c1')?.backfillNextOffset).toBe(3);
  });

  it('incremental sync reads newest-first and stops immediately at the first seen item ID', async () => {
    db.upsertCollections([{ id: 'c1', title: 'Reading', isPublic: false, itemCount: 10 }]);
    db.checkpointBackfillPage({
      collectionId: 'c1',
      items: [
        {
          externalId: 'zhihu:answer:100',
          canonicalUrl: 'https://www.zhihu.com/question/1100/answer/100',
          collectionId: 'c1',
          collectionName: 'Reading',
          itemType: 'answer',
          title: 'Question 100',
          author: 'Author 100',
          authorUrl: '',
          voteupCount: 100,
          publishedAt: '2026-01-01T00:00:00.000Z',
          savedAt: '2026-01-01T01:00:00.000Z',
          contentHtml: '<p>Old 100</p>',
          excerpt: 'Old 100',
          deletedUpstream: false,
        },
        {
          externalId: 'zhihu:answer:99',
          canonicalUrl: 'https://www.zhihu.com/question/1099/answer/99',
          collectionId: 'c1',
          collectionName: 'Reading',
          itemType: 'answer',
          title: 'Question 99',
          author: 'Author 99',
          authorUrl: '',
          voteupCount: 99,
          publishedAt: '2026-01-01T00:00:00.000Z',
          savedAt: '2026-01-01T00:30:00.000Z',
          contentHtml: '<p>Old 99</p>',
          excerpt: 'Old 99',
          deletedUpstream: false,
        },
      ],
      mediaRefs: [],
      nextOffset: 2,
      isEnd: true,
      fetchedInPage: 2,
      syncedAt: '2026-01-01T02:00:00.000Z',
    });

    const pagesRequested: number[] = [];
    const source: ZhihuDataSource = {
      async fetchCollections() {
        return [{ id: 'c1', title: 'Reading' }];
      },
      async fetchCollectionPage(_cid, offset): Promise<CollectionPageResult> {
        pagesRequested.push(offset);
        if (offset === 0) {
          return {
            items: [
              makeAnswerEntry(102, 1736000200),
              makeAnswerEntry(101, 1736000100),
              makeAnswerEntry(100, 1735700000),
              makeAnswerEntry(98, 1735600000),
            ],
            isEnd: false,
            nextOffset: 4,
          };
        }
        throw new Error('Incremental sync must NOT request page 2 after hitting seen item!');
      },
    };

    const engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 4,
    });

    const summary = await engine.runIncremental();
    expect(summary.status).toBe('completed');
    expect(summary.pagesFetched).toBe(1);
    expect(summary.itemsSaved).toBe(2);
    expect(summary.stoppedAtSeenCount).toBe(1);
    expect(pagesRequested).toEqual([0]);

    expect(db.hasCollectionItem('c1', 'zhihu:answer:102')).toBe(true);
    expect(db.hasCollectionItem('c1', 'zhihu:answer:101')).toBe(true);
    expect(db.hasCollectionItem('c1', 'zhihu:answer:98')).toBe(false);
    expect(db.getTotalItemCount()).toBe(4);
  });

  it('persists incremental watermark/resume cursor so an interrupted incremental sync closes the gap without losing items', async () => {
    db.upsertCollections([{ id: 'c1', title: 'Reading', isPublic: false, itemCount: 10 }]);
    db.checkpointBackfillPage({
      collectionId: 'c1',
      items: [
        {
          externalId: 'zhihu:answer:100',
          canonicalUrl: 'https://www.zhihu.com/question/1100/answer/100',
          collectionId: 'c1',
          collectionName: 'Reading',
          itemType: 'answer',
          title: 'Question 100',
          author: 'Author 100',
          authorUrl: '',
          voteupCount: 100,
          publishedAt: '2026-01-01T00:00:00.000Z',
          savedAt: '2026-01-01T01:00:00.000Z',
          contentHtml: '<p>Old 100</p>',
          excerpt: 'Old 100',
          deletedUpstream: false,
        },
      ],
      mediaRefs: [],
      nextOffset: 1,
      isEnd: true,
      fetchedInPage: 1,
      syncedAt: '2026-01-01T02:00:00.000Z',
    });

    let failPage2 = true;
    const requestedOffsets: number[] = [];
    const source: ZhihuDataSource = {
      async fetchCollections() {
        return [{ id: 'c1', title: 'Reading' }];
      },
      async fetchCollectionPage(_cid, offset): Promise<CollectionPageResult> {
        requestedOffsets.push(offset);
        if (offset === 0) {
          return {
            items: [makeAnswerEntry(104, 1736000400), makeAnswerEntry(103, 1736000300)],
            isEnd: false,
            nextOffset: 2,
          };
        }
        if (offset === 2) {
          if (failPage2) {
            throw new SyncFetchError('Transient network failure on page 2');
          }
          // Even if a new item shifted 103 down into offset 2, 103 was committed in
          // the SAME incremental epoch so it must NOT falsely stop gap closure!
          return {
            items: [makeAnswerEntry(103, 1736000300), makeAnswerEntry(102, 1736000200)],
            isEnd: false,
            nextOffset: 4,
          };
        }
        return {
          items: [makeAnswerEntry(101, 1736000100), makeAnswerEntry(100, 1735700000)],
          isEnd: false,
          nextOffset: 6,
        };
      },
    };

    const engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 1000,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 2,
    });

    // Run 1 commits page 1 (104, 103) and fails on page 2.
    const run1 = await engine.runIncremental();
    expect(run1.status).toBe('error');
    expect(db.hasCollectionItem('c1', 'zhihu:answer:104')).toBe(true);
    expect(db.hasCollectionItem('c1', 'zhihu:answer:103')).toBe(true);
    const colMid = db.getCollection('c1');
    expect(colMid?.incrementalPending).toBe(true);
    expect(colMid?.incrementalNextOffset).toBe(2);
    expect(colMid?.incrementalCutoffEpoch).toBeGreaterThan(1);

    // Run 2 resumes from offset 2 and closes the gap through 102 and 101 until hitting pre-existing 100!
    failPage2 = false;
    const run2 = await engine.runIncremental();
    expect(run2.status).toBe('completed');
    expect(run2.stoppedAtSeenCount).toBe(1);
    expect(requestedOffsets).toEqual([0, 2, 2, 4]);
    expect(db.hasCollectionItem('c1', 'zhihu:answer:102')).toBe(true);
    expect(db.hasCollectionItem('c1', 'zhihu:answer:101')).toBe(true);
    expect(db.getCollection('c1')?.incrementalPending).toBe(false);
    expect(db.getCollection('c1')?.incrementalNextOffset).toBe(0);
    expect(db.getTotalItemCount()).toBe(5);
  });

  it('computes Zhihu ?page= from a fixed page size independent of shrinking backfill budget', async () => {
    expect(computeZhihuPageRequest(0, 20)).toEqual({ pageNum: 1, inPageOffset: 0, pageStartOffset: 0 });
    expect(computeZhihuPageRequest(20, 20)).toEqual({ pageNum: 2, inPageOffset: 0, pageStartOffset: 20 });
    expect(computeZhihuPageRequest(25, 20)).toEqual({ pageNum: 2, inPageOffset: 5, pageStartOffset: 20 });
    expect(computeZhihuPageRequest(990, 20)).toEqual({ pageNum: 50, inPageOffset: 10, pageStartOffset: 980 });

    db.upsertCollections([{ id: 'c1', title: 'Big', isPublic: false, itemCount: 40 }]);
    const all40 = Array.from({ length: 40 }, (_, i) => makeAnswerEntry(40 - i, 1736000000 - i * 10));
    const seenCalls: Array<{ offset: number; limit: number; pageNum: number }> = [];

    const source: ZhihuDataSource = {
      async fetchCollections() {
        return [{ id: 'c1', title: 'Big' }];
      },
      async fetchCollectionPage(_cid, offset, limit): Promise<CollectionPageResult> {
        const req = computeZhihuPageRequest(offset, 20);
        seenCalls.push({ offset, limit, pageNum: req.pageNum });
        const pageFull = all40.slice(req.pageStartOffset, req.pageStartOffset + 20);
        const sliced = pageFull.slice(req.inPageOffset);
        return {
          items: sliced,
          isEnd: req.pageStartOffset + pageFull.length >= all40.length,
          nextOffset: offset + sliced.length,
          totalCount: all40.length,
        };
      },
    };

    // Budget 25 with fixed pageSize 20 -> page 2 has remainingBudget 5, MUST still pass limit=20 and NOT mark complete!
    const run1Engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 25,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 20,
    });
    const run1 = await run1Engine.runBackfill();
    expect(run1.status).toBe('completed');
    expect(run1.itemsSaved).toBe(25);
    expect(seenCalls).toEqual([
      { offset: 0, limit: 20, pageNum: 1 },
      { offset: 20, limit: 20, pageNum: 2 },
    ]);
    expect(db.getCollection('c1')?.backfillCompleted).toBe(false);
    expect(db.getCollection('c1')?.backfillNextOffset).toBe(25);

    // Resuming finishes items 25..39 cleanly from page 2 (inPageOffset=5) and marks complete!
    const run2Engine = new SyncEngine({
      db,
      source,
      backfillMaxItems: 25,
      pageDelayMinMs: 0,
      pageDelayMaxMs: 0,
      pageSize: 20,
    });
    const run2 = await run2Engine.runBackfill();
    expect(run2.status).toBe('completed');
    expect(run2.itemsSaved).toBe(15);
    expect(seenCalls.at(-1)).toEqual({ offset: 25, limit: 20, pageNum: 2 });
    expect(db.getCollection('c1')?.backfillCompleted).toBe(true);
    expect(db.getTotalItemCount()).toBe(40);
  });

  it('detects auth gates without false positives on favorite titles containing 验证码 when data arrived', () => {
    expect(detectAuthGate({ url: 'https://www.zhihu.com/collections/mine', status: 403, hasData: true })).toBe(
      'http_403',
    );
    expect(detectAuthGate({ url: 'https://www.zhihu.com/collections/mine', status: 401, hasData: true })).toBe(
      'http_401',
    );
    expect(
      detectAuthGate({ url: 'https://www.zhihu.com/signin?next=%2Fcollections%2Fmine', status: 200, hasData: true }),
    ).toBe('login_redirect');
    expect(
      detectAuthGate({ url: 'https://www.zhihu.com/account/unhuman?type=unhuman', status: 200, hasData: true }),
    ).toBe('verification_challenge');

    // Text markers trigger ONLY when no data arrived (`hasData: false`).
    expect(
      detectAuthGate({
        url: 'https://www.zhihu.com/collection/123',
        status: 200,
        bodySnippet: '如何识别验证码与人机验证原理',
        hasData: true,
      }),
    ).toBeNull();
    expect(
      detectAuthGate({
        url: 'https://www.zhihu.com/collection/123',
        status: 200,
        bodySnippet: '请完成安全验证后继续访问',
        hasData: false,
      }),
    ).toBe('verification_challenge');
  });

  it('ChromiumZhihuSource isolates sync tabs from /auth, ignores 验证码 in favorite titles when data arrives, fails on empty fetch, and paginates collections', async () => {
    let interactivePageAccessed = false;
    let openedSyncPages = 0;
    let closedSyncPages = 0;

    let scenarioHandler: (url: string) => FakePageScenario = () => ({});

    const fakeInstance: ManagedBrowserInstance = {
      viewportWidth: 412,
      viewportHeight: 820,
      getPage: () => {
        interactivePageAccessed = true;
        throw new Error('Sync must NOT touch the interactive /auth page!');
      },
      openSyncPage: async () => {
        openedSyncPages += 1;
        const fake = createFakePlaywrightPage((u) => scenarioHandler(u));
        const origClose = fake.page.close.bind(fake.page);
        (fake.page as unknown as { close: () => Promise<void> }).close = async () => {
          closedSyncPages += 1;
          await origClose();
        };
        return fake.page;
      },
      getCurrentUrl: () => 'https://www.zhihu.com/signin',
      navigate: async (u) => u,
      reload: async () => undefined,
      goBack: async () => undefined,
      tap: async () => undefined,
      scroll: async () => undefined,
      typeText: async () => undefined,
      pressKey: async () => undefined,
      startScreencast: async () => async () => undefined,
      captureScreenshot: async () => ({ data: '', width: 412, height: 820, timestamp: 0 }),
      closeGracefully: async () => undefined,
      isClosed: () => false,
    };

    const manager = new BridgeBrowserManager({
      dataDir: tmpDir,
      idleMs: 60_000,
      launcher: async () => fakeInstance,
    });

    const source = new ChromiumZhihuSource(manager, {
      webPageSize: 20,
      dataWaitMs: 60,
      now: () => Date.parse('2026-12-24T20:00:00.000Z'),
    });

    // 1. Valid page whose body text mentions `验证码` in a favorite title must NOT throw AuthRequiredError.
    scenarioHandler = () => ({
      status: 200,
      bodyText: '如何破解验证码算法 - 收藏夹',
      apiResponses: [
        {
          url: 'https://www.zhihu.com/api/v4/collections/777/items?offset=0&limit=20',
          status: 200,
          body: {
            data: [makeAnswerEntry(1, 1736000000)],
            paging: { is_end: true, totals: 1 },
          },
        },
      ],
    });
    const okPage = await source.fetchCollectionPage('777', 0, 5);
    expect(okPage.items).toHaveLength(1);
    expect(okPage.isEnd).toBe(true);
    expect(interactivePageAccessed).toBe(false);
    expect(openedSyncPages).toBe(1);
    expect(closedSyncPages).toBe(1);

    // 2. Slow/empty page with no API response and no SSR data throws SyncFetchError (never marks end!).
    scenarioHandler = () => ({
      status: 200,
      bodyText: 'Loading...',
      initialDataJson: null,
      apiResponses: [],
    });
    await expect(source.fetchCollectionPage('777', 20, 20)).rejects.toBeInstanceOf(SyncFetchError);

    // 3. Collection discovery paginates across multiple pages until paging.is_end === true.
    const discoveredUrls: string[] = [];
    scenarioHandler = (targetUrl) => {
      discoveredUrls.push(targetUrl);
      if (targetUrl.includes('page=2')) {
        return {
          status: 200,
          apiResponses: [
            {
              url: 'https://www.zhihu.com/api/v4/people/me/collections?offset=20',
              status: 200,
              body: {
                data: [{ id: 'c2', title: 'Page 2 Collection', is_public: false, item_count: 3 }],
                paging: { is_end: true, totals: 2 },
              },
            },
          ],
        };
      }
      return {
        status: 200,
        apiResponses: [
          {
            url: 'https://www.zhihu.com/api/v4/people/me/collections?offset=0',
            status: 200,
            body: {
              data: [{ id: 'c1', title: 'Page 1 Collection', is_public: true, item_count: 5 }],
              paging: { is_end: false, totals: 2 },
            },
          },
        ],
      };
    };
    const collections = await source.fetchCollections();
    expect(collections.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(discoveredUrls).toEqual([
      'https://www.zhihu.com/collections/mine',
      'https://www.zhihu.com/collections/mine?page=2',
    ]);
    expect(interactivePageAccessed).toBe(false);
    await manager.shutdown();
  });

  it('extractItemsFromInitialData assigns fetch-anchored newest-first saved_at timestamps on SSR fallback', () => {
    const fetchMs = Date.parse('2026-12-24T20:00:00.000Z');
    const extracted = extractItemsFromInitialData(
      {
        initialState: {
          entities: {
            favlists: { '9001': { itemCount: 2 } },
            answers: {
              '111': { id: '111', question: { id: 1, title: 'Old 2018 Answer' }, createdTime: 1514764800 },
              '222': { id: '222', question: { id: 2, title: 'Older 2017 Answer' }, createdTime: 1483228800 },
            },
          },
          collections: {
            items: {
              '9001': {
                ids: [
                  { contentId: '111', contentType: 'answer' },
                  { contentId: '222', contentType: 'answer' },
                ],
              },
            },
          },
        },
      },
      '9001',
      fetchMs,
    );

    expect(extracted.hasCollectionState).toBe(true);
    expect(extracted.items).toHaveLength(2);
    expect(extracted.items[0]!.saved_at).toBe('2026-12-24T20:00:00.000Z');
    expect(extracted.items[1]!.saved_at).toBe('2026-12-24T19:59:59.000Z');
  });

  it('launches Chromium on demand and shuts down via closeGracefully (Browser.close) after idle timeout', async () => {
    vi.useFakeTimers();
    try {
      let launchCount = 0;
      let closeGracefullyCount = 0;
      let closed = false;

      const fakeInstance: ManagedBrowserInstance = {
        viewportWidth: 412,
        viewportHeight: 820,
        getPage: () => {
          throw new Error('unused');
        },
        openSyncPage: async () => {
          throw new Error('unused');
        },
        getCurrentUrl: () => 'https://www.zhihu.com/signin',
        navigate: async (u) => u,
        reload: async () => undefined,
        goBack: async () => undefined,
        tap: async () => undefined,
        scroll: async () => undefined,
        typeText: async () => undefined,
        pressKey: async () => undefined,
        startScreencast: async () => async () => undefined,
        captureScreenshot: async () => ({ data: '', width: 412, height: 820, timestamp: 0 }),
        closeGracefully: async () => {
          closeGracefullyCount += 1;
          closed = true;
        },
        isClosed: () => closed,
      };

      const manager = new BridgeBrowserManager({
        dataDir: tmpDir,
        idleMs: 1000,
        launcher: async () => {
          launchCount += 1;
          closed = false;
          return fakeInstance;
        },
      });

      expect(manager.isRunning()).toBe(false);
      expect(launchCount).toBe(0);

      const lease1 = await manager.acquireLease();
      const lease2 = await manager.acquireLease();
      expect(launchCount).toBe(1);
      expect(manager.isRunning()).toBe(true);

      lease1.release();
      await vi.advanceTimersByTimeAsync(2000);
      expect(closeGracefullyCount).toBe(0);
      expect(manager.isRunning()).toBe(true);

      lease2.release();
      await vi.advanceTimersByTimeAsync(1100);
      expect(closeGracefullyCount).toBe(1);
      expect(manager.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
