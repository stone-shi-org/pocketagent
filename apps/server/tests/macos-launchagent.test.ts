import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MACOS_CAFFEINATE_BIN, startMacKeepAwake } from '../src/macos/keep-awake.js';

// scripts/macos/pocketagent-launchagent.sh can only install on macOS, but its
// `render` subcommand is plain bash and runs anywhere, so the plist it writes
// is pinned here. `plutil -lint` (macOS only) is what install itself runs.
const SCRIPT = path.resolve(import.meta.dirname, '../../../scripts/macos/pocketagent-launchagent.sh');

function render(args: string[] = [], env: Record<string, string> = {}): string {
  return execFileSync('bash', [SCRIPT, 'render', ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: '/Users/me',
      SHELL: '/bin/zsh',
      PA_NODE: '/opt/homebrew/bin/node',
      PA_PATH: '/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      PA_REPO: '/Users/me/src/pocketagent',
      ...env,
    },
  });
}

/** The <string> values of the ProgramArguments array, in order. */
function programArguments(plist: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '';
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
}

function valueAfter(plist: string, key: string): string | undefined {
  return new RegExp(`<key>${key}</key>\\s*<(?:string|integer)>([^<]*)</`).exec(plist)?.[1];
}

// PA-276: executes bash against scripts/macos/pocketagent-launchagent.sh (POSIX-only).
describe.skipIf(process.platform === 'win32')('macOS LaunchAgent plist (requires bash)', () => {
  it('is a per-user agent pinned to the GUI session, restarted on any exit', () => {
    const plist = render();
    expect(valueAfter(plist, 'Label')).toBe('com.pocketagent.server');
    // Aqua = the logged-in GUI session: the agents' logins live in this
    // user's $HOME, and desktop control needs the desktop.
    expect(valueAfter(plist, 'LimitLoadToSessionType')).toBe('Aqua');
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    // `true`, not SuccessfulExit=false: a stray SIGTERM exits 0 and must
    // still come back; exit 75 (drain-then-restart) does either way.
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(valueAfter(plist, 'WorkingDirectory')).toBe('/Users/me/src/pocketagent');
    expect(programArguments(plist)).toEqual(['/opt/homebrew/bin/node', 'apps/server/dist/server.js']);
    expect(valueAfter(plist, 'StandardOutPath')).toBe('/Users/me/Library/Logs/PocketAgent/server.log');
    expect(valueAfter(plist, 'NODE_ENV')).toBe('production');
    expect(valueAfter(plist, 'PATH')).toBe('/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin');
    expect(valueAfter(plist, 'SHELL')).toBe('/bin/zsh');
    // Never a token or any .env value: the server reads .env itself.
    expect(plist).not.toMatch(/POCKETAGENT_/);
  });

  it('keeps node as the direct launchd job and sets POCKETAGENT_KEEP_AWAKE=1 with --keep-awake (PA-279)', () => {
    const plist = render(['--keep-awake']);
    // node stays the launchd ProgramArguments executable (not wrapped in caffeinate)
    // so macOS TCC attributes Screen Recording / Accessibility to node, not caffeinate.
    expect(programArguments(plist)).toEqual(['/opt/homebrew/bin/node', 'apps/server/dist/server.js']);
    expect(valueAfter(plist, 'POCKETAGENT_KEEP_AWAKE')).toBe('1');
  });

  it('XML-escapes paths', () => {
    const plist = render([], { PA_REPO: '/Users/me/a&b<c>', PA_PATH: '/x&y:/usr/bin' });
    expect(valueAfter(plist, 'WorkingDirectory')).toBe('/Users/me/a&amp;b&lt;c&gt;');
    expect(valueAfter(plist, 'PATH')).toBe('/x&amp;y:/usr/bin');
  });

  it('refuses to install anywhere but macOS', () => {
    if (process.platform === 'darwin') return;
    expect(() => execFileSync('bash', [SCRIPT, 'install'], { encoding: 'utf8', stdio: 'pipe' })).toThrow(/for macOS/);
  });

  // Regression: install exited silently when .env had no HOST line, because
  // grep's exit 1 under `set -e -o pipefail` aborted `host=$(env_value HOST)`.
  it('reads .env keys without aborting when a key is absent', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-launchagent-'));
    try {
      fs.writeFileSync(path.join(repo, '.env'), 'POCKETAGENT_AUTH_TOKEN="abc"\n');
      const out = execFileSync(
        'bash',
        ['-c', `source "$1"; host=$(env_value HOST); token=$(env_value POCKETAGENT_AUTH_TOKEN); echo "ok host=[$host] token=[$token]"`, 'x', SCRIPT],
        { encoding: 'utf8', env: { ...process.env, PA_REPO: repo, PA_LAUNCHAGENT_SOURCE_ONLY: '1' } },
      );
      expect(out.trim()).toBe('ok host=[] token=[abc]');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('macOS keep-awake child process (PA-279)', () => {
  function makeFakeChild() {
    const ee = new EventEmitter() as EventEmitter & {
      pid: number;
      killed: boolean;
      exitCode: number | null;
      unref: ReturnType<typeof vi.fn>;
      kill: ReturnType<typeof vi.fn>;
    };
    ee.pid = 4242;
    ee.killed = false;
    ee.exitCode = null;
    ee.unref = vi.fn();
    ee.kill = vi.fn(() => {
      ee.killed = true;
      return true;
    });
    return ee;
  }

  it('spawns /usr/bin/caffeinate -i -w <pid> as a child only on darwin when POCKETAGENT_KEEP_AWAKE=1', () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);

    const handle = startMacKeepAwake({
      platform: 'darwin',
      enabled: '1',
      pid: 9876,
      spawnFn: spawnFn as never,
    });
    expect(handle).not.toBeNull();
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn).toHaveBeenCalledWith(MACOS_CAFFEINATE_BIN, ['-i', '-w', '9876'], { stdio: 'ignore' });
    expect(child.unref).toHaveBeenCalledTimes(1);

    handle!.stop();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    // Second stop() is a no-op.
    handle!.stop();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('never spawns caffeinate on Linux, Windows, or when disabled', () => {
    const spawnFn = vi.fn();
    expect(startMacKeepAwake({ platform: 'linux', enabled: '1', spawnFn: spawnFn as never })).toBeNull();
    expect(startMacKeepAwake({ platform: 'win32', enabled: '1', spawnFn: spawnFn as never })).toBeNull();
    expect(startMacKeepAwake({ platform: 'darwin', enabled: '0', spawnFn: spawnFn as never })).toBeNull();
    expect(startMacKeepAwake({ platform: 'darwin', enabled: undefined, spawnFn: spawnFn as never })).toBeNull();
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
