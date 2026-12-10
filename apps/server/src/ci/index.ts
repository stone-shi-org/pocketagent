import type { FastifyBaseLogger } from 'fastify';
import type { TestCiConnectionResponse } from '@pocketagent/protocol';
import type { Db } from '../db/index.js';
import type { DocWorkspaceService } from '../doc-workspaces/index.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { PushService } from '../push/index.js';
import type { SessionManager } from '../sessions/manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import { testBambooConnection } from './bamboo.js';
import { BuildTracker } from './build-tracker.js';
import { CiConnectionStore } from './connections-store.js';
import { testForgejoConnection } from './forgejo.js';
import { PushDetector, type AttributionTurnCandidate } from './push-detector.js';

export * from './bamboo.js';
export * from './build-tracker.js';
export * from './connections-store.js';
export * from './forgejo.js';
export * from './push-detector.js';

export interface CiBuildWatchServiceOptions {
  db: Db;
  encKey: Buffer | undefined;
  workspaces: WorkspaceRegistry;
  docWorkspaces: DocWorkspaceService;
  sessions: SessionManager;
  plannerChats: PlannerChatService;
  push: PushService;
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

  constructor(opts: CiBuildWatchServiceOptions) {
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
}
