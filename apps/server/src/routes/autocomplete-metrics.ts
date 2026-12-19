import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  AUTOCOMPLETE_EVENTS_MAX_ROWS,
  AUTOCOMPLETE_METRICS_MAX_BATCH_BYTES,
  AUTOCOMPLETE_METRICS_RETENTION_DAYS,
  AutocompleteMetricsBatchRequest,
  AutocompleteSurfaceFilter,
  type AutocompleteMetricsBatchResponse,
  type AutocompleteStatsResponse,
  type ClearAutocompleteMetricsResponse,
} from '@pocketagent/protocol';
import { auditConfigChange } from './shared.js';

/**
 * PA-246: Identical auth boundary to `routes/prompt-history.ts` — cookie
 * session or bound Hub credential (`pah_`) ONLY. External `pam_` / `phm_` /
 * `pan_` / `pax_` tokens already get 401 from `app.ts`'s `onRequest` hook;
 * this guard also refuses in-process MCP principals (`InternalApiClient`).
 */
function refuseDisallowedPrincipal(request: FastifyRequest, reply: FastifyReply): boolean {
  if (
    request.mcpPrincipal !== undefined ||
    request.pageWatchPrincipal !== undefined ||
    (!request.authSession && !request.hubPrincipal)
  ) {
    void reply.code(403).send({
      error: {
        code: 'forbidden',
        message: 'Autocomplete metrics are only reachable with a browser session or bound Hub credential.',
      },
    });
    return true;
  }
  return false;
}

function parseSinceQuery(raw: string | undefined): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return { ok: true, value: parsed };
    return { ok: false };
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate >= 0) {
    return { ok: true, value: Math.floor(parsedDate) };
  }
  return { ok: false };
}

function parseLimitQuery(raw: string | undefined): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > AUTOCOMPLETE_EVENTS_MAX_ROWS) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

function parseDaysQuery(raw: string | undefined): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: 7 };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > AUTOCOMPLETE_METRICS_RETENTION_DAYS) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

function parseSurfaceQuery(
  raw: string | undefined,
): { ok: true; value: AutocompleteSurfaceFilter } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: 'all' };
  const parsed = AutocompleteSurfaceFilter.safeParse(raw.trim());
  if (!parsed.success) return { ok: false };
  return { ok: true, value: parsed.data };
}

/**
 * PA-246: Autocomplete metrics & bounded event log routes.
 *
 * Security & privacy invariants:
 * - Cookie session or bound Hub credential (`pah_`) ONLY; never reachable from
 *   `/mcp`, `pam_` / `phm_` / `pax_` tokens, or `isAllowedProvisionRoute`.
 * - `POST /api/autocomplete/metrics` enforces both the 64 KB body cap and the
 *   200-event batch cap.
 * - Prompt/suggestion text is never logged and is dropped unconditionally by
 *   `AutocompleteMetricsStore` whenever `autocompleteLogText` is off.
 * - Token/usage fields are strictly server-only (PA-308); any client-supplied
 *   token fields on `POST /api/autocomplete/metrics` are stripped by Zod and
 *   ignored by `recordClientBatch`.
 */
export const autocompleteMetricsRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/api/autocomplete/metrics',
    { bodyLimit: AUTOCOMPLETE_METRICS_MAX_BATCH_BYTES },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;

      const parsed = AutocompleteMetricsBatchRequest.safeParse(request.body);
      if (!parsed.success) {
        // Never echo request body or optional text fields in validation errors.
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid autocomplete metrics batch.',
          },
        });
      }

      const recorded = app.pocket.autocompleteMetrics.recordClientBatch(parsed.data.events);
      const response: AutocompleteMetricsBatchResponse = { recorded };
      return reply.header('cache-control', 'no-store').send(response);
    },
  );

  app.get<{ Querystring: { days?: string; surface?: string } }>(
    '/api/autocomplete/stats',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;

      const daysParsed = parseDaysQuery(request.query.days);
      if (!daysParsed.ok) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: `days must be an integer between 1 and ${AUTOCOMPLETE_METRICS_RETENTION_DAYS}.`,
          },
        });
      }
      const surfaceParsed = parseSurfaceQuery(request.query.surface);
      if (!surfaceParsed.ok) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: 'surface must be one of: all, prompt, note.',
          },
        });
      }

      const stats: AutocompleteStatsResponse = app.pocket.autocompleteMetrics.getStats(
        daysParsed.value,
        undefined,
        surfaceParsed.value,
      );
      return reply.header('cache-control', 'no-store').send(stats);
    },
  );

  app.get<{ Querystring: { since?: string; limit?: string; surface?: string } }>(
    '/api/autocomplete/events',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;

      const sinceParsed = parseSinceQuery(request.query.since);
      if (!sinceParsed.ok) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: 'since must be a non-negative epoch millisecond timestamp or ISO-8601 date.',
          },
        });
      }
      const limitParsed = parseLimitQuery(request.query.limit);
      if (!limitParsed.ok) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: `limit must be an integer between 1 and ${AUTOCOMPLETE_EVENTS_MAX_ROWS}.`,
          },
        });
      }
      const surfaceParsed = parseSurfaceQuery(request.query.surface);
      if (!surfaceParsed.ok) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: 'surface must be one of: all, prompt, note.',
          },
        });
      }

      const events = app.pocket.autocompleteMetrics.listEvents({
        ...(sinceParsed.value !== undefined ? { since: sinceParsed.value } : {}),
        ...(limitParsed.value !== undefined ? { limit: limitParsed.value } : {}),
        ...(surfaceParsed.value !== 'all' ? { surface: surfaceParsed.value } : {}),
      });
      const ndjson = events.length > 0 ? `${events.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
      return reply
        .header('cache-control', 'no-store')
        .header('content-type', 'application/x-ndjson; charset=utf-8')
        .header('content-disposition', 'attachment; filename="autocomplete-events.jsonl"')
        .send(ndjson);
    },
  );

  app.delete('/api/autocomplete/events', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const deleted = app.pocket.autocompleteMetrics.clearEvents();
    auditConfigChange(request, 'autocomplete events cleared', { deleted });
    const response: ClearAutocompleteMetricsResponse = { deleted };
    return reply.header('cache-control', 'no-store').send(response);
  });

  app.delete('/api/autocomplete/metrics', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const deleted = app.pocket.autocompleteMetrics.clearMetrics();
    auditConfigChange(request, 'autocomplete metrics cleared', { deleted });
    const response: ClearAutocompleteMetricsResponse = { deleted };
    return reply.header('cache-control', 'no-store').send(response);
  });
};
