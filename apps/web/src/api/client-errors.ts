import type {
  ClientErrorBatchRequest,
  ClientErrorDevice,
  ClientErrorKind,
} from '@pocketagent/protocol';
import { APP_VERSION, BUILD_TIME } from '../version.js';

const PENDING_STORAGE_KEY = 'pocketagent.pendingClientErrors.v1';
const CHUNK_RELOAD_STORAGE_KEY = 'pocketagent.chunkReloadAt.v1';
const MAX_PENDING_EVENTS = 20;
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;
const DEDUP_WINDOW_MS = 5_000;
const MAX_REPORTS_PER_SESSION = 30;

export interface ReportClientErrorOptions {
  readonly kind: ClientErrorKind;
  readonly message: string;
  readonly name?: string | null;
  readonly stack?: string | null;
  readonly componentStack?: string | null;
  readonly boundary?: string | null;
  readonly source?: string | null;
  readonly extra?: Record<string, string | number | boolean | null>;
}

type ClientErrorEvent = ClientErrorBatchRequest['events'][number];

let handlersInstalled = false;
let sessionReportCount = 0;
const recentFingerprints = new Map<string, number>();

export function isChunkLoadError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === 'string'
        ? err
        : '';
  if (!msg) return false;
  return (
    /ChunkLoadError/i.test(msg) ||
    /Failed to fetch dynamically imported module/i.test(msg) ||
    /Importing a module script failed/i.test(msg) ||
    /error loading dynamically imported module/i.test(msg) ||
    /Unable to preload CSS/i.test(msg) ||
    /Loading chunk [\w-]+ failed/i.test(msg)
  );
}

/**
 * Attempts a single automatic reload when a stale hashed JS/CSS chunk fails to
 * load (e.g. after a server/Hub rebuild while an old tab was left open).
 * Returns true if a reload was initiated.
 */
export function tryAutoReloadForChunkError(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const now = Date.now();
    const raw = window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    const prev = raw ? Number(raw) : 0;
    if (Number.isFinite(prev) && now - prev < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

function detectDevice(): ClientErrorDevice {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return 'mobile';
  if (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches &&
    window.innerWidth <= 900
  ) {
    return 'mobile';
  }
  return 'desktop';
}

function currentRoute(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = `${window.location.pathname}${window.location.hash}`;
  return raw.slice(0, 500) || '/';
}

function currentViewport(): string | null {
  if (typeof window === 'undefined') return null;
  const dpr = Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
  return `${window.innerWidth}x${window.innerHeight}@${dpr}`.slice(0, 64);
}

function appVersionStamp(): string {
  return `${APP_VERSION} (${BUILD_TIME})`.slice(0, 120);
}

function clamp(text: string | null | undefined, max: number): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

function readPendingQueue(): ClientErrorEvent[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PENDING_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ClientErrorEvent[]) : [];
  } catch {
    return [];
  }
}

function writePendingQueue(events: ClientErrorEvent[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (events.length === 0) {
      window.localStorage.removeItem(PENDING_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      PENDING_STORAGE_KEY,
      JSON.stringify(events.slice(-MAX_PENDING_EVENTS)),
    );
  } catch {
    // Storage full or disabled (e.g. private browsing) — ignore silently.
  }
}

function enqueuePending(event: ClientErrorEvent): void {
  const queue = readPendingQueue();
  queue.push(event);
  writePendingQueue(queue);
}

async function postBatch(events: ClientErrorEvent[]): Promise<'sent' | 'retry' | 'drop'> {
  if (typeof fetch !== 'function' || events.length === 0) return 'retry';
  try {
    const response = await fetch('/api/client-errors', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
    });
    if (response.ok) return 'sent';
    // 400/403 payloads won't succeed on retry; 401/408/429/5xx may recover after login/restart.
    if (response.status === 400 || response.status === 403) return 'drop';
    return 'retry';
  } catch {
    return 'retry';
  }
}

function normalizeError(err: unknown): {
  message: string;
  name: string | null;
  stack: string | null;
} {
  if (err instanceof Error) {
    return {
      message: clamp(err.message || err.name || 'Error', 2000) ?? 'Error',
      name: clamp(err.name, 200),
      stack: clamp(err.stack, 16_000),
    };
  }
  if (typeof err === 'string') {
    return {
      message: clamp(err, 2000) ?? 'Unknown error',
      name: null,
      stack: null,
    };
  }
  try {
    return {
      message: clamp(JSON.stringify(err), 2000) ?? 'Unknown error',
      name: null,
      stack: null,
    };
  } catch {
    return {
      message: clamp(String(err), 2000) ?? 'Unknown error',
      name: null,
      stack: null,
    };
  }
}

