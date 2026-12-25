import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDeclaredVersions, VERSIONED_PACKAGES } from '../../../scripts/set-version.mjs';
import {
  collectZhihuBridgeFiles,
  computeZhihuBridgeHash,
  zhihuBridgeSourceTag,
} from '../../../scripts/zhihu-bridge-hash.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const HASH_MJS = path.join(REPO_ROOT, 'scripts/zhihu-bridge-hash.mjs');
const CHECK_SH = path.join(REPO_ROOT, 'scripts/zhihu-bridge-check.sh');
const BUILD_SH = path.join(REPO_ROOT, 'scripts/build-zhihu-bridge.sh');
const TEST_SH = path.join(REPO_ROOT, 'test.sh');
const BAMBOO_YAML = path.join(REPO_ROOT, 'bamboo-specs.yaml');
const ESLINT_CONFIG = path.join(REPO_ROOT, 'eslint.config.js');
const VITEST_CONFIG = path.join(REPO_ROOT, 'vitest.config.ts');
const BUILD_RELEASE_DOC = path.join(REPO_ROOT, 'docs/architecture/build-release.md');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, mode !== undefined ? { mode } : undefined);
}

function createBridgeFixture(rootDir: string): string {
  const bridgeDir = path.join(rootDir, 'services', 'zhihu-bridge');
  writeFile(
    path.join(bridgeDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pocketagent-zhihu-bridge',
        version: '9.9.9-independent',
        private: true,
        scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' },
      },
      null,
      2,
    ) + '\n',
  );
  writeFile(
    path.join(bridgeDir, 'package-lock.json'),
    JSON.stringify({ name: 'pocketagent-zhihu-bridge', lockfileVersion: 3 }, null, 2) + '\n',
  );
  writeFile(path.join(bridgeDir, 'Dockerfile'), 'FROM node:22-bookworm-slim\nCMD ["node", "dist/main.js"]\n');
  writeFile(path.join(bridgeDir, 'src', 'main.ts'), 'export const hello = "zhihu";\n');
  writeFile(path.join(bridgeDir, 'tests', 'main.test.ts'), 'export const ok = true;\n');
  return bridgeDir;
}

interface DockerStubOptions {
  manifestInspectExit?: number;
  builderInspectExit?: number;
  buildExit?: number;
  digest?: string;
  srcDigest?: string | null;
  latestDigest?: string | null;
  retagDigest?: string;
  preferIndexSupport?: boolean;
}

