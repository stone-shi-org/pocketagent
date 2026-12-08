import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { URL } from 'node:url';
import { errorCodeOf } from '@pocketagent/node-kit';
import { upstreamHeaders } from './headers.js';
import type { DestroyableHandle, SocketRegistry } from './sockets.js';

/**
 * How long to wait for a backend to answer an upgrade handshake.
 *
 * Deliberately bounded, unlike everything about an *established* session:
 * see `abandonDial` for why a stalled handshake is not work in progress.
 */
export const DIAL_TIMEOUT_MS = 10_000;

export interface WsSpliceOptions {
  readonly baseUrl: string;
  readonly credential: string;
  readonly upstreamPath: string;
  readonly hostId: string;
  /**
   * PA-238: when set (used for `/h/<id>/code/*`), the connection and its
   * in-flight dial are also tracked under this Hub browser session id so
   * logout, per-session revocation, or idle/absolute expiry immediately tears
   * it down without disturbing sibling sessions.
   */
  readonly sessionId?: string;
  /** Non-reversible SHA-256 prefix for lifecycle audit logs (never the raw cookie). */
  readonly sessionIdPrefix?: string;
  readonly clientIp: string | undefined;
  readonly clientProto: string;
  readonly sockets: SocketRegistry;
  readonly log: {
    info: (obj: unknown, msg: string) => void;
    warn: (obj: unknown, msg: string) => void;
  };
}

/** `net.Socket.setNoDelay`, if this duplex happens to be one. */
function setNoDelay(socket: Duplex): void {
  const candidate = socket as Duplex & { setNoDelay?: (value: boolean) => void };
  candidate.setNoDelay?.(true);
}

/**
 * Refuse an upgrade before anything upstream is dialed.
 *
 * Node's `http.Server` removes its default socket `'error'` listener when the
 * `'upgrade'` event fires, so an unauthenticated peer that resets the TCP
 * connection (`RST`) while the refusal status line is written would emit an
 * unhandled `ECONNRESET`/`EPIPE` and crash the process unless an `'error'`
 * listener is attached first. The destroy waits on the write callback so the
 * status line flushes cleanly for well-behaved clients.
 */
export function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  if (socket.listenerCount('error') === 0) {
    socket.on('error', () => {
      socket.destroy();
    });
  }
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  );
}

/**
 * Splice a WebSocket through to a backend at the TCP level.
 *
 * This is PA-66's second hard constraint, and the shape of the solution is the
 * argument for it. "Terminal I/O is never logged or persisted" now has to hold
 * in a second process, and the way to make that true is not to be careful — it
 * is to have nothing that *could* log a frame.
 *
 * So the Hub has no WebSocket library on this path. It does not construct a
 * `WebSocket`, never sees a `message` event, owns no frame parser, and takes
 * no part in the `permessage-deflate` negotiation (the extension header passes
 * through untouched, so compression is agreed end to end between the browser
 * and the backend, and the Hub could not decompress a frame if it wanted to).
 * Once the 101 is relayed (with any `Set-Cookie` stripped), the two sockets are
 * `pipe()`d and the Hub is a pair of file descriptors. Backpressure,
 * fragmentation, ping/pong, binary/text and close codes are all *not handled*
 * — which is precisely correct, because none of them are the Hub's to interpret.
 * PA-61's 4001 protocol-mismatch close and its reason string therefore reach
 * the browser byte-identical.
 */
