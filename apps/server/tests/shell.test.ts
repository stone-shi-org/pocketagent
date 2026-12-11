import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/index.js';
import type { ExecutableFs } from '../src/agents/registry.js';
import { wrapLoginShellCommand } from '../src/agents/registry.js';
import {
  buildInteractiveShellArgs,
  buildShellCommandArgs,
  classifyShellFamily,
  createShellAdapter,
  resolveDefaultShell,
} from '../src/agents/shell.js';
import { findPlannerTool, TOOL_INTEGRATION_DISABLED, type PlannerToolDeps } from '../src/planner/tools.js';
import { createTestApp, type TestApp } from './helpers.js';

function win32FixtureFs(rootDir: string, drivePrefix = 'C:\\'): ExecutableFs {
  const toHostPath = (winPath: string): string => {
    const resolved = path.win32.resolve(winPath);
    const normPrefix = drivePrefix.toLowerCase();
    if (!resolved.toLowerCase().startsWith(normPrefix)) {
      throw Object.assign(new Error(`ENOENT: ${winPath}`), { code: 'ENOENT' });
    }
    const rel = resolved.slice(normPrefix.length).split('\\').filter(Boolean);
    return path.join(rootDir, ...rel);
  };
  const toWinPath = (hostPath: string): string => {
    const rel = path.relative(rootDir, hostPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return hostPath;
    return path.win32.join(drivePrefix, ...rel.split(path.sep));
  };
  return {
    accessSync: (p, mode) => fs.accessSync(toHostPath(p), mode),
    statSync: (p) => fs.statSync(toHostPath(p)),
    realpathSync: (p) => toWinPath(fs.realpathSync(toHostPath(p))),
  };
}

describe('shell family classification and argv helpers (PA-268)', () => {
  it('classifies POSIX, PowerShell, cmd, and other shells across POSIX and win32 paths', () => {
    for (const s of [
      '/bin/sh',
      '/bin/bash',
      '/bin/zsh',
      '/usr/bin/dash',
      '/bin/ksh',
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\msys64\\usr\\bin\\zsh.exe',
      'sh.exe',
    ]) {
      expect(classifyShellFamily(s), s).toBe('posix');
    }

    for (const s of [
      'pwsh',
      'pwsh.exe',
      'PWSH.EXE',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'powershell',
      'powershell.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ]) {
      expect(classifyShellFamily(s), s).toBe('powershell');
    }

    for (const s of ['cmd', 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe', 'CMD.EXE']) {
      expect(classifyShellFamily(s), s).toBe('cmd');
    }

    for (const s of ['/opt/homebrew/bin/fish', '/usr/bin/nu', '']) {
      expect(classifyShellFamily(s), s).toBe('other');
    }
  });

  it('passes -i only to POSIX shells, -NoLogo to PowerShell, and no flags to cmd.exe', () => {
    for (const posix of ['/bin/bash', '/bin/zsh', '/bin/sh', 'C:\\Program Files\\Git\\bin\\bash.exe']) {
      expect(buildInteractiveShellArgs(posix)).toEqual(['-i']);
      expect(createShellAdapter(posix).buildCommand({ cwd: '/tmp', cols: 80, rows: 24 })).toEqual({
        command: posix,
        args: ['-i'],
      });
    }

    for (const ps of [
      'pwsh.exe',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'powershell.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ]) {
      expect(buildInteractiveShellArgs(ps)).toEqual(['-NoLogo']);
      expect(createShellAdapter(ps).buildCommand({ cwd: 'C:\\repo', cols: 80, rows: 24 })).toEqual({
        command: ps,
        args: ['-NoLogo'],
      });
    }

    for (const cmd of ['cmd.exe', 'C:\\Windows\\System32\\cmd.exe']) {
      expect(buildInteractiveShellArgs(cmd)).toEqual([]);
      expect(createShellAdapter(cmd).buildCommand({ cwd: 'C:\\repo', cols: 80, rows: 24 })).toEqual({
        command: cmd,
        args: [],
      });
    }

    expect(buildInteractiveShellArgs('/opt/homebrew/bin/fish')).toEqual([]);
  });

  it('builds shell-family-aware one-shot command argv for planner exec_command/bash', () => {
    expect(buildShellCommandArgs('pwsh.exe', 'Get-ChildItem', 'win32')).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-Command',
      'Get-ChildItem',
    ]);
    expect(
      buildShellCommandArgs(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'Write-Output hi',
        'win32',
      ),
    ).toEqual(['-NoLogo', '-NoProfile', '-Command', 'Write-Output hi']);

    expect(buildShellCommandArgs('cmd.exe', 'dir /b', 'win32')).toEqual(['/d', '/c', 'dir /b']);
    expect(buildShellCommandArgs('C:\\Windows\\System32\\cmd.exe', 'echo hi', 'win32')).toEqual([
      '/d',
      '/c',
      'echo hi',
    ]);

    // POSIX on Linux/macOS still wraps login PATH and passes -lc.
    const linuxArgv = buildShellCommandArgs('/bin/bash', 'echo hi', 'linux');
    expect(linuxArgv[0]).toBe('-lc');
    expect(linuxArgv[1]).toBe(wrapLoginShellCommand('/bin/bash', 'echo hi', 'linux'));

    // Fish on macOS keeps -lc without POSIX export PATH wrapper.
    expect(buildShellCommandArgs('/opt/homebrew/bin/fish', 'echo hi', 'darwin')).toEqual([
      '-lc',
      'echo hi',
    ]);

    // Git Bash on win32 gets -lc without POSIX export PATH='C:\...';... wrapping.
    expect(
      buildShellCommandArgs('C:\\Program Files\\Git\\bin\\bash.exe', 'echo hi', 'win32'),
    ).toEqual(['-lc', 'echo hi']);
  });

  it('resolves win32 default shell with injected path.win32 and PATHEXT, ignoring $SHELL', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-268-win-'));
    try {
      const fsMod = win32FixtureFs(tempDir);
      const makeWinFile = (...segments: string[]) => {
        const full = path.join(tempDir, ...segments);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '');
      };

      const baseLookup = {
        platform: 'win32' as const,
        pathModule: path.win32,
        fsModule: fsMod,
        homeDir: 'C:\\Users\\pa',
        pathExt: '.COM;.EXE;.BAT;.CMD',
      };

      const env = {
        SHELL: 'c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe',
        PATH: 'C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32',
      } as NodeJS.ProcessEnv;

      // Neither pwsh.exe nor powershell.exe exists -> cmd.exe.
      expect(resolveDefaultShell(env, 'win32', baseLookup)).toBe('cmd.exe');

      // Only Windows PowerShell 5.1 exists -> powershell.exe.
      makeWinFile('Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      expect(resolveDefaultShell(env, 'win32', baseLookup)).toBe('powershell.exe');

      // pwsh 7 exists -> pwsh.exe wins.
      makeWinFile('Program Files', 'PowerShell', '7', 'pwsh.exe');
      expect(resolveDefaultShell(env, 'win32', baseLookup)).toBe('pwsh.exe');

      // Linux/macOS still use $SHELL or platform fallback.
      expect(resolveDefaultShell({ SHELL: '/usr/bin/zsh' } as NodeJS.ProcessEnv, 'linux')).toBe(
        '/usr/bin/zsh',
      );
      expect(resolveDefaultShell({} as NodeJS.ProcessEnv, 'darwin')).toBe('/bin/zsh');
      expect(resolveDefaultShell({} as NodeJS.ProcessEnv, 'linux')).toBe('/bin/bash');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('planner shell command argv & boot warning (PA-268)', () => {
  let t: TestApp | null = null;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function plannerDepsFor(app: TestApp, shell: string): PlannerToolDeps {
    const c = app.context;
    return {
      workspaces: c.workspaces,
      plannerWorkspaces: c.plannerWorkspaces,
      sessions: c.sessions,
      worktrees: c.worktrees,
      historyDeps: {
        sessions: c.sessions,
        conversations: c.conversations,
        agyTranscripts: c.agyTranscripts,
        piTranscripts: c.piTranscripts,
      },
      shell,
      memory: c.plannerMemory,
      mcpRegistry: c.mcpRegistry,
      skills: c.skills,
      workspaceId: c.plannerWorkspaces.getDefault()?.id ?? null,
      workspacePath: app.projectDir,
      webSearch: TOOL_INTEGRATION_DISABLED,
      urlFetch: TOOL_INTEGRATION_DISABLED,
      agents: c.agents,
      subagents: {
        startPocketAgentChat: async () => {
          throw new Error('not in this test');
        },
        pocketAgentChatStatus: async () => ({ status: 'gone', summary: '' }),
        pocketAgentEnabledTools: () => [],
        findLiveCodingSubagent: () => null,
        recordCodingSubagent: () => {},
        spawnsThisTurn: () => 0,
        recordSpawn: () => {},
      },
      spawnDepth: 0,
      telegram: { links: [], send: async () => ({ ok: false, error: 'no' }) },
      db: c.db,
      config: c.config,
      customClaudeProviders: c.customClaudeProviders,
      telegramBots: c.telegramBots,
      webhooks: c.webhooks,
      cron: c.cron,
    };
  }

  // PA-276: spawns `#!/bin/sh` stub scripts to inspect argv (POSIX-only).
  it.skipIf(process.platform === 'win32')(
    'spawns PowerShell and cmd with family-specific argv in planner bash/exec_command (POSIX shebang stub)',
    async () => {
    t = await createTestApp();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-268-planner-'));
    const fakePwsh = path.join(tempDir, 'pwsh');
    const fakeCmd = path.join(tempDir, 'cmd.exe');
    const argPrinter = '#!/bin/sh\nfor a in "$@"; do printf "ARG:%s\\n" "$a"; done\n';
    fs.writeFileSync(fakePwsh, argPrinter, { mode: 0o755 });
    fs.writeFileSync(fakeCmd, argPrinter, { mode: 0o755 });

    const bashTool = findPlannerTool('bash')!;
    const psRes = (await bashTool.execute(plannerDepsFor(t, fakePwsh), {
      command: 'Get-Date',
    })) as { content: string; isError?: boolean };
    expect(psRes.isError).toBe(false);
    expect(psRes.content).toContain('ARG:-NoLogo\nARG:-NoProfile\nARG:-Command\nARG:Get-Date');
    expect(psRes.content).not.toContain('ARG:-lc');

    const cmdRes = (await bashTool.execute(plannerDepsFor(t, fakeCmd), {
      command: 'dir /b',
    })) as { content: string; isError?: boolean };
    expect(cmdRes.isError).toBe(false);
    expect(cmdRes.content).toContain('ARG:/d\nARG:/c\nARG:dir /b');
    expect(cmdRes.content).not.toContain('ARG:-lc');
  });

  it('logs a clear warning at boot when stored shell does not exist without overwriting it', async () => {
    const db = openDatabase(':memory:');
    try {
      const logs: string[] = [];
      const loggerStream = new Writable({
        write(chunk, _encoding, cb) {
          logs.push(chunk.toString('utf8'));
          cb();
        },
      });
      const bogusShell = '/nonexistent/path/to/missing-shell';
      t = await createTestApp(
        { POCKETAGENT_SHELL: bogusShell },
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        loggerStream,
      );

      const combined = logs.join('');
      expect(combined).toContain('Configured shell (/nonexistent/path/to/missing-shell) was not found');
      // Stored setting is preserved (not silently overwritten), and shell adapter reports unavailable.
      expect(t.context.config.shell).toBe(bogusShell);
      expect(t.context.agents.get('shell')?.isAvailable?.()).toBe(false);
    } finally {
      if (t) {
        await t.cleanup();
        t = null;
      }
      db.close();
    }
  });
});
