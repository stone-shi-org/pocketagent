import type { FastifyPluginAsync } from 'fastify';
import { HubNotesSearchRequest } from '@pocketagent/protocol';
import {
  HUB_NOTES_SEARCH_WORKERS_PER_REQUEST,
  HostNotesSearchUnsupportedError,
  runFleetNotesSearch,
  searchHostWithVaultSubset,
  type RawHostNotesSearchPayload,
} from '../notes/search.js';

/**
 * PA-196 (Notes 9): Hub browser-UI cross-machine Notes search route.
 *
 * Lives under `/api/hub/*`, behind the Hub's single browser-session + CSRF
 * `Origin` gate (never reachable with a `phm_` MCP bearer token, which gets
 * 401). Fans out directly to each enabled bound backend's `POST /api/notes/search`
 * using the host's scoped `pah_` credential — reusing the exact same merging,
 * per-host cap, dedicated Notes search `DispatchLimiter` (isolated from Hub
 * dispatch/wait slots), per-host short timeout, and probe-not-version
 * `unsupported` classification (HTTP 404 -> `unsupported`, never `errors`) as
 * `fleet_search_notes` on `/mcp`, while returning plain (non-LLM-fenced)
 * text for human display in React.
 */
export const hubNotesRoutes: FastifyPluginAsync<{ timeoutMs?: number }> = async (app, opts) => {
  const { registry, notesSearchLimiter, fetchImpl } = app.hub;

  app.post('/api/hub/notes/search', async (request, reply) => {
    const parsed = HubNotesSearchRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    const abort = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) abort.abort();
    };
    reply.raw.on('close', onClose);

    try {
      const result = await runFleetNotesSearch({
        registry,
        limiter: notesSearchLimiter,
        query: parsed.data.query,
        hosts: parsed.data.hosts,
        vaults: parsed.data.vaults,
        limit: parsed.data.limit,
        timeoutMs: opts.timeoutMs,
        maxConcurrency: Math.min(HUB_NOTES_SEARCH_WORKERS_PER_REQUEST, notesSearchLimiter.maxTotal),
        signal: abort.signal,
        fenceHostFields: false,
        searchHost: async (row, params, signal) => {
          const credential = registry.credentialFor(row);
          if (credential === null) {
            throw new Error(
              row.credential_enc === null
                ? `${row.label} is not bound to this Hub. Bind it from the Hub page first.`
                : `${row.label}'s credential no longer decrypts. Re-bind it from the Hub page.`,
            );
          }
          const url = `${row.base_url.replace(/\/$/, '')}/api/notes/search`;
          return searchHostWithVaultSubset(params, async (subsetVaults): Promise<RawHostNotesSearchPayload> => {
            const response = await fetchImpl(url, {
              method: 'POST',
              headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                authorization: `Bearer ${credential}`,
              },
              body: JSON.stringify({
                query: params.query,
                ...(subsetVaults ? { vaults: subsetVaults } : {}),
                limit: params.limit,
              }),
              signal,
            });
            if (response.status === 404) {
              throw new HostNotesSearchUnsupportedError(
                `${row.label} does not support Notes search (upgrade host).`,
              );
            }
            const text = await response.text();
            let body: unknown = null;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              body = null;
            }
            if (!response.ok) {
              const errMsg =
                (body as { error?: { message?: unknown } } | null)?.error?.message;
              const message =
                typeof errMsg === 'string' && errMsg.trim().length > 0
                  ? errMsg.trim()
                  : `${row.label} answered HTTP ${response.status}.`;
              throw new Error(message);
            }
            if (!body || typeof body !== 'object' || !Array.isArray((body as { results?: unknown }).results)) {
              throw new HostNotesSearchUnsupportedError(
                `${row.label} returned an unexpected Notes search payload (upgrade host).`,
              );
            }
            return body as RawHostNotesSearchPayload;
          });
        },
      });
      return reply.header('cache-control', 'no-store').send(result);
    } finally {
      reply.raw.off('close', onClose);
    }
  });
};
