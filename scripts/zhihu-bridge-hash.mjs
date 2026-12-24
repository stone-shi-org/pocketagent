#!/usr/bin/env node
/**
 * Deterministic SHA-256 content hash for `services/zhihu-bridge/**` (PA-344).
 *
 * Shared by `scripts/zhihu-bridge-check.sh` and `scripts/build-zhihu-bridge.sh`
 * so test verification, Docker change detection, and `src-<hash12>` image tags
 * always agree on the exact same input set.
 *
 * Usage:
 *   node scripts/zhihu-bridge-hash.mjs [dir]            # 64-char hex SHA-256 content hash
 *   node scripts/zhihu-bridge-hash.mjs --tag [dir]      # immutable image tag `src-<hash12>`
 *   node scripts/zhihu-bridge-hash.mjs --lockfile [dir] # 64-char hex SHA-256 of package-lock.json
 *   node scripts/zhihu-bridge-hash.mjs --files [dir]    # sorted POSIX relative paths hashed
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ZHIHU_BRIDGE_DIR = path.join(REPO_ROOT, 'services', 'zhihu-bridge');

/**
 * Directory/file names excluded from the sidecar content hash at any depth.
 * `.env*` is additionally excluded by prefix check so local secrets or runtime
 * state never perturb build cache keys or leak into hashes.
 */
export const EXCLUDED_NAMES = new Set(['node_modules', 'dist', 'data']);

export function isExcludedEntry(name) {
  return EXCLUDED_NAMES.has(name) || name.startsWith('.env');
}

function compareCodepoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Collects every non-excluded regular file under `rootDir` as a sorted list of
 * POSIX-separated relative paths. Sorting uses codepoint order rather than
 * `localeCompare` so hashes are identical across locales and platforms.
 */
export function collectZhihuBridgeFiles(rootDir = DEFAULT_ZHIHU_BRIDGE_DIR) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`zhihu-bridge directory not found: ${resolvedRoot}`);
  }

  const relPaths = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (isExcludedEntry(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(resolvedRoot, full).split(path.sep).join('/');
        relPaths.push(rel);
      }
    }
  }

  walk(resolvedRoot);
  relPaths.sort(compareCodepoints);
  return relPaths;
}

/**
 * Computes a deterministic SHA-256 hex digest over sorted relative paths,
 * byte lengths, and raw bytes of all non-excluded files under `rootDir`.
 */
export function computeZhihuBridgeHash(rootDir = DEFAULT_ZHIHU_BRIDGE_DIR) {
  const resolvedRoot = path.resolve(rootDir);
  const relPaths = collectZhihuBridgeFiles(resolvedRoot);
  const hash = crypto.createHash('sha256');
  for (const rel of relPaths) {
    const content = fs.readFileSync(path.join(resolvedRoot, rel));
    hash.update(rel);
    hash.update('\0');
    hash.update(String(content.length));
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Converts a hex content hash into the immutable Docker tag `src-<hash12>`. */
export function zhihuBridgeSourceTag(contentHash) {
  const normalized = String(contentHash ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{12,}$/.test(normalized)) {
    throw new Error(`Invalid zhihu-bridge content hash: '${contentHash}'`);
  }
  return `src-${normalized.slice(0, 12)}`;
}

/** Computes the SHA-256 hex digest of `package-lock.json` for install caching. */
export function computeZhihuBridgeLockfileHash(rootDir = DEFAULT_ZHIHU_BRIDGE_DIR) {
  const lockfilePath = path.join(path.resolve(rootDir), 'package-lock.json');
  if (!fs.existsSync(lockfilePath) || !fs.statSync(lockfilePath).isFile()) {
    throw new Error(`zhihu-bridge package-lock.json not found: ${lockfilePath}`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(lockfilePath)).digest('hex');
}

function usage() {
  console.error(
    [
      'Usage: node scripts/zhihu-bridge-hash.mjs [--tag | --lockfile | --files] [dir]',
      '',
      '  (default)    Print the 64-char SHA-256 content hash of services/zhihu-bridge/**',
      '  --tag        Print the immutable Docker tag src-<hash12>',
      '  --lockfile   Print the 64-char SHA-256 hash of package-lock.json',
      '  --files      Print the sorted POSIX relative paths included in the hash',
    ].join('\n'),
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  let mode = 'hash';
  let targetDir = DEFAULT_ZHIHU_BRIDGE_DIR;
  let sawDir = false;

  for (const arg of args) {
    if (arg === '--tag') {
      mode = 'tag';
    } else if (arg === '--lockfile') {
      mode = 'lockfile';
    } else if (arg === '--files') {
      mode = 'files';
    } else if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg.startsWith('-')) {
      console.error(`Unknown argument: ${arg}`);
      usage();
      process.exit(2);
    } else if (!sawDir) {
      targetDir = arg;
      sawDir = true;
    } else {
      console.error(`Unexpected extra argument: ${arg}`);
      usage();
      process.exit(2);
    }
  }

  try {
    if (mode === 'hash') {
      process.stdout.write(`${computeZhihuBridgeHash(targetDir)}\n`);
    } else if (mode === 'tag') {
      process.stdout.write(`${zhihuBridgeSourceTag(computeZhihuBridgeHash(targetDir))}\n`);
    } else if (mode === 'lockfile') {
      process.stdout.write(`${computeZhihuBridgeLockfileHash(targetDir)}\n`);
    } else if (mode === 'files') {
      for (const rel of collectZhihuBridgeFiles(targetDir)) {
        process.stdout.write(`${rel}\n`);
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
