import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { REPO_ROOT, loadConfig } from '../src/config/index.js';
import { resolvePlannerSkillsRoot } from '../src/planner/skills.js';
import { makeWorkspace, TEST_TOKEN } from './helpers.js';

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', LOG_LEVEL: 'silent', ...overrides } as NodeJS.ProcessEnv;
}

describe('config', () => {
  it('refuses to start without an auth token, and says how to make one', () => {
    const ws = makeWorkspace();
    try {
      expect(() =>
        loadConfig(env({ POCKETAGENT_WORKSPACE_ROOTS: ws.root, POCKETAGENT_AUTH_TOKEN: undefined })),
      ).toThrow(/POCKETAGENT_AUTH_TOKEN is not set[\s\S]*pnpm generate-token/);
    } finally {
      ws.cleanup();
    }
  });

  it('rejects a short token rather than silently accepting it', () => {
    const ws = makeWorkspace();
    try {
      expect(() =>
        loadConfig(env({ POCKETAGENT_WORKSPACE_ROOTS: ws.root, POCKETAGENT_AUTH_TOKEN: 'hunter2' })),
      ).toThrow(/only 7 characters/);
    } finally {
      ws.cleanup();
    }
  });

  it('starts with no workspace roots — they are a seed now, not a requirement', () => {
    // Folders are managed from the app and stored in the database. Unset means
    // no folders at all, which is safe; it never meant "the whole filesystem".
    const config = loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN }));
    expect(config.workspaceRoots).toEqual([]);
  });

  it('never seeds "/" as a workspace root', () => {
    const config = loadConfig(
      env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_WORKSPACE_ROOTS: '/' }),
    );
    expect(config.workspaceRoots).toEqual([]);
  });

  it('canonicalizes roots through symlinks and de-duplicates them', () => {
    const ws = makeWorkspace();
    const link = path.join(path.dirname(ws.root), `link-${path.basename(ws.root)}`);
    fs.symlinkSync(ws.root, link);
    try {
      const config = loadConfig(
        env({
          POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
          POCKETAGENT_WORKSPACE_ROOTS: `${ws.root}, ${link}`,
        }),
      );
      expect(config.workspaceRoots).toEqual([ws.root]);
    } finally {
      fs.unlinkSync(link);
      ws.cleanup();
    }
  });

  it('defaults to loopback and flags non-loopback binds', () => {
    const ws = makeWorkspace();
    try {
      const base = { POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_WORKSPACE_ROOTS: ws.root };
      expect(loadConfig(env(base)).host).toBe('127.0.0.1');
      expect(loadConfig(env(base)).isNetworkExposed).toBe(false);
      expect(loadConfig(env({ ...base, HOST: '0.0.0.0' })).isNetworkExposed).toBe(true);
    } finally {
      ws.cleanup();
    }
  });

  it('marks cookies Secure in production but not in development', () => {
    const ws = makeWorkspace();
    const base = { POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_WORKSPACE_ROOTS: ws.root };
    try {
      expect(loadConfig({ ...env(base), NODE_ENV: 'production' } as NodeJS.ProcessEnv).cookieSecure).toBe(true);
      expect(loadConfig(env(base)).cookieSecure).toBe(false);
      expect(
        loadConfig({ ...env(base), NODE_ENV: 'production', POCKETAGENT_COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv)
          .cookieSecure,
      ).toBe(false);
    } finally {
      ws.cleanup();
    }
  });

  it('leaves voice input disabled (liveSttUrl null) when POCKETAGENT_LIVE_STT_URL is unset', () => {
    const config = loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN }));
    expect(config.liveSttUrl).toBeNull();
  });

  it('parses and normalizes a configured live-stt URL, stripping a trailing slash', () => {
    const config = loadConfig(
      env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_LIVE_STT_URL: 'http://10.100.0.50:8000/' }),
    );
    expect(config.liveSttUrl).toBe('http://10.100.0.50:8000');
  });

  it('fails the boot on a malformed POCKETAGENT_LIVE_STT_URL rather than failing on first use', () => {
    expect(() =>
      loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_LIVE_STT_URL: 'not a url' })),
    ).toThrow(/POCKETAGENT_LIVE_STT_URL is not a valid URL/);
  });

  it('seeds liveSttModel and liveSttTtsModel from env when provided (PA-81)', () => {
    const config = loadConfig(
      env({
        POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
        POCKETAGENT_LIVE_STT_MODEL: 'whisper-large-v3-turbo-q8_0',
        POCKETAGENT_LIVE_STT_TTS_MODEL: 'kokoro-82m-v1',
      }),
    );
    expect(config.liveSttModel).toBe('whisper-large-v3-turbo-q8_0');
    expect(config.liveSttTtsModel).toBe('kokoro-82m-v1');
  });

  it('leaves liveSttModel and liveSttTtsModel null when env vars are unset or blank (PA-81)', () => {
    const config = loadConfig(
      env({
        POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
        POCKETAGENT_LIVE_STT_MODEL: '   ',
      }),
    );
    expect(config.liveSttModel).toBeNull();
    expect(config.liveSttTtsModel).toBeNull();
  });

  it('rejects out-of-range numeric settings', () => {
    const ws = makeWorkspace();
    try {
      expect(() =>
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_WORKSPACE_ROOTS: ws.root,
            PORT: '99999',
          }),
        ),
      ).toThrow(/PORT/);
    } finally {
      ws.cleanup();
    }
  });

  describe('POCKETAGENT_DATA_DIR (PA-62)', () => {
    it('unset reproduces the pre-PA-62 paths exactly', () => {
      const config = loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN }));
      expect(config.dataDir).toBe(path.join(REPO_ROOT, 'data'));
      // The literal this replaced, spelled out rather than derived from
      // `dataDir`, so a change to either side of the join fails here.
      expect(config.databasePath).toBe(path.join(REPO_ROOT, 'data', 'pocketagent.db'));
    });

    it('set, it relocates the database and both planner roots together', () => {
      const ws = makeWorkspace();
      const target = path.join(ws.root, 'state');
      try {
        const config = loadConfig(
          env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_DATA_DIR: target }),
        );
        expect(config.dataDir).toBe(target);
        expect(config.databasePath).toBe(path.join(target, 'pocketagent.db'));
        // The whole point of one root rather than one database path: the
        // planner's scratch and skills directories are mutable app-owned state
        // and have to land on the same mounted volume.
        expect(resolvePlannerSkillsRoot(config.dataDir)).toBe(path.join(target, 'planner-skills'));
      } finally {
        ws.cleanup();
      }
    });

    it('accepts a root that does not exist yet — first boot creates it', () => {
      const ws = makeWorkspace();
      const target = path.join(ws.root, 'not', 'there', 'yet');
      try {
        const config = loadConfig(
          env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_DATA_DIR: target }),
        );
        expect(config.dataDir).toBe(target);
      } finally {
        ws.cleanup();
      }
    });

    it('resolves symlinks in an existing ancestor before testing containment', () => {
      const ws = makeWorkspace();
      const link = path.join(path.dirname(ws.root), `link-${path.basename(ws.root)}`);
      fs.symlinkSync(ws.root, link);
      try {
        const config = loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_DATA_DIR: path.join(link, 'state'),
          }),
        );
        // Collapsed to the real path, so a symlinked data root cannot sneak
        // past the workspace-root refusal below.
        expect(config.dataDir).toBe(path.join(ws.root, 'state'));
      } finally {
        fs.unlinkSync(link);
        ws.cleanup();
      }
    });

    it('expands a leading ~', () => {
      const config = loadConfig(
        env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_DATA_DIR: '~/pa-state' }),
      );
      expect(config.dataDir).toBe(path.join(fs.realpathSync(os.homedir()), 'pa-state'));
    });

    it('refuses a data root inside a workspace root', () => {
      // An agent working in that tree can rewrite or delete the database, which
      // holds webhook signing secrets and encrypted provider keys.
      const ws = makeWorkspace();
      try {
        expect(() =>
          loadConfig(
            env({
              POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
              POCKETAGENT_WORKSPACE_ROOTS: ws.root,
              POCKETAGENT_DATA_DIR: path.join(ws.project, 'state'),
            }),
          ),
        ).toThrow(/is inside the workspace root/);
      } finally {
        ws.cleanup();
      }
    });

    it('refuses a data root that is exactly a workspace root', () => {
      const ws = makeWorkspace();
      try {
        expect(() =>
          loadConfig(
            env({
              POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
              POCKETAGENT_WORKSPACE_ROOTS: ws.root,
              POCKETAGENT_DATA_DIR: ws.root,
            }),
          ),
        ).toThrow(/is inside the workspace root/);
      } finally {
        ws.cleanup();
      }
    });

    it('allows a workspace root inside the data root', () => {
      // The reverse direction is a plausible container layout — one volume
      // holding both the repos and the state — and the hazard does not run
      // that way.
      const ws = makeWorkspace();
      try {
        const config = loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_WORKSPACE_ROOTS: ws.project,
            POCKETAGENT_DATA_DIR: ws.root,
          }),
        );
        expect(config.dataDir).toBe(ws.root);
      } finally {
        ws.cleanup();
      }
    });

    it('never applies the refusal to the default, even when the checkout is inside a root', () => {
      // A dev checkout very often sits inside a project folder, so applying the
      // containment rule to the unset default would fail the boot of installs
      // that have worked for months. This is the regression that would make
      // PA-62 a breaking change rather than an additive one.
      const config = loadConfig(
        env({
          POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
          POCKETAGENT_WORKSPACE_ROOTS: path.dirname(REPO_ROOT),
          POCKETAGENT_DATA_DIR: undefined,
        }),
      );
      expect(config.dataDir).toBe(path.join(REPO_ROOT, 'data'));
    });

    it('treats an empty value as unset rather than as the process cwd', () => {
      const config = loadConfig(
        env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_DATA_DIR: '   ' }),
      );
      expect(config.dataDir).toBe(path.join(REPO_ROOT, 'data'));
    });

    it('refuses "/" as the data root', () => {
      expect(() =>
        loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_DATA_DIR: '/' })),
      ).toThrow(/refuses to use "\/"/);
    });

    it('compares uncreated path segments case-insensitively on darwin (APFS) (PA-126)', () => {
      const ws = makeWorkspace();
      try {
        // On case-insensitive APFS, `realpathUncreated` preserves the caller's
        // casing for the uncreated tail (`ws.project` exists, `State` does not;
        // or `ws.root/PROJECT/state` when `PROJECT` is uncreated).
        const upperProject = path.join(ws.root, 'MyProject');
        fs.mkdirSync(upperProject);
        const mixedCaseTarget = path.join(ws.root, 'myproject', 'uncreated-data');
        expect(() =>
          loadConfig(
            env({
              POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
              POCKETAGENT_WORKSPACE_ROOTS: upperProject,
              POCKETAGENT_DATA_DIR: mixedCaseTarget,
            }),
            'darwin',
          ),
        ).toThrow(/is inside the workspace root/);
      } finally {
        ws.cleanup();
      }
    });
  });

  describe('macOS (darwin) platform handling (PA-126)', () => {
    it('refuses POCKETAGENT_TMUX_SESSION_SCOPE_SLICE on darwin at config load', () => {
      expect(() =>
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_TMUX_SESSION_SCOPE_SLICE: 'pocketagent-tmux.slice',
          }),
          'darwin',
        ),
      ).toThrow(/POCKETAGENT_TMUX_SESSION_SCOPE_SLICE.*only supported on Linux.*darwin.*systemd-run --user --scope/);

      const linuxCfg = loadConfig(
        env({
          POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
          POCKETAGENT_TMUX_SESSION_SCOPE_SLICE: 'pocketagent-tmux.slice',
        }),
        'linux',
      );
      expect(linuxCfg.tmuxSessionScopeSlice).toBe('pocketagent-tmux.slice');
    });

    it('defaults shell to /bin/zsh on darwin and /bin/bash on linux when SHELL is unset', () => {
      const base = env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_SHELL: undefined, SHELL: undefined });
      expect(loadConfig(base, 'darwin').shell).toBe('/bin/zsh');
      expect(loadConfig(base, 'linux').shell).toBe('/bin/bash');
    });

    it('ignores $SHELL on win32 and defaults to pwsh.exe -> powershell.exe -> cmd.exe (PA-268)', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-268-cfg-'));
      try {
        const sshEnv = (extra: Record<string, string | undefined> = {}) =>
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_SHELL: undefined,
            SHELL: 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
            ...extra,
          });

        // Neither pwsh.exe nor powershell.exe present -> falls back to cmd.exe, ignoring $SHELL.
        expect(loadConfig(sshEnv({ PATH: tempDir }), 'win32').shell).toBe('cmd.exe');

        // Only powershell.exe present -> selects powershell.exe, still ignoring $SHELL (even Git Bash $SHELL).
        fs.writeFileSync(path.join(tempDir, 'powershell.exe'), '');
        expect(
          loadConfig(sshEnv({ PATH: tempDir, SHELL: '/usr/bin/bash' }), 'win32').shell,
        ).toBe('powershell.exe');

        // pwsh.exe present alongside powershell.exe -> prefers pwsh.exe.
        fs.writeFileSync(path.join(tempDir, 'pwsh.exe'), '');
        expect(loadConfig(sshEnv({ PATH: tempDir }), 'win32').shell).toBe('pwsh.exe');

        // Explicit POCKETAGENT_SHELL still wins on win32.
        expect(
          loadConfig(
            sshEnv({ PATH: tempDir, POCKETAGENT_SHELL: 'C:\\Windows\\System32\\cmd.exe' }),
            'win32',
          ).shell,
        ).toBe('C:\\Windows\\System32\\cmd.exe');
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('POCKETAGENT_SESSION_MAX_LIFETIME_HOURS (PA-223)', () => {
    it('defaults to 8760h (1 year) and ignores blank values', () => {
      const def = loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN }));
      expect(def.sessionMaxLifetimeMs).toBe(8760 * 3600 * 1000);

      const blank = loadConfig(
        env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '   ' }),
      );
      expect(blank.sessionMaxLifetimeMs).toBe(8760 * 3600 * 1000);
    });

    it('accepts 0 to disable the absolute cap and custom hour values', () => {
      const uncapped = loadConfig(
        env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '0' }),
      );
      expect(uncapped.sessionMaxLifetimeMs).toBe(0);

      const custom = loadConfig(
        env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: '48' }),
      );
      expect(custom.sessionMaxLifetimeMs).toBe(48 * 3600 * 1000);
    });

    it('rejects negative, non-integer, and out-of-range values', () => {
      for (const bad of ['-1', '1.5', '999999', 'forever']) {
        expect(() =>
          loadConfig(
            env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_SESSION_MAX_LIFETIME_HOURS: bad }),
          ),
        ).toThrow(/POCKETAGENT_SESSION_MAX_LIFETIME_HOURS/);
      }
    });
  });

  describe('POCKETAGENT_CODE_SERVER_SOCKET (PA-228)', () => {
    it('leaves codeServerTarget null when unset or blank', () => {
      expect(loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN })).codeServerTarget).toBeNull();
      expect(
        loadConfig(
          env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_CODE_SERVER_SOCKET: '   ' }),
        ).codeServerTarget,
      ).toBeNull();
    });

    it('accepts absolute unix socket paths, ~/ paths, and unix:/// URLs', () => {
      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: '/run/user/1000/code-server.sock',
          }),
        ).codeServerTarget,
      ).toEqual({ kind: 'unix', socketPath: '/run/user/1000/code-server.sock' });

      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: 'unix:///var/run/code-server.sock',
          }),
        ).codeServerTarget,
      ).toEqual({ kind: 'unix', socketPath: '/var/run/code-server.sock' });

      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: '~/.local/run/code-server.sock',
          }),
        ).codeServerTarget,
      ).toEqual({
        kind: 'unix',
        socketPath: path.posix.normalize(path.join(os.homedir(), '.local/run/code-server.sock')),
      });
    });

    it('accepts loopback HTTP URLs (127.0.0.1, localhost, [::1])', () => {
      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: 'http://127.0.0.1:8080',
          }),
        ).codeServerTarget,
      ).toEqual({
        kind: 'http',
        origin: 'http://127.0.0.1:8080',
        host: '127.0.0.1:8080',
        hostname: '127.0.0.1',
        port: 8080,
      });

      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: 'http://localhost:8443/',
          }),
        ).codeServerTarget,
      ).toEqual({
        kind: 'http',
        origin: 'http://localhost:8443',
        host: 'localhost:8443',
        hostname: 'localhost',
        port: 8443,
      });

      expect(
        loadConfig(
          env({
            POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
            POCKETAGENT_CODE_SERVER_SOCKET: 'http://[::1]:8080',
          }),
        ).codeServerTarget,
      ).toEqual({
        kind: 'http',
        origin: 'http://[::1]:8080',
        host: '[::1]:8080',
        hostname: '::1',
        port: 8080,
      });
    });

    it('refuses non-loopback hosts, non-http schemes, credentials, subpaths, and relative paths', () => {
      for (const bad of [
        'http://0.0.0.0:8080',
        'http://[::]:8080',
        'http://192.168.1.50:8080',
        'http://10.0.0.5:8080',
        'http://127.0.0.2:8080',
        'http://example.com:8080',
        'http://localhost.evil.com:8080',
        'https://127.0.0.1:8080',
        'ws://127.0.0.1:8080',
        'file:///tmp/code-server.sock',
        'http://user:pass@127.0.0.1:8080',
        'http://127.0.0.1:8080/code',
        'http://127.0.0.1:8080/?folder=/tmp',
        'http://127.0.0.1:8080/#frag',
        'code-server.sock',
        './code-server.sock',
        'unix://relative.sock',
        'unix:///tmp/code.sock?x=1',
        '/tmp/../etc/code.sock',
        '/',
        '/tmp/',
        '/tmp/bad\nsock',
      ]) {
        expect(
          () =>
            loadConfig(
              env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_CODE_SERVER_SOCKET: bad }),
            ),
          `expected ${bad} to be rejected`,
        ).toThrow(/POCKETAGENT_CODE_SERVER_SOCKET/);
      }
    });
  });

  describe('POCKETAGENT_TRUSTED_FEED_ORIGINS (PA-340)', () => {
    it('defaults to empty array when unset or blank and parses exact comma-separated origins', () => {
      expect(loadConfig(env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN })).trustedFeedOrigins).toEqual([]);
      expect(
        loadConfig(
          env({ POCKETAGENT_AUTH_TOKEN: TEST_TOKEN, POCKETAGENT_TRUSTED_FEED_ORIGINS: '   ' }),
        ).trustedFeedOrigins,
      ).toEqual([]);

      const parsed = loadConfig(
        env({
          POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
          POCKETAGENT_TRUSTED_FEED_ORIGINS:
            'http://zhihu-bridge:8090, https://feeds.lan.local:443, http://zhihu-bridge:8090, http://[::1]:8090',
        }),
      );
      expect(parsed.trustedFeedOrigins).toEqual([
        'http://zhihu-bridge:8090',
        'https://feeds.lan.local',
        'http://[::1]:8090',
      ]);
    });

    it('fails boot on wildcards, paths, embedded credentials, or non-http(s) schemes', () => {
      for (const bad of [
        '*',
        'http://*.lan:8090',
        'http://zhihu-bridge:8090/',
        'http://zhihu-bridge:8090/feeds',
        'http://zhihu-bridge:8090?foo=bar',
        'http://zhihu-bridge:8090#hash',
        'http://user:pass@zhihu-bridge:8090',
        'ftp://zhihu-bridge:8090',
        'file:///etc/passwd',
        'zhihu-bridge:8090',
        'http://zhihu-bridge:',
      ]) {
        expect(
          () =>
            loadConfig(
              env({
                POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
                POCKETAGENT_TRUSTED_FEED_ORIGINS: bad,
              }),
            ),
          `expected ${bad} to fail boot`,
        ).toThrow(/POCKETAGENT_TRUSTED_FEED_ORIGINS/);
      }
    });
  });
});
