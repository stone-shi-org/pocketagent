import {
  PROTOCOL_VERSION,
  ServerMessage,
  WsCloseCode,
  type AgentEvent,
  type AskUserQuestionAnswer,
  type ClientMessage,
  type EffortLevel,
  type PermissionDecision,
  type PermissionRequestEvent,
  type PromptImage,
  type SessionInfo,
  type SessionStatus,
  type TerminalHintKind,
} from '@pocketagent/protocol';
import { DEFAULT_HOST, hostUrl, type HostEndpoint } from './host.js';
import { nativeBridge } from '../native-bridge.js';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/**
 * A close this connection will not retry through (PA-61).
 *
 * `hostId` is what makes it a *per-host* state rather than a global fatal: a
 * lagging backend must render as one unusable host, leaving every other host's
 * connection untouched. `message` is pre-rendered rather than derived by each
 * page, so the two layouts cannot word the same failure differently.
 */
export interface FatalClose {
  readonly reason: 'protocol_mismatch';
  /** The host that closed us — `HostEndpoint.id`. */
  readonly hostId: string;
  /** Ready to render. */
  readonly message: string;
}

/**
 * Turns a protocol-mismatch close into advice that is actually true.
 *
 * The distinction is load-bearing, and getting it wrong is the bug PA-61 was
 * filed over. For the host that *served this bundle*, a skew means the page is
 * stale and reloading genuinely fixes it — the original wording, kept because
 * for a single-host deployment it is still exactly right. For any *other*
 * host, reloading fetches the very same bundle from the very same origin and
 * changes nothing: that host is lagging (or ahead) and must be upgraded, so
 * telling the user to reload would send them round a loop forever. The
 * server's own close reason is quoted when present because it names the
 * version range, which is the only actionable detail in either case.
 */
export function fatalCloseMessage(endpoint: HostEndpoint, serverReason: string): string {
  if (endpoint.basePath === '') {
    return 'This app was updated. Reload the page to reconnect.';
  }
  const detail = serverReason.trim();
  const suffix = detail === '' ? '' : ` (${detail})`;
  return `Host ${endpoint.id} speaks a different protocol version than this app${suffix}. Other hosts are unaffected.`;
}

export interface TerminalConnectionHandlers {
  /** Live output. `seq` has already been de-duplicated and ordered. */
  onOutput?: (data: string, seq: number) => void;
  /**
   * Buffered output delivered on attach. When `truncated` is true the data is
   * NOT contiguous with what was previously rendered, so the caller must clear
   * the screen before writing it. `fromSeq` is the replay start watermark.
   */
  onReplay?: (data: string, truncated: boolean, fromSeq: number) => void;
  onAttached?: (session: SessionInfo) => void;
  onStatus?: (status: SessionStatus, session?: SessionInfo) => void;
  onExit?: (exitCode: number | null, exitSignal: number | null) => void;
  onConnectionState?: (state: ConnectionState) => void;
  onHint?: (hints: TerminalHintKind[]) => void;
  /**
   * The session's grid changed without this client asking. Only meaningful for
   * an adopted pane, whose size the browser mirrors rather than chooses — see
   * `ResizedMessage` in the protocol package, and `TerminalPage`'s handler for
   * why a session that fits its own viewport must ignore this.
   */
  onResized?: (cols: number, rows: number) => void;
  onError?: (code: string, message: string) => void;
  /**
   * A prompt this client sent is waiting for another agent to finish in the
   * same working tree (PA-11), and the follow-up when it is finally sent or
   * cancelled. The message is persisted and never dropped — surfacing it is
   * what stops a typed message looking like it vanished.
   */
  onPromptQueued?: (
    promptId: string,
    position: number,
    treeRoot: string,
    waitingForResume?: boolean,
    failedReason?: string | null,
    text?: string,
  ) => void;
  onPromptReleased?: (promptId: string, reason: 'sent' | 'cancelled') => void;
  /**
   * The server closed the socket for a reason retrying cannot fix (a
   * protocol version skew after this tab's bundle went stale, so far). Distinct
   * from `onError`, which is for a recoverable, server-sent `error` frame —
   * this fires on the close itself and reconnecting stops, since the server
   * would just say the same thing again.
   *
   * Receives a `FatalClose` rather than a bare string since PA-61: with more
   * than one backend the interesting part is *which host* gave up, and the
   * advice differs per host (see `fatalCloseMessage`).
   */
  onFatal?: (fatal: FatalClose) => void;

