import { z } from 'zod';

/**
 * PA-257 / PA-259: Agent build watch protocol schemas.
 *
 * Security invariants shared across backend, Hub (PA-261), and web:
 * - CI connection tokens are strictly write-only (`CreateCiConnectionRequest` /
 *   `UpdateCiConnectionRequest`) and NEVER appear in any summary or response.
 * - `AgentBuildWatch` and `CiBuildRun` carry structured IDs, keys, states,
 *   timing, CI URLs, and chat metadata ONLY — never commit messages, Bamboo
 *   `triggerSentence`/`buildReason`/`reasonSummary`, or Forgejo `title`/
 *   `event_payload`.
 */

export const CiConnectionKind = z.enum(['bamboo', 'forgejo']);
export type CiConnectionKind = z.infer<typeof CiConnectionKind>;

export const CiConnectionSummary = z.object({
  id: z.string().min(1),
  kind: CiConnectionKind,
  label: z.string().min(1),
  baseUrl: z.string().min(1),
  /**
   * Optional alternate Git SSH hostname for Forgejo instances whose SSH_DOMAIN
   * differs from ROOT_URL (e.g. `git-ssh.shifamily.com` vs `https://git.shifamily.com`,
   * verified in PA-258). Always null for Bamboo.
   */
  sshHost: z.string().nullable(),
  /** True when the stored secret ciphertext can be decrypted with the current key. */
  decryptable: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  lastTestedAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
});
export type CiConnectionSummary = z.infer<typeof CiConnectionSummary>;

export const CiConnectionListResponse = z.object({
  connections: z.array(CiConnectionSummary),
  /** False when `POCKETAGENT_SETTINGS_ENC_KEY` is unset (PA-28 rule). */
  encryptionAvailable: z.boolean(),
});
export type CiConnectionListResponse = z.infer<typeof CiConnectionListResponse>;

export const CreateCiConnectionRequest = z.object({
  kind: CiConnectionKind,
  label: z.string().trim().min(1, 'Label is required.').max(80, 'Label is too long.'),
  baseUrl: z.string().trim().min(1, 'Base URL is required.').max(512, 'Base URL is too long.'),
  sshHost: z.string().trim().max(255).nullable().optional(),
  token: z.string().trim().min(1, 'Access token is required.').max(2048, 'Access token is too long.'),
});
export type CreateCiConnectionRequest = z.infer<typeof CreateCiConnectionRequest>;

export const UpdateCiConnectionRequest = z.object({
  label: z.string().trim().min(1, 'Label cannot be empty.').max(80, 'Label is too long.').optional(),
  baseUrl: z.string().trim().min(1, 'Base URL cannot be empty.').max(512, 'Base URL is too long.').optional(),
  sshHost: z.string().trim().max(255).nullable().optional(),
  /** Blank or omitted keeps the stored token; there is no reveal endpoint. */
  token: z.string().max(2048, 'Access token is too long.').optional(),
});
export type UpdateCiConnectionRequest = z.infer<typeof UpdateCiConnectionRequest>;

export const TestCiConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  serverVersion: z.string().nullable().optional(),
  testedAt: z.number().int().nonnegative(),
});
export type TestCiConnectionResponse = z.infer<typeof TestCiConnectionResponse>;

/**
 * Lifecycle state of a CI build or a watched push.
 *
 * `no-build` is strictly a display state reached after 15 minutes with no
 * matching CI build found — never an approval timeout or cancellation.
 */
export const CiBuildState = z.enum([
  'waiting',
  'queued',
  'running',
  'passed',
  'failed',
  'cancelled',
  'no-build',
]);
export type CiBuildState = z.infer<typeof CiBuildState>;

export const CiBuildRun = z.object({
  connectionId: z.string().min(1),
  kind: CiConnectionKind,
  /** Normalized CI server base URL (also used by Hub PA-261 for dedup). */
  ciBaseUrl: z.string().min(1),
  /** Canonical build key: Bamboo `buildResultKey` (`PA-PD-242`) or Forgejo display key. */
  buildKey: z.string().min(1),
  planKey: z.string().min(1),
  buildNumber: z.number().int().nonnegative().nullable(),
  state: CiBuildState,
  ciUrl: z.string().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  finishedAt: z.number().int().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** Optional 0–100 progress percentage reported by Bamboo single-result polls. */
  progressPct: z.number().int().min(0).max(100).nullable().optional(),
});
export type CiBuildRun = z.infer<typeof CiBuildRun>;

export const AgentBuildWatchChatKind = z.enum(['session', 'planner']);
export type AgentBuildWatchChatKind = z.infer<typeof AgentBuildWatchChatKind>;

