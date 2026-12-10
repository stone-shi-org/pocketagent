import type { FastifyPluginAsync } from 'fastify';
import {
  aggregateHubAgentSummaries,
  type HubAgentSummaryHostEntry,
  type HubAgentSummaryResponse,
} from '@pocketagent/protocol';
import type { HostRegistry } from '../registry/store.js';

/**
 * PA-250: projects the Hub's cached per-host health, capabilities (platform),
 * and `/api/agents/summary` probes into the fleet-wide `HubAgentSummaryResponse`.
 *
 * Counts only — carries host ids, labels, online/platform metadata, and
 * numeric bucket counts, never session/chat ids, titles, prompts, or paths.
 * Offline hosts are reported as `unreachable` and older/unbound hosts as
 * `unavailable`, never with zero-filled summaries.
 */
export function buildHubAgentSummary(
  registry: HostRegistry,
  now = Date.now(),
): HubAgentSummaryResponse {
  const rows = registry.listRows().filter((row) => row.enabled === 1);
  const hosts: HubAgentSummaryHostEntry[] = rows.map((row) => {
    const health = registry.healthFor(row.id);
    const caps = registry.capabilitiesFor(row.id);
    const platform = caps?.status === 'ok' ? caps.card.platform : null;
    const cached = registry.agentSummaryFor(row.id);
    const base = {
      hostId: row.id,
      label: row.label,
      online: health.online,
      platform,
    };

    if (!health.online) {
      return {
        ...base,
        status: 'unreachable' as const,
        fetchedAt: cached?.fetchedAt ?? health.lastCheckedAt,
      };
    }

    const credential = registry.credentialFor(row);
    if (credential === null) {
      return {
        ...base,
        status: 'unavailable' as const,
        fetchedAt: null,
      };
    }

    if (cached === null) {
      return {
        ...base,
        status: 'unreachable' as const,
        fetchedAt: null,
      };
    }

    if (cached.status === 'ok') {
      return {
        ...base,
        status: 'ok' as const,
        summary: cached.summary,
        fetchedAt: cached.fetchedAt,
      };
    }

    if (cached.status === 'unavailable') {
      return {
        ...base,
        status: 'unavailable' as const,
        fetchedAt: cached.fetchedAt,
      };
    }

    return {
      ...base,
      status: 'unreachable' as const,
      fetchedAt: cached.fetchedAt,
    };
  });

  return aggregateHubAgentSummaries(hosts, now);
}

/**
 * PA-250: `GET /api/hub/agents/summary` — Hub cookie session only (`phm_`
 * bearers are refused with 401 by the Hub's single `onRequest` gate).
 */
export const hubAgentSummaryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/hub/agents/summary', async (request, reply) => {
    if (!request.hubSession || request.hubMcpPrincipal) {
      return reply
        .code(401)
        .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    }
    return reply.header('cache-control', 'no-store').send(buildHubAgentSummary(app.hub.registry));
  });
};
