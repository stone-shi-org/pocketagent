/* global __PA_BRIDGE_CONFIG__ */
(function installPocketAgentAndroidBridge(config) {
  'use strict';

  if (!config || typeof config !== 'object') return;
  if (typeof window === 'undefined') return;
  // Never expose the bridge inside subframes (defense in depth alongside Android WebMessageListener isMainFrame).
  if (window !== window.top) return;
  // Never expose the bridge on off-origin documents (e.g. third-party SSO redirects).
  try {
    if (window.location.origin !== config.allowedOrigin) return;
  } catch {
    return;
  }

  let currentPlatform =
    config.platform === 'android-tablet' ? 'android-tablet' : 'android';

  const VALID_POSTURES = new Set([
    'phone',
    'fold-closed',
    'fold-open',
    'fold-tabletop',
    'fold-book',
    'tablet',
  ]);
  let currentPosture =
    typeof config.posture === 'string' && VALID_POSTURES.has(config.posture)
      ? config.posture
      : currentPlatform === 'android-tablet'
        ? 'tablet'
        : 'phone';

  // PA-368 / PA-369: Tag the root element on the allowed main-frame origin at document start
  // with `android-native` (and `android-native-tablet` on unfolded foldable / tablet layouts).
  // Never adds `ios-native` and never affects regular desktop or mobile browsers.
  function applyNativeRootClasses() {
    try {
      if (!isOnAllowedMainFrame()) return false;
      if (typeof document === 'undefined' || !document) return false;
      const root = document.documentElement;
      if (!root || !root.classList || typeof root.classList.add !== 'function') return false;
      root.classList.add('android-native');
      if (currentPlatform === 'android-tablet') {
        root.classList.add('android-native-tablet');
      } else if (typeof root.classList.remove === 'function') {
        root.classList.remove('android-native-tablet');
      }
      if (typeof root.setAttribute === 'function') {
        root.setAttribute('data-android-posture', currentPosture);
      }
      return true;
    } catch {
      return false;
    }
  }

  if (
    !applyNativeRootClasses() &&
    typeof document !== 'undefined' &&
    document &&
    typeof document.addEventListener === 'function'
  ) {
    const onReady = function () {
      applyNativeRootClasses();
      document.removeEventListener('DOMContentLoaded', onReady);
    };
    document.addEventListener('DOMContentLoaded', onReady);
  }

  function post(payload) {
    try {
      const channel = window.__pocketAgentAndroidChannel;
      if (!channel || typeof channel.postMessage !== 'function') return false;
      channel.postMessage(JSON.stringify(payload));
      return true;
    } catch {
      // Ignore delivery failures during teardown or cross-origin transitions.
      return false;
    }
  }

  function isOnAllowedMainFrame() {
    try {
      return window === window.top && window.location.origin === config.allowedOrigin;
    } catch {
      return false;
    }
  }

  const HAPTIC_STYLES = new Set([
    'light',
    'medium',
    'heavy',
    'selection',
    'success',
    'warning',
    'error',
  ]);
  const THEME_SURFACES = new Set(['light', 'dark', 'terminal']);
  const TOAST_KINDS = new Set(['clipboard', 'info', 'success']);
  const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const NAV_ROUTE_KINDS = new Set([
    'home',
    'agents',
    'notes',
    'hub',
    'chat',
    'terminal',
    'notes-breakout',
    'ink-breakout',
    'other',
  ]);
  const DOCK_TABS = new Set(['home', 'agents', 'notes', 'hub']);
  const APPROVAL_AGENT_KINDS = new Set(['coding', 'pocket']);
  const VOICE_MODES = new Set(['gemini-live', 'live-listen', 'dictation', 'ptt']);
  const VOICE_PHASES = new Set([
    'idle',
    'connecting',
    'listening',
    'thinking',
    'speaking',
    'reconnecting',
  ]);
  const VOICE_TURN_EVENTS = new Set([
    'speech-start',
    'turn-complete',
    'pending-approval',
    'clear-captions',
  ]);
  const VOICE_CAPTION_ROLES = new Set(['user', 'assistant']);
  const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

  const NATIVE_INK_RESULT_EVENT = 'pocketagent:native-ink-result';
  const pendingInkRequests = new Map();
  let inkRequestSeq = 0;

  function nextInkRequestId() {
    inkRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'ink_' + Date.now().toString(36) + '_' + inkRequestSeq + '_' + rand;
  }

  function handleNativeInkResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingInkRequests.get(detail.requestId);
    if (!resolver) return;
    pendingInkRequests.delete(detail.requestId);
    if (pendingInkRequests.size === 0 && typeof window.removeEventListener === 'function') {
      window.removeEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
    }
    resolver(detail);
  }

  function truncateSafeUnicode(str, maxCodePoints) {
    if (maxCodePoints <= 0) return '';
    let out = '';
    let count = 0;
    for (let i = 0; i < str.length && count < maxCodePoints; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += str[i] + str[i + 1];
          i += 1;
          count += 1;
        }
      } else if (code < 0xdc00 || code > 0xdfff) {
        out += str[i];
        count += 1;
      }
    }
    return out;
  }

  const rawCaps =
    config.capabilities && typeof config.capabilities === 'object' ? config.capabilities : {};
  let currentMultiWindow = Boolean(rawCaps.multiWindow);
  let currentPencilKit = Boolean(rawCaps.pencilKit);

  const capabilitiesObj = {
    localNotify: Boolean(rawCaps.localNotify),
    apns: Boolean(rawCaps.apns),
    audioSession: Boolean(rawCaps.audioSession),
    liveActivities: Boolean(rawCaps.liveActivities),
    documentScanner: Boolean(rawCaps.documentScanner),
    spotlight: Boolean(rawCaps.spotlight),
    haptics: Boolean(rawCaps.haptics),
    nativeChrome: Boolean(rawCaps.nativeChrome),
    quickLook: Boolean(rawCaps.quickLook),
    commandPalette: Boolean(rawCaps.commandPalette),
    nativeDrop: Boolean(rawCaps.nativeDrop),
    offlineNotes: Boolean(rawCaps.offlineNotes),
    voiceMode: Boolean(rawCaps.voiceMode),
    spokenCues: Boolean(rawCaps.spokenCues),
    attentionInbox: Boolean(rawCaps.attentionInbox),
    liveTextScanner: Boolean(rawCaps.liveTextScanner),
    pipStatusMonitor: Boolean(rawCaps.pipStatusMonitor),
    diffViewer: Boolean(rawCaps.diffViewer),
    terminalControls: Boolean(rawCaps.terminalControls),
  };
  Object.defineProperty(capabilitiesObj, 'multiWindow', {
    get: function () {
      return currentMultiWindow;
    },
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(capabilitiesObj, 'pencilKit', {
    get: function () {
      return currentPencilKit;
    },
    enumerable: true,
    configurable: false,
  });
  const capabilities = Object.freeze(capabilitiesObj);

  const configuredServerId =
    typeof config.serverId === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(config.serverId)
      ? config.serverId
      : null;

  const bridgeObj = {
    appVersion: typeof config.appVersion === 'string' ? config.appVersion : '0.1.0',
    serverId: configuredServerId,
    capabilities,
    setAudioActive: function setAudioActive(active) {
      if (!capabilities.audioSession) return;
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'setAudioActive', active: Boolean(active) });
    },
    notify: function notify(input) {
      if (!capabilities.localNotify || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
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
      if (!capabilities.multiWindow || typeof hashOrUrl !== 'string' || hashOrUrl.length === 0) return;
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'openWindow', hashOrUrl });
    },
    setTerminalFocused: function setTerminalFocused(focused) {
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'setTerminalFocused', focused: Boolean(focused) });
    },
    openServerSwitcher: function openServerSwitcher() {
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'openServerSwitcher' });
    },
    setAuthenticated: function setAuthenticated(authenticated) {
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'setAuthenticated', authenticated: Boolean(authenticated) });
    },
    syncLiveActivity: function syncLiveActivity(input) {
      if (!capabilities.liveActivities || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const activityKind = input.activityKind === 'ci' ? 'ci' : input.activityKind === 'agent' ? 'agent' : null;
      if (!activityKind) return;
      if (typeof input.targetId !== 'string' || !input.targetId.trim()) return;
      if (typeof input.phase !== 'string' || !input.phase.trim()) return;
      const payload = {
        type: 'syncLiveActivity',
        activityKind,
        targetId: input.targetId.trim(),
        displayTitle:
          typeof input.displayTitle === 'string' && input.displayTitle.trim()
            ? input.displayTitle.trim()
            : activityKind === 'ci'
              ? 'CI Build'
              : 'Coding Agent',
        deepLinkHash:
          typeof input.deepLinkHash === 'string' && input.deepLinkHash.trim()
            ? input.deepLinkHash.trim()
            : '#/agents',
        phase: input.phase.trim(),
      };
      if (typeof input.hostId === 'string' && input.hostId.trim()) {
        payload.hostId = input.hostId.trim();
      }
      if (typeof input.pendingApprovals === 'number' && Number.isFinite(input.pendingApprovals)) {
        payload.pendingApprovals = Math.max(0, Math.min(999, Math.trunc(input.pendingApprovals)));
      }
      if (typeof input.progressPct === 'number' && Number.isFinite(input.progressPct)) {
        payload.progressPct = Math.max(0, Math.min(100, Math.round(input.progressPct)));
      }
      if (
        typeof input.startedAtEpochSec === 'number' &&
        Number.isFinite(input.startedAtEpochSec) &&
        input.startedAtEpochSec >= 0
      ) {
        payload.startedAtEpochSec = Math.trunc(input.startedAtEpochSec);
      }
      post(payload);
    },
    endLiveActivity: function endLiveActivity(input) {
      if (!capabilities.liveActivities || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const activityKind = input.activityKind === 'ci' ? 'ci' : input.activityKind === 'agent' ? 'agent' : null;
      if (!activityKind) return;
      if (typeof input.targetId !== 'string' || !input.targetId.trim()) return;
      const payload = {
        type: 'endLiveActivity',
        activityKind,
        targetId: input.targetId.trim(),
      };
      if (typeof input.hostId === 'string' && input.hostId.trim()) {
        payload.hostId = input.hostId.trim();
      }
      if (typeof input.phase === 'string' && input.phase.trim()) {
        payload.phase = input.phase.trim();
      }
      if (typeof input.immediate === 'boolean') {
        payload.immediate = input.immediate;
      }
      post(payload);
    },
    openNativeInkSheet: function openNativeInkSheet(options) {
      if (!capabilities.pencilKit) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      if (!isOnAllowedMainFrame()) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const opts = options && typeof options === 'object' ? options : {};
      const requestId =
        typeof opts.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(opts.requestId)
          ? opts.requestId
          : nextInkRequestId();
      const payload = {
        type: 'openNativeInkSheet',
        requestId,
        includeVectorStrokes: opts.includeVectorStrokes !== false,
      };
      if (typeof opts.title === 'string') {
        const cleanTitle = truncateSafeUnicode(
          opts.title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(),
          160
        ).trim();
        if (cleanTitle.length > 0) {
          payload.title = cleanTitle;
        }
      }
      if (typeof opts.scale === 'number' && Number.isFinite(opts.scale) && opts.scale > 0) {
        payload.scale = opts.scale;
      }
      if (opts.background === 'white' || opts.background === 'transparent') {
        payload.background = opts.background;
      }
      if (
        typeof opts.canvasWidthPt === 'number' &&
        Number.isFinite(opts.canvasWidthPt) &&
        opts.canvasWidthPt >= 1
      ) {
        payload.canvasWidthPt = opts.canvasWidthPt;
      }
      if (
        typeof opts.canvasHeightPt === 'number' &&
        Number.isFinite(opts.canvasHeightPt) &&
        opts.canvasHeightPt >= 1
      ) {
        payload.canvasHeightPt = opts.canvasHeightPt;
      }
      if (opts.drawingPolicy === 'anyInput' || opts.drawingPolicy === 'pencilOnly') {
        payload.drawingPolicy = opts.drawingPolicy;
      }

      return new Promise(function (resolve) {
        if (pendingInkRequests.size === 0 && typeof window.addEventListener === 'function') {
          window.addEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
        }
        pendingInkRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingInkRequests.delete(requestId);
          if (pendingInkRequests.size === 0 && typeof window.removeEventListener === 'function') {
            window.removeEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    haptic: function haptic(style) {
      if (!capabilities.haptics) return;
      if (typeof style !== 'string' || !HAPTIC_STYLES.has(style)) return;
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'haptic', style });
    },
    setSwipeBackEnabled: function setSwipeBackEnabled(enabled) {
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'setSwipeBackEnabled', enabled: Boolean(enabled) });
    },
    setThemeSurface: function setThemeSurface(input) {
      if (!input || typeof input !== 'object') return;
      if (typeof input.surface !== 'string' || !THEME_SURFACES.has(input.surface)) return;
      if (typeof input.backgroundHex !== 'string' || !HEX_COLOR_RE.test(input.backgroundHex)) return;
      if (!isOnAllowedMainFrame()) return;
      post({
        type: 'setThemeSurface',
        surface: input.surface,
        backgroundHex: input.backgroundHex.toLowerCase(),
      });
    },
    syncNavState: function syncNavState(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      if (typeof input.routeKind !== 'string' || !NAV_ROUTE_KINDS.has(input.routeKind)) return;
      if (!isOnAllowedMainFrame()) return;
      const pendingApprovals =
        typeof input.pendingApprovals === 'number' && Number.isFinite(input.pendingApprovals)
          ? Math.max(0, Math.min(999, Math.trunc(input.pendingApprovals)))
          : 0;
      const runningAgents =
        typeof input.runningAgents === 'number' && Number.isFinite(input.runningAgents)
          ? Math.max(0, Math.min(999, Math.trunc(input.runningAgents)))
          : 0;
      const payload = {
        type: 'syncNavState',
        routeKind: input.routeKind,
        isHub: Boolean(input.isHub),
        pendingApprovals,
        runningAgents,
        showDock: Boolean(input.showDock),
      };
      if (typeof input.activeTab === 'string' && DOCK_TABS.has(input.activeTab)) {
        payload.activeTab = input.activeTab;
      } else {
        payload.activeTab = null;
      }
      post(payload);
    },
    showApprovalBanner: function showApprovalBanner(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : '';
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      const url = typeof input.url === 'string' ? input.url.trim() : '';
      if (!OPAQUE_ID_RE.test(approvalId) || !OPAQUE_ID_RE.test(sessionId)) return;
      if (typeof input.agentKind !== 'string' || !APPROVAL_AGENT_KINDS.has(input.agentKind)) return;
      if (!url || url.length > 512) return;
      const payload = {
        type: 'showApprovalBanner',
        approvalId,
        sessionId,
        agentKind: input.agentKind,
        url,
      };
      if (typeof input.hostId === 'string') {
        const trimmedHost = input.hostId.trim();
        if (trimmedHost.length > 0) {
          if (!OPAQUE_ID_RE.test(trimmedHost)) return;
          payload.hostId = trimmedHost;
        }
      }
      post(payload);
    },
    dismissApprovalBanner: function dismissApprovalBanner(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : '';
      if (!OPAQUE_ID_RE.test(approvalId)) return;
      post({
        type: 'dismissApprovalBanner',
        approvalId,
      });
    },
    syncVoiceState: function syncVoiceState(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const active = Boolean(input.active);
      const rawMode =
        typeof input.mode === 'string' && VOICE_MODES.has(input.mode) ? input.mode : null;
      if (active && !rawMode) return;
      const rawLevel =
        typeof input.level === 'number' && Number.isFinite(input.level) ? input.level : 0;
      const level = Math.max(0, Math.min(1, rawLevel));
      const payload = {
        type: 'syncVoiceState',
        active,
        mode: rawMode,
        muted: Boolean(input.muted),
        level,
      };
      if (typeof input.playbackLevel === 'number' && Number.isFinite(input.playbackLevel)) {
        payload.playbackLevel = Math.max(0, Math.min(1, input.playbackLevel));
      }
      if (typeof input.phase === 'string' && VOICE_PHASES.has(input.phase)) {
        payload.phase = input.phase;
      }
      if (typeof input.turnEvent === 'string' && VOICE_TURN_EVENTS.has(input.turnEvent)) {
        payload.turnEvent = input.turnEvent;
      }
      if (input.caption && typeof input.caption === 'object') {
        const role = input.caption.role;
        const rawText = input.caption.text;
        if (
          typeof role === 'string' &&
          VOICE_CAPTION_ROLES.has(role) &&
          typeof rawText === 'string'
        ) {
          const collapsed = rawText.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
          const text = truncateSafeUnicode(collapsed, 280).trim();
          const captionObj = { role, text };
          if (typeof input.caption.isFinal === 'boolean') {
            captionObj.isFinal = input.caption.isFinal;
          }
          if (typeof input.caption.turnId === 'string') {
            const turnId = input.caption.turnId.trim();
            if (turnId && turnId.length <= 64 && OPAQUE_ID_RE.test(turnId)) {
              captionObj.turnId = turnId;
            }
          }
          payload.caption = captionObj;
        }
      }
      post(payload);
    },
    showToast: function showToast(input) {
      if (!input || typeof input !== 'object') return;
      if (typeof input.kind !== 'string' || !TOAST_KINDS.has(input.kind)) return;
      if (typeof input.message !== 'string') return;
      if (!isOnAllowedMainFrame()) return;
      const collapsed = input.message.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const message = truncateSafeUnicode(collapsed, 120).trim();
      if (!message) return;
      post({ type: 'showToast', kind: input.kind, message });
    },
    setWindowTitle: function setWindowTitle(input) {
      if (!input || typeof input !== 'object' || typeof input.title !== 'string') return;
      if (!isOnAllowedMainFrame()) return;
      const cleanTitle = truncateSafeUnicode(
        input.title.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
        80
      ).trim();
      if (!cleanTitle) return;
      const payload = { type: 'setWindowTitle', title: cleanTitle };
      if (typeof input.subtitle === 'string') {
        const cleanSub = truncateSafeUnicode(
          input.subtitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          80
        ).trim();
        if (cleanSub) payload.subtitle = cleanSub;
      }
      post(payload);
    },
    setKeepAwake: function setKeepAwake(active) {
      if (!isOnAllowedMainFrame()) return;
      post({ type: 'setKeepAwake', active: Boolean(active) });
    },
  };
  Object.defineProperty(bridgeObj, 'platform', {
    get: function () {
      return currentPlatform;
    },
    enumerable: true,
    configurable: false,
  });
  const bridge = Object.freeze(bridgeObj);

  // Live fold/unfold & multi-window layout sync dispatched by Kotlin on the allowed main frame
  // so `platform`, `capabilities.multiWindow`, and root CSS classes stay accurate without reload.
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('__pa_android_layout_sync', function (ev) {
      if (!isOnAllowedMainFrame()) return;
      const detail = ev && ev.detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.platform === 'android' || detail.platform === 'android-tablet') {
        currentPlatform = detail.platform;
      }
      if (typeof detail.multiWindow === 'boolean') {
        currentMultiWindow = detail.multiWindow;
      }
      if (typeof detail.pencilKit === 'boolean') {
        currentPencilKit = detail.pencilKit;
      }
      if (typeof detail.posture === 'string' && VALID_POSTURES.has(detail.posture)) {
        currentPosture = detail.posture;
      }
      applyNativeRootClasses();
    });
  }

  try {
    Object.defineProperty(window, '__pocketAgentNative', {
      value: bridge,
      writable: false,
      configurable: false,
      enumerable: false,
    });
    Object.defineProperty(window, 'pocketAgentNative', {
      value: bridge,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    window.__pocketAgentNative = bridge;
    window.pocketAgentNative = bridge;
  }
})(typeof __PA_BRIDGE_CONFIG__ !== 'undefined' ? __PA_BRIDGE_CONFIG__ : null);
