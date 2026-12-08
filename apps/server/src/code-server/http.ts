import http from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  bodyFramingFor,
  errorCodeOf,
  resolveClientIp,
  resolveClientProto,
} from '@pocketagent/node-kit';
import { codeServerDownstreamHeaders, codeServerUpstreamHeaders } from './headers.js';
import type { CodeServerTarget } from './target.js';

/**
 * Hardening headers for error replies written directly by PocketAgent on a
 * hijacked `/code/*` response (where Fastify's `onSend` hook does not run).
 */
const ERROR_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
} as const;

export interface ProxyCodeServerHttpOptions {
  readonly target: CodeServerTarget;
  /** Stripped upstream path + query (e.g. `/?folder=%2Frepo` or `/static/app.js`). */
  readonly upstreamPath: string;
  /**
   * PA-238: true when this request arrived from a bound Hub (`pah_`). Allows
   * trusting the authenticated Hub's `X-Forwarded-Proto`/`X-Forwarded-For` and
   * preserving `/h/<hostId>/code...` redirects for Hub-proxied code-server.
   */
  readonly viaHub?: boolean;
  /** Whether `config.trustProxy` is enabled on this server. */
  readonly trustProxy?: boolean;
  /**
   * PA-223: serialized PocketAgent `Set-Cookie` header when sliding expiry
   * extended the browser session on this request. Because `reply.hijack()`
   * bypasses Fastify's `onSend` hook and `codeServerDownstreamHeaders` drops
   * every upstream `Set-Cookie`, emitting this here keeps the browser cookie
   * synced with `auth_sessions` on proxied `/code/*` HTTP traffic.
   */
  readonly setCookieHeader?: string;
}

/**
 * Reverse-proxy one HTTP request under `/code/*` to the local code-server
 * target (Unix socket or loopback HTTP) and stream the response back.
 *
 * Uses `reply.hijack()` for two load-bearing reasons:
 *   1. `APP_CSP` (in `app.ts`'s `onSend` hook) would break VS Code / code-server's
 *      inline bootstrap scripts, webviews, and `blob:` workers; hijacking lets
 *      code-server's own response headers govern `/code/*` while stripping
 *      `Set-Cookie` and hop-by-hop headers.
 *   2. Request and response streams pass through byte-for-byte without JSON
 *      parsing, buffering, or content-length guessing; explicit body framing
 *      (`bodyFramingFor`) prevents request smuggling on pooled sockets.
 */
export async function proxyCodeServerHttp(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ProxyCodeServerHttpOptions,
): Promise<void> {
  const framing = bodyFramingFor(request.headers);
  const host = request.headers.host ?? (options.target.kind === 'http' ? options.target.host : 'localhost');
  const viaHub = options.viaHub === true;
  const trustProxy = options.trustProxy === true || viaHub;
  const clientIp = viaHub ? resolveClientIp(request.raw, trustProxy) : request.ip;
  const clientProto = viaHub ? resolveClientProto(request.raw, trustProxy) : request.protocol;
  const headers = codeServerUpstreamHeaders(request.headers, {
    host,
    clientIp,
    clientProto,
    framing,
  });

  reply.hijack();
  const raw = reply.raw;
  const errorHeaders: Record<string, string> =
    options.setCookieHeader === undefined
      ? { ...ERROR_HEADERS }
      : { ...ERROR_HEADERS, 'set-cookie': options.setCookieHeader };

  const requestOpts: http.RequestOptions =
    options.target.kind === 'unix'
      ? {
          socketPath: options.target.socketPath,
          method: request.method,
          path: options.upstreamPath,
          headers,
        }
      : {
          protocol: 'http:',
          hostname: options.target.hostname,
          port: options.target.port,
          method: request.method,
          path: options.upstreamPath,
          headers,
        };

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const upstream = http.request(requestOpts, (response) => {
      const outHeaders = codeServerDownstreamHeaders(response.headers, {
        target: options.target,
        viaHub,
      });
      if (options.setCookieHeader !== undefined) {
        outHeaders['set-cookie'] = options.setCookieHeader;
      }
      raw.writeHead(response.statusCode ?? 502, outHeaders);
      response.pipe(raw);
      response.on('end', done);
      response.on('error', () => {
        raw.destroy();
        done();
      });
    });

    upstream.on('error', (error: Error) => {
      // Log only a stable transport error code — never the socket path, URL
      // query, headers, cookies, or body.
      request.log.warn({ errCode: errorCodeOf(error) }, 'code-server proxy request failed');
      if (!raw.headersSent) {
        raw.writeHead(502, errorHeaders);
        raw.end(
          JSON.stringify({
            error: {
              code: 'code_server_unreachable',
              message: 'Could not reach local code-server.',
            },
          }),
        );
      } else {
        raw.destroy();
      }
      done();
    });

    // If the browser disconnects mid-response, stop asking code-server to finish.
    // Guard on `!raw.writableEnded` so normal completion preserves pooled sockets.
    raw.on('close', () => {
      if (!raw.writableEnded) {
        upstream.destroy();
        done();
      }
    });

    if (framing.kind === 'none') {
      // No framing means no body: drain anything the client sent regardless and
      // never pipe unframed bytes onto a pooled socket.
      request.raw.resume();
      upstream.end();
    } else {
      request.raw.pipe(upstream);
    }
  });
}