function createDockerStub(binDir: string, logFile: string, opts: DockerStubOptions = {}): void {
  const manifestExit = opts.manifestInspectExit ?? 1;
  const builderExit = opts.builderInspectExit ?? 0;
  const buildExit = opts.buildExit ?? 0;
  const digest = opts.digest ?? 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const srcDigest = opts.srcDigest === undefined ? digest : (opts.srcDigest ?? '');
  const latestDigest = opts.latestDigest === undefined ? srcDigest : (opts.latestDigest ?? '');
  const retagDigest = opts.retagDigest ?? (srcDigest || digest);
  const preferIndexHelp = opts.preferIndexSupport
    ? '      --prefer-index   Prefer outputting an image index'
    : 'Usage: docker buildx imagetools create [OPTIONS] [SOURCE...]';

  const stub = `#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >> "${logFile}"

if [[ "\${1:-}" == "manifest" && "\${2:-}" == "inspect" ]]; then
  ref="\${*: -1}"
  if [[ "$ref" == *":latest" ]]; then
    if [[ -n "${latestDigest}" ]]; then
      printf '{"Descriptor":{"digest":"%s"}}\\n' "${latestDigest}"
      exit 0
    fi
    exit 1
  fi
  if [[ ${manifestExit} -eq 0 && -n "${srcDigest}" ]]; then
    printf '{"Descriptor":{"digest":"%s"}}\\n' "${srcDigest}"
  fi
  exit ${manifestExit}
fi

if [[ "\${1:-}" == "buildx" && "\${2:-}" == "imagetools" && "\${3:-}" == "inspect" ]]; then
  ref="\${*: -1}"
  if [[ "$ref" == *":latest" ]]; then
    if [[ -n "${latestDigest}" ]]; then
      printf '%s\\n' "${latestDigest}"
      exit 0
    fi
    exit 1
  fi
  if [[ ${manifestExit} -eq 0 && -n "${srcDigest}" ]]; then
    printf '%s\\n' "${srcDigest}"
    exit 0
  fi
  exit 1
fi

if [[ "\${1:-}" == "buildx" && "\${2:-}" == "imagetools" && "\${3:-}" == "create" ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "--help" ]]; then
      printf '%s\\n' '${preferIndexHelp}'
      exit 0
    fi
  done
  meta=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--metadata-file" ]]; then
      meta="$arg"
      prev=""
      continue
    fi
    if [[ "$arg" == "--metadata-file" ]]; then
      prev="--metadata-file"
    fi
  done
  if [[ -n "$meta" ]]; then
    printf '{"containerimage.digest":"%s"}\\n' "${retagDigest}" > "$meta"
  fi
  exit 0
fi

if [[ "\${1:-}" == "buildx" && "\${2:-}" == "inspect" ]]; then
  exit ${builderExit}
fi

if [[ "\${1:-}" == "buildx" && "\${2:-}" == "create" ]]; then
  exit 0
fi

if [[ "\${1:-}" == "buildx" && "\${2:-}" == "build" ]]; then
  meta=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--metadata-file" ]]; then
      meta="$arg"
      prev=""
      continue
    fi
    if [[ "$arg" == "--metadata-file" ]]; then
      prev="--metadata-file"
    fi
  done
  if [[ -n "$meta" ]]; then
    printf '{"containerimage.digest":"%s"}\\n' "${digest}" > "$meta"
  fi
  exit ${buildExit}
fi

exit 0
`;
  writeFile(path.join(binDir, 'docker'), stub, 0o755);
}

