import Database from 'better-sqlite3';
import path from 'node:path';

export type SyncState = 'idle' | 'syncing' | 'auth_required';
export type SyncMode = 'backfill' | 'incremental' | null;
export type ZhihuItemType = 'answer' | 'article' | 'pin' | 'zvideo' | 'deleted' | 'unknown';

export interface CollectionRecord {
  id: string;
  title: string;
  description: string;
  isPublic: boolean;
  itemCount: number;
  selected: boolean;
  backfillNextOffset: number;
  backfillCompleted: boolean;
  backfillFetchedCount: number;
  incrementalPending: boolean;
  incrementalNextOffset: number;
  incrementalCutoffEpoch: number;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface CollectionInput {
  id: string;
  title: string;
  description?: string;
  isPublic?: boolean;
  itemCount?: number;
}

export interface NormalizedItemRecord {
  externalId: string;
  canonicalUrl: string;
  collectionId: string;
  collectionName: string;
  itemType: ZhihuItemType;
  title: string;
  author: string;
  authorUrl: string;
  voteupCount: number;
  publishedAt: string | null;
  savedAt: string;
  contentHtml: string;
  excerpt: string;
  deletedUpstream: boolean;
}

export interface StoredFeedItem extends NormalizedItemRecord {
  collectionNames: string[];
}

export interface MediaRef {
  key: string;
  upstreamUrl: string;
}

export interface MediaCacheEntry {
  mediaKey: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  status: 'ok' | 'skipped_gif';
  lastAccessedAt: number;
  createdAt: number;
}

export interface BridgeStatusSnapshot {
  state: SyncState;
  mode: SyncMode;
  authRequired: boolean;
  authReason: string | null;
  lastSyncAt: string | null;
  failedCollectionIds: string[];
  totalItems: number;
  collections: Array<{
    id: string;
    title: string;
    isPublic: boolean;
    selected: boolean;
    cachedCount: number;
    upstreamCount: number;
    backfillCompleted: boolean;
    backfillNextOffset: number;
    lastSyncedAt: string | null;
  }>;
}

export interface FeedCursor {
  s: string;
  id: string;
}

export function encodeFeedCursor(cursor: FeedCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeFeedCursor(raw: string): FeedCursor | null {
  if (!raw || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { s?: unknown }).s === 'string' &&
      typeof (parsed as { id?: unknown }).id === 'string' &&
      (parsed as { s: string }).s.length > 0 &&
      (parsed as { id: string }).id.length > 0
    ) {
      return { s: (parsed as { s: string }).s, id: (parsed as { id: string }).id };
    }
  } catch {
    return null;
  }
  return null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bridge_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_public INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 1,
  backfill_next_offset INTEGER NOT NULL DEFAULT 0,
  backfill_completed INTEGER NOT NULL DEFAULT 0,
  backfill_fetched_count INTEGER NOT NULL DEFAULT 0,
  incremental_pending INTEGER NOT NULL DEFAULT 0,
  incremental_next_offset INTEGER NOT NULL DEFAULT 0,
  incremental_cutoff_epoch INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  external_id TEXT PRIMARY KEY,
  canonical_url TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  collection_name TEXT NOT NULL,
  item_type TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  author_url TEXT NOT NULL DEFAULT '',
  voteup_count INTEGER NOT NULL DEFAULT 0,
  published_at TEXT,
  saved_at TEXT NOT NULL,
  content_html TEXT NOT NULL DEFAULT '',
  excerpt TEXT NOT NULL DEFAULT '',
  deleted_upstream INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS item_collections (
  collection_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  collection_name TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  first_seen_epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, external_id),
  FOREIGN KEY (external_id) REFERENCES items(external_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_all_order
  ON items(saved_at DESC, external_id DESC);

CREATE INDEX IF NOT EXISTS idx_item_collections_order
  ON item_collections(collection_id, saved_at DESC, external_id DESC);

CREATE TABLE IF NOT EXISTS media_map (
  media_key TEXT PRIMARY KEY,
  upstream_url TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_cache_entries (
  media_key TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_cache_lru
  ON media_cache_entries(last_accessed_at ASC);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

interface RawCollectionRow {
  id: string;
  title: string;
  description: string;
  is_public: number;
  item_count: number;
  selected: number;
  backfill_next_offset: number;
  backfill_completed: number;
  backfill_fetched_count: number;
  incremental_pending: number;
  incremental_next_offset: number;
  incremental_cutoff_epoch: number;
  last_synced_at: string | null;
  updated_at: string;
}

interface RawItemRow {
  external_id: string;
  canonical_url: string;
  collection_id: string;
  collection_name: string;
  item_type: ZhihuItemType;
  title: string;
  author: string;
  author_url: string;
  voteup_count: number;
  published_at: string | null;
  saved_at: string;
  content_html: string;
  excerpt: string;
  deleted_upstream: number;
}

export class BridgeDatabase {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA_SQL);
    this.ensureColumn('collections', 'incremental_pending', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('collections', 'incremental_next_offset', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('collections', 'incremental_cutoff_epoch', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('item_collections', 'first_seen_epoch', 'INTEGER NOT NULL DEFAULT 0');
    // Initialize defaults if unset
    this.initMetaDefault('sync_state', 'idle');
    this.initMetaDefault('sync_mode', '');
    this.initMetaDefault('auth_reason', '');
    this.initMetaDefault('last_sync_at', '');
    this.initMetaDefault('last_failed_collections', '[]');
    this.initMetaDefault('sync_epoch', '1');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  allocateSyncEpoch(): number {
    const tx = this.db.transaction(() => {
      const current = Number(this.getMeta('sync_epoch')) || 1;
      const next = current + 1;
      this.setMeta('sync_epoch', String(next));
      return next;
    });
    return tx();
  }

  static openInDataDir(dataDir: string): BridgeDatabase {
    return new BridgeDatabase(path.join(dataDir, 'zhihu-bridge.db'));
  }

  close(): void {
    this.db.close();
  }

  private initMetaDefault(key: string, value: string): void {
    this.db.prepare('INSERT OR IGNORE INTO bridge_meta (key, value) VALUES (?, ?)').run(key, value);
  }

  getMeta(key: string): string {
    const row = this.db.prepare('SELECT value FROM bridge_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? '';
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO bridge_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  getSyncState(): {
    state: SyncState;
    mode: SyncMode;
    authReason: string | null;
    lastSyncAt: string | null;
    failedCollectionIds: string[];
  } {
    const rawState = this.getMeta('sync_state');
    const state: SyncState =
      rawState === 'syncing' || rawState === 'auth_required' ? rawState : 'idle';
    const rawMode = this.getMeta('sync_mode');
    const mode: SyncMode = rawMode === 'backfill' || rawMode === 'incremental' ? rawMode : null;
    const authReason = this.getMeta('auth_reason') || null;
    const lastSyncAt = this.getMeta('last_sync_at') || null;
    let failedCollectionIds: string[] = [];
    const rawFailed = this.getMeta('last_failed_collections');
    if (rawFailed) {
      try {
        const parsed = JSON.parse(rawFailed) as unknown;
        if (Array.isArray(parsed) && parsed.every((id) => typeof id === 'string')) {
          failedCollectionIds = parsed;
        }
      } catch {
        failedCollectionIds = [];
      }
    }
    return { state, mode, authReason, lastSyncAt, failedCollectionIds };
  }

  setSyncState(
    state: SyncState,
    opts?: {
      mode?: SyncMode;
      authReason?: string | null;
      lastSyncAt?: string | null;
      failedCollectionIds?: string[];
    },
  ): void {
    const tx = this.db.transaction(() => {
      this.setMeta('sync_state', state);
      if (opts?.mode !== undefined) {
        this.setMeta('sync_mode', opts.mode ?? '');
      }
      if (opts?.authReason !== undefined) {
        this.setMeta('auth_reason', opts.authReason ?? '');
      }
      if (opts?.lastSyncAt !== undefined) {
        this.setMeta('last_sync_at', opts.lastSyncAt ?? '');
      }
      if (opts?.failedCollectionIds !== undefined) {
        this.setMeta('last_failed_collections', JSON.stringify(opts.failedCollectionIds));
      }
    });
    tx();
  }

  /**
   * On startup, a previously running `'syncing'` process died mid-run. Reset
   * back to `'idle'` while keeping saved backfill cursors and `'auth_required'`
   * intact.
   */
  recoverInterruptedSync(): void {
    if (this.getMeta('sync_state') === 'syncing') {
      this.setMeta('sync_state', 'idle');
    }
  }

  upsertCollections(inputs: CollectionInput[], nowIso = new Date().toISOString()): void {
    const stmt = this.db.prepare(`
      INSERT INTO collections (id, title, description, is_public, item_count, updated_at)
      VALUES (@id, @title, @description, @isPublic, @itemCount, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        is_public = excluded.is_public,
        item_count = CASE WHEN excluded.item_count > 0 THEN excluded.item_count ELSE collections.item_count END,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction((rows: CollectionInput[]) => {
      for (const row of rows) {
        stmt.run({
          id: row.id,
          title: row.title,
          description: row.description ?? '',
          isPublic: row.isPublic ? 1 : 0,
          itemCount: row.itemCount ?? 0,
          updatedAt: nowIso,
        });
      }
    });
    tx(inputs);
  }

  private mapCollection(row: RawCollectionRow): CollectionRecord {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      isPublic: row.is_public === 1,
      itemCount: row.item_count,
      selected: row.selected === 1,
      backfillNextOffset: row.backfill_next_offset,
      backfillCompleted: row.backfill_completed === 1,
      backfillFetchedCount: row.backfill_fetched_count,
      incrementalPending: row.incremental_pending === 1,
      incrementalNextOffset: row.incremental_next_offset,
      incrementalCutoffEpoch: row.incremental_cutoff_epoch,
      lastSyncedAt: row.last_synced_at,
      updatedAt: row.updated_at,
    };
  }

  listCollections(): CollectionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM collections ORDER BY title COLLATE NOCASE ASC, id ASC')
      .all() as RawCollectionRow[];
    return rows.map((r) => this.mapCollection(r));
  }

  getCollection(id: string): CollectionRecord | null {
    const row = this.db.prepare('SELECT * FROM collections WHERE id = ?').get(id) as
      | RawCollectionRow
      | undefined;
    return row ? this.mapCollection(row) : null;
  }

  setSelectedCollections(selection: 'all' | string[]): void {
    const tx = this.db.transaction(() => {
      if (selection === 'all') {
        this.db.prepare('UPDATE collections SET selected = 1').run();
        return;
      }
      const wanted = new Set(selection);
      const rows = this.db.prepare('SELECT id FROM collections').all() as Array<{ id: string }>;
      const upd = this.db.prepare('UPDATE collections SET selected = ? WHERE id = ?');
      for (const row of rows) {
        upd.run(wanted.has(row.id) ? 1 : 0, row.id);
      }
    });
    tx();
  }

  resetBackfillProgress(collectionIds?: string[]): void {
    const tx = this.db.transaction(() => {
      if (!collectionIds || collectionIds.length === 0) {
        this.db
          .prepare('UPDATE collections SET backfill_next_offset = 0, backfill_completed = 0, backfill_fetched_count = 0')
          .run();
        return;
      }
      const stmt = this.db.prepare(
        'UPDATE collections SET backfill_next_offset = 0, backfill_completed = 0, backfill_fetched_count = 0 WHERE id = ?',
      );
      for (const id of collectionIds) {
        stmt.run(id);
      }
    });
    tx();
  }

  private upsertItemStmt() {
    return this.db.prepare(`
      INSERT INTO items (
        external_id, canonical_url, collection_id, collection_name, item_type,
        title, author, author_url, voteup_count, published_at, saved_at,
        content_html, excerpt, deleted_upstream, fetched_at
      ) VALUES (
        @externalId, @canonicalUrl, @collectionId, @collectionName, @itemType,
        @title, @author, @authorUrl, @voteupCount, @publishedAt, @savedAt,
        @contentHtml, @excerpt, @deletedUpstream, @fetchedAt
      )
      ON CONFLICT(external_id) DO UPDATE SET
        canonical_url = excluded.canonical_url,
        item_type = excluded.item_type,
        title = excluded.title,
        author = excluded.author,
        author_url = excluded.author_url,
        voteup_count = excluded.voteup_count,
        published_at = COALESCE(excluded.published_at, items.published_at),
        saved_at = CASE WHEN excluded.saved_at > items.saved_at THEN excluded.saved_at ELSE items.saved_at END,
        content_html = excluded.content_html,
        excerpt = excluded.excerpt,
        deleted_upstream = excluded.deleted_upstream,
        fetched_at = excluded.fetched_at
    `);
  }

  private upsertItemCollectionStmt() {
    return this.db.prepare(`
      INSERT INTO item_collections (collection_id, external_id, collection_name, saved_at, first_seen_epoch)
      VALUES (@collectionId, @externalId, @collectionName, @savedAt, @firstSeenEpoch)
      ON CONFLICT(collection_id, external_id) DO UPDATE SET
        collection_name = excluded.collection_name,
        saved_at = CASE WHEN excluded.saved_at > item_collections.saved_at THEN excluded.saved_at ELSE item_collections.saved_at END
    `);
  }

  private upsertMediaStmt() {
    return this.db.prepare(`
      INSERT INTO media_map (media_key, upstream_url, created_at)
      VALUES (@key, @upstreamUrl, @createdAt)
      ON CONFLICT(media_key) DO NOTHING
    `);
  }

  upsertMediaRefs(refs: MediaRef[], nowIso = new Date().toISOString()): void {
    if (refs.length === 0) return;
    const stmt = this.upsertMediaStmt();
    const tx = this.db.transaction((list: MediaRef[]) => {
      for (const ref of list) {
        stmt.run({ key: ref.key, upstreamUrl: ref.upstreamUrl, createdAt: nowIso });
      }
    });
    tx(refs);
  }

  checkpointBackfillPage(params: {
    collectionId: string;
    items: NormalizedItemRecord[];
    mediaRefs: MediaRef[];
    nextOffset: number;
    isEnd: boolean;
    fetchedInPage: number;
    syncedAt: string;
    totalCount?: number;
  }): void {
    const itemStmt = this.upsertItemStmt();
    const linkStmt = this.upsertItemCollectionStmt();
    const mediaStmt = this.upsertMediaStmt();
    const collStmt = this.db.prepare(`
      UPDATE collections SET
        backfill_next_offset = @nextOffset,
        backfill_completed = @completed,
        backfill_fetched_count = backfill_fetched_count + @fetchedInPage,
        item_count = CASE WHEN @totalCount > 0 THEN @totalCount ELSE item_count END,
        last_synced_at = @syncedAt,
        updated_at = @syncedAt
      WHERE id = @collectionId
    `);

    const tx = this.db.transaction(() => {
      const currentEpoch = Number(this.getMeta('sync_epoch')) || 1;
      for (const item of params.items) {
        itemStmt.run({
          ...item,
          deletedUpstream: item.deletedUpstream ? 1 : 0,
          fetchedAt: params.syncedAt,
        });
        linkStmt.run({
          collectionId: item.collectionId,
          externalId: item.externalId,
          collectionName: item.collectionName,
          savedAt: item.savedAt,
          firstSeenEpoch: currentEpoch,
        });
      }
      for (const ref of params.mediaRefs) {
        mediaStmt.run({ key: ref.key, upstreamUrl: ref.upstreamUrl, createdAt: params.syncedAt });
      }
      collStmt.run({
        collectionId: params.collectionId,
        nextOffset: params.nextOffset,
        completed: params.isEnd ? 1 : 0,
        fetchedInPage: params.fetchedInPage,
        totalCount: params.totalCount ?? 0,
        syncedAt: params.syncedAt,
      });
    });
    tx();
  }

  checkpointIncrementalPage(params: {
    collectionId: string;
    items: NormalizedItemRecord[];
    mediaRefs: MediaRef[];
    syncedAt: string;
    epoch: number;
    pending: boolean;
    nextOffset: number;
    totalCount?: number;
  }): void {
    const itemStmt = this.upsertItemStmt();
    const linkStmt = this.upsertItemCollectionStmt();
    const mediaStmt = this.upsertMediaStmt();
    const collStmt = this.db.prepare(`
      UPDATE collections SET
        item_count = CASE WHEN @totalCount > 0 THEN @totalCount ELSE item_count END,
        incremental_pending = @pending,
        incremental_next_offset = @nextOffset,
        incremental_cutoff_epoch = @cutoffEpoch,
        last_synced_at = @syncedAt,
        updated_at = @syncedAt
      WHERE id = @collectionId
    `);

    const tx = this.db.transaction(() => {
      for (const item of params.items) {
        itemStmt.run({
          ...item,
          deletedUpstream: item.deletedUpstream ? 1 : 0,
          fetchedAt: params.syncedAt,
        });
        linkStmt.run({
          collectionId: item.collectionId,
          externalId: item.externalId,
          collectionName: item.collectionName,
          savedAt: item.savedAt,
          firstSeenEpoch: params.epoch,
        });
      }
      for (const ref of params.mediaRefs) {
        mediaStmt.run({ key: ref.key, upstreamUrl: ref.upstreamUrl, createdAt: params.syncedAt });
      }
      collStmt.run({
        collectionId: params.collectionId,
        totalCount: params.totalCount ?? 0,
        pending: params.pending ? 1 : 0,
        nextOffset: params.pending ? params.nextOffset : 0,
        cutoffEpoch: params.pending ? params.epoch : 0,
        syncedAt: params.syncedAt,
      });
    });
    tx();
  }

  checkpointIncrementalItems(params: {
    collectionId: string;
    items: NormalizedItemRecord[];
    mediaRefs: MediaRef[];
    syncedAt: string;
    totalCount?: number;
  }): void {
    const epoch = Number(this.getMeta('sync_epoch')) || 1;
    this.checkpointIncrementalPage({
      ...params,
      epoch,
      pending: false,
      nextOffset: 0,
    });
  }

  hasCollectionItem(collectionId: string, externalId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM item_collections WHERE collection_id = ? AND external_id = ?')
      .get(collectionId, externalId) as { found: number } | undefined;
    return row !== undefined;
  }

  hasCollectionItemBeforeEpoch(
    collectionId: string,
    externalId: string,
    cutoffEpoch: number,
  ): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 AS found FROM item_collections WHERE collection_id = ? AND external_id = ? AND first_seen_epoch < ?',
      )
      .get(collectionId, externalId, cutoffEpoch) as { found: number } | undefined;
    return row !== undefined;
  }

  queryFeedItems(opts: {
    collectionId?: string;
    cursor?: FeedCursor | null;
    limit: number;
  }): { items: StoredFeedItem[]; nextCursor: FeedCursor | null } {
    const fetchLimit = opts.limit + 1;
    let rows: RawItemRow[];

    if (opts.collectionId) {
      if (opts.cursor) {
        rows = this.db
          .prepare(`
            SELECT i.*, ic.collection_id AS collection_id, ic.collection_name AS collection_name, ic.saved_at AS saved_at
            FROM item_collections ic
            JOIN items i ON i.external_id = ic.external_id
            WHERE ic.collection_id = ?
              AND (ic.saved_at < ? OR (ic.saved_at = ? AND ic.external_id < ?))
            ORDER BY ic.saved_at DESC, ic.external_id DESC
            LIMIT ?
          `)
          .all(opts.collectionId, opts.cursor.s, opts.cursor.s, opts.cursor.id, fetchLimit) as RawItemRow[];
      } else {
        rows = this.db
          .prepare(`
            SELECT i.*, ic.collection_id AS collection_id, ic.collection_name AS collection_name, ic.saved_at AS saved_at
            FROM item_collections ic
            JOIN items i ON i.external_id = ic.external_id
            WHERE ic.collection_id = ?
            ORDER BY ic.saved_at DESC, ic.external_id DESC
            LIMIT ?
          `)
          .all(opts.collectionId, fetchLimit) as RawItemRow[];
      }
    } else if (opts.cursor) {
      rows = this.db
        .prepare(`
          SELECT * FROM items
          WHERE saved_at < ? OR (saved_at = ? AND external_id < ?)
          ORDER BY saved_at DESC, external_id DESC
          LIMIT ?
        `)
        .all(opts.cursor.s, opts.cursor.s, opts.cursor.id, fetchLimit) as RawItemRow[];
    } else {
      rows = this.db
        .prepare(`
          SELECT * FROM items
          ORDER BY saved_at DESC, external_id DESC
          LIMIT ?
        `)
        .all(fetchLimit) as RawItemRow[];
    }

    const hasMore = rows.length > opts.limit;
    const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;

    const namesStmt = this.db.prepare(
      'SELECT collection_name FROM item_collections WHERE external_id = ? ORDER BY collection_name ASC',
    );
    const items: StoredFeedItem[] = pageRows.map((row) => {
      const colRows = namesStmt.all(row.external_id) as Array<{ collection_name: string }>;
      const collectionNames =
        colRows.length > 0
          ? Array.from(new Set(colRows.map((c) => c.collection_name)))
          : [row.collection_name];
      return {
        externalId: row.external_id,
        canonicalUrl: row.canonical_url,
        collectionId: row.collection_id,
        collectionName: row.collection_name,
        collectionNames,
        itemType: row.item_type,
        title: row.title,
        author: row.author,
        authorUrl: row.author_url,
        voteupCount: row.voteup_count,
        publishedAt: row.published_at,
        savedAt: row.saved_at,
        contentHtml: row.content_html,
        excerpt: row.excerpt,
        deletedUpstream: row.deleted_upstream === 1,
      };
    });

    const last = items.at(-1);
    const nextCursor = hasMore && last ? { s: last.savedAt, id: last.externalId } : null;
    return { items, nextCursor };
  }

  getTotalItemCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM items').get() as { cnt: number };
    return row.cnt;
  }

  getStatusSnapshot(): BridgeStatusSnapshot {
    const sync = this.getSyncState();
    const collections = this.listCollections();
    const countStmt = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM item_collections WHERE collection_id = ?',
    );
    return {
      state: sync.state,
      mode: sync.mode,
      authRequired: sync.state === 'auth_required',
      authReason: sync.authReason,
      lastSyncAt: sync.lastSyncAt,
      failedCollectionIds: sync.failedCollectionIds,
      totalItems: this.getTotalItemCount(),
      collections: collections.map((c) => {
        const countRow = countStmt.get(c.id) as { cnt: number };
        return {
          id: c.id,
          title: c.title,
          isPublic: c.isPublic,
          selected: c.selected,
          cachedCount: countRow.cnt,
          upstreamCount: c.itemCount,
          backfillCompleted: c.backfillCompleted,
          backfillNextOffset: c.backfillNextOffset,
          lastSyncedAt: c.lastSyncedAt,
        };
      }),
    };
  }

  getMediaUpstreamUrl(mediaKey: string): string | null {
    const row = this.db
      .prepare('SELECT upstream_url FROM media_map WHERE media_key = ?')
      .get(mediaKey) as { upstream_url: string } | undefined;
    return row?.upstream_url ?? null;
  }

  getMediaCacheEntry(mediaKey: string): MediaCacheEntry | null {
    const row = this.db
      .prepare('SELECT * FROM media_cache_entries WHERE media_key = ?')
      .get(mediaKey) as
      | {
          media_key: string;
          file_name: string;
          content_type: string;
          size_bytes: number;
          status: 'ok' | 'skipped_gif';
          last_accessed_at: number;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      mediaKey: row.media_key,
      fileName: row.file_name,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      status: row.status,
      lastAccessedAt: row.last_accessed_at,
      createdAt: row.created_at,
    };
  }

  touchMediaCacheEntry(mediaKey: string, accessedAt: number): void {
    this.db
      .prepare('UPDATE media_cache_entries SET last_accessed_at = ? WHERE media_key = ?')
      .run(accessedAt, mediaKey);
  }

  putMediaCacheEntry(entry: MediaCacheEntry): void {
    this.db
      .prepare(`
        INSERT INTO media_cache_entries (
          media_key, file_name, content_type, size_bytes, status, last_accessed_at, created_at
        ) VALUES (
          @mediaKey, @fileName, @contentType, @sizeBytes, @status, @lastAccessedAt, @createdAt
        )
        ON CONFLICT(media_key) DO UPDATE SET
          file_name = excluded.file_name,
          content_type = excluded.content_type,
          size_bytes = excluded.size_bytes,
          status = excluded.status,
          last_accessed_at = excluded.last_accessed_at
      `)
      .run(entry);
  }

  listMediaCacheEntriesOldestFirst(): MediaCacheEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM media_cache_entries ORDER BY last_accessed_at ASC, created_at ASC')
      .all() as Array<{
      media_key: string;
      file_name: string;
      content_type: string;
      size_bytes: number;
      status: 'ok' | 'skipped_gif';
      last_accessed_at: number;
      created_at: number;
    }>;
    return rows.map((row) => ({
      mediaKey: row.media_key,
      fileName: row.file_name,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      status: row.status,
      lastAccessedAt: row.last_accessed_at,
      createdAt: row.created_at,
    }));
  }

  deleteMediaCacheEntry(mediaKey: string): void {
    this.db.prepare('DELETE FROM media_cache_entries WHERE media_key = ?').run(mediaKey);
  }

  getTotalMediaCacheBytes(): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_cache_entries WHERE status = 'ok'")
      .get() as { total: number };
    return row.total;
  }

  createAdminSession(tokenHash: string, nowMs: number, ttlMs: number): void {
    this.db
      .prepare('INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(tokenHash, nowMs, nowMs + ttlMs);
  }

  verifyAdminSession(tokenHash: string, nowMs: number): boolean {
    const row = this.db
      .prepare('SELECT expires_at FROM admin_sessions WHERE token_hash = ?')
      .get(tokenHash) as { expires_at: number } | undefined;
    if (!row) return false;
    if (row.expires_at <= nowMs) {
      this.deleteAdminSession(tokenHash);
      return false;
    }
    return true;
  }

  deleteAdminSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
  }

  pruneExpiredAdminSessions(nowMs: number): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(nowMs);
  }
}
