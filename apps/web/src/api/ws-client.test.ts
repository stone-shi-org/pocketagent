import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION,
  WsCloseCode,
  type ServerMessage,
  type SessionInfo,
} from '@pocketagent/protocol';
import {
  ConversationWatchConnection,
  TerminalConnection,
  type ConnectionState,
  type FatalClose,
  type TerminalConnectionHandlers,
} from './ws-client.js';
import { DEFAULT_HOST, hostEndpoint, type HostEndpoint } from './host.js';
import {
  NATIVE_NETWORK_CHANGE_EVENT,
  resetNativeBridgePendingState,
} from '../native-bridge.js';

/** Minimal scriptable WebSocket stand-in. */
class FakeSocket {
  static instances: FakeSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
  }

  /** 1000 (normal closure) unless a test cares about a specific server close code. */
  close(code = 1000): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  // --- test helpers ---
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  drop(code = 1000, reason?: string): void {
    this.readyState = 3;
    this.onclose?.({ code, ...(reason === undefined ? {} : { reason }) });
  }

  emit(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  emitRaw(data: unknown): void {
    this.onmessage?.({ data });
  }

  parsedSent(): unknown[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const SESSION: SessionInfo = {
  id: 'abc',
  title: 'Shell · demo',
  agent: 'shell',
  agentDisplayName: 'Shell',
  cwd: '/home/me/src/demo',
  workspaceLabel: 'src/demo',
  status: 'running',
  busy: false,
  busySince: null,
  cols: 80,
  rows: 24,
  pid: 123,
  exitCode: null,
  exitSignal: null,
  createdAt: 1,
  startedAt: 1,
  endedAt: null,
  lastActivityAt: 1,
  attachedClients: 1,
  epoch: 'epoch-1',
  backend: 'direct',
  transport: 'terminal',
  agentSessionId: null,
  durable: false,
  adopted: false,
  adoptTargetId: null,
  skipPermissionsEnabled: false,
  voiceModeEnabled: false,
  providerDisclosure: null,
  rateLimit: null,
  pendingApprovalsCount: 0,
};

function setup(handlers: TerminalConnectionHandlers = {}, endpoint?: HostEndpoint) {
  FakeSocket.instances = [];
  const connection = new TerminalConnection({
    handlers,
    ...(endpoint ? { endpoint } : {}),
    createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    random: () => 0.5,
  });
  return {
    connection,
    socket: (index = 0): FakeSocket => FakeSocket.instances[index]!,
    socketCount: (): number => FakeSocket.instances.length,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  // No `window` stub: PA-60 moved host identity out of `window.location` and
  // into a `HostEndpoint`, and the socket URL is now relative. The `web`
  // vitest project runs in the `node` environment, where `window` does not
  // exist at all — so every test in this file passing is itself the assertion
  // that nothing in `ws-client.ts` reaches for the page's location any more.
  // Re-adding a stub here would hide exactly the regression it used to enable.
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TerminalConnection: connection state', () => {
  it('reports connecting then connected', () => {
    const states: ConnectionState[] = [];
    const { connection, socket } = setup({ onConnectionState: (s) => states.push(s) });

    connection.open('abc');
    expect(states).toEqual(['connecting']);

    socket().open();
    expect(states).toEqual(['connecting', 'connected']);
    expect(connection.getState()).toBe('connected');
  });

  it('sends an attach frame carrying the last sequence number on open', () => {
    const { connection, socket } = setup();
    connection.open('abc', { cols: 100, rows: 30 });
    socket().open();

    expect(socket().parsedSent()[0]).toEqual({
      type: 'attach',
      sessionId: 'abc',
      afterSeq: 0,
      cols: 100,
      rows: 30,
    });
  });

  it('goes to reconnecting on an unexpected drop and retries', () => {
    const states: ConnectionState[] = [];
    const { connection, socket, socketCount } = setup({ onConnectionState: (s) => states.push(s) });

    connection.open('abc');
    socket().open();
    socket().drop();

    expect(connection.getState()).toBe('reconnecting');
    expect(socketCount()).toBe(1);

    vi.advanceTimersByTime(200);
    expect(socketCount()).toBe(2);
  });

  it('backs off exponentially across consecutive failures, up to the cap', () => {
    const { connection, socket, socketCount } = setup();
    connection.open('abc');

    const delays: number[] = [];
    // Never open these sockets: an attempt that never succeeds is what makes
    // the backoff grow. A successful open deliberately resets it.
    for (let i = 0; i < 8; i++) {
      socket(socketCount() - 1).drop();

      let waited = 0;
      const before = socketCount();
      while (socketCount() === before && waited < 5000) {
        vi.advanceTimersByTime(5);
        waited += 5;
      }
      delays.push(waited);
    }

    expect(delays[0]!).toBeLessThan(delays[3]!);
    expect(delays[3]!).toBeLessThanOrEqual(delays[7]!);
    // Bounded: never waits longer than maxDelayMs (plus one poll step).
    for (const delay of delays) expect(delay).toBeLessThanOrEqual(1005);
  });

  it('resets the backoff after a successful connection', () => {
    const { connection, socket, socketCount } = setup();
    connection.open('abc');

    // Fail several times so the delay grows.
    for (let i = 0; i < 4; i++) {
      socket(socketCount() - 1).drop();
      vi.advanceTimersByTime(2000);
    }
    const afterFailures = socketCount();

    // A good connection, then a drop, should retry quickly again.
    socket(afterFailures - 1).open();
    socket(afterFailures - 1).drop();
    vi.advanceTimersByTime(100);

    expect(socketCount()).toBe(afterFailures + 1);
  });

  it('stops reconnecting once closed by the user', () => {
    const { connection, socket, socketCount } = setup();
    connection.open('abc');
    socket().open();

    connection.close();
    expect(connection.getState()).toBe('disconnected');

    vi.advanceTimersByTime(10_000);
    expect(socketCount()).toBe(1);
  });

  it('stops reconnecting and reports fatal on a protocol-mismatch close', () => {
    // Regression: a stale bundle (from before a PROTOCOL_VERSION bump) talking
    // to a rebuilt server gets this close code on every attempt — retrying is
    // "Reconnecting…" forever with no way out, since the server says the same
    // thing again every time. `onFatal` must fire and reconnecting must stop
    // instead, so the UI can tell the user to reload rather than spin.
    const fatals: FatalClose[] = [];
    const { connection, socket, socketCount } = setup({ onFatal: (f) => fatals.push(f) });
    connection.open('abc');

    socket().drop(WsCloseCode.PROTOCOL_MISMATCH);

    expect(connection.getState()).toBe('disconnected');
    expect(fatals[0]?.message).toMatch(/reload/i);
    // PA-61: the fatal names its host, which is what makes this a per-host
    // state rather than a global one.
    expect(fatals[0]?.hostId).toBe(DEFAULT_HOST.id);

    vi.advanceTimersByTime(10_000);
    expect(socketCount()).toBe(1);
  });

  it('does not tell you to reload when the mismatch is another host (PA-61)', () => {
    // The pre-PA-61 wording was "This app was updated. Reload the page." —
    // true for the host that served the bundle, and a dead end for any other:
    // reloading re-fetches the same bundle from the same origin, so the
    // lagging host still refuses. It has to name the host and the version
    // range instead, which is the only thing a human can act on.
    const fatals: FatalClose[] = [];
    const endpoint = hostEndpoint('workbench-02', '/h/workbench-02');
    const { connection, socket } = setup({ onFatal: (f) => fatals.push(f) }, endpoint);
    connection.open('abc');

    socket().drop(WsCloseCode.PROTOCOL_MISMATCH, 'server speaks protocol v9');

    const fatal = fatals[0];
    expect(fatal?.hostId).toBe('workbench-02');
    expect(fatal?.message).toContain('workbench-02');
    expect(fatal?.message).toContain('server speaks protocol v9');
    expect(fatal?.message).not.toMatch(/reload/i);
    // The criterion this exists for: one bad host must not read as the app
    // being broken.
    expect(fatal?.message).toMatch(/other hosts are unaffected/i);
  });

  it('does treat an ordinary close code as retriable, not fatal', () => {
    const { connection, socket, socketCount } = setup();
    connection.open('abc');
    socket().open();

    socket().drop(1006); // e.g. a dropped tunnel
    expect(connection.getState()).toBe('reconnecting');

    vi.advanceTimersByTime(200);
    expect(socketCount()).toBe(2);
  });

  it('sends detach before closing so the server frees the reference promptly', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    connection.close();

    expect(socket().parsedSent()).toContainEqual({ type: 'detach', sessionId: 'abc' });
  });
});

describe('TerminalConnection: sequence tracking', () => {
  it('advances lastSeq as output arrives', () => {
    const received: string[] = [];
    const { connection, socket } = setup({ onOutput: (d) => received.push(d) });
    connection.open('abc');
    socket().open();

    socket().emit({ type: 'output', sessionId: 'abc', seq: 1, data: 'a' });
    socket().emit({ type: 'output', sessionId: 'abc', seq: 2, data: 'b' });

    expect(received).toEqual(['a', 'b']);
    expect(connection.getLastSeq()).toBe(2);
  });

  it('drops duplicates from the attach/subscribe overlap', () => {
    const received: string[] = [];
    const { connection, socket } = setup({ onOutput: (d) => received.push(d) });
    connection.open('abc');
    socket().open();

    socket().emit({ type: 'output', sessionId: 'abc', seq: 5, data: 'five' });
    // The server re-sends 3, 4 and 5 — all already rendered.
    socket().emit({ type: 'output', sessionId: 'abc', seq: 3, data: 'three' });
    socket().emit({ type: 'output', sessionId: 'abc', seq: 5, data: 'five again' });
    socket().emit({ type: 'output', sessionId: 'abc', seq: 6, data: 'six' });

    expect(received).toEqual(['five', 'six']);
    expect(connection.getLastSeq()).toBe(6);
  });

  it('resumes from the last rendered sequence after a reconnect', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    socket().emit({ type: 'output', sessionId: 'abc', seq: 42, data: 'x' });

    socket().drop();
    vi.advanceTimersByTime(200);
    socket(1).open();

    expect(socket(1).parsedSent()[0]).toMatchObject({ type: 'attach', afterSeq: 42 });
  });

  it('advances lastSeq from the replay payload', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'history', fromSeq: 0, toSeq: 9, truncated: false },
    });

    expect(connection.getLastSeq()).toBe(9);
  });

  it('sends the epoch back so the server can detect a stale resume', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'x', fromSeq: 0, toSeq: 4, truncated: false },
    });

    socket().drop();
    vi.advanceTimersByTime(200);
    socket(1).open();

    expect(socket(1).parsedSent()[0]).toMatchObject({
      type: 'attach',
      afterSeq: 4,
      epoch: 'epoch-1',
    });
  });

  it('resets the sequence number when the server reports a new epoch', () => {
    const replays: { data: string; truncated: boolean }[] = [];
    const { connection, socket } = setup({
      onReplay: (data, truncated) => replays.push({ data, truncated }),
    });
    connection.open('abc');
    socket().open();
    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'first stream', fromSeq: 0, toSeq: 40, truncated: false },
    });
    expect(connection.getLastSeq()).toBe(40);

    // The server restarted and re-adopted the session: new epoch, seq from 1.
    socket().drop();
    vi.advanceTimersByTime(200);
    socket(1).open();
    socket(1).emit({
      type: 'attached',
      session: { ...SESSION, epoch: 'epoch-2' },
      replay: { data: 'recovered screen', fromSeq: 0, toSeq: 3, truncated: true },
    });

    // Must adopt the new stream's numbering, not keep the stale 40.
    expect(connection.getLastSeq()).toBe(3);
    expect(replays.at(-1)).toEqual({ data: 'recovered screen', truncated: true });

    // Output in the new stream is rendered rather than dropped as "old".
    const received: string[] = [];
    connection['handlers'].onOutput = (d: string) => received.push(d);
    socket(1).emit({ type: 'output', sessionId: 'abc', seq: 4, data: 'live again' });
    expect(connection.getLastSeq()).toBe(4);
  });

  it('starts from zero when switching to a different session', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    socket().emit({ type: 'output', sessionId: 'abc', seq: 10, data: 'x' });
    expect(connection.getLastSeq()).toBe(10);

    connection.close();
    connection.open('other');
    expect(connection.getLastSeq()).toBe(0);
  });
});

