/* global __PA_BRIDGE_CONFIG__ */
(function installPocketAgentNativeBridge(config) {
  'use strict';

  if (!config || typeof config !== 'object') return;
  if (typeof window === 'undefined') return;
  // Never expose the bridge inside subframes (defense in depth alongside Swift `isMainFrame`).
  if (window !== window.top) return;
  // Never expose the bridge on off-origin documents (e.g. third-party SSO redirects).
  try {
    if (window.location.origin !== config.allowedOrigin) return;
  } catch {
    return;
  }

  function post(payload) {
    try {
      const webkit = window.webkit;
      const handler = webkit && webkit.messageHandlers && webkit.messageHandlers.pocketAgentNative;
      if (!handler || typeof handler.postMessage !== 'function') return;
      handler.postMessage(JSON.stringify(payload));
    } catch {
      // Ignore bridge delivery failures during teardown or cross-origin transitions.
    }
  }

  const rawCaps = config.capabilities && typeof config.capabilities === 'object' ? config.capabilities : {};
  const capabilities = Object.freeze({
    localNotify: Boolean(rawCaps.localNotify),
    apns: Boolean(rawCaps.apns),
    multiWindow: Boolean(rawCaps.multiWindow),
    audioSession: Boolean(rawCaps.audioSession),
    pencilKit: Boolean(rawCaps.pencilKit),
  });

  const bridge = Object.freeze({
    platform: config.platform === 'ipados' ? 'ipados' : 'ios',
    appVersion: typeof config.appVersion === 'string' ? config.appVersion : '0.1.0',
    capabilities,
    setAudioActive: function setAudioActive(active) {
      post({ type: 'setAudioActive', active: Boolean(active) });
    },
    notify: function notify(input) {
      if (!input || typeof input !== 'object') return;
      const payload = {
        type: 'notify',
        title: typeof input.title === 'string' ? input.title : '',
        body: typeof input.body === 'string' ? input.body : '',
        url: typeof input.url === 'string' ? input.url : '',
      };
      if (typeof input.tag === 'string' && input.tag.length > 0) {
        payload.tag = input.tag;
      }
      if (typeof input.kind === 'string' && input.kind.length > 0) {
        payload.kind = input.kind;
      }
      post(payload);
    },
    openWindow: function openWindow(hashOrUrl) {
      if (typeof hashOrUrl !== 'string' || hashOrUrl.length === 0) return;
      post({ type: 'openWindow', hashOrUrl });
    },
    setTerminalFocused: function setTerminalFocused(focused) {
      post({ type: 'setTerminalFocused', focused: Boolean(focused) });
    },
    openServerSwitcher: function openServerSwitcher() {
      post({ type: 'openServerSwitcher' });
    },
    setAuthenticated: function setAuthenticated(authenticated) {
      post({ type: 'setAuthenticated', authenticated: Boolean(authenticated) });
    },
  });

  try {
    Object.defineProperty(window, '__pocketAgentNative', {
      value: bridge,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch {
    window.__pocketAgentNative = bridge;
  }
})(typeof __PA_BRIDGE_CONFIG__ === 'object' ? __PA_BRIDGE_CONFIG__ : null);
