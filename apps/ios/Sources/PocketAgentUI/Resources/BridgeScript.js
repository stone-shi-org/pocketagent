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

  const resolvedPlatform =
    config.platform === 'macos'
      ? 'macos'
      : config.platform === 'ipados'
        ? 'ipados'
        : 'ios';

  // PA-347 / PA-364: Tag the root element on the allowed main-frame origin at document start
  // so `html.ios-native` frosted-glass and View Transition styles never touch regular browsers
  // or distort the macOS desktop shell (which uses `macos-native` instead).
  function applyNativeRootClasses() {
    try {
      if (typeof document === 'undefined' || !document) return false;
      const root = document.documentElement;
      if (!root || !root.classList || typeof root.classList.add !== 'function') return false;
      if (resolvedPlatform === 'macos') {
        root.classList.add('macos-native');
      } else {
        root.classList.add('ios-native');
        if (resolvedPlatform === 'ipados') {
          root.classList.add('ios-native-ipad');
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  if (!applyNativeRootClasses() && typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
    const onReady = function () {
      applyNativeRootClasses();
      document.removeEventListener('DOMContentLoaded', onReady);
    };
    document.addEventListener('DOMContentLoaded', onReady);
  }

  function post(payload) {
    try {
      const webkit = window.webkit;
      const handler = webkit && webkit.messageHandlers && webkit.messageHandlers.pocketAgentNative;
      if (!handler || typeof handler.postMessage !== 'function') return false;
      handler.postMessage(JSON.stringify(payload));
      return true;
    } catch {
      // Ignore bridge delivery failures during teardown or cross-origin transitions.
      return false;
    }
  }

  const NATIVE_INK_RESULT_EVENT = 'pocketagent:native-ink-result';
  const NATIVE_PDF_INK_RESULT_EVENT = 'pocketagent:native-pdf-ink-result';
  const NATIVE_SCAN_RESULT_EVENT = 'pocketagent:native-scan-result';
  const NATIVE_LIVE_TEXT_RESULT_EVENT = 'pocketagent:native-live-text-result';
  const NATIVE_QUICKLOOK_RESULT_EVENT = 'pocketagent:native-quicklook-result';
  const pendingInkRequests = new Map();
  const pendingPdfInkRequests = new Map();
  const pendingScanRequests = new Map();
  const pendingLiveTextRequests = new Map();
  const pendingQuickLookRequests = new Map();
  let inkRequestSeq = 0;
  let pdfInkRequestSeq = 0;
  let scanRequestSeq = 0;
  let liveTextRequestSeq = 0;
  let quickLookRequestSeq = 0;

  function handleNativeInkResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingInkRequests.get(detail.requestId);
    if (!resolver) return;
    pendingInkRequests.delete(detail.requestId);
    if (pendingInkRequests.size === 0) {
      window.removeEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
    }
    resolver(detail);
  }

  function handleNativePdfInkResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingPdfInkRequests.get(detail.requestId);
    if (!resolver) return;
    pendingPdfInkRequests.delete(detail.requestId);
    if (pendingPdfInkRequests.size === 0) {
      window.removeEventListener(NATIVE_PDF_INK_RESULT_EVENT, handleNativePdfInkResult);
    }
    resolver(detail);
  }

  function handleNativeScanResult(event) {
    const detail = event && event.detail;
    if (!detail || typeof detail !== 'object' || typeof detail.requestId !== 'string') return;
    const resolver = pendingScanRequests.get(detail.requestId);
    if (!resolver) return;
    pendingScanRequests.delete(detail.requestId);
    if (pendingScanRequests.size === 0) {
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
    if (pendingLiveTextRequests.size === 0) {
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
    if (pendingQuickLookRequests.size === 0) {
      window.removeEventListener(NATIVE_QUICKLOOK_RESULT_EVENT, handleNativeQuickLookResult);
    }
    resolver(detail);
  }

  function nextInkRequestId() {
    inkRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'ink_' + Date.now().toString(36) + '_' + inkRequestSeq + '_' + rand;
  }

  function nextPdfInkRequestId() {
    pdfInkRequestSeq += 1;
    const rand = Math.random().toString(36).slice(2, 10);
    return 'pdfink_' + Date.now().toString(36) + '_' + pdfInkRequestSeq + '_' + rand;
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
  const VOICE_PHASES = new Set(['idle', 'connecting', 'listening', 'thinking', 'speaking', 'reconnecting']);
  const VOICE_TURN_EVENTS = new Set(['speech-start', 'turn-complete', 'pending-approval', 'clear-captions']);
  const VOICE_CAPTION_ROLES = new Set(['user', 'assistant']);
  const SPOKEN_CUE_KINDS = new Set(['agent-finished', 'approval-needed', 'build-failed', 'build-passed']);
  const ATTENTION_INBOX_SECTIONS = new Set(['approvals', 'ci', 'digest']);
  const DIFF_VIEWER_KINDS = new Set(['session', 'planner']);
  const DIFF_VIEWER_TABS = new Set(['diff', 'artifacts']);
  const DIFF_VIEWER_TRANSPORTS = new Set(['structured', 'terminal']);
  const TERMINAL_TRACKPAD_MODES = new Set(['arrows', 'tmux-scroll']);
  const LIVE_TEXT_MODES = new Set(['text', 'barcode', 'all']);
  const PIP_SOURCE_KINDS = new Set(['idle', 'agent', 'ci']);
  const PIP_PHASES = new Set(['idle', 'running', 'waiting_approval', 'passed', 'failed']);
  const PIP_CI_PHASES = new Set(['idle', 'running', 'passed', 'failed']);
  const TOAST_KINDS = new Set(['clipboard', 'info', 'success']);
  const COMMAND_PALETTE_KINDS = new Set(['server', 'host', 'session', 'note', 'agent', 'action']);
  const COMMAND_PALETTE_MAX_ITEMS = 150;
  const OFFLINE_NOTE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const OFFLINE_NOTE_VERSION_RE = /^[A-Za-z0-9_-]{8,128}$/;
  const OFFLINE_NOTE_MAX_MARKDOWN_BYTES = 56 * 1024;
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
  const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
  const SPOTLIGHT_ITEM_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
  const SPOTLIGHT_MAX_PAYLOAD_BYTES = 64 * 1024;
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
      if ((tLower.startsWith('sk-') || tLower.startsWith('ghp_') || tLower.startsWith('xoxb-')) && tok.length >= 20) {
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

  const rawCaps = config.capabilities && typeof config.capabilities === 'object' ? config.capabilities : {};
  const capabilities = Object.freeze({
    localNotify: Boolean(rawCaps.localNotify),
    apns: Boolean(rawCaps.apns),
    multiWindow: Boolean(rawCaps.multiWindow),
    audioSession: Boolean(rawCaps.audioSession),
    pencilKit: Boolean(rawCaps.pencilKit),
    pdfInk: Boolean(rawCaps.pdfInk),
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
  });

  const configuredServerId =
    typeof config.serverId === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(config.serverId)
      ? config.serverId
      : null;

  const bridge = Object.freeze({
    platform: resolvedPlatform,
    appVersion: typeof config.appVersion === 'string' ? config.appVersion : '0.1.0',
    serverId: configuredServerId,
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
    syncLiveActivity: function syncLiveActivity(input) {
      if (!capabilities.liveActivities || !input || typeof input !== 'object') return;
      const payload = {
        type: 'syncLiveActivity',
        activityKind: input.activityKind === 'ci' ? 'ci' : 'agent',
        targetId: typeof input.targetId === 'string' ? input.targetId : '',
        displayTitle: typeof input.displayTitle === 'string' ? input.displayTitle : '',
        deepLinkHash: typeof input.deepLinkHash === 'string' ? input.deepLinkHash : '#/',
        phase: typeof input.phase === 'string' ? input.phase : 'running',
      };
      if (typeof input.hostId === 'string' && input.hostId.length > 0) {
        payload.hostId = input.hostId;
      }
      if (typeof input.pendingApprovals === 'number' && Number.isFinite(input.pendingApprovals)) {
        payload.pendingApprovals = Math.max(0, Math.trunc(input.pendingApprovals));
      }
      if (typeof input.progressPct === 'number' && Number.isFinite(input.progressPct)) {
        payload.progressPct = Math.max(0, Math.min(100, Math.round(input.progressPct)));
      }
      if (typeof input.startedAtEpochSec === 'number' && Number.isFinite(input.startedAtEpochSec)) {
        payload.startedAtEpochSec = Math.max(0, Math.trunc(input.startedAtEpochSec));
      }
      post(payload);
    },
    endLiveActivity: function endLiveActivity(input) {
      if (!capabilities.liveActivities || !input || typeof input !== 'object') return;
      const payload = {
        type: 'endLiveActivity',
        activityKind: input.activityKind === 'ci' ? 'ci' : 'agent',
        targetId: typeof input.targetId === 'string' ? input.targetId : '',
      };
      if (typeof input.hostId === 'string' && input.hostId.length > 0) {
        payload.hostId = input.hostId;
      }
      if (typeof input.phase === 'string' && input.phase.length > 0) {
        payload.phase = input.phase;
      }
      if (input.immediate === true) {
        payload.immediate = true;
      }
      post(payload);
    },
    openNativeInkSheet: function openNativeInkSheet(options) {
      if (!capabilities.pencilKit) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) {
          return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
        }
      } catch {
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
        if (pendingInkRequests.size === 0) {
          window.addEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
        }
        pendingInkRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingInkRequests.delete(requestId);
          if (pendingInkRequests.size === 0) {
            window.removeEventListener(NATIVE_INK_RESULT_EVENT, handleNativeInkResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    openNativePdfInk: function openNativePdfInk(options) {
      if (!capabilities.pdfInk) {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          reason: 'unavailable',
          pages: [],
        });
      }
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) {
          return Promise.resolve({
            requestId: '',
            status: 'cancelled',
            reason: 'unauthorized_origin',
            pages: [],
          });
        }
      } catch {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          reason: 'unavailable',
          pages: [],
        });
      }
      const opts = options && typeof options === 'object' ? options : null;
      if (!opts) {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          reason: 'failed',
          pages: [],
        });
      }
      const requestId =
        typeof opts.requestId === 'string' && OPAQUE_ID_RE.test(opts.requestId)
          ? opts.requestId
          : nextPdfInkRequestId();
      const rawUrl = typeof opts.pdfUrl === 'string' ? opts.pdfUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 4096) {
        return Promise.resolve({
          requestId,
          status: 'cancelled',
          reason: 'failed',
          pages: [],
        });
      }
      const payload = {
        type: 'openNativePdfInk',
        requestId,
        pdfUrl: rawUrl,
        allowAnnotations: opts.allowAnnotations !== false,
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
      if (
        typeof opts.initialPage === 'number' &&
        Number.isInteger(opts.initialPage) &&
        opts.initialPage >= 1 &&
        opts.initialPage <= 2000
      ) {
        payload.initialPage = opts.initialPage;
      }
      if (opts.drawingPolicy === 'anyInput' || opts.drawingPolicy === 'pencilOnly') {
        payload.drawingPolicy = opts.drawingPolicy;
      }
      if (typeof opts.vaultId === 'string') {
        const vid = opts.vaultId.trim();
        if (vid && OPAQUE_ID_RE.test(vid) && !vid.includes('..')) {
          payload.vaultId = vid;
        }
      }
      if (typeof opts.hostId === 'string') {
        const hid = opts.hostId.trim();
        if (hid && OPAQUE_ID_RE.test(hid) && !hid.includes('..')) {
          payload.hostId = hid;
        }
      }
      if (typeof opts.notebookPath === 'string') {
        const nbp = opts.notebookPath.trim().replace(/\\/g, '/');
        if (nbp && !nbp.startsWith('/') && !nbp.includes('..') && utf8ByteLength(nbp) <= 1024) {
          payload.notebookPath = nbp;
        }
      }
      if (typeof opts.notePath === 'string') {
        const np = opts.notePath.trim().replace(/\\/g, '/');
        if (np && !np.startsWith('/') && !np.includes('..') && utf8ByteLength(np) <= 1024) {
          payload.notePath = np;
        }
      }
      // Include inline page seeds only while serialized payload fits under the 64 KB bridge cap;
      // larger multi-page notebooks fetch additional pages directly via same-origin authenticated API.
      if (Array.isArray(opts.pages) && opts.pages.length > 0) {
        const fitPages = [];
        for (let i = 0; i < opts.pages.length && fitPages.length < 32; i += 1) {
          const candidate = fitPages.concat([opts.pages[i]]);
          const probe = Object.assign({}, payload, { pages: candidate });
          if (utf8ByteLength(JSON.stringify(probe)) > SPOTLIGHT_MAX_PAYLOAD_BYTES) {
            break;
          }
          fitPages.push(opts.pages[i]);
        }
        if (fitPages.length > 0) {
          payload.pages = fitPages;
        }
      }

      return new Promise(function (resolve) {
        if (pendingPdfInkRequests.size === 0) {
          window.addEventListener(NATIVE_PDF_INK_RESULT_EVENT, handleNativePdfInkResult);
        }
        pendingPdfInkRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingPdfInkRequests.delete(requestId);
          if (pendingPdfInkRequests.size === 0) {
            window.removeEventListener(NATIVE_PDF_INK_RESULT_EVENT, handleNativePdfInkResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable', pages: [] });
        }
      });
    },
    openDocumentScanner: function openDocumentScanner(options) {
      if (!capabilities.documentScanner) {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) {
          return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
        }
      } catch {
        return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
      }
      const opts = options && typeof options === 'object' ? options : {};
      const requestId =
        typeof opts.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(opts.requestId)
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
        if (pendingScanRequests.size === 0) {
          window.addEventListener(NATIVE_SCAN_RESULT_EVENT, handleNativeScanResult);
        }
        pendingScanRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingScanRequests.delete(requestId);
          if (pendingScanRequests.size === 0) {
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) {
          return Promise.resolve({ requestId: '', status: 'cancelled', reason: 'unavailable' });
        }
      } catch {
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
        if (pendingLiveTextRequests.size === 0) {
          window.addEventListener(NATIVE_LIVE_TEXT_RESULT_EVENT, handleNativeLiveTextResult);
        }
        pendingLiveTextRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingLiveTextRequests.delete(requestId);
          if (pendingLiveTextRequests.size === 0) {
            window.removeEventListener(NATIVE_LIVE_TEXT_RESULT_EVENT, handleNativeLiveTextResult);
          }
          resolve({ requestId, status: 'cancelled', reason: 'unavailable' });
        }
      });
    },
    setPiPMonitor: function setPiPMonitor(active) {
      if (!capabilities.pipStatusMonitor) return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      post({
        type: 'setPiPMonitor',
        active: Boolean(active),
      });
    },
    syncPiPStatus: function syncPiPStatus(input) {
      if (!capabilities.pipStatusMonitor || !input || typeof input !== 'object') return;
      if (typeof input.activeKind !== 'string' || !PIP_SOURCE_KINDS.has(input.activeKind)) return;
      if (typeof input.phase !== 'string' || !PIP_PHASES.has(input.phase)) return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (!rawServerId || !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) || rawServerId.includes('..')) return;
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      post({ type: 'haptic', style });
    },
    setSwipeBackEnabled: function setSwipeBackEnabled(enabled) {
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      post({ type: 'setSwipeBackEnabled', enabled: Boolean(enabled) });
    },
    setThemeSurface: function setThemeSurface(input) {
      if (!input || typeof input !== 'object') return;
      if (typeof input.surface !== 'string' || !THEME_SURFACES.has(input.surface)) return;
      if (typeof input.backgroundHex !== 'string' || !HEX_COLOR_RE.test(input.backgroundHex)) return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      post({
        type: 'setThemeSurface',
        surface: input.surface,
        backgroundHex: input.backgroundHex.toLowerCase(),
      });
    },
    syncNavState: function syncNavState(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      if (typeof input.routeKind !== 'string' || !NAV_ROUTE_KINDS.has(input.routeKind)) return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : '';
      if (!OPAQUE_ID_RE.test(approvalId)) return;
      post({
        type: 'dismissApprovalBanner',
        approvalId,
      });
    },
    syncVoiceState: function syncVoiceState(input) {
      if (!capabilities.nativeChrome || !input || typeof input !== 'object') return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const active = Boolean(input.active);
      const rawMode = typeof input.mode === 'string' && VOICE_MODES.has(input.mode) ? input.mode : null;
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
        if (typeof role === 'string' && VOICE_CAPTION_ROLES.has(role) && typeof rawText === 'string') {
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const opts = options && typeof options === 'object' ? options : {};
      const payload = { type: 'openAttentionInbox' };
      if (typeof opts.section === 'string' && ATTENTION_INBOX_SECTIONS.has(opts.section)) {
        payload.section = opts.section;
      }
      post(payload);
    },
    openDiffViewer: function openDiffViewer(options) {
      if (!capabilities.diffViewer || !options || typeof options !== 'object') return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
      if (!OPAQUE_ID_RE.test(sessionId)) return;
      const payload = { type: 'openDiffViewer', sessionId };
      if (typeof options.hostId === 'string') {
        const hostId = options.hostId.trim();
        if (hostId) {
          if (!OPAQUE_ID_RE.test(hostId)) return;
          payload.hostId = hostId;
        }
      }
      if (typeof options.initialPath === 'string') {
        const cleanPath = options.initialPath.trim().replace(/\\/g, '/');
        if (cleanPath) {
          if (
            cleanPath.startsWith('/') ||
            /[\x00-\x1f\x7f]/.test(cleanPath) ||
            utf8ByteLength(cleanPath) > 512 ||
            cleanPath.split('/').some(function (seg) {
              return seg === '..';
            })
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
      if (
        typeof options.transport === 'string' &&
        DIFF_VIEWER_TRANSPORTS.has(options.transport)
      ) {
        payload.transport = options.transport;
      }
      post(payload);
    },
    setTerminalTrackpadMode: function setTerminalTrackpadMode(options) {
      if (!capabilities.terminalControls || !options || typeof options !== 'object') return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const collapsed = input.message.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const message = truncateSafeUnicode(collapsed, 120).trim();
      if (!message) return;
      post({
        type: 'showToast',
        kind: input.kind,
        message,
      });
    },
    setWindowTitle: function setWindowTitle(input) {
      if (!input || typeof input !== 'object') return;
      if (typeof input.title !== 'string') return;
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const collapsedTitle = input.title.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      const title = truncateSafeUnicode(collapsedTitle, 80).trim();
      if (!title) return;
      const payload = {
        type: 'setWindowTitle',
        title,
      };
      if (typeof input.subtitle === 'string') {
        const collapsedSub = input.subtitle.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
        const subtitle = truncateSafeUnicode(collapsedSub, 80).trim();
        if (subtitle) {
          payload.subtitle = subtitle;
        }
      }
      post(payload);
    },
    setKeepAwake: function setKeepAwake(active) {
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      post({
        type: 'setKeepAwake',
        active: Boolean(active),
      });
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) {
          return Promise.resolve({
            requestId: '',
            status: 'cancelled',
            annotated: false,
            reason: 'unauthorized_origin',
          });
        }
      } catch {
        return Promise.resolve({
          requestId: '',
          status: 'cancelled',
          annotated: false,
          reason: 'unavailable',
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
      if (dotIdx > 0 && dotIdx < lastSeg.length - 1 && /^[a-z0-9]{1,16}$/i.test(lastSeg.slice(dotIdx + 1))) {
        const extPart = lastSeg.slice(dotIdx);
        const stemPart = truncateSafeUnicode(lastSeg.slice(0, dotIdx), Math.max(1, 200 - extPart.length)).trim();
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
        if (pendingQuickLookRequests.size === 0) {
          window.addEventListener(NATIVE_QUICKLOOK_RESULT_EVENT, handleNativeQuickLookResult);
        }
        pendingQuickLookRequests.set(requestId, resolve);
        if (!post(payload)) {
          pendingQuickLookRequests.delete(requestId);
          if (pendingQuickLookRequests.size === 0) {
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (!rawServerId || !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) || rawServerId.includes('..')) return;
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
      try {
        if (window !== window.top || window.location.origin !== config.allowedOrigin) return;
      } catch {
        return;
      }
      const rawServerId =
        typeof input.serverId === 'string' && input.serverId.trim().length > 0
          ? input.serverId.trim()
          : configuredServerId;
      if (!rawServerId || !/^[A-Za-z0-9_.-]{1,128}$/.test(rawServerId) || rawServerId.includes('..')) return;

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

      // Trim markdown strictly by Unicode code points (binary search) so both
      // raw UTF-8 markdown bytes <= 56 KB and serialized JSON <= 64 KB without
      // ever producing unpaired UTF-16 surrogates.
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
  try {
    Object.defineProperty(window, 'pocketAgentNative', {
      value: bridge,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch {
    window.pocketAgentNative = bridge;
  }
})(typeof __PA_BRIDGE_CONFIG__ === 'object' ? __PA_BRIDGE_CONFIG__ : null);