describe('TerminalConnection: replay handling', () => {
  it('reports a contiguous replay without asking for a clear', () => {
    const replays: { data: string; truncated: boolean }[] = [];
    const { connection, socket } = setup({
      onReplay: (data, truncated) => replays.push({ data, truncated }),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'missed output', fromSeq: 3, toSeq: 7, truncated: false },
    });

    expect(replays).toEqual([{ data: 'missed output', truncated: false }]);
  });

  it('flags a truncated replay so the caller can clear the screen', () => {
    const replays: { data: string; truncated: boolean; fromSeq: number }[] = [];
    const { connection, socket } = setup({
      onReplay: (data, truncated, fromSeq) => replays.push({ data, truncated, fromSeq }),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'partial', fromSeq: 90, toSeq: 99, truncated: true },
    });

    expect(replays[0]?.truncated).toBe(true);
    expect(replays[0]?.fromSeq).toBe(90);
  });

  it('does not fire onReplay for an empty, non-truncated replay', () => {
    const onReplay = vi.fn();
    const { connection, socket } = setup({ onReplay });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: '', fromSeq: 5, toSeq: 5, truncated: false },
    });

    expect(onReplay).not.toHaveBeenCalled();
  });

  it('fires onAttached before onReplay, so a caller can size the terminal before writing replayed bytes into it', () => {
    // Regression test: an adopted session's onAttached handler resizes the
    // local terminal to match the real pane's grid before any content is
    // written. If onReplay fired first, buffered output — very likely a
    // full-screen redraw, since adoption targets a pane that may already
    // have something like vim running — would be parsed against the wrong
    // grid, and a later resize cannot fix cells already placed wrong.
    const events: string[] = [];
    const { connection, socket } = setup({
      onAttached: (s) => events.push(`attached:${s.id}`),
      onReplay: () => events.push('replay'),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: 'some history', fromSeq: 0, toSeq: 1, truncated: false },
    });

    expect(events).toEqual(['attached:abc', 'replay']);
  });
});

