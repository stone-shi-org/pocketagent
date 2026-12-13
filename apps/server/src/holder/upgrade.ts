import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Repository root (`apps/server/src/holder/upgrade.ts` -> 4 levels up). */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

/**
 * Compares two semver strings (`-1`, `0`, `1`), or returns `null` if either
 * string cannot be parsed as semver.
 */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Release beats prerelease for the same core version.
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

/** Returns true strictly when `shipped` is a newer semver than `running`. */
export function isNewerHolderVersion(shipped: string, running: string): boolean {
  const cmp = compareSemver(shipped, running);
  return cmp !== null && cmp > 0;
}

export function detectHolderPlatformTag(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-aarch64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x86_64';
  return null;
}

/**
 * Resolves the `pa-holder` binary shipped alongside this PocketAgent checkout/build,
 * checking `holder-artifacts/pa-holder-<platform>` first and falling back to a local
 * `holder/target/release/pa-holder` build.
 */
export function resolveDefaultShippedHolderBinary(
  repoRoot: string = REPO_ROOT,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const candidates: string[] = [];
  const tag = detectHolderPlatformTag(platform, arch);
  if (tag) {
    candidates.push(path.join(repoRoot, 'holder-artifacts', `pa-holder-${tag}`));
  }
  candidates.push(path.join(repoRoot, 'holder', 'target', 'release', 'pa-holder'));
  // PA-293: Inside the Docker image (`pocketagent-server`), `pa-holder` is baked into /usr/local/bin.
  if (platform === 'linux') {
    candidates.push('/usr/local/bin/pa-holder');
  }

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Not present or not executable.
    }
  }
  return null;
}

/**
 * Resolves the native supervisor's installed `pa-holder` binary path
 * (`~/.local/bin/pa-holder`) if it already exists on disk.
 */
export function resolveDefaultInstalledHolderBinary(): string | null {
  const candidate = path.join(os.homedir(), '.local', 'bin', 'pa-holder');
  try {
    const stat = fs.statSync(candidate);
    if (stat.isFile()) return candidate;
  } catch {
    // Not installed at the default native location.
  }
  return null;
}

export function parseHolderVersionOutput(stdout: string): string | null {
  const m = /pa-holder\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(stdout);
  return m?.[1] ?? null;
}

export function parseChecksumSidecar(content: string, expectedFilename?: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/.exec(line);
    if (!match) continue;
    const [, hex, file] = match;
    if (!file || !expectedFilename || path.basename(file.trim()) === path.basename(expectedFilename)) {
      return hex!.toLowerCase();
    }
  }
  return null;
}

/**
 * Verifies `<binaryPath>.sha256` when present alongside the shipped binary.
 * If the sidecar file does not exist, returns `{ ok: true, verified: false }`.
 */
