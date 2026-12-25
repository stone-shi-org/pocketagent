import path from 'node:path';
import { BridgeBrowserManager } from './browser.js';
import {
  ConfigError,
  createLogger,
  ensureDataDirWritable,
  loadConfigFromEnv,
} from './config.js';
import { BridgeDatabase } from './db.js';
import { MediaOptimizer } from './media.js';
import { BridgeServer } from './server.js';
import { ChromiumZhihuSource, SyncEngine } from './sync.js';

async function main(): Promise<void> {
  const logger = createLogger();
  let config;
  try {
    config = loadConfigFromEnv(process.env);
    ensureDataDirWritable(config.dataDir);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error(err.message);
      process.exit(78);
    }
    throw err;
  }

  const db = BridgeDatabase.openInDataDir(config.dataDir);
  db.recoverInterruptedSync();

  const browserManager = new BridgeBrowserManager({
    dataDir: config.dataDir,
    idleMs: config.browserIdleMs,
    logger,
  });

  const media = new MediaOptimizer({
    db,
    cacheDir: path.join(config.dataDir, 'media-cache'),
    maxCacheBytes: config.mediaCacheMaxBytes,
    maxWidth: config.mediaMaxWidth,
    webpQuality: config.mediaWebpQuality,
    maxGifBytes: config.mediaMaxGifBytes,
    maxFetchBytes: config.mediaMaxFetchBytes,
    fetchTimeoutMs: config.mediaFetchTimeoutMs,
  });

  const source = new ChromiumZhihuSource(browserManager);
  const sync = new SyncEngine({
    db,
    source,
    backfillMaxItems: config.backfillMaxItems,
    pageDelayMinMs: config.pageDelayMinMs,
    pageDelayMaxMs: config.pageDelayMaxMs,
    syncIntervalMinutes: config.syncIntervalMinutes,
    logger,
  });

  const server = new BridgeServer({
    config,
    db,
    media,
    sync,
    browserManager,
    logger,
  });

  const boundPort = await server.start();
  sync.startScheduler();
  logger.info('Zhihu Bridge listening', {
    host: config.host,
    port: boundPort,
    dataDir: config.dataDir,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down Zhihu Bridge', { signal });
    try {
      await server.close();
      db.close();
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
