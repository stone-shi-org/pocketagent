import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildChildEnv } from '../sessions/env.js';
import { killProcessTree, type ProcessTreeLogger } from '../process-tree.js';

/**
 * PA-178: finding and launching the shared Chromium.
 *
 * The server launches the binary itself rather than through `playwright-core`.
 * The `all` image installs the Chromium revision `@playwright/cli`'s *bundled*
 * playwright-core expects; a second playwright-core in this package would look
 * for its own revision, and the two pins drifting would break the feature with
 * no code change here. Raw CDP over the `ws` package this server already
 * depends on needs no revision at all.
 *
 * Every argument is built here. Nothing a request carries reaches the argv —
 * no executable, no flag, no URL — and the CDP endpoint binds `127.0.0.1`.
 */

export interface ChromiumLookupFs {
  readdirSync(dir: string): string[];
  accessSync(target: string, mode?: number): void;
  statSync?(target: string): { isFile(): boolean };
}

export interface FindChromiumOptions {
  /** Override `node:path` (e.g. `path.win32` in unit tests on Linux). */
  pathModule?: Pick<typeof path, 'join'>;
  /** Override `node:fs` (e.g. for `path.win32` fixture tests on Linux). */
  fsModule?: ChromiumLookupFs;
  /** Override `os.homedir()`. */
  homeDir?: string;
}

/**
 * Where to look: `$PLAYWRIGHT_BROWSERS_PATH` (the image sets `/opt/pw-browsers`)
 * else Playwright's per-user cache. Newest revision first. A closed list of
 * layouts, never a search of the filesystem.
 */
export function findChromiumExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts: FindChromiumOptions = {},
): string | null {
  const pathMod = opts.pathModule ?? path;
  const fsMod: ChromiumLookupFs = opts.fsModule ?? fs;
  const homeDir = opts.homeDir ?? os.homedir();
  const localAppData = env.LOCALAPPDATA?.trim();
  const defaultRoot =
    platform === 'darwin'
      ? pathMod.join(homeDir, 'Library', 'Caches', 'ms-playwright')
      : platform === 'win32'
        ? localAppData
          ? pathMod.join(localAppData, 'ms-playwright')
          : pathMod.join(homeDir, 'AppData', 'Local', 'ms-playwright')
        : pathMod.join(homeDir, '.cache', 'ms-playwright');
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0' ? env.PLAYWRIGHT_BROWSERS_PATH : null,
    defaultRoot,
  ].filter((r): r is string => r !== null);
  const layouts: readonly (readonly string[])[] =
    platform === 'darwin'
      ? [
          ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
          ['chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
          ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ]
      : platform === 'win32'
        ? [
            ['chrome-win64', 'chrome.exe'],
            ['chrome-win', 'chrome.exe'],
          ]
        : [
            ['chrome-linux64', 'chrome'],
            ['chrome-linux', 'chrome'],
          ];
  // On Windows X_OK only checks existence (F_OK); using F_OK under win32 keeps
  // Linux unit-test fixtures faithful without requiring POSIX +x bits on `.exe`.
  const accessMode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
  for (const root of roots) {
    let revisions: string[];
    try {
      revisions = fsMod
        .readdirSync(root)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
    } catch {
      continue;
    }
    for (const rev of revisions) {
      for (const layout of layouts) {
        const candidate = pathMod.join(root, rev, ...layout);
        try {
          fsMod.accessSync(candidate, accessMode);
          if (fsMod.statSync && !fsMod.statSync(candidate).isFile()) continue;
          return candidate;
        } catch {
          // next layout
        }
      }
    }
  }
  return null;
}

export interface ChromiumVersionOptions {
  platform?: NodeJS.Platform;
  pathModule?: Pick<typeof path, 'dirname'>;
  fsModule?: Pick<typeof fs, 'readdirSync'>;
  execFileSync?: typeof execFileSync;
}