  // ---- Structured sessions ----
  /** One live agent event, already de-duplicated on `seq`. */
  onAgentEvent?: (event: AgentEvent, seq: number) => void;
  /**
   * Buffered agent events delivered on attach. `truncated` means older events
   * were evicted, so the caller should reset its transcript before applying.
   * `fromSeq` is the replay start watermark (eviction watermark when truncated).
   */
  onAgentReplay?: (events: AgentEvent[], truncated: boolean, fromSeq: number) => void;
  /** Approvals still awaiting an answer at attach time. */
  onPendingPermissions?: (requests: PermissionRequestEvent[]) => void;

  // ---- PA-20 voice input ----
  /** The `voice_mode` toggle's new state — broadcast to every tab attached
   *  to this session, including the one that sent it, so the persistent
   *  "mic is live" indicator never disagrees with the toggle itself. */
  onVoiceModeChanged?: (enabled: boolean) => void;
  /** One chunk of synthesized reply speech (Phase 3), in order. `data`
   *  is empty on the final chunk for a `turnId` — a pure end-of-turn marker. */
  onTtsAudio?: (chunk: {
    turnId: string;
    sentenceSeq: number;
    data: string;
    sampleRateHz: number;
    done: boolean;
  }) => void;
}

export interface TerminalConnectionOptions {
  handlers: TerminalConnectionHandlers;
  /** Which host to talk to. Defaults to the one that served this bundle. */
  endpoint?: HostEndpoint;
  /** Injectable for tests. */
  createSocket?: (url: string) => WebSocket;
  /** Injectable for tests; must return a value in ms. */
  now?: () => number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Deterministic jitter in tests. */
  random?: () => number;
  /** PA-350: How long to wait for a pong/frame after probing an open socket on network change. */
  networkProbeTimeoutMs?: number;
}

const DEFAULT_BASE_DELAY = 500;
const DEFAULT_MAX_DELAY = 15_000;
const DEFAULT_NETWORK_PROBE_TIMEOUT_MS = 2_500;

/**
 * The socket URL for one host (PA-60).
 *
 * Deliberately *relative*, which is what removes the `window.location` read
 * this used to open with: the `WebSocket` constructor resolves a relative URL
 * against the document, deriving `wss:` from `https:` on its own, so the
 * scheme mapping this function used to do by hand is now the browser's job and
 * cannot disagree with the page. That also makes it symmetric with
 * `request()` in `client.ts`, which has always fetched relative `/api/...`
 * paths — one rule for both transports instead of two.
 *
 * With the default host's empty `basePath` the resolved URL is identical to
 * the one the hand-built string produced.
 */
function wsUrl(endpoint: HostEndpoint): string {
  return hostUrl(endpoint, `/api/ws?v=${PROTOCOL_VERSION}`);
}

/**
 * A reconnecting WebSocket bound to one PTY session.
 *
 * The invariant that makes reconnects safe is `lastSeq`: every output frame the
 * client renders advances it, and every attach sends it back as `afterSeq`, so
 * the server replays exactly the gap. Frames at or below `lastSeq` are dropped,
 * which covers the small overlap window between the server snapshotting its
 * buffer and subscribing us to live output.
 */
export class TerminalConnection {
  private socket: WebSocket | null = null;
  private sessionId: string | null = null;
  private lastSeq = 0;
  /**
   * Epoch the current `lastSeq` belongs to. Sent back on attach so the server
   * can tell us to resynchronise if the stream restarted while we were away.
   */
  private epoch: string | null = null;
  private attempt = 0;
  private state: ConnectionState = 'disconnected';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private networkProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubNetworkChange: (() => void) | null = null;
  private closedByUser = false;
  private fatalClosed = false;
  private pendingSize: { cols: number; rows: number; force?: boolean } | null = null;
  /** See `open`'s `peek` option. */
  private peek = false;

  private readonly handlers: TerminalConnectionHandlers;
  private readonly endpoint: HostEndpoint;
  private readonly createSocket: (url: string) => WebSocket;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly random: () => number;
  private readonly networkProbeTimeoutMs: number;

