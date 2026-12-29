import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from '../hooks/useHashRoute.js';
import { NATIVE_SURFACE_LIGHT, NATIVE_SURFACE_TERMINAL } from '../native-bridge.js';
import {
  canRunIosViewTransition,
  clearActiveSessionTransport,
  getActiveSessionTransport,
  getRouteSwipeBackPolicy,
  getViewTransitionDirection,
  reportActiveSessionTransport,
  resetActiveSessionTransport,
  resolveEffectiveSwipeBackEnabled,
  resolveNativeThemeSurface,
  resolveSwipeBackRoute,
  runIosViewTransition,
} from './ios-navigation.js';

describe('ios-navigation (PA-347 View Transitions & smart edge-swipe back)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  beforeEach(() => {
    resetActiveSessionTransport();
  });

  afterEach(() => {
    resetActiveSessionTransport();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  });

  it('classifies push/pop View Transitions for top-level <-> detail routes and stays instantaneous for internal transitions', () => {
    // Top-level <-> detail routes
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'chat', conversationId: 'c1' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'chat', conversationId: 'c1' }, { name: 'list' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'terminal', sessionId: 's1' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'terminal', sessionId: 's1' }, { name: 'list' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'agents' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'settings' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'search-chats' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'list' }, { name: 'trash' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'trash' }, { name: 'list' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'settings' }, { name: 'list' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'hub' }, { name: 'hub-agents' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'hub-agents' }, { name: 'hub' })).toBe('pop');

    // Depth-1 <-> Depth-2 editor routes
    expect(getViewTransitionDirection({ name: 'cron' }, { name: 'cron-job', jobId: 'j1' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'cron-job', jobId: 'j1' }, { name: 'cron' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'webhooks' }, { name: 'webhook', webhookId: 'w1' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'webhook', webhookId: 'w1' }, { name: 'webhooks' })).toBe('pop');
    expect(getViewTransitionDirection({ name: 'planner' }, { name: 'planner-agent', agentId: 'a1' })).toBe('push');
    expect(getViewTransitionDirection({ name: 'planner-agent', agentId: 'a1' }, { name: 'planner' })).toBe('pop');

    // Instantaneous (zero transition delay): Notes tree selection, Ink breakout switching,
    // search query edits, in-place chat resume, same-depth jumps, and desktop split-pane tabs.
    expect(
      getViewTransitionDirection(
        { name: 'notes-vault', vaultId: 'v1', notePath: 'A.md' },
        { name: 'notes-vault', vaultId: 'v1', notePath: 'B.md' },
      ),
    ).toBeNull();
    expect(
      getViewTransitionDirection(
        { name: 'ink-breakout', vaultId: 'v1', notePath: 'A.ink.md', page: 1 },
        { name: 'ink-breakout', vaultId: 'v1', notePath: 'A.ink.md', page: 2 },
      ),
    ).toBeNull();
    expect(
      getViewTransitionDirection(
        { name: 'notes-vault', vaultId: 'v1', notePath: 'A.md' },
        { name: 'notes-breakout', vaultId: 'v1', notePath: 'A.md' },
      ),
    ).toBeNull();
    expect(
      getViewTransitionDirection(
        { name: 'chat', conversationId: 'c1' },
        { name: 'terminal', sessionId: 's1' },
      ),
    ).toBeNull();
    expect(
      getViewTransitionDirection(
        { name: 'search-chats', query: 'foo' },
        { name: 'search-chats', query: 'foobar' },
      ),
    ).toBeNull();
    expect(
      getViewTransitionDirection({ name: 'settings' }, { name: 'providers' }),
    ).toBeNull();
    expect(
      getViewTransitionDirection({ name: 'list' }, { name: 'chat', conversationId: 'c1' }, { desktop: true }),
    ).toBeNull();
  });

  it('guards View Transitions on html.ios-native or html.android-native, startViewTransition support, non-desktop layout, and reduced-motion', async () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished: Promise.resolve() };
    });

    function setupEnv(opts: {
      nativeClass?: 'ios-native' | 'android-native' | null;
      hasApi: boolean;
      reducedMotion?: boolean;
      desktop?: boolean;
    }) {
      const dataset: Record<string, string | undefined> = {};
      const classes = new Set<string>(opts.nativeClass ? [opts.nativeClass] : []);
      const doc: Record<string, unknown> = {
        documentElement: {
          dataset,
          classList: { contains: (c: string) => classes.has(c) },
        },
      };
      if (opts.hasApi) {
        doc.startViewTransition = startViewTransition;
      }
      const win = {
        matchMedia: (query: string) => ({
          matches:
            query.includes('prefers-reduced-motion')
              ? Boolean(opts.reducedMotion)
              : Boolean(opts.desktop),
        }),
      };
      (globalThis as unknown as { document: unknown }).document = doc;
      (globalThis as unknown as { window: unknown }).window = win;
      return { dataset };
    }

    // Regular browser (neither html.ios-native nor html.android-native) -> never runs View Transitions
    setupEnv({ nativeClass: null, hasApi: true });
    expect(canRunIosViewTransition()).toBe(false);
    const commit1 = vi.fn();
    expect(runIosViewTransition('push', commit1)).toBe(false);
    expect(commit1).toHaveBeenCalledTimes(1);
    expect(startViewTransition).not.toHaveBeenCalled();

    // Missing startViewTransition API -> synchronous commit
    setupEnv({ nativeClass: 'ios-native', hasApi: false });
    expect(canRunIosViewTransition()).toBe(false);
    setupEnv({ nativeClass: 'android-native', hasApi: false });
    expect(canRunIosViewTransition()).toBe(false);

    // prefers-reduced-motion: reduce -> synchronous commit
    setupEnv({ nativeClass: 'ios-native', hasApi: true, reducedMotion: true });
    expect(canRunIosViewTransition()).toBe(false);
    setupEnv({ nativeClass: 'android-native', hasApi: true, reducedMotion: true });
    expect(canRunIosViewTransition()).toBe(false);

    // Desktop / tablet split-pane layout -> synchronous commit
    setupEnv({ nativeClass: 'ios-native', hasApi: true, desktop: true });
    expect(canRunIosViewTransition()).toBe(false);
    setupEnv({ nativeClass: 'android-native', hasApi: true, desktop: true });
    expect(canRunIosViewTransition()).toBe(false);

    // Native iOS phone with startViewTransition & motion allowed -> animates and cleans up dataset
    const { dataset: iosDataset } = setupEnv({ nativeClass: 'ios-native', hasApi: true });
    expect(canRunIosViewTransition()).toBe(true);
    let capturedIosDirection: string | undefined;
    const commit2 = vi.fn(() => {
      capturedIosDirection = iosDataset.iosNavDirection;
    });
    expect(runIosViewTransition('push', commit2)).toBe(true);
    expect(capturedIosDirection).toBe('push');
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(iosDataset.iosNavDirection).toBeUndefined();
    expect(iosDataset.nativeNavDirection).toBeUndefined();

    // Native Android phone (`html.android-native`, PA-374) -> animates and cleans up dataset
    const { dataset: androidDataset } = setupEnv({ nativeClass: 'android-native', hasApi: true });
    expect(canRunIosViewTransition()).toBe(true);
    let capturedAndroidDirection: string | undefined;
    const commit3 = vi.fn(() => {
      capturedAndroidDirection = androidDataset.nativeNavDirection;
    });
    expect(runIosViewTransition('pop', commit3)).toBe(true);
    expect(capturedAndroidDirection).toBe('pop');
    expect(startViewTransition).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(androidDataset.iosNavDirection).toBeUndefined();
    expect(androidDataset.nativeNavDirection).toBeUndefined();
  });

  it('enables smart swipe-back on safe detail routes and strictly disables it on Notes, Ink, xterm terminals, /code/, and home', () => {
    const enabledRoutes: Route[] = [
      { name: 'chat', conversationId: 'c1' },
      { name: 'planner-chat', chatId: 'p1' },
      { name: 'agents' },
      { name: 'hub-agents' },
      { name: 'planner' },
      { name: 'planner-agent', agentId: 'a1' },
      { name: 'settings' },
      { name: 'providers' },
      { name: 'cron' },
      { name: 'cron-job', jobId: 'j1' },
      { name: 'webhooks' },
      { name: 'webhook', webhookId: 'w1' },
      { name: 'search-chats', query: 'abc' },
      { name: 'hub-chats-search' },
      { name: 'hub-notes-search' },
      { name: 'hub-templates' },
      { name: 'hub-template', templateId: 't1' },
      { name: 'compose' },
      { name: 'browsers' },
      { name: 'browser', browserId: 'b1' },
    ];
    for (const route of enabledRoutes) {
      expect(getRouteSwipeBackPolicy(route, '/'), route.name).toBe('enabled');
      expect(resolveEffectiveSwipeBackEnabled(route, null, '/'), route.name).toBe(true);
      expect(resolveSwipeBackRoute(route), route.name).not.toBeNull();
      // Even detail routes are strictly disabled under `/code/`
      expect(resolveEffectiveSwipeBackEnabled(route, null, '/code/'), `${route.name} /code/`).toBe(false);
    }

    const disabledRoutes: Route[] = [
      { name: 'list' },
      { name: 'hub' },
      { name: 'notes-vault', vaultId: 'v1' },
      { name: 'notes-vault', vaultId: 'v1', notePath: 'Daily.md' },
      { name: 'notes-breakout', vaultId: 'v1', notePath: 'Daily.md' },
      { name: 'ink-breakout', vaultId: 'v1', notePath: 'Sketch.ink.md' },
    ];
    for (const route of disabledRoutes) {
      expect(getRouteSwipeBackPolicy(route, '/'), route.name).toBe('disabled');
      expect(resolveEffectiveSwipeBackEnabled(route, 'structured', '/'), route.name).toBe(false);
      expect(resolveSwipeBackRoute(route), route.name).toBeNull();
    }

    // Session route (`#/s/<id>`): disabled while loading and for xterm.js terminals,
    // enabled only when confirmed `transport === 'structured'`.
    const sessionRoute: Route = { name: 'terminal', sessionId: 's1' };
    expect(getRouteSwipeBackPolicy(sessionRoute, '/')).toBe('by-session-transport');
    expect(resolveEffectiveSwipeBackEnabled(sessionRoute, null, '/')).toBe(false);
    expect(resolveEffectiveSwipeBackEnabled(sessionRoute, 'terminal', '/')).toBe(false);
    expect(resolveEffectiveSwipeBackEnabled(sessionRoute, 'structured', '/')).toBe(true);
    expect(resolveEffectiveSwipeBackEnabled(sessionRoute, 'structured', '/code/')).toBe(false);

    // Logical parent back targets
    expect(resolveSwipeBackRoute({ name: 'cron-job', jobId: 'j1' })).toEqual({ route: { name: 'cron' } });
    expect(resolveSwipeBackRoute({ name: 'webhook', webhookId: 'w1' })).toEqual({ route: { name: 'webhooks' } });
    expect(resolveSwipeBackRoute({ name: 'planner-agent', agentId: 'a1' })).toEqual({ route: { name: 'planner' } });
    expect(resolveSwipeBackRoute({ name: 'hub-template', templateId: 't1' })).toEqual({
      route: { name: 'hub-templates' },
      hostId: null,
    });
    expect(resolveSwipeBackRoute({ name: 'settings' })).toEqual({ route: { name: 'list' } });
  });

  it('tracks active session transport safely across session changes', () => {
    expect(getActiveSessionTransport('s1')).toBeNull();
    reportActiveSessionTransport('s1', 'structured');
    expect(getActiveSessionTransport('s1')).toBe('structured');
    expect(getActiveSessionTransport('s2')).toBeNull();

    // Clearing another session id must not clobber the active session
    clearActiveSessionTransport('s2');
    expect(getActiveSessionTransport('s1')).toBe('structured');

    reportActiveSessionTransport('s1', 'terminal');
    expect(getActiveSessionTransport('s1')).toBe('terminal');

    clearActiveSessionTransport('s1');
    expect(getActiveSessionTransport('s1')).toBeNull();
  });

  it('resolves dark terminal surface only on single-column xterm TerminalPage and light everywhere else (PA-346)', () => {
    const sessionRoute: Route = { name: 'terminal', sessionId: 's1' };
    expect(resolveNativeThemeSurface(sessionRoute, 'terminal', { desktop: false, pathname: '/' })).toEqual(
      NATIVE_SURFACE_TERMINAL,
    );
    // Structured chat sessions, unresolved sessions, desktop split-pane, and /code/ stay light.
    expect(resolveNativeThemeSurface(sessionRoute, 'structured', { desktop: false, pathname: '/' })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    expect(resolveNativeThemeSurface(sessionRoute, null, { desktop: false, pathname: '/' })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    expect(resolveNativeThemeSurface(sessionRoute, 'terminal', { desktop: true, pathname: '/' })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    expect(resolveNativeThemeSurface(sessionRoute, 'terminal', { desktop: false, pathname: '/code/' })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    // Chat, Notes, Settings, and home stay light.
    expect(resolveNativeThemeSurface({ name: 'list' }, 'terminal', { desktop: false })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    expect(resolveNativeThemeSurface({ name: 'notes-vault', vaultId: 'v1' }, 'terminal', { desktop: false })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
    expect(resolveNativeThemeSurface({ name: 'chat', conversationId: 'c1' }, null, { desktop: false })).toEqual(
      NATIVE_SURFACE_LIGHT,
    );
  });
});
