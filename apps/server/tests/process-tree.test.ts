import type { ExecFileException } from 'node:child_process';
import type { IPty } from 'node-pty';
import { describe, expect, it, vi } from 'vitest';
import { DirectProcessHandle, DirectPtyBackend } from '../src/backends/direct.js';
import {
  isAlreadyGoneError,
  isWindowsTaskkillAlreadyGone,
  killProcessTree,
  windowsTaskkillPath,
  type ProcessTreeExecFile,
  type ProcessTreeLogger,
} from '../src/process-tree.js';

function makeLogger(): ProcessTreeLogger & { warns: Array<{ obj: Record<string, unknown>; msg: string }> } {
  const warns: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    warns,
    warn: (obj, msg) => {
      warns.push({ obj, msg });
    },
  };
}

function makeFakePty(pid = 4242): IPty & { killCalls: unknown[][] } {
  const killCalls: unknown[][] = [];
  return {
    pid,
    cols: 80,
    rows: 24,
    process: 'pwsh.exe',
    handleFlowControl: false,
    killCalls,
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: () => {},
    resize: () => {},
    clear: () => {},
    destroy: () => {},
    pause: () => {},
    resume: () => {},
    kill: (...args: unknown[]) => {
      killCalls.push(args);
    },
  } as unknown as IPty & { killCalls: unknown[][] };
}