  constructor(options: TerminalConnectionOptions) {
    this.handlers = options.handlers;
    this.endpoint = options.endpoint ?? DEFAULT_HOST;
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.baseDelay = options.baseDelayMs ?? DEFAULT_BASE_DELAY;
    this.maxDelay = options.maxDelayMs ?? DEFAULT_MAX_DELAY;
    this.random = options.random ?? Math.random;
    this.networkProbeTimeoutMs = options.networkProbeTimeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS;
  }

  getState(): ConnectionState {
    return this.state;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  /**
   * Attach to a session, connecting if necessary.
   *
   * `peek: true` is for a background "just watching" attach (a fleet-overview
   * card) — it still gets full replay and live frames, but the server does
   * not count it as a real viewer. See `AttachMessage.peek`'s doc comment.
   */
  open(sessionId: string, size?: { cols: number; rows: number }, opts?: { peek?: boolean }): void {
    if (this.sessionId !== sessionId) {
      // A different session means a different output stream; start from zero.
      this.lastSeq = 0;
      this.epoch = null;
    }
    this.sessionId = sessionId;
    if (size) this.pendingSize = size;
    this.peek = opts?.peek ?? false;
    this.closedByUser = false;
    this.fatalClosed = false;
    this.ensureNetworkListener();
    this.connect();
  }

  private ensureNetworkListener(): void {
    if (this.unsubNetworkChange) return;
    this.unsubNetworkChange = nativeBridge.onNetworkChange((detail) => {
      if (!detail.online) return;
      this.handleNetworkChange();
    });
  }

  private clearNetworkListener(): void {
    this.unsubNetworkChange?.();
    this.unsubNetworkChange = null;
  }

  private clearNetworkProbeTimer(): void {
    if (this.networkProbeTimer !== null) {
      clearTimeout(this.networkProbeTimer);
      this.networkProbeTimer = null;
    }
  }

  /**
   * PA-350: Triggered by native `NWPathMonitor` (`pocketagent:network-change`)
   * when the device recovers connectivity or switches Wi-Fi <-> cellular <-> VPN.
   * Immediately cancels exponential backoff, discards half-open connecting
   * sockets, and probes seemingly-open sockets with `{ type: 'ping' }` so stale
   * WebKit TCP connections re-establish promptly instead of stalling 15-30 s.
   */
  private handleNetworkChange(): void {
    if (this.closedByUser || this.fatalClosed || !this.sessionId) return;
    this.attempt = 0;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
      return;
    }

    if (!this.socket) {
      this.connect();
      return;
    }

    if (this.socket.readyState === 0) {
      this.teardownStaleSocketAndReconnect();
      return;
    }

    if (this.socket.readyState === 1) {
      this.clearNetworkProbeTimer();
      let sent = false;
      try {
        sent = this.send({ type: 'ping' });
      } catch {
        sent = false;
      }
      if (!sent) {
        this.teardownStaleSocketAndReconnect();
        return;
      }
      const probedSocket = this.socket;
      this.networkProbeTimer = setTimeout(() => {
        this.networkProbeTimer = null;
        if (this.closedByUser || this.fatalClosed || this.socket !== probedSocket) return;
        this.teardownStaleSocketAndReconnect();
      }, this.networkProbeTimeoutMs);
    }
  }

  private teardownStaleSocketAndReconnect(): void {
    this.clearNetworkProbeTimer();
    const stale = this.socket;
    this.socket = null;
    if (stale) {
      stale.onopen = null;
      stale.onmessage = null;
      stale.onerror = null;
      stale.onclose = null;
      try {
        stale.close();
      } catch {
        /* already closed or broken */
      }
    }
    this.attempt = 0;
    this.setState('reconnecting');
    this.connect();
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.handlers.onConnectionState?.(state);
  }

