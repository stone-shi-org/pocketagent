import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWindowsConsoleRunner,
  WINDOWS_TO_CONSOLE_TASK_NAME,
  type ExecFileLike,
} from '../src/admin/windows-console.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

describe('Windows return-to-console runner (PA-273)', () => {
  it('never spawns subprocesses on non-Windows platforms', async () => {
    const execFile = vi.fn<ExecFileLike>();
    const runner = createWindowsConsoleRunner({ platform: 'linux', execFile });

    expect(await runner.isAvailable()).toBe(false);
    expect(await runner.returnToConsole()).toEqual({
      ok: false,
      code: 'unsupported_platform',
      message: expect.stringMatching(/Windows/),
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('queries and triggers the fixed PocketAgentToConsole task with windowsHide on win32', async () => {
    const execFile = vi.fn<ExecFileLike>().mockResolvedValue({ stdout: '', stderr: '' });
    const runner = createWindowsConsoleRunner({
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execFile,
    });

    expect(await runner.isAvailable()).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\schtasks.exe',
      ['/Query', '/TN', `\\${WINDOWS_TO_CONSOLE_TASK_NAME}`],
      { timeout: 3_000, windowsHide: true },
    );

    execFile.mockClear();
    const res = await runner.returnToConsole();
    expect(res).toEqual({ ok: true, taskName: WINDOWS_TO_CONSOLE_TASK_NAME });
    expect(execFile).toHaveBeenNthCalledWith(
      1,
      'C:\\Windows\\System32\\schtasks.exe',
      ['/Query', '/TN', `\\${WINDOWS_TO_CONSOLE_TASK_NAME}`],
      { timeout: 3_000, windowsHide: true },
    );
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      'C:\\Windows\\System32\\schtasks.exe',
      ['/Run', '/TN', `\\${WINDOWS_TO_CONSOLE_TASK_NAME}`],
      { timeout: 10_000, windowsHide: true },
    );
  });

  it('reports task_not_installed when the scheduled task is missing', async () => {
    const execFile = vi.fn<ExecFileLike>().mockRejectedValue(new Error('not found'));
    const runner = createWindowsConsoleRunner({
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execFile,
    });

    expect(await runner.isAvailable()).toBe(false);
    const res = await runner.returnToConsole();
    expect(res).toEqual({
      ok: false,
      code: 'task_not_installed',
      message: expect.stringContaining('install-to-console'),
    });
    // /Run must not be attempted if /Query already showed the task is absent.
    expect(execFile).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(['/Run']),
      expect.anything(),
    );
  });

  it('reports task_failed when schtasks /Run fails', async () => {
    const execFile = vi.fn<ExecFileLike>()
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockRejectedValueOnce(new Error('Access is denied.'));
    const runner = createWindowsConsoleRunner({
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execFile,
    });

    const res = await runner.returnToConsole();
    expect(res).toEqual({
      ok: false,
      code: 'task_failed',
      message: expect.stringContaining('Access is denied.'),
    });
  });
});

describe('POST /api/admin/return-to-console', () => {
  let t: TestApp;

  afterEach(async () => {
    await t?.cleanup();
  });

  it('requires authentication like every other /api/admin route', async () => {
    t = await createTestApp();
    const res = await t.app.inject({ method: 'POST', url: '/api/admin/return-to-console' });
    expect(res.statusCode).toBe(401);
  });

  it('reports returnToConsoleSupported on drain-state and triggers the runner', async () => {
    t = await createTestApp();
    const isAvailable = vi.fn().mockResolvedValue(true);
    const returnToConsole = vi.fn().mockResolvedValue({
      ok: true,
      taskName: WINDOWS_TO_CONSOLE_TASK_NAME,
    });
    t.context.admin.setWindowsConsoleRunner({ isAvailable, returnToConsole });

    const drainRes = await t.app.inject({
      method: 'GET',
      url: '/api/admin/drain-state',
      headers: authHeaders(t.cookie),
    });
    expect(drainRes.statusCode).toBe(200);
    expect(drainRes.json().returnToConsoleSupported).toBe(true);

    const postRes = await t.app.inject({
      method: 'POST',
      url: '/api/admin/return-to-console',
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toEqual({ ok: true, taskName: WINDOWS_TO_CONSOLE_TASK_NAME });
    expect(returnToConsole).toHaveBeenCalledTimes(1);
  });

  it('returns 501 when unsupported or task not installed, and 500 on task failure', async () => {
    t = await createTestApp();
    t.context.admin.setWindowsConsoleRunner({
      isAvailable: async () => false,
      returnToConsole: async () => ({
        ok: false,
        code: 'unsupported_platform',
        message: 'Return to console is only available on Windows hosts.',
      }),
    });

    const unsupportedRes = await t.app.inject({
      method: 'POST',
      url: '/api/admin/return-to-console',
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(unsupportedRes.statusCode).toBe(501);
    expect(unsupportedRes.json().error.code).toBe('unsupported_platform');

    t.context.admin.setWindowsConsoleRunner({
      isAvailable: async () => true,
      returnToConsole: async () => ({
        ok: false,
        code: 'task_failed',
        message: 'schtasks failed',
      }),
    });
    const failedRes = await t.app.inject({
      method: 'POST',
      url: '/api/admin/return-to-console',
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(failedRes.statusCode).toBe(500);
    expect(failedRes.json().error.code).toBe('task_failed');
  });
});