export const AgentBuildWatch = z.object({
  id: z.string().min(1),
  repoPath: z.string().min(1),
  repoName: z.string().min(1),
  remote: z.string().min(1),
  remoteUrl: z.string().nullable(),
  branch: z.string().min(1),
  sha: z.string().regex(/^[0-9a-f]{40}$/i),
  pushedAt: z.number().int().nonnegative(),
  chatKind: AgentBuildWatchChatKind,
  sessionId: z.string().nullable(),
  conversationId: z.string().nullable(),
  chatId: z.string().nullable(),
  chatTitle: z.string(),
  /** Worst state across `builds`, or `waiting` / `no-build` when none found yet. */
  state: CiBuildState,
  builds: z.array(CiBuildRun),
  /** Worst-state build's display key (or null while `waiting` / `no-build`). */
  primaryBuildKey: z.string().nullable(),
  primaryCiUrl: z.string().nullable(),
  startedAt: z.number().int().nonnegative().nullable(),
  finishedAt: z.number().int().nonnegative().nullable(),
  seenAt: z.number().int().nonnegative().nullable(),
  /** True when finished (`passed` | `failed` | `cancelled`) and not yet marked seen. */
  unseen: z.boolean(),
  /** Optional Hub attribution fields (used by PA-261 Hub aggregation). */
  hostId: z.string().nullable().optional(),
  hostLabel: z.string().nullable().optional(),
});
export type AgentBuildWatch = z.infer<typeof AgentBuildWatch>;

export const AgentBuildsListResponse = z.object({
  items: z.array(AgentBuildWatch),
  unseenFailedCount: z.number().int().nonnegative(),
  unseenCount: z.number().int().nonnegative(),
});
export type AgentBuildsListResponse = z.infer<typeof AgentBuildsListResponse>;

export const MarkAgentBuildsSeenRequest = z.object({
  /** Specific watch IDs to mark seen; omit to mark all currently finished watches seen. */
  ids: z.array(z.string().min(1).max(128)).max(500).optional(),
});
export type MarkAgentBuildsSeenRequest = z.infer<typeof MarkAgentBuildsSeenRequest>;

export const MarkAgentBuildsSeenResponse = z.object({
  ok: z.literal(true),
  marked: z.number().int().nonnegative(),
});
export type MarkAgentBuildsSeenResponse = z.infer<typeof MarkAgentBuildsSeenResponse>;

/**
 * Worst-state severity ranking when one push triggers multiple CI plans.
 * Higher rank wins: a failed plan outranks a running plan, which outranks a
 * queued/waiting plan, which outranks cancelled, which outranks passed.
 */
const CI_BUILD_STATE_SEVERITY: Record<CiBuildState, number> = {
  failed: 6,
  running: 5,
  queued: 4,
  waiting: 3,
  cancelled: 2,
  passed: 1,
  'no-build': 0,
};

export function isCiBuildTerminalState(state: CiBuildState): boolean {
  return state === 'passed' || state === 'failed' || state === 'cancelled' || state === 'no-build';
}

export function isCiBuildInFlightState(state: CiBuildState): boolean {
  return state === 'waiting' || state === 'queued' || state === 'running';
}

/**
 * States that produce a "finished, not yet seen" blue pip until viewed.
 * `no-build` is intentionally excluded so a repo with no CI plan does not
 * produce spurious unseen alerts after the 15-minute window expires.
 */
export function isCiBuildNotifiableFinishState(state: CiBuildState): boolean {
  return state === 'passed' || state === 'failed' || state === 'cancelled';
}

export function compareCiBuildSeverityDesc(a: CiBuildState, b: CiBuildState): number {
  return CI_BUILD_STATE_SEVERITY[b] - CI_BUILD_STATE_SEVERITY[a];
}

/**
 * Compute the worst state across all CI builds triggered by a single push.
 * When `builds` is empty, preserves `'no-build'` if already timed out, else `'waiting'`.
 */
export function worstCiBuildState(
  builds: readonly Pick<CiBuildRun, 'state'>[],
  emptyFallback: 'waiting' | 'no-build' = 'waiting',
): CiBuildState {
  if (builds.length === 0) return emptyFallback;
  let worst: CiBuildState = builds[0]!.state;
  for (let i = 1; i < builds.length; i++) {
    const candidate = builds[i]!.state;
    if (CI_BUILD_STATE_SEVERITY[candidate] > CI_BUILD_STATE_SEVERITY[worst]) {
      worst = candidate;
    }
  }
  return worst;
}

/** Accessible label for each CI build state (paired with `CiBuildMark`). */
export const CI_BUILD_STATE_LABELS: Record<CiBuildState, string> = {
  waiting: 'Waiting for CI build',
  queued: 'CI build queued',
  running: 'CI build running',
  passed: 'CI build passed',
  failed: 'CI build failed',
  cancelled: 'CI build cancelled',
  'no-build': 'No CI build found',
};
