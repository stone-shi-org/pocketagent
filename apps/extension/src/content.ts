import { DomWatchObserver } from './dom-diff.js';
import type { ExtensionMessage } from './messages.js';

/**
 * PA-214 / PA-215 (Page Watch): content script injected on user gesture via
 * `chrome.scripting.executeScript({ target: { tabId, allFrames: true } })`.
 *
 * Runs in both the top document and same-origin / `all_frames` iframes.
 * Snapshots visible block text with stable frame-scoped keys, redacts
 * passwords / `autocomplete=cc-*` / actively-typed fields before sending, and
 * emits incremental `PAGE_DELTA` messages to the background service worker.
 * Never logs page text (PA-213 invariant).
 */

declare global {
  interface Window {
    __pocketAgentPageWatchObserver?: DomWatchObserver;
    __pocketAgentPageWatchListenerRegistered?: boolean;
  }
}

function computeFrameKeyPrefix(): string {
  try {
    if (window === window.top) return '';
  } catch {
    // Cross-origin frame — definitely a subframe.
  }
  const host = (window.location?.host ?? 'frame').replace(/[^a-z0-9.-]/gi, '').slice(0, 32) || 'frame';
  const name = (window.name ?? '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
  return name ? `frame:${host}:${name}:` : `frame:${host}:`;
}

function startWatching(): void {
  if (window.__pocketAgentPageWatchObserver) {
    window.__pocketAgentPageWatchObserver.stop();
  }

  const observer = new DomWatchObserver(document, {
    debounceMs: 400,
    suppressVolatileClockUpdates: true,
    frameKeyPrefix: computeFrameKeyPrefix(),
    emitBaselineFlag: true,
    onDelta: (delta) => {
      const msg: ExtensionMessage = { type: 'PAGE_DELTA', delta };
      chrome.runtime.sendMessage(msg).catch(() => {
        // Extension reloaded or service worker unavailable; stop observing cleanly.
        observer.stop();
      });
    },
  });

  window.__pocketAgentPageWatchObserver = observer;
  observer.start();
}

function stopWatching(): void {
  window.__pocketAgentPageWatchObserver?.stop();
  window.__pocketAgentPageWatchObserver = undefined;
}

if (!window.__pocketAgentPageWatchListenerRegistered) {
  window.__pocketAgentPageWatchListenerRegistered = true;
  chrome.runtime.onMessage.addListener((raw) => {
    const msg = raw as ExtensionMessage | undefined;
    if (msg?.type === 'CONTENT_STOP_WATCH') {
      stopWatching();
    } else if (msg?.type === 'CONTENT_REBASELINE') {
      window.__pocketAgentPageWatchObserver?.rebaseline();
    }
  });
}

startWatching();
