import type { FastifyBaseLogger } from 'fastify';
import {
  FORGEJO_REPO_RE,
  clampTitle,
  type AgentBuildWatch,
  type AgentEvent,
  type CiBuildLogsResponse,
  type CiBuildRun,
  type CiBuildState,
  type SendCiFailureResponse,
  type TestCiConnectionResponse,
} from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { DocWorkspaceService } from '../doc-workspaces/index.js';
import { PlannerChatError, type PlannerChatService } from '../planner/chats.js';
import type { PushService } from '../push/index.js';
import { SessionError, type SessionManager, type StructuredLikeSession } from '../sessions/manager.js';
import type { PromptQueueService } from '../sessions/prompt-queue.js';
import { WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import { BambooHttpError, fetchBambooFailureLogs, testBambooConnection } from './bamboo.js';
import { BuildTracker } from './build-tracker.js';
import { CiConnectionError, CiConnectionStore, type CiConnectionWithCredential } from './connections-store.js';
import {
  CiFailureSendError,
  MAX_CI_LOG_BYTES,
  MAX_CI_LOG_LINES,
  capCiLogTail,
  formatCiFailureLogAttachment,
  formatCiFailurePrompt,
  type FormattedCiFailureLogAttachment,
} from './failure-logs.js';
import {
  ForgejoHttpError,
  fetchForgejoFailureLogs,
  matchForgejoConnection,
  testForgejoConnection,
} from './forgejo.js';
import { PushDetector, type AttributionTurnCandidate } from './push-detector.js';

export * from './bamboo.js';
export * from './build-tracker.js';
export * from './connections-store.js';
export * from './failure-logs.js';
export * from './forgejo.js';
export * from './push-detector.js';

export interface ResumingSessionLookup {
  sessionId: string;
  cwd: string;
}

export type WebhookFailureLogFetchParams =
  | {
      kind: 'forgejo';
      watch?: AgentBuildWatch | null;
      repoFullName: string;
      runId?: string | null;
      buildNumber?: number | null;
      sha?: string | null;
      repositoryUrl?: string | null;
      buildKey: string;
    }
  | {
      kind: 'bamboo';
      watch?: AgentBuildWatch | null;
      buildResultKey: string;
      buildKey: string;
    };

export type WebhookFailureLogFetchResult =
  | {
      ok: true;
      attachment: FormattedCiFailureLogAttachment;
    }
  | {
      ok: false;
      reason: string;
    };

export interface CiBuildWatchServiceOptions {
  db: Db;
  encKey: Buffer | undefined;
  workspaces: WorkspaceRegistry;
  docWorkspaces: DocWorkspaceService;
  sessions: SessionManager;
  promptQueue: PromptQueueService;
  plannerChats: PlannerChatService;
  push: PushService;
  /** PA-338: optional hook for watch state transitions (e.g. Live Activity push-to-update). */
  onWatchStateChange?: (event: {
    watchId: string;
    prevState: CiBuildState;
    nextState: CiBuildState;
    progressPct: number | null;
    startedAt: number | null;
    finishedAt: number | null;
  }) => void;
  /** PA-262: boot-gate lookup so sending to a resuming session queues visibly. */
  resumingSessionFor?: (sessionId: string) => ResumingSessionLookup | null;
  resumingSessionForConversation?: (conversationId: string) => ResumingSessionLookup | null;
  /** Optional `fetch` override for tests. */
  fetchImpl?: typeof fetch;
  /** Enable background 15 s reflog scanner & 10 s CI poller (default true). */
  enableBackgroundPolling?: boolean;
  logger: FastifyBaseLogger;
}

/**
 * PA-259 / PA-260: Top-level coordinator for CI connections, reflog push
 * detection, and Bamboo + Forgejo Actions build tracking.
 */
export class CiBuildWatchService {
  readonly connections: CiConnectionStore;
  readonly tracker: BuildTracker;
  readonly pushDetector: PushDetector;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly enableBackgroundPolling: boolean;
  private readonly opts: CiBuildWatchServiceOptions;

  constructor(opts: CiBuildWatchServiceOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl;
    this.enableBackgroundPolling = opts.enableBackgroundPolling ?? true;

    this.connections = new CiConnectionStore({
      db: opts.db,
      encKey: opts.encKey,
      logger: opts.logger,
    });

    this.tracker = new BuildTracker({
      db: opts.db,
      connections: this.connections,
      push: opts.push,
      resolveChatTitle: (kind, sessionId, chatId) => {
        if (kind === 'planner' && chatId) {
          const chat = opts.plannerChats.get(chatId);
          return chat?.title ?? chat?.workspaceName ?? null;
        }
        if (sessionId) {
          const session = opts.sessions.find(sessionId);
          return session?.title ?? null;
        }
        return null;
      },
      ...(opts.onWatchStateChange ? { onStateChange: opts.onWatchStateChange } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      logger: opts.logger,
    });

    this.pushDetector = new PushDetector({
      getWorkspaceRoots: () => opts.workspaces.getRoots(),
      getExcludedVaultPaths: () => opts.docWorkspaces.list('notes').map((v) => v.path),
      getAttributionCandidates: (now): AttributionTurnCandidate[] => [
        ...opts.sessions.recentStructuredTurnActivity(now),
        ...opts.plannerChats.recentTurnActivity(now),
      ],
      onAttributedPush: (attributed) => {
        const created = this.tracker.recordPush(attributed);
        if (created && this.enableBackgroundPolling) {
          // Trigger an immediate initial poll so fast webhook-triggered Bamboo
          // or Forgejo Actions builds appear without waiting a full 10 s tick.
          void this.tracker.pollOnce();
        }
      },
      logger: opts.logger,
    });
  }

  async start(): Promise<void> {
    if (!this.enableBackgroundPolling) return;
    this.tracker.start();
    await this.pushDetector.start();
  }

  stop(): void {
    this.pushDetector.stop();
    this.tracker.stop();
  }

  async testConnection(id: string): Promise<TestCiConnectionResponse> {
    const conn = this.connections.get(id);
    const testedAt = Date.now();
    const token = this.connections.decryptToken(id);
    if (token === null) {
      const message = 'This server token could not be decrypted. Re-enter it and save before testing.';
      this.connections.recordTestResult(id, false, message, testedAt);
      return { ok: false, message, serverVersion: null, testedAt };
    }

    const result =
      conn.kind === 'forgejo'
        ? await testForgejoConnection(conn.baseUrl, token, {
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          })
        : await testBambooConnection(conn.baseUrl, token, {
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          });
    this.connections.recordTestResult(id, result.ok, result.ok ? null : result.message, testedAt);
    return {
      ok: result.ok,
      message: result.message,
      serverVersion: result.serverVersion,
      testedAt,
    };
  }

  /**
   * PA-395: Read-only bounded CI build log fetch for the native CI Build Log
   * Viewer (`GET /api/ci/agent-builds/:id/logs`).
   *
   * Reuses the exact same Bamboo / Forgejo bounded tail fetcher and
   * `capCiLogTail` (`sanitizeUntrustedText`, strict line & byte caps) from
   * `failure-logs.ts`. Never logs fetched CI log text or tokens.
   */
  async readBuildLogs(
    watchId: string,
    opts: { buildKey?: string; maxLines?: number; maxBytes?: number } = {},
  ): Promise<CiBuildLogsResponse> {
    const watch = this.tracker.get(watchId);
    if (!watch) {
      throw new CiFailureSendError('No such CI build watch.', 'not_found', 404);
    }

    const targetBuild = selectBuildForLogs(watch, opts.buildKey);
    const conn = this.requireConnection(targetBuild.connectionId);
    const token = this.connections.decryptToken(conn.id);
    if (token === null) {
      throw new CiFailureSendError(
        'This CI server token could not be decrypted. Re-enter it in Settings → CI servers.',
        'token_undecryptable',
        409,
      );
    }

    const maxLines =
      opts.maxLines !== undefined && Number.isFinite(opts.maxLines)
        ? Math.max(1, Math.min(500, Math.trunc(opts.maxLines)))
        : MAX_CI_LOG_LINES;
    const maxBytes =
      opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes)
        ? Math.max(1024, Math.min(64 * 1024, Math.trunc(opts.maxBytes)))
        : MAX_CI_LOG_BYTES;

    const fetched = await this.fetchFailedBuildLogs(watch, targetBuild, conn, token);
    const capped = capCiLogTail(fetched.text, {
      maxLines,
      maxBytes,
      upstreamTruncated: fetched.upstreamTruncated,
    });

    return {
      watchId: watch.id,
      buildKey: targetBuild.buildKey,
      kind: targetBuild.kind,
      state: targetBuild.state,
      repoName: watch.repoName,
      branch: watch.branch,
      sha: watch.sha,
      ciUrl: targetBuild.ciUrl ?? watch.primaryCiUrl,
      jobs: fetched.jobs,
      logs: capped.text,
      truncated: capped.truncated,
      lineCount: capped.lineCount,
      byteCount: capped.byteCount,
      fetchedAt: Date.now(),
    };
  }

  /**
   * PA-262: Human-initiated "Send failure to agent".
   *
   * Fetches the failing job's log tail from Bamboo or Forgejo, sanitizes with
   * `sanitizeUntrustedText`, caps to ~200 lines / 32 KB, wraps inside a fresh
   * per-delivery `<<<CI …>>>` nonce fence, and delivers it as the person's own
   * message into the pushing coding session (via `PromptQueueService.submit`,
   * resuming finished sessions the same way existing "continue" paths do) or
   * Pocket Agent chat (via `sendMessage` when idle, or `queuePrompt` when busy).
   *
   * Security invariants:
   * - Never called automatically, never exposed to MCP or unattended triggers.
   * - Never logs the fetched log text or formatted prompt.
   */
  async sendFailureToAgent(
    watchId: string,
    opts: { buildKey?: string } = {},
  ): Promise<SendCiFailureResponse> {
    const watch = this.tracker.get(watchId);
    if (!watch) {
      throw new CiFailureSendError('No such CI build watch.', 'not_found', 404);
    }

    const targetBuild = selectFailedBuild(watch, opts.buildKey);

    // Pre-validate that the destination chat/session still exists and is usable
    // before spending a CI API call to download logs.
    await this.precheckDestination(watch);

    const conn = this.requireConnection(targetBuild.connectionId);
    const token = this.connections.decryptToken(conn.id);
    if (token === null) {
      throw new CiFailureSendError(
        'This CI server token could not be decrypted. Re-enter it in Settings → CI servers.',
        'token_undecryptable',
        409,
      );
    }

    const fetched = await this.fetchFailedBuildLogs(watch, targetBuild, conn, token);

    const formatted = formatCiFailurePrompt({
      buildKey: targetBuild.buildKey,
      branch: watch.branch,
      sha: watch.sha,
      repoName: watch.repoName,
      ciUrl: targetBuild.ciUrl ?? watch.primaryCiUrl,
      jobs: fetched.jobs,
      rawLogText: fetched.text,
      upstreamTruncated: fetched.upstreamTruncated,
    });

    if (watch.chatKind === 'planner') {
      return this.deliverToPlannerChat(watch, targetBuild, formatted);
    }
    return this.deliverToCodingSession(watch, targetBuild, formatted);
  }

  /**
   * PA-301: Internal-only (non-HTTP, non-MCP) best-effort failing log fetcher
   * for `WebhookService`. Reuses the exact same Forgejo 16+/17 & Bamboo fetch +
   * `sanitizeUntrustedText` + 200-line / 32 KB cap + fresh `<<<CI … <nonce>>>>`
   * fence pipeline as `sendFailureToAgent`, while leaving
   * `POST /api/ci/agent-builds/:id/send-failure` strictly human-only.
   *
   * Never throws and never logs raw CI log text or formatted prompt blocks.
   */
  async fetchFailureLogsForWebhook(
    params: WebhookFailureLogFetchParams,
  ): Promise<WebhookFailureLogFetchResult> {
    const reqOpts = this.fetchImpl ? { fetchImpl: this.fetchImpl } : {};

    if (params.kind === 'forgejo') {
      const repoPart = params.repoFullName.trim();
      if (!FORGEJO_REPO_RE.test(repoPart)) {
        return { ok: false, reason: 'Invalid Forgejo repository name' };
      }
      const slash = repoPart.indexOf('/');
      const owner = repoPart.slice(0, slash);
      const repo = repoPart.slice(slash + 1);

      const candidates = this.resolveForgejoConnectionsForWebhook(params);
      if (candidates.length === 0) {
        return { ok: false, reason: 'No matching Forgejo CI server connection is configured' };
      }

      let lastReason = 'Could not fetch Forgejo failure logs';
      for (const entry of candidates) {
        try {
          const fetched = await fetchForgejoFailureLogs(
            entry.connection.baseUrl,
            entry.token,
            owner,
            repo,
            {
              ...reqOpts,
              runId: params.runId ?? null,
              buildNumber: params.buildNumber ?? null,
              sha: params.sha ?? params.watch?.sha ?? null,
            },
          );
          const attachment = formatCiFailureLogAttachment({
            buildKey: params.buildKey,
            jobs: fetched.jobs,
            rawLogText: fetched.text,
            upstreamTruncated: fetched.upstreamTruncated,
          });
          return { ok: true, attachment };
        } catch (err) {
          lastReason =
            err instanceof ForgejoHttpError ? err.message : 'Forgejo failure log fetch failed';
          // Metadata-only warning — never log raw CI logs or tokens.
          this.opts.logger.warn(
            {
              connectionId: entry.connection.id,
              repoFullName: repoPart,
              status: err instanceof ForgejoHttpError ? err.status : 0,
              reason: lastReason,
            },
            'Best-effort Forgejo failure log fetch for webhook did not succeed',
          );
        }
      }
      return { ok: false, reason: lastReason };
    }

    // Bamboo
    const buildResultKey = params.buildResultKey.trim();
    if (!buildResultKey) {
      return { ok: false, reason: 'Missing Bamboo buildResultKey' };
    }

    const candidates = this.resolveBambooConnectionsForWebhook(params);
    if (candidates.length === 0) {
      return { ok: false, reason: 'No Bamboo CI server connection is configured' };
    }

    let lastReason = 'Could not fetch Bamboo failure logs';
    for (const entry of candidates) {
      try {
        const fetched = await fetchBambooFailureLogs(
          entry.connection.baseUrl,
          entry.token,
          buildResultKey,
          reqOpts,
        );
        const attachment = formatCiFailureLogAttachment({
          buildKey: params.buildKey,
          jobs: fetched.jobs,
          rawLogText: fetched.text,
          upstreamTruncated: fetched.upstreamTruncated,
        });
        return { ok: true, attachment };
      } catch (err) {
        lastReason =
          err instanceof BambooHttpError ? err.message : 'Bamboo failure log fetch failed';
        this.opts.logger.warn(
          {
            connectionId: entry.connection.id,
            buildResultKey,
            status: err instanceof BambooHttpError ? err.status : 0,
            reason: lastReason,
          },
          'Best-effort Bamboo failure log fetch for webhook did not succeed',
        );
      }
    }
    return { ok: false, reason: lastReason };
  }

  private resolveForgejoConnectionsForWebhook(
    params: Extract<WebhookFailureLogFetchParams, { kind: 'forgejo' }>,
  ): CiConnectionWithCredential[] {
    const all = this.connections.listWithCredentials('forgejo');
    if (all.length === 0) return [];

    const ordered: CiConnectionWithCredential[] = [];
    const seen = new Set<string>();
    const add = (entry: CiConnectionWithCredential | undefined) => {
      if (entry && !seen.has(entry.connection.id)) {
        seen.add(entry.connection.id);
        ordered.push(entry);
      }
    };

    // 1. Prefer connection already attached to the matched watch's Forgejo build.
    if (params.watch) {
      for (const b of params.watch.builds) {
        if (b.kind === 'forgejo') {
          add(all.find((e) => e.connection.id === b.connectionId));
        }
      }
      // 2. Match watch remoteUrl against connection baseUrl / sshHost.
      if (params.watch.remoteUrl) {
        for (const e of all) {
          if (matchForgejoConnection(params.watch.remoteUrl, e.connection) !== null) {
            add(e);
          }
        }
      }
    }

    // 3. Match webhook payload repositoryUrl against connection baseUrl / sshHost.
    if (params.repositoryUrl) {
      for (const e of all) {
        if (matchForgejoConnection(params.repositoryUrl, e.connection) !== null) {
          add(e);
        }
      }
    }

    // 4. If none matched by URL and exactly one Forgejo connection exists, try it.
    if (ordered.length === 0 && all.length === 1) {
      add(all[0]);
    }

    return ordered;
  }

  private resolveBambooConnectionsForWebhook(
    params: Extract<WebhookFailureLogFetchParams, { kind: 'bamboo' }>,
  ): CiConnectionWithCredential[] {
    const all = this.connections.listWithCredentials('bamboo');
    if (all.length === 0) return [];

    const ordered: CiConnectionWithCredential[] = [];
    const seen = new Set<string>();
    const add = (entry: CiConnectionWithCredential | undefined) => {
      if (entry && !seen.has(entry.connection.id)) {
        seen.add(entry.connection.id);
        ordered.push(entry);
      }
    };

    if (params.watch) {
      const wantKey = params.buildResultKey.trim().toUpperCase();
      for (const b of params.watch.builds) {
        if (b.kind === 'bamboo' && b.buildKey.toUpperCase() === wantKey) {
          add(all.find((e) => e.connection.id === b.connectionId));
        }
      }
      for (const b of params.watch.builds) {
        if (b.kind === 'bamboo') {
          add(all.find((e) => e.connection.id === b.connectionId));
        }
      }
    }

    // Only fall back to an unattached Bamboo connection when unambiguously
    // single-server (mirrors `resolveForgejoConnectionsForWebhook`).
    if (ordered.length === 0 && all.length === 1) {
      add(all[0]);
    }
    return ordered;
  }

  private requireConnection(connectionId: string) {
    try {
      return this.connections.get(connectionId);
    } catch (err) {
      if (err instanceof CiConnectionError && err.code === 'not_found') {
        throw new CiFailureSendError(
          'The CI server connection for this build no longer exists.',
          'not_found',
          404,
        );
      }
      throw err;
    }
  }

  private async precheckDestination(watch: AgentBuildWatch): Promise<void> {
    if (watch.chatKind === 'planner') {
      if (!watch.chatId || !this.opts.plannerChats.get(watch.chatId)) {
        throw new CiFailureSendError(
          'The Pocket Agent chat that pushed this commit no longer exists.',
          'not_found',
          404,
        );
      }
      if (this.opts.plannerChats.isLiveActive(watch.chatId)) {
        throw new CiFailureSendError(
          'Gemini Live is active in this chat; pause it before sending CI failure logs.',
          'busy',
          409,
        );
      }
      return;
    }

    // Coding session precheck
    if (this.findResumingSession(watch) !== null) return;

    const live = this.findLiveStructuredSession(watch);
    if (live !== null) return;

    if (watch.sessionId) {
      const direct = this.opts.sessions.get(watch.sessionId);
      if (direct && direct.isAlive() && direct.transport !== 'structured') {
        throw new CiFailureSendError(
          'CI failure logs can only be sent to structured coding sessions.',
          'unsupported_transport',
          400,
        );
      }
    }

    const persisted = watch.sessionId ? this.opts.sessions.find(watch.sessionId) : undefined;
    const resumeId = persisted?.agentSessionId ?? watch.conversationId;
    if (!resumeId) {
      throw new CiFailureSendError(
        'This finished coding session cannot be resumed because it has no saved conversation ID.',
        'not_resumable',
        409,
      );
    }

    const rawCwd = persisted?.cwd ?? watch.repoPath;
    try {
      await this.opts.workspaces.resolveWorkspacePath(rawCwd);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        throw new CiFailureSendError(err.message, err.code, status);
      }
      throw err;
    }
  }

  private async fetchFailedBuildLogs(
    watch: AgentBuildWatch,
    build: CiBuildRun,
    conn: ReturnType<CiConnectionStore['get']>,
    token: string,
  ): Promise<{ jobs: string[]; text: string; upstreamTruncated: boolean }> {
    const reqOpts = this.fetchImpl ? { fetchImpl: this.fetchImpl } : {};
    try {
      if (build.kind === 'forgejo') {
        const slug = resolveForgejoOwnerRepo(watch, build, conn);
        if (!slug) {
          throw new CiFailureSendError(
            'Could not determine the Forgejo owner/repository for this build.',
            'ci_logs_unavailable',
            400,
          );
        }
        return await fetchForgejoFailureLogs(conn.baseUrl, token, slug.owner, slug.repo, {
          ...reqOpts,
          runId: build.externalRunId ?? null,
          buildNumber: build.buildNumber,
          sha: watch.sha,
        });
      }
      return await fetchBambooFailureLogs(conn.baseUrl, token, build.buildKey, reqOpts);
    } catch (err) {
      if (err instanceof CiFailureSendError) throw err;
      if (err instanceof BambooHttpError || err instanceof ForgejoHttpError) {
        if (err.status === 401 || err.status === 403) {
          throw new CiFailureSendError(err.message, 'ci_auth_error', 502);
        }
        if (err.status === 404) {
          throw new CiFailureSendError(err.message, 'ci_logs_unavailable', 404);
        }
        if (err.status === 400) {
          throw new CiFailureSendError(err.message, 'bad_request', 400);
        }
        throw new CiFailureSendError(err.message, 'ci_unreachable', 502);
      }
      throw err;
    }
  }

  private async deliverToPlannerChat(
    watch: AgentBuildWatch,
    build: CiBuildRun,
    formatted: ReturnType<typeof formatCiFailurePrompt>,
  ): Promise<SendCiFailureResponse> {
    const chatId = watch.chatId;
    if (!chatId || !this.opts.plannerChats.get(chatId)) {
      throw new CiFailureSendError(
        'The Pocket Agent chat that pushed this commit no longer exists.',
        'not_found',
        404,
      );
    }

    const queueIntoPlanner = (): SendCiFailureResponse => {
      try {
        const queued = this.opts.plannerChats.queuePrompt(chatId, formatted.prompt);
        const position = Math.max(1, this.opts.plannerChats.queuedPrompts(chatId).length);
        this.tracker.markSeen([watch.id]);
        return {
          ok: true,
          watchId: watch.id,
          buildKey: build.buildKey,
          chatKind: 'planner',
          sessionId: null,
          chatId,
          resumed: false,
          delivery: 'queued',
          position,
          promptId: queued.id,
          truncated: formatted.truncated,
          lineCount: formatted.lineCount,
          byteCount: formatted.byteCount,
          jobs: formatted.jobs,
        };
      } catch (err) {
        if (err instanceof PlannerChatError) {
          const status =
            err.code === 'not_found'
              ? 404
              : err.code === 'busy' || err.code === 'not_configured'
                ? 409
                : 400;
          throw new CiFailureSendError(err.message, err.code, status);
        }
        throw err;
      }
    };

    if (this.opts.plannerChats.isBusy(chatId)) {
      return queueIntoPlanner();
    }

    const gen = this.opts.plannerChats.sendMessage(chatId, formatted.prompt, {
      origin: 'human',
    });
    let first: IteratorResult<AgentEvent>;
    try {
      first = await gen.next();
    } catch (err) {
      if (err instanceof PlannerChatError) {
        if (err.code === 'busy') {
          return queueIntoPlanner();
        }
        const status =
          err.code === 'not_found' ? 404 : err.code === 'not_configured' ? 409 : 400;
        throw new CiFailureSendError(err.message, err.code, status);
      }
      throw err;
    }

    // `user_prompt` has already been emitted & persisted by the first yield.
    // Drain the rest of the turn asynchronously so observers receive live events.
    if (!first.done) {
      void (async () => {
        try {
          for await (const _ev of gen) {
            // drained — observers receive events via PlannerChatService.emit
          }
        } catch (err) {
          // Never log the prompt or CI log text; log structured error code/name only.
          this.opts.logger.warn(
            {
              watchId: watch.id,
              chatId,
              errorType: err instanceof Error ? err.name : 'unknown',
            },
            'background planner turn ended with error after CI failure prompt',
          );
        }
      })();
    }

    this.tracker.markSeen([watch.id]);
    return {
      ok: true,
      watchId: watch.id,
      buildKey: build.buildKey,
      chatKind: 'planner',
      sessionId: null,
      chatId,
      resumed: false,
      delivery: 'sent',
      position: null,
      promptId: null,
      truncated: formatted.truncated,
      lineCount: formatted.lineCount,
      byteCount: formatted.byteCount,
      jobs: formatted.jobs,
    };
  }

  private findResumingSession(watch: AgentBuildWatch): ResumingSessionLookup | null {
    if (watch.sessionId) {
      const bySession = this.opts.resumingSessionFor?.(watch.sessionId);
      if (bySession) return bySession;
    }
    if (watch.conversationId) {
      const byConv = this.opts.resumingSessionForConversation?.(watch.conversationId);
      if (byConv) return byConv;
    }
    return null;
  }

  private findLiveStructuredSession(watch: AgentBuildWatch): StructuredLikeSession | null {
    if (watch.sessionId) {
      const direct = this.opts.sessions.get(watch.sessionId);
      if (direct && direct.isAlive() && direct.transport === 'structured') {
        return direct;
      }
    }
    if (watch.conversationId) {
      const holder = this.opts.sessions.findLiveConversationHolder(watch.conversationId);
      if (holder && holder.isAlive()) {
        return holder;
      }
    }
    return null;
  }

  private async deliverToCodingSession(
    watch: AgentBuildWatch,
    build: CiBuildRun,
    formatted: ReturnType<typeof formatCiFailurePrompt>,
  ): Promise<SendCiFailureResponse> {
    // 1. If the session is currently in the boot resume gate, park visibly behind it.
    const resuming = this.findResumingSession(watch);
    if (resuming) {
      const parked = this.opts.promptQueue.submitForResumingSession(
        resuming.sessionId,
        resuming.cwd,
        formatted.prompt,
        { turnContext: { origin: 'human' } },
      );
      if (!parked.queued) {
        throw new CiFailureSendError(
          'The prompt queue is full for this resuming session.',
          'queue_full',
          409,
        );
      }
      this.tracker.markSeen([watch.id]);
      return {
        ok: true,
        watchId: watch.id,
        buildKey: build.buildKey,
        chatKind: 'session',
        sessionId: resuming.sessionId,
        chatId: null,
        resumed: false,
        delivery: 'queued',
        position: parked.position,
        promptId: parked.promptId,
        truncated: formatted.truncated,
        lineCount: formatted.lineCount,
        byteCount: formatted.byteCount,
        jobs: formatted.jobs,
      };
    }

    // 2. Use the live structured session if still running, or resume the finished
    //    conversation the exact same way existing "continue" paths do.
    let targetLive = this.findLiveStructuredSession(watch);
    let resumed = false;

    if (!targetLive) {
      const persisted = watch.sessionId ? this.opts.sessions.find(watch.sessionId) : undefined;
      const resumeAgentSessionId = persisted?.agentSessionId ?? watch.conversationId;
      if (!resumeAgentSessionId) {
        throw new CiFailureSendError(
          'This finished coding session cannot be resumed because it has no saved conversation ID.',
          'not_resumable',
          409,
        );
      }

      let resolvedCwd: string;
      try {
        resolvedCwd = await this.opts.workspaces.resolveWorkspacePath(
          persisted?.cwd ?? watch.repoPath,
        );
      } catch (err) {
        if (err instanceof WorkspaceError) {
          const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
          throw new CiFailureSendError(err.message, err.code, status);
        }
        throw err;
      }

      const agent = persisted?.agent ?? 'claude';
      const titleSource = persisted?.title ?? watch.chatTitle;
      const title = titleSource ? clampTitle(titleSource) : undefined;

      try {
        const created = await this.opts.sessions.create({
          agent,
          cwd: resolvedCwd,
          cols: 80,
          rows: 24,
          ...(title ? { title } : {}),
          transport: 'structured',
          resumeAgentSessionId,
          forkSession: false,
          skipPermissions: persisted?.skipPermissionsEnabled ?? false,
        });
        if (created.transport !== 'structured') {
          throw new CiFailureSendError(
            'Resumed session is not a structured coding session.',
            'unsupported_transport',
            400,
          );
        }
        targetLive = created;
        resumed = true;
        this.tracker.updateSessionId(watch.id, created.id);
      } catch (err) {
        if (err instanceof SessionError) {
          throw new CiFailureSendError(err.message, err.code, err.statusCode);
        }
        throw err;
      }
    }

    // 3. Submit via `PromptQueueService.submit` so a busy working tree queues
    //    visibly rather than forcing a concurrent turn.
    const outcome = this.opts.promptQueue.submit(targetLive, formatted.prompt, {
      turnContext: { origin: 'human' },
    });

    if (outcome.queued) {
      this.tracker.markSeen([watch.id]);
      return {
        ok: true,
        watchId: watch.id,
        buildKey: build.buildKey,
        chatKind: 'session',
        sessionId: targetLive.id,
        chatId: null,
        resumed,
        delivery: 'queued',
        position: outcome.position,
        promptId: outcome.promptId,
        truncated: formatted.truncated,
        lineCount: formatted.lineCount,
        byteCount: formatted.byteCount,
        jobs: formatted.jobs,
      };
    }

    if (!outcome.sent) {
      throw new CiFailureSendError(
        outcome.full
          ? 'The prompt queue is full for this session.'
          : 'The target coding session ended before the prompt could be sent.',
        outcome.full ? 'queue_full' : 'session_ended',
        409,
      );
    }

    this.tracker.markSeen([watch.id]);
    return {
      ok: true,
      watchId: watch.id,
      buildKey: build.buildKey,
      chatKind: 'session',
      sessionId: targetLive.id,
      chatId: null,
      resumed,
      delivery: 'sent',
      position: null,
      promptId: null,
      truncated: formatted.truncated,
      lineCount: formatted.lineCount,
      byteCount: formatted.byteCount,
      jobs: formatted.jobs,
    };
  }
}