  private connect(): void {
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;

    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting');

    let socket: WebSocket;
    try {
      socket = this.createSocket(wsUrl(this.endpoint));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.setState('connected');
      this.sendAttach();
    };

    socket.onmessage = (event: MessageEvent) => {
      this.clearNetworkProbeTimer();
      this.handleMessage(event.data);
    };

    socket.onerror = () => {
      // `onclose` always follows; reconnect scheduling lives there.
    };

    socket.onclose = (event: CloseEvent) => {
      this.clearNetworkProbeTimer();
      this.socket = null;
      if (this.closedByUser) {
        this.setState('disconnected');
        return;
      }
      // A version skew is permanent until this tab reloads — the server will
      // reject the next attempt with the exact same close code, so retrying
      // is just "Reconnecting…" forever with no way out. Stop and say so,
      // rather than let this look identical to a transient drop.
      if (event.code === WsCloseCode.PROTOCOL_MISMATCH) {
        this.fatalClosed = true;
        this.clearNetworkListener();
        this.setState('disconnected');
        this.handlers.onFatal?.({
          reason: 'protocol_mismatch',
          hostId: this.endpoint.id,
          message: fatalCloseMessage(this.endpoint, event.reason ?? ''),
        });
        return;
      }
      this.scheduleReconnect();
    };
  }

  private sendAttach(): void {
    if (!this.sessionId) return;
    const message: ClientMessage = {
      type: 'attach',
      sessionId: this.sessionId,
      afterSeq: this.lastSeq,
      ...(this.epoch !== null ? { epoch: this.epoch } : {}),
      ...(this.pendingSize ?? {}),
      ...(this.peek ? { peek: true } : {}),
    };
    this.send(message);
  }

  private handleMessage(raw: unknown): void {
    if (typeof raw !== 'string') return;

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }

    // The server is trusted, but validating anyway means a protocol skew shows
    // up as a dropped frame rather than a crashed terminal.
    const parsed = ServerMessage.safeParse(json);
    if (!parsed.success) return;
    const message = parsed.data;