describe('TerminalConnection: message handling', () => {
  it('forwards status, exit, hint and error frames', () => {
    const events: string[] = [];
    const { connection, socket } = setup({
      onStatus: (s) => events.push(`status:${s}`),
      onExit: (code, signal) => events.push(`exit:${code}:${signal}`),
      onHint: (hints) => events.push(`hint:${hints.join(',')}`),
      onError: (code) => events.push(`error:${code}`),
      onAttached: (s) => events.push(`attached:${s.id}`),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: SESSION,
      replay: { data: '', fromSeq: 0, toSeq: 0, truncated: false },
    });
    socket().emit({ type: 'status', sessionId: 'abc', status: 'running' });
    socket().emit({ type: 'hint', sessionId: 'abc', hints: ['possible_approval_prompt'] });
    socket().emit({ type: 'exit', sessionId: 'abc', exitCode: 0, exitSignal: null });
    socket().emit({ type: 'error', code: 'not_found', message: 'gone' });

    expect(events).toEqual([
      'attached:abc',
      'status:running',
      'hint:possible_approval_prompt',
      'exit:0:null',
      'error:not_found',
    ]);
  });

  it('ignores malformed frames instead of crashing the terminal', () => {
    const onOutput = vi.fn();
    const { connection, socket } = setup({ onOutput });
    connection.open('abc');
    socket().open();

    socket().emitRaw('not json at all');
    socket().emitRaw(JSON.stringify({ type: 'wat' }));
    socket().emitRaw(JSON.stringify({ type: 'output', sessionId: 'abc' })); // no seq/data
    socket().emitRaw(new ArrayBuffer(4));

    expect(onOutput).not.toHaveBeenCalled();
    expect(connection.getState()).toBe('connected');
  });
});

