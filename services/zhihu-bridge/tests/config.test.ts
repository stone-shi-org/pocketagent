import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, ensureDataDirWritable, loadConfigFromEnv } from '../src/config.js';

describe('loadConfigFromEnv and dataDir checks', () => {
  const validEnv: NodeJS.ProcessEnv = {
    ZHIHU_BRIDGE_FEED_TOKEN: 'feed-token-1234567890abcdef',
    ZHIHU_BRIDGE_ADMIN_TOKEN: 'admin-token-0987654321fedcba',
  };

  it('loads sensible defaults when required tokens are provided', () => {
    const cfg = loadConfigFromEnv(validEnv);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.port).toBe(8090);
    expect(cfg.backfillMaxItems).toBe(1000);
    expect(cfg.pageDelayMinMs).toBe(2000);
    expect(cfg.pageDelayMaxMs).toBe(4000);
    expect(cfg.mediaMaxWidth).toBe(1600);
    expect(cfg.mediaWebpQuality).toBe(80);
    expect(cfg.mediaMaxGifBytes).toBe(5 * 1024 * 1024);
    expect(cfg.mediaCacheMaxBytes).toBe(256 * 1024 * 1024);
  });

  it('rejects missing, short, or identical feed/admin tokens', () => {
    expect(() => loadConfigFromEnv({})).toThrow(ConfigError);
    expect(() =>
      loadConfigFromEnv({
        ZHIHU_BRIDGE_FEED_TOKEN: 'short',
        ZHIHU_BRIDGE_ADMIN_TOKEN: 'admin-token-0987654321fedcba',
      }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfigFromEnv({
        ZHIHU_BRIDGE_FEED_TOKEN: 'same-token-1234567890abcdef',
        ZHIHU_BRIDGE_ADMIN_TOKEN: 'same-token-1234567890abcdef',
      }),
    ).toThrow(ConfigError);
  });

  it('verifies data directory writability without chowning', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zhihu-bridge-cfg-'));
    try {
      expect(() => ensureDataDirWritable(tmp)).not.toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
