import { DomWatchObserver } from './dom-diff.js';
import type { ExtensionMessage } from './messages.js';

/**
 * PA-214 (Page Watch Phase 0): content script injected on user gesture via
 * `chrome.scripting.executeScript`.
 *
 * Observes visible block text with a debounced MutationObserver and posts
 * structured `PAGE_DELTA` messages to the background service worker.
 * Never logs page text (PA-213 invariant).
 */

declare global {
  interface Window {
    __pocketAgentPageWatchObserver?: DomWatchObserver;
  }
}

function startWatching(): void {
  if (window.__pocketAgentPageWatchObserver) {
    window.__pocketAgentPageWatchObserver.stop();
  }

  const observer = new DomWatchObserver(document, {
    debounceMs: 400,
    suppressVolatileClockUpdates: true,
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

chrome.runtime.onMessage.addListener((raw) => {
  const msg = raw as ExtensionMessage | undefined;
  if (msg?.type === 'CONTENT_STOP_WATCH') {
    stopWatching();
  }
});

startWatching();