function isIgnorableNoise(message: string): boolean {
  // Benign layout-observer warning emitted by browsers around xterm/CodeMirror resizes.
  return /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/i.test(
    message,
  );
}

export function reportClientError(options: ReportClientErrorOptions): void {
  try {
    const message = clamp(options.message, 2000);
    if (!message || isIgnorableNoise(message)) return;

    const now = Date.now();
    const fingerprint = `${options.kind}|${options.boundary ?? ''}|${message}`;
    const last = recentFingerprints.get(fingerprint);
    if (last !== undefined && now - last < DEDUP_WINDOW_MS) return;
    if (sessionReportCount >= MAX_REPORTS_PER_SESSION) return;

    recentFingerprints.set(fingerprint, now);
    if (recentFingerprints.size > 50) {
      for (const [k, t] of recentFingerprints) {
        if (now - t >= DEDUP_WINDOW_MS) recentFingerprints.delete(k);
      }
    }
    sessionReportCount += 1;

    const event: ClientErrorEvent = {
      ts: now,
      kind: options.kind,
      message,
      name: clamp(options.name, 200),
      stack: clamp(options.stack, 16_000),
      componentStack: clamp(options.componentStack, 16_000),
      boundary: clamp(options.boundary, 160),
      route: currentRoute(),
      appVersion: appVersionStamp(),
      userAgent:
        typeof navigator !== 'undefined' ? clamp(navigator.userAgent, 500) : null,
      device: detectDevice(),
      viewport: currentViewport(),
      source: clamp(options.source, 500),
      extra: {
        ...(typeof document !== 'undefined' ? { visibility: document.visibilityState } : {}),
        ...(typeof navigator !== 'undefined' ? { online: navigator.onLine } : {}),
        ...options.extra,
      },
    };

    void postBatch([event]).then((status) => {
      if (status === 'retry') enqueuePending(event);
    });
  } catch {
    // Reporting must never throw.
  }
}

export async function flushPendingClientErrors(): Promise<void> {
  try {
    const pending = readPendingQueue();
    if (pending.length === 0) return;
    const result = await postBatch(pending.slice(0, 25));
    if (result === 'sent' || result === 'drop') {
      const remaining = pending.slice(25);
      writePendingQueue(remaining);
    }
  } catch {
    // Ignore flush failures.
  }
}

export function installGlobalErrorHandlers(): void {
  if (typeof window === 'undefined' || handlersInstalled) return;
  handlersInstalled = true;

  window.addEventListener('error', (event: ErrorEvent) => {
    const normalized = event.error
      ? normalizeError(event.error)
      : {
          message: clamp(event.message || 'Uncaught window error', 2000) ?? 'Uncaught window error',
          name: null,
          stack: null,
        };
    const source =
      event.filename
        ? `${event.filename}:${event.lineno ?? 0}:${event.colno ?? 0}`
        : null;
    const chunkErr = isChunkLoadError(event.error ?? normalized.message);
    reportClientError({
      kind: chunkErr ? 'chunk_load_error' : 'window_error',
      message: normalized.message,
      name: normalized.name,
      stack: normalized.stack,
      source,
    });
  });

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const normalized = normalizeError(event.reason);
    const chunkErr = isChunkLoadError(event.reason ?? normalized.message);
    reportClientError({
      kind: chunkErr ? 'chunk_load_error' : 'unhandled_rejection',
      message: normalized.message,
      name: normalized.name,
      stack: normalized.stack,
    });
  });

  window.addEventListener('vite:preloadError', (event: Event) => {
    const payload = (event as CustomEvent<{ payload?: unknown }>).detail?.payload ?? (event as unknown as { payload?: unknown }).payload;
    const normalized = normalizeError(payload ?? 'Vite preload error');
    reportClientError({
      kind: 'chunk_load_error',
      message: normalized.message,
      name: normalized.name,
      stack: normalized.stack,
      boundary: 'vite:preloadError',
    });
    if (tryAutoReloadForChunkError()) {
      event.preventDefault();
    }
  });

  window.addEventListener('online', () => {
    void flushPendingClientErrors();
  });
}
