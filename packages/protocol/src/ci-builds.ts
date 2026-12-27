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
  /**
   * Optional provider-native numeric/string run ID when distinct from `buildNumber`
   * (e.g. Forgejo's global `ActionRun.id` vs per-repo `index_in_repo`, used by
   * PA-262 to fetch job logs via `/actions/runs/{run_id}/jobs`).
   */
  externalRunId: z.string().min(1).nullable().optional(),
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
  /** Optional Hub-origin deep link (`/#/h/<hostId>/…`) populated by PA-261 Hub aggregation. */
  chatUrl: z.string().nullable().optional(),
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
 * PA-262: Human-triggered request to fetch a failed CI build's log tail and
 * deliver it as a sanitized, nonce-fenced user prompt to the chat that pushed.
 *
 * Strictly human-initiated (cookie session or bound Hub `pah_` credential);
 * never called automatically, never exposed via `/mcp`, and never carries
 * raw log text in responses or server logs.
 */
export const SendCiFailureRequest = z.object({
  /** Optional specific failing build key when a push triggered multiple failing builds. */
  buildKey: z.string().trim().min(1).max(256).optional(),
});
export type SendCiFailureRequest = z.infer<typeof SendCiFailureRequest>;

export const SendCiFailureResponse = z.object({
  ok: z.literal(true),
  watchId: z.string().min(1),
  buildKey: z.string().min(1),
  chatKind: AgentBuildWatchChatKind,
  /** Target coding session ID (may be newly created if a finished session was resumed). */
  sessionId: z.string().nullable(),
  /** Target Pocket Agent chat ID when `chatKind === 'planner'`. */
  chatId: z.string().nullable(),
  /** True when a finished coding session was resumed into a new live session. */
  resumed: z.boolean(),
  /** `'sent'` when delivered immediately, `'queued'` when parked behind a busy tree or chat. */
  delivery: z.enum(['sent', 'queued']),
  /** 1-based queue position when `delivery === 'queued'`. */
  position: z.number().int().positive().nullable().optional(),
  /** Queue entry ID when `delivery === 'queued'`. */
  promptId: z.string().nullable().optional(),
  /** True when the log tail was truncated to the 200-line / 32 KB cap. */
  truncated: z.boolean(),
  /** Number of lines included in the fenced log tail (metadata only — never log text). */
  lineCount: z.number().int().nonnegative(),
  /** UTF-8 byte length of the fenced log tail (metadata only). */
  byteCount: z.number().int().nonnegative(),
  /** Failing job key(s) or name(s) whose log tails were fetched (sanitized metadata). */
  jobs: z.array(z.string()),
});
export type SendCiFailureResponse = z.infer<typeof SendCiFailureResponse>;

/**
 * PA-395: Read-only bounded CI build log tail returned by
 * `GET /api/ci/agent-builds/:id/logs` (cookie / bound Hub `pah_` only,
 * `Cache-Control: no-store`, reusing `apps/server/src/ci/failure-logs.ts`).
 */
export const CiBuildLogsResponse = z.object({
  watchId: z.string().min(1),
  buildKey: z.string().min(1),
  kind: CiConnectionKind,
  state: CiBuildState,
  repoName: z.string(),
  branch: z.string(),
  sha: z.string(),
  ciUrl: z.string().nullable(),
  jobs: z.array(z.string()),
  logs: z.string(),
  truncated: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  byteCount: z.number().int().nonnegative(),
  fetchedAt: z.number().int().nonnegative(),
});
export type CiBuildLogsResponse = z.infer<typeof CiBuildLogsResponse>;

/**
 * PA-261: Cached per-host outcome of probing `GET /api/ci/agent-builds` from
 * the Hub's `HealthPoller` with that host's scoped `pah_` credential.
 *
 * Probe-not-version, matching PA-133 and PA-250:
 * - HTTP 404 (or unparseable 200) → `unavailable` ("upgrade host")
 * - Network/timeout/5xx error or offline host → `unreachable`
 */