describe('TerminalConnection: sending', () => {
  it('sends input, resize and signal frames', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    expect(connection.sendInput('ls\r')).toBe(true);
    expect(connection.sendResize(120, 40)).toBe(true);
    expect(connection.sendSignal('SIGINT')).toBe(true);

    expect(socket().parsedSent().slice(1)).toEqual([
      { type: 'input', sessionId: 'abc', data: 'ls\r' },
      { type: 'resize', sessionId: 'abc', cols: 120, rows: 40 },
      { type: 'signal', sessionId: 'abc', signal: 'SIGINT' },
    ]);
  });

  it('drops keystrokes while offline rather than replaying them later', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    socket().drop();

    expect(connection.sendInput('rm -rf important\r')).toBe(false);

    vi.advanceTimersByTime(200);
    socket(1).open();

    // Only the attach frame — the stale keystroke is gone for good.
    expect(socket(1).parsedSent()).toEqual([
      { type: 'attach', sessionId: 'abc', afterSeq: 0 },
    ]);
  });

  it('remembers the latest size and re-sends it on reattach', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();
    connection.sendResize(150, 50);

    socket().drop();
    vi.advanceTimersByTime(200);
    socket(1).open();

    expect(socket(1).parsedSent()[0]).toMatchObject({ cols: 150, rows: 50 });
  });
});