function runBash(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('bash', [scriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('zhihu-bridge CI scripts hygiene', () => {
  it('keeps hash, check, and build scripts LF-only and executable', () => {
    for (const file of [HASH_MJS, CHECK_SH, BUILD_SH]) {
      const buf = fs.readFileSync(file);
      expect(buf.includes(0x0d), `${path.basename(file)} must be LF-only`).toBe(false);
      const mode = fs.statSync(file).mode;
      expect(mode & 0o111, `${path.basename(file)} must be executable`).toBeGreaterThan(0);
    }
  });

  it.skipIf(process.platform === 'win32')('passes bash -n syntax checks and handles --help / unknown flags', () => {
    execFileSync('bash', ['-n', CHECK_SH], { encoding: 'utf8' });
    execFileSync('bash', ['-n', BUILD_SH], { encoding: 'utf8' });
    execFileSync('bash', ['-n', TEST_SH], { encoding: 'utf8' });

    const buildHelp = runBash(BUILD_SH, ['--help']);
    expect(buildHelp.status).toBe(0);
    expect(buildHelp.stderr).toContain('--dry-run');
    expect(buildHelp.stderr).toContain('--force');
    expect(buildHelp.stderr).toContain('--push');

    const checkHelp = runBash(CHECK_SH, ['--help']);
    expect(checkHelp.status).toBe(0);
    expect(checkHelp.stderr).toContain('--no-install');

    expect(runBash(BUILD_SH, ['--bogus']).status).toBe(2);
    expect(runBash(BUILD_SH, ['-r']).status).toBe(2);
    expect(runBash(CHECK_SH, ['--bogus']).status).toBe(2);
  });
});

describe('zhihu-bridge deterministic content hash', () => {
  it('computes a stable 64-char SHA-256 and src-<hash12> tag on the real sidecar', () => {
    const h1 = computeZhihuBridgeHash();
    const h2 = computeZhihuBridgeHash();
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h2).toBe(h1);

    const tag = zhihuBridgeSourceTag(h1);
    expect(tag).toBe(`src-${h1.slice(0, 12)}`);

    if (process.platform !== 'win32') {
      const cliHash = runBash(BUILD_SH, ['--print-hash']);
      expect(cliHash.status).toBe(0);
      expect(cliHash.stdout.trim()).toBe(h1);

      const cliTag = runBash(BUILD_SH, ['--print-tag']);
      expect(cliTag.status).toBe(0);
      expect(cliTag.stdout.trim()).toBe(tag);
    }
  });

  it('changes on source, Dockerfile, or lockfile edits and ignores node_modules, dist, data, .env*, and outside files', () => {
    const tmpA = makeTempDir('pa-zhihu-hash-a-');
    const tmpB = makeTempDir('pa-zhihu-hash-b-');

    const bridgeA = createBridgeFixture(tmpA);

    // Create the exact same files in reverse order in tmpB to prove order independence.
    const bridgeB = path.join(tmpB, 'services', 'zhihu-bridge');
    writeFile(path.join(bridgeB, 'tests', 'main.test.ts'), 'export const ok = true;\n');
    writeFile(path.join(bridgeB, 'src', 'main.ts'), 'export const hello = "zhihu";\n');
    writeFile(path.join(bridgeB, 'Dockerfile'), 'FROM node:22-bookworm-slim\nCMD ["node", "dist/main.js"]\n');
    writeFile(
      path.join(bridgeB, 'package-lock.json'),
      JSON.stringify({ name: 'pocketagent-zhihu-bridge', lockfileVersion: 3 }, null, 2) + '\n',
    );
    writeFile(
      path.join(bridgeB, 'package.json'),
      JSON.stringify(
        {
          name: 'pocketagent-zhihu-bridge',
          version: '9.9.9-independent',
          private: true,
          scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' },
        },
        null,
        2,
      ) + '\n',
    );

    const baseline = computeZhihuBridgeHash(bridgeA);
    expect(computeZhihuBridgeHash(bridgeB)).toBe(baseline);

    // Excluded directories & files must NOT change the hash.
    writeFile(path.join(bridgeA, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    writeFile(path.join(bridgeA, 'dist', 'main.js'), 'console.log("built");\n');
    writeFile(path.join(bridgeA, 'data', 'zhihu-bridge.db'), 'sqlite-bytes');
    writeFile(path.join(bridgeA, 'src', 'data', 'nested.bin'), 'ignored-nested-data');
    writeFile(path.join(bridgeA, '.env'), 'ZHIHU_BRIDGE_ADMIN_TOKEN=secret\n');
    writeFile(path.join(bridgeA, '.env.local'), 'ZHIHU_BRIDGE_FEED_TOKEN=secret2\n');
    writeFile(path.join(bridgeA, '.env.production'), 'PORT=9999\n');
    // Edits outside services/zhihu-bridge/ must NOT change the hash.
    writeFile(path.join(tmpA, 'apps', 'server', 'src', 'unrelated.ts'), 'export const x = 1;\n');
    writeFile(path.join(tmpA, 'README.md'), '# root edit\n');

    expect(computeZhihuBridgeHash(bridgeA)).toBe(baseline);
    expect(collectZhihuBridgeFiles(bridgeA)).toEqual([
      'Dockerfile',
      'package-lock.json',
      'package.json',
      'src/main.ts',
      'tests/main.test.ts',
    ]);

    // Source edit MUST change the hash.
    writeFile(path.join(bridgeA, 'src', 'main.ts'), 'export const hello = "zhihu-v2";\n');
    const afterSrcEdit = computeZhihuBridgeHash(bridgeA);
    expect(afterSrcEdit).not.toBe(baseline);

    // Dockerfile edit MUST change the hash.
    writeFile(path.join(bridgeA, 'Dockerfile'), 'FROM node:22-bookworm-slim\nENV FOO=1\n');
    const afterDockerfileEdit = computeZhihuBridgeHash(bridgeA);
    expect(afterDockerfileEdit).not.toBe(afterSrcEdit);

    // Lockfile edit MUST change the hash.
    writeFile(
      path.join(bridgeA, 'package-lock.json'),
      JSON.stringify({ name: 'pocketagent-zhihu-bridge', lockfileVersion: 3, packages: { a: {} } }, null, 2) + '\n',
    );
    const afterLockEdit = computeZhihuBridgeHash(bridgeA);
    expect(afterLockEdit).not.toBe(afterDockerfileEdit);
  });
});

describe.skipIf(process.platform === 'win32')('scripts/build-zhihu-bridge.sh (stubbed docker)', () => {
  it('--dry-run plans :src-<hash12> + :latest when manifest inspect reports missing', () => {
    const tmp = makeTempDir('pa-zhihu-dryrun-miss-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    createDockerStub(binDir, logFile, { manifestInspectExit: 1 });

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.shifamily.com/homestack/pocketagent-zhihu-bridge';

    const res = runBash(BUILD_SH, ['--dry-run', '--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: path.join(tmp, 'zhihu-bridge-digest.txt'),
      PA_RELEASE_DIGEST_FILE: path.join(tmp, 'release-digests.txt'),
    });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`${expectedImage}:${expectedTag}`);
    expect(res.stdout).toContain(`${expectedImage}:latest`);
    expect(res.stdout).toContain('--dry-run: stopping before the build.');

    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).toContain(`docker manifest inspect ${expectedImage}:${expectedTag}`);
    expect(calls).not.toContain('buildx');
    expect(fs.existsSync(path.join(tmp, 'zhihu-bridge-digest.txt'))).toBe(false);
  });

  it('skips cleanly (exit 0, zero build or retag) when manifest exists and :latest already matches', () => {
    const tmp = makeTempDir('pa-zhihu-skip-hit-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const sharedDigest = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    createDockerStub(binDir, logFile, {
      manifestInspectExit: 0,
      srcDigest: sharedDigest,
      latestDigest: sharedDigest,
    });

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.shifamily.com/homestack/pocketagent-zhihu-bridge';
    const digestFile = path.join(tmp, 'zhihu-bridge-digest.txt');

    // Non-push run skips immediately on manifest inspect with zero buildx calls.
    const nonPush = runBash(BUILD_SH, ['--dry-run'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: path.join(tmp, 'release-digests.txt'),
    });
    expect(nonPush.status, nonPush.stderr).toBe(0);
    expect(nonPush.stdout).toContain(`zhihu-bridge unchanged (${expectedTag}); skipping build & push.`);
    expect(fs.readFileSync(logFile, 'utf8').trim()).toBe(
      `docker manifest inspect ${expectedImage}:${expectedTag}`,
    );

    // Push runs (--dry-run --push and --push) verify digests match, then pure-skip with zero retag/build/push.
    for (const args of [['--dry-run', '--push'], ['--push']]) {
      fs.rmSync(logFile, { force: true });
      const res = runBash(BUILD_SH, args, {
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        PA_ZHIHU_BRIDGE_DIR: bridgeDir,
        PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
        PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
        PA_RELEASE_DIGEST_FILE: path.join(tmp, 'release-digests.txt'),
      });

      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain(`zhihu-bridge unchanged (${expectedTag}); skipping build & push.`);

      const calls = fs.readFileSync(logFile, 'utf8');
      expect(calls).toContain(`docker manifest inspect ${expectedImage}:${expectedTag}`);
      expect(calls).toContain(`docker buildx imagetools inspect --format {{.Manifest.Digest}} ${expectedImage}:${expectedTag}`);
      expect(calls).toContain(`docker buildx imagetools inspect --format {{.Manifest.Digest}} ${expectedImage}:latest`);
      expect(calls).not.toContain('imagetools create');
      expect(calls).not.toContain('buildx build');
      expect(fs.existsSync(digestFile)).toBe(false);
    }
  });

  it('retags :latest without rebuilding on --push when :src-<hash12> exists but :latest differs (rollback) or is missing', () => {
    const tmp = makeTempDir('pa-zhihu-rollback-retag-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const digestFile = path.join(tmp, 'zhihu-bridge-digest.txt');
    const releaseDigestFile = path.join(tmp, 'release-digests.txt');
    const digestA = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const digestB = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.shifamily.com/homestack/pocketagent-zhihu-bridge';

    // Case 1: rollback (A published, then B published as :latest, then reverted to A).
    writeFile(releaseDigestFile, '# PocketAgent 1.2.3\nregistry.shifamily.com/homestack/pocketagent-server:1.2.3 sha256:9999\n');
    createDockerStub(binDir, logFile, {
      manifestInspectExit: 0,
      srcDigest: digestA,
      latestDigest: digestB,
      preferIndexSupport: true,
    });

    const rollbackRes = runBash(BUILD_SH, ['--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: releaseDigestFile,
    });

    expect(rollbackRes.status, rollbackRes.stderr).toBe(0);
    expect(rollbackRes.stdout).toContain('retagging :latest without rebuilding');
    expect(rollbackRes.stdout).toContain(digestA);
    expect(rollbackRes.stdout).toContain(digestB);

    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).toContain(`docker manifest inspect ${expectedImage}:${expectedTag}`);
    expect(calls).toContain('docker buildx imagetools create');
    expect(calls).toContain(`--tag ${expectedImage}:latest`);
    expect(calls).toContain('--prefer-index=false');
    expect(calls).toContain(`${expectedImage}:${expectedTag}`);
    expect(calls).not.toContain('buildx build');

    const bridgeDigests = fs.readFileSync(digestFile, 'utf8');
    expect(bridgeDigests).toContain(`${expectedImage}:${expectedTag} ${digestA}`);
    expect(bridgeDigests).toContain(`${expectedImage}:latest ${digestA}`);

    const releaseDigests = fs.readFileSync(releaseDigestFile, 'utf8');
    expect(releaseDigests).toContain('registry.shifamily.com/homestack/pocketagent-server:1.2.3 sha256:9999');
    expect(releaseDigests).toContain(`${expectedImage}:${expectedTag} ${digestA}`);
    expect(releaseDigests).toContain(`${expectedImage}:latest ${digestA}`);

    // Case 2: :src-<hash12> exists, :latest is missing altogether.
    fs.rmSync(logFile, { force: true });
    fs.rmSync(digestFile, { force: true });
    createDockerStub(binDir, logFile, {
      manifestInspectExit: 0,
      srcDigest: digestA,
      latestDigest: null,
      preferIndexSupport: false,
    });

    const missingLatestRes = runBash(BUILD_SH, ['--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: path.join(tmp, 'no-release-digests.txt'),
    });

    expect(missingLatestRes.status, missingLatestRes.stderr).toBe(0);
    expect(missingLatestRes.stdout).toContain(':latest is <missing>');
    const missingCalls = fs.readFileSync(logFile, 'utf8');
    expect(missingCalls).toContain('docker buildx imagetools create');
    expect(missingCalls).not.toContain('--prefer-index=false');
    expect(missingCalls).not.toContain('buildx build');
    expect(fs.readFileSync(digestFile, 'utf8')).toContain(`${expectedImage}:latest ${digestA}`);
  });

  it('--dry-run --push plans retag only (zero imagetools create / build) when :src-<hash12> exists and :latest differs', () => {
    const tmp = makeTempDir('pa-zhihu-dryrun-retag-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const digestFile = path.join(tmp, 'zhihu-bridge-digest.txt');
    const digestA = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const digestB = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    createDockerStub(binDir, logFile, {
      manifestInspectExit: 0,
      srcDigest: digestA,
      latestDigest: digestB,
    });

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.shifamily.com/homestack/pocketagent-zhihu-bridge';

    const res = runBash(BUILD_SH, ['--dry-run', '--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: path.join(tmp, 'release-digests.txt'),
    });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('retagging :latest without rebuilding');
    expect(res.stdout).toContain(`retag :latest -> ${expectedTag} (no build)`);
    expect(res.stdout).toContain('--dry-run: stopping before retagging :latest.');

    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).toContain(`docker manifest inspect ${expectedImage}:${expectedTag}`);
    expect(calls).toContain('imagetools inspect');
    expect(calls).not.toContain('imagetools create');
    expect(calls).not.toContain('buildx build');
    expect(fs.existsSync(digestFile)).toBe(false);
  });

  it('--force overrides the registry skip check for both --dry-run and --push', () => {
    const tmp = makeTempDir('pa-zhihu-force-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const fakeDigest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    createDockerStub(binDir, logFile, {
      manifestInspectExit: 0,
      builderInspectExit: 0,
      digest: fakeDigest,
    });

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.shifamily.com/homestack/pocketagent-zhihu-bridge';
    const digestFile = path.join(tmp, 'zhihu-bridge-digest.txt');

    // --force --dry-run plans the build without calling manifest inspect or buildx.
    const dryRes = runBash(BUILD_SH, ['--force', '--dry-run', '--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
    });
    expect(dryRes.status, dryRes.stderr).toBe(0);
    expect(dryRes.stdout).toContain(`${expectedImage}:${expectedTag}`);
    expect(dryRes.stdout).toContain(`${expectedImage}:latest`);
    expect(fs.existsSync(logFile)).toBe(false);

    // --force --push invokes docker buildx build --push even when manifest inspect would succeed.
    const pushRes = runBash(BUILD_SH, ['--force', '--push'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: path.join(tmp, 'release-digests.txt'),
    });
    expect(pushRes.status, pushRes.stderr).toBe(0);
    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).not.toContain('manifest inspect');
    expect(calls).toContain('docker buildx build');
    expect(calls).toContain('--builder pocketagent-builder');
    expect(calls).toContain('--push');
    expect(fs.readFileSync(digestFile, 'utf8')).toContain(`${expectedImage}:${expectedTag} ${fakeDigest}`);
  });

  it('pushes independently without a semver tag, creates pocketagent-builder if absent, honors -r & PA_PLATFORM, and writes/appends digests', () => {
    const tmp = makeTempDir('pa-zhihu-push-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const digestFile = path.join(tmp, 'zhihu-bridge-digest.txt');
    const releaseDigestFile = path.join(tmp, 'release-digests.txt');
    const fakeDigest = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    writeFile(
      releaseDigestFile,
      '# PocketAgent 1.2.3\nregistry.example.test/team/pocketagent-server:1.2.3 sha256:1111\n',
    );
    createDockerStub(binDir, logFile, {
      manifestInspectExit: 1,
      builderInspectExit: 1,
      digest: fakeDigest,
    });

    const expectedTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    const expectedImage = 'registry.example.test/team/pocketagent-zhihu-bridge';

    const res = runBash(BUILD_SH, ['--push', '-r', 'registry.example.test/team/'], {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_PLATFORM: 'linux/amd64',
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: path.join(tmp, 'cache'),
      PA_ZHIHU_BRIDGE_DIGEST_FILE: digestFile,
      PA_RELEASE_DIGEST_FILE: releaseDigestFile,
    });

    expect(res.status, res.stderr).toBe(0);
    const calls = fs.readFileSync(logFile, 'utf8');
    expect(calls).toContain(`docker manifest inspect ${expectedImage}:${expectedTag}`);
    expect(calls).toContain('docker buildx inspect pocketagent-builder');
    expect(calls).toContain('docker buildx create --name pocketagent-builder --driver docker-container');
    expect(calls).toContain(`--file ${bridgeDir}/Dockerfile`);
    expect(calls).toContain(`--tag ${expectedImage}:${expectedTag}`);
    expect(calls).toContain(`--tag ${expectedImage}:latest`);
    expect(calls).toContain('--platform linux/amd64');
    expect(calls).toContain('--builder pocketagent-builder');
    expect(calls).toContain('--push');

    const bridgeDigests = fs.readFileSync(digestFile, 'utf8');
    expect(bridgeDigests).toContain(`${expectedImage}:${expectedTag} ${fakeDigest}`);
    expect(bridgeDigests).toContain(`${expectedImage}:latest ${fakeDigest}`);

    const releaseDigests = fs.readFileSync(releaseDigestFile, 'utf8');
    expect(releaseDigests).toContain('registry.example.test/team/pocketagent-server:1.2.3 sha256:1111');
    expect(releaseDigests).toContain(`${expectedImage}:${expectedTag} ${fakeDigest}`);
    expect(releaseDigests).toContain(`${expectedImage}:latest ${fakeDigest}`);
  });

  it('maintains local hash marker cache when no registry is configured (-r "") and refuses --push without a registry', () => {
    const tmp = makeTempDir('pa-zhihu-local-cache-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const logFile = path.join(tmp, 'docker.log');
    const cacheDir = path.join(tmp, 'cache');
    createDockerStub(binDir, logFile, { manifestInspectExit: 1 });

    const baseEnv = {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_CACHE_DIR: cacheDir,
    };

    // Refuses --push when registry is explicitly empty.
    const badPush = runBash(BUILD_SH, ['-r', '', '--push'], baseEnv);
    expect(badPush.status).toBe(2);
    expect(badPush.stderr).toContain('Cannot --push without a registry');

    // First local build runs --load and records .built marker.
    const first = runBash(BUILD_SH, ['-r', ''], baseEnv);
    expect(first.status, first.stderr).toBe(0);
    const firstCalls = fs.readFileSync(logFile, 'utf8');
    expect(firstCalls).toContain('docker buildx build');
    expect(firstCalls).toContain('--load');
    expect(firstCalls).not.toContain('manifest inspect');
    expect(firstCalls).not.toContain('--push');
    expect(fs.existsSync(path.join(cacheDir, '.built'))).toBe(true);

    // Second local run with unchanged sources hits .built cache with zero docker calls.
    fs.rmSync(logFile, { force: true });
    const second = runBash(BUILD_SH, ['-r', ''], baseEnv);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain('skipping build & push.');
    expect(fs.existsSync(logFile)).toBe(false);

    // --force bypasses the local cache marker.
    const forced = runBash(BUILD_SH, ['-r', '', '--force'], baseEnv);
    expect(forced.status, forced.stderr).toBe(0);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('docker buildx build');

    // Editing a source file invalidates the local cache marker and triggers a rebuild.
    fs.rmSync(logFile, { force: true });
    writeFile(path.join(bridgeDir, 'src', 'main.ts'), 'export const hello = "changed";\n');
    const afterEdit = runBash(BUILD_SH, ['-r', ''], baseEnv);
    expect(afterEdit.status, afterEdit.stderr).toBe(0);
    const newTag = zhihuBridgeSourceTag(computeZhihuBridgeHash(bridgeDir));
    expect(fs.readFileSync(logFile, 'utf8')).toContain(`--tag pocketagent-zhihu-bridge:${newTag}`);
  });
});

describe.skipIf(process.platform === 'win32')('scripts/zhihu-bridge-check.sh', () => {
  it('caches npm ci by lockfile hash, emits JUnit XML, and runs typecheck even when vitest fails', () => {
    const tmp = makeTempDir('pa-zhihu-check-');
    const bridgeDir = createBridgeFixture(tmp);
    const binDir = path.join(tmp, 'bin');
    const npmLog = path.join(tmp, 'npm.log');
    const junitFile = path.join(tmp, 'reports', 'zhihu-bridge-junit.xml');
    const failMarker = path.join(tmp, 'fail-vitest');

    // Stub npm that populates node_modules/.bin/{vitest,tsc} on `npm ci` and runs typecheck.
    const npmStub = `#!/usr/bin/env bash
set -euo pipefail
echo "npm $*" >> "${npmLog}"
if [[ "\${1:-}" == "ci" ]]; then
  mkdir -p node_modules/.bin
  cat > node_modules/.bin/vitest <<'VITEST_EOF'
#!/usr/bin/env bash
out=""
for arg in "$@"; do
  case "$arg" in
    --outputFile.junit=*) out="\${arg#--outputFile.junit=}" ;;
  esac
done
if [[ -n "$out" ]]; then
  mkdir -p "$(dirname "$out")"
  printf '<?xml version="1.0" encoding="UTF-8"?><testsuites tests="1" failures="0"></testsuites>\\n' > "$out"
fi
if [[ -f "${failMarker}" ]]; then
  exit 1
fi
exit 0
VITEST_EOF
  chmod +x node_modules/.bin/vitest
  cat > node_modules/.bin/tsc <<'TSC_EOF'
#!/usr/bin/env bash
exit 0
TSC_EOF
  chmod +x node_modules/.bin/tsc
  exit 0
fi
if [[ "\${1:-}" == "run" && "\${2:-}" == "typecheck" ]]; then
  exit 0
fi
exit 0
`;
    writeFile(path.join(binDir, 'npm'), npmStub, 0o755);

    const env = {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      PA_ZHIHU_BRIDGE_DIR: bridgeDir,
      PA_ZHIHU_BRIDGE_JUNIT_FILE: junitFile,
    };

    // First run executes npm ci, writes lockfile cache marker, emits JUnit XML, and runs typecheck.
    const first = runBash(CHECK_SH, [], env);
    expect(first.status, first.stderr).toBe(0);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('npm ci --include=dev --no-audit --no-fund');
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('npm run typecheck');
    expect(fs.readFileSync(junitFile, 'utf8')).toContain('<testsuites');

    // Second run with the same lockfile skips npm ci.
    fs.rmSync(npmLog, { force: true });
    const second = runBash(CHECK_SH, [], env);
    expect(second.status, second.stderr).toBe(0);
    const secondLog = fs.readFileSync(npmLog, 'utf8');
    expect(secondLog).not.toContain('npm ci');
    expect(secondLog).toContain('npm run typecheck');

    // Modifying package-lock.json invalidates the cache and triggers npm ci again.
    fs.rmSync(npmLog, { force: true });
    writeFile(
      path.join(bridgeDir, 'package-lock.json'),
      JSON.stringify({ name: 'pocketagent-zhihu-bridge', lockfileVersion: 3, rev: 2 }, null, 2) + '\n',
    );
    const afterLockChange = runBash(CHECK_SH, [], env);
    expect(afterLockChange.status, afterLockChange.stderr).toBe(0);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('npm ci --include=dev --no-audit --no-fund');

    // If vitest fails, JUnit XML is still produced AND typecheck still runs before failing.
    fs.rmSync(npmLog, { force: true });
    fs.rmSync(junitFile, { force: true });
    writeFile(failMarker, '1');
    const failed = runBash(CHECK_SH, [], env);
    expect(failed.status).toBe(1);
    expect(fs.existsSync(junitFile)).toBe(true);
    expect(fs.readFileSync(npmLog, 'utf8')).toContain('npm run typecheck');
  });
});

describe('repo CI integration and version-sync isolation (PA-344)', () => {
  it('keeps scripts/set-version.mjs unaffected by services/zhihu-bridge/package.json', () => {
    expect(VERSIONED_PACKAGES).not.toContain('services/zhihu-bridge/package.json');
    expect(VERSIONED_PACKAGES.some((pkg) => pkg.startsWith('services/'))).toBe(false);

    // Even if services/zhihu-bridge/package.json carries a completely different version,
    // readDeclaredVersions() only inspects VERSIONED_PACKAGES and remains in sync.
    const tmp = makeTempDir('pa-version-sync-');
    for (const rel of VERSIONED_PACKAGES) {
      writeFile(path.join(tmp, rel), JSON.stringify({ name: rel, version: '2.3.4' }) + '\n');
    }
    writeFile(
      path.join(tmp, 'services/zhihu-bridge/package.json'),
      JSON.stringify({ name: 'pocketagent-zhihu-bridge', version: '0.0.1-sidecar' }) + '\n',
    );

    const declared = readDeclaredVersions(tmp);
    expect(Object.keys(declared)).toEqual(VERSIONED_PACKAGES);
    expect(new Set(Object.values(declared))).toEqual(new Set(['2.3.4']));
  });

  it('excludes services/** from root ESLint and Vitest configs and wires check/build into test.sh & bamboo-specs.yaml', () => {
    expect(fs.readFileSync(ESLINT_CONFIG, 'utf8')).toContain("'services/**'");
    expect(fs.readFileSync(VITEST_CONFIG, 'utf8')).toContain("'services/**'");

    const testSh = fs.readFileSync(TEST_SH, 'utf8');
    expect(testSh).toContain('scripts/zhihu-bridge-check.sh');

    const bamboo = fs.readFileSync(BAMBOO_YAML, 'utf8');
    expect(bamboo).toContain('./scripts/build-zhihu-bridge.sh --push');
    expect(bamboo).toContain('./scripts/build-zhihu-bridge.sh');
    expect(bamboo).toContain('zhihu-bridge-digest.txt');
    expect(bamboo).toContain('docker image prune -f');
    expect(bamboo).toContain('test-reports/*.xml');

    const doc = fs.readFileSync(BUILD_RELEASE_DOC, 'utf8');
    expect(doc).toContain('build-zhihu-bridge.sh');
    expect(doc).toContain('zhihu-bridge-check.sh');
    expect(doc).toContain('src-<hash12>');
    expect(doc).toContain('zhihu-bridge-digest.txt');
  });
});
