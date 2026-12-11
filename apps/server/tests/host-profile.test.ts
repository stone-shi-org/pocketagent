import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostCapabilities, HostInfo } from '@pocketagent/protocol';
import {
  MISSING_TMUX_REASON,
  WINDOWS_NO_TMUX_REASON,
  adoptTmuxSocketProblem,
  detectHostProfile,
  processBackendProblem,
} from '../src/capabilities/host-profile.js';
import { ConfigError, loadConfig } from '../src/config/index.js';
import { buildHostCapabilities } from '../src/routes/capabilities.js';
import { buildChildEnv } from '../src/sessions/env.js';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

function headers(t: TestApp): Record<string, string> {
  return { cookie: t.cookie };
}

function makeBinDir(names: readonly string[]): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-275-bin-'));
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('PA-275 host profile detection', () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('advertises the lite profile on win32 even if a tmux shim exists on PATH', () => {
    const bin = makeBinDir(['tmux.exe', 'tmux']);
    cleanups.push(bin.cleanup);

    const profile = detectHostProfile({
      platform: 'win32',
      lookupOpts: { searchDirs: [bin.dir], pathExt: '.COM;.EXE;.BAT;.CMD' },
      findSystemdRunFn: () => '/usr/bin/systemd-run',
    });

    expect(profile).toEqual({
      profile: 'lite',
      profileReasons: [WINDOWS_NO_TMUX_REASON],
      processBackends: ['direct'],
      tmuxAdoption: false,
      systemdScope: false,
    });
  });

  it('advertises the full profile on linux when tmux is present, with systemdScope measured separately', () => {
    const bin = makeBinDir(['tmux']);
    cleanups.push(bin.cleanup);

    const withSystemd = detectHostProfile({
      platform: 'linux',
      lookupOpts: { searchDirs: [bin.dir] },
      findSystemdRunFn: () => '/usr/bin/systemd-run',
    });
    expect(withSystemd).toEqual({
      profile: 'full',
      profileReasons: [],
      processBackends: ['direct', 'tmux'],
      tmuxAdoption: true,
      systemdScope: true,
    });

    const containerWithoutSystemd = detectHostProfile({
      platform: 'linux',
      lookupOpts: { searchDirs: [bin.dir] },
      findSystemdRunFn: () => null,
    });
    expect(containerWithoutSystemd).toEqual({
      profile: 'full',
      profileReasons: [],
      processBackends: ['direct', 'tmux'],
      tmuxAdoption: true,
      systemdScope: false,
    });
  });

  it('measures missing tmux on linux as lite rather than assuming full from platform', () => {
    const emptyBin = makeBinDir([]);
    cleanups.push(emptyBin.cleanup);

    const profile = detectHostProfile({
      platform: 'linux',
      lookupOpts: { searchDirs: [emptyBin.dir] },
      findSystemdRunFn: () => '/usr/bin/systemd-run',
    });

    expect(profile).toEqual({
      profile: 'lite',
      profileReasons: [MISSING_TMUX_REASON],
      processBackends: ['direct'],
      tmuxAdoption: false,
      systemdScope: false,
    });
  });

  it('advertises full profile on darwin with tmux and systemdScope: false', () => {
    const bin = makeBinDir(['tmux']);
    cleanups.push(bin.cleanup);

    const profile = detectHostProfile({
      platform: 'darwin',
      lookupOpts: { searchDirs: [bin.dir] },
      findSystemdRunFn: () => '/usr/bin/systemd-run',
    });

    expect(profile).toEqual({
      profile: 'full',
      profileReasons: [],
      processBackends: ['direct', 'tmux'],
      tmuxAdoption: true,
      systemdScope: false,
    });
  });

  it('validates processBackendProblem and adoptTmuxSocketProblem cleanly', () => {
    const emptyBin = makeBinDir([]);
    const tmuxBin = makeBinDir(['tmux']);
    cleanups.push(emptyBin.cleanup, tmuxBin.cleanup);

    expect(processBackendProblem('direct', { platform: 'win32' })).toBeNull();
    expect(processBackendProblem('tmux', { platform: 'win32' })).toMatch(/no tmux on Windows/i);
    expect(
      processBackendProblem('tmux', { platform: 'linux', lookupOpts: { searchDirs: [emptyBin.dir] } }),
    ).toMatch(/not found on PATH/i);
    expect(
      processBackendProblem('tmux', { platform: 'linux', lookupOpts: { searchDirs: [tmuxBin.dir] } }),
    ).toBeNull();

    expect(adoptTmuxSocketProblem('', { platform: 'win32' })).toBeNull();
    expect(adoptTmuxSocketProblem('default', { platform: 'win32' })).toMatch(/no tmux on Windows/i);
    expect(
      adoptTmuxSocketProblem('default', { platform: 'linux', lookupOpts: { searchDirs: [emptyBin.dir] } }),
    ).toMatch(/not found on this host's PATH/i);
    expect(
      adoptTmuxSocketProblem('default', { platform: 'linux', lookupOpts: { searchDirs: [tmuxBin.dir] } }),
    ).toBeNull();
  });
});

