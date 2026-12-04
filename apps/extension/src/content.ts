import {
  buildRegionSelector,
  describeRegionElement,
  DomWatchObserver,
  resolveRegionElement,
} from './dom-diff.js';
import type { ExtensionMessage } from './messages.js';

/**
 * PA-214 / PA-215 / PA-217 (Page Watch): content script injected on user
 * gesture via `chrome.scripting.executeScript({ target: { tabId, allFrames: true } })`.
 *
 * Runs in both the top document and same-origin / `all_frames` iframes.
 * Snapshots visible block text with stable frame-scoped keys, redacts
 * passwords / `autocomplete=cc-*` / actively-typed fields before sending, and
 * emits incremental `PAGE_DELTA` messages to the background service worker.
 * Also provides the interactive click-to-pick Region Picker (top frame) so a
 * user can scope watching to a single DOM subtree.
 * Never logs page text (PA-213 invariant).
 */

declare global {
  interface Window {
    __pocketAgentPageWatchObserver?: DomWatchObserver;
    __pocketAgentPageWatchListenerRegistered?: boolean;
    __pocketAgentCancelRegionPicker?: () => void;
  }
}

function isTopFrame(): boolean {
  try {
    return window === window.top;
  } catch {
    return false;
  }
}

function computeFrameKeyPrefix(): string {
  if (isTopFrame()) return '';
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
      chrome.runtime
        .sendMessage<{ ok?: boolean; dropped?: boolean }>(msg)
        .then((res) => {
          if (res?.dropped && !isTopFrame()) {
            observer.setSuppressed(true);
          }
        })
        .catch(() => {
          // Extension reloaded or service worker unavailable; stop observing cleanly.
          observer.stop();
        });
    },
  });

  window.__pocketAgentPageWatchObserver = observer;
  observer.start();
}

function cancelRegionPicker(notifyBackground = false): void {
  window.__pocketAgentCancelRegionPicker?.();
  window.__pocketAgentCancelRegionPicker = undefined;
  if (notifyBackground) {
    const msg: ExtensionMessage = { type: 'CONTENT_REGION_CANCELLED' };
    chrome.runtime.sendMessage(msg).catch(() => {});
  }
}

/**
 * PA-217: Visible, non-stealthy click-to-pick region selector overlay.
 * Hovering highlights the element under the cursor; clicking limits the watch
 * to that subtree and re-baselines; Escape cancels cleanly.
 */
