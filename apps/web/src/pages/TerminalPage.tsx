import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectInfo, SessionInfo, SessionStatus, TerminalHintKind } from '@pocketagent/protocol';
import { isTerminalStatus } from '@pocketagent/protocol';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { ApiError } from '../api/client.js';
import { TerminalConnection, type ConnectionState } from '../api/ws-client.js';
import { createTerminal } from '../terminal/create-terminal.js';
import { MobileKeyBar, ctrlSequence } from '../components/MobileKeyBar.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { SessionDiffDialog } from '../components/SessionDiffDialog.js';
import { ConnectionBadge, StatusBadge } from '../components/StatusBadge.js';
import {
  DisclosureDrawer,
  DisclosurePillButton,
  type DisclosureItem,
} from '../components/TopbarDisclosureBadge.js';
import { Icon } from '../components/Icon.js';
import {
  mergeSessionGitMeta,
  resolveSessionGitContext,
  SessionHeaderSubtitle,
} from '../components/SessionHeaderSubtitle.js';
import { notifyIdle, ensureNotificationPermission } from '../agent/notifications.js';
import { getTakeOverSizePref, setTakeOverSizePref } from '../agent/adopted-size-prefs.js';
import {
  dismissTruncationNotice,
  truncationNoticeKey,
  wasTruncationNoticeDismissed,
} from '../agent/truncation-notice-pref.js';
import {
  extractTmuxSessionName,
  isMissingAdoptTargetError,
  RecreateShellDialog,
} from '../components/RecreateShellDialog.js';
import { useHostApi, useHostEndpoint, useHubHostId } from '../hosts/HostContext.js';
import { useVisualViewportBox } from '../hooks/useVisualViewportBox.js';
import { computeCursorScrollTop } from '../terminal/viewport.js';
import {
  resolveInitialTerminalFontSize,
  setTerminalFontSize,
  stepTerminalFontSize,
} from '../agent/terminal-font-pref.js';
import {
  clearActiveWindowContextTitle,
  reportActiveWindowContextTitle,
} from '../agent/window-title.js';
import {
  acquireNativeKeepAwake,
  consumePendingDiffAskAgent,
  isNativeApp,
  nativeBridge,
  peekPendingDiffAskAgent,
  resolveNativeTerminalSequence,
  subscribeDiffAskAgent,
} from '../native-bridge.js';
import {
  deliverTerminalDiffPrompt,
  type TerminalDiffPromptNotice,
} from '../agent/terminal-diff-prompt.js';
import { copyText } from '../agent/clipboard.js';

interface Props {
  sessionId: string;
  onBack: () => void;
  onApiError: (error: unknown) => void;
  /** Navigates to a newly created session — see `reattach` below. */
  onResumed: (sessionId: string) => void;
  /** False while hidden in an inactive DesktopShell tab so visualViewport listeners stay dormant. */
  active?: boolean;
  /** PA-314: Desktop host project slice from `useHostFleet` (zero extra network requests). */
  projects?: readonly ProjectInfo[] | null;
  /** Optional `SessionInfo` already fetched by `SessionRoute` (also used by SSR tests). */
  initialSession?: SessionInfo;
}

const RESIZE_DEBOUNCE_MS = 150;
const TERMINAL_TRUNCATION_NOTICE = 'Older output was dropped from the server buffer.';

/**
 * Whether this pane's "fit to this screen anyway" opt-in was already made on
 * an earlier visit (see `adopted-size-prefs.ts`).
 *
 * Module scope, and shared by *every* path that learns a session's identity,
 * because there is more than one: the WebSocket's `onAttached` and the REST
 * metadata fetch that deliberately runs ahead of it. Only the former used to
 * consult the preference, so between mount and attach `session.adopted` was
 * already true while `takeOverSize` was still its initial `false` — the notice
 * (and the `fixed-grid` sizing it explains) appeared for a choice the user had
 * already made, then vanished the moment the socket attached.
 */
function hasStoredTakeOver(info: SessionInfo): boolean {
  return info.adopted && !!info.adoptTargetId && getTakeOverSizePref(info.adoptTargetId);
}

