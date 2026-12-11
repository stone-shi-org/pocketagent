import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
import { scopedCommandOrPlain } from './systemd-scope.js';
import type { ExitListener, ProcessBackend, ProcessHandle, ProcessSpec } from './types.js';

const execFileAsync = promisify(execFile);

/** Prefix for tmux session names we own. Anything else is left alone. */
const SESSION_PREFIX = 'pocketagent-';

/** How often we look for panes whose process has exited. One call covers all. */
const POLL_INTERVAL_MS = 1000;

/** Lines of tmux scrollback replayed into the buffer when re-adopting. */
const RECOVER_SCROLLBACK_LINES = 2000;

/**
 * Server-scoped user option written by `ensureServer` and read back to decide
 * whether the tmux server on our socket is still one *we* configured.
 *
 * A tmux user option (`@`-prefixed) is the only kind tmux will store for us
 * without interpreting it, and it lives on the server, so it disappears
 * exactly when the server does — which is the event we need to detect.
 */
const CONFIG_MARKER_OPTION = '@pocketagent-config';

/** Reattach attempts allowed before a rapidly-failing client is given up on. */
const REATTACH_BUDGET = 3;

/**
 * How long a tmux client must survive for its death to count as an isolated
 * incident rather than part of a respawn loop. See `TmuxProcessHandle`'s
 * `reattachBudget`.
 */
const REATTACH_BUDGET_RESET_MS = 60_000;

export interface TmuxBackendOptions {
  /** tmux executable. */
  bin?: string;
  /** Private socket name, so we never touch the user's own tmux server. */
  socket?: string;
  /** Base environment for the tmux server. Must already be sanitized. */
  serverEnv?: Record<string, string>;
  logger?: { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };
  /**
   * When set, the one tmux invocation that starts the server (see
   * `ensureServer`) runs inside a transient `systemd-run --user --scope`
   * unit under this slice instead of as a direct child of this process.
   *
   * The server is deliberately long-lived — that's the entire point of this
   * backend — but cgroup membership is inherited on fork and nothing ever
   * moves a process out of one, so without this the daemon (and every agent,
   * shell, or stray process anyone forks inside it for as long as the
   * machine stays up) is billed to this service's own cgroup forever, across
   * every future restart. `systemd-run` places it under the user's systemd
   * instance instead, where it belongs.
   *
   * Off by default: this requires a running systemd `--user` manager for
   * whichever user runs this process, which tests and non-systemd hosts
   * don't have. Every tmux call *after* this one just talks to the already-
   * running daemon over its socket and needs no such wrapping.
   */
  sessionScopeSlice?: string;
  /**
   * Override for `REATTACH_BUDGET_RESET_MS`. Injectable so a test can exercise
   * the budget reset without waiting a real minute for it; production has no
   * reason to set this.
   */
  reattachBudgetResetMs?: number;
}

interface PaneState {
  dead: boolean;
  deadStatus: number | null;
  panePid: number | null;
}

export function tmuxSessionName(sessionId: string): string {
  return `${SESSION_PREFIX}${sessionId}`;
}

export function sessionIdFromTmuxName(name: string): string | null {
  return name.startsWith(SESSION_PREFIX) ? name.slice(SESSION_PREFIX.length) : null;
}

class TmuxProcessHandle implements ProcessHandle {
  private client: IPty | null = null;
  private dataListeners: ((data: string) => void)[] = [];
  private exitListeners: ExitListener[] = [];
  /** Output produced before a listener attached (recovered scrollback). */
  private pending: string[] = [];
  private finished = false;
  private detached = false;
  /**
   * Reattach attempts left before giving up.
   *
   * This is a *rate* limit, not a lifetime quota: it exists to stop a tight
   * respawn loop when a client dies the instant it is spawned, and
   * `tryReattach` refunds it in full whenever the client that just died had
   * been up for `REATTACH_BUDGET_RESET_MS`. Without that refund the three
   * attempts were all a session ever got — three unrelated client deaths
   * spread across days of uptime and output stopped permanently, with the
   * pane still alive, the poller still reporting it healthy, and nothing said
   * to anyone.
   */
  private reattachBudget = REATTACH_BUDGET;
  /**
   * When the current client was spawned, for the refund rule above. 0 until
   * the first `attachClient`.
   */
  private lastAttachAt = 0;
  /**
   * Size to attach (or reattach) at. Kept up to date by `resize()` so that a
   * client respawned by `tryReattach()` after an unexpected exit comes back
   * at the size we actually want, not some other default. Without this, a
   * respawned client and the shared tmux window it drags along (`window-size
   * latest`) would silently stick at whatever `spawnAttachClient` happens to
   * hardcode, permanently out of sync with what the browser is rendering.
   */
  private cols: number;
  private rows: number;