export const HubHostCiBuilds = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    response: AgentBuildsListResponse,
    fetchedAt: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('unavailable'),
    fetchedAt: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('unreachable'),
    fetchedAt: z.number().int().nonnegative(),
  }),
]);
export type HubHostCiBuilds = z.infer<typeof HubHostCiBuilds>;

export const HubAgentBuildWatchSource = z.object({
  hostId: z.string().min(1),
  watchId: z.string().min(1),
});
export type HubAgentBuildWatchSource = z.infer<typeof HubAgentBuildWatchSource>;

/**
 * PA-261: One aggregated CI build watch item served by `GET /api/hub/ci/agent-builds`.
 *
 * Always tagged with owning `hostId` and `label` (plus `hostLabel` for shared
 * UI components) and a Hub-origin `chatUrl` (`/#/h/<hostId>/…`). When two hosts
 * watched the same CI build and were deduped into a single row, `sources` retains
 * every `(hostId, watchId)` pair so `POST /api/hub/ci/agent-builds/seen` fans out
 * to every owning host.
 */
export const HubAgentBuildWatch = AgentBuildWatch.extend({
  hostId: z.string().min(1),
  label: z.string().min(1),
  hostLabel: z.string().min(1),
  chatUrl: z.string().min(1),
  sources: z.array(HubAgentBuildWatchSource).min(1).optional(),
});
export type HubAgentBuildWatch = z.infer<typeof HubAgentBuildWatch>;

const HubAgentBuildsHostBase = z.object({
  hostId: z.string().min(1),
  label: z.string().min(1),
  online: z.boolean(),
});

export const HubAgentBuildsHostEntry = z.discriminatedUnion('status', [
  HubAgentBuildsHostBase.extend({
    status: z.literal('ok'),
    itemCount: z.number().int().nonnegative(),
    unseenFailedCount: z.number().int().nonnegative(),
    unseenCount: z.number().int().nonnegative(),
    fetchedAt: z.number().int().nonnegative(),
  }),
  HubAgentBuildsHostBase.extend({
    status: z.literal('unavailable'),
    fetchedAt: z.number().int().nonnegative().nullable(),
  }),
  HubAgentBuildsHostBase.extend({
    status: z.literal('unreachable'),
    fetchedAt: z.number().int().nonnegative().nullable(),
  }),
]);
export type HubAgentBuildsHostEntry = z.infer<typeof HubAgentBuildsHostEntry>;

export const HubAgentBuildsResponse = z.object({
  items: z.array(HubAgentBuildWatch),
  unseenFailedCount: z.number().int().nonnegative(),
  unseenCount: z.number().int().nonnegative(),
  hosts: z.array(HubAgentBuildsHostEntry),
  computedAt: z.number().int().nonnegative(),
});
export type HubAgentBuildsResponse = z.infer<typeof HubAgentBuildsResponse>;

export const MarkHubAgentBuildsSeenItem = z.object({
  hostId: z.string().min(1).max(128),
  id: z.string().min(1).max(128),
});
export type MarkHubAgentBuildsSeenItem = z.infer<typeof MarkHubAgentBuildsSeenItem>;

export const MarkHubAgentBuildsSeenRequest = z.object({
  /** Explicit `(hostId, watchId)` pairs to mark seen on their owning hosts. */
  items: z.array(MarkHubAgentBuildsSeenItem).max(500).optional(),
  /** Watch IDs resolved via cached host probes (or scoped to `hostId`). */
  ids: z.array(z.string().min(1).max(128)).max(500).optional(),
  /** Optional host filter when passing `ids` or marking all watches on one host. */
  hostId: z.string().min(1).max(128).optional(),
});
export type MarkHubAgentBuildsSeenRequest = z.infer<typeof MarkHubAgentBuildsSeenRequest>;

export const MarkHubAgentBuildsSeenHostResult = z.object({
  hostId: z.string().min(1),
  ok: z.boolean(),
  marked: z.number().int().nonnegative(),
});
export type MarkHubAgentBuildsSeenHostResult = z.infer<typeof MarkHubAgentBuildsSeenHostResult>;

