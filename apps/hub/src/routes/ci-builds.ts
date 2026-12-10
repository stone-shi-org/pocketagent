import type { FastifyPluginAsync } from 'fastify';
import {
  MarkAgentBuildsSeenResponse,
  MarkHubAgentBuildsSeenRequest,
  aggregateHubAgentBuilds,
  isCiBuildNotifiableFinishState,
  type HubAgentBuildsHostEntry,
  type HubAgentBuildsResponse,
  type HubHostCiBuildsInput,
  type MarkHubAgentBuildsSeenHostResult,
  type MarkHubAgentBuildsSeenResponse,
} from '@pocketagent/protocol';
import { HEALTH_TIMEOUT_MS } from '../registry/health.js';
import type { HostRegistry } from '../registry/store.js';

/**
 * PA-261: Projects the Hub's cached per-host health and `/api/ci/agent-builds`
 * probes into the fleet-wide deduplicated `HubAgentBuildsResponse`.
 *
 * Offline hosts are reported as `unreachable` and older/unbound hosts (404 or
 * missing credential) as `unavailable`, never collapsed into "no builds".
 */
export function buildHubAgentBuilds(
  registry: HostRegistry,
  now = Date.now(),
): HubAgentBuildsResponse {
  const rows = registry.listRows().filter((row) => row.enabled === 1);
  const hostInputs: HubHostCiBuildsInput[] = [];
  const hosts: HubAgentBuildsHostEntry[] = rows.map((row) => {
    const health = registry.healthFor(row.id);
    const cached = registry.ciBuildsFor(row.id);
    const base = {
      hostId: row.id,
      label: row.label,
      online: health.online,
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
      hostInputs.push({
        hostId: row.id,
        label: row.label,
        items: cached.response.items,
      });
      return {
        ...base,
        status: 'ok' as const,
        itemCount: cached.response.items.length,
        unseenFailedCount: cached.response.unseenFailedCount,
        unseenCount: cached.response.unseenCount,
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

  return aggregateHubAgentBuilds(hostInputs, hosts, now);
}

/**
 * Optimistically clear `unseen` in the Hub's in-memory cache for one host once
 * that host confirms `POST /api/ci/agent-builds/seen`, so an immediate follow-up
 * `GET /api/hub/ci/agent-builds` reflects the read state without waiting 5 s.
 */
function markCachedHostBuildsSeen(
  registry: HostRegistry,
  hostId: string,
  ids: ReadonlySet<string> | 'all',
  now: number,
): void {
  const cached = registry.ciBuildsFor(hostId);
  if (!cached || cached.status !== 'ok') return;

  const nextItems = cached.response.items.map((item) => {
    if (!item.unseen && item.seenAt !== null) return item;
    if (!isCiBuildNotifiableFinishState(item.state)) return item;
    if (ids !== 'all' && !ids.has(item.id)) return item;
    return { ...item, unseen: false, seenAt: now };
  });

  let unseenCount = 0;
  let unseenFailedCount = 0;
  for (const item of nextItems) {
    if (item.unseen) {
      unseenCount += 1;
      if (item.state === 'failed') unseenFailedCount += 1;
    }
  }

  registry.recordCiBuilds(hostId, {
    status: 'ok',
    response: {
      items: nextItems,
      unseenCount,
      unseenFailedCount,
    },
    fetchedAt: now,
  });
}

function addTargetId(
  targets: Map<string, Set<string> | 'all'>,
  hostId: string,
  watchId: string,
): void {
  const existing = targets.get(hostId);
  if (existing === 'all') return;
  if (existing) {
    existing.add(watchId);
  } else {
    targets.set(hostId, new Set([watchId]));
  }
}

/**
 * PA-261: `GET /api/hub/ci/agent-builds` and `POST /api/hub/ci/agent-builds/seen`.
 *
 * Strictly Hub browser cookie session only (`phm_` bearers are refused with 401
 * by the Hub's single `onRequest` gate and checked again here in-handler).
 */
export const hubCiBuildsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/hub/ci/agent-builds', async (request, reply) => {
    if (!request.hubSession || request.hubMcpPrincipal) {
      return reply
        .code(401)
        .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    }
    app.hub.health.noteCiBuildsDemand();
    return reply.header('cache-control', 'no-store').send(buildHubAgentBuilds(app.hub.registry));
  });

  app.post('/api/hub/ci/agent-builds/seen', async (request, reply) => {
    if (!request.hubSession || request.hubMcpPrincipal) {
      return reply
        .code(401)
        .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    }

    const parsed = MarkHubAgentBuildsSeenRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid seen request.',
        },
      });
    }

    const { registry, fetchImpl } = app.hub;
    const aggregated = buildHubAgentBuilds(registry);
    const targets = new Map<string, Set<string> | 'all'>();

    const addWithDedupeSiblings = (hostId: string, watchId: string): void => {
      addTargetId(targets, hostId, watchId);
      for (const item of aggregated.items) {
        const matchesPrimary = item.hostId === hostId && item.id === watchId;
        const matchesSource = item.sources?.some(
          (src) => src.hostId === hostId && src.watchId === watchId,
        );
        if (!matchesPrimary && !matchesSource) continue;
        if (item.sources) {
          for (const src of item.sources) {
            addTargetId(targets, src.hostId, src.watchId);
          }
        }
      }
    };

    const { items: explicitItems, ids, hostId: scopedHostId } = parsed.data;
    const hasExplicitItems = explicitItems !== undefined && explicitItems.length > 0;
    const hasIds = ids !== undefined && ids.length > 0;

    if (hasExplicitItems) {
      for (const item of explicitItems) {
        addWithDedupeSiblings(item.hostId, item.id);
      }
    }

    if (hasIds) {
      const enabledRows = registry.listRows().filter((row) => row.enabled === 1);
      for (const watchId of ids) {
        if (scopedHostId) {
          addWithDedupeSiblings(scopedHostId, watchId);
          continue;
        }
        for (const row of enabledRows) {
          const cached = registry.ciBuildsFor(row.id);
          if (cached?.status === 'ok' && cached.response.items.some((w) => w.id === watchId)) {
            addWithDedupeSiblings(row.id, watchId);
          }
        }
      }
    }

    if (!hasExplicitItems && !hasIds) {
      if (scopedHostId) {
        targets.set(scopedHostId, 'all');
      } else {
        for (const host of aggregated.hosts) {
          if (host.status === 'ok') {
            targets.set(host.hostId, 'all');
          }
        }
      }
    }

    const now = Date.now();
    const results: MarkHubAgentBuildsSeenHostResult[] = await Promise.all(
      [...targets.entries()].map(async ([hostId, targetIds]): Promise<MarkHubAgentBuildsSeenHostResult> => {
        const row = registry.getRow(hostId);
        if (!row || row.enabled !== 1) {
          return { hostId, ok: false, marked: 0 };
        }
        const credential = registry.credentialFor(row);
        if (credential === null) {
          return { hostId, ok: false, marked: 0 };
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
        try {
          const response = await fetchImpl(`${row.base_url.replace(/\/$/, '')}/api/ci/agent-builds/seen`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              authorization: `Bearer ${credential}`,
            },
            body: JSON.stringify(targetIds === 'all' ? {} : { ids: [...targetIds] }),
            signal: controller.signal,
          });
          if (!response.ok) {
            return { hostId, ok: false, marked: 0 };
          }
          const raw: unknown = await response.json().catch(() => null);
          const bodyParsed = MarkAgentBuildsSeenResponse.safeParse(raw);
          if (!bodyParsed.success) {
            return { hostId, ok: false, marked: 0 };
          }
          markCachedHostBuildsSeen(registry, hostId, targetIds, now);
          return { hostId, ok: true, marked: bodyParsed.data.marked };
        } catch {
          return { hostId, ok: false, marked: 0 };
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    const marked = results.reduce((sum, r) => sum + r.marked, 0);
    const body: MarkHubAgentBuildsSeenResponse = { ok: true, marked, results };
    return reply.header('cache-control', 'no-store').send(body);
  });
};
