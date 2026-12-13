#!/usr/bin/env node
/**
 * Obtain the shipped `pa-holder` binary for this platform with mandatory
 * SHA-256 verification (PA-292).
 *
 *   pnpm holder:fetch [--optional] [--strict] [--url <url>] [--sha256 <hex>]
 *
 * Resolution order:
 *   1. Existing `<repo>/holder-artifacts/pa-holder-<platform>` matching the
 *      expected version in `holder/Cargo.toml` (and its `.sha256` sidecar).
 *   2. Local build cache (`${PA_HOLDER_CACHE_DIR:-~/.cache/pocketagent-holder}`)
 *      for the current `holder/**` content hash (verified against `.sha256`).
 *   3. Prebuilt release download with mandatory SHA-256 verification (when
 *      `--url`, `POCKETAGENT_HOLDER_DOWNLOAD_URL`, `POCKETAGENT_HOLDER_AUTO_FETCH=1`,
 *      or `--strict` is set; skipped when `POCKETAGENT_SKIP_HOLDER_FETCH=1`).
 *
 * Called with `--optional` at the end of `pnpm build` so native installs obtain
 * a verified `pa-holder` binary alongside PA without breaking offline builds.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHolderPlatform, parseChecksumFile, sha256Buffer } from './holder-install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RELEASE_BASE =
  process.env.POCKETAGENT_HOLDER_RELEASE_BASE ??
  'https://github.com/pocketagent/pocketagent/releases/download';

function readExpectedHolderVersion() {
  try {
    const toml = fs.readFileSync(path.join(REPO_ROOT, 'holder', 'Cargo.toml'), 'utf8');
    const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(toml);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function computeHolderSourceHash() {
  const holderDir = path.join(REPO_ROOT, 'holder');
  if (!fs.existsSync(holderDir)) return null;
  const files = [];
  function walk(dir) {
    for (const ent of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name === 'target') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) files.push(full);
    }
  }
  walk(holderDir);
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(path.relative(holderDir, f));
    hash.update('\0');
    hash.update(fs.readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function probeBinaryVersion(binPath) {
  try {
    const out = execFileSync(binPath, ['--version'], {
      timeout: 3_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /pa-holder\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(out);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function verifySidecar(binPath, expectedName) {
  const shaPath = `${binPath}.sha256`;
  if (!fs.existsSync(shaPath)) return true;
  const expected = parseChecksumFile(fs.readFileSync(shaPath, 'utf8'), expectedName);
  if (!expected) return false;
  const actual = sha256Buffer(fs.readFileSync(binPath));
  return actual === expected;
}

function atomicWriteArtifact(outDir, artifactName, buf, sha256Hex) {
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, artifactName);
  const tmp = `${dest}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dest);

  const shaLine = `${sha256Hex}  ${artifactName}\n`;
  fs.writeFileSync(`${dest}.sha256`, shaLine, { mode: 0o644 });
}

async function downloadVerified(binaryUrl, expectedSha256, artifactName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let expected = expectedSha256 ? expectedSha256.trim().toLowerCase() : null;
    if (!expected) {
      const shaRes = await fetch(`${binaryUrl}.sha256`, { signal: controller.signal });
      if (!shaRes.ok) {
        throw new Error(`Could not fetch checksum ${binaryUrl}.sha256 (HTTP ${shaRes.status})`);
      }
      expected = parseChecksumFile(await shaRes.text(), artifactName);
      if (!expected) {
        throw new Error(`Could not parse SHA-256 checksum from ${binaryUrl}.sha256`);
      }
    }
    if (!/^[a-f0-9]{64}$/.test(expected)) {
      throw new Error(`Invalid SHA-256 digest: ${expected}`);
    }

    const binRes = await fetch(binaryUrl, { signal: controller.signal });
    if (!binRes.ok) {
      throw new Error(`Could not download ${binaryUrl} (HTTP ${binRes.status})`);
    }
    const buf = Buffer.from(await binRes.arrayBuffer());
    const actual = sha256Buffer(buf);
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${binaryUrl}: expected ${expected}, got ${actual}`);
    }
    return { buf, sha256: actual };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let optional = false;
  let strict = false;
  let url = process.env.POCKETAGENT_HOLDER_DOWNLOAD_URL?.trim() || null;
  let sha256 = process.env.POCKETAGENT_HOLDER_SHA256?.trim() || null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--optional') optional = true;
    else if (a === '--strict') strict = true;
    else if (a === '--url') url = argv[++i] ?? null;
    else if (a === '--sha256') sha256 = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${a}`);
  }

  if (process.env.POCKETAGENT_SKIP_HOLDER_FETCH === '1') {
    return;
  }

  const platformTag = detectHolderPlatform();
  if (!platformTag) {
    if (strict) {
      throw new Error(`Unsupported platform ${process.platform}/${process.arch} for pa-holder.`);
    }
    return;
  }

  const artifactName = `pa-holder-${platformTag}`;
  const outDir = process.env.PA_HOLDER_OUT_DIR || path.join(REPO_ROOT, 'holder-artifacts');
  const destPath = path.join(outDir, artifactName);
  const expectedVersion = readExpectedHolderVersion();

  // 1. Already present and verified for the current holder version.
  if (fs.existsSync(destPath) && verifySidecar(destPath, artifactName)) {
    const currentVer = probeBinaryVersion(destPath);
    if (currentVer && (!expectedVersion || currentVer === expectedVersion)) {
      return;
    }
  }

  // 2. Check local content-addressed cache populated by scripts/build-holder.sh.
  const sourceHash = computeHolderSourceHash();
  const cacheRoot =
    process.env.PA_HOLDER_CACHE_DIR || path.join(os.homedir(), '.cache', 'pocketagent-holder');
  if (sourceHash) {
    const cacheBin = path.join(cacheRoot, `${sourceHash}-${platformTag}`, artifactName);
    if (fs.existsSync(cacheBin) && verifySidecar(cacheBin, artifactName)) {
      const buf = fs.readFileSync(cacheBin);
      const digest = sha256Buffer(buf);
      atomicWriteArtifact(outDir, artifactName, buf, digest);
      console.log(`holder:fetch: restored ${artifactName} from local build cache (${digest.slice(0, 12)})`);
      return;
    }
  }

  // 3. Download prebuilt binary with mandatory SHA-256 verification when opted in.
  const autoFetch = process.env.POCKETAGENT_HOLDER_AUTO_FETCH === '1';
  if (!url && !autoFetch && !strict && optional) {
    return;
  }

  const downloadUrl =
    url ?? `${DEFAULT_RELEASE_BASE}/${encodeURIComponent(readPackageVersion())}/${artifactName}`;

  try {
    const result = await downloadVerified(downloadUrl, sha256, artifactName);
    atomicWriteArtifact(outDir, artifactName, result.buf, result.sha256);
    console.log(
      `holder:fetch: downloaded and verified ${artifactName} (${result.sha256.slice(0, 12)})`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (optional && !strict) {
      console.log(`holder:fetch: skipped (${msg})`);
      return;
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(`holder:fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