describe('TerminalConnection: structured sessions', () => {
  const STRUCTURED: SessionInfo = {
    ...SESSION,
    transport: 'structured',
    // A structured session has no character grid.
    cols: 0,
    rows: 0,
    agentSessionId: 'agent-1',
  };

  it('accepts an attached frame for a session with no terminal grid', () => {
    // Regression: SessionInfo required a positive cols/rows, so the whole
    // frame failed validation and was dropped — the transcript came back
    // empty on every reload with no error anywhere.
    const replays: { events: unknown[]; truncated: boolean; fromSeq: number }[] = [];
    const { connection, socket } = setup({
      onAgentReplay: (events, truncated, fromSeq) => replays.push({ events, truncated, fromSeq }),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: STRUCTURED,
      replay: { data: '', fromSeq: 0, toSeq: 0, truncated: false },
      agentReplay: {
        events: [{ seq: 1, event: { kind: 'text', id: 't1', text: 'hello' } }],
        fromSeq: 0,
        toSeq: 1,
        truncated: false,
      },
    });

    expect(replays).toHaveLength(1);
    expect(replays[0]?.events).toEqual([{ kind: 'text', id: 't1', text: 'hello' }]);
    expect(replays[0]?.fromSeq).toBe(0);
    expect(connection.getLastSeq()).toBe(1);
  });

  it('surfaces approvals that were still pending at attach time', () => {
    const pending: unknown[] = [];
    const { connection, socket } = setup({
      onPendingPermissions: (requests) => pending.push(...requests),
    });
    connection.open('abc');
    socket().open();

    socket().emit({
      type: 'attached',
      session: STRUCTURED,
      replay: { data: '', fromSeq: 0, toSeq: 0, truncated: false },
      agentReplay: { events: [], fromSeq: 0, toSeq: 0, truncated: false },
      pendingPermissions: [
        {
          kind: 'permission_request',
          id: 'p1',
          toolName: 'Write',
          input: {},
          title: 'Allow Write?',
          displayName: null,
          filePath: null,
          reason: null,
          canAllowForSession: true,
          questions: null,
        },
      ],
    });

    expect(pending).toHaveLength(1);
  });

  it('delivers live agent events with de-duplication', () => {
    const seen: string[] = [];
    const { connection, socket } = setup({
      onAgentEvent: (event) => seen.push(event.kind),
    });
    connection.open('abc');
    socket().open();

    socket().emit({ type: 'agent_event', sessionId: 'abc', seq: 2, event: { kind: 'text', id: 'a', text: 'x' } });
    // Replayed duplicate from the attach overlap.
    socket().emit({ type: 'agent_event', sessionId: 'abc', seq: 1, event: { kind: 'text', id: 'b', text: 'y' } });
    socket().emit({ type: 'agent_event', sessionId: 'abc', seq: 3, event: { kind: 'text', id: 'c', text: 'z' } });

    expect(seen).toEqual(['text', 'text']);
    expect(connection.getLastSeq()).toBe(3);
  });

  it('sends prompt, permission, interrupt and model frames', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    connection.sendPrompt('do the thing');
    connection.sendPermission('p1', 'allow_session');
    connection.sendPermission('p2', 'deny', 'not that file');
    connection.sendInterrupt();
    connection.sendModel('claude-opus-4-8');

    expect(socket().parsedSent().slice(1)).toEqual([
      { type: 'prompt', sessionId: 'abc', text: 'do the thing' },
      { type: 'permission', sessionId: 'abc', requestId: 'p1', decision: 'allow_session' },
      { type: 'permission', sessionId: 'abc', requestId: 'p2', decision: 'deny', message: 'not that file' },
      { type: 'interrupt', sessionId: 'abc' },
      { type: 'model', sessionId: 'abc', model: 'claude-opus-4-8' },
    ]);
  });

  it('sends a voice_mode frame (PA-20)', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    connection.sendVoiceMode(true);
    connection.sendVoiceMode(false);

    expect(socket().parsedSent().slice(1)).toEqual([
      { type: 'voice_mode', sessionId: 'abc', enabled: true },
      { type: 'voice_mode', sessionId: 'abc', enabled: false },
    ]);
  });

  it('sends a stop_speech frame (PA-83 #3/#4)', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    connection.sendStopSpeech();

    expect(socket().parsedSent().slice(1)).toEqual([{ type: 'stop_speech', sessionId: 'abc' }]);
  });

  it('reports voice_mode_changed and tts_audio frames to their handlers', () => {
    const seenModeChanges: boolean[] = [];
    const seenChunks: unknown[] = [];
    const { connection, socket } = setup({
      onVoiceModeChanged: (enabled) => seenModeChanges.push(enabled),
      onTtsAudio: (chunk) => seenChunks.push(chunk),
    });
    connection.open('abc');
    socket().open();

    socket().emit({ type: 'voice_mode_changed', sessionId: 'abc', enabled: true });
    socket().emit({
      type: 'tts_audio',
      sessionId: 'abc',
      turnId: 't1',
      sentenceSeq: 0,
      data: 'AAA=',
      sampleRateHz: 24000,
      done: false,
    });

    expect(seenModeChanges).toEqual([true]);
    expect(seenChunks).toEqual([
      { turnId: 't1', sentenceSeq: 0, data: 'AAA=', sampleRateHz: 24000, done: false },
    ]);
  });

  it('includes an attached image on the prompt frame, and omits the field entirely without one', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    socket().open();

    connection.sendPrompt('what is this?', { mediaType: 'image/png', data: 'aGVsbG8=' });
    connection.sendPrompt('no picture here');

    expect(socket().parsedSent().slice(1)).toEqual([
      {
        type: 'prompt',
        sessionId: 'abc',
        text: 'what is this?',
        image: { mediaType: 'image/png', data: 'aGVsbG8=' },
      },
      { type: 'prompt', sessionId: 'abc', text: 'no picture here' },
    ]);
  });
});