  panePid: number | null = null;

  constructor(
    private readonly backend: TmuxBackend,
    readonly externalId: string,
    cols: number,
    rows: number,
  ) {
    this.cols = cols;
    this.rows = rows;
  }

  get pid(): number | null {
    return this.panePid;
  }

  /** Push output as if it had come from the pane. Used to seed scrollback. */
  emitData(data: string): void {
    if (data.length === 0) return;
    if (this.dataListeners.length === 0) this.pending.push(data);
    else for (const listener of this.dataListeners) listener(data);
  }

  attachClient(client: IPty): void {
    this.client = client;
    this.lastAttachAt = Date.now();
    client.onData((data) => this.emitData(data));
    client.onExit(() => {
      this.client = null;
      if (this.finished || this.detached) return;
      // The tmux client died but the pane may well be fine (someone ran
      // `tmux kill-client`, or the client crashed). Reattach so output keeps
      // flowing; the poller is what decides the process is actually gone.
      void this.tryReattach();
    });
  }

  private async tryReattach(): Promise<void> {
    if (this.finished || this.detached) return;

    // A client that stayed up is evidence this is not a respawn loop, so the
    // budget goes back to full — see `reattachBudget`'s doc comment.
    if (
      this.lastAttachAt > 0 &&
      Date.now() - this.lastAttachAt >= this.backend.reattachBudgetResetMs
    ) {
      this.reattachBudget = REATTACH_BUDGET;
    }

    if (this.reattachBudget <= 0) {
      // Terminal for this session's output, so it must not be silent. The pane
      // itself is probably fine — the poller is still watching it and will
      // report a real exit if there is one — but nothing is reading it now.
      this.backend.warn(
        { tmuxSession: this.externalId },
        'giving up reattaching to tmux session after repeated client failures; ' +
          'its output has stopped, though the pane may still be alive',
      );
      return;
    }
    this.reattachBudget--;
    await new Promise((r) => setTimeout(r, 250));
    if (this.finished || this.detached) return;
    if (!(await this.backend.hasSession(this.externalId))) return;
    try {
      // Spawn at our last known size, not spawnAttachClient's own default —
      // see `cols`/`rows`'s doc comment above.
      this.attachClient(this.backend.spawnAttachClient(this.externalId, this.cols, this.rows));
    } catch {
      // The poller will report the exit if the session is really gone.
    }
  }

  write(data: string): void {
    this.client?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    try {
      // Resizing our tmux client resizes the window, because the server runs
      // with `window-size latest`.
      this.client?.resize(cols, rows);
    } catch {
      /* client went away */
    }
  }

  kill(signal: NodeJS.Signals): void {
    if (this.panePid === null) {
      void this.backend.killSession(this.externalId);
      return;
    }
    try {
      // Signal the pane's process, not our local tmux client.
      process.kill(this.panePid, signal);
    } catch {
      /* already gone */
    }
  }

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
    if (this.pending.length > 0) {
      const queued = this.pending.join('');
      this.pending = [];
      listener(queued);
    }
  }

  onExit(listener: ExitListener): void {
    this.exitListeners.push(listener);
  }

  /** Called by the backend poller. */
  reportExit(exitCode: number | null, signal: number | null): void {
    if (this.finished) return;
    this.finished = true;
    this.closeClient();
    for (const listener of this.exitListeners) listener(exitCode, signal);
    void this.backend.killSession(this.externalId);
  }

  private closeClient(): void {
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    try {
      client.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }

  /**
   * Drop our local tmux client. The tmux server keeps the pane running, which
   * is the entire reason this backend exists.
   */
  detach(): void {
    this.detached = true;
    this.closeClient();
  }

  isFinished(): boolean {
    return this.finished;
  }
}