function startRegionPicker(): void {
  if (!isTopFrame()) return;
  cancelRegionPicker(false);

  const highlight = document.createElement('div');
  highlight.setAttribute('data-pa-region-picker', 'true');
  highlight.style.cssText = [
    'position: fixed',
    'pointer-events: none',
    'z-index: 2147483646',
    'border: 2px solid #2563eb',
    'background: rgba(37, 99, 235, 0.12)',
    'border-radius: 4px',
    'display: none',
    'box-sizing: border-box',
  ].join(';');

  const banner = document.createElement('div');
  banner.setAttribute('data-pa-region-picker', 'true');
  banner.textContent = 'PocketAgent Page Watch: Click an element to watch only that region (Esc to cancel)';
  banner.style.cssText = [
    'position: fixed',
    'top: 8px',
    'left: 50%',
    'transform: translateX(-50%)',
    'z-index: 2147483647',
    'background: #1e293b',
    'color: #ffffff',
    'font: 600 12px/1.4 -apple-system, BlinkMacSystemFont, sans-serif',
    'padding: 6px 12px',
    'border-radius: 999px',
    'box-shadow: 0 4px 12px rgba(0,0,0,0.25)',
    'pointer-events: none',
  ].join(';');

  const root = document.body ?? document.documentElement;
  if (!root) return;
  root.appendChild(highlight);
  root.appendChild(banner);

  const isPickerNode = (node: EventTarget | null): boolean => {
    if (!(node instanceof Element)) return false;
    return Boolean(node.closest('[data-pa-region-picker="true"]'));
  };

  const resolveCandidate = (target: EventTarget | null): Element | null => {
    if (!(target instanceof Element)) return null;
    if (isPickerNode(target)) return null;
    if (target === document.documentElement || target === document.body) return null;
    return target;
  };

  const onMouseMove = (ev: MouseEvent): void => {
    const el = resolveCandidate(ev.target);
    if (!el) {
      highlight.style.display = 'none';
      return;
    }
    const rect = el.getBoundingClientRect();
    highlight.style.display = 'block';
    highlight.style.top = `${rect.top}px`;
    highlight.style.left = `${rect.left}px`;
    highlight.style.width = `${rect.width}px`;
    highlight.style.height = `${rect.height}px`;
  };

  const cleanup = (): void => {
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    highlight.remove();
    banner.remove();
    if (window.__pocketAgentCancelRegionPicker === cleanup) {
      window.__pocketAgentCancelRegionPicker = undefined;
    }
  };

  const onClick = (ev: MouseEvent): void => {
    const el = resolveCandidate(ev.target);
    if (!el) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    cleanup();

    const regionLabel = describeRegionElement(el);
    const regionSelector = buildRegionSelector(el, document) ?? undefined;
    if (!window.__pocketAgentPageWatchObserver) {
      startWatching();
    }
    const msg: ExtensionMessage = {
      type: 'CONTENT_REGION_SELECTED',
      regionLabel,
      ...(regionSelector ? { regionSelector } : {}),
    };
    chrome.runtime.sendMessage(msg).catch(() => {});
    window.__pocketAgentPageWatchObserver?.setRootElement(el, regionLabel);
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
      const msg: ExtensionMessage = { type: 'CONTENT_REGION_CANCELLED' };
      chrome.runtime.sendMessage(msg).catch(() => {});
    }
  };

  document.addEventListener('mousemove', onMouseMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.__pocketAgentCancelRegionPicker = cleanup;
}

function stopWatching(): void {
  cancelRegionPicker(false);
  window.__pocketAgentPageWatchObserver?.stop();
  window.__pocketAgentPageWatchObserver = undefined;
}

if (!window.__pocketAgentPageWatchListenerRegistered) {
  window.__pocketAgentPageWatchListenerRegistered = true;
  chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as ExtensionMessage | undefined;
    if (msg?.type === 'CONTENT_STOP_WATCH') {
      stopWatching();
    } else if (msg?.type === 'CONTENT_REBASELINE') {
      window.__pocketAgentPageWatchObserver?.rebaseline();
    } else if (msg?.type === 'CONTENT_START_REGION_PICKER') {
      startRegionPicker();
    } else if (msg?.type === 'CONTENT_SET_REGION_STATE') {
      if (!isTopFrame()) {
        window.__pocketAgentPageWatchObserver?.setSuppressed(msg.active);
      }
    } else if (msg?.type === 'CONTENT_APPLY_REGION') {
      if (!isTopFrame()) {
        window.__pocketAgentPageWatchObserver?.setSuppressed(true);
        return;
      }
      const el = resolveRegionElement(document, msg.selector);
      if (!el) {
        sendResponse({ ok: true, applied: false });
        return false;
      }
      const resolvedLabel = msg.regionLabel?.trim() || describeRegionElement(el);
      if (!window.__pocketAgentPageWatchObserver) {
        startWatching();
      }
      window.__pocketAgentPageWatchObserver?.setRootElement(el, resolvedLabel);
      sendResponse({ ok: true, applied: true, regionLabel: resolvedLabel });
      return false;
    } else if (msg?.type === 'CONTENT_CLEAR_REGION') {
      cancelRegionPicker(false);
      if (isTopFrame()) {
        window.__pocketAgentPageWatchObserver?.setRootElement(null, null);
      } else {
        const obs = window.__pocketAgentPageWatchObserver;
        if (obs) {
          if (obs.isSuppressed()) {
            obs.setSuppressed(false);
          } else {
            obs.rebaseline();
          }
        }
      }
    }
  });
}

startWatching();
