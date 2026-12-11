import type { FastifyPluginAsync } from 'fastify';
import {
  CLIENT_ERROR_DEFAULT_LIST_LIMIT,
  CLIENT_ERROR_MAX_BATCH_BYTES,
  CLIENT_ERROR_MAX_LIST_LIMIT,
  ClientErrorBatchRequest,
  ClientErrorDevice,
  ClientErrorKind,
  type ClearClientErrorsResponse,
  type ClientErrorBatchResponse,
  type ClientErrorListResponse,
} from '@pocketagent/protocol';
import { sessionIdPrefix } from '@pocketagent/node-kit';

/**
 * Frontend crash & unhandled error collection routes.
 *
 * Security invariants:
 * - Never listed in `PUBLIC_API_PATHS`: every request requires an authenticated
 *   browser cookie session (never `pam_`, `phm_`, `pax_`, or `pah_` tokens).
 * - `POST /api/client-errors` caps body size at 64 KB and batch size at 25 events.
 */
export const clientErrorsRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/api/client-errors',
    {
      bodyLimit: CLIENT_ERROR_MAX_BATCH_BYTES,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      const session = request.authSession;
      if (!session || request.hubPrincipal || request.mcpPrincipal || request.pageWatchPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'Client error logs require an authenticated browser session.',
          },
        });
      }

      const parsed = ClientErrorBatchRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid client error batch.',
          },
        });
      }

      const fallbackUa = request.headers['user-agent'];
      const recorded = app.pocket.clientErrors.recordBatch(parsed.data.events, {
        fallbackUserAgent: typeof fallbackUa === 'string' ? fallbackUa : null,
        sessionPrefix: sessionIdPrefix(session.id),
      });

      for (const ev of parsed.data.events) {
        request.log.warn(
          {
            clientError: {
              kind: ev.kind,
              device: ev.device,
              boundary: ev.boundary ?? null,
              route: ev.route ?? null,
              appVersion: ev.appVersion ?? null,
              message: ev.message.slice(0, 300),
            },
          },
          'frontend client error reported',
        );
      }

      const response: ClientErrorBatchResponse = { recorded };
      return reply.header('cache-control', 'no-store').send(response);
    },
  );

  app.get<{
    Querystring: { limit?: string; device?: string; kind?: string; format?: string };
  }>('/api/client-errors', async (request, reply) => {
    const session = request.authSession;
    if (!session || request.hubPrincipal || request.mcpPrincipal || request.pageWatchPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Client error logs require an authenticated browser session.',
        },
      });
    }

    let limit = CLIENT_ERROR_DEFAULT_LIST_LIMIT;
    if (request.query.limit !== undefined && request.query.limit.trim() !== '') {
      if (!/^\d+$/.test(request.query.limit.trim())) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: `limit must be an integer between 1 and ${CLIENT_ERROR_MAX_LIST_LIMIT}.`,
          },
        });
      }
      const parsedLimit = Number(request.query.limit.trim());
      if (
        !Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > CLIENT_ERROR_MAX_LIST_LIMIT
      ) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: `limit must be an integer between 1 and ${CLIENT_ERROR_MAX_LIST_LIMIT}.`,
          },
        });
      }
      limit = parsedLimit;
    }

    let device: ClientErrorDevice | undefined;
    if (request.query.device !== undefined && request.query.device.trim() !== '') {
      const parsedDevice = ClientErrorDevice.safeParse(request.query.device.trim());
      if (!parsedDevice.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid device filter.' },
        });
      }
      device = parsedDevice.data;
    }

    let kind: ClientErrorKind | undefined;
    if (request.query.kind !== undefined && request.query.kind.trim() !== '') {
      const parsedKind = ClientErrorKind.safeParse(request.query.kind.trim());
      if (!parsedKind.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid kind filter.' },
        });
      }
      kind = parsedKind.data;
    }

    const result = app.pocket.clientErrors.list({
      limit,
      ...(device ? { device } : {}),
      ...(kind ? { kind } : {}),
    });

    if (request.query.format === 'jsonl') {
      const ndjson =
        result.errors.length > 0
          ? `${result.errors.map((e) => JSON.stringify(e)).join('\n')}\n`
          : '';
      return reply
        .header('cache-control', 'no-store')
        .header('content-type', 'application/x-ndjson; charset=utf-8')
        .header('content-disposition', 'attachment; filename="client-errors.jsonl"')
        .send(ndjson);
    }

    const response: ClientErrorListResponse = result;
    return reply.header('cache-control', 'no-store').send(response);
  });

  app.delete('/api/client-errors', async (request, reply) => {
    const session = request.authSession;
    if (!session || request.hubPrincipal || request.mcpPrincipal || request.pageWatchPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Client error logs require an authenticated browser session.',
        },
      });
    }

    const deleted = app.pocket.clientErrors.clear();
    const response: ClearClientErrorsResponse = { deleted };
    return reply.header('cache-control', 'no-store').send(response);
  });
};