    switch (message.type) {
      case 'attached': {
        const { replay, agentReplay } = message;
        const epochChanged = message.session.epoch !== null && message.session.epoch !== this.epoch;
        if (epochChanged) {
          // New stream: sequence numbers from the old one are meaningless.
          this.epoch = message.session.epoch;
          this.lastSeq = 0;
        }
        // Size the terminal to the session's real grid before writing any
        // replayed bytes into it. An adopted pane's `onAttached` handler
        // resizes xterm.js synchronously to match the pane's actual size;
        // doing that after `onReplay` has already written buffered output
        // (very likely to include a full-screen redraw, since adoption
        // targets a pane that may already have something like vim running)
        // parses that stream against the wrong grid dimensions, and a later
        // resize cannot repair cells that already landed in the wrong place.
        this.handlers.onAttached?.(message.session);
        if (agentReplay) {
          if (agentReplay.events.length > 0 || agentReplay.truncated) {
            this.handlers.onAgentReplay?.(
              agentReplay.events.map((e) => e.event),
              agentReplay.truncated,
              agentReplay.fromSeq,
            );
          }
          this.lastSeq = Math.max(this.lastSeq, agentReplay.toSeq);
        } else {
          if (replay.data.length > 0 || replay.truncated) {
            this.handlers.onReplay?.(replay.data, replay.truncated, replay.fromSeq);
          }
          this.lastSeq = Math.max(this.lastSeq, replay.toSeq);
        }
        if (message.pendingPermissions) {
          this.handlers.onPendingPermissions?.(
            message.pendingPermissions.filter(
              (e): e is PermissionRequestEvent => e.kind === 'permission_request',
            ),
          );
        }
        break;
      }
      case 'output': {
        if (message.seq <= this.lastSeq) return; // duplicate from the attach overlap
        this.lastSeq = message.seq;
        this.handlers.onOutput?.(message.data, message.seq);
        break;
      }
      case 'agent_event': {
        if (message.seq <= this.lastSeq) return; // duplicate from the attach overlap
        this.lastSeq = message.seq;
        this.handlers.onAgentEvent?.(message.event, message.seq);
        break;
      }
      case 'status':
        this.handlers.onStatus?.(message.status, message.session);
        break;
      case 'exit':
        this.handlers.onExit?.(message.exitCode, message.exitSignal);
        break;
      case 'hint':
        this.handlers.onHint?.(message.hints);
        break;
      case 'resized':
        this.handlers.onResized?.(message.cols, message.rows);
        break;
      case 'prompt_queued':
        this.handlers.onPromptQueued?.(
          message.promptId,
          message.position,
          message.treeRoot,
          message.waitingForResume,
          message.failedReason,
          message.text,
        );
        break;
      case 'prompt_released':
        this.handlers.onPromptReleased?.(message.promptId, message.reason);
        break;
      case 'error':
        this.handlers.onError?.(message.code, message.message);
        break;
      case 'voice_mode_changed':
        this.handlers.onVoiceModeChanged?.(message.enabled);
        break;
      case 'tts_audio':
        this.handlers.onTtsAudio?.({
          turnId: message.turnId,
          sentenceSeq: message.sentenceSeq,
          data: message.data,
          sampleRateHz: message.sampleRateHz,
          done: message.done,
        });
        break;
      case 'pong':
        break;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;

    // Exponential backoff with full jitter, so a server restart does not get a
    // synchronised stampede from every open tab.
    const exponential = Math.min(this.maxDelay, this.baseDelay * 2 ** this.attempt);
    const delay = Math.round(exponential / 2 + this.random() * (exponential / 2));
    this.attempt++;
    this.setState('reconnecting');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(message: ClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  /**
   * Send raw keystrokes. Returns false when offline — keystrokes are dropped
   * rather than queued, because replaying stale input into a live terminal
   * minutes later is dangerous.
   */
  sendInput(data: string): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'input', sessionId: this.sessionId, data });
  }

  /**
   * `force` is the wire-level opt-in the server requires before it will
   * apply `cols`/`rows` to an adopted session (see `ResizeMessage.force`'s
   * doc comment) — pass `true` only for the "Fit to this screen anyway"
   * path. Remembered alongside the size itself so a reconnect's `attach`
   * (which resends `pendingSize`) carries the same opt-in rather than
   * silently downgrading to a plain, ignored resize.
   */
  sendResize(cols: number, rows: number, force?: boolean): boolean {
    if (!this.sessionId) return false;
    this.pendingSize = { cols, rows, ...(force ? { force } : {}) };
    return this.send({ type: 'resize', sessionId: this.sessionId, cols, rows, ...(force ? { force } : {}) });
  }

  sendSignal(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGQUIT' | 'SIGKILL'): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'signal', sessionId: this.sessionId, signal });
  }

  /** Send a conversational turn to a structured session. */
  sendPrompt(text: string, image?: PromptImage, attachments?: string[]): boolean {
    if (!this.sessionId) return false;
    return this.send({
      type: 'prompt',
      sessionId: this.sessionId,
      text,
      ...(image ? { image } : {}),
      // PA-136: ids from `POST /api/attachments`; the server lands the files
      // and appends their paths before the prompt reaches the agent.
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
  }

  /**
   * Invoke a PocketAgent-handled ("local") slash command on the server (PA-232).
   *
   * Distinct from `sendPrompt`: bypasses the working-tree prompt queue and
   * never produces a `user_prompt` or model turn — the server resolves it via
   * its local command registry and emits `command_output` (or `notice`).
   */
  sendLocalCommand(name: string, args = ''): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'local_command', sessionId: this.sessionId, name, args });
  }

  /**
   * Cancel a queued prompt, or send it anyway.
   *
   * `force` is the one override of the directory queue in the whole app, and it
   * lives here on purpose: a human is present to own the consequence.
   */
  sendQueuedPromptAction(promptId: string, action: 'cancel' | 'force'): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'queued_prompt', sessionId: this.sessionId, promptId, action });
  }

  /** Answer a pending approval. `answer` carries the choice for a question-shaped tool. */
  sendPermission(
    requestId: string,
    decision: PermissionDecision,
    message?: string,
    answer?: AskUserQuestionAnswer,
  ): boolean {
    if (!this.sessionId) return false;
    return this.send({
      type: 'permission',
      sessionId: this.sessionId,
      requestId,
      decision,
      ...(message ? { message } : {}),
      ...(answer ? { answer } : {}),
    });
  }

  /** Stop the current turn at the next safe point. */
  sendInterrupt(): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'interrupt', sessionId: this.sessionId });
  }

  /** PA-83 #3/#4: silence the talk-back only — unlike `sendInterrupt`, the
   *  agent's turn keeps running untouched. */
  sendStopSpeech(): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'stop_speech', sessionId: this.sessionId });
  }

  /** Toggle live-listen/talk-back mode (PA-20 Phase 2). The server rejects
   *  this outright when live-stt isn't configured or the session isn't
   *  structured; either way the reply comes back as `voice_mode_changed`. */
  sendVoiceMode(enabled: boolean): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'voice_mode', sessionId: this.sessionId, enabled });
  }

  /** Switch a structured session's model. Takes effect on its next prompt. */
  sendModel(model: string): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'model', sessionId: this.sessionId, model });
  }

  /**
   * Switch the effort level the current model applies. Takes effect on its
   * next prompt. `null` resets to the model's own default.
   */
  sendEffort(effort: EffortLevel | null): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'effort', sessionId: this.sessionId, effort });
  }

  /** Switch a structured session's operating mode live (e.g. agy's `default`/`plan`/`accept-edits`/`auto`). */
  sendMode(mode: string): boolean {
    if (!this.sessionId) return false;
    return this.send({ type: 'mode', sessionId: this.sessionId, mode });
  }

  /** Detach and stop reconnecting. The server-side PTY keeps running. */
  close(): void {
    this.closedByUser = true;
    this.clearNetworkListener();
    this.clearNetworkProbeTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      if (this.sessionId && this.socket.readyState === 1) {
        this.send({ type: 'detach', sessionId: this.sessionId });
      }
      this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
    this.setState('disconnected');
  }
}

