import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeBrowserManager, type ManagedBrowserInstance } from '../src/browser.js';
import { BridgeDatabase } from '../src/db.js';
import {
  AuthRequiredError,
  SyncEngine,
  detectAuthGate,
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

    // First backfill run fetches page 1 (offset 0 -> cursor 2), sleeps jittered delay, then hits 403 at offset 2.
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

    // Human signs in on /auth -> now offset 2 succeeds -> resume continues from saved cursor 2!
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

  it('incremental sync reads newest-first and stops immediately at the first seen item ID', async () => {
    db.upsertCollections([{ id: 'c1', title: 'Reading', isPublic: false, itemCount: 10 }]);
    // Seed previously cached items 100 and 99.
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
          // 102 and 101 are new; 100 is already cached; 98 should NOT be saved or cause page 2 fetch.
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

  it('detects login redirects, HTTP 401/403, and verification challenges without bypassing', () => {
    expect(detectAuthGate({ url: 'https://www.zhihu.com/collections/mine', status: 403 })).toBe('http_403');
    expect(detectAuthGate({ url: 'https://www.zhihu.com/collections/mine', status: 401 })).toBe('http_401');
    expect(detectAuthGate({ url: 'https://www.zhihu.com/signin?next=%2Fcollections%2Fmine', status: 200 })).toBe(
      'login_redirect',
    );
    expect(detectAuthGate({ url: 'https://www.zhihu.com/account/unhuman?type=unhuman', status: 200 })).toBe(
      'verification_challenge',
    );
    expect(
      detectAuthGate({
        url: 'https://www.zhihu.com/collection/123',
        status: 200,
        bodySnippet: '请完成安全验证后继续访问',
      }),
    ).toBe('verification_challenge');
    expect(
      detectAuthGate({
        url: 'https://www.zhihu.com/collection/123',
        status: 200,
        title: 'AI Systems - 知乎',
        bodySnippet: 'Normal collection items...',
      }),
    ).toBeNull();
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

      // Idle at boot: zero Chromium launches.
      expect(manager.isRunning()).toBe(false);
      expect(launchCount).toBe(0);

      // Acquire lease launches Chromium once.
      const lease1 = await manager.acquireLease();
      const lease2 = await manager.acquireLease();
      expect(launchCount).toBe(1);
      expect(manager.isRunning()).toBe(true);

      // Releasing only one lease does NOT start idle shutdown.
      lease1.release();
      await vi.advanceTimersByTimeAsync(2000);
      expect(closeGracefullyCount).toBe(0);
      expect(manager.isRunning()).toBe(true);

      // Releasing final lease schedules idle shutdown via Browser.close.
      lease2.release();
      await vi.advanceTimersByTimeAsync(1100);
      expect(closeGracefullyCount).toBe(1);
      expect(manager.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