// PA-60: the socket is addressed by endpoint, not by the page's origin.
describe('socket URL: host base path', () => {
  it('is a relative path so the browser derives scheme and origin', () => {
    const { connection, socket } = setup();
    connection.open('abc');
    // Relative, and therefore identical in effect to the `ws(s)://<host>/api/ws`
    // string this used to build by hand from `window.location`.
    expect(socket().url).toBe(`/api/ws?v=${PROTOCOL_VERSION}`);
  });

  it('is unchanged by passing the default host explicitly', () => {
    const { connection, socket } = setup({}, DEFAULT_HOST);
    connection.open('abc');
    expect(socket().url).toBe(`/api/ws?v=${PROTOCOL_VERSION}`);
  });

  it('prefixes the base path of a non-default host', () => {
    const { connection, socket } = setup({}, hostEndpoint('workbench-02', '/h/workbench-02'));
    connection.open('abc');
    expect(socket().url).toBe(`/h/workbench-02/api/ws?v=${PROTOCOL_VERSION}`);
  });

  it('keeps the base path across a reconnect', () => {
    const { connection, socket, socketCount } = setup(
      {},
      hostEndpoint('workbench-02', '/h/workbench-02'),
    );
    connection.open('abc');
    socket().open();
    socket().drop();
    vi.advanceTimersByTime(1000);

    expect(socketCount()).toBe(2);
    expect(socket(1).url).toBe(`/h/workbench-02/api/ws?v=${PROTOCOL_VERSION}`);
  });

  it('applies to ConversationWatchConnection, the second socket client', () => {
    // `wsUrl` has two callers; threading only `TerminalConnection` would leave
    // this one addressing whatever origin served the page.
    FakeSocket.instances = [];
    const watch = new ConversationWatchConnection({
      onRemoved: () => {},
      endpoint: hostEndpoint('workbench-02', '/h/workbench-02'),
      createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    watch.open('conv-1');
    expect(FakeSocket.instances[0]?.url).toBe(
      `/h/workbench-02/api/ws?v=${PROTOCOL_VERSION}`,
    );
  });

  it('stops ConversationWatchConnection reconnecting on a protocol mismatch (PA-61)', () => {
    // Regression: this class shipped with no mismatch branch at all, so a
    // bundle the server refuses reconnected forever on a backoff — the same
    // bug `TerminalConnection` already guards, and silent here because a chat
    // preview draws no connection state. Version skew being the steady state
    // behind a Hub turns it from a post-deploy blip into a permanent spin.
    FakeSocket.instances = [];
    const fatals: FatalClose[] = [];
    const watch = new ConversationWatchConnection({
      onRemoved: () => {},
      onFatal: (f) => fatals.push(f),
      createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
      random: () => 0,
    });
    watch.open('conv-1');
    FakeSocket.instances[0]?.drop(WsCloseCode.PROTOCOL_MISMATCH);

    expect(fatals[0]?.reason).toBe('protocol_mismatch');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('still retries ConversationWatchConnection on an ordinary close', () => {
    // The guard above must not have turned every drop into a dead socket.
    FakeSocket.instances = [];
    const watch = new ConversationWatchConnection({
      onRemoved: () => {},
      createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
      random: () => 0,
    });
    watch.open('conv-1');
    FakeSocket.instances[0]?.drop(1006);

    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
  });

  it('defaults ConversationWatchConnection to the serving host', () => {
    FakeSocket.instances = [];
    const watch = new ConversationWatchConnection({
      onRemoved: () => {},
      createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
    });
    watch.open('conv-1');
    expect(FakeSocket.instances[0]?.url).toBe(`/api/ws?v=${PROTOCOL_VERSION}`);
  });
});

function installNativeEventWindow(): {
  dispatchNetworkChange: (detail: { online: boolean; interfaceType: string; generation: number }) => void;
  cleanup: () => void;
} {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    __pocketAgentNative: {
      platform: 'ios',
      appVersion: '0.1.0',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: false,
        audioSession: true,
        pencilKit: false,
        pdfInk: false,
        liveActivities: false,
        documentScanner: false,
        spotlight: false,
        haptics: true,
        nativeChrome: true,
        quickLook: false,
        commandPalette: false,
        nativeDrop: false,
        offlineNotes: false,
        voiceMode: false,
        spokenCues: false,
        attentionInbox: false,
        liveTextScanner: false,
        pipStatusMonitor: false,
        diffViewer: false,
        terminalControls: false,
      },
      setAudioActive: () => {},
      notify: () => {},
      openWindow: () => {},
      setTerminalFocused: () => {},
      openServerSwitcher: () => {},
    },
    addEventListener(type: string, fn: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: Event) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type);
      if (set) {
        for (const fn of [...set]) fn(event);
      }
      return true;
    },
  };
  vi.stubGlobal('window', fakeWindow);
  return {
    dispatchNetworkChange(detail) {
      fakeWindow.dispatchEvent(new CustomEvent(NATIVE_NETWORK_CHANGE_EVENT, { detail }));
    },
    cleanup() {
      resetNativeBridgePendingState();
      vi.unstubAllGlobals();
    },
  };
}