/**
 * The major version, from `chrome --version` ("Google Chrome for Testing 155.0.8059.12").
 *
 * On Windows, Chromium's distribution ships a sibling `<major>.<minor>.<build>.<patch>.manifest`
 * file next to `chrome.exe`. Reading that first avoids spawning a GUI-subsystem
 * binary just to read its version string; we still fall back to `chrome.exe --version`
 * with `windowsHide: true` if no manifest is present.
 */
export function chromiumMajorVersion(
  executable: string,
  platformOrOpts?: NodeJS.Platform | ChromiumVersionOptions,
): string {
  const opts: ChromiumVersionOptions =
    typeof platformOrOpts === 'string' ? { platform: platformOrOpts } : (platformOrOpts ?? {});
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const pathMod = opts.pathModule ?? path;
    const fsMod = opts.fsModule ?? fs;
    try {
      const entries = fsMod.readdirSync(pathMod.dirname(executable));
      for (const entry of entries) {
        const match = String(entry).match(/^(\d+)\.\d+\.\d+\.\d+\.manifest$/i);
        if (match) return match[1]!;
      }
    } catch {
      // fall through to `--version`
    }
  }
  const execFn = opts.execFileSync ?? execFileSync;
  try {
    const out = execFn(executable, ['--version'], {
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).toString();
    return out.match(/(\d+)\.\d+\.\d+/)?.[1] ?? '0';
  } catch {
    return '0';
  }
}

/**
 * The user agent the browser presents. Found by the PA-178 spike: headless
 * Chromium says `HeadlessChrome` in both the UA and `Sec-CH-UA`, and Google's
 * sign-in refuses it at the email step ("This browser or app may not be
 * secure"). It is a launch flag rather than a per-session
 * `Emulation.setUserAgentOverride` so the *agent's* CDP sessions get it too.
 */