describe('PA-275 loadConfig Windows refusals', () => {
  const baseWinEnv = (): NodeJS.ProcessEnv => ({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    POCKETAGENT_AUTH_TOKEN: TEST_TOKEN,
    POCKETAGENT_DATA_DIR: 'C:\\Users\\test\\AppData\\Local\\PocketAgent',
    POCKETAGENT_ALLOW_INSECURE_DATA_DIR_ACL: 'true',
    USERPROFILE: 'C:\\Users\\test',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
  });

  it('refuses POCKETAGENT_BACKEND=tmux and POCKETAGENT_ADOPT_TMUX_SOCKET on win32', () => {
    const aclOpts = { existsSync: () => false };

    expect(() =>
      loadConfig({ ...baseWinEnv(), POCKETAGENT_BACKEND: 'tmux' }, 'win32', undefined, aclOpts),
    ).toThrow(ConfigError);

    expect(() =>
      loadConfig({ ...baseWinEnv(), POCKETAGENT_ADOPT_TMUX_SOCKET: 'default' }, 'win32', undefined, aclOpts),
    ).toThrow(ConfigError);

    expect(() =>
      loadConfig(
        { ...baseWinEnv(), POCKETAGENT_TMUX_SESSION_SCOPE_SLICE: 'pocketagent-tmux.slice' },
        'win32',
        undefined,
        aclOpts,
      ),
    ).toThrow(ConfigError);

    const ok = loadConfig({ ...baseWinEnv(), POCKETAGENT_BACKEND: 'direct' }, 'win32', undefined, aclOpts);
    expect(ok.backend).toBe('direct');
    expect(ok.adoptTmuxSocket).toBe('');
    expect(ok.tmuxSessionScopeSlice).toBeNull();
  });
});

