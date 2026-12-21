import type { FastifyPluginAsync } from 'fastify';
import { HubTranscriptSearchRequest } from '@pocketagent/protocol';
import {
  HUB_TRANSCRIPT_SEARCH_WORKERS_PER_REQUEST,
  HostTranscriptSearchUnsupportedError,
  runFleetTranscriptSearch,
  type RawHostTranscriptSearchPayload,
} from '../transcripts/search.js';

/**
 * PA-324 (Epic PA-320): Hub browser-UI cross-machine chat transcript search route.
 *
 * Lives under `/api/hub/*`, behind the Hub's single browser-session cookie +
 * CSRF `Origin` gate (never reachable with a `phm_` MCP bearer token, which
 * gets 401). Fans out directly to each enabled bound backend's
 * `POST /api/transcripts/search` using the host's scoped `pah_` credential,
 * reusing `runFleetTranscriptSearch` with a dedicated `transcriptSearchLimiter`
 * (isolated from both dispatch/wait and Notes search slots), short per-host
 * timeout, client-disconnect abort propagation, probe-not-version `unsupported`
 * classification, and plain (non-LLM-fenced) browser-ready snippets/deep links.
 * Never logs query text or transcript snippets.
 */
export const hubTranscriptRoutes: FastifyPluginAsync<{ timeoutMs?: number }> = async (
  app,
  opts,
) => {
  const { registry, transcriptSearchLimiter, fetchImpl } = app.hub;

  app.post('/api/hub/transcripts/search', async (request, reply) => {
    const parsed = HubTranscriptSearchRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .header('cache-control', 'no-store')
        .code(400)
        .send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid body.',
          },
        });
    }

    const abort = new AbortController();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) abort.abort(new Error('Client disconnected.'));
    };
    reply.raw.on('close', onClose);

    try {
      const result = await runFleetTranscriptSearch({
        registry,
        limiter: transcriptSearchLimiter,
        query: parsed.data.query,
        hosts: parsed.data.hosts,
        kind: parsed.data.kind,
        agents: parsed.data.agents,
        cwd: parsed.data.cwd,
        plannerWorkspaceId: parsed.data.plannerWorkspaceId,
        dateFrom: parsed.data.dateFrom,
        dateTo: parsed.data.dateTo,
        includeHidden: parsed.data.includeHidden,
        sort: parsed.data.sort,
        groupByChat: parsed.data.groupByChat,
        limit: parsed.data.limit,
        timeoutMs: opts.timeoutMs,
        maxConcurrency: Math.min(
          HUB_TRANSCRIPT_SEARCH_WORKERS_PER_REQUEST,
          transcriptSearchLimiter.maxTotal,
        ),
        signal: abort.signal,
        fenceHostFields: false,
        searchHost: async (row, params, signal): Promise<RawHostTranscriptSearchPayload> => {
          const credential = registry.credentialFor(row);
          if (credential === null) {
            throw new Error(
              row.credential_enc === null
                ? `${row.label} is not bound to this Hub. Bind it from the Hub page first.`
                : `${row.label}'s credential no longer decrypts. Re-bind it from the Hub page.`,
            );
          }

          const url = `${row.base_url.replace(/\/$/, '')}/api/transcripts/search`;
          const response = await fetchImpl(url, {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              authorization: `Bearer ${credential}`,
            },
            body: JSON.stringify({
              query: params.query,
              ...(params.kind !== undefined ? { kind: params.kind } : {}),
              ...(params.agents !== undefined ? { agents: [...params.agents] } : {}),
              ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
              ...(params.plannerWorkspaceId !== undefined
                ? { plannerWorkspaceId: params.plannerWorkspaceId }
                : {}),
              ...(params.dateFrom !== undefined ? { dateFrom: params.dateFrom } : {}),
              ...(params.dateTo !== undefined ? { dateTo: params.dateTo } : {}),
              ...(params.includeHidden !== undefined
                ? { includeHidden: params.includeHidden }
                : {}),
              sort: params.sort,
              groupByChat: params.groupByChat,
              limit: params.limit,
            }),
            signal,
          });

          if (response.status === 404) {
            throw new HostTranscriptSearchUnsupportedError(
              `${row.label} does not support chat transcript search (upgrade host).`,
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
            const errMsg = (body as { error?: { message?: unknown } } | null)?.error?.message;
            const message =
              typeof errMsg === 'string' && errMsg.trim().length > 0
                ? errMsg.trim()
                : `${row.label} answered HTTP ${response.status}.`;
            throw new Error(message);
          }

          if (
            !body ||
            typeof body !== 'object' ||
            !Array.isArray((body as { hits?: unknown }).hits)
          ) {
            throw new HostTranscriptSearchUnsupportedError(
              `${row.label} returned an unexpected chat transcript search payload (upgrade host).`,
            );
          }

          return body as RawHostTranscriptSearchPayload;
        },
      });
      return reply.header('cache-control', 'no-store').send(result);
    } finally {
      reply.raw.off('close', onClose);
    }
  });
};