/**
 * Runs each agent inside its own tmux session on a private socket.
 *
 * The tmux server is a separate, long-lived process, so restarting or crashing
 * PocketAgent leaves the agents running; on the next boot we re-attach and
 * carry on.
 *
 * The socket is private (`-L`) and the config is skipped (`-f /dev/null`) so we
 * neither depend on nor disturb the user's own tmux setup, and so a stray
 * `.tmux.conf` cannot rebind keys out from under an agent.
 */
export class TmuxBackend implements ProcessBackend {
  readonly id = 'tmux' as const;
  readonly displayName = 'tmux';
  readonly survivesServerRestart = true;

  private readonly bin: string;
  private readonly socket: string;
  private readonly serverEnv: Record<string, string>;
  private readonly logger: TmuxBackendOptions['logger'];
  private readonly sessionScopeSlice: string | null;
  /** See `TmuxBackendOptions.reattachBudgetResetMs`. */
  readonly reattachBudgetResetMs: number;

  private readonly handles = new Map<string, TmuxProcessHandle>();
  private poller: NodeJS.Timeout | null = null;
  private serverReady = false;
  /**
   * Value written to `CONFIG_MARKER_OPTION` by `ensureServer`, unique to this
   * backend instance.
   *
   * Deliberately not a constant: a server still carrying a *previous*
   * PocketAgent process's marker gets reconfigured rather than trusted, since
   * its options were set by a build whose expectations we cannot inspect. That
   * costs one extra tmux call the first time each process touches the server.
   */
  private readonly configMarker = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  constructor(options: TmuxBackendOptions = {}) {
    this.bin = options.bin ?? 'tmux';
    this.socket = options.socket ?? 'pocketagent';
    this.serverEnv = options.serverEnv ?? {};
    this.logger = options.logger;
    this.sessionScopeSlice = options.sessionScopeSlice ?? null;
    this.reattachBudgetResetMs = options.reattachBudgetResetMs ?? REATTACH_BUDGET_RESET_MS;
  }

  /** Surface a handle-level warning through the backend's own logger. */
  warn(o: object, m: string): void {
    this.logger?.warn(o, m);
  }

  private socketArgs(): string[] {
    return ['-L', this.socket, '-f', '/dev/null'];
  }

