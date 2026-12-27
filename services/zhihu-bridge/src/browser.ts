import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import type { BridgeLogger } from './config.js';

export interface ScreencastFrame {
  data: string; // base64 JPEG
  width: number;
  height: number;
  timestamp: number;
}

export type PointerInputKind = 'touch' | 'mouse';

export interface InteractiveBrowserSession {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  getPage(): Page;
  getCurrentUrl(): string;
  navigate(url: string): Promise<string>;
  reload(): Promise<void>;
  goBack(): Promise<void>;
  tap(x: number, y: number): Promise<void>;
  pointerDown?(x: number, y: number, kind?: PointerInputKind): Promise<void>;
  pointerMove?(x: number, y: number, kind?: PointerInputKind): Promise<void>;
  pointerUp?(x: number, y: number, kind?: PointerInputKind): Promise<void>;
  pointerCancel?(x: number, y: number, kind?: PointerInputKind): Promise<void>;
  scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  startScreencast(onFrame: (frame: ScreencastFrame) => void): Promise<() => Promise<void>>;
  captureScreenshot(): Promise<ScreencastFrame>;
  isFocusedEditable?(): Promise<boolean>;
}

export interface ManagedBrowserInstance extends InteractiveBrowserSession {
  /**
   * Opens an isolated auxiliary tab in the same persistent BrowserContext so
   * background sync/discovery never shares or navigates away from the `/auth`
   * interactive screencast tab, while sharing authenticated cookies.
   */
  openSyncPage(): Promise<Page>;
  /** Shuts down Chromium cleanly via CDP `Browser.close` so cookies flush to disk. */
  closeGracefully(): Promise<void>;
  isClosed(): boolean;
}

export type BrowserLauncher = (profileDir: string) => Promise<ManagedBrowserInstance>;

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const FRAME_MIN_INTERVAL_MS = 50;
const CLOSE_GRACE_MS = 5000;
const CHROME_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';

const ALLOWED_SPECIAL_KEYS: Record<string, { key: string; code: string; keyCode: number }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
};

/**
 * Only allow interactive `/auth` navigation to Zhihu domains so the login UI
 * cannot be abused as an open SSRF browser proxy.
 */
export function isAllowedZhihuInteractiveUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'zhihu.com' || host.endsWith('.zhihu.com');
}

function buildChromiumLaunchArgs(sandbox: boolean): string[] {
  return [
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--disable-dev-shm-usage',
    ...(sandbox ? [] : ['--no-sandbox']),
  ];
}

