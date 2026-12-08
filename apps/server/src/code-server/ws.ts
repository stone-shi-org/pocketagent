import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { codeServerUpstreamHeaders } from './headers.js';
import type { CodeServerSocketRegistry } from './sockets.js';
import type { CodeServerTarget } from './target.js';

/**
 * Bounds ONLY the initial upgrade dial handshake — never an established
 * code-server WebSocket, which carries interactive editor/terminal state and
 * may idle for hours.
 */
export const CODE_SERVER_DIAL_TIMEOUT_MS = 10_000;

export interface CodeServerWsSpliceOptions {
  readonly target: CodeServerTarget;
  /** Stripped upstream path + query (e.g. `/?reconnectionToken=...`). */
  readonly upstreamPath: string;
  /** PocketAgent browser session id used as revocation key in `sockets`. */
  readonly sessionId: string;
  /** Non-reversible SHA-256 prefix for lifecycle audit logs (never the raw cookie). */
  readonly sessionIdPrefix: string;
  readonly clientIp: string | undefined;
  readonly clientProto: string;
  readonly sockets: CodeServerSocketRegistry;
  readonly log: {
    info: (obj: unknown, msg: string) => void;
    warn: (obj: unknown, msg: string) => void;
  };
}

function setNoDelay(socket: Duplex): void {
  const candidate = socket as Duplex & { setNoDelay?: (value: boolean) => void };
  candidate.setNoDelay?.(true);
}

/**
 * Extract a stable error code (e.g. `ENOENT`, `ECONNREFUSED`, `ECONNRESET`)
 * rather than `err.message`, which on Unix domain sockets embeds the local
 * socket filesystem path.
 */
function errorCodeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code === 'string' && code.length > 0) return code;
  if (err instanceof Error && err.name) return err.name;
  return 'UNKNOWN';
}

/**
 * Refuse an upgrade before anything upstream is dialed.
 *
 * Node's `http.Server` removes its default socket `'error'` listener when the
 * `'upgrade'` event fires, so an unauthenticated peer that resets the TCP
 * connection (`RST`) while the refusal status line is written would emit an
 * unhandled `ECONNRESET`/`EPIPE` and crash the process unless an `'error'`
 * listener is attached first. Waits on the write callback before destroying so
 * the status line flushes cleanly for well-behaved clients.
 */
export function refuseCodeServerUpgrade(socket: Duplex, status: number, reason: string): void {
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
 * Splice a `/code/*` WebSocket through to local code-server at the TCP/Unix
 * socket level (PA-228).
 *
 * Mirrors `apps/hub/src/proxy/ws.ts` deliberately: there is NO WebSocket
 * library, NO frame parser, NO `message` event, and NO compression termination
 * on this path. Once the `101 Switching Protocols` head is relayed (with any
 * `Set-Cookie` stripped), the two sockets are `pipe()`d verbatim. Editor and
 * integrated-terminal traffic is terminal I/O and cannot be logged or buffered
 * by construction.
 */
export function spliceCodeServerWebSocket(
  request: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  options: CodeServerWsSpliceOptions,
): void {
  const host =
    request.headers.host ?? (options.target.kind === 'http' ? options.target.host : 'localhost');
  const headers = codeServerUpstreamHeaders(request.headers, {
    host,
    clientIp: options.clientIp,
    clientProto: options.clientProto,
  });
  // Hop-by-hop upgrade headers are re-added explicitly for our upstream dial.
  // Every `Sec-WebSocket-*` header passes through untouched so compression and
  // subprotocols negotiate end-to-end between the browser and code-server.
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';

  const requestOpts: http.RequestOptions =
    options.target.kind === 'unix'
      ? {
          socketPath: options.target.socketPath,
          method: 'GET',
          path: options.upstreamPath,
          headers,
        }
      : {
          protocol: 'http:',
          hostname: options.target.hostname,
          port: options.target.port,
          method: 'GET',
          path: options.upstreamPath,
          headers,
        };

  const upstream = http.request(requestOpts);

  const openedAt = Date.now();
  let upgraded = false;
  let revokedDuringDial = false;

  // Track the in-flight dial immediately so revoking the session mid-handshake
  // aborts it without waiting for the upstream handshake to complete.
  let detach: (() => void) | null = options.sockets.track(options.sessionId, {
    destroy: () => {
      revokedDuringDial = true;
      upstream.destroy();
      clientSocket.destroy();
    },
  });

  const detachCurrent = (): void => {
    if (detach !== null) {
      detach();
      detach = null;
    }
  };

  const abandonDial = (): void => {
    if (!upgraded) {
      detachCurrent();
      upstream.destroy();
    }
  };
  clientSocket.once('close', abandonDial);

  upstream.setTimeout(CODE_SERVER_DIAL_TIMEOUT_MS, () => {
    if (!upgraded) {
      detachCurrent();
      options.log.warn(
        { sessionIdPrefix: options.sessionIdPrefix },
        'code-server websocket dial timed out',
      );
      upstream.destroy();
      refuseCodeServerUpgrade(clientSocket, 504, 'Gateway Timeout');
    }
  });

  const finish = (why: string): void => {
    if (detach === null) return;
    detach();
    detach = null;
    options.log.info(
      { sessionIdPrefix: options.sessionIdPrefix, durationMs: Date.now() - openedAt, why },
      'proxied code-server websocket closed',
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

    // Relay the 101 status line and headers verbatim EXCEPT drop any
    // `Set-Cookie` header so code-server can never write cookies on
    // PocketAgent's origin even during a WebSocket handshake.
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

    detach = options.sockets.track(options.sessionId, clientSocket, upstreamSocket);

    // Push any already-buffered post-handshake bytes back onto the readable
    // side of the socket they arrived on before piping.
    if (head.length > 0) clientSocket.unshift(head);
    if (upstreamHead.length > 0) upstreamSocket.unshift(upstreamHead);

    const onError = (err: Error): void => {
      options.log.warn(
        { sessionIdPrefix: options.sessionIdPrefix, errCode: errorCodeOf(err) },
        'proxied code-server websocket error',
      );
      clientSocket.destroy();
      upstreamSocket.destroy();
      finish('error');
    };
    clientSocket.on('error', onError);
    upstreamSocket.on('error', onError);
    clientSocket.on('close', () => {
      upstreamSocket.destroy();
      finish('client closed');
    });
    // Leave graceful teardown to `pipe()` so an upstream close frame flushes
    // to the browser before the client socket ends.
    upstreamSocket.on('close', () => finish('upstream closed'));

    // Dumb pipe: zero frame inspection, zero logging, zero buffering.
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);

    options.log.info(
      { sessionIdPrefix: options.sessionIdPrefix },
      'proxied code-server websocket opened',
    );
  });

  upstream.on('response', (response) => {
    response.resume();
    detachCurrent();
    options.log.warn(
      { sessionIdPrefix: options.sessionIdPrefix, status: response.statusCode },
      'code-server refused websocket upgrade',
    );
    refuseCodeServerUpgrade(clientSocket, response.statusCode ?? 502, 'Upgrade Refused');
  });

  upstream.on('error', (error: Error) => {
    detachCurrent();
    options.log.warn(
      { sessionIdPrefix: options.sessionIdPrefix, errCode: errorCodeOf(error) },
      'code-server websocket dial failed',
    );
    if (!clientSocket.destroyed) {
      refuseCodeServerUpgrade(clientSocket, 502, 'Bad Gateway');
    }
  });

  clientSocket.on('error', () => {
    detachCurrent();
    upstream.destroy();
    clientSocket.destroy();
  });
  upstream.end();
}