  /** Run a tmux command. Arguments are passed as argv — never through a shell. */
  private async tmux(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(this.bin, [...this.socketArgs(), ...args], {
      env: this.serverEnv,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  /**
   * Runs the single tmux invocation responsible for creating the server if
   * it doesn't already exist (see `ensureServer`). When `sessionScopeSlice`
   * is set, wraps it in `systemd-run --user --scope` so the daemon tmux
   * forks off lands in that scope's cgroup rather than this process's own —
   * see `TmuxBackendOptions.sessionScopeSlice` for why that matters. A no-op
   * reconnect to an already-running server (the common case across restarts)
   * still goes through the wrapper harmlessly; it only matters the first
   * time a given server actually gets created.
   */
  private async startServer(args: string[]): Promise<string> {
    if (!this.sessionScopeSlice) return this.tmux(args);
    const scoped = scopedCommandOrPlain(this.sessionScopeSlice, this.bin, [...this.socketArgs(), ...args], {
      pathEnv: this.serverEnv.PATH ?? process.env.PATH,
      warn: (o, m) => this.logger?.warn(o, m),
    });
    const { stdout } = await execFileAsync(scoped.file, scoped.args, {
      env: this.serverEnv,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  private async tmuxOk(args: string[]): Promise<boolean> {
    try {
      await this.tmux(args);
      return true;
    } catch {
      return false;
    }
  }

  async checkAvailable(): Promise<{ available: boolean; reason?: string }> {
    if (process.platform === 'win32') {
      return {
        available: false,
        reason: 'Process backend "tmux" is not supported on Windows — no tmux on Windows. Use POCKETAGENT_BACKEND=direct.',
      };
    }
    try {
      const { stdout } = await execFileAsync(this.bin, ['-V'], { env: this.serverEnv });
      return { available: true, reason: stdout.trim() };
    } catch {
      return {
        available: false,
        reason: `"${this.bin}" was not found on PATH. Install tmux or set POCKETAGENT_BACKEND=direct.`,
      };
    }
  }

  /**
   * True when the server on our socket is still the one this instance
   * configured, decided by reading back `CONFIG_MARKER_OPTION`.
   *
   * `show-options` does not start a server when none is running (the same
   * property `listRecoverable` relies on), so probing with it cannot
   * accidentally create an *unconfigured* server — and, importantly, cannot
   * create one outside the `systemd-run` scope that `startServer` exists to
   * put it in.
   */
  private async serverIsOurs(): Promise<boolean> {
    try {
      const stdout = await this.tmux(['show-options', '-gqv', CONFIG_MARKER_OPTION]);
      return stdout.trim() === this.configMarker;
    } catch {
      // No server on this socket at all.
      return false;
    }
  }

  /**
   * Start the tmux server (if needed) and apply our options.
   *
   * These are set in a single chained command on a possibly-empty server so
   * there is no window in which a session could be created without them —
   * `prefix None` in particular, because a tmux server with the default prefix
   * would swallow every Ctrl-B the agent should have received.
   *
   * `serverReady` alone used to gate this, and it was a one-way latch nothing
   * ever invalidated. If the tmux server died while this process kept running
   * — `tmux kill-server`, an OOM kill, the user's systemd session ending —
   * every later `start()` skipped straight past this and let `new-session`
   * implicitly bring up a *default* server: `prefix` back to Ctrl-B, stealing
   * the keystroke this whole block exists to protect, and `remain-on-exit off`,
   * which drops the pane before the poller can read an exit status so every
   * agent thereafter reports "vanished" instead of its real exit code. The
   * marker check makes the latch verify rather than assume, at the cost of one
   * cheap tmux call per session start.
   */
  private async ensureServer(): Promise<void> {
    if (this.serverReady && (await this.serverIsOurs())) return;
    this.serverReady = false;
    await this.startServer([
      'start-server',
      ';',
      'set-option', '-g', 'exit-empty', 'off',
      ';',
      // No prefix key: every keystroke belongs to the agent, not to tmux.
      'set-option', '-g', 'prefix', 'None',
      ';',
      'set-option', '-g', 'prefix2', 'None',
      ';',
      'set-option', '-g', 'status', 'off',
      ';',
      // Do not let an attaching client's environment bleed into new panes.
      'set-option', '-g', 'update-environment', '',
      ';',
      'set-option', '-g', 'default-terminal', 'screen-256color',
      ';',
      // xterm.js does truecolor; tell tmux the outer terminal can take it.
      'set-option', '-ga', 'terminal-features', ',*:RGB',
      ';',
      // Size the window to the most recent client instead of the smallest, so a
      // phone attaching does not shrink a desktop's view permanently.
      'set-option', '-wg', 'window-size', 'latest',
      ';',
      // Keep the pane after its process exits, just long enough for the poller
      // to read the real exit status.
      'set-option', '-wg', 'remain-on-exit', 'on',
      ';',
      'set-option', '-wg', 'history-limit', String(RECOVER_SCROLLBACK_LINES * 2),
      ';',
      // Last in the chain, and in the same chain, so the marker cannot outlive
      // the options it vouches for: a failure partway through leaves it unset
      // and the next `ensureServer` reconfigures from scratch.
      'set-option', '-g', CONFIG_MARKER_OPTION, this.configMarker,
    ]);
    this.serverReady = true;
  }

  async hasSession(name: string): Promise<boolean> {
    return this.tmuxOk(['has-session', '-t', `=${name}`]);
  }

  async killSession(name: string): Promise<void> {
    await this.tmuxOk(['kill-session', '-t', `=${name}`]);
  }

  /**
   * Spawn a local tmux client attached to `name`, inside a PTY we control.
   *
   * `cols`/`rows` must be the size we actually want, not a placeholder: the
   * server runs with `window-size latest`, so whatever size *this* client
   * reports at attach time becomes the shared window size every other
   * viewer (including whichever full-screen TUI is running in the pane)
   * sees redrawn to. Attaching at a wrong size and correcting it with a
   * second `resize()` call a moment later used to force a real shrink-then-
   * grow of the window right as a session started — exactly the kind of
   * race that corrupts a `top`/`btop` alternate-screen redraw.
   */
  spawnAttachClient(name: string, cols: number, rows: number): IPty {
    return pty.spawn(this.bin, [...this.socketArgs(), 'attach-session', '-t', `=${name}`], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: process.cwd(),
      env: { ...this.serverEnv, TERM: 'xterm-256color' },
    });
  }

  async start(spec: ProcessSpec): Promise<ProcessHandle> {
    await this.ensureServer();
    const name = tmuxSessionName(spec.sessionId);

    // `new-session -s <existing>` would fail rather than reuse, but either way
    // the name is derived from a freshly generated session id, so anything
    // already holding it is a corpse from a previous run whose id we happened
    // to regenerate. Clear it out rather than failing the user's new session
    // on it.
    if (await this.hasSession(name)) {
      await this.killSession(name);
    }

    // `-e` sets the session environment explicitly rather than inheriting
    // whatever the tmux server happened to start with.
    const envArgs = Object.entries(spec.env).flatMap(([key, value]) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? ['-e', `${key}=${value}`] : [],
    );

    await this.tmux([
      'new-session',
      '-d',
      '-s', name,
      '-x', String(spec.cols),
      '-y', String(spec.rows),
      '-c', spec.cwd,
      ...envArgs,
      '--',
      spec.command,
      ...spec.args,
    ]);

    const handle = new TmuxProcessHandle(this, name, spec.cols, spec.rows);
    handle.panePid = await this.readPanePid(name);
    handle.attachClient(this.spawnAttachClient(name, spec.cols, spec.rows));

    this.track(name, handle);
    return handle;
  }

  async recover(externalId: string, spec: ProcessSpec): Promise<ProcessHandle | null> {
    await this.ensureServer();
    if (!(await this.hasSession(externalId))) return null;

    const handle = new TmuxProcessHandle(this, externalId, spec.cols, spec.rows);
    handle.panePid = await this.readPanePid(externalId);

    // Seed the ring buffer with what the pane already holds, so a reconnecting
    // browser sees history rather than a blank screen followed by a redraw.
    const scrollback = await this.captureScrollback(externalId);
    if (scrollback) handle.emitData(scrollback);

    handle.attachClient(this.spawnAttachClient(externalId, spec.cols, spec.rows));

    this.track(externalId, handle);
    this.logger?.info({ tmuxSession: externalId, pid: handle.panePid }, 'recovered tmux session');
    return handle;
  }

  async listRecoverable(): Promise<string[]> {
    if (!(await this.checkAvailable()).available) return [];
    try {
      const stdout = await this.tmux(['list-sessions', '-F', '#{session_name}']);
      return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((name) => name.startsWith(SESSION_PREFIX));
    } catch {
      // No server running means nothing to recover.
      return [];
    }
  }

  /**
   * Whether the pane is currently showing the alternate screen — i.e. a
   * full-screen TUI (top, btop, vim, less) owns the display.
   */
  private async inAlternateScreen(name: string): Promise<boolean> {
    try {
      const stdout = await this.tmux(['list-panes', '-t', `=${name}`, '-F', '#{alternate_on}']);
      return stdout.trim().split('\n')[0]?.trim() === '1';
    } catch {
      // Unknown: assume not, and let the normal capture path run.
      return false;
    }
  }

  private async captureScrollback(name: string): Promise<string> {
    try {
      // A pane on the alternate screen has no history worth seeding. What
      // `capture-pane` hands back is the TUI's *current frame*, and emitting
      // it as plain `\r\n` lines writes a screenful of it into the browser's
      // normal-screen buffer as if it were ordinary scrollback. tmux then
      // redraws the real alternate screen over the top, so it looks right —
      // until the TUI exits. Exiting restores tmux's normal screen, not the
      // browser's, and the injected copy is still sitting there: "quit btop,
      // screen still full of btop". Nothing later clears it, because as far as
      // xterm.js is concerned that text was legitimately printed.
      if (await this.inAlternateScreen(name)) return '';

      // -e keeps colour; -S starts N lines back. Deliberately no -J: it joins
      // wrapped lines, and these bytes are replayed into a grid of unknown
      // width, where a rejoined long line re-wraps differently than the pane
      // originally laid it out.
      const stdout = await this.tmux([
        'capture-pane',
        '-p',
        '-e',
        '-S',
        `-${RECOVER_SCROLLBACK_LINES}`,
        '-t',
        // Trailing colon is load-bearing. `-t` here is a *pane* target, and
        // unlike the session targets everywhere else in this file, a bare
        // `=<session>` is not valid for one: tmux answers "can't find pane"
        // and this whole function silently returned '' through its own catch,
        // so scrollback seeding never once ran. `=<session>:` is a pane target
        // (that session's current window, active pane) and keeps the `=`
        // exact-match, verified against a real tmux server not to prefix-match
        // a longer session name.
        `=${name}:`,
      ]);
      const trimmed = stdout.replace(/\n+$/, '');
      if (!trimmed) return '';
      return `${trimmed.replace(/\n/g, '\r\n')}\r\n`;
    } catch {
      return '';
    }
  }

  private async readPanePid(name: string): Promise<number | null> {
    try {
      const stdout = await this.tmux(['list-panes', '-t', `=${name}`, '-F', '#{pane_pid}']);
      const pid = Number.parseInt(stdout.trim().split('\n')[0] ?? '', 10);
      return Number.isFinite(pid) ? pid : null;
    } catch {
      return null;
    }
  }

  private track(name: string, handle: TmuxProcessHandle): void {
    this.handles.set(name, handle);
    this.startPolling();
  }

  private startPolling(): void {
    if (this.poller !== null) return;
    this.poller = setInterval(() => {
      void this.poll();
    }, POLL_INTERVAL_MS);
    this.poller.unref?.();
  }

  private stopPollingIfIdle(): void {
    if (this.handles.size > 0 || this.poller === null) return;
    clearInterval(this.poller);
    this.poller = null;
  }

  /**
   * One `list-panes -a` covers every session, so exit detection costs a single
   * subprocess per second no matter how many agents are running.
   */
  private async poll(): Promise<void> {
    if (this.handles.size === 0) {
      this.stopPollingIfIdle();
      return;
    }

    let states: Map<string, PaneState>;
    try {
      const stdout = await this.tmux([
        'list-panes',
        '-a',
        '-F',
        `#{session_name}${PANE_FIELD_SEP}#{pane_dead}${PANE_FIELD_SEP}#{pane_dead_status}${PANE_FIELD_SEP}#{pane_pid}`,
      ]);
      states = parsePaneStates(stdout);
    } catch {
      // The tmux server is gone entirely: every tracked pane is finished.
      states = new Map();
    }

    for (const [name, handle] of [...this.handles]) {
      if (handle.isFinished()) {
        this.handles.delete(name);
        continue;
      }

      const state = states.get(name);
      if (!state) {
        // Session vanished without us seeing the exit status.
        handle.reportExit(null, null);
        this.handles.delete(name);
        continue;
      }

      if (state.panePid !== null) handle.panePid = state.panePid;

      if (state.dead) {
        handle.reportExit(state.deadStatus, null);
        this.handles.delete(name);
      }
    }

    this.stopPollingIfIdle();
  }

  /** Stop watching. Does not stop any agent — that is the point of tmux. */
  dispose(): void {
    if (this.poller !== null) clearInterval(this.poller);
    this.poller = null;
    for (const handle of this.handles.values()) handle.detach();
    this.handles.clear();
  }
}

/**
 * Field separator for `list-panes -F`.
 *
 * Not a tab: tmux does not pass a literal tab through a format string
 * unchanged, which silently collapses every line into a single field and makes
 * the poller think each session has vanished.
 */
export const PANE_FIELD_SEP = '|';

export function parsePaneStates(stdout: string): Map<string, PaneState> {
  const states = new Map<string, PaneState>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split(PANE_FIELD_SEP);
    if (parts.length < 4) continue;
    // Parse from the right: the last three fields are ours, and anything before
    // them is the session name — which, for a session we did not create, may
    // itself contain the separator.
    const [panePid, deadStatus, dead] = [parts.pop()!, parts.pop()!, parts.pop()!];
    const name = parts.join(PANE_FIELD_SEP);
    if (!name) continue;

    const status = Number.parseInt(deadStatus, 10);
    const pid = Number.parseInt(panePid, 10);
    states.set(name, {
      dead: dead === '1',
      deadStatus: Number.isFinite(status) ? status : null,
      panePid: Number.isFinite(pid) ? pid : null,
    });
  }
  return states;
}