export class PlaywrightManagedBrowser implements ManagedBrowserInstance {
  readonly viewportWidth = DEFAULT_VIEWPORT.width;
  readonly viewportHeight = DEFAULT_VIEWPORT.height;
  private closed = false;
  private cdp: CDPSession | null = null;
  private screencastListeners = new Set<(frame: ScreencastFrame) => void>();
  private screencastActive = false;
  private lastFrameAt = 0;
  private lastPageScaleFactor = 1;
  private lastDeviceWidth = DEFAULT_VIEWPORT.width;
  private lastDeviceHeight = DEFAULT_VIEWPORT.height;
  private nextTouchId = 1;
  private activeTouchId: number | null = null;
  private lastTouchCoords: { x: number; y: number } | null = null;
  private pendingFrame: ScreencastFrame | null = null;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
  ) {
    context.once('close', () => {
      this.closed = true;
      this.screencastActive = false;
      this.clearPendingFrame();
      this.screencastListeners.clear();
    });
  }

  private clearPendingFrame(): void {
    this.pendingFrame = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private emitScreencastFrame(frame: ScreencastFrame): void {
    this.lastFrameAt = Date.now();
    for (const listener of this.screencastListeners) {
      try {
        listener(frame);
      } catch {
        // listener failure must not break screencast loop
      }
    }
  }

  getPage(): Page {
    return this.page;
  }

  async openSyncPage(): Promise<Page> {
    if (this.closed) {
      throw new Error('Browser session is closed.');
    }
    return this.context.newPage();
  }

  isClosed(): boolean {
    return this.closed;
  }

  private async ensureCdp(): Promise<CDPSession> {
    if (this.closed) {
      throw new Error('Browser session is closed.');
    }
    if (!this.cdp) {
      const cdp = await this.context.newCDPSession(this.page);
      this.cdp = cdp;
      cdp.on('Page.screencastFrame', (evt) => {
        const sessionId = evt.sessionId;
        // Ack immediately so Chromium keeps emitting fresh frames on interaction.
        void this.cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
        const now = Date.now();
        const scale = evt.metadata?.pageScaleFactor;
        if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
          this.lastPageScaleFactor = scale;
        }
        const devW = evt.metadata?.deviceWidth;
        if (typeof devW === 'number' && Number.isFinite(devW) && devW > 0) {
          this.lastDeviceWidth = devW;
        }
        const devH = evt.metadata?.deviceHeight;
        if (typeof devH === 'number' && Number.isFinite(devH) && devH > 0) {
          this.lastDeviceHeight = devH;
        }
        const frame: ScreencastFrame = {
          data: evt.data,
          width: this.lastDeviceWidth,
          height: this.lastDeviceHeight,
          timestamp: now,
        };
        // Latest-wins trailing-edge throttle: never drop the final post-edit frame.
        const elapsed = now - this.lastFrameAt;
        if (elapsed >= FRAME_MIN_INTERVAL_MS && !this.flushTimer) {
          this.pendingFrame = null;
          this.emitScreencastFrame(frame);
          return;
        }
        this.pendingFrame = frame;
        if (!this.flushTimer) {
          const delay = Math.max(10, FRAME_MIN_INTERVAL_MS - elapsed);
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            const latest = this.pendingFrame;
            this.pendingFrame = null;
            if (latest && !this.closed && this.screencastActive) {
              this.emitScreencastFrame(latest);
            }
          }, delay);
          this.flushTimer.unref();
        }
      });
    }
    return this.cdp;
  }

  getCurrentUrl(): string {
    return this.page.url() || 'about:blank';
  }

  async navigate(url: string): Promise<string> {
    if (!isAllowedZhihuInteractiveUrl(url)) {
      throw new Error('Navigation is restricted to https://*.zhihu.com URLs.');
    }
    this.activeTouchId = null;
    this.lastTouchCoords = null;
    this.lastPageScaleFactor = 1;
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return this.page.url();
  }

  async reload(): Promise<void> {
    this.activeTouchId = null;
    this.lastTouchCoords = null;
    this.lastPageScaleFactor = 1;
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
  }

  async goBack(): Promise<void> {
    this.activeTouchId = null;
    this.lastTouchCoords = null;
    this.lastPageScaleFactor = 1;
    await this.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
  }

  private clampCoords(x: number, y: number): { clampedX: number; clampedY: number } {
    const scale = this.lastPageScaleFactor > 0 ? this.lastPageScaleFactor : 1;
    const screenW = this.lastDeviceWidth > 0 ? this.lastDeviceWidth : this.viewportWidth;
    const screenH = this.lastDeviceHeight > 0 ? this.lastDeviceHeight : this.viewportHeight;
    // Clamp in screen DIP space BEFORE dividing by pageScaleFactor so pages
    // zoomed below 1.0 (e.g. desktop layout scaled into 412px) remain reachable
    // across their full width/height rather than clamping at 412.
    const clampedScreenX = Math.max(0, Math.min(screenW, x));
    const clampedScreenY = Math.max(0, Math.min(screenH, y));
    return {
      clampedX: Math.round(clampedScreenX / scale),
      clampedY: Math.round(clampedScreenY / scale),
    };
  }

  private makeTouchPoint(x: number, y: number, id: number): {
    x: number;
    y: number;
    id: number;
    radiusX: number;
    radiusY: number;
    force: number;
  } {
    return { x, y, id, radiusX: 10, radiusY: 10, force: 1 };
  }

  async tap(x: number, y: number): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: clampedX,
      y: clampedY,
      button: 'none',
      buttons: 0,
      clickCount: 0,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async pointerDown(x: number, y: number, kind: PointerInputKind = 'mouse'): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    if (kind === 'touch') {
      if (this.activeTouchId !== null) {
        this.activeTouchId = null;
        this.lastTouchCoords = null;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchCancel',
          touchPoints: [],
        });
      }
      const id = this.nextTouchId++;
      this.activeTouchId = id;
      this.lastTouchCoords = { x: clampedX, y: clampedY };
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [this.makeTouchPoint(clampedX, clampedY, id)],
      });
      return;
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: clampedX,
      y: clampedY,
      button: 'none',
      buttons: 0,
      clickCount: 0,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
  }

  async pointerMove(x: number, y: number, kind: PointerInputKind = 'mouse'): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    if (kind === 'touch') {
      if (this.activeTouchId === null) return;
      this.lastTouchCoords = { x: clampedX, y: clampedY };
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [this.makeTouchPoint(clampedX, clampedY, this.activeTouchId)],
      });
      return;
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 1,
      clickCount: 0,
    });
  }

  async pointerUp(x: number, y: number, kind: PointerInputKind = 'mouse'): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    if (kind === 'touch') {
      if (this.activeTouchId === null) return;
      const id = this.activeTouchId;
      if (
        this.lastTouchCoords &&
        (this.lastTouchCoords.x !== clampedX || this.lastTouchCoords.y !== clampedY)
      ) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [this.makeTouchPoint(clampedX, clampedY, id)],
        });
      }
      this.activeTouchId = null;
      this.lastTouchCoords = null;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      return;
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async pointerCancel(x: number, y: number, kind: PointerInputKind = 'mouse'): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    if (kind === 'touch') {
      if (this.activeTouchId === null) return;
      this.activeTouchId = null;
      this.lastTouchCoords = null;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchCancel',
        touchPoints: [],
      });
      return;
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clampedX,
      y: clampedY,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  async isFocusedEditable(): Promise<boolean> {
    const cdp = await this.ensureCdp();
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          let a = document.activeElement;
          while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
          if (!a || a === document.body || a === document.documentElement) return false;
          if (a.tagName === 'IFRAME' || a.isContentEditable) return true;
          if (a.tagName === 'TEXTAREA') return !a.readOnly && !a.disabled;
          if (a.tagName === 'INPUT') {
            const t = String(a.type || 'text').toLowerCase();
            return !['button','submit','reset','checkbox','radio','file','image','range','color','hidden'].includes(t) && !a.readOnly && !a.disabled;
          }
          return false;
        })()`,
        returnByValue: true,
        silent: true,
      });
      return res.result?.value === true;
    } catch {
      return false;
    }
  }

  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    const cdp = await this.ensureCdp();
    const { clampedX, clampedY } = this.clampCoords(x, y);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: clampedX,
      y: clampedY,
      deltaX: Math.max(-2000, Math.min(2000, Math.round(deltaX))),
      deltaY: Math.max(-2000, Math.min(2000, Math.round(deltaY))),
    });
  }

  async typeText(text: string): Promise<void> {
    if (!text) return;
    const bounded = text.slice(0, 512);
    const cdp = await this.ensureCdp();
    await cdp.send('Input.insertText', { text: bounded });
  }

  async pressKey(key: string): Promise<void> {
    const spec = ALLOWED_SPECIAL_KEYS[key];
    if (!spec) return;
    const cdp = await this.ensureCdp();
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
    });
  }

  async startScreencast(onFrame: (frame: ScreencastFrame) => void): Promise<() => Promise<void>> {
    const cdp = await this.ensureCdp();
    this.screencastListeners.add(onFrame);
    if (!this.screencastActive) {
      this.screencastActive = true;
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 75,
        maxWidth: this.viewportWidth,
        maxHeight: this.viewportHeight,
        everyNthFrame: 1,
      });
    }
    return async () => {
      this.screencastListeners.delete(onFrame);
      if (this.screencastListeners.size === 0 && this.screencastActive && !this.closed) {
        this.screencastActive = false;
        this.clearPendingFrame();
        await this.cdp?.send('Page.stopScreencast').catch(() => undefined);
      }
    };
  }

  async captureScreenshot(): Promise<ScreencastFrame> {
    const cdp = await this.ensureCdp();
    const res = await cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 70,
    });
    return {
      data: res.data,
      width: this.lastDeviceWidth,
      height: this.lastDeviceHeight,
      timestamp: Date.now(),
    };
  }

  async closeGracefully(): Promise<void> {
    if (this.closed) return;
    const closePromise = new Promise<void>((resolve) => {
      this.context.once('close', () => resolve());
    });
    try {
      const cdp = await this.ensureCdp();
      if (this.screencastActive) {
        this.screencastActive = false;
        await cdp.send('Page.stopScreencast').catch(() => undefined);
      }
      // Explicitly invoke CDP Browser.close so Chromium flushes cookies & SQLite
      // session state cleanly to the persistent 0700 profile directory.
      await cdp.send('Browser.close');
    } catch {
      // Fall back to Playwright context.close below.
    }

    const timedOut = await Promise.race([
      closePromise.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), CLOSE_GRACE_MS)),
    ]);

    if (timedOut && !this.closed) {
      await this.context.close().catch(() => undefined);
    }
    this.closed = true;
  }
}

export async function launchPlaywrightBrowser(profileDir: string): Promise<ManagedBrowserInstance> {
  // Ensure profile directory exists with strict 0700 permissions (never chown).
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(profileDir, 0o700);
  } catch {
    // Best-effort chmod if filesystem supports POSIX modes.
  }

  const launchOnce = async (sandbox: boolean): Promise<BrowserContext> =>
    chromium.launchPersistentContext(profileDir, {
      headless: true,
      viewport: DEFAULT_VIEWPORT,
      userAgent: CHROME_USER_AGENT,
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      ignoreDefaultArgs: ['--enable-automation'],
      args: buildChromiumLaunchArgs(sandbox),
    });

  let context: BrowserContext;
  try {
    context = await launchOnce(true);
  } catch {
    // Containers without unprivileged user namespaces require --no-sandbox.
    context = await launchOnce(false);
  }

  const existingPages = context.pages();
  const page = existingPages[0] ?? (await context.newPage());
  return new PlaywrightManagedBrowser(context, page);
}

export interface BrowserManagerOptions {
  dataDir: string;
  idleMs: number;
  logger?: BridgeLogger;
  launcher?: BrowserLauncher;
}

/**
 * On-demand Chromium lifecycle manager.
 *
 * Chromium is only launched while a sync run or an authenticated `/auth` live
 * viewer holds a lease, and is shut down cleanly via CDP `Browser.close` after
 * `idleMs` once all leases are released.
 */
export class BridgeBrowserManager {
  private readonly profileDir: string;
  private readonly launcher: BrowserLauncher;
  private instance: ManagedBrowserInstance | null = null;
  private starting: Promise<ManagedBrowserInstance> | null = null;
  private activeLeases = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(private readonly opts: BrowserManagerOptions) {
    this.profileDir = path.join(opts.dataDir, 'chromium-profile');
    this.launcher = opts.launcher ?? launchPlaywrightBrowser;
  }

  get profilePath(): string {
    return this.profileDir;
  }

  isRunning(): boolean {
    return this.instance !== null && !this.instance.isClosed();
  }

  getActiveLeaseCount(): number {
    return this.activeLeases;
  }

  async acquireLease(): Promise<{ browser: ManagedBrowserInstance; release: () => void }> {
    if (this.shuttingDown) {
      throw new Error('Bridge is shutting down.');
    }
    this.clearIdleTimer();
    this.activeLeases += 1;
    let browser: ManagedBrowserInstance;
    try {
      browser = await this.ensureInstance();
    } catch (err) {
      this.activeLeases = Math.max(0, this.activeLeases - 1);
      this.scheduleIdleShutdownIfUnused();
      throw err;
    }

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.activeLeases = Math.max(0, this.activeLeases - 1);
      this.scheduleIdleShutdownIfUnused();
    };
    return { browser, release };
  }

  private async ensureInstance(): Promise<ManagedBrowserInstance> {
    if (this.instance && !this.instance.isClosed()) {
      return this.instance;
    }
    if (this.starting) {
      return this.starting;
    }
    this.opts.logger?.info('Launching on-demand Chromium');
    this.starting = this.launcher(this.profileDir)
      .then((inst) => {
        this.instance = inst;
        return inst;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdownIfUnused(): void {
    if (this.activeLeases > 0 || !this.isRunning()) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeLeases === 0) {
        void this.closeBrowser();
      }
    }, this.opts.idleMs);
    this.idleTimer.unref();
  }

  async closeBrowser(): Promise<void> {
    this.clearIdleTimer();
    if (this.starting) {
      try {
        await this.starting;
      } catch {
        // ignore startup failure
      }
    }
    const current = this.instance;
    this.instance = null;
    if (current && !current.isClosed()) {
      this.opts.logger?.info('Closing idle Chromium via Browser.close');
      await current.closeGracefully();
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.closeBrowser();
  }
}
