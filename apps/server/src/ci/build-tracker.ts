import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import {
  FORGEJO_REPO_RE,
  compareCiBuildSeverityDesc,
  isCiBuildNotifiableFinishState,
  isCiBuildTerminalState,
  worstCiBuildState,
  type AgentBuildWatch,
  type AgentBuildWatchChatKind,
  type AgentBuildsListResponse,
  type CiBuildRun,
  type CiBuildState,
  type PushPayload,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { PushService } from '../push/index.js';
import {
  BambooHttpError,
  DEFAULT_BAMBOO_FETCH_TIMEOUT_MS,
  fetchBambooActiveResults,
  fetchBambooBuildResult,
  fetchBambooByChangeset,
  fetchBambooByCheckoutChangeset,
  type BambooParsedBuild,
} from './bamboo.js';
import type { CiConnectionStore, CiConnectionWithCredential } from './connections-store.js';
import {
  ForgejoHttpError,
  fetchForgejoRunsForCommit,
  matchForgejoConnection,
  parseForgejoRemoteUrl,
  type ForgejoParsedRemote,
  type ForgejoParsedRun,
} from './forgejo.js';
import type { AttributedPush } from './push-detector.js';

/**
 * PA-259: BuildTracker — polls CI servers for attributed agent pushes, persists
 * redacted state in `ci_watches`, and fires Web Push notifications on pass/fail.
 *
 * Design invariants:
 * - Polls every 10 s ONLY while at least one watch is in flight (`waiting`,
 *   `queued`, `running`, or has any non-terminal build run); timer is stopped
 *   completely when idle (0 req/s).
 * - Strictly at most 1 in-flight poll sequence per CI connection; connections
 *   poll concurrently so one slow/hung CI server never stalls sibling servers.
 * - Per-request timeouts + exponential backoff on errors (10 s → 20 s → … → 5 min).
 * - 15-minute `waiting → no-build` window (display state only, never an approval
 *   timeout or cancellation).
 * - Retention: 24 hours and at most `MAX_CI_WATCHES` (100) rows.
 * - Security: `ci_watches` stores IDs, keys, states, timing, and sanitized URLs
 *   only; notifications carry buildKey, branch, and chat title only — never
 *   commit messages, Bamboo `triggerSentence`, or tokens.
 */

export const BUILD_POLL_INTERVAL_MS = 10_000;
export const NO_BUILD_WINDOW_MS = 15 * 60 * 1000;
export const WATCH_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_CI_WATCHES = 100;
const BASE_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const CHECKOUT_FALLBACK_AGE_MS = 30_000;
const BUILD_START_SKEW_GRACE_MS = 60_000;

type BambooPollStep = 'active_results' | 'build_result' | 'by_changeset' | 'by_checkout_changeset';

interface BuildAttributionCandidate {
  row: CiWatchRow;
  inFlight: boolean;
}

interface CiWatchRow {
  id: string;
  repo_path: string;
  repo_name: string;
  remote: string;
  remote_url: string | null;
  branch: string;
  sha: string;
  pushed_at: number;
  chat_kind: string;
  session_id: string | null;
  conversation_id: string | null;
  chat_id: string | null;
  chat_title: string;
  state: string;
  builds_json: string;
  started_at: number | null;
  finished_at: number | null;
  seen_at: number | null;
  notified_state: string | null;
  created_at: number;
  updated_at: number;
}

interface ConnectionPollState {
  inFlight: boolean;
  consecutiveErrors: number;
  nextAllowedAt: number;
  /** Set when a Forgejo webhook nudge arrives mid-poll so one follow-up poll runs on completion. */
  repollRequested: boolean;
}

interface MatchedForgejoWatch {
  row: CiWatchRow;
  remote: ForgejoParsedRemote;
}

const HEX_40_RE = /^[0-9a-f]{40}$/i;

export interface BuildWatchStateChangeEvent {
  readonly watchId: string;
  readonly prevState: CiBuildState;
  readonly nextState: CiBuildState;
  readonly progressPct: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export interface BuildTrackerOptions {
  db: Db;
  connections: CiConnectionStore;
  push: Pick<PushService, 'send'>;
  /** Optional title refresher so renamed chats show their latest title. */
  resolveChatTitle?: (kind: AgentBuildWatchChatKind, sessionId: string | null, chatId: string | null) => string | null;
  /** PA-338: optional hook invoked on non-notified watch state changes (e.g. Live Activity push-to-update). */
  onStateChange?: (event: BuildWatchStateChangeEvent) => void;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  fetchTimeoutMs?: number;
  noBuildWindowMs?: number;
  retentionMs?: number;
  maxWatches?: number;
  now?: () => number;
  logger: FastifyBaseLogger;
}

export class BuildTracker {
  private readonly connState = new Map<string, ConnectionPollState>();
  private readonly watchPollCounts = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private abortController: AbortController | null = null;
  private stopped = false;

  constructor(private readonly opts: BuildTrackerOptions) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private get pollIntervalMs(): number {
    return this.opts.pollIntervalMs ?? BUILD_POLL_INTERVAL_MS;
  }

  private get fetchTimeoutMs(): number {
    return this.opts.fetchTimeoutMs ?? DEFAULT_BAMBOO_FETCH_TIMEOUT_MS;
  }

  private get noBuildWindowMs(): number {
    return this.opts.noBuildWindowMs ?? NO_BUILD_WINDOW_MS;
  }

  private get retentionMs(): number {
    return this.opts.retentionMs ?? WATCH_RETENTION_MS;
  }

  private get maxWatches(): number {
    return this.opts.maxWatches ?? MAX_CI_WATCHES;
  }

  /** Restore persisted watches on boot, prune expired rows, and resume polling if any are in flight. */
  start(): void {
    this.stopped = false;
    this.abortController = new AbortController();
    this.prune();
    this.syncTimer();
  }

  stop(): void {
    this.stopped = true;
    this.stopTimer();
    this.abortController?.abort();
    this.abortController = null;
  }

  /** True when the 10 s background poll timer is currently active (exposed for tests). */
  get isPolling(): boolean {
    return this.timer !== null;
  }

  /**
   * Record an attributed agent push as a new watched commit.
   *
   * Skipped when no configured CI connection can poll this push (e.g. no
   * connections at all, or only Forgejo connections configured and the push
   * remote does not match any of them) so hosts never accumulate phantom
   * `no-build` entries.
   */
  recordPush(event: AttributedPush): AgentBuildWatch | null {
    const allConns = this.opts.connections.list();
    if (allConns.length === 0) {
      return null;
    }

    const matchesForgejo = allConns.some(
      (c) => c.kind === 'forgejo' && matchForgejoConnection(event.push.remoteUrl, c) !== null,
    );
    const hasBamboo = allConns.some((c) => c.kind === 'bamboo');
    if (!matchesForgejo && !hasBamboo) {
      return null;
    }

    const now = this.now();
    const { push, attribution } = event;
    const shaLower = push.newSha.toLowerCase();

    const existing = this.opts.db
      .prepare(
        `SELECT * FROM ci_watches
          WHERE repo_path = ? AND remote = ? AND branch = ? AND sha = ?`,
      )
      .get(push.repoPath, push.remote, push.branch, shaLower) as CiWatchRow | undefined;

    if (existing) {
      return this.rowToDto(existing);
    }

    const id = `ciw-${crypto.randomBytes(6).toString('hex')}`;
    const repoName = path.basename(push.repoPath) || push.repoPath;
    const row: CiWatchRow = {
      id,
      repo_path: push.repoPath,
      repo_name: repoName,
      remote: push.remote,
      remote_url: push.remoteUrl,
      branch: push.branch,
      sha: shaLower,
      pushed_at: push.pushedAt,
      chat_kind: attribution.chatKind,
      session_id: attribution.sessionId,
      conversation_id: attribution.conversationId,
      chat_id: attribution.chatId,
      chat_title: attribution.chatTitle,
      state: 'waiting',
      builds_json: '[]',
      started_at: null,
      finished_at: null,
      seen_at: null,
      notified_state: null,
      created_at: now,
      updated_at: now,
    };

    this.opts.db
      .prepare(
        `INSERT INTO ci_watches (
           id, repo_path, repo_name, remote, remote_url, branch, sha, pushed_at,
           chat_kind, session_id, conversation_id, chat_id, chat_title,
           state, builds_json, started_at, finished_at, seen_at, notified_state,
           created_at, updated_at
         ) VALUES (
           @id, @repo_path, @repo_name, @remote, @remote_url, @branch, @sha, @pushed_at,
           @chat_kind, @session_id, @conversation_id, @chat_id, @chat_title,
           @state, @builds_json, @started_at, @finished_at, @seen_at, @notified_state,
           @created_at, @updated_at
         )`,
      )
      .run(row);

    this.prune();
    this.syncTimer();
    return this.rowToDto(row);
  }

  list(): AgentBuildsListResponse {
    this.prune();
    const rows = this.readAllRows();
    const items = rows.map((row) => this.rowToDto(row));
    let unseenCount = 0;
    let unseenFailedCount = 0;
    for (const item of items) {
      if (item.unseen) {
        unseenCount += 1;
        if (item.state === 'failed') unseenFailedCount += 1;
      }
    }
    return { items, unseenFailedCount, unseenCount };
  }

  /** PA-262: Read one persisted watch item by ID (returns `null` if expired or absent). */
  get(id: string): AgentBuildWatch | null {
    this.prune();
    const row = this.readRowById(id);
    return row ? this.rowToDto(row) : null;
  }

  /**
   * PA-262: Update a watch's `session_id` after resuming a finished coding
   * session so follow-up clicks and deep links land on the live resumed session.
   */
  updateSessionId(watchId: string, sessionId: string): void {
    const now = this.now();
    this.opts.db
      .prepare('UPDATE ci_watches SET session_id = ?, updated_at = ? WHERE id = ?')
      .run(sessionId, now, watchId);
  }

  /**
   * PA-301: Find the most recent attributed push watch matching a Forgejo
   * Actions commit SHA (and optionally repository `owner/repo` or local path).
   */
  findLatestByForgejoSha(
    sha: string,
    opts: { repoFullName?: string | null; repoPath?: string | null } = {},
  ): AgentBuildWatch | null {
    this.prune();
    const wantSha = sha.trim().toLowerCase();
    if (!HEX_40_RE.test(wantSha)) return null;

    const rows = this.opts.db
      .prepare('SELECT * FROM ci_watches WHERE sha = ? ORDER BY pushed_at DESC, created_at DESC')
      .all(wantSha) as CiWatchRow[];
    if (rows.length === 0) return null;

    const wantRepo = opts.repoFullName?.trim().toLowerCase() || null;
    const wantPath = opts.repoPath?.trim() || null;

    if (!wantRepo && !wantPath) {
      return this.rowToDto(rows[0]!);
    }

    if (wantRepo) {
      const repoMatches = rows.filter((row) => rowMatchesForgejoRepo(row, wantRepo));
      if (repoMatches.length > 0) {
        if (wantPath) {
          const both = repoMatches.find((row) => pathsShareTree(row.repo_path, wantPath));
          if (both) return this.rowToDto(both);
        }
        return this.rowToDto(repoMatches[0]!);
      }

      // If no watch matched `owner/repo` directly, allow a `repoPath` fallback
      // ONLY for rows whose remote URL did not parse to a *different* repo.
      if (wantPath) {
        const pathMatch = rows.find((row) => {
          const parsed = parseForgejoRemoteUrl(row.remote_url);
          if (parsed && parsed.fullName.toLowerCase() !== wantRepo) return false;
          return pathsShareTree(row.repo_path, wantPath);
        });
        if (pathMatch) return this.rowToDto(pathMatch);
      }
      return null;
    }

    if (wantPath) {
      const pathMatch = rows.find((row) => pathsShareTree(row.repo_path, wantPath));
      if (pathMatch) return this.rowToDto(pathMatch);
    }
    return null;
  }

  /**
   * PA-301: Find the most recent attributed push watch matching a Bamboo
   * `buildResultKey` in `builds_json`, falling back to a 40-char commit SHA
   * match when provided.
   */
  findLatestByBambooBuildKey(
    buildKey: string,
    opts: { sha?: string | null; repoPath?: string | null } = {},
  ): AgentBuildWatch | null {
    this.prune();
    const wantKey = buildKey.trim().toUpperCase();
    if (wantKey) {
      const rows = this.readAllRows();
      for (const row of rows) {
        const builds = parseBuildsJson(row.builds_json);
        if (builds.some((b) => b.kind === 'bamboo' && b.buildKey.toUpperCase() === wantKey)) {
          return this.rowToDto(row);
        }
      }
    }

    const wantSha = opts.sha?.trim().toLowerCase() ?? '';
    if (HEX_40_RE.test(wantSha)) {
      const shaRows = this.opts.db
        .prepare('SELECT * FROM ci_watches WHERE sha = ? ORDER BY pushed_at DESC, created_at DESC')
        .all(wantSha) as CiWatchRow[];
      if (shaRows.length === 0) return null;
      if (opts.repoPath) {
        const pathMatch = shaRows.find((row) => pathsShareTree(row.repo_path, opts.repoPath!));
        return pathMatch ? this.rowToDto(pathMatch) : null;
      }
      return this.rowToDto(shaRows[0]!);
    }

    return null;
  }

  /**
   * PA-301: One-shot Bamboo build-result lookup when an inbound Bamboo webhook
   * arrives ahead of the 10 s background poll. Resolves `vcsRevisionKey` from
   * Bamboo REST (`fetchBambooBuildResult`), attaches the build to the matching
   * `ci_watches` row if found, and returns `{ watch, vcsRevisionKey }`.
   */
  async nudgeBambooBuild(
    buildResultKey: string,
    opts: { repoPath?: string | null } = {},
  ): Promise<{ watch: AgentBuildWatch | null; vcsRevisionKey: string | null }> {
    if (this.stopped) return { watch: null, vcsRevisionKey: null };
    const trimmedKey = buildResultKey.trim();
    if (!trimmedKey) return { watch: null, vcsRevisionKey: null };

    const existing = this.findLatestByBambooBuildKey(trimmedKey, opts);
    if (existing) {
      return { watch: existing, vcsRevisionKey: existing.sha };
    }

    const bambooConns = this.opts.connections.listWithCredentials('bamboo');
    if (bambooConns.length === 0) {
      return { watch: null, vcsRevisionKey: null };
    }

    const reqOpts = {
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      timeoutMs: this.fetchTimeoutMs,
      ...(this.abortController ? { signal: this.abortController.signal } : {}),
    };

    const now = this.now();
    for (const entry of bambooConns) {
      if (this.stopped) break;
      const state = this.getConnState(entry.connection.id);
      if (now < state.nextAllowedAt) continue;

      let single: BambooParsedBuild | null = null;
      try {
        single = await fetchBambooBuildResult(
          entry.connection.baseUrl,
          entry.token,
          entry.connection.id,
          trimmedKey,
          reqOpts,
        );
      } catch (err) {
        this.opts.logger.warn(
          {
            connectionId: entry.connection.id,
            buildResultKey: trimmedKey,
            reason: err instanceof BambooHttpError ? err.message : 'lookup failed',
          },
          'Bamboo one-shot build lookup for webhook push-routing failed',
        );
        continue;
      }

      if (!single?.vcsRevisionKey || !HEX_40_RE.test(single.vcsRevisionKey.trim())) {
        continue;
      }

      const shaLower = single.vcsRevisionKey.trim().toLowerCase();
      const shaRows = this.opts.db
        .prepare('SELECT * FROM ci_watches WHERE sha = ? ORDER BY pushed_at DESC, created_at DESC')
        .all(shaLower) as CiWatchRow[];

      const targetRow = opts.repoPath
        ? shaRows.find((row) => pathsShareTree(row.repo_path, opts.repoPath!))
        : shaRows[0];

      if (!targetRow) {
        return { watch: null, vcsRevisionKey: shaLower };
      }

      await this.applyBuildUpdates(targetRow.id, new Map([[single.run.buildKey, single.run]]));
      this.syncTimer();
      return {
        watch: this.get(targetRow.id),
        vcsRevisionKey: shaLower,
      };
    }

    return { watch: null, vcsRevisionKey: null };
  }

  /**
   * Mark finished watches as seen server-side (PA-165 pattern), so viewing the
   * Live Panel on one device clears unseen markers on all devices.
   */
  markSeen(ids?: readonly string[]): number {
    const now = this.now();
    if (ids !== undefined) {
      if (ids.length === 0) return 0;
      const placeholders = ids.map(() => '?').join(',');
    const res = this.opts.db
      .prepare(
        `UPDATE ci_watches
            SET seen_at = ?, updated_at = ?
          WHERE id IN (${placeholders})
            AND state IN ('passed', 'failed', 'cancelled')
            AND seen_at IS NULL`,
      )
      .run(now, now, ...ids);
      return res.changes;
    }

    const res = this.opts.db
      .prepare(
        `UPDATE ci_watches
            SET seen_at = ?, updated_at = ?
          WHERE state IN ('passed', 'failed', 'cancelled')
            AND seen_at IS NULL`,
      )
      .run(now, now);
    return res.changes;
  }

  /**
   * Execute one poll cycle across all applicable CI connections in parallel
   * (each connection serialized to at most 1 in-flight request sequence at a
   * time).
   *
   * Routing invariant (PA-260):
   * - A Forgejo connection only queries pushes whose remote host matches its
   *   `baseUrl` hostname or optional `sshHost` (and whose path matches
   *   `FORGEJO_REPO_RE`).
   * - Bamboo connections only query pushes that do NOT match any configured
   *   Forgejo connection (or that already have builds recorded on that Bamboo
   *   connection), so Bamboo-only and Forgejo-only pushes are each looked up
   *   only where they apply.
   *
   * Exposed for deterministic unit tests.
   */
  async pollOnce(): Promise<void> {
    if (this.stopped) return;

    this.prune();
    const inFlightRows = this.readInFlightRows();
    if (inFlightRows.length === 0) {
      this.stopTimer();
      return;
    }

    // Check every configured Forgejo connection (even if currently undecryptable)
    // so pushes targeting a configured Forgejo host are never routed to Bamboo.
    const allForgejoConns = this.opts.connections.list().filter((c) => c.kind === 'forgejo');
    const forgejoMatchedWatchIds = new Set<string>();
    for (const row of inFlightRows) {
      if (allForgejoConns.some((conn) => matchForgejoConnection(row.remote_url, conn) !== null)) {
        forgejoMatchedWatchIds.add(row.id);
      }
    }

    const tasks: Promise<void>[] = [];

    const forgejoConns = this.opts.connections.listWithCredentials('forgejo');
    for (const entry of forgejoConns) {
      const matched: MatchedForgejoWatch[] = [];
      for (const row of inFlightRows) {
        const remote = matchForgejoConnection(row.remote_url, entry.connection);
        if (remote) {
          matched.push({ row, remote });
        }
      }
      if (matched.length > 0) {
        tasks.push(this.pollForgejoConnection(entry, matched));
      }
    }

    const bambooConns = this.opts.connections.listWithCredentials('bamboo');
    for (const entry of bambooConns) {
      const applicableRows = inFlightRows.filter(
        (row) =>
          !forgejoMatchedWatchIds.has(row.id) ||
          hasBuildOnConnection(row.builds_json, entry.connection.id),
      );
      if (applicableRows.length > 0) {
        tasks.push(this.pollBambooConnection(entry, applicableRows));
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }

    this.expireTimedOutWaitingWatches();
    this.syncTimer();
  }

  /**
   * PA-260 optional speed-up: an authenticated inbound `forgejo-actions`
   * webhook delivery for `(repoFullName, sha)` triggers an immediate re-poll
   * for any matching in-flight Forgejo watch.
   *
   * Strictly a nudge — never trusts webhook status/title/payload; the Forgejo
   * REST poll stays the sole source of truth, and 1-in-flight / backoff
   * guardrails remain enforced.
   */
  async nudgeForgejo(repoFullName: string, sha: string): Promise<boolean> {
    if (this.stopped) return false;
    const wantRepo = repoFullName.trim().toLowerCase();
    const wantSha = sha.trim().toLowerCase();
    if (!FORGEJO_REPO_RE.test(wantRepo) || !HEX_40_RE.test(wantSha)) {
      return false;
    }

    const inFlightRows = this.readInFlightRows();
    if (inFlightRows.length === 0) return false;

    const forgejoConns = this.opts.connections.listWithCredentials('forgejo');
    if (forgejoConns.length === 0) return false;

    let nudged = false;
    const tasks: Promise<void>[] = [];

    for (const entry of forgejoConns) {
      const matched: MatchedForgejoWatch[] = [];
      for (const row of inFlightRows) {
        if (row.sha.toLowerCase() !== wantSha) continue;
        const remote = matchForgejoConnection(row.remote_url, entry.connection);
        if (remote && remote.fullName.toLowerCase() === wantRepo) {
          matched.push({ row, remote });
        }
      }
      if (matched.length === 0) continue;

      nudged = true;
      const state = this.getConnState(entry.connection.id);
      if (state.inFlight) {
        state.repollRequested = true;
      } else {
        tasks.push(this.pollForgejoConnection(entry, matched));
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
      this.expireTimedOutWaitingWatches();
      this.syncTimer();
    }
    return nudged;
  }

  /**
   * Notify the tracker that connections changed (e.g. a new CI server was
   * added or credentials/sshHost were updated while watches are waiting) so
   * backoff resets and polling resumes.
   */
  onConnectionsChanged(): void {
    const liveIds = new Set(this.opts.connections.list().map((c) => c.id));
    for (const [id, state] of this.connState) {
      if (!liveIds.has(id)) {
        this.connState.delete(id);
      } else {
        state.consecutiveErrors = 0;
        state.nextAllowedAt = 0;
      }
    }
    this.syncTimer();
  }

  // ---- polling internals ----------------------------------------------------

  private getConnState(connId: string): ConnectionPollState {
    let state = this.connState.get(connId);
    if (!state) {
      state = { inFlight: false, consecutiveErrors: 0, nextAllowedAt: 0, repollRequested: false };
      this.connState.set(connId, state);
    }
    return state;
  }

  private async pollForgejoConnection(
    entry: CiConnectionWithCredential,
    matchedWatches: readonly MatchedForgejoWatch[],
    allowFollowUp = true,
  ): Promise<void> {
    const { connection, token } = entry;
    const state = this.getConnState(connection.id);
    const now = this.now();

    // Strictly 1 in-flight request sequence per connection, and honour backoff.
    if (state.inFlight) return;
    if (now < state.nextAllowedAt) return;

    state.inFlight = true;
    state.repollRequested = false;
    const reqOpts = {
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      timeoutMs: this.fetchTimeoutMs,
      ...(this.abortController ? { signal: this.abortController.signal } : {}),
    };

    let succeeded = false;
    try {
      const inFlightRows = matchedWatches.map((m) => m.row);
      const groupsBySha = this.buildAttributionGroups(inFlightRows);
      const discoveredByWatch = new Map<string, Map<string, CiBuildRun>>();
      const recordBuild = (watchId: string, run: CiBuildRun): void => {
        let map = discoveredByWatch.get(watchId);
        if (!map) {
          map = new Map();
          discoveredByWatch.set(watchId, map);
        }
        map.set(run.buildKey, mergeTickBuildRun(map.get(run.buildKey), run));
      };

      const runsCache = new Map<string, ForgejoParsedRun[]>();
      let pollErr: unknown = null;

      // Sequential per connection so at most 1 HTTP request is in flight per
      // Forgejo server at a time; deduplicate identical `(owner/repo, sha)`
      // queries within the same tick.
      try {
        for (const { row, remote } of matchedWatches) {
          const shaLower = row.sha.toLowerCase();
          const cacheKey = `${remote.fullName.toLowerCase()}\0${shaLower}`;
          let parsedRuns = runsCache.get(cacheKey);
          if (parsedRuns === undefined) {
            parsedRuns = await fetchForgejoRunsForCommit(
              connection.baseUrl,
              token,
              connection.id,
              remote.owner,
              remote.repo,
              row.sha,
              reqOpts,
            );
            runsCache.set(cacheKey, parsedRuns);
          }
          if (parsedRuns.length === 0) continue;

          const group = groupsBySha.get(shaLower)?.get(row.repo_path);
          for (const item of parsedRuns) {
            const targetId = group
              ? pickTargetWatchForBuild(group, item.run, discoveredByWatch, item.branchRef)
              : row.id;
            if (targetId) {
              recordBuild(targetId, item.run);
            }
          }
        }
      } catch (err) {
        pollErr = err;
      }

      // Persist any discoveries collected before a later request failed.
      if (!this.stopped) {
        for (const [watchId, updates] of discoveredByWatch) {
          await this.applyBuildUpdates(watchId, updates);
        }
      }

      if (pollErr !== null) {
        if (this.stopped) return;
        state.repollRequested = false;
        state.consecutiveErrors += 1;
        const delayMs = Math.min(
          MAX_BACKOFF_MS,
          BASE_BACKOFF_MS * 2 ** (state.consecutiveErrors - 1),
        );
        state.nextAllowedAt = this.now() + delayMs;
        const reason = pollErr instanceof ForgejoHttpError ? pollErr.message : 'poll error';
        this.opts.logger.warn(
          {
            connectionId: connection.id,
            consecutiveErrors: state.consecutiveErrors,
            backoffMs: delayMs,
            reason,
          },
          'Forgejo build watch poll failed; backing off',
        );
      } else {
        // Reset backoff on clean poll cycle.
        state.consecutiveErrors = 0;
        state.nextAllowedAt = 0;
        succeeded = true;
      }
    } finally {
      state.inFlight = false;
    }

    // If a webhook nudge arrived while this poll was in flight and the poll
    // succeeded cleanly, run one immediate follow-up poll for any watches still
    // in flight on this connection.
    if (allowFollowUp && succeeded && !this.stopped && state.repollRequested) {
      state.repollRequested = false;
      const remaining: MatchedForgejoWatch[] = [];
      for (const row of this.readInFlightRows()) {
        const remote = matchForgejoConnection(row.remote_url, connection);
        if (remote) remaining.push({ row, remote });
      }
      if (remaining.length > 0) {
        await this.pollForgejoConnection(entry, remaining, false);
      }
    }
  }

  private async pollBambooConnection(
    entry: CiConnectionWithCredential,
    inFlightRows: readonly CiWatchRow[],
  ): Promise<void> {
    const { connection, token } = entry;
    const state = this.getConnState(connection.id);
    const now = this.now();

    // Strictly 1 in-flight request sequence per connection, and honour backoff.
    if (state.inFlight) return;
    if (now < state.nextAllowedAt) return;

    state.inFlight = true;
    const reqOpts = {
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      timeoutMs: this.fetchTimeoutMs,
      ...(this.abortController ? { signal: this.abortController.signal } : {}),
    };

    try {
      const groupsBySha = this.buildAttributionGroups(inFlightRows);

      const discoveredByWatch = new Map<string, Map<string, CiBuildRun>>();
      const recordBuild = (watchId: string, run: CiBuildRun): void => {
        let map = discoveredByWatch.get(watchId);
        if (!map) {
          map = new Map();
          discoveredByWatch.set(watchId, map);
        }
        map.set(run.buildKey, mergeTickBuildRun(map.get(run.buildKey), run));
      };

      let anyStepSucceeded = false;
      const pollStatus: {
        fatalErr: { step: BambooPollStep; err: unknown } | null;
        lastNonFatalErr: { step: BambooPollStep; err: unknown } | null;
      } = { fatalErr: null, lastNonFatalErr: null };

      // Isolate endpoint-specific non-retryable 4xx errors (e.g. a server quirk
      // on one Bamboo REST endpoint) so other steps still run and persist
      // discoveries, while immediately aborting the tick on auth failures
      // (401/403) or retryable outage/rate-limit errors (429/5xx/timeout).
      const handleStepError = (step: BambooPollStep, err: unknown): boolean => {
        if (this.stopped) return true;
        const isAuth =
          err instanceof BambooHttpError && (err.status === 401 || err.status === 403);
        const isRetryable = err instanceof BambooHttpError ? err.retryable : true;
        if (isAuth || isRetryable) {
          pollStatus.fatalErr = { step, err };
          return true;
        }
        pollStatus.lastNonFatalErr = { step, err };
        this.opts.logger.warn(
          {
            connectionId: connection.id,
            step,
            reason: err instanceof BambooHttpError ? err.message : 'poll error',
          },
          'Bamboo build watch poll step failed; continuing with remaining steps',
        );
        return false;
      };

      // Step 1: 1 server-wide latest-results sweep across all top-level plans.
      try {
        const activeResults = await fetchBambooActiveResults(
          connection.baseUrl,
          token,
          connection.id,
          reqOpts,
        );
        anyStepSucceeded = true;
        for (const item of activeResults) {
          if (!item.vcsRevisionKey) continue;
          const repoGroups = groupsBySha.get(item.vcsRevisionKey.toLowerCase());
          if (!repoGroups) continue;
          for (const group of repoGroups.values()) {
            const targetId = pickTargetWatchForBuild(group, item.run, discoveredByWatch);
            if (targetId) recordBuild(targetId, item.run);
          }
        }
      } catch (err) {
        handleStepError('active_results', err);
      }

      // Step 2: Follow-up single-result fetch for every known non-terminal buildKey
      // belonging to this connection (captures `InProgress` -> `Finished`/`NotBuilt`
      // transitions and `progress.percentageCompleted`).
      if (!pollStatus.fatalErr && !this.stopped) {
        const trackedKeysByWatch = new Map<string, Set<string>>();
        for (const row of inFlightRows) {
          const existingBuilds = parseBuildsJson(row.builds_json);
          for (const b of existingBuilds) {
            if (b.connectionId !== connection.id) continue;
            if (isCiBuildTerminalState(b.state)) continue;
            let set = trackedKeysByWatch.get(row.id);
            if (!set) {
              set = new Set();
              trackedKeysByWatch.set(row.id, set);
            }
            set.add(b.buildKey);
          }
        }

        const singleResultCache = new Map<string, BambooParsedBuild | null>();
        for (const [watchId, keys] of trackedKeysByWatch) {
          if (pollStatus.fatalErr || this.stopped) break;
          for (const buildKey of keys) {
            if (pollStatus.fatalErr || this.stopped) break;
            try {
              let single = singleResultCache.get(buildKey);
              if (single === undefined) {
                single = await fetchBambooBuildResult(
                  connection.baseUrl,
                  token,
                  connection.id,
                  buildKey,
                  reqOpts,
                );
                singleResultCache.set(buildKey, single);
              }
              anyStepSucceeded = true;
              if (single) {
                recordBuild(watchId, single.run);
              }
            } catch (err) {
              if (handleStepError('build_result', err)) break;
            }
          }
        }
      }

      // Step 3: Changeset lookup for `waiting` watches (and periodic multi-plan /
      // branch-plan discovery for in-flight watches), deduplicated per SHA within
      // the tick and routed through single-owner attribution.
      if (!pollStatus.fatalErr && !this.stopped) {
        const byChangesetCache = new Map<string, BambooParsedBuild[]>();
        const byCheckoutCache = new Map<string, BambooParsedBuild[]>();
        const byChangesetFailedShas = new Set<string>();
        const byCheckoutFailedShas = new Set<string>();

        for (const row of inFlightRows) {
          if (pollStatus.fatalErr || this.stopped) break;

          const pollCount = (this.watchPollCounts.get(row.id) ?? 0) + 1;
          this.watchPollCounts.set(row.id, pollCount);

          const existingBuilds = parseBuildsJson(row.builds_json);
          const hasKnownBuildsOnConn =
            existingBuilds.some((b) => b.connectionId === connection.id) ||
            (discoveredByWatch.get(row.id)?.size ?? 0) > 0;

          // Always query `byChangeset` while waiting; once a build is found, still
          // check on poll 1 and every 3rd poll so multi-plan / branch-plan fan-out
          // triggered by the same commit is discovered.
          const shouldQueryChangeset =
            !hasKnownBuildsOnConn || pollCount === 1 || pollCount % 3 === 0;
          if (!shouldQueryChangeset) continue;

          const shaLower = row.sha.toLowerCase();
          const group = groupsBySha.get(shaLower)?.get(row.repo_path);
          let attributedToRow = false;

          let byChangeset = byChangesetCache.get(shaLower);
          if (byChangeset === undefined && !byChangesetFailedShas.has(shaLower)) {
            try {
              byChangeset = await fetchBambooByChangeset(
                connection.baseUrl,
                token,
                connection.id,
                row.sha,
                reqOpts,
              );
              byChangesetCache.set(shaLower, byChangeset);
              anyStepSucceeded = true;
            } catch (err) {
              byChangesetFailedShas.add(shaLower);
              if (handleStepError('by_changeset', err)) break;
            }
          }

          if (byChangeset && byChangeset.length > 0 && group) {
            for (const item of byChangeset) {
              const targetId = pickTargetWatchForBuild(group, item.run, discoveredByWatch);
              if (targetId) {
                recordBuild(targetId, item.run);
                if (targetId === row.id) attributedToRow = true;
              }
            }
          }

          const stillNoBuildForRow =
            !hasKnownBuildsOnConn &&
            !attributedToRow &&
            (discoveredByWatch.get(row.id)?.size ?? 0) === 0;

          if (
            !pollStatus.fatalErr &&
            !this.stopped &&
            stillNoBuildForRow &&
            (now - row.pushed_at >= CHECKOUT_FALLBACK_AGE_MS || pollCount % 3 === 0)
          ) {
            // PA-258 §2.1 / BAM-17147: fallback for zero-diff re-runs & initial branch pushes.
            let byCheckout = byCheckoutCache.get(shaLower);
            if (byCheckout === undefined && !byCheckoutFailedShas.has(shaLower)) {
              try {
                byCheckout = await fetchBambooByCheckoutChangeset(
                  connection.baseUrl,
                  token,
                  connection.id,
                  row.sha,
                  reqOpts,
                );
                byCheckoutCache.set(shaLower, byCheckout);
                anyStepSucceeded = true;
              } catch (err) {
                byCheckoutFailedShas.add(shaLower);
                if (handleStepError('by_checkout_changeset', err)) break;
              }
            }

            if (byCheckout && byCheckout.length > 0 && group) {
              for (const item of byCheckout) {
                const targetId = pickTargetWatchForBuild(group, item.run, discoveredByWatch);
                if (targetId) recordBuild(targetId, item.run);
              }
            }
          }
        }
      }

      // Always persist discoveries collected by whichever steps succeeded.
      if (!this.stopped) {
        for (const [watchId, updates] of discoveredByWatch) {
          await this.applyBuildUpdates(watchId, updates);
        }
      }

      if (this.stopped) return;

      const backoffCause = pollStatus.fatalErr ?? (!anyStepSucceeded ? pollStatus.lastNonFatalErr : null);
      if (backoffCause) {
        state.consecutiveErrors += 1;
        const delayMs = Math.min(
          MAX_BACKOFF_MS,
          BASE_BACKOFF_MS * 2 ** (state.consecutiveErrors - 1),
        );
        state.nextAllowedAt = this.now() + delayMs;
        const reason =
          backoffCause.err instanceof BambooHttpError ? backoffCause.err.message : 'poll error';
        this.opts.logger.warn(
          {
            connectionId: connection.id,
            step: backoffCause.step,
            consecutiveErrors: state.consecutiveErrors,
            backoffMs: delayMs,
            reason,
          },
          'Bamboo build watch poll failed; backing off',
        );
      } else {
        // Reset backoff when polling succeeded without a fatal/retryable error.
        state.consecutiveErrors = 0;
        state.nextAllowedAt = 0;
      }
    } finally {
      state.inFlight = false;
    }
  }

  private async applyBuildUpdates(
    watchId: string,
    updates: ReadonlyMap<string, CiBuildRun>,
  ): Promise<void> {
    if (updates.size === 0) return;

    const current = this.readRowById(watchId);
    if (!current) return;

    const now = this.now();
    const mergedMap = new Map<string, CiBuildRun>();
    for (const b of parseBuildsJson(current.builds_json)) {
      mergedMap.set(buildDedupeKey(b), b);
    }
    for (const next of updates.values()) {
      const key = buildDedupeKey(next);
      const prev = mergedMap.get(key);
      // Preserve earliest known `startedAt` if Bamboo omits it on later states.
      const startedAt = next.startedAt ?? prev?.startedAt ?? null;
      const finishedAt =
        next.finishedAt ??
        prev?.finishedAt ??
        (isCiBuildTerminalState(next.state) ? now : null);
      const progressPct =
        next.state === 'running'
          ? (next.progressPct ?? prev?.progressPct)
          : next.progressPct;
      mergedMap.set(key, {
        ...next,
        startedAt,
        finishedAt,
        ...(progressPct !== undefined ? { progressPct } : {}),
      });
    }

    const mergedBuilds = sortBuilds([...mergedMap.values()]);
    const nextState = worstCiBuildState(mergedBuilds, 'waiting');
    const allTerminal =
      mergedBuilds.length > 0 && mergedBuilds.every((b) => isCiBuildTerminalState(b.state));

    let startedAt: number | null = current.started_at;
    for (const b of mergedBuilds) {
      if (b.startedAt !== null && (startedAt === null || b.startedAt < startedAt)) {
        startedAt = b.startedAt;
      }
    }

    let finishedAt: number | null = current.finished_at;
    if (allTerminal) {
      let maxFinished: number | null = null;
      for (const b of mergedBuilds) {
        if (b.finishedAt !== null && (maxFinished === null || b.finishedAt > maxFinished)) {
          maxFinished = b.finishedAt;
        }
      }
      finishedAt = maxFinished ?? finishedAt ?? now;
    } else {
      finishedAt = null;
    }

    // Decide whether to emit a Web Push notification (PA-259):
    // - On `failed`: notify immediately as soon as any plan fails (once per watch).
    // - On `passed`: notify once ALL discovered plans are terminal and worst is `passed`.
    // - `cancelled` and `no-build` do not send a pass/fail notification.
    let notifyOutcome: 'passed' | 'failed' | null = null;
    if (nextState === 'failed' && current.notified_state !== 'failed') {
      notifyOutcome = 'failed';
    } else if (allTerminal && nextState === 'passed' && current.notified_state === null) {
      notifyOutcome = 'passed';
    }

    const nextNotifiedState = notifyOutcome ?? current.notified_state;

    // Clear `seen_at` whenever the watch enters a newly finished state (or
    // worsens to `failed`), so remote CI server clock skew can never prevent
    // `markSeen()` from clearing an unseen indicator.
    const prevState = parseCiBuildState(current.state);
    const newlyFinished =
      isCiBuildNotifiableFinishState(nextState) &&
      (prevState !== nextState || (allTerminal && current.finished_at === null));
    const nextSeenAt = newlyFinished ? null : current.seen_at;

    // Refresh chat title from live session/planner chat if available.
    const latestTitle =
      this.opts.resolveChatTitle?.(
        current.chat_kind === 'planner' ? 'planner' : 'session',
        current.session_id,
        current.chat_id,
      ) ?? current.chat_title;

    this.opts.db
      .prepare(
        `UPDATE ci_watches
            SET state = ?,
                builds_json = ?,
                started_at = ?,
                finished_at = ?,
                seen_at = ?,
                notified_state = ?,
                chat_title = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        nextState,
        JSON.stringify(mergedBuilds),
        startedAt,
        finishedAt,
        nextSeenAt,
        nextNotifiedState,
        latestTitle,
        now,
        watchId,
      );

    if (notifyOutcome !== null) {
      const updatedRow = this.readRowById(watchId);
      if (updatedRow) {
        await this.sendFinishPush(this.rowToDto(updatedRow), notifyOutcome);
      }
    } else if (this.opts.onStateChange) {
      let progressPct: number | null = null;
      for (const b of mergedBuilds) {
        if (typeof b.progressPct === 'number') {
          progressPct = progressPct === null ? b.progressPct : Math.min(progressPct, b.progressPct);
        }
      }
      let prevProgressPct: number | null = null;
      if (prevState === 'running' && nextState === 'running') {
        for (const b of parseBuildsJson(current.builds_json)) {
          if (typeof b.progressPct === 'number') {
            prevProgressPct =
              prevProgressPct === null ? b.progressPct : Math.min(prevProgressPct, b.progressPct);
          }
        }
      }
      const progressChanged =
        prevState === 'running' &&
        nextState === 'running' &&
        progressPct !== null &&
        (prevProgressPct === null || Math.abs(progressPct - prevProgressPct) >= 10);

      if (prevState !== nextState || progressChanged) {
        try {
          this.opts.onStateChange({
            watchId,
            prevState,
            nextState,
            progressPct,
            startedAt,
            finishedAt,
          });
        } catch {
          /* best effort */
        }
      }
    }
  }

  private expireTimedOutWaitingWatches(): void {
    const now = this.now();
    const cutoff = now - this.noBuildWindowMs;
    const rows = this.opts.db
      .prepare(
        `SELECT id FROM ci_watches
          WHERE state = 'waiting'
            AND builds_json = '[]'
            AND pushed_at <= ?`,
      )
      .all(cutoff) as { id: string }[];

    if (rows.length === 0) return;

    const stmt = this.opts.db.prepare(
      `UPDATE ci_watches
          SET state = 'no-build', finished_at = ?, updated_at = ?
        WHERE id = ?`,
    );
    for (const r of rows) {
      stmt.run(now, now, r.id);
      this.watchPollCounts.delete(r.id);
      if (this.opts.onStateChange) {
        try {
          this.opts.onStateChange({
            watchId: r.id,
            prevState: 'waiting',
            nextState: 'no-build',
            progressPct: null,
            startedAt: null,
            finishedAt: now,
          });
        } catch {
          /* best effort */
        }
      }
    }
  }

  private async sendFinishPush(
    watch: AgentBuildWatch,
    outcome: 'passed' | 'failed',
  ): Promise<void> {
    const buildKey = watch.primaryBuildKey ?? watch.repoName;
    const title = `Build ${outcome} · ${buildKey}`;
    const body = `${watch.branch} — ${watch.chatTitle}`;
    const url =
      watch.chatKind === 'planner' && watch.chatId
        ? `/#/planner/${encodeURIComponent(watch.chatId)}`
        : watch.sessionId
          ? `/#/s/${encodeURIComponent(watch.sessionId)}`
          : '/';
    // `classifyApnsPushKind` and `extractWatchId` derive `build-passed`/`build-failed`
    // and `watchId` from `title` + `tag` (`ci-<id>`), preserving the 4-field Web Push contract.
    const payload: PushPayload = {
      title,
      body,
      url,
      tag: `ci-${watch.id}`,
    };
    try {
      await this.opts.push.send(payload);
    } catch (err) {
      this.opts.logger.warn({ err, watchId: watch.id, outcome }, 'failed sending CI build push notification');
    }
  }

  private prune(): void {
    const now = this.now();
    const cutoff = now - this.retentionMs;
    this.opts.db.prepare('DELETE FROM ci_watches WHERE pushed_at < ?').run(cutoff);

    const excessRows = this.opts.db
      .prepare(
        `SELECT id FROM ci_watches
          ORDER BY pushed_at DESC, created_at DESC
          LIMIT -1 OFFSET ?`,
      )
      .all(this.maxWatches) as { id: string }[];
    if (excessRows.length > 0) {
      const del = this.opts.db.prepare('DELETE FROM ci_watches WHERE id = ?');
      for (const r of excessRows) {
        del.run(r.id);
        this.watchPollCounts.delete(r.id);
      }
    }
  }

  private syncTimer(): void {
    if (this.stopped) return;
    const hasInFlight = this.readInFlightRows().length > 0;
    if (hasInFlight && this.timer === null) {
      this.timer = setInterval(() => {
        void this.pollOnce();
      }, this.pollIntervalMs);
      this.timer.unref?.();
    } else if (!hasInFlight && this.timer !== null) {
      this.stopTimer();
    }
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Build `sha -> repo_path -> candidates[]` spanning ALL persisted rows
   * (including already-terminal watches) whose SHA is currently in flight.
   * Including terminal sibling watches lets sticky ownership prevent an in-flight
   * watch from duplicating a build already owned by a finished sibling branch.
   */
  private buildAttributionGroups(
    inFlightRows: readonly CiWatchRow[],
  ): Map<string, Map<string, BuildAttributionCandidate[]>> {
    const activeShas = new Set(inFlightRows.map((r) => r.sha.toLowerCase()));
    const inFlightIds = new Set(inFlightRows.map((r) => r.id));
    const groupsBySha = new Map<string, Map<string, BuildAttributionCandidate[]>>();

    for (const row of this.readAllRows()) {
      const shaLower = row.sha.toLowerCase();
      if (!activeShas.has(shaLower)) continue;
      let byRepo = groupsBySha.get(shaLower);
      if (!byRepo) {
        byRepo = new Map();
        groupsBySha.set(shaLower, byRepo);
      }
      let bucket = byRepo.get(row.repo_path);
      if (!bucket) {
        bucket = [];
        byRepo.set(row.repo_path, bucket);
      }
      bucket.push({ row, inFlight: inFlightIds.has(row.id) });
    }
    return groupsBySha;
  }

  private readAllRows(): CiWatchRow[] {
    return this.opts.db
      .prepare('SELECT * FROM ci_watches ORDER BY pushed_at DESC, created_at DESC')
      .all() as CiWatchRow[];
  }

  private readInFlightRows(): CiWatchRow[] {
    const rows = this.readAllRows();
    return rows.filter((row) => isRowInFlight(row));
  }

  private readRowById(id: string): CiWatchRow | undefined {
    return this.opts.db.prepare('SELECT * FROM ci_watches WHERE id = ?').get(id) as
      | CiWatchRow
      | undefined;
  }

  private rowToDto(row: CiWatchRow): AgentBuildWatch {
    const builds = sortBuilds(parseBuildsJson(row.builds_json));
    const state = parseCiBuildState(row.state);
    const primary = builds[0] ?? null;
    const chatKind: AgentBuildWatchChatKind = row.chat_kind === 'planner' ? 'planner' : 'session';
    const liveTitle =
      this.opts.resolveChatTitle?.(chatKind, row.session_id, row.chat_id) ?? row.chat_title;

    const unseen = isCiBuildNotifiableFinishState(state) && row.seen_at === null;

    return {
      id: row.id,
      repoPath: row.repo_path,
      repoName: row.repo_name,
      remote: row.remote,
      remoteUrl: row.remote_url,
      branch: row.branch,
      sha: row.sha,
      pushedAt: row.pushed_at,
      chatKind,
      sessionId: row.session_id,
      conversationId: row.conversation_id,
      chatId: row.chat_id,
      chatTitle: liveTitle,
      state,
      builds,
      primaryBuildKey: primary?.buildKey ?? null,
      primaryCiUrl: primary?.ciUrl ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      seenAt: row.seen_at,
      unseen,
    };
  }
}

function buildDedupeKey(b: Pick<CiBuildRun, 'connectionId' | 'buildKey'>): string {
  return `${b.connectionId}\0${b.buildKey}`;
}

function mergeTickBuildRun(prev: CiBuildRun | undefined, next: CiBuildRun): CiBuildRun {
  if (!prev) return next;
  if (isCiBuildTerminalState(prev.state) && !isCiBuildTerminalState(next.state)) {
    return prev;
  }
  const startedAt = next.startedAt ?? prev.startedAt;
  const finishedAt = next.finishedAt ?? prev.finishedAt;
  const durationMs = next.durationMs ?? prev.durationMs;
  const progressPct =
    next.state === 'running' ? (next.progressPct ?? prev.progressPct) : next.progressPct;
  return {
    ...next,
    startedAt,
    finishedAt,
    durationMs,
    ...(progressPct !== undefined ? { progressPct } : {}),
  };
}

/**
 * Pick the single watch within a `(repo_path, sha)` group that owns a CI build
 * run, or `null` when an already-terminal sibling watch already owns it.
 *
 * Prevents pushing the same commit SHA to a non-building feature branch and
 * then to `master` from attaching the `master` build to both watches, firing
 * duplicate notifications, or misattributing the build to the earlier branch.
 */
function pickTargetWatchForBuild(
  group: readonly BuildAttributionCandidate[],
  run: CiBuildRun,
  discoveredByWatch: ReadonlyMap<string, ReadonlyMap<string, CiBuildRun>>,
  preferredBranch?: string | null,
): string | null {
  const dedupeKey = buildDedupeKey(run);

  // 1. Sticky ownership across all watches (in-flight and terminal) sharing (repo_path, sha).
  for (const candidate of group) {
    const inTick = discoveredByWatch.get(candidate.row.id)?.get(run.buildKey);
    if (inTick && buildDedupeKey(inTick) === dedupeKey) {
      return candidate.inFlight ? candidate.row.id : null;
    }
    const persisted = parseBuildsJson(candidate.row.builds_json);
    if (persisted.some((b) => buildDedupeKey(b) === dedupeKey)) {
      return candidate.inFlight ? candidate.row.id : null;
    }
  }

  const inFlight = group.filter((c) => c.inFlight);
  if (inFlight.length === 0) return null;
  if (inFlight.length === 1) return inFlight[0]!.row.id;

  let pool = inFlight;

  if (preferredBranch) {
    const branchMatched = pool.filter((c) => c.row.branch === preferredBranch);
    if (branchMatched.length > 0) {
      pool = branchMatched;
    }
  }

  if (pool.length > 1 && run.startedAt !== null) {
    const startedCutoff = run.startedAt + BUILD_START_SKEW_GRACE_MS;
    const beforeStart = pool.filter((c) => c.row.pushed_at <= startedCutoff);
    if (beforeStart.length > 0) {
      pool = beforeStart;
    }
  }

  const sorted = [...pool].sort(
    (a, b) =>
      b.row.pushed_at - a.row.pushed_at ||
      b.row.created_at - a.row.created_at ||
      a.row.id.localeCompare(b.row.id),
  );
  return sorted[0]!.row.id;
}

function hasBuildOnConnection(buildsJson: string, connectionId: string): boolean {
  return parseBuildsJson(buildsJson).some((b) => b.connectionId === connectionId);
}

function sortBuilds(builds: readonly CiBuildRun[]): CiBuildRun[] {
  return [...builds].sort((a, b) => {
    const sev = compareCiBuildSeverityDesc(a.state, b.state);
    if (sev !== 0) return sev;
    return a.buildKey.localeCompare(b.buildKey);
  });
}

function parseBuildsJson(raw: string): CiBuildRun[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CiBuildRun =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as CiBuildRun).buildKey === 'string' &&
        typeof (item as CiBuildRun).state === 'string',
    );
  } catch {
    return [];
  }
}

function parseCiBuildState(raw: string): CiBuildState {
  switch (raw) {
    case 'waiting':
    case 'queued':
    case 'running':
    case 'passed':
    case 'failed':
    case 'cancelled':
    case 'no-build':
      return raw;
    default:
      return 'waiting';
  }
}

function isRowInFlight(row: CiWatchRow): boolean {
  const state = parseCiBuildState(row.state);
  if (state === 'waiting' || state === 'queued' || state === 'running') return true;
  // A push with one failed plan and one still-running plan has worst state
  // `failed`, yet must keep polling until every plan finishes.
  const builds = parseBuildsJson(row.builds_json);
  return builds.some((b) => !isCiBuildTerminalState(b.state));
}

function rowMatchesForgejoRepo(row: CiWatchRow, wantRepoLower: string): boolean {
  const parsed = parseForgejoRemoteUrl(row.remote_url);
  if (parsed && parsed.fullName.toLowerCase() === wantRepoLower) {
    return true;
  }
  const builds = parseBuildsJson(row.builds_json);
  return builds.some(
    (b) => b.kind === 'forgejo' && b.planKey.split(':')[0]?.trim().toLowerCase() === wantRepoLower,
  );
}

/**
 * Safe path relationship check (using `path.relative`, never string prefix) so
 * a push from `<repo>/.worktrees/feature` matches a webhook mapped to `<repo>`
 * (and vice versa).
 */
function pathsShareTree(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  if (normA === normB) return true;
  const relAB = path.relative(normA, normB);
  if (relAB === '' || (!relAB.startsWith('..') && !path.isAbsolute(relAB))) return true;
  const relBA = path.relative(normB, normA);
  if (relBA === '' || (!relBA.startsWith('..') && !path.isAbsolute(relBA))) return true;
  return false;
}