export const MarkHubAgentBuildsSeenResponse = z.object({
  ok: z.literal(true),
  marked: z.number().int().nonnegative(),
  results: z.array(MarkHubAgentBuildsSeenHostResult),
});
export type MarkHubAgentBuildsSeenResponse = z.infer<typeof MarkHubAgentBuildsSeenResponse>;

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

/**
 * PA-261: Canonicalize a CI server base URL for cross-host deduplication.
 * Lowercases scheme + host, drops default `:80`/`:443` via `URL.origin`, and
 * strips trailing slashes from the pathname.
 */
export function normalizeCiBaseUrlKey(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${normalizedPath}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * PA-261: Rewrite a watch's chat target into a Hub-origin deep link
 * (`/#/h/<hostId>/…`) so clicking a row or notification always opens the chat
 * on the machine that actually pushed the commit.
 */
export function hubBuildChatUrl(
  hostId: string,
  watch: Pick<AgentBuildWatch, 'chatKind' | 'chatId' | 'sessionId' | 'conversationId'>,
): string {
  const encodedHost = encodeURIComponent(hostId);
  if (watch.chatKind === 'planner' && watch.chatId) {
    return `/#/h/${encodedHost}/planner/${encodeURIComponent(watch.chatId)}`;
  }
  if (watch.sessionId) {
    return `/#/h/${encodedHost}/s/${encodeURIComponent(watch.sessionId)}`;
  }
  if (watch.conversationId) {
    return `/#/h/${encodedHost}/c/${encodeURIComponent(watch.conversationId)}`;
  }
  return `/#/h/${encodedHost}/`;
}

function extractForgejoRepoAndRunIdFromUrl(
  ciUrl: string | null | undefined,
): { repo: string; runId: string } | null {
  if (!ciUrl) return null;
  try {
    const parsed = new URL(ciUrl);
    const match = /\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/.exec(parsed.pathname);
    if (match?.[1] && match[2]) {
      return { repo: match[1].toLowerCase(), runId: match[2] };
    }
  } catch {
    /* ignore malformed URL */
  }
  return null;
}

function extractRepoSlugFromRemoteUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let repoPath: string | null = null;
  try {
    const parsed = new URL(trimmed);
    repoPath = parsed.pathname;
  } catch {
    // SCP-style SSH remote: `git@host:owner/repo.git`
    const scp = /^[^@\s/]+@[^:\s/]+:(.+)$/.exec(trimmed);
    if (scp?.[1]) repoPath = scp[1];
  }
  if (!repoPath) return null;
  const cleaned = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
  }
  return parts[0]?.toLowerCase() ?? null;
}

/**
 * PA-261: Canonical deduplication key for one CI build run across hosts:
 * - Bamboo: normalized CI base URL + uppercased `buildKey` (e.g. `PA-PD-242`)
 * - Forgejo: normalized CI base URL + `owner/repo` + run id (from `ciUrl` or
 *   `remoteUrl`/`planKey`/`repoName` + `buildNumber`, falling back to `buildKey`)
 */
export function ciBuildRunDedupeKey(
  run: Pick<CiBuildRun, 'kind' | 'ciBaseUrl' | 'buildKey' | 'planKey' | 'buildNumber' | 'ciUrl'>,
  watch?: Pick<AgentBuildWatch, 'repoName' | 'remoteUrl'>,
): string {
  const normBase = normalizeCiBaseUrlKey(run.ciBaseUrl);
  if (run.kind === 'forgejo') {
    const fromUrl = extractForgejoRepoAndRunIdFromUrl(run.ciUrl);
    if (fromUrl) {
      return `forgejo\0${normBase}\0${fromUrl.repo}\0${fromUrl.runId}`;
    }
    if (run.buildNumber !== null) {
      const planRepo = run.planKey.includes('/')
        ? run.planKey.split(':')[0]!.replace(/^\/+|\/+$/g, '').toLowerCase()
        : null;
      const repo =
        extractRepoSlugFromRemoteUrl(watch?.remoteUrl) ??
        planRepo ??
        (watch?.repoName.trim().toLowerCase() || run.planKey.trim().toLowerCase());
      return `forgejo\0${normBase}\0${repo}\0${run.buildNumber}`;
    }
    return `forgejo\0${normBase}\0${run.buildKey.trim().toLowerCase()}`;
  }
  return `bamboo\0${normBase}\0${run.buildKey.trim().toUpperCase()}`;
}