/**
 * Watches one finished conversation for removal (PA-40 round 3).
 *
 * `ChatPreviewPage` has no session to hand `TerminalConnection` — it reads a
 * finished chat's transcript once, over plain HTTP, and has no PTY or agent
 * process to attach to at all. Without something on the wire, that tab never
 * learned that its own chat's "Remove from list" (clicked on the same
 * sidebar row it was opened from) had fired: `POST /api/chats/remove` used
 * to touch nothing this tab was listening to when the chat had no live
 * session, or one this tab had never `attach`ed to. This is deliberately a
 * separate, much smaller class rather than a mode bolted onto
 * `TerminalConnection`: there is no replay, no sequence number, no buffered
 * output to reconcile on reconnect — only "tell me once if this goes away."
 */
export class ConversationWatchConnection {
  private socket: WebSocket | null = null;
  private conversationId: string | null = null;
  private closedByUser = false;
  private fatalClosed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private networkProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubNetworkChange: (() => void) | null = null;
  private attempt = 0;

  private readonly onRemoved: (conversationId: string) => void;
  private readonly onFatal?: (fatal: FatalClose) => void;
  private readonly endpoint: HostEndpoint;
  private readonly createSocket: (url: string) => WebSocket;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly random: () => number;
  private readonly networkProbeTimeoutMs: number;

  constructor(options: {
    onRemoved: (conversationId: string) => void;
    /**
     * Same contract as `TerminalConnection`'s: a close retrying cannot fix.
     * Optional because the only caller so far (`ChatPreviewPage`) has no
     * connection UI of its own — but the *reconnect* must stop either way,
     * which is why this is handled even with no handler attached.
     */
    onFatal?: (fatal: FatalClose) => void;
    /** Which host to talk to. Defaults to the one that served this bundle. */
    endpoint?: HostEndpoint;
    createSocket?: (url: string) => WebSocket;
    baseDelayMs?: number;
    maxDelayMs?: number;
    random?: () => number;
    networkProbeTimeoutMs?: number;
  }) {
    this.onRemoved = options.onRemoved;
    this.onFatal = options.onFatal;
    this.endpoint = options.endpoint ?? DEFAULT_HOST;
    this.createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.baseDelay = options.baseDelayMs ?? DEFAULT_BASE_DELAY;
    this.maxDelay = options.maxDelayMs ?? DEFAULT_MAX_DELAY;
    this.random = options.random ?? Math.random;
    this.networkProbeTimeoutMs = options.networkProbeTimeoutMs ?? DEFAULT_NETWORK_PROBE_TIMEOUT_MS;
  }

  /** Start watching, connecting if necessary. */
  open(conversationId: string): void {
    this.conversationId = conversationId;
    this.closedByUser = false;
    this.fatalClosed = false;
    if (!this.unsubNetworkChange) {
      this.unsubNetworkChange = nativeBridge.onNetworkChange((detail) => {
        if (!detail.online) return;
        this.handleNetworkChange();
      });
    }
    this.connect();
  }

