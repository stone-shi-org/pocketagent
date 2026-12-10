import {
  codingSessionStatusDot,
  type AgentStatusSummary,
  type HubAgentSummaryResponse,
} from '@pocketagent/protocol';
import { DEFAULT_HOST } from '../api/host.js';
import type { ApiClient } from '../api/client.js';
import { allChats } from '../components/ProjectList.js';
import { clientFor } from './HostContext.js';
import { findHost, type HostRecord } from './host-status.js';
import type { HostFleet } from './useHostFleet.js';

export type PendingApprovalRoute =
  | { name: 'terminal'; sessionId: string }
  | { name: 'planner-chat'; chatId: string };

export interface PendingApprovalTarget {
  /** Routing host id (`record.endpoint.id`) for `HostNav.openOn`. */
  readonly hostId: string;
  readonly route: PendingApprovalRoute;
}

interface CandidateHost {
  readonly record: HostRecord | null;
  readonly hostId: string;
  readonly codingNeed: number;
  readonly pocketNeed: number;
}

function candidateHostsWithNeed(
  hosts: readonly HostRecord[],
  hubData: HubAgentSummaryResponse | null,
  standaloneData: AgentStatusSummary | null,
): CandidateHost[] {
  if (hubData !== null) {
    const out: CandidateHost[] = [];
    for (const entry of hubData.hosts) {
      if (entry.status !== 'ok' || entry.summary.needYou <= 0) continue;
      const record = findHost(hosts, entry.hostId);
      out.push({
        record,
        hostId: record?.endpoint.id ?? entry.hostId,
        codingNeed: entry.summary.byKind.coding.needYou,
        pocketNeed: entry.summary.byKind.pocket.needYou,
      });
    }
    return out;
  }

  if (standaloneData !== null && standaloneData.needYou > 0) {
    const record = hosts[0] ?? null;
    return [
      {
        record,
        hostId: record?.endpoint.id ?? DEFAULT_HOST.id,
        codingNeed: standaloneData.byKind.coding.needYou,
        pocketNeed: standaloneData.byKind.pocket.needYou,
      },
    ];
  }

  return [];
}

/**
 * Pure synchronous lookup of the first pending approval already present in the
 * in-memory `HostFleet` attention data (projects + planner chats).
 */
export function findPendingApprovalInFleet(
  hostId: string,
  fleet: Pick<HostFleet, 'stateFor' | 'plannerFor'>,
): PendingApprovalTarget | null {
  const state = fleet.stateFor(hostId);
  for (const chat of allChats(state.projects ?? [])) {
    if (chat.live && chat.awaitingApproval && chat.sessionId) {
      return { hostId, route: { name: 'terminal', sessionId: chat.sessionId } };
    }
  }
  const planner = fleet.plannerFor(hostId);
  for (const chat of planner.chats) {
    if (chat.awaitingApproval) {
      return { hostId, route: { name: 'planner-chat', chatId: chat.id } };
    }
  }
  return null;
}

/**
 * PA-252: resolves the deep link for the first pending approval when the user
 * clicks `need` in the floating mini status panel or phone sheet.
 *
 * Reuses existing attention / pending-approvals data without adding any new
 * server or Hub route:
 * 1. Checks in-memory `HostFleet` state first (zero extra HTTP requests).
 * 2. If not yet polled in memory (e.g. from `#/hub` or phone `HubHomePage`),
 *    queries only the first host reporting `needYou > 0` via its existing
 *    `GET /api/sessions` and/or `GET /api/planner/chats` routes.
 */
export async function resolveFirstPendingApproval({
  hosts,
  hubData,
  standaloneData,
  fleet,
  getClient = (record) => clientFor(record?.endpoint ?? DEFAULT_HOST),
}: {
  hosts: readonly HostRecord[];
  hubData: HubAgentSummaryResponse | null;
  standaloneData: AgentStatusSummary | null;
  fleet?: Pick<HostFleet, 'stateFor' | 'plannerFor'> | null;
  getClient?: (record: HostRecord | null) => Pick<ApiClient, 'listSessions' | 'listPlannerChats'>;
}): Promise<PendingApprovalTarget | null> {
  const candidates = candidateHostsWithNeed(hosts, hubData, standaloneData);

  // Fast path: already in memory in `useHostFleet`.
  if (fleet) {
    for (const candidate of candidates) {
      const hit = findPendingApprovalInFleet(candidate.hostId, fleet);
      if (hit) return hit;
    }
  }

  // Fallback path: query only hosts whose summary reported `needYou > 0`.
  for (const candidate of candidates) {
    const client = getClient(candidate.record);
    if (candidate.codingNeed > 0) {
      try {
        const { sessions } = await client.listSessions();
        for (const s of sessions) {
          if (codingSessionStatusDot(s) === 'approval') {
            return {
              hostId: candidate.hostId,
              route: { name: 'terminal', sessionId: s.id },
            };
          }
        }
      } catch {
        /* continue to planner chats or next host */
      }
    }
    if (candidate.pocketNeed > 0) {
      try {
        const { chats } = await client.listPlannerChats();
        for (const chat of chats) {
          if (chat.awaitingApproval) {
            return {
              hostId: candidate.hostId,
              route: { name: 'planner-chat', chatId: chat.id },
            };
          }
        }
      } catch {
        /* continue to next host */
      }
    }
  }

  return null;
}

/** First host reporting `needYou > 0`, used as a graceful fallback if the approval already cleared. */
export function firstHostWithNeed(
  hosts: readonly HostRecord[],
  hubData: HubAgentSummaryResponse | null,
  standaloneData: AgentStatusSummary | null,
): string | null {
  const candidates = candidateHostsWithNeed(hosts, hubData, standaloneData);
  return candidates[0]?.hostId ?? null;
}