/**
 * Monotonic lifecycle progression rank for selecting the fresher observation
 * when two hosts report the *same* CI build run (terminal always beats a stale
 * in-flight poll from a sibling host).
 */
const CI_RUN_PROGRESS_RANK: Record<CiBuildState, number> = {
  'no-build': 0,
  waiting: 1,
  queued: 2,
  running: 3,
  cancelled: 10,
  passed: 11,
  failed: 12,
};

function pickFresherRun(a: CiBuildRun, b: CiBuildRun): CiBuildRun {
  const rankDiff = CI_RUN_PROGRESS_RANK[b.state] - CI_RUN_PROGRESS_RANK[a.state];
  if (rankDiff > 0) return b;
  if (rankDiff < 0) return a;
  const aScore =
    (a.finishedAt !== null ? 4 : 0) +
    (a.ciUrl !== null ? 2 : 0) +
    (a.startedAt !== null ? 1 : 0) +
    (a.progressPct !== null && a.progressPct !== undefined ? 1 : 0);
  const bScore =
    (b.finishedAt !== null ? 4 : 0) +
    (b.ciUrl !== null ? 2 : 0) +
    (b.startedAt !== null ? 1 : 0) +
    (b.progressPct !== null && b.progressPct !== undefined ? 1 : 0);
  if (bScore > aScore) return b;
  if ((b.finishedAt ?? 0) > (a.finishedAt ?? 0)) return b;
  return a;
}

export interface HubHostCiBuildsInput {
  readonly hostId: string;
  readonly label: string;
  readonly items: readonly AgentBuildWatch[];
}

/**
 * PA-261: Aggregate per-host `AgentBuildWatch` lists into the Hub's fleet-wide
 * `HubAgentBuildsResponse`:
 * - Tags every item with `hostId`, `label` / `hostLabel`, and `chatUrl` (`/#/h/<hostId>/…`).
 * - Deduplicates watches sharing any CI build run (`ciBuildRunDedupeKey`) so
 *   two hosts watching the same Bamboo build or Forgejo run show it once while
 *   keeping every `(hostId, watchId)` in `sources` for `/seen` fan-out.
 * - Preserves every enabled host's probe status (`ok` / `unavailable` / `unreachable`)
 *   so degraded hosts are never collapsed into "no builds".
 */
