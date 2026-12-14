import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST, hostEndpoint } from '../api/host.js';
import {
  BREAKOUT_WINDOW_FEATURES,
  breakoutDocumentTitle,
  breakoutHostSegment,
  breakoutWindowTarget,
  buildAppBaseUrl,
  buildBreakoutHash,
  buildBreakoutNoteUrl,
  buildFullAppNoteHash,
  buildFullAppRouteHash,
  buildFullAppRouteUrl,
  buildInkBreakoutHash,
  buildInkBreakoutNoteUrl,
  inkBreakoutWindowTarget,
  openBreakoutWindow,
  openInkBreakoutWindow,
  openNoteInFullApp,
  openRouteInFullApp,
  shouldOpenInkBreakoutInPlace,
} from './breakout.js';

describe('notes breakout helpers (PA-255)', () => {
  it('resolves host segments for standalone, Hub default host, and Hub named host', () => {
    expect(breakoutHostSegment(DEFAULT_HOST)).toBeNull();
    expect(breakoutHostSegment(DEFAULT_HOST, 'alpha')).toBe('alpha');
    expect(breakoutHostSegment(hostEndpoint('beta', '/h/beta'), 'beta')).toBe('beta');
    expect(breakoutHostSegment(hostEndpoint('dev02', '/h/dev02'))).toBe('dev02');
  });

  it('never builds breakout URLs under /embed/ so framing restrictions stay intact', () => {
    expect(buildAppBaseUrl({ origin: 'https://pa.example.com', pathname: '/' })).toBe(
      'https://pa.example.com/',
    );
    expect(buildAppBaseUrl({ origin: 'https://pa.example.com', pathname: '/embed/' })).toBe(
      'https://pa.example.com/',
    );
    expect(buildAppBaseUrl({ origin: 'https://pa.example.com', pathname: '/embed' })).toBe(
      'https://pa.example.com/',
    );

    expect(
      buildBreakoutNoteUrl({
        vaultId: 'v-1',
        notePath: 'Topics/Architecture.md',
        hostId: 'beta',
        location: { origin: 'https://hub.example.com', pathname: '/embed/' },
      }),
    ).toBe('https://hub.example.com/#/h/beta/breakout/notes/v-1/Topics%2FArchitecture.md');
  });

  it('builds bare and host-qualified hashes for breakout and full-app routes', () => {
    expect(buildBreakoutHash('v-1')).toBe('#/breakout/notes/v-1');
    expect(buildBreakoutHash('v-1', 'Welcome.md', null)).toBe(
      '#/breakout/notes/v-1/Welcome.md',
    );
    expect(buildBreakoutHash('v-1', 'Topics/Plan.md', 'dev02')).toBe(
      '#/h/dev02/breakout/notes/v-1/Topics%2FPlan.md',
    );
    expect(buildFullAppNoteHash('v-1', 'Welcome.md', null)).toBe('#/notes/v-1/Welcome.md');
    expect(buildFullAppNoteHash('v-1', 'Welcome.md', 'alpha')).toBe(
      '#/h/alpha/notes/v-1/Welcome.md',
    );
  });

  it('opens a named popup window per vault and focuses it, or a normal tab when newTab is true', () => {
    const focus = vi.fn();
    const open = vi.fn().mockReturnValue({ focus });
    const win = {
      location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '#/notes/v-1/Welcome.md' },
      open,
    };

    openBreakoutWindow({ vaultId: 'v-1', notePath: 'Welcome.md', hostId: null, win });
    expect(open).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/#/breakout/notes/v-1/Welcome.md',
      breakoutWindowTarget('v-1'),
      BREAKOUT_WINDOW_FEATURES,
    );
    expect(breakoutWindowTarget('v-1')).toBe('pa-breakout-v-1');
    expect(focus).toHaveBeenCalledTimes(1);

    open.mockClear();
    openBreakoutWindow({
      vaultId: 'v-1',
      notePath: 'Welcome.md',
      hostId: 'beta',
      newTab: true,
      win,
    });
    expect(open).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/#/h/beta/breakout/notes/v-1/Welcome.md',
      '_blank',
    );
  });

  it('returns to the full app via window.opener when open, new tab on desktop, or in-place on phone', () => {
    const openerFocus = vi.fn();
    const opener = { closed: false, location: { hash: '#/notes/v-1/Old.md' }, focus: openerFocus };
    const open = vi.fn();
    const onNavigateInPlace = vi.fn();

    const viaOpener = openNoteInFullApp({
      vaultId: 'v-1',
      notePath: 'Topics/Architecture.md',
      hostId: 'dev01',
      isDesktop: true,
      onNavigateInPlace,
      win: {
        location: { origin: 'https://hub.example.com', pathname: '/', hash: '' },
        open,
        opener,
      },
    });
    expect(viaOpener).toBe('opener');
    expect(opener.location.hash).toBe('#/h/dev01/notes/v-1/Topics%2FArchitecture.md');
    expect(openerFocus).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    // Closed opener on desktop -> opens a new tab.
    const tabFocus = vi.fn();
    open.mockReturnValueOnce({ focus: tabFocus });
    const viaTab = openNoteInFullApp({
      vaultId: 'v-1',
      notePath: 'Welcome.md',
      hostId: null,
      isDesktop: true,
      onNavigateInPlace,
      win: {
        location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '' },
        open,
        opener: { closed: true, location: { hash: '' } },
      },
    });
    expect(viaTab).toBe('new-tab');
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:8787/#/notes/v-1/Welcome.md', '_blank');
    expect(tabFocus).toHaveBeenCalledTimes(1);

    // Phone (no opener) -> navigates in-place, never opens a new window.
    open.mockClear();
    const viaPhone = openNoteInFullApp({
      vaultId: 'v-1',
      notePath: 'Welcome.md',
      hostId: null,
      isDesktop: false,
      onNavigateInPlace,
      win: {
        location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '' },
        open,
        opener: null,
      },
    });
    expect(viaPhone).toBe('in-place');
    expect(open).not.toHaveBeenCalled();
    expect(onNavigateInPlace).toHaveBeenCalledTimes(1);
  });

  it('promotes coding sessions and Pocket Agent chats to full app using the same opener/new-tab/in-place logic (PA-263)', () => {
    expect(buildFullAppRouteHash({ name: 'terminal', sessionId: 'sess-42' }, null)).toBe('#/s/sess-42');
    expect(buildFullAppRouteHash({ name: 'terminal', sessionId: 'sess-42' }, 'dev02')).toBe(
      '#/h/dev02/s/sess-42',
    );
    expect(
      buildFullAppRouteUrl({
        route: { name: 'planner-chat', chatId: 'chat-7' },
        hostId: 'alpha',
        location: { origin: 'https://hub.example.com', pathname: '/' },
      }),
    ).toBe('https://hub.example.com/#/h/alpha/planner/chat-7');

    // Open opener -> navigates opener to promoted coding session and focuses it
    const openerFocus = vi.fn();
    const opener = { closed: false, location: { hash: '#/notes/v-1/Welcome.md' }, focus: openerFocus };
    const open = vi.fn();
    const onNavigateInPlace = vi.fn();

    const promotedCoding = openRouteInFullApp({
      route: { name: 'terminal', sessionId: 'sess-42' },
      hostId: 'dev01',
      isDesktop: true,
      onNavigateInPlace,
      win: {
        location: { origin: 'https://hub.example.com', pathname: '/', hash: '' },
        open,
        opener,
      },
    });
    expect(promotedCoding).toBe('opener');
    expect(opener.location.hash).toBe('#/h/dev01/s/sess-42');
    expect(openerFocus).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    // Closed opener on desktop -> opens Pocket Agent chat in new full-app tab
    const tabFocus = vi.fn();
    open.mockReturnValueOnce({ focus: tabFocus });
    const promotedPocketTab = openRouteInFullApp({
      route: { name: 'planner-chat', chatId: 'chat-7' },
      hostId: null,
      isDesktop: true,
      onNavigateInPlace,
      win: {
        location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '' },
        open,
        opener: { closed: true, location: { hash: '' } },
      },
    });
    expect(promotedPocketTab).toBe('new-tab');
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:8787/#/planner/chat-7', '_blank');
    expect(tabFocus).toHaveBeenCalledTimes(1);

    // Phone -> navigates in-place without calling window.open
    open.mockClear();
    const promotedPhone = openRouteInFullApp({
      route: { name: 'planner-chat', chatId: 'chat-7' },
      hostId: null,
      isDesktop: false,
      onNavigateInPlace,
      win: {
        location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '' },
        open,
        opener: null,
      },
    });
    expect(promotedPhone).toBe('in-place');
    expect(open).not.toHaveBeenCalled();
    expect(onNavigateInPlace).toHaveBeenCalledTimes(1);
  });

  it('formats breakout document.title from note name, virtual label, or vault name fallback', () => {
    expect(breakoutDocumentTitle({ notePath: 'Topics/Architecture.md', vaultName: 'Work' })).toBe(
      'Architecture',
    );
    expect(breakoutDocumentTitle({ notePath: 'Assets/diagram.png', vaultName: 'Work' })).toBe(
      'diagram.png',
    );
    expect(
      breakoutDocumentTitle({
        notePath: '__calendar__',
        virtualLabel: 'Calendar',
        vaultName: 'Work',
      }),
    ).toBe('Calendar');
    expect(breakoutDocumentTitle({ notePath: null, vaultName: 'Personal Vault' })).toBe(
      'Personal Vault',
    );
    expect(breakoutDocumentTitle({ notePath: null, vaultName: null })).toBe('Notes');
  });

  describe('dedicated Ink Breakout helpers (PA-303)', () => {
    it('uses a separate named popup target per vault from classic Notes breakout', () => {
      expect(inkBreakoutWindowTarget('v-1')).toBe('pa-ink-breakout-v-1');
      expect(inkBreakoutWindowTarget('v-1')).not.toBe(breakoutWindowTarget('v-1'));
    });

    it('builds bare and host-qualified ink-breakout URLs with deep-link params and never /embed/', () => {
      expect(buildInkBreakoutHash('v-1')).toBe('#/breakout/ink/v-1');
      expect(
        buildInkBreakoutHash('v-1', 'Planners/2027 Daily.ink.md', 'dev02', {
          date: '2027-07-30',
          page: 3,
          highlight: 'g_123',
        }),
      ).toBe(
        '#/h/dev02/breakout/ink/v-1/Planners%2F2027%20Daily.ink.md?date=2027-07-30&page=3&highlight=g_123',
      );
      expect(
        buildInkBreakoutNoteUrl({
          vaultId: 'v-1',
          notePath: 'Daily.ink.md',
          hostId: 'alpha',
          page: 5,
          location: { origin: 'https://hub.example.com', pathname: '/embed/' },
        }),
      ).toBe('https://hub.example.com/#/h/alpha/breakout/ink/v-1/Daily.ink.md?page=5');
    });

    it('detects coarse-pointer tablets and standalone PWAs for in-place navigation', () => {
      const fineDesktop = {
        matchMedia: () => ({ matches: false }),
        navigator: { standalone: false },
      };
      expect(shouldOpenInkBreakoutInPlace(fineDesktop)).toBe(false);

      const ipadTouch = {
        matchMedia: (q: string) => ({ matches: q.includes('pointer: coarse') }),
      };
      expect(shouldOpenInkBreakoutInPlace(ipadTouch)).toBe(true);

      const pwaStandalone = {
        matchMedia: (q: string) => ({ matches: q.includes('display-mode: standalone') }),
      };
      expect(shouldOpenInkBreakoutInPlace(pwaStandalone)).toBe(true);

      const iosStandalone = {
        matchMedia: () => ({ matches: false }),
        navigator: { standalone: true },
      };
      expect(shouldOpenInkBreakoutInPlace(iosStandalone)).toBe(true);
    });

    it('opens dedicated popup on desktop, _blank on Shift/middle-click, and navigates in-place on iPad/standalone', () => {
      const focus = vi.fn();
      const open = vi.fn().mockReturnValue({ focus });

      // Desktop (pointer: fine) -> dedicated pa-ink-breakout-<vaultId> popup
      const desktopWin = {
        location: { origin: 'http://127.0.0.1:8787', pathname: '/', hash: '#/notes/v-1/Daily.ink.md' },
        open,
        matchMedia: () => ({ matches: false }),
      };
      expect(
        openInkBreakoutWindow({
          vaultId: 'v-1',
          notePath: 'Daily.ink.md',
          hostId: null,
          win: desktopWin,
        }),
      ).toBe('popup');
      expect(open).toHaveBeenCalledWith(
        'http://127.0.0.1:8787/#/breakout/ink/v-1/Daily.ink.md',
        'pa-ink-breakout-v-1',
        BREAKOUT_WINDOW_FEATURES,
      );
      expect(focus).toHaveBeenCalledTimes(1);

      // Desktop Shift/middle-click -> _blank tab
      open.mockClear();
      expect(
        openInkBreakoutWindow({
          vaultId: 'v-1',
          notePath: 'Daily.ink.md',
          hostId: 'beta',
          newTab: true,
          win: desktopWin,
        }),
      ).toBe('new-tab');
      expect(open).toHaveBeenCalledWith(
        'http://127.0.0.1:8787/#/h/beta/breakout/ink/v-1/Daily.ink.md',
        '_blank',
      );

      // iPad (pointer: coarse) -> navigates in-place via callback without window.open
      open.mockClear();
      const onNavigateInPlace = vi.fn();
      const ipadWin = {
        location: { origin: 'https://hub.example.com', pathname: '/', hash: '#/notes/v-1/Daily.ink.md' },
        open,
        matchMedia: (q: string) => ({ matches: q.includes('pointer: coarse') }),
      };
      expect(
        openInkBreakoutWindow({
          vaultId: 'v-1',
          notePath: 'Daily.ink.md',
          hostId: 'alpha',
          onNavigateInPlace,
          win: ipadWin,
        }),
      ).toBe('in-place');
      expect(onNavigateInPlace).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();

      // PWA standalone without callback -> updates window.location.hash directly
      const pwaWin = {
        location: { origin: 'https://hub.example.com', pathname: '/', hash: '#/notes/v-1/Daily.ink.md' },
        open,
        matchMedia: (q: string) => ({ matches: q.includes('display-mode: standalone') }),
      };
      expect(
        openInkBreakoutWindow({
          vaultId: 'v-1',
          notePath: 'Daily.ink.md',
          hostId: 'alpha',
          page: 4,
          win: pwaWin,
        }),
      ).toBe('in-place');
      expect(pwaWin.location.hash).toBe('#/h/alpha/breakout/ink/v-1/Daily.ink.md?page=4');
      expect(open).not.toHaveBeenCalled();
    });
  });
});
