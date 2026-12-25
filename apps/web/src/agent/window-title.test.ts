import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearActiveWindowContextTitle,
  deriveNativeWindowTitle,
  getActiveWindowContextTitle,
  reportActiveWindowContextTitle,
  resetActiveWindowContextTitle,
  subscribeActiveWindowContextTitle,
  windowTitleScopeKey,
} from './window-title.js';

describe('window-title (PA-350)', () => {
  afterEach(() => {
    resetActiveWindowContextTitle();
    vi.unstubAllGlobals();
  });

  it('formats distinct iPad Stage Manager titles for Notes, Ink, Sessions, and Hub views', () => {
    expect(
      deriveNativeWindowTitle({
        route: { name: 'notes-breakout', vaultId: 'v1', notePath: 'ML Wiki.md' },
        isHub: true,
        hostLabel: 'homesrv',
        context: { scopeKey: 'notes:v1', title: 'ML Wiki', subtitle: 'Research' },
      }),
    ).toEqual({ title: 'Notes · ML Wiki', subtitle: 'homesrv' });

    expect(
      deriveNativeWindowTitle({
        route: { name: 'ink-breakout', vaultId: 'v1', notePath: 'Arch.ink.md' },
        isHub: false,
        hostLabel: null,
        context: { scopeKey: 'notes:v1', title: 'Arch', subtitle: 'Work Vault' },
      }),
    ).toEqual({ title: 'Ink · Arch', subtitle: 'Work Vault' });

    expect(
      deriveNativeWindowTitle({
        route: { name: 'terminal', sessionId: 's1' },
        isHub: true,
        hostLabel: 'homesrv',
        context: { scopeKey: 'session:s1', title: 'Claude', subtitle: 'src/app' },
      }),
    ).toEqual({ title: 'homesrv · Claude', subtitle: 'src/app' });

    expect(
      deriveNativeWindowTitle({
        route: { name: 'planner-chat', chatId: 'c1' },
        isHub: true,
        hostLabel: 'homesrv',
        context: { scopeKey: 'planner:c1', title: 'Release Checklist' },
      }),
    ).toEqual({ title: 'homesrv · Release Checklist' });

    expect(
      deriveNativeWindowTitle({
        route: { name: 'list' },
        isHub: true,
        hostLabel: null,
      }),
    ).toEqual({ title: 'PocketAgent', subtitle: 'All Hosts' });
  });

  it('stays a strict no-op in regular browsers and notifies subscribers in native shell', () => {
    const spy = vi.fn();
    const unsubBrowser = subscribeActiveWindowContextTitle(spy);
    reportActiveWindowContextTitle({ scopeKey: 'notes:v1', title: 'Hidden' });
    expect(getActiveWindowContextTitle('notes:v1')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    unsubBrowser();

    vi.stubGlobal('window', { __pocketAgentNative: { platform: 'ipados' } });
    const unsubNative = subscribeActiveWindowContextTitle(spy);
    reportActiveWindowContextTitle({ scopeKey: 'notes:v1', title: 'ML Wiki', subtitle: 'Research' });
    expect(getActiveWindowContextTitle('notes:v1')).toEqual({
      scopeKey: 'notes:v1',
      title: 'ML Wiki',
      subtitle: 'Research',
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(windowTitleScopeKey({ name: 'notes-breakout', vaultId: 'v1' })).toBe('notes:v1');

    clearActiveWindowContextTitle('notes:v1');
    expect(getActiveWindowContextTitle('notes:v1')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
    unsubNative();
  });
});