export function aggregateHubAgentBuilds(
  hostInputs: readonly HubHostCiBuildsInput[],
  hosts: readonly HubAgentBuildsHostEntry[],
  computedAt = Date.now(),
): HubAgentBuildsResponse {
  interface IndexedEntry {
    readonly order: number;
    readonly hostId: string;
    readonly label: string;
    readonly watch: AgentBuildWatch;
    readonly keys: string[];
  }

  const entries: IndexedEntry[] = [];
  for (const host of hostInputs) {
    for (const watch of host.items) {
      const keys = watch.builds.map((run) => ciBuildRunDedupeKey(run, watch));
      entries.push({
        order: entries.length,
        hostId: host.hostId,
        label: host.label,
        watch,
        keys,
      });
    }
  }

  // Union-find across entries that share any normalized CI build dedupe key.
  const parent = entries.map((_, idx) => idx);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    let cur = x;
    while (cur !== root) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const firstByKey = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    for (const key of entries[i]!.keys) {
      const prev = firstByKey.get(key);
      if (prev === undefined) firstByKey.set(key, i);
      else union(prev, i);
    }
  }

  const groups = new Map<number, IndexedEntry[]>();
  for (let i = 0; i < entries.length; i++) {
    const root = find(i);
    let bucket = groups.get(root);
    if (!bucket) {
      bucket = [];
      groups.set(root, bucket);
    }
    bucket.push(entries[i]!);
  }

  const items: HubAgentBuildWatch[] = [];
  for (const group of groups.values()) {
    // Canonical owner: earliest push timestamp, tie-breaking by host registry order.
    group.sort((a, b) => a.watch.pushedAt - b.watch.pushedAt || a.order - b.order);
    const canonical = group[0]!;

    const mergedRunsByKey = new Map<string, CiBuildRun>();
    for (const entry of group) {
      for (const run of entry.watch.builds) {
        const key = ciBuildRunDedupeKey(run, entry.watch);
        const existing = mergedRunsByKey.get(key);
        mergedRunsByKey.set(key, existing ? pickFresherRun(existing, run) : run);
      }
    }
    const mergedBuilds = [...mergedRunsByKey.values()].sort((a, b) => {
      const sev = compareCiBuildSeverityDesc(a.state, b.state);
      if (sev !== 0) return sev;
      return a.buildKey.localeCompare(b.buildKey);
    });

    const emptyFallback = canonical.watch.state === 'no-build' ? 'no-build' : 'waiting';
    const state = worstCiBuildState(mergedBuilds, emptyFallback);
    const primary = mergedBuilds[0] ?? null;

    let startedAt: number | null = null;
    for (const run of mergedBuilds) {
      if (run.startedAt !== null && (startedAt === null || run.startedAt < startedAt)) {
        startedAt = run.startedAt;
      }
    }
    if (startedAt === null) {
      for (const entry of group) {
        if (
          entry.watch.startedAt !== null &&
          (startedAt === null || entry.watch.startedAt < startedAt)
        ) {
          startedAt = entry.watch.startedAt;
        }
      }
    }

    let finishedAt: number | null = null;
    if (isCiBuildTerminalState(state)) {
      for (const run of mergedBuilds) {
        if (run.finishedAt !== null && (finishedAt === null || run.finishedAt > finishedAt)) {
          finishedAt = run.finishedAt;
        }
      }
      if (finishedAt === null) {
        for (const entry of group) {
          if (
            entry.watch.finishedAt !== null &&
            (finishedAt === null || entry.watch.finishedAt > finishedAt)
          ) {
            finishedAt = entry.watch.finishedAt;
          }
        }
      }
    }

    // A sibling host whose cached copy is still in-flight naturally has
    // `seenAt === null` only because it hasn't observed the finish yet; only
    // finished copies (`unseen` or terminal notifiable with `seenAt === null`)
    // keep the deduped row marked unseen.
    const unseen =
      isCiBuildNotifiableFinishState(state) &&
      group.some(
        (entry) =>
          entry.watch.unseen ||
          (isCiBuildNotifiableFinishState(entry.watch.state) && entry.watch.seenAt === null),
      );
    let seenAt: number | null = null;
    if (!unseen) {
      for (const entry of group) {
        if (entry.watch.seenAt !== null && (seenAt === null || entry.watch.seenAt > seenAt)) {
          seenAt = entry.watch.seenAt;
        }
      }
    }

    const seenSource = new Set<string>();
    const sources: HubAgentBuildWatchSource[] = [];
    for (const entry of group) {
      const sourceKey = `${entry.hostId}\0${entry.watch.id}`;
      if (seenSource.has(sourceKey)) continue;
      seenSource.add(sourceKey);
      sources.push({ hostId: entry.hostId, watchId: entry.watch.id });
    }

    items.push({
      ...canonical.watch,
      state,
      builds: mergedBuilds,
      primaryBuildKey: primary?.buildKey ?? null,
      primaryCiUrl: primary?.ciUrl ?? null,
      startedAt,
      finishedAt,
      seenAt,
      unseen,
      hostId: canonical.hostId,
      label: canonical.label,
      hostLabel: canonical.label,
      chatUrl: hubBuildChatUrl(canonical.hostId, canonical.watch),
      sources,
    });
  }

  items.sort(
    (a, b) =>
      b.pushedAt - a.pushedAt ||
      a.hostId.localeCompare(b.hostId) ||
      a.id.localeCompare(b.id),
  );

  let unseenCount = 0;
  let unseenFailedCount = 0;
  for (const item of items) {
    if (item.unseen) {
      unseenCount += 1;
      if (item.state === 'failed') unseenFailedCount += 1;
    }
  }

  return {
    items,
    unseenFailedCount,
    unseenCount,
    hosts: [...hosts],
    computedAt,
  };
}
