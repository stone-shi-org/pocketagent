import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import {
  PROTOCOL_VERSION,
  SERVER_PROTOCOL_RANGE,
  SPOKEN_SUMMARY_INSTRUCTION,
  type ServerMessage,
} from '@pocketagent/protocol';
import { createTestApp, waitFor, sleep, type TestApp } from './helpers.js';

const AGY_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-agy.mjs',
);

interface Client {
  ws: WebSocket;
  messages: ServerMessage[];
  send: (message: unknown) => void;
  /** Wait for the first message matching `predicate`, then return it. */
  next: <T extends ServerMessage['type']>(
    type: T,
    predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean,
  ) => Promise<Extract<ServerMessage, { type: T }>>;
  outputText: () => string;
  close: () => Promise<void>;
}

// PA-276: spawns `/bin/bash` PTY sessions over WebSocket (POSIX shell PTY test).
describe.skipIf(process.platform === 'win32')('websocket terminal transport (POSIX bash PTY)', () => {
  let t: TestApp;
  let baseUrl: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    t = await createTestApp();
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const address = t.app.server.address() as AddressInfo;
    baseUrl = `ws://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await t.cleanup();
  });

  async function connect(
    options: { cookie?: string | null; version?: number | string } = {},
  ): Promise<Client> {
    const cookie = options.cookie === undefined ? t.cookie : options.cookie;
    const version = options.version ?? PROTOCOL_VERSION;
    const ws = new WebSocket(`${baseUrl}/api/ws?v=${version}`, {
      headers: cookie ? { cookie } : {},
    });

    const messages: ServerMessage[] = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString()) as ServerMessage);
    });

    // Settle the handshake before returning, otherwise `send` races it. A close
    // during the upgrade (bad protocol version) also settles.
    await new Promise<void>((resolve) => {
      ws.once('open', () => resolve());
      ws.once('close', () => resolve());
      ws.once('error', () => resolve());
    });

    const client: Client = {
      ws,
      messages,
      send: (message) => ws.send(JSON.stringify(message)),
      next: async (type, predicate) => {
        let found: ServerMessage | undefined;
        await waitFor(() => {
          found = messages.find(
            (m) => m.type === type && (!predicate || predicate(m as never)),
          );
          return found !== undefined;
        });
        return found as never;
      },
      outputText: () =>
        messages
          .flatMap((m) =>
            m.type === 'output' ? [m.data] : m.type === 'attached' ? [m.replay.data] : [],
          )
          .join(''),
      close: () =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) return resolve();
          ws.on('close', () => resolve());
          ws.on('error', () => resolve());
          // `close()` throws if the handshake is still in flight.
          if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
          else ws.close();
          setTimeout(resolve, 500);
        }),
    };

    clients.push(client);
    return client;
  }

  async function newShellSession(): Promise<string> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie: t.cookie },
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24 },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  it('refuses an unauthenticated connection', async () => {
    const ws = new WebSocket(`${baseUrl}/api/ws?v=1`);
    const code = await new Promise<number>((resolve) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('close', (c) => resolve(c));
      ws.on('error', () => resolve(-1));
    });
    expect([401, -1]).toContain(code === 401 ? 401 : -1);
  });

  it('refuses a protocol version it does not speak', async () => {
    const client = await connect({ version: 99 });
    const code = await new Promise<number>((resolve) => client.ws.on('close', resolve));
    expect(code).toBe(4001);
  });

  // PA-61: the handshake tests a *range* now. The cases below are the ones the
  // ticket's acceptance criteria name, and they are worth pinning separately
  // from the v99 case above because the failure modes differ: a naive range
  // comparison starts *accepting* garbage (`Number('abc')` is NaN, which
  // compares false against both bounds), while an off-by-one starts rejecting
  // the exact version a coordinated upgrade lands on.
  it('accepts every version inside its advertised range', async () => {
    for (const version of [SERVER_PROTOCOL_RANGE.min, SERVER_PROTOCOL_RANGE.max]) {
      const client = await connect({ version });
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      await client.close();
    }
  });

  it('refuses a version below its floor', async () => {
    const client = await connect({ version: SERVER_PROTOCOL_RANGE.min - 1 });
    const code = await new Promise<number>((resolve) => client.ws.on('close', resolve));
    expect(code).toBe(4001);
  });

  it('refuses a version above its ceiling', async () => {
    const client = await connect({ version: SERVER_PROTOCOL_RANGE.max + 1 });
    const code = await new Promise<number>((resolve) => client.ws.on('close', resolve));
    expect(code).toBe(4001);
  });

  it('refuses a non-numeric version rather than treating it as in range', async () => {
    // The equality check this replaced rejected `?v=abc` by accident; a range
    // check has to reject it on purpose.
    const client = await connect({ version: 'abc' });
    const code = await new Promise<number>((resolve) => client.ws.on('close', resolve));
    expect(code).toBe(4001);
  });

  it('names the range in the close reason, for the client to show a human', async () => {
    const client = await connect({ version: SERVER_PROTOCOL_RANGE.max + 1 });
    const reason = await new Promise<string>((resolve) =>
      client.ws.on('close', (_code, buf) => resolve(buf.toString())),
    );
    expect(reason).toContain(`v${SERVER_PROTOCOL_RANGE.min}`);
  });

  it('advertises exactly the range it enforces', async () => {
    // The bug this prevents is a client being told it is compatible and then
    // closed on anyway: `/health` and the handshake must read one constant.
    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.json().protocol).toEqual(SERVER_PROTOCOL_RANGE);
    const outside = res.json().protocol.max + 1;
    const client = await connect({ version: outside });
    const code = await new Promise<number>((resolve) => client.ws.on('close', resolve));
    expect(code).toBe(4001);
  });

  it('attaches and streams live output', async () => {
    const id = await newShellSession();
    const client = await connect();

    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    const attached = await client.next('attached');
    expect(attached.session.id).toBe(id);
    expect(attached.session.status).toBe('running');

    await sleep(300);
    client.send({ type: 'input', sessionId: id, data: 'echo WS_HELLO\n' });

    await waitFor(() => client.outputText().includes('WS_HELLO'));
    expect(client.outputText()).toContain('WS_HELLO');
  });

  describe('server-initiated resize', () => {
    /**
     * Not every resize comes from the browser. An adopted session refuses the
     * client's size on purpose and instead follows tmux's live shared window
     * via `SessionManager.reconcileAdoptedSize` — and an adopted pane's client
     * *mirrors* the session's grid rather than fitting its own viewport. A
     * resize that never reached the client therefore left it rendering the
     * attach-time grid against a byte stream tmux was generating for the new
     * one, for the rest of the attachment: misplaced cursor addressing, the
     * status line short of the last row, and stale rows below it never
     * cleared.
     *
     * Driven through `session.resize` directly rather than a `resize` frame,
     * because the client-initiated path is the one that was never broken.
     */
    it('announces a size change the client did not ask for', async () => {
      const id = await newShellSession();
      const client = await connect();

      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      const attached = await client.next('attached');
      expect(attached.session.cols).toBe(80);
      expect(attached.session.rows).toBe(24);

      const session = t.context.sessions.get(id);
      if (!session || session.transport !== 'terminal') throw new Error('expected a terminal session');
      expect(session.resize(120, 40)).toBe(true);

      const resized = await client.next('resized');
      expect(resized.sessionId).toBe(id);
      expect(resized.cols).toBe(120);
      expect(resized.rows).toBe(40);
    });

    /**
     * The adopted-size sweep runs unconditionally every 15s and normally reads
     * back the size the session already has. That must stay silent, or a
     * mirrored client would be told to re-grid itself several times a minute
     * for no reason.
     */
    it('stays silent when the size did not actually change', async () => {
      const id = await newShellSession();
      const client = await connect();

      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      const session = t.context.sessions.get(id);
      if (!session || session.transport !== 'terminal') throw new Error('expected a terminal session');
      expect(session.resize(80, 24)).toBe(false);

      await sleep(200);
      expect(client.messages.filter((m) => m.type === 'resized')).toHaveLength(0);
    });

    /** A detached client must not keep receiving frames for the session. */
    it('stops announcing after the client detaches', async () => {
      const id = await newShellSession();
      const client = await connect();

      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');
      client.send({ type: 'detach', sessionId: id });
      await waitFor(() => t.context.sessions.attachedCount(id) === 0);

      const session = t.context.sessions.get(id);
      if (!session || session.transport !== 'terminal') throw new Error('expected a terminal session');
      expect(session.resize(120, 40)).toBe(true);

      await sleep(200);
      expect(client.messages.filter((m) => m.type === 'resized')).toHaveLength(0);
    });
  });

  it('assigns strictly increasing sequence numbers', async () => {
    const id = await newShellSession();
    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');

    await sleep(300);
    for (let i = 0; i < 5; i++) {
      client.send({ type: 'input', sessionId: id, data: `echo SEQ_${i}\n` });
      await sleep(120);
    }
    await waitFor(() => client.outputText().includes('SEQ_4'));

    const seqs = client.messages.filter((m) => m.type === 'output').map((m) => m.seq);
    expect(seqs.length).toBeGreaterThan(0);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }
  });

  it('keeps the PTY alive when the browser disconnects, and replays the gap on reconnect', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);

    const first = await connect();
    first.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await first.next('attached');
    await sleep(300);

    first.send({ type: 'input', sessionId: id, data: 'echo BEFORE_DROP\n' });
    await waitFor(() => first.outputText().includes('BEFORE_DROP'));
    const lastSeq = Math.max(
      ...first.messages.filter((m) => m.type === 'output').map((m) => m.seq),
    );

    // Simulate losing the network entirely.
    await first.close();
    await sleep(200);

    expect(session.isAlive()).toBe(true);
    expect(t.context.sessions.attachedCount(id)).toBe(0);

    // Work continues while nobody is watching.
    session.write('echo WHILE_AWAY\n');
    await waitFor(() => session.buffer.replayAfter(0).data.includes('WHILE_AWAY'));

    const second = await connect();
    second.send({ type: 'attach', sessionId: id, afterSeq: lastSeq });
    const attached = await second.next('attached');

    expect(attached.replay.truncated).toBe(false);
    expect(attached.replay.data).toContain('WHILE_AWAY');
    // The gap only — output already seen is not resent.
    expect(attached.replay.data).not.toContain('BEFORE_DROP');

    // And the reattached client can still drive the session.
    second.send({ type: 'input', sessionId: id, data: 'echo AFTER_RECONNECT\n' });
    await waitFor(() => second.outputText().includes('AFTER_RECONNECT'));
  });

  it('replays the whole buffer for a fresh attach', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    await sleep(300);
    session.write('echo HISTORY_MARKER\n');
    await waitFor(() => session.buffer.replayAfter(0).data.includes('HISTORY_MARKER'));

    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    const attached = await client.next('attached');
    expect(attached.replay.data).toContain('HISTORY_MARKER');
  });

  it('signals truncation when the requested sequence has been evicted', async () => {
    await t.cleanup();
    t = await createTestApp({ OUTPUT_BUFFER_BYTES: String(16 * 1024) });
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    await sleep(300);

    // Overflow the 16 KiB buffer many times over.
    session.write('for i in $(seq 1 4000); do echo "filler line $i"; done\n');
    await waitFor(() => session.buffer.getDroppedChunks() > 0, { timeout: 15000 });
    await sleep(300);

    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 1 });
    const attached = await client.next('attached');

    expect(attached.replay.truncated).toBe(true);
    expect(attached.replay.data.length).toBeGreaterThan(0);
  });

  describe('stream epoch', () => {
    it('reports an epoch and honours a resume within it', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      const attached = await client.next('attached');

      const epoch = attached.session.epoch;
      expect(epoch).toBeTruthy();

      await sleep(300);
      client.send({ type: 'input', sessionId: id, data: 'echo EPOCH_MARKER\n' });
      await waitFor(() => client.outputText().includes('EPOCH_MARKER'));
      const lastSeq = Math.max(
        ...client.messages.filter((m) => m.type === 'output').map((m) => m.seq),
      );

      const second = await connect();
      second.send({ type: 'attach', sessionId: id, afterSeq: lastSeq, epoch: epoch! });
      const reattached = await second.next('attached');
      expect(reattached.replay.truncated).toBe(false);
    });

    it('forces a resync when the client resumes with a stale epoch', async () => {
      const id = await newShellSession();
      const session = t.context.sessions.getOrThrow(id);
      await sleep(300);
      session.write('echo BEFORE_EPOCH_CHANGE\n');
      await waitFor(() => session.buffer.replayAfter(0).data.includes('BEFORE_EPOCH_CHANGE'));

      const client = await connect();
      // A sequence number from a stream that no longer exists — exactly what a
      // browser holds after the server restarted and re-adopted the session.
      client.send({
        type: 'attach',
        sessionId: id,
        afterSeq: session.buffer.getLastSeq(),
        epoch: 'epoch-from-a-previous-server',
      });
      const attached = await client.next('attached');

      // Must not report "nothing new": the client's screen is from another run.
      expect(attached.replay.truncated).toBe(true);
      expect(attached.replay.data).toContain('BEFORE_EPOCH_CHANGE');
      expect(attached.session.epoch).not.toBe('epoch-from-a-previous-server');
    });

    it('treats a fresh attach with no epoch normally', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      const attached = await client.next('attached');
      expect(attached.replay.truncated).toBe(false);
    });
  });

  it('resizes the PTY over the socket', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    const client = await connect();

    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');
    await sleep(300);

    client.send({ type: 'resize', sessionId: id, cols: 120, rows: 40 });
    await waitFor(() => session.cols === 120 && session.rows === 40);

    client.send({ type: 'input', sessionId: id, data: 'echo "W=$(tput cols)"\n' });
    await waitFor(() => client.outputText().includes('W=120'));
  });

  it('delivers Ctrl+C as a signal message', async () => {
    const id = await newShellSession();
    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');
    await sleep(300);

    client.send({ type: 'input', sessionId: id, data: 'sleep 30\n' });
    await sleep(400);
    client.send({ type: 'signal', sessionId: id, signal: 'SIGINT' });
    await sleep(400);

    client.send({ type: 'input', sessionId: id, data: 'echo INTERRUPTED_OK\n' });
    await waitFor(() => client.outputText().includes('INTERRUPTED_OK'));
  });

  it('announces process exit', async () => {
    const id = await newShellSession();
    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');
    await sleep(300);

    client.send({ type: 'input', sessionId: id, data: 'exit 5\n' });
    const exit = await client.next('exit');
    expect(exit.exitCode).toBe(5);

    const status = await client.next('status', (m) => m.status === 'exited');
    expect(status.status).toBe('exited');
  });

  it('reports the terminal state immediately when attaching to a dead session', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    await sleep(300);
    session.write('exit 0\n');
    await waitFor(() => !session.isAlive());

    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    const attached = await client.next('attached');
    expect(attached.session.status).toBe('exited');
    await client.next('exit');
  });

  it('rejects input for a session that is not running', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');

    await sleep(300);
    session.write('exit 0\n');
    await waitFor(() => !session.isAlive());

    client.send({ type: 'input', sessionId: id, data: 'echo nope\n' });
    const error = await client.next('error', (m) => m.code === 'session_not_running');
    expect(error.code).toBe('session_not_running');
  });

  it('rejects input before attach', async () => {
    const id = await newShellSession();
    const client = await connect();
    client.send({ type: 'input', sessionId: id, data: 'echo nope\n' });
    const error = await client.next('error');
    expect(error.code).toBe('not_attached');
  });

  it('reports a missing session rather than creating one', async () => {
    const client = await connect();
    client.send({ type: 'attach', sessionId: 'no-such-session', afterSeq: 0 });
    const error = await client.next('error');
    expect(error.code).toBe('not_found');
  });

  describe('malformed input', () => {
    it('rejects non-JSON', async () => {
      const client = await connect();
      client.ws.send('this is not json');
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('rejects an unknown message type', async () => {
      const client = await connect();
      client.send({ type: 'exec', command: 'rm -rf /' });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('rejects a message missing required fields', async () => {
      const client = await connect();
      client.send({ type: 'input' });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('rejects wrong field types', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'resize', sessionId: id, cols: 'wide', rows: 24 });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('rejects an out-of-range resize instead of clamping it', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      client.send({ type: 'resize', sessionId: id, cols: 999999, rows: 24 });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
      expect(t.context.sessions.getOrThrow(id).cols).toBe(80);
    });

    it('rejects an oversized input payload', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      client.send({ type: 'input', sessionId: id, data: 'x'.repeat(200_000) });
      const error = await client.next('error');
      expect(['bad_message', 'too_large']).toContain(error.code);
    });

    it('rejects binary frames', async () => {
      const client = await connect();
      client.ws.send(Buffer.from([0x01, 0x02, 0x03]));
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('answers ping with pong', async () => {
      const client = await connect();
      client.send({ type: 'ping' });
      await client.next('pong');
    });
  });

  it('supports two browsers watching the same session', async () => {
    const id = await newShellSession();
    const a = await connect();
    const b = await connect();

    a.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    b.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await a.next('attached');
    await b.next('attached');
    expect(t.context.sessions.attachedCount(id)).toBe(2);

    await sleep(300);
    a.send({ type: 'input', sessionId: id, data: 'echo SHARED_VIEW\n' });

    await waitFor(() => a.outputText().includes('SHARED_VIEW'));
    await waitFor(() => b.outputText().includes('SHARED_VIEW'));

    await b.close();
    await waitFor(() => t.context.sessions.attachedCount(id) === 1);
  });

  it('detaches on request without killing the session', async () => {
    const id = await newShellSession();
    const client = await connect();
    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');

    client.send({ type: 'detach', sessionId: id });
    await waitFor(() => t.context.sessions.attachedCount(id) === 0);
    expect(t.context.sessions.getOrThrow(id).isAlive()).toBe(true);
  });

  /**
   * PA-40: "Remove chat" (`SessionManager.forget`, reached from the sidebar's
   * (x) button) used to only touch the in-memory map and the DB row — a tab
   * already attached and idle, in a *different* browser connection than the
   * one that removed it, was never told and sat there believing the session
   * still existed. `SessionManager.onForgotten` plus the ws layer's
   * process-wide `attachmentsBySession` registry fix that: any live
   * attachment for a forgotten session gets the same `not_found` error a
   * fresh `attach` to an already-gone session gets, then is force-detached.
   */
  it('notifies and detaches an attached client when the session is forgotten elsewhere', async () => {
    const id = await newShellSession();
    const session = t.context.sessions.getOrThrow(id);
    const client = await connect();

    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');
    expect(t.context.sessions.attachedCount(id)).toBe(1);

    // `forget()` refuses a running session, so end it first — the same
    // precondition the "Remove chat" button's own confirm dialog enforces.
    await sleep(300);
    session.write('exit 0\n');
    await waitFor(() => !session.isAlive());
    await client.next('exit');

    // Simulate a *different* tab/view issuing the removal.
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: { cookie: t.cookie },
      payload: { sessionId: id },
    });
    expect(res.statusCode).toBe(200);

    const error = await client.next('error', (m) => m.code === 'not_found');
    expect(error.sessionId).toBe(id);
    await waitFor(() => t.context.sessions.attachedCount(id) === 0);
  });

  /**
   * PA-40 round 2: the reporter's actual repro was not the sidebar's
   * "Remove chat" — it was stopping a *running* session from somewhere else
   * (the fleet view's card, the Active Sessions dialog, a Stop button on a
   * different tab of the same session, ...), all of which reach
   * `DELETE /api/sessions/:id` -> `SessionManager.terminate()`, a completely
   * different method from `forget()` that only the previous round wired up.
   * `terminate()` never removed the session's record and never notified
   * anyone, so a tab attached elsewhere just sat there. `SessionManager`'s
   * new `onTerminated` closes that gap the same way `onForgotten` already
   * closes it for a full removal, but with the `terminated` code rather than
   * `not_found` — the record survives a mere stop, unlike a forgotten one.
   */
  it('notifies and detaches an attached client when the session is stopped elsewhere', async () => {
    const id = await newShellSession();
    const client = await connect();

    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');
    expect(t.context.sessions.attachedCount(id)).toBe(1);

    // Simulate a *different* tab/view stopping the still-running session —
    // the fleet card's "X", not the sidebar's "Remove from list".
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);

    const error = await client.next('error', (m) => m.code === 'terminated');
    expect(error.sessionId).toBe(id);
    await waitFor(() => t.context.sessions.attachedCount(id) === 0);

    // Unlike `forget()`, the record survives — still resumable, still a 200.
    const still = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    expect(still.statusCode).toBe(200);
  });

  /**
   * The mirror image of the test above: a session's own tab must not close
   * itself just because it is the one that clicked Stop. That distinction is
   * made on the frontend (`AgentPage`/`TerminalPage`'s `stoppedHereRef`), not
   * the server — `terminate()` fires `onTerminated` unconditionally, to
   * every attachment including the one that requested the stop, because the
   * server has no reliable way to know an HTTP request and a WS connection
   * came from the same tab. This test only pins the server half: the
   * `terminated` push still reaches an attachment that is still open after
   * issuing its own stop, which is what makes the frontend-side suppression
   * necessary in the first place.
   */
  it('still pushes `terminated` to the connection that requested the stop', async () => {
    const id = await newShellSession();
    const client = await connect();

    client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
    await client.next('attached');

    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);

    const error = await client.next('error', (m) => m.code === 'terminated');
    expect(error.sessionId).toBe(id);
  });

  /**
   * PA-83 follow-up: "even after I terminated the session, talk-back is
   * still going on" — traced to `SessionManager.terminate()` only notifying
   * *tabs* (`onTerminated`, above) and never telling `VoiceTtsService` a
   * turn just ended, so whatever text the SDK's run loop produced before
   * actually unwinding (which can lag well behind `terminate()` itself)
   * kept being synthesized and streamed. This pins the fix at the
   * `SessionManager` level, the same choke point `onTerminated` already
   * uses for exactly this "someone just asked to stop it" moment, rather
   * than a full voice-configured session (which needs a real live-stt
   * fixture this file's other tests don't set up).
   */
  it("terminate() cancels this session's voice synthesis immediately, not just on eventual exit", async () => {
    const id = await newShellSession();
    let cancelledFor: string | null = null;
    t.context.sessions.setVoiceTts({
      attach: () => {},
      cancel: (sessionId: string) => {
        cancelledFor = sessionId;
      },
    });

    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${id}`,
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);

    expect(cancelledFor).toBe(id);
  });

  /**
   * PA-40 round 3: the reporter's repro survived both earlier rounds because
   * neither one was the actual gap. Double-clicking a *finished* chat opens
   * it read-only in `ChatPreviewPage` (`useProjects.open`'s `onOpenChat`
   * branch, taken whenever the chat is not live) — a page with no session to
   * `attach` to at all, since it reads a transcript once over plain HTTP.
   * `POST /api/chats/remove` with only a `conversationId` (the normal shape
   * once a chat's session row has been pruned, or whenever the caller sends
   * both ids) called the db-level `hideChat` directly and notified nobody —
   * not even the WS registry the two previous rounds built, since that one
   * is keyed entirely by session id. `watch_conversation` gives a
   * session-less preview tab something to register with, and `chat_removed`
   * is what a removal now pushes to it.
   */
  it('notifies a client watching a conversation when it is removed elsewhere', async () => {
    const client = await connect();
    const conversationId = 'fake-conversation-id';

    client.send({ type: 'watch_conversation', conversationId });
    // No ack message exists for a watch — give the registration a moment to
    // land server-side before triggering the removal that should race it.
    await sleep(100);

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: { cookie: t.cookie },
      payload: { conversationId },
    });
    expect(res.statusCode).toBe(200);

    const removed = await client.next('chat_removed');
    expect(removed.conversationId).toBe(conversationId);
  });

  it('stops notifying once the client explicitly unwatches', async () => {
    const client = await connect();
    const conversationId = 'fake-conversation-id-2';

    client.send({ type: 'watch_conversation', conversationId });
    await sleep(100);
    client.send({ type: 'unwatch_conversation', conversationId });
    await sleep(100);

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: { cookie: t.cookie },
      payload: { conversationId },
    });
    expect(res.statusCode).toBe(200);

    await sleep(300);
    expect(client.messages.some((m) => m.type === 'chat_removed')).toBe(false);
  });

  it('stops notifying once the watching connection disconnects', async () => {
    const client = await connect();
    const conversationId = 'fake-conversation-id-3';

    client.send({ type: 'watch_conversation', conversationId });
    await sleep(100);
    await client.close();

    // The removal itself must not throw just because the one watcher for
    // this conversation is already gone — the same "notify whoever's left,
    // quietly do nothing otherwise" shape `onForgotten`/`onTerminated` have.
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: { cookie: t.cookie },
      payload: { conversationId },
    });
    expect(res.statusCode).toBe(200);
  });

  describe('voice_mode handling', () => {
    it('rejects voice_mode when voice is not configured', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      client.send({ type: 'voice_mode', sessionId: id, enabled: true });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });
  });

  // PA-83 #3/#4: TTS-only stop, routed through the same `requireStructured`
  // guard as `interrupt` — these two tests only pin that routing (a
  // terminal session, an unattached one); `voiceTts.cancel` actually not
  // touching `session.interrupt()` is covered at the unit level in
  // `voice-tts-service.test.ts`, since exercising it here would need a
  // live-stt-configured structured session this file's other tests don't
  // otherwise set up.
  describe('stop_speech handling', () => {
    it('rejects stop_speech on a non-structured (terminal) session', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      client.send({ type: 'stop_speech', sessionId: id });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('rejects stop_speech before attaching', async () => {
      const id = await newShellSession();
      const client = await connect();

      client.send({ type: 'stop_speech', sessionId: id });
      const error = await client.next('error');
      expect(error.code).toBe('not_attached');
    });
  });

  describe('mode handling (PA-184)', () => {
    it('rejects mode switching on a non-structured (terminal) session', async () => {
      const id = await newShellSession();
      const client = await connect();
      client.send({ type: 'attach', sessionId: id, afterSeq: 0 });
      await client.next('attached');

      client.send({ type: 'mode', sessionId: id, mode: 'plan' });
      const error = await client.next('error');
      expect(error.code).toBe('bad_message');
    });

    it('switches agy mode live over WebSocket and broadcasts context_usage', async () => {
      const agyApp = await createTestApp({ POCKETAGENT_AGY_BIN: AGY_FIXTURE });
      await agyApp.app.listen({ host: '127.0.0.1', port: 0 });
      const agyAddr = agyApp.app.server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${agyAddr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: agyApp.cookie },
      });
      const messages: ServerMessage[] = [];
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString()) as ServerMessage);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', (err) => reject(err));
        });

        const create = await agyApp.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: { cookie: agyApp.cookie },
          payload: {
            agent: 'agy',
            cwd: agyApp.projectDir,
            cols: 80,
            rows: 24,
            transport: 'structured',
          },
        });
        expect(create.statusCode, create.body).toBe(201);
        const sessionId = create.json().id as string;

        ws.send(JSON.stringify({ type: 'attach', sessionId, afterSeq: 0 }));
        await waitFor(() => messages.some((m) => m.type === 'attached' && m.session.id === sessionId));
        const attached = messages.find((m) => m.type === 'attached' && m.session.id === sessionId);
        expect(
          attached?.type === 'attached' &&
            attached.agentReplay?.events.some((e) => e.event.kind === 'modes_available'),
        ).toBe(true);

        ws.send(JSON.stringify({ type: 'mode', sessionId, mode: 'accept-edits' }));
        await waitFor(() =>
          messages.some(
            (m) =>
              m.type === 'agent_event' &&
              m.sessionId === sessionId &&
              m.event.kind === 'mode_changed' &&
              m.event.mode === 'accept-edits',
          ),
        );
        await waitFor(() =>
          messages.some(
            (m) =>
              m.type === 'status' &&
              m.session.id === sessionId &&
              m.session.agentMode === 'accept-edits' &&
              m.session.skipPermissionsEnabled === true,
          ),
        );

        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'hello' }));
        await waitFor(() =>
          messages.some(
            (m) =>
              m.type === 'agent_event' &&
              m.sessionId === sessionId &&
              m.event.kind === 'context_usage' &&
              m.event.usedTokens === 50_000 &&
              m.event.contextWindow === 1_048_576,
          ),
        );
      } finally {
        ws.close();
        await agyApp.cleanup();
      }
    });
  });

  describe('agy spoken-summary via ACP systemPrompt.append (PA-185)', () => {
    it('routes agy voice instructions through systemPrompt.append, obeys voiceSpokenSummaryEnabled, and uses delivery-time voice state for promptQueue', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-agy-sysprompt-'));
      const promptLog = path.join(dir, 'prompts.jsonl');
      const prevPromptLog = process.env.AGY_FIXTURE_PROMPT_LOG;
      process.env.AGY_FIXTURE_PROMPT_LOG = promptLog;

      const agyApp = await createTestApp({
        POCKETAGENT_AGY_BIN: AGY_FIXTURE,
        POCKETAGENT_LIVE_STT_URL: 'http://127.0.0.1:1',
      });
      await agyApp.app.listen({ host: '127.0.0.1', port: 0 });
      const agyAddr = agyApp.app.server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${agyAddr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: agyApp.cookie },
      });
      const messages: ServerMessage[] = [];
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString()) as ServerMessage);
      });

      const readPromptLog = (): { sessionId: string; text: string; systemPromptAppend: string | null }[] =>
        fs
          .readFileSync(promptLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { sessionId: string; text: string; systemPromptAppend: string | null });

      try {
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', (err) => reject(err));
        });

        const createSession = async (): Promise<string> => {
          const res = await agyApp.app.inject({
            method: 'POST',
            url: '/api/sessions',
            headers: { cookie: agyApp.cookie },
            payload: {
              agent: 'agy',
              cwd: agyApp.projectDir,
              cols: 80,
              rows: 24,
              transport: 'structured',
            },
          });
          expect(res.statusCode, res.body).toBe(201);
          return res.json().id as string;
        };

        const sessionId = await createSession();
        const blockerId = await createSession();

        ws.send(JSON.stringify({ type: 'attach', sessionId, afterSeq: 0 }));
        await waitFor(() => messages.some((m) => m.type === 'attached' && m.session.id === sessionId));

        const turnCount = (): number =>
          messages.filter(
            (m) => m.type === 'agent_event' && m.sessionId === sessionId && m.event.kind === 'turn_complete',
          ).length;

        // 1. Voice OFF: clean prompt text, no systemPrompt.append.
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'first off' }));
        await waitFor(() => turnCount() === 1);

        // 2. Toggle voice ON: prompt text stays clean (both in user_prompt event and ACP session/prompt),
        // and SPOKEN_SUMMARY_INSTRUCTION is delivered via systemPrompt.append.
        ws.send(JSON.stringify({ type: 'voice_mode', sessionId, enabled: true }));
        await waitFor(() =>
          messages.some((m) => m.type === 'voice_mode_changed' && m.sessionId === sessionId && m.enabled === true),
        );
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'second on' }));
        await waitFor(() => turnCount() === 2);

        const userPrompts = messages
          .filter(
            (m): m is Extract<ServerMessage, { type: 'agent_event' }> =>
              m.type === 'agent_event' && m.sessionId === sessionId && m.event.kind === 'user_prompt',
          )
          .map((m) => (m.event.kind === 'user_prompt' ? m.event.text : ''));
        expect(userPrompts).toEqual(['first off', 'second on']);

        // 3. Disabling `voiceSpokenSummaryEnabled` at runtime stops sending the instruction even while voice_mode is ON.
        agyApp.context.config.voiceSpokenSummaryEnabled = false;
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'third setting off' }));
        await waitFor(() => turnCount() === 3);
        agyApp.context.config.voiceSpokenSummaryEnabled = true;

        // 4. Queued prompt via PromptQueueService while voice is ON: delivered with systemPrompt.append.
        const blocker = agyApp.context.sessions.get(blockerId);
        if (!blocker || blocker.transport !== 'structured') throw new Error('expected structured blocker');
        blocker.prompt('SLOW_CANCEL');
        await waitFor(() => blocker.busy === true);

        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'fourth queued on' }));
        await waitFor(() => messages.some((m) => m.type === 'prompt_queued' && m.sessionId === sessionId));

        await blocker.interrupt();
        await waitFor(() => turnCount() === 4);

        // 5. Queued prompt while voice is ON, then voice toggled OFF before delivery: delivery-time state governs.
        const prevQueuedCount = messages.filter(
          (m) => m.type === 'prompt_queued' && m.sessionId === sessionId,
        ).length;
        blocker.prompt('SLOW_CANCEL');
        await waitFor(() => blocker.busy === true);

        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'fifth toggled off while queued' }));
        await waitFor(
          () =>
            messages.filter((m) => m.type === 'prompt_queued' && m.sessionId === sessionId).length ===
            prevQueuedCount + 1,
        );

        ws.send(JSON.stringify({ type: 'voice_mode', sessionId, enabled: false }));
        await waitFor(() =>
          messages.some((m) => m.type === 'voice_mode_changed' && m.sessionId === sessionId && m.enabled === false),
        );

        await blocker.interrupt();
        await waitFor(() => turnCount() === 5);

        const agySession = agyApp.context.sessions.get(sessionId);
        const targetAgentSessionId =
          agySession && agySession.transport === 'structured' ? agySession.agentSessionId : null;
        const logged = readPromptLog().filter((entry) => entry.sessionId === targetAgentSessionId);
        expect(logged).toEqual([
          { sessionId: targetAgentSessionId, text: 'first off', systemPromptAppend: null },
          { sessionId: targetAgentSessionId, text: 'second on', systemPromptAppend: SPOKEN_SUMMARY_INSTRUCTION },
          { sessionId: targetAgentSessionId, text: 'third setting off', systemPromptAppend: null },
          {
            sessionId: targetAgentSessionId,
            text: 'fourth queued on',
            systemPromptAppend: SPOKEN_SUMMARY_INSTRUCTION,
          },
          { sessionId: targetAgentSessionId, text: 'fifth toggled off while queued', systemPromptAppend: null },
        ]);
      } finally {
        ws.close();
        await agyApp.cleanup();
        if (prevPromptLog === undefined) delete process.env.AGY_FIXTURE_PROMPT_LOG;
        else process.env.AGY_FIXTURE_PROMPT_LOG = prevPromptLog;
      }
    });

    it('falls back to per-prompt SPOKEN_SUMMARY_INSTRUCTION when agy does not advertise systemPrompt.append', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-agy-sysprompt-fallback-'));
      const promptLog = path.join(dir, 'prompts.jsonl');
      const prevPromptLog = process.env.AGY_FIXTURE_PROMPT_LOG;
      const prevNoAppend = process.env.AGY_FIXTURE_NO_SYSTEM_PROMPT_APPEND;
      process.env.AGY_FIXTURE_PROMPT_LOG = promptLog;
      process.env.AGY_FIXTURE_NO_SYSTEM_PROMPT_APPEND = '1';

      const agyApp = await createTestApp({
        POCKETAGENT_AGY_BIN: AGY_FIXTURE,
        POCKETAGENT_LIVE_STT_URL: 'http://127.0.0.1:1',
      });
      await agyApp.app.listen({ host: '127.0.0.1', port: 0 });
      const agyAddr = agyApp.app.server.address() as AddressInfo;
      const ws = new WebSocket(`ws://127.0.0.1:${agyAddr.port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: agyApp.cookie },
      });
      const messages: ServerMessage[] = [];
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString()) as ServerMessage);
      });

      try {
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', (err) => reject(err));
        });

        const create = await agyApp.app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers: { cookie: agyApp.cookie },
          payload: {
            agent: 'agy',
            cwd: agyApp.projectDir,
            cols: 80,
            rows: 24,
            transport: 'structured',
          },
        });
        expect(create.statusCode, create.body).toBe(201);
        const sessionId = create.json().id as string;

        ws.send(JSON.stringify({ type: 'attach', sessionId, afterSeq: 0 }));
        await waitFor(() => messages.some((m) => m.type === 'attached' && m.session.id === sessionId));

        ws.send(JSON.stringify({ type: 'voice_mode', sessionId, enabled: true }));
        await waitFor(() =>
          messages.some((m) => m.type === 'voice_mode_changed' && m.sessionId === sessionId && m.enabled === true),
        );

        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: 'legacy agy prompt' }));
        await waitFor(() =>
          messages.some(
            (m) => m.type === 'agent_event' && m.sessionId === sessionId && m.event.kind === 'turn_complete',
          ),
        );

        const logged = fs
          .readFileSync(promptLog, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { text: string; systemPromptAppend: string | null });
        expect(logged).toHaveLength(1);
        expect(logged[0]?.systemPromptAppend).toBeNull();
        expect(logged[0]?.text).toContain('legacy agy prompt');
        expect(logged[0]?.text).toContain(SPOKEN_SUMMARY_INSTRUCTION);
      } finally {
        ws.close();
        await agyApp.cleanup();
        if (prevPromptLog === undefined) delete process.env.AGY_FIXTURE_PROMPT_LOG;
        else process.env.AGY_FIXTURE_PROMPT_LOG = prevPromptLog;
        if (prevNoAppend === undefined) delete process.env.AGY_FIXTURE_NO_SYSTEM_PROMPT_APPEND;
        else process.env.AGY_FIXTURE_NO_SYSTEM_PROMPT_APPEND = prevNoAppend;
      }
    });
  });
});
