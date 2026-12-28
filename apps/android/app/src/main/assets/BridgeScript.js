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
  const SPOKEN_CUE_KINDS = new Set([
    'agent-finished',
    'approval-needed',
    'build-failed',
    'build-passed',
  ]);
  const ATTENTION_INBOX_SECTIONS = new Set(['approvals', 'ci', 'digest']);
  const DIFF_VIEWER_KINDS = new Set(['session', 'planner']);
  const DIFF_VIEWER_TABS = new Set(['diff', 'artifacts']);
  const DIFF_VIEWER_TRANSPORTS = new Set(['structured', 'terminal']);
  const TERMINAL_TRACKPAD_MODES = new Set(['arrows', 'tmux-scroll']);
  const DIFF_MAX_INITIAL_PATH_BYTES = 512;
  const LIVE_TEXT_MODES = new Set(['text', 'barcode', 'all']);
  const PIP_SOURCE_KINDS = new Set(['idle', 'agent', 'ci']);
  const PIP_PHASES = new Set(['idle', 'running', 'waiting_approval', 'passed', 'failed']);
  const PIP_CI_PHASES = new Set(['idle', 'running', 'passed', 'failed']);
  const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
  const SPOTLIGHT_ITEM_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
  const SPOTLIGHT_MAX_PAYLOAD_BYTES = 64 * 1024;
  const COMMAND_PALETTE_MAX_ITEMS = 150;
  const COMMAND_PALETTE_KINDS = new Set(['server', 'host', 'session', 'note', 'agent', 'action']);
  const OFFLINE_NOTE_MAX_MARKDOWN_BYTES = 56 * 1024;
  const OFFLINE_NOTE_VERSION_RE = /^[A-Za-z0-9_-]{8,128}$/;
  const OFFLINE_NOTE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const SPOTLIGHT_CREDENTIAL_PREFIXES = ['pah_', 'pam_', 'pan_', 'phm_', 'pax_', 'pab_', 'pad_'];
  const SPOTLIGHT_SENSITIVE_QUERY_PARAMS = new Set([
    'token',
    'secret',
    'password',
    'passwd',
    'apikey',
    'api_key',
    'auth',
    'authorization',
    'cookie',
    'session',
    'sid',
  ]);
  const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  const NATIVE_INK_RESULT_EVENT = 'pocketagent:native-ink-result';
  const NATIVE_PDF_ANNOTATOR_RESULT_EVENT = 'pocketagent:native-pdf-annotator-result';
  const NATIVE_SCAN_RESULT_EVENT = 'pocketagent:native-scan-result';
  const NATIVE_LIVE_TEXT_RESULT_EVENT = 'pocketagent:native-live-text-result';
  const NATIVE_QUICKLOOK_RESULT_EVENT = 'pocketagent:native-quicklook-result';
  const QUICKLOOK_MIME_ALLOWLIST = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif',
    'image/tiff',
    'image/bmp',
    'text/plain',
    'text/markdown',
    'text/csv',
    'application/json',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ]);
  const pendingInkRequests = new Map();
  const pendingPdfAnnotatorRequests = new Map();
  const pendingScanRequests = new Map();
  const pendingLiveTextRequests = new Map();
  const pendingQuickLookRequests = new Map();
  let inkRequestSeq = 0;
  let pdfAnnotatorRequestSeq = 0;
  let scanRequestSeq = 0;
  let liveTextRequestSeq = 0;
  let quickLookRequestSeq = 0;

  function nextInkRequestId() {
    inkRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'ink_' + Date.now().toString(36) + '_' + inkRequestSeq + '_' + rand;
  }

  function nextPdfAnnotatorRequestId() {
    pdfAnnotatorRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'pdf_' + Date.now().toString(36) + '_' + pdfAnnotatorRequestSeq + '_' + rand;
  }

  function nextScanRequestId() {
    scanRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'scan_' + Date.now().toString(36) + '_' + scanRequestSeq + '_' + rand;
  }

  function nextLiveTextRequestId() {
    liveTextRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'lt_' + Date.now().toString(36) + '_' + liveTextRequestSeq + '_' + rand;
  }

  function nextQuickLookRequestId() {
    quickLookRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'ql_' + Date.now().toString(36) + '_' + quickLookRequestSeq + '_' + rand;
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

  function handleNativePdfAnnotatorResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingPdfAnnotatorRequests.get(detail.requestId);
    if (!resolver) return;
    pendingPdfAnnotatorRequests.delete(detail.requestId);
    if (pendingPdfAnnotatorRequests.size === 0 && typeof window.removeEventListener === 'function') {
      window.removeEventListener(NATIVE_PDF_ANNOTATOR_RESULT_EVENT, handleNativePdfAnnotatorResult);
    }
    resolver(detail);
  }

  function handleNativeScanResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingScanRequests.get(detail.requestId);
    if (!resolver) return;
    pendingScanRequests.delete(detail.requestId);
    if (pendingScanRequests.size === 0 && typeof window.removeEventListener === 'function') {
      window.removeEventListener(NATIVE_SCAN_RESULT_EVENT, handleNativeScanResult);
    }
    resolver(detail);
  }

  function handleNativeLiveTextResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingLiveTextRequests.get(detail.requestId);
    if (!resolver) return;
    pendingLiveTextRequests.delete(detail.requestId);
    if (pendingLiveTextRequests.size === 0 && typeof window.removeEventListener === 'function') {
      window.removeEventListener(NATIVE_LIVE_TEXT_RESULT_EVENT, handleNativeLiveTextResult);
    }
    resolver(detail);
  }

  function handleNativeQuickLookResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingQuickLookRequests.get(detail.requestId);
    if (!resolver) return;
    pendingQuickLookRequests.delete(detail.requestId);
    if (pendingQuickLookRequests.size === 0 && typeof window.removeEventListener === 'function') {
      window.removeEventListener(NATIVE_QUICKLOOK_RESULT_EVENT, handleNativeQuickLookResult);
    }
    resolver(detail);
  }

  function utf8ByteLength(str) {
    if (utf8Encoder) return utf8Encoder.encode(str).byteLength;
    let bytes = 0;
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  function looksLikeSpotlightSecret(text) {
    const lower = text.toLowerCase();
    if (lower.includes('-----begin ') || lower.includes('bearer ')) return true;
    const tokens = text.split(/[\s=:"'()]+/);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) continue;
      const tLower = tok.toLowerCase();
      for (let j = 0; j < SPOTLIGHT_CREDENTIAL_PREFIXES.length; j += 1) {
        if (tLower.startsWith(SPOTLIGHT_CREDENTIAL_PREFIXES[j]) && tok.length >= 12) return true;
      }
      if (
        (tLower.startsWith('sk-') || tLower.startsWith('ghp_') || tLower.startsWith('xoxb-')) &&
        tok.length >= 20
      ) {
        return true;
      }
    }
    return false;
  }

  function hasUnpairedSurrogate(str) {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
        } else {
          return true;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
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

  function normalizeSafeSpotlightRoute(raw) {
    const trimmed = raw.trim();
    if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed) || hasUnpairedSurrogate(trimmed)) return null;
    const route = trimmed.startsWith('/#') ? trimmed.slice(1) : trimmed;
    if (!route.startsWith('#/') || route.startsWith('#//')) return null;
    const qIdx = route.indexOf('?');
    const pathPart = qIdx === -1 ? route.slice(1) : route.slice(1, qIdx);
    const segs = pathPart.split('/');
    for (let i = 0; i < segs.length; i += 1) {
      if (segs[i] === '..') return null;
    }
    if (route.length > 512 || utf8ByteLength(route) > 512) return null;
    if (qIdx !== -1) {
      const pairs = route.slice(qIdx + 1).split('&');
      for (let i = 0; i < pairs.length; i += 1) {
        const eq = pairs[i].indexOf('=');
        const name = (eq === -1 ? pairs[i] : pairs[i].slice(0, eq)).toLowerCase();
        if (SPOTLIGHT_SENSITIVE_QUERY_PARAMS.has(name)) return null;
      }
    }
    return route;
  }

  const rawCaps =
    config.capabilities && typeof config.capabilities === 'object' ? config.capabilities : {};
  let currentMultiWindow = Boolean(rawCaps.multiWindow);
  let currentPencilKit = Boolean(rawCaps.pencilKit);
  let currentPdfAnnotator = Boolean(rawCaps.pdfAnnotator);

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
  Object.defineProperty(capabilitiesObj, 'pdfAnnotator', {
    get: function () {
      return currentPdfAnnotator;
    },
    enumerable: true,
    configurable: false,
  });
  const capabilities = Object.freeze(capabilitiesObj);

  const configuredServerId =
    typeof config.serverId === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(config.serverId)
      ? config.serverId
      : null;

  let lastReportedTerminalFocused = false;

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
      const next = Boolean(focused);
      lastReportedTerminalFocused = next;
      post({ type: 'setTerminalFocused', focused: next });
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
    openPdfAnnotator: function openPdfAnnotator(options) {
      if (!capabilities.pdfAnnotator) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      if (!isOnAllowedMainFrame() || !options || typeof options !== 'object') {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const vaultId = typeof options.vaultId === 'string' ? options.vaultId.trim() : '';
      const pdfPath = typeof options.pdfPath === 'string' ? options.pdfPath.trim() : '';
      if (!vaultId || !OPAQUE_ID_RE.test(vaultId) || !pdfPath || !/\.pdf$/i.test(pdfPath)) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const requestId =
        typeof options.requestId === 'string' && OPAQUE_ID_RE.test(options.requestId)
          ? options.requestId
          : nextPdfAnnotatorRequestId();
      const payload = {
        type: 'openPdfAnnotator',
        requestId,
        vaultId,
        pdfPath,
      };
      if (typeof options.notebookPath === 'string' && options.notebookPath.trim()) {
        payload.notebookPath = options.notebookPath.trim();
      } else if (typeof options.notePath === 'string' && options.notePath.trim()) {
        payload.notePath = options.notePath.trim();
      }
      if (typeof options.hostId === 'string' && OPAQUE_ID_RE.test(options.hostId.trim())) {
        payload.hostId = options.hostId.trim();
      }
      if (
        typeof options.initialPage === 'number' &&
        Number.isInteger(options.initialPage) &&
        options.initialPage >= 1 &&
        options.initialPage <= 2000
      ) {
        payload.initialPage = options.initialPage;
      }
      if (typeof options.title === 'string') {
        const cleanTitle = truncateSafeUnicode(
          options.title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(),
          160
        ).trim();
        if (cleanTitle.length > 0) {
          payload.title = cleanTitle;
        }
      }
      if (options.drawingPolicy === 'anyInput' || options.drawingPolicy === 'pencilOnly') {
        payload.drawingPolicy = options.drawingPolicy;
      }

      return new Promise(function (resolve) {
        if (pendingPdfAnnotatorRequests.size === 0 && typeof window.addEventListener === 'function') {
          window.addEventListener(NATIVE_PDF_ANNOTATOR_RESULT_EVENT, handleNativePdfAnnotatorResult);
        }
        pendingPdfAnnotatorRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingPdfAnnotatorRequests.delete(requestId);
          if (pendingPdfAnnotatorRequests.size === 0 && typeof window.removeEventListener === 'function') {
            window.removeEventListener(NATIVE_PDF_ANNOTATOR_RESULT_EVENT, handleNativePdfAnnotatorResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    openDocumentScanner: function openDocumentScanner(options) {
      if (!capabilities.documentScanner) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      if (!isOnAllowedMainFrame()) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const opts = options && typeof options === 'object' ? options : {};
      const requestId =
        typeof opts.requestId === 'string' && OPAQUE_ID_RE.test(opts.requestId)
          ? opts.requestId
          : nextScanRequestId();
      const outputFormat = opts.outputFormat === 'jpeg' ? 'jpeg' : 'pdf';
      const payload = {
        type: 'openDocumentScanner',
        requestId,
        outputFormat,
      };
      if (
        typeof opts.maxPages === 'number' &&
        Number.isInteger(opts.maxPages) &&
        opts.maxPages >= 1 &&
        opts.maxPages <= 20
      ) {
        payload.maxPages = opts.maxPages;
      }

      return new Promise(function (resolve) {
        if (pendingScanRequests.size === 0 && typeof window.addEventListener === 'function') {
          window.addEventListener(NATIVE_SCAN_RESULT_EVENT, handleNativeScanResult);
        }
        pendingScanRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingScanRequests.delete(requestId);
          if (pendingScanRequests.size === 0 && typeof window.removeEventListener === 'function') {
            window.removeEventListener(NATIVE_SCAN_RESULT_EVENT, handleNativeScanResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    openLiveTextScanner: function openLiveTextScanner(options) {
      if (!capabilities.liveTextScanner) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      if (!isOnAllowedMainFrame()) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const opts = options && typeof options === 'object' ? options : {};
      const requestId =
        typeof opts.requestId === 'string' && OPAQUE_ID_RE.test(opts.requestId)
          ? opts.requestId
          : nextLiveTextRequestId();
      const mode =
        typeof opts.mode === 'string' && LIVE_TEXT_MODES.has(opts.mode) ? opts.mode : 'all';
      const payload = {
        type: 'openLiveTextScanner',
        requestId,
        mode,
      };

      return new Promise(function (resolve) {
        if (pendingLiveTextRequests.size === 0 && typeof window.addEventListener === 'function') {
          window.addEventListener(NATIVE_LIVE_TEXT_RESULT_EVENT, handleNativeLiveTextResult);
        }
        pendingLiveTextRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingLiveTextRequests.delete(requestId);
          if (pendingLiveTextRequests.size === 0 && typeof window.removeEventListener === 'function') {
            window.removeEventListener(NATIVE_LIVE_TEXT_RESULT_EVENT, handleNativeLiveTextResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    setPiPMonitor: function setPiPMonitor(active) {
      if (!capabilities.pipStatusMonitor) return;
      if (!isOnAllowedMainFrame()) return;
      post({
        type: 'setPiPMonitor',
        active: Boolean(active),
      });
    },
    syncPiPStatus: function syncPiPStatus(input) {
      if (!capabilities.pipStatusMonitor || !input || typeof input !== 'object') return;
      if (typeof input.activeKind !== 'string' || !PIP_SOURCE_KINDS.has(input.activeKind)) return;
      if (typeof input.phase !== 'string' || !PIP_PHASES.has(input.phase)) return;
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
        type: 'syncPiPStatus',
        activeKind: input.activeKind,
        agentKind:
          typeof input.agentKind === 'string' && APPROVAL_AGENT_KINDS.has(input.agentKind)
            ? input.agentKind
            : 'coding',
        phase: input.phase,
        pendingApprovals,
        runningAgents,
      };
      if (typeof input.ciPhase === 'string' && PIP_CI_PHASES.has(input.ciPhase)) {
        payload.ciPhase = input.ciPhase;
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
    syncSpotlightItems: function syncSpotlightItems(input) {
      if (!capabilities.spotlight || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (
        !rawServerId ||
        !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) ||
        rawServerId.includes('..')
      ) {
        return;
      }
      if (!Array.isArray(input.items)) return;

      const baseBytes = utf8ByteLength(
        JSON.stringify({ type: 'syncSpotlightItems', serverId: rawServerId, items: [] })
      );
      if (baseBytes > SPOTLIGHT_MAX_PAYLOAD_BYTES) return;

      const safeItems = [];
      const seenIds = new Set();
      let usedBytes = baseBytes;

      for (let i = 0; i < input.items.length && safeItems.length < 100; i += 1) {
        const entry = input.items[i];
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const kind = entry.kind;
        const rawTitle = typeof entry.title === 'string' ? entry.title : '';
        const rawRoute = typeof entry.route === 'string' ? entry.route : '';
        if (!id || !SPOTLIGHT_ITEM_ID_RE.test(id) || id.includes('..')) continue;
        if (kind !== 'server' && kind !== 'note' && kind !== 'project' && kind !== 'workspace') continue;
        const collapsedTitle = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
        if (!collapsedTitle || looksLikeSpotlightSecret(collapsedTitle)) continue;
        const title = truncateSafeUnicode(collapsedTitle, 120).trim();
        if (!title || looksLikeSpotlightSecret(title)) continue;
        const route = normalizeSafeSpotlightRoute(rawRoute);
        if (!route) continue;
        if (seenIds.has(id)) continue;
        const item = { id, kind, title, route };
        const entryBytes = utf8ByteLength(JSON.stringify(item)) + (safeItems.length > 0 ? 1 : 0);
        if (usedBytes + entryBytes > SPOTLIGHT_MAX_PAYLOAD_BYTES) break;
        seenIds.add(id);
        safeItems.push(item);
        usedBytes += entryBytes;
      }
      post({
        type: 'syncSpotlightItems',
        serverId: rawServerId,
        items: safeItems,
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
    openVoiceMode: function openVoiceMode(options) {
      if (!capabilities.voiceMode) return;
      if (!isOnAllowedMainFrame()) return;
      const opts = options && typeof options === 'object' ? options : {};
      const payload = { type: 'openVoiceMode' };
      if (typeof opts.mode === 'string' && VOICE_MODES.has(opts.mode)) {
        payload.mode = opts.mode;
      }
      if (typeof opts.hostLabel === 'string') {
        const cleanHost = truncateSafeUnicode(
          opts.hostLabel.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          40
        ).trim();
        if (cleanHost && !looksLikeSpotlightSecret(cleanHost)) {
          payload.hostLabel = cleanHost;
        }
      }
      post(payload);
    },
    announceStatusCue: function announceStatusCue(input) {
      if (!capabilities.spokenCues || !input || typeof input !== 'object') return;
      if (typeof input.kind !== 'string' || !SPOKEN_CUE_KINDS.has(input.kind)) return;
      if (!isOnAllowedMainFrame()) return;
      const payload = { type: 'announceStatusCue', kind: input.kind };
      if (typeof input.hostLabel === 'string') {
        const cleanHost = truncateSafeUnicode(
          input.hostLabel.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          40
        ).trim();
        if (cleanHost && !looksLikeSpotlightSecret(cleanHost)) {
          payload.hostLabel = cleanHost;
        }
      }
      post(payload);
    },
    openAttentionInbox: function openAttentionInbox(options) {
      if (!capabilities.attentionInbox) return;
      if (!isOnAllowedMainFrame()) return;
      const payload = { type: 'openAttentionInbox' };
      if (options && typeof options === 'object' && typeof options.section === 'string') {
        if (ATTENTION_INBOX_SECTIONS.has(options.section)) {
          payload.section = options.section;
        }
      }
      post(payload);
    },
    openDiffViewer: function openDiffViewer(options) {
      if (!capabilities.diffViewer) return;
      if (!isOnAllowedMainFrame()) return;
      if (!options || typeof options !== 'object') return;
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
      if (!OPAQUE_ID_RE.test(sessionId)) return;
      const payload = { type: 'openDiffViewer', sessionId };
      if (typeof options.hostId === 'string') {
        const trimmedHost = options.hostId.trim();
        if (trimmedHost) {
          if (!OPAQUE_ID_RE.test(trimmedHost)) return;
          payload.hostId = trimmedHost;
        }
      }
      if (typeof options.initialPath === 'string') {
        const cleanPath = options.initialPath.trim().replace(/\\/g, '/');
        if (cleanPath) {
          if (
            cleanPath.startsWith('/') ||
            /[\x00-\x1f\x7f]/.test(cleanPath) ||
            utf8ByteLength(cleanPath) > DIFF_MAX_INITIAL_PATH_BYTES ||
            cleanPath.split('/').some(function (seg) { return seg === '..'; })
          ) {
            return;
          }
          payload.initialPath = cleanPath;
        }
      }
      if (typeof options.kind === 'string' && DIFF_VIEWER_KINDS.has(options.kind)) {
        payload.kind = options.kind;
      }
      if (typeof options.initialTab === 'string' && DIFF_VIEWER_TABS.has(options.initialTab)) {
        payload.initialTab = options.initialTab;
      }
      if (typeof options.transport === 'string' && DIFF_VIEWER_TRANSPORTS.has(options.transport)) {
        payload.transport = options.transport;
      }
      post(payload);
    },
    setTerminalTrackpadMode: function setTerminalTrackpadMode(options) {
      if (!capabilities.terminalControls) return;
      if (!isOnAllowedMainFrame()) return;
      if (!options || typeof options !== 'object') return;
      const payload = {
        type: 'setTerminalTrackpadMode',
        enabled: Boolean(options.enabled),
      };
      if (typeof options.mode === 'string' && TERMINAL_TRACKPAD_MODES.has(options.mode)) {
        payload.mode = options.mode;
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
    openQuickLook: function openQuickLook(options) {
      if (!capabilities.quickLook) {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          annotated: false,
          reason: 'unavailable',
        });
      }
      if (!isOnAllowedMainFrame()) {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          annotated: false,
          reason: 'unauthorized_origin',
        });
      }
      const opts = options && typeof options === 'object' ? options : null;
      if (!opts) {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          annotated: false,
          reason: 'failed',
        });
      }
      const requestId =
        typeof opts.requestId === 'string' && OPAQUE_ID_RE.test(opts.requestId)
          ? opts.requestId
          : nextQuickLookRequestId();
      const rawUrl = typeof opts.url === 'string' ? opts.url.trim() : '';
      const rawFilename = typeof opts.filename === 'string' ? opts.filename : '';
      const rawMime =
        typeof opts.mimeType === 'string'
          ? opts.mimeType.split(';')[0].trim().toLowerCase()
          : '';
      if (!rawUrl || rawUrl.length > 4096 || !QUICKLOOK_MIME_ALLOWLIST.has(rawMime)) {
        return Promise.resolve({
          requestId,
          status: 'cancelled',
          annotated: false,
          reason: 'failed',
        });
      }
      const lastSeg = (rawFilename.replace(/\\/g, '/').split('/').pop() || '')
        .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\ufeff\u202a-\u202e\u2066-\u2069:]/g, '')
        .trim()
        .replace(/^\.+|\.+$/g, '');
      const dotIdx = lastSeg.lastIndexOf('.');
      let cleanName = '';
      if (
        dotIdx > 0 &&
        dotIdx < lastSeg.length - 1 &&
        /^[a-z0-9]{1,16}$/i.test(lastSeg.slice(dotIdx + 1))
      ) {
        const extPart = lastSeg.slice(dotIdx);
        const stemPart = truncateSafeUnicode(
          lastSeg.slice(0, dotIdx),
          Math.max(1, 200 - extPart.length)
        ).trim();
        cleanName = (stemPart || 'preview') + extPart;
      } else {
        cleanName = truncateSafeUnicode(lastSeg, 200).trim();
      }
      if (!cleanName || cleanName === '.' || cleanName === '..') {
        return Promise.resolve({
          requestId,
          status: 'cancelled',
          annotated: false,
          reason: 'failed',
        });
      }
      const payload = {
        type: 'openQuickLook',
        requestId,
        url: rawUrl,
        filename: cleanName,
        mimeType: rawMime,
        allowMarkup: Boolean(opts.allowMarkup),
      };
      return new Promise(function (resolve) {
        if (pendingQuickLookRequests.size === 0 && typeof window.addEventListener === 'function') {
          window.addEventListener(NATIVE_QUICKLOOK_RESULT_EVENT, handleNativeQuickLookResult);
        }
        pendingQuickLookRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingQuickLookRequests.delete(requestId);
          if (pendingQuickLookRequests.size === 0 && typeof window.removeEventListener === 'function') {
            window.removeEventListener(NATIVE_QUICKLOOK_RESULT_EVENT, handleNativeQuickLookResult);
          }
          resolve({
            requestId,
            status: 'cancelled',
            annotated: false,
            reason: 'unavailable',
          });
        }
      });
    },
    syncCommandPaletteIndex: function syncCommandPaletteIndex(input) {
      if (!capabilities.commandPalette || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (!rawServerId || !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) || rawServerId.includes('..')) {
        return;
      }
      if (!Array.isArray(input.items)) return;

      const baseBytes = utf8ByteLength(
        JSON.stringify({ type: 'syncCommandPaletteIndex', serverId: rawServerId, items: [] })
      );
      if (baseBytes > SPOTLIGHT_MAX_PAYLOAD_BYTES) return;

      const safeItems = [];
      const seenIds = new Set();
      let usedBytes = baseBytes;

      for (let i = 0; i < input.items.length && safeItems.length < COMMAND_PALETTE_MAX_ITEMS; i += 1) {
        const entry = input.items[i];
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const kind = entry.kind;
        const rawTitle = typeof entry.title === 'string' ? entry.title : '';
        const rawRoute = typeof entry.route === 'string' ? entry.route : '';
        if (!id || !SPOTLIGHT_ITEM_ID_RE.test(id) || id.includes('..')) continue;
        if (typeof kind !== 'string' || !COMMAND_PALETTE_KINDS.has(kind)) continue;
        const collapsedTitle = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
        if (!collapsedTitle || looksLikeSpotlightSecret(collapsedTitle)) continue;
        const title = truncateSafeUnicode(collapsedTitle, 120).trim();
        if (!title || looksLikeSpotlightSecret(title)) continue;
        const route = normalizeSafeSpotlightRoute(rawRoute);
        if (!route) continue;
        let subtitle;
        if (typeof entry.subtitle === 'string') {
          const collapsedSub = entry.subtitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
          if (collapsedSub) {
            if (looksLikeSpotlightSecret(collapsedSub)) continue;
            const trimmedSub = truncateSafeUnicode(collapsedSub, 80).trim();
            if (trimmedSub && !looksLikeSpotlightSecret(trimmedSub)) {
              subtitle = trimmedSub;
            }
          }
        }
        if (seenIds.has(id)) continue;
        const item = subtitle ? { id, kind, title, subtitle, route } : { id, kind, title, route };
        const entryBytes = utf8ByteLength(JSON.stringify(item)) + (safeItems.length > 0 ? 1 : 0);
        if (usedBytes + entryBytes > SPOTLIGHT_MAX_PAYLOAD_BYTES) break;
        seenIds.add(id);
        safeItems.push(item);
        usedBytes += entryBytes;
      }

      post({
        type: 'syncCommandPaletteIndex',
        serverId: rawServerId,
        items: safeItems,
      });
    },
    syncOfflineNote: function syncOfflineNote(input) {
      if (!capabilities.offlineNotes || !input || typeof input !== 'object') return;
      if (!isOnAllowedMainFrame()) return;
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (!rawServerId || !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) || rawServerId.includes('..')) {
        return;
      }

      const vaultId = typeof input.vaultId === 'string' ? input.vaultId.trim() : '';
      if (!vaultId || !OPAQUE_ID_RE.test(vaultId) || vaultId.includes('..')) return;

      const rawPath = typeof input.path === 'string' ? input.path.trim().replace(/\\/g, '/') : '';
      if (!rawPath || rawPath.startsWith('/') || rawPath.endsWith('/') || /[\x00-\x1f\x7f]/.test(rawPath)) return;
      if (utf8ByteLength(rawPath) > 512) return;
      const segs = rawPath.split('/');
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i];
        const lowerSeg = seg.toLowerCase();
        if (!seg || seg === '.' || seg === '..' || lowerSeg === '.obsidian' || lowerSeg === '.git') return;
      }
      const lowerPath = rawPath.toLowerCase();
      if (!lowerPath.endsWith('.md') && !lowerPath.endsWith('.markdown')) return;

      const rawTitle = typeof input.title === 'string' ? input.title : '';
      const collapsedTitle = rawTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const title = truncateSafeUnicode(collapsedTitle, 120).trim();
      if (!title) return;

      if (typeof input.markdown !== 'string') return;
      const updatedAt =
        typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt >= 0
          ? Math.trunc(input.updatedAt)
          : Date.now();

      const payload = {
        type: 'syncOfflineNote',
        serverId: rawServerId,
        vaultId,
        path: rawPath,
        title,
        markdown: '',
        updatedAt,
      };

      if (typeof input.hostId === 'string') {
        const hostId = input.hostId.trim();
        if (hostId) {
          if (!OPAQUE_ID_RE.test(hostId) || hostId.includes('..')) return;
          payload.hostId = hostId;
        }
      }
      if (typeof input.vaultName === 'string') {
        const cleanVault = truncateSafeUnicode(
          input.vaultName.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          120
        ).trim();
        if (cleanVault) payload.vaultName = cleanVault;
      }
      if (typeof input.version === 'string') {
        const ver = input.version.trim();
        if (ver && OFFLINE_NOTE_VERSION_RE.test(ver)) {
          payload.version = ver;
        }
      }
      if (
        typeof input.mastery === 'number' &&
        Number.isInteger(input.mastery) &&
        input.mastery >= 0 &&
        input.mastery <= 4
      ) {
        payload.mastery = input.mastery;
      }
      if (typeof input.lastReviewed === 'string') {
        const lr = input.lastReviewed.trim();
        if (OFFLINE_NOTE_ISO_DATE_RE.test(lr)) payload.lastReviewed = lr;
      }
      if (typeof input.nextReview === 'string') {
        const nr = input.nextReview.trim();
        if (OFFLINE_NOTE_ISO_DATE_RE.test(nr)) payload.nextReview = nr;
      }
      if (typeof input.track === 'string') {
        const tr = truncateSafeUnicode(
          input.track.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          120
        ).trim();
        if (tr) payload.track = tr;
      }
      if (typeof input.trackTitle === 'string') {
        const tt = truncateSafeUnicode(
          input.trackTitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim(),
          120
        ).trim();
        if (tt) payload.trackTitle = tt;
      }

      const rawMarkdown = input.markdown.replace(/\0/g, '');
      const cleanMarkdown = truncateSafeUnicode(rawMarkdown, rawMarkdown.length);
      let truncated = Boolean(input.truncated);
      let candidate = cleanMarkdown;

      const fitsBudget = function (mdText, isTrunc) {
        if (utf8ByteLength(mdText) > OFFLINE_NOTE_MAX_MARKDOWN_BYTES) return false;
        payload.markdown = mdText;
        if (isTrunc) payload.truncated = true;
        else delete payload.truncated;
        return utf8ByteLength(JSON.stringify(payload)) <= SPOTLIGHT_MAX_PAYLOAD_BYTES;
      };

      if (!fitsBudget(candidate, truncated)) {
        truncated = true;
        const cps = Array.from(candidate);
        let lo = 0;
        let hi = cps.length;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          const slice = cps.slice(0, mid).join('');
          if (fitsBudget(slice, true)) lo = mid;
          else hi = mid - 1;
        }
        candidate = cps.slice(0, lo).join('');
        if (!fitsBudget(candidate, true)) return;
      }

      post(payload);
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

  // PA-369 review fix: Origin-scoped DOM focus probe for xterm terminal focus so hardware
  // `Ctrl+C/D/Z/L` chords are intercepted ONLY while a terminal is actually focused (preserving
  // browser copy/undo in transcripts, notes, and prompt boxes). Runs strictly inside the Android
  // WebView on the allowed main frame; strict no-op in regular browsers.
  function isXtermFocusElement(el) {
    try {
      if (!el || typeof el !== 'object') return false;
      if (el.classList && typeof el.classList.contains === 'function') {
        if (el.classList.contains('xterm-helper-textarea')) return true;
      }
      if (typeof el.closest === 'function') {
        if (el.closest('[role="dialog"]')) return false;
        const xtermRoot = el.closest('.xterm');
        if (xtermRoot) {
          const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
          if (tag === 'TEXTAREA') return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  function syncTerminalFocusFromDom(candidateEl) {
    if (!isOnAllowedMainFrame()) return;
    const next = isXtermFocusElement(candidateEl);
    if (next !== lastReportedTerminalFocused) {
      lastReportedTerminalFocused = next;
      post({ type: 'setTerminalFocused', focused: next });
    }
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener(
      'focusin',
      function (ev) {
        const target = (ev && ev.target) || (document && document.activeElement) || null;
        syncTerminalFocusFromDom(target);
      },
      true
    );
    document.addEventListener(
      'focusout',
      function (ev) {
        const related = ev && ev.relatedTarget ? ev.relatedTarget : null;
        if (related) {
          syncTerminalFocusFromDom(related);
          return;
        }
        Promise.resolve().then(function () {
          try {
            syncTerminalFocusFromDom((document && document.activeElement) || null);
          } catch {
            /* ignore */
          }
        });
      },
      true
    );
  }

  // PA-369 review fixes (round 1 & round 2): Capture bounded same-origin Blobs at
  // `URL.createObjectURL` and `<a download="...">` filenames on click, and briefly defer
  // synchronous `URL.revokeObjectURL(url)` for clicked download anchors so Android WebView
  // can stream retained Blob bytes directly via `blob.arrayBuffer()` / `FileReader` without
  // issuing `fetch(blobUrl)` (which production CSP `connect-src 'self' ws: wss:` blocks).
  const MAX_TRACKED_BLOB_COUNT = 8;
  const MAX_TRACKED_BLOB_BYTES = 25 * 1024 * 1024;
  const BLOB_REVOKE_DEFER_MS = 10000;
  const trackedBlobDownloads = new Map();
  let totalRetainedBlobBytes = 0;
  let lastTrackedDataDownload = null;
  const pageUrlApi = typeof window !== 'undefined' && window.URL ? window.URL : null;
  const origCreateObjectURL =
    pageUrlApi && typeof pageUrlApi.createObjectURL === 'function'
      ? pageUrlApi.createObjectURL.bind(pageUrlApi)
      : null;
  const origRevokeObjectURL =
    pageUrlApi && typeof pageUrlApi.revokeObjectURL === 'function'
      ? pageUrlApi.revokeObjectURL.bind(pageUrlApi)
      : null;

  function isBlobLike(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (typeof Blob !== 'undefined' && obj instanceof Blob) return true;
    return (
      typeof obj.size === 'number' &&
      (typeof obj.arrayBuffer === 'function' || typeof obj.slice === 'function')
    );
  }

  function removeTrackedBlob(url, callDeferredRevoke) {
    const entry = trackedBlobDownloads.get(url);
    if (!entry) return;
    trackedBlobDownloads.delete(url);
    if (entry.byteLength > 0) {
      totalRetainedBlobBytes = Math.max(0, totalRetainedBlobBytes - entry.byteLength);
    }
    entry.blob = null;
    entry.byteLength = 0;
    if (entry.revokeTimer !== null) {
      try { clearTimeout(entry.revokeTimer); } catch { /* ignore */ }
      entry.revokeTimer = null;
    }
    if (callDeferredRevoke && entry.deferredRevoke && origRevokeObjectURL) {
      entry.deferredRevoke = false;
      try { origRevokeObjectURL(url); } catch { /* ignore */ }
    }
  }

  function evictTrackedBlobsFor(incomingBytes) {
    while (
      trackedBlobDownloads.size >= MAX_TRACKED_BLOB_COUNT ||
      (incomingBytes > 0 &&
        totalRetainedBlobBytes + incomingBytes > MAX_TRACKED_BLOB_BYTES &&
        trackedBlobDownloads.size > 0)
    ) {
      const oldestKey = trackedBlobDownloads.keys().next().value;
      if (oldestKey === undefined) break;
      removeTrackedBlob(oldestKey, true);
    }
  }

  function clearAllTrackedBlobs() {
    const keys = Array.from(trackedBlobDownloads.keys());
    for (let i = 0; i < keys.length; i += 1) {
      removeTrackedBlob(keys[i], true);
    }
    totalRetainedBlobBytes = 0;
    lastTrackedDataDownload = null;
  }

  function recordDownloadAnchor(anchor) {
    try {
      if (!isOnAllowedMainFrame() || !anchor || typeof anchor !== 'object') return;
      const href =
        typeof anchor.href === 'string' && anchor.href.length > 0
          ? anchor.href
          : typeof anchor.getAttribute === 'function'
            ? anchor.getAttribute('href') || ''
            : '';
      if (!href) return;
      const rawName =
        typeof anchor.download === 'string' && anchor.download.length > 0
          ? anchor.download
          : typeof anchor.getAttribute === 'function'
            ? anchor.getAttribute('download') || ''
            : '';
      const hasDownloadAttr =
        Boolean(rawName) ||
        (typeof anchor.hasAttribute === 'function' && anchor.hasAttribute('download'));

      const lower = href.toLowerCase();
      if (lower.startsWith('blob:')) {
        const existing = trackedBlobDownloads.get(href);
        if (existing) {
          existing.clickedForDownload = true;
          if (rawName) existing.filename = rawName;
          // Refresh Map insertion order so an actively clicked download is not evicted first.
          trackedBlobDownloads.delete(href);
          trackedBlobDownloads.set(href, existing);
          return;
        }
        evictTrackedBlobsFor(0);
        trackedBlobDownloads.set(href, {
          blob: null,
          byteLength: 0,
          oversized: false,
          mimeType: '',
          filename: rawName || null,
          clickedForDownload: true,
          deferredRevoke: false,
          revokeTimer: null,
        });
      } else if (lower.startsWith('data:') && hasDownloadAttr) {
        lastTrackedDataDownload = {
          hrefPrefix: href.slice(0, 128),
          hrefLength: href.length,
          filename: rawName || null,
          recordedAt: Date.now(),
        };
      }
    } catch {
      /* ignore */
    }
  }

  if (pageUrlApi && origCreateObjectURL) {
    try {
      pageUrlApi.createObjectURL = function wrappedCreateObjectURL(obj) {
        const url = origCreateObjectURL(obj);
        try {
          if (
            isOnAllowedMainFrame() &&
            typeof url === 'string' &&
            url.toLowerCase().startsWith('blob:') &&
            isBlobLike(obj)
          ) {
            const size =
              typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0
                ? obj.size
                : 0;
            const mimeType = typeof obj.type === 'string' ? obj.type : '';
            const fileName =
              typeof obj.name === 'string' && obj.name.length > 0 ? obj.name : null;
            if (trackedBlobDownloads.has(url)) {
              removeTrackedBlob(url, false);
            }
            if (size > MAX_TRACKED_BLOB_BYTES) {
              // Do not retain oversized Blobs in memory; record a lightweight marker so
              // downloading reports an explicit size-limit failure banner.
              evictTrackedBlobsFor(0);
              trackedBlobDownloads.set(url, {
                blob: null,
                byteLength: 0,
                oversized: true,
                mimeType,
                filename: fileName,
                clickedForDownload: false,
                deferredRevoke: false,
                revokeTimer: null,
              });
            } else {
              evictTrackedBlobsFor(size);
              trackedBlobDownloads.set(url, {
                blob: obj,
                byteLength: size,
                oversized: false,
                mimeType,
                filename: fileName,
                clickedForDownload: false,
                deferredRevoke: false,
                revokeTimer: null,
              });
              totalRetainedBlobBytes += size;
            }
          }
        } catch {
          /* ignore */
        }
        return url;
      };
    } catch {
      /* ignore */
    }
  }

  if (pageUrlApi && origRevokeObjectURL) {
    try {
      pageUrlApi.revokeObjectURL = function wrappedRevokeObjectURL(url) {
        if (typeof url === 'string') {
          const entry = trackedBlobDownloads.get(url);
          if (entry) {
            if (entry.clickedForDownload && !entry.deferredRevoke && typeof setTimeout === 'function') {
              entry.deferredRevoke = true;
              entry.revokeTimer = setTimeout(function () {
                const current = trackedBlobDownloads.get(url);
                if (current === entry) {
                  removeTrackedBlob(url, true);
                }
              }, BLOB_REVOKE_DEFER_MS);
              return;
            }
            // Non-download blobs (e.g. inline image previews) drop references immediately on revoke.
            removeTrackedBlob(url, false);
          }
        }
        return origRevokeObjectURL(url);
      };
    } catch {
      /* ignore */
    }
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', clearAllTrackedBlobs);
    window.addEventListener('beforeunload', clearAllTrackedBlobs);
  }

  if (
    typeof HTMLAnchorElement !== 'undefined' &&
    HTMLAnchorElement &&
    HTMLAnchorElement.prototype &&
    typeof HTMLAnchorElement.prototype.click === 'function'
  ) {
    try {
      const origAnchorClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function wrappedAnchorClick() {
        recordDownloadAnchor(this);
        return origAnchorClick.apply(this, arguments);
      };
    } catch {
      /* ignore */
    }
  }

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    document.addEventListener(
      'click',
      function (ev) {
        try {
          const target = ev && ev.target;
          const anchor =
            target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
          if (anchor) recordDownloadAnchor(anchor);
        } catch {
          /* ignore */
        }
      },
      true
    );
  }

  const downloadHelper = Object.freeze({
    consumeBlob: function consumeBlob(blobUrl) {
      if (!isOnAllowedMainFrame() || typeof blobUrl !== 'string') {
        return null;
      }
      const entry = trackedBlobDownloads.get(blobUrl);
      if (!entry) {
        return null;
      }
      let released = false;
      const retainedBlob = entry.blob;
      const oversized = Boolean(entry.oversized);
      const mimeType = entry.mimeType || '';
      const filename = entry.filename;
      return {
        blob: retainedBlob,
        oversized,
        mimeType,
        filename,
        release: function () {
          if (released) return;
          released = true;
          const current = trackedBlobDownloads.get(blobUrl);
          if (current === entry) {
            removeTrackedBlob(blobUrl, true);
          }
        },
      };
    },
    consumeDataFilename: function consumeDataFilename(hrefPrefix, hrefLength) {
      if (!isOnAllowedMainFrame()) return null;
      const entry = lastTrackedDataDownload;
      if (!entry) return null;
      if (Date.now() - entry.recordedAt > BLOB_REVOKE_DEFER_MS) {
        lastTrackedDataDownload = null;
        return null;
      }
      if (entry.hrefLength === hrefLength && entry.hrefPrefix === hrefPrefix) {
        lastTrackedDataDownload = null;
        return entry.filename;
      }
      return null;
    },
  });

  try {
    Object.defineProperty(window, '__paAndroidDownloadHelper', {
      value: downloadHelper,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    /* ignore */
  }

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
      if (typeof detail.pdfAnnotator === 'boolean') {
        currentPdfAnnotator = detail.pdfAnnotator;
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
