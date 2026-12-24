import fs from 'node:fs';
import path from 'node:path';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface BridgeConfig {
  host: string;
  port: number;
  dataDir: string;
  feedToken: string;
  adminToken: string;
  publicUrl: string | null;
  trustProxy: boolean;
  cookieSecure: boolean;
  allowedOrigins: ReadonlySet<string>;
  syncIntervalMinutes: number;
  backfillMaxItems: number;
  pageDelayMinMs: number;
  pageDelayMaxMs: number;
  browserIdleMs: number;
  mediaCacheMaxBytes: number;
  mediaMaxWidth: number;
  mediaWebpQuality: number;
  mediaMaxGifBytes: number;
  mediaMaxFetchBytes: number;
  mediaFetchTimeoutMs: number;
  adminSessionTtlMs: number;
}

const MIN_TOKEN_LENGTH = 16;

function parseIntEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`${key} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function parseBoolEnv(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  throw new ConfigError(`${key} must be a boolean ('true' or 'false').`);
}

function parseOrigin(raw: string, varName: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${varName} contains an invalid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${varName} must use http:// or https://.`);
  }
  if (url.username || url.password) {
    throw new ConfigError(`${varName} must not contain credentials.`);
  }
  return url.origin;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const host = env.HOST?.trim() || '127.0.0.1';
  const port = parseIntEnv(env, 'PORT', 8090, 1, 65535);
  const dataDir = path.resolve(env.ZHIHU_BRIDGE_DATA_DIR?.trim() || './data');

  const feedToken = env.ZHIHU_BRIDGE_FEED_TOKEN?.trim() || '';
  if (feedToken.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `ZHIHU_BRIDGE_FEED_TOKEN is required and must be at least ${MIN_TOKEN_LENGTH} characters.`,
    );
  }

  const adminToken = env.ZHIHU_BRIDGE_ADMIN_TOKEN?.trim() || '';
  if (adminToken.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `ZHIHU_BRIDGE_ADMIN_TOKEN is required and must be at least ${MIN_TOKEN_LENGTH} characters.`,
    );
  }

  if (feedToken === adminToken) {
    throw new ConfigError(
      'ZHIHU_BRIDGE_ADMIN_TOKEN must be distinct from ZHIHU_BRIDGE_FEED_TOKEN.',
    );
  }

  const publicUrlRaw = env.ZHIHU_BRIDGE_PUBLIC_URL?.trim() || '';
  const publicUrl = publicUrlRaw ? parseOrigin(publicUrlRaw, 'ZHIHU_BRIDGE_PUBLIC_URL') : null;

  const trustProxy = parseBoolEnv(env, 'ZHIHU_BRIDGE_TRUST_PROXY', false);
  const defaultCookieSecure = env.NODE_ENV === 'production';
  const cookieSecure = parseBoolEnv(env, 'ZHIHU_BRIDGE_COOKIE_SECURE', defaultCookieSecure);

  const allowedOrigins = new Set<string>();
  const originsRaw = env.ZHIHU_BRIDGE_ALLOWED_ORIGINS?.trim();
  if (originsRaw) {
    for (const part of originsRaw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      allowedOrigins.add(parseOrigin(trimmed, 'ZHIHU_BRIDGE_ALLOWED_ORIGINS'));
    }
  }
  if (publicUrl) {
    allowedOrigins.add(publicUrl);
  }

  const syncIntervalMinutes = parseIntEnv(env, 'ZHIHU_BRIDGE_SYNC_INTERVAL_MINUTES', 60, 0, 10080);
  const backfillMaxItems = parseIntEnv(env, 'ZHIHU_BRIDGE_BACKFILL_MAX_ITEMS', 1000, 1, 10000);
  const pageDelayMinMs = parseIntEnv(env, 'ZHIHU_BRIDGE_PAGE_DELAY_MIN_MS', 2000, 0, 60000);
  const pageDelayMaxMs = parseIntEnv(env, 'ZHIHU_BRIDGE_PAGE_DELAY_MAX_MS', 4000, 0, 120000);
  if (pageDelayMaxMs < pageDelayMinMs) {
    throw new ConfigError(
      'ZHIHU_BRIDGE_PAGE_DELAY_MAX_MS must be greater than or equal to ZHIHU_BRIDGE_PAGE_DELAY_MIN_MS.',
    );
  }

  const browserIdleMs = parseIntEnv(env, 'ZHIHU_BRIDGE_BROWSER_IDLE_MS', 300_000, 1000, 86_400_000);
  const mediaCacheMb = parseIntEnv(env, 'ZHIHU_BRIDGE_MEDIA_CACHE_MB', 256, 1, 16384);
  const mediaMaxWidth = parseIntEnv(env, 'ZHIHU_BRIDGE_MEDIA_MAX_WIDTH', 1600, 64, 8192);
  const mediaWebpQuality = parseIntEnv(env, 'ZHIHU_BRIDGE_MEDIA_WEBP_QUALITY', 80, 1, 100);
  const mediaMaxGifBytes = parseIntEnv(
    env,
    'ZHIHU_BRIDGE_MEDIA_MAX_GIF_BYTES',
    5 * 1024 * 1024,
    1024,
    100 * 1024 * 1024,
  );
  const mediaMaxFetchBytes = parseIntEnv(
    env,
    'ZHIHU_BRIDGE_MEDIA_MAX_FETCH_BYTES',
    20 * 1024 * 1024,
    4096,
    100 * 1024 * 1024,
  );
  const mediaFetchTimeoutMs = parseIntEnv(
    env,
    'ZHIHU_BRIDGE_MEDIA_FETCH_TIMEOUT_MS',
    15_000,
    500,
    120_000,
  );
  const adminSessionTtlHours = parseIntEnv(
    env,
    'ZHIHU_BRIDGE_ADMIN_SESSION_TTL_HOURS',
    24,
    1,
    720,
  );

  return {
    host,
    port,
    dataDir,
    feedToken,
    adminToken,
    publicUrl,
    trustProxy,
    cookieSecure,
    allowedOrigins,
    syncIntervalMinutes,
    backfillMaxItems,
    pageDelayMinMs,
    pageDelayMaxMs,
    browserIdleMs,
    mediaCacheMaxBytes: mediaCacheMb * 1024 * 1024,
    mediaMaxWidth,
    mediaWebpQuality,
    mediaMaxGifBytes,
    mediaMaxFetchBytes,
    mediaFetchTimeoutMs,
    adminSessionTtlMs: adminSessionTtlHours * 3600 * 1000,
  };
}

/**
 * Ensures the configured data directory exists and is writable by the current
 * non-root user. Never attempts to chown mounted volumes.
 */
export function ensureDataDirWritable(dataDir: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    const gid = typeof process.getgid === 'function' ? process.getgid() : -1;
    throw new ConfigError(
      `Data directory "${dataDir}" is not writable by uid=${uid} gid=${gid} (${code}). ` +
        'Ensure the host directory or Docker volume is writable by the container user without chowning inside the container.',
    );
  }
}

export function createLogger(quiet = false): BridgeLogger {
  const write = (level: string, msg: string, fields?: Record<string, unknown>): void => {
    if (quiet) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg,
      ...(fields ?? {}),
    };
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  };
  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}

export interface BridgeLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}