describe('PA-350: pocketagent:network-change instant reconnect', () => {
  afterEach(() => {
    resetNativeBridgePendingState();
  });

  it('immediately cancels exponential backoff and reconnects TerminalConnection on network recovery', () => {
    const env = installNativeEventWindow();
    try {
      FakeSocket.instances = [];
      const states: ConnectionState[] = [];
      const connection = new TerminalConnection({
        handlers: { onConnectionState: (s) => states.push(s) },
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        baseDelayMs: 1_000,
        maxDelayMs: 15_000,
        random: () => 1, // deterministic full exponential delay
      });

      connection.open('abc');
      // Fail 4 times so exponential backoff reaches 8s..15s.
      for (let i = 0; i < 4; i++) {
        FakeSocket.instances[FakeSocket.instances.length - 1]!.drop(1006);
        vi.advanceTimersByTime(15_000);
      }
      FakeSocket.instances[FakeSocket.instances.length - 1]!.drop(1006);
      const countBeforeSwitch = FakeSocket.instances.length;

      // Without network-change, 500ms is nowhere near the 15s backoff.
      vi.advanceTimersByTime(500);
      expect(FakeSocket.instances).toHaveLength(countBeforeSwitch);

      // Dispatching online: false does not trigger reconnect.
      env.dispatchNetworkChange({ online: false, interfaceType: 'none', generation: 0 });
      expect(FakeSocket.instances).toHaveLength(countBeforeSwitch);

      // Dispatching online: true immediately cancels backoff and opens a fresh socket!
      env.dispatchNetworkChange({ online: true, interfaceType: 'cellular', generation: 1 });
      expect(FakeSocket.instances).toHaveLength(countBeforeSwitch + 1);

      // Backoff attempt counter was reset: if this attempt drops, the next retry
      // fires at baseDelayMs (1_000 ms), NOT maxDelayMs (15_000 ms).
      FakeSocket.instances[FakeSocket.instances.length - 1]!.drop(1006);
      vi.advanceTimersByTime(1_000);
      expect(FakeSocket.instances).toHaveLength(countBeforeSwitch + 2);

      connection.close();
    } finally {
      env.cleanup();
    }
  });

  it('probes an open socket with ping on interface switch and reconnects if stale (replaying from lastSeq)', () => {
    const env = installNativeEventWindow();
    try {
      FakeSocket.instances = [];
      const connection = new TerminalConnection({
        handlers: {},
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        networkProbeTimeoutMs: 500,
      });

      connection.open('abc');
      const first = FakeSocket.instances[0]!;
      first.open();
      first.emit({
        type: 'attached',
        session: SESSION,
        replay: { data: 'hi', truncated: false, fromSeq: 0, toSeq: 4 },
      });
      first.emit({ type: 'output', sessionId: 'abc', seq: 5, data: '!' });

      // Healthy socket: answers ping with pong -> stays connected without churn.
      env.dispatchNetworkChange({ online: true, interfaceType: 'vpn', generation: 1 });
      expect(first.parsedSent()).toContainEqual({ type: 'ping' });
      first.emit({ type: 'pong' });
      vi.advanceTimersByTime(1_000);
      expect(FakeSocket.instances).toHaveLength(1);

      // Stale half-open socket: does not answer ping -> torn down and reconnected after probe timeout.
      env.dispatchNetworkChange({ online: true, interfaceType: 'cellular', generation: 2 });
      vi.advanceTimersByTime(499);
      expect(FakeSocket.instances).toHaveLength(1);

      vi.advanceTimersByTime(1);
      expect(first.closed).toBe(true);
      expect(FakeSocket.instances).toHaveLength(2);

      const second = FakeSocket.instances[1]!;
      second.open();
      expect(second.parsedSent()).toContainEqual({
        type: 'attach',
        sessionId: 'abc',
        afterSeq: 5,
        epoch: 'epoch-1',
      });

      connection.close();
    } finally {
      env.cleanup();
    }
  });

  it('replaces a wedged CONNECTING socket immediately and ignores events after close or protocol mismatch', () => {
    const env = installNativeEventWindow();
    try {
      FakeSocket.instances = [];
      const connection = new TerminalConnection({
        handlers: {},
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
      });

      connection.open('abc');
      const stuck = FakeSocket.instances[0]!;
      expect(stuck.readyState).toBe(0);

      env.dispatchNetworkChange({ online: true, interfaceType: 'wifi', generation: 1 });
      expect(stuck.closed).toBe(true);
      expect(FakeSocket.instances).toHaveLength(2);

      // Protocol mismatch permanently stops reconnects, even on network-change.
      FakeSocket.instances[1]!.drop(WsCloseCode.PROTOCOL_MISMATCH, 'v13');
      env.dispatchNetworkChange({ online: true, interfaceType: 'cellular', generation: 2 });
      expect(FakeSocket.instances).toHaveLength(2);

      // User close also unsubscribes cleanly.
      connection.open('abc');
      expect(FakeSocket.instances).toHaveLength(3);
      connection.close();
      env.dispatchNetworkChange({ online: true, interfaceType: 'wifi', generation: 3 });
      expect(FakeSocket.instances).toHaveLength(3);
    } finally {
      env.cleanup();
    }
  });

  it('immediately resets backoff for ConversationWatchConnection on pocketagent:network-change', () => {
    const env = installNativeEventWindow();
    try {
      FakeSocket.instances = [];
      const watch = new ConversationWatchConnection({
        onRemoved: () => {},
        createSocket: (url) => new FakeSocket(url) as unknown as WebSocket,
        baseDelayMs: 2_000,
        maxDelayMs: 15_000,
        random: () => 1,
      });

      watch.open('conv-1');
      FakeSocket.instances[0]!.drop(1006);
      vi.advanceTimersByTime(500);
      expect(FakeSocket.instances).toHaveLength(1);

      env.dispatchNetworkChange({ online: true, interfaceType: 'wifi', generation: 1 });
      expect(FakeSocket.instances).toHaveLength(2);

      watch.close();
      env.dispatchNetworkChange({ online: true, interfaceType: 'cellular', generation: 2 });
      expect(FakeSocket.instances).toHaveLength(2);
    } finally {
      env.cleanup();
    }
  });
});