export function spliceWebSocket(
  request: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  options: WsSpliceOptions,
): void {
  // Attach a client `'error'` listener IMMEDIATELY before any URL parsing,
  // refusal write, or upstream dial so callers can safely detach their
  // pre-splice handler after this call returns with zero gap.
  let activeUpstream: http.ClientRequest | null = null;
  let detach: (() => void) | null = null;
  const detachCurrent = (): void => {
    if (detach !== null) {
      detach();
      detach = null;
    }
  };
  const onPreUpgradeClientError = (): void => {
    detachCurrent();
    activeUpstream?.destroy();
    clientSocket.destroy();
  };
  clientSocket.on('error', onPreUpgradeClientError);

  let target: URL;
  try {
    target = new URL(options.upstreamPath, options.baseUrl);
  } catch {
    refuseUpgrade(clientSocket, 502, 'Bad Gateway');
    return;
  }

  const headers = upstreamHeaders(request.headers, {
    host: target.host,
    credential: options.credential,
    clientIp: options.clientIp,
    clientProto: options.clientProto,
  });
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';

  const transport = target.protocol === 'https:' ? https : http;
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    method: 'GET',
    path: `${target.pathname}${target.search}`,
    headers,
  });
  activeUpstream = upstream;

  const openedAt = Date.now();
  let upgraded = false;
  let revokedDuringDial = false;

  const logMeta =
    options.sessionIdPrefix !== undefined
      ? { hostId: options.hostId, sessionIdPrefix: options.sessionIdPrefix }
      : { hostId: options.hostId };

  const trackHandles = (...handles: DestroyableHandle[]): (() => void) =>
    options.sessionId !== undefined
      ? options.sockets.trackForSession(options.hostId, options.sessionId, ...handles)
      : options.sockets.track(options.hostId, ...handles);

  // Track the in-flight dial immediately so revoking the session or removing /
  // disabling the host mid-handshake aborts it cleanly without waiting.
  detach = trackHandles({
    destroy: () => {
      revokedDuringDial = true;
      upstream.destroy();
      clientSocket.destroy();
    },
  });

  const abandonDial = (): void => {
    if (!upgraded) {
      detachCurrent();
      upstream.destroy();
    }
  };
  clientSocket.once('close', abandonDial);

  upstream.setTimeout(DIAL_TIMEOUT_MS, () => {
    if (!upgraded) {
      detachCurrent();
      options.log.warn(logMeta, 'websocket dial timed out');
      upstream.destroy();
      refuseUpgrade(clientSocket, 504, 'Gateway Timeout');
    }
  });

  const finish = (why: string): void => {
    if (detach === null) return;
    detach();
    detach = null;
    options.log.info(
      { ...logMeta, durationMs: Date.now() - openedAt, why },
      'proxied websocket closed',
    );
  };

  upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
    upgraded = true;
    clientSocket.off('close', abandonDial);
    upstream.setTimeout(0);
    // Replace the pre-upgrade dial handle with the established socket pair.
    detachCurrent();

    if (revokedDuringDial || clientSocket.destroyed) {
      upstreamSocket.destroy();
      clientSocket.destroy();
      return;
    }

    // Relay the backend's 101 status line and headers verbatim EXCEPT drop any
    // `Set-Cookie` header so neither a backend nor code-server behind it can
    // write cookies on the Hub's origin during a WebSocket handshake.
    const raw = upstreamResponse.rawHeaders;
    const lines: string[] = [
      `HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? 'Switching Protocols'}`,
    ];
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i];
      if (name === undefined || name.toLowerCase() === 'set-cookie') continue;
      lines.push(`${name}: ${raw[i + 1] ?? ''}`);
    }
    clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);

    setNoDelay(clientSocket);
    setNoDelay(upstreamSocket);

    detach = trackHandles(clientSocket, upstreamSocket);

    if (head.length > 0) clientSocket.unshift(head);
    if (upstreamHead.length > 0) upstreamSocket.unshift(upstreamHead);

    const onError = (err: Error): void => {
      options.log.warn({ ...logMeta, errCode: errorCodeOf(err) }, 'proxied websocket error');
      clientSocket.destroy();
      upstreamSocket.destroy();
      finish('error');
    };
    // Attach post-upgrade error handler BEFORE detaching the pre-upgrade one
    // so there is never an instant with zero error listeners on `clientSocket`.
    clientSocket.on('error', onError);
    clientSocket.off('error', onPreUpgradeClientError);
    upstreamSocket.on('error', onError);

    clientSocket.on('close', () => {
      upstreamSocket.destroy();
      finish('client closed');
    });
    upstreamSocket.on('close', () => finish('host closed'));

    // Dumb pipe: zero frame inspection, zero logging, zero buffering.
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);

    options.log.info(logMeta, 'proxied websocket opened');
  });

  upstream.on('response', (response) => {
    response.resume();
    detachCurrent();
    options.log.warn(
      { ...logMeta, status: response.statusCode },
      'host refused the websocket upgrade',
    );
    refuseUpgrade(clientSocket, response.statusCode ?? 502, 'Upgrade Refused');
  });

  upstream.on('error', (error: Error) => {
    detachCurrent();
    options.log.warn({ ...logMeta, errCode: errorCodeOf(error) }, 'websocket dial failed');
    if (!clientSocket.destroyed) {
      refuseUpgrade(clientSocket, 502, 'Bad Gateway');
    }
  });

  upstream.end();
}