export function TerminalPage({
  sessionId,
  onBack,
  onApiError,
  onResumed,
  active = true,
  projects,
  initialSession,
}: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  const [coarse] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches,
  );
  const vvBox = useVisualViewportBox(coarse && active);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const connRef = useRef<TerminalConnection | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  /**
   * PA-40: see `AgentPage`'s identical ref for why this is set just before
   * the request fires rather than after it resolves, and why it distinguishes
   * "this tab's own Stop/Detach button did this" from "a different tab/view
   * did" for the `terminated` error code.
   */
  const stoppedHereRef = useRef(false);

  const [session, setSession] = useState<SessionInfo | null>(() =>
    initialSession && initialSession.id === sessionId ? initialSession : null,
  );
  const [status, setStatus] = useState<SessionStatus>(() =>
    initialSession && initialSession.id === sessionId ? initialSession.status : 'starting',
  );
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [notice, setNotice] = useState<string | null>(null);
  const truncatedFromSeqRef = useRef<number | null>(null);
  const [hints, setHints] = useState<TerminalHintKind[]>([]);
  const [ctrlActive, setCtrlActive] = useState(false);
  const [showDisclosures, setShowDisclosures] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  useEffect(() => {
    setDiffOpen(false);
  }, [sessionId]);
  const [fatal, setFatal] = useState<string | null>(null);
  // PA-36: narrower than `fatal` on purpose — see `AgentPage`'s identical
  // state for why a protocol-mismatch fatal must not auto-close the tab.
  const [missing, setMissing] = useState(false);
  /**
   * An adopted pane shares its grid with whoever else is attached, so we must
   * not push our own dimensions at it — that would resize their terminal.
   */
  const adoptedRef = useRef(false);
  /**
   * Whether `onAttached` has fired at least once for this mount. `adoptedRef`
   * defaults to `false`, indistinguishable from "confirmed not adopted" —
   * but xterm.js can fire `onResize` before that first server round trip
   * completes (the font-load re-`fit()` in `createTerminal` in particular:
   * it resolves whenever `document.fonts.ready` does, on its own clock,
   * independent of the WebSocket handshake). Without this gate, that early
   * resize reads `adoptedRef.current` while it is still just the initial
   * value, not a real answer, and — for a session that turns out to *be*
   * adopted — sends the browser's own guessed-at, pre-font-metrics size to
   * the server before anything has said "don't". Confirmed against a real
   * tmux server as the mechanism behind "reattaching sometimes duplicates
   * the shell prompt dozens of times": that early resize lands on a shared
   * pane and forces every other attached client (including a real terminal
   * on someone's desktop) through a resize-triggered redraw, which a prompt
   * with its own `precmd`/`SIGWINCH` handling reprints from scratch. Once
   * this is `true`, `adoptedRef.current` is a real answer and safe to act on.
   */
  const knowsAdoptedRef = useRef(false);
  const [takeOverSize, setTakeOverSize] = useState(() =>
    initialSession && initialSession.id === sessionId ? hasStoredTakeOver(initialSession) : false,
  );
  /**
   * Whether the server has confirmed an attach for the session currently being
   * shown. The REST metadata fetch below deliberately runs ahead of the socket,
   * so `session` alone says nothing about whether we are actually attached —
   * and the adopted-pane notice speaks in the present tense ("Attached to your
   * own tmux pane at N×M") about a size read from the database row, which
   * `reconcileAdoptedSize` can have moved on from since. Claiming a stale size
   * as the current one is the same failure the `resized` frame exists to
   * prevent, so the notice waits for a real answer.
   */
  const [hasAttached, setHasAttached] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [reattaching, setReattaching] = useState(false);
  const [keepAwake, setKeepAwake] = useState(false);
  const [trackpadEnabled, setTrackpadEnabled] = useState(false);
  const [undeliveredDiffPrompt, setUndeliveredDiffPrompt] =
    useState<TerminalDiffPromptNotice | null>(null);
  const [recreatePrompt, setRecreatePrompt] = useState<{
    sessionName: string;
    cwd: string;
    cwdLabel: string;
  } | null>(null);

  const ctrlActiveRef = useRef(false);
  ctrlActiveRef.current = ctrlActive;
  const activeRef = useRef(active);
  activeRef.current = active;

  // PA-335: Keep native iOS inputAssistantItem suppression aligned with active
  // tab visibility, and route hardware keyboard shortcuts (`Esc`, `Ctrl+C/D/Z/L/R`,
  // `Cmd+K`) into xterm.js when this terminal is active.
  useEffect(() => {
    if (!active) {
      nativeBridge.setTerminalFocused(false);
      return;
    }
    const textarea = termRef.current?.textarea;
    if (textarea && typeof document !== 'undefined' && document.activeElement === textarea) {
      nativeBridge.setTerminalFocused(true);
    }
    return nativeBridge.onNativeKey((detail, event) => {
      if (event.defaultPrevented) return;
      const term = termRef.current;
      const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      if (activeEl && activeEl !== term?.textarea) {
        const tag = activeEl.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          activeEl.isContentEditable ||
          activeEl.closest?.('[role="dialog"]')
        ) {
          return;
        }
      }
      if (detail.metaKey && !detail.ctrlKey && !detail.altKey && !detail.shiftKey && detail.key.toLowerCase() === 'k') {
        if (term) {
          term.clear();
          event.preventDefault();
        }
        return;
      }
      const seq = resolveNativeTerminalSequence(detail);
      if (seq && connRef.current) {
        const isTouchSource = detail.source === 'macro' || detail.source === 'trackpad';
        const wasFocused = Boolean(
          term?.textarea && typeof document !== 'undefined' && document.activeElement === term.textarea,
        );
        connRef.current.sendInput(seq);
        // Touch macros and trackpad slides should not raise the soft keyboard if dismissed.
        if (!isTouchSource || wasFocused) {
          term?.focus();
        }
        event.preventDefault();
      }
    });
  }, [active]);

  // ---- Terminal + connection lifecycle -------------------------------------
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Switching sessions within one mount reuses this state, so a previous
    // session's confirmed attach must not vouch for the incoming one.
    setHasAttached(false);

    const bundle = createTerminal(host);
    termRef.current = bundle.term;
    fitRef.current = bundle.fit;

    setNotice(null);
    setUndeliveredDiffPrompt(null);
    truncatedFromSeqRef.current = null;

    // Plain closure variable, not a ref: every handler below is recreated
    // together whenever this effect re-runs, so they always see the latest
    // write here without the staleness a `session` state read would have
    // inside this same closure.
    let latestTitle: string | null = null;
    // True while `bundle.term.write()` is still processing a *replay* chunk
    // (scrollback sent on attach), as opposed to live output. xterm.js
    // auto-answers terminal capability queries it decodes in anything it is
    // given to parse — Device Attributes (`CSI c` / `CSI > c`), the ones a
    // shell prompt or tmux itself issues at startup to detect terminal
    // features — regardless of whether that byte came from a genuinely live
    // stream or from replayed history. A query baked into old scrollback is
    // stale; nothing is still waiting on its answer, but xterm.js cannot
    // tell the difference and answers anyway via `onData`, same as a real
    // keystroke — and unlike a real keystroke, nothing consumes it, so it
    // lands as literal garbage on whatever is reading the pane right now.
    // Since this replays on every attach, the garbage reappeared every time
    // the page was opened. Only *live* queries get answered; see the
    // `onData` handler below.
    let replaying = false;

    /**
     * Point the local grid at an adopted pane's real size.
     *
     * Shared by the attach path and the server-pushed `resized` path so the
     * two cannot drift: an adopted pane is mirrored, never fitted, and both
     * routes have to apply the same rule and the same `lastSizeRef` bookkeeping
     * (which is what keeps `applyFit`'s change-detection honest).
     *
     * The `term.resize` below re-enters xterm.js's own `onResize`, but that
     * handler declines to send anything back for a mirrored pane, so this does
     * not echo a size at the server.
     */
    const mirrorAdoptedGrid = (cols: number, rows: number): void => {
      bundle.term.resize(cols, rows);
      lastSizeRef.current = { cols, rows };
    };

    const connection = new TerminalConnection({
      // Bound to this pane's own host — see `AgentPage` for why.
      endpoint,
      handlers: {
        onConnectionState: setConnection,

        onReplay: (data, truncated, fromSeq) => {
          if (truncated) {
            // Not contiguous with what is on screen: a partial ANSI stream would
            // corrupt the display, so start from a clean slate.
            bundle.term.reset();
            truncatedFromSeqRef.current = fromSeq;
            if (!wasTruncationNoticeDismissed(truncationNoticeKey(endpoint.id, sessionId), fromSeq)) {
              setNotice(TERMINAL_TRUNCATION_NOTICE);
            }
          }
          replaying = true;
          bundle.term.write(data, () => {
            replaying = false;
          });
        },

        onOutput: (data) => {
          bundle.term.write(data);
        },

        onAttached: (info) => {
          latestTitle = info.title;
          setSession((prev) => mergeSessionGitMeta(prev, info));
          setStatus(info.status);
          setFatal(null);
          setMissing(false);
          adoptedRef.current = info.adopted;
          knowsAdoptedRef.current = true;
          setHasAttached(true);
          // Already decided "fit to this screen anyway" for this exact pane
          // before — on an earlier visit, or a previous attach that this one
          // superseded (see `adopted-size-prefs.ts`). Apply that now, before
          // deciding below whether to mirror the pane's real grid, so the
          // notice explaining the tradeoff does not reappear for a choice
          // that was already made.
          if (hasStoredTakeOver(info)) {
            takeOverSizeRef.current = true;
            setTakeOverSize(true);
          }
          if (info.adopted && !takeOverSizeRef.current) {
            // Mirror the pane's real grid instead of fitting the viewport. The
            // byte stream tmux sends (status line, splits, any full-screen TUI
            // inside) is laid out for that exact width/height; shrinking the
            // local xterm.js grid to a phone-sized container while replaying
            // it produces exactly the corrupted redraws — cursor moves and
            // background fills landing on the wrong cells — that "fit to this
            // screen anyway" exists to opt out of.
            mirrorAdoptedGrid(info.cols, info.rows);
          } else {
            // Adopt whatever size the browser actually has, right now.
            queueMicrotask(() => applyFit(true));
          }
        },

        onStatus: (next, info) => {
          setStatus(next);
          if (info) {
            latestTitle = info.title;
            setSession((prev) => mergeSessionGitMeta(prev, info));
          }
        },

        /**
         * The pane's grid changed underneath us — tmux's shared window
         * followed some other client and the server's adopted-size
         * reconciliation resized the real PTY to match (see `ResizedMessage`).
         *
         * Only a mirrored pane acts on this. A session that fits its own
         * viewport owns its size, and so does an adopted one the user took
         * over with "fit to this screen anyway"; re-mirroring either would
         * fight `applyFit` and hand the size back to whoever else is attached.
         */
        onResized: (cols, rows) => {
          if (!adoptedRef.current || takeOverSizeRef.current) return;
          mirrorAdoptedGrid(cols, rows);
          // Keep the "attached at N×M" notice truthful; it is read straight
          // off `session`, which otherwise still holds the attach-time size.
          setSession((prev) => (prev ? { ...prev, cols, rows } : prev));
        },

        onExit: (exitCode, exitSignal) => {
          setStatus((prev) => (isTerminalStatus(prev) ? prev : 'exited'));
          setNotice(
            exitSignal
              ? `Process terminated by signal ${exitSignal}.`
              : `Process exited with code ${exitCode ?? 0}.`,
          );
        },

        onHint: (nextHints) => {
          setHints(nextHints);
          if (nextHints.includes('idle')) {
            // Same tab-hidden gate the approval alert uses on the structured
            // side; a fully detached client is covered by the server's own
            // push instead. `checkIdle` on the server only emits this once
            // per quiet stretch, so this does not fire on every poll.
            void notifyIdle(latestTitle ?? 'Session', sessionId, endpoint.id);
          }
        },

        onError: (code, message) => {
          if (code === 'not_found') {
            setFatal(message);
            setMissing(true);
          } else if (code === 'terminated') {
            if (stoppedHereRef.current) {
              // This tab's own Stop/Detach button caused this; ignore the
              // echo and let the ordinary `exit` event drive the UI below.
              stoppedHereRef.current = false;
            } else {
              setFatal(message);
              setMissing(true);
            }
          } else if (code === 'session_ended') setNotice(message);
        },

        // Only the message is rendered; `FatalClose`'s `hostId` matters to the
        // host list, not to a page already scoped to one session's host.
        onFatal: (f) => setFatal(f.message),
      },
    });
    connRef.current = connection;

    const inputDisposable = bundle.term.onData((data) => {
      // Not a real keystroke — xterm.js's own automatic reply to a terminal
      // capability query it just decoded out of replayed scrollback. See
      // `replaying`'s doc comment above for why this must not be forwarded.
      if (replaying) return;
      let payload = data;
      if (ctrlActiveRef.current) {
        const mapped = ctrlSequence(data);
        if (mapped) payload = mapped;
        setCtrlActive(false);
      }
      connection.sendInput(payload);
    });

    // Full-screen TUIs request the size; answer with the real one — unless this
    // is someone else's pane, in which case we are a guest and stay quiet. Also
    // stays quiet before the first `onAttached` — see `knowsAdoptedRef`'s doc
    // comment — since `adoptedRef.current` is not yet a real answer.
    const resizeDisposable = bundle.term.onResize(({ cols, rows }) => {
      lastSizeRef.current = { cols, rows };
      if (knowsAdoptedRef.current && (!adoptedRef.current || takeOverSizeRef.current)) {
        // `force` tells the server this is the deliberate "take over" opt-in
        // for an adopted pane, not this client's own guess — see
        // `ResizeMessage.force`'s doc comment. Harmless to send unconditionally
        // for a non-adopted session, which the server never checks it for.
        connection.sendResize(cols, rows, takeOverSizeRef.current);
      }
    });

    connection.open(sessionId);
    void ensureNotificationPermission();

    const textarea = bundle.term.textarea;
    const onTermFocus = (): void => {
      if (activeRef.current) nativeBridge.setTerminalFocused(true);
    };
    const onTermBlur = (): void => {
      nativeBridge.setTerminalFocused(false);
    };
    textarea?.addEventListener('focus', onTermFocus);
    textarea?.addEventListener('blur', onTermBlur);
    if (textarea && activeRef.current && document.activeElement === textarea) {
      nativeBridge.setTerminalFocused(true);
    }

    return () => {
      textarea?.removeEventListener('focus', onTermFocus);
      textarea?.removeEventListener('blur', onTermBlur);
      nativeBridge.setTerminalFocused(false);
      inputDisposable.dispose();
      resizeDisposable.dispose();
      connection.close();
      bundle.dispose();
      connRef.current = null;
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sessionId]);

  // ---- Metadata (title, workspace) even before the socket attaches ---------
  const initialSessionRef = useRef(initialSession);
  initialSessionRef.current = initialSession;
  useEffect(() => {
    const seed = initialSessionRef.current;
    if (seed && seed.id === sessionId) {
      if (hasStoredTakeOver(seed)) {
        takeOverSizeRef.current = true;
        setTakeOverSize(true);
      }
      return;
    }
    let cancelled = false;
    api
      .getSession(sessionId)
      .then((info) => {
        if (cancelled) return;
        setSession(info);
        setStatus(info.status);
        // This runs *before* the socket attaches and is enough on its own to
        // satisfy the adopted-pane notice's `session?.adopted` condition, so
        // the stored opt-in has to be honoured here too — not only in
        // `onAttached`. See `hasStoredTakeOver`.
        if (hasStoredTakeOver(info)) {
          takeOverSizeRef.current = true;
          setTakeOverSize(true);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        if (err instanceof ApiError && err.status === 404) {
          setFatal('This session no longer exists.');
          setMissing(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, api, onApiError]);

  // PA-36: same auto-close as `AgentPage`'s identical effect — closes this
  // tab (desktop) or navigates back to the list (phone) as soon as the
  // session is confirmed gone, with no manual click required.
  useEffect(() => {
    if (missing) onBack();
  }, [missing, onBack]);

  const takeOverSizeRef = useRef(false);
  takeOverSizeRef.current = takeOverSize;

  // PA-350: Report active terminal title for iPad Stage Manager / App Switcher
  // window metadata (strict no-op in regular browsers).
  useEffect(() => {
    const scopeKey = `session:${sessionId}`;
    if (!active || !session?.title) return;
    reportActiveWindowContextTitle({
      scopeKey,
      title: session.title,
      subtitle: session.workspaceLabel ?? null,
    });
    return () => {
      clearActiveWindowContextTitle(scopeKey);
    };
  }, [active, sessionId, session?.title, session?.workspaceLabel]);

  // PA-350: Release opt-in Keep Awake automatically on disconnect, exit,
  // tab switch, or unmount.
  const keepAwakeAlive = !isTerminalStatus(status);
  useEffect(() => {
    if (!keepAwake || !active || !keepAwakeAlive || connection !== 'connected') return;
    return acquireNativeKeepAwake();
  }, [keepAwake, active, keepAwakeAlive, connection]);

  // PA-362: Opt-in native Touch Trackpad Mode — enabled strictly while this
  // PTY terminal is active & connected, always reset on unmount/disconnect.
  useEffect(() => {
    if (!nativeBridge.capabilities.terminalControls) return;
    const shouldEnable = trackpadEnabled && active && keepAwakeAlive && connection === 'connected';
    nativeBridge.setTerminalTrackpadMode({ enabled: shouldEnable });
    return () => {
      nativeBridge.setTerminalTrackpadMode({ enabled: false });
    };
  }, [trackpadEnabled, active, keepAwakeAlive, connection]);

  // ---- Responsive sizing ---------------------------------------------------
  const applyFit = useCallback((force = false) => {
    const fit = fitRef.current;
    const term = termRef.current;
    const conn = connRef.current;
    if (!fit || !term || !conn) return;

    // A fixed-grid adopted pane (see onAttached) keeps the real pane's
    // dimensions; refitting it to the container on every window/orientation
    // resize would undo that and scramble the next full-screen redraw.
    if (adoptedRef.current && !takeOverSizeRef.current) return;

    const wasAtBottom = term.buffer.active.viewportY >= term.buffer.active.baseY - 1;
    try {
      fit.fit();
    } catch {
      return;
    }
    if (wasAtBottom) {
      term.scrollToBottom();
    }

    const { cols, rows } = term;
    const last = lastSizeRef.current;
    // Only talk to the server when the grid actually changed. Rotating a phone
    // fires a burst of events that would otherwise become a resize storm.
    if (!force && cols === last.cols && rows === last.rows) return;
    lastSizeRef.current = { cols, rows };
    // See `knowsAdoptedRef`'s doc comment: before the first `onAttached`,
    // `adoptedRef.current` is not yet a real answer, so this must stay quiet
    // rather than guess "not adopted" and push a size at what might turn out
    // to be someone else's shared pane.
    if (knowsAdoptedRef.current && (!adoptedRef.current || takeOverSizeRef.current)) {
      // Second argument is the wire-level opt-in `ResizeMessage.force` — an
      // unrelated "force" from this function's own `force` parameter above
      // (that one means "resend even if unchanged"; this one means "yes,
      // really resize a pane I do not own").
      conn.sendResize(cols, rows, takeOverSizeRef.current);
    }
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => applyFit(), RESIZE_DEBOUNCE_MS);
    };

    const observer = new ResizeObserver(schedule);
    if (hostRef.current) observer.observe(hostRef.current);

    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    // visualViewport fires when the soft keyboard opens/closes on iOS.
    window.visualViewport?.addEventListener('resize', schedule);

    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
    };
  }, [applyFit]);

  // PA-362: Deliver "Ask Agent about this line" diff references into this PTY
  // terminal via safe bracketed paste (`\x1b[200~ ... \x1b[201~`, zero newlines
  // or control characters — NEVER auto-submits). If the session is exited, never
  // send input or claim success; surface an explicit Copy fallback notice.
  const deliverPendingDiffPrompt = useCallback(
    (incoming?: ReturnType<typeof peekPendingDiffAskAgent>) => {
      if (!nativeBridge.capabilities.diffViewer) return;
      const candidate = incoming ?? peekPendingDiffAskAgent(sessionId, hubHostId);
      const aliveNow = !isTerminalStatus(status);
      deliverTerminalDiffPrompt({
        sessionId,
        hubHostId,
        active,
        alive: aliveNow,
        connection,
        canSendInput: connRef.current !== null,
        candidate,
        consumePending: () => consumePendingDiffAskAgent(sessionId, hubHostId),
        sendInput: (bracketedPaste) => {
          const term = termRef.current;
          const wasFocused = Boolean(
            term?.textarea &&
              typeof document !== 'undefined' &&
              document.activeElement === term.textarea,
          );
          connRef.current?.sendInput(bracketedPaste);
          if (wasFocused) {
            term?.focus();
          }
        },
        onInserted: ({ location }) => {
          setUndeliveredDiffPrompt(null);
          setNotice(`Inserted diff reference (${location}) into terminal input (not sent).`);
          nativeBridge.haptic('success');
          nativeBridge.showToast({
            kind: 'success',
            message: 'Inserted into terminal (not sent)',
          });
        },
        onUnavailable: (info) => {
          setUndeliveredDiffPrompt(info);
          nativeBridge.haptic('warning');
        },
      });
    },
    [sessionId, hubHostId, active, status, connection],
  );

  useEffect(() => {
    if (!nativeBridge.capabilities.diffViewer) return;
    deliverPendingDiffPrompt();
    return subscribeDiffAskAgent((detail) => {
      deliverPendingDiffPrompt(detail);
    });
  }, [deliverPendingDiffPrompt]);

  // PA-350: Native iOS/iPadOS terminal pinch-to-zoom (`pocketagent:terminal-zoom`).
  // Steps xterm.js font size in discrete 1 pt increments, persists via
  // `terminal-font-pref.ts`, and re-fits the grid. Strict no-op in browsers.
  useEffect(() => {
    if (!active) return;
    return nativeBridge.onTerminalZoom((detail) => {
      const term = termRef.current;
      if (!term) return;
      const current =
        typeof term.options.fontSize === 'number' && Number.isFinite(term.options.fontSize)
          ? term.options.fontSize
          : resolveInitialTerminalFontSize();
      const next = stepTerminalFontSize(current, detail.delta);
      if (next === current) return;
      term.options.fontSize = next;
      setTerminalFontSize(next);
      applyFit(true);
    });
  }, [active, applyFit]);

  // ---- Actions -------------------------------------------------------------
  const sendRaw = useCallback((data: string, opts?: { fromTouch?: boolean }) => {
    const term = termRef.current;
    const wasFocused = Boolean(term?.textarea && document.activeElement === term.textarea);
    connRef.current?.sendInput(data);
    // Keep focus on desktop clicks and whenever the terminal already had focus,
    // but on touch do not force-raise the soft keyboard if the user dismissed it.
    if (!opts?.fromTouch || wasFocused) {
      term?.focus();
    }
  }, []);

  const terminate = useCallback(async () => {
    setStopping(true);
    stoppedHereRef.current = true;
    try {
      await api.deleteSession(sessionId);
    } catch (err) {
      stoppedHereRef.current = false;
      onApiError(err);
    } finally {
      setStopping(false);
      setConfirmingStop(false);
    }
  }, [sessionId, onApiError]);

  /**
   * Re-attach to the tmux pane this session adopted, without going back
   * through the Shell dialog's picker. `adoptTargetId` is the pane's own
   * stable id (see `SessionInfo.adoptTargetId`'s doc comment): the new
   * session this creates shares it with the one that just died here, so the
   * home screen's grouping (`representativeSessions` in `projects/index.ts`)
   * collapses the two into one chat instead of piling up a duplicate.
   */
  const reattach = useCallback(async () => {
    if (!session?.adoptTargetId) return;
    setReattaching(true);
    try {
      const created = await api.createSession({
        agent: session.agent,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        transport: 'terminal',
        adoptTargetId: session.adoptTargetId,
      });
      onResumed(created.id);
    } catch (err) {
      if (isMissingAdoptTargetError(err)) {
        setRecreatePrompt({
          sessionName: extractTmuxSessionName(session),
          cwd: session.cwd,
          cwdLabel: session.workspaceLabel,
        });
      } else {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not re-attach to that tmux session.');
      }
    } finally {
      setReattaching(false);
    }
  }, [session, onApiError, onResumed]);

  const recreateAndAttach = useCallback(async () => {
    if (!session || !recreatePrompt) return;
    const sessionName = recreatePrompt.sessionName;
    const cwd = recreatePrompt.cwd;
    let target = (await api.listAdoptable(true)).targets.find((t) => t.sessionName === sessionName);
    if (!target) {
      try {
        target = await api.createAdoptableSession(sessionName, cwd);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          target = (await api.listAdoptable(true)).targets.find((t) => t.sessionName === sessionName);
        }
        if (!target) throw err;
      }
    }
    const created = await api.createSession({
      agent: 'shell',
      cwd: target.cwd,
      cols: target.cols,
      rows: target.rows,
      transport: 'terminal',
      adoptTargetId: target.id,
    });
    setRecreatePrompt(null);
    onResumed(created.id);
  }, [session, recreatePrompt, onResumed]);

  const alive = !isTerminalStatus(status);
  const inputDisabled = !alive || connection !== 'connected';

  /**
   * True while this view is mirroring an adopted pane's grid instead of fitting
   * the viewport. Drives both the explanatory notice and the `fixed-grid`
   * sizing, from one expression, so the two cannot disagree about which mode
   * the terminal is in — and gated on `hasAttached` because until the server
   * answers, `applyFit` is still fitting the viewport (`adoptedRef` defaults to
   * false), so claiming a fixed grid then would describe the wrong mode.
   */
  const mirroringAdoptedPane = hasAttached && session?.adopted === true && !takeOverSize;

  const disclosures = useMemo<DisclosureItem[]>(() => {
    const items: DisclosureItem[] = [];
    if (session?.skipPermissionsEnabled) {
      items.push({
        id: 'auto-approve',
        variant: 'danger',
        icon: 'shield',
        label: 'Auto-approve',
        detail: 'Approvals are bypassed for this session — tool calls run unattended.',
      });
    }
    if (session?.providerDisclosure) {
      items.push({
        id: 'provider-disclosure',
        variant: 'warn',
        icon: 'info',
        label: 'Notice',
        detail: session.providerDisclosure,
      });
    }
    return items;
  }, [session?.skipPermissionsEnabled, session?.providerDisclosure]);

  useEffect(() => {
    setShowDisclosures(false);
  }, [sessionId]);

  useEffect(() => {
    if (disclosures.length === 0) setShowDisclosures(false);
  }, [disclosures.length]);

  // When the soft keyboard shrinks the visual viewport on a mirrored (adopted)
  // tmux pane, we must not resize tmux — instead scroll the fixed-grid host so
  // the active cursor row stays visible right above the keybar immediately,
  // before the user even types a character.
  useLayoutEffect(() => {
    if (!vvBox || !mirroringAdoptedPane) return;
    const host = hostRef.current;
    const term = termRef.current;
    if (!host || !term) return;
    const screen = host.querySelector<HTMLElement>('.xterm-screen');
    const nextScrollTop = computeCursorScrollTop({
      cursorY: term.buffer.active.cursorY,
      rows: term.rows,
      screenHeight: screen?.offsetHeight ?? host.scrollHeight,
      scrollTop: host.scrollTop,
      clientHeight: host.clientHeight,
    });
    if (nextScrollTop !== null) {
      host.scrollTop = nextScrollTop;
    }
  }, [vvBox, mirroringAdoptedPane]);

  const gitContext = useMemo(
    () => resolveSessionGitContext(session, projects),
    [session, projects],
  );
  const titleTooltip = session
    ? gitContext === null && session.workspaceLabel
      ? `${session.title} · ${session.workspaceLabel}`
      : session.title
    : undefined;

  const disclosuresDrawerId = `terminal-disclosures-${sessionId}`;

  return (
    <div
      className="terminal-page terminal-page--pty"
      style={
        vvBox
          ? {
              position: 'fixed',
              left: 0,
              right: 0,
              top: vvBox.top,
              height: vvBox.height,
              overflow: 'hidden',
            }
          : undefined
      }
    >
      <header className="topbar">
        <button type="button" className="round-btn" onClick={onBack} aria-label="Back to sessions">
          <Icon name="chevron-left" size={20} />
        </button>
        <div className="title">
          <strong title={titleTooltip}>{session?.title ?? sessionId}</strong>
          <SessionHeaderSubtitle session={session} git={gitContext} />
        </div>
        <DisclosurePillButton
          items={disclosures}
          open={showDisclosures}
          onToggle={() => setShowDisclosures((v) => !v)}
          drawerId={disclosuresDrawerId}
        />
        <div className="row" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
          <ConnectionBadge state={connection} />
          <StatusBadge status={status} />
        </div>
        {isNativeApp() && nativeBridge.capabilities.terminalControls && alive && (
          <button
            type="button"
            className={`icon-btn${trackpadEnabled ? ' active' : ''}`}
            aria-pressed={trackpadEnabled}
            aria-label={trackpadEnabled ? 'Disable touch trackpad mode' : 'Enable touch trackpad mode'}
            title={
              trackpadEnabled
                ? 'Touch Trackpad active: slide to send cursor/scroll keys'
                : 'Enable one-finger Touch Trackpad cursor & scroll mode'
            }
            onClick={() => {
              nativeBridge.haptic('selection');
              setTrackpadEnabled((v) => !v);
            }}
          >
            {trackpadEnabled ? 'Pad ON' : 'Pad'}
          </button>
        )}
        <button
          type="button"
          className={`icon-btn${diffOpen ? ' active' : ''}`}
          aria-expanded={!nativeBridge.capabilities.diffViewer ? diffOpen : undefined}
          aria-label={
            nativeBridge.capabilities.diffViewer
              ? 'Open native Git Diff viewer'
              : 'Open Git Diff viewer'
          }
          title="Review working-tree Git Diff"
          onClick={() => {
            if (nativeBridge.capabilities.diffViewer) {
              nativeBridge.haptic('light');
              nativeBridge.openDiffViewer({
                sessionId,
                ...(hubHostId ? { hostId: hubHostId } : {}),
                kind: 'session',
                transport: 'terminal',
              });
            } else {
              setDiffOpen(true);
            }
          }}
        >
          Diff
        </button>
        {isNativeApp() && alive && (
          <button
            type="button"
            className={`icon-btn${keepAwake ? ' active' : ''}`}
            aria-pressed={keepAwake}
            aria-label={keepAwake ? 'Disable keep screen awake' : 'Keep screen awake'}
            title={keepAwake ? 'Screen kept awake while connected' : 'Keep screen awake while connected'}
            onClick={() => {
              nativeBridge.haptic('selection');
              setKeepAwake((v) => !v);
            }}
          >
            {keepAwake ? 'Awake' : 'Wake'}
          </button>
        )}
        {alive && (
          <button type="button" className="danger icon-btn" onClick={() => setConfirmingStop(true)}>
            {session?.adopted ? 'Detach' : 'Stop'}
          </button>
        )}
        {/* The tmux pane behind a detached/killed shell chat is usually still
            there — offer to rejoin it right where the status badge shows
            "Killed", instead of only from the Shell dialog's picker or the
            (easy to miss) button buried in the project tree. */}
        {!alive && session?.adoptTargetId && (
          <button type="button" className="icon-btn" onClick={() => void reattach()} disabled={reattaching}>
            {reattaching ? 'Re-attaching…' : 'Re-attach'}
          </button>
        )}
      </header>

      <DisclosureDrawer
        id={disclosuresDrawerId}
        items={disclosures}
        open={showDisclosures}
        onClose={() => setShowDisclosures(false)}
      />

      {fatal && <div className="notice">{fatal}</div>}

      {!fatal && undeliveredDiffPrompt && (
        <div className="notice exited" role="status">
          <span>{undeliveredDiffPrompt.reason}</span>{' '}
          <button
            type="button"
            className="inline-link"
            onClick={() => {
              void copyText(undeliveredDiffPrompt.text).then((copied) => {
                if (copied) {
                  setUndeliveredDiffPrompt(null);
                  setNotice(`Copied diff reference (${undeliveredDiffPrompt.location}) to clipboard.`);
                  nativeBridge.haptic('success');
                  nativeBridge.showToast({
                    kind: 'clipboard',
                    message: 'Copied diff reference',
                  });
                } else {
                  setNotice('Could not access clipboard.');
                }
              });
            }}
          >
            Copy reference
          </button>{' '}
          <button
            type="button"
            className="inline-link"
            onClick={() => setUndeliveredDiffPrompt(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {!fatal && notice && (
        <div
          className={`notice ${alive ? '' : 'exited'}`}
          onClick={() => {
            if (notice === TERMINAL_TRUNCATION_NOTICE && truncatedFromSeqRef.current !== null) {
              dismissTruncationNotice(
                truncationNoticeKey(endpoint.id, sessionId),
                truncatedFromSeqRef.current,
              );
            }
            setNotice(null);
          }}
          role="status"
        >
          {notice} <span style={{ opacity: 0.7 }}>(tap to dismiss)</span>
        </div>
      )}

      {!fatal && !notice && connection === 'reconnecting' && (
        <div className="notice" role="status">
          Reconnecting… output will resume where it left off.
        </div>
      )}

      {!fatal && !notice && connection === 'connected' && hints.includes('possible_approval_prompt') && (
        <div className="notice" role="status">
          The agent may be waiting for your approval. Read the terminal and answer it yourself.
        </div>
      )}

      {mirroringAdoptedPane && session && (
        <div className="notice" role="status">
          Attached to your own tmux pane at {session.cols}×{session.rows}. Not resizing it —
          that would resize your terminal too.{' '}
          <button
            type="button"
            className="inline-link"
            onClick={() => {
              // Set the ref synchronously too: applyFit reads it immediately,
              // before this render's state update would otherwise land.
              takeOverSizeRef.current = true;
              setTakeOverSize(true);
              // Remembered by pane, not by this session id, so re-attaching
              // to the same pane later (a new session id every time — see
              // `adopted-size-prefs.ts`) does not ask again.
              if (session.adoptTargetId) setTakeOverSizePref(session.adoptTargetId);
              applyFit(true);
            }}
          >
            Fit to this screen anyway
          </button>
        </div>
      )}

      <div className={`terminal-host${mirroringAdoptedPane ? ' fixed-grid' : ''}`} ref={hostRef} />

      <MobileKeyBar
        onSend={sendRaw}
        ctrlActive={ctrlActive}
        onToggleCtrl={() => setCtrlActive((v) => !v)}
        disabled={inputDisabled}
      />

      {diffOpen && !nativeBridge.capabilities.diffViewer && (
        <SessionDiffDialog sessionId={sessionId} onClose={() => setDiffOpen(false)} />
      )}

      {confirmingStop && (
        <ConfirmDialog
          title={session?.adopted ? 'Detach from tmux session?' : 'Terminate this session?'}
          body={
            session?.adopted
              ? 'The terminal client will detach. Your tmux session will remain running.'
              : 'The running process will be stopped.'
          }
          confirmLabel={
            stopping
              ? session?.adopted
                ? 'Detaching…'
                : 'Stopping…'
              : session?.adopted
                ? 'Detach'
                : 'Terminate'
          }
          busy={stopping}
          onConfirm={() => void terminate()}
          onCancel={() => setConfirmingStop(false)}
        />
      )}

      {recreatePrompt && (
        <RecreateShellDialog
          sessionName={recreatePrompt.sessionName}
          cwd={recreatePrompt.cwd}
          cwdLabel={recreatePrompt.cwdLabel}
          onClose={() => setRecreatePrompt(null)}
          onConfirm={recreateAndAttach}
        />
      )}
    </div>
  );
}