function selectBuildForLogs(watch: AgentBuildWatch, requestedBuildKey?: string): CiBuildRun {
  if (requestedBuildKey) {
    const exact = watch.builds.find((b) => b.buildKey === requestedBuildKey);
    if (!exact) {
      throw new CiFailureSendError(
        'The requested CI build was not found on this watch item.',
        'not_found',
        404,
      );
    }
    return exact;
  }

  const failed = watch.builds.find((b) => b.state === 'failed');
  if (failed) return failed;

  if (watch.primaryBuildKey) {
    const primary = watch.builds.find((b) => b.buildKey === watch.primaryBuildKey);
    if (primary) return primary;
  }

  const first = watch.builds[0];
  if (!first) {
    throw new CiFailureSendError(
      'No CI build runs have been reported for this watch yet.',
      'ci_logs_unavailable',
      409,
    );
  }
  return first;
}

function selectFailedBuild(watch: AgentBuildWatch, requestedBuildKey?: string): CiBuildRun {
  if (requestedBuildKey) {
    const exact = watch.builds.find((b) => b.buildKey === requestedBuildKey);
    if (!exact) {
      throw new CiFailureSendError(
        'The requested CI build was not found on this watch item.',
        'not_found',
        404,
      );
    }
    if (exact.state !== 'failed') {
      throw new CiFailureSendError(
        'Only failed CI builds can be sent to the agent.',
        'build_not_failed',
        409,
      );
    }
    return exact;
  }

  const failed = watch.builds.find((b) => b.state === 'failed');
  if (watch.state !== 'failed' || !failed) {
    throw new CiFailureSendError(
      'Only failed CI builds can be sent to the agent.',
      'build_not_failed',
      409,
    );
  }
  return failed;
}

function resolveForgejoOwnerRepo(
  watch: AgentBuildWatch,
  build: CiBuildRun,
  conn: Pick<ReturnType<CiConnectionStore['get']>, 'baseUrl' | 'sshHost'>,
): { owner: string; repo: string } | null {
  const fromRemote = matchForgejoConnection(watch.remoteUrl, conn);
  if (fromRemote) return { owner: fromRemote.owner, repo: fromRemote.repo };

  // Fallback to `planKey` (`owner/repo:workflow.yml`) if the remote URL changed.
  const repoPart = build.planKey.split(':')[0]?.trim() ?? '';
  if (FORGEJO_REPO_RE.test(repoPart)) {
    const slash = repoPart.indexOf('/');
    if (slash > 0) {
      return { owner: repoPart.slice(0, slash), repo: repoPart.slice(slash + 1) };
    }
  }
  return null;
}