  private clearNetworkProbeTimer(): void {
    if (this.networkProbeTimer !== null) {
      clearTimeout(this.networkProbeTimer);
      this.networkProbeTimer = null;
    }
  }

  private handleNetworkChange(): void {
    if (this.closedByUser || this.fatalClosed || !this.conversationId) return;
    this.attempt = 0;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
      return;
    }
    if (!this.socket) {
      this.connect();
      return;
    }
    if (this.socket.readyState === 0) {
      this.teardownStaleSocketAndReconnect();
      return;
    }
    if (this.socket.readyState === 1) {
      this.clearNetworkProbeTimer();
      let sent = false;
      try {
        this.send({ type: 'ping' });
        sent = true;
      } catch {
        sent = false;
      }
      if (!sent) {
        this.teardownStaleSocketAndReconnect();
        return;
      }
      const probedSocket = this.socket;
      this.networkProbeTimer = setTimeout(() => {
        this.networkProbeTimer = null;
        if (this.closedByUser || this.fatalClosed || this.socket !== probedSocket) return;
        this.teardownStaleSocketAndReconnect();
      }, this.networkProbeTimeoutMs);
    }
  }

  private teardownStaleSocketAndReconnect(): void {
    this.clearNetworkProbeTimer();
    const stale = this.socket;
    this.socket = null;
    if (stale) {
      stale.onopen = null;
      stale.onmessage = null;
      stale.onerror = null;
      stale.onclose = null;
      try {
        stale.close();
      } catch {
        /* already closed */
      }
    }
    this.attempt = 0;
    this.connect();
  }

  private connect(): void {
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;

    let socket: WebSocket;
    try {
      socket = this.createSocket(wsUrl(this.endpoint));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      if (!this.conversationId) return;
      this.send({ type: 'watch_conversation', conversationId: this.conversationId });
    };

    socket.onmessage = (event: MessageEvent) => {
      this.clearNetworkProbeTimer();
      if (typeof event.data !== 'string') return;
      let json: unknown;
      try {
        json = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = ServerMessage.safeParse(json);
      if (!parsed.success) return;
      if (parsed.data.type === 'chat_removed' && parsed.data.conversationId === this.conversationId) {
        this.onRemoved(parsed.data.conversationId);
      }
    };

    socket.onerror = () => {
      // `onclose` always follows; reconnect scheduling lives there.
    };

    socket.onclose = (event: CloseEvent) => {
      this.clearNetworkProbeTimer();
      this.socket = null;
      if (this.closedByUser) return;
      // Pre-existing bug, fixed under PA-61: this branch was missing entirely,
      // so a bundle whose version the server refuses reconnected forever on a
      // backoff — the exact failure `TerminalConnection`'s own fatal branch was
      // added to prevent, and invisible here because a chat preview has no
      // connection indicator. Version skew being the steady state behind a Hub
      // turns that from a rare post-deploy blip into a permanent spin.
      if (event.code === WsCloseCode.PROTOCOL_MISMATCH) {
        this.fatalClosed = true;
        this.unsubNetworkChange?.();
        this.unsubNetworkChange = null;
        this.onFatal?.({
          reason: 'protocol_mismatch',
          hostId: this.endpoint.id,
          message: fatalCloseMessage(this.endpoint, event.reason ?? ''),
        });
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    // Same full-jitter backoff as `TerminalConnection`, so a server restart
    // does not get a synchronised stampede from every open preview tab.
    const exponential = Math.min(this.maxDelay, this.baseDelay * 2 ** this.attempt);
    const delay = Math.round(exponential / 2 + this.random() * (exponential / 2));
    this.attempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private send(message: ClientMessage): void {
    if (!this.socket || this.socket.readyState !== 1) return;
    this.socket.send(JSON.stringify(message));
  }

  /** Stop watching. Nothing on the server side needed this to have happened. */
  close(): void {
    this.closedByUser = true;
    this.unsubNetworkChange?.();
    this.unsubNetworkChange = null;
    this.clearNetworkProbeTimer();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      if (this.conversationId && this.socket.readyState === 1) {
        this.send({ type: 'unwatch_conversation', conversationId: this.conversationId });
      }
      this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
  }
}