describe('killProcessTree (PA-269)', () => {
  it('ignores missing or non-positive/pid-1 pids to avoid signaling self or all processes', () => {
    const execFile = vi.fn<ProcessTreeExecFile>();
    const kill = vi.fn();

    for (const badPid of [undefined, 0, -1, 1, Number.NaN, 12.5]) {
      killProcessTree(badPid, { platform: 'win32', execFile });
      killProcessTree(badPid, { platform: 'linux', kill });
    }

    expect(execFile).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  describe('on win32', () => {
    it('invokes pinned %SystemRoot%\\System32\\taskkill.exe /T /F /PID <pid> via argv with windowsHide and no shell', () => {
      const logger = makeLogger();
      const execFile = vi.fn<ProcessTreeExecFile>((_file, _args, _opts, cb) => {
        cb(null, 'SUCCESS: The process with PID 4321 has been terminated.\r\n', '');
      });

      killProcessTree(4321, { platform: 'win32', execFile, logger });

      expect(execFile).toHaveBeenCalledTimes(1);
      const [file, args, opts] = execFile.mock.calls[0]!;
      expect(file).toBe(windowsTaskkillPath());
      expect(file).toMatch(/\\System32\\taskkill\.exe$/i);
      expect(args).toEqual(['/T', '/F', '/PID', '4321']);
      expect(opts.windowsHide).toBe(true);
      expect(logger.warns).toEqual([]);

      // Respects explicit systemRoot override.
      killProcessTree(4321, { platform: 'win32', execFile, logger, systemRoot: 'D:\\Win\\' });
      expect(execFile.mock.calls[1]![0]).toBe('D:\\Win\\System32\\taskkill.exe');
    });

    it('treats process-not-found exit code 128 or taskkill not-found messages as already gone', () => {
      const logger = makeLogger();
      const cases: Array<{ code: number; stderr: string }> = [
        { code: 128, stderr: 'ERROR: The process "4321" not found.\r\n' },
        { code: 128, stderr: 'localized error without english text' },
        { code: 1, stderr: 'ERROR: The process with PID 4321 could not be terminated.\r\nReason: There is no running instance of the task.\r\n' },
      ];

      for (const c of cases) {
        const err = Object.assign(new Error('taskkill failed'), { code: c.code }) as ExecFileException;
        const execFile = vi.fn<ProcessTreeExecFile>((_file, _args, _opts, cb) => {
          cb(err, '', c.stderr);
        });
        killProcessTree(4321, { platform: 'win32', execFile, logger });
      }

      expect(logger.warns).toEqual([]);
      expect(isWindowsTaskkillAlreadyGone(null, '', '')).toBe(false);
    });

    it('logs failures other than already-gone (e.g. Access denied or ENOENT) and tries fallbackKill on ENOENT', () => {
      const logger = makeLogger();
      const accessDenied = Object.assign(new Error('Command failed'), { code: 1 }) as ExecFileException;
      const execAccessDenied = vi.fn<ProcessTreeExecFile>((_file, _args, _opts, cb) => {
        cb(accessDenied, '', 'ERROR: The process with PID 4321 could not be terminated.\r\nReason: Access is denied.\r\n');
      });
      const fallbackNotCalled = vi.fn();

      killProcessTree(4321, {
        platform: 'win32',
        execFile: execAccessDenied,
        fallbackKill: fallbackNotCalled,
        logger,
      });

      expect(logger.warns).toHaveLength(1);
      expect(logger.warns[0]!.msg).toBe('failed to kill Windows process tree');
      expect(logger.warns[0]!.obj.pid).toBe(4321);
      expect(fallbackNotCalled).not.toHaveBeenCalled();

      const enoent = Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' }) as ExecFileException;
      const execEnoent = vi.fn<ProcessTreeExecFile>((_file, _args, _opts, cb) => {
        cb(enoent, '', '');
      });
      const fallbackOnEnoent = vi.fn();

      killProcessTree(4321, {
        platform: 'win32',
        execFile: execEnoent,
        fallbackKill: fallbackOnEnoent,
        logger,
      });

      expect(logger.warns).toHaveLength(2);
      expect(fallbackOnEnoent).toHaveBeenCalledTimes(1);
    });
  });

  describe('on POSIX', () => {
    it('signals the negative process group pid unchanged and ignores ESRCH', () => {
      const logger = makeLogger();
      const kill = vi.fn();

      killProcessTree(5678, { platform: 'linux', signal: 'SIGTERM', kill, logger });
      expect(kill).toHaveBeenCalledWith(-5678, 'SIGTERM');
      expect(logger.warns).toEqual([]);

      const esrch = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      const killMissing = vi.fn(() => {
        throw esrch;
      });
      const fallbackKill = vi.fn();

      killProcessTree(5678, {
        platform: 'darwin',
        signal: 'SIGKILL',
        kill: killMissing,
        fallbackKill,
        logger,
      });

      expect(killMissing).toHaveBeenCalledWith(-5678, 'SIGKILL');
      expect(fallbackKill).toHaveBeenCalledTimes(1);
      expect(logger.warns).toEqual([]);
    });

    it('logs non-ESRCH group and fallback failures instead of swallowing them', () => {
      const logger = makeLogger();
      const eperm = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      const kill = vi.fn(() => {
        throw eperm;
      });
      const fallbackKill = vi.fn(() => {
        throw eperm;
      });

      killProcessTree(5678, {
        platform: 'linux',
        signal: 'SIGKILL',
        kill,
        fallbackKill,
        logger,
      });

      expect(logger.warns).toHaveLength(2);
      expect(logger.warns[0]!.msg).toBe('failed to signal process group');
      expect(logger.warns[1]!.msg).toBe('failed to signal process');
    });
  });
});

describe('DirectPtyBackend / DirectProcessHandle (PA-269)', () => {
  it('calls proc.kill() with no signal argument on win32 and then kills the process tree', async () => {
    const logger = makeLogger();
    const fakeProc = makeFakePty(7788);
    const execFile = vi.fn<ProcessTreeExecFile>((_file, _args, _opts, cb) => {
      cb(null, '', '');
    });
    const spawnPty = vi.fn(() => fakeProc);

    const backend = new DirectPtyBackend({
      platform: 'win32',
      logger,
      spawnPty,
      execFile,
    });
    const handle = await backend.start({
      sessionId: 's-win',
      command: 'pwsh.exe',
      args: ['-NoLogo'],
      cwd: 'C:\\repo',
      env: {},
      cols: 80,
      rows: 24,
    });

    for (const sig of ['SIGTERM', 'SIGKILL', 'SIGHUP'] as const) {
      handle.kill(sig);
    }

    expect(fakeProc.killCalls).toEqual([[], [], []]);
    expect(execFile).toHaveBeenCalledTimes(3);
    for (const call of execFile.mock.calls) {
      expect(call[0]).toBe(windowsTaskkillPath());
      expect(call[1]).toEqual(['/T', '/F', '/PID', '7788']);
      expect(call[2].windowsHide).toBe(true);
    }
    expect(logger.warns).toEqual([]);
  });

  it('logs unexpected proc.kill() errors on win32 instead of swallowing them, while ignoring already-gone errors', () => {
    const logger = makeLogger();
    const killTree = vi.fn();

    const badProc = makeFakePty(8899);
    badProc.kill = () => {
      throw new Error('Signals not supported on windows.');
    };
    const badHandle = new DirectProcessHandle(badProc, {
      platform: 'win32',
      logger,
      killTree,
    });
    badHandle.kill('SIGTERM');

    expect(logger.warns).toHaveLength(1);
    expect(logger.warns[0]!.msg).toBe('failed to kill PTY process');
    expect(killTree).toHaveBeenCalledWith(8899, {
      signal: 'SIGTERM',
      logger,
      platform: 'win32',
    });

    const goneProc = makeFakePty(8900);
    goneProc.kill = () => {
      throw new Error('Pty seems to have been killed already');
    };
    const goneHandle = new DirectProcessHandle(goneProc, {
      platform: 'win32',
      logger,
      killTree,
    });
    goneHandle.kill('SIGKILL');

    expect(logger.warns).toHaveLength(1);
    expect(isAlreadyGoneError(new Error('Signals not supported on windows.'))).toBe(false);
    expect(isAlreadyGoneError(Object.assign(new Error('ESRCH'), { code: 'ESRCH' }))).toBe(true);
  });

  it('passes the signal argument to proc.kill(signal) on POSIX', async () => {
    const logger = makeLogger();
    const fakeProc = makeFakePty(9012);
    const killTree = vi.fn();
    const backend = new DirectPtyBackend({
      platform: 'linux',
      logger,
      spawnPty: () => fakeProc,
      killTree,
    });

    const handle = await backend.start({
      sessionId: 's-posix',
      command: '/bin/bash',
      args: ['-i'],
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
    });

    handle.kill('SIGTERM');
    handle.kill('SIGKILL');

    expect(fakeProc.killCalls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(killTree).not.toHaveBeenCalled();
    expect(logger.warns).toEqual([]);
  });
});