export function userAgentFor(major: string, platform = process.platform): string {
  const osToken =
    platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export interface ChromiumArgsInput {
  profileDir: string;
  sandbox: boolean;
  majorVersion: string;
  platform?: NodeJS.Platform;
}

/**
 * The whole argv, pure so a test can pin it. Each flag below was needed by a
 * measured case in the spike; none is decoration.
 */
/** The compositor scale every shared browser renders at — see `buildChromiumArgs`. */
export const BROWSER_RENDER_SCALE = 2;

export function buildChromiumArgs(input: ChromiumArgsInput): string[] {
  const platform = input.platform ?? process.platform;
  return [
    '--headless=new',
    // Loopback only, port chosen by the kernel and read back from stderr.
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--user-data-dir=${input.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // POSIX only: no keyring daemon in a container or service (Windows uses
    // DPAPI without prompting), and Windows has no `/dev/shm`.
    ...(platform === 'win32' ? [] : ['--password-store=basic', '--disable-dev-shm-usage']),
    // `navigator.webdriver` is true under `--remote-debugging-port` even with
    // no `--enable-automation`; Google's sign-in refused it until this and the
    // user agent below were both set (either alone was still refused).
    '--disable-blink-features=AutomationControlled',
    `--user-agent=${userAgentFor(input.majorVersion, platform)}`,
    // Measured: headless screencast frames come at the view's CSS size
    // whatever `Emulation.setDeviceMetricsOverride`'s scale says (390×700 at
    // dsf 3), so a phone stretched a 1× image and the viewer looked blurry.
    // Forcing the compositor's scale makes frames 2×; the viewer's
    // `maxWidth`/`maxHeight` scale them back down for a 1× desktop. Agents see
    // `devicePixelRatio` 2 by default, as on most laptops.
    `--force-device-scale-factor=${BROWSER_RENDER_SCALE}`,
    ...(input.sandbox ? [] : ['--no-sandbox']),
    'about:blank',
  ];
}

export interface LaunchedChromium {
  child: ChildProcess;
  pid: number;
  /** `ws://127.0.0.1:<port>/devtools/browser/<uuid>` */
  browserWsUrl: string;
  /** `http://127.0.0.1:<port>` — what `playwright-cli attach --cdp=` takes. */
  cdpUrl: string;
}

const DEVTOOLS_LINE = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[A-Za-z0-9-]+)(?=\r?\n)/;

/** Parse Chromium's `DevTools listening on ws://...` stderr line (handles LF and CRLF, waits for line end). */
export function parseDevToolsListeningLine(text: string): { browserWsUrl: string; cdpUrl: string } | null {
  const match = text.match(DEVTOOLS_LINE);
  if (!match) return null;
  return { browserWsUrl: match[1]!, cdpUrl: `http://127.0.0.1:${match[2]}` };
}

export interface LaunchChromiumOptions {
  timeoutMs?: number;
  cwd?: string;
  platform?: NodeJS.Platform;
  /** Injectable for unit tests; defaults to `node:child_process`'s `spawn`. */
  spawnFn?: typeof spawn;
}

/**
 * Spawn Chromium and wait for its DevTools line. stderr is read only for that
 * line and kept as a short tail for a failure message; it is never logged,
 * because a browser's own diagnostics can name the pages it visited.
 */
export function launchChromium(
  executable: string,
  args: string[],
  opts: LaunchChromiumOptions = {},
): Promise<LaunchedChromium> {
  const cwd = opts.cwd ?? os.tmpdir();
  const platform = opts.platform ?? process.platform;
  const spawnImpl = opts.spawnFn ?? spawn;
  const child = spawnImpl(executable, args, {
    cwd,
    env: buildChildEnv({ cwd }),
    stdio: ['ignore', 'ignore', 'pipe'],
    // POSIX: its own process group, so stopping it takes its renderers with it.
    // Windows: `killProcessTree` uses `taskkill /T /F /PID`, and `detached: true`
    // opens a console window on Windows unless hidden/non-detached.
    detached: platform !== 'win32',
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let tail = '';
    let settled = false;
    const timer = setTimeout(() => {
      fail(new Error('Chromium did not start within the time limit.'));
    }, opts.timeoutMs ?? 30_000);
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child, 'SIGKILL', undefined, platform);
      reject(err);
    };
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (settled) return;
      tail = (tail + chunk).slice(-4000);
      const parsed = parseDevToolsListeningLine(tail);
      if (parsed && child.pid !== undefined) {
        settled = true;
        clearTimeout(timer);
        // Keep draining so a full pipe can never block the browser.
        child.stderr?.on('data', () => undefined);
        resolve({ child, pid: child.pid, browserWsUrl: parsed.browserWsUrl, cdpUrl: parsed.cdpUrl });
      }
    });
    child.once('error', (err) => fail(err));
    child.once('exit', (code, signal) => {
      const reason = /No usable sandbox/.test(tail) ? 'no usable sandbox' : `exited (${code ?? signal})`;
      fail(new Error(`Chromium ${reason} before it was ready.`));
    });
  });
}

/** Signal the whole process group (or Windows process tree) the browser leads; never a pattern match. */
export function killGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
  logger?: ProcessTreeLogger,
  platform: NodeJS.Platform = process.platform,
): void {
  killProcessTree(child.pid, {
    signal,
    platform,
    fallbackKill: () => {
      child.kill(signal);
    },
    logger,
  });
}

/**
 * Whether the renderer sandbox works here. In a Linux container without
 * unprivileged user namespaces Chromium aborts with "No usable sandbox!"; the
 * spike reproduced it on the `all` image. Probed once with a throwaway
 * profile, so a failure costs one short-lived process.
 *
 * On Windows, Chromium's renderer sandbox uses restricted tokens / AppContainer
 * rather than Linux user namespaces and does not hit the container
 * `CLONE_NEWUSER` failure; skip the throwaway probe and keep the sandbox on.
 */
export async function probeSandbox(
  executable: string,
  majorVersion: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform === 'win32') return true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-browser-probe-'));
  try {
    const launched = await launchChromium(
      executable,
      buildChromiumArgs({ profileDir: dir, sandbox: true, majorVersion, platform }),
      { timeoutMs: 15_000, platform },
    );
    killGroup(launched.child, 'SIGKILL', undefined, platform);
    return true;
  } catch {
    return false;
  } finally {
    // The killed browser may still be releasing files for a moment.
    setTimeout(() => fs.rm(dir, { recursive: true, force: true }, () => undefined), 2000).unref();
  }
}