describe('PA-275 HTTP capabilities, HostInfo, and route refusals on lite hosts', () => {
  let t: TestApp | undefined;
  const cleanups: (() => void)[] = [];

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = undefined;
    }
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('reports lite profile on GET /api/hosts, GET /api/projects, and GET /api/capabilities on injected win32', async () => {
    const bin = makeBinDir(['git.exe', 'node.exe']);
    cleanups.push(bin.cleanup);

    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        hostPlatform: 'win32',
        hostProfileLookupOpts: { searchDirs: [bin.dir], pathExt: '.COM;.EXE;.BAT;.CMD' },
        findSystemdRunFn: () => null,
      },
    );

    const hostsRes = await t.app.inject({ method: 'GET', url: '/api/hosts', headers: headers(t) });
    expect(hostsRes.statusCode).toBe(200);
    const host = HostInfo.parse(hostsRes.json().hosts[0]);
    expect(host.platform).toBe('win32');
    expect(host.profile).toBe('lite');
    expect(host.processBackends).toEqual(['direct']);
    expect(host.tmuxAdoption).toBe(false);
    expect(host.systemdScope).toBe(false);
    expect(host.profileReasons).toEqual([WINDOWS_NO_TMUX_REASON]);

    const projectsRes = await t.app.inject({ method: 'GET', url: '/api/projects', headers: headers(t) });
    expect(projectsRes.statusCode).toBe(200);
    expect(projectsRes.json().host.profile).toBe('lite');
    expect(projectsRes.json().host.processBackends).toEqual(['direct']);

    const capsRes = await t.app.inject({ method: 'GET', url: '/api/capabilities', headers: headers(t) });
    expect(capsRes.statusCode).toBe(200);
    const card = HostCapabilities.parse(capsRes.json());
    expect(card.platform).toBe('win32');
    expect(card.profile).toBe('lite');
    expect(card.processBackends).toEqual(['direct']);
    expect(card.tmuxAdoption).toBe(false);
    expect(card.systemdScope).toBe(false);
    expect(card.profileReasons).toEqual([WINDOWS_NO_TMUX_REASON]);
  });

  it('refuses tmux backend, adoptTmuxSocket, scope slice, and adoptable routes with 400 on win32', async () => {
    const emptyBin = makeBinDir([]);
    cleanups.push(emptyBin.cleanup);

    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        hostPlatform: 'win32',
        hostProfileLookupOpts: { searchDirs: [emptyBin.dir] },
        findSystemdRunFn: () => null,
      },
    );

    const patchBackend = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { backend: 'tmux' },
    });
    expect(patchBackend.statusCode).toBe(400);
    expect(patchBackend.json().error.message).toMatch(/no tmux on Windows/i);

    const patchAdopt = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { adoptTmuxSocket: 'default' },
    });
    expect(patchAdopt.statusCode).toBe(400);
    expect(patchAdopt.json().error.message).toMatch(/no tmux on Windows/i);

    const patchSlice = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { tmuxSessionScopeSlice: 'pocketagent-tmux.slice' },
    });
    expect(patchSlice.statusCode).toBe(400);
    expect(patchSlice.json().error.message).toMatch(/only supported on Linux/i);

    // Direct backend and clearing adoption remain accepted.
    const patchDirect = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { backend: 'direct', adoptTmuxSocket: '', tmuxSessionScopeSlice: '' },
    });
    expect(patchDirect.statusCode).toBe(200);
    expect(patchDirect.json().settings.backend).toBe('direct');

    // Adoptable list reports disabled even with ?all=1.
    const listAdoptable = await t.app.inject({
      method: 'GET',
      url: '/api/adoptable?all=1',
      headers: headers(t),
    });
    expect(listAdoptable.statusCode).toBe(200);
    expect(listAdoptable.json()).toEqual({ enabled: false, targets: [] });

    // Creating an adoptable tmux session returns 400 rather than spawning tmux.
    const createAdoptable = await t.app.inject({
      method: 'POST',
      url: '/api/adoptable',
      headers: headers(t),
      payload: { name: 'dev' },
    });
    expect(createAdoptable.statusCode).toBe(400);
    expect(createAdoptable.json().error.code).toBe('adoption_unsupported');

    // Session creation with adoptTargetId returns 400 on a lite host.
    const createSession = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: headers(t),
      payload: {
        agent: 'shell',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        transport: 'terminal',
        adoptTargetId: 'nonexistent-target',
      },
    });
    expect(createSession.statusCode).toBe(400);
    expect(createSession.json().error.code).toBe('adoption_unsupported');
  });

  it('refuses backend: tmux with 400 on linux when tmux is absent, and accepts it when tmux is installed', async () => {
    const emptyBin = makeBinDir([]);
    cleanups.push(emptyBin.cleanup);

    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        hostPlatform: 'linux',
        hostProfileLookupOpts: { searchDirs: [emptyBin.dir] },
        findSystemdRunFn: () => null,
      },
    );

    const refused = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { backend: 'tmux' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toMatch(/not found on PATH/i);

    await t.cleanup();
    t = undefined;

    const withTmux = makeBinDir(['tmux']);
    cleanups.push(withTmux.cleanup);

    t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        hostPlatform: 'linux',
        hostProfileLookupOpts: { searchDirs: [withTmux.dir] },
        findSystemdRunFn: () => '/usr/bin/systemd-run',
      },
    );

    const card = await buildHostCapabilities(t.context, {
      platform: 'linux',
      searchDirs: [withTmux.dir],
      findSystemdRunFn: () => '/usr/bin/systemd-run',
    });
    expect(card.profile).toBe('full');
    expect(card.processBackends).toEqual(['direct', 'tmux']);
    expect(card.tmuxAdoption).toBe(true);
    expect(card.systemdScope).toBe(true);
    expect(card.profileReasons).toEqual([]);

    const accepted = await t.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: headers(t),
      payload: { backend: 'tmux', adoptTmuxSocket: 'default' },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().settings.backend).toBe('tmux');
    expect(accepted.json().settings.adoptTmuxSocket).toBe('default');
  });
});

describe('PA-275 protocol compatibility and Windows buildChildEnv PATH handling', () => {
  it('parses legacy HostInfo and HostCapabilities with PA-275 fields omitted', () => {
    expect(
      HostInfo.safeParse({
        id: 'abc123',
        name: 'legacy-host',
        version: '1.0.0',
        protocol: { min: 1, max: 1 },
        online: true,
        codeServerBaseUrl: null,
      }).success,
    ).toBe(true);

    expect(
      HostCapabilities.safeParse({
        capabilitiesVersion: 1,
        platform: 'linux',
        arch: 'x64',
        osVersion: '6.8.0',
        description: '',
        tags: [],
        agents: [],
        executables: [],
        projects: [],
        pocketAgents: [],
      }).success,
    ).toBe(true);
  });

  it('deduplicates Windows Path/PATH overrides and strips POCKETAGENT_* case-insensitively', () => {
    const env = buildChildEnv({
      cwd: 'C:\\repo',
      platform: 'win32',
      base: {
        Path: 'C:\\Windows\\System32',
        POCKETAGENT_AUTH_TOKEN: 'secret-token',
        pocketagent_custom: 'hidden',
        USERPROFILE: 'C:\\Users\\dev',
      },
      overrides: {
        PATH: 'C:\\Users\\dev\\.local\\bin;C:\\Windows\\System32',
      },
    });

    expect(env.PATH).toBe('C:\\Users\\dev\\.local\\bin;C:\\Windows\\System32');
    expect('Path' in env).toBe(false);
    expect(env.POCKETAGENT_AUTH_TOKEN).toBeUndefined();
    expect(env.pocketagent_custom).toBeUndefined();
    expect(env.USERPROFILE).toBe('C:\\Users\\dev');
  });
});
