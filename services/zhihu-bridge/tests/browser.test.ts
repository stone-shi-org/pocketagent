import { EventEmitter } from 'node:events';
import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { PlaywrightManagedBrowser } from '../src/browser.js';

interface RecordedCdpCall {
  method: string;
  params: Record<string, unknown>;
}

function createFakeBrowserHarness() {
  const cdpEvents = new EventEmitter();
  const cdpCalls: RecordedCdpCall[] = [];
  const cdp = {
    on: (event: string, listener: (...args: unknown[]) => void) => {
      cdpEvents.on(event, listener);
    },
    send: async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.captureScreenshot') {
        return { data: 'dGVzdA==' };
      }
      return {};
    },
  } as unknown as CDPSession;

  const contextEvents = new EventEmitter();
  const context = {
    once: (event: string, listener: (...args: unknown[]) => void) => {
      contextEvents.once(event, listener);
    },
    newCDPSession: async () => cdp,
    newPage: async () => page,
    close: async () => {
      contextEvents.emit('close');
    },
  } as unknown as BrowserContext;

  let currentUrl = 'https://www.zhihu.com/signin';
  const page = {
    url: () => currentUrl,
    goto: async (url: string) => {
      currentUrl = url;
    },
    reload: async () => undefined,
    goBack: async () => undefined,
  } as unknown as Page;

  const browser = new PlaywrightManagedBrowser(context, page);
  return { browser, cdpCalls, cdpEvents };
}

describe('PlaywrightManagedBrowser desktop viewport, mouse/touch drag dispatch, and scaled coords', () => {
  it('uses a desktop 1280x800 viewport and dispatches desktop mouse events by default', async () => {
    const { browser, cdpCalls } = createFakeBrowserHarness();

    expect(browser.viewportWidth).toBe(1280);
    expect(browser.viewportHeight).toBe(800);

    await browser.pointerDown(250, 420);
    await browser.pointerMove(510, 422);
    await browser.pointerUp(510, 422);
    await browser.tap(640, 300);

    expect(cdpCalls.some((c) => c.method === 'Emulation.setTouchEmulationEnabled')).toBe(false);

    const mouseCalls = cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent');
    expect(mouseCalls).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 250, y: 420, button: 'none', buttons: 0, clickCount: 0 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 250, y: 420, button: 'left', buttons: 1, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 510, y: 422, button: 'left', buttons: 1, clickCount: 0 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 510, y: 422, button: 'left', buttons: 0, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 640, y: 300, button: 'none', buttons: 0, clickCount: 0 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 640, y: 300, button: 'left', buttons: 1, clickCount: 1 },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 640, y: 300, button: 'left', buttons: 0, clickCount: 1 },
      },
    ]);
  });

  it('dispatches touchStart/touchMove/touchEnd and monotonic touch IDs when touch kind is selected', async () => {
    const { browser, cdpCalls } = createFakeBrowserHarness();

    await browser.pointerDown(300, 220, 'touch');
    await browser.pointerMove(420, 222, 'touch');
    await browser.pointerUp(540, 222, 'touch');

    await browser.pointerDown(310, 230, 'touch');
    await browser.pointerCancel(310, 230, 'touch');
    // Orphan move/up after cancel are ignored.
    await browser.pointerMove(390, 230, 'touch');
    await browser.pointerUp(390, 230, 'touch');

    // Overlapping pointerDown cancels the previous held touch before starting a new one.
    await browser.pointerDown(320, 240, 'touch');
    await browser.pointerDown(330, 245, 'touch');

    const touchCalls = cdpCalls
      .filter((c) => c.method === 'Input.dispatchTouchEvent')
      .map((c) => ({
        type: c.params.type,
        points: (c.params.touchPoints as Array<{ x: number; y: number; id: number }>).map((p) => [
          p.id,
          p.x,
          p.y,
        ]),
      }));

    expect(touchCalls).toEqual([
      { type: 'touchStart', points: [[1, 300, 220]] },
      { type: 'touchMove', points: [[1, 420, 222]] },
      { type: 'touchMove', points: [[1, 540, 222]] },
      { type: 'touchEnd', points: [] },
      { type: 'touchStart', points: [[2, 310, 230]] },
      { type: 'touchCancel', points: [] },
      { type: 'touchStart', points: [[3, 320, 240]] },
      { type: 'touchCancel', points: [] },
      { type: 'touchStart', points: [[4, 330, 245]] },
    ]);
  });

  it('clamps screen coordinates before dividing by pageScaleFactor so zoomed-out pages stay reachable', async () => {
    const { browser, cdpCalls, cdpEvents } = createFakeBrowserHarness();

    const stop = await browser.startScreencast(() => undefined);
    try {
      cdpEvents.emit('Page.screencastFrame', {
        sessionId: 1,
        data: 'dGVzdA==',
        metadata: {
          deviceWidth: 1280,
          deviceHeight: 800,
          pageScaleFactor: 0.5,
        },
      });

      // Screen x=900 on a 0.5-scaled 2560px page must map to layout x=1800 (not clamp at 1280).
      // Screen x=1500 (past 1280 edge) clamps to 1280 before scaling -> layout x=2560.
      await browser.pointerDown(900, 400, 'mouse');
      await browser.pointerMove(1500, 900, 'mouse');
      await browser.pointerUp(1500, 900, 'mouse');

      const mouseCalls = cdpCalls
        .filter((c) => c.method === 'Input.dispatchMouseEvent')
        .map((c) => [c.params.type, c.params.x, c.params.y]);

      expect(mouseCalls).toEqual([
        ['mouseMoved', 1800, 800],
        ['mousePressed', 1800, 800],
        ['mouseMoved', 2560, 1600],
        ['mouseReleased', 2560, 1600],
      ]);
    } finally {
      await stop();
    }
  });
});