export function verifyShippedBinaryChecksum(binaryPath: string): {
  ok: boolean;
  verified: boolean;
  error?: string;
} {
  const shaPath = `${binaryPath}.sha256`;
  if (!fs.existsSync(shaPath)) {
    return { ok: true, verified: false };
  }
  try {
    const expected = parseChecksumSidecar(fs.readFileSync(shaPath, 'utf8'), path.basename(binaryPath));
    if (!expected) {
      return { ok: false, verified: false, error: `Invalid SHA-256 sidecar at ${shaPath}` };
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex');
    if (actual !== expected) {
      return {
        ok: false,
        verified: false,
        error: `Shipped pa-holder SHA-256 mismatch (expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
      };
    }
    return { ok: true, verified: true };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      error: `Failed verifying shipped pa-holder checksum: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function probeBinaryVersion(
  binaryPath: string,
  timeoutMs = 3_000,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--version'], {
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    return parseHolderVersionOutput(stdout);
  } catch {
    return null;
  }
}

export interface BinarySelfTestResult {
  ok: boolean;
  holderVersion?: string;
  error?: string;
}

/**
 * Executes `<binaryPath> --self-test` directly on the PocketAgent side before
 * staging a binary for idle-restart fallback (for in-place upgrades, the running
 * holder itself also executes `--self-test` before `execve`).
 */
export async function runBinarySelfTest(
  binaryPath: string,
  timeoutMs = 5_000,
): Promise<BinarySelfTestResult> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--self-test'], {
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim()) as { ok?: unknown; holderVersion?: unknown };
    if (parsed.ok !== true) {
      return { ok: false, error: 'New pa-holder --self-test reported ok=false.' };
    }
    return {
      ok: true,
      ...(typeof parsed.holderVersion === 'string' ? { holderVersion: parsed.holderVersion } : {}),
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `New pa-holder --self-test failed: ${detail}` };
  }
}

/**
 * Atomically installs `srcPath` onto `destPath` via temp-file + chmod + rename.
 * Safe while the old binary at `destPath` is still executing on Linux and macOS.
 */
export function atomicCopyExecutable(
  srcPath: string,
  destPath: string,
  mode = 0o755,
  dirMode?: number,
): void {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  if (resolvedSrc === resolvedDest) return;

  const dir = path.dirname(resolvedDest);
  fs.mkdirSync(dir, { recursive: true, ...(dirMode !== undefined ? { mode: dirMode } : {}) });
  if (dirMode !== undefined) {
    try {
      fs.chmodSync(dir, dirMode);
    } catch {
      // Best-effort tightening on existing directories.
    }
  }
  const tmpPath = path.join(dir, `.${path.basename(resolvedDest)}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.copyFileSync(resolvedSrc, tmpPath);
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, resolvedDest);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

/**
 * PA-293: Stages the server's shipped `pa-holder` binary into the shared holder
 * socket volume (`<socketDir>/bin/pa-holder-<version>`) as a regular file owned
 * by the current uid with mode `0700` (not group- or world-writable).
 *
 * In Docker two-container deployments, `runner` has its own container rootfs and
 * cannot read `server`'s `/usr/local/bin/pa-holder`; staging into the shared
 * socket volume lets `runner` both `execve` it in place and boot it on future
 * container restarts via `pa-holder-runner`.
 */
export function stageHolderBinaryInSocketVolume(
  srcPath: string,
  socketPath: string,
  version: string,
): string {
  const safeVersion = version.trim().replace(/[^0-9A-Za-z._+-]/g, '');
  if (!safeVersion) {
    throw new Error(`Invalid holder version for volume staging: ${JSON.stringify(version)}`);
  }
  const binDir = path.join(path.dirname(socketPath), 'bin');
  const destPath = path.join(binDir, `pa-holder-${safeVersion}`);
  atomicCopyExecutable(srcPath, destPath, 0o700, 0o700);
  return destPath;
}

/**
 * PA-293: Computes how many releases the Docker `runner` container image is
 * behind the `server` container image (informational only; PA never touches
 * the Docker socket).
 *
 * Returns `null` when `runnerImageVersion` is absent or unparseable, `0` when
 * the runner image is current or newer, or a positive integer release count
 * when behind.
 */
export function computeRunnerImageReleasesBehind(
  serverVersion: string,
  runnerImageVersion: string | null | undefined,
): number | null {
  if (!runnerImageVersion) return null;
  const s = parseSemver(serverVersion);
  const r = parseSemver(runnerImageVersion);
  if (!s || !r) return null;
  const cmp = compareSemver(serverVersion, runnerImageVersion);
  if (cmp === null || cmp <= 0) return 0;
  if (s.major === r.major && s.minor === r.minor) {
    return Math.max(1, s.patch - r.patch);
  }
  if (s.major === r.major) {
    return Math.max(1, s.minor - r.minor);
  }
  return Math.max(1, s.major - r.major);
}

/**
 * Attempts to restart an idle `pa-holder` through its platform supervisor
 * (Linux systemd user unit `pocketagent-holder`, or macOS LaunchAgent
 * `com.pocketagent.holder`). Never touches `pocketagent.service`.
 */
export async function restartHolderViaSupervisor(
  platform: NodeJS.Platform = process.platform,
): Promise<{ restarted: boolean; reason?: string }> {
  if (platform === 'linux') {
    try {
      await execFileAsync('systemctl', ['--user', 'is-active', '--quiet', 'pocketagent-holder'], {
        timeout: 3_000,
      });
    } catch {
      return {
        restarted: false,
        reason: 'systemd user service pocketagent-holder is not active; restart pa-holder manually when idle.',
      };
    }
    try {
      await execFileAsync('systemctl', ['--user', 'restart', 'pocketagent-holder'], {
        timeout: 10_000,
      });
      return { restarted: true };
    } catch (err) {
      return {
        restarted: false,
        reason: `Failed to restart pocketagent-holder via systemd: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const target = `gui/${uid}/com.pocketagent.holder`;
    try {
      await execFileAsync('launchctl', ['print', target], { timeout: 3_000 });
    } catch {
      return {
        restarted: false,
        reason: 'macOS LaunchAgent com.pocketagent.holder is not loaded; restart pa-holder manually when idle.',
      };
    }
    try {
      await execFileAsync('launchctl', ['kickstart', '-k', target], { timeout: 10_000 });
      return { restarted: true };
    } catch (err) {
      return {
        restarted: false,
        reason: `Failed to restart com.pocketagent.holder via launchctl: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    restarted: false,
    reason: `Automatic idle restart is not supported on platform ${platform}.`,
  };
}
